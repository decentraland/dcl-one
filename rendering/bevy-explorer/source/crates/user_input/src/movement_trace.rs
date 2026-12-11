//! MEASUREMENT ONLY (camera measurement build, not for merge): the movement recorder with the
//! player camera's state in each frame. Velocities come from the engine's last movement step
//! (`LastMovementStep`); `landed` is `grounded`, as this branch keeps no contact height apart from
//! the ground's. Each frame's `extra.anim` and `extra.anim_state` hold the player's own animation,
//! in the layout the Unity recorder and the offline replay of its animator controller write
//! ([`anim_json`]). Each frame's `extra.cam` holds the camera as its systems left it this frame
//! ([`cam_json`]), and `in.look` the mouse motion the camera took ([`LookTaken`]), right and up
//! positive as Unity's `Mouse.delta` reports it.
//!
//! `/movement_trace`: plays a scripted keyboard scenario on the player and records its movement
//! frame by frame, to compare locomotion across clients, frame rates and builds.
//!
//! A run places the player at a spawn point in the scene it stands in, as an SDK `movePlayerTo`
//! with a facing does, and waits until the player has stood still, grounded and in place, for the
//! scenario's `settle` seconds. The next frame is t = 0. With `--start placed` it waits only the
//! `settle` seconds from the placement and then the first frame the player rests on something
//! (ground, or a slope too steep to stand on), wherever it is, so a run can start on a ledge edge
//! or a steep slope the player slides off. From t = 0 the
//! scenario's keys are pressed by frame time and each frame is recorded until `duration`.
//!
//! The keys enter as window keyboard events ahead of Bevy's input systems, the way the window
//! delivers a real key: bindings, input priorities, the scenes' input events and the movement
//! scene all see what a keyboard would give them. Only the browser's or operating system's key
//! delivery is skipped. With `--input external` nothing is pressed: t = 0 is the first frame with
//! movement input, so a driver's real keys can be recorded on the same timeline.
//!
//! The camera's yaw is held at the scenario's `camera_yaw`, or follows the scenario's camera
//! track by frame time. With `--camera free` nothing holds it: whoever plays turns it, and each
//! frame records the camera's aim, so a free play can be replayed as a scenario with a camera
//! track. A scenario's look track (`look`) moves the mouse instead: from t = 0 nothing holds the
//! yaw, and each frame's mouse motion enters as a window's `MouseMotion` ahead of the input
//! manager (its `dy` negated, since the track counts up positive and a window down positive), which hands it to the camera as it would a real mouse's, through the camera's gain and
//! easing. While a run has a look track it holds the camera's cursor lock, as a player holding
//! the right button does, since the camera takes the mouse only then.
//!
//! The trace is JSON Lines: a header, one line per frame, a footer (see [`Run::finish`]). A long
//! run can hand its lines out while it records (`drain`), so it keeps only the frames since.
//! Positions are the SDK's, relative to the scene's base parcel; yaw is degrees clockwise from
//! north, in (-180, 180].

use std::f32::consts::FRAC_1_SQRT_2;

use avatar::animate::AvatarAnimPlayer;
use bevy::{
    animation::graph::AnimationNodeType,
    diagnostic::FrameCount,
    input::{
        keyboard::{Key, KeyboardInput, NativeKey},
        mouse::MouseMotion,
        ButtonState, InputSystem,
    },
    platform::collections::HashMap,
    prelude::*,
    time::TimeUpdateStrategy,
    window::PrimaryWindow,
};
use bevy_console::ConsoleCommand;
use common::{
    inputs::{Action, CommonInputAction, InputIdentifier, InputMap},
    rpc::{RpcCall, RpcCallEvent},
    sets::{PostUpdateSets, SceneSets},
    structs::{
        AppConfig, AvatarDynamicState, CameraOverride, CameraSmoothing, CameraView,
        CameraZoomLevel, Clips, ConfigField, ConfigValue, CurrentRealm, CursorLocks, PrimaryCamera,
        PrimaryUser, SceneDrivenAnim, Version, CAMERA_CURSOR_LOCK,
    },
};
use console::{AddDebugSection, DebugSection, DoAddConsoleCommand};
use dcl_component::proto_components::common::Vector3;
use input_manager::{InputManager, InputPriority};
use scene_runner::{
    initialize_scene::PARCEL_SIZE, renderer_context::RendererSceneContext,
    update_scene::pointer_lock::update_pointer_lock, ContainingScene, OutOfWorld, SceneEntity,
};
use serde::Deserialize;

use crate::{
    avatar_movement::{ActivePlayerComponent, AvatarMovement, LastMovementStep},
    camera::update_camera,
    camera_collision::CameraCollisionState,
    camera_zoom::CameraZoom,
};

/// The trace format this module writes, and the scenario format without a camera track.
pub const FORMAT: u32 = 1;
/// The scenario format that may carry a camera track and last up to [`MAX_TRACK_DURATION`]. A
/// client that reads only format 1 refuses it instead of holding the camera still.
pub const CAMERA_TRACK_FORMAT: u32 = 2;
/// The longest a format 1 scenario runs (s).
const MAX_DURATION: f64 = 120.0;
/// The longest a format 2 scenario runs (s): an hour of free play, handed out with `drain`.
const MAX_TRACK_DURATION: f64 = 3600.0;
/// A frame within this much before an event's time reaches it, so an event on a frame boundary
/// (2.0 s at 60 fps) does not move between frames on rounding.
const EVENT_EPSILON: f64 = 1e-4;
/// A frame counts as dropped when it took longer than this many target frame intervals.
const DROPPED_FRAME_FACTOR: f64 = 1.5;
/// Still means slower than this, horizontally (m/s).
const STILL_SPEED: f32 = 1e-3;
/// In place means within this of the spawn point, horizontally (m), ...
const SPAWN_TOLERANCE: f32 = 0.02;
/// ... and facing within this of the spawn yaw (degrees).
const SPAWN_YAW_TOLERANCE: f64 = 1.0;
/// Placed again when still but not in place for this long after a placement (s).
const RESPAWN_AFTER: f64 = 1.0;
const MAX_SPAWNS: u32 = 5;
/// Gives up settling, or waiting for external input, after this long (s).
const WAIT_LIMIT: f64 = 30.0;
/// With `--start placed`, starts anyway when the player is still in the air this long after the
/// scenario's `settle` (s).
const GROUNDED_WAIT: f64 = 5.0;
/// The header's `extra.anim_source`: what wrote the frames' `extra.anim`. The offline replay of
/// the Unity animator controller writes the same keys with a source starting `sim:`.
const ANIM_SOURCE: &str = "capture: the player's animation player after the frame's animation";
/// A clip that runs once and has ended holds its phase here, below 1, as the Unity recorder does.
const ENDED_PHASE: f64 = 0.9999;

pub struct MovementTracePlugin;

impl Plugin for MovementTracePlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<MovementTrace>()
            .init_resource::<LookTaken>()
            .add_console_command::<MovementTraceCommand, _>(movement_trace_command)
            .add_systems(PreUpdate, press_scenario_keys.before(InputSystem))
            .add_systems(
                Update,
                (
                    read_consumed_input,
                    hold_camera_lock
                        .after(update_pointer_lock)
                        .before(update_camera),
                    drive_camera.after(update_camera),
                )
                    .in_set(SceneSets::Input),
            )
            .add_systems(
                PostUpdate,
                record_frame
                    .after(PostUpdateSets::CameraUpdate)
                    .before(PostUpdateSets::InverseKinematics),
            )
            .add_debug_section(DebugSection {
                title: "Movement trace",
                query: "/movement_trace status",
                fields: &[
                    ("Phase", "phase"),
                    ("Scenario", "scenario"),
                    ("Time (s)", "t"),
                    ("Frames", "frames"),
                    ("Dropped frames", "dropped"),
                    ("Input mismatch frames", "inputMismatchFrames"),
                    ("Error", "error"),
                ],
                actions: &[
                    ("Finish", "/movement_trace finish"),
                    ("Stop", "/movement_trace stop"),
                ],
                inputs: &[],
            });
    }
}

// --- scenario ---

/// A scripted input: a step function of key states over time, from t = 0 to `duration`.
#[derive(Deserialize, Clone, Debug, PartialEq)]
pub struct Scenario {
    pub format: u32,
    pub id: String,
    #[serde(default)]
    pub seed: i64,
    /// The frame rate to run at, unless the run gives its own
    pub fps: u32,
    /// The camera's yaw for the whole run, without a camera track; movement keys are
    /// camera-relative
    #[serde(default)]
    pub camera_yaw: f64,
    /// Format 2: the camera's yaw (and pitch) by time, interpolated between samples and held
    /// before the first and after the last
    #[serde(default)]
    pub camera: Vec<CameraSample>,
    /// Format 2: the mouse's motion by time, as segments of constant speed; no camera track
    /// with it
    #[serde(default)]
    pub look: Vec<LookSegment>,
    /// Seconds still before t = 0
    #[serde(default = "default_settle")]
    pub settle: f64,
    /// Seconds recorded from t = 0
    pub duration: f64,
    /// Each event's keys hold until the next event's time
    pub events: Vec<ScenarioEvent>,
}

fn default_settle() -> f64 {
    1.0
}

#[derive(Deserialize, Clone, Copy, Debug, PartialEq, Default)]
pub struct ScenarioEvent {
    pub t: f64,
    #[serde(default)]
    pub fwd: i8,
    #[serde(default)]
    pub right: i8,
    #[serde(default)]
    pub walk: bool,
    #[serde(default)]
    pub sprint: bool,
    #[serde(default)]
    pub jump: bool,
}

/// A camera track sample: `yaw` in the SDK convention (degrees clockwise from north) and `pitch`
/// in degrees, positive looking up. Pitch is on every sample of a track or on none.
#[derive(Deserialize, Clone, Copy, Debug, PartialEq, Default)]
pub struct CameraSample {
    pub t: f64,
    pub yaw: f64,
    #[serde(default)]
    pub pitch: Option<f64>,
}

/// A segment of a look track: from `t0` to `t1` (s) the mouse moves `dx_per_s` and `dy_per_s`
/// pointer units a second, right and up positive, as Unity's `Mouse.delta` reports a mouse's
/// motion; a window reports down positive, so the recorder negates `dy` as it feeds the window
/// ([`flip_dy`]).
#[derive(Deserialize, Clone, Copy, Debug, PartialEq, Default)]
pub struct LookSegment {
    pub t0: f64,
    pub t1: f64,
    #[serde(default)]
    pub dx_per_s: f64,
    #[serde(default)]
    pub dy_per_s: f64,
}

/// The camera's pose at a moment: SDK yaw in (-180, 180] and, when the track has it, pitch.
#[derive(Clone, Copy, Debug, PartialEq, Default)]
pub struct CameraPose {
    pub yaw: f64,
    pub pitch: Option<f64>,
}

/// The keys held at a moment: `fwd` W (1) or S (-1), `right` D (1) or A (-1), the walk and
/// sprint modifiers and the jump key.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub struct InputStep {
    pub fwd: i8,
    pub right: i8,
    pub walk: bool,
    pub sprint: bool,
    pub jump: bool,
}

impl InputStep {
    /// The gait these keys ask for: sprint wins over walk, and neither moves without a direction.
    pub fn gait(&self) -> Gait {
        Gait::of(self.fwd != 0 || self.right != 0, self.walk, self.sprint)
    }
}

impl From<&ScenarioEvent> for InputStep {
    fn from(event: &ScenarioEvent) -> Self {
        Self {
            fwd: event.fwd,
            right: event.right,
            walk: event.walk,
            sprint: event.sprint,
            jump: event.jump,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum Gait {
    #[default]
    Idle,
    Walk,
    Jog,
    Run,
}

impl Gait {
    fn of(moving: bool, walk: bool, sprint: bool) -> Self {
        match (moving, sprint, walk) {
            (false, _, _) => Gait::Idle,
            (true, true, _) => Gait::Run,
            (true, false, true) => Gait::Walk,
            (true, false, false) => Gait::Jog,
        }
    }

    fn name(&self) -> &'static str {
        match self {
            Gait::Idle => "idle",
            Gait::Walk => "walk",
            Gait::Jog => "jog",
            Gait::Run => "run",
        }
    }
}

impl Scenario {
    pub fn parse(json: &str) -> Result<Self, String> {
        let scenario: Scenario =
            serde_json::from_str(json).map_err(|e| format!("not a scenario: {e}"))?;
        scenario.validate()?;
        Ok(scenario)
    }

    fn validate(&self) -> Result<(), String> {
        let max_duration = match self.format {
            FORMAT => MAX_DURATION,
            CAMERA_TRACK_FORMAT => MAX_TRACK_DURATION,
            other => {
                return Err(format!(
                    "scenario format {other} is not {FORMAT} or {CAMERA_TRACK_FORMAT}"
                ))
            }
        };
        if self.id.is_empty()
            || !self
                .id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        {
            return Err("the id must be letters, digits, '.', '_' or '-'".into());
        }
        if !(1..=1000).contains(&self.fps) {
            return Err(format!("fps {} is outside 1..=1000", self.fps));
        }
        if !(self.duration > 0.0 && self.duration <= max_duration) {
            return Err(format!(
                "duration {} is outside (0, {max_duration}] for format {}",
                self.duration, self.format
            ));
        }
        if !(0.0..=30.0).contains(&self.settle) {
            return Err(format!("settle {} is outside [0, 30]", self.settle));
        }
        if !self.camera_yaw.is_finite() {
            return Err("camera_yaw is not a number".into());
        }
        if self.events.is_empty() {
            return Err("no events".into());
        }
        let mut previous = 0.0;
        for event in &self.events {
            if event.t.is_nan() || event.t < previous {
                return Err(format!(
                    "event times must be non-negative and in order: {} after {previous}",
                    event.t
                ));
            }
            previous = event.t;
            if !(-1..=1).contains(&event.fwd) || !(-1..=1).contains(&event.right) {
                return Err(format!(
                    "fwd and right are -1, 0 or 1: event at {}",
                    event.t
                ));
            }
        }
        if !self.camera.is_empty() && self.format != CAMERA_TRACK_FORMAT {
            return Err(format!("a camera track needs format {CAMERA_TRACK_FORMAT}"));
        }
        let with_pitch = self.camera.first().is_some_and(|s| s.pitch.is_some());
        let mut previous = 0.0;
        for sample in &self.camera {
            if sample.t.is_nan() || sample.t < previous {
                return Err(format!(
                    "camera sample times must be non-negative and in order: {} after {previous}",
                    sample.t
                ));
            }
            previous = sample.t;
            if !sample.yaw.is_finite() {
                return Err(format!(
                    "camera yaw is not a number: sample at {}",
                    sample.t
                ));
            }
            match sample.pitch {
                Some(pitch) if with_pitch && (-90.0..=90.0).contains(&pitch) => (),
                None if !with_pitch => (),
                _ => {
                    return Err(format!(
                        "camera pitch is in [-90, 90] on every sample or on none: sample at {}",
                        sample.t
                    ))
                }
            }
        }
        if !self.look.is_empty() {
            if self.format != CAMERA_TRACK_FORMAT {
                return Err(format!("a look track needs format {CAMERA_TRACK_FORMAT}"));
            }
            if !self.camera.is_empty() {
                return Err(
                    "a look track and a camera track both turn the camera: give one".into(),
                );
            }
        }
        let mut previous = 0.0;
        for segment in &self.look {
            if !(segment.t0.is_finite()
                && segment.t1.is_finite()
                && segment.t0 >= previous
                && segment.t1 > segment.t0)
            {
                return Err(format!(
                    "look segments start at or after the previous one's end and end after they start: segment at {}",
                    segment.t0
                ));
            }
            if !(segment.dx_per_s.is_finite() && segment.dy_per_s.is_finite()) {
                return Err(format!(
                    "look speed is not a number: segment at {}",
                    segment.t0
                ));
            }
            previous = segment.t1;
        }
        Ok(())
    }

    /// Whether the scenario moves the mouse.
    pub fn has_look(&self) -> bool {
        !self.look.is_empty()
    }

    /// The mouse motion of the look track between `from` and `to` (s), in pointer units: each
    /// segment's speed over the part of the interval it covers. A frame's motion is that of the
    /// interval its delta covers, `rate × dt` inside a segment, so the whole track moves the mouse
    /// by the same amount at any frame rate.
    pub fn look_between(&self, from: f64, to: f64) -> Vec2 {
        let (mut dx, mut dy) = (0.0, 0.0);
        for segment in &self.look {
            let overlap = to.min(segment.t1) - from.max(segment.t0);
            if overlap > 0.0 {
                dx += segment.dx_per_s * overlap;
                dy += segment.dy_per_s * overlap;
            }
        }
        Vec2::new(dx as f32, dy as f32)
    }

    /// The camera track's pose at `t`, interpolated the short way round between the samples
    /// around it and held outside them; `None` without a track.
    pub fn camera_at(&self, t: f64) -> Option<CameraPose> {
        let pose = |s: &CameraSample| CameraPose {
            yaw: normalize_yaw(s.yaw),
            pitch: s.pitch,
        };
        let next = self.camera.iter().position(|s| s.t > t);
        match next {
            None => self.camera.last().map(pose),
            Some(0) => self.camera.first().map(pose),
            Some(i) => {
                let (a, b) = (&self.camera[i - 1], &self.camera[i]);
                let f = (t - a.t) / (b.t - a.t);
                Some(CameraPose {
                    yaw: normalize_yaw(a.yaw + yaw_difference(b.yaw, a.yaw) * f),
                    pitch: a.pitch.zip(b.pitch).map(|(a, b)| a + (b - a) * f),
                })
            }
        }
    }

    /// The keys held at `t`: the last event reached, else none.
    pub fn input_at(&self, t: f64) -> InputStep {
        self.events
            .iter()
            .rev()
            .find(|event| t >= event.t - EVENT_EPSILON)
            .map(InputStep::from)
            .unwrap_or_default()
    }

    /// Whether any event holds the jump key. Only such a scenario presses it, compares it and
    /// writes it in a frame's input, so a trace without jumps keeps its earlier form.
    pub fn uses_jump(&self) -> bool {
        self.events.iter().any(|event| event.jump)
    }

    /// Whether the frame at `t` is the last one recorded.
    pub fn ends_at(&self, t: f64) -> bool {
        t >= self.duration - EVENT_EPSILON
    }
}

// --- input ---

/// The movement input the scenes were given this frame, as the movement code reads it: a
/// diagonal is normalised, and the walk and sprint modifiers count only with a direction held.
/// The jump key counts with or without a direction.
#[derive(Clone, Copy, Debug, PartialEq, Default)]
pub struct ConsumedInput {
    pub fwd: f32,
    pub right: f32,
    pub gait: Gait,
    pub jump: bool,
    /// The mouse motion the camera took this frame, in pointer units, right and up positive
    pub look: Vec2,
}

impl ConsumedInput {
    pub fn from_actions(
        forward: bool,
        backward: bool,
        left: bool,
        right: bool,
        walk: bool,
        sprint: bool,
    ) -> Self {
        let fwd = forward as i8 - backward as i8;
        let side = right as i8 - left as i8;
        let scale = if fwd != 0 && side != 0 {
            FRAC_1_SQRT_2
        } else {
            1.0
        };
        Self {
            fwd: fwd as f32 * scale,
            right: side as f32 * scale,
            gait: Gait::of(fwd != 0 || side != 0, walk, sprint),
            jump: false,
            look: Vec2::ZERO,
        }
    }

    pub fn with_jump(self, jump: bool) -> Self {
        Self { jump, ..self }
    }

    pub fn with_look(self, look: Vec2) -> Self {
        Self { look, ..self }
    }

    pub fn matches(&self, expected: &InputStep) -> bool {
        let sign = |v: f32| (v > 0.5) as i8 - (v < -0.5) as i8;
        sign(self.fwd) == expected.fwd
            && sign(self.right) == expected.right
            && self.gait == expected.gait()
            && self.jump == expected.jump
    }

    /// The frame's `in`: `fwd`, `right`, `walk` and `sprint`, `jump` when the scenario jumps, and
    /// `look`, `[dx, dy]`.
    pub fn to_json(&self, with_jump: bool) -> String {
        let jump = match (with_jump, self.jump) {
            (false, _) => "",
            (true, false) => ",\"jump\":false",
            (true, true) => ",\"jump\":true",
        };
        format!(
            "{{\"fwd\":{},\"right\":{},\"walk\":{},\"sprint\":{}{jump},\"look\":[{},{}]}}",
            num(self.fwd as f64),
            num(self.right as f64),
            self.gait == Gait::Walk,
            self.gait == Gait::Run,
            num(self.look.x as f64),
            num(self.look.y as f64),
        )
    }
}

/// The keys bound to the movement actions, first keyboard binding of each. Only a scenario that
/// jumps needs a key bound to jump.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct MovementKeys {
    forward: KeyCode,
    backward: KeyCode,
    left: KeyCode,
    right: KeyCode,
    walk: KeyCode,
    sprint: KeyCode,
    jump: Option<KeyCode>,
}

impl MovementKeys {
    pub fn from_map(map: &InputMap) -> Result<Self, String> {
        let bound = |action: CommonInputAction| {
            map.inputs.get(&Action::Scene(action)).and_then(|ids| {
                ids.iter().find_map(|id| match id {
                    InputIdentifier::Key(k) => Some(*k),
                    _ => None,
                })
            })
        };
        let key = |action: CommonInputAction| {
            bound(action).ok_or_else(|| format!("no key is bound to {action:?}"))
        };
        Ok(Self {
            forward: key(CommonInputAction::IaForward)?,
            backward: key(CommonInputAction::IaBackward)?,
            left: key(CommonInputAction::IaLeft)?,
            right: key(CommonInputAction::IaRight)?,
            walk: key(CommonInputAction::IaWalk)?,
            sprint: key(CommonInputAction::IaModifier)?,
            jump: bound(CommonInputAction::IaJump),
        })
    }

    /// These keys, refused when the scenario jumps and no key is bound to jump.
    pub fn for_scenario(self, scenario: &Scenario) -> Result<Self, String> {
        if scenario.uses_jump() && self.jump.is_none() {
            return Err(format!(
                "no key is bound to {:?}",
                CommonInputAction::IaJump
            ));
        }
        Ok(self)
    }

    pub fn pressed(&self, step: &InputStep) -> Vec<KeyCode> {
        let mut keys = Vec::new();
        match step.fwd {
            1 => keys.push(self.forward),
            -1 => keys.push(self.backward),
            _ => (),
        }
        match step.right {
            1 => keys.push(self.right),
            -1 => keys.push(self.left),
            _ => (),
        }
        if step.walk {
            keys.push(self.walk);
        }
        if step.sprint {
            keys.push(self.sprint);
        }
        if let (true, Some(jump)) = (step.jump, self.jump) {
            keys.push(jump);
        }
        keys
    }
}

/// The logical key a keyboard reports with these codes; others are unidentified, which no
/// binding reads.
fn logical_key(code: KeyCode) -> Key {
    let letter = format!("{code:?}")
        .strip_prefix("Key")
        .filter(|l| l.len() == 1)
        .map(str::to_ascii_lowercase);
    if let Some(letter) = letter {
        return Key::Character(letter.as_str().into());
    }
    match code {
        KeyCode::ShiftLeft | KeyCode::ShiftRight => Key::Shift,
        KeyCode::ControlLeft | KeyCode::ControlRight => Key::Control,
        KeyCode::AltLeft | KeyCode::AltRight => Key::Alt,
        KeyCode::Space => Key::Space,
        KeyCode::ArrowUp => Key::ArrowUp,
        KeyCode::ArrowDown => Key::ArrowDown,
        KeyCode::ArrowLeft => Key::ArrowLeft,
        KeyCode::ArrowRight => Key::ArrowRight,
        _ => Key::Unidentified(NativeKey::Unidentified),
    }
}

// --- geometry ---

/// Yaw in the SDK's convention, degrees clockwise from north (+z) in (-180, 180], of something
/// that faces its local -z, as the player and the camera do.
pub fn sdk_yaw(rotation: Quat) -> f64 {
    let forward = rotation * Vec3::NEG_Z;
    normalize_yaw((forward.x as f64).atan2(-forward.z as f64).to_degrees())
}

fn normalize_yaw(yaw: f64) -> f64 {
    let yaw = yaw.rem_euclid(360.0);
    if yaw > 180.0 {
        yaw - 360.0
    } else {
        yaw
    }
}

fn yaw_difference(a: f64, b: f64) -> f64 {
    normalize_yaw(a - b)
}

/// The world direction an SDK yaw faces.
fn yaw_direction(yaw: f64) -> Vec3 {
    let yaw = yaw.to_radians();
    Vec3::new(yaw.sin() as f32, 0.0, -yaw.cos() as f32)
}

fn base_offset(base: IVec2) -> Vec3 {
    Vec3::new(base.x as f32, 0.0, base.y as f32) * PARCEL_SIZE
}

/// An engine translation in SDK axes relative to a scene's base parcel.
pub fn scene_position(translation: Vec3, base: IVec2) -> Vec3 {
    Vec3::new(translation.x, translation.y, -translation.z) - base_offset(base)
}

/// The engine translation of an SDK position relative to a scene's base parcel.
pub fn world_translation(position: Vec3, base: IVec2) -> Vec3 {
    let world = position + base_offset(base);
    Vec3::new(world.x, world.y, -world.z)
}

fn horizontal_speed(v: Option<Vector3>) -> f32 {
    v.map_or(0.0, |v| Vec2::new(v.x, v.z).length())
}

// --- formatting ---

fn num(v: f64) -> String {
    fixed(v, 6)
}

/// `v` to `places` decimals without trailing zeros, keeping one; null when not finite.
fn fixed(v: f64, places: usize) -> String {
    if !v.is_finite() {
        return "null".into();
    }
    let s = format!("{v:.places$}");
    let s = s.trim_end_matches('0');
    let s = if s.ends_with('.') {
        format!("{s}0")
    } else {
        s.to_owned()
    };
    if s == "-0.0" {
        "0.0".into()
    } else {
        s
    }
}

fn vector(v: Vec3) -> String {
    format!(
        "[{},{},{}]",
        num(v.x as f64),
        num(v.y as f64),
        num(v.z as f64)
    )
}

fn sdk_vector(v: Option<Vector3>) -> String {
    let v = v.unwrap_or_default();
    vector(Vec3::new(v.x, v.y, v.z))
}

/// A clip on the player's animation player in a frame, as `extra.anim` reads it.
#[derive(Clone, Debug, PartialEq)]
struct PlayingClip {
    clip: String,
    /// the weight as the player holds it
    weight: f32,
    /// seconds into the clip
    seek: f32,
    duration: f32,
    /// the playback speed with its sign, 0 while paused
    speed: f32,
    /// a clip that runs once and has ended
    ended: bool,
}

impl PlayingClip {
    /// Seconds over the clip's length: the fractional part, or held below 1 once a clip that
    /// runs once has ended.
    fn phase(&self) -> f64 {
        if self.duration <= 0.0 {
            return 0.0;
        }
        let t = self.seek as f64 / self.duration as f64;
        if self.ended {
            t.clamp(0.0, ENDED_PHASE)
        } else {
            t.rem_euclid(1.0)
        }
    }
}

/// The name `extra.anim` gives the clip a full-body node plays under `urn`: the file name of the
/// movement scene's animation `src` without its folder and `.glb` (`Walk`), learned from the
/// scene's requests in `names`, or the urn itself for an engine clip (`walk`, `Idle_Male`) and
/// any clip the run never saw requested.
fn clip_name(urn: &str, names: &HashMap<String, String>) -> String {
    names.get(urn).cloned().unwrap_or_else(|| urn.to_owned())
}

/// `src`'s file name without its folder and a `.glb` extension.
fn src_clip_name(src: &str) -> String {
    let file = src.rsplit(['/', '\\']).next().unwrap_or(src);
    let stem = file.len().checked_sub(4).filter(|&n| {
        file.get(n..)
            .is_some_and(|extension| extension.eq_ignore_ascii_case(".glb"))
    });
    file[..stem.unwrap_or(file.len())].to_owned()
}

/// A frame's `extra.anim`: `[{clip, w, t, speed}]`, one entry per clip with weight, heaviest
/// first, in the layout the Unity recorder writes for its animator's base layer. `w` is the
/// weight over the sum of the clips', `t` the phase ([`PlayingClip::phase`]), `speed` the
/// playback speed; `w` and `t` to 4 decimals, `speed` to 3. Clips under one name are one entry, at
/// their summed weight and the heavier one's phase and speed.
fn anim_json(clips: &[PlayingClip]) -> String {
    let total: f64 = clips.iter().map(|c| c.weight.max(0.0) as f64).sum();
    // name, summed weight, heaviest weight, its phase and speed
    let mut entries: Vec<(&str, f64, f64, f64, f32)> = Vec::new();
    for clip in clips.iter().filter(|c| c.weight > 0.0) {
        let weight = clip.weight as f64;
        match entries.iter_mut().find(|e| e.0 == clip.clip) {
            Some(entry) => {
                entry.1 += weight;
                if weight > entry.2 {
                    (entry.2, entry.3, entry.4) = (weight, clip.phase(), clip.speed);
                }
            }
            None => entries.push((clip.clip.as_str(), weight, weight, clip.phase(), clip.speed)),
        }
    }
    entries.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(b.0)));
    let items: Vec<String> = entries
        .iter()
        .map(|(clip, weight, _, phase, speed)| {
            // a phase that rounds to 1 has wrapped; an ended clip holds below it
            let rounded = (phase * 1e4).round() / 1e4;
            let phase = if rounded < 1.0 { rounded } else { 0.0 };
            format!(
                "{{\"clip\":{},\"w\":{},\"t\":{},\"speed\":{}}}",
                serde_json::Value::from(*clip),
                fixed(weight / total, 4),
                fixed(phase, 4),
                fixed(*speed as f64, 3),
            )
        })
        .collect();
    format!("[{}]", items.join(","))
}

/// A frame's `extra.anim_state`: the movement scene's animation request this frame, its `src` and
/// `transition` (s), null without one, and `wsum`, the clips' weights as the player holds them,
/// summed (1 outside a cross-fade that does not hand the pose over linearly).
fn anim_state_json(request: Option<(&str, f32)>, clips: &[PlayingClip]) -> String {
    let wsum: f64 = clips.iter().map(|c| c.weight.max(0.0) as f64).sum();
    let (src, transition) = match request {
        Some((src, transition)) => (
            serde_json::Value::from(src).to_string(),
            fixed(transition as f64, 3),
        ),
        None => ("null".into(), "null".into()),
    };
    format!(
        "{{\"src\":{src},\"transition\":{transition},\"wsum\":{}}}",
        fixed(wsum, 4),
    )
}

/// The player camera in a frame, as its systems left it, for `extra.cam`.
#[derive(Clone, Copy, Debug, PartialEq, Default)]
pub struct CameraFrame {
    /// The view's SDK yaw (degrees clockwise from north) and pitch (degrees, up positive)
    pub yaw: f64,
    pub pitch: f64,
    /// The vertical field of view (degrees); none for a projection that is not a perspective
    pub fov: Option<f64>,
    /// The camera's SDK position relative to the scene's base parcel
    pub pos: Vec3,
    /// Metres from the pivot it orbits: wanted, and after collisions; none while a scene's
    /// camera has the view
    pub dist: Option<(f32, f32)>,
    /// The level shown, or blended to; none while a scene's camera has the view
    pub level: Option<CameraZoomLevel>,
    /// The weight of the blend between levels, 0 to 1 on the ease the pose uses; none outside a
    /// blend
    pub blending: Option<f32>,
    /// The scene entity number of the scene's virtual camera that has the view
    pub override_id: Option<u16>,
    /// The aim the player's input turns (`PrimaryCamera`'s yaw and pitch), as an SDK yaw and a
    /// pitch in degrees; an orbiting level's pitch is its orbit's, not the view's
    pub aim_yaw: f64,
    pub aim_pitch: f64,
}

/// Pitch in degrees, up positive, of something that faces its local -z.
pub fn sdk_pitch(rotation: Quat) -> f64 {
    let forward = rotation * Vec3::NEG_Z;
    (forward.y as f64).clamp(-1.0, 1.0).asin().to_degrees()
}

fn level_name(level: CameraZoomLevel) -> &'static str {
    match level {
        CameraZoomLevel::FirstPerson => "first",
        CameraZoomLevel::ThirdPerson => "third",
        CameraZoomLevel::Drone => "drone",
    }
}

/// A frame's `extra.cam`: `{yaw, pitch, fov, pos, dist: {desired, actual}, level, blending,
/// override, aim: {yaw, pitch}}` ([`CameraFrame`]); `dist`, `level`, `blending` and `override`
/// null when the frame has none. `aim` is this client's own.
fn cam_json(cam: &CameraFrame) -> String {
    let opt = |v: Option<f64>| v.map_or("null".into(), num);
    format!(
        concat!(
            "{{\"yaw\":{},\"pitch\":{},\"fov\":{},\"pos\":{},\"dist\":{},\"level\":{},",
            "\"blending\":{},\"override\":{},\"aim\":{{\"yaw\":{},\"pitch\":{}}}}}"
        ),
        num(cam.yaw),
        num(cam.pitch),
        opt(cam.fov),
        vector(cam.pos),
        cam.dist.map_or("null".into(), |(desired, actual)| format!(
            "{{\"desired\":{},\"actual\":{}}}",
            num(desired as f64),
            num(actual as f64)
        )),
        cam.level
            .map_or("null".into(), |level| format!("\"{}\"", level_name(level))),
        opt(cam.blending.map(f64::from)),
        cam.override_id.map_or("null".into(), |id| id.to_string()),
        num(cam.aim_yaw),
        num(cam.aim_pitch),
    )
}

/// The mouse motion the player camera took in the frame, in pointer units after the pointer
/// sensitivity, right and down positive as the window reports it: `update_camera` sets it, and
/// the recorder takes it for the frame's `in.look` with `dy` negated ([`flip_dy`]).
#[derive(Resource, Default, Debug)]
pub struct LookTaken(pub Vec2);

/// Mouse motion between the trace's convention (a look track, `in.look`: up positive) and the
/// window's (`MouseMotion`, the camera's pointer: down positive), either way.
pub fn flip_dy(motion: Vec2) -> Vec2 {
    Vec2::new(motion.x, -motion.y)
}

fn utc_now() -> String {
    let now = web_time::SystemTime::now()
        .duration_since(web_time::UNIX_EPOCH)
        .unwrap_or_default();
    chrono::DateTime::from_timestamp(now.as_secs() as i64, now.subsec_nanos())
        .map(|t| t.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .unwrap_or_default()
}

// --- the run ---

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum InputSource {
    /// The run presses the scenario's keys
    Keys(MovementKeys),
    /// The run waits for movement input from outside, and starts on it
    External,
}

/// When a run's t = 0 comes after the placement.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum StartCondition {
    /// Once the player has stood still, grounded and at the spawn for the scenario's `settle`;
    /// placed again when it does not stay there
    #[default]
    Still,
    /// The first frame resting on ground or a steep slope at least `settle` after the placement,
    /// or the first frame [`GROUNDED_WAIT`] later, wherever the player is: it may be sliding or
    /// falling
    Placed,
}

impl StartCondition {
    fn name(&self) -> &'static str {
        match self {
            StartCondition::Still => "still",
            StartCondition::Placed => "placed",
        }
    }
}

/// Who turns the camera during a run.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum CameraControl {
    /// The run: at the scenario's `camera_yaw`, or along its camera track; with a look track,
    /// at the scenario's `camera_yaw` until t = 0 and then by the track's mouse motion
    #[default]
    Held,
    /// Whoever plays
    Free,
}

/// Whether a `--start placed` run starts in a frame `since_placed` seconds after the placement.
/// The placement's own frame never does: its ground state may still be the old position's.
/// `landed`: the player rests on ground or on a slope too steep to stand on.
fn placed_start(since_placed: f64, settle: f64, landed: bool) -> bool {
    since_placed > 0.0
        && since_placed >= settle
        && (landed || since_placed >= settle + GROUNDED_WAIT)
}

#[derive(Debug, PartialEq)]
enum Phase {
    /// The player is placed in the next frame's `PreUpdate`
    Spawning,
    Settling {
        placed_at: f64,
        still_since: Option<f64>,
    },
    /// Settled: the next frame is t = 0
    Starting,
    /// Settled: t = 0 is the first frame with movement input
    Armed {
        since: f64,
    },
    Running {
        t0: f64,
    },
}

impl Phase {
    fn name(&self) -> &'static str {
        match self {
            Phase::Spawning => "spawning",
            Phase::Settling { .. } => "settling",
            Phase::Starting => "starting",
            Phase::Armed { .. } => "armed",
            Phase::Running { .. } => "running",
        }
    }
}

struct Run {
    scenario: Scenario,
    fps: u32,
    repeat: u32,
    input: InputSource,
    start: StartCondition,
    camera: CameraControl,
    fixed_dt: bool,
    /// The run override of the frame rate to put back afterwards; none to give the player's back
    previous_fps: Option<ConfigValue>,
    base: IVec2,
    spawn: Vec3,
    spawn_yaw: f64,
    realm: String,
    scene: String,
    client_version: String,
    animations: Option<bool>,
    camera_mode: &'static str,
    /// `PrimaryCamera::sensitivity` when the run started
    cam_sensitivity: f32,
    /// the camera smoothing setting when the run started
    cam_smoothing: &'static str,
    phase: Phase,
    spawns: u32,
    settle_started: f64,
    started_utc: String,
    /// this frame's input as read in `Update`
    consumed: Option<ConsumedInput>,
    /// the frame lines not yet handed out by `drain`
    frames: Vec<String>,
    /// frames `drain` handed out
    drained: usize,
    /// whether `drain` handed out the header
    header_drained: bool,
    dropped: u32,
    mismatches: u32,
    scene_ticks: u32,
    /// the clip names of the movement scene's animations by urn, from its requests (see
    /// [`clip_name`])
    clip_names: HashMap<String, String>,
    /// where the player stood when the run started
    start_position: Option<Vec3>,
    last_position: Vec3,
    last_t: f64,
}

impl Run {
    fn position_label(&self) -> String {
        format!(
            "{} scene \"{}\" base {},{} spawn {},{},{} yaw {}",
            self.realm,
            self.scene,
            self.base.x,
            self.base.y,
            num(self.spawn.x as f64),
            num(self.spawn.y as f64),
            num(self.spawn.z as f64),
            num(self.spawn_yaw),
        )
    }

    /// The trace: a header line, the frames, a footer line.
    ///
    /// - header: `type`, `format`, `client` (`bevy`), `client_version`, `scenario` (its id),
    ///   `seed`, `fps_target`, `animations` (whether the player's own avatar animated), `position`
    ///   (realm, scene, base parcel and spawn), `started_utc` (t = 0) and `extra`: the repeat,
    ///   the scenario's `camera_yaw`, `settle` and `duration`, `input_seam` (`keyboard`: keys
    ///   pressed by the run; `external`: keys from outside), `dt_mode` (`real`, or `fixed` at
    ///   1/fps), `camera_mode`, `cam_sensitivity` (`PrimaryCamera::sensitivity`), `cam_smoothing`
    ///   (`Smoothed`, `Raw` or `Drunk`), `scene_base_parcel`, `spawn`, `spawn_yaw`, `start_pos`
    ///   (where the player stood before t = 0), `anim_source` ([`ANIM_SOURCE`]) and, for a run
    ///   with `--start placed`, `start`
    ///   (`placed`: the player need not have been still or at the spawn at t = 0).
    /// - frame: `i`, `t` and `dt` (s, the frame clock), `in` (the input given this frame:
    ///   `fwd` and `right`, normalised on a diagonal, `walk` and `sprint` from the gait, `jump`
    ///   when the scenario has a jump, and `look`, the mouse motion the camera took, [`LookTaken`]),
    ///   `pos` (after this frame's movement), `vel` (this frame's displacement over its delta),
    ///   `grounded` (the feet within 0.05 m of ground the player can stand on: not a wall it
    ///   grazes or a slope steeper than 46.5 degrees), `yaw_avatar`, `yaw_camera`, and `extra`:
    ///   the `kind` (gait), `vel_requested`
    ///   (by the movement scene), `vel_external` (SDK forces and impulses), `scene_tick` (1
    ///   when the controlling scene's reply landed this frame, 0 when the frame reused its last
    ///   one), `cam` (the camera, [`cam_json`]), then `anim` (the
    ///   player's full-body clips, [`anim_json`]) and `anim_state` ([`anim_state_json`]), or
    ///   `anim` null alone while the player has no animation player.
    /// - footer: `frames`, `dropped` (frames after the first longer than 1.5 target intervals)
    ///   and `extra.input_mismatch_frames` (frames whose input differs from the scenario's) and
    ///   `extra.scene_tick_frames`.
    ///
    /// A run whose camera is free, follows a camera track or moves by a look track adds
    /// `extra.camera_control` (`free`, `track` or `look`) to the header; a free run writes
    /// `in.jump` on every frame. Lines `drain` handed out are not written again.
    fn finish(&self) -> String {
        let footer = format!(
            "{{\"type\":\"footer\",\"frames\":{},\"dropped\":{},\"extra\":{{\"input_mismatch_frames\":{},\"scene_tick_frames\":{}}}}}",
            self.frame_count(),
            self.dropped,
            self.mismatches,
            self.scene_ticks,
        );
        let mut text = String::with_capacity(400 * (self.frames.len() + 2));
        if !self.header_drained {
            text.push_str(&self.header());
            text.push('\n');
        }
        for line in self.frames.iter().chain(std::iter::once(&footer)) {
            text.push_str(line);
            text.push('\n');
        }
        text
    }

    /// The lines recorded since the last drain, the header first; empty before t = 0.
    fn drain(&mut self) -> String {
        if !matches!(self.phase, Phase::Running { .. }) {
            return String::new();
        }
        let mut text = String::with_capacity(400 * (self.frames.len() + 1));
        if !self.header_drained {
            text.push_str(&self.header());
            text.push('\n');
            self.header_drained = true;
        }
        self.drained += self.frames.len();
        for line in self.frames.drain(..) {
            text.push_str(&line);
            text.push('\n');
        }
        text
    }

    /// Frames recorded so far, drained or not.
    fn frame_count(&self) -> usize {
        self.drained + self.frames.len()
    }

    fn header(&self) -> String {
        let s = &self.scenario;
        let animations = match self.animations {
            Some(enabled) => enabled.to_string(),
            None => "null".into(),
        };
        format!(
            concat!(
                "{{\"type\":\"header\",\"format\":{},\"client\":\"bevy\",\"client_version\":{},",
                "\"scenario\":{},\"seed\":{},\"fps_target\":{},\"animations\":{},\"position\":{},",
                "\"started_utc\":{},\"extra\":{{\"repeat\":{},\"camera_yaw\":{},\"settle\":{},",
                "\"duration\":{},\"input_seam\":\"{}\",\"dt_mode\":\"{}\",\"camera_mode\":\"{}\",",
                "\"cam_sensitivity\":{},\"cam_smoothing\":\"{}\",",
                "\"scene_base_parcel\":[{},{}],\"spawn\":{},\"spawn_yaw\":{},\"start_pos\":{},",
                "\"anim_source\":{}{}{}}}}}"
            ),
            FORMAT,
            serde_json::Value::from(self.client_version.as_str()),
            serde_json::Value::from(s.id.as_str()),
            s.seed,
            self.fps,
            animations,
            serde_json::Value::from(self.position_label()),
            serde_json::Value::from(self.started_utc.as_str()),
            self.repeat,
            num(s.camera_yaw),
            num(s.settle),
            num(s.duration),
            match self.input {
                InputSource::Keys(_) => "keyboard",
                InputSource::External => "external",
            },
            if self.fixed_dt { "fixed" } else { "real" },
            self.camera_mode,
            num(self.cam_sensitivity as f64),
            self.cam_smoothing,
            self.base.x,
            self.base.y,
            vector(self.spawn),
            num(self.spawn_yaw),
            self.start_position.map_or("null".into(), vector),
            serde_json::Value::from(ANIM_SOURCE),
            // the earlier header form unless the run started on placement
            match self.start {
                StartCondition::Still => "",
                StartCondition::Placed => ",\"start\":\"placed\"",
            },
            // the earlier header form while the camera is held at one yaw
            match (self.camera, s.camera.is_empty(), s.has_look()) {
                (CameraControl::Free, _, _) => ",\"camera_control\":\"free\"",
                (CameraControl::Held, false, _) => ",\"camera_control\":\"track\"",
                (CameraControl::Held, true, true) => ",\"camera_control\":\"look\"",
                (CameraControl::Held, true, false) => "",
            },
        )
    }

    fn file_name(&self) -> String {
        format!(
            "{}__fps{}__r{}.jsonl",
            self.scenario.id, self.fps, self.repeat
        )
    }

    fn summary(&self) -> serde_json::Value {
        let distance = self
            .start_position
            .map(|first| (self.last_position - first) * Vec3::new(1.0, 0.0, 1.0))
            .map(|d| d.length());
        serde_json::json!({
            "scenario": self.scenario.id,
            "repeat": self.repeat,
            "fps": self.fps,
            "dtMode": if self.fixed_dt { "fixed" } else { "real" },
            "frames": self.frame_count(),
            "t": self.last_t,
            "dropped": self.dropped,
            "inputMismatchFrames": self.mismatches,
            "sceneTickFrames": self.scene_ticks,
            "distance": distance,
            "file": self.file_name(),
        })
    }
}

struct Finished {
    text: String,
    summary: serde_json::Value,
}

/// The recorder's state: the run in progress, the last run's result and the keys it holds.
#[derive(Resource, Default)]
pub struct MovementTrace {
    run: Option<Run>,
    last: Option<Result<Finished, String>>,
    /// keys pressed by the run and not yet released
    held: Vec<KeyCode>,
}

impl MovementTrace {
    fn status(&self) -> serde_json::Value {
        let (phase, error) = match (&self.run, &self.last) {
            (Some(run), _) => (run.phase.name(), None),
            (None, Some(Ok(_))) => ("done", None),
            (None, Some(Err(e))) => ("failed", Some(e.clone())),
            (None, None) => ("idle", None),
        };
        let mut status = serde_json::json!({ "phase": phase, "error": error });
        let summary = match (&self.run, &self.last) {
            (Some(run), _) => Some(run.summary()),
            (None, Some(Ok(finished))) => Some(finished.summary.clone()),
            _ => None,
        };
        if let (Some(summary), Some(status)) = (summary, status.as_object_mut()) {
            if let Some(summary) = summary.as_object() {
                status.extend(summary.clone());
            }
        }
        status["unavailable"] = serde_json::json!({
            "": "no run yet: /movement_trace play <scenario>",
            "error": "no error",
        });
        status
    }

    /// Ends the run in progress, keeping `result` as the last one, and puts the run's frame
    /// rate and clock back. The keys are released in the next frame's `PreUpdate`.
    fn end(
        &mut self,
        result: Result<(), String>,
        config: Option<&mut AppConfig>,
        strategy: Option<&mut TimeUpdateStrategy>,
    ) {
        let Some(run) = self.run.take() else {
            return;
        };
        if let Some(config) = config {
            match run.previous_fps.clone() {
                Some(previous) => config.override_for_run(previous),
                None => config.end_override(ConfigField::Fps),
            }
        }
        if let (true, Some(strategy)) = (run.fixed_dt, strategy) {
            *strategy = TimeUpdateStrategy::Automatic;
        }
        self.last = Some(result.map(|()| Finished {
            text: run.finish(),
            summary: run.summary(),
        }));
    }
}

// --- console ---

/// Play a movement scenario on the player and record each frame (`play`), report the run
/// (`status`), return the lines recorded since the last drain while it runs (`drain`), end it
/// now and keep its trace (`finish`), return the last trace as JSON Lines, less what was
/// drained (`fetch`), or abandon the run (`stop`). `play` answers once the run has started; poll
/// `status` until `done` or `failed`
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/movement_trace")]
struct MovementTraceCommand {
    /// `play`, `status`, `drain`, `finish`, `fetch` or `stop`
    action: String,
    /// play: the frame rate, instead of the scenario's
    #[arg(long)]
    fps: Option<u32>,
    /// play: `real` frame times, or `fixed` (each frame advances the clock by exactly 1/fps)
    #[arg(long)]
    dt: Option<String>,
    /// play: `x,y,z[,yaw]` relative to the base parcel of the scene the player is in; yaw defaults
    /// to the scenario's camera yaw. Without it the player is placed where it stands
    #[arg(long, allow_hyphen_values = true)]
    spawn: Option<String>,
    /// play: the repeat number the trace carries (1 by default)
    #[arg(long)]
    repeat: Option<u32>,
    /// play: `keys` (the run presses the scenario's keys) or `external` (the run starts on the
    /// first movement input from outside)
    #[arg(long)]
    input: Option<String>,
    /// play: `still` (t = 0 once the player has stood still, grounded and at the spawn for the
    /// scenario's `settle`) or `placed` (t = 0 on the first frame resting on ground or a steep
    /// slope `settle` seconds after the placement, wherever the player is then)
    #[arg(long)]
    start: Option<String>,
    /// play: `hold` (the run turns the camera: to the scenario's `camera_yaw`, along its camera
    /// track, or by its look track's mouse motion) or `free` (whoever plays turns it, and the
    /// player faces as it does now unless `--spawn` gives a yaw)
    #[arg(long)]
    camera: Option<String>,
    /// play: the scenario as JSON
    #[arg(trailing_var_arg = true, allow_hyphen_values = true, num_args = 0..)]
    json: Vec<String>,
}

fn parse_spawn(value: &str) -> Result<(Vec3, Option<f64>), String> {
    let parts = value
        .split(',')
        .map(|p| p.trim().parse::<f64>())
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| format!("spawn `{value}` is not x,y,z[,yaw]"))?;
    match parts[..] {
        [x, y, z] => Ok((Vec3::new(x as f32, y as f32, z as f32), None)),
        [x, y, z, yaw] => Ok((Vec3::new(x as f32, y as f32, z as f32), Some(yaw))),
        _ => Err(format!("spawn `{value}` is not x,y,z[,yaw]")),
    }
}

#[allow(clippy::too_many_arguments)]
fn movement_trace_command(
    mut cmd: ConsoleCommand<MovementTraceCommand>,
    mut trace: ResMut<MovementTrace>,
    map: Res<InputMap>,
    time: Res<Time>,
    player: Query<(Entity, &Transform, Has<OutOfWorld>), With<PrimaryUser>>,
    camera: Query<&PrimaryCamera>,
    containing: ContainingScene,
    scenes: Query<&RendererSceneContext>,
    realm: Res<CurrentRealm>,
    version: Option<Res<Version>>,
    mut config: Option<ResMut<AppConfig>>,
    mut strategy: Option<ResMut<TimeUpdateStrategy>>,
) {
    let Some(Ok(command)) = cmd.take() else {
        return;
    };
    match command.action.as_str() {
        "status" => cmd.reply_ok(trace.status().to_string()),
        "fetch" => match &trace.last {
            Some(Ok(finished)) => cmd.reply_ok(finished.text.clone()),
            Some(Err(e)) => cmd.reply_failed(format!("the last run failed: {e}")),
            None => cmd.reply_failed("no finished run"),
        },
        "drain" => match trace.run.as_mut() {
            Some(run) => cmd.reply_ok(run.drain()),
            None => cmd.reply_failed("no run in progress: fetch the rest of the last trace"),
        },
        "finish" => match trace.run.as_ref().map(|run| run.phase.name()) {
            Some("running") => {
                trace.end(Ok(()), config.as_deref_mut(), strategy.as_deref_mut());
                cmd.reply_ok("finished");
            }
            Some(phase) => cmd.reply_failed(format!(
                "the run is {phase}, not running: /movement_trace stop abandons it"
            )),
            None => cmd.reply_failed("no run in progress"),
        },
        "stop" => {
            if trace.run.is_some() {
                trace.end(
                    Err("stopped".into()),
                    config.as_deref_mut(),
                    strategy.as_deref_mut(),
                );
                cmd.reply_ok("stopped");
            } else {
                cmd.reply_ok("no run in progress");
            }
        }
        "play" => {
            if let Some(run) = &trace.run {
                cmd.reply_failed(format!(
                    "a run is {}: /movement_trace stop first",
                    run.phase.name()
                ));
                return;
            }
            let result = (|| {
                let scenario = Scenario::parse(&command.json.join(" "))?;
                let fps = command.fps.unwrap_or(scenario.fps);
                if !(1..=1000).contains(&fps) {
                    return Err(format!("fps {fps} is outside 1..=1000"));
                }
                let fixed_dt = match command.dt.as_deref() {
                    None | Some("real") => false,
                    Some("fixed") => true,
                    Some(other) => return Err(format!("dt `{other}`: use real or fixed")),
                };
                let input = match command.input.as_deref() {
                    None | Some("keys") => {
                        InputSource::Keys(MovementKeys::from_map(&map)?.for_scenario(&scenario)?)
                    }
                    Some("external") => InputSource::External,
                    Some(other) => return Err(format!("input `{other}`: use keys or external")),
                };
                let start = match command.start.as_deref() {
                    None | Some("still") => StartCondition::Still,
                    Some("placed") => StartCondition::Placed,
                    Some(other) => return Err(format!("start `{other}`: use still or placed")),
                };
                let camera_control = match command.camera.as_deref() {
                    None | Some("hold") => CameraControl::Held,
                    Some("free") if !scenario.camera.is_empty() => {
                        return Err("the scenario's camera track turns the camera: use hold".into())
                    }
                    Some("free") if scenario.has_look() => {
                        return Err("the scenario's look track turns the camera: use hold".into())
                    }
                    Some("free") => CameraControl::Free,
                    Some(other) => return Err(format!("camera `{other}`: use hold or free")),
                };
                let (player, transform, out_of_world) =
                    player.single().map_err(|_| "no player".to_string())?;
                if out_of_world {
                    return Err("the player is not in the world yet".into());
                }
                // the parcel scene the player stands in; an empty parcel is its own base
                let scene = containing
                    .get(player)
                    .into_iter()
                    .filter_map(|e| scenes.get(e).ok())
                    .find(|ctx| !ctx.is_portable);
                let (base, scene_title) = match scene {
                    Some(ctx) => (ctx.base, ctx.title.clone()),
                    None => (
                        (Vec2::new(transform.translation.x, -transform.translation.z)
                            / PARCEL_SIZE)
                            .floor()
                            .as_ivec2(),
                        "empty parcel".to_string(),
                    ),
                };
                let (spawn, spawn_yaw) = match command.spawn.as_deref().map(parse_spawn) {
                    Some(parsed) => parsed?,
                    None => (scene_position(transform.translation, base), None),
                };
                let camera_mode = match camera.single() {
                    Ok(camera) if camera.view() == CameraView::FirstPerson => "first_person",
                    Ok(_) => "third_person",
                    Err(_) => "none",
                };
                let cam_sensitivity = camera
                    .single()
                    .map_or(f32::NAN, |camera| camera.sensitivity);
                let cam_smoothing = match config.as_ref().map(|config| config.camera_smoothing) {
                    Some(CameraSmoothing::Smoothed) => "Smoothed",
                    Some(CameraSmoothing::Raw) => "Raw",
                    Some(CameraSmoothing::Drunk) => "Drunk",
                    None => "none",
                };
                // the run's own frame rate replaces an override the run found, which it puts back
                let previous_fps = config.as_ref().and_then(|config| {
                    config
                        .run_overrides()
                        .find(|(value, _)| value.field() == ConfigField::Fps)
                        .map(|(value, _)| value.clone())
                });
                // a free camera leaves the player facing as it does; a held one faces it the
                // camera's way at t = 0
                let default_yaw = match camera_control {
                    CameraControl::Free => sdk_yaw(transform.rotation),
                    CameraControl::Held => scenario
                        .camera_at(0.0)
                        .map_or(scenario.camera_yaw, |pose| pose.yaw),
                };
                Ok(Run {
                    spawn_yaw: normalize_yaw(spawn_yaw.unwrap_or(default_yaw)),
                    scenario,
                    fps,
                    repeat: command.repeat.unwrap_or(1),
                    input,
                    start,
                    camera: camera_control,
                    fixed_dt,
                    previous_fps,
                    base,
                    spawn,
                    realm: realm
                        .config
                        .realm_name
                        .clone()
                        .unwrap_or_else(|| realm.address.clone()),
                    scene: scene_title,
                    client_version: version.as_ref().map(|v| v.0.clone()).unwrap_or_default(),
                    // this build has no switch for the player's own animation
                    animations: None,
                    camera_mode,
                    cam_sensitivity,
                    cam_smoothing,
                    phase: Phase::Spawning,
                    spawns: 0,
                    settle_started: time.elapsed_secs_f64(),
                    started_utc: String::new(),
                    consumed: None,
                    frames: Vec::new(),
                    drained: 0,
                    header_drained: false,
                    dropped: 0,
                    mismatches: 0,
                    scene_ticks: 0,
                    clip_names: HashMap::default(),
                    start_position: None,
                    last_position: Vec3::ZERO,
                    last_t: 0.0,
                })
            })();
            match result {
                Ok(run) => {
                    if let Some(config) = config.as_deref_mut() {
                        config.override_for_run(ConfigValue::FpsTarget(run.fps as usize));
                    }
                    if let (true, Some(strategy)) = (run.fixed_dt, strategy.as_deref_mut()) {
                        *strategy = TimeUpdateStrategy::ManualDuration(
                            std::time::Duration::from_secs_f64(1.0 / run.fps as f64),
                        );
                    }
                    let reply = serde_json::json!({
                        "started": run.scenario.id,
                        "fps": run.fps,
                        "base": [run.base.x, run.base.y],
                        "scene": run.scene,
                        "spawn": [run.spawn.x, run.spawn.y, run.spawn.z],
                        "spawnYaw": run.spawn_yaw,
                        "start": run.start.name(),
                    });
                    trace.last = None;
                    trace.run = Some(run);
                    cmd.reply_ok(reply.to_string());
                }
                Err(e) => cmd.reply_failed(e),
            }
        }
        other => cmd.reply_failed(format!(
            "unknown action `{other}`: use play, status, drain, finish, fetch or stop"
        )),
    }
}

// --- systems ---

/// Before Bevy's input systems: places the player when a run asks, starts the clock at t = 0,
/// presses or releases keys so the keys held are the scenario's at this frame's time, and moves
/// the mouse by the look track over the time this frame's delta covers. Keys the run holds are
/// released when no run is pressing them.
fn press_scenario_keys(
    mut trace: ResMut<MovementTrace>,
    time: Res<Time>,
    keys: Res<ButtonInput<KeyCode>>,
    window: Query<Entity, With<PrimaryWindow>>,
    mut keyboard: EventWriter<KeyboardInput>,
    mut mouse: EventWriter<MouseMotion>,
    mut rpc: EventWriter<RpcCallEvent>,
) {
    let now = time.elapsed_secs_f64();
    let trace = &mut *trace;
    let mut desired = Vec::new();
    if let Some(run) = trace.run.as_mut() {
        match run.phase {
            Phase::Spawning => {
                let to = world_translation(run.spawn, run.base);
                rpc.write(RpcCallEvent::engine(RpcCall::MovePlayer {
                    to,
                    looking_at: Some(to + yaw_direction(run.spawn_yaw)),
                    duration: None,
                    camera_rotation: None,
                    response: None,
                }));
                run.spawns += 1;
                run.phase = Phase::Settling {
                    placed_at: now,
                    still_since: None,
                };
            }
            Phase::Starting => {
                run.phase = Phase::Running { t0: now };
                run.started_utc = utc_now();
            }
            _ => (),
        }
        if let (Phase::Running { t0 }, InputSource::Keys(movement_keys)) = (&run.phase, &run.input)
        {
            desired = movement_keys.pressed(&run.scenario.input_at(now - t0));
        }
        if let Phase::Running { t0 } = run.phase {
            let t = now - t0;
            let delta = run.scenario.look_between(t - time.delta_secs_f64(), t);
            if delta != Vec2::ZERO {
                mouse.write(MouseMotion {
                    delta: flip_dy(delta),
                });
            }
        }
    }

    let window = window.single().unwrap_or(Entity::PLACEHOLDER);
    let mut event = |key_code: KeyCode, state: ButtonState| {
        keyboard.write(KeyboardInput {
            key_code,
            logical_key: logical_key(key_code),
            state,
            text: None,
            repeat: false,
            window,
        });
    };
    trace.held.retain(|key| {
        let keep = desired.contains(key);
        if !keep {
            event(*key, ButtonState::Released);
        }
        keep
    });
    for key in desired {
        // pressed again if something released it, such as the window losing focus
        if !keys.pressed(key) {
            event(key, ButtonState::Pressed);
        }
        if !trace.held.contains(&key) {
            trace.held.push(key);
        }
    }
}

/// The movement input the scenes are given this frame.
fn read_consumed_input(mut trace: ResMut<MovementTrace>, input: InputManager) {
    let Some(run) = trace.run.as_mut() else {
        return;
    };
    let down = |action| input.is_down(action, InputPriority::Scene);
    run.consumed = Some(
        ConsumedInput::from_actions(
            down(CommonInputAction::IaForward),
            down(CommonInputAction::IaBackward),
            down(CommonInputAction::IaLeft),
            down(CommonInputAction::IaRight),
            down(CommonInputAction::IaWalk),
            down(CommonInputAction::IaModifier),
        )
        .with_jump(down(CommonInputAction::IaJump)),
    );
}

/// While a run's look track moves the mouse, holds the camera's cursor lock, after the pointer
/// lock has set it for the frame and before the camera reads it: the camera takes the mouse only
/// while it holds the cursor.
fn hold_camera_lock(trace: Res<MovementTrace>, mut locks: ResMut<CursorLocks>) {
    if trace
        .run
        .as_ref()
        .is_some_and(|run| run.scenario.has_look())
    {
        locks.0.insert(CAMERA_CURSOR_LOCK);
    }
}

/// Turns the camera for the whole run, settling included, unless it is free: to the scenario's
/// yaw, or along its camera track by frame time (held at the track's start before t = 0). A look
/// track holds it at the scenario's yaw only before t = 0; from then the mouse turns it.
fn drive_camera(trace: Res<MovementTrace>, time: Res<Time>, mut camera: Query<&mut PrimaryCamera>) {
    let Some(run) = trace.run.as_ref() else {
        return;
    };
    if run.camera == CameraControl::Free
        || (run.scenario.has_look() && matches!(run.phase, Phase::Running { .. }))
    {
        return;
    }
    let t = match run.phase {
        Phase::Running { t0 } => time.elapsed_secs_f64() - t0,
        _ => 0.0,
    };
    let pose = run.scenario.camera_at(t).unwrap_or(CameraPose {
        yaw: run.scenario.camera_yaw,
        pitch: None,
    });
    if let Ok(mut camera) = camera.single_mut() {
        // the camera faces its local -z: an SDK yaw is the negated engine yaw
        camera.yaw = -(pose.yaw.to_radians() as f32);
        if let Some(pitch) = pose.pitch {
            camera.pitch = pitch.to_radians() as f32;
        }
    }
}

/// After the player's movement and the camera: settles, then records the frame.
#[allow(clippy::too_many_arguments, clippy::type_complexity)]
fn record_frame(
    mut trace: ResMut<MovementTrace>,
    time: Res<Time>,
    frame: Res<FrameCount>,
    player: Query<
        (
            &Transform,
            &AvatarDynamicState,
            &ActivePlayerComponent<AvatarMovement>,
            Has<OutOfWorld>,
            Option<&AvatarAnimPlayer>,
            Option<&SceneDrivenAnim>,
        ),
        With<PrimaryUser>,
    >,
    camera: Query<(
        &Transform,
        &PrimaryCamera,
        &CameraZoom,
        &Projection,
        &CameraCollisionState,
    )>,
    scene_entities: Query<&SceneEntity>,
    mut look_taken: ResMut<LookTaken>,
    step: Res<LastMovementStep>,
    scenes: Query<&RendererSceneContext>,
    animators: Query<(&AnimationPlayer, &Clips, &AnimationGraphHandle)>,
    (graphs, animation_clips): (
        Option<Res<Assets<AnimationGraph>>>,
        Option<Res<Assets<AnimationClip>>>,
    ),
    mut config: Option<ResMut<AppConfig>>,
    mut strategy: Option<ResMut<TimeUpdateStrategy>>,
) {
    // the camera's take of this frame's mouse, taken every frame so none is left for the next;
    // `in.look` counts up positive
    let look = flip_dy(std::mem::take(&mut look_taken.0));
    let now = time.elapsed_secs_f64();
    let Some(run) = trace.run.as_mut() else {
        return;
    };
    let Ok((transform, dynamics, movement, out_of_world, anim_player, scene_anim)) =
        player.single()
    else {
        return;
    };
    if out_of_world {
        trace.end(
            Err("the player left the world".into()),
            config.as_deref_mut(),
            strategy.as_deref_mut(),
        );
        return;
    }
    let position = scene_position(transform.translation, run.base);
    let yaw_avatar = sdk_yaw(transform.rotation);
    let grounded = dynamics.ground_height <= common::dynamics::PLAYER_GROUND_THRESHOLD;
    // resting on something; this branch keeps no contact height apart from the ground's, so a
    // slope too steep to stand on does not count
    let landed = grounded;
    // a scenario without jumps neither compares nor writes the jump key, unless the run records
    // free play
    let uses_jump = run.scenario.uses_jump() || run.camera == CameraControl::Free;
    let consumed = run.consumed.take().unwrap_or_default();
    let consumed = consumed
        .with_jump(uses_jump && consumed.jump)
        .with_look(look);
    // the movement scene's animation request this frame; its urn names the clip it plays
    let scene_anim = scene_anim.and_then(|anim| anim.active.as_ref());
    if let Some(request) = scene_anim.filter(|r| !r.src.is_empty()) {
        if !run.clip_names.contains_key(&request.urn) {
            run.clip_names
                .insert(request.urn.clone(), src_clip_name(&request.src));
        }
    }

    let mut outcome = None;
    match run.phase {
        Phase::Spawning | Phase::Starting => (),
        Phase::Settling {
            placed_at,
            ref mut still_since,
        } => {
            let settled = match run.start {
                StartCondition::Placed => {
                    placed_start(now - placed_at, run.scenario.settle, landed)
                }
                StartCondition::Still => {
                    let still = grounded
                        && horizontal_speed(step.actual_velocity) < STILL_SPEED
                        && horizontal_speed(step.requested_velocity) < STILL_SPEED;
                    let in_place = (position.xz() - run.spawn.xz()).length() < SPAWN_TOLERANCE
                        && yaw_difference(yaw_avatar, run.spawn_yaw).abs() < SPAWN_YAW_TOLERANCE;
                    if still && in_place {
                        let since = *still_since.get_or_insert(now);
                        now - since >= run.scenario.settle
                    } else {
                        *still_since = None;
                        if still && now - placed_at > RESPAWN_AFTER {
                            if run.spawns >= MAX_SPAWNS {
                                outcome = Some(Err(format!(
                                    "the player does not stay at the spawn: at {} facing {}",
                                    vector(position),
                                    num(yaw_avatar)
                                )));
                            } else {
                                run.phase = Phase::Spawning;
                            }
                        }
                        false
                    }
                }
            };
            if settled {
                run.start_position = Some(position);
                run.phase = match run.input {
                    InputSource::Keys(_) => Phase::Starting,
                    InputSource::External => Phase::Armed { since: now },
                };
            }
            if now - run.settle_started > WAIT_LIMIT && outcome.is_none() {
                outcome = Some(Err(format!(
                    "the player did not settle in {WAIT_LIMIT} s: at {} facing {}, grounded {grounded}",
                    vector(position),
                    num(yaw_avatar)
                )));
            }
        }
        Phase::Armed { since } => {
            if consumed.gait != Gait::Idle || consumed.jump {
                run.phase = Phase::Running { t0: now };
                run.started_utc = utc_now();
            } else if now - since > WAIT_LIMIT {
                outcome = Some(Err(format!("no movement input in {WAIT_LIMIT} s")));
            }
        }
        Phase::Running { .. } => (),
    }

    if let Phase::Running { t0 } = run.phase {
        let t = now - t0;
        let dt = time.delta_secs_f64();
        let i = run.frame_count();
        let expected = run.scenario.input_at(t);
        if i > 0 && dt > DROPPED_FRAME_FACTOR / run.fps as f64 {
            run.dropped += 1;
        }
        if !consumed.matches(&expected) {
            run.mismatches += 1;
        }
        let scene_ctx = scenes.get(movement.scene()).ok();
        let scene_tick = scene_ctx.is_some_and(|ctx| ctx.last_update_frame == frame.0);
        run.scene_ticks += scene_tick as u32;
        let camera = camera.single().ok();
        let yaw_camera = camera.map_or(f64::NAN, |(t, ..)| sdk_yaw(t.rotation));
        // the camera as its systems left it this frame
        let cam = match camera {
            Some((transform, camera, zoom, projection, collision)) => {
                let level = zoom.level();
                let cam = CameraFrame {
                    yaw: sdk_yaw(transform.rotation),
                    pitch: sdk_pitch(transform.rotation),
                    fov: match projection {
                        Projection::Perspective(p) => Some(p.fov.to_degrees() as f64),
                        _ => None,
                    },
                    pos: scene_position(transform.translation, run.base),
                    dist: level.map(|_| (collision.desired_distance, collision.collided_distance)),
                    level,
                    blending: zoom.blend_weight(),
                    override_id: match &camera.scene_override {
                        Some(CameraOverride::Cinematic(cine)) => scene_entities
                            .get(cine.origin)
                            .ok()
                            .map(|entity| entity.id.id),
                        _ => None,
                    },
                    aim_yaw: normalize_yaw(-(camera.yaw.to_degrees() as f64)),
                    aim_pitch: camera.pitch.to_degrees() as f64,
                };
                format!(",\"cam\":{}", cam_json(&cam))
            }
            None => ",\"cam\":null".into(),
        };
        // the player's full-body clips as they stand after this frame's animation; an
        // upper-body overlay's are not in `Clips` and stay out: the trace holds the base layer
        let anim = match anim_player.and_then(|p| animators.get(p.0).ok()) {
            Some((animator, clips, graph)) => {
                let graph = graphs.as_ref().and_then(|graphs| graphs.get(graph));
                let playing: Vec<PlayingClip> = animator
                    .playing_animations()
                    .filter_map(|(ix, active)| {
                        let (urn, _) = clips.named.iter().find(|(_, (node, _))| node == ix)?;
                        let duration = graph
                            .and_then(|graph| graph.get(*ix))
                            .and_then(|node| match &node.node_type {
                                AnimationNodeType::Clip(clip) => {
                                    animation_clips.as_ref().and_then(|assets| assets.get(clip))
                                }
                                _ => None,
                            })
                            .map_or(0.0, AnimationClip::duration);
                        Some(PlayingClip {
                            clip: clip_name(urn, &run.clip_names),
                            weight: active.weight(),
                            seek: active.seek_time(),
                            duration,
                            speed: if active.is_paused() {
                                0.0
                            } else {
                                active.speed()
                            },
                            ended: active.is_finished(),
                        })
                    })
                    .collect();
                format!(
                    ",\"anim\":{},\"anim_state\":{}",
                    anim_json(&playing),
                    anim_state_json(
                        scene_anim.map(|r| (r.src.as_str(), r.transition_seconds)),
                        &playing
                    ),
                )
            }
            None => ",\"anim\":null".into(),
        };
        run.frames.push(format!(
            concat!(
                "{{\"type\":\"frame\",\"i\":{},\"t\":{},\"dt\":{},\"in\":{},",
                "\"pos\":{},\"vel\":{},\"grounded\":{},",
                "\"yaw_avatar\":{},\"yaw_camera\":{},\"extra\":{{\"kind\":\"{}\",",
                "\"vel_requested\":{},\"vel_external\":{},\"scene_tick\":{}{}{}}}}}"
            ),
            i,
            num(t),
            num(dt),
            consumed.to_json(uses_jump),
            vector(position),
            sdk_vector(step.actual_velocity),
            grounded,
            num(yaw_avatar),
            num(yaw_camera),
            consumed.gait.name(),
            sdk_vector(step.requested_velocity),
            sdk_vector(step.external_velocity),
            scene_tick as u8,
            cam,
            anim,
        ));
        run.last_position = position;
        run.last_t = t;
        if run.scenario.ends_at(t) {
            outcome = Some(Ok(()));
        }
    }

    if let Some(outcome) = outcome {
        trace.end(outcome, config.as_deref_mut(), strategy.as_deref_mut());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::camera_look::{level_response, LookAxes, LookInput, DEFAULT_SENSITIVITY};
    use bevy::input::InputPlugin;
    use std::time::Duration;

    const JOG: &str = r#"{
      "format": 1, "id": "jog-W-hold2.0-release", "seed": 1, "fps": 60, "camera_yaw": 0,
      "settle": 1.0, "duration": 4.0,
      "events": [
        { "t": 0.0, "fwd": 1, "right": 0, "walk": false, "sprint": false },
        { "t": 2.0, "fwd": 0, "right": 0, "walk": false, "sprint": false }
      ]
    }"#;

    #[test]
    fn a_scenario_parses_with_its_defaults() {
        let scenario = Scenario::parse(JOG).unwrap();
        assert_eq!(scenario.id, "jog-W-hold2.0-release");
        assert_eq!(scenario.fps, 60);
        assert_eq!(scenario.events.len(), 2);
        let bare = Scenario::parse(
            r#"{"format":1,"id":"x","fps":30,"duration":1,"events":[{"t":0,"right":-1}]}"#,
        )
        .unwrap();
        assert_eq!(bare.settle, 1.0);
        assert_eq!(bare.camera_yaw, 0.0);
        assert_eq!(
            bare.input_at(0.0),
            InputStep {
                right: -1,
                ..default()
            }
        );
    }

    #[test]
    fn a_malformed_scenario_is_refused() {
        let with = |field: &str, value: &str| {
            let mut json: serde_json::Value = serde_json::from_str(JOG).unwrap();
            json[field] = serde_json::from_str(value).unwrap();
            Scenario::parse(&json.to_string())
        };
        assert!(with("format", "3").is_err());
        assert!(with("duration", "120.5").is_err());
        assert!(with("id", "\"../x\"").is_err());
        assert!(with("fps", "0").is_err());
        assert!(with("duration", "0").is_err());
        assert!(with("events", "[]").is_err());
        assert!(with("events", r#"[{"t":1},{"t":0.5}]"#).is_err());
        assert!(with("events", r#"[{"t":0,"fwd":2}]"#).is_err());
        assert!(Scenario::parse("{").is_err());
    }

    #[test]
    fn an_event_is_reached_a_tenth_of_a_millisecond_early() {
        let scenario = Scenario::parse(JOG).unwrap();
        let w = InputStep {
            fwd: 1,
            ..default()
        };
        assert_eq!(scenario.input_at(1.9998), w);
        assert_eq!(scenario.input_at(1.99995), InputStep::default());
        assert_eq!(scenario.input_at(-1.0), InputStep::default());
        assert!(!scenario.ends_at(3.9998));
        assert!(scenario.ends_at(3.99995));
    }

    #[test]
    fn consumed_input_is_normalised_and_gaited_as_the_movement_code_reads_it() {
        let diagonal = ConsumedInput::from_actions(true, false, false, true, false, true);
        assert!((diagonal.fwd - FRAC_1_SQRT_2).abs() < 1e-6);
        assert!((diagonal.right - FRAC_1_SQRT_2).abs() < 1e-6);
        assert_eq!(diagonal.gait, Gait::Run);
        assert!(diagonal.matches(&InputStep {
            fwd: 1,
            right: 1,
            walk: false,
            sprint: true,
            jump: false
        }));
        // a modifier alone moves nothing
        let walk_only = ConsumedInput::from_actions(false, false, false, false, true, false);
        assert_eq!(walk_only.gait, Gait::Idle);
        assert!(walk_only.matches(&InputStep {
            walk: true,
            ..default()
        }));
        // sprint wins over walk
        let both = ConsumedInput::from_actions(false, true, false, false, true, true);
        assert_eq!((both.fwd, both.gait), (-1.0, Gait::Run));
        assert!(!both.matches(&InputStep {
            fwd: -1,
            walk: true,
            ..default()
        }));
    }

    #[test]
    fn the_default_bindings_give_wasd_ctrl_shift_and_space() {
        let keys = MovementKeys::from_map(&InputMap::default()).unwrap();
        assert_eq!(
            keys.pressed(&InputStep {
                fwd: -1,
                right: 1,
                walk: true,
                sprint: true,
                jump: true
            }),
            vec![
                KeyCode::KeyS,
                KeyCode::KeyD,
                KeyCode::ControlLeft,
                KeyCode::ShiftLeft,
                KeyCode::Space
            ]
        );
        assert_eq!(logical_key(KeyCode::KeyW), Key::Character("w".into()));
        assert_eq!(logical_key(KeyCode::Space), Key::Space);
    }

    #[test]
    fn jump_is_a_held_key_off_by_default() {
        let scenario = Scenario::parse(
            r#"{"format":1,"id":"j","fps":60,"duration":2,
                "events":[{"t":0,"fwd":1},{"t":0.5,"fwd":1,"jump":true},{"t":0.6,"fwd":1,"jump":false}]}"#,
        )
        .unwrap();
        assert!(scenario.uses_jump());
        assert!(!Scenario::parse(JOG).unwrap().uses_jump());
        assert!(!scenario.input_at(0.4).jump);
        assert!(scenario.input_at(0.55).jump);
        assert!(!scenario.input_at(0.6).jump);
        let mut json: serde_json::Value = serde_json::from_str(JOG).unwrap();
        json["events"][0]["jump"] = "yes".into();
        assert!(Scenario::parse(&json.to_string()).is_err());
    }

    #[test]
    fn a_scenario_that_jumps_needs_a_jump_key() {
        let jumping = Scenario::parse(
            r#"{"format":1,"id":"j","fps":60,"duration":1,"events":[{"t":0,"jump":true}]}"#,
        )
        .unwrap();
        let mut map = InputMap::default();
        map.inputs.remove(&Action::Scene(CommonInputAction::IaJump));
        let unbound = MovementKeys::from_map(&map).unwrap();
        assert!(unbound.for_scenario(&jumping).is_err());
        assert!(unbound.for_scenario(&Scenario::parse(JOG).unwrap()).is_ok());
        let keys = MovementKeys::from_map(&InputMap::default()).unwrap();
        assert!(keys.for_scenario(&jumping).is_ok());
    }

    #[test]
    fn the_jump_key_counts_in_the_input_only_when_the_scenario_jumps() {
        let still = ConsumedInput::default();
        let jumping = still.with_jump(true);
        assert!(jumping.matches(&InputStep {
            jump: true,
            ..default()
        }));
        assert!(!jumping.matches(&InputStep::default()));
        assert!(!still.matches(&InputStep {
            jump: true,
            ..default()
        }));
        // without jumps, `in` has no jump key; the mouse the camera took is on every frame
        let jog = ConsumedInput::from_actions(true, false, false, false, false, false);
        assert_eq!(
            jog.to_json(false),
            r#"{"fwd":1.0,"right":0.0,"walk":false,"sprint":false,"look":[0.0,0.0]}"#
        );
        assert_eq!(
            jog.with_jump(true).to_json(true),
            r#"{"fwd":1.0,"right":0.0,"walk":false,"sprint":false,"jump":true,"look":[0.0,0.0]}"#
        );
        assert_eq!(
            jog.with_look(Vec2::new(2.5, -1.0)).to_json(true),
            r#"{"fwd":1.0,"right":0.0,"walk":false,"sprint":false,"jump":false,"look":[2.5,-1.0]}"#
        );
    }

    #[test]
    fn yaw_is_degrees_clockwise_from_north() {
        let facing = |yaw: f64| {
            sdk_yaw(
                Transform::IDENTITY
                    .looking_to(yaw_direction(yaw), Vec3::Y)
                    .rotation,
            )
        };
        assert!(facing(0.0).abs() < 1e-4);
        assert!((facing(90.0) - 90.0).abs() < 1e-4);
        assert!((facing(-45.0) + 45.0).abs() < 1e-4);
        assert_eq!(normalize_yaw(-180.0), 180.0);
        assert_eq!(normalize_yaw(270.0), -90.0);
        // the camera's engine yaw the recorder holds for an SDK yaw
        let camera = Quat::from_euler(EulerRot::YXZ, -(30f32.to_radians()), -0.3, 0.0);
        assert!((sdk_yaw(camera) - 30.0).abs() < 1e-3);
        // north is +z in the SDK, -z in the engine
        let base = IVec2::new(84, -6);
        let world = world_translation(Vec3::new(32.0, 0.0, 8.0), base);
        assert_eq!(world, Vec3::new(1376.0, 0.0, 88.0));
        assert_eq!(scene_position(world, base), Vec3::new(32.0, 0.0, 8.0));
    }

    #[test]
    fn numbers_are_written_short_and_finite() {
        assert_eq!(num(0.0), "0.0");
        assert_eq!(num(-0.0000001), "0.0");
        assert_eq!(num(1.0 / 60.0), "0.016667");
        assert_eq!(num(-2.5), "-2.5");
        assert_eq!(num(f64::NAN), "null");
    }

    /// Runs `frames` frames 1/60 s apart with a run already at t = 0 on the first, and returns
    /// whether W was down in each.
    fn w_by_frame(scenario: &str, frames: usize) -> Vec<bool> {
        key_by_frame(scenario, frames, KeyCode::KeyW)
    }

    /// Runs `frames` frames 1/60 s apart with a run already at t = 0 on the first, and returns
    /// whether `key` was down in each.
    fn key_by_frame(scenario: &str, frames: usize, key: KeyCode) -> Vec<bool> {
        let mut app = App::new();
        app.add_plugins((bevy::time::TimePlugin, InputPlugin))
            .insert_resource(TimeUpdateStrategy::ManualDuration(Duration::from_secs_f64(
                1.0 / 60.0,
            )))
            .init_resource::<MovementTrace>()
            .add_event::<RpcCallEvent>()
            .add_systems(PreUpdate, press_scenario_keys.before(InputSystem));
        app.update();
        let scenario = Scenario::parse(scenario).unwrap();
        let keys = MovementKeys::from_map(&InputMap::default()).unwrap();
        app.world_mut().resource_mut::<MovementTrace>().run = Some(test_run(scenario, keys));
        (0..frames)
            .map(|_| {
                app.update();
                app.world().resource::<ButtonInput<KeyCode>>().pressed(key)
            })
            .collect()
    }

    fn test_run(scenario: Scenario, keys: MovementKeys) -> Run {
        Run {
            fps: scenario.fps,
            scenario,
            repeat: 1,
            input: InputSource::Keys(keys),
            start: StartCondition::Still,
            camera: CameraControl::Held,
            fixed_dt: true,
            previous_fps: None,
            base: IVec2::ZERO,
            spawn: Vec3::ZERO,
            spawn_yaw: 0.0,
            realm: String::new(),
            scene: String::new(),
            client_version: String::new(),
            animations: None,
            camera_mode: "third_person",
            cam_sensitivity: 5.0,
            cam_smoothing: "Smoothed",
            phase: Phase::Starting,
            spawns: 0,
            settle_started: 0.0,
            started_utc: String::new(),
            consumed: None,
            frames: Vec::new(),
            drained: 0,
            header_drained: false,
            dropped: 0,
            mismatches: 0,
            scene_ticks: 0,
            clip_names: HashMap::default(),
            start_position: None,
            last_position: Vec3::ZERO,
            last_t: 0.0,
        }
    }

    #[test]
    fn keys_follow_the_scenario_by_frame_time() {
        // a tap of 0.1 s at 60 fps: down at t = 0 .. 5/60, up from t = 6/60 = 0.1
        let tap = r#"{"format":1,"id":"tap","fps":60,"duration":0.5,
            "events":[{"t":0,"fwd":1},{"t":0.1}]}"#;
        let w = w_by_frame(tap, 9);
        assert_eq!(
            w,
            vec![true, true, true, true, true, true, false, false, false]
        );
    }

    #[test]
    fn the_jump_key_follows_the_scenario_by_frame_time() {
        // jump held from t = 0.05 (frame 3) to t = 0.1 (frame 6), while W stays down
        let tap = r#"{"format":1,"id":"jump-tap","fps":60,"duration":0.5,
            "events":[{"t":0,"fwd":1},{"t":0.05,"fwd":1,"jump":true},{"t":0.1,"fwd":1}]}"#;
        assert_eq!(
            key_by_frame(tap, 9, KeyCode::Space),
            vec![false, false, false, true, true, true, false, false, false]
        );
        assert_eq!(w_by_frame(tap, 9), vec![true; 9]);
        // a scenario without jumps never presses the jump key
        assert_eq!(
            key_by_frame(
                r#"{"format":1,"id":"w","fps":60,"duration":0.5,"events":[{"t":0,"fwd":1}]}"#,
                4,
                KeyCode::Space
            ),
            vec![false; 4]
        );
    }

    #[test]
    fn keys_the_run_holds_are_released_when_it_ends() {
        let hold = r#"{"format":1,"id":"hold","fps":60,"duration":5,"events":[{"t":0,"fwd":1}]}"#;
        let mut app = App::new();
        app.add_plugins((bevy::time::TimePlugin, InputPlugin))
            .init_resource::<MovementTrace>()
            .add_event::<RpcCallEvent>()
            .add_systems(PreUpdate, press_scenario_keys.before(InputSystem));
        let scenario = Scenario::parse(hold).unwrap();
        let keys = MovementKeys::from_map(&InputMap::default()).unwrap();
        app.world_mut().resource_mut::<MovementTrace>().run = Some(test_run(scenario, keys));
        app.update();
        app.update();
        assert!(app
            .world()
            .resource::<ButtonInput<KeyCode>>()
            .pressed(KeyCode::KeyW));
        app.world_mut()
            .resource_mut::<MovementTrace>()
            .end(Err("stopped".into()), None, None);
        app.update();
        assert!(!app
            .world()
            .resource::<ButtonInput<KeyCode>>()
            .pressed(KeyCode::KeyW));
        assert!(app.world().resource::<MovementTrace>().held.is_empty());
    }

    #[test]
    fn a_trace_is_a_header_frames_and_a_footer() {
        let scenario = Scenario::parse(JOG).unwrap();
        let mut run = test_run(
            scenario,
            MovementKeys::from_map(&InputMap::default()).unwrap(),
        );
        run.frames.push("{\"type\":\"frame\",\"i\":0}".into());
        run.dropped = 1;
        run.mismatches = 2;
        let text = run.finish();
        let lines: Vec<serde_json::Value> = text
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines.len(), 3);
        assert_eq!(lines[0]["type"], "header");
        assert_eq!(lines[0]["client"], "bevy");
        assert_eq!(lines[0]["scenario"], "jog-W-hold2.0-release");
        assert_eq!(lines[0]["fps_target"], 60);
        assert_eq!(lines[0]["extra"]["dt_mode"], "fixed");
        assert_eq!(lines[0]["extra"]["input_seam"], "keyboard");
        assert_eq!(lines[2]["type"], "footer");
        assert_eq!(lines[2]["frames"], 1);
        assert_eq!(lines[2]["dropped"], 1);
        assert_eq!(lines[2]["extra"]["input_mismatch_frames"], 2);
        assert_eq!(run.file_name(), "jog-W-hold2.0-release__fps60__r1.jsonl");
        // a run that waits for the player to stand still keeps the earlier header
        assert!(lines[0]["extra"].get("start").is_none());
        run.start = StartCondition::Placed;
        let header: serde_json::Value =
            serde_json::from_str(run.finish().lines().next().unwrap()).unwrap();
        assert_eq!(header["extra"]["start"], "placed");
        // a camera held at one yaw keeps the earlier header too
        assert!(header["extra"].get("camera_control").is_none());
        // the camera settings the run started with
        assert_eq!(header["extra"]["cam_sensitivity"], 5.0);
        assert_eq!(header["extra"]["cam_smoothing"], "Smoothed");
        run.camera = CameraControl::Free;
        let header: serde_json::Value =
            serde_json::from_str(run.finish().lines().next().unwrap()).unwrap();
        assert_eq!(header["extra"]["camera_control"], "free");
        run.camera = CameraControl::Held;
        run.scenario = Scenario::parse(LOOK).unwrap();
        let header: serde_json::Value =
            serde_json::from_str(run.finish().lines().next().unwrap()).unwrap();
        assert_eq!(header["extra"]["camera_control"], "look");
        run.scenario = Scenario::parse(TRACK).unwrap();
        let header: serde_json::Value =
            serde_json::from_str(run.finish().lines().next().unwrap()).unwrap();
        assert_eq!(header["extra"]["camera_control"], "track");
        assert_eq!(header["format"], FORMAT);
        // the frames' animation is told from the offline replay's by its source
        assert!(header["extra"]["anim_source"]
            .as_str()
            .is_some_and(|source| source.starts_with("capture:")));
    }

    #[test]
    fn a_drained_run_hands_out_each_line_once() {
        let mut run = test_run(
            Scenario::parse(JOG).unwrap(),
            MovementKeys::from_map(&InputMap::default()).unwrap(),
        );
        let frame = |i: usize| format!("{{\"type\":\"frame\",\"i\":{i}}}");
        // nothing before t = 0
        assert_eq!(run.drain(), "");
        run.phase = Phase::Running { t0: 0.0 };
        let whole = {
            let mut whole = test_run(
                Scenario::parse(JOG).unwrap(),
                MovementKeys::from_map(&InputMap::default()).unwrap(),
            );
            whole.frames = (0..5).map(frame).collect();
            whole.finish()
        };
        run.frames = (0..2).map(frame).collect();
        let first = run.drain();
        assert_eq!(first.lines().count(), 3);
        assert_eq!(run.drain(), "");
        run.frames = (2..5).map(frame).collect();
        assert_eq!(run.frame_count(), 5);
        assert_eq!(run.summary()["frames"], 5);
        let second = run.drain();
        let rest = run.finish();
        assert_eq!(format!("{first}{second}{rest}"), whole);
    }

    const TRACK: &str = r#"{
      "format": 2, "id": "free-play-1", "fps": 60, "settle": 1.0, "duration": 300,
      "events": [{ "t": 0.0, "fwd": 1 }, { "t": 0.05 }],
      "camera": [
        { "t": 0.0, "yaw": 170, "pitch": -10 },
        { "t": 0.05, "yaw": 190, "pitch": 10 },
        { "t": 0.1, "yaw": -150, "pitch": 10 }
      ]
    }"#;

    #[test]
    fn a_camera_track_needs_format_2_which_runs_up_to_an_hour() {
        let track = Scenario::parse(TRACK).unwrap();
        assert_eq!(track.camera.len(), 3);
        assert_eq!(Scenario::parse(JOG).unwrap().camera, vec![]);
        let with = |field: &str, value: &str| {
            let mut json: serde_json::Value = serde_json::from_str(TRACK).unwrap();
            json[field] = serde_json::from_str(value).unwrap();
            Scenario::parse(&json.to_string())
        };
        // format 1 neither carries a track nor runs past 120 s
        assert!(with("format", "1").is_err());
        assert!(with("camera", "[]").is_ok());
        let mut json: serde_json::Value = serde_json::from_str(JOG).unwrap();
        json["format"] = 2.into();
        json["duration"] = 3600.into();
        assert!(Scenario::parse(&json.to_string()).is_ok());
        json["duration"] = 3600.5.into();
        assert!(Scenario::parse(&json.to_string()).is_err());
        // samples in order, a finite yaw, pitch on all or none and within a quarter turn
        assert!(with("camera", r#"[{"t":1,"yaw":0},{"t":0.5,"yaw":0}]"#).is_err());
        assert!(with("camera", r#"[{"t":0,"yaw":null}]"#).is_err());
        assert!(with("camera", r#"[{"t":0,"yaw":0,"pitch":5},{"t":1,"yaw":0}]"#).is_err());
        assert!(with("camera", r#"[{"t":0,"yaw":0},{"t":1,"yaw":0,"pitch":5}]"#).is_err());
        assert!(with("camera", r#"[{"t":0,"yaw":0,"pitch":91}]"#).is_err());
        assert!(with("camera", r#"[{"t":0,"yaw":720},{"t":1,"yaw":-30}]"#).is_ok());
    }

    #[test]
    fn the_camera_track_is_interpolated_the_short_way_round() {
        let track = Scenario::parse(TRACK).unwrap();
        let close = |a: f64, b: f64| (a - b).abs() < 1e-9;
        let at = |t: f64| track.camera_at(t).unwrap();
        // held before the first sample and after the last
        assert!(close(at(-1.0).yaw, 170.0) && at(-1.0).pitch == Some(-10.0));
        assert!(close(at(9.0).yaw, -150.0));
        // 170 to 190 crosses south, through 180, not back through north
        assert!(close(at(0.025).yaw, 180.0));
        assert!(close(at(0.0125).yaw, 175.0));
        assert!(close(at(0.0375).yaw, -175.0));
        assert!(close(at(0.025).pitch.unwrap(), 0.0));
        // 190 (-170) to -150
        assert!(close(at(0.075).yaw, -160.0));
        assert_eq!(Scenario::parse(JOG).unwrap().camera_at(0.0), None);
    }

    /// Plays `scenario` from t = 0 for `frames` frames at its frame rate with a fixed clock, and
    /// returns each frame's time, the input the keys held give and the camera's SDK yaw and
    /// pitch (degrees).
    fn replay(scenario: Scenario, frames: usize) -> Vec<(f64, ConsumedInput, f64, f64)> {
        let fps = scenario.fps as f64;
        let mut app = App::new();
        app.add_plugins((bevy::time::TimePlugin, InputPlugin))
            .insert_resource(TimeUpdateStrategy::ManualDuration(Duration::from_secs_f64(
                1.0 / fps,
            )))
            .init_resource::<MovementTrace>()
            .add_event::<RpcCallEvent>()
            .add_systems(PreUpdate, press_scenario_keys.before(InputSystem))
            .add_systems(Update, drive_camera);
        app.world_mut().spawn(PrimaryCamera::default());
        app.update();
        let keys = MovementKeys::from_map(&InputMap::default()).unwrap();
        app.world_mut().resource_mut::<MovementTrace>().run = Some(test_run(scenario, keys));
        (0..frames)
            .map(|_| {
                app.update();
                let world = app.world_mut();
                let t = match world
                    .resource::<MovementTrace>()
                    .run
                    .as_ref()
                    .unwrap()
                    .phase
                {
                    Phase::Running { t0 } => world.resource::<Time>().elapsed_secs_f64() - t0,
                    _ => f64::NAN,
                };
                let down = |key| world.resource::<ButtonInput<KeyCode>>().pressed(key);
                let input = ConsumedInput::from_actions(
                    down(keys.forward),
                    down(keys.backward),
                    down(keys.left),
                    down(keys.right),
                    down(keys.walk),
                    down(keys.sprint),
                )
                .with_jump(keys.jump.is_some_and(down));
                let camera = world.query::<&PrimaryCamera>().single(world).unwrap();
                (
                    t,
                    input,
                    normalize_yaw(-(camera.yaw.to_degrees() as f64)),
                    camera.pitch.to_degrees() as f64,
                )
            })
            .collect()
    }

    #[test]
    fn the_camera_follows_the_track_by_frame_time() {
        // 60 fps: W down in frames 0 to 2; the camera turns from 170 through 180 to -170 at
        // t = 0.05 (frame 3), then on to -150
        let frames = replay(Scenario::parse(TRACK).unwrap(), 7);
        let w = |fwd| InputStep { fwd, ..default() };
        for (i, (t, input, yaw, pitch)) in frames.iter().enumerate() {
            let expected = Scenario::parse(TRACK).unwrap().camera_at(*t).unwrap();
            // the clock steps in whole nanoseconds
            assert!((t - i as f64 / 60.0).abs() < 1e-6, "frame {i} at {t}");
            assert!(input.matches(&w((i < 3) as i8)), "frame {i}: {input:?}");
            assert!(
                yaw_difference(*yaw, expected.yaw).abs() < 1e-3,
                "frame {i}: {yaw}"
            );
            assert!(
                (pitch - expected.pitch.unwrap()).abs() < 1e-3,
                "frame {i}: {pitch}"
            );
        }
        assert!((frames[0].2 - 170.0).abs() < 1e-3);
        assert!(yaw_difference(frames[3].2, -170.0).abs() < 1e-3);
        // without a track the camera holds the scenario's yaw and leaves the pitch alone
        let held = replay(Scenario::parse(JOG).unwrap(), 2);
        assert!(held.iter().all(|f| f.2.abs() < 1e-6 && f.3 == 0.0));
    }

    /// Plays a scenario against the recorded trace it was made from and checks each frame's
    /// keys and camera against the trace's: `MOVEMENT_TRACE_REPLAY_TRACE` (a `--camera free`
    /// trace, its lines joined in order) and `MOVEMENT_TRACE_REPLAY_SCENARIO` (the scenario).
    /// A frame expects the input of the last recorded frame at or before its time and the
    /// camera interpolated between the recorded frames around it, within 0.1 degrees.
    #[test]
    #[ignore = "needs a recorded trace and its scenario"]
    fn a_scenario_made_from_a_free_play_trace_replays_its_keys_and_camera() {
        let read = |var: &str| {
            std::fs::read_to_string(std::env::var(var).unwrap_or_else(|_| panic!("{var} unset")))
                .unwrap()
        };
        let scenario = Scenario::parse(&read("MOVEMENT_TRACE_REPLAY_SCENARIO")).unwrap();
        let recorded: Vec<serde_json::Value> = read("MOVEMENT_TRACE_REPLAY_TRACE")
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .filter(|l: &serde_json::Value| l["type"] == "frame")
            .collect();
        assert!(!recorded.is_empty(), "no frames in the trace");
        let f = |v: &serde_json::Value| v.as_f64().unwrap();
        let step = |frame: &serde_json::Value| {
            let sign = |v: f64| (v > 0.5) as i8 - (v < -0.5) as i8;
            let input = &frame["in"];
            InputStep {
                fwd: sign(f(&input["fwd"])),
                right: sign(f(&input["right"])),
                walk: input["walk"] == true,
                sprint: input["sprint"] == true,
                jump: input["jump"] == true,
            }
        };
        let count = (scenario.duration * scenario.fps as f64).round() as usize + 1;
        let mut wrong = Vec::new();
        for (t, input, yaw, pitch) in replay(scenario, count) {
            let next = recorded.partition_point(|r| f(&r["t"]) <= t + EVENT_EPSILON);
            let at = &recorded[next.max(1) - 1];
            if !input.matches(&step(at)) {
                wrong.push(format!("t {t:.4}: keys {input:?}, recorded {}", at["in"]));
            }
            let b = &recorded[next.min(recorded.len() - 1)];
            let (ta, tb) = (f(&at["t"]), f(&b["t"]));
            let k = if tb > ta {
                ((t - ta) / (tb - ta)).clamp(0.0, 1.0)
            } else {
                0.0
            };
            let (ca, cb) = (&at["extra"]["cam"], &b["extra"]["cam"]);
            let want_yaw = f(&ca["yaw"]) + yaw_difference(f(&cb["yaw"]), f(&ca["yaw"])) * k;
            let want_pitch = f(&ca["pitch"]) + (f(&cb["pitch"]) - f(&ca["pitch"])) * k;
            if yaw_difference(yaw, want_yaw).abs() > 0.1 || (pitch - want_pitch).abs() > 0.1 {
                wrong.push(format!(
                    "t {t:.4}: camera {yaw:.3}/{pitch:.3}, recorded {want_yaw:.3}/{want_pitch:.3}"
                ));
            }
        }
        assert!(
            wrong.is_empty(),
            "{} of {count} frames differ:\n{}",
            wrong.len(),
            wrong[..wrong.len().min(20)].join("\n")
        );
    }

    fn clip(name: &str, weight: f32, seek: f32, duration: f32) -> PlayingClip {
        PlayingClip {
            clip: name.into(),
            weight,
            seek,
            duration,
            speed: 1.0,
            ended: false,
        }
    }

    #[test]
    fn the_animation_is_written_in_the_unity_recorders_layout() {
        // weights over their sum, heaviest first; the phase is the fractional part of the
        // clip's time; w and t to 4 decimals, speed to 3
        let crossfade = [clip("Jog", 0.25, 2.0, 1.6), clip("Walk", 0.5, 3.3, 1.2)];
        assert_eq!(
            anim_json(&crossfade),
            concat!(
                r#"[{"clip":"Walk","w":0.6667,"t":0.75,"speed":1.0},"#,
                r#"{"clip":"Jog","w":0.3333,"t":0.25,"speed":1.0}]"#
            )
        );
        assert_eq!(anim_json(&[]), "[]");
        // a clip without weight is left out, the speed keeps its sign
        let reversed = PlayingClip {
            speed: -0.5,
            ..clip("Walk", 1.0, 0.3, 1.2)
        };
        assert_eq!(
            anim_json(&[reversed, clip("Idle", 0.0, 0.0, 2.0)]),
            r#"[{"clip":"Walk","w":1.0,"t":0.25,"speed":-0.5}]"#
        );
    }

    #[test]
    fn an_ended_clip_holds_its_phase_below_one_and_a_loop_wraps() {
        let ended = PlayingClip {
            ended: true,
            ..clip("Jump_Start", 1.0, 0.9, 0.9)
        };
        assert_eq!(
            anim_json(&[ended]),
            r#"[{"clip":"Jump_Start","w":1.0,"t":0.9999,"speed":1.0}]"#
        );
        // a loop a hair before its end rounds to its start, not to 1
        assert_eq!(
            anim_json(&[clip("Walk", 1.0, 0.99999, 1.0)]),
            r#"[{"clip":"Walk","w":1.0,"t":0.0,"speed":1.0}]"#
        );
        // a clip of no length has phase 0
        assert_eq!(clip("Walk", 1.0, 0.5, 0.0).phase(), 0.0);
    }

    #[test]
    fn clips_under_one_name_are_one_entry() {
        let clips = [
            clip("Walk", 0.375, 0.1, 1.0),
            clip("Idle", 0.5, 0.0, 2.0),
            clip("Walk", 0.125, 0.6, 1.0),
        ];
        // summed weight, the heavier one's phase; a tie goes by name
        assert_eq!(
            anim_json(&clips),
            concat!(
                r#"[{"clip":"Idle","w":0.5,"t":0.0,"speed":1.0},"#,
                r#"{"clip":"Walk","w":0.5,"t":0.1,"speed":1.0}]"#
            )
        );
    }

    #[test]
    fn the_animation_state_holds_the_scenes_request_and_the_raw_weight_sum() {
        let clips = [clip("Jog", 0.25, 0.0, 1.0), clip("Walk", 0.5, 0.0, 1.0)];
        assert_eq!(
            anim_state_json(Some(("assets/animations/Walk.glb", 0.2)), &clips),
            r#"{"src":"assets/animations/Walk.glb","transition":0.2,"wsum":0.75}"#
        );
        assert_eq!(
            anim_state_json(None, &[]),
            r#"{"src":null,"transition":null,"wsum":0.0}"#
        );
    }

    #[test]
    fn a_clip_is_named_by_the_scenes_file_or_by_its_urn() {
        assert_eq!(
            src_clip_name("assets/animations/DoubleJump_Base2.glb"),
            "DoubleJump_Base2"
        );
        assert_eq!(src_clip_name("Walk.GLB"), "Walk");
        assert_eq!(src_clip_name(r"assets\Run.glb"), "Run");
        assert_eq!(src_clip_name("Idle"), "Idle");
        assert_eq!(src_clip_name("glb"), "glb");
        let mut names = HashMap::default();
        names.insert("urn:scene-emote:a-b-false".to_string(), "Walk".to_string());
        assert_eq!(clip_name("urn:scene-emote:a-b-false", &names), "Walk");
        assert_eq!(clip_name("Idle_Male", &names), "Idle_Male");
    }

    #[test]
    fn a_placed_start_waits_for_the_settle_and_the_ground_but_not_for_stillness() {
        // never the placement's own frame, even with no settle
        assert!(!placed_start(0.0, 0.0, true));
        assert!(placed_start(1.0 / 60.0, 0.0, true));
        // the settle counts from the placement
        assert!(!placed_start(0.5, 1.0, true));
        assert!(placed_start(1.0, 1.0, true));
        // in the air it waits for the ground, then starts anyway
        assert!(!placed_start(1.0, 0.0, false));
        assert!(!placed_start(GROUNDED_WAIT - 0.01, 0.0, false));
        assert!(placed_start(GROUNDED_WAIT, 0.0, false));
        assert!(placed_start(1.0 + GROUNDED_WAIT, 1.0, false));
    }

    const LOOK: &str = r#"{
      "format": 2, "id": "look-right-1s", "fps": 60, "settle": 1.0, "duration": 2,
      "events": [{ "t": 0.0 }],
      "look": [{ "t0": 0.0, "t1": 1.0, "dx_per_s": 600 }]
    }"#;

    #[test]
    fn a_look_track_needs_format_2_no_camera_track_and_segments_in_order() {
        let look = Scenario::parse(LOOK).unwrap();
        assert!(look.has_look());
        assert!(!Scenario::parse(TRACK).unwrap().has_look());
        assert_eq!(
            look.look,
            vec![LookSegment {
                t0: 0.0,
                t1: 1.0,
                dx_per_s: 600.0,
                dy_per_s: 0.0
            }]
        );
        let with = |field: &str, value: &str| {
            let mut json: serde_json::Value = serde_json::from_str(LOOK).unwrap();
            json[field] = serde_json::from_str(value).unwrap();
            Scenario::parse(&json.to_string())
        };
        assert!(with("format", "1").is_err());
        assert!(with("camera", r#"[{"t":0,"yaw":0}]"#).is_err());
        // segments may touch but not overlap, and end after they start
        assert!(with(
            "look",
            r#"[{"t0":0,"t1":1},{"t0":1,"t1":2,"dy_per_s":-50}]"#
        )
        .is_ok());
        assert!(with("look", r#"[{"t0":0,"t1":1},{"t0":0.5,"t1":2}]"#).is_err());
        assert!(with("look", r#"[{"t0":1,"t1":1}]"#).is_err());
        assert!(with("look", r#"[{"t0":-1,"t1":1}]"#).is_err());
        assert!(with("look", r#"[{"t0":0}]"#).is_err());
    }

    #[test]
    fn a_look_track_moves_the_mouse_by_the_time_each_segment_covers() {
        let mut look = Scenario::parse(LOOK).unwrap();
        look.look.push(LookSegment {
            t0: 1.5,
            t1: 2.0,
            dx_per_s: 0.0,
            dy_per_s: -100.0,
        });
        assert_eq!(look.look_between(-1.0 / 60.0, 0.0), Vec2::ZERO);
        assert_eq!(look.look_between(0.0, 0.5), Vec2::new(300.0, 0.0));
        let edge = look.look_between(0.9, 1.1);
        assert!((edge.x - 60.0).abs() < 1e-3, "{edge}");
        assert_eq!(look.look_between(1.0, 1.5), Vec2::ZERO);
        let both = look.look_between(0.0, 3.0);
        assert!((both - Vec2::new(600.0, -50.0)).length() < 1e-3, "{both}");
    }

    /// Runs `frames` frames at `fps` with a run at t = 0 on the first, and returns each frame's
    /// delta (s) and the mouse motion the window's events carried in it.
    fn look_by_frame(scenario: Scenario, fps: f64, frames: usize) -> Vec<(f32, Vec2)> {
        #[derive(Resource, Default)]
        struct Fed(Vec<(f32, Vec2)>);

        fn collect(time: Res<Time>, mut motion: EventReader<MouseMotion>, mut fed: ResMut<Fed>) {
            let delta = motion.read().map(|motion| motion.delta).sum::<Vec2>();
            fed.0.push((time.delta_secs(), delta));
        }

        let mut app = App::new();
        app.add_plugins((bevy::time::TimePlugin, InputPlugin))
            .insert_resource(TimeUpdateStrategy::ManualDuration(Duration::from_secs_f64(
                1.0 / fps,
            )))
            .init_resource::<MovementTrace>()
            .init_resource::<Fed>()
            .add_event::<RpcCallEvent>()
            .add_systems(PreUpdate, press_scenario_keys.before(InputSystem))
            .add_systems(Update, collect);
        app.update();
        let keys = MovementKeys::from_map(&InputMap::default()).unwrap();
        app.world_mut().resource_mut::<MovementTrace>().run = Some(test_run(scenario, keys));
        app.world_mut().resource_mut::<Fed>().0.clear();
        for _ in 0..frames {
            app.update();
        }
        std::mem::take(&mut app.world_mut().resource_mut::<Fed>().0)
    }

    #[test]
    fn a_look_track_moves_the_mouse_by_its_speed_over_each_frames_time() {
        for fps in [30.0, 60.0, 144.0] {
            let mut scenario = Scenario::parse(LOOK).unwrap();
            scenario.look[0].dy_per_s = 300.0;
            let fed = look_by_frame(scenario, fps, (1.5 * fps) as usize);
            // t = 0 is the first frame: the time its delta covers lies before the track
            assert_eq!(fed[0].1, Vec2::ZERO, "{fps}");
            // inside the track each frame moves the mouse its speed over the frame's time; the
            // track's up is the window's negative dy
            let (dt, delta) = fed[(0.5 * fps) as usize];
            assert!(
                (delta - Vec2::new(600.0, -300.0) * dt).length() < 1e-3,
                "{fps}: {delta} in {dt}"
            );
            // the whole track, whatever the frame rate
            let total: Vec2 = fed.iter().map(|(_, delta)| *delta).sum();
            assert!(
                (total - Vec2::new(600.0, -300.0)).length() < 1e-2,
                "{fps}: {total}"
            );
        }
    }

    /// A look track's mouse, frame by frame as the window delivers it, turns the third-person
    /// camera by the level's gain, eased in over its acceleration time and run on over its
    /// deceleration time once the mouse stops: 600 units in 1 s at 0.1 degree a unit.
    #[test]
    fn a_look_track_turns_the_camera_by_the_levels_gain_and_ease() {
        let fps = 60.0;
        let fed = look_by_frame(Scenario::parse(LOOK).unwrap(), fps, 2 * fps as usize);
        let level = Some(CameraZoomLevel::ThirdPerson);
        let mut axes = LookAxes::default();
        let mut turned = 0.0f64;
        for &(dt, pointer) in &fed {
            let turn = axes.turn(
                level,
                LookInput {
                    pointer,
                    other: Vec2::ZERO,
                },
                0.0,
                DEFAULT_SENSITIVITY,
                CameraSmoothing::Smoothed,
                dt,
            );
            turned += turn.x as f64;
        }
        // each frame of motion closes the part of the gap to the asked speed that an ease
        // closing it to 1% (ln 0.01) over its time closes in a frame; the turn is that frame's
        // speed over its time
        let [yaw, _] = level_response(level);
        let dt = 1.0 / fps;
        let frames = fps;
        let ease = |time: f32| (-4.605_170_2 / time as f64 * dt).exp();
        let (rise, fall) = (ease(yaw.accel), ease(yaw.decel));
        // radians a second asked, the camera's yaw turning left positive
        let speed = -600.0 * yaw.gain as f64;
        let held = speed * dt * (frames - rise * (1.0 - rise.powf(frames)) / (1.0 - rise));
        let run_on = speed * (1.0 - rise.powf(frames)) * dt * fall / (1.0 - fall);
        assert!(
            (turned - (held + run_on)).abs() < 1e-4,
            "{turned} against {}",
            held + run_on
        );
        let degrees = turned.to_degrees();
        assert!(degrees < -60.0 && degrees > -61.0, "{degrees}");
    }

    /// A look track's `dy` counts up positive, as Unity's `Mouse.delta` does: fed through the
    /// window it pitches the camera up, and the camera's take reads back as the track's.
    #[test]
    fn a_look_tracks_up_pitches_the_camera_up() {
        let fps = 60.0;
        let mut scenario = Scenario::parse(LOOK).unwrap();
        scenario.look[0].dx_per_s = 0.0;
        scenario.look[0].dy_per_s = 100.0;
        let fed = look_by_frame(scenario, fps, 30);
        // the frame's take, as `in.look` records it
        let (dt, pointer) = fed[10];
        assert!(
            (flip_dy(pointer) - Vec2::new(0.0, 100.0 * dt)).length() < 1e-3,
            "{pointer} in {dt}"
        );
        let mut axes = LookAxes::default();
        let mut pitched = 0.0f32;
        for &(dt, pointer) in &fed {
            pitched += axes
                .turn(
                    Some(CameraZoomLevel::FirstPerson),
                    LookInput {
                        pointer,
                        other: Vec2::ZERO,
                    },
                    0.0,
                    DEFAULT_SENSITIVITY,
                    CameraSmoothing::Smoothed,
                    dt,
                )
                .y;
        }
        assert!(pitched > 0.0, "{pitched}");
    }

    #[test]
    fn a_look_track_holds_the_camera_only_before_t0() {
        let mut app = App::new();
        app.add_plugins(bevy::time::TimePlugin)
            .init_resource::<MovementTrace>()
            .add_systems(Update, drive_camera);
        let camera = app.world_mut().spawn(PrimaryCamera::default()).id();
        let mut run = test_run(
            Scenario::parse(LOOK).unwrap(),
            MovementKeys::from_map(&InputMap::default()).unwrap(),
        );
        run.scenario.camera_yaw = 90.0;
        run.phase = Phase::Settling {
            placed_at: 0.0,
            still_since: None,
        };
        app.world_mut().resource_mut::<MovementTrace>().run = Some(run);
        app.update();
        let yaw = |app: &App| app.world().get::<PrimaryCamera>(camera).unwrap().yaw;
        assert!(
            (yaw(&app) + 90f32.to_radians()).abs() < 1e-6,
            "{}",
            yaw(&app)
        );
        // from t = 0 the mouse turns it
        app.world_mut()
            .resource_mut::<MovementTrace>()
            .run
            .as_mut()
            .unwrap()
            .phase = Phase::Running { t0: 0.0 };
        app.world_mut()
            .get_mut::<PrimaryCamera>(camera)
            .unwrap()
            .yaw = 0.25;
        app.update();
        assert_eq!(yaw(&app), 0.25);
    }

    #[test]
    fn a_look_track_holds_the_cameras_cursor_lock() {
        let locked = |scenario: &str| {
            let mut app = App::new();
            app.init_resource::<MovementTrace>()
                .init_resource::<CursorLocks>()
                .add_systems(Update, hold_camera_lock);
            app.world_mut().resource_mut::<MovementTrace>().run = Some(test_run(
                Scenario::parse(scenario).unwrap(),
                MovementKeys::from_map(&InputMap::default()).unwrap(),
            ));
            app.update();
            app.world()
                .resource::<CursorLocks>()
                .0
                .contains(CAMERA_CURSOR_LOCK)
        };
        assert!(locked(LOOK));
        assert!(!locked(JOG));
    }

    #[test]
    fn the_camera_is_written_in_the_shared_layout() {
        let orbit = CameraFrame {
            yaw: 90.0,
            pitch: -10.5,
            fov: Some(75.0),
            pos: Vec3::new(1.0, 2.5, -3.0),
            dist: Some((3.5, 2.0)),
            level: Some(CameraZoomLevel::Drone),
            blending: Some(0.25),
            override_id: None,
            aim_yaw: 90.0,
            aim_pitch: 20.0,
        };
        let json: serde_json::Value = serde_json::from_str(&cam_json(&orbit)).unwrap();
        assert_eq!(json["yaw"], 90.0);
        assert_eq!(json["pitch"], -10.5);
        assert_eq!(json["fov"], 75.0);
        assert_eq!(json["pos"], serde_json::json!([1.0, 2.5, -3.0]));
        assert_eq!(json["dist"]["desired"], 3.5);
        assert_eq!(json["dist"]["actual"], 2.0);
        assert_eq!(json["level"], "drone");
        assert_eq!(json["blending"], 0.25);
        assert!(json["override"].is_null());
        assert_eq!(json["aim"]["pitch"], 20.0);
        // a scene's camera: no level, distance or blend, and the scene entity holding the view
        let scene = CameraFrame {
            dist: None,
            level: None,
            blending: None,
            override_id: Some(512),
            ..orbit
        };
        let json: serde_json::Value = serde_json::from_str(&cam_json(&scene)).unwrap();
        assert!(json["dist"].is_null());
        assert!(json["level"].is_null());
        assert!(json["blending"].is_null());
        assert_eq!(json["override"], 512);
        // the level names the shared format uses
        let level = |level| {
            let cam = CameraFrame {
                level: Some(level),
                ..orbit
            };
            serde_json::from_str::<serde_json::Value>(&cam_json(&cam)).unwrap()["level"].clone()
        };
        assert_eq!(level(CameraZoomLevel::FirstPerson), "first");
        assert_eq!(level(CameraZoomLevel::ThirdPerson), "third");
    }

    #[test]
    fn pitch_is_degrees_up_from_level() {
        let up = Quat::from_euler(EulerRot::YXZ, 1.2, 30f32.to_radians(), 0.0);
        assert!((sdk_pitch(up) - 30.0).abs() < 1e-3);
        let down = Quat::from_euler(EulerRot::YXZ, -0.4, -45f32.to_radians(), 0.0);
        assert!((sdk_pitch(down) + 45.0).abs() < 1e-3);
    }
}
