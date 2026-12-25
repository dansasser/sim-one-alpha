# Device access and operations

[Gateway](session.md) · [Client](client.md) · [Verification](acceptance.md)

## Permissions

| Actor | Allowed by default | Separately authorized |
|---|---|---|
| Existing TUI owner | Existing local product capabilities | Explicit share, pairing and revocation under owner policy |
| Signed-in desktop | List and read granted sessions, follow public updates | Create, send, manage, inspect a scoped artifact, stop, decide |
| Paired phone | Read the specifically granted sessions | Continue, decide and receive generic alerts independently |
| Pi Kit host | Translate requests using a scoped host identity | No ambient workspace, worker or model access |
| Worker | Existing Flue delegation and tool scope | No client session management or device enrollment |

All new privileges default off. A permission must hold at the gateway even if the client control is hidden. Revalidate at admission, subscription, event delivery, action commit and receipt lookup. A device's privileged action cannot use a general operator secret. Keep model keys, gateway credentials, refresh secrets and pairing material out of browser storage, URLs, crash reports, analytics and logs.

## B1 · Enrollment and revocation

D20 chooses the first supported surface and deployment mode. Prefer an owner-controlled private authenticated HTTPS path for evaluation. Compare Pi Kit direct pairing with its Cloud path separately. Verify permitted send behavior in the selected mode. No automatic exposure, relay, reverse tunnel or disabling upstream restrictions. Local browser access also requires authentication and explicit origin checks. Protect state changes from cross-site requests. Authenticate streams including reconnects. An untrusted forwarded header cannot establish trust.

1. The owner verifies the expected host, account, scopes and device. Create a short-lived single-use challenge bound to that host and requested scope. Reject mismatched host, expiry and reuse. Confirm on the host before granting access.
2. Issue a revocable per-device grant with expiry and least privilege. Use the selected platform's protected credential facility or a secure server session. Limit grant lifetime and retry attempts using approved deployment policy. No offline privileged queue.
3. Revoke by invalidating the grant and its refresh path, closing streams and removing future push targets. Other devices continue. Reject previously queued writes and deep links on reconnect. Purge cached data on local sign-out, expiry or receipt of revocation. A disconnected device cannot be remotely erased. Minimize offline data and require reauthorization before redisplay.
4. Record redacted issue, refresh, use, denied action and revocation events. Keep audit access separate from chat access. Test wrong account, copied session, expired token, unpaired browser, untrusted origin, revoked stream and cross-project artifact.

## B5 · Decisions

Show the immutable action description, exact scope, target, revision, digest, expiry, requesting session and consequences. Resolve the approver from the authenticated grant. Never forward a phone-supplied `decidedBy` or expose the existing operator route. Require fresh confirmation for sensitive actions under the current approval policy.

Atomically compare pending state, revision, digest, expiry and authorization, then commit one decision and record the execution intent. Same-request retries read back the result. A competing decision receives a conflict and refreshed status. A changed target requires a new request. Reject and expiry never execute. Correlate executor acknowledgment with the durable intent. After an uncertain side effect, reconcile before retry or require operator review. Verify no more than one effect even after host restart. Notify every authorized view of the outcome.

## B4 · Optional alerts

D21 selects disabled or an approved native delivery path for specific platforms. Start with foreground refresh. Require opt-in, explicit device registration and a demonstrated transport for any push claim. Send only a generic update and opaque reference. On open, authenticate and fetch current state. Reordered, duplicated or dropped messages must have no effect on actions. Do not send future alerts to revoked or signed-out devices. In-flight notices contain no sensitive content. Record OS, build, app state, permission and delivery mode per test.

## B2, B3 and distribution

Use one supervised SIM-ONE gateway per authorized data root. Detect an existing instance, verify its identity, protocol compatibility and readiness, then attach. A TUI child process continues to work in standalone mode. In shared mode the TUI or desktop must never terminate a service owned by the host. Test WSL restart, host sleep and lost network separately. A sleeping host is unavailable. Reconcile active receipts after startup before enabling sends. Keep Windows UI paths separate from canonical Linux workspace paths.

D22 covers host and device support, install and update responsibility, signing, provenance and distribution rights. Record exact source and lockfile revisions, license and notice inventory including upstream MIT terms, owner settings isolation, upgrade compatibility, checksums and recovery instructions. No bundling or publishing from the experiment. Build separately per approved target and verify on clean systems. A browser viewport does not demonstrate a native phone build.

## Rollback

Disable new admissions and pairing. Reconcile or explicitly drain active work. Revoke grants, detach adapters, stop only the separately owned service when safe and remove the optional client. Verify the TUI resumes the newest and oldest tested turns, retained knowledge and pending approvals. Prefer leaving compatible additive schema in place. A database restore requires a verified pre-change backup, reconciliation of later accepted turns and explicit authorization against data loss. Retain redacted audit evidence.
