//! The Pulse server as one observer sees one subject, after `services/catalyst/comms`'s peer
//! simulation: each input that changes the subject's state becomes its newest, placed at the time
//! the sender sampled it ([`SenderClock`]), and an input the newest state already matches is
//! dropped, as the server's `matches_player_state` drops it, so a player standing still goes
//! silent; on each tick the observer is sent what changed since the state last sent to it, as a
//! delta against that state, unreliable and sequenced. The first state goes out as the join, a
//! resync is answered with the full state and a teleport goes out as one, all reliable. Several
//! inputs between two ticks leave only the last. It serves the subject at the observer's [`Tier`]:
//! the one the observer's distance picks when the caller places the observer
//! ([`Server::observe_from`]), the caller's fixed one otherwise (the near tier by default): every
//! [`TICK_SECS`] with every field of a delta near, every second or fourth tick with fewer further
//! out, nothing past the far tier's radius. The sender's inputs are held to the server's budget
//! ([`InputBudget`]).
//!
//! The server lives in another workspace, so this model restates what it needs of it. Its test
//! `model_conformance` (`services/catalyst/comms/src/pulse/server/tests/model_conformance.rs`)
//! plays scripted inputs through the server and keeps what the observer is sent in
//! `model_conformance.json` beside it; `the_model_sends_what_the_pulse_server_sends` below plays
//! the same inputs through this model and expects the same messages, byte for byte. A change to
//! the server in any of these places needs the same change here:
//! - `services/catalyst/comms/src/pulse/snapshot.rs`, `PeerSnapshot::matches_player_state`,
//!   `PeerSnapshotPublisher::publish_teleport` and `SnapshotBoard::publish`, with
//!   `PlayerState::point_at_raw` in `services/catalyst/comms/src/pulse/messages.rs`: the teleport
//!   test and the fields that `matches_player_state` below compares, the state [`Server::teleport`]
//!   leaves, the pointing target a state keeps ([`kept`]) and the first sequence (0);
//! - `services/catalyst/comms/src/pulse/sender_clock.rs`, with `SnapshotBoard::observe_sample` and
//!   `sample_tick` and the input arm of `apply_gameplay` in
//!   `services/catalyst/comms/src/pulse/server/mod.rs`: [`SenderClock`], which every admitted input
//!   but the handshake's times, a repeat included, and which places every state the subject
//!   publishes, a teleport's included, at the time the observer is sent. The server's own logic,
//!   the input budget here, stays on arrival time;
//! - `services/catalyst/comms/src/pulse/server/mod.rs`, `DEFAULT_SIMULATION_STEPS`, with the tier
//!   pacing of `process_visible_subjects` and the fields of `create_delta_message` in
//!   `services/catalyst/comms/src/pulse/simulation/mod.rs`: [`TICK_SECS`] is the first step and
//!   [`Tier`] the three, each with the fields its delta carries; a resync is answered at the next
//!   tick whatever the tier;
//! - `services/catalyst/comms/src/pulse/interest.rs`, `SpatialAreaOfInterest::classify` and its
//!   radii: [`Tier::at_distance`]; `services/catalyst/comms/src/pulse/simulation/mod.rs`,
//!   `process_existing_subject` and `handle_resync_or_delta`: a subject brought to a nearer tier is
//!   sent the full state; `sweep_stale_views`: one out of sight for [`VIEW_STALE_TICKS`] is left;
//! - `services/catalyst/comms/src/pulse/simulation/mod.rs`, `handle_resync_or_delta`: a resync is
//!   answered with the full state, as the server answers it with `resync_with_delta` off, its
//!   default (`PULSE_RESYNC_WITH_DELTA` in `services/catalyst/comms/src/pulse/env.rs`);
//!   `process_existing_subject`: a teleport goes out as the teleport's own state, and the inputs
//!   after it in the next delta;
//! - `services/catalyst/comms/src/pulse/hardening.rs`, `GameplayRateLimiter::admit_input`,
//!   `DEFAULT_INPUT_MAX_HZ` / `DEFAULT_INPUT_BURST` and `INPUT_OVERFLOW_STREAK_GAP_MS` /
//!   `INPUT_SUSTAINED_OVERFLOW_MS`, with `apply_gameplay` in
//!   `services/catalyst/comms/src/pulse/server/mod.rs`: [`InputBudget::Drop`]. The first state is
//!   the handshake's, which the budget does not charge; the teleport's and the registrations'
//!   budgets are not modelled;
//! - `services/catalyst/comms/src/pulse/simulation/mod.rs`, `send_delta` and `flush_delta_batch`:
//!   the server batches deltas, with a sample age per subject, only for an observer whose
//!   handshake asks for a batch feature. This client asks only for the scene-driven animation
//!   (`HandshakeRequest.protocol_features` in `comms::pulse::plugin`), so it is sent one
//!   `PlayerStateDeltaTier0` per subject a tick, stamped with the time the state is placed at, as
//!   here;
//! - `services/catalyst/comms/src/pulse/server/mod.rs`, `DEFAULT_RING_CAPACITY`, with
//!   `scan_intermediate_events` and `scene_animation_changes` in
//!   `services/catalyst/comms/src/pulse/simulation/mod.rs`: the server reads what the subject did
//!   between two sends from its last [`HISTORY`] states. A teleport older than those goes out as
//!   the newest state, and an animation change older than those as the oldest state that still
//!   shows it;
//! - `services/catalyst/comms/src/pulse/snapshot.rs`, `SceneContentRegistry` and
//!   `SceneAnimationState::after_input`: the scene files the subject registered and the clip an
//!   input leaves it playing ([`Server::register`], `after_input` below). The registry here holds
//!   every index, takes no budget and refuses no registration, where the server refuses an index
//!   that is 0 or not above the last;
//! - `services/catalyst/comms/src/pulse/snapshot.rs`, `SceneContentRegistry::note_input` and
//!   `take_awaited`, with `publish_awaited_clip` in `services/catalyst/comms/src/pulse/server/mod.rs`:
//!   an input that names a file before its registration arrives ([`Awaited`]). Emotes are not
//!   modelled;
//! - `services/catalyst/comms/src/pulse/simulation/mod.rs`, `scene_animation_changes`,
//!   `scene_animation_delta`, `scene_animation_full`, `age_on_subject_clock` and `ContentTold`: the
//!   clip a full state carries, the changes a delta lists, each with its age on the subject's time
//!   and pose, and the keys that go ahead of them. The observer here reads the animation, keeps
//!   every key, and a delta's changes are held to their count ([`MAX_ANIMATION_CHANGES`]) and not
//!   to their bytes.

use std::collections::{HashMap, HashSet, VecDeque};

use alloy_core::primitives::Address;
use bevy::math::{Vec2, Vec3};
use comms::pulse::PulseParcelGrid;
use dcl_component::proto_components::pulse;

use super::sender_clock::SenderClock;

/// The subject's id on the observer's connection.
const SUBJECT: u32 = 7;
/// The server tick of the run's start, milliseconds, far from zero as a running server's is.
pub(crate) const CLOCK_START_MS: f64 = 1_000_000.0;
/// The realm the subject is in.
const REALM: &str = "rig";
/// The server's tick for the near tier, seconds.
pub(crate) const TICK_SECS: f64 = 0.05;

/// How far the observer sees the subject at the near and mid tiers, and at all, metres: the
/// server's `DEFAULT_AOI_TIER0_RADIUS`, `DEFAULT_AOI_TIER1_RADIUS` and `DEFAULT_AOI_MAX_RADIUS`.
const NEAR_RADIUS: f32 = 30.0;
const MID_RADIUS: f32 = 60.0;
const MAX_RADIUS: f32 = 200.0;

/// Every this many ticks the server leaves the subjects the observer has not seen for more than
/// [`VIEW_STALE_TICKS`]: its `SWEEP_CHECK_INTERVAL` and `VIEW_STALE_TICKS`.
const SWEEP_CHECK_INTERVAL: u32 = 20;
const VIEW_STALE_TICKS: u32 = 60;

/// The sender's movement inputs a second the server's budget refills, and how many it holds: its
/// `DEFAULT_INPUT_MAX_HZ` and `DEFAULT_INPUT_BURST`.
const INPUT_MAX_HZ: u32 = 20;
const INPUT_BURST: u8 = 16;
/// With [`InputBudget::Drop`], the inputs dropped one within this of the last, milliseconds, for
/// [`INPUT_SUSTAINED_OVERFLOW_MS`], disconnect the sender: the server's
/// `INPUT_OVERFLOW_STREAK_GAP_MS` and `INPUT_SUSTAINED_OVERFLOW_MS`.
const INPUT_OVERFLOW_GAP_MS: u32 = 1_000;
const INPUT_SUSTAINED_OVERFLOW_MS: u32 = 5_000;

/// How often the server sends an observer a subject, which it picks by their distance: the steps
/// of `DEFAULT_SIMULATION_STEPS`, 50, 100 and 200 ms, over its [`TICK_SECS`] tick. The self
/// replica serves at the tier `/self_replica start --tier` names, the near one by default, or at
/// the one its observer's distance picks (`--observer-east`), and the replication rig's cells at
/// their scenario's. A nearer tier orders first.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Default, clap::ValueEnum, serde::Deserialize,
)]
#[serde(rename_all = "lowercase")]
pub enum Tier {
    /// Every tick, with every field.
    #[default]
    Near,
    /// Every second tick, without the slide blend or the head's turn.
    Mid,
    /// Every fourth tick, with the mid tier's fields: the velocity and the movement blend go out
    /// at every tier.
    Far,
}

impl Tier {
    /// The tier's name, as `/self_replica start --tier` takes it.
    pub fn name(self) -> String {
        use clap::ValueEnum;
        self.to_possible_value()
            .expect("no tier is skipped")
            .get_name()
            .to_owned()
    }

    /// The tier the server serves a subject at `distance` metres from the observer, on the
    /// ground: `None` past the far tier's radius, where the observer is not sent it.
    pub fn at_distance(distance: f32) -> Option<Self> {
        // squared, as the server compares them
        let squared = distance * distance;
        if squared > MAX_RADIUS * MAX_RADIUS {
            None
        } else if squared <= NEAR_RADIUS * NEAR_RADIUS {
            Some(Tier::Near)
        } else if squared <= MID_RADIUS * MID_RADIUS {
            Some(Tier::Mid)
        } else {
            Some(Tier::Far)
        }
    }

    /// How many ticks apart the observer is sent the subject.
    fn every(self) -> u32 {
        match self {
            Tier::Near => 1,
            Tier::Mid => 2,
            Tier::Far => 4,
        }
    }
}

/// What the server does with a movement input past its budget, which refills [`INPUT_MAX_HZ`]
/// inputs a second up to [`INPUT_BURST`]: a sender whose uplink stalls and then delivers what it
/// held at once overflows it. By default the input is dropped, as the Pulse server drops it; the
/// other way refuses the sender. A sender refused, or disconnected, leaves the observer and sends
/// nothing more: its reconnection is not modelled.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, clap::ValueEnum)]
pub enum InputBudget {
    /// Drop each input past the budget before anything reads it, publishing nothing for it, and
    /// disconnect the sender only once its inputs have kept overflowing for
    /// [`INPUT_SUSTAINED_OVERFLOW_MS`], each within [`INPUT_OVERFLOW_GAP_MS`] of the one before.
    #[default]
    Drop,
    /// Disconnect the sender at the first input past the budget.
    Refuse,
}

impl InputBudget {
    /// The budget's name, as `/self_replica start --input-budget` takes it.
    pub fn name(self) -> String {
        use clap::ValueEnum;
        self.to_possible_value()
            .expect("no budget is skipped")
            .get_name()
            .to_owned()
    }
}

/// The sender's input budget as the server keeps it, refilled one input every
/// `1000 / INPUT_MAX_HZ` ms from the time of the first, which finds it full.
#[derive(Default)]
struct Bucket {
    tokens: u8,
    /// 0 before the first input.
    last_refill_ms: u32,
    /// When the inputs that keep overflowing began to, and when the last of them did.
    overflow: Option<(u32, u32)>,
}

impl Bucket {
    /// Whether an input that arrived at server time `now` passes `budget`: `None` when it
    /// disconnects the sender.
    fn admit(&mut self, budget: InputBudget, now: u32) -> Option<bool> {
        let interval = 1000 / INPUT_MAX_HZ;
        if self.last_refill_ms == 0 {
            self.tokens = INPUT_BURST;
            self.last_refill_ms = now.max(1);
        } else {
            let refills = now.wrapping_sub(self.last_refill_ms) / interval;
            if refills > 0 {
                self.tokens = u8::try_from(u32::from(self.tokens).saturating_add(refills))
                    .map_or(INPUT_BURST, |tokens| tokens.min(INPUT_BURST));
                self.last_refill_ms = self.last_refill_ms.wrapping_add(refills * interval);
            }
        }
        if self.tokens > 0 {
            self.tokens -= 1;
            return Some(true);
        }
        match budget {
            InputBudget::Refuse => None,
            InputBudget::Drop => {
                let since = match self.overflow {
                    Some((since, last)) if now.wrapping_sub(last) <= INPUT_OVERFLOW_GAP_MS => since,
                    _ => now,
                };
                self.overflow = Some((since, now));
                (now.wrapping_sub(since) < INPUT_SUSTAINED_OVERFLOW_MS).then_some(false)
            }
        }
    }
}

/// A subject slower than this, m/s, stands.
#[cfg(test)]
const STANDING_SPEED: f32 = 0.05;

/// How many of the subject's newest states the server keeps: its `DEFAULT_RING_CAPACITY`.
const HISTORY: usize = 20;

/// The most scene-animation changes one delta lists; past it the oldest are left out.
const MAX_ANIMATION_CHANGES: usize = 8;

/// One message the server sends the observer, and whether it goes reliable.
pub type Outgoing = (pulse::ServerMessage, bool);

/// The subject's scene-driven animation as the server holds it: the clip it plays, if any, with
/// its file by the id the server names it to the observer and every code stated, and the latest
/// seek and set of sounds with how many of each the server has accepted.
#[derive(Clone, PartialEq, Default)]
struct Animation {
    clip: Option<pulse::SceneAnimation>,
    seek_count: u32,
    playback_time: f32,
    sound_count: u32,
    sounds: Vec<u32>,
}

#[derive(Clone)]
struct Snapshot {
    seq: u32,
    /// Where the state is placed on the sender's time ([`SenderClock::place`]): the time the
    /// observer is sent.
    tick: u32,
    /// Without its animation, which `animation` holds.
    state: pulse::PlayerState,
    animation: Animation,
    /// The time and state at which the subject made the animation change this state brings, when
    /// they are not this state's own: the change waited for the registration of a file it names.
    /// The time is placed on the sender's time, as the input that asked for the change was.
    made: Option<(u32, pulse::PlayerState)>,
    /// The state is a teleport's, which the next input always replaces.
    teleport: bool,
}

/// The animation of an input that named a file, its clip or a sound, by an index the subject had
/// not registered yet: what the input asked to play, and the state it arrived with and the time
/// that state was placed at.
struct Awaited {
    /// The highest of those indices, whose registration is the last the input waits for.
    index: u32,
    animation: pulse::SceneAnimation,
    tick: u32,
    state: pulse::PlayerState,
}

pub struct Server {
    wallet: Address,
    /// The tier the subject is served at while the observer has no place.
    tier: Tier,
    /// Where the observer stands, on the ground of the server's world (x and z, metres), which
    /// picks the tier by its distance from the subject's newest state.
    observer: Option<Vec2>,
    /// The tier the subject was last sent at: a nearer one brings the full state.
    sent_tier: Tier,
    /// The tick the observer last saw the subject at, while it holds it.
    seen: u32,
    budget: InputBudget,
    bucket: Bucket,
    /// The sender's clock, as the server reads it from the sample times of its inputs.
    clock: SenderClock,
    /// The sender was refused or disconnected, and whether the observer is still to be told.
    gone: Option<bool>,
    /// The server's count of its ticks: the observer is sent the subject on each tick it counts
    /// at a multiple of the tier's step.
    ticks: u32,
    latest: Option<Snapshot>,
    /// The sequence, state and animation last sent to the observer: none while it does not hold
    /// the subject.
    sent: Option<(u32, pulse::PlayerState, Animation)>,
    resync_requested: bool,
    /// The sequence of the newest teleport, while the observer has not been sent it.
    teleported: Option<u32>,
    /// The scene files the subject registered, by its index: each as the id it has here.
    registered: HashMap<u32, u32>,
    /// The scene files with an id, as scene and content hash: a file's id is its place, from 1.
    files: Vec<(String, String)>,
    /// The ids the observer has been sent the key of.
    told: HashSet<u32>,
    /// The newest [`HISTORY`] states, oldest first.
    history: VecDeque<Snapshot>,
    /// The clip the subject's inputs name by an index it has not registered yet.
    awaited: Option<Awaited>,
}

impl Server {
    pub fn new(wallet: Address) -> Self {
        Self {
            wallet,
            tier: Tier::Near,
            observer: None,
            sent_tier: Tier::Near,
            seen: 0,
            budget: InputBudget::default(),
            bucket: Bucket::default(),
            clock: SenderClock::default(),
            gone: None,
            ticks: 0,
            latest: None,
            sent: None,
            resync_requested: false,
            teleported: None,
            registered: HashMap::new(),
            files: Vec::new(),
            told: HashSet::new(),
            history: VecDeque::with_capacity(HISTORY),
            awaited: None,
        }
    }

    /// This server, sending the observer the subject at `tier`, its count of ticks starting at
    /// `first_tick`: where the tier's steps fall among the ticks.
    pub fn at_tier(self, tier: Tier, first_tick: u32) -> Self {
        Self {
            tier,
            ticks: first_tick,
            ..self
        }
    }

    /// This server, holding the sender's inputs to `budget`.
    pub fn with_input_budget(self, budget: InputBudget) -> Self {
        Self { budget, ..self }
    }

    /// Place the observer at `at`, on the ground of the server's world (x and z, metres, on the
    /// server's axes): from the next tick on, the subject is served at the tier their distance
    /// picks, and not at all past the far tier's radius. `None` serves it at the fixed tier.
    pub fn observe_from(&mut self, at: Option<Vec2>) {
        self.observer = at;
    }

    /// Where the subject's newest state stands on the ground of the server's world, as the
    /// server places it from its parcel and position.
    pub fn subject_ground(&self) -> Option<Vec2> {
        let state = &self.latest.as_ref()?.state;
        let local = Vec3::new(
            state.position_x_dequantized(),
            state.position_y_dequantized(),
            state.position_z_dequantized(),
        );
        let world = PulseParcelGrid::default().decode_to_world(state.parcel_index, local);
        Some(Vec2::new(world.x, world.z))
    }

    /// The tier the observer is sent the subject at now, or `None` when it is sent nothing: the
    /// subject has no state yet, stands past the far tier's radius, or was disconnected.
    pub fn tier_now(&self) -> Option<Tier> {
        if self.gone.is_some() {
            return None;
        }
        let ground = self.subject_ground()?;
        match self.observer {
            None => Some(self.tier),
            Some(observer) => Tier::at_distance(ground.distance(observer)),
        }
    }

    /// A scene file the subject registered, which arrived at `at_ms`, for its inputs to name by
    /// `index`. An animation that waited for it plays from now, as a change the subject made when
    /// its input first asked for it; a teleport is left to its first input. Returns the time of the
    /// state that makes the newest, seconds on the server's clock, if it makes one.
    pub fn register(
        &mut self,
        at_ms: f64,
        registration: pulse::SceneContentRegistration,
    ) -> Option<f64> {
        if self.gone.is_some() {
            return None;
        }
        let file = (registration.scene_hash, registration.content_hash);
        let id = match self.files.iter().position(|held| *held == file) {
            Some(at) => at as u32 + 1,
            None => {
                self.files.push(file);
                self.files.len() as u32
            }
        };
        self.registered.insert(registration.index, id);
        // a lower index can no longer be registered
        let awaited = self
            .awaited
            .take_if(|awaited| awaited.index <= registration.index)
            .filter(|awaited| awaited.index == registration.index)?;
        let latest = self.latest.as_ref().filter(|latest| !latest.teleport)?;
        let animation = after_input(
            &latest.animation,
            Some(&awaited.animation),
            &self.registered,
        );
        if animation == latest.animation {
            return None;
        }
        let state = latest.state.clone();
        let made = Some((awaited.tick, awaited.state));
        Some(self.publish(at_ms, state, animation, made, false))
    }

    /// An input from the subject that arrived at `at_ms`, which the sender sampled at `sample_ms`
    /// on its own clock (`PlayerStateInput.sample_ms`). Returns the time of the state it makes the
    /// newest, seconds on the server's clock, or `None` when the newest state already matches it,
    /// or the budget drops it or refuses the sender ([`InputBudget`]). The first state stands for
    /// the handshake's, which the budget does not charge and which carries no sample time.
    pub fn input(
        &mut self,
        at_ms: f64,
        state: pulse::PlayerState,
        sample_ms: Option<u32>,
    ) -> Option<f64> {
        if self.gone.is_some() {
            return None;
        }
        let arrival = tick_at(at_ms);
        if self.latest.is_some() {
            match self.bucket.admit(self.budget, arrival) {
                Some(true) => {}
                Some(false) => return None,
                None => {
                    // an observer that holds the subject is told it left
                    self.gone = Some(self.sent.is_some());
                    return None;
                }
            }
            // before the repeat check: a repeat of the state still times the sender's clock
            self.clock.observe(arrival, sample_ms);
        }
        self.note_input(self.place(arrival), &state);
        let mut state = kept(state);
        let held = self.latest.as_ref().map(|latest| &latest.animation);
        let input = state.scene_animation.take();
        // the inputs a wait lasts through change nothing either
        let animation = if input
            .as_ref()
            .is_some_and(|input| self.waits_through(input))
        {
            held.cloned().unwrap_or_default()
        } else {
            after_input(
                held.unwrap_or(&Animation::default()),
                input.as_ref(),
                &self.registered,
            )
        };
        if self
            .latest
            .as_ref()
            .is_some_and(|latest| matches_player_state(latest, &state, &animation))
        {
            return None;
        }
        Some(self.publish(at_ms, state, animation, None, false))
    }

    /// Take in the animation of an input whose state is placed at `tick`. One that names a file by
    /// an index a registration may still bring waits for the highest such index. The wait lasts
    /// while the inputs name the same clip. Any other input ends it.
    fn note_input(&mut self, tick: u32, state: &pulse::PlayerState) {
        let Some(animation) = state.scene_animation.as_ref() else {
            self.awaited = None;
            return;
        };
        if self.waits_through(animation) {
            return;
        }
        self.awaited = awaited_index(&self.registered, animation).map(|index| Awaited {
            index,
            animation: animation.clone(),
            tick,
            state: pulse::PlayerState {
                scene_animation: None,
                ..state.clone()
            },
        });
    }

    /// Whether an input that carries `animation` is one a wait lasts through: it names the clip
    /// of the input that waits.
    fn waits_through(&self, animation: &pulse::SceneAnimation) -> bool {
        self.awaited
            .as_ref()
            .is_some_and(|awaited| awaited.animation.clip == animation.clip)
    }

    /// A teleport from the subject that arrived at `at_ms`, as the server's `publish_teleport`
    /// takes it: the new position, standing and still, facing, looking and pointing as before.
    /// Returns the time of the state it makes the newest, seconds on the server's clock, or `None`
    /// once the sender is gone. A teleport keeps the sender's clock: its state is placed as the
    /// latest input was.
    pub fn teleport(&mut self, at_ms: f64, request: pulse::TeleportRequest) -> Option<f64> {
        if self.gone.is_some() {
            return None;
        }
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
        // a teleport ends a wait: the input after it names the clip from the new place
        self.awaited = None;
        // a teleport keeps the clip the subject plays
        let animation = self.latest.as_ref().map(|latest| latest.animation.clone());
        let at = self.publish(at_ms, state, animation.unwrap_or_default(), None, true);
        self.teleported = self.latest.as_ref().map(|latest| latest.seq);
        Some(at)
    }

    fn publish(
        &mut self,
        at_ms: f64,
        state: pulse::PlayerState,
        animation: Animation,
        made: Option<(u32, pulse::PlayerState)>,
        teleport: bool,
    ) -> f64 {
        // the server's first sequence is 0
        let seq = self
            .latest
            .as_ref()
            .map_or(0, |latest| latest.seq.wrapping_add(1));
        let tick = self.place(tick_at(at_ms));
        let published = Snapshot {
            seq,
            tick,
            state,
            animation,
            made,
            teleport,
        };
        if self.history.len() == HISTORY {
            self.history.pop_front();
        }
        self.history.push_back(published.clone());
        self.latest = Some(published);
        f64::from(tick) / 1000.0
    }

    /// Where a state taken in at server time `arrival` lies on the sender's time, after the
    /// subject's newest state.
    fn place(&self, arrival: u32) -> u32 {
        self.clock
            .place(arrival, self.latest.as_ref().map(|latest| latest.tick))
    }

    /// Whether the next tick sends the observer the delta that stops the subject: from a moving
    /// state last sent to a standing one.
    #[cfg(test)]
    pub fn stops(&self) -> bool {
        let (Some(latest), Some((seq, from, _))) = (&self.latest, &self.sent) else {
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
            && self.teleported.is_none()
            && !self.resync_requested
            && speed(from) > STANDING_SPEED
            && speed(&latest.state) <= STANDING_SPEED
    }

    /// A resync request from the observer, which the next tick answers.
    pub fn resync(&mut self, _request: pulse::ResyncRequest) {
        self.resync_requested = true;
    }

    /// What one tick sends the observer, in order: the keys of the scene files its state names
    /// that the observer has not been sent, reliable, then the state; or that the subject left,
    /// when its sender is gone or the observer has not seen it for [`VIEW_STALE_TICKS`].
    pub fn tick(&mut self) -> Vec<Outgoing> {
        let tick = self.ticks;
        self.ticks = self.ticks.wrapping_add(1);
        // a resync request lasts the tick that reads it, as the server's does
        let resync = std::mem::take(&mut self.resync_requested);
        let mut out = Vec::new();
        if let Some(tell) = self.gone {
            if tell {
                out.push(left());
                self.gone = Some(false);
                self.sent = None;
            }
            return out;
        }
        if let Some(tier) = self.tier_now() {
            if self.sent.is_some() {
                self.seen = tick;
            }
            // a resync is answered whatever the tier, once the observer holds the subject
            let resync = resync && self.sent.is_some();
            if resync || tick.is_multiple_of(tier.every()) {
                self.send(tick, tier, resync, &mut out);
            }
        }
        if tick.is_multiple_of(SWEEP_CHECK_INTERVAL)
            && self.sent.is_some()
            && tick.wrapping_sub(self.seen) > VIEW_STALE_TICKS
        {
            out.push(left());
            self.sent = None;
        }
        out
    }

    /// What the observer is sent of the subject on a tick that serves it at `tier`: the join, a
    /// teleport not sent yet, the full state for a resync or a nearer tier than the last, or the
    /// delta from the state last sent.
    fn send(&mut self, tick: u32, tier: Tier, resync: bool, out: &mut Vec<Outgoing>) {
        use pulse::server_message::Message;

        let Some(latest) = self.latest.as_ref() else {
            return;
        };
        let promoted = self.sent.is_some() && tier < self.sent_tier;
        self.sent_tier = tier;
        // a teleport goes out as its own state, and the inputs after it in the next delta; one the
        // history no longer holds goes out as the newest state
        let teleport = self.sent.as_ref().and(self.teleported).map(|seq| {
            let kept = self.history.iter().find(|state| state.seq == seq);
            kept.unwrap_or(latest)
        });
        let shown = teleport.unwrap_or(latest);
        // a full state carries the clip without a seek or sounds: one a delta has not brought
        // is late
        let state = || pulse::PlayerState {
            scene_animation: full_animation(&shown.animation),
            ..shown.state.clone()
        };
        let full = || pulse::PlayerStateFull {
            subject_id: SUBJECT,
            sequence: shown.seq,
            server_tick: shown.tick,
            state: Some(state()),
        };
        let clip = shown.animation.clip.iter().filter_map(|clip| clip.clip);
        let (message, reliable, named): (_, _, Vec<u32>) = match &self.sent {
            None => (
                Message::PlayerJoined(pulse::PlayerJoined {
                    user_id: format!("{:#x}", self.wallet),
                    profile_version: 1,
                    state: Some(full()),
                    realm: REALM.to_owned(),
                }),
                true,
                clip.collect(),
            ),
            Some(_) if teleport.is_some() => (
                Message::Teleported(pulse::TeleportPerformed {
                    subject_id: SUBJECT,
                    sequence: shown.seq,
                    server_tick: shown.tick,
                    state: Some(state()),
                    realm: REALM.to_owned(),
                }),
                true,
                clip.collect(),
            ),
            Some(_) if resync || promoted => {
                (Message::PlayerStateFull(full()), true, clip.collect())
            }
            Some((seq, ..)) if *seq == latest.seq => return,
            Some((seq, from, from_animation)) => {
                // the states since the one last sent whose animation differs from the one before
                let mut held = from_animation;
                let moments: Vec<&Snapshot> = self
                    .history
                    .iter()
                    .filter(|state| {
                        let changed = state.seq > *seq && state.animation != *held;
                        if changed {
                            held = &state.animation;
                        }
                        changed
                    })
                    .collect();
                let listed = &moments[moments.len().saturating_sub(MAX_ANIMATION_CHANGES)..];
                let named = listed
                    .iter()
                    .flat_map(|moment| {
                        let clip = moment.animation.clip.iter().filter_map(|clip| clip.clip);
                        clip.chain(moment.animation.sounds.iter().copied())
                    })
                    .collect();
                let mut delta = delta(*seq, from, latest, tier);
                delta.scene_animation_changes = animation_changes(from_animation, listed, latest);
                (Message::PlayerStateDelta(delta), false, named)
            }
        };
        for id in named {
            if !self.told.insert(id) {
                continue;
            }
            let (scene_hash, content_hash) = self.files[id as usize - 1].clone();
            out.push((
                pulse::ServerMessage {
                    message: Some(Message::SceneContentKey(pulse::SceneContentKey {
                        id,
                        scene_hash,
                        content_hash,
                    })),
                },
                true,
            ));
        }
        out.push((
            pulse::ServerMessage {
                message: Some(message),
            },
            reliable,
        ));
        if self.sent.is_none() {
            self.seen = tick;
        }
        self.sent = Some((shown.seq, shown.state.clone(), shown.animation.clone()));
        self.teleported = None;
    }
}

/// That the subject left the observer's sight, reliable.
fn left() -> Outgoing {
    (
        pulse::ServerMessage {
            message: Some(pulse::server_message::Message::PlayerLeft(
                pulse::PlayerLeft {
                    subject_id: SUBJECT,
                },
            )),
        },
        true,
    )
}

/// The server time of an arrival at `at_ms`, milliseconds.
fn tick_at(at_ms: f64) -> u32 {
    (CLOCK_START_MS + at_ms).round() as u32
}

/// Whether a registration may still bring `index`: it is above every index registered.
fn may_register(registered: &HashMap<u32, u32>, index: u32) -> bool {
    registered.keys().all(|held| index > *held)
}

/// The highest index `animation` names, as its clip or a sound, that a registration may still
/// bring.
fn awaited_index(registered: &HashMap<u32, u32>, animation: &pulse::SceneAnimation) -> Option<u32> {
    let named = animation.clip.iter().chain(&animation.sounds).copied();
    named.filter(|index| may_register(registered, *index)).max()
}

/// What the subject plays after an input that carries `input`, with `registered` the scene files
/// it registered: no clip when it carries none, the held clip's file when it names an index not
/// registered (none if no clip is held), each code the input leaves out at its default, and a seek
/// or sounds only while a clip plays. An input that names a file, its clip or a sound, by an index
/// a registration may still bring changes nothing: it is taken in when the last of those
/// registrations arrives ([`Server::register`]).
fn after_input(
    held: &Animation,
    input: Option<&pulse::SceneAnimation>,
    registered: &HashMap<u32, u32>,
) -> Animation {
    use pulse::SceneAnimation as A;

    if input.is_some_and(|input| awaited_index(registered, input).is_some()) {
        return held.clone();
    }
    let clip = input.and_then(|input| {
        let id = input
            .clip
            .and_then(|index| registered.get(&index).copied())
            .or_else(|| held.clip.as_ref().and_then(|clip| clip.clip))?;
        Some(A {
            clip: Some(id),
            speed: input.speed.or(Some(A::speed_quantized(1.0))),
            transition_seconds: input.transition_seconds.or(Some(0)),
            flags: input.flags.or(Some(0)),
            tilt_pitch: input.tilt_pitch.or(Some(A::tilt_pitch_quantized(0.0))),
            tilt_roll: input.tilt_roll.or(Some(A::tilt_roll_quantized(0.0))),
            ..Default::default()
        })
    });
    let mut next = Animation {
        clip,
        ..held.clone()
    };
    if let (Some(input), Some(_)) = (input, &next.clip) {
        if let Some(time) = input.playback_time {
            next.seek_count = next.seek_count.wrapping_add(1);
            next.playback_time = time;
        }
        let sounds: Vec<u32> = input
            .sounds
            .iter()
            .filter_map(|index| registered.get(index).copied())
            .collect();
        if !sounds.is_empty() {
            next.sound_count = next.sound_count.wrapping_add(1);
            next.sounds = sounds;
        }
    }
    next
}

/// The animation as a full state carries it: absent while no clip plays, and with the counts of
/// seeks and sounds but neither a seek nor sounds.
fn full_animation(animation: &Animation) -> Option<pulse::SceneAnimation> {
    Some(pulse::SceneAnimation {
        seek_count: Some(animation.seek_count),
        sound_count: Some(animation.sound_count),
        ..animation.clip.clone()?
    })
}

/// What changed in the animation from `from` to `to`, or `None` when nothing an observer plays
/// did. An ended clip is `clip` 0; a new seek or set of sounds goes with its count, and only while
/// a clip plays.
fn animation_delta(from: &Animation, to: &Animation) -> Option<pulse::SceneAnimation> {
    let Some(clip) = &to.clip else {
        return from.clip.is_some().then(|| pulse::SceneAnimation {
            clip: Some(0),
            ..Default::default()
        });
    };
    let held = from.clip.as_ref();
    let differs = |code: fn(&pulse::SceneAnimation) -> Option<u32>| {
        code(clip).filter(|_| held.is_none_or(|held| code(held) != code(clip)))
    };
    let mut delta = pulse::SceneAnimation {
        clip: differs(|clip| clip.clip),
        speed: differs(|clip| clip.speed),
        transition_seconds: differs(|clip| clip.transition_seconds),
        flags: differs(|clip| clip.flags),
        tilt_pitch: differs(|clip| clip.tilt_pitch),
        tilt_roll: differs(|clip| clip.tilt_roll),
        ..Default::default()
    };
    if from.seek_count != to.seek_count {
        delta.seek_count = Some(to.seek_count);
        delta.playback_time = Some(to.playback_time);
    }
    if from.sound_count != to.sound_count {
        delta.sound_count = Some(to.sound_count);
        delta.sounds = to.sounds.clone();
    }
    (delta != pulse::SceneAnimation::default()).then_some(delta)
}

/// `moments` as the changes a delta to `to` lists, oldest first: each states what differs from the
/// one before it (from `from`, for the first), how long before `to` the subject made it, on the
/// subject's time, and the subject's pose then. A moment that is `to` itself carries no pose: the
/// delta states it. A change that waited for a registration carries the time and pose its input
/// asked for it at.
fn animation_changes(
    from: &Animation,
    moments: &[&Snapshot],
    to: &Snapshot,
) -> Vec<pulse::SceneAnimationChange> {
    let mut held = from;
    let mut changes = Vec::with_capacity(moments.len());
    for moment in moments {
        let animation = animation_delta(held, &moment.animation);
        held = &moment.animation;
        let Some(animation) = animation else {
            continue;
        };
        let made = match &moment.made {
            Some((tick, state)) => Some((*tick, state)),
            None => (moment.seq != to.seq).then_some((moment.tick, &moment.state)),
        };
        // on the subject's time; a change made on an input placed after `to`, which a later and
        // slower input came before, is 0 old
        let age = to.tick.wrapping_sub(made.map_or(to.tick, |(tick, _)| tick));
        let mut change = pulse::SceneAnimationChange {
            age_ms: if (age as i32) < 0 { 0 } else { age },
            animation: Some(animation),
            ..Default::default()
        };
        if let Some((_, s)) = made {
            change.parcel_index = Some(s.parcel_index);
            change.position_x = Some(s.position_x);
            change.position_y = Some(s.position_y);
            change.position_z = Some(s.position_z);
            change.velocity_x = Some(s.velocity_x);
            change.velocity_y = Some(s.velocity_y);
            change.velocity_z = Some(s.velocity_z);
            change.rotation_y = Some(s.rotation_y);
        }
        changes.push(change);
    }
    changes
}

/// The pointing target the server keeps of `state`: its three coordinates while the pointing
/// flag is set, and none without the flag or with a coordinate missing.
fn point_at(state: &pulse::PlayerState) -> Option<(u32, u32, u32)> {
    if state.state_flags & pulse::PlayerAnimationFlags::PointingAt as u32 == 0 {
        return None;
    }
    Some((state.point_at_x?, state.point_at_y?, state.point_at_z?))
}

/// `state` as the server keeps an input's: with the pointing target of [`point_at`]. A teleport's
/// state keeps the target of the state before it, flag or none ([`Server::teleport`]).
fn kept(state: pulse::PlayerState) -> pulse::PlayerState {
    let point = point_at(&state);
    pulse::PlayerState {
        point_at_x: point.map(|p| p.0),
        point_at_y: point.map(|p| p.1),
        point_at_z: point.map(|p| p.2),
        ..state
    }
}

/// Whether an input that leaves the subject at `state` playing `animation` changes nothing the
/// server keeps of `current`, as its `PeerSnapshot::matches_player_state` decides: never after a
/// teleport, whose first input always gets through, and otherwise when the animation and the
/// fields it compares match. Each coordinate of the pointing target held is compared with the
/// input's [`point_at`], as the server compares them.
fn matches_player_state(
    current: &Snapshot,
    state: &pulse::PlayerState,
    animation: &Animation,
) -> bool {
    let held = &current.state;
    let point = point_at(state);
    !current.teleport
        && current.animation == *animation
        && held.parcel_index == state.parcel_index
        && held.position_x == state.position_x
        && held.position_y == state.position_y
        && held.position_z == state.position_z
        && held.velocity_x == state.velocity_x
        && held.velocity_y == state.velocity_y
        && held.velocity_z == state.velocity_z
        && held.rotation_y == state.rotation_y
        && held.jump_count == state.jump_count
        && held.movement_blend == state.movement_blend
        && held.slide_blend == state.slide_blend
        && held.head_yaw == state.head_yaw
        && held.head_pitch == state.head_pitch
        && held.point_at_x == point.map(|p| p.0)
        && held.point_at_y == point.map(|p| p.1)
        && held.point_at_z == point.map(|p| p.2)
        && held.state_flags == state.state_flags
        && held.glide_state == state.glide_state
}

/// The delta from `from` (sequence `baseline_seq`) to `to` at `tier`: the fields that changed,
/// but for those the tier leaves out.
fn delta(
    baseline_seq: u32,
    from: &pulse::PlayerState,
    to: &Snapshot,
    tier: Tier,
) -> pulse::PlayerStateDeltaTier0 {
    let s = &to.state;
    let changed = |a: u32, b: u32| (a != b).then_some(b);
    let delta = pulse::PlayerStateDeltaTier0 {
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
        // the caller lists them
        scene_animation_changes: Vec::new(),
    };
    match tier {
        Tier::Near => delta,
        // the velocity and the movement blend go out at every tier
        Tier::Mid | Tier::Far => pulse::PlayerStateDeltaTier0 {
            slide_blend: None,
            head_yaw: None,
            head_pitch: None,
            ..delta
        },
    }
}

#[cfg(test)]
mod tests {
    use pulse::server_message::Message;

    use super::*;

    const WALLET: Address = Address::repeat_byte(0xcc);

    /// An input at `x` (a position code), moving and looking about.
    fn moving(x: u32) -> pulse::PlayerState {
        pulse::PlayerState {
            position_x: x,
            velocity_x: 300 + x,
            movement_blend: x,
            slide_blend: x,
            head_yaw: Some(x),
            state_flags: pulse::PlayerAnimationFlags::Grounded as u32,
            ..Default::default()
        }
    }

    /// The delta among `sent`, if one went.
    fn delta_of(sent: &[Outgoing]) -> Option<&pulse::PlayerStateDeltaTier0> {
        sent.iter().find_map(|(message, _)| match &message.message {
            Some(Message::PlayerStateDelta(delta)) => Some(delta),
            _ => None,
        })
    }

    /// The pointing target a state of `sent` carries, as a joined or teleported subject's.
    fn sent_target(sent: &[Outgoing]) -> (Option<u32>, Option<u32>, Option<u32>, u32) {
        let state = sent
            .iter()
            .find_map(|(message, _)| match &message.message {
                Some(Message::PlayerJoined(joined)) => joined.state.as_ref()?.state.as_ref(),
                Some(Message::Teleported(teleported)) => teleported.state.as_ref(),
                _ => None,
            })
            .expect("a joined or teleported state");
        (
            state.point_at_x,
            state.point_at_y,
            state.point_at_z,
            state.state_flags,
        )
    }

    /// an input's pointing coordinates go out only with the pointing flag, and a teleport keeps
    /// the target before it, though its state has no pointing flag, as `publish_teleport` keeps it
    #[test]
    fn a_teleport_sends_the_pointing_target_before_it() {
        let target = |flags: u32| pulse::PlayerState {
            state_flags: flags,
            point_at_x: Some(1),
            point_at_y: Some(2),
            point_at_z: Some(3),
            ..moving(10)
        };
        let grounded = pulse::PlayerAnimationFlags::Grounded as u32;
        let pointing = grounded | pulse::PlayerAnimationFlags::PointingAt as u32;

        let mut server = Server::new(WALLET);
        server.input(0.0, target(grounded), None);
        assert_eq!(sent_target(&server.tick()), (None, None, None, grounded));

        server.input(50.0, target(pointing), None);
        let delta = delta_of(&server.tick()).expect("a delta").clone();
        assert_eq!(
            (delta.point_at_x, delta.point_at_y, delta.point_at_z),
            (Some(1), Some(2), Some(3))
        );

        server.teleport(
            100.0,
            pulse::TeleportRequest {
                position_x: 50,
                ..Default::default()
            },
        );
        assert_eq!(
            sent_target(&server.tick()),
            (Some(1), Some(2), Some(3), grounded)
        );
    }

    /// a pointing target the server cannot keep whole is kept as none, so an input that changes
    /// only such a target changes nothing
    #[test]
    fn an_input_pointing_without_a_whole_target_matches_one_pointing_without_one() {
        let pointing = |y: Option<u32>| pulse::PlayerState {
            state_flags: pulse::PlayerAnimationFlags::PointingAt as u32,
            point_at_x: Some(1),
            point_at_y: y,
            point_at_z: None,
            ..moving(10)
        };
        let mut server = Server::new(WALLET);
        assert!(server.input(0.0, pointing(Some(2)), None).is_some());
        assert_eq!(server.input(10.0, pointing(None), None), None);
    }

    /// the first input after a teleport gets through even when it states what the teleport left, as
    /// `PeerSnapshot::matches_player_state` lets it
    #[test]
    fn the_first_input_after_a_teleport_always_gets_through() {
        let mut server = Server::new(WALLET);
        server.input(0.0, moving(10), None);
        server.teleport(
            10.0,
            pulse::TeleportRequest {
                position_x: 50,
                ..Default::default()
            },
        );
        let left = server.latest.as_ref().expect("a state").state.clone();
        assert!(server.input(20.0, left.clone(), None).is_some());
        assert_eq!(server.input(30.0, left, None), None);
    }

    /// each tier sends the subject on its own share of the ticks, and answers a resync at the next
    /// tick whatever its share
    #[test]
    fn a_further_tier_sends_the_subject_every_second_or_fourth_tick() {
        for (tier, every) in [(Tier::Near, 1), (Tier::Mid, 2), (Tier::Far, 4)] {
            let mut server = Server::new(WALLET).at_tier(tier, 0);
            let mut sent = Vec::new();
            for tick in 0..16u32 {
                server.input(f64::from(tick) * 50.0, moving(tick + 1), None);
                sent.push(!server.tick().is_empty());
            }
            let expected: Vec<bool> = (0..16).map(|tick| tick % every == 0).collect();
            assert_eq!(sent, expected, "{tier:?}");

            // tick 16, on every tier's share, sends the change; the resync is answered at tick
            // 17, off the mid and far tiers' share
            server.input(800.0, moving(100), None);
            assert!(delta_of(&server.tick()).is_some(), "{tier:?}");
            server.resync(pulse::ResyncRequest::default());
            let answer = server.tick();
            assert!(
                matches!(
                    answer.last().map(|(message, _)| &message.message),
                    Some(Some(Message::PlayerStateFull(_)))
                ),
                "{tier:?}: {answer:?}"
            );
        }
    }

    /// the mid and far tiers' deltas leave out the slide blend and the head's turn, and carry the
    /// velocity and the movement blend as the near tier's do
    #[test]
    fn a_further_tier_leaves_fields_out_of_its_deltas() {
        let delta_at = |tier| {
            let mut server = Server::new(WALLET).at_tier(tier, 0);
            server.input(0.0, moving(1), None);
            server.tick();
            for _ in 1..4 {
                server.tick();
            }
            server.input(200.0, moving(2), None);
            delta_of(&server.tick()).expect("a delta").clone()
        };
        let near = delta_at(Tier::Near);
        assert!(near.slide_blend.is_some() && near.head_yaw.is_some());
        assert!(near.velocity_x.is_some() && near.movement_blend.is_some());
        let mid = delta_at(Tier::Mid);
        assert!(mid.slide_blend.is_none() && mid.head_yaw.is_none());
        assert!(mid.velocity_x.is_some() && mid.movement_blend.is_some());
        let far = delta_at(Tier::Far);
        assert!(far.slide_blend.is_none() && far.head_yaw.is_none());
        assert_eq!(far.velocity_x, Some(302));
        assert_eq!(far.movement_blend, Some(2));
        assert_eq!(far.position_x, Some(2));
    }

    /// The server time of the state `sent` brings, milliseconds from the model's clock start.
    fn stamp_of(sent: &[Outgoing]) -> Option<u32> {
        let tick = sent
            .iter()
            .find_map(|(message, _)| match &message.message {
                Some(Message::PlayerStateDelta(delta)) => Some(delta.server_tick),
                Some(Message::PlayerJoined(joined)) => Some(joined.state.as_ref()?.server_tick),
                Some(Message::Teleported(teleported)) => Some(teleported.server_tick),
                _ => None,
            })?;
        Some(tick - CLOCK_START_MS as u32)
    }

    /// each state goes out at the time its sender sampled it, as the server places it: the
    /// uplink's lateness comes off, up to 250 ms, never past the state before; a teleport keeps
    /// the sender's clock; a sender that sends no sample time is stamped on arrival
    #[test]
    fn a_state_goes_out_at_its_sample_time() {
        let mut server = Server::new(WALLET);
        // the handshake's state, then inputs sampled every 100 ms that come 10, 40 and 400 ms
        // late, on a clock of the sender's own
        let sample = |at: u32| Some(at.wrapping_sub(5_000) & 0xFFFF);
        server.input(0.0, moving(1), None);
        assert_eq!(stamp_of(&server.tick()), Some(0));
        let mut stamps = Vec::new();
        for (step, late) in [(1u32, 10u32), (2, 40), (3, 10), (4, 400)] {
            let at = step * 100;
            server.input(f64::from(at + late), moving(step + 1), sample(at));
            stamps.push(stamp_of(&server.tick()));
        }
        // 10 ms late is the fastest; 30 ms slower goes 30 ms early, 390 ms slower the window's
        // 250 ms
        assert_eq!(stamps, [Some(110), Some(210), Some(310), Some(550)]);
        server.teleport(
            900.0,
            pulse::TeleportRequest {
                position_x: 50,
                ..Default::default()
            },
        );
        assert_eq!(stamp_of(&server.tick()), Some(900 - 250));
        server.input(1_000.0, moving(60), None);
        assert_eq!(stamp_of(&server.tick()), Some(1_000));
    }

    /// What `model_conformance` in the Pulse server's tests plays through the server, and what the
    /// server sends the observer at each tick.
    const CONFORMANCE: &str = include_str!(concat!(
        env!("DCL_ONE_ROOT"),
        "/services/catalyst/comms/src/pulse/server/tests/model_conformance.json"
    ));

    /// the model sends the observer what the Pulse server sends it, message for message and byte
    /// for byte, on the inputs the server's own test plays: moving, repeating itself and
    /// standing, a resync, a teleport with an input behind it, an observer that walks away
    /// through the tiers, the far one while the subject stops, and back, out of sight and back,
    /// a teleport out of sight that the history has lost by the time the observer is back, an
    /// uplink that delivers more than the input budget at once, the inputs past it dropped and the
    /// sender kept, one that does so until the sender is disconnected, and one that turns so slow
    /// that the sender's clock starts afresh; each input late by the uplink and placed at its sample
    /// time
    #[test]
    fn the_model_sends_what_the_pulse_server_sends() {
        use alloy_core::primitives::hex;
        use prost::Message as _;

        let fixture: serde_json::Value = serde_json::from_str(CONFORMANCE).expect("json");
        assert_eq!(fixture["wallet"], format!("{WALLET:#x}"));
        assert_eq!(fixture["subject"], SUBJECT);
        assert_eq!(fixture["realm"], REALM);
        assert_eq!(fixture["profile_version"], 1);
        assert_eq!(fixture["clock_start_ms"], CLOCK_START_MS);
        let decoded = |sent: &[(bool, String)]| -> Vec<(bool, pulse::ServerMessage)> {
            sent.iter()
                .map(|(reliable, hex)| {
                    let bytes = hex::decode(hex).expect("hex");
                    let message = pulse::ServerMessage::decode(&*bytes).expect("a message");
                    (*reliable, message)
                })
                .collect()
        };
        let cases = fixture["cases"].as_array().expect("cases");
        assert!(cases.len() >= 6, "{}", cases.len());
        for case in cases {
            let name = case["name"].as_str().expect("a name");
            let first_tick = u32::try_from(case["first_tick"].as_u64().expect("a tick")).unwrap();
            let mut server = Server::new(WALLET).at_tier(Tier::Near, first_tick);
            let mut ticks = 0;
            for (at, step) in case["steps"].as_array().expect("steps").iter().enumerate() {
                let now = || step["now"].as_f64().expect("a time") - CLOCK_START_MS;
                let message =
                    |field: &str| hex::decode(step[field].as_str().expect("hex")).expect("hex");
                match step["kind"].as_str().expect("a kind") {
                    "observer" => {
                        let coordinate = |axis: &str| step[axis].as_f64().expect("metres") as f32;
                        server.observe_from(Some(Vec2::new(coordinate("x"), coordinate("z"))));
                    }
                    "input" => {
                        let state = pulse::PlayerState::decode(&*message("state")).expect("state");
                        let sample_ms = step["sample_ms"]
                            .as_u64()
                            .map(|sample| u32::try_from(sample).expect("16 bits"));
                        server.input(now(), state, sample_ms);
                    }
                    "teleport" => {
                        let request =
                            pulse::TeleportRequest::decode(&*message("request")).expect("request");
                        server.teleport(now(), request);
                    }
                    "resync" => server.resync(pulse::ResyncRequest::default()),
                    "tick" => {
                        ticks += 1;
                        let sent: Vec<(bool, String)> = server
                            .tick()
                            .iter()
                            .map(|(message, reliable)| {
                                (*reliable, hex::encode(message.encode_to_vec()))
                            })
                            .collect();
                        let expected: Vec<(bool, String)> = step["sent"]
                            .as_array()
                            .expect("sent")
                            .iter()
                            .map(|sent| {
                                let reliable = sent["reliable"].as_bool().expect("reliable");
                                (reliable, sent["message"].as_str().expect("hex").to_owned())
                            })
                            .collect();
                        assert!(
                            sent == expected,
                            "{name}, step {at} at {} ms: the model sent\n{:#?}\nwhere the server \
                             sent\n{:#?}",
                            step["now"],
                            decoded(&sent),
                            decoded(&expected),
                        );
                    }
                    kind => panic!("{name}: a step of kind {kind}"),
                }
            }
            assert!(ticks > 0, "{name}");
        }
    }

    /// the inputs a stalled uplink delivers at once past the budget refuse the sender, which
    /// leaves the observer, or are dropped while the sender keeps being sent
    #[test]
    fn inputs_past_the_budget_refuse_the_sender_or_are_dropped() {
        for budget in [InputBudget::Refuse, InputBudget::Drop] {
            let mut server = Server::new(WALLET).with_input_budget(budget);
            // ten inputs a second for a second, each sent on
            for step in 0..10u32 {
                server.input(f64::from(step) * 100.0, moving(step + 1), None);
                server.tick();
            }
            // the uplink stalls for two seconds and then delivers its twenty inputs at once
            let published = (0..20u32)
                .filter(|step| server.input(3000.0, moving(100 + step), None).is_some())
                .count();
            assert_eq!(published, 16, "{budget:?}");
            let sent = server.tick();
            let left = sent.iter().any(|(message, reliable)| {
                *reliable && matches!(message.message, Some(Message::PlayerLeft(_)))
            });
            assert_eq!(left, budget == InputBudget::Refuse, "{budget:?}: {sent:?}");
            assert_eq!(delta_of(&sent).is_some(), budget == InputBudget::Drop);
            let after = server.input(3100.0, moving(200), None);
            assert_eq!(after.is_some(), budget == InputBudget::Drop, "{budget:?}");
            assert_eq!(server.tick().is_empty(), budget == InputBudget::Refuse);
        }
    }

    /// past the budget for five seconds on end, inputs dropped one within a second of the last,
    /// the sender is disconnected even when dropped inputs are
    #[test]
    fn inputs_past_the_budget_for_long_disconnect_a_dropping_sender() {
        let mut server = Server::new(WALLET).with_input_budget(InputBudget::Drop);
        let mut gone_at = None;
        // forty inputs a second, twice the budget
        for step in 0..400u32 {
            let at = f64::from(step) * 25.0;
            server.input(at, moving(step + 1), None);
            let left = server
                .tick()
                .iter()
                .any(|(message, _)| matches!(message.message, Some(Message::PlayerLeft(_))));
            if left {
                gone_at = Some(at);
                break;
            }
        }
        // the budget empties by one input every 50 ms, so the first is dropped at 0.8 s and one
        // in two after it
        let gone_at = gone_at.expect("the sender was disconnected");
        assert!((5750.0..5850.0).contains(&gone_at), "{gone_at}");
    }

    /// a clip that changed while the observer was away is still listed once the history has lost
    /// the state that brought it: from the oldest state kept, at that state's age
    #[test]
    fn a_change_older_than_the_history_is_listed_from_the_oldest_state_kept() {
        let playing = |x: u32, speed: u32| pulse::PlayerState {
            scene_animation: Some(pulse::SceneAnimation {
                clip: Some(1),
                speed: Some(speed),
                ..Default::default()
            }),
            ..moving(x)
        };
        let mut server = Server::new(WALLET);
        server.register(
            0.0,
            pulse::SceneContentRegistration {
                index: 1,
                scene_hash: "scene".into(),
                content_hash: "Walk".into(),
            },
        );
        server.input(0.0, playing(1, 1), None);
        let near = server.subject_ground();
        server.observe_from(near);
        server.tick();
        server.observe_from(near.map(|near| near + Vec2::X * 500.0));
        // the first of them brings the change; the history keeps the last twenty
        for step in 1..=30u32 {
            server.input(f64::from(step) * 100.0, playing(1 + step, 2), None);
            server.tick();
        }
        server.observe_from(near);
        let sent = server.tick();
        let changes = &delta_of(&sent).expect("a delta").scene_animation_changes;
        assert_eq!(changes.len(), 1, "{changes:?}");
        // the oldest state kept came 1.1 s in, 1.9 s before the newest
        assert_eq!(changes[0].age_ms, 1_900, "{changes:?}");
    }

    /// the observer's distance picks the tier as the server's radii do, and nothing past the
    /// furthest
    #[test]
    fn the_observer_distance_picks_the_tier() {
        assert_eq!(Tier::at_distance(0.0), Some(Tier::Near));
        assert_eq!(Tier::at_distance(30.0), Some(Tier::Near));
        assert_eq!(Tier::at_distance(30.5), Some(Tier::Mid));
        assert_eq!(Tier::at_distance(60.0), Some(Tier::Mid));
        assert_eq!(Tier::at_distance(60.5), Some(Tier::Far));
        assert_eq!(Tier::at_distance(200.0), Some(Tier::Far));
        assert_eq!(Tier::at_distance(200.5), None);
    }
}
