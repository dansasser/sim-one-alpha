import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { Hono } from 'hono';
import { registerChatEventRoutes } from '../api/routes/chat-events.js';
import { chatPromptEventId } from '../api/routes/chat-prompt.js';
import { goromboPersistenceRuntime } from '../db.js';
import { createSharedCodingApprovalService } from '../engine/approvals/shared-approval-service.js';
import { revisionOf } from '../engine/session/approval-continuations.js';
import type { Permission } from '../engine/session/session-grants.js';

const db = goromboPersistenceRuntime.sessionDatabase;

async function fixture(t: TestContext, hold = false) {
  const root = mkdtempSync(join(tmpdir(), 'desktop-decisions-'));
  const env = {
    API_SECRET: randomUUID(), incoming: { socket: { remoteAddress: '127.0.0.1' } },
    GOROMBO_APPROVAL_ROOT: join(root, 'approvals'), GOROMBO_RUNTIME_ROOT: join(root, '.gorombo'),
    GOROMBO_WORKSPACE_ROOT: join(root, '.gorombo', 'project'), GOROMBO_CODING_PROJECT_ID: 'default',
    OLLAMA_API_KEY: 'test', GOROMBO_BRAIN_API_KEY: 'test', GOROMBO_CONNECT_API_KEY: 'test',
    CODEX_BRAIN_LOCAL_API_KEY: 'test', CODEX_BRAIN_LOCAL_API_URL: 'https://example.invalid',
  };
  const session = db.createChatSession({ origin: 'tui', actorId: randomUUID(), conversationId: randomUUID() }).sessionId;
  const grant = (permissions: Permission[]) => db.grants.issue(session, 'default',
    db.grants.preview(session, 'default')!.revision, 'fixture', 600, permissions)!;
  const owner = grant(['send', 'decide']);
  const path = '/api/shared/sessions/' + session;
  const dispatched: Array<{ event: string; instance: string; binding: ReturnType<typeof db.turns.approvalFor> }> = [];
  let finish!: (value: 'complete' | 'stop') => void;
  const gate = new Promise<'complete' | 'stop'>(done => { finish = done; });
  const gateway = () => {
    const app = new Hono();
    registerChatEventRoutes(app, {
      loadConversationSnapshot: async () => null,
      dispatchOrchestrator: async input => {
        const event = chatPromptEventId(String(input.message));
        assert.equal(input.idempotencyKey, event);
        const binding = db.turns.approvalFor(event);
        dispatched.push({ event, instance: input.instanceId, binding });
        const receipt = { submissionId: randomUUID(), uid: randomUUID(), acceptedAt: new Date().toISOString() };
        await input.onAccepted?.(receipt);
        if (!binding && hold && await gate === 'stop') throw Object.assign(Error('stopped'), { outcome: 'aborted' });
        return { instanceId: input.instanceId, receipt,
          reply: { text: 'Fixture response', submissionId: receipt.submissionId, data: {} } };
      },
    });
    return app;
  };
  let app = gateway();
  const call = (suffix: string, body?: object, token = owner.token, headers: Record<string, string> = {}) =>
    app.request(path + suffix, {
      method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
      headers: { authorization: 'Bearer ' + token, ...headers },
    }, env);
  const status = async (token = owner.token) => {
    const response = await call('/status', undefined, token);
    assert.equal(response.status, 200);
    return response.json();
  };
  const service = createSharedCodingApprovalService(env);
  t.after(async () => {
    finish('stop');
    for (let i = 0; db.turns.pending(session).length && i < 100; i++) await wait(5);
    for (const { event } of dispatched) db.deleteNormalizedMessageEvent(event);
    db.deleteChatSession(session);
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const sent = await call('/turns', { intent: randomUUID(), text: 'Review the repository.' });
  assert.equal(sent.status, 202);
  const source = (await sent.json()).receipt;
  const request = await service.createRequest({
    actionType: 'repo.clone', taskId: randomUUID(), summary: 'Clone fixture', target: 'repos/demo',
    reason: 'Review the repository', risk: 'Local files and network', expiresAt: new Date(Date.now() + 60000).toISOString(),
    metadata: { simOneEvent: source, remoteUrl: 'https://example.invalid/demo.git', branch: 'main',
      workspaceRoot: env.GOROMBO_WORKSPACE_ROOT },
  });
  const approve = { request: request.id, revision: revisionOf(request), intent: randomUUID(), approved: true, resume: true };
  return { call, status, approve, session, source, grant, owner, request, service, finish, dispatched, env,
    restart() { app = gateway(); } };
}

test('one local owner decision continues the exact original task once across retries and reopen', async t => {
  const f = await fixture(t);
  const [card] = (await f.status()).actions;
  assert.equal(card.canResume, true);
  assert.equal(card.revision, f.approve.revision);
  assert.equal(card.remote, 'https://example.invalid/demo.git');
  assert.equal(card.branch, 'main');
  assert.equal(JSON.stringify(card).includes(f.env.GOROMBO_WORKSPACE_ROOT), false);
  const replies = await Promise.all([f.call('/decision', f.approve), f.call('/decision', f.approve)]);
  assert.deepEqual(replies.map(r => r.status), [200, 200]);
  const [source, continuation] = f.dispatched;
  assert.equal(source.binding, undefined);
  assert.deepEqual(continuation.binding, { sourceEvent: source.event, requestId: f.request.id, revision: card.revision });
  assert.notEqual(source.event, continuation.event);
  assert.equal(source.instance, continuation.instance);
  assert.equal((await f.status()).actions[0].continuation.state, 'completed');
  assert.equal(db.turns.approvalFor(continuation.event), undefined);
  f.restart();
  assert.equal((await f.call('/decision', f.approve)).status, 200);
  assert.equal((await f.call('/decision', { ...f.approve, resume: undefined })).status, 409);
  assert.equal((await f.call('/decision', { ...f.approve, intent: randomUUID() })).status, 409);
  assert.equal(f.dispatched.length, 2);
});

test('pending grants, remote clients, forged fields, stale targets and legacy records cannot resume', async t => {
  const f = await fixture(t);
  const reader = f.grant([]);
  assert.deepEqual((await f.status(reader.token)).actions, []);
  for (const token of [reader.token, f.grant(['send']).token, f.grant(['decide']).token]) {
    assert.equal((await f.call('/decision', f.approve, token)).status, 403);
  }
  assert.equal((await f.call('/decision', f.approve, f.owner.token, { forwarded: 'for=192.0.2.1' })).status, 403);
  assert.equal((await f.call('/decision', f.approve, f.owner.token, { origin: 'https://example.invalid' })).status, 403);
  assert.equal((await f.call('/decision', { ...f.approve, decidedBy: 'operator' })).status, 400);
  assert.equal((await f.call('/decision', { ...f.approve, revision: 'old' })).status, 409);
  const expired = await f.service.createRequest({ actionType: 'repo.clone', taskId: randomUUID(),
    summary: 'Expired', target: 'repos/expired', reason: 'Test', risk: 'High',
    metadata: f.request.metadata, expiresAt: new Date(Date.now() - 1).toISOString() });
  const closed = (await f.status()).actions.find((a: { id: string }) => a.id === expired.id);
  assert.equal(closed.status, 'expired');
  assert.equal(closed.canResume, false);
  assert.equal((await f.call('/decision', { ...f.approve, request: expired.id, revision: revisionOf(expired) })).status, 409);
  const legacy = await f.service.createRequest({ actionType: 'repo.clone', taskId: randomUUID(),
    summary: 'Old clone', reason: 'Test', risk: 'High', target: 'repos/old', metadata: { simOneEvent: f.source } });
  assert.equal((await f.status()).actions.find((a: { id: string }) => a.id === legacy.id).canResume, false);
  assert.equal((await f.call('/decision', { ...f.approve, request: legacy.id, revision: revisionOf(legacy) })).status, 409);
  const second = await f.call('/turns', { intent: randomUUID(), text: 'Another request.' });
  assert.equal(second.status, 202);
  assert.equal((await f.call('/decision', f.approve)).status, 409);
  assert.equal((await f.status()).actions[0].status, 'stale');
  assert.equal((await f.service.getRecord(f.request.id))?.status, 'pending');
  assert.equal(f.dispatched.length, 2);
});

for (const choice of ['deny', 'cancel'] as const) {
  test(choice + ' records the operator and prevents both replay and a competing approval', async t => {
    const f = await fixture(t);
    const refuse = { ...f.approve, approved: false, resume: undefined, cancelled: choice === 'cancel' || undefined };
    assert.equal((await f.call('/decision', refuse)).status, 200);
    assert.equal((await f.call('/decision', f.approve, f.grant(['decide', 'send']).token)).status, 409);
    const record = await f.service.getRecord(f.request.id);
    assert.equal(record?.decision?.decidedBy, 'desktop:' + f.owner.grantId);
    assert.equal(record?.decision?.approved, false);
    assert.equal((await f.status()).actions[0].status, choice === 'deny' ? 'denied' : 'cancelled');
    assert.equal(f.dispatched.length, 1);
  });
}

for (const outcome of ['complete', 'stop', 'revoke'] as const) {
  test('approval while the source is still running, followed by ' + outcome, async t => {
    const f = await fixture(t, true);
    assert.equal((await f.call('/decision', f.approve)).status, 200);
    assert.equal((await f.status()).actions[0].continuation.state, 'waiting');
    assert.equal(f.dispatched.length, 1);
    if (outcome === 'revoke') db.grants.revoke(f.session, f.owner.grantId);
    f.finish(outcome === 'stop' ? 'stop' : 'complete');
    for (let i = 0; db.turns.waiting(f.session).length && i < 100; i++) await wait(10);
    const state = db.turns.continuation(f.approve.request)?.state;
    assert.equal(state, outcome === 'complete' ? 'admitted' : outcome === 'stop' ? 'cancelled' : 'revoked');
    assert.equal(f.dispatched.length, outcome === 'complete' ? 2 : 1);
  });
}

test('a completed recovery with an interrupted claim requires inspection and cannot repeat the clone', async t => {
  const f = await fixture(t);
  assert.equal((await f.call('/decision', f.approve)).status, 200);
  const next = f.dispatched.at(-1)!;
  assert.ok(next.binding);
  const history = db.listNormalizedMessageEventsForSession({ sessionId: f.session, limit: 5 });
  assert.ok(history.find(item => item.event.id === next.event)?.approvalContinuation);
  assert.ok(!history.find(item => item.event.id === f.source)?.approvalContinuation);
  await f.service.claimClone(f.request, next.event);
  f.restart();
  assert.equal((await f.status()).actions[0].continuation.execution, 'failed');
  assert.match((await f.service.getRecord(f.request.id))?.execution?.summary ?? '', /Inspect the destination/);
  assert.equal((await f.call('/decision', f.approve)).status, 200);
  assert.equal(f.dispatched.length, 2);
});

test('recovery needs the durable matching decision, never an uncommitted intent', async t => {
  const f = await fixture(t);
  const prepared = { session: f.session, sourceEvent: f.source, grantId: f.owner.grantId,
    requestId: f.request.id, intent: f.approve.intent, revision: f.approve.revision };
  db.turns.prepareApproval(prepared);
  const firstAttempt = db.turns.continuation(f.request.id)!;
  f.restart();
  assert.equal((await f.status()).actions[0].status, 'pending');
  assert.equal(f.dispatched.length, 1);
  assert.equal(db.turns.continuation(f.request.id), undefined);
  db.turns.prepareApproval(prepared);
  const retry = db.turns.continuation(f.request.id)!;
  assert.notEqual(firstAttempt.attempt, retry.attempt);
  // A second recovery reader returns after the identical intent was retried.
  db.turns.endWaiting(firstAttempt, 'uncommitted');
  db.turns.endWaiting(firstAttempt, 'cancelled');
  assert.equal(db.turns.continuation(f.request.id)?.state, 'waiting');
  const actor = 'desktop:' + f.owner.grantId;
  await f.service.recordDecision({ requestId: f.request.id, approved: true, decidedBy: actor,
    principal: { id: actor, roles: ['operator'] }, reason: 'resume:' + f.approve.intent });
  f.restart();
  await f.status();
  assert.equal(f.dispatched.length, 2);
  assert.equal(f.dispatched.at(-1)?.binding?.requestId, f.request.id);
});
