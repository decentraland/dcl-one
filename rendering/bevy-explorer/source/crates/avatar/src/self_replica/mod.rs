//! The self replica: a ghost of this client's own player beside it, played from what this client
//! sends the other players, sent back through a model of the network between two clients
//! ([`loopback`], under the conditions `/net_impair` sets) into the receive path that plays remote
//! avatars (`foreign_dynamics`, then `animate`). It shows, and records, what another player sees
//! of this one.
//!
//! The ghost is a remote avatar to that receive path and to nothing else: it is no
//! `ForeignPlayer`, so comms holds nothing of it, scenes do not see it and nothing of it goes out.
//! Its states play on a clock of their own, as a sender's own clock does, apart from the Pulse
//! connection's clock that every real remote avatar shares.
//!
//! Each frame, in order: the server model's ticks due and what reached the observer by now are
//! handed to the ghost as the transports hand a remote player's (`PreUpdate`); the frames
//! `broadcast_position` sent this frame go into the loopback (`PostUpdate`); the player and the
//! ghost are recorded as drawn ([`record`], `Last`).

pub(crate) mod loopback;
pub(crate) mod server;

mod impair;
mod record;

use std::{collections::VecDeque, time::Duration};

use alloy_core::primitives::Address;
use bevy::{
    animation::graph::AnimationNodeType, app::Propagate, platform::collections::HashMap,
    prelude::*, render::view::RenderLayers,
};
use bevy_console::ConsoleCommand;
use common::{
    dynamics::landed,
    structs::{
        AvatarDynamicState, Clips, ForeignAvatar, HeadSync, MoveKind, PointAtSync, PrimaryUser,
        SceneDrivenAnim,
    },
};
use comms::{
    broadcast_position::SentFrames,
    global_crdt::{
        position_event, scene_anim_event, PlayerPositionEvent, PlayerSceneAnimEvent,
        RemoteAnimState,
    },
    pulse::{from_movement, PulseParcelGrid, PulseReceipt},
};
use console::{AddDebugSection, DebugInput, DebugInputKind, DebugSection, DoAddConsoleCommand};
use dcl_component::proto_components::kernel::comms::rfc4;
use serde_json::{json, Value};
use wallet::Wallet;

use crate::{
    animate::{ActiveEmote, ActiveEmoteSource, AvatarAnimPlayer},
    foreign_dynamics::{RemoteTimeline, SENDER_CLOCK_EPOCH},
    remote_timeline::delay::DelayMode,
    AvatarSelection, AvatarShape,
};
use impair::{from_now, impairment_json, Changes, Impairment};
use loopback::{Arrival, Loopback};
use record::{FrameIo, PlayingClip, Selection, Side};
use server::TICK_SECS;

/// Lines kept for `drain` at most, about ten minutes of frames at 60 per second; past it the
/// oldest go.
const MAX_WAITING_LINES: usize = 36_000;
/// How far east the ghost is drawn from where it plays by default, metres: beside the player,
/// not inside it.
const DEFAULT_OFFSET_EAST: f32 = 1.0;

pub struct SelfReplicaPlugin;

impl Plugin for SelfReplicaPlugin {
    fn build(&self, app: &mut App) {
        add_replica_systems(app);
        app.add_console_command::<SelfReplicaCommand, _>(self_replica_command)
            .add_console_command::<NetImpairCommand, _>(net_impair_command)
            .add_debug_section(DebugSection {
                title: "Self replica",
                query: "/self_replica status",
                fields: &[
                    ("Running", "running"),
                    ("Network conditions", "net.profile"),
                    ("Ghost placed", "ghost.placed"),
                    ("Ghost delay mode", "delayMode"),
                    ("Ghost playback delay target (s)", "ghost.play.d"),
                    ("Ghost playback rate", "ghost.play.rate"),
                    ("Frames recorded", "recording.frames"),
                    ("Lines waiting to be drained", "recording.waiting"),
                    ("Pulse inputs lost on the way up", "links.pulseUp.lost"),
                    (
                        "Pulse messages lost on the way down",
                        "links.pulseDown.lost",
                    ),
                ],
                actions: &[],
                inputs: &[
                    DebugInput {
                        label: "Ghost",
                        field: "running",
                        command: "/self_replica {value}",
                        kind: DebugInputKind::ActionButton {
                            enable: ("Start", "start"),
                            disable: ("Stop", "stop"),
                        },
                    },
                    DebugInput {
                        label: "Network conditions",
                        field: "net.profile",
                        command: "/net_impair {value}",
                        kind: DebugInputKind::Select(&[
                            ("Clean", "clean"),
                            ("N0: 5 ms", "n0"),
                            ("N1: 40 ± 10 ms", "n1"),
                            ("N2: poor Wi-Fi", "n2"),
                            ("N3: 10% loss", "n3"),
                            ("N4: 500 ms stall", "n4"),
                            ("N5: LiveKit 150 ms late", "n5-livekit-late"),
                            ("N5: Pulse 150 ms late", "n5-pulse-late"),
                            ("N6: 150 ± 30 ms", "n6"),
                        ]),
                    },
                ],
            });
    }
}

fn add_replica_systems(app: &mut App) {
    app.init_resource::<SelfReplica>()
        .init_resource::<Impairment>()
        .add_systems(PreUpdate, deliver_to_ghost)
        .add_systems(PostUpdate, send_to_loopback)
        .add_systems(Last, record_frame);
}

/// Marks the self replica's ghost.
#[derive(Component)]
pub(crate) struct SelfReplicaGhost;

/// Where the recording goes: kept for `drain`, or written to a file as it goes.
#[derive(Default)]
struct Recording {
    waiting: VecDeque<String>,
    frames: u64,
    dropped: u64,
    #[cfg(not(target_arch = "wasm32"))]
    file: Option<(String, std::io::BufWriter<std::fs::File>)>,
    write_error: Option<String>,
}

impl Recording {
    fn push(&mut self, line: String) {
        #[cfg(not(target_arch = "wasm32"))]
        if let Some((_, file)) = self.file.as_mut() {
            use std::io::Write as _;
            if self.write_error.is_none() {
                if let Err(e) = writeln!(file, "{line}") {
                    self.write_error = Some(e.to_string());
                }
            }
            return;
        }
        if self.waiting.len() >= MAX_WAITING_LINES {
            self.waiting.pop_front();
            self.dropped += 1;
        }
        self.waiting.push_back(line);
    }

    fn drain(&mut self) -> String {
        self.waiting.drain(..).collect::<Vec<_>>().join("\n")
    }

    fn out(&self) -> Option<&str> {
        #[cfg(not(target_arch = "wasm32"))]
        if let Some((path, _)) = &self.file {
            return Some(path);
        }
        None
    }

    fn flush(&mut self) {
        #[cfg(not(target_arch = "wasm32"))]
        if let Some((_, file)) = self.file.as_mut() {
            use std::io::Write as _;
            if let Err(e) = file.flush() {
                self.write_error.get_or_insert(e.to_string());
            }
        }
    }

    fn json(&self) -> Value {
        json!({
            "frames": self.frames,
            "waiting": self.waiting.len(),
            "dropped": self.dropped,
            "out": self.out(),
            "writeError": self.write_error,
        })
    }
}

struct Run {
    ghost: Entity,
    loopback: Loopback,
    /// Real seconds at the start: zero on the loopback's clock and the recording's.
    start_real: f64,
    next_tick_ms: f64,
    wallet: Address,
    offset_east: f32,
    delay_mode: DelayMode,
    seed: u64,
    anim_state: RemoteAnimState,
    io: FrameIo,
    /// The movement scene's clips by urn, named by their files, from the player's requests.
    clip_names: HashMap<String, String>,
}

impl Run {
    fn now_ms(&self, real: &Time<Real>) -> f64 {
        (real.elapsed_secs_f64() - self.start_real) * 1000.0
    }
}

#[derive(Resource, Default)]
pub(crate) struct SelfReplica {
    run: Option<Run>,
    /// The running recording, or the last one, until the next start.
    recording: Recording,
}

/// How a run starts.
struct StartOptions {
    offset_east: f32,
    seed: u64,
    delay_mode: DelayMode,
    out: Option<String>,
}

/// The delay mode a name gives: `responsive` or `smooth`.
fn delay_mode(name: &str) -> Result<DelayMode, String> {
    match name.to_ascii_lowercase().as_str() {
        "responsive" => Ok(DelayMode::Responsive),
        "smooth" => Ok(DelayMode::Smooth),
        other => Err(format!("delay mode `{other}`: use responsive or smooth")),
    }
}

fn open_out(path: Option<String>) -> Result<Recording, String> {
    let Some(path) = path else {
        return Ok(Recording::default());
    };
    #[cfg(not(target_arch = "wasm32"))]
    {
        let file = std::fs::File::create(&path)
            .map_err(|e| format!("cannot write the recording to `{path}`: {e}"))?;
        Ok(Recording {
            file: Some((path, std::io::BufWriter::new(file))),
            ..Default::default()
        })
    }
    #[cfg(target_arch = "wasm32")]
    {
        Err(format!(
            "cannot write `{path}` from the web client: leave out --out and drain the recording"
        ))
    }
}

/// Spawn the ghost where the player stands and start the loopback and the recording.
#[allow(clippy::too_many_arguments)]
fn start(
    commands: &mut Commands,
    replica: &mut SelfReplica,
    player: (&GlobalTransform, &AvatarShape),
    impairment: &Impairment,
    real: &Time<Real>,
    wallet: Option<Address>,
    options: StartOptions,
) -> Result<Value, String> {
    if replica.run.is_some() {
        return Err("the self replica is running: /self_replica stop first".to_owned());
    }
    let mut recording = open_out(options.out)?;
    let (transform, shape) = player;
    let (_, rotation, translation) = transform.to_scale_rotation_translation();
    let mut shape = shape.clone();
    // no nametag: the ghost is nobody else
    shape.0.name = None;
    let ghost = commands
        .spawn((
            Name::new("self replica"),
            SelfReplicaGhost,
            ForeignAvatar,
            Transform::from_translation(translation + Vec3::X * options.offset_east)
                .with_rotation(rotation),
            Visibility::default(),
            Propagate(RenderLayers::default()),
            HeadSync::default(),
            PointAtSync::default(),
            shape.clone(),
            AvatarSelection {
                scene: None,
                shape,
                automatic_delete: false,
                disable_dither: false,
            },
        ))
        .id();
    commands.insert_resource(SentFrames::default());

    let start_real = real.elapsed_secs_f64();
    let clock = real.first_update().unwrap_or(real.startup())
        + Duration::from_secs_f64(start_real.max(0.0));
    let wallet = wallet.unwrap_or(Address::ZERO);
    let header = json!({
        "type": "header",
        "format": record::FORMAT,
        "clock": "real seconds since the start",
        "tickMs": TICK_SECS * 1000.0,
        "seed": options.seed,
        "offsetEast": options.offset_east,
        "delayMode": record::delay_mode_name(options.delay_mode),
        "net": impairment_json(impairment),
    });
    recording.push(header.to_string());
    let reply = json!({
        "started": true,
        "ghost": format!("{ghost:?}"),
        "net": impairment_json(impairment),
        "seed": options.seed,
        "offsetEast": options.offset_east,
        "delayMode": record::delay_mode_name(options.delay_mode),
        "out": recording.out(),
    });
    replica.recording = recording;
    replica.run = Some(Run {
        ghost,
        loopback: Loopback::new(&from_now(&impairment.net, 0.0), options.seed, wallet, clock),
        start_real,
        // the server's first tick comes a tick after the start
        next_tick_ms: TICK_SECS * 1000.0,
        wallet,
        offset_east: options.offset_east,
        delay_mode: options.delay_mode,
        seed: options.seed,
        anim_state: RemoteAnimState::default(),
        io: FrameIo::default(),
        clip_names: HashMap::default(),
    });
    Ok(reply)
}

/// Despawn the ghost and end the recording with its footer. What is left of it stays for
/// `drain` until the next start.
fn stop(commands: &mut Commands, replica: &mut SelfReplica) -> Option<Value> {
    let run = replica.run.take()?;
    commands.entity(run.ghost).try_despawn();
    commands.remove_resource::<SentFrames>();
    let links = record::links_json(&run.loopback.stats());
    let recording = &mut replica.recording;
    let footer = json!({
        "type": "footer",
        "frames": recording.frames,
        "dropped": recording.dropped,
        "links": links,
    });
    recording.push(footer.to_string());
    recording.flush();
    Some(json!({
        "stopped": true,
        "recording": recording.json(),
        "links": links,
    }))
}

/// Show a ghost of the player beside it, played from what this client sends other players
/// through the network conditions `/net_impair` sets and the receive path of remote avatars, and
/// record both frame by frame on one clock. `start` replies once the ghost is spawned; `drain`
/// replies with the recording's lines since the last drain (JSON Lines, the header first);
/// `status` replies JSON; `stop` removes the ghost and ends the recording with its footer
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/self_replica")]
struct SelfReplicaCommand {
    /// `start`, `stop`, `status` or `drain`
    action: String,
    /// start: metres east of where it plays the ghost is drawn (1 by default; 0 draws it where
    /// it plays)
    #[arg(long, allow_hyphen_values = true)]
    offset: Option<f32>,
    /// start: the seed of the network model's draws (1 by default)
    #[arg(long)]
    seed: Option<u64>,
    /// start: the ghost's delay mode, `responsive` (remote avatars' own, the default) or `smooth`
    #[arg(long)]
    delay_mode: Option<String>,
    /// start: write the recording to this file as it goes instead of keeping it for `drain`
    /// (native client only)
    #[arg(long)]
    out: Option<String>,
}

#[allow(clippy::too_many_arguments)]
fn self_replica_command(
    mut input: ConsoleCommand<SelfReplicaCommand>,
    mut commands: Commands,
    mut replica: ResMut<SelfReplica>,
    impairment: Res<Impairment>,
    player: Query<(&GlobalTransform, Option<&AvatarShape>), With<PrimaryUser>>,
    ghosts: Query<(&GlobalTransform, Option<&RemoteTimeline>), With<SelfReplicaGhost>>,
    real: Res<Time<Real>>,
    wallet: Res<Wallet>,
) {
    let Some(Ok(command)) = input.take() else {
        return;
    };
    match command.action.as_str() {
        "start" => {
            let options = (|| {
                let offset_east = command.offset.unwrap_or(DEFAULT_OFFSET_EAST);
                if !offset_east.is_finite() || offset_east.abs() > 100.0 {
                    return Err(format!("--offset {offset_east} is not within 100 m"));
                }
                Ok(StartOptions {
                    offset_east,
                    seed: command.seed.unwrap_or(1),
                    delay_mode: command
                        .delay_mode
                        .as_deref()
                        .map(delay_mode)
                        .transpose()?
                        .unwrap_or_default(),
                    out: command.out.clone(),
                })
            })();
            let result = options.and_then(|options| {
                let Ok((transform, Some(shape))) = player.single() else {
                    return Err("the player has no avatar yet".to_owned());
                };
                start(
                    &mut commands,
                    &mut replica,
                    (transform, shape),
                    &impairment,
                    &real,
                    wallet.address(),
                    options,
                )
            });
            match result {
                Ok(reply) => input.reply_ok(reply.to_string()),
                Err(e) => input.reply_failed(e),
            }
        }
        "stop" => match stop(&mut commands, &mut replica) {
            Some(reply) => input.reply_ok(reply.to_string()),
            None => input.reply_ok(json!({"stopped": false}).to_string()),
        },
        "status" => input.reply_ok(status(&replica, &impairment, &ghosts).to_string()),
        "drain" => input.reply_ok(replica.recording.drain()),
        other => input.reply_failed(format!(
            "action `{other}`: use start, stop, status or drain"
        )),
    }
}

fn status(
    replica: &SelfReplica,
    impairment: &Impairment,
    ghosts: &Query<(&GlobalTransform, Option<&RemoteTimeline>), With<SelfReplicaGhost>>,
) -> Value {
    let mut report = json!({
        "running": replica.run.is_some(),
        "net": impairment_json(impairment),
        "recording": replica.recording.json(),
        "unavailable": {
            "ghost": "The self replica is not running",
            "links": "The self replica is not running",
        },
    });
    let Some(run) = &replica.run else {
        return report;
    };
    let ghost = ghosts.get(run.ghost).ok();
    let probe = ghost
        .and_then(|(_, timeline)| timeline)
        .map(RemoteTimeline::probe);
    report["seed"] = json!(run.seed);
    report["offsetEast"] = json!(run.offset_east);
    report["delayMode"] = json!(record::delay_mode_name(run.delay_mode));
    report["ghost"] = json!({
        "entity": format!("{:?}", run.ghost),
        "placed": probe.is_some(),
        "position": ghost.map(|(transform, _)| transform.translation().to_array()),
        "play": probe.as_ref().map(record::playback_json),
    });
    report["links"] = record::links_json(&run.loopback.stats());
    report["unavailable"] = json!({
        "ghost.play": "No state has reached the ghost yet",
    });
    report
}

/// Set the conditions of the self replica's network, and only those: this client's own
/// connections are left as they are. A profile names the replication rig's conditions, and the
/// options change any of their parameters, on both paths or the one `--path` names; a running
/// replica takes them from its next send on. Without arguments, replies the current ones
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/net_impair")]
struct NetImpairCommand {
    /// `clean`, `n0` to `n6` (`n5-livekit-late`, `n5-pulse-late`) or `custom` (clean, with the
    /// non-reordering jitter)
    profile: Option<String>,
    /// One-way delay of each hop, milliseconds
    #[arg(long)]
    delay: Option<f64>,
    /// How far the delay varies, milliseconds: the bound either way (`uniform`) or the standard
    /// deviation (`nr`)
    #[arg(long)]
    jitter: Option<f64>,
    /// `uniform` (independent draws that can reorder) or `nr` (RFC 8868's non-reordering jitter:
    /// a late send holds back the ones behind it)
    #[arg(long)]
    jitter_shape: Option<String>,
    /// The share of sends delayed further by an exponential tail
    #[arg(long)]
    tail: Option<f64>,
    /// The tail's mean, milliseconds (100 by default)
    #[arg(long)]
    tail_mean: Option<f64>,
    /// The longest tail delay, milliseconds (1000 by default)
    #[arg(long)]
    tail_max: Option<f64>,
    /// The share of unreliable sends lost (reliable ones are sent again)
    #[arg(long)]
    loss: Option<f64>,
    /// The mean number of sends a loss lasts
    #[arg(long)]
    burst: Option<f64>,
    /// The share of sends held back so that later ones overtake them
    #[arg(long)]
    reorder: Option<f64>,
    /// How long a reordered send is held back, milliseconds
    #[arg(long)]
    reorder_ms: Option<f64>,
    /// The path the options change: `both` (the default), `pulse` or `livekit`
    #[arg(long)]
    path: Option<String>,
}

fn net_impair_command(
    mut input: ConsoleCommand<NetImpairCommand>,
    mut impairment: ResMut<Impairment>,
    mut replica: ResMut<SelfReplica>,
    real: Res<Time<Real>>,
) {
    let Some(Ok(command)) = input.take() else {
        return;
    };
    let changes = Changes {
        delay_ms: command.delay,
        jitter_ms: command.jitter,
        jitter_shape: command.jitter_shape.clone(),
        tail: command.tail,
        tail_mean_ms: command.tail_mean,
        tail_max_ms: command.tail_max,
        loss: command.loss,
        burst: command.burst,
        reorder: command.reorder,
        reorder_ms: command.reorder_ms,
        path: command.path.clone(),
    };
    let Some(profile) = command.profile.as_deref() else {
        if changes == Changes::default() {
            input.reply_ok(impairment_json(&impairment).to_string());
        } else {
            input.reply_failed("name the profile to change: /net_impair custom --delay 50");
        }
        return;
    };
    let mut new = match impair::impairment(profile, &changes) {
        Ok(new) => new,
        Err(e) => {
            input.reply_failed(e);
            return;
        }
    };
    new.label = label(&new.label, &changes);
    *impairment = new;
    let SelfReplica { run, recording } = &mut *replica;
    if let Some(run) = run {
        let now_ms = run.now_ms(&real);
        run.loopback.set_net(&from_now(&impairment.net, now_ms));
        recording.push(
            json!({
                "type": "net",
                "t": now_ms / 1000.0,
                "net": impairment_json(&impairment),
            })
            .to_string(),
        );
    }
    input.reply_ok(impairment_json(&impairment).to_string());
}

/// The profile and the options given, as `/net_impair` takes them.
fn label(profile: &str, changes: &Changes) -> String {
    let mut label = profile.to_owned();
    let numbers = [
        ("delay", changes.delay_ms),
        ("jitter", changes.jitter_ms),
        ("tail", changes.tail),
        ("tail-mean", changes.tail_mean_ms),
        ("tail-max", changes.tail_max_ms),
        ("loss", changes.loss),
        ("burst", changes.burst),
        ("reorder", changes.reorder),
        ("reorder-ms", changes.reorder_ms),
    ];
    for (name, value) in numbers {
        if let Some(value) = value {
            label.push_str(&format!(" --{name} {value}"));
        }
    }
    for (name, value) in [
        ("jitter-shape", &changes.jitter_shape),
        ("path", &changes.path),
    ] {
        if let Some(value) = value {
            label.push_str(&format!(" --{name} {value}"));
        }
    }
    label
}

/// The ghost's position event for a state that came back: the receive path's own, drawn
/// `offset_east` metres east, and timed on the ghost's own clock, apart from the Pulse
/// connection's.
fn ghost_position_event(
    movement: &rfc4::Movement,
    ghost: Entity,
    now: f64,
    timestamp: f64,
    teleport: bool,
    receipt: PulseReceipt,
    offset_east: f32,
) -> PlayerPositionEvent {
    let mut movement = movement.clone();
    movement.position_x += offset_east;
    let receipt = PulseReceipt {
        clock_epoch: SENDER_CLOCK_EPOCH,
        ..receipt
    };
    position_event(&movement, ghost, now, timestamp, teleport, Some(receipt))
}

/// Run the server model's ticks due, and hand the ghost what reached it by now as the transports
/// hand a remote player's.
fn deliver_to_ghost(
    mut replica: ResMut<SelfReplica>,
    real: Res<Time<Real>>,
    time: Res<Time>,
    mut positions: EventWriter<PlayerPositionEvent>,
    mut anims: EventWriter<PlayerSceneAnimEvent>,
    mut timelines: Query<&mut RemoteTimeline, With<SelfReplicaGhost>>,
) {
    let Some(run) = replica.run.as_mut() else {
        return;
    };
    let now_ms = run.now_ms(&real);
    while run.next_tick_ms <= now_ms {
        run.loopback.tick(run.next_tick_ms);
        run.next_tick_ms += TICK_SECS * 1000.0;
    }
    let now = time.elapsed_secs_f64();
    for (_, arrival) in run.loopback.deliver(now_ms) {
        match arrival {
            Arrival::Movement {
                movement,
                timestamp,
                teleport,
                receipt,
            } => {
                run.io.movements += 1;
                positions.write(ghost_position_event(
                    &movement,
                    run.ghost,
                    now,
                    timestamp,
                    teleport,
                    receipt,
                    run.offset_east,
                ));
            }
            Arrival::SceneAnim(anim) => {
                run.io.anims += 1;
                if let Some(event) =
                    scene_anim_event(&mut run.anim_state, run.ghost, run.wallet, anim, now)
                {
                    anims.write(event);
                }
            }
        }
    }
    if let Ok(mut timeline) = timelines.get_mut(run.ghost) {
        timeline.set_delay_mode(run.delay_mode);
    }
}

/// Put what `broadcast_position` sent this frame into the loopback, as the Pulse and LiveKit
/// transports take it.
fn send_to_loopback(
    mut replica: ResMut<SelfReplica>,
    tap: Option<ResMut<SentFrames>>,
    real: Res<Time<Real>>,
) {
    let (Some(run), Some(mut tap)) = (replica.run.as_mut(), tap) else {
        return;
    };
    let now_ms = run.now_ms(&real);
    for frame in tap.0.drain(..) {
        run.io.sent += 1;
        run.io.sent_anims += u32::from(frame.scene_driven_animation.is_some());
        let state = from_movement(&frame.movement, &PulseParcelGrid::default());
        run.loopback
            .send(now_ms, state, frame.scene_driven_animation);
    }
}

fn move_kind_name(kind: MoveKind) -> &'static str {
    match kind {
        MoveKind::Idle => "idle",
        MoveKind::Walk => "walk",
        MoveKind::Jog => "jog",
        MoveKind::Run => "run",
        MoveKind::Jump => "jump",
        MoveKind::DoubleJump => "double_jump",
        MoveKind::Falling => "falling",
        MoveKind::LongFalling => "long_falling",
        MoveKind::Glide => "glide",
        MoveKind::Emote => "emote",
    }
}

fn clip_name(urn: &str, names: &HashMap<String, String>) -> String {
    names.get(urn).cloned().unwrap_or_else(|| urn.to_owned())
}

fn selection(emote: &ActiveEmote, names: &HashMap<String, String>) -> Option<Selection> {
    let urn = emote.urn.as_str();
    (!urn.is_empty()).then(|| Selection {
        clip: clip_name(urn, names),
        source: match emote.source() {
            ActiveEmoteSource::SceneMovementAnim => "scene",
            ActiveEmoteSource::VelocitySelected => "velocity",
            ActiveEmoteSource::TriggeredEmote => "emote",
        },
        transition: emote.transition_seconds(),
    })
}

type Animators<'w, 's> = Query<
    'w,
    's,
    (
        &'static AnimationPlayer,
        &'static Clips,
        Option<&'static AnimationGraphHandle>,
    ),
>;

/// The full-body clips an avatar's animation player plays, `None` before it has one.
fn playing_clips(
    anim_player: Option<&AvatarAnimPlayer>,
    animators: &Animators,
    graphs: Option<&Assets<AnimationGraph>>,
    clips: Option<&Assets<AnimationClip>>,
    names: &HashMap<String, String>,
) -> Option<Vec<PlayingClip>> {
    let (animator, named, graph) = animators.get(anim_player?.0).ok()?;
    let graph = graph.and_then(|graph| graphs?.get(graph));
    Some(
        animator
            .playing_animations()
            .filter_map(|(ix, active)| {
                let (urn, _) = named.named.iter().find(|(_, (node, _))| node == ix)?;
                let duration = graph
                    .and_then(|graph| graph.get(*ix))
                    .and_then(|node| match &node.node_type {
                        AnimationNodeType::Clip(clip) => clips?.get(clip),
                        _ => None,
                    })
                    .map_or(0.0, AnimationClip::duration);
                Some(PlayingClip {
                    clip: clip_name(urn, names),
                    weight: active.weight(),
                    seek: active.seek_time(),
                    duration,
                    speed: if active.is_paused() {
                        0.0
                    } else {
                        active.speed()
                    },
                })
            })
            .collect(),
    )
}

/// Record the player and the ghost as this frame draws them.
#[allow(clippy::too_many_arguments)]
fn record_frame(
    mut replica: ResMut<SelfReplica>,
    real: Res<Time<Real>>,
    player: Query<
        (
            &GlobalTransform,
            &AvatarDynamicState,
            Option<&ActiveEmote>,
            Option<&AvatarAnimPlayer>,
            Option<&SceneDrivenAnim>,
        ),
        With<PrimaryUser>,
    >,
    ghosts: Query<
        (
            &GlobalTransform,
            &AvatarDynamicState,
            Option<&ActiveEmote>,
            Option<&AvatarAnimPlayer>,
            &RemoteTimeline,
        ),
        With<SelfReplicaGhost>,
    >,
    animators: Animators,
    graphs: Option<Res<Assets<AnimationGraph>>>,
    clips: Option<Res<Assets<AnimationClip>>>,
) {
    let SelfReplica { run, recording } = &mut *replica;
    let Some(run) = run.as_mut() else {
        return;
    };
    let Ok((transform, dynamics, emote, anim_player, scene_anim)) = player.single() else {
        return;
    };
    if let Some(request) = scene_anim
        .and_then(|anim| anim.active.as_ref())
        .filter(|request| !request.src.is_empty())
    {
        if !run.clip_names.contains_key(&request.urn) {
            run.clip_names
                .insert(request.urn.clone(), record::src_stem(&request.src));
        }
    }
    let names = &run.clip_names;
    let side = |transform: &GlobalTransform,
                dynamics: &AvatarDynamicState,
                emote: Option<&ActiveEmote>,
                anim_player: Option<&AvatarAnimPlayer>,
                offset: Vec3| Side {
        pos: transform.translation() - offset,
        yaw: transform.rotation().to_euler(EulerRot::YXZ).0.to_degrees(),
        vel: dynamics.velocity,
        kind: move_kind_name(dynamics.move_kind),
        grounded: landed(dynamics.ground_height),
        jump: dynamics.jump_time > 0.0,
        selection: emote.and_then(|emote| selection(emote, names)),
        clips: playing_clips(
            anim_player,
            &animators,
            graphs.as_deref(),
            clips.as_deref(),
            names,
        ),
    };
    let player_side = side(transform, dynamics, emote, anim_player, Vec3::ZERO);
    let ghost =
        ghosts
            .get(run.ghost)
            .ok()
            .map(|(transform, dynamics, emote, anim_player, timeline)| {
                (
                    side(
                        transform,
                        dynamics,
                        emote,
                        anim_player,
                        Vec3::X * run.offset_east,
                    ),
                    timeline.probe(),
                )
            });
    let line = record::frame_line(
        recording.frames,
        run.now_ms(&real) / 1000.0,
        real.delta_secs_f64(),
        &player_side,
        ghost.as_ref().map(|(side, probe)| (side, probe)),
        &run.io,
    );
    recording.push(line);
    recording.frames += 1;
    run.io = FrameIo::default();
}

#[cfg(test)]
mod tests {
    use bevy::{ecs::system::RunSystemOnce, time::TimeUpdateStrategy, transform::TransformPlugin};
    use comms::{broadcast_position::BroadcastPositionPlugin, global_crdt::ForeignPlayer};

    use super::*;
    use crate::{foreign_dynamics::add_playback_systems, link_sim::Net};

    /// 60 frames a second.
    const FRAME: Duration = Duration::from_micros(16_667);
    /// How fast the player walks east, metres per second.
    const SPEED: f32 = 2.0;

    /// The client's sender and remote avatar playback with the self replica, and a player
    /// standing at the origin.
    fn app() -> (App, Entity) {
        let mut app = App::new();
        app.add_plugins((MinimalPlugins, TransformPlugin))
            .insert_resource(TimeUpdateStrategy::ManualDuration(FRAME))
            .init_resource::<Wallet>()
            .add_event::<PlayerPositionEvent>()
            .add_event::<PlayerSceneAnimEvent>()
            .add_plugins(BroadcastPositionPlugin);
        add_playback_systems(&mut app);
        add_replica_systems(&mut app);
        let player = app
            .world_mut()
            .spawn((
                PrimaryUser::default(),
                Transform::default(),
                GlobalTransform::default(),
                AvatarDynamicState::default(),
                AvatarShape(Default::default()),
            ))
            .id();
        app.update();
        (app, player)
    }

    fn start_run(app: &mut App, net: Net, offset_east: f32) {
        app.insert_resource(Impairment {
            label: net.name.to_owned(),
            net,
        });
        app.world_mut()
            .run_system_once(
                move |mut commands: Commands,
                      mut replica: ResMut<SelfReplica>,
                      impairment: Res<Impairment>,
                      player: Query<(&GlobalTransform, &AvatarShape), With<PrimaryUser>>,
                      real: Res<Time<Real>>| {
                    start(
                        &mut commands,
                        &mut replica,
                        player.single().unwrap(),
                        &impairment,
                        &real,
                        None,
                        StartOptions {
                            offset_east,
                            seed: 1,
                            delay_mode: DelayMode::Responsive,
                            out: None,
                        },
                    )
                    .unwrap();
                },
            )
            .unwrap();
    }

    /// Walk the player east for `secs`, a frame an update.
    fn walk(app: &mut App, player: Entity, secs: f64) {
        for _ in 0..(secs / FRAME.as_secs_f64()).round() as usize {
            app.update();
            let t = app.world().resource::<Time<Real>>().elapsed_secs();
            let x = SPEED * t;
            let mut entity = app.world_mut().entity_mut(player);
            entity.get_mut::<Transform>().unwrap().translation.x = x;
            entity.get_mut::<AvatarDynamicState>().unwrap().velocity = Vec3::X * SPEED;
        }
    }

    fn ghost(app: &mut App) -> Entity {
        app.world_mut()
            .query_filtered::<Entity, With<SelfReplicaGhost>>()
            .single(app.world())
            .unwrap()
    }

    /// what the player sends comes back to the ghost through the remote avatars' playback: the
    /// ghost follows the player's path a playback delay behind, drawn beside it, and is nobody
    /// comms knows of
    #[test]
    fn the_ghost_follows_the_player_through_the_remote_avatar_playback() {
        let (mut app, player) = app();
        start_run(&mut app, Net::N1, 1.0);
        walk(&mut app, player, 3.0);

        let ghost = ghost(&mut app);
        let world = app.world();
        assert!(world.get::<ForeignPlayer>(ghost).is_none());
        let player_x = world
            .get::<GlobalTransform>(player)
            .unwrap()
            .translation()
            .x;
        let ghost_x = world.get::<Transform>(ghost).unwrap().translation.x - 1.0;
        let probe = world.get::<RemoteTimeline>(ghost).unwrap().probe();
        let behind = (player_x - ghost_x) / SPEED;
        // both hops of N1 (80 ms), the wait for the server's tick and the playback delay, under
        // half a second in all
        assert!(
            (0.1..0.5).contains(&behind),
            "the ghost is {behind} s behind the player, playing {probe:?}"
        );
        assert!(probe.rate.is_some() && !probe.hard_reset, "{probe:?}");
    }

    /// the ghost's states play on a clock of their own: the Pulse connection's clock, which real
    /// remote avatars share, never takes them
    #[test]
    fn the_ghost_leaves_the_pulse_clock_to_real_players() {
        let (mut app, player) = app();
        start_run(&mut app, Net::N0, 0.0);
        walk(&mut app, player, 2.0);
        let ghost = ghost(&mut app);
        assert!(app.world().get::<RemoteTimeline>(ghost).is_some());
        assert_eq!(
            crate::foreign_dynamics::playback_probe::shared_pulse_theta(app.world()),
            None
        );
    }

    /// the recording holds the header, then one frame a frame with the player and, once a state
    /// reached it, the ghost and its playback, on one clock; stopping removes the ghost and the
    /// tap and ends the recording with its footer
    #[test]
    fn the_recording_has_both_sides_on_one_clock_until_the_stop() {
        let (mut app, player) = app();
        start_run(&mut app, Net::N1, 1.0);
        walk(&mut app, player, 2.0);
        let ghost = ghost(&mut app);
        app.world_mut()
            .run_system_once(|mut commands: Commands, mut replica: ResMut<SelfReplica>| {
                stop(&mut commands, &mut replica).unwrap();
            })
            .unwrap();
        app.update();
        assert!(app.world().get_entity(ghost).is_err());
        assert!(app.world().get_resource::<SentFrames>().is_none());

        let lines: Vec<Value> = app
            .world_mut()
            .resource_mut::<SelfReplica>()
            .recording
            .drain()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(lines[0]["type"], "header");
        assert_eq!(lines[0]["format"], record::FORMAT);
        assert_eq!(lines[0]["net"]["name"], Net::N1.name);
        let footer = lines.last().unwrap();
        assert_eq!(footer["type"], "footer");
        let frames: Vec<&Value> = lines.iter().filter(|l| l["type"] == "frame").collect();
        assert_eq!(footer["frames"], frames.len());
        assert!(footer["links"]["pulseUp"]["sent"].as_u64().unwrap() > 10);
        assert!(frames
            .windows(2)
            .all(|w| w[0]["t"].as_f64() < w[1]["t"].as_f64()));
        let last = frames.last().unwrap();
        assert!(last["ghost"]["play"]["tSrc"].as_f64().unwrap() < last["t"].as_f64().unwrap());
        // the ghost is recorded where it plays, beside the player's path, not offset from it
        let ghost_x = last["ghost"]["pos"][0].as_f64().unwrap();
        let player_x = last["player"]["pos"][0].as_f64().unwrap();
        assert!(ghost_x < player_x && ghost_x > player_x - 1.0, "{last}");
        assert!(frames.iter().any(|f| f["io"]["sent"] == 1));
        assert!(frames
            .iter()
            .any(|f| f["io"]["movements"].as_u64() > Some(0)));
    }

    #[test]
    fn delay_modes_and_profiles_are_named() {
        assert_eq!(delay_mode("smooth"), Ok(DelayMode::Smooth));
        assert_eq!(delay_mode("Responsive"), Ok(DelayMode::Responsive));
        assert!(delay_mode("fast")
            .unwrap_err()
            .contains("responsive or smooth"));
        assert_eq!(DelayMode::default(), DelayMode::Responsive);
        assert!(impair::PROFILES.iter().any(|(name, _)| *name == "n4"));
        assert_eq!(
            label(
                "n1",
                &Changes {
                    delay_ms: Some(60.0),
                    path: Some("pulse".into()),
                    ..Default::default()
                }
            ),
            "n1 --delay 60 --path pulse"
        );
    }
}
