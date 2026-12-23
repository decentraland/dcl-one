//! `/live_record`: this client's own player and a remote player as this client draws it, frame by
//! frame, in the self replica's format ([`record`]). Two clients that each record give what one
//! player did and what the other saw of it. Nothing here is modelled: the remote player is a real
//! one, and its states come through the real connection.
//!
//! The two recordings are laid over each other by the wall clock at their `t` = 0. Each frame reads
//! it by reading the real clock and the wall clock together, so how long the frame took to that
//! point does not count, and [`WallZero`] takes the lower envelope of what the frames read: a
//! reading interrupted between the two clocks comes out late, never early.

use bevy::platform::time::Instant;
use common::{structs::PlayerAddress, util::AsH160};

use super::*;

/// What records while it runs, as a second `start`'s refusal names it.
const HOLDER: &str = "live_record start";
/// The wall clock is kept as the lowest reading of each stretch this long, seconds.
const WALL_WINDOW_SECS: f64 = 2.0;

/// Adds `/live_record`, in preview (and the editor) only, to every client that plays remote
/// players, a headless one too.
pub(crate) fn add_live_record(app: &mut App) {
    app.init_resource::<LiveRecorder>()
        .add_event::<PlayerTeleported>()
        .add_preview_console_command::<LiveRecordCommand, _>(live_record_command)
        .add_systems(Last, record_live_frame.run_if(recording));
}

fn recording(recorder: Res<LiveRecorder>) -> bool {
    recorder.run.is_some()
}

#[derive(Resource, Default)]
struct LiveRecorder {
    run: Option<LiveRun>,
    /// The running recording, or the last one, until the next start.
    recording: Recording,
}

struct LiveRun {
    /// Real seconds at the start: zero on the recording's clock.
    start_real: f64,
    /// The remote player recorded: the one asked for, else the first one drawn.
    peer: Option<Address>,
    /// The movement scene's clips by urn, named by their files, from the player's requests.
    clip_names: HashMap<String, String>,
    /// The remote playback settings the recording holds last.
    playback: RemotePlayback,
    wall: WallZero,
}

/// The wall clock at a recording's `t` = 0, unix seconds, from what its frames read of it.
#[derive(Default)]
struct WallZero {
    /// The `t` the last window started at.
    window_start: f64,
    /// The lowest reading of each window, and its `t`.
    lowest: Vec<(f64, f64)>,
}

impl WallZero {
    fn observe(&mut self, t: f64, wz: f64) {
        match self.lowest.last_mut() {
            Some(lowest) if t - self.window_start < WALL_WINDOW_SECS => {
                if wz < lowest.1 {
                    *lowest = (t, wz);
                }
            }
            _ => {
                self.window_start = t;
                self.lowest.push((t, wz));
            }
        }
    }

    /// The readings' lower envelope at `t` = 0: the line fitted through the windows' lowest
    /// readings, as the two clocks may drift apart, moved down until none is under it.
    fn at_zero(&self) -> Option<f64> {
        let &(_, base) = self.lowest.first()?;
        let points = || self.lowest.iter().map(|&(t, wz)| (t, wz - base));
        let n = self.lowest.len() as f64;
        let mean_t = points().map(|p| p.0).sum::<f64>() / n;
        let mean_wz = points().map(|p| p.1).sum::<f64>() / n;
        let spread: f64 = points().map(|p| (p.0 - mean_t).powi(2)).sum();
        let slope = if spread > 0.0 {
            points()
                .map(|p| (p.0 - mean_t) * (p.1 - mean_wz))
                .sum::<f64>()
                / spread
        } else {
            0.0
        };
        // every line of this slope through a reading, at zero: the lowest is under them all
        points()
            .map(|(t, wz)| wz - slope * t)
            .min_by(f64::total_cmp)
            .map(|zero| base + zero)
    }
}

/// The wall clock when `real` read `secs`, unix seconds.
fn wall_at(real: &Time<Real>, secs: f64) -> f64 {
    // the wall clock second: what comes between the two readings makes the result later
    let elapsed = Instant::now()
        .saturating_duration_since(real.first_update().unwrap_or(real.startup()))
        .as_secs_f64();
    let wall = web_time::SystemTime::now()
        .duration_since(web_time::UNIX_EPOCH)
        .map_or(0.0, |wall| wall.as_secs_f64());
    wall - (elapsed - secs)
}

fn wallet_text(address: Address) -> String {
    format!("{address:#x}")
}

fn start(
    recorder: &mut LiveRecorder,
    wallet: Option<Address>,
    peer: Option<Address>,
    playback: &RemotePlayback,
    real: &Time<Real>,
) -> Result<Value, String> {
    if recorder.run.is_some() {
        return Err(refusal(
            "a live recording is running: /live_record stop first",
            Some(json!({ "holder": HOLDER })),
        ));
    }
    let wallet = wallet.ok_or_else(|| {
        refusal(
            "this client has no wallet yet, and a live recording names it",
            None,
        )
    })?;
    let (wallet, peer_text) = (wallet_text(wallet), peer.map(wallet_text));
    recorder.recording = Recording::default();
    recorder.recording.begin(
        json!({
            "type": "header",
            "format": record::FORMAT,
            "clock": "real seconds since the start",
            "live": true,
            "wallet": wallet,
            "peer": peer_text,
            "offsetEast": 0,
            "playback": playback.json(),
        })
        .to_string(),
    );
    recorder.run = Some(LiveRun {
        start_real: real.elapsed_secs_f64(),
        peer,
        clip_names: HashMap::default(),
        playback: *playback,
        wall: WallZero::default(),
    });
    Ok(json!({ "started": true, "wallet": wallet, "peer": peer_text }))
}

fn stop(recorder: &mut LiveRecorder) -> Value {
    let Some(run) = recorder.run.take() else {
        return json!({ "stopped": false });
    };
    let wall_at_zero = run.wall.at_zero().map(|wall| record::round(wall, 6));
    recorder
        .recording
        .end(json!({ "wallAtZero": wall_at_zero }));
    json!({ "stopped": true, "recording": recorder.recording.json() })
}

/// Record this client's own player and one remote player as this client draws it, frame by frame,
/// for a run between two live clients. `start` takes the remote player's wallet; without one it
/// records the first remote player drawn. It is refused while a recording runs. `drain` replies the
/// oldest of the recording's lines not yet drained (JSON Lines, the header first), at most
/// `--max-lines` of them: drain until the reply is empty. About ten minutes of lines wait at
/// most; past that the oldest go, and the footer counts them. `stop` ends the recording with its
/// footer; what is left of it stays for `drain` until the next start. In preview (and the editor)
/// only
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/live_record")]
struct LiveRecordCommand {
    /// `start`, `drain` or `stop`
    action: String,
    /// start: the wallet of the remote player to record
    wallet: Option<String>,
    /// drain: the most lines one reply carries (500 by default, 5000 at most)
    #[arg(long)]
    max_lines: Option<usize>,
}

fn live_record_command(
    mut input: ConsoleCommand<LiveRecordCommand>,
    mut recorder: ResMut<LiveRecorder>,
    playback: Res<RemotePlayback>,
    real: Res<Time<Real>>,
    wallet: Res<Wallet>,
    peers: Query<&PlayerAddress, With<RemoteTimeline>>,
) {
    let Some(Ok(command)) = input.take() else {
        return;
    };
    let result = match command.action.as_str() {
        "start" => match command.wallet.as_ref().map(|text| (text, text.as_h160())) {
            Some((text, None)) => Err(format!("`{text}` is not a wallet")),
            asked => {
                let peer = asked
                    .and_then(|(_, peer)| peer)
                    .or_else(|| peers.iter().map(|peer| peer.0).min());
                start(&mut recorder, wallet.address(), peer, &playback, &real)
                    .map(|reply| reply.to_string())
            }
        },
        "drain" => recorder.recording.drain_reply(command.max_lines),
        "stop" => Ok(stop(&mut recorder).to_string()),
        action => Err(format!("`{action}`: use start, drain or stop")),
    };
    match result {
        Ok(reply) => input.reply_ok(reply),
        Err(e) => input.reply_failed(e),
    }
}

/// An avatar as [`DrawnClips::side`] reads it.
type Drawn = (
    &'static GlobalTransform,
    &'static AvatarDynamicState,
    Option<&'static ActiveEmote>,
    Option<&'static AvatarAnimPlayer>,
);

/// Record the player and the remote player as this frame draws them.
#[allow(clippy::too_many_arguments)]
fn record_live_frame(
    mut recorder: ResMut<LiveRecorder>,
    real: Res<Time<Real>>,
    playback: Res<RemotePlayback>,
    player: Query<(Drawn, Option<&SceneDrivenAnim>), With<PrimaryUser>>,
    peers: Query<(Entity, &PlayerAddress, Drawn, &RemoteTimeline)>,
    mut positions: EventReader<PlayerPositionEvent>,
    mut anims: EventReader<PlayerSceneAnimEvent>,
    mut teleports: EventReader<PlayerTeleported>,
    drawn: DrawnClips,
) {
    let LiveRecorder { run, recording } = &mut *recorder;
    let Some(run) = run.as_mut() else {
        return;
    };
    let t = real.elapsed_secs_f64() - run.start_real;
    if *playback != run.playback {
        run.playback = *playback;
        recording.push(playback_line(t, &playback));
    }
    for teleport in teleports.read() {
        let sent = teleport_request(teleport.position).is_some();
        recording.push(teleport_line(t, teleport.position, sent));
    }
    let Ok((player, scene_anim)) = player.single() else {
        return;
    };
    name_scene_clip(&mut run.clip_names, scene_anim);

    if run.peer.is_none() {
        run.peer = peers.iter().map(|(_, peer, ..)| peer.0).min();
    }
    let peer = peers
        .iter()
        .filter(|(_, peer, ..)| Some(peer.0) == run.peer)
        .min_by_key(|(entity, ..)| *entity);
    let mut io = FrameIo::default();
    for ev in positions.read() {
        if peer.is_some_and(|(entity, ..)| entity == ev.player) {
            io.movements += 1;
            io.teleports += u32::from(ev.teleport);
        }
    }
    io.anims = anims
        .read()
        .filter(|ev| peer.is_some_and(|(entity, ..)| entity == ev.player))
        .count() as u32;

    let ghost = peer.map(|(_, peer, pose, timeline)| {
        (
            wallet_text(peer.0),
            drawn.side(pose, Vec3::ZERO, &run.clip_names),
            timeline.probe(),
            timeline.local_playhead().map(|at| at - run.start_real),
        )
    });
    let wz = wall_at(&real, run.start_real);
    run.wall.observe(t, wz);
    let frame = record::frame_json(
        recording.frames,
        t,
        real.delta_secs_f64(),
        &drawn.side(player, Vec3::ZERO, &run.clip_names),
        ghost
            .as_ref()
            .map(|(_, side, probe, _)| (side, probe, None)),
        &io,
    );
    let ghost = ghost
        .as_ref()
        .map(|(wallet, _, _, t_src)| (wallet.as_str(), *t_src));
    recording.push(record::live_frame_json(frame, wz, ghost).to_string());
    recording.frames += 1;
}

#[cfg(test)]
mod tests {
    use std::sync::{mpsc, Arc};

    use bevy::{time::TimeUpdateStrategy, transform::TransformPlugin};
    use bevy_console::{ConsoleCommandEntered, ConsoleConfiguration};
    use comms::pulse::PulseSampleKind;
    use dcl_component::{
        proto_components::kernel::comms::rfc4::movement::GlideState, transform_and_parent::DclQuat,
        ComponentNameRegistry,
    };
    use scene_runner::{update_world::CrdtExtractors, SceneLoopSchedule};

    use super::*;
    use crate::{foreign_dynamics::PlayerMovementPlugin, AvatarCorePlugin};

    /// 60 frames a second.
    const FRAME: Duration = Duration::from_micros(16_667);
    /// How fast both players walk east, metres per second.
    const SPEED: f64 = 2.0;
    /// Server clock minus the receiver's real clock, seconds.
    const SERVER_AHEAD: f64 = 1000.0;
    /// How long a state takes from the server to this client, seconds.
    const DOWNLINK: f64 = 0.03;
    const PEER: Address = Address::repeat_byte(0xaa);

    /// A client's movement plugin alone, which a headless client has too, with its own player.
    fn app(is_preview: bool) -> App {
        let mut app = App::new();
        let mut wallet = Wallet::default();
        wallet.finalize_as_guest();
        app.add_plugins((
            MinimalPlugins,
            TransformPlugin,
            console::ConsolePlugin {
                add_bevy_console: false,
            },
        ))
        .insert_resource(TimeUpdateStrategy::ManualDuration(FRAME))
        .insert_resource(PreviewMode {
            is_preview,
            ..Default::default()
        })
        .insert_resource(wallet)
        .add_event::<PlayerPositionEvent>()
        .add_event::<PlayerSceneAnimEvent>()
        .add_plugins(PlayerMovementPlugin);
        app.world_mut().spawn((
            PrimaryUser::default(),
            Transform::default(),
            AvatarDynamicState::default(),
        ));
        app.update();
        app
    }

    fn add_peer(app: &mut App, address: Address) -> Entity {
        app.world_mut()
            .spawn((ForeignAvatar, PlayerAddress(address), Transform::default()))
            .id()
    }

    fn real_secs(app: &App) -> f64 {
        app.world().resource::<Time<Real>>().elapsed_secs_f64()
    }

    /// Play `frames` frames of this client's player walking east, and of `peers` walking east on
    /// the server's clock, a Pulse delta of each reaching this client every sixth frame.
    fn play(app: &mut App, peers: &[Entity], frames: usize) {
        for _ in 0..frames {
            let now = real_secs(app);
            let first_update = app.world().resource::<Time<Real>>().first_update().unwrap();
            if ((now / FRAME.as_secs_f64()).round() as usize).is_multiple_of(6) {
                for &player in peers {
                    let sent = now - DOWNLINK;
                    app.world_mut().send_event(PlayerPositionEvent {
                        player,
                        timestamp: sent + SERVER_AHEAD,
                        translation: DclTranslation::from_bevy_translation(
                            Vec3::X * (SPEED * sent) as f32,
                        ),
                        rotation: DclQuat::default(),
                        velocity: Vec3::X * SPEED as f32,
                        grounded: Some(true),
                        jump_count: 0,
                        glide_state: GlideState::PropClosed,
                        jumping: false,
                        movement_blend: 1.0,
                        teleport: false,
                        precision: Vec3::ZERO,
                        scene_anim: None,
                        receipt: Some(PulseReceipt {
                            kind: PulseSampleKind::Delta,
                            seq: 0,
                            clock_epoch: 1,
                            received_at: first_update + Duration::from_secs_f64(now),
                        }),
                    });
                }
            }
            app.world_mut()
                .query_filtered::<&mut Transform, With<PrimaryUser>>()
                .single_mut(app.world_mut())
                .unwrap()
                .translation
                .x = (SPEED * (now + FRAME.as_secs_f64())) as f32;
            app.update();
        }
    }

    /// Give `/live_record` its arguments in a frame of its own; `None` when nothing answers.
    fn command(app: &mut App, args: &[&str]) -> Option<Result<String, String>> {
        let (tx, rx) = mpsc::channel();
        app.world_mut().send_event(ConsoleCommandEntered {
            command_name: "/live_record".into(),
            args: args.iter().map(|arg| (*arg).to_owned()).collect(),
            responder: Some(Arc::new(move |result| tx.send(result).unwrap())),
        });
        app.update();
        rx.try_recv().ok()
    }

    fn ok(app: &mut App, args: &[&str]) -> String {
        command(app, args).expect("the command replies").unwrap()
    }

    fn parse(lines: &str) -> Vec<Value> {
        lines
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }

    fn drain_all(app: &mut App) -> Vec<Value> {
        parse(&ok(app, &["drain", "--max-lines", "5000"]))
    }

    fn own_wallet(app: &App) -> String {
        wallet_text(app.world().resource::<Wallet>().address().unwrap())
    }

    /// a recording of two players: the header names both wallets, every frame has this client's
    /// player, the remote one as it is drawn, named, with its playback on the recording's clock,
    /// and the wall clock at zero, which the footer sums up
    #[test]
    fn a_recording_has_both_players_named_on_one_clock() {
        let mut app = app(true);
        let peer = add_peer(&mut app, PEER);
        play(&mut app, &[peer], 120);
        let started: Value =
            serde_json::from_str(&ok(&mut app, &["start", &wallet_text(PEER)])).unwrap();
        assert_eq!(started["started"], true);
        // the frame the command ran in is the recording's first
        let start = real_secs(&app);
        play(&mut app, &[peer], 300);
        let stopped: Value = serde_json::from_str(&ok(&mut app, &["stop"])).unwrap();
        assert_eq!(stopped["stopped"], true);

        let lines = drain_all(&mut app);
        let header = &lines[0];
        assert_eq!(header["type"], "header");
        assert_eq!(header["format"], record::FORMAT);
        assert_eq!(header["live"], true);
        assert_eq!(header["wallet"], own_wallet(&app));
        assert_eq!(header["peer"], wallet_text(PEER));
        assert_eq!(header["playback"], RemotePlayback::default().json());

        let frames = &lines[1..lines.len() - 1];
        assert_eq!(frames.len(), 301);
        let real = app.world().resource::<Time<Real>>();
        let wall = wall_at(real, start);
        for (i, frame) in frames.iter().enumerate() {
            assert_eq!(frame["type"], "frame");
            assert_eq!(frame["i"], i);
            let t = frame["t"].as_f64().unwrap();
            assert!((t - i as f64 * FRAME.as_secs_f64()).abs() < 1e-3, "{frame}");
            assert!(
                (frame["wz"].as_f64().unwrap() - wall).abs() < 0.5,
                "{frame}"
            );
            let ghost = &frame["ghost"];
            assert_eq!(ghost["wallet"], wallet_text(PEER));
            let play = &ghost["play"];
            for field in ["d", "tSrc", "interval", "correction"] {
                assert!(play[field].is_number(), "{field}: {frame}");
            }
            assert!(play["extrapolating"].is_boolean() && play["hardReset"].is_boolean());
            assert!(play["tSent"].is_null());
            // the peer was where it is drawn a downlink before the playhead's time
            let drawn = ghost["pos"][0].as_f64().unwrap() / SPEED;
            let played = start + play["tSrc"].as_f64().unwrap() - DOWNLINK;
            assert!((drawn - played).abs() < 0.01, "{drawn} {played}: {frame}");
        }
        assert!(frames
            .windows(2)
            .all(|w| w[0]["player"]["pos"][0].as_f64() <= w[1]["player"]["pos"][0].as_f64()));
        let movements: u64 = frames
            .iter()
            .map(|frame| frame["io"]["movements"].as_u64().unwrap())
            .sum();
        assert!((49..=51).contains(&movements), "{movements}");

        let footer = lines.last().unwrap();
        assert_eq!(footer["type"], "footer");
        assert_eq!(footer["frames"], 301);
        assert_eq!(footer["dropped"], 0);
        let lowest = frames
            .iter()
            .map(|frame| frame["wz"].as_f64().unwrap())
            .fold(f64::INFINITY, f64::min);
        let zero = footer["wallAtZero"].as_f64().unwrap();
        assert!((zero - lowest).abs() < 0.5, "{zero} {lowest}");
    }

    /// without a remote player the ghost is null and the header names no peer; the first one
    /// drawn is recorded from then on, and one that comes later does not take its place
    #[test]
    fn the_ghost_is_null_until_a_remote_player_is_drawn() {
        let mut app = app(true);
        ok(&mut app, &["start"]);
        play(&mut app, &[], 10);
        let peer = add_peer(&mut app, PEER);
        play(&mut app, &[peer], 30);
        let later = add_peer(&mut app, Address::ZERO);
        play(&mut app, &[peer, later], 30);
        ok(&mut app, &["stop"]);
        let lines = drain_all(&mut app);
        assert!(lines[0]["peer"].is_null());
        let frames = &lines[1..lines.len() - 1];
        let without = frames.iter().take_while(|f| f["ghost"].is_null()).count();
        assert!((11..=18).contains(&without), "{without}");
        assert!(frames[without..]
            .iter()
            .all(|frame| frame["ghost"]["wallet"] == wallet_text(PEER)));
    }

    /// the peer asked for is the one recorded, whoever else is drawn
    #[test]
    fn the_wallet_asked_for_is_the_one_recorded() {
        let mut app = app(true);
        let other = add_peer(&mut app, Address::ZERO);
        let peer = add_peer(&mut app, PEER);
        play(&mut app, &[other, peer], 30);
        ok(&mut app, &["start", &wallet_text(PEER)]);
        play(&mut app, &[other, peer], 5);
        let lines = drain_all(&mut app);
        assert!(lines[1..]
            .iter()
            .all(|frame| frame["ghost"]["wallet"] == wallet_text(PEER)));
    }

    /// nothing is recorded before a start or after a stop
    #[test]
    fn a_recording_that_does_not_run_writes_nothing() {
        let mut app = app(true);
        let peer = add_peer(&mut app, PEER);
        play(&mut app, &[peer], 30);
        assert_eq!(ok(&mut app, &["drain"]), "");
        ok(&mut app, &["start"]);
        play(&mut app, &[peer], 5);
        ok(&mut app, &["stop"]);
        play(&mut app, &[peer], 30);
        let lines = drain_all(&mut app);
        assert_eq!(lines.last().unwrap()["type"], "footer");
        assert_eq!(lines.len(), 1 + 6 + 1);
        let stopped: Value = serde_json::from_str(&ok(&mut app, &["stop"])).unwrap();
        assert_eq!(stopped["stopped"], false);
        assert_eq!(ok(&mut app, &["drain"]), "");
    }

    /// drained in parts while it records, a recording has every line once, in order
    #[test]
    fn drains_neither_lose_nor_repeat_a_line() {
        let mut app = app(true);
        ok(&mut app, &["start"]);
        let mut lines = Vec::new();
        for part in 0..20 {
            play(&mut app, &[], part);
            lines.extend(parse(&ok(&mut app, &["drain", "--max-lines", "7"])));
        }
        ok(&mut app, &["stop"]);
        loop {
            let part = parse(&ok(&mut app, &["drain", "--max-lines", "7"]));
            if part.is_empty() {
                break;
            }
            assert!(part.len() <= 7);
            lines.extend(part);
        }
        assert_eq!(lines[0]["type"], "header");
        let footer = lines.last().unwrap();
        assert_eq!(footer["dropped"], 0);
        let frames = &lines[1..lines.len() - 1];
        assert_eq!(footer["frames"], frames.len());
        assert!(frames.iter().enumerate().all(|(i, frame)| frame["i"] == i));
    }

    /// past its limit a recording drops its oldest lines, and its footer counts them all, the one
    /// it takes the place of among them
    #[test]
    fn the_footer_counts_every_line_dropped() {
        let mut app = app(true);
        ok(&mut app, &["start"]);
        {
            let mut recorder = app.world_mut().resource_mut::<LiveRecorder>();
            while recorder.recording.waiting.len() < MAX_WAITING_LINES {
                recorder.recording.push("{}".to_owned());
            }
            assert_eq!(recorder.recording.dropped, 0);
        }
        play(&mut app, &[], 9);
        ok(&mut app, &["stop"]);
        let recording = &app.world().resource::<LiveRecorder>().recording;
        assert_eq!(recording.waiting.len(), MAX_WAITING_LINES);
        assert_eq!(recording.dropped, 10);
        let footer: Value = serde_json::from_str(recording.waiting.back().unwrap()).unwrap();
        assert_eq!(footer["dropped"], 10);
    }

    /// a change of how remote players play and a teleport of this client's player are marked
    #[test]
    fn playback_changes_and_teleports_are_marked() {
        let mut app = app(true);
        ok(&mut app, &["start"]);
        play(&mut app, &[], 5);
        app.world_mut().resource_mut::<RemotePlayback>().delay =
            crate::remote_timeline::delay::DelayRule {
                measured: false,
                ..Default::default()
            };
        app.world_mut().send_event(PlayerTeleported {
            position: Vec3::new(8.0, 0.0, -8.0),
        });
        play(&mut app, &[], 5);
        let lines = drain_all(&mut app);
        let of = |kind: &str| -> Vec<&Value> {
            lines.iter().filter(|line| line["type"] == kind).collect()
        };
        assert_eq!(of("playback").len(), 1);
        assert_eq!(of("playback")[0]["playback"]["measuredDelay"], false);
        assert_eq!(of("teleport").len(), 1);
        assert_eq!(of("teleport")[0]["pos"], json!([8.0, 0.0, -8.0]));
    }

    /// a second start, a wallet that is none and an unknown action are refused, and none ends the
    /// recording that runs
    #[test]
    fn what_cannot_be_done_is_refused() {
        let mut app = app(true);
        assert!(command(&mut app, &["start", "0x12"]).unwrap().is_err());
        ok(&mut app, &["start"]);
        let refused = command(&mut app, &["start"]).unwrap().unwrap_err();
        let refused: Value = serde_json::from_str(&refused).unwrap();
        assert_eq!(refused["cause"]["holder"], HOLDER);
        assert!(command(&mut app, &["pause"]).unwrap().is_err());
        assert!(app.world().resource::<LiveRecorder>().run.is_some());
    }

    /// outside a preview nothing answers the command
    #[test]
    fn only_a_preview_has_the_command() {
        let mut app = app(false);
        assert_eq!(command(&mut app, &["start"]), None);
        assert!(app.world().resource::<LiveRecorder>().run.is_none());
    }

    /// the render-free avatar plugin, all of it a headless client has, registers the command, in a
    /// preview alone
    #[test]
    fn a_headless_client_has_the_command_in_preview() {
        for is_preview in [true, false] {
            let mut app = App::new();
            app.add_plugins((
                MinimalPlugins,
                console::ConsolePlugin {
                    add_bevy_console: false,
                },
            ))
            .insert_resource(PreviewMode {
                is_preview,
                ..Default::default()
            })
            .init_resource::<CrdtExtractors>()
            .init_resource::<ComponentNameRegistry>()
            .init_resource::<SceneLoopSchedule>()
            .add_plugins(AvatarCorePlugin);
            app.world_mut().run_schedule(Startup);
            let console = app.world().resource::<ConsoleConfiguration>();
            assert_eq!(console.commands.contains_key("/live_record"), is_preview);
        }
    }

    /// the wall clock at zero is the lower envelope of the readings: late ones do not move it, and
    /// clocks that drift apart are followed back to zero
    #[test]
    fn the_wall_clock_at_zero_is_the_readings_lower_envelope() {
        const WALL: f64 = 1.8e9;
        assert_eq!(WallZero::default().at_zero(), None);
        for drift in [0.0, 5e-5, -5e-5] {
            let mut wall = WallZero::default();
            for i in 0..3600 {
                let t = i as f64 / 60.0;
                let late = if i % 7 == 0 {
                    0.0
                } else {
                    0.004 * (i % 5) as f64
                };
                wall.observe(t, WALL + drift * t + late);
            }
            let zero = wall.at_zero().unwrap();
            assert!((zero - WALL).abs() < 1e-4, "{drift}: {}", zero - WALL);
        }
        let mut short = WallZero::default();
        for late in [0.003, 0.001, 0.002] {
            short.observe(late, WALL + late);
        }
        assert!((short.at_zero().unwrap() - WALL - 0.001).abs() < 1e-6);
    }
}
