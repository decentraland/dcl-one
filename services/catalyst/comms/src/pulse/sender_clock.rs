//! Places each state of a sender on the server's clock at the moment the sender sampled it
//! (`PlayerStateInput.sample_ms`), so that jitter on the sender's uplink does not move it in time.

/// The most a state is placed before its arrival.
pub const SAMPLE_WINDOW_MS: u32 = 250;

/// An input this much slower than the fastest starts a new clock (a restarted sender clock, a new
/// route) instead of counting as jitter.
pub const RESET_EXCESS_MS: u32 = 2_000;

/// The fastest transit grows 1 ms in each period of this length, to follow clock drift and a
/// slower route.
pub const CREEP_PERIOD_MS: u32 = 1_000;

/// `sample_ms` and every difference taken with it are read modulo 2^16.
const SAMPLE_MASK: u32 = 0xFFFF;

#[derive(Debug, Clone, Default, PartialEq)]
pub struct SenderClock {
    /// `arrival - sample_ms` of the fastest input, modulo 2^16, with the creep since. `None`
    /// until the first timed input.
    offset: Option<u32>,
    /// When the previous timed input arrived.
    last_timed_arrival: u32,
    /// Server milliseconds not yet turned into creep.
    creep_carry_ms: u32,
    /// How much earlier than its arrival the latest input sampled its state, within the window.
    excess_ms: u32,
}

impl SenderClock {
    /// An input without `sample_ms` is placed at its arrival.
    pub fn observe(&mut self, arrival: u32, sample_ms: Option<u32>) {
        let Some(sample_ms) = sample_ms else {
            self.excess_ms = 0;
            return;
        };
        // The difference is unambiguous while jitter and drift stay under 32 s. An input faster
        // than the fastest wraps to an excess past half the ring, so it becomes the new fastest.
        let transit = arrival.wrapping_sub(sample_ms) & SAMPLE_MASK;
        let crept = self.offset.map(|offset| {
            self.creep_carry_ms = self.creep_carry_ms.saturating_add(
                // A server clock that stepped back creeps nothing.
                arrival
                    .wrapping_sub(self.last_timed_arrival)
                    .cast_signed()
                    .max(0)
                    .cast_unsigned(),
            );
            let creep = self.creep_carry_ms / CREEP_PERIOD_MS;
            self.creep_carry_ms %= CREEP_PERIOD_MS;
            offset.wrapping_add(creep.min(SAMPLE_MASK >> 1)) & SAMPLE_MASK
        });
        self.last_timed_arrival = arrival;
        let excess = crept.map(|crept| transit.wrapping_sub(crept) & SAMPLE_MASK);
        match (crept, excess) {
            (Some(crept), Some(excess)) if excess <= RESET_EXCESS_MS => {
                self.offset = Some(crept);
                self.excess_ms = excess.min(SAMPLE_WINDOW_MS);
            }
            _ => {
                self.offset = Some(transit);
                self.creep_carry_ms = 0;
                self.excess_ms = 0;
            }
        }
    }

    /// Where a state taken in at `server_tick` lies on the sender's time. `previous` is the
    /// subject's last placed state. The result is after `previous`, because an observer drops a
    /// state no newer than the one it holds. It equals `previous` only when 1 ms later would be
    /// past `server_tick`.
    pub fn place(&self, server_tick: u32, previous: Option<u32>) -> u32 {
        let placed = server_tick.wrapping_sub(self.excess_ms);
        match previous {
            Some(previous) if placed.wrapping_sub(previous).cast_signed() <= 0 => {
                let next = previous.wrapping_add(1);
                if server_tick.wrapping_sub(next).cast_signed() >= 0 {
                    next
                } else {
                    previous
                }
            }
            _ => placed,
        }
    }

    pub fn reset(&mut self) {
        *self = Self::default();
    }
}

#[cfg(test)]
mod tests {
    use proptest::prelude::*;

    use super::*;

    proptest! {
        /// Whatever a sender sends, each state lies within the window before its arrival and after
        /// the previous state. It equals the previous state only when both arrived in the same
        /// millisecond.
        #[test]
        fn any_input_stays_within_its_window(
            start in any::<u32>(),
            inputs in proptest::collection::vec(
                (0u32..400, proptest::option::of(any::<u32>())),
                1..200,
            ),
        ) {
            let mut clock = SenderClock::default();
            let mut arrival = start;
            let mut previous: Option<u32> = None;
            for (gap, sample_ms) in inputs {
                arrival = arrival.wrapping_add(gap);
                clock.observe(arrival, sample_ms);
                let placed = clock.place(arrival, previous);
                let before = arrival.wrapping_sub(placed);
                prop_assert!(before <= SAMPLE_WINDOW_MS, "{before} ms before arrival");
                if let Some(previous) = previous {
                    let after = placed.wrapping_sub(previous).cast_signed();
                    prop_assert!(after > 0 || (after == 0 && previous == arrival));
                }
                previous = Some(placed);
            }
        }
    }

    fn placements(inputs: &[(u32, u32)]) -> Vec<u32> {
        let mut clock = SenderClock::default();
        let mut previous = None;
        inputs
            .iter()
            .map(|&(arrival, sample)| {
                clock.observe(arrival, Some(sample));
                let placed = clock.place(arrival, previous);
                previous = Some(placed);
                placed
            })
            .collect()
    }

    #[test]
    fn jitter_on_the_uplink_leaves_the_senders_intervals() {
        // Sampled every 100 ms, transit 150 ms then 180, 120, 170, 150 ms.
        let placed = placements(&[
            (1_150, 1_000),
            (1_280, 1_100),
            (1_320, 1_200),
            (1_470, 1_300),
            (1_550, 1_400),
        ]);
        // The fastest so far fixes the clock: 150 ms, then 120 ms from the third input on.
        assert_eq!(placed, [1_150, 1_250, 1_320, 1_420, 1_520]);
        let intervals: Vec<u32> = placed.windows(2).map(|w| w[1] - w[0]).collect();
        assert_eq!(intervals[2..], [100, 100]);
    }

    #[test]
    fn a_slower_input_is_placed_the_window_early_and_a_faster_at_its_arrival() {
        // 400 ms slower than the first: placed 250 ms before its arrival, not 400.
        let placed = placements(&[(10_000, 5_000), (10_500, 5_100)]);
        assert_eq!(placed, [10_000, 10_500 - SAMPLE_WINDOW_MS]);
        // Faster than every input before: the new fastest, placed at its arrival.
        let placed = placements(&[(10_000, 5_000), (10_050, 5_100)]);
        assert_eq!(placed, [10_000, 10_050]);
    }

    #[test]
    fn placements_go_forward_except_within_one_millisecond() {
        // The second input came 200 ms slower and is placed 200 ms early; the third, sampled
        // 10 ms after it, came at the fastest and is placed at its arrival.
        let placed = placements(&[(1_000, 0), (1_300, 100), (1_310, 310)]);
        assert_eq!(placed, [1_000, 1_100, 1_310]);
        // Sampled at the same moment as the first, the second would go at it: it goes 1 ms
        // after, and so does the third.
        let placed = placements(&[(1_000, 0), (1_100, 0), (1_101, 1)]);
        assert_eq!(placed, [1_000, 1_001, 1_002]);
        // Two states taken in within one millisecond share it, as they do on arrival time.
        let mut clock = SenderClock::default();
        clock.observe(1_000, Some(0));
        assert_eq!(clock.place(1_000, Some(1_000)), 1_000);
    }

    #[test]
    fn a_much_slower_input_is_a_new_clock() {
        // A sender whose clock jumped back by 3 s: taken as the new fastest, not as jitter.
        let placed = placements(&[(10_000, 5_000), (10_100, 2_100), (10_200, 2_200)]);
        assert_eq!(placed, [10_000, 10_100, 10_200]);
    }

    #[test]
    fn the_fastest_transit_creeps_up_to_follow_a_slower_route() {
        let mut clock = SenderClock::default();
        clock.observe(0, Some(0));
        // The route is 50 ms slower from now on: the excess falls by 1 ms a second.
        clock.observe(10_050, Some(10_000));
        assert_eq!(clock.place(10_050, None), 10_050 - 40);
        clock.observe(40_050, Some(40_000));
        assert_eq!(clock.place(40_050, None), 40_050 - 10);
        clock.observe(60_050, Some(60_000));
        assert_eq!(clock.place(60_050, None), 60_050);
    }

    #[test]
    fn both_clocks_wrap_at_two_to_the_sixteen() {
        let placed = placements(&[(65_500, 65_400), (65_620, 65_500), (65_700, 64)]);
        // Transits 100, 120 (excess 20) and 100 across the wrap of both clocks.
        assert_eq!(placed, [65_500, 65_600, 65_700]);
        let placed = placements(&[(u32::MAX - 50, 1_000), (49, 1_090)]);
        assert_eq!(placed, [u32::MAX - 50, 39]);
    }

    #[test]
    fn an_input_without_a_time_is_placed_at_its_arrival() {
        let mut clock = SenderClock::default();
        clock.observe(1_000, Some(0));
        clock.observe(1_200, Some(100));
        assert_eq!(clock.place(1_200, None), 1_100);
        clock.observe(1_300, None);
        assert_eq!(clock.place(1_300, None), 1_300);
    }

    #[test]
    fn a_reset_takes_the_next_input_as_the_fastest() {
        let mut clock = SenderClock::default();
        clock.observe(1_000, Some(0));
        clock.reset();
        clock.observe(1_500, Some(100));
        assert_eq!(clock.place(1_500, None), 1_500);
        clock.observe(1_650, Some(200));
        assert_eq!(clock.place(1_650, None), 1_600);
    }
}
