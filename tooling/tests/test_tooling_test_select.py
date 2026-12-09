"""Tests for static dependency-graph selection and parallel execution of tooling tests."""
import importlib.util
from pathlib import Path
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]


def load_selector():
    spec = importlib.util.spec_from_file_location("tooling_test_select", ROOT / "tooling/tooling-test-select.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


TS = load_selector()


def write_tree(root, files):
    for rel, content in files.items():
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")


class ToolingTestSelectTests(unittest.TestCase):
    def test_selects_transitive_tooling_and_repo_dependents(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, {
                "tooling/alpha.py": "CFG = 'infra/dev/conf.sh'\n",
                "tooling/beta.py": "APP = 'apps/sites'\n",
                "tooling/tests/test_alpha.py": "import tooling.alpha\n",
                "tooling/tests/test_beta.py": "import tooling.beta\n",
                "tooling/tests/test_gamma.py": "X = 1\n",
                "infra/dev/conf.sh": "echo ok\n",
                "apps/sites/index.ts": "export const x = 1;\n",
            })

            r1 = TS.select_tooling_tests(["tooling/alpha.py"], (), root)
            self.assertEqual(r1["mode"], "selected")
            self.assertEqual(r1["modules"], ["tooling.tests.test_alpha"])

            r2 = TS.select_tooling_tests(["infra/dev/conf.sh"], (), root)
            self.assertEqual(r2["mode"], "selected")
            self.assertEqual(r2["modules"], ["tooling.tests.test_alpha"])

            # Broad app root constant in beta.py does not spuriously trigger test_beta.
            r3 = TS.select_tooling_tests(["apps/sites/index.ts"], (), root)
            self.assertEqual(r3["mode"], "none")

    def test_fail_open_guards(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, {
                "tooling/a.py": "X = 1\n",
                "tooling/unmapped.py": "Y = 2\n",
                "tooling/tests/test_a.py": "import tooling.a\n",
                "tooling/tests/test_b.py": "Z = 3\n",
            })
            self.assertEqual(TS.select_tooling_tests(["tooling/a.py"], (), root, event="push")["mode"], "full")
            self.assertEqual(TS.select_tooling_tests(["tooling/a.py"], (), root, full_label=True)["mode"], "full")
            self.assertEqual(TS.select_tooling_tests(["flake.nix"], (), root)["mode"], "full")
            self.assertEqual(TS.select_tooling_tests(["tooling/a.py"], ["tooling/a.py"], root)["mode"], "full")
            self.assertEqual(TS.select_tooling_tests(["tooling/unmapped.py"], (), root)["mode"], "full")

    def test_real_repo_isolates_heavy_suites(self):
        # Pure Sites UI edit skips Bevy patched-sources (>120s) and Postgres dev/migration suites.
        res_sites = TS.select_tooling_tests(["apps/sites/src/features/home/HomePage.tsx"], (), ROOT)
        self.assertEqual(res_sites["mode"], "selected")
        self.assertLess(len(res_sites["modules"]), 10)
        self.assertNotIn("tooling.tests.test_bevy_patched_sources", res_sites["modules"])
        self.assertNotIn("tooling.tests.test_dev", res_sites["modules"])
        self.assertNotIn("tooling.tests.test_migration", res_sites["modules"])

        # Editing dev.py selects test_dev; editing schema migrations selects migration tests.
        res_dev = TS.select_tooling_tests(["tooling/dev.py"], (), ROOT)
        self.assertEqual(res_dev["mode"], "selected")
        self.assertIn("tooling.tests.test_dev", res_dev["modules"])

        res_mig = TS.select_tooling_tests(["schemas/migrations/001.sql"], (), ROOT)
        self.assertEqual(res_mig["mode"], "selected")
        self.assertIn("tooling.tests.test_migration", res_mig["modules"])
        self.assertIn("tooling.tests.test_camera_migration", res_mig["modules"])

        # Multiline parenthesized imports (test_camera_migration -> migration_harness -> migrate.py).
        res_mig_py = TS.select_tooling_tests(["tooling/migration/migrate.py"], (), ROOT)
        self.assertEqual(res_mig_py["mode"], "selected")
        self.assertIn("tooling.tests.test_migration", res_mig_py["modules"])
        self.assertIn("tooling.tests.test_camera_migration", res_mig_py["modules"])

        # Non-.py tooling data files (.json/.toml/.txt) are tracked and never silently skipped.
        res_json = TS.select_tooling_tests(["tooling/dev-regressions.json"], (), ROOT)
        self.assertEqual(res_json["mode"], "selected")
        self.assertIn("tooling.tests.test_dev_regressions", res_json["modules"])

        res_floor = TS.select_tooling_tests(["tooling/ui-token-floor.json"], (), ROOT)
        self.assertEqual(res_floor["mode"], "selected")
        self.assertIn("tooling.tests.test_ui_standards", res_floor["modules"])

        # Glob-bearing repo paths (e.g. 'library/dcl-*' in test_image_cache.py) expand properly.
        res_dcl = TS.select_tooling_tests(["library/dcl-auth/src/lib.rs"], (), ROOT)
        self.assertEqual(res_dcl["mode"], "selected")
        self.assertIn("tooling.tests.test_image_cache", res_dcl["modules"])
        self.assertIn("tooling.tests.test_dev_ci", res_dcl["modules"])

        # Helper modules under tooling/tests/ propagate repo refs to importing tests.
        res_ingest = TS.select_tooling_tests(["services/catalyst/social/src/notifications/ingest.rs"], (), ROOT)
        self.assertIn("tooling.tests.test_migration", res_ingest["modules"])
        self.assertIn("tooling.tests.test_social_service_parity", res_ingest["modules"])

        # Explicit .md fixture files, dotfiles (.gitattributes), and dynamic patch/workflow paths stay selected.
        self.assertIn(
            "tooling.tests.test_social_service_parity",
            TS.select_tooling_tests(["services/catalyst/tests/fixtures/conformance/social/PARITY.md"], (), ROOT)["modules"],
        )
        self.assertIn(
            "tooling.tests.test_hud_shared_inputs",
            TS.select_tooling_tests([".gitattributes"], (), ROOT)["modules"],
        )
        self.assertIn(
            "tooling.tests.test_upstream_drift",
            TS.select_tooling_tests(["rendering/bevy-explorer/patches/example/source.toml"], (), ROOT)["modules"],
        )
        self.assertIn(
            "tooling.tests.test_dev_workflow",
            TS.select_tooling_tests([".github/workflows/metrics-windows.yml"], (), ROOT)["modules"],
        )

    def test_deleted_non_tooling_file_still_selects_referencing_test(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, {
                "tooling/tests/test_play.py": 'P = "infra/packages/play.nix"\n',
                "tooling/tests/test_other.py": "X = 1\n",
            })
            # File is absent on disk (already deleted at HEAD) and listed in deleted.
            res = TS.select_tooling_tests(["infra/packages/play.nix"], ["infra/packages/play.nix"], root)
            self.assertEqual(res["mode"], "selected")
            self.assertEqual(res["modules"], ["tooling.tests.test_play"])

    def test_parallel_runner_propagates_pass_and_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, {
                "tooling/tests/__init__.py": "",
                "tooling/tests/test_ok1.py": "import unittest\nclass T(unittest.TestCase):\n def test_ok(self): pass\n",
                "tooling/tests/test_ok2.py": "import unittest\nclass T(unittest.TestCase):\n def test_ok(self): pass\n",
                "tooling/tests/test_bad.py": "import unittest\nclass T(unittest.TestCase):\n def test_fail(self): self.fail('boom')\n",
            })
            self.assertEqual(
                TS.run_modules_parallel(["tooling.tests.test_ok1", "tooling.tests.test_ok2"], root=root, jobs=2),
                0,
            )
            self.assertNotEqual(
                TS.run_modules_parallel(["tooling.tests.test_ok1", "tooling.tests.test_bad"], root=root, jobs=2),
                0,
            )


if __name__ == "__main__":
    unittest.main()
