//! Scripted source players: what the player's own client has, frame by frame, for the sender to
//! send, and the clip its own avatar shows. Speeds, jump heights and the glide follow the movement
//! scene's constants (`movement-scene/src/constants.ts`).

use std::sync::Arc;

use bevy::prelude::*;
use common::{movement_clip::ClipMotion, structs::MoveKind};

use super::Clip;
use crate::{
    animate::{fallback_gait, FALLBACK_TRANSITION, VELOCITY_DAMPING_SECS},
    self_replica::server::Tier,
};

/// Seconds between the source client's frames.
pub const SOURCE_FRAME: f64 = 1.0 / 60.0;

/// The movement scene's ground acceleration, m/s²: the scenarios start, stop and turn at it; a
/// key script's player starts at it and turns and stops at once (`Input::keyed`).
const GROUND_ACCEL: f32 = 20.0;
/// How fast the avatar turns to face where it moves, rad/s.
const TURN_RATE: f32 = 10.0;
/// A walk and a jog, m/s: either side of the velocity fallback's run threshold
/// (`animate`'s `FALLBACK_WALK_SPEED`).
const WALK: f32 = 1.5;
const JOG: f32 = 6.0;
/// The movement scene's jog and sprint, m/s (`JOG_SPEED`, `SPRINT_SPEED`): the gaits of a key
/// script ([`Scenario::keys`]), as the live clients move. The scenarios here keep their own jog,
/// either side of the fallback's threshold with the walk.
const SCENE_JOG: f32 = 8.0;
const SCENE_SPRINT: f32 = 10.0;
/// The movement scene's movement blend (`movement-scene/src/animation-parameters.ts`): it eases
/// toward its target at `MOVE_BLEND_RATE` a second, faster when far from it, is 0 below
/// `MOVE_BLEND_SNAP`, and reaches each gait's index, 1 to 3, at that gait's clip speed, m/s.
const MOVE_BLEND_RATE: f32 = 5.0;
const MOVE_BLEND_SNAP: f32 = 0.01;
const WALK_CLIP_SPEED: f32 = 1.5;
const JOG_CLIP_SPEED: f32 = 8.0;
const RUN_CLIP_SPEED: f32 = 10.0;
/// The lengths of the scene's locomotion clips, Idle, Walk, Jog and Run, seconds: 120, 60, 40
/// and 32 frames at 60 a second (`movement-scene/src/character-animator.ts`): its locomotion tree
/// plays them at those indices of the movement blend.
const LOCOMOTION_LENGTHS: [f32; 4] = [2.0, 1.0, 40.0 / 60.0, 32.0 / 60.0];
/// The scene's cross-fade into a locomotion clip, and into Idle when a stop starts on Walk,
/// seconds (`movement-scene/src/settings.ts`).
const TRANS_LOCOMOTION: f32 = 0.1;
const TRANS_WALK_STOP: f32 = 0.2;
/// The jump's slowdown on its way up and the fall's gravity, m/s².
const JUMP_RISE_DECEL: f32 = 40.0;
const GRAVITY: f32 = 10.0;
const JUMP_HEIGHT: f32 = 1.0;
const DOUBLE_JUMP_HEIGHT: f32 = 2.0;
/// How long the air jump's clip plays.
const DOUBLE_JUMP_CLIP: f64 = 0.5;
const GLIDE_OPEN_TIME: f64 = 0.36;
const GLIDE_CLOSE_TIME: f64 = 0.28;
const GLIDE_FALL_SPEED: f32 = 1.0;
const GLIDE_HORIZONTAL_SPEED: f32 = 6.0;
/// A moving platform's speed, m/s: a scene's tween that starts, stops and turns round at once.
const PLATFORM: f32 = 2.0;
/// The velocity fallback keeps playing the jump clip once landed until the clip ends. The clip
/// player is a stand-in, so both sides take this long for that end.
pub const LANDING_TAIL: f64 = 0.25;

/// Parcel 20,40, in the engine's world (`-z` is north), on a point of the Pulse position grid
/// (16 m in 255 steps) near the parcel's middle, so a player standing there is sent exactly.
pub const START: Vec3 = Vec3::new(
    320.0 + 127.0 * 16.0 / 255.0,
    0.0,
    -(640.0 + 127.0 * 16.0 / 255.0),
);
/// The middle of parcel 20,40, where the live runner stands the player of a key script: midway
/// between two points of the Pulse position grid on both axes, so its observer draws it 3.1 cm
/// off on each.
const PARCEL_MIDDLE: Vec3 = Vec3::new(328.0, 0.0, -648.0);
/// North, the way the avatar faces at a yaw of zero.
const NORTH: Vec3 = Vec3::NEG_Z;

/// One frame of the source client.
#[derive(Debug, Clone, PartialEq)]
pub struct SourceFrame {
    pub t: f64,
    pub pos: Vec3,
    /// Radians about up, zero facing north.
    pub yaw: f32,
    /// The player's own velocity, without the ground's.
    pub vel: Vec3,
    /// The velocity the ground under the player carries it at, which the sender adds to its own
    /// (`GroundCarry`).
    pub carry: Vec3,
    /// How high the ground under the player stands above the rig's flat ground, metres: zero but
    /// on a recorded path over a parcel's terrain ([`Scenario::on_track`]).
    pub terrain: f32,
    /// How far the moving ground under the player has moved since the run began; `None` off one.
    pub ground: Option<Vec3>,
    pub grounded: bool,
    /// What the movement scene's clip says of the motion (jumps and the glider): while
    /// [`Self::scene_clip`] is set, the sender reads it from the clip's file for the wire's
    /// animation fields.
    pub motion: ClipMotion,
    /// What `animate` makes of the player's own motion when no scene drives the avatar: the wire's
    /// animation fields come from it then. The engine has no air jump or glider of its own.
    pub move_kind: MoveKind,
    /// A jump of the engine's is in flight.
    pub jump_in_flight: bool,
    /// The clip the source's own avatar shows, and the transition it takes into it.
    pub clip: Clip,
    pub transition: f32,
    /// Under the movement scene, the clip the scene plays and whether it is an idle one; it rides
    /// the animation packet. `None` when no scene drives the avatar.
    pub scene_clip: Option<(Clip, bool)>,
    /// The speed the scene plays its clip at: 1 but for a key script's locomotion
    /// ([`Locomotion`]).
    pub scene_speed: f32,
    /// The gait whose step the scene sounds on this frame, as a foot lands: a key script's player
    /// alone steps ([`Locomotion`]). The scene's other sounds (jumps, landings, the glider) are not
    /// modelled.
    pub step: Option<Gait>,
}

/// The gait clip for a horizontal speed, at the velocity fallback's thresholds.
fn gait_clip(speed: f32) -> Clip {
    match fallback_gait(speed) {
        MoveKind::Walk => Clip::Walk,
        MoveKind::Jog => Clip::Run,
        _ => Clip::Idle,
    }
}

/// A key the sender holds, as the movement scene reads it with the camera facing north: the
/// directions move the player that way at the gait's speed together, `Run` sprints, and `Jump`
/// held in the air after an air jump keeps the glider open.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Key {
    Forward,
    Backward,
    Left,
    Right,
    Run,
    Jump,
}

/// The player moved in a straight line at one velocity over a stretch of a key script, seconds
/// from its start, as the engine moves it for a scene: no key, no start-up and no easing.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Moved {
    pub from: f64,
    pub to: f64,
    pub vel: Vec3,
}

/// The keys held over a stretch of a key script, seconds from its start, and whether the walk is
/// toggled on.
#[derive(Debug, Clone, PartialEq)]
pub struct Held {
    pub from: f64,
    pub to: f64,
    pub keys: Vec<Key>,
    pub walk: bool,
}

/// The movement scene's transition between its clips.
const SCENE_TRANSITION: f32 = 0.2;

/// The gait a key script's keys ask of the movement scene: none without a direction key, the
/// run while `Run` is held, else the walk while it is toggled on, else the jog.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Gait {
    #[default]
    Idle,
    Walk,
    Jog,
    Run,
}

impl Gait {
    /// The gait's index in the movement blend.
    fn index(self) -> usize {
        self as usize
    }

    /// The speed at which the movement blend reaches the gait's index, m/s.
    fn clip_speed(self) -> f32 {
        [0.0, WALK_CLIP_SPEED, JOG_CLIP_SPEED, RUN_CLIP_SPEED][self.index()]
    }

    /// The gait's step files, by name and how many there are, and the least time between two of its
    /// steps, seconds (`STEPS` of `movement-scene/src/sounds.ts`). Standing keys take the walk's.
    fn steps(self) -> (&'static str, usize, f32) {
        match self {
            Self::Idle | Self::Walk => ("walk", 8, 0.37),
            Self::Jog => ("light", 4, 0.31),
            Self::Run => ("run", 8, 0.25),
        }
    }

    /// The step file that `draw`, in `[0, 1)`, picks of the gait's.
    pub fn step_file(self, draw: f64) -> String {
        let (name, files, _) = self.steps();
        let file = (draw * files as f64) as usize + 1;
        format!("avatar_footstep_{name}{file:02}")
    }
}

/// The frames, 60 a second, at which the feet land on the scene's Walk, Jog and Run, by their index
/// in the locomotion tree, less one (`STEP_MARKS` of `movement-scene/src/sounds.ts`).
const STEP_MARKS: [[f32; 2]; 3] = [[1.0, 31.0], [3.0, 23.0], [1.0, 17.0]];
/// How far Run's normalized time stands from the gait phase, which is Walk's
/// (`movement-scene/src/animation-parameters.ts`).
const RUN_GAIT_PHASE_OFFSET: f32 = -0.08;
/// Where the feet pass each other in the gait phase, and how far past it a start from Idle opens
/// (`FEET_PASS` and `START_PAST_FEET_PASS` of `movement-scene/src/animation-parameters.ts`).
const FEET_PASS: [f32; 2] = [0.286, 0.784];
const START_PAST_FEET_PASS: f32 = 0.107;
/// A step sounds only above this movement blend (`movement-scene/src/sounds.ts`).
const STEP_MOVE_BLEND: f32 = 0.1;

/// The rig's clip for each of the scene's locomotion clips: it has one for the jog and the run.
const LOCOMOTION_CLIPS: [Clip; 4] = [Clip::Idle, Clip::Walk, Clip::Run, Clip::Run];

/// The movement scene's locomotion under a key script's keys, as its animation parameters run it
/// once a frame (`movement-scene/src/animation-parameters.ts`, `updateMoveBlend` and
/// `locomotionClip`): the movement blend eases toward the gait the keys ask, and the clip and its
/// speed follow the blend. After a stop the blend falls for a third of a second or more, and the
/// clip and its speed change with it, so a live sender's state keeps changing after its stop.
#[derive(Default)]
struct Locomotion {
    blend: f32,
    /// The player moved under its keys on the last frame.
    moving: bool,
    /// The current stop started on Walk, which goes to Idle at once.
    stop_from_walk: bool,
    /// The scene's clip on the last frame, by its index in the locomotion tree.
    clip: usize,
    /// How far through its cycle the gait clip is, as Walk has it: the gaits share it, and it moves
    /// on at Idle's rate while Idle plays.
    phase: f32,
    /// Seconds since the last step sounded; `None` before the first.
    since_step: Option<f32>,
}

/// What the movement scene's locomotion plays on one frame.
struct Played {
    clip: Clip,
    speed: f32,
    /// The cross-fade into the clip, seconds.
    transition: f32,
    /// The step that sounds, for a player on the ground.
    step: Option<Gait>,
}

impl Locomotion {
    /// What the scene plays this frame of `dt` seconds for the gait the keys ask and the player's
    /// horizontal speed.
    fn step(&mut self, gait: Gait, speed: f32, dt: f32, grounded: bool) -> Played {
        let target = match gait {
            Gait::Idle => 0.0,
            _ => (speed / gait.clip_speed()).min(1.0) * gait.index() as f32,
        };
        let max_delta = dt * MOVE_BLEND_RATE * (self.blend - target).abs().max(1.0);
        self.blend = if (target - self.blend).abs() <= max_delta {
            target
        } else {
            self.blend + (target - self.blend).signum() * max_delta
        };
        if self.blend < MOVE_BLEND_SNAP {
            self.blend = 0.0;
        }
        let moving = gait != Gait::Idle && speed > 0.0;
        if moving {
            self.stop_from_walk = false;
        } else if self.moving && gait == Gait::Idle {
            self.stop_from_walk = self.clip == Gait::Walk.index();
        }
        self.moving = moving;
        // the tree's child nearest the blend; a move plays at least the walk, and a stop that
        // starts on Walk goes to Idle at once
        let mut clip = ((self.blend + 0.5).floor() as usize).min(3);
        if moving && clip == 0 {
            clip = 1;
        }
        if self.stop_from_walk && clip == 1 {
            clip = 0;
        }
        let before = std::mem::replace(&mut self.clip, clip);
        // the tree plays its children at their lengths weighed by the blend between the two
        // nearest; above the gait's clip speed, faster still
        let i = (self.blend.floor() as usize).min(2);
        let share = (self.blend - i as f32).clamp(0.0, 1.0);
        let tree = (1.0 - share) * LOCOMOTION_LENGTHS[i] + share * LOCOMOTION_LENGTHS[i + 1];
        let raised = match gait {
            Gait::Idle => 1.0,
            _ => (speed / gait.clip_speed()).max(1.0),
        };
        let transition = if self.stop_from_walk && clip == 0 {
            TRANS_WALK_STOP
        } else {
            TRANS_LOCOMOTION
        };
        let speed = LOCOMOTION_LENGTHS[clip] / tree * raised;
        Played {
            clip: LOCOMOTION_CLIPS[clip],
            speed,
            transition,
            step: self.foot(gait, before, speed, dt, grounded),
        }
    }

    /// Moves the gait phase on by a frame of `dt` seconds of the clip at `speed`, `before` being the
    /// last frame's clip, and gives the step that sounds on it: a foot landed, no sooner than the
    /// gait's interval after the last.
    fn foot(
        &mut self,
        gait: Gait,
        before: usize,
        speed: f32,
        dt: f32,
        grounded: bool,
    ) -> Option<Gait> {
        if let Some(since) = &mut self.since_step {
            *since += dt;
        }
        let idle = Gait::Idle.index();
        if before == idle && self.clip != idle {
            let pass = FEET_PASS.into_iter().find(|pass| *pass >= self.phase);
            self.phase = (pass.unwrap_or(FEET_PASS[0]) + START_PAST_FEET_PASS).fract();
            return None;
        }
        let from = self.phase;
        self.phase = (from + dt * speed / LOCOMOTION_LENGTHS[self.clip]).fract();
        let marks = STEP_MARKS.get(self.clip.checked_sub(1)?)?;
        let to = self.phase;
        let offset = if self.clip == Gait::Run.index() {
            RUN_GAIT_PHASE_OFFSET
        } else {
            0.0
        };
        let crossed = |frame: f32| {
            let mark = frame / 60.0 / LOCOMOTION_LENGTHS[self.clip] - offset;
            if to < from {
                mark > from || mark <= to
            } else {
                mark > from && mark <= to
            }
        };
        let (_, _, interval) = gait.steps();
        let sounds = grounded
            && self.blend > STEP_MOVE_BLEND
            && marks.iter().any(|mark| crossed(*mark))
            && self.since_step.is_none_or(|since| since >= interval);
        sounds.then(|| {
            self.since_step = Some(0.0);
            gait
        })
    }
}

/// A scripted player on a kinematic body.
pub struct Scenario {
    pub name: &'static str,
    pub duration: f64,
    pub frames: Vec<SourceFrame>,
    /// What the player does at each moment of one play of the script.
    script: Arc<dyn Fn(f64) -> Input + Send + Sync>,
    /// Where the player stands as the script starts.
    start: Vec3,
    /// How long one play of the script takes, seconds.
    period: f64,
    /// The source's client is on a Pulse server that carries the scene-driven animation: its
    /// scene clips go in its Pulse inputs, and none in the animation packet.
    pub clips_over_pulse: bool,
    /// The source's client renders on a live client's frame clock, which strays around the
    /// display's refresh: its 0.1 s pace sends six or seven frames apart, and its player stands
    /// where it has got to by each frame's own time ([`Self::rendered`]). A key script's client
    /// does ([`Self::keys`]); the cells' own scenarios render exact frames and send every sixth.
    pub live_frame_clock: bool,
    /// How often the Pulse server sends the observer the source, which it picks by their distance.
    pub tier: Tier,
    /// How long from the start the measures leave out, seconds: a first play that warms the
    /// server and the receiver up.
    pub warm_up: f64,
    /// The recorded path the player moves along in place of the script's own ground
    /// ([`Self::on_track`]).
    track: Option<Arc<Track>>,
}

/// The path a live client's player took over the ground of the parcel it was recorded on: one
/// position every [`Track::step`] from the start of a play of its key script.
pub struct Track {
    step: f64,
    /// From the first, the lowest point of the path at the height of the rig's flat ground.
    pos: Vec<Vec3>,
}

impl Track {
    /// A track from its text: `#` lines are comments, every other line the move since the line
    /// before, `x y z` in millimetres, the first from the start, one line every `step` seconds.
    pub fn parse(text: &str, step: f64) -> Result<Self, String> {
        let mut at = [0_i64; 3];
        let mut pos = Vec::new();
        for (n, line) in text.lines().enumerate() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let moves: Vec<i64> = line
                .split_whitespace()
                .map(str::parse)
                .collect::<Result<_, _>>()
                .map_err(|e| format!("line {}: {e}", n + 1))?;
            let [x, y, z] = moves[..] else {
                return Err(format!("line {}: `{line}` is not x y z", n + 1));
            };
            at = [at[0] + x, at[1] + y, at[2] + z];
            pos.push(Vec3::new(at[0] as f32, at[1] as f32, at[2] as f32) / 1000.0);
        }
        if pos.len() < 2 {
            return Err("a track of fewer than two points".into());
        }
        let lowest = pos.iter().map(|p| p.y).fold(f32::INFINITY, f32::min);
        for p in &mut pos {
            p.y -= lowest;
        }
        Ok(Self { step, pos })
    }

    /// How long the track lasts, seconds.
    pub fn length(&self) -> f64 {
        (self.pos.len() - 1) as f64 * self.step
    }

    /// The position at `t`, straight between the recorded ones, held before the start and past
    /// the end.
    pub fn at(&self, t: f64) -> Vec3 {
        let f = (t / self.step).clamp(0.0, (self.pos.len() - 1) as f64);
        let i = (f.floor() as usize).min(self.pos.len() - 2);
        self.pos[i].lerp(self.pos[i + 1], (f - i as f64) as f32)
    }

    /// The velocity at `t`: its move over the frame around it.
    fn velocity(&self, t: f64) -> Vec3 {
        let half = SOURCE_FRAME / 2.0;
        (self.at(t + half) - self.at(t - half)) / SOURCE_FRAME as f32
    }

    /// `frames`, plays of `period` seconds back to back, moved onto the track: each frame's
    /// horizontal position and velocity are the track's at its time in its play, from `start` and
    /// each later play from where the one before ended, and its height and vertical velocity the track's ground plus
    /// the body's own above the flat ground (a jump's).
    fn lay(&self, frames: Vec<SourceFrame>, start: Vec3, period: f64) -> Vec<SourceFrame> {
        let per_play = (period / SOURCE_FRAME).round() as usize;
        let last = frames.len() - 1;
        let lap = self.at(period) - self.at(0.0);
        frames
            .into_iter()
            .enumerate()
            .map(|(i, frame)| {
                let (play, played) = if i == last {
                    (last / per_play - 1, per_play)
                } else {
                    (i / per_play, i % per_play)
                };
                let t = played as f64 * SOURCE_FRAME;
                let ground = self.at(t);
                let mut pos = start + Vec3::new(lap.x, 0.0, lap.z) * play as f32 + ground;
                pos.y += frame.pos.y - start.y;
                SourceFrame {
                    pos,
                    vel: self.velocity(t) + Vec3::Y * frame.vel.y,
                    terrain: ground.y,
                    ..frame
                }
            })
            .collect()
    }
}

/// What the script asks of the body for one frame.
#[derive(Clone, Copy, Default)]
struct Input {
    /// The horizontal velocity the ground accelerates toward.
    want: Vec3,
    /// Start a jump this frame (on the ground) or, under the movement scene, an air jump (in the
    /// air).
    jump: bool,
    /// Hold the glider open, under the movement scene.
    glide: bool,
    /// Under the movement scene.
    scene: bool,
    /// The velocity of the moving ground the player stands on; `None` off one. The ground carries
    /// the player only while it stands on it.
    carrier: Option<Vec3>,
    /// On the ground, the player moves as the live clients' players do under their keys: it goes
    /// the way the input asks from that frame on, at the speed it had, and stops in the frame the
    /// input asks for no move; its speed changes otherwise at `GROUND_ACCEL`. Off, its velocity
    /// changes at `GROUND_ACCEL`, turns and stops included.
    keyed: bool,
    /// The engine moves the player at this velocity across the ground, whatever the keys ask
    /// ([`Moved`]).
    moved: Option<Vec3>,
    /// The gait the keys ask of the movement scene, which plays its locomotion for it
    /// ([`Locomotion`]); read only for a key script's player under the scene.
    gait: Gait,
}

#[derive(Clone, Copy, PartialEq)]
enum Air {
    Ground,
    Rise,
    Fall,
    DoubleJump { since: f64 },
    GlideOpen { since: f64 },
    Gliding,
    GlideClose { since: f64 },
}

struct Body {
    pos: Vec3,
    /// The player's own velocity: the ground's carry is not in it.
    vel: Vec3,
    /// How far the moving ground has moved, while there is one.
    ground: Option<Vec3>,
    damped: Vec3,
    yaw: f32,
    air: Air,
    /// The air jump of this flight is spent.
    air_jumped: bool,
    jumped: bool,
    took_off: Option<f64>,
    landed_at: Option<f64>,
    locomotion: Locomotion,
}

impl Body {
    fn step(&mut self, t: f64, dt: f32, input: Input) -> SourceFrame {
        let gliding = matches!(
            self.air,
            Air::GlideOpen { .. } | Air::Gliding | Air::GlideClose { .. }
        );
        // the horizontal speed eases toward what the input asks
        let horizontal = Vec3::new(self.vel.x, 0.0, self.vel.z);
        let want = if gliding {
            input.want.normalize_or_zero() * GLIDE_HORIZONTAL_SPEED
        } else {
            input.want
        };
        if let Some(velocity) = input.moved {
            self.vel.x = velocity.x;
            self.vel.z = velocity.z;
        } else if input.keyed && self.air == Air::Ground {
            let speed = if want == Vec3::ZERO {
                0.0
            } else {
                let speed = horizontal.length();
                speed + (want.length() - speed).clamp(-GROUND_ACCEL * dt, GROUND_ACCEL * dt)
            };
            let velocity = want.normalize_or_zero() * speed;
            self.vel.x = velocity.x;
            self.vel.z = velocity.z;
        } else {
            let step = (want - horizontal).clamp_length_max(GROUND_ACCEL * dt);
            self.vel.x += step.x;
            self.vel.z += step.z;
        }
        // and the avatar turns toward it
        if want.length_squared() > 0.01 {
            let facing = (-want.x).atan2(-want.z);
            let turn = (facing - self.yaw + std::f32::consts::PI).rem_euclid(std::f32::consts::TAU)
                - std::f32::consts::PI;
            self.yaw += turn.clamp(-TURN_RATE * dt, TURN_RATE * dt);
        }

        // vertical: jumps, the air jump and the glider
        match self.air {
            Air::Ground if input.jump => {
                self.air = Air::Rise;
                self.jumped = true;
                self.took_off = Some(t);
                self.vel.y = (2.0 * JUMP_RISE_DECEL * JUMP_HEIGHT).sqrt();
            }
            // a key script's player has one air jump a flight, as under the movement scene; the
            // next press opens the glider
            Air::Rise | Air::Fall
                if input.jump && input.scene && !(input.keyed && self.air_jumped) =>
            {
                self.air = Air::DoubleJump { since: t };
                self.air_jumped = true;
                self.vel.y = (2.0 * JUMP_RISE_DECEL * DOUBLE_JUMP_HEIGHT).sqrt();
            }
            Air::DoubleJump { since } if t - since >= DOUBLE_JUMP_CLIP => {
                self.air = if input.glide {
                    Air::GlideOpen { since: t }
                } else {
                    Air::Fall
                };
            }
            Air::Fall if input.keyed && input.glide && self.air_jumped => {
                self.air = Air::GlideOpen { since: t }
            }
            Air::GlideOpen { since } if t - since >= GLIDE_OPEN_TIME => self.air = Air::Gliding,
            Air::Gliding if !input.glide => self.air = Air::GlideClose { since: t },
            Air::GlideClose { since } if t - since >= GLIDE_CLOSE_TIME => self.air = Air::Fall,
            _ => {}
        }
        match self.air {
            Air::Ground => self.vel.y = 0.0,
            Air::GlideOpen { .. } | Air::Gliding | Air::GlideClose { .. } => {
                self.vel.y = (self.vel.y - GRAVITY * dt).max(-GLIDE_FALL_SPEED)
            }
            _ => {
                let decel = if self.vel.y > 0.0 {
                    JUMP_RISE_DECEL
                } else {
                    GRAVITY
                };
                self.vel.y -= decel * dt;
            }
        }
        if self.air == Air::Rise && self.vel.y <= 0.0 {
            self.air = Air::Fall;
        }
        let carry = match input.carrier {
            Some(carrier) if self.air == Air::Ground => carrier,
            _ => Vec3::ZERO,
        };
        if let Some(carrier) = input.carrier {
            *self.ground.get_or_insert(Vec3::ZERO) += carrier * dt;
        }
        self.pos += (self.vel + carry) * dt;
        if self.air != Air::Ground && self.pos.y <= START.y && self.vel.y <= 0.0 {
            self.pos.y = START.y;
            self.vel.y = 0.0;
            self.air = Air::Ground;
            self.landed_at = Some(t);
        }
        let ratio = dt / VELOCITY_DAMPING_SECS;
        self.damped = self.vel * ratio + self.damped * (1.0 - ratio);

        let grounded = self.air == Air::Ground;
        if grounded {
            self.jumped = false;
            self.air_jumped = false;
        }
        let motion = match self.air {
            Air::Rise => ClipMotion::Jump,
            Air::DoubleJump { .. } => ClipMotion::DoubleJump,
            Air::GlideOpen { .. } => ClipMotion::GlideOpening,
            Air::Gliding => ClipMotion::Gliding,
            Air::GlideClose { .. } => ClipMotion::GlideClosing,
            Air::Ground | Air::Fall => ClipMotion::None,
        };
        let landing = self.landed_at.is_some_and(|at| t - at < LANDING_TAIL);
        // a key script's player under the scene: its locomotion runs every frame, in the air too
        let locomotion = (input.keyed && input.scene).then(|| {
            let speed = self.vel.xz().length();
            self.locomotion.step(input.gait, speed, dt, grounded)
        });
        let step = locomotion.as_ref().and_then(|played| played.step);
        let mut scene_speed = 1.0;
        let (clip, transition) = match self.air {
            Air::DoubleJump { .. } => (Clip::DoubleJump, 0.1),
            Air::GlideOpen { .. } | Air::Gliding | Air::GlideClose { .. } => (Clip::Glide, 0.1),
            Air::Rise | Air::Fall => (Clip::Air, 0.1),
            Air::Ground => match locomotion {
                Some(played) => {
                    scene_speed = played.speed;
                    (played.clip, played.transition)
                }
                // the scene plays the gait the input asks, from the moment it asks; the rig gives
                // it the fallback's thresholds
                None if input.scene => (gait_clip(want.length()), SCENE_TRANSITION),
                None if landing => (Clip::Air, 0.1),
                // the fallback's own choice from the damped velocity
                None => (gait_clip(self.damped.xz().length()), FALLBACK_TRANSITION),
            },
        };
        // `animate`'s jump: the first half of the rise to a jump's peak under the engine's gravity
        let just_jumped = self.took_off.is_some_and(|at| {
            t - at < f64::from((JUMP_HEIGHT * GRAVITY * 2.0).sqrt() / GRAVITY / 2.0)
        });
        let move_kind = match clip {
            Clip::Idle => MoveKind::Idle,
            Clip::Walk => MoveKind::Walk,
            Clip::Run => MoveKind::Jog,
            _ if just_jumped => MoveKind::Jump,
            _ => MoveKind::Falling,
        };
        SourceFrame {
            t,
            pos: self.pos,
            yaw: self.yaw,
            vel: self.vel,
            carry,
            terrain: 0.0,
            ground: self.ground,
            grounded,
            motion,
            move_kind,
            jump_in_flight: self.jumped && !grounded,
            clip,
            transition,
            scene_clip: input.scene.then_some((clip, clip == Clip::Idle)),
            scene_speed,
            step,
        }
    }
}

impl Scenario {
    /// Run `script` at the source's frame rate for `duration` seconds.
    fn record(
        name: &'static str,
        duration: f64,
        script: impl Fn(f64) -> Input + Send + Sync + 'static,
    ) -> Self {
        Self::play(name, START, duration, 1, Arc::new(script))
    }

    /// This scenario with its script played `times` over, back to back: each play starts with the
    /// body where and as the one before left it. It keeps its server, tier and warm-up.
    pub fn repeated(&self, times: usize) -> Self {
        let played = Self {
            clips_over_pulse: self.clips_over_pulse,
            live_frame_clock: self.live_frame_clock,
            tier: self.tier,
            warm_up: self.warm_up,
            ..Self::play(
                self.name,
                self.start,
                self.period,
                times,
                self.script.clone(),
            )
        };
        match &self.track {
            Some(track) => played.on_track(track.clone()),
            None => played,
        }
    }

    /// This scenario's player on `track`, a path a live client's player took over a parcel's
    /// terrain on the same script: it moves where the track goes, at the track's velocity, each
    /// play from where the one before ended, while the script keeps its keys, facing and clips.
    /// The track's ground under it is no air to the sender ([`SourceFrame::terrain`]).
    pub fn on_track(self, track: Arc<Track>) -> Self {
        Self {
            frames: track.lay(self.frames, self.start, self.period),
            track: Some(track),
            ..self
        }
    }

    /// This scenario played twice over and measured over the second play only ([`Self::warm_up`]):
    /// by then the Pulse server and the receiver have the scene files of its clips registered.
    pub fn warmed(&self) -> Self {
        Self {
            warm_up: self.period,
            ..self.repeated(2)
        }
    }

    /// This scenario on a Pulse server that carries the scene-driven animation
    /// ([`Self::clips_over_pulse`]).
    pub fn over_pulse(self) -> Self {
        Self {
            clips_over_pulse: true,
            ..self
        }
    }

    /// This scenario seen by an observer the Pulse server sends the source at `tier`.
    pub fn at_tier(self, tier: Tier) -> Self {
        Self { tier, ..self }
    }

    /// Run `script`, `period` seconds long, from `start`, `times` over at the source's frame rate.
    fn play(
        name: &'static str,
        start: Vec3,
        period: f64,
        times: usize,
        script: Arc<dyn Fn(f64) -> Input + Send + Sync>,
    ) -> Self {
        let mut body = Body {
            pos: start,
            vel: Vec3::ZERO,
            ground: None,
            damped: Vec3::ZERO,
            yaw: 0.0,
            air: Air::Ground,
            air_jumped: false,
            jumped: false,
            took_off: None,
            landed_at: None,
            locomotion: Locomotion::default(),
        };
        let per_play = (period / SOURCE_FRAME).round() as usize;
        let last = per_play * times;
        let frames = (0..=last)
            .map(|i| {
                // The script's own time: the last frame ends the last play, every other frame is
                // in the play it starts.
                let played = if i == last { per_play } else { i % per_play };
                body.step(
                    i as f64 * SOURCE_FRAME,
                    SOURCE_FRAME as f32,
                    script(played as f64 * SOURCE_FRAME),
                )
            })
            .collect();
        Self {
            name,
            duration: period * times as f64,
            frames,
            script,
            start,
            period,
            clips_over_pulse: false,
            live_frame_clock: false,
            tier: Tier::Near,
            warm_up: 0.0,
            track: None,
        }
    }

    /// The source's frame `i` as its client renders it at `t`; past the script it stands as it
    /// ended. On a live client's frame clock the player moves by the frame's own length, so it
    /// stands on its path where `t` finds it, not where the exact frame would.
    pub fn rendered(&self, i: usize, t: f64) -> SourceFrame {
        let last = self.frames.len() - 1;
        let mut frame = self.frames[i.min(last)].clone();
        frame.t = t;
        if i > last {
            // a step sounds once, not on each frame the last one stands for
            frame.step = None;
        }
        if self.live_frame_clock {
            let f = (t / SOURCE_FRAME).clamp(0.0, last as f64);
            let from = &self.frames[f.floor() as usize];
            let to = &self.frames[f.ceil() as usize];
            let share = f.fract() as f32;
            // exact along an axis it does not move on, unlike `Vec3::lerp`: a player midway between
            // two points of the position grid is sent to one of them on every frame
            frame.pos = from.pos + (to.pos - from.pos) * share;
            frame.terrain = from.terrain.lerp(to.terrain, share);
        }
        frame
    }

    fn north_between(t: f64, start: f64, stop: f64, speed: f32) -> Vec3 {
        if (start..stop).contains(&t) {
            NORTH * speed
        } else {
            Vec3::ZERO
        }
    }

    fn once(t: f64, at: f64) -> bool {
        (at..at + SOURCE_FRAME).contains(&t)
    }

    /// A key script, `name`, played as `held` says, back to back from its start: nothing held
    /// between stretches and past the last. A direction key moves the player at the movement
    /// scene's sprint while `Run` is held, else at its walk while the walk is on, else at its jog;
    /// two together move it diagonally at that speed, as the movement scene cuts the move to the
    /// gait's. The player starts at the ground's acceleration, and turns and stops in the frame
    /// its keys change, as the live clients' players move. It plays under the movement scene, on
    /// a Pulse server that carries the scene's clips, as the live clients do: the scene's
    /// locomotion clip and its speed follow its movement blend ([`Locomotion`]), so its state
    /// keeps changing for a while after a stop. It renders on a live client's frame clock
    /// ([`Self::live_frame_clock`]). It starts where the live runner stands its player
    /// ([`PARCEL_MIDDLE`]).
    pub fn keys(name: &'static str, held: Vec<Held>) -> Self {
        Self::timed(name, held, Vec::new(), Vec::new())
    }

    /// A key script as [`Self::keys`] plays it, with the presses of the jump key at `jumps`, seconds
    /// from its start (a jump on the ground, one air jump in the air), and the stretches over which
    /// the engine moves the player (`moves`), at the jog's clip.
    pub fn timed(name: &'static str, held: Vec<Held>, jumps: Vec<f64>, moves: Vec<Moved>) -> Self {
        let duration = held.last().map_or(0.0, |h| h.to);
        // a press is one frame's, the nearest
        let frame = |t: f64| (t / SOURCE_FRAME).round() as i64;
        let jumps: Vec<i64> = jumps.into_iter().map(frame).collect();
        let script = move |t| {
            let jump = jumps.contains(&frame(t));
            if let Some(moved) = moves.iter().find(|m| (m.from..m.to).contains(&t)) {
                return Input {
                    want: moved.vel,
                    moved: Some(moved.vel),
                    keyed: true,
                    scene: true,
                    jump,
                    gait: Gait::Jog,
                    ..Default::default()
                };
            }
            let Some(h) = held.iter().find(|h| (h.from..h.to).contains(&t)) else {
                return Input {
                    keyed: true,
                    scene: true,
                    jump,
                    ..Default::default()
                };
            };
            let way: Vec3 = h
                .keys
                .iter()
                .map(|key| match key {
                    Key::Forward => NORTH,
                    Key::Backward => -NORTH,
                    Key::Left => Vec3::NEG_X,
                    Key::Right => Vec3::X,
                    Key::Run | Key::Jump => Vec3::ZERO,
                })
                .sum();
            let gait = if way == Vec3::ZERO {
                Gait::Idle
            } else if h.keys.contains(&Key::Run) {
                Gait::Run
            } else if h.walk {
                Gait::Walk
            } else {
                Gait::Jog
            };
            let speed = match gait {
                Gait::Idle => 0.0,
                Gait::Walk => WALK,
                Gait::Jog => SCENE_JOG,
                Gait::Run => SCENE_SPRINT,
            };
            Input {
                want: way.normalize_or_zero() * speed,
                keyed: true,
                scene: true,
                jump,
                glide: h.keys.contains(&Key::Jump),
                gait,
                ..Default::default()
            }
        };
        Self {
            live_frame_clock: true,
            ..Self::play(name, PARCEL_MIDDLE, duration, 1, Arc::new(script)).over_pulse()
        }
    }

    /// S1: stand 1 s, walk north 3 s, stop and stand 1.5 s.
    pub fn walk() -> Self {
        Self::record("S1 walk", 5.5, |t| Input {
            want: Self::north_between(t, 1.0, 4.0, WALK),
            ..Default::default()
        })
    }

    /// S2 and S5: stand 1 s, jog north 3 s, stop and stand 1.5 s; with the movement scene's clips
    /// or the velocity fallback's.
    pub fn jog_start_stop(scene: bool) -> Self {
        let name = if scene {
            "S2/S5 jog start and stop, movement scene"
        } else {
            "S2/S5 jog start and stop"
        };
        Self::record(name, 5.5, move |t| Input {
            want: Self::north_between(t, 1.0, 4.0, JOG),
            scene,
            ..Default::default()
        })
    }

    /// S4: stand 5 s, then jog 2 s and stop.
    pub fn start_after_standing() -> Self {
        Self::record("S4 start after 5 s standing", 8.0, |t| Input {
            want: Self::north_between(t, 5.0, 7.0, JOG),
            ..Default::default()
        })
    }

    /// S6: jog north 1.5 s, turn round and jog south 1.5 s, stop.
    pub fn reverse() -> Self {
        Self::record("S6 180° turn while jogging", 5.0, |t| Input {
            want: if (1.0..2.5).contains(&t) {
                NORTH * JOG
            } else if (2.5..4.0).contains(&t) {
                -NORTH * JOG
            } else {
                Vec3::ZERO
            },
            ..Default::default()
        })
    }

    /// S8: jog north 1.5 s, turn east and jog 1.5 s, stop: a 90° turn of the path while
    /// jogging.
    pub fn turn() -> Self {
        Self::record("S8 90° turn while jogging", 5.0, |t| Input {
            want: if (1.0..2.5).contains(&t) {
                NORTH * JOG
            } else if (2.5..4.0).contains(&t) {
                Vec3::X * JOG
            } else {
                Vec3::ZERO
            },
            ..Default::default()
        })
    }

    /// S7: jog north with the strafe switching left and right every 0.5 s.
    pub fn zigzag() -> Self {
        Self::record("S7 zigzag", 5.0, |t| {
            let side = if ((t - 1.0) / 0.5).floor() as i64 % 2 == 0 {
                Vec3::X
            } else {
                Vec3::NEG_X
            };
            Input {
                want: if (1.0..4.0).contains(&t) {
                    (NORTH + side).normalize() * JOG
                } else {
                    Vec3::ZERO
                },
                ..Default::default()
            }
        })
    }

    /// C1: jog north from the first frame for 4 s, stop and stand 1.5 s. Every other scenario
    /// stands first, sending nothing past the join; here the observer's receiver starts on a
    /// player already moving.
    pub fn jog_from_the_start() -> Self {
        Self::record("C1 jog from the first frame", 5.5, |t| Input {
            want: Self::north_between(t, 0.0, 4.0, JOG),
            ..Default::default()
        })
    }

    /// C2: walk north from the first frame for 4 s, stop and stand 1.5 s.
    pub fn walk_from_the_start() -> Self {
        Self::record("C2 walk from the first frame", 5.5, |t| Input {
            want: Self::north_between(t, 0.0, 4.0, WALK),
            ..Default::default()
        })
    }

    /// S21: stand 10 s.
    pub fn stand() -> Self {
        Self::record("S21 stand 10 s", 10.0, |_| Input::default())
    }

    /// S9: a jump from standing.
    pub fn jump_standing() -> Self {
        Self::record("S9 jump from standing", 3.0, |t| Input {
            jump: Self::once(t, 1.0),
            ..Default::default()
        })
    }

    /// S10: a jump while jogging north; with the movement scene's clips or the velocity fallback's.
    pub fn jump_running(scene: bool) -> Self {
        let name = if scene {
            "S10 jump while jogging, movement scene"
        } else {
            "S10 jump while jogging"
        };
        Self::record(name, 4.0, move |t| Input {
            want: Self::north_between(t, 0.5, 3.0, JOG),
            jump: Self::once(t, 1.5),
            scene,
            ..Default::default()
        })
    }

    /// P1: stand on a platform: still for 1 s, carried east 2 s, stopped 1 s, carried back west
    /// 2 s and stopped; with the movement scene's clips or the velocity fallback's. The player
    /// moves nothing itself: its own velocity is zero and its clip idle throughout.
    pub fn platform_ride(scene: bool) -> Self {
        let name = if scene {
            "P1 ride a platform that starts, stops and turns round, movement scene"
        } else {
            "P1 ride a platform that starts, stops and turns round"
        };
        Self::record(name, 7.5, move |t| Input {
            scene,
            carrier: Some(if (1.0..3.0).contains(&t) {
                Vec3::X * PLATFORM
            } else if (4.0..6.0).contains(&t) {
                Vec3::NEG_X * PLATFORM
            } else {
                Vec3::ZERO
            }),
            ..Default::default()
        })
    }

    /// P2: walk north for 5 s across a platform that, from 1 s into the walk, carries the player
    /// east 1.5 s, stops 0.5 s, carries it back west 1.5 s and stops; then stand.
    pub fn platform_walk() -> Self {
        Self::record(
            "P2 walk on a platform that starts, stops and turns round",
            7.0,
            |t| Input {
                want: Self::north_between(t, 1.0, 6.0, WALK),
                carrier: Some(if (2.0..3.5).contains(&t) {
                    Vec3::X * PLATFORM
                } else if (4.0..5.5).contains(&t) {
                    Vec3::NEG_X * PLATFORM
                } else {
                    Vec3::ZERO
                }),
                ..Default::default()
            },
        )
    }

    /// S11: a jump and an air jump near its apex, under the movement scene, which has the air jump.
    pub fn double_jump() -> Self {
        Self::record("S11 double jump, movement scene", 4.0, |t| Input {
            jump: Self::once(t, 1.0) || Self::once(t, 1.22),
            scene: true,
            ..Default::default()
        })
    }

    /// S12: under the movement scene, which has the glider: a jump, an air jump, the glider open
    /// north for 2 s, closed in the air, and the fall.
    pub fn glide() -> Self {
        Self::record("S12 glide closed in the air, movement scene", 6.0, |t| {
            Input {
                want: Self::north_between(t, 1.0, 4.5, GLIDE_HORIZONTAL_SPEED),
                jump: Self::once(t, 1.0) || Self::once(t, 1.22),
                glide: (1.5..3.9).contains(&t),
                scene: true,
                ..Default::default()
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_standing_jump_rises_a_metre_and_lands() {
        let s = Scenario::jump_standing();
        let peak = s.frames.iter().map(|f| f.pos.y).fold(0.0, f32::max);
        assert!((peak - JUMP_HEIGHT).abs() < 0.1, "peak {peak}");
        assert!(s.frames.last().unwrap().grounded);
        assert!(s.frames.iter().any(|f| f.clip == Clip::Air));
        assert_eq!(s.frames.last().unwrap().clip, Clip::Idle);
    }

    #[test]
    fn the_glide_opens_glides_and_closes_in_the_air() {
        let s = Scenario::glide();
        let motions: Vec<ClipMotion> = s.frames.iter().map(|f| f.motion).collect();
        for motion in [
            ClipMotion::Jump,
            ClipMotion::DoubleJump,
            ClipMotion::GlideOpening,
            ClipMotion::Gliding,
            ClipMotion::GlideClosing,
        ] {
            assert!(motions.contains(&motion), "{motion:?}");
        }
        let closing = s
            .frames
            .iter()
            .find(|f| f.motion == ClipMotion::GlideClosing)
            .unwrap();
        assert!(closing.pos.y > 0.3, "closes at {}", closing.pos.y);
        assert!(s.frames.last().unwrap().grounded);
    }

    /// a key script's player starts at the ground's acceleration and stops in the frame its keys
    /// are released, 10 m/s to 0, as the live clients' players move; the scenarios still slow at
    /// the ground's acceleration
    #[test]
    fn a_key_scripts_player_stops_in_one_frame() {
        let dv = GROUND_ACCEL * SOURCE_FRAME as f32;
        // the first frame past `after` slower than `below`
        let slowed = |s: &Scenario, after: f64, below: f32| {
            s.frames
                .iter()
                .position(|f| f.t > after && f.vel.length() < below)
                .unwrap()
        };

        let s = Scenario::keys(
            "sprint and stop",
            vec![
                Held {
                    from: 0.0,
                    to: 1.0,
                    keys: vec![Key::Run, Key::Forward],
                    walk: false,
                },
                Held {
                    from: 1.0,
                    to: 2.0,
                    keys: Vec::new(),
                    walk: false,
                },
            ],
        );
        assert!((s.frames[0].vel.length() - dv).abs() < 1e-4);
        assert!((s.frames[1].vel.length() - 2.0 * dv).abs() < 1e-4);
        let stop = slowed(&s, 0.6, SCENE_SPRINT - 1e-3);
        assert!((s.frames[stop - 1].vel.length() - SCENE_SPRINT).abs() < 1e-4);
        assert_eq!(s.frames[stop].vel, Vec3::ZERO);
        assert!(
            (s.frames[stop].t - 1.0).abs() <= SOURCE_FRAME,
            "{}",
            s.frames[stop].t
        );
        assert!(s.frames[stop..].iter().all(|f| f.vel == Vec3::ZERO));

        let jog = Scenario::jog_start_stop(false);
        let release = slowed(&jog, 2.0, JOG - 1e-3);
        assert!((jog.frames[release - 1].vel.length() - JOG).abs() < 1e-4);
        assert!((jog.frames[release].vel.length() - (JOG - dv)).abs() < 1e-4);
        let rest = slowed(&jog, 2.0, 1e-3);
        let secs = (rest - release + 1) as f32 * SOURCE_FRAME as f32;
        assert!(
            (secs - JOG / GROUND_ACCEL).abs() <= SOURCE_FRAME as f32,
            "{secs} s"
        );
    }

    /// a key script's player turns in the frame its keys change, at the speed it had: a quarter
    /// turn and a reversal at 8 m/s, as the live clients' players turn (in one frame each, at full
    /// speed); a scenario still turns at the ground's acceleration
    #[test]
    fn a_key_scripts_player_turns_in_one_frame() {
        let held = |from: f64, to: f64, key: Key| Held {
            from,
            to,
            keys: vec![key],
            walk: false,
        };
        let s = Scenario::keys(
            "a quarter turn and a reversal",
            vec![
                held(0.0, 1.0, Key::Forward),
                held(1.0, 1.5, Key::Right),
                held(1.5, 2.0, Key::Left),
            ],
        );
        let east = s.frames.iter().position(|f| f.vel.x > 0.0).unwrap();
        let west = s.frames.iter().position(|f| f.vel.x < 0.0).unwrap();
        for (turn, at, before, after) in [
            (east, 1.0, NORTH, Vec3::X),
            (west, 1.5, Vec3::X, Vec3::NEG_X),
        ] {
            assert!(
                (s.frames[turn].t - at).abs() <= SOURCE_FRAME,
                "{}",
                s.frames[turn].t
            );
            assert!(
                (s.frames[turn - 1].vel - before * SCENE_JOG).length() < 1e-3,
                "{:?}",
                s.frames[turn - 1].vel
            );
            assert!(
                (s.frames[turn].vel - after * SCENE_JOG).length() < 1e-3,
                "{:?}",
                s.frames[turn].vel
            );
        }

        let dv = GROUND_ACCEL * SOURCE_FRAME as f32;
        let scenario = Scenario::record("a quarter turn", 2.0, |t| Input {
            want: if t < 1.0 { NORTH * JOG } else { Vec3::X * JOG },
            ..Default::default()
        });
        let turn = scenario.frames.iter().position(|f| f.vel.x > 0.0).unwrap();
        let change = scenario.frames[turn].vel - scenario.frames[turn - 1].vel;
        assert!(change.length() <= dv + 1e-4, "{change}");
    }

    /// a key script's player plays the movement scene's locomotion: after a stop from the jog its
    /// clip goes through the walk to idle and its speed keeps changing for a third of a second
    /// and more, as the movement blend falls; a stop from the walk goes to idle at once, with the
    /// scene's longer cross-fade; standing, nothing changes
    #[test]
    fn a_key_scripts_scene_keeps_changing_after_a_stop() {
        let held = |from: f64, to: f64, keys: Vec<Key>, walk: bool| Held {
            from,
            to,
            keys,
            walk,
        };
        let s = Scenario::keys(
            "a jog, a stop, a walk, a stop",
            vec![
                held(0.0, 2.0, vec![Key::Forward], false),
                held(2.0, 4.0, Vec::new(), false),
                held(4.0, 6.0, vec![Key::Forward], true),
                held(6.0, 8.0, Vec::new(), true),
            ],
        );
        assert!(s.clips_over_pulse);
        let at = |t: f64| &s.frames[(t / SOURCE_FRAME).round() as usize];
        assert_eq!(at(1.9).scene_clip, Some((Clip::Run, false)));
        assert!(
            (at(1.9).scene_speed - 1.0).abs() < 1e-4,
            "{}",
            at(1.9).scene_speed
        );
        let stop = s
            .frames
            .iter()
            .position(|f| f.t > 1.0 && f.vel == Vec3::ZERO)
            .unwrap();
        let stopped = &s.frames[stop..(3.0 / SOURCE_FRAME) as usize];
        let clips: Vec<Clip> =
            stopped
                .iter()
                .map(|f| f.clip)
                .fold(Vec::new(), |mut clips, clip| {
                    if clips.last() != Some(&clip) {
                        clips.push(clip);
                    }
                    clips
                });
        assert_eq!(clips, [Clip::Run, Clip::Walk, Clip::Idle]);
        let settled = stopped
            .windows(2)
            .rposition(|w| w[1].scene_speed != w[0].scene_speed)
            .unwrap();
        let secs = stopped[settled + 1].t - stopped[0].t;
        assert!((0.3..0.5).contains(&secs), "{secs} s");
        assert!(stopped[settled + 1..]
            .iter()
            .all(|f| f.scene_clip == Some((Clip::Idle, true)) && f.scene_speed == 1.0));

        let walking = at(5.9);
        assert_eq!(walking.scene_clip, Some((Clip::Walk, false)));
        let stop = s
            .frames
            .iter()
            .position(|f| f.t > 5.0 && f.vel == Vec3::ZERO)
            .unwrap();
        assert_eq!(s.frames[stop].clip, Clip::Idle);
        assert_eq!(s.frames[stop].transition, TRANS_WALK_STOP);
    }

    /// the rig's locomotion takes the movement scene's own constants
    #[test]
    fn the_locomotion_takes_the_movement_scenes_constants() {
        const PARAMETERS: &str = include_str!(concat!(
            env!("DCL_ONE_ROOT"),
            "/rendering/bevy-explorer/source/movement-scene/src/animation-parameters.ts"
        ));
        const ANIMATOR: &str = include_str!(concat!(
            env!("DCL_ONE_ROOT"),
            "/rendering/bevy-explorer/source/movement-scene/src/character-animator.ts"
        ));
        const SETTINGS: &str = include_str!(concat!(
            env!("DCL_ONE_ROOT"),
            "/rendering/bevy-explorer/source/movement-scene/src/settings.ts"
        ));
        const SOUNDS: &str = include_str!(concat!(
            env!("DCL_ONE_ROOT"),
            "/rendering/bevy-explorer/source/movement-scene/src/sounds.ts"
        ));
        let marks = |gait: Gait| {
            let [right, left] = STEP_MARKS[gait.index() - 1];
            format!("[frames({right}), frames({left})],")
        };
        let steps = |gait: Gait| {
            let (name, files, interval) = gait.steps();
            format!("{{ sounds: pool('{name}', {files}), interval: {interval} }}")
        };
        for (source, line) in [
            (
                PARAMETERS,
                format!("const FEET_PASS = [{}, {}];", FEET_PASS[0], FEET_PASS[1]),
            ),
            (
                PARAMETERS,
                format!("const START_PAST_FEET_PASS = {START_PAST_FEET_PASS};"),
            ),
            (
                PARAMETERS,
                format!("= {{ [LOCOMOTION.run]: {RUN_GAIT_PHASE_OFFSET} }};"),
            ),
            (
                SOUNDS,
                format!("const STEP_MOVE_BLEND = {STEP_MOVE_BLEND:?};"),
            ),
            (
                SOUNDS,
                "avatar_footstep_${name}${String(i + 1).padStart(2, '0')}".into(),
            ),
            (SOUNDS, "const frames = (n: number) => n / 60;".into()),
            (SOUNDS, format!("[LOCOMOTION.walk]: {}", marks(Gait::Walk))),
            (SOUNDS, format!("[LOCOMOTION.jog]: {}", marks(Gait::Jog))),
            (SOUNDS, format!("[LOCOMOTION.run]: {}", marks(Gait::Run))),
            (
                SOUNDS,
                format!("WALK_STEPS: Steps = {};", steps(Gait::Walk)),
            ),
            (SOUNDS, "idle: WALK_STEPS,".into()),
            (SOUNDS, "walk: WALK_STEPS,".into()),
            (SOUNDS, format!("jog: {},", steps(Gait::Jog))),
            (SOUNDS, format!("run: {},", steps(Gait::Run))),
            (
                PARAMETERS,
                format!("const MOVE_BLEND_RATE = {MOVE_BLEND_RATE};"),
            ),
            (
                PARAMETERS,
                format!("if (this.moveBlend < {MOVE_BLEND_SNAP}) this.moveBlend = 0;"),
            ),
            (PARAMETERS, format!("WALK_CLIP_SPEED = {WALK_CLIP_SPEED};")),
            (PARAMETERS, format!("JOG_CLIP_SPEED = {JOG_CLIP_SPEED};")),
            (PARAMETERS, format!("RUN_CLIP_SPEED = {RUN_CLIP_SPEED};")),
            (
                ANIMATOR,
                "[LOCOMOTION.idle]: looped(s(120)), [LOCOMOTION.walk]: looped(s(60)),".into(),
            ),
            (
                ANIMATOR,
                "[LOCOMOTION.jog]: looped(s(40)), [LOCOMOTION.run]: looped(s(32)),".into(),
            ),
            (SETTINGS, format!("transLocomotion: {TRANS_LOCOMOTION},")),
            (SETTINGS, format!("transWalkStop: {TRANS_WALK_STOP},")),
        ] {
            assert!(source.contains(&line), "{line}");
        }
        assert_eq!(
            LOCOMOTION_LENGTHS.map(|secs| (secs * 60.0).round()),
            [120.0, 60.0, 40.0, 32.0]
        );
    }

    /// the engine has no air jump: without the movement scene a second press in the air does
    /// nothing, and the move kind the sender reads then names no air jump or glide
    #[test]
    fn without_the_scene_there_is_no_air_jump() {
        let s = Scenario::record("air jump without the scene", 4.0, |t| Input {
            jump: Scenario::once(t, 1.0) || Scenario::once(t, 1.22),
            ..Default::default()
        });
        assert!(s.frames.iter().all(|f| f.clip != Clip::DoubleJump));
        assert!(s
            .frames
            .iter()
            .all(|f| ClipMotion::of_move_kind(f.move_kind).jumps() <= 1));
        assert!(s.frames.iter().any(|f| f.move_kind == MoveKind::Jump));
    }

    /// a player standing on a platform goes where the platform takes it, with no velocity of its
    /// own and the idle clip throughout; one walking on it goes as far again as its walk takes it
    #[test]
    fn the_platform_carries_its_rider() {
        let s = Scenario::platform_ride(false);
        for f in &s.frames {
            assert_eq!(f.vel, Vec3::ZERO, "{f:?}");
            assert_eq!(f.clip, Clip::Idle, "{f:?}");
            assert!((f.pos - START - f.ground.unwrap()).length() < 1e-3, "{f:?}");
        }
        let at = |t: f64| &s.frames[(t / SOURCE_FRAME).round() as usize];
        assert_eq!(at(2.0).carry, Vec3::X * PLATFORM);
        assert_eq!(at(3.5).carry, Vec3::ZERO);
        assert_eq!(at(5.0).carry, Vec3::NEG_X * PLATFORM);
        assert!(
            (at(3.5).pos.x - START.x - 2.0 * PLATFORM).abs() < 0.05,
            "{:?}",
            at(3.5)
        );
        assert!((s.frames.last().unwrap().pos - START).length() < 0.05);

        let s = Scenario::platform_walk();
        let f = s.frames.last().unwrap();
        assert!(f.vel.length() < 0.01 && f.carry == Vec3::ZERO, "{f:?}");
        assert!((f.pos.x - START.x).abs() < 0.05, "{f:?}");
        assert!(f.pos.z < START.z - 6.0, "{f:?}");
        let walking = &s.frames[(3.0 / SOURCE_FRAME) as usize];
        assert_eq!(walking.clip, Clip::Walk, "{walking:?}");
        assert_eq!(walking.carry, Vec3::X * PLATFORM, "{walking:?}");
    }

    #[test]
    fn a_turn_takes_a_few_frames() {
        let s = Scenario::reverse();
        let steepest = s
            .frames
            .windows(2)
            .map(|w| (w[1].yaw - w[0].yaw).abs())
            .fold(0.0, f32::max);
        assert!(steepest <= TURN_RATE * SOURCE_FRAME as f32 + 1e-4);
        let last = s.frames.last().unwrap();
        assert!(
            (last.yaw.abs() - std::f32::consts::PI).abs() < 0.01,
            "{}",
            last.yaw
        );
    }
}
