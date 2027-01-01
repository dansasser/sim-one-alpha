# SIM-ONE Alpha | Desktop and mobile roadmap

13 December 2026 · Agent handoff for [dansasser/sim-one-alpha](https://github.com/dansasser/sim-one-alpha) · First assignment **A0**

**First demo.** Open one SIM-ONE conversation in a desktop browser and a phone-sized browser. Send a task from the desktop. Close the tab. The second client shows progress, reconnects after a pause and displays the same final answer exactly once. A different user cannot see the session. A later milestone repeats the test on a paired physical phone.

**Start with the existing gateway.** The Flue 2 branch already has durable conversations, a terminal client and HTTP tests. The first engineering risk is whether a second client can safely resume an owned conversation. Prove that before building native shells. Keep the CLI and TUI usable throughout.

## Start here

Give the agent this file and the instruction below. The roadmap is self-contained. The 18-question research brief is optional for A0.

> Work on **A0 only** in dansasser/sim-one-alpha. Verify the current Flue 2 revision, reproduce the existing HTTP baseline in an isolated worktree and trace session ownership from the gateway to the transcript. Follow this roadmap and the repository instructions. Return the filled handoff with source paths, exact commands, results and the smallest next task. Make no tracked changes. Do not merge, push, publish, call live models or start the UI. If a check is blocked, finish the independent checks and distinguish infrastructure failures from product failures.

| Order | Result to demonstrate | Work |
|---|---|---|
| 1 | A reproducible starting point and agreed client behavior | A0 → A1 |
| 2 | A signed-in user can read one owned thread at both screen sizes | A2 → A3 |
| 3 | A task survives disconnects and retries without duplicate work | A4 → A5 |
| 4 | The built web client satisfies its product contract | A6 |
| 5 | A physical phone can pair, resume and be revoked | B1 → B2 |
| 6 | Native desktop and mobile experiences share the gateway | B3 and B4 |
| 7 | A remote decision has one audited outcome | B5 |

**Scope.** Begin with A0. A1–A6 propose work toward the existing web requirement. B1–B5 are proposed extensions, outside the current beta commitment. Research the mobile experience during A1. A phone-sized browser test alone cannot establish physical device pairing, background delivery or mobile security.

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

## A1 — Specify the shared session contract

**Needs** · A0 findings. **Owner mapping** · `define-change-contract` and `implement-core-contracts`.

Draft the smallest reviewable change for the existing web requirement. Produce a short decision record, a request/response and error matrix, and synthetic fixtures for an owner on two clients and an unrelated user. Settle types and validation in one lead change before splitting work. Keep runtime behavior unchanged here.

- Compare extending existing chat handlers with a small same-origin web interface backed by the same session services. Prefer the latter if it isolates device authentication and preserves legacy clients. Document how an owner signs in, signs out, expires and revokes access. Keep provider keys and API_SECRET on the host.
- Specify list, create, read transcript, resume, subscribe, submit and recover. Define identity, scope, version, pagination, cursor expiry, errors and permissions for each. Bind a shared web conversation to one authorized owner. Device IDs are distinct from owners. Choose explicit sharing rules for other origins separately.
- Preserve product session ID through changes of Flue instance. Separate the history cursor, stream offset, stable client request ID and receipt. Decide how a lost response is recovered. The existing reply may arrive after live events.
- Inventory [OpenBot v0.1.11 App.tsx](https://github.com/nightly-labs/openbot/blob/e9cae2ac7c83936a6e7d22c820e9d7ec0726d880/src/renderer/src/App.tsx), the conversation component, panel sizing and its preload bridge. Classify each as reusable presentation, host-coupled code to replace, or unnecessary. Estimate the cost of separating the renderer from window.openbot before selecting a UI stack.
- Use one working example from the current TUI and an independent reference such as [Matrix sync](https://github.com/matrix-org/matrix-js-sdk/blob/develop/src/sync.ts) or [Happy](https://github.com/slopus/happy). Record tradeoffs, especially the phone handoff. Use the reuse rules below.

**Pass** · The matrix predicts every scenario V1–V6 below, including access denied and retry outcomes. The component inventory identifies what to reuse, adapt or build independently. No client can choose its owner by supplying an actor or connector field. The next diff can be limited to scoped reads and their tests.

## A2 — Give web clients a safe read path

**Needs** · Verified baseline and A1 contract. **Owner mapping** · `implement-ingress-operations`.

Implement authenticated, owner-scoped list, exact read and paginated transcript through existing services. Start with seeded sessions. Use synthetic sign-in credentials confined to tests. Exercise a real server-verified sign-in and sign-out path before enabling browser access. Resolve the principal on the server, enforce scope on every request, and apply session expiry, secure cookie and origin protections where applicable. Keep the generic operator API and raw Flue routes outside the browser's authority. No general proxy to a loopback gateway. Keep `src/app.ts` limited to mounting and middleware.

**Pass** · New tests alongside `src/tests/http-endpoints.test.ts` prove V1 and V2. A missing ID does not create a conversation. Legacy TUI, generic API and Telegram behaviors remain intact. Denials include no content, session titles or live stream URLs.

## A3 — Show the first conversation at two sizes

**Needs** · A2. **Owner mapping** · `implement-product-delivery`, subject to its graph prerequisites.

Build a small responsive transcript and session list. Use the A1 inventory to select one portable Apache component or document why a fresh implementation is simpler. Start read-only. Use shared TypeScript request types and a host-controlled URL. Keep server modules out of browser bundles. The current pnpm workspace includes the root and CLI. Justify any new package or framework before changing workspace configuration. Test at 390 × 844 and 1280 × 800 with a long answer, older messages, empty, loading, disconnected and denied states.

**Pass** · Show the same seeded conversation in two independent authenticated browser contexts. Navigate by keyboard, load older history without jumping, and switch threads without stale rows. Record screenshots with synthetic data and a repeatable browser test. No native dependencies are required.

## A4 — Send once and recover the result

**Needs** · A2 and the A1 write contract. **Owner mapping** · Core contracts and ingress.

Add explicit web session creation and message submission to the governed path. Generate one request ID per user intent and persist the scoped mapping to the original event and receipt. Test concurrent retries and the crash window between admission and receipt persistence. Reconcile an unknown outcome before resubmitting. Keep the existing orchestrator, protocol checks and stores. Never invoke a worker directly.

**Pass** · V3 shows one admitted turn after a lost response, with the same receipt on retry. Deliberately repeating the same text with a new request ID produces a new turn. A conflicting payload using the same key is rejected. This check covers admission, not every external side effect.

## A5 — Finish the cross-screen demo

**Needs** · A3 and A4. **Owner mapping** · Ingress, `implement-coding-worker-progress` and product delivery.

Add a composer and a scoped live feed. Obtain a snapshot, attach from its offset, merge by stable IDs and reject old streams on session switch. Refresh the snapshot on generation changes or expired offsets. Render sanitized progress separately from the orchestrator's visible answer. Never forward raw worker transcripts, hidden reasoning or unrestricted tool data. Show pending, accepted, running, failed and completed states truthfully.

**Pass** · Demonstrate V1–V6 with deterministic data. Close the sending tab before the response. The other client catches up and the reopened tab agrees. A disconnected host is clearly unavailable. Mark simulated worker progress as simulated until the live checkpoint path is verified.

## A6 — Verify the packaged web experience

**Needs** · A5 and current graph prerequisites. **Owner mapping** · `implement-product-delivery`.

Verify product integration against the graph's required TUI work pane, onboarding/distribution, canonical configuration, release contract and implementation plan inputs. Exercise packaged configuration, user sign-in, restart, durable progress, access expiry, ingress limits and CLI capability commands. Check actual `REL-CW-002` and `REL-SEC-001` status. Run the relevant suites below. Attach results to the existing product-delivery evidence process, including `runtime:evidence/implement-product-delivery/rel-web-001.json` when running under the graph.

**Pass** · The four REL-WEB-001 criteria have separate reproducible evidence. Remaining release gates stay visible. This is not authorization to publish. Roll back by disabling or reverting the new client entry point while preserving existing session data and terminal access. Test migrations on a disposable copy first.

## Native and remote extensions

These are proposed follow-ons. Before bringing them into release scope, reconcile them with the owner's release decision, specifications, ledger and graph. Native framework and transport choices remain open. Prioritize a real phone handoff over additional desktop features.

### B1 — Pair and revoke one physical phone

**Needs** · A6 for product integration. Compare a phone browser over private HTTPS with a native companion. Start with private HTTPS. Model host, owner and device separately. Use a short-lived single-use invitation, host confirmation, a device-specific credential, revocation and audit. Keep long-lived secrets out of QR codes. Limit this trial to read-only access.

**Pass** · V7 on a real phone. The paired phone can read only the permitted session. Revoke it during a stream and after it goes offline. Desktop access survives. No public gateway exposure is needed.

### B2 — Continue work from the phone

**Needs** · B1 and A4–A5. Enable scoped mobile submission. Test background suspension, reconnect after switching networks, token expiry and recovery of an uncertain submission. Measure connection time and missed events. Compare a private network, an authenticated relay and WebRTC with signaling and TURN. Choose the simplest route that meets the observed access and privacy needs.

**Pass** · Start work on the desktop, continue on a physical phone and resume on desktop. Repeat V3–V6. Report the actual devices, OS versions and network path. If the host sleeps, the phone must report loss of access. An always-on host is a separate deployment choice.

### B3 — Package the desktop workspace

**Needs** · A6. Can proceed separately from B1–B2. Compare packaging the responsive client with selectively adapting the Apache-licensed Electron shell. Record reuse per file. Keep gateway lifecycle independent of the window, isolate the renderer, expose narrow native methods and use SIM-ONE branding, storage and update destinations. Exclude OpenBot's provider runtimes and updater configuration.

**Pass** · Launch and close the shell during a task. A second client stays connected to the running host. Verify no duplicate gateway launch, no upstream update connection, preserved notices and a working CLI. Use a test package without publishing it.

### B4 — Add native background alerts

**Needs** · B2. If the browser experience falls short, compare Expo/React Native with platform-specific options. Store credentials in the device's secure store. Prefer generic alerts. Fetch current authorized state after unlock. Handle token rotation, retries and logout.

**Pass** · V8 on each supported platform. Report simulator-only results separately. Do not promise app-store availability, push delivery or iOS/Android parity without device evidence.

### B5 — Decide one approval safely

**Needs** · B2, a verified connector approval service and current permission policy. Start with one harmless test action. Bind a decision to the authenticated principal, exact request, revision and expiry. Use an atomic state transition and a sanitized audit record. Keep existing TUI and Telegram approval obligations under REL-APP-001 separate.

**Pass** · V9. Revoke or disable the device channel to roll back remote decisions without disabling existing channels. Restoring remote access must not replay pending decisions.

## Acceptance scenarios

Use synthetic data with owner Ada on desktop D and phone P, a different owner Ben on client X, sessions S1 and S2, and a deterministic test task. Use independent browser contexts rather than two tabs sharing cookies for the owner isolation test.

| ID | Exercise | Evidence that passes |
|---|---|---|
| V1 | Open S1 on D and P. Try X, an expired session and an unauthenticated local browser. | D and P see the same permitted history. Other clients receive no content or metadata, even with a copied ID. |
| V2 | Load an older page, ask for a missing ID, then switch from S1 to S2 during a delayed response. | Stable order, no implicit creation, no cross-session rows. The history cursor never rewinds live state. |
| V3 | Drop the send response after admission. Retry the same request concurrently and after restart. | One durable admission for that intent, an observable receipt and one final entry. Different intent works independently. |
| V4 | Disconnect P for three updates. Close D during execution. Reconnect P and reopen D. | Both clients converge on the same ordered transcript without replaying work. |
| V5 | Rotate the active Flue generation or expire an offset. Deliver an old event late. | Same product session, fresh snapshot, no stale overwrite and no missing answer. |
| V6 | Include nested worker events, an error, a reused final event and a delayed HTTP response. | Sanitized status, one visible root answer on success, clear failure on error and no hidden payloads. |
| V7 | Attempt wrong-host, reused and expired pairing. Revoke the active phone. | Invalid pairing fails. Existing streams close. Reconnection, future reads, writes and new alert delivery are denied for that phone. |
| V8 | Duplicate, delay and drop a notification while the app sleeps. Sign out. | No sensitive lock-screen content. Refresh restores current state. Signed-out devices receive no new alerts. |
| V9 | Approve on D and reject on P at the same time. Retry with a stale revision. | One decision commits, one audited outcome, at most one execution. A stale action cannot change it. |

## Verification and handoff

**Checks after A0.** Start with focused tests for the change. For TypeScript run `pnpm run typecheck` and `GOROMBO_TEST_MODE=1 pnpm test` with the setup above. The latter includes unit, build, CLI, capability and HTTP checks at #97. Run `pnpm run docs:check` for documentation and `pnpm run cargo:test` for relevant Rust changes. Add a repeatable browser test with a documented command when creating the web client. There is no assumed browser test script in #97.

For packaged terminal verification, build the runtime, TUI and CLI with `pnpm run build:all`. The configured `pnpm run test:tui:ratatui` covers the packaged command and `pnpm run test:tui` covers a different gateway and CLI smoke. These may use live provider credentials. Use the appropriate authorized test environment or report them as unrun. Keep secrets, private user content and raw credentials out of evidence.

**Research and reuse.** At A1, compare SIM-ONE's own source first, then independent references. For device access study Happy and Headscale. For recovery study Matrix sync. For desktop isolation use Electron's context isolation guide. For pairing evaluate RFC 8628 and host binding separately. The companion research brief includes source links and 18 questions. Record the reviewed revision, observed behavior, alternatives, design choice and original test for each decision.

- For copied desktop material, restrict the proposed source to [OpenBot v0.1.11](https://github.com/nightly-labs/openbot/tree/e9cae2ac7c83936a6e7d22c820e9d7ec0726d880) at the linked commit. Verify each file and associated assets and dependencies. Retain applicable Apache LICENSE, NOTICE and attribution, mark modified files and keep original licensing distinct from the host repository's MIT license.
- Treat newer [OpenBot v0.89.0](https://github.com/nightly-labs/openbot/tree/v0.89.0) as a public comparison under PolyForm Noncommercial. Keep later source, tests, prompts and assets out of the commercial implementation. Record exposure honestly. Multiple references alone do not establish independent creation or grant rights.
- After the first demo, evaluate file transfer, shared task ownership, provider portability, screen context, hosting and messaging against real product needs. Those research topics need no implementation in A0–A6.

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

**Prompt for a later task**

> Read the roadmap and the latest handoff. Work only on the assigned card. Revalidate its source SHA, graph owner, dependencies and scope. Preserve existing connector behavior. Implement the smallest authorized change that proves the card, test its failure cases and return the handoff. If evidence is missing, state what can be verified independently. Do not advance the release ledger or claim another card is complete.
