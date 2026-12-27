// Run after typecheck:emit and build in an isolated Linux development checkout.
// Only the immutable built server tree is shared. Each invocation uses new private state.
// Add --cross-client for the independent card-switch and worker-continuity scenario.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { networkInterfaces } from 'node:os';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { startDeterministicChatProvider } from './deterministic-chat-provider.mjs';
import { PortableIndex } from '../.tmp/tsc/engine/rag/portable-index.js';

assert.deepEqual(Object.keys(networkInterfaces()), ['lo'], 'Use a loopback-only namespace for this test.');
const dir = mkdtempSync(resolve('.tmp/session-grant-test-'));
const root = join(dir, '.gorombo');
const id = randomUUID();
const owner = { connector: 'tui', actorId: 'local-tui', conversationId: 'local-tui', threadId: 'local-tui' };
const secret = randomUUID();
const admin = { 'x-api-secret': secret };
const handoff = process.argv.includes('--cross-client')
  ? await (await import('./shared-session-handoff.mjs')).createHandoff(id)
  : undefined;
const provider = handoff ?? await startDeterministicChatProvider({ reply: () => ({ role: 'assistant', content: 'answer-' + id }) });
let child;
let base;
const ports = [];
const sessionDb = join(root, 'db/sessions.sqlite');
const flueDb = join(root, 'db/flue-v2.sqlite');
const count = (file, sql) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare(sql).get().n; } finally { db.close(); }
};
async function request(method, path, status, headers = {}, data) {
  const res = await fetch(base + path, { method, headers: { ...headers, 'content-type': 'application/json' },
    ...(data ? { body: JSON.stringify(data) } : {}), signal: AbortSignal.timeout(45000) });
  assert.equal(res.status, status, method + ' ' + path + ' expected ' + status + ' received ' + res.status);
  if (path.includes('/grants') || path.includes('/shared/')) assert.match(res.headers.get('cache-control') ?? '', /no-store/);
  return res.status === 204 ? undefined : res.json();
}
async function start() {
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  listener.close();
  await once(listener, 'close');
  ports.push(port);
  base = 'http://127.0.0.1:' + port;
  child = spawn(process.execPath, [join(root, 'sim-one-alpha/server.mjs')], {
    cwd: root, stdio: ['ignore', 'inherit', 'inherit'],
    env: { HOME: dir, PATH: process.env.PATH, GOROMBO_RUNTIME_ROOT: root, GOROMBO_WORKSPACE_ROOT: join(root, 'project'),
      GOROMBO_TEST_MODE: '1', HOST: '127.0.0.1', PORT: String(port), API_SECRET: secret,
      RUNPOD_API_KEY: 'fixture', RUNPOD_CHAT_BASE_URL: provider.baseUrl, CODEX_BRAIN_LOCAL_API_URL: provider.baseUrl,
      CODEX_BRAIN_LOCAL_API_KEY: 'fixture', TELEGRAM_BOT_TOKEN: 'fixture', TELEGRAM_WEBHOOK_SECRET_TOKEN: 'fixture',
      ...handoff?.env },
  });
  for (let i = 0; i < 160; i++) {
    if (child.exitCode !== null) throw Error('gateway exited');
    try { if ((await request('GET', '/health', 200)).ok) return; } catch { /* wait for boot */ }
    await delay(125);
  }
  throw Error('Gateway timeout');
}
async function stop() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, 'exit');
  child.kill('SIGTERM');
  const kill = setTimeout(() => child.kill('SIGKILL'), 5000);
  try { await exit; } finally { clearTimeout(kill); }
}
try {
  mkdirSync(join(root, 'db'), { recursive: true, mode: 0o700 });
  mkdirSync(join(root, 'project'));
  execFileSync('cp', ['-al', resolve('.gorombo/sim-one-alpha'), root]);
  const config = JSON.parse(readFileSync('.gorombo/gorombo.config.json'));
  config.models.primary = handoff?.initial ?? 'kimi-k2-6-runpod';
  delete config.models.backup;
  config.storage = { ...config.storage, sessionDatabasePath: sessionDb, flueV2DatabasePath: flueDb,
    flueDatabasePath: join(root, 'db/legacy.sqlite'), vectorStorePath: join(root, 'vector') };
  writeFileSync(join(root, 'gorombo.config.json'), JSON.stringify(config));
  const store = new PortableIndex({ GOROMBO_RUNTIME_ROOT: root },
    createHash('sha256').update(JSON.stringify(['tui','local-tui','local-tui','default'])).digest('hex').slice(0,24));
  const doc = { id: 'a'.repeat(24), title: 'Observatory dome', text: 'The observatory dome is emerald green. ' + id,
    fingerprint: createHash('sha256').update(id).digest('hex'), metadata: { kind: 'local' } };
  assert.equal((await store.retain(doc)).dimensions, 384);
  assert.equal((await store.retain(doc)).status, 'duplicate');
  await start();
  if (handoff) {
    await handoff.verify({ request, admin, owner, config, root, start, stop, store, doc, count, sessionDb, flueDb });
  } else await verifyReaders(store, doc);
} finally {
  await stop();
  await provider.close();
  // A child helper can finish writing user state just after the gateway exits.
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

async function verifyReaders(store, doc) {
  const create = async () => (await request('POST', '/api/chat/sessions', 201, admin, owner)).session.id;
  const first = await create();
  const turn = await request('POST', '/api/chat/events', 200, admin, { ...owner, session: first, text: 'fixture ' + id });
  assert.equal(turn.session.id, first);
  assert.equal(turn.result.text, 'answer-' + id);
  const adminPath = session => '/api/chat/sessions/' + session + '/grants';
  const shared = '/api/shared/sessions';
  const read = (session, key, code = 200) => request('GET', shared + '/' + session + '/transcript', code, key);
  const search = (key, code = 200) => request('POST', shared + '/' + first + '/knowledge/search',
    code, key, { query: 'observatory dome' });
  const grant = async session => {
    const { scope } = await request('GET', adminPath(session), 200, admin);
    const issued = await request('POST', adminPath(session), 201, admin,
      { revision: scope.revision, label: 'client-' + randomUUID(), ttlSeconds: 600 });
    return { key: { authorization: 'Bearer ' + issued.token }, grantId: issued.grantId };
  };
  const original = async () => request('GET', '/api/chat/sessions/' + first + '/transcript?' + new URLSearchParams(owner), 200, admin);
  const before = await original();
  assert.equal(before.exchanges.length, 1);
  assert.equal(before.stream.instanceId, turn.stream.instanceId);
  assert.notEqual(before.stream.nextOffset, '-1');
  await stop();
  // Reopen a genuine pre-grant session with a populated history and pre-existing collection.
  await start();
  await request('GET', adminPath(first), 401);
  await request('GET', adminPath(first), 401, { ...admin, 'x-forwarded-for': '192.0.2.1' });
  await request('GET', shared, 401);
  const desktop = await grant(first);
  const backupReader = await grant(first);
  const other = await create();
  const phone = await grant(other);
  assert.deepEqual((await request('GET', shared, 200, desktop.key)).sessions.map(s => s.id), [first]);
  assert.equal((await request('GET', shared + '/' + other, 200, phone.key)).session.id, other);
  await request('GET', shared + '?projectId=unrelated', 400, desktop.key);
  await request('GET', shared + '/' + first + '/transcript?actorId=other', 400, desktop.key);
  await read(first, phone.key, 404);
  await read(other, desktop.key, 404);
  await read('missing', desktop.key, 404);
  await request('POST', '/api/chat/events', 401, desktop.key, { ...owner, text: 'blocked' });
  await request('GET', '/api/chat/sessions', 401, desktop.key);
  await search(phone.key, 404);
  const checkRead = async () => {
    const page = await read(first, desktop.key);
    assert.equal(page.session.id, first);
    assert.equal(page.exchanges.length, 1);
    assert.equal(page.exchanges[0].assistant.text, 'answer-' + id);
    assert.equal(page.exchanges[0].assistant.model, 'Kimi K2.6 on RunPod');
    assert.equal(page.exchanges[0].prompt.text, 'fixture ' + id);
    assert.equal(page.exchanges[0].activities, undefined);
    assert.equal(page.stream, undefined);
    const hits = (await search(desktop.key)).hits;
    assert.equal(hits.length, 1);
    assert.ok(hits[0].passage.includes(id));
  };
  await checkRead();
  await stop();
  await start();
  await checkRead();
  assert.equal((await store.remove(doc.id)).status, 'removed');
  assert.deepEqual((await search(desktop.key)).hits, []);
  await request('DELETE', adminPath(first) + '/' + desktop.grantId, 204, admin);
  await read(first, desktop.key, 404);
  await stop();
  await start();
  await read(first, desktop.key, 404);
  await search(desktop.key, 404);
  await read(other, phone.key);
  assert.equal((await read(first, backupReader.key)).exchanges[0].assistant.text, 'answer-' + id);
  assert.deepEqual((await original()).exchanges, before.exchanges);
  assert.equal(count(sessionDb, 'SELECT count(*) AS n FROM chat_sessions'), 2);
  assert.equal(count(sessionDb, 'SELECT count(*) AS n FROM normalized_message_events'), 1);
  assert.equal(count(flueDb, 'SELECT count(*) AS n FROM flue_agent_submissions'), 1);
  assert.equal(provider.requestCount(), 1);
  console.log(JSON.stringify({ id, ports, sessions: 2, submissions: 1, providerCalls: 1, onnxDimensions: 384,
    duplicate: 'ignored', recall: 'before and after restart', removed: true, revokedAfterRestart: true,
    originalTranscript: 'unchanged', secondReaderUnaffected: true, wrongGrant: 404, missingSession: 404, unauthorized: 401 }));
}
