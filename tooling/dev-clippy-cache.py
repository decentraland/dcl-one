"""Identify reusable Linux Clippy output without sharing the test build."""
import hashlib
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time


# Keep added, removed, renamed and generated inputs in the key. Cargo can
# recheck edits to existing Rust sources against their recorded dependencies.
SOURCE = re.compile(rb'services/catalyst/(?!(?:db|shared)/)(?:[\w-]+/)?(?:src|tests)/.+\.rs')
INPUTS = (b'.cargo/', b'.github/workflows/development.yml', b'flake.', b'clippy.toml', b'.clippy.toml',
          b'schemas/', b'apps/dcl-scene-cli/', b'library/dcl-', b'library/protocol/', b'library/catalyst-api/',
          b'library/vendor/', b'services/catalyst/', b'tooling/cargo-mtimes.py', b'tooling/dev-clippy-cache.py')


def sources():
    tree = subprocess.check_output(['git', 'ls-tree', '-r', '-z', 'HEAD'])
    for row in tree.split(b'\0'):
        if not row:
            continue
        meta, path = row.split(b'\t', 1)
        if path.startswith(INPUTS):
            source = (meta.startswith(b'100644 blob ') and SOURCE.fullmatch(path)
                      and not path.endswith(b'/build.rs'))
            yield path, meta, bool(source)


def key():
    digest = hashlib.sha256()
    for value in (os.environ['GITHUB_WORKSPACE'], shutil.which('rustc')):
        digest.update(os.fsencode(value) + b'\0')
    for path, meta, source in sources():
        digest.update((b'source' if source else meta) + b'\t' + path + b'\0')
    slot = int(time.time()) // 14400
    return f"catalyst-clippy-v1-{os.environ['GITHUB_REPOSITORY']}-Linux-X64-{slot}-{digest.hexdigest()}"


def older_than_checkout(manifest):
    # A simultaneous main build could finish after the PR checked out.
    # In that case an edited source could appear older than its cached output.
    saved = Path(manifest).stat().st_mtime_ns
    return all(os.stat(path).st_mtime_ns > saved for path, _, source in sources() if source)


if __name__ == '__main__':
    if len(sys.argv) == 1:
        print('key=' + key())
    else:
        sys.exit(0 if older_than_checkout(sys.argv[1]) else 1)
