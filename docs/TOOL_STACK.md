# SIM-ONE Alpha technology stack

[Project instructions](../AGENTS.md) · [Runtime contract](architecture/flue-architecture.md) · [Pi Kit study](../doc/pi-kit/README.md)

This register describes the integration boundary for the Linux terminal release at `e28be3b`. Exact existing dependency versions live in [package.json](../package.json), [pnpm-lock.yaml](../pnpm-lock.yaml) and [Cargo.lock](../Cargo.lock). [Owner settings](../sim-one.config.example) list configuration names. Credentials stay with the owner.

## Current application

| Technology | Responsibility |
|---|---|
| TypeScript on Node.js | Server, CLI, model selection, connectors and product session logic. Node 22.19.0 is the checked Linux baseline. |
| pnpm 10.10.0 | Shared workspace and frozen dependency installation for the root and `sim-one-cli`. |
| Flue 2.3.1 runtime | Orchestrator, hooks, durable conversation instances, dispatch, workers, delivery and persistence. |
| Flue SDK 2.3.1 | Observe one authorized conversation, read history and settle replies. The gateway uses the pinned SDK at runtime for grant-scoped observation. The release bundle resolves it from production dependencies. |
| Pi Agent Core and Pi AI | Model loop and provider interfaces beneath Flue. Keep current lockfile resolutions distinct from the Pi Kit dependency tree. |
| Hono | Product gateway and explicit Flue route mounts in [src/app.ts](../src/app.ts). |
| SQLite | Product session and generation mapping, Flue durability, protocols, schedules, structured memory and portable Doc Index. Preserve existing store boundaries. |
| Rust, Cargo and wasm-pack | Structured memory WASM and the native Ratatui client. |
| Python 3 and local ONNX embeddings | Portable Doc Index adapter and local vector generation. The orchestrator controls retention. |
| Linux Bubblewrap | Existing isolation for worker commands, Git and checks. |
| Model cards | Owners choose a chat card and an optional backup. Ollama Cloud and RunPod are examples. Connect Brain Astra and Gorombo Connect Qwen are private options. SIM-ONE owns conversation history across card changes. |
| Locally installed Codex | Optional owner-selected interface for the installed client. Client version, available hosted models, tool isolation and end-to-end support require independent verification. The Codex Brain service is a separate card. |
| Research tools | DuckDuckGo, page reader, public GitHub evidence and optional configured providers. Preserve cost controls and source provenance. |
| Telegram | Separate authenticated connector with its own conversation scope. |
| Git and GitHub | Worktrees, reviewed changes, CI, tagged releases and artifact checksums. D1 uses the local GitHub CLI through the trusted Coding Worker with optional official GitHub MCP fallback. |

## SIM-ONE Alpha desktop

[Decision D17](../doc/decisions/d17-client-binding.md) selects [Pi Kit 1.1.0](https://github.com/Soverius-AI/pi-kit/tree/3eca54c859bb0b4de4f381ce4ccb8cc271a1182d) under MIT for the [local desktop adapter](../clients/pi-kit/README.md). SIM-ONE maintains the adapter. Use Pi Kit's own frozen toolchain and license notices.

| Component | Responsibility |
|---|---|
| Electron 44.9.0, Angular and the Pi Kit design system | Run the original Windows desktop workbench, sidebar and composer under the SIM-ONE Alpha name and Gorombo logo. |
| NestJS, CopilotKit and AG-UI | Route explicitly bound threads to the SIM-ONE adapter. Apply disposable history snapshots from the gateway. |
| Node HTTP on loopback | Bind the desktop to one grant. The gateway resolves sessions, serializes turns and checks permissions. |
| Nx, sharp and Playwright | Build the pinned upstream application and its native icons. Drive the real Electron composer and verify cold recovery. |

## Android transport pilot

[D20](../doc/decisions/d20-remote-access.md) authorizes this test slice only.

| Technology | Responsibility |
|---|---|
| Pi Kit Capacitor Android | Mobile presentation and native bridge inside the pinned remote client. |
| Tailscale tsnet | Embed isolated host and mobile networking with the Go toolchain required by tsnet. |
| Android SDK, NDK and Gradle | Build the native library and test APK on an isolated Android emulator. |

## Evaluation boundary

| Candidate | Intended reuse | Decision |
|---|---|---|
| [Pi Kit 1.1.0](https://github.com/Soverius-AI/pi-kit/releases/tag/v1.1.0) | Desktop and remote presentation, background host and pairing experience | D17, D20 |
| Electron distribution | Signed installation and update | Future qualification under D22 |
| Capacitor | Upstream Android and iOS client sources | D20, D22 |
| Private HTTPS pairing or optional relay | Device access with explicit owner authorization | D20 |
| Native push services | Optional generic alerts after device enrollment | D21 |

These candidates describe upstream capabilities for planning. No dependency, host service, transport vendor, hosted deployment or publishing account is added by this plan. Record the owner's selection, version, license and maintenance owner before adoption. See [decision register](../doc/pi-kit/decisions.md).
