import { copyFileSync, existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { isMainThread } from 'node:worker_threads';

// Each node:test child imports the gateway independently. Establish its root
// before any module opens the session database or starts a migration.
if (isMainThread && process.env.NODE_TEST_CONTEXT) {
  const suite = new URL(import.meta.url).searchParams.get('suite');
  if (!suite) throw new Error('Missing unit test suite directory.');
  const runtime = join(mkdtempSync(join(suite, 'worker-')), '.gorombo');
  mkdirSync(runtime);
  copyFileSync(new URL('../src/core/config/gorombo.config.json', import.meta.url), join(runtime, 'gorombo.config.json'));
  // Collision and registry tests read the package's actual generated manifest.
  // A targeted source-only run may not have built the package yet.
  const manifest = new URL('../.gorombo/sim-one-alpha/builtin-capabilities.json', import.meta.url);
  if (existsSync(manifest)) {
    mkdirSync(join(runtime, 'sim-one-alpha'));
    copyFileSync(manifest, join(runtime, 'sim-one-alpha', 'builtin-capabilities.json'));
  }
  process.env.GOROMBO_RUNTIME_ROOT = runtime;
}
