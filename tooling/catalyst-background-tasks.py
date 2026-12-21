#!/usr/bin/env python3
"""Export lexical task and timer candidates in Catalyst production sources as JSON."""
from collections import Counter
import json
from pathlib import Path
import re
import runpy

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent / "services/catalyst"
RUST = runpy.run_path(str(HERE / "table-edge-check.py"))
CALL = re.compile(
    r"(?P<spawn>\b(?:tokio|task|thread|read_scope)::"
    r"spawn(?:_with|_on|_local)?)\s*\("
    r"|(?P<method>\.\s*spawn(?:_with|_on|_local)?)\s*\("
    r"|(?P<blocking>\bspawn_blocking)\s*\("
    r"|(?P<interval>\btime::interval(?:_at)?)\s*\("
    r"|(?P<sleep>\b(?:time|thread)::sleep(?:_until)?)\s*\("
    r"|(?P<join>\.join_next(?:_with_id)?)\s*\("
    r"|(?P<receive>\.(?:try_)?recv(?:_many)?|\.changed|\.notified)\s*\("
)
FUNCTION = re.compile(r"\bfn\s+(\w+)\b")


TEST_ITEM = re.compile(
    r"#\[cfg\(test\)\]\s*(?:#\[[^\]]*\]\s*)*"
    r"(?:pub(?:\([^)]*\))?\s+)?(?:(?:async\s+)?fn|impl)\b[^;{]*\{"
)
PATH_ATTR = re.compile(r'#\[path\s*=\s*"([^"]+)"\]')


def test_items(code):
    for match in TEST_ITEM.finditer(code):
        depth = 1
        for brace in RUST["BRACE"].finditer(code, match.end()):
            depth += 1 if brace.group() == "{" else -1
            if depth == 0:
                yield match.start(), brace.end()
                break


def sources(src):
    """Share comment, string, and test handling with table-edge-check."""
    files, excluded = [], set()
    for path in sorted(src.rglob("*.rs")):
        if any(RUST["TEST_NAME"].search(part) for part in path.relative_to(src).with_suffix("").parts):
            continue
        text = path.read_text(encoding="utf-8")
        code, _ = RUST["split_rust"](text)
        spans, declared = RUST["test_spans"](code)
        home = path.parent if path.name in {"mod.rs", "main.rs", "lib.rs"} else path.with_suffix("")
        for name in declared:
            excluded.update((home / name, home / f"{name}.rs"))
        for module in RUST["TEST_MODULE"].finditer(code):
            attr = PATH_ATTR.search(text, module.start(), module.end())
            if attr:
                excluded.add(path.parent / attr.group(1))
        for start, end in [*spans, *test_items(code)]:
            code = code[:start] + re.sub(r"[^\n]", " ", code[start:end]) + code[end:]
        if CALL.search(code):
            files.append((path, code))
    for path, code in files:
        if path not in excluded and excluded.isdisjoint(path.parents):
            yield path, code


def scan():
    for src in [ROOT / "src", *sorted(ROOT.glob("*/src"))]:
        if src.parent.name in RUST["SKIP_CRATES"]:
            continue
        for path, code in sources(src):
            names = iter(FUNCTION.finditer(code))
            upcoming = next(names, None)
            function = None
            for match in CALL.finditer(code):
                while upcoming and upcoming.start() < match.start():
                    function = upcoming.group(1)
                    upcoming = next(names, None)
                yield {
                    "path": path.relative_to(ROOT).as_posix(),
                    "line": code.count("\n", 0, match.start()) + 1,
                    "function": function,
                    "kind": match.lastgroup,
                    "call": "".join(match.group(match.lastgroup).split()),
                }


def reviews():
    """Keep operator guidance in one place. Only rows with a source key are exported."""
    result = {}
    for line in (ROOT / "docs/background-tasks.md").read_text(encoding="utf-8").splitlines():
        if line.startswith("| `") and "#" in line:
            key, owner, purpose, recommendation = map(str.strip, line.strip("|").split("|"))
            key = key.strip("`")
            if key in result:
                raise ValueError(f"duplicate source key {key}")
            result[key] = {"owner": owner, "purpose": purpose, "recommendation": recommendation}
    return result


def inventory():
    sites = list(scan())
    reviewed = reviews()
    keys = {f"{site['path']}#{site['function']}" for site in sites}
    return {
        "root": "services/catalyst",
        "files": len({site["path"] for site in sites}),
        "counts": Counter(site["kind"] for site in sites),
        "missing_sources": sorted(reviewed.keys() - keys),
        "unreviewed_intervals": [
            site for site in sites
            if site["kind"] == "interval" and f"{site['path']}#{site['function']}" not in reviewed
        ],
        "reviews": reviewed,
        "sites": sites,
    }


if __name__ == "__main__":
    print(json.dumps(inventory(), indent=2))
