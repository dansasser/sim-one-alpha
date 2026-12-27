// Called only on the disposable offline install created by test-prerelease.sh.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { parseEnv, promisify } from 'node:util';
import { startDeterministicChatProvider } from './deterministic-chat-provider.mjs';

const cwd = process.argv[2];
const home = join(cwd, 'home with spaces');
assert.equal(process.env.HOME, home);
const root = join(home, '.gorombo');
const owner = join(root, 'sim-one.config');
const selection = join(root, 'gorombo.config.json');
const template = readFileSync(join(root, 'sim-one.config.example'), 'utf8');
assert.equal(readFileSync(owner, 'utf8'), template);
const config = JSON.parse(readFileSync(selection, 'utf8'));
assert.deepEqual(config.models, { primary: 'minimax-m3-cloud' });
const defaults = parseEnv(template);
assert.equal(defaults.GOROMBO_WEB_SEARCH_PROVIDER, 'duckduckgo');
assert.equal(defaults.GOROMBO_WEB_SEARCH_FALLBACK, 'none');
assert.equal(defaults.GOROMBO_DOC_INDEX_EMBEDDER, 'onnx');
assert.doesNotMatch(template, /connect\.gorombo\.com/i);
const launch = promisify(execFile);

async function run(env) {
  const probe = createServer();
  await new Promise((resolve, reject) => probe.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  return launch(join(root, 'sim-one'), ['--port', String(port)], {
    cwd, timeout: 120_000, env: { HOME: home, PATH: '/usr/bin:/bin', ...env },
  });
}

// No inherited key or test flag may turn an unconfigured installation into
// a configured one. A failed preflight must identify the repair path.
await assert.rejects(run({
  OLLAMA_API_KEY: 'ignored-shell-value', GOROMBO_TEST_MODE: '1',
  SIM_ONE_BUILD_MODE: '1', NODE_ENV: 'test', SIM_ONE_TUI_EXIT_AFTER_STARTUP: '1',
}), error => {
  assert.equal(error.code, 1);
  assert.match(error.stderr, /OLLAMA_API_KEY/);
  assert.ok(error.stderr.includes(owner) && error.stderr.includes(selection));
  assert.doesNotMatch(error.stderr, /ignored-shell-value|GOROMBO_(BRAIN|CONNECT)|CODEX_BRAIN/);
  return true;
});

for (const [card, model, key, url] of [
  ['minimax-m3-cloud', 'minimax-m3', 'OLLAMA_API_KEY', 'OLLAMA_CLOUD_BASE_URL'],
  ['kimi-k2-6-runpod', 'kimi-k2.6', 'RUNPOD_API_KEY', 'RUNPOD_CHAT_BASE_URL'],
]) {
  const credential = 'fixture-' + card;
  const prompt = 'Check the selected model for ' + card;
  const answer = 'Completed the installed prompt with ' + model;
  const requests = [];
  const provider = await startDeterministicChatProvider({
    model,
    beforeResponse({ request }) {
      requests.push({ authorized: request.headers.authorization === 'Bearer ' + credential });
    },
    reply(body) {
      const current = requests.at(-1);
      current.model = body.model;
      current.prompted = JSON.stringify(body.messages).includes(prompt);
      return { role: 'assistant', content: current.prompted ? answer : 'Ready for the installed prompt.' };
    },
  });
  try {
    if (card !== config.models.primary) {
      writeFileSync(selection, JSON.stringify({ ...config, models: { primary: card } }));
    }
    writeFileSync(owner, template
      .replace(new RegExp('^' + key + '=.*$', 'm'), key + '=' + credential)
      .replace(new RegExp('^' + url + '=.*$', 'm'), url + '=' + provider.baseUrl));
    const { stdout, stderr } = await run({ SIM_ONE_TUI_TEST_PROMPTS: prompt + '\n/exit' });
    assert.ok(requests.length >= 2 && requests.some(request => request.prompted));
    assert.ok(requests.every(request => request.model === model && request.authorized));
    assert.ok(stdout.includes(answer), 'Expected a visible reply from the selected provider');
    assert.ok(!(stdout + stderr).includes(credential), 'Credential appeared in terminal output');
    console.log('Installed terminal greeting and prompt passed through loopback for ' + card);
  } finally {
    await provider.close();
  }
}
