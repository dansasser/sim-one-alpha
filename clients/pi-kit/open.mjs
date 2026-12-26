// Run on the trusted development host. The native host receives only its grant.
import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { profile } from './profile.mjs';

const [gateway, session, directory, workspace, ...flags] = process.argv.slice(2);
const allowed = ['--send', '--stop', '--create'];
if (
  !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(gateway ?? '') ||
  !/^[\w-]+$/.test(session ?? '') ||
  !directory ||
  !workspace ||
  flags.some((flag) => !allowed.includes(flag))
) {
  throw Error(
    'Usage: node open.mjs http://127.0.0.1:PORT SESSION PI_KIT_CHECKOUT LOCAL_FOLDER [--send] [--create] [--stop]',
  );
}
const secret = process.env.API_SECRET;
delete process.env.API_SECRET;
if (!secret) throw Error('Set API_SECRET for this command to the local gateway owner secret.');
await access(resolve(directory, 'dist/apps/desktop/main.cjs'));
const permissions = [...new Set(flags.map((flag) => flag.slice(2)))];
const url = gateway + '/api/chat/sessions/' + session + '/grants';
async function owner(method, suffix = '', body) {
  const res = await fetch(url + suffix, {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
    headers: { 'x-api-secret': secret, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  if (!res.ok)
    throw Error('Owner request failed (' + res.status + '). Check the gateway, secret and session.');
  if (res.status !== 204) return res.json();
}
const { scope, notice } = await owner('GET');
if (scope.sessionId !== session) throw Error('Unexpected session.');
console.log(
  JSON.stringify({ session, title: scope.title, project: scope.projectId, collection: scope.collection }),
);
console.log(notice);
console.log('Additional permissions for this desktop for up to 8 hours:', permissions.join(', ') || 'none');
if (permissions.includes('create')) console.log('This grant can also access the new sessions it creates.');
const prompt = createInterface({ input: process.stdin, output: process.stdout });
const answer = await prompt
  .question('Type share to open this session here, or press Enter to cancel: ')
  .finally(() => prompt.close());
if (answer !== 'share') process.exit(0);

let child, desktop;
let closing = false;
function stop() {
  closing = true;
  child?.kill('SIGTERM');
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
const grant = await owner('POST', '', {
  revision: scope.revision,
  label: 'Local desktop',
  ttlSeconds: 28800,
  permissions,
});
try {
  if (!closing) {
    desktop = profile(directory, gateway, grant.token, workspace);
    child = spawn(desktop.executable, [desktop.entry], {
      env: desktop.env,
      cwd: desktop.cwd,
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    const code = await new Promise((ok, fail) => {
      child.once('error', fail);
      child.once('close', ok);
    });
    if (code !== 0 && !closing) process.exitCode = 1;
  }
} finally {
  desktop?.detach();
  try {
    await owner('DELETE', '/' + encodeURIComponent(grant.grantId));
    console.log('Desktop grant revoked.');
  } catch {
    console.error('Revoke this grant at the gateway when available:', grant.grantId);
    process.exitCode = 1;
  }
}
