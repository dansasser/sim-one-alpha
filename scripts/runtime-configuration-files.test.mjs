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
import { parseEnv } from 'node:util';
import { stageTuiSmokeRuntime } from './tui-smoke-runtime.mjs';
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
    assert.match(source, /await stageTuiSmokeRuntime\(/);
    assert.doesNotMatch(source, /CODEX_BRAIN_LOCAL_API_KEY|ollamaKey|runpodKey/);
  }
  assert.match(
    productSmoke,
    /childEnv\.GOROMBO_WORKSPACE_ROOT = codingWorkspaceRoot/,
  );
});

function smokeFixture(t, models, ownerText = '') {
  const dir = mkdtempSync(join(tmpdir(), 'sim-one-tui-fixture-'));
  const sourceRuntimeRoot = join(dir, 'source', '.gorombo');
  const runtimeRoot = join(dir, '.gorombo');
  for (const artifact of ['sim-one-alpha/server.mjs', 'sim-one-cli/cli.js', 'sim-one-ratatui/tui']) {
    const folder = artifact.split('/')[0];
    mkdirSync(join(sourceRuntimeRoot, folder), { recursive: true });
    writeFileSync(join(sourceRuntimeRoot, artifact), 'fixture');
  }
  const sourceJson = JSON.stringify({
    version: 1, models, gateway: { port: 1234 }, storage: { sessionDatabasePath: 'db/owner.sqlite' },
  });
  const sourceConfig = join(sourceRuntimeRoot, 'gorombo.config.json');
  writeFileSync(sourceConfig, sourceJson);
  const modified = statSync(sourceConfig, { bigint: true }).mtimeNs;
  writeFileSync(join(sourceRuntimeRoot, 'sim-one.config.example'), readFileSync('sim-one.config.example'));
  writeFileSync(join(sourceRuntimeRoot, 'sim-one.config'), ownerText);
  t.after(() => {
    try {
      assert.equal(readFileSync(sourceConfig, 'utf8'), sourceJson);
      assert.equal(statSync(sourceConfig, { bigint: true }).mtimeNs, modified);
      assert.equal(readFileSync(join(sourceRuntimeRoot, 'sim-one.config'), 'utf8'), ownerText);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return { sourceRuntimeRoot, runtimeRoot, port: 4321 };
}

for (const ratatui of [true, false]) {
  const driver = ratatui ? 'Ratatui' : 'gateway';
  test('TUI ' + driver + ' stages only the requested installed Codex card in an isolated runtime', async (t) => {
    const fixture = smokeFixture(t, { primary: 'minimax-m3-cloud', backup: 'codex-brain' });
    const env = {
      SIM_ONE_TEST_MODEL_CARD: ' installed-codex-astra ',
      CODEX_HOME: join(fixture.runtimeRoot, 'fixture-codex'),
      RUNPOD_API_KEY: 'shell', CODEX_BRAIN_LOCAL_API_KEY: 'shell',
      SIM_ONE_SERVER_PATH: 'shell-server', SIM_ONE_TUI_PATH: 'shell-tui',
    };
    const { childEnv } = await stageTuiSmokeRuntime({ ...fixture, ratatui, env });
    assert.equal(childEnv.GOROMBO_RUNTIME_ROOT, fixture.runtimeRoot);
    assert.equal(childEnv.CODEX_HOME, env.CODEX_HOME);
    assert.equal(childEnv.CODEX_BRAIN_LOCAL_API_KEY, undefined);
    assert.equal(childEnv.RUNPOD_API_KEY, undefined);
    assert.equal(childEnv.SIM_ONE_SERVER_PATH, undefined);
    assert.equal(childEnv.SIM_ONE_TUI_PATH, undefined);
    const config = JSON.parse(readFileSync(join(fixture.runtimeRoot, 'gorombo.config.json'), 'utf8'));
    assert.deepEqual(config.models, { primary: 'installed-codex-astra' });
    assert.equal(config.gateway.port, fixture.port);
    assert.equal(config.storage.sessionDatabasePath, 'db/sessions.sqlite');
    for (const artifact of ['sim-one-alpha/server.mjs', 'sim-one-cli/cli.js']) {
      assert.equal(readFileSync(join(fixture.runtimeRoot, artifact), 'utf8'), 'fixture');
    }
    assert.equal(existsSync(join(fixture.runtimeRoot, 'sim-one-ratatui/tui')), ratatui);
    await assert.rejects(stageTuiSmokeRuntime({ ...fixture, runtimeRoot: fixture.sourceRuntimeRoot, env }), /EEXIST/);
  });

  test('TUI ' + driver + ' accepts Qwen alone and forwards its endpoint in test mode', async (t) => {
    const primary = 'qwen4-35b-a3b-512k-gorombo-connect';
    const fixture = smokeFixture(t, { primary },
      'GOROMBO_CONNECT_API_KEY=fixture\nGOROMBO_CONNECT_BASE_URL=https://provider.invalid/v1\n');
    const env = { GOROMBO_TEST_MODE: '1', GOROMBO_CONNECT_API_KEY: 'shell', OLLAMA_API_KEY: 'shell' };
    const { childEnv } = await stageTuiSmokeRuntime({ ...fixture, ratatui, env });
    assert.equal(childEnv.GOROMBO_CONNECT_API_KEY, 'fixture');
    assert.equal(childEnv.GOROMBO_CONNECT_BASE_URL, 'https://provider.invalid/v1');
    assert.equal(childEnv.OLLAMA_API_KEY, undefined);
    assert.equal(childEnv.CODEX_BRAIN_LOCAL_API_KEY, undefined);
    assert.equal(readFileSync(join(fixture.runtimeRoot, 'sim-one.config'), 'utf8'), '');
  });
}

test('TUI smoke forwards the CI card alone, ignoring unrelated provider credentials', async (t) => {
  const fixture = smokeFixture(t, { primary: null }, 'OLLAMA_API_KEY=cloud\nRUNPOD_API_KEY=ci-runpod-fixture\n');
  const env = { GOROMBO_TEST_MODE: '1', SIM_ONE_TEST_MODEL_CARD: 'kimi-k2-6-runpod' };
  const { childEnv, testModelCard } = await stageTuiSmokeRuntime({ ...fixture, ratatui: true, env });
  assert.equal(testModelCard, env.SIM_ONE_TEST_MODEL_CARD);
  assert.equal(childEnv.RUNPOD_API_KEY, 'ci-runpod-fixture');
  assert.equal(childEnv.OLLAMA_API_KEY, undefined);
});

test('TUI smoke preserves and validates both owner cards when no override is present', async (t) => {
  const models = { primary: 'minimax-m3-cloud', backup: 'codex-brain' };
  const owner = 'OLLAMA_CLOUD_API_KEY=cloud\nCODEX_BRAIN_LOCAL_API_KEY=local\n' +
    'CODEX_BRAIN_LOCAL_API_URL=https://provider.invalid/v1\nRUNPOD_API_KEY=unrelated\n';
  const fixture = smokeFixture(t, models, owner);
  const { childEnv } = await stageTuiSmokeRuntime({ ...fixture, env: {} });
  assert.equal(childEnv.OLLAMA_CLOUD_API_KEY, 'cloud');
  assert.equal(childEnv.CODEX_BRAIN_LOCAL_API_KEY, 'local');
  assert.equal(childEnv.CODEX_BRAIN_LOCAL_API_URL, 'https://provider.invalid/v1');
  assert.equal(childEnv.RUNPOD_API_KEY, undefined);
  assert.deepEqual(JSON.parse(readFileSync(join(fixture.runtimeRoot, 'gorombo.config.json'))).models, models);
  assert.equal(readFileSync(join(fixture.runtimeRoot, 'sim-one.config'), 'utf8'), '');
  const live = smokeFixture(t, models, owner);
  const product = await stageTuiSmokeRuntime({ ...live, ratatui: true, env: {} });
  assert.equal(product.childEnv.OLLAMA_CLOUD_API_KEY, 'shell-value-must-not-win');
  assert.equal(product.childEnv.CODEX_BRAIN_LOCAL_API_KEY, 'shell-value-must-not-win');
  assert.deepEqual({ ...parseEnv(readFileSync(join(live.runtimeRoot, 'sim-one.config'), 'utf8')) }, {
    SIM_ONE_TUI_LOG_PATH: 'logs/sim-one-ratatui.jsonl',
    OLLAMA_CLOUD_API_KEY: 'cloud',
    CODEX_BRAIN_LOCAL_API_KEY: 'local',
    CODEX_BRAIN_LOCAL_API_URL: 'https://provider.invalid/v1',
  });
});

test('TUI smoke excludes unrelated owner and shell secrets from both file and environment', async (t) => {
  const owner = [
    'OLLAMA_API_KEY="selected #=fixture"', 'OLLAMA_CLOUD_API_KEY=unrelated-alias',
    'RUNPOD_API_KEY=unrelated-provider', 'GOROMBO_CONNECT_API_KEY=unrelated-connect',
    'GITHUB_PERSONAL_ACCESS_TOKEN=unrelated-git', 'MCP_TOKEN=unrelated-mcp',
    'TELEGRAM_BOT_TOKEN=unrelated-bot', 'API_SECRET=unrelated-gateway',
    'SIM_ONE_TUI_LOG_PATH=unrelated-path', 'GOROMBO_WORKSPACE_ROOT=unrelated-workspace',
  ].join('\n');
  for (const testMode of [true, false]) {
    const fixture = smokeFixture(t, { primary: 'minimax-m3-cloud' }, owner);
    const env = {
      ...parseEnv(owner), GOROMBO_TEST_MODE: testMode ? '1' : '0', PATH: '/fixture/bin',
      GH_TOKEN: 'unrelated-shell', OPENAI_API_KEY: 'unrelated-shell', CODEX_HOME: 'unrelated-home',
    };
    const { childEnv } = await stageTuiSmokeRuntime({ ...fixture, ratatui: true, env });
    const text = readFileSync(join(fixture.runtimeRoot, 'sim-one.config'), 'utf8');
    assert.doesNotMatch(text, /unrelated/);
    assert.doesNotMatch(JSON.stringify(childEnv), /unrelated/);
    assert.equal(childEnv.PATH, env.PATH);
    assert.equal(childEnv.OLLAMA_API_KEY, testMode ? 'selected #=fixture' : 'shell-value-must-not-win');
    assert.deepEqual({ ...parseEnv(text) }, testMode ? {} : {
      SIM_ONE_TUI_LOG_PATH: 'logs/sim-one-ratatui.jsonl', OLLAMA_API_KEY: 'selected #=fixture',
    });
    assert.equal(readFileSync(join(fixture.runtimeRoot, 'sim-one.config.example'), 'utf8'),
      readFileSync('sim-one.config.example', 'utf8'));
  }
});

test('TUI smoke rejects missing selections, invalid cards and incomplete primary or backup credentials', async (t) => {
  for (const [models, owner, error] of [
    [{ primary: null }, '', /Choose a chat model first/],
    [{ primary: 'unknown' }, '', /No model card named/],
    [{ primary: 'nomic-embed-text-local' }, '', /not suitable for agentic chat/],
    [{ primary: 'qwen4-35b-a3b-512k-gorombo-connect' }, 'OLLAMA_API_KEY=unrelated', /GOROMBO_CONNECT_API_KEY/],
    [{ primary: 'installed-codex-astra', backup: 'codex-brain' }, 'CODEX_BRAIN_LOCAL_API_KEY=key', /CODEX_BRAIN_LOCAL_API_URL/],
  ]) {
    const fixture = smokeFixture(t, models, owner);
    const env = { GOROMBO_CONNECT_API_KEY: 'shell', CODEX_BRAIN_LOCAL_API_URL: 'https://shell.invalid' };
    await assert.rejects(stageTuiSmokeRuntime({ ...fixture, env }), error);
    assert.equal(existsSync(join(fixture.runtimeRoot, 'sim-one-alpha')), false);
  }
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
