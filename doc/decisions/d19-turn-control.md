# D19 Concurrency and stop

## Status

Open

## Owner question

What happens to competing sends and who may stop an active conversation?

Choose explicit busy responses, a bounded queue, or joined turns with one canonical answer. Define expiry, fairness, stop scope and handling of joined callers.

## Recommendation for review

Begin with one active intent and a visible busy response. Always reconcile retries before busy checks. Confirm broad cancellation and reject stale revisions.

## Evidence required

State transitions for two senders, duplicate retries, stop during rotation and an already joined Flue reply.

## Affected nodes

`pi-send`. Keep these nodes blocked until Daniel T Sasser II records the selection. If the owner declines a feature, revise its scope and downstream claims before scheduling it. A choice of technology grants no release authority.

Record the decision, owner, date, evidence, alternatives, consequences and rollback in this file. Reconcile the [catalog](../../decisions.json), manifest and graph in one reviewed change. See the [assignment map](../pi-kit/plan.md) and [source audit](../pi-kit/evidence.md).
