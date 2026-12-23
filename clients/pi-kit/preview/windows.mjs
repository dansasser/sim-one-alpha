// Off-line from the owner's conversations. This driver sees only its synthetic chat.
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { personalHome, profile } from '../profile.mjs';
import { prepareChat } from './connection.mjs';
import { verify } from './verify.mjs';

const pi = process.argv[2];
const { shortcut, activity, gateway, grant, folder, step, marker } = JSON.parse(readFileSync(0, 'utf8'));
await prepareChat(gateway, grant);
// Require the model in the isolated test build. Never download it or access a personal profile.
const home = activity === 'persistence' ? personalHome(join(folder, '..', 'test-data')) : undefined;
if (home && step === 1) {
  const source = join(pi, 'whistle.cact');
  if (createHash('sha256').update(readFileSync(source)).digest('hex') !==
      'b6e02f048568ac5d01a2042556c658061e699acbc0aa2a1439f52f3d461dffeb')
    throw Error('Use the pinned Whistle model for this test.');
  const models = join(home, 'data', 'models', 'whistle');
  mkdirSync(models, { recursive: true });
  copyFileSync(source, join(models, 'whistle.cact'));
  mkdirSync(join(home, 'agent'));
  writeFileSync(join(home, 'agent', 'computer-use.json'), JSON.stringify({ enabled: true }));
}
const desktop = profile(pi, gateway, grant, folder, false, shortcut, home);
try {
  await verify({ activity, pi, folder, step, marker, desktop });
} finally {
  desktop.detach();
}
