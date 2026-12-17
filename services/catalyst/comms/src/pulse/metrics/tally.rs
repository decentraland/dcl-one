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
