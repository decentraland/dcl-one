//! Where the Pulse server places a sender's states in time: at the moment the sender sampled each
//! (`PlayerStateInput.sample_ms`), on the server's clock, so that jitter on the sender's uplink
//! does not move them. A restatement of `services/catalyst/comms/src/pulse/sender_clock.rs`, which
//! lives in another workspace; its tests below are that file's, with the same placements, and
//! `model_conformance` holds the server model that uses it to the server's bytes, short of the
//! reset past [`RESET_EXCESS_MS`], which only the tests below play. A change there needs the same
//! change here.
//!
//! Per sender, the server keeps the offset between the sender's clock and its own: the fastest
//! input fixes it, and it rises 1 ms a second to follow drift and a slower route. A slower input
//! is placed earlier than its arrival by how much slower it came, at most [`SAMPLE_WINDOW_MS`],
//! and after the sender's previous state. An input more than [`RESET_EXCESS_MS`] slower than the
//! fastest starts the offset afresh; a teleport keeps it. The server also starts it afresh on a
//! reconnect, which the models do not make. Arithmetic on `sample_ms` is modulo 2^16.

/// The most a state is placed before its arrival.
pub const SAMPLE_WINDOW_MS: u32 = 250;

/// An input this much slower than the fastest starts a new clock instead of counting as jitter.
pub const RESET_EXCESS_MS: u32 = 2_000;

/// The fastest transit grows 1 ms in each period of this length.
pub const CREEP_PERIOD_MS: u32 = 1_000;

/// `sample_ms` and every difference taken with it are read modulo 2^16.
const SAMPLE_MASK: u32 = 0xFFFF;

/// The sender's clock as the server reads it, from the inputs it has taken.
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
    /// Take in an input that arrived at server time `arrival`, sampled at `sample_ms` on the
    /// sender's clock. An input without one is placed at its arrival.
    pub fn observe(&mut self, arrival: u32, sample_ms: Option<u32>) {
        let Some(sample_ms) = sample_ms else {
            self.excess_ms = 0;
            return;
        };
        // an input faster than the fastest wraps to an excess past half the ring, and so
        // becomes the new fastest
        let transit = arrival.wrapping_sub(sample_ms) & SAMPLE_MASK;
        let crept = self.offset.map(|offset| {
            // a server clock that stepped back creeps nothing
            let elapsed = arrival.wrapping_sub(self.last_timed_arrival) as i32;
            self.creep_carry_ms = self.creep_carry_ms.saturating_add(elapsed.max(0) as u32);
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

    /// Where a state taken in at server time `server_tick` lies on the sender's time, after
    /// `previous`, the sender's last placed state: an observer drops a state no newer than the one
    /// it holds. It equals `previous` only when 1 ms later would be past `server_tick`.
    pub fn place(&self, server_tick: u32, previous: Option<u32>) -> u32 {
        let placed = server_tick.wrapping_sub(self.excess_ms);
        match previous {
            Some(previous) if (placed.wrapping_sub(previous) as i32) <= 0 => {
                let next = previous.wrapping_add(1);
                if (server_tick.wrapping_sub(next) as i32) >= 0 {
                    next
                } else {
                    previous
                }
            }
            _ => placed,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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

    /// whatever a sender sends, each state lies within the window before its arrival and after
    /// the previous state, equal to it only when both arrived in the same millisecond
    #[test]
    fn any_input_stays_within_its_window() {
        // a fixed walk over gaps, clocks and absent times in place of the server's proptest
        let mut seed = 0x9E37_79B9_u32;
        let mut next = move || {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            seed
        };
        for run in 0..64 {
            let mut clock = SenderClock::default();
            let mut arrival = next();
            let mut previous: Option<u32> = None;
            for _ in 0..200 {
                arrival = arrival.wrapping_add(next() % 400);
                let sample_ms = if next() % 8 == 0 { None } else { Some(next()) };
                clock.observe(arrival, sample_ms);
                let placed = clock.place(arrival, previous);
                let before = arrival.wrapping_sub(placed);
                assert!(
                    before <= SAMPLE_WINDOW_MS,
                    "run {run}: {before} ms before arrival"
                );
                if let Some(previous) = previous {
                    let after = placed.wrapping_sub(previous) as i32;
                    assert!(
                        after > 0 || (after == 0 && previous == arrival),
                        "run {run}"
                    );
                }
                previous = Some(placed);
            }
        }
    }

    #[test]
    fn jitter_on_the_uplink_leaves_the_senders_intervals() {
        // sampled every 100 ms, transit 150 ms then 180, 120, 170, 150 ms
        let placed = placements(&[
            (1_150, 1_000),
            (1_280, 1_100),
            (1_320, 1_200),
            (1_470, 1_300),
            (1_550, 1_400),
        ]);
        // the fastest so far fixes the clock: 150 ms, then 120 ms from the third input on
        assert_eq!(placed, [1_150, 1_250, 1_320, 1_420, 1_520]);
    }

    #[test]
    fn a_slower_input_is_placed_the_window_early_and_a_faster_at_its_arrival() {
        let placed = placements(&[(10_000, 5_000), (10_500, 5_100)]);
        assert_eq!(placed, [10_000, 10_500 - SAMPLE_WINDOW_MS]);
        let placed = placements(&[(10_000, 5_000), (10_050, 5_100)]);
        assert_eq!(placed, [10_000, 10_050]);
    }

    #[test]
    fn placements_go_forward_except_within_one_millisecond() {
        let placed = placements(&[(1_000, 0), (1_300, 100), (1_310, 310)]);
        assert_eq!(placed, [1_000, 1_100, 1_310]);
        let placed = placements(&[(1_000, 0), (1_100, 0), (1_101, 1)]);
        assert_eq!(placed, [1_000, 1_001, 1_002]);
        let mut clock = SenderClock::default();
        clock.observe(1_000, Some(0));
        assert_eq!(clock.place(1_000, Some(1_000)), 1_000);
    }

    #[test]
    fn a_much_slower_input_is_a_new_clock() {
        let placed = placements(&[(10_000, 5_000), (10_100, 2_100), (10_200, 2_200)]);
        assert_eq!(placed, [10_000, 10_100, 10_200]);
    }

    #[test]
    fn the_fastest_transit_creeps_up_to_follow_a_slower_route() {
        let mut clock = SenderClock::default();
        clock.observe(0, Some(0));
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
}
