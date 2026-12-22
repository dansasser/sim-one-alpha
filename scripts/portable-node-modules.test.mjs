import assert from 'node:assert/strict';
import {
  mkdirSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  dependencyLinkStaysInsideRoot, findExternalDependencyLinks,
  removeExternalDependencyLinks, stageDependencyJunctions,
} from './portable-node-modules.mjs';

test('dependency links stay inside the portable node_modules tree', () => {
  const root = join('/runtime', '.gorombo', 'sim-one-alpha', 'node_modules');
  const link = join(root, '.pnpm', 'node_modules', 'example');

  assert.equal(
    dependencyLinkStaysInsideRoot(
      link,
      '../example@1.0.0/node_modules/example',
      root,
    ),
    true,
  );
  assert.equal(
    dependencyLinkStaysInsideRoot(
      link,
      '../../../../../source-checkout/sim-one-cli',
      root,
    ),
    false,
  );
  assert.equal(
    dependencyLinkStaysInsideRoot(link, '/source-checkout/sim-one-cli', root),
    false,
  );
});

test('pnpm junctions point into the final package after the deployment and staging moves', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'sim-one-relocate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'deploy', 'node_modules');
  const stage = join(root, '.staging');
  const destination = join(root, 'node_modules');
  const dependency = join('.pnpm', 'example@1', 'node_modules', 'example');
  const scope = join('.pnpm', 'consumer@1', 'node_modules', '@scope');
  mkdirSync(join(source, dependency), { recursive: true });
  mkdirSync(join(source, scope), { recursive: true });
  writeFileSync(join(source, dependency, 'index.js'), 'export default 42;');
  for (const link of ['example', join(scope, 'nested')]) {
    symlinkSync(join(source, dependency), join(source, link), 'junction');
  }

  const restore = stageDependencyJunctions(source);
  renameSync(source, stage);
  restore(stage, destination);
  renameSync(stage, destination);
  assert.deepEqual(findExternalDependencyLinks(destination), []);
  for (const link of ['example', join(scope, 'nested')]) {
    assert.equal(realpathSync(join(destination, link)), realpathSync(join(destination, dependency)));
    assert.equal(readFileSync(join(destination, link, 'index.js'), 'utf8'), 'export default 42;');
  }
});

test('external junctions are rejected before relocation without mutating the source or target', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'sim-one-external-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'node_modules');
  const outside = join(root, 'node_modules-other');
  mkdirSync(join(source, 'inside'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(outside, 'sentinel'), 'untouched');
  symlinkSync(join(source, 'inside'), join(source, 'a'), 'junction');
  symlinkSync(outside, join(source, 'b'), 'junction');
  assert.throws(() => stageDependencyJunctions(source), /Dependency link outside/);
  assert.equal(realpathSync(join(source, 'a')), realpathSync(join(source, 'inside')));
  assert.equal(removeExternalDependencyLinks(source).length, 1);
  assert.deepEqual(findExternalDependencyLinks(source), []);
  assert.equal(readFileSync(join(outside, 'sentinel'), 'utf8'), 'untouched');
});
