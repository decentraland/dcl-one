#!/usr/bin/env python3
"""Run a compiled Cargo lib test binary recorded in --message-format=json output.

Avoids re-invoking Cargo with a narrower package/feature selection (which triggers a
second feature-unification compile of the workspace) after an unfiltered `cargo test --all`
already compiled and recorded every lib test executable in a `.jsonl` log.

Usage:
  bevy-test-bin.py <messages.jsonl> <crate-name> [test-args ...]
  bevy-test-bin.py --parallel-avatar <messages.jsonl> cargo test --all ... -- --test-threads=1

A standalone `--` separator (as in `cargo test <filter> -- --ignored --exact`) is
stripped before forwarding arguments to the test harness, so invocations mirror Cargo.
"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


def resolve_lib_test(messages_path, crate_name):
    """Return (executable, manifest_dir) for the unique lib test artifact of crate_name."""
    path = Path(messages_path)
    if not path.is_file():
        raise ValueError(f'Cargo message log not found: {path}')
    matches = []
    # Match tooling/bevy-target-cache.py: serde_json leaves U+2028/U+2029 unescaped.
    for line in path.read_text(encoding='utf-8', errors='replace').split('\n'):
        if not line.strip():
            continue
        try:
            message = json.loads(line)
        except ValueError:
            continue
        if not isinstance(message, dict) or message.get('reason') != 'compiler-artifact':
            continue
        executable = message.get('executable')
        target = message.get('target') or {}
        profile = message.get('profile') or {}
        if (
            executable
            and profile.get('test') is True
            and target.get('name') == crate_name
            and 'lib' in (target.get('kind') or ())
        ):
            manifest_path = message.get('manifest_path')
            manifest_dir = Path(manifest_path).parent if manifest_path else None
            matches.append((Path(executable), manifest_dir))
    unique = list(dict.fromkeys(matches))
    if not unique:
        raise ValueError(f'No compiled lib test binary for {crate_name!r} in {path}')
    if len(unique) > 1:
        names = ', '.join(str(exe) for exe, _ in unique)
        raise ValueError(f'Multiple lib test binaries for {crate_name!r} in {path}: {names}')
    executable, manifest_dir = unique[0]
    if not executable.is_file():
        raise ValueError(f'Compiled lib test binary missing on disk: {executable}')
    return executable, manifest_dir


def normalize_args(args):
    """Strip a single Cargo-style `--` separator when present."""
    args = list(args)
    if '--' in args:
        idx = args.index('--')
        return args[:idx] + args[idx + 1 :]
    return args


def parallel_avatar(messages_path, cargo):
    """Run the avatar lib test while Cargo runs the rest of the Linux workspace."""
    executable, manifest_dir = resolve_lib_test(messages_path, 'avatar')
    if not manifest_dir or not manifest_dir.is_dir():
        raise ValueError('Missing avatar manifest directory')
    # Keep Cargo's full feature graph, integration tests and doctests. The target
    # runner hands off exactly the binary we started, once, with matching arguments.
    with tempfile.TemporaryDirectory() as tmp:
        runner = Path(tmp) / 'runner'
        marker = Path(tmp) / 'claimed'
        runner.write_text("""#!/bin/bash
if [[ "$1" != "$AVATAR_TEST" ]]; then
    exec "$@"
fi
[[ $# == 2 && "$2" == --test-threads=1 ]] || exit 1
mkdir "$AVATAR_CLAIM"
""")
        runner.chmod(0o700)
        env = dict(os.environ, AVATAR_TEST=str(executable), AVATAR_CLAIM=str(marker),
                   CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUNNER=str(runner))
        with tempfile.TemporaryFile() as log:
            with subprocess.Popen([executable, '--test-threads=1'], cwd=manifest_dir,
                                  env=dict(os.environ, CARGO_MANIFEST_DIR=str(manifest_dir)),
                                  stdout=log, stderr=subprocess.STDOUT) as avatar:
                workspace = subprocess.run(cargo, env=env)
                avatar.wait()
            print('Avatar library tests', flush=True)
            log.seek(0)
            shutil.copyfileobj(log, sys.stdout.buffer)
        if workspace.returncode:
            return workspace.returncode
        if not marker.is_dir():
            raise ValueError('Cargo did not invoke the expected avatar lib test')
        return avatar.returncode


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    if len(argv) < 2:
        print('usage: bevy-test-bin.py <messages.jsonl> <crate-name> [test-args ...]', file=sys.stderr)
        return 2
    try:
        if argv[0] == '--parallel-avatar':
            if len(argv) < 3:
                raise ValueError('--parallel-avatar requires a Cargo command')
            return parallel_avatar(argv[1], argv[2:])
        messages_path, crate_name, *rest = argv
        executable, manifest_dir = resolve_lib_test(messages_path, crate_name)
    except ValueError as error:
        print(f'bevy-test-bin.py: {error}', file=sys.stderr)
        return 1
    env = os.environ.copy()
    env.setdefault('RUST_BACKTRACE', '1')
    cwd = None
    if manifest_dir is not None and manifest_dir.is_dir():
        cwd = str(manifest_dir)
        env['CARGO_MANIFEST_DIR'] = cwd
    result = subprocess.run([str(executable), *normalize_args(rest)], cwd=cwd, env=env)
    return result.returncode


if __name__ == '__main__':
    sys.exit(main())
