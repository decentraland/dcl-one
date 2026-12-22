"""Synthetic offline publication transfers; no production data or services."""

import hashlib
import io
import json
import http.server
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
import urllib.parse
import zipfile

from tooling.migration import generated_files as files


class GeneratedFiles(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.source = self.root / "export"
        self.source.mkdir()
        self.roots = {family: self.root / family for family in files.FAMILIES}
        for root in self.roots.values():
            root.mkdir()
        self.inventory = self.root / "inventory.json"
        self.entries = []

    def add(self, key, body=b"bundle", family="asset-bundles", **metadata):
        origin = self.source / family / key
        origin.parent.mkdir(parents=True, exist_ok=True)
        origin.write_bytes(body)
        entry = dict(family=family, key=key, source=f"{family}/{key}", size=len(body),
                     sha256=hashlib.sha256(body).hexdigest(), **metadata)
        self.entries.append(entry)
        return origin

    def manifest(self, **changes):
        body = dict(exitCode=0, version="v49", files=["bundle_mac"])
        body.update(changes)
        return self.add("manifest/entity_mac.json", json.dumps(body).encode())

    def archive(self, realm, body=b"mesh", crc=7):
        stream = io.BytesIO()
        with zipfile.ZipFile(stream, "w", compression=zipfile.ZIP_STORED) as archive:
            archive.writestr("0,0-spec.json", json.dumps(dict(crc=crc, imposters={})))
            archive.writestr("0,0.boimp", body)
            archive.writestr("0,0-floor.boimp", b"floor")
        key = f"realms/{urllib.parse.quote(realm, safe='-_.~')}/0/0,0.7.zip"
        return self.add(key, stream.getvalue(), "imposters", realm=realm)

    def save(self):
        self.inventory.write_text(json.dumps(dict(schema_version=1, snapshot="fixture-1",
                                                  scope="synthetic required objects", entries=self.entries)))

    def run_transfer(self, copy=True):
        self.save()
        return files.transfer(self.inventory, self.roots, self.source if copy else None)

    def test_exact_copy_retry_and_verify_without_source(self):
        self.add("v49/assets/bundle_mac")
        self.add("v49/entity/screenshot.png", b"image")
        self.manifest(files=["bundle_mac", "screenshot.png"])
        result = self.run_transfer()
        self.assertEqual(result["errors"], [])
        self.assertEqual(result["copied"], 3)
        self.assertEqual(self.run_transfer()["kept"], 3)
        # A new verifier process needs only the publications and inventory.
        self.source.rename(self.root / "retained-source")
        self.assertEqual(self.run_transfer(copy=False)["verified"], 3)

    def test_interrupted_transfer_retries_without_publishing_manifest(self):
        self.add("v49/assets/bundle_mac")
        self.add("v49/entity/scene.json", b"scene")
        self.manifest(files=["bundle_mac", "scene.json"])
        original = files.copy_one
        calls = 0

        def interrupted(*args):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise KeyboardInterrupt
            return original(*args)

        with patch.object(files, "copy_one", interrupted), self.assertRaises(KeyboardInterrupt):
            self.run_transfer()
        self.assertFalse((self.roots["asset-bundles"] / "manifest/entity_mac.json").exists())
        self.assertEqual(self.run_transfer()["errors"], [])
        self.assertEqual(self.run_transfer(copy=False)["verified"], 3)

    def test_interrupt_during_copy_leaves_no_partial_key(self):
        self.add("v49/assets/bundle_mac", b"x" * (files.CHUNK + 1))

        def interrupted(stream, size, output=None):
            output.write(stream.read(17))
            raise KeyboardInterrupt

        with patch.object(files, "digest", interrupted), self.assertRaises(KeyboardInterrupt):
            self.run_transfer()
        self.assertEqual(list(self.roots["asset-bundles"].rglob(".transfer-*")), [])
        self.assertFalse((self.roots["asset-bundles"] / "v49/assets/bundle_mac").exists())
        self.assertEqual(self.run_transfer()["errors"], [])

    def test_abrupt_exit_leaves_only_hidden_sibling_and_retry_succeeds(self):
        self.add("v49/assets/bundle_mac")
        self.manifest()
        self.save()
        script = """
import os, sys
from pathlib import Path
from tooling.migration import generated_files as files
def die(stream, size, output=None):
    output.write(stream.read(3))
    output.flush()
    os._exit(9)
files.digest = die
# Avoid manifest preflight so the injected exit occurs during an ordinary-file write.
files.transfer(Path(sys.argv[1]), {'asset-bundles': Path(sys.argv[2])}, Path(sys.argv[3]))
"""
        # A separate inventory allows the child to reach the first file without reading a manifest.
        partial = self.root / "partial.json"
        document = json.loads(self.inventory.read_text())
        document["entries"] = document["entries"][:1]
        partial.write_text(json.dumps(document))
        result = subprocess.run([sys.executable, "-c", script, str(partial),
                                 str(self.roots["asset-bundles"]), str(self.source)], capture_output=True)
        self.assertEqual(result.returncode, 9, result.stderr)
        self.assertFalse((self.roots["asset-bundles"] / "v49/assets/bundle_mac").exists())
        self.assertTrue(list(self.roots["asset-bundles"].rglob(".transfer-*")))
        self.assertFalse(self.run_transfer()["errors"])
        self.assertEqual(self.run_transfer(copy=False)["verified"], 2)

    def test_missing_and_corrupt_sources_withhold_manifest(self):
        for defect in ("missing", "corrupt"):
            with self.subTest(defect=defect):
                origin = self.add(f"v49/assets/{defect}_mac")
                self.manifest(files=[f"{defect}_mac"])
                if defect == "missing":
                    origin.unlink()
                else:
                    origin.write_bytes(b"broken")
                result = self.run_transfer()
                self.assertTrue(result["errors"])
                self.assertFalse((self.roots["asset-bundles"] / "manifest/entity_mac.json").exists())
                self.entries.clear()

    def test_conflicts_are_not_overwritten_including_manifests(self):
        self.add("v49/assets/bundle_mac")
        self.manifest()
        self.assertFalse(self.run_transfer()["errors"])
        target = self.roots["asset-bundles"] / "v49/assets/bundle_mac"
        target.write_bytes(b"other!")
        self.assertTrue(self.run_transfer()["errors"])
        self.assertEqual(target.read_bytes(), b"other!")
        target.write_bytes(b"bundle")
        manifest = self.roots["asset-bundles"] / "manifest/entity_mac.json"
        manifest.write_bytes(b"earlier publication")
        self.assertTrue(self.run_transfer()["errors"])
        self.assertEqual(manifest.read_bytes(), b"earlier publication")

    def test_manifest_dependency_must_be_in_inventory(self):
        self.manifest()
        target = self.roots["asset-bundles"] / "v49/assets/bundle_mac"
        target.parent.mkdir(parents=True)
        target.write_bytes(b"not inventoried")
        result = self.run_transfer()
        self.assertIn("omitted", result["errors"][0]["error"])
        self.assertFalse((self.roots["asset-bundles"] / "manifest/entity_mac.json").exists())

    def test_failed_or_malformed_manifests_are_not_published(self):
        for changes in (dict(exitCode=1), dict(exitCode=None), dict(exitCode=False),
                        dict(version="current"), dict(files=[]), dict(files=["../private"])):
            with self.subTest(changes=changes):
                self.entries.clear()
                self.manifest(**changes)
                self.assertTrue(self.run_transfer()["errors"])
                self.assertEqual(list(self.roots["asset-bundles"].iterdir()), [])

    def test_partial_success_manifest_and_entity_scoped_dependency(self):
        self.add("v51/entity/wearable_windows")
        self.manifest(exitCode=12, version="v51", files=["wearable_windows"])
        self.assertFalse(self.run_transfer()["errors"])

    def test_identical_tiles_in_distinct_realms_remain_distinct(self):
        self.archive("https://realm.example.test/main", b"main mesh")
        self.archive("https://realm.example.test/other", b"other mesh")
        self.assertEqual(self.run_transfer()["verified"], 2)
        targets = [self.roots[e["family"]] / e["key"] for e in self.entries]
        self.assertNotEqual(targets[0].read_bytes(), targets[1].read_bytes())
        self.assertFalse(self.run_transfer(copy=False)["errors"])

    def test_incomplete_archive_and_wrong_crc_fail(self):
        self.archive("https://realm.example.test/main", crc=8)
        self.assertTrue(self.run_transfer()["errors"])
        self.assertFalse(any(self.roots["imposters"].rglob("*.zip")))
        self.entries.clear()
        stream = io.BytesIO()
        with zipfile.ZipFile(stream, "w") as archive:
            archive.writestr("0,0-spec.json", '{"crc":7}')
        self.add("realms/main/0/0,0.7.zip", stream.getvalue(), "imposters", realm="main")
        self.assertIn("incomplete", self.run_transfer()["errors"][0]["error"])
        self.entries.clear()
        self.add("realms/main/0/0,0.7.zip", b"not a zip", "imposters", realm="main")
        self.assertTrue(self.run_transfer()["errors"])

    def test_duplicates_unsafe_keys_and_wrong_realms_fail(self):
        self.add("v49/assets/bundle_mac")
        self.entries.append(dict(self.entries[0]))
        with self.assertRaisesRegex(ValueError, "duplicate"):
            self.run_transfer()
        self.entries.pop()
        for key in ("../private", "v49/../secret", "v49/.hidden", "v49/a?token=x", "bevy/a"):
            self.entries[0]["key"] = key
            with self.assertRaises(ValueError):
                self.run_transfer()
        self.entries.clear()
        self.archive("realm-a")
        self.entries[0]["realm"] = "realm-b"
        with self.assertRaisesRegex(ValueError, "realm"):
            self.run_transfer()

    def test_source_and_destination_symlinks_fail(self):
        origin = self.add("v49/assets/bundle_mac")
        outside = self.root / "outside"
        outside.write_bytes(b"bundle")
        origin.unlink()
        origin.symlink_to(outside)
        self.assertTrue(self.run_transfer()["errors"])
        origin.unlink()
        origin.write_bytes(b"bundle")
        (self.roots["asset-bundles"] / "v49/assets").rmdir()
        (self.roots["asset-bundles"] / "v49").rmdir()
        (self.roots["asset-bundles"] / "v49").symlink_to(self.source, target_is_directory=True)
        self.assertTrue(self.run_transfer()["errors"])

    def test_overlapping_roots_fail(self):
        self.add("v49/a")
        self.roots["asset-bundles"] = self.source
        with self.assertRaisesRegex(ValueError, "overlap"):
            self.run_transfer()

    def test_cli_incomplete_transfer_returns_failure_and_reports_omissions(self):
        origin = self.add("v49/assets/bundle_mac")
        origin.unlink()
        self.save()
        command = [sys.executable, str(Path(files.__file__)), "copy", "--inventory", str(self.inventory),
                   "--from-dir", str(self.source), "--asset-bundles-dir", str(self.roots["asset-bundles"])]
        self.assertEqual(subprocess.run(command, capture_output=True).returncode, 2)
        result = subprocess.run(command + ["--offline"], capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(json.loads(result.stdout)["errors"][0]["key"], "v49/assets/bundle_mac")

    def test_http_verifier_checks_replacement_static_server_process(self):
        self.add("v49/assets/bundle_mac")
        self.manifest()
        self.archive("https://realm.example.test/main")
        self.archive("https://realm.example.test/other", b"other realm mesh")
        self.assertFalse(self.run_transfer()["errors"])
        web = self.root / "web"
        web.mkdir()
        (web / "ab-cdn").symlink_to(self.roots["asset-bundles"], target_is_directory=True)
        (web / "bvimposters").mkdir()
        (web / "bvimposters/imposters").symlink_to(self.roots["imposters"], target_is_directory=True)
        # This static fixture proves verifier behavior, not Catalyst's routing or mount durability.
        for _ in range(2):
            with subprocess.Popen([sys.executable, "-m", "http.server", "0", "--bind", "127.0.0.1",
                                   "--directory", str(web)], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                  text=True, env={**os.environ, "PYTHONUNBUFFERED": "1"}) as server:
                try:
                    line = server.stdout.readline()
                    port = int(line.split(" port ")[1].split(" ")[0])
                    result = files.verify_http(self.inventory, f"http://127.0.0.1:{port}")
                    self.assertEqual(result["errors"], [])
                    self.assertEqual(result["verified"], 4)
                finally:
                    server.terminate()
                    server.wait(timeout=5)
        (self.roots["asset-bundles"] / "v49/assets/bundle_mac").unlink()
        self.assertTrue(self.run_transfer(copy=False)["errors"])

    def test_http_redirect_is_not_accepted_as_destination_coverage(self):
        self.add("v49/a")
        self.save()

        class Redirect(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(302)
                self.send_header("Location", "https://upstream.example.test/source")
                self.end_headers()

            def log_message(self, *_):
                pass

        with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Redirect) as server:
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            try:
                result = files.verify_http(self.inventory, f"http://127.0.0.1:{server.server_port}")
                self.assertIn("redirected", result["errors"][0]["error"])
            finally:
                server.shutdown()
                thread.join()


if __name__ == "__main__":
    unittest.main()
