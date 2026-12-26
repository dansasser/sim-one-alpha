// Windows-only, dedicated disposable emulator and private debug host. No provider credentials.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { startPilot } from './pilot-host.mjs';

const [pi, build, host, tls, serial, scenario] = process.argv.slice(2);
assert.equal(process.platform, 'win32');
assert.match(process.env.SIM_ONE_LINUX_NODE, /^\//);
assert.match(build, /^\//);
assert.match(serial, /^emulator-\d+$/);
assert(['first', 'second', 'third'].includes(scenario));
const app = 'com.gorombo.simone.pilot';
const device = (args, input) => execFileSync('adb', ['-s', serial, ...args], {
  encoding: 'utf8', windowsHide: true, timeout: 20000, input, stdio: ['pipe', 'pipe', 'pipe'],
}).trim();
const shell = (...args) => device(['shell', ...args]);
assert.equal(shell('getprop', 'ro.kernel.qemu'), '1');
assert.equal(device(['emu', 'avd', 'name']).split(/\s/)[0], 'simone_pilot');
assert.match(shell('pm', 'path', app), /^package:/);
assert.doesNotMatch(shell('pm', 'list', 'packages'), /com\.tailscale\.ipn/);
assert.equal(shell('pm', 'clear', app), 'Success');
const state = mkdtempSync(join(tmpdir(), 'simone-mobile-'));
const secret = randomUUID();
const ports = [];
let server, pilot, transport, gateway, desktopRevoke;

async function api(path, method = 'GET', body, grant) {
  const res = await fetch(gateway + path, {
    method, headers: { 'content-type': 'application/json',
      ...(grant ? { authorization: 'Bearer ' + grant } : { 'x-api-secret': secret }) },
    body: body && JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw Error('SIM-ONE declined ' + method + ' (' + res.status + ')');
  if (res.status !== 204) return res.json();
}

async function until(check, reason, ms = 30000) {
  const deadline = Date.now() + ms;
  do {
    const found = await check();
    if (found) return found;
    await delay(350);
  } while (Date.now() < deadline);
  throw Error(reason);
}

async function start() {
  // The Linux gateway only listens on loopback. WSL's normal localhost forwarding serves Windows.
  server = spawn('wsl.exe', ['--', process.env.SIM_ONE_LINUX_NODE, 'clients/pi-kit/mobile/pilot-stdio.mjs', build], {
    cwd: fileURLToPath(new URL('../../../', import.meta.url)), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const gatewayLines = createInterface({ input: server.stdout });
  const first = once(gatewayLines, 'line');
  server.stdin.write(secret + '\n');
  const [ready] = await Promise.race([first, once(server, 'exit').then(() => []), delay(45000, [], { ref: false })]);
  assert(ready, 'Linux SIM-ONE fixture failed to start');
  const { port } = JSON.parse(ready);
  assert(Number.isInteger(port) && port > 0 && port <= 65535);
  gateway = 'http://127.0.0.1:' + port;
  await until(async () => {
    try { return (await (await fetch(gateway + '/health', { redirect: 'error', signal: AbortSignal.timeout(2000) })).json()).ok; }
    catch { return false; }
  }, 'No WSL loopback connection');
  const create = async () => (await api('/api/chat/sessions', 'POST', {
    connector: 'tui', actorId: 'local-tui', conversationId: 'local-tui', threadId: 'local-tui',
  })).session.id;
  const ids = [await create(), await create()];
  const [id, other] = scenario === 'second' ? ids.reverse() : ids;
  assert.notEqual(id, other);
  const path = '/api/chat/sessions/' + id + '/grants';
  const { scope } = await api(path);
  const desktop = await api(path, 'POST', {
    label: 'isolated desktop', revision: scope.revision, ttlSeconds: 600, permissions: ['send', 'stop', 'create'],
  });
  desktopRevoke = path + '/' + desktop.grantId;
  const shared = '/api/shared/sessions/' + id;
  const intent = randomUUID();
  await api(shared + '/turns', 'POST', { intent, text: 'Desktopcheck' }, desktop.token);
  await until(async () => {
    const { state } = await api(shared + '/turns/' + intent, 'GET', undefined, desktop.token);
    if (state === 'failed') throw Error('Desktop turn failed');
    return state === 'completed';
  }, 'No desktop reply');
  const selection = (await api(path)).scope;
  assert.equal(selection.collection, scope.collection);
  pilot = await startPilot({ root: pi, directory: state, owner: api, gateway, desktopGrant: desktop.token });
  console.error('Isolated desktop ready');
  transport = spawn(resolve(host), [], {
    env: { HOME: state, USERPROFILE: state, SystemRoot: process.env.SystemRoot, TEMP: state, TMP: state, PATH: process.env.PATH },
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  transport.stderr.on('data', () => {});
  const lines = createInterface({ input: transport.stdout });
  const invitation = once(lines, 'line');
  transport.stdin.write(JSON.stringify({ Port: Number(new URL(pilot.address).port), WorkbenchTLS: resolve(tls) }) + '\n');
  const [line] = await Promise.race([invitation, once(transport, 'exit').then(() => []), delay(45000, [], { ref: false })]);
  assert(line, 'Private transport failed to start');
  const inv = JSON.parse(line);
  assert(inv.Workbench);
  for (const p of [inv.Control, inv.Relay]) {
    assert(Number.isInteger(p) && p > 0 && p <= 65535);
    device(['reverse', '--no-rebind', 'tcp:' + p, 'tcp:' + p]);
    ports.push(p);
  }
  device(['shell', '-T', 'run-as ' + app + ' sh -c "mkdir -p files && cat > files/invitation"'], line);
  shell('input', 'keyevent', 'KEYCODE_WAKEUP');
  shell('wm', 'dismiss-keyguard');
  shell('am', 'start', '-W', '-n', app + '/ai.soverius.pikit.remote.MainActivity');
  const status = await until(() => shell('run-as', app, 'sh', '-c', '"cat files/pilot-result 2>/dev/null || true"'),
    'No embedded network receipt', 100000);
  assert.equal(status, 'Private workbench ready');
  console.error('Embedded workbench ready');
  return { id, scope: selection, desktop, path };
}

const layout = () => JSON.parse(execFileSync('android.exe', ['--no-metrics', 'layout', '--device=' + serial, '--flat'],
  { encoding: 'utf8', windowsHide: true, timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] }))
  .filter((win) => win.package === app).flatMap((win) => win.content);
const label = (node) => [node['content-desc'], node.text].filter(Boolean).join(' ');
const find = (pattern) => layout().find((node) => pattern.test(label(node)));
function tap(node) {
  const coords = JSON.parse(node.center);
  shell('input', 'tap', ...coords.map(String));
}
async function type(value) {
  const input = await until(() => layout().find((n) => n.class === 'android.widget.EditText'), 'No text input');
  tap(input);
  await until(() => layout().some((n) => n.class === 'android.widget.EditText' && n.state?.includes('FOCUSED')),
    'Input did not receive focus');
  try { shell('input', 'text', value); } catch { throw Error('Text entry failed.'); }
  if (value.startsWith('https://') && shell('dumpsys', 'input_method').includes('mInputShown=true'))
    shell('input', 'keyevent', 'KEYCODE_BACK');
}
async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, 'exit');
  if (child === transport) child.stdin.end('done\n');
  else child.stdin.end();
  const timer = setTimeout(() => child.kill(), 20000);
  try { await exit; } finally { clearTimeout(timer); }
}

try {
  const { id, scope, desktop, path } = await start();
  const { remote, shares } = pilot;
  const pairing = remote.beginPairing();
  tap(await until(() => find(/Open a SIM-ONE Alpha computer/), 'Missing direct pairing'));
  await type(pairing.url);
  tap(await until(() => find(/Open workbench/), 'Missing workbench'));
  tap(await until(() => find(/Request access/), 'Missing request control'));
  const deviceRequest = await until(() => remote.status().requests[0], 'Missing pairing request');
  await until(() => layout().some((node) => label(node).includes(deviceRequest.confirmationCode)), 'Code mismatch');
  remote.approve(deviceRequest.id);
  await until(() => remote.status().devices.some((d) => d.id === deviceRequest.id), 'Pairing failed');
  assert.equal(shares.authorize(deviceRequest.id), undefined);
  const receipt = await shares.share(deviceRequest.id, scope);
  console.error('Pairing approved and separate grant confirmed');
  await until(() => find(/Desktop marker/), 'Desktop transcript missing on phone', 75000);
  console.error('Desktop transcript visible on phone');
  await type('Phonecheck');
  console.error('Composer received input');
  tap(await until(() => {
    const send = find(/^Send( message)?$/i);
    return send && !send.disabled && send;
  }, 'No enabled send action'));
  console.error('Tapped send');
  await until(() => find(/Private phone reply/), 'Missing phone reply', 65000);
  const transcript = () => api('/api/shared/sessions/' + id + '/observe?limit=100', 'GET', undefined, desktop.token);
  const history = await transcript();
  assert.deepEqual(history.exchanges.map((row) => row.prompt?.text), ['Desktopcheck', 'Phonecheck']);
  assert.equal(history.exchanges.at(-1).assistant.text, 'Private phone reply');
  await remote.revoke(deviceRequest.id);
  assert((await api(path)).grants.find((grant) => grant.grantId === receipt.grantId).revokedAt);
  assert.equal((await transcript()).exchanges.at(-1).assistant.text, 'Private phone reply');
  console.log(JSON.stringify({ scenario, android: shell('getprop', 'ro.build.version.sdk'),
    paired: true, originalSession: true, phoneReply: true, revoked: true, desktopRetained: true }));
} finally {
  try {
    shell('am', 'force-stop', app);
    shell('pm', 'clear', app);
    for (const p of ports) device(['reverse', '--remove', 'tcp:' + p]);
  } finally {
    await stop(transport);
    try {
      await pilot?.close();
      if (desktopRevoke) await api(desktopRevoke, 'DELETE');
    } finally {
      await stop(server);
      rmSync(state, { recursive: true, force: true });
    }
  }
}
