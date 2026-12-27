import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { matchesGatewayInstance, publishGatewayInstance } from '../core/config/gateway-instance.js';

test('local reuse requires the current instance, protocol, port and canonical root', t => {
  const temp = mkdtempSync(join(tmpdir(), 'sim-one-instance-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, 'first', '.gorombo');
  const copy = join(temp, 'copy', '.gorombo');
  const file = join('db', '.gateway-4321.json');
  const instance = publishGatewayInstance(root, 4321);
  assert.equal(publishGatewayInstance(root, 4321), instance);
  assert.equal(matchesGatewayInstance(root, 4321, instance), true);
  assert.equal(matchesGatewayInstance(root, 4322, instance), false);
  assert.equal(matchesGatewayInstance(root, 4321, null), false);
  assert.equal(matchesGatewayInstance(root, 4321, instance.replace('/1 ', '/2 ')), false);
  assert.equal(matchesGatewayInstance(root, 4321, 'sim-one-alpha/1 00000000-0000-0000-0000-000000000000'), false);
  mkdirSync(join(copy, 'db'), { recursive: true });
  copyFileSync(join(root, file), join(copy, file));
  assert.equal(matchesGatewayInstance(copy, 4321, instance), false);
  writeFileSync(join(root, file), '{');
  assert.equal(matchesGatewayInstance(root, 4321, instance), false);
  assert.throws(() => publishGatewayInstance(root, 65536), /port/);
});
