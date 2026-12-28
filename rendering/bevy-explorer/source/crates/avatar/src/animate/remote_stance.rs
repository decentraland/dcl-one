//! The fall and the hard landing of a remote player who sends them as movement fields and no scene
//! clip, drawn with the clips of the local player's own movement scene.

use bevy::prelude::{warn, Component};
use collectibles::EmoteUrn;
use common::{
    movement_clip::{HARD_LANDING_ENTER_CLIP, HARD_LANDING_LOOP_CLIP, LONG_FALL_CLIP, SLIDE_CLIP},
    structs::MoveKind,
};
use comms::global_crdt::scene_anim_urn;

use super::{ActiveEmote, ActiveEmoteSource, EmotePlayback, URN_GLIDE};
use crate::remote_timeline::legacy_animation::Stance;

/// The transition into each clip, seconds, as the movement scene plays it (`character-animator.ts`,
/// where the long fall's is a share, 0.33667788, of a fall loop of 40 frames at 60 fps, and
/// `SLIDE_FADE` in `animation-parameters.ts`). The slide's is also the one back from it to the long
/// fall.
const LONG_FALL_TRANSITION: f32 = 0.2245;
const SLIDE_TRANSITION: f32 = 1.0 / 7.0;
const HARD_LANDING_TRANSITION: f32 = 0.0585;
/// Out of the opening glider, the other fall a hard landing ends.
const GLIDE_HARD_LANDING_TRANSITION: f32 = 0.1;
const HARD_LANDING_LOOP_TRANSITION: f32 = 0.15;

/// The movement scene's clips for the stances, on the scene's own entity. While no scene has them,
/// the avatars keep the engine's own clips.
#[derive(Component, Clone, Debug, PartialEq)]
pub struct MovementSceneClips {
    long_fall: EmoteUrn,
    slide: EmoteUrn,
    hard_landing_enter: EmoteUrn,
    hard_landing_loop: EmoteUrn,
}

impl MovementSceneClips {
    /// The clips of the scene `scene_hash`, whose content hash for a file `content_hash` gives.
    /// `None` when the scene lacks one of them, with a warning when it has another.
    pub fn resolve(
        scene_hash: &str,
        content_hash: impl Fn(&str) -> Option<String>,
    ) -> Option<Self> {
        let clips = [
            LONG_FALL_CLIP,
            SLIDE_CLIP,
            HARD_LANDING_ENTER_CLIP,
            HARD_LANDING_LOOP_CLIP,
        ]
        .map(|name| {
            let file = content_hash(&format!("assets/animations/{name}.glb"))?;
            EmoteUrn::new(&scene_anim_urn(scene_hash, &file)).ok()
        });
        if clips.iter().any(Option::is_some) && clips.iter().any(Option::is_none) {
            warn!("movement scene {scene_hash} lacks some of the fall and hard landing clips");
        }
        let [long_fall, slide, hard_landing_enter, hard_landing_loop] = clips;
        Some(Self {
            long_fall: long_fall?,
            slide: slide?,
            hard_landing_enter: hard_landing_enter?,
            hard_landing_loop: hard_landing_loop?,
        })
    }

    /// Whether `active` is the long fall or the slide of a remote stance.
    pub(super) fn is_falling_in(&self, active: &ActiveEmote) -> bool {
        active.source == ActiveEmoteSource::VelocitySelected
            && (active.urn == self.long_fall || active.urn == self.slide)
    }

    /// What an avatar that plays `active` plays next in `stance`; `fallback` while the clip loads
    /// and if it cannot be played.
    pub(super) fn show(
        &self,
        stance: Stance,
        active: &ActiveEmote,
        fallback: ActiveEmote,
    ) -> (ActiveEmote, MoveKind) {
        let landed = active.urn == self.hard_landing_loop
            || (active.urn == self.hard_landing_enter && active.finished);
        let (urn, repeat, transition_seconds, move_kind) = match stance {
            Stance::LongFall => (
                &self.long_fall,
                true,
                if active.urn == self.slide {
                    SLIDE_TRANSITION
                } else {
                    LONG_FALL_TRANSITION
                },
                MoveKind::LongFalling,
            ),
            Stance::Slide => (&self.slide, true, SLIDE_TRANSITION, MoveKind::Falling),
            Stance::Stunned if landed => (
                &self.hard_landing_loop,
                true,
                HARD_LANDING_LOOP_TRANSITION,
                MoveKind::Idle,
            ),
            Stance::Stunned => (
                &self.hard_landing_enter,
                false,
                if active.urn == *URN_GLIDE {
                    GLIDE_HARD_LANDING_TRANSITION
                } else {
                    HARD_LANDING_TRANSITION
                },
                MoveKind::Idle,
            ),
        };
        // Without its loop the hard landing holds the end of its start.
        let fallback = if *urn == self.hard_landing_loop {
            ActiveEmote {
                playback: EmotePlayback {
                    urn: self.hard_landing_enter.clone(),
                    finished: true,
                    ..Default::default()
                },
                transition_seconds: HARD_LANDING_TRANSITION,
                fallback: Some(Box::new(fallback)),
                ..Default::default()
            }
        } else {
            fallback
        };
        let emote = ActiveEmote {
            playback: EmotePlayback {
                urn: urn.clone(),
                repeat,
                ..Default::default()
            },
            transition_seconds,
            fallback: Some(Box::new(fallback)),
            ..Default::default()
        };
        (emote, move_kind)
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use bevy::prelude::*;
    use common::structs::{
        AvatarDynamicState, EmoteLifecycleEvent, ForeignAvatar, MoveKind, SceneDrivenAnim,
        SceneDrivenAnimationRequest,
    };

    use super::{super::*, *};
    use crate::foreign_dynamics::{RemoteGait, RemoteStance};

    fn urn(file: &str) -> EmoteUrn {
        EmoteUrn::new(&format!(
            "urn:decentraland:off-chain:scene-emote:bafymove-bafy{file}-false"
        ))
        .unwrap()
    }

    fn clips() -> MovementSceneClips {
        MovementSceneClips {
            long_fall: urn("longfall"),
            slide: urn("slide"),
            hard_landing_enter: urn("enter"),
            hard_landing_loop: urn("loop"),
        }
    }

    /// `animate` over one remote avatar, in the air without a jump.
    fn falling_app(clips: Option<MovementSceneClips>) -> (App, Entity) {
        let mut app = App::new();
        app.init_resource::<Time>()
            .add_event::<EmoteLifecycleEvent>()
            .add_systems(Update, animate);
        if let Some(clips) = clips {
            app.world_mut().spawn(clips);
        }
        let avatar = app
            .world_mut()
            .spawn((
                ForeignAvatar,
                GlobalTransform::default(),
                AvatarDynamicState {
                    ground_height: 1.0,
                    jump_time: -1.0,
                    velocity: Vec3::new(0.0, -9.0, 0.0),
                    ..Default::default()
                },
                RemoteGait::default(),
                RemoteStance::default(),
            ))
            .id();
        show(&mut app, avatar, None, false);
        (app, avatar)
    }

    /// Two frames of `stance`: the first gives a new avatar its slots.
    fn show(app: &mut App, avatar: Entity, stance: Option<Stance>, grounded: bool) {
        app.world_mut().get_mut::<RemoteStance>(avatar).unwrap().0 = stance;
        let mut dynamics = app
            .world_mut()
            .get_mut::<AvatarDynamicState>(avatar)
            .unwrap();
        dynamics.ground_height = if grounded { 0.0 } else { 1.0 };
        if grounded {
            dynamics.velocity = Vec3::ZERO;
        }
        for _ in 0..2 {
            step(app);
        }
    }

    fn step(app: &mut App) {
        app.world_mut()
            .resource_mut::<Time>()
            .advance_by(Duration::from_millis(20));
        app.update();
    }

    fn active(app: &App, avatar: Entity) -> &ActiveEmote {
        app.world().get::<ActiveEmote>(avatar).unwrap()
    }

    fn move_kind(app: &App, avatar: Entity) -> MoveKind {
        app.world()
            .get::<AvatarDynamicState>(avatar)
            .unwrap()
            .move_kind
    }

    #[test]
    fn a_long_fall_and_a_slide_loop_the_movement_scenes_clips() {
        let clips = clips();
        let (mut app, avatar) = falling_app(Some(clips.clone()));
        assert_eq!(active(&app, avatar).urn, *URN_JUMP);
        for (stance, urn, kind) in [
            (Stance::LongFall, &clips.long_fall, MoveKind::LongFalling),
            (Stance::Slide, &clips.slide, MoveKind::Falling),
        ] {
            show(&mut app, avatar, Some(stance), false);
            let shown = active(&app, avatar);
            assert_eq!(shown.urn, *urn, "{stance:?}");
            assert!(shown.repeat && shown.speed == 1.0, "{stance:?}");
            // what plays while the clip loads, or if it cannot
            let fallback = shown.fallback.as_ref().expect("the engine's own clip");
            assert_eq!(fallback.urn, *URN_JUMP, "{stance:?}");
            assert_eq!(move_kind(&app, avatar), kind, "{stance:?}");
        }
    }

    #[test]
    fn a_stun_plays_the_hard_landing_once_then_holds_its_loop() {
        let clips = clips();
        let (mut app, avatar) = falling_app(Some(clips.clone()));
        show(&mut app, avatar, Some(Stance::LongFall), false);
        show(&mut app, avatar, Some(Stance::Stunned), true);
        let shown = active(&app, avatar);
        assert_eq!(shown.urn, clips.hard_landing_enter);
        assert!(!shown.repeat);
        assert_eq!(move_kind(&app, avatar), MoveKind::Idle);

        // the play system marks the clip's end
        let mut landing = app.world_mut().get_mut::<ActiveEmote>(avatar).unwrap();
        landing.playback.finished = true;
        for _ in 0..3 {
            step(&mut app);
            let shown = active(&app, avatar);
            assert_eq!(shown.urn, clips.hard_landing_loop);
            assert!(shown.repeat);
        }
        show(&mut app, avatar, None, true);
        assert_eq!(active(&app, avatar).urn, *URN_IDLE);
    }

    /// A loop that cannot be played leaves the avatar at the end of the hard landing's start.
    #[test]
    fn a_hard_landing_without_its_loop_does_not_start_again() {
        let clips = clips();
        let (mut app, avatar) = falling_app(Some(clips.clone()));
        show(&mut app, avatar, Some(Stance::LongFall), false);
        show(&mut app, avatar, Some(Stance::Stunned), true);
        let mut landing = app.world_mut().get_mut::<ActiveEmote>(avatar).unwrap();
        landing.playback.finished = true;
        for _ in 0..3 {
            step(&mut app);
            let mut shown = app.world_mut().get_mut::<ActiveEmote>(avatar).unwrap();
            assert_eq!(shown.urn, clips.hard_landing_loop);
            // the play system puts the fallback in the place of a clip that fails
            *shown = *shown.fallback.take().unwrap();
            assert_eq!(shown.urn, clips.hard_landing_enter);
            assert!(shown.finished && !shown.repeat);
        }
    }

    #[test]
    fn each_fall_clip_blends_in_as_the_movement_scene_plays_it() {
        let (mut app, avatar) = falling_app(Some(clips()));
        for (stance, seconds) in [
            (Stance::LongFall, 0.2245),
            (Stance::Slide, 1.0 / 7.0),
            (Stance::LongFall, 1.0 / 7.0),
        ] {
            app.world_mut().get_mut::<RemoteStance>(avatar).unwrap().0 = Some(stance);
            step(&mut app);
            assert_eq!(active(&app, avatar).transition_seconds, seconds);
        }
    }

    #[test]
    fn a_hard_landing_blends_in_from_a_fall_and_from_the_glide_as_in_the_movement_scene() {
        for (fall, seconds) in [
            (Some(Stance::LongFall), 0.0585),
            (Some(Stance::Slide), 0.0585),
            (None, 0.1),
        ] {
            let (mut app, avatar) = falling_app(Some(clips()));
            if fall.is_none() {
                app.world_mut()
                    .get_mut::<AvatarDynamicState>(avatar)
                    .unwrap()
                    .move_kind = MoveKind::Glide;
            }
            app.world_mut().get_mut::<RemoteStance>(avatar).unwrap().0 = fall;
            step(&mut app);
            assert_eq!(fall.is_none(), active(&app, avatar).urn == *URN_GLIDE);
            app.world_mut().get_mut::<RemoteStance>(avatar).unwrap().0 = Some(Stance::Stunned);
            step(&mut app);
            let shown = active(&app, avatar);
            assert_eq!(shown.urn, clips().hard_landing_enter, "{fall:?}");
            assert_eq!(shown.transition_seconds, seconds, "{fall:?}");
        }
    }

    /// Without the movement scene's clips a slide does not show, but it still ends the air jump it
    /// covers: the fall after it does not take off again.
    #[test]
    fn a_fall_after_an_air_jump_joins_at_its_fall_pose() {
        let (mut app, avatar) = falling_app(None);
        for (kind, stance, urn, seek) in [
            (MoveKind::DoubleJump, None, &*URN_DOUBLE_JUMP, None),
            (
                MoveKind::DoubleJump,
                Some(Stance::Slide),
                &*URN_DOUBLE_JUMP,
                None,
            ),
            (MoveKind::Idle, None, &*URN_JUMP, Some(JUMP_CLIP_FALL_SECS)),
        ] {
            let mut dynamics = app
                .world_mut()
                .get_mut::<AvatarDynamicState>(avatar)
                .unwrap();
            dynamics.move_kind = kind;
            app.world_mut().get_mut::<RemoteStance>(avatar).unwrap().0 = stance;
            step(&mut app);
            let shown = active(&app, avatar);
            assert_eq!((&shown.urn, shown.pending_seek), (urn, seek), "{stance:?}");
        }
    }

    /// The jump clip's falling pose lies past its start: a fall that ends in it, or on the ground,
    /// joins it there instead of playing the take-off.
    #[test]
    fn a_long_fall_ends_in_the_jump_clips_fall_or_touchdown() {
        for grounded in [false, true] {
            let (mut app, avatar) = falling_app(Some(clips()));
            show(&mut app, avatar, Some(Stance::LongFall), false);
            app.world_mut().get_mut::<RemoteStance>(avatar).unwrap().0 = None;
            app.world_mut()
                .get_mut::<AvatarDynamicState>(avatar)
                .unwrap()
                .ground_height = if grounded { 0.0 } else { 1.0 };
            step(&mut app);
            let shown = active(&app, avatar);
            assert_eq!(shown.urn, *URN_JUMP, "{grounded}");
            assert_eq!(shown.repeat, !grounded);
            assert_eq!(shown.pending_seek, Some(0.5833), "{grounded}");
            step(&mut app);
            let shown = active(&app, avatar);
            assert_eq!(shown.urn, *URN_JUMP, "{grounded}");
            assert_eq!(shown.pending_seek, None, "{grounded}");
        }
    }

    #[test]
    fn without_a_movement_scene_the_engines_own_clips_stay() {
        let (mut app, avatar) = falling_app(None);
        for stance in [Stance::LongFall, Stance::Slide] {
            show(&mut app, avatar, Some(stance), false);
            assert_eq!(active(&app, avatar).urn, *URN_JUMP, "{stance:?}");
        }
    }

    #[test]
    fn the_clips_go_with_their_scene() {
        let (mut app, avatar) = falling_app(Some(clips()));
        show(&mut app, avatar, Some(Stance::LongFall), false);
        assert_ne!(active(&app, avatar).urn, *URN_JUMP);
        let mut scenes = app
            .world_mut()
            .query_filtered::<Entity, With<MovementSceneClips>>();
        let scene = scenes.single(app.world()).unwrap();
        app.world_mut().despawn(scene);
        step(&mut app);
        assert_eq!(active(&app, avatar).urn, *URN_JUMP);
    }

    #[test]
    fn a_scene_clip_wins_over_every_stance() {
        let scene_clip = urn("theirs");
        for stance in [Stance::LongFall, Stance::Slide, Stance::Stunned] {
            let (mut app, avatar) = falling_app(Some(clips()));
            app.world_mut().entity_mut(avatar).insert(SceneDrivenAnim {
                active: Some(SceneDrivenAnimationRequest {
                    urn: scene_clip.as_str().to_owned(),
                    r#loop: true,
                    speed: 1.0,
                    ..Default::default()
                }),
            });
            show(&mut app, avatar, Some(stance), false);
            let shown = active(&app, avatar);
            assert_eq!(shown.urn, scene_clip, "{stance:?}");
            assert_eq!(shown.source, ActiveEmoteSource::SceneMovementAnim);
            assert_eq!(shown.fallback.as_ref().unwrap().urn, *URN_JUMP);
        }
    }

    #[test]
    fn the_clips_are_named_by_the_scenes_own_files() {
        let hash_of = |missing: &'static str| {
            move |path: &str| {
                let file = path.strip_prefix("assets/animations/")?;
                let file = file.strip_suffix(".glb")?;
                (file != missing).then(|| format!("bafy{}", file.replace('_', "").to_lowercase()))
            }
        };
        assert_eq!(
            MovementSceneClips::resolve("bafymove", hash_of("")),
            Some(MovementSceneClips {
                long_fall: urn("longfallloop"),
                slide: urn("slide"),
                hard_landing_enter: urn("hardlandingenter"),
                hard_landing_loop: urn("hardlandingloop"),
            })
        );
        for missing in [
            "Long_Fall_Loop",
            "Slide",
            "Hard_Landing_Enter",
            "Hard_Landing_Loop",
        ] {
            assert_eq!(
                MovementSceneClips::resolve("bafymove", hash_of(missing)),
                None,
                "{missing}"
            );
        }
    }
}
