import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  copyRuntimeEnvironmentFiles,
  createSanitizedRuntimeEnvironment,
  deprecatedRuntimeEnvironmentAliases,
  loadScriptRuntimeEnvironment,
  selectFlueRuntimeEnvironmentFile,
} from './runtime-configuration-files.mjs';

test('local runtime copy always ships the example and copies owner config mode 0600', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'sim-one-config-copy-'));
  const sourceRoot = join(fixture, 'source');
  const runtimeRoot = join(fixture, '.gorombo');

  try {
    mkdirSync(sourceRoot, { recursive: true });
    writeFileSync(join(sourceRoot, 'sim-one.config.example'), 'API_SECRET=\n');
    writeFileSync(join(sourceRoot, 'sim-one.config'), 'API_SECRET=owner\n', {
      mode: 0o644,
    });

    const result = copyRuntimeEnvironmentFiles({ sourceRoot, runtimeRoot });

    assert.deepEqual(result, { exampleCopied: true, ownerCopied: true });
    assert.equal(
      readFileSync(join(runtimeRoot, 'sim-one.config.example'), 'utf8'),
      'API_SECRET=\n',
    );
    assert.equal(
      readFileSync(join(runtimeRoot, 'sim-one.config'), 'utf8'),
      'API_SECRET=owner\n',
    );
    assert.equal(statSync(join(runtimeRoot, 'sim-one.config')).mode & 0o777, 0o600);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('local runtime copy removes a stale owner file when source owner config is absent', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'sim-one-config-copy-'));
  const sourceRoot = join(fixture, 'source');
  const runtimeRoot = join(fixture, '.gorombo');

  try {
    mkdirSync(sourceRoot, { recursive: true });
    mkdirSync(runtimeRoot, { recursive: true });
    writeFileSync(join(sourceRoot, 'sim-one.config.example'), 'API_SECRET=\n');
    writeFileSync(join(runtimeRoot, 'sim-one.config'), 'API_SECRET=stale\n');

    const result = copyRuntimeEnvironmentFiles({ sourceRoot, runtimeRoot });

    assert.deepEqual(result, { exampleCopied: true, ownerCopied: false });
    assert.equal(existsSync(join(runtimeRoot, 'sim-one.config')), false);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('Flue invocation strips registered shell values and selects only canonical files', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'sim-one-config-flue-'));
  const sourceRoot = join(fixture, 'source');
  const examplePath = join(sourceRoot, 'sim-one.config.example');
  const ownerPath = join(sourceRoot, 'sim-one.config');

  try {
    mkdirSync(sourceRoot, { recursive: true });
    writeFileSync(
      examplePath,
      'OLLAMA_API_KEY=\nGOROMBO_WORKSPACE_ROOT=\n',
    );

    assert.equal(
      selectFlueRuntimeEnvironmentFile({ sourceRoot, allowExample: true }),
      examplePath,
    );
    assert.throws(
      () =>
        selectFlueRuntimeEnvironmentFile({
          sourceRoot,
          allowExample: false,
        }),
      /sim-one\.config/,
    );

    writeFileSync(ownerPath, 'OLLAMA_API_KEY=owner\n', { mode: 0o600 });
    assert.equal(
      selectFlueRuntimeEnvironmentFile({ sourceRoot, allowExample: false }),
      ownerPath,
    );

    const sanitized = createSanitizedRuntimeEnvironment({
      sourceRoot,
      env: {
        OLLAMA_API_KEY: 'shell-secret',
        GOROMBO_WORKSPACE_ROOT: 'shell-workspace',
        GOROMBO_CAPABILITY_DIR: 'shell-capabilities',
        GOROMBO_TEST_MODE: '1',
        PATH: '/test/bin',
      },
    });
    assert.equal(sanitized.OLLAMA_API_KEY, undefined);
    assert.equal(sanitized.GOROMBO_WORKSPACE_ROOT, undefined);
    assert.equal(sanitized.GOROMBO_CAPABILITY_DIR, undefined);
    assert.equal(sanitized.GOROMBO_TEST_MODE, '1');
    assert.equal(sanitized.PATH, '/test/bin');
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('source scripts replace registered shell settings from sim-one.config', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'sim-one-config-script-'));
  const sourceRoot = join(fixture, 'source');
  const env = {
    API_SECRET: 'shell-secret',
    GOROMBO_PROTOCOL_DB_PATH: 'shell.sqlite',
    GOROMBO_CAPABILITY_DIR: 'shell-capabilities',
    PATH: '/test/bin',
  };

  try {
    mkdirSync(sourceRoot, { recursive: true });
    writeFileSync(
      join(sourceRoot, 'sim-one.config.example'),
      'API_SECRET=\nGOROMBO_PROTOCOL_DB_PATH=\n',
    );
    writeFileSync(
      join(sourceRoot, 'sim-one.config'),
      'API_SECRET=file-secret\nGOROMBO_PROTOCOL_DB_PATH=db/protocols.sqlite\n',
      { mode: 0o600 },
    );

    const result = loadScriptRuntimeEnvironment({ sourceRoot, env });
    assert.deepEqual(result.configuredKeys, [
      'API_SECRET',
      'GOROMBO_PROTOCOL_DB_PATH',
    ]);
    assert.equal(env.API_SECRET, 'file-secret');
    assert.equal(env.GOROMBO_PROTOCOL_DB_PATH, 'db/protocols.sqlite');
    assert.equal(env.GOROMBO_CAPABILITY_DIR, undefined);
    assert.equal(env.PATH, '/test/bin');

    writeFileSync(
      join(sourceRoot, 'sim-one.config'),
      'UNKNOWN_OWNER_KEY=hidden\n',
      { mode: 0o600 },
    );
    assert.throws(
      () => loadScriptRuntimeEnvironment({ sourceRoot, env }),
      /UNKNOWN_OWNER_KEY/,
    );
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('CI runs terminal checks with a private fixture file and local providers on every PR', () => {
  const workflow = readFileSync(resolve('.github/workflows/ci.yml'), 'utf8').replaceAll('\r\n', '\n');
  const productSmoke = readFileSync(
    resolve('scripts/test-ratatui-product.mjs'),
    'utf8',
  ).replaceAll('\r\n', '\n');
  const ratatuiStep = workflow.match(
    /      - name: Ratatui TUI product smoke\n[\s\S]*?(?=\n      - name: )/,
  )?.[0];
  const runtimeConfigStep = workflow.match(
    /      - name: Configure deterministic product tests without provider secrets\n[\s\S]*?(?=\n      - name: )/,
  )?.[0];
  const tuiEndToEndStep = workflow.match(
    /      - name: TUI end-to-end test\n[\s\S]*?(?=\n      - name: )/,
  )?.[0];
  const telegramProductStep = workflow.match(
    /      - name: Telegram product smoke\n[\s\S]*?(?=\n      - name: )/,
  )?.[0];

  assert.match(workflow, /- name: Install Coding Worker shell sandbox/);
  assert.match(
    workflow,
    /sudo apt-get install --yes apparmor-profiles bubblewrap/,
  );
  assert.match(workflow, /bwrap-userns-restrict/);
  assert.match(
    workflow,
    /\/usr\/bin\/bwrap --ro-bind \/ \/ --unshare-all --share-net -- \/bin\/true/,
  );
  assert.ok(runtimeConfigStep, 'CI runtime configuration step is missing');
  assert.doesNotMatch(workflow, /secrets\s*[.\[]\s*['"]?(?:OLLAMA|RUN_?POD|GOROMBO_|CODEX_BRAIN)/i);
  assert.match(runtimeConfigStep, /umask 077[\s\S]+> sim-one\.config/);
  assert.match(runtimeConfigStep, /echo OLLAMA_API_KEY=ci-ollama-fixture\s/);
  assert.match(runtimeConfigStep, /echo RUNPOD_API_KEY=ci-runpod-fixture\s/);
  assert.ok(ratatuiStep, 'Ratatui product smoke step is missing');
  assert.ok(tuiEndToEndStep, 'TUI end-to-end step is missing');
  assert.ok(telegramProductStep, 'Telegram product smoke step is missing');
  assert.match(telegramProductStep, /pnpm run test:telegram-product/);
  assert.match(telegramProductStep, /GOROMBO_TEST_MODE: '1'/);
  for (const step of [runtimeConfigStep, ratatuiStep, tuiEndToEndStep]) {
    assert.doesNotMatch(step, /^\s*if:|\bsecrets\s*[.\[]/m);
  }
  for (const step of [ratatuiStep, tuiEndToEndStep]) {
    assert.match(step, /GOROMBO_TEST_MODE: '1'/);
    assert.match(step, /SIM_ONE_TEST_MODEL_CARD: kimi-k2-6-runpod/);
  }
  assert.match(ratatuiStep, /pnpm run test:tui:ratatui/);
  assert.match(tuiEndToEndStep, /pnpm run test:tui\s/);
  for (const source of [productSmoke, readFileSync(resolve('scripts/test-tui-e2e.mjs'), 'utf8')]) {
    assert.match(source, /await startDeterministicChatProvider\(/);
    assert.match(source, /deterministicChatProvider\.requestCount\(\) === 0/);
  }
  assert.match(
    productSmoke,
    /productSmokeTestMode\s*\?\s*ollamaKey\s*:\s*'shell-value-must-not-win'/,
  );
  assert.match(
    productSmoke,
    /productSmokeTestMode\s*\?\s*runpodKey\s*:\s*'shell-value-must-not-win'/,
  );
  assert.match(
    productSmoke,
    /CODEX_BRAIN_LOCAL_API_KEY = 'ratatui-product-placeholder'/,
  );
  assert.match(
    productSmoke,
    /CODEX_BRAIN_LOCAL_API_URL = 'https:\/\/dt1\.example\.test\/v1'/,
  );
  assert.match(
    productSmoke,
    /childEnv\.GOROMBO_WORKSPACE_ROOT = codingWorkspaceRoot/,
  );
});

test('script sanitization covers every documented compatibility alias', () => {
  assert.deepEqual(
    [...deprecatedRuntimeEnvironmentAliases].sort(),
    [
      'GOROMBO_CAPABILITY_DIR',
      'GOROMBO_CODING_REPO_PATH',
      'GOROMBO_CODING_WORKSPACE_ROOT',
      'GOROMBO_WEB_SEARCH_TIMEOUT_MS',
    ],
  );
});

test('HTTP smoke treats a whitespace-only API secret as unconfigured', () => {
  const smokeSource = readFileSync('scripts/smoke-http-endpoints.mjs', 'utf8');
  assert.match(smokeSource, /configValues\.API_SECRET\?\.trim\(\) \|\| ''/);
  assert.match(smokeSource, /const unauthenticatedStatus = apiSecret \? 401 : 503/);
  assert.match(smokeSource, /if \(liveChat && !apiSecret\)/);
});
