import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createFlueClient } from '@flue/sdk';
import { startDeterministicChatProvider } from './deterministic-chat-provider.mjs';
import { acquireProductArtifactLock } from './product-artifact-lock.mjs';
import { stageTuiSmokeRuntime } from './tui-smoke-runtime.mjs';

if (!existsSync('.gorombo/sim-one-alpha/server.mjs')) {
  throw new Error('.gorombo/sim-one-alpha/server.mjs does not exist. Run pnpm run build before the TUI e2e test.');
}

if (!existsSync('.gorombo/sim-one-cli/cli.js')) {
  throw new Error('.gorombo/sim-one-cli/cli.js does not exist. Run pnpm run build:cli before the TUI e2e test.');
}

const port = await getFreePort();
const baseUrl = `http://127.0.0.1:${port}`;
const sourceRuntimeRoot = resolve('.gorombo');
const fixtureRoot = mkdtempSync(join(tmpdir(), 'sim-one-tui-e2e-'));
const runtimeRoot = join(fixtureRoot, '.gorombo');
const codingWorkspaceRoot = join(runtimeRoot, 'workspace');

let stderr = '';
let stdout = '';
let child;
let deterministicChatProvider;

try {
  const releaseArtifactLock = await acquireProductArtifactLock();
  const { childEnv, testModelCard } = await stageTuiSmokeRuntime({
    sourceRuntimeRoot, runtimeRoot, port,
  }).finally(releaseArtifactLock);
  mkdirSync(codingWorkspaceRoot);
  const requestSecret = process.env.GOROMBO_HTTP_TEST_API_SECRET || 'tui-e2e-test-secret';
  if (process.env.GOROMBO_TEST_MODE === '1' && testModelCard === 'kimi-k2-6-runpod') {
    deterministicChatProvider = await startDeterministicChatProvider();
  }

  child = spawn(process.execPath, [join(runtimeRoot, 'sim-one-alpha', 'server.mjs')], {
    cwd: fixtureRoot,
    windowsHide: true,
    env: {
      ...childEnv,
      ...(deterministicChatProvider
        ? { RUNPOD_CHAT_BASE_URL: deterministicChatProvider.baseUrl }
        : {}),
      PORT: String(port),
      API_SECRET: requestSecret,
      GOROMBO_WORKSPACE_ROOT: codingWorkspaceRoot,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });
  child.stdout.on('data', (chunk) => { stdout += String(chunk); });

  await waitForHealth();
  console.log('[tui-e2e] Server healthy, starting tests...');

  // Test 1: Direct agent prompt through the Flue 2 conversation contract.
  console.log('[tui-e2e] Test 1: Direct agent prompt via /agents/orchestrator...');
  const conversation = createFlueClient({
    url: `${baseUrl}/agents/orchestrator/tui-e2e-1`,
    headers: { 'x-api-secret': requestSecret },
  });
  const admission = await conversation.send({
    message: { kind: 'user', body: 'Hello, what can you do?' },
    signal: AbortSignal.timeout(30_000),
  });
  const result1 = await conversation.read(admission, {
    signal: AbortSignal.timeout(180_000),
  });
  const responseText = result1.text;
  assertJson(
    typeof responseText === 'string' && responseText.length > 0,
    `direct agent prompt should return text. Got: ${JSON.stringify(result1).slice(0, 500)}`,
  );
  console.log('[tui-e2e] Test 1 PASSED: agent responded with text');

  // FlueClient.read rejects failed or aborted submissions.
  console.log('[tui-e2e] Test 2 PASSED: response is not an error');

  // Test 3: Verify CLI binary is runnable
  console.log('[tui-e2e] Test 3: Verifying CLI binary is runnable...');
  const cliResult = await runCliCommand(['--help'], childEnv);
  assertEqual(cliResult.exitCode, 0, 'CLI --help should exit 0');
  assertJson(cliResult.stdout.length > 0, 'CLI --help should produce output');
  console.log('[tui-e2e] Test 3 PASSED: CLI binary is runnable');

  if (deterministicChatProvider && deterministicChatProvider.requestCount() === 0) {
    throw new Error('TUI E2E gateway did not use the deterministic test-mode chat provider.');
  }

  console.log('\n[tui-e2e] All TUI end-to-end tests passed.');
} finally {
  try {
    if (child) await stopChild(child);
  } finally {
    try {
      if (deterministicChatProvider) await deterministicChatProvider.close();
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  }
}

// --- Helpers ---

function runCliCommand(args, env) {
  return new Promise((resolve, reject) => {
    const cliChild = spawn(process.execPath, [join(runtimeRoot, 'sim-one-cli', 'cli.js'), ...args], {
      cwd: fixtureRoot,
      windowsHide: true,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10_000,
    });
    let cliStdout = '';
    let cliStderr = '';
    cliChild.stdout.on('data', (chunk) => { cliStdout += String(chunk); });
    cliChild.stderr.on('data', (chunk) => { cliStderr += String(chunk); });
    cliChild.on('error', reject);
    cliChild.on('close', (code) => resolve({ exitCode: code ?? 1, stdout: cliStdout, stderr: cliStderr }));
  });
}

async function getFreePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  await new Promise((resolve) => server.close(() => resolve()));
  if (!address || typeof address === 'string') throw new Error('Could not allocate a local HTTP test port.');
  return address.port;
}

async function waitForHealth() {
  const deadline = Date.now() + 30_000;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) return;
    } catch (error) {
      lastError = error;
    }
    await sleep(500);
  }
  throw new Error(`Server did not become healthy: ${lastError instanceof Error ? lastError.message : String(lastError)}\n${stderr}`);
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`${message} (got ${actual}, expected ${expected})\nstdout:\n${stdout}\nstderr:\n${stderr}`);
  }
}

function assertJson(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function stopChild(childProcess) {
  if (childProcess.exitCode !== null || childProcess.signalCode !== null) return;
  childProcess.kill('SIGTERM');
  if (await waitForChildExit(childProcess, 5_000)) return;
  childProcess.kill('SIGKILL');
  if (!(await waitForChildExit(childProcess, 5_000))) {
    throw new Error('Server child process did not exit after SIGKILL.');
  }
}

function waitForChildExit(childProcess, timeoutMs) {
  if (childProcess.exitCode !== null || childProcess.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timeout = setTimeout(() => { childProcess.off('exit', onExit); resolve(false); }, timeoutMs);
    const onExit = () => { clearTimeout(timeout); resolve(true); };
    childProcess.once('exit', onExit);
  });
}
