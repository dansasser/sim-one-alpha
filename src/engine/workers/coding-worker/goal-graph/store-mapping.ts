import type {
  CodingPlanItem,
  CodingVerificationEvidence,
} from '../types.js';
import type { CodingTaskRunStatus } from '../session/task-run-store.js';
import type {
  GoalCheckRun,
  CodingGoalLoopPhase,
  GoalTaskGraph,
  GoalTaskNodeStatus,
} from '../../../../core/schemas/goal-graph.js';

/**
 * D15 mapping: goal-graph state and evidence project into the sanctioned
 * task-run record shapes without creating a competing writable store. The
 * goal graph itself persists inside the task-run record's `goalGraph`
 * field; these helpers only translate it for the existing plan,
 * verification, and status surfaces.
 */

const NODE_STATUS_TO_PLAN_ITEM_STATUS: Record<GoalTaskNodeStatus, CodingPlanItem['status']> = {
  pending: 'pending',
  running: 'in_progress',
  verified: 'completed',
  blocked: 'blocked',
  failed: 'blocked',
};

const PHASE_TO_TASK_RUN_STATUS: Record<CodingGoalLoopPhase, CodingTaskRunStatus> = {
  working: 'implementing',
  done: 'completed',
  stuck: 'blocked',
  cloned: 'cloned',
  inspected: 'completed',
};

const CHECK_OUTPUT_SUMMARY_LIMIT = 500;

export function goalGraphToPlanItems(graph: GoalTaskGraph): CodingPlanItem[] {
  return graph.nodes.map((node) => ({
    id: node.id,
    description: node.title,
    owner: 'coding-worker',
    status: NODE_STATUS_TO_PLAN_ITEM_STATUS[node.status],
  }));
}

export function goalCheckRunToVerificationEvidence(run: GoalCheckRun): CodingVerificationEvidence[] {
  return run.results.map((result) => ({
    command: result.name,
    status: result.exitCode === 0 ? 'passed' : 'failed',
    exitCode: result.exitCode,
    summary: summarizeCheckOutput(result.output),
    parser: 'goal-graph',
  }));
}

export function goalLoopPhaseToTaskRunStatus(phase: CodingGoalLoopPhase): CodingTaskRunStatus {
  return PHASE_TO_TASK_RUN_STATUS[phase];
}

function summarizeCheckOutput(output: string): string {
  const trimmed = output.trim();
  return trimmed.length <= CHECK_OUTPUT_SUMMARY_LIMIT
    ? trimmed
    : `${trimmed.slice(0, CHECK_OUTPUT_SUMMARY_LIMIT)}…`;
}
