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
LIVEKIT_TEST = CATALYST + "/message-router/tests/livekit_e2e.rs"
LIVEKIT_ENV = ("MESSAGE_ROUTER_LIVEKIT_SERVER_BIN", "CATALYST_TEST_DATABASE_URL")
MAX_FILES = 20
MAX_RUST_TESTS = 100
JS_TEST = re.compile(r"\.(?:test|spec)\.[cm]?[jt]sx?$")
JS_EXT = re.compile(r"\.[cm]?[jt]sx?$")
ALIASES = {
    "@": SITES + "/src", "@shop": "library/shop", "@dcl/one-ui": UI,
    "@web-core": "library/web-core", "@play": PLAY, "@hud": UI + "/apps/hud",
    "@explorer-core": "library/explorer-core", "@catalyst-api": "library/catalyst-api",
}
HOST_ALIASES = {"@hud-host": PLAY + "/host.ts", "@shop-host": PLAY + "/shopHost.ts"}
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
    if path.startswith((UI + "/test/", UI + "/gallery/test/")):
        if path.startswith((UI + "/test/consumer/", UI + "/gallery/test/hud/")):
            return None
        if path.startswith(UI + "/test/") and path.endswith(".build.test.ts"):
            return None
        if path.endswith((".test.ts", ".test.tsx")):
            return UI, "components"
    if path.startswith(UI + "/figma/review/test/") and path.endswith(".dom.test.tsx"):
        return UI, "components"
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
        if name in HOST_ALIASES:
            # Play and Sites use these hosts. The UI gallery and react-web supply their own.
            project = web_project(test)
            if project and project[0] in (PLAY, SITES):
                yield module_name(HOST_ALIASES[name])
        elif name.startswith("@"):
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
        if path == LIVEKIT_TEST:
            options = ("--features", "livekit")
        elif cwd == CATALYST:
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
        elif path.endswith(".md") and not path.startswith((SITES + "/content/", "apps/dcl-scene-cli/")):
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
        elif web_project(path) or path == UI + "/index.ts" or path.startswith("library/catalyst-api/"):
            if JS_TEST.search(path) or not re.search(r"(^|/)(?:test-setup|setup|vitest\.config|vite\.config)\.", path):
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


def unittest_file(path):
    """Run one module in its own interpreter so a passing sibling cannot mask skips."""
    import unittest

    class Result(unittest.TextTestResult):
        passed = False

        def addSuccess(self, test):
            self.passed = True
            super().addSuccess(test)

    runner = unittest.TextTestRunner(resultclass=Result)
    result = unittest.main(module=None, argv=["unittest", path], testRunner=runner, exit=False).result
    if not result.wasSuccessful():
        return 1
    return 0 if result.passed else 2


def run_python(selection, pending):
    env = os.environ.copy()
    search = [str(Path("tooling/tests").resolve()), str(Path.cwd())]
    if env.get("PYTHONPATH"):
        search.append(env["PYTHONPATH"])
    env["PYTHONPATH"] = os.pathsep.join(search)
    failed = []
    for path in sorted(selection):
        result = subprocess.run([sys.executable, __file__, "--unittest", path], env=env)
        if result.returncode == 2:
            pending.add(f"{path} (no passing Python tests)")
        elif result.returncode:
            failed.append(path)
    if failed:
        raise ValueError("Python tests failed in " + ", ".join(failed))


def run_web(cwd, target, selection, pending):
    runner = Path(cwd, "node_modules/vitest/vitest.mjs")
    if not runner.is_file():
        raise ValueError(f"Install dependencies with pnpm --dir {cwd} install --frozen-lockfile")
    if cwd == PLAY:
        subprocess.run(["node", "scripts/check-generated.mts"], cwd=cwd, check=True)
    requested = {Path(f).resolve(): f for f in sorted(selection)}
    files = [str(path) for path in requested]
    with tempfile.TemporaryDirectory() as tmp:
        report = Path(tmp, "results.json")
        subprocess.run(["node", str(runner.resolve()), "run", "--project", target, "--maxWorkers=2",
                        "--reporter=default", "--reporter=json", f"--outputFile={report}", *files],
                       cwd=cwd, check=True)
        try:
            results = json.loads(report.read_text(encoding="utf-8"))["testResults"]
            statuses = {Path(r["name"]).resolve(): {case["status"] for case in r["assertionResults"]}
                        for r in results}
        except (KeyError, TypeError) as error:
            raise ValueError(f"Invalid Vitest report for {target}") from error
        for path, name in requested.items():
            cases = statuses.get(path)
            if cases and cases <= {"pending", "skipped", "todo", "disabled"}:
                pending.add(f"{name} (all Vitest cases skipped)")
            elif not cases or "passed" not in cases:
                raise ValueError(f"No passing cases in {name}")


def run_rust(cwd, target, selection, pending):
    if LIVEKIT_TEST in selection.get("", ()):
        missing = [key for key in LIVEKIT_ENV if not os.getenv(key, "").strip()]
        if missing:
            pending.add(f"{LIVEKIT_TEST} (requires {', '.join(missing)})")
            return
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
                run_python(selected, unresolved)
            elif kind == "web":
                run_web(cwd, target, selected, unresolved)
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
    if len(sys.argv) == 3 and sys.argv[1] == "--unittest":
        sys.exit(unittest_file(sys.argv[2]))
    try:
        sys.exit(main())
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(f"test-affected: {error}")
