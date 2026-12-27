import { defineTool, type ToolDefinition } from '@flue/runtime';
import * as v from 'valibot';
import { prepareCloneApproval, executeApprovedClone, existingCloneDestination } from './approved-clone.js';
import type { GitHubClient } from '../github/github-client.js';
import {
  createInMemoryCodingApprovalService,
  type CodingApprovalService,
} from '../../../../engine/workers/coding-worker/approvals/approval-service.js';
import { createCodingApprovalRequest } from '../../../../engine/workers/coding-worker/approvals/approval-policy.js';
import type { CodingApprovalActionType, CodingApprovalRequest } from '../../../../engine/workers/coding-worker/approvals/approval-types.js';
import type { CodingProgressReporter } from '../../../../engine/workers/coding-worker/events/progress-reporter.js';
import { parseGitStatusShort } from '../../../../engine/workers/coding-worker/repo/git-state.js';
import {
  createRegisteredRepo,
  InMemoryCodingRepoRegistry,
  JsonFileCodingRepoRegistry,
  type CodingRegisteredRepo,
  type CodingRepoRegistry,
} from '../../../../engine/workers/coding-worker/repo/repo-registry.js';
import {
  normalizeAgentRelativePath,
  normalizeProjectSlug,
  type CodingWorkspaceTargetInput,
} from '../../../../engine/workers/coding-worker/repo/workspace-target.js';
import {
  createFlueLocalCodingSandbox,
  type CodingSandboxRuntime,
} from '../../../../engine/workers/coding-worker/tools/sandbox-runtime.js';
import { githubCredentialOptions } from './github-credential-utils.js';
import { resolveGitReadCwd, workspaceCheckouts } from './git-read-target.js';

export interface CodingRepoWorkflowToolsOptions extends CodingWorkspaceTargetInput {
  githubClient?: Pick<GitHubClient, 'getPullRequest'>;
  env?: Record<string, string | undefined>;
  /** Trusted metadata root. Production uses <runtime-root>/coding-worker. */
  stateRoot?: string;
  sandbox?: CodingSandboxRuntime;
  sessionId?: string;
  approvalService?: CodingApprovalService;
  repoRegistry?: CodingRepoRegistry;
  reporter?: CodingProgressReporter;
  githubGitEnv?: () => Promise<Record<string, string>>;
}

export function createCodingRepoWorkflowTools(options: CodingRepoWorkflowToolsOptions): ToolDefinition[] {
  let sandboxPromise: Promise<CodingSandboxRuntime> | undefined;
  const approvalService = options.approvalService ?? createInMemoryCodingApprovalService();
  let repoRegistryPromise: Promise<CodingRepoRegistry> | undefined;
  const getSandbox = async () => {
    sandboxPromise ??= options.sandbox
      ? Promise.resolve(options.sandbox)
      : createFlueLocalCodingSandbox({
          workspaceRoot: options.workspaceRoot,
          targetKind: options.targetKind,
          projectId: options.projectId,
          projectSlug: options.projectSlug,
          projectRelativePath: options.projectRelativePath,
          repoPath: options.repoPath,
          env: options.env,
          sessionId: options.sessionId,
        });
    return sandboxPromise;
  };
  const getRepoRegistry = async () => {
    if (options.repoRegistry) {
      return options.repoRegistry;
    }
    if (options.stateRoot) {
      repoRegistryPromise ??= Promise.resolve(
        JsonFileCodingRepoRegistry.atStateRoot(options.stateRoot),
      );
      return repoRegistryPromise;
    }
    repoRegistryPromise ??= getSandbox().then((sandbox) => {
      if (sandbox.workspaceRoot) {
        return JsonFileCodingRepoRegistry.atWorkspaceRoot(sandbox.workspaceRoot);
      }
      return new InMemoryCodingRepoRegistry();
    });
    return repoRegistryPromise;
  };

  return [
    defineTool({
      name: 'coding_repo_discover',
      description:
        'Discover registered and checked-out coding repositories under workspaceRoot/repos and workspaceRoot/projects.',
      input: v.object({}),
      run: async () => {
        const sandbox = await getSandbox();
        const registry = await getRepoRegistry();
        const registered = await registry.list();
        const discovered = await discoverWorkspaceRepos(sandbox, registered);
        return toToolJson({
          workspaceRoot: sandbox.workspaceRoot,
          registered,
          discovered,
        });
      },
    }),
    defineTool({
      name: 'coding_repo_register',
      description:
        'Approval-gated registration of an existing workspace repository in the coding-worker repo registry.',
      input: v.object({
        taskId: v.string(),
        slug: v.string(),
        repoRelativePath: v.string(),
        remoteUrl: v.optional(v.string()),
        owner: v.optional(v.string()),
        repo: v.optional(v.string()),
        defaultBranch: v.optional(v.string()),
      }),
      run: async ({ data: args }) => {
        const slug = normalizeProjectSlug(requireString(args.slug, 'slug'));
        const repoRelativePath = normalizeRepoWorkspaceRelativePath(
          requireString(args.repoRelativePath, 'repoRelativePath'),
        );
        const approval = await evaluateRepoApproval(approvalService, options, {
          taskId: requireString(args.taskId, 'taskId'),
          actionType: 'repo.register',
          summary: `Register repository ${slug}.`,
          reason: 'Registering a repository writes local coding-worker repo metadata.',
          risk: 'This mutates local worker registry state under the configured workspace root.',
          target: repoRelativePath,
        });
        if (!approval.evaluation.allowed) {
          return toToolJson({ blocked: true, ...approval });
        }
        const sandbox = await getSandbox();
        const gitMetadataExists = await sandbox.existsWorkspace(`${repoRelativePath}/.git`);
        if (!gitMetadataExists) {
          return toToolJson({
            status: 'failed',
            summary: 'Repository registration requires a git checkout or worktree.',
            repoRelativePath,
          });
        }
        const registry = await getRepoRegistry();
        const existing = await registry.get(slug);
        const record = createRegisteredRepo({
          slug,
          repoRelativePath,
          repoPath: sandbox.resolveWorkspacePath(repoRelativePath),
          remoteUrl: readString(args.remoteUrl),
          owner: readString(args.owner),
          repo: readString(args.repo),
          defaultBranch: readString(args.defaultBranch),
          existing,
        });
        await registry.upsert(record);
        return toToolJson({ status: 'registered', repo: record });
      },
    }),
    defineTool({
      name: 'coding_repo_clone',
      description:
        'Approval-gated git clone into workspaceRoot/repos/<slug> and registration in the coding-worker repo registry.',
      input: v.object({
        taskId: v.optional(v.string()),
        remoteUrl: v.string(),
        pullRequestNumber: v.optional(v.number()),
        slug: v.optional(v.string()),
        branch: v.optional(v.string()),
        owner: v.optional(v.string()),
        repo: v.optional(v.string()),
        defaultBranch: v.optional(v.string()),
      }),
      run: async ({ data: args, signal }) => {
        const sandbox = await getSandbox();
        const prior = await existingCloneDestination(sandbox.workspaceRoot, args, approvalService, getSandbox);
        if (prior) return toToolJson(prior);
        const input = await prepareCloneApproval(sandbox.workspaceRoot, args, options.githubClient);
        const request = await approvalService.createRequest(input);
        const evaluation = await approvalService.evaluateRequest(request);
        if (!evaluation.allowed) {
          if (evaluation.status === 'pending') emitApprovalRequested(options, request, evaluation.reason);
          return toToolJson({ blocked: true, request, evaluation });
        }
        return toToolJson(await executeApprovedClone(request, {
          approvalService, sandbox, repoRegistry: await getRepoRegistry(), githubGitEnv: options.githubGitEnv, signal,
        }));
      },
    }),
    defineTool({
      name: 'coding_repo_git_state',
      description: 'Read branch, HEAD, dirty state and changed files. For a workspace checkout, pass repoRelativePath from coding_repo_discover.',
      input: v.object({ repoRelativePath: v.optional(v.string()) }),
      run: async ({ data: args, signal }) => {
        const sandbox = await getSandbox();
        const cwd = await resolveGitReadCwd(sandbox, args.repoRelativePath);
        const read = { cwd, signal, timeoutSeconds: 30 };
        const status = await sandbox.execFile('git', ['status', '--short', '--branch'], read);
        const branch = await sandbox.execFile('git', ['branch', '--show-current'], read);
        const revision = await sandbox.execFile('git', ['rev-parse', '--verify', 'HEAD'], read);
        const head = revision.stdout.trim();
        const repoRelativePath = cwd ?? sandbox.projectRelativePath;
        return toToolJson({
          repoRelativePath: repoRelativePath === '.' ? undefined : repoRelativePath,
          git: {
            ...parseGitStatusShort(status.stdout, branch.stdout.trim() || 'unknown'),
            head: revision.exitCode === 0 && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) ? head : undefined,
          },
          status,
        });
      },
    }),
    defineTool({
      name: 'coding_repo_fetch',
      description: 'Approval-gated git fetch for the selected coding-worker repo scope.',
      input: v.object({
        taskId: v.string(),
        remote: v.optional(v.string()),
        prune: v.optional(v.boolean()),
      }),
      run: async ({ data: args }) => {
        const rawRemote = readString(args.remote) ?? 'origin';
        if (rawRemote.startsWith('-')) {
          return toInvalidOperandResult('remote', rawRemote);
        }
        const remote = rawRemote;
        const approval = await evaluateRepoApproval(approvalService, options, {
          taskId: requireString(args.taskId, 'taskId'),
          actionType: 'repo.fetch',
          summary: `Fetch ${remote}.`,
          reason: 'Fetching updates local remote-tracking refs.',
          risk: 'This mutates local repository metadata.',
          target: remote,
        });
        if (!approval.evaluation.allowed) {
          return toToolJson({ blocked: true, ...approval });
        }
        const sandbox = await getSandbox();
        const fetch = await sandbox.execFile('git', ['fetch', ...(args.prune === true ? ['--prune'] : []), remote], {
          timeoutSeconds: 120,
          ...(await githubCredentialOptions(sandbox, remote, options.githubGitEnv)),
        });
        return toToolJson({ status: fetch.exitCode === 0 ? 'fetched' : 'failed', fetch });
      },
    }),
    defineTool({
      name: 'coding_repo_sync',
      description: 'Approval-gated git pull --ff-only for the selected coding-worker repo scope.',
      input: v.object({
        taskId: v.string(),
        remote: v.optional(v.string()),
        branch: v.optional(v.string()),
        prune: v.optional(v.boolean()),
      }),
      run: async ({ data: args }) => {
        const rawRemote = readString(args.remote) ?? 'origin';
        if (rawRemote.startsWith('-')) {
          return toInvalidOperandResult('remote', rawRemote);
        }
        const remote = rawRemote;
        const branch = readString(args.branch);
        if (branch) {
          normalizeGitRef(branch, 'branch');
        }
        const approval = await evaluateRepoApproval(approvalService, options, {
          taskId: requireString(args.taskId, 'taskId'),
          actionType: 'repo.sync',
          summary: `Sync ${remote}${branch ? `/${branch}` : ''}.`,
          reason: 'Syncing updates local repository refs and may update workspace files.',
          risk: 'This mutates local repository metadata and the selected working tree.',
          target: branch ? `${remote}/${branch}` : remote,
        });
        if (!approval.evaluation.allowed) {
          return toToolJson({ blocked: true, ...approval });
        }
        const sandbox = await getSandbox();
        const fetch = args.prune === true
          ? await sandbox.execFile('git', ['fetch', '--prune', remote], {
              timeoutSeconds: 120,
              ...(await githubCredentialOptions(sandbox, remote, options.githubGitEnv)),
            })
          : undefined;
        if (fetch && fetch.exitCode !== 0) {
          return toToolJson({ status: 'failed', step: 'fetch', fetch });
        }
        const pull = await sandbox.execFile(
          'git',
          ['pull', '--ff-only', remote, ...(branch ? [branch] : [])],
          {
            timeoutSeconds: 120,
            ...(await githubCredentialOptions(sandbox, remote, options.githubGitEnv)),
          },
        );
        return toToolJson({ status: pull.exitCode === 0 ? 'synced' : 'failed', fetch, pull });
      },
    }),
    defineTool({
      name: 'coding_repo_branch_create',
      description: 'Approval-gated branch creation in the selected coding-worker repo scope.',
      input: v.object({
        taskId: v.string(),
        branch: v.string(),
        startPoint: v.optional(v.string()),
        checkout: v.optional(v.boolean()),
      }),
      run: async ({ data: args }) => {
        const branch = normalizeGitRef(requireString(args.branch, 'branch'), 'branch');
        const startPoint = readString(args.startPoint);
        if (startPoint !== undefined && startPoint.startsWith('-')) {
          return toInvalidOperandResult('startPoint', startPoint);
        }
        const approval = await evaluateRepoApproval(approvalService, options, {
          taskId: requireString(args.taskId, 'taskId'),
          actionType: 'repo.branch.create',
          summary: `Create branch ${branch}.`,
          reason: 'Creating a branch mutates local repository state.',
          risk: args.checkout === true
            ? 'This creates and checks out a local branch.'
            : 'This creates a local branch.',
          target: branch,
        });
        if (!approval.evaluation.allowed) {
          return toToolJson({ blocked: true, ...approval });
        }
        const sandbox = await getSandbox();
        const create = await sandbox.execFile('git', ['branch', branch, ...(startPoint ? [startPoint] : [])], {
          timeoutSeconds: 30,
        });
        const checkout = args.checkout === true && create.exitCode === 0
          ? await sandbox.execFile('git', ['checkout', branch], { timeoutSeconds: 30 })
          : undefined;
        return toToolJson({
          status: create.exitCode === 0 && (!checkout || checkout.exitCode === 0) ? 'created' : 'failed',
          create,
          checkout,
        });
      },
    }),
    defineTool({
      name: 'coding_repo_worktree_create',
      description: 'Approval-gated git worktree creation under workspaceRoot/repos/<slug>.',
      input: v.object({
        taskId: v.string(),
        branch: v.string(),
        directoryName: v.optional(v.string()),
        startPoint: v.optional(v.string()),
        createBranch: v.optional(v.boolean()),
      }),
      run: async ({ data: args }) => {
        const branch = normalizeGitRef(requireString(args.branch, 'branch'), 'branch');
        const rawStartPoint = readString(args.startPoint);
        if (rawStartPoint !== undefined && rawStartPoint.startsWith('-')) {
          return toInvalidOperandResult('startPoint', rawStartPoint);
        }
        const slug = normalizeProjectSlug(readString(args.directoryName) ?? branch);
        const worktreeRelativePath = `repos/${slug}`;
        const approval = await evaluateRepoApproval(approvalService, options, {
          taskId: requireString(args.taskId, 'taskId'),
          actionType: 'repo.worktree.create',
          summary: `Create worktree ${worktreeRelativePath} for ${branch}.`,
          reason: 'Creating a worktree mutates local repository metadata and creates files under the workspace.',
          risk: 'This creates a new checked-out working tree inside the configured workspace root.',
          target: worktreeRelativePath,
        });
        if (!approval.evaluation.allowed) {
          return toToolJson({ blocked: true, ...approval });
        }
        const sandbox = await getSandbox();
        const worktreePath = sandbox.resolveWorkspacePath(worktreeRelativePath);
        const startPoint = rawStartPoint;
        const argsList = [
          'worktree',
          'add',
          ...(args.createBranch === false ? [] : ['-b', branch]),
          worktreePath,
          ...(startPoint ? [startPoint] : args.createBranch === false ? [branch] : []),
        ];
        const worktree = await sandbox.execFile('git', argsList, { timeoutSeconds: 120 });
        return toToolJson({
          status: worktree.exitCode === 0 ? 'created' : 'failed',
          worktreeRelativePath,
          worktreePath,
          worktree,
        });
      },
    }),
  ];
}

export async function evaluateRepoApproval(
  approvalService: CodingApprovalService,
  options: { reporter?: CodingProgressReporter },
  input: {
    taskId: string;
    actionType: CodingApprovalActionType;
    summary: string;
    reason: string;
    risk: string;
    target: string;
  },
) {
  const proposedRequest = createCodingApprovalRequest(input);
  const latest = (await approvalService.listRecords(proposedRequest.taskId))
    .filter((record) => record.request.dedupeKey === proposedRequest.dedupeKey)
    .sort((left, right) => right.request.createdAt.localeCompare(left.request.createdAt))[0];
  if (latest) {
    const evaluation = await approvalService.evaluateRequest(latest.request);
    if (evaluation.allowed) {
      return { request: latest.request, evaluation };
    }
  }
  const request = await approvalService.createRequest(input);
  const evaluation = await approvalService.evaluateRequest(request);
  if (!evaluation.allowed && evaluation.requiresApproval) {
    emitApprovalRequested(options, request, evaluation.reason);
  }
  return { request, evaluation };
}

function emitApprovalRequested(
  options: CodingRepoWorkflowToolsOptions,
  request: CodingApprovalRequest,
  reason: string,
): void {
  options.reporter?.emit({
    type: 'coding.approval.requested',
    taskId: request.taskId,
    action: request.actionType,
    summary: request.summary,
    approvalReason: request.reason,
    risk: request.risk,
    status: 'pending',
    decision: reason,
    evidence: [request.id],
  });
}

function normalizeGitRef(value: string, name: string): string {
  if (!value.trim() || /\s/.test(value) || value.startsWith('-') || value.includes('..')) {
    throw new Error(`Invalid git ${name}: ${value}`);
  }
  return value;
}

function rejectGitOperand(value: string | undefined, name: string): string | undefined {
  if (value === undefined || value.length === 0) {
    return value;
  }
  if (value.startsWith('-')) {
    throw new Error(`Invalid git ${name} operand: ${value}`);
  }
  return value;
}

function toInvalidOperandResult(name: string, value: string): ReturnType<typeof toToolJson> {
  return toToolJson({ blocked: true, reason: `invalid git operand for ${name}: ${value}` });
}

async function discoverWorkspaceRepos(
  sandbox: CodingSandboxRuntime,
  registered: CodingRegisteredRepo[],
): Promise<CodingRegisteredRepo[]> {
  const discovered = new Map<string, CodingRegisteredRepo>();
  for (const record of registered) {
    discovered.set(record.repoRelativePath, record);
  }

  for await (const { entry, repoRelativePath } of workspaceCheckouts(sandbox)) {
    if (!discovered.has(repoRelativePath)) {
      discovered.set(repoRelativePath, createRegisteredRepo({
        slug: normalizeProjectSlug(entry),
        repoRelativePath,
        repoPath: sandbox.resolveWorkspacePath(repoRelativePath),
      }));
    }
  }

  return [...discovered.values()].sort((left, right) =>
    left.repoRelativePath.localeCompare(right.repoRelativePath),
  );
}

function normalizeRepoWorkspaceRelativePath(value: string): string {
  if (!value.trim() || value.includes('\0')) {
    throw new Error('repoRelativePath is required.');
  }
  const normalized = normalizeAgentRelativePath(value);
  if (
    normalized === '.' ||
    normalized.startsWith('../') ||
    normalized.includes('/../') ||
    (!normalized.startsWith('repos/') && !normalized.startsWith('projects/'))
  ) {
    throw new Error('repoRelativePath must point to workspaceRoot/repos/<slug> or workspaceRoot/projects/<slug>.');
  }
  return normalized;
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${name} is required.`);
  }
  return value;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function toToolJson(value: unknown): string {
  return JSON.stringify(value, null, 2);
}
