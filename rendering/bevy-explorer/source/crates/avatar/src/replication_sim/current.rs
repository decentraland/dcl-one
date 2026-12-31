//! The client's own receive path behind [`Receiver`]: the position and animation events
//! `global_crdt` makes of what arrives, the snapshot-interpolation playback of `foreign_dynamics`
//! (ingest, scene animation, playhead, sample, write) and the clip selection of `animate`, in a
//! Bevy app of their own, one update a frame. Its real clock is the rig's virtual clock, and each
//! Pulse state's receipt is read at its arrival on that clock. The silence probes the playback
//! asks for go back to the rig, which sends them up to the Pulse server.

use std::time::Duration;

use alloy_core::primitives::Address;
use bevy::{diagnostic::FrameCount, platform::time::Instant, prelude::*, time::TimeUpdateStrategy};
use common::{
    sets::SceneSets,
    structs::{EmoteLifecycleEvent, ForeignAvatar, PlayerAddress, PrimaryUser},
};
use comms::{
    global_crdt::{
        position_event, scene_anim_event, PlayerPositionEvent, PlayerSceneAnimEvent,
        PulseCarriesSceneAnimation, RemoteAnimState,
    },
    pulse::plugin::SilenceProbe,
};
use scene_runner::initialize_scene::{LiveScenes, PortableScenes, ScenePointers};

use super::{
    scenery::{self, Placed},
    source::{Scenario, LANDING_TAIL, START},
    Arrival, Clip, DrawnPair, Receiver, RemotePose,
};
use crate::{
    animate::{animate, ActiveEmote},
    foreign_dynamics::{
        add_flat_ground, add_playback_systems, add_run_on_sweep, RemotePlayback, RemoteTimeline,
    },
    remote_timeline::curve::{fitted, shared_draw, stepped_left, EdgeMode, Fitted, SharedDraw},
};

use super::Drawn;

/// What arrived since the last frame, for the transport stand-in to raise as events.
#[derive(Resource)]
struct Inbox {
    avatar: Entity,
    sender: Address,
    /// The instant the rig's clock reads zero at: the real clock's first update.
    clock: Instant,
    /// What arrived, each with its arrival on the rig's clock.
    arrivals: Vec<(f64, Arrival)>,
    anim_state: RemoteAnimState,
}

/// Raise the events `global_crdt::process_transport_updates` raises for what arrived, stamped
/// with this frame's time as it stamps them; a Pulse state's receipt is read at its arrival, as
/// the transport reads it.
fn deliver(
    mut inbox: ResMut<Inbox>,
    time: Res<Time>,
    mut positions: EventWriter<PlayerPositionEvent>,
    mut anims: EventWriter<PlayerSceneAnimEvent>,
) {
    let now = time.elapsed_secs_f64();
    let Inbox {
        avatar,
        sender,
        clock,
        arrivals,
        anim_state,
    } = &mut *inbox;
    for (at, arrival) in arrivals.drain(..) {
        match arrival {
            Arrival::Movement {
                movement,
                timestamp,
                teleport,
                mut receipt,
            } => {
                receipt.received_at = *clock + Duration::from_secs_f64(at);
                positions.write(position_event(
                    &movement,
                    *avatar,
                    timestamp,
                    teleport,
                    Some(receipt),
                ));
            }
            Arrival::SceneAnim(anim) => {
                if let Some(event) = scene_anim_event(anim_state, *avatar, *sender, anim, now) {
                    anims.write(event);
                }
            }
            // its observer keeps one tier and its sender the input budget
            Arrival::Left => panic!("the rig's observer lost sight of the source"),
        }
    }
}

/// Stand-in for the clip player's end of a clip: the velocity fallback keeps the jump clip, no
/// longer looping, on a landed avatar until it ends.
fn end_landing(
    mut avatars: Query<&mut ActiveEmote>,
    time: Res<Time>,
    mut since: Local<Option<f64>>,
) {
    let now = time.elapsed_secs_f64();
    for mut emote in &mut avatars {
        let landing = !emote.repeat && Clip::of_urn(&emote.urn) == Some(Clip::Air);
        if !landing {
            *since = None;
            continue;
        }
        let started = *since.get_or_insert(now);
        if now - started >= LANDING_TAIL {
            emote.finished = true;
        }
    }
}

/// The scenery in the observer's client.
#[derive(Resource)]
struct Track(Placed);

/// The observer's client moves the platforms by the same clock as the source's.
fn move_platforms(world: &mut World) {
    let now = world.resource::<Time>().elapsed_secs_f64();
    world.resource_scope(|world, track: Mut<Track>| track.0.move_platforms(world, now));
}

pub struct CurrentReceiver {
    app: App,
    avatar: Entity,
    clock: Instant,
    placed: bool,
}

impl CurrentReceiver {
    /// The receive path for the player of wallet `sender`.
    pub fn new(sender: Address) -> Self {
        Self::on(sender, false)
    }

    fn on(sender: Address, scenery: bool) -> Self {
        let clock = Instant::now();
        let mut app = App::new();
        app.add_plugins(MinimalPlugins)
            .insert_resource(TimeUpdateStrategy::ManualInstant(clock))
            .init_resource::<ScenePointers>()
            .init_resource::<LiveScenes>()
            .init_resource::<PortableScenes>()
            .add_event::<PlayerPositionEvent>()
            .add_event::<PlayerSceneAnimEvent>()
            .add_event::<EmoteLifecycleEvent>()
            // the transport's events before the playback, as `process_transport_updates` raises
            // them before `foreign_dynamics`
            .add_systems(PreUpdate, deliver)
            // the clip selection in `SceneSets::PostLoop`, as the animation plugin places it: the
            // playback runs before that set
            .add_systems(
                Update,
                (animate, end_landing).chain().in_set(SceneSets::PostLoop),
            );
        add_playback_systems(&mut app);
        if scenery {
            // the scenery's colliders, through which the Explorer's own sweep moves the run-ons
            app.init_resource::<FrameCount>();
            let placed = scenery::place(app.world_mut(), 0.0);
            app.insert_resource(Track(placed))
                .add_systems(PreUpdate, move_platforms);
            add_run_on_sweep(&mut app);
        } else {
            // the ground the source stands on, where the Explorer finds its scenes' colliders
            add_flat_ground(&mut app, START.y);
        }
        app.world_mut()
            .resource_mut::<Time<Virtual>>()
            .set_max_delta(Duration::from_secs(10));
        // the observer's own player, whose jump `animate` takes for every avatar's
        app.world_mut().spawn(PrimaryUser::default());
        let avatar = app
            .world_mut()
            .spawn((
                ForeignAvatar,
                PlayerAddress(sender),
                Transform::default(),
                GlobalTransform::default(),
            ))
            .id();
        app.insert_resource(Inbox {
            avatar,
            sender,
            clock,
            arrivals: Vec::new(),
            anim_state: RemoteAnimState::default(),
        });
        // the first update sets the real clock's zero at `clock`
        app.update();
        Self {
            app,
            avatar,
            clock,
            placed: false,
        }
    }

    /// The receive path for the player of wallet `sender` in `scenario`: with the scenery the
    /// player is on, when it is on one ([`Scenario::on_scenery`]), and on a Pulse server that
    /// carries the scene-driven animation, when the scenario's does
    /// ([`Scenario::clips_over_pulse`]), taking the clips its Pulse states bring.
    pub fn of(sender: Address, scenario: &Scenario) -> Self {
        let mut receiver = Self::on(sender, scenario.has_scenery());
        if scenario.clips_over_pulse {
            receiver
                .app
                .insert_resource(PulseCarriesSceneAnimation(true));
        }
        receiver
    }

    /// This receive path drawing its pairs with `edges`, as `/remote_playback edges` sets them.
    pub fn with_edges(mut self, edges: EdgeMode) -> Self {
        self.app
            .world_mut()
            .resource_mut::<RemotePlayback>()
            .shaping
            .edge = edges;
        self
    }
}

/// The pair of states `timeline`'s pose is drawn between this frame, at its playhead, as `edges`
/// draw it.
fn drawn_pair(timeline: &RemoteTimeline, edges: EdgeMode) -> Option<DrawnPair> {
    let t_play = timeline.probe().t_play?;
    let points = timeline.points();
    let i = points
        .partition_point(|point| point.s <= t_play)
        .checked_sub(1)?;
    let (a, b) = (&points[i], points.get(i + 1)?);
    if b.snap {
        return None;
    }
    let class = fitted(a, b);
    let drawn = match edges {
        EdgeMode::TwoPiece => Some(match class {
            Fitted::Smooth => Drawn::Cubic,
            Fitted::Stepped { .. } => Drawn::Stepped,
            Fitted::Line => Drawn::Line,
        }),
        // straight across a hole, or with an end slope across the ground clamped
        EdgeMode::SharedTangent => Some(match shared_draw(points, i) {
            SharedDraw::Line => Drawn::Line,
            SharedDraw::Cubic { clamped, .. } if clamped[0] || clamped[2] => Drawn::Clamped,
            SharedDraw::Cubic { .. } => Drawn::Cubic,
        }),
        EdgeMode::Straight => Some(Drawn::Line),
        EdgeMode::OneSidedHermite => None,
    };
    let (step, left) = match (a.velocity, b.velocity) {
        (Some(va), Some(vb)) => {
            let left = match class {
                Fitted::Stepped { share } if drawn == Some(Drawn::Stepped) => {
                    stepped_left(a, b, va, vb, share).length() / (b.s - a.s) as f32
                }
                _ => 0.0,
            };
            ((vb - va).length(), left)
        }
        _ => (f32::NAN, 0.0),
    };
    Some(DrawnPair {
        from: a.s,
        to: b.s,
        drawn,
        step,
        left,
    })
}

impl Receiver for CurrentReceiver {
    fn receive(&mut self, at: f64, arrival: Arrival) {
        self.placed |= matches!(arrival, Arrival::Movement { .. });
        self.app
            .world_mut()
            .resource_mut::<Inbox>()
            .arrivals
            .push((at, arrival));
    }

    fn frame(&mut self, now: f64) -> Option<RemotePose> {
        self.app.insert_resource(TimeUpdateStrategy::ManualInstant(
            self.clock + Duration::from_secs_f64(now),
        ));
        self.app.update();
        if !self.placed {
            return None;
        }
        let world = self.app.world();
        let transform = world.get::<Transform>(self.avatar)?;
        let emote = world.get::<ActiveEmote>(self.avatar);
        let anim = emote.map(|emote| {
            (
                Clip::of_urn(&emote.urn).unwrap_or(Clip::Other),
                emote.transition_seconds(),
            )
        });
        let timeline = world.get::<RemoteTimeline>(self.avatar);
        let edges = world.resource::<RemotePlayback>().shaping.edge;
        Some(RemotePose {
            pos: transform.translation,
            yaw: transform.rotation.to_euler(EulerRot::YXZ).0,
            anim,
            clip_speed: emote.map_or(0.0, ActiveEmote::speed),
            playback: timeline.map(RemoteTimeline::probe),
            pair: timeline.and_then(|timeline| drawn_pair(timeline, edges)),
        })
    }

    fn probes(&mut self) -> Vec<SilenceProbe> {
        self.app
            .world_mut()
            .resource_mut::<Events<SilenceProbe>>()
            .drain()
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use comms::pulse::PulseSampleKind;

    use super::*;
    use crate::{
        link_sim::Net,
        replication_sim::{
            rig::{run, Frames, SOURCE_WALLET},
            source::Scenario,
        },
    };

    /// The avatar crate's systems of `app`'s `Update`, in the order they run, but for `leave_out`.
    fn update_systems(app: &mut App, leave_out: &[&str]) -> Vec<String> {
        let world = app.world_mut();
        let mut update = world
            .resource_mut::<Schedules>()
            .remove(Update)
            .expect("an Update schedule");
        update
            .initialize(world)
            .expect("the Update schedule builds");
        let names = update
            .systems()
            .expect("initialized")
            .map(|(_, system)| system.name().to_string())
            .filter(|name| name.starts_with("avatar::"))
            .filter(|name| !leave_out.iter().any(|left| name.starts_with(left)))
            .collect();
        world.add_schedule(update);
        names
    }

    /// The avatar crate's `Update` systems of the movement and animation plugins and of the rig,
    /// in the order each runs them, but for those the rig leaves out, each with its reason.
    fn plugin_and_rig_systems() -> (Vec<String>, Vec<String>) {
        let mut production = App::new();
        production.add_plugins((
            crate::foreign_dynamics::PlayerMovementPlugin,
            crate::animate::AvatarAnimationPlugin,
        ));
        let production = update_systems(
            &mut production,
            &[
                // console commands
                "avatar::foreign_dynamics::movement_profile",
                "avatar::foreign_dynamics::foreign_movement",
                "avatar::foreign_dynamics::remote_playback::remote_playback_command",
                "avatar::animate::emote_console_command",
                // moves a run-on through the scenes' colliders: the rig runs it on the scenery, and
                // its flat ground stands in elsewhere
                "avatar::foreign_dynamics::slide_remote_run_ons",
                // the clip player and the downloads it waits on, which the crossfade stands in for
                "avatar::animate::file_emote_downloads",
                "avatar::animate::play_current_emote",
                "avatar::animate::play_masked_emote",
                "avatar::animate::play_scene_driven_sounds",
                "avatar::animate::preload_equipped_emotes",
                // the observer's own player: its emotes and its props on the camera's layer
                "avatar::animate::handle_trigger_emotes",
                "avatar::animate::broadcast_emote",
                "avatar::animate::sync_local_prop_layers",
            ],
        );
        let rig = update_systems(
            &mut CurrentReceiver::new(SOURCE_WALLET).app,
            &[
                // the rig's stand-ins: the flat ground and the clip player's end of a clip
                "avatar::foreign_dynamics::add_flat_ground",
                "avatar::replication_sim::current::end_landing",
            ],
        );
        (production, rig)
    }

    /// Where the system named `name` (its last path segment) runs among `systems`.
    fn place(systems: &[String], name: &str) -> usize {
        systems
            .iter()
            .position(|system| system.rsplit("::").next() == Some(name))
            .unwrap_or_else(|| panic!("{name} does not run: {systems:?}"))
    }

    /// The rig runs every receive system the movement and animation plugins add. A system either
    /// plugin gains fails this until the rig runs it or it is left out above with its reason.
    #[test]
    fn the_rig_runs_every_receive_system_of_the_plugins() {
        let (mut production, mut rig) = plugin_and_rig_systems();
        production.sort();
        rig.sort();
        assert_eq!(rig, production);
    }

    /// The rig selects the clip in the frame the playback writes the poses, after it, as the
    /// animation plugin places `animate` in `SceneSets::PostLoop` and the playback before that set.
    #[test]
    fn the_rig_selects_the_clip_after_the_playback_writes_the_poses() {
        let (production, rig) = plugin_and_rig_systems();
        for systems in [&production, &rig] {
            assert!(
                place(systems, "write_remote_poses") < place(systems, "animate"),
                "{systems:?}"
            );
        }
    }

    /// A Pulse state as it came in: its kind, sequence, clock epoch and time of receipt, seconds.
    type Receipt = (PulseSampleKind, u32, u32, f64);

    /// What the playback took in, as the transport's events carry it, with each receipt read on the
    /// receiver's real clock.
    #[derive(Resource, Default)]
    struct Taken(Vec<Receipt>);

    fn take(
        mut positions: EventReader<PlayerPositionEvent>,
        real: Res<Time<Real>>,
        mut taken: ResMut<Taken>,
    ) {
        for ev in positions.read() {
            let receipt = ev.receipt.expect("a Pulse state carries its receipt");
            taken.0.push((
                receipt.kind,
                receipt.seq,
                receipt.clock_epoch,
                receipt.received_secs(&real),
            ));
        }
    }

    /// The receive path behind the seam, and what reached it: each state's receipt with its
    /// arrival on the rig's clock. The instant each receipt names is moved 10 s on, as if the
    /// network's clock had started elsewhere.
    struct Tapped {
        receiver: CurrentReceiver,
        arrived: Vec<Receipt>,
    }

    impl Receiver for Tapped {
        fn receive(&mut self, at: f64, mut arrival: Arrival) {
            if let Arrival::Movement { receipt, .. } = &mut arrival {
                self.arrived
                    .push((receipt.kind, receipt.seq, receipt.clock_epoch, at));
                receipt.received_at += Duration::from_secs(10);
            }
            self.receiver.receive(at, arrival);
        }

        fn frame(&mut self, now: f64) -> Option<RemotePose> {
            self.receiver.frame(now)
        }

        fn probes(&mut self) -> Vec<SilenceProbe> {
            self.receiver.probes()
        }
    }

    /// Each Pulse state reaches the playback as the decoder took it in (the join, the full states
    /// that answer resyncs, the deltas, each with its sequence and clock epoch), read at its
    /// arrival on the rig's clock by the receiver's own real clock, whatever instant the network's
    /// clock started at.
    #[test]
    fn each_state_reaches_the_playback_as_the_decoder_took_it_in() {
        let mut receiver = CurrentReceiver::new(SOURCE_WALLET);
        receiver
            .app
            .init_resource::<Taken>()
            .add_systems(PreUpdate, take.after(deliver));
        let mut tapped = Tapped {
            receiver,
            arrived: Vec::new(),
        };
        run(
            &Scenario::jog_start_stop(false),
            &Net::N3,
            Frames::at(60.0),
            1,
            &mut tapped,
        );
        let taken = &tapped.receiver.app.world().resource::<Taken>().0;
        assert_eq!(taken.len(), tapped.arrived.len());
        for (taken, arrived) in taken.iter().zip(&tapped.arrived) {
            assert_eq!(taken.0, arrived.0);
            assert_eq!((taken.1, taken.2), (arrived.1, arrived.2));
            assert!((taken.3 - arrived.3).abs() < 1e-6, "{taken:?} {arrived:?}");
        }
        let kinds: Vec<PulseSampleKind> = taken.iter().map(|taken| taken.0).collect();
        assert_eq!(kinds[0], PulseSampleKind::Join, "{kinds:?}");
        assert!(kinds.contains(&PulseSampleKind::Full), "{kinds:?}");
        assert!(kinds.contains(&PulseSampleKind::Delta), "{kinds:?}");
    }
}
