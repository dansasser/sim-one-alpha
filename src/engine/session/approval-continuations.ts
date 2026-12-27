import { isDeepStrictEqual } from 'node:util';
import { resolveCodingWorkspaceRoot } from '../../core/config/runtime-root.js';
import { createSharedCodingApprovalService } from '../approvals/shared-approval-service.js';
import { isExpired, requiresCodingApproval } from '../workers/coding-worker/approvals/approval-policy.js';
import { CloneAlreadySettledError } from '../workers/coding-worker/approvals/approval-service.js';
import type { CodingApprovalRequest, CodingApprovalRecord } from '../workers/coding-worker/approvals/approval-types.js';
import { reconcileCloneCheckpoint } from '../workers/coding-worker/session/approval-checkpoint.js';
import type { GoromboSessionDatabase } from './session-database.js';
import type { Access } from './session-grants.js';
import { fingerprint, type ApprovalContinuation } from './turns.js';

export const revisionOf = (request: CodingApprovalRequest) => fingerprint(JSON.stringify(request));

export function currentSource(db: GoromboSessionDatabase, session: string, event: string) {
  const turn = db.turns.last(session);
  const generation = db.getActiveRuntimeGeneration(session);
  const original = db.getSessionNormalizedMessageEvent({ sessionId: session, eventId: event });
  return turn?.event === event && turn.submission && turn.submission === original?.delivery.submissionId &&
    turn.generation === generation?.generation && turn.instance === generation.instanceId &&
    turn.instance === original.delivery.instanceId ? turn : undefined;
}

// A summary is never executable. Older requests and other tools have no
// authenticated argument set and executor for a one-time continuation.
export function canContinue(request: CodingApprovalRequest, env: Record<string, unknown>) {
  const data = request.metadata;
  return request.actionType === 'repo.clone' && /^repos\/[\w][\w.-]*$/.test(request.target ?? '') &&
    typeof data?.remoteUrl === 'string' && !!data.remoteUrl.trim() &&
    !/[\u0000-\u001f?#]|:\/\/[^/]*@/.test(data.remoteUrl) &&
    (data.branch === undefined || typeof data.branch === 'string') &&
    (data.pullRequestNumber === undefined || (typeof data.pullRequestNumber === 'number' &&
      Number.isSafeInteger(data.pullRequestNumber) && data.pullRequestNumber > 0 &&
      typeof data.branch === 'string' && !!data.branch.trim())) &&
    (data.pullRequestHead === undefined || (data.pullRequestNumber !== undefined &&
      typeof data.pullRequestHead === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(data.pullRequestHead))) &&
    data.workspaceRoot === resolveCodingWorkspaceRoot({ env });
}

export function actionView(db: GoromboSessionDatabase, grant: Access, record: CodingApprovalRecord,
  env: Record<string, unknown>) {
  const { request } = record;
  const eventId = request.metadata?.simOneEvent;
  const sessionId = grant.sessionId;
  if (typeof eventId !== 'string' || !requiresCodingApproval(request.actionType) ||
      !db.getSessionNormalizedMessageEvent({ sessionId, eventId })) return;
  const source = currentSource(db, sessionId, eventId);
  const eligible = source?.state === 'running' || source?.state === 'completed';
  const status = record.status === 'pending' && isExpired(request) ? 'expired'
    : record.status === 'pending' && !eligible
    ? source?.state === 'stopped' ? 'cancelled' : 'stale'
    : record.status === 'denied' && record.decision?.reason?.startsWith('cancel:') ? 'cancelled' : record.status;
  const resume = db.turns.continuation(request.id);
  const turn = resume?.event ? db.turns.get(sessionId, resume.intent) : undefined;
  const execution = (record as CodingApprovalRecord & { execution?: { eventId: string; status: string } }).execution;
  const clone = canContinue(request, env);
  return {
    id: request.id, revision: revisionOf(request), status, type: request.actionType, source: eventId,
    project: grant.projectId, summary: request.summary, target: request.target, risk: request.risk,
    expires: request.expiresAt, canResume: status === 'pending' && clone && grant.permissions.includes('send'),
    ...(clone && { remote: request.metadata?.remoteUrl, branch: request.metadata?.branch,
      pullRequestNumber: request.metadata?.pullRequestNumber, pullRequestHead: request.metadata?.pullRequestHead }),
    ...(resume && resume.session === sessionId && resume.sourceEvent === eventId && {
      continuation: {
        state: turn?.state ?? resume.state, receipt: turn?.event, generation: turn?.generation,
        ...(execution && execution.eventId === turn?.event && { execution: execution.status }),
      },
    }),
  };
}

// Reconcile only explicit desktop continuation intents. Waiting for the source
// to finish and a host restart both pass through this same admission check.
// No grant tokens, prompts or clone arguments are recovered from the client.
export async function reconcileApproval(db: GoromboSessionDatabase, pending: ApprovalContinuation,
  env: Record<string, unknown>, admit: (grant: Access, pending: ApprovalContinuation) => void) {
  const { sourceEvent, requestId, session, revision, intent, grantId } = pending;
  const record = await createSharedCodingApprovalService(env).getRecord(requestId);
  const saved = db.turns.continuation(requestId);
  if (saved?.state !== 'waiting' || saved.attempt !== pending.attempt || saved.intent !== intent || saved.grantId !== grantId) return;
  const end = async (state: Parameters<typeof db.turns.endWaiting>[1]) => {
    db.turns.endWaiting(pending, state);
    if (record && state !== 'uncommitted') await reconcileCloneCheckpoint(record, env, state)
      .catch(() => console.warn('Unable to record the end of a waiting clone.'));
  };
  if (record?.status === 'pending' || !record) return end('uncommitted');
  if (record.status === 'expired' || isExpired(record.request)) return end('expired');
  if (record.status !== 'approved' || !record.decision?.approved ||
      record.decision.requestId !== requestId || record.decision.decidedBy !== 'desktop:' + grantId ||
      record.decision.reason !== 'resume:' + intent) return end('cancelled');
  const grant = db.grants.authorizeById(grantId, String(env.GOROMBO_CODING_PROJECT_ID || 'default'), session);
  if (!grant?.permissions.includes('decide') || !grant.permissions.includes('send')) return end('revoked');
  const source = currentSource(db, session, sourceEvent);
  if (!source || revisionOf(record.request) !== revision ||
      record.request.metadata?.simOneEvent !== sourceEvent || !canContinue(record.request, env)) return end('stale');
  if (source.state === 'running') return;
  if (source.state !== 'completed') return end('cancelled');
  admit(grant, pending);
}

// A recovered Flue submission may settle without re-entering a worker that
// was killed after claiming the checkout. Never repeat that filesystem write.
export async function finishInterruptedClone(db: GoromboSessionDatabase, requestId: string,
  env: Record<string, unknown>) {
  const binding = db.turns.continuation(requestId);
  if (!binding?.event || binding.state !== 'admitted') return;
  const turn = db.turns.get(binding.session, binding.intent);
  if (turn?.event !== binding.event || !['completed', 'failed', 'stopped'].includes(turn.state)) return;
  const service = createSharedCodingApprovalService(env);
  const saved = await service.getRecord(requestId);
  if (!saved || saved.execution?.status !== 'running' || saved.execution.eventId !== turn.event ||
      saved.request.actionType !== 'repo.clone' || revisionOf(saved.request) !== binding.revision ||
      saved.request.metadata?.simOneEvent !== binding.sourceEvent) return;
  if (saved.status !== 'approved' || saved.decision?.approved !== true ||
      saved.decision.requestId !== requestId || saved.decision.decidedBy !== 'desktop:' + binding.grantId ||
      saved.decision.reason !== 'resume:' + binding.intent || turn.grantId !== binding.grantId) {
    throw new Error('No matching checkout decision.');
  }
  let conflict: CloneAlreadySettledError | undefined;
  try {
    await service.settleClone(saved.request, turn.event, { status: 'failed',
      summary: 'Checkout was interrupted before verification. Inspect the destination before trying again.' });
  } catch (error) {
    if (!(error instanceof CloneAlreadySettledError)) throw error;
    conflict = error;
  }
  // Startup recovery, an authorized status read and the worker can race.
  // Project only the durable winner of this exact admitted operation.
  const result = await service.getRecord(requestId);
  if (!result || result.status !== 'approved' || result.execution?.eventId !== turn.event ||
      !['failed', 'cloned'].includes(result.execution.status) ||
      revisionOf(result.request) !== binding.revision || !isDeepStrictEqual(result.decision, saved.decision) ||
      !isDeepStrictEqual(db.turns.continuation(requestId), binding)) {
    throw conflict ?? new Error('No matching terminal checkout.');
  }
  await reconcileCloneCheckpoint(result, env);
}
