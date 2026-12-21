//! Animations off (`/self_replica animations off`): the player's avatar and the ghost stand in the
//! first frame of their idle while they move, so their paths, stops and turns are judged without
//! the clips over them.
//!
//! An avatar marked [`HeldPose`] keeps its animation player, its transitions and the emote logic
//! running, so what it plays, sends and records stays as it was; only its bones leave that player.
//! Each bone's `AnimationTarget` names a holder of the avatar's own instead, a player holding the
//! avatar's idle at time 0, until the mark goes and the holder hands the bones back. The holder is
//! [`DespawnWith`] its avatar, so an avatar that goes takes it along with its bones. Nothing moves
//! the avatar's root: its transform moves as before.
//!
//! The idle stands upright facing forward with the arms down, so the root and the facing read at
//! a glance; the bind pose's spread arms would hide both. The IK passes adjust the held pose as
//! they adjust an animated one, since none of them is a clip: the feet meet the ground, the head
//! turns to the gaze, an arm points. A [`FrozenPose`](crate::animate::FrozenPose) avatar files
//! its standing clip under the idle's key, so it would be held on that clip.
//!
//! Hiding an avatar (the Max Avatars cap, a modifier area) pauses only the bones its own player
//! animates, so a held avatar that is hidden keeps its bones on the holder and is not paused, and
//! once let go it stays unpaused until its visibility next changes. Only the debug avatars are
//! held, and the cost is their animation while hidden.

use bevy::{animation::AnimationTarget, prelude::*};
use common::{structs::Clips, util::DespawnWith};

use crate::animate::{BUILT_IDLE, URN_IDLE};

/// On an avatar held in its idle's first frame: the holder its bones are animated by, once its
/// idle is known.
#[derive(Component, Default)]
pub(super) struct HeldPose {
    holder: Option<Entity>,
}

/// A player holding `avatar`'s idle at time 0, which `avatar`'s bones are animated by while it is
/// held.
#[derive(Component)]
pub(super) struct PoseHolder {
    avatar: Entity,
}

/// Whether an avatar is held, or a holder is left to hand its bones back: otherwise nothing is
/// done.
pub(super) fn holding(
    held: Query<(), With<HeldPose>>,
    holders: Query<(), With<PoseHolder>>,
) -> bool {
    !held.is_empty() || !holders.is_empty()
}

/// Give each held avatar a holder once its idle is known, and its bones to it, a new build's
/// included; hand the bones of an avatar no longer held back to it and despawn its holder. The
/// holder of an avatar that went goes with it ([`DespawnWith`]).
pub(super) fn hold_poses(
    mut commands: Commands,
    mut held: Query<(
        Entity,
        &mut HeldPose,
        Option<&Clips>,
        Option<&AnimationGraphHandle>,
    )>,
    holders: Query<(Entity, &PoseHolder)>,
    avatars: Query<()>,
    children: Query<&Children>,
    mut targets: Query<&mut AnimationTarget>,
    mut graphs: ResMut<Assets<AnimationGraph>>,
) {
    for (holder, &PoseHolder { avatar }) in &holders {
        if held
            .get(avatar)
            .is_ok_and(|(_, pose, ..)| pose.holder == Some(holder))
            || !avatars.contains(avatar)
        {
            continue;
        }
        for mut target in &mut targets {
            if target.player == holder {
                target.player = avatar;
            }
        }
        commands.entity(holder).despawn();
    }

    for (avatar, mut pose, clips, graph) in &mut held {
        if pose.holder.is_some() {
            continue;
        }
        let Some(idle) = idle_clip(clips, graph, &graphs) else {
            // not built yet
            continue;
        };
        let (graph, node) = AnimationGraph::from_clip(idle);
        let mut player = AnimationPlayer::default();
        player.play(node).repeat().set_speed(0.0).seek_to(0.0);
        // the bones move over from the next frame, once the holder is there
        pose.holder = Some(
            commands
                .spawn((
                    Name::new("held pose"),
                    PoseHolder { avatar },
                    DespawnWith(avatar),
                    player,
                    AnimationGraphHandle(graphs.add(graph)),
                ))
                .id(),
        );
    }

    for (avatar, pose, ..) in &held {
        let Some(holder) = pose.holder.filter(|holder| holders.contains(*holder)) else {
            continue;
        };
        let mut bones = targets.iter_many_mut(children.iter_descendants(avatar));
        while let Some(mut target) = bones.fetch_next() {
            if target.player == avatar {
                target.player = holder;
            }
        }
    }
}

/// The idle the avatar's player was built with, or the one its emote play added.
fn idle_clip(
    clips: Option<&Clips>,
    graph: Option<&AnimationGraphHandle>,
    graphs: &Assets<AnimationGraph>,
) -> Option<Handle<AnimationClip>> {
    let (clips, graph) = (clips?, graphs.get(graph?)?);
    [BUILT_IDLE, URN_IDLE.as_str()].into_iter().find_map(|key| {
        let (node, _) = clips.named.get(key)?;
        match &graph.get(*node)?.node_type {
            AnimationNodeType::Clip(clip) => Some(clip.clone()),
            _ => None,
        }
    })
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use bevy::{
        animation::{animated_field, AnimationPlugin, AnimationTargetId},
        time::TimeUpdateStrategy,
    };
    use common::util::UtilsPlugin;

    use super::*;

    /// Where the idle puts the bone at its first frame; it rises from there.
    const IDLE_FIRST: Vec3 = Vec3::new(0.0, 2.0, 0.0);

    struct Avatar {
        root: Entity,
        bone: Entity,
    }

    /// An avatar's player playing its walk, with its idle filed as `process_avatar` files it, and
    /// one bone, which the idle lifts from `IDLE_FIRST` and the walk takes east, each over ten
    /// seconds.
    fn app_with_walking_avatar() -> (App, Avatar) {
        let mut app = App::new();
        app.add_plugins((
            MinimalPlugins,
            AssetPlugin::default(),
            AnimationPlugin,
            UtilsPlugin,
        ))
        .insert_resource(TimeUpdateStrategy::ManualDuration(Duration::from_millis(
            100,
        )))
        .add_systems(
            PostUpdate,
            hold_poses.before(bevy::app::Animation).run_if(holding),
        );
        let id = AnimationTargetId::from_name(&Name::new("Avatar_Hips"));
        let clip = |from: Vec3, to: Vec3| {
            let mut clip = AnimationClip::default();
            clip.add_curve_to_target(
                id,
                AnimatableCurve::new(
                    animated_field!(Transform::translation),
                    UnevenSampleAutoCurve::new([(0.0, from), (10.0, to)]).unwrap(),
                ),
            );
            clip
        };
        let world = app.world_mut();
        let mut clips = world.resource_mut::<Assets<AnimationClip>>();
        let idle = clips.add(clip(IDLE_FIRST, IDLE_FIRST + Vec3::Y));
        let walk = clips.add(clip(Vec3::X, Vec3::X * 3.0));
        let mut graph = AnimationGraph::new();
        let idle = graph.add_clip(idle, 1.0, graph.root);
        let walk = graph.add_clip(walk, 1.0, graph.root);
        let graph = world.resource_mut::<Assets<AnimationGraph>>().add(graph);
        let mut player = AnimationPlayer::default();
        player.play(walk).repeat();
        let root = world
            .spawn((
                Transform::default(),
                player,
                AnimationGraphHandle(graph),
                Clips {
                    default: None,
                    named: [(BUILT_IDLE.to_owned(), (idle, 0.0))].into_iter().collect(),
                },
            ))
            .id();
        let bone = world
            .spawn((
                ChildOf(root),
                Transform::default(),
                AnimationTarget { id, player: root },
            ))
            .id();
        app.update();
        (app, Avatar { root, bone })
    }

    /// A frame, the avatar's root moved a metre north first.
    fn step(app: &mut App, avatar: &Avatar) -> Vec3 {
        app.world_mut()
            .get_mut::<Transform>(avatar.root)
            .unwrap()
            .translation
            .z -= 1.0;
        app.update();
        app.world()
            .get::<Transform>(avatar.bone)
            .unwrap()
            .translation
    }

    /// with no mark, the walk moves the bone every frame
    #[test]
    fn an_avatar_not_held_plays_its_clips() {
        let (mut app, avatar) = app_with_walking_avatar();
        let poses: Vec<Vec3> = (0..4).map(|_| step(&mut app, &avatar)).collect();
        assert!(poses.windows(2).all(|w| w[1].x > w[0].x), "{poses:?}");
        assert!(app
            .world_mut()
            .query::<&PoseHolder>()
            .iter(app.world())
            .next()
            .is_none());
    }

    /// held, the bone stands in the idle's first frame while the walk plays on and the root moves;
    /// let go, the walk moves it again and the holder goes
    #[test]
    fn a_held_avatar_stands_in_its_idles_first_frame_while_its_root_moves() {
        let (mut app, avatar) = app_with_walking_avatar();
        app.world_mut()
            .entity_mut(avatar.root)
            .insert(HeldPose::default());
        // the holder comes, then the bones go over to it
        step(&mut app, &avatar);
        step(&mut app, &avatar);
        let held: Vec<Vec3> = (0..5).map(|_| step(&mut app, &avatar)).collect();
        assert!(
            held.iter().all(|pose| pose.abs_diff_eq(IDLE_FIRST, 1e-5)),
            "{held:?}"
        );
        let world = app.world();
        assert_eq!(
            world.get::<Transform>(avatar.root).unwrap().translation.z,
            -7.0
        );
        // the avatar's own player plays on
        let player = world.get::<AnimationPlayer>(avatar.root).unwrap();
        assert!(player
            .playing_animations()
            .any(|(_, a)| a.seek_time() > 0.0));

        app.world_mut().entity_mut(avatar.root).remove::<HeldPose>();
        let free: Vec<Vec3> = (0..3).map(|_| step(&mut app, &avatar)).collect();
        assert!(free.iter().all(|pose| pose.x >= 1.0), "{free:?}");
        assert!(free.windows(2).all(|w| w[1].x > w[0].x), "{free:?}");
        assert_eq!(
            app.world()
                .get::<AnimationTarget>(avatar.bone)
                .unwrap()
                .player,
            avatar.root
        );
        assert!(app
            .world_mut()
            .query::<&PoseHolder>()
            .iter(app.world())
            .next()
            .is_none());
    }

    /// a held avatar that goes, the ghost at a stop among them, takes its holder with it
    #[test]
    fn a_held_avatar_that_goes_takes_its_holder() {
        let (mut app, avatar) = app_with_walking_avatar();
        app.world_mut()
            .entity_mut(avatar.root)
            .insert(HeldPose::default());
        step(&mut app, &avatar);
        let holders = |app: &mut App| {
            app.world_mut()
                .query::<&PoseHolder>()
                .iter(app.world())
                .count()
        };
        assert_eq!(holders(&mut app), 1);
        app.world_mut().entity_mut(avatar.root).despawn();
        app.update();
        assert_eq!(holders(&mut app), 0);
    }

    /// a bone of a new build, which names the avatar's player, goes over to the holder too
    #[test]
    fn a_new_builds_bones_are_held_too() {
        let (mut app, avatar) = app_with_walking_avatar();
        app.world_mut()
            .entity_mut(avatar.root)
            .insert(HeldPose::default());
        step(&mut app, &avatar);
        step(&mut app, &avatar);
        let id = AnimationTargetId::from_name(&Name::new("Avatar_Hips"));
        let rebuilt = app
            .world_mut()
            .spawn((
                ChildOf(avatar.root),
                Transform::from_translation(Vec3::splat(5.0)),
                AnimationTarget {
                    id,
                    player: avatar.root,
                },
            ))
            .id();
        step(&mut app, &avatar);
        step(&mut app, &avatar);
        let pose = app.world().get::<Transform>(rebuilt).unwrap().translation;
        assert!(pose.abs_diff_eq(IDLE_FIRST, 1e-5), "{pose:?}");
    }
}
