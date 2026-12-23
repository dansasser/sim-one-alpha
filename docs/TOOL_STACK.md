# SIM-ONE Alpha technology stack

[Project instructions](../AGENTS.md) · [Runtime contract](architecture/flue-architecture.md) · [Pi Kit study](../doc/pi-kit/README.md)

This register describes the integration boundary for the Linux terminal release at `e28be3b`. Exact existing dependency versions live in [package.json](../package.json), [pnpm-lock.yaml](../pnpm-lock.yaml) and [Cargo.lock](../Cargo.lock). [Owner settings](../sim-one.config.example) list configuration names. Credentials stay with the owner.

## Current application

| Technology | Responsibility |
|---|---|
| TypeScript on Node.js | Server, CLI, model selection, connectors and product session logic. Node 22.19.0 is the checked Linux baseline. |
| pnpm 10.10.0 | Shared workspace and frozen dependency installation for the root and `sim-one-cli`. |
| Flue 2.3.1 runtime | Orchestrator, hooks, durable conversation instances, dispatch, workers, delivery and persistence. |
| Flue SDK 2.3.1 | Observe one authorized conversation, read history and settle replies. Listed as a development dependency. Verify bundling before a runtime import. |
| Pi Agent Core and Pi AI | Model loop and provider interfaces beneath Flue. Keep current lockfile resolutions distinct from the Pi Kit dependency tree. |
| Hono | Product gateway and explicit Flue route mounts in [src/app.ts](../src/app.ts). |
| SQLite | Product session and generation mapping, Flue durability, protocols, schedules, structured memory and portable Doc Index. Preserve existing store boundaries. |
| Rust, Cargo and wasm-pack | Structured memory WASM and the native Ratatui client. |
| Python 3 and local ONNX embeddings | Portable Doc Index adapter and local vector generation. The orchestrator controls retention. |
| Linux Bubblewrap | Existing isolation for worker commands, Git and checks. |
| Model cards | Connect Brain Astra via the configured Brain endpoint, Gorombo Connect and alternate cards. Product history survives a card change. |
| Research tools | DuckDuckGo, page reader, public GitHub evidence and optional configured providers. Preserve cost controls and source provenance. |
| Telegram | Separate authenticated connector with its own conversation scope. |
| Git and GitHub | Worktrees, reviewed changes, CI, tagged releases and artifact checksums. |

## Evaluation boundary

| Candidate | Intended reuse | Decision |
|---|---|---|
| [Pi Kit 1.1.0](https://github.com/Soverius-AI/pi-kit/releases/tag/v1.1.0) | Desktop and remote presentation, background host and pairing experience | D17, D20 |
| Angular and Electron | Existing Pi Kit application and desktop shell | D17 |
| NestJS | Existing Pi Kit host extension point | D17 |
| CopilotKit and AG-UI | Existing client actions, streamed updates, reconnect and activity display | D17 |
| Capacitor | Upstream Android and iOS client sources | D20, D22 |
| Private HTTPS pairing or optional relay | Device access with explicit owner authorization | D20 |
| Native push services | Optional generic alerts after device enrollment | D21 |

These candidates describe upstream capabilities for planning. No dependency, host service, transport vendor, hosted deployment or publishing account is added by this plan. Record the owner's selection, version, license and maintenance owner before adoption. See [decision register](../doc/pi-kit/decisions.md).
