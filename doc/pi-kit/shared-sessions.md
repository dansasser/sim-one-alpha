# Shared sessions and Doc Index access

[Decision D18](../decisions/d18-identity-migration.md) · [Session contract](session.md) · [Experiment](experiments/pi-probe/README.md) · [Integration test](../../scripts/test-shared-sessions.mjs)

The gateway issues an expiring grant for one existing or new TUI session. Revision 94 supports optional desktop permissions alongside the original read-only mode. A session stays private until an operator explicitly issues a grant. Sharing never changes its original owner, active session, Flue generation, worker scope or retained documents.

## What sharing includes

Each transcript request must name an authorized session. Knowledge covers the original Doc Index collection for the TUI connector, actor, conversation and project. **Multiple sessions can use one collection.** Granting access to it allows searching all retained material in that collection. It grants no other transcripts. If that scope is too broad, do not issue the grant.

A configured host operator secret is required. Each viewer gets a unique, opaque bearer credential. Anyone holding it can use that grant until expiry or revocation. Keep it in the trusted client host, outside URLs, browser storage, logs and chat. The [local Pi Kit adapter](../../clients/pi-kit/README.md) exposes transcript reads and explicitly permitted actions. Browser access stays on loopback. Remote phone access is deferred.

## Owner operations

Use a local, non-forwarded request without a browser Origin and include the configured `x-api-secret`. Never give that secret to a viewer. All examples use placeholder field names.

1. Choose the exact session ID from the existing owner session list. Read `GET /api/chat/sessions/{id}/grants`. This dry run returns a scope, permissions, collection notice and grant inventory without creating a grant. Review the title, project and collection key. A missing session, ambiguous identity, mixed project history, archived session or unsupported connector is unavailable.
2. Issue `POST /api/chat/sessions/{id}/grants` only for an approved scope. Supply `label` (1–80 characters), `revision` from the preview and `ttlSeconds` (1–86,400). The optional `permissions` array can include `send`, `stop`, `decide`, `rename` and `create`. Omission preserves read-only behavior. A changed scope returns 409. The 201 response returns `grantId`, `expiresAt` in epoch milliseconds and the token once.
3. Review the inventory with the same GET. It shows label, issue time, expiry, last access and revocation. It cannot reveal the token. Use a separate grant for each reader.
4. Revoke via `DELETE /api/chat/sessions/{id}/grants/{grantId}`. The operation is idempotent. The reader loses access on its next check, including the final check of a pending transcript or knowledge request. Data already received by a reader cannot be recalled.

## Viewer operations

Provide only `Authorization: Bearer <grant>` to the gateway. The host derives identity and collection from its own database. Client-provided scope fields are rejected. The list includes the original session and sessions created under this grant. A new grant for the same original session has its own list.

| Method | Path | Result |
|---|---|---|
| GET | `/api/shared/sessions` | Authorized sessions and permissions |
| GET | `/api/shared/sessions/{id}` | Exact session summary without a create or resume side effect |
| GET | `/api/shared/sessions/{id}/transcript` | Ordered public prompts, completed answers and status. Optional `limit` of 1–100 and `before` cursor |
| GET | `/api/shared/sessions/{id}/observe` | Current public window or bounded wait for a change. Optional `limit` of 1–100 and `cursor` from the last head window |
| POST | `/api/shared/sessions/{id}/knowledge/search` | JSON body with `query` of 1–1,000 characters. Returns matching passages with relevance and available source references |

Missing credentials return 401. Wrong objects, stale bindings, expired grants and revoked grants are hidden behind 404. Bad parameters return 400. Temporary read failures return 503. All shared responses request no storage. The existing TUI remains a trusted process on its host. A local shell with direct access to that host remains inside the original trust boundary. Never expose the raw operator routes through a viewer proxy.

## Interactive desktop

Every path below is relative to `/api/shared/sessions`. The gateway rechecks scope and binds each command to the trusted session identity. The desktop cannot supply an actor, project or Flue instance. Use a fresh UUID for each intentional action and retain that UUID when checking its outcome.

| Method and path | Permission | Body or result |
|---|---|---|
| POST on the collection | create | `intent`, `title`. Creates a session with independent history in the same project and collection. The TUI selection stays unchanged. |
| POST `/{id}/turns` | send | `intent`, `text`. HTTP 202 acknowledges admission. |
| POST `/{id}/rename` | rename | `title` and the `titleRevision` seen when editing began. The list and resume responses supply this number. A stale edit returns 409. Refresh and review the new title before editing again. This counter is separate from the grant revision. |
| GET `/{id}/turns/{intent}` | original grant | Recover the existing receipt without submitting another task. |
| GET `/{id}/status` | scoped access | Current model, turn and receipt. Approval details require a local client with decide. |
| POST `/{id}/stop` | stop | `receipt`, `generation`, `confirm: true`. A stale stop conflicts. Already completed effects stand. |
| POST `/{id}/decision` | local decide | `request`, `revision`, `approved`, `intent`. Use `cancelled: true` with a refusal to cancel. A continuation also requires send. |

For an eligible clone, review its remote, branch, destination and risk before sending `approved: true` and `resume: true`. The gateway waits for the original turn to complete and checks the grant again. It runs only the stored operation. Reopen the same session after a disconnect to check the continuation and its Git evidence. A completed chat turn alone cannot establish that a checkout exists. Older requests without saved arguments and other actions can record a decision only.

The [Android pilot](../../clients/pi-kit/mobile/README.md#paired-workbench) uses a separate, short-lived send grant. Pairing a device does not give it the desktop grant or permission to decide actions.

[Decision D19](../decisions/d19-turn-control.md) permits one active turn per session. Another session can work independently. Sending different content under an existing intent or sending while busy returns a conflict. Identical retries retrieve the existing receipt. Closing the desktop view leaves a submitted task running. After gateway restart, pending work is reconciled through the Flue SDK when API traffic resumes. If admission cannot be confirmed, the receipt remains uncertain and blocks automatic resubmission. Inspect the saved turn and Flue state before further action.

## Observation and recovery

A first read returns a generation number and an opaque observation cursor. Reuse that cursor with the same window size. A matching cursor waits for the Flue SDK observer or a bounded recheck. HTTP 204 means keep the current view and observe again. A changed, stale or unknown well-formed cursor returns a complete replacement window. This handles compaction, stream resets, gaps and equal text at distinct positions. Earlier pages use `before` and never advance the live cursor. The SDK observes only the active generation. The gateway reconciles the materialized history of every saved generation before answering, including after a bounded wait. That favors continuity over minimum read cost for very long sessions.

An unfinished turn has a running status. Completed root answers require settlement. Failed and empty replies remain attached to their turn. Internal activities, compaction summaries and reasoning are withheld. A viewer closing its read detaches the observer. It cannot abort the turn. The gateway checks the grant throughout the wait and again after asynchronous work. HTTP 404 ends the view. A temporary error requires a fresh snapshot.

## Persistence and recovery

Session startup adds grants, permissions, child bindings, turn receipts, indexes and cleanup triggers in the existing session database. The store retains a digest only. A change to the session identity, archive state or deletion removes bindings. Every access checks the current session and event scope. For events without a project field the resolver follows the same configured project fallback as Doc Index, then `default`. Inspect that fallback when granting older sessions since the historical environment cannot be reconstructed. A changed mapping fails closed for an existing grant. No session or vector backfill is needed.

The server reads all saved generations using their bound instance paths. The Flue history response has its own internal conversation ID. For transcript projection the gateway associates it with the requested generation so that the current stream offset resolves correctly. Shared readers receive no stream URL, raw tool activities or hidden reasoning.

Before an eventual deployment, back up the session store with SQLite's backup mechanism. For rollback revoke grants before downgrading, retain the compatible additive table and preserve newer session data. No deployment or live data migration occurred during these trials.

## Earlier read-only verification on 23 December 2026 UTC

Three independent loopback-only gateway processes used fresh homes and SQLite stores, real Flue persistence, deterministic local chat and local ONNX. The [test](../../scripts/test-shared-sessions.mjs) verifies one accepted TUI turn, a pre-grant history, grants for that session and an empty new session, another reader, unauthorized access, three restarts, removal, revocation and unchanged original history. The unit fixture additionally opens a pre-migration schema, verifies token digest storage and exercises expiry, scope changes and revocation during a read.

| Trial suffix | Gateway ports in order | Flue submissions | Provider calls | Recall, deletion and revocation | Regression checks |
|---|---|---|---|---|---|
| 8c32ca29c8b6 | 38787, 42003, 41447, 33827 | 1 | 1 | Pass | 134/134 |
| f6fad0a9f2db | 38985, 42967, 42925, 45373 | 1 | 1 | Pass | 134/134 |
| d0038261894a | 46575, 42653, 45819, 39779 | 1 | 1 | Pass | 134/134 |

Reproduce in a disposable Linux checkout with fresh configuration, the repository's embedding assets and the Node 22 toolchain. Run `pnpm run typecheck:emit`, `node scripts/copy-runtime-config.mjs --tsc` and `pnpm run build`. From that checkout run the command below once per trial, with private HOME and writable temporary storage. The built server and test area need to be on the same filesystem. The script removes only the temporary runtime it created.

```sh
bwrap --ro-bind / / --bind "$PWD" "$PWD" --dev /dev --proc /proc --unshare-net \
  -- node scripts/test-shared-sessions.mjs
```

During development we corrected a SQLite first-open lock race, a missing test metadata field and a fixture that assumed Flue's internal conversation ID equaled the product ID. The sandboxed unit runner also needed a writable private temporary directory. Only the corrected runs are counted. Those gateway checks exercised no physical device, live provider or Pi Kit send. The [native desktop tests](../../clients/pi-kit/README.md) separately exercise Astra from the Pi Kit composer, cold recovery and session isolation. The shared response uses final text following the last tool when present. The source stream retains intermediate narration.
