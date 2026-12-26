# Acceptance matrix and evidence

The [desktop recovery scenarios](desktop-recovery.md) add regression cases for the integrated worker and the device grant. Record the commit, client, provider and actual actions exercised for every result.

[Assignments](plan.md) · [Product](product.md) · [Access](access.md)

**Unexecuted plan.** Each required row needs three independent trials per claimed surface and mode. Give each trial a clean data root, unique host and session identifiers, fresh clients and a separately recorded result. Retries inside a trial count as one trial. Use owner Ada, desktop D, phone P, independent account Ben in a separate browser profile, sessions S1 and S2 and two projects with different sentinel facts.

| Case | Inject or exercise | Required observation |
|---|---|---|
| V0 · Baseline | Capture actual isolated gateway HTTP and replay equal text at positions 1, 1 and 2 through the SDK and actual renderer. Restart with empty display cache. | Expected HTTP statuses and counted fixture calls. Replay renders one `haha` answer, no native run, new dispatch or local history dependency. |
| V1 · Access | Open S1 on D and P. Try Ben, an expired grant, copied ID, incorrect host, unauthorized project and unsigned local browser. | Only authorized clients see permitted content and metadata. Denied requests cause no creation or task. |
| V2 · History | Read older pages during updates, request a missing ID, then change from S1 to S2 during a delayed read. | Stable ordered rows, no implicit create, no stale paint or change to the live cursor. |
| V3 · Admission | Drop acknowledgment before and after durable acceptance. Retry concurrently and after restart. Change content under the same key. Send identical text with a new key. | One admission per intent and one effect per action. Changed input conflicts. The intentional repeat gets a new receipt. Unknown acceptance never silently retries. |
| V4 · Recovery | Disconnect P for three updates, close D and the TUI, restart the adapter, then reopen. Stop the gateway separately. | Host work continues when a client closes. All views converge without dispatch. Outage is visible, with no engine fallback. |
| V5 · Rotation | Compact during activity, expire the offset, deliver a stale event and stop request, then read an old page. | Same product ID, older history intact, new watermark and no stale overwrite, missed final or cancellation. |
| V6 · Rendering | Interleave progress, nested work, tool-only steps, long output, late HTTP, duplicate final, empty settled reply and provider failure. | One root answer or explicit correlated failure. Safe bounded progress, no private data, focus and scroll preserved at both sizes. |
| V7 · Pairing | On a physical phone attempt wrong-host, expired and reused pairing. Exercise successful handoff. Revoke during a stream and try reconnect. | Two distinct intentional submissions with one answer each. Stream closes and future reads, writes and device delivery fail. Desktop and TUI continue. |
| V8 · Alerts | With opt-in, duplicate, delay and drop an alert while asleep. Revoke, sign out and open a stale alert. Also test the disabled path. | Generic content only. Opening fetches authorized current state. No further sends after revocation or sign-out. Disabled means zero registration and delivery. |
| V9 · Approval | Approve on D and reject on P concurrently. Repeat across restart, expiry, changed target and forged approver. | One audited winner bound to the authorized identity, exact target and revision. At most one execution, zero if denied. |
| V10 · Continuity | Start on TUI, retain a verified source, change the configured card at a turn boundary, continue elsewhere, restore Astra and reopen TUI. Disable web retrieval for recall. | Same product session, evidence and outstanding decisions despite a new backend thread. Recall trace uses only authorized scope. No foreign or removed facts. |
| V11 · Concurrency | Run a bounded coding task and independent research task concurrently in separate sessions. Race two clients on S1 and interrupt one. | Distinct workers, receipts, scope and results. Busy, queue or join matches D19. An unrelated task continues. |
| V12 · Recovery of installation | Fresh install, upgrade, incompatible host, sleep, restart, interrupted migration, rollback and terminal-only resume. | Version mismatch blocks unsafe operations. One gateway owns the data. Backups restore verified counts and the latest authorized work remains recoverable. |

## Live qualification after authorization

Run the matrix with deterministic fixtures first. Then run each of the following through the actual packaged TUI and authorized client using Astra three times with independent homes. Rotate which client sends first. Record the selected card at admission and the effective model, host, OS, service lifetime and network mode. Temporary loss of connectivity is a test input. A skipped backend or missing device remains unverified.

| Exercise | Evidence to retain |
|---|---|
| Coding | Make one bounded change to a disposable sample with a failing test. Inspect the authorized diff on another client. Verify the test changed from failing to passing, and one approved effect occurred. |
| Research | Retrieve a full public page and relevant GitHub evidence, compare against a local reference, preserve provenance and retain only approved high-scoring evidence. Ask again from another surface with search disabled. Verify scoped retrieval and removal. |
| Concurrent handoff | Run coding and research together. Close the initiating client, reconnect on the phone, send a follow-up, rotate generation and restore the TUI. Verify each session's outcome, source references and visible final. |

## Evidence contract

For every run record case, trial, revisions, environment, times of admission, first update, settlement and rendering, anonymized product session, generation, client intent, receipt, answer identity, offset range, invocation counts, permission outcome and rollback result. Keep separate counts for UI submissions, gateway admissions, Flue root runs, worker calls, tool effects and visible finals. Joined deliveries may reference one answer. Evidence must distinguish an observation replay from execution.

On empty output trace the client renderer, gateway finalizer, Flue settlement, model adapter and available provider request reference in order. Distinguish tool-only turns, connection loss, rejection, rate limits and missing terminal content. Mark the fault unresolved when evidence ends. Redact private input, prompts, internal reasoning, host paths, credentials, device tokens and raw workspace files. Record all failures, skips and corrections. Rerun the affected matrix with three new independent trials after a fix.
