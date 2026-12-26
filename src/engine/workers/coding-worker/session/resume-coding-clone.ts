import { createGoromboRuntimePaths, resolveCodingWorkspaceRoot, resolveGoromboRuntimeRoot } from '../../../../core/config/runtime-root.js';
import { createSharedCodingApprovalService, resolveCodingApprovalRoot } from '../../../approvals/shared-approval-service.js';
import type { ApprovalBinding } from '../../../session/turns.js';
import { assertApprovalRootOutsideWorkspace, prepareCodingWorkspace, runtimeCodingWorkerGithubMcp } from '../coding-worker.js';
import { JsonFileCodingRepoRegistry } from '../repo/repo-registry.js';
import { executeApprovedClone } from '../tools/approved-clone.js';
import { createFlueLocalCodingSandbox } from '../tools/sandbox-runtime.js';
import type { CodingDisposition } from './delegated-execution.js';
import { reconcileCloneCheckpoint } from './approval-checkpoint.js';

/** Flue approval continuation called only after the parent resolves the new
 * trusted delivery and loads its protocols. Git and registry writes stay here. */
export async function resumeCodingClone(
  eventId: string, binding: ApprovalBinding, signal: AbortSignal,
  env: Record<string, unknown> = process.env,
): Promise<CodingDisposition> {
  const runtimeRoot = resolveGoromboRuntimeRoot({ env });
  const workspaceRoot = resolveCodingWorkspaceRoot({ env });
  const approvalService = createSharedCodingApprovalService(env);
  assertApprovalRootOutsideWorkspace(resolveCodingApprovalRoot(env), workspaceRoot);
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
    // A checkpoint write failure must not re-execute an approved side effect.
    // The local owner status route repairs it from the durable execution.
    await approvalService.getRecord(binding.requestId)
      .then(saved => saved && reconcileCloneCheckpoint(saved, env))
      .catch(() => console.warn('Unable to update the original clone checkpoint.'));
    return { status, summary, taskId };
  } catch {
    return failed;
  }
}
