# D15 Goal-Graph Durable State

## Status

Resolved

## Context

The `flue-coding-agent` keeps its goal state (task graph, iteration counts,
check history, conventions brief) in Flue persistent state
(`usePersistentState`) inside its standalone app. The SIM-ONE Alpha Coding
Worker keeps task state in `JsonFileCodingTaskRunStore`, which
`docs/architecture/worker-system.md` names as authoritative until the Task
Lifecycle Graph migration boundary passes its import, compatibility,
restart-recovery, and cutover tests, plus structured task memory (notes,
todos, checklists) for execution state outside the prompt. Flue delegates
have no instance-scoped persistent state, and the worker contract forbids
competing writable authorities: cutover "must not leave the JSON store and
Rust/WASM-backed task-run store writable as competing authorities." The
owner directed that the new coding agent's core be brought into the worker
under the existing architecture, so its state machinery must land in the
sanctioned boundary.

## Decision

The goal-graph core's durable state maps into the sanctioned boundary:

- The task graph (nodes, dependencies, statuses, reopen reasons), node
  evidence, check results, conventions brief, and loop checkpoints are
  written through the worker's typed state tools into
  `JsonFileCodingTaskRunStore` and structured task memory.
- `JsonFileCodingTaskRunStore` remains authoritative for task runs until the
  Task Lifecycle Graph cutover; the Rust/WASM-backed store takes over only
  through that governed boundary.
- No competing writable store is created. The `usePersistentState` hook and
  the standalone app's sqlite session persistence do not come into the
  worker.
- Restart recovery reads the sanctioned store: an interrupted goal-graph run
  resumes from its persisted graph and checkpoints, never from model context
  alone.

## Evidence

- `user-direction:2026-12-11-goal-graph-coding-core` (owner direction:
  integration follows the existing worker architecture).
- `docs/architecture/worker-system.md` (task-run store authority; cutover
  rule; structured task memory).
- `docs/architecture/task-lifecycle-graphs.md` (TLG migration boundary and
  cutover tests).
- `flue-coding-agent` `src/agents/coding-agent.ts` (`usePersistentState`
  goal state) and `src/shared/types.ts` (graph/state shapes to map).
- `docs/architecture/goal-graph-coding-core.md` (Durable State section).

## Consequences

- Goal-graph state survives restarts and crashes through the existing
  durable boundary; evidence stays independently inspectable.
- The contract slice must define the graph-to-store mapping and its
  compatibility/restart-recovery tests before the core loop slice lands.
- When the TLG cutover happens, the goal-graph state migrates with it — one
  authority, never two.
