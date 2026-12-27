// Private adapter for cmd/host's workbench mode. The desktop never invokes a system VPN.
import { spawn } from 'node:child_process';
import { isIPv4 } from 'node:net';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';

const port = (value) => Number.isInteger(value) && value > 0 && value <= 65535;

export function launchWorkbench(target, { host, tls, directory }, start = spawn) {
  const local = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(target);
  if (!local || !port(Number(local[1]))) throw Error('Expected a private Pi Kit gateway.');
  const request = { Port: Number(local[1]), WorkbenchTLS: resolve(tls) };
  const child = start(resolve(host), [], {
    env: { HOME: directory, USERPROFILE: directory, SystemRoot: process.env.SystemRoot,
      TEMP: directory, TMP: directory, TMPDIR: directory, PATH: process.env.PATH },
    stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
  });
  const exited = new Promise((done) => {
    child.once('error', () => done());
    child.once('exit', () => done());
  });
  let invitation;
  const lines = createInterface({ input: child.stdout });
  const ready = new Promise((done, reject) => {
    const fail = () => reject(Error('The private workbench could not enroll.'));
    const timer = setTimeout(fail, 45000);
    exited.then(() => { clearTimeout(timer); invitation = undefined; fail(); });
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    lines.once('line', (line) => {
      clearTimeout(timer);
      try {
        const value = JSON.parse(line);
        if (value.Workbench !== true || !port(value.Control) || !port(value.Relay) ||
            !isIPv4(value.Desktop) || typeof value.Code !== 'string' || !value.Code ||
            typeof value.Certificate !== 'string' || !value.Certificate) return fail();
        invitation = value;
        done();
      } catch { fail(); }
    });
    child.stdin.write(JSON.stringify(request) + '\n');
  });
  return {
    ready,
    exited,
    get invitation() { return invitation; },
    kill(signal) {
      invitation = undefined;
      if (signal === 'SIGKILL') child.kill();
      else if (child.stdin.writable) child.stdin.end('done\n');
    },
  };
}
