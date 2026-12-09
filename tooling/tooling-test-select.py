#!/usr/bin/env python3
"""Select and run affected Python tooling tests for pull requests.

Builds a static dependency map from each `tooling/tests/test_*.py` module to:
  1. The `tooling/` modules and scripts it imports (via Python AST) or invokes (transitively).
  2. Existing repository files, directories, and glob-expanded paths referenced by the test
     module (and specific non-app-root paths referenced by its imported tooling scripts).

On pull requests, runs only the affected test modules (in parallel across `--jobs` workers).
Always fails open to running the full `tooling/tests` suite (also parallelized) outside pull
requests, when `ci:full-tests` is set, when a global build/dev input (`flake.nix`, `flake.lock`,
`tooling/tooling-test-select.py`, `tooling/tests/__init__.py`) changes, when a `tooling/` file
is deleted, or when an unmapped non-doc `tooling/` file changes.

  python3 tooling/tooling-test-select.py plan --base HEAD^1 --head HEAD
  python3 tooling/tooling-test-select.py run  --base HEAD^1 --head HEAD --jobs 4
"""
import argparse
import ast
import collections
import concurrent.futures
import fnmatch
import json
import os
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
PRUNE_DIRS = frozenset({"__pycache__", "node_modules", ".cache", "dist", ".git"})
TOOLING_EXTS = (".py", ".sh", ".tsv", ".sql")
GLOBAL_FILES = (
    "flake.nix",
    "flake.lock",
    "tooling/tooling-test-select.py",
    "tooling/tests/__init__.py",
)
# Broad monorepo app roots referenced as launcher/trigger constants by orchestrator scripts
# (e.g. dev.py, bevy-ci.py, ci-local.py): do not propagate these transitively from scripts to
# unrelated unit tests unless the test file itself references them directly.
BROAD_APP_ROOTS = frozenset({
    "apps/sites",
    "apps/bevy-explorer",
    "apps/creator-hub",
    "library/ui",
    "services/catalyst",
    "rendering/bevy-explorer",
})
# Tooling subtrees tested by structure.yml rather than tooling/tests.
JS_TOOLING_PREFIXES = (
    "tooling/shop-parity/",
    "tooling/shop-trade-journey/",
)
MAX_SELECT_RATIO = 0.75
TOP_LEVEL_REFS = frozenset({"Makefile", "flake.nix", "flake.lock", ".gitattributes", "schemas", "infra", "library"})

RE_QUOTED_PATH = re.compile(
    r"""['"]((?:\.github|\.cargo|\.claude|\.agents|apps|library|services|infra|tooling|schemas|docs|rendering)/[A-Za-z0-9_.*@+\-{}$/]+|Makefile|flake\.nix|flake\.lock|\.gitattributes)['"]"""
)
RE_QUOTED_FNAME = re.compile(r"""['"]([a-zA-Z0-9_.-]+\.(?:py|sh|tsv|json|toml|txt))['"]""")


def collect_tooling_files(root=ROOT):
    files = []
    base = root / "tooling"
    if not base.is_dir():
        return files
    root_str = str(root)
    prefix_len = len(root_str) + 1
    normalize = os.sep != "/"
    for dirpath, dirnames, filenames in os.walk(base):
        dirnames[:] = [d for d in dirnames if d not in PRUNE_DIRS]
        rel_dir = dirpath[prefix_len:]
        if normalize:
            rel_dir = rel_dir.replace(os.sep, "/")
        for fn in filenames:
            if fn.endswith(TOOLING_EXTS):
                files.append(f"{rel_dir}/{fn}")
    files.sort()
    return files


def _expand_repo_ref(raw, root, path_exists, deleted_set=()):
    """Resolve a quoted repo path or glob pattern into existing (or deleted) repo-relative paths."""
    cleaned = raw.rstrip(".,;:)'\"")
    if not cleaned:
        return []
    # Strip template placeholders (`{...}`, `$...`) first.
    cleaned = re.split(r"[{$]", cleaned, maxsplit=1)[0].rstrip("/")
    if not cleaned:
        return []
    # Expand glob patterns like `library/dcl-*` or `library/dcl-*/**` (skip broad `tooling/*` workflow filter constants).
    if any(ch in cleaned for ch in "*?["):
        if cleaned.startswith("tooling/"):
            return []
        hits = []
        glob_pat = cleaned[:-3] if cleaned.endswith("/**") else cleaned
        # Avoid runaway recursive `**` walks; expand single-level globs (including trailing `/**` dirs) or fall back to prefix dir.
        if "**" not in glob_pat:
            for match in sorted(root.glob(glob_pat)):
                try:
                    rel = match.relative_to(root).as_posix()
                except ValueError:
                    continue
                if rel:
                    hits.append(rel)
            for d in deleted_set:
                if fnmatch.fnmatch(d, cleaned) or fnmatch.fnmatch(d, glob_pat) or fnmatch.fnmatch(d, glob_pat + "/*"):
                    hits.append(d)
        if hits:
            return list(dict.fromkeys(hits))
        prefix = re.split(r"[*?\[]", cleaned, maxsplit=1)[0].rstrip("/")
        while prefix:
            if path_exists(prefix) and ("/" in prefix or prefix in TOP_LEVEL_REFS):
                return [prefix]
            if "/" not in prefix:
                break
            prefix = prefix.rsplit("/", 1)[0]
        return []
    if path_exists(cleaned):
        return [cleaned]
    return []


def _extract_python_imports(txt, rel_path, by_modname):
    """Extract imported tooling file paths via Python AST (handles multiline/parens/relative imports)."""
    try:
        tree = ast.parse(txt, filename=rel_path)
    except SyntaxError:
        return set()
    pkg_parts = rel_path[:-3].split("/")[:-1]
    refs = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                for cand in by_modname.get(alias.name, ()):
                    if cand != rel_path:
                        refs.add(cand)
        elif isinstance(node, ast.ImportFrom):
            mod = node.module or ""
            if node.level:
                base_parts = pkg_parts[: max(0, len(pkg_parts) - node.level + 1)]
                base_mod = ".".join([*base_parts, *([mod] if mod else [])])
            else:
                base_mod = mod
            if base_mod:
                for cand in by_modname.get(base_mod, ()):
                    if cand != rel_path:
                        refs.add(cand)
            for alias in node.names:
                if alias.name == "*":
                    continue
                full = f"{base_mod}.{alias.name}" if base_mod else alias.name
                for cand in by_modname.get(full, ()):
                    if cand != rel_path:
                        refs.add(cand)
    return refs


def is_tooling_test_file(rel):
    """Match unittest discover -s tooling/tests default pattern (`test*.py`) at any depth."""
    return rel.startswith("tooling/tests/") and os.path.basename(rel).startswith("test") and rel.endswith(".py")


def build_dependency_map(root=ROOT, deleted=()):
    """Return (test_files, test_deps) mapping each test module path -> (tooling_files, repo_prefixes)."""
    tooling_files = collect_tooling_files(root)
    tooling_set = set(tooling_files)
    test_files = [f for f in tooling_files if is_tooling_test_file(f)]
    deleted_set = frozenset(deleted)

    # Index all non-pruned files under tooling/ (including .json, .toml, .txt data files) by basename.
    by_filename = collections.defaultdict(set)
    by_modname = collections.defaultdict(set)
    tooling_base = root / "tooling"
    if tooling_base.is_dir():
        root_str = str(root)
        prefix_len = len(root_str) + 1
        normalize = os.sep != "/"
        for dirpath, dirnames, filenames in os.walk(tooling_base):
            dirnames[:] = [d for d in dirnames if d not in PRUNE_DIRS]
            rel_dir = dirpath[prefix_len:]
            if normalize:
                rel_dir = rel_dir.replace(os.sep, "/")
            for fn in filenames:
                if fn.endswith((".py", ".sh", ".tsv", ".json", ".toml", ".txt")):
                    by_filename[fn].add(f"{rel_dir}/{fn}")

    for f in tooling_files:
        if f.endswith(".py"):
            full_mod = f[:-3].replace("/", ".")
            by_modname[full_mod].add(f)
            if full_mod.endswith(".__init__"):
                by_modname[full_mod[:-len(".__init__")]].add(f)
            sub_mod = f[len("tooling/"):-3].replace("/", ".")
            by_modname[sub_mod].add(f)
            if sub_mod.endswith(".__init__"):
                by_modname[sub_mod[:-len(".__init__")]].add(f)
            if f.startswith("tooling/tests/"):
                by_modname[f[len("tooling/tests/"):-3].replace("/", ".")].add(f)

    exists_cache = {}
    isdir_cache = {}

    def path_exists(rel):
        if rel not in exists_cache:
            p = root / rel
            exists_cache[rel] = p.exists() or rel in deleted_set or any(d.startswith(rel + "/") for d in deleted_set)
            isdir_cache[rel] = p.is_dir()
        return exists_cache[rel]

    def is_dir_fn(rel):
        path_exists(rel)
        return isdir_cache[rel]

    tooling_refs = collections.defaultdict(set)
    repo_refs = collections.defaultdict(set)

    for f in tooling_files:
        txt = (root / f).read_text(encoding="utf-8", errors="replace")
        is_test = f.startswith("tooling/tests/")

        for m in RE_QUOTED_PATH.finditer(txt):
            for p in _expand_repo_ref(m.group(1), root, path_exists, deleted_set):
                if p in ("tooling", "tooling/tests"):
                    continue
                if p.startswith("tooling/"):
                    if p in tooling_set:
                        if p != f:
                            tooling_refs[f].add(p)
                    elif is_dir_fn(p):
                        for tf in tooling_files:
                            if tf.startswith(p + "/") and not tf.startswith("tooling/tests/"):
                                tooling_refs[f].add(tf)
                        repo_refs[f].add(p)
                    else:
                        # Non-code data files under tooling/ (.json, .toml, .txt)
                        repo_refs[f].add(p)
                elif "/" in p or p in TOP_LEVEL_REFS:
                    if is_test or p not in BROAD_APP_ROOTS:
                        repo_refs[f].add(p)

        for m in RE_QUOTED_FNAME.finditer(txt):
            for cand in by_filename.get(m.group(1), ()):
                if cand == f or cand.startswith("tooling/tests/test_"):
                    continue
                if cand in tooling_set:
                    tooling_refs[f].add(cand)
                else:
                    repo_refs[f].add(cand)

        if f.endswith(".py"):
            tooling_refs[f] |= _extract_python_imports(txt, f, by_modname)

    # Transitive closure per test file (includes tooling/tests/ helper modules and imported scripts)
    test_deps = {}
    for tf in test_files:
        vis = {tf}
        todo = [tf]
        rset = set()
        while todo:
            u = todo.pop()
            rset |= repo_refs.get(u, set())
            for v in tooling_refs.get(u, ()):
                if v not in vis:
                    vis.add(v)
                    todo.append(v)
        # Dynamic / cross-file dependencies not expressible as a single literal path in source.
        if tf in ("tooling/tests/test_migration.py", "tooling/tests/test_camera_migration.py"):
            rset.add("schemas")
            rset.add("tooling/migration/sources")
        elif tf == "tooling/tests/test_dev_workflow.py":
            rset.add(".github/workflows")
            rset.add(".github/actions")
        elif tf == "tooling/tests/test_upstream_drift.py":
            rset.add("rendering/bevy-explorer/patches")
        elif tf == "tooling/tests/test_social_service_parity.py":
            rset.add("services/catalyst/social")
            rset.add("services/catalyst/tests/fixtures/conformance/social")
        elif tf == "tooling/tests/test_dev_ci.py":
            rset.add("library")
        test_deps[tf] = (vis, rset)

    return test_files, test_deps


def _path_matches(changed_path, dep_files, dep_prefixes):
    if changed_path in dep_files:
        return True
    for p in dep_prefixes:
        if changed_path == p or changed_path.startswith(p + "/") or p.startswith(changed_path + "/"):
            return True
    return False


def git_changed_files(root, base, head, event="pull_request"):
    ref = base
    if not ref:
        if event == "local":
            try:
                ref = subprocess.check_output(
                    ["git", "merge-base", head, "origin/main"],
                    cwd=root, text=True, stderr=subprocess.PIPE, timeout=30,
                ).strip()
            except subprocess.CalledProcessError:
                ref = "HEAD^1"
        else:
            ref = "HEAD^1"
    out = subprocess.check_output(
        ["git", "-c", "color.ui=false", "diff", "--no-color", "--name-status", "--no-renames", "-z", ref, head, "--"],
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


def select_tooling_tests(changed, deleted=(), root=ROOT, event="pull_request", full_label=False):
    test_files, test_deps = build_dependency_map(root, deleted=deleted)
    all_mods = [f[:-3].replace("/", ".") for f in test_files]

    if event not in ("pull_request", "local"):
        return {"mode": "full", "modules": all_mods, "total": len(all_mods), "reason": f"{event} event runs all tooling tests"}
    if full_label:
        return {"mode": "full", "modules": all_mods, "total": len(all_mods), "reason": "ci:full-tests label requested full suite"}
    if not changed:
        return {"mode": "full", "modules": all_mods, "total": len(all_mods), "reason": "no changed files to compare"}

    for p in changed:
        if any(p == g or p.startswith(g) for g in GLOBAL_FILES):
            return {"mode": "full", "modules": all_mods, "total": len(all_mods), "reason": f"global tooling input changed: {p}"}

    for p in deleted:
        if p.startswith("tooling/"):
            return {"mode": "full", "modules": all_mods, "total": len(all_mods), "reason": f"deleted tooling file: {p}"}

    selected = set()
    for p in changed:
        matched_any = False
        for tf in test_files:
            if _path_matches(p, *test_deps[tf]):
                selected.add(tf)
                matched_any = True
        # Fail open if any non-doc file under tooling/ (outside JS subtrees) changed and no test claimed it.
        if not matched_any and p.startswith("tooling/") and not p.startswith(JS_TOOLING_PREFIXES) and not p.endswith(".md"):
            return {
                "mode": "full",
                "modules": all_mods,
                "total": len(all_mods),
                "reason": f"unmapped tooling input changed: {p}",
            }

    if not selected:
        return {"mode": "none", "modules": [], "total": len(all_mods), "reason": f"0 of {len(all_mods)} tooling test modules affected"}

    if all_mods and (len(selected) / len(all_mods)) > MAX_SELECT_RATIO:
        return {
            "mode": "full",
            "modules": all_mods,
            "total": len(all_mods),
            "reason": f"{len(selected)}/{len(all_mods)} tooling test modules affected (> {int(MAX_SELECT_RATIO*100)}%); running full suite",
        }

    mods = sorted(f[:-3].replace("/", ".") for f in selected)
    return {
        "mode": "selected",
        "modules": mods,
        "total": len(all_mods),
        "reason": f"selected {len(mods)} of {len(all_mods)} tooling test modules",
    }


def _run_module(mod, root):
    rel_parts = mod.split(".")
    # Use the module's exact directory + filename with -t tooling/tests so nested packages & sibling helpers both resolve.
    rel_path = "/".join(rel_parts) + ".py"
    start_dir = os.path.dirname(rel_path) or "tooling/tests"
    fname = os.path.basename(rel_path)
    proc = subprocess.run(
        [sys.executable, "-m", "unittest", "discover", "-s", start_dir, "-t", "tooling/tests", "-p", fname, "-v"],
        cwd=root,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    return mod, proc.returncode, proc.stdout


def run_modules_parallel(modules, root=ROOT, jobs=None):
    if not modules:
        return 0
    if jobs is None:
        jobs = min(os.cpu_count() or 1, 4)
    workers = max(1, min(jobs, len(modules)))
    if workers == 1 or len(modules) == 1:
        rc = 0
        for mod in modules:
            _, code, output = _run_module(mod, root)
            sys.stdout.write(output)
            sys.stdout.flush()
            if code != 0:
                rc = code
        return rc

    # Start slowest-known modules first so they don't become a tail straggler.
    heavy = {
        "tooling.tests.test_bevy_patched_sources",
        "tooling.tests.test_bevy_ci",
        "tooling.tests.test_dev_regressions",
        "tooling.tests.test_dev_ci",
        "tooling.tests.test_dev",
        "tooling.tests.test_migration",
        "tooling.tests.test_catalyst_test_targets",
        "tooling.tests.test_bevy_profile_image_parity",
        "tooling.tests.test_ci_local",
    }
    ordered = sorted(modules, key=lambda m: (0 if m in heavy else 1, m))
    failures = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        futs = [ex.submit(_run_module, mod, root) for mod in ordered]
        for fut in concurrent.futures.as_completed(futs):
            mod, code, output = fut.result()
            status = "PASS" if code == 0 else f"FAIL (exit {code})"
            print(f"=== {mod}: {status} ===", flush=True)
            if code != 0:
                sys.stdout.write(output)
                sys.stdout.flush()
                failures.append((mod, code))
    if failures:
        print(f"Tooling tests failed ({len(failures)}/{len(modules)} modules): "
              + ", ".join(m for m, _ in failures), file=sys.stderr, flush=True)
        return 1
    print(f"All {len(modules)} tooling test modules passed ({workers} parallel workers).", flush=True)
    return 0


def _default_jobs():
    default = min(os.cpu_count() or 1, 4)
    raw = os.environ.get("TOOLING_TEST_JOBS", "").strip()
    if not raw:
        return default
    try:
        val = int(raw)
        return val if val >= 1 else default
    except ValueError:
        return default


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="cmd", required=True)
    for name in ("plan", "run"):
        sp = sub.add_parser(name)
        sp.add_argument("--base", default=os.environ.get("BASE_SHA", ""))
        sp.add_argument("--head", default=os.environ.get("GITHUB_SHA", "HEAD"))
        sp.add_argument("--event", default=os.environ.get("GITHUB_EVENT_NAME", "local"))
        sp.add_argument("--full-label", action="store_true",
                        default=os.environ.get("CI_FULL_TESTS_LABEL") == "true")
        if name == "run":
            sp.add_argument("--jobs", type=int, default=_default_jobs())
            sp.add_argument("fallback_cmd", nargs=argparse.REMAINDER)

    args = parser.parse_args()
    fallback_on_error = False
    try:
        if args.event not in ("pull_request", "local") or args.full_label:
            result = select_tooling_tests([], (), ROOT, args.event, args.full_label)
        else:
            changed, deleted = git_changed_files(ROOT, args.base, args.head, event=args.event)
            result = select_tooling_tests(changed, deleted, ROOT, args.event, args.full_label)
    except Exception as exc:
        fallback_on_error = True
        try:
            all_mods = [f[:-3].replace("/", ".") for f in collect_tooling_files(ROOT) if is_tooling_test_file(f)]
        except Exception:
            all_mods = []
        result = {"mode": "full", "modules": all_mods, "total": len(all_mods), "reason": f"conservative fallback: {exc}"}

    if args.cmd == "plan":
        print(json.dumps(result, sort_keys=True))
        if os.environ.get("GITHUB_OUTPUT"):
            with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as out:
                out.write(f"tooling={'false' if result['mode'] == 'none' else 'true'}\n")
                out.write(f"tooling-mode={result['mode']}\n")
        if os.environ.get("GITHUB_STEP_SUMMARY"):
            with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as summary:
                summary.write(f"Tooling test selection: {result['reason']}.\n")
        return

    print(f"tooling-test-select: mode={result['mode']} — {result['reason']}", flush=True)
    if result["mode"] == "none":
        return
    if fallback_on_error:
        cmd = list(args.fallback_cmd)
        if cmd and cmd[0] == "--":
            cmd = cmd[1:]
        if cmd:
            sys.exit(subprocess.call(cmd, cwd=ROOT))
    sys.exit(run_modules_parallel(result["modules"], ROOT, jobs=args.jobs))


if __name__ == "__main__":
    main()
