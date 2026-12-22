# D16 Bounded Loop Budgets

## Status

Resolved

## Context

The current Coding Worker lead loop is bounded by `maxTurns` (default 10)
and `maxReplans`, ending in a blocked status when the turn guard expires.
The `flue-coding-agent` proved a finer budget model in real runs: per-profile
caps on recheck cycles, web searches, and per-node attempts, with escalation
before exhaustion and honest blocked exits instead of runaway loops. Its
profiles are `task` (12 iterations, 3 searches, 4 attempts per node) and
`repo` (24 iterations, 5 searches, 6 attempts per node), selected explicitly
or auto-detected from the target workspace (`.git` plus a package manifest).
The owner directed that the new coding agent's core become the worker's
execution core; its budget model replaces the phase-loop guards.

## Decision

The goal-graph coding core adopts the proven budget profiles:

| Profile | Recheck cycles (iterations) | Web searches | Attempts per node |
| --- | ---: | ---: | ---: |
| `task` | 12 | 3 | 4 |
| `repo` | 24 | 5 | 6 |

- Profile selection is explicit or auto-detected from the target workspace,
  mirroring the proven behavior.
- Budgets replace `maxTurns` and `maxReplans`; the loop escalates before
  exhaustion, and an exhausted budget ends in an honest `report_blocked`
  outcome with the precise blocker and what would unblock it.
- Per-node attempt caps fail and escalate a node instead of retrying it
  forever; reopening a node consumes its attempt budget.
- Web search stays bounded and for public facts only; private repository
  content, credentials, and secrets never enter a search query.
- Budget values remain configurable through the canonical runtime
  configuration contract (D5); defaults above are the declared profiles.

## Evidence

- `user-direction:2026-12-11-goal-graph-coding-core` (owner direction:
  adopt the new agent's proven mechanics under the worker governance).
- `flue-coding-agent` `src/shared/config.ts` (profile caps, auto-detection),
  `README.md` (bounded-by-construction behavior), `doc/STATUS.md` and live
  run evidence (`wsl-smoke-1`: impossible task settled via honest
  `report_blocked`, no loop, no false completion).
- `docs/architecture/worker-system.md` (bounded loop contract; blocked
  status behavior).
- `docs/architecture/goal-graph-coding-core.md` (Budgets section).

## Consequences

- Runaway loops become structurally impossible; blocked exits carry precise,
  actionable reasons.
- Repo jobs get a larger budget than task jobs, matching real repository
  work; the git-discipline settlement gate applies to `repo` profiles.
- Existing turn-guard tests are retargeted to budget enforcement in the
  core loop slice.
