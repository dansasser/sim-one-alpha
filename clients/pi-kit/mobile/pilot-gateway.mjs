// Isolated Linux fixture. The immutable package is shared. State, secrets and provider are per trial.
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startDeterministicChatProvider } from '../../../scripts/deterministic-chat-provider.mjs';

export async function startGateway(build, secret) {
  assert.equal(process.platform, 'linux');
  assert.match(secret, /^[a-f0-9-]{36}$/);
  const state = mkdtempSync(join(tmpdir(), 'simone-mobile-'));
  const work = join(state, '.gorombo');
  let server, provider;

  async function close() {
    try {
      if (server && server.exitCode === null && server.signalCode === null) {
        const exit = once(server, 'exit');
        const timer = setTimeout(() => server.kill('SIGKILL'), 16000);
        try {
          if (server.connected) server.disconnect();
          await exit;
        } finally { clearTimeout(timer); }
      }
    } finally {
      await provider?.close();
      rmSync(state, { recursive: true, force: true });
    }
  }

  try {
    provider = await startDeterministicChatProvider({
      reply: (input) => ({
        role: 'assistant',
        content: JSON.stringify(input.messages).includes('Phonecheck') ? 'Private phone reply' : 'Desktop marker',
      }),
    });
    for (const folder of ['db', 'project']) mkdirSync(join(work, folder), { recursive: true, mode: 0o700 });
    execFileSync('cp', ['-al', resolve(build, 'sim-one-alpha'), work]);
    const config = JSON.parse(readFileSync(join(build, 'gorombo.config.json')));
    config.models.primary = 'kimi-k2-6-runpod';
    delete config.models.backup;
    Object.assign(config.storage, {
      sessionDatabasePath: join(work, 'db/sessions.sqlite'), flueV2DatabasePath: join(work, 'db/flue-v2.sqlite'),
      flueDatabasePath: join(work, 'db/legacy.sqlite'), vectorStorePath: join(work, 'vector'),
    });
    writeFileSync(join(work, 'gorombo.config.json'), JSON.stringify(config));
    const settings = join(work, 'sim-one.config');
    writeFileSync(settings, [
      'API_SECRET=' + secret, 'GOROMBO_WORKSPACE_ROOT=' + JSON.stringify(join(work, 'project')),
      'RUNPOD_API_KEY=fixture', 'RUNPOD_CHAT_BASE_URL=' + provider.baseUrl,
      'GOROMBO_BRAIN_API_KEY=fixture', 'GOROMBO_BRAIN_BASE_URL=' + provider.baseUrl,
      'CODEX_BRAIN_LOCAL_API_KEY=fixture', 'CODEX_BRAIN_LOCAL_API_URL=' + provider.baseUrl,
      'TELEGRAM_BOT_TOKEN=fixture', 'TELEGRAM_WEBHOOK_SECRET_TOKEN=fixture', '',
    ].join('\n'), { mode: 0o600 });
    const listener = createServer().listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const port = listener.address().port;
    listener.close();
    await once(listener, 'close');
    server = fork(new URL('../preview/gateway.mjs', import.meta.url), [], {
      cwd: work, execArgv: ['--env-file=' + settings], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { HOME: state, PATH: dirname(process.execPath) + ':/usr/bin:/bin', PORT: String(port),
        GOROMBO_RUNTIME_ROOT: work, GOROMBO_TEST_MODE: '1' },
    });
    const ready = await Promise.race([once(server, 'message').then(([m]) => m.ready),
      once(server, 'exit').then(() => false), delay(45000, false, { ref: false })]);
    assert(ready, 'SIM-ONE failed to start');
    return { port, requestCount: provider.requestCount, close };
  } catch (err) {
    await close();
    throw err;
  }
}
