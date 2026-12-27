import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createApprovalIngress } from '../api/ingress/approval-ingress.js';
import { runToolForText } from '../engine/tools/direct-tool-runner.js';
import {
  createFileCodingApprovalService, createInMemoryCodingApprovalService,
} from '../engine/workers/coding-worker/approvals/approval-service.js';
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
  const parent = mkdtempSync(join(tmpdir(), 'file-approval-'));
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
  const data = { ...replacement, taskId: 'model', eventId: 'model', sessionId: 'model' };
  const first = await f.run(write, data);
  assert.equal(first.evaluation.status, 'pending');
  assert.equal(first.request.taskId, f.scope.taskId);
  assert.equal(first.request.metadata.simOneEvent, f.scope.eventId);
  assert.equal(first.request.metadata.sessionId, f.scope.sessionId);
  assert.equal(first.request.metadata.scope, 'allow_once');
  assert.equal(first.request.target, 'one.txt');
  assert.match(first.request.metadata.digest, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(first), /replacement|base|model/);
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
  const edit = { path: 'one.txt', oldText: 'base', newText: 'replacement' };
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
