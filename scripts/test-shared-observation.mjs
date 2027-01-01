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
  const grant = async (session, ttlSeconds = 600) => {
    const { scope } = await request('GET', adminPath(session), 200, admin);
    const issued = await request('POST', adminPath(session), 201, admin,
      { revision: scope.revision, label: 'client-' + randomUUID(), ttlSeconds });
    return { key: { authorization: 'Bearer ' + issued.token }, grantId: issued.grantId };
  };
  const other = await create();
  const desktop = await grant(first);
  const mobile = await grant(first);
  const stranger = await grant(other);
  const rootPath = shared + '/' + first;
  const read = (suffix, code = 200, reader = desktop) => request('GET', rootPath + suffix, code, reader.key);
  const head = () => read('/observe?limit=2');
  const observe = (cursor, code = 200, reader) => read('/observe?limit=2&cursor=' + cursor, code, reader);
  const send = async (text, answer) => {
    reply = answer;
    const result = await request('POST', '/api/chat/events', 200, admin, { ...owner, session: first, text });
    assert.equal(result.session.id, first);
    if (text === '/compact') assert.equal(result.result.command.name, 'compact');
    else assert.equal(result.result.text, answer);
  };
  const revoke = reader => request('DELETE', adminPath(first) + '/' + reader.grantId, 204, admin);
  await read('/observe', 404, stranger);
  await read('/observe?projectId=other', 400);
  await read('/observe?cursor=invalid', 400);
  await request('GET', shared + '/missing/observe', 404, desktop.key);
  await request('GET', rootPath + '/observe', 401);
  const blank = await head();
  assert.deepEqual(blank.exchanges, []);
  await send('Check the replay', 'haha');
  const initial = await observe(blank.cursor);
  assert.equal(initial.exchanges[0].assistant.text, 'haha');
  assert.equal(initial.exchanges[0].assistant.model, 'Kimi K2.6 on RunPod');
  assert.equal(initial.session.id, first);
  const idle = Date.now();
  await observe(initial.cursor, 204);
  const idleMs = Date.now() - idle;
  assert.ok(idleMs >= 1800, 'idle observation returned too early: ' + idleMs);
  const short = await grant(first, 1);
  await observe(initial.cursor, 404, short);
  const timeline = { opened: new Date().toISOString() };
  const started = Date.now();
  const pending = observe(initial.cursor);
  await delay(200);
  let resume;
  pause = new Promise(done => { resume = done; });
  timeline.requested = new Date().toISOString();
  const turn = send('Show the next stage', 'Still in the original session.');
  try {
    const next = await pending;
    timeline.observed = new Date().toISOString();
    assert.equal(next.exchanges.at(-1).status, 'running');
    assert.equal(next.exchanges.at(-1).assistant, undefined);
    timeline.runningRendered = new Date().toISOString();
  } finally { resume(); }
  await turn;
  timeline.settled = new Date().toISOString();
  const latency = Date.now() - started;
  const second = await head();
  assert.equal(second.exchanges.length, 2);
  await send('What changed?', 'The gateway kept the session alive.');
  const third = await head();
  assert.ok(third.page.before);
  const oldPath = '/transcript?limit=2&before=' + encodeURIComponent(third.page.before);
  const old = await read(oldPath);
  assert.equal(old.cursor, undefined);
  assert.deepEqual(old.exchanges, initial.exchanges);
  const rotation = observe(third.cursor);
  await delay(200);
  await send('/compact', 'PRIVATE-CONTINUATION-' + id);
  assert.ok(!JSON.stringify(await rotation).includes('PRIVATE-CONTINUATION'));
  const rotated = await observe(third.cursor);
  assert.equal(rotated.generation, third.generation + 1);
  assert.equal(rotated.session.id, first);
  assert.ok(!JSON.stringify(rotated).includes('PRIVATE-CONTINUATION'));
  await send('Confirm continuity', 'The session is intact.');
  await send('Check the activity log', 'The viewer is read only.\n\n' +
    Array.from({ length: 35 }, (_, i) => 'Checkpoint ' + (i + 1) + '  ·  History available').join('\n') +
    '\n<img src="https://example.invalid/image"> [link](javascript:alert(1))');
  const latest = await observe(initial.cursor);
  assert.equal(latest.generation, rotated.generation);
  assert.equal(latest.exchanges.length, 2);
  assert.deepEqual((await read(oldPath)).exchanges, initial.exchanges);
  const full = await read('/transcript');
  assert.equal(full.exchanges.length, 5);
  assert.equal(new Set(full.exchanges.map(row => row.id)).size, 5);
  assert.doesNotMatch(JSON.stringify(full), /PRIVATE-CONTINUATION|instanceId|activities|submissionId|thinking/);
  timeline.recovered = new Date().toISOString();
  await stop();
  await start();
  assert.deepEqual((await read('/transcript')).exchanges, full.exchanges);
  const outstanding = observe(latest.cursor, 404, mobile);
  await delay(250);
  await revoke(mobile);
  await outstanding;
  await read('/observe', 404, mobile);
  assert.equal((await head()).cursor, latest.cursor);
  assert.equal(count(sessionDb, 'SELECT count(*) AS n FROM chat_sessions'), 2);
  assert.equal(count(flueDb, 'SELECT count(*) AS n FROM flue_agent_submissions'), 6);
  assert.equal(provider.requestCount(), 6);
  const result = { id, first, timeline, answerIds: full.exchanges.map(row => row.assistant.id),
    checkpoints: [initial.cursor, third.cursor, rotated.cursor, latest.cursor], port: ports[0], idleMs, latency, generations: [initial.generation, latest.generation],
    sessions: 2, exchanges: full.exchanges.length, submissions: 6, providerCalls: provider.requestCount(),
    observation: 'running and completed', expiry: 404, revocation: 404, separateGrant: 404,
    gatewayRestart: true, oldPage: true, staleCursor: true };
  console.log(JSON.stringify(result));
} finally {
  await stop();
  await provider.close();
  // A child helper can finish writing user state just after the gateway exits.
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
