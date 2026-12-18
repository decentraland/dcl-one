//! A subject's own time on the server's clock: what `PlayerStateInput.sample_ms` maps to.
//!
//! The server stamps a state with the time its input arrived, so jitter on the sender's uplink
//! moves every state in time and an observer draws a path whose speed saws. A sender that states
//! when it sampled each state (`sample_ms`, its own monotonic milliseconds modulo 2^16) lets the
//! server place the state at that moment on its own clock instead: the input that came fastest
//! fixes the offset between the two clocks, and a slower one is placed earlier than its arrival
//! by how much slower it came, at most [`SAMPLE_WINDOW_MS`]. The time is the subject's alone and
//! only moves its own states: never later than their arrival, and after the previous one (at the
//! same time only when both arrived in the same millisecond, as with arrival time). Every
//! observer reads it as the state's `server_tick`; a sender that sends no `sample_ms` keeps its
//! arrival time.

/// The most a state is placed before its arrival: uplink jitter past it keeps the excess.
pub const SAMPLE_WINDOW_MS: u32 = 250;

/// An input this much slower than the fastest is taken as a new clock (a sender that restarted
/// its clock, a new route) rather than as jitter: it becomes the fastest.
pub const RESET_EXCESS_MS: u32 = 2_000;

/// How fast the fastest transit is allowed to grow, so that clock drift and a slower route are
/// followed: 1 ms for every [`CREEP_PERIOD_MS`] of server time.
pub const CREEP_PERIOD_MS: u32 = 1_000;

/// `sample_ms` and every difference taken with it are read modulo 2^16.
const RING: u32 = 0xFFFF;

/// One sender's clock as the server reads it. A slot's clock starts afresh with each connection
/// and after each teleport.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct SenderClock {
    /// `arrival - sample_ms` of the fastest input, modulo 2^16, with the creep since; `None`
    /// until the first input that carries a time.
    offset: Option<u32>,
    /// When the previous timed input arrived, for the creep.
    last_arrival: u32,
    /// Server milliseconds not yet turned into creep.
    creep_carry_ms: u32,
    /// How much earlier than its arrival the latest input sampled its state, within the window.
    excess_ms: u32,
}

impl SenderClock {
    /// Take in an input that arrived at `arrival` with the sender's `sample_ms`. An input without
    /// one is placed at its arrival.
    pub fn observe(&mut self, arrival: u32, sample_ms: Option<u32>) {
        let Some(sample_ms) = sample_ms else {
            self.excess_ms = 0;
            return;
        };
        // Both clocks are read modulo 2^16: the difference is unambiguous while jitter and drift
        // stay under 32 s. An input faster than the fastest has an excess past half the ring.
        let transit = arrival.wrapping_sub(sample_ms) & RING;
        let crept = self.offset.map(|offset| {
            self.creep_carry_ms = self.creep_carry_ms.saturating_add(
                // A server clock that stepped back creeps nothing.
                arrival
                    .wrapping_sub(self.last_arrival)
                    .cast_signed()
                    .max(0)
                    .cast_unsigned(),
            );
            let creep = self.creep_carry_ms / CREEP_PERIOD_MS;
            self.creep_carry_ms %= CREEP_PERIOD_MS;
            offset.wrapping_add(creep.min(RING >> 1)) & RING
        });
        self.last_arrival = arrival;
        let excess = crept.map(|crept| transit.wrapping_sub(crept) & RING);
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

    /// Where a state the server takes in at `server_tick` lies on the sender's time: earlier by
    /// the latest input's excess, and after `previous`, the subject's last state. A state the
    /// window would put at or before `previous` goes 1 ms after it, or at it when that is past
    /// `server_tick`: an observer drops a state no newer than the one it holds.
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

    /// Forget the clock: the next timed input is taken as the fastest.
    pub fn reset(&mut self) {
        *self = Self::default();
    }
}

#[cfg(test)]
mod tests {
    use proptest::prelude::*;

    use super::*;

    proptest! {
        /// Whatever a sender sends, each state lies within the window before its arrival, never
        /// after it, and after the previous state unless both arrived in the same millisecond.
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

    /// Feed `(arrival, sample)` pairs and return where each state is placed.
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
    fn a_state_is_never_placed_after_its_arrival_nor_past_the_window() {
        // 400 ms slower than the first: placed 250 ms before its arrival, not 400.
        let placed = placements(&[(10_000, 5_000), (10_500, 5_100)]);
        assert_eq!(placed, [10_000, 10_500 - SAMPLE_WINDOW_MS]);
        // Faster than every input before: the new fastest, placed at its arrival.
        let placed = placements(&[(10_000, 5_000), (10_050, 5_100)]);
        assert_eq!(placed, [10_000, 10_050]);
    }

    #[test]
    fn placements_never_go_back() {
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
