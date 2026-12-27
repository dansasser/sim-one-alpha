import { join } from 'node:path';
import { createGoromboRuntimePaths, resolveGoromboRuntimeRoot } from '../../../../core/config/runtime-root.js';
import type { CodingApprovalRecord } from '../approvals/approval-types.js';
import { createCodingWorkerEvent } from '../events/coding-worker-events.js';
import { goalGraphToPlanItems } from '../goal-graph/store-mapping.js';
import { MAX_GOAL_GRAPH_NODES } from '../goal-graph/plan-validation.js';
import { JsonFileCodingTaskRunStore, type CodingTaskRunRecord } from './task-run-store.js';

export const checkoutStep = { id: 'checkout', title: 'Clone and verify the approved checkout' } as const;

function projectCheckout(task: CodingTaskRunRecord, status: 'cloned' | 'failed' | 'blocked', summary: string) {
  const state = task.goalGraph;
  if (!state) return;
  const { graph, loop } = state;
  // A successful action is not a passing check. A later coding assignment
  // still needs its own graph, checks and settlement.
  if (status === 'cloned') {
    state.loop = { ...loop, phase: 'cloned', evidence: summary, reason: null };
  } else {
    state.loop = { ...loop, phase: 'stuck', reason: summary };
  }
  // Only resolve the dedicated checkout step. Arbitrary node titles and
  // prompts cannot certify another goal or its dependencies.
  const checkout = graph.nodes.find(node => node.status === 'running' &&
    node.id === checkoutStep.id && node.title === checkoutStep.title &&
    node.dependsOn.every(id => graph.nodes.some(dep => dep.id === id && dep.status === 'verified')));
  for (const node of graph.nodes) {
    if (node.status !== 'running') continue;
    if (node === checkout) {
      node.status = status === 'cloned' ? 'verified' : status;
      node.evidence = summary;
      node.reopenReason = null;
    } else {
      node.status = 'pending';
    }
  }
  // Older or unplanned delegates may have no dedicated step. Preserve their
  // work and record only the actual checkout as a separate piece of evidence.
  if (!checkout && status === 'cloned' && graph.nodes.length < MAX_GOAL_GRAPH_NODES &&
      !graph.nodes.some(node => node.id === 'repo.clone')) {
    graph.nodes.push({ id: 'repo.clone', title: checkoutStep.title, status: 'verified',
      evidence: summary, dependsOn: [], attempts: 1, reopenReason: null });
  }
  graph.revision++;
  task.plan = goalGraphToPlanItems(graph);
}

// The new Flue submission owns the effect. The original worker still needs a
// terminal checkpoint, while its request and the original chat stay intact.
export async function reconcileCloneCheckpoint(
  record: CodingApprovalRecord, env: Record<string, unknown>, continuation?: string,
) {
  const { request, execution, decision } = record;
  const scope = request.metadata?.simOneDelivery;
  if (request.actionType !== 'repo.clone' || !request.metadata?.simOneEvent ||
      typeof scope !== 'string' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(scope)) return;
  if (execution?.status === 'running') return;
  const final = execution;
  if (final && (record.status !== 'approved' || !final.eventId || final.eventId === request.metadata.simOneEvent)) return;
  const ended = ['revoked', 'cancelled', 'expired', 'stale'].includes(continuation ?? '');
  const recordedOnly = record.status === 'approved' && !decision?.reason?.startsWith('resume:');
  if (!final && !ended && !recordedOnly && !['denied', 'expired', 'cancelled'].includes(record.status)) return;
  const paths = createGoromboRuntimePaths(resolveGoromboRuntimeRoot({ env }));
  const store = JsonFileCodingTaskRunStore.atStateRoot(join(paths.codingWorkerState, 'deliveries', scope));
  const task = await store.get(request.taskId);
  const last = task?.events.at(-1);
  if (!task || !last || last.taskId !== request.taskId || last.evidence?.[0] !== request.id) return;
  // A pre-upgrade checkout may already have its durable terminal event.
  // Repair only the matching projection, never append another receipt.
  const repair = task.status === 'cloned' && task.goalGraph?.loop.phase === 'stuck' &&
    last.type === 'coding.approval.completed' && last.status === 'cloned' &&
    final?.status === 'cloned' && last.evidence[1] === final.eventId;
  if (!repair && (task.status !== 'awaiting_approval' || last.type !== 'coding.approval.requested')) return;
  const status = final?.status === 'cloned' ? 'cloned' : final ? 'failed' : 'blocked';
  const summary = final?.summary ?? (final ? (status === 'cloned' ? 'The approved checkout completed.' : 'The checkout failed.')
    : recordedOnly ? 'Approval recorded without starting a checkout.'
    : 'Checkout did not run. The request was ' + (ended ? continuation : record.status) + '.');
  if (!repair) task.events.push(createCodingWorkerEvent({
    type: 'coding.approval.completed', taskId: task.taskId, status, summary,
    evidence: [request.id, ...(final ? [final.eventId] : [])],
  }));
  projectCheckout(task, status, summary);
  await store.upsert({ ...task, status, updatedAt: new Date().toISOString() });
}
