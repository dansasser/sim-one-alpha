import { spawnSync } from 'node:child_process';
import { globSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const forwardedArgs = process.argv.slice(2);
// pnpm can forward its "--" separator, as in "pnpm run test:unit -- --test-name-pattern ...".
if (forwardedArgs[0] === '--') {
  forwardedArgs.shift();
}

const hasTestFileArgs = forwardedArgs.some((arg) =>
  typeof arg === 'string' && arg.endsWith('.test.js'),
);

run(process.execPath, ['scripts/clean-tsc-output.mjs']);
run(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.json']);
run(process.execPath, ['scripts/copy-runtime-config.mjs', '--tsc']);

const testFiles = hasTestFileArgs
  ? []
  : globSync('.tmp/tsc/tests/*.test.js')
      .filter((p) => !p.endsWith('.skip.test.js'))
      .sort();

if (!hasTestFileArgs && !testFiles.length) {
  throw new Error('No compiled unit tests found in .tmp/tsc/tests');
}

// Node 22 can truncate successful worker reports with --test-force-exit.
// Let the reporters drain and bound parallel language server startup on CI.
const concurrency = forwardedArgs.some((arg) => /^--test-concurrency(?:=|$)/.test(arg))
  ? []
  : ['--test-concurrency=4'];

const suite = mkdtempSync(join(tmpdir(), 'sim-one-unit-'));
const setup = new URL('./unit-test-runtime.mjs', import.meta.url);
setup.searchParams.set('suite', suite);
run(process.execPath, [
  '--import', setup.href,
  '--import',
  'data:text/javascript,import { register } from "node:module"; import { pathToFileURL } from "node:url"; register("./scripts/skill-md-loader.mjs", pathToFileURL("./"));',
  '--test',
  ...concurrency,
  ...forwardedArgs,
  ...testFiles,
], suite);
rmSync(suite, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

function run(command, args, retained) {
  const result = spawnSync(command, args, {
    stdio: 'inherit',
    windowsHide: true,
    env: { ...process.env, GOROMBO_TEST_MODE: '1' },
  });

  if (retained && (result.error || result.status !== 0)) {
    console.error('Failed test runtimes retained in', retained);
  }
  if (result.error) {
    throw result.error;
  }

  if (typeof result.status === 'number' && result.status !== 0) {
    process.exit(result.status);
  }

  if (result.signal) {
    throw new Error(`${command} exited from signal ${result.signal}`);
  }
}
