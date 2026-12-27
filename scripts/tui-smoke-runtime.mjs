import { copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';
import { build } from 'esbuild';

// Keep launch and terminal settings without inheriting unrelated shell credentials.
const hostSettings = [
  'PATH', 'PATHEXT', 'SystemRoot', 'ComSpec', 'HOME', 'USERPROFILE', 'USER',
  'SHELL', 'NVM_DIR', 'TMPDIR', 'TEMP', 'TMP', 'TERM', 'COLORTERM', 'LANG', 'LC_ALL',
  'LOCALAPPDATA', 'APPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
];

// Use the checkout's registry even when test:tui runs without a recent test:unit emit.
// Keep this short-lived module under the fixture's .gorombo for runtime-root resolution.
async function loadRegistry(runtimeRoot) {
  const outfile = join(runtimeRoot, 'smoke-registry.mjs');
  await build({
    entryPoints: [fileURLToPath(new URL('../src/core/models/registry.ts', import.meta.url))],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile,
  });
  try {
    return await import(pathToFileURL(outfile).href);
  } finally {
    rmSync(outfile, { force: true });
  }
}

export async function stageTuiSmokeRuntime({
  sourceRuntimeRoot,
  runtimeRoot,
  port,
  ratatui = false,
  env = process.env,
}) {
  // Fail if the destination already exists, even when passed the source by mistake.
  mkdirSync(runtimeRoot);
  const config = JSON.parse(readFileSync(join(sourceRuntimeRoot, 'gorombo.config.json'), 'utf8'));
  const owner = parseEnv(readFileSync(join(sourceRuntimeRoot, 'sim-one.config'), 'utf8'));
  const testModelCard = env.SIM_ONE_TEST_MODEL_CARD?.trim();
  if (testModelCard) {
    // A single-card test must never fall back to another provider.
    config.models = { primary: testModelCard };
  }
  const { configureRuntimeModels } = await loadRegistry(runtimeRoot);
  const { modelCandidates } = configureRuntimeModels(owner, { config });
  const childEnv = {};
  for (const key of hostSettings) {
    if (env[key] !== undefined) childEnv[key] = env[key];
  }
  const testMode = !ratatui || env.GOROMBO_TEST_MODE === '1';
  const fileValues = testMode ? {} : { SIM_ONE_TUI_LOG_PATH: 'logs/sim-one-ratatui.jsonl' };
  for (const card of modelCandidates) {
    for (const names of Object.values(card.env ?? {})) {
      const name = [names].flat().find(key => owner[key]?.trim());
      if (!name) continue;
      // Test mode skips file loading. Live product checks prove the file wins over the shell.
      childEnv[name] = testMode ? owner[name] : 'shell-value-must-not-win';
      if (!testMode) fileValues[name] = owner[name];
    }
    if (card.providerId === 'installed-codex' && (ratatui || env.CODEX_HOME)) {
      // The product smoke substitutes a synthetic HOME. Leave login handling to Codex.
      childEnv.CODEX_HOME = env.CODEX_HOME || join(homedir(), '.codex');
    }
  }
  childEnv.GOROMBO_RUNTIME_ROOT = runtimeRoot;
  if (testMode) childEnv.GOROMBO_TEST_MODE = '1';

  config.gateway = { ...config.gateway, port };
  config.storage = {
    flueV2DatabasePath: 'db/flue-v2.sqlite',
    flueDatabasePath: 'db/flue.sqlite',
    sessionDatabasePath: 'db/sessions.sqlite',
    vectorStorePath: 'vector',
  };
  writeFileSync(join(runtimeRoot, 'gorombo.config.json'), JSON.stringify(config, null, 2) + '\n');
  copyFileSync(join(sourceRuntimeRoot, 'sim-one.config.example'), join(runtimeRoot, 'sim-one.config.example'));
  const fixtureText = Object.entries(fileValues)
    .map(([name, value]) => name + '=' + JSON.stringify(value) + '\n')
    .join('');
  const parsed = parseEnv(fixtureText);
  if (Object.keys(parsed).length !== Object.keys(fileValues).length ||
      Object.entries(fileValues).some(([name, value]) => parsed[name] !== value)) {
    throw new Error('Unable to preserve the selected TUI smoke settings in sim-one.config.');
  }
  writeFileSync(join(runtimeRoot, 'sim-one.config'), fixtureText, { mode: 0o600 });

  const directories = ['sim-one-alpha', 'sim-one-cli'];
  if (ratatui) directories.push('sim-one-ratatui');
  for (const directory of directories) {
    cpSync(join(sourceRuntimeRoot, directory), join(runtimeRoot, directory), {
      recursive: true, verbatimSymlinks: true,
    });
  }
  return { childEnv, testModelCard };
}
