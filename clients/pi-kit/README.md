# SIM-ONE Alpha desktop for Windows

Use the original Pi Kit Electron window, sidebar, composer and transcript with a local SIM-ONE gateway. [D17](../../doc/decisions/d17-client-binding.md) describes the binding. This worktree supplies a **development build**. Installation, remote phone access and distribution have separate decisions.

The [Android pilot](mobile/README.md) runs separately from this launcher. Its read-only trial checks enrollment and session identity. Its paired workbench trial lets an owner share one existing chat for five minutes. Pairing alone grants no chat access.

## Build the Windows application

Build the gateway from this branch using its Linux toolchain in WSL. Keep its dependencies separate from the Windows host. From the SIM-ONE root in PowerShell use Git, Node 24 or later and pnpm 11.28.11. The target must be a new development directory.

```powershell
$pi = Join-Path $env:TEMP ('simone-pi-' + [guid]::NewGuid())
.\clients\pi-kit\build.ps1 -Directory $pi
```

The script checks out [Pi Kit 1.1.0](https://github.com/Soverius-AI/pi-kit/tree/3eca54c859bb0b4de4f381ce4ccb8cc271a1182d), verifies the patch against that commit, stages the adapter and uses the upstream frozen lockfile and production Nx targets. Retain the [MIT notice](PI-KIT-LICENSE.txt) with copies. The blue G comes from [Gorombo's favicon](https://gorombo.com/favicon.svg). The build checks the source digest and packages it at the sizes used by the window, tray and workbench. The product name is SIM-ONE Alpha. The application includes the upstream license in THIRD-PARTY-NOTICES.txt.

## Follow a live turn

The composer shows the gateway's **Configured model** for all chats. Each completed reply shows **Answered by** when the gateway recorded which card produced it. A fallback can answer instead of the configured card. Switching cards preserves the labels on earlier replies. Draft text and replies without a recorded model have no attribution.

Select **Working** in the transcript to expand the activity panel. Select it again to collapse it. The timer keeps running, and the collapsed row shows the latest public step. After the turn, select **Activity** to review the steps. Pi Kit’s **Show thinking expanded** preference controls the initial state.

The desktop follows the gateway’s grant-scoped Flue observation cursor. It shows public tool stages, coding and research checkpoints, verification and streaming answer text. A **Thinking summary** can appear when the provider explicitly publishes a public summary. The app never displays raw reasoning, tool arguments, or worker transcripts. A short answer can arrive in one update.

After a connection interruption, reopen the same conversation to recover its result. The observer never resubmits a prompt. To check which GitHub account the gateway is using, ask “Which GitHub account is signed in?” A successful login check does not establish permission to push.

## Open a session you own

Start the matching gateway on loopback with your [chosen model](../../README.md#select-models). Supply its owner secret as `API_SECRET` only to the trusted local launcher. The Windows host must be able to reach that port. Use a dedicated local folder for the desktop. Replace the example port and ID with your gateway and session. Review the session, project, original knowledge collection and requested permissions before typing `share`.

```powershell
$folder = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ('simone-project-' + [guid]::NewGuid()))
node clients/pi-kit/open.mjs http://127.0.0.1:4545 SESSION_ID $pi $folder.FullName --send --create --stop
```

Omit all flags for read-only access. Add `--send` for chat, `--create` for separate child sessions and `--stop` for the current desktop turn. Select the folder you recognize, choose **Trust once**, select the shared thread, and send a message. The plus button creates another SIM-ONE session if permitted. Access expires after eight hours or on revocation. Quit the app to release the grant. If the launcher cannot revoke it, use the [owner controls](../../doc/pi-kit/shared-sessions.md). A grant covers the original session and any sessions created through that grant. Other TUI sessions remain private.

## Rename a desktop session

In the sidebar, open the **…** menu for the session, choose **Rename**, enter a name and press **Enter**. The sidebar and active chat header display the saved name. SIM-ONE keeps the title when you quit and reopen the chat. Names must contain 1–80 characters after trimming. Renaming does not change which sessions a grant can open.

The personal desktop launcher requests the rename permission. Other clients need an explicit rename grant. Read-only access cannot change titles.

Run `bash clients/pi-kit/preview/launch.sh --check-rename` to verify the sidebar and header after renaming and after restarting the app and gateway. This opens and closes two temporary test windows and sends no chat messages.

## Check a public model configuration without opening a window

After the [Linux source build](../../README.md#build-from-source), use
`sim-one models list` and `sim-one models select KEY` to choose a card if
none is configured. Supply your own provider settings. For example,
`minimax-m3-cloud` uses `OLLAMA_API_KEY`.
You can select `kimi-k2-6-runpod` with `RUNPOD_API_KEY` by setting
`SIM_ONE_DESKTOP_MODEL`. An override selects that card alone. Otherwise the
desktop keeps the staged primary and any configured backup.

For [installed Codex](../../docs/architecture/installed-codex.md), choose
`installed-codex-astra` under the Linux user who runs the gateway. For
this card the gateway preserves the user's `CODEX_HOME` path, defaulting
to `~/.codex`, while the preview keeps separate chat data. No login file
is copied to the preview or sent to Windows.

Each preview launch reads the staged selection again. A card-only edit
to the running preview is temporary. To retain it, update the staged
selection before relaunching. Relaunch when adding an installed Codex or
private Connect route that was absent from both launch cards. Those
settings are scoped to the cards chosen at startup.

```bash
export SIM_ONE_DESKTOP_HOME="$(mktemp -d)"
ln -s "$PWD/.gorombo" "$SIM_ONE_DESKTOP_HOME/build"
export SIM_ONE_OWNER_CONFIG="$PWD/sim-one.config"
bash clients/pi-kit/preview/launch.sh --check-gateway
```

This starts an isolated Linux gateway and checks a fresh chat and its grant.
It verifies that the gateway reports the exact requested primary card key and a
display name, revokes the grant and removes the test profile. It sends no
prompt, so it cannot validate the provider's response or account access.
No Windows application is needed. To open the interactive Windows preview
with your own card, follow the setup below and launch without flags.

## Verify with live Astra

Gorombo Connect is private. The Astra checks and the `--astra` shortcut
below require separate private access. Public users can skip them.

From the built Linux tree, set `PI_KIT` to the WSL path of the Windows checkout, `WINDOWS_NODE` to the Windows node.exe path, `SIM_ONE_SOURCE` to the Windows worktree under /mnt, `SIM_ONE_OWNER_CONFIG` to the private owner config path and `TRIAL_OUTPUT` to a fresh Windows directory under /mnt. Run once per fresh private HOME on the same Linux filesystem as the built server. WSL interop must be available.

```sh
TRIAL_MEMORY=1 node scripts/test-desktop.mjs
```

This uses live provider calls. Each run starts a new gateway, database and grant, opens Electron, submits through the stock composer and checks the exact reply. A fresh app profile and restarted gateway must restore the first message. The second send must recall the label without repeating it in the prompt. The test creates a separate empty session, switches back, checks both replies against gateway history, checks exactly two Flue admissions and verifies empty native thread, run and event tables. Screenshots and launch records go under `TRIAL_OUTPUT`. The runner revokes access on exit. With `--preview` it instead opens a fresh interactive session with a dedicated workspace, separate from the installed TUI.

## Reopen the local development chat

The [local launcher](preview/launch.sh) starts the Flue gateway in WSL and opens the native Windows desktop. Its conversation stays separate from the TUI and the test windows.

Use `bash clients/pi-kit/preview/launch.sh --astra` for a personal desktop shortcut. Opening this shortcut authorizes the dedicated desktop chat and selects Astra. The conversation opens with an editable composer. Launching does not send a message. The shortcut seeds a negative project trust decision on a fresh profile and leaves existing trust settings alone.

Each personal launch requests a fresh eight-hour grant for the primary chat, its collection and valid children of that same root revision, including children created under expired or revoked grants. The desktop reopens the last selected chat if available, then falls back to the primary. The launcher can rename chats, create chats, send messages, stop replies and present actions for your decision. Quit to revoke access. Without `--astra`, the launcher asks for confirmation. Ordinary shares and test launches remain isolated.

### Review a blocked action

Open the conversation to inspect the target, risk, project, session, revision and expiry. For a repository clone with a complete saved request, **Allow once and continue** starts a single continuation in that same session. The gateway waits for the original turn to finish first. **Deny** or **Cancel** leaves the action blocked. Other requests offer **Record approval only** and require a separate continuation. Expired or superseded requests cannot be approved. If a result is unconfirmed, check the workspace before trying again.

For an offline developer check, copy [sim-one-engine.spec.ts](sim-one-engine.spec.ts) beside the adapter in the patched Pi Kit checkout under `apps/backend/src/agui/engines`. From `apps/backend` run `node ../../node_modules/vitest/vitest.mjs run src/agui/engines/sim-one-engine.spec.ts --config vitest.config.mts --no-cache`. It uses synthetic grants and responses. Run the gateway fixtures from the SIM-ONE checkout with `node scripts/run-unit-tests.mjs .tmp/tsc/tests/desktop-approvals.test.js`.

For an isolated persistence test, place the pinned Whistle model at the root of the test build as `whistle.cact`. Run `bash clients/pi-kit/preview/launch.sh --check-persistence` with a separate test state directory. It uses three Electron and gateway launches per profile, checks chat selection, appearance, Rooms, the local model and both Computer Use settings, and sends no messages.

### One-time personal profile recovery

Before the first personal launch, close all desktop processes and back up the vetted offline recovery directory. The Windows destination is `%LOCALAPPDATA%\Gorombo\SIM-ONE Alpha\desktop-v1`. If it already exists, stop and back it up separately. Never merge into or replace an existing profile.

Prepare a new staging folder beside the absent destination. Copy only reviewed settings, agent state, rooms, UI storage and audio downloads, preserving their relative paths. Place the consistent, offline native Pi Kit SQLite backup and Electron storage under `data`. Keep agent settings under `agent`. Exclude binding.json, grants, credentials and locks. Verify the staged copy, then rename the staging folder to `desktop-v1` only if still absent. No temporary profiles are scanned. SIM-ONE chat history stays in the Linux session database. Keep its original chat-id receipt with that state. To roll back, quit and rename the new folder aside, retaining both backups.

Run `bash clients/pi-kit/preview/launch.sh --check-launch` to check a fresh Astra desktop without sending messages. It opens and closes an isolated Electron window, verifies the branding and active composer, and checks for an empty history.

The launcher expects a private Linux directory in `SIM_ONE_DESKTOP_HOME` containing the built `build/sim-one-alpha/` and `build/gorombo.config.json`. Use `SIM_ONE_OWNER_CONFIG` for the owner settings, `PI_KIT` for the built Windows checkout and `WINDOWS_NODE` for Windows Node, all as WSL paths. The defaults are `$XDG_STATE_HOME/sim-one/desktop` (or `~/.local/state/sim-one/desktop`), `build/sim-one.config` inside that state folder, a sibling `pi-kit` checkout, and `node.exe` on PATH. Set `SIM_ONE_LINUX_NODE` if your Linux Node 22+ executable is outside PATH. Start from any directory. Normal launches use the staged model selection unless you set `SIM_ONE_DESKTOP_MODEL`. The explicit Astra check selects Astra. For repeated development launches, the ignored `.tmp/desktop-preview.paths` at the checkout root accepts one of these variable names per line as `NAME=value`. Use Linux line endings. Paths starting with `~/` resolve under the user home and other relative paths resolve against the repository. Environment settings win. Keep secrets in the private owner settings file. GitHub access uses the gateway user's signed-in `gh` and the Coding Worker approval flow. The Pi Kit host cannot push a PR separately. The gateway binds to loopback. Only the temporary grant crosses to Windows. Before opening the workbench, Windows checks whether the session permits sending. The launcher waits for a late listener on startup. If a local socket resets, the launcher and desktop can retry a GET once within its original deadline. They never repeat a write or retry denied access.

Run `node --test clients/pi-kit/preview/connection.test.mjs` for the connection checks. The build runs [the branding check](preview/check-brand.mjs) against its output. With a live Astra test authorized, `bash clients/pi-kit/preview/launch.sh --check` uses fresh data and a new grant for each launch, verifies the splash and initial window, sends using the button, restarts the app and gateway, sends using Enter and compares both replies with gateway history.

### Live activity checks

With authorization to use Astra, set `SIM_ONE_TEST_ACTIVITY` to `account`, `coding`, `research` or `stream` and run `bash clients/pi-kit/preview/launch.sh --check-activity` in the same development environment. Set `SIM_ONE_TEST_EXPECTED` to the gateway GitHub login, the title of dansasser/sim-one-alpha issue 100, `withastro/flue`, or `RIVER NOTES` respectively. Each run opens a fresh test chat, toggles the live panel, verifies one final answer, and checks replay after closing and reopening both processes. The stream check also measures the visible length of the answer while it is growing. Keep these local test artifacts outside version control.

## Maintenance boundary

[desktop.patch](desktop.patch) contains the host changes. [The brand build](brand.mjs) applies [display text and asset changes](preview/finish-brand.mjs) to the staged source and includes the MIT notice. The backend registry, runner, repository and thread service route a bound host to [sim-one-engine.ts](sim-one-engine.ts). The shared protocol and generated contracts carry the binding. The Angular workbench renders AG-UI snapshots. Flue and SIM-ONE own history, admission, memory and recovery. The profile receives a short-lived grant through a private local file. The owner secret and Astra key stay outside Electron.

Use only on a trusted local desktop. The upstream shell still exposes developer controls such as terminals and project settings. The grant governs SIM-ONE API access, and does not isolate local OS tools. Approval dialogs, remote access, installer behavior and full background activity have separate qualification work. Rebuild from a clean checkout on every upstream upgrade.
