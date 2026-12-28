//! The animation fields of the rfc4 `Movement` that this client sends. Jumps and the glider come
//! from the file name of the clip that the movement scene plays. Under any other scene, `double` or
//! `glide` in its clip's path marks the air jump or the glide. Under every scene, a jump the engine
//! has in flight from the player's take-off counts too. The slide and the stun come from the
//! movement scene's clips alone. [`MovementAnimation`] works them out from frame to frame.

use bevy::prelude::*;
use common::{
    dynamics::landed,
    movement_clip::ClipMotion,
    structs::{AvatarDynamicState, LocomotionSpeeds},
};
use dcl_component::proto_components::kernel::comms::rfc4::{self, movement::GlideState};

use crate::gait;

/// m/s, up positive. An avatar off the ground that falls faster is in a long fall.
const LONG_FALLING_SPEED: f32 = -8.0;
/// m/s, up positive. A jump that rises faster is a long jump.
const LONG_JUMP_SPEED: f32 = 9.0;
/// How long the landing at the end of a held fall is sent, in seconds, when a jump follows at once.
/// The Pulse server passes on a player's latest state every 50 ms at its fastest
/// (`PULSE_SIMULATION_STEPS_MS`), so a shorter one could be gone before any player gets it. The
/// half tick more is for a landing that takes longer to arrive than the jump after it.
const LANDING_SECONDS: f64 = 0.075;

/// The animation fields of the local player from frame to frame: what they are on each frame, and
/// when a change of them has to go out at once.
#[derive(Default)]
pub struct MovementAnimation {
    jump_count: JumpCount,
    // The player's own vertical speed, as the animation fields read it: a fall held past the
    // touchdown keeps the speed it had in the air, or falls faster.
    vertical_speed: f32,
    // Whether the previous frame held a fall past the touchdown.
    fall_held: bool,
    // The landing that ends a held fall is sent until this time: infinite until it has gone out.
    landing_until: f64,
    // The motion the last send was made in.
    sent_motion: ClipMotion,
    // The jump count of the last send.
    sent_jump_count: u32,
    // What a send of the latest frame carries.
    current: Current,
}

/// What the animation fields of one frame are made from.
#[derive(Default)]
struct Current {
    motion: ClipMotion,
    velocity: Vec3,
    grounded: bool,
    jump_count: u32,
    // Whether the frame is sent as the landing that ends a held fall.
    landing: bool,
}

impl MovementAnimation {
    /// Takes in a frame on which the player's clip shows `motion`, and returns whether the fields
    /// have to go out on it. Call it on every frame, before the send pacing, so that a jump clip
    /// shorter than the broadcast interval still counts.
    pub fn update(&mut self, time: f64, motion: ClipMotion, dynamics: &AvatarDynamicState) -> bool {
        // The movement scene plays the landing a tick or two after the engine's touchdown. Until
        // then the player is sent still in its fall: receivers end a fall at the first state on
        // the ground, so a stun sent after it would not start the hard landing.
        let touched_down = landed(dynamics.ground_height);
        let fall_held = touched_down && motion.may_land_hard();
        self.vertical_speed = if fall_held {
            self.vertical_speed.min(dynamics.velocity.y)
        } else {
            dynamics.velocity.y
        };
        // A held fall can end in a jump, with no landing clip and the feet already off the ground.
        // Receivers start a jump when the count rises, so the landing goes out first, at 0. An air
        // jump and a glider need none: they raise the count to 2 from the air.
        if self.fall_held
            && !fall_held
            && motion.jumps() < 2
            && (touched_down || motion.jumps() == 1)
        {
            self.landing_until = f64::INFINITY;
        }
        // A fall taken up again, as where a bump broke a slide off a steep face, has not landed.
        if motion.may_land_hard() {
            self.landing_until = 0.0;
        }
        self.fall_held = fall_held;
        let landing = time < self.landing_until;
        let grounded = landing || (touched_down && !fall_held);
        let jump_count = self
            .jump_count
            .update(grounded, motion, dynamics.jump_time > 0.0);
        let jump_count = if landing { 0 } else { jump_count };
        self.current = Current {
            motion,
            velocity: dynamics.velocity.with_y(self.vertical_speed),
            grounded,
            jump_count,
            landing,
        };

        // The end of a held fall, either end of a stun and a jump: a withheld clip does not tell
        // them, and a jump sent as a landing first starts when its clip already plays.
        let stunned = |motion| motion == ClipMotion::Stunned;
        stunned(motion) != stunned(self.sent_motion)
            || (grounded && self.sent_motion.may_land_hard())
            || jump_count > self.sent_jump_count
    }

    /// The latest frame's animation fields, in an rfc4 `Movement` with only those set.
    pub fn wire(&self, speeds: &LocomotionSpeeds) -> rfc4::Movement {
        let Current {
            motion,
            velocity,
            grounded,
            jump_count,
            ..
        } = self.current;
        wire_animation(velocity, speeds, grounded, motion, jump_count)
    }

    /// The latest frame went out at `time`.
    pub fn record_send(&mut self, time: f64) {
        self.sent_motion = self.current.motion;
        self.sent_jump_count = self.current.jump_count;
        if self.current.landing {
            self.landing_until = self.landing_until.min(time + LANDING_SECONDS);
        }
    }
}

/// The prop state of the glider that the clip shows.
fn glide_state(motion: ClipMotion) -> GlideState {
    match motion {
        ClipMotion::GlideOpening => GlideState::OpeningProp,
        ClipMotion::Gliding => GlideState::Gliding,
        ClipMotion::GlideClosing => GlideState::ClosingProp,
        _ => GlideState::PropClosed,
    }
}

/// Whether the avatar has jumped since it last stood on the ground.
#[derive(Debug, Default, Clone, Copy)]
struct JumpCount {
    jumped: bool,
}

impl JumpCount {
    /// The `jump_count` to send: 2 while the clip shows the air jump or the glide, else 1 after a
    /// jump until the ground. Receivers play a double jump for as long as the count stays at 2, so
    /// the fall after it, or a glider closed in the air, counts 1.
    fn update(&mut self, grounded: bool, motion: ClipMotion, jump_in_flight: bool) -> u32 {
        if grounded {
            self.jumped = false;
        }
        self.jumped |= motion.jumps() > 0 || (!grounded && jump_in_flight);
        motion.jumps().max(u32::from(self.jumped))
    }
}

/// An rfc4 `Movement` with only the animation fields set. The sender fills the rest.
fn wire_animation(
    velocity: Vec3,
    speeds: &LocomotionSpeeds,
    grounded: bool,
    motion: ClipMotion,
    jump_count: u32,
) -> rfc4::Movement {
    let is_falling = gait::is_falling(grounded, velocity.y);
    rfc4::Movement {
        movement_blend_value: gait::movement_blend(velocity.xz().length(), speeds),
        is_grounded: grounded,
        // the clip is all or nothing, so is the blend
        slide_blend_value: f32::from(u8::from(motion == ClipMotion::Slide)),
        is_jumping: !grounded && jump_count > 0 && !is_falling,
        // only of a jump: a peer that reads the flag takes it for one
        is_long_jump: jump_count > 0 && velocity.y > LONG_JUMP_SPEED,
        is_falling,
        is_long_fall: !grounded && velocity.y < LONG_FALLING_SPEED,
        is_stunned: motion == ClipMotion::Stunned,
        jump_count: jump_count as i32,
        glide_state: glide_state(motion) as i32,
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use common::structs::MoveKind;
    use dcl_component::proto_components::pulse::PlayerAnimationFlags;

    use super::*;

    const GAITS: LocomotionSpeeds = LocomotionSpeeds {
        walk: 1.5,
        jog: 8.0,
        run: 10.0,
    };

    #[test]
    fn the_jump_count_holds_in_the_air_and_resets_on_the_ground() {
        let mut count = JumpCount::default();
        // the start clip may begin before the feet leave the ground
        assert_eq!(count.update(true, ClipMotion::Jump, false), 1);
        assert_eq!(count.update(false, ClipMotion::Jump, false), 1);
        // the fall loop keeps the jump
        assert_eq!(count.update(false, ClipMotion::None, false), 1);
        assert_eq!(count.update(false, ClipMotion::DoubleJump, false), 2);
        assert_eq!(count.update(false, ClipMotion::Gliding, false), 2);
        // a glider closed in the air is the jump again
        assert_eq!(count.update(false, ClipMotion::GlideClosing, false), 1);
        assert_eq!(count.update(true, ClipMotion::GlideClosing, false), 0);
        // walking off a ledge, while the scene plays no jump's clip, is no jump
        assert_eq!(count.update(false, ClipMotion::None, false), 0);
    }

    #[test]
    fn a_walk_off_counts_one_once_the_scene_plays_the_jump_start() {
        let jump_start = ClipMotion::of_clip("assets/animations/Jump_Start.glb");
        let fall_loop = ClipMotion::of_clip("assets/animations/Jump_Fall_Loop.glb");
        // a jump from the ground
        let mut count = JumpCount::default();
        assert_eq!(count.update(true, jump_start, false), 1);
        assert_eq!(count.update(false, jump_start, false), 1);
        // a walk-off back on the ground within the window where a ground jump may still take off
        let mut count = JumpCount::default();
        assert_eq!(count.update(false, fall_loop, false), 0);
        assert_eq!(count.update(true, ClipMotion::None, false), 0);
        // a fall that outlasts that window: the scene counts it as a jump and plays the jump's start
        assert_eq!(count.update(false, fall_loop, false), 0);
        assert_eq!(count.update(false, jump_start, false), 1);
        assert_eq!(count.update(false, fall_loop, false), 1);
        assert_eq!(count.update(true, ClipMotion::None, false), 0);
    }

    #[test]
    fn a_jump_the_engine_has_in_flight_counts_one_until_the_ground() {
        let mut count = JumpCount::default();
        // a clip that names no jump, or none at all, while the engine's jump is in the air
        assert_eq!(count.update(false, ClipMotion::None, true), 1);
        assert_eq!(count.update(false, ClipMotion::DoubleJump, true), 2);
        assert_eq!(count.update(true, ClipMotion::None, true), 0);
        // falling without a jump
        assert_eq!(count.update(false, ClipMotion::None, false), 0);
    }

    #[test]
    fn the_fall_after_a_double_jump_reaches_receivers_as_no_double_jump() {
        let received = |count: &mut JumpCount, motion, jump_in_flight| {
            let jumps = count.update(false, motion, jump_in_flight);
            let wire = wire_animation(Vec3::new(0.0, -4.0, 6.0), &GAITS, false, motion, jumps);
            crate::global_crdt::remote_move_kind(
                wire.glide_state(),
                wire.jump_count as u32,
                wire.is_jumping || wire.is_long_jump,
                wire.is_grounded,
            )
        };
        for jump_in_flight in [false, true] {
            let mut count = JumpCount::default();
            received(&mut count, ClipMotion::Jump, jump_in_flight);
            assert_eq!(
                received(&mut count, ClipMotion::DoubleJump, jump_in_flight),
                Some(MoveKind::DoubleJump)
            );
            // the fall loop ends the double jump: the receiver plays the jump in flight, which falls
            assert_eq!(
                received(&mut count, ClipMotion::None, jump_in_flight),
                Some(MoveKind::Jump)
            );
        }
        let mut count = JumpCount::default();
        received(&mut count, ClipMotion::Jump, false);
        received(&mut count, ClipMotion::DoubleJump, false);
        received(&mut count, ClipMotion::Gliding, false);
        assert_eq!(
            received(&mut count, ClipMotion::GlideClosing, false),
            Some(MoveKind::Glide)
        );
        assert_eq!(
            received(&mut count, ClipMotion::None, false),
            Some(MoveKind::Jump)
        );
    }

    #[test]
    fn falls_come_from_the_vertical_speed_off_the_ground() {
        let wire = |velocity, grounded, motion, jumps| {
            wire_animation(velocity, &GAITS, grounded, motion, jumps)
        };
        let rising = wire(Vec3::new(0.0, 4.0, 8.0), false, ClipMotion::Jump, 1);
        assert!(rising.is_jumping && !rising.is_falling && !rising.is_grounded);
        assert_eq!((rising.movement_blend_value, rising.jump_count), (2.0, 1));

        let falling = wire(Vec3::new(0.0, -4.0, 0.0), false, ClipMotion::None, 1);
        assert!(falling.is_falling && !falling.is_long_fall && !falling.is_jumping);
        let far = wire(Vec3::new(0.0, -9.0, 0.0), false, ClipMotion::None, 0);
        assert!(far.is_falling && far.is_long_fall);
        // on the ground nothing falls, whatever the speed
        let landed = wire(Vec3::new(0.0, -9.0, 0.0), true, ClipMotion::None, 0);
        assert!(landed.is_grounded && !landed.is_falling && !landed.is_stunned);

        let gliding = wire(Vec3::new(0.0, -1.5, 6.0), false, ClipMotion::Gliding, 2);
        assert_eq!(gliding.glide_state, GlideState::Gliding as i32);
        assert_eq!(
            wire(Vec3::ZERO, true, ClipMotion::None, 0).glide_state,
            GlideState::PropClosed as i32
        );
    }

    /// What Pulse is sent of a frame on which the movement scene plays `clip`: the state's flags
    /// and its slide blend.
    fn sent(clip: &str, velocity: Vec3, grounded: bool, jumps: u32) -> (u32, f32) {
        let motion = ClipMotion::of_clip(&format!("assets/animations/{clip}.glb"));
        let state = crate::pulse::from_movement(
            &wire_animation(velocity, &GAITS, grounded, motion, jumps),
            &crate::pulse::PulseParcelGrid::default(),
        )
        .unwrap();
        (state.state_flags, state.slide_blend_dequantized())
    }

    fn has(flags: u32, flag: PlayerAnimationFlags) -> bool {
        flags & flag as u32 != 0
    }

    #[test]
    fn the_slide_clip_sends_a_full_slide_blend() {
        let down = Vec3::new(1.0, -5.0, 0.0);
        let (flags, blend) = sent("Slide", down, false, 0);
        assert_eq!(blend, 1.0);
        assert!(has(flags, PlayerAnimationFlags::Falling));
        assert!(!has(flags, PlayerAnimationFlags::Grounded));
        for clip in ["Jump_Fall_Loop", "Long_Fall_Loop", "Idle"] {
            assert_eq!(sent(clip, down, false, 0).1, 0.0, "{clip}");
        }
    }

    #[test]
    fn a_hard_landing_sends_a_stun_until_its_exit_clip() {
        for (clip, stunned) in [
            ("Long_Fall_Loop", false),
            ("Hard_Landing_Enter", true),
            ("Hard_Landing_Loop", true),
            ("Hard_Landing_Exit", false),
            ("Idle_Jump_End", false),
        ] {
            let (flags, _) = sent(clip, Vec3::ZERO, true, 0);
            assert_eq!(has(flags, PlayerAnimationFlags::Stunned), stunned, "{clip}");
        }
    }

    #[test]
    fn a_long_fall_is_sent_below_eight_metres_a_second() {
        for (speed, long) in [(-7.9, false), (-8.1, true)] {
            let (flags, _) = sent("Jump_Fall_Loop", Vec3::new(0.0, speed, 0.0), false, 0);
            assert_eq!(has(flags, PlayerAnimationFlags::LongFall), long, "{speed}");
        }
    }

    /// a jog's jump leaves the ground at 8.9 m/s, a run's at 11 and an air jump at 12.6
    #[test]
    fn a_long_jump_is_sent_while_a_jump_rises_faster_than_nine_metres_a_second() {
        for (speed, jumps, long) in [
            (8.9, 1, false),
            (11.0, 1, true),
            (12.6, 2, true),
            // carried up without a jump
            (11.0, 0, false),
        ] {
            let (flags, _) = sent("Run_Jump_Start", Vec3::new(0.0, speed, 0.0), false, jumps);
            assert_eq!(has(flags, PlayerAnimationFlags::LongJump), long, "{speed}");
        }
    }
}
