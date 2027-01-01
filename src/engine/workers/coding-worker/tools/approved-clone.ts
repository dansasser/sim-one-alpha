import { realpath } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { fingerprint, type ApprovalBinding } from '../../../session/turns.js';
import type { CodingApprovalRequest } from '../approvals/approval-types.js';
import type { CodingApprovalService } from '../approvals/approval-service.js';
import type { GitHubClient } from '../github/github-client.js';
import { createCodingApprovalRequest } from '../approvals/approval-policy.js';
import { createRegisteredRepo, type CodingRepoRegistry } from '../repo/repo-registry.js';
import { normalizeProjectSlug } from '../repo/workspace-target.js';
import type { CodingSandboxRuntime } from './sandbox-runtime.js';
import { workspaceCheckouts } from './git-read-target.js';
import {
  githubAnonymousCredentialOptions, githubUrlCredentialOptions, isManagedGithubHttpsRemote,
} from './github-credential-utils.js';

interface CloneInput {
  taskId?: string;
  remoteUrl?: string;
  slug?: string;
  target?: string;
  branch?: string;
  owner?: string;
  repo?: string;
  defaultBranch?: string;
  pullRequestNumber?: number;
}

const gitObject = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

// The model can name a pull request without knowing its source branch.
// Resolve that fact before creating the decision, using the gateway's
// already bound GitHub client. Never select an account from model input.
export async function prepareCloneApproval(
  workspaceRoot: string, input: CloneInput, github?: Pick<GitHubClient, 'getPullRequest'>,
) {
  const number = input.pullRequestNumber;
  if (number === undefined) return cloneApprovalInput(workspaceRoot, input);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error('Invalid pull request number.');
  const remote = input.remoteUrl?.match(/^https:\/\/github\.com\/([\w-]+)\/([\w.-]+?)(?:\.git)?\/?$/i);
  if (!remote || !github) {
    // Owners without a bound GitHub client can still specify a branch.
    // Execution checks it against the public PR ref after checkout.
    if (!input.branch) throw new Error('A PR checkout needs the source branch or a connected GitHub account.');
    return cloneApprovalInput(workspaceRoot, input);
  }
  const [, owner, repo] = remote;
  if ((input.owner !== undefined && input.owner.toLowerCase() !== owner.toLowerCase()) ||
      (input.repo !== undefined && input.repo.toLowerCase() !== repo.toLowerCase())) {
    throw new Error('The requested pull request repository differs from the clone URL.');
  }
  const pr = await github.getPullRequest(owner, repo, number).catch(() => {
    throw new Error('GitHub could not confirm the requested pull request. No clone approval was issued.');
  });
  if (pr.number !== number || !pr.headRef || !pr.headRefOid || !gitObject.test(pr.headRefOid) ||
      pr.headRepository?.toLowerCase() !== (owner + '/' + repo).toLowerCase()) {
    throw new Error('The PR source branch, commit and repository must be confirmed on the requested remote.');
  }
  if (input.branch !== undefined && input.branch !== pr.headRef) {
    throw new Error('The requested branch differs from the GitHub pull request branch.');
  }
  return cloneApprovalInput(workspaceRoot, { ...input, owner, repo, branch: pr.headRef }, pr.headRefOid);
}

function cloneDestination(workspaceRoot: string, input: CloneInput) {
  const { taskId, remoteUrl, branch } = input;
  if (!taskId?.trim() || !remoteUrl?.trim() || !workspaceRoot) {
    throw new Error('A clone requires a task, workspace and explicit remoteUrl. Use coding_repo_clone.');
  }
  if (/^[\s-]|[\x00-\x1f\x7f?#]/.test(remoteUrl)) throw new Error('Invalid git remoteUrl.');
  if (URL.canParse(remoteUrl)) {
    const parsed = new URL(remoteUrl);
    if (parsed.username || parsed.password) throw new Error('Git remote URLs with embedded credentials are not allowed.');
  }
  if (branch && (/\s/.test(branch) || branch.startsWith('-') || branch.includes('..'))) {
    throw new Error('Invalid git branch.');
  }
  const inferred = remoteUrl.replace(/[\\/]+$/, '').split(/[/:\\]/).at(-1)?.replace(/\.git$/i, '');
  const selected = input.target?.match(/^repos\/([^/]+)$/)?.[1];
  const slug = normalizeProjectSlug(input.slug || selected || inferred || '');
  const target = 'repos/' + slug;
  if (input.target && input.target !== target) throw new Error('Clone target must match repos/<slug>.');
  return { taskId, remoteUrl, target };
}

export function cloneApprovalInput(workspaceRoot: string, input: CloneInput, pullRequestHead?: string) {
  const { branch, owner, repo, defaultBranch, pullRequestNumber } = input;
  if (pullRequestNumber !== undefined && (!Number.isSafeInteger(pullRequestNumber) || pullRequestNumber < 1)) {
    throw new Error('Invalid pull request number.');
  }
  if (pullRequestNumber !== undefined && !branch?.trim()) throw new Error('Missing PR source branch.');
  if (pullRequestHead !== undefined && (!pullRequestNumber || !gitObject.test(pullRequestHead))) {
    throw new Error('Invalid PR head.');
  }
  const { taskId, remoteUrl, target } = cloneDestination(workspaceRoot, input);
  return {
    taskId, actionType: 'repo.clone' as const, target,
    summary: 'Clone ' + remoteUrl + (branch ? ' (branch ' + branch + ')' : '') + ' into ' + target + '.' +
      (pullRequestNumber ? ' Compare HEAD with PR #' + pullRequestNumber + '.' : '') +
      (pullRequestHead ? ' Expected commit ' + pullRequestHead + '.' : ''),
    reason: 'Cloning creates a local repository checkout inside the coding workspace.',
    risk: 'This creates files under the configured workspace root and may run git network access.',
    metadata: {
      workspaceRoot: resolve(workspaceRoot), remoteUrl, ...(branch ? { branch } : {}),
      ...(pullRequestNumber ? { pullRequestNumber } : {}),
      ...(pullRequestHead ? { pullRequestHead } : {}),
      ...(owner ? { owner } : {}), ...(repo ? { repo } : {}), ...(defaultBranch ? { defaultBranch } : {}),
    },
  };
}

// A previous receipt can prevent a redundant prompt. It never authorizes a
// new operation or attests to the current remote, branch, PR or local files.
export async function existingCloneDestination(
  workspaceRoot: string, args: CloneInput,
  service: CodingApprovalService,
  getSandbox: () => Promise<CodingSandboxRuntime>,
) {
  const input = cloneDestination(workspaceRoot, args);
  const root = resolve(workspaceRoot);
  const prior = (await service.listRecords()).some(({ request, execution, status }) =>
    status === 'approved' && execution?.status === 'cloned' &&
    request.actionType === 'repo.clone' && request.taskId !== input.taskId &&
    request.target === input.target && request.metadata?.simOneEvent &&
    request.metadata.workspaceRoot === root &&
    request.metadata.remoteUrl === input.remoteUrl);
  if (!prior) return;
  const sandbox = await getSandbox();
  if (sandbox.targetKind !== 'workspace' || resolve(sandbox.workspaceRoot) !== root) return;
  for await (const { repoRelativePath } of workspaceCheckouts(sandbox, input.target)) {
    return { status: 'already_present' as const, repoRelativePath,
      message: 'The earlier destination exists. No new clone or approval ran. Use coding_repo_git_state to inspect the checkout. The current remote and PR are unverified.' };
  }
}

interface CloneExecution {
  approvalService: CodingApprovalService;
  sandbox: CodingSandboxRuntime;
  repoRegistry: CodingRepoRegistry;
  githubGitEnv?: () => Promise<Record<string, string>>;
  signal?: AbortSignal;
}

function optionalString(value: unknown) {
  return typeof value === 'string' ? value : undefined;
}

const failed = (summary: string) => ({ status: 'failed' as const, summary });
const unavailable = 'The reviewed clone is unavailable, changed or already used. Review the repository and destination again.';

/** A continuation replays the stored operation, never arguments from a model or a new message. */
export async function executeApprovedClone(
  request: CodingApprovalRequest, options: CloneExecution,
  continuation?: ApprovalBinding & { eventId: string },
) {
  const { approvalService, sandbox, signal } = options;
  const metadata = request.metadata;
  if (!request.target || request.actionType !== 'repo.clone' || !metadata ||
      metadata.workspaceRoot !== resolve(sandbox.workspaceRoot) || typeof metadata.remoteUrl !== 'string' ||
      (continuation ? !continuation.sourceEvent || continuation.sourceEvent !== metadata.simOneEvent ||
        !continuation.eventId || continuation.eventId === continuation.sourceEvent ||
        continuation.requestId !== request.id || fingerprint(JSON.stringify(request)) !== continuation.revision
        : metadata.simOneEvent !== undefined)) return failed(unavailable);

  const { remoteUrl } = metadata;
  const branch = optionalString(metadata.branch);
  if (metadata.pullRequestNumber !== undefined && (!branch?.trim() ||
      typeof metadata.pullRequestNumber !== 'number' || !Number.isSafeInteger(metadata.pullRequestNumber) ||
      metadata.pullRequestNumber < 1)) return failed(unavailable);
  if (metadata.pullRequestHead !== undefined && (!metadata.pullRequestNumber ||
      typeof metadata.pullRequestHead !== 'string' || !gitObject.test(metadata.pullRequestHead))) return failed(unavailable);
  const input = cloneApprovalInput(sandbox.workspaceRoot, {
    taskId: request.taskId, target: request.target, remoteUrl, branch, owner: optionalString(metadata.owner),
    repo: optionalString(metadata.repo), defaultBranch: optionalString(metadata.defaultBranch),
    pullRequestNumber: typeof metadata.pullRequestNumber === 'number' ? metadata.pullRequestNumber : undefined,
  }, optionalString(metadata.pullRequestHead));
  const canonical = createCodingApprovalRequest({
    ...input, metadata: { ...input.metadata, ...(continuation ? { simOneEvent: continuation.sourceEvent } : {}) },
  });
  if (canonical.dedupeKey !== request.dedupeKey) return failed(unavailable);
  const eventId = continuation?.eventId ?? request.taskId;
  const prior = await approvalService.getRecord(request.id);
  if (continuation && prior?.execution?.eventId === eventId && prior.execution.status === 'running') {
    return failed('An earlier checkout attempt is unconfirmed. Inspect the destination before trying again.');
  }
  if (prior?.execution?.eventId === eventId && prior.execution.status === 'cloned' &&
      JSON.stringify(prior.request) === JSON.stringify(request) && await sandbox.existsWorkspace(request.target + '/.git')) {
    return { status: 'cloned' as const, summary: prior.execution.summary ?? 'The approved repository checkout already exists.' };
  }
  signal?.throwIfAborted();
  try {
    // The store checks the exact request, live decision, expiry and non-use under its file lock.
    await approvalService.claimClone(request, eventId);
  } catch {
    return failed(unavailable);
  }
  let outcome;
  try {
    outcome = await checkout(input, options, !!continuation || input.metadata.pullRequestNumber !== undefined);
  } catch {
    outcome = failed(signal?.aborted
      ? 'Checkout interrupted. Inspect the destination before requesting a new clone.'
      : 'Checkout could not be verified. Check the workspace, repository access and Git configuration.');
  }
  await approvalService.settleClone(request, eventId, outcome);
  return outcome;
}

async function checkout(input: ReturnType<typeof cloneApprovalInput>, options: CloneExecution, verify: boolean) {
  const { sandbox, githubGitEnv, signal } = options;
  const { target: repoRelativePath, metadata: { remoteUrl, branch, owner, repo, defaultBranch } } = input;
  signal?.throwIfAborted();
  if (await sandbox.existsWorkspace(repoRelativePath)) return failed('Clone target already exists. Inspect the existing checkout.');
  await sandbox.mkdirWorkspace('repos', { recursive: true });
  // Do not follow a substituted repos directory outside the selected workspace.
  const repoPath = sandbox.resolveWorkspacePath(repoRelativePath);
  const repos = sandbox.resolveWorkspacePath('repos');
  if (await realpath(repos) !== resolve(await realpath(sandbox.workspaceRoot), 'repos')) {
    return failed('The repository directory does not resolve inside the approved workspace.');
  }
  const args = ['clone', ...(branch ? ['--branch', branch] : []), '--', remoteUrl, repoPath];
  const common = { timeoutSeconds: 300, signal };
  let clone = await sandbox.execFile('git', args, { ...common, ...githubAnonymousCredentialOptions() });
  signal?.throwIfAborted();
  if (clone.exitCode !== 0 && githubGitEnv && isManagedGithubHttpsRemote(remoteUrl) &&
      !await sandbox.existsWorkspace(repoRelativePath)) {
    clone = await sandbox.execFile('git', args, { ...common, ...(await githubUrlCredentialOptions(remoteUrl, githubGitEnv)) });
  }
  signal?.throwIfAborted();
  if (clone.exitCode !== 0) {
    return failed('Git clone exited with code ' + clone.exitCode + '. Check repository access, the branch and sandbox availability.');
  }
  if (!await sandbox.existsWorkspace(repoRelativePath + '/.git')) {
    return failed('Git exited successfully but the checkout is missing. Inspect the approved destination.');
  }
  const outcome = verify ? await verifyCheckout(input, options)
    : { status: 'cloned' as const, summary: 'Git created the approved repository checkout. Branch and HEAD were not checked.' };
  signal?.throwIfAborted();
  if (outcome.status === 'failed') return outcome;
  const record = createRegisteredRepo({
    slug: repoRelativePath.slice('repos/'.length), repoRelativePath, repoPath, remoteUrl,
    owner, repo, defaultBranch: defaultBranch ?? branch,
  });
  await options.repoRegistry.upsert(record);
  return { ...outcome, repo: record };
}

// Only project bounded, validated identifiers. Git stderr, credentials, host
// paths and the contents of changed files never reach the public response.
async function verifyCheckout(input: ReturnType<typeof cloneApprovalInput>, options: CloneExecution) {
  const { target, metadata: { remoteUrl, branch, pullRequestNumber } } = input;
  const { sandbox, signal, githubGitEnv } = options;
  const lines = ['Cloned into ' + target + '.'];
  const read = async (args: string[], authenticated = false) => {
    signal?.throwIfAborted();
    const credentials = authenticated ? await githubUrlCredentialOptions(remoteUrl, githubGitEnv)
      : githubAnonymousCredentialOptions();
    const result = await sandbox.execFile('git', ['-C', sandbox.resolveWorkspacePath(target), ...args], {
      signal, timeoutSeconds: 30, ...credentials,
    });
    return result.exitCode === 0 ? result.stdout.trim() : undefined;
  };
  try {
    const origin = await read(['remote', 'get-url', 'origin']);
    const actual = await read(['symbolic-ref', '--short', 'HEAD']);
    const head = await read(['rev-parse', '--verify', 'HEAD']);
    const status = await read(['status', '--porcelain']);
    const remoteName = /^(?:https:\/\/|git@)[\w.-]+[/:][\w./-]{1,120}$/.test(remoteUrl)
      ? remoteUrl : basename(remoteUrl);
    lines.push(origin === remoteUrl ? 'Origin verified' + (/^[\w@.:/-]{1,155}$/.test(remoteName) ? ' ' + remoteName : '') + '.'
      : 'Origin does not match the reviewed remote or could not be read.');
    const branchLabel = actual && /^[\w./-]{1,120}$/.test(actual) ? 'Branch ' + actual : 'Current branch';
    lines.push(!actual ? 'Branch unverified.' : branch && actual !== branch
      ? branchLabel + ' differs from the requested branch.'
      : branchLabel === 'Current branch' ? 'Git confirmed the current branch.' : branchLabel + '.');
    const sha = head && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) ? head : undefined;
    lines.push(sha ? 'HEAD ' + sha + '.' : 'HEAD unverified.');
    lines.push(status === undefined ? 'Git status unavailable.' : status ? 'Working tree dirty.' : 'Working tree clean.');
    let verified = origin === remoteUrl && Boolean(sha && actual) && (!branch || actual === branch) && status === '';
    if (pullRequestNumber) {
      const ref = 'refs/pull/' + pullRequestNumber + '/head';
      let remote;
      if (origin === remoteUrl && sha) {
        const args = ['ls-remote', '--exit-code', '--', remoteUrl, ref];
        const result = await read(args) ?? (githubGitEnv && isManagedGithubHttpsRemote(remoteUrl)
          ? await read(args, true) : undefined);
        const [hash, name] = result?.split(/\s+/) ?? [];
        if (name === ref && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash ?? '')) remote = hash;
      }
      lines.push(!remote ? 'PR #' + pullRequestNumber + ' head could not be verified.'
        : 'HEAD ' + (remote === sha ? 'matches' : 'does not match') + ' PR #' + pullRequestNumber + ' (' + remote + ').');
      const approvedHead = input.metadata.pullRequestHead;
      if (approvedHead && approvedHead !== sha) lines.push('HEAD differs from the commit reviewed for approval.');
      verified = verified && remote === sha && (!approvedHead || approvedHead === sha);
    }
    if (verified) return { status: 'cloned' as const, summary: lines.join(' ') };
  } catch {
    lines.push('Checkout verification was interrupted.');
  }
  return failed(lines.join(' ') + ' Verification failed. Inspect the existing checkout before continuing.');
}
