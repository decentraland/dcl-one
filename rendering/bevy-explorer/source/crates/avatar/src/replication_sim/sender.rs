//! The source client's sender: `comms`' own [`PositionSender`], which `broadcast_position` runs
//! every frame, given a scripted source's frames. It decides which frames go out and builds the
//! movement and the scene-driven animation packet; the movement then becomes its Pulse input as
//! the Pulse transport converts it, with the scene files it registers on the way.

use alloy_core::primitives::Address;
use bevy::prelude::*;
use common::{
    movement_clip::{ClipMotion, HARD_LANDING_ENTER_CLIP, LONG_FALL_CLIP, SLIDE_CLIP},
    structs::{
        AvatarDynamicState, HeadSync, LocomotionSpeeds, PointAtSync, SceneDrivenAnimationRequest,
    },
};
use comms::{
    broadcast_position::{Outgoing, PlayerFrame, PositionSender},
    pulse::{input_state, PulseParcelGrid, SceneContentIndices},
};
use dcl_component::proto_components::{kernel::comms::rfc4, pulse};

use super::{
    source::{SourceFrame, START},
    Clip,
};

/// The movement scene's hash, as the animation packet names it.
const SCENE_HASH: &str = "movement";

/// How far off the angle it turned to a live client's facing comes out of its quaternion,
/// radians. A player facing due north so sends a hair under the full turn, not the zero the
/// encoding leaves out, and every input of a live client carries its `rotation_y`.
const FACING_ERROR: f32 = 1e-5;

/// What one sent frame puts on each transport.
pub struct Sent {
    /// The scene files the Pulse input names that its connection had not registered: they go
    /// reliably, ahead of it.
    pub registrations: Vec<pulse::SceneContentRegistration>,
    /// The Pulse input; `None` off the Pulse grid, where the sender drops it and still sends the
    /// animation packet and counts the frame as sent.
    pub state: Option<pulse::PlayerState>,
    /// The LiveKit animation packet, when there is animation state to send and the Pulse server
    /// does not carry it.
    pub anim: Option<rfc4::SceneDrivenAnimation>,
}

pub struct Sender {
    address: Address,
    grid: PulseParcelGrid,
    sender: PositionSender,
    /// Whether the Pulse server carries the scene-driven animation.
    over_pulse: bool,
    /// What the Pulse transport keeps of its connection: the scene files registered and the last
    /// input built.
    scene_content: SceneContentIndices,
    last_state: Option<pulse::PlayerState>,
}

/// The file of a movement scene clip that says `motion` of the avatar (`ClipMotion::of_clip`), or,
/// for no motion, one named after `clip`.
fn clip_file(motion: ClipMotion, clip: Clip) -> String {
    let stem = match motion {
        ClipMotion::Jump => "Jump_Start",
        ClipMotion::DoubleJump => "DoubleJump_Base",
        ClipMotion::GlideOpening => "Gliding_AvatarStartRig",
        ClipMotion::Gliding => "Gliding_AvatarForwardRig",
        ClipMotion::GlideClosing => "Gliding_AvatarEndRig",
        ClipMotion::LongFall => LONG_FALL_CLIP,
        ClipMotion::Slide => SLIDE_CLIP,
        ClipMotion::Stunned => HARD_LANDING_ENTER_CLIP,
        ClipMotion::None => clip.scene_name(),
    };
    format!("assets/animations/{stem}.glb")
}

impl Sender {
    /// The sender of the client of `address`. `over_pulse`: its Pulse server carries the
    /// scene-driven animation, so its clips go in its Pulse inputs; else in the animation packet.
    pub fn new(address: Address, grid: PulseParcelGrid, over_pulse: bool) -> Self {
        Self {
            address,
            grid,
            sender: PositionSender::default(),
            over_pulse,
            scene_content: SceneContentIndices::default(),
            last_state: None,
        }
    }

    /// What the source client sends on the frame `frame`, if it sends.
    pub fn frame(&mut self, frame: &SourceFrame) -> Option<Sent> {
        let dynamics = AvatarDynamicState {
            velocity: frame.vel,
            ground_height: frame.pos.y - START.y - frame.terrain,
            // the take-off time while a jump is in flight; the sender reads only that it is set
            jump_time: if frame.jump_in_flight { frame.t } else { -1.0 },
            move_kind: frame.move_kind,
            ..Default::default()
        };
        let scene_anim = frame
            .scene_clip
            .map(|(clip, idle)| SceneDrivenAnimationRequest {
                src: clip_file(frame.motion, clip),
                scene_hash: SCENE_HASH.to_owned(),
                content_hash: clip.scene_name().to_owned(),
                r#loop: true,
                speed: frame.scene_speed,
                idle,
                transition_seconds: frame.transition,
                movement_scene: true,
                ..Default::default()
            });
        let player = PlayerFrame {
            time: frame.t,
            translation: frame.pos,
            rotation: Quat::from_rotation_y(frame.yaw + FACING_ERROR),
            dynamics: &dynamics,
            scene_anim: scene_anim.as_ref(),
            local_clip: None,
            head_sync: HeadSync::default(),
            point_at: PointAtSync::default(),
            speeds: LocomotionSpeeds::default(),
            ground_carry: frame.carry,
            over_pulse: self.over_pulse,
        };
        let address = self.address;
        let Outgoing {
            movement,
            scene_driven_animation,
            ..
        } = self.sender.frame(player, || Some(address))?;
        let state = input_state(
            &movement,
            &self.grid,
            &mut self.scene_content,
            &mut self.last_state,
            frame.t,
        );
        Some(Sent {
            registrations: self.scene_content.take_unsent(),
            state,
            anim: scene_driven_animation,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::replication_sim::{rig::SOURCE_WALLET, source::Scenario};

    /// a player standing on a moving platform sends the platform's velocity as its own
    #[test]
    fn a_rider_sends_the_velocity_its_ground_carries_it_at() {
        let mut sender = Sender::new(SOURCE_WALLET, PulseParcelGrid::default(), false);
        let mut carried = Vec::new();
        for frame in Scenario::platform_ride(false).frames {
            let Some(sent) = sender.frame(&frame) else {
                continue;
            };
            let state = sent.state.expect("on the grid");
            let velocity = Vec3::new(
                state.velocity_x_dequantized(),
                state.velocity_y_dequantized(),
                state.velocity_z_dequantized(),
            );
            if (1.2..2.8).contains(&frame.t) {
                carried.push(velocity);
            }
        }
        assert!(carried.len() >= 10, "{carried:?}");
        for velocity in carried {
            assert!((velocity - Vec3::X * 2.0).length() < 0.1, "{velocity}");
        }
    }

    /// a player facing due north sends its facing, as a live client's inputs all do
    #[test]
    fn a_player_facing_north_sends_its_facing() {
        let mut sender = Sender::new(SOURCE_WALLET, PulseParcelGrid::default(), false);
        let scenario = Scenario::walk();
        assert!(scenario.frames.iter().all(|frame| frame.yaw == 0.0));
        let states: Vec<_> = scenario
            .frames
            .iter()
            .filter_map(|frame| sender.frame(frame)?.state)
            .collect();
        assert!(states.len() > 10);
        for state in states {
            assert_ne!(state.rotation_y, 0, "{state:?}");
            let facing = state.rotation_y_dequantized();
            assert!((facing - 360.0).abs() < 0.1, "{facing}");
        }
    }

    /// the sender reads the motion from the clip's file, so each file names the motion it stands
    /// for
    #[test]
    fn each_clip_file_names_its_motion() {
        for motion in [
            ClipMotion::None,
            ClipMotion::Jump,
            ClipMotion::DoubleJump,
            ClipMotion::GlideOpening,
            ClipMotion::Gliding,
            ClipMotion::GlideClosing,
            ClipMotion::LongFall,
            ClipMotion::Slide,
            ClipMotion::Stunned,
        ] {
            for clip in Clip::ALL {
                assert_eq!(ClipMotion::of_clip(&clip_file(motion, clip)), motion);
            }
        }
    }
}
