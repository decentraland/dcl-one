//! The Pulse server as one observer sees one subject, after `services/catalyst/comms`'s peer
//! simulation: each input that changes the subject's state becomes its newest, stamped with the
//! time it arrived, and an input the newest state already matches is dropped, as the server's
//! `matches_player_state` drops it, so a player standing still goes silent; on each tick the
//! observer is sent what changed since the state last sent to it, as a delta against that state,
//! unreliable and sequenced. The first state goes out as the join, a resync is answered with the
//! full state and a teleport goes out as one, all reliable. Several inputs between two ticks leave
//! only the last. It serves the subject at the observer's [`Tier`]: by default the near tier, every
//! [`TICK_SECS`] with every field of a delta; at a further tier, every second or fourth tick with
//! fewer.
//!
//! The server lives in another workspace, so this model restates what it needs of it. A change to
//! the server in any of these places needs the same change here:
//! - `services/catalyst/comms/src/pulse/snapshot.rs`, `PeerSnapshot::matches_player_state` and
//!   `PeerSnapshot::publish_teleport`, with `PlayerState::point_at_raw` in
//!   `services/catalyst/comms/src/pulse/messages.rs`: the teleport test and the fields that
//!   `matches_player_state` below compares, the state [`Server::teleport`] leaves and the pointing
//!   target a state keeps ([`kept`]);
//! - `services/catalyst/comms/src/pulse/server/mod.rs`, `DEFAULT_SIMULATION_STEPS`, with the tier
//!   pacing of `process_visible_subjects` and the fields of `create_delta_message` in
//!   `services/catalyst/comms/src/pulse/simulation/mod.rs`: [`TICK_SECS`] is the first step and
//!   [`Tier`] the three, each with the fields its delta carries; a resync is answered at the next
//!   tick whatever the tier. The server picks the tier by the observer's distance
//!   (`services/catalyst/comms/src/pulse/interest.rs`); here the caller picks it, for the whole run;
//! - `services/catalyst/comms/src/pulse/simulation/mod.rs`, `handle_resync_or_delta`: a resync is
//!   answered with the full state, as the server answers it with `resync_with_delta` off, its
//!   default (`PULSE_RESYNC_WITH_DELTA` in `services/catalyst/comms/src/pulse/env.rs`);
//! - `services/catalyst/comms/src/pulse/simulation/mod.rs`, `send_delta` and `flush_delta_batch`:
//!   the server batches deltas, with a sample age per subject, only for an observer whose
//!   handshake asks for a batch feature. This client asks only for the scene-driven animation
//!   (`HandshakeRequest.protocol_features` in `comms::pulse::plugin`), so it is sent one
//!   `PlayerStateDeltaTier0` per subject a tick, stamped with the server time of the state, as
//!   here;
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
//!   `scene_animation_delta`, `scene_animation_full` and `ContentTold`: the clip a full state
//!   carries, the changes a delta lists, each with its age and pose, and the keys that go ahead of
//!   them. The observer here reads the animation, keeps every key, and a delta's changes are held
//!   to their count ([`MAX_ANIMATION_CHANGES`]) and not to their bytes.

use std::collections::{HashMap, HashSet};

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

/// How often the server sends an observer a subject, which it picks by their distance: the steps
/// of `DEFAULT_SIMULATION_STEPS`, 50, 100 and 200 ms, over its [`TICK_SECS`] tick. The self
/// replica serves at the tier `/self_replica start --tier` names, the near one by default, and
/// the replication rig's cells at their scenario's.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, clap::ValueEnum)]
pub enum Tier {
    /// Every tick, with every field.
    #[default]
    Near,
    /// Every second tick, without the slide blend or the head's turn.
    Mid,
    /// Every fourth tick, also without the velocity or the movement blend.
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

    /// How many ticks apart the observer is sent the subject.
    fn every(self) -> u32 {
        match self {
            Tier::Near => 1,
            Tier::Mid => 2,
            Tier::Far => 4,
        }
    }
}

/// A subject slower than this, m/s, stands.
#[cfg(test)]
const STANDING_SPEED: f32 = 0.05;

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

struct Snapshot {
    seq: u32,
    tick: u32,
    /// Without its animation, which `animation` holds.
    state: pulse::PlayerState,
    animation: Animation,
    /// The tick and state at which the subject made the animation change this state brings, when
    /// they are not this state's own: the change waited for the registration of a file it names.
    made: Option<(u32, pulse::PlayerState)>,
    /// The state is a teleport's, which the next input always replaces.
    teleport: bool,
}

/// The animation of an input that named a file, its clip or a sound, by an index the subject had
/// not registered yet: what the input asked to play, and the tick and state it arrived with.
struct Awaited {
    /// The highest of those indices, whose registration is the last the input waits for.
    index: u32,
    animation: pulse::SceneAnimation,
    tick: u32,
    state: pulse::PlayerState,
}

pub struct Server {
    wallet: Address,
    tier: Tier,
    /// The server's count of its ticks: the observer is sent the subject on each tick it counts
    /// at a multiple of the tier's step.
    ticks: u32,
    latest: Option<Snapshot>,
    /// The sequence, state and animation last sent to the observer.
    sent: Option<(u32, pulse::PlayerState, Animation)>,
    resync_requested: bool,
    /// A teleport arrived that the observer has not been sent yet.
    teleported: bool,
    /// The scene files the subject registered, by its index: each as the id it has here.
    registered: HashMap<u32, u32>,
    /// The scene files with an id, as scene and content hash: a file's id is its place, from 1.
    files: Vec<(String, String)>,
    /// The ids the observer has been sent the key of.
    told: HashSet<u32>,
    /// The states since the one last sent whose animation differs from the state before, oldest
    /// first: what the next delta lists.
    moments: Vec<Snapshot>,
    /// The clip the subject's inputs name by an index it has not registered yet.
    awaited: Option<Awaited>,
}

impl Server {
    pub fn new(wallet: Address) -> Self {
        Self {
            wallet,
            tier: Tier::Near,
            ticks: 0,
            latest: None,
            sent: None,
            resync_requested: false,
            teleported: false,
            registered: HashMap::new(),
            files: Vec::new(),
            told: HashSet::new(),
            moments: Vec::new(),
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

    /// A scene file the subject registered, which arrived at `at_ms`, for its inputs to name by
    /// `index`. An animation that waited for it plays from now, as a change the subject made when
    /// its input first asked for it; a teleport is left to its first input. Returns the server
    /// time of the state that makes the newest, seconds, if it makes one.
    pub fn register(
        &mut self,
        at_ms: f64,
        registration: pulse::SceneContentRegistration,
    ) -> Option<f64> {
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

    /// An input from the subject that arrived at `at_ms`. Returns the server time of the state it
    /// makes the newest, seconds, or `None` when the newest state already matches it.
    pub fn input(&mut self, at_ms: f64, state: pulse::PlayerState) -> Option<f64> {
        self.note_input(at_ms, &state);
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

    /// Take in the animation of an input that arrived at `at_ms`. One that names a file by an
    /// index a registration may still bring waits for the highest such index. The wait lasts
    /// while the inputs name the same clip. Any other input ends it.
    fn note_input(&mut self, at_ms: f64, state: &pulse::PlayerState) {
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
            tick: tick_at(at_ms),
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
        // a teleport ends a wait: the input after it names the clip from the new place
        self.awaited = None;
        // a teleport keeps the clip the subject plays
        let animation = self.latest.as_ref().map(|latest| latest.animation.clone());
        self.publish(at_ms, state, animation.unwrap_or_default(), None, true)
    }

    fn publish(
        &mut self,
        at_ms: f64,
        state: pulse::PlayerState,
        animation: Animation,
        made: Option<(u32, pulse::PlayerState)>,
        teleport: bool,
    ) -> f64 {
        let seq = self.latest.as_ref().map_or(1, |latest| latest.seq + 1);
        let tick = tick_at(at_ms);
        let held = self.latest.as_ref().map(|latest| &latest.animation);
        if held.is_some_and(|held| *held != animation) {
            self.moments.push(Snapshot {
                seq,
                tick,
                state: state.clone(),
                animation: animation.clone(),
                made: made.clone(),
                teleport,
            });
        }
        self.latest = Some(Snapshot {
            seq,
            tick,
            state,
            animation,
            made,
            teleport,
        });
        f64::from(tick) / 1000.0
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
            && !self.teleported
            && !self.resync_requested
            && speed(from) > STANDING_SPEED
            && speed(&latest.state) <= STANDING_SPEED
    }

    /// A resync request from the observer.
    pub fn resync(&mut self, _request: pulse::ResyncRequest) {
        self.resync_requested = true;
    }

    /// What one tick sends the observer, in order: the keys of the scene files its state names
    /// that the observer has not been sent, reliable, then the state.
    pub fn tick(&mut self) -> Vec<Outgoing> {
        use pulse::server_message::Message;

        let tick = self.ticks;
        self.ticks = self.ticks.wrapping_add(1);
        // a resync is answered whatever the tier, once the observer has the subject
        let resync = self.sent.is_some() && self.resync_requested;
        if !resync && !tick.is_multiple_of(self.tier.every()) {
            return Vec::new();
        }
        let Some(latest) = self.latest.as_ref() else {
            return Vec::new();
        };
        // a full state carries the clip without a seek or sounds: one a delta has not brought
        // is late
        let state = || pulse::PlayerState {
            scene_animation: full_animation(&latest.animation),
            ..latest.state.clone()
        };
        let full = || pulse::PlayerStateFull {
            subject_id: SUBJECT,
            sequence: latest.seq,
            server_tick: latest.tick,
            state: Some(state()),
        };
        let clip = latest.animation.clip.iter().filter_map(|clip| clip.clip);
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
            Some(_) if self.teleported => (
                Message::Teleported(pulse::TeleportPerformed {
                    subject_id: SUBJECT,
                    sequence: latest.seq,
                    server_tick: latest.tick,
                    state: Some(state()),
                    realm: REALM.to_owned(),
                }),
                true,
                clip.collect(),
            ),
            Some(_) if self.resync_requested => {
                (Message::PlayerStateFull(full()), true, clip.collect())
            }
            Some((seq, ..)) if *seq == latest.seq => return Vec::new(),
            Some((seq, from, from_animation)) => {
                let listed =
                    &self.moments[self.moments.len().saturating_sub(MAX_ANIMATION_CHANGES)..];
                let named = listed
                    .iter()
                    .flat_map(|moment| {
                        let clip = moment.animation.clip.iter().filter_map(|clip| clip.clip);
                        clip.chain(moment.animation.sounds.iter().copied())
                    })
                    .collect();
                let mut delta = delta(*seq, from, latest, self.tier);
                delta.scene_animation_changes = animation_changes(from_animation, listed, latest);
                (Message::PlayerStateDelta(delta), false, named)
            }
        };
        let mut out = Vec::new();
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
        self.resync_requested = false;
        self.teleported = false;
        self.sent = Some((latest.seq, latest.state.clone(), latest.animation.clone()));
        self.moments.clear();
        out
    }
}

/// The server tick of an arrival at `at_ms`.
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
/// one before it (from `from`, for the first), how long before `to` the server took it in and the
/// subject's pose then. A moment that is `to` itself carries no pose: the delta states it. A change
/// that waited for a registration carries the time and pose its input asked for it at.
fn animation_changes(
    from: &Animation,
    moments: &[Snapshot],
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
        let mut change = pulse::SceneAnimationChange {
            age_ms: to.tick.wrapping_sub(made.map_or(to.tick, |(tick, _)| tick)),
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
        Tier::Mid => pulse::PlayerStateDeltaTier0 {
            slide_blend: None,
            head_yaw: None,
            head_pitch: None,
            ..delta
        },
        Tier::Far => pulse::PlayerStateDeltaTier0 {
            slide_blend: None,
            head_yaw: None,
            head_pitch: None,
            velocity_x: None,
            velocity_y: None,
            velocity_z: None,
            movement_blend: None,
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
        server.input(0.0, target(grounded));
        assert_eq!(sent_target(&server.tick()), (None, None, None, grounded));

        server.input(50.0, target(pointing));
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
        assert!(server.input(0.0, pointing(Some(2))).is_some());
        assert_eq!(server.input(10.0, pointing(None)), None);
    }

    /// the first input after a teleport gets through even when it states what the teleport left, as
    /// `PeerSnapshot::matches_player_state` lets it
    #[test]
    fn the_first_input_after_a_teleport_always_gets_through() {
        let mut server = Server::new(WALLET);
        server.input(0.0, moving(10));
        server.teleport(
            10.0,
            pulse::TeleportRequest {
                position_x: 50,
                ..Default::default()
            },
        );
        let left = server.latest.as_ref().expect("a state").state.clone();
        assert!(server.input(20.0, left.clone()).is_some());
        assert_eq!(server.input(30.0, left), None);
    }

    /// each tier sends the subject on its own share of the ticks, and answers a resync at the next
    /// tick whatever its share
    #[test]
    fn a_further_tier_sends_the_subject_every_second_or_fourth_tick() {
        for (tier, every) in [(Tier::Near, 1), (Tier::Mid, 2), (Tier::Far, 4)] {
            let mut server = Server::new(WALLET).at_tier(tier, 0);
            let mut sent = Vec::new();
            for tick in 0..16u32 {
                server.input(f64::from(tick) * 50.0, moving(tick + 1));
                sent.push(!server.tick().is_empty());
            }
            let expected: Vec<bool> = (0..16).map(|tick| tick % every == 0).collect();
            assert_eq!(sent, expected, "{tier:?}");

            // tick 16, on every tier's share, sends the change; the resync is answered at tick
            // 17, off the mid and far tiers' share
            server.input(800.0, moving(100));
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

    /// the mid tier's deltas leave out the slide blend and the head's turn; the far tier's also
    /// the velocity and the movement blend
    #[test]
    fn a_further_tier_leaves_fields_out_of_its_deltas() {
        let delta_at = |tier| {
            let mut server = Server::new(WALLET).at_tier(tier, 0);
            server.input(0.0, moving(1));
            server.tick();
            for _ in 1..4 {
                server.tick();
            }
            server.input(200.0, moving(2));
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
        assert!(far.velocity_x.is_none() && far.movement_blend.is_none());
        assert_eq!(far.position_x, Some(2));
    }
}
