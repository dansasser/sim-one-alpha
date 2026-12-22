#!/bin/bash
# Exercise the same installer and payload as an end user, without credentials.
set -euo pipefail
cd "$(dirname "$0")/../dist/v0.1.0-alpha.1"
sha256sum --check SHA256SUMS
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
export HOME="$tmp/home with spaces"
mkdir -p "$HOME"
unset GOROMBO_RUNTIME_ROOT SIM_ONE_NODE
root="$HOME/.gorombo"
archive=(sim-one-alpha-*.tar.gz)
printf 'invalid' > "$tmp/${archive[0]}"
if sh sim-one.sh --offline "$tmp" > "$tmp/log" 2>&1; then
  echo 'Accepted a corrupt archive' >&2
  exit 1
fi
grep -F 'SHA-256 mismatch' "$tmp/log"
test ! -e "$root"
sh sim-one.sh --offline .
test "$(stat -c %a "$root/sim-one.config")" = 600
cmp "$root/sim-one.config" "$root/sim-one.config.example"
test ! -e "$root/db"
# Bubblewrap mounts the grandparent of process.execPath as the toolchain.
node="$root/sim-one-runtime/bin/node"
test "$("$node" -p 'process.execPath')" = "$node"
test "$(dirname "$(dirname "$(realpath "$node")")")" = "$root/sim-one-runtime"
"$root/sim-one" --help > /dev/null
printf '\n# test owner\n' >> "$root/sim-one.config"
printf '\n' >> "$root/gorombo.config.json"
for dir in db workspace logs vector; do
  mkdir -p "$root/$dir"
  printf 'preserve %s\n' "$dir" > "$root/$dir/fixture"
done
personas=("$root"/sim-one-alpha/{workspace/USER.md,workers/researcher/workspace/MEMORY.md,workers/coding-worker/subagents/triage/workspace/AGENTS.md})
for file in "${personas[@]}"; do
  printf 'Owner override\n' > "$file"
done
sha256sum "$root"/{sim-one.config,gorombo.config.json,*/fixture} "${personas[@]}" > "$tmp/before"
if sh sim-one.sh --offline . > "$tmp/log" 2>&1; then
  echo 'Overwrote an existing installation' >&2
  exit 1
fi
grep -F 'already exists' "$tmp/log"
printf 'old\n' > "$root/sim-one-runtime/VERSION"
sh sim-one.sh --offline . --upgrade
sha256sum -c "$tmp/before"
grep -Fx 'old' "$HOME"/.sim-one-previous-*/sim-one-runtime/VERSION
grep -Fx '0.1.0-alpha.1' "$root/sim-one-runtime/VERSION"
echo 'Installer and upgrade checks passed'
