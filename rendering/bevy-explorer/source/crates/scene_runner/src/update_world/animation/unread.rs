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
    animation::{animate_targets, AnimationTarget},
    app::Animation,
    platform::collections::HashSet,
    prelude::*,
    scene::SceneSpawner,
};
use common::sets::SceneSets;

use super::{update_animations, Animator, Clips, PlaysOnce};
use crate::update_world::{
    gltf_container::{GltfReady, RendererNodeLink},
    mesh_collider::{CtCollider, MeshCollider},
    trigger_area::CtTrigger,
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
struct UnreadBones(Vec<(Entity, AnimationTarget)>);

/// The model animates whole until this time.
#[derive(Component)]
struct SettlesAt(Duration);

fn animate_whole(
    commands: &mut Commands,
    model: Entity,
    unread: &Query<&UnreadBones>,
    now: Duration,
) {
    // the bones of a model replaced since are gone, and skipped
    for (bone, target) in unread.get(model).iter().flat_map(|unread| &unread.0) {
        commands.entity(*bone).try_insert(*target);
    }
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
    models: Query<(), With<Clips>>,
    unread: Query<&UnreadBones>,
) {
    let removed = removed.read().filter(|model| models.contains(*model));
    let mut returned = false;
    for model in changed.iter().chain(removed) {
        returned |= unread.contains(model);
        animate_whole(&mut commands, model, &unread, time.elapsed());
    }
    // the players are still as the last frame left them, so this is the pose their bones missed
    if returned {
        commands.run_system_cached(animate_targets);
    }
}

fn animate_read_models(
    mut commands: Commands,
    time: Res<Time>,
    readers: Query<
        Entity,
        Or<(
            Added<MeshCollider<CtCollider>>,
            Added<MeshCollider<CtTrigger>>,
            Added<RendererNodeLink>,
        )>,
    >,
    parents: Query<&ChildOf>,
    unread: Query<&UnreadBones>,
) {
    let models: HashSet<Entity> = readers
        .iter()
        .filter_map(|reader| {
            parents
                .iter_ancestors(reader)
                .find(|above| unread.contains(*above))
        })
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
