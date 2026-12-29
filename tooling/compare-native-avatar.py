"""Time two full Cargo invocations on the same test executables."""
import collections
import os
from pathlib import Path
import re
import subprocess
import time

cargo = ['cargo', 'test', '--all', '--features', 'dcl_deno_ipc/embed-scene-runtime',
         '--profile', 'ci-test', '--locked', '--', '--test-threads=1']
wrapper = ['python3', os.environ['GITHUB_WORKSPACE'] + '/tooling/bevy-test-bin.py',
           '--parallel-avatar', 'target/cargo-messages/native-tests.jsonl']
order = ['serial', 'parallel']
if os.environ['FIRST'] == 'parallel':
    order.reverse()
times = {}
tests = {}
for mode in order:
    print('Starting', mode, flush=True)
    start = time.monotonic()
    result = subprocess.run((wrapper if mode == 'parallel' else []) + cargo, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, text=True, errors='replace')
    times[mode] = time.monotonic() - start
    print(result.stdout, flush=True)
    result.check_returncode()
    clean = re.sub(r'\x1b\[[0-9;]*m', '', result.stdout)
    tests[mode] = collections.Counter(re.findall(r'^test (.+) \.\.\. (ok|ignored)\b', clean, re.M))
    print('TIMING', mode, round(times[mode], 3), 'cases', sum(tests[mode].values()), flush=True)
if not tests['serial'] or tests['serial'] != tests['parallel']:
    print('Only serial', tests['serial'] - tests['parallel'])
    print('Only parallel', tests['parallel'] - tests['serial'])
    raise SystemExit('test inventories differ')
summary = f"Serial {times['serial']:.2f}s, parallel {times['parallel']:.2f}s, saved {times['serial'] - times['parallel']:.2f}s. Matched {sum(tests['serial'].values())} test outcomes."
print(summary)
with open(os.environ['GITHUB_STEP_SUMMARY'], 'a') as f:
    print(summary, file=f)
