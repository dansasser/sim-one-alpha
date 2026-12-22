import { verifyResearchResult } from '../../../qa/research-verification.js';
import {
  allGoalNodesVerified,
  deriveReadyGoalNodes,
  type GoalLoopBudgets,
} from '../../../../core/schemas/goal-graph.js';
import { EvidenceLedger, EMPTY_LEDGER } from './evidence-ledger.js';
import type { ResearchStatePort } from './research-state.js';

/**
 * The researcher enforcement seam (researcher worker execution core).
 *
 * Invoked from the worker agent's `useAgentFinish` callback at every
 * would-stop point: reads the durable research state through the port, runs
 * the bounded-loop decision (the research agent's proven seam logic), persists
 * the updated loop/graph state, and appends the continuation signal when the
 * goal is not evidenced complete and budget remains. Done/stuck settle with no
 * signal.
 *
 * Bounds (the loop can never run eternally): a global iteration cap, a
 * no-progress detector, and per-node attempt caps. Completion is
 * all-nodes-verified AND the evidence gate passing AND a report written — the
 * same evidence discipline the research agent enforces.
 *
 * The seam performs no workspace I/O of its own beyond the artifact verification
 * check; the only state surface it touches is the research run store through
 * the port. It is the sole writer at the stop point, so the read-compute-mutate
 * sequence is atomic in practice (matching the coding worker's goal-graph seam).
 */

/** The signal sink the seam appends through (matches AgentFinishContext.append). */
export interface ResearchSeamSignalSink {
  append(message: {
    kind: 'signal';
    type: string;
    body: string;
    tagName?: string;
  }): void;
}

export interface ResearchSeamOptions {
  port: ResearchStatePort;
  budgets: GoalLoopBudgets;
  /** Workspace directory checked for the report deliverable. */
  workspace: string;
}

export interface ResearchSeamResult {
  /** The signal appended, when the loop continues (null when it settles). */
  appendedType: string | null;
  settled: boolean;
  phase: string;
  iteration: number;
}

export async function runResearchSeam(
  sink: ResearchSeamSignalSink,
  options: ResearchSeamOptions,
): Promise<ResearchSeamResult> {
  const state = await options.port.read();
  const phase = state.loop.phase;
  if (phase !== 'working') {
    // done or stuck: settle, no signal.
    return { appendedType: null, settled: true, phase, iteration: state.loop.iteration };
  }

  const gate = EvidenceLedger.fromDoc(state.ledger ?? EMPTY_LEDGER).gate();
  const reportExists = verifyResearchResult(options.workspace, { taskId: options.port.taskId, state }).verdict === 'pass';
  const complete = allGoalNodesVerified(state.graph) && gate.pass && reportExists;

  const iteration = state.loop.iteration + 1;
  const signature = `${state.graph.revision}|${gate.pass}|${gate.citationCount}|${gate.claimCount}`;
  const noProgressStreak =
    signature === state.loop.lastSignature ? state.loop.noProgressStreak + 1 : 0;
  const baseLoop = {
    ...state.loop,
    iteration,
    noProgressStreak,
    lastSignature: signature,
  };

  // Bound 1: global iteration cap.
  if (iteration > options.budgets.maxIterations) {
    await options.port.mutate((previous) => ({
      ...previous,
      loop: { ...baseLoop, phase: 'stuck' },
    }));
    sink.append({
      kind: 'signal',
      type: 'goal-loop-budget-exhausted',
      tagName: 'goal-loop',
      body:
        `The iteration budget (${options.budgets.maxIterations} recheck cycles) is exhausted. ` +
        'Stop working now. Report to the operator: what you completed, what remains, what blocked you, ' +
        'and the current state of the evidence gate and plan.',
    });
    return { appendedType: 'goal-loop-budget-exhausted', settled: true, phase: 'stuck', iteration };
  }

  // Bound 2: no-progress detector — identical ledger/graph state three running
  // times means nothing is changing that matters.
  if (noProgressStreak >= 3) {
    await options.port.mutate((previous) => ({
      ...previous,
      loop: { ...baseLoop, phase: 'stuck' },
    }));
    sink.append({
      kind: 'signal',
      type: 'goal-loop-no-progress',
      tagName: 'goal-loop',
      body:
        'Three consecutive cycles produced identical evidence-gate and plan state — you are not making ' +
        'progress. Stop working. Report to the operator what you tried, what the gate shows, and what you ' +
        'believe is blocking you.',
    });
    return { appendedType: 'goal-loop-no-progress', settled: true, phase: 'stuck', iteration };
  }

  // Bound 3: per-node attempt caps.
  let overCapNodeId: string | null = null;
  let attemptsChanged = false;
  const nodesAfterAttempts = state.graph.nodes.map((node) => {
    if (node.status !== 'running') return node;
    attemptsChanged = true;
    const attempts = node.attempts + 1;
    if (attempts > options.budgets.nodeAttemptCap && overCapNodeId === null) {
      overCapNodeId = node.id;
    }
    return { ...node, attempts };
  });
  if (overCapNodeId !== null) {
    const escalatedId = overCapNodeId;
    const escalated = nodesAfterAttempts.map((node) =>
      node.id === escalatedId ? { ...node, status: 'failed' as const } : node,
    );
    await options.port.mutate((previous) => ({
      ...previous,
      graph: { ...previous.graph, nodes: escalated },
      loop: { ...baseLoop, phase: 'stuck' },
    }));
    sink.append({
      kind: 'signal',
      type: 'goal-loop-node-cap',
      tagName: 'goal-loop',
      body:
        `Node ${escalatedId} exceeded its attempt cap (${options.budgets.nodeAttemptCap}) and is now failed. ` +
        'Stop working on it. Report to the operator what blocked it and what would unblock it.',
    });
    return { appendedType: 'goal-loop-node-cap', settled: true, phase: 'stuck', iteration };
  }

  const nextGraph = attemptsChanged ? { ...state.graph, nodes: nodesAfterAttempts } : state.graph;
  await options.port.mutate((previous) => ({
    ...previous,
    graph: nextGraph,
    loop: baseLoop,
  }));

  if (complete) {
    sink.append({
      kind: 'signal',
      type: 'research-ready-to-complete',
      body: 'The report matches the verified plan and ledger. Call mark_task_complete with your evidence.',
    });
    return { appendedType: 'research-ready-to-complete', settled: false, phase: 'working', iteration };
  }

  // Not complete: point at the next ready node, or unblock a stalled graph.
  const ready = deriveReadyGoalNodes(nextGraph);
  if (ready.length > 0) {
    sink.append({
      kind: 'signal',
      type: 'goal-loop-ready',
      tagName: 'goal-loop',
      body:
        `The goal is not complete yet (evidence gate: ${gate.pass ? 'pass' : 'fail'}, ` +
        `report written: ${reportExists}). Next ready node(s): ${ready.join(', ')}. ` +
        'Work them: research with web_research or github_research, record the sources, cite verified passages, declare claims, ' +
        'then re-check the gate.',
    });
    return { appendedType: 'goal-loop-ready', settled: false, phase: 'working', iteration };
  }
  sink.append({
    kind: 'signal',
    type: 'goal-loop-unblock',
    tagName: 'goal-loop',
    body:
      'If the nodes are verified, check the evidence gate and regenerate stale or missing artifacts with write_report. ' +
      'No nodes are ready and the graph is not complete. Check the plan via update_plan: blocked or failed ' +
      'nodes must be unblocked (retry), re-planned, or escalated. If the task cannot proceed, call ' +
      'report_blocked with a precise reason.',
  });
  return { appendedType: 'goal-loop-unblock', settled: false, phase: 'working', iteration };
}
