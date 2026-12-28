//! Access to the existing animation queue for the rig's single-clock playback model.

use bevy::prelude::{Entity, World};
use comms::global_crdt::ForeignSceneAnim;

use super::{AvatarDynamicState, PendingSceneAnim, RemoteGait, RemotePlayback, RemoteTimeline};

/// Enqueue a clip independently of movement. The rig forwards the actual movement event separately.
pub(crate) fn queue_scene_animation(
    world: &mut World,
    player: Entity,
    stamp: f64,
    animation: &ForeignSceneAnim,
) {
    if let Some(mut pending) = world.get_mut::<PendingSceneAnim>(player) {
        pending.queue(stamp, animation);
        return;
    }

    let mut timeline = RemoteTimeline::new();
    timeline.follow(world.resource::<RemotePlayback>());
    let mut pending = PendingSceneAnim::default();
    pending.queue(stamp, animation);
    world.entity_mut(player).insert((
        timeline,
        AvatarDynamicState::default(),
        RemoteGait::default(),
        pending,
    ));
}
