# One conversation across the terminal, desktop and phone

[Phase Zero](README.md) · [Assignments](plan.md) · [Acceptance](acceptance.md)

## Release boundary

Preserve the installed Linux terminal experience and all existing beta requirements. This is a separately gated client proposal. A browser demonstration, a packaged local desktop client and a paired device each require their own evidence. The first usable increment is an owner-only desktop view of an existing session with recoverable history. Enable sending only after proving durable admission. Pairing, approval and alert delivery each require a separate capability.

## What a user can verify

| ID | Outcome | Acceptance |
|---|---|---|
| P1 | Start in the TUI, find the same project and conversation on desktop, read older messages and return to the newest without losing position. | V1, V2, V5 |
| P2 | Send once, see acceptance, follow research and coding, distinguish verification from activity and see one authoritative final answer or a reason the task stopped. | V3, V4, V6 |
| P3 | Close the window, interrupt the network, rotate the active generation or change the configured backend between turns. Reopen without replaying work. | V4, V5, V10 |
| P4 | Inspect sources and permitted changes. The researcher can retrieve retained material, the orchestrator controls what becomes durable knowledge, and worker capabilities stay scoped. | V6, V10, V11 |
| P5 | Pair and revoke a phone. It can read the same thread and continue a task only within its grant. An alert can take the owner back to current state if alerts are enabled. | V1, V7, V8 |
| P6 | Inspect the exact pending operation and decide once from a permitted device. A stale decision cannot execute a different action. | V9 |
| P7 | Install, update, disable and roll back the client while keeping the terminal and its data usable. | V12 |

## User journey

1. Select a host and sign in. Select an authorized project and an existing session. Empty history, offline status and denied access are distinct. Creating a session requires a separate explicit action.
2. Land at the latest answer with visible session title, workspace label, effective model, connection state and any pending approval. Scroll up for earlier history without losing incoming updates. Switch sessions without carrying over a draft or result.
3. Send a request. A pending draft becomes an accepted turn after the server receipt. A timeout offers reconciliation. Show which worker is active and what evidence was verified. A tool-only turn is still in progress.
4. On the phone, open the same session, inspect the latest state, and continue when permitted. Return to the TUI and recover both user messages, sources and answers. An unavailable host never silently redirects work.
5. Disconnecting a client leaves the task running. An authorized stop identifies what it will affect. Signing out removes device-local access. Revocation prevents future delivery to that device.

## Outside this proposal

No replacement orchestrator, import of Pi or ACP transcripts, shared worker accounts, arbitrary remote terminal, unrestricted filesystem, independent provider credentials, public hosting, mandatory cloud subscription or new app-store release. Existing protocol loading, evidence scoring, approved tools and model configuration remain server concerns. A new capability needs a separate decision if the existing stack cannot supply it.

## Success criteria

Every mandatory scenario has three independent passes for the claimed surface, a redacted trace and an owner review. Count distinct submissions, dispatches, action effects and final rows at their actual boundaries. A UI screenshot alone proves presentation. Report platform gaps, cost and measured latency separately. No claim of parity with another coding tool follows from a demo.
