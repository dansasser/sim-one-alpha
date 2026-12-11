import {
  NO_GOAL_BRIEF,
  type GoalLoopBudgetProfile,
  type GoalLoopBudgets,
} from '../../../../core/schemas/goal-graph.js';
import {
  GOAL_CHECK_NEVER_RAN,
  advanceGoalLoop,
} from './loop-brain.js';
import { resolveGoalLoopBudgets, type GoalGraphStatePort } from './goal-graph-state.js';

/**
 * The goal-graph enforcement seam runner (delivery slice 3).
 *
 * Invoked from the worker agent's `useAgentFinish` callback at every
 * would-stop point: reads the durable goal-graph state through the D15 port,
 * runs the slice-2 decision core, persists the updated loop/graph state
 * through the sanctioned store, and appends the continuation signal when the
 * goal is not evidenced complete and budget remains. Done/stuck settle with
 * no signal.
 *
 * The seam performs no workspace I/O of its own; the only surface it touches
 * is the task-run store through the port.
 */

/** The signal sink the seam appends through (matches AgentFinishContext.append). */
export interface GoalGraphSeamSignalSink {
  append(message: {
    kind: 'signal';
    type: string;
    body: string;
    tagName?: string;
  }): void;
}

export interface GoalGraphSeamOptions {
  port: GoalGraphStatePort;
  profile: GoalLoopBudgetProfile;
  /** Budget override; D16 profile values when omitted. */
  budgets?: GoalLoopBudgets;
}

export interface GoalGraphSeamResult {
  /** The signal appended, when the loop continues (null when it settles). */
  appendedType: string | null;
  settled: boolean;
  phase: string;
  iteration: number;
}

export async function runGoalGraphSeam(
  sink: GoalGraphSeamSignalSink,
  options: GoalGraphSeamOptions,
): Promise<GoalGraphSeamResult> {
  const state = await options.port.read();
  const budgets = resolveGoalLoopBudgets(options.profile, options.budgets);
  const result = advanceGoalLoop({
    graph: state.graph,
    loop: state.loop,
    lastCheck: state.lastCheck ?? GOAL_CHECK_NEVER_RAN,
    conventionsBriefAssembled: (state.conventionsBrief ?? NO_GOAL_BRIEF).assembled,
    budgets,
    profile: options.profile,
  });

  // Persist the updated loop and graph state through the sanctioned store.
  // Tools have settled durably before the seam evaluates, so the read above
  // is current; the mutate re-reads under the store's own consistency.
  await options.port.mutate((previous) => ({
    ...previous,
    loop: result.loop,
    graph: result.graph,
  }));

  if (result.signal) {
    sink.append({
      kind: 'signal',
      type: result.signal.type,
      body: result.signal.body,
      tagName: 'goal-loop',
    });
  }

  return {
    appendedType: result.signal?.type ?? null,
    settled: result.settled,
    phase: result.phase,
    iteration: result.loop.iteration,
  };
}