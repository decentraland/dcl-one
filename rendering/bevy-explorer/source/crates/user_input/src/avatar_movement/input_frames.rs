use std::collections::VecDeque;

use bevy::{diagnostic::FrameCount, prelude::*};
use common::{inputs::CommonInputAction, structs::PrimaryCamera};
use dcl_component::proto_components::sdk::components::{
    MovementInputFrame, MovementInputTail, PbAvatarMovementInfo,
};
use input_manager::{InputManager, InputPriority};
use scene_runner::renderer_context::RendererSceneContext;

use super::write_movement_info;
use crate::movement_trace::sdk_yaw;

const CAPACITY: usize = 32;

/// A bounded history for one movement authority. The pending report belongs to this engine frame.
#[derive(Resource, Default)]
pub(super) struct MovementInputFeed {
    owner: Option<Entity>,
    pending: Option<PbAvatarMovementInfo>,
    frames: VecDeque<MovementInputFrame>,
    last_frame: Option<u32>,
    last_ack: Option<u32>,
    dropped_through: Option<u32>,
}

fn after(frame: u32, other: u32) -> bool {
    let distance = frame.wrapping_sub(other);
    distance != 0 && distance < (1 << 31)
}

impl MovementInputFeed {
    pub(super) fn prepare(
        &mut self,
        owner: Entity,
        ack: Option<u32>,
        report: PbAvatarMovementInfo,
    ) {
        if self.owner != Some(owner) {
            *self = Self {
                owner: Some(owner),
                ..default()
            };
        }
        if let Some(ack) = ack {
            self.acknowledge(ack);
        }
        self.pending = Some(report);
    }

    pub(super) fn clear(&mut self) {
        if self.owner.is_some() {
            *self = default();
        }
    }

    fn acknowledge(&mut self, ack: u32) {
        if self
            .last_frame
            .is_none_or(|last| last.wrapping_sub(ack) >= (1 << 31))
            || self.last_ack.is_some_and(|last| !after(ack, last))
        {
            return;
        }
        self.last_ack = Some(ack);
        while self
            .frames
            .front()
            .is_some_and(|frame| !after(frame.frame, ack))
        {
            self.frames.pop_front();
        }
        if self.dropped_through.is_some_and(|frame| !after(frame, ack)) {
            self.dropped_through = None;
        }
    }

    fn record(&mut self, frame: u32, dt: f32, buttons: u32, yaw: Option<f32>) {
        if self.last_frame == Some(frame) {
            return;
        }
        if self
            .last_frame
            .is_some_and(|last| frame != last.wrapping_add(1))
        {
            self.frames.clear();
            self.dropped_through = Some(frame.wrapping_sub(1));
        }
        self.last_frame = Some(frame);
        let Some(camera_yaw) = yaw.filter(|yaw| yaw.is_finite() && dt.is_finite() && dt >= 0.0)
        else {
            self.frames.clear();
            self.dropped_through = Some(frame);
            return;
        };
        if self.frames.len() == CAPACITY {
            self.dropped_through = self.frames.pop_front().map(|sample| sample.frame);
        }
        self.frames.push_back(MovementInputFrame {
            frame,
            dt,
            buttons,
            camera_yaw,
        });
    }

    fn tail(&self) -> MovementInputTail {
        MovementInputTail {
            dropped_through_frame: self.dropped_through,
            frames: self.frames.iter().cloned().collect(),
        }
    }
}

/// Capture logical gameplay action bits at the same seam as the legacy movement recorder.
/// The rendered camera transform and the current Bevy delta match the scene update for this frame.
pub(super) fn record_movement_input(
    mut feed: ResMut<MovementInputFeed>,
    mut scenes: Query<&mut RendererSceneContext>,
    camera: Query<&Transform, With<PrimaryCamera>>,
    input: InputManager,
    time: Res<Time>,
    frame: Res<FrameCount>,
    mut buffer: Local<Vec<u8>>,
) {
    let (Some(owner), Some(mut report)) = (feed.owner, feed.pending.take()) else {
        return;
    };
    let Ok(mut scene) = scenes.get_mut(owner) else {
        feed.clear();
        return;
    };
    let actions = [
        CommonInputAction::IaForward,
        CommonInputAction::IaBackward,
        CommonInputAction::IaLeft,
        CommonInputAction::IaRight,
        CommonInputAction::IaWalk,
        CommonInputAction::IaModifier,
    ];
    let buttons = actions
        .into_iter()
        .enumerate()
        .fold(0, |mask, (bit, action)| {
            mask | (u32::from(input.is_down(action, InputPriority::Scene)) << bit)
        });
    let yaw = camera
        .single()
        .ok()
        .map(|camera| sdk_yaw(camera.rotation) as f32);
    feed.record(frame.0, time.delta_secs(), buttons, yaw);
    report.movement_input = Some(feed.tail());
    write_movement_info(&mut scene, &mut buffer, &report);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(feed: &mut MovementInputFeed, frame: u32) {
        feed.record(frame, 0.01, frame & 63, Some(-15.0));
    }

    fn frames(feed: &MovementInputFeed) -> Vec<u32> {
        feed.frames.iter().map(|row| row.frame).collect()
    }

    #[test]
    fn retains_buttons_camera_and_delta_until_acknowledged() {
        let mut feed = MovementInputFeed::default();
        record(&mut feed, 40);
        record(&mut feed, 41);
        feed.acknowledge(42); // the engine never sent this frame
        feed.acknowledge(41_u32.wrapping_add(1 << 31));
        let tail = feed.tail();
        assert_eq!(frames(&feed), [40, 41]);
        assert_eq!(tail.frames[0].buttons, 40);
        assert_eq!(tail.frames[0].dt, 0.01);
        assert_eq!(tail.frames[0].camera_yaw, -15.0);
        feed.acknowledge(40);
        feed.acknowledge(39);
        assert_eq!(frames(&feed), [41]);
    }

    #[test]
    fn caps_a_stalled_consumer_and_stamps_the_gap() {
        let mut feed = MovementInputFeed::default();
        for frame in 0..50 {
            record(&mut feed, frame);
        }
        assert_eq!(feed.tail().dropped_through_frame, Some(17));
        assert_eq!(frames(&feed), (18..50).collect::<Vec<_>>());
        feed.acknowledge(19);
        assert_eq!(feed.tail().dropped_through_frame, None);
        assert_eq!(frames(&feed), (20..50).collect::<Vec<_>>());
    }

    #[test]
    fn resets_on_authority_change_or_an_invalid_camera_sample() {
        let mut feed = MovementInputFeed::default();
        let mut world = World::new();
        let first = world.spawn_empty().id();
        let second = world.spawn_empty().id();
        feed.prepare(first, None, default());
        record(&mut feed, 10);
        feed.record(11, 0.01, 1, None);
        record(&mut feed, 12);
        assert_eq!(feed.tail().dropped_through_frame, Some(11));
        assert_eq!(frames(&feed), [12]);
        feed.prepare(second, None, default());
        assert_eq!(feed.tail(), MovementInputTail::default());
        feed.clear();
        assert_eq!(feed.owner, None);
    }

    #[test]
    fn handles_frame_id_wrap_and_duplicate_polls() {
        let mut feed = MovementInputFeed::default();
        for frame in [u32::MAX - 1, u32::MAX, 0, 0, 1] {
            record(&mut feed, frame);
        }
        feed.acknowledge(0);
        assert_eq!(frames(&feed), [1]);
        feed.acknowledge(u32::MAX); // stale after wrap
        assert_eq!(frames(&feed), [1]);
    }
}
