import { createHash } from 'node:crypto';
import {
  createInitialGoalGraphRunState,
  type GoalGraphRunState,
  type GoalLoopBudgetProfile,
  type GoalLoopBudgets,
} from '../../../../core/schemas/goal-graph.js';
import { GOAL_LOOP_BUDGET_PROFILES } from '../../../../core/schemas/goal-graph.js';
import { createCodingWorkerSessionPlan } from '../session/child-session-names.js';
import { createCodingWorkerEvent } from '../events/coding-worker-events.js';
import {
  JsonFileCodingTaskRunStore,
  type CodingTaskRunRecord,
  type CodingTaskRunStatus,
  type CodingTaskRunStore,
} from '../session/task-run-store.js';
import {
  goalCheckRunToVerificationEvidence,
  goalGraphToPlanItems,
  goalLoopPhaseToTaskRunStatus,
} from './store-mapping.js';

/**
 * D15 goal-graph state port (delivery slice 3).
 *
 * The single typed bridge between the goal-graph tools / enforcement seam and
 * the sanctioned task-run store. All durable goal-graph state reads and writes
 * go through here, inside `CodingTaskRunRecord.goalGraph` — the task-run store
 * remains the only writable authority; nothing persists goal state beside it.
 *
 * Task identity is resolved by the caller (the worker agent derives it from the
 * delivered task prompt; see `deriveGoalGraphTaskId`) and is never model-set,
 * so a run cannot reach another task's state through tool arguments.
 */

export interface GoalGraphStatePortOptions {
  /** The sanctioned task-run store. Defaults to the state-root JSON store. */
  store?: CodingTaskRunStore;
  /** Trusted metadata root used when no store is injected. */
  stateRoot?: string;
  /** Fallback workspace root for store resolution. */
  workspaceRoot?: string;
  taskId: string;
  profile: GoalLoopBudgetProfile;
  /** Budget override (explicit briefing); defaults to the D16 profile. */
  budgets?: GoalLoopBudgets;
  /** Session id folded into the seeded record's session plan. */
  sessionId?: string;
}

export interface GoalGraphStatePort {
  /** Current durable goal-graph state; initial state when the record is new. */
  read(): Promise<GoalGraphRunState>;
  /**
   * Apply a pure state transition and persist it through the task-run store,
   * syncing the sanctioned plan / verification / status projections (D15
   * mapping). Returns the persisted state.
   */
  mutate(update: (state: GoalGraphRunState) => GoalGraphRunState): Promise<GoalGraphRunState>;
}

export function resolveGoalLoopBudgets(
  profile: GoalLoopBudgetProfile,
  override?: GoalLoopBudgets,
): GoalLoopBudgets {
  return override ? { ...override } : { ...GOAL_LOOP_BUDGET_PROFILES[profile] };
}

/**
 * Session-bound deliveries get independent records even for identical prompts.
 * Legacy callers without a session id retain their original key.
 */
export function deriveGoalGraphTaskId(goalText: string, workspaceRoot: string, sessionId?: string): string {
  const normalized = goalText.trim().replace(/\s+/g, ' ').toLowerCase();
  const digest = createHash('sha256')
    .update(sessionId ? JSON.stringify([goalText, workspaceRoot, sessionId]) : `${normalized}|${workspaceRoot}`)
    .digest('hex')
    .slice(0, 16);
  return `goal-graph-${digest}`;
}

export function createGoalGraphStatePort(
  options: GoalGraphStatePortOptions,
): GoalGraphStatePort {
  const budgets = resolveGoalLoopBudgets(options.profile, options.budgets);
  const store =
    options.store ??
    (options.stateRoot
      ? JsonFileCodingTaskRunStore.atStateRoot(options.stateRoot)
      : JsonFileCodingTaskRunStore.atWorkspaceRoot(
          options.workspaceRoot ?? process.cwd(),
        ));

  const readRecord = async (): Promise<CodingTaskRunRecord | undefined> =>
    store.get(options.taskId);

  const seedRecord = (state: GoalGraphRunState, existing?: CodingTaskRunRecord): CodingTaskRunRecord => {
    const now = new Date().toISOString();
    const base: CodingTaskRunRecord = existing ?? {
      taskId: options.taskId,
      status: 'accepted',
      sessionPlan: createCodingWorkerSessionPlan(options.taskId, options.sessionId),
      plan: [],
      events: [],
      verificationEvidence: [],
      createdAt: now,
      updatedAt: now,
    };
    return { ...base, goalGraph: state, updatedAt: now };
  };

  return {
    async read(): Promise<GoalGraphRunState> {
      const record = await readRecord();
      if (record?.goalGraph) {
        return record.goalGraph;
      }
      return createInitialGoalGraphRunState(budgets);
    },

    async mutate(update): Promise<GoalGraphRunState> {
      const existing = await readRecord();
      const current = existing?.goalGraph ?? createInitialGoalGraphRunState(budgets);
      const next = update(current);
      const record = seedRecord(next, existing);
      applyProjections(record, next);
      await store.upsert(record);
      return next;
    },
  };
}

/**
 * Sync the sanctioned surfaces from the goal-graph state (D15 mapping): plan
 * items from the graph, verification evidence from the latest check run, and
 * the run status from the loop phase. Terminal phases always map; a `working`
 * phase never resurrects a record that already settled terminally.
 */
function applyProjections(record: CodingTaskRunRecord, state: GoalGraphRunState): void {
  if (state.graph.nodes.length > 0) {
    record.plan = goalGraphToPlanItems(state.graph);
  }
  record.verificationEvidence = state.lastCheck ? goalCheckRunToVerificationEvidence(state.lastCheck) : [];
  if (state.loop.phase !== 'working') {
    if (state.loop.phase === 'stuck' && (record.status === 'failed' || record.status === 'awaiting_approval')) return;
    // Persist the read-only receipt in the same write as the settled plan.
    if (state.loop.phase === 'inspected' && record.events.at(-1)?.status !== 'inspected') {
      record.events.push(createCodingWorkerEvent({ taskId: record.taskId, type: 'coding.completed',
        status: 'inspected', summary: state.loop.evidence ?? undefined }));
    }
    record.status = goalLoopPhaseToTaskRunStatus(state.loop.phase);
    return;
  }
  // Working: keep a settled record settled; otherwise the run is implementing.
  const settled: CodingTaskRunStatus[] = ['completed', 'blocked', 'failed', 'cloned'];
  if (!settled.includes(record.status)) {
    record.status = 'implementing';
  }
}
