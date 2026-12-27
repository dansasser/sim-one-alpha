import assert from 'node:assert/strict';
import test from 'node:test';
import { loadGoromboConfig, validateGoromboConfig } from '../core/config/index.js';

test('GOROMBO config loads the development fixture independently of release packaging', () => {
  const config = loadGoromboConfig();

  assert.deepEqual(config.models, { primary: 'minimax-m3-cloud' });
});

test('only explicit null with no backup denotes a fresh owner selection', () => {
  assert.deepEqual(validateGoromboConfig({ version: 1, models: { primary: null } }).models, { primary: null });
  for (const models of [
    { primary: ' ' }, { primary: false }, { primary: null, backup: 'codex-brain' },
    { primary: 'codex-brain', backup: '' }, { primary: 'codex-brain', backup: 123 },
  ]) {
    assert.throws(() => validateGoromboConfig({ version: 1, models }), /models\./);
  }
});

test('GOROMBO config validates the main model config shape', () => {
  assert.throws(() => validateGoromboConfig({}, 'test config'), /must declare "version": 1/);
  assert.throws(
    () =>
      validateGoromboConfig({
        version: 1,
        models: {},
      }, 'test config'),
    /models.primary as a model card key/,
  );
});

test('GOROMBO config rejects invalid storage paths instead of falling back to defaults', () => {
  assert.throws(
    () =>
      validateGoromboConfig({
        version: 1,
        models: {
          primary: 'minimax-m3-cloud',
        },
        storage: {
          flueDatabasePath: '',
        },
      }, 'test config'),
    /validateStorageConfig storage\.flueDatabasePath must be a non-empty string/,
  );

  assert.throws(
    () =>
      validateGoromboConfig({
        version: 1,
        models: {
          primary: 'minimax-m3-cloud',
        },
        storage: {
          sessionDatabasePath: 42,
        },
      }, 'test config'),
    /validateStorageConfig storage\.sessionDatabasePath must be a non-empty string/,
  );
});

test('shipped runtime config declares the structured-memory block with conservative defaults', () => {
  const config = loadGoromboConfig();
  assert.equal(typeof config.memory, 'object');
  assert.notEqual(config.memory, null);
  const memory = config.memory as Record<string, unknown>;
  assert.equal(memory.enabled, true);
  assert.equal(memory.backend, 'sqlite');
  assert.equal(memory.defaultLimit, 10);
  assert.equal(memory.maxContextTokens, 1500);
  assert.equal(memory.enableSemanticNotes, true);
  assert.equal(memory.retentionDays, 30);
  assert.equal(memory.archiveDeleteDays, 365);
  assert.equal(memory.maxChecklistDepth, 5);
});
