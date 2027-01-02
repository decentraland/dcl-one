#!/usr/bin/env python3
"""Plan the Development environment and select frontend unit coverage, failing open to full coverage.

Whether a pull request changed anything it tests (the workflow's push.paths, so the jobs skip on the rest
and "CI gate" still reports), and whether it changed a macOS input (build, toolchain, dev stack). PRs run the
Rust tests on Linux; a PR with a macOS input gets a notice to add the ci:macos label, and main runs macOS.
A PR runs the Rust tests only when it changes an input of the Rust job (RUST_INPUTS) or a path that a Rust
source names; pushes to main always run them.

  python3 tooling/dev-ci.py plan                     in a pull_request run (compares the merge commit's parents)
  python3 tooling/dev-ci.py plan --base origin/main  locally (compares HEAD with its merge base)
  python3 tooling/dev-ci.py --base SHA --head SHA   frontend unit selection (CI verifies PR_HEAD_SHA against GITHUB_SHA)
"""
import argparse
import importlib.util
import os
import json
import re
import sys
from pathlib import Path, PurePosixPath
import subprocess

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = 'development.yml'
# What the macOS Rust job itself runs (the dev stack, the ENet pin check and dev-test.sh's tests)
# and what changes how it builds (manifests, lockfiles, build scripts, toolchains, cargo config).
MACOS = ('tooling/dev*', 'tooling/catalyst-test*', 'tooling/tests/test_catalyst_test_resources.py',
         'tooling/enet-provenance.py', 'tooling/tests/test_dev_regressions.py',
         'tooling/run-unittest-parallel.py', 'tooling/tests/test_catalyst_binary_runner.py',
         'tooling/archipelago-fixtures.py', 'tooling/tests/test_archipelago_fixtures.py',
         'tooling/tests/test_enet_provenance.py', '**/Cargo.toml', '**/Cargo.lock', '**/build.rs',
         '**/rust-toolchain*', 'services/catalyst/.cargo/**', 'library/vendor/rusty_enet/**')
# Inputs whose Rust-job behaviour the Linux leg covers: web apps, other Python tooling and Rust/SQL
# source whose compiled code is the same on both platforms. Main pushes still run them on macOS.
LINUX_ONLY = ('apps/sites/**', 'apps/bevy-explorer/src/play/**', 'apps/creator-hub/packages/zip-extract/**',
              'tooling/*.py', 'tooling/tests/**', 'tooling/migration/**', 'services/catalyst/**', 'library/**', 'schemas/**',
              '.github/workflows/closed-pr-cache.yml', '.github/workflows/creator-hub-ci.yml',
              '.github/workflows/bevy-explorer-benchmark-dispatch.yml')
# What the Rust job reads besides the paths its Rust sources name: the crates it compiles, the SQL, protocol
# and API contract they embed, the toolchain, the dev shell and stack, and the scripts and tests
# dev-test.sh runs. A pull request runs the Rust tests only when it changes one of these or a named path.
RUST_INPUTS = ('services/catalyst/**', 'apps/dcl-scene-cli/Cargo.toml', 'library/dcl-*/**', 'library/vendor/rusty_enet/**',
               'library/vendor/basisu/**',
               'schemas/**', 'library/protocol/**', 'library/catalyst-api/**',
               # Keep the Shop client's missing-order contract covered even if the orders.rs comment changes.
               'library/ui/apps/shop/credits/payments-stripe.ts',
               '.cargo/**', '**/rust-toolchain*', 'flake.nix', 'flake.lock', 'Makefile',
               'infra/dev/**', 'infra/packages/**',
               # The workers' images, which the flake evaluates beside the packages, and what they import.
               'infra/containers/profile-images.nix', 'infra/containers/wearable-validator.nix',
               'infra/containers/layered.nix',
               'tooling/dev*', 'tooling/catalyst-test*', 'tooling/ci-local.py', 'tooling/ci_paths.py',
               'tooling/archipelago-fixtures.py', 'tooling/enet-provenance.py',
               'tooling/tests/test_catalyst_test_resources.py', 'tooling/tests/test_dev_regressions.py',
               'tooling/run-unittest-parallel.py', 'tooling/tests/test_catalyst_binary_runner.py',
               'tooling/tests/test_archipelago_fixtures.py', 'tooling/tests/test_enet_provenance.py',
               '.github/workflows/development.yml')
# Not listed: the engine workspace's manifests, which the ENet pin check reads. The engine's Test Suite
# runs the same check (dev-regressions.py --bevy-artifacts) on a pull request that changes them.
RUST_ROOTS = ('services/catalyst', 'library', 'apps/dcl-scene-cli', 'schemas')
# Paths the scene CLI writes inside a scene project. They are not this repository's folders.
SCENE_PROJECT = ('.claude/',)
PATH_NAME = '[A-Za-z0-9_.@+-]'


def load_ci_local():
    spec = importlib.util.spec_from_file_location('ci_local', Path(__file__).with_name('ci-local.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def needs_macos(changed, ci):
    macos = [ci.glob_regex(p) for p in MACOS]
    linux = [ci.glob_regex(p) for p in LINUX_ONLY]
    relevant = watched_changes(changed, ci)
    for path in relevant:
        if any(r.match(path) for r in macos) or not any(r.match(path) for r in linux):
            return True, f'macOS input changed: {path}'
    return False, 'Only Linux-covered inputs changed' if relevant else 'No watched inputs changed'


def rust_source_references(head):
    """The repository paths that Rust sources name, comments included. A path covers the files below it.

    Two plain names in running text are prose (`apps/sites`): they count when they end a string or a path is
    built on them. One name alone is a word (`"docs"`): it counts only when a format string builds on it.
    """
    top = subprocess.run(['git', 'ls-tree', '--name-only', '-z', head], cwd=ROOT, capture_output=True, text=True,
                         timeout=60, check=True).stdout.split('\0')
    names = '|'.join(re.escape(name) for name in top if name)
    if not names:
        raise ValueError('Rust source scan failed')
    found = subprocess.run(['git', 'grep', '-I', '-h', '-o', '-E',
                            f'(^|[^{PATH_NAME[1:]})({names})(/{PATH_NAME}+)*(/?["\'`]|/[{{]|/)?', head, '--',
                            *(f':(glob){root}/**/*.rs' for root in RUST_ROOTS)],
                           cwd=ROOT, capture_output=True, text=True, timeout=120)
    if found.returncode not in (0, 1):
        raise ValueError('Rust source scan failed')
    token = re.compile(f'(?:{names})(?:/{PATH_NAME}+)*')
    references = set()
    for line in found.stdout.splitlines():
        match = token.search(line)
        if not match:
            raise ValueError('Rust source scan failed')
        path, rest = match.group(), line[match.end():]
        parts = path.split('/')
        if path.startswith(SCENE_PROJECT):
            continue
        if rest == '/{' or len(parts) > 2 or (len(parts) == 2 and (rest or '.' in parts[1])):
            references.update((path, path.rstrip('.')))
    return references


def needs_rust(changed, head, ci):
    """(Rust, reason): True when a changed file is an input of the Rust tests or a Rust source names it.

    It reads every changed file, documentation included: Rust sources name documents too.
    """
    changed = [path for path in changed if path]
    if not changed:
        return True, 'No changed files to compare'
    inputs = ci.matching_paths(changed, RUST_INPUTS)
    if inputs:
        return True, f'Rust test input changed: {inputs[0]}'
    try:
        references = rust_source_references(head)
    except Exception as exc:
        return True, f'Rust source scan unavailable: {exc}'
    for path in changed:
        if any(path == reference or path.startswith(reference + '/') for reference in references):
            return True, f'A Rust source names a changed file: {path}'
    return False, 'No changed file is an input of the Rust tests'


def watched_changes(changed, ci):
    """The changed paths the workflow tests: its push.paths, which pull requests no longer filter on."""
    changed = ci.non_documentation(changed)
    triggers = ci.workflow_paths(WORKFLOW, event='push', source=ROOT)
    return ci.matching_paths(changed, triggers)


def plan(event, base, head):
    """(macOS, reason, run, Rust, Rust reason).

    run is False only when a comparison succeeded and found nothing the workflow tests; Rust is False only
    when it found no input of the Rust tests.
    """
    if event not in ('pull_request', 'local'):
        return True, f'{event} event runs every platform', True, True, f'{event} event runs the Rust tests'
    try:
        if event == 'local':
            base = subprocess.check_output(['git', 'merge-base', base, head], cwd=ROOT, text=True,
                                           stderr=subprocess.PIPE, timeout=60).strip()
        changed = subprocess.check_output(['git', 'diff', '--name-only', '--no-renames', '-z', base, head],
                                          cwd=ROOT, text=True, stderr=subprocess.PIPE, timeout=60).split('\0')
        changed = [path for path in changed if path]
        ci = load_ci_local()
        relevant = watched_changes(changed, ci)
        macos, reason = needs_macos(changed, ci)
        rust, rust_reason = needs_rust(changed, head, ci)
        return macos, reason, bool(relevant), rust, rust_reason
    except Exception as exc:
        return True, f'Comparison unavailable: {exc}', True, True, 'Comparison unavailable'


# Explicit backend implementation boundaries, not every file under catalyst.
# Shared types, configuration, manifests, schemas and unknown crates keep full CI.
BACKEND_CRATES = frozenset({
    'builder', 'camera-reel', 'chain-index', 'comms', 'content', 'db', 'explore',
    'fed', 'jobs', 'land-authz', 'price', 'social', 'storage', 'testing', 'worlds',
})
FRONTEND_ROOTS = ('apps/sites', 'apps/bevy-explorer/src/play', 'library')
SOURCE_EXTENSIONS = ('ts', 'tsx', 'js', 'jsx', 'mts', 'mjs', 'cts', 'cjs', 'json')
BACKEND_REFERENCE = re.compile(r'services/catalyst(?:/[A-Za-z0-9_.@+-]+)*')


# These two local driver commands name the Cargo workspace as a working directory.
# Neither reads Rust sources in web tests. Match only the exact use in each script
# so other references in the same file still select the suites.
# Keep the build stubbed in scene-world.test.mts. If web tests start calling
# the real cargoBuildSceneCli, remove the scene-world exemption.
DRIVER_WORKSPACES = {
    'apps/sites/scripts/drive/cast.mts': '"cd services/catalyst && cargo build --bin catalyst"',
    'apps/sites/scripts/drive/scene-world.mts': 'spawnSync("cargo", args, { cwd: path.join(ROOT, "services/catalyst"),',
}


def backend_source(path):
    parts = PurePosixPath(path).parts
    if '..' in parts or not path.endswith('.rs'):
        return False
    if parts[:2] != ('services', 'catalyst'):
        return False
    # Only Shop market implementations are eligible. Keep full Web coverage for
    # credits, MANA, the relay and any new Shop modules.
    if parts[2:5] == ('shop', 'src', 'market'):
        return len(parts) >= 6
    if len(parts) >= 4 and parts[2] in ('src', 'tests'):
        return True
    return (len(parts) >= 5 and parts[2] in BACKEND_CRATES
            and parts[3] in ('src', 'tests'))


def ensure_commit(sha):
    if not re.fullmatch(r'[0-9a-f]{40}', sha or '') or sha == '0' * 40:
        raise ValueError('Missing comparison commit')
    found = subprocess.run(['git', 'cat-file', '-e', f'{sha}^{{commit}}'],
                           cwd=ROOT, capture_output=True, timeout=60).returncode == 0
    if not found:
        subprocess.run(['git', 'fetch', '--no-tags', '--depth=1', 'origin', sha],
                       cwd=ROOT, check=True, timeout=60)


def frontend_patterns(head):
    for root in FRONTEND_ROOTS:
        kind = subprocess.check_output(['git', 'cat-file', '-t', f'{head}:{root}'],
                                       cwd=ROOT, text=True, timeout=60).strip()
        if kind != 'tree':
            raise ValueError(f'Frontend source root unavailable: {root}')
    return [f':(glob){root}/**/*.{extension}'
            for root in FRONTEND_ROOTS for extension in SOURCE_EXTENSIONS]


# These three files only run or check the Rust test harness. A mixed diff keeps
# full Web, even if the other file would qualify for a different shortcut.
RUST_RUNNER = {'tooling/catalyst-test.sh', 'tooling/dev-regressions.py',
               'tooling/tests/test_dev_regressions.py'}


def frontend_reads_rust_runner(head):
    # Keep Web on file names, directory reads and computed paths into tooling.
    # Only a successful search with no matches (exit 1) can narrow the plan.
    pattern = r"""catalyst-test|dev-regressions|test_dev_regressions|(^|[/"'`])tooling(["'`]|$)|tooling/(tests|[^a-zA-Z0-9]|$)"""
    return subprocess.run(
        ['git', 'grep', '-a', '-q', '-E', pattern, head, '--', *frontend_patterns(head)],
        cwd=ROOT, timeout=60,
    ).returncode != 1


INDEX_SOURCES = 'tooling/index-proof/sources.sha256'


def market_digest_refresh(base, head, sources):
    """Only paired hash replacements for existing Shop market sources. Index CI checks the values."""
    if not sources or not all(p.startswith('services/catalyst/shop/src/market/') and backend_source(p)
                              for p in sources):
        return False

    def rows(commit):
        entry = subprocess.check_output(['git', 'ls-tree', commit, '--', INDEX_SOURCES],
                                        cwd=ROOT, timeout=60)
        if not entry.startswith(b'100644 blob '):
            raise ValueError('Missing or non-regular index digest')
        return subprocess.check_output(['git', 'show', f'{commit}:{INDEX_SOURCES}'],
                                       cwd=ROOT, timeout=60).splitlines(keepends=True)

    before, after = rows(base), rows(head)
    if len(before) != len(after):
        return False
    remaining = sources.copy()
    for old, new in zip(before, after):
        if old == new:
            continue
        first, last = (re.fullmatch(rb'[0-9a-f]{64}  (.+)\n', row) for row in (old, new))
        if not first or not last or first[1] != last[1]:
            return False
        name = first[1].decode()
        if name not in remaining:
            return False
        remaining.remove(name)
    return not remaining


def frontend_backend_references(head, *, check_index=False):
    """Inspect committed frontend sources and helpers, including source-reading tests.

    This deliberately is not an import/JavaScript parser. Literal paths (even in
    comments) count, directory references cover their subtree, and recognizable
    computed/split paths refuse the optimization rather than guessing a target.
    """
    patterns = frontend_patterns(head)
    index_patterns = ['-e', 'index-proof', '-e', 'sources.sha256'] if check_index else []
    matches = subprocess.run(
        ['git', 'grep', '-a', '-l', '-z', '-F', '-e', 'services', *index_patterns, head, '--', *patterns],
        cwd=ROOT, capture_output=True, text=True, timeout=60,
    )
    if matches.returncode not in (0, 1):
        raise ValueError('Frontend dependency scan failed')
    references = set()
    for blob in filter(None, matches.stdout.split('\0')):
        text = subprocess.check_output(['git', 'show', blob], cwd=ROOT, text=True, timeout=60)
        if check_index and ('index-proof' in text or 'sources.sha256' in text):
            raise ValueError('Frontend references index proof inputs')
        # join(root, "services", "catalyst", ...) and string concatenation do
        # not give us a complete literal path. Keep the full frontend suites.
        if (re.search(r'''services/?["'`]''', text)
                and re.search(r'''["'`]catalyst(?:/|["'`])''', text)):
            raise ValueError('Computed frontend backend dependency')
        workspace = DRIVER_WORKSPACES.get(blob.partition(':')[2])
        if workspace:
            text = text.replace(workspace, '', 1)
        for match in BACKEND_REFERENCE.finditer(text):
            path = match.group()
            tail = text[match.end():]
            if '..' in PurePosixPath(path).parts or (tail and tail[0] in '/${\\'):
                raise ValueError('Ambiguous frontend backend dependency')
            # A sentence-ending period is not part of a Rust filename. Keep
            # both interpretations conservative for directories with dots.
            references.add(path)
            references.add(path.rstrip('.'))
    return references


def web_plan(event, base, head, pr_head=None):
    if event != 'pull_request':
        return {'run-web-unit-tests': True, 'reason': 'Full frontend units outside pull requests'}
    try:
        if pr_head is None:
            ensure_commit(base)
        ensure_commit(head)
        if pr_head is not None:
            # The event base can predate main's tip in the tested merge. Use the
            # same first parent as the Rust plan, after verifying the PR head.
            parents = subprocess.check_output(
                ['git', 'rev-list', '--parents', '-1', head], cwd=ROOT, text=True, timeout=60,
            ).split()
            if len(parents) != 3 or parents[2] != pr_head:
                raise ValueError('Unverified pull request merge')
            base = parents[1]
        # Compare the actual PR base to its tested merge tree. --no-renames
        # exposes both paths of a rename, including a removed frontend input.
        changed = subprocess.check_output(
            ['git', 'diff', '--name-only', '--no-renames', '-z', base, head, '--'],
            cwd=ROOT, text=True, timeout=60,
        )
        changed = set(filter(None, changed.split('\0')))
        paths = set(load_ci_local().non_documentation(changed))
        if not paths:
            return {'run-web-unit-tests': False,
                    'reason': 'Documentation-only changes' if changed else 'No changed files'}
        if paths <= RUST_RUNNER and not frontend_reads_rust_runner(head):
            return {'run-web-unit-tests': False,
                    'reason': 'Only the Rust test runner changed. Web contracts and smoke still run.'}
        refresh = INDEX_SOURCES in paths and market_digest_refresh(base, head, paths - {INDEX_SOURCES})
        backend_only = refresh or all(backend_source(path) for path in paths)
        if backend_only:
            references = frontend_backend_references(head, check_index=refresh)
            if any(path == reference or path.startswith(reference + '/')
                   for path in paths for reference in references):
                return {'run-web-unit-tests': True,
                        'reason': 'Frontend sources or helpers reference changed backend inputs'}
        # Observation only: both suites still run. The play leg, which runs the /play web host's tests, is not
        # skippable for these paths yet: apps/bevy-explorer/src/play/test/shellSitesKeys.test.ts reads Sites auth
        # sources from disk.
        if all(path.startswith('apps/sites/src/') for path in paths):
            return {'run-web-unit-tests': True,
                    'reason': 'Sites source only; both suites still run'}
        return {
            'run-web-unit-tests': not backend_only,
            'reason': ('Known backend implementation changes only; contracts and smoke still run'
                       if backend_only else 'Shared, frontend, unknown or empty changes keep full frontend units'),
        }
    except (OSError, ValueError, TypeError, subprocess.SubprocessError) as exc:
        print(f'Conservative frontend selection: {exc}')
        return {'run-web-unit-tests': True, 'reason': 'Comparison unavailable; run full frontend units'}


def write_outputs(values):
    print(json.dumps(values, sort_keys=True))
    if os.environ.get('GITHUB_OUTPUT'):
        with open(os.environ['GITHUB_OUTPUT'], 'a') as output:
            for key, value in values.items():
                encoded = json.dumps(value) if isinstance(value, bool) else value
                output.write(f'{key}={encoded}\n')
    if os.environ.get('GITHUB_STEP_SUMMARY'):
        with open(os.environ['GITHUB_STEP_SUMMARY'], 'a') as summary:
            summary.write(f"Frontend unit tests: {values['reason']}.\n")


def platform_main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=('plan',))
    parser.add_argument('--base')
    parser.add_argument('--head', default='HEAD')
    args = parser.parse_args()
    event = os.environ.get('GITHUB_EVENT_NAME', 'local')
    if args.base is None and event == 'local':
        parser.error('--base is required outside GitHub Actions')
    macos, reason, run, rust, rust_reason = plan(event, args.base or 'HEAD^1', args.head)
    print(f'run={str(run).lower()} macos={str(macos).lower()}: {reason}')
    print(f'rust={str(rust).lower()}: {rust_reason}')
    # The label already adds macOS, and a pull request without Rust tests has none to add.
    if macos and run and rust and event == 'pull_request' and os.environ.get('CI_MACOS_LABEL') != 'true':
        print(f'::notice::{reason}. Add the ci:macos label to run the Rust tests on macOS before the merge.')
    if os.environ.get('GITHUB_STEP_SUMMARY'):
        with open(os.environ['GITHUB_STEP_SUMMARY'], 'a') as summary:
            summary.write(f'Tests run: {str(run).lower()}. macOS input changed: {str(macos).lower()} ({reason}).\n')
            summary.write(f'Rust tests run: {str(run and rust).lower()} ({rust_reason}).\n')
    if os.environ.get('GITHUB_OUTPUT'):
        with open(os.environ['GITHUB_OUTPUT'], 'a') as output:
            output.write(f'run={str(run).lower()}\nrust={str(rust).lower()}\n')


def web_main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--base', default=os.environ.get('BASE_SHA', ''),
                        help='Comparison base (defaults to BASE_SHA). Applies only when PR_HEAD_SHA is unset.')
    parser.add_argument('--head', default=os.environ.get('GITHUB_SHA', ''))
    args = parser.parse_args()
    write_outputs(web_plan(os.environ.get('GITHUB_EVENT_NAME', ''), args.base, args.head,
                           os.environ.get('PR_HEAD_SHA')))


def main():
    if len(sys.argv) > 1 and sys.argv[1] == 'plan':
        platform_main()
    else:
        web_main()


if __name__ == '__main__':
    main()
