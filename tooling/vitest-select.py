#!/usr/bin/env python3
"""Select affected Vitest test files for pull requests via a symbol-aware import graph.

Walks static ES/TS imports and CSS `@import`/`composes ... from` edges, piercing pure re-export
barrels (such as library/ui/index.ts) by imported symbol name so editing one component does not
select every consumer of the barrel. Note: barrel piercing assumes leaf modules do not introduce
cross-cutting module-load side effects for consumers that never import their symbols; use
`ci:full-tests` when testing load-order changes across a barrel.
Always fails open to the full suite outside pull requests, when ci:full-tests is set, when a
config/setup/lockfile/workflow file or any module transitively imported by a global/setup file
changed, when an unscoped non-JS/TS/CSS input in scope changed or was deleted, when a changed path
outside the scope is named in code by a scanned file (a backend source or fixture a test or helper
reads from disk), or when a file in scope has a relative or workspace import that resolves to
nothing and is not in UNRESOLVED_ALLOWED.
Tests that directly or transitively read files, glob, spawn processes, or call dynamic `import()`
with a non-literal specifier run whenever any code input in scope changed, and the production-build
tests of library/ui run whenever its runtime code changed.

  python3 tooling/vitest-select.py plan --suite sites --base SHA --head HEAD
  python3 tooling/vitest-select.py run  --suite sites --base SHA --head HEAD -- <vitest cmd...>
"""
import argparse
import collections
import json
import os
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
CODE_EXTS = (".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".cts", ".cjs", ".css")
SCRIPT_EXTS = (".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".cts", ".cjs")
RESOLVE_EXTS = (".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", "/index.ts", "/index.tsx", "/index.js")
JS_TO_TS_EXTS = (".ts", ".tsx", ".mts")
PRUNE_DIRS = frozenset({"node_modules", "dist", ".cache", "review-dist", ".git"})
WORD_BYTES = frozenset(b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$")
SCAN_DIRS = (
    "library/ui",
    "library/shop",
    "library/web-core",
    "library/explorer-core",
    "library/catalyst-api",
    "library/hashing",
    "apps/sites",
    "apps/bevy-explorer/src/play",
)
SCAN_PREFIXES = tuple(d + "/" for d in SCAN_DIRS)

# Per-suite configuration:
#   cwd:          directory Vitest runs from (paths returned to Vitest are relative to cwd)
#   watch_dirs:   repo prefixes that affect this suite
#   global_files: prefixes whose modification forces a full fail-open run, checked against every
#                 changed path (most of them live outside watch_dirs)
#   tests:        (include globs, exclude globs[, dir]) of every Vitest project `pnpm test` runs, as the
#                 suite's vitest.config.ts lists them: relative to the project's `dir`, itself relative to cwd
SUITES = {
    "sites": {
        "cwd": "apps/sites",
        "watch_dirs": (
            "apps/sites/",
            "apps/bevy-explorer/src/play/",
            "library/ui/",
            "library/shop/",
            "library/web-core/",
            "library/explorer-core/",
            "library/catalyst-api/",
            "library/hashing/",
        ),
        # Figma port/manifest ledgers live at library/ui/'s root but are Node-only tooling inputs
        # never imported or read by Sites or /play.
        "ignore_files": (
            "library/ui/figma-mapping-manifest.json",
            "library/ui/port-verification.json",
            "library/ui/upstream.lock.json",
        ),
        "global_files": (
            "apps/sites/package.json",
            "apps/sites/pnpm-lock.yaml",
            "apps/sites/pnpm-workspace.yaml",
            "apps/sites/vite.config.ts",
            "apps/sites/vitest",
            "apps/sites/tsconfig",
            "apps/sites/react-router.config",
            "apps/sites/test/setup",
            "apps/sites/content/",
            "library/ui/package.json",
            "library/ui/foundations/foundations.css",
            "library/web-core/validate/",
            "flake.nix",
            "flake.lock",
            "tooling/vitest-select.py",
            "tooling/dev-ci.py",
            ".github/workflows/development.yml",
        ),
        "tests": [
            (
                ("**/*.{test,spec}.?(c|m)[jt]s?(x)",),
                ("**/node_modules/**", "**/dist/**", "test/e2e/**", "src/**/*.browser.test.ts"),
            ),
        ],
        "max_select_ratio": 0.65,
    },
    "play": {
        "cwd": "apps/bevy-explorer/src/play",
        "watch_dirs": (
            "apps/bevy-explorer/src/play/",
            "apps/sites/src/",
            # test/versions.test.ts compares the two packages' versions.
            "apps/sites/package.json",
            "library/ui/",
            "library/shop/",
            "library/web-core/",
            "library/explorer-core/",
            "library/catalyst-api/",
            "library/hashing/",
        ),
        "ignore_files": (
            "library/ui/figma-mapping-manifest.json",
            "library/ui/port-verification.json",
            "library/ui/upstream.lock.json",
        ),
        "global_files": (
            "apps/bevy-explorer/src/play/package.json",
            "apps/bevy-explorer/src/play/pnpm-lock.yaml",
            "apps/bevy-explorer/src/play/pnpm-workspace.yaml",
            "apps/bevy-explorer/src/play/vitest",
            "apps/bevy-explorer/src/play/tsconfig",
            "apps/bevy-explorer/src/play/test/setup",
            "library/web-core/validate/",
            "flake.nix",
            "flake.lock",
            "tooling/vitest-select.py",
            "tooling/dev-ci.py",
            ".github/workflows/development.yml",
        ),
        "tests": [
            (("**/*.test.{ts,tsx}",), ("**/node_modules/**", "**/*.browser.test.ts")),
            (
                (
                    "../../../../library/ui/apps/hud/**/*.test.{ts,tsx}",
                    "../../../../library/explorer-core/**/*.test.{ts,tsx}",
                ),
                ("**/node_modules/**",),
            ),
            (
                ("shop/**/*.test.ts", "ui/apps/shop/checkout/**/*.test.ts"),
                ("**/node_modules/**",),
                "../../../../library",
            ),
            (("**/*.test.ts",), ("**/node_modules/**",), "../../../../library/web-core"),
        ],
        "max_select_ratio": 0.65,
    },
    "ui": {
        "cwd": "library/ui",
        "watch_dirs": (
            "library/ui/",
            "library/explorer-core/",
            "library/web-core/",
            "library/shop/",
            "library/catalyst-api/",
            ".claude/skills/implement-figma-design/",
            ".claude/skills/maintain-figma-library/",
            ".agents/",
        ),
        "global_files": (
            "library/ui/package.json",
            "library/ui/pnpm-lock.yaml",
            "library/ui/pnpm-workspace.yaml",
            "library/ui/vitest",
            "library/ui/tsconfig",
            "library/ui/test/setup",
            "library/ui/test/consumer-global-setup",
            "library/ui/apps/hud/test/setup",
            "library/ui/figma/test/global-setup",
            "library/ui/gallery/hudBuild",
            "library/ui/foundations/foundations.css",
            "flake.nix",
            "flake.lock",
            "tooling/vitest-select.py",
            ".github/workflows/ui-library.yml",
            ".github/workflows/ui-library-key-scan.yml",
            ".gitattributes",
        ),
        "tests": [
            (
                (
                    "figma/src/**/*.test.ts",
                    "figma/test/**/*.test.ts",
                    "figma/agent-kit/**/*.test.ts",
                    "figma/key-guard.test.ts",
                    "figma/lfs-prefetch.test.ts",
                    "figma/lock-digests.test.ts",
                    "figma/port-verification.test.ts",
                ),
                ("**/node_modules/**",),
            ),
            (("test/**/*.build.test.ts",), ("**/node_modules/**",)),
            (
                (
                    "components/**/*.test.tsx",
                    "apps/sites/**/*.test.{ts,tsx}",
                    "apps/shop/*.test.{ts,tsx}",
                    "apps/shop/preview/*.test.{ts,tsx}",
                    "apps/shop/store/*.test.{ts,tsx}",
                    "apps/shop/names/*.test.{ts,tsx}",
                    "apps/shop/holiday/*.test.{ts,tsx}",
                    "foundations/**/*.test.ts",
                    "test/**/*.test.{ts,tsx}",
                    "figma/review/test/**/*.dom.test.tsx",
                    "gallery/test/**/*.test.{ts,tsx}",
                ),
                ("test/**/*.build.test.ts", "test/consumer/**", "gallery/test/hud/**"),
            ),
            (
                ("apps/hud/**/*.test.{ts,tsx}", "gallery/test/hud/**/*.test.{ts,tsx}"),
                ("apps/hud/test/hosted/**",),
            ),
        ],
        # The consumer project: each test builds the library and checks the output in Chromium, naming its
        # fixture only as a string. They run whenever the library's runtime code changed (UI_BUILD_INPUTS).
        "build_tests": "library/ui/test/",
        # Non-code Figma ledgers read only by library/ui/figma/ tests, never by browser components or
        # Chromium build tests.
        "scoped_non_code": {
            "library/ui/figma-mapping-manifest.json": ("library/ui/figma/",),
            "library/ui/port-verification.json": ("library/ui/figma/",),
        },
        "max_select_ratio": 0.65,
    },
}

# Changes that reach the production build of library/ui: everything in its scope except the Figma tooling
# (whose review scripts the build tests import, so they stay in).
UI_BUILD_TOOLING = (
    "library/ui/figma/",
    "library/ui/figma-mapping-manifest.json",
    "library/ui/port-verification.json",
    ".claude/",
    ".agents/",
)
UI_BUILD_KEEP = ("library/ui/figma/review/",)

# Relative and workspace imports that resolve to no scanned file on purpose: (importer regex, specifier
# prefix). An unresolved import in scope outside this list makes the selection fail open, because the edge
# it stands for is unknown; tooling/tests/test_vitest_select.py fails on a new one.
UNRESOLVED_ALLOWED = tuple((re.compile(importer), spec) for importer, spec in (
    # React Router generates the route types at build time.
    (r"apps/sites/src/", "./+types/"),
    # Code generators and the tests that feed them write import statements as text.
    (r"apps/sites/scripts/telemetry-catalog\.mts$", "./events/"),
    (r"library/ui/figma/src/generators/[^/]+\.ts$", ""),
    (r"library/ui/figma/src/install-components\.ts$", ""),
    (r"library/ui/figma/.*(?:\.test\.ts|/test-fixtures\.ts)$", ""),
    # Import lines the boundary test checks as strings.
    (r"apps/bevy-explorer/src/play/test/shopUiBoundary\.test\.ts$", ""),
))

# Files that name paths outside a suite's scope, as a test that reads them from disk does
# (services/catalyst/tests/fixtures/shop/…, services/catalyst/comms/src/gatekeeper/reports.rs).
RE_REPO_PATH = re.compile(
    rb"(?:services|rendering|tooling|docs|infra|schemas|apps|library)/[A-Za-z0-9_.@+/-]*[A-Za-z0-9_@+-]"
)
RE_RELATIVE_LITERAL = re.compile(rb"""['"`]((?:\.\./)+[A-Za-z0-9_.@+/-]*[A-Za-z0-9_@+-])['"`]""")
REPO_PATH_BOUNDARY = frozenset(b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.@-")
ASSET_EXTS = frozenset((
    ".svg", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif", ".ico", ".woff", ".woff2", ".ttf", ".otf",
    ".json", ".md", ".mdx", ".txt", ".html", ".wasm", ".glb", ".gltf", ".mp3", ".mp4", ".wav", ".ogg",
    ".webm", ".yaml", ".yml", ".csv", ".riv", ".hdr", ".ktx2", ".bin", ".vert", ".frag", ".glsl", ".wgsl",
))


def _glob_regex(pattern):
    """Translate a Vitest (picomatch) glob into a regex over a normalized relative path."""
    out, i = [], 0
    while i < len(pattern):
        c = pattern[i]
        if pattern.startswith("**/", i):
            out.append("(?:.*/)?")
            i += 3
            continue
        if pattern.startswith("/**", i) and i + 3 == len(pattern):
            out.append("/.*")
            i += 3
            continue
        if c == "*":
            out.append("[^/]*")
        elif c == "?" and pattern.startswith("(", i + 1):
            j = pattern.index(")", i)
            out.append("(?:" + "|".join(re.escape(x) for x in pattern[i + 2:j].split("|")) + ")?")
            i = j + 1
            continue
        elif c == "?":
            out.append("[^/]")
        elif c == "[":
            j = pattern.index("]", i)
            out.append(pattern[i:j + 1])
            i = j + 1
            continue
        elif c == "{":
            j = pattern.index("}", i)
            out.append("(?:" + "|".join(re.escape(x) for x in pattern[i + 1:j].split(",")) + ")")
            i = j + 1
            continue
        else:
            out.append(re.escape(c))
        i += 1
    return re.compile("".join(out) + r"\Z")


def _compile_suite_tests():
    compiled = {}
    for name, cfg in SUITES.items():
        projects = []
        for includes, excludes, *project_dir in cfg["tests"]:
            base = f"{cfg['cwd']}/{project_dir[0]}" if project_dir else cfg["cwd"]
            inc = [os.path.normpath(f"{base}/{g}").replace(os.sep, "/") for g in includes]
            exc = [os.path.normpath(f"{base}/{g}").replace(os.sep, "/") for g in excludes]
            projects.append(([_glob_regex(g) for g in inc], [_glob_regex(g) for g in exc]))
        compiled[name] = projects
    return compiled


SUITE_TESTS = _compile_suite_tests()

# Single-pass comment stripper (lexical order so `/*` inside `//` does not eat code).
RE_COMMENTS = re.compile(r"/\*.*?\*/|(?<!:)//[^\n]*", re.S)
RE_COMMENTS_B = re.compile(rb"/\*.*?\*/|(?<!:)//[^\n]*", re.S)
RE_CSS_COMMENTS_B = re.compile(rb"/\*.*?\*/", re.S)
RE_CSS_DEP = re.compile(
    rb"""(?:@import\s+(?:url\(\s*)?|composes\s*:[^;]*\bfrom\s+)['"]([^'"]+)['"]""",
    re.S,
)
RE_EXPORT_NAMED = re.compile(r"\bexport\s+(?:type\s+)?\{([^}]*)\}\s+from\s+['\"]([^'\"]+)['\"]", re.S)
RE_EXPORT_STAR = re.compile(r"\bexport\s+(?:type\s+)?\*\s+(?:as\s+(\w+)\s+)?from\s+['\"]([^'\"]+)['\"]")
RE_FS_OR_DYNAMIC = re.compile(
    r"\b(?:readFileSync|readFile|readdirSync|readdir|existsSync|statSync|createReadStream|globSync|"
    r"import\.meta\.glob|execFileSync|execFile|execSync|spawnSync)\b"
)
RE_CHILD_PROCESS_CALL = re.compile(r"\b(?:spawn|fork)\s*\(")
RE_DYNAMIC_IMPORT_VAR = re.compile(r"(?<!\.)\bimport\s*\(\s*(?!['\"])")

# Single-pass bytes scanner: skips comments and single/double-quoted string literals so `/*` or
# `//` inside strings cannot mask subsequent imports. Word boundaries before `export`/`import`
# are checked in Python only on matches.
RE_SCAN = re.compile(
    rb"/\*.*?\*/"
    rb"|(?<!:)//[^\n]*"
    rb"|'(?:\\.|[^'\\\n])*'"
    rb'|"(?:\\.|[^"\\\n])*"'
    rb"|export\s+(?:"
        rb"(?:type\s+)?\{(?P<en_b>[^}]*)\}\s+from\s+['\"](?P<en_s>[^'\"]+)['\"]"
        rb"|(?:type\s+)?\*\s+(?:as\s+(?P<es_a>\w+)\s+)?from\s+['\"](?P<es_s>[^'\"]+)['\"]"
        rb"|(?:declare\s+)?(?P<ed_def>default\s+)?(?:abstract\s+)?(?:async\s+)?"
        rb"(?:function\*?|const|let|var|class|interface|type|enum)\s+(?P<ed_n>\w+)"
        rb"|(?:type\s+)?\{(?P<el_b>[^}]*)\}(?!\s*from)"
        rb"|(?P<ed_only>default)\b"
    rb")"
    rb"|import(?:"
        rb"\s+(?:"
            rb"(?:type\s+)?(?:(?P<in_def>\w+)\s*,\s*)?\{(?P<in_b>[^}]*)\}\s+from\s+['\"](?P<in_s>[^'\"]+)['\"]"
            rb"|(?:type\s+)?(?P<id_n>\w+)\s+from\s+['\"](?P<id_s>[^'\"]+)['\"]"
            rb"|(?:type\s+)?\*\s+as\s+\w+\s+from\s+['\"](?P<ins_s>[^'\"]+)['\"]"
            rb"|['\"](?P<ise_s>[^'\"]+)['\"]"
            rb"|[^'\"\n;]*?\s+from\s+['\"](?P<ia_s>[^'\"]+)['\"]"
        rb")"
        rb"|\s*\(\s*['\"](?P<idyn_s>[^'\"]+)['\"]\s*\)"
    rb")",
    re.S,
)


def is_suite_test(suite, rel):
    if suite not in SUITE_TESTS:
        raise ValueError(f"unknown suite: {suite}")
    if ".test." not in rel and ".spec." not in rel:
        return False
    for includes, excludes in SUITE_TESTS[suite]:
        if any(r.match(rel) for r in includes) and not any(r.match(rel) for r in excludes):
            return True
    return False


def collect_files(root):
    all_files = set()
    root_str = str(root)
    prefix_len = len(root_str) + 1
    normalize = os.sep != "/"
    for sd in SCAN_DIRS:
        base = f"{root_str}/{sd}"
        if not os.path.isdir(base):
            continue
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = [d for d in dirnames if d not in PRUNE_DIRS]
            rel_dir = dirpath[prefix_len:]
            if normalize:
                rel_dir = rel_dir.replace(os.sep, "/")
            for fn in filenames:
                if fn.endswith(CODE_EXTS):
                    all_files.add(f"{rel_dir}/{fn}" if rel_dir else fn)
    return all_files


def _resolve_candidate(cand, all_files):
    if cand in all_files:
        return cand
    for ext in RESOLVE_EXTS:
        hit = cand + ext
        if hit in all_files:
            return hit
    if cand.endswith(".js") or cand.endswith(".mjs"):
        stem = cand.rsplit(".", 1)[0]
        for ext in JS_TO_TS_EXTS:
            hit = stem + ext
            if hit in all_files:
                return hit
    return None


# `@dcl/one-ui` subpaths that package.json exports and the Vitest configs alias to another file.
ONE_UI_EXPORTS = {
    "foundations.css": "library/ui/foundations/foundations.css",
    "text-styles.module.css": "library/ui/foundations/typography/text-styles.module.css",
    "apps/shop/preview": "library/ui/apps/shop/preview.ts",
}


def _alias_candidate(spec, suite=None):
    """The repo path an aliased specifier names, as the suite's Vitest config maps it."""
    if spec == "@dcl/one-ui":
        return "library/ui/index.ts"
    if spec.startswith("@dcl/one-ui/"):
        sub = spec[12:]
        return ONE_UI_EXPORTS.get(sub, "library/ui/" + sub)
    if spec.startswith("@/"):
        return "apps/sites/src/" + spec[2:]
    if spec == "@hud-host":
        # library/ui's `hud` project aliases the library's own test host (gallery/hudBuild.ts); the
        # /play and Sites configs alias the /play host.
        return "library/ui/apps/hud/test/host.ts" if suite == "ui" else "apps/bevy-explorer/src/play/host.ts"
    if spec == "@hud" or spec.startswith("@hud/"):
        return "library/ui/apps/hud" + spec[4:]
    if spec == "@shop-host":
        return "apps/bevy-explorer/src/play/shopHost.ts"
    if spec == "@shop" or spec.startswith("@shop/"):
        return "library/shop" + spec[5:]
    if spec == "@web-core" or spec.startswith("@web-core/"):
        return "library/web-core" + spec[9:]
    if spec == "@explorer-core" or spec.startswith("@explorer-core/"):
        return "library/explorer-core" + spec[14:]
    if spec == "@catalyst-api" or spec.startswith("@catalyst-api/"):
        return "library/catalyst-api" + spec[13:]
    if spec == "@dcl/hashing":
        return "library/hashing/src/index.ts"
    if spec.startswith("@dcl/hashing/"):
        return "library/hashing/src/" + spec[13:]
    if spec == "@play/shop/api":
        return "apps/bevy-explorer/src/play/shop/api/index.ts"
    if spec.startswith("@play/"):
        return "apps/bevy-explorer/src/play/" + spec[6:]
    if spec == "dcl-validate-impl":
        return "library/web-core/validate/checked.ts"
    return None


def strip_comments(text):
    if "/*" in text or "//" in text:
        return RE_COMMENTS.sub("", text)
    return text


def parse_brace_names(body):
    if "/*" in body or "//" in body:
        body = strip_comments(body)
    pairs = []
    for part in body.split(","):
        part = part.strip()
        if not part:
            continue
        if part.startswith("type ") or part.startswith("type\t"):
            part = part[5:].lstrip()
            if not part:
                continue
        if " as " in part:
            orig, alias = part.split(" as ", 1)
            orig, alias = orig.strip(), alias.strip()
            if orig and alias:
                pairs.append((orig, alias))
        else:
            pairs.append((part, part))
    return pairs


def build_graph(root, suite):
    all_files = collect_files(root)
    barrel_named = {}  # barrel -> {exported_alias: (target, orig_name)}
    barrel_stars = collections.defaultdict(list)  # barrel -> [target]
    direct_exports = collections.defaultdict(set)  # file -> set of directly exported symbols
    star_forwards = collections.defaultdict(list)  # any file -> [target] for `export * from`
    file_imports = collections.defaultdict(list)  # non-barrel file -> [(target, set_of_syms | None)]
    dynamic_tests = set()  # tests that read files via fs/spawn/glob
    unresolved = set()  # (importer, specifier) of relative or workspace imports that name no scanned file
    # Repo paths outside the import graph that scanned files name. Code of a test that reads files, globs or
    # spawns, and the relative paths of any file that does, cover the whole subtree they name (a fixture
    # folder); everything else (comments, helper strings) names only that exact file, so prose that mentions
    # services/catalyst does not cover the whole backend. Only the suite's own files (under its watch_dirs)
    # count: a Sites test that names a Sites folder is no input of library/ui.
    references_tree = set()
    references_exact = set()
    reference_scope = SUITES[suite]["watch_dirs"]

    abs_cache = {}
    rel_cache = {}
    normalize = os.sep != "/"
    root_str = str(root)
    word_bytes = WORD_BYTES
    scan_finditer = RE_SCAN.finditer

    def is_asset(spec):
        return os.path.splitext(spec)[1].lower() in ASSET_EXTS

    def resolve(base_dir, spec_bytes):
        if not spec_bytes:
            return None
        if 63 in spec_bytes or 35 in spec_bytes:  # '?', '#'
            spec_bytes = spec_bytes.split(b"?", 1)[0].split(b"#", 1)[0]
            if not spec_bytes:
                return None
        b0 = spec_bytes[0]
        if b0 == 46:  # '.'
            key = (base_dir, spec_bytes)
            if key in rel_cache:
                res = rel_cache[key]
            else:
                spec = spec_bytes.decode("utf-8", "replace")
                cand = os.path.normpath(f"{base_dir}/{spec}" if base_dir else spec)
                if normalize:
                    cand = cand.replace(os.sep, "/")
                res = _resolve_candidate(cand, all_files)
                if res is None and (is_asset(spec) or not _under(cand + "/", SCAN_PREFIXES)):
                    # Outside the scanned tree (rendering/…/driver.mjs): a change there is caught as a
                    # referenced path instead of an edge.
                    if not is_asset(spec) and _under(cur[0], reference_scope):
                        references_tree.add(cand)
                    res = False
                rel_cache[key] = res
            if res is None:
                unresolved.add((cur[0], spec_bytes.decode("utf-8", "replace")))
            return res or None
        if b0 != 64 and spec_bytes != b"dcl-validate-impl":  # '@'
            return None
        if spec_bytes in abs_cache:
            res = abs_cache[spec_bytes]
        else:
            spec = spec_bytes.decode("utf-8", "replace")
            cand = _alias_candidate(spec, suite)
            # Package imports (`@noble/hashes`, `@testing-library/react`) are not workspace aliases.
            res = (_resolve_candidate(cand, all_files) or (False if is_asset(spec) else None)) if cand else False
            abs_cache[spec_bytes] = res
        if res is None:
            unresolved.add((cur[0], spec_bytes.decode("utf-8", "replace")))
        return res or None

    package_paths = {}

    def package_relative(f, ref):
        # `apps/sites/assets` in library/ui names library/ui/apps/sites/assets, not the Sites app.
        package = next((d for d in SCAN_DIRS if f.startswith(d + "/")), "")
        key = (package, ref)
        if key not in package_paths:
            package_paths[key] = bool(package) and os.path.exists(f"{root_str}/{package}/{ref}")
        return package_paths[key]

    def repo_paths(text, refs):
        for m in RE_REPO_PATH.finditer(text):
            pos = m.start()
            if pos and text[pos - 1] in REPO_PATH_BOUNDARY:
                continue
            # A subpath inside a URL or longer identifier (`blob/main/docs/development.md`) is not a
            # repo-root path; `../services/...` and `'/services/...'` are kept.
            if pos >= 2 and text[pos - 1] == 47 and text[pos - 2] in word_bytes:
                continue
            ref = m.group().decode("utf-8", "replace")
            if package_relative(cur[0], ref):
                continue
            # A top-level folder or package (`apps/sites`, `library/ui`) in a test's messages is prose, not
            # a fixture folder: it names only itself.
            target = refs if ref.count("/") >= 2 else references_exact
            target.add(ref)
            # A sentence-ending period is not part of a file name.
            target.add(ref.rstrip("."))

    def add_references(data, base_dir, reads_files):
        stripped_b = RE_COMMENTS_B.sub(b"", data)
        repo_paths(stripped_b, references_exact)
        if reads_files:
            repo_paths(stripped_b, references_tree)
            for m in RE_RELATIVE_LITERAL.finditer(stripped_b):
                ref = os.path.normpath(f"{base_dir}/{m.group(1).decode('utf-8', 'replace')}")
                if normalize:
                    ref = ref.replace(os.sep, "/")
                if not ref.startswith(".."):
                    references_tree.add(ref)

    cur = [None]
    dynamic_sources = set()

    for f in all_files:
        cur[0] = f
        base_dir = f.rsplit("/", 1)[0] if "/" in f else ""
        if f.endswith(".css"):
            with open(f"{root_str}/{f}", "rb") as fh:
                data = fh.read()
            if b"@import" in data or b"composes" in data:
                css_clean = RE_CSS_COMMENTS_B.sub(b"", data)
                css_targets = set()
                for m in RE_CSS_DEP.finditer(css_clean):
                    tgt = resolve(base_dir, m.group(1))
                    if tgt:
                        css_targets.add(tgt)
                if css_targets:
                    imps = file_imports[f]
                    for tgt in css_targets:
                        imps.append((tgt, None))
            continue
        if not f.endswith(SCRIPT_EXTS):
            continue
        with open(f"{root_str}/{f}", "rb") as fh:
            data = fh.read()

        reads_files = False
        stripped_text = None
        if (
            b"readFile" in data
            or b"readdir" in data
            or b"existsSync" in data
            or b"statSync" in data
            or b"createReadStream" in data
            or b"globSync" in data
            or b"import.meta.glob" in data
            or b"execFile" in data
            or b"execSync" in data
            or b"spawnSync" in data
        ):
            stripped_text = strip_comments(data.decode("utf-8", "replace"))
            if RE_FS_OR_DYNAMIC.search(stripped_text):
                reads_files = True
                dynamic_sources.add(f)
        if not reads_files and b"child_process" in data and (b"spawn" in data or b"fork" in data):
            if stripped_text is None:
                stripped_text = strip_comments(data.decode("utf-8", "replace"))
            if RE_CHILD_PROCESS_CALL.search(stripped_text):
                reads_files = True
                dynamic_sources.add(f)
        if not reads_files and b"import" in data and b"(" in data:
            if stripped_text is None:
                stripped_text = strip_comments(data.decode("utf-8", "replace"))
            if RE_DYNAMIC_IMPORT_VAR.search(stripped_text):
                dynamic_sources.add(f)
        if _under(f, reference_scope):
            add_references(data, base_dir, reads_files)

        if b"import" not in data and b"export" not in data:
            continue

        reexp_named = {}
        reexp_stars = []
        reexp_targets = []
        named_targets = collections.defaultdict(set)
        wildcard_targets = set()
        any_targets = []
        d_exp = direct_exports[f]

        for m in scan_finditer(data):
            lg = m.lastgroup
            if lg is None:
                continue  # comment
            pos = m.start()
            if pos and data[pos - 1] in word_bytes:
                continue
            if lg == "in_s":
                tgt = resolve(base_dir, m.group("in_s"))
                if tgt:
                    syms = named_targets[tgt]
                    if m.group("in_def"):
                        syms.add("default")
                    for orig, _ in parse_brace_names(m.group("in_b").decode("utf-8", "replace")):
                        syms.add(orig)
            elif lg == "id_s":
                tgt = resolve(base_dir, m.group("id_s"))
                if tgt:
                    named_targets[tgt].add("default")
            elif lg == "ins_s":
                tgt = resolve(base_dir, m.group("ins_s"))
                if tgt:
                    wildcard_targets.add(tgt)
            elif lg == "idyn_s":
                tgt = resolve(base_dir, m.group("idyn_s"))
                if tgt:
                    wildcard_targets.add(tgt)
            elif lg == "ise_s":
                tgt = resolve(base_dir, m.group("ise_s"))
                if tgt:
                    any_targets.append(tgt)
            elif lg == "ia_s":
                tgt = resolve(base_dir, m.group("ia_s"))
                if tgt:
                    any_targets.append(tgt)
            elif lg == "ed_n":
                d_exp.add(m.group("ed_n").decode("utf-8", "replace"))
                if m.group("ed_def"):
                    d_exp.add("default")
            elif lg == "ed_only":
                d_exp.add("default")
            elif lg == "el_b":
                for _, alias in parse_brace_names(m.group("el_b").decode("utf-8", "replace")):
                    d_exp.add(alias)
            elif lg == "en_s":
                tgt = resolve(base_dir, m.group("en_s"))
                if tgt:
                    reexp_targets.append(tgt)
                    for orig, alias in parse_brace_names(m.group("en_b").decode("utf-8", "replace")):
                        reexp_named[alias] = (tgt, orig)
                        d_exp.add(alias)
            elif lg == "es_s":
                tgt = resolve(base_dir, m.group("es_s"))
                if tgt:
                    reexp_targets.append(tgt)
                    alias_b = m.group("es_a")
                    if alias_b:
                        alias = alias_b.decode("utf-8", "replace")
                        reexp_named[alias] = (tgt, "*")
                        d_exp.add(alias)
                    else:
                        reexp_stars.append(tgt)
                        star_forwards[f].append(tgt)

        # Pure re-export barrel: only verify files that have re-exports and no other declarations.
        if (reexp_named or reexp_stars) and not (d_exp - set(reexp_named)):
            stripped = strip_comments(data.decode("utf-8", "replace"))
            rem = RE_EXPORT_STAR.sub("", RE_EXPORT_NAMED.sub("", stripped))
            if not rem.strip(" \t\r\n;"):
                barrel_named[f] = reexp_named
                barrel_stars[f] = reexp_stars
                continue

        for tgt in any_targets:
            if tgt not in named_targets:
                wildcard_targets.add(tgt)
        for tgt in reexp_targets:
            if tgt not in named_targets:
                wildcard_targets.add(tgt)

        if named_targets or wildcard_targets:
            imps = file_imports[f]
            for tgt, syms in named_targets.items():
                imps.append((tgt, None if tgt in wildcard_targets else syms))
            for tgt in wildcard_targets:
                if tgt not in named_targets:
                    imps.append((tgt, None))

    # Transitive export set for any module (needed when a pure barrel does `export *` from a non-barrel).
    exports_cache = {}

    def all_exports(mod, visiting=None):
        if mod in exports_cache:
            return exports_cache[mod]
        if visiting is None:
            visiting = set()
        if mod in visiting:
            return set()
        visiting.add(mod)
        out = set(direct_exports.get(mod, ()))
        for st in star_forwards.get(mod, ()):
            out |= all_exports(st, visiting)
        exports_cache[mod] = out
        return out

    leaves_cache = {}

    def barrel_all_leaves(b, visiting=None):
        if b in leaves_cache:
            return leaves_cache[b]
        if visiting is None:
            visiting = set()
        if b in visiting:
            return set()
        visiting.add(b)
        if b not in barrel_named:
            return {b}
        out = {b}
        for tgt, _ in barrel_named[b].values():
            out |= barrel_all_leaves(tgt, visiting)
        for st in barrel_stars[b]:
            out |= barrel_all_leaves(st, visiting)
        leaves_cache[b] = out
        return out

    sym_cache = {}

    def resolve_barrel_symbol(b, sym, visiting=None):
        if visiting is None and (b, sym) in sym_cache:
            return sym_cache[(b, sym)]
        if visiting is None:
            visiting = set()
        if b in visiting:
            return set()
        visiting.add(b)
        if b not in barrel_named:
            return {b}
        if sym in barrel_named[b]:
            tgt, orig = barrel_named[b][sym]
            if orig == "*":
                res = barrel_all_leaves(tgt)
            else:
                res = resolve_barrel_symbol(tgt, orig, visiting) if tgt in barrel_named else {tgt}
        else:
            hits = set()
            for st in barrel_stars[b]:
                if st in barrel_named:
                    sub = resolve_barrel_symbol(st, sym, visiting.copy())
                    if sub and sub != barrel_all_leaves(st):
                        hits |= sub
                    elif sym in all_exports(st):
                        hits |= sub
                elif sym in all_exports(st):
                    hits.add(st)
            res = hits if hits else barrel_all_leaves(b)
        if len(visiting) == 1:
            sym_cache[(b, sym)] = res
        return res

    rdep = collections.defaultdict(set)
    fdep = collections.defaultdict(set)
    for f, imps in file_imports.items():
        for tgt, syms in imps:
            if tgt in barrel_named:
                if syms is None:
                    for leaf in barrel_all_leaves(tgt):
                        rdep[leaf].add(f)
                        fdep[f].add(leaf)
                else:
                    for s in syms:
                        for leaf in resolve_barrel_symbol(tgt, s):
                            rdep[leaf].add(f)
                            fdep[f].add(leaf)
                rdep[tgt].add(f)
                fdep[f].add(tgt)
            else:
                rdep[tgt].add(f)
                fdep[f].add(tgt)

    # Propagate dynamic fs/glob/spawn/import(expr) usage transitively from imported helpers to any
    # test that reaches them through the import graph.
    dyn_vis, dyn_todo = set(dynamic_sources), list(dynamic_sources)
    while dyn_todo:
        u = dyn_todo.pop()
        for v in rdep[u]:
            if v not in dyn_vis:
                dyn_vis.add(v)
                dyn_todo.append(v)
    dynamic_tests.update(f for f in dyn_vis if is_suite_test(suite, f))

    return Graph(all_files, rdep, fdep, dynamic_tests, unresolved, references_tree, references_exact)


Graph = collections.namedtuple(
    "Graph", "all_files rdep fdep dynamic_tests unresolved references_tree references_exact"
)


def unresolved_outside_allowlist(graph):
    return sorted(
        (f, spec) for f, spec in graph.unresolved
        if not any(fp.match(f) and spec.startswith(sp) for fp, sp in UNRESOLVED_ALLOWED)
    )


def git_changed_files(root, base, head):
    ref = base or "HEAD^1"
    out = subprocess.check_output(
        ["git", "diff", "--name-status", "--no-renames", "-z", ref, head, "--"],
        cwd=root, text=True, timeout=60,
    )
    tokens = [t for t in out.split("\0") if t]
    changed, deleted = [], []
    i = 0
    while i + 1 < len(tokens):
        status, path = tokens[i], tokens[i + 1]
        i += 2
        changed.append(path)
        if status.startswith("D"):
            deleted.append(path)
    return changed, deleted


def _under(path, prefixes):
    return any(path.startswith(p) for p in prefixes)


def _referenced(path, graph):
    """Whether a scanned file names this path, or a file that reads files names one of its folders."""
    if path in graph.references_exact:
        return True
    parts = path.split("/")
    if any("/".join(parts[:i]) in graph.references_tree for i in range(2, len(parts) + 1)):
        return True
    # An extensionless import (`…/driver` for driver.mjs) names the file without its extension.
    return os.path.splitext(path)[0] in graph.references_tree


def select_tests(suite, changed, deleted=(), root=ROOT, event="pull_request", full_label=False, graph=None):
    cfg = SUITES[suite]
    if event not in ("pull_request", "local"):
        return {"mode": "full", "reason": f"{event} event runs the full suite", "tests": []}
    if full_label:
        return {"mode": "full", "reason": "ci:full-tests label requested full suite", "tests": []}
    if not changed:
        return {"mode": "full", "reason": "no changed files to compare", "tests": []}

    # Global inputs (lockfiles, the toolchain, configs, this selector, the workflow) mostly live outside the
    # watched folders: check every changed path.
    for p in changed:
        if _under(p, cfg["global_files"]):
            return {"mode": "full", "reason": f"global {suite} input changed: {p}", "tests": []}

    ignore_files = frozenset(cfg.get("ignore_files", ()))
    scoped_non_code = cfg.get("scoped_non_code", {})

    relevant = [p for p in changed if _under(p, cfg["watch_dirs"]) and p not in ignore_files]
    outside = [p for p in changed if p not in relevant and p not in ignore_files]

    for p in deleted:
        if _under(p, cfg["watch_dirs"]) and p not in ignore_files:
            return {"mode": "full", "reason": f"deleted file in {suite} scope: {p}", "tests": []}

    # Non-JS/TS/CSS files (JSON fixtures, assets, fonts, schemas, Markdown tests read) fail open
    # conservatively unless explicitly scoped to a subset of tests.
    scoped_test_prefixes = []
    code_relevant = []
    for p in relevant:
        if p in scoped_non_code:
            scoped_test_prefixes.extend(scoped_non_code[p])
        elif not p.endswith(CODE_EXTS):
            return {"mode": "full", "reason": f"non-code input changed: {p}", "tests": []}
        else:
            code_relevant.append(p)

    if graph is None:
        graph = build_graph(root, suite)

    # A path outside the scope that a scanned file names (a backend source or fixture a test reads, as
    # dev-ci.py's frontend_backend_references finds them) is an input no import edge records.
    for p in outside:
        if _referenced(p, graph):
            return {"mode": "full", "reason": f"{suite} sources name changed input {p}", "tests": []}
    if not relevant:
        return {"mode": "none", "reason": f"no watched inputs changed for {suite}", "tests": []}

    all_files, rdep = graph.all_files, graph.rdep
    # Any module transitively imported by a global or setup file (e.g. setup.ts -> profileStore.ts,
    # foundations.css -> @import colors.css) runs for every test and must fail open to full.
    global_vis = {f for f in all_files if _under(f, cfg["global_files"])}
    global_todo = list(global_vis)
    while global_todo:
        u = global_todo.pop()
        for v in graph.fdep[u]:
            if v not in global_vis:
                global_vis.add(v)
                global_todo.append(v)
    for p in changed:
        if p in global_vis:
            return {"mode": "full", "reason": f"global/setup {suite} dependency changed: {p}", "tests": []}

    suite_tests = sorted(f for f in all_files if is_suite_test(suite, f))

    missing = [p for p in code_relevant if p not in all_files]
    if missing:
        return {"mode": "full", "reason": f"changed file outside scanned graph: {missing[0]}", "tests": []}

    unknown = [u for u in unresolved_outside_allowlist(graph) if _under(u[0], cfg["watch_dirs"])]
    if unknown:
        f, spec = unknown[0]
        return {
            "mode": "full",
            "reason": f"unresolved import {spec!r} in {f} (map it in vitest-select.py or allow it in UNRESOLVED_ALLOWED)",
            "tests": [],
        }

    vis, todo = set(code_relevant), list(code_relevant)
    while todo:
        u = todo.pop()
        for v in rdep[u]:
            if v not in vis:
                vis.add(v)
                todo.append(v)

    selected = {f for f in vis if is_suite_test(suite, f)}
    if scoped_test_prefixes:
        selected.update(f for f in suite_tests if _under(f, tuple(scoped_test_prefixes)))

    # The import graph cannot see what fs/glob/spawn-based tests read: any code change in scope runs
    # all of them (scoped-only ledger changes stay restricted to their declared test prefixes).
    # library/ui's build tests follow their own rule below instead, so Figma tooling edits stay off Chromium.
    build_prefix = cfg.get("build_tests")
    if code_relevant:
        for dt in graph.dynamic_tests:
            if not is_suite_test(suite, dt):
                continue
            if build_prefix and dt.startswith(build_prefix) and dt.endswith(".build.test.ts"):
                continue
            selected.add(dt)

    if build_prefix and any(
        not _under(p, UI_BUILD_TOOLING) or _under(p, UI_BUILD_KEEP) for p in relevant
    ):
        selected.update(
            f for f in suite_tests if f.startswith(build_prefix) and f.endswith(".build.test.ts")
        )

    if not selected:
        return {"mode": "none", "reason": f"0 of {len(suite_tests)} {suite} tests affected", "tests": []}

    if suite_tests and (len(selected) / len(suite_tests)) > cfg["max_select_ratio"]:
        return {
            "mode": "full",
            "reason": f"{len(selected)}/{len(suite_tests)} tests affected (> {int(cfg['max_select_ratio']*100)}%); running full suite",
            "tests": [],
        }

    cwd = root / cfg["cwd"]
    rel_tests = sorted(os.path.relpath(root / f, cwd).replace(os.sep, "/") for f in selected)
    return {
        "mode": "selected",
        "reason": f"selected {len(rel_tests)} of {len(suite_tests)} {suite} test files",
        "tests": rel_tests,
        "total": len(suite_tests),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="cmd", required=True)
    for name in ("plan", "run"):
        sp = sub.add_parser(name)
        sp.add_argument("--suite", required=True, choices=sorted(SUITES))
        sp.add_argument("--base", default=os.environ.get("BASE_SHA", ""))
        sp.add_argument("--head", default=os.environ.get("GITHUB_SHA", "HEAD"))
        sp.add_argument("--event", default=os.environ.get("GITHUB_EVENT_NAME", "local"))
        sp.add_argument("--full-label", action="store_true",
                        default=os.environ.get("CI_FULL_TESTS_LABEL") == "true")
        if name == "run":
            sp.add_argument("vitest_cmd", nargs=argparse.REMAINDER)

    args = parser.parse_args()
    try:
        if args.event not in ("pull_request", "local") or args.full_label:
            result = select_tests(args.suite, [], (), ROOT, args.event, args.full_label)
        else:
            changed, deleted = git_changed_files(ROOT, args.base, args.head)
            result = select_tests(args.suite, changed, deleted, ROOT, args.event, args.full_label)
    except Exception as exc:
        result = {"mode": "full", "reason": f"conservative fallback: {exc}", "tests": []}

    if args.cmd == "plan":
        print(json.dumps(result, indent=2))
        return

    cmd = list(args.vitest_cmd)
    if cmd and cmd[0] == "--":
        cmd = cmd[1:]
    if not cmd:
        sys.exit("vitest-select.py run requires -- <command...>")

    print(f"vitest-select ({args.suite}): mode={result['mode']} — {result['reason']}", flush=True)
    if result["mode"] == "none":
        return
    if result["mode"] == "selected":
        cmd = [*cmd, *result["tests"]]
    sys.exit(subprocess.call(cmd))


if __name__ == "__main__":
    main()
