//! A server animates only the bones something reads.
//!
//! With nothing drawn, a bone's pose reaches the scene only through a collider, a trigger or a
//! `GltfNode` link on it or below it. The other bones leave the animation evaluation: their
//! `AnimationTarget` is taken off and kept on the model in [`UnreadBones`] until one of those
//! appears.
//!
//! The player keeps running, so the scene is still told when a clip ends, and a bone that is read
//! again takes the current pose. A clip that stops leaves its bones as they are, so they must have
//! its last pose: they take it before the scene's change to the Animator is applied, and a model
//! animates whole while it plays a clip once.

use std::time::Duration;

use bevy::{
    animation::AnimationTarget,
    app::Animation,
    platform::collections::HashSet,
    prelude::*,
    scene::{InstanceId, SceneSpawner},
};
use common::sets::SceneSets;

use super::{update_animations, Animator, Clips, ModelPoser, PlaysOnce};
use crate::{
    update_world::{
        gltf_container::{GltfReady, RendererNodeLink},
        mesh_collider::{CtCollider, MeshCollider},
        trigger_area::CtTrigger,
    },
    ContainerEntity,
};

/// How long a model animates whole after its Animator changes. Longer than a frame, so that a
/// scene that writes the Animator all the time does not take the bones out and back each time.
const SETTLE: Duration = Duration::from_secs(1);

pub(super) struct UnreadBonesPlugin;

impl Plugin for UnreadBonesPlugin {
    fn build(&self, app: &mut App) {
        app.add_systems(
            Update,
            animate_changed_models
                .in_set(SceneSets::PostLoop)
                .before(update_animations),
        );
        // after the links and colliders this frame made, so their bones are posed in it
        app.add_systems(
            PostUpdate,
            (animate_read_models, pause_unread_bones)
                .chain()
                .before(Animation),
        );
    }
}

/// The bones of a model taken out of the animation evaluation, with the target each one had.
#[derive(Component)]
pub(in crate::update_world) struct UnreadBones(Vec<(Entity, AnimationTarget)>);

/// The model animates whole until this time.
#[derive(Component)]
pub(in crate::update_world) struct SettlesAt(Duration);

fn animate_whole(
    commands: &mut Commands,
    model: Entity,
    unread: &Query<&UnreadBones>,
    now: Duration,
) {
    for (bone, target) in unread.get(model).iter().flat_map(|unread| &unread.0) {
        commands.entity(*bone).try_insert(*target);
    }
    settle(commands, model, now);
}

/// Every bone of the model is in the evaluation: look for the unread ones later.
fn settle(commands: &mut Commands, model: Entity, now: Duration) {
    commands
        .entity(model)
        .try_insert(SettlesAt(now + SETTLE))
        .try_remove::<UnreadBones>();
}

fn animate_changed_models(
    mut commands: Commands,
    time: Res<Time>,
    changed: Query<Entity, (With<Clips>, Or<(Changed<Animator>, Changed<GltfReady>)>)>,
    mut removed: RemovedComponents<Animator>,
    models: Query<Ref<GltfReady>, With<Clips>>,
    unread: Query<&UnreadBones>,
) {
    for model in changed.iter().chain(removed.read()) {
        let Ok(ready) = models.get(model) else {
            continue;
        };
        // the new model of a container has bones of its own, all of them animated
        if ready.is_changed() {
            settle(&mut commands, model, time.elapsed());
            continue;
        }
        animate_whole(&mut commands, model, &unread, time.elapsed());
        if unread.contains(model) {
            commands.run_system_cached_with(take_missed_pose, (model, ready.0));
        }
    }
}

/// The player is still as the last frame left it, so its pose is the one the bones missed.
fn take_missed_pose(
    In((model, instance)): In<(Entity, InstanceId)>,
    players: Query<(&AnimationPlayer, &AnimationGraphHandle)>,
    mut poser: ModelPoser,
) {
    let Ok((player, graph)) = players.get(model) else {
        return;
    };
    let playing = player
        .playing_animations()
        .map(|(node, clip)| (*node, clip.seek_time(), clip.weight()));
    poser.pose(model, instance, &graph.0, playing);
}

fn animate_read_models(
    mut commands: Commands,
    time: Res<Time>,
    readers: Query<
        (Entity, &ContainerEntity),
        Or<(
            Added<MeshCollider<CtCollider>>,
            Added<MeshCollider<CtTrigger>>,
            Added<RendererNodeLink>,
        )>,
    >,
    unread: Query<&UnreadBones>,
) {
    // a node of a model has the model as its container, and a scene's entity has itself
    let models: HashSet<Entity> = readers
        .iter()
        .map(|(reader, node)| (reader, node.container))
        .filter(|(reader, model)| reader != model && unread.contains(*model))
        .map(|(_, model)| model)
        .collect();
    for model in models {
        animate_whole(&mut commands, model, &unread, time.elapsed());
    }
}

fn pause_unread_bones(
    mut commands: Commands,
    time: Res<Time>,
    models: Query<(Entity, &GltfReady, &SettlesAt), (With<Clips>, Without<PlaysOnce>)>,
    scenes: Res<SceneSpawner>,
    readers: Query<
        (),
        Or<(
            With<MeshCollider<CtCollider>>,
            With<MeshCollider<CtTrigger>>,
            With<RendererNodeLink>,
        )>,
    >,
    parents: Query<&ChildOf>,
    targets: Query<&AnimationTarget>,
) {
    for (model, ready, settles) in &models {
        if time.elapsed() < settles.0 {
            continue;
        }
        let read: HashSet<Entity> = scenes
            .iter_instance_entities(ready.0)
            .filter(|node| readers.contains(*node))
            .flat_map(|node| std::iter::once(node).chain(parents.iter_ancestors(node)))
            .collect();
        let unread: Vec<_> = scenes
            .iter_instance_entities(ready.0)
            .filter(|node| !read.contains(node))
            .filter_map(|node| Some((node, *targets.get(node).ok()?)))
            .filter(|(_, target)| target.player == model)
            .collect();
        for (bone, _) in &unread {
            commands.entity(*bone).try_remove::<AnimationTarget>();
        }
        commands
            .entity(model)
            .try_insert(UnreadBones(unread))
            .try_remove::<SettlesAt>();
    }
}
