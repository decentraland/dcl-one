//! The late reply of the portable experience that moves the player
//! ([`SceneUpdates::movement_scene`]). The scene loop can end before that scene has answered the
//! frame's tick. Received in the next frame's loop, the reply would move the player a frame late,
//! and the scene would miss that frame's tick, as the loop's queue is built before it receives. So
//! the engine looks for the reply once more, right before the movement step. It never waits for it.

use std::collections::VecDeque;

use bevy::{diagnostic::FrameCount, prelude::*};
use dcl_types::{SceneId, SceneResponse, TryRecvError, SCENE_RESPONSE_CAPACITY};

use crate::{renderer_context::RendererSceneContext, SceneLoopSchedule, SceneUpdates};

/// Part of [`SceneUpdates`].
#[derive(Default)]
pub struct MovementScene {
    /// The scene that moves the player, when a late reply of it can be taken.
    pub entity: Option<Entity>,
    /// What [`take_late_reply`] found in the channel. The next loop has the rest of it first.
    held: VecDeque<(SceneId, SceneResponse)>,
    /// Set while the loop's schedule receives from that scene alone and sends nothing.
    pub(crate) taking_late_reply: bool,
}

impl SceneUpdates {
    /// The next reply for `receive_scene_updates` to process.
    pub(crate) fn next_reply(&mut self) -> Option<(SceneId, SceneResponse)> {
        if self.movement_scene.taking_late_reply {
            let index = self.held_reply_of_movement_scene()?;
            return self.movement_scene.held.remove(index);
        }
        let held = self.movement_scene.held.pop_front();
        held.or_else(|| self.receive_reply())
    }

    fn receive_reply(&mut self) -> Option<(SceneId, SceneResponse)> {
        match self.receiver().try_recv() {
            Ok(reply) => Some(reply),
            Err(TryRecvError::Empty) => None,
            Err(TryRecvError::Disconnected) => panic!("render thread receiver exploded"),
        }
    }

    fn held_reply_of_movement_scene(&self) -> Option<usize> {
        let scene = self.movement_scene.entity?;
        let mut held = self.movement_scene.held.iter();
        held.position(|(id, _)| id.0 == scene)
    }
}

/// Receives the movement scene's reply if it came after the scene loop, with one more pass of the
/// loop's schedule. What the other scenes have sent waits for the next loop.
pub fn take_late_reply(world: &mut World) {
    let Some(scene) = world.resource::<SceneUpdates>().movement_scene.entity else {
        return;
    };
    // One reply a frame moves the player. If the loop has received it, what more the scene has sent
    // for the tick would not be picked, so it stays for the next loop.
    let frame = world.resource::<FrameCount>().0;
    let context = world.get::<RendererSceneContext>(scene);
    if context.is_some_and(|context| context.last_update_frame == frame) {
        return;
    }
    let mut updates = world.resource_mut::<SceneUpdates>();
    let room = SCENE_RESPONSE_CAPACITY - updates.movement_scene.held.len();
    let replies = std::iter::from_fn(|| updates.receive_reply());
    let found: Vec<_> = replies.take(room).collect();
    updates.movement_scene.held.extend(found);
    if updates.held_reply_of_movement_scene().is_none() {
        return;
    }
    updates.movement_scene.taking_late_reply = true;
    let mut schedule = std::mem::take(&mut world.resource_mut::<SceneLoopSchedule>().schedule);
    schedule.run(world);
    world.resource_mut::<SceneLoopSchedule>().schedule = schedule;
    let mut updates = world.resource_mut::<SceneUpdates>();
    updates.movement_scene.taking_late_reply = false;
}

#[cfg(test)]
mod tests;
