# Installation

## Packaged Installation

Install in a Linux terminal on **Ubuntu 24.04 x86-64**, including Ubuntu
under WSL2. Keep the runtime on the Linux filesystem. Allow 3 GB of free
space for a fresh install. Node.js, the terminal UI, the memory engine and
the embedding model are bundled. You supply your own model credentials.

```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl git python3 bubblewrap
/usr/bin/bwrap --ro-bind / / --unshare-all --share-net -- /bin/true
```

If the last command fails, follow the [Ubuntu sandbox instructions](#linux-coding-worker-sandbox)
before continuing. Download and check the [versioned release](https://github.com/dansasser/sim-one-alpha/releases/tag/v0.1.0-alpha.1)
as your normal user in a fresh directory.

```bash
(
  set -e
  cd "$(mktemp -d)"
  release=https://github.com/dansasser/sim-one-alpha/releases/download/v0.1.0-alpha.1
  curl -fLO "$release/sim-one.sh"
  curl -fLO "$release/SHA256SUMS"
  sha256sum --check --ignore-missing SHA256SUMS
  sh sim-one.sh
)
```

The installer verifies the archive before extracting it. Open
`~/.gorombo/sim-one.config` in your editor and fill in the existing
`GOROMBO_BRAIN_API_KEY=` line with your Connect Brain key. Keep this file
private. For a different provider, change `models.primary` in
`~/.gorombo/gorombo.config.json` and supply the matching
[model credentials](../../README.md#select-models). Only the selected model needs a key.

```bash
export PATH="$HOME/.gorombo:$PATH"
sim-one
```

The PATH change lasts for this shell. You can always run
`~/.gorombo/sim-one` directly. Wait for **agent: ready**, then try one of
these requests in the terminal.

- **Research** — “Check local knowledge first. Research Titan’s orbital period, open the source page and cite the passage you used.”
- **Code** — Put a scratch project in `~/.gorombo/workspace/`, then ask “Ask the coding worker to inspect this project and identify its test command. Don’t change any files.”
- **Resume** — Type `/rename First run`, then `/exit`. Reopen with `sim-one --session "First run"`. Use `/sessions` to find other conversations.

DuckDuckGo and the built-in page reader are the default research tools.
Paid search is opt-in. [Configure research and shared knowledge](../../README.md#coding-and-research-in-the-terminal)
to change providers or review how Doc Index retains evidence.

### Update an existing installation

Exit the TUI with `/exit` and stop any remaining gateway for that root.
Back up the whole `.gorombo` directory before an upgrade, including its
private files. Use the same download and verification steps for the desired
version, replacing the final installer line with `sh sim-one.sh --upgrade`.
The installer saves the previous program files in a sibling directory named
`.sim-one-previous-*` and leaves both configurations, databases, Doc Index,
logs and workspace in place. The program backup alone cannot restore data
changed after launch. For a full rollback, stop the gateway and restore
your complete backup.

Use `--root "$HOME/project/.gorombo"` to select another installation. Its
last path component must be `.gorombo`. For an offline install, download the
installer, archive and checksums from the same release into an empty
directory. Run `sha256sum --check SHA256SUMS` there, then
`sh sim-one.sh --offline .`. The installer also checks the archive against
the digest built into the verified script. Offline installation still
requires the host packages above. Astra and web research require network
access.

To remove the application, exit and stop the gateway, then move the entire
runtime directory to a private backup location. Remove any PATH entry you
added. Deleting that directory also deletes your conversations and keys.

### Linux Coding Worker Sandbox

Install Bubblewrap before enabling Coding Worker shell, Git, or verification
commands:

```bash
sudo apt-get update
sudo apt-get install --yes bubblewrap
```

Ubuntu 24.04 enables AppArmor restrictions for unprivileged user namespaces.
On an affected host, install and load Ubuntu's targeted Bubblewrap profile:

```bash
sudo apt-get install --yes apparmor-profiles
sudo install -m 0644 \
  /usr/share/apparmor/extra-profiles/bwrap-userns-restrict \
  /etc/apparmor.d/bwrap-userns-restrict
sudo apparmor_parser --replace /etc/apparmor.d/bwrap-userns-restrict
```

Verify the boundary can create its namespace instead of relying on package
presence alone:

```bash
/usr/bin/bwrap --ro-bind / / --unshare-all --share-net -- /bin/true
```

The command must exit successfully. SIM-ONE fails Coding Worker child-process
execution closed when this boundary is missing or blocked; it never falls back
to unrestricted execution.

## Installed Files

The packaged runtime and mutable user data live under one `<runtime-root>`;
`~/.gorombo` is the conventional location.

| Path | Purpose |
| --- | --- |
| `<runtime-root>/gorombo.config.json` | Non-secret product configuration |
| `<runtime-root>/sim-one.config.example` | Complete non-secret configuration template |
| `<runtime-root>/sim-one.config` | Owner-only provider, connector, service, and deployment settings |
| `<runtime-root>/sim-one-alpha/` | Installed agent runtime and read-only persona assets |
| `<runtime-root>/sim-one-alpha/node_modules/` | Isolated production dependencies for the installed Flue Node runtime |
| `<runtime-root>/sim-one-cli/` | Product command |
| `<runtime-root>/sim-one-ratatui/` | Terminal interface |
| `<runtime-root>/workspace/` | Coding Worker repositories and projects |
| `<runtime-root>/db/` | Sessions, protocols, memory, schedules, and capability records |
| `<runtime-root>/capabilities/` | User- and agent-added skills, tools, and workers |
| `<runtime-root>/approvals/` | Mutation approval records |
| `<runtime-root>/auth/` | Command-scoped authentication helpers |
| `<runtime-root>/logs/` | Bounded operational diagnostics |
| `<runtime-root>/coding-worker/` | Coding Worker task and repository metadata |

Keep the runtime environment, databases, authentication state, and approval
records private. Move or back up the complete runtime root as one unit.

## Build From Source

Source builds require:

- Git;
- Node.js 22.18 or newer;
- pnpm 10;
- Rust stable with the `wasm32-unknown-unknown` target;
- `wasm-pack` 0.13.1;
- the Linux Coding Worker sandbox configured above for Coding Worker shell,
  Git, and verification commands.

Clone the repository:

```bash
git clone https://github.com/dansasser/sim-one-alpha.git
cd sim-one-alpha
```

Create the ignored owner configuration:

```bash
cp sim-one.config.example sim-one.config
chmod 600 sim-one.config
```

Fill in the provider and integration values required by the selected model and
enabled connectors, then build:

```bash
pnpm install
pnpm fetch-embedding-model
pnpm run wasm:build
pnpm run build
pnpm run build:tui
pnpm run build:cli
```

Launch the locally built product command:

```bash
./.gorombo/sim-one-cli/sim-one
```

The build produces the Vite-built Flue 2 runtime, terminal interface,
Rust/WebAssembly memory helper, bundled embedding assets, isolated production
`node_modules`, and unified product command. The Node output leaves package
dependencies external, so `pnpm run build` uses `pnpm deploy --prod` to place a portable
dependency tree beside `server.mjs`. A complete `.gorombo` build therefore does
not resolve runtime packages from the source checkout's `node_modules`.
Configure the source seed at `src/core/config/gorombo.config.json` before
building and place environment-style settings in checkout
`sim-one.config` as described in the
[Configuration Reference](../reference/configuration.md). The build copies the
JSON seed, canonical example, and local owner file into `.gorombo/`. The
packaged Node runtime, CLI, and TUI all load the owning runtime root's
`sim-one.config`; there is no `--env-path` production override.

## Verify The Source Build

A successful build is not enough by itself. Launch the terminal interface,
submit a prompt, and confirm an end-to-end response from the orchestrator.

For repository-level verification, use the complete command set in
[Contributing](../../CONTRIBUTING.md).

## Next Steps

- [Review pre-release availability](pre-release-status.md)
- [Review the onboarding release contract](onboarding.md)
- [Use the terminal interface and sessions](../guides/terminal-and-sessions.md)
- [Configure providers and runtime behavior](../reference/configuration.md)
- [Configure Telegram](../guides/connectors.md)
