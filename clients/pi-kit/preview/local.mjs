// Local development launcher. The independent review uses the same path with fresh data.
import assert from 'node:assert/strict';
import { execFileSync, fork, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  openSync,
  closeSync,
  rmSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  symlinkSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { parseEnv } from 'node:util';
import { assertGatewaySelection, desktopSettings, gatewayCodexHome } from './settings.mjs';
import { readOnceAfterReset } from './connection.mjs';

process.umask(0o077);
const [baseArg, clientArg, winNode, mode] = process.argv.slice(2);
const activity = mode === '--check-activity' ? process.env.SIM_ONE_TEST_ACTIVITY : undefined;
if (mode === '--check-activity' && !['account', 'coding', 'research', 'stream'].includes(activity))
  throw Error('Set SIM_ONE_TEST_ACTIVITY to account, coding, research or stream.');
const verifyRename = mode === '--check-rename';
const persistence = mode === '--check-persistence';
const verifyLaunch = persistence || mode === '--check-launch' || verifyRename;
const shortcut = mode === '--astra' || verifyLaunch;
const gatewayCheck = mode === '--check-gateway';
const astraCheck = mode === '--check' || !!activity || verifyLaunch;
const check = gatewayCheck || astraCheck;
const astra = shortcut || astraCheck;
if (!baseArg || !clientArg || !winNode || (mode && !check && !shortcut))
  throw Error('Expected build, client and Windows Node paths.');
const base = realpathSync(baseArg);
const pi = gatewayCheck ? undefined : realpathSync(clientArg);
const stage = join(base, 'build');
const permissionsForChat = ['send', 'create', 'stop', 'rename', ...(!check ? ['decide'] : [])];
const state = check ? mkdtempSync(join(base, 'check-')) : join(base, 'local');
const work = join(state, '.gorombo');
const project = join(work, 'project');
const build = join(work, 'sim-one-alpha');
const folder = gatewayCheck ? undefined : join(pi, '..', check ? 'review-' + randomUUID() : 'desktop', 'SIM-ONE');
const win = (path) => execFileSync('wslpath', ['-w', path], { encoding: 'utf8' }).trim();
const owner = { connector: 'tui', actorId: 'local-tui', conversationId: 'local-tui', threadId: 'local-tui' };
const receipt = join(work, 'chat-id');
const config = JSON.parse(readFileSync(join(stage, 'gorombo.config.json'), 'utf8'));
const keyFile = process.env.SIM_ONE_OWNER_CONFIG || join(stage, 'sim-one.config');
if (!existsSync(keyFile)) throw Error('Set SIM_ONE_OWNER_CONFIG to your private sim-one.config file.');
const ownerSettings = parseEnv(readFileSync(keyFile, 'utf8'));
const { models, settings } = desktopSettings(config.models, ownerSettings, {
  astra, astraCheck, override: process.env.SIM_ONE_DESKTOP_MODEL,
});
config.models = models;
for (const dir of [work, project, join(work, 'db')]) mkdirSync(dir, { recursive: true });
if (folder) mkdirSync(folder, { recursive: true });
if (statSync(work).mode & 0o077) throw Error('The preview requires private local storage.');
if (!existsSync(build)) symlinkSync(join(stage, 'sim-one-alpha'), build, 'dir');
assert.equal(realpathSync(build), realpathSync(join(stage, 'sim-one-alpha')));
Object.assign(config.storage, {
  sessionDatabasePath: join(work, 'db/sessions.sqlite'),
  flueV2DatabasePath: join(work, 'db/flue-v2.sqlite'),
  flueDatabasePath: join(work, 'db/legacy.sqlite'),
  vectorStorePath: join(work, 'vector'),
});
writeFileSync(join(work, 'gorombo.config.json'), JSON.stringify(config));
const apiSecret = randomUUID();
const runtimeSettings = join(work, 'sim-one.config');
if (existsSync(runtimeSettings) && realpathSync(runtimeSettings) === realpathSync(keyFile)) {
  throw Error('Store the owner config outside the temporary gateway settings path.');
}
let gateway, server, client, revokedPath;
async function api(path, method = 'GET', payload, grant) {
  const signal = AbortSignal.timeout(15000);
  const send = () => request(path, method, payload, grant, signal);
  return method === 'GET' ? readOnceAfterReset(send, signal) : send();
}
async function request(path, method, payload, grant, signal) {
  const r = await fetch(gateway + path, {
    method,
    redirect: 'error',
    signal,
    headers: {
      'content-type': 'application/json',
      ...(grant ? { authorization: 'Bearer ' + grant } : { 'x-api-secret': apiSecret }),
    },
    body: payload && JSON.stringify(payload),
  });
  if (!r.ok) throw Error('The local gateway declined the ' + method + ' request (' + r.status + ').');
  if (r.status !== 204) return r.json();
}
async function start() {
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  listener.close();
  await once(listener, 'close');
  gateway = 'http://127.0.0.1:' + port;
  writeFileSync(
    runtimeSettings,
    [
      'API_SECRET=' + apiSecret,
      'GOROMBO_WORKSPACE_ROOT=' + JSON.stringify(project),
      ...settings,
      '',
    ].join('\n'),
    { mode: 0o600 },
  );
  const diagnostic = openSync(join(state, 'gateway.log'), 'a', 0o600);
  server = fork(new URL('./gateway.mjs', import.meta.url), [], {
    cwd: work,
    execArgv: ['--env-file=' + runtimeSettings],
    stdio: ['ignore', 'ignore', diagnostic, 'ipc'],
    env: {
      PATH: process.env.PATH,
      LANG: 'C.UTF-8',
      HOME: state,
      ...gatewayCodexHome(models, homedir(), process.env.CODEX_HOME),
      // Preserve the host's CLI identity while keeping preview data isolated.
      GH_CONFIG_DIR: process.env.GH_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'gh'),
      ...(process.env.DBUS_SESSION_BUS_ADDRESS && {
        DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
      }),
      ...(process.env.XDG_RUNTIME_DIR && { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR }),
      GOROMBO_RUNTIME_ROOT: work,
      GOROMBO_WORKSPACE_ROOT: project,
      PORT: String(port),
    },
  });
  closeSync(diagnostic);
  const ready = await Promise.race([
    once(server, 'message').then(([m]) => m?.ready),
    once(server, 'exit').then(() => false),
    wait(40000, false, { ref: false }),
  ]);
  if (!ready || !(await api('/health')).ok) throw Error('Local SIM-ONE did not start.');
}
async function stop() {
  try {
    if (revokedPath) await api(revokedPath, 'DELETE');
  } finally {
    revokedPath = undefined;
    rmSync(runtimeSettings, { force: true });
    if (server && server.exitCode === null && !server.signalCode) {
      const done = once(server, 'exit');
      const timeout = setTimeout(() => server.kill('SIGKILL'), 18000);
      server.kill('SIGTERM');
      try {
        await done;
      } finally {
        clearTimeout(timeout);
      }
    }
  }
}

async function run(step, marker) {
  await start();
  const id = existsSync(receipt)
    ? readFileSync(receipt, 'utf8').trim()
    : (await api('/api/chat/sessions', 'POST', owner)).session.id;
  assert.match(id, /^[\w-]+$/);
  const path = '/api/chat/sessions/' + id + '/grants';
  const { scope } = await api(path);
  assert.equal(scope.sessionId, id);
  if (!existsSync(receipt)) writeFileSync(receipt, id, { flag: 'wx' });
  if (!check && !shortcut) {
    console.log('SIM-ONE Alpha  |  Gorombo\n');
    console.log('Open this local chat and its existing child chats with Ollie using ' + models.primary + '?');
    console.log('Chat', id, '   Project', scope.projectId || 'local');
    console.log(
      'For up to 8 hours this app can read the chat, search its collection, start and rename chats, send and stop replies, and show actions for your approval.',
    );
    console.log('Collection', JSON.stringify(scope.collection));
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      if (
        (await prompt.question('Type open and press Enter to open this chat or press Enter alone to cancel. '))
          .trim()
          .toLowerCase() !== 'open'
      )
        return;
    } finally {
      prompt.close();
    }
  }
  const issued = await api(path, 'POST', {
    revision: scope.revision,
    label: 'SIM-ONE Alpha local chat',
    ttlSeconds: check ? 600 : 28800,
    permissions: permissionsForChat,
    ...((!check || persistence) && { restoreDesktopChildren: true }),
  });
  revokedPath = path + '/' + encodeURIComponent(issued.grantId);
  const shared = '/api/shared/sessions';
  const read = (p) => api(shared + p, 'GET', null, issued.token);
  if (persistence && step === 1)
    await api(shared, 'POST', { intent: randomUUID(), title: marker }, issued.token);
  const { sessions, permissions } = await read('');
  assert.equal(sessions[0]?.id, id);
  if (persistence) {
    assert.equal(sessions.length, 2);
    assert.equal(sessions[1].title, marker);
  } else if (check) assert.equal(sessions.length, 1);
  assert.deepEqual([...permissions].sort(), [...permissionsForChat].sort());
  const status = await read('/' + id + '/status');
  if (gatewayCheck || astra) assertGatewaySelection(models.primary, status);
  if (gatewayCheck) {
    assert.equal((await read('/' + id + '/observe?limit=5')).exchanges.length, 0);
    console.log('Verified a fresh desktop session with the gateway configured for', status.model);
    return;
  }
  if (!check && !shortcut) {
    console.log('Keep this window open while chatting. Quit SIM-ONE Alpha to end access.');
    console.log('Choose Trust once for this chat folder, then select the SIM-ONE conversation.');
    console.log(win(folder));
  }
  const input = { shortcut, activity: persistence ? 'persistence' : verifyRename ? 'rename' : activity, gateway, grant: issued.token, step, marker, folder: win(folder) };
  const entry = check ? 'windows.mjs' : '../preview.mjs';
  client = spawn(winNode, [win(join(import.meta.dirname, entry)), win(pi), win(dirname(folder))], {
    cwd: pi,
    stdio: ['pipe', 'inherit', 'inherit'],
    env: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
  });
  client.stdin.on('error', () => {});
  client.stdin.end(JSON.stringify(input));
  const [code] = await once(client, 'close');
  if (code !== 0) throw Error('Could not finish the desktop session.');
  if (check) {
    const rows = (await read('/' + id + '/observe?limit=5')).exchanges;
    if (verifyLaunch) {
      assert.equal(rows.length, 0);
      if (verifyRename) {
        assert.equal((await read('')).sessions[0]?.title, marker);
        console.log('Verified saved title against SIM-ONE after desktop launch', step);
        return;
      }
      console.log('Verified direct Astra launch with no user input or submitted messages.');
      return;
    }
    if (activity) {
      assert.equal(rows.length, 1);
      if (activity !== 'stream') assert.ok(rows[0].progress?.length, 'Missing public progress.');
      assert.ok(rows[0].assistant?.text?.includes(marker), 'Final reply is missing the verified result.');
      console.log('Verified one settled turn with public activity and the expected reply.');
      return;
    }
    const expected = [marker, 'AGAIN-' + marker].slice(0, step);
    assert.deepEqual(
      rows.map((r) => r.assistant?.text.trim()),
      expected,
    );
    console.log('Verified', step, 'reply count and text in SIM-ONE.');
  }
}
async function launch(step, marker) {
  try {
    await run(step, marker);
  } finally {
    await stop();
  }
}
const abort = async () => {
  client?.kill();
  try {
    await stop();
  } finally {
    process.exit(130);
  }
};
process.once('SIGINT', abort);
process.once('SIGTERM', abort);
if (gatewayCheck) {
  try {
    await launch(0);
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
} else if (persistence) {
  const marker = 'Saved ' + randomUUID().slice(0, 8);
  for (const step of [1, 2, 3]) await launch(step, marker);
} else if (verifyRename) {
  const marker = 'Session ' + randomUUID().slice(0, 8);
  await launch(1, marker);
  await launch(2, marker);
  console.log('Verified both titles across app and gateway restart.');
} else if (verifyLaunch) {
  await launch(0);
} else if (check) {
  if (activity) {
    const marker = process.env.SIM_ONE_TEST_EXPECTED;
    assert.ok(marker && marker.length < 160);
    await launch(1, marker);
    await launch(2, marker);
    console.log('Verified activity replay after independent app and gateway restart.');
  } else {
    const marker = 'BLUE-' + randomUUID().slice(0, 8);
    console.log('Proof folder', win(folder));
    await launch(1, marker);
    await launch(2, marker);
    console.log('Verified independent restart and chat recall.');
  }
} else {
  await launch();
}
