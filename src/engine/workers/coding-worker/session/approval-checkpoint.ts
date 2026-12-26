import { join } from 'node:path';
import { createGoromboRuntimePaths, resolveGoromboRuntimeRoot } from '../../../../core/config/runtime-root.js';
import type { CodingApprovalRecord } from '../approvals/approval-types.js';
import { createCodingWorkerEvent } from '../events/coding-worker-events.js';
import { JsonFileCodingTaskRunStore } from './task-run-store.js';

// The new Flue submission owns the effect. The original worker still needs a
// terminal checkpoint, while its request and the original chat stay intact.
export async function reconcileCloneCheckpoint(
  record: CodingApprovalRecord, env: Record<string, unknown>, continuation?: string,
) {
  const { request, execution, decision } = record;
  const scope = request.metadata?.simOneDelivery;
  if (request.actionType !== 'repo.clone' || !request.metadata?.simOneEvent ||
      typeof scope !== 'string' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(scope)) return;
  const final = execution?.status === 'cloned' || execution?.status === 'failed' ? execution : undefined;
  const ended = ['revoked', 'cancelled', 'expired', 'stale'].includes(continuation ?? '');
  const recordedOnly = record.status === 'approved' && !decision?.reason?.startsWith('resume:');
  if (!final && !ended && !recordedOnly && !['denied', 'expired', 'cancelled'].includes(record.status)) return;
  const paths = createGoromboRuntimePaths(resolveGoromboRuntimeRoot({ env }));
  const store = JsonFileCodingTaskRunStore.atStateRoot(join(paths.codingWorkerState, 'deliveries', scope));
  const task = await store.get(request.taskId);
  const pending = task?.events.at(-1);
  if (task?.status !== 'awaiting_approval' || pending?.type !== 'coding.approval.requested' ||
      pending.evidence?.[0] !== request.id) return;
  const status = final?.status === 'cloned' ? 'cloned' : final ? 'failed' : 'blocked';
  const summary = final?.summary ?? (recordedOnly ? 'Approval recorded without starting a checkout.'
    : 'Checkout did not run. The request was ' + (ended ? continuation : record.status) + '.');
  task.events.push(createCodingWorkerEvent({
    type: 'coding.approval.completed', taskId: task.taskId, status, summary,
    evidence: [request.id, ...(final ? [final.eventId] : [])],
  }));
  // A checkout is evidence for this action only. It cannot set the goal graph
  // to done or stand in for verification of a broader coding assignment.
  if (task.goalGraph) task.goalGraph.loop.reason = summary;
  await store.upsert({ ...task, status, updatedAt: new Date().toISOString() });
}
