//! Scripted source players: what the player's own client has, frame by frame, for the sender to
//! send, and the clip its own avatar shows. Every player jumps, moves in the air and glides as the
//! movement scene moves it ([`Flight`], [`Axes`]), at the constants of the scene's own file
//! ([`scene`]).

use std::sync::Arc;

use bevy::prelude::*;
use common::{movement_clip::ClipMotion, structs::MoveKind};

use super::Clip;
use crate::{
    animate::{fallback_gait, FALLBACK_TRANSITION, VELOCITY_DAMPING_SECS},
    link_cases,
    self_replica::server::Tier,
};

/// Seconds between the source client's frames.
pub const SOURCE_FRAME: f64 = 1.0 / 60.0;

/// The movement scene's constants.
const CONSTANTS: &str = include_str!(concat!(
    env!("DCL_ONE_ROOT"),
    "/rendering/bevy-explorer/source/movement-scene/src/constants.ts"
));

/// The number that follows `declared` in the movement scene's constants, read as the rig compiles:
/// a constant the scene renames or no longer declares as a plain number fails the build.
const fn scene(declared: &str) -> f64 {
    let (text, declared) = (CONSTANTS.as_bytes(), declared.as_bytes());
    let mut at = 0;
    while at + declared.len() < text.len() {
        let mut same = 0;
        while same < declared.len() && text[at + same] == declared[same] {
            same += 1;
        }
        if same == declared.len() {
            return number(text, at + same);
        }
        at += 1;
    }
    panic!("the movement scene declares no such constant")
}

/// The decimal number at `at` in `text`, up to a `;` or a `)`.
const fn number(text: &[u8], mut at: usize) -> f64 {
    let (mut digits, mut scale, mut point) = (0_u64, 1_u64, false);
    let start = at;
    loop {
        match text[at] {
            digit @ b'0'..=b'9' => {
                digits = digits * 10 + (digit - b'0') as u64;
                if point {
                    scale *= 10;
                }
            }
            b'.' if !point => point = true,
            b';' | b')' if at > start => return digits as f64 / scale as f64,
            _ => panic!("the movement scene's constant is not a plain number"),
        }
        at += 1;
    }
}

/// The movement scene's ground acceleration, m/s²: the scenarios start, stop and turn at it, and a
/// key script's player speeds each axis up from it ([`Axes`]).
const GROUND_ACCEL: f32 = scene("const GROUND_ACCEL = ") as f32;
/// The acceleration of an axis once keys have been held a while, m/s²; the seconds the weight of
/// that hold takes from 0 to 1, and the weights between which the acceleration rises.
const GROUND_MAX_ACCEL: f32 = scene("const GROUND_MAX_ACCEL = ") as f32;
const HORIZONTAL_ACCEL_TIME_GROUND: f32 = scene("const HORIZONTAL_ACCEL_TIME_GROUND = ") as f32;
const ACCEL_CURVE_START: f32 = scene("const ACCEL_CURVE_START = ") as f32;
const ACCEL_CURVE_END: f32 = scene("const ACCEL_CURVE_END = ") as f32;
/// The same accelerations in the air, m/s², and the air's drag, 1/m: dv/dt = -`AIR_DRAG` v².
const AIR_ACCEL: f32 = scene("const AIR_ACCEL = ") as f32;
const AIR_MAX_ACCEL: f32 = scene("const AIR_MAX_ACCEL = ") as f32;
const AIR_DRAG: f32 = scene("const AIR_DRAG = ") as f32;
/// How fast the avatar turns to face where it moves, rad/s.
const TURN_RATE: f32 = 10.0;
/// A walk and a jog, m/s: either side of the velocity fallback's run threshold
/// (`animate`'s `FALLBACK_WALK_SPEED`).
const WALK: f32 = scene("const WALK_SPEED = ") as f32;
const JOG: f32 = 6.0;
/// The movement scene's jog and sprint, m/s (`JOG_SPEED`, `SPRINT_SPEED`): the gaits of a key
/// script ([`Scenario::keys`]), as the live clients move. The scenarios here keep their own jog,
/// either side of the fallback's threshold with the walk.
const SCENE_JOG: f32 = scene("const JOG_SPEED = ") as f32;
const SCENE_SPRINT: f32 = scene("const SPRINT_SPEED = ") as f32;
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
/// The jump's slowdown on its way up and the fall's gravity, m/s². While the jump key is held, for
/// `JUMP_HOLD_TIME` seconds after the press, both take `JUMP_HOLD_SCALE` of it.
const JUMP_RISE_DECEL: f32 = scene("const JUMP_RISE_DECEL = ") as f32;
const GRAVITY: f32 = scene("const GRAVITY = Vector3.scale(Vector3.Down(), ") as f32;
const JUMP_HOLD_TIME: f64 = scene("const JUMP_HOLD_TIME = ");
const JUMP_HOLD_SCALE: f32 = scene("const JUMP_HOLD_SCALE = ") as f32;
/// The height a jump is launched for, metres, standing and at the full sprint, and an air jump's.
const JUMP_HEIGHT: f32 = scene("const JUMP_HEIGHT = ") as f32;
const JUMP_HEIGHT_SPRINT: f32 = scene("const JUMP_HEIGHT_SPRINT = ") as f32;
const DOUBLE_JUMP_HEIGHT: f32 = scene("const DOUBLE_JUMP_HEIGHT = ") as f32;
/// A press up to this long before it can jump jumps then, seconds.
const JUMP_BUFFER_TIME: f64 = scene("const JUMP_BUFFER_TIME = ");
/// The air jumps of a flight; the seconds from the jump's press before one starts, the seconds it
/// holds the height before it launches, and the least horizontal speed it launches at, m/s.
const AIR_JUMP_COUNT: u32 = scene("const AIR_JUMP_COUNT = ") as u32;
const AIR_JUMP_COOLDOWN: f64 = scene("const AIR_JUMP_COOLDOWN = ");
const AIR_JUMP_HOVER_TIME: f64 = scene("const AIR_JUMP_HOVER_TIME = ");
const AIR_JUMP_IMPULSE: f32 = scene("const AIR_JUMP_IMPULSE = ") as f32;
/// How long the air jump's clip plays, from the air jump's press: 0.778 of its 41 frames at 0.7 of
/// their speed (`movement-scene/src/character-animator.ts`).
const DOUBLE_JUMP_CLIP: f64 = 0.778 * 41.0 / 60.0 / 0.7;
/// The glider opens this long after the latest jump's press and after its last close, seconds, and
/// this far above the ground, metres.
const JUMP_TO_GLIDE_TIME: f64 = scene("const JUMP_TO_GLIDE_TIME = ");
const GLIDE_COOLDOWN: f64 = scene("const GLIDE_COOLDOWN = ");
const GLIDE_MIN_GROUND_DISTANCE: f32 = scene("const GLIDE_MIN_GROUND_DISTANCE = ") as f32;
const GLIDE_OPEN_TIME: f64 = scene("const GLIDE_OPEN_TIME = ");
const GLIDE_CLOSE_TIME: f64 = scene("const GLIDE_CLOSE_TIME = ");
const GLIDE_FALL_SPEED: f32 = scene("const GLIDE_FALL_SPEED = ") as f32;
const GLIDE_HORIZONTAL_SPEED: f32 = scene("const GLIDE_HORIZONTAL_SPEED = ") as f32;
/// The tolerance of the scene's time comparisons, seconds, and a time that has not come.
const EPS: f64 = 1e-6;
const NEVER: f64 = -1e9;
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
    /// The scene's clip is its Run, a file of its own to the sender, which the rig shows as its one
    /// clip for the jog and the run.
    pub runs: bool,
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
/// jumps, jumps again in the air and, pressed and held after that, keeps the glider open.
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
/// from its start, as the engine moves it for a scene: no key, no start-up and no easing. On a
/// client's own clock the rig moves it at that velocity over whole frames, so each leg can start
/// and end up to a frame's travel off, where the engine ends the move on its target by the time
/// elapsed; the legs' misses add up.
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

/// How long the movement scene takes the pose out of standing once its animation turns non-idle,
/// seconds (`START_BLEND_SECONDS` of `movement-scene/src/start-blend.ts`).
const START_BLEND: f32 = 0.25;

/// How far before its time a tap goes down, and before its end comes up, seconds: a microsecond, so
/// an exact frame at the tap's time takes it however its time rounds.
const TAP_MARGIN: f64 = 1e-6;

/// The gait a key script's keys ask of the movement scene: none without a direction key, the
/// run while `Run` is held, else the walk while it is toggled on, else the jog. Its four are the
/// movement blend's indices; `common::structs::MoveKind` starts with the same four but goes on to
/// the jumps, falls and glides the fallback picks, which the blend has no index for.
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

/// How many frames after a foot lands the scene sounds its step. It hears the foot in the engine's
/// report of the playback, which a tick reads a frame old (`movement-scene/src/sounds.ts`). In 30
/// jogs of live sessions, timed by the inputs that carry the steps, they sound 33 ms later than
/// they would with neither this frame nor the one by which the locomotion follows the player's
/// speed ([`Locomotion::step`]).
const STEP_HEARD_FRAMES: usize = 1;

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
    /// The feet that landed on the frames the scene has not heard of yet, the oldest first.
    landed: [bool; STEP_HEARD_FRAMES],
    /// Seconds since the last step sounded; `None` before the first.
    since_step: Option<f32>,
}

/// What the movement scene's locomotion plays on one frame.
struct Played {
    clip: Clip,
    /// [`SourceFrame::runs`].
    runs: bool,
    speed: f32,
    /// The cross-fade into the clip, seconds.
    transition: f32,
    /// The step that sounds, for a player on the ground.
    step: Option<Gait>,
}

impl Locomotion {
    /// What the scene plays this frame of `dt` seconds for the gait the keys ask and the horizontal
    /// speed the player came into the frame at.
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
            runs: clip == Gait::Run.index(),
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
            self.landed = Default::default();
            return None;
        }
        let from = self.phase;
        // Idle's own rate while it plays, though the tree still blends out of the gait
        let rate = if self.clip == idle { 1.0 } else { speed };
        self.phase = (from + dt * rate / LOCOMOTION_LENGTHS[self.clip]).fract();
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
        let lands = marks.iter().any(|mark| crossed(*mark));
        let heard = self.landed[0];
        self.landed.rotate_left(1);
        self.landed[STEP_HEARD_FRAMES - 1] = lands;
        let (_, _, interval) = gait.steps();
        let sounds = grounded
            && self.blend > STEP_MOVE_BLEND
            && heard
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
    /// The frames of its client's own clock, each moved by its own length, when it plays on one
    /// ([`Self::on_clock`]); empty on the exact frames.
    pub clocked: Vec<SourceFrame>,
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
                self.laid(frame, start, lap, play, played as f64 * SOURCE_FRAME)
            })
            .collect()
    }

    /// The frames of a client's own clock ([`Scenario::on_clock`]) moved onto the track as
    /// [`Self::lay`] moves exact ones, each by its time in its play of `period` seconds; past the
    /// last play, which ends `duration` seconds in, at the end of it.
    fn lay_at(
        &self,
        frames: Vec<SourceFrame>,
        start: Vec3,
        period: f64,
        duration: f64,
    ) -> Vec<SourceFrame> {
        let lap = self.at(period) - self.at(0.0);
        let plays = (duration / period).round() as usize;
        frames
            .into_iter()
            .map(|frame| {
                let (play, played) = if frame.t >= duration {
                    (plays - 1, period)
                } else {
                    let play = (frame.t / period).floor();
                    (play as usize, frame.t - play * period)
                };
                self.laid(frame, start, lap, play, played)
            })
            .collect()
    }

    /// `frame`, `played` seconds into its play `play` of a script whose every play moves the
    /// track's `lap`, moved onto the track from `start`.
    fn laid(
        &self,
        frame: SourceFrame,
        start: Vec3,
        lap: Vec3,
        play: usize,
        played: f64,
    ) -> SourceFrame {
        let ground = self.at(played);
        let mut pos = start + Vec3::new(lap.x, 0.0, lap.z) * play as f32 + ground;
        pos.y += frame.pos.y - start.y;
        SourceFrame {
            pos,
            vel: self.velocity(played) + Vec3::Y * frame.vel.y,
            terrain: ground.y,
            ..frame
        }
    }
}

/// The frame of `frames`, ordered by time, that `t` falls in, at `t` and with the player where
/// its path is then: straight between that frame's position and the next one's, as the engine
/// moves it over the frame. Before the first frame, the first.
fn on_path(frames: &[SourceFrame], t: f64) -> SourceFrame {
    let i = frames.partition_point(|f| f.t <= t);
    let mut frame = frames[i.max(1) - 1].clone();
    if let (Some(from), Some(to)) = (i.checked_sub(1).map(|i| &frames[i]), frames.get(i)) {
        let share = ((t - from.t) / (to.t - from.t)) as f32;
        // exact along an axis it does not move on, unlike `Vec3::lerp`
        frame.pos = from.pos + (to.pos - from.pos) * share;
        frame.terrain = from.terrain.lerp(to.terrain, share);
        frame.ground = from.ground.zip(to.ground).map(|(a, b)| a + (b - a) * share);
    }
    frame.t = t;
    frame
}

/// What the script asks of the body for one frame.
#[derive(Clone, Copy, Default)]
struct Input {
    /// The horizontal velocity the ground accelerates toward.
    want: Vec3,
    /// The jump key is down.
    jump: bool,
    /// Under the movement scene, which alone has the air jump and the glider.
    scene: bool,
    /// The velocity of the moving ground the player stands on; `None` off one. The ground carries
    /// the player only while it stands on it.
    carrier: Option<Vec3>,
    /// On the ground, the player moves as the movement scene moves it under its keys, each axis on
    /// its own ([`Axes`]). Off, its velocity changes at `GROUND_ACCEL`, turns and stops included.
    keyed: bool,
    /// The engine moves the player at this velocity across the ground, whatever the keys ask
    /// ([`Moved`]).
    moved: Option<Vec3>,
    /// The gait the keys ask of the movement scene, which plays its locomotion for it
    /// ([`Locomotion`]); read only for a key script's player under the scene.
    gait: Gait,
}

/// What the player's clip shows of its flight.
#[derive(Clone, Copy, PartialEq)]
enum Air {
    Ground,
    Rise,
    Fall,
    DoubleJump,
    GlideOpen,
    Gliding,
    GlideClose,
}

/// The glider, as the scene's prop goes through its states.
#[derive(Clone, Copy, PartialEq)]
enum Glider {
    Closed,
    Opening,
    Gliding,
    Closing,
}

/// The air jump of a flight: it holds the height until its launch.
#[derive(Clone, Copy, PartialEq)]
enum AirJump {
    None,
    Holds { until: f64 },
    Launched,
}

/// A frame of [`Flight`].
#[derive(Default)]
struct Flown {
    /// How far the player rose, metres.
    rise: f32,
    /// A jump took off from the ground.
    took_off: bool,
    /// The air jump launched.
    air_launch: bool,
}

/// The player's vertical motion as the movement scene steps it once a frame
/// (`movement-scene/src/vertical.ts`, `vstep`, `ownMove` and `glideMove`), on the rig's flat ground:
/// no slope, no edge to walk off, no push, and no fall long enough to stun or to reach the scene's
/// speed limit.
struct Flight {
    /// The vertical speed, m/s, up.
    speed: f32,
    /// The jumps since the ground.
    jumps: u32,
    /// The jump key was down on the last frame.
    held: bool,
    /// The latest press of the jump key that has not jumped yet.
    press: f64,
    /// The press of the latest jump.
    jumped: f64,
    air_jump: AirJump,
    air_press: f64,
    glider: Glider,
    /// When the glider came to that state, and when it last closed.
    glider_since: f64,
    glider_closed: f64,
    /// A press asked for the glider, and is still held.
    glide_wanted: bool,
    /// The player was in the air on the last frame.
    aloft: bool,
}

impl Default for Flight {
    fn default() -> Self {
        Self {
            speed: 0.0,
            jumps: 0,
            held: false,
            press: NEVER,
            jumped: NEVER,
            air_jump: AirJump::None,
            air_press: NEVER,
            glider: Glider::Closed,
            glider_since: NEVER,
            glider_closed: NEVER,
            glide_wanted: false,
            aloft: false,
        }
    }
}

impl Flight {
    /// The speed of a jump launched for `height`.
    fn launch(height: f32) -> f32 {
        (2.0 * height * JUMP_RISE_DECEL).sqrt()
    }

    /// The frame of `dt` seconds from `t` with the jump key down or not (`held`), of a player
    /// `height` metres above the ground, or standing on it (`None`). A jump off the ground is
    /// launched for `jump_height`; `scene` gives the air jump and the glider.
    fn step(
        &mut self,
        t: f64,
        dt: f32,
        held: bool,
        scene: bool,
        height: Option<f32>,
        jump_height: f32,
    ) -> Flown {
        let grounded = height.is_none();
        let height = height.unwrap_or(0.0);
        let mut flown = Flown::default();
        if held && !self.held {
            self.press = t;
        }
        self.held = held;
        let touchdown = grounded && self.aloft;
        self.aloft = !grounded;
        if grounded {
            self.jumps = 0;
            self.air_jump = AirJump::None;
        }

        let mut hovers = false;
        if let AirJump::Holds { until } = self.air_jump {
            hovers = t < until - EPS;
            if hovers {
                self.speed = 0.0;
            } else {
                self.speed = Self::launch(DOUBLE_JUMP_HEIGHT);
                self.air_jump = AirJump::Launched;
                flown.air_launch = true;
            }
        }
        if !hovers {
            let since = t - self.press;
            if since.abs() < EPS || (self.speed <= 0.0 && since <= JUMP_BUFFER_TIME + EPS) {
                if grounded {
                    self.speed = Self::launch(jump_height);
                    self.jumps = 1;
                    self.press = NEVER;
                    self.jumped = t;
                    flown.took_off = true;
                } else if scene
                    && self.jumps <= AIR_JUMP_COUNT
                    && t - self.jumped >= AIR_JUMP_COOLDOWN - EPS
                    && height > 0.0
                {
                    // the fall goes on over the press's own frame, and the hover starts on the next
                    self.jumps += 1;
                    self.press = NEVER;
                    self.jumped = t;
                    self.air_press = t;
                    self.air_jump = AirJump::Holds {
                        until: t + f64::from(dt) + AIR_JUMP_HOVER_TIME,
                    };
                }
            }
        }

        let gliding = self.glide(t, held, touchdown, !grounded && scene, height);
        flown.rise = if hovers || (grounded && !flown.took_off) {
            0.0
        } else if gliding {
            self.sink(dt)
        } else {
            let slow = if held {
                self.jumped + JUMP_HOLD_TIME - t
            } else {
                0.0
            };
            self.rise_and_fall(slow as f32, dt)
        };
        flown
    }

    /// The glider over the frame from `t`; true while it carries the player. A press after the air
    /// jump asks for it while the key stays down. Once it starts opening it opens fully, the fall
    /// going on meanwhile, and closes on the release or near the ground.
    fn glide(&mut self, t: f64, held: bool, touchdown: bool, airborne: bool, height: f32) -> bool {
        let can = airborne && self.jumps > AIR_JUMP_COUNT && height > GLIDE_MIN_GROUND_DISTANCE;
        let since = t - self.glider_since;
        if self.glider == Glider::Opening && since >= GLIDE_OPEN_TIME - EPS {
            self.glider = Glider::Gliding;
            self.glider_since = t;
        } else if self.glider == Glider::Closing && since >= GLIDE_CLOSE_TIME - EPS {
            self.glider = Glider::Closed;
            self.glider_since = t;
            self.glider_closed = t;
        }
        self.glide_wanted = (self.glide_wanted || (can && (t - self.press).abs() < EPS)) && held;
        let ready = self.glider == Glider::Closed
            && t - self.jumped >= JUMP_TO_GLIDE_TIME - EPS
            && t - self.glider_closed >= GLIDE_COOLDOWN - EPS;
        if self.glide_wanted && can && ready {
            self.glider = Glider::Opening;
            self.glider_since = t;
        } else if self.glider == Glider::Gliding {
            if held && (can || touchdown) {
                return true;
            }
            // one that has just opened stays open for this frame
            if self.glider_since < t {
                self.glider = Glider::Closing;
                self.glider_since = t;
            }
        }
        false
    }

    /// The rise and the fall over `dt` seconds, at the held key's share of the slowdown for the
    /// first `slow` of them; returns how far the player rose.
    fn rise_and_fall(&mut self, slow: f32, dt: f32) -> f32 {
        let (mut rise, mut at) = (0.0, 0.0);
        while at < dt {
            let (scale, end) = if at < slow {
                (JUMP_HOLD_SCALE, slow.min(dt))
            } else {
                (1.0, dt)
            };
            let rising = self.speed > 0.0;
            let decel = scale * if rising { JUMP_RISE_DECEL } else { GRAVITY };
            let secs = end - at;
            if rising && self.speed <= decel * secs {
                // the apex comes first
                let apex = self.speed / decel;
                rise += self.speed * apex / 2.0;
                self.speed = 0.0;
                at += apex;
            } else {
                rise += (self.speed - decel * secs / 2.0) * secs;
                self.speed -= decel * secs;
                at = end;
            }
        }
        rise
    }

    /// The glide over `dt` seconds: the speed settles at the sink speed, with the time constant at
    /// which gravity would; returns how far the player rose.
    fn sink(&mut self, dt: f32) -> f32 {
        let settle = GLIDE_FALL_SPEED / GRAVITY;
        let over = self.speed + GLIDE_FALL_SPEED;
        let left = (-dt / settle).exp();
        self.speed = over * left - GLIDE_FALL_SPEED;
        over * settle * (1.0 - left) - GLIDE_FALL_SPEED * dt
    }

    /// What the clip shows at the end of the frame from `t`.
    fn shows(&self, t: f64) -> Air {
        match self.glider {
            Glider::Opening => Air::GlideOpen,
            Glider::Gliding => Air::Gliding,
            Glider::Closing => Air::GlideClose,
            Glider::Closed if self.air_jump != AirJump::None => {
                // the clip plays from the air jump's press, and the glider ends it
                if t - self.air_press < DOUBLE_JUMP_CLIP && self.glider_closed < self.air_press {
                    Air::DoubleJump
                } else {
                    Air::Fall
                }
            }
            Glider::Closed if self.speed > 0.0 => Air::Rise,
            Glider::Closed => Air::Fall,
        }
    }
}

/// `current` moved toward `target` by at most `step`.
fn move_towards(current: f32, target: f32, step: f32) -> f32 {
    current + (target - current).clamp(-step, step)
}

/// The player's speeds along the camera's axes, east and south with the camera facing north, as the
/// movement scene steps them (`movement-scene/src/horizontal.ts`, `step`): a held axis speeds up
/// toward the gait's speed and keeps its speed when its key flips sign, a released one stops at
/// once, and the two together are cut to the gait's speed. On the ground a key script's player moves
/// at them, so a reversal and a zigzag's turn keep the speed, and a turn from one axis to the other
/// starts from rest. In the air every player's velocity follows them at the air's acceleration,
/// less the air's drag.
#[derive(Default)]
struct Axes {
    speed: Vec2,
    /// The weight of the time keys have been held, 0 to 1.
    held: f32,
}

impl Axes {
    /// The velocity after `dt` seconds of keys that ask for `want`, of a player at `velocity`, on
    /// the ground or in the air.
    fn step(&mut self, want: Vec2, velocity: Vec2, grounded: bool, dt: f32) -> Vec2 {
        let gait = want.length();
        let before = self.held;
        let target = if gait > 0.0 { 1.0 } else { 0.0 };
        self.held = move_towards(before, target, dt / HORIZONTAL_ACCEL_TIME_GROUND);
        let mean = (before + self.held) / 2.0;
        let share =
            ((mean - ACCEL_CURVE_START) / (ACCEL_CURVE_END - ACCEL_CURVE_START)).clamp(0.0, 1.0);
        let curve = share * share * (3.0 - 2.0 * share);
        let (low, high) = if grounded {
            (GROUND_ACCEL, GROUND_MAX_ACCEL)
        } else {
            (AIR_ACCEL, AIR_MAX_ACCEL)
        };
        let accel = low + (high - low) * curve;
        let axis = |speed: f32, want: f32| {
            if want == 0.0 {
                0.0
            } else {
                move_towards(speed.abs().copysign(want), gait.copysign(want), accel * dt)
            }
        };
        self.speed = Vec2::new(axis(self.speed.x, want.x), axis(self.speed.y, want.y));
        let asked = self.speed.clamp_length_max(gait);
        if grounded {
            return asked;
        }
        let velocity = velocity / (1.0 + AIR_DRAG * velocity.length() * dt);
        velocity + (asked - velocity).clamp_length_max(accel * dt)
    }

    /// The velocity an air jump launches at with the keys at `want`, of a player at `velocity`: along
    /// the keys at the impulse or its own speed, whichever is higher, and none with no key held.
    fn launch(&mut self, want: Vec2, velocity: Vec2) -> Vec2 {
        self.speed = want.normalize_or_zero() * velocity.length().max(AIR_JUMP_IMPULSE);
        self.speed
    }
}

struct Body {
    pos: Vec3,
    /// The player's own velocity: the ground's carry is not in it.
    vel: Vec3,
    axes: Axes,
    flight: Flight,
    /// How far the moving ground has moved, while there is one.
    ground: Option<Vec3>,
    damped: Vec3,
    yaw: f32,
    grounded: bool,
    took_off: Option<f64>,
    landed_at: Option<f64>,
    locomotion: Locomotion,
}

impl Body {
    /// A body standing at `start`.
    fn at(start: Vec3) -> Self {
        Self {
            pos: start,
            vel: Vec3::ZERO,
            axes: Axes::default(),
            flight: Flight::default(),
            ground: None,
            damped: Vec3::ZERO,
            yaw: 0.0,
            grounded: true,
            took_off: None,
            landed_at: None,
            locomotion: Locomotion::default(),
        }
    }

    fn step(&mut self, t: f64, dt: f32, input: Input) -> SourceFrame {
        // vertical: jumps, the air jump and the glider. A sprint raises the jump by its share of the
        // full sprint's speed.
        let grounded = self.grounded;
        let sprint = if input.gait == Gait::Run {
            (self.vel.xz().length() / SCENE_SPRINT).min(1.0)
        } else {
            0.0
        };
        let gliding = self.flight.glider == Glider::Gliding;
        let flown = self.flight.step(
            t,
            dt,
            input.jump,
            input.scene,
            (!grounded).then_some(self.pos.y - START.y),
            JUMP_HEIGHT + (JUMP_HEIGHT_SPRINT - JUMP_HEIGHT) * sprint,
        );
        self.vel.y = flown.rise / dt;
        if flown.took_off {
            self.grounded = false;
            self.took_off = Some(t);
        }

        // the horizontal speed eases toward what the input asks
        let want = if gliding {
            input.want.normalize_or_zero() * GLIDE_HORIZONTAL_SPEED
        } else {
            input.want
        };
        let across = self.vel.xz();
        // the axes run whoever moves the player, so it goes on at their speed
        let mut moved = self.axes.step(want.xz(), across, grounded, dt);
        if flown.air_launch {
            moved = self.axes.launch(want.xz(), moved);
        }
        if let Some(velocity) = input.moved {
            moved = velocity.xz();
            self.axes.speed = moved;
        } else if grounded && !input.keyed {
            moved = across + (want.xz() - across).clamp_length_max(GROUND_ACCEL * dt);
        }
        self.vel.x = moved.x;
        self.vel.z = moved.y;
        // and the avatar turns toward it
        if want.length_squared() > 0.01 {
            let facing = (-want.x).atan2(-want.z);
            let turn = (facing - self.yaw + std::f32::consts::PI).rem_euclid(std::f32::consts::TAU)
                - std::f32::consts::PI;
            self.yaw += turn.clamp(-TURN_RATE * dt, TURN_RATE * dt);
        }

        let carry = match input.carrier {
            Some(carrier) if self.grounded => carrier,
            _ => Vec3::ZERO,
        };
        if let Some(carrier) = input.carrier {
            *self.ground.get_or_insert(Vec3::ZERO) += carrier * dt;
        }
        self.pos += (self.vel + carry) * dt;
        if !self.grounded && self.pos.y <= START.y && self.vel.y <= 0.0 {
            self.pos.y = START.y;
            self.vel.y = 0.0;
            self.flight.speed = 0.0;
            self.grounded = true;
            self.landed_at = Some(t);
        }
        let ratio = dt / VELOCITY_DAMPING_SECS;
        self.damped = self.vel * ratio + self.damped * (1.0 - ratio);

        let grounded = self.grounded;
        let air = if grounded {
            Air::Ground
        } else {
            self.flight.shows(t)
        };
        let motion = match air {
            Air::Rise => ClipMotion::Jump,
            Air::DoubleJump => ClipMotion::DoubleJump,
            Air::GlideOpen => ClipMotion::GlideOpening,
            Air::Gliding => ClipMotion::Gliding,
            Air::GlideClose => ClipMotion::GlideClosing,
            Air::Ground | Air::Fall => ClipMotion::None,
        };
        let landing = self.landed_at.is_some_and(|at| t - at < LANDING_TAIL);
        // a key script's player under the scene: its locomotion runs every frame, in the air too,
        // on the speed the frames up to this one gave the player
        let locomotion = (input.keyed && input.scene).then(|| {
            self.locomotion
                .step(input.gait, across.length(), dt, grounded)
        });
        let step = locomotion.as_ref().and_then(|played| played.step);
        let mut scene_speed = 1.0;
        let mut runs = false;
        let (clip, transition) = match air {
            Air::DoubleJump => (Clip::DoubleJump, 0.1),
            Air::GlideOpen | Air::Gliding | Air::GlideClose => (Clip::Glide, 0.1),
            Air::Rise | Air::Fall => (Clip::Air, 0.1),
            Air::Ground => match locomotion {
                Some(played) => {
                    scene_speed = played.speed;
                    runs = played.runs;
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
            jump_in_flight: !grounded,
            clip,
            transition,
            scene_clip: input.scene.then_some((clip, clip == Clip::Idle)),
            runs,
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
        self.replayed(times)
    }

    /// This scenario played on a live client's frame clock, its frames at the times `clock` gives
    /// (seconds from the start of the script, each later than the one before): the movement scene
    /// steps once a frame, by the frame's own length, with the keys held as the frame begins
    /// (`movement-scene/src/clock.ts`), and the engine moves the player by that length. A key the
    /// player presses or lets go between two frames takes effect on the next one, for all of it.
    /// The frames of a clock that drifts against the script's keys meet them at other moments in
    /// each run, so the runs end their legs at other points of the position grid, as many on one
    /// side of the exact frames' point as on the other. Its frames ([`Self::frames`]) stay exact:
    /// each holds the player where it stands on that clock's path at its time.
    pub fn on_clock(&self, clock: &[f64]) -> Self {
        assert!(
            clock.windows(2).all(|pair| pair[1] > pair[0]),
            "a clock's frames follow each other"
        );
        let times = (self.duration / self.period).round() as usize;
        let mut played = self.replayed(times);
        let mut body = Body::at(self.start);
        let mut before = None;
        let clocked: Vec<SourceFrame> = clock
            .iter()
            .map(|&t| {
                let dt = before.map_or(SOURCE_FRAME, |before| t - before);
                before = Some(t);
                // the script's own time: past the last play, the end of it
                let played = if t >= played.duration {
                    self.period
                } else {
                    t.rem_euclid(self.period)
                };
                body.step(t, dt as f32, (self.script)(played))
            })
            .collect();
        let clocked = match &self.track {
            Some(track) => track.lay_at(clocked, self.start, self.period, played.duration),
            None => clocked,
        };
        played.frames = (0..played.frames.len())
            .map(|i| on_path(&clocked, i as f64 * SOURCE_FRAME))
            .collect();
        played.clocked = clocked;
        played
    }

    fn replayed(&self, times: usize) -> Self {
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

    /// Run `script`, `period` seconds long, from `start`, `times` over on the exact frames.
    fn play(
        name: &'static str,
        start: Vec3,
        period: f64,
        times: usize,
        script: Arc<dyn Fn(f64) -> Input + Send + Sync>,
    ) -> Self {
        let mut body = Body::at(start);
        let per_play = (period / SOURCE_FRAME).round() as usize;
        let last = per_play * times;
        let frames = (0..=last)
            .map(|i| {
                // The script's own time: the last frame ends the last play, every other frame is
                // in the play it starts.
                let played = if i == last { per_play } else { i % per_play };
                let input = script(played as f64 * SOURCE_FRAME);
                body.step(i as f64 * SOURCE_FRAME, SOURCE_FRAME as f32, input)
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
            clocked: Vec::new(),
        }
    }

    /// The source's frame as its client renders it at `t`; past the script it stands as it ended.
    /// On a live client's frame clock the player moves by the frame's own length, so it stands on
    /// its path where `t` finds it, not where the exact frame would, and the movement scene's clip
    /// comes a frame ahead of the velocity it goes with ([`Self::clip_ahead`]).
    pub fn rendered(&self, t: f64) -> SourceFrame {
        if !self.clocked.is_empty() {
            // on its own clock: the frame `t` falls in, the player where its path is at `t`
            let i = self.clocked.partition_point(|f| f.t <= t).max(1) - 1;
            let mut frame = on_path(&self.clocked, t);
            Self::clip_ahead(&self.clocked, &mut frame, i);
            return frame;
        }
        let last = self.frames.len() - 1;
        let i = ((t / SOURCE_FRAME).round().max(0.0) as usize).min(last);
        let mut frame = self.frames[i].clone();
        frame.t = t;
        if self.live_frame_clock {
            Self::clip_ahead(&self.frames, &mut frame, i);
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

    /// Give `frame`, the client's of its frame `i` of `frames`, what the movement scene asks of its
    /// avatar with the frame after it: a client reads the velocity it sends from its player's
    /// motion a frame after the scene asked for it with the clip. A walk that stops then sends its
    /// Idle clip on its last moving frame, at the velocity it had, and rests with the next send of
    /// the pace. Out of standing the scene still names Idle on that frame, but over the start's own
    /// blend, so a start sends twice, a frame apart; the clips that follow end with that blend. A
    /// clip the blend comes to while the player moves on at its speed or faster goes with its own
    /// frame, so a live client's jog follows its walk after 300 ms; the walk and the rest the blend
    /// falls through once a jogger stands go a frame ahead. The clip of a fall, which the
    /// scene leaves only as the player lands, and the one-shots it plays off the locomotion stay on
    /// their frames.
    fn clip_ahead(frames: &[SourceFrame], frame: &mut SourceFrame, i: usize) {
        let last = frames.len() - 1;
        let next = &frames[(i + 1).min(last)];
        let strides =
            |frame: &SourceFrame| frame.clip != Clip::Air && frame.motion == ClipMotion::None;
        let idle = |frame: &SourceFrame| frame.scene_clip.is_some_and(|(_, idle)| idle);
        if !strides(frame) || !strides(next) {
            return;
        }
        let sets_out = idle(frame) && !idle(next);
        let climbs = !idle(frame)
            && !idle(next)
            && next.vel.length() >= frame.vel.length()
            && next.vel.length() > 0.0;
        if !sets_out && !climbs {
            frame.clip = next.clip;
            frame.scene_clip = next.scene_clip;
            frame.scene_speed = next.scene_speed;
            frame.runs = next.runs;
            frame.transition = next.transition;
        }
        if next.scene_clip.is_none() || idle(next) {
            return;
        }
        // how long ago the scene left standing, in its locomotion all along
        let since = frames[..=i]
            .iter()
            .rev()
            .take_while(|frame| strides(frame))
            .position(idle)
            .map_or(f32::INFINITY, |back| {
                (frames[i].t - frames[i - back].t) as f32
            });
        frame.transition = frame.transition.max(START_BLEND - since);
    }

    fn north_between(t: f64, start: f64, stop: f64, speed: f32) -> Vec3 {
        if (start..stop).contains(&t) {
            NORTH * speed
        } else {
            Vec3::ZERO
        }
    }

    /// Whether a tap of a key at `at` holds it down at `t`, for as long as the live drivers' taps.
    fn tapped(t: f64, at: f64) -> bool {
        (at..at + Self::tap()).contains(&t)
    }

    /// How long the live drivers hold a tapped key, seconds.
    pub fn tap() -> f64 {
        link_cases::spec()._tap_ms / 1000.0
    }

    /// A key script, `name`, played as `held` says, back to back from its start: nothing held
    /// between stretches and past the last. A direction key moves the player at the movement
    /// scene's sprint while `Run` is held, else at its walk while the walk is on, else at its jog;
    /// two together move it diagonally at that speed, as the movement scene cuts the move to the
    /// gait's. The player's velocity starts, turns and stops as the scene's ([`Axes`]); its body
    /// turns at a constant rate, where the scene's slows toward the heading. It plays under
    /// the movement scene, on a Pulse server that carries the scene's clips, as the live clients do: the scene's
    /// locomotion clip and its speed follow its movement blend ([`Locomotion`]), so its state
    /// keeps changing for a while after a stop. It renders on a live client's frame clock
    /// ([`Self::live_frame_clock`]). It starts where the live runner stands its player
    /// ([`PARCEL_MIDDLE`]).
    pub fn keys(name: &'static str, held: Vec<Held>) -> Self {
        Self::timed(name, held, Vec::new(), Vec::new())
    }

    /// A key script as [`Self::keys`] plays it, with the jump key tapped ([`Self::tap`]) at `jumps`,
    /// seconds from its start, and the stretches over which the engine moves the player (`moves`),
    /// at the jog's clip.
    pub fn timed(name: &'static str, held: Vec<Held>, jumps: Vec<f64>, moves: Vec<Moved>) -> Self {
        let duration = held.last().map_or(0.0, |h| h.to);
        // a tap is down from its time on, as a held key is, so a frame of a client's own clock
        // that comes before a press takes neither; the margin keeps an exact frame's time, a sum
        // of frames, on the moment it stands for
        let taps: Vec<_> = jumps
            .into_iter()
            .map(|at| at - TAP_MARGIN..at + Self::tap() - TAP_MARGIN)
            .collect();
        let script = move |t| {
            let tapped = taps.iter().any(|tap| tap.contains(&t));
            if let Some(moved) = moves.iter().find(|m| (m.from..m.to).contains(&t)) {
                return Input {
                    want: moved.vel,
                    moved: Some(moved.vel),
                    keyed: true,
                    scene: true,
                    jump: tapped,
                    gait: Gait::Jog,
                    ..Default::default()
                };
            }
            let Some(h) = held.iter().find(|h| (h.from..h.to).contains(&t)) else {
                return Input {
                    keyed: true,
                    scene: true,
                    jump: tapped,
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
                jump: tapped || h.keys.contains(&Key::Jump),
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
            jump: Self::tapped(t, 1.0),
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
            jump: Self::tapped(t, 1.5),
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

    /// S11: a jump and an air jump just past its apex, under the movement scene, which has the air jump.
    pub fn double_jump() -> Self {
        Self::record("S11 double jump, movement scene", 4.0, |t| Input {
            jump: Self::tapped(t, 1.0) || Self::tapped(t, 1.35),
            scene: true,
            ..Default::default()
        })
    }

    /// S12: under the movement scene, which has the glider: a jump, an air jump, the glider open
    /// north for 1.8 s, closed in the air, and the fall, at the times of the key script `glide`.
    pub fn glide() -> Self {
        Self::record("S12 glide closed in the air, movement scene", 6.0, |t| {
            Input {
                want: Self::north_between(t, 1.0, 4.5, GLIDE_HORIZONTAL_SPEED),
                jump: Self::tapped(t, 1.0) || Self::tapped(t, 1.35) || (1.95..3.75).contains(&t),
                scene: true,
                ..Default::default()
            }
        })
    }
}

#[cfg(test)]
mod tests {
    /// The parcel's middle is the scene runner's for parcel 20,40.
    #[test]
    fn the_parcels_middle_is_the_scene_runners() {
        assert_eq!(
            super::PARCEL_MIDDLE,
            scene_runner::parcel_to_vec3(bevy::math::IVec2::new(20, 40))
        );
    }

    use super::*;

    fn peak(s: &Scenario) -> f32 {
        s.frames.iter().map(|f| f.pos.y).fold(0.0, f32::max)
    }

    fn held(from: f64, to: f64, keys: &[Key]) -> Held {
        Held {
            from,
            to,
            keys: keys.to_vec(),
            walk: false,
        }
    }

    /// the frames in the air, and their time
    fn airborne(s: &Scenario) -> (&[SourceFrame], f64) {
        let off = s.frames.iter().position(|f| !f.grounded).unwrap();
        let on = s.frames[off..].iter().position(|f| f.grounded).unwrap();
        (&s.frames[off..off + on], on as f64 * SOURCE_FRAME)
    }

    /// a tapped jump rises past the metre it is launched for, as the scene slows it half as much
    /// while the key is down, and one held through the rise reaches two; the sprint's is launched
    /// for half a metre more. The heights and the times are those of the scene's own model stepped
    /// at 60 frames a second
    #[test]
    fn a_jump_flies_as_high_and_as_long_as_the_movement_scenes() {
        let s = Scenario::jump_standing();
        assert!((peak(&s) - 1.34).abs() < 0.02, "a tap rises {}", peak(&s));
        let secs = airborne(&s).1;
        assert!((secs - 0.78).abs() < 0.02, "a tap flies {secs} s");
        assert!(s.frames.last().unwrap().grounded);
        assert!(s.frames.iter().any(|f| f.clip == Clip::Air));
        assert_eq!(s.frames.last().unwrap().clip, Clip::Idle);

        let jump = |keys: &[Key]| {
            let mut jumping = keys.to_vec();
            jumping.push(Key::Jump);
            Scenario::keys(
                "a held jump",
                vec![
                    held(0.0, 1.0, keys),
                    held(1.0, 1.6, &jumping),
                    held(1.6, 4.0, &[]),
                ],
            )
        };
        let standing = jump(&[]);
        assert!((peak(&standing) - 2.0).abs() < 0.02, "{}", peak(&standing));
        let sprint = jump(&[Key::Run, Key::Forward]);
        assert!(peak(&sprint) > 2.8, "{}", peak(&sprint));
        // the sprint key raises a jump by the speed it is taken at
        let still = jump(&[Key::Run]);
        assert_eq!(peak(&still), peak(&standing));
    }

    /// an air jump starts no sooner than 0.32 s after the jump's press, holds the height for 0.2 s,
    /// then launches at 8 m/s along the keys whatever the speed was, or straight up with none held
    #[test]
    fn an_air_jump_hovers_and_launches_as_the_movement_scenes() {
        let play = |keys: &[Key], again: f64| {
            Scenario::timed(
                "an air jump",
                vec![held(0.0, 1.0, &[Key::Forward]), held(1.0, 4.0, keys)],
                vec![1.0, 1.0 + again],
                Vec::new(),
            )
        };
        let level = |s: &Scenario| {
            airborne(s)
                .0
                .iter()
                .filter(|f| f.vel.y == 0.0)
                .map(|f| f.t)
                .collect::<Vec<_>>()
        };
        let s = play(&[Key::Left], 0.35);
        let hover = level(&s);
        assert_eq!(hover.len(), 12, "{hover:?}");
        let launch = s
            .frames
            .iter()
            .find(|f| f.t > hover[11] && f.vel.y > 10.0)
            .unwrap();
        assert!((launch.t - 1.0 - 0.35 - 0.2).abs() < 0.03, "{}", launch.t);
        assert!((launch.vel.xz() - Vec2::new(-8.0, 0.0)).length() < 1e-3);
        assert!(launch.pos.y > 1.0);

        // a press too early waits for the cooldown, and starts then if it is recent enough
        let early = level(&play(&[], 0.22));
        assert!((early[0] - 1.0 - 0.32).abs() < 0.04, "{early:?}");
        assert!(level(&play(&[], 0.12)).is_empty());
        let still = play(&[], 0.35);
        let up = &still.frames[(1.7 / SOURCE_FRAME) as usize];
        assert!(up.vel.y > 0.0 && up.vel.xz() == Vec2::ZERO, "{up:?}");
    }

    /// the glider opens 0.52 s after the air jump's press at the soonest, and carries the player
    /// only once it is open: until then the player falls on
    #[test]
    fn the_glider_opens_when_the_movement_scenes_does() {
        let play = |press: f64| {
            Scenario::timed(
                "a glide",
                vec![
                    held(0.0, press, &[Key::Forward]),
                    held(press, 4.0, &[Key::Forward, Key::Jump]),
                    held(4.0, 6.0, &[]),
                ],
                vec![1.0, 1.35],
                Vec::new(),
            )
        };
        let from = |s: &Scenario, motion| s.frames.iter().find(|f| f.motion == motion).unwrap().t;
        for (press, opens) in [(1.5, 1.87), (2.0, 2.0)] {
            let s = play(press);
            let opening = from(&s, ClipMotion::GlideOpening);
            assert!((opening - opens).abs() < 0.03, "{press}: {opening}");
            let gliding = from(&s, ClipMotion::Gliding);
            assert!(
                (gliding - opening - 0.36).abs() < 0.03,
                "{press}: {gliding}"
            );
        }
        let s = play(2.0);
        let at = |t: f64| &s.frames[(t / SOURCE_FRAME).round() as usize];
        assert!(at(2.3).vel.y < -3.0, "{:?}", at(2.3));
        assert!((at(3.2).vel - Vec3::new(0.0, -1.0, -6.0)).length() < 0.01);
    }

    /// in the air the velocity follows the keys at 15 to 20 m/s², less the drag, where on the
    /// ground a released key stops the player in one frame
    #[test]
    fn a_player_in_the_air_keeps_its_way() {
        let s = Scenario::timed(
            "a jump off a jog, let go",
            vec![held(0.0, 1.0, &[Key::Forward]), held(1.0, 3.0, &[])],
            vec![1.0 - 2.0 * SOURCE_FRAME],
            Vec::new(),
        );
        let off = s.frames.iter().position(|f| !f.grounded).unwrap();
        let speed = |i: usize| s.frames[off + i].vel.xz().length();
        assert!((speed(1) - SCENE_JOG).abs() < 0.01, "{}", speed(1));
        let slowed = |i: usize| (speed(i) - speed(i + 1)) / SOURCE_FRAME as f32;
        assert!((30.0..33.0).contains(&slowed(2)), "{} m/s²", slowed(2));
        assert!((15.0..20.0).contains(&slowed(18)), "{} m/s²", slowed(18));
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

    /// a key script's player turns as the movement scene turns it: from one axis to the other it
    /// starts from rest and is back at 8 m/s in a third of a second; a reversal and a zigzag's
    /// turn take one frame at full speed; a second axis pressed beside the first swings the way
    /// round at full speed. A scenario still turns at the ground's acceleration
    #[test]
    fn a_key_scripts_player_turns_as_the_movement_scene_turns_it() {
        let s = Scenario::keys(
            "a quarter turn, a reversal and a zigzag",
            vec![
                held(0.0, 1.0, &[Key::Forward]),
                held(1.0, 2.0, &[Key::Right]),
                held(2.0, 3.0, &[Key::Left]),
                held(3.0, 4.0, &[Key::Left, Key::Forward]),
                held(4.0, 5.0, &[Key::Right, Key::Forward]),
            ],
        );
        let near = |t: f64, want: Vec3| {
            let vel = s.frames[(t / SOURCE_FRAME).round() as usize].vel;
            assert!((vel - want).length() < 1e-3, "{t} s: {vel}, not {want}");
        };
        // one frame at the full acceleration
        let dv = GROUND_MAX_ACCEL * SOURCE_FRAME as f32;
        let last = 1.0 - SOURCE_FRAME;
        near(last, NORTH * SCENE_JOG);
        near(1.0, Vec3::X * dv);
        near(1.0 + 0.3, Vec3::X * dv * 19.0);
        near(1.0 + 0.32, Vec3::X * SCENE_JOG);
        near(1.0 + last, Vec3::X * SCENE_JOG);
        near(2.0, Vec3::NEG_X * SCENE_JOG);
        near(3.0, Vec3::new(-SCENE_JOG, 0.0, -dv).normalize() * SCENE_JOG);
        let diagonal = SCENE_JOG * std::f32::consts::FRAC_1_SQRT_2;
        near(3.0 + last, Vec3::new(-diagonal, 0.0, -diagonal));
        near(4.0, Vec3::new(diagonal, 0.0, -diagonal));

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

    #[test]
    fn a_stopped_players_gait_phase_moves_on_at_idles_rate() {
        // half-way through the blend's ease back from the walk
        let mut locomotion = Locomotion {
            clip: Gait::Idle.index(),
            blend: 0.5,
            phase: 0.2,
            ..Default::default()
        };
        locomotion.step(Gait::Idle, 0.0, 1.0 / 60.0, true);
        let moved = locomotion.phase - 0.2;
        assert!(
            (moved - 1.0 / 60.0 / LOCOMOTION_LENGTHS[0]).abs() < 1e-5,
            "{moved}"
        );
    }

    /// the rig's flight and locomotion copy these of the movement scene's numbers, which its file of
    /// constants does not hold or which leave the rig nothing to model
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
        const BLEND: &str = include_str!(concat!(
            env!("DCL_ONE_ROOT"),
            "/rendering/bevy-explorer/source/movement-scene/src/start-blend.ts"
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
            // a released axis stops at once
            (CONSTANTS, "const HORIZONTAL_DAMP_TIME_GROUND = 0;".into()),
            // an air jump holds the height still
            (CONSTANTS, "const AIR_JUMP_HOVER_SPEED = 0;".into()),
            // the air jump's clip
            (ANIMATOR, "[DOUBLE_JUMP('Base')]: once(s(41)),".into()),
            (ANIMATOR, "timeScale: 0.7 }))),".into()),
            (
                ANIMATOR,
                "tr('Down', [AIRBORNE], 0.1, true, { exitTime: 0.778, interruption: SRC }),".into(),
            ),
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
            (BLEND, format!("START_BLEND_SECONDS = {START_BLEND}")),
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

    /// A step sounds as the scene hears of it, a frame after the jog puts the foot down.
    #[test]
    fn a_step_sounds_a_frame_after_the_foot_lands() {
        let (mut legs, dt) = (Locomotion::default(), SOURCE_FRAME as f32);
        let marks = STEP_MARKS[Gait::Jog.index() - 1]
            .map(|frame| frame / 60.0 / LOCOMOTION_LENGTHS[Gait::Jog.index()]);
        let (mut landed, mut sounded) = (Vec::new(), Vec::new());
        for i in 0..300 {
            let (before, clip) = (legs.phase, legs.clip);
            let step = legs.step(Gait::Jog, JOG_CLIP_SPEED, dt, true).step;
            let jogs = clip == Gait::Jog.index() && legs.clip == clip;
            if jogs
                && marks.iter().any(|m| {
                    (legs.phase - m).rem_euclid(1.0) < (legs.phase - before).rem_euclid(1.0)
                })
            {
                landed.push(i);
            }
            sounded.extend(step.map(|_| i));
        }
        let steady = |frames: &[i32]| -> Vec<i32> {
            frames
                .iter()
                .copied()
                .filter(|i| (100..280).contains(i))
                .collect()
        };
        let heard: Vec<i32> = landed.iter().map(|i| i + 1).collect();
        assert!(steady(&heard).len() > 6, "{landed:?}");
        assert_eq!(steady(&sounded), steady(&heard));
    }

    /// the engine has no air jump: without the movement scene a second press in the air does
    /// nothing, and the move kind the sender reads then names no air jump or glide
    #[test]
    fn without_the_scene_there_is_no_air_jump() {
        let s = Scenario::record("air jump without the scene", 4.0, |t| Input {
            jump: Scenario::tapped(t, 1.0) || Scenario::tapped(t, 1.35),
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
