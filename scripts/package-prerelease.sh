#!/bin/bash
# Run in a clean Linux release checkout after pnpm run build:all.
set -euo pipefail
cd "$(dirname "$0")/.."
version=0.1.0-alpha.2
archive=sim-one-alpha-$version-linux-x64.tar.gz
out=dist/v$version
[[ $(uname -sm) == "Linux x86_64" ]]
node -e 'if (process.platform !== "linux" || process.arch !== "x64" || process.versions.node.split(".")[0] !== "22") process.exit(1)'
node_root=$(dirname "$(dirname "$(readlink -f "$(command -v node)")")")
mkdir -p "$out"
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
runtime="$stage/sim-one-runtime"
mkdir -p "$runtime/bin"
install -m755 "$node_root/bin/node" "$runtime/bin/node"
install -m644 "$node_root/LICENSE" "$runtime/NODE-LICENSE"
install -m644 LICENSE THIRD_PARTY_NOTICES.md "$runtime/"
install -m644 node_modules/@flue/runtime/LICENSE "$runtime/Apache-2.0"
cargo metadata --offline --locked --format-version=1 --filter-platform x86_64-unknown-linux-gnu > "$stage/cargo.json"
printf '%s\n' "$version" > "$runtime/VERSION"
for component in sim-one-alpha sim-one-cli sim-one-ratatui; do
  cp -a ".gorombo/$component" "$stage/"
done
# Remove pnpm's machine-specific metadata, keep its relative module links.
rm -f "$stage/sim-one-alpha/node_modules/.modules.yaml"
git show HEAD:sim-one.config.example > "$stage/sim-one.config.example"
git show HEAD:src/core/config/gorombo.config.json > "$stage/gorombo.config.json"
cmp "$stage/sim-one.config.example" .gorombo/sim-one.config.example
cmp "$stage/gorombo.config.json" .gorombo/gorombo.config.json
cat > "$stage/sim-one" <<'LAUNCH'
#!/bin/sh
set -eu
umask 077
GOROMBO_RUNTIME_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
SIM_ONE_NODE="$GOROMBO_RUNTIME_ROOT/sim-one-runtime/bin/node"
export GOROMBO_RUNTIME_ROOT SIM_ONE_NODE
# Test/build controls from a developer shell must never skip the installed
# owner's configuration or select a different binary during installation.
unset GOROMBO_TEST_MODE SIM_ONE_BUILD_MODE SIM_ONE_TUI_PATH SIM_ONE_SERVER_PATH
export NODE_ENV=production
export PATH="$GOROMBO_RUNTIME_ROOT/sim-one-runtime/bin:$PATH"
exec "$GOROMBO_RUNTIME_ROOT/sim-one-cli/sim-one" "$@"
LAUNCH
chmod 755 "$stage/sim-one"
python3 -I - "$stage" <<'PY'
import json
import shutil
from pathlib import Path
import sys
root = Path(sys.argv[1]).resolve()
metadata = root / 'cargo.json'
for package in json.loads(metadata.read_text())['packages']:
    if not package['source']:
        continue
    directory = Path(package['manifest_path']).parent
    for item in directory.iterdir():
        if item.name.upper().startswith(('LICENSE', 'LICENCE', 'COPYING', 'NOTICE', 'COPYRIGHT')) and item.is_file():
            folder = root / 'sim-one-runtime' / 'licenses' / directory.name
            folder.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(item, folder / item.name)
metadata.unlink()
for path in root.rglob('*'):
    if (path.name in ('sim-one.config', '.env', '.git', '.npmrc') or
            path.name.startswith(('.env.', 'sim-one.config.tmp-')) or
            path.suffix in ('.sqlite', '.sqlite-shm', '.sqlite-wal', '.db', '.db-shm', '.db-wal')):
        sys.exit(f'Unexpected private file {path}')
    if path.is_symlink() and (path.readlink().is_absolute() or not path.resolve(strict=True).is_relative_to(root)):
        sys.exit(f'Nonportable link {path}')
# Keep the checked-in, tested model selection byte-for-byte. Refuse to
# distribute a private route or a second required provider by mistake.
if json.loads((root / 'gorombo.config.json').read_text()).get('models') != {'primary': 'minimax-m3-cloud'}:
    sys.exit('Expected the public minimax-m3-cloud card with no backup in gorombo.config.json.')
PY
for asset in sim-one-alpha/{server.mjs,memory/gorombo_memory_bg.wasm,assets/models/embeddings/all-MiniLM-L6-v2/model.onnx} sim-one-ratatui/sim-one-ratatui-tui sim-one-cli/{cli.js,sim-one}; do
  test -s "$stage/$asset"
done
tar -C "$stage" --owner=0 --group=0 --numeric-owner -cf - . | gzip -1 > "$out/$archive"
digest=$(sha256sum "$out/$archive" | cut -d' ' -f1)
sed -e "s/@VERSION@/$version/g" -e "s/@SHA256@/$digest/g" scripts/sim-one.sh > "$out/sim-one.sh"
(cd "$out" && sha256sum sim-one.sh "$archive" > SHA256SUMS && sha256sum -c SHA256SUMS)
