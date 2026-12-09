"""Tests for Catalyst Rust crate-graph test selection."""
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]


def load_selector():
    spec = importlib.util.spec_from_file_location("catalyst_crate_select", ROOT / "tooling/catalyst-crate-select.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


CS = load_selector()


class CatalystCrateSelectTests(unittest.TestCase):
    def test_leaf_and_feature_crate_closures_on_real_workspace(self):
        # Standalone leaf crate under services/catalyst/ pulls in itself plus whole-workspace
        # source-scanning observers (catalyst-db, catalyst-shared, catalyst-worlds) without
        # expanding their reverse closures; clippy stays strictly on catalyst-multiplayer.
        res_mp = CS.select_crates(["services/catalyst/multiplayer/src/lib.rs"], (), ROOT)
        self.assertEqual(res_mp["mode"], "selected")
        self.assertEqual(
            res_mp["packages"],
            ["catalyst-db", "catalyst-multiplayer", "catalyst-shared", "catalyst-worlds"],
        )
        self.assertEqual(res_mp["clippy_packages"], ["catalyst-multiplayer"])
        self.assertEqual(res_mp["clippy_ts_packages"], [])

        # Builder change pulls in catalyst-builder, catalyst, and workspace source scanners
        # (including catalyst-shared's every_blob_writer_names_its_write_plane).
        res_builder = CS.select_crates(["services/catalyst/builder/src/lib.rs"], (), ROOT)
        self.assertEqual(res_builder["mode"], "selected")
        for expected in ("catalyst", "catalyst-builder", "catalyst-db", "catalyst-shared", "catalyst-worlds"):
            self.assertIn(expected, res_builder["packages"])
        self.assertNotIn("catalyst-comms", res_builder["packages"])
        self.assertEqual(res_builder["clippy_packages"], ["catalyst", "catalyst-builder"])

        # Feature crate pulls in itself + catalyst root (both declare ts features), not unrelated crates.
        res_shop = CS.select_crates(["services/catalyst/shop/src/lib.rs"], (), ROOT)
        self.assertEqual(res_shop["mode"], "selected")
        self.assertIn("catalyst-shop", res_shop["packages"])
        self.assertIn("catalyst", res_shop["packages"])
        self.assertIn("catalyst-shared", res_shop["packages"])
        self.assertNotIn("catalyst-social", res_shop["packages"])
        self.assertNotIn("catalyst-comms", res_shop["packages"])
        self.assertEqual(res_shop["clippy_ts_packages"], ["catalyst", "catalyst-shop"])

        # Core crate (catalyst-db) affects >=75% of crates -> fails open to full workspace.
        res_db = CS.select_crates(["services/catalyst/db/src/lib.rs"], (), ROOT)
        self.assertEqual(res_db["mode"], "full")

    def test_cross_crate_fixtures_and_shared_exclusions_on_real_workspace(self):
        # Shared Catalyst fixtures fail open to the full workspace (covering concat!, format!, include_str!).
        for fixture in (
            "services/catalyst/tests/fixtures/conformance/social/provider-boundary-source-cases.json",
            "services/catalyst/tests/fixtures/conformance/worlds/worlds-sniff.tsv",
            "services/catalyst/tests/fixtures/shop/estate-execution-7824033.json",
            "services/catalyst/tests/fixtures/shop/rounding-vectors.json",
        ):
            self.assertEqual(CS.select_crates([fixture], (), ROOT)["mode"], "full", fixture)

        # Excluded crate set is shared directly with tooling/dev-regressions.py.
        dev_reg = CS.load_module("dev-regressions.py", "dev_regressions")
        self.assertEqual(CS.excluded_node_crates(), frozenset(dev_reg.EXCLUDED_PACKAGES))

    def test_fail_open_guards(self):
        f = ["services/catalyst/shop/src/lib.rs"]
        self.assertEqual(CS.select_crates(f, (), ROOT, event="push")["mode"], "full")
        self.assertEqual(CS.select_crates(f, (), ROOT, full_label=True)["mode"], "full")
        self.assertEqual(CS.select_crates(["schemas/places.json"], (), ROOT)["mode"], "full")
        self.assertEqual(
            CS.select_crates(["DATABASE.md", "services/catalyst/message-router/src/lib.rs"], (), ROOT)["mode"],
            "full",
        )
        self.assertEqual(CS.select_crates(["services/catalyst/shop/Cargo.toml"], (), ROOT)["mode"], "full")
        self.assertEqual(CS.select_crates(["services/catalyst/clippy.toml"], (), ROOT)["mode"], "full")
        self.assertEqual(CS.select_crates(["services/catalyst/Cargo.lock"], (), ROOT)["mode"], "full")
        self.assertEqual(CS.select_crates(f, f, ROOT)["mode"], "full")
        self.assertEqual(
            CS.select_crates(["docs/openapi.json"], (), ROOT, rust_refs={"docs/openapi.json"})["mode"],
            "full",
        )

        # Fixture markdown files under tests/fixtures/ are NOT skipped as docs and fail open to full workspace.
        res_fix = CS.select_crates(
            ["services/catalyst/multiplayer/src/lib.rs", "services/catalyst/tests/fixtures/example.md"],
            (), ROOT,
        )
        self.assertEqual(res_fix["mode"], "full")

    def test_target_deps_workspace_renames_and_cross_crate_refs(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ws = root / "services/catalyst"
            for d in ("alpha/src", "beta/src", "gamma/src", "excluded/src"):
                (ws / d).mkdir(parents=True)
            (ws / "Cargo.toml").write_text(
                '[package]\nname="catalyst"\nversion="0.1.0"\nedition="2024"\n'
                '[workspace]\nmembers = ["*", "alpha", "beta", "gamma"]\nexclude = ["excluded"]\n'
                '[workspace.dependencies]\nalpha_alias = { package = "alpha", path = "alpha" }\n'
            )
            (ws / "src").mkdir(exist_ok=True)
            (ws / "src/lib.rs").write_text("")
            (ws / "alpha/Cargo.toml").write_text('[package]\nname="alpha"\nversion="0.1.0"\nedition="2024"\n')
            (ws / "alpha/src/lib.rs").write_text("")
            (ws / "beta/Cargo.toml").write_text(
                '[package]\nname="beta"\nversion="0.1.0"\nedition="2024"\n'
                '[target.\'cfg(unix)\'.dependencies]\nalpha_alias = { workspace = true }\n'
            )
            (ws / "beta/src/lib.rs").write_text("")
            (ws / "gamma/Cargo.toml").write_text('[package]\nname="gamma"\nversion="0.1.0"\nedition="2024"\n')
            # Cross-crate literal path reference (including leading `/` concat!) + parent dir scanner.
            (ws / "gamma/src/lib.rs").write_text(
                'const REF: &str = concat!(env!("DCL_ONE_ROOT"), "/services/catalyst/beta/src/lib.rs");\n'
            )
            (ws / "excluded/Cargo.toml").write_text('[package]\nname="excluded"\nversion="0.1.0"\nedition="2024"\n')
            (ws / "excluded/src/lib.rs").write_text("")

            pkg_dir, rdeps, _ = CS.workspace_metadata(root)
            self.assertNotIn("excluded", pkg_dir)
            self.assertIn("beta", rdeps["alpha"])
            specific, dir_obs = CS.collect_cross_crate_path_refs(root, pkg_dir)
            self.assertIn("gamma", specific["services/catalyst/beta/src/lib.rs"])
            self.assertEqual(dict(dir_obs), {})

            res = CS.select_crates(["services/catalyst/beta/src/lib.rs"], (), root)
            self.assertEqual(res["mode"], "selected")
            self.assertEqual(res["packages"], ["beta", "gamma"])

    @unittest.skipUnless(shutil.which("cargo"), "cargo required")
    def test_package_selection_end_to_end_in_catalyst_test_sh(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tooling = root / "tooling"
            tooling.mkdir()
            for name in ("catalyst-test.sh", "catalyst-test-targets.py", "catalyst-test-binary.sh"):
                shutil.copy2(ROOT / "tooling" / name, tooling / name)
            (tooling / "catalyst-test-durations.tsv").touch()

            ws = root / "services/catalyst"
            (ws / "src").mkdir(parents=True)
            (ws / "alpha/src").mkdir(parents=True)
            (ws / "beta/src").mkdir(parents=True)
            (ws / "Cargo.toml").write_text(
                '[package]\nname="catalyst"\nversion="0.1.0"\nedition="2024"\n'
                '[workspace]\nmembers = ["alpha", "beta"]\nresolver = "2"\n'
                '[features]\ntest-support = []\n'
            )
            (ws / "src/lib.rs").write_text('#[test] fn root_ok() {}\n')
            (ws / "alpha/Cargo.toml").write_text('[package]\nname="alpha"\nversion="0.1.0"\nedition="2024"\n')
            (ws / "beta/Cargo.toml").write_text('[package]\nname="beta"\nversion="0.1.0"\nedition="2024"\n')
            (ws / "alpha/src/lib.rs").write_text('#[test] fn alpha_ok() {}\n')
            (ws / "beta/src/lib.rs").write_text('#[test] fn beta_fails() { panic!("beta should not run"); }\n')
            subprocess.run(["cargo", "generate-lockfile", "--offline"], cwd=ws, check=True)

            # Selecting only leaf `alpha` strips `--features catalyst/test-support`, skips `beta`, and works across 3 shards (including empty shards 2/3 & 3/3).
            for shard in ("1/3", "2/3", "3/3"):
                subprocess.run(
                    [tooling / "catalyst-test.sh", "--workspace", "--features", "catalyst/test-support"],
                    env={
                        **os.environ,
                        "CATALYST_TEST_SHARD": shard,
                        "CATALYST_TEST_DOC_SHARD": "2",
                        "CATALYST_TEST_PACKAGES": "alpha",
                        "CARGO_TARGET_DIR": str(ws / "target"),
                    },
                    check=True,
                )

            # Selecting `catalyst` + `alpha` keeps `--features catalyst/test-support` intact.
            subprocess.run(
                [tooling / "catalyst-test.sh", "--workspace", "--features", "catalyst/test-support"],
                env={
                    **os.environ,
                    "CATALYST_TEST_SHARD": "1/1",
                    "CATALYST_TEST_DOC_SHARD": "1",
                    "CATALYST_TEST_PACKAGES": "catalyst alpha",
                    "CARGO_TARGET_DIR": str(ws / "target"),
                },
                check=True,
            )

            # Verify --write-inventory ignores CATALYST_TEST_PACKAGES and inventories the full workspace.
            inv = root / "inventory.jsonl"
            subprocess.run(
                [tooling / "catalyst-test.sh", "--write-inventory", inv, "--", "--workspace", "--features", "catalyst/test-support"],
                env={
                    **os.environ,
                    "CATALYST_TEST_SHARD": "1/1",
                    "CATALYST_TEST_DOC_SHARD": "1",
                    "CATALYST_TEST_PACKAGES": "alpha",
                    "CARGO_TARGET_DIR": str(ws / "target"),
                },
                check=True,
            )
            names = {
                json.loads(line)["target"]["name"]
                for line in inv.read_text().splitlines()
                if json.loads(line).get("executable")
            }
            self.assertEqual(names, {"catalyst", "alpha", "beta"})


if __name__ == "__main__":
    unittest.main()
