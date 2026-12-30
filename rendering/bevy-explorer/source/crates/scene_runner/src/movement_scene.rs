//! The tick and the late reply of the portable experience that moves the player
//! ([`SceneUpdates::movement_scene`]), so that a key moves the player in its own frame.
//!
//! The scene is sent its tick as soon as the frame's input is settled ([`MovementSceneSets`]), ahead
//! of the scene loop. Everything else it moves by is of the frame before in either place.
//!
//! The loop can still end before the scene has answered. Received in the next frame's loop, the
//! reply would move the player a frame late, and the scene would miss that frame's tick. So the
//! engine looks for the reply once more, right before the movement step ([`take_late_reply`]). It
//! never waits for it.

use std::{collections::VecDeque, time::Duration};

use bevy::{diagnostic::FrameCount, input::InputSystem, math::FloatOrd, prelude::*};
use common::sets::{MovementSceneSets, SceneSets};
use dcl_types::{SceneId, SceneResponse, TryRecvError, SCENE_RESPONSE_CAPACITY};
use input_manager::InputManagerSet;
use ui_core::ui_actions::UiFocusActionSet;
use web_time::Instant;

use crate::{
    can_tick,
    initialize_scene::{SceneLoading, SuperUserScene},
    renderer_context::RendererSceneContext,
    send_scene_updates, SceneLoopSchedule, SceneUpdates,
};

/// Part of [`SceneUpdates`].
#[derive(Default)]
pub struct MovementScene {
    /// The scene that moves the player, unless it keeps to the scene loop.
    pub entity: Option<Entity>,
    /// What [`take_late_reply`] found in the channel. The next loop has the rest of it first.
    held: VecDeque<(SceneId, SceneResponse)>,
    /// Set while the loop's schedule receives from that scene alone and sends nothing.
    pub(crate) taking_late_reply: bool,
    /// How long this frame's tick took to send ahead of the scene loop, which counts it as its own
    /// time.
    pub(crate) early_send: Duration,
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

/// Sends the movement scene its tick, if one is due.
fn send_early_tick(world: &mut World) {
    let start = Instant::now();
    if world.run_system_cached(queue_movement_scene).unwrap() {
        world.run_system_cached(send_scene_updates).unwrap();
        let mut updates = world.resource_mut::<SceneUpdates>();
        updates.movement_scene.early_send = start.elapsed();
    }
}

/// Queues the movement scene alone for `send_scene_updates`, unless it still owes a reply, and
/// returns whether it did. The loop builds its own queue, which leaves out a scene that was sent
/// this frame's tick.
fn queue_movement_scene(
    scenes: Query<(&RendererSceneContext, Has<SuperUserScene>), Without<SceneLoading>>,
    mut updates: ResMut<SceneUpdates>,
    time: Res<Time>,
) -> bool {
    let now = time.elapsed_secs_f64();
    let due = updates.movement_scene.entity.filter(|scene| {
        scenes.get(*scene).is_ok_and(|(context, super_user)| {
            can_tick(context, super_user) && context.last_sent < now
        })
    });
    let queue = due.map(|scene| (scene, FloatOrd(0.0)));
    updates.scene_queue = queue.into_iter().collect();
    updates.eligible_jobs = updates.scene_queue.len();
    due.is_some()
}

pub(crate) struct MovementScenePlugin;

impl Plugin for MovementScenePlugin {
    fn build(&self, app: &mut App) {
        app.configure_sets(
            PreUpdate,
            (MovementSceneSets::Input, MovementSceneSets::Send)
                .chain()
                .after(InputSystem)
                .after(InputManagerSet)
                .after(SceneSets::UiActions)
                .after(UiFocusActionSet),
        );
        app.add_systems(PreUpdate, send_early_tick.in_set(MovementSceneSets::Send));
    }
}

#[cfg(test)]
mod tests;
