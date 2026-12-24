//! How fast a remote avatar plays the clip its sender's scene chose.
//!
//! The clip belongs to the sender's motion. Past the newest state and through a correction the
//! avatar is drawn slower or faster than its sender moved, and the clip is played slower or faster
//! with it. Which clip plays never changes here: any scene can move its player with clips of its
//! own, and nothing received tells what one shows.

use bevy::prelude::*;
use comms::pulse::REST_SPEED;

use super::RemoteTimeline;
use crate::remote_timeline::{
    buffer::Point,
    curve::{fitted, Fitted},
};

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

impl RemotePace {
    /// Of an avatar drawn at `drawn` m/s across the ground whose sender moved at `sent`.
    fn of(drawn: f32, sent: f32) -> Self {
        if sent < REST_SPEED {
            return Self::default();
        }
        Self((drawn / sent).min(PACE_MAX))
    }
}

impl RemoteTimeline {
    /// This frame's [`RemotePace`], by the speed sent for the moment being played.
    pub(super) fn pace(&self) -> RemotePace {
        let grounded = self.locomotion.is_some_and(|state| state.grounded);
        let (Some(pose), Some(step), true) = (self.pose, self.step, grounded) else {
            return RemotePace::default();
        };
        let points = self.buffer.points();
        let reached = points.partition_point(|point| point.s <= step.t_play);
        let sent = points.get(reached.saturating_sub(1)).map_or(0.0, |last| {
            sent_speed(last, points.get(reached), step.t_play)
        });
        RemotePace::of(pose.drawn_velocity.length(), sent)
    }
}

/// The speed across the ground, m/s, that was sent for the time `t`, `last` being the state reached
/// and `next` the one after it. It changes as the path between them is drawn, so a start or a stop
/// without a loss is no catch-up.
fn sent_speed(last: &Point, next: Option<&Point>, t: f64) -> f32 {
    let across = |velocity: Vec3| velocity.with_y(0.0).length();
    let Some(from) = last.velocity else {
        return 0.0;
    };
    let Some((next, to)) = next
        .filter(|next| !next.snap && last.s <= t)
        .and_then(|next| Some((next, next.velocity?)))
    else {
        return across(from);
    };
    let share = ((t - last.s) / (next.s - last.s)) as f32;
    match fitted(last, next) {
        Fitted::Smooth => across(from.lerp(to, share)),
        // Past a step down the clip of the faster state still plays, and slows with the avatar.
        Fitted::Stepped { share: step } if share >= step => across(from).max(across(to)),
        Fitted::Stepped { .. } | Fitted::Line => across(from),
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

    /// How fast a sender that starts gains speed, m/s², as the movement scene does on the ground.
    const START_ACCEL: f32 = 20.0;

    /// A sender that moves north at `speed` until `stop`, then stands.
    struct Sender {
        /// When it starts from rest, at [`START_ACCEL`]; `None`: it moves from the first state on.
        start: Option<f64>,
        stop: f64,
        /// m/s.
        speed: f32,
        /// `None`: no scene plays its clips, and the engine picks them.
        clips: Option<SceneClips>,
        /// None of its states is lost.
        lossless: bool,
        airborne: bool,
        /// The speed it plays its scene's clips at.
        clip_speed: f32,
    }

    impl Default for Sender {
        fn default() -> Self {
            Self {
                start: None,
                stop: f64::INFINITY,
                speed: SPEED,
                clips: None,
                lossless: false,
                airborne: false,
                clip_speed: 1.0,
            }
        }
    }

    impl Sender {
        /// Its speed at `t`, m/s, and how far north it has come, m.
        fn motion(&self, t: f64) -> (f32, f32) {
            let moving = (t.min(self.stop) - self.start.unwrap_or(0.0)).max(0.0) as f32;
            let gaining = self.start.map_or(0.0, |_| self.speed / START_ACCEL);
            let north = if moving < gaining {
                0.5 * START_ACCEL * moving * moving
            } else {
                self.speed * (moving - 0.5 * gaining)
            };
            let speed = if t >= self.stop {
                0.0
            } else if moving < gaining {
                START_ACCEL * moving
            } else {
                self.speed
            };
            (speed, north)
        }

        fn state(&self, avatar: Entity, t: f64) -> PlayerPositionEvent {
            let (speed, north) = self.motion(t);
            let moves = speed > 0.0;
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
                velocity: Vec3::NEG_Z * speed,
                grounded: Some(!self.airborne),
                jump_count: 0,
                fall: Default::default(),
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
            // the playhead has reached the state that stands
            if d.t > RESUMED + 0.3 {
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
                // up to the stop and through it, the engine's run at the speed drawn
                if clips.is_some() || d.t < 3.0 {
                    let own = clips.map_or(RUN_CLIP_SPEED / SPEED, |_| 1.0);
                    assert!((d.clip_speed * own - 1.0).abs() < 0.02, "{clips:?}: {d:?}");
                }
            }
        }
    }

    /// A start from rest takes a few states to its full speed. The avatar is drawn speeding up
    /// between them, and with nothing lost that hurries no clip.
    #[test]
    fn a_start_without_a_loss_hurries_no_clip() {
        for speed in [1.5, SPEED, 8.0] {
            // the first moving state goes out one frame after the start
            for start in [1.0 - FRAME, 1.0 - 0.5 * SPACING] {
                let drawn = play(
                    Sender {
                        start: Some(start),
                        speed,
                        clips: Some(SceneClips::Gait),
                        lossless: true,
                        ..Default::default()
                    },
                    3.0,
                );
                let run: Vec<&Drawn> = drawn.iter().filter(|d| d.clip == Clip::Run).collect();
                assert!(run.len() > 60, "{speed} m/s: {} frames of run", run.len());
                for d in run {
                    assert!(d.clip_speed < 1.1, "{speed} m/s from {start} s: {d:?}");
                }
            }
        }
    }

    /// A clip is hurried to twice its pace at most, and a sender at rest gives no share.
    #[test]
    fn a_clip_is_hurried_to_twice_its_pace_at_most() {
        for (drawn, sent, pace) in [
            (0.0, 6.0, 0.0),
            (3.0, 6.0, 0.5),
            (9.0, 6.0, 1.5),
            (12.5, 6.0, PACE_MAX),
            (6.0, 0.0, 1.0),
            (6.0, 0.9 * REST_SPEED, 1.0),
        ] {
            assert_eq!(RemotePace::of(drawn, sent), RemotePace(pace));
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
