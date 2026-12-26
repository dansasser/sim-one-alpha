'use agent';

import { useKnowledge } from '../../tools/rag-tool.js';

import {
  defineSubagent,
  type AgentProps,
  type Skill,
  type SubagentDefinition,
  type ToolDefinition,
  useAgentFinish,
  useDelivery,
  useModel,
  useSandbox,
  useSkill,
  useSubagent,
  useTool,
} from '@flue/runtime';
import { workerInvocation } from '../../session/execution.js';
import { resolveGoalLoopBudgets } from './goal-graph/goal-graph-state.js';
import { createFlueLocalCodingSandbox } from './tools/sandbox-runtime.js';
import { resolveCodingWorkspaceTarget } from './repo/workspace-target.js';
import { workspaceDigest } from './goal-graph/workspace-digest.js';
import { local } from '@flue/runtime/node';
import '../../../core/models/runtime.js';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { join, relative, resolve as resolvePath, sep } from 'node:path';
import type { ApprovalBinding } from '../../session/turns.js';
import { getCodingInternalSubagentComposition } from './subagents/profile-factory.js';
import { bindCodingRun, DelegatedCodingRun, type CodingDisposition } from './session/delegated-execution.js';
import { executeApprovedClone } from './tools/approved-clone.js';
import { JsonFileCodingRepoRegistry } from './repo/repo-registry.js';
import {
  assertPathInsideRuntimeRoot,
  createGoromboRuntimePaths,
  resolveCodingWorkspaceRoot,
  resolveGoromboRuntimeRoot,
  resolveRuntimePath,
} from '../../../core/config/runtime-root.js';
import { configureRuntimeModels } from '../../../core/models/index.js';
import {
  composeWorkspaceInstructions,
  resolveWorkspaceDirectory,
} from '../../../workspace-loader.js';
import {
  prepareCodingWorkerGithubMcp,
  type CodingWorkerGithubMcp,
} from '../../../engine/workers/coding-worker/github/github-mcp.js';
import { githubPatEnvironmentKey } from '../../../engine/workers/coding-worker/github/github-pat.js';
import { createCodingGitHubTools, githubAccountStatus } from '../../../engine/workers/coding-worker/github/github-tools.js';
import type { GitHubClient } from '../../../engine/workers/coding-worker/github/github-client.js';
import { createCodingWorkerRuntimeCapabilityBlock } from '../../../engine/workers/coding-worker/runtime-capabilities.js';
import { codingWorkerSkills, createCodingWorkerSkillCapabilityBlock } from '../../../engine/workers/coding-worker/skills.js';
import { createCodingCapabilityAuthoringTools } from '../../../engine/workers/coding-worker/capability-authoring/capability-authoring-tools.js';
import { createSharedCodingApprovalService } from '../../../engine/approvals/shared-approval-service.js';
import { createCodingWorkerInternalSubagents } from '../../../engine/workers/coding-worker/subagents/index.js';
import { createCodingCodeIntelligenceTools } from '../../../engine/workers/coding-worker/tools/code-intelligence/index.js';
import { createCodingGitTools } from '../../../engine/workers/coding-worker/tools/coding-git-tools.js';
import { createCodingPlanningTools } from '../../../engine/workers/coding-worker/tools/coding-planning-tools.js';
import { createCodingTaskMemoryTools } from '../../../engine/workers/coding-worker/tools/coding-task-memory-tools.js';
import { createCodingScheduleTools } from '../../../engine/workers/coding-worker/tools/coding-schedule-tools.js';
import { createCodingRuntimeConfigurationTools } from '../../../engine/workers/coding-worker/tools/coding-runtime-configuration-tools.js';
import { getStructuredMemoryEngine } from '../../../engine/memory/structured-memory-runtime.js';
import { type WorkerProgress, withProgress } from '../worker-progress.js';
import { createCodingRepoTools } from '../../../engine/workers/coding-worker/tools/coding-repo-tools.js';
import { createCodingRepoWorkflowTools } from '../../../engine/workers/coding-worker/tools/coding-repo-workflow-tools.js';
import { createCodingWorkerLoopDelegate } from '../../../engine/workers/coding-worker/workflow/loop.js';
import type { CodingWorkspaceTargetInput } from '../../../engine/workers/coding-worker/repo/workspace-target.js';
import {
  detectGoalLoopProfile,
  resolveGoalGraphRunContext,
  type GoalGraphRunContext,
} from '../../../engine/workers/coding-worker/goal-graph/goal-graph-context.js';
import { createGoalGraphTools } from '../../../engine/workers/coding-worker/goal-graph/goal-graph-tools.js';
import { runGoalGraphSeam } from '../../../engine/workers/coding-worker/goal-graph/goal-graph-seam.js';
import type { CodingTaskRunStore } from '../../../engine/workers/coding-worker/session/task-run-store.js';
import type {
  GoalLoopBudgetProfile,
  GoalLoopBudgets,
} from '../../../core/schemas/goal-graph.js';

export const codingWorkerAgentName = 'coding-worker';
export const codingWorkerDescription =
  'coding worker lead that executes coding goals through an evidence-gated task graph and coordinates worker-local code review and GitHub subagents.';

export const runtimeCodingWorkerGithubMcp = await prepareCodingWorkerGithubMcp({
  env: process.env,
});

export interface CodingWorkerSubagentOptions extends CodingWorkspaceTargetInput {
  model?: string;
  env?: Record<string, string | undefined>;
  /** Trusted metadata root. Production uses <runtime-root>/coding-worker. */
  stateRoot?: string;
  allowLocalDevFallback?: boolean;
  githubClient?: GitHubClient;
  githubMcp?: CodingWorkerGithubMcp;
  /**
   * Root directory for approval persistence. Must be outside workspaceRoot.
   * Falls back to a sibling of workspaceRoot when omitted.
   */
  approvalRoot?: string;
  approvalEvent?: (() => string | undefined) | undefined;
  /** Explicit goal-loop budget profile override; auto-detected when omitted. */
  goalGraphProfile?: GoalLoopBudgetProfile;
  /** Explicit goal-loop budget override; D16 profile values when omitted. */
  goalGraphBudgets?: GoalLoopBudgets;
  /** Injected task-run store (tests); defaults to the state-root JSON store. */
  goalGraphStore?: CodingTaskRunStore;
  onProgress?: (progress: WorkerProgress) => void;
  onDisposition?: (outcome: CodingDisposition) => void;
  memoryProjectId?: string;
  knowledge?: ToolDefinition[];
}

export interface CodingWorkerComposition {
  name: string;
  description: string;
  model?: string;
  instructions: string;
  tools: ToolDefinition[];
  skills: Skill[];
  subagents: SubagentDefinition[];
}

/**
 * The instruction blocks shared by every coding-worker surface: workspace
 * persona, runtime capabilities, and skills. The execution-core loop contract
 * is appended by the surface that owns it — the goal-graph core for the
 * production worker, the legacy phase-loop block for the bounded harness.
 */
export function createCodingWorkerBaseInstructionBlocks(): string[] {
  return [
    composeWorkspaceInstructions({
      workspaceDir: resolveWorkspaceDirectory('workers/coding-worker/workspace'),
      title: 'Coding Worker Workspace Instructions',
    }),
    createCodingWorkerRuntimeCapabilityBlock(),
    createCodingWorkerSkillCapabilityBlock(),
  ];
}

export const codingWorkerInstructions = [
  ...createCodingWorkerBaseInstructionBlocks(),
  createCodingWorkerLoopCapabilityBlock(),
].join('\n\n');

/**
 * The goal-graph execution-core contract (delivery slice 3): the working
 * agreement and hard rules that replace the sequential phase-loop contract in
 * the production worker. Mirrors the proven flue-coding-agent instruction
 * contract, adapted to the SIM-ONE Alpha governance shell (approvals,
 * sandbox, internal subagents).
 */
export function createGoalGraphLoopContractBlock(
  profile: GoalLoopBudgetProfile,
  budgets: GoalLoopBudgets,
): string {
  return `# Goal-Graph Execution Core

You execute coding goals through an evidence-gated task graph. The goal-graph core is this worker's execution core: you plan as a graph, work ready nodes, verify with real checks, and settle only with evidence. The loop is bounded — an iteration cap, a no-progress detector, per-node attempt caps, and the framework's continuation ceiling — it can never run eternally.

## Working agreement
1. **Plan first**: call update_plan with the task graph — nodes, dependencies, one node minimum (trivial tasks: one node).
2. **Work ready nodes only**: mark a node running, do the work, mark it verified with evidence (what you changed and why it satisfies the node). Investigate the repository before changing anything (read, grep, glob).
3. **Verify with run_checks** after every meaningful change. Read failures carefully and fix them.
4. **Revise the plan as you learn**: update_plan accepts the whole graph; pass the CURRENT revision (the last accepted result's revision — do not increment). Status flow: pending -> running -> verified (with evidence). If a later step contradicts a verified node, reopen it (status back to pending, with a reopenReason) — its dependents reset automatically.
5. **Complete**: when every node is verified and the checks are green, call mark_task_complete with your evidence.
6. **Or stop honestly**: if you cannot proceed (missing information, a decision only the operator can make, an environment failure), call report_blocked with a precise reason. Do not guess, and do not loop.
For a clone use coding_repo_clone once with the explicit remoteUrl, slug and any requested branch and pullRequestNumber. It requests approval itself. Never infer shell output from an exception, failure or empty result.
${profile === 'repo'
  ? '7. Start with git_snapshot and assemble_conventions_brief. Use an approved agent/<task-slug> branch. If required Git work is prohibited, report_blocked before changing files.'
  : '7. The caller owns Git operations. Do not change branches or commit unless explicitly requested.'}

## Hard rules
- Never declare completion without a verified task graph AND green checks. mark_task_complete refuses otherwise — completion honesty is tool-enforced, not prompt discipline.
- Keep every change inside the workspace. File-tool access outside the workspace is refused by the runtime; use the coding tools and confined checks only. Never bypass their approval or isolation requirements.
- All mutating side effects (file edits, git commit, push, PR create/update) still require an explicit approval record through the approval-gated tools. The model cannot approve its own requests.
${profile === 'repo' ? '- Follow project conventions. Only commit reviewed changes on agent/<task-slug> with approval. The operator merges. Never commit build churn.' : ''}
- The code-review and github internal subagents remain available for their specialist work. Durable goal state (plan, evidence, check results) lives in the sanctioned task-run store; the goal-graph tools are the only writers.
- Budgets (${profile} profile): ${budgets.maxIterations} recheck cycles per session, ${budgets.nodeAttemptCap} attempts per node. The framework stops you if you loop; investigate deeply before editing and verify after every change so you spend them well.
- You have no web tools, and you must not reach the web from shell or file tools. If work needs web, current, or external information you do not have, do not guess or fabricate an answer. Surface the exact question upstream — block the node (or call report_blocked) so the orchestrator can delegate the research to the researcher and send the evidence back. Guessing at external facts is a defect; a blocked report with the precise question is the honest, correct move.
- A clear blocked report beats an eternal loop. When stuck, report honestly and stop.`;
}

export function createCodingWorkerLoopCapabilityBlock(): string {
  return `# Lead Loop Contract

The coding-worker lead runs a bounded, approval-gated, Flue-native tool-calling loop:

1. Accept a natural-language coding task scoped to the configured workspace/project/repo.
2. Run triage to classify the task and produce a plan.
3. Run the implementer subagent to produce file edits and file writes.
4. Apply edits only after an explicit file.edit approval record exists.
5. Run the test-debug subagent to verify changes; on failure, request debug edits, apply them after approval, and rerun. If verification still fails, use the coding_plan_replan tool to update the plan with the failure context.
6. Run the code-review subagent; if rejected, use the coding_plan_replan tool to surface the findings and return to implementation, up to the configured replan budget. If rejections persist, pause with a blocked status for human review.
7. If GitHub context is present, run the github subagent to prepare commit/push/PR actions and execute them through the approval-gated git/GitHub tools.
8. Emit public progress events at every checkpoint and persist a loop checkpoint to the task-run store.

Default max turns: 10. The loop returns blocked if it exceeds the turn guard without completing. All mutating side effects (file edits, git commit, push, PR create/update) require an explicit approval record. The model cannot approve its own requests.`;
}

/**
 * Creates the reusable coding worker Flue 2 delegate used by the orchestrator.
 *
 * The delegate runs the goal-graph execution core (delivery slice 3): per
 * render it resolves the run context from the delivered task prompt, mounts
 * the goal-graph tools and the enforcement seam, and returns the goal-graph
 * loop contract. The phase-loop contract remains only on the bounded
 * harness surface (direct composition consumers).
 */
export function createCodingWorkerSubagent(
  options: CodingWorkerSubagentOptions = {},
): SubagentDefinition {
  const composition = createCodingWorkerComposition(options);
  const workspaceRoot = resolveSubagentWorkspaceRoot(options);
  const stateRoot = resolveCodingWorkerStateRoot(options);

  return defineSubagent({
    name: composition.name,
    description: composition.description,
    ...(composition.model ? { model: composition.model } : {}),
    agent: function CodingWorkerDelegate() {
      return mountCodingWorkerGoalGraphCore(composition, {
        workspaceRoot,
        stateRoot,
        target: options,
        sessionId: workerInvocation,
        delegate: true,
        ...(options.goalGraphProfile ? { profile: options.goalGraphProfile } : {}),
        ...(options.goalGraphBudgets ? { budgets: options.goalGraphBudgets } : {}),
        ...(options.goalGraphStore ? { store: options.goalGraphStore } : {}),
      });
    },
  });
}

/**
 * Mounts the goal-graph execution core for one agent render: the base
 * composition surface, the goal-graph tools bound to this run's D15 state
 * port, and the `useAgentFinish` enforcement seam. Returns the instruction
 * text for the render (base blocks + the goal-graph loop contract).
 *
 * Task identity is resolved from the delivered task prompt (the parent's task
 * prompt in a subagent render), deterministically — never model-set.
 */
function mountCodingWorkerGoalGraphCore(
  composition: CodingWorkerComposition,
  options: {
    workspaceRoot: string;
    stateRoot: string;
    sessionId: string | (() => string);
    target?: CodingWorkerSubagentOptions;
    delegate?: boolean;
    profile?: GoalLoopBudgetProfile;
    budgets?: GoalLoopBudgets;
    store?: CodingTaskRunStore;
  },
): string {

  const delivery = useDelivery();
  const target = resolveCodingWorkspaceTarget({ ...options.target, workspaceRoot: options.workspaceRoot });
  let sandbox: ReturnType<typeof createFlueLocalCodingSandbox> | undefined;
  const sessionId = () => typeof options.sessionId === 'string' ? options.sessionId : options.sessionId();
  const getSandbox = () => sandbox ??= createFlueLocalCodingSandbox({
    workspaceRoot: target.workspaceRoot,
    targetKind: target.targetKind,
    ...(target.targetKind === 'workspace' ? {} : { projectRelativePath: target.projectRelativePath }),
    sessionId: sessionId(),
    env: withoutGithubCredentials(options.target?.env),
  });
  // Flue resolves delegate definitions before it opens (or reattaches)
  // the child. Only tool execution has the trusted child conversation ID.
  const profile = options.profile ?? detectGoalLoopProfile(target.scopePath);
  const budgets = resolveGoalLoopBudgets(profile, options.budgets);
  let bound: GoalGraphRunContext | undefined;
  const context = (trustedSession?: string) => bound ??= resolveGoalGraphRunContext({
    goalText: delivery.body,
    workspaceRoot: target.scopePath,
    stateRoot: options.stateRoot,
    sessionId: trustedSession ?? sessionId(),
    profile, budgets,
    ...(options.store ? { store: options.store } : {}),
  });

  const requestedPr = delivery.body.match(/(?:\b(?:PR|pull request)\s*#?\s*|\/pull\/)(\d+)\b/i)?.[1];
  const guard = options.delegate ? new DelegatedCodingRun(context, options.target?.onDisposition,
    options.target?.onProgress, () => prepareCodingWorkspace(options.workspaceRoot, options.target?.env),
    requestedPr ? Number(requestedPr) : undefined) : undefined;
  if (guard) bindCodingRun(guard);
  const progress = (tool: ToolDefinition) => {
    const visible = withProgress(tool, () => context().taskId, options.target?.onProgress);
    return guard ? guard.wrap(visible) : visible;
  };
  const hasProject = Boolean(options.target?.memoryProjectId || options.target?.projectId ||
    options.target?.projectRelativePath || options.target?.projectSlug || options.target?.repoPath);
  mountCodingWorkerComposition(composition, progress, hasProject, options.delegate);
  const knowledge = options.delegate && options.target?.knowledge?.length
    ? useKnowledge(options.target.knowledge, progress) : '';

  for (const tool of createGoalGraphTools({
    getSandbox,
    workspaceDigest: () => workspaceDigest(target.scopePath),
    delegate: options.delegate,
    port: {
      read: () => context().port.read(),
      mutate: update => context().port.mutate(update),
    },
    profile,
    budgets,
  })) {
    useTool(progress(tool));
  }

  // The enforcement seam: runs at every would-stop point. The goal is not
  // evidenced complete until the tools say so; otherwise the model goes back
  // to work with a signal naming the next ready node.
  // A delegate cannot register instance hooks. Its check tool advances
  // the goal loop at each verification boundary.
  if (!options.delegate) useAgentFinish(async (ctx) => {
    await runGoalGraphSeam(ctx, {
      port: context().port,
      profile,
      budgets,
    });
  });

  return [
    knowledge && knowledge + ' Consult background once. For current source use coding_repo_read_file. After passing checks verify the graph and call mark_task_complete.',
    ...createCodingWorkerBaseInstructionBlocks(),
    createGoalGraphLoopContractBlock(profile, budgets),
    hasProject ? 'Project task memory is available for this workspace.' :
      'This is a scratch workspace. Track work with update_plan only. Project memory is unavailable.',
  ].join('\n\n');
}

export function createCodingWorkerComposition(
  options: CodingWorkerSubagentOptions = {},
): CodingWorkerComposition {
  const resolvedOptions = options;
  const workspaceRoot = resolveSubagentWorkspaceRoot(resolvedOptions);
  const stateRoot = resolveCodingWorkerStateRoot(resolvedOptions);
  const approvalRoot = resolveApprovalRoot(resolvedOptions, workspaceRoot);
  if (!approvalRoot) {
    throw new Error('Missing coding-worker approval storage root configuration.');
  }
  assertApprovalRootOutsideWorkspace(approvalRoot, workspaceRoot);
  const approvalService = createSharedCodingApprovalService({ GOROMBO_APPROVAL_ROOT: approvalRoot });
  const create = approvalService.createRequest.bind(approvalService);
  approvalService.createRequest = input => {
    const { simOneEvent: _ignored, ...metadata } = input.metadata ?? {};
    const event = resolvedOptions.approvalEvent?.();
    return create({ ...input, metadata: event ? { ...metadata, simOneEvent: event } : metadata });
  };
  const githubMcp = resolveGithubMcp(resolvedOptions);
  const githubClient = resolvedOptions.githubClient ?? githubMcp.client;
  const githubGitEnv = githubMcp.githubGitEnv;
  const executionEnv = withoutGithubCredentials(resolvedOptions.env);
  const runtimeConfigPath = createGoromboRuntimePaths(
    resolveGoromboRuntimeRoot({ env: resolvedOptions.env ?? process.env }),
  ).environmentConfig;

  return {
    name: codingWorkerAgentName,
    description: codingWorkerDescription,
    ...(resolvedOptions.model ? { model: resolvedOptions.model } : {}),
    instructions: codingWorkerInstructions,
    tools: [
      ...createCodingRepoTools({
        workspaceRoot,
        targetKind: resolvedOptions.targetKind,
        projectId: resolvedOptions.projectId,
        projectSlug: resolvedOptions.projectSlug,
        projectRelativePath: resolvedOptions.projectRelativePath,
        repoPath: resolvedOptions.repoPath,
        env: executionEnv,
        sessionId: 'coding-worker-profile-tools',
      }),
      ...createCodingCodeIntelligenceTools({
        workspaceRoot,
        targetKind: resolvedOptions.targetKind,
        projectId: resolvedOptions.projectId,
        projectSlug: resolvedOptions.projectSlug,
        projectRelativePath: resolvedOptions.projectRelativePath,
        repoPath: resolvedOptions.repoPath,
        env: executionEnv,
        sessionId: 'coding-worker-code-intelligence-tools',
      }),
      ...createCodingGitTools({
        workspaceRoot,
        targetKind: resolvedOptions.targetKind,
        projectId: resolvedOptions.projectId,
        projectSlug: resolvedOptions.projectSlug,
        projectRelativePath: resolvedOptions.projectRelativePath,
        repoPath: resolvedOptions.repoPath,
        env: executionEnv,
        sessionId: 'coding-worker-git-tools',
        approvalService,
        githubGitEnv,
        githubClient,
      }),
      ...createCodingRepoWorkflowTools({
        workspaceRoot,
        targetKind: resolvedOptions.targetKind,
        projectId: resolvedOptions.projectId,
        projectSlug: resolvedOptions.projectSlug,
        projectRelativePath: resolvedOptions.projectRelativePath,
        repoPath: resolvedOptions.repoPath,
        env: executionEnv,
        sessionId: 'coding-worker-repo-workflow-tools',
        stateRoot,
        approvalService,
        githubGitEnv,
      }),
      ...createCodingGitHubTools({
        workspaceRoot,
        targetKind: resolvedOptions.targetKind,
        projectId: resolvedOptions.projectId,
        projectSlug: resolvedOptions.projectSlug,
        projectRelativePath: resolvedOptions.projectRelativePath,
        repoPath: resolvedOptions.repoPath,
        client: githubClient,
        unavailableReason: githubMcp.unavailableReason,
        approvalService,
      }),
      githubAccountStatus(githubMcp),
      ...githubMcp.readTools,
      ...createCodingPlanningTools(),
      ...createCodingTaskMemoryTools({
        engineLoader: () => getStructuredMemoryEngine(),
        projectId: resolvedOptions.memoryProjectId ?? resolvedOptions.projectId,
        projectSlug: resolvedOptions.projectSlug,
        projectRelativePath: resolvedOptions.projectRelativePath,
        repoPath: resolvedOptions.repoPath,
        workspaceRoot,
        stateRoot,
        approvalService,
      }),
      ...createCodingScheduleTools({
        projectId: resolvedOptions.projectId,
      }),
      ...createCodingRuntimeConfigurationTools({
        configPath: runtimeConfigPath,
        approvalService,
      }),
      ...createCodingCapabilityAuthoringTools({
        workspaceRoot,
        targetKind: resolvedOptions.targetKind,
        projectId: resolvedOptions.projectId,
        projectSlug: resolvedOptions.projectSlug,
        projectRelativePath: resolvedOptions.projectRelativePath,
        repoPath: resolvedOptions.repoPath,
        approvalService,
      }),
    ],
    skills: codingWorkerSkills,
    subagents: createCodingWorkerInternalSubagents({
      model: resolvedOptions.model,
      workspaceRoot,
      stateRoot,
      targetKind: resolvedOptions.targetKind,
      projectId: resolvedOptions.projectId,
      projectSlug: resolvedOptions.projectSlug,
      projectRelativePath: resolvedOptions.projectRelativePath,
      repoPath: resolvedOptions.repoPath,
      env: executionEnv,
      approvalService,
      githubClient,
    }),
  };
}

function resolveGithubMcp(
  options: CodingWorkerSubagentOptions,
): CodingWorkerGithubMcp {
  if (options.githubMcp) {
    return options.githubMcp;
  }
  return {
    ...(options.githubClient ? { client: options.githubClient } : {}),
    readTools: [],
    unavailableReason: options.githubClient
      ? undefined
      : 'GitHub is unavailable for this worker run.',
    async close() {},
  };
}

export function CodingWorker(_props: AgentProps): string {
  const models = configureRuntimeModels(process.env);
  const selectedModelCard = models.selectedModelCard;
  const runtimeRoot = resolveGoromboRuntimeRoot({ env: process.env });
  const runtimePaths = createGoromboRuntimePaths(runtimeRoot);
  const workspaceRoot = resolveCodingWorkerWorkspaceRoot(process.env);
  prepareCodingWorkspace(workspaceRoot, process.env);
  const composition = createCodingWorkerComposition({
    model: selectedModelCard.specifier,
    workspaceRoot,
    stateRoot: runtimePaths.codingWorkerState,
    approvalRoot: readOptionalEnv(process.env, 'GOROMBO_APPROVAL_ROOT'),
    env: createCodingWorkerToolEnv(process.env, runtimeRoot),
    githubMcp: runtimeCodingWorkerGithubMcp,
  });

  useModel(selectedModelCard.specifier);
  useSandbox({ ...local({ cwd: workspaceRoot, env: {} }), tools: () => [] }, { cwd: workspaceRoot });
  // The goal-graph execution core replaces the phase loop on this surface.
  return mountCodingWorkerGoalGraphCore(composition, {
    workspaceRoot,
    stateRoot: runtimePaths.codingWorkerState,
    sessionId: _props.id,
    target: { workspaceRoot },
  });
}
CodingWorker.agentName = 'coding-worker';

function mountCodingWorkerComposition(
  composition: CodingWorkerComposition,
  progress: (tool: ToolDefinition) => ToolDefinition,
  hasProject: boolean,
  delegated?: boolean,
): void {
  for (const tool of composition.tools) {
    // Checkpoints come from the tool that performed the work.
    if (tool.name === 'coding_progress_emit' || (!hasProject && tool.name.startsWith('coding_task_'))) continue;
    useTool(progress(tool));
  }
  for (const skill of composition.skills) {
    useSkill(skill);
  }
  for (const subagent of composition.subagents) {
    if (!delegated) { useSubagent(subagent); continue; }
    const internal = getCodingInternalSubagentComposition(subagent);
    useSubagent({ ...subagent, agent() {
      for (const tool of internal.tools) useTool(progress(tool));
      return internal.instructions;
    } });
  }
}

export function resolveCodingWorkerWorkspaceRoot(env: Record<string, unknown>): string {
  return resolveCodingWorkspaceRoot({ env });
}

/** Materialize the selected directory before any sandbox or Git invocation.
 * Never switch to a sibling or follow an existing link into owner state. */
export function prepareCodingWorkspace(workspaceRoot: string, env?: Record<string, unknown>) {
  const root = resolveGoromboRuntimeRoot({ env });
  const workspace = assertPathInsideRuntimeRoot(workspaceRoot, root, 'Coding-worker workspace root');
  const parts = relative(root, workspace).split(sep);
  if (/^(?:auth|approvals|coding-worker|db|capabilities|logs|sim-one-alpha|sim-one-cli|sim-one-ratatui)$/i.test(parts[0])) {
    throw new Error('Worker workspace cannot contain private runtime state.');
  }
  mkdirSync(root, { recursive: true });
  let directory = root;
  for (const part of parts) {
    directory = join(directory, part);
    try { mkdirSync(directory); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    if (!lstatSync(directory).isDirectory()) throw new Error('Worker workspace must be a directory without links.');
  }
}

/** Flue approval continuation called only after the parent resolves the new
 * trusted delivery and loads its protocols. Git and registry writes stay here. */
export async function resumeCodingClone(
  eventId: string, binding: ApprovalBinding, signal: AbortSignal,
  env: Record<string, unknown> = process.env,
): Promise<CodingDisposition> {
  const runtimeRoot = resolveGoromboRuntimeRoot({ env });
  const workspaceRoot = resolveCodingWorkspaceRoot({ env });
  const approvalService = createSharedCodingApprovalService(env);
  const approvalRoot = resolveApprovalRoot({ approvalRoot: readOptionalEnv(env, 'GOROMBO_APPROVAL_ROOT'),
    env: { GOROMBO_RUNTIME_ROOT: runtimeRoot } }, workspaceRoot);
  if (!approvalRoot) throw new Error('Missing coding-worker approval storage root.');
  assertApprovalRootOutsideWorkspace(approvalRoot, workspaceRoot);
  const record = await approvalService.getRecord(binding.requestId);
  const taskId = record?.request.taskId ?? 'coding-clone';
  const failed = { taskId, status: 'failed' as const,
    summary: 'The reviewed clone could not run. Check the approval, workspace and repository access.' };
  if (!record || record.status !== 'approved') return failed;
  try {
    prepareCodingWorkspace(workspaceRoot, env);
    const sandbox = await createFlueLocalCodingSandbox({ workspaceRoot, sessionId: taskId,
      env: { GOROMBO_RUNTIME_ROOT: runtimeRoot } });
    const repoRegistry = JsonFileCodingRepoRegistry.atStateRoot(createGoromboRuntimePaths(runtimeRoot).codingWorkerState);
    const { status, summary } = await executeApprovedClone(record.request, {
      approvalService, sandbox, repoRegistry, signal, githubGitEnv: runtimeCodingWorkerGithubMcp.githubGitEnv,
    }, { ...binding, eventId });
    return { status, summary, taskId };
  } catch {
    return failed;
  }
}

function resolveCodingWorkerStateRoot(options: CodingWorkerSubagentOptions): string {
  const runtimeRoot = resolveGoromboRuntimeRoot({ env: options.env });
  const stateRoot = resolveRuntimePath(options.stateRoot ?? 'coding-worker', {
    env: options.env,
    runtimeRoot,
  });
  return assertPathInsideRuntimeRoot(
    stateRoot,
    runtimeRoot,
    'Coding-worker state root',
  );
}

function resolveApprovalRoot(
  options: CodingWorkerSubagentOptions,
  workspaceRoot: string | undefined,
): string | undefined {
  if (options.approvalRoot) {
    return resolveRuntimePath(options.approvalRoot, { env: options.env });
  }
  return createGoromboRuntimePaths(
    resolveGoromboRuntimeRoot({ env: options.env }),
  ).approvals;
}

function assertApprovalRootOutsideWorkspace(approvalRoot: string, workspaceRoot: string | undefined): void {
  if (!workspaceRoot) {
    return;
  }
  const resolvedApproval = resolveRealPath(approvalRoot);
  const resolvedWorkspace = resolveRealPath(workspaceRoot);
  const workspacePrefix = resolvedWorkspace.endsWith(sep) ? resolvedWorkspace : resolvedWorkspace + sep;
  const isInside = pathsEqual(resolvedApproval, resolvedWorkspace) || resolvedApproval.startsWith(workspacePrefix);
  if (isInside) {
    throw new Error(
      'Approval persistence root must be outside the coding-worker workspace root to prevent model tampering. ' +
        `approvalRoot=${approvalRoot} workspaceRoot=${workspaceRoot}`,
    );
  }
}

function resolveRealPath(path: string): string {
  try {
    return realpathSync(resolvePath(path));
  } catch {
    return resolvePath(path);
  }
}

function pathsEqual(left: string, right: string): boolean {
  if (process.platform === 'win32' || process.platform === 'darwin') {
    return left.toLowerCase() === right.toLowerCase();
  }
  return left === right;
}

function resolveSubagentWorkspaceRoot(options: CodingWorkerSubagentOptions): string {
  if (options.workspaceRoot || options.repoPath) {
    return resolveRuntimePath(options.workspaceRoot ?? options.repoPath!, {
      env: options.env,
    });
  }
  if (options.allowLocalDevFallback) {
    return resolveRuntimePath('workspace', { env: options.env });
  }
  throw new Error('Missing coding-worker workspace root configuration.');
}

function createCodingWorkerToolEnv(
  env: Record<string, unknown>,
  runtimeRoot: string,
): Record<string, string | undefined> {
  return {
    GOROMBO_RUNTIME_ROOT: runtimeRoot,
    GITHUB_PERSONAL_ACCESS_TOKEN: readOptionalEnv(env, githubPatEnvironmentKey),
  };
}

function withoutGithubCredentials(
  env: Record<string, string | undefined> | undefined,
): Record<string, string | undefined> | undefined {
  if (!env) return undefined;
  const filtered = { ...env };
  delete filtered.GITHUB_PERSONAL_ACCESS_TOKEN;
  delete filtered.GH_TOKEN;
  delete filtered.GITHUB_TOKEN;
  delete filtered.GH_CONFIG_DIR;
  for (const key of Object.keys(filtered)) {
    if (key.startsWith('GIT_CONFIG_')) {
      delete filtered[key];
    }
  }
  return filtered;
}

export { createCodingWorkerLoopDelegate } from '../../../engine/workers/coding-worker/workflow/loop.js';

function readOptionalEnv(env: Record<string, unknown>, key: string): string | undefined {
  const value = env[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
