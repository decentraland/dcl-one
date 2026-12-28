//! The source client's sender: `comms`' own [`PositionSender`], which `broadcast_position` runs
//! every frame, given a scripted source's frames. It decides which frames go out and builds the
//! movement and the scene-driven animation packet; the movement then becomes its Pulse input as
//! the Pulse transport converts it, with the scene files it registers on the way.

use alloy_core::primitives::Address;
use bevy::prelude::*;
use common::{
    movement_clip::{ClipMotion, HARD_LANDING_ENTER_CLIP, LONG_FALL_CLIP, SLIDE_CLIP},
    seeded_draws::SeededDraws,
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
    content_hash,
    source::{SourceFrame, START},
    Clip, RUN,
};

/// The movement scene's name, whose hash ([`content_hash`]) the animation packet carries.
const SCENE: &str = "movement";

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
    /// The draws that pick the file of each step the scene sounds.
    steps: SeededDraws,
}

/// The mix of the steps' stream ([`SeededDraws::mixed`]).
const STEPS_STREAM: u64 = 0xC2B2_AE3D_27D4_EB4F;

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
            steps: SeededDraws::mixed(0, STEPS_STREAM),
        }
    }

    /// This sender, its scene picking the file of each step by the draws of `seed`.
    pub fn stepping(self, seed: u64) -> Self {
        Self {
            steps: SeededDraws::mixed(seed, STEPS_STREAM),
            ..self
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
        let sounds: Vec<String> = frame
            .step
            .map(|gait| content_hash(&gait.step_file(self.steps.draw())))
            .into_iter()
            .collect();
        let scene_anim = frame
            .scene_clip
            .map(|(clip, idle)| SceneDrivenAnimationRequest {
                src: clip_file(frame.motion, clip),
                scene_hash: content_hash(SCENE),
                content_hash: content_hash(if frame.runs { RUN } else { clip.scene_name() }),
                r#loop: true,
                speed: frame.scene_speed,
                idle,
                transition_seconds: frame.transition,
                movement_scene: true,
                sounds,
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

    /// A registration is as long as a live client's, which goes in a datagram of 160 bytes: 124 of
    /// its own and 36 of framing. At a bottleneck the inputs behind it wait that long for it. The
    /// run is a clip of its own beside the jog, so a sprint's first burst has as many as a live one.
    #[test]
    fn the_registrations_are_those_of_a_live_client() {
        use prost::Message;
        let held = crate::replication_sim::spec_run::timeline("s62")
            .unwrap()
            .held;
        let mut sender = Sender::new(SOURCE_WALLET, PulseParcelGrid::default(), true);
        let registered: Vec<_> = Scenario::keys("s62", held)
            .frames
            .iter()
            .filter_map(|frame| sender.frame(frame))
            .flat_map(|sent| sent.registrations)
            .collect();
        for clip in ["Idle", "Walk", "Jog", RUN] {
            let file = content_hash(clip);
            assert!(registered.iter().any(|r| r.content_hash == file), "{clip}");
        }
        let lengths: Vec<usize> = registered.iter().map(Message::encoded_len).collect();
        assert!(lengths.iter().all(|length| *length == 124), "{lengths:?}");
    }

    /// A new connection registers each file its scene plays as it first plays it. Playing `s62`, a
    /// live client's registered 22 to 25 with their retransmissions, two thirds of them in the
    /// first 25 s and none after 37 s: the four locomotion clips, and of the 20 step files of the
    /// jog, the run and the walk those drawn at random.
    #[test]
    fn a_new_connection_registers_the_files_of_the_first_steps() {
        let held = crate::replication_sim::spec_run::timeline("s62")
            .unwrap()
            .held;
        let scenario = Scenario::keys("s62", held);
        for seed in 1..=10 {
            let mut sender = Sender::new(SOURCE_WALLET, PulseParcelGrid::default(), true);
            sender = sender.stepping(seed);
            let mut registered = Vec::new();
            for frame in &scenario.frames {
                if let Some(sent) = sender.frame(frame) {
                    registered.extend(sent.registrations.iter().map(|_| frame.t));
                }
            }
            assert!(
                (16..=24).contains(&registered.len()),
                "seed {seed}: {registered:?}"
            );
            let early = registered.iter().filter(|t| **t < 25.0).count();
            assert!(early >= 12, "seed {seed}: {registered:?}");
            assert!(
                registered.iter().all(|t| *t < 40.0),
                "seed {seed}: {registered:?}"
            );
        }
    }

    /// The scene's steps under a key script's keys: a foot every third of a second of a jog, every
    /// 0.27 s of a run and every half a second of a walk, as the live scene steps, and none while
    /// the player stands.
    #[test]
    fn a_key_scripts_player_steps_at_its_gaits_pace() {
        use crate::replication_sim::source::{Gait, Held, Key};
        for (keys, walk, steps, every) in [
            (vec![Key::Forward], false, Gait::Jog, 1.0 / 3.0),
            (vec![Key::Run, Key::Forward], false, Gait::Run, 4.0 / 15.0),
            (vec![Key::Forward], true, Gait::Walk, 0.5),
        ] {
            let held = |from, to, keys| Held {
                from,
                to,
                keys,
                walk,
            };
            let scenario = Scenario::keys(
                "a move and a stand",
                vec![
                    held(0.0, 1.0, vec![]),
                    held(1.0, 7.0, keys),
                    held(7.0, 9.0, vec![]),
                ],
            );
            let stepped: Vec<(f64, Gait)> = scenario
                .frames
                .iter()
                .filter_map(|frame| Some((frame.t, frame.step?)))
                .collect();
            assert!(stepped.iter().all(|(t, _)| (1.0..7.5).contains(t)));
            let paced: Vec<f64> = stepped
                .iter()
                .filter(|(t, _)| (2.0..7.0).contains(t))
                .map(|(t, step)| {
                    assert_eq!(*step, steps);
                    *t
                })
                .collect();
            for pair in paced.windows(2) {
                let apart = pair[1] - pair[0];
                assert!((apart - every).abs() < 0.02, "{steps:?}: {apart} s");
            }
            assert!(paced.len() as f64 > 4.5 / every, "{steps:?}: {paced:?}");
        }
    }
}
