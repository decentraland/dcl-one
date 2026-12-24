//! How fast a remote avatar plays the clip its sender's scene chose.
//!
//! The clip belongs to the sender's motion. Past the newest state and through a correction the
//! avatar is drawn slower or faster than its sender moved, and the clip is played slower or faster
//! with it. Which clip plays never changes here: any scene can move its player with clips of its
//! own, and nothing received tells what one shows.

use bevy::prelude::*;
use comms::pulse::REST_SPEED;

use super::RemoteTimeline;
use crate::remote_timeline::buffer::Point;

/// The most a clip is hurried. A catch-up is drawn below that, but a state sent as its sender sped
/// up can read any share of the speed drawn.
const PACE_MAX: f32 = 2.0;

/// The speed a remote avatar is drawn at across the ground, as a multiple of the speed its sender
/// moved at, up to [`PACE_MAX`]: how fast the sender's clip plays, against the speed sent with it.
/// 1 in the air, and for a sender that stands: there is no share to take of its speed.
#[derive(Component, Clone, Copy, Debug, PartialEq)]
pub struct RemotePace(pub(crate) f32);

impl Default for RemotePace {
    fn default() -> Self {
        Self(1.0)
    }
}

/// The velocity sent for server time `t`: between the two points around it, as the gait blend is
/// read, and the last one's past it. `None` where the points carry none.
fn sent_velocity(points: &[Point], t: f64) -> Option<Vec3> {
    let next = points.partition_point(|point| point.s <= t);
    let Some(a) = next.checked_sub(1).map(|i| &points[i]) else {
        return points.first()?.velocity;
    };
    let from = a.velocity?;
    match points.get(next) {
        Some(b) if !b.snap => {
            let share = ((t - a.s) / (b.s - a.s)) as f32;
            Some(from.lerp(b.velocity.unwrap_or(from), share))
        }
        _ => Some(from),
    }
}

impl RemoteTimeline {
    /// This frame's [`RemotePace`].
    pub(super) fn pace(&self) -> RemotePace {
        let grounded = self.locomotion.is_some_and(|state| state.grounded);
        let (Some(pose), Some(step), true) = (self.pose, self.step, grounded) else {
            return RemotePace::default();
        };
        let sent = sent_velocity(self.buffer.points(), step.t_play)
            .map_or(0.0, |velocity| velocity.with_y(0.0).length());
        if sent < REST_SPEED {
            return RemotePace::default();
        }
        RemotePace((pose.drawn_velocity.length() / sent).min(PACE_MAX))
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use bevy::time::TimeUpdateStrategy;
    use common::structs::{
        AvatarDynamicState, EmoteLifecycleEvent, ForeignAvatar, MoveKind, PrimaryUser,
        SceneDrivenAnimationRequest,
    };
    use comms::global_crdt::{
        ForeignSceneAnim, PlayerPositionEvent, PlayerSceneAnimEvent, PulseCarriesSceneAnimation,
    };
    use dcl_component::{
        proto_components::kernel::comms::rfc4::movement::GlideState,
        transform_and_parent::{DclQuat, DclTranslation},
    };

    use super::*;
    use crate::{
        animate::{animate, ActiveEmote, ActiveEmoteSource},
        foreign_dynamics::{add_playback_systems, RemoteGait},
        replication_sim::Clip,
    };

    const FRAME: f64 = 1.0 / 60.0;
    /// The sender's states are this far apart, seconds.
    const SPACING: f64 = 0.1;
    const SPEED: f32 = 6.0;
    /// The speed the engine's run clip shows at its own pace, m/s.
    const RUN_CLIP_SPEED: f32 = 4.5;
    /// The sender's states from here up to [`RESUMED`] are lost, seconds.
    const LOST: f64 = 2.0;
    const RESUMED: f64 = 3.5;
    /// By then the run-on past the last state before the loss has halted, seconds.
    const HALTED: f64 = 3.1;

    /// The clips the sender's movement scene plays.
    #[derive(Clone, Copy, Debug, PartialEq)]
    enum SceneClips {
        /// Its run while it moves, its idle while it stands.
        Gait,
        /// Its run while it moves, sent as one a scene emote may take over.
        OverridableRun,
        /// One clip whatever it does, as of a driver in a seat.
        Seat,
    }

    /// A sender that moves north at [`SPEED`] until `stop`, then stands.
    struct Sender {
        stop: f64,
        /// `None`: no scene plays its clips, and the engine picks them.
        clips: Option<SceneClips>,
        /// None of its states is lost.
        lossless: bool,
        airborne: bool,
        /// The velocity it sends while it moves, m/s.
        sent_speed: f32,
        /// The speed it plays its scene's clips at.
        clip_speed: f32,
    }

    impl Default for Sender {
        fn default() -> Self {
            Self {
                stop: f64::INFINITY,
                clips: None,
                lossless: false,
                airborne: false,
                sent_speed: SPEED,
                clip_speed: 1.0,
            }
        }
    }

    impl Sender {
        fn state(&self, avatar: Entity, t: f64) -> PlayerPositionEvent {
            let moves = t < self.stop;
            let north = SPEED * t.min(self.stop) as f32;
            let anim = self.clips.map(|clips| {
                let (name, idle) = match clips {
                    SceneClips::Seat => ("Seat", false),
                    _ if !moves => (Clip::Idle.scene_name(), true),
                    SceneClips::Gait => (Clip::Run.scene_name(), false),
                    SceneClips::OverridableRun => (Clip::Run.scene_name(), true),
                };
                SceneDrivenAnimationRequest {
                    urn: format!("urn:decentraland:off-chain:scene-emote:movement-{name}-true"),
                    r#loop: true,
                    speed: self.clip_speed,
                    idle,
                    transition_seconds: 0.2,
                    ..Default::default()
                }
            });
            PlayerPositionEvent {
                player: avatar,
                timestamp: t,
                translation: DclTranslation::from_bevy_translation(Vec3::new(0.0, 5.0, -north)),
                rotation: DclQuat::default(),
                velocity: if moves {
                    Vec3::NEG_Z * self.sent_speed
                } else {
                    Vec3::ZERO
                },
                grounded: Some(!self.airborne),
                jump_count: 0,
                glide_state: GlideState::PropClosed,
                jumping: false,
                // the top of the range, a run
                movement_blend: if moves { 3.0 } else { 0.0 },
                teleport: false,
                precision: Vec3::ZERO,
                scene_anim: Some(ForeignSceneAnim {
                    anim,
                    tilt: (0.0, 0.0),
                }),
                receipt: None,
            }
        }
    }

    /// One frame of the avatar as it is drawn.
    #[derive(Debug, Clone, Copy)]
    struct Drawn {
        t: f64,
        /// Its speed across the ground, m/s.
        speed: f32,
        /// [`Clip::Other`] for the seat.
        clip: Clip,
        clip_speed: f32,
        source: ActiveEmoteSource,
        gait: MoveKind,
        sent: Option<MoveKind>,
        /// The velocity the animation reads, m/s across the ground.
        read: f32,
        /// The path's own, without the corrections.
        path: f32,
    }

    /// Plays `sender` for `secs` through the playback and the clip selection.
    fn play(sender: Sender, secs: f64) -> Vec<Drawn> {
        let mut app = App::new();
        app.add_plugins(MinimalPlugins)
            .insert_resource(TimeUpdateStrategy::ManualDuration(Duration::from_secs_f64(
                FRAME,
            )))
            .add_event::<PlayerPositionEvent>()
            .add_event::<PlayerSceneAnimEvent>()
            .add_event::<EmoteLifecycleEvent>()
            .add_systems(PostUpdate, animate);
        add_playback_systems(&mut app);
        app.insert_resource(PulseCarriesSceneAnimation(sender.clips.is_some()));
        app.world_mut().spawn(PrimaryUser::default());
        let avatar = app
            .world_mut()
            .spawn((
                ForeignAvatar,
                Transform::default(),
                GlobalTransform::default(),
            ))
            .id();
        app.update();

        let mut drawn = Vec::new();
        let mut last: Option<Vec3> = None;
        let mut sent = 0;
        for frame in 0..(secs / FRAME) as usize {
            let t = frame as f64 * FRAME;
            while sent as f64 * SPACING <= t {
                let at = sent as f64 * SPACING;
                if sender.lossless || !(LOST..RESUMED).contains(&at) {
                    let state = sender.state(avatar, at);
                    app.world_mut().send_event(state);
                }
                sent += 1;
            }
            app.update();
            let world = app.world();
            let position = world.get::<Transform>(avatar).unwrap().translation;
            let from = last.replace(position).unwrap_or(position);
            let (Some(emote), Some(pose)) = (
                world.get::<ActiveEmote>(avatar),
                world.get::<RemoteTimeline>(avatar).and_then(|t| t.pose),
            ) else {
                continue;
            };
            let dynamics = world.get::<AvatarDynamicState>(avatar).unwrap();
            drawn.push(Drawn {
                t,
                speed: ((position - from) / FRAME as f32).with_y(0.0).length(),
                clip: Clip::of_urn(&emote.urn).unwrap_or(Clip::Other),
                clip_speed: emote.speed(),
                source: emote.source(),
                gait: dynamics.move_kind,
                sent: world.get::<RemoteGait>(avatar).unwrap().move_kind(),
                read: dynamics.velocity.with_y(0.0).length(),
                path: pose.velocity.with_y(0.0).length(),
            });
        }
        drawn
    }

    fn between(drawn: &[Drawn], from: f64, to: f64) -> Vec<Drawn> {
        let frames: Vec<Drawn> = drawn
            .iter()
            .filter(|d| (from..to).contains(&d.t))
            .copied()
            .collect();
        assert!(!frames.is_empty(), "no frame from {from} to {to} s");
        frames
    }

    /// The frames of the catch-up drawn faster than `above`, m/s, past its first tenths, in which
    /// the damped velocity takes up the speed.
    fn catch_up(drawn: &[Drawn], above: f32) -> Vec<Drawn> {
        let frames: Vec<Drawn> = drawn
            .iter()
            .filter(|d| d.t > RESUMED + 0.3 && d.speed > above)
            .copied()
            .collect();
        assert!(frames.len() > 20, "{} frames of catch-up", frames.len());
        frames
    }

    /// Nothing comes while the sender runs: the avatar runs on and halts, and the run it was sent
    /// halts with it instead of stepping in place.
    #[test]
    fn a_run_halted_by_a_loss_is_held_in_its_stride() {
        for clips in [None, Some(SceneClips::Gait)] {
            let drawn = play(
                Sender {
                    clips,
                    ..Default::default()
                },
                RESUMED,
            );
            for d in between(&drawn, HALTED, RESUMED) {
                assert!(d.speed < 0.1, "the run-on has not halted: {d:?}");
                assert_eq!(d.clip, Clip::Run, "{clips:?}: {d:?}");
                assert!(d.clip_speed.abs() < 0.05, "{clips:?}: {d:?}");
            }
        }
    }

    /// The states come back metres ahead, from a sender still running: the run it sends plays as
    /// fast as the avatar is drawn, and as sent once it has caught up.
    #[test]
    fn a_catch_up_hurries_the_clip_that_was_sent() {
        for clips in [None, Some(SceneClips::Gait)] {
            let drawn = play(
                Sender {
                    clips,
                    ..Default::default()
                },
                9.0,
            );
            let own = clips.map_or(RUN_CLIP_SPEED, |_| SPEED);
            let hurried = catch_up(&drawn, SPEED + 1.0);
            for d in &hurried {
                assert_eq!(d.clip, Clip::Run, "{clips:?}: {d:?}");
                let shown = d.clip_speed * own;
                assert!(
                    (shown - d.speed).abs() < 0.25 * d.speed,
                    "{clips:?}: the clip runs at {shown} m/s: {d:?}"
                );
            }
            assert!(
                hurried.iter().any(|d| d.clip_speed * own > 1.2 * SPEED),
                "{clips:?}"
            );
            for d in between(&drawn, 8.0, 9.0) {
                assert_eq!(d.clip, Clip::Run, "{clips:?}: {d:?}");
                assert!(
                    (d.clip_speed * own - SPEED).abs() < 0.02 * SPEED,
                    "{clips:?}: {d:?}"
                );
            }
        }
    }

    /// The sender stopped in the loss: there is no share to take of its speed, so what it sends
    /// standing plays as sent while the avatar comes to where it stands.
    #[test]
    fn a_catch_up_to_a_sender_that_stands_plays_its_clip_as_sent() {
        for clips in [None, Some(SceneClips::Gait)] {
            let drawn = play(
                Sender {
                    stop: 3.2,
                    clips,
                    clip_speed: 0.7,
                    ..Default::default()
                },
                7.0,
            );
            let standing: Vec<Drawn> = drawn
                .iter()
                .filter(|d| d.t > RESUMED && d.clip == Clip::Idle)
                .copied()
                .collect();
            assert!(standing.iter().any(|d| d.speed > 2.0), "{clips:?}");
            for d in standing {
                assert_eq!(d.clip_speed, clips.map_or(1.0, |_| 0.7), "{clips:?}: {d:?}");
            }
        }
    }

    /// The vehicle stopped in the loss: the avatar comes to it still seated, its clip as sent.
    #[test]
    fn a_seated_driver_of_a_stopped_vehicle_keeps_its_clip() {
        let drawn = play(
            Sender {
                stop: 3.2,
                clips: Some(SceneClips::Seat),
                ..Default::default()
            },
            7.0,
        );
        let mut standing = 0;
        for d in between(&drawn, 0.5, 7.0) {
            assert_eq!(d.clip, Clip::Other, "{d:?}");
            assert_eq!(d.source, ActiveEmoteSource::SceneMovementAnim, "{d:?}");
            if d.t > RESUMED && d.sent == Some(MoveKind::Idle) {
                assert_eq!(d.clip_speed, 1.0, "{d:?}");
                standing += usize::from(d.speed > 2.0);
            }
        }
        assert!(standing > 10, "{standing} frames of catch-up");
    }

    /// `idle` on a clip only lets a scene emote take over. Through a loss and its catch-up such a
    /// clip stays, at the pace the avatar is drawn at.
    #[test]
    fn a_clip_a_scene_emote_may_take_over_is_never_replaced() {
        let drawn = play(
            Sender {
                clips: Some(SceneClips::OverridableRun),
                ..Default::default()
            },
            9.0,
        );
        for d in between(&drawn, 0.5, 9.0) {
            assert_eq!(d.clip, Clip::Run, "{d:?}");
            assert_eq!(d.source, ActiveEmoteSource::SceneMovementAnim, "{d:?}");
        }
        assert!(between(&drawn, HALTED, RESUMED)
            .iter()
            .all(|d| d.clip_speed < 0.05));
        assert!(catch_up(&drawn, SPEED + 1.0)
            .iter()
            .any(|d| d.clip_speed > 1.2));
    }

    /// Without a loss the gait is the one sent and the clip plays as sent, through a run and its
    /// stop.
    #[test]
    fn without_a_loss_the_clip_plays_as_sent() {
        for clips in [None, Some(SceneClips::Gait)] {
            let drawn = play(
                Sender {
                    stop: 3.0,
                    clips,
                    lossless: true,
                    ..Default::default()
                },
                5.0,
            );
            for d in between(&drawn, 1.0, 5.0) {
                if clips.is_some() {
                    assert_eq!(d.source, ActiveEmoteSource::SceneMovementAnim, "{d:?}");
                } else {
                    assert_eq!(Some(d.gait), d.sent, "{d:?}");
                }
                if clips.is_some() && !(3.0..3.6).contains(&d.t) {
                    assert!((d.clip_speed - 1.0).abs() < 0.02, "{d:?}");
                }
            }
        }
    }

    /// A clip is hurried to twice its pace at most, however little of the speed drawn was sent.
    #[test]
    fn a_clip_is_hurried_to_twice_its_pace_at_most() {
        let drawn = play(
            Sender {
                clips: Some(SceneClips::Gait),
                sent_speed: 1.5,
                lossless: true,
                ..Default::default()
            },
            3.0,
        );
        for d in between(&drawn, 1.0, 3.0) {
            assert!(d.speed > 3.0 * 1.5, "{d:?}");
            assert_eq!(d.clip_speed, PACE_MAX, "{d:?}");
        }
    }

    /// In the air the clip plays as sent, and the animation reads the path's own velocity.
    #[test]
    fn in_the_air_a_catch_up_changes_nothing() {
        let drawn = play(
            Sender {
                clips: Some(SceneClips::Gait),
                airborne: true,
                ..Default::default()
            },
            7.0,
        );
        assert!(catch_up(&drawn, SPEED + 1.0)
            .iter()
            .any(|d| d.speed > d.path + 0.5));
        for d in between(&drawn, 0.5, 7.0) {
            assert_eq!(d.clip_speed, 1.0, "{d:?}");
            assert_eq!(d.read, d.path, "{d:?}");
        }
    }

    /// A peer's clip at the largest speed a number holds stays a number while a catch-up hurries
    /// it: the clip player panics on an infinite one.
    #[test]
    fn a_catch_up_hurries_no_clip_to_an_infinite_speed() {
        let drawn = play(
            Sender {
                clips: Some(SceneClips::Gait),
                clip_speed: f32::MAX,
                ..Default::default()
            },
            7.0,
        );
        assert!(catch_up(&drawn, SPEED + 1.0)
            .iter()
            .any(|d| d.source == ActiveEmoteSource::SceneMovementAnim));
        assert!(drawn.iter().all(|d| d.clip_speed.is_finite()));
    }
}
