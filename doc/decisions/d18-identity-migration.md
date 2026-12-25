# D18 Session ownership and migration

## Status

Resolved

## Decision

On 23 December 2026 UTC Daniel T Sasser II explicitly selected sharing an existing or new session and its original knowledge by individual grant. The alternative limited eligibility to newly created sessions. No session is automatically shared. Authorization covers G1 and G2 in this worktree following [A0](../pi-kit/experiments/pi-probe/README.md). D17 and the later client, send, remote, approval and distribution decisions remain separate.

## Scope and evidence

SIM-ONE keeps its original TUI owner, session, runtime generations and knowledge. A host operator authenticated with the configured API secret can inspect the mapping without changing the session. The host must confirm the exact session and collection at issue. Neither an ID nor a client-supplied actor or project proves authority. Sessions with no identifiable owner, inconsistent events, mixed projects or an archive marker are ineligible. This phase does not change Telegram or web origin isolation.

| Principal | Access |
|---|---|
| Existing owner | Existing lifecycle controls and trusted host grant management |
| Granted client | Read one session and search the explicitly mapped original Doc Index while valid |
| Other, expired or revoked client | No discovery, history or knowledge through the grant |
| Research and coding workers | Existing delegation and scope. No grant-management privilege |

[Session specification](../pi-kit/session.md) and [acceptance matrix](../pi-kit/acceptance.md) govern verification. Check the inventory, a fresh and a legacy transcript, offline recall, deletion and revocation across restart. Current collection keys can span sessions for the same connector, actor, conversation and project. Sharing the collection never grants another transcript. A grant confers no raw worker state, write or tool access.

## Recovery and consumers

The additive migration requires no historical copy or reindex. Back up the owner store before an installation upgrade. To undo sharing, revoke the individual grant. Removed evidence must disappear on the next search. Deleting a session invalidates its bindings. Keep the original store intact on downgrade and revoke before rollback. No client send or submission tombstone policy is introduced here.

Direct consumers are `pi-identity` and `pi-knowledge`. The shared specification verifier and plan consume the decision as required by the graph. Reopen affected evidence if the scope changes.
