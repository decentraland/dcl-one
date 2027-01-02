"""Test the archive handoff locally without Docker, AWS or a GitHub upload."""

import gzip
import hashlib
import os
from pathlib import Path
import re
import subprocess
import tempfile
import textwrap
import unittest

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = ROOT / ".github/workflows/abgen.yml"


class LambdaArchiveTests(unittest.TestCase):
    def test_only_successful_main_pushes_supply_the_deployment_artifact(self):
        source = WORKFLOW.read_text()
        triggers, job = source.split("jobs:\n")
        self.assertEqual(re.findall(r"^  (\w+):$", triggers, re.MULTILINE), ["pull_request", "push"])
        self.assertIn("branches: [main]", triggers)
        self.assertEqual(triggers.count("'services/abgen/**'"), 2)
        self.assertIn("permissions:\n  contents: read", triggers)
        self.assertNotIn("continue-on-error", job)
        self.assertEqual(job.count("if:"), 1)
        gate = "if: github.event_name == 'push' && github.ref == 'refs/heads/main'"
        checks, upload = job.split(gate)
        self.assertIn("checks.aarch64-linux.lambda-tests", checks)
        self.assertIn("smoke.py --image", checks)
        self.assertEqual(job.count("actions/upload-artifact@"), 1)
        self.assertIn("actions/upload-artifact@", upload)
        self.assertIn("name: abgen-lambda-${{ github.sha }}", upload)
        self.assertEqual(re.findall(r"runner.temp }}/abgen/(\S+)", upload), ["image.tar.gz", "SHA256SUMS"])
        self.assertIn("overwrite: true", upload)

    def test_all_converter_checks_gate_the_archive(self):
        source = WORKFLOW.read_text()
        # A failure in the single job must prevent archive creation and retention.
        checks, image = source.split("      - name: Build the Lambda image")
        self.assertEqual(re.findall(r"^  (\w+):$", checks.split("jobs:\n")[1], re.M), ["lambda"])
        self.assertNotIn("if:", checks)
        self.assertIn("actions/upload-artifact@", image)
        commands = re.findall(r"^        run: (nix build .*checks\.aarch64-linux\..*)$", checks, re.M)
        expected = ["lambda-tests", "nextest", "clippy", "fmt", "no-node-spawn", "native-sanity"]
        fixture = """
            nix() {
                for arg in "$@"; do
                    case "$arg" in
                        ./services/abgen#checks.aarch64-linux.*)
                            echo "${arg##*.}"
                            if [ "${arg##*.}" = "$FAILED" ]; then return 1; fi ;;
                        build|--no-link|-L) ;;
                        *) return 2 ;;
                    esac
                done
            }
        """
        for failed in ["", *expected, ""]:
            with self.subTest(failed=failed):
                result = subprocess.run(
                    ["bash", "-e", "-c", textwrap.dedent(fixture) + "\n".join(commands) + "\necho image"],
                    text=True, capture_output=True, env=dict(os.environ, FAILED=failed),
                )
                if failed:
                    self.assertEqual(result.returncode, 1, result.stderr)
                    self.assertNotIn("image", result.stdout.splitlines())
                else:
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(result.stdout.splitlines(), [*expected, "image"])

    def test_only_superseded_pr_builds_are_cancelled(self):
        source = WORKFLOW.read_text()
        self.assertIn("group: abgen-${{ github.event_name == 'pull_request' && github.ref || github.sha }}", source)
        self.assertIn("cancel-in-progress: ${{ github.event_name == 'pull_request' }}", source)

    def test_node_spawn_check_fails_on_a_match_or_missing_sources(self):
        check = (ROOT / "services/abgen/nix/checks.nix").read_text()
        script = check.split('runCommand "abgen-no-node-spawn" { } ' + "''", 1)[1].split("'';", 1)[0]
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "crate/src"
            source.mkdir(parents=True)
            for command in ["cargo", "node", "npm", None]:
                with self.subTest(command=command):
                    code = source / "main.rs"
                    if command:
                        code.write_text(f'Command::new("{command}");')
                    else:
                        code.unlink()
                        source.rmdir()
                    out = Path(tmp) / str(command)
                    result = subprocess.run(
                        ["bash", "-e", "-c", script],
                        env=dict(os.environ, src=tmp, out=str(out)), capture_output=True,
                    )
                    self.assertEqual(result.returncode == 0, command == "cargo")
                    self.assertEqual(out.exists(), command == "cargo")

    def test_repeat_and_failed_image_checks(self):
        steps = re.findall(r"(?ms)^        run: \|\n(.*?)(?=^      - )", WORKFLOW.read_text())
        verify, = [textwrap.dedent(s) for s in steps if "sha256sum" in s]
        fixture = """
            docker() {
                case "$1" in
                    load) echo 'Loaded image: abgen-lambda:test' ;;
                    image) echo "$ARCH" ;;
                    *) return 1 ;;
                esac
            }
            python3() {
                test "$*" = "services/abgen/smoke.py --image abgen-lambda:test"
                return "$SMOKE"
            }
        """
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "abgen"
            out.mkdir()
            archive = out / "image.tar.gz"
            checksum = out / "SHA256SUMS"
            for arch, smoke in [("linux/amd64", 0), ("linux/arm64", 1), ("linux/arm64", 0), ("linux/arm64", 0)]:
                with self.subTest(arch=arch, smoke=smoke):
                    data = gzip.compress(b"fixture", mtime=0)
                    archive.write_bytes(data)
                    result = subprocess.run(
                        ["bash", "-eo", "pipefail", "-c", textwrap.dedent(fixture) + verify],
                        env=dict(os.environ, RUNNER_TEMP=tmp, ARCH=arch, SMOKE=str(smoke)),
                    )
                    if arch != "linux/arm64" or smoke:
                        self.assertNotEqual(result.returncode, 0)
                        self.assertFalse(checksum.exists())
                    else:
                        self.assertEqual(result.returncode, 0)
                        self.assertEqual(checksum.read_bytes(), f"{hashlib.sha256(data).hexdigest()}  image.tar.gz\n".encode())
