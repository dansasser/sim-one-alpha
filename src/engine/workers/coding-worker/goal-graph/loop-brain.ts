import {
  allGoalNodesVerified,
  deriveReadyGoalNodes,
  type GoalCheckRun,
  type GoalLoopBudgetProfile,
  type GoalLoopBudgets,
  type CodingGoalLoopPhase as GoalLoopPhase,
  type CodingGoalLoopState as GoalLoopState,
  type GoalTaskGraph,
} from '../../../../core/schemas/goal-graph.js';

/**
 * Goal-graph loop brain (delivery slice 2).
 *
 * Pure, side-effect-free transcription of the flue-coding-agent enforcement
 * seam (`useAgentFinish`) and the completion / honest-blocked gates, adapted to
 * the SIM-ONE Alpha contracts from slice 1. This module is the decision core
 * only: it reads goal-graph state and decides the next action plus the updated
 * state. It performs no I/O, mutates nothing, and never touches the task-run
 * store — wiring it to the live worker and the model-facing tools lands in the
 * tool-adoption slice (D15 keeps the task-run store the single authority).
 *
 * Budget numbers, the no-progress detector, per-node attempt caps, the
 * completion refusal, and the git-discipline settlement gate mirror the proven
 * behavior recorded in `dansasser/flue-coding-agent`
 * (`src/agents/coding-agent.ts`, `src/tools/goal-state.ts`).
 */

/** Sentinel for "checks have never run" (mirrors flue-coding-agent NEVER_RAN). */
export const GOAL_CHECK_NEVER_RAN: GoalCheckRun = {
  signature: '',
  passed: false,
  ranAt: '',
  results: [],
};

/**
 * Signature recorded when a check run discovers no configured or discoverable
 * checks (mirrors flue-coding-agent NO_CHECKS_SIGNATURE).
 */
export const GOAL_NO_CHECKS_SIGNATURE = 'no-checks-configured';

/** Identical check-result runs that count as no progress (mirrors flue-coding-agent). */
export const GOAL_NO_PROGRESS_LIMIT = 3;

/** Branch names the git-discipline gate refuses to interpolate into commands. */
const UNSAFE_BRANCH = /[\s;|&$`"'\\<>]/;

export type GoalLoopSignalType =
  | 'goal-loop-budget-exhausted'
  | 'goal-loop-no-progress'
  | 'goal-loop-node-attempt-cap'
  | 'goal-loop-plan-first'
  | 'goal-loop-conventions-brief'
  | 'goal-loop-no-checks'
  | 'goal-loop-checks-failing'
  | 'goal-loop-declare'
  | 'goal-loop-confirm-checks'
  | 'goal-loop-next-node'
  | 'goal-loop-unblock';

export interface GoalLoopSignal {
  type: GoalLoopSignalType;
  body: string;
}

export interface GoalLoopAdvanceInput {
  graph: GoalTaskGraph;
  loop: GoalLoopState;
  /** Most recent check run; pass GOAL_CHECK_NEVER_RAN when none has run. */
  lastCheck: GoalCheckRun;
  /** Whether the conventions brief has been assembled (repo-profile jobs). */
  conventionsBriefAssembled: boolean;
  budgets: GoalLoopBudgets;
  profile: GoalLoopBudgetProfile;
  /** Override for the no-progress detector; defaults to GOAL_NO_PROGRESS_LIMIT. */
  noProgressLimit?: number;
}

export interface GoalLoopAdvanceResult {
  /** Continuation signal for the model, or null when the loop settles. */
  signal: GoalLoopSignal | null;
  /** Updated loop state (iteration, streak, signature, and phase). */
  loop: GoalLoopState;
  /** Updated task graph (running-node attempts; over-cap node failed). */
  graph: GoalTaskGraph;
  /** Resulting goal-loop phase. */
  phase: GoalLoopPhase;
  /** True when the loop settles and emits no continuation. */
  settled: boolean;
  /** Ready node ids at decision time (empty when settled). */
  readyNodes: string[];
}

/**
 * The enforcement seam: runs at every would-stop point. Inspects the task
 * graph and check state; if the goal is not evidenced complete and budget
 * remains, it returns a signal sending the model back to work — naming the
 * next ready node. Done/stuck settle immediately with no signal.
 */
export function advanceGoalLoop(input: GoalLoopAdvanceInput): GoalLoopAdvanceResult {
  const { graph, loop: loopIn, lastCheck, budgets, profile } = input;
  const noProgressLimit = input.noProgressLimit ?? GOAL_NO_PROGRESS_LIMIT;

  // A settled loop, including a checkout, must not trigger a continuation.
  if (loopIn.phase !== 'working') {
    return {
      signal: null,
      loop: loopIn,
      graph,
      phase: loopIn.phase,
      settled: true,
      readyNodes: [],
    };
  }

  const iteration = loopIn.iteration + 1;
  // Count independent checks, never rereads of the same receipt. A revision
  // bump or an attempt counter alone is not progress.
  const progress = JSON.stringify(graph.nodes.map(({ id, status, evidence }) => [id, status, evidence]));
  const advanced = loopIn.lastProgress !== undefined && progress !== loopIn.lastProgress;
  const fresh = lastCheck.signature !== '' && lastCheck.ranAt !== loopIn.lastCheckAt;
  const nextLoop: GoalLoopState = {
    ...loopIn,
    iteration,
    lastProgress: progress,
    ...(fresh ? { lastSignature: lastCheck.signature, lastCheckAt: lastCheck.ranAt } : {}),
    noProgressStreak: advanced ? 0 : !fresh ? loopIn.noProgressStreak
      : lastCheck.signature === loopIn.lastSignature ? loopIn.noProgressStreak + 1 : 0,
  };
  const { noProgressStreak } = nextLoop;

  // Bound 1: global iteration cap.
  if (iteration > budgets.maxIterations) {
    return settleLoop(nextLoop, graph, {
      type: 'goal-loop-budget-exhausted',
      body:
        `The iteration budget (${budgets.maxIterations} recheck cycles) is exhausted. Stop working now. ` +
        'Report to the operator: what you completed, what remains, what blocked you, and the current state of the checks and plan.',
    });
  }

  // Bound 2: no-progress detector — identical check results repeatedly mean
  // the model is not changing anything that matters.
  if (noProgressStreak >= noProgressLimit) {
    return settleLoop(nextLoop, graph, {
      type: 'goal-loop-no-progress',
      body:
        `${noProgressLimit} consecutive check runs produced identical results — you are not making progress. Stop working. ` +
        'Report to the operator what you tried, what the checks show, and what you believe is blocking you.',
    });
  }

  // Bound 3: per-node attempt caps. Running nodes consume one attempt per
  // would-stop point; exceeding the cap fails the node and escalates.
  let overCapNodeId: string | null = null;
  let attemptsChanged = false;
  const nodesAfterAttempts = graph.nodes.map((node) => {
    if (node.status !== 'running') {
      return node;
    }
    attemptsChanged = true;
    const attempts = node.attempts + 1;
    if (attempts > budgets.nodeAttemptCap && overCapNodeId === null) {
      overCapNodeId = node.id;
    }
    return { ...node, attempts };
  });

  if (overCapNodeId !== null) {
    const escalated = nodesAfterAttempts.map((node) =>
      node.id === overCapNodeId ? { ...node, status: 'failed' as const } : node,
    );
    return settleLoop(nextLoop, { ...graph, nodes: escalated }, {
      type: 'goal-loop-node-attempt-cap',
      body:
        `Node ${overCapNodeId} exceeded its attempt cap (${budgets.nodeAttemptCap}) and has been marked failed. Stop retrying it. ` +
        'Report to the operator: what the node was trying to do, what you tried, and what you believe is blocking you — ' +
        'or revise the plan via update_plan if a different approach is warranted.',
    });
  }

  const updatedLoop = nextLoop;
  const updatedGraph: GoalTaskGraph = attemptsChanged
    ? { ...graph, nodes: nodesAfterAttempts }
    : graph;
  const ready = deriveReadyGoalNodes(updatedGraph);
  const checksHaveRun = lastCheck.signature !== '';
  const allVerified = allGoalNodesVerified(updatedGraph);

  // Branch: no plan yet — plan first, even for trivial tasks.
  if (updatedGraph.nodes.length === 0) {
    return working(updatedLoop, updatedGraph, ready, {
      type: 'goal-loop-plan-first',
      body:
        'There is no task plan yet. Call update_plan to create one: break the goal into nodes with dependencies ' +
        '(a trivial task may be a single node). Then start working the ready node. Remember: completion requires ' +
        'every node verified with evidence AND green checks.',
    });
  }

  // Branch: repo job without a conventions brief — orient first.
  if (profile === 'repo' && !input.conventionsBriefAssembled) {
    return working(updatedLoop, updatedGraph, ready, {
      type: 'goal-loop-conventions-brief',
      body:
        "This is a repo-profile job and no conventions brief has been assembled. Call assemble_conventions_brief first — " +
        "it reads the repo's own conventions and records them in durable state. Then check git_snapshot: repo work happens " +
        'on an agent/<task-slug> branch, never on the default branch.',
    });
  }

  // Branch: no checks are configured or discoverable — completion can never be
  // evidenced here; route to an honest blocked report instead of burning budget.
  if (lastCheck.signature === GOAL_NO_CHECKS_SIGNATURE) {
    return working(updatedLoop, updatedGraph, ready, {
      type: 'goal-loop-no-checks',
      body:
        'This repository has no checks configured or discoverable (searched: agent-checks.json, package.json test script, ' +
        'Makefile, CI workflows, jest/vitest/mocha configs), so completion cannot be evidenced with passing checks. ' +
        'Call report_blocked and explain that the operator must configure checks first. Do not retry run_checks — ' +
        'the configuration will not change by itself.',
    });
  }

  // Branch: checks failing — fix first, then continue the plan.
  if (checksHaveRun && !lastCheck.passed) {
    return working(updatedLoop, updatedGraph, ready, {
      type: 'goal-loop-checks-failing',
      body:
        'The project checks are failing (see the run_checks output above). Fix the failures and re-run run_checks. ' +
        'Then continue the plan: work the next ready node. Do not declare completion until the checks pass on the ' +
        'current state of the workspace.',
    });
  }

  // Branch: everything verified — confirm green, then declare.
  if (allVerified) {
    if (checksHaveRun && lastCheck.passed) {
      return working(updatedLoop, updatedGraph, ready, {
        type: 'goal-loop-declare',
        body:
          'All task-graph nodes are verified and the checks are green. Call mark_task_complete with evidence: ' +
          'what you changed, why it satisfies the goal, and the check results.',
      });
    }
    return working(updatedLoop, updatedGraph, ready, {
      type: 'goal-loop-confirm-checks',
      body:
        'All task-graph nodes are verified, but the checks have not been confirmed green on the current state of the ' +
        'workspace. Run run_checks now. If green, call mark_task_complete with your evidence.',
    });
  }

  const running = updatedGraph.nodes.find((node) => node.status === 'running');
  if (running && checksHaveRun && lastCheck.passed) {
    return working(updatedLoop, updatedGraph, ready, {
      type: 'goal-loop-next-node',
      body: `Checks passed. If the evidence covers ${running.id}, mark it verified with update_plan. Otherwise finish the remaining work.`,
    });
  }

  // Branch: work the next ready node.
  if (ready.length > 0) {
    const node = updatedGraph.nodes.find((candidate) => candidate.id === ready[0])!;
    const others = ready.length > 1 ? ` Other ready nodes: ${ready.slice(1).join(', ')}.` : '';
    return working(updatedLoop, updatedGraph, ready, {
      type: 'goal-loop-next-node',
      body:
        `Next ready node: ${node.id} — ${node.title}. Mark it running via update_plan, do the work, then mark it verified ` +
        `with evidence (or blocked/failed with the reason).${others}`,
    });
  }

  // Branch: nothing ready and not everything verified — blocked/failed.
  return working(updatedLoop, updatedGraph, ready, {
    type: 'goal-loop-unblock',
    body:
      'No nodes are ready and the graph is not complete. Check the plan via update_plan: blocked or failed nodes must be ' +
      'unblocked (retry), re-planned, or escalated. If the task cannot proceed, call report_blocked with a precise reason.',
  });
}

/** Git-discipline snapshot for a repo-profile settlement (precomputed; I/O lives in the tool). */
export interface GoalGitDisciplineSnapshot {
  isRepo: boolean;
  branch: string | null;
  /** Resolved default branch ref (main/master/origin-HEAD), or null if unknowable. */
  defaultBranch: string | null;
  /** Dirty files from git status, including untracked `??` lines. */
  dirtyFiles: string[];
  /** agent/* branches with their commit count beyond the default branch. */
  agentBranches: Array<{ name: string; aheadOfDefault: number }>;
}

/**
 * The git-discipline settlement gate (repo-profile jobs only). Returns a
 * refusal message when settlement must be refused, or null when the gate
 * passes. Pure over a precomputed snapshot; the workspace I/O that produces the
 * snapshot lives in the tool (tool-adoption slice).
 */
export function gitDisciplineRefusal(
  snapshot: GoalGitDisciplineSnapshot | undefined,
): string | null {
  if (!snapshot) {
    return (
      'Refused (git discipline): no git state is available for this repo-profile settlement.'
    );
  }
  if (!snapshot.isRepo) {
    return (
      'Refused (git discipline): the workspace is not a git repository. Repo-profile jobs require git — ' +
      'check the workspace, or this job was dispatched with the wrong profile.'
    );
  }
  const onDefault =
    snapshot.branch !== null &&
    (snapshot.branch === 'main' ||
      snapshot.branch === 'master' ||
      snapshot.branch === snapshot.defaultBranch);
  if (onDefault && snapshot.dirtyFiles.length > 0) {
    return (
      `Refused (git discipline): you are on the default branch` +
      `${snapshot.branch ? ` '${snapshot.branch}'` : ''} with ${snapshot.dirtyFiles.length} uncommitted ` +
      'file(s). Create an agent branch (git checkout -b agent/<task-slug>), commit your ' +
      'work there, then declare completion. The operator merges — you never commit on ' +
      'the default branch.'
    );
  }
  if (snapshot.defaultBranch === null) {
    return (
      'Refused (git discipline): cannot establish a default branch (no main/master and ' +
      'no origin/HEAD). Ask the operator which branch is the baseline, or re-plan.'
    );
  }
  for (const branch of snapshot.agentBranches) {
    if (UNSAFE_BRANCH.test(branch.name)) {
      continue;
    }
    if (branch.aheadOfDefault > 0) {
      return null;
    }
  }
  return (
    `Refused (git discipline): no commits on an agent/* branch beyond '${snapshot.defaultBranch}'. ` +
    `Create agent/<task-slug> from '${snapshot.defaultBranch}', commit your work there, then declare completion.`
  );
}

/**
 * Settlement hygiene: surface dirty TRACKED files to the operator when a
 * repo job settles (build churn the last check run regenerated). A warning,
 * never a refusal. Untracked (`??`) files are excluded.
 */
export function settlementChurnWarning(
  snapshot: GoalGitDisciplineSnapshot | undefined,
): string {
  if (!snapshot) {
    return '';
  }
  const trackedDirty = snapshot.dirtyFiles.filter((line) => !line.startsWith('??'));
  if (trackedDirty.length === 0) {
    return '';
  }
  const shown = trackedDirty.slice(0, 10).join('; ');
  const more = trackedDirty.length > 10 ? `; … (${trackedDirty.length} total)` : '';
  return (
    ` Note for the operator: ${trackedDirty.length} tracked file(s) are dirty in the ` +
    `working tree — often build churn regenerated by the last check run — and are ` +
    `NOT part of your commits: ${shown}${more}.`
  );
}

export interface CompletionGateInput {
  graph: GoalTaskGraph;
  loop: GoalLoopState;
  lastCheck: GoalCheckRun;
  profile: GoalLoopBudgetProfile;
  /** Git-discipline snapshot for repo-profile jobs (precomputed). */
  git?: GoalGitDisciplineSnapshot;
}

export type CompletionGateOutcome =
  | { allowed: true; churnWarning: string }
  | { allowed: false; reason: string };

/**
 * The completion gate: refuses to record completion unless every task-graph
 * node is verified and the most recent check run passed. Repo-profile jobs are
 * additionally held to the git-discipline gate. This is what moves completion
 * honesty from prompt discipline into a tool-enforced refusal.
 */
export function evaluateCompletionGate(
  input: CompletionGateInput,
): CompletionGateOutcome {
  const { graph, loop, lastCheck } = input;

  if (loop.phase === 'inspected') {
    return { allowed: false, reason: 'A read-only inspection does not verify a coding change.' };
  }
  if (loop.phase === 'cloned') {
    return { allowed: false, reason: 'The checkout settled separately. Further coding work needs its own verification.' };
  }
  if (loop.phase === 'stuck') {
    return {
      allowed: false,
      reason:
        'This task was already escalated as blocked. Do not declare completion; wait for the operator.',
    };
  }
  if (graph.nodes.length === 0) {
    return {
      allowed: false,
      reason:
        'Refused: no task graph exists yet. Call update_plan first — even a trivial task gets one node — ' +
        'and verify it before declaring completion.',
    };
  }
  if (!allGoalNodesVerified(graph)) {
    const unverified = graph.nodes
      .filter((node) => node.status !== 'verified')
      .map((node) => `${node.id} (${node.status})`)
      .join(', ');
    return {
      allowed: false,
      reason:
        `Refused: task-graph nodes are not all verified: ${unverified}. ` +
        'Finish and verify them (with evidence) before declaring completion.',
    };
  }
  if (!lastCheck.passed) {
    return {
      allowed: false,
      reason:
        'Refused: the most recent run_checks did not pass (or has never run). Run run_checks, fix any failures, ' +
        'and re-run until green before declaring completion.',
    };
  }

  if (input.profile === 'repo') {
    const refusal = gitDisciplineRefusal(input.git);
    if (refusal !== null) {
      return { allowed: false, reason: refusal };
    }
    return { allowed: true, churnWarning: settlementChurnWarning(input.git) };
  }

  return { allowed: true, churnWarning: '' };
}

/** The honest-exit transition: record a precise blocker and settle the loop. */
export function recordBlockedReport(loop: GoalLoopState, reason: string): GoalLoopState {
  return loop.phase === 'working' ? { ...loop, phase: 'stuck', reason } : loop;
}

/** The completion transition: record completion with evidence. */
export function recordCompletion(loop: GoalLoopState, evidence: string): GoalLoopState {
  return { ...loop, phase: 'done', evidence };
}

function settleLoop(
  loop: GoalLoopState,
  graph: GoalTaskGraph,
  signal: GoalLoopSignal,
): GoalLoopAdvanceResult {
  return {
    signal,
    loop: { ...loop, phase: 'stuck', reason: signal.body },
    graph,
    phase: 'stuck',
    settled: true,
    readyNodes: [],
  };
}

function working(
  loop: GoalLoopState,
  graph: GoalTaskGraph,
  readyNodes: string[],
  signal: GoalLoopSignal,
): GoalLoopAdvanceResult {
  return {
    signal,
    loop,
    graph,
    phase: loop.phase,
    settled: false,
    readyNodes,
  };
}
