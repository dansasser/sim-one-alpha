import assert from 'node:assert/strict';
import test from 'node:test';
import { rmSync, mkdirSync, existsSync, cpSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadUserWorkers } from '../engine/capabilities/worker-loader.js';
import { createCapabilityStore } from '../engine/capabilities/capability-store.js';
import type { CapabilityRecord } from '../engine/capabilities/types.js';

let tempDir: string;
let tempCapabilitiesDir: string;
let tempDbPath: string;

function makeWorkerRecord(id: string): CapabilityRecord {
  const now = new Date().toISOString();
  return {
    id,
    kind: 'worker',
    name: `Test Worker ${id}`,
    description: 'A test worker',
    source: 'local',
    sourceRef: '/tmp/test',
    version: null,
    enabled: true,
    config: {},
    installedAt: now,
    updatedAt: now,
    installedBy: 'cli',
  };
}

test('worker-loader: loads worker with workspace files', async () => {
  const workerId = 'test-worker-with-ws';
  const workerDir = resolve(tempCapabilitiesDir, 'workers', workerId);
  mkdirSync(workerDir, { recursive: true });
  mkdirSync(resolve(workerDir, 'workspace'), { recursive: true });

  // Copy fixture files
  const fixtureDir = resolve(process.cwd(), 'src', 'tests', 'fixtures', 'capabilities', 'test-worker');
  cpSync(resolve(fixtureDir, 'index.mjs'), resolve(workerDir, 'index.mjs'));
  cpSync(resolve(fixtureDir, 'workspace', 'USER.md'), resolve(workerDir, 'workspace', 'USER.md'));
  cpSync(resolve(fixtureDir, 'workspace', 'TOOLS.md'), resolve(workerDir, 'workspace', 'TOOLS.md'));

  const store = createCapabilityStore({ dbPath: tempDbPath });
  try {
    store.insert(makeWorkerRecord(workerId));
  } finally {
    store.close();
  }

  const records = [makeWorkerRecord(workerId)];
  const result = await loadUserWorkers(records, { GOROMBO_CAPABILITIES_DIR: tempCapabilitiesDir });

  assert.equal(result.subagents.length, 1, 'should load 1 subagent');
  assert.equal(result.subagents[0].name, 'test-worker', 'subagent name should match');
  assert.equal(result.subagents[0].model, undefined, 'the delegate must inherit the current Flue attempt');
  const instructions = result.subagents[0].agent();
  assert.ok(instructions, 'subagent should have instructions');
  assert.ok(
    instructions.includes('test worker'),
    `instructions should include workspace content, got: ${instructions.slice(0, 200)}`,
  );
  assert.equal(result.errors.length, 0, 'should have no errors');
});

test('worker-loader: configured card keys and module specifiers must resolve to one valid chat card', async () => {
  const load = async (id: string, config: CapabilityRecord['config'], models: (string | undefined)[], keyed = true) => {
    const folder = resolve(tempCapabilitiesDir, 'workers', id);
    mkdirSync(resolve(folder, 'workspace'), { recursive: true });
    writeFileSync(resolve(folder, 'workspace', 'USER.md'), 'Test worker');
    writeFileSync(resolve(folder, 'index.mjs'), `export default [${models.map((model, i) =>
      `{name:"fixture-${i}",description:"Test worker",agent:()=>"ok",model:${JSON.stringify(model)}}`
    ).join(',')}];`);
    return loadUserWorkers([{ ...makeWorkerRecord(id), config }], {
      GOROMBO_CAPABILITIES_DIR: tempCapabilitiesDir, ...(keyed ? { RUNPOD_API_KEY: 'fixture' } : {}),
    });
  };
  const key = 'kimi-k2-6-runpod';
  const specifier = 'runpod/kimi-k2.6';
  const installed = 'installed-codex-astra';
  assert.equal((await load('explicit', { workerModelCard: key }, [undefined])).subagents[0].model, specifier);
  assert.equal((await load('alias', { modelCard: installed }, [undefined], false)).subagents[0].model,
    'installed-codex/gpt-6.3-astra');
  assert.equal((await load('agreed', { modelCard: key }, [specifier])).subagents[0].model, specifier);
  assert.equal((await load('module', {}, [specifier])).subagents[0].model, specifier);
  for (const result of [
    await load('key-conflict', { workerModelCard: key, modelCard: installed }, [undefined]),
    await load('module-conflict', { workerModelCard: installed }, [specifier]),
    await load('no-credentials', { workerModelCard: key }, [undefined], false),
    await load('unknown-key', { modelCard: 'missing' }, [undefined]),
    await load('empty-key', { modelCard: '' }, [undefined]),
    await load('mixed-export', {}, [specifier, 'unknown/provider']),
    await load('embedding', {}, ['onnx-local/all-minilm-l6-v2']),
  ]) {
    assert.equal(result.subagents.length, 0);
    assert.equal(result.errors.length, 1);
  }
});

test('worker-loader: fails closed when workspace is missing', async () => {
  const workerId = 'test-worker-no-ws';
  const workerDir = resolve(tempCapabilitiesDir, 'workers', workerId);
  mkdirSync(workerDir, { recursive: true });

  // Only index.mjs, no workspace/
  const fixtureDir = resolve(process.cwd(), 'src', 'tests', 'fixtures', 'capabilities', 'test-worker');
  cpSync(resolve(fixtureDir, 'index.mjs'), resolve(workerDir, 'index.mjs'));

  const store = createCapabilityStore({ dbPath: tempDbPath });
  try {
    store.insert(makeWorkerRecord(workerId));
  } finally {
    store.close();
  }

  const records = [makeWorkerRecord(workerId)];
  const result = await loadUserWorkers(records, { GOROMBO_CAPABILITIES_DIR: tempCapabilitiesDir });

  assert.equal(result.subagents.length, 0, 'should load 0 subagents (fail closed)');
  assert.equal(result.errors.length, 1, 'should report 1 error');
  assert.ok(result.errors[0].error.includes('workspace'), `error should mention workspace, got: ${result.errors[0].error}`);
});

test('worker-loader: reports error for invalid module', async () => {
  const workerId = 'test-worker-bad';
  const workerDir = resolve(tempCapabilitiesDir, 'workers', workerId);
  mkdirSync(workerDir, { recursive: true });

  // Write an invalid module with no defineSubagent export.
  const { writeFileSync } = await import('node:fs');
  writeFileSync(resolve(workerDir, 'index.mjs'), 'export default {};\n');

  const records = [makeWorkerRecord(workerId)];
  const result = await loadUserWorkers(records, { GOROMBO_CAPABILITIES_DIR: tempCapabilitiesDir });

  assert.equal(result.subagents.length, 0, 'should load 0 subagents');
  assert.ok(result.errors.length >= 1, 'should report at least 1 error');
});

test('worker-loader: returns empty for empty input', async () => {
  const result = await loadUserWorkers([], { GOROMBO_CAPABILITIES_DIR: tempCapabilitiesDir });
  assert.equal(result.subagents.length, 0);
  assert.equal(result.errors.length, 0);
});

test.before(() => {
  tempDir = resolve(process.cwd(), '.tmp', 'test-worker-loader');
  tempCapabilitiesDir = resolve(tempDir, 'capabilities');
  tempDbPath = resolve(tempDir, 'capabilities-worker-test.sqlite');
  mkdirSync(tempDir, { recursive: true });
  mkdirSync(tempCapabilitiesDir, { recursive: true });
});

test.after(() => {
  if (existsSync(tempDir)) {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
