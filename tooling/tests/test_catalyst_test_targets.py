"""Compare the shard planner with Cargo's test executables."""
import io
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


class TargetPlanTests(unittest.TestCase):
    def test_local_batches_keep_the_original_assignment_even_for_partial_last_batches(self):
        planner = runpy.run_path(str(ROOT / "tooling/catalyst-test-targets.py"))
        batches = planner["batches"]
        binary = "/deps/catalyst_shop-012abc"
        for target in ("/deps/sockets_1-abc", "/deps/unknown-abc", "/deps/catalyst_shop_worker-abc"):
            self.assertEqual(list(batches(target)), [target])
        for size in (0, 1, 31, 67, 3317):
            tests = list(range(size))
            for part, total in ((1, 1), (1, 2), (2, 2), (3, 5)):
                line = binary if total == 1 else f"{binary}\tslice={part}/{total}"
                for _ in range(2):
                    entries = list(batches(line))
                    self.assertGreater(len(entries), 1)
                    ran = []
                    for entry in entries:
                        path, spec = entry.split("\tslice=")
                        self.assertEqual(path, binary)
                        i, n = map(int, spec.split("/"))
                        ran.extend(tests[i - 1::n])
                    self.assertEqual(sorted(ran), tests[part - 1::total])

    def test_storage_starts_the_final_unsliced_group_without_changing_the_assignment(self):
        tool = ROOT / "tooling/catalyst-test-targets.py"
        prefix = ["/deps/first-123", "/deps/node_1-fab"]
        short = ["/deps/config-123", "/deps/catalyst_storage_tools-456"]
        storage = "/deps/catalyst_storage-789"
        socket = "/deps/sockets_1-abc"
        plan = prefix + short + [storage, socket]
        sliced = [f"{prefix[1]}\tslice={part}/6" for part in range(1, 7)]
        for jobs in ("1", "2", "3", "4", ""):
            with self.subTest(jobs=jobs):
                result = subprocess.run(
                    [sys.executable, str(tool), "batches"], check=True, text=True,
                    input="\n".join(plan) + "\n", capture_output=True,
                    env={**os.environ, "CATALYST_TEST_JOBS": jobs},
                )
                tail = [storage, *short] if jobs == "3" else [*short, storage]
                self.assertEqual(result.stdout.splitlines(), [prefix[0], *sliced, *tail, socket])

    def test_feature_owners_remain_selected(self):
        planner = runpy.run_path(str(ROOT / "tooling/catalyst-test-targets.py"))
        packages = [{"name": f"catalyst-{name}", "targets": [{"name": name, "kind": ["lib"]}]}
                    for name in ("a", "b", "c", "d", "unused")]
        args = ["--workspace", "--features", "catalyst-a/foo,catalyst-b/bar catalyst-c/baz",
                "--features", "catalyst-d/qux"]
        with mock.patch.object(subprocess, "check_output",
                               side_effect=[json.dumps({"packages": packages}), "root|", "root|"]):
            self.assertEqual(planner["exclusions"](args, set()), ["--exclude", "catalyst-unused"])

    def test_failed_cargo_probe_falls_back_to_full_build(self):
        planner = ROOT / "tooling/catalyst-test-targets.py"
        metadata = json.dumps({"packages": [{"name": "catalyst-unused", "targets": []}]})
        for command in (["plan", "--workspace"], ["exclude", "--workspace", "--"]):
            for probe in ("metadata", "tree"):
                error = subprocess.CalledProcessError(101, ["cargo", probe])
                responses = [error] if probe == "metadata" else [metadata, error]
                with self.subTest(command=command, probe=probe), mock.patch.object(sys, "argv", [str(planner), *command]), \
                        mock.patch.object(subprocess, "check_output", side_effect=responses), \
                        mock.patch("sys.stdout", new_callable=io.StringIO) as output, \
                        mock.patch("sys.stderr", new_callable=io.StringIO) as diagnostic:
                    runpy.run_path(str(planner), run_name="__main__")
                    self.assertEqual(output.getvalue(), "")
                    self.assertIn(probe, diagnostic.getvalue())

    def test_shard_inventory_matches_cargo_with_a_feature_gated_integration_test(self):
        planner = [sys.executable, str(ROOT / "tooling/catalyst-test-targets.py")]
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            (directory / "Cargo.toml").write_text(
                '[package]\nname="sample"\nversion="0.1.0"\nedition="2024"\n'
                '[features]\nextra=[]\n[[test]]\nname="optional"\npath="tests/optional.rs"\n'
                'required-features=["extra"]\n'
            )
            for filename in ("src/lib.rs", "tests/ordinary.rs", "tests/optional.rs"):
                path = directory / filename
                path.parent.mkdir(exist_ok=True)
                path.write_text("#[test] fn present() {}\n")
            subprocess.run(["cargo", "generate-lockfile", "--offline"], cwd=directory, check=True)
            for features in ([], ["--features", "extra"]):
                arguments = ["--workspace", *features]
                planned = subprocess.check_output([*planner, "plan", *arguments], cwd=directory, text=True)
                built = subprocess.check_output(
                    ["cargo", "test", "--locked", "--offline", *arguments, "--no-run", "--message-format=json"],
                    cwd=directory, text=True,
                )
                artifacts = []
                for line in built.splitlines():
                    unit = json.loads(line)
                    if unit.get("executable") and unit["profile"]["test"]:
                        target = unit["target"]
                        source = Path(target["src_path"]).relative_to(directory.resolve())
                        artifacts.append((str(source), target["kind"][0], unit["executable"]))
                inventory = [row.split("\t") for row in planned.splitlines()]
                self.assertCountEqual([(src, kind) for src, kind, _ in inventory],
                                      [(src, kind) for src, kind, _ in artifacts])
                (directory / "inventory").write_text(planned)
                (directory / "artifacts").write_text("".join("\t".join(row) + "\n" for row in artifacts))
                (directory / "shard").write_text("test/ordinary\n")
                resolved = subprocess.check_output(
                    [*planner, "resolve", "shard", "inventory", "artifacts"], cwd=directory, text=True,
                )
                self.assertEqual(resolved.strip(), next(path for src, _, path in artifacts if src == "tests/ordinary.rs"))

    def test_skips_only_unassigned_harnesses_and_preserves_dependency_features(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            tooling = root / "tooling"
            tooling.mkdir()
            for name in ("catalyst-test.sh", "catalyst-test-targets.py"):
                shutil.copy2(ROOT / "tooling" / name, tooling / name)
            (tooling / "catalyst-test-durations.tsv").touch()
            workspace = root / "services/catalyst"
            (workspace / "src").mkdir(parents=True)
            (workspace / "Cargo.toml").write_text(
                '[package]\nname="sample"\nversion="0.1.0"\nedition="2024"\n'
                '[workspace]\nmembers=["a","b"]\n'
                '[dependencies]\ncatalyst-a={path="a"}\n'
            )
            (workspace / "src/lib.rs").touch()
            (workspace / "src/main.rs").write_text("fn main() {}")
            for name in ("a", "b"):
                (workspace / name / "src").mkdir(parents=True)
                (workspace / name / "Cargo.toml").write_text(
                    f'[package]\nname="catalyst-{name}"\nversion="0.1.0"\nedition="2024"\n'
                )
                (workspace / name / "src/lib.rs").touch()
            inventory = root / "inventory"

            def build(index):
                subprocess.run(["cargo", "generate-lockfile", "--offline"], cwd=workspace, check=True)
                subprocess.run([tooling / "catalyst-test.sh", "--write-inventory", inventory, "--", "--workspace"],
                               env={**os.environ, "CATALYST_TEST_SHARD": f"{index}/2", "CATALYST_TEST_DOC_SHARD": "1",
                                    "CARGO_TARGET_DIR": str(workspace / "target")}, check=True)
                return {(unit["target"]["name"], unit["target"]["kind"][0])
                        for unit in map(json.loads, inventory.read_text().splitlines())
                        if unit.get("executable") and unit["profile"]["test"]}

            self.assertEqual(build(1), {("catalyst_a", "lib"), ("sample", "lib")})
            self.assertEqual(build(2), {("catalyst_b", "lib"), ("sample", "lib"), ("sample", "bin")})
            # Removing b would now disable a feature in the assigned library.
            with (workspace / "a/Cargo.toml").open("a") as manifest:
                manifest.write('[features]\nextra=[]\n')
            with (workspace / "b/Cargo.toml").open("a") as manifest:
                manifest.write('[dev-dependencies]\ncatalyst-a={path="../a",features=["extra"]}\n')
            self.assertIn(("catalyst_b", "lib"), build(1))

    def test_inventory_build_includes_mandatory_targets_from_other_shards(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            tooling = root / "tooling"
            tooling.mkdir()
            for name in ("catalyst-test.sh", "catalyst-test-targets.py"):
                shutil.copy2(ROOT / "tooling" / name, tooling / name)
            (tooling / "catalyst-test-durations.tsv").touch()
            workspace = root / "services/catalyst"
            (workspace / "tests").mkdir(parents=True)
            (workspace / "src").mkdir()
            (workspace / "Cargo.toml").write_text('[package]\nname="sample"\nversion="0.1.0"\nedition="2024"\n')
            for source in ("src/lib.rs", "tests/first.rs", "tests/second.rs", "tests/third.rs"):
                (workspace / source).write_text('#[test] fn inventory_only() { panic!("test executed"); }')
            subprocess.run(["cargo", "generate-lockfile", "--offline"], cwd=workspace, check=True)
            inventory = root / "artifacts.jsonl"

            def compile_inventory(*extra):
                subprocess.run([tooling / "catalyst-test.sh", "--write-inventory", inventory, *extra, "--", "--workspace"],
                               env={**os.environ, "CATALYST_TEST_SHARD": "1/2", "CATALYST_TEST_DOC_SHARD": "1",
                                    "CARGO_TARGET_DIR": str(workspace / "target")}, check=True)
                return {unit["target"]["name"] for line in inventory.read_text().splitlines()
                        if (unit := json.loads(line)).get("executable") and unit["target"]["kind"] == ["test"]}

            assigned = compile_inventory()
            missing = {"first", "second", "third"} - assigned
            self.assertTrue(assigned and missing)
            extra = sorted(missing)[0]
            self.assertEqual(compile_inventory(extra), assigned | {extra})

            for args in ([], ["--"], [str(inventory), "first"]):
                with self.subTest(args=args):
                    result = subprocess.run([tooling / "catalyst-test.sh", "--write-inventory", *args],
                                            capture_output=True, text=True)
                    self.assertEqual(result.returncode, 2)
                    self.assertIn("usage: catalyst-test.sh --write-inventory", result.stderr)

            examples = workspace / "examples"
            examples.mkdir()
            broken = examples / "broken.rs"
            broken.write_text("fn main() {}")
            self.assertEqual(compile_inventory(), assigned)
            self.assertFalse(any(unit.get("target", {}).get("kind") == ["example"]
                                 for unit in map(json.loads, inventory.read_text().splitlines())))
            broken.write_text('compile_error!("example compiled"); fn main() {}')
            self.assertEqual(compile_inventory(extra), assigned | {extra})

            # An example explicitly marked as a test must still run through Cargo.
            manifest = workspace / "Cargo.toml"
            original = manifest.read_text()
            manifest.write_text(original + '[[example]]\nname="broken"\ntest=true\n')
            with self.assertRaises(subprocess.CalledProcessError):
                compile_inventory()
            manifest.write_text(original)
            broken.unlink()

            dependency = root / "dependency"
            (dependency / "src").mkdir(parents=True)
            (dependency / "src/lib.rs").touch()
            (dependency / "Cargo.toml").write_text(
                '[package]\nname="dependency"\nversion="0.1.0"\nedition="2024"\n[features]\ngate=[]\n'
            )
            with (workspace / "Cargo.toml").open("a") as manifest:
                manifest.write('[dependencies]\ndependency={path="../../dependency",features=["gate"]}\n'
                               '[[test]]\nname="gated"\npath="tests/gated.rs"\nrequired-features=["dependency/gate"]\n')
            (workspace / "tests/gated.rs").touch()
            subprocess.run(["cargo", "generate-lockfile", "--offline"], cwd=workspace, check=True)
            self.assertEqual(compile_inventory(), {"first", "second", "third", "gated"})

    def test_sliced_binary_runs_every_test_once_across_real_cargo_shards(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            tooling = root / "tooling"
            tooling.mkdir()
            for name in ("catalyst-test.sh", "catalyst-test-targets.py", "catalyst-test-binary.sh"):
                shutil.copy2(ROOT / "tooling" / name, tooling / name)
            (tooling / "catalyst-test-durations.tsv").write_text("src/lib.rs\tlib\t300\t6\n")
            workspace = root / "services/catalyst"
            (workspace / "src").mkdir(parents=True)
            (workspace / "Cargo.toml").write_text(
                '[package]\nname="sample"\nversion="0.1.0"\nedition="2024"\n'
            )
            marker_dir = root / "ran"
            marker_dir.mkdir()
            tests_src = [
                'fn mark(name: &str) {',
                '    let dir = std::path::PathBuf::from(std::env::var("MARKER_DIR").unwrap());',
                '    std::fs::OpenOptions::new().create_new(true).write(true).open(dir.join(name)).unwrap();',
                '}',
            ]
            expected = []
            for i in range(10):
                name = f"case_{i:02d}"
                expected.append(name)
                tests_src.append(f'#[test] fn {name}() {{ mark("{name}"); }}')
            tests_src.append('#[test] #[ignore] fn ignored_case() { mark("ignored_case"); }')
            (workspace / "src/lib.rs").write_text("\n".join(tests_src) + "\n")
            subprocess.run(["cargo", "generate-lockfile", "--offline"], cwd=workspace, check=True)

            outputs = []
            for shard in ("1/3", "2/3", "3/3"):
                res = subprocess.run(
                    [tooling / "catalyst-test.sh", "--workspace"],
                    env={
                        **os.environ,
                        "CATALYST_TEST_SHARD": shard,
                        "CATALYST_TEST_DOC_SHARD": "2",
                        "CARGO_TARGET_DIR": str(workspace / "target"),
                        "MARKER_DIR": str(marker_dir),
                    },
                    capture_output=True, text=True, check=True,
                )
                outputs.append(res.stdout)

            ran = sorted(p.name for p in marker_dir.iterdir())
            self.assertEqual(ran, expected)
            combined = "\n".join(outputs)
            for part in range(1, 7):
                self.assertIn(f"[{part}/6]: ok.", combined)
