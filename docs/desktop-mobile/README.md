# SIM-ONE Alpha | Desktop and mobile handoff

Start with **A0** below. Give an agent this file and access to the repository.
It can verify the gateway without changing application code. Save the returned
handoff with the task so the next agent can reproduce the result.

| Resource | When to use it |
| --- | --- |
| [Agent roadmap](agent-roadmap.md) | Choose from 12 assignments, check dependencies and run the nine acceptance scenarios. |
| [Research brief](research.md) | Compare 18 engineering decisions, independent references and reuse constraints. |
| [Offline viewer](viewer.html) | Download the raw HTML file, open it locally and use **Copy agent brief** for the selected assignment. |

The Markdown plan is the source for these assignments. The viewer is a
13 December 2026 snapshot. Use the [release ledger](../getting-started/pre-release-status.md)
for product availability and [development graph](../../development-graph.json)
for execution. The native clients are proposals.

## First agent assignment

Work on **A0 only** in dansasser/sim-one-alpha. Verify the current Flue 2 revision, reproduce the existing HTTP baseline in an isolated worktree and trace session ownership from the gateway to the transcript. Follow this roadmap and the repository instructions. Return the filled handoff with source paths, exact commands, results and the smallest next task. Make no tracked changes. Do not merge, push, publish, call live models or start the UI. If a check is blocked, finish the independent checks and distinguish infrastructure failures from product failures.

**First demo.** Open one SIM-ONE conversation in a desktop browser and a phone-sized browser. Send a task from the desktop. Close the tab. The second client shows progress, reconnects after a pause and displays the same final answer exactly once. A different user cannot see the session. A later milestone repeats the test on a paired physical phone.

**Start with the existing gateway.** The Flue 2 branch already has durable conversations, a terminal client and HTTP tests. The first engineering risk is whether a second client can safely resume an owned conversation. Prove that before building native shells. Keep the CLI and TUI usable throughout.

## Repository facts and limits

- At inspection, [main](https://github.com/dansasser/sim-one-alpha/tree/ceb7def8bfa36ae2e531b5876e120849ba87bed7) used Flue 1.0.0-beta.1 and graph v60. [PR #97](https://github.com/dansasser/sim-one-alpha/pull/97) was open, 117 commits ahead and zero behind, at `601ff3ab5903cb3d97a4c4590ad18add20af098b` on `codex/sim-one-flue-integration`. It pins Flue 2.0.1 and carries graph v88. The paths, graph owners and command examples below refer to that revision. CI reported success there. This planning review inspected source only. Recheck before work.
- [Graph v88](https://github.com/dansasser/sim-one-alpha/blob/601ff3ab5903cb3d97a4c4590ad18add20af098b/development-graph.json) and the [release ledger](https://github.com/dansasser/sim-one-alpha/blob/601ff3ab5903cb3d97a4c4590ad18add20af098b/docs/getting-started/pre-release-status.md) assign **REL-WEB-001** to `implement-product-delivery`. It requires an authenticated gateway, connector-owned session policy, durable progress and packaged configuration. Keep the graph as the executable plan. These cards describe proposed work. They do not change release scope or authorize edits.
- Read `AGENTS.md`, `openwiki/quickstart.md`, relevant nested instructions, `docs/architecture/flue-architecture.md`, `docs/architecture/gorombo-flue-map.md`, `docs/architecture/tui-cli-session-flow.md`, `docs/reference/http-api.md` and decision D12 in `doc/decisions/`. Check `specification-manifest.json`, `decisions.json`, `doc/implementation-lineage.md` and the graph for ownership. Follow current instructions if these paths or decisions move.
- Keep each implementation change on a fresh branch in a sibling worktree. Leave main and the integration branch intact. Default PR target is main. While #97 is unmerged, use its head for isolated verification. Before proposing a main-targeted diff, ensure main contains the required Flue 2 behavior. Otherwise report the dependency and keep the patch isolated. Never bundle the migration into a client PR.
- Before edits, use the repository's applicable file ownership, approvals and verification rules. Keep `src/AGENTS.md` untouched. Graph execution, release-scope changes, publication and deployment are separate operations. Return a handoff for one assigned card at a time.

## How the pieces fit

```text
Desktop browser      Phone browser      Later native apps
       +--------------------+-------------------+
                            |
        Authenticated client session + device scope
                            |
      SIM-ONE gateway / normalized chat / owned transcript
                            |
         SIM-ONE orchestrator on the Flue 2 runtime
                            |
            Protocols, memory, workers, approvals
```

The host owns execution, identity checks and durable state. Clients render a permitted projection, hold temporary display state and submit user intent. The orchestrator remains responsible for delegation. Preserve the TUI's current start-fresh and explicit-resume semantics. Do not automatically share terminal or Telegram history with a web account.

## A0 — Reproduce the gateway baseline

**Input** · A clean checkout of the named repository. **Deliverable** · A baseline report in the handoff format. No application edits.

1. Check `git status --short --branch`, confirm the remote owner/repository without recording credentials and inspect recent PRs. Use GitHub directly if the CLI is unavailable. Refresh refs and verify the selected SHA. The commands below assume origin is the named repository.
2. Use current main if it contains the integrated Flue 2 routes and tests, including a squash merge. Otherwise use the verified open #97 head. If superseded, identify the successor by its source and tests, document the choice and compare with the snapshot above. If no suitable revision is accessible, complete the source inventory and mark runtime verification blocked.

```bash
git fetch origin main
gh pr list --state all --limit 8 --json number,title,state,headRefName
gh pr view 97 --json state,baseRefName,headRefName,headRefOid,mergedAt
git rev-parse origin/main
# Only for the open PR path. Compare FETCH_HEAD with headRefOid.
git fetch origin refs/pull/97/head
git rev-parse FETCH_HEAD
```

3. Set `BASE_SHA` to the verified full commit in the shell. Use a fresh worktree path and branch suffix if these exist. Verify HEAD matches. Keep test state isolated from user data.

```bash
git worktree add -b codex/client-baseline-a0 ../sim-one-client-a0 "${BASE_SHA:?choose a verified commit}"
cd ../sim-one-client-a0
git rev-parse HEAD
git status --short
```

4. Re-read the selected revision's instructions and CI. The example matches #97 on Linux. CI uses Node 22.19.0, pnpm 10.10.0, stable Rust with wasm32-unknown-unknown, wasm-pack 0.13.1 and Bubblewrap for isolation tests. When nvm is unavailable, use an installed Node version that satisfies the selected revision. Use a clean test environment with no personal provider credentials. Keep the ignored owner config private. Never overwrite an existing config.

```bash
nvm use 22
node --version
pnpm --version
cargo --version
wasm-pack --version
rustup target list --installed
if [ ! -e sim-one.config ]; then
  install -m 600 sim-one.config.example sim-one.config
fi
pnpm install --frozen-lockfile
pnpm run fetch-embedding-model
pnpm run wasm:build
pnpm run typecheck
node scripts/run-unit-tests.mjs .tmp/tsc/tests/http-endpoints.test.js
pnpm run build
GOROMBO_TEST_MODE=1 pnpm run test:http
git status --short
```

Run commands in order, inspect each exit code and skip only checks whose prerequisites failed. Record skipped tests and the reason. The focused runner compiles TypeScript. The HTTP smoke starts a built gateway with a deterministic chat provider and temporarily changes built configuration. Run it in the isolated worktree without concurrent product tests. Do not treat a missing model, missing WASM, failed install or unavailable sandbox as a client regression.

5. Trace one request in source and attach a short table of observed behavior. Cite file and test names. Separate behavior established by tests from code reading. The following are **expectations from #97**.

| Check | Where to look | Expected observation |
|---|---|---|
| Authentication | `src/api/middleware/api-secret.ts` | External API access uses a shared secret. Local loopback can bypass that check. Neither supplies individual device identity. |
| Send and retry | `src/api/connectors/web-api.ts`, `src/api/routes/chat-events.ts` | Generic input accepts web-api or tui. Ingress generates an event ID and uses it for dispatch idempotency. A fresh HTTP retry can get a new ID. |
| History and ownership | `src/api/routes/chat-sessions.ts`, `src/engine/session/session-routing.ts` | Scoped lifecycle and transcript requests require tui. A request without identity filters uses the legacy list path. Origin, actor, conversation and thread participate in ownership. |
| Recovery | `src/engine/session/session-transcript.ts`, `tui/ratatui/src/agent.rs`, `tui/ratatui/src/flue/stream.rs` | Older pages use page.before. Resume the active generation from the transcript's stream.nextOffset. |
| Approvals | `src/api/routes/approval-routes.ts` | The existing operator route reads decidedBy from the request. A device-facing service must derive authority from authenticated identity. |

**Pass** · Typecheck, focused HTTP tests, the build and the built HTTP smoke pass with no relevant skips. Record the selected SHA, versions, test totals, errors and all five observations. Confirm no tracked edits. A successful run establishes the reference behavior only. If red, reproduce the smallest failing check at the unchanged SHA, classify it and propose a separate fix. Do not hide failures behind prior CI success. A1 design can use clearly labeled source evidence while baseline repairs are pending.

**Handoff template.** Return this in the task report. Include paths to redacted artifacts where available. Never mark an unrun test as passing. A handoff is not a graph state transition.

```text
Card / status (passed, partial, blocked, failed)
Repository / source ref / full SHA / graph version / intended target
Inputs checked / upstream dependencies / assumptions
Files created or modified / tracked diff / rollback
Commands actually run / exit codes / test totals / skips
Observed behavior / file and test references / evidence locations
Acceptance scenarios passed, failed or unrun, with reasons
Smallest reproducer / blocker / independent checks completed
Decision or unresolved question
Next card / exact first action / prerequisites still missing
```
