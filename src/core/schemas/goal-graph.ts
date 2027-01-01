import * as v from 'valibot';

/**
 * Goal-graph contracts for the goal-graph coding core (D13-D16).
 *
 * These schemas bind the flue-coding-agent goal-loop state machine to the
 * SIM-ONE Alpha Coding Worker result contracts. They are pure data: budget
 * enforcement, loop transitions, and tool behavior land in later delivery
 * slices (see docs/architecture/goal-graph-coding-core.md). Durable state
 * lives only inside the sanctioned task-run store record (D15); there is no
 * competing writable store.
 */

/** Loop phase: working (active), done (completion declared), stuck (escalated). */
export const GoalLoopPhaseSchema = v.union([
  v.literal('working'),
  v.literal('done'),
  v.literal('stuck'),
]);

export type GoalLoopPhase = v.InferOutput<typeof GoalLoopPhaseSchema>;

/** Stored node statuses; `ready` is derived (pending with all deps verified). */
export const GoalTaskNodeStatusSchema = v.union([
  v.literal('pending'),
  v.literal('running'),
  v.literal('verified'),
  v.literal('blocked'),
  v.literal('failed'),
]);

export type GoalTaskNodeStatus = v.InferOutput<typeof GoalTaskNodeStatusSchema>;

export const GoalTaskNodeSchema = v.object({
  id: v.string(),
  title: v.string(),
  status: GoalTaskNodeStatusSchema,
  dependsOn: v.array(v.string()),
  attempts: v.number(),
  evidence: v.nullable(v.string()),
  reopenReason: v.nullable(v.string()),
});

export type GoalTaskNode = v.InferOutput<typeof GoalTaskNodeSchema>;

export const GoalTaskGraphSchema = v.object({
  revision: v.number(),
  goal: v.string(),
  nodes: v.array(GoalTaskNodeSchema),
});

export type GoalTaskGraph = v.InferOutput<typeof GoalTaskGraphSchema>;

/** First-write graph: no plan yet. */
export const EMPTY_GOAL_TASK_GRAPH: GoalTaskGraph = { revision: 0, goal: '', nodes: [] };

/** The shape update_plan accepts from the model (attempts are loop-owned). */
export const ProposedGoalTaskNodeSchema = v.object({
  id: v.string(),
  title: v.string(),
  status: GoalTaskNodeStatusSchema,
  dependsOn: v.optional(v.array(v.string())),
  evidence: v.optional(v.nullable(v.string())),
  reopenReason: v.optional(v.nullable(v.string())),
});

export type ProposedGoalTaskNode = v.InferOutput<typeof ProposedGoalTaskNodeSchema>;

export const ProposedGoalTaskGraphSchema = v.object({
  revision: v.number(),
  goal: v.string(),
  nodes: v.array(ProposedGoalTaskNodeSchema),
});

export type ProposedGoalTaskGraph = v.InferOutput<typeof ProposedGoalTaskGraphSchema>;

/** Durable goal-loop state carried with the task-run record. */
export const GoalLoopStateSchema = v.object({
  phase: GoalLoopPhaseSchema,
  iteration: v.number(),
  noProgressStreak: v.number(),
  lastSignature: v.nullable(v.string()),
  lastCheckAt: v.optional(v.string()),
  lastProgress: v.optional(v.string()),
  evidence: v.nullable(v.string()),
  reason: v.nullable(v.string()),
});

export type GoalLoopState = v.InferOutput<typeof GoalLoopStateSchema>;

// A checkout or a read-only inspection can settle independently of a verified
// coding goal. Both outcomes stay out of the research worker's loop schema.
export const CodingGoalLoopStateSchema = v.object({
  ...GoalLoopStateSchema.entries,
  phase: v.union([GoalLoopPhaseSchema, v.literal('cloned'), v.literal('inspected')]),
});
export type CodingGoalLoopState = v.InferOutput<typeof CodingGoalLoopStateSchema>;
export type CodingGoalLoopPhase = CodingGoalLoopState['phase'];

export const GoalCheckResultSchema = v.object({
  name: v.string(),
  exitCode: v.number(),
  output: v.string(),
});

export type GoalCheckResult = v.InferOutput<typeof GoalCheckResultSchema>;

/** One recorded run_checks result; identical signature means no progress. */
export const GoalCheckRunSchema = v.object({
  workspaceDigest: v.optional(v.string()),
  signature: v.string(),
  passed: v.boolean(),
  ranAt: v.string(),
  results: v.array(GoalCheckResultSchema),
});

export type GoalCheckRun = v.InferOutput<typeof GoalCheckRunSchema>;

export const GoalCheckSpecSchema = v.object({
  name: v.string(),
  command: v.string(),
});

export type GoalCheckSpec = v.InferOutput<typeof GoalCheckSpecSchema>;

export const GoalLoopBudgetProfileSchema = v.union([
  v.literal('task'),
  v.literal('repo'),
]);

export type GoalLoopBudgetProfile = v.InferOutput<typeof GoalLoopBudgetProfileSchema>;

export const GoalLoopBudgetsSchema = v.object({
  maxIterations: v.number(),
  maxSearches: v.number(),
  nodeAttemptCap: v.number(),
});

export type GoalLoopBudgets = v.InferOutput<typeof GoalLoopBudgetsSchema>;

/**
 * D16 budget profiles: task-level jobs run under smaller caps than
 * repo-level jobs. Enforcement lands in the core-loop slice; these are the
 * declared contract values only.
 */
export const GOAL_LOOP_BUDGET_PROFILES: Record<GoalLoopBudgetProfile, GoalLoopBudgets> = {
  task: { maxIterations: 12, maxSearches: 3, nodeAttemptCap: 4 },
  repo: { maxIterations: 24, maxSearches: 5, nodeAttemptCap: 6 },
};

/**
 * D15: the durable goal-graph state embedded in the sanctioned
 * CodingTaskRunRecord. The task-run store remains the single writable
 * authority; this state is persisted inside its records, never beside them.
 *
 * `discoveredCheck` and `conventionsBrief` are optional for backward
 * compatibility with records written before the tool-adoption slice; the
 * goal-graph state port treats a missing value as the explicit sentinel.
 */
export const GoalDiscoveredCheckStateSchema = v.object({
  command: v.string(),
  source: v.string(),
  manifestHash: v.string(),
});

export type GoalDiscoveredCheckState = v.InferOutput<typeof GoalDiscoveredCheckStateSchema>;

/** Sentinel: nothing discovered yet (mirrors flue-coding-agent NO_DISCOVERY). */
export const NO_GOAL_DISCOVERY: GoalDiscoveredCheckState = {
  command: '',
  source: '',
  manifestHash: '',
};

export const GoalConventionsBriefStateSchema = v.object({
  assembled: v.boolean(),
  text: v.string(),
  at: v.string(),
});

export type GoalConventionsBriefState = v.InferOutput<typeof GoalConventionsBriefStateSchema>;

/** Sentinel: no brief assembled yet (mirrors flue-coding-agent NO_BRIEF). */
export const NO_GOAL_BRIEF: GoalConventionsBriefState = {
  assembled: false,
  text: '',
  at: '',
};

export const GoalGraphRunStateSchema = v.object({
  graph: GoalTaskGraphSchema,
  loop: CodingGoalLoopStateSchema,
  lastCheck: v.optional(v.nullable(GoalCheckRunSchema)),
  budgets: GoalLoopBudgetsSchema,
  discoveredCheck: v.optional(v.nullable(GoalDiscoveredCheckStateSchema)),
  conventionsBrief: v.optional(v.nullable(GoalConventionsBriefStateSchema)),
});

export type GoalGraphRunState = v.InferOutput<typeof GoalGraphRunStateSchema>;

/** Initial goal-loop state for a fresh task-run record. */
export const INITIAL_GOAL_LOOP_STATE: GoalLoopState = {
  phase: 'working',
  iteration: 0,
  noProgressStreak: 0,
  lastSignature: null,
  evidence: null,
  reason: null,
};

/** Fresh durable goal-graph state for a new task run under a budget profile. */
export function createInitialGoalGraphRunState(
  budgets: GoalLoopBudgets,
): GoalGraphRunState {
  return {
    graph: EMPTY_GOAL_TASK_GRAPH,
    loop: { ...INITIAL_GOAL_LOOP_STATE },
    lastCheck: null,
    budgets: { ...budgets },
    discoveredCheck: { ...NO_GOAL_DISCOVERY },
    conventionsBrief: { ...NO_GOAL_BRIEF },
  };
}

/** Pending nodes whose dependencies are all verified. */
export function deriveReadyGoalNodes(graph: GoalTaskGraph): string[] {
  const verified = new Set(
    graph.nodes.filter((node) => node.status === 'verified').map((node) => node.id),
  );
  return graph.nodes
    .filter((node) => node.status === 'pending' && node.dependsOn.every((dep) => verified.has(dep)))
    .map((node) => node.id);
}

export function allGoalNodesVerified(graph: GoalTaskGraph): boolean {
  return graph.nodes.length > 0 && graph.nodes.every((node) => node.status === 'verified');
}

/**
 * Terminal worker run status for a terminal goal-loop phase. `working` is
 * not terminal and maps to undefined; the caller keeps the run open.
 */
export function goalLoopPhaseToWorkerRunStatus(
  phase: CodingGoalLoopPhase,
): 'completed' | 'blocked' | 'cloned' | undefined {
  switch (phase) {
    case 'cloned':
      return 'cloned';
    case 'inspected':
    case 'done':
      return 'completed';
    case 'stuck':
      return 'blocked';
    default:
      return undefined;
  }
}
