import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Hono } from 'hono';
import { registerChatSessionRoutes } from '../api/routes/chat-sessions.js';
import { requireApiSecret } from '../api/middleware/api-secret.js';
import { normalizeWebApiMessage } from '../api/connectors/web-api.js';
import { goromboPersistenceRuntime } from '../db.js';
import { GoromboSessionDatabase } from '../engine/session/session-database.js';
import { loadSessionTranscriptPage } from '../engine/session/session-transcript.js';
import { publicWindow } from '../engine/session/shared-observation.js';

const owner = { actorId: 'owner', conversationId: 'conversation', threadId: 'thread' };
const host = { API_SECRET: 'local-fixture', incoming: { socket: { remoteAddress: '127.0.0.1' } } };
const admin = { 'x-api-secret': host.API_SECRET };

test('session titles reject stale client writes after a TUI rename, reversion and restart', t => {
  const dir = mkdtempSync(join(tmpdir(), 'shared-title-'));
  const path = join(dir, 'sessions.sqlite');
  let db = new GoromboSessionDatabase(path);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const id = db.createChatSession({ origin: 'tui', ...owner, title: 'Original' }).sessionId;
  const read = () => db.grants.preview(id, 'default')!;
  const original = read();
  db.touchChatSession(id);
  assert.equal(read().titleRevision, original.titleRevision);
  assert.equal(db.renameChatSession(id, 'Changed', original.titleRevision), true);
  db.renameChatSession(id, 'Original');
  db.touchChatSession(id, 'Hidden suggestion');
  db.close();
  db = new GoromboSessionDatabase(path);
  assert.equal(read().title, 'Original');
  assert.equal(read().titleRevision, original.titleRevision + 2);
  assert.equal(read().revision, original.revision);
  assert.equal(db.renameChatSession(id, 'Lost update', original.titleRevision), false);
  assert.equal(read().title, 'Original');
  assert.equal(db.renameChatSession(id, 'Reviewed', read().titleRevision), true);
});

test('additive grant migration preserves legacy identity, scope and history across reopen', t => {
  const dir = mkdtempSync(join(tmpdir(), 'shared-session-'));
  const path = join(dir, 'sessions.sqlite');
  const legacy = new DatabaseSync(path);
  legacy.exec(`CREATE TABLE chat_sessions (
    session_id TEXT PRIMARY KEY, origin TEXT NOT NULL, actor_id TEXT, conversation_id TEXT,
    thread_id TEXT, title TEXT, explicit_name TEXT, archived_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  INSERT INTO chat_sessions VALUES ('old','tui','owner','conversation','thread','Existing',NULL,NULL,'2025','2025');`);
  legacy.close();
  let db = new GoromboSessionDatabase(path);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const before = db.getChatSession('old');
  const scope = db.grants.preview('old', 'default')!;
  assert.equal(scope.titleRevision, 0);
  assert.equal(db.grants.list('old').length, 0);
  assert.equal(db.grants.issue('old', 'other', scope.revision, 'wrong', 60), null);
  const grant = db.grants.issue('old', 'default', scope.revision, 'desktop', 60)!;
  assert.equal(db.grants.resolve(grant.token, 'other'), null);
  db.close();
  db = new GoromboSessionDatabase(path);
  assert.deepEqual(db.grants.resolve(grant.token, 'default'), scope);
  assert.deepEqual(db.getChatSession('old'), before);
  assert.equal(db.grants.resolve(grant.token, 'default', 'missing'), null);
  assert.equal(db.getChatSession('missing'), null);
  assert.ok(!JSON.stringify(db.grants.list('old')).includes(grant.token));
  const raw = new DatabaseSync(path);
  assert.equal(raw.prepare('SELECT token_digest FROM session_read_grants').get()?.token_digest === grant.token, false);
  raw.prepare('UPDATE session_read_grants SET expires_at = 0').run();
  assert.equal(db.grants.resolve(grant.token, 'default'), null);
  raw.close();
  const second = db.grants.issue('old', 'default', scope.revision, 'desktop', 60)!;
  db.deleteChatSession('old');
  db.createChatSession({ sessionId: 'old', ...owner, origin: 'tui' });
  assert.equal(db.grants.resolve(second.token, 'default'), null);
  assert.equal(db.grants.list('old').length, 0);
});

test('an empty child inherits the approved project across restart, rotation and recovery', t => {
  const dir = mkdtempSync(join(tmpdir(), 'child-project-'));
  const path = join(dir, 'sessions.sqlite');
  let db = new GoromboSessionDatabase(path);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const allocate = () => db.createChatSession({ ...owner, origin: 'tui' }).sessionId;
  const root = allocate();
  const message = (sessionId: string, projectId: string) => db.recordNormalizedMessageEvent({
    sessionId, event: normalizeWebApiMessage({ ...owner, connector: 'tui', projectId, text: 'hello' }),
  });
  message(root, 'alpha');
  const scope = db.grants.preview(root, 'default')!;
  const initial = db.grants.issue(root, 'default', scope.revision, 'owner', 60, ['create', 'decide', 'send'])!;
  const grant = db.grants.authorize(initial.token, 'default')!;
  const child = db.grants.create(grant, 'first', 'test', 'default', allocate)!;
  assert.ok(child);
  assert.equal(db.grants.create(grant, 'first', 'test', 'default', allocate), child);
  db.close();
  db = new GoromboSessionDatabase(path);
  assert.equal(db.grants.resolve(initial.token, 'default', child)?.projectId, 'alpha');
  assert.equal(db.grants.authorizeById(initial.grantId, 'changed', child)?.collection, scope.collection);
  assert.equal(db.grants.authorizeById(initial.grantId, 'default', allocate()), undefined);
  assert.equal(db.grants.authorize(initial.grantId, 'default', child), null);
  db.grants.revoke(root, initial.grantId);
  assert.equal(db.grants.authorizeById(initial.grantId, 'default', child), undefined);
  assert.equal(db.grants.create(grant, 'second', 'test', 'default', allocate), null);
  const next = db.grants.issue(root, 'changed', scope.revision, 'restored', 60, ['send'], true)!;
  assert.deepEqual(db.grants.authorizeById(next.grantId, 'changed', child)?.permissions, ['send']);
  message(child, 'alpha');
  assert.equal(db.grants.resolve(next.token, 'changed', child)?.collection, scope.collection);
  message(child, 'other');
  assert.equal(db.grants.authorizeById(next.grantId, 'changed', child), undefined);
  assert.equal(db.grants.resolve(next.token, 'changed', child), null);
});

test('failed desktop admission survives reopening without a Flue receipt or settlement', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'admission-'));
  const path = join(dir, 'sessions.sqlite');
  let db = new GoromboSessionDatabase(path);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const id = db.createChatSession({ ...owner, origin: 'tui' }).sessionId;
  const session = { id, projectId: 'default' };
  const event = normalizeWebApiMessage({ ...owner, connector: 'tui', text: 'test' });
  db.turns.reserve({ session: id, intent: randomUUID(), digest: 'digest', event: event.id,
    generation: 0, instance: id, grantId: 'test', submission: null, state: 'reserved', model: 'test' },
    () => db.recordNormalizedMessageEvent({ sessionId: id, event, deliveryKind: 'direct-agent' }));
  const read = async () => publicWindow(session, await loadSessionTranscriptPage({
    session, sessionDatabase: db, generations: [], snapshots: [], limit: 20,
  }), [], 0);
  const pending = await read();
  assert.equal(pending.exchanges[0]?.status, 'running');
  assert.ok(db.turns.transition(event.id, 'failed', 'reserved'));
  db.close();
  db = new GoromboSessionDatabase(path);
  const failed = await read();
  assert.equal(failed.exchanges[0]?.status, 'failed');
  assert.equal(failed.exchanges[0]?.assistant, undefined);
  assert.notEqual(failed.cursor, pending.cursor);
});

test('original event identity is mandatory and mixed projects fail closed', t => {
  const dir = mkdtempSync(join(tmpdir(), 'scope-'));
  const db = new GoromboSessionDatabase(join(dir, 'sessions.sqlite'));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  for (const origin of ['web', 'connector']) {
    const s = db.createChatSession({ ...owner, origin });
    assert.equal(db.grants.preview(s.sessionId, 'default'), null);
  }
  const s = db.createChatSession({ ...owner, origin: 'tui' });
  const add = (projectId: string) => db.recordNormalizedMessageEvent({
    event: normalizeWebApiMessage({ ...owner, connector: 'tui', projectId, text: 'test' }), sessionId: s.sessionId,
  });
  add('alpha');
  const scope = db.grants.preview(s.sessionId, 'default')!;
  assert.equal(scope.projectId, 'alpha');
  const grant = db.grants.issue(s.sessionId, 'default', scope.revision, 'viewer', 60)!;
  add('other');
  assert.equal(db.grants.preview(s.sessionId, 'default'), null);
  assert.equal(db.grants.resolve(grant.token, 'default'), null);
  const other = db.createChatSession({ ...owner, origin: 'tui' });
  db.recordNormalizedMessageEvent({ sessionId: other.sessionId,
    event: normalizeWebApiMessage({ ...owner, actorId: 'other', text: 'hidden', connector: 'tui' }) });
  assert.equal(db.grants.preview(other.sessionId, 'default'), null);
});

test('host grants require an exact owner scope and revocation takes effect even during history loads', async t => {
  const db = goromboPersistenceRuntime.sessionDatabase;
  const sessionId = 'grant-' + randomUUID();
  db.createChatSession({ sessionId, origin: 'tui', ...owner });
  t.after(() => db.deleteChatSession(sessionId));
  const app = new Hono();
  let release!: () => void;
  let started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  registerChatSessionRoutes(app, { loadConversationSnapshot: async ({ headers }) => {
    assert.equal(headers.get('authorization'), null);
    assert.equal(headers.get('x-api-secret'), host.API_SECRET);
    started();
    await gate;
    return null;
  } });
  app.get('/operator', requireApiSecret, c => c.text('sensitive'));
  const path = '/api/chat/sessions/' + sessionId + '/grants';
  const shared = '/api/shared/sessions';
  assert.equal((await app.request(path, {}, host)).status, 401);
  assert.equal((await app.request(path, { headers: { ...admin, 'x-forwarded-for': '192.0.2.5' } }, host)).status, 401);
  const review = await app.request(path, { headers: admin }, host);
  assert.equal(review.status, 200);
  const { scope } = await review.json();
  const issue = (extra: object) => app.request(path, { method: 'POST', headers: admin,
    body: JSON.stringify({ label: 'viewer', ttlSeconds: 60, revision: scope.revision, ...extra }) }, host);
  assert.equal((await issue({ actorId: 'other' })).status, 400);
  assert.equal((await issue({ ttlSeconds: 0 })).status, 400);
  assert.equal((await issue({ revision: '0'.repeat(64) })).status, 409);
  const issued = await issue({});
  assert.equal(issued.status, 201);
  const { token, grantId } = await issued.json();
  const headers = { authorization: 'Bearer ' + token };
  assert.equal((await app.request('/operator', { headers }, host)).status, 401);
  assert.equal((await app.request('/operator', { headers: { origin: 'http://example.test' } }, host)).status, 401);
  assert.equal((await app.request(shared, {}, host)).status, 401);
  assert.equal((await app.request(shared + '/missing', { headers }, host)).status, 404);
  const pending = app.request(shared + '/' + sessionId + '/transcript', { headers }, host);
  await entered;
  assert.equal((await app.request(path + '/' + grantId, { method: 'DELETE', headers: admin }, host)).status, 204);
  release();
  assert.equal((await pending).status, 404);
  assert.equal((await app.request(shared, { headers }, host)).status, 404);
});
