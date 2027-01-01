import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  resolveScriptRuntimePath,
  resolveScriptRuntimeRoot,
} from './runtime-root.mjs';

test('parallel unit files open distinct roots before loading the gateway', t => {
  const dir = mkdtempSync(join(tmpdir(), 'unit-isolation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = new URL('./unit-test-runtime.mjs', import.meta.url);
  fixture.searchParams.set('suite', dir);
  const files = ['a', 'b'].map(id => {
    const file = join(dir, id + '.test.mjs');
    writeFileSync(file, `
      import assert from 'node:assert/strict';
      import { readFileSync, writeFileSync } from 'node:fs';
      import { dirname, join } from 'node:path';
      import { fileURLToPath } from 'node:url';
      const root = process.env.GOROMBO_RUNTIME_ROOT;
      assert.equal(dirname(dirname(root)), dirname(fileURLToPath(import.meta.url)));
      assert.ok(JSON.parse(readFileSync(join(root, 'gorombo.config.json'))).models);
      writeFileSync(join(root, 'claim'), 'unique', { flag: 'wx' });
    `);
    return file;
  });
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ['--import', fixture.href, '--test', '--test-concurrency=2', ...files], {
    encoding: 'utf8', env, windowsHide: true,
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(readdirSync(dir).filter(name => name.startsWith('worker-')).length, 2);
});

test('script runtime paths follow an explicit relocatable root', () => {
  const runtimeRoot = join(tmpdir(), 'sim-one-script-runtime', '.gorombo');
  const env = { GOROMBO_RUNTIME_ROOT: runtimeRoot };

  assert.equal(resolveScriptRuntimeRoot(env), runtimeRoot);
  assert.equal(
    resolveScriptRuntimePath('db/protocols.sqlite', env),
    join(runtimeRoot, 'db', 'protocols.sqlite'),
  );
});

test('script runtime paths reject nested roots and traversal', () => {
  const env = { GOROMBO_RUNTIME_ROOT: join(tmpdir(), 'sim-one-script-runtime', '.gorombo') };

  assert.throws(
    () => resolveScriptRuntimePath('.gorombo/db/protocols.sqlite', env),
    /nested \.gorombo/,
  );
  assert.throws(
    () => resolveScriptRuntimePath('../outside.sqlite', env),
    /outside the GOROMBO runtime root/,
  );
});
