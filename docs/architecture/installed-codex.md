# GPT-6.3 Astra through installed Codex

The optional `installed-codex-astra` card uses the owner's Codex CLI. The CLI runs on the gateway host and sends the selected conversation context to OpenAI for hosted inference. This route requires internet access and the owner's model entitlement. It provides no on-device Astra model or offline inference.

## Owner setup

1. In the Linux or WSL environment that runs the gateway, make a trusted `codex` executable available on the gateway user's PATH. Check `codex --version`. OpenAI documents the experimental [isolated dynamic tools interface](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/app-server/README.md#isolated-dynamic-tools-experimental) in Codex CLI 0.179.0. Older clients may silently ignore the option. SIM-ONE checks the actual response.
2. Under that same user, use Codex's [own login and status commands](https://learn.chatgpt.com/docs/auth). Check that the account can use GPT-6.3 Astra. A ChatGPT account uses its eligible plan. A Codex API-key login uses metered API access. The Windows desktop and a WSL gateway can have separate executables and sign-ins.
3. Between completed turns, run `~/.gorombo/sim-one models select installed-codex-astra`. This sets `models.primary` in `gorombo.config.json`. Add `--clear-backup` to remove any existing backup. This route needs no provider key or URL in `sim-one.config`, no private Gorombo Connect access, and no Codex Brain service. The separate `codex-brain` card continues to address a configured GPT-5.5 service.

A missing CLI, sign-in, model, requested effort or isolation capability causes a setup or execution error. Resolve the reported condition or explicitly choose another supported card. A model listing can be cached. Only a successful authorized request establishes that the account can actually use the model.

Review [OpenAI's app-server authentication guidance](https://learn.chatgpt.com/docs/app-server#auth-endpoints) for the deployment. It excludes commercial or hosted services from app-server authentication. This integration launches the locally installed client under its owner. SIM-ONE never starts a login, copies tokens, reads Codex credential files or shares them with a connected client.

## Execution and tool ownership

The Flue provider registers without starting a process. Each Pi model request opens a fresh `codex app-server --listen stdio://` child with a limited OS environment. [Codex's JSON-RPC protocol](https://learn.chatgpt.com/docs/app-server) provides account status and a paginated model catalog. The provider requests `openai` and `gpt-6.3-astra`, disables provider model fallback and rejects reported reroutes.

The child receives a fixed startup prompt and the current Flue tool declarations. SIM-ONE requires explicit confirmation of an ephemeral thread, isolated tools and the chosen provider and model before sending instructions, history or current input. It requests read-only access, no environments and no capability roots. Codex retains its managed policy and hooks. Any request to perform a built-in action or approve extra privileges fails the request.

SIM-ONE projects its authorized text transcript, active system prompt and completed tool results into the fresh thread. It omits private reasoning and internal tool details. It never resumes a Codex thread. The durable Flue session, project, memory, compaction, approvals and worker identities remain in SIM-ONE.

When Codex proposes a declared function, the provider interrupts the isolated turn. It requires the matching interruption acknowledgment and terminal status before returning Pi tool calls. This lets Flue validate arguments, enforce approvals and execute the tools. The next request carries matched results as named function outputs. No Codex callback executes a tool, and no provider retry replays an action.

## Limits and verification

- This experimental card supports text and standalone function tools. Unsupported names, invalid schemas, unmatched results and missing final output fail closed.
- The adapter waits for a settled turn before releasing final text or tool proposals. It closes the child on error, cancellation or timeout. Each request has a maximum lifetime of three minutes.
- The card uses a 128,000-token planning budget and reserves 16,384 tokens for output. These are SIM-ONE budget values. Codex controls generation and reports usage when available.
- [Focused tests](../../src/tests/installed-codex.test.ts) use simulated replies and a synthetic child process. Live authentication, Astra availability, interruption behavior under a real model, and cross-client continuation require independent verification with a consenting owner.
