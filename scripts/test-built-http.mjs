import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createWorkerTrial } from './worker-trial.mjs';
import { startDeterministicChatProvider } from './deterministic-chat-provider.mjs';
import { acquireProductArtifactLock } from './product-artifact-lock.mjs';

const source = resolve('.gorombo');
if (!existsSync(join(source, 'sim-one-alpha', 'server.mjs'))) {
  throw new Error('.gorombo/sim-one-alpha/server.mjs does not exist. Run pnpm run build before the built HTTP test.');
}

const port = await getFreePort();
const baseUrl = `http://127.0.0.1:${port}`;
const requestSecret = randomUUID();
const scratch = resolve('.tmp');
mkdirSync(scratch, { recursive: true });
const fixture = mkdtempSync(join(scratch, 'built-http-'));
const runtimeRoot = join(fixture, '.gorombo');
const codingWorkspaceRoot = join(runtimeRoot, 'state');
const sessionDatabasePath = join(codingWorkspaceRoot, 'sessions.sqlite');
let passed = false;

let stderr = '';
let stdout = '';
let child;
let deterministicChatProvider;

try {
  // Stage only the built server and its non-secret configuration. A stopped
  // test must never leave a fixture card or database in the owner's runtime.
  mkdirSync(codingWorkspaceRoot, { recursive: true });
  const releaseArtifactLock = await acquireProductArtifactLock();
  try {
    cpSync(join(source, 'sim-one-alpha'), join(runtimeRoot, 'sim-one-alpha'), {
      recursive: true, verbatimSymlinks: true,
    });
    const config = JSON.parse(readFileSync(join(source, 'gorombo.config.json'), 'utf8'));
    config.models = { primary: 'kimi-k2-6-runpod' };
    config.gateway = { ...config.gateway, port };
    config.storage = {
      flueV2DatabasePath: join(codingWorkspaceRoot, 'flue-v2.sqlite'),
      flueDatabasePath: join(codingWorkspaceRoot, 'flue.sqlite'),
      sessionDatabasePath,
      vectorStorePath: join(codingWorkspaceRoot, 'vectors'),
    };
    writeFileSync(join(runtimeRoot, 'gorombo.config.json'), JSON.stringify(config, null, 2) + '\n');
  } finally {
    await releaseArtifactLock();
  }
  const project = join(codingWorkspaceRoot, 'project');
  mkdirSync(project);
  const trial = createWorkerTrial(project);
  deterministicChatProvider = await startDeterministicChatProvider({ reply: trial.reply, source: trial.source });

  child = spawn(process.execPath, [join(runtimeRoot, 'sim-one-alpha', 'server.mjs')], {
    cwd: fixture,
    windowsHide: true,
    env: {
      PATH: process.env.PATH,
      ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, USERPROFILE: fixture } : {}),
      HOME: fixture,
      HOST: '127.0.0.1',
      RUNPOD_API_KEY: 'built-http-test-key',
      RUNPOD_CHAT_BASE_URL: deterministicChatProvider.baseUrl,
      OLLAMA_API_KEY: 'built-http-test-key',
      OLLAMA_WEB_SEARCH_BASE_URL: new URL(deterministicChatProvider.baseUrl).origin,
      GOROMBO_RUNTIME_ROOT: runtimeRoot,
      PORT: String(port),
      API_SECRET: requestSecret,
      GOROMBO_WORKSPACE_ROOT: project,
      GOROMBO_TEST_MODE: '1',
      TELEGRAM_BOT_TOKEN: 'built-http-test-bot-token',
      TELEGRAM_WEBHOOK_SECRET_TOKEN: 'built-http-test-webhook-secret',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });
  child.stdout.on('data', (chunk) => {
    stdout += String(chunk);
  });

  await waitForHealth();

  const externalHeaders = { 'x-forwarded-for': '10.0.0.1' };

  await expectJsonStatus(`${baseUrl}/health`, { method: 'GET' }, 200, 'health', (body) => {
    assertJson(body && body.ok === true, 'health did not return { ok: true }');
  });
  const probe = 'x-sim-one-gateway';
  const headers = { [probe]: 'sim-one-alpha/1' };
  for (const denied of [{}, { ...headers, ...externalHeaders }, { ...headers, origin: 'https://example.test' }]) {
    const status = await fetch(baseUrl + '/health', { headers: denied });
    assertJson(status.ok && !status.headers.has(probe), 'health disclosed a gateway marker');
    await status.body?.cancel();
  }
  const local = await fetch(baseUrl + '/health', { headers });
  const marker = JSON.parse(readFileSync(join(runtimeRoot, 'db', '.gateway-' + port + '.json'), 'utf8'));
  assertJson(local.status === 200 && local.headers.get(probe) === marker.instance &&
    /^sim-one-alpha\/1 [0-9a-f-]{36}$/.test(marker.instance), 'local gateway instance did not match');
  await local.body?.cancel();

  await expectStatus(
    `${baseUrl}/api/chat/events`,
    {
      method: 'POST',
      headers: { ...externalHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'auth check' }),
    },
    401,
    'chat event ingress without secret',
  );

  await expectStatus(
    `${baseUrl}/api/chat/events`,
    {
      method: 'POST',
      headers: {
        ...externalHeaders,
        'content-type': 'application/json',
        'x-api-secret': requestSecret,
      },
      body: '{not valid json',
    },
    400,
    'chat event ingress invalid JSON with secret',
  );

  await expectStatus(`${baseUrl}/api/chat/sessions`, { method: 'GET', headers: externalHeaders }, 401, 'chat sessions without secret');

  const lifecycleIdentity = {
    connector: 'tui',
    actorId: 'built-http-lifecycle-user',
    conversationId: `built-http-lifecycle-${Date.now().toString(36)}`,
    threadId: 'local-tui',
  };
  const firstLifecycle = await expectJsonStatus(
    `${baseUrl}/api/chat/sessions`,
    {
      method: 'POST',
      headers: {
        ...externalHeaders,
        'content-type': 'application/json',
        'x-api-secret': requestSecret,
      },
      body: JSON.stringify(lifecycleIdentity),
    },
    201,
    'first fresh TUI lifecycle session',
    (body) => {
      assertJson(body.session?.created === true, `first lifecycle call did not create a session.\n${JSON.stringify(body)}`);
    },
  );
  const secondLifecycle = await expectJsonStatus(
    `${baseUrl}/api/chat/sessions`,
    {
      method: 'POST',
      headers: {
        ...externalHeaders,
        'content-type': 'application/json',
        'x-api-secret': requestSecret,
      },
      body: JSON.stringify(lifecycleIdentity),
    },
    201,
    'second fresh TUI lifecycle session',
    (body) => {
      assertJson(body.session?.created === true, `second lifecycle call did not create a session.\n${JSON.stringify(body)}`);
    },
  );
  const firstLifecycleId = firstLifecycle.session?.id;
  const secondLifecycleId = secondLifecycle.session?.id;
  assertJson(typeof firstLifecycleId === 'string', 'first lifecycle response did not include a session id');
  assertJson(typeof secondLifecycleId === 'string', 'second lifecycle response did not include a session id');
  assertJson(firstLifecycleId !== secondLifecycleId, `fresh lifecycle calls reused session ${firstLifecycleId}`);
  assertJson(
    countNormalizedEventsForActors(sessionDatabasePath, [lifecycleIdentity.actorId]) === 0,
    'session lifecycle calls created normalized chat-message events',
  );

  await expectJsonStatus(
    `${baseUrl}/api/chat/sessions/${encodeURIComponent(firstLifecycleId)}/resume`,
    {
      method: 'POST',
      headers: {
        ...externalHeaders,
        'content-type': 'application/json',
        'x-api-secret': requestSecret,
      },
      body: JSON.stringify(lifecycleIdentity),
    },
    200,
    'owned TUI lifecycle resume',
    (body) => {
      assertJson(
        body.session?.id === firstLifecycleId && body.session?.created === false,
        `owned resume did not return exact session metadata.\n${JSON.stringify(body)}`,
      );
    },
  );
  await expectStatus(
    `${baseUrl}/api/chat/sessions/${encodeURIComponent(firstLifecycleId)}/resume`,
    {
      method: 'POST',
      headers: {
        ...externalHeaders,
        'content-type': 'application/json',
        'x-api-secret': requestSecret,
      },
      body: JSON.stringify({ ...lifecycleIdentity, actorId: 'built-http-lifecycle-other-user' }),
    },
    403,
    'cross-actor TUI lifecycle resume',
  );

  const lifecycleQuery = new URLSearchParams({
    ...lifecycleIdentity,
    limit: '10',
  });
  await expectJsonStatus(
    `${baseUrl}/api/chat/sessions?${lifecycleQuery}`,
    {
      method: 'GET',
      headers: { ...externalHeaders, 'x-api-secret': requestSecret },
    },
    200,
    'scope-filtered TUI lifecycle list',
    (body) => {
      const ids = new Set(body.sessions?.map((session) => session.sessionId));
      assertJson(
        ids.has(firstLifecycleId) && ids.has(secondLifecycleId) && ids.size === 2,
        `scoped lifecycle list did not contain exactly both owned sessions.\n${JSON.stringify(body)}`,
      );
    },
  );

  const otherLifecycleQuery = new URLSearchParams({
    ...lifecycleIdentity,
    actorId: 'built-http-lifecycle-other-user',
    limit: '10',
  });
  await expectJsonStatus(
    `${baseUrl}/api/chat/sessions?${otherLifecycleQuery}`,
    {
      method: 'GET',
      headers: { ...externalHeaders, 'x-api-secret': requestSecret },
    },
    200,
    'other-actor TUI lifecycle list',
    (body) => {
      assertJson(Array.isArray(body.sessions) && body.sessions.length === 0, 'other actor could list owned TUI sessions');
    },
  );

  await expectStatus(
    `${baseUrl}/agents/orchestrator/not-real`,
    {
      method: 'POST',
      headers: { ...externalHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'auth check' }),
    },
    401,
    'agent route without secret',
  );

  const webNewCommand = await expectJsonStatus(
    `${baseUrl}/api/chat/events`,
    {
      method: 'POST',
      headers: {
        ...externalHeaders,
        'content-type': 'application/json',
        'x-api-secret': requestSecret,
      },
      body: JSON.stringify({
        text: '/new',
        actorId: 'built-http-web-user',
        conversationId: `built-http-web-${Date.now().toString(36)}`,
      }),
    },
    200,
    'chat event web /new command with secret',
    (body) => {
      assertJson(
        body.result?.text?.includes('/new is handled by the web client session controls') &&
          body.result?.command?.name === 'new',
        `web /new command did not include the expected command result.\n${JSON.stringify(body).slice(0, 1200)}`,
      );
    },
  );
  assertJson(
    webNewCommand.event?.id,
    `web /new command did not include an event id.\n${JSON.stringify(webNewCommand).slice(0, 1200)}`,
  );

  const tuiActorId = 'built-http-tui-user';
  const tuiConversationId = `built-http-tui-${Date.now().toString(36)}`;
  const tuiNewCommand = await expectJsonStatus(
    `${baseUrl}/api/chat/events`,
    {
      method: 'POST',
      headers: {
        ...externalHeaders,
        'content-type': 'application/json',
        'x-api-secret': requestSecret,
      },
      body: JSON.stringify({
        text: '/new built http notes',
        connector: 'tui',
        actorId: tuiActorId,
        conversationId: tuiConversationId,
      }),
    },
    200,
    'chat event tui /new command with secret',
    (body) => {
      assertJson(
        body.result?.text?.includes('Started new session tui-') &&
          body.result?.command?.name === 'new' &&
          typeof body.session?.id === 'string',
        `tui /new command did not include the expected command result.\n${JSON.stringify(body).slice(0, 1200)}`,
      );
    },
  );
  const tuiSessionId = tuiNewCommand.session?.id;
  assertJson(typeof tuiSessionId === 'string', `Could not extract TUI session id from /new command.\n${JSON.stringify(tuiNewCommand).slice(0, 1200)}`);

  await expectJsonStatus(
    `${baseUrl}/api/chat/events`,
    {
      method: 'POST',
      headers: {
        ...externalHeaders,
        'content-type': 'application/json',
        'x-api-secret': requestSecret,
      },
      body: JSON.stringify({
        text: `/resume ${tuiSessionId}`,
        connector: 'tui',
        actorId: tuiActorId,
        conversationId: tuiConversationId,
      }),
    },
    200,
    'chat event tui /resume command with secret',
    (body) => {
      assertJson(
        body.result?.text === `Resumed session ${tuiSessionId}.` &&
          body.result?.command?.name === 'resume' &&
          body.session?.id === tuiSessionId,
        `tui /resume command did not include the expected command result.\n${JSON.stringify(body).slice(0, 1200)}`,
      );
    },
  );

  await expectJsonStatus(
    `${baseUrl}/api/chat/events`,
    {
      method: 'POST',
      headers: {
        ...externalHeaders,
        'content-type': 'application/json',
        'x-api-secret': requestSecret,
      },
      body: JSON.stringify({
        text: '/rename Built HTTP Renamed',
        connector: 'tui',
        actorId: tuiActorId,
        conversationId: tuiConversationId,
        session: tuiSessionId,
      }),
    },
    200,
    'chat event tui /rename command with secret',
    (body) => {
      assertJson(
        body.result?.text === `Renamed session ${tuiSessionId} to "Built HTTP Renamed".` &&
          body.result?.command?.name === 'rename' &&
          body.session?.id === tuiSessionId,
        `tui /rename command did not include the expected command result.\n${JSON.stringify(body).slice(0, 1200)}`,
      );
    },
  );

  await expectJsonStatus(
    `${baseUrl}/api/chat/events`,
    {
      method: 'POST',
      headers: {
        ...externalHeaders,
        'content-type': 'application/json',
        'x-api-secret': requestSecret,
      },
      body: JSON.stringify({
        text: 'try to resume another user session',
        connector: 'tui',
        actorId: 'built-http-tui-other-user',
        conversationId: `built-http-tui-other-${Date.now().toString(36)}`,
        session: tuiSessionId,
      }),
    },
    403,
    'chat event denied explicit session resume with secret',
    (body) => {
      assertJson(
        body.error?.includes(`Session ${tuiSessionId} is not available for this actor or conversation.`),
        `denied explicit session resume did not include the expected refusal.\n${JSON.stringify(body).slice(0, 1200)}`,
      );
    },
  );

  await expectJsonStatus(
    `${baseUrl}/api/chat/events`,
    {
      method: 'POST',
      headers: {
        ...externalHeaders,
        'content-type': 'application/json',
        'x-api-secret': requestSecret,
      },
      body: JSON.stringify({
        text: '/new telegram notes',
        connector: 'telegram',
        actorId: 'built-http-telegram-user',
        conversationId: `built-http-telegram-${Date.now().toString(36)}`,
      }),
    },
    200,
    'chat event spoofed connector /new command with secret',
    (body) => {
      assertJson(
        body.result?.text?.includes('/new telegram notes is handled by the web client session controls') &&
          body.result?.command?.name === 'new',
        `spoofed connector /new command did not include the expected web-safe command result.\n${JSON.stringify(body).slice(0, 1200)}`,
      );
    },
  );

  await expectJsonStatus(
    `${baseUrl}/api/chat/events`,
    {
      method: 'POST',
      headers: {
        ...externalHeaders,
        'content-type': 'application/json',
        'x-api-secret': requestSecret,
      },
      body: JSON.stringify({
        text: '/compact',
        connector: 'tui',
        actorId: 'built-http-user',
        conversationId: `built-http-session-${Date.now().toString(36)}`,
      }),
    },
    200,
    'chat event compact command with secret',
    (body) => {
      assertJson(
        body.result?.text?.includes('Compacted session') &&
          body.result?.command?.name === 'compact' &&
          body.result?.contextBudget?.compactedBeforePrompt === true,
        `compact command did not include the expected durable compact response.\n${JSON.stringify(body).slice(0, 1200)}`,
      );
    },
  );
  assertJson(
    deterministicChatProvider.requestCount() > 0,
    'compact command did not reach the deterministic chat provider',
  );

  if (process.platform === 'linux') await trial.verify(baseUrl, requestSecret);
  const missingExecutionId = 'built-http-missing-execution';
  await expectStatus(
    `${baseUrl}/api/telemetry/executions/${encodeURIComponent(missingExecutionId)}`,
    { method: 'GET', headers: externalHeaders },
    401,
    'telemetry execution lookup without secret',
  );
  await expectStatus(
    `${baseUrl}/api/telemetry/executions/${encodeURIComponent(missingExecutionId)}`,
    {
      method: 'GET',
      headers: { ...externalHeaders, 'x-api-secret': requestSecret },
    },
    404,
    'missing telemetry execution with secret',
  );

  await expectJsonStatus(
    `${baseUrl}/api/telemetry/executions`,
    {
      method: 'GET',
      headers: { ...externalHeaders, 'x-api-secret': requestSecret },
    },
    200,
    'telemetry execution list with secret',
    (body) => {
      assertJson(Array.isArray(body.executions), 'telemetry snapshot did not include an executions array');
      assertJson(typeof body.unscopedEventCount === 'number', 'telemetry snapshot did not include unscopedEventCount');
    },
  );

  passed = true;
  console.log('Built HTTP integration test passed, including isolated fresh-session lifecycle checks.');
} finally {
  try {
    if (child) {
      await stopChild(child);
    }
  } finally {
    if (deterministicChatProvider) await deterministicChatProvider.close();
    if (passed) rmSync(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    else console.error('Failed HTTP test retained at', fixture);
  }
}

async function getFreePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const address = server.address();
  await new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });

  if (!address || typeof address === 'string') {
    throw new Error('Could not allocate a local HTTP test port.');
  }

  return address.port;
}

async function waitForHealth() {
  const deadline = Date.now() + 15_000;
  let lastError;

  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) {
        return;
      }
    } catch (error) {
      lastError = error;
    }

    await sleep(250);
  }

  throw new Error(`Built server did not become healthy: ${lastError instanceof Error ? lastError.message : String(lastError)}\n${stderr}`);
}

async function expectStatus(url, init, expectedStatus, label) {
  const response = await fetch(url, init);
  await response.text();

  if (response.status !== expectedStatus) {
    throw new Error(`${label} returned ${response.status}, expected ${expectedStatus}.\nstdout:\n${stdout}\nstderr:\n${stderr}`);
  }
}

async function expectJsonStatus(url, init, expectedStatus, label, validate) {
  const response = await fetch(url, init);
  const text = await response.text();

  if (response.status !== expectedStatus) {
    throw new Error(`${label} returned ${response.status}, expected ${expectedStatus}.\nbody:\n${text}\nstdout:\n${stdout}\nstderr:\n${stderr}`);
  }

  let body;
  try {
    body = JSON.parse(text);
  } catch (error) {
    throw new Error(`${label} did not return JSON: ${error instanceof Error ? error.message : String(error)}.\nbody:\n${text}`);
  }

  validate(body);
  return body;
}

function assertJson(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function countNormalizedEventsForActors(databasePath, actorIds) {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const placeholders = actorIds.map(() => '?').join(', ');
    const row = database
      .prepare(`SELECT COUNT(*) AS count FROM normalized_message_events WHERE actor_id IN (${placeholders})`)
      .get(...actorIds);
    return Number(row.count);
  } finally {
    database.close();
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function stopChild(childProcess) {
  if (childProcess.exitCode !== null || childProcess.signalCode !== null) {
    return;
  }

  childProcess.kill('SIGTERM');
  if (await waitForChildExit(childProcess, 3_000)) {
    return;
  }

  childProcess.kill('SIGKILL');
  if (!(await waitForChildExit(childProcess, 5_000))) {
    throw new Error('Built HTTP child process did not exit after SIGKILL.');
  }
}

function waitForChildExit(childProcess, timeoutMs) {
  if (childProcess.exitCode !== null || childProcess.signalCode !== null) {
    return Promise.resolve(true);
  }

  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      childProcess.off('exit', onExit);
      resolve(false);
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timeout);
      resolve(true);
    };
    childProcess.once('exit', onExit);
  });
}
