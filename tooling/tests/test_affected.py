"""Exercise the local selector in an isolated checkout with no application dependencies."""
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
SELECTOR = ROOT / "tooling/test-affected.py"
PLAY = "apps/bevy-explorer/src/play"


class AffectedTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.git("init", "-q")
        self.git("config", "user.email", "test@example.com")
        self.git("config", "user.name", "Test")
        self.write(".gitignore", ".agent-work/\n")
        self.commit()

    def git(self, *args):
        subprocess.run(["git", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=disabled-hooks", *args],
                       cwd=self.root, check=True, capture_output=True)

    def write(self, name, text=""):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    def commit(self):
        self.git("add", ".")
        self.git("commit", "-qm", "fixture")

    def invoke(self, code=0, **options):
        env = {k: v for k, v in os.environ.items() if k not in ("PLAN", "FILES", "BASE")}
        result = subprocess.run([sys.executable, str(SELECTOR)],
                                env={**env, **options}, cwd=self.root, text=True,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        self.assertEqual(result.returncode, code, result.stdout)
        return result.stdout

    def test_selects_direct_consumers_and_local_tests_across_projects(self):
        self.write("library/shop/cart/store.test.ts")
        self.write("apps/sites/src/cart.test.ts", 'import { add } from "@shop/cart/store";')
        self.write(f"{PLAY}/test/other.test.ts", 'import "./cart";')
        self.write("library/ui/apps/shop/checkout/purchase/cart.test.ts", 'import "@shop/cart/store";')
        self.commit()
        self.write("library/shop/cart/store.ts")
        self.git("add", "library/shop/cart/store.ts")
        self.write("library/ui/apps/shop/Summary.test.tsx")
        plan = self.invoke(PLAN="1")
        for token in ("shop-core", "sites", "components", "cart.test.ts", "store.test.ts", "Summary.test.tsx"):
            self.assertIn(token, plan)
        self.assertNotIn("other.test.ts", plan)
        self.assertFalse((self.root / ".agent-work").exists())

    def test_scoped_ui_alias_and_unmapped_project(self):
        self.write("apps/sites/src/component.test.ts", 'import "@dcl/one-ui/components/Cart"')
        self.write("apps/sites/src/index.test.ts", 'import "@dcl/one-ui"')
        self.commit()
        self.write("library/ui/components/Cart.tsx")
        self.write("library/ui/index.ts")
        self.write("library/catalyst-api/example.test.ts")
        plan = self.invoke(PLAN="1")
        self.assertIn("component.test.ts <- library/ui/components/Cart.tsx", plan)
        self.assertIn("index.test.ts <- library/ui/index.ts", plan)
        self.assertIn("Needs a separate check", plan)
        self.assertIn("example.test.ts", plan)

    def test_rename_and_committed_changes(self):
        self.write("apps/sites/src/old.ts")
        self.write("apps/sites/src/old.test.ts")
        self.write("apps/sites/src/new.test.tsx")
        self.commit()
        self.git("mv", "apps/sites/src/old.ts", "apps/sites/src/new.ts")
        self.commit()
        plan = self.invoke(PLAN="1", BASE="HEAD~1")
        self.assertIn("old.test.ts", plan)
        self.assertIn("new.test.tsx", plan)
        self.invoke(1, PLAN="1", BASE="absent")

    def test_broad_and_unknown_selections_do_not_start_tests(self):
        self.write("apps/sites/src/test-setup.ts")
        self.assertIn("test-setup.ts", self.invoke(2))
        for i in range(21):
            self.write(f"apps/sites/src/page{i}.test.ts")
        self.assertIn("20", self.invoke(2))
        plan = self.invoke(PLAN="1", FILES="apps/sites/src/page1.test.ts")
        self.assertNotIn("page2.test.ts", plan)
        self.invoke(2, FILES="apps/sites/src/missing.test.ts")

    def test_selects_only_local_sources_by_default_and_respects_spaces(self):
        self.write("apps/sites/src/before.test.ts")
        self.commit()
        self.write("apps/sites/src/before.test.ts", "// edited")
        self.write("apps/sites/src/new test.ts")
        self.write("apps/sites/src/new test.test.ts")
        self.write(".agent-work/ignore.test.ts")
        plan = self.invoke(PLAN="1")
        self.assertIn("before.test.ts", plan)
        self.assertIn("new test.test.ts", plan)
        self.assertNotIn("ignore.test.ts", plan)
        self.assertNotIn("before.test.ts", self.invoke(PLAN="1", FILES="'apps/sites/src/new test.ts'"))

    def test_groups_rust_targets_and_checks_web_readers(self):
        self.write("services/catalyst/Cargo.toml")
        self.write("services/catalyst/shop/Cargo.toml")
        self.write("services/catalyst/tests/node_2.rs", "mod billing;")
        self.write("library/shop/checkout/lib/reportedText.test.ts")
        self.write(f"{PLAY}/test/reader.test.ts",
                   'readFileSync(join(__dirname, "../../../../../services/catalyst/shop/src/market/catalog.rs"))')
        self.commit()
        self.write("services/catalyst/shop/src/reported.rs")
        self.write("services/catalyst/shop/src/market/catalog.rs")
        self.write("services/catalyst/tests/billing.rs")
        self.write("services/catalyst/tests/shop/policy.rs")
        plan = self.invoke(PLAN="1")
        for token in ("market::catalog::", "--lib", "--test node_2", "billing::",
                      "--test shop", "policy::", "reportedText.test.ts", "reader.test.ts"):
            self.assertIn(token, plan)
        self.assertNotIn("--workspace", plan)

    def test_prerequisites_and_unknown_files_do_not_disappear(self):
        self.write("apps/sites/vitest.config.ts")
        self.write("schemas/30_shop.sql")
        self.write("library/web-core/auth/user.test.ts")
        self.write(f"{PLAY}/test/checkout.browser.test.ts")
        self.write("library/ui/apps/hud/header.test.tsx")
        plan = self.invoke(PLAN="1")
        for token in ("vitest.config.ts", "30_shop.sql", "web-core", "play-browser", "play-shared"):
            self.assertIn(token, plan)
        self.assertIn("Needs a separate check", plan)

    def test_large_direct_fanout_is_plan_only(self):
        for i in range(21):
            self.write(f"apps/sites/src/page{i}.test.ts", 'import "./shared"')
        self.commit()
        self.write("apps/sites/src/shared.ts")
        self.assertIn("21 test files", self.invoke(PLAN="1"))
        self.assertIn("Selection exceeds", self.invoke(2))
        self.assertFalse((self.root / ".agent-work").exists())

    def test_records_success_and_propagates_failures(self):
        self.write("tooling/tests/__init__.py")
        path = "tooling/tests/test_sample.py"
        self.write(path, "import unittest\nclass Case(unittest.TestCase):\n    def test_run(self): pass\n")
        self.commit()
        self.write("tooling/sample.py")
        self.invoke()
        self.write(path, "raise AssertionError('broken')\n")
        self.invoke(1)
        log = (self.root / ".agent-work/test-affected.jsonl").read_text().splitlines()
        records = [json.loads(line) for line in log]
        self.assertEqual([r["result"] for r in records], ["passed", "failed"])
        self.assertTrue(all(r["selected"] == 1 and r["seconds"] >= 0 for r in records))


class RunnerTests(unittest.TestCase):
    def test_limits_cargo_and_excludes_similar_module_names(self):
        run = runpy.run_path(str(SELECTOR))["run_rust"]
        listing = "price::first: test\nprice::second: test\nother_price::wrong: test\n"
        with mock.patch.object(subprocess, "check_output", return_value=listing), mock.patch.object(subprocess, "run") as call:
            call.return_value.stdout = "test price::first ... ok\ntest price::second ... ok\n"
            run("services/catalyst/shop", ("--lib",), ["price::"])
            args = call.call_args.args[0]
            call.return_value.stdout = "test price::first ... ignored\n"
            with self.assertRaisesRegex(ValueError, "ignored"):
                run("services/catalyst/shop", ("--lib",), ["price::"])
        self.assertEqual(args[args.index("-j") + 1], "2")
        self.assertIn("--test-threads=2", args)
        self.assertEqual(args[args.index("--exact") + 1:], ["price::first", "price::second"])

    def test_missing_and_broad_cargo_filters_stop_after_listing(self):
        run = runpy.run_path(str(SELECTOR))["run_rust"]
        for listing in ("", "other::case: test", "".join(f"a::test{i}: test\n" for i in range(101))):
            with mock.patch.object(subprocess, "check_output", return_value=listing), mock.patch.object(subprocess, "run") as call:
                with self.assertRaises(ValueError):
                    run("services/catalyst/shop", ("--lib",), ["a::"])
                call.assert_not_called()

    def test_vitest_must_run_every_selected_file(self):
        run = runpy.run_path(str(SELECTOR))["run_web"]
        with tempfile.TemporaryDirectory() as tmp:
            runner = Path(tmp, "node_modules/vitest/vitest.mjs")
            runner.parent.mkdir(parents=True)
            runner.touch()

            def incomplete(args, **kwargs):
                self.assertIn("--maxWorkers=2", args)
                report = next(arg.split("=", 1)[1] for arg in args if arg.startswith("--outputFile="))
                Path(report).write_text(json.dumps({"testResults": [
                    {"name": args[-2], "assertionResults": [{"status": "passed"}]},
                    {"name": args[-1], "assertionResults": [{"status": "pending"}]},
                ]}))

            with mock.patch.object(subprocess, "run", side_effect=incomplete):
                with self.assertRaisesRegex(ValueError, "b.test.ts"):
                    run(tmp, "sites", ["a.test.ts", "b.test.ts"])
