"""Tests for tooling/bevy-test-bin.py."""
import importlib.util
import json
import os
from pathlib import Path
import signal
import stat
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('bevy_test_bin', ROOT / 'tooling/bevy-test-bin.py')
mod = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(mod)


class BevyTestBinTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.crate_dir = self.root / 'crates/common'
        self.crate_dir.mkdir(parents=True)
        self.manifest = self.crate_dir / 'Cargo.toml'
        self.manifest.write_text('[package]\nname = "common"\n')
        self.bin = self.root / 'target/ci-test/deps/common-0123456789abcdef'
        self.bin.parent.mkdir(parents=True)
        self.bin.write_text(
            f'#!{sys.executable}\n'
            'import json, os, sys\n'
            'print(json.dumps({"cwd": os.getcwd(), "manifest_dir": os.environ.get("CARGO_MANIFEST_DIR"), "argv": sys.argv[1:]}))\n'
        )
        self.bin.chmod(self.bin.stat().st_mode | stat.S_IXUSR)
        self.log = self.root / 'native-tests.jsonl'

    def write_messages(self, *messages):
        self.log.write_text('\n'.join(json.dumps(m) for m in messages) + '\n', encoding='utf-8')

    def artifact(self, name='common', kind=('lib',), test=True, executable=None, manifest_path=None):
        return {
            'reason': 'compiler-artifact',
            'manifest_path': str(manifest_path or self.manifest),
            'target': {'name': name, 'kind': list(kind)},
            'profile': {'test': test},
            'executable': str(executable) if executable is not None else str(self.bin),
        }

    def test_resolves_unique_lib_test_and_ignores_non_test_or_bin_targets(self):
        other = self.root / 'target/ci-test/deps/common-bin'
        other.write_text('x')
        self.write_messages(
            {'reason': 'build-script-executed', 'out_dir': '/tmp/out'},
            self.artifact(name='common', kind=('lib',), test=False, executable=None),
            self.artifact(name='common', kind=('bin',), test=True, executable=other),
            self.artifact(name='visuals', kind=('lib',), test=True, executable=other),
            self.artifact(name='common', kind=('lib',), test=True, executable=self.bin),
            # Duplicate identical entry (e.g. re-emitted) deduplicates cleanly.
            self.artifact(name='common', kind=('lib',), test=True, executable=self.bin),
        )
        exe, manifest_dir = mod.resolve_lib_test(self.log, 'common')
        self.assertEqual(exe, self.bin)
        self.assertEqual(manifest_dir, self.crate_dir)

    def test_fails_closed_when_missing_ambiguous_or_absent_on_disk(self):
        self.write_messages(self.artifact(name='visuals'))
        with self.assertRaisesRegex(ValueError, 'No compiled lib test binary'):
            mod.resolve_lib_test(self.log, 'common')

        second = self.root / 'target/ci-test/deps/common-fedcba9876543210'
        second.write_text('x')
        self.write_messages(self.artifact(executable=self.bin), self.artifact(executable=second))
        with self.assertRaisesRegex(ValueError, 'Multiple lib test binaries'):
            mod.resolve_lib_test(self.log, 'common')

        missing = self.root / 'target/ci-test/deps/missing'
        self.write_messages(self.artifact(executable=missing))
        with self.assertRaisesRegex(ValueError, 'missing on disk'):
            mod.resolve_lib_test(self.log, 'common')

    def parallel_run(self, script, avatar_status=0, *, backtrace=None):
        self.write_messages(self.artifact(name='avatar'))
        if avatar_status:
            with self.bin.open('a') as f:
                f.write(f'raise SystemExit({avatar_status})\n')
        env = os.environ.copy()
        env.pop('RUST_BACKTRACE', None)
        if backtrace is not None:
            env['RUST_BACKTRACE'] = backtrace
        return subprocess.run(
            [sys.executable, str(ROOT / 'tooling/bevy-test-bin.py'), '--parallel-avatar', str(self.log),
             'bash', '-ec', 'runner="$CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUNNER"\n' + script],
            capture_output=True, text=True, timeout=15, env=env,
        )

    @unittest.skipUnless(os.name == 'posix', 'Bash runner')
    def test_parallel_avatar_runs_once_and_passes_other_commands_through(self):
        # A pipe rendezvous completes only if both processes are running.
        pipe = self.crate_dir / 'ready'
        os.mkfifo(pipe)
        with self.bin.open('a') as f:
            f.write("with open('ready', 'w') as pipe: print('started', file=pipe)\n")
        result = self.parallel_run(f'''
            "$runner" "$AVATAR_TEST" --test-threads=1
            read -r state < "{pipe}"
            test "$state" = started
            "$runner" /bin/echo "workspace test" --test-threads=1
        ''')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('workspace test --test-threads=1', result.stdout)
        avatar, = [json.loads(line) for line in result.stdout.splitlines() if line.startswith('{')]
        self.assertEqual(Path(avatar['cwd']).resolve(), self.crate_dir)
        self.assertEqual(Path(avatar['manifest_dir']).resolve(), self.crate_dir)
        self.assertEqual(avatar['argv'], ['--test-threads=1'])

    @unittest.skipUnless(os.name == 'posix', 'Bash runner')
    def test_parallel_avatar_rejects_missing_duplicate_or_filtered_invocations(self):
        claim = '"$runner" "$AVATAR_TEST" --test-threads=1'
        missing = self.parallel_run('true')
        self.assertEqual(missing.returncode, 1)
        self.assertIn('Cargo did not invoke the expected avatar lib test', missing.stderr)
        for script, message in [(claim + '\n' + claim, 'Cannot claim the avatar invocation exactly once'),
                                (claim + ' --ignored', 'Unexpected avatar test arguments'),
                                ('"$runner" "$AVATAR_TEST" --ignored', 'Unexpected avatar test arguments')]:
            with self.subTest(script=script):
                result = self.parallel_run(script)
                self.assertEqual(result.returncode, 1)
                self.assertIn(message, result.stderr)

    @unittest.skipUnless(os.name == 'posix', 'Bash runner')
    def test_parallel_avatar_propagates_avatar_failure(self):
        claim = '"$runner" "$AVATAR_TEST" --test-threads=1'
        result = self.parallel_run(claim, avatar_status=23)
        self.assertEqual(result.returncode, 23, result.stderr)
        self.assertIn('Avatar library tests failed with exit status 23', result.stderr)
        self.assertIn('--test-threads=1', result.stdout)

    @unittest.skipUnless(os.name == 'posix', 'Bash runner')
    def test_parallel_avatar_propagates_workspace_failure_when_avatar_passes(self):
        result = self.parallel_run('"$runner" "$AVATAR_TEST" --test-threads=1\n"$runner" /bin/bash -c "exit 24"')
        self.assertEqual(result.returncode, 24, result.stderr)
        self.assertNotIn('Avatar library tests failed', result.stderr)

    @unittest.skipUnless(os.name == 'posix', 'Bash runner')
    def test_parallel_avatar_prints_success_after_cargo_and_includes_stderr(self):
        with self.bin.open('a') as f:
            f.write("print('avatar stderr', file=sys.stderr)\n")
        result = self.parallel_run('"$runner" "$AVATAR_TEST" --test-threads=1\nsleep 1\necho workspace done')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertLess(result.stdout.index('workspace done'), result.stdout.index('Avatar library tests'))
        self.assertIn('avatar stderr', result.stdout)

    @unittest.skipUnless(os.name == 'posix', 'Bash runner')
    def test_parallel_avatar_prints_failure_while_cargo_still_runs(self):
        self.write_messages(self.artifact(name='avatar'))
        with self.bin.open('a') as f:
            f.write('raise SystemExit(23)\n')
        out = self.root / 'out'
        # The workspace succeeds only after it sees the avatar report in the helper's own output.
        script = f'''"$CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUNNER" "$AVATAR_TEST" --test-threads=1
            for _ in {{1..100}}; do grep -q 'Avatar library tests' "{out}" && exit 0; sleep .1; done; exit 9'''
        with out.open('w') as stdout:
            result = subprocess.run([sys.executable, str(ROOT / 'tooling/bevy-test-bin.py'), '--parallel-avatar',
                                     str(self.log), 'bash', '-ec', script], stdout=stdout, stderr=subprocess.PIPE,
                                    text=True, timeout=15)
        self.assertEqual(result.returncode, 23, result.stderr)

    def test_parallel_avatar_requires_a_command_and_the_manifest_dir(self):
        self.write_messages(self.artifact(name='avatar', manifest_path=self.root / 'gone/Cargo.toml'))
        for command, message in [([], 'requires a Cargo command'), (['true'], 'Missing avatar manifest directory')]:
            with self.subTest(message=message):
                result = subprocess.run([sys.executable, str(ROOT / 'tooling/bevy-test-bin.py'), '--parallel-avatar',
                                         str(self.log), *command], capture_output=True, text=True)
                self.assertEqual(result.returncode, 1)
                self.assertIn(message, result.stderr)

    @unittest.skipUnless(os.name == 'posix', 'Bash runner')
    def test_parallel_avatar_defaults_backtrace_and_respects_override(self):
        with self.bin.open('a') as f:
            f.write("print('backtrace=' + os.environ['RUST_BACKTRACE'])\n")
        for supplied, expected in [(None, '1'), ('full', 'full')]:
            with self.subTest(supplied=supplied):
                result = self.parallel_run('"$runner" "$AVATAR_TEST" --test-threads=1', backtrace=supplied)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn('backtrace=' + expected, result.stdout)

    @unittest.skipUnless(os.name == 'posix', 'Bash runner')
    def test_parallel_avatar_reports_signal_even_when_workspace_fails(self):
        with self.bin.open('a') as f:
            f.write('import signal\nos.kill(os.getpid(), signal.SIGTERM)\n')
        claim = '"$runner" "$AVATAR_TEST" --test-threads=1'
        for script, expected in [(claim, 128 + signal.SIGTERM), (claim + '\nexit 24', 24)]:
            with self.subTest(script=script):
                result = self.parallel_run(script)
                self.assertEqual(result.returncode, expected, result.stderr)
                self.assertIn(f'Avatar library tests failed with signal {signal.SIGTERM.value}', result.stderr)

    @unittest.skipUnless(os.name == 'posix', 'Bash runner')
    def test_parallel_avatar_timeout_keeps_partial_output(self):
        import contextlib
        import io
        self.write_messages(self.artifact(name='avatar'))
        with self.bin.open('a') as f:
            f.write("import time\nprint('test slow ... ', end='', flush=True)\ntime.sleep(10)\n")
        cargo = ['bash', '-ec', '"$CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUNNER" "$AVATAR_TEST" --test-threads=1']
        stderr = io.StringIO()
        with io.TextIOWrapper(io.BytesIO()) as stdout, contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            self.assertEqual(mod.parallel_avatar(self.log, cargo, timeout=1), 124)
            self.assertIn('test slow ... ', stdout.buffer.getvalue().decode())
        self.assertIn('Avatar library tests timed out after 1s', stderr.getvalue())

    def test_main_runs_binary_in_manifest_dir_and_strips_cargo_separator(self):
        if os.name == 'nt':
            self.skipTest('POSIX shebang fixture')
        self.write_messages(self.artifact())
        import io
        from unittest.mock import patch
        # Capture via subprocess directly so we see the child's stdout.
        result = subprocess.run(
            [sys.executable, str(ROOT / 'tooling/bevy-test-bin.py'), str(self.log), 'common',
             'gateway::gateway_tests::gateway_routes_match_deployment', '--', '--ignored', '--exact'],
            capture_output=True, text=True, check=True,
        )
        payload = json.loads(result.stdout)
        self.assertEqual(Path(payload['cwd']).resolve(), self.crate_dir)
        self.assertEqual(Path(payload['manifest_dir']).resolve(), self.crate_dir)
        self.assertEqual(
            payload['argv'],
            ['gateway::gateway_tests::gateway_routes_match_deployment', '--ignored', '--exact'],
        )


if __name__ == '__main__':
    unittest.main()
