// One disposable Pi Kit 1.1.0 development host. No account, sidecar VPN, public listener or live profile.
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { MobileShares } from './mobile-shares.mjs';

export const origin = 'https://simone.fixture.ts.net';

// Only the private driver selects a transport. Nothing in the renderer can enable this pilot.
export async function startPilot({ root, directory, owner, gateway, desktopGrant, launch }) {
  if (typeof launch !== 'function') throw Error('An isolated pilot transport is required.');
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
        "export { createDesktopHost } from './apps/desktop/src/desktop-host';",
        "export { allocateEndpoint, launchForWatchdog, pingHealth, spawnBackend } from '@pi-kit/service-host';",
      ].join('\n'),
    },
    tsconfig: 'tsconfig.base.json', platform: 'node', format: 'cjs', target: 'node24', bundle: true, outfile: output,
  });
  const { createDesktopHost, allocateEndpoint, launchForWatchdog, pingHealth, spawnBackend } = require(output);
  const path = join(directory, 'binding.json');
  for (const name of ['project', 'home', 'agent', 'data']) mkdirSync(join(directory, name), { mode: 0o700 });
  const cwd = realpathSync(join(directory, 'project'));
  writeFileSync(path, JSON.stringify({ gateway, grant: desktopGrant, cwd }), { flag: 'wx', mode: 0o600 });
  const home = join(directory, 'home');
  const shares = new MobileShares(owner, () => remote.pilotDevices());
  const env = {
    PATH: process.env.PATH, HOME: home, TMPDIR: directory, LANG: 'en_US.UTF-8',
    ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot, USERPROFILE: home,
      TEMP: directory, TMP: directory, APPDATA: home, LOCALAPPDATA: home }),
    PI_CODING_AGENT_DIR: join(directory, 'agent'), PI_KIT_TRUSTED_CWDS: cwd,
    PI_KIT_SECRET_STORE: 'file:' + join(directory, 'secrets.json'), PI_KIT_SKIP_ONBOARDING: '1',
    PI_SKIP_VERSION_CHECK: '1', PI_OFFLINE: '1', PI_KIT_GH: 'none', PI_KIT_WORKTREE_ROOT: join(directory, 'worktrees'),
    ...shares.backendEnvironment(), SIM_ONE_DESKTOP_BINDING: path,
  };
  let address;
  const { host, remote } = createDesktopHost({
    entry: join(root, 'dist/apps/backend/main.js'), origin: 'app://pi-kit',
    dataDir: join(directory, 'data'), cwd, version: '1.1.0',
  }, {
    rendererRoot: join(root, 'dist/apps/renderer/browser'), allocate: allocateEndpoint,
    spawn: (endpoint, options) => spawnBackend(endpoint, { ...options, env, isolatedEnv: true }),
    launch: (start) => launchForWatchdog(start, 45000), ping: pingHealth,
    schedule: (fn, ms) => {
      const timer = setTimeout(fn, ms);
      timer.unref();
      return () => clearTimeout(timer);
    },
    now: Date.now, exit() {}, log() {}, output() {},
  }, {
    shares,
    launch(target) {
      address = target;
      return launch(target);
    },
  });
  async function close() {
    try {
      await remote.stop();
    } finally {
      await host.stop();
    }
  }
  try {
    await host.open();
    await host.start();
    const status = await remote.start(443);
    if (status.state !== 'serving' || status.url !== origin) throw Error('Embedded mobile access did not start.');
    return { get address() { return address; }, remote, backend: host.backend, shares, close };
  } catch (error) {
    await close();
    throw error;
  }
}
