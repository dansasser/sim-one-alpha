#!/bin/bash
# Exercise the same installer and payload as an end user, without credentials.
set -euo pipefail
scripts=$(cd "$(dirname "$0")" && pwd -P)
cd "$scripts/../dist/v0.1.0-alpha.2"
sha256sum --check SHA256SUMS
tmp=$(mktemp -d)
finish() {
  local status=$?
  if (( status == 0 )); then
    rm -rf -- "$tmp"
  else
    printf 'Private installer failure evidence retained at %s\n' "$tmp" >&2
  fi
}
trap finish EXIT
export HOME="$tmp/home with spaces"
mkdir -p "$HOME"
# The release must work without a developer PATH, owner keys or test flags.
run_installer() {
  env -i PATH=/usr/bin:/bin HOME="$HOME" sh sim-one.sh "$@"
}
root="$HOME/.gorombo"
archive=(sim-one-alpha-*.tar.gz)
printf 'invalid' > "$tmp/${archive[0]}"
if run_installer --offline "$tmp" > "$tmp/log" 2>&1; then
  echo 'Accepted a corrupt archive' >&2
  exit 1
fi
grep -F 'SHA-256 mismatch' "$tmp/log"
test ! -e "$root"
run_installer --offline . | tee "$tmp/install-log"
grep -F 'models list' "$tmp/install-log"
grep -F 'models select' "$tmp/install-log"
if grep -Ei 'GOROMBO_(BRAIN|CONNECT)|connect-brain|connect\.gorombo|ollama|runpod' "$tmp/install-log"; then
  echo 'Fresh installation directed the owner to a specific provider' >&2
  exit 1
fi
test "$(stat -c %a "$root/sim-one.config")" = 600
cmp "$root/sim-one.config" "$root/sim-one.config.example"
test ! -e "$root/db"
# Bubblewrap mounts the grandparent of process.execPath as the toolchain.
node="$root/sim-one-runtime/bin/node"
test "$("$node" -p 'process.execPath')" = "$node"
test "$(dirname "$(dirname "$(realpath "$node")")")" = "$root/sim-one-runtime"
env -i PATH=/usr/bin:/bin HOME="$HOME" "$root/sim-one" --help > /dev/null
# Use the packaged runtime in production mode. Only the fixture's loopback
# endpoint can be reached, even if a provider accidentally ignores its URL.
env -i PATH=/usr/bin:/bin HOME="$HOME" /usr/bin/bwrap \
  --ro-bind / / --dev /dev --bind "$tmp" "$tmp" --unshare-net \
  --unshare-pid --proc /proc --die-with-parent -- \
  "$node" "$scripts/test-prerelease-models.mjs" "$tmp"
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
if run_installer --offline . > "$tmp/log" 2>&1; then
  echo 'Overwrote an existing installation' >&2
  exit 1
fi
grep -F 'already exists' "$tmp/log"
printf 'old\n' > "$root/sim-one-runtime/VERSION"
run_installer --offline . --upgrade
sha256sum -c "$tmp/before"
grep -Fx 'old' "$HOME"/.sim-one-previous-*/sim-one-runtime/VERSION
grep -Fx '0.1.0-alpha.2' "$root/sim-one-runtime/VERSION"
echo 'Installer and upgrade checks passed'
