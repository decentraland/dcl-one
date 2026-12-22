//! Counts kept between ticks for events too frequent to record one by one.

/// `N` counters a hot path adds into by index; the owner takes them once per tick and records
/// each non-zero count through the metrics facade.
#[derive(Debug, Clone)]
pub struct Tally<const N: usize> {
    counts: [u64; N],
}

impl<const N: usize> Tally<N> {
    pub fn new() -> Self {
        Self { counts: [0; N] }
    }

    /// Adds `n` to counter `index`. An index past the end is a bug in the caller: a debug build
    /// stops on it, and a release build drops the count rather than stop the server.
    pub fn add(&mut self, index: usize, n: u64) {
        debug_assert!(index < N, "tally index {index} out of {N}");
        if let Some(count) = self.counts.get_mut(index) {
            *count = count.saturating_add(n);
        }
    }

    /// Returns the counts and starts again from zero.
    pub fn take(&mut self) -> [u64; N] {
        std::mem::replace(&mut self.counts, [0; N])
    }
}

impl<const N: usize> Default for Tally<N> {
    fn default() -> Self {
        Self::new()
    }
}

/// The last readings of `N` cumulative counters that others read too, so they cannot be reset.
/// Each call turns the new readings into the increase since the previous call.
#[derive(Debug, Clone)]
pub struct CumulativeDeltas<const N: usize> {
    seen: [u64; N],
}

impl<const N: usize> CumulativeDeltas<N> {
    pub fn new() -> Self {
        Self { seen: [0; N] }
    }

    /// Keeps `totals` as the last reading and returns how much each grew since the one before.
    /// A reading below the last one (a counter that restarted) gives 0 for that tick.
    pub fn advance(&mut self, totals: [u64; N]) -> [u64; N] {
        let mut deltas = [0; N];
        for ((delta, seen), total) in deltas.iter_mut().zip(&mut self.seen).zip(totals) {
            *delta = total.saturating_sub(*seen);
            *seen = total;
        }
        deltas
    }
}

impl<const N: usize> Default for CumulativeDeltas<N> {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn take_returns_the_counts_and_zeroes_them() {
        let mut tally = Tally::<3>::new();
        tally.add(0, 2);
        tally.add(2, 1);
        tally.add(0, 1);
        assert_eq!(tally.take(), [3, 0, 1]);
        assert_eq!(tally.take(), [0, 0, 0]);
    }

    #[test]
    fn deltas_are_the_growth_since_the_last_reading() {
        let mut deltas = CumulativeDeltas::<2>::new();
        assert_eq!(deltas.advance([5, 0]), [5, 0]);
        assert_eq!(deltas.advance([8, 0]), [3, 0]);
        assert_eq!(deltas.advance([8, 4]), [0, 4]);
    }

    #[test]
    fn a_reading_that_went_backwards_gives_zero_and_becomes_the_new_baseline() {
        let mut deltas = CumulativeDeltas::<1>::new();
        assert_eq!(deltas.advance([10]), [10]);
        assert_eq!(deltas.advance([2]), [0]);
        assert_eq!(deltas.advance([5]), [3]);
    }

    /// A debug build stops on an index past the end, so a test finds the mismatch.
    #[test]
    #[cfg(debug_assertions)]
    #[should_panic(expected = "tally index 3 out of 3")]
    fn an_index_past_the_end_stops_a_debug_build() {
        Tally::<3>::new().add(3, 1);
    }

    /// A release build drops a count it has no slot for instead of stopping the server.
    #[test]
    #[cfg(not(debug_assertions))]
    fn an_index_past_the_end_is_dropped_in_a_release_build() {
        let mut tally = Tally::<3>::new();
        tally.add(3, 1);
        tally.add(1, 1);
        assert_eq!(tally.take(), [0, 1, 0]);
    }
}
