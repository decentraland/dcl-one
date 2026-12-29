"""Run the Shop scope experiment against real merge trees and the libtest launcher."""
import json
import os
from pathlib import Path
import runpy
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCOPE = ROOT / "tooling/catalyst-test-scope.py"
CASES = {
    "market::nft_reads::land_listing_tests::the_offers_read_a_bounded_number_of_buffers",
    "market::nft_reads::tests::the_owner_gate_reads_what_the_per_candidate_lookup_reads",
    "market::nft_reads::tests::the_per_source_window_pages_like_the_whole_set",
    "market::nft_reads::tests::the_recently_sold_lane_pages_like_the_whole_set",
}


class ScopeTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.path = "services/catalyst/comms/src/pulse/hardening.rs"
        self.git("init", "-q")
        self.git("config", "user.name", "CI fixture")
        self.git("config", "user.email", "fixture@example.invalid")
        self.git("config", "commit.gpgsign", "false")
        self.env = dict(GITHUB_ACTIONS="true", GITHUB_EVENT_NAME="pull_request", RUNNER_OS="Linux",
                        GITHUB_BASE_REF="ci/audit-shop-query-scope", GITHUB_HEAD_REF="ci/probe-comms-shop-scope",
                        CATALYST_TEST_SHARD="3/3", CATALYST_TEST_BATCHES="1",
                        GITHUB_EVENT_PATH=str(self.root / ".git/event"))
        self.merge([self.path])
        self.packages = [self.package("shop", "shared"), self.package("shared"), self.package("comms")]

    def git(self, *args):
        return subprocess.check_output(["git", *args], text=True, cwd=self.root).strip()

    def merge(self, files):
        for name in files:
            p = self.root / name
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text("base")
        self.git("add", ".")
        self.git("commit", "--allow-empty", "-qm", "base")
        base = self.git("rev-parse", "HEAD")
        for name in files:
            (self.root / name).write_text("head")
        self.git("add", ".")
        self.git("commit", "-qm", "head")
        head = self.git("rev-parse", "HEAD")
        sha = self.git("commit-tree", "HEAD^{tree}", "-p", base, "-p", head, "-m", "merge")
        self.git("checkout", "-q", "--detach", sha)
        self.env["GITHUB_SHA"] = sha
        Path(self.env["GITHUB_EVENT_PATH"]).write_text(json.dumps({
            "pull_request": {"base": {"sha": base}, "head": {"sha": head}, "draft": True}}))

    def package(self, name, *deps):
        base = self.root / "services/catalyst"
        return dict(name=f"catalyst-{name}", manifest_path=str(base / name / "Cargo.toml"),
                    dependencies=[dict(name=f"catalyst-{dep}", path=str(base / dep),
                                       kind="dev", optional=True, rename="alias") for dep in deps])

    def scope(self, **changes):
        trial = runpy.run_path(str(SCOPE))["trial"]
        def metadata():
            return {"packages": self.packages}
        return trial(self.root, {**self.env, **changes}, metadata)

    def test_only_proven_unrelated_change_in_the_draft(self):
        self.assertTrue(self.scope())
        for key, value in (("GITHUB_ACTIONS", ""), ("GITHUB_EVENT_NAME", "push"),
                           ("GITHUB_EVENT_NAME", "workflow_dispatch"), ("RUNNER_OS", "macOS"),
                           ("GITHUB_BASE_REF", "main"), ("GITHUB_HEAD_REF", "other"),
                           ("GITHUB_SHA", "a" * 40), ("CATALYST_TEST_SHARD", "1/1"),
                           ("GITHUB_EVENT_PATH", "/nonexistent"), ("CATALYST_TEST_BATCHES", "0")):
            with self.subTest(key=key):
                self.assertFalse(self.scope(**{key: value}))
        for parent in ("head", "base", "draft"):
            p = Path(self.env["GITHUB_EVENT_PATH"])
            original = p.read_text()
            event = json.loads(original)
            event["pull_request"][parent] = False if parent == "draft" else {"sha": "f" * 40}
            p.write_text(json.dumps(event))
            self.assertFalse(self.scope())
            p.write_text(original)
        self.git("reset", "-q", "--soft", "HEAD^2")
        self.assertFalse(self.scope())

    def test_paths_and_dependency_closure(self):
        for name in ("schemas/x.sql", "Cargo.lock", "foo.rs", "tooling/index-proof/sources.sha256",
                     "services/catalyst/shop/src/lib.rs", "services/catalyst/comms/build.rs"):
            self.merge([self.path, name])
            self.assertFalse(self.scope())
        self.merge([self.path])
        self.packages[1] = self.package("shared", "comms")
        self.assertFalse(self.scope())
        self.packages[0] = self.package("shop", "comms")
        self.assertFalse(self.scope())
        self.packages[0] = self.package("shop", "unknown")
        self.assertFalse(self.scope())
        self.packages.clear()
        self.assertFalse(self.scope())

    def test_real_runner_takes_stride_before_filtering(self):
        names = sorted(CASES | {f"credits::payment_{i}" for i in range(130)} |
                       {"auth::login", "market::nft_reads::tests::new", min(CASES) + "_new"})
        for name, pilot, inventory, excluded in (
                ("catalyst_shop-123abc", "query-audit", names, CASES),
                ("catalyst_shop-123abc", "", names, set()),
                ("catalyst_shop-123abc", "query-audit", sorted(set(names) - {min(CASES)}), set()),
                ("catalyst_shop_extra-123abc", "query-audit", names, set())):
            binary = self.root / name
            binary.write_text("#!/usr/bin/env python3\nimport sys\n"
                              f"names = {inventory!r}\n"
                              "if sys.argv[1] == '--list':\n"
                              "    for n in names: print(n + ': test')\n"
                              "else:\n"
                              "    assert sys.argv[1] == '--exact'\n"
                              "    for n in sys.argv[2:]: print('ran ' + n)\n")
            binary.chmod(0o755)
            for part in {inventory.index(case) % 64 + 1 for case in CASES if case in inventory} | {1, 64}:
                subprocess.run([ROOT / "tooling/catalyst-test-binary.sh", f"{binary}\tslice={part}/64",
                                self.root, "4", "4"], check=True, capture_output=True,
                               env={**os.environ, "CATALYST_TEST_BINARY_TIMEOUT": "0",
                                    "CATALYST_SHOP_SCOPE": pilot})
                lines = (self.root / f"{name}.slice-{part}-64.log").read_text().splitlines()
                self.assertEqual([line[4:] for line in lines if line.startswith("ran ")],
                                 [n for n in inventory[part - 1::64] if n not in excluded])
