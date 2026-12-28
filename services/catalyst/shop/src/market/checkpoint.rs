//! A candidate for reuse must lie in the indexed history strictly before the divergent tip.

pub fn matches(in_history: bool, below_tip: bool, same_hash: bool) -> bool {
    in_history && below_tip && same_hash
}
