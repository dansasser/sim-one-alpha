import { createHash } from 'node:crypto';
import {
  EMPTY_GOAL_TASK_GRAPH,
  INITIAL_GOAL_LOOP_STATE,
  type GoalLoopState,
  type GoalLoopBudgets,
} from '../../../../core/schemas/goal-graph.js';
import { EMPTY_LEDGER, type LedgerDoc } from './evidence-ledger.js';
import {
  JsonFileResearchRunStore,
  type ResearchRunRecord,
  type ResearchRunState,
  type ResearchRunStore,
} from './research-run-store.js';

/**
 * Research state port (researcher worker execution core).
 *
 * The single typed bridge between the researcher's evidence tools / enforcement
 * seam and the sanctioned research run store. All durable research state (loop,
 * task graph, evidence ledger) reads and writes go through here, inside
 * ResearchRunRecord.state — the run store remains the only writable authority;
 * nothing persists research state beside it.
 *
 * Task identity is resolved by the caller (the worker agent derives it from the
 * delivered task prompt) and is never model-set, so a run cannot reach another
 * task's state through tool arguments. Flue delegates have no instance-scoped
 * persistent state, so this deterministic task id is what makes state survive
 * across invocations.
 */

/**
 * Research loop budgets, mirroring the shipped flue-research-agent defaults
 * (CODE_AGENT_MAX_ITERATIONS=12, CODE_AGENT_MAX_SEARCHES=6,
 * CODE_AGENT_NODE_ATTEMPT_CAP=5). Overridable per run via the briefing.
 */
export const DEFAULT_RESEARCH_BUDGETS: GoalLoopBudgets = {
  maxIterations: 12,
  maxSearches: 6,
  nodeAttemptCap: 5,
};

export interface ResearchStatePortOptions {
  /** The sanctioned research run store. Defaults to the state-root JSON store. */
  store?: ResearchRunStore;
  /** Trusted metadata root used when no store is injected. */
  stateRoot?: string;
  /** Fallback workspace root for store resolution. */
  workspaceRoot?: string;
  taskId: string;
  /** Budget override (explicit briefing); defaults to DEFAULT_RESEARCH_BUDGETS. */
  budgets?: GoalLoopBudgets;
}

export interface ResearchStatePort {
  /** Current durable research run state; initial state when the record is new. */
  read(): Promise<ResearchRunState>;
  /**
   * Apply a pure state transition and persist it through the research run
   * store, syncing the sanctioned status projection. Returns the persisted
   * state.
   */
  mutate(
    update: (state: ResearchRunState) => ResearchRunState,
  ): Promise<ResearchRunState>;
  /**
   * Persist the report path once the report is written (record-only; the
   * ledger/loop/graph are untouched). No-op when the path is unchanged.
   */
  setReportPath(reportPath: string): Promise<void>;
}

/**
 * Deterministic task identity for a research run: the same delivered task
 * prompt against the same workspace root always resolves to the same run
 * record, so state survives across invocations without instance-scoped state.
 */
export function deriveResearchTaskId(goalText: string, workspaceRoot: string): string {
  const normalized = goalText.trim().replace(/\s+/g, ' ').toLowerCase();
  const digest = createHash('sha256')
    .update(`${normalized}|${workspaceRoot}`)
    .digest('hex')
    .slice(0, 16);
  return `research-${digest}`;
}

export function createResearchStatePort(options: ResearchStatePortOptions): ResearchStatePort {
  const budgets = options.budgets ? { ...options.budgets } : { ...DEFAULT_RESEARCH_BUDGETS };
  const store =
    options.store ??
    (options.stateRoot
      ? JsonFileResearchRunStore.atStateRoot(options.stateRoot)
      : JsonFileResearchRunStore.atWorkspaceRoot(
          options.workspaceRoot ?? process.cwd(),
        ));

  const readRecord = async (): Promise<ResearchRunRecord | undefined> =>
    store.get(options.taskId);

  const seedRecord = (
    state: ResearchRunState,
    reportPath: string | undefined,
    existing?: ResearchRunRecord,
  ): ResearchRunRecord => {
    const now = new Date().toISOString();
    const base: ResearchRunRecord = existing ?? {
      taskId: options.taskId,
      status: 'accepted',
      state: initialState(),
      budgets,
      createdAt: now,
      updatedAt: now,
    };
    return {
      ...base,
      state,
      budgets,
      ...(reportPath ? { reportPath } : {}),
      updatedAt: now,
    };
  };

  return {
    async read(): Promise<ResearchRunState> {
      const record = await readRecord();
      if (record?.state) {
        return record.state;
      }
      return initialState();
    },

    async mutate(update): Promise<ResearchRunState> {
      const existing = await readRecord();
      const current = existing?.state ?? initialState();
      const next = update(current);
      const record = seedRecord(next, existing?.reportPath, existing);
      applyStatusProjection(record, next);
      await store.upsert(record);
      return next;
    },

    async setReportPath(reportPath): Promise<void> {
      const existing = await readRecord();
      if (!existing || existing.reportPath === reportPath) {
        return;
      }
      const record = seedRecord(existing.state, reportPath, existing);
      await store.upsert(record);
    },
  };
}

/** Initial research run state: working loop, empty graph, empty ledger. */
export function initialState(): ResearchRunState {
  return {
    loop: { ...INITIAL_GOAL_LOOP_STATE },
    graph: { ...EMPTY_GOAL_TASK_GRAPH, nodes: [] },
    ledger: { ...EMPTY_LEDGER, fetches: [], citations: [], claims: [] },
  };
}

/**
 * Sync the sanctioned status projection from the loop phase. Terminal phases
 * always map; a `working` phase never resurrects a record that already settled
 * terminally.
 */
function applyStatusProjection(record: ResearchRunRecord, state: ResearchRunState): void {
  const phase: GoalLoopState['phase'] = state.loop.phase;
  if (phase === 'done') {
    record.status = 'completed';
    return;
  }
  if (phase === 'stuck') {
    record.status = 'blocked';
    return;
  }
  const settled = ['completed', 'blocked', 'failed'];
  if (!settled.includes(record.status)) {
    record.status = 'researching';
  }
}
