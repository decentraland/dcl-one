"""The guard that keeps the native test suite in Explorer CI whole.

The name selects this file in that workflow's "Integration guards" job, which every pull request
runs: the guard's other call is inside the step it checks, so an edit there could skip it.
"""
import importlib.util
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("regressions", ROOT / "tooling/dev-regressions.py")
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)


class BevyWorkflowGuardTests(unittest.TestCase):
    def test_bevy_runtime_is_in_the_enabled_expected_job_and_step(self):
        workflow = (ROOT / ".github/workflows/bevy-explorer-ci.yml").read_text()
        guard.validate_bevy_workflow(workflow)
        command = "          " + guard.BEVY + "\n"
        for bad in [workflow.replace("    name: Test Suite", "    if: false\n    name: Test Suite"),
                    workflow.replace("  test:\n", "  renamed-test:\n"),
                    workflow.replace(command, ""), workflow + command,
                    workflow.replace(command, "        if: false\n" + command),
                    workflow.replace(command, "          echo disabled\n"),
                    workflow.replace("test_runner=()", "test_runner=(true)"),
                    workflow.replace("--parallel-avatar", "--skip-avatar"),
                    workflow.replace(command, "          test_runner=(true)\n" + command),
                    workflow.replace("runtime_features=()", "runtime_features=(--lib)"),
                    workflow.replace("DCL_TEST_REQUIRE_SCENE_HOST_SANDBOX: '1'",
                                     "DCL_TEST_REQUIRE_SCENE_HOST_SANDBOX: '0'"),
                    workflow.replace("runtime_features=(--features", "runtime_features=(--exclude dcl_wasmtime --features"),
                    workflow.replace("dcl_deno_ipc/embed-scene-runtime", "dcl_deno_ipc/v8"),
                    workflow.replace(command, "          runtime_features=(--lib)\n" + command),
                    workflow.replace('if ! cargo test --all "${runtime_features[@]}"', "if ! cargo test --all")]:
            with self.subTest(bad=bad[-100:]), self.assertRaises(ValueError):
                guard.validate_bevy_workflow(bad)

    def test_bevy_runtime_cannot_end_early_or_hide_a_failure(self):
        workflow = (ROOT / ".github/workflows/bevy-explorer-ci.yml").read_text()
        before, start, job = workflow.partition("\n  test:\n")
        command = "          " + guard.BEVY + "\n"
        reset = "          test_runner=()\n"
        name = "    name: Test Suite\n"
        step = "      - name: Run the native test suite\n"
        defaults = "    defaults:\n      run:\n        working-directory: rendering/bevy-explorer/source\n        shell: bash\n"
        for change, old, new in [
                ("exit before the tests", command, "          exit 0\n" + command),
                ("ignore errors", reset, "          set +e\n" + reset),
                ("set the runner before its reset", reset, "          test_runner=(true)\n" + reset),
                ("let the step fail", step, step + "        continue-on-error: true\n"),
                ("let the job fail", name, "    continue-on-error: true\n" + name),
                ("let the job fail, with a quoted key", name, '    "continue-on-error": true\n' + name),
                ("change the step's shell", step, step + "        shell: bash {0}\n"),
                ("change the job's shell", defaults, defaults.replace("shell: bash", "shell: bash {0}"))]:
            with self.subTest(change):
                self.assertIn(old, job)
                with self.assertRaisesRegex(ValueError, "native Bevy"):
                    guard.validate_bevy_workflow(before + start + job.replace(old, new, 1))

    def test_bevy_runtime_step_accepts_comments(self):
        workflow = (ROOT / ".github/workflows/bevy-explorer-ci.yml").read_text()
        command = "          " + guard.BEVY + "\n"
        for commented in ["          # In the script.\n" + command, command + "      # Before the next step.\n"]:
            with self.subTest(commented=commented[-60:]):
                guard.validate_bevy_workflow(workflow.replace(command, commented))


if __name__ == "__main__":
    unittest.main()
