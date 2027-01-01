# Pi Kit integration experiment

[Architecture and evidence](README.md) · [Offline replay check](replay-check.md)

## First assignment

> Evaluate Pi Kit as a SIM-ONE Alpha client. Start with one read-only
> conversation in an isolated checkout. Verify the Flue and Pi Kit versions,
> reproduce the replay check, then project a synthetic SIM-ONE reply through
> Pi Kit's AG-UI presentation layer. Show that a redelivered fragment renders
> once and that the Pi engine did not start a second task. Return the
> evidence below and identify the smallest change needed for a real session.
> Keep live credentials, publishing, remote control and release changes out
> of this first experiment.

This study can run independently of the [desktop and mobile proposal in
PR #98](https://github.com/dansasser/sim-one-alpha/pull/98). If following
that proposal, retain the A0 gateway baseline and evaluate Pi Kit at A1.
The later stages below apply only after the corresponding access and
execution work is ready.

## Set up the comparison

1. Read [AGENTS.md](../../AGENTS.md), the [OpenWiki quickstart](../../openwiki/quickstart.md)
   and the architecture documents at the revision being tested. Use a fresh
   worktree for code experiments. Record the source commit and local changes.
2. Check the status of [PR #97](https://github.com/dansasser/sim-one-alpha/pull/97).
   The reference is `601ff3ab5903cb3d97a4c4590ad18add20af098b`.
   At review, main still used Flue 1 beta. Use the integrated Flue 2 checkout
   if it has landed. Otherwise compare the pinned revision separately. Keep
   the migration out of the client change.
3. Keep the Pi Kit v1.0.6 checkout separate. It uses Node 24 and pnpm
   11.28.11. The SIM-ONE reference CI uses Node 22.19.0 and pnpm 10.10.0.
   Preserve both lockfiles and use each project's own build instructions.
4. Reuse a verified SIM-ONE baseline for that revision or follow its
   [setup instructions](https://github.com/dansasser/sim-one-alpha/blob/601ff3ab5903cb3d97a4c4590ad18add20af098b/AGENTS.md).
   After setup, run the focused HTTP tests, build and deterministic HTTP
   smoke. In Pi Kit, test the existing adapter before making changes.

From the prepared SIM-ONE worktree at the reference revision

```bash
node scripts/run-unit-tests.mjs .tmp/tsc/tests/http-endpoints.test.js
pnpm run build
GOROMBO_TEST_MODE=1 pnpm run test:http
```

From the prepared Pi Kit worktree

```bash
pnpm exec nx run shared-pi-adapter:test
```

Report unavailable checks individually. The [offline replay example](replay-check.md)
can run independently of either application build.

## Map one conversation

Use the [Flue SDK observation model](https://github.com/withastro/flue/blob/v2.0.1/packages/sdk/src/public/observe.ts)
and compare its output with [Pi Kit's AG-UI events](https://github.com/Soverius-AI/pi-kit/blob/v1.0.6/doc/docs/agui-events.md).
The suggested mapping below is a design to test. The individual wire
events describe the reviewed version. Keep internal SDK helpers out of
production code.

| SIM-ONE or Flue observation | Candidate behavior in Pi Kit |
| --- | --- |
| Permitted product session | Bind the Pi Kit thread to one owner, workspace and stable SIM-ONE session. Keep the active Flue instance and stream incarnation separately. |
| Submission admitted | Correlate the receipt with the UI run. Emit one run start. A timed-out HTTP response alone cannot establish whether work began. |
| Visible assistant message and text updates | Start the UI message once. Append only new visible text to its stable message ID. Ignore hidden reasoning and private worker data. |
| Message completed | End that message. Keep the run open until its submission settles. |
| Submission settled | Surface completed, failed and aborted outcomes distinctly. Reconcile a late reply with the existing message. |
| Reconnect or reset | Rehydrate the authorized snapshot. Resume at its offset. A changed incarnation invalidates old positions. Preserve older-page pagination independently. |

The [transcript page](https://github.com/dansasser/sim-one-alpha/blob/601ff3ab5903cb3d97a4c4590ad18add20af098b/src/engine/session/session-transcript.ts#L46-L64)
has separate history and live cursors. The [Flue stream](https://github.com/withastro/flue/blob/v2.0.1/packages/runtime/src/conversation-public.ts#L62-L168)
can carry a delta with a message ID but no submission ID. Associate it
with the message established by the snapshot or start event. If ownership
or mapping is unknown, refresh before displaying content.

## Subsequent experiments

| Stage | Work to test | Passing evidence |
| --- | --- | --- |
| A2–A3 · Owned reads | Bind a web principal on the server. The [reviewed routes](https://github.com/dansasser/sim-one-alpha/blob/601ff3ab5903cb3d97a4c4590ad18add20af098b/src/api/routes/chat-sessions.ts#L29-L35) require a TUI identity for scoped sessions. Preserve existing terminal behavior. | An owner sees the same thread in two independent browser contexts. Another user receives no titles, history or stream access. |
| A4–A6 · Reliable submission | Map one stable client request ID to the admitted event. The [normalizer](https://github.com/dansasser/sim-one-alpha/blob/601ff3ab5903cb3d97a4c4590ad18add20af098b/src/api/connectors/web-api.ts#L36-L44) generates an event ID that [dispatch](https://github.com/dansasser/sim-one-alpha/blob/601ff3ab5903cb3d97a4c4590ad18add20af098b/src/api/routes/chat-events.ts#L249-L264) uses for idempotency. | Drop the first response and retry. Verify a single admission and one visible answer. A fresh intentional send of the same text creates another turn. |
| B1–B3 · Physical handoff | Install the background service on a test host. Pair one phone. Start a deterministic task on desktop, close the window, interrupt connectivity, resume on the phone and send one follow-up. | After reopening desktop, both devices show two distinct submissions with one answer each in the same session. Revoking the phone ends its stream and denies reconnect. The desktop still works. |
| B4 · Alerts | Exercise an authorized Cloud test deployment or record why a separate notification service is needed. | A generic alert opens current authorized state. A signed-out or revoked device receives no new alerts. Document OS and delivery mode. |
| B5 · Approval | Derive identity from the authenticated user and bind the decision to a specific pending action and revision. The [operator route](https://github.com/dansasser/sim-one-alpha/blob/601ff3ab5903cb3d97a4c4590ad18add20af098b/src/api/routes/approval-routes.ts#L38-L53) currently accepts a decision maker in the body. | Concurrent opposite decisions yield one audited result and at most one action. A stale phone cannot change the outcome. |

Keep provider credentials and the SIM-ONE gateway secret on the host. A
test of reading chat needs no remote terminal or file permissions. Repeat
the handoff with SIM-ONE unavailable and verify that Pi Kit reports the
failure without dispatching to another engine.

## Handoff and decision

Return the tested commits, commands with results and skips, a redacted
event trace, files changed, the rollback procedure and the next smallest
experiment. Record which client, service and physical device actually ran.
Use synthetic user data. Keep private reasoning, tokens and workspace
content out of the evidence.

Recommend a dedicated engine if ownership, replay, policy and handoff pass
without a second writable conversation history. If the host requires a
second execution authority, estimate the smaller alternative of reusing
only presentation components. Report unresolved tests before recommending
production use.
