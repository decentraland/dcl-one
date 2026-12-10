//! The source client's sender, as `comms::broadcast_position` decides it, for a scripted source:
//! which frames go out (the Pulse movement pacer), the movement's wire fields and its Pulse state,
//! and the scene-driven animation packet that rides LiveKit.

use alloy_core::primitives::Address;
use bevy::prelude::*;
use common::{movement_clip::ClipMotion, structs::LocomotionSpeeds};
use comms::{
    pulse::{from_movement, Change, MovementPacer, PulseParcelGrid},
    wire_animation, Announcement, ClipAnnouncer, JumpCount,
};
use dcl_component::{
    proto_components::{kernel::comms::rfc4, pulse},
    transform_and_parent::DclTranslation,
};

use super::source::SourceFrame;

/// The movement scene's hash, as the animation packet names it.
const SCENE_HASH: &str = "movement";
/// How often an active clip is announced again, as the sender does.
const ANIM_KEEPALIVE: f64 = 1.0;

/// What one sent frame puts on each transport.
pub struct Sent {
    /// The Pulse input; `None` off the Pulse grid, where the sender drops it and still sends the
    /// animation packet and counts the frame as sent.
    pub state: Option<pulse::PlayerState>,
    /// The LiveKit animation packet, when there is animation state to send.
    pub anim: Option<rfc4::SceneDrivenAnimation>,
}

pub struct Sender {
    address: Address,
    grid: PulseParcelGrid,
    speeds: LocomotionSpeeds,
    pacer: MovementPacer,
    announcer: ClipAnnouncer,
    jump_count: JumpCount,
    /// Position, yaw and velocity as last sent.
    last: (Vec3, f32, Vec3),
    sequence: u32,
}

impl Sender {
    pub fn new(address: Address, grid: PulseParcelGrid) -> Self {
        Self {
            address,
            grid,
            speeds: LocomotionSpeeds::default(),
            pacer: MovementPacer::default(),
            announcer: ClipAnnouncer::default(),
            jump_count: JumpCount::default(),
            last: (Vec3::ZERO, 0.0, Vec3::ZERO),
            sequence: 0,
        }
    }

    /// What the source client sends on the frame `frame`, if it sends.
    pub fn frame(&mut self, frame: &SourceFrame) -> Option<Sent> {
        // the scene's clip names the motion; with none, the player's move kind does
        let motion = match frame.scene_clip {
            Some(_) => frame.motion,
            None => ClipMotion::of_move_kind(frame.move_kind),
        };
        // the jump count updates every frame, before the pacing
        let jump_count = self
            .jump_count
            .update(frame.grounded, motion, frame.jump_in_flight);
        let hashes = frame
            .scene_clip
            .map(|(clip, _)| (SCENE_HASH.to_owned(), clip.scene_name().to_owned()));
        let anim_changed = self.announcer.changed(hashes.as_ref());
        let (last_pos, last_yaw, last_vel) = self.last;
        let velocity_change = (frame.vel - last_vel).length();
        let moved = (frame.pos - last_pos).length_squared() >= 0.01
            || frame.yaw != last_yaw
            || velocity_change >= 0.1
            || self.announcer.repeat_pending();
        let change = Change::since_last_send(anim_changed, velocity_change, moved);
        if !self.pacer.should_send(frame.t, change) {
            return None;
        }

        let (scene_hash, content_hash) =
            match self
                .announcer
                .announce(frame.t, hashes.as_ref(), ANIM_KEEPALIVE)
            {
                Announcement::Clip((scene, content)) => {
                    (Some(scene.clone()), Some(content.clone()))
                }
                Announcement::Clear => (Some(String::new()), None),
                Announcement::Nothing => (None, None),
            };
        let active = frame.scene_clip;
        let anim = (active.is_some() || scene_hash.is_some()).then(|| {
            self.sequence = self.sequence.wrapping_add(1);
            rfc4::SceneDrivenAnimation {
                scene_hash,
                content_hash,
                speed: active.map(|_| 1.0),
                playback_time: None,
                transition_seconds: active.map(|_| frame.transition),
                r#loop: active.map(|_| true),
                sound_content_hashes: Vec::new(),
                origin_address: Some(format!("{:#x}", self.address)),
                idle: active.map(|(_, idle)| idle),
                tilt_pitch: active.map(|_| 0.0),
                tilt_roll: active.map(|_| 0.0),
                sequence: Some(self.sequence),
            }
        });

        let animation = wire_animation(frame.vel, &self.speeds, frame.grounded, motion, jump_count);
        let position = DclTranslation::from_bevy_translation(frame.pos);
        let movement = rfc4::Movement {
            timestamp: frame.t as f32,
            position_x: position.0[0],
            position_y: position.0[1],
            position_z: position.0[2],
            rotation_y: (-frame.yaw.to_degrees()).rem_euclid(360.0),
            velocity_x: frame.vel.x,
            velocity_y: frame.vel.y,
            velocity_z: -frame.vel.z,
            ..animation
        };
        let state = from_movement(&movement, &self.grid);

        self.last = (frame.pos, frame.yaw, frame.vel);
        self.pacer.record_send(frame.t);
        Some(Sent { state, anim })
    }
}
