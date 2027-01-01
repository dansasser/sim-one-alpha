import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseEnv } from 'node:util';
import { join, resolve } from 'node:path';
import { assertGatewaySelection, desktopSettings, gatewayCodexHome } from './settings.mjs';

const seed = { primary: 'minimax-m3-cloud' };
for (const role of ['primary', 'backup']) {
  test('preview recognizes a padded installed Codex ' + role + ' without changing the staged selection', () => {
    const padded = ' \tinstalled-codex-astra  ';
    const staged = Object.freeze({ ...seed, [role]: padded });
    const home = resolve('gateway owner');
    const profile = join(home, 'owner profile');
    const { models, settings } = desktopSettings(staged, { CODEX_HOME: profile });
    assert.equal(models[role], 'installed-codex-astra');
    assert.equal(staged[role], padded);
    assert.deepEqual(settings, []);
    assert.deepEqual(gatewayCodexHome(models, home, profile), { CODEX_HOME: profile });
    assert.deepEqual(gatewayCodexHome(staged, home), { CODEX_HOME: join(home, '.codex') });
    const override = desktopSettings(staged, {}, { override: seed.primary });
    assert.deepEqual(gatewayCodexHome(override.models, home, profile), {});
  });
}

test('preview keeps the selected CLI profile separate from isolated gateway storage', () => {
  const home = resolve('gateway owner');
  const primary = 'installed-codex-astra';
  const custom = join(home, 'private Codex');
  assert.deepEqual(gatewayCodexHome({ primary }, home), { CODEX_HOME: join(home, '.codex') });
  assert.deepEqual(gatewayCodexHome({ ...seed, backup: primary }, home, custom), { CODEX_HOME: custom });
  assert.deepEqual(gatewayCodexHome(seed, home, custom), {});
  assert.deepEqual(gatewayCodexHome({ primary: 'connect-brain-astra' }, home, custom), {});
  assert.deepEqual(desktopSettings({ primary }, { CODEX_HOME: custom }).settings, []);
});

const read = result => ({ ...parseEnv(result.settings.join('\n')) });

test('a fresh package asks for a selection and still permits an explicit override or personal Astra', () => {
  const staged = { primary: null };
  for (const primary of [null, undefined, ' ']) {
    assert.throws(() => desktopSettings({ primary }, {}), /sim-one models list.*sim-one models select KEY/);
  }
  assert.deepEqual(desktopSettings(staged, {}, { override: 'first' }).models, { primary: 'first' });
  const owner = { GOROMBO_BRAIN_API_KEY: 'fixture' };
  const personal = desktopSettings(staged, owner, { astra: true });
  assert.deepEqual(personal.models, { primary: 'connect-brain-astra' });
  assert.deepEqual(read(personal), owner);
  assert.equal(staged.primary, null);
});

test('the gateway must report the exact requested card even when two cards share a display name', () => {
  const staged = { primary: 'first', backup: 'second' };
  const { models } = desktopSettings(staged, {}, { override: ' second ' });
  const status = { modelKey: 'second', model: 'Shared name' };
  assertGatewaySelection(models.primary, status);
  for (const modelKey of ['first', 'Shared name', 'SECOND', undefined]) {
    assert.throws(() => assertGatewaySelection(models.primary, { ...status, modelKey }), /requested card/);
  }
});

test('gateway selection needs a requested card key and a usable configured display name', () => {
  assert.throws(() => assertGatewaySelection(undefined, { model: 'Example' }), /requested card/);
  for (const model of [undefined, ' ', 42]) {
    assert.throws(() => assertGatewaySelection('first', { modelKey: 'first', model }), /model label/);
  }
});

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
