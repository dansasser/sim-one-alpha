# D14 Internal Subagent Disposition

## Status

Resolved

## Context

The current Coding Worker coordinates five private internal subagents:
triage, implementer, test-debug, code-review, and github
(`src/engine/workers/coding-worker/subagents/`). The goal-graph execution
core from `dansasser/flue-coding-agent` performs orientation, planning,
implementation, and verification inside one bounded loop: a task graph of
evidence-gated nodes worked by ready-node scheduling, with `run_checks`
verification and tool-enforced completion. The owner directed that the new
coding agent becomes the Coding Worker's execution core — not a sibling
worker — so the internal subagent set must be reconciled with the new core.
The worker contract (`docs/architecture/worker-system.md`) requires internal
subagents to divide specialist responsibilities and remain private to the
owning worker; it does not mandate a fixed count.

## Decision

Under the goal-graph coding core:

- **Retained as private internal subagents:**
  - **code-review** — evaluates correctness, regressions, risk, and missing
    tests; maps onto the release contract's critic validation.
  - **github** — prepares and executes approved repository publication
    actions through the approval-gated GitHub tools, preserving MCP ownership
    and PAT isolation (D1).
- **Collapsed into the core loop:**
  - **triage** — becomes orientation: `git_snapshot`, `conventions_brief`,
    and task-graph construction.
  - **implementer** — becomes ready-node work inside the core loop; file
    edits still pass approved edit transactions.
  - **test-debug** — becomes `run_checks` verification with node reopening
    and the bounded debug cycle inside the core loop.

Collapsed profiles' toolsets fold into the core's worker-local tools and
their personas fold into the core instructions and the conventions brief. No
internal subagent becomes visible to the orchestrator.

## Evidence

- `user-direction:2026-12-11-goal-graph-coding-core` (owner direction: the
  new coding agent becomes the worker's core; no sibling worker).
- `docs/architecture/worker-system.md` (internal subagent privacy rule;
  lead-loop contract).
- `flue-coding-agent` `src/agents/coding-agent.ts` (working agreement:
  plan first, work ready nodes, verify with run_checks, complete or stop
  honestly) and `src/tools/` (the tool surface the core loop uses).
- `docs/architecture/goal-graph-coding-core.md` (Governance Mapping and
  Internal Subagent Disposition sections).

## Consequences

- The worker's delegation surface shrinks from five internal profiles to
  two; the orchestrator-visible contract is unchanged.
- Review and publication keep dedicated private contexts; planning,
  implementation, and verification share one bounded, budgeted loop.
- Existing tests and checkpoints that name the collapsed profiles are
  retired or retargeted in the subagent disposition slice.
