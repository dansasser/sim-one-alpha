// One disposable Pi Kit 1.1.0 development host. No account, sidecar VPN, public listener or live profile.
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { MobileShares } from './mobile-shares.mjs';

export const origin = 'https://simone.fixture.ts.net';

export async function startPilot({ root, directory, owner, gateway, desktopGrant }) {
  root = resolve(root);
  const pin = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
  if (pin !== '3eca54c859bb0b4de4f381ce4ccb8cc271a1182d' ||
      !readFileSync(join(root, 'libs/shared/service-host/src/remote-gateway.ts'), 'utf8').includes('this.options.simOne'))
    throw Error('Expected a staged Pi Kit 1.1.0 mobile host');
  const require = createRequire(join(root, 'package.json'));
  const output = join(directory, 'pi-host.cjs');
  require('esbuild').buildSync({
    absWorkingDir: root,
    stdin: {
      resolveDir: root, loader: 'ts',
      contents: [
        "export { RemoteGateway } from './libs/shared/service-host/src/remote-gateway';",
        "export { RemoteAccessStores } from './libs/shared/service-host/src/remote-access-store';",
        "export { startBackend } from './e2e/support/instance';",
      ].join('\n'),
    },
    platform: 'node', format: 'cjs', target: 'node24', bundle: true, outfile: output,
  });
  const { RemoteGateway, RemoteAccessStores, startBackend } = require(output);
  const path = join(directory, 'binding.json');
  mkdirSync(join(directory, 'project'));
  const cwd = realpathSync(join(directory, 'project'));
  writeFileSync(path, JSON.stringify({ gateway, grant: desktopGrant, cwd }), { flag: 'wx', mode: 0o600 });
  let remote;
  const shares = new MobileShares(owner, () => remote.status().devices);
  const backend = await startBackend({ root, directory, env: {
    ...shares.backendEnvironment(), PI_KIT_DESKTOP: '1', SIM_ONE_DESKTOP_BINDING: path,
    ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot, USERPROFILE: join(directory, 'home'),
      TEMP: directory, TMP: directory, APPDATA: join(directory, 'home'), LOCALAPPDATA: join(directory, 'home') }),
  } });
  const endpoint = () => ({ url: backend.url, token: backend.token });
  const store = new RemoteAccessStores(endpoint);
  remote = new RemoteGateway({
    rendererRoot: join(root, 'dist/apps/renderer/browser'), backend: endpoint, simOne: shares,
    publicOrigin: origin, grants: store.grants, cookieScope: store.cookieScope,
  });
  async function close() {
    try {
      await remote.close();
    } finally {
      try { await shares.close(); } finally { await backend.stop(); }
    }
  }
  try {
    const address = await remote.listen();
    return { address, remote, backend, shares, close };
  } catch (error) {
    await close();
    throw error;
  }
}
