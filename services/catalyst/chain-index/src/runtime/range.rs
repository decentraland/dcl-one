//! Inclusive chain ranges bounded by a durable signed block cursor.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ScanRange {
    pub from: u64,
    pub to: u64,
}

impl ScanRange {
    /// Recompute from the last commit on every iteration. A provider can
    /// shorten a request and a member can leave before its commit succeeds.
    pub fn after(committed: i64, target: u64, width: u64) -> Option<Self> {
        let from = u64::try_from(committed.checked_add(1)?).ok()?;
        if from > target {
            return None;
        }
        let to = from.saturating_add(width.saturating_sub(1)).min(target);
        Some(Self { from, to })
    }
}
