import { copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';
import { build } from 'esbuild';
import { createSanitizedRuntimeEnvironment } from './runtime-configuration-files.mjs';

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
  const ownerText = readFileSync(join(sourceRuntimeRoot, 'sim-one.config'), 'utf8');
  const owner = parseEnv(ownerText);
  const testModelCard = env.SIM_ONE_TEST_MODEL_CARD?.trim();
  if (testModelCard) {
    // A single-card test must never fall back to another provider.
    config.models = { primary: testModelCard };
  }
  const { configureRuntimeModels } = await loadRegistry(runtimeRoot);
  const { modelCandidates } = configureRuntimeModels(owner, { config });
  const childEnv = createSanitizedRuntimeEnvironment({ sourceRoot: sourceRuntimeRoot, env });
  delete childEnv.SIM_ONE_SERVER_PATH;
  delete childEnv.SIM_ONE_TUI_PATH;
  const testMode = !ratatui || env.GOROMBO_TEST_MODE === '1';
  for (const card of modelCandidates) {
    for (const name of Object.values(card.env ?? {}).flat()) {
      if (owner[name]?.trim()) {
        // Test mode skips file loading. Live product checks prove the file wins over the shell.
        childEnv[name] = testMode ? owner[name] : 'shell-value-must-not-win';
      }
    }
    if (ratatui && card.providerId === 'installed-codex') {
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
  const fixtureText = testMode
    ? ''
    : ownerText.replace(/^SIM_ONE_TUI_LOG_PATH=.*$/m, 'SIM_ONE_TUI_LOG_PATH=logs/sim-one-ratatui.jsonl');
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
