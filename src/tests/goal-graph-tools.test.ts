import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GOAL_LOOP_BUDGET_PROFILES,
  createInitialGoalGraphRunState,
  type GoalCheckRun,
  type GoalLoopBudgetProfile,
} from '../core/schemas/goal-graph.js';
import { InMemoryCodingTaskRunStore } from '../engine/workers/coding-worker/session/task-run-store.js';
import {
  deriveGoalGraphTaskId,
  createGoalGraphStatePort,
} from '../engine/workers/coding-worker/goal-graph/goal-graph-state.js';
import { detectGoalLoopProfile } from '../engine/workers/coding-worker/goal-graph/goal-graph-context.js';
import {
  createGoalGraphTools,
  type GoalGraphToolName,
} from '../engine/workers/coding-worker/goal-graph/goal-graph-tools.js';
import { runGoalGraphSeam } from '../engine/workers/coding-worker/goal-graph/goal-graph-seam.js';
import { GOAL_NO_CHECKS_SIGNATURE } from '../engine/workers/coding-worker/goal-graph/loop-brain.js';
import type { ToolDefinition } from '@flue/runtime';

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

interface FakeExecResponse {
  exitCode: number;
  stdout?: string;
  stderr?: string;
}

interface FakeGitState {
  isRepo: boolean;
  branch: string | null;
  dirty: string[];
  defaultBranch: 'main' | 'master' | null;
  originHead?: string;
  agentBranches: string[];
  ahead: Record<string, number>;
  commits?: string[];
}

function gitExecHandler(state: FakeGitState): (command: string) => FakeExecResponse | undefined {
  return (command: string) => {
    if (command === 'git rev-parse --is-inside-work-tree') {
      return state.isRepo ? { exitCode: 0, stdout: 'true' } : { exitCode: 128, stderr: 'not a git repository' };
    }
    if (command === 'git rev-parse --abbrev-ref HEAD') {
      return state.branch !== null ? { exitCode: 0, stdout: state.branch } : { exitCode: 128, stderr: 'unborn' };
    }
    if (command === 'git status --porcelain') {
      return { exitCode: 0, stdout: state.dirty.join('\n') };
    }
    if (command === 'git log --oneline -10') {
      return { exitCode: 0, stdout: (state.commits ?? []).join('\n') };
    }
    if (command === 'git branch --list "agent/*" --format="%(refname:short)"') {
      return { exitCode: 0, stdout: state.agentBranches.join('\n') };
    }
    if (command === 'git rev-parse --verify main' || command === 'git rev-parse --verify master') {
      const candidate = command.endsWith('main') ? 'main' : 'master';
      return state.defaultBranch === candidate ? { exitCode: 0, stdout: 'abc123' } : { exitCode: 1, stderr: 'unknown' };
    }
    if (command === 'git symbolic-ref refs/remotes/origin/HEAD') {
      return state.originHead
        ? { exitCode: 0, stdout: `refs/remotes/origin/${state.originHead}` }
        : { exitCode: 1, stderr: 'unknown' };
    }
    const revList = command.match(/^git rev-list --count (\S+)\.\.(\S+)$/);
    if (revList) {
      return { exitCode: 0, stdout: String(state.ahead[revList[2]] ?? 0) };
    }
    return undefined;
  };
}

function makeFakeSandbox(options: {
  files?: Record<string, string>;
  dirs?: Record<string, string[]>;
  execHandler?: (command: string) => FakeExecResponse | undefined;
  execLog?: string[];
}) {
  const files = options.files ?? {};
  const dirs = options.dirs ?? {};
  const sandbox = {
    cwd: '/workspace',
    async exists(path: string) {
      return Object.hasOwn(files, path) || Object.hasOwn(dirs, path);
    },
    async readFile(path: string) {
      if (Object.hasOwn(files, path)) return files[path];
      throw new Error(`ENOENT: ${path}`);
    },
    async readdir(path: string) {
      if (Object.hasOwn(dirs, path)) return dirs[path];
      throw new Error(`ENOENT: ${path}`);
    },
    async exec(command: string) {
      options.execLog?.push(command);
      const response = options.execHandler?.(command) ?? { exitCode: 0, stdout: '' };
      return {
        exitCode: response.exitCode,
        stdout: response.stdout ?? '',
        stderr: response.stderr ?? '',
      };
    },
  };
  return { sandbox, harness: { name: 'fake', sandbox } };
}

const fakeLog = {
  info() {},
  warn() {},
  error() {},
  debug() {},
} as never;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function callTool(tool: ToolDefinition, data: unknown, harness?: unknown): Promise<any> {
  const ctx = {
    toolCallId: 'test-call',
    log: fakeLog,
    ...(data !== undefined ? { data } : {}),
    ...(harness !== undefined ? { harness } : {}),
  };
  return tool.run(ctx as never);
}

function findTool(tools: ToolDefinition[], name: GoalGraphToolName): ToolDefinition {
  const tool = tools.find((candidate) => candidate.name === name);
  assert.ok(tool, `tool ${name} not found`);
  return tool!;
}

function makePort(store: InMemoryCodingTaskRunStore, taskId: string, profile: GoalLoopBudgetProfile = 'task') {
  return createGoalGraphStatePort({ store, taskId, profile });
}

function makeTools(port: ReturnType<typeof makePort>, profile: GoalLoopBudgetProfile = 'task',
    sandbox = makeFakeSandbox({}).sandbox, workspaceDigest = async () => 'fixture') {
  return createGoalGraphTools({ port, profile, getSandbox: async () => sandbox, workspaceDigest });
}

async function seedState(
  port: ReturnType<typeof makePort>,
  update: (state: ReturnType<typeof createInitialGoalGraphRunState>) => ReturnType<typeof createInitialGoalGraphRunState>,
) {
  await port.mutate((previous) => update(previous));
}

const greenCheck: GoalCheckRun = {
  signature: 'sig-green', workspaceDigest: 'fixture',
  passed: true,
  ranAt: '2026-12-11T00:00:00.000Z',
  results: [{ name: 'test', exitCode: 0, output: 'all passed' }],
};

const redCheck: GoalCheckRun = {
  signature: 'sig-red',
  passed: false,
  ranAt: '2026-12-11T00:00:00.000Z',
  results: [{ name: 'test', exitCode: 1, output: 'failures' }],
};

function verifiedGraph() {
  return {
    revision: 1,
    goal: 'test goal',
    nodes: [
      { id: 'a', title: 'Node a', status: 'verified' as const, dependsOn: [], attempts: 0, evidence: 'done', reopenReason: null },
    ],
  };
}

// ---------------------------------------------------------------------------
// Task identity + profile detection
// ---------------------------------------------------------------------------

test('deriveGoalGraphTaskId is deterministic and separates goals and workspaces', () => {
  const a = deriveGoalGraphTaskId('Fix the parser', '/workspace/repo');
  const b = deriveGoalGraphTaskId('fix   the parser', '/workspace/repo');
  const c = deriveGoalGraphTaskId('Fix the parser', '/workspace/other');
  const d = deriveGoalGraphTaskId('Different goal', '/workspace/repo');
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.notEqual(a, d);
  assert.match(a, /^goal-graph-[0-9a-f]{16}$/);
});

test('detectGoalLoopProfile: .git plus a manifest is repo, otherwise task', () => {
  const root = mkdtempSync(join(tmpdir(), 'goal-profile-'));
  try {
    // No .git => task.
    assert.equal(detectGoalLoopProfile(root), 'task');
    // .git without a manifest => task.
    mkdirSync(join(root, '.git'), { recursive: true });
    assert.equal(detectGoalLoopProfile(root), 'task');
    // .git plus package.json => repo.
    writeFileSync(join(root, 'package.json'), '{}');
    assert.equal(detectGoalLoopProfile(root), 'repo');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// State port (D15)
// ---------------------------------------------------------------------------

test('the state port seeds initial state and persists mutations through the store', async () => {
  const store = new InMemoryCodingTaskRunStore();
  const port = makePort(store, 'task-1');

  const initial = await port.read();
  assert.equal(initial.loop.phase, 'working');
  assert.equal(initial.graph.nodes.length, 0);
  assert.equal(initial.budgets.maxIterations, GOAL_LOOP_BUDGET_PROFILES.task.maxIterations);

  // Reading alone does not persist.
  assert.equal(await store.get('task-1'), undefined);

  await port.mutate((previous) => ({ ...previous, graph: verifiedGraph() }));
  const record = await store.get('task-1');
  assert.ok(record);
  assert.equal(record!.goalGraph!.graph.nodes.length, 1);
  assert.equal(record!.status, 'implementing');
  assert.equal(record!.plan.length, 1);
  assert.equal(record!.plan[0].status, 'completed');
});

test('the state port maps terminal phases to run status and never resurrects terminal records', async () => {
  const store = new InMemoryCodingTaskRunStore();
  const port = makePort(store, 'task-2');

  await port.mutate((previous) => ({
    ...previous,
    graph: verifiedGraph(),
    loop: { ...previous.loop, phase: 'done', evidence: 'shipped' },
  }));
  assert.equal((await store.get('task-2'))!.status, 'completed');

  await port.mutate((previous) => ({
    ...previous,
    graph: verifiedGraph(),
    loop: { ...previous.loop, phase: 'stuck', reason: 'blocked' },
  }));
  assert.equal((await store.get('task-2'))!.status, 'blocked');

  // A pre-existing terminal record is not resurrected by a working phase.
  const record = (await store.get('task-2'))!;
  record.status = 'failed';
  await store.upsert(record);
  await port.mutate((previous) => ({ ...previous, loop: { ...previous.loop, phase: 'working', reason: null } }));
  assert.equal((await store.get('task-2'))!.status, 'failed');
});

test('the state port carries lastCheck into verification evidence', async () => {
  const store = new InMemoryCodingTaskRunStore();
  const port = makePort(store, 'task-3');
  await port.mutate((previous) => ({ ...previous, lastCheck: redCheck }));
  const record = (await store.get('task-3'))!;
  assert.equal(record.verificationEvidence.length, 1);
  assert.equal(record.verificationEvidence[0].status, 'failed');
  assert.equal(record.verificationEvidence[0].parser, 'goal-graph');
});

// ---------------------------------------------------------------------------
// update_plan
// ---------------------------------------------------------------------------

test('update_plan applies a legal graph and rejects a stale revision', async () => {
  const store = new InMemoryCodingTaskRunStore();
  const port = makePort(store, 'task-plan');
  const tools = makeTools(port);
  const tool = findTool(tools, 'update_plan');

  const first = await callTool(tool, {
    revision: 0,
    goal: 'test goal',
    nodes: [{ id: 'a', title: 'Node a', status: 'pending' }],
  });
  assert.equal(first.output.ok, true);
  assert.equal(first.output.revision, 1);
  assert.deepEqual(first.output.readyIds, ['a']);

  const stale = await callTool(tool, {
    revision: 0,
    goal: 'test goal',
    nodes: [{ id: 'a', title: 'Node a', status: 'running' }],
  });
  assert.equal(stale.output.ok, false);
  assert.match(stale.output.errors.join(' '), /stale revision/);
});

// ---------------------------------------------------------------------------
// run_checks
// ---------------------------------------------------------------------------

test('run_checks records the honest no-checks outcome when nothing is configured', async () => {
  const store = new InMemoryCodingTaskRunStore();
  const port = makePort(store, 'task-nochecks');
  const { harness } = makeFakeSandbox({});
  const tools = makeTools(port, 'task', harness.sandbox);

  const result = await callTool(findTool(tools, 'run_checks'), {}, harness);
  assert.equal(result.output.passed, false);
  assert.equal(result.output.configured, false);

  const state = await port.read();
  assert.equal(state.lastCheck?.signature, GOAL_NO_CHECKS_SIGNATURE);
  assert.equal(state.lastCheck?.passed, false);
});

test('run_checks runs agent-checks.json checks and records the outcome', async () => {
  const store = new InMemoryCodingTaskRunStore();
  const port = makePort(store, 'task-checks');
  const { harness } = makeFakeSandbox({
    files: {
      'agent-checks.json': JSON.stringify({
        checks: [
          { name: 'unit', command: 'npm run test:unit' },
          { name: 'typecheck', command: 'npm run typecheck' },
        ],
      }),
    },
    execHandler: (command) =>
      command === 'npm run typecheck'
        ? { exitCode: 1, stdout: '', stderr: 'type error' }
        : { exitCode: 0, stdout: '12 passed' },
  });
  const tools = makeTools(port, 'task', harness.sandbox);

  const result = await callTool(findTool(tools, 'run_checks'), {}, harness);
  assert.equal(result.output.passed, false);
  assert.equal(result.output.configured, true);
  assert.equal(result.output.checks.length, 2);

  const state = await port.read();
  assert.equal(state.lastCheck?.passed, false);
  assert.notEqual(state.lastCheck?.signature, '');
});

test('run_checks auto-discovers a package.json test script and caches it', async () => {
  const store = new InMemoryCodingTaskRunStore();
  const port = makePort(store, 'task-discovery');
  const execLog: string[] = [];
  const { harness } = makeFakeSandbox({
    files: { 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) },
    execHandler: () => ({ exitCode: 0, stdout: 'ok' }),
    execLog,
  });
  const tools = makeTools(port, 'task', harness.sandbox);

  const first = await callTool(findTool(tools, 'run_checks'), {}, harness);
  assert.equal(first.output.passed, true);
  assert.equal(first.output.discovered.command, 'npm test');
  assert.deepEqual(execLog, ['npm test']);

  const state = await port.read();
  assert.equal(state.discoveredCheck?.command, 'npm test');
  assert.notEqual(state.discoveredCheck?.manifestHash, '');

  // Second run reuses the cache: same command, no re-discovery.
  const second = await callTool(findTool(tools, 'run_checks'), {}, harness);
  assert.equal(second.output.passed, true);
  assert.equal(second.output.discovered.command, 'npm test');
  assert.deepEqual(execLog, ['npm test', 'npm test']);
});

// ---------------------------------------------------------------------------
// mark_task_complete
// ---------------------------------------------------------------------------

test('mark_task_complete refuses without a verified graph and green checks', async () => {
  const store = new InMemoryCodingTaskRunStore();
  const port = makePort(store, 'task-gate');
  const tools = makeTools(port);

  // No graph at all.
  const noGraph = await callTool(findTool(tools, 'mark_task_complete'), { evidence: 'did the thing' });
  assert.equal(noGraph.output.accepted, false);
  assert.match(noGraph.output.reason, /no task graph/);

  // Graph present, nothing verified.
  await seedState(port, (previous) => ({
    ...previous,
    graph: {
      revision: 1,
      goal: 'test goal',
      nodes: [{ id: 'a', title: 'Node a', status: 'pending', dependsOn: [], attempts: 0, evidence: null, reopenReason: null }],
    },
    lastCheck: greenCheck,
  }));
  const unverified = await callTool(findTool(tools, 'mark_task_complete'), { evidence: 'did the thing' });
  assert.equal(unverified.output.accepted, false);
  assert.match(unverified.output.reason, /a \(pending\)/);

  // Verified but checks failing.
  await seedState(port, (previous) => ({
    ...previous,
    graph: verifiedGraph(),
    lastCheck: redCheck,
  }));
  const failing = await callTool(findTool(tools, 'mark_task_complete'), { evidence: 'did the thing' });
  assert.equal(failing.output.accepted, false);
  assert.match(failing.output.reason, /did not pass/);
});

test('mark_task_complete accepts a task-profile job and records evidence', async () => {
  const store = new InMemoryCodingTaskRunStore();
  const port = makePort(store, 'task-done');
  const tools = makeTools(port);
  await seedState(port, (previous) => ({ ...previous, graph: verifiedGraph(), lastCheck: greenCheck }));

  const result = await callTool(findTool(tools, 'mark_task_complete'), { evidence: 'Fixed the parser; tests green.' });
  assert.equal(result.output.accepted, true);

  const state = await port.read();
  assert.equal(state.loop.phase, 'done');
  assert.equal(state.loop.evidence, 'Fixed the parser; tests green.');
  assert.equal((await store.get('task-done'))!.status, 'completed');
});

test('mark_task_complete refuses a repo job on the default branch with dirty files', async () => {
  const store = new InMemoryCodingTaskRunStore();
  const port = makePort(store, 'task-git', 'repo');
  await seedState(port, (previous) => ({ ...previous, graph: verifiedGraph(), lastCheck: greenCheck }));
  const { harness } = makeFakeSandbox({
    execHandler: gitExecHandler({
      isRepo: true,
      branch: 'main',
      dirty: ['src/a.ts'],
      defaultBranch: 'main',
      agentBranches: [],
      ahead: {},
    }),
  });
  const tools = makeTools(port, 'repo', harness.sandbox);

  const result = await callTool(findTool(tools, 'mark_task_complete'), { evidence: 'did the thing' }, harness);
  assert.equal(result.output.accepted, false);
  assert.match(result.output.reason, /default branch/);
});

test('mark_task_complete accepts a repo job settled on an agent branch with commits', async () => {
  const store = new InMemoryCodingTaskRunStore();
  const port = makePort(store, 'task-git-ok', 'repo');
  await seedState(port, (previous) => ({ ...previous, graph: verifiedGraph(), lastCheck: greenCheck }));
  const { harness } = makeFakeSandbox({
    execHandler: gitExecHandler({
      isRepo: true,
      branch: 'agent/fix',
      dirty: ['dist/app.js'],
      defaultBranch: 'main',
      agentBranches: ['agent/fix'],
      ahead: { 'agent/fix': 3 },
    }),
  });
  const tools = makeTools(port, 'repo', harness.sandbox);

  const result = await callTool(findTool(tools, 'mark_task_complete'), { evidence: 'did the thing' }, harness);
  assert.equal(result.output.accepted, true);
  assert.match(result.output.message, /tracked file\(s\) are dirty/);

  const state = await port.read();
  assert.equal(state.loop.phase, 'done');
});

test('mark_task_complete refuses a repo job with no agent-branch commits', async () => {
  const store = new InMemoryCodingTaskRunStore();
  const port = makePort(store, 'task-git-nocommits', 'repo');
  await seedState(port, (previous) => ({ ...previous, graph: verifiedGraph(), lastCheck: greenCheck }));
  const { harness } = makeFakeSandbox({
    execHandler: gitExecHandler({
      isRepo: true,
      branch: 'main',
      dirty: [],
      defaultBranch: 'main',
      agentBranches: ['agent/empty'],
      ahead: { 'agent/empty': 0 },
    }),
  });
  const tools = makeTools(port, 'repo', harness.sandbox);

  const result = await callTool(findTool(tools, 'mark_task_complete'), { evidence: 'did the thing' }, harness);
  assert.equal(result.output.accepted, false);
  assert.match(result.output.reason, /no commits on an agent/);
});

// ---------------------------------------------------------------------------
// report_blocked + git_snapshot + conventions brief
// ---------------------------------------------------------------------------

test('report_blocked records a precise blocker and refuses to re-settle', async () => {
  const store = new InMemoryCodingTaskRunStore();
  const port = makePort(store, 'task-blocked');
  const tools = makeTools(port);

  const first = await callTool(findTool(tools, 'report_blocked'), { reason: 'Missing deploy credentials.' });
  assert.equal(first.output.recorded, true);
  const state = await port.read();
  assert.equal(state.loop.phase, 'stuck');
  assert.equal(state.loop.reason, 'Missing deploy credentials.');

  const second = await callTool(findTool(tools, 'report_blocked'), { reason: 'Still blocked.' });
  assert.equal(second.output.recorded, false);
});

test('git_snapshot is a read-only view of the workspace git state', async () => {
  const store = new InMemoryCodingTaskRunStore();
  const port = makePort(store, 'task-snap');
  const execLog: string[] = [];
  const { harness } = makeFakeSandbox({
    execHandler: gitExecHandler({
      isRepo: true,
      branch: 'agent/work',
      dirty: ['src/a.ts', '?? new.ts'],
      defaultBranch: 'main',
      agentBranches: ['agent/work'],
      ahead: { 'agent/work': 2 },
      commits: ['abc123 first', 'def456 second'],
    }),
    execLog,
  });
  const tools = makeTools(port, 'task', harness.sandbox);

  const result = await callTool(findTool(tools, 'git_snapshot'), {}, harness);
  assert.equal(result.output.isRepo, true);
  assert.equal(result.output.branch, 'agent/work');
  assert.deepEqual(result.output.dirtyFiles, ['src/a.ts', '?? new.ts']);
  assert.deepEqual(result.output.recentCommits, ['abc123 first', 'def456 second']);
  assert.deepEqual(result.output.agentBranches, ['agent/work']);
  // Read-only: no mutating git command was issued.
  assert.ok(!execLog.some((command) => /commit|push|checkout|merge/.test(command)));
});

test('git_snapshot scopes only its read commands to a resolved nested checkout', async () => {
  const port = makePort(new InMemoryCodingTaskRunStore(), 'snapshot-cwd');
  const sandbox = makeFakeSandbox({}).sandbox;
  const paths: Array<string | undefined> = [];
  const tools = createGoalGraphTools({
    port, profile: 'task', workspaceDigest: async () => 'unchanged',
    getSandbox: async () => ({ ...sandbox, async exec(_command: string, options?: { cwd?: string; signal?: AbortSignal; timeoutSeconds?: number }) {
      paths.push(options?.cwd);
      return { exitCode: 0, stdout: '', stderr: '' };
    } }),
    resolveGitReadCwd: async path => {
      if (path !== 'repos/demo') throw Error('Unknown checkout');
      return path;
    },
  });
  const tool = findTool(tools, 'git_snapshot');
  for (const input of [{ repoRelativePath: 'repos/demo' }, { cwd: 'repos/demo' }]) {
    const result = await callTool(tool, input);
    assert.equal(result.output.repoRelativePath, 'repos/demo');
    assert.equal(result.output.isRepo, true);
  }
  assert.deepEqual(paths, Array(10).fill('repos/demo'));
  await assert.rejects(callTool(tool, { repoRelativePath: 'repos/demo', cwd: 'repos/other' }), /Conflicting/);
  await assert.rejects(callTool(tool, { cwd: 'outside' }), /Unknown checkout/);
  assert.equal(paths.length, 10);
});

test('assemble_conventions_brief records the brief and is idempotent', async () => {
  const store = new InMemoryCodingTaskRunStore();
  const port = makePort(store, 'task-brief');
  const { harness } = makeFakeSandbox({
    files: {
      'README.md': '# Project\nRun pnpm test.',
      'tsconfig.json': '{"strict": true}',
    },
    execHandler: gitExecHandler({
      isRepo: true,
      branch: 'agent/work',
      dirty: [],
      defaultBranch: 'main',
      agentBranches: [],
      ahead: {},
      commits: ['abc123 feat: add thing'],
    }),
  });
  const tools = makeTools(port, 'task', harness.sandbox);

  const first = await callTool(findTool(tools, 'assemble_conventions_brief'), {}, harness);
  assert.equal(first.output.assembled, true);
  assert.equal(first.output.alreadyRecorded, false);
  assert.match(first.output.brief, /README\.md/);
  assert.match(first.output.brief, /Recent commit messages/);

  const state = await port.read();
  assert.equal(state.conventionsBrief?.assembled, true);

  const second = await callTool(findTool(tools, 'assemble_conventions_brief'), {}, harness);
  assert.equal(second.output.alreadyRecorded, true);
  assert.equal(second.output.brief, first.output.brief);
});

// ---------------------------------------------------------------------------
// Enforcement seam
// ---------------------------------------------------------------------------

function makeSeamSink() {
  const appends: Array<{ type: string; body: string; tagName?: string }> = [];
  return {
    appends,
    sink: {
      append(message: { kind: 'signal'; type: string; body: string; tagName?: string }) {
        appends.push({ type: message.type, body: message.body, tagName: message.tagName });
      },
    },
  };
}

test('the seam signals plan-first on an empty graph and persists the iteration', async () => {
  const store = new InMemoryCodingTaskRunStore();
  const port = makePort(store, 'seam-1');
  const { sink, appends } = makeSeamSink();

  const result = await runGoalGraphSeam(sink, { port, profile: 'task' });
  assert.equal(result.appendedType, 'goal-loop-plan-first');
  assert.equal(result.settled, false);
  assert.equal(appends.length, 1);
  assert.equal(appends[0].tagName, 'goal-loop');

  const state = await port.read();
  assert.equal(state.loop.iteration, 1);
});

test('the seam names the next ready node', async () => {
  const store = new InMemoryCodingTaskRunStore();
  const port = makePort(store, 'seam-2');
  const { sink, appends } = makeSeamSink();
  await seedState(port, (previous) => ({
    ...previous,
    graph: {
      revision: 1,
      goal: 'test goal',
      nodes: [{ id: 'a', title: 'Node a', status: 'pending', dependsOn: [], attempts: 0, evidence: null, reopenReason: null }],
    },
    lastCheck: greenCheck,
  }));

  const result = await runGoalGraphSeam(sink, { port, profile: 'task' });
  assert.equal(result.appendedType, 'goal-loop-next-node');
  assert.match(appends[0].body, /Next ready node: a/);
});

test('the seam signals declare when everything is verified and checks are green', async () => {
  const store = new InMemoryCodingTaskRunStore();
  const port = makePort(store, 'seam-3');
  const { sink, appends } = makeSeamSink();
  await seedState(port, (previous) => ({ ...previous, graph: verifiedGraph(), lastCheck: greenCheck }));

  const result = await runGoalGraphSeam(sink, { port, profile: 'task' });
  assert.equal(result.appendedType, 'goal-loop-declare');
  assert.match(appends[0].body, /mark_task_complete/);
});

test('the seam settles without a signal when the loop is done or stuck', async () => {
  for (const phase of ['done', 'stuck'] as const) {
    const store = new InMemoryCodingTaskRunStore();
    const port = makePort(store, `seam-settle-${phase}`);
    const { sink, appends } = makeSeamSink();
    await seedState(port, (previous) => ({ ...previous, graph: verifiedGraph(), lastCheck: greenCheck, loop: { ...previous.loop, phase } }));

    const result = await runGoalGraphSeam(sink, { port, profile: 'task' });
    assert.equal(result.settled, true);
    assert.equal(result.appendedType, null);
    assert.equal(appends.length, 0);
  }
});

test('the seam escalates on budget exhaustion', async () => {
  const store = new InMemoryCodingTaskRunStore();
  const port = makePort(store, 'seam-budget');
  const { sink, appends } = makeSeamSink();
  await seedState(port, (previous) => ({
    ...previous,
    graph: {
      revision: 1,
      goal: 'test goal',
      nodes: [{ id: 'a', title: 'Node a', status: 'running', dependsOn: [], attempts: 0, evidence: null, reopenReason: null }],
    },
    loop: { ...previous.loop, iteration: GOAL_LOOP_BUDGET_PROFILES.task.maxIterations },
  }));

  const result = await runGoalGraphSeam(sink, { port, profile: 'task' });
  assert.equal(result.appendedType, 'goal-loop-budget-exhausted');
  assert.equal(result.settled, true);
  const state = await port.read();
  assert.equal(state.loop.phase, 'stuck');
});

test('the seam escalates on repeated identical check results', async () => {
  const store = new InMemoryCodingTaskRunStore();
  const port = makePort(store, 'seam-noprogress');
  const { sink } = makeSeamSink();
  const repeated: GoalCheckRun = {
    signature: 'sig-same',
    passed: false,
    ranAt: '2026-12-11T00:00:00.000Z',
    results: [{ name: 'test', exitCode: 1, output: 'same failure' }],
  };
  await seedState(port, (previous) => ({
    ...previous,
    graph: {
      revision: 1,
      goal: 'test goal',
      nodes: [{ id: 'a', title: 'Node a', status: 'running', dependsOn: [], attempts: 0, evidence: null, reopenReason: null }],
    },
    lastCheck: repeated,
    loop: { ...previous.loop, noProgressStreak: 2, lastSignature: 'sig-same' },
  }));

  const result = await runGoalGraphSeam(sink, { port, profile: 'task' });
  assert.equal(result.appendedType, 'goal-loop-no-progress');
  assert.equal(result.settled, true);
});

test('the seam fails a node over its attempt cap and escalates', async () => {
  const store = new InMemoryCodingTaskRunStore();
  const port = makePort(store, 'seam-attemptcap');
  const { sink } = makeSeamSink();
  await seedState(port, (previous) => ({
    ...previous,
    graph: {
      revision: 1,
      goal: 'test goal',
      nodes: [
        {
          id: 'a',
          title: 'Node a',
          status: 'running',
          dependsOn: [],
          attempts: GOAL_LOOP_BUDGET_PROFILES.task.nodeAttemptCap,
          evidence: null,
          reopenReason: null,
        },
      ],
    },
  }));

  const result = await runGoalGraphSeam(sink, { port, profile: 'task' });
  assert.equal(result.appendedType, 'goal-loop-node-attempt-cap');
  const state = await port.read();
  assert.equal(state.graph.nodes[0].status, 'failed');
  assert.equal(state.loop.phase, 'stuck');
});

test('the seam routes repo jobs to the conventions brief before work', async () => {
  const store = new InMemoryCodingTaskRunStore();
  const port = makePort(store, 'seam-brief', 'repo');
  const { sink, appends } = makeSeamSink();
  await seedState(port, (previous) => ({
    ...previous,
    graph: {
      revision: 1,
      goal: 'test goal',
      nodes: [{ id: 'a', title: 'Node a', status: 'pending', dependsOn: [], attempts: 0, evidence: null, reopenReason: null }],
    },
  }));

  const result = await runGoalGraphSeam(sink, { port, profile: 'repo' });
  assert.equal(result.appendedType, 'goal-loop-conventions-brief');
  assert.match(appends[0].body, /assemble_conventions_brief/);
});

test('the seam routes to an honest blocked report when no checks exist', async () => {
  const store = new InMemoryCodingTaskRunStore();
  const port = makePort(store, 'seam-nochecks');
  const { sink, appends } = makeSeamSink();
  await seedState(port, (previous) => ({
    ...previous,
    graph: {
      revision: 1,
      goal: 'test goal',
      nodes: [{ id: 'a', title: 'Node a', status: 'pending', dependsOn: [], attempts: 0, evidence: null, reopenReason: null }],
    },
    lastCheck: {
      signature: GOAL_NO_CHECKS_SIGNATURE,
      passed: false,
      ranAt: '2026-12-11T00:00:00.000Z',
      results: [],
    },
  }));

  const result = await runGoalGraphSeam(sink, { port, profile: 'task' });
  assert.equal(result.appendedType, 'goal-loop-no-checks');
  assert.match(appends[0].body, /report_blocked/);
});
test('checks use the worker sandbox and reject a pass after an untracked edit', async () => {
  const { workspaceDigest } = await import('../engine/workers/coding-worker/goal-graph/workspace-digest.js');
  const root = mkdtempSync(join(tmpdir(), 'receipt-'));
  try {
    const port = makePort(new InMemoryCodingTaskRunStore(), 'current');
    await seedState(port, state => ({ ...state, graph: verifiedGraph() }));
    const execLog: string[] = [];
    const { sandbox } = makeFakeSandbox({ files: {
      'agent-checks.json': JSON.stringify({ checks: [{ name: 'verify', command: 'node verify.js' }] }),
    }, execLog });
    const tools = makeTools(port, 'task', sandbox, () => workspaceDigest(root));
    const check = await callTool(findTool(tools, 'run_checks'), {}, { sandbox: null });
    assert.equal(check.output.passed, true);
    assert.deepEqual(execLog, ['node verify.js']);
    writeFileSync(join(root, 'new.js'), 'changed');
    const result = await callTool(findTool(tools, 'mark_task_complete'), { evidence: 'Ran the project checks' });
    assert.equal(result.output.accepted, false);
    assert.match(result.output.reason, /Workspace changed/);
    assert.equal((await port.read()).lastCheck, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('same task on independent deliveries never shares a receipt', () => {
  assert.notEqual(deriveGoalGraphTaskId('test', '/project', 'run-a'), deriveGoalGraphTaskId('test', '/project', 'run-b'));
});
