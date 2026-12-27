// Use the built gateway tree and the pinned, patched Pi Kit in a private Linux staging root.
import { readFileSync, writeFileSync, mkdirSync, rmSync, mkdtempSync, openSync, existsSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';

import { parseEnv } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { desktopSettings } from '../clients/pi-kit/preview/settings.mjs';

process.umask(0o077);
const pi = resolve(process.env.PI_KIT);
const preview = process.argv.includes('--preview');

const base = resolve(process.env.HOME);
const dir = mkdtempSync(join(base, 'trial-'));
const root = join(dir, '.gorombo');
const id = randomUUID(),
  secret = randomUUID();
const trial = desktopSettings({}, parseEnv(readFileSync(process.env.SIM_ONE_OWNER_CONFIG, 'utf8')),
  { astra: true, astraCheck: true });
const owner = { connector: 'tui', actorId: 'local-tui', conversationId: 'local-tui', threadId: 'local-tui' };
const project = join(root, 'project');

const db = join(root, 'db');
for (const path of [project, db]) mkdirSync(path, { recursive: true });
const listener = createServer().listen(0, '127.0.0.1');
await once(listener, 'listening');
const port = listener.address().port;
listener.close();
await once(listener, 'close');
const gateway = 'http://127.0.0.1:' + port;
let server, grantPath, grant;
const env = {
  PATH: process.env.PATH,
  LANG: 'C.UTF-8',
  HOME: dir,
  ...(preview && {
    GH_CONFIG_DIR:
      process.env.GH_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'gh'),
  }),
};
const log = openSync(join(base, 'gateway.log'), 'w');
async function api(path, method = 'GET', payload, shared = false) {
  const response = await fetch(gateway + path, {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(25000),
    headers: {
      'content-type': 'application/json',
      ...(shared ? { authorization: 'Bearer ' + grant } : { 'x-api-secret': secret }),
    },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  assert.ok(response.ok, method + ' ' + path + ' HTTP ' + response.status);
  return response.status === 204 ? null : response.json();
}
async function boot() {
  const conf = join(root, 'sim-one.config');
  writeFileSync(conf, 'API_SECRET=' + secret + '\n' + trial.settings.join('\n') +
    '\nGOROMBO_WORKSPACE_ROOT=' + JSON.stringify(project) + '\n', {
    mode: 0o600,
  });
  server = spawn(process.execPath, ['--env-file=' + conf, join(root, 'sim-one-alpha/server.mjs')], {
    cwd: root,
    stdio: ['ignore', log, log],
    env: {
      ...env,
      GOROMBO_RUNTIME_ROOT: root,
      GOROMBO_WORKSPACE_ROOT: project,
      HOST: '127.0.0.1',
      PORT: String(port),
    },
  });
  for (let i = 0; i < 240; i++) {
    if (server.exitCode !== null) throw Error('Gateway exited');
    try {
      if ((await api('/health')).ok) return;
    } catch {}
    await delay(200);
  }
  throw Error('Gateway timeout');
}
async function shutdown() {
  if (!server || server.exitCode !== null || server.signalCode !== null) return;
  const done = once(server, 'exit');
  server.kill('SIGTERM');
  const kill = setTimeout(() => server.kill('SIGKILL'), 6000);
  try {
    await done;
  } finally {
    clearTimeout(kill);
  }
}
const windows = !!process.env.WINDOWS_NODE;
const platformPath = (path) =>
  windows ? execFileSync('wslpath', ['-w', path], { encoding: 'utf8' }).trim() : path;
const artifacts = resolve(process.env.TRIAL_OUTPUT || base);
mkdirSync(artifacts, { recursive: true });
async function launch(step, marker) {
  const command = process.env.WINDOWS_NODE || process.execPath;
  const client = spawn(
    command,
    [
      platformPath(resolve(process.env.SIM_ONE_SOURCE || '.', 'clients/pi-kit/trial.mjs')),
      platformPath(pi),
      platformPath(artifacts),
    ],
    { cwd: pi, stdio: ['pipe', 'inherit', 'inherit'], timeout: 195000 },
  );
  client.stdin.end(
    JSON.stringify({ step, marker, gateway, grant, remember: process.env.TRIAL_MEMORY === '1' }),
  );
  const [code] = await once(client, 'exit');
  assert.equal(code, 0, 'Pi Kit desktop trial failed');
  const identity = JSON.parse(readFileSync(join(artifacts, 'verified-' + step + '.json')));
  assert.ok(identity.window && identity.version && identity.exactReply && identity.step === step);
  return identity;
}
try {
  execFileSync('cp', ['-al', resolve('.gorombo/sim-one-alpha'), root]);
  const config = JSON.parse(readFileSync('.gorombo/gorombo.config.json'));
  config.models = trial.models;
  Object.assign(config.storage, {
    sessionDatabasePath: join(db, 'sessions.sqlite'),
    flueV2DatabasePath: join(db, 'flue-v2.sqlite'),
    flueDatabasePath: join(db, 'legacy.sqlite'),
    vectorStorePath: join(root, 'vector'),
  });
  writeFileSync(join(root, 'gorombo.config.json'), JSON.stringify(config));
  await boot();
  const first = (await api('/api/chat/sessions', 'POST', owner)).session.id;
  const path = '/api/chat/sessions/' + first + '/grants';
  const { scope } = await api(path);
  const issued = await api(path, 'POST', {
    label: preview ? 'Local desktop preview' : 'Electron trial',
    ttlSeconds: preview ? 28800 : 900,
    revision: scope.revision,
    permissions: ['send', 'create', 'stop'],
  });
  grantPath = path + '/' + issued.grantId;
  grant = issued.token;

  const shared = '/api/shared/sessions/' + first;
  const configured = await api(shared + '/status', 'GET', null, true);
  assert.equal(configured.modelKey, config.models.primary);
  assert.equal(configured.model, 'Astra on Gorombo Connect Brain');
  if (preview) {
    const script = resolve(process.env.SIM_ONE_SOURCE || '.', 'clients/pi-kit/preview.mjs');
    const child = spawn(
      process.env.WINDOWS_NODE || process.execPath,
      [platformPath(script), platformPath(pi), platformPath(artifacts)],
      { cwd: pi, stdio: ['pipe', 'inherit', 'inherit'] },
    );
    child.stdin.end(JSON.stringify({ gateway, grant }));
    const [code] = await once(child, 'exit');
    assert.equal(code, 0, 'Desktop preview closed abnormally');
  } else {
    const marker = 'ORBIT-' + id.slice(0, 8);
    const identity = await launch(1, marker);
    await shutdown();
    await boot();
    const reopened = await launch(2, marker);
    const inventory = await api('/api/shared/sessions', 'GET', null, true);
    assert.equal(inventory.sessions.length, 2);
    const second = inventory.sessions.find((session) => session.id !== first).id;
    assert.equal(
      (await api('/api/shared/sessions/' + second + '/observe?limit=10', 'GET', null, true)).exchanges.length,
      0,
    );
    const final = 'RECALL-' + marker;
    const history = (await api(shared + '/observe?limit=10', 'GET', null, true)).exchanges;
    assert.deepEqual(
      history.map((r) => r.assistant?.text.trim()),
      [marker, final],
    );
    assert.deepEqual(
      history.map((r) => r.assistant?.model),
      [configured.model, configured.model],
      'Both replies must record the selected Astra card, including after restart',
    );

    const sql = new DatabaseSync(join(db, 'flue-v2.sqlite'), { readOnly: true });
    const count = sql.prepare('SELECT COUNT(*) AS n FROM flue_agent_submissions').get().n;
    sql.close();
    assert.equal(count, 2);

    await api(grantPath, 'DELETE');
    grantPath = null;
    console.log(
      JSON.stringify({
        id,
        port,
        identity,
        reopened,
        model: config.models.primary,
        submissions: count,
        restored: true,
        exactRecall: true,
      }),
    );
  }
} finally {
  if (grantPath) await api(grantPath, 'DELETE').catch(() => {});
  rmSync(join(root, 'sim-one.config'), { force: true });

  await shutdown();
}
