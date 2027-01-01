import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  GOAL_LOOP_BUDGET_PROFILES,
  type GoalLoopBudgetProfile,
  type GoalLoopBudgets,
} from '../../../../core/schemas/goal-graph.js';
import { JsonFileCodingTaskRunStore, type CodingTaskRunStore } from '../session/task-run-store.js';
import {
  createGoalGraphStatePort,
  deriveGoalGraphTaskId,
  resolveGoalLoopBudgets,
  type GoalGraphStatePort,
} from './goal-graph-state.js';

/**
 * Goal-graph run context (delivery slice 3).
 *
 * Bind one workspace, delivery and budget profile to the D15 task-run store.
 * A new delegation gets a fresh session ID even when its prompt repeats.
 */

/** Manifests that mark a workspace as a package repo (profile auto-detection). */
const PACKAGE_MANIFESTS = ['package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod'];

/**
 * Budget-profile auto-detection (mirrors flue-coding-agent): the workspace
 * root has `.git` plus a package manifest => repo profile, else task profile.
 */
export function detectGoalLoopProfile(workspaceRoot: string): GoalLoopBudgetProfile {
  try {
    if (!existsSync(join(workspaceRoot, '.git'))) return 'task';
    return PACKAGE_MANIFESTS.some((manifest) => existsSync(join(workspaceRoot, manifest)))
      ? 'repo'
      : 'task';
  } catch {
    return 'task';
  }
}

export interface GoalGraphRunContext {
  /** Deterministic task-run record id for this execution. */
  taskId: string;
  profile: GoalLoopBudgetProfile;
  budgets: GoalLoopBudgets;
  /** The D15 state port — the only bridge to durable goal-graph state. */
  port: GoalGraphStatePort;
  store: CodingTaskRunStore;
  workspaceRoot: string;
}

export interface ResolveGoalGraphRunContextOptions {
  /** The delivered task prompt (the goal text). */
  goalText: string;
  workspaceRoot: string;
  /** Trusted metadata root for the task-run store. */
  stateRoot?: string;
  /** Injected store (tests); defaults to the state-root JSON store. */
  store?: CodingTaskRunStore;
  /** Explicit profile override; auto-detected when omitted. */
  profile?: GoalLoopBudgetProfile;
  /** Explicit budget override; D16 profile values when omitted. */
  budgets?: GoalLoopBudgets;
  /** Session id folded into the seeded record's session plan. */
  sessionId?: string;
}

export function resolveGoalGraphRunContext(
  options: ResolveGoalGraphRunContextOptions,
): GoalGraphRunContext {
  const profile = options.profile ?? detectGoalLoopProfile(options.workspaceRoot);
  const budgets = resolveGoalLoopBudgets(profile, options.budgets);
  const taskId = deriveGoalGraphTaskId(options.goalText, options.workspaceRoot, options.sessionId);
  const store = options.store ?? (options.stateRoot
    ? JsonFileCodingTaskRunStore.atStateRoot(options.stateRoot)
    : JsonFileCodingTaskRunStore.atWorkspaceRoot(options.workspaceRoot));
  const port = createGoalGraphStatePort({
    taskId,
    profile,
    budgets,
    store,
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    workspaceRoot: options.workspaceRoot,
  });
  return { taskId, profile, budgets, port, store, workspaceRoot: options.workspaceRoot };
}

export { GOAL_LOOP_BUDGET_PROFILES };
