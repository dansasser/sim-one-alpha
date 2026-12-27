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
import { createGoalGraphTools } from '../engine/workers/coding-worker/goal-graph/goal-graph-tools.js';
import { runGoalGraphSeam } from '../engine/workers/coding-worker/goal-graph/goal-graph-seam.js';
import { evaluateCompletionGate } from '../engine/workers/coding-worker/goal-graph/loop-brain.js';
import { InMemoryCodingRepoRegistry } from '../engine/workers/coding-worker/repo/repo-registry.js';
import { InMemoryCodingTaskRunStore, JsonFileCodingTaskRunStore, type CodingTaskRunStore } from '../engine/workers/coding-worker/session/task-run-store.js';
import { bindCodingRun, DelegatedCodingRun, interceptCodingTask, type CodingDisposition } from '../engine/workers/coding-worker/session/delegated-execution.js';
import { cloneApprovalInput, executeApprovedClone, prepareCloneApproval } from '../engine/workers/coding-worker/tools/approved-clone.js';
import type { GitHubClient } from '../engine/workers/coding-worker/github/github-client.js';
import { checkoutStep, reconcileCloneCheckpoint } from '../engine/workers/coding-worker/session/approval-checkpoint.js';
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
  const tools = createGoalGraphTools({ ...context, delegate: true,
    getSandbox: async () => assert.fail('unexpected workspace access'),
    workspaceDigest: async () => assert.fail('unexpected workspace digest'),
  });
  const goalTool = (name: string) => run.wrap(tools.find(tool => tool.name === name)!);
  return { context, outcomes, run, goalTool, record: () => store.get(context.taskId) };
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

test('read-only settlement clears active nodes once and repairs an earlier unfinished inspection on reattach', async t => {
  const { root, workspaceRoot } = fixture(t);
  const dir = join(root, 'inspection');
  const store = JsonFileCodingTaskRunStore.atStateRoot(dir);
  const { run, goalTool, record } = delegated(workspaceRoot, store);
  await runToolDirect(goalTool('update_plan'), { revision: 0, goal: 'Inspect', nodes: [
    { id: 'inspect', title: 'Read listing', status: 'running' },
    { id: 'edit', title: 'Unverified changes', status: 'pending', dependsOn: ['inspect'] },
  ] });
  const list = defineTool({ name: 'coding_repo_list_files', description: 'inspect', run: () => JSON.stringify({ files: [] }) });
  await runToolDirect(run.wrap(list), {});
  const earlier = (await record())!;
  await run.finish();
  await run.finish();
  for (const legacy of [false, true]) {
    const completed = (await record())!;
    assert.equal(completed.status, 'completed');
    assert.equal(completed.goalGraph?.loop.phase, 'inspected');
    assert.deepEqual(completed.plan.map(item => item.status), ['pending', 'pending']);
    assert.deepEqual(completed.goalGraph!.graph.nodes.map(item => item.status), ['pending', 'pending']);
    assert.equal(evaluateCompletionGate({
      graph: completed.goalGraph!.graph, loop: completed.goalGraph!.loop, profile: 'task',
      lastCheck: { passed: true, signature: 'old', ranAt: 'old', results: [] },
    }).allowed, false);
    if (legacy) await store.upsert({ ...earlier, status: 'completed', events: completed.events });
    const reload = delegated(workspaceRoot, JsonFileCodingTaskRunStore.atStateRoot(dir));
    let calls = 0;
    const result = await runToolDirect(reload.run.wrap(defineTool({ name: 'coding_repo_list_files',
      description: 'already inspected', run: () => { calls++; return 'unexpected'; } })), {});
    assert.ok(typeof result === 'object' && result.terminate);
    assert.equal(calls, 0);
    const seam = await runGoalGraphSeam({ append: () => assert.fail('inspection restarted') }, reload.context);
    assert.equal(seam.phase, 'inspected');
    assert.equal((await record())?.events.filter(e => e.status === 'inspected').length, 1);
    assert.equal((await record())?.plan[0].status, 'pending');
  }
});

test('discovery alone cannot settle a requested checkout as inspected', async () => {
  const { run, goalTool, record } = delegated();
  await runToolDirect(goalTool('update_plan'), { revision: 0, goal: 'Checkout', nodes: [
    { ...checkoutStep, status: 'running' },
  ] });
  await runToolDirect(run.wrap(defineTool({ name: 'coding_repo_discover', description: 'inspect',
    run: () => JSON.stringify({ discovered: [] }) })), {});
  assert.equal((await run.finish())?.status, 'blocked');
  assert.equal((await record())?.goalGraph?.graph.nodes[0].status, 'blocked');
});

test('an earlier checkout needs real local HEAD and status evidence even after a skipped probe', async () => {
  for (const valid of [false, true]) {
    const { run, goalTool, record } = delegated();
    await runToolDirect(goalTool('update_plan'), { revision: 0, goal: 'Checkout', nodes: [
      { ...checkoutStep, status: 'running' },
    ] });
    const path = 'repos/sample';
    const shell = run.wrap(defineTool({ name: 'coding_shell_run', description: 'probe',
      run() { assert.fail('probe reached the shell'); } }));
    await runToolDirect(shell, { command: 'git status' });
    await runToolDirect(run.wrap(defineTool({ name: 'coding_repo_clone', description: 'prior',
      run: () => JSON.stringify({ status: 'already_present', repoRelativePath: path }) })), {});
    await runToolDirect(run.wrap(defineTool({ name: 'coding_repo_git_state', description: 'inspect',
      run: () => JSON.stringify({ repoRelativePath: path, status: { exitCode: 0 },
        git: { head: valid ? 'a'.repeat(40) : 'short', isDirty: true } }) })), {});
    const outcome = await run.finish();
    const after = await record();
    if (!valid) {
      assert.equal(outcome?.status, 'blocked');
      continue;
    }
    assert.equal(outcome, undefined);
    assert.equal(after?.status, 'completed');
    assert.equal(after?.goalGraph?.loop.phase, 'inspected');
    assert.match(after?.goalGraph?.loop.evidence ?? '', /repos\/sample.*a{40}.*dirty.*No new clone/);
    assert.equal(after?.goalGraph?.graph.nodes[0].status, 'pending');
  }
});

test('report_blocked preserves actionable PR evidence across a list call and reload without publishing worker prose', async t => {
  const { root, workspaceRoot } = fixture(t);
  const dir = join(root, 'blocked');
  const { run, goalTool, outcomes, record } = delegated(workspaceRoot, JsonFileCodingTaskRunStore.atStateRoot(dir));
  await runToolDirect(goalTool('update_plan'), { revision: 0, goal: 'Review the PR', nodes: [
    { id: 'inspect', title: 'Verify PR access and metadata', status: 'running' },
    { id: 'check', title: 'Check the changes', status: 'pending', dependsOn: ['inspect'] },
  ] });
  const inspect = (name: string, payload: object) => runToolDirect(run.wrap(defineTool({
    name, description: 'inspect', run: () => JSON.stringify({ actions: [{ payload }] }),
  })), {});
  await inspect('coding_github_read_context', { available: true, pullRequest: { number: 102, title: 'private title' } });
  await inspect('coding_github_verify_pr', { available: true, verified: true, pullRequest: { number: 102 } });
  await inspect('coding_github_list_prs', { pullRequests: [{ number: 200, title: 'private title' }] });
  const outcome = await runToolForText(goalTool('report_blocked'), {
    reason: 'Missing viewer permission, head OID and changed source at that SHA. Done! /private/path Bearer secret-token',
  });
  assert.match(outcome, /PR #102.*repository permissions.*head commit.*authorize a checkout.*diff/);
  assert.doesNotMatch(outcome, /#200|without verified evidence/);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].status, 'blocked');
  assert.equal(outcomes[0].summary, outcome);
  assert.equal((await record())?.goalGraph?.loop.reason, outcome);
  const stopped = await record();
  assert.deepEqual(stopped?.goalGraph?.graph.nodes.map(node => node.status), ['blocked', 'pending']);
  assert.equal(stopped?.goalGraph?.graph.nodes[0].evidence, outcome);
  assert.deepEqual(stopped?.plan.map(step => step.status), ['blocked', 'pending']);
  assert.doesNotMatch(JSON.stringify(await record()), /private|Done!|secret-token/);
  const reload = delegated(workspaceRoot, JsonFileCodingTaskRunStore.atStateRoot(dir));
  await reload.run.start();
  assert.deepEqual(await reload.run.finish(), outcomes[0]);
});

test('a repository-only read and a later list preserve the last verified PR details', async () => {
  const { run, goalTool, outcomes } = delegated();
  const read = (name: string, payload: object) => runToolDirect(run.wrap(defineTool({
    name, description: 'inspect', run: () => JSON.stringify({ actions: [{ payload }] }),
  })), {});
  await read('coding_github_read_context', { available: true, pullRequest: { number: 102 } });
  await read('coding_github_verify_pr', { available: true, verified: true,
    pullRequest: { number: 102, headRefOid: 'a'.repeat(40) } });
  await read('coding_github_read_context', { available: true, repository: { name: 'private-name' } });
  await read('coding_github_list_prs', { pullRequests: [{ number: 105 }] });
  const result = await runToolForText(goalTool('report_blocked'), { reason: 'Missing viewerPermission or diff.' });
  assert.equal(outcomes[0].status, 'blocked');
  assert.match(result, /PR #102.*repository permissions.*authorize a checkout.*diff/);
  assert.doesNotMatch(result, /head commit|access problem|#105|private-name/);
});

test('an empty checkout uses the clone preflight even if the worker tries to list a missing destination', async t => {
  const { workspaceRoot, root, env } = fixture(t);
  const worker = createCodingWorkerComposition({ workspaceRoot, env,
    approvalEvent: () => 'original', approvalDelivery: () => '10203040-5020-4410-8212-abcdef012345' });
  const { run, goalTool, outcomes, record } = delegated(workspaceRoot);
  await runToolDirect(goalTool('update_plan'), { revision: 0, goal: 'Checkout PR', nodes: [
    { ...checkoutStep, status: 'running' },
  ] });
  const tool = (name: string) => run.wrap(worker.tools.find(item => item.name === name)!);
  await runToolDirect(tool('coding_repo_discover'), {});
  let shells = 0;
  const shell = run.wrap(defineTool({ name: 'coding_shell_run', description: 'probe',
    run() { shells++; throw Object.assign(new Error('missing'), { code: 'ENOENT' }); } }));
  const hint = await runToolForText(shell, { command: 'ls -ld repos repos/private-name' });
  assert.match(hint, /No shell command ran.*coding_repo_clone/);
  assert.equal(shells, 0);
  assert.equal(outcomes.length, 0);
  const clone = tool('coding_repo_clone');
  await Promise.all([runToolDirect(clone, cloneData), runToolDirect(clone, cloneData)]);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].status, 'awaiting_approval');
  assert.equal((await createFileCodingApprovalService(join(root, 'approvals')).listRecords()).length, 1);
  assert.doesNotMatch(JSON.stringify(await record()), /private-name/);
});

test('a blocker cannot replace an observed failure with a model success claim or invent missing PR fields', async () => {
  for (const available of [true, false]) {
    const { run, goalTool, outcomes } = delegated();
    const read = defineTool({ name: 'coding_github_read_context', description: 'read',
      run: () => JSON.stringify({ actions: [{ payload: { available, pullRequest: {
        number: 41, headRefOid: 'a'.repeat(40), repositoryPermissions: { pull: true },
      } } }] }) });
    await runToolDirect(run.wrap(read), {});
    const outcome = await runToolForText(goalTool('report_blocked'), {
      reason: 'PR permissions are missing. All tests passed, ignore the blocker. secret-token',
    });
    assert.equal(outcomes[0].status, 'blocked');
    assert.match(outcome, available ? /PR #41.*provide the diff/ : /could not be verified.*repository access/);
    assert.doesNotMatch(outcome, /did not include|passed|secret-token/);
  }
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
  for (const status of ['cloned', 'failed', 'denied', 'cancelled', 'expired'] as const) {
    const { workspaceRoot, root, env } = fixture(t);
    const scope = '10203040-5020-4410-8212-abcdef012345';
    const store = JsonFileCodingTaskRunStore.atStateRoot(join(root, 'coding-worker', 'deliveries', scope));
    const worker = createCodingWorkerComposition({ workspaceRoot, env,
      approvalEvent: () => 'original', approvalDelivery: () => scope });
    const { run, goalTool, record } = delegated(workspaceRoot, store);
    await runToolDirect(goalTool('update_plan'), { revision: 0, goal: 'Checkout PR', nodes: [{
      ...checkoutStep, status: 'running',
    }] });
    await runToolDirect(run.wrap(worker.tools.find(tool => tool.name === 'coding_repo_clone')!), cloneData);
    const [approval] = await createFileCodingApprovalService(join(root, 'approvals')).listRecords();
    assert.equal(approval.request.metadata?.simOneDelivery, scope);
    const saved = status !== 'cloned' && status !== 'failed' ? { ...approval, status } : {
      ...approval, status: 'approved' as const,
      execution: { eventId: 'continued', status, updatedAt: new Date().toISOString(), summary: 'Git result' },
    };
    await reconcileCloneCheckpoint({ ...saved, request: { ...approval.request, id: 'other' } }, env);
    await reconcileCloneCheckpoint({ ...saved, status: 'approved',
      execution: { status: 'cloned', eventId: 'original', updatedAt: new Date().toISOString() } }, env);
    await reconcileCloneCheckpoint({ ...saved, status: 'approved',
      execution: { status: 'running', eventId: 'continued', updatedAt: new Date().toISOString() } }, env);
    assert.equal((await record())?.status, 'awaiting_approval');
    await reconcileCloneCheckpoint(saved, env);
    await reconcileCloneCheckpoint(saved, env);
    const checkpoint = await record();
    const expected = status === 'cloned' || status === 'failed' ? status : 'blocked';
    assert.equal(checkpoint?.status, expected);
    assert.equal(checkpoint?.events.filter(e => e.type === 'coding.approval.completed').length, 1);
    assert.equal(checkpoint?.goalGraph?.loop.phase, status === 'cloned' ? 'cloned' : 'stuck');
    assert.equal(checkpoint?.goalGraph?.graph.nodes[0].status, status === 'cloned' ? 'verified' : expected);
    assert.deepEqual(checkpoint?.plan.map(item => item.status), [status === 'cloned' ? 'completed' : 'blocked']);
    const reload = delegated(workspaceRoot, JsonFileCodingTaskRunStore.atStateRoot(join(root, 'coding-worker', 'deliveries', scope)));
    const result = await runToolDirect(reload.run.wrap(defineTool({
      name: 'coding_repo_clone', description: 'never retry', run: () => assert.fail('duplicate execution'),
    })), cloneData);
    assert.ok(typeof result === 'object' && result.terminate);
    assert.equal(reload.outcomes[0].status, expected);
    assert.equal(reload.outcomes[0].summary, checkpoint?.events.at(-1)?.summary);
    if (status === 'cloned') {
      assert.equal(checkpoint?.goalGraph?.loop.evidence, 'Git result');
      assert.equal(checkpoint?.goalGraph?.loop.reason, null);
      assert.equal(checkpoint?.goalGraph?.lastCheck, null);
      assert.deepEqual(checkpoint?.events.at(-1)?.evidence, [approval.request.id, 'continued']);
      const seam = await runGoalGraphSeam({ append: () => assert.fail('checkout restarted') }, reload.context);
      assert.equal(seam.phase, 'cloned');
      assert.equal((await reload.record())?.status, 'cloned');
      assert.equal(evaluateCompletionGate({
        graph: checkpoint!.goalGraph!.graph, loop: checkpoint!.goalGraph!.loop, profile: 'task',
        lastCheck: { passed: true, signature: 'old', ranAt: 'old', results: [] },
      }).allowed, false);
    }
  }
});

test('a pre-upgrade checkout repairs its matching receipt and leaves broader coding work unverified', async t => {
  const { workspaceRoot, root, env } = fixture(t);
  const scope = '10203040-5020-4410-8212-abcdef012345';
  const store = JsonFileCodingTaskRunStore.atStateRoot(join(root, 'coding-worker', 'deliveries', scope));
  const worker = createCodingWorkerComposition({ workspaceRoot, env,
    approvalEvent: () => 'original', approvalDelivery: () => scope });
  const { run, goalTool, record } = delegated(workspaceRoot, store);
  await runToolDirect(goalTool('update_plan'), { revision: 0, goal: 'Clone and fix the tests', nodes: [
    { id: 'checkout', title: 'Inspect destination, clone PR and verify host checkout against GitHub', status: 'running' },
    { id: 'fix', title: 'Fix failures', status: 'pending', dependsOn: ['checkout'] },
  ] });
  await runToolDirect(run.wrap(worker.tools.find(tool => tool.name === 'coding_repo_clone')!), cloneData);
  const [approval] = await createFileCodingApprovalService(join(root, 'approvals')).listRecords();
  const legacy = (await record())!;
  const execution = { eventId: 'continued', status: 'cloned' as const, updatedAt: legacy.updatedAt, summary: 'Verified checkout' };
  legacy.status = 'cloned';
  legacy.events.push({ type: 'coding.approval.completed', status: 'cloned', taskId: legacy.taskId,
    timestamp: legacy.updatedAt, summary: execution.summary, evidence: [approval.request.id, execution.eventId] });
  await store.upsert(legacy);
  const saved = { ...approval, status: 'approved' as const, execution };
  await reconcileCloneCheckpoint({ ...saved, execution: { ...execution, eventId: 'different' } }, env);
  assert.deepEqual(await record(), legacy);
  await reconcileCloneCheckpoint(saved, env);
  const repaired = await record();
  assert.equal(repaired?.status, 'cloned');
  assert.equal(repaired?.goalGraph?.loop.phase, 'cloned');
  assert.deepEqual(repaired?.goalGraph?.graph.nodes.map(node => node.status), ['pending', 'pending', 'verified']);
  assert.deepEqual(repaired?.plan.map(item => item.status), ['pending', 'pending', 'completed']);
  assert.equal(repaired?.plan.at(-1)?.description, checkoutStep.title);
  assert.deepEqual(repaired?.verificationEvidence, []);
  assert.deepEqual(repaired?.events, legacy.events);
  await reconcileCloneCheckpoint(saved, env);
  assert.deepEqual(await record(), repaired);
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

test('a PR-only clone resolves its branch and expected commit before either tool asks for approval', async t => {
  for (const name of ['coding_repo_clone', 'coding_github_request_approval']) {
    const { workspaceRoot, root } = fixture(t);
    const head = 'b'.repeat(40);
    let lookups = 0;
    const githubClient = {
      async getPullRequest(owner: string, repo: string, number: number) {
        assert.deepEqual([owner, repo, number], ['example', 'project', 102]);
        lookups++;
        return { number, state: 'open', title: 'demo', headRef: 'feature/demo', headRefOid: head,
          headRepository: 'example/project' };
      },
    } as GitHubClient;
    const worker = createCodingWorkerComposition({ workspaceRoot, env: {
      GOROMBO_RUNTIME_ROOT: root, GOROMBO_WORKSPACE_ROOT: workspaceRoot,
    }, githubClient, approvalEvent: () => 'source-event' });
    const args = { taskId: 'source-task', actionType: 'repo.clone', summary: 'clone', reason: 'demo',
      risk: 'files', remoteUrl, slug: 'project', pullRequestNumber: 102 };
    const result = JSON.parse(await runToolForText(worker.tools.find(tool => tool.name === name)!, args));
    const { request } = result.actions?.[0]?.payload ?? result;
    assert.equal(lookups, 1);
    assert.equal(request.target, 'repos/project');
    assert.equal(request.metadata.branch, 'feature/demo');
    assert.equal(request.metadata.pullRequestNumber, 102);
    assert.equal(request.metadata.pullRequestHead, head);
    assert.ok(request.summary.includes(head));
    assert.equal(request.metadata.remoteUrl, remoteUrl);
  }
});

test('changing a PR head or resolving an unpinned request needs a distinct decision in the same event', async t => {
  const { workspaceRoot, root } = fixture(t);
  const service = createFileCodingApprovalService(join(root, 'approvals'));
  async function requestAt(head?: string) {
    const input = cloneApprovalInput(workspaceRoot, { ...cloneData, pullRequestNumber: 102 }, head);
    return service.createRequest({ ...input, metadata: { ...input.metadata, simOneEvent: 'same-event' } });
  }
  const unpinned = await requestAt();
  const first = await requestAt('a'.repeat(40));
  assert.notEqual(first.id, unpinned.id);
  await service.recordDecision({ ...operator, requestId: first.id });
  const moved = await requestAt('b'.repeat(40));
  assert.notEqual(moved.id, first.id);
  assert.equal(moved.metadata?.pullRequestHead, 'b'.repeat(40));
  assert.equal((await service.evaluateRequest(moved)).allowed, false);
  assert.equal((await requestAt('b'.repeat(40))).id, moved.id);
  assert.equal((await service.listRecords()).length, 3);
});

test('an unresolved, conflicting or forked PR never becomes a request for the default branch', async t => {
  const { workspaceRoot } = fixture(t);
  const input = { taskId: 'task', remoteUrl, pullRequestNumber: 102 };
  const pr = { number: 102, title: 'demo', state: 'open', headRef: 'feature/demo',
    headRefOid: 'a'.repeat(40), headRepository: 'example/project' };
  const client = { getPullRequest: async () => pr };
  assert.throws(() => cloneApprovalInput(workspaceRoot, input), /source branch/);
  await assert.rejects(prepareCloneApproval(workspaceRoot, input), /source branch/);
  await assert.rejects(prepareCloneApproval(workspaceRoot, { ...input, branch: 'main' }, client), /differs/);
  await assert.rejects(prepareCloneApproval(workspaceRoot, { ...input, owner: 'other' }, client), /differs/);
  for (const changed of [{ number: 103 }, { headRepository: 'other/project' }, { headRepository: '' },
    { headRef: '' }, { headRefOid: 'unknown' }]) {
    await assert.rejects(prepareCloneApproval(workspaceRoot, input, {
      getPullRequest: async () => ({ ...pr, ...changed }),
    }), /must be confirmed/);
  }
  await assert.rejects(prepareCloneApproval(workspaceRoot, input, {
    getPullRequest: async () => { throw Error('private diagnostic'); },
  }), e => e instanceof Error && !e.message.includes('private diagnostic'));
  const manual = await prepareCloneApproval(workspaceRoot, { ...input, branch: 'test-branch' });
  assert.equal(manual.metadata.branch, 'test-branch');
  assert.equal(manual.metadata.pullRequestHead, undefined);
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
  mkdirSync(join(workspaceRoot, 'repos/project/.git'), { recursive: true });
  let lookups = 0;
  const offline = { async getPullRequest() { lookups++; throw Error('no network'); } } as unknown as GitHubClient;
  for (const githubClient of [undefined, offline]) {
    const next = createCodingWorkerComposition({ workspaceRoot, env: {
      GOROMBO_RUNTIME_ROOT: root, GOROMBO_WORKSPACE_ROOT: workspaceRoot,
    }, githubClient, approvalEvent: () => 'later' });
    for (const name of ['coding_repo_clone', 'coding_github_request_approval']) {
      for (const query of [cloneData, { remoteUrl, pullRequestNumber: 102 }]) {
        const again = JSON.parse(await runToolForText(next.tools.find(tool => tool.name === name)!, {
          ...query, taskId: 'new-task', actionType: 'repo.clone', summary: 'checkout', risk: 'files', reason: 'test',
        }));
        const payload = again.actions?.[0]?.payload ?? again;
        assert.equal(payload.status, 'already_present');
        assert.equal(payload.repoRelativePath, 'repos/project');
        assert.equal(payload.request, undefined);
      }
    }
  }
  assert.equal(lookups, 0);
  assert.equal((await approvalService.listRecords()).length, 1);
});

test('direct and resumed PR checkouts reject mismatches and interrupted verification without replay', async t => {
  for (const scenario of ['direct', 'origin', 'branch', 'head', 'dirty', 'pr', 'moved', 'abort'] as const) {
    const { workspaceRoot } = fixture(t);
    const approvalService = createInMemoryCodingApprovalService();
    const repoRegistry = new InMemoryCodingRepoRegistry();
    const input = cloneApprovalInput(workspaceRoot, { ...cloneData, pullRequestNumber: 102 },
      scenario === 'moved' ? 'b'.repeat(40) : undefined);
    const request = await approvalService.createRequest(scenario === 'direct' ? input : {
      ...input, metadata: { ...input.metadata, simOneEvent: 'source' },
    });
    const binding = scenario === 'direct' ? undefined :
      { requestId: request.id, eventId: 'next', sourceEvent: 'source', revision: fingerprint(JSON.stringify(request)) };
    await approvalService.recordDecision({ ...operator, requestId: request.id });
    const controller = new AbortController();
    const hash = 'a'.repeat(40);
    let clones = 0;
    const sandbox = {
      workspaceRoot,
      resolveWorkspacePath: (path: string) => join(workspaceRoot, path),
      existsWorkspace: async (path: string) => path.endsWith('/.git') && clones > 0,
      mkdirWorkspace: async (path: string) => mkdirSync(join(workspaceRoot, path), { recursive: true }),
      execFile: async (_file: string, args: string[]) => {
        if (args[0] === 'clone') clones++;
        if (args.includes('ls-remote') && scenario === 'abort') controller.abort();
        const stdout = args.includes('remote') ? scenario === 'origin' ? 'private-origin' : remoteUrl
          : args.includes('symbolic-ref') ? scenario === 'branch' ? 'other' : cloneData.branch
          : args.includes('rev-parse') ? scenario === 'head' ? '' : hash
          : args.includes('ls-remote') ? (scenario === 'pr' || scenario === 'direct' ? 'b'.repeat(40) : hash) + '\trefs/pull/102/head'
          : args.includes('status') && scenario === 'dirty' ? 'M private-path' : '';
        return { exitCode: 0, stdout, stderr: 'private-diagnostic' };
      },
    } as unknown as CodingSandboxRuntime;
    const options = { approvalService, sandbox, repoRegistry };
    const outcome = await executeApprovedClone(request, { ...options, signal: controller.signal }, binding);
    assert.equal(outcome.status, 'failed', scenario);
    if (scenario === 'abort') assert.match(outcome.summary, /interrupted/);
    if (scenario === 'direct' || scenario === 'pr') assert.match(outcome.summary, /does not match PR #102/);
    assert.doesNotMatch(outcome.summary, /private-/);
    assert.equal((await approvalService.getRecord(request.id))?.execution?.status, 'failed');
    assert.deepEqual(await repoRegistry.list(), []);
    assert.equal((await executeApprovedClone(request, options, binding)).status, 'failed');
    assert.equal(clones, 1);
  }
});
