#!/usr/bin/env python3
"""Fail on lines a change adds to the Explorer that repeat findings its reviews keep raising.
Only added lines that were not moved count, against the merge base or `--base`; `--all` lists every existing hit."""
import argparse
import importlib.util
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
EXPLORER = 'rendering/bevy-explorer/'
SOURCE = EXPLORER + 'source/'
SKIP_PARTS = {'vendor', 'patches', 'target', 'node_modules', 'dist'}
GUIDELINES = EXPLORER + 'docs/guidelines/'
# Pages the public-prose rule lets name the other client, the rule itself and legal notices.
PROSE_EXEMPT = {GUIDELINES + name for name in ('contributing.md', 'decisions.md', 'oddities.md',
                                                'porting-from-unity.md', 'benchmark.md')}
LEGAL = re.compile(r'(^|/)(LICEN[CS]E[^/]*|[A-Z_]*NOTICE[^/]*)$')
OTHER_CLIENT = re.compile(r'\bunity(?:\b|[-_])|unity-explorer|\b[A-Z]\w*\.cs\b(?!\.\w)', re.I)
PORTING_LINK = re.compile(r'\[[^\]]*\]\([^)]*porting-from-unity\.md[^)]*\)|porting-from-unity\.md', re.I)
CODE_SUFFIXES = {'.rs', '.wgsl', '.ts', '.tsx', '.js', '.mjs', '.cjs', '.jsx'}
HASH_COMMENT_SUFFIXES = {'.toml', '.yml', '.yaml', '.sh', '.py', '.nix'}
TEST_PART = re.compile(r'(^|[_-])(tests?|fixtures?|__tests__)($|[_-])|\.(test|spec)$')
TEST_ITEM = re.compile(r'#\s*\[\s*(?:cfg\s*\(\s*(?:all\s*\(\s*)?test\b|(?:\w+\s*::\s*)*test\b)')
CFG_START = re.compile(r'\bcfg(?:_attr)?\s*!?\s*\(')
TEST_NAME = r'(?:[\w-]*[-_])?tests?(?:[-_][\w-]*)?'
TEST_FEATURE = re.compile(r'\bfeature\s*=\s*"' + TEST_NAME + '"', re.I)
WGSL_READ = re.compile(r'\b(?:include_str!|read_to_string)\s*\(')
SHADER_SEARCH = re.compile(r'\b(\w*(?:shader|wgsl)\w*)\s*\.\s*contains\s*\(', re.I)
# Warnings only: the public-prose rule allows accurate client facts.
ADVISORY = {'other-client'}
CHECKS = {
    'other-client': 'names the other Decentraland client: apply the public-prose rule in docs/guidelines/contributing.md',
    'test-feature': 'a cargo feature for tests: test through the shipped code path instead (review rule R17)',
    'shader-text-test': 'a test reads shader text: write a pipeline-compile test instead (review rule R20)',
}

_spec = importlib.util.spec_from_file_location('bevy_dead_code_check', Path(__file__).with_name('bevy-dead-code-check.py'))
_dead_code = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_dead_code)


def git(root, *args):
    return subprocess.run(['git', *args], cwd=root, check=True, capture_output=True, text=True).stdout


def in_scope(path):
    return path.startswith(EXPLORER) and not SKIP_PARTS & set(path.split('/')[:-1])


def added_lines(root, base):
    """Map each Explorer path the diff from `base` to the working tree adds lines to, to those line numbers."""
    diff = git(root, 'diff', '-U0', '--find-renames', '--no-color', '--no-ext-diff', base, '--', EXPLORER)
    added, path, previous = {}, None, ''
    for line in diff.splitlines():
        header, previous = previous.startswith('--- '), line
        if header and line.startswith('+++ '):
            path = line[6:] if line.startswith('+++ b/') else None
        elif line.startswith('@@') and path:
            start, _, count = re.match(r'@@ -\S+ \+(\d+)(,(\d+))? @@', line).groups()
            count = 1 if count is None else int(count)
            added.setdefault(path, set()).update(range(int(start), int(start) + count))
    moved = moved_lines(root, base)
    return {path: lines - moved.get(path, set()) for path, lines in added.items()
            if in_scope(path) and lines - moved.get(path, set())}


ANSI = re.compile(r'\x1b\[[0-9;]*m')
MOVED_COLOR = '\x1b[36m'


def moved_lines(root, base):
    """Map each path to the added line numbers git marks as moved from elsewhere in the same diff."""
    diff = git(root, '-c', 'color.diff.new=green', '-c', 'color.diff.newMoved=cyan', '-c', 'color.diff.meta=normal',
               '-c', 'color.diff.frag=normal', 'diff', '-U0', '--find-renames', '--no-ext-diff', '--color=always',
               '--color-moved=plain', '--color-moved-ws=allow-indentation-change', base, '--', EXPLORER)
    moved, path, number, previous = {}, None, 0, ''
    for raw in diff.splitlines():
        line = ANSI.sub('', raw)
        header, previous = previous.startswith('--- '), line
        if header and line.startswith('+++ '):
            path = line[6:] if line.startswith('+++ b/') else None
        elif line.startswith('@@') and path:
            number = int(re.match(r'@@ -\S+ \+(\d+)', line).group(1))
        elif line.startswith('+') and path:
            if raw.startswith(MOVED_COLOR):
                moved.setdefault(path, set()).add(number)
            number += 1
    return moved


def tracked(root):
    return [path for path in git(root, 'ls-files', '-z', '--', EXPLORER).split('\0') if path and in_scope(path)]


def suffix(path):
    return Path(path).suffix.lower()


def code_of(path, text):
    """`path`'s text with comments blanked, or None for a file that is not Rust or WGSL."""
    if suffix(path) in {'.rs', '.wgsl'}:
        return _dead_code.without_comments(text)
    return None


def line_of(text, offset):
    return text.count('\n', 0, offset) + 1


def test_lines(path, code):
    """None for a test or fixture file, else the lines of Rust items under #[test] or #[cfg(test)]."""
    parts = [Path(part).stem if index == len(path.split('/')) - 1 else part for index, part in enumerate(path.split('/'))]
    if any(TEST_PART.search(part) for part in parts):
        return None
    lines = set()
    if suffix(path) == '.rs':
        blank = _dead_code.without_comments(code, blank_literals=True)
        for match in TEST_ITEM.finditer(blank):
            brace, semicolon = blank.find('{', match.end()), blank.find(';', match.end())
            if brace < 0 or 0 <= semicolon < brace:
                end = semicolon if semicolon >= 0 else len(blank)
            else:
                end = _dead_code.closing(blank, brace, '{', '}')
            lines.update(range(line_of(blank, match.start()), line_of(blank, end) + 1))
    return lines


def is_test(tests, number):
    return tests is None or number in tests


def comment_text(path, line):
    """The part of `line` a reader takes as prose: all of a document, the comment of a code line."""
    if suffix(path) in CODE_SUFFIXES:
        stripped = line.lstrip()
        if stripped.startswith(('*', '/*')):
            return line
        match = re.search(r'(?<!:)//', line)
        return line[match.start():] if match else ''
    if suffix(path) in HASH_COMMENT_SUFFIXES:
        index = line.find('#')
        return line[index:] if index >= 0 else ''
    return line


def check_other_client(path, lines, added):
    if path in PROSE_EXEMPT or LEGAL.search(path):
        return
    for number in added:
        if OTHER_CLIENT.search(PORTING_LINK.sub('', comment_text(path, lines[number - 1]))):
            yield number, 'other-client'


def check_test_feature(path, lines, added):
    if path.startswith(SOURCE) and Path(path).name == 'Cargo.toml':
        table = None
        for number, line in enumerate(lines, 1):
            header = re.match(r'\s*\[([^\]]+)\]', line)
            if header:
                table = header.group(1).strip()
            elif number in added and table == 'features' and re.match(r'\s*"?' + TEST_NAME + r'"?\s*=', line, re.I):
                yield number, 'test-feature'
    elif path.startswith(SOURCE) and suffix(path) == '.rs':
        code = '\n'.join(lines)
        for number in spans(code, CFG_START, lambda body: TEST_FEATURE.search(body), added):
            yield number, 'test-feature'


def spans(code, start, matches, added):
    """First line of each bracketed call or attribute `start` opens whose text `matches`, when any line of it is added."""
    blank = _dead_code.without_comments(code, blank_literals=True)
    code = _dead_code.without_comments(code)
    for match in start.finditer(blank):
        end = _dead_code.closing(blank, match.end() - 1, '(', ')')
        first, last = line_of(code, match.start()), line_of(code, end)
        if matches(re.sub(r'\s+', ' ', code[match.start():end + 1])) and added & set(range(first, last + 1)):
            yield first


def check_shader_text(path, code, added, tests):
    if suffix(path) != '.rs':
        return
    for number in spans(code, WGSL_READ, lambda body: '.wgsl' in body, added):
        if is_test(tests, number):
            yield number, 'shader-text-test'
    for match in SHADER_SEARCH.finditer(code):
        first, last = line_of(code, match.start()), line_of(code, match.end())
        if not match.group(1).lower().endswith('defs') and is_test(tests, first) and added & set(range(first, last + 1)):
            yield first, 'shader-text-test'


def read(root, path):
    """(lines, comment-free code or None, test lines) of a tracked text file, or None for binary or missing."""
    file = root / path
    if not file.is_file():
        return None
    data = file.read_bytes()
    if b'\0' in data:
        return None
    text = data.decode('utf-8', errors='replace')
    code = code_of(path, text)
    return text.splitlines(), code, test_lines(path, code) if code is not None else set()


def hits(root, added):
    """(path, line, check, note) for each hit on the `added` lines, or on every line when `added` is None."""
    paths = [path for path in tracked(root) if added is None or path in added]
    files = {path: read(root, path) for path in paths}
    files = {path: parsed for path, parsed in files.items() if parsed is not None}
    if added is None:
        added = {path: set(range(1, len(lines) + 1)) for path, (lines, _, _) in files.items()}
    found = []
    for path, numbers in sorted(added.items()):
        if path not in files:
            continue
        lines, code, tests = files[path]
        numbers = {number for number in numbers if number <= len(lines)}
        found += [(path, n, check, '') for n, check in check_other_client(path, lines, numbers)]
        found += [(path, n, check, '') for n, check in check_test_feature(path, lines, numbers)]
        if code is not None:
            found += [(path, n, check, '') for n, check in check_shader_text(path, code, numbers, tests)]
    return sorted(set(found))


def exit_status(found):
    return 1 if any(hit[2] not in ADVISORY for hit in found) else 0


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--root', type=Path, default=ROOT)
    parser.add_argument('--base', help='compare with this commit instead of the merge base with origin/main')
    parser.add_argument('--all', action='store_true', help='list every existing hit and exit 0')
    args = parser.parse_args()
    if args.all:
        found = hits(args.root, None)
    else:
        base = args.base or git(args.root, 'merge-base', 'origin/main', 'HEAD').strip()
        found = hits(args.root, added_lines(args.root, base))
    for path, number, check, note in found:
        message = CHECKS[check] + (f' ({note})' if note else '')
        if check in ADVISORY and not args.all:
            print(f'::warning file={path},line={number}::[{check}] {message}')
        else:
            print(f'{path}:{number}: [{check}] {message}', file=sys.stderr)
    if args.all:
        for check in CHECKS:
            print(f'{check}: {sum(1 for hit in found if hit[2] == check)}')
        return 0
    return exit_status(found)


if __name__ == '__main__':
    sys.exit(main())
