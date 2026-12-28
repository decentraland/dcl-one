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

/// Why a log request returned a shorter prefix.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Shortening {
    #[default]
    Unknown,
    Range,
    ExplicitLimit,
}

/// Per-pass hint for the next scan. Always derive the start from the
/// durable cursor. The hint never grants budget or establishes coverage.
pub struct ScanWidth {
    maximum: u64,
    width: u64,
    adaptive: bool,
    full: u8,
    previous_short: bool,
    previous_limit: Option<u64>,
}

impl ScanWidth {
    const FULL_BEFORE_PROBE: u8 = 4;
    pub fn new(maximum: u64, adaptive: bool) -> Self {
        let maximum = maximum.max(1);
        Self {
            maximum,
            width: maximum,
            adaptive,
            full: 0,
            previous_short: false,
            previous_limit: None,
        }
    }

    pub fn after(&self, committed: i64, target: u64) -> Option<ScanRange> {
        ScanRange::after(committed, target, self.width)
    }

    /// Confirm each reduction on a second committed window. A single
    /// dense interval can otherwise throttle the rest of the pass.
    /// Once narrowed, probe a wider range after four full windows.
    pub fn committed(&mut self, range: ScanRange, reached: u64) {
        self.observe(range, reached, Shortening::Range);
    }

    pub fn observe(&mut self, range: ScanRange, reached: u64, cause: Shortening) {
        if !self.adaptive || !(range.from..=range.to).contains(&reached) {
            return;
        }
        let covered = (reached - range.from).saturating_add(1);
        if reached < range.to {
            self.full = 0;
            if cause == Shortening::Unknown {
                self.previous_short = false;
                self.previous_limit = None;
                return;
            }
            let limit = (cause == Shortening::ExplicitLimit).then_some(covered);
            if self.previous_short {
                // A dense block can return one block.
                // Bound the reduction relative to the actual request, even
                // when the target already clips the configured maximum.
                let requested = (range.to - range.from).saturating_add(1);
                self.width = if limit.is_some() && limit == self.previous_limit {
                    covered
                } else {
                    covered.max(requested.div_ceil(2))
                }
                .min(self.maximum);
                self.previous_short = false;
                self.previous_limit = None;
            } else {
                self.previous_short = true;
                self.previous_limit = limit;
            }
            return;
        }
        self.previous_short = false;
        self.previous_limit = None;
        if covered == self.width && self.width < self.maximum {
            self.full += 1;
            if self.full == Self::FULL_BEFORE_PROBE {
                self.width = self.width.saturating_mul(2).min(self.maximum);
                self.full = 0;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_committed_prefixes_change_width_and_never_the_cursor() {
        for enabled in [false, true] {
            let mut scan = ScanWidth::new(100, enabled);
            let range = scan.after(0, 999).unwrap();
            scan.committed(range, 0);
            scan.committed(range, 101);
            assert_eq!(scan.after(0, 999), Some(range));
            scan.committed(range, 10);
            assert_eq!(scan.after(10, 999).unwrap().to, 110);
            let next = scan.after(10, 999).unwrap();
            scan.committed(next, 20);
            assert_eq!(
                scan.after(20, 999),
                Some(ScanRange {
                    from: 21,
                    to: if enabled { 70 } else { 120 }
                })
            );
            assert_eq!(scan.after(20, 22).unwrap().to, 22);
            assert_eq!(scan.after(12, 12), None);
            assert_eq!(ScanWidth::new(100, enabled).after(0, 999), Some(range));
        }
    }

    #[test]
    fn a_temporary_limit_recovers_and_another_partial_resets_the_streak() {
        let mut scan = ScanWidth::new(10, true);
        let mut cursor = -1;
        for (expected_width, accepted) in [
            (10, 1),
            (10, 10),
            (10, 3),
            (10, 3),
            (5, 5),
            (5, 5),
            (5, 1),
            (5, 1),
            (3, 3),
            (3, 3),
            (3, 3),
            (3, 3),
            (6, 6),
            (6, 6),
            (6, 6),
            (6, 6),
            (10, 10),
        ] {
            let range = scan.after(cursor, 999).unwrap();
            assert_eq!(range.to - range.from + 1, expected_width);
            cursor += accepted;
            scan.committed(range, cursor.try_into().unwrap());
        }
    }

    #[test]
    fn repeated_single_block_probes_cannot_collapse_a_wide_scan() {
        let mut scan = ScanWidth::new(10_000, true);
        for (cursor, expected) in [(0, 10_000), (1, 5_000), (2, 5_000), (3, 2_500)] {
            let r = scan.after(cursor, 100_000).unwrap();
            scan.committed(r, r.from);
            assert_eq!(
                scan.after(cursor + 1, 100_000).unwrap().to - r.from,
                expected
            );
        }
    }

    #[test]
    fn only_matching_explicit_limits_bypass_the_half_floor() {
        for (cause, expected) in [
            (Shortening::Unknown, 100),
            (Shortening::Range, 50),
            (Shortening::ExplicitLimit, 10),
        ] {
            let mut scan = ScanWidth::new(100, true);
            for cursor in [0, 10] {
                let range = scan.after(cursor, 999).unwrap();
                assert_eq!(range.to - range.from + 1, 100);
                scan.observe(range, range.from + 9, cause);
            }
            assert_eq!(scan.after(20, 999).unwrap().to, 20 + expected);
        }
    }

    #[test]
    fn growth_saturates_and_zero_configuration_still_advances() {
        assert_eq!(ScanWidth::new(0, true).after(-1, 100).unwrap().to, 0);
        let mut wide = ScanWidth::new(u64::MAX, true);
        let range = wide.after(-1, u64::MAX).unwrap();
        wide.committed(range, u64::MAX / 2);
        wide.committed(range, u64::MAX / 2);
        for _ in 0..4 {
            let full = wide.after(-1, u64::MAX).unwrap();
            wide.committed(full, full.to);
        }
        assert_eq!(wide.after(-1, u64::MAX), Some(range));
    }
}
