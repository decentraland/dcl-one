"""Run isolated negative controls. Never modify production source files."""
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
SHOP = ROOT / "services/catalyst/shop/src/market"
LAND = ROOT / "services/catalyst/land-authz/src"


def rust_check(directory, source, main, label, mutant=False):
    path = directory / "check.rs"
    path.write_text(source + "\nfn main() {\n" + main + "\n}\n")
    exe = directory / "check"
    subprocess.run(["rustc", "--edition=2024", path, "-o", exe], check=True)
    result = subprocess.run([exe], text=True, capture_output=True)
    if mutant:
        if result.returncode == 0 or "assertion" not in result.stderr:
            raise SystemExit(f"Expected an assertion failure for {label}: {result.stderr}")
        print("Rejected:", label)
    elif result.returncode:
        raise SystemExit(result.stderr)


def exercise(directory, source, main, mutations):
    rust_check(directory, source, main, "baseline")
    for label, original, replacement in mutations:
        if source.count(original) != 1:
            raise SystemExit(f"Review mutation site for {label}")
        rust_check(directory, source.replace(original, replacement), main, label, True)


with TemporaryDirectory() as tmp:
    work = Path(tmp)
    exercise(work, (LAND / "publication.rs").read_text(), """
        for i in 0..16 {
            let bit = |n: i32| i & (1 << n) != 0;
            assert_eq!(may_read(bit(0), bit(1), bit(2), bit(3)), matches!(i, 3 | 7 | 15));
        }
    """, [("wrong registries", "registries_match &&", "true &&"),
          ("pending LAND event", "!events_past_fold", "events_past_fold")])
    exercise(work, (SHOP / "publication.rs").read_text(), """
        for i in 0..32 {
            let bit = |n: i32| i & (1 << n) != 0;
            assert_eq!(eligible(bit(0), bit(1), bit(2), bit(3), bit(4)), i == 23);
        }
    """, [("ignored quarantine", "!quarantined", "true"),
          ("unwalked fold", "within_walk &&", "true &&"),
          ("stale publication", "&& timely", "&& true")])
    scan = (ROOT / "services/catalyst/chain-index/src/runtime/range.rs").read_text()
    exercise(work, scan, """
        for committed in [i64::MIN, -2, -1, 0, 99, i64::MAX-1, i64::MAX] {
            for width in [0u64, 1, 2, 100, u64::MAX] {
                for target in [0u64, 99, i64::MAX as u64, u64::MAX] {
                    let start = i128::from(committed) + 1;
                    let expected = (0..=i128::from(i64::MAX)).contains(&start)
                        && start <= i128::from(target);
                    let actual = ScanRange::after(committed, target, width);
                    assert_eq!(actual.is_some(), expected);
                    if let Some(range) = actual {
                        let end = (start + i128::from(width.max(1)) - 1).min(i128::from(target));
                        assert_eq!((i128::from(range.from), i128::from(range.to)), (start, end));
                    }
                }
            }
        }
        let mut width = ScanWidth::new(100, true);
        let first = width.after(9, 200).unwrap();
        width.committed(first, 19);
        let second = width.after(19, 200).unwrap();
        assert_eq!(second, ScanRange { from: 20, to: 119 });
        width.committed(second, 79);
        assert_eq!(width.after(79, 200), Some(ScanRange { from: 80, to: 139 }));
        let mut dense = ScanWidth::new(101, true);
        for (cursor, expected) in [(0,101), (1,51)] {
            let range = dense.after(cursor, 300).unwrap();
            dense.committed(range, range.from);
            assert_eq!(dense.after(cursor+1,300).unwrap().to-range.from, expected);
        }
    """, [("unconfirmed reduction", "if self.previous_short {", "if true {"),
          ("rounded down floor", "requested.div_ceil(2)", "requested / 2"),
          ("extra block", "width.saturating_sub(1)", "width"),
          ("wrapped endpoint", "from.saturating_add(", "from.wrapping_add("),
          ("lost prefix block", "(reached - range.from).saturating_add(1)", "reached - range.from"),
          ("repeated last block", "committed.checked_add(1)?", "committed.saturating_add(1)")])
    for module, name, accepted, mutation in [
        ("ordered", "follows", "1 | 3 | 5 | 6 | 7", ("unordered equal position", "same_block && later_index", "same_block || later_index")),
        ("checkpoint", "matches", "7", ("mismatched checkpoint", "&& same_hash", "&& true")),
        ("coverage", "fits", "7", ("unsigned-only prefix", "&& storable", "&& true")),
    ]:
        directory = SHOP if module == "checkpoint" else ROOT / "services/catalyst/chain-index/src/runtime"
        exercise(work, (directory / (module + ".rs")).read_text(), f"""
            for i in 0..8 {{
                let bit = |n: i32| i & (1 << n) != 0;
                assert_eq!({name}(bit(0), bit(1), bit(2)), matches!(i, {accepted}));
            }}
        """, [mutation])
    exercise(work, (ROOT / "services/catalyst/chain-index/src/normalization.rs").read_text(), """
        for i in 0..8 {
            let expected = [KEEP, REJECT, REJECT, REJECT, REPEAT, REJECT, REPEAT, REJECT];
            assert_eq!(advance(i & 1 != 0, i & 2 != 0, i & 4 != 0), expected[i]);
        }
    """, [("forgotten conflict", "rejected ||", "false ||"),
          ("lost distinct log", "else if identical", "else if !identical")])
