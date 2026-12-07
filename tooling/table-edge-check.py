#!/usr/bin/env python3
"""Hold the tables a backend module reaches in another area's schema to docs/table-edges.toml.

An edge is a module of services/catalyst naming, in its SQL outside its tests, a table of
a schema another module owns. The check fails on an edge the file does not list and on a
listed edge the code no longer has.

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
# The fresh schema, and the releases and migrations that create a table before it is folded in.
SCHEMA_GLOBS = ('schemas/[0-9]*.sql', 'schemas/releases/*.sql', 'schemas/migrations/*.sql')
SERVICE = 'services/catalyst'
# The module of the root crate; its src/ holds ops, presence, serve and main.
ROOT_MODULE = 'root'
# Crates the node never links: tools and fixtures that seed any table.
SKIP_CRATES = {'comms-e2e', 'testing'}

IDENT = r'[A-Za-z_][A-Za-z0-9_]*'
QUOTE = r'(?:\\?")?'  # an identifier's optional quote, escaped or not inside a Rust literal
RELATION = re.compile(
    r'^\s*CREATE\s+(?:UNLOGGED\s+)?(?:TABLE|VIEW|MATERIALIZED\s+VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?'
    rf'"?({IDENT})"?\."?({IDENT})"?', re.I | re.M)
# A table named in SQL: `schema.table`, in any case, either part quoted, before a column
# list or a column (`s.t(a)`, `s.t.a`). Not a bind (`$1.x`), a path (`a::s.t`) or a longer name.
TABLE = re.compile(rf'(?<![A-Za-z0-9_.:$]){QUOTE}({IDENT}){QUOTE}\.{QUOTE}({IDENT}){QUOTE}(?![A-Za-z0-9_]|::)')
TEST_MODULE = re.compile(
    r'#\[cfg\((?:test|(?:any|all)\(\s*test\b[^\]]*)\)\]\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([a-z]+\))?\s+)?mod\s+([a-z0-9_]+)\s*([;{])')
# A path part that holds tests or their fixtures: `tests`, `store_tests`, `test_support`, `fixtures`.
TEST_NAME = re.compile(r'(?:^|_)tests?(?:_|$)|^fixtures?$')
# Where a Rust comment, string or char literal starts. A lifetime (`'a`) matches none.
RUST_TOKEN = re.compile(
    r'//[^\n]*'
    r'|(?P<block>/\*)'
    r'|(?<![A-Za-z0-9_])b?r(?P<hashes>#*)"'
    r'|b?"(?P<text>(?:[^"\\]|\\.)*)"'
    r"|b?'(?:\\(?:[^'\n])[^'\n]*|[^'\\\n])'", re.S)
BLOCK_EDGE = re.compile(r'/\*|\*/')
BRACE = re.compile(r'[{}]')
NOT_NEWLINE = re.compile(r'[^\n]')
# Stands for a literal's quotes in the text of a file's string literals.
EDGE = '\x00'
# The rest of a dotted name that is the whole of its literal, as an audit action is
# (`"builder.items.status"`): no SQL, though its first two parts may spell a table.
DOTTED_TO_EDGE = re.compile(rf'(?:\.{IDENT})+{EDGE}')
SQL_COMMENT = re.compile(r'--[^\n]*|/\*.*?\*/', re.S)


def relations(root):
    """Every `schema.relation` the schema files create, lowercased."""
    found = set()
    for pattern in SCHEMA_GLOBS:
        for path in sorted(root.glob(pattern)):
            for schema, name in RELATION.findall(path.read_text(encoding='utf-8')):
                found.add(f'{schema.lower()}.{name.lower()}')
    return found


def split_rust(text):
    """`text` twice, each the length of the original: once with its string literals and
    comments blanked, and once with only the contents of its string literals, each between
    two `EDGE`s where its quotes were."""
    code, strings, at = [], [], 0

    def emit(end, literal, edge=None):
        nonlocal at
        chunk = text[at:end]
        blank = NOT_NEWLINE.sub(' ', chunk) if '\n' in chunk else ' ' * len(chunk)
        code.append(blank if literal is not None else chunk)
        if edge == 'open':
            strings.append(blank[:-1] + EDGE)
        elif edge == 'close':
            strings.append(EDGE + blank[1:] if chunk else '')
        else:
            strings.append(chunk if literal else blank)
        at = end

    size = len(text)
    while match := RUST_TOKEN.search(text, at):
        emit(match.start(), None)
        if match.group('block'):
            depth, end = 1, match.end()
            while depth and (edge := BLOCK_EDGE.search(text, end)):
                depth += 1 if edge.group() == '/*' else -1
                end = edge.end()
            emit(end if not depth else size, False)
        elif match.group('hashes') is not None:
            close = '"' + match.group('hashes')
            emit(match.end(), False, 'open')
            end = text.find(close, at)
            end = size if end < 0 else end
            emit(end, True)
            emit(min(end + len(close), size), False, 'close')
        elif match.group('text') is not None:
            emit(match.start('text'), False, 'open')
            emit(match.end('text'), True)
            emit(match.end(), False, 'close')
        else:
            emit(match.end(), False)
    emit(size, None)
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
        while depth and (brace := BRACE.search(code, end)):
            depth += 1 if brace.group() == '{' else -1
            end = brace.end()
        spans.append((match.start(), end if not depth else len(code)))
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
            strings = strings[:start] + NOT_NEWLINE.sub(' ', strings[start:end]) + strings[end:]
        kept.append((path, strings))
        home = path.parent if path.name in ('mod.rs', 'lib.rs', 'main.rs') else path.with_suffix('')
        for name in declared:
            test_paths.update((home / f'{name}.rs', home / name))
    for path in sorted(src.rglob('*.sql')):
        text = path.read_text(encoding='utf-8')
        kept.append((path, SQL_COMMENT.sub(lambda m: NOT_NEWLINE.sub(' ', m.group()), text)))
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
    found = {}
    for module, src in modules(root).items():
        for path, text in sources(src):
            if path.relative_to(root).as_posix() in spanning:
                continue
            for match in TABLE.finditer(text):
                schema, table = (part.lower() for part in match.groups())
                name = f'{schema}.{table}'
                if name not in names or owners.get(schema) == module:
                    continue
                if text[match.start() - 1:match.start()] == EDGE and DOTTED_TO_EDGE.match(text, match.end()):
                    continue
                line = text.count('\n', 0, match.start()) + 1
                found.setdefault((module, name), f'{path.relative_to(root).as_posix()}:{line}')
    return found, {name.split('.')[0] for name in names}


def problems(root):
    manifest = tomllib.loads((root / MANIFEST).read_text(encoding='utf-8'))
    owners = manifest.get('schemas', {})
    listed = {(module, table) for module, tables in manifest.get('edges', {}).items() for table in tables}
    spanning = manifest.get('spanning', {})
    found, schemas = edges(root, owners, spanning)
    known = set(modules(root))
    out = [f'{MANIFEST}: schema {schema} has no owner in [schemas]' for schema in sorted(schemas - set(owners))]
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
