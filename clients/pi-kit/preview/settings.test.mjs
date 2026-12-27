import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseEnv } from 'node:util';
import { desktopSettings } from './settings.mjs';

const seed = { primary: 'minimax-m3-cloud' };
const read = result => ({ ...parseEnv(result.settings.join('\n')) });

test('a fresh desktop keeps the public model, its endpoint and the owner search selection', () => {
  const owner = {
    OLLAMA_CLOUD_API_KEY: 'local-fixture',
    OLLAMA_CLOUD_BASE_URL: 'http://127.0.0.1:4567/v1',
    GOROMBO_WEB_SEARCH_PROVIDER: 'duckduckgo',
    GOROMBO_WEB_SEARCH_FALLBACK: 'none',
  };
  const result = desktopSettings(seed, {
    ...owner, API_SECRET: 'ignored', GOROMBO_WORKSPACE_ROOT: 'ignored',
    GOROMBO_BRAIN_API_KEY: 'ignored', GOROMBO_CONNECT_API_KEY: 'ignored',
    GOROMBO_BRAIN_BASE_URL: 'ignored', OTHER_API_KEY: 'ignored',
  });
  assert.deepEqual(result.models, seed);
  assert.deepEqual(read(result), owner);
});

test('an explicit public override removes a private backup without changing the staged config', () => {
  const staged = { ...seed, backup: 'connect-brain-astra' };
  const runpod = { RUNPOD_API_KEY: 'fixture', RUNPOD_CHAT_BASE_URL: 'http://127.0.0.1:4568/v1' };
  const result = desktopSettings(staged, { ...runpod, GOROMBO_BRAIN_API_KEY: 'ignored' }, {
    override: 'kimi-k2-6-runpod',
  });
  assert.deepEqual(result.models, { primary: 'kimi-k2-6-runpod' });
  assert.deepEqual(read(result), runpod);
  assert.equal(staged.backup, 'connect-brain-astra');
});

test('the Codex Brain URL travels with the key and a configured second card survives normal launch', () => {
  const staged = { ...seed, backup: 'codex-brain' };
  const keys = { OLLAMA_API_KEY: 'fixture', CODEX_BRAIN_LOCAL_API_KEY: 'fixture',
    CODEX_BRAIN_LOCAL_API_URL: 'http://127.0.0.1:4569/v1' };
  const result = desktopSettings(staged, keys);
  assert.deepEqual(result.models, staged);
  assert.deepEqual(read(result), keys);
});

test('the deliberate Astra check keeps its custom endpoint and excludes unrelated credentials', () => {
  const astra = { GOROMBO_BRAIN_API_KEY: 'fixture', GOROMBO_BRAIN_BASE_URL: 'http://127.0.0.1:4570/v1' };
  const options = { astra: true, astraCheck: true, override: seed.primary };
  assert.throws(() => desktopSettings(seed, {}, options), /private owner configuration/);
  const result = desktopSettings(seed, { ...astra, GITHUB_PERSONAL_ACCESS_TOKEN: 'ignored',
    OLLAMA_API_KEY: 'ignored' }, options);
  assert.deepEqual(read(result), astra);
  assert.deepEqual(result.models, { primary: 'connect-brain-astra' });
});
