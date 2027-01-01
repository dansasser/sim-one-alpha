import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { launchWorkbench } from './embedded-transport.mjs';

const target = 'http://127.0.0.1:4567';
const fixture = { host: 'fixture', tls: join(tmpdir(), 'tls'), directory: tmpdir() };
const invite = { Workbench: true, Desktop: '100.64.0.1', Code: 'fixture', Certificate: 'public', Control: 12, Relay: 34 };

function launch() {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  const process = launchWorkbench(target, fixture, (_file, args, options) => {
    assert.deepEqual(args, []);
    assert.equal(options.windowsHide, true);
    assert.deepEqual(options.stdio, ['pipe', 'pipe', 'ignore']);
    assert.deepEqual(Object.keys(options.env).sort(), ['HOME', 'PATH', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'USERPROFILE']);
    return child;
  });
  return { process, child };
}

test('the workbench helper only receives the private listener and test TLS directory', async () => {
  for (const invalid of ['https://127.0.0.1:1234', 'http://localhost:1234', 'http://0.0.0.0:1234',
    'http://127.0.0.1:0', 'http://127.0.0.1:65536', target + '/path']) {
    assert.throws(() => launchWorkbench(invalid, fixture, () => assert.fail('Unexpected launch')), /private Pi Kit/);
  }
  const { child, process } = launch();
  assert.deepEqual(JSON.parse(child.stdin.read().toString()), { Port: 4567, WorkbenchTLS: fixture.tls });
  child.stdout.write(JSON.stringify(invite) + '\n');
  await process.ready;
  assert.deepEqual(process.invitation, invite);
  process.kill('SIGINT');
  assert.equal(process.invitation, undefined);
  assert.equal(child.stdin.read().toString(), 'done\n');
  child.emit('exit');
  await process.exited;
});

test('an invalid or interrupted invitation never reports readiness or echoes process output', async () => {
  for (const answer of ['bad data', { ...invite, Workbench: false }, { ...invite, Relay: 0 }, undefined]) {
    const { child, process } = launch();
    if (answer) child.stdout.write(JSON.stringify(answer) + '\n');
    else child.emit('error', Error('private diagnostic'));
    child.emit('exit');
    await assert.rejects(process.ready, { message: 'The private workbench could not enroll.' });
    assert.equal(process.invitation, undefined);
  }
});

const host = process.env.SIM_ONE_EMBEDDED_HOST;
test('isolated tsnet workbench emits a private invitation and stops when the owner closes it',
  { skip: !host && 'Supply the disposable cmd/host build in a private network namespace.', timeout: 60000 }, async (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'simone-transport-test-'));
    const tls = join(directory, 'tls');
    let transport;
    t.after(async () => {
      if (transport) {
        transport.kill('SIGKILL');
        await transport.exited;
      }
      rmSync(directory, { recursive: true, force: true });
    });
    execFileSync(host, ['--prepare-tls', tls], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
    transport = launchWorkbench(target, { host, tls, directory });
    await transport.ready;
    assert.equal(transport.invitation.Workbench, true);
    assert.notEqual(transport.invitation.Control, transport.invitation.Relay);
    transport.kill('SIGINT');
    assert(await Promise.race([transport.exited.then(() => true), delay(8000, false, { ref: false })]));
    assert.equal(transport.invitation, undefined);
  });
