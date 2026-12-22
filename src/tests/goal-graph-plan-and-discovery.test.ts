import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_GOAL_GRAPH_NODES,
  applyGoalGraphUpdate,
  transitiveDependents,
} from '../engine/workers/coding-worker/goal-graph/plan-validation.js';
import {
  discoverCheck,
  packageManifestHash,
  type GoalDiscoveryReader,
} from '../engine/workers/coding-worker/goal-graph/check-discovery.js';
import type {
  GoalTaskGraph,
  ProposedGoalTaskGraph,
} from '../core/schemas/goal-graph.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function graph(
  nodes: Array<{
    id: string;
    status?: string;
    dependsOn?: string[];
    evidence?: string | null;
    attempts?: number;
    reopenReason?: string | null;
  }>,
): GoalTaskGraph {
  return {
    revision: 1,
    goal: 'test goal',
    nodes: nodes.map((node) => ({
      id: node.id,
      title: `Node ${node.id}`,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      status: (node.status ?? 'pending') as any,
      dependsOn: node.dependsOn ?? [],
      attempts: node.attempts ?? 0,
      evidence: node.evidence ?? null,
      reopenReason: node.reopenReason ?? null,
    })),
  };
}

function proposed(nodes: Array<Record<string, unknown>>, revision = 1, goal = 'test goal'): ProposedGoalTaskGraph {
  return { revision, goal, nodes: nodes as ProposedGoalTaskGraph['nodes'] };
}

function inMemoryReader(files: Record<string, string>, dirs: Record<string, string[]>): GoalDiscoveryReader {
  return {
    async exists(path) {
      return Object.hasOwn(files, path) || Object.hasOwn(dirs, path);
    },
    async readFile(path) {
      if (Object.hasOwn(files, path)) return files[path];
      throw new Error(`ENOENT: ${path}`);
    },
    async readdir(path) {
      if (Object.hasOwn(dirs, path)) return dirs[path];
      throw new Error(`ENOENT: ${path}`);
    },
  };
}

// ---------------------------------------------------------------------------
// applyGoalGraphUpdate — revision compare-and-swap and node basics
// ---------------------------------------------------------------------------

test('applyGoalGraphUpdate rejects a stale revision', () => {
  const result = applyGoalGraphUpdate(proposed([{ id: 'a', title: 'A', status: 'pending' }], 0), graph([]));
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(result.errors.join(' '), /stale revision: proposed 0, current 1/);
  }
});

test('applyGoalGraphUpdate rejects an empty node list', () => {
  const result = applyGoalGraphUpdate(proposed([]), graph([]));
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(result.errors.join(' '), /at least one node/);
  }
});

test('applyGoalGraphUpdate rejects an empty goal', () => {
  const result = applyGoalGraphUpdate(
    proposed([{ id: 'a', title: 'A', status: 'pending' }], 1, '   '),
    graph([]),
  );
  assert.equal(result.ok, false);
});

test('applyGoalGraphUpdate rejects duplicate node ids', () => {
  const result = applyGoalGraphUpdate(
    proposed([
      { id: 'a', title: 'A', status: 'pending' },
      { id: 'a', title: 'A again', status: 'pending' },
    ]),
    graph([]),
  );
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(result.errors.join(' '), /duplicate node id: a/);
  }
});

test(`applyGoalGraphUpdate rejects more than ${MAX_GOAL_GRAPH_NODES} nodes`, () => {
  const many = Array.from({ length: MAX_GOAL_GRAPH_NODES + 1 }, (_, i) => ({
    id: `n${i}`,
    title: `N ${i}`,
    status: 'pending',
  }));
  const result = applyGoalGraphUpdate(proposed(many), graph([]));
  assert.equal(result.ok, false);
});

// ---------------------------------------------------------------------------
// applyGoalGraphUpdate — dependency rules
// ---------------------------------------------------------------------------

test('applyGoalGraphUpdate rejects unknown dependency ids', () => {
  const result = applyGoalGraphUpdate(
    proposed([{ id: 'a', title: 'A', status: 'pending', dependsOn: ['ghost'] }]),
    graph([]),
  );
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(result.errors.join(' '), /unknown id 'ghost'/);
  }
});

test('applyGoalGraphUpdate rejects self-dependency', () => {
  const result = applyGoalGraphUpdate(
    proposed([{ id: 'a', title: 'A', status: 'pending', dependsOn: ['a'] }]),
    graph([]),
  );
  assert.equal(result.ok, false);
});

test('applyGoalGraphUpdate rejects dependency cycles', () => {
  const result = applyGoalGraphUpdate(
    proposed([
      { id: 'a', title: 'A', status: 'pending', dependsOn: ['b'] },
      { id: 'b', title: 'B', status: 'pending', dependsOn: ['a'] },
    ]),
    graph([]),
  );
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(result.errors.join(' '), /acyclic/);
  }
});

test('applyGoalGraphUpdate rejects removing a node other nodes still depend on', () => {
  const current = graph([
    { id: 'a' },
    { id: 'b', dependsOn: ['a'] },
  ]);
  // The proposal keeps b's dependency on a but drops a: rejected.
  const result = applyGoalGraphUpdate(
    proposed([{ id: 'b', title: 'B', status: 'pending', dependsOn: ['a'] }]),
    current,
  );
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(result.errors.join(' '), /node a cannot be removed/);
  }

  // Dropping a AND b's dependency in the same call is a legal re-plan.
  const replanned = applyGoalGraphUpdate(
    proposed([{ id: 'b', title: 'B', status: 'pending' }]),
    current,
  );
  assert.equal(replanned.ok, true);
});

// ---------------------------------------------------------------------------
// applyGoalGraphUpdate — transitions, evidence, reopen
// ---------------------------------------------------------------------------

test('applyGoalGraphUpdate rejects an illegal transition', () => {
  const current = graph([{ id: 'a', status: 'verified', evidence: 'done' }]);
  const result = applyGoalGraphUpdate(
    proposed([{ id: 'a', title: 'Node a', status: 'running' }]),
    current,
  );
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(result.errors.join(' '), /illegal transition verified -> running/);
  }
});

test('applyGoalGraphUpdate requires evidence to verify', () => {
  const current = graph([{ id: 'a', status: 'running' }]);
  const result = applyGoalGraphUpdate(
    proposed([{ id: 'a', title: 'Node a', status: 'verified' }]),
    current,
  );
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(result.errors.join(' '), /'verified' requires non-empty evidence/);
  }
});

test('applyGoalGraphUpdate rejects new nodes starting verified', () => {
  const result = applyGoalGraphUpdate(
    proposed([{ id: 'a', title: 'A', status: 'verified', evidence: 'x' }]),
    graph([]),
  );
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(result.errors.join(' '), /new nodes cannot start as 'verified'/);
  }
});

test('applyGoalGraphUpdate applies a legal graph: revision bumps, ready ids derive, attempts preserved', () => {
  const current = graph([
    { id: 'a', status: 'verified', evidence: 'done' },
    { id: 'b', status: 'running' },
  ]);
  // Preserve attempts by giving node b a prior attempt count.
  current.nodes.find((n) => n.id === 'b')!.attempts = 2;
  const result = applyGoalGraphUpdate(
    proposed([
      { id: 'a', title: 'Node a', status: 'verified', evidence: 'done' },
      { id: 'b', title: 'Node b', status: 'verified', evidence: 'fixed it' },
      { id: 'c', title: 'Node c', status: 'pending', dependsOn: ['b'] },
    ]),
    current,
  );
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.graph.revision, 2);
    assert.deepEqual(result.readyIds, ['c']);
    assert.equal(result.graph.nodes.find((n) => n.id === 'b')!.attempts, 2);
    assert.equal(result.graph.nodes.find((n) => n.id === 'b')!.evidence, 'fixed it');
  }
});

test('applyGoalGraphUpdate rejects dependsOn changes while running', () => {
  const current = graph([
    { id: 'a' },
    { id: 'b', status: 'running' },
  ]);
  const result = applyGoalGraphUpdate(
    proposed([
      { id: 'a', title: 'Node a', status: 'pending' },
      { id: 'b', title: 'Node b', status: 'running', dependsOn: ['a'] },
    ]),
    current,
  );
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(result.errors.join(' '), /dependsOn cannot change while running/);
  }
});

test('applyGoalGraphUpdate reopens a verified node with a reason and resets dependents', () => {
  const current = graph([
    { id: 'a', status: 'verified', evidence: 'done' },
    { id: 'b', status: 'verified', evidence: 'done', dependsOn: ['a'] },
    { id: 'c', status: 'pending', dependsOn: ['b'] },
  ]);
  const result = applyGoalGraphUpdate(
    proposed([
      { id: 'a', title: 'Node a', status: 'pending', reopenReason: 'later step contradicts this' },
      { id: 'b', title: 'Node b', status: 'verified', evidence: 'done', dependsOn: ['a'] },
      { id: 'c', title: 'Node c', status: 'pending', dependsOn: ['b'] },
    ]),
    current,
  );
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.deepEqual(result.reopened, ['a']);
    assert.deepEqual(result.resetDependents.sort(), ['b', 'c']);
    const a = result.graph.nodes.find((n) => n.id === 'a')!;
    const b = result.graph.nodes.find((n) => n.id === 'b')!;
    assert.equal(a.status, 'pending');
    assert.equal(a.evidence, null);
    assert.equal(a.reopenReason, 'later step contradicts this');
    assert.equal(b.status, 'pending');
    assert.equal(b.evidence, null);
  }
});

test('applyGoalGraphUpdate requires a reopen reason', () => {
  const current = graph([{ id: 'a', status: 'verified', evidence: 'done' }]);
  const result = applyGoalGraphUpdate(
    proposed([{ id: 'a', title: 'Node a', status: 'pending' }]),
    current,
  );
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(result.errors.join(' '), /requires a reopenReason/);
  }
});

test('transitiveDependents walks the dependency graph', () => {
  const current = graph([
    { id: 'a' },
    { id: 'b', dependsOn: ['a'] },
    { id: 'c', dependsOn: ['b'] },
    { id: 'd' },
  ]);
  const deps = transitiveDependents('a', current.nodes);
  assert.deepEqual([...deps].sort(), ['b', 'c']);
});

// ---------------------------------------------------------------------------
// check auto-discovery
// ---------------------------------------------------------------------------

test('discoverCheck finds a package.json test script with the lockfile package manager', async () => {
  const reader = inMemoryReader(
    { 'package.json': JSON.stringify({ scripts: { test: 'vitest run' } }) },
    { 'pnpm-lock.yaml': [] },
  );
  const found = await discoverCheck(reader);
  assert.ok(found);
  assert.equal(found!.command, 'pnpm test');
  assert.match(found!.source, /package\.json scripts\.test/);
  assert.equal(found!.manifestHash, packageManifestHash(JSON.stringify({ scripts: { test: 'vitest run' } })));
});

test('discoverCheck defaults to npm without a lockfile', async () => {
  const reader = inMemoryReader({ 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) }, {});
  const found = await discoverCheck(reader);
  assert.equal(found!.command, 'npm test');
});

test('discoverCheck rejects the npm-init placeholder test script', async () => {
  const reader = inMemoryReader(
    { 'package.json': JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) },
    {},
  );
  const found = await discoverCheck(reader);
  assert.equal(found, null);
});

test('discoverCheck falls through to the Makefile test target', async () => {
  const reader = inMemoryReader({ Makefile: '.PHONY: test\ntest:\n\tpytest\n' }, {});
  const found = await discoverCheck(reader);
  assert.equal(found!.command, 'make test');
  assert.match(found!.source, /Makefile test target/);
});

test('discoverCheck finds a confident CI workflow test step', async () => {
  const reader = inMemoryReader(
    { '.github/workflows/ci.yml': 'jobs:\n  test:\n    steps:\n      - run: pnpm run test\n' },
    { '.github/workflows': ['ci.yml'] },
  );
  const found = await discoverCheck(reader);
  assert.equal(found!.command, 'pnpm run test');
  assert.match(found!.source, /\.github\/workflows\/ci\.yml/);
});

test('discoverCheck falls through to known runner configs', async () => {
  const reader = inMemoryReader({ 'jest.config.js': 'module.exports = {};' }, {});
  const found = await discoverCheck(reader);
  assert.equal(found!.command, 'npx jest');
});

test('discoverCheck returns null when nothing is configured or discoverable', async () => {
  const reader = inMemoryReader({ 'README.md': '# nothing here' }, {});
  const found = await discoverCheck(reader);
  assert.equal(found, null);
});

test('packageManifestHash is a stable 16-hex prefix', () => {
  const hash = packageManifestHash('{"name":"x"}');
  assert.match(hash, /^[0-9a-f]{16}$/);
  assert.equal(hash, packageManifestHash('{"name":"x"}'));
  assert.notEqual(hash, packageManifestHash('{"name":"y"}'));
});
test('CI discovery retains the full test command without matching a commented or compound step', async () => {
  for (const command of ['npm run test:unit', 'npm test -- --runInBand', 'pnpm run test:api -- --serial']) {
    const reader = inMemoryReader(
      { '.github/workflows/check.yml': '# run: npm test\n- run: npm test && deploy\n- run: ' + command + '\n' },
      { '.github/workflows': ['check.yml'] },
    );
    assert.equal((await discoverCheck(reader))?.command, command);
  }
});
