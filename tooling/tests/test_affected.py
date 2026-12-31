"""Exercise the local selector in an isolated checkout with no application dependencies."""
import json
import os
from pathlib import Path
import runpy
import shutil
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

    def test_host_aliases_select_direct_consumers_for_their_runner(self):
        self.write(f"{PLAY}/test/exit.test.ts", 'import "../host"')
        self.write(f"{PLAY}/test/favorites.test.ts", 'vi.mock("@shop-host")')
        self.write("library/ui/apps/hud/test/site.test.tsx", 'import { siteUrl } from "@hud-host"')
        self.write("library/explorer-core/test/map.test.ts", 'vi.mock("@hud-host")')
        self.write("apps/sites/src/cart.test.ts", 'import "@shop-host"')
        self.write("library/ui/gallery/test/config.test.ts", 'expect("@hud-host")')
        self.commit()
        self.write(f"{PLAY}/host.ts")
        self.write(f"{PLAY}/shopHost.ts")
        plan = self.invoke(PLAN="1")
        for test in ("exit.test.ts", "site.test.tsx", "map.test.ts"):
            self.assertIn(f"{test} <- {PLAY}/host.ts", plan)
        for test in ("favorites.test.ts", "cart.test.ts"):
            self.assertIn(f"{test} <- {PLAY}/shopHost.ts", plan)
        self.assertNotIn("config.test.ts", plan)
        self.assertNotIn("Needs a separate check", plan)

    def test_ui_component_project_and_config_named_tests(self):
        included = ["library/ui/test/button.test.tsx", "library/ui/gallery/test/page.test.ts",
                    "library/ui/figma/review/test/example.dom.test.tsx", "apps/sites/vite.config.test.ts"]
        excluded = ["library/ui/test/button.build.test.ts", "library/ui/test/consumer/button.test.tsx",
                    "library/ui/gallery/test/hud/canvas.test.tsx", "apps/sites/vite.config.ts"]
        for path in included + excluded:
            self.write(path)
        plan, pending = self.invoke(PLAN="1").split("Needs a separate check")
        self.assertIn("library/ui  components", plan)
        for path in included:
            self.assertIn(f"{path} <- {path}", plan)
        for path in excluded:
            self.assertIn(path, pending)
            self.assertNotIn(f"{path} <-", plan)

    def test_cli_markdown_remains_pending(self):
        path = "apps/dcl-scene-cli/skills/create-scene/SKILL.md"
        self.write(path)
        self.write("docs/page.md")
        output = self.invoke(2)
        self.assertIn(path, output)
        self.assertNotIn("docs/page.md", output)

    def test_livekit_feature_and_missing_services(self):
        self.write("services/catalyst/message-router/Cargo.toml")
        self.commit()
        self.write("services/catalyst/message-router/tests/livekit_e2e.rs")
        self.assertIn("--features livekit --test livekit_e2e", self.invoke(PLAN="1"))
        for key in ("MESSAGE_ROUTER_LIVEKIT_SERVER_BIN", "CATALYST_TEST_DATABASE_URL"):
            env = dict(MESSAGE_ROUTER_LIVEKIT_SERVER_BIN="server", CATALYST_TEST_DATABASE_URL="database")
            env[key] = ""
            output = self.invoke(2, **env)
            self.assertIn(key, output)
            self.assertIn("pending", output)

    def test_python_requires_a_real_pass_in_each_file(self):
        self.write("tooling/tests/test_ok.py",
                   "import unittest\nclass Case(unittest.TestCase):\n    def test_ok(self): pass\n")
        path = "tooling/tests/test_optional.py"
        self.write(path, "import unittest\nclass Case(unittest.TestCase):\n"
                         "    @unittest.skip('service missing')\n    def test_optional(self): pass\n")
        self.assertIn(path, self.invoke(2).split("Needs a separate check")[1])
        self.write(path, "")
        self.assertIn("unittest: pending", self.invoke(2))
        self.write(path, "raise RuntimeError('broken')")
        self.assertIn("unittest: failed", self.invoke(1))
        log = (self.root / ".agent-work/test-affected.jsonl").read_text().splitlines()
        self.assertEqual([json.loads(r)["result"] for r in log], ["pending", "pending", "failed"])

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
        self.write("services/catalyst/shop/src/lib.rs")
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
        self.assertIn("--features test-support --test node_2", plan)
        self.assertIn("--features test-support --test shop", plan)
        self.assertNotIn("shop  --features", plan)

    def test_renamed_module_keeps_old_web_reader_without_old_filter(self):
        crate = "services/catalyst/shop"
        self.write(f"{crate}/Cargo.toml")
        self.write(f"{crate}/src/lib.rs")
        self.write(f"{crate}/src/old.rs")
        self.write("apps/sites/src/reader.test.ts", f'readFileSync("{crate}/src/old.rs")')
        self.commit()
        self.git("mv", f"{crate}/src/old.rs", f"{crate}/src/new.rs")
        plan = self.invoke(PLAN="1")
        self.assertIn("new::", plan)
        self.assertNotIn("old::", plan)
        self.assertIn("reader.test.ts", plan)
        self.assertIn("old.rs", plan.split("Needs a separate check")[-1])

    def test_binary_only_crate_and_external_workspace_members(self):
        self.write("services/catalyst/cast-bot/Cargo.toml")
        for crate in ("library/dcl-auth", "apps/dcl-scene-cli"):
            self.write(f"{crate}/Cargo.toml")
            self.write(f"{crate}/src/lib.rs")
        self.commit()
        self.write("services/catalyst/cast-bot/src/media.rs")
        self.write("library/dcl-auth/src/hash.rs")
        self.write("apps/dcl-scene-cli/tests/build.rs")
        plan = self.invoke(PLAN="1")
        self.assertNotIn("media::", plan)
        self.assertIn("media.rs", plan.split("Needs a separate check")[-1])
        self.assertIn("services/catalyst  -p dcl-auth --lib", plan)
        self.assertIn("services/catalyst  -p dcl-scene-cli --test build", plan)
        self.assertNotIn("test-support", plan)

    def test_unmapped_consumers_stay_visible_alongside_runnable_tests(self):
        self.write("apps/sites/src/engine.test.ts", 'import "@explorer-core/engine/rpc"')
        self.write("rendering/react-web/rpc.test.ts", 'import "@explorer-core/engine/rpc"')
        self.write("library/ui/components/Rpc/Rpc.contract.test.ts", 'import "@explorer-core/engine/rpc"')
        self.commit()
        self.write("library/explorer-core/engine/rpc.ts")
        plan = self.invoke(PLAN="1")
        self.assertIn("1 test files", plan)
        self.assertIn("engine.test.ts", plan)
        pending = plan.split("Needs a separate check", 1)[1]
        self.assertIn("react-web/rpc.test.ts", pending)
        self.assertIn("Rpc.contract.test.ts", pending)

    def test_python_sibling_import_preserves_existing_search_path(self):
        self.write("tooling/tests/helper_fixture.py", "value = 7")
        self.write("extras/external_fixture.py", "value = 7")
        self.commit()
        self.write("tooling/tests/test_sibling.py",
                   "import unittest, helper_fixture, external_fixture\n"
                   "class Case(unittest.TestCase):\n"
                   "    def test_values(self): self.assertEqual(helper_fixture.value, external_fixture.value)\n")
        self.assertIn("Ran 1 test", self.invoke(PYTHONPATH=str(self.root / "extras")))

    @unittest.skipUnless(shutil.which("make"), "requires Make")
    def test_make_preserves_dollars_in_route_names(self):
        path = "apps/sites/src/routes/$slug.test.tsx"
        self.write(path)
        self.write("tooling/test-affected.py", SELECTOR.read_text(encoding="utf-8"))
        self.write("Makefile", (ROOT / "Makefile").read_text(encoding="utf-8"))
        env = {k: v for k, v in os.environ.items() if k not in ("BASE", "MAKEFLAGS", "MAKEOVERRIDES")}
        plan = subprocess.check_output(["make", "test-affected", "PLAN=1", f"FILES={path}"],
                                       env=env, cwd=self.root, text=True)
        self.assertIn(f"{path} <- {path}", plan)

    @unittest.skipIf(os.name == "nt", "uses executable shell fixtures")
    def test_empty_filter_and_failed_group_do_not_suppress_other_tests(self):
        self.write("bin/cargo", """#!/bin/sh
case " $* " in
    *" --list "*) echo 'cart::works: test' ;;
    *" --exact cart::works ") echo 'test cart::works ... ok' ;;
    *) exit 3 ;;
esac
""")
        (self.root / "bin/cargo").chmod(0o755)
        self.write("services/catalyst/shop/Cargo.toml")
        self.write("services/catalyst/shop/src/lib.rs")
        self.commit()
        self.write("services/catalyst/shop/src/empty.rs")
        self.write("services/catalyst/shop/src/cart.rs")
        self.write("apps/sites/src/cart.test.ts")
        # No Vitest install. Its own failure must be reported after Rust.
        path = str(self.root / "bin") + os.pathsep + os.environ["PATH"]
        empty = self.invoke(2, PATH=path, FILES="services/catalyst/shop/src/empty.rs")
        self.assertIn("empty.rs (no matching Rust tests for empty::)", empty)
        self.assertIn("--lib: pending", empty)
        first = self.invoke(1, PATH=path)
        self.assertIn("empty.rs", first)
        self.assertIn("no matching Rust tests", first)
        self.assertIn("test cart::works ... ok", first)
        self.assertIn("apps/sites sites: failed", first)
        self.write("tooling/tests/test_fails.py", "raise RuntimeError('broken')")
        second = self.invoke(1, PATH=path)
        self.assertIn("unittest: failed", second)
        self.assertIn("test cart::works ... ok", second)
        self.assertIn("apps/sites sites: failed", second)
        records = (self.root / ".agent-work/test-affected.jsonl").read_text().splitlines()
        self.assertEqual([json.loads(r)["result"] for r in records],
                         ["pending", "pending", "failed", "failed", "pending", "failed"])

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
            run("services/catalyst/shop", ("--lib",), {"price::": {"price.rs"}}, set())
            args = call.call_args.args[0]
            call.return_value.stdout = "test price::first ... ignored\n"
            with self.assertRaisesRegex(ValueError, "ignored"):
                run("services/catalyst/shop", ("--lib",), {"price::": {"price.rs"}}, set())
        self.assertEqual(args[args.index("-j") + 1], "2")
        self.assertIn("--test-threads=2", args)
        self.assertEqual(args[args.index("--exact") + 1:], ["price::first", "price::second"])

    def test_missing_and_broad_cargo_filters_stop_after_listing(self):
        run = runpy.run_path(str(SELECTOR))["run_rust"]
        for listing in ("", "other::case: test", "".join(f"a::test{i}: test\n" for i in range(101))):
            with mock.patch.object(subprocess, "check_output", return_value=listing), mock.patch.object(subprocess, "run") as call:
                pending = set()
                args = ("services/catalyst/shop", ("--lib",), {"a::": {"a.rs"}}, pending)
                if listing.startswith("a::"):
                    with self.assertRaisesRegex(ValueError, "exceed"):
                        run(*args)
                else:
                    run(*args)
                    self.assertIn("a.rs (no matching Rust tests for a::)", pending)
                call.assert_not_called()

    def test_vitest_distinguishes_skipped_and_missing_files(self):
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
                pending = set()
                run(tmp, "sites", ["a.test.ts", "b.test.ts"], pending)
                self.assertEqual(pending, {"b.test.ts (all Vitest cases skipped)"})
                with self.assertRaisesRegex(ValueError, "a.test.ts"):
                    run(tmp, "sites", ["a.test.ts", "b.test.ts", "c.test.ts"], set())
