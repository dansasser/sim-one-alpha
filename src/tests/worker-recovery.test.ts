import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { defineTool } from '@flue/runtime';
import { runToolDirect, runToolForText } from '../engine/tools/direct-tool-runner.js';
import { fingerprint } from '../engine/session/turns.js';
import { createCodingWorkerComposition, prepareCodingWorkspace } from '../engine/workers/coding-worker/coding-worker.js';
import { createFileCodingApprovalService, createInMemoryCodingApprovalService } from '../engine/workers/coding-worker/approvals/approval-service.js';
import { resolveGoalGraphRunContext } from '../engine/workers/coding-worker/goal-graph/goal-graph-context.js';
import { InMemoryCodingRepoRegistry } from '../engine/workers/coding-worker/repo/repo-registry.js';
import { InMemoryCodingTaskRunStore, JsonFileCodingTaskRunStore, type CodingTaskRunStore } from '../engine/workers/coding-worker/session/task-run-store.js';
import { bindCodingRun, DelegatedCodingRun, interceptCodingTask, type CodingDisposition } from '../engine/workers/coding-worker/session/delegated-execution.js';
import { cloneApprovalInput, executeApprovedClone } from '../engine/workers/coding-worker/tools/approved-clone.js';
import { reconcileCloneCheckpoint } from '../engine/workers/coding-worker/session/approval-checkpoint.js';
import { createCodingRepoWorkflowTools } from '../engine/workers/coding-worker/tools/coding-repo-workflow-tools.js';
import type { CodingSandboxRuntime } from '../engine/workers/coding-worker/tools/sandbox-runtime.js';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'sim-one-coding-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, '.gorombo');
  const workspaceRoot = join(root, 'project');
  const env = { GOROMBO_RUNTIME_ROOT: root, GOROMBO_WORKSPACE_ROOT: workspaceRoot };
  prepareCodingWorkspace(workspaceRoot, env);
  return { root, workspaceRoot, env };
}

function delegated(workspaceRoot = '.', store: CodingTaskRunStore = new InMemoryCodingTaskRunStore()) {
  const context = resolveGoalGraphRunContext({ goalText: 'inspect', workspaceRoot, store });
  const outcomes: CodingDisposition[] = [];
  const run = new DelegatedCodingRun(() => context, outcome => outcomes.push(outcome));
  return { context, outcomes, run, record: () => store.get(context.taskId) };
}

test('a fresh selected workspace exists before listing, with no fallback to another root', async t => {
  const { root, workspaceRoot, env } = fixture(t);
  writeFileSync(join(workspaceRoot, 'checked.txt'), 'fixture');
  const worker = createCodingWorkerComposition({ workspaceRoot, env });
  const list = worker.tools.find(tool => tool.name === 'coding_repo_list_files')!;
  assert.deepEqual(JSON.parse(await runToolForText(list, {})).files, ['checked.txt']);
  assert.equal(statSync(workspaceRoot).isDirectory(), true);
  assert.throws(() => prepareCodingWorkspace(join(root, '..', 'outside'), env), /must stay inside/);
  assert.throws(() => prepareCodingWorkspace(join(root, 'db'), env), /private runtime/);
});

test('one truthful empty inspection is allowed but repeated empty discovery and failed listings stop without run_checks', async () => {
  const empty = defineTool({ name: 'coding_repo_discover', description: 'inspect', run: () => JSON.stringify({ discovered: [] }) });
  const read = delegated();
  await runToolDirect(read.run.wrap(empty), {});
  assert.equal(await read.run.finish(), undefined);
  assert.equal((await read.record())?.events.at(-1)?.status, 'inspected');
  for (const tool of [empty, defineTool({ name: 'coding_repo_list_files', description: 'list', run() {
    throw Object.assign(new Error('ENOENT /sensitive/path'), { code: 'ENOENT' });
  } })]) {
    const { run, outcomes, record } = delegated();
    const wrapped = run.wrap(tool);
    const batch = await Promise.all(Array.from({ length: 85 }, () => runToolDirect(wrapped, {})));
    assert.ok(batch.slice(3).every(item => typeof item === 'object' && item.terminate));
    const saved = await record();
    assert.equal(saved?.status, 'blocked');
    assert.equal(saved?.events.length, 5);
    assert.equal(saved?.goalGraph?.loop.phase, 'stuck');
    assert.ok(saved?.goalGraph?.loop.iteration);
    assert.equal(outcomes.length, 1);
    assert.match(outcomes[0].summary, /No repositories|ENOENT/);
    assert.doesNotMatch(JSON.stringify(saved), /sensitive/);
  }
});

test('successful pwd and GitHub inspection keep their evidence, while an unsuccessful Git read cannot pass', async t => {
  const { workspaceRoot } = fixture(t);
  const sandbox = {
    workspaceRoot,
    exec: async () => ({ exitCode: 0, stdout: workspaceRoot, stderr: '' }),
    repoPath: workspaceRoot,
  } as unknown as CodingSandboxRuntime;
  const { createCodingRepoTools } = await import('../engine/workers/coding-worker/tools/coding-repo-tools.js');
  const shell = createCodingRepoTools({ sandbox }).find(tool => tool.name === 'coding_shell_run')!;
  const { run, record } = delegated(workspaceRoot);
  assert.equal(JSON.parse(await runToolForText(run.wrap(shell), { command: 'pwd' })).stdout, workspaceRoot);
  const read = defineTool({ name: 'coding_github_read_context', description: 'read PR',
    run: () => JSON.stringify({ actions: [{ payload: { available: true, pullRequest: { number: 102 } } }] }) });
  assert.match(await runToolForText(run.wrap(read), {}), /102/);
  assert.equal(await run.finish(), undefined);
  assert.equal((await record())?.events.at(-1)?.status, 'inspected');
  const git = delegated(workspaceRoot);
  await runToolDirect(git.run.wrap(defineTool({ name: 'coding_git_status', description: 'Git',
    run: () => JSON.stringify({ exitCode: 128, stdout: '', stderr: '' }) })), {});
  assert.equal((await git.run.finish())?.status, 'blocked');
});

test('a thrown or unsuccessful shell call suppresses invented worker output and persists only safe evidence', async t => {
  const { root, workspaceRoot } = fixture(t);
  for (const throws of [true, false]) {
    const state = join(root, 'worker-' + throws);
    const { run, context, outcomes } = delegated(workspaceRoot, JsonFileCodingTaskRunStore.atStateRoot(state));
    const shell = run.wrap(defineTool({ name: 'coding_shell_run', description: 'shell', run() {
      if (throws) throw Object.assign(new Error('ENOENT hidden-data'), { code: 'ENOENT' });
      return JSON.stringify({ exitCode: 1, stdout: '', stderr: 'ENOENT hidden-data' });
    } }));
    const response = await interceptCodingTask({ type: 'tool', toolName: 'task', toolCallId: 'parent' }, {}, async () => {
      bindCodingRun(run);
      return interceptCodingTask({ type: 'task', taskId: 'child' }, { conversationId: 'child' }, async () => {
        const result = await runToolDirect(shell, {});
        assert.ok(typeof result === 'object' && result.terminate);
        return { text: 'pwd returned /tmp' };
      });
    });
    assert.match(response.text, /ENOENT/);
    assert.doesNotMatch(response.text, /hidden-data|\/tmp/);
    assert.equal(outcomes[0].status, 'failed');
    const saved = await JsonFileCodingTaskRunStore.atStateRoot(state).get(context.taskId);
    assert.equal(saved?.status, 'failed');
    assert.match(saved?.goalGraph?.loop.reason ?? '', /ENOENT/);
    assert.doesNotMatch(JSON.stringify(saved), /hidden-data/);
  }
});

test('streamed provider reads count as one model turn, and valid tools reset the attempt budget', async () => {
  const { run, outcomes, record } = delegated();
  const inspect = run.wrap(defineTool({ name: 'coding_repo_list_files', description: 'inspect',
    run: () => JSON.stringify({ files: ['fixture.js'] }) }));
  await interceptCodingTask({ type: 'tool', toolName: 'task', toolCallId: 'parent' }, {}, async () => {
    bindCodingRun(run);
    return interceptCodingTask({ type: 'task', taskId: 'child' }, { conversationId: 'child' }, async () => {
      for (let i = 0; i < 6; i++) {
        for (let part = 0; part < 80; part++) {
          await interceptCodingTask({ type: 'model', turnId: String(i) }, {}, async () => undefined);
        }
        if (i === 2) await runToolDirect(inspect, {});
      }
    });
  });
  assert.equal((await record())?.status, 'completed');
  assert.deepEqual(outcomes, []);
});

test('validation-only turns and cancellation between tools leave a terminal record', async () => {
  for (const cancel of [false, true]) {
    const { run, outcomes, record } = delegated();
    await assert.rejects(() => interceptCodingTask({ type: 'tool', toolName: 'task', toolCallId: 'parent' }, {}, async () => {
      bindCodingRun(run);
      await interceptCodingTask({ type: 'task', taskId: 'child' }, { conversationId: 'child' }, async () => {
        if (cancel) throw new DOMException('prompt and secrets', 'AbortError');
        for (let i = 0; i < 38; i++) {
          await interceptCodingTask({ type: 'model', turnId: String(i) }, {}, async () => undefined);
        }
      });
    }));
    assert.equal((await record())?.status, cancel ? 'failed' : 'blocked');
    assert.equal(outcomes.length, 1);
    assert.doesNotMatch(JSON.stringify(outcomes), /secrets/);
  }
});

const remoteUrl = 'https://github.com/example/project.git';
const cloneData = { taskId: 'task', remoteUrl, slug: 'project', branch: 'test-branch' };
const operator = { approved: true, decidedBy: 'tester', principal: { id: 'tester', roles: ['operator'] } };

test('a durable owner decision settles the matching worker exactly once without certifying a goal', async t => {
  for (const status of ['cloned', 'failed', 'denied'] as const) {
    const { workspaceRoot, root, env } = fixture(t);
    const scope = '10203040-5020-4410-8212-abcdef012345';
    const store = JsonFileCodingTaskRunStore.atStateRoot(join(root, 'coding-worker', 'deliveries', scope));
    const worker = createCodingWorkerComposition({ workspaceRoot, env,
      approvalEvent: () => 'original', approvalDelivery: () => scope });
    const { run, record } = delegated(workspaceRoot, store);
    await runToolDirect(run.wrap(worker.tools.find(tool => tool.name === 'coding_repo_clone')!), cloneData);
    const [approval] = await createFileCodingApprovalService(join(root, 'approvals')).listRecords();
    assert.equal(approval.request.metadata?.simOneDelivery, scope);
    const saved = status === 'denied' ? { ...approval, status } : {
      ...approval, status: 'approved' as const,
      execution: { eventId: 'continued', status, updatedAt: new Date().toISOString(), summary: 'Git result' },
    };
    await reconcileCloneCheckpoint({ ...saved, request: { ...approval.request, id: 'other' } }, env);
    assert.equal((await record())?.status, 'awaiting_approval');
    await reconcileCloneCheckpoint(saved, env);
    await reconcileCloneCheckpoint(saved, env);
    const checkpoint = await record();
    assert.equal(checkpoint?.status, status === 'denied' ? 'blocked' : status);
    assert.equal(checkpoint?.events.filter(e => e.type === 'coding.approval.completed').length, 1);
    assert.notEqual(checkpoint?.goalGraph?.loop.phase, 'done');
  }
});

test('explicit clone request and automatic clone produce one exact, event-bound decision across parallel stores', async t => {
  const { root, workspaceRoot, env } = fixture(t);
  let event = 'first-event';
  const worker = createCodingWorkerComposition({ workspaceRoot, env, approvalEvent: () => event });
  const clone = worker.tools.find(tool => tool.name === 'coding_repo_clone')!;
  const ask = worker.tools.find(tool => tool.name === 'coding_github_request_approval')!;
  const service = createFileCodingApprovalService(join(root, 'approvals'));
  const explicit = { ...cloneData, actionType: 'repo.clone', target: 'repos/project', summary: 'Different prose', reason: 'custom', risk: 'custom' };
  await assert.rejects(() => runToolDirect(ask, { ...explicit, remoteUrl: undefined }), /remoteUrl/);
  assert.equal((await service.listRecords()).length, 0);
  await Promise.all([runToolDirect(ask, explicit), runToolDirect(clone, cloneData), runToolDirect(clone, { ...cloneData, owner: 'example' })]);
  const approvals = await service.listRecords();
  assert.equal(approvals.length, 1);
  const original = approvals[0].request;
  assert.equal(original.metadata?.simOneEvent, event);
  assert.equal(original.metadata?.remoteUrl, remoteUrl);
  assert.equal(original.target, 'repos/project');
  await service.recordDecision({ ...operator, requestId: original.id });
  for (const change of [{ remoteUrl: 'https://github.com/example/other.git' }, { slug: 'other' }, { branch: 'main' }, { taskId: 'another' }]) {
    const retry = JSON.parse(await runToolForText(clone, { ...cloneData, ...change }));
    assert.equal(retry.evaluation.allowed, false);
    assert.notEqual(retry.request.id, original.id);
  }
  event = 'second-event';
  assert.equal(JSON.parse(await runToolForText(clone, cloneData)).evaluation.allowed, false);
});

test('a pending clone terminates the Flue delegate in its first batch and survives reattachment', async t => {
  const { workspaceRoot } = fixture(t);
  const service = createInMemoryCodingApprovalService();
  const clone = createCodingRepoWorkflowTools({ workspaceRoot, approvalService: service }).find(tool => tool.name === 'coding_repo_clone')!;
  const { run, record, outcomes, context } = delegated(workspaceRoot);
  const results = await Promise.all(Array.from({ length: 38 }, () => runToolDirect(run.wrap(clone), cloneData)));
  assert.ok(results.every(result => typeof result === 'object' && result.terminate));
  assert.equal((await service.listRecords()).length, 1);
  assert.equal((await service.listRecords())[0].request.taskId, context.taskId);
  assert.equal((await record())?.status, 'awaiting_approval');
  assert.equal(outcomes.length, 1);
  const restart = new DelegatedCodingRun(() => context);
  const resumed = await runToolDirect(restart.wrap(clone), { ...cloneData, slug: 'changed' });
  assert.ok(typeof resumed === 'object' && resumed.terminate);
  assert.equal((await service.listRecords()).length, 1);
  await assert.rejects(() => restart.beforeModel(), /awaiting approval/);
});

test('continuation uses the exact approved checkout once and verifies the remote PR head', async t => {
  const { workspaceRoot, root } = fixture(t);
  const approvalService = createFileCodingApprovalService(join(root, 'approvals'));
  const input = cloneApprovalInput(workspaceRoot, { ...cloneData, pullRequestNumber: 102 });
  const request = await approvalService.createRequest({ ...input, metadata: { ...input.metadata, simOneEvent: 'source' } });
  const binding = { requestId: request.id, eventId: 'next', sourceEvent: 'source', revision: fingerprint(JSON.stringify(request)) };
  const hash = 'a'.repeat(40);
  let clones = 0;
  const sandbox = {
    workspaceRoot,
    resolveWorkspacePath: (path: string) => join(workspaceRoot, path),
    existsWorkspace: async (path: string) => path.endsWith('/.git') && clones > 0,
    mkdirWorkspace: async (path: string) => mkdirSync(join(workspaceRoot, path), { recursive: true }),
    execFile: async (_file: string, args: string[]) => {
      if (args[0] === 'clone') {
        assert.deepEqual(args, ['clone', '--branch', 'test-branch', '--', remoteUrl, join(workspaceRoot, 'repos/project')]);
        clones++;
      }
      const stdout = args.includes('remote') ? remoteUrl : args.includes('symbolic-ref') ? 'test-branch'
        : args.includes('rev-parse') ? hash : args.includes('ls-remote') ? hash + '\trefs/pull/102/head' : '';
      return { exitCode: 0, stdout, stderr: '' };
    },
  } as unknown as CodingSandboxRuntime;
  const options = { approvalService, sandbox, repoRegistry: new InMemoryCodingRepoRegistry() };
  assert.equal((await executeApprovedClone(request, options, binding)).status, 'failed');
  await approvalService.recordDecision({ ...operator, requestId: request.id });
  for (const change of [{ sourceEvent: 'other' }, { requestId: 'bad' }, { revision: 'other' }, { eventId: 'source' }]) {
    assert.equal((await executeApprovedClone(request, options, { ...binding, ...change })).status, 'failed');
  }
  assert.equal(clones, 0);
  const [a, b] = await Promise.all([executeApprovedClone(request, options, binding), executeApprovedClone(request, options, binding)]);
  const success = [a, b].find(item => item.status === 'cloned' && item.summary.includes('PR #102'));
  assert.ok(success);
  assert.match(success.summary, /repos\/project.*example\/project.*test-branch.*HEAD a{40}.*clean.*matches PR #102/);
  assert.equal((await executeApprovedClone(request, options, binding)).summary, success.summary);
  assert.equal((await executeApprovedClone(request, options, { ...binding, eventId: 'other' })).status, 'failed');
  assert.equal((await approvalService.getRecord(request.id))?.execution?.status, 'cloned');
  assert.equal(clones, 1);
});
