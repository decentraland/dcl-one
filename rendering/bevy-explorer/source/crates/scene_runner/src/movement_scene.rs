//! The tick and the replies of the portable experience that moves the player
//! ([`SceneUpdates::movement_scene`]), so that a key moves the player in its own frame.
//!
//! It is sent its tick as soon as the frame's input is settled, ahead of the scene loop
//! ([`MovementSceneSets`]). What it moves by, other than the input, is of the frame before in
//! either place.
//!
//! The loop can still end before the reply is there. Received in the next frame's loop, it would
//! move the player a frame late and cost the scene that frame's tick. So the engine looks for it
//! again right before the movement step ([`take_late_reply`]) and as the next frame starts
//! ([`take_missed_reply`]). It never waits, and leaves the other scenes' replies to the next loop.
//!
//! A parcel scene that moves the player keeps to the loop: it reads its trigger areas and pointer
//! in the frame they change, and its platforms, whose colliders are placed before the movement
//! step, move with its reply.

use std::collections::VecDeque;

use bevy::{diagnostic::FrameCount, input::InputSystem, math::FloatOrd, prelude::*};
use common::sets::{MovementSceneSets, PostUpdateSets, SceneSets};
use dcl_types::{SceneId, SceneResponse, TryRecvError};
use input_manager::InputManagerSet;
use ui_core::ui_actions::UiFocusActionSet;

use crate::{
    can_tick,
    initialize_scene::{SceneLoading, SuperUserScene},
    renderer_context::RendererSceneContext,
    send_scene_updates,
    update_scene::raycast_result::place_moved_raycasts,
    SceneLoopSchedule, SceneUpdates,
};

pub mod measure;

/// Part of [`SceneUpdates`].
#[derive(Default)]
pub struct MovementScene {
    /// The portable experience that moves the player, when one does.
    pub entity: Option<Entity>,
    /// Taken from the channel while looking for that scene's reply; the next loop has them first.
    held: VecDeque<(SceneId, SceneResponse)>,
    /// Set while a pass of the loop's schedule receives from that scene alone and sends nothing:
    /// the frame its reply counts to (`RendererSceneContext::last_update_frame`).
    pub(crate) reply_frame: Option<u32>,
    pub measure: measure::Measure,
}

impl SceneUpdates {
    /// The next reply for a pass of the scene loop's schedule to process.
    pub(crate) fn next_reply(&mut self) -> Option<(SceneId, SceneResponse)> {
        if self.movement_scene.reply_frame.is_some() {
            let scene = self.movement_scene.entity?;
            let held = &mut self.movement_scene.held;
            let index = held.iter().position(|(id, _)| id.0 == scene)?;
            return held.remove(index);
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

    /// Whether `scene` has ended its tick.
    fn has_answered(&mut self, scene: Entity) -> bool {
        while let Some(reply) = self.receive_reply() {
            self.movement_scene.held.push_back(reply);
        }
        self.movement_scene.held.iter().any(|(id, response)| {
            id.0 == scene && matches!(response, SceneResponse::Ok(..) | SceneResponse::Error(_))
        })
    }
}

/// Receives the movement scene's reply, if it has arrived, as one to `frame`.
fn take_reply(world: &mut World, frame: u32) {
    let mut updates = world.resource_mut::<SceneUpdates>();
    let Some(scene) = updates.movement_scene.entity else {
        return;
    };
    if !updates.jobs_in_flight.contains(&scene) || !updates.has_answered(scene) {
        return;
    }
    updates.movement_scene.reply_frame = Some(frame);
    let mut schedule = std::mem::take(&mut world.resource_mut::<SceneLoopSchedule>().schedule);
    schedule.run(world);
    world.resource_mut::<SceneLoopSchedule>().schedule = schedule;
    world
        .resource_mut::<SceneUpdates>()
        .movement_scene
        .reply_frame = None;
}

/// Receives a reply that came after the scene loop.
pub fn take_late_reply(world: &mut World) {
    let frame = world.resource::<FrameCount>().0;
    take_reply(world, frame);
}

/// Receives a reply that came after the last frame's movement step. It counts to that frame, which
/// tells it from the reply to this frame's tick.
pub fn take_missed_reply(world: &mut World) {
    let frame = world.resource::<FrameCount>().0;
    take_reply(world, frame.wrapping_sub(1));
}

/// Queues the movement scene alone for `send_scene_updates`, unless it still owes a reply. The loop
/// builds its own queue, which leaves out a scene sent this frame's tick.
fn queue_movement_scene(
    scenes: Query<(&RendererSceneContext, Has<SuperUserScene>), Without<SceneLoading>>,
    mut updates: ResMut<SceneUpdates>,
    time: Res<Time>,
) {
    let now = time.elapsed_secs_f64();
    let due = updates.movement_scene.entity.filter(|scene| {
        scenes.get(*scene).is_ok_and(|(context, super_user)| {
            can_tick(context, super_user) && context.last_sent < now
        })
    });
    updates.scene_queue = due
        .map(|scene| (scene, FloatOrd(0.0)))
        .into_iter()
        .collect();
    updates.eligible_jobs = updates.scene_queue.len();
}

pub(crate) struct MovementScenePlugin;

impl Plugin for MovementScenePlugin {
    fn build(&self, app: &mut App) {
        app.add_plugins(measure::MeasurePlugin);
        app.configure_sets(
            PreUpdate,
            (
                MovementSceneSets::TakeReply,
                MovementSceneSets::Input,
                MovementSceneSets::Send,
            )
                .chain()
                .after(InputSystem)
                .after(InputManagerSet)
                .after(SceneSets::UiActions)
                .after(UiFocusActionSet),
        );
        app.add_systems(
            PreUpdate,
            (
                (take_missed_reply, place_moved_raycasts)
                    .chain()
                    .in_set(MovementSceneSets::TakeReply),
                (queue_movement_scene, send_scene_updates)
                    .chain()
                    .in_set(MovementSceneSets::Send),
            ),
        );
        app.add_systems(
            PostUpdate,
            take_late_reply
                .run_if(measure::takes_replies)
                .after(PostUpdateSets::ColliderUpdate)
                .before(PostUpdateSets::PlayerUpdate),
        );
    }
}

#[cfg(test)]
mod tests;
