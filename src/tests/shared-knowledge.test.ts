import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';
import { registerChatSessionRoutes } from '../api/routes/chat-sessions.js';
import { normalizeWebApiMessage } from '../api/connectors/web-api.js';
import { goromboPersistenceRuntime } from '../db.js';
import { collectionId, PortableIndex } from '../engine/rag/portable-index.js';

test('shared knowledge uses the original on-disk key, excludes foreign collections and sees removals', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'knowledge-grant-'));
  const env = { GOROMBO_RUNTIME_ROOT: join(temp, '.gorombo'), API_SECRET: 'fixture' };
  const db = goromboPersistenceRuntime.sessionDatabase;
  const id = randomUUID();
  const identity = { actorId: randomUUID(), conversationId: 'local', projectId: 'observatory' };
  const event = normalizeWebApiMessage({ ...identity, connector: 'tui', text: 'dome' });
  db.createChatSession({ sessionId: id, origin: 'tui', ...identity });
  db.recordNormalizedMessageEvent({ event, sessionId: id });
  t.after(async () => {
    db.deleteNormalizedMessageEvent(event.id);
    db.deleteChatSession(id);
    await rm(temp, { force: true, recursive: true });
  });
  const scope = db.grants.preview(id, 'default')!;
  const oldKey = createHash('sha256').update(JSON.stringify(['tui', identity.actorId, 'local', 'observatory']))
    .digest('hex').slice(0, 24);
  assert.equal(scope.collection, oldKey);
  assert.equal(collectionId(event, env), oldKey);
  const original = new PortableIndex(env, oldKey);
  const document = { id: 'a'.repeat(24), text: 'The observatory dome is painted emerald green.',
    title: 'Observatory dome', fingerprint: 'e'.repeat(64), metadata: { kind: 'local', secretWorkerData: 'private' } };
  await original.retain(document);
  assert.equal((await original.retain(document)).status, 'duplicate');
  const foreign = new PortableIndex(env, collectionId({ ...event, context: { projectId: 'another' } }, env));
  await foreign.retain({ ...document, text: 'The observatory dome is red.' });
  const grant = db.grants.issue(id, 'default', scope.revision, 'desktop', 60)!;
  const app = new Hono();
  registerChatSessionRoutes(app);
  const search = (session: string = id, extra = {}) => app.request('/api/shared/sessions/' + session + '/knowledge/search', {
    method: 'POST', headers: { authorization: 'Bearer ' + grant.token },
    body: JSON.stringify({ query: 'observatory dome', ...extra }),
  }, env);
  assert.equal((await search(id, { projectId: 'another' })).status, 400);
  assert.equal((await search('unknown')).status, 404);
  const response = await search();
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.hits.length, 1);
  assert.match(result.hits[0].passage, /emerald green/);
  assert.doesNotMatch(JSON.stringify(result), /private|is red/);
  await original.remove(document.id);
  assert.deepEqual((await (await search()).json()).hits, []);
  db.grants.revoke(id, grant.grantId);
  assert.equal((await search()).status, 404);
});
