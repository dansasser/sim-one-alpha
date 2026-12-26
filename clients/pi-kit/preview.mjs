// This desktop receives a scoped grant. Gateway and provider keys stay in Linux.
import { readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { prepareChat } from './preview/connection.mjs';
import { personalHome, profile } from './profile.mjs';

const { shortcut, gateway, grant } = JSON.parse(readFileSync(0, 'utf8'));
await prepareChat(gateway, grant);
const project = join(process.argv[3], 'SIM-ONE');
mkdirSync(project, { recursive: true });
const desktop = profile(process.argv[2], gateway, grant, project, false, shortcut, personalHome(), true);
try {
  const child = spawn(desktop.executable, [desktop.entry], {
    env: desktop.env,
    cwd: desktop.cwd,
    stdio: 'ignore',
  });
  const [code] = await once(child, 'exit');
  process.exitCode = code ?? 1;
} finally {
  desktop.detach();
}
