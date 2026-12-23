# D20 Remote device access

## Status

Open

## Owner question

Which client, host topology and authenticated transport may a paired phone use?

Compare private direct HTTPS in a browser or native shell, an approved relay deployment, or local-only deferral. Specify grant lifetime, origin policy, service owner and revocation behavior.

## Recommendation for review

Evaluate one private host and one physical device first. Keep management and shell access unavailable. Confirm that the chosen mode permits fresh SIM-ONE messages.

## Evidence required

Trust diagram, selected OS and client, service startup plan, transport and credential review, cost and abuse controls.

## Affected nodes

`pi-phone`. Keep these nodes blocked until Daniel T Sasser II records the selection. If the owner declines a feature, revise its scope and downstream claims before scheduling it. A choice of technology grants no release authority.

Record the decision, owner, date, evidence, alternatives, consequences and rollback in this file. Reconcile the [catalog](../../decisions.json), manifest and graph in one reviewed change. See the [assignment map](../pi-kit/plan.md) and [source audit](../pi-kit/evidence.md).
