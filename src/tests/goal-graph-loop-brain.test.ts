import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GOAL_CHECK_NEVER_RAN,
  GOAL_NO_CHECKS_SIGNATURE,
  GOAL_NO_PROGRESS_LIMIT,
  advanceGoalLoop,
  evaluateCompletionGate,
  gitDisciplineRefusal,
  recordBlockedReport,
  recordCompletion,
  settlementChurnWarning,
  type GoalGitDisciplineSnapshot,
} from '../engine/workers/coding-worker/goal-graph/loop-brain.js';
import { GOAL_LOOP_BUDGET_PROFILES } from '../core/schemas/goal-graph.js';
import type {
  GoalCheckRun,
  GoalLoopState,
  GoalTaskGraph,
  GoalTaskNode,
  GoalTaskNodeStatus,
} from '../core/schemas/goal-graph.js';

const TASK = GOAL_LOOP_BUDGET_PROFILES.task;
const REPO = GOAL_LOOP_BUDGET_PROFILES.repo;

function makeNode(
  id: string,
  status: GoalTaskNodeStatus,
  overrides: Partial<GoalTaskNode> = {},
): GoalTaskNode {
  return {
    id,
    title: `Node ${id}`,
    status,
    dependsOn: [],
    attempts: 0,
    evidence: null,
    reopenReason: null,
    ...overrides,
  };
}

function makeGraph(nodes: GoalTaskNode[], goal = 'test goal'): GoalTaskGraph {
  return { revision: 1, goal, nodes };
}

function makeLoop(overrides: Partial<GoalLoopState> = {}): GoalLoopState {
  return {
    phase: 'working',
    iteration: 0,
    noProgressStreak: 0,
    lastSignature: null,
    evidence: null,
    reason: null,
    ...overrides,
  };
}

function makeCheck(signature: string, passed: boolean): GoalCheckRun {
  return { signature, passed, ranAt: '2026-12-11T00:00:00.000Z', results: [] };
}

const greenCheck = makeCheck('sig-green', true);

// ---------------------------------------------------------------------------
// advanceGoalLoop — settlement
// ---------------------------------------------------------------------------

test('advanceGoalLoop settles without a signal when the loop is already done or stuck', () => {
  for (const phase of ['done', 'stuck'] as const) {
    const result = advanceGoalLoop({
      graph: makeGraph([makeNode('a', 'verified')]),
      loop: makeLoop({ phase }),
      lastCheck: greenCheck,
      conventionsBriefAssembled: false,
      budgets: TASK,
      profile: 'task',
    });
    assert.equal(result.settled, true);
    assert.equal(result.signal, null);
    assert.equal(result.phase, phase);
  }
});

// ---------------------------------------------------------------------------
// advanceGoalLoop — budget bounds
// ---------------------------------------------------------------------------

test('advanceGoalLoop exhausts the iteration budget and escalates', () => {
  const result = advanceGoalLoop({
    graph: makeGraph([makeNode('a', 'running')]),
    loop: makeLoop({ iteration: TASK.maxIterations }),
    lastCheck: GOAL_CHECK_NEVER_RAN,
    conventionsBriefAssembled: true,
    budgets: TASK,
    profile: 'task',
  });
  assert.equal(result.settled, true);
  assert.equal(result.phase, 'stuck');
  assert.equal(result.signal?.type, 'goal-loop-budget-exhausted');
  assert.match(result.signal!.body, new RegExp(String(TASK.maxIterations)));
  assert.equal(result.loop.iteration, TASK.maxIterations + 1);
  assert.equal(result.loop.phase, 'stuck');
});

test('advanceGoalLoop detects no-progress and escalates after the limit', () => {
  const result = advanceGoalLoop({
    graph: makeGraph([makeNode('a', 'running')]),
    loop: makeLoop({ noProgressStreak: GOAL_NO_PROGRESS_LIMIT - 1, lastSignature: 'sig-same' }),
    lastCheck: makeCheck('sig-same', false),
    conventionsBriefAssembled: true,
    budgets: TASK,
    profile: 'task',
  });
  assert.equal(result.settled, true);
  assert.equal(result.phase, 'stuck');
  assert.equal(result.signal?.type, 'goal-loop-no-progress');
  assert.equal(result.loop.noProgressStreak, GOAL_NO_PROGRESS_LIMIT);
});

test('advanceGoalLoop resets the no-progress streak when the check signature changes', () => {
  const result = advanceGoalLoop({
    graph: makeGraph([makeNode('a', 'verified'), makeNode('b', 'pending', { dependsOn: ['a'] })]),
    loop: makeLoop({ noProgressStreak: GOAL_NO_PROGRESS_LIMIT - 1, lastSignature: 'sig-old' }),
    lastCheck: makeCheck('sig-new', true),
    conventionsBriefAssembled: true,
    budgets: TASK,
    profile: 'task',
  });
  assert.equal(result.settled, false);
  assert.equal(result.loop.noProgressStreak, 0);
  assert.equal(result.loop.lastSignature, 'sig-new');
});

test('advanceGoalLoop fails a node that exceeds its attempt cap and escalates', () => {
  const result = advanceGoalLoop({
    graph: makeGraph([makeNode('a', 'running', { attempts: TASK.nodeAttemptCap })]),
    loop: makeLoop(),
    lastCheck: GOAL_CHECK_NEVER_RAN,
    conventionsBriefAssembled: true,
    budgets: TASK,
    profile: 'task',
  });
  assert.equal(result.settled, true);
  assert.equal(result.phase, 'stuck');
  assert.equal(result.signal?.type, 'goal-loop-node-attempt-cap');
  assert.equal(result.graph.nodes[0].status, 'failed');
  assert.equal(result.graph.nodes[0].attempts, TASK.nodeAttemptCap + 1);
  assert.match(result.signal!.body, /Node a/);
});

test('advanceGoalLoop increments attempts on running nodes for a working branch', () => {
  const result = advanceGoalLoop({
    graph: makeGraph([
      makeNode('a', 'verified'),
      makeNode('b', 'pending', { dependsOn: ['a'] }),
      makeNode('c', 'running', { attempts: 1 }),
    ]),
    loop: makeLoop(),
    lastCheck: greenCheck,
    conventionsBriefAssembled: true,
    budgets: TASK,
    profile: 'task',
  });
  assert.equal(result.settled, false);
  assert.equal(result.signal?.type, 'goal-loop-next-node');
  assert.equal(result.graph.nodes.find((n) => n.id === 'c')!.attempts, 2);
});

// ---------------------------------------------------------------------------
// advanceGoalLoop — working branches
// ---------------------------------------------------------------------------

test('advanceGoalLoop routes to plan-first when there is no plan', () => {
  const result = advanceGoalLoop({
    graph: makeGraph([]),
    loop: makeLoop(),
    lastCheck: GOAL_CHECK_NEVER_RAN,
    conventionsBriefAssembled: true,
    budgets: TASK,
    profile: 'task',
  });
  assert.equal(result.settled, false);
  assert.equal(result.signal?.type, 'goal-loop-plan-first');
});

test('advanceGoalLoop orients a repo job before a conventions brief exists', () => {
  const result = advanceGoalLoop({
    graph: makeGraph([makeNode('a', 'pending')]),
    loop: makeLoop(),
    lastCheck: GOAL_CHECK_NEVER_RAN,
    conventionsBriefAssembled: false,
    budgets: REPO,
    profile: 'repo',
  });
  assert.equal(result.signal?.type, 'goal-loop-conventions-brief');
});

test('advanceGoalLoop routes to an honest blocked report when no checks are discoverable', () => {
  const result = advanceGoalLoop({
    graph: makeGraph([makeNode('a', 'pending')]),
    loop: makeLoop(),
    lastCheck: makeCheck(GOAL_NO_CHECKS_SIGNATURE, false),
    conventionsBriefAssembled: true,
    budgets: TASK,
    profile: 'task',
  });
  assert.equal(result.signal?.type, 'goal-loop-no-checks');
  assert.match(result.signal!.body, /report_blocked/);
});

test('advanceGoalLoop routes to fix-checks when checks are failing', () => {
  const result = advanceGoalLoop({
    graph: makeGraph([makeNode('a', 'verified'), makeNode('b', 'pending', { dependsOn: ['a'] })]),
    loop: makeLoop(),
    lastCheck: makeCheck('sig-red', false),
    conventionsBriefAssembled: true,
    budgets: TASK,
    profile: 'task',
  });
  assert.equal(result.signal?.type, 'goal-loop-checks-failing');
});

test('advanceGoalLoop routes to declare when everything is verified and checks are green', () => {
  const result = advanceGoalLoop({
    graph: makeGraph([makeNode('a', 'verified'), makeNode('b', 'verified')]),
    loop: makeLoop(),
    lastCheck: greenCheck,
    conventionsBriefAssembled: true,
    budgets: TASK,
    profile: 'task',
  });
  assert.equal(result.signal?.type, 'goal-loop-declare');
  assert.match(result.signal!.body, /mark_task_complete/);
});

test('advanceGoalLoop asks to confirm checks when verified but checks never ran', () => {
  const result = advanceGoalLoop({
    graph: makeGraph([makeNode('a', 'verified')]),
    loop: makeLoop(),
    lastCheck: GOAL_CHECK_NEVER_RAN,
    conventionsBriefAssembled: true,
    budgets: TASK,
    profile: 'task',
  });
  assert.equal(result.signal?.type, 'goal-loop-confirm-checks');
});

test('advanceGoalLoop names the next ready node and lists other ready nodes', () => {
  const result = advanceGoalLoop({
    graph: makeGraph([
      makeNode('root', 'verified'),
      makeNode('b', 'pending', { dependsOn: ['root'] }),
      makeNode('c', 'pending', { dependsOn: ['root'] }),
    ]),
    loop: makeLoop(),
    lastCheck: greenCheck,
    conventionsBriefAssembled: true,
    budgets: TASK,
    profile: 'task',
  });
  assert.equal(result.signal?.type, 'goal-loop-next-node');
  assert.deepEqual(result.readyNodes, ['b', 'c']);
  assert.match(result.signal!.body, /Next ready node: b/);
  assert.match(result.signal!.body, /Other ready nodes: c/);
});

test('advanceGoalLoop routes to unblock when nothing is ready and the graph is incomplete', () => {
  const result = advanceGoalLoop({
    graph: makeGraph([makeNode('a', 'blocked'), makeNode('b', 'failed')]),
    loop: makeLoop(),
    lastCheck: greenCheck,
    conventionsBriefAssembled: true,
    budgets: TASK,
    profile: 'task',
  });
  assert.equal(result.signal?.type, 'goal-loop-unblock');
  assert.deepEqual(result.readyNodes, []);
});

// ---------------------------------------------------------------------------
// gitDisciplineRefusal
// ---------------------------------------------------------------------------

function gitSnapshot(overrides: Partial<GoalGitDisciplineSnapshot> = {}): GoalGitDisciplineSnapshot {
  return {
    isRepo: true,
    branch: 'agent/work',
    defaultBranch: 'main',
    dirtyFiles: [],
    agentBranches: [{ name: 'agent/work', aheadOfDefault: 1 }],
    ...overrides,
  };
}

test('gitDisciplineRefusal refuses when no git state is available', () => {
  assert.match(gitDisciplineRefusal(undefined)!, /no git state/);
});

test('gitDisciplineRefusal refuses when the workspace is not a repository', () => {
  assert.match(gitDisciplineRefusal(gitSnapshot({ isRepo: false }))!, /not a git repository/);
});

test('gitDisciplineRefusal refuses uncommitted work on the default branch', () => {
  const refusal = gitDisciplineRefusal(
    gitSnapshot({ branch: 'main', defaultBranch: 'main', dirtyFiles: ['src/a.ts'] }),
  );
  assert.match(refusal!, /default branch/);
  assert.match(refusal!, /agent\/<task-slug>/);
});

test('gitDisciplineRefusal refuses when the default branch cannot be established', () => {
  assert.match(
    gitDisciplineRefusal(gitSnapshot({ branch: null, defaultBranch: null }))!,
    /cannot establish a default branch/,
  );
});

test('gitDisciplineRefusal passes when an agent branch is ahead of the default', () => {
  assert.equal(gitDisciplineRefusal(gitSnapshot()), null);
});

test('gitDisciplineRefusal refuses when no agent branch is ahead', () => {
  const refusal = gitDisciplineRefusal(
    gitSnapshot({ agentBranches: [{ name: 'agent/work', aheadOfDefault: 0 }] }),
  );
  assert.match(refusal!, /no commits on an agent\/\* branch/);
});

test('gitDisciplineRefusal skips unsafe branch names', () => {
  const refusal = gitDisciplineRefusal(
    gitSnapshot({ agentBranches: [{ name: 'agent/work; rm', aheadOfDefault: 5 }] }),
  );
  assert.match(refusal!, /no commits on an agent\/\* branch/);
});

// ---------------------------------------------------------------------------
// settlementChurnWarning
// ---------------------------------------------------------------------------

test('settlementChurnWarning is empty without dirty tracked files', () => {
  assert.equal(settlementChurnWarning(undefined), '');
  assert.equal(settlementChurnWarning(gitSnapshot({ dirtyFiles: [] })), '');
  assert.equal(settlementChurnWarning(gitSnapshot({ dirtyFiles: ['?? untracked.ts'] })), '');
});

test('settlementChurnWarning surfaces dirty tracked files', () => {
  const warning = settlementChurnWarning(gitSnapshot({ dirtyFiles: ['dist/app.js'] }));
  assert.match(warning, /1 tracked file\(s\) are dirty/);
  assert.match(warning, /dist\/app\.js/);
});

test('settlementChurnWarning truncates beyond ten files', () => {
  const dirty = Array.from({ length: 11 }, (_, i) => `f${i}.ts`);
  const warning = settlementChurnWarning(gitSnapshot({ dirtyFiles: dirty }));
  assert.match(warning, /11 total/);
});

// ---------------------------------------------------------------------------
// evaluateCompletionGate
// ---------------------------------------------------------------------------

test('completion gate refuses an already-escalated task', () => {
  const outcome = evaluateCompletionGate({
    graph: makeGraph([makeNode('a', 'verified')]),
    loop: makeLoop({ phase: 'stuck' }),
    lastCheck: greenCheck,
    profile: 'task',
  });
  assert.equal(outcome.allowed, false);
  assert.match((outcome as { reason: string }).reason, /already escalated/);
});

test('completion gate refuses when there is no task graph', () => {
  const outcome = evaluateCompletionGate({
    graph: makeGraph([]),
    loop: makeLoop(),
    lastCheck: greenCheck,
    profile: 'task',
  });
  assert.equal(outcome.allowed, false);
  assert.match((outcome as { reason: string }).reason, /no task graph/);
});

test('completion gate refuses when nodes are not all verified', () => {
  const outcome = evaluateCompletionGate({
    graph: makeGraph([makeNode('a', 'verified'), makeNode('b', 'pending')]),
    loop: makeLoop(),
    lastCheck: greenCheck,
    profile: 'task',
  });
  assert.equal(outcome.allowed, false);
  assert.match((outcome as { reason: string }).reason, /b \(pending\)/);
});

test('completion gate refuses when the most recent checks did not pass', () => {
  const outcome = evaluateCompletionGate({
    graph: makeGraph([makeNode('a', 'verified')]),
    loop: makeLoop(),
    lastCheck: makeCheck('sig-red', false),
    profile: 'task',
  });
  assert.equal(outcome.allowed, false);
  assert.match((outcome as { reason: string }).reason, /run_checks did not pass/);
});

test('completion gate allows a task-profile job with verified nodes and green checks', () => {
  const outcome = evaluateCompletionGate({
    graph: makeGraph([makeNode('a', 'verified')]),
    loop: makeLoop(),
    lastCheck: greenCheck,
    profile: 'task',
  });
  assert.equal(outcome.allowed, true);
  assert.equal((outcome as { churnWarning: string }).churnWarning, '');
});

test('completion gate allows a repo job that satisfies git discipline and warns about churn', () => {
  const outcome = evaluateCompletionGate({
    graph: makeGraph([makeNode('a', 'verified')]),
    loop: makeLoop(),
    lastCheck: greenCheck,
    profile: 'repo',
    git: gitSnapshot({ dirtyFiles: ['dist/app.js'] }),
  });
  assert.equal(outcome.allowed, true);
  assert.match((outcome as { churnWarning: string }).churnWarning, /dist\/app\.js/);
});

test('completion gate refuses a repo job on the default branch with dirty files', () => {
  const outcome = evaluateCompletionGate({
    graph: makeGraph([makeNode('a', 'verified')]),
    loop: makeLoop(),
    lastCheck: greenCheck,
    profile: 'repo',
    git: gitSnapshot({ branch: 'main', defaultBranch: 'main', dirtyFiles: ['src/a.ts'] }),
  });
  assert.equal(outcome.allowed, false);
  assert.match((outcome as { reason: string }).reason, /git discipline/);
});

test('completion gate refuses a repo job with no git snapshot', () => {
  const outcome = evaluateCompletionGate({
    graph: makeGraph([makeNode('a', 'verified')]),
    loop: makeLoop(),
    lastCheck: greenCheck,
    profile: 'repo',
  });
  assert.equal(outcome.allowed, false);
  assert.match((outcome as { reason: string }).reason, /no git state/);
});

// ---------------------------------------------------------------------------
// state transitions
// ---------------------------------------------------------------------------

test('recordBlockedReport settles a working loop with a precise reason', () => {
  const result = recordBlockedReport(makeLoop(), 'Missing deploy credentials.');
  assert.equal(result.phase, 'stuck');
  assert.equal(result.reason, 'Missing deploy credentials.');
});

test('recordBlockedReport leaves an already-settled loop unchanged', () => {
  const done = makeLoop({ phase: 'done' });
  assert.equal(recordBlockedReport(done, 'x'), done);
});

test('recordCompletion records completion with evidence', () => {
  const result = recordCompletion(makeLoop(), 'Changed the parser and tests pass.');
  assert.equal(result.phase, 'done');
  assert.equal(result.evidence, 'Changed the parser and tests pass.');
});
test('a cached check cannot increase a stall streak, and real graph progress resets it', () => {
  const input = {
    graph: makeGraph([makeNode('a', 'running')]), loop: makeLoop(),
    lastCheck: greenCheck, conventionsBriefAssembled: true, budgets: TASK, profile: 'task' as const,
  };
  const first = advanceGoalLoop(input);
  const cached = advanceGoalLoop({ ...input, loop: first.loop });
  assert.equal(cached.loop.noProgressStreak, 0);
  const repeated = advanceGoalLoop({ ...input, loop: cached.loop, lastCheck: { ...greenCheck, ranAt: 'new' } });
  assert.equal(repeated.loop.noProgressStreak, 1);
  const moved = advanceGoalLoop({ ...input, loop: repeated.loop,
    graph: makeGraph([makeNode('a', 'verified')]), lastCheck: { ...greenCheck, ranAt: 'newer' } });
  assert.equal(moved.loop.noProgressStreak, 0);
});
