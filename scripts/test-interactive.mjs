// Run after typecheck:emit and build in an isolated Linux development checkout.
// Only the immutable built server tree is shared. Each invocation uses new private state.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { networkInterfaces } from 'node:os';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { startDeterministicChatProvider } from './deterministic-chat-provider.mjs';

assert.deepEqual(Object.keys(networkInterfaces()), ['lo'], 'Use a loopback-only namespace for this test.');
const dir = mkdtempSync(join(process.env.HOME, 'gateway-'));
const root = join(dir, '.gorombo');
const id = randomUUID();
const owner = { connector: 'tui', actorId: 'local-tui', conversationId: 'local-tui', threadId: 'local-tui' };
const secret = randomUUID();
const admin = { 'x-api-secret': secret };
let reply = 'haha';
let pause;
const provider = await startDeterministicChatProvider({
  beforeResponse: () => pause,
  reply: () => ({ role: 'assistant', content: reply }),
});
let passed = false;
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
  const listener = createServer().listen(ports[0] ?? 0, '127.0.0.1');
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
      CODEX_BRAIN_LOCAL_API_KEY: 'fixture', TELEGRAM_BOT_TOKEN: 'fixture', TELEGRAM_WEBHOOK_SECRET_TOKEN: 'fixture' },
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
let viewer;
try {
  mkdirSync(join(root, 'db'), { recursive: true, mode: 0o700 });
  mkdirSync(join(root, 'project'));
  execFileSync('cp', ['-al', resolve('.gorombo/sim-one-alpha'), root]);
  const config = JSON.parse(readFileSync('.gorombo/gorombo.config.json'));
  config.models.primary = 'kimi-k2-6-runpod';
  delete config.models.backup;
  config.storage = { ...config.storage, sessionDatabasePath: sessionDb, flueV2DatabasePath: flueDb,
    flueDatabasePath: join(root, 'db/legacy.sqlite'), vectorStorePath: join(root, 'vector') };
  writeFileSync(join(root, 'gorombo.config.json'), JSON.stringify(config));
  await start();
  const create = async () => (await request('POST', '/api/chat/sessions', 201, admin, owner)).session.id;
  const first = await create();
  const adminPath = session => '/api/chat/sessions/' + session + '/grants';
  const shared = '/api/shared/sessions';
  const grant = async (session, permissions = [], ttlSeconds = 600, restoreDesktopChildren = false) => {
    const { scope } = await request('GET', adminPath(session), 200, admin);
    const issued = await request('POST', adminPath(session), 201, admin,
      { revision: scope.revision, label: 'client-' + randomUUID(), permissions, ttlSeconds, ...(restoreDesktopChildren && { restoreDesktopChildren }) });
    return { key: { authorization: 'Bearer ' + issued.token }, grantId: issued.grantId };
  };
  const a = await grant(first, ['create','send','decide','stop','rename']);
  const b = await grant(first, ['send','decide']);
  const reader = await grant(first);
  const path = shared + '/' + first;
  const msg = { intent: randomUUID(), text: 'First task' };
  const post = (suffix, body, status, client = a) => request('POST', path + suffix, status, client.key, body);
  const send = (body, status, client) => post('/turns', body, status, client);
  const read = () => request('GET', path + '/status', 200, a.key);
  const waitIdle = async () => {
    for (let i = 0; i < 750; i++) {
      const view = await read();
      if (!view.active) return view;
      await delay(120);
    }
    throw Error('Session still busy.');
  };
  await send(msg, 403, reader);
  await send({ ...msg, actorId: 'other' }, 400);
  const createIntent = { intent: randomUUID(), title: 'Independent session' };
  const fresh = async () => (await request('POST', shared, 201, a.key, createIntent)).id;
  const second = await fresh();
  assert.equal(await fresh(), second);
  assert.equal((await request('GET', shared, 200, a.key)).sessions.length, 2);
  await request('GET', shared + '/' + second, 404, b.key);
  const revision = async (id, client = a) =>
    (await request('GET', shared + '/' + id, 200, client.key)).session.titleRevision;
  const rename = (id, title, status, client = a, titleRevision = 0) =>
    request('POST', shared + '/' + id + '/rename', status, client.key, { title, titleRevision });
  const otherEditor = await grant(first, ['rename']);
  const initial = await revision(first, otherEditor);
  assert.equal(Number.isSafeInteger(initial), true);
  await post('/rename', { title: 'No precondition' }, 400);
  await rename(first, 'Bad revision', 400, a, -1);
  await rename(first, '  Main chat  ', 200, a, initial);
  await rename(second, 'Child chat', 200, a, await revision(second));
  await rename(first, 'Stale title', 409, otherEditor, initial);
  const newer = await revision(first, otherEditor);
  assert.equal(newer, initial + 1);
  await rename(first, 'Temporary title', 200, otherEditor, newer);
  await rename(first, 'Main chat', 200, a, await revision(first));
  await rename(first, 'Stale after restoration', 409, otherEditor, newer);
  await request('DELETE', adminPath(first) + '/' + otherEditor.grantId, 204, admin);
  await rename(first, 'Denied', 403, reader);
  await rename(first, 'Denied', 403, b);
  await rename(first, 'Denied', 403, { key: {} });
  const limited = await grant(first, ['rename']);
  await rename(second, 'Wrong grant', 403, limited);
  await request('DELETE', adminPath(first) + '/' + limited.grantId, 204, admin);
  await rename(first, 'Revoked', 403, limited);
  await rename(first, '   ', 400);
  await rename(first, 'x'.repeat(81), 400);
  await post('/rename', { title: 'Mixed', pinned: true }, 400);
  const checkTitles = async () => {
    const { sessions } = await request('GET', shared, 200, a.key);
    assert.deepEqual(sessions.map(s => [s.id, s.title]), [[first, 'Main chat'], [second, 'Child chat']]);
    assert.equal((await request('GET', path, 200, reader.key)).session.title, 'Main chat');
  };
  await checkTitles();
  assert.equal(await fresh(), second);
  let release;
  pause = new Promise(done => { release = done; });
  try {
    const start = await send(msg, 202);
    assert.equal((await send(msg, 200)).receipt, start.receipt);
    await send({ ...msg, text: 'changed' }, 409);
    await send({ ...msg, intent: randomUUID() }, 409, b);
    await request('POST', '/api/chat/events', 409, admin, { ...owner, text: 'occupied', session: first });
    await request('POST', shared + '/' + second + '/turns', 202, a.key, { intent: randomUUID(), text: 'Parallel task' });
    for (let i = 0; provider.requestCount() < 2 && i < 100; i++) await delay(100);
    assert.equal(provider.requestCount(), 2);
    const cancel = { receipt: start.receipt, generation: start.generation, confirm: true };
    await post('/stop', cancel, 403, b);
    await post('/stop', { ...cancel, generation: 42 }, 409);
    await post('/stop', cancel, 202);
    assert.equal((await waitIdle()).last.state, 'stopped');
    await post('/stop', cancel, 409);
  } finally { release(); }
  reply = 'Settled answer';
  const repeat = { ...msg, intent: randomUUID() };
  const accepted = await send(repeat, 202);
  const completed = await waitIdle();
  assert.equal(completed.last.state, 'completed');
  assert.equal(completed.modelKey, 'kimi-k2-6-runpod');
  assert.equal(completed.last.model, 'Kimi K2.6 on RunPod');
  const settled = await request('GET', path + '/transcript', 200, a.key);
  const answered = settled.exchanges.find(exchange => exchange.prompt?.id === accepted.receipt);
  assert.equal(answered?.assistant?.model, 'Kimi K2.6 on RunPod');
  assert.equal((await send(repeat, 200)).receipt, accepted.receipt);
  const action = { id: randomUUID(), taskId: 'fixture', dedupeKey: 'test', actionType: 'file.edit', target: 'notes.md',
    summary: 'Update notes', risk: 'low', reason: 'fixture', createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now()+60000).toISOString(), metadata: { simOneEvent: accepted.receipt } };
  mkdirSync(join(root, 'approvals'), { recursive: true });
  writeFileSync(join(root,'approvals/approvals.json'), JSON.stringify([{ request: action, status: 'pending', updatedAt: action.createdAt }]));
  const card = (await read()).actions[0];
  assert.equal(card.id, action.id);
  const approve = { request: card.id, revision: card.revision, intent: randomUUID(), approved: true };
  await post('/decision', { ...approve, revision: 'stale' }, 409);
  await post('/decision', approve, 403, reader);
  const choices = [approve, { ...approve, intent: randomUUID(), approved: false }];
  const race = await Promise.all([a,b].map(async (client, i) => (await fetch(base + path + '/decision',
    { method:'POST', headers: { ...client.key,'content-type':'application/json' }, body: JSON.stringify(choices[i]) })).status));
  assert.deepEqual([...race].sort(), [200,409]);
  await stop();
  await start();
  await checkTitles();
  const won = race.indexOf(200);
  await post('/decision', choices[won], 200, [a,b][won]);
  assert.equal((await send(repeat, 200)).receipt, accepted.receipt);
  assert.equal((await read()).actions[0].status, won ? 'denied' : 'approved');
  assert.equal(count(flueDb, 'SELECT count(*) AS n FROM flue_agent_submissions'), 3);
  assert.equal(provider.requestCount(), 3);
  const interrupted = { intent: randomUUID(), text: 'Restart test' };
  let unblock;
  pause = new Promise(done => { unblock = done; });
  const admission = await send(interrupted, 202);
  const gone = once(child, 'exit');
  child.kill('SIGKILL');
  await gone;
  unblock();
  await start();
  assert.equal((await send(interrupted, 200)).receipt, admission.receipt);
  const recovered = await waitIdle();
  assert.equal(recovered.last.receipt, admission.receipt);
  assert.ok(['failed', 'completed'].includes(recovered.last.state));
  assert.equal(count(flueDb, 'SELECT count(*) AS n FROM flue_agent_submissions'), 4);
  const history = await request('GET', path + '/transcript', 200, a.key);
  assert.equal(history.exchanges.filter(row => row.prompt?.id === admission.receipt).length, 1);
  await request('DELETE', adminPath(first) + '/' + a.grantId, 204, admin);
  const restored = await grant(first, ['send'], 600, true);
  const inventory = async client => (await request('GET', shared, 200, client.key)).sessions.map(s => s.id);
  assert.deepEqual(await inventory(restored), [first, second]);
  assert.deepEqual(await inventory(await grant(first)), [first]);
  assert.deepEqual(await inventory(await grant(first, [], 600, true)), [first, second]);
  const other = await create();
  assert.deepEqual(await inventory(await grant(other, [], 600, true)), [other]);
  await request('GET', shared + '/' + second, 404, a.key);
  await rename(second, 'Denied', 403, restored);
  console.log(JSON.stringify({id, ports, submissions: 4, crashRecovery: recovered.last.state, calls: provider.requestCount(), race,
    independent: true, busy: 409, staleStop: 409, duplicateAfterRestart: true, cancellation: true }));
  passed = true;
} finally {
  await stop();
  await provider.close();
  // A child helper can finish writing user state just after the gateway exits.
  if (passed) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  else console.error('Private failed interactive fixture retained at', dir);
}
