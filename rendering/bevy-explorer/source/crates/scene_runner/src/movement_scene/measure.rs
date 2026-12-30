//! Measurement only, never merged: `/late_reply <off|poll-early|both|both-unlimited>` switches what the
//! engine does for the movement scene, and `/late_reply_trace` reads what each frame did. `off` is the main
//! branch's order, `poll-early` takes a late reply before the movement step, `both` also sends the
//! scene's tick before the loop. A mode takes effect as the next frame starts, so that no system that moved
//! runs twice in a frame, or not at all.

use std::{collections::VecDeque, time::Duration};

use bevy::{
    app::MainScheduleOrder,
    ecs::schedule::{ExecutorKind, ScheduleLabel},
    input::InputSystem,
    prelude::*,
};
use bevy_console::ConsoleCommand;
use common::{
    sets::{MovementSceneSets, PostUpdateSets, SceneSets},
    structs::NoRenderApp,
};
use console::DoAddConsoleCommand;
use input_manager::InputManagerSet;
use serde_json::json;
use web_time::Instant;

use crate::SceneUpdates;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Off,
    PollEarly,
    Both,
    /// `Both`, with the early tick's time left out of the scene loop's.
    BothUnlimited,
}

pub struct Measure {
    pub mode: Mode,
    pub next_mode: Mode,
    pub trace: ReplyTrace,
}

impl Default for Measure {
    fn default() -> Self {
        Self {
            mode: Mode::Both,
            next_mode: Mode::Both,
            trace: default(),
        }
    }
}

impl Measure {
    /// The movement scene occupies one of the `scene_threads` slots, as on the main branch.
    pub fn takes_a_slot(&self) -> bool {
        self.mode == Mode::Off
    }
}

/// Late replies are taken outside the loop.
pub fn takes_replies(updates: Res<SceneUpdates>) -> bool {
    updates.movement_scene.measure.mode != Mode::Off
}

/// The movement scene is sent its tick before the loop.
pub fn sends_early(updates: Res<SceneUpdates>) -> bool {
    let mode = updates.movement_scene.measure.mode;
    matches!(mode, Mode::Both | Mode::BothUnlimited)
}

/// The systems that send the scenes their input events, which keep what they remember of the last
/// frame when the mode moves them.
#[derive(ScheduleLabel, Clone, Debug, PartialEq, Eq, Hash)]
pub struct SceneEvents;

pub(crate) fn send_scene_events(world: &mut World) {
    world.run_schedule(SceneEvents);
}

fn ms(duration: Duration) -> f64 {
    duration.as_secs_f64() * 1000.0
}

/// A column of [`ReplyTrace`]. Times are milliseconds since the trace began, 0 when the frame has
/// none.
#[derive(Clone, Copy)]
pub enum Field {
    Frame,
    /// `Time::elapsed_secs_f64`, which stamps the ticks the frame sends.
    Elapsed,
    FrameStart,
    /// `SceneSets::Input` starts.
    InputStart,
    /// `SceneSets::Input` has ended.
    InputEnd,
    LoopStart,
    LoopEnd,
    /// The loop's budget, in milliseconds.
    Budget,
    /// The priority scene was sent the frame's tick.
    Sent,
    /// A tick's answer was received from it.
    Received,
    /// Milliseconds blocked for its answer after the loop.
    Waited,
    /// `SceneSets::PostLoop` has ended.
    PostLoopEnd,
    /// `Update` and the scene spawner have ended.
    UpdateEnd,
    /// The movement step starts.
    MovementStart,
    /// The movement step ran.
    Applied,
    /// The elapsed seconds of the tick whose movement it applied.
    AppliedTick,
    VelocityX,
    VelocityZ,
    /// W 1, A 2, S 4, D 8.
    Keys,
    /// Other scenes' ticks sent and answers received.
    OthersSent,
    OthersReceived,
    Mode,
    /// The frame's input is settled: `MovementSceneSets` starts.
    Settled,
    /// Milliseconds the movement scene's raycasts took in this frame, and how many.
    RaysMs,
    Rays,
    /// Milliseconds the early tick took to send.
    EarlySend,
}

const FIELDS: usize = Field::EarlySend as usize + 1;
/// Over two minutes at 120 frames a second.
const TRACE_FRAMES: usize = 16_000;
const TRACE_REPLY_FRAMES: usize = 1_000;

/// What each of the last [`TRACE_FRAMES`] frames did.
pub struct ReplyTrace {
    began: Instant,
    rows: VecDeque<[f64; FIELDS]>,
    /// Rows that have left `rows`.
    dropped: usize,
    row: [f64; FIELDS],
}

impl Default for ReplyTrace {
    fn default() -> Self {
        Self {
            began: Instant::now(),
            rows: VecDeque::new(),
            dropped: 0,
            row: [0.0; FIELDS],
        }
    }
}

impl ReplyTrace {
    pub fn set(&mut self, field: Field, value: f64) {
        self.row[field as usize] = value;
    }

    pub fn stamp(&mut self, field: Field) {
        self.set(field, ms(self.began.elapsed()));
    }

    pub(crate) fn count(&mut self, field: Field) {
        self.row[field as usize] += 1.0;
    }

    fn next_frame(&mut self) {
        if self.rows.len() == TRACE_FRAMES {
            self.rows.pop_front();
            self.dropped += 1;
        }
        self.rows.push_back(self.row);
        self.row = [0.0; FIELDS];
        self.stamp(Field::FrameStart);
    }
}

fn stamp(field: Field) -> impl FnMut(ResMut<SceneUpdates>) {
    move |mut updates| updates.movement_scene.measure.trace.stamp(field)
}

fn start_row(
    mut updates: ResMut<SceneUpdates>,
    frame: Res<bevy::diagnostic::FrameCount>,
    time: Res<Time>,
    keys: Option<Res<ButtonInput<KeyCode>>>,
) {
    let held: u32 = keys.map_or(0, |keys| {
        [KeyCode::KeyW, KeyCode::KeyA, KeyCode::KeyS, KeyCode::KeyD]
            .into_iter()
            .enumerate()
            .filter(|(_, key)| keys.pressed(*key))
            .map(|(bit, _)| 1u32 << bit)
            .sum()
    });
    let late = &mut updates.movement_scene.measure;
    late.trace.set(Field::Frame, frame.0.into());
    late.trace.set(Field::Elapsed, time.elapsed_secs_f64());
    late.trace.set(Field::Keys, held.into());
    late.trace.set(Field::Mode, late.mode as u8 as f64);
}

/// Between `Update` and `PostUpdate`.
#[derive(ScheduleLabel, Clone, Debug, PartialEq, Eq, Hash)]
struct UpdateEnded;

pub(super) struct MeasurePlugin;

impl Plugin for MeasurePlugin {
    fn build(&self, app: &mut App) {
        app.edit_schedule(SceneEvents, |schedule| {
            schedule.set_executor_kind(ExecutorKind::SingleThreaded);
        })
        .configure_sets(PreUpdate, MovementSceneSets::Send.run_if(sends_early))
        .add_systems(
            PreUpdate,
            send_scene_events
                .run_if(sends_early)
                .in_set(MovementSceneSets::Input),
        )
        .add_systems(
            Update,
            send_scene_events
                .run_if(not(sends_early))
                .in_set(SceneSets::Input),
        )
        .add_systems(First, |mut updates: ResMut<SceneUpdates>| {
            let measure = &mut updates.movement_scene.measure;
            measure.mode = measure.next_mode;
        });
        if app.world().get_resource::<NoRenderApp>().is_some() {
            return;
        }
        app.init_schedule(UpdateEnded)
            .edit_schedule(UpdateEnded, |schedule| {
                schedule.set_executor_kind(ExecutorKind::SingleThreaded);
            })
            .add_systems(UpdateEnded, stamp(Field::UpdateEnd));
        app.world_mut()
            .resource_mut::<MainScheduleOrder>()
            .insert_before(PostUpdate, UpdateEnded);
        app.add_systems(First, |mut updates: ResMut<SceneUpdates>| {
            updates.movement_scene.measure.trace.next_frame()
        })
        .add_systems(
            PreUpdate,
            (
                start_row.after(InputSystem),
                stamp(Field::Settled)
                    .after(start_row)
                    .after(InputManagerSet)
                    .after(SceneSets::UiActions)
                    .before(MovementSceneSets::Input),
            ),
        )
        .add_systems(
            Update,
            (
                stamp(Field::InputStart)
                    .after(SceneSets::PostInit)
                    .before(SceneSets::Input),
                stamp(Field::InputEnd)
                    .after(SceneSets::Input)
                    .before(SceneSets::RunLoop),
                stamp(Field::PostLoopEnd)
                    .after(SceneSets::PostLoop)
                    .before(SceneSets::RestrictedActions),
            ),
        )
        .add_systems(
            PostUpdate,
            stamp(Field::MovementStart)
                .after(PostUpdateSets::ColliderUpdate)
                .before(PostUpdateSets::PlayerUpdate),
        )
        .add_console_command::<LateReplyCommand, _>(late_reply)
        .add_console_command::<LateReplyTraceCommand, _>(late_reply_trace);
    }
}

/// Switches what the engine does for the movement scene: `off`, `poll-early`, `both-unlimited` or
/// `both`, which `collect` names too, for scripts written for an earlier build.
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/late_reply")]
struct LateReplyCommand {
    mode: String,
}

fn late_reply(mut input: ConsoleCommand<LateReplyCommand>, mut updates: ResMut<SceneUpdates>) {
    if let Some(Ok(command)) = input.take() {
        let mode = match command.mode.as_str() {
            "off" => Mode::Off,
            "poll-early" => Mode::PollEarly,
            "both" | "collect" => Mode::Both,
            "both-unlimited" => Mode::BothUnlimited,
            _ => {
                input.reply_failed("choose one of off, poll-early, both, both-unlimited");
                return;
            }
        };
        updates.movement_scene.measure.next_mode = mode;
        input.reply_ok(format!("late reply mode {mode:?}"));
    }
}

/// The rows of the reply trace from the `from`th on, at most 1000, and how many frames it has seen.
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/late_reply_trace")]
struct LateReplyTraceCommand {
    from: usize,
}

fn late_reply_trace(mut input: ConsoleCommand<LateReplyTraceCommand>, updates: Res<SceneUpdates>) {
    if let Some(Ok(command)) = input.take() {
        let trace = &updates.movement_scene.measure.trace;
        let from = command.from.max(trace.dropped);
        // to the microsecond, in seconds as in milliseconds
        let rows: Vec<Vec<f64>> = trace
            .rows
            .iter()
            .skip(from - trace.dropped)
            .take(TRACE_REPLY_FRAMES)
            .map(|row| row.iter().map(|v| (v * 1e6).round() / 1e6).collect())
            .collect();
        input.reply_ok(
            json!({"from": from, "seen": trace.dropped + trace.rows.len(), "rows": rows})
                .to_string(),
        );
    }
}
