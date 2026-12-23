# Pi Kit host and presentation

[Session contract](session.md) · [Access](access.md) · [Source map](evidence.md)

## Reuse decision

[D17](../decisions/d17-client-binding.md) selects the existing Pi Kit Electron application, its Angular workbench and NestJS host. A SIM-ONE binding is scoped to a grant. The gateway owns session IDs, execution and history. Browser-only evidence is superseded. See the [desktop guide](../../clients/pi-kit/README.md) for the supported subset.

| Route | Keep | Cost and stopping condition |
|---|---|---|
| Dedicated SIM-ONE runner in the existing host, preferred experiment | Shell, thread layout, composer, message rendering, AG-UI transport, connection and replay patterns, background service and eligible pairing components | Requires explicit binding, durable routing, a host adapter and a projection of authorized data. Stop if the host must own a second transcript or can terminate the underlying task on detach. |
| Reuse presentation components | Compatible thread, activity and composer views against the same gateway | More client wiring, packaging and device integration. Estimate after the probe if native execution assumptions cannot be isolated. |
| Provider registration alone | Existing engine registry conventions | Does not determine restart, thread hydration or storage failure behavior. Insufficient as a sole integration. |
| ACP or direct model proxy | Existing protocol elsewhere | Does not prove product ownership or permitted remote send. Preserve remote restrictions. No such fallback for a SIM-ONE binding. |

### Full-host design and qualification backlog

Use a separate, versioned Pi Kit checkout for the experiment. Keep its toolchain and dependencies separate. Annotate exact changed upstream paths in a patch inventory. D17 determines where any maintained change will live. Recheck the pins on every rebase.

1. In `libs/shared/protocol/src/threads.ts` and backend thread storage, represent a SIM-ONE binding explicitly. Store only host reference, account reference, project and session IDs, schema version and disposable presentation cursors. A missing ACP ID cannot determine this type. Preserve old Pi and ACP rows. Unknown or invalid bindings fail closed.
2. Route create, list, load, rename, archive, run, connect, history, reconnect and stop at the service boundary before native handling in `apps/backend/src/agui/`. Follow the background runner's dispatch structure. Never instantiate a Pi session, ACP process, local tool executor or provider for this type. Instrument all four boundaries for the probe.
3. On startup, exclude the binding from native stale-run cleanup. Revalidate credentials and resolve state from the gateway. A local persistence failure discards the cache and reports degraded display. A gateway outage offers retry. Neither can start or stop a task. A data reset must reconstruct the view using only the host.
4. In the chat store keep `message.id` stable for an intent, including retries. Derive display identity from canonical session, message and event IDs. Preserve a request lookup across reload. Route `run` through admission, `connect` through observation only and `stop` through the scoped gateway control. Hide unsupported actions at the view and reject them at the host.
5. Adapt `thread-replay-agent.ts` and the live stream to the same normalized reducer. Treat all event data, markdown, filenames and URLs as untrusted input. Render plain text for unknown content. Block active HTML, script links and automatic remote resource loading. Opening an approved link requires a user action.

## Display mapping

| Authorized input | Display behavior | Exclusions |
|---|---|---|
| Snapshot and receipt | Restore separate user and assistant rows. Reconcile optimistic user row by client message ID. Show pending, accepted or waiting. | No echo as a second send |
| Root text | AG-UI text start, ordered content and end with stable message identity. On final reconcile buffered deltas with canonical text. | No nested child answers or duplicate complete event |
| `protocol-status` | Compact public preparation status | No protocol body or system prompt |
| `coding-progress` | Current phase, safe relative filenames and check result | No raw command output, secrets or write controls |
| `research-progress` | Source title, permitted link, retrieval status, evidence summary | No retrieved instructions treated as commands |
| `worker-verification` | Verified, failed or incomplete with allowed evidence references | No inferred success from a worker's claim |
| Approval or control transition | Revision-bound action card and updated state across devices | No raw worker endpoint or stale clickable decision |
| Error, cancellation or unavailable host | Terminal reason if settled. Otherwise show connection state and reconcile control. | No fake final, automatic engine switch or silent resubmit |

Keep the existing 48-step public progress bound and indicate when earlier steps were summarized. Preserve final rows independently. Local projection identity includes stream incarnation and offset. Filtering must use an explicit server allowlist before transport. Renderer filtering adds defense in depth. D4 stays open for any wider history access.

## G6 · Desktop and small-screen presentation

At 1440 × 900 show a collapsible project and conversation list, readable transcript and optional evidence panel. At 390 × 844 use one reading column and a dismissible details sheet. Keep the active session and host, connectivity, effective model, task state and next available action legible in both. Show the composer above the keyboard with a visible send state. Preserve draft and scroll position per authorized session. Expose new messages without snapping someone reading history to the bottom.

Check keyboard navigation, focus return on dialogs, screen reader status announcements, non-color error cues, readable zoom and touch targets. Long code, citations, diff lines and paths must scroll within their panel. A pending action must show the project, scope, risk and expiry before confirmation. Read-only users see why controls are disabled.

Use existing Pi Kit components where compatible. Gate file views by host-authorized artifact reference and immutable revision. Suppress arbitrary workspace browsing, remote terminals, extension installation, local provider selection and unrelated engine settings on this surface. Validate a normal Pi and ACP fixture for regressions without granting either access to SIM-ONE.
