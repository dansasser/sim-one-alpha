#!/usr/bin/env bash
# A0 only. Point these variables at fresh, pinned Linux checkouts and their toolchains.
set -euo pipefail
: "${A0_ROOT:?}" "${NODE22:?}" "${NODE24:?}" "${PLAYWRIGHT_BROWSERS_PATH:?}"
base="$(cd "$A0_ROOT" && pwd)"
probe="$base/probe"
export PI_ROOT="$base/pi-kit"
test "$(git -C "$PI_ROOT" rev-parse HEAD)" = 3eca54c859bb0b4de4f381ce4ccb8cc271a1182d
test "$(git -C "$base/flue" rev-parse HEAD)" = 129c6796fca8ea9b64fcfc86211b0dff5cfe05df
test "$("$NODE22" -p 'process.versions.node.split(".")[0]')" = 22
test "$("$NODE24" -p 'process.versions.node.split(".")[0]')" = 24
umask 077
trial="$(mktemp -d "$base/trial.XXXXXXXX")"
echo "$trial"
test "$(awk -F: 'NR>2 {gsub(/ /,"",$1); print $1}' /proc/net/dev)" = lo || { echo 'Use the loopback-only Bubblewrap namespace.' >&2; exit 1; }
cd "$trial"
mkdir .gorombo tmp
# Immutable build shared by reference. Config, databases and a browser profile are local to the trial.
cp -al "$base/sim/.gorombo/sim-one-alpha" .gorombo/
cp "$base/sim/.gorombo/gorombo.config.json" .gorombo/
clean=(env -i "PATH=/usr/local/bin:/usr/bin:/bin" "HOME=$trial" "TMPDIR=$trial/tmp" "PI_ROOT=$PI_ROOT"
  "PLAYWRIGHT_BROWSERS_PATH=$PLAYWRIGHT_BROWSERS_PATH" "LD_LIBRARY_PATH=${LD_LIBRARY_PATH:-}" "LANG=C.UTF-8")
"${clean[@]}" "$NODE22" "$probe/gateway.mjs" > gateway.log 2>&1 &
gateway=$!
trap 'touch done check; wait "$gateway" || true' EXIT
for i in {1..600}; do
  if [[ -s admission.json ]]; then break; fi
  kill -0 "$gateway"
  sleep 0.1
done
test -s admission.json
timeout 25 "${clean[@]}" "$NODE24" "$probe/replay.mjs" > replay.log 2>&1
timeout 40 "${clean[@]}" "$NODE24" "$probe/display.mjs" > display.log 2>&1
touch done
wait "$gateway"
trap - EXIT
test -s http.json
test -s display.json
test -s replay.json
grep -q 'embeddings.onnx-loaded' gateway.log
if grep -q 'embedding.cloud.unavailable' gateway.log;then exit 1;fi
sha256sum http.json replay.json display.json projection.json *.png > checksums.txt
echo 'V0 PASS'
