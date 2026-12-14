//! The Pulse server as one observer sees one subject, after `services/catalyst/comms`'s peer
//! simulation: each input that changes the subject's state becomes its newest, stamped with the
//! time it arrived, and an input the newest state already matches is dropped, as the server's
//! `matches_player_state` drops it, so a player standing still goes silent; on each tick the
//! observer is sent what changed since the state last sent to it, as a delta against that state,
//! unreliable and sequenced. The first state goes out as the join, a resync is answered with the
//! full state and a teleport goes out as one, all reliable. Several inputs between two ticks leave
//! only the last. It serves the subject at the near tier: every [`TICK_SECS`], with the near tier's
//! full deltas.
//!
//! The server lives in another workspace, so this model restates what it needs of it. A change to
//! the server in any of these places needs the same change here:
//! - `services/catalyst/comms/src/pulse/snapshot.rs`, `PeerSnapshot::matches_player_state` and
//!   `PeerSnapshot::publish_teleport`: the fields that `matches_player_state` below compares, and
//!   the state [`Server::teleport`] leaves;
//! - `services/catalyst/comms/src/pulse/server/mod.rs`, `DEFAULT_SIMULATION_STEPS`: [`TICK_SECS`]
//!   is its first step, 50 ms; the 100 and 200 ms tiers are not modelled;
//! - `services/catalyst/comms/src/pulse/simulation/mod.rs`, `resync_with_delta`: a resync here is
//!   always answered with the full state;
//! - `services/catalyst/comms/src/pulse/simulation/mod.rs`, `flush_delta_batch`, with the batch
//!   encoding in `services/catalyst/comms/src/pulse/batch.rs`: the server batches deltas by the
//!   observer's feature bits, with a sample age per subject, where this model sends one
//!   `PlayerStateDeltaTier0` a tick, stamped with the input's arrival time.

use alloy_core::primitives::Address;
#[cfg(test)]
use bevy::math::Vec3;
use dcl_component::proto_components::pulse;

/// The subject's id on the observer's connection.
const SUBJECT: u32 = 7;
/// The server tick of the run's start, milliseconds, far from zero as a running server's is.
pub(crate) const CLOCK_START_MS: f64 = 1_000_000.0;
/// The realm the subject is in.
const REALM: &str = "rig";
/// The server's tick for the near tier, seconds.
pub(crate) const TICK_SECS: f64 = 0.05;
/// A subject slower than this, m/s, stands.
#[cfg(test)]
const STANDING_SPEED: f32 = 0.05;

/// What the server sends the observer on one tick, and whether it goes reliable.
pub type Outgoing = (pulse::ServerMessage, bool);

struct Snapshot {
    seq: u32,
    tick: u32,
    state: pulse::PlayerState,
    /// The state is a teleport's, which the next input always replaces.
    teleport: bool,
}

pub struct Server {
    wallet: Address,
    latest: Option<Snapshot>,
    /// The sequence and state last sent to the observer.
    sent: Option<(u32, pulse::PlayerState)>,
    resync_requested: bool,
    /// A teleport arrived that the observer has not been sent yet.
    teleported: bool,
}

impl Server {
    pub fn new(wallet: Address) -> Self {
        Self {
            wallet,
            latest: None,
            sent: None,
            resync_requested: false,
            teleported: false,
        }
    }

    /// An input from the subject that arrived at `at_ms`. Returns the server time of the state it
    /// makes the newest, seconds, or `None` when the newest state already matches it.
    pub fn input(&mut self, at_ms: f64, state: pulse::PlayerState) -> Option<f64> {
        if self
            .latest
            .as_ref()
            .is_some_and(|latest| !latest.teleport && matches_player_state(&latest.state, &state))
        {
            return None;
        }
        Some(self.publish(at_ms, state, false))
    }

    /// A teleport from the subject that arrived at `at_ms`, as the server's `publish_teleport`
    /// takes it: the new position, standing and still, facing, looking and pointing as before.
    /// Returns the server time of the state it makes the newest, seconds.
    pub fn teleport(&mut self, at_ms: f64, request: pulse::TeleportRequest) -> f64 {
        let previous = self.latest.as_ref().map(|latest| &latest.state);
        let state = pulse::PlayerState {
            parcel_index: request.parcel_index,
            position_x: request.position_x,
            position_y: request.position_y,
            position_z: request.position_z,
            rotation_y: previous.map_or(0, |p| p.rotation_y),
            head_yaw: previous.and_then(|p| p.head_yaw),
            head_pitch: previous.and_then(|p| p.head_pitch),
            point_at_x: previous.and_then(|p| p.point_at_x),
            point_at_y: previous.and_then(|p| p.point_at_y),
            point_at_z: previous.and_then(|p| p.point_at_z),
            state_flags: pulse::PlayerAnimationFlags::Grounded as u32,
            // the server's raw zero, as `publish_teleport` sets it
            velocity_x: 0,
            velocity_y: 0,
            velocity_z: 0,
            glide_state: pulse::GlideState::PropClosed as i32,
            ..Default::default()
        };
        self.teleported = true;
        self.publish(at_ms, state, true)
    }

    fn publish(&mut self, at_ms: f64, state: pulse::PlayerState, teleport: bool) -> f64 {
        let seq = self.latest.as_ref().map_or(1, |latest| latest.seq + 1);
        let tick = (CLOCK_START_MS + at_ms).round() as u32;
        self.latest = Some(Snapshot {
            seq,
            tick,
            state,
            teleport,
        });
        f64::from(tick) / 1000.0
    }

    /// Whether the next tick sends the observer the delta that stops the subject: from a moving
    /// state last sent to a standing one.
    #[cfg(test)]
    pub fn stops(&self) -> bool {
        let (Some(latest), Some((seq, from))) = (&self.latest, &self.sent) else {
            return false;
        };
        let speed = |s: &pulse::PlayerState| {
            Vec3::new(
                s.velocity_x_dequantized(),
                s.velocity_y_dequantized(),
                s.velocity_z_dequantized(),
            )
            .length()
        };
        *seq != latest.seq
            && !self.teleported
            && !self.resync_requested
            && speed(from) > STANDING_SPEED
            && speed(&latest.state) <= STANDING_SPEED
    }

    /// A resync request from the observer.
    pub fn resync(&mut self, _request: pulse::ResyncRequest) {
        self.resync_requested = true;
    }

    /// What one tick sends the observer.
    pub fn tick(&mut self) -> Option<Outgoing> {
        use pulse::server_message::Message;

        let latest = self.latest.as_ref()?;
        let full = || pulse::PlayerStateFull {
            subject_id: SUBJECT,
            sequence: latest.seq,
            server_tick: latest.tick,
            state: Some(latest.state.clone()),
        };
        let (message, reliable) = match &self.sent {
            None => (
                Message::PlayerJoined(pulse::PlayerJoined {
                    user_id: format!("{:#x}", self.wallet),
                    profile_version: 1,
                    state: Some(full()),
                    realm: REALM.to_owned(),
                }),
                true,
            ),
            Some(_) if self.teleported => (
                Message::Teleported(pulse::TeleportPerformed {
                    subject_id: SUBJECT,
                    sequence: latest.seq,
                    server_tick: latest.tick,
                    state: Some(latest.state.clone()),
                    realm: REALM.to_owned(),
                }),
                true,
            ),
            Some(_) if self.resync_requested => (Message::PlayerStateFull(full()), true),
            Some((seq, _)) if *seq == latest.seq => return None,
            Some((seq, from)) => (Message::PlayerStateDelta(delta(*seq, from, latest)), false),
        };
        self.resync_requested = false;
        self.teleported = false;
        self.sent = Some((latest.seq, latest.state.clone()));
        Some((
            pulse::ServerMessage {
                message: Some(message),
            },
            reliable,
        ))
    }
}

/// Whether `state` changes nothing the server keeps of `current`: the fields its
/// `PeerSnapshot::matches_player_state` compares (which also lets the first input after a
/// teleport through). The server keeps a pointing target only while the pointing flag is set.
fn matches_player_state(current: &pulse::PlayerState, state: &pulse::PlayerState) -> bool {
    let point = |s: &pulse::PlayerState| {
        (s.state_flags & pulse::PlayerAnimationFlags::PointingAt as u32 != 0).then_some((
            s.point_at_x,
            s.point_at_y,
            s.point_at_z,
        ))
    };
    current.parcel_index == state.parcel_index
        && current.position_x == state.position_x
        && current.position_y == state.position_y
        && current.position_z == state.position_z
        && current.velocity_x == state.velocity_x
        && current.velocity_y == state.velocity_y
        && current.velocity_z == state.velocity_z
        && current.rotation_y == state.rotation_y
        && current.jump_count == state.jump_count
        && current.movement_blend == state.movement_blend
        && current.slide_blend == state.slide_blend
        && current.head_yaw == state.head_yaw
        && current.head_pitch == state.head_pitch
        && point(current) == point(state)
        && current.state_flags == state.state_flags
        && current.glide_state == state.glide_state
}

/// The tier 0 delta from `from` (sequence `baseline_seq`) to `to`: the fields that changed.
fn delta(
    baseline_seq: u32,
    from: &pulse::PlayerState,
    to: &Snapshot,
) -> pulse::PlayerStateDeltaTier0 {
    let s = &to.state;
    let changed = |a: u32, b: u32| (a != b).then_some(b);
    pulse::PlayerStateDeltaTier0 {
        subject_id: SUBJECT,
        baseline_seq,
        new_seq: to.seq,
        server_tick: to.tick,
        parcel_index: (from.parcel_index != s.parcel_index).then_some(s.parcel_index),
        position_x: changed(from.position_x, s.position_x),
        position_y: changed(from.position_y, s.position_y),
        position_z: changed(from.position_z, s.position_z),
        velocity_x: changed(from.velocity_x, s.velocity_x),
        velocity_y: changed(from.velocity_y, s.velocity_y),
        velocity_z: changed(from.velocity_z, s.velocity_z),
        rotation_y: changed(from.rotation_y, s.rotation_y),
        movement_blend: changed(from.movement_blend, s.movement_blend),
        slide_blend: changed(from.slide_blend, s.slide_blend),
        head_yaw: s.head_yaw.filter(|_| from.head_yaw != s.head_yaw),
        head_pitch: s.head_pitch.filter(|_| from.head_pitch != s.head_pitch),
        state_flags: changed(from.state_flags, s.state_flags),
        glide_state: (from.glide_state != s.glide_state).then_some(s.glide_state),
        jump_count: (from.jump_count != s.jump_count).then_some(s.jump_count),
        point_at_x: s.point_at_x.filter(|_| from.point_at_x != s.point_at_x),
        point_at_y: s.point_at_y.filter(|_| from.point_at_y != s.point_at_y),
        point_at_z: s.point_at_z.filter(|_| from.point_at_z != s.point_at_z),
    }
}
