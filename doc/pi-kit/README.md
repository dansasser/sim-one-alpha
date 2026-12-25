# Pi Kit integration | Phase Zero

**Planning baseline · 22 December 2026 · proposal for owner review**

A user starts a coding task in the terminal, reviews its progress on a desktop, closes the window, then continues from a paired phone. The same SIM-ONE session must still know which sources the researcher verified, which checks ran and which action awaits approval. The acceptance test ends by reopening that session in the TUI.

[Technology register](../../docs/TOOL_STACK.md) → [Evidence and routing](evidence.md) → [Development graph](../../development-graph.md) → [Assignments](plan.md) → [Verification matrix](acceptance.md)

| For this question | Read |
|---|---|
| What can the owner do and what stays out of scope? | [Product requirements](product.md) |
| What is already present in the release and upstream projects? | [Source audit and PR reconciliation](evidence.md) |
| Who owns identities, state, requests, events and model changes? | [Session and gateway specification](session.md) |
| What needs to change in Pi Kit? | [Runner and presentation specification](client.md) |
| What may an authorized phone or desktop do? | [Access, approval and deployment specification](access.md) |
| Which choices are still open? | [Owner decision records](decisions.md) |
| What is the smallest experiment and when do we stop? | [Graph assignments](plan.md) and [tests](acceptance.md) |

## Recommended integration

Use Pi Kit's existing presentation and route SIM-ONE requests to a dedicated handler following its background runner pattern. Keep the stable product session on the SIM-ONE host. Keep execution, event recovery and worker conversations in Flue. The only translation needed for the first experiment is from permitted SIM-ONE conversation data to the presentation events Pi Kit understands.

```text
TUI ───────────────────────────────────────────────┐
Desktop or paired phone → Pi Kit UI → host runner ─┤
                                                   ▼
                   SIM-ONE gateway → owner, project, product session
                          │                │
                  normalized event    generation and receipt
                          ▼                ▼
                     Flue orchestrator and child conversations
                          │
             protocols · model cards · memory · knowledge · approvals
```

The diagram describes the proposed flow. No integrated client has been run. The terminal release remains the fallback. GitHub #98 and #99 stay separate historical inputs. No feature gate is satisfied by this plan.

## First review

Read the [probe](plan.md#first-experiment) and [D17](../decisions/d17-client-binding.md). A maintainer should be able to discard the entire Pi Kit display cache and reconstruct the allowed conversation from SIM-ONE. If the experiment needs a second agent loop, a second approval authority or an independent transcript, stop and compare component reuse before adding more features.

The graph and specifications govern future work. No runtime was started, no approval was recorded, and no authorization to change application code, introduce dependencies, open network access or distribute clients follows from this document.
