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
        self.assertIn("services/abgen/smoke.py --image", checks)
        self.assertIn("services/abgen/worker_smoke.py --image", checks)
        self.assertEqual(job.count("actions/upload-artifact@"), 1)
        self.assertIn("actions/upload-artifact@", upload)
        self.assertIn("name: abgen-lambda-${{ github.sha }}", upload)
        self.assertEqual(re.findall(r"runner.temp }}/abgen/(\S+)", upload), ["image.tar.gz", "SHA256SUMS"])
        self.assertIn("overwrite: true", upload)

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
                case "$*" in
                    "services/abgen/smoke.py --image abgen-lambda:test") return "$SMOKE" ;;
                    "services/abgen/worker_smoke.py --image abgen-lambda:test") return "$WORKER" ;;
                    *) return 1 ;;
                esac
            }
        """
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "abgen"
            out.mkdir()
            archive = out / "image.tar.gz"
            checksum = out / "SHA256SUMS"
            for arch, smoke, worker in [
                ("linux/amd64", 0, 0), ("linux/arm64", 1, 0), ("linux/arm64", 0, 1),
                ("linux/arm64", 0, 0), ("linux/arm64", 0, 0),
            ]:
                with self.subTest(arch=arch, smoke=smoke, worker=worker):
                    data = gzip.compress(b"fixture", mtime=0)
                    archive.write_bytes(data)
                    result = subprocess.run(
                        ["bash", "-eo", "pipefail", "-c", textwrap.dedent(fixture) + verify],
                        env=dict(os.environ, RUNNER_TEMP=tmp, ARCH=arch, SMOKE=str(smoke), WORKER=str(worker)),
                    )
                    if arch != "linux/arm64" or smoke or worker:
                        self.assertNotEqual(result.returncode, 0)
                        self.assertFalse(checksum.exists())
                    else:
                        self.assertEqual(result.returncode, 0)
                        self.assertEqual(checksum.read_bytes(), f"{hashlib.sha256(data).hexdigest()}  image.tar.gz\n".encode())
