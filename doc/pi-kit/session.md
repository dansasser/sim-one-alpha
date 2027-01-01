# Session, knowledge and gateway contract

[Product](product.md) · [Evidence](evidence.md) · [Presentation](client.md) · [Device authority](access.md)

Proposed contracts below describe the behavior to verify. Route names are illustrative. Keep existing TUI wire behavior compatible. Extend the existing gateway and session store before introducing any new service.

## Authority and persistence

| Entity | Authority and invariant |
|---|---|
| Principal | The host resolves authenticated owner, device grant, capabilities and expiry. Audit the real connector and device on each request. Ignore identity, origin overrides and workspace paths supplied by the caller. |
| Project | Resolve an opaque authorized workspace reference to an existing canonical project on the host. Reject a missing, moved or out-of-scope workspace before loading tools. |
| Product session | SIM-ONE owns one stable ID, owner, project binding, title, lifecycle, ordered generations, transcript continuity, pending submissions and knowledge scope. A device can lose access without changing that ID. |
| Execution | Flue owns the orchestrator conversation for one generation, its worker tasks, durable events, hooks, history, replies and cancellation. Only the gateway resolves those IDs. A backend thread may disappear without losing product state. |
| Client | Keep only revocable bindings, draft and replaceable rendering state. Key by authenticated host, account, project and session. A Pi Kit thread ID never authorizes a lookup. |

### G1 · Identity and lifecycle

[D18](../decisions/d18-identity-migration.md) selects [explicit host-issued grants](shared-sessions.md) for existing and new TUI sessions and their original knowledge collections. Preserve current connector isolation for all unrelated sessions, including Telegram. Keep the original TUI origin valid. Use one server-side resolver for list, read, create, resume, send, observe, cancel, rename, archive and approval checks. Include only active grants in discovery. Return indistinguishable missing and inaccessible responses on object lookup.

Create allocates a new ID once per create intent. Resume requires an existing accessible ID. Never auto-create on a shared-client miss. Rename uses a revision precondition. Archive removes a session from active selection and rejects new writes. Require explicit disposition of pending work before archive. Deletion, export and sharing stay unavailable to a client without a dedicated policy. Existing sessions remain private by default.

Migrate additively. Inventory owner, origin, project, generation and index bindings. Record counts, ambiguities and a dry-run mapping. Require approved mapping and restorable backups. Keep unresolved rows local-only. Apply versioned, restartable transactions with unique keys, then compare counts and oldest/newest messages from the original TUI. On mismatch stop sharing and restore the prior mapping before reopening writes.

### G2 · Shared context

Resolve the approved knowledge namespace from the canonical owner, project and product session before the existing trusted prompt and protocol path. Preserve the historical namespace for approved legacy sessions through an explicit mapping. Never widen the index by dropping connector or actor predicates globally. Audit the actual transport separately. Recheck scope on retrieval and retention. Preserve stable citation IDs, source revision, retrieval date, duplicate handling, retention scores and deletion markers. Rebuilding an embedding index must preserve its source membership.

The orchestrator retrieves scoped memory and Doc Index evidence, delegates research through Flue, reviews evidence and uses existing retention and removal controls. The researcher reads only delegated scope and returns scored candidates. Coding receives task-specific context with current workspace permissions. No client writes protocols, vectors or worker memory. Test recall with web access disabled, then repeat after intentional removal and from an unrelated account. Prove absence by tracing retrieval, not by asking a model what it remembers.

### G3 · Logical gateway operations

| Operation | Inputs | Successful result |
|---|---|---|
| List sessions | Authorized project, bounded opaque page | Stable IDs, title, revision, state and effective model label |
| Open and read older | Session ID, optional history cursor | Ordered public rows with stable IDs, generation marker, history cursor, current observation watermark, active receipts and allowed actions |
| Observe | Session ID and server-issued observation cursor | Ordered public deltas or a resnapshot instruction. Check the grant throughout the stream. |
| Submit | Session ID, stable client message ID, text and approved attachment references if supported | HTTP 202 with durable receipt, request ID, accepted generation, delivery state and lookup reference |
| Reconcile | Session ID and client message ID or receipt | Pending, admitted, running, waiting, complete, failed, stopped or indeterminate, plus canonical answer reference when available |
| Stop | Session ID, generation, active run revision and request ID | Current cancellation state or conflict. Require explicit scope under D19. |
| Decide | Pending action ID, revision, operation digest, choice, request ID | Authoritative decision and action status under [B5](access.md#b5--decisions) |

Authenticate before lookup. Reject malformed requests with 400, unauthenticated requests with 401, unavailable capabilities with 403 and hidden objects with 404. Return 409 on stale state or changed intent, 429 with retry guidance on limits and 503 when the host cannot establish service. Include a safe reason, correlation reference and retry eligibility. Never express failure as an empty successful answer.

### Submission and recovery

1. Generate a client message ID per intentional send. Keep it through retry and restart. Identical text sent intentionally again gets a new ID. Scope uniqueness to owner, project, session and ID. Compare a canonical digest of immutable user input including attachments. Exclude retry timestamps and current model or generation.
2. Authorize, then look up that key before checking busy state or selecting a new generation. Concurrent duplicates converge on a single durable reservation. Different input under the same key conflicts. Serialize distinct new intents per D19. Do not route to a replacement generation after uncertain delivery.
3. Persist the original normalized event ID, timestamp, conversation binding and trusted context reference once. Keep the existing prompt preparation, protocol hooks, model policy and Flue dispatch path. Reuse its idempotency identity for recovery. Never let a client send directly to an SDK instance.
4. Persist the admission from the dispatch acceptance callback before returning 202. A reservation alone is pending. After a crash between dispatch and receipt, reconcile against durable Flue delivery using the original identity. If the pinned API cannot prove the result, expose indeterminate status and block automatic resubmission. Prove the recovery window experimentally before enabling writes.
5. A host-owned finalizer resumes unsettled receipts on startup. Read submission replies, follow `answeredBySubmissionId` for joined deliveries and bind all related receipts to one root answer. Reconcile transcript, usage and context updates idempotently by stable keys even after disconnect. Avoid background work tied only to the HTTP request. A successful root with no displayable reply becomes a traced failure after settlement. A tool-only step is intermediate.
6. Record normalized, admitted, first activity, finalized and client-rendered timestamps plus redacted failure stage. Test failures at each boundary. A transport retry must never repeat a tool side effect.

### Ordering, generation changes and control

Use the public Flue observation and history contracts in the host. Validate the production bundle before relying on SDK exports. The older-page cursor and observation cursor are distinct. Bind the latter to the authorized stream incarnation, generation and offset. Establish a no-gap snapshot by buffering observation while reading history, then deduplicate overlapping rows by stable event identity. If no consistent watermark is available, reconcile against a second history read and prove the overlap before advancing.

Ignore already-applied identities. Treat equal content at different offsets as distinct. Refresh on a gap, expired cursor, changed incarnation or generation. Discard late responses from a previous selection. Keep older committed generations readable. Reconcile old pending receipts against their original generation even after rotation. A resnapshot never submits a prompt.

Model selection follows the existing owner configuration boundary. Display the effective card on each accepted turn. Switch at a safe turn boundary and verify earlier context, citations, approvals and worker linkage remain available. Do not imply per-session settings while configuration is global. An unavailable model produces a visible error.

Flue abort can affect a whole conversation. Default proposal under D19 is one active intent, explicit busy status for competing intents and a separately confirmed conversation stop. Reject outdated stop requests. Show stopping until settlement and preserve completed effects. Client disconnect, storage failure and sign-out detach observation only.
