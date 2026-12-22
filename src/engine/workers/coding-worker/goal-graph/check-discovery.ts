import { createHash } from 'node:crypto';

/**
 * Check auto-discovery (delivery slice 3). Find the target repo's own check
 * command without manual configuration. Precedence (first confident match
 * wins):
 *
 *   1. package.json `scripts.test`  → `<pm> test` (pm from lockfiles)
 *   2. Makefile `test:` target      → `make test`
 *   3. CI workflow test steps       → the first confident `run:` command
 *   4. Known runner configs         → jest / vitest / mocha
 *
 * Nothing found => null (the caller routes to the honest no-checks path).
 * Pure over the reader seam: unit-tested with in-memory fixtures. Ported from
 * the proven flue-coding-agent `check-discovery.ts`.
 */

/** A check command discovered in the target repository, with provenance. */
export interface DiscoveredGoalCheck {
  /** The command to run (e.g. "npm test", "make test", "npx jest"). */
  command: string;
  /** Human-readable provenance (e.g. "package.json scripts.test → npm test"). */
  source: string;
  /** sha256 prefix of package.json contents at discovery time ('' when absent). */
  manifestHash: string;
}

/** File-reading seam — the workspace surface run_checks uses. */
export interface GoalDiscoveryReader {
  exists(path: string): Promise<boolean>;
  readFile(path: string): Promise<string>;
  readdir(path: string): Promise<string[]>;
}

/** The npm-init placeholder test script is not a real check. */
const TEST_SCRIPT_PLACEHOLDER = 'no test specified';

/** Content-keyed manifest hash (16-hex prefix) — the cache-validity key. */
export function packageManifestHash(rawPackageJson: string): string {
  return createHash('sha256').update(rawPackageJson).digest('hex').slice(0, 16);
}

/** Matches a Makefile target definition line (`test:` at column 0). */
const MAKE_TEST_TARGET = /^test\s*:/m;

/** Confident CI `run:` test commands, longest-alternative-first. */
const CI_TEST_RUN =
  /^[ \t]*(?:-[ \t]+)?run:[ \t]*((?:(?:npm|pnpm|yarn|bun)(?: (?:run|exec))? test(?:[:.-][\w:.-]+)?|make test|pytest|go test|cargo test|node --test)(?:[ \t]+[^&|;<>\x60$\r\n]*)?)[ \t]*\r?$/m;

interface RunnerConfig {
  name: string;
  paths: string[];
  command: string;
}

const RUNNER_CONFIGS: RunnerConfig[] = [
  {
    name: 'jest',
    paths: ['jest.config.js', 'jest.config.ts', 'jest.config.mjs', 'jest.config.cjs', 'jest.config.json'],
    command: 'npx jest',
  },
  {
    name: 'vitest',
    paths: ['vitest.config.js', 'vitest.config.ts', 'vitest.config.mjs'],
    command: 'npx vitest run',
  },
  {
    name: 'mocha',
    paths: ['.mocharc.json', '.mocharc.yml', '.mocharc.yaml', '.mocharc.js', '.mocharc.cjs'],
    command: 'npx mocha',
  },
];

async function detectPackageManager(reader: GoalDiscoveryReader): Promise<string> {
  if (await reader.exists('pnpm-lock.yaml')) return 'pnpm';
  if (await reader.exists('yarn.lock')) return 'yarn';
  if ((await reader.exists('bun.lockb')) || (await reader.exists('bun.lock'))) return 'bun';
  return 'npm';
}

async function fromPackageJson(
  reader: GoalDiscoveryReader,
  manifestHash: string,
): Promise<DiscoveredGoalCheck | null> {
  let pkg: { scripts?: Record<string, string> };
  try {
    pkg = JSON.parse(await reader.readFile('package.json'));
  } catch {
    return null; // malformed manifest — fall through to the next level
  }
  const test = pkg.scripts?.test?.trim();
  if (!test || test.includes(TEST_SCRIPT_PLACEHOLDER)) return null;
  const pm = await detectPackageManager(reader);
  return {
    command: `${pm} test`,
    source: `package.json scripts.test → ${pm} test`,
    manifestHash,
  };
}

async function fromMakefile(
  reader: GoalDiscoveryReader,
  manifestHash: string,
): Promise<DiscoveredGoalCheck | null> {
  if (!(await reader.exists('Makefile'))) return null;
  let text: string;
  try {
    text = await reader.readFile('Makefile');
  } catch {
    return null;
  }
  if (!MAKE_TEST_TARGET.test(text)) return null;
  return { command: 'make test', source: 'Makefile test target', manifestHash };
}

async function fromCiWorkflows(
  reader: GoalDiscoveryReader,
  manifestHash: string,
): Promise<DiscoveredGoalCheck | null> {
  let files: string[];
  try {
    if (!(await reader.exists('.github/workflows'))) return null;
    files = await reader.readdir('.github/workflows');
  } catch {
    return null; // listing unavailable — degrade to the next level
  }
  for (const name of files.filter((f) => /\.ya?ml$/i.test(f)).sort()) {
    let text: string;
    try {
      text = await reader.readFile(`.github/workflows/${name}`);
    } catch {
      continue;
    }
    const m = text.match(CI_TEST_RUN);
    if (m) {
      const command = m[1].trim();
      return {
        command,
        source: `.github/workflows/${name} test step → ${command}`,
        manifestHash,
      };
    }
  }
  return null;
}

async function fromRunnerConfig(
  reader: GoalDiscoveryReader,
  manifestHash: string,
): Promise<DiscoveredGoalCheck | null> {
  for (const runner of RUNNER_CONFIGS) {
    for (const p of runner.paths) {
      if (await reader.exists(p)) {
        return {
          command: runner.command,
          source: `${runner.name} config (${p}) → ${runner.command}`,
          manifestHash,
        };
      }
    }
  }
  return null;
}

/**
 * Discover the repo's check command by precedence. Returns null when nothing
 * confident is found. `manifestHash` keys the caller's per-workspace cache:
 * re-discover when it changes.
 */
export async function discoverCheck(reader: GoalDiscoveryReader): Promise<DiscoveredGoalCheck | null> {
  let manifestHash = '';
  let hasPackageJson = false;
  if (await reader.exists('package.json')) {
    hasPackageJson = true;
    try {
      manifestHash = packageManifestHash(await reader.readFile('package.json'));
    } catch {
      manifestHash = '';
    }
  }

  const levels: Array<() => Promise<DiscoveredGoalCheck | null>> = [
    ...(hasPackageJson ? [() => fromPackageJson(reader, manifestHash)] : []),
    () => fromMakefile(reader, manifestHash),
    () => fromCiWorkflows(reader, manifestHash),
    () => fromRunnerConfig(reader, manifestHash),
  ];
  for (const level of levels) {
    const found = await level();
    if (found) return found;
  }
  return null;
}