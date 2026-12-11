import type {
  GoalTaskGraph,
  GoalTaskNode,
  ProposedGoalTaskGraph,
} from '../../../../core/schemas/goal-graph.js';

/**
 * Pure validation + application rules for goal task-graph updates (delivery
 * slice 3). No framework imports and no state mechanism: unit-testable in
 * isolation, and the single place where plan legality is decided. Ported from
 * the proven flue-coding-agent `plan-validation.ts` onto the slice-1 contracts.
 *
 * The model revises the whole plan per `update_plan` call with a
 * revision compare-and-swap; `attempts` are owned by the goal loop, not the
 * model.
 */

export const MAX_GOAL_GRAPH_NODES = 64;

export interface RejectedGoalGraphUpdate {
  ok: false;
  errors: string[];
}

export interface AppliedGoalGraphUpdate {
  ok: true;
  graph: GoalTaskGraph;
  readyIds: string[];
  reopened: string[];
  resetDependents: string[];
}

/** Legal status transitions, compared against the node's current status. */
const LEGAL_TRANSITIONS: Record<string, readonly string[]> = {
  pending: ['pending', 'running', 'blocked'],
  running: ['running', 'verified', 'blocked', 'failed'],
  blocked: ['blocked', 'running', 'pending', 'failed'],
  failed: ['failed', 'pending'],
  verified: ['verified', 'pending'], // verified -> pending is a reopen
};

function isAcyclic(nodes: Array<{ id: string; dependsOn: string[] }>): boolean {
  // Kahn's algorithm on the dependency graph.
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const node of nodes) {
    indegree.set(node.id, node.dependsOn.length);
    for (const dep of node.dependsOn) {
      dependents.set(dep, [...(dependents.get(dep) ?? []), node.id]);
    }
  }
  const queue = nodes.filter((node) => (indegree.get(node.id) ?? 0) === 0).map((node) => node.id);
  let seen = 0;
  while (queue.length > 0) {
    const id = queue.shift() as string;
    seen += 1;
    for (const dependent of dependents.get(id) ?? []) {
      const next = (indegree.get(dependent) ?? 0) - 1;
      indegree.set(dependent, next);
      if (next === 0) {
        queue.push(dependent);
      }
    }
  }
  return seen === nodes.length;
}

/** Transitive dependents of `id` (nodes that directly or indirectly depend on it). */
export function transitiveDependents(id: string, nodes: GoalTaskNode[]): Set<string> {
  const result = new Set<string>();
  const frontier = [id];
  while (frontier.length > 0) {
    const current = frontier.pop() as string;
    for (const node of nodes) {
      if (node.dependsOn.includes(current) && !result.has(node.id)) {
        result.add(node.id);
        frontier.push(node.id);
      }
    }
  }
  return result;
}

function deriveReadyIds(graph: GoalTaskGraph): string[] {
  const verified = new Set(
    graph.nodes.filter((node) => node.status === 'verified').map((node) => node.id),
  );
  return graph.nodes
    .filter((node) => node.status === 'pending' && node.dependsOn.every((dep) => verified.has(dep)))
    .map((node) => node.id);
}

/**
 * Validates a proposed graph against the current one and returns the applied
 * result: revision bumped, attempts preserved by node id, reopen resets
 * applied. Never mutates the input.
 */
export function applyGoalGraphUpdate(
  proposed: ProposedGoalTaskGraph,
  current: GoalTaskGraph,
): RejectedGoalGraphUpdate | AppliedGoalGraphUpdate {
  const errors: string[] = [];

  // 1. Compare-and-swap on revision.
  if (proposed.revision !== current.revision) {
    return {
      ok: false,
      errors: [
        `stale revision: proposed ${proposed.revision}, current ${current.revision}. ` +
          'Re-read the plan and resubmit with the current revision.',
      ],
    };
  }

  // 2. Goal.
  if (typeof proposed.goal !== 'string' || proposed.goal.trim().length === 0) {
    errors.push('goal must be a non-empty string.');
  }

  // 3. Node list basics.
  const nodes = proposed.nodes ?? [];
  if (nodes.length === 0) {
    errors.push('a plan needs at least one node (trivial tasks: one node).');
  }
  if (nodes.length > MAX_GOAL_GRAPH_NODES) {
    errors.push(`too many nodes: ${nodes.length} (max ${MAX_GOAL_GRAPH_NODES}).`);
  }
  const ids = new Set<string>();
  for (const node of nodes) {
    if (typeof node.id !== 'string' || node.id.trim().length === 0) {
      errors.push('every node needs a non-empty id.');
      continue;
    }
    if (ids.has(node.id)) {
      errors.push(`duplicate node id: ${node.id}`);
    }
    ids.add(node.id);
    if (typeof node.title !== 'string' || node.title.trim().length === 0) {
      errors.push(`node ${node.id}: title must be non-empty.`);
    }
    if (!LEGAL_TRANSITIONS[node.status]) {
      errors.push(`node ${node.id}: unknown status '${String(node.status)}'.`);
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }

  // 4. Removals: only when nothing depends on the removed node. Checked before
  // dependency validation so the error names the real problem.
  for (const previous of current.nodes) {
    if (ids.has(previous.id)) {
      continue;
    }
    const dependedOnBy = nodes.filter((node) => (node.dependsOn ?? []).includes(previous.id));
    if (dependedOnBy.length > 0) {
      errors.push(
        `node ${previous.id} cannot be removed: ` +
          dependedOnBy.map((node) => node.id).join(', ') +
          ' still depend(s) on it.',
      );
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }

  // 5. Dependencies: known ids, no self-dependency, acyclic.
  for (const node of nodes) {
    const deps = node.dependsOn ?? [];
    if (new Set(deps).size !== deps.length) {
      errors.push(`node ${node.id}: duplicate entries in dependsOn.`);
    }
    for (const dep of deps) {
      if (!ids.has(dep)) {
        errors.push(`node ${node.id}: dependsOn references unknown id '${dep}'.`);
      }
      if (dep === node.id) {
        errors.push(`node ${node.id}: cannot depend on itself.`);
      }
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  if (!isAcyclic(nodes.map((node) => ({ id: node.id, dependsOn: node.dependsOn ?? [] })))) {
    errors.push('the dependency graph must be acyclic (a cycle was found).');
    return { ok: false, errors };
  }

  // 6. Transitions + evidence + reopen rules.
  const currentById = new Map(current.nodes.map((node) => [node.id, node]));
  const reopened: string[] = [];
  const resultNodes: GoalTaskNode[] = [];
  for (const node of nodes) {
    const previous = currentById.get(node.id);
    const deps = node.dependsOn ?? [];
    const attempts = previous ? previous.attempts : 0;
    if (previous === undefined) {
      // New nodes cannot start verified — work must be evidenced.
      if (node.status === 'verified') {
        errors.push(`node ${node.id}: new nodes cannot start as 'verified'.`);
        continue;
      }
      resultNodes.push({
        id: node.id,
        title: node.title,
        status: node.status,
        dependsOn: deps,
        attempts,
        evidence: null,
        reopenReason: null,
      });
      continue;
    }
    const legal = LEGAL_TRANSITIONS[previous.status] ?? [];
    if (!legal.includes(node.status)) {
      errors.push(
        `node ${node.id}: illegal transition ${previous.status} -> ${node.status} ` +
          `(legal: ${legal.join(', ')}).`,
      );
      continue;
    }
    // dependsOn is editable only while the node is not in flight.
    const depsChanged =
      JSON.stringify([...deps].sort()) !== JSON.stringify([...previous.dependsOn].sort());
    if (depsChanged && (previous.status === 'running' || previous.status === 'verified')) {
      errors.push(`node ${node.id}: dependsOn cannot change while ${previous.status}.`);
      continue;
    }
    // verified requires evidence (kept from previous if not re-supplied).
    let evidence = node.evidence !== undefined && node.evidence !== null ? node.evidence : previous.evidence;
    if (node.status === 'verified' && (!evidence || evidence.trim().length === 0)) {
      errors.push(`node ${node.id}: 'verified' requires non-empty evidence.`);
      continue;
    }
    // Reopen: verified -> pending requires a reason.
    let reopenReason = previous.reopenReason;
    if (previous.status === 'verified' && node.status === 'pending') {
      const reason = node.reopenReason;
      if (!reason || reason.trim().length === 0) {
        errors.push(`node ${node.id}: reopening a verified node requires a reopenReason.`);
        continue;
      }
      reopenReason = reason;
      evidence = null;
      reopened.push(node.id);
    }
    if (node.status === 'verified') {
      reopenReason = null;
    }
    resultNodes.push({
      id: node.id,
      title: node.title,
      status: node.status,
      dependsOn: deps,
      attempts,
      evidence,
      reopenReason,
    });
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  // 7. Reopen resets: transitive dependents go back to pending, evidence cleared.
  const resetIds = new Set<string>();
  for (const id of reopened) {
    for (const dependent of transitiveDependents(id, resultNodes)) {
      resetIds.add(dependent);
    }
  }
  for (const node of resultNodes) {
    if (resetIds.has(node.id) && node.status !== 'pending') {
      node.status = 'pending';
      node.evidence = null;
    }
  }

  const graph: GoalTaskGraph = {
    revision: current.revision + 1,
    goal: proposed.goal.trim(),
    nodes: resultNodes,
  };
  return {
    ok: true,
    graph,
    readyIds: deriveReadyIds(graph),
    reopened,
    resetDependents: [...resetIds],
  };
}