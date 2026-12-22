# D13 Gorombo Connect Model Card

## Status

Resolved

## Context

The goal-completion coding agent from `dansasser/flue-coding-agent` runs on
`qwen4-35b-a3b-512k` served through the Gorombo Connect OpenAI-compatible
endpoint, registered by a module-top-level `setProvider(...)` call in the
agent module. SIM-ONE Alpha requires model selection through project model
cards: agents use model specifiers from cards and never register providers or
hardcode credentials (`docs/architecture/flue-architecture.md`, repository
`AGENTS.md`). SIM-ONE Alpha currently has no `gorombo-connect` provider route
(existing providers: codex-brain, ollama-cloud, ollama-local, onnx-local,
runpod). The owner likes the model the coding agent uses and directed that
the integration add the model card for the Gorombo Connect route rather than
carry the hardcoded registration into the worker.

## Decision

The goal-graph coding core selects its model through a new `gorombo-connect`
model card, declared like every other card:

- A `gorombo-connect` provider module under `src/core/models/providers/`
  following the existing provider pattern.
- A model card with `providerId: gorombo-connect`, model id
  `qwen4-35b-a3b-512k`, roles including `coding`, capabilities including
  `tools` and `long-context`, a 512k context window, 16,384 max output
  tokens, and env declarations for the API key variable
  (`GOROMBO_CONNECT_API_KEY`) and base URL (default
  `https://connect.gorombo.com/qwen/v1`).
- Selection, backup, and candidate ordering follow the existing model
  registry behavior. No secrets in cards.

The `flue-coding-agent` module-top-level provider registration does not come
into SIM-ONE Alpha. The worker uses the card specifier like every other
agent.

## Evidence

- `user-direction:2026-12-11-goal-graph-coding-core` (owner direction: use
  the new agent's model via a Gorombo Connect model card).
- `flue-coding-agent` `src/agents/coding-agent.ts` (provider block and model
  declaration), `src/shared/config.ts` (base URL default), `.env.example`
  (`GOROMBO_CONNECT_API_KEY`).
- `src/core/models/types.ts`, `src/core/models/catalog.ts`,
  `src/core/models/providers/` (card contract and existing provider pattern).
- `docs/architecture/goal-graph-coding-core.md` (Model Routing section).

## Consequences

- One new provider module and card; no change to orchestrator model behavior.
- The coding core can run on a different model than the orchestrator through
  card selection, with budgets and context limits declared per card.
- Gorombo Connect endpoint availability becomes a declared runtime
  configuration concern for coding tasks, covered by the canonical runtime
  configuration contract (D5).
