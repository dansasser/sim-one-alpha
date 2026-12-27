# Goal-Graph Coding Core Specification

This specification defines how the goal-completion coding agent built in
`dansasser/flue-coding-agent` becomes the execution core of the SIM-ONE Alpha
Coding Worker. The Coding Worker's governance shell is unchanged: the worker
remains an internal subsystem of SIM-ONE Alpha, mounted as a Flue subagent
under the orchestrator, governed by protocols, approvals, sandbox boundaries,
progress events, and model cards. What changes is the execution core inside
that shell: the sequential phase loop is replaced by an evidence-gated goal
graph.

There is no sibling worker, no standalone service, no HTTP bridge, and no
second authority. The `flue-coding-agent` repository is the source of
substance — its tools, skills, instruction contracts, and state machinery —
and the SIM-ONE Alpha Coding Worker is the only surface that ships.

## Implementation notes

SIM-ONE uses the standalone agent's goal loop inside the existing worker.
The later standalone job lifecycle revision `dd6655c` also informs the
read-loop guard and Connect session settings. Flue task submissions own
the job lifecycle here. The optional [Connect Brain Astra card](model-system.md#connect-brain-and-qwen)
matches the standalone profile. See [Worker System](worker-system.md) for
delegated verification and the packaged regression trial.

## Authoritative Sources

- [dansasser/flue-coding-agent](https://github.com/dansasser/flue-coding-agent/tree/25ae034) at `25ae034`, including
  `flue-coding-agent:src/agents/coding-agent.ts`,
  `flue-coding-agent:src/tools/` (goal-state, run-checks, update-plan,
  git-snapshot, conventions-brief, web-search),
  `flue-coding-agent:src/shared/` (types, config, guarded sandbox),
  `flue-coding-agent:src/skills/task-completion/SKILL.md`, plus that
  repository's `README.md` and `doc/STATUS.md`.
- `docs/architecture/worker-system.md`, `docs/architecture/flue-architecture.md`,
  `docs/architecture/gorombo-flue-map.md`, `docs/architecture/execution-workflows.md`.
- Repository `AGENTS.md` (root and `src/`) and `src/AGENTS.md`.
- Flue 2 subagent guide (`flueframework.com/docs/guide/subagents/`) for the
  delegate contract: fresh context, shared sandbox, model-driven `task`
  delegation, instance-scoped hook limits.
- Decision records D13–D16 in `doc/decisions/`.
- `user-direction:2026-12-11-goal-graph-coding-core` — owner authority for
  the integration direction and the D13–D16 resolutions (Dan Sasser).

## Product Invariants

These hold before, during, and after the integration:

1. The orchestrator admits every request, loads protocols, selects the worker,
   evaluates the structured result, and synthesizes the final response. The
   worker never admits the original request and never approves its own result.
2. The Coding Worker is the single lead worker for repository execution. The
   goal-graph core replaces its internal loop; it is not exposed beside it.
3. Every mutating side effect (file edits through edit transactions, commit,
   push, PR create/update) passes the approval service and fails closed. The
   model cannot create its own approval.
4. Local execution stays inside the Bubblewrap mount rooted at
   `<runtime-root>/workspace` (`repos/<slug>`, `projects/<slug>`), with the
   owner runtime (config, databases, approvals, auth state) unmounted. Linux
   execution fails closed when Bubblewrap is unavailable.
5. Every checkpoint emits structured, durable, typed progress events that reach
   the connector UI. No black box.
6. Model selection goes through project model cards. No agent or worker
   registers its own provider or hardcodes credentials.
7. Worker output remains internal until the orchestrator evaluates and
   synthesizes it. The worker returns status, summary, plan, evidence,
   artifacts, and a task checkpoint.

## Current Baseline

The pre-migration Coding Worker lead (`src/engine/workers/coding-worker/`, Flue v2
shape) ran a bounded sequential phase loop:

```text
triage -> plan -> implement -> verify/debug -> review -> github actions
```

- Five private internal subagents: triage, implementer, test-debug,
  code-review, github (`subagents/index.ts`).
- Linear `CodingPlanItem`s with `createInitialPlan`/`replan` and a
  `maxReplans` budget; `maxTurns: 10` default; blocked status when the turn
  guard expires.
- Verification evidence and edit transactions exist, but completion honesty
  rests on prompt discipline ("must run tests before claiming completion")
  rather than tool-enforced refusal.
- Check commands are supplied per verification request; there is no
  auto-discovery from the target repository's own artifacts.
- Durable task state lives in `JsonFileCodingTaskRunStore` (authoritative
  until the Task Lifecycle Graph cutover) plus structured task memory.

Known strengths to preserve: approval-gated Git/GitHub tools, GitHub MCP
ownership with PAT isolation, progress event vocabulary, task checkpoints,
capability-authoring tools, schedule aliases, runtime-configuration tools,
and the workspace-target resolution (`repos/<slug>`, `projects/<slug>`,
handoff artifacts).

## Target Execution Core

The goal-graph core adopts the `flue-coding-agent` execution model inside the
worker:

1. **Plan as a graph.** `update_plan` builds a task graph (DAG) of nodes with
   dependencies. Trivial tasks require at least one node. The agent revises
   the graph as it learns; a later step that contradicts a verified node
   reopens it (status back to pending, with a reopen reason) and its
   dependents reset automatically.
2. **Work ready nodes only.** The agent marks a node running, investigates
   before changing anything, does the work inside the workspace, and marks it
   verified with recorded evidence (what changed and why it satisfies the
   node) — or blocked/failed with the reason.
3. **Real checks.** `run_checks` auto-discovers check commands from the
   target repository's own artifacts (package.json, Makefile, CI workflows,
   runner configs) and reports what it found and where. Failures are read and
   fixed; verification reopens the responsible node.
4. **Enforced completion.** `mark_task_complete` refuses unless every node is
   verified and checks are green, and (for repo jobs) unless the settlement
   rules hold: work committed on `agent/<task-slug>`, default branch untouched,
   no build churn committed. Completion honesty moves from prompt into tool.
5. **Honest blocked exits.** `report_blocked` ends the run with a precise
   reason and what would unblock it. No eternal loop, no false completion.
6. **Repo orientation.** Repo jobs call `git_snapshot` (branch state), create
   or switch to an `agent/<task-slug>` branch, and assemble
   `conventions_brief` (the repository's own conventions, recorded in durable
   state). The conventions brief wins over generic defaults.
7. **Bounded budgets.** Iteration, search, and per-node attempt caps come from
   the budget profile (D16); escalation happens before exhaustion, and the
   framework stops the loop if it would otherwise run away.

### Approved repository checkouts

The coding worker requests the checkout once and stops for the owner's
decision. For a GitHub PR, the gateway uses its bound GitHub client to
resolve the source repository, branch and commit before asking. It rejects
a conflicting branch and a fork whose source differs from the requested
remote. With no bound client, an explicit branch is necessary for a public
PR checkout. A PR number alone never selects the default branch.
The gateway binds the continuation to that exact request.
After checkout the worker compares the Git origin, branch, commit and
working tree with the approved operation. A requested pull request also
requires a matching remote head and any commit recorded at approval.
A mismatch leaves the checkout available
for inspection and records the failed verification.

For a successful continuation, the run and coding loop both report
`cloned`. The plan records the checkout evidence separately from edits or
project checks. The `done` phase still requires the usual completion
evidence. Reopening a settled task returns the recorded outcome. If a
read-only inspection stops early, the reply can explain which GitHub
metadata was available and what the owner can supply to continue.

A completed read-only task records an `inspected` loop and one inspection
receipt. Active plan items return to pending unless already verified. A
read cannot satisfy the coding completion gate or a requested checkout.
Reopening an earlier inspection also clears any obsolete running state.

## Governance Mapping

| Current phase-loop element | Goal-graph core element | Governance body |
| --- | --- | --- |
| Triage subagent phase | Orientation: `git_snapshot` + `conventions_brief` + graph construction (D14) | Unchanged: worker-local, private |
| Linear plan / `replan` budget | `update_plan` DAG with dependencies, revisions, reopen-with-reason | Unchanged |
| Implementer subagent phase | Work ready nodes; file edits still pass approved edit transactions | Unchanged: approvals, sandbox |
| Test/debug subagent phase | `run_checks` auto-discovery; failure reopens the responsible node | Unchanged |
| Code-review subagent phase | Private internal subagent retained (D14), mapped onto the release contract's critic validation | Unchanged: private to the worker |
| GitHub subagent phase | Private internal subagent retained (D14); approved commit/push/PR through existing approval-gated GitHub tools | Unchanged: PAT isolation, approvals |
| "Done" after loop steps | `mark_task_complete` tool-enforced refusal (verified graph + green checks + settlement rules) | Strengthened |
| Blocked at turn guard | `report_blocked` honest exit with reason and unblock path | Strengthened |
| `maxTurns: 10` / `maxReplans` | Budget profiles (D16) + node attempt caps + no-progress detection | Unchanged in kind |
| `JsonFileCodingTaskRunStore` + task memory | Same sanctioned boundary; goal-graph state and evidence map into it (D15) | Unchanged: single authority |

## Model Routing (D13)

The goal-graph core runs on the model the `flue-coding-agent` proved out:
`qwen4-35b-a3b-512k` served through the Gorombo Connect OpenAI-compatible
endpoint. The integration supplies the following model route.

- A `gorombo-connect` provider module under `src/core/models/providers/`
  following the existing provider pattern.
- A model card declaring: key and specifier per the existing convention,
  `providerId: gorombo-connect`, model id `qwen4-35b-a3b-512k`, roles
  including `coding`, capabilities including `tools` and `long-context`,
  512k context window, 16,384 max output tokens, and env declarations for the
  API key variable and base URL (default
  `https://connect.gorombo.com/qwen/v1`).
- The worker selects its model through the card like every other agent. The
  `flue-coding-agent` module-top-level `setProvider(...)` registration does
  not come along; hardcoded provider registration is exactly what the model
  card contract exists to prevent.
- Card selection, backup, and candidate ordering follow the existing model
  registry behavior; no secrets in cards.

## Internal Subagent Disposition (D14)

The worker contract says internal subagents divide specialist responsibilities
and remain private to the owning worker; it does not mandate all five. Under
the goal-graph core:

- **Retained as private internal subagents:** code-review (maps onto the
  release contract's critic validation) and github (approved publication
  actions).
- **Collapsed into the core loop:** triage (orientation + graph construction),
  implementer (ready-node work), test-debug (`run_checks` + node reopening).
  Their toolsets fold into the core's worker-local tools; their personas fold
  into the core instructions and the conventions brief.

## Durable State (D15)

The goal graph, node evidence, check results, conventions brief, and loop
checkpoints are durable state and must land in the sanctioned boundary:

- `JsonFileCodingTaskRunStore` remains authoritative for task runs until the
  Task Lifecycle Graph migration boundary passes its import, compatibility,
  restart-recovery, and cutover tests (per `worker-system.md`).
- Structured task memory (notes, todos, checklists) keeps execution state
  outside the prompt, as it does today.
- No competing writable store. The `flue-coding-agent` persistent-state hook
  (`usePersistentState`) does not come into the worker: Flue delegates have no
  instance-scoped persistent state, and the repository contract forbids a
  second authority. Graph state is written through the worker's typed state
  tools into the sanctioned store.
- Cutover to the Rust/WASM-backed task-run store follows
  `task-lifecycle-graphs.md` and must not leave both stores writable.

## Budgets (D16)

The bounded-loop budgets adopt the proven `flue-coding-agent` profiles:

| Profile | Recheck cycles (iterations) | Web searches | Attempts per node |
| --- | ---: | ---: | ---: |
| `task` | 12 | 3 | 4 |
| `repo` | 24 | 5 | 6 |

- Profile selection is explicit or auto-detected from the target workspace
  (`.git` plus a package manifest), mirroring the proven behavior.
- Budgets replace `maxTurns`/`maxReplans`; escalation is surfaced before
  exhaustion, and an exhausted budget ends in an honest blocked report.
- Web search remains bounded and is for public facts only; private repository
  content, credentials, and secrets never enter a search query. Web research
  ownership is unchanged: the researcher worker owns source-backed research
  for the orchestrator; the coding core's bounded `web_search` is the
  worker-local tool with the same query-discipline rules.

## Delivery Slices

Implementation is sequenced as dependency-ordered, stackable milestones on
top of the Flue v2 stack, each pull request under 100 changed files, with
shared contracts landing before dependent slices:

1. **Contract slice.** Shared types binding the goal graph to worker result
   contracts; the `gorombo-connect` provider module and model card (D13);
   task-run store mapping for graph state and evidence (D15).
2. **Core loop slice.** The goal-graph loop replaces the phase loop in the
   worker workflow, with budget profiles (D16) and honest completion/blocked
   tool enforcement.
3. **Tool adoption slice.** `update_plan`, `run_checks`, `mark_task_complete`,
   `report_blocked`, `git_snapshot`, `conventions_brief` land as worker-local
   typed tools with approval gating where they mutate.
4. **Subagent disposition slice.** Remove the collapsed triage/implementer/
   test-debug profiles; retain code-review and github (D14); reconcile the
   worker workspace persona files.
5. **Verification and documentation slice.** Focused suites, production
   verification, and the documentation update matrix below.

## Verification Matrix

- **Unit:** goal-graph state transitions (pending → running → verified with
  evidence; blocked/failed; reopen with dependents reset), `mark_task_complete`
  refusal rules, budget enforcement and escalation, conventions-brief recording.
- **Typecheck and build:** `pnpm run typecheck`, `pnpm run build`, WASM build
  per the repository checklist.
- **Worker integration:** orchestrator delegation to the goal-graph core;
  progress events at every checkpoint; approval gating for edits, commit,
  push, PR; sandbox confinement (paths outside the workspace refused);
  blocked-exit behavior on an impossible task.
- **End-to-end:** a real repository task driven through the worker to a green
  check and an `agent/<task-slug>` settlement, plus one honest blocked run.
- **Product smokes:** TUI and packaged product smoke to the extent the
  worker surfaces change.

## Documentation Update Matrix

- `docs/architecture/worker-system.md` — Coding Worker section rewritten
  around the goal-graph core; internal subagent table reconciled (D14).
- `docs/architecture/execution-workflows.md` — coding flow updated.
- `docs/architecture/gorombo-flue-map.md` — new/changed source paths.
- `docs/architecture/model-system.md` — `gorombo-connect` provider and card (D13).
- `docs/architecture/README.md` — index registration for this document.
- `docs/getting-started/pre-release-status.md` — only if a release gate moves.
- Repository `AGENTS.md` and `src/AGENTS.md` — only if worker routing rules
  change for the orchestrator workspace.

## Completion Contract

The integration is complete when every acceptance criterion bound to
`specify-goal-graph-coding-core` has durable, independently inspectable
evidence; the specification manifest verifies against the current graph; the
delivery slices land as stacked pull requests on the Flue v2 stack; and the
documentation update matrix is reconciled in the same changes. Deterministic
validation is not stakeholder approval: implementation lanes are enrolled by
a separate governed mutation with explicit owner authority.
