// WSL + Windows Android emulator. Run once per fresh debug installation.
import { execFileSync, fork, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID, createHash } from 'node:crypto';
import assert from 'node:assert/strict';

process.umask(0o077);
const [build, binary, adb, serial, scenario] = process.argv.slice(2);
assert(['first', 'second', 'parallel-reader'].includes(scenario));
assert.match(serial, /^emulator-\d+$/);
const app = 'com.gorombo.simone.pilot';
const device = (args, input) =>
  execFileSync(adb, ['-s', serial, ...args], {
    encoding: 'utf8',
    input,
    timeout: 15000,
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
const shell = (...args) => device(['shell', ...args]);
assert.equal(shell('getprop', 'ro.kernel.qemu'), '1');
assert.match(shell('pm', 'path', app), /^package:/);
assert.doesNotMatch(shell('pm', 'list', 'packages'), /com\.tailscale\.ipn/);
assert.equal(shell('pm', 'clear', app), 'Success');
const state = mkdtempSync(join(tmpdir(), 'sim-phone-'));
const work = join(state, '.gorombo');
const secret = randomUUID();
let host, gateway, revoke, base;
const ports = [];
async function request(path, method = 'GET', body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'x-api-secret': secret, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
    redirect: 'error',
  });
  if (!res.ok) throw Error('SIM-ONE ' + method + ' failed ' + res.status);
  if (res.status !== 204) return res.json();
}
async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, 'exit');
  if (child === host) child.stdin.end('stop\n');
  else child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  try {
    await exit;
  } finally {
    clearTimeout(timer);
  }
}
function screen() {
  return device(['exec-out', 'uiautomator', 'dump', '/dev/tty']);
}
async function until(check, seconds, message) {
  const deadline = Date.now() + seconds * 1000;
  do {
    const value = check();
    if (value) return value;
    await delay(400);
  } while (Date.now() < deadline);
  throw Error(message);
}
try {
  mkdirSync(join(work, 'db'), { recursive: true });
  mkdirSync(join(work, 'project'));
  symlinkSync(resolve(build, 'sim-one-alpha'), join(work, 'sim-one-alpha'));
  const config = JSON.parse(readFileSync(join(build, 'gorombo.config.json')));
  Object.assign(config.storage, {
    sessionDatabasePath: join(work, 'db/sessions.sqlite'),
    flueV2DatabasePath: join(work, 'db/flue-v2.sqlite'),
    flueDatabasePath: join(work, 'db/legacy.sqlite'),
    vectorStorePath: join(work, 'vector'),
  });
  writeFileSync(join(work, 'gorombo.config.json'), JSON.stringify(config));
  const runtimeSettings = join(work, 'sim-one.config');
  writeFileSync(runtimeSettings, [
    'API_SECRET=' + secret,
    'GOROMBO_WORKSPACE_ROOT=' + JSON.stringify(join(work, 'project')),
    'GOROMBO_BRAIN_API_KEY=fixture',
    'RUNPOD_API_KEY=fixture',
    'CODEX_BRAIN_LOCAL_API_KEY=fixture',
    'TELEGRAM_BOT_TOKEN=fixture',
    'TELEGRAM_WEBHOOK_SECRET_TOKEN=fixture',
    '',
  ].join('\n'), { mode: 0o600 });
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  await once(server, 'close');
  base = 'http://127.0.0.1:' + port;
  gateway = fork(new URL('../preview/gateway.mjs', import.meta.url), [], {
    cwd: work,
    execArgv: ['--env-file=' + runtimeSettings],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    env: {
      HOME: state,
      PATH: process.env.PATH,
      PORT: String(port),
      GOROMBO_TEST_MODE: '1',
      GOROMBO_RUNTIME_ROOT: work,
    },
  });
  const ready = await Promise.race([
    once(gateway, 'message').then(([m]) => m.ready),
    once(gateway, 'exit').then(() => false),
    delay(30000, false, { ref: false }),
  ]);
  assert(ready && (await request('/health')).ok);
  const create = async () =>
    (
      await request('/api/chat/sessions', 'POST', {
        connector: 'tui',
        actorId: 'local-tui',
        conversationId: 'local-tui',
        threadId: 'local-tui',
      })
    ).session.id;
  const ids = [await create(), await create()];
  const [id, second] = scenario === 'second' ? ids.reverse() : ids;
  assert.notEqual(id, second);
  const path = '/api/chat/sessions/' + id + '/grants';
  const { scope } = await request(path);
  const issued = await request(path, 'POST', {
    revision: scope.revision,
    label: 'Android emulator',
    ttlSeconds: 300,
  });
  revoke = path + '/' + encodeURIComponent(issued.grantId);
  const reader =
    scenario === 'parallel-reader'
      ? await request(path, 'POST', {
          revision: (await request(path)).scope.revision,
          label: 'Independent reader',
          ttlSeconds: 300,
        })
      : undefined;
  const shared = async (suffix = '') =>
    fetch(base + '/api/shared/sessions' + suffix, {
      headers: { authorization: 'Bearer ' + issued.token },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
  const listing = await (await shared()).json();
  assert.deepEqual(
    listing.sessions.map((x) => x.id),
    [id],
  );
  assert.deepEqual(listing.permissions, []);
  assert.equal((await shared('/' + second)).status, 404);
  assert.equal((await shared('/' + id)).status, 200);
  host = spawn(resolve(binary), [], {
    env: { HOME: state, PATH: process.env.PATH, TMPDIR: state },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const lines = createInterface({ input: host.stdout });
  const first = once(lines, 'line');
  const events = [];
  lines.on('line', (line) => {
    if (line === 'session-read' || line === 'grant-denied-404') events.push(line);
  });
  host.stdin.write(JSON.stringify({ Port: port, Token: issued.token, Session: id }) + '\n');
  const [line] = await Promise.race([
    first,
    once(host, 'exit').then(() => {
      throw Error('Host exited');
    }),
    delay(45000, [], { ref: false }),
  ]);
  const invite = JSON.parse(line);
  for (const p of [invite.Control, invite.Relay]) {
    assert(Number.isInteger(p) && p > 0 && p <= 65535);
    device(['reverse', '--no-rebind', 'tcp:' + p, 'tcp:' + p]);
    ports.push(p);
  }
  // Transfer only the synthetic invitation through the debug app's private stdin.
  // No ADB mapping for the app listener, gateway, owner secret or session grant.
  device(['shell', '-T', 'run-as ' + app + ' sh -c "mkdir -p files && cat > files/invitation"'], line);
  console.error('Isolated desktop and grant ready');
  shell('input', 'keyevent', 'KEYCODE_WAKEUP');
  shell('wm', 'dismiss-keyguard');
  shell('am', 'start', '-W', '-n', app + '/ai.soverius.pikit.remote.MainActivity');
  const button = await until(
    () => screen().match(/<node [^>]*Open a SIM-ONE Alpha computer[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/i),
    35,
    'Missing native Pi Kit pairing action',
  );
  const [, x, y, r, b] = button.map(Number);
  shell('input', 'tap', String((x + r) >> 1), String((y + b) >> 1));
  await until(
    () => screen().includes('Computer address or pairing link'),
    20,
    'Missing native Pi Kit pairing form',
  );
  console.error('Opened native Pi Kit pairing form');
  await until(
    () => {
      if (events.includes('session-read')) return true;
      if (!shell('pidof', app)) throw Error('Android process stopped');
      return false;
    },
    75,
    'No session received',
  );
  const received = await until(() => shell('run-as', app, 'cat', 'files/received'), 5, 'Missing receipt');
  assert(received === id);
  await request(revoke, 'DELETE');
  revoke = null;
  assert.equal((await shared('/' + id)).status, 404);
  const revoked = await shared();
  console.error('Revoked listing status', revoked.status);
  assert.equal(revoked.status, 404);
  if (reader) {
    const res = await fetch(base + '/api/shared/sessions/' + id, {
      headers: { authorization: 'Bearer ' + reader.token },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(res.status, 200);
    await request(path + '/' + encodeURIComponent(reader.grantId), 'DELETE');
  }
  shell('run-as', app, 'touch', 'files/revoked');
  await until(() => events.includes('grant-denied-404'), 15, 'Desktop did not confirm 404');
  await until(
    () => shell('run-as', app, 'sh', '-c', '"cat files/pilot-result 2>/dev/null || true"')
      === 'Session verified and access revoked',
    20,
    'Missing or incorrect debug pilot result',
  );
  assert.deepEqual(events, ['session-read', 'grant-denied-404']);
  console.log(
    JSON.stringify({
      scenario,
      gatewayAfterRevoke: revoked.status,
      otherSession: 404,
      independentReaderAfterRevoke: reader ? 200 : undefined,
      timestamp: new Date().toISOString(),
      sessionDigest: createHash('sha256').update(id).digest('hex'),
      certificateDigest: createHash('sha256').update(Buffer.from(invite.Certificate, 'base64')).digest('hex'),
      android: shell('getprop', 'ro.build.version.sdk'),
      abi: shell('getprop', 'ro.product.cpu.abi'),
      checks: [
        'Native Pi Kit pairing form opened',
        'bad invitation denied',
        'enrolled',
        'replay denied',
        'bad app proof denied',
        'one of two sessions read over tsnet HTTPS',
        'grant revoked at SIM-ONE',
        'same peer denied',
        'Debug pilot confirmed revocation in private result',
      ],
    }),
  );
} finally {
  try {
    if (revoke) await request(revoke, 'DELETE');
  } finally {
    try {
      for (const p of ports) device(['reverse', '--remove', 'tcp:' + p]);
    } finally {
      await stop(host);
      await stop(gateway);
      rmSync(state, { recursive: true, force: true });
    }
  }
}
