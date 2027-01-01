import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { instrument, type FlueExecutionInterceptor, type ToolDefinition } from '@flue/runtime';
import { workerConversationIdentity } from '../../../session/execution.js';
import type { WorkerProgress } from '../../worker-progress.js';
import { createCodingWorkerEvent, type CodingWorkerEvent } from '../events/coding-worker-events.js';
import type { GoalGraphRunContext } from '../goal-graph/goal-graph-context.js';
import { GOAL_NO_PROGRESS_LIMIT } from '../goal-graph/loop-brain.js';
import { checkoutStep } from './approval-checkpoint.js';
import { interrupted, type TrackWorkerStart } from './stopped-checkpoint.js';

export interface CodingDisposition {
  taskId: string;
  status: 'blocked' | 'awaiting_approval' | 'failed' | 'cloned';
  summary: string;
}

type Stop = Exclude<CodingDisposition['status'], 'cloned'>;
type Publish = (outcome: CodingDisposition) => void;
const missing = 'The requested path was not found (ENOENT). Check the selected workspace and relative path.';
const noEvidence = 'The worker returned without verified evidence. Inspect the workspace and rerun the required checks.';
const inspected = 'Read-only inspection returned tool evidence. No changes were made.';

const inspections = new Set([
  'coding_repo_discover', 'coding_repo_list_files', 'coding_repo_read_file', 'coding_repo_search',
  'coding_repo_git_state', 'coding_git_status', 'coding_git_diff', 'git_snapshot', 'github_account_status',
  'coding_github_read_context', 'coding_github_verify_pr', 'coding_github_list_prs', 'coding_github_list_issues',
  'coding_ast_parse_file', 'coding_symbol_navigate', 'coding_find_symbol_declarations',
  'coding_find_symbol_references', 'coding_import_graph', 'coding_runtime_config_status',
]);

function readOnly(tool: string, data: Record<string, unknown>) {
  if (inspections.has(tool)) return true;
  // Restrict the verification exemption to plain inspection commands. This
  // classification never authorizes execution or replaces sandbox policy.
  return tool === 'coding_shell_run' && typeof data.command === 'string' &&
    /^(?:pwd|ls(?: +-[a-zA-Z]+)?(?: +\.)?|git (?:status(?: +(?:--short|--branch|--porcelain))*|branch --show-current|rev-parse HEAD))$/.test(data.command.trim());
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

// A worker's free-form reason can contain file contents, credentials or claims
// of success. Select guidance without ever publishing or persisting that text.
function blockedGuidance(reason: string, events: CodingWorkerEvent[]): string {
  const latest = events.findLast(event => event.type === 'coding.error' ||
    event.type === 'coding.action.completed' && event.action !== 'update_plan');
  if (latest?.type === 'coding.error' && latest.summary) return latest.summary;
  if (/\b(?:PR|pull request|github|permissions?|viewerPermission|access|head|oid|sha|source|diff|checkout)\b/i.test(reason)) {
    // A later repository-only read has no PR evidence. Preserve the last relevant result.
    const read = events.findLast(event => event.summary &&
      (event.action === 'coding_github_read_context' || event.action === 'coding_github_verify_pr'));
    if (read?.summary) {
      return read.summary + (read.type === 'coding.error' ? '' :
        ' To inspect the changes at the PR head, authorize a checkout or provide the diff.');
    }
  }
  if (latest?.summary) return latest.summary;
  if (/\b(?:permissions?|access|auth(?:entication)?|credentials?|login|token)\b/i.test(reason)) {
    return 'The worker reported an access problem. Check the signed-in account and its permissions for the requested resource.';
  }
  if (/\b(?:tests?|checks?|verification)\b/i.test(reason)) {
    return 'The worker could not verify the changes. Check the project test command and its results before resuming.';
  }
  if (/\b(?:checkout|workspace|repository|repo|directory|path)\b/i.test(reason)) {
    return 'The worker could not proceed in the selected workspace. Confirm the repository path or request an approved checkout.';
  }
  return 'The worker reported a blocker before verification. Confirm the required inputs and what the worker is authorized to do.';
}

function inspect(tool: string, result: unknown) {
  const output = object(object(result).output ?? result);
  const payload = Array.isArray(output.actions) ? object(object(output.actions[0]).payload) : output;
  const evaluation = object(payload.evaluation);
  const request = object(payload.request);
  const exitCode = tool === 'coding_repo_git_state' ? object(output.status).exitCode : output.exitCode;
  if (tool !== 'coding_shell_run' && typeof exitCode === 'number' && exitCode !== 0) {
    return { failed: true, summary: 'The inspection exited with code ' + exitCode + '. Check the selected repository.' };
  }
  if (tool === 'coding_repo_git_state' && exitCode === 0) {
    const git = object(output.git);
    const path = output.repoRelativePath;
    if (typeof path === 'string' && /^(?:repos|projects)\/[\w.-]+$/.test(path) &&
        typeof git.head === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(git.head) &&
        typeof git.isDirty === 'boolean') {
      return { context: 'Existing checkout at ' + path + '. HEAD ' + git.head +
        (git.isDirty ? '. Working tree dirty.' : '. Working tree clean.') + ' No new clone ran.' };
    }
  }
  if ((tool === 'coding_repo_clone' || tool === 'coding_github_request_approval') && payload.status === 'already_present') {
    return { existing: true, context: 'The destination already exists. Use coding_repo_git_state to inspect it.' };
  }
  if (payload.available === false || payload.verified === false || payload.error) {
    return { failed: true, summary: 'The requested repository information could not be verified. Check repository access and the requested reference.' };
  }
  if ((tool === 'coding_github_read_context' || tool === 'coding_github_verify_pr') && payload.available === true) {
    const pr = object(payload.pullRequest);
    if (typeof pr.number === 'number' && Number.isSafeInteger(pr.number) && pr.number > 0) {
      const missing = [];
      if (!pr.viewerPermission && !pr.repositoryPermissions) missing.push('repository permissions');
      if (!pr.headRefOid) missing.push('the head commit');
      return { context: 'GitHub returned metadata for PR #' + pr.number + '.' +
        (missing.length ? ' The response did not include ' + missing.join(' or ') + '.' : '') };
    }
  }
  if (evaluation.requiresApproval && evaluation.allowed === false) {
    if (evaluation.status === 'pending' && typeof request.id === 'string') {
      return { pending: request.id, summary: request.actionType === 'repo.clone'
        ? 'Repository clone is awaiting approval. Review the remote and destination before checkout.'
        : 'The requested action is awaiting approval. Review the pending decision before continuing.' };
    }
    return { failed: true, summary: 'The requested action was not approved. Review the decision before retrying.' };
  }
  if (tool === 'coding_shell_run') {
    if (output.blocked) return { failed: true, summary: 'Command blocked by policy. Use the approved operation for this action.' };
    if (typeof output.exitCode !== 'number' || typeof output.stdout !== 'string') {
      return { failed: true, summary: 'No command result was recorded. Shell output is unavailable.' };
    }
    if (output.exitCode !== 0 && typeof output.stderr === 'string' && /ENOENT|No such file or directory/i.test(output.stderr)) {
      return { failed: true, summary: missing + ' No successful shell output was recorded.' };
    }
    if (output.exitCode !== 0) return { failed: true, summary:
      'Command exited with code ' + output.exitCode + '. Check the working directory and sandbox availability.' };
  }
  if (tool === 'coding_repo_discover' && Array.isArray(output.discovered) && !output.discovered.length) {
    return { empty: true, summary: 'No repositories were found. Check the workspace or request a clone with the repository URL.' };
  }
  if (tool === 'coding_repo_list_files' && Array.isArray(output.files) && !output.files.length) {
    return { empty: true, summary: 'No files were found. Check the workspace and selected directory.' };
  }
  if (output.blocked || output.ok === false || output.accepted === false || output.status === 'failed' || output.passed === false) {
    return { failed: true, summary: tool === 'run_checks'
      ? 'Checks did not pass. Inspect the recorded results and check configuration.'
      : 'The worker could not complete the operation. Check the inputs and permissions.' };
  }
  return {};
}

// Only completed tool runs can contribute evidence. Each delegated task has its
// own queue so parallel calls cannot race a pending decision or overwrite it.
export class DelegatedCodingRun {
  private inspectionSettled = false;
  private queue: Promise<unknown> = Promise.resolve();
  private disposition?: CodingDisposition;
  private initialized = false;
  private untrack?: () => void;
  private turnsWithoutTools = 0;
  private lastModelTurn?: string;
  private lastFailure?: string;
  private streak = 0;
  private readonly signatures = new Set<string>();

  constructor(
    private readonly resolve: (sessionId?: string) => GoalGraphRunContext,
    private readonly publish?: Publish,
    private readonly progress?: (event: WorkerProgress) => void,
    private readonly prepare?: () => void,
    private readonly pullRequestNumber?: number,
    private readonly trackStart?: TrackWorkerStart,
  ) {}

  private terminalResult() {
    return this.disposition ? { terminate: true, output: this.disposition.summary } : undefined;
  }

  private retireStart() {
    this.untrack?.();
    this.untrack = undefined;
  }

  private async settleInspection(summary = inspected) {
    const { port } = this.resolve();
    await port.mutate(state => {
      // A read cannot certify arbitrary plan items. Release unfinished work
      // while retaining the inspection evidence and any already verified nodes.
      const graph = state.graph;
      const active = graph.nodes.some(node => node.status === 'running');
      return {
        ...state, loop: { ...state.loop, phase: 'inspected', evidence: summary, reason: null },
        graph: active ? { ...graph, revision: graph.revision + 1,
          nodes: graph.nodes.map(node => node.status === 'running' ? { ...node, status: 'pending' } : node),
        } : graph,
      };
    });
    this.inspectionSettled = true;
  }

  async start(sessionId?: string, instanceId?: string) {
    if (this.initialized) return;
    const { store, port, taskId } = this.resolve(sessionId);
    const record = await store.get(taskId);
    if (!record) {
      await port.mutate(state => state);
      if (instanceId && this.trackStart) {
        const initial = await store.get(taskId);
        if (initial) this.untrack = this.trackStart(instanceId, initial);
      }
    }
    this.initialized = true;
    if (record?.goalGraph?.loop.phase === 'inspected') {
      this.inspectionSettled = true;
      return;
    }
    if (record?.status === 'completed' && record.goalGraph?.loop.phase === 'working' &&
        record.events.at(-1)?.status === 'inspected') {
      return this.settleInspection();
    }
    if (record?.goalGraph?.loop.phase === 'stuck' || record?.status === 'cloned') {
      const status = record.status === 'awaiting_approval' || record.status === 'failed' || record.status === 'cloned'
        ? record.status : 'blocked';
      const event = record.events.at(-1);
      this.disposition = { taskId, status, summary: event?.summary ?? noEvidence };
      this.publish?.(this.disposition);
      return;
    }
    for (const event of record?.events ?? []) {
      if (event.type !== 'coding.action.completed' && event.type !== 'coding.error') continue;
      if (event.evidence?.[0]) this.signatures.add(event.evidence[0]);
      this.streak = event.status === 'progress' ? 0 : this.streak + 1;
      this.lastFailure = event.status === 'progress' ? undefined : event.summary;
    }
    try { this.prepare?.(); } catch {
      await this.stop('failed', 'The coding workspace is unavailable. Check the configured workspace directory and permissions.');
    }
  }

  async beforeModel(turnId?: string) {
    if (this.inspectionSettled) throw new Error(inspected);
    // Flue intercepts opening the provider stream, each iterator read and
    // the final result under the same turn ID. Count the model request once.
    if (turnId && this.lastModelTurn === turnId) return;
    this.lastModelTurn = turnId;
    // Validation failures occur before Flue calls tool.run. Count model
    // attempts even if every tool in a batch was rejected before execution.
    if (this.turnsWithoutTools++ >= this.resolve().budgets.nodeAttemptCap) {
      await this.stop('blocked', 'No valid coding tool ran after repeated attempts. Check the tool name and required arguments.');
    }
    if (this.disposition) throw new Error(this.disposition.summary);
  }

  wrap(tool: ToolDefinition): ToolDefinition {
    return {
      ...tool,
      run: ctx => {
        const run = this.queue.then(async () => {
          const { taskId, store } = this.resolve();
          // Flue may reattach a child directly to a pending tool batch.
          // Restore terminal checkpoints even when there is no new task start.
          if (!this.initialized) await this.start();
          if (this.inspectionSettled) return { terminate: true, output: inspected };
          if (ctx.signal?.aborted) await this.stop('failed', interrupted);
          if (this.disposition) return { terminate: true, output: this.disposition.summary };
          // Before any tool can request approval or act, retire the link
          // reserved for interruption during the first model call.
          this.retireStart();
          this.turnsWithoutTools = 0;
          const data = object('data' in ctx ? ctx.data : undefined);
          const clone = tool.name === 'coding_repo_clone' ||
            (tool.name === 'coding_github_request_approval' && data.actionType === 'repo.clone');
          const blocker = tool.name === 'report_blocked' && typeof data.reason === 'string'
            ? blockedGuidance(data.reason, (await store.get(taskId))?.events ?? []) : undefined;
          // The destination may not exist yet. The clone tool owns its preflight and approval.
          const running = tool.name === 'coding_shell_run'
            ? (await store.get(taskId))?.goalGraph?.graph.nodes.filter(node => node.status === 'running') : undefined;
          const checkoutOnly = running?.length === 1 && running[0].id === checkoutStep.id &&
            running[0].title === checkoutStep.title;
          let result;
          let observation;
          let error: unknown;
          try {
            if (checkoutOnly) {
              const summary = 'No shell command ran. For an existing checkout use coding_repo_git_state with repoRelativePath. Otherwise use coding_repo_clone once to check the destination and request approval.';
              result = { output: { blocked: true, reason: summary } };
              observation = { empty: true, summary };
            } else {
              result = await tool.run(clone ? { ...ctx, data: {
                ...data, taskId, pullRequestNumber: this.pullRequestNumber ?? data.pullRequestNumber,
              } } : blocker ? { ...ctx, data: { ...data, reason: blocker } } : ctx);
              observation = inspect(tool.name, result);
            }
          } catch (caught) {
            error = caught;
            const enoent = object(caught).code === 'ENOENT';
            observation = { failed: true, summary: enoent
              ? missing + (tool.name === 'coding_shell_run' ? ' No shell output was produced.' : '')
              : clone ? 'A clone needs an explicit remoteUrl, a matching destination and a valid branch. Check those arguments.'
              : 'The coding tool failed. Check the requested path, arguments and permissions.' };
          }
          // Never persist command text, untrusted output, file contents, raw
          // errors or credentials in the progress/evidence projection.
          const signature = createHash('sha256').update(JSON.stringify([
            tool.name, observation.summary ?? (tool.name === 'update_plan'
              ? object(object(result).output).nodes : result),
          ])).digest('hex');
          const repeated = this.signatures.has(signature);
          this.signatures.add(signature);
          const stalled = repeated || observation.failed || observation.empty;
          this.streak = stalled ? this.streak + 1 : 0;
          this.lastFailure = observation.summary ?? blocker;
          const record = await store.get(taskId);
          if (!record) throw new Error('Missing worker task checkpoint.');
          record.events.push(createCodingWorkerEvent({
            type: observation.failed ? 'coding.error' : 'coding.action.completed',
            taskId, action: tool.name, evidence: [signature],
            ...(checkoutOnly || observation.existing ? { purpose: 'checkout-guidance' } :
              readOnly(tool.name, data) ? { purpose: 'inspection' } : {}),
            status: stalled ? 'stalled' : 'progress', summary: observation.summary ?? observation.context ?? blocker,
          }));
          await store.upsert({ ...record, updatedAt: new Date().toISOString() });
          if (ctx.signal?.aborted) await this.stop('failed', interrupted);
          else if (observation.pending) await this.stop('awaiting_approval', observation.summary, observation.pending);
          else if (tool.name === 'coding_shell_run' && observation.failed && !checkoutOnly) await this.stop('failed', observation.summary!);
          else if (record.goalGraph?.loop.phase === 'stuck') await this.stop('blocked', this.lastFailure ?? noEvidence);
          else if (this.streak > GOAL_NO_PROGRESS_LIMIT) {
            await this.stop('blocked', this.lastFailure ?? 'Repeated coding tools returned unchanged results. Check the target and remaining work.');
          }
          return this.terminalResult() ?? (error ? { output: { failed: true, reason: observation.summary } } : result ?? {});
        });
        this.queue = run.catch(() => undefined);
        return run;
      },
    };
  }

  async finish(error?: unknown) {
    await this.queue;
    if (this.inspectionSettled) return;
    if (this.disposition) return this.disposition;
    const { port, store, taskId } = this.resolve();
    const state = await port.read();
    if (error) {
      return this.stop('failed', object(error).name === 'AbortError' ? interrupted :
        'Coding was interrupted before verification. Review the last recorded action and retry the unfinished work.');
    }
    if (state.loop.phase === 'done' || state.loop.phase === 'inspected') return;
    const record = await store.get(taskId);
    if (record?.events.some(event => event.purpose === 'inspection' || event.purpose === 'checkout-guidance') &&
        record.events.every(event => event.type === 'coding.action.completed' &&
          (event.purpose === 'inspection' || event.purpose === 'checkout-guidance' || event.action === 'update_plan'))) {
      const checkout = state.graph.nodes.some(node => node.status === 'running' &&
        node.id === checkoutStep.id && node.title === checkoutStep.title);
      const local = record.events.findLast(event => event.action === 'coding_repo_git_state')?.summary;
      if (record.events.some(event => event.purpose === 'checkout-guidance') && !local) {
        return this.stop('blocked', 'The checkout was not verified. Inspect an existing checkout with coding_repo_git_state or request a clone for an empty destination.');
      }
      if (checkout && !local) {
        return this.stop('blocked', 'Inspection finished without a checkout. Request the clone and review its approval.');
      }
      await this.settleInspection(local);
      return;
    }
    return this.stop('blocked', this.lastFailure ?? noEvidence);
  }

  private async stop(status: Stop, summary: string, approvalId?: string) {
    if (this.disposition) return this.disposition;
    const { taskId, store, port } = this.resolve();
    const outcome = { status, summary, taskId };
    this.disposition = outcome;
    await port.mutate(state => {
      // A pending approval still owns its step. Other terminal stops have
      // no executing worker, even when a read-only inspection stopped early.
      let graph = state.graph;
      if (status !== 'awaiting_approval' && graph.nodes.some(node => node.status === 'running')) {
        graph = {
          ...graph, revision: graph.revision + 1,
          nodes: graph.nodes.map(node => node.status === 'running'
            ? { ...node, status, evidence: summary, reopenReason: null } : node),
        };
      }
      return {
        ...state, graph, loop: { ...state.loop, phase: 'stuck', reason: state.loop.reason ?? summary,
          iteration: Math.max(1, state.loop.iteration),
          noProgressStreak: Math.max(this.streak, state.loop.noProgressStreak) },
      };
    });
    const record = await store.get(taskId);
    if (!record) throw new Error('Missing worker task checkpoint.');
    record.events.push(createCodingWorkerEvent({
      taskId, status, summary,
      type: approvalId ? 'coding.approval.requested' : status === 'failed' ? 'coding.error' : 'coding.blocked',
      ...(approvalId ? { evidence: [approvalId] } : {}),
    }));
    await store.upsert({ ...record, status, updatedAt: new Date().toISOString() });
    // A cancelled Flue response may already be closed to publication.
    this.retireStart();
    this.publish?.(outcome);
    this.progress?.({ taskId, stage: approvalId ? 'approval' : status === 'failed' ? 'error' : 'blocked' });
    return outcome;
  }
}

const tasks = new AsyncLocalStorage<{ run?: DelegatedCodingRun }>();

export function bindCodingRun(run: DelegatedCodingRun) {
  const current = tasks.getStore();
  if (current) current.run = run;
}

// Delegates cannot install instance hooks. Flue's task interceptor spans the
// entire child, including model-only turns and cancellation between tool calls.
export const interceptCodingTask: FlueExecutionInterceptor = async (op, ctx, next) => {
  if (op.type === 'tool' && op.toolName === 'task') return tasks.run({}, next);
  const run = tasks.getStore()?.run;
  if (!run) return next();
  if (op.type === 'model') await run.beforeModel(op.turnId);
  if (op.type !== 'task' || !ctx.conversationId) return next();
  await run.start(workerConversationIdentity(ctx.instanceId, ctx.conversationId), ctx.instanceId);
  try {
    const result = await next();
    const outcome = await run.finish();
    return outcome && result && typeof result === 'object' ? { ...result, text: outcome.summary } : result;
  } catch (error) {
    await run.finish(error);
    throw error;
  }
};

instrument({ key: Symbol.for('sim-one.coding-task'), interceptor: interceptCodingTask, observe() {}, dispose() {} });
