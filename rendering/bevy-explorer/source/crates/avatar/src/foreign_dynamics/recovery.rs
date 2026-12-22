//! When a remote avatar is recovering from lost states, so its gait follows the motion drawn.
//!
//! Between two received states the avatar's motion is its sender's, and so is the gait sent with
//! them. Past the newest state, and while a large correction brings the avatar back to its path,
//! the receiver makes the motion up: the sent gait would walk an avatar that stands, and stand one
//! that runs to where the states came back. There `animate` reads the gait and the clip's pace
//! from the speed drawn, against the speed its sender moved at ([`RemoteRecovery`]). It takes the received states and the drawn motion
//! alone.

use bevy::prelude::*;
use common::structs::MoveKind;
use comms::pulse::REST_SPEED;

use super::{RemoteGait, RemoteTimeline};
use crate::{
    animate::SentMotion,
    remote_timeline::{
        buffer::Point,
        curve::{carried, carried_walk_speed, RenderedPose},
    },
};

/// A recovery ends once the correction left across the ground is this short, m.
const END_OFFSET: f32 = 0.05;
/// A sender that sends standing still with more speed than this is moved by the ground, m/s: the
/// slowest walk sent as standing still is slower.
const GROUND_SPEED: f32 = 2.0 * REST_SPEED;

/// Set while the avatar recovers: its sender's motion at the state whose clip is due, gait and
/// speed from that one state. `None` on the timeline of received states, which plays as sent.
#[derive(Component, Default, Clone, Copy, Debug, PartialEq)]
pub struct RemoteRecovery(pub(crate) Option<SentMotion>);

/// One avatar's recovery, stepped with each pose drawn.
#[derive(Default)]
pub(super) struct Recovery {
    active: bool,
    /// The sender stands on ground that moves it, or did when the correction still open began.
    carried: bool,
    /// How fast the sender goes across ground that moves under its walk, m/s, where its positions
    /// show that; zero otherwise.
    carry: f32,
}

impl Recovery {
    /// Steps the recovery to the `pose` drawn at `t_play` on the path through `points`.
    /// `sent_moving`: the gait sent for it is not standing still. `steady`: how long past the
    /// newest state the path runs at the sent velocity, seconds, unless its sender was braking.
    ///
    /// A recovery starts where that time ends, past a moving newest state, or at a large
    /// correction. It lasts until the correction is closed and the playhead is between two states
    /// of the regular stream, or at one that stands. A sender that stands on moving ground stands
    /// through it, and through the catch-up if the ground stops: the speed drawn is the ground's.
    pub(super) fn step(
        &mut self,
        pose: &RenderedPose,
        points: &[Point],
        t_play: f64,
        sent_moving: bool,
        steady: f64,
    ) {
        let next = points.partition_point(|point| point.s <= t_play);
        let offset = pose.offset.with_y(0.0).length();
        let runs_on = pose.extrapolating && sent_moving;
        let carry = next
            .checked_sub(1)
            .map_or(0.0, |at| carried_walk_speed(points, at));
        // The positions show no carry for a few states after a loss: until they do, and to the end
        // of the recovery, the ground does what it did.
        if carry > 0.0 || !(self.active || runs_on) {
            self.carry = carry;
        }
        self.carried = !sent_moving
            && (self.on_moving_ground(points, next) || (self.carried && offset > END_OFFSET));
        if self.carried || pose.drawn_velocity.is_none() {
            self.active = false;
            return;
        }
        let past = points.last().map_or(0.0, |last| t_play - last.s);
        // The pair played spans the loss: the states say where it ends, not how it went.
        let in_gap = points.get(next).is_some_and(|next| !next.continuous);
        self.active = (runs_on && past > steady)
            || pose.offset_large
            || (self.active && (runs_on || in_gap || offset > END_OFFSET));
    }

    /// Whether the state before `next` is a standing sender's that the ground moves: it sends that
    /// velocity, or its positions show it ([`carried`]). Across a loss the positions do not tell
    /// for two states; until then the ground does what it did.
    fn on_moving_ground(&self, points: &[Point], next: usize) -> bool {
        let Some(at) = next.checked_sub(1) else {
            return self.carried;
        };
        // The gait due eases to standing before the playhead reaches the stop: the state before
        // it still runs at its own speed, not the ground's.
        if RemoteGait(points[at].movement_blend).move_kind() != Some(MoveKind::Idle) {
            return false;
        }
        let sent = points[at].velocity.unwrap_or_default().with_y(0.0).length();
        if sent > GROUND_SPEED {
            return true;
        }
        let regular = at >= 2 && points[at - 1].continuous && points[at].continuous;
        if regular {
            carried(points, at)
        } else {
            self.carried
        }
    }
}

impl RemoteTimeline {
    /// While the avatar recovers, the velocity it is drawn at across the ground, m/s.
    pub(super) fn drawn_velocity(&self) -> Option<Vec3> {
        self.pose
            .and_then(|pose| pose.drawn_velocity)
            .filter(|_| self.recovery.active)
    }

    /// This frame's [`RemoteRecovery`].
    pub(super) fn recovering(&self) -> RemoteRecovery {
        RemoteRecovery(self.recovery.active.then(|| {
            self.view()
                .past
                .map_or_else(SentMotion::default, |state| SentMotion {
                    gait: RemoteGait(state.movement_blend).move_kind(),
                    speed: state
                        .velocity
                        .map(|velocity| velocity.with_y(0.0).length())
                        .filter(|speed| *speed >= REST_SPEED)
                        .unwrap_or(0.0)
                        .max(self.recovery.carry),
                    catch_up: self.sampler.shaping().catch_up_share() as f32,
                })
        }))
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use bevy::time::TimeUpdateStrategy;
    use common::structs::{
        AvatarDynamicState, EmoteLifecycleEvent, ForeignAvatar, PrimaryUser,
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
        foreign_dynamics::add_playback_systems,
        replication_sim::Clip,
    };

    const FRAME: f64 = 1.0 / 60.0;
    /// The sender's states are this far apart, seconds.
    const SPACING: f64 = 0.1;
    const SPEED: f32 = 6.0;
    /// The sender's states from here up to [`RESUMED`] are lost, seconds.
    const LOST: f64 = 2.0;
    const RESUMED: f64 = 3.5;
    /// By then the run-on past the last state before the loss has halted, seconds.
    const HALTED: f64 = 3.1;

    /// A sender that runs north at [`SPEED`] until `stop`, then stands.
    struct Sender {
        stop: f64,
        /// Its movement scene plays its clips, which come with its states.
        scene: bool,
        /// None of its states is lost.
        lossless: bool,
        /// The ground carries it at [`SPEED`]: it stands on it, and sends that it does.
        carried: bool,
        /// The gait blend it sends while it moves.
        blend: f32,
        /// The velocity it sends while it moves, m/s: some senders leave the ground's out.
        sent_speed: f32,
        /// The speed it plays its scene's clips at.
        clip_speed: f32,
    }

    impl Default for Sender {
        fn default() -> Self {
            Self {
                stop: f64::INFINITY,
                scene: false,
                lossless: false,
                carried: false,
                // the top of the range, a run, which no drawn speed is read as
                blend: 3.0,
                sent_speed: SPEED,
                clip_speed: 1.0,
            }
        }
    }

    impl Sender {
        fn state(&self, avatar: Entity, t: f64) -> PlayerPositionEvent {
            let runs = t < self.stop && !self.carried;
            let north = SPEED * t.min(self.stop) as f32;
            let anim = self.scene.then(|| SceneDrivenAnimationRequest {
                urn: format!(
                    "urn:decentraland:off-chain:scene-emote:movement-{}-true",
                    if runs { Clip::Run } else { Clip::Idle }.scene_name()
                ),
                r#loop: true,
                speed: self.clip_speed,
                idle: !runs,
                transition_seconds: 0.2,
                ..Default::default()
            });
            PlayerPositionEvent {
                player: avatar,
                timestamp: t,
                translation: DclTranslation::from_bevy_translation(Vec3::NEG_Z * north),
                rotation: DclQuat::default(),
                velocity: if runs {
                    Vec3::NEG_Z * self.sent_speed
                } else {
                    Vec3::ZERO
                },
                grounded: Some(true),
                jump_count: 0,
                glide_state: GlideState::PropClosed,
                jumping: false,
                movement_blend: if runs { self.blend } else { 0.0 },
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
        clip: Clip,
        clip_speed: f32,
        source: ActiveEmoteSource,
        gait: MoveKind,
        sent: Option<MoveKind>,
        recovering: bool,
        /// Where it stands north of the start, m.
        north: f32,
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
        app.insert_resource(PulseCarriesSceneAnimation(sender.scene));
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
            let Some(emote) = world.get::<ActiveEmote>(avatar) else {
                continue;
            };
            drawn.push(Drawn {
                t,
                speed: ((position - from) / FRAME as f32).with_y(0.0).length(),
                clip: Clip::of_urn(&emote.urn).unwrap_or(Clip::Other),
                clip_speed: emote.speed(),
                source: emote.source(),
                gait: world.get::<AvatarDynamicState>(avatar).unwrap().move_kind,
                sent: world.get::<RemoteGait>(avatar).unwrap().move_kind(),
                recovering: world.get::<RemoteRecovery>(avatar).unwrap().0.is_some(),
                north: -position.z,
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
    /// the gait takes up the speed.
    fn catch_up(drawn: &[Drawn], above: f32) -> Vec<Drawn> {
        let frames: Vec<Drawn> = drawn
            .iter()
            .filter(|d| d.t > RESUMED + 0.3 && d.speed > above)
            .copied()
            .collect();
        assert!(frames.len() > 20, "{} frames of catch-up", frames.len());
        frames
    }

    /// Nothing comes while the sender runs: the avatar runs on, halts, and stands until the
    /// states come again, whichever clip its sender plays.
    #[test]
    fn an_avatar_halted_by_a_loss_stands_instead_of_running_in_place() {
        for scene in [false, true] {
            let drawn = play(
                Sender {
                    scene,
                    ..Default::default()
                },
                RESUMED,
            );
            for d in between(&drawn, HALTED, RESUMED) {
                assert!(d.speed < 0.1, "the run-on has not halted: {d:?}");
                assert_eq!(d.sent, Some(MoveKind::Run), "{d:?}");
                assert_eq!(d.clip, Clip::Idle, "scene {scene}: {d:?}");
            }
        }
    }

    /// The states come back metres ahead, from a sender that stopped in the loss: the avatar runs
    /// there at the pace it is drawn at, and then stands as sent.
    #[test]
    fn a_catch_up_to_a_sender_that_stopped_runs_there_and_stands() {
        for scene in [false, true] {
            let stop = 3.2;
            let drawn = play(
                Sender {
                    stop,
                    scene,
                    ..Default::default()
                },
                7.0,
            );
            let mut stood_as_sent = 0;
            for d in catch_up(&drawn, 3.5) {
                assert_eq!(d.clip, Clip::Run, "scene {scene}: {d:?}");
                // the engine's run clip shows 4.5 m/s at its own pace
                if d.source == ActiveEmoteSource::VelocitySelected {
                    let paced = d.clip_speed * 4.5;
                    assert!(
                        (paced - d.speed).abs() < 0.5 * d.speed,
                        "the clip runs at {paced} m/s: {d:?}"
                    );
                }
                stood_as_sent += usize::from(d.sent == Some(MoveKind::Idle));
            }
            assert!(stood_as_sent > 10, "{stood_as_sent} frames sent standing");
            for d in between(&drawn, 6.5, 7.0) {
                assert!(!d.recovering && d.speed < 0.01, "{d:?}");
                assert!((d.north - SPEED * stop as f32).abs() < 0.05, "{d:?}");
                assert_eq!(d.clip, Clip::Idle, "{d:?}");
                assert_eq!(d.source == ActiveEmoteSource::SceneMovementAnim, scene);
            }
        }
    }

    /// The states come back metres ahead, from a sender still running: the avatar catches up at
    /// the drawn speed's gait, and the sent gait and clip apply again once it has.
    #[test]
    fn the_sent_gait_applies_again_after_the_catch_up() {
        for scene in [false, true] {
            let drawn = play(
                Sender {
                    scene,
                    ..Default::default()
                },
                9.0,
            );
            for d in catch_up(&drawn, SPEED + 1.0) {
                assert_eq!(d.clip, Clip::Run, "scene {scene}: {d:?}");
                if scene {
                    assert_eq!(d.source, ActiveEmoteSource::SceneMovementAnim, "{d:?}");
                    assert!((0.4..=2.0).contains(&d.clip_speed), "{d:?}");
                }
            }
            // the clip keeps up with the catch-up
            assert!(
                !scene
                    || catch_up(&drawn, SPEED + 1.0)
                        .iter()
                        .any(|d| d.clip_speed > 1.2)
            );
            for d in between(&drawn, 8.0, 9.0) {
                assert!(!d.recovering, "{d:?}");
                assert_eq!(d.clip, Clip::Run, "{d:?}");
                if scene {
                    assert_eq!(d.source, ActiveEmoteSource::SceneMovementAnim, "{d:?}");
                    assert_eq!(d.clip_speed, 1.0, "the sent pace: {d:?}");
                } else {
                    assert_eq!(d.gait, MoveKind::Run, "{d:?}");
                }
            }
        }
    }

    /// Without a loss there is no recovery, through a run and its stop: every frame shows the gait
    /// sent for it.
    #[test]
    fn without_a_loss_the_gait_is_the_one_sent() {
        for scene in [false, true] {
            let drawn = play(
                Sender {
                    stop: 3.0,
                    scene,
                    lossless: true,
                    ..Default::default()
                },
                5.0,
            );
            for d in between(&drawn, 0.5, 5.0) {
                assert!(!d.recovering, "{d:?}");
                if !scene {
                    assert_eq!(Some(d.gait), d.sent, "{d:?}");
                } else {
                    assert_eq!(d.source, ActiveEmoteSource::SceneMovementAnim, "{d:?}");
                    assert_eq!(d.clip_speed, 1.0, "{d:?}");
                }
            }
        }
    }

    /// A sender that stands on moving ground stands on it through a loss: the run-on, and the
    /// catch-up to where the ground took it, whether or not the ground stopped there.
    #[test]
    fn a_carried_avatar_stands_through_a_loss() {
        for stop in [f64::INFINITY, 3.2] {
            let drawn = play(
                Sender {
                    stop,
                    carried: true,
                    ..Default::default()
                },
                7.0,
            );
            assert!(catch_up(&drawn, 3.5).len() > 20);
            for d in between(&drawn, 1.0, 7.0) {
                assert_eq!(d.clip, Clip::Idle, "stop {stop}: {d:?}");
            }
        }
    }

    /// A sender walks on moving ground, and sends its walk with the ground's speed in it or without:
    /// the avatar walks through the run-on, stands where that halts, and walks through the catch-up.
    #[test]
    fn a_walk_on_moving_ground_never_runs_in_a_loss() {
        for sent_speed in [SPEED, 1.5] {
            let drawn = play(
                Sender {
                    blend: 1.0,
                    sent_speed,
                    ..Default::default()
                },
                9.0,
            );
            for d in catch_up(&drawn, SPEED + 1.0) {
                assert!(d.recovering, "sent {sent_speed} m/s: {d:?}");
                assert_eq!(d.clip, Clip::Walk, "sent {sent_speed} m/s: {d:?}");
            }
            for d in between(&drawn, 1.0, 9.0) {
                assert_ne!(d.clip, Clip::Run, "sent {sent_speed} m/s: {d:?}");
            }
            for d in between(&drawn, HALTED, RESUMED) {
                assert_eq!(d.clip, Clip::Idle, "sent {sent_speed} m/s: {d:?}");
            }
        }
    }

    /// The stop comes just after the last state before the loss: the run-on goes past it, and the
    /// avatar steps back to it, its clip in reverse, instead of sliding there in idle.
    #[test]
    fn a_run_on_past_a_lost_stop_steps_back_to_it() {
        let stop = 1.95;
        let drawn = play(
            Sender {
                stop,
                ..Default::default()
            },
            6.0,
        );
        let end = SPEED * stop as f32;
        let halted = between(&drawn, HALTED, RESUMED)[0];
        assert!(halted.north > end + 0.5, "no overshoot: {halted:?}");
        let back = between(&drawn, RESUMED, 5.0);
        assert!(
            back.iter()
                .any(|d| d.clip != Clip::Idle && d.clip_speed < 0.0),
            "{back:?}"
        );
        for d in between(&drawn, 5.0, 6.0) {
            assert_eq!(d.clip, Clip::Idle, "{d:?}");
            assert!((d.north - end).abs() < 0.05, "{d:?}");
        }
    }

    /// A peer's clip at the largest speed a number holds stays a number while a catch-up hurries
    /// it: the clip player panics on an infinite one.
    #[test]
    fn a_catch_up_hurries_no_clip_to_an_infinite_speed() {
        let drawn = play(
            Sender {
                scene: true,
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
