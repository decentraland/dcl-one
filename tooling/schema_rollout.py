"""Check two pinned Catalyst binaries against one DATABASE_URL before routing traffic.

Read-only by default. --expand runs the candidate's ordinary schema migration
only after both layouts and the incumbent's status have passed. Use it only for
a reviewed expansion. This cannot establish application-level compatibility.
"""
import argparse
import os
import re
import subprocess
import sys
from pathlib import Path


class Incompatible(Exception):
    pass


def layout(text):
    lines = text.splitlines()
    if (len(lines) < 3 or lines[0] != 'identity catalyst'
            or not re.fullmatch(r'version [1-9][0-9]*', lines[1])
            or not re.fullmatch(r'schema [0-9a-f]{64}', lines[2])):
        raise Incompatible('invalid Catalyst schema layout')
    seen = set()
    for line in lines[3:]:
        match = re.fullmatch(r'step (\S+) [0-9a-f]{64}', line)
        if not match or match[1] in seen:
            raise Incompatible('invalid or duplicate migration step')
        seen.add(match[1])
    return lines


def schema(binary, command, *flags):
    # The database URL stays in the environment. Never pass --release here.
    return subprocess.run([binary, 'schema', command, *flags], check=False, text=True,
                          stdout=subprocess.PIPE if command == 'layout' else None)


def check(current, candidate, expand=False):
    layouts = []
    for binary in (current, candidate):
        result = schema(binary, 'layout')
        if result.returncode:
            raise Incompatible(f'{binary} failed to report its layout')
        layouts.append(layout(result.stdout))
    old, new = layouts
    if old[1] != new[1]:
        raise Incompatible(f'{old[1]} to {new[1]} requires a separate release')
    if old[3:] != new[3:len(old)]:
        raise Incompatible('candidate changed, removed or reordered existing migration steps')
    if old != new:
        print(f'Layouts differ, {len(new) - len(old)} additional steps. '
              'Check data semantics, triggers and rollback with both applications.', flush=True)

    if schema(current, 'status').returncode:
        raise Incompatible('current build must pass schema status before expansion')
    status = schema(candidate, 'status', '--for-serve').returncode
    if status == 3 and expand:
        if schema(candidate, 'migrate').returncode:
            raise Incompatible('migration failed, inspect committed steps and concurrent indexes')
        # Force new connections from both releases after any changes.
        for binary, flags in ((current, ()), (candidate, ('--for-serve',))):
            if schema(binary, 'status', *flags).returncode:
                raise Incompatible(f'{binary} failed after expansion, stop rollout and inspect the database')
    elif status == 3:
        raise Incompatible('pending changes, review expansion before using --expand')
    elif status:
        raise Incompatible(f'candidate schema status failed ({status}), stop rollout')
    print('Both builds pass schema status. Application and worker overlap still require testing.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('current', type=Path)
    parser.add_argument('candidate', type=Path)
    parser.add_argument('--expand', action='store_true', help='apply reviewed same-version changes')
    args = parser.parse_args()
    if not os.environ.get('DATABASE_URL'):
        parser.error('set DATABASE_URL for both binaries')
    try:
        check(args.current.resolve(strict=True), args.candidate.resolve(strict=True), args.expand)
    except (OSError, Incompatible) as error:
        sys.exit(f'Rollout blocked. {error}')


if __name__ == '__main__':
    main()
