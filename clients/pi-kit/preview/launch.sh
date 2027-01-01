#!/usr/bin/env bash
# Windows development preview from WSL. Paths may contain spaces.
set -euo pipefail
umask 077
source_dir="$(cd -- "$(dirname -- "$0")" && pwd -P)"
root="$(cd -- "$source_dir/../../.." && pwd -P)"
# Optional local development paths. Never source or evaluate a settings file.
settings="$root/.tmp/desktop-preview.paths"
if [[ -f "$settings" ]]; then
    while IFS='=' read -r key value || [[ -n "$key" ]]; do
        value="${value%$'\r'}"
        case "$key" in
            PI_KIT|SIM_ONE_DESKTOP_HOME|SIM_ONE_OWNER_CONFIG|SIM_ONE_LINUX_NODE|WINDOWS_NODE)
                [[ -z "${!key:-}" && -n "$value" ]] || continue
                case "$value" in
                    "~/"*) value="$HOME/${value:2}" ;;
                    /*) ;;
                    *) value="$root/$value" ;;
                esac
                export "$key=$value" ;;
            SIM_ONE_DESKTOP_MODEL) export SIM_ONE_DESKTOP_MODEL="${SIM_ONE_DESKTOP_MODEL:-$value}" ;;
        esac
    done < "$settings"
fi
state="${SIM_ONE_DESKTOP_HOME:-${XDG_STATE_HOME:-$HOME/.local/state}/sim-one/desktop}"
linux_node="${SIM_ONE_LINUX_NODE:-$(command -v node || true)}"
if [[ ! -x "$linux_node" ]] || ! "$linux_node" -e 'process.exit(Number(process.versions.node.split(".")[0]) < 22 ? 1 : 0)'; then
    echo "Set SIM_ONE_LINUX_NODE to a supported Linux Node executable (22 or later)." >&2
    exit 1
fi
if [[ ! -f "$state/build/sim-one-alpha/app.mjs" ]]; then
    echo "Set SIM_ONE_DESKTOP_HOME to a directory with a build/sim-one-alpha/app.mjs gateway." >&2
    exit 1
fi
if [[ "${1:-}" == --check-gateway ]]; then
    exec "$linux_node" "$source_dir/local.mjs" "$state" - - --check-gateway
fi
client="${PI_KIT:-$root/../pi-kit}"
windows_node="${WINDOWS_NODE:-$(command -v node.exe || true)}"
if [[ ! -f "$client/dist/apps/desktop/main.cjs" || ! -f "$windows_node" ]]; then
    echo "Check PI_KIT, SIM_ONE_DESKTOP_HOME and WINDOWS_NODE. See clients/pi-kit/README.md." >&2
    exit 1
fi
exec flock --nonblock --conflict-exit-code 72 "$state/desktop.lock" "$linux_node" "$source_dir/local.mjs" "$state" "$client" "$windows_node" "$@"
