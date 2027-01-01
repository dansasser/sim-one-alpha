import { createHash } from 'node:crypto';
import { defineTool, type ToolDefinition } from '@flue/runtime';
import * as v from 'valibot';
import {
  GOAL_LOOP_BUDGET_PROFILES,
  NO_GOAL_BRIEF,
  NO_GOAL_DISCOVERY,
  ProposedGoalTaskGraphSchema,
  type GoalCheckRun,
  type GoalCheckSpec,
  type GoalLoopBudgetProfile,
  type GoalLoopBudgets,
} from '../../../../core/schemas/goal-graph.js';
import {
  GOAL_CHECK_NEVER_RAN,
  GOAL_NO_CHECKS_SIGNATURE,
  evaluateCompletionGate,
  recordBlockedReport,
  recordCompletion,
  type GoalGitDisciplineSnapshot,
} from './loop-brain.js';
import { applyGoalGraphUpdate, MAX_GOAL_GRAPH_NODES } from './plan-validation.js';
import {
  discoverCheck,
  packageManifestHash,
  type DiscoveredGoalCheck,
  type GoalDiscoveryReader,
} from './check-discovery.js';
import { runGoalGraphSeam } from './goal-graph-seam.js';
import type { GoalGraphStatePort } from './goal-graph-state.js';

/**
 * Goal-graph worker-local tools (delivery slice 3).
 *
 * Typed SIM-ONE tool factories over the D15 state port: `update_plan`,
 * `run_checks`, `mark_task_complete`, `report_blocked`, `git_snapshot`, and
 * `assemble_conventions_brief`. Task identity comes from the port (resolved by
 * the worker agent from the delivered task prompt) — never from model input,
 * so a run cannot reach another task's state through tool arguments.
 *
 * Behavior mirrors the proven flue-coding-agent tools: bounded outputs,
 * auto-discovered checks, idempotent conventions brief, tool-enforced
 * completion refusal, and the git-discipline settlement gate.
 */

/** Per-check wall-clock deadline (mirrors flue-coding-agent). */
const CHECK_TIMEOUT_MS = 120_000;
/** Failures are returned verbosely (this many chars); success stays terse. */
const FAIL_CAP = 6_000;
const PASS_CAP = 500;

function bound(text: string, cap: number): string {
  if (text.length <= cap) return text;
  return `${text.slice(0, cap)}\n... [truncated ${text.length - cap} chars]`;
}

// ---------------------------------------------------------------------------
// Git state readers (read-only; the gate is the teeth, these are the eyes)
// ---------------------------------------------------------------------------

interface ExecLike {
  exec(
    command: string,
    options?: { signal?: AbortSignal; timeoutSeconds?: number; cwd?: string },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

/** Model-facing read-only git snapshot (mirrors flue-coding-agent GitSnapshot). */
export type GoalGitSnapshot = {
  isRepo: boolean;
  branch: string | null;
  dirtyFiles: string[];
  recentCommits: string[];
  agentBranches: string[];
};

const DIRTY_CAP = 50;
const COMMITS_CAP = 10;

function lines(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

/** Read the git state. Never mutates anything. */
export async function readGoalGitState(
  sandbox: ExecLike,
  signal?: AbortSignal,
): Promise<GoalGitSnapshot> {
  const inside = await sandbox.exec('git rev-parse --is-inside-work-tree', { signal });
  if (inside.exitCode !== 0) {
    return { isRepo: false, branch: null, dirtyFiles: [], recentCommits: [], agentBranches: [] };
  }
  const branch = await sandbox.exec('git rev-parse --abbrev-ref HEAD', { signal });
  const status = await sandbox.exec('git status --porcelain', { signal });
  const log = await sandbox.exec('git log --oneline -10', { signal });
  const branches = await sandbox.exec('git branch --list "agent/*" --format="%(refname:short)"', {
    signal,
  });
  return {
    isRepo: true,
    branch: branch.exitCode === 0 ? branch.stdout.trim() : null,
    dirtyFiles: status.exitCode === 0 ? lines(status.stdout).slice(0, DIRTY_CAP) : [],
    recentCommits: log.exitCode === 0 ? lines(log.stdout).slice(0, COMMITS_CAP) : [],
    agentBranches: branches.exitCode === 0 ? lines(branches.stdout) : [],
  };
}

/**
 * Find the repo's default branch: main, then master, then origin/HEAD.
 * Null when none can be established.
 */
export async function findGoalDefaultBranch(
  sandbox: ExecLike,
  signal?: AbortSignal,
): Promise<string | null> {
  for (const candidate of ['main', 'master']) {
    const r = await sandbox.exec(`git rev-parse --verify ${candidate}`, { signal });
    if (r.exitCode === 0) return candidate;
  }
  const r = await sandbox.exec('git symbolic-ref refs/remotes/origin/HEAD', { signal });
  if (r.exitCode === 0) {
    const name = r.stdout.trim().replace(/^refs\/remotes\/origin\//, '');
    if (name && name !== 'origin/HEAD' && !UNSAFE_BRANCH.test(name)) return name;
  }
  return null;
}

/** Branch names the git-discipline gate refuses to interpolate into commands. */
const UNSAFE_BRANCH = /[^a-zA-Z0-9_./-]|^-/;

/**
 * Build the git-discipline snapshot the completion gate consumes: the read-only
 * git state plus the default branch and each agent branch's commit count beyond
 * it. Never mutates anything.
 */
export async function buildGoalGitDisciplineSnapshot(
  sandbox: ExecLike,
  signal?: AbortSignal,
): Promise<GoalGitDisciplineSnapshot> {
  const snap = await readGoalGitState(sandbox, signal);
  if (!snap.isRepo) {
    return { isRepo: false, branch: null, defaultBranch: null, dirtyFiles: [], agentBranches: [] };
  }
  const defaultBranch = await findGoalDefaultBranch(sandbox, signal);
  const agentBranches: Array<{ name: string; aheadOfDefault: number }> = [];
  if (defaultBranch !== null) {
    for (const name of snap.agentBranches) {
      if (UNSAFE_BRANCH.test(name)) {
        agentBranches.push({ name, aheadOfDefault: 0 });
        continue;
      }
      const ahead = await sandbox.exec(`git rev-list --count ${defaultBranch}..${name}`, {
        signal,
      });
      const count = Number.parseInt(ahead.stdout.trim(), 10);
      agentBranches.push({
        name,
        aheadOfDefault: ahead.exitCode === 0 && Number.isFinite(count) ? count : 0,
      });
    }
  }
  return {
    isRepo: true,
    branch: snap.branch,
    defaultBranch,
    dirtyFiles: snap.dirtyFiles,
    agentBranches,
  };
}

// ---------------------------------------------------------------------------
// Check loading (agent-checks.json precedence + discovery cache)
// ---------------------------------------------------------------------------

interface LoadResult {
  specs: GoalCheckSpec[] | null;
  /** Provenance of a discovered command (null for explicit agent-checks.json). */
  discovered: { command: string; source: string } | null;
  /** Cache write to persist alongside the check outcome (null when unchanged). */
  cacheWrite: DiscoveredGoalCheck | null;
}

async function loadGoalChecks(
  sandbox: GoalDiscoveryReader,
  cachedCommand: string,
  cachedSource: string,
  cachedManifestHash: string,
): Promise<LoadResult> {
  if (await sandbox.exists('agent-checks.json')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await sandbox.readFile('agent-checks.json'));
    } catch {
      throw new Error('agent-checks.json is not valid JSON.');
    }
    const checks = (parsed as { checks?: unknown }).checks;
    if (
      !Array.isArray(checks) ||
      checks.length === 0 ||
      !checks.every(
        (c) =>
          typeof c === 'object' &&
          c !== null &&
          typeof (c as GoalCheckSpec).name === 'string' &&
          typeof (c as GoalCheckSpec).command === 'string' &&
          (c as GoalCheckSpec).command.trim().length > 0,
      )
    ) {
      throw new Error(
        'agent-checks.json must contain a non-empty "checks" array of {name, command}.',
      );
    }
    return { specs: checks as GoalCheckSpec[], discovered: null, cacheWrite: null };
  }

  // Auto-discovery with the per-workspace cache: re-discover only when the
  // cache is empty or the package.json manifest changed.
  let currentHash = '';
  if (await sandbox.exists('package.json')) {
    try {
      currentHash = packageManifestHash(await sandbox.readFile('package.json'));
    } catch {
      currentHash = '';
    }
  }
  if (cachedCommand !== '' && cachedManifestHash === currentHash) {
    return {
      specs: [{ name: 'test', command: cachedCommand }],
      discovered: { command: cachedCommand, source: cachedSource },
      cacheWrite: null,
    };
  }
  const fresh = await discoverCheck(sandbox);
  if (fresh) {
    return {
      specs: [{ name: 'test', command: fresh.command }],
      discovered: { command: fresh.command, source: fresh.source },
      cacheWrite: fresh,
    };
  }
  return { specs: null, discovered: null, cacheWrite: null };
}

// ---------------------------------------------------------------------------
// Conventions brief assembly
// ---------------------------------------------------------------------------

/** Per-file content cap (chars). */
const BRIEF_FILE_CAP = 1_500;
/** Total brief cap (chars). */
const BRIEF_CAP = 8_000;
/** Cap on .claude/*.md files folded in. */
const CLAUDE_FILES_CAP = 3;

const BRIEF_FILES = [
  'CONTRIBUTING.md',
  'README.md',
  'AGENTS.md',
  'CLAUDE.md',
  '.prettierrc',
  '.prettierrc.json',
  '.prettierrc.js',
  '.oxlintrc.json',
  'oxlint.config.ts',
  'eslint.config.js',
  '.eslintrc.json',
  'tsconfig.json',
];

function boundTrimmed(text: string, cap: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= cap) return trimmed;
  return `${trimmed.slice(0, cap)}\n... [truncated]`;
}

async function briefSection(
  reader: GoalDiscoveryReader & ExecLike,
  label: string,
  cap: number,
): Promise<string | null> {
  try {
    if (!(await reader.exists(label))) return null;
    const text = await reader.readFile(label);
    if (!text.trim()) return null;
    return `### ${label}\n${boundTrimmed(text, cap)}`;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Tool factory
// ---------------------------------------------------------------------------

export interface GoalGraphToolsOptions {
  port: GoalGraphStatePort;
  /** Inject the worker-owned execution boundary, never the parent's harness. */
  getSandbox: () => Promise<ExecLike & GoalDiscoveryReader>;
  /** Only a read-only snapshot can select a discovered checkout. Checks stay bound to the task. */
  resolveGitReadCwd?: (repoRelativePath?: string) => Promise<string | undefined>;
  workspaceDigest: () => Promise<string>;
  delegate?: boolean;
  profile: GoalLoopBudgetProfile;
  /** Budget override; defaults to the D16 profile values. */
  budgets?: GoalLoopBudgets;
}

export type GoalGraphToolName =
  | 'update_plan'
  | 'run_checks'
  | 'mark_task_complete'
  | 'report_blocked'
  | 'git_snapshot'
  | 'assemble_conventions_brief';

/**
 * The goal-graph tool suite. None of these tools mutates workspace files or
 * git state directly — they mutate durable goal state through the sanctioned
 * task-run store (D15) and execute the repo's own check commands through the
 * worker sandbox. Workspace mutations remain gated by the existing
 * approval-gated edit/git tools.
 */
export function createGoalGraphTools(options: GoalGraphToolsOptions): ToolDefinition[] {
  const { port, profile } = options;

  return [
    defineTool({
      name: 'update_plan',
      description:
        `Create or revise the task graph for this goal. Pass the WHOLE graph each call: nodes with ids, titles, statuses (pending/running/verified/blocked/failed), and dependsOn. Pass the CURRENT revision (the last accepted result's revision — do not increment). A trivial task still gets at least one node (max ${MAX_GOAL_GRAPH_NODES}). 'verified' requires evidence; reopening a verified node (status back to pending) requires a reopenReason and resets its dependents. Status flow: pending -> running -> verified (with evidence).`,
      input: ProposedGoalTaskGraphSchema,
      async run({ data }) {
        const state = await port.read();
        const result = applyGoalGraphUpdate(data, state.graph);
        if (!result.ok) {
          return { output: { ok: false, errors: result.errors } };
        }
        await port.mutate((previous) => ({
          ...previous, graph: result.graph,
          ...(result.reopened.length || result.resetDependents.length ? { lastCheck: null } : {}),
        }));
        return {
          output: {
            ok: true,
            revision: result.graph.revision,
            readyIds: result.readyIds,
            reopened: result.reopened,
            resetDependents: result.resetDependents,
            nodes: result.graph.nodes,
          },
        };
      },
    }),

    defineTool({
      name: 'run_checks',
      description:
        "Run the target repository's project checks — from agent-checks.json, or auto-discovered (package.json test script → Makefile → CI workflows → jest/vitest/mocha configs) — and report pass/fail. The output includes what was discovered and where. Call this after every meaningful change to verify the workspace is healthy. Completion cannot be declared while checks fail or have never run. Returns each check's name, exit code, and bounded output.",
      input: v.object({}),
      async run({ signal }) {
        const sandbox = await options.getSandbox();
        const state = await port.mutate(previous => ({ ...previous, lastCheck: null }));
        const cached = state.discoveredCheck ?? NO_GOAL_DISCOVERY;
        const { specs, discovered, cacheWrite } = await loadGoalChecks(
          sandbox,
          cached.command,
          cached.source,
          cached.manifestHash,
        );

        if (specs === null) {
          // Record the no-checks outcome so the goal loop can recognize it
          // (completion can never be evidenced here; the loop routes to an
          // honest blocked report instead of burning budget).
          const lastCheck: GoalCheckRun = {
            signature: GOAL_NO_CHECKS_SIGNATURE,
            passed: false,
            ranAt: new Date().toISOString(),
            results: [
              {
                name: 'configuration',
                exitCode: -1,
                output: 'No checks are configured or discoverable for this repository.',
              },
            ],
          };
          await port.mutate((previous) => ({ ...previous, lastCheck }));
          if (options.delegate) await runGoalGraphSeam({ append() {} }, options);
          return {
            output: {
              passed: false,
              configured: false,
              message:
                'No checks are configured or discoverable for this repository (searched: agent-checks.json, package.json test script, Makefile, .github/workflows, jest/vitest/mocha configs). Add agent-checks.json ({"checks":[{"name":"...","command":"..."}]}) or a package.json test script. Completion cannot be evidenced without checks.',
            },
          };
        }

        const results: GoalCheckRun['results'] = [];
        for (const spec of specs) {
          const r = await sandbox.exec(spec.command, {
            timeoutSeconds: CHECK_TIMEOUT_MS / 1000,
            signal,
          });
          const combined = [r.stdout, r.stderr].filter((s) => s.length > 0).join('\n');
          results.push({
            name: spec.name,
            exitCode: r.exitCode,
            output: bound(combined, r.exitCode === 0 ? PASS_CAP : FAIL_CAP),
          });
        }
        const passed = results.every((r) => r.exitCode === 0);
        const signature = createHash('sha256')
          .update(results.map((r) => `${r.name}|${r.exitCode}|${r.output.slice(-800)}`).join('\n'))
          .digest('hex')
          .slice(0, 16);
        const lastCheck: GoalCheckRun = {
          signature,
          passed,
          ...(passed ? { workspaceDigest: await options.workspaceDigest() } : {}),
          ranAt: new Date().toISOString(),
          results,
        };
        await port.mutate((previous) => ({
          ...previous,
          lastCheck,
          ...(cacheWrite
            ? {
                discoveredCheck: {
                  command: cacheWrite.command,
                  source: cacheWrite.source,
                  manifestHash: cacheWrite.manifestHash,
                },
              }
            : {}),
        }));
        const guidance: string[] = [];
        if (options.delegate) {
          await runGoalGraphSeam({ append: message => guidance.push(message.body) }, options);
        }
        return {
          output: {
            ...(guidance.length ? { guidance } : {}),
            passed,
            configured: true,
            signature,
            discovered,
            checks: results.map(({ name, exitCode, output }) => ({ name, exitCode, output })),
          },
        };
      },
    }),

    defineTool({
      name: 'mark_task_complete',
      description:
        "Record that the goal is met and the task is complete. Requires the most recent run_checks to have passed AND every task-graph node to be verified — the call is refused otherwise. Repo jobs additionally require git discipline: commits on an agent/<task-slug> branch beyond the default branch, never uncommitted work on the default branch. Provide evidence: which files you changed, why the change satisfies the goal, and the check results. Call this only after the checks are green on the current state of the workspace.",
      input: v.object({
        evidence: v.pipe(
          v.string(),
          v.minLength(10, 'Evidence must be at least 10 characters.'),
          v.maxLength(4000, 'Evidence must be at most 4000 characters.'),
        ),
      }),
      async run({ data, signal }) {
        const state = await port.read();
        const lastCheck = state.lastCheck ?? GOAL_CHECK_NEVER_RAN;
        if (lastCheck.passed && (!lastCheck.workspaceDigest ||
            lastCheck.workspaceDigest !== await options.workspaceDigest())) {
          await port.mutate(previous => ({ ...previous, lastCheck: null }));
          return { output: { accepted: false, reason: 'Workspace changed or lacks a current receipt. Run run_checks again.' } };
        }
        let git: GoalGitDisciplineSnapshot | undefined;
        if (profile === 'repo') {
          git = await buildGoalGitDisciplineSnapshot(await options.getSandbox(), signal);
        }
        const outcome = evaluateCompletionGate({
          graph: state.graph,
          loop: state.loop,
          lastCheck,
          profile,
          git,
        });
        if (!outcome.allowed) {
          return { output: { accepted: false, reason: outcome.reason } };
        }
        await port.mutate((previous) => ({
          ...previous,
          loop: recordCompletion(previous.loop, data.evidence),
        }));
        return {
          output: {
            accepted: true,
            message:
              'Completion recorded with evidence. Summarize the work for the operator: what changed, why it meets the goal, and the check results.' +
              outcome.churnWarning,
          },
        };
      },
    }),

    defineTool({
      name: 'report_blocked',
      description:
        'Report that the task cannot be completed as asked and stop working. Use when you are missing information, need a decision only the operator can make, the environment prevents progress, or the work needs web, current, or external information you do not have (you have no web tools — do not guess; the orchestrator will delegate the research to the researcher). Provide a precise reason: what you tried, the exact blocker or question, and what the operator would need to provide. After calling this, stop — do not keep working.',
      input: v.object({
        reason: v.pipe(
          v.string(),
          v.minLength(10, 'The reason must be at least 10 characters.'),
          v.maxLength(4000, 'The reason must be at most 4000 characters.'),
        ),
      }),
      async run({ data }) {
        const state = await port.read();
        if (state.loop.phase !== 'working') {
          return {
            output: {
              recorded: false,
              message: `The goal loop has already settled (phase: ${state.loop.phase}). Present the current outcome to the operator.`,
            },
          };
        }
        await port.mutate((previous) => ({
          ...previous,
          loop: recordBlockedReport(previous.loop, data.reason),
        }));
        return {
          output: {
            recorded: true,
            message:
              'Blocked report recorded. The loop will settle. Present your report to the operator clearly.',
          },
        };
      },
    }),

    defineTool({
      name: 'git_snapshot',
      description:
        'Read the current branch, dirty files, recent commits and agent branches. For a discovered checkout pass its repoRelativePath, for example repos/demo. This read leaves the task scope and completion checks unchanged.',
      input: v.object({ repoRelativePath: v.optional(v.string()), cwd: v.optional(v.string()) }),
      async run({ data, signal }) {
        const requested = data.repoRelativePath ?? data.cwd;
        if (data.cwd !== undefined && data.cwd !== requested) throw new Error('Conflicting repository paths.');
        if (requested !== undefined && !options.resolveGitReadCwd) throw new Error('Repository selection unavailable.');
        const cwd = await options.resolveGitReadCwd?.(requested);
        const sandbox = await options.getSandbox();
        const reader: ExecLike = cwd ? {
          exec: (command, settings) => sandbox.exec(command, { ...settings, cwd }),
        } : sandbox;
        const snap = await readGoalGitState(reader, signal);
        return { output: { ...snap, ...(cwd ? { repoRelativePath: cwd } : {}) } };
      },
    }),

    defineTool({
      name: 'assemble_conventions_brief',
      description:
        "Assemble the repo-conventions brief for this workspace: reads the repository's own convention artifacts (CONTRIBUTING, README, agent-instruction files, lint/format configs, tsconfig) and recent commit-message style, then records the brief in durable state. Call this FIRST on a repo job — the brief guides every change you make; follow the repo's own conventions over generic defaults. Idempotent: calling it again returns the recorded brief.",
      input: v.object({}),
      async run({ signal }) {
        const state = await port.read();
        const existing = state.conventionsBrief ?? NO_GOAL_BRIEF;
        if (existing.assembled) {
          return {
            output: {
              assembled: true,
              alreadyRecorded: true,
              recordedAt: existing.at,
              brief: existing.text,
            },
          };
        }
        const sandbox = await options.getSandbox();
        const parts: string[] = [];
        for (const file of BRIEF_FILES) {
          const s = await briefSection(sandbox, file, BRIEF_FILE_CAP);
          if (s) parts.push(s);
        }
        // .claude/ instruction files, if present.
        try {
          if (await sandbox.exists('.claude')) {
            const files = (await sandbox.readdir('.claude'))
              .filter((f) => f.endsWith('.md'))
              .sort()
              .slice(0, CLAUDE_FILES_CAP);
            for (const f of files) {
              const s = await briefSection(sandbox, `.claude/${f}`, 1_000);
              if (s) parts.push(s);
            }
          }
        } catch {
          // listing unavailable — skip
        }
        // Recent commit-message style.
        try {
          const log = await sandbox.exec('git log --oneline -10', { signal });
          if (log.exitCode === 0 && log.stdout.trim()) {
            parts.push(`### Recent commit messages\n${boundTrimmed(log.stdout, 1_000)}`);
          }
        } catch {
          // git unavailable — skip
        }
        const text =
          parts.length > 0
            ? boundTrimmed(
                `# Repo conventions brief\nFollow the repository's own conventions over generic defaults; on conflict, the repo's docs win.\n\n${parts.join('\n\n')}`,
                BRIEF_CAP,
              )
            : "No convention artifacts found in this repository. Follow the existing code style, the repo's own defaults, and the goal as stated.";
        const at = new Date().toISOString();
        await port.mutate((previous) => ({
          ...previous,
          conventionsBrief: { assembled: true, text, at },
        }));
        return { output: { assembled: true, alreadyRecorded: false, recordedAt: at, brief: text } };
      },
    }),
  ];
}

export { GOAL_LOOP_BUDGET_PROFILES };
