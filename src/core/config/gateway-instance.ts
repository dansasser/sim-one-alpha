import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createGoromboRuntimePaths } from './runtime-root.js';

export const gatewayProbe = 'x-sim-one-gateway';
export const gatewayProtocol = 'sim-one-alpha/1';
const instance = gatewayProtocol + ' ' + randomUUID();

function marker(root: string, port: number) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid gateway port.');
  const dir = createGoromboRuntimePaths(root).databases;
  return { dir, file: join(dir, '.gateway-' + port + '.json') };
}

// Only the listening gateway publishes its instance. Neither the filesystem
// path nor an owner credential crosses the loopback connection.
export function publishGatewayInstance(root: string, port: number): string {
  if (matchesGatewayInstance(root, port, instance)) return instance;
  const { dir, file } = marker(root, port);
  mkdirSync(dir, { recursive: true });
  const scratch = file + '.' + randomUUID();
  writeFileSync(scratch, JSON.stringify({ root: realpathSync(root), instance }), { flag: 'wx', mode: 0o600 });
  renameSync(scratch, file);
  return instance;
}

export function matchesGatewayInstance(root: string, port: number, value: string | null): boolean {
  if (!value?.startsWith(gatewayProtocol + ' ') ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value.slice(gatewayProtocol.length + 1))) return false;
  try {
    const saved = JSON.parse(readFileSync(marker(root, port).file, 'utf8'));
    return saved.instance === value && saved.root === realpathSync(root);
  } catch {
    return false;
  }
}
