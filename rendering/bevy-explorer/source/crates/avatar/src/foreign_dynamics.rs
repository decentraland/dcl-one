use bevy::prelude::*;

use common::{
    sets::SceneSets,
    structs::{avatar_tilt_quat, AvatarDynamicState, ForeignAvatar, MoveKind, SceneDrivenAnim},
    util::QuatNormalizeExt,
};

use crate::animate::{ActiveEmote, ActiveEmoteSource};
use comms::global_crdt::{
    process_transport_updates, ForeignPlayer, ForeignSceneAnim, PlayerPositionEvent,
    PlayerSceneAnimEvent, PulseCarriesSceneAnimation,
};
use dcl_component::{transform_and_parent::DclTransformAndParent, SceneEntityId};
use scene_runner::{update_world::mesh_collider::SceneColliderData, ContainingScene};

/// A backward jump beyond this reads as a server restart (the Pulse `server_tick` resets to ~0), so
/// we re-sync to it instead of freezing; smaller backward steps are reordered/duplicate datagrams.
const TIMESTAMP_RESET_SECS: f64 = 60.0;

/// Time constant for dead-reckoning a foreign avatar past its last observation. The extrapolated
/// offset saturates at `velocity * COAST_SECS` instead of growing with the silence, and the
/// reported velocity decays to match, so a peer whose updates stop coasts a plausible distance and
/// settles rather than departing in a straight line forever.
///
/// Sized so ordinary operation is untouched: between 10Hz packets the staleness is a frame or two,
/// where this is within ~1% of plain `velocity * elapsed`. Damping only becomes visible once an
/// update is genuinely late — which is exactly when extrapolating a stale velocity is unsound.
const COAST_SECS: f32 = 1.0;

use bevy_console::ConsoleCommand;
use common::util::AsH160;
use comms::profile::UserProfile;
use console::{AddDebugSection, DebugInput, DebugInputKind, DebugSection, DoAddConsoleCommand};
use serde_json::json;

pub struct PlayerMovementPlugin;

impl Plugin for PlayerMovementPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<MovementProfile>()
            .add_console_command::<MovementProfileCommand, _>(movement_profile)
            .add_console_command::<ForeignMovementCommand, _>(foreign_movement)
            .add_debug_section(DebugSection {
                title: "Multiplayer movement",
                query: "/foreign_movement",
                fields: &[
                    ("Remote players", "count"),
                    ("Profile", "name"),
                    ("Wallet", "wallet"),
                    ("Entity", "entity"),
                    ("Profile version", "version"),
                    ("Last target was a teleport", "teleport"),
                    ("Packet timestamp (s)", "timestamp"),
                    ("Time since receipt (s)", "age"),
                    ("Playout delay behind the server (s)", "delay"),
                    ("Updates waiting to play", "queued"),
                    ("Rendered position (X / Y / Z)", "position"),
                    ("Target position (X / Y / Z)", "target"),
                    ("Target yaw (degrees)", "yaw"),
                    ("Packet velocity (X / Y / Z)", "velocity"),
                    ("Movement kind", "movement"),
                    (
                        "Remote players animated by a scene clip",
                        "animation.room_clip",
                    ),
                    (
                        "Remote players animated by the velocity fallback",
                        "animation.fallback",
                    ),
                    (
                        "Remote players with a triggered emote or none yet",
                        "animation.other",
                    ),
                    ("Jump take-off in flight", "jump"),
                ],
                actions: &[("Inspect first remote player", "/movement_profile")],
                inputs: &[DebugInput {
                    label: "Inspect name or wallet",
                    field: "selector",
                    command: "/movement_profile {value}",
                    kind: DebugInputKind::Text,
                }],
            });
        app.add_systems(
            Update,
            (
                update_foreign_user_target_position,
                update_foreign_scene_anim,
                update_foreign_user_actual_position,
            )
                .chain()
                // Apply the rejoin pose before PostLoop visibility can reveal the avatar.
                .after(process_transport_updates)
                // the jump take-off clip restarts on the frame `jump_time` is set, so the
                // animation must see that frame
                .before(SceneSets::PostLoop),
        );
    }
}

#[derive(Resource, Default)]
struct MovementProfile(Option<String>);

/// Select a remote player by name or wallet. Omit the selector to inspect the first peer.
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/movement_profile")]
struct MovementProfileCommand {
    selector: Vec<String>,
}

fn movement_profile(
    mut input: ConsoleCommand<MovementProfileCommand>,
    mut profile: ResMut<MovementProfile>,
) {
    if let Some(Ok(command)) = input.take() {
        profile.0 = (!command.selector.is_empty()).then(|| command.selector.join(" "));
        input.reply_ok("Movement profile selected");
    }
}

/// How many remote players each animation source currently drives.
#[derive(Debug, Default, PartialEq, Eq)]
struct AnimationSourceCounts {
    room_clip: usize,
    fallback: usize,
    other: usize,
}

impl AnimationSourceCounts {
    /// `None` is a player that has no animation state yet; it counts as neither source.
    fn count(sources: impl IntoIterator<Item = Option<ActiveEmoteSource>>) -> Self {
        let mut counts = Self::default();
        for source in sources {
            match source {
                Some(ActiveEmoteSource::SceneMovementAnim) => counts.room_clip += 1,
                Some(ActiveEmoteSource::VelocitySelected) => counts.fallback += 1,
                Some(ActiveEmoteSource::TriggeredEmote) | None => counts.other += 1,
            }
        }
        counts
    }
}

/// Read the accepted network target and current rendered transform of a remote player.
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/foreign_movement")]
struct ForeignMovementCommand;

fn foreign_movement(
    mut input: ConsoleCommand<ForeignMovementCommand>,
    filter: Res<MovementProfile>,
    time: Res<Time>,
    peers: Query<(
        Entity,
        &ForeignPlayer,
        Option<&UserProfile>,
        Option<&Transform>,
        Option<&PlayerTargetPosition>,
        Option<&AvatarDynamicState>,
    )>,
    emotes: Query<Option<&ActiveEmote>, With<ForeignPlayer>>,
) {
    let Some(Ok(_)) = input.take() else { return };
    let selector = filter.0.as_deref();
    let address = selector.and_then(|id| id.as_h160());
    let count = peers.iter().count();
    let animation = AnimationSourceCounts::count(emotes.iter().map(|e| e.map(|e| e.source())));
    let mut report = json!({
        "count": count,
        "selector": selector,
        "animation": {
            "room_clip": animation.room_clip,
            "fallback": animation.fallback,
            "other": animation.other,
        },
    });
    if let Some((entity, player, profile, pose, target, dynamics)) = peers
        .iter()
        .filter(|(_, player, profile, ..)| {
            selector.is_none_or(|id| {
                Some(player.address) == address
                    || profile.is_some_and(|p| p.content.name.eq_ignore_ascii_case(id))
            })
        })
        .min_by_key(|(entity, player, ..)| (player.address, *entity))
    {
        report["entity"] = json!(format!("{entity:?}"));
        report["wallet"] = json!(format!("{:#x}", player.address));
        report["name"] = json!(profile.map(|p| p.content.name.as_str()));
        report["version"] = json!(player.profile_version);
        report["position"] = json!(pose.map(|t| t.translation.to_array()));
        report["jump"] = json!(dynamics.map(|d| d.jump_time > 0.0));
        report["movement"] = json!(dynamics.map(|d| match d.move_kind {
            MoveKind::Idle => "idle",
            MoveKind::Walk => "walk",
            MoveKind::Jog => "jog",
            MoveKind::Run => "run",
            MoveKind::Jump => "jump",
            MoveKind::DoubleJump => "double jump",
            MoveKind::Falling => "falling",
            MoveKind::LongFalling => "long falling",
            MoveKind::Glide => "glide",
            MoveKind::Emote => "emote",
        }));
        report["unavailable"] = json!({
            "": "No movement packet received for this player",
            "name": "Waiting for the player profile",
            "position": "The player has no rendered transform",
            "movement": "The player has no animation state",
            "jump": "The player has no animation state",
        });
        if let Some(target) = target {
            report["teleport"] = json!(target.teleport);
            let current = &target.current;
            report["timestamp"] = json!(current.stamp);
            report["age"] = json!((time.elapsed_secs_f64() - target.received_at).max(0.0));
            report["delay"] = json!(target.clock.delay());
            report["queued"] = json!(target.queue.len());
            report["target"] = json!(current.translation.to_array());
            report["velocity"] = json!(current.velocity.to_array());
            report["yaw"] = json!(current.rotation.to_euler(EulerRot::YXZ).0.to_degrees());
        }
    } else {
        report["unavailable"] = json!({"": if count == 0 {
            "No remote players are present"
        } else {
            "No remote player matches this name or wallet"
        }});
    }
    input.reply_ok(report.to_string());
}

/// The playout delay a newly seen player starts with, before its updates have been measured.
const INITIAL_DELAY_SECS: f64 = 0.1;
/// Playout runs this far behind the latest update measured, so one a little later still arrives
/// in time.
const DELAY_MARGIN_SECS: f64 = 0.02;
/// How fast the latest lateness measured is forgotten, per second of the player's updates. Only
/// the time the updates span counts (at most `LATENESS_DECAY_MAX_GAP_SECS` each), so a player that
/// stood still, and sent nothing, keeps its delay.
const LATENESS_DECAY: f64 = 0.02;
const LATENESS_DECAY_MAX_GAP_SECS: f64 = 0.25;
/// The server clock is placed by the least delayed update of the last one to two windows.
const CLOCK_WINDOW_SECS: f64 = 5.0;
/// The most a player's playout slows down or speeds up while its delay changes, as a fraction of
/// real time: the delay grows by at most 0.1 s and shrinks by at most 0.05 s each second.
const PLAYOUT_SLOWDOWN: f64 = 0.1;
const PLAYOUT_SPEEDUP: f64 = 0.05;
/// An update later than this is not measured: it is simply late, and the playout is not held
/// back for it. A state the server sends whole carries the time the player last changed, which
/// can be long ago.
const MAX_LATENESS_SECS: f64 = 0.5;
/// A playout later than it should be by more than this moves there at once. The first update of
/// a player that stood still places the server's clock by an old stamp, seconds off. A playout
/// that should be later only ever slows down: a jump would walk the avatar back.
const PLAYOUT_SNAP_SECS: f64 = 0.3;
/// An update that arrives after its playout time is still approached over this long, not jumped to.
const MIN_CHASE_SECS: f64 = 0.1;
/// After dead-reckoning a moving player for longer than that with no update to head to (updates
/// were lost), the avatar takes as long as it dead-reckoned to rejoin its player's path, up to
/// this.
const MAX_SETTLE_SECS: f64 = 0.5;

/// When a remote player's updates play, on the local clock.
///
/// Every update carries the time the server took it in. The server sends on its sweeps (every
/// 50, 100 or 200 ms by distance) and the network delays each packet differently, so the receipt
/// time of an update says little about when the player made it; its server time does. The clock
/// places the server's time on the local clock by the least delayed update of the last seconds,
/// and plays each update a delay after its server time: the largest lateness of the recent
/// updates, plus a margin. Positions and scene-driven clips play by the same clock, so a clip
/// starts where the player started it.
#[derive(Debug, Clone)]
struct PlayoutClock {
    /// The smallest local receipt time less server time in this window and in the previous one.
    offset: f64,
    previous_offset: f64,
    window_started: f64,
    /// The largest lateness of the recent updates against that offset, seconds.
    lateness: f64,
    newest_stamp: f64,
    /// Local time less server time for playout: the offset plus the delay, moved gradually.
    playout_offset: f64,
}

impl PlayoutClock {
    fn new(time: f64, stamp: f64) -> Self {
        let offset = time - stamp;
        Self {
            offset,
            previous_offset: offset,
            window_started: time,
            lateness: INITIAL_DELAY_SECS - DELAY_MARGIN_SECS,
            newest_stamp: stamp,
            playout_offset: offset + INITIAL_DELAY_SECS,
        }
    }

    /// Take in an update received at local `time` that the server stamped `stamp`.
    fn observe(&mut self, time: f64, stamp: f64) {
        let offset = time - stamp;
        if time - self.window_started > CLOCK_WINDOW_SECS {
            self.previous_offset = self.offset;
            self.offset = offset;
            self.window_started = time;
        } else {
            self.offset = self.offset.min(offset);
        }
        let spanned = (stamp - self.newest_stamp).clamp(0.0, LATENESS_DECAY_MAX_GAP_SECS);
        self.lateness -= LATENESS_DECAY * spanned;
        let lateness = offset - self.base_offset();
        if lateness <= MAX_LATENESS_SECS {
            self.lateness = self.lateness.max(lateness);
        }
        self.newest_stamp = self.newest_stamp.max(stamp);
    }

    fn base_offset(&self) -> f64 {
        self.offset.min(self.previous_offset)
    }

    /// How far behind the server's time the player plays, seconds.
    fn delay(&self) -> f64 {
        self.playout_offset - self.base_offset()
    }

    /// Move the playout toward the delay the recent updates need, over `delta` seconds.
    fn advance(&mut self, delta: f64) {
        let wanted = self.base_offset() + self.lateness + DELAY_MARGIN_SECS;
        let change = wanted - self.playout_offset;
        self.playout_offset += if change < -PLAYOUT_SNAP_SECS {
            change
        } else {
            change.clamp(-PLAYOUT_SPEEDUP * delta, PLAYOUT_SLOWDOWN * delta)
        };
    }

    /// The local time the update stamped `stamp` plays at.
    fn local(&self, stamp: f64) -> f64 {
        stamp + self.playout_offset
    }

    /// The server's time at local time `now`, by the least delayed update.
    fn server_time(&self, now: f64) -> f64 {
        now - self.base_offset()
    }

    /// The server time playing at local time `now`.
    fn playing(&self, now: f64) -> f64 {
        now - self.playout_offset
    }
}

/// One update of a remote player's pose.
#[derive(Debug, Clone)]
struct PoseSample {
    /// The server's clock when it took the update in, seconds (see `PlayerPositionEvent`).
    stamp: f64,
    /// Already box-resolved against the quantization grid when the packet landed (see
    /// `update_foreign_user_target_position`); the interpolator treats it as an exact, stable
    /// goalpost.
    translation: Vec3,
    rotation: Quat,
    velocity: Vec3,
    grounded: Option<bool>,
    // Jump / DoubleJump / Glide inferred from the rfc4::Movement packet. Applied to the
    // avatar's move_kind so the velocity picker can drive jump_time (Jump) or select the
    // matching emote (DoubleJump / Glide); None resets a previously-applied remote state
    // back to Idle so the picker reclaims.
    remote_move_kind: Option<MoveKind>,
}

#[derive(Component)]
struct PlayerTargetPosition {
    clock: PlayoutClock,
    /// The update the avatar is heading to or, past its playout time, dead-reckoning from.
    current: PoseSample,
    /// Local time `current` became the target.
    activated_at: f64,
    /// Local time the avatar is back on its player's path after a long dead-reckoning: until
    /// then every update is approached where its player has dead-reckoned to by this time.
    settle_until: f64,
    /// Later updates, oldest first: each becomes the target when the one before it has played.
    queue: std::collections::VecDeque<PoseSample>,
    /// Local time of the last update received.
    received_at: f64,
    /// First placement or a discontinuous target, as reported by the movement debug panel.
    teleport: bool,
    /// A discontinuity still needs to reach the rendered pose, even if a newer delta arrived
    /// in the same frame.
    snap_pending: bool,
}

impl PlayerTargetPosition {
    /// A player placed at `sample`, received at local `time`: the avatar snaps to it.
    fn placed(time: f64, sample: PoseSample) -> Self {
        Self {
            clock: PlayoutClock::new(time, sample.stamp),
            current: sample,
            activated_at: time,
            settle_until: f64::NEG_INFINITY,
            queue: Default::default(),
            received_at: time,
            teleport: true,
            snap_pending: true,
        }
    }

    fn newest(&self) -> &PoseSample {
        self.queue.back().unwrap_or(&self.current)
    }
}

/// Scene-driven animation updates for a foreign player, each waiting for the player's playout to
/// reach the server time the player made it at (see [`PlayoutClock`]), which is when the
/// interpolated avatar reaches the position it came with.
#[derive(Component, Default)]
struct PendingSceneAnim {
    /// Updates in arrival order, each with the server time it plays at.
    queue: std::collections::VecDeque<(f64, ForeignSceneAnim)>,
    /// Render-only lean of the last update fired, composed onto the interpolated yaw each frame.
    /// `IDENTITY` = upright.
    tilt: Quat,
}

impl PendingSceneAnim {
    /// The updates due by server time `playing`, as one: the last one's clip, with the sounds of
    /// every one and, if it plays the same clip, an earlier seek it does not replace.
    fn take_due(&mut self, playing: f64) -> Option<ForeignSceneAnim> {
        let mut due: Option<ForeignSceneAnim> = None;
        while self.queue.front().is_some_and(|(at, _)| *at <= playing) {
            let (_, mut next) = self.queue.pop_front()?;
            if let (Some(Some(earlier)), Some(later)) =
                (due.as_ref().map(|d| d.anim.as_ref()), next.anim.as_mut())
            {
                if earlier.urn == later.urn {
                    later.seek = later.seek.or(earlier.seek);
                }
                let mut sounds = earlier.sounds.clone();
                sounds.append(&mut later.sounds);
                later.sounds = sounds;
            }
            due = Some(next);
        }
        due
    }

    /// Queue an update the player made at server time `stamp`. Updates play in arrival order.
    fn push(&mut self, stamp: f64, anim: ForeignSceneAnim) {
        let stamp = self
            .queue
            .back()
            .map_or(stamp, |(last, _)| stamp.max(*last));
        self.queue.push_back((stamp, anim));
    }

    /// A discontinuity: every update queued before it plays now.
    fn play_queued_now(&mut self) {
        for (stamp, _) in &mut self.queue {
            *stamp = f64::NEG_INFINITY;
        }
    }
}

impl PlayerTargetPosition {
    /// Take in one update of the player: its pose, if it is news, and the clip it brought.
    fn receive(
        &mut self,
        pending: Option<&mut PendingSceneAnim>,
        ev: &PlayerPositionEvent,
        clip: Option<&ForeignSceneAnim>,
        observed: &Transform,
    ) {
        let sample = |translation: Vec3| PoseSample {
            stamp: ev.timestamp,
            translation,
            rotation: observed.rotation.normalize_or_identity(),
            velocity: ev.velocity,
            grounded: ev.grounded,
            remote_move_kind: ev.remote_move_kind,
        };
        // The Pulse server tick is monotonic seconds: accept any strictly-newer stamp — a
        // large forward jump is a legitimate resume (an idle peer whose unchanged state the
        // server stopped republishing, now moving again), not a garbage future stamp. Treat
        // a large backward jump as a server restart (re-sync rather than freeze), and reject
        // small backward steps as reordered/duplicate datagrams.
        // A teleport is an authoritative discontinuity — always valid, bypassing the
        // monotonic-timestamp gate. That gate exists to drop reordered / duplicate deltas;
        // a teleport's server tick may not advance past the delta that landed just before it
        // (e.g. after an out-of-world gap), and dropping it would leave the avatar
        // interpolating across the jump instead of snapping.
        let forward = ev.timestamp - self.newest().stamp;
        let is_restart = forward < -TIMESTAMP_RESET_SECS;
        let is_valid = ev.teleport || forward > 0.0 || is_restart;
        let discontinuity = is_valid && (ev.teleport || is_restart);
        if is_valid {
            self.received_at = ev.time;
            self.teleport = ev.teleport;
            // A teleport that does not move the server's time on comes from a server that
            // counts from elsewhere: its stamps mean nothing against the clock held.
            if is_restart || (ev.teleport && forward <= 0.0) {
                self.clock = PlayoutClock::new(ev.time, ev.timestamp);
            } else if forward > 0.0 {
                self.clock.observe(ev.time, ev.timestamp);
            }
            if discontinuity {
                // Nothing from before the discontinuity is approached any more.
                self.queue.clear();
                self.current = sample(observed.translation);
                self.activated_at = ev.time;
                self.snap_pending |= ev.teleport;
            } else {
                // Resolve the quantized observation once, here — not per frame in the
                // interpolator (running the ±box through `v_req = dp/dt` there amplified it into
                // velocity jerks). Dead-reckon the previous goalpost forward over the interval
                // between the two updates at the velocity that was in effect across it (the
                // previous packet's), then constrain that prediction to the ±precision box the
                // new observation vouches for: while the avatar tracks its velocity the
                // prediction stays inside the box and rides it smoothly (no re-anchoring onto the
                // quantization grid — that re-anchoring was the jitter); only genuine drift
                // reaches a box face, and is corrected by at most a half-step. Zero precision (a
                // precise transport, or full-state) collapses the box to a point, so
                // `resolved == observed` and the prior snap-to-observation behaviour stands.
                let previous = self.newest();
                let predicted = previous.translation + previous.velocity * forward as f32;
                let resolved = predicted.clamp(
                    observed.translation - ev.precision,
                    observed.translation + ev.precision,
                );
                self.queue.push_back(sample(resolved));
            }
        }
        // The clip plays when the player's playout reaches this update: at once for a
        // discontinuity, which snaps, with every clip still waiting from before it. A stale
        // update, which moves no goalpost, keeps its own time.
        if let Some(pending) = pending {
            if discontinuity {
                pending.play_queued_now();
            }
            if let Some(anim) = clip.cloned() {
                let stamp = if discontinuity {
                    f64::NEG_INFINITY
                } else {
                    ev.timestamp
                };
                pending.push(stamp, anim);
            }
        }
    }
}

fn update_foreign_user_target_position(
    mut commands: Commands,
    over_pulse: Res<PulseCarriesSceneAnimation>,
    mut move_events: EventReader<PlayerPositionEvent>,
    mut players: Query<
        (
            Option<&mut PlayerTargetPosition>,
            Option<&mut PendingSceneAnim>,
        ),
        With<ForeignAvatar>,
    >,
) {
    // A Pulse server that does not carry the animation states no clip, which reads as "none
    // plays": the clips then come in the standalone packet (`update_foreign_scene_anim`), and a
    // Pulse update must not end them.
    let clip_of = |ev: &PlayerPositionEvent| ev.scene_anim.clone().filter(|_| over_pulse.0);
    // The players first placed in this run. Their components are inserted when it ends, so a
    // later update of the same run is taken in here: it would not find them on the entity.
    let mut placed: Vec<(Entity, PlayerTargetPosition, PendingSceneAnim)> = Vec::new();
    for ev in move_events.read() {
        let dcl_transform = DclTransformAndParent {
            translation: ev.translation,
            rotation: ev.rotation,
            scale: Vec3::ONE,
            parent: SceneEntityId::WORLD_ORIGIN,
        };
        let bevy_trans = dcl_transform.to_bevy_transform();

        if let Some((_, pos, pending)) = placed.iter_mut().find(|(player, ..)| *player == ev.player)
        {
            pos.receive(Some(pending), ev, clip_of(ev).as_ref(), &bevy_trans);
            continue;
        }
        let Ok((maybe_pos, mut maybe_pending)) = players.get_mut(ev.player) else {
            continue;
        };
        if let Some(mut pos) = maybe_pos {
            pos.receive(
                maybe_pending.as_deref_mut(),
                ev,
                clip_of(ev).as_ref(),
                &bevy_trans,
            );
        } else {
            let mut pending = PendingSceneAnim::default();
            // First placement snaps, so its clip lands at once.
            if let Some(anim) = clip_of(ev) {
                pending.push(f64::NEG_INFINITY, anim);
            }
            let sample = PoseSample {
                stamp: ev.timestamp,
                translation: bevy_trans.translation,
                rotation: bevy_trans.rotation.normalize_or_identity(),
                velocity: ev.velocity,
                grounded: ev.grounded,
                remote_move_kind: ev.remote_move_kind,
            };
            // First placement: snap from the spawn position rather than travel from it.
            placed.push((
                ev.player,
                PlayerTargetPosition::placed(ev.time, sample),
                pending,
            ));
        }
    }
    for (player, pos, pending) in placed {
        commands
            .entity(player)
            .try_insert((pos, AvatarDynamicState::default(), pending));
    }
}

/// Queue the clips that arrive in the standalone `SceneDrivenAnimation` packet, the path used
/// while the Pulse server does not carry the animation. The packet has no server time, so a clip
/// is taken as made when it arrived, and plays the player's delay after that: with the positions
/// of the same moment. A clip for a player not placed yet is dropped; the sender names its clip
/// again within a second. While Pulse carries the animation the packets are not played.
fn update_foreign_scene_anim(
    over_pulse: Res<PulseCarriesSceneAnimation>,
    mut anim_events: EventReader<PlayerSceneAnimEvent>,
    mut players: Query<(&PlayerTargetPosition, &mut PendingSceneAnim)>,
) {
    for ev in anim_events.read() {
        if over_pulse.0 {
            continue;
        }
        if let Ok((target, mut pending)) = players.get_mut(ev.player) {
            pending.push(target.clock.server_time(ev.time), ev.scene_anim.clone());
        }
    }
}

/// Apply the remote-derived move kind to a foreign avatar's dynamic state. This runs every frame
/// on the last packet's target, so it must be idempotent.
///
/// `jump_time` marks the take-off of the jump in flight (`<= 0.0` for none): set once on the
/// rising edge of a Jump and kept while the avatar stays airborne, so the animation starts the
/// take-off clip once and the falling loop follows. A grounded packet that does not announce a
/// jump ends the flight and clears it. DoubleJump / Glide select the matching emote; a Jump, or
/// no state, clears a previously-applied DoubleJump / Glide so the picker reclaims.
///
/// An air jump or a glide also sets `jump_time` when no jump is in flight (the avatar walked off
/// a ledge), because senders count the fall after it, or a glider closed in the air, as a Jump:
/// that Jump continues the fall instead of starting a take-off.
fn apply_remote_move_kind(
    dynamic_state: &mut AvatarDynamicState,
    kind: Option<MoveKind>,
    grounded: Option<bool>,
    now: f64,
) {
    match kind {
        Some(MoveKind::Jump) => {
            if dynamic_state.jump_time <= 0.0 {
                dynamic_state.jump_time = now;
            }
        }
        Some(k) => {
            // `k` is DoubleJump or Glide: `remote_move_kind` yields no other kind.
            if dynamic_state.jump_time <= 0.0 {
                dynamic_state.jump_time = now;
            }
            dynamic_state.move_kind = k;
        }
        None => {}
    }
    if matches!(kind, None | Some(MoveKind::Jump))
        && matches!(
            dynamic_state.move_kind,
            MoveKind::DoubleJump | MoveKind::Glide
        )
    {
        dynamic_state.move_kind = MoveKind::Idle;
    }
    if kind != Some(MoveKind::Jump) && grounded == Some(true) {
        dynamic_state.jump_time = -1.0;
    }
}

fn update_foreign_user_actual_position(
    mut commands: Commands,
    mut avatars: Query<(
        Entity,
        &mut PlayerTargetPosition,
        &mut Transform,
        &mut AvatarDynamicState,
        Option<&mut PendingSceneAnim>,
    )>,
    mut scene_datas: Query<(&mut SceneColliderData, &GlobalTransform)>,
    containing_scene: ContainingScene,
    time: Res<Time>,
) {
    for (foreign_ent, mut target, mut actual, mut dynamic_state, mut maybe_pending) in
        avatars.iter_mut()
    {
        debug!(
            "positioning foreign {foreign_ent:?}, target {}, current {}",
            target.current.translation, actual.translation
        );

        let now = time.elapsed_secs_f64();
        target.clock.advance(time.delta_secs_f64());
        // The next update becomes the target once the one before it has played.
        let dead_reckoned = now - target.clock.local(target.current.stamp);
        // A player that stood still was not dead-reckoned anywhere.
        let was_moving = target.current.velocity != Vec3::ZERO;
        while target.clock.local(target.current.stamp) <= now {
            let Some(next) = target.queue.pop_front() else {
                break;
            };
            target.current = next;
            if target.activated_at < now && now >= target.settle_until && was_moving {
                target.settle_until = now + dead_reckoned.min(MAX_SETTLE_SECS);
            }
            target.activated_at = now;
        }

        // The update plays at `deadline`: the avatar is at its position then. Past it, the avatar
        // dead-reckons from that position. `stale` is unbounded while no packet arrives, so the
        // offset is saturated rather than linear (see `COAST_SECS`) — a single missed update used
        // to walk the peer away at full speed indefinitely. `decay` is the derivative of that
        // offset, so the velocity we report stays consistent with the motion we render and the
        // walk/run blend winds down with it instead of animating a sprint on a stationary avatar.
        let deadline = target.clock.local(target.current.stamp);
        let velocity = target.current.velocity;
        let goal = target.current.translation;
        let coasted = |at: f64| {
            let stale = (at - deadline) as f32;
            let decay = (-stale / COAST_SECS).exp();
            (
                goal + velocity * (COAST_SECS * (1.0 - decay)),
                velocity * decay,
            )
        };
        // An update that became the target at or after its playout time is approached where its
        // player has dead-reckoned to a little later, so a late packet bends the path, not breaks it.
        // After a long dead-reckoning the correction can be large, and is spread over as long.
        let chase_until = deadline
            .max(target.activated_at + MIN_CHASE_SECS)
            .max(target.settle_until);

        // A discontinuity places the avatar at the fresh pose for this frame.
        let turn_time;
        if target.snap_pending || (actual.translation - goal).length() > 125.0 {
            target.snap_pending = false;
            actual.translation = goal;
            dynamic_state.velocity = velocity;
            turn_time = 0.0;
        } else if chase_until < now + time.delta_secs_f64() * 2.0 {
            let (position, velocity) = coasted(now);
            actual.translation = position;
            dynamic_state.velocity = velocity;
            turn_time = 0.0;
        } else {
            // use some extrapolation but slow it down so we don't overcompensate for missed packets
            let dt = (chase_until - now) as f32;
            let dt = if dt < 1.0 { dt } else { dt.sqrt() };

            let (p1, v1) = coasted(chase_until);
            let p0 = actual.translation;
            let dp = p1 - p0;

            let v_req = dp / dt;
            let v0 = dynamic_state.velocity;

            let speed_without_middle = (v0 + v1) * 0.25;
            let req_middle = (v_req - speed_without_middle) * 2.0;
            dynamic_state.velocity += (req_middle - v0) * (time.delta_secs() / (dt * 0.5)).min(1.0);
            turn_time = dt.max(0.0);
            actual.translation += dynamic_state.velocity * time.delta_secs();
        }

        // Animation updates the playout has reached land now, the lean with them.
        if let Some(pending) = maybe_pending.as_deref_mut() {
            if let Some(due) = pending.take_due(target.clock.playing(now)) {
                pending.tilt = avatar_tilt_quat(due.tilt.0, due.tilt.1);
                commands
                    .entity(foreign_ent)
                    .try_insert(SceneDrivenAnim { active: due.anim });
            }
        }

        // Compose the render-only lean onto the (yaw-only) target before interpolating, so the
        // existing rotation lerp carries the tilt as part of the rotation — tilt changes blend
        // smoothly and the lean never decays out of the yaw interpolation. `target.rotation`
        // itself stays yaw-only (that's the value scenes read via the CRDT transform).
        let tilt = maybe_pending
            .as_deref()
            .map(|p| p.tilt)
            .unwrap_or(Quat::IDENTITY);
        let target_rotation = target.current.rotation * tilt;
        if turn_time <= 0.0 {
            actual.rotation = target_rotation;
        } else {
            let turn_fraction = (time.delta_secs() / turn_time).min(1.0);
            actual.rotation = actual.rotation.lerp(target_rotation, turn_fraction);
        }

        apply_remote_move_kind(
            &mut dynamic_state,
            target.current.remote_move_kind,
            target.current.grounded,
            now,
        );

        if let Some(grounded) = target.current.grounded {
            dynamic_state.ground_height = if grounded { 0.0 } else { 1.0 };
        } else if common::structs::server_mode() {
            // a server trusts the broadcast position verbatim: no visual ground-snap or
            // fall. Scene colliders must not be consulted here — co-tenant scenes
            // physically overlap, so the lookup below would read other rooms' geometry
            // (and pay a raycast per player per scene per frame).
            dynamic_state.ground_height = 0.0;
        } else {
            // update ground height
            dynamic_state.ground_height = actual.translation.y;
            // get containing scene
            containing_scene
                .get(foreign_ent)
                .into_iter()
                .for_each(|scene| {
                    if let Ok((mut collider_data, _scene_transform)) = scene_datas.get_mut(scene) {
                        if let Some(ground_height) =
                            collider_data.get_ground(actual.translation).map(|(h, _)| h)
                        {
                            dynamic_state.ground_height =
                                dynamic_state.ground_height.min(ground_height);
                        }
                    }
                });

            // fall
            if actual.translation.y > goal.y && dynamic_state.ground_height > 0.0 {
                let updated_y = goal
                    .y
                    .max(actual.translation.y - 15.0 * time.delta_secs())
                    .max(actual.translation.y - dynamic_state.ground_height);

                dynamic_state.ground_height += updated_y - actual.translation.y;
                actual.translation.y = updated_y;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use bevy::time::TimeUpdateStrategy;
    use scene_runner::initialize_scene::{LiveScenes, PortableScenes, ScenePointers};

    use super::*;

    const STEP: Duration = Duration::from_millis(100);

    /// The interpolation system alone, on a clock that advances `STEP` per update. Targets are
    /// written straight onto the avatar, as the packet receiver does.
    fn app_with_avatar() -> (App, Entity) {
        let mut app = App::new();
        app.add_plugins(MinimalPlugins)
            .insert_resource(TimeUpdateStrategy::ManualDuration(STEP))
            .init_resource::<ScenePointers>()
            .init_resource::<LiveScenes>()
            .init_resource::<PortableScenes>()
            .insert_resource(PulseCarriesSceneAnimation(true))
            .add_systems(Update, update_foreign_user_actual_position);
        // a spawned remote avatar starts from the default state, as `update_foreign_user_target_position` inserts it
        let avatar = app
            .world_mut()
            .spawn((Transform::default(), AvatarDynamicState::default()))
            .id();
        // the clock reads zero until its second update; a jump never happens at exactly zero
        app.update();
        (app, avatar)
    }

    /// One packet's worth of target for the avatar, then one frame.
    fn receive(app: &mut App, avatar: Entity, kind: Option<MoveKind>, grounded: bool) {
        let time = app.world().resource::<Time>().elapsed_secs_f64();
        app.world_mut()
            .entity_mut(avatar)
            .insert(PlayerTargetPosition::placed(
                time,
                PoseSample {
                    stamp: time,
                    translation: Vec3::ZERO,
                    rotation: Quat::IDENTITY,
                    velocity: Vec3::ZERO,
                    grounded: Some(grounded),
                    remote_move_kind: kind,
                },
            ));
        app.update();
    }

    fn state(app: &App, avatar: Entity) -> (f64, MoveKind) {
        let d = app.world().get::<AvatarDynamicState>(avatar).unwrap();
        (d.jump_time, d.move_kind)
    }

    #[test]
    fn reconnect_snapshot_snaps_even_with_a_delta_in_the_same_frame() {
        use dcl_component::transform_and_parent::{DclQuat, DclTranslation};

        let (mut app, avatar) = app_with_avatar();
        app.add_event::<PlayerPositionEvent>().add_systems(
            Update,
            update_foreign_user_target_position.before(update_foreign_user_actual_position),
        );
        app.world_mut().entity_mut(avatar).insert(ForeignAvatar);
        receive(&mut app, avatar, None, true);

        // The old target survived because the player remained in a LiveKit room.
        app.world_mut()
            .resource_mut::<Time<Virtual>>()
            .set_max_delta(Duration::from_secs(300));
        app.insert_resource(TimeUpdateStrategy::ManualDuration(Duration::from_millis(
            144_500,
        )));
        app.update();
        app.insert_resource(TimeUpdateStrategy::ManualDuration(Duration::from_millis(1)));
        let now = app.world().resource::<Time>().elapsed_secs_f64();
        for (timestamp, teleport) in [(144.5, true), (144.6, false)] {
            app.world_mut().send_event(PlayerPositionEvent {
                player: avatar,
                time: now,
                timestamp,
                translation: DclTranslation([6.0, 0.0, 0.0]),
                rotation: DclQuat::default(),
                velocity: Vec3::X,
                grounded: Some(true),
                remote_move_kind: None,
                teleport,
                precision: Vec3::ZERO,
                scene_anim: None,
            });
        }
        app.update();

        let target = app.world().get::<PlayerTargetPosition>(avatar).unwrap();
        assert_eq!(target.current.stamp, 144.6);
        let rendered = app.world().get::<Transform>(avatar).unwrap();
        assert_eq!(rendered.translation, Vec3::new(6.0, 0.0, 0.0));
    }

    /// The interpolation and packet receiver, for a remote player already placed.
    fn foreign_app() -> (App, Entity) {
        let (mut app, avatar) = app_with_avatar();
        app.add_event::<PlayerPositionEvent>().add_systems(
            Update,
            update_foreign_user_target_position.before(update_foreign_user_actual_position),
        );
        app.world_mut().entity_mut(avatar).insert(ForeignAvatar);
        (app, avatar)
    }

    /// One Pulse update, received on the next frame as the receiver stamps it, with `anim` riding
    /// it; then that frame.
    fn update_with(app: &mut App, avatar: Entity, anim: Option<ForeignSceneAnim>) {
        receive_update(app, avatar, anim, false);
    }

    fn receive_update(
        app: &mut App,
        avatar: Entity,
        anim: Option<ForeignSceneAnim>,
        teleport: bool,
    ) {
        use dcl_component::transform_and_parent::{DclQuat, DclTranslation};

        let time = app.world().resource::<Time>().elapsed_secs_f64() + STEP.as_secs_f64();
        app.world_mut().send_event(PlayerPositionEvent {
            player: avatar,
            time,
            timestamp: time,
            translation: DclTranslation([0.0, 0.0, 0.0]),
            rotation: DclQuat::default(),
            velocity: Vec3::ZERO,
            grounded: Some(true),
            remote_move_kind: None,
            teleport,
            precision: Vec3::ZERO,
            scene_anim: anim,
        });
        app.update();
    }

    fn clip(urn: &str, seek: Option<f32>, sounds: &[&str]) -> ForeignSceneAnim {
        ForeignSceneAnim {
            anim: Some(common::structs::SceneDrivenAnimationRequest {
                urn: urn.to_owned(),
                seek,
                sounds: sounds.iter().map(|s| s.to_string()).collect(),
                ..Default::default()
            }),
            tilt: (0.0, 5.0),
        }
    }

    fn playing(app: &App, avatar: Entity) -> Option<String> {
        app.world()
            .get::<SceneDrivenAnim>(avatar)?
            .active
            .as_ref()
            .map(|a| a.urn.clone())
    }

    const FRAME: Duration = Duration::from_millis(10);

    /// A placed remote player on a clock of 10 ms frames, where the server's clock reads the
    /// local one (an update stamped `t` and received at `t` was not delayed at all).
    fn playout_app() -> (App, Entity) {
        let (mut app, avatar) = foreign_app();
        receive(&mut app, avatar, None, true);
        app.world_mut()
            .entity_mut(avatar)
            .insert(PendingSceneAnim::default());
        app.insert_resource(TimeUpdateStrategy::ManualDuration(FRAME));
        app.update();
        (app, avatar)
    }

    fn now(app: &App) -> f64 {
        app.world().resource::<Time>().elapsed_secs_f64()
    }

    /// An update the server stamped `stamp`, read on the next frame; then that frame.
    fn receive_stamped(
        app: &mut App,
        avatar: Entity,
        stamp: f64,
        x: f32,
        speed: f32,
        anim: Option<ForeignSceneAnim>,
    ) {
        send_stamped(app, avatar, stamp, x, speed, anim);
        app.update();
    }

    fn send_stamped(
        app: &mut App,
        avatar: Entity,
        stamp: f64,
        x: f32,
        speed: f32,
        anim: Option<ForeignSceneAnim>,
    ) {
        use dcl_component::transform_and_parent::{DclQuat, DclTranslation};

        let time = now(app) + FRAME.as_secs_f64();
        app.world_mut().send_event(PlayerPositionEvent {
            player: avatar,
            time,
            timestamp: stamp,
            translation: DclTranslation([x, 0.0, 0.0]),
            rotation: DclQuat::default(),
            velocity: Vec3::X * speed,
            grounded: Some(true),
            remote_move_kind: None,
            teleport: false,
            precision: Vec3::ZERO,
            scene_anim: anim,
        });
    }

    /// Run frames until the avatar plays `urn`, and return the local time it started.
    fn started(app: &mut App, avatar: Entity, urn: &str) -> f64 {
        for _ in 0..200 {
            if playing(app, avatar).as_deref() == Some(urn) {
                return now(app);
            }
            app.update();
        }
        panic!("{urn} never played");
    }

    /// a clip plays when the player's playout reaches the time the player made it, not when its
    /// packet arrives
    #[test]
    fn a_clip_plays_a_delay_after_its_server_time() {
        let (mut app, avatar) = playout_app();
        let stamp = now(&app) + FRAME.as_secs_f64();
        receive_stamped(
            &mut app,
            avatar,
            stamp,
            0.0,
            0.0,
            Some(clip("walk", None, &[])),
        );
        assert_eq!(playing(&app, avatar), None, "not on arrival");
        let at = started(&mut app, avatar, "walk");
        let delay = at - stamp;
        assert!(
            (INITIAL_DELAY_SECS - 0.02..INITIAL_DELAY_SECS + 0.02).contains(&delay),
            "played {delay} s after its server time"
        );
        let pending = app.world().get::<PendingSceneAnim>(avatar).unwrap();
        assert_eq!(pending.tilt, avatar_tilt_quat(0.0, 5.0));
    }

    /// a player that stood still sent nothing for a while; the first clip after the silence is
    /// no later than any other
    #[test]
    fn a_clip_after_a_silence_is_not_held_for_the_silence() {
        let (mut app, avatar) = playout_app();
        for _ in 0..500 {
            app.update();
        }
        let stamp = now(&app) + FRAME.as_secs_f64();
        receive_stamped(
            &mut app,
            avatar,
            stamp,
            0.0,
            0.0,
            Some(clip("walk", None, &[])),
        );
        let delay = started(&mut app, avatar, "walk") - stamp;
        assert!(delay < INITIAL_DELAY_SECS + 0.02, "held for {delay} s");
    }

    /// a far player's updates arrive several to a packet, each with its own server time: clips
    /// keep the spacing the player gave them, and a later clip does not wait behind an earlier one
    #[test]
    fn clips_of_one_packet_keep_their_spacing() {
        let (mut app, avatar) = playout_app();
        // packets every 200 ms, each bringing a change made 150 ms before it and one made with it
        let mut spacing = Vec::new();
        for n in 0..6 {
            for _ in 0..19 {
                app.update();
            }
            let sent = now(&app) + FRAME.as_secs_f64();
            let (early, late) = (format!("early-{n}"), format!("late-{n}"));
            send_stamped(
                &mut app,
                avatar,
                sent - 0.15,
                0.0,
                0.0,
                Some(clip(&early, None, &[])),
            );
            receive_stamped(
                &mut app,
                avatar,
                sent,
                0.0,
                0.0,
                Some(clip(&late, None, &[])),
            );
            if n >= 3 {
                // the clock has measured the player's lateness by now
                let mut probe = TestProbe::of(&mut app, avatar);
                let early_at = probe.started(&early);
                let late_at = probe.started(&late);
                spacing.push(late_at - early_at);
            }
        }
        for gap in spacing {
            assert!(
                (0.13..0.17).contains(&gap),
                "150 ms apart, played {gap} s apart"
            );
        }
    }

    /// Runs frames on a copy-free probe: the frames it runs are part of the test's timeline.
    struct TestProbe<'a> {
        app: &'a mut App,
        avatar: Entity,
    }

    impl<'a> TestProbe<'a> {
        fn of(app: &'a mut App, avatar: Entity) -> Self {
            Self { app, avatar }
        }

        fn started(&mut self, urn: &str) -> f64 {
            started(self.app, self.avatar, urn)
        }
    }

    /// the avatar is where its player was a delay ago, whatever the packets' own delays: positions
    /// play by the same clock as the clips
    #[test]
    fn the_avatar_follows_the_server_time_of_its_updates_through_jitter() {
        let (mut app, avatar) = playout_app();
        let origin = now(&app);
        // the player walks at 2 m/s and sends every 100 ms; each packet is 0 to 60 ms late
        let position = |server: f64| ((server - origin) * 2.0) as f32;
        let mut pending: Vec<(f64, f64)> = Vec::new();
        let mut next_send = origin + 0.1;
        let mut worst: f32 = 0.0;
        for frame in 0..600 {
            let next_frame = now(&app) + FRAME.as_secs_f64();
            if next_send <= next_frame {
                let late = [0.0, 0.06, 0.02, 0.05, 0.01][(frame / 10) % 5];
                pending.push((next_send + late, next_send));
                next_send += 0.1;
            }
            pending.retain(|&(arrives, stamp)| {
                if arrives > next_frame {
                    return true;
                }
                send_stamped(&mut app, avatar, stamp, position(stamp), 2.0, None);
                false
            });
            app.update();
            if frame >= 300 {
                let target = app.world().get::<PlayerTargetPosition>(avatar).unwrap();
                let playing = target.clock.playing(now(&app));
                let rendered = app.world().get::<Transform>(avatar).unwrap().translation.x;
                worst = worst.max((rendered - position(playing)).abs());
            }
        }
        let target = app.world().get::<PlayerTargetPosition>(avatar).unwrap();
        let delay = target.clock.delay();
        assert!(
            (0.07..0.1).contains(&delay),
            "60 ms of lateness, delay {delay}"
        );
        assert!(worst < 0.05, "off its player's path by {worst} m");
    }

    /// updates were lost while the player stopped: the avatar dead-reckoned on, and comes back to
    /// its player over about as long as it was away, not in one lurch
    #[test]
    fn the_avatar_rejoins_its_player_gradually_after_lost_updates() {
        let (mut app, avatar) = playout_app();
        let origin = now(&app);
        // walking at 2 m/s, an update every 100 ms
        for n in 1..=20 {
            for _ in 0..9 {
                app.update();
            }
            let stamp = origin + n as f64 * 0.1;
            receive_stamped(&mut app, avatar, stamp, (n as f32) * 0.2, 2.0, None);
        }
        // the player stopped there, and the next four updates never arrive
        for _ in 0..50 {
            app.update();
        }
        let x = |app: &App| app.world().get::<Transform>(avatar).unwrap().translation.x;
        let overshoot = x(&app) - 4.0;
        assert!(overshoot > 0.6, "dead-reckoned {overshoot} m past the stop");
        receive_stamped(&mut app, avatar, origin + 2.5, 4.0, 0.0, None);
        let mut fastest: f32 = 0.0;
        let mut before = x(&app);
        for n in 1..=5 {
            for _ in 0..9 {
                app.update();
                fastest = fastest.max((x(&app) - before).abs() / FRAME.as_secs_f32());
                before = x(&app);
            }
            receive_stamped(
                &mut app,
                avatar,
                origin + 2.5 + n as f64 * 0.1,
                4.0,
                0.0,
                None,
            );
            before = x(&app);
        }
        for _ in 0..30 {
            app.update();
        }
        assert!(
            (x(&app) - 4.0).abs() < 0.02,
            "settles on its player, at {}",
            x(&app)
        );
        assert!(fastest < 4.5, "came back at {fastest} m/s");
    }

    /// a player first seen standing still is placed by a state stamped when it last moved; its
    /// first fresh update puts the playout right at once
    #[test]
    fn a_stale_first_stamp_does_not_leave_the_player_seconds_behind() {
        // received at 100, stamped four seconds before the server's clock then
        let mut clock = PlayoutClock::new(100.0, 96.0);
        clock.advance(0.01);
        clock.observe(101.0, 101.0);
        clock.advance(0.01);
        assert!(clock.delay() < 0.15, "{}", clock.delay());
        // a whole state stamped long ago, in the middle of the stream, changes nothing much
        clock.observe(101.1, 101.05);
        clock.observe(101.2, 97.0);
        clock.observe(101.3, 101.3);
        for _ in 0..100 {
            clock.advance(0.01);
        }
        assert!(clock.delay() < 0.15, "{}", clock.delay());
    }

    /// a join and the player's next update can land in one frame: the clip the join brought still
    /// plays
    #[test]
    fn a_new_players_clip_survives_a_second_update_in_the_same_frame() {
        let (mut app, avatar) = foreign_app();
        app.insert_resource(TimeUpdateStrategy::ManualDuration(FRAME));
        let stamp = now(&app) + FRAME.as_secs_f64();
        send_stamped(
            &mut app,
            avatar,
            stamp,
            0.0,
            0.0,
            Some(clip("walk", None, &[])),
        );
        send_stamped(&mut app, avatar, stamp + 0.05, 1.0, 0.0, None);
        app.update();
        app.update();
        assert_eq!(playing(&app, avatar).as_deref(), Some("walk"));
        let target = app.world().get::<PlayerTargetPosition>(avatar).unwrap();
        assert_eq!(target.newest().translation.x, 1.0, "and the update is kept");
    }

    /// one packet a few tenths of a second late slows the playout down; it never jumps it later,
    /// which would walk the avatar back
    #[test]
    fn a_late_packet_never_steps_the_playout_back() {
        let mut clock = PlayoutClock::new(10.0, 0.0);
        for n in 1..100 {
            clock.observe(10.0 + n as f64 * 0.1, n as f64 * 0.1);
            for _ in 0..10 {
                clock.advance(0.01);
            }
        }
        let before = clock.delay();
        assert!(before < 0.05, "{before}");
        clock.observe(10.0 + 10.0 + 0.4, 10.0);
        clock.advance(0.01);
        let step = clock.delay() - before;
        assert!(
            step > 0.0 && step <= PLAYOUT_SLOWDOWN * 0.01 + 1e-9,
            "{step}"
        );
    }

    /// the delay covers the latest packets, shrinks slowly once they come sooner, and keeps its
    /// size through a silence
    #[test]
    fn the_playout_delay_follows_the_lateness_of_the_updates() {
        let mut clock = PlayoutClock::new(10.0, 0.0);
        // an update stamped `stamp`, `late` after the least delay seen, with the frames up to it
        fn step(clock: &mut PlayoutClock, local: &mut f64, stamp: f64, late: f64) {
            while *local < 10.0 + stamp + late {
                clock.advance(0.01);
                *local += 0.01;
            }
            clock.observe(10.0 + stamp + late, stamp);
        }
        let mut local = 10.0;
        // a far player: up to 200 ms late
        for n in 1..40 {
            step(
                &mut clock,
                &mut local,
                n as f64 * 0.1,
                [0.0, 0.2, 0.1][n % 3],
            );
        }
        assert!((0.2..0.24).contains(&clock.delay()), "{}", clock.delay());
        // a silence of a minute, then near: at most 50 ms late
        for _ in 0..6000 {
            clock.advance(0.01);
        }
        assert!(clock.delay() > 0.2, "{}", clock.delay());
        step(&mut clock, &mut local, 64.0, 0.0);
        let after_silence = clock.delay();
        assert!(after_silence > 0.2, "{after_silence}");
        for n in 1..20 {
            step(
                &mut clock,
                &mut local,
                64.0 + n as f64 * 0.1,
                [0.0, 0.05][n % 2],
            );
        }
        assert!(clock.delay() < after_silence, "{}", clock.delay());
        assert!(clock.delay() > 0.07, "it shrinks slowly: {}", clock.delay());
        for n in 20..150 {
            step(
                &mut clock,
                &mut local,
                64.0 + n as f64 * 0.1,
                [0.0, 0.05][n % 2],
            );
        }
        assert!((0.06..0.09).contains(&clock.delay()), "{}", clock.delay());
    }

    /// while the Pulse server does not carry the animation, a clip from the standalone packet
    /// plays the player's delay after it arrives; while it does, such a packet is not played
    #[test]
    fn a_clip_from_the_standalone_packet_plays_only_while_pulse_does_not_carry_it() {
        for over_pulse in [false, true] {
            let (mut app, avatar) = playout_app();
            app.add_event::<PlayerSceneAnimEvent>()
                .insert_resource(PulseCarriesSceneAnimation(over_pulse))
                .add_systems(
                    Update,
                    update_foreign_scene_anim
                        .after(update_foreign_user_target_position)
                        .before(update_foreign_user_actual_position),
                );
            let arrives = now(&app) + FRAME.as_secs_f64();
            app.world_mut().send_event(PlayerSceneAnimEvent {
                player: avatar,
                time: arrives,
                scene_anim: clip("walk", None, &[]),
            });
            app.update();
            assert_eq!(playing(&app, avatar), None, "not on arrival");
            for _ in 0..30 {
                app.update();
            }
            let expected = (!over_pulse).then_some("walk");
            assert_eq!(playing(&app, avatar).as_deref(), expected, "{over_pulse}");

            // a Pulse update that states "no clip": it ends the clip only when Pulse carries it
            let stamp = now(&app) + FRAME.as_secs_f64();
            let clear = ForeignSceneAnim {
                anim: None,
                tilt: (0.0, 0.0),
            };
            receive_stamped(&mut app, avatar, stamp, 0.0, 0.0, Some(clear));
            for _ in 0..30 {
                app.update();
            }
            assert_eq!(playing(&app, avatar).as_deref(), expected, "{over_pulse}");
        }
    }

    /// a teleport snaps the avatar to its position, so its clip lands at once
    #[test]
    fn a_teleports_clip_lands_at_once() {
        let (mut app, avatar) = foreign_app();
        receive(&mut app, avatar, None, true);
        app.world_mut()
            .entity_mut(avatar)
            .insert(PendingSceneAnim::default());
        receive_update(&mut app, avatar, Some(clip("walk", None, &[])), true);
        assert_eq!(playing(&app, avatar).as_deref(), Some("walk"));
    }

    /// a new connection can reach a server whose clock is behind the last one's: the teleport that
    /// re-announces the player starts its playout clock anew, so a clip after it still plays a
    /// delay behind its server time
    #[test]
    fn a_teleport_stamped_earlier_restarts_the_playout_clock() {
        use dcl_component::transform_and_parent::{DclQuat, DclTranslation};

        let (mut app, avatar) = playout_app();
        for _ in 0..5 {
            let stamp = now(&app) + FRAME.as_secs_f64();
            receive_stamped(&mut app, avatar, stamp, 0.0, 0.0, None);
        }
        // this server's clock reads 30 s less
        let behind = 30.0;
        let time = now(&app) + FRAME.as_secs_f64();
        app.world_mut().send_event(PlayerPositionEvent {
            player: avatar,
            time,
            timestamp: time - behind,
            translation: DclTranslation([0.0, 0.0, 0.0]),
            rotation: DclQuat::default(),
            velocity: Vec3::ZERO,
            grounded: Some(true),
            remote_move_kind: None,
            teleport: true,
            precision: Vec3::ZERO,
            scene_anim: None,
        });
        app.update();

        let made = now(&app) + FRAME.as_secs_f64();
        let walk = Some(clip("walk", None, &[]));
        receive_stamped(&mut app, avatar, made - behind, 0.0, 0.0, walk);
        assert_eq!(playing(&app, avatar), None, "not on arrival");
        let delay = started(&mut app, avatar, "walk") - made;
        assert!(
            (INITIAL_DELAY_SECS - 0.03..INITIAL_DELAY_SECS + 0.03).contains(&delay),
            "played {delay} s after its server time"
        );
    }

    /// a newly seen player's clip lands with its first placement, which snaps
    #[test]
    fn a_new_players_clip_lands_at_once() {
        let (mut app, avatar) = foreign_app();
        update_with(&mut app, avatar, Some(clip("walk", None, &[])));
        app.update();
        assert_eq!(playing(&app, avatar).as_deref(), Some("walk"));
    }

    /// updates due in one frame land as one: the last clip, every sound, and a seek of the same
    /// clip that the last does not replace
    #[test]
    fn updates_due_together_keep_their_sounds_and_seek() {
        let mut pending = PendingSceneAnim::default();
        pending.queue.extend([
            (1.0, clip("walk", Some(0.5), &["a"])),
            (1.0, clip("walk", None, &["b"])),
            (2.0, clip("run", None, &[])),
        ]);
        let due = pending.take_due(1.5).unwrap().anim.unwrap();
        assert_eq!(due.urn, "walk");
        assert_eq!(due.seek, Some(0.5));
        assert_eq!(due.sounds, ["a", "b"]);
        assert_eq!(pending.queue.len(), 1);
        assert!(pending.take_due(1.5).is_none());
    }

    #[test]
    fn a_remote_jump_sets_the_take_off_time_once_and_keeps_it_while_airborne() {
        let (mut app, avatar) = app_with_avatar();
        receive(&mut app, avatar, None, true);
        assert!(state(&app, avatar).0 < 0.0);

        receive(&mut app, avatar, Some(MoveKind::Jump), false);
        let (take_off, _) = state(&app, avatar);
        assert!(take_off > 0.0);

        // later frames of the same jump, with and without new packets
        for _ in 0..5 {
            app.update();
            receive(&mut app, avatar, Some(MoveKind::Jump), false);
            assert_eq!(state(&app, avatar).0, take_off);
        }
    }

    #[test]
    fn landing_clears_the_take_off_time_and_a_second_jump_sets_it_again() {
        let (mut app, avatar) = app_with_avatar();
        receive(&mut app, avatar, Some(MoveKind::Jump), false);
        let (first, _) = state(&app, avatar);
        assert!(first > 0.0);

        receive(&mut app, avatar, None, true);
        assert!(state(&app, avatar).0 < 0.0);

        receive(&mut app, avatar, Some(MoveKind::Jump), false);
        let (second, _) = state(&app, avatar);
        assert!(second > first);
    }

    #[test]
    fn a_double_jump_and_a_glide_keep_selecting_their_clips_until_the_jump_ends() {
        let (mut app, avatar) = app_with_avatar();
        receive(&mut app, avatar, Some(MoveKind::Jump), false);
        receive(&mut app, avatar, Some(MoveKind::DoubleJump), false);
        assert_eq!(state(&app, avatar).1, MoveKind::DoubleJump);
        receive(&mut app, avatar, Some(MoveKind::Glide), false);
        assert_eq!(state(&app, avatar).1, MoveKind::Glide);

        receive(&mut app, avatar, None, true);
        assert_eq!(state(&app, avatar).1, MoveKind::Idle);
        assert!(state(&app, avatar).0 < 0.0);
    }

    #[test]
    fn a_jump_after_an_air_jump_or_a_glide_continues_the_fall() {
        for air_move in [MoveKind::DoubleJump, MoveKind::Glide] {
            let (mut app, avatar) = app_with_avatar();
            receive(&mut app, avatar, None, true);
            // walked off a ledge: in the air with no jump
            receive(&mut app, avatar, None, false);
            assert!(state(&app, avatar).0 <= 0.0);

            receive(&mut app, avatar, Some(air_move), false);
            let (air_start, _) = state(&app, avatar);
            // the fall after the air jump, or a glider closed in the air
            for _ in 0..5 {
                app.update();
                receive(&mut app, avatar, Some(MoveKind::Jump), false);
                assert_eq!(state(&app, avatar).0, air_start, "{air_move:?}");
                assert_ne!(state(&app, avatar).1, air_move);
            }

            receive(&mut app, avatar, None, true);
            assert!(state(&app, avatar).0 < 0.0);
            // a jump from the ground takes off again
            app.update();
            receive(&mut app, avatar, Some(MoveKind::Jump), true);
            assert!(state(&app, avatar).0 > air_start, "{air_move:?}");
        }
    }

    #[test]
    fn a_jump_after_a_double_jump_does_not_replay_the_double_jump_clip() {
        // the landing packet was lost: the next jump follows the double jump directly
        let (mut app, avatar) = app_with_avatar();
        receive(&mut app, avatar, Some(MoveKind::DoubleJump), false);
        receive(&mut app, avatar, Some(MoveKind::Jump), false);
        assert_ne!(state(&app, avatar).1, MoveKind::DoubleJump);
    }

    #[test]
    fn counts_split_room_clips_from_the_fallback() {
        let counts = AnimationSourceCounts::count([
            Some(ActiveEmoteSource::SceneMovementAnim),
            Some(ActiveEmoteSource::VelocitySelected),
            Some(ActiveEmoteSource::VelocitySelected),
            Some(ActiveEmoteSource::TriggeredEmote),
            None,
        ]);
        assert_eq!(
            counts,
            AnimationSourceCounts {
                room_clip: 1,
                fallback: 2,
                other: 2,
            }
        );
    }

    #[test]
    fn no_remote_players_counts_nothing() {
        assert_eq!(
            AnimationSourceCounts::count([]),
            AnimationSourceCounts::default()
        );
    }
}
