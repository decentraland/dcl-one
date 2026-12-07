#!/usr/bin/env python3
"""Hold the tables a backend module reaches in another area's schema to docs/table-edges.toml.

An edge is a module of services/catalyst naming, outside its tests and comments, a table
of a schema another module owns. The check fails on an edge the file does not list and on
a listed edge the code no longer has.

  tooling/table-edge-check.py            check
  tooling/table-edge-check.py --edges    print every edge with the first place that names it
"""
import argparse
from pathlib import Path
import re
import sys
import tomllib

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = 'docs/table-edges.toml'
SCHEMAS = 'schemas'
SERVICE = 'services/catalyst'
# The module of the root crate; its src/ holds ops, presence, serve and main.
ROOT_MODULE = 'root'
# Crates the node never links: tools and fixtures that seed any table.
SKIP_CRATES = {'comms-e2e', 'testing'}

RELATION = re.compile(
    r'^\s*CREATE\s+(?:UNLOGGED\s+)?(?:TABLE|VIEW|MATERIALIZED\s+VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?'
    r'([a-z_][a-z0-9_]*)\.([a-z_][a-z0-9_]*)', re.I | re.M)
TEST_MODULE = re.compile(
    r'#\[cfg\((?:test|any\(\s*test\b[^\]]*)\)\]\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([a-z]+\))?\s+)?mod\s+([a-z0-9_]+)\s*([;{])')
RAW_STRING = re.compile(r'r(#*)"')
TEST_NAME = re.compile(r'(?:^|_)tests?(?:_|$)|^test_support$|fixtures?')


def relations(root):
    """Every `schema.relation` the fresh schema creates."""
    found = set()
    for path in sorted((root / SCHEMAS).glob('[0-9]*.sql')):
        for schema, name in RELATION.findall(path.read_text(encoding='utf-8')):
            found.add(f'{schema.lower()}.{name.lower()}')
    return found


def split_rust(text):
    """`text` twice, each the length of the original: once with only its code (string
    literals and comments blanked) and once with only the contents of its string literals."""
    code, strings = list(text), [char if char == '\n' else ' ' for char in text]

    def blank(start, end, keep):
        for at in range(start, end):
            if text[at] != '\n':
                if keep:
                    strings[at] = text[at]
                code[at] = ' '

    i, size = 0, len(text)
    while i < size:
        char = text[i]
        if text.startswith('//', i):
            end = text.find('\n', i)
            end = size if end < 0 else end
            blank(i, end, False)
            i = end
        elif text.startswith('/*', i):
            end = text.find('*/', i + 2)
            end = size if end < 0 else end + 2
            blank(i, end, False)
            i = end
        elif char == '"':
            end = i + 1
            while end < size and text[end] != '"':
                end += 2 if text[end] == '\\' else 1
            blank(i + 1, min(end, size), True)
            i = end + 1
        elif char == 'r' and (raw := RAW_STRING.match(text, i)) and not (i and (text[i - 1].isalnum() or text[i - 1] == '_')):
            close = '"' + raw.group(1)
            end = text.find(close, raw.end())
            end = size if end < 0 else end
            blank(raw.end(), end, True)
            i = end + len(close)
        elif char == "'":
            # A char literal ('x', '\n', '"'); a lifetime has no closing quote two or three places on.
            if text.startswith('\\', i + 1):
                end = text.find("'", i + 2)
                i = i + 1 if end < 0 else end + 1
            elif text[i + 2:i + 3] == "'":
                code[i + 1] = ' '
                i += 3
            else:
                i += 1
        else:
            i += 1
    return ''.join(code), ''.join(strings)


def test_spans(code):
    """The spans of each inline `#[cfg(test)] mod name { ... }` in `code`, and the names of
    the test modules it declares in other files."""
    declared, spans, at = set(), [], 0
    for match in TEST_MODULE.finditer(code):
        if match.start() < at:
            continue
        if match.group(2) == ';':
            declared.add(match.group(1))
            continue
        depth, end = 1, match.end()
        while end < len(code) and depth:
            depth += {'{': 1, '}': -1}.get(code[end], 0)
            end += 1
        spans.append((match.start(), end))
        at = end
    return spans, declared


def sources(src):
    """The SQL-bearing text of one module outside its tests: (path, text), where a Rust
    file's text is its string literals alone and a .sql file's is its statements."""
    kept, test_paths = [], set()
    for path in sorted(src.rglob('*.rs')):
        code, strings = split_rust(path.read_text(encoding='utf-8'))
        spans, declared = test_spans(code)
        for start, end in spans:
            strings = strings[:start] + re.sub(r'[^\n]', ' ', strings[start:end]) + strings[end:]
        kept.append((path, strings))
        home = path.parent if path.name in ('mod.rs', 'lib.rs', 'main.rs') else path.with_suffix('')
        for name in declared:
            test_paths.update((home / f'{name}.rs', home / name))
    for path in sorted(src.rglob('*.sql')):
        kept.append((path, re.sub(r'--[^\n]*', '', path.read_text(encoding='utf-8'))))
    for path, text in kept:
        parts = path.relative_to(src).with_suffix('').parts
        if any(TEST_NAME.search(part) for part in parts) or 'bin' in parts[:-1]:
            continue
        if path in test_paths or any(parent in test_paths for parent in path.parents):
            continue
        yield path, text


def modules(root):
    """module name -> its src directory."""
    service = root / SERVICE
    found = {ROOT_MODULE: service / 'src'}
    for manifest in sorted(service.glob('*/Cargo.toml')):
        crate = manifest.parent
        if crate.name not in SKIP_CRATES and (crate / 'src').is_dir():
            found[crate.name.replace('-', '_')] = crate / 'src'
    return found


def edges(root, owners, spanning=()):
    """(module, table) -> the first `path:line` that names it, for tables of another module.
    A file in `spanning` names tables of every schema by its role and is left out."""
    names = relations(root)
    by_schema = {}
    for name in names:
        by_schema.setdefault(name.split('.')[0], set()).add(name.split('.')[1])
    token = re.compile(
        r'(?<![A-Za-z0-9_.:$])(' + '|'.join(sorted(by_schema)) + r')\.([a-z_][a-z0-9_]*)(?![A-Za-z0-9_(]|::|\.[a-z_])')
    found = {}
    for module, src in modules(root).items():
        for path, text in sources(src):
            if path.relative_to(root).as_posix() in spanning:
                continue
            for match in token.finditer(text):
                schema, table = match.groups()
                if table not in by_schema[schema] or owners.get(schema) == module:
                    continue
                line = text.count('\n', 0, match.start()) + 1
                found.setdefault((module, f'{schema}.{table}'), f'{path.relative_to(root).as_posix()}:{line}')
    return found, by_schema


def problems(root):
    manifest = tomllib.loads((root / MANIFEST).read_text(encoding='utf-8'))
    owners = manifest.get('schemas', {})
    listed = {(module, table) for module, tables in manifest.get('edges', {}).items() for table in tables}
    spanning = manifest.get('spanning', {})
    found, by_schema = edges(root, owners, spanning)
    known = set(modules(root))
    out = [f'{MANIFEST}: schema {schema} has no owner in [schemas]' for schema in sorted(set(by_schema) - set(owners))]
    out += [f'{MANIFEST}: [schemas] {schema} is owned by {owner}, which is no module'
            for schema, owner in sorted(owners.items()) if owner not in known]
    out += [f'{MANIFEST}: [spanning] {path} does not exist' for path in sorted(spanning) if not (root / path).is_file()]
    for (module, table), where in sorted(found.items()):
        if (module, table) not in listed and table.split('.')[0] in owners:
            out.append(f'{where}: {module} reaches {table}, owned by {owners[table.split(".")[0]]}; '
                       f'use its owner\'s interface or list the edge in {MANIFEST}')
    for module, table in sorted(listed - set(found)):
        out.append(f'{MANIFEST}: {module} no longer reaches {table}; remove the edge')
    return out, found


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--root', type=Path, default=ROOT)
    parser.add_argument('--edges', action='store_true', help='print every edge instead of checking')
    args = parser.parse_args()
    out, found = problems(args.root)
    if args.edges:
        for (module, table), where in sorted(found.items()):
            print(f'{module} -> {table}  {where}')
        return 0
    for line in out:
        print(line, file=sys.stderr)
    return 1 if out else 0


if __name__ == '__main__':
    sys.exit(main())
