//! Standalone, loop-free Kani harnesses against the production modules.
#[path = "../../services/catalyst/shop/src/market/checkpoint.rs"]
mod checkpoint;
#[path = "../../services/catalyst/chain-index/src/runtime/coverage.rs"]
mod coverage;
#[path = "../../services/catalyst/chain-index/src/runtime/ordered.rs"]
mod ordered;
#[path = "../../services/catalyst/chain-index/src/runtime/range.rs"]
mod range;

#[kani::proof]
fn cursor() {
    let committed: i64 = kani::any();
    let width: u64 = kani::any();
    let target: u64 = kani::any();
    let first = i128::from(committed) + 1;
    let got = range::ScanRange::after(committed, target, width);
    let possible = first >= 0 && first <= i128::from(i64::MAX) && first <= i128::from(target);
    assert_eq!(got.is_some(), possible);
    if let Some(r) = got {
        let end = (first + i128::from(width.max(1)) - 1).min(i128::from(target));
        assert_eq!(i128::from(r.from), first);
        assert_eq!(i128::from(r.to), end);
        let reached: u64 = kani::any();
        assert_eq!(
            coverage::fits(
                r.from <= reached,
                reached <= r.to,
                i64::try_from(reached).is_ok()
            ),
            first <= i128::from(reached) && i128::from(reached) <= end.min(i128::from(i64::MAX))
        );
    }
}

#[kani::proof]
fn positions() {
    let (b, i, next, j): (i64, i64, i64, i64) = kani::any();
    assert_eq!(
        ordered::follows(b < next, b == next, i < j),
        (b, i) < (next, j)
    );
}

#[kani::proof]
fn recovery() {
    let (start, candidate, tip): (i64, i64, i64) = kani::any();
    let hash_matches: bool = kani::any();
    assert_eq!(
        checkpoint::matches(candidate >= start, candidate < tip, hash_matches),
        hash_matches && (start..tip).contains(&candidate)
    );
}

#[path = "../../services/catalyst/chain-index/src/normalization.rs"]
mod normalization;

#[kani::proof]
fn collision_state() {
    let previous: (i64, i64) = kani::any();
    let next: (i64, i64) = kani::any();
    let identical_payload: bool = kani::any();
    let failed: bool = kani::any();
    let same = next == previous;
    let state = normalization::advance(failed, same, same && identical_payload);
    assert_eq!(
        state == normalization::REJECT,
        failed || (same && !identical_payload)
    );
    assert_eq!(
        state == normalization::REPEAT,
        !failed && same && identical_payload
    );
    assert_eq!(state == normalization::KEEP, !failed && !same);
}
