#!/usr/bin/env python3
"""Fail on a std lock taken with unwrap or expect on a line the change adds to the Explorer's own sources.
Test code is exempt; `--all` lists every case in the tree instead."""
import argparse
import importlib.util
import os
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
_SPEC = importlib.util.spec_from_file_location('bevy_added_lines', Path(__file__).with_name('bevy-added-lines.py'))
changes = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(changes)
SOURCE = changes.SOURCE

# A line holding this comment calls a `read()` or `write()` that is not a std lock.
NOT_A_LOCK = 'not a std lock'
LOCK_UNWRAP = re.compile(r'\.\s*(lock|read|write)\s*\(\s*\)\s*\.\s*(unwrap|expect)\s*\(')
ADVICE = ('use common::sync::{MutexExt, RwLockExt}, or unwrap_or_else(PoisonError::into_inner) in a crate '
          f'without common (docs/guidelines/code-style.md); a call that is not a std lock carries `// {NOT_A_LOCK}`')


def offenders(root, added=None):
    """(path, line, call) for each lock unwrap outside test code; with `added` (path to added line
    numbers), only the ones that touch an added line."""
    found = []
    for shown, (text, code, spans) in changes.test_code(root).items():
        lines = None if added is None else added.get(shown)
        if added is not None and not lines:
            continue
        text_lines = text.splitlines()
        for match in LOCK_UNWRAP.finditer(code):
            if any(start <= match.start() < stop for start, stop in spans):
                continue
            first = code.count('\n', 0, match.start()) + 1
            last = first + code.count('\n', match.start(), match.end())
            touched = range(first, last + 1)
            if any(NOT_A_LOCK in text_lines[n - 1] for n in touched):
                continue
            if lines is None or lines & set(touched):
                found.append((shown, first, re.sub(r'\s+', '', match.group(0)) + ')'))
    return found


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--root', type=Path, default=ROOT)
    parser.add_argument('--base', default=os.environ.get('BASE_SHA', ''), help='commit to compare with')
    parser.add_argument('--all', action='store_true', help='list every case in the tree, not only added lines')
    args = parser.parse_args()
    added = None
    if not args.all:
        base = changes.comparison_base(args.root, args.base)
        if base is None:
            print('No commit to compare with; nothing checked. --all lists every case.')
            return 0
        added = changes.added_lines(args.root, base, f'{SOURCE}/*.rs')
    try:
        found = offenders(args.root, added)
    except FileNotFoundError as error:
        print(error, file=sys.stderr)
        return 2
    for rel, line, call in found:
        print(f'{rel}:{line}: {call}: {ADVICE}', file=sys.stderr)
    return 1 if found else 0


if __name__ == '__main__':
    sys.exit(main())
