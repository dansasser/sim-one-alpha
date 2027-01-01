import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createApprovalIngress } from '../api/ingress/approval-ingress.js';
import { runToolForText } from '../engine/tools/direct-tool-runner.js';
import {
  createFileCodingApprovalService, createInMemoryCodingApprovalService,
} from '../engine/workers/coding-worker/approvals/approval-service.js';
import { JsonFileCodingApprovalStore } from '../engine/workers/coding-worker/approvals/approval-store.js';
import { createCodingRepoTools } from '../engine/workers/coding-worker/tools/coding-repo-tools.js';
import { createFlueLocalCodingSandbox } from '../engine/workers/coding-worker/tools/sandbox-runtime.js';

const write = 'coding_repo_write_file';
const patch = 'coding_repo_apply_patch';
const exact = 'coding_repo_apply_exact_edit';
const transaction = 'coding_repo_apply_transaction';
const readme = 'coding_project_create';
const replacement = { path: 'one.txt', content: 'replacement' };
const identity = { id: 'trusted-operator', roles: ['operator'] };

async function fixture(t: TestContext, durable = false) {
  const parent = mkdtempSync(join(tmpdir(), 'models-file-approval-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, '.gorombo');
  const workspaceRoot = join(root, 'workspace');
  const approvalRoot = join(root, 'approvals');
  mkdirSync(workspaceRoot, { recursive: true });
  const service = durable ? createFileCodingApprovalService(approvalRoot) : createInMemoryCodingApprovalService();
  const ingress = createApprovalIngress({
    approvalService: durable ? createFileCodingApprovalService(approvalRoot) : service,
  });
  const sandbox = await createFlueLocalCodingSandbox({ workspaceRoot, targetKind: 'workspace' });
  const scope = { taskId: 'run-1', sessionId: 'child-1', eventId: 'trusted-event' };
  const tools = createCodingRepoTools({ sandbox, approvalService: service, fileEditScope: () => scope });
  const run = async (name: string, data: Record<string, unknown>, signal?: AbortSignal) =>
    JSON.parse(await runToolForText(tools.find(tool => tool.name === name)!, data, { signal }));
  const decide = (requestId: string, approved = true) => ingress.recordApprovalDecision({
    requestId, approved, principal: identity, decidedBy: identity.id,
  });
  const path = (name: string) => join(workspaceRoot, name);
  const text = (name: string) => readFileSync(path(name), 'utf8');
  writeFileSync(path('one.txt'), 'base');
  return { run, decide, ingress, service, scope, sandbox, path, text, approvalRoot, root };
}

test('file edit requires a trusted run and service even if model data asserts permission', async t => {
  const f = await fixture(t);
  for (const authority of [{}, { approvalService: f.service }, { fileEditScope: () => f.scope }]) {
    const tool = createCodingRepoTools({ sandbox: f.sandbox, ...authority }).find(tool => tool.name === write)!;
    const result = JSON.parse(await runToolForText(tool, { ...replacement, ...f.scope, approved: true }));
    assert.equal(result.blocked, true);
  }
  f.service.createRequest = async () => { throw new Error('service unavailable'); };
  assert.equal((await f.run(write, replacement)).blocked, true);
  assert.equal(f.text('one.txt'), 'base');
});

test('file edit decisions are bound to the original task, event, session, contents and operation', async t => {
  const f = await fixture(t);
  const original = 'fixture-before-18ace3';
  const data = {
    path: 'one.txt', content: 'fixture-after-a054e8',
    taskId: 'fixture-untrusted-task-1e84', eventId: 'fixture-untrusted-event-a2c1',
    sessionId: 'fixture-untrusted-session-9b36',
  };
  writeFileSync(f.path(data.path), original);
  const first = await f.run(write, data);
  assert.equal(first.evaluation.status, 'pending');
  assert.equal(first.request.taskId, f.scope.taskId);
  assert.equal(first.request.metadata.simOneEvent, f.scope.eventId);
  assert.equal(first.request.metadata.sessionId, f.scope.sessionId);
  assert.equal(first.request.metadata.scope, 'allow_once');
  assert.equal(first.request.target, 'one.txt');
  assert.match(first.request.metadata.digest, /^[a-f0-9]{64}$/);
  // The approved workspace path can contain ordinary words such as "models".
  // Inspect the whole response and stored request for each exact input instead.
  assert.match(first.request.metadata.workspaceRoot, /models-file-approval-/);
  const serialized = JSON.stringify([first, await f.service.getRecord(first.request.id)]);
  for (const value of [original, data.content, data.taskId, data.eventId, data.sessionId]) {
    assert.equal(serialized.includes(value), false, 'File contents or untrusted identity reached approval metadata');
  }
  const lifetime = Date.parse(first.request.expiresAt) - Date.parse(first.request.createdAt);
  assert.ok(lifetime > 0 && lifetime <= 15 * 60_000);
  assert.equal((await f.run(write, data)).request.id, first.request.id);
  assert.equal((await f.ingress.listPendingApprovals()).length, 1);
  await f.decide(first.request.id);
  for (const key of ['eventId', 'taskId', 'sessionId'] as const) {
    const saved = f.scope[key];
    f.scope[key] = 'different';
    assert.equal((await f.run(write, data)).evaluation.status, 'pending');
    f.scope[key] = saved;
  }
  assert.equal((await f.run(write, { ...data, path: 'two.txt' })).evaluation.status, 'pending');
  assert.equal((await f.run(write, { ...data, content: 'other' })).evaluation.status, 'pending');
  const edit = { path: data.path, oldText: original, newText: data.content };
  assert.equal((await f.run(exact, edit)).evaluation.status, 'pending');
  assert.equal((await f.run(patch, { path: edit.path, edits: [edit] })).evaluation.status, 'pending');
  writeFileSync(f.path('one.txt'), 'changed');
  assert.equal((await f.run(write, data)).evaluation.status, 'pending');
  assert.equal(f.text('one.txt'), 'changed');
  assert.equal(existsSync(f.path('two.txt')), false);
});

test('file edit native ingress permits one racing claim and persists it across restart', async t => {
  const f = await fixture(t, true);
  const proposals = await Promise.all([f.run(write, replacement), f.run(write, replacement)]);
  for (const proposal of proposals) {
    assert.equal(proposal.evaluation?.status, 'pending');
    assert.ok(proposal.request?.id, 'Each concurrent proposal must receive its approval request');
  }
  assert.equal(proposals[0].request.id, proposals[1].request.id);
  const { request } = proposals[0];
  await f.decide(request.id);
  const outcomes = await Promise.all([f.run(write, replacement), f.run(write, replacement)]);
  assert.equal(outcomes.filter(result => result.status === 'written').length, 1);
  assert.equal(outcomes.filter(result => result.blocked).length, 1);
  assert.equal(f.text('one.txt'), 'replacement');
  const reloaded = createFileCodingApprovalService(f.approvalRoot);
  assert.ok((await reloaded.getRecord(request.id))?.fileEditClaimedAt);
  await assert.rejects(reloaded.claimFileEdit(request), /already used/);
  writeFileSync(f.path('one.txt'), 'base');
  assert.equal((await f.run(write, replacement)).blocked, true);
  assert.equal(f.text('one.txt'), 'base');
});

test('file edit proposals share one slow approval file across instances without blocking other files', { timeout: 25_000 }, async t => {
  const f = await fixture(t, true);
  // Use an equivalent spelling of the durable fixture's path. Delay only this
  // instance's write, keeping the actual lock heartbeat and retry policy live.
  const slow = new JsonFileCodingApprovalStore(f.approvalRoot + '/./approvals.json');
  const save = slow['writeRecords'].bind(slow);
  let entered!: () => void;
  const writing = new Promise<void>(resolve => { entered = resolve; });
  let otherFinished = false;
  let independent = false;
  slow['writeRecords'] = async records => {
    entered();
    await delay(6_500); // Longer than the disk lock's 5,260 ms contention budget.
    independent = otherFinished;
    return save(records);
  };
  const tool = createCodingRepoTools({
    sandbox: f.sandbox, approvalService: createInMemoryCodingApprovalService(slow), fileEditScope: () => f.scope,
  }).find(item => item.name === write)!;
  const first = runToolForText(tool, replacement).then(text => JSON.parse(text));
  await writing;
  const second = f.run(write, replacement);
  const other = JsonFileCodingApprovalStore.atStateRoot(join(f.root, 'other'));
  const [left, right] = await Promise.all([
    first, second, other.listRecords().then(() => { otherFinished = true; }),
  ]);
  assert.equal(independent, true, 'Another file must complete while this write is pending');
  const pending = await f.ingress.listPendingApprovals();
  assert.equal(pending.length, 1);
  for (const result of [left, right]) {
    assert.equal(result.evaluation?.status, 'pending');
    assert.equal(result.request?.id, pending[0].request.id);
  }
  const failure = new Error('Synthetic rejected store job');
  const rejected = slow.upsertRecord(pending[0], () => { throw failure; });
  const following = f.service.listRecords();
  await assert.rejects(rejected, error => error === failure);
  assert.deepEqual(await following, pending);
  assert.equal(f.text('one.txt'), 'base');
});

test('file edit denial, cancellation, altered request and expiration do not change files', async t => {
  const f = await fixture(t);
  const edits = [{ oldText: 'base', newText: 'edited' }];
  const data = { path: 'one.txt', edits };
  const deny = await f.run(patch, data);
  await f.decide(deny.request.id, false);
  assert.equal((await f.run(patch, data)).evaluation.status, 'denied');
  const cancelled = await f.run(exact, { path: data.path, ...edits[0] });
  await f.service.cancelRequest(cancelled.request.id);
  assert.equal((await f.run(exact, { path: data.path, ...edits[0] })).blocked, true);
  const { request } = await f.run(write, replacement);
  await f.decide(request.id);
  await assert.rejects(f.service.claimFileEdit({ ...request, target: 'changed' }), /changed/);
  t.mock.method(Date, 'now', () => Date.parse(request.expiresAt));
  assert.equal((await f.run(write, replacement)).evaluation.status, 'expired');
  assert.equal(f.text('one.txt'), 'base');
});

test('file edit rejects changed snapshots after claiming a decision and never retries that effect', async t => {
  const f = await fixture(t);
  const { request } = await f.run(write, replacement);
  await f.decide(request.id);
  const claim = f.service.claimFileEdit.bind(f.service);
  f.service.claimFileEdit = async current => {
    await claim(current);
    writeFileSync(f.path('one.txt'), 'concurrent');
  };
  assert.equal((await f.run(write, replacement)).blocked, true);
  assert.equal(f.text('one.txt'), 'concurrent');
  await assert.rejects(claim(request), /already used/);
});

test('file edit rejects a stale buffer when the target changes during the final Flue read', async t => {
  const f = await fixture(t);
  const { request } = await f.run(write, replacement);
  await f.decide(request.id);
  const claim = f.service.claimFileEdit.bind(f.service);
  const read = f.sandbox.readFileBuffer.bind(f.sandbox);
  f.service.claimFileEdit = async current => {
    await claim(current);
    f.sandbox.readFileBuffer = async (path, workspace) => {
      const bytes = await read(path, workspace);
      writeFileSync(f.path(path), 'changed while reading');
      return bytes;
    };
  };
  assert.equal((await f.run(write, replacement)).blocked, true);
  assert.equal(f.text('one.txt'), 'changed while reading');
  await assert.rejects(claim(request), /already used/);
});

test('file edit protects all transaction paths with one decision and rolls back on drift', async t => {
  const f = await fixture(t);
  const data = {
    writes: [{ path: 'new.txt', content: 'new-output' }],
    edits: [{ path: 'one.txt', oldText: 'base', newText: 'updated' }],
  };
  const pending = await f.run(transaction, data);
  assert.equal(pending.evaluation.status, 'pending');
  assert.match(pending.request.target, /new.txt/);
  assert.match(pending.request.target, /one.txt/);
  assert.doesNotMatch(JSON.stringify(pending), /new-output|updated/);
  assert.equal(existsSync(f.path('new.txt')), false);
  await f.decide(pending.request.id);
  const changed = await f.run(transaction, { ...data, edits: [{ ...data.edits[0], newText: 'changed' }] });
  assert.equal(changed.evaluation.status, 'pending');
  assert.equal(existsSync(f.path('new.txt')), false);
  const apply = f.sandbox.writeFile.bind(f.sandbox);
  f.sandbox.writeFile = async (path, content) => {
    await apply(path, content);
    if (path === 'new.txt') writeFileSync(f.path('one.txt'), 'concurrent');
  };
  const result = await f.run(transaction, data);
  assert.equal(result.status, 'failed');
  assert.equal(result.results[0].status, 'rolled_back');
  assert.equal(existsSync(f.path('new.txt')), false);
  assert.equal(f.text('one.txt'), 'concurrent');
});

test('file edit authorizes README generation before creating the project directory', async t => {
  const f = await fixture(t);
  const data = { name: 'Example', initializeReadme: true, directoryKind: 'projects' };
  const pending = await f.run(readme, data);
  assert.equal(pending.request.target, 'projects/example/README.md');
  assert.equal(existsSync(f.path('projects/example')), false);
  await f.decide(pending.request.id);
  assert.equal((await f.run(readme, data)).status, 'ready');
  assert.equal(f.text(pending.request.target), '# example\n');
});

test('file edit rejects traversal and directory links before reading or requesting approval', async t => {
  const f = await fixture(t);
  symlinkSync(f.approvalRoot, f.path('linked'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const path of ['../outside', 'linked/missing/new.txt', 'C:\\outside.txt']) {
    await assert.rejects(f.run(write, { ...replacement, path }), /path|ancestors/);
  }
  assert.equal((await f.ingress.listPendingApprovals()).length, 0);
  assert.equal(existsSync(f.approvalRoot), false);
});

test('file edit preserves a valid UTF-8 BOM and literal replacement character in a patch and rollback', async t => {
  const f = await fixture(t);
  const prefix = '\uFEFF\uFFFD\u{1F4C4}\r\n';
  writeFileSync(f.path('one.txt'), prefix + 'base');
  const data = { path: 'one.txt', edits: [{ oldText: 'base', newText: 'edited' }] };
  const pending = await f.run(patch, data);
  await f.decide(pending.request.id);
  assert.equal((await f.run(patch, data)).status, 'patched');
  const expected = Buffer.from(prefix + 'edited');
  assert.deepEqual(readFileSync(f.path('one.txt')), expected);

  const writes = [{ path: 'one.txt', content: 'new\uFFFD' }, { path: 'two.txt', content: 'second' }];
  const decision = await f.run(transaction, { writes });
  await f.decide(decision.request.id);
  const apply = f.sandbox.writeFile.bind(f.sandbox);
  f.sandbox.writeFile = async (path, content) => {
    if (path === 'two.txt') throw new Error('Synthetic second write failure.');
    return apply(path, content);
  };
  const result = await f.run(transaction, { writes });
  assert.equal(result.status, 'failed');
  assert.equal(result.results[0].status, 'rolled_back');
  assert.deepEqual(readFileSync(f.path('one.txt')), expected);
});

test('file edit binds the BOM to the approved prior state on existing files and README generation', async t => {
  const f = await fixture(t);
  const cases = [
    [write, replacement, 'one.txt'],
    [exact, { path: 'one.txt', oldText: 'base', newText: 'edited' }, 'one.txt'],
    [readme, { name: 'Example', initializeReadme: true }, 'projects/example/README.md'],
  ] as const;
  mkdirSync(f.path('projects/example'), { recursive: true });
  for (const [name, args, path] of cases) {
    writeFileSync(f.path(path), 'base');
    const original = await f.run(name, args);
    await f.decide(original.request.id);
    writeFileSync(f.path(path), '\uFEFFbase');
    const changed = await f.run(name, args);
    assert.equal(changed.evaluation.status, 'pending');
    assert.notEqual(changed.request.id, original.request.id);
    assert.equal(f.text(path), '\uFEFFbase');
  }
});

test('file edit refuses malformed UTF-8 before any approval or overwrite on all five paths', async t => {
  const f = await fixture(t);
  const invalid = Buffer.from([0x62, 0x61, 0x73, 0x65, 0xf0, 0x90, 0x80]);
  mkdirSync(f.path('projects/example'), { recursive: true });
  const readmePath = 'projects/example/README.md';
  for (const path of ['one.txt', readmePath]) writeFileSync(f.path(path), invalid);
  const edit = { path: 'one.txt', oldText: 'base', newText: 'edited' };
  await assert.rejects(f.run(write, replacement), /UTF-8/);
  await assert.rejects(f.run(patch, { path: edit.path, edits: [edit] }), /UTF-8/);
  await assert.rejects(f.run(exact, edit), /UTF-8/);
  await assert.rejects(f.run(readme, { name: 'Example', initializeReadme: true }), /UTF-8/);
  const tx = await f.run(transaction, { writes: [replacement] });
  assert.equal(tx.status, 'failed');
  assert.match(tx.failure.reason, /UTF-8/);
  assert.equal((await f.service.listRecords()).length, 0);
  for (const path of ['one.txt', readmePath]) assert.deepEqual(readFileSync(f.path(path)), invalid);
});

test('file edit rejects invalid match counts instead of rounding them or replacing every occurrence', async t => {
  const f = await fixture(t);
  for (const expectedOccurrences of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const edit = { path: 'one.txt', oldText: 'base', newText: 'edited', expectedOccurrences };
    await assert.rejects(f.run(exact, edit), /expectedOccurrences/);
    await assert.rejects(f.run(patch, { path: edit.path, edits: [edit] }), /expectedOccurrences/);
    await assert.rejects(f.run(transaction, { edits: [edit] }), /expectedOccurrences/);
  }
  assert.equal((await f.service.listRecords()).length, 0);
  assert.equal(f.text('one.txt'), 'base');
});

test('file edit refuses unpaired surrogates before UTF-8 encoding can change the approved request', async t => {
  const f = await fixture(t);
  const edit = { path: 'one.txt', oldText: 'base', newText: '\uD800' };
  const invalid = { path: 'one.txt', content: '\uDC00' };
  await assert.rejects(f.run(write, invalid), /UTF-8/);
  await assert.rejects(f.run(patch, { path: edit.path, edits: [edit] }), /UTF-8/);
  await assert.rejects(f.run(exact, edit), /UTF-8/);
  await assert.rejects(f.run(transaction, { writes: [invalid] }), /UTF-8/);
  await assert.rejects(f.run(transaction, { edits: [edit] }), /UTF-8/);
  await assert.rejects(f.run(write, { ...replacement, path: 'one\uD800.txt' }), /path/);
  assert.equal((await f.service.listRecords()).length, 0);
  assert.equal(f.text('one.txt'), 'base');
});
