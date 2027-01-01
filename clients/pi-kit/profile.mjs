import { existsSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';

export function personalHome(local = process.env.LOCALAPPDATA) {
  if (!local) throw Error('Windows LOCALAPPDATA is required.');
  return join(local, 'Gorombo', 'SIM-ONE Alpha', 'desktop-v1');
}

// Keep Pi Kit's cache, default Pi profile and instance lock out of other applications.
// The gateway credential is never passed via argv, browser storage or a URL.
export function profile(pi, gateway, grant, workspace, trial = false, shortcut = false, persistentHome, ownerDecisions = false) {
  const cwd = resolve(pi);
  const executable = createRequire(join(cwd, 'package.json'))('electron');
  const home = persistentHome ?? mkdtempSync(join(tmpdir(), 'simone-pikit-'));
  const data = join(home, 'data');
  const project = resolve(workspace);
  mkdirSync(data, { recursive: true, mode: 0o700 });
  if (shortcut) {
    // Pi's saved negative decision applies to this private launch profile only.
    // Opening the chat never opts into loading workspace extensions or skills.
    const agent = join(home, 'agent');
    mkdirSync(agent, { recursive: true, mode: 0o700 });
    const trust = join(agent, 'trust.json');
    if (!existsSync(trust)) writeFileSync(trust, JSON.stringify({ [project]: false }), { flag: 'wx', mode: 0o600 });
  }
  const system = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|TEMP|TMP|TMPDIR|USERPROFILE|USERNAME|LOCALAPPDATA|APPDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMDATA|DISPLAY|WAYLAND_DISPLAY|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS|LD_LIBRARY_PATH|LANG|XAUTHORITY)$/i.test(
        key,
      ),
    ),
  );
  const launch = mkdtempSync(join(tmpdir(), 'simone-binding-'));
  const binding = join(launch, 'binding.json');
  writeFileSync(binding, JSON.stringify({ gateway, grant, cwd: project, ownerDecisions }), { mode: 0o600 });
  const env = {
    ...system,
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    PI_KIT_CWD: project,
    PI_KIT_DATA_DIR: data,
    PI_CODING_AGENT_DIR: join(home, 'agent'),
    PI_KIT_SKIP_ONBOARDING: '1',
    PI_KIT_SECRET_STORE: 'file:' + join(home, 'secrets.json'),
    PI_OFFLINE: '1',
    SIM_ONE_DESKTOP_BINDING: binding,
    PI_KIT_GH: 'none',
    ...(trial ? { PI_KIT_TRUSTED_CWDS: project } : {}),
  };
  return {
    cwd,
    home,
    env,
    executable,
    entry: join(cwd, 'dist/apps/desktop/main.cjs'),
    detach: () => rmSync(launch, { recursive: true, force: true }),
  };
}
