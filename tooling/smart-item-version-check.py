#!/usr/bin/env python3
"""Fail when a Creator Hub smart item changed and its version did not go up.

A smart item is a folder of apps/creator-hub/packages/asset-packs/packs/smart_items/assets. Its
version is `version` in data.json; composite.json carries the same number, which the asset-packs
tests check. Any other difference in the folder from the base (a script, a model, a thumbnail, a
field of either JSON file) needs a higher version than the base has. The version alone and the
layout of the JSON files are no change; a new item may start at any version. An item is known by its
`id`, so one whose folder was renamed is compared with the folder it had.

The base is the merge base of HEAD with --base, and the working tree is compared, so the check
also sees changes that are not committed. CI runs it on the pull request's merge commit with
--base HEAD^1, the tip of the target branch, so a pull request fails once another one that raised the
item to the same version is merged. GitHub does not run the check again by itself after that merge, so
CI also runs it on each push to main, against the commit before it.

  tooling/smart-item-version-check.py                 check against origin/main
  tooling/smart-item-version-check.py --base <ref>    check against another ref
"""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
ITEMS = 'apps/creator-hub/packages/asset-packs/packs/smart_items/assets'
VERSIONED = ('data.json', 'composite.json')


def git(root, *args):
    env = {key: value for key, value in os.environ.items() if not key.startswith('GIT_')}
    return subprocess.run(['git', '-C', str(root), *args], check=True, capture_output=True, text=True, env=env).stdout


def changed_items(root, base):
    """Each item folder with a file that differs from the base, with those files."""
    # --numstat reads the files' contents, so a partial clone (CI) fetches every base file in one
    # request here instead of one request per file in base_json.
    stats = git(root, 'diff', '--numstat', '--no-renames', '-z', base, '--', ITEMS)
    tracked = [line.split('\t', 2)[2] for line in stats.split('\0') if line]
    untracked = git(root, 'ls-files', '--others', '--exclude-standard', '-z', '--', ITEMS).split('\0')
    items = {}
    for path in filter(None, tracked + untracked):
        item, _, file = path.removeprefix(f'{ITEMS}/').partition('/')
        items.setdefault(item, set()).add(file)
    return items


def base_json(root, base, path):
    if not git(root, 'ls-tree', '--name-only', base, '--', path):
        return None
    return json.loads(git(root, 'show', f'{base}:{path}'))


def current_json(root, path):
    file = root / path
    return json.loads(file.read_text(encoding='utf-8')) if file.is_file() else None


def without_version(document):
    return document and {key: value for key, value in document.items() if key != 'version'}


def problems(root, ref):
    base = git(root, 'merge-base', 'HEAD', ref).strip()
    out = []
    items = changed_items(root, base)
    gone = {}
    for item in items:
        if not (root / ITEMS / item / 'data.json').is_file():
            data = base_json(root, base, f'{ITEMS}/{item}/data.json') or {}
            gone[data.get('id')] = item
    for item, files in sorted(items.items()):
        folder = f'{ITEMS}/{item}'
        before = {name: base_json(root, base, f'{folder}/{name}') for name in VERSIONED}
        if before['data.json'] is None:
            data = current_json(root, f'{folder}/data.json') or {}
            renamed = gone.get(data.get('id')) if data.get('id') else None
            if renamed:
                before = {name: base_json(root, base, f'{ITEMS}/{renamed}/{name}') for name in VERSIONED}
        after = {name: current_json(root, f'{folder}/{name}') for name in VERSIONED}
        if before['data.json'] is None or after['data.json'] is None:
            continue  # a new item, or a removed one
        old = before['data.json'].get('version', 1)
        new = after['data.json'].get('version', 1)
        changed = sorted(name for name in files if name not in VERSIONED
                         or without_version(before[name]) != without_version(after[name]))
        if changed and new <= old:
            out.append(f'{folder}: {", ".join(changed)} changed and the version went from {old} to {new}. '
                       f'Set "version": {old + 1} in data.json and composite.json.')
        elif new < old:
            out.append(f'{folder}: the version went down from {old} to {new}. Set it back to {old}.')
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--root', type=Path, default=ROOT)
    parser.add_argument('--base', default='origin/main')
    args = parser.parse_args()
    out = problems(args.root.resolve(), args.base)
    for line in out:
        print(line, file=sys.stderr)
    return 1 if out else 0


if __name__ == '__main__':
    sys.exit(main())
