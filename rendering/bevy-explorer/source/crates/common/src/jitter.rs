//! The spread of a retry's wait, so that clients that fail together do not come back together.

/// How far a wait strays from its length, either way, at random.
pub const JITTER: f64 = 0.2;

/// A factor drawn uniformly from `1 - JITTER` to `1 + JITTER`.
pub fn random_jitter() -> f64 {
    // the last 32 bits of a random UUID are all random
    let draw = uuid::Uuid::new_v4().as_u128() as u32;
    1.0 + JITTER * (2.0 * f64::from(draw) / f64::from(u32::MAX) - 1.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The random factor stays within a fifth either way, averages one and differs from one draw
    /// to the next.
    #[test]
    fn the_random_jitter_stays_within_a_fifth_and_varies() {
        let draws: Vec<f64> = (0..10_000).map(|_| random_jitter()).collect();

        assert!(
            draws
                .iter()
                .all(|factor| (1.0 - JITTER..=1.0 + JITTER).contains(factor)),
            "{draws:?}"
        );
        let low = draws.iter().copied().fold(f64::MAX, f64::min);
        let high = draws.iter().copied().fold(f64::MIN, f64::max);
        assert!(low < 0.81 && high > 1.19, "{low}..{high}");
        let average = draws.iter().sum::<f64>() / draws.len() as f64;
        assert!((average - 1.0).abs() < 0.01, "{average}");
    }
}
