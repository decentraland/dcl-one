//! Remote avatar playback: each remote avatar plays its received states on the clock that stamped
//! them, a measured delay behind the newest one (see [`crate::remote_timeline`]).
//!
//! Every frame, in order:
//! 1. [`ingest_remote_samples`] turns each [`PlayerPositionEvent`] into a sample of the avatar's
//!    [`RemoteTimeline`]: its clock floor, delay statistics and sample buffer.
//! 2. [`advance_remote_playheads`] moves each playhead toward `now − offset − delay` on real time,
//!    as the remote playback settings ([`RemotePlayback`]) of this frame say.
//! 3. [`slide_remote_run_ons`] moves each run past the newest state through the scenes'
//!    colliders, and [`flight_sweep::sweep_remote_flights`] each one that goes on in the air,
//!    until something holds it.
//! 4. [`sample_remote_poses`] reads each path at its playhead, and steps the movement state
//!    (grounded, the announced jump, air jump or glide, the take-off) to the points it passed.
//! 5. [`write_remote_poses`] writes the pose to the transform, and the velocity it is drawn at and
//!    the movement state to the animation state.
//! 6. [`silence_probe::probe_silent_avatars`] asks Pulse for the state of an avatar whose newest
//!    state moves and that has heard nothing since: the delta that stopped it may be lost.
//!
//! The gait is the sender's gait blend at the playhead ([`RemoteGait`]), held while airborne.
//! Where the state carries none, it comes from the speed the body is drawn moving at. The clip's
//! pace always follows that speed: a clip the engine picks by its own, one the sender's scene
//! plays by its share of the speed sent ([`RemotePace`]). In the air both play as sent.
//! A scene's clip that came with a Pulse state plays when the playhead reaches that state
//! ([`PendingSceneAnim`]). One from the standalone packet, which carries no server time, is still
//! applied from the newest received state, not from the playhead.

use std::collections::VecDeque;

use bevy::{
    ecs::{entity::EntityHashMap, system::SystemParam},
    math::DVec3,
    platform::collections::HashSet,
    prelude::*,
    render::primitives::{Frustum, Sphere},
};

use common::{
    sets::SceneSets,
    structs::{
        avatar_tilt_quat, AvatarDynamicState, ForeignAvatar, MoveKind, PrimaryCamera,
        SceneDrivenAnim, SceneDrivenAnimationRequest,
    },
    util::QuatNormalizeExt,
};

use crate::{
    animate::{ActiveEmote, ActiveEmoteSource},
    remote_timeline::{
        buffer::{Inserted, SampleBuffer, NOMINAL_INTERVAL_SECS},
        clock::{ClockFloor, CLOCK_ROLLBACK_SECS},
        curve::{EdgeMode, PoseSampler, RenderedPose, RunOn},
        delay::{DelayController, PlayheadStep},
        flight::{Accelerations, Flight},
        legacy_animation::{Announced, Locomotion, Stance, StateSampler},
        Pose, Sample, SampleKind,
    },
};
use comms::{
    global_crdt::{
        process_transport_updates, ForeignPlayer, ForeignSceneAnim, PlayerPositionEvent,
        PlayerSceneAnimEvent, PulseCarriesSceneAnimation,
    },
    pulse::{plugin::SilenceProbe, PulseSampleKind},
};
use dcl_component::{
    proto_components::kernel::comms::rfc4::movement::GlideState,
    transform_and_parent::DclTransformAndParent, SceneEntityId,
};
use scene_runner::{
    initialize_scene::{LiveScenes, NoParcelScene, PortableScenes, ScenePointers},
    load_timing::scene_has_loaded,
    renderer_context::RendererSceneContext,
    update_world::mesh_collider::{
        slide_avatar, ColliderId, GlobalGroundCollider, SceneColliderData,
    },
    vec3_to_parcel, ContainingScene,
};

use bevy_console::ConsoleCommand;
use common::util::AsH160;
use comms::profile::UserProfile;
use console::{AddDebugSection, DebugInput, DebugInputKind, DebugSection, DoAddConsoleCommand};
use serde_json::json;

/// The clock epoch of states that come without a Pulse receipt. Their time is the sender's own
/// clock, which no Pulse epoch shares, so a Pulse state after them starts a new clock. The self
/// replica stamps its ghost's states with it too: they come back on a clock of their own.
pub(crate) const SENDER_CLOCK_EPOCH: u32 = u32::MAX;

/// How far behind the playhead, server seconds, samples are kept past the segment it plays. A
/// delay that grows at once (a fast attack, a new clock offset) sends the playhead back to its
/// goal by up to the delay's whole range, 0.06 to 0.6 s; the path there must still be drawn from
/// its samples rather than held at the oldest one kept.
const PRUNE_MARGIN_SECS: f64 = 0.6;

/// Regular delta gaps an avatar's delta interval is the median of: enough that loss rarely
/// lengthens half of them at once.
const CADENCE_GAPS: usize = 6;
/// The longest gap between two deltas the cadence takes in, server seconds. A longer one is a
/// pause or a loss: a stream of fewer than two deltas a second is not told apart from a sender that
/// moves now and then. So an interval longer than this is not measured: an avatar a server sends
/// that seldom plays at the nominal interval, its pairs read as pauses.
const CADENCE_GAP_MAX_SECS: f64 = 0.5;

/// Half a step of the `movement_blend` Pulse sends, 5 bits over 0 to 3: a blend at a gait's
/// index, the top of its speed range, arrives up to this much above it.
const BLEND_HALF_STEP: f32 = 3.0 / 31.0 / 2.0;
/// A blend at or below this is standing still: the sender sends none below it.
const BLEND_IDLE: f32 = 0.05;

/// Time constant of the scene clip's lean following its newest value, seconds: about one movement
/// interval, so a new lean blends in instead of snapping.
const TILT_BLEND_SECS: f32 = 0.1;

mod flight_sweep;
pub(crate) mod pace;
pub(crate) use pace::RemotePace;
pub(crate) mod playback_probe;
pub(crate) use playback_probe::PlaybackProbe;
pub(crate) mod remote_playback;
pub(crate) use remote_playback::RemotePlayback;
pub(crate) mod silence_probe;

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
                    ("Estimated packet interval (s)", "interval"),
                    ("Playback delay target (ms)", "timeline.delay_target_ms"),
                    ("Newest packet ahead of playback (ms)", "timeline.lead_ms"),
                    ("Rendered position (X / Y / Z)", "position"),
                    ("Target position (X / Y / Z)", "target"),
                    ("Target yaw (degrees)", "yaw"),
                    ("Packet velocity (X / Y / Z)", "velocity"),
                    ("Movement kind", "movement"),
                    ("Fall or landing sent in the movement", "stance"),
                    (
                        "Remote players animated by a room clip",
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
        remote_playback::add_remote_playback_console(app);
        add_playback_systems(app);
        // The scenes' colliders are only in the Explorer. Without them a run-on past the newest
        // state goes through whatever is in its way.
        add_collider_sweeps(app);
    }
}

/// Where this client has the colliders of what it draws.
#[derive(SystemParam)]
struct ParcelScenes<'w, 's> {
    scenes: ContainingScene<'w, 's>,
    contexts: Query<'w, 's, &'static RendererSceneContext, With<SceneColliderData>>,
    terrain: Query<'w, 's, &'static GlobalGroundCollider>,
}

impl ParcelScenes<'_, '_> {
    /// Whether what is seen at `position` has its colliders here. A scene drawn from afar or still
    /// loading has not, and neither has the raised ground of the empty parcels away from the local
    /// player. A parcel nothing is known of yet is drawn flat, at the world's floor.
    fn solid_at(&self, position: Vec3) -> bool {
        match self.scenes.parcel_scene(vec3_to_parcel(position)) {
            Ok(scene) => self.contexts.get(scene).is_ok_and(scene_has_loaded),
            Err(NoParcelScene::Unresolved) => true,
            Err(NoParcelScene::Empty) => self.terrain.iter().all(|ground| {
                ground.extent.is_some_and(|(least, greatest)| {
                    let at = position.xz();
                    at.cmpge(least).all() && at.cmple(greatest).all()
                })
            }),
            Err(NoParcelScene::NotSpawned | NoParcelScene::Refused) => false,
        }
    }
}

fn add_collider_sweeps(app: &mut App) {
    app.add_systems(
        Update,
        (slide_remote_run_ons, flight_sweep::sweep_remote_flights)
            .chain()
            .after(advance_remote_playheads)
            .before(sample_remote_poses),
    );
}

pub(crate) fn add_playback_systems(app: &mut App) {
    app.add_event::<SilenceProbe>();
    app.init_resource::<PulseClock>()
        .init_resource::<RemotePlayback>()
        .init_resource::<PulseCarriesSceneAnimation>()
        .init_resource::<ScenePointers>()
        .init_resource::<LiveScenes>()
        .init_resource::<PortableScenes>()
        .add_systems(
            Update,
            (
                ingest_remote_samples,
                update_foreign_scene_anim,
                advance_remote_playheads,
                sample_remote_poses,
                write_remote_poses,
                silence_probe::probe_silent_avatars,
            )
                .chain()
                // Apply the rejoin pose before PostLoop visibility can reveal the avatar.
                .after(process_transport_updates)
                // the jump take-off clip restarts on the frame `jump_time` is set, so the
                // animation must see that frame
                .before(SceneSets::PostLoop),
        );
}

/// A scene with `colliders` that has run past its start.
#[cfg(test)]
fn spawn_started_scene(app: &mut App, colliders: SceneColliderData) -> Entity {
    let scene = app.world_mut().spawn(colliders).id();
    let mut context = RendererSceneContext::new(
        dcl_types::SceneId(scene),
        "scene".to_owned(),
        String::new(),
        false,
        0,
        String::new(),
        IVec2::ZERO,
        default(),
        Vec::new(),
        default(),
        Vec::new(),
        scene,
        0.0,
        false,
        "",
        false,
        false,
    );
    context.tick_number = 100;
    context.blocked.clear();
    app.world_mut().entity_mut(scene).insert(context);
    scene
}

/// A scene of flat ground, its top at `centre`, that every remote avatar's run-on and flight is
/// moved through as the Explorer moves them: for tests that have no scenes.
#[cfg(test)]
pub(crate) fn add_flat_ground(app: &mut App, centre: Vec3) {
    use scene_runner::initialize_scene::PointerResult;

    /// Half the ground's side, m, and as many parcels each way.
    const REACH: f32 = 160.0;
    add_collider_sweeps(app);
    let mut colliders = SceneColliderData::default();
    colliders.set_wall(
        &ColliderId::new(SceneEntityId::ROOT, None, 0),
        centre - Vec3::Y,
        Vec3::new(REACH, 1.0, REACH),
        Quat::IDENTITY,
    );
    let ground = spawn_started_scene(app, colliders);
    let hash = "flat ground".to_owned();
    let mut pointers = app.world_mut().resource_mut::<ScenePointers>();
    for parcel in scene_runner::ring_parcels(vec3_to_parcel(centre), 9) {
        let scene = PointerResult::Exists {
            hash: hash.clone(),
            urn: None,
        };
        pointers.insert(parcel, scene);
    }
    let mut live = app.world_mut().resource_mut::<LiveScenes>();
    live.scenes.insert(hash, ground);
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

/// Read the newest received state, the playback and the rendered transform of a remote player.
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/foreign_movement")]
struct ForeignMovementCommand;

fn foreign_movement(
    mut input: ConsoleCommand<ForeignMovementCommand>,
    filter: Res<MovementProfile>,
    real: Res<Time<Real>>,
    peers: Query<(
        Entity,
        &ForeignPlayer,
        Option<&UserProfile>,
        Option<&Transform>,
        Option<&RemoteTimeline>,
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
    if let Some((entity, player, profile, pose, timeline, dynamics)) = peers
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
        movement_report(
            &mut report,
            pose,
            timeline,
            dynamics,
            real.elapsed_secs_f64(),
        );
    } else {
        report["unavailable"] = json!({"": if count == 0 {
            "No remote players are present"
        } else {
            "No remote player matches this name or wallet"
        }});
    }
    input.reply_ok(report.to_string());
}

/// The selected player's movement in the `/foreign_movement` report: its rendered transform, its
/// animation state and, once a state arrived, the newest one and its playback.
///
/// `timeline.drawn_secs` is the real time, seconds since the engine started, of the frame that
/// drew `position`. Commands run before a frame's poses are written, so that is the frame before
/// the one that answers.
///
/// The comms end-to-end tool reads `position` (rendered translation in Bevy coordinates),
/// `timestamp`, `age`, `timeline.lead_ms` and `timeline.drawn_secs`, along with the report's
/// `count` and `wallet`.
fn movement_report(
    report: &mut serde_json::Value,
    pose: Option<&Transform>,
    timeline: Option<&RemoteTimeline>,
    dynamics: Option<&AvatarDynamicState>,
    now_real: f64,
) {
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
    let stance = timeline
        .and_then(|timeline| timeline.locomotion)
        .and_then(|locomotion| locomotion.stance());
    report["stance"] = json!(stance.map(|stance| match stance {
        Stance::LongFall => "long fall",
        Stance::Slide => "slide",
        Stance::Stunned => "stunned",
    }));
    report["unavailable"] = json!({
        "": "No movement packet received for this player",
        "name": "Waiting for the player profile",
        "position": "The player has no rendered transform",
        "movement": "The player has no animation state",
        "jump": "The player has no animation state",
        "stance": "No long fall, slide or stun at the playhead",
    });
    let Some((timeline, newest)) = timeline.and_then(|timeline| Some((timeline, timeline.newest?)))
    else {
        return;
    };
    let sample = &newest.sample;
    report["teleport"] = json!(newest.teleport);
    report["timestamp"] = json!(sample.server_secs);
    report["age"] = json!((now_real - sample.received_secs).max(0.0));
    report["interval"] = json!(timeline.cadence.interval());
    report["target"] = json!(sample.pose.position.to_array());
    report["velocity"] = json!(sample.pose.velocity.map(|velocity| velocity.to_array()));
    report["yaw"] = json!(sample.pose.yaw.to_degrees());
    report["timeline"] = json!({
        "delay_target_ms": timeline.target_delay() * 1000.0,
        "lead_ms": timeline.step.map(|step| (sample.server_secs - step.t_play) * 1000.0),
        "drawn_secs": timeline.stepped_secs,
        "rate": timeline.step.map(|step| step.rate),
        "buffered": timeline.buffer.points().len(),
        "offset_m": timeline.pose.map(|pose| pose.offset.length()),
        "extrapolating": timeline.pose.map(|pose| pose.extrapolating),
    });
    report["unavailable"]["interval"] = json!("Too few regular packets to estimate the interval");
}

/// The clock floor of the Pulse server's clock, shared by every remote avatar: one connection
/// stamps them all, so an avatar first heard in a settled session plays on the settled offset
/// from its first state. A new clock epoch starts it over (see [`ClockFloor`]).
#[derive(Resource, Default)]
struct PulseClock {
    floor: ClockFloor,
}

/// The gait blend a remote avatar's sender sends, read at the playhead
/// ([`Locomotion::movement_blend`]). `None` where the state carries none: the animation then
/// reads the gait from the drawn speed.
#[derive(Component, Default, Clone, Copy, Debug, PartialEq)]
pub struct RemoteGait(pub(crate) Option<f32>);

impl RemoteGait {
    /// The gait the sender shows, as its blend defines it: 0 idle, up to 1 walk, up to 2 jog,
    /// up to 3 run.
    pub(crate) fn move_kind(self) -> Option<MoveKind> {
        let blend = self.0?;
        Some(if blend <= BLEND_IDLE {
            MoveKind::Idle
        } else if blend <= 1.0 + BLEND_HALF_STEP {
            MoveKind::Walk
        } else if blend <= 2.0 + BLEND_HALF_STEP {
            MoveKind::Jog
        } else {
            MoveKind::Run
        })
    }
}

/// The fall or hard landing the sender sends, at the playhead ([`Locomotion::stance`]).
#[derive(Component, Default, Clone, Copy, Debug, PartialEq)]
pub struct RemoteStance(pub(crate) Option<Stance>);

/// One remote avatar's playback: its received states on the clock that stamped them, a playhead a
/// measured delay behind the newest one, and the pose drawn there.
#[derive(Component)]
pub(crate) struct RemoteTimeline {
    /// The clock floor of this avatar's states without a receipt: they carry their sender's own
    /// clock, which no other avatar shares. Pulse states read [`PulseClock`].
    sender_clock: ClockFloor,
    delay: DelayController,
    buffer: SampleBuffer,
    sampler: PoseSampler,
    cadence: Cadence,
    /// The newest state taken in on the current clock.
    newest: Option<Received>,
    /// This frame's playhead, from [`advance_remote_playheads`].
    step: Option<PlayheadStep>,
    /// The real time `step` was made at, seconds: the pose drawn from it is the avatar's then.
    stepped_secs: Option<f64>,
    /// This frame's pose, from [`sample_remote_poses`].
    pose: Option<RenderedPose>,
    states: StateSampler,
    /// This frame's movement state, from [`sample_remote_poses`].
    locomotion: Option<Locomotion>,
    /// How far off its path this frame's run-on past the newest state is drawn, from
    /// [`slide_remote_run_ons`]: what the avatar's capsule ran into along it moved it there. Zero
    /// with nothing in its way, or off a run-on.
    blocked: Vec3,
    /// The last sweep of the run-on, which later frames of the same run-on go by.
    swept: Option<SweptRunOn>,
    /// The sweep of the avatar's flight past the newest state.
    flight: flight_sweep::FlightSweep,
    /// Whether this frame's flight is over, held where it is drawn, and whether by the ground:
    /// from [`flight_sweep::sweep_remote_flights`].
    held: bool,
    landed: bool,
    /// Server time of the state the avatar landed past: it stands until the playhead reaches
    /// another.
    landed_past: Option<f64>,
    /// What the avatar's states showed of how it moves in the air.
    accelerations: Accelerations,
}

/// What [`slide_remote_run_ons`] found when it swept an avatar's run-on.
struct SweptRunOn {
    /// Where the run-on swept starts and how far it runs. One that starts and runs the same is
    /// the same run-on, whatever else of the path changed.
    from: Vec3,
    whole: Vec3,
    /// `None` when the whole run-on met nothing.
    blocked: Option<BlockedRunOn>,
}

impl SweptRunOn {
    /// Whether this is the sweep of `run_on`, and of no later one that starts and runs the same:
    /// that one has not run as far as this was last swept to.
    fn is_of(&self, run_on: &RunOn) -> bool {
        let swept_to = self
            .blocked
            .as_ref()
            .and_then(|blocked| blocked.last)
            .map_or(0.0, |(swept_to, _)| swept_to.length_squared());
        self.from == run_on.from
            && self.whole == run_on.whole
            && run_on.so_far.length_squared() >= swept_to
    }
}

/// A run-on that meets something on its way.
struct BlockedRunOn {
    /// The colliders the capsule starts in, by scene: they are not in its way.
    started_in: EntityHashMap<HashSet<ColliderId>>,
    /// How far the run-on had run when it was last swept, and how far off its path the capsule
    /// had got by then. The next sweep goes on from there.
    last: Option<(Vec3, Vec3)>,
}

/// A run-on that meets something is swept again once it has run this much further, m.
const RESWEEP_DISTANCE: f32 = 0.001;

impl RemoteTimeline {
    /// A new avatar's playback.
    fn new() -> Self {
        Self {
            sender_clock: ClockFloor::default(),
            delay: DelayController::default(),
            buffer: SampleBuffer::new(),
            sampler: new_sampler(),
            cadence: Cadence::default(),
            newest: None,
            step: None,
            stepped_secs: None,
            pose: None,
            states: StateSampler::default(),
            locomotion: None,
            blocked: Vec3::ZERO,
            swept: None,
            flight: flight_sweep::FlightSweep::default(),
            held: false,
            landed: false,
            landed_past: None,
            accelerations: Accelerations::default(),
        }
    }

    /// Reads how the avatar flies on past its newest state, once the path changed.
    ///
    /// `moved_by` is the scene that moves the avatar ([`PendingSceneAnim::moved_by`]), and what
    /// its states show of the air is kept for that scene alone, wherever the avatar goes. While it
    /// is not known nothing is kept.
    ///
    /// Over a scene whose colliders are not here, one drawn from afar or still loading, nothing
    /// would stop a flight at what is seen: the ordinary run-on is drawn there.
    fn measure_flight(&mut self, moved_by: Option<&str>, scenes: &ParcelScenes) {
        let points = self.buffer.points();
        let Some(last) = points.last() else { return };
        let acceleration = self.accelerations.observe(points, moved_by);
        self.sampler.fly(Flight {
            acceleration: acceleration.filter(|_| scenes.solid_at(last.position)),
            turned: self.accelerations.turned(last.announced),
            pull: self.accelerations.pull(),
            held: false,
        });
    }

    /// This frame's run-on past the newest state, while the avatar is drawn on one
    /// ([`PoseSampler::run_on`]).
    fn run_on(&self) -> Option<RunOn> {
        self.sampler.run_on(&self.buffer, self.step?.t_play)
    }

    /// The delay the playhead plays behind the server's clock, seconds: measured from this
    /// avatar's states, or the one the remote playback settings set, which it also is until
    /// there is a state to measure it from.
    pub(crate) fn target_delay(&self) -> f64 {
        self.delay.target_delay()
    }

    /// Plays as `playback` says from now on, without starting over: its delay, which the playhead
    /// reaches as it reaches any new target, and how the pose is drawn and corrected.
    fn follow(&mut self, playback: &RemotePlayback) {
        self.delay.tune(playback.delay);
        self.sampler.tune(playback.shaping);
    }

    /// Whether `sample` is on another clock than the states kept: of another clock epoch, or more
    /// than [`CLOCK_ROLLBACK_SECS`] behind the newest. A clip change's state is never that far
    /// behind by a restarted clock: it is late because the key of its clip was, and keeps its
    /// time however long that took.
    fn starts_new_clock(&self, sample: &Sample) -> bool {
        self.newest.is_some_and(|newest| {
            newest.sample.clock_epoch != sample.clock_epoch
                || (sample.kind != SampleKind::Change
                    && sample.server_secs < newest.sample.server_secs - CLOCK_ROLLBACK_SECS)
        })
    }

    /// Takes in one received state, `frame_dt_real` being the real length of the frame that
    /// decoded it and `pulse_clock` the Pulse clock's floor. Returns whether it is the newest
    /// state now: newer than every kept one, or the newest one's tick sent again.
    ///
    /// A state of another clock epoch, or one more than [`CLOCK_ROLLBACK_SECS`] behind the newest
    /// (a server restart, a sender's restarted clock), starts the buffer over: times of two
    /// clocks are not comparable. The needs measured stay; the link did not change.
    fn ingest(
        &mut self,
        received: Received,
        frame_dt_real: f64,
        pulse_clock: &mut PulseClock,
    ) -> bool {
        let sample = received.sample;
        if self.starts_new_clock(&sample) {
            self.sender_clock = ClockFloor::default();
            self.buffer.reset();
            self.cadence.restart();
            self.states.restart();
            self.delay.restart();
            self.newest = None;
            if sample.kind == SampleKind::Teleport {
                // The pose starts from the new clock's first state instead of easing from the old
                // path, however short the distance.
                let shaping = *self.sampler.shaping();
                self.sampler = new_sampler();
                self.sampler.tune(shaping);
            }
        }
        let clock = if sample.clock_epoch == SENDER_CLOCK_EPOCH {
            self.sender_clock.observe(&sample);
            &self.sender_clock
        } else {
            pulse_clock.floor.observe(&sample);
            &pulse_clock.floor
        };
        let theta = clock.theta_for(&sample);

        // The pair this state ends is judged by the interval measured before it.
        self.buffer.set_interval(self.cadence.interval_or_nominal());
        self.cadence.observe(&sample);

        self.delay.observe(&sample, theta, frame_dt_real);
        let newest = match self.buffer.insert(sample) {
            Inserted::Newest => true,
            // The newest tick sent again (an emote's full state, a teleport on the tick of a
            // delta) carries the newest movement state too.
            Inserted::Duplicate => self
                .newest
                .is_some_and(|newest| newest.sample.server_secs == sample.server_secs),
            Inserted::Reordered | Inserted::Stale => false,
        };
        if newest {
            self.newest = Some(received);
        }
        newest
    }

    /// Moves the playhead for a frame `dt_real` long ending at `now_real`, real seconds, as
    /// `playback` says.
    fn advance(
        &mut self,
        now_real: f64,
        dt_real: f64,
        pulse_clock: &ClockFloor,
        playback: &RemotePlayback,
    ) {
        self.follow(playback);
        let Some(newest) = self.newest else { return };
        let clock = if newest.sample.clock_epoch == SENDER_CLOCK_EPOCH {
            &self.sender_clock
        } else {
            pulse_clock
        };
        // Until its clock has a regular delta, the newest state's own offset: a state that is not
        // a delta may be seconds old, and then the avatar holds it until a delta comes.
        let theta = clock
            .theta_for(&newest.sample)
            .unwrap_or(newest.sample.received_secs - newest.sample.server_secs);
        self.step = Some(
            self.delay
                .advance_to(now_real, theta, dt_real, &playback.pace),
        );
        self.stepped_secs = Some(now_real);
    }

    /// Reads the path and the movement state at this frame's playhead, `now` being the frame's
    /// local virtual time and `dt` its virtual length, then drops the samples it no longer needs.
    /// `in_view` tells whether an avatar standing at a position is in the camera's view.
    ///
    /// An avatar whose flight starts in a jump's first state, which its sender sent from the
    /// ground, is in the air, and one whose flight landed stands.
    fn sample(&mut self, dt_real: f64, dt: f64, now: f64, in_view: impl Fn(Vec3) -> bool) {
        let Some(step) = self.step else { return };
        let flies = self
            .run_on()
            .is_some_and(|run_on| run_on.acceleration.is_some());
        self.sampler.hold(self.held);
        self.pose = self
            .sampler
            .sample_on(&self.buffer, &step, dt_real, in_view, self.blocked);
        self.locomotion = self
            .states
            .advance(self.buffer.points(), &step, dt_real.min(dt), now);
        if self.landed {
            self.landed_past = self.states.reached();
        }
        if self.stands() {
            self.locomotion = self.locomotion.map(Locomotion::landed);
        } else if flies {
            self.locomotion = self.locomotion.map(Locomotion::airborne);
        }
        self.buffer.prune(step.t_play - PRUNE_MARGIN_SECS);
    }

    /// Whether the avatar landed past the newest state the playhead reached, and stands there.
    fn stands(&self) -> bool {
        let reached = self.states.reached();
        reached.is_some() && self.landed_past == reached
    }
}

fn new_sampler() -> PoseSampler {
    PoseSampler::new(EdgeMode::default())
}

/// A received state as playback takes it: its sample, and what the debug report reads from the
/// newest one.
#[derive(Clone, Copy)]
struct Received {
    sample: Sample,
    teleport: bool,
    /// The Pulse sequence of the state; 0 for a state without a receipt.
    seq: u32,
}

impl Received {
    /// A Pulse state is timed by its receipt: the server tick, the time the transport read it and
    /// the connection's clock epoch. A state without one is read as a regular delta stamped by its
    /// sender's own clock, received at this frame's real time, on [`SENDER_CLOCK_EPOCH`]. A state
    /// flagged as a teleport snaps whatever its kind. `animated`: the sender plays a movement
    /// animation.
    fn from_event(ev: &PlayerPositionEvent, real: &Time<Real>, animated: bool) -> Self {
        let transform = DclTransformAndParent {
            translation: ev.translation,
            rotation: ev.rotation,
            scale: Vec3::ONE,
            parent: SceneEntityId::WORLD_ORIGIN,
        }
        .to_bevy_transform();
        let (kind, received_secs, clock_epoch, seq) = match ev.receipt {
            Some(receipt) => (
                sample_kind(receipt.kind),
                receipt.received_secs(real),
                receipt.clock_epoch,
                receipt.seq,
            ),
            None => (
                SampleKind::Delta,
                real.elapsed_secs_f64(),
                SENDER_CLOCK_EPOCH,
                0,
            ),
        };
        let yaw = transform
            .rotation
            .normalize_or_identity()
            .to_euler(EulerRot::YXZ)
            .0;
        Self {
            sample: Sample {
                server_secs: ev.timestamp,
                received_secs,
                kind: if ev.teleport {
                    SampleKind::Teleport
                } else {
                    kind
                },
                clock_epoch,
                pose: Pose {
                    position: transform.translation,
                    velocity: Some(ev.velocity),
                    yaw,
                    grounded: ev.grounded.unwrap_or(true),
                    jump_count: ev.jump_count,
                    announced: match ev.move_kind() {
                        Some(MoveKind::Jump) => Announced::Jump,
                        Some(MoveKind::DoubleJump) => Announced::DoubleJump,
                        Some(MoveKind::Glide) => Announced::Glide,
                        _ => Announced::None,
                    },
                    fall: ev.fall,
                    glide_opening: ev.glide_state == GlideState::OpeningProp,
                    movement_blend: Some(ev.movement_blend),
                    full_velocity: animated,
                    half_step: ev.precision,
                },
            },
            teleport: ev.teleport,
            seq,
        }
    }
}

fn sample_kind(kind: PulseSampleKind) -> SampleKind {
    match kind {
        PulseSampleKind::Delta => SampleKind::Delta,
        PulseSampleKind::ResyncReply => SampleKind::ResyncReply,
        PulseSampleKind::Full => SampleKind::Full,
        PulseSampleKind::Teleport => SampleKind::Teleport,
        PulseSampleKind::Join => SampleKind::Join,
        PulseSampleKind::Replay => SampleKind::Replay,
        PulseSampleKind::Change => SampleKind::Change,
    }
}

/// The server-time gaps between one avatar's regular deltas. How often the server sends them
/// (its interest tiers, their ticks and radii) is its own configuration, which nothing received
/// states: the gaps are what the receiver sees of it. Their median, the avatar's delta interval,
/// sets how long a pair is still the regular stream ([`SampleBuffer::set_interval`]) and how
/// long a silence lasts before a probe ([`silence_probe`]).
#[derive(Default)]
struct Cadence {
    previous: Option<f64>,
    /// The last [`CADENCE_GAPS`] gaps, server seconds; `next` is overwritten first.
    gaps: [f64; CADENCE_GAPS],
    next: usize,
    /// Gaps taken in, up to [`CADENCE_GAPS`].
    filled: usize,
}

impl Cadence {
    /// Takes in a state; the gaps are read from the regular deltas alone.
    fn observe(&mut self, sample: &Sample) {
        if sample.kind != SampleKind::Delta {
            return;
        }
        let Some(previous) = self.previous.replace(sample.server_secs) else {
            return;
        };
        let gap = sample.server_secs - previous;
        if gap <= 0.0 {
            self.previous = Some(previous);
            return;
        }
        if gap > CADENCE_GAP_MAX_SECS {
            return;
        }
        self.gaps[self.next] = gap;
        self.next = (self.next + 1) % CADENCE_GAPS;
        self.filled = (self.filled + 1).min(CADENCE_GAPS);
    }

    /// The avatar's delta interval, server seconds: the median of the last [`CADENCE_GAPS`] gaps,
    /// once that many were seen. A loss lengthens a gap, and a delta stamped at its input rather
    /// than at the server's tick shortens one gap and lengthens the next; the median is the
    /// regular gap while fewer than half of them are off it.
    fn interval(&self) -> Option<f64> {
        (self.filled == CADENCE_GAPS).then(|| {
            let mut gaps = self.gaps;
            gaps.sort_by(f64::total_cmp);
            (gaps[CADENCE_GAPS / 2 - 1] + gaps[CADENCE_GAPS / 2]) / 2.0
        })
    }

    /// [`Self::interval`], or [`NOMINAL_INTERVAL_SECS`] until it is measured, and never under
    /// it: the sender spaces its regular states no closer, so a run of shorter gaps is a queue
    /// draining, not the cadence.
    fn interval_or_nominal(&self) -> f64 {
        self.interval()
            .unwrap_or(NOMINAL_INTERVAL_SECS)
            .max(NOMINAL_INTERVAL_SECS)
    }

    /// A new clock: the next gap is measured from its first delta. The gaps seen stay; the
    /// distance to the avatar did not change.
    fn restart(&mut self) {
        self.previous = None;
    }
}

/// Pending scene-driven animation for a foreign player.
///
/// While the Pulse server carries the animation, each update comes with the Pulse state it was
/// made at ([`PlayerPositionEvent::scene_anim`]) and waits in `timed` for the playhead to reach
/// that state: the clip starts with the body where the player started it.
///
/// Otherwise it is fed by [`PlayerSceneAnimEvent`] (which rides
/// LiveKit, separate from the Pulse position stream) and applied in sync with the position packet
/// whose motion it belongs to, so the clip starts/stops with the visible avatar. Ordering/dedup is
/// already done in `global_crdt` (by the sender's sequence), so events arrive here in order.
#[derive(Component, Default)]
struct PendingSceneAnim {
    /// The updates Pulse states brought, in arrival order, each with the server time it plays at.
    timed: VecDeque<(f64, ForeignSceneAnim)>,
    /// The animation awaiting its movement trigger (`None` = clear). Fired in sync with the position
    /// packet whose motion it belongs to: the next packet arms it ([`fire_on_next_movement`]) and the
    /// one after fires it, delaying the clip by ~one packet interval so it lands with the delayed
    /// body rather than ahead of it. As a backstop — a static sender stops sending packets — it
    /// also fires once the playback delay elapses from receipt. `None` once applied.
    pending: Option<Option<SceneDrivenAnimationRequest>>,
    /// Local time the pending anim was received, for the backstop.
    received_at: f64,
    /// Whether the next movement packet should fire `pending` (vs. merely arm it; see `pending`).
    fire_on_next_movement: bool,
    /// Render-only lean from the latest scene-anim event, composed onto the played yaw each frame.
    /// Tracked continuously (not gated on the apply delay like the clip) since it's a pose
    /// overlay, not a transition. `IDENTITY` = upright.
    tilt: Quat,
    /// The lean drawn, following `tilt` with [`TILT_BLEND_SECS`] so a change blends in.
    shown_tilt: Quat,
    /// The player has sent a movement animation: from then on its velocity is read as how the
    /// body moves (see `Pose::full_velocity`).
    animated: bool,
    /// The scene that moves the player: the one whose clip its newest update plays. A sender's
    /// movement clip comes with the movement of the scene in control of its avatar, most often a
    /// portable experience and not the scene on its parcel, and names that scene. `None` while it
    /// plays none.
    moved_by: Option<String>,
    /// The clip put away when the avatar landed past its newest state ([`Self::clip_change`]): what its
    /// sender last said it plays, of the air it is no longer in.
    put_away: Option<SceneDrivenAnimationRequest>,
    /// The avatar stood there last frame.
    stood: bool,
}

impl PendingSceneAnim {
    /// Takes in what an update, on either carrier, says of the player's movement animation.
    fn note(&mut self, anim: Option<&SceneDrivenAnimationRequest>) {
        self.animated |= anim.is_some();
        let scene = anim.map(|anim| anim.scene_hash.as_str());
        if self.moved_by.as_deref() != scene {
            self.moved_by = scene.map(str::to_owned);
        }
    }

    /// Queues the update a Pulse state brought, to play at that state's server time `stamp`.
    /// Updates play in arrival order.
    fn queue(&mut self, stamp: f64, anim: &ForeignSceneAnim) {
        let stamp = self
            .timed
            .back()
            .map_or(stamp, |(last, _)| stamp.max(*last));
        self.timed.push_back((stamp, anim.clone()));
        self.note(anim.anim.as_ref());
    }

    /// A state started a new clock, which the times of the updates still queued mean nothing on:
    /// they play now.
    fn play_queued_now(&mut self) {
        for (stamp, _) in &mut self.timed {
            *stamp = f64::NEG_INFINITY;
        }
    }

    /// The queued updates due by server time `t_play`, as one: the last one's clip, with the
    /// sounds of every one since the last that played no clip and, if it plays the same clip, an
    /// earlier seek it does not replace.
    fn take_due(&mut self, t_play: f64) -> Option<ForeignSceneAnim> {
        let mut due: Option<ForeignSceneAnim> = None;
        while self.timed.front().is_some_and(|(at, _)| *at <= t_play) {
            let (_, mut next) = self.timed.pop_front()?;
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

    /// The clip to change to this frame, if any: `Some(None)` plays none. `due` is what the updates
    /// the playhead reached say, `playing` what plays, and `stands` whether the avatar landed past
    /// its newest state ([`RemoteTimeline::stands`]).
    ///
    /// While it stands there the clip is put away, and the avatar's own clip choice shows it on the
    /// ground, as it shows a sender that plays none. It comes back with the next state, unless
    /// that brings another: its sender says a clip once. Its sounds and its seek were played.
    fn clip_change(
        &mut self,
        due: Option<Option<SceneDrivenAnimationRequest>>,
        playing: Option<&SceneDrivenAnimationRequest>,
        stands: bool,
    ) -> Option<Option<SceneDrivenAnimationRequest>> {
        let stood = std::mem::replace(&mut self.stood, stands);
        if !stands {
            let put_away = self.put_away.take();
            return due.or(put_away.map(Some));
        }
        if due.is_none() && stood {
            return None;
        }
        self.put_away =
            due.unwrap_or_else(|| playing.cloned())
                .map(|clip| SceneDrivenAnimationRequest {
                    seek: None,
                    sounds: Vec::new(),
                    ..clip
                });
        Some(None)
    }

    /// The standalone packet's animation, to play now. It is newer than a clip put away.
    fn fire(&mut self) -> Option<SceneDrivenAnim> {
        let active = self.pending.take()?;
        self.put_away = None;
        Some(SceneDrivenAnim { active })
    }
}

fn ingest_remote_samples(
    mut commands: Commands,
    mut move_events: EventReader<PlayerPositionEvent>,
    mut players: Query<
        (Option<&mut RemoteTimeline>, Option<&mut PendingSceneAnim>),
        With<ForeignAvatar>,
    >,
    mut pulse_clock: ResMut<PulseClock>,
    playback: Res<RemotePlayback>,
    over_pulse: Res<PulseCarriesSceneAnimation>,
    scenes: ParcelScenes,
    real: Res<Time<Real>>,
) {
    let frame_dt_real = real.delta_secs_f64();
    // A state without a receipt comes with the numbers its sender wrote, whatever they are.
    let is_number = |ev: &&PlayerPositionEvent| {
        let at = ev.translation.to_bevy_translation();
        at.is_finite() && ev.velocity.is_finite() && ev.timestamp.is_finite()
    };
    // Avatars first seen this frame: their timeline is inserted at the end, so every state of the
    // frame reaches it.
    let mut first_seen = EntityHashMap::<(RemoteTimeline, PendingSceneAnim)>::default();
    for ev in move_events.read().filter(is_number) {
        let Ok((timeline, mut pending)) = players.get_mut(ev.player) else {
            continue;
        };
        // A Pulse server that does not carry the animation states no clip, which reads as "none
        // plays": the clips then come in the standalone packet ([`PlayerSceneAnimEvent`]), and a
        // Pulse state must not end them.
        let clip = ev.scene_anim.as_ref().filter(|_| over_pulse.0);
        let animated = pending.as_ref().is_some_and(|slot| slot.animated)
            || clip.is_some_and(|clip| clip.anim.is_some());
        let Some(mut timeline) = timeline else {
            let (timeline, pending) = first_seen.entry(ev.player).or_insert_with(|| {
                let mut timeline = RemoteTimeline::new();
                // by the settings' delay rule from its first state
                timeline.follow(&playback);
                (timeline, PendingSceneAnim::default())
            });
            let received = Received::from_event(ev, &real, animated || pending.animated);
            if timeline.starts_new_clock(&received.sample) {
                pending.play_queued_now();
            }
            if let Some(clip) = clip {
                pending.queue(ev.timestamp, clip);
            }
            timeline.ingest(received, frame_dt_real, &mut pulse_clock);
            timeline.measure_flight(pending.moved_by.as_deref(), &scenes);
            continue;
        };
        let received = Received::from_event(ev, &real, animated);
        if let Some(pending) = pending.as_deref_mut() {
            if timeline.starts_new_clock(&received.sample) {
                pending.play_queued_now();
            }
            // Queued whether or not the state is the newest: a clip a late key released comes
            // with a state older than ones already taken in, and keeps its own time.
            if let Some(clip) = clip {
                pending.queue(ev.timestamp, clip);
            }
        }
        let newest = timeline.ingest(received, frame_dt_real, &mut pulse_clock);
        let moved_by = pending.as_deref().and_then(|slot| slot.moved_by.as_deref());
        timeline.measure_flight(moved_by, &scenes);
        if !newest {
            continue;
        }
        // Movement trigger: the first packet after an anim arrives arms it; the next one
        // fires it, in sync with the motion (see `PendingSceneAnim`).
        if let Some(mut pending) = pending {
            if pending.pending.is_some() {
                if pending.fire_on_next_movement {
                    if let Some(anim) = pending.fire() {
                        commands.entity(ev.player).try_insert(anim);
                    }
                } else {
                    pending.fire_on_next_movement = true;
                }
            }
        }
    }
    for (player, (timeline, pending)) in first_seen {
        commands.entity(player).try_insert((
            timeline,
            AvatarDynamicState::default(),
            RemoteGait::default(),
            RemotePace::default(),
            RemoteStance::default(),
            pending,
        ));
    }
}

/// Stash each incoming [`PlayerSceneAnimEvent`] as the player's pending animation, to be applied by
/// the movement trigger (see [`PendingSceneAnim`]). Events arrive in order; if a newer one lands
/// before the previous has fired, the previous is applied first (apply-before-overwrite) so it
/// isn't silently dropped.
fn update_foreign_scene_anim(
    mut commands: Commands,
    mut anim_events: EventReader<PlayerSceneAnimEvent>,
    mut players: Query<&mut PendingSceneAnim>,
    time: Res<Time>,
) {
    let now = time.elapsed_secs_f64();
    for ev in anim_events.read() {
        let tilt = avatar_tilt_quat(ev.tilt.0, ev.tilt.1);
        // The next movement packet arms the clip and the one after fires it (see `PendingSceneAnim`),
        // delaying the anim by ~one packet interval so it lands in sync with the delayed body.
        if let Ok(mut slot) = players.get_mut(ev.player) {
            if let Some(anim) = slot.fire() {
                commands.entity(ev.player).try_insert(anim);
            }
            slot.pending = Some(ev.anim.clone());
            slot.received_at = now;
            slot.fire_on_next_movement = false;
            slot.tilt = tilt;
            slot.note(ev.anim.as_ref());
        } else {
            let mut slot = PendingSceneAnim {
                pending: Some(ev.anim.clone()),
                received_at: now,
                tilt,
                ..default()
            };
            slot.note(ev.anim.as_ref());
            commands.entity(ev.player).try_insert(slot);
        }
    }
}

fn advance_remote_playheads(
    mut timelines: Query<&mut RemoteTimeline>,
    pulse_clock: Res<PulseClock>,
    playback: Res<RemotePlayback>,
    real: Res<Time<Real>>,
) {
    let now_real = real.elapsed_secs_f64();
    let dt_real = real.delta_secs_f64();
    for mut timeline in timelines.iter_mut() {
        timeline.advance(now_real, dt_real, &pulse_clock.floor, &playback);
    }
}

/// The most sweeps [`slide_remote_run_ons`] makes in a frame, over every avatar.
const SWEEPS_PER_FRAME: usize = 5;

/// Moves each remote avatar's run-on past its newest state, but for a flight
/// ([`flight_sweep::sweep_remote_flights`]), through the scenes' colliders, by the rules the
/// local player moves by ([`slide_avatar`]): the avatar is drawn where its capsule gets to. A
/// run-on is first swept whole. One that meets nothing is not swept again, so an avatar costs one
/// sweep for each state it runs past. One that meets something is moved frame by frame as the
/// local player is: from where its capsule got to, by what the run-on has run since, once in each
/// frame it has run [`RESWEEP_DISTANCE`] further, so not once it has halted. What it meets turns
/// that frame's move and not the rest of the run-on. A collider the capsule starts in is not in
/// its way: a position off the wire can be inside the floor its sender stands on.
///
/// A frame makes [`SWEEPS_PER_FRAME`] sweeps at most, for the run-ons that have run furthest
/// since their last sweep: all it has run, for one not swept whole yet. A run-on that waits to
/// be swept whole is drawn with nothing in its way, and one that waits to be moved on is drawn
/// as far off its path as it last was; its next sweep moves it by all it has run since.
fn slide_remote_run_ons(
    mut timelines: Query<(Entity, &mut RemoteTimeline)>,
    mut scenes: Query<(Entity, &mut SceneColliderData)>,
) {
    // How far off the straight run `by` from `from` the capsule ends; `None` when nothing is in
    // its way.
    fn slide(
        scenes: &mut Query<(Entity, &mut SceneColliderData)>,
        from: DVec3,
        by: Vec3,
        started_in: &EntityHashMap<HashSet<ColliderId>>,
    ) -> Option<Vec3> {
        let (end, _, sweeps) = slide_avatar(scenes, from, by.as_dvec3(), 1.0, |scene| {
            started_in.get(&scene).into_iter().flatten().collect()
        });
        (sweeps > 1).then(|| (end - from).as_vec3() - by)
    }
    // The avatars whose run-on waits for a sweep, each with how far it has run since its last.
    let mut waiting = Vec::new();
    for (avatar, timeline) in timelines.iter_mut() {
        let timeline = timeline.into_inner();
        timeline.blocked = Vec3::ZERO;
        let run_on = timeline.run_on();
        let Some(run_on) = run_on.filter(|run_on| run_on.acceleration.is_none()) else {
            continue;
        };
        let Some(swept) = timeline.swept.as_ref().filter(|swept| swept.is_of(&run_on)) else {
            waiting.push((run_on.so_far.length(), avatar));
            continue;
        };
        let Some(blocked) = &swept.blocked else {
            continue;
        };
        let (swept_to, off) = blocked.last.unwrap_or_default();
        timeline.blocked = off;
        let further = run_on.so_far.distance(swept_to);
        if blocked.last.is_none() || further >= RESWEEP_DISTANCE {
            waiting.push((further, avatar));
        }
    }
    waiting.sort_by(|a, b| b.0.total_cmp(&a.0));

    let mut sweeps = SWEEPS_PER_FRAME;
    for (_, avatar) in waiting {
        if sweeps == 0 {
            break;
        }
        let Ok((_, timeline)) = timelines.get_mut(avatar) else {
            continue;
        };
        let timeline = timeline.into_inner();
        let Some(run_on) = timeline.run_on() else {
            continue;
        };
        let from = run_on.from.as_dvec3();
        let swept = match &mut timeline.swept {
            Some(swept) if swept.is_of(&run_on) => swept,
            swept => {
                sweeps -= 1;
                let started_in: EntityHashMap<HashSet<ColliderId>> = scenes
                    .iter_mut()
                    .filter(|(_, colliders)| colliders.reaches_avatar(from))
                    .map(|(scene, mut colliders)| (scene, colliders.avatar_overlaps(from)))
                    .filter(|(_, overlapped)| !overlapped.is_empty())
                    .collect();
                let blocked = slide(&mut scenes, from, run_on.whole, &started_in)
                    .is_some()
                    .then_some(BlockedRunOn {
                        started_in,
                        last: None,
                    });
                swept.insert(SweptRunOn {
                    from: run_on.from,
                    whole: run_on.whole,
                    blocked,
                })
            }
        };
        // One just found to meet something is moved on in the same frame, while the frame has a
        // sweep left for it.
        let Some(blocked) = swept.blocked.as_mut().filter(|_| sweeps > 0) else {
            continue;
        };
        sweeps -= 1;
        let (swept_to, off) = blocked.last.unwrap_or_default();
        let at = from + (swept_to + off).as_dvec3();
        let turned = slide(
            &mut scenes,
            at,
            run_on.so_far - swept_to,
            &blocked.started_in,
        )
        .unwrap_or_default();
        blocked.last = Some((run_on.so_far, off + turned));
        timeline.blocked = off + turned;
    }
}

/// A remote avatar standing at a position is in view when a sphere this far above it, m, of
/// [`AVATAR_RADIUS`], touches the camera's frustum: it holds the body and the nametag.
const AVATAR_MIDDLE: f32 = 1.0;
const AVATAR_RADIUS: f32 = 1.5;

fn sample_remote_poses(
    mut timelines: Query<&mut RemoteTimeline>,
    camera: Query<&Frustum, With<PrimaryCamera>>,
    real: Res<Time<Real>>,
    time: Res<Time>,
) {
    let dt_real = real.delta_secs_f64();
    let dt = time.delta_secs_f64();
    let now = time.elapsed_secs_f64();
    // Last frame's frustum, asked only for a correction past the unseen snap's size. Without one
    // camera everything counts as in view, so nothing snaps for being unseen.
    let frustum = camera.single().ok();
    let in_view = |position: Vec3| {
        frustum.is_none_or(|frustum| {
            let sphere = Sphere {
                center: (position + Vec3::Y * AVATAR_MIDDLE).into(),
                radius: AVATAR_RADIUS,
            };
            frustum.intersects_sphere(&sphere, true)
        })
    };
    for mut timeline in timelines.iter_mut() {
        timeline.sample(dt_real, dt, now, in_view);
    }
}

/// Writes a remote avatar's movement state to its animation state.
///
/// `jump_time` is the take-off of the jump in flight (`-1.0` for none): the animation starts the
/// take-off clip in the frame it is set and the falling loop follows. A falling avatar is one off
/// the ground without a take-off. DoubleJump / Glide select the matching clip; a Jump, or no
/// announced state, clears a previously applied DoubleJump / Glide so the picker reclaims.
fn apply_locomotion(dynamic_state: &mut AvatarDynamicState, locomotion: &Locomotion) {
    dynamic_state.jump_time = locomotion.take_off.unwrap_or(-1.0);
    dynamic_state.ground_height = if locomotion.grounded { 0.0 } else { 1.0 };
    match locomotion.drawn() {
        Announced::DoubleJump => dynamic_state.move_kind = MoveKind::DoubleJump,
        Announced::Glide => dynamic_state.move_kind = MoveKind::Glide,
        Announced::Jump | Announced::None => {
            if matches!(
                dynamic_state.move_kind,
                MoveKind::DoubleJump | MoveKind::Glide
            ) {
                dynamic_state.move_kind = MoveKind::Idle;
            }
        }
    }
}

fn write_remote_poses(
    mut commands: Commands,
    mut avatars: Query<(
        Entity,
        &RemoteTimeline,
        &mut Transform,
        &mut AvatarDynamicState,
        (&mut RemoteGait, &mut RemotePace, &mut RemoteStance),
        Option<&mut PendingSceneAnim>,
        Option<&SceneDrivenAnim>,
    )>,
    time: Res<Time>,
) {
    let now = time.elapsed_secs_f64();
    for (
        foreign_ent,
        timeline,
        mut actual,
        mut dynamic_state,
        (mut gait, mut pace, mut stance),
        mut maybe_pending,
        scene_anim,
    ) in avatars.iter_mut()
    {
        let (Some(pose), Some(locomotion)) = (timeline.pose, timeline.locomotion) else {
            continue;
        };
        // No lower than the world's floor, as the local player is held: a run-on down with no
        // collider in its way stops there.
        actual.translation = pose.position.with_y(pose.position.y.max(0.0));
        // On the ground the legs follow the motion drawn, corrections included. In the air the
        // velocity stays the path's own.
        dynamic_state.velocity = if locomotion.grounded {
            pose.drawn_velocity.with_y(pose.velocity.y)
        } else {
            pose.velocity
        };
        *pace = timeline.pace();
        apply_locomotion(&mut dynamic_state, &locomotion);
        gait.0 = locomotion.movement_blend;
        stance.0 = locomotion.stance();

        // The animation updates the playhead has reached land now, the lean with them.
        if let (Some(pending), Some(step)) = (maybe_pending.as_deref_mut(), timeline.step) {
            let due = pending.take_due(step.t_play).map(|due| {
                pending.tilt = avatar_tilt_quat(due.tilt.0, due.tilt.1);
                due.anim
            });
            let playing = scene_anim.and_then(|anim| anim.active.as_ref());
            if let Some(active) = pending.clip_change(due, playing, timeline.stands()) {
                commands
                    .entity(foreign_ent)
                    .try_insert(SceneDrivenAnim { active });
            }
        }

        // Compose the render-only lean onto the played yaw. The yaw itself is what scenes read
        // through the CRDT transform, so the lean never enters it.
        let tilt = match maybe_pending.as_deref_mut() {
            Some(pending) => {
                let blend = 1.0 - (-time.delta_secs() / TILT_BLEND_SECS).exp();
                pending.shown_tilt = pending.shown_tilt.slerp(pending.tilt, blend);
                pending.shown_tilt
            }
            None => Quat::IDENTITY,
        };
        actual.rotation = Quat::from_rotation_y(pose.yaw) * tilt;

        // Backstop: the movement trigger fires the pending anim in sync with the motion, but a
        // static sender stops sending packets — so once the playback delay elapses from receipt
        // with no trigger, apply it anyway rather than strand it.
        if let Some(mut pending) = maybe_pending {
            let delay = timeline.target_delay();
            if now >= pending.received_at + delay {
                if let Some(anim) = pending.fire() {
                    commands.entity(foreign_ent).try_insert(anim);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{collections::VecDeque, time::Duration};

    use bevy::time::TimeUpdateStrategy;
    use common::structs::EmoteLifecycleEvent;
    use comms::{
        global_crdt::{position_event, SentFall},
        pulse::{from_movement, PulseDecoder, PulseEvent, PulseParcelGrid, PulseReceipt},
    };
    use dcl_component::{
        proto_components::{
            kernel::comms::rfc4::{self, movement::GlideState},
            pulse,
        },
        transform_and_parent::{DclQuat, DclTranslation},
    };
    use scene_runner::update_world::mesh_collider::SharedShape;

    use super::*;
    use crate::animate::{animate, remote_stance::MovementSceneClips};

    /// A 60 Hz frame.
    const FRAME: Duration = Duration::from_micros(16_667);
    /// A 10 Hz frame, for the movement state tests.
    const STEP: Duration = Duration::from_millis(100);
    /// Server clock minus the receiver's real clock, seconds.
    const SERVER_AHEAD: f64 = 1000.0;

    /// The playback systems on clocks that advance `frame` per update, real and virtual alike, with
    /// one remote avatar that has received nothing yet.
    fn app_with_avatar(frame: Duration) -> (App, Entity) {
        let mut app = App::new();
        app.add_plugins(MinimalPlugins)
            .insert_resource(TimeUpdateStrategy::ManualDuration(frame))
            .add_event::<PlayerPositionEvent>()
            .add_event::<PlayerSceneAnimEvent>();
        add_playback_systems(&mut app);
        let avatar = app
            .world_mut()
            .spawn((ForeignAvatar, Transform::default()))
            .id();
        // the clocks read zero until their second update
        app.update();
        (app, avatar)
    }

    /// A grounded state at `x` on the x axis, moving along it at `speed`, without a receipt.
    fn event(avatar: Entity, s: f64, x: f32, speed: f32) -> PlayerPositionEvent {
        PlayerPositionEvent {
            player: avatar,
            timestamp: s,
            translation: DclTranslation::from_bevy_translation(Vec3::new(x, 0.0, 0.0)),
            rotation: DclQuat::default(),
            velocity: Vec3::new(speed, 0.0, 0.0),
            grounded: Some(true),
            jump_count: 0,
            glide_state: GlideState::PropClosed,
            jumping: false,
            fall: SentFall::default(),
            movement_blend: 0.0,
            teleport: false,
            precision: Vec3::ZERO,
            scene_anim: None,
            receipt: None,
        }
    }

    /// `ev` announcing `kind` as a sender does: by its jump count and glider state.
    fn announce(ev: &mut PlayerPositionEvent, kind: Option<MoveKind>) {
        (ev.jump_count, ev.glide_state) = match kind {
            Some(MoveKind::Jump) => (1, GlideState::PropClosed),
            Some(MoveKind::DoubleJump) => (2, GlideState::PropClosed),
            Some(MoveKind::Glide) => (2, GlideState::Gliding),
            _ => (0, GlideState::PropClosed),
        };
    }

    /// `ev` as a Pulse state the transport read `received_secs` into the real clock's elapsed
    /// time, paired with that time.
    fn pulse(
        app: &App,
        mut ev: PlayerPositionEvent,
        kind: PulseSampleKind,
        clock_epoch: u32,
        received_secs: f64,
    ) -> (f64, PlayerPositionEvent) {
        let real = app.world().resource::<Time<Real>>();
        ev.teleport |= kind == PulseSampleKind::Teleport;
        ev.receipt = Some(PulseReceipt {
            kind,
            seq: 0,
            clock_epoch,
            received_at: real.first_update().unwrap() + Duration::from_secs_f64(received_secs),
        });
        (received_secs, ev)
    }

    /// Transport latency of the `k`th delta beyond the fastest, seconds: spread evenly over 0–30
    /// ms in a fixed order.
    fn jitter(k: usize) -> f64 {
        0.030 * (k as f64 * 0.618_034).fract()
    }

    /// Regular deltas of a sender walking along +x at 1 m/s from `x0`, one per 100 ms of server
    /// time from `s0`, on `clock_epoch`; the server clock runs `ahead` of the real one, and each
    /// delta takes 20 ms plus [`jitter`] to reach the transport.
    fn walk(
        app: &App,
        avatar: Entity,
        (s0, x0): (f64, f32),
        count: usize,
        clock_epoch: u32,
        ahead: f64,
    ) -> Vec<(f64, PlayerPositionEvent)> {
        (0..count)
            .map(|k| {
                let s = s0 + 0.1 * k as f64;
                let ev = event(avatar, s, x0 + 0.1 * k as f32, 1.0);
                let received = s - ahead + 0.020 + jitter(k);
                pulse(app, ev, PulseSampleKind::Delta, clock_epoch, received)
            })
            .collect()
    }

    fn feed(mut states: Vec<(f64, PlayerPositionEvent)>) -> VecDeque<(f64, PlayerPositionEvent)> {
        states.sort_by(|a, b| a.0.total_cmp(&b.0));
        states.into()
    }

    /// One frame: the states the transport read by the frame's real time are decoded in it.
    fn frame(app: &mut App, feed: &mut VecDeque<(f64, PlayerPositionEvent)>) {
        let next = real_now(app) + FRAME.as_secs_f64();
        while feed.front().is_some_and(|(r, _)| *r <= next) {
            let (_, ev) = feed.pop_front().unwrap();
            app.world_mut().send_event(ev);
        }
        app.update();
    }

    /// Frames until the avatar's first state was decoded and its timeline exists.
    fn until_first_state(
        app: &mut App,
        avatar: Entity,
        feed: &mut VecDeque<(f64, PlayerPositionEvent)>,
    ) {
        while app.world().get::<RemoteTimeline>(avatar).is_none() {
            frame(app, feed);
        }
    }

    fn real_now(app: &App) -> f64 {
        app.world().resource::<Time<Real>>().elapsed_secs_f64()
    }

    fn timeline(app: &App, avatar: Entity) -> &RemoteTimeline {
        app.world().get::<RemoteTimeline>(avatar).unwrap()
    }

    fn rendered_x(app: &App, avatar: Entity) -> f32 {
        app.world().get::<Transform>(avatar).unwrap().translation.x
    }

    fn t_play(app: &App, avatar: Entity) -> f64 {
        timeline(app, avatar).step.unwrap().t_play
    }

    /// A teleport is shown at its server time, a delay after it arrived, as a cut: the avatar holds
    /// its last walked position until the playhead reaches the teleport and is then at the new
    /// place, never in between. Three metres is short of every distance rule, so only the
    /// teleport's own flag can make the cut.
    #[test]
    fn a_teleport_snaps_when_the_playhead_reaches_it() {
        let (mut app, avatar) = app_with_avatar(FRAME);
        let s0 = SERVER_AHEAD + 0.5;
        let mut states = walk(&app, avatar, (s0, 0.0), 31, 0, SERVER_AHEAD);
        let s_teleport = s0 + 3.1;
        let r_teleport = s_teleport - SERVER_AHEAD + 0.020;
        let teleport = event(avatar, s_teleport, 6.1, 1.0);
        states.push(pulse(
            &app,
            teleport,
            PulseSampleKind::Teleport,
            0,
            r_teleport,
        ));
        states.extend(walk(
            &app,
            avatar,
            (s_teleport + 0.1, 6.2),
            10,
            0,
            SERVER_AHEAD,
        ));
        let mut feed = feed(states);
        until_first_state(&mut app, avatar, &mut feed);

        let mut cut = None;
        let mut seen_arrival = false;
        while real_now(&app) < 5.5 {
            frame(&mut app, &mut feed);
            let (t, x) = (t_play(&app, avatar), rendered_x(&app, avatar));
            let newest = timeline(&app, avatar).newest.unwrap().sample.server_secs;
            if newest == s_teleport && !seen_arrival {
                seen_arrival = true;
                assert!(t < s_teleport, "the teleport played on arrival");
            }
            assert!(
                !(3.05..6.05).contains(&x),
                "the avatar crossed the teleport: x {x} at {t}"
            );
            if t < s_teleport {
                assert!(
                    x < 3.05,
                    "the avatar left before the teleport: x {x} at {t}"
                );
            } else if cut.is_none() {
                cut = Some((t, x));
            }
        }
        assert!(seen_arrival);
        let (t, x) = cut.expect("the playhead never reached the teleport");
        let expected = 6.1 + (t - s_teleport) as f32;
        assert!(
            (x - expected).abs() < 0.02,
            "the frame reaching the teleport draws x {x}, the teleport's path {expected}"
        );
    }

    /// A server whose clock restarts within a connection sends times a long way behind the kept
    /// ones. They start the buffer over and play on their own, instead of sorting in front of
    /// the old clock's states.
    #[test]
    fn a_clock_rollback_of_more_than_a_minute_starts_the_buffer_over() {
        let (mut app, avatar) = app_with_avatar(FRAME);
        let old_ahead = 5000.0;
        let mut states = walk(&app, avatar, (old_ahead + 0.5, 0.0), 20, 0, old_ahead);
        // The old clock's last delta was sent at 2.4 s real; the restarted one counts from 20 s.
        let new_ahead = 20.0 - 2.5;
        let restart = walk(&app, avatar, (20.0, 2.0), 20, 0, new_ahead);
        let first_restarted = restart[0].1.timestamp;
        states.extend(restart);
        let mut feed = feed(states);
        until_first_state(&mut app, avatar, &mut feed);

        let mut restarted = false;
        // while the new clock's walk still arrives
        while real_now(&app) < 4.0 {
            frame(&mut app, &mut feed);
            let timeline = timeline(&app, avatar);
            if timeline.newest.unwrap().sample.server_secs < old_ahead {
                restarted = true;
                let kept: Vec<f64> = timeline.buffer.points().iter().map(|p| p.s).collect();
                assert!(
                    kept.iter().all(|&s| s >= first_restarted),
                    "the old clock's states stayed in the buffer: {kept:?}"
                );
            }
        }
        assert!(restarted);
        let t = t_play(&app, avatar);
        assert!(t < 100.0, "the playhead stayed on the old clock: {t}");
        let expected = 2.0 + (t - first_restarted) as f32;
        let x = rendered_x(&app, avatar);
        assert!(
            (x - expected).abs() < 0.05,
            "the avatar does not play the new clock's walk: x {x}, expected {expected}"
        );
    }

    /// A sender that stops sends nothing until it moves again. Five seconds of that silence are not
    /// a slow network: the delay stays where the walk left it, the avatar stands without drifting,
    /// and the walk resumes without the playhead jumping.
    #[test]
    fn five_seconds_of_silence_leave_the_delay_where_it_was() {
        let (mut app, avatar) = app_with_avatar(FRAME);
        let s0 = SERVER_AHEAD + 0.5;
        let mut states = walk(&app, avatar, (s0, 0.0), 40, 0, SERVER_AHEAD);
        let s_stop = s0 + 4.0;
        let r_stop = s_stop - SERVER_AHEAD + 0.020 + jitter(40);
        let stop = event(avatar, s_stop, 3.95, 0.0);
        states.push(pulse(&app, stop, PulseSampleKind::Delta, 0, r_stop));
        let s_resume = s_stop + 5.0;
        let r_resume = s_resume - SERVER_AHEAD;
        states.extend(walk(&app, avatar, (s_resume, 4.0), 15, 0, SERVER_AHEAD));
        let mut feed = feed(states);
        until_first_state(&mut app, avatar, &mut feed);

        let mut before_silence = None;
        let mut standing_at = None;
        while real_now(&app) < r_resume + 1.5 {
            frame(&mut app, &mut feed);
            let now = real_now(&app);
            let timeline = timeline(&app, avatar);
            let step = timeline.step.unwrap();
            if now > 1.0 {
                assert!(!step.hard_reset, "the playhead jumped at {now}");
            }
            let delay = timeline.delay.target_delay();
            // until the second delta after the silence measures a pair again
            if now >= r_stop + 0.05 && now < r_resume + 0.1 {
                let before = *before_silence.get_or_insert(delay);
                assert_eq!(delay, before, "the delay moved in the silence, at {now}");
            }
            if step.t_play > s_stop + 0.3 && step.t_play < s_resume - 0.2 {
                let x = rendered_x(&app, avatar);
                let standing = *standing_at.get_or_insert(x);
                assert!(
                    (x - standing).abs() < 1e-4,
                    "the avatar drifted to {x} from {standing}"
                );
            }
        }
        let before = before_silence.expect("the silence was not reached");
        assert!(standing_at.is_some());
        let delay = timeline(&app, avatar).delay.target_delay();
        assert!(
            (delay - before).abs() < 0.010,
            "the walk after the silence moved the delay from {before} to {delay}"
        );
    }

    /// A reconnect brings a new clock: the rejoin snapshot and a delta on it can be decoded in the
    /// same frame. The avatar is placed at the snapshot in that frame, not eased there from where
    /// the old connection left it, however short the distance.
    #[test]
    fn reconnect_snapshot_snaps_even_with_a_delta_in_the_same_frame() {
        let (mut app, avatar) = app_with_avatar(FRAME);
        let mut walked = feed(walk(
            &app,
            avatar,
            (SERVER_AHEAD + 0.5, 0.0),
            10,
            0,
            SERVER_AHEAD,
        ));
        while real_now(&app) < 2.0 {
            frame(&mut app, &mut walked);
        }
        // where the old connection left it, past its last delta by at most the extrapolation
        let x_before = rendered_x(&app, avatar);
        assert!((0.85..1.15).contains(&x_before), "{x_before}");

        let now = real_now(&app) + 0.001;
        let mut rejoin = event(avatar, 144.5, 2.0, 1.0);
        rejoin.teleport = true;
        let rejoin = pulse(&app, rejoin, PulseSampleKind::Join, 1, now);
        let delta = event(avatar, 144.6, 2.1, 1.0);
        let delta = pulse(&app, delta, PulseSampleKind::Delta, 1, now);
        let mut reconnect = feed(vec![rejoin, delta]);
        frame(&mut app, &mut reconnect);
        assert!(reconnect.is_empty());

        let timeline = timeline(&app, avatar);
        assert_eq!(timeline.newest.unwrap().sample.server_secs, 144.6);
        let x = rendered_x(&app, avatar);
        assert!(
            (x - 2.0).abs() < 0.02,
            "the rejoined avatar is drawn at x {x}, its snapshot is at 2"
        );
    }

    /// States without a Pulse receipt play on their sender's own clock, received at the frame's
    /// real time: the avatar walks without stepping back, a short delay behind the newest state.
    #[test]
    fn states_without_a_receipt_play_on_the_senders_clock() {
        let (mut app, avatar) = app_with_avatar(FRAME);
        let sender_clock = 7.0;
        let mut feed = feed(
            (0..20)
                .map(|k| {
                    let received = 0.1 * k as f64 + 0.05;
                    let s = sender_clock + 0.1 * k as f64;
                    (received, event(avatar, s, 0.1 * k as f32, 1.0))
                })
                .collect(),
        );
        let mut previous = None;
        while real_now(&app) < 1.95 {
            frame(&mut app, &mut feed);
            let x = rendered_x(&app, avatar);
            if let Some(previous) = previous {
                assert!(
                    x >= previous - 1e-4,
                    "the avatar stepped back from {previous} to {x}"
                );
            }
            previous = Some(x);
        }
        let newest = timeline(&app, avatar).newest.unwrap().sample;
        assert_eq!(newest.clock_epoch, SENDER_CLOCK_EPOCH);
        let lag = newest.pose.position.x - rendered_x(&app, avatar);
        assert!(
            (0.05..0.3).contains(&lag),
            "the avatar trails the newest state by {lag} m"
        );
    }

    /// A reconnect whose first state is a plain delta, not a teleport, on a server whose clock
    /// runs where the old one did: the avatar eases from where the old connection left it to the
    /// new state instead of jumping there, even when the new path's buffer has seen as few
    /// changes as the old one. The playhead does not jump either.
    #[test]
    fn a_new_clock_epoch_without_a_teleport_eases_the_avatar_over() {
        let (mut app, avatar) = app_with_avatar(FRAME);
        let standing = event(avatar, SERVER_AHEAD + 0.5, 0.0, 0.0);
        let mut first = feed(vec![pulse(&app, standing, PulseSampleKind::Delta, 0, 0.52)]);
        while real_now(&app) < 1.5 {
            frame(&mut app, &mut first);
        }
        assert!(rendered_x(&app, avatar).abs() < 1e-4);
        let revision = timeline(&app, avatar).buffer.revision();

        let r = real_now(&app) + 0.001;
        let moved = event(avatar, r + SERVER_AHEAD - 0.020, 0.5, 0.0);
        let mut second = feed(vec![pulse(&app, moved, PulseSampleKind::Delta, 1, r)]);
        let mut previous = rendered_x(&app, avatar);
        while real_now(&app) < 3.0 {
            frame(&mut app, &mut second);
            let timeline = timeline(&app, avatar);
            assert!(!timeline.step.unwrap().hard_reset);
            assert!(timeline.buffer.revision() > revision);
            let x = rendered_x(&app, avatar);
            assert!(
                (x - previous).abs() < 0.1,
                "the avatar jumped from {previous} to {x}"
            );
            previous = x;
        }
        assert!(second.is_empty());
        assert_eq!(timeline(&app, avatar).newest.unwrap().sample.clock_epoch, 1);
        assert!(
            (previous - 0.5).abs() < 0.01,
            "the avatar stays at {previous}"
        );
    }

    /// Pulse stamps every avatar with one clock. An avatar first heard in a session whose clock
    /// floor has settled plays on that floor from its first state, not on the offset of its own
    /// first delta, which waited longer than the fastest.
    #[test]
    fn an_avatar_first_heard_in_a_settled_session_starts_on_its_offset() {
        let (mut app, walker) = app_with_avatar(FRAME);
        let newcomer = app
            .world_mut()
            .spawn((ForeignAvatar, Transform::default()))
            .id();
        let mut states = walk(&app, walker, (SERVER_AHEAD + 0.5, 0.0), 30, 0, SERVER_AHEAD);
        // 80 ms slower than the fastest delivery.
        let r_first = 2.5;
        let s_first = r_first + SERVER_AHEAD - 0.020 - 0.080;
        let first = event(newcomer, s_first, 5.0, 1.0);
        states.push(pulse(&app, first, PulseSampleKind::Delta, 0, r_first));
        let mut feed = feed(states);
        until_first_state(&mut app, newcomer, &mut feed);

        let settled = app.world().resource::<PulseClock>().floor.theta().unwrap();
        assert!((settled - (0.020 - SERVER_AHEAD)).abs() < 1e-6, "{settled}");
        let timeline = timeline(&app, newcomer);
        let step = timeline.step.unwrap();
        assert!(step.hard_reset);
        let theta = real_now(&app) - step.t_play - timeline.delay.target_delay();
        assert!(
            (theta - settled).abs() < 1e-6,
            "the newcomer plays on the offset {theta}, the session's is {settled}"
        );
    }

    /// A jump from height 0 at `launch`, under `pull`, on the walker's clock: the ground it leaves,
    /// then `count` states in the air, 100 ms apart.
    fn jumper(
        app: &App,
        avatar: Entity,
        (from, launch, pull): (f64, Vec3, Vec3),
        count: usize,
    ) -> Vec<(f64, PlayerPositionEvent)> {
        (0..=count)
            .map(|k| {
                let t = 0.1 * k as f32;
                let s = from + 0.1 * k as f64;
                let at = launch * t + 0.5 * pull * t * t;
                let mut ev = event(avatar, s, 0.0, 0.0);
                ev.translation = DclTranslation::from_bevy_translation(at);
                if k > 0 {
                    ev.velocity = launch + pull * t;
                    ev.grounded = Some(false);
                    announce(&mut ev, Some(MoveKind::Jump));
                }
                let received = s - SERVER_AHEAD + 0.020;
                pulse(app, ev, PulseSampleKind::Delta, 0, received)
            })
            .collect()
    }

    /// Plays `states` until `until` on the real clock: where the avatar is drawn each frame past
    /// `since`.
    fn drawn_through(
        app: &mut App,
        avatar: Entity,
        states: Vec<(f64, PlayerPositionEvent)>,
        since: f64,
        until: f64,
    ) -> Vec<Vec3> {
        let mut feed = feed(states);
        until_first_state(app, avatar, &mut feed);
        let mut drawn = Vec::new();
        while real_now(app) < until {
            frame(app, &mut feed);
            if real_now(app) >= since {
                drawn.push(app.world().get::<Transform>(avatar).unwrap().translation);
            }
        }
        drawn
    }

    const LAUNCH: Vec3 = Vec3::new(3.0, 8.9, 0.0);
    const PULL: Vec3 = Vec3::new(0.0, -20.0, 0.0);
    /// A floor whose top is at height 0, thick and wide.
    const FLOOR: (Vec3, Vec3) = (Vec3::new(0.0, -1.0, 0.0), Vec3::new(40.0, 1.0, 40.0));

    /// A jump whose states stop while it rises comes down in the time a jump takes, lands on the
    /// floor and stands there: no frame moves it further than its fall does. The sender's states,
    /// when they come again from further on, move it there without a jump.
    #[test]
    fn a_jump_cut_in_the_air_lands_on_the_floor() {
        let (mut app, avatar) = app_among(&[FLOOR]);
        let mut states = jumper(&app, avatar, (WALKER_FROM, LAUNCH, PULL), 3);
        for k in 0..20 {
            let s = WALKER_FROM + 2.0 + 0.1 * f64::from(k);
            let ev = event(avatar, s, 5.0, 0.0);
            let received = s - SERVER_AHEAD + 0.020;
            states.push(pulse(&app, ev, PulseSampleKind::Delta, 0, received));
        }
        // the last state in the air is read at 1.32, and the jump would last until 1.89
        let mut feed = feed(states);
        until_first_state(&mut app, avatar, &mut feed);
        let place = |app: &App| app.world().get::<Transform>(avatar).unwrap().translation;
        let mut before = place(&app);
        let (mut top, mut landed_at) = (0.0f32, None);
        while real_now(&app) < 4.8 {
            frame(&mut app, &mut feed);
            let at = place(&app);
            assert!(at.y > -0.01, "under the floor: {at}");
            // the fall ends at 9.4 m/s, across and down together, played at up to 1.25 times
            let step = at.distance(before);
            assert!(
                step < 12.0 / 60.0,
                "{step} m in a frame at {}",
                real_now(&app)
            );
            top = top.max(at.y);
            if landed_at.is_some() {
                let state = app.world().get::<AvatarDynamicState>(avatar).unwrap();
                assert!(
                    state.ground_height == 0.0 || real_now(&app) < 2.6,
                    "off it again"
                );
            }
            if at.y < 0.01 && top > 1.0 && landed_at.is_none() {
                landed_at = Some(real_now(&app));
            }
            if (2.6..2.9).contains(&real_now(&app)) {
                assert!(at.distance(before) < 1e-4, "it slides on: {at}");
                let state = app.world().get::<AvatarDynamicState>(avatar).unwrap();
                assert_eq!((state.ground_height, state.jump_time), (0.0, -1.0));
                assert!(state.velocity.length() < 0.01, "{}", state.velocity);
            }
            before = at;
        }
        assert!((1.7..2.1).contains(&top), "its top was {top} m");
        let landed_at = landed_at.expect("it lands");
        assert!(landed_at < 2.5, "it landed at {landed_at}");
        assert!(before.distance(Vec3::X * 5.0) < 0.02, "ends at {before}");
    }

    /// Nothing says which way is down: a jump toward a ceiling the scene pulls to ends on it.
    #[test]
    fn a_flight_ends_on_the_side_it_accelerates_to() {
        let ceiling = (Vec3::new(0.0, 8.0, 0.0), Vec3::new(40.0, 1.0, 40.0));
        let (mut app, avatar) = app_among(&[ceiling]);
        let up = (WALKER_FROM, Vec3::new(3.0, 1.0, 0.0), -PULL);
        let states = jumper(&app, avatar, up, 3);
        let drawn = drawn_through(&mut app, avatar, states, 3.0, 3.2);
        // its underside at 7 m, the avatar 2 m tall
        assert!((drawn[0].y - 5.0).abs() < 0.01, "{}", drawn[0]);
        assert!(drawn.iter().all(|at| at.distance(drawn[0]) < 1e-4));
    }

    /// A jump into a wall comes down along it: a wall does not hold what falls past it.
    #[test]
    fn a_jump_cut_at_a_wall_lands_beside_it() {
        let wall = (Vec3::new(2.0, 0.0, 0.0), Vec3::new(0.5, 10.0, 10.0));
        let (mut app, avatar) = app_among(&[FLOOR, wall]);
        let states = jumper(&app, avatar, (WALKER_FROM, LAUNCH, PULL), 3);
        let drawn = drawn_through(&mut app, avatar, states, 3.0, 3.2);
        let beside = 1.5 - common::dynamics::PLAYER_COLLIDER_RADIUS;
        assert!(drawn[0].distance(Vec3::X * beside) < 0.01, "{}", drawn[0]);
    }

    /// A flight at an even speed goes on as it went: to a collider in its way, or for its time.
    #[test]
    fn an_even_flight_goes_on_to_a_collider_or_for_its_time() {
        let far = |boxes: &[(Vec3, Vec3)]| {
            let (mut app, avatar) = app_among(boxes);
            let mut states = jumper(&app, avatar, (WALKER_FROM, Vec3::X * 4.0, Vec3::ZERO), 3);
            for (_, ev) in &mut states {
                let at = ev.translation.to_bevy_translation() + Vec3::Y * 20.0;
                ev.translation = DclTranslation::from_bevy_translation(at);
            }
            *drawn_through(&mut app, avatar, states, 4.5, 4.6)
                .last()
                .unwrap()
        };
        let free = far(&[]);
        assert!((free.x - (1.2 + 4.0 * 1.6)).abs() < 0.05, "{free}");
        assert!((free.y - 20.0).abs() < 1e-3, "{free}");
        let stopped = far(&[(Vec3::new(5.0, 20.0, 0.0), Vec3::new(0.5, 5.0, 5.0))]);
        let reach = 4.5 - common::dynamics::PLAYER_COLLIDER_RADIUS;
        assert!((stopped.x - reach).abs() < 0.01, "{stopped}");
    }

    /// Has the first of `states` say that the player's movement clip is one of `scene`'s, or that
    /// it plays none, as the Pulse server carries it.
    fn moved_by(app: &mut App, states: &mut [(f64, PlayerPositionEvent)], scene: Option<&str>) {
        app.insert_resource(PulseCarriesSceneAnimation(true));
        states[0].1.scene_anim = Some(ForeignSceneAnim {
            anim: scene.map(|hash| SceneDrivenAnimationRequest {
                scene_hash: hash.to_owned(),
                ..Default::default()
            }),
            tilt: (0.0, 0.0),
        });
    }

    /// Puts every state's parcel in the scene `hash`, whose colliders are `solid` here, or not.
    fn put_in_scene(app: &mut App, hash: &str, solid: bool) {
        let mut scenes = app
            .world_mut()
            .query_filtered::<Entity, With<SceneColliderData>>();
        let scene = scenes.iter(app.world()).next().expect("a scene");
        let mut pointers = ScenePointers::default();
        let mut live = LiveScenes::default();
        for parcel in scene_runner::ring_parcels(IVec2::ZERO, 2) {
            let on_parcel = scene_runner::initialize_scene::PointerResult::Exists {
                hash: hash.to_owned(),
                urn: None,
            };
            pointers.insert(parcel, on_parcel);
        }
        if solid {
            live.scenes.insert(hash.to_owned(), scene);
        }
        app.insert_resource(pointers);
        app.insert_resource(live);
    }

    /// A jump cut right after its take-off, before a pair of states shows how it accelerates,
    /// lands as this avatar's jump before it showed, while one scene moves it through both,
    /// whatever scene is on the parcel. Moved by another scene, or by one that is not known, it
    /// runs on a little and waits.
    #[test]
    fn a_jump_cut_at_its_take_off_lands_as_the_avatar_s_earlier_one_under_that_movement() {
        let ends_at = |first: Option<&str>, second: Option<&str>| {
            let (mut app, avatar) = app_among(&[FLOOR]);
            let up = Vec3::Y * 8.9;
            put_in_scene(&mut app, "a parcel", true);
            let mut whole = jumper(&app, avatar, (WALKER_FROM, up, PULL), 8);
            moved_by(&mut app, &mut whole, first);
            drawn_through(&mut app, avatar, whole, 0.0, 2.0);
            put_in_scene(&mut app, "another parcel", true);
            let mut cut = jumper(&app, avatar, (WALKER_FROM + 1.0, up, PULL), 1);
            moved_by(&mut app, &mut cut, second);
            drawn_through(&mut app, avatar, cut, 4.0, 4.1)[0].y
        };
        let movement = Some("a movement scene");
        assert!(ends_at(movement, movement).abs() < 0.01);
        assert!(ends_at(movement, Some("another movement scene")) > 0.5);
        assert!(ends_at(movement, None) > 0.5);
        assert!(ends_at(None, None) > 0.5);
    }

    /// A jump as the client sends it, on the run at `across` m/s from x `from_x` at server time
    /// `from`: 0.1 s of ground, then its first state, 0.14 m up at 8.6 m/s and still on the ground,
    /// then the states in the air, and last the landing, where it stops. It rises at 20 m/s² and
    /// falls at 10. The clip of `scene` changes with the states, and is said once for each change.
    fn sent_jump(
        app: &App,
        avatar: Entity,
        (from, from_x): (f64, f32),
        across: f32,
        scene: &str,
    ) -> Vec<(f64, PlayerPositionEvent)> {
        let (rise, top) = (0.43, 0.14 + 0.5 * 8.6 * 0.43);
        (0..=12)
            .map(|k| {
                let s = from + 0.1 * f64::from(k);
                let mut ev = event(avatar, s, from_x + across * 0.1 * k as f32, across);
                let t = 0.1 * (k as f32 - 1.0);
                let (height, speed) = if t < rise {
                    (0.14 + 8.6 * t - 10.0 * t * t, 8.6 - 20.0 * t)
                } else {
                    let fallen = t - rise;
                    (top - 5.0 * fallen * fallen, -10.0 * fallen)
                };
                if (1..12).contains(&k) {
                    ev.translation.0[1] = height;
                    ev.velocity.y = speed;
                    ev.grounded = Some(k == 1);
                    announce(&mut ev, Some(MoveKind::Jump));
                } else if k == 12 {
                    ev.velocity = Vec3::ZERO;
                }
                let clip = match k {
                    0 => Some("run"),
                    1 => Some("jump start"),
                    12 => Some("jump end"),
                    _ => None,
                };
                ev.scene_anim = clip.map(|urn| ForeignSceneAnim {
                    anim: Some(SceneDrivenAnimationRequest {
                        urn: urn.to_owned(),
                        scene_hash: scene.to_owned(),
                        ..Default::default()
                    }),
                    tilt: (0.0, 0.0),
                });
                let received = s - SERVER_AHEAD + 0.020;
                pulse(app, ev, PulseSampleKind::Delta, 0, received)
            })
            .collect()
    }

    /// A jump of which only the first state arrives, the one its sender sends from the ground at
    /// the speed it leaves at, rises to its top, comes down and stands: in the air on its way, and
    /// then without the clip it took off with. That clip is back with the next state, until one
    /// brings another.
    #[test]
    fn a_jump_cut_at_its_first_state_lands_and_stands() {
        for across in [0.0, 8.0] {
            let (mut app, avatar) = app_among(&[FLOOR]);
            app.insert_resource(PulseCarriesSceneAnimation(true));
            put_in_scene(&mut app, "a parcel", true);
            let movement = "a movement scene";
            let whole = sent_jump(&app, avatar, (WALKER_FROM, 0.0), across, movement);
            drawn_through(&mut app, avatar, whole, 0.0, 2.9);
            assert_eq!(playing(&app, avatar).as_deref(), Some("jump end"));

            let (from, from_x) = (WALKER_FROM + 2.0, 1.2 * across);
            let mut cut = sent_jump(&app, avatar, (from, from_x), across, movement);
            cut.truncate(2);
            let mut states = feed(cut);
            let mut top = 0.0f32;
            while real_now(&app) < 5.0 {
                frame(&mut app, &mut states);
                let height = app.world().get::<Transform>(avatar).unwrap().translation.y;
                let state = app.world().get::<AvatarDynamicState>(avatar).unwrap();
                if height > 0.3 {
                    assert!(state.ground_height > 0.0, "it stands {height} m up");
                    assert_eq!(playing(&app, avatar).as_deref(), Some("jump start"));
                }
                top = top.max(height);
            }
            assert!(
                (1.8..2.2).contains(&top),
                "at {across}: its top was {top} m"
            );
            let at = app.world().get::<Transform>(avatar).unwrap().translation;
            assert!(at.y.abs() < 0.01, "at {across}: {at}");
            let state = app.world().get::<AvatarDynamicState>(avatar).unwrap();
            assert_eq!((state.ground_height, state.jump_time), (0.0, -1.0));
            assert_eq!(state.velocity, Vec3::ZERO);
            assert_eq!(playing(&app, avatar), None);

            // the first state after the outage names no clip, and the second another
            let mut again: Vec<_> = (0..2)
                .map(|k| {
                    let s = WALKER_FROM + 4.2 + 0.4 * f64::from(k);
                    let ev = event(avatar, s, at.x, 0.0);
                    let received = s - SERVER_AHEAD + 0.020;
                    pulse(&app, ev, PulseSampleKind::Delta, 0, received)
                })
                .collect();
            again[1].1.scene_anim = Some(clip("idle"));
            let seconds: Vec<f64> = again.iter().map(|(_, ev)| ev.timestamp).collect();
            let mut states = feed(again);
            while real_now(&app) < 6.5 {
                frame(&mut app, &mut states);
                let expected = match t_play(&app, avatar) {
                    t if t < seconds[0] => None,
                    t if t < seconds[1] => Some("jump start"),
                    _ => Some("idle"),
                };
                assert_eq!(playing(&app, avatar).as_deref(), expected);
            }
            assert_eq!(playing(&app, avatar).as_deref(), Some("idle"));
        }
    }

    /// The height of a jump that the scene slows at 40 m/s² on its rise and pulls down at 10, as
    /// the default movement scene does a tapped one, and its speed up, `t` seconds after its
    /// take-off. It is 1 m high and lasts [`TAP_JUMP_SECS`].
    fn tap_jump(t: f32) -> (f32, f32) {
        let rise = (2.0f32 / 40.0).sqrt();
        if t < rise {
            let launch = 40.0 * rise;
            (launch * t - 20.0 * t * t, launch - 40.0 * t)
        } else {
            let fallen = t - rise;
            (1.0 - 5.0 * fallen * fallen, -10.0 * fallen)
        }
    }

    const TAP_JUMP_SECS: f64 = 0.6708;

    /// A jump cut on its rise, with a pair of states in the air or with one state, rises on and
    /// falls as the avatar's jump before it did, each at its own acceleration: it is drawn where
    /// the player is and lands when the player does.
    #[test]
    fn a_jump_cut_on_its_rise_falls_as_the_one_before_it() {
        for cut_after in [1, 2] {
            let (mut app, avatar) = app_among(&[FLOOR]);
            let tapped = |app: &App, from: f64, count: usize| -> Vec<_> {
                (0..=count)
                    .map(|k| {
                        let s = from + 0.1 * k as f64;
                        let mut ev = event(avatar, s, 0.0, 0.0);
                        if k > 0 {
                            let (height, speed) = tap_jump(0.1 * k as f32);
                            let at = Vec3::Y * height;
                            ev.translation = DclTranslation::from_bevy_translation(at);
                            ev.velocity = Vec3::Y * speed;
                            ev.grounded = Some(false);
                            announce(&mut ev, Some(MoveKind::Jump));
                        }
                        let received = s - SERVER_AHEAD + 0.020;
                        pulse(app, ev, PulseSampleKind::Delta, 0, received)
                    })
                    .collect()
            };
            let mut whole = tapped(&app, WALKER_FROM, 6);
            moved_by(&mut app, &mut whole, Some("a movement scene"));
            drawn_through(&mut app, avatar, whole, 0.0, 1.95);

            let from = WALKER_FROM + 1.0;
            let mut cut = feed(tapped(&app, from, cut_after));
            let mut landed_at = None;
            while real_now(&app) < 3.5 {
                frame(&mut app, &mut cut);
                let flown = t_play(&app, avatar) - from;
                let height = app.world().get::<Transform>(avatar).unwrap().translation.y;
                // the last leg before the floor is drawn straight
                if (0.1 * cut_after as f64..0.5).contains(&flown) {
                    let (truth, _) = tap_jump(flown as f32);
                    assert!(
                        (height - truth).abs() < 0.1,
                        "cut after {cut_after}: {height} m at {flown} s, not {truth}"
                    );
                }
                if flown > 0.3 && height < 0.01 {
                    landed_at.get_or_insert(flown);
                }
            }
            let landed_at = landed_at.expect("it lands");
            assert!(
                (landed_at - TAP_JUMP_SECS).abs() < 0.16,
                "cut after {cut_after}: it lands at {landed_at} s"
            );
        }
    }

    /// Over a scene whose colliders are not here nothing would stop a flight at the floor that is
    /// seen, so the avatar runs on a little and waits.
    #[test]
    fn a_jump_over_a_scene_without_its_colliders_does_not_fly_on() {
        let ends_at = |solid| {
            let (mut app, avatar) = app_among(&[FLOOR]);
            put_in_scene(&mut app, "a scene", solid);
            let states = jumper(&app, avatar, (WALKER_FROM, LAUNCH, PULL), 3);
            drawn_through(&mut app, avatar, states, 3.0, 3.1)[0].y
        };
        assert!(ends_at(true).abs() < 0.01);
        assert!(ends_at(false) > 1.0);
    }

    /// Over the raised ground of an empty parcel a flight goes on only where the ground's collider
    /// reaches, which is around the local player: elsewhere it would fall through a hill that is
    /// seen.
    #[test]
    fn a_jump_over_empty_ground_flies_on_where_its_collider_reaches() {
        let hill = (Vec3::new(0.0, 4.0, 0.0), Vec3::new(40.0, 1.0, 40.0));
        let ends_at = |reach: Option<f32>| {
            // past its reach the hill is seen and has no collider
            let boxes = if reach == Some(32.0) {
                vec![hill]
            } else {
                vec![]
            };
            let (mut app, avatar) = app_among(&boxes);
            let mut pointers = ScenePointers::default();
            // a realm with one scene, away from the jump: its other parcels are empty
            let scene = scene_runner::initialize_scene::PointerResult::Exists {
                hash: "a scene".to_owned(),
                urn: None,
            };
            pointers.insert(IVec2::splat(9), scene);
            app.insert_resource(pointers);
            app.world_mut().spawn(GlobalGroundCollider {
                extent: reach.map(|reach| (Vec2::splat(reach - 64.0), Vec2::splat(reach))),
            });
            let mut states = jumper(&app, avatar, (WALKER_FROM, LAUNCH, PULL), 3);
            for (_, ev) in &mut states {
                let at = ev.translation.to_bevy_translation() + Vec3::Y * 5.0;
                ev.translation = DclTranslation::from_bevy_translation(at);
            }
            drawn_through(&mut app, avatar, states, 3.0, 3.1)[0].y
        };
        assert!((ends_at(Some(32.0)) - 5.0).abs() < 0.01);
        assert!(ends_at(Some(-32.0)) > 6.0);
        assert!(ends_at(None) > 6.0);
    }

    /// A flight that leaves for a parcel whose scene has no colliders here ends before it goes far
    /// into it: what is seen there would not stop it.
    #[test]
    fn a_flight_ends_where_the_colliders_do() {
        let ends_at = |solid_beyond: bool| {
            let (mut app, avatar) = app_among(&[]);
            put_in_scene(&mut app, "a scene", true);
            if !solid_beyond {
                let beyond = scene_runner::initialize_scene::PointerResult::Exists {
                    hash: "far".to_owned(),
                    urn: None,
                };
                let mut pointers = app.world_mut().resource_mut::<ScenePointers>();
                for y in -2..=2 {
                    pointers.insert(IVec2::new(1, y), beyond.clone());
                }
            }
            let mut states = jumper(&app, avatar, (WALKER_FROM, Vec3::X * 10.0, Vec3::ZERO), 4);
            for (_, ev) in &mut states {
                let at = ev.translation.to_bevy_translation() + Vec3::new(8.0, 20.0, 0.0);
                ev.translation = DclTranslation::from_bevy_translation(at);
            }
            drawn_through(&mut app, avatar, states, 4.5, 4.6)[0].x
        };
        // from x 12 at 10 m/s for 1.6 s, and the next parcel begins at 16
        assert!((ends_at(true) - 28.0).abs() < 0.1);
        let ended = ends_at(false);
        assert!((14.0..=16.0).contains(&ended), "{ended}");
    }

    /// A player that steers into a wall harder than it falls still comes down along it: its
    /// earlier jump showed which way the scene pulls.
    #[test]
    fn a_jump_steered_into_a_wall_is_not_held_by_it() {
        let wall = (Vec3::new(2.0, 0.0, 0.0), Vec3::new(0.5, 10.0, 10.0));
        let (mut app, avatar) = app_among(&[FLOOR, wall]);
        let straight = Vec3::Y * 8.9;
        let mut first = jumper(&app, avatar, (WALKER_FROM, straight, PULL), 8);
        moved_by(&mut app, &mut first, Some("a movement scene"));
        drawn_through(&mut app, avatar, first, 0.0, 2.0);
        let steered = (
            WALKER_FROM + 1.0,
            Vec3::new(0.5, 6.0, 0.0),
            Vec3::new(15.0, -10.0, 0.0),
        );
        let states = jumper(&app, avatar, steered, 3);
        let drawn = drawn_through(&mut app, avatar, states, 4.5, 4.6);
        let beside = 1.5 - common::dynamics::PLAYER_COLLIDER_RADIUS;
        assert!(drawn[0].distance(Vec3::X * beside) < 0.01, "{}", drawn[0]);
    }

    /// A last state a little inside a raised floor does not send the flight through it, whether
    /// it falls or sinks evenly.
    #[test]
    fn a_flight_that_starts_in_a_raised_floor_stands_on_it() {
        let raised = (Vec3::new(0.0, 2.0, 0.0), Vec3::new(40.0, 1.0, 40.0));
        for (launch, pull) in [(Vec3::NEG_Y * 2.0, PULL), (Vec3::NEG_Y, Vec3::ZERO)] {
            let (mut app, avatar) = app_among(&[raised]);
            let mut states = jumper(&app, avatar, (WALKER_FROM, launch, pull), 3);
            let last = states[3].1.translation.to_bevy_translation();
            for (_, ev) in &mut states {
                let at = ev.translation.to_bevy_translation() - last + Vec3::Y * 2.99;
                ev.translation = DclTranslation::from_bevy_translation(at);
            }
            let drawn = drawn_through(&mut app, avatar, states, 3.0, 3.1);
            assert!((drawn[0].y - 3.0).abs() < 0.01, "{}", drawn[0]);
        }
    }

    /// A last state a little inside a wall does not send the flight through the floor of the same
    /// mesh.
    #[test]
    fn a_flight_that_starts_in_a_wall_lands_on_the_floor_of_its_mesh() {
        // a floor at 3 m that ends at a wall at x 2, 10 m high
        let corners = [
            [-20.0, 3.0, -20.0],
            [-20.0, 3.0, 20.0],
            [2.0, 3.0, -20.0],
            [2.0, 3.0, 20.0],
            [2.0, 13.0, -20.0],
            [2.0, 13.0, 20.0],
        ];
        let mesh = SharedShape::trimesh(
            corners.map(Into::into).to_vec(),
            vec![[0, 1, 2], [2, 1, 3], [2, 3, 4], [4, 3, 5]],
        );
        let mut colliders = SceneColliderData::default();
        colliders.set_physics_shape(
            &ColliderId::new(SceneEntityId::ROOT, None, 0),
            mesh.unwrap(),
            Vec3::ZERO,
            Quat::IDENTITY,
        );
        let (mut app, avatar) = app_with_avatar(FRAME);
        add_collider_sweeps(&mut app);
        spawn_started_scene(&mut app, colliders);
        let mut states = jumper(&app, avatar, (WALKER_FROM, Vec3::NEG_Y, PULL), 3);
        let last = states[3].1.translation.to_bevy_translation();
        // the capsule is 0.3 m wide each way, so 1 cm in the wall
        for (_, ev) in &mut states {
            let at = ev.translation.to_bevy_translation() - last + Vec3::new(1.71, 4.5, 0.0);
            ev.translation = DclTranslation::from_bevy_translation(at);
        }
        let drawn = drawn_through(&mut app, avatar, states, 3.0, 3.1);
        assert!(
            drawn[0].distance(Vec3::new(1.7, 3.0, 0.0)) < 0.01,
            "{}",
            drawn[0]
        );
    }

    /// An even flight down, as a glide is, stands on the floor it comes to once a jump showed
    /// which way the scene pulls.
    #[test]
    fn an_even_flight_down_lands_on_the_ground() {
        let (mut app, avatar) = app_among(&[FLOOR]);
        let mut first = jumper(&app, avatar, (WALKER_FROM, Vec3::Y * 8.9, PULL), 8);
        moved_by(&mut app, &mut first, Some("a movement scene"));
        drawn_through(&mut app, avatar, first, 0.0, 2.0);
        let mut glide = jumper(
            &app,
            avatar,
            (WALKER_FROM + 1.0, Vec3::new(3.0, -1.0, 0.0), Vec3::ZERO),
            4,
        );
        for (_, ev) in glide.iter_mut().skip(1) {
            let at = ev.translation.to_bevy_translation() + Vec3::Y;
            ev.translation = DclTranslation::from_bevy_translation(at);
            announce(ev, Some(MoveKind::Glide));
        }
        let drawn = drawn_through(&mut app, avatar, glide, 4.0, 4.1);
        assert!(drawn[0].y.abs() < 0.01, "{}", drawn[0]);
        let state = app.world().get::<AvatarDynamicState>(avatar).unwrap();
        assert_eq!(state.ground_height, 0.0);
        assert_ne!(state.move_kind, MoveKind::Glide);
    }

    /// A last state that comes 0.6 s late starts a flight that has long gone on: it is drawn where
    /// its arc has got to, past what the arc clears and not further than it lands.
    #[test]
    fn a_flight_that_starts_late_follows_its_arc() {
        let ends_at = |boxes: &[(Vec3, Vec3)], launch: Vec3, height: f32| {
            let (mut app, avatar) = app_among(boxes);
            let mut states = jumper(&app, avatar, (WALKER_FROM, launch, PULL), 3);
            for (_, ev) in &mut states {
                let at = ev.translation.to_bevy_translation() + Vec3::Y * height;
                ev.translation = DclTranslation::from_bevy_translation(at);
            }
            let (received, last) = states.pop().unwrap();
            states.push(pulse(&app, last, PulseSampleKind::Delta, 0, received + 0.6));
            drawn_through(&mut app, avatar, states, 3.5, 3.6)[0]
        };
        // from 1 m up and x 2.4 at (8, -5) the arc lands at x 3.6, and the leg it lands in ends
        // 1.2 m further at most
        let landed = ends_at(&[FLOOR], Vec3::new(8.0, 1.0, 0.0), 1.6);
        assert!(landed.y.abs() < 0.01, "{landed}");
        assert!((3.5..4.9).contains(&landed.x), "{landed}");

        // from 3.3 m up at (8, 8) the arc is 4.9 m up over a wall of 4.4 m, and lands at x 11.3
        let wall = (Vec3::new(5.6, 2.2, 0.0), Vec3::new(0.1, 2.2, 10.0));
        let landed = ends_at(&[FLOOR, wall], Vec3::new(8.0, 14.0, 0.0), 0.0);
        assert!(landed.y.abs() < 0.01, "{landed}");
        assert!((11.0..12.6).contains(&landed.x), "{landed}");
    }

    /// A frame of 0.35 s in a flight over a wall, whenever it comes, does not leave the avatar in
    /// the wall that its arc clears.
    #[test]
    fn a_hitch_does_not_cut_a_flight_s_corner_into_a_wall() {
        // from 3.3 m up at (8, 8) the arc is 4.9 m up over a wall of 4.8 m
        let wall = (Vec3::new(5.6, 2.4, 0.0), Vec3::new(0.1, 2.4, 10.0));
        for waited in 0..16 {
            let (mut app, avatar) = app_among(&[FLOOR, wall]);
            let launch = Vec3::new(8.0, 14.0, 0.0);
            let states = jumper(&app, avatar, (WALKER_FROM, launch, PULL), 3);
            let last = states[3].1.timestamp;
            let mut feed = feed(states);
            until_first_state(&mut app, avatar, &mut feed);
            while t_play(&app, avatar) < last {
                frame(&mut app, &mut feed);
            }
            for _ in 0..waited {
                frame(&mut app, &mut feed);
            }
            let hitch = Duration::from_millis(350);
            app.insert_resource(TimeUpdateStrategy::ManualDuration(hitch));
            app.update();
            app.insert_resource(TimeUpdateStrategy::ManualDuration(FRAME));
            loop {
                let at = app.world().get::<Transform>(avatar).unwrap().translation;
                let over = (5.5..5.7).contains(&at.x);
                assert!(
                    !over || at.y > 4.7,
                    "{waited} frames in: in the wall at {at}"
                );
                if real_now(&app) >= 3.8 {
                    break;
                }
                frame(&mut app, &mut feed);
            }
            let at = app.world().get::<Transform>(avatar).unwrap().translation;
            assert!(at.y.abs() < 0.01, "{waited} frames in: {at}");
        }
    }

    /// A state with a position, a velocity or a time that is no number is not taken in.
    #[test]
    fn a_state_that_is_no_number_is_dropped() {
        let (mut app, avatar) = app_with_avatar(FRAME);
        let good = event(avatar, 7.0, 0.0, 1.0);
        let mut nowhere = good.clone();
        nowhere.translation.0[1] = f32::NAN;
        let mut endless = good.clone();
        endless.velocity.x = f32::INFINITY;
        let mut never = good.clone();
        never.timestamp = f64::NAN;
        for bad in [nowhere, endless, never] {
            app.world_mut().send_event(bad);
            app.update();
            assert!(app.world().get::<RemoteTimeline>(avatar).is_none());
        }
        app.world_mut().send_event(good);
        app.update();
        assert!(app.world().get::<RemoteTimeline>(avatar).is_some());
    }

    /// Twenty-four avatars whose states stop in the air together all land, and none is seen to
    /// stop and jump on its way for having waited for its sweep, at 60 frames a second or at 30.
    #[test]
    fn a_crowd_of_flights_comes_down_evenly() {
        for frame in [FRAME, 2 * FRAME] {
            crowd_comes_down_evenly(frame);
        }
    }

    fn crowd_comes_down_evenly(length: Duration) {
        let (mut app, first) = app_among_at(length, &[FLOOR]);
        let most = 16.0 * length.as_secs_f32();
        let mut avatars = vec![first];
        for _ in 1..24 {
            let avatar = app.world_mut().spawn((ForeignAvatar, Transform::default()));
            avatars.push(avatar.id());
        }
        let mut states: Vec<_> = avatars
            .iter()
            .flat_map(|avatar| jumper(&app, *avatar, (WALKER_FROM, LAUNCH, PULL), 3))
            .collect();
        states.sort_by(|a, b| a.0.total_cmp(&b.0));
        let mut feed = feed(states);
        until_first_state(&mut app, first, &mut feed);
        let places = |app: &App| -> Vec<Vec3> {
            let at = |avatar: &Entity| app.world().get::<Transform>(*avatar).unwrap().translation;
            avatars.iter().map(at).collect()
        };
        frame(&mut app, &mut feed);
        let mut before = places(&app);
        while real_now(&app) < 3.0 {
            frame(&mut app, &mut feed);
            let now = places(&app);
            for (at, before) in now.iter().zip(&before) {
                let step = at.distance(*before);
                // the fall's end, caught up on at no more than 1.7 times
                assert!(step < most, "{step} m in a frame, to {at}");
                assert!(at.y > -0.01, "under the floor: {at}");
            }
            before = now;
        }
        assert!(before.iter().all(|at| at.y < 0.01), "{before:?}");
    }

    /// An app whose run-ons are moved through `boxes`, each a centre and its half extents, and
    /// its avatar.
    fn app_among(boxes: &[(Vec3, Vec3)]) -> (App, Entity) {
        app_among_at(FRAME, boxes)
    }

    /// [`app_among`] at frames `frame` long.
    fn app_among_at(frame: Duration, boxes: &[(Vec3, Vec3)]) -> (App, Entity) {
        let (mut app, avatar) = app_with_avatar(frame);
        add_collider_sweeps(&mut app);
        let mut colliders = SceneColliderData::default();
        for (index, (centre, half_extents)) in boxes.iter().enumerate() {
            colliders.set_wall(
                &ColliderId::new(SceneEntityId::ROOT, None, index as u32),
                *centre,
                *half_extents,
                Quat::IDENTITY,
            );
        }
        spawn_started_scene(&mut app, colliders);
        (app, avatar)
    }

    /// The server time of the first of [`walker`]'s states.
    const WALKER_FROM: f64 = SERVER_AHEAD + 1.0;

    /// Ten states of a sender walking along x at 4 m/s, at height 0: the last at x 3.6, read 1.92 s
    /// into the real clock.
    fn walker(app: &App, avatar: Entity) -> Vec<(f64, PlayerPositionEvent)> {
        (0..10)
            .map(|k| {
                let s = WALKER_FROM + 0.1 * k as f64;
                let ev = event(avatar, s, 0.4 * k as f32, 4.0);
                pulse(app, ev, PulseSampleKind::Delta, 0, s - SERVER_AHEAD + 0.020)
            })
            .collect()
    }

    /// How far along x [`walker`] is drawn a second past its last state, among `boxes`.
    fn walker_ends_at(boxes: &[(Vec3, Vec3)]) -> f32 {
        walker_drawn_at(boxes).x
    }

    /// Where [`walker`] is drawn a second past its last state, among `boxes`.
    fn walker_drawn_at(boxes: &[(Vec3, Vec3)]) -> Vec3 {
        let (mut app, avatar) = app_among(boxes);
        let mut feed = feed(walker(&app, avatar));
        until_first_state(&mut app, avatar, &mut feed);
        while real_now(&app) < 2.9 {
            frame(&mut app, &mut feed);
        }
        app.world().get::<Transform>(avatar).unwrap().translation
    }

    /// A wall across the walker's way, its near face at x 4.5.
    const WALL: (Vec3, Vec3) = (Vec3::new(5.0, 0.0, 0.0), Vec3::new(0.5, 3.0, 3.0));

    /// A run-on past the newest state stops at a collider in its way, where the local player
    /// would. A sender at 4 m/s whose states end 0.9 m from a wall runs on 0.8 m with nothing in
    /// its way, and up to the wall with it there.
    #[test]
    fn a_run_on_stops_at_a_collider_in_its_way() {
        let free = walker_ends_at(&[]);
        assert!((free - 4.4).abs() < 0.02, "{free} m");
        let stopped = walker_ends_at(&[WALL]);
        let reach = 4.5 - common::dynamics::PLAYER_COLLIDER_RADIUS;
        assert!(
            (stopped - reach).abs() < 0.01,
            "{stopped} m against {reach}"
        );
    }

    /// A kerb lower than the capsule's round end does not stop a run-on, as it does not stop the
    /// local player: each frame's move is turned up it, and the avatar runs on along its top. Its
    /// near face is 0.6 m past the walker's last state.
    #[test]
    fn a_run_on_climbs_a_kerb_in_its_way() {
        let free = walker_ends_at(&[]);
        for top in [0.02, 0.05, 0.1] {
            let kerb = (Vec3::new(4.7, top - 0.5, 0.0), Vec3::new(0.5, 0.5, 3.0));
            let drawn = walker_drawn_at(&[kerb]);
            assert!(
                (drawn.y - top).abs() < 2e-3,
                "kerb {top} m: drawn {} m up",
                drawn.y
            );
            assert!(
                free - drawn.x < 0.1,
                "kerb {top} m: {} m of {free} m",
                drawn.x
            );
        }
    }

    /// A state that arrives behind the newest one changes the path and not the run-on past it:
    /// an avatar that has climbed a kerb stays on it, where a run-on swept again from its start
    /// in one move would be turned off it.
    #[test]
    fn a_state_behind_the_newest_leaves_a_run_on_where_it_got_to() {
        let top = 0.1;
        let kerb = (Vec3::new(4.7, top - 0.5, 0.0), Vec3::new(0.5, 0.5, 3.0));
        let (mut app, avatar) = app_among(&[kerb]);
        let mut states = walker(&app, avatar);
        // between the walker's last two states, read while its run-on climbs the kerb
        let late = event(avatar, WALKER_FROM + 0.85, 3.4, 4.0);
        states.push(pulse(&app, late, PulseSampleKind::Delta, 0, 2.3));
        let mut feed = feed(states);
        until_first_state(&mut app, avatar, &mut feed);
        while real_now(&app) < 2.25 {
            frame(&mut app, &mut feed);
        }
        let revision = timeline(&app, avatar).buffer.revision();
        while real_now(&app) < 2.9 {
            frame(&mut app, &mut feed);
        }
        assert!(feed.is_empty());
        assert!(timeline(&app, avatar).buffer.revision() > revision);
        let drawn = app.world().get::<Transform>(avatar).unwrap().translation;
        assert!((drawn.y - top).abs() < 2e-3, "drawn {} m up", drawn.y);
        assert!(drawn.x > 4.3, "drawn at {} m", drawn.x);
    }

    /// A frame makes [`SWEEPS_PER_FRAME`] sweeps at most. Twelve walkers reach the wall in the
    /// same frame: five a frame are stopped at it, the ones that wait their turn run a few
    /// centimetres on, and all of them end against it.
    #[test]
    fn a_crowd_of_run_ons_is_swept_a_few_a_frame() {
        let (mut app, first) = app_among(&[WALL]);
        let mut avatars = vec![first];
        for _ in 1..12 {
            let avatar = app.world_mut().spawn((ForeignAvatar, Transform::default()));
            avatars.push(avatar.id());
        }
        let mut states: Vec<_> = avatars
            .iter()
            .flat_map(|avatar| walker(&app, *avatar))
            .collect();
        states.sort_by(|a, b| a.0.total_cmp(&b.0));
        let mut feed = feed(states);
        until_first_state(&mut app, first, &mut feed);

        let reach = 4.5 - common::dynamics::PLAYER_COLLIDER_RADIUS;
        let stopped = |app: &App| {
            avatars
                .iter()
                .filter(|avatar| timeline(app, **avatar).blocked != Vec3::ZERO)
                .count()
        };
        let mut frames = 0;
        while real_now(&app) < 3.4 {
            let before = stopped(&app);
            frame(&mut app, &mut feed);
            let newly = stopped(&app).saturating_sub(before);
            assert!(newly <= SWEEPS_PER_FRAME, "{newly} stopped in a frame");
            frames += usize::from(newly > 0);
            for avatar in &avatars {
                let x = rendered_x(&app, *avatar);
                assert!(
                    x < reach + 0.1,
                    "drawn at {x} m, the wall stops it at {reach}"
                );
            }
        }
        assert!(frames >= 3, "all were stopped in {frames} frames");
        for avatar in &avatars {
            let x = rendered_x(&app, *avatar);
            assert!((x - reach).abs() < 0.01, "{x} m against {reach}");
        }
    }

    /// A position off the wire can be inside the floor its sender stands on. The floor is then
    /// not in the run-on's way, and a wall still is.
    #[test]
    fn a_run_on_is_not_stopped_by_a_collider_it_starts_in() {
        let free = walker_ends_at(&[]);
        for top in [0.001, 0.012, 0.3] {
            let floor = (Vec3::new(2.0, top - 0.5, 0.0), Vec3::new(20.0, 0.5, 20.0));
            let over = walker_ends_at(&[floor]);
            assert!((over - free).abs() < 1e-3, "floor {top} m up: {over} m");
            let stopped = walker_ends_at(&[floor, WALL]);
            let reach = 4.5 - common::dynamics::PLAYER_COLLIDER_RADIUS;
            assert!(
                (stopped - reach).abs() < 0.01,
                "floor {top} m up: {stopped} m against {reach}"
            );
        }
    }

    /// The states of a sender that walked on into the wall and stopped there arrive while its
    /// run-on stands against the wall: the avatar is never drawn in the wall and ends where its
    /// sender stopped.
    #[test]
    fn a_state_that_arrives_while_a_run_on_is_stopped_draws_nothing_in_the_collider() {
        let (mut app, avatar) = app_among(&[WALL]);
        let reach = 4.5 - common::dynamics::PLAYER_COLLIDER_RADIUS;
        let mut states = walker(&app, avatar);
        for (k, x, speed) in [(10, 4.0, 4.0), (11, reach, 0.0)] {
            let ev = event(avatar, WALKER_FROM + 0.1 * k as f64, x, speed);
            states.push(pulse(&app, ev, PulseSampleKind::Delta, 0, 2.5));
        }
        let mut feed = feed(states);
        until_first_state(&mut app, avatar, &mut feed);
        while real_now(&app) < 3.5 {
            frame(&mut app, &mut feed);
            let x = rendered_x(&app, avatar);
            assert!(x < reach + 0.01, "{x} m at {}", real_now(&app));
        }
        let x = rendered_x(&app, avatar);
        assert!((x - reach).abs() < 0.01, "{x} m against {reach}");
    }

    /// A teleport that arrives while a run-on stands against a wall cuts the avatar to its place:
    /// nothing of what stopped the run-on is left on the pose.
    #[test]
    fn a_teleport_that_arrives_while_a_run_on_is_stopped_cuts_to_its_place() {
        let (mut app, avatar) = app_among(&[WALL]);
        let mut states = walker(&app, avatar);
        let teleport = event(avatar, WALKER_FROM + 1.0, 20.0, 0.0);
        states.push(pulse(&app, teleport, PulseSampleKind::Teleport, 0, 2.5));
        let mut feed = feed(states);
        until_first_state(&mut app, avatar, &mut feed);
        while real_now(&app) < 3.5 {
            frame(&mut app, &mut feed);
            let x = rendered_x(&app, avatar);
            assert!(!(4.21..19.99).contains(&x), "{x} m at {}", real_now(&app));
        }
        let x = rendered_x(&app, avatar);
        assert!((x - 20.0).abs() < 0.01, "{x} m");
    }

    /// A sender falling at 5 m/s whose states end 1 m up falls on to the world's floor with
    /// nothing under it, and onto a floor half a metre up with one there.
    #[test]
    fn a_falling_run_on_stops_on_a_floor() {
        let ends_at = |boxes: &[(Vec3, Vec3)]| {
            let (mut app, avatar) = app_among(boxes);
            let states = (0..5)
                .map(|k| {
                    let s = WALKER_FROM + 0.1 * k as f64;
                    let mut ev = event(avatar, s, 0.0, 0.0);
                    let at = Vec3::new(0.0, 3.0 - 0.5 * k as f32, 0.0);
                    ev.translation = DclTranslation::from_bevy_translation(at);
                    ev.velocity = Vec3::new(0.0, -5.0, 0.0);
                    ev.grounded = Some(false);
                    pulse(
                        &app,
                        ev,
                        PulseSampleKind::Delta,
                        0,
                        s - SERVER_AHEAD + 0.020,
                    )
                })
                .collect();
            let mut feed = feed(states);
            until_first_state(&mut app, avatar, &mut feed);
            while real_now(&app) < 2.9 {
                frame(&mut app, &mut feed);
            }
            app.world().get::<Transform>(avatar).unwrap().translation.y
        };
        let free = ends_at(&[]);
        assert!(free.abs() < 0.02, "{free} m");
        let floor = (Vec3::new(0.0, 0.0, 0.0), Vec3::new(5.0, 0.5, 5.0));
        let stopped = ends_at(&[floor]);
        assert!((stopped - 0.5).abs() < 0.01, "{stopped} m");
    }

    #[test]
    fn a_first_seen_avatar_is_drawn_in_its_first_frame() {
        let (mut app, avatar) = app_with_avatar(FRAME);
        app.world_mut().send_event(event(avatar, 7.0, 3.0, 0.0));
        app.update();
        assert!(app.world().get::<RemoteTimeline>(avatar).is_some());
        let x = rendered_x(&app, avatar);
        assert!((x - 3.0).abs() < 1e-5, "the avatar is drawn at x {x}");
    }

    /// A player's velocity is read as how the body moves from its first movement animation on,
    /// and stays so when the animation is cleared.
    #[test]
    fn a_player_that_sent_a_movement_animation_sends_its_whole_velocity_from_then_on() {
        let (mut app, avatar) = app_with_avatar(FRAME);
        let full_velocity = |app: &App| {
            let newest = timeline(app, avatar).newest.unwrap();
            newest.sample.pose.full_velocity
        };
        let s = 7.0;
        app.world_mut().send_event(event(avatar, s, 0.0, 1.0));
        app.update();
        assert!(!full_velocity(&app));

        for (k, anim) in [Some(SceneDrivenAnimationRequest::default()), None]
            .into_iter()
            .enumerate()
        {
            app.world_mut().send_event(PlayerSceneAnimEvent {
                player: avatar,
                time: 0.0,
                anim,
                tilt: (0.0, 0.0),
            });
            app.update();
            let s = s + 0.1 * (k + 1) as f64;
            app.world_mut().send_event(event(avatar, s, 0.1, 1.0));
            app.update();
            assert!(full_velocity(&app), "state {k}");
        }
    }

    /// The newest tick sent again, here as a teleport that took off, is the newest movement
    /// state: it sets the take-off, reports the teleport and fires an armed scene clip.
    #[test]
    fn a_state_sent_again_on_the_newest_tick_updates_the_movement_state() {
        let (mut app, avatar) = app_with_avatar(FRAME);
        // A set delay: an avatar without a measured one yet applies a scene clip at once.
        app.world_mut()
            .resource_mut::<RemotePlayback>()
            .delay
            .measured = false;
        let s = 7.0;
        app.world_mut().send_event(event(avatar, s, 0.0, 1.0));
        app.update();
        app.world_mut().send_event(PlayerSceneAnimEvent {
            player: avatar,
            time: 0.0,
            anim: None,
            tilt: (0.0, 0.0),
        });
        app.update();
        // The next state arms the scene clip.
        app.world_mut().send_event(event(avatar, s + 0.1, 0.1, 1.0));
        app.update();
        assert!(app.world().get::<SceneDrivenAnim>(avatar).is_none());
        assert!(state(&app, avatar).0 < 0.0);

        let mut again = event(avatar, s + 0.1, 0.1, 1.0);
        again.teleport = true;
        again.grounded = Some(false);
        announce(&mut again, Some(MoveKind::Jump));
        app.world_mut().send_event(again);
        app.update();
        let newest = timeline(&app, avatar).newest.unwrap();
        assert!(newest.teleport);
        assert!(!newest.sample.pose.grounded);
        assert!(
            app.world().get::<SceneDrivenAnim>(avatar).is_some(),
            "the armed scene clip did not fire"
        );
        // The take-off is shown once the playhead reaches it.
        until_played(&mut app, avatar, s + 0.1);
        assert!(state(&app, avatar).0 > 0.0, "the take-off was not applied");
    }

    /// The clip `urn`, as a Pulse state brings it.
    fn clip(urn: &str) -> ForeignSceneAnim {
        ForeignSceneAnim {
            anim: Some(SceneDrivenAnimationRequest {
                urn: urn.to_owned(),
                ..Default::default()
            }),
            tilt: (0.0, 0.0),
        }
    }

    /// The urn of the scene clip the avatar plays.
    fn playing(app: &App, avatar: Entity) -> Option<String> {
        let anim = app.world().get::<SceneDrivenAnim>(avatar)?;
        anim.active.as_ref().map(|anim| anim.urn.clone())
    }

    /// A clip a Pulse state brought starts when the playhead reaches that state, not when the
    /// state arrives, and the next one in its turn.
    #[test]
    fn a_pulse_clip_plays_when_the_playhead_reaches_its_state() {
        let (mut app, avatar) = app_with_avatar(FRAME);
        app.insert_resource(PulseCarriesSceneAnimation(true));
        let mut states = walk(&app, avatar, (SERVER_AHEAD + 0.5, 0.0), 40, 0, SERVER_AHEAD);
        states[20].1.scene_anim = Some(clip("walk"));
        states[23].1.scene_anim = Some(clip("run"));
        let (s_walk, s_run) = (states[20].1.timestamp, states[23].1.timestamp);
        let mut feed = feed(states);
        until_first_state(&mut app, avatar, &mut feed);

        let mut waited = false;
        while real_now(&app) < 4.5 {
            frame(&mut app, &mut feed);
            let t = t_play(&app, avatar);
            let expected = match t {
                t if t < s_walk => None,
                t if t < s_run => Some("walk"),
                _ => Some("run"),
            };
            assert_eq!(playing(&app, avatar).as_deref(), expected, "at {t}");
            let newest = timeline(&app, avatar).newest.unwrap().sample.server_secs;
            waited |= newest >= s_walk && t < s_walk;
        }
        assert!(waited, "the clip's state never waited for the playhead");
        assert_eq!(playing(&app, avatar).as_deref(), Some("run"));
    }

    /// A Pulse server that does not carry the animation states no clip on any state, which is not
    /// an update: the clip the standalone packet brought keeps playing.
    #[test]
    fn a_pulse_state_changes_no_clip_while_the_server_carries_none() {
        let (mut app, avatar) = app_with_avatar(FRAME);
        let mut states = walk(&app, avatar, (SERVER_AHEAD + 0.5, 0.0), 30, 0, SERVER_AHEAD);
        for (_, state) in &mut states[10..] {
            state.scene_anim = Some(ForeignSceneAnim {
                anim: None,
                tilt: (0.0, 0.0),
            });
        }
        let mut feed = feed(states);
        until_first_state(&mut app, avatar, &mut feed);
        app.world_mut().send_event(PlayerSceneAnimEvent {
            player: avatar,
            time: 0.0,
            anim: clip("walk").anim,
            tilt: (0.0, 0.0),
        });
        while real_now(&app) < 4.0 {
            frame(&mut app, &mut feed);
        }
        assert_eq!(playing(&app, avatar).as_deref(), Some("walk"));
    }

    /// The clip of a player's first state is not lost to a second state in the same frame, which
    /// finds no timeline on the avatar yet.
    #[test]
    fn a_new_players_pulse_clip_survives_a_second_state_in_the_same_frame() {
        let (mut app, avatar) = app_with_avatar(FRAME);
        app.insert_resource(PulseCarriesSceneAnimation(true));
        let mut first = event(avatar, 7.0, 0.0, 1.0);
        first.scene_anim = Some(clip("walk"));
        app.world_mut().send_event(first);
        app.world_mut().send_event(event(avatar, 7.1, 0.1, 1.0));
        app.update();
        until_played(&mut app, avatar, 7.0);
        assert_eq!(playing(&app, avatar).as_deref(), Some("walk"));
    }

    /// A clip still waiting when its player's states start a new clock plays at once: its time
    /// means nothing on the new one.
    #[test]
    fn a_new_clock_plays_the_pulse_clips_still_waiting() {
        let (mut app, avatar) = app_with_avatar(FRAME);
        app.insert_resource(PulseCarriesSceneAnimation(true));
        // A set delay longer than the gap between the two clocks' states.
        let delay = &mut app.world_mut().resource_mut::<RemotePlayback>().delay;
        (delay.measured, delay.set) = (false, 0.3);
        let old_ahead = 5000.0;
        let mut states = walk(&app, avatar, (old_ahead + 0.5, 0.0), 10, 0, old_ahead);
        let (received, last) = states.last_mut().unwrap();
        last.scene_anim = Some(clip("walk"));
        // The new connection's first state comes 100 ms after it, on a clock far behind.
        let new_ahead = 20.0 - (*received + 0.1);
        states.extend(walk(&app, avatar, (20.02, 1.0), 10, 1, new_ahead));
        let mut feed = feed(states);
        until_first_state(&mut app, avatar, &mut feed);

        while timeline(&app, avatar).newest.unwrap().sample.clock_epoch == 0 {
            assert_eq!(playing(&app, avatar), None, "the clip played on arrival");
            frame(&mut app, &mut feed);
        }
        assert_eq!(playing(&app, avatar).as_deref(), Some("walk"));
    }

    /// Updates the playhead passes in one frame land as one: the last one's clip, with the sounds
    /// of each and a seek made on that clip. They play in the order they arrived, so one that
    /// came late with an earlier time waits for those ahead of it.
    #[test]
    fn pulse_clips_due_together_keep_their_sounds_and_seek() {
        let update = |urn: &str, seek: Option<f32>, sounds: &[&str]| {
            let mut update = clip(urn);
            let anim = update.anim.as_mut().unwrap();
            anim.seek = seek;
            anim.sounds = sounds.iter().map(|sound| sound.to_string()).collect();
            update
        };
        let mut pending = PendingSceneAnim::default();
        pending.queue(1.0, &update("walk", Some(0.5), &["a"]));
        pending.queue(1.1, &update("walk", None, &["b"]));
        pending.queue(1.2, &update("run", None, &["c"]));
        pending.queue(1.15, &update("jump", None, &[]));
        assert_eq!(pending.take_due(0.9), None);

        let due = pending.take_due(1.1).unwrap().anim.unwrap();
        assert_eq!((due.urn.as_str(), due.seek), ("walk", Some(0.5)));
        assert_eq!(due.sounds, ["a", "b"]);

        assert_eq!(pending.take_due(1.15), None);
        let due = pending.take_due(1.2).unwrap().anim.unwrap();
        assert_eq!((due.urn.as_str(), due.seek), ("jump", None));
        assert_eq!(due.sounds, ["c"]);
    }

    #[test]
    fn the_movement_report_keeps_the_fields_the_comms_end_to_end_tool_reads() {
        let mut timeline = RemoteTimeline::new();
        let mut clock = PulseClock::default();
        timeline.ingest(received(5.0, Vec3::X), 1.0 / 60.0, &mut clock);
        let rendered = Transform::from_xyz(1.0, 2.0, 3.0);
        let report = |timeline: &RemoteTimeline| {
            let mut report = json!({});
            movement_report(&mut report, Some(&rendered), Some(timeline), None, 6.0);
            report
        };
        // A state arrived and no frame has played it yet.
        let waiting = report(&timeline);
        assert!(waiting["timeline"]["lead_ms"].is_null());
        assert!(waiting["timeline"]["drawn_secs"].is_null());

        timeline.advance(5.75, 1.0 / 60.0, &clock.floor, &RemotePlayback::default());
        let report = report(&timeline);
        assert_eq!(report["position"], json!([1.0, 2.0, 3.0]));
        assert_eq!(report["target"], json!([5.0, 0.0, 0.0]));
        assert_eq!(report["timestamp"], json!(5.0));
        assert_eq!(report["age"], json!(1.0));
        assert!(report["timeline"]["lead_ms"].is_f64());
        // The frame that drew the pose, not the later one that answers.
        assert_eq!(report["timeline"]["drawn_secs"], json!(5.75));
    }

    /// A regular delta at `s`, at `x = s` and moving at `velocity`, as playback takes it in.
    fn received(s: f64, velocity: Vec3) -> Received {
        Received {
            sample: Sample {
                server_secs: s,
                received_secs: s,
                kind: SampleKind::Delta,
                clock_epoch: 0,
                pose: Pose {
                    position: Vec3::new(s as f32, 0.0, 0.0),
                    velocity: Some(velocity),
                    grounded: true,
                    movement_blend: Some(1.0),
                    ..Pose::default()
                },
            },
            teleport: false,
            seq: 0,
        }
    }

    /// The state a clip change comes as is stamped before the delta that brought it and received
    /// with it. It adds a point to the path and nothing to what the delay is measured from: the
    /// clock's offset, the delay's needs and the cadence are those of the deltas alone.
    #[test]
    fn the_state_of_a_clip_change_measures_nothing() {
        let run = |changes: bool| {
            let mut timeline = RemoteTimeline::new();
            let mut clock = PulseClock::default();
            for k in 0..15 {
                let s = 10.0 + 0.1 * k as f64;
                let state = |stamp: f64, kind| {
                    let mut state = received(stamp, Vec3::X);
                    state.sample.received_secs = s + 0.02 + 3.0 * jitter(k);
                    state.sample.kind = kind;
                    state.sample.pose.half_step = Vec3::splat(0.03);
                    state
                };
                let frame = FRAME.as_secs_f64();
                if changes {
                    timeline.ingest(state(s - 0.03, SampleKind::Change), frame, &mut clock);
                }
                timeline.ingest(state(s, SampleKind::Delta), frame, &mut clock);
            }
            let measured = (
                timeline.target_delay(),
                clock.floor.theta(),
                timeline.cadence.interval(),
            );
            (measured, timeline.buffer.points().len())
        };
        let ((plain, plain_points), (with_changes, points)) = (run(false), run(true));
        assert_eq!(plain, with_changes);
        assert_ne!(plain.0, RemoteTimeline::new().target_delay());
        assert_eq!(points, 2 * plain_points);
    }

    /// A clip change whose key came long after it keeps its time, however far behind the newest
    /// state that is, and starts no new clock: the states kept stay, and so does the newest. A
    /// delta that far behind does start one.
    #[test]
    fn a_clip_change_released_late_starts_no_new_clock() {
        let mut timeline = RemoteTimeline::new();
        let mut clock = PulseClock::default();
        let frame = FRAME.as_secs_f64();
        for k in 0..15 {
            timeline.ingest(received(100.0 + 0.1 * k as f64, Vec3::X), frame, &mut clock);
        }
        let points = timeline.buffer.points().len();
        let newest = timeline.newest.map(|newest| newest.sample.server_secs);

        let behind = 100.0 - CLOCK_ROLLBACK_SECS - 5.0;
        assert!(timeline.starts_new_clock(&received(behind, Vec3::X).sample));
        let mut late = received(behind, Vec3::X);
        late.sample.kind = SampleKind::Change;
        assert!(!timeline.starts_new_clock(&late.sample));
        timeline.ingest(late, frame, &mut clock);
        assert_eq!(
            timeline.newest.map(|newest| newest.sample.server_secs),
            newest
        );
        assert!(timeline.buffer.points().len() >= points);
    }

    fn cadence_of(times: impl IntoIterator<Item = f64>) -> Cadence {
        let mut cadence = Cadence::default();
        for s in times {
            cadence.observe(&received(s, Vec3::X).sample);
        }
        cadence
    }

    fn assert_interval(cadence: &Cadence, expected: f64) {
        let interval = cadence.interval();
        assert!(
            interval.is_some_and(|interval| (interval - expected).abs() < 1e-9),
            "{interval:?}, not {expected}"
        );
    }

    /// Losing every third delta leaves a 200 ms gap after each 100 ms one: the interval reads
    /// 150 ms, so the gap a lost delta leaves is still the regular stream.
    #[test]
    fn a_tenth_of_a_second_cadence_with_every_third_delta_lost_reads_150_ms() {
        let mut cadence = Cadence::default();
        for k in 0..200 {
            if k % 3 == 1 {
                continue;
            }
            cadence.observe(&received(0.1 * k as f64, Vec3::X).sample);
            if k > 10 {
                assert_interval(&cadence, 0.15);
            }
        }
    }

    /// Losing every other delta for half a second, each loss alone, every two seconds leaves five
    /// 200 ms gaps in a row among the 100 ms ones. While most of the last six gaps are those, the
    /// interval reads up to 200 ms, which only lengthens the pause cap and the probe wait; with
    /// none of them left it is 100 ms again.
    #[test]
    fn a_burst_of_losses_lengthens_the_interval_while_it_lasts() {
        let mut cadence = Cadence::default();
        let mut longest = 0.0f64;
        for k in 0..200 {
            if matches!(k % 20, 1 | 3 | 5 | 7 | 9) {
                continue;
            }
            cadence.observe(&received(0.1 * k as f64, Vec3::X).sample);
            let Some(interval) = cadence.interval() else {
                continue;
            };
            assert!(interval <= 0.2 + 1e-9, "at delta {k}: {interval}");
            if matches!(k % 20, 14..=19) {
                assert_interval(&cadence, 0.1);
            }
            longest = longest.max(interval);
        }
        assert!((longest - 0.2).abs() < 1e-9, "{longest}");
    }

    /// A steady 200 ms cadence reads 200 ms once six gaps are in. A lost delta's 400 ms gap and a
    /// delta stamped 100 ms early do not move it.
    #[test]
    fn a_steady_fifth_of_a_second_cadence_reads_its_interval() {
        let mut cadence = cadence_of((0..6).map(|k| 0.2 * k as f64));
        assert_eq!(cadence.interval(), None, "five gaps are too few");
        cadence.observe(&received(1.2, Vec3::X).sample);
        assert_interval(&cadence, 0.2);
        for s in [1.6, 1.7, 1.9] {
            cadence.observe(&received(s, Vec3::X).sample);
            assert_interval(&cadence, 0.2);
        }
    }

    /// Far gaps jittered by up to 50 ms either way: their median is the tier's 200 ms.
    #[test]
    fn a_jittered_fifth_of_a_second_cadence_reads_its_interval() {
        let lead = [0.0, 0.05, 0.0, 0.05, 0.01, 0.05, 0.0];
        let cadence = cadence_of((0..7).map(|k| 0.2 * k as f64 - lead[k]));
        assert_interval(&cadence, 0.2);
    }

    /// A sender paces its movement at least 100 ms apart, on the first frame past that: 125 ms
    /// at 24 fps, about 111 ms at 45 or 72 fps, 133 ms at 15 fps. A far delta carries the newest
    /// input that reached the server before its 200 ms tick, stamped at that input on a steady
    /// link (at its arrival or at its sampling time), so a gap as short as 111 ms comes every two
    /// to five gaps. The interval still reads 185 to 260 ms once six gaps are in. The same sender
    /// at a nearer tier, one delta per input, reads its own pace.
    #[test]
    fn a_far_tier_sender_paced_over_a_tenth_of_a_second_reads_the_far_interval() {
        for spacing_ms in [111u32, 125, 133] {
            let mut far = Cadence::default();
            for k in 1..=40u32 {
                let input_ms = 200 * k / spacing_ms * spacing_ms;
                far.observe(&received(f64::from(input_ms) / 1000.0, Vec3::X).sample);
                let interval = far.interval();
                if k <= CADENCE_GAPS as u32 {
                    assert_eq!(interval, None, "{spacing_ms} ms apart, at far delta {k}");
                } else {
                    assert!(
                        interval.is_some_and(|interval| (0.185..0.26).contains(&interval)),
                        "{spacing_ms} ms apart, at far delta {k}: {interval:?}"
                    );
                }
            }
            let near = cadence_of((0..40u32).map(|i| f64::from(i * spacing_ms) / 1000.0));
            assert_interval(&near, f64::from(spacing_ms) / 1000.0);
        }
    }

    /// Only the regular deltas' gaps are measured: no state off that stream changes the interval,
    /// whatever it carries, and the next gap is still measured from the delta before it.
    #[test]
    fn no_state_off_the_regular_stream_changes_the_interval() {
        for kind in [
            SampleKind::ResyncReply,
            SampleKind::Replay,
            SampleKind::Full,
            SampleKind::Join,
            SampleKind::Change,
        ] {
            let mut cadence = cadence_of((0..7).map(|k| 0.2 * k as f64));
            let mut state = received(1.3, Vec3::Z);
            state.sample.kind = kind;
            cadence.observe(&state.sample);
            assert_interval(&cadence, 0.2);
            cadence.observe(&received(1.4, Vec3::X).sample);
            assert_interval(&cadence, 0.2);
        }
    }

    #[test]
    fn a_sender_idle_at_one_state_a_second_is_not_a_cadence() {
        let idle = cadence_of((0..10).map(f64::from));
        assert_eq!(idle.interval(), None);
        let walked = cadence_of(
            (0..7)
                .map(|k| 0.1 * k as f64)
                .chain((1..10).map(|k| 0.6 + k as f64)),
        );
        assert_interval(&walked, 0.1);
    }

    /// A cadence between the default tiers' 100 and 200 ms, as a server with other tick settings
    /// sends it: gaps of 130 to 170 ms, 150 ms their median. A silence starts a probe after three
    /// of those, 450 ms, not three of the shortest gap. A pair is the regular stream up to two
    /// and a half, 375 ms, before the new pair is measured: a lost delta's 300 ms pair is, and
    /// after it (the median now 160 ms) a 450 ms pair is not.
    #[test]
    fn the_median_gap_sets_the_pause_cap_and_the_probe_wait() {
        let mut timeline = RemoteTimeline::new();
        let mut clock = PulseClock::default();
        let mut s = 0.0;
        timeline.ingest(received(s, Vec3::X), 1.0 / 60.0, &mut clock);
        for gap in [0.13, 0.17, 0.15, 0.13, 0.17, 0.15] {
            s += gap;
            timeline.ingest(received(s, Vec3::X), 1.0 / 60.0, &mut clock);
        }
        assert_interval(&timeline.cadence, 0.15);
        // each state is received at its server time
        assert_eq!(timeline.silent_in_motion(s + 0.42), None);
        assert!(timeline.silent_in_motion(s + 0.46).is_some());
        for (gap, continuous) in [(0.3, true), (0.45, false)] {
            s += gap;
            timeline.ingest(received(s, Vec3::X), 1.0 / 60.0, &mut clock);
            let newest = timeline.buffer.points().last().unwrap();
            assert_eq!(newest.continuous, continuous, "a {gap} s pair");
        }
    }

    /// The message that brings a player in view, standing at `state`.
    fn joined_message(state: &pulse::PlayerState, server_tick: u32) -> pulse::ServerMessage {
        pulse::ServerMessage {
            message: Some(pulse::server_message::Message::PlayerJoined(
                pulse::PlayerJoined {
                    user_id: format!("{:#x}", alloy_core::primitives::Address::repeat_byte(0xbb)),
                    profile_version: 1,
                    state: Some(pulse::PlayerStateFull {
                        subject_id: 1,
                        sequence: 1,
                        server_tick,
                        state: Some(state.clone()),
                    }),
                    realm: "far".to_owned(),
                },
            )),
        }
    }

    /// One far-tier delta from the state at sequence `from_seq` to the one at `seq`, as Pulse
    /// builds it for any tier: the fields that changed, the velocity and gait blend included.
    fn far_delta(
        (from_seq, from): (u32, &pulse::PlayerState),
        (seq, to): (u32, &pulse::PlayerState),
        server_tick: u32,
    ) -> pulse::ServerMessage {
        let changed = |a: u32, b: u32| (a != b).then_some(b);
        pulse::ServerMessage {
            message: Some(pulse::server_message::Message::PlayerStateDelta(
                pulse::PlayerStateDeltaTier0 {
                    subject_id: 1,
                    baseline_seq: from_seq,
                    new_seq: seq,
                    server_tick,
                    parcel_index: (from.parcel_index != to.parcel_index).then_some(to.parcel_index),
                    position_x: changed(from.position_x, to.position_x),
                    position_y: changed(from.position_y, to.position_y),
                    position_z: changed(from.position_z, to.position_z),
                    rotation_y: changed(from.rotation_y, to.rotation_y),
                    velocity_x: changed(from.velocity_x, to.velocity_x),
                    velocity_y: changed(from.velocity_y, to.velocity_y),
                    velocity_z: changed(from.velocity_z, to.velocity_z),
                    movement_blend: changed(from.movement_blend, to.movement_blend),
                    state_flags: changed(from.state_flags, to.state_flags),
                    jump_count: (from.jump_count != to.jump_count).then_some(to.jump_count),
                    glide_state: (from.glide_state != to.glide_state).then_some(to.glide_state),
                    ..Default::default()
                },
            )),
        }
    }

    /// The same at the nearest tier, the only one that carries the slide blend.
    fn near_delta(
        from: (u32, &pulse::PlayerState),
        to: (u32, &pulse::PlayerState),
        server_tick: u32,
    ) -> pulse::ServerMessage {
        let mut message = far_delta(from, to, server_tick);
        if let Some(pulse::server_message::Message::PlayerStateDelta(delta)) = &mut message.message
        {
            delta.slide_blend =
                (from.1.slide_blend != to.1.slide_blend).then_some(to.1.slide_blend);
        }
        message
    }

    /// A player who joined standing runs on at the far tier: steadily, then speeding up and
    /// slowing down between a jog and a run, then steadily again. Each far delta brings the
    /// velocity and gait blend when they changed since the one before, and is stamped at its
    /// input, not at its tick (the input's arrival, or the time the sender sampled it): up to
    /// 90 ms before the 200 ms tick that sends it, so a pair every 0.8 s is as little as 110 ms
    /// apart. From the playhead's 1.6 s on, once six gaps are in, the interval reads the far
    /// tier's 200 ms through the changes of pace; every state is drawn with a velocity and a
    /// blend, the sender's; the delay is measured from them, the far tier's wait for its tick
    /// included, so the avatar is seldom drawn past the newest state; and it is never drawn
    /// stepping back while the player runs forward, nor plays the idle gait. Before then the
    /// interval is not measured yet and is not checked.
    #[test]
    fn a_far_tier_runner_is_drawn_at_the_velocity_it_sends() {
        const X0: f32 = 8.0;
        const PATH: f64 = 0.05;
        // The pace changes for 2.4 s after 2.4 s of a steady run, by up to 1.5 m/s either way.
        const STEADY: f64 = 2.4;
        const SWING: f64 = 2.4;
        let speed_at = |t: f64| {
            let swing = (t - STEADY).clamp(0.0, SWING);
            5.0 + 1.5 * (std::f64::consts::TAU * swing / SWING).sin()
        };
        let x_at = |t: f64| {
            let swing = (t - STEADY).clamp(0.0, SWING);
            let swung = 1.5 * SWING / std::f64::consts::TAU
                * (1.0 - (std::f64::consts::TAU * swing / SWING).cos());
            X0 + (5.0 * t + swung) as f32
        };
        let (mut app, avatar) = app_with_avatar(FRAME);
        let first = app.world().resource::<Time<Real>>().first_update().unwrap();
        let grid = PulseParcelGrid::default();
        let state_at = |x: f32, speed: f32, blend: f32| {
            from_movement(
                &rfc4::Movement {
                    position_x: x,
                    position_z: 8.0,
                    velocity_x: speed,
                    movement_blend_value: blend,
                    is_grounded: true,
                    ..Default::default()
                },
                &grid,
            )
            .unwrap()
        };
        let tick = |s: f64| (s * 1000.0).round() as u32;
        let start = SERVER_AHEAD + 0.5;
        // How long before its tick each delta is stamped, from the join: a short pair every
        // fourth delta.
        let lead = |k: usize| [0.03, 0.0, 0.09, 0.03][k % 4];

        let mut decoder = PulseDecoder::new(PulseParcelGrid::default());
        let mut states = Vec::new();
        let mut take = |events: Vec<PulseEvent>, received: f64| {
            for event in events {
                if let PulseEvent::Movement {
                    movement,
                    timestamp,
                    teleport,
                    receipt,
                    ..
                } = event
                {
                    let ev = position_event(&movement, avatar, timestamp, teleport, Some(receipt));
                    states.push((received, ev));
                }
            }
        };
        let joined = state_at(X0, 0.0, 0.0);
        let received = start - SERVER_AHEAD + PATH;
        let message = joined_message(&joined, tick(start));
        let at = first + Duration::from_secs_f64(received);
        take(decoder.handle_received(message, at, at, true), received);
        let mut held = (1, joined);
        let mut last = start;
        for k in 1..=36 {
            let tick_s = start + 0.2 * k as f64;
            let s = tick_s - lead(k);
            let speed = speed_at(s - start);
            // a jog at 3.5 m/s and slower, a run at 6.5 and faster
            let blend = (2.0 + (speed - 3.5) / 3.0).clamp(2.0, 3.0) as f32;
            let state = state_at(x_at(s - start), speed as f32, blend);
            let seq = 1 + 2 * k as u32;
            let message = far_delta((held.0, &held.1), (seq, &state), tick(s));
            let received = tick_s - SERVER_AHEAD + PATH;
            let at = first + Duration::from_secs_f64(received);
            take(decoder.handle_received(message, at, at, false), received);
            held = (seq, state);
            last = s;
        }
        assert_eq!(states.len(), 37);

        let mut feed = feed(states);
        until_first_state(&mut app, avatar, &mut feed);
        let mut previous: Option<f32> = None;
        let (mut checked, mut extrapolated) = (0, 0);
        for _ in 0..1000 {
            frame(&mut app, &mut feed);
            let t = t_play(&app, avatar);
            if t >= last - 0.1 {
                break;
            }
            // six gaps in, by 1.4 s
            if t < start + 1.6 {
                continue;
            }
            let playback = timeline(&app, avatar);
            let interval = playback.cadence.interval();
            assert!(
                interval.is_some_and(|interval| (interval - 0.2).abs() < 0.03),
                "interval {interval:?} at {:.3} s",
                t - start
            );
            for point in playback.buffer.points() {
                assert!(
                    point.velocity.is_some() && point.movement_blend.is_some(),
                    "a state at {:.3} s drawn without the velocity or blend sent",
                    point.s - start
                );
            }
            extrapolated += usize::from(playback.pose.is_none_or(|pose| pose.extrapolating));
            let x = rendered_x(&app, avatar);
            if let Some(before) = previous {
                assert!(
                    x >= before - 0.001,
                    "drawn stepping back {:.3} m at {:.3} s",
                    before - x,
                    t - start
                );
            }
            previous = Some(x);
            let gait = *app.world().get::<RemoteGait>(avatar).unwrap();
            assert!(gait.0.is_some(), "no sent gait at {:.3} s", t - start);
            assert_ne!(
                gait.move_kind(),
                Some(MoveKind::Idle),
                "idle while running at {:.3} s: {gait:?}",
                t - start
            );
            checked += 1;
        }
        assert!(checked > 250, "{checked} frames checked");
        // the latest-input delta of a tick can come up to 90 ms later than the delay saw: at most
        // a frame in fifty past the newest state
        assert!(
            extrapolated * 50 <= checked,
            "{extrapolated} of {checked} frames drawn past the newest state"
        );
        let delay = timeline(&app, avatar).target_delay();
        assert!(
            delay > crate::remote_timeline::delay::DELAY_SECS,
            "the delay was not measured: {delay}"
        );
    }

    /// The clips one remote avatar plays, in order, while `sent` reaches it over Pulse, a state
    /// every 100 ms from its join on. The local player's movement scene runs.
    fn clips_played(sent: &[rfc4::Movement]) -> Vec<String> {
        clips_played_far_from(sent, sent.len())
    }

    /// The same, with the states from index `far` on sent at a far tier.
    fn clips_played_far_from(sent: &[rfc4::Movement], far: usize) -> Vec<String> {
        let (mut app, avatar) = app_with_avatar(FRAME);
        app.world_mut().spawn(
            MovementSceneClips::resolve("bafyown", |path| {
                let file = path.rsplit('/').next()?.strip_suffix(".glb")?;
                Some(file.replace('_', "").to_lowercase())
            })
            .expect("the movement scene has the clips"),
        );
        app.insert_resource(PulseCarriesSceneAnimation(true))
            .add_event::<EmoteLifecycleEvent>()
            .add_systems(PostUpdate, animate);
        app.world_mut()
            .entity_mut(avatar)
            .insert(GlobalTransform::default());
        let first = app.world().resource::<Time<Real>>().first_update().unwrap();
        let grid = PulseParcelGrid::default();
        let tick = |s: f64| (s * 1000.0).round() as u32;
        let mut decoder = PulseDecoder::new(PulseParcelGrid::default());
        let mut states = Vec::new();
        let mut held = None;
        for (k, movement) in sent.iter().enumerate() {
            let state = from_movement(movement, &grid).unwrap();
            let (seq, s) = (1 + k as u32, SERVER_AHEAD + 0.5 + 0.1 * k as f64);
            let message = match &held {
                Some((from_seq, from)) => {
                    let delta = if k < far { near_delta } else { far_delta };
                    delta((*from_seq, from), (seq, &state), tick(s))
                }
                None => joined_message(&state, tick(s)),
            };
            let received = s - SERVER_AHEAD + 0.05;
            let at = first + Duration::from_secs_f64(received);
            for event in decoder.handle_received(message, at, at, held.is_none()) {
                if let PulseEvent::Movement {
                    movement: mut decoded,
                    timestamp,
                    teleport,
                    receipt,
                    ..
                } = event
                {
                    // the clip rides the state it was sent with
                    decoded.scene_driven_animation = movement.scene_driven_animation.clone();
                    let ev = position_event(&decoded, avatar, timestamp, teleport, Some(receipt));
                    states.push((received, ev));
                }
            }
            held = Some((seq, state));
        }
        assert_eq!(states.len(), sent.len());

        let mut feed = feed(states);
        let mut played: Vec<String> = Vec::new();
        while real_now(&app) < 1.5 + 0.1 * sent.len() as f64 {
            frame(&mut app, &mut feed);
            let Some(shown) = app.world().get::<ActiveEmote>(avatar) else {
                continue;
            };
            let urn = shown.urn.as_str();
            let clip = match shown.urn.scene_emote_hashes() {
                Some((scene, file)) => format!("{scene}/{file}"),
                None => urn.rsplit(':').next().unwrap_or(urn).to_owned(),
            };
            if played.last() != Some(&clip) {
                played.push(clip);
            }
        }
        played
    }

    /// A state of a player in the middle of a parcel, `height` up, falling at `speed`.
    fn fallen(height: f32, speed: f32) -> rfc4::Movement {
        rfc4::Movement {
            position_x: 8.0,
            position_y: height,
            position_z: 8.0,
            velocity_y: -speed,
            is_grounded: speed == 0.0,
            is_falling: speed > 3.0,
            is_long_fall: speed > 8.0,
            ..Default::default()
        }
    }

    /// `count` states of a fall at `speed` that ends at `end` metres.
    fn fall_to(end: f32, speed: f32, count: usize) -> Vec<rfc4::Movement> {
        (0..count)
            .map(|k| fallen(end + speed * 0.1 * (count - 1 - k) as f32, speed))
            .collect()
    }

    #[test]
    fn a_player_without_scene_clips_is_drawn_in_its_long_fall_and_stun() {
        let mut sent = vec![fallen(14.0, 0.0); 3];
        sent.extend(fall_to(9.0, 9.0, 6));
        sent.extend(fall_to(0.9, 9.0, 9));
        let stunned = rfc4::Movement {
            is_stunned: true,
            ..fallen(0.0, 0.0)
        };
        sent.extend(vec![stunned; 7]);
        sent.extend(vec![fallen(0.0, 0.0); 5]);
        assert_eq!(
            clips_played(&sent),
            [
                "idle_male",
                "bafyown/longfallloop",
                "bafyown/hardlandingenter",
                "idle_male"
            ]
        );
    }

    #[test]
    fn a_player_without_scene_clips_is_drawn_in_its_slide() {
        let mut sent = vec![fallen(10.0, 0.0); 3];
        for (k, blend) in [0.0, 0.0, 0.7, 1.0, 1.0, 1.0, 0.3, 0.0]
            .into_iter()
            .enumerate()
        {
            sent.push(rfc4::Movement {
                slide_blend_value: blend,
                ..fallen(9.5 - 0.5 * k as f32, 5.0)
            });
        }
        assert_eq!(
            clips_played(&sent),
            ["idle_male", "jump", "bafyown/slide", "jump"]
        );
    }

    /// The server sends the slide blend at its nearest tier alone, so the end of a slide that
    /// leaves that tier never arrives: the landing ends it, or the jump off that landing when it
    /// falls between two updates, and the next fall shows as itself.
    #[test]
    fn a_slide_that_ends_far_away_does_not_show_in_the_next_fall() {
        let landing = vec![fallen(16.0, 0.0); 5];
        let jump = [6.0, 4.0, 2.0].map(|rise| fallen(17.5 - 0.25 * rise, -rise));
        for (case, end) in [("a landing", landing), ("a jump", jump.to_vec())] {
            let mut sent = vec![fallen(20.0, 0.0); 3];
            for (k, blend) in [0.0, 0.0, 1.0, 1.0, 1.0, 0.0, 0.0].into_iter().enumerate() {
                sent.push(rfc4::Movement {
                    slide_blend_value: blend,
                    ..fallen(19.5 - 0.5 * k as f32, 5.0)
                });
            }
            let far = 8;
            assert_eq!(sent[far - 1].slide_blend_value, 1.0);
            assert_eq!(sent[far].slide_blend_value, 0.0);
            sent.extend(end);
            sent.extend(fall_to(4.0, 12.0, 10));
            sent.extend(vec![
                rfc4::Movement {
                    is_stunned: true,
                    ..fallen(4.0, 0.0)
                };
                4
            ]);
            let mut played = clips_played_far_from(&sent, far);
            played.retain(|clip| clip.starts_with("bafyown/"));
            assert_eq!(
                played,
                [
                    "bafyown/slide",
                    "bafyown/longfallloop",
                    "bafyown/hardlandingenter"
                ],
                "{case}"
            );
        }
    }

    /// The sender keeps its jump count at 2 until it lands: the fall after a slide does not play
    /// the air jump again.
    #[test]
    fn a_slide_after_an_air_jump_ends_in_a_plain_fall() {
        let mut sent = vec![fallen(14.0, 0.0); 3];
        for (k, blend) in [0.0, 0.0, 0.0, 1.0, 1.0, 1.0, 0.0, 0.0, 0.0]
            .into_iter()
            .enumerate()
        {
            sent.push(rfc4::Movement {
                slide_blend_value: blend,
                jump_count: 2,
                ..fallen(13.5 - 0.5 * k as f32, 5.0)
            });
        }
        assert_eq!(
            clips_played(&sent),
            ["idle_male", "double_jump", "bafyown/slide", "jump"]
        );
    }

    /// A player whose client sends its scene's clip is drawn from the clip, whatever the fields
    /// beside it say.
    #[test]
    fn a_player_with_scene_clips_is_drawn_from_them_in_every_fall_state() {
        let clip = |file: &str, state: rfc4::Movement| rfc4::Movement {
            scene_driven_animation: Some(rfc4::SceneDrivenAnimation {
                scene_hash: Some("bafytheirs".to_owned()),
                content_hash: Some(file.to_owned()),
                r#loop: Some(true),
                speed: Some(1.0),
                ..Default::default()
            }),
            ..state
        };
        let mut sent = vec![clip("stand", fallen(17.4, 0.0)); 3];
        sent.extend(fall_to(12.0, 9.0, 6).into_iter().map(|s| clip("fall", s)));
        let slide = |state| rfc4::Movement {
            slide_blend_value: 1.0,
            ..state
        };
        let sliding = fall_to(9.0, 5.0, 5).into_iter().map(slide);
        sent.extend(sliding.map(|s| clip("slide", s)));
        sent.extend(fall_to(0.9, 9.0, 9).into_iter().map(|s| clip("fall", s)));
        let stunned = rfc4::Movement {
            is_stunned: true,
            ..fallen(0.0, 0.0)
        };
        sent.extend(vec![clip("landing", stunned); 7]);
        let played = clips_played(&sent);
        // before the playhead reaches the first state
        assert_eq!(played[0], "idle_male");
        assert_eq!(
            played[1..],
            ["stand", "fall", "slide", "fall", "landing"].map(|file| format!("bafytheirs/{file}"))
        );
    }

    /// One movement state with no receipt, stamped with the virtual clock, then the frames until
    /// the playhead reaches it.
    fn receive(app: &mut App, avatar: Entity, kind: Option<MoveKind>, grounded: bool) {
        let time = app.world().resource::<Time>().elapsed_secs_f64();
        let mut ev = event(avatar, time, 0.0, 0.0);
        announce(&mut ev, kind);
        ev.grounded = Some(grounded);
        app.world_mut().send_event(ev);
        app.update();
        until_played(app, avatar, time);
    }

    /// Frames until the playhead reaches server time `s`.
    fn until_played(app: &mut App, avatar: Entity, s: f64) {
        for _ in 0..100 {
            if t_play(app, avatar) >= s {
                return;
            }
            app.update();
        }
        panic!("the playhead did not reach {s}");
    }

    fn state(app: &App, avatar: Entity) -> (f64, MoveKind) {
        let d = app.world().get::<AvatarDynamicState>(avatar).unwrap();
        (d.jump_time, d.move_kind)
    }

    #[test]
    fn a_remote_jump_sets_the_take_off_time_once_and_keeps_it_while_airborne() {
        let (mut app, avatar) = app_with_avatar(STEP);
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
        let (mut app, avatar) = app_with_avatar(STEP);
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
        let (mut app, avatar) = app_with_avatar(STEP);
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
            let (mut app, avatar) = app_with_avatar(STEP);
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
        let (mut app, avatar) = app_with_avatar(STEP);
        receive(&mut app, avatar, Some(MoveKind::DoubleJump), false);
        receive(&mut app, avatar, Some(MoveKind::Jump), false);
        assert_ne!(state(&app, avatar).1, MoveKind::DoubleJump);
    }

    /// Vertical acceleration of the jump arcs below, m/s².
    const GRAVITY: f32 = -20.0;

    /// A Pulse delta of a sender at `position` moving at `velocity`, announcing `kind`, that took
    /// 20 ms plus [`jitter`]`(k)` to reach the transport.
    fn delta(
        app: &App,
        avatar: Entity,
        (s, k): (f64, usize),
        (position, velocity): (Vec3, Vec3),
        grounded: bool,
        kind: Option<MoveKind>,
    ) -> (f64, PlayerPositionEvent) {
        let mut ev = event(avatar, s, 0.0, 0.0);
        ev.translation = DclTranslation::from_bevy_translation(position);
        ev.velocity = velocity;
        ev.grounded = Some(grounded);
        announce(&mut ev, kind);
        let received = s - SERVER_AHEAD + 0.020 + jitter(k);
        pulse(app, ev, PulseSampleKind::Delta, 0, received)
    }

    /// A sender walking along +x at 1 m/s, one delta per 100 ms from `s0`, that jumps at
    /// `s_jump` at `jump_speed` up announcing `kind`: the take-off is sent as it happens, the arc
    /// every 100 ms after it, the landing when the arc meets the ground again, and the walk on
    /// from there for a second. Returns the states and the landing's server time.
    fn walk_and_jump(
        app: &App,
        avatar: Entity,
        (s0, s_jump): (f64, f64),
        jump_speed: f32,
        kind: MoveKind,
    ) -> (Vec<(f64, PlayerPositionEvent)>, f64) {
        let at = |s: f64| Vec3::new((s - s0) as f32, 0.0, 0.0);
        let mut states = Vec::new();
        let mut k = 0;
        let mut push = |s, motion, grounded, kind| {
            states.push(delta(app, avatar, (s, k), motion, grounded, kind));
            k += 1;
        };
        let mut s = s0;
        while s < s_jump {
            push(s, (at(s), Vec3::X), true, None);
            s += 0.1;
        }
        let flight = f64::from(2.0 * jump_speed / -GRAVITY);
        let mut tau = 0.0;
        while tau < flight {
            let t = tau as f32;
            let height = jump_speed * t + 0.5 * GRAVITY * t * t;
            let velocity = Vec3::new(1.0, jump_speed + GRAVITY * t, 0.0);
            let position = at(s_jump + tau) + Vec3::Y * height;
            push(s_jump + tau, (position, velocity), false, Some(kind));
            tau += 0.1;
        }
        let s_land = s_jump + flight;
        let mut s = s_land;
        while s < s_land + 1.0 {
            push(s, (at(s), Vec3::X), true, None);
            s += 0.1;
        }
        (states, s_land)
    }

    /// One drawn frame of a remote avatar: its local time, playhead, height and movement state.
    #[derive(Clone, Copy, Debug)]
    struct Drawn {
        now: f64,
        t_play: f64,
        height: f32,
        jump_time: f64,
        airborne: bool,
        move_kind: MoveKind,
    }

    /// Plays `states` frame by frame until the playhead is a second past `until`.
    fn play(
        app: &mut App,
        avatar: Entity,
        states: Vec<(f64, PlayerPositionEvent)>,
        until: f64,
    ) -> Vec<Drawn> {
        let mut feed = feed(states);
        until_first_state(app, avatar, &mut feed);
        let mut drawn = Vec::new();
        while t_play(app, avatar) < until + 1.0 {
            frame(app, &mut feed);
            let dynamics = app.world().get::<AvatarDynamicState>(avatar).unwrap();
            drawn.push(Drawn {
                now: app.world().resource::<Time>().elapsed_secs_f64(),
                t_play: t_play(app, avatar),
                height: app.world().get::<Transform>(avatar).unwrap().translation.y,
                jump_time: dynamics.jump_time,
                airborne: dynamics.ground_height > 0.0,
                move_kind: dynamics.move_kind,
            });
        }
        drawn
    }

    /// The first frame whose playhead reached server time `s`.
    fn reaching(drawn: &[Drawn], s: f64) -> usize {
        drawn.iter().position(|d| d.t_play >= s).unwrap()
    }

    /// The local time the playhead reached `s`, between the frames before and at [`reaching`].
    fn reached_at(drawn: &[Drawn], s: f64) -> f64 {
        let i = reaching(drawn, s);
        let (a, b) = (drawn[i - 1], drawn[i]);
        a.now + (b.now - a.now) * (s - a.t_play) / (b.t_play - a.t_play)
    }

    /// The take-off of a remote jump is the moment the playhead reaches the state that started
    /// it, within a frame: the take-off clip starts as the body leaves the ground, not a playback
    /// delay before it.
    #[test]
    fn the_take_off_is_the_moment_the_playhead_reaches_it() {
        let (mut app, avatar) = app_with_avatar(FRAME);
        let s0 = SERVER_AHEAD + 0.5;
        let s_jump = s0 + 1.55;
        let (states, s_land) = walk_and_jump(&app, avatar, (s0, s_jump), 8.9, MoveKind::Jump);
        let drawn = play(&mut app, avatar, states, s_land);

        let expected = reached_at(&drawn, s_jump);
        let set = drawn
            .iter()
            .find(|d| d.jump_time > 0.0)
            .expect("the take-off was never set");
        let frame = FRAME.as_secs_f64();
        assert!(
            (set.jump_time - expected).abs() <= frame,
            "the take-off is at {}, the playhead reached it at {expected}",
            set.jump_time
        );
        assert!(
            (0.0..=frame).contains(&(set.now - expected)),
            "the take-off was set at {}, the playhead reached it at {expected}",
            set.now
        );
    }

    /// The movement state changes in the frame the body is drawn at the state that changes it,
    /// within one frame: airborne as the body leaves the ground, and grounded as it lands, not a
    /// metre above it.
    #[test]
    fn the_movement_state_changes_with_the_body_within_a_frame() {
        let (mut app, avatar) = app_with_avatar(FRAME);
        let s0 = SERVER_AHEAD + 0.5;
        let s_jump = s0 + 1.55;
        let (states, s_land) = walk_and_jump(&app, avatar, (s0, s_jump), 8.9, MoveKind::Jump);
        let drawn = play(&mut app, avatar, states, s_land);

        let lift_off = drawn.iter().position(|d| d.airborne).unwrap();
        let reached = reaching(&drawn, s_jump);
        assert!(
            lift_off.abs_diff(reached) <= 1,
            "airborne in frame {lift_off}, the playhead reached the take-off in frame {reached}"
        );
        assert!(
            drawn[..lift_off].iter().all(|d| d.height.abs() < 1e-3),
            "the body left the ground before the state did"
        );
        let landing = lift_off + drawn[lift_off..].iter().position(|d| !d.airborne).unwrap();
        let reached = reaching(&drawn, s_land);
        assert!(
            landing.abs_diff(reached) <= 1,
            "grounded in frame {landing}, the playhead reached the landing in frame {reached}"
        );
        // One frame of the fall, 8.9 m/s, above the ground at most.
        let height = drawn[landing].height;
        assert!(
            height < 0.16,
            "the avatar landed {height} m above the ground"
        );
    }

    /// A count that goes from 0 to 2 within one server tick, in the air, is the take-off and the
    /// air jump at once: the air jump plays from the frame the playhead reaches it.
    #[test]
    fn a_count_from_none_to_two_in_one_tick_plays_the_air_jump() {
        let (mut app, avatar) = app_with_avatar(FRAME);
        let s0 = SERVER_AHEAD + 0.5;
        let s_jump = s0 + 1.55;
        let (states, s_land) = walk_and_jump(&app, avatar, (s0, s_jump), 8.9, MoveKind::DoubleJump);
        let drawn = play(&mut app, avatar, states, s_land);

        let air_jump = drawn
            .iter()
            .position(|d| d.move_kind == MoveKind::DoubleJump)
            .expect("the air jump never played");
        let reached = reaching(&drawn, s_jump);
        assert!(
            air_jump.abs_diff(reached) <= 1,
            "the air jump played from frame {air_jump}, the playhead reached it in frame {reached}"
        );
        let expected = reached_at(&drawn, s_jump);
        let take_off = drawn[air_jump].jump_time;
        assert!(
            (take_off - expected).abs() <= FRAME.as_secs_f64(),
            "the take-off is at {take_off}, the playhead reached it at {expected}"
        );
        let landing = reaching(&drawn, s_land);
        assert!(drawn[landing + 1..]
            .iter()
            .all(|d| d.move_kind != MoveKind::DoubleJump && d.jump_time < 0.0));
    }

    /// A hop shorter than a frame: its take-off and its landing arrive together and a long frame
    /// passes both. The jump is still shown, in that frame, and the landing in the next.
    #[test]
    fn a_hop_passed_within_one_frame_still_plays_the_jump() {
        let (mut app, avatar) = app_with_avatar(FRAME);
        let s0 = SERVER_AHEAD + 0.5;
        let s_jump = s0 + 1.55;
        // 0.8 m/s up lands 80 ms later.
        let (mut states, s_land) = walk_and_jump(&app, avatar, (s0, s_jump), 0.8, MoveKind::Jump);
        // The take-off waited for its landing in the transport.
        let r_land = states
            .iter()
            .find(|(_, ev)| ev.timestamp == s_land)
            .unwrap()
            .0;
        for (r, ev) in &mut states {
            if ev.timestamp == s_jump {
                *r = r_land;
                ev.receipt.as_mut().unwrap().received_at =
                    app.world().resource::<Time<Real>>().first_update().unwrap()
                        + Duration::from_secs_f64(r_land);
            }
        }
        let mut feed = feed(states);
        until_first_state(&mut app, avatar, &mut feed);
        let longest_step = 1.25 * FRAME.as_secs_f64();
        while t_play(&app, avatar) + longest_step < s_jump {
            frame(&mut app, &mut feed);
            assert!(state(&app, avatar).0 < 0.0);
        }
        assert!(t_play(&app, avatar) < s_jump);

        let long = Duration::from_millis(150);
        app.insert_resource(TimeUpdateStrategy::ManualDuration(long));
        let until = real_now(&app) + long.as_secs_f64();
        while feed.front().is_some_and(|(r, _)| *r <= until) {
            let (_, ev) = feed.pop_front().unwrap();
            app.world_mut().send_event(ev);
        }
        app.update();
        assert!(
            t_play(&app, avatar) > s_land,
            "the long frame did not pass the hop"
        );
        let now = app.world().resource::<Time>().elapsed_secs_f64();
        let (jump_time, _) = state(&app, avatar);
        assert!(
            jump_time > now - long.as_secs_f64(),
            "the hop was not shown: take-off {jump_time} at {now}"
        );
        let airborne = |app: &App| {
            app.world()
                .get::<AvatarDynamicState>(avatar)
                .unwrap()
                .ground_height
                > 0.0
        };
        assert!(airborne(&app));

        app.insert_resource(TimeUpdateStrategy::ManualDuration(FRAME));
        frame(&mut app, &mut feed);
        assert!(!airborne(&app));
        assert!(state(&app, avatar).0 < 0.0);
    }

    /// A sender running at 10 m/s sends a blend of 3: its avatar plays the run gait, where its
    /// speed alone reads a jog.
    #[test]
    fn a_sender_at_ten_metres_a_second_plays_the_run_gait() {
        let (mut app, avatar) = app_with_avatar(FRAME);
        let s0 = SERVER_AHEAD + 0.5;
        let states = (0..20)
            .map(|k| {
                let s = s0 + 0.1 * k as f64;
                let mut ev = event(avatar, s, k as f32, 10.0);
                ev.movement_blend = 3.0;
                let received = s - SERVER_AHEAD + 0.020 + jitter(k);
                pulse(&app, ev, PulseSampleKind::Delta, 0, received)
            })
            .collect();
        let mut feed = feed(states);
        until_first_state(&mut app, avatar, &mut feed);
        for _ in 0..200 {
            if t_play(&app, avatar) >= s0 + 1.0 {
                break;
            }
            frame(&mut app, &mut feed);
        }
        assert!(t_play(&app, avatar) >= s0 + 1.0);
        let gait = *app.world().get::<RemoteGait>(avatar).unwrap();
        assert_eq!(gait.move_kind(), Some(MoveKind::Run), "{gait:?}");
        let (clip, _) = crate::animate::gait_clip(MoveKind::Run).unwrap();
        assert_eq!(*clip, collectibles::EmoteUrn::new("run").unwrap());
    }

    /// The gait of a blend as Pulse quantizes it: a walk or a jog at the top of its range
    /// arrives a little above its index and keeps its gait.
    #[test]
    fn the_gait_of_a_quantized_blend() {
        let quantized = |k: f32| Some(3.0 * k / 31.0);
        for (blend, gait) in [
            (Some(0.0), Some(MoveKind::Idle)),
            (quantized(10.0), Some(MoveKind::Walk)),
            (quantized(16.0), Some(MoveKind::Jog)),
            (quantized(21.0), Some(MoveKind::Jog)),
            (quantized(26.0), Some(MoveKind::Run)),
            (Some(3.0), Some(MoveKind::Run)),
            (None, None),
        ] {
            assert_eq!(RemoteGait(blend).move_kind(), gait, "{blend:?}");
        }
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

    /// A sender that stops while its playhead still closes on a delay that fell: past the stop
    /// the path is at rest, and the playhead goes on easing to its goal there without a jump,
    /// the avatar drawn where it stood.
    #[test]
    fn a_playhead_closing_on_its_goal_eases_on_once_the_avatar_stops() {
        let (mut app, avatar) = app_with_avatar(FRAME);
        // A set delay starts 100 ms longer and is set back after the first state: the playhead
        // plays faster for over a second.
        let mut playback = app.world_mut().resource_mut::<RemotePlayback>();
        playback.delay.measured = false;
        playback.delay.set += 0.1;
        let s0 = SERVER_AHEAD + 0.5;
        let mut states = walk(&app, avatar, (s0, 0.0), 10, 0, SERVER_AHEAD);
        let s_stop = s0 + 1.0;
        let r_stop = s_stop - SERVER_AHEAD + 0.020 + jitter(10);
        let stop = event(avatar, s_stop, 1.0, 0.0);
        states.push(pulse(&app, stop, PulseSampleKind::Delta, 0, r_stop));
        let mut feed = feed(states);
        until_first_state(&mut app, avatar, &mut feed);
        app.world_mut().resource_mut::<RemotePlayback>().delay.set -= 0.1;

        let dt = FRAME.as_secs_f64();
        let mut previous: Option<PlayheadStep> = None;
        let mut stopped = false;
        while real_now(&app) < r_stop + 1.5 {
            frame(&mut app, &mut feed);
            let timeline = timeline(&app, avatar);
            let step = timeline.step.unwrap();
            let Some(before) = previous.replace(step) else {
                continue;
            };
            // Until the frame starts past the stop, the avatar walks.
            if before.t_play + dt < s_stop {
                continue;
            }
            if !stopped {
                assert!(
                    before.rate > 1.0,
                    "the playhead was not closing on its goal at the stop: rate {}",
                    before.rate
                );
                stopped = true;
            }
            assert!(!step.hard_reset, "the playhead jumped at rest");
            assert!(step.rate >= 1.0, "rate {} at rest", step.rate);
            let x = rendered_x(&app, avatar);
            assert!(
                (x - 1.0).abs() < 1e-4,
                "the standing avatar is drawn at {x}"
            );
        }
        assert!(stopped, "the playhead did not reach the stop");
    }
}
