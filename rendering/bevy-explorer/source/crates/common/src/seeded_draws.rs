//! Uniform draws from a seed, for the models and tests that replay a network on a virtual clock:
//! the Explorer's network paths (`avatar`'s `link_sim`) and the Pulse transport's simulated link
//! (`comms`). The same seed gives the same draws on every run and platform: the generator is
//! xorshift64, driven by integer shifts and xors alone, so no library version or platform changes
//! its stream, and a recorded run stays reproducible.

/// A stream of uniform draws in `[0, 1)` from a seed.
#[derive(Debug, Clone)]
pub struct SeededDraws(u64);

impl SeededDraws {
    /// The stream of `seed`, spread over the generator's state by the 64-bit golden ratio, so
    /// neighbouring seeds start far apart.
    pub const fn new(seed: u64) -> Self {
        Self::mixed(seed, 0x9E37_79B9_7F4A_7C15)
    }

    /// A stream of `seed` of its own, spread over the state by the odd multiplier `mix`: a model
    /// that needs a second stream from one seed takes it with another `mix`.
    pub const fn mixed(seed: u64, mix: u64) -> Self {
        // a zero state stays zero
        Self(seed.wrapping_mul(mix) | 1)
    }

    /// The next draw, in `[0, 1)`.
    pub fn draw(&mut self) -> f64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 >> 11) as f64 / (1u64 << 53) as f64
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The stream of a seed is fixed: the networks recorded against it replay the same.
    #[test]
    fn a_seed_gives_its_recorded_draws() {
        let mut draws = SeededDraws::new(1);
        let first: Vec<f64> = (0..3).map(|_| draws.draw()).collect();
        assert_eq!(first, RECORDED);
    }

    #[test]
    fn draws_are_in_the_unit_interval_and_streams_differ() {
        let mut a = SeededDraws::new(7);
        let mut b = SeededDraws::mixed(7, 0xD1B5_4A32_D192_ED03);
        let (a, b): (Vec<f64>, Vec<f64>) = (0..1000).map(|_| (a.draw(), b.draw())).unzip();
        assert!(a.iter().chain(&b).all(|d| (0.0..1.0).contains(d)));
        assert_ne!(a, b);
    }

    const RECORDED: [f64; 3] = [0.8597941207808165, 0.39430133835633674, 0.48058787404949177];
}
