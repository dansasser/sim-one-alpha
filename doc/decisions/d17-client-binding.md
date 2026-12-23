# D17 Client integration

## Status

Open

## Owner question

Which Pi Kit surface and maintenance location should SIM-ONE adopt?

Choose a dedicated host runner with explicit bindings, a presentation-only integration, or stop. A provider alone leaves storage and restart behavior ambiguous.

## Recommendation for review

Prefer the runner only if the isolated probe proves replay, cache replacement and zero native execution. Identify who maintains the patch and how updates are reviewed.

## Evidence required

Three probe traces, compared change inventory, license review and rebase cost at both pinned revisions.

## Affected nodes

`pi-runner`. Keep these nodes blocked until Daniel T Sasser II records the selection. If the owner declines a feature, revise its scope and downstream claims before scheduling it. A choice of technology grants no release authority.

Record the decision, owner, date, evidence, alternatives, consequences and rollback in this file. Reconcile the [catalog](../../decisions.json), manifest and graph in one reviewed change. See the [assignment map](../pi-kit/plan.md) and [source audit](../pi-kit/evidence.md).
