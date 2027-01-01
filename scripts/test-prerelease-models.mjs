// Called only on the disposable offline install created by test-prerelease.sh.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseEnv, promisify } from 'node:util';
import { startDeterministicChatProvider } from './deterministic-chat-provider.mjs';

const cwd = process.argv[2];
assert.deepEqual(Object.keys(networkInterfaces()), ['lo'], 'Use the isolated test-prerelease.sh launcher.');
const home = join(cwd, 'home with spaces');
assert.equal(process.env.HOME, home);
const root = join(home, '.gorombo');
const owner = join(root, 'sim-one.config');
const selection = join(root, 'gorombo.config.json');
const template = readFileSync(join(root, 'sim-one.config.example'), 'utf8');
assert.equal(readFileSync(owner, 'utf8'), template);
const config = JSON.parse(readFileSync(selection, 'utf8'));
assert.deepEqual(config.models, { primary: null });
const defaults = parseEnv(template);
assert.equal(defaults.GOROMBO_WEB_SEARCH_PROVIDER, 'duckduckgo');
assert.equal(defaults.GOROMBO_WEB_SEARCH_FALLBACK, 'none');
assert.equal(defaults.GOROMBO_DOC_INDEX_EMBEDDER, 'onnx');
assert.doesNotMatch(template, /connect\.gorombo\.com/i);
const launch = promisify(execFile);
const models = (...args) => launch(join(root, 'sim-one'), ['models', ...args], {
  cwd, timeout: 30_000, env: { HOME: home, PATH: '/usr/bin:/bin' },
});
const before = readFileSync(selection, 'utf8');
const listed = (await models('list')).stdout;
for (const key of ['minimax-m3-cloud', 'kimi-k2-6-runpod', 'codex-brain', 'installed-codex-astra']) {
  assert.ok(listed.includes(key + '\t'));
}
assert.doesNotMatch(listed, /connect-brain|gorombo-connect|embed-text|all-minilm/);
assert.match((await models('list', '--all')).stdout, /connect-brain-astra/);
for (const args of [['unknown'], ['all-minilm-l6-v2-onnx'], ['kimi-k2-6-runpod', '--backup', 'kimi-k2-6-runpod']]) {
  await assert.rejects(models('select', ...args), error =>
    error.code === 1 && /No model card|not suitable|must be different/.test(error.stderr));
  assert.equal(readFileSync(selection, 'utf8'), before);
}

// Listing and selecting a card must not launch a client or require a login.
await models('select', 'installed-codex-astra');
assert.deepEqual(JSON.parse(readFileSync(selection, 'utf8')).models, { primary: 'installed-codex-astra' });
assert.equal(readFileSync(owner, 'utf8'), template);
writeFileSync(selection, before);

async function freePort() {
  const probe = createServer();
  await new Promise((resolve, reject) => probe.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  return port;
}

async function run(env) {
  return launch(join(root, 'sim-one'), ['--port', String(await freePort())], {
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
  assert.match(error.stderr, /models select/);
  assert.doesNotMatch(error.stderr, /OLLAMA_API_KEY/);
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
    await models('select', card);
    assert.deepEqual(JSON.parse(readFileSync(selection, 'utf8')), { ...config, models: { primary: card } });
    await assert.rejects(run({}), error => error.code === 1 && error.stderr.includes(key));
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

// A private operator can configure several transports once, then select a
// different model on disk between settled turns without restarting Flue.
// Each stand-in has a separate loopback address, model ID and credential.
const routes = [
  ['kimi-k2-6-runpod', 'kimi-k2.6', 'RUNPOD_API_KEY', 'RUNPOD_CHAT_BASE_URL'],
  ['connect-brain-astra', 'gpt-6.3-astra', 'GOROMBO_BRAIN_API_KEY', 'GOROMBO_BRAIN_BASE_URL'],
  ['qwen4-35b-a3b-512k-gorombo-connect', 'qwen4-35b-a3b-512k', 'GOROMBO_CONNECT_API_KEY', 'GOROMBO_CONNECT_BASE_URL'],
];
const credentials = [];
const providers = [];
const requests = [];
const port = await freePort();
const base = 'http://127.0.0.1:' + port;
let gateway;
try {
  for (const [card, model, key, url] of routes) {
    const value = 'fixture-' + card;
    const provider = await startDeterministicChatProvider({
      model,
      beforeResponse({ request }) {
        requests.push({ card, authorized: request.headers.authorization === 'Bearer ' + value });
      },
      reply(body) {
        requests.at(-1).model = body.model;
        requests.at(-1).history = JSON.stringify(body.messages);
        return { role: 'assistant', content: 'Turn ' + requests.length + ' via ' + card };
      },
    });
    providers.push(provider);
    credentials.push(key + '=' + value, url + '=' + provider.baseUrl);
  }
  writeFileSync(owner, credentials.join('\n') + '\n');
  gateway = spawn(process.execPath, [join(root, 'sim-one-alpha/server.mjs')], {
    cwd, stdio: ['ignore', 'ignore', 'inherit'],
    env: { HOME: home, PATH: '/usr/bin:/bin', PORT: String(port), HOST: '127.0.0.1', GOROMBO_RUNTIME_ROOT: root },
  });
  for (let i = 0; i < 200; i++) {
    assert.equal(gateway.exitCode, null, 'Gateway exited before startup');
    try {
      if ((await fetch(base + '/health', { signal: AbortSignal.timeout(1000) })).ok) break;
    } catch { /* Gateway is still starting. */ }
    await delay(100);
  }
  const post = async (path, data) => {
    const res = await fetch(base + path, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(data), signal: AbortSignal.timeout(45_000),
    });
    assert.ok(res.ok, path + ' failed with ' + res.status);
    return res.json();
  };
  const identity = { connector: 'tui', actorId: 'local-tui', conversationId: 'local-tui', threadId: 'local-tui' };
  const session = (await post('/api/chat/sessions', identity)).session.id;
  const expectedCards = new Map([
    ['kimi-k2-6-runpod', 'Kimi K2.6 on RunPod'],
    ['connect-brain-astra', 'Astra on Gorombo Connect Brain'],
    ['qwen4-35b-a3b-512k-gorombo-connect', 'Qwen4 35B-A3B 512k on Gorombo Connect'],
  ]);
  const expectedTurns = [];
  let previous;
  let count = 0;
  for (const [card, model] of [...routes, routes[0]]) {
    await models('select', card);
    const turn = await post('/api/chat/events', { ...identity, session, text: 'Current provider check ' + ++count });
    assert.equal(turn.session.id, session);
    assert.equal(requests.length, count, 'Unexpected provider request during model switch');
    const last = requests.at(-1);
    assert.equal(last.card, card);
    assert.equal(last.model, model);
    assert.ok(last.authorized, 'Credentials did not match the selected provider');
    if (previous) assert.ok(last.history.includes(previous), 'Model switch lost the previous answer');
    previous = 'Turn ' + count + ' via ' + card;
    assert.equal(turn.result.text, previous);
    expectedTurns.push([previous, expectedCards.get(card)]);
  }
  const transcript = await fetch(base + '/api/chat/sessions/' + encodeURIComponent(session) +
    '/transcript?' + new URLSearchParams(identity), { signal: AbortSignal.timeout(10_000) });
  assert.ok(transcript.ok, 'Could not replay switched turns');
  const history = await transcript.json();
  assert.deepEqual(history.exchanges.map(row => [row.assistant?.text, row.assistant?.model]), expectedTurns);
  await models('select', 'kimi-k2-6-runpod', '--backup', 'connect-brain-astra');
  await models('select', 'qwen4-35b-a3b-512k-gorombo-connect');
  assert.deepEqual(JSON.parse(readFileSync(selection, 'utf8')).models, {
    primary: 'qwen4-35b-a3b-512k-gorombo-connect', backup: 'connect-brain-astra',
  });
  await models('select', 'connect-brain-astra', '--clear-backup');
  assert.deepEqual(JSON.parse(readFileSync(selection, 'utf8')).models, { primary: 'connect-brain-astra' });
  await models('select', 'kimi-k2-6-runpod', '--backup', 'connect-brain-astra');
  console.log('Explicit RunPod, Astra, Qwen and RunPod switches retained one session and its history');
} finally {
  if (gateway && gateway.exitCode === null && gateway.signalCode === null) {
    const stopped = once(gateway, 'exit');
    gateway.kill('SIGTERM');
    const timer = setTimeout(() => gateway.kill('SIGKILL'), 5000);
    try { await stopped; } finally { clearTimeout(timer); }
  }
  await Promise.all(providers.map(provider => provider.close()));
}
