#!/bin/sh
# The release build pins both the archive name and its SHA-256 here.
set -eu
umask 077
exec python3 -I - "$@" <<'PY'
import argparse
import fcntl
import hashlib
import os
from pathlib import Path
import platform
import shutil
import socket
import subprocess
import sys
import tempfile

version = '@VERSION@'
digest = '@SHA256@'
archive = f'sim-one-alpha-{version}-linux-x64.tar.gz'
parser = argparse.ArgumentParser(prog='sh sim-one.sh')
parser.add_argument('--root', type=Path, default=Path.home() / '.gorombo')
parser.add_argument('--offline', type=Path, metavar='DIR', help='directory containing the release archive')
parser.add_argument('--upgrade', action='store_true', help='replace program files in a stopped installation')
args = parser.parse_args()
if len(digest) != 64:
    sys.exit('Use sim-one.sh from a versioned GitHub release.')
if platform.system() != 'Linux' or platform.machine() != 'x86_64':
    sys.exit('This package requires Linux x86_64.')
if sys.version_info < (3, 10):
    sys.exit('Python 3.10 or later is required.')
root = args.root.expanduser().absolute()
if root.is_symlink() or root.resolve() in (Path('/'), Path.home().resolve()):
    sys.exit('Choose a dedicated runtime directory.')
root = root.resolve()
if root.name != '.gorombo':
    sys.exit('The runtime directory must end in /.gorombo.')
root.parent.mkdir(parents=True, exist_ok=True)
lock = os.open(root.parent, os.O_RDONLY | os.O_DIRECTORY)
try:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit('Another installation is running here.')
program = ['sim-one-runtime', 'sim-one-alpha', 'sim-one-ratatui',
           'sim-one-cli', 'sim-one.config.example', 'sim-one']
configs = ['gorombo.config.json', 'sim-one.config']
def check_upgrade():
    for name in program + configs:
        if (root / name).is_symlink():
            sys.exit(f'Cannot upgrade symlink {name}.')
    for name in configs + ['sim-one-alpha/server.mjs', 'sim-one-cli/sim-one',
                           'sim-one-ratatui/sim-one-ratatui-tui']:
        if not (root / name).is_file():
            sys.exit(f'Incomplete installation at {root}, missing {name}.')
    if (root / 'sim-one.config').stat().st_mode & 0o077:
        sys.exit('Make sim-one.config private with chmod 600 before upgrading.')
    if (root / 'sim-one').exists() and not (root / 'sim-one-runtime/VERSION').is_file():
        sys.exit('An unmanaged sim-one file already exists.')
    for proc in Path('/proc').glob('[0-9]*'):
        try:
            if (proc / 'exe').resolve(strict=True).is_relative_to(root) or (
                    f'GOROMBO_RUNTIME_ROOT={root}'.encode() in (proc / 'environ').read_bytes().split(b'\0')):
                sys.exit('Exit SIM-ONE and stop its gateway before upgrading.')
        except OSError:
            continue
if args.upgrade:
    check_upgrade()
elif root.exists():
    sys.exit(f'{root} already exists. For a stopped installation use --upgrade.')
for tool in ('tar', 'gzip', 'git', '/usr/bin/bwrap') + (() if args.offline else ('curl',)):
    if not shutil.which(tool):
        sys.exit(f'Install {tool} before installing SIM-ONE.')
if subprocess.run(['/usr/bin/bwrap', '--ro-bind', '/', '/', '--unshare-all',
                   '--share-net', '--', '/bin/true']).returncode:
    sys.exit('Bubblewrap namespace check failed. See the Linux sandbox instructions.')

with tempfile.TemporaryDirectory(prefix='.sim-one-stage-', dir=root.parent) as tmp:
    payload = Path(tmp) / archive
    if args.offline:
        shutil.copyfile(args.offline / archive, payload)
    else:
        url = f'https://github.com/dansasser/sim-one-alpha/releases/download/v{version}/{archive}'
        subprocess.run(['curl', '-q', '-fL', '--proto', '=https', '--retry', '2',
                        '--output', payload, url], check=True)
    checksum = hashlib.sha256()
    with payload.open('rb') as src:
        for chunk in iter(lambda: src.read(1024 * 1024), b''):
            checksum.update(chunk)
    if checksum.hexdigest() != digest:
        sys.exit('Archive SHA-256 mismatch. Nothing installed.')
    stage = Path(tmp) / '.gorombo'
    stage.mkdir()
    subprocess.run(['tar', '--no-same-owner', '-xzf', payload, '-C', stage], check=True)
    owner = stage / 'sim-one.config'
    shutil.copyfile(stage / 'sim-one.config.example', owner)
    owner.chmod(0o600)
    subprocess.run([stage / 'sim-one', '--help'], stdout=subprocess.DEVNULL, check=True)
    # Never check against another installation's gateway on the default port.
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        port = str(probe.getsockname()[1])
    subprocess.run([stage / 'sim-one', '--port', port, '--smoke-startup'],
                   stdout=subprocess.DEVNULL, check=True)
    if not args.upgrade:
        fresh = Path(tmp) / 'fresh'
        fresh.mkdir()
        for name in program + configs:
            (stage / name).rename(fresh / name)
        fresh.rename(root)
        from shlex import quote
        cli = quote(str(root / 'sim-one'))
        print('Choose your chat model before starting SIM-ONE Alpha.')
        print(f'List available cards with {cli} models list')
        print(f'Select a card with {cli} models select KEY using a key from the list.')
        print('Your choice is stored in', root / 'gorombo.config.json')
        print('If the selected card needs credentials, set them in', root / 'sim-one.config')
    else:
        check_upgrade()
        # Persona markdown is loaded from the application tree, separate
        # from the owner's top-level coding workspace.
        app = stage / 'sim-one-alpha'
        for target in [app / 'workspace', *(app / 'workers').rglob('workspace')]:
            old = root / target.relative_to(stage)
            if old.resolve() != old or target.resolve() != target:
                sys.exit(f'Cannot upgrade a linked persona directory: {old}')
            for source in old.glob('*.md'):
                dest = target / source.name
                if source.is_symlink() or not source.is_file() or dest.is_symlink():
                    sys.exit(f'Cannot upgrade a linked or special persona file: {source}')
                shutil.copy2(source, dest)
        backup = Path(tempfile.mkdtemp(prefix='.sim-one-previous-', dir=root.parent))
        print('Previous program files saved to', backup, flush=True)
        moved = []
        try:
            for name in program:
                target = root / name
                if target.exists():
                    target.rename(backup / name)
                moved.append(name)
                (stage / name).rename(target)
        except BaseException:
            for name in reversed(moved):
                if not (stage / name).exists():
                    (root / name).rename(stage / name)
                if (backup / name).exists():
                    (backup / name).rename(root / name)
            raise
        print('Kept your configuration and runtime data.')
        print('Check models.primary in', root / 'gorombo.config.json',
              'and the matching provider settings in sim-one.config before starting.')
    print('Installed SIM-ONE', version, 'at', root / 'sim-one')
PY
