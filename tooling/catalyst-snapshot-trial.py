"""Measure a second build in a throwaway checkout after the real Linux tests pass."""
from collections import Counter
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
WORKSPACE = Path('services/catalyst')
INPUT = WORKSPACE / 'shop/src/market/item_offer_reader_tests.rs'
MARKER = 'snapshot_probe_recompiled_the_edited_module'


def verify(original, changed):
    additions = [s for s in changed if s.endswith('::' + MARKER + ': test')]
    if len(additions) != 1 or Counter(original + additions) != Counter(changed):
        raise ValueError('The edited binary must include the probe and every original test exactly once')
    return additions[0].removesuffix(': test')


def test_artifacts(items):
    found = {}
    for item in items:
        if item['reason'] != 'compiler-artifact' or not item['profile']['test'] or not item['executable']:
            continue
        key = (item['target']['kind'][0], item['target']['name'])
        if key in found:
            raise ValueError(f'Duplicate executable for {key}')
        found[key] = item
    if not found:
        raise ValueError('Empty test inventory')
    return found


def build(checkout, scratch, label):
    guard = runpy.run_path(str(checkout / 'tooling/dev-regressions.py'))
    required = json.loads((checkout / 'tooling/dev-regressions.json').read_text())
    names = set(required['unix']) | set(required['catalyst'])
    names.update(name for name, kind in guard['external_targets']() if kind == 'test')
    receipts = scratch / 'artifacts.jsonl'
    start = time.monotonic()
    subprocess.run([str(checkout / 'tooling/catalyst-test.sh'), '--write-inventory', str(receipts),
                    *sorted(names), '--', *guard['SELECTION'].split()], cwd=checkout, check=True)
    elapsed = time.monotonic() - start
    with receipts.open() as lines:
        tests = test_artifacts(map(json.loads, lines))
    for item in tests.values():
        if not Path(item['executable']).resolve(strict=True).is_relative_to((checkout / WORKSPACE / 'target').resolve()):
            raise ValueError('Probe selected a binary outside the scratch directory')
    rebuilt = sorted(name for (_, name), item in tests.items() if not item['fresh'])
    print(f'SNAPSHOT {label} seconds={elapsed:.2f} targets={len(tests)} rebuilt={len(rebuilt)} {rebuilt}', flush=True)
    return tests


def inventory(item):
    return subprocess.check_output([item['executable'], '--list', '--format=terse'], text=True).splitlines()


def trial(scratch, checkout):
    times = runpy.run_path(str(ROOT / 'tooling/cargo-mtimes.py'))
    target = ROOT / WORKSPACE / 'target'
    restored = checkout / WORKSPACE / 'target'
    restored.mkdir()
    start = time.monotonic()
    times['record'](ROOT, scratch)
    archive = scratch / 'target.tar.zst'
    subprocess.run(['tar', '--format=posix', '-C', str(target), '-I', 'zstd -1 -T2', '-cf', str(archive),
                    '--exclude=test-logs', '--exclude=incremental', 'debug'], check=True)
    print(f'SNAPSHOT pack seconds={time.monotonic() - start:.2f} bytes={archive.stat().st_size}', flush=True)
    start = time.monotonic()
    subprocess.run(['tar', '-C', str(restored), '--zstd', '-xf', str(archive)], check=True)
    count, left = times['restore'](checkout, scratch)
    print(f'SNAPSHOT restore seconds={time.monotonic() - start:.2f} tracked={count} left={left}', flush=True)
    if not count:
        raise ValueError('Missing source file times')
    # Keep the shared schema root stable. Only the scratch Shop test file changes.
    os.environ.setdefault('DCL_ONE_ROOT', str(ROOT) + os.sep)
    before = build(checkout, scratch, 'unchanged')
    key = ('lib', 'catalyst_shop')
    if (key in before) != (os.environ['CATALYST_TEST_SHARD'] in ('2/3', '3/3')):
        raise ValueError('Unexpected Shop placement')
    names = inventory(before[key]) if key in before else []
    with (checkout / INPUT).open('a') as source:
        source.write(f'\n#[test]\nfn {MARKER}() {{}}\n')
    after = build(checkout, scratch, 'edited')
    if before.keys() != after.keys():
        raise ValueError('Target inventory changed')
    if key in after:
        if after[key]['fresh']:
            raise ValueError('Cargo reused a changed test target')
        case = verify(names, inventory(after[key]))
        output = subprocess.check_output([after[key]['executable'], '--exact', case], text=True)
        if '1 passed; 0 failed' not in output:
            raise ValueError('The probe did not run')
        print(f'SNAPSHOT verified={len(names)} added=1')
    else:
        print('SNAPSHOT verified=unassigned')


def main():
    if os.environ.get('RUNNER_ENVIRONMENT') != 'github-hosted' or os.environ.get('GITHUB_ACTIONS') != 'true':
        raise SystemExit('Only on a disposable hosted runner')
    if os.environ.get('CARGO_TARGET_DIR') or os.environ.get('CATALYST_TEST_SHARD') not in ('1/3', '2/3', '3/3'):
        raise SystemExit('Unexpected Cargo target or shard')
    if os.environ.get('CATALYST_RUSTY_V8_ARCHIVE'):
        os.environ['RUSTY_V8_ARCHIVE'] = os.environ['CATALYST_RUSTY_V8_ARCHIVE']
    with tempfile.TemporaryDirectory(dir=os.environ['RUNNER_TEMP']) as tmp:
        scratch = Path(tmp)
        size = int(subprocess.check_output(['du', '-sb', str(ROOT / WORKSPACE / 'target')]).split()[0])
        if shutil.disk_usage(scratch).free < 2 * size + 5 * 1024 ** 3:
            print(f'SNAPSHOT insufficient space for {size} bytes')
            return
        checkout = scratch / 'checkout'
        git = ['git', '-C', str(ROOT), 'worktree']
        subprocess.run([*git, 'add', '-q', '--detach', str(checkout), 'HEAD'],
                       env=dict(os.environ, GIT_LFS_SKIP_SMUDGE='1'), check=True)
        try:
            trial(scratch, checkout)
        finally:
            subprocess.run([*git, 'remove', '--force', str(checkout)], check=True)


if __name__ == '__main__':
    main()
