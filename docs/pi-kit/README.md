# Pi Kit and Flue for SIM-ONE Alpha

**Proposal · 16 December 2026**. Evaluate Soverius AI's Pi Kit as the
desktop and mobile interface for SIM-ONE Alpha. The first goal is to start
a task on a desktop, continue it on a phone and return to the same
conversation. SIM-ONE retains responsibility for execution, memory,
protocols, workers and approvals.

[First agent assignment and acceptance tests](agent-plan.md) ·
[Reproduce the Flue replay check](replay-check.md) ·
[Pi Kit phone screenshots](https://github.com/Soverius-AI/pi-kit/tree/v1.0.6/apps/remote-client/fastlane/screenshots/en-US)

## Why Pi Kit is a candidate

**Flue and Pi Kit are both built on Pi.** The integration question is how
to present a Flue conversation in Pi Kit while keeping one agent in charge.

| Layer | Evidence at the reviewed revision |
| --- | --- |
| Flue 2.0.1 | Its runtime [imports Pi's Agent](https://github.com/withastro/flue/blob/v2.0.1/packages/runtime/src/session.ts#L9-L16) and [constructs its agent loop](https://github.com/withastro/flue/blob/v2.0.1/packages/runtime/src/session.ts#L2164-L2174). |
| SIM-ONE Alpha | [PR #97](https://github.com/dansasser/sim-one-alpha/pull/97) uses Flue 2.0.1. Its [lockfile](https://github.com/dansasser/sim-one-alpha/blob/601ff3ab5903cb3d97a4c4590ad18add20af098b/pnpm-lock.yaml#L3529-L3533) resolves Pi Agent Core and Pi AI to 0.83.0. |
| Pi Kit 1.0.6 | The [desktop package](https://github.com/Soverius-AI/pi-kit/blob/v1.0.6/package.json#L138-L146) uses Pi Coding Agent 1.10.0. Its backend [creates a Pi session](https://github.com/Soverius-AI/pi-kit/blob/v1.0.6/apps/backend/src/pi/load-pi.ts#L155-L165) and its [adapter](https://github.com/Soverius-AI/pi-kit/blob/v1.0.6/libs/shared/pi-adapter/src/map.ts#L155-L177) converts session events for the UI. |

The common foundation gives us a way to compare agent behavior. The two
interfaces expose different events. For example, Flue sends
`message-delta` with a message ID, kind and position. Pi Kit's Pi adapter
consumes `message_update` with an assistant event. Feeding a Flue stream
straight into that mapper would drop the update.

## Proposed integration

```text
Pi Kit desktop, browser or paired phone
                  |
       Pi Kit host and AG-UI
                  |
   Proposed SIM-ONE engine adapter
                  |
     Authenticated SIM-ONE gateway  <-- CLI and TUI
                  |
       Flue orchestrator on Pi
                  |
    Protocols, memory and workers
```

Test a dedicated SIM-ONE [engine provider](https://github.com/Soverius-AI/pi-kit/blob/v1.0.6/apps/backend/src/agui/engines/engine-registry.ts#L39-L85)
with event-backed presentation history. The registry currently requires
the default Pi engine. Give each SIM-ONE thread an explicit binding, and
surface an unavailable gateway as a connection error. Never silently run
that thread with the default engine. Keep the adapter on the host and
derive the displayed conversation from the SIM-ONE session.

The [engine extension guide](https://github.com/Soverius-AI/pi-kit/blob/v1.0.6/doc/docs/adr/0002-ag-ui-over-copilotkit-runtime.md#thread-engines)
also calls for storage, policy and engine selection changes. If the host
cannot support this without a competing conversation or permission system,
evaluate selected UI components directly against the gateway.

## What a phone can do

| Capability | Direct private connection | Pi Kit Cloud |
| --- | --- | --- |
| Connection | Tailscale Serve over private HTTPS with owner-approved device pairing. | A relay connects enrolled hosts. A self-hosted team deployment uses Keycloak and PostgreSQL. |
| Ownership | A trusted device can control the owner's workspace. Pairing alone provides no per-user isolation. | Team roles, host settings and policy govern access. Personal relay pairing is a separate mode. |
| Custom Agent Client Protocol (ACP) agents | A directly paired client may answer an eligible pending approval. A fresh remote prompt to a local ACP thread is rejected. | An allowed ACP agent can accept prompts in a Cloud-created session bound to the enrollment. A local desktop session does not acquire this permission automatically. |
| Notifications | The private gateway view is outside the mobile notification feed. | Apple and Firebase push require device registration and delivery credentials. |
| Window closed | An installed background service can keep the host running. | The execution host must also remain reachable. A relay cannot wake a sleeping workstation. |

See [remote access](https://github.com/Soverius-AI/pi-kit/blob/v1.0.6/doc/docs/remote-access.md),
[mobile and self-hosted Cloud](https://github.com/Soverius-AI/pi-kit/blob/v1.0.6/infra/remote/README.md#use-pi-kit-on-mobile),
[notifications](https://github.com/Soverius-AI/pi-kit/blob/v1.0.6/infra/remote/README.md#mobile-session-notifications)
and [service lifetime](https://github.com/Soverius-AI/pi-kit/blob/v1.0.6/doc/docs/adr/0036-always-on-service.md).

The [private gateway](https://github.com/Soverius-AI/pi-kit/blob/v1.0.6/libs/shared/service-host/src/remote-gateway-proxy.ts#L34-L42)
marks requests as relayed. The [ACP handler](https://github.com/Soverius-AI/pi-kit/blob/v1.0.6/apps/backend/src/agui/engines/acp/acp-agent.ts#L84-L100)
checks remote submissions and the [Cloud binding](https://github.com/Soverius-AI/pi-kit/blob/v1.0.6/apps/backend/src/cloud-host/cloud-acp-session.ts#L9-L48)
checks the host, directory and agent. Keep those checks intact. A dedicated
engine still needs explicit remote access controls and a real phone test.

## Scope and reuse

- [Pi Kit v1.0.6](https://github.com/Soverius-AI/pi-kit/releases/tag/v1.0.6)
  at `ba4c54d60fdb77a1f83e93ebd81290ee72a49792` includes desktop and headless
  server releases. The [Capacitor project](https://github.com/Soverius-AI/pi-kit/tree/v1.0.6/apps/remote-client)
  includes iOS and Android sources. Store availability and device behavior remain unverified.
- The [MIT license](https://github.com/Soverius-AI/pi-kit/blob/v1.0.6/LICENSE)
  permits commercial use, modification and distribution of covered code.
  Preserve the Soverius.AI GmbH copyright and permission notice in copies
  or substantial portions. Record source revisions and separately licensed
  dependencies and assets. Use SIM-ONE branding, app IDs, signing and update channels.
- This assessment covers source, upstream tests, release metadata and a
  synthetic Flue replay check. It introduces no Pi Kit runtime dependency.
  The [development graph](../../development-graph.json) and
  [release ledger](../getting-started/pre-release-status.md) govern shipped scope.
