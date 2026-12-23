# D18 Session ownership and migration

## Status

Open

## Owner question

How should an existing TUI owner grant access to a project, session and knowledge collection?

Choose explicit per-session adoption with mapped legacy scope, or limit sharing to newly created sessions. Broad connector equivalence risks exposing unrelated history.

## Recommendation for review

Prefer explicit mapping with private defaults. Leave ambiguous rows isolated. Specify who may create, rename, archive and revoke, and how long idempotency tombstones remain valid.

## Evidence required

Redacted dry-run inventory, grant matrix, migration and recovery example, deletion and offline recall expectations.

## Affected nodes

`pi-identity`, `pi-knowledge`. Keep these nodes blocked until Daniel T Sasser II records the selection. If the owner declines a feature, revise its scope and downstream claims before scheduling it. A choice of technology grants no release authority.

Record the decision, owner, date, evidence, alternatives, consequences and rollback in this file. Reconcile the [catalog](../../decisions.json), manifest and graph in one reviewed change. See the [assignment map](../pi-kit/plan.md) and [source audit](../pi-kit/evidence.md).
