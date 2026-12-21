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

/// Per-pass hint for the next scan. Always derive the start from the
/// durable cursor. The hint never grants budget or establishes coverage.
pub struct ScanWidth {
    maximum: u64,
    width: u64,
    adaptive: bool,
    full: u8,
    previous_short: bool,
}

impl ScanWidth {
    pub fn new(maximum: u64, adaptive: bool) -> Self {
        let maximum = maximum.max(1);
        Self {
            maximum,
            width: maximum,
            adaptive,
            full: 0,
            previous_short: false,
        }
    }

    pub fn after(&self, committed: i64, target: u64) -> Option<ScanRange> {
        ScanRange::after(committed, target, self.width)
    }

    /// Confirm an initial limit on a second committed window. A single
    /// dense interval can otherwise throttle the rest of the pass.
    /// Once narrowed, probe a wider range after four full windows.
    pub fn committed(&mut self, range: ScanRange, reached: u64) {
        if !self.adaptive || !(range.from..=range.to).contains(&reached) {
            return;
        }
        let covered = (reached - range.from).saturating_add(1);
        if reached < range.to {
            if self.previous_short || self.width < self.maximum {
                self.width = covered.min(self.maximum);
            }
            self.previous_short = true;
            self.full = 0;
            return;
        }
        self.previous_short = false;
        if covered == self.width && self.width < self.maximum {
            self.full += 1;
            if self.full == 4 {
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
                    to: if enabled { 30 } else { 120 }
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
            (3, 3),
            (3, 3),
            (3, 2),
            (2, 2),
            (2, 2),
            (2, 2),
            (2, 2),
            (4, 4),
            (4, 4),
            (4, 4),
            (4, 4),
            (8, 8),
            (8, 8),
            (8, 8),
            (8, 8),
            (10, 10),
        ] {
            let range = scan.after(cursor, 999).unwrap();
            assert_eq!(range.to - range.from + 1, expected_width);
            cursor += accepted;
            scan.committed(range, cursor.try_into().unwrap());
        }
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
