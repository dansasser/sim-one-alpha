# SIM-ONE Alpha | Desktop and mobile research

13 December 2026 | Product and architecture review | 18 decisions

**Start with one conversation across two devices.** A user starts a job at the desktop, checks progress on a phone, answers one request, then returns to the same transcript. Work continues while the phone sleeps. The SIM-ONE host must remain available.

## Evidence and scope

- [OpenBot v0.1.11](https://github.com/nightly-labs/openbot/tree/e9cae2ac7c83936a6e7d22c820e9d7ec0726d880) is the Apache-2.0 baseline. Track adapted files, modifications, LICENSE, NOTICE and dependencies separately.
- [OpenBot v0.89.0](https://github.com/nightly-labs/openbot/blob/v0.89.0/docs/ARCHITECTURE.md) is the later PolyForm Noncommercial comparison. The sections below describe selected decisions and extensions to existing features. They do not date each change. “Source” indicates static inspection of published declarations or logic. “Docs” indicates documented behavior. Neither establishes runtime reliability.
- [SIM-ONE PR #97](https://github.com/dansasser/sim-one-alpha/pull/97) at 601ff3a is the design reference. Check its merge status again before implementation. See [Flue contract](https://github.com/dansasser/sim-one-alpha/blob/601ff3ab5903cb3d97a4c4590ad18add20af098b/docs/architecture/flue-architecture.md), [HTTP API](https://github.com/dansasser/sim-one-alpha/blob/601ff3ab5903cb3d97a4c4590ad18add20af098b/docs/reference/http-api.md), [session routes](https://github.com/dansasser/sim-one-alpha/blob/601ff3ab5903cb3d97a4c4590ad18add20af098b/src/api/routes/chat-sessions.ts) and [TUI lifecycle](https://github.com/dansasser/sim-one-alpha/blob/601ff3ab5903cb3d97a4c4590ad18add20af098b/docs/architecture/tui-cli-session-flow.md).
- The independent projects below are research references. Review dependencies separately. Links to their default branches can change. Pin the exact revision and review terms before incorporating any material.

## First milestone • Shared access

### 1. Host ownership

- [OpenBot · Docs](https://github.com/nightly-labs/openbot/blob/v0.89.0/docs/self-hosting.md) — The host runs the agents. Separate services handle accounts, signaling and relaying.
- [slopus/happy](https://github.com/slopus/happy/blob/main/README.md) — Happy separates encrypted session relay from the running agent. Compare a persistent SIM-ONE gateway with a desktop-bound process.
- **Test** — Close the desktop window during a job. The phone must show continued execution or an accurate unavailable state.

### 2. Pairing and identity

- [OpenBot · Source](https://github.com/nightly-labs/openbot/blob/v0.89.0/packages/contracts/src/mobile-connect.ts) — Redemption checks a host identifier and fingerprint against the expected host.
- [expo/expo](https://github.com/expo/expo/blob/main/packages/expo-secure-store/src/SecureStore.ts) — Expo SecureStore exposes device authentication options. Design a short-lived single-use invitation with explicit host confirmation and device-protected credentials.
- **Test** — Reject reused, expired and wrong-host invitations. A QR screenshot alone must not grant persistent access.

### 3. Session ownership and revocation

- [OpenBot · Source](https://github.com/nightly-labs/openbot/blob/v0.89.0/packages/contracts/src/remote-control-plane.ts) — The contracts distinguish remote sessions from access tickets.
- [juanfont/headscale](https://github.com/juanfont/headscale/blob/main/README.md) — Headscale separates network coordination from clients. Define device, user and workspace rights at the gateway even on a private network.
- **Test** — Revoke one phone mid-stream. Block further reads, writes, reconnects and notifications while the desktop stays connected.

### 4. Network path

- [OpenBot · Docs](https://github.com/nightly-labs/openbot/blob/v0.89.0/docs/self-hosting.md) — Self-hosting includes signaling and TURN for remote connectivity.
- [pion/webrtc](https://github.com/pion/webrtc/blob/main/examples/data-channels/main.go) — Pion demonstrates WebRTC data-channel lifecycle. Compare with HTTPS over a private network first. Measure latency, relay cost, setup and who can read content.
- **Test** — Run the same chat over home Wi-Fi and cellular. Record connection time and recovery when a direct path fails.

### 5. Resume after sleep

- [OpenBot · Source](https://github.com/nightly-labs/openbot/blob/v0.89.0/packages/team-client/src/remote-peer.ts) — The peer tracks reconnect attempts, a grace period and resume state.
- [matrix-org/matrix-js-sdk](https://github.com/matrix-org/matrix-js-sdk/blob/develop/src/sync.ts) — Matrix stores a token for the next sync. Use SIM-ONE’s transcript and nextOffset, with a fresh snapshot when an offset expires.
- **Test** — Sleep through three messages and switch networks. Verify order, no duplicates and no old-session events after switching.

### 6. Mobile compatibility

- [OpenBot · Source](https://github.com/nightly-labs/openbot/blob/v0.89.0/packages/contracts/src/mobile-features.ts) — Feature availability varies by platform and app version.
- [agentclientprotocol/agent-client-protocol](https://github.com/agentclientprotocol/agent-client-protocol/blob/main/README.md) — Compare Agent Client Protocol capability negotiation. Let each gateway advertise supported operations. Enforce rights server-side.
- **Test** — An older phone can still read chat when the gateway adds an unsupported action.

### 7. Background delivery

- [OpenBot · Docs](https://github.com/nightly-labs/openbot/blob/v0.89.0/docs/architecture/channels-and-messaging.md) — Mobile background updates use platform push channels and prioritize significant state changes.
- [binwiederhier/ntfy](https://github.com/binwiederhier/ntfy/blob/main/README.md) — ntfy illustrates lightweight push delivery. Start with a generic alert and retrieve current data through the authenticated gateway.
- **Test** — Drop, delay and duplicate alerts. On wake, the app converges without exposing message text on a locked screen.

## Second milestone • Governed work and files

### 8. Approval from two devices

- [OpenBot · Docs](https://github.com/nightly-labs/openbot/blob/v0.89.0/docs/architecture/channels-and-messaging.md) — Mobile activity can change when another client answers a request.
- [temporalio/samples-typescript](https://github.com/temporalio/samples-typescript/blob/main/README.md) — Temporal samples show external signals and cancellation. Bind decisions to a specific SIM-ONE action revision and make retries idempotent.
- **Test** — Approve on desktop and deny from a stale phone. Only one transition may commit. Show the recorded result on both devices.

### 9. Durable history

- [OpenBot · Docs](https://github.com/nightly-labs/openbot/blob/v0.89.0/README.md#local-data-and-network-boundaries) — SQLite holds an event history and derived views.
- [matrix-org/matrix-js-sdk](https://github.com/matrix-org/matrix-js-sdk/blob/develop/src/sync.ts) — Compare Matrix incremental sync with SIM-ONE’s durable transcript. Keep phone storage disposable. Separate worker activity from the orchestrator reply.
- **Test** — Rebuild a client cache after a crash. Worker payloads stay private and the final response appears once.

### 10. Shared task ownership

- [OpenBot · Docs](https://github.com/nightly-labs/openbot/blob/v0.89.0/README.md#what-works) — Shared channels have one task owner and explicit delegation and reassignment.
- [temporalio/samples-typescript](https://github.com/temporalio/samples-typescript/blob/main/README.md) — Compare cancellation in Temporal. Retain the SIM-ONE orchestrator as the sole authority for worker delegation.
- **Test** — Reassign during an active task. A late result from the former owner cannot finalize the replacement task.

### 11. File transfer

- [OpenBot · Docs](https://github.com/nightly-labs/openbot/blob/v0.89.0/README.md#chat-attachments) — File support depends on host capabilities. Transfers carry ownership and integrity metadata.
- [tus/tus-js-client](https://github.com/tus/tus-js-client/blob/main/lib/upload.ts) — The tus client resumes prior uploads and supports bounded retries. Bind uploads to the session and verify integrity before release.
- **Test** — Interrupt an upload, resume it, and check that a second workspace cannot read the file.

### 12. Desktop and web parity

- [OpenBot · Docs](https://github.com/nightly-labs/openbot/blob/v0.89.0/docs/web-client.md) — The web app shares chat affordances and hides native-only operations.
- [electron/electron](https://github.com/electron/electron/blob/main/docs/tutorial/context-isolation.md) — Electron documents isolated contexts and narrowly scoped bridge methods. Share validation and client types while keeping native actions explicit.
- **Test** — Verify ordinary chat works without Electron. A browser page must never receive desktop privileges.

## Later decisions • Platform expansion

### 13. Provider portability

- [OpenBot · Docs](https://github.com/nightly-labs/openbot/blob/v0.89.0/README.md#what-works) — The platform supports ACP agents alongside direct provider integrations and local model discovery.
- [agentclientprotocol/agent-client-protocol](https://github.com/agentclientprotocol/agent-client-protocol/blob/main/README.md) — Study ACP’s client and agent boundary. Surface Flue provider capabilities through SIM-ONE and keep credentials on the host.
- **Test** — Switch a provider with an unsupported tool. Show the limitation before dispatch.

### 14. Screen context

- [OpenBot · Docs](https://github.com/nightly-labs/openbot/blob/v0.89.0/README.md#what-works) — Users can select and annotate part of the screen before sending it.
- [electron/electron](https://github.com/electron/electron/blob/main/docs/tutorial/context-isolation.md) — Keep capture behind a desktop permission and explicit preview. Require separate authorization for interaction.
- **Test** — Verify redacted areas and unselected pixels never leave the host.

### 15. Server operations

- [OpenBot · Docs](https://github.com/nightly-labs/openbot/blob/v0.89.0/docs/architecture/signal-restart.md) — Signaling restarts account for reconnect bursts and session recovery.
- [tailscale/tailscale](https://github.com/tailscale/tailscale/blob/main/README.md) — Compare private network connectivity with a managed relay. Track time to reconnect, authentication errors and recovery load.
- **Test** — Restart the gateway with several clients online. Stagger reconnects and verify no task submissions replay.

### 16. Hosting choices

- [OpenBot · Docs](https://github.com/nightly-labs/openbot/blob/v0.89.0/docs/architecture/servers.md) — Local and hosted servers have separate lifecycle and connection concerns.
- [juanfont/headscale](https://github.com/juanfont/headscale/blob/main/README.md) — Compare self-operated coordination with managed access. Keep deployment choice separate from session semantics.
- **Test** — Run the same acceptance suite against a workstation and a headless host.

### 17. External messaging

- [OpenBot · Source](https://github.com/nightly-labs/openbot/blob/v0.89.0/packages/contracts/src/remote-control-plane.ts) — Ingress tickets distinguish routes for messaging services and webhooks.
- [slopus/happy](https://github.com/slopus/happy/blob/main/README.md) — Compare Happy’s relay role with SIM-ONE’s existing connector identity model. Bind external senders to explicit scopes.
- **Test** — A connector cannot claim a desktop identity or read another connector’s private history.

### 18. Release independence

- [OpenBot · Manifest](https://github.com/nightly-labs/openbot/blob/v0.89.0/apps/mobile/package.json) — The Expo mobile application carries its own version and platform build commands.
- [expo/expo](https://github.com/expo/expo/blob/main/packages/expo-secure-store/src/SecureStore.ts) — Maintain a supported phone, desktop and gateway version matrix. Test credential persistence through upgrades.
- **Test** — Upgrade only the phone and verify a supported older gateway still pairs and resumes.

## Recommended first experiment

1. Use a test user and a private network. Start with a read-only desktop and phone, one gateway, one existing conversation. The scoped session schema at the reviewed PR #97 commit requires tui. Define authenticated cross-client access through a server-owned user and workspace mapping. Never ship a gateway-wide API secret in the mobile app.
2. Load the transcript, attach from its offset and recover after a network switch. Give each outgoing message a stable request ID before enabling writes. Reproduce one failed send and retry it.
3. Add device revocation and verify it while connected and after reconnect. Then enable one approval type with an audit record. Compare WebRTC only if private access fails usability goals.
4. Measure time to first usable transcript, lost or duplicated replies, repeated actions and behavior when the host is offline. Require zero cross-workspace reads and zero duplicate side effects.

## Evidence of independent work

Use a design record per decision. Record the date, reviewer, sources and revisions, files actually read, licensing, observed behavior, SIM-ONE requirement, alternatives, chosen rationale, original tests and implementing commit. Record reuse separately from research. Keep this source list with the design history.

Public source availability does not confer commercial reuse rights. Multiple references do not cure copying. For commercial work use independent requirements, avoid importing later OpenBot code, tests, prompts, assets or distinctive wording, and review terms before running, adapting or redistributing restricted material. This review involved direct source exposure. For a clean-room approach, use an unexposed implementation team with a reviewed functional brief.

### Standards for follow-up

- [OAuth device authorization, RFC 8628](https://www.rfc-editor.org/rfc/rfc8628) for cross-device authorization. Evaluate host binding separately.
- [WebRTC data channels, RFC 8831](https://www.rfc-editor.org/rfc/rfc8831) and [TURN, RFC 8656](https://www.rfc-editor.org/rfc/rfc8656) for connectivity tradeoffs.
- [HTTP event streams](https://html.spec.whatwg.org/multipage/server-sent-events.html) for gateway streaming and reconnection.
- [Resumable uploads](https://tus.io/protocols/resumable-upload) for interrupted transfers.
