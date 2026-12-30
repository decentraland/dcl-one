"""End-to-end checks for the Catalyst test runner, its deadlines and test slices."""
import os
from pathlib import Path
import shutil
import signal
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]


class BinaryRunnerTests(unittest.TestCase):
    FAILING_FIXTURE = ("printf '%s\\n' 'test a::passes ... ok' 'test a::breaks ... FAILED' "
                       "'test result: FAILED. 1 passed; 1 failed'\nexit 101\n")
    KILLED_FIXTURE = "printf '%s\\n' 'test b::slow has been running for over 60 seconds'\nkill -9 $$\n"
    PASSING_FIXTURE = "printf '%s\\n' 'test c::passes ... ok' 'test result: ok. 1 passed; 0 failed'\n"

    HANGING_FIXTURE = ("printf '%s\\n' 'test d::stalls has been running for over 60 seconds'\n"
                       "sleep 60\n")

    def run_binaries(self, directory, fixtures, github_actions, deadline="60"):
        # Runs the script's own report and run functions over the fixture binaries.
        script = (ROOT / "tooling/catalyst-test.sh").read_text()
        body = script.split("run() {\n", 1)[1].split("\n}\n", 1)[0]
        report = script.split("report() {\n", 1)[1].split("\n}\n", 1)[0]
        for name, text in fixtures.items():
            (directory / name).write_text("#!/bin/sh\n" + text)
            (directory / name).chmod(0o755)
        env = {key: value for key, value in os.environ.items() if key != "GITHUB_ACTIONS"}
        env["CATALYST_TEST_BINARY_TIMEOUT"] = deadline
        if github_actions:
            env["GITHUB_ACTIONS"] = "true"
        return subprocess.run(
            [shutil.which("bash"), "-c", 'set -euo pipefail; root="' + ROOT.as_posix() + '"; '
             'logs="$1"; failures="$1/failures"; group_threads=1; socket_threads=1; shift; '
             ': > "$failures"; phase="running the test binaries"; report() {\n' + report + '\n}; trap report EXIT; '
             'run() {\n' + body + '\n}; printf "%s\\n" "$@" | run 3', "_", directory.as_posix(),
             *(str(directory / name) for name in fixtures)],
            capture_output=True, text=True, env=env,
        )

    def test_every_failing_binary_is_named_with_its_status_or_signal_and_failed_tests(self):
        with tempfile.TemporaryDirectory(prefix="failing-binaries-") as temporary:
            directory = Path(temporary)
            fixtures = {"failing-fixture": self.FAILING_FIXTURE, "killed-fixture": self.KILLED_FIXTURE,
                        "passing-fixture": self.PASSING_FIXTURE}
            result = self.run_binaries(directory, fixtures, github_actions=True)
            # GNU xargs exits 123 when a command fails, BSD xargs 1.
            self.assertIn(result.returncode, (1, 123), result.stdout + result.stderr)
            failing = "catalyst-test: failing-fixture exited with status 101; failed tests: a::breaks"
            killed = "catalyst-test: killed-fixture was killed by signal 9; failed tests: none reported, see the end of its log above"
            self.assertEqual(sorted((directory / "failures").read_text().splitlines()), [failing, killed])
            self.assertIn("test b::slow has been running for over 60 seconds", result.stdout)
            self.assertIn("passing-fixture: ok. 1 passed; 0 failed", result.stdout)
            self.assertIn(f"catalyst-test: failed with status {result.returncode} while running the test binaries", result.stdout)
            # The summary follows the dumped logs on their stream, then the annotations.
            summary = result.stdout.split(f"catalyst-test: failed with status {result.returncode}", 1)[1].splitlines()[1:]
            self.assertEqual(sorted(summary[:2]), [failing, killed])
            self.assertEqual(sorted(summary[2:]), ["::error title=Rust test binary failed::" + line for line in (failing, killed)])

    def test_a_binary_past_its_deadline_is_killed_and_names_the_tests_it_left_running(self):
        with tempfile.TemporaryDirectory(prefix="hanging-binaries-") as temporary:
            directory = Path(temporary)
            fixtures = {"hanging-fixture": self.HANGING_FIXTURE, "passing-fixture": self.PASSING_FIXTURE}
            result = self.run_binaries(directory, fixtures, github_actions=True, deadline="1")
            self.assertIn(result.returncode, (1, 123), result.stdout + result.stderr)
            hanging = "catalyst-test: hanging-fixture ran past the 1s deadline; unfinished tests: d::stalls"
            self.assertEqual((directory / "failures").read_text().splitlines(), [hanging])
            self.assertIn("passing-fixture: ok. 1 passed; 0 failed", result.stdout)
            self.assertIn("::error title=Rust test binary failed::" + hanging, result.stdout)

    def run_binary(self, directory, text, deadline, runner=ROOT / "tooling/catalyst-test-binary.sh", **env):
        binary = directory / "fixture"
        binary.write_text("#!/bin/sh\n" + text)
        binary.chmod(0o755)
        environment = {**os.environ, "CATALYST_TEST_BINARY_TIMEOUT": deadline, **env}
        return subprocess.Popen(
            [runner, binary, directory],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=environment)

    # Per run, so that pgrep never finds the sleeps of another run on the same machine.
    PASSING_DEADLINE, INTERRUPT_DEADLINE, EARLY_DEADLINE, EARLY_BINARY = (
        f"{number}{os.getpid():07d}" for number in range(1, 5))

    def watchdog_sleeps(self, deadline):
        found = subprocess.run(["pgrep", "-fx", f"sleep {deadline}"], capture_output=True, text=True)
        # 1 is "no match"; above that pgrep could not look, which must not read as nothing left behind.
        self.assertIn(found.returncode, (0, 1), found.stderr)
        return found.stdout.split()

    def test_a_deadline_that_is_not_whole_seconds_refuses_to_run_the_binary(self):
        with tempfile.TemporaryDirectory(prefix="deadline-binary-") as temporary:
            directory = Path(temporary)
            for deadline in ("15m", "abc", "-1"):
                with self.subTest(deadline=deadline):
                    marker = directory / "ran"
                    process = self.run_binary(directory, f': > "{marker}"\n', deadline)
                    out, err = process.communicate(timeout=10)
                    self.assertEqual(process.returncode, 1, out + err)
                    self.assertIn("CATALYST_TEST_BINARY_TIMEOUT must be whole seconds", err)
                    self.assertFalse(marker.exists())

    def test_the_deadline_names_only_the_tests_that_never_reported_a_result(self):
        with tempfile.TemporaryDirectory(prefix="deadline-binary-") as temporary:
            directory = Path(temporary)
            fixture = ("printf '%s\\n' 'test x::late has been running for over 60 seconds' 'test x::late ... ok' "
                       "'test z::panics has been running for over 60 seconds' 'test z::panics - should panic ... ok' "
                       "'test y::stuck has been running for over 60 seconds'\nexec sleep 60\n")
            out, err = self.run_binary(directory, fixture, "1").communicate(timeout=30)
            self.assertIn("ran past the 1s deadline; unfinished tests: y::stuck\n", out, err)

    def test_a_single_threaded_binary_past_the_deadline_names_the_test_it_started_last(self):
        with tempfile.TemporaryDirectory(prefix="deadline-binary-") as temporary:
            directory = Path(temporary)
            fixture = "printf 'test a::one ... ok\\ntest b::two ... '\nexec sleep 60\n"
            out, err = self.run_binary(directory, fixture, "1").communicate(timeout=30)
            self.assertIn("\ncatalyst-test: fixture ran past the 1s deadline; unfinished tests: b::two\n", out, err)

    def test_a_passing_binary_leaves_no_watchdog_behind(self):
        with tempfile.TemporaryDirectory(prefix="deadline-binary-") as temporary:
            process = self.run_binary(Path(temporary), self.PASSING_FIXTURE, self.PASSING_DEADLINE)
            out, err = process.communicate(timeout=30)
            self.assertEqual(process.returncode, 0, out + err)
            self.assertEqual(self.watchdog_sleeps(self.PASSING_DEADLINE), [])

    def test_an_interrupt_stops_the_binary_and_its_watchdog(self):
        with tempfile.TemporaryDirectory(prefix="deadline-binary-") as temporary:
            directory = Path(temporary)
            pid_file = directory / "pid"
            process = self.run_binary(directory, 'echo $$ > "$PID_FILE"\nexec sleep 60\n', self.INTERRUPT_DEADLINE,
                                      PID_FILE=str(pid_file))
            for _ in range(100):
                if pid_file.exists() and pid_file.read_text().strip() and self.watchdog_sleeps(self.INTERRUPT_DEADLINE):
                    break
                subprocess.run(["sleep", "0.1"])
            binary = int(pid_file.read_text())
            process.send_signal(signal.SIGINT)
            out, err = process.communicate(timeout=10)
            self.assertEqual(process.returncode, 130, out + err)
            subprocess.run(["sleep", "0.2"])
            with self.assertRaises(ProcessLookupError):
                os.kill(binary, 0)
            self.assertEqual(self.watchdog_sleeps(self.INTERRUPT_DEADLINE), [])

    def test_a_signal_before_a_child_is_recorded_leaves_nothing_behind(self):
        # A pause before each recorded pid holds open the window a fast binary or an early interrupt hits.
        script = (ROOT / "tooling/catalyst-test-binary.sh").read_text()
        for pid in ("running=$!", "nap=$!", "watchdog=$!"):
            for text, status in ((self.PASSING_FIXTURE, 0), (f"kill -TERM $PPID\nexec sleep {self.EARLY_BINARY}\n", 130)):
                with self.subTest(pid=pid, status=status), tempfile.TemporaryDirectory(prefix="deadline-binary-") as temporary:
                    directory = Path(temporary)
                    runner = directory / "runner"
                    self.assertEqual(script.count(pid), 1)
                    runner.write_text(script.replace(pid, "sleep 0.3; " + pid))
                    runner.chmod(0o755)
                    process = self.run_binary(directory, text, self.EARLY_DEADLINE, runner=runner)
                    out, err = process.communicate(timeout=30)
                    left = self.watchdog_sleeps(self.EARLY_BINARY) + self.watchdog_sleeps(self.EARLY_DEADLINE)
                    for sleep in left:
                        os.kill(int(sleep), signal.SIGKILL)
                    self.assertEqual((process.returncode, left), (status, []), out + err)
                    self.assertEqual(list(directory.glob("*.pipe")), [])

    def test_an_interrupt_before_the_binary_starts_leaves_no_pipe_behind(self):
        script = (ROOT / "tooling/catalyst-test-binary.sh").read_text()
        create = '|| mkfifo "$alarm"\n'
        self.assertEqual(script.count(create), 1)
        with tempfile.TemporaryDirectory(prefix="deadline-binary-") as temporary:
            directory = Path(temporary)
            runner = directory / "runner"
            runner.write_text(script.replace(create, '|| { mkfifo "$alarm"; kill -TERM $$; }\n'))
            runner.chmod(0o755)
            process = self.run_binary(directory, f"exec sleep {self.EARLY_BINARY}\n", self.EARLY_DEADLINE, runner=runner)
            out, err = process.communicate(timeout=30)
            self.assertEqual(process.returncode, 130, out + err)
            self.assertEqual(self.watchdog_sleeps(self.EARLY_BINARY) + self.watchdog_sleeps(self.EARLY_DEADLINE), [])
            self.assertEqual(list(directory.glob("*.pipe")), [])

    def test_failing_binaries_outside_github_actions_print_no_annotations(self):
        with tempfile.TemporaryDirectory(prefix="failing-binaries-") as temporary:
            directory = Path(temporary)
            fixtures = {"failing-fixture": self.FAILING_FIXTURE, "passing-fixture": self.PASSING_FIXTURE}
            result = self.run_binaries(directory, fixtures, github_actions=False)
            self.assertIn(result.returncode, (1, 123), result.stdout + result.stderr)
            failing = "catalyst-test: failing-fixture exited with status 101; failed tests: a::breaks"
            summary = result.stdout.split(f"catalyst-test: failed with status {result.returncode}", 1)[1].splitlines()[1:]
            self.assertEqual(summary, [failing])
            self.assertNotIn("::error", result.stdout + result.stderr)

    def test_passing_binaries_report_no_failure(self):
        with tempfile.TemporaryDirectory(prefix="passing-binaries-") as temporary:
            directory = Path(temporary)
            fixtures = {"passing-fixture": self.PASSING_FIXTURE, "other-passing-fixture": self.PASSING_FIXTURE}
            result = self.run_binaries(directory, fixtures, github_actions=True)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertEqual((directory / "failures").read_text(), "")
            self.assertIn("passing-fixture: ok. 1 passed; 0 failed", result.stdout)
            self.assertIn("other-passing-fixture: ok. 1 passed; 0 failed", result.stdout)
            self.assertNotIn("catalyst-test: failed", result.stdout + result.stderr)
            self.assertNotIn("::error", result.stdout + result.stderr)

    def test_binary_runner_slices_partition_all_tests_disjointly_and_fail_closed(self):
        with tempfile.TemporaryDirectory(prefix="sliced-binary-") as temporary:
            directory = Path(temporary)
            recorded = directory / "executed.txt"
            tests = [f"mod_{i % 3}::case_{i:02d}" for i in range(13)]
            ignored = ["mod_0::ignored_case"]
            mock_bin = directory / "catalyst_shop-deadbeef"
            mock_bin.write_text(
                f"#!/usr/bin/env python3\n"
                f"import sys\n"
                f"tests = {tests!r}\n"
                f"ignored = {ignored!r}\n"
                f"args = sys.argv[1:]\n"
                f"if args == ['--list', '--format', 'terse']:\n"
                f"    for t in tests + ignored:\n"
                f"        print(f'{{t}}: test')\n"
                f"    print('mod_0::bench_case: benchmark')\n"
                f"    sys.exit(0)\n"
                f"assert args and args[0] == '--exact', f'unexpected args: {{args}}'\n"
                f"selected = args[1:]\n"
                f"ran = [t for t in selected if t in tests]\n"
                f"ign = [t for t in selected if t in ignored]\n"
                f"with open({str(recorded)!r}, 'a') as fh:\n"
                f"    for t in ran:\n"
                f"        fh.write(t + '\\n')\n"
                f"print(f'test result: ok. {{len(ran)}} passed; 0 failed; {{len(ign)}} ignored; 0 measured; 0 filtered out; finished in 0.01s')\n"
            )
            mock_bin.chmod(0o755)

            for parts in (3, 6, 20):
                recorded.write_text("")
                outputs = []
                for part in range(1, parts + 1):
                    res = subprocess.run(
                        [ROOT / "tooling/catalyst-test-binary.sh", f"{mock_bin}\tslice={part}/{parts}", directory, "4", "4"],
                        capture_output=True, text=True,
                        env={**os.environ, "CATALYST_TEST_BINARY_TIMEOUT": "30"},
                    )
                    self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
                    self.assertIn(f"catalyst_shop-deadbeef[{part}/{parts}]: ok.", res.stdout)
                    outputs.append(res.stdout)
                executed = recorded.read_text().splitlines()
                self.assertEqual(sorted(executed), sorted(tests), f"parts={parts}")
                self.assertEqual(len(executed), len(tests), f"duplicate execution for parts={parts}")

            # Invalid slice specs fail closed.
            for bad in ("0/3", "4/3", "1/0", "a/3", "1/b", "01/3"):
                with self.subTest(bad=bad):
                    res = subprocess.run(
                        [ROOT / "tooling/catalyst-test-binary.sh", f"{mock_bin}\tslice={bad}", directory, "4", "4"],
                        capture_output=True, text=True,
                    )
                    self.assertEqual(res.returncode, 1)
                    self.assertIn("invalid slice", res.stderr)

            # Malformed or duplicate --list output fails closed.
            for bad_out in ("garbage line\n", "dup: test\ndup: test\n", ""):
                bad_bin = directory / "bad_list"
                bad_bin.write_text(f"#!/usr/bin/env python3\nprint({bad_out!r}, end='')\n")
                bad_bin.chmod(0o755)
                res = subprocess.run(
                    [ROOT / "tooling/catalyst-test-binary.sh", f"{bad_bin}\tslice=1/2", directory, "4", "4"],
                    capture_output=True, text=True,
                )
                self.assertEqual(res.returncode, 1, res.stdout + res.stderr)

            # Timeout watchdog kills a stuck sliced binary cleanly and labels the slice.
            hang_bin = directory / "hang_slice"
            hang_bin.write_text(
                "#!/usr/bin/env python3\n"
                "import sys, time\n"
                "if sys.argv[1:] == ['--list', '--format', 'terse']:\n"
                "    print('a::ok: test\\nb::hang: test')\n"
                "    sys.exit(0)\n"
                "print('test b::hang has been running for over 60 seconds', flush=True)\n"
                "time.sleep(60)\n"
            )
            hang_bin.chmod(0o755)
            res = subprocess.run(
                [ROOT / "tooling/catalyst-test-binary.sh", f"{hang_bin}\tslice=2/2", directory, "4", "4"],
                capture_output=True, text=True,
                env={**os.environ, "CATALYST_TEST_BINARY_TIMEOUT": "1"},
            )
            self.assertEqual(res.returncode, 1)
            self.assertIn("catalyst-test: hang_slice[2/2] ran past the 1s deadline; unfinished tests: b::hang", res.stdout)


if __name__ == "__main__":
    unittest.main()
