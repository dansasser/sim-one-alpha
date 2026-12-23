# A0 · Can Pi Kit display a SIM-ONE session?

**Yes for read-only replay. Three independent V0 trials passed.** On 23 December 2026 UTC the stock Pi Kit Angular renderer displayed the same answer as SIM-ONE, with one copy at both viewport sizes. A second, smaller browser fixture rendered the answer using Pi Kit's Markdown service and DOM sanitizer alone.

**Recommendation for D17** — Reuse the replay client and presentation components. Route a SIM-ONE thread to a dedicated read adapter before any native lookup. Keep the stock shell as a visual reference until the controls and backend requests have explicit owners. No product decision or release authorization is recorded here.

[Assignments](../../plan.md) · [Acceptance criteria](../../acceptance.md) · [Machine-readable results](result.json) · [Decision D17](../../../decisions/d17-client-binding.md)

## Observed results

The three processes overlapped. Each had its own network namespace with loopback only, port, home, SQLite files, session, submission, browser process and clean viewport contexts. Only the built application and toolchains were shared. Times are UTC. Short IDs are suffixes of synthetic session IDs.

| Trial | Port | Session | Before → after replay, Flue submissions | Visible answers per view | Screens |
|---|---|---|---|---|---|
| 1 | 34685 | 5a192790 | 1 → 1 | 1 | [Desktop](trial-1/shell-1440.png) · [Phone width](trial-1/shell-390.png) |
| 2 | 42833 | a58b1573 | 1 → 1 | 1 | [Desktop](trial-2/shell-1440.png) · [Phone width](trial-2/shell-390.png) |
| 3 | 32771 | d593dfed | 1 → 1 | 1 | [Desktop](trial-3/shell-1440.png) · [Phone width](trial-3/shell-390.png) |

All three returned HTTP 200 for health, 401 for an unauthenticated chat request, 200 for one authorized chat submission and 200 for transcript reads. Each had a single normalized event, matching Flue submission, one attempt, one deterministic local provider request and one completed answer. A separate read-only check of both SQLite stores verified matching delivery IDs after shutdown. The local all-MiniLM-L6-v2 ONNX model loaded in all three. Retrieval quality was outside A0.

## How far the proof goes

1. **Actual HTTP.** The built gateway accepted a synthetic TUI-identity request. The repository's local deterministic provider returned `haha`. The test read the actual session, submission and assistant message IDs and text via the transcript route. No installed gateway, owner settings or live model were used.
2. **Controlled Flue stream.** The pinned SDK observer received synthetic fragments tied to those IDs. Positions 1, 1, 2 produced precisely two `ha` fragments in one answer. The second case dropped the stream after 1. History supplied the first fragment and the resumed stream delivered 2 twice. Both settled once with the same message ID. This tests the SDK with controlled transport, independently of the real HTTP transcript.
3. **Actual runner and replay client.** A control without delegation hit the native thread-store guard on its first lookup. The test then used `PiAgentRunner.useBackground` with an owner predicate and read-only adapter. Five routed reads touched none of the guarded native thread, engine, log or session interfaces. No run or stop was requested. `ThreadReplayAgent` sent no prior messages or state, resumed at the expected cursor and restored a cold cache from a new SIM-ONE transcript read. A separate direct client read also passed.
4. **Actual browser.** Playwright opened the unmodified Angular development build and selected the synthetic thread via its shell. Browser API requests were intercepted. The connect response served the runner's [snapshot](trial-1/projection.json) as AG-UI events. A separate minimal page rendered the same text twice into one element using Pi Kit's Markdown implementation. [Minimal desktop](trial-1/component-1440.png) · [Minimal phone width](trial-1/component-390.png). Both paths checked visible DOM content. The full shell also checked answer bounds and observed no page errors.
5. **Ownership boundary.** After replay and browser teardown, the real gateway still returned the original row. Native execution and persistence were guarded at dependency boundaries. The browser recorded no IndexedDB writes or observed storage calls containing the answer. A disposable in-memory display cache is expected. These checks do not cover every storage path in a deployed host.

## Reuse assessment

| Surface | Evidence | Recommendation |
|---|---|---|
| Conversation list, transcript and responsive layout | Rendered at 1440 × 900 and 390 × 844 | Reuse the layout and chat views with a scoped SIM-ONE data source. |
| Replay, cursors and message restoration | Real replay agent with synthetic SSE, warm and cold loads | Reuse. Translate the server's authorized messages and cursors. Keep history on SIM-ONE. |
| Markdown rendering | Two real rendering utilities ran without the full host | Reuse directly after testing content policies for more complex input. Only plain text was tested. |
| Runner routing | Existing ownership predicate intercepted the test session before foreground handling | Adopt the pattern. The existing background slot already has a job. Production needs separate dispatch for SIM-ONE bindings. |
| Stock host and controls | 27 distinct API method/path combinations per view, including one blocked `PUT /api/settings/thread`. Both layouts showed “No model” and “Connecting” under partial fixtures. | Hide or adapt model, status, settings, stop, filesystem and terminal controls. The fixture did not implement ancillary APIs. A settings attempt was not a transcript write. |
| Pi/ACP sessions, native event log, model loop and tool execution | None needed in the delegated read path | Leave these out of the SIM-ONE execution path. Reject unrecognized bindings before fallback. |
| Live sends, authorization across devices, approvals, cancellation, native apps and full host restart | Unverified | Preserve later gates. No percentage of the product can be inferred from a single text fixture. |

The first integration change worth reviewing is an explicit session binding plus authorized read and snapshot operations. Test those through a running host with a fresh cache and a deliberate gateway outage before enabling writes. The full Pi Kit backend, Electron and a physical phone were not run. No Astra, cross-owner migration, protocol, RAG retention or backend-switch claim follows from this experiment.

## Failure record

- Chromium lacked `libasound.so.2`. Ubuntu's runtime library was extracted into the experiment directory. No system installation. Normal Playwright screenshot capture timed out even on a plain page. Playwright's Chromium protocol capture with `fromSurface: false` succeeded. DOM counts and bounds were independently asserted.
- The first setup placed the workspace outside the runtime root. SIM-ONE rejected it. Moving the test project inside the root restored the HTTP baseline.
- A reconnect fixture incorrectly returned empty history without replaying the opening event. It produced zero messages. Flue rehydrates on reconnect, so the corrected fixture supplies the saved partial state and then later positions. Unsubscribing alone also left retry timers alive. Explicit observer close stopped them.
- Bundling the runner as ESM hit a CommonJS named export mismatch. The same upstream files built as CommonJS with Pi Kit's esbuild. No upstream edits.
- An initial trio used a dummy Ollama key from the HTTP fixture pattern. That enabled an unintended cloud embedding request with synthetic input. Logs showed 404 followed by local ONNX loading. Those results are excluded. The first network-isolated trio then failed in the result writer due to an undefined interface-list variable. The three reported trials were started fresh after correcting the recorder, with no cloud key and only loopback available.

## Reproduction and rollback

Graph revision 89, node `pi-probe`, criterion `verify-pi-probe`. Owner authorization covers A0 only. This is bounded agent evidence. No schema-v1 project run, beta approval, implementation gate or graph mutation was created.

Use separate Linux staging directories under a new private `A0_ROOT`. Prepare `sim` from a Git archive of `515d55f257137512008564dd169c9498e3c5ab44`. Prepare `pi-kit` from [Pi Kit 1.1.0](https://github.com/Soverius-AI/pi-kit/tree/3eca54c859bb0b4de4f381ce4ccb8cc271a1182d) and `flue` from [Flue 2.3.1](https://github.com/withastro/flue/tree/129c6796fca8ea9b64fcfc86211b0dff5cfe05df). Copy the five harness files here into `A0_ROOT/probe`. No generated upstream bundles are included. Use isolated homes during setup, on the same filesystem as the trial directories.

- With Node 22.19.0 and pnpm 10.10.0 in `sim`, copy only `sim-one.config.example` to a private `sim-one.config`. Run `pnpm install --frozen-lockfile`, `pnpm fetch-embedding-model`, `pnpm run wasm:build`, `pnpm run typecheck` and `pnpm run build`. The original run used Cargo 1.100.1 and wasm-pack 0.13.1.
- With Node 24.22.3 and pnpm 11.28.11 in `pi-kit`, run `pnpm install --frozen-lockfile`, `pnpm exec nx build renderer --configuration=development` and `pnpm exec playwright install chromium --only-shell`. Set `PLAYWRIGHT_BROWSERS_PATH` to the isolated browser cache. The trials used Chromium 156.0.8078.4. Set `LD_LIBRARY_PATH` if using private system libraries.
- Export absolute Node binary paths as `NODE22` and `NODE24`. Run the following from the Pi Kit checkout. The build bundles pinned, unmodified sources for tests. Test injection into the SDK's internal observer is confined to this harness.

```bash
set -euo pipefail
ln -s "$A0_ROOT/pi-kit/node_modules" "$A0_ROOT/probe/node_modules"
"$NODE24" "$A0_ROOT/probe/build.mjs"
pids=()
for run in 1 2 3; do
  bwrap --ro-bind / / --bind "$A0_ROOT" "$A0_ROOT" --dev /dev --proc /proc \
    --unshare-net -- bash "$A0_ROOT/probe/trial.sh" > "$A0_ROOT/run-$run.log" 2>&1 &
  pids+=("$!")
done
for pid in "${pids[@]}"; do wait "$pid"; done
```

Each trial prints its disposable directory and must end in `V0 PASS`. Compare `http.json`, `replay.json` and `display.json`. Verify distinct IDs and data roots and run `sha256sum -c checksums.txt` in each trial directory. Keep only synthetic evidence. Rollback consists of discarding the isolated experiment directory after preserving results. No service, owner database or application change needs reversal.
