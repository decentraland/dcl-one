"""Plan and run focused tests from the repository root. See docs/development.md."""
from collections import defaultdict
import json
import os
from pathlib import Path, PurePosixPath
import posixpath
import re
import shlex
import subprocess
import sys
import tempfile
import time

SITES = "apps/sites"
PLAY = "apps/bevy-explorer/src/play"
UI = "library/ui"
CATALYST = "services/catalyst"
MAX_FILES = 20
MAX_RUST_TESTS = 100
JS_TEST = re.compile(r"\.(?:test|spec)\.[cm]?[jt]sx?$")
JS_EXT = re.compile(r"\.[cm]?[jt]sx?$")
ALIASES = {
    "@": SITES + "/src", "@shop": "library/shop", "@dcl/one-ui": UI,
    "@web-core": "library/web-core", "@play": PLAY, "@hud": UI + "/apps/hud",
    "@explorer-core": "library/explorer-core", "@catalyst-api": "library/catalyst-api",
}
# These tests construct paths and read sources without importing them.
READERS = {
    "services/catalyst/shop/src/reported.rs": "library/shop/checkout/lib/reportedText.test.ts",
    "services/catalyst/shop/src/market/moderation.rs": "library/shop/checkout/lib/reportedText.test.ts",
    SITES + "/src/data/lib/auth/thirdweb/session.ts": PLAY + "/test/shellSitesKeys.test.ts",
    SITES + "/src/data/lib/auth/signin-kind.ts": PLAY + "/test/shellSitesKeys.test.ts",
}


def git_paths(*args):
    raw = subprocess.check_output(["git", *args])
    return {os.fsdecode(p) for p in raw.split(b"\0") if p}


def changes():
    files = os.getenv("FILES")
    base = os.getenv("BASE")
    if files:
        if base:
            raise ValueError("Choose FILES or BASE.")
        paths = {posixpath.normpath(f) for f in shlex.split(files)}
        if not paths:
            raise ValueError("FILES needs a path.")
        return paths
    ref = "HEAD"
    if base:
        ref = subprocess.check_output(["git", "merge-base", "--", base, "HEAD"], text=True).strip()
    return (git_paths("diff", "--no-renames", "--name-only", "-z", ref, "--")
            | git_paths("ls-files", "-z", "--others", "--exclude-standard"))


def web_project(path):
    if path.startswith(SITES + "/") and not path.startswith(SITES + "/test/e2e/"):
        return SITES, "sites-browser" if path.endswith(".browser.test.ts") else "sites"
    if path.startswith(PLAY + "/"):
        return PLAY, "play-browser" if path.endswith(".browser.test.ts") else "play"
    if path.startswith(("library/shop/", UI + "/apps/shop/checkout/")):
        return PLAY, "shop-core"
    if path.startswith("library/web-core/"):
        return PLAY, "web-core"
    if path.startswith(("library/explorer-core/", UI + "/apps/hud/")):
        return PLAY, "play-shared"
    if path.startswith(UI + "/components/") and JS_TEST.search(path) and not path.endswith(".test.tsx"):
        return None
    if path.startswith((UI + "/components/", UI + "/apps/", UI + "/foundations/")):
        return UI, "components"
    return None


def module_name(path):
    return JS_EXT.sub("", posixpath.normpath(path)).removesuffix("/index")


def references(test, source):
    """Literal imports, mocks and file paths. Computed paths need explicit coverage."""
    for name in re.findall(r"""["'`]([^"'\s`]+)["'`]""", source):
        if name.startswith("@"):
            for alias, directory in ALIASES.items():
                if name == alias or name.startswith(alias + "/"):
                    yield module_name(directory + name[len(alias):])
                    break
        elif name.startswith("."):
            yield module_name(posixpath.join(posixpath.dirname(test), name))
        elif name.startswith(("library/", "apps/", "services/")):
            yield module_name(name)


def web_matches(sources, files):
    if not sources:
        return
    modules = defaultdict(set)
    for f in sources:
        if JS_TEST.search(f) and f in files and web_project(f):
            yield f, f
        if f in READERS and READERS[f] in files:
            yield f, READERS[f]
        if (JS_EXT.search(f) or f.endswith((".css", ".rs"))) and not JS_TEST.search(f):
            modules[module_name(f)].add(f)
    if not modules:
        return
    for test in sorted(files):
        if not JS_TEST.search(test) or not Path(test).is_file():
            continue
        adjacent = JS_TEST.sub("", test)
        # Match foo.test.ts and foo.scenario.test.ts beside foo.ts.
        while True:
            for f in modules.get(adjacent, ()):
                yield f, test
            if "." not in posixpath.basename(adjacent):
                break
            adjacent = adjacent.rsplit(".", 1)[0]
        text = Path(test).read_text(encoding="utf-8")
        for name in set(references(test, text)):
            for f in modules.get(name, ()):
                yield f, test


def rust_target(path):
    """Return a package directory, Cargo target and optional libtest module filter."""
    file = PurePosixPath(path)
    for crate in file.parents:
        if not (Path(crate) / "Cargo.toml").is_file():
            continue
        parts = file.relative_to(crate).with_suffix("").parts
        cwd, options = str(crate), ()
        if cwd == CATALYST:
            options = ("--features", "test-support")
        elif cwd.startswith(("library/dcl-", "apps/dcl-scene-cli")):
            # External workspace members use the toolchain pinned at the workspace root.
            cwd, options = CATALYST, ("-p", crate.name)
        if parts[0] == "src" and len(parts) > 1 and (Path(crate) / "src/lib.rs").is_file():
            modules = parts[1:]
            if modules[-1] == "mod":
                modules = modules[:-1]
            if modules and modules[0] not in ("lib", "main", "bin"):
                return cwd, (*options, "--lib"), "::".join(modules) + "::"
        if parts[0] == "tests" and len(parts) > 1:
            if str(crate) == CATALYST:
                if parts[1] == "shop" and len(parts) > 2 and parts[2] != "main":
                    return cwd, (*options, "--test", "shop"), parts[2] + "::"
                if len(parts) == 2:
                    for group in Path(CATALYST, "tests").glob("*_[0-9].rs"):
                        if f'mod {parts[1]};' in group.read_text(encoding="utf-8"):
                            return cwd, (*options, "--test", group.stem), parts[1] + "::"
            elif len(parts) == 2:
                return cwd, (*options, "--test", parts[1]), ""
        break
    return None


def select(paths):
    files = git_paths("ls-files", "-z", "--cached", "--others", "--exclude-standard")
    files.difference_update(p for p in paths if p in files and not Path(p).is_file())
    jobs = defaultdict(lambda: defaultdict(set))
    pending = set()
    sources = set()
    for path in sorted(paths):
        rust = path.endswith(".rs") and path.startswith((CATALYST + "/", "library/dcl-", "apps/dcl-scene-cli/"))
        if rust:
            sources.add(path)
        if (rust or os.getenv("FILES")) and path not in files:
            pending.add(path)
        elif path.endswith(".md") and not path.startswith(SITES + "/content/"):
            continue
        elif path.startswith("tooling/") and path.endswith(".py"):
            name = Path(path).stem.replace("-", "_").removeprefix("test_")
            test = f"tooling/tests/test_{name}.py"
            if path.startswith("tooling/tests/test_"):
                test = path
            if test in files and Path(test).is_file():
                jobs["python", ".", "unittest"][test].add(path)
            else:
                pending.add(path)
        elif rust:
            target = rust_target(path)
            if target:
                crate, flags, name = target
                jobs["rust", crate, flags][name].add(path)
            else:
                pending.add(path)
        elif (web_project(path) or path == UI + "/index.ts" or path.startswith("library/catalyst-api/")) and not re.search(
                r"(^|/)(?:test-setup|setup|vitest\.config|vite\.config)\.", path):
            sources.add(path)
            pending.add(path)
        else:
            pending.add(path)
    for source, test in web_matches(sources, files):
        mapping = web_project(test)
        if not mapping:
            pending.add(f"{test} (unmapped test for {source})")
            continue
        package, project = mapping
        jobs["web", package, project][test].add(source)
        if not source.endswith(".rs"):
            pending.discard(source)
    return jobs, pending


def run_web(cwd, target, selection):
    runner = Path(cwd, "node_modules/vitest/vitest.mjs")
    if not runner.is_file():
        raise ValueError(f"Install dependencies with pnpm --dir {cwd} install --frozen-lockfile")
    if cwd == PLAY:
        subprocess.run(["node", "scripts/check-generated.mts"], cwd=cwd, check=True)
    files = [str(Path(f).resolve()) for f in sorted(selection)]
    with tempfile.TemporaryDirectory() as tmp:
        report = Path(tmp, "results.json")
        subprocess.run(["node", str(runner.resolve()), "run", "--project", target, "--maxWorkers=2",
                        "--reporter=default", "--reporter=json", f"--outputFile={report}", *files],
                       cwd=cwd, check=True)
        try:
            results = json.loads(report.read_text(encoding="utf-8"))["testResults"]
            ran = {Path(r["name"]).resolve() for r in results
                   if any(case["status"] == "passed" for case in r["assertionResults"])}
        except (KeyError, TypeError) as error:
            raise ValueError(f"Invalid Vitest report for {target}") from error
        missing = set(map(Path, files)) - ran
        if missing:
            raise ValueError("No passing cases in " + ", ".join(sorted(map(str, missing))))


def run_rust(cwd, target, selection, pending):
    cmd = ["cargo", "test", "--locked", "-j", "2", *target, "--"]
    filters = sorted(filter(None, selection))
    env = dict(os.environ)
    if env.get("CATALYST_RUSTY_V8_ARCHIVE"):
        env["RUSTY_V8_ARCHIVE"] = env["CATALYST_RUSTY_V8_ARCHIVE"]
    listing = subprocess.check_output([*cmd, "--list", *filters], cwd=cwd, env=env, text=True)
    cases = [line.removesuffix(": test") for line in listing.splitlines() if line.endswith(": test")]
    # libtest filters by substring. Keep only the requested module prefixes.
    if filters:
        cases = [case for case in cases if case.startswith(tuple(filters))]
    matched = []
    for name, sources in selection.items():
        if any(case.startswith(name) for case in cases):
            matched.append(name)
        else:
            for source in sources:
                pending.add(f"{source} (no matching Rust tests for {name or 'integration target'})")
    if not cases:
        return
    if len(cases) > MAX_RUST_TESTS:
        raise ValueError(f"{len(cases)} Rust cases exceed {MAX_RUST_TESTS}. Narrow the cargo test filter.")
    print(f"{len(cases)} Rust cases. Check service prerequisites for database and NATS tests.", flush=True)
    result = subprocess.run([*cmd, "--test-threads=2", "--exact", *cases], cwd=cwd, env=env,
                            stdout=subprocess.PIPE, text=True)
    print(result.stdout, end="")
    result.check_returncode()
    passed = {line.removeprefix("test ").removesuffix(" ... ok") for line in result.stdout.splitlines()
              if line.startswith("test ") and line.endswith(" ... ok")}
    if any(not any(case.startswith(f) for case in passed) for f in matched):
        raise ValueError(f"No passing Rust case for a selected filter in {cwd}. Check ignored tests.")


def report_pending(pending):
    if pending:
        print("Needs a separate check:", *sorted(pending)[:20], sep="\n  ")
        if len(pending) > 20:
            print(f"  ... and {len(pending) - 20} more paths")


def main():
    paths = changes()
    jobs, pending = select(paths)
    count = sum(map(len, jobs.values()))
    print(f"{len(paths)} changed or specified paths, {count} test files or Rust filters.")
    for (kind, cwd, target), selected in sorted(jobs.items()):
        print(f"{cwd}  {shlex.join(target) if kind == 'rust' else target}")
        for test, sources in sorted(selected.items()):
            print(f"  {test or '(integration target)'} <- {', '.join(sorted(sources))}")
    report_pending(pending)
    if count > MAX_FILES:
        print(f"Selection exceeds {MAX_FILES}. Narrow it with FILES='path/to/a.test.ts'.")
    if os.getenv("PLAN") == "1":
        return 0
    if count > MAX_FILES:
        return 2
    if not jobs:
        print("No tests selected. Use BASE for committed changes or FILES for specific paths.")
        return 2 if pending else 0
    log = Path(".agent-work/test-affected.jsonl")
    log.parent.mkdir(exist_ok=True)
    failed = False
    for key, selected in sorted(jobs.items()):
        kind, cwd, target = key
        start = time.monotonic()
        result = "failed"
        unresolved = set()
        try:
            sys.stdout.flush()
            if kind == "python":
                env = os.environ.copy()
                search = [str(Path("tooling/tests").resolve())]
                if env.get("PYTHONPATH"):
                    search.append(env["PYTHONPATH"])
                env["PYTHONPATH"] = os.pathsep.join(search)
                subprocess.run([sys.executable, "-m", "unittest", *sorted(selected)], env=env, check=True)
            elif kind == "web":
                run_web(cwd, target, selected)
            else:
                run_rust(cwd, target, selected, unresolved)
            result = "pending" if unresolved else "passed"
        except (OSError, ValueError, subprocess.CalledProcessError) as error:
            failed = True
            print(f"test-affected: {error}", file=sys.stderr)
        finally:
            report_pending(unresolved)
            pending.update(unresolved)
            elapsed = round(time.monotonic() - start, 2)
            print(f"{cwd} {shlex.join(target) if kind == 'rust' else target}: {result} in {elapsed}s")
            with log.open("a", encoding="utf-8") as handle:
                print(json.dumps(dict(package=cwd, target=target, selected=len(selected),
                                      seconds=elapsed, result=result)), file=handle)
    if failed:
        return 1
    return 2 if pending else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(f"test-affected: {error}")
