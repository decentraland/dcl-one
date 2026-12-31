//! Where the Pulse server places a sender's states in time: at the moment the sender sampled each
//! (`PlayerStateInput.sample_ms`), on the server's clock, so that jitter on the sender's uplink
//! does not move them. A restatement of `services/catalyst/comms/src/pulse/sender_clock.rs`, which
//! lives in another workspace and has its own tests; `model_conformance` holds the server model that
//! uses it to the server's bytes, the reset past [`RESET_EXCESS_MS`] included ([`super::server`]). A
//! change there needs the same change here.
//!
//! Per sender, the server keeps the offset between the sender's clock and its own: the fastest
//! input fixes it, and it rises 1 ms a second to follow drift and a slower route. A slower input
//! is placed earlier than its arrival by how much slower it came, at most [`SAMPLE_WINDOW_MS`],
//! and after the sender's previous state. An input more than [`RESET_EXCESS_MS`] slower than the
//! fastest starts the offset afresh; a teleport keeps it. The server also starts it afresh on a
//! reconnect, which the models do not make. Arithmetic on `sample_ms` is modulo 2^16.

/// The most a state is placed before its arrival.
const SAMPLE_WINDOW_MS: u32 = 250;

/// An input this much slower than the fastest starts a new clock instead of counting as jitter.
const RESET_EXCESS_MS: u32 = 2_000;

/// The fastest transit grows 1 ms in each period of this length.
const CREEP_PERIOD_MS: u32 = 1_000;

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
