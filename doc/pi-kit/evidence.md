# Evidence and routing

[Phase Zero](README.md) · [Ownership contract](session.md) · [Client contract](client.md)

## What the proposals contribute

| Input | Carry forward | Correction for this plan |
|---|---|---|
| [#98 roadmap](https://github.com/dansasser/sim-one-alpha/blob/b04f71299965af3ababc777ca0c69a5d7796392e/docs/desktop-mobile/agent-roadmap.md) and [research](https://github.com/dansasser/sim-one-alpha/blob/b04f71299965af3ababc777ca0c69a5d7796392e/docs/desktop-mobile/research.md) | A0–A6 browser path, B1–B5 device and desktop work, V1–V9 adversarial scenarios | Use the merged release as baseline. Bind owner identity and stable submission before enabling remote writes. No dependency on the standalone HTML task viewer. |
| [#99 assignment](https://github.com/dansasser/sim-one-alpha/blob/58125555400fca556f402d5d2ef845f1e9857436/docs/pi-kit/agent-plan.md) and [replay example](https://github.com/dansasser/sim-one-alpha/blob/58125555400fca556f402d5d2ef845f1e9857436/docs/pi-kit/replay-check.md) | Test the dedicated engine and component-only alternatives. Keep execution with SIM-ONE. | Refresh from Flue 2.0.1 and Pi Kit 1.0.6. Compare the upstream background runner first. Separate rendering, counted dispatch and physical device proof. |

Review findings incorporated here include immutable source pins, a collision-safe worktree procedure, private owner settings even on reruns, explicit HTTP smoke, counted invocation and a named remote mode with denial controls. Any future standalone viewer needs an assignment-specific copy result even if the user switches assignments during a pending clipboard operation. No changes to either PR.

## Inspected versions and boundaries

**SIM-ONE Alpha v0.1.0-alpha.1** · [released revision](https://github.com/dansasser/sim-one-alpha/blob/e28be3b665efc8c3153eee53fddcdcc61ef3b376/package.json)

| Evidence | What it means |
|---|---|
| [Session routes](../../src/api/routes/chat-sessions.ts) and [routing](../../src/engine/session/session-routing.ts) | Owned reads require TUI identity. Equality includes origin. Web sends can create a missing explicit ID. New shared access needs strict resume and server-derived authority. |
| [Event normalizer](../../src/api/connectors/web-api.ts), [chat envelope](../../src/api/routes/chat-prompt.ts), [dispatch](../../src/api/routes/chat-events.ts) | Each normalization creates an event ID and time. The gateway records a receipt but waits for the reply. A retry needs to reuse the original envelope. |
| [Product store](../../src/engine/session/session-database.ts), [transcript](../../src/engine/session/session-transcript.ts), [Flue contract](../../docs/architecture/flue-architecture.md) | Preserve ordered generations, delivery correlation and older-page cursors. |
| [Orchestrator](../../src/agents/orchestrator.ts) and [protocol tool](../../src/engine/tools/protocol-tool.ts) | Trusted event controls protocols and scoped retrieval. Four public writers already expose progress and verification. |
| [Doc Index](../../src/engine/rag/portable-index.ts) and [research rules](../../docs/architecture/research-knowledge.md) | The current collection includes connector, actor, conversation and project. Session sharing alone cannot guarantee recall. |
| [Approval routes](../../src/api/routes/approval-routes.ts) and [TUI gateway lifetime](../../tui/ratatui/src/gateway.rs) | A device needs its own authority. A TUI-owned gateway can exit with its client. |

**Flue v2.3.1** · [Pi loop](https://github.com/withastro/flue/blob/129c6796fca8ea9b64fcfc86211b0dff5cfe05df/packages/runtime/src/session.ts#L2276-L2306) · [public client](https://github.com/withastro/flue/blob/129c6796fca8ea9b64fcfc86211b0dff5cfe05df/packages/sdk/src/client.ts#L35-L108) · [send semantics](https://github.com/withastro/flue/blob/129c6796fca8ea9b64fcfc86211b0dff5cfe05df/packages/sdk/src/public/send.ts#L49-L84) · [observation](https://github.com/withastro/flue/blob/129c6796fca8ea9b64fcfc86211b0dff5cfe05df/packages/sdk/src/public/observe.ts#L36-L69) · [joined replies](https://github.com/withastro/flue/blob/129c6796fca8ea9b64fcfc86211b0dff5cfe05df/packages/sdk/src/public/reply.ts#L35-L74)

The Pi loop is internal. The public SDK addresses one instance. It supports observation, history, settlement and conversation cancellation. Product enumeration and generation rotation remain application responsibilities. Check the [SDK guide](https://flueframework.com/docs/sdk/overview/) and [Agent Hooks](https://flueframework.com/docs/guide/agent-hooks/) against the pinned version at implementation time.

**Pi Kit v1.1.0** · [license](https://github.com/Soverius-AI/pi-kit/blob/3eca54c859bb0b4de4f381ce4ccb8cc271a1182d/LICENSE) · [engine contract](https://github.com/Soverius-AI/pi-kit/blob/3eca54c859bb0b4de4f381ce4ccb8cc271a1182d/apps/backend/src/agui/engines/engine-registry.ts) · [runner delegation](https://github.com/Soverius-AI/pi-kit/blob/3eca54c859bb0b4de4f381ce4ccb8cc271a1182d/apps/backend/src/agui/pi-agent-runner.ts#L236-L246) · [background example](https://github.com/Soverius-AI/pi-kit/blob/3eca54c859bb0b4de4f381ce4ccb8cc271a1182d/apps/backend/src/bg-agents/bg-agent-runner.ts#L61-L94)

The registry requires Pi. [Storage](https://github.com/Soverius-AI/pi-kit/blob/3eca54c859bb0b4de4f381ce4ccb8cc271a1182d/apps/backend/src/db/threads.repository.ts#L130-L142) reconstructs Pi when the ACP ID is absent. [Startup](https://github.com/Soverius-AI/pi-kit/blob/3eca54c859bb0b4de4f381ce4ccb8cc271a1182d/apps/backend/src/agui/pi-agent-runner.ts#L158-L182) aborts stale local runs. [Storage errors](https://github.com/Soverius-AI/pi-kit/blob/3eca54c859bb0b4de4f381ce4ccb8cc271a1182d/apps/backend/src/agui/pi-agent-runner.ts#L409-L439) can stop an engine. A provider alone therefore cannot establish ownership. [Thread replay](https://github.com/Soverius-AI/pi-kit/blob/3eca54c859bb0b4de4f381ce4ccb8cc271a1182d/libs/chat/data/src/lib/thread-replay-agent.ts#L33-L66) and [hydration](https://github.com/Soverius-AI/pi-kit/blob/3eca54c859bb0b4de4f381ce4ccb8cc271a1182d/apps/backend/src/agui/thread-hydration.ts) are useful even with separate routing.

[Private access](https://github.com/Soverius-AI/pi-kit/blob/3eca54c859bb0b4de4f381ce4ccb8cc271a1182d/doc/docs/remote-access.md) and [Cloud](https://github.com/Soverius-AI/pi-kit/blob/3eca54c859bb0b4de4f381ce4ccb8cc271a1182d/infra/remote/README.md) have different trust and alert paths. [ACP](https://github.com/Soverius-AI/pi-kit/blob/3eca54c859bb0b4de4f381ce4ccb8cc271a1182d/apps/backend/src/agui/engines/acp/acp-agent.ts#L80-L102) restricts fresh relayed prompts. Preserve that rule. [Service lifetime](https://github.com/Soverius-AI/pi-kit/blob/3eca54c859bb0b4de4f381ce4ccb8cc271a1182d/doc/docs/adr/0036-always-on-service.md) covers the Pi Kit host, with the SIM-ONE gateway lifetime still to prove.

## Evidence quality

On 22 December the three terminal-release Astra sessions recorded 56 turns including 37 tool-only turns. Both research runs retained and recalled evidence. This establishes a terminal regression baseline only. The original owner-local evidence archive is excluded from this repository. Reproduce with fresh fixtures. No Pi Kit reuse percentage, hardware behavior, service uptime, mobile store availability or performance comparison has been measured.

For each later decision record the reviewer, date, exact versions, files inspected, requirement, counterevidence, reuse and license obligations, selected behavior, implementing revision and test artifact. Review covers source and published contracts. Runtime and physical-device findings require new evidence.
