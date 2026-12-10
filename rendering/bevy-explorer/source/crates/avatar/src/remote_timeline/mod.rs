//! The timing core of remote avatar playback: every remote avatar plays its received states on
//! the Pulse server's clock, a target delay behind the newest one.
//!
//! - [`ClockFloor`](clock::ClockFloor) (one per Pulse session) estimates the offset of local
//!   time from server time as the lower envelope of `r − s` over recent regular deltas.
//! - [`DelayController`](delay::DelayController) (one per avatar) measures how long each segment
//!   between two deltas takes to arrive in full, keeps the target delay at a quantile of that,
//!   and moves the avatar's playhead toward `now − offset − delay` by time dilation.
//!
//! Plain arithmetic on seconds, no ECS: the receiver systems own the samples and call in.

#![cfg_attr(
    not(test),
    expect(
        dead_code,
        reason = "the timing core is exercised by its tests until the receiver plays from it"
    )
)]

pub(crate) mod clock;
pub(crate) mod delay;

/// Why a sample was sent. Only a regular delta is stamped close to its send time; every other
/// kind can carry the server time of an older state (a standing player's full state can be
/// seconds old), so its `r − s` says nothing about the network.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SampleKind {
    /// A delta in the regular stream.
    Delta,
    /// A delta the server sent reliably to answer a resync request.
    ResyncReply,
    /// A full state: a first sighting in view, a tier promotion, a recovery.
    Full,
    Teleport,
    Join,
    /// A held delta applied once a full state supplied its baseline.
    Replay,
}

/// The timing of one received avatar state.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Sample {
    /// Server time of the state, seconds: the Pulse `server_tick`, unwrapped.
    pub(crate) s: f64,
    /// Local real time of the frame that decoded it, seconds. Real, not virtual, time: the
    /// network does not pause or clamp its frame delta.
    pub(crate) r: f64,
    pub(crate) kind: SampleKind,
    /// Bumped on every Pulse reconnect or server change: server times of different epochs are
    /// not comparable.
    pub(crate) clock_epoch: u32,
}

impl Sample {
    /// Whether the sample may feed the clock floor and the delay statistics.
    fn feeds_statistics(&self) -> bool {
        self.kind == SampleKind::Delta
    }
}
