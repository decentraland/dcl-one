"""Exercise the workflow selector against real Git trees and a disposable manifest."""
from pathlib import Path
import os
import re
import textwrap
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import guards
import inputs
import staged
import verify


class Review(unittest.TestCase):
    def test_commented_guards_are_rejected(self):
        original = Path.read_text
        for name, guard in [
            (staged.RUNTIME / "walker.rs", "check_end_evidence(&window.logs, &times.value, &header)?;"),
            (staged.SERVICE / "jobs/src/lib.rs", "let _ = self.unlock(change.slot, name).await;"),
            (staged.SERVICE / "jobs/src/lib.rs", 'self.lose_all("the lease connection failed while releasing");'),
        ]:
            for hidden in ["// " + guard, "/* /* nested */ " + guard + " */"]:
                def mutated(path):
                    source = original(path)
                    return source.replace(guard, hidden) if path == name else source
                with self.subTest(hidden=hidden):
                    self.assertEqual(original(name).count(guard), 1)
                    staged.lean()
                    with patch.object(Path, "read_text", mutated), self.assertRaisesRegex(ValueError, "guard"):
                        staged.lean()

    def test_a_commented_fence_or_budget_does_not_hide_the_live_one(self):
        original = Path.read_text
        for name, start, live in [
            (staged.SERVICE / "jobs/src/lib.rs", "    pub async fn check(&self, tx: &mut PgConnection)",
             "    pub async fn check(&self, conn: &mut PgConnection) -> Result<(), FenceError> {\n        Ok(())\n    }"),
            (staged.RUNTIME / "scan.rs", "    pub fn admits(self, estimate: usize)",
             "    pub fn admits(self, _: usize) -> bool {\n        true\n    }"),
        ]:
            source = original(name)
            self.assertEqual(source.count(start), 1)
            guard = start + source.split(start, 1)[1].split("\n    }", 1)[0] + "\n    }"
            for hidden in ["/*" + guard + "*/", re.sub("^", "// ", guard, flags=re.M)]:
                def mutated(path):
                    return source.replace(guard, hidden + "\n" + live) if path == name else original(path)
                with self.subTest(name=name.name, hidden=hidden[:3]):
                    guards.lean()
                    with patch.object(Path, "read_text", mutated), self.assertRaisesRegex(ValueError, "Expected one"):
                        guards.lean()

    def test_comments_are_removed_outside_literals(self):
        for literal in ['"// text"', r'"\\" ', r'"\"/* text"', 'r#"a" // text"#', 'br"\\"', "'\"'", r"'\''",
                        r"'\u{22}'", "b'/'", "&'a str"]:
            with self.subTest(literal=literal):
                self.assertEqual(guards.uncommented(f"f({literal}); // gone\ng();"), f"f({literal}); \ng();")
        for source in ['f("', 'f(r#"a")', "f(/* /* */)"]:
            with self.subTest(source=source), self.assertRaisesRegex(ValueError, "Unterminated"):
                guards.uncommented(source)

    def test_rejects_uncapped_renewal_and_unconfirmed_reduction(self):
        for name, before, after, check in [
            ("admission.rs", "(now + previous.idle).min(previous.stop)", "now + previous.idle", staged.scheduling),
            ("range.rs", "if self.previous_short {", "if true {", staged.adaptive),
        ]:
            check()
            original = Path.read_text
            def mutated(path):
                source = original(path)
                return source.replace(before, after) if path == staged.RUNTIME / name else source
            with patch.object(Path, "read_text", mutated), self.assertRaises(ValueError):
                check()

    def test_idle_guard_rejects_a_changed_undo_threshold(self):
        path = staged.MARKET / "collections_index.rs"
        original = Path.read_text
        def mutated(file):
            source = original(file)
            return source.replace("undone == 0", "undone <= 1") if file == path else source
        staged.idle()
        with patch.object(Path, "read_text", mutated), self.assertRaises((ValueError, KeyError)):
            staged.idle()

    def test_group_width_resets_are_required(self):
        path = staged.MARKET / "chain_group.rs"
        original = Path.read_text
        source = original(path)
        renew = "width = ScanWidth::new(settings.window_blocks, settings.adaptive_windows);"
        before_read = source[source.index("        if readers != initial_members {"):
                             source.index("        walking.sort_by_key(|w| w.member.slot);")]
        after_commit = source[source.index("        if survivors.len() != readers {"):
                              source.index("        walking = survivors;")]
        for reset in [before_read, after_commit]:
            self.assertEqual(source.count(reset), 1)
            self.assertEqual(reset.count(renew), 1)
            for edited in [source.replace(reset, ""), source.replace(reset, reset.replace(renew, "")),
                           source.replace(reset, reset.replace(renew, "// " + renew)),
                           source.replace(reset, reset.replace("!=", "=="))]:
                staged.adaptive()
                with patch.object(Path, "read_text", lambda at: edited if at == path else original(at)), \
                        self.assertRaisesRegex(ValueError, "guard"):
                    staged.adaptive()
        late = source.replace(before_read, "").replace("        let walker::VerifiedWindow {", before_read + "        let walker::VerifiedWindow {")
        with patch.object(Path, "read_text", lambda at: late if at == path else original(at)), \
                self.assertRaisesRegex(ValueError, "guard"):
            staged.adaptive()

    def test_generation_guard_rejects_unmodeled_inputs(self):
        source = (staged.FOLD / "mod.rs").read_text()
        staged.generation(source)
        for before, after in [("|| corrected_buyers", "|| extra || corrected_buyers"),
                              (".bind(replace_generation)", ".bind(false)")]:
            with self.assertRaises(ValueError):
                staged.generation(source.replace(before, after))

    def test_rust_prose(self):
        path = inputs.CHAIN + "lib.rs"
        def normalized(text):
            return inputs.review_bytes(path, text.encode())

        self.assertEqual(normalized("  // old\ncall();"), normalized("  // new\ncall();"))
        example = r"""fn main() {
    let quote = '\"';
    let body = "
    // version 1";
    println!("{quote}{body}{quote}");
}"""
        self.assertNotEqual(normalized(example), normalized(example.replace("version 1", "version 2")))
        for before, after in [
            ("/// ", ""), ("//! ", ""), ('r##"\n// ', '\n"##'), ('"\n// ', '\n"'),
            ("fn ", "() {}"), ("/*\n// ", "\n*/"), ("call(); // ", ""),
        ]:
            self.assertNotEqual(normalized(before + "a" + after), normalized(before + "b" + after))
        self.assertEqual(inputs.review_bytes("x.sql", b"// data"), b"// data")


class Replay(unittest.TestCase):
    def test_each_filtered_suite_must_pass_a_test(self):
        workflow = (inputs.ROOT / inputs.WORKFLOW).read_text()
        step = workflow.split("      - name: Exercise production readers", 1)[1].split("      - name:", 1)[0]
        script = textwrap.dedent(step.split("        run: |", 1)[1])
        with tempfile.TemporaryDirectory() as temp:
            cargo = Path(temp) / "cargo"
            cargo.write_text("""#!/bin/bash
count=1
if [[ "$*" == *"$EMPTY_SUITE"* ]]; then count=0; fi
echo "test result: ok. $count passed; 0 failed"
""")
            cargo.chmod(0o755)
            for suite in ["absent", "collections_index", "curation_attestation::tests", "chain_walk::tests", "index_tests",
                          "nft_index::tests", "committee_index::tests", "sale_fold::settlements::tests",
                          "dispatch::tests::leased_group_", "cancelling_an_acquisition", "cancelling_release_before",
                          "shop::tests::data_plane_defaults_are_the_old_binaries_values_and_writes_are_off",
                          "chain_jobs", "event_index::tests"]:
                with self.subTest(suite=suite):
                    env = dict(os.environ, RUNNER_TEMP=temp, EMPTY_SUITE=suite, PATH=temp + ":" + os.environ["PATH"])
                    result = subprocess.run(["bash", "-eo", "pipefail", "-c", script], env=env, capture_output=True)
                    self.assertEqual(result.returncode == 0, suite == "absent", result.stderr)


class Routing(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        subprocess.run(["git", "init", "-q", self.root], check=True)
        for module, name, value in [
            (inputs, "ROOT", self.root), (verify, "ROOT", self.root),
            (verify, "HERE", self.root / "tooling/index-proof"),
            (verify, "BASELINE", self.root / "sources.sha256"),
        ]:
            target = patch.object(module, name, value)
            target.start()
            self.addCleanup(target.stop)

    def tree(self, path, text):
        file = self.root / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text)
        inputs.git("add", "--", path)
        return inputs.git("write-tree").decode().strip()

    def test_add_edit_move_and_delete(self):
        name = inputs.MARKET + "sale_fold/new.sql"
        empty = inputs.git("write-tree").decode().strip()
        first = self.tree(name, "SELECT 1")
        self.assertTrue(inputs.changed(empty, first))
        verify.drift(True)
        verify.drift(False)
        second = self.tree(name, "SELECT 2")
        self.assertTrue(inputs.changed(first, second))
        with self.assertRaisesRegex(SystemExit, "new.sql"):
            verify.drift(False)
        inputs.git("mv", name, "outside.sql")
        moved = inputs.git("write-tree").decode().strip()
        self.assertTrue(inputs.changed(second, moved))
        self.assertTrue(inputs.changed(first, empty))
        with self.assertRaisesRegex(SystemExit, "new.sql"):
            verify.drift(False)

    def test_index_switches_are_scoped_and_reviewed(self):
        def settings(path, **changes):
            shape = ("#[arg(long, default_value_t = {1})]\npub marketplace_index_{0}: bool,"
                     if "config/" in path else "{0}: {1},")
            return "\n".join(shape.format(field.decode(), changes.get(field.decode(), "false"))
                             for field in inputs.SWITCH_FIELDS)

        for path in inputs.SWITCHES:
            for field in inputs.SWITCH_FIELDS:
                flag = field.decode()
                with self.subTest(path=path, flag=flag):
                    first = self.tree(path, settings(path))
                    verify.drift(True)
                    other = self.tree(path, settings(path) + "\nother: true,")
                    self.assertFalse(inputs.changed(first, other))
                    verify.drift(False)
                    edited = self.tree(path, settings(path, **{flag: "true"}))
                    self.assertTrue(inputs.changed(other, edited))
                    with self.assertRaisesRegex(SystemExit, "Review model correspondence(.|\n)*" + path):
                        verify.drift(False)
                    # An absent, repeated, unparsed or commented-out switch cannot be recorded.
                    renamed = settings(path).replace(flag, "other")
                    declared, = inputs.switch(settings(path).encode(), field)
                    declared = declared.decode()
                    live = declared.replace("(long", "(short") if "config/" in path else flag + ","
                    live = live.replace(": bool", "_v2: bool")
                    hidden = [settings(path).replace(declared, comment + "\n" + live)
                              for comment in ["/* " + declared + " */", re.sub("^", "// ", declared, flags=re.M)]]
                    for text in [renamed, *hidden, settings(path) + "\n" + settings(path),
                                 settings(path).replace("(long", '(long, value_parser = ["true", "false"]')
                                 if "config/" in path else renamed]:
                        self.assertTrue(inputs.changed(other, self.tree(path, text)))
                        with self.assertRaisesRegex(SystemExit, "Expected one supported .* in " + path):
                            verify.drift(True)
                    self.tree(path, settings(path))

    def test_migration_checked_on_both_sides(self):
        path = inputs.MIGRATIONS + "0055_cursor.sql"
        unrelated = self.tree(path, "ALTER TABLE comms.other ADD COLUMN n int;")
        self.assertFalse(inputs.changed(unrelated, self.tree(path, "SELECT 1;")))
        self.assertNotIn(path, inputs.reviewed())
        for table in ["shop.chain_cursor", "ops.job_lease_fence", "land_authz.events"]:
            changed = self.tree(path, f"ALTER TABLE {table} ADD COLUMN n int;")
            self.assertTrue(inputs.changed(unrelated, changed))
            self.assertTrue(inputs.changed(changed, unrelated))
            self.assertIn(path, inputs.reviewed())

    def test_dispatcher_alone_runs_proofs_and_requires_review(self):
        path = inputs.CATALYST + "jobs/src/dispatch.rs"
        base = self.tree(path, "fn pass() { acquire(); }")
        verify.drift(True)
        head = self.tree(path, "fn pass() {}")
        self.assertTrue(inputs.changed(base, head))
        with self.assertRaisesRegex(SystemExit, "jobs/src/dispatch"):
            verify.drift(False)

    def test_shared_schema_and_module(self):
        for path, code, unrelated in [
            (inputs.SHOP_SCHEMA, "CREATE TABLE shop.chain_cursor (height int);",
             "CREATE TABLE shop.other (height int);"),
            (inputs.MARKET + "mod.rs", "mod chain_walk;", "mod listings;"),
        ]:
            first = self.tree(path, code)
            second = self.tree(path, code + "\n" + unrelated)
            self.assertTrue(inputs.changed(first, second))
            self.assertTrue(inputs.changed(second, self.tree(path, unrelated)))

    def test_a_table_test_cannot_stop_running_unseen(self):
        for path, names in inputs.TABLE_TESTS.items():
            lines = ["#[cfg(test)]\nmod " + name.decode() + ";\n" for name in names]
            text = "mod other;\n" + "".join(lines)
            for line in lines:
                with self.subTest(path=path, line=line):
                    base = self.tree(path, text)
                    verify.drift(True)
                    self.assertFalse(inputs.changed(base, self.tree(path, text + "mod more;\n")))
                    verify.drift(False)
                    for gone in ("", "/* " + line + " */\n", line.replace("test", "any()", 1)):
                        self.assertTrue(inputs.changed(base, self.tree(path, text.replace(line, gone))))
                        with self.assertRaisesRegex(SystemExit, path):
                            verify.drift(False)

    def test_legacy_trade_scripts_trigger_replay_and_drift(self):
        for script in ("rebind-legacy-catalogue-to-testnet.sql",
                       "rebuild-quarantined-legacy-sepolia-trades.sql"):
            with self.subTest(script=script):
                path = "tooling/migration/" + script
                base = self.tree(path, "SELECT 1")
                verify.drift(True)
                head = self.tree(path, "SELECT 2")
                self.assertTrue(inputs.changed(base, head))
                with self.assertRaisesRegex(SystemExit, script):
                    verify.drift(False)

    def test_scope(self):
        for path in [inputs.CHAIN + "runtime/scan.rs", inputs.LAND + "indexer.rs", inputs.LAND_SCHEMA,
                     inputs.CATALYST + "jobs/src/lib.rs", inputs.CATALYST + "shared/src/casts.rs",
                     "schemas/60_ops.sql", "schemas/35_shop_account_listing.sql",
                     inputs.FIXTURES + "estate-execution-7824033.json",
                     inputs.WORKFLOW, inputs.PROOF + "verify.py", inputs.PROOF + "shop/request.json",
                     inputs.CATALYST + "Cargo.lock", inputs.CATALYST + "shop/src/evm/addresses.json",
                     inputs.CREDITS + "settlement.rs", inputs.CREDITS + "wallet_cases.txt",
                     inputs.RENTALS + "db.rs", inputs.LAND + "tests/land_cases.txt", *inputs.TABLE_TESTS,
                     *(inputs.MARKET + name for name in ("sale_terms.rs", "sale_reads/seller_evidence.sql",
                       "index_tests/model_replay.rs", "index_tests/reader_cases.txt", "sale_fold/payout_cases.txt"))]:
            self.assertTrue(inputs.selected(path), path)
        for path in ["README.md", "schemas/10_explore.sql", inputs.MARKET + "orders.rs",
                     inputs.FIXTURES + "credits-server@abc/wire/test.json",
                     inputs.FIXTURES + "rentals-graph@abc/source/config/mainnet.json",
                     inputs.CREDITS + "metrics.rs", inputs.RENTALS + "types.rs",
                     inputs.LAND + "routes.rs", inputs.MARKET + "search/query.rs", inputs.PROOF + "README.md"]:
            self.assertFalse(inputs.selected(path), path)

    def test_only_tracked_proof_files_are_reviewed(self):
        path = inputs.PROOF + "verify.py"
        self.tree(path, "pass")
        verify.drift(True)
        (self.root / inputs.PROOF / "scratch.py").write_text("pass")
        verify.drift(False)
        (self.root / path).write_text("exit()")
        with self.assertRaisesRegex(SystemExit, "verify.py"):
            verify.drift(False)

    def test_model_drift_is_checked_and_schedules_proof_jobs(self):
        first = self.tree("tooling/index-proof/Market.lean", "def expected := true")
        verify.drift(True)
        second = self.tree("tooling/index-proof/Market.lean", "def expected := false")
        self.assertTrue(inputs.changed(first, second))
        with self.assertRaisesRegex(SystemExit, "Market.lean"):
            verify.drift(False)


if __name__ == "__main__":
    unittest.main()
