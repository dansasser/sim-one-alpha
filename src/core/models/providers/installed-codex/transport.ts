import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { CodexError } from './transcript.js';

export interface CodexTransport {
  lines: AsyncIterable<string>;
  send(message: object): void;
  close(): void;
}

// Codex owns its sign-in and credential store. Never pass the gateway's full
// environment, provider keys, connector secrets or Node startup options.
export function codexEnvironment(host: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const key of [
    'PATH', 'HOME', 'USER', 'USERPROFILE', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'LANG',
    'LOCALAPPDATA', 'APPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR',
    'DBUS_SESSION_BUS_ADDRESS', 'CODEX_HOME',
  ]) {
    if (host[key] !== undefined) result[key] = host[key];
  }
  return result;
}

export function launchCodex(): CodexTransport {
  return connectPipes(spawn('codex', ['app-server', '--listen', 'stdio://'], {
    cwd: homedir(),
    env: codexEnvironment(process.env),
    windowsHide: true,
    shell: false,
    stdio: ['pipe', 'pipe', 'ignore'],
  }));
}

export function connectPipes(child: ChildProcessByStdio<Writable, Readable, null>): CodexTransport {
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let failed = false;
  const unavailable = () => { failed = true; lines.close(); };
  child.once('error', unavailable);
  child.stdin.on('error', unavailable);
  lines.on('error', unavailable);
  return {
    lines: (async function* () {
      for await (const line of lines) yield line;
      if (failed) {
        throw new CodexError('Cannot start or communicate with codex on the gateway PATH. Check the installed Codex CLI.');
      }
    })(),
    send(message) {
      child.stdin.write(JSON.stringify(message) + '\n');
    },
    close() {
      lines.close();
      child.stdin.destroy();
      child.stdout.destroy();
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      child.kill();
      const deadline = setTimeout(() => child.kill('SIGKILL'), 1500);
      deadline.unref();
      child.once('close', () => clearTimeout(deadline));
    },
  };
}
