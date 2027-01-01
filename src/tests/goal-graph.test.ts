import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as v from 'valibot';
import {
  EMPTY_GOAL_TASK_GRAPH,
  GOAL_LOOP_BUDGET_PROFILES,
  GoalGraphRunStateSchema,
  GoalLoopStateSchema,
  GoalTaskGraphSchema,
  allGoalNodesVerified,
  deriveReadyGoalNodes,
  goalLoopPhaseToWorkerRunStatus,
  type GoalGraphRunState,
  type GoalTaskGraph,
} from '../core/schemas/goal-graph.js';
import {
  goalCheckRunToVerificationEvidence,
  goalGraphToPlanItems,
  goalLoopPhaseToTaskRunStatus,
} from '../engine/workers/coding-worker/goal-graph/store-mapping.js';
import { createCodingWorkerSessionPlan } from '../engine/workers/coding-worker/session/child-session-names.js';
import {
  InMemoryCodingTaskRunStore,
  JsonFileCodingTaskRunStore,
  type CodingTaskRunRecord,
} from '../engine/workers/coding-worker/session/task-run-store.js';

const SAMPLE_GRAPH: GoalTaskGraph = {
  revision: 3,
  goal: 'Ship the goal-graph contracts slice',
  nodes: [
    { id: 'types', title: 'Define goal-graph types', status: 'verified', dependsOn: [], attempts: 1, evidence: 'typecheck passed', reopenReason: null },
    { id: 'card', title: 'Add the Gorombo Connect model card', status: 'verified', dependsOn: [], attempts: 2, evidence: 'card tests passed', reopenReason: null },
    { id: 'store', title: 'Map goal state into the task-run store', status: 'pending', dependsOn: ['types', 'card'], attempts: 0, evidence: null, reopenReason: null },
    { id: 'tests', title: 'Cover the mapping with unit tests', status: 'pending', dependsOn: ['store'], attempts: 0, evidence: null, reopenReason: null },
  ],
};

const SAMPLE_RUN_STATE: GoalGraphRunState = {
  graph: SAMPLE_GRAPH,
  loop: {
    phase: 'working',
    iteration: 2,
    noProgressStreak: 0,
    lastSignature: 'sig-1',
    evidence: null,
    reason: null,
  },
  lastCheck: {
    signature: 'sig-1',
    passed: false,
    ranAt: '2026-12-11T00:00:00.000Z',
    results: [
      { name: 'typecheck', exitCode: 0, output: 'no errors' },
      { name: 'unit', exitCode: 1, output: '1 failing\n  mapping rejects invalid status' },
    ],
  },
  budgets: GOAL_LOOP_BUDGET_PROFILES.task,
};

function sampleRecord(): CodingTaskRunRecord {
  return {
    taskId: 'task-goal-graph',
    status: 'implementing',
    sessionPlan: createCodingWorkerSessionPlan('task-goal-graph'),
    plan: [],
    events: [],
    verificationEvidence: [],
    goalGraph: SAMPLE_RUN_STATE,
    createdAt: '2026-12-11T00:00:00.000Z',
    updatedAt: '2026-12-11T00:00:00.000Z',
  };
}

test('goal task graph schema accepts a valid graph and rejects an invalid node status', () => {
  assert.equal(v.safeParse(GoalTaskGraphSchema, SAMPLE_GRAPH).success, true);

  const invalid = {
    ...SAMPLE_GRAPH,
    nodes: [{ ...SAMPLE_GRAPH.nodes[0], status: 'exploded' }],
  };
  assert.equal(v.safeParse(GoalTaskGraphSchema, invalid).success, false);
});

test('goal graph run state schema requires graph, loop, and budgets', () => {
  assert.equal(v.safeParse(GoalGraphRunStateSchema, SAMPLE_RUN_STATE).success, true);
  assert.equal(v.safeParse(GoalGraphRunStateSchema, { graph: SAMPLE_GRAPH }).success, false);
  assert.equal(
    v.safeParse(GoalGraphRunStateSchema, { ...SAMPLE_RUN_STATE, lastCheck: null }).success,
    true,
  );
});

test('deriveReadyGoalNodes yields only pending nodes with verified dependencies', () => {
  assert.deepEqual(deriveReadyGoalNodes(SAMPLE_GRAPH), ['store']);

  const unblocked = {
    ...SAMPLE_GRAPH,
    nodes: SAMPLE_GRAPH.nodes.map((node) =>
      node.id === 'types' || node.id === 'card' ? { ...node, status: 'verified' as const } : node,
    ),
  };
  assert.deepEqual(deriveReadyGoalNodes(unblocked), ['store']);

  const running = {
    ...unblocked,
    nodes: unblocked.nodes.map((node) =>
      node.id === 'store' ? { ...node, status: 'running' as const } : node,
    ),
  };
  assert.deepEqual(deriveReadyGoalNodes(running), []);
});

test('allGoalNodesVerified is false for the empty graph and true when every node is verified', () => {
  assert.equal(allGoalNodesVerified(EMPTY_GOAL_TASK_GRAPH), false);

  const verified: GoalTaskGraph = {
    revision: 1,
    goal: 'done',
    nodes: SAMPLE_GRAPH.nodes.map((node) => ({ ...node, status: 'verified' as const })),
  };
  assert.equal(allGoalNodesVerified(verified), true);
});

test('D16 budget profiles match the resolved decision values', () => {
  assert.deepEqual(GOAL_LOOP_BUDGET_PROFILES.task, {
    maxIterations: 12,
    maxSearches: 3,
    nodeAttemptCap: 4,
  });
  assert.deepEqual(GOAL_LOOP_BUDGET_PROFILES.repo, {
    maxIterations: 24,
    maxSearches: 5,
    nodeAttemptCap: 6,
  });
});

test('goal-loop phases map onto worker run and task-run statuses', () => {
  const checkout = { ...SAMPLE_RUN_STATE.loop, phase: 'cloned' };
  assert.equal(v.safeParse(GoalGraphRunStateSchema, { ...SAMPLE_RUN_STATE, loop: checkout }).success, true);
  assert.equal(v.safeParse(GoalLoopStateSchema, checkout).success, false);
  assert.equal(goalLoopPhaseToWorkerRunStatus('cloned'), 'cloned');
  assert.equal(goalLoopPhaseToTaskRunStatus('cloned'), 'cloned');
  const inspection = { ...SAMPLE_RUN_STATE.loop, phase: 'inspected' };
  assert.equal(v.safeParse(GoalGraphRunStateSchema, { ...SAMPLE_RUN_STATE, loop: inspection }).success, true);
  assert.equal(v.safeParse(GoalLoopStateSchema, inspection).success, false);
  assert.equal(goalLoopPhaseToWorkerRunStatus('inspected'), 'completed');
  assert.equal(goalLoopPhaseToTaskRunStatus('inspected'), 'completed');
  assert.equal(goalLoopPhaseToWorkerRunStatus('done'), 'completed');
  assert.equal(goalLoopPhaseToWorkerRunStatus('stuck'), 'blocked');
  assert.equal(goalLoopPhaseToWorkerRunStatus('working'), undefined);

  assert.equal(goalLoopPhaseToTaskRunStatus('working'), 'implementing');
  assert.equal(goalLoopPhaseToTaskRunStatus('done'), 'completed');
  assert.equal(goalLoopPhaseToTaskRunStatus('stuck'), 'blocked');
});

test('goal graph projects into plan items owned by the coding worker', () => {
  const items = goalGraphToPlanItems(SAMPLE_GRAPH);
  assert.deepEqual(items.map((item) => item.id), ['types', 'card', 'store', 'tests']);
  assert.deepEqual(
    items.map((item) => item.status),
    ['completed', 'completed', 'pending', 'pending'],
  );
  assert.ok(items.every((item) => item.owner === 'coding-worker'));
});

test('a goal check run projects into bounded verification evidence', () => {
  const evidence = goalCheckRunToVerificationEvidence(SAMPLE_RUN_STATE.lastCheck!);
  assert.equal(evidence.length, 2);
  assert.deepEqual(
    evidence.map((entry) => [entry.command, entry.status, entry.exitCode]),
    [['typecheck', 'passed', 0], ['unit', 'failed', 1]],
  );
  assert.ok(evidence.every((entry) => entry.parser === 'goal-graph'));
  assert.equal(evidence[0].summary, 'no errors');
});

test('the task-run store round-trips embedded goal-graph state', async () => {
  const memory = new InMemoryCodingTaskRunStore();
  const record = sampleRecord();
  await memory.upsert(record);
  const loaded = await memory.get(record.taskId);
  assert.deepEqual(loaded, record);

  // Mutating the loaded clone must not reach back into the store.
  loaded!.goalGraph!.loop.iteration = 99;
  const again = await memory.get(record.taskId);
  assert.equal(again!.goalGraph!.loop.iteration, 2);
});

test('the JSON task-run store persists goal-graph state and rejects corrupt records', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'goal-graph-store-'));
  try {
    const filePath = join(dir, 'task-runs.json');
    const valid = sampleRecord();
    const corrupt = {
      ...sampleRecord(),
      taskId: 'task-corrupt',
      goalGraph: { ...SAMPLE_RUN_STATE, budgets: { maxIterations: 'many' } },
    } as unknown as CodingTaskRunRecord;
    await writeFile(filePath, `${JSON.stringify([valid, corrupt])}\n`, 'utf8');

    const store = new JsonFileCodingTaskRunStore(filePath);
    const listed = await store.list();
    assert.deepEqual(listed.map((entry) => entry.taskId), ['task-goal-graph']);

    const loaded = await store.get('task-goal-graph');
    assert.deepEqual(loaded, valid);

    // A fresh upsert rewrites the file with the valid record only.
    await store.upsert({ ...valid, status: 'completed' });
    const rewritten = JSON.parse(await readFile(filePath, 'utf8'));
    assert.deepEqual(rewritten.map((entry: { taskId: string }) => entry.taskId), ['task-goal-graph']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
