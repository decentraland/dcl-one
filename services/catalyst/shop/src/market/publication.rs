//! Whether a reader bounded by the published height may use this fold.
//! Readers of materialized rows also check the projection acknowledgements.
pub fn eligible(
    full_history: bool,
    within_walk: bool,
    same_chain: bool,
    quarantined: bool,
    timely: bool,
) -> bool {
    full_history && within_walk && same_chain && !quarantined && timely
}
