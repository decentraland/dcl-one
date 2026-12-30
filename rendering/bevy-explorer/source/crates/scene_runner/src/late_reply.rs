//! What the engine does when the scene that moves the player (`SceneUpdates::priority_scenes`) has
//! not answered this frame's tick when the scene loop ends. Without it the answer is received in
//! the next frame, which then sends the scene nothing, as the loop's queue was built before.
//!
//! A frame whose reply came in time is not changed: every mode acts only on a tick sent this frame
//! and still unanswered ([`missing_reply`]), stops as soon as the answer arrives, and blocks for at
//! most [`WAIT_SHARE`] of the frame target ([`receive_from`]). It starts no scene, and other
//! scenes' replies stay queued for the next loop, as they would have been.
//!
//! Prototype: `/late_reply <mode>` switches the mode, `/late_reply_trace` reads what each frame did.

use std::{collections::VecDeque, time::Duration};

use bevy::{
    app::MainScheduleOrder,
    ecs::schedule::{ExecutorKind, ScheduleLabel},
    input::InputSystem,
    prelude::*,
};
use bevy_console::ConsoleCommand;
use common::{
    sets::{PostUpdateSets, SceneSets},
    structs::NoRenderApp,
};
use console::DoAddConsoleCommand;
use dcl_types::{SceneId, SceneResponse, TryRecvError};
use serde_json::json;
use web_time::Instant;

use crate::{
    loop_pacing::{replies_seen, LoopPacing},
    renderer_context::RendererSceneContext,
    SceneLoopSchedule, SceneUpdates,
};

/// The most a frame blocks for the reply, as a share of the frame target: 4.2 ms at 60 fps.
pub const WAIT_SHARE: f64 = 0.25;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum LateReplyMode {
    /// The reply waits for the next frame.
    #[default]
    Off,
    /// Lets the rest of `Update` run while the scene computes, then receives it before `PostUpdate`
    /// moves the player, waiting if it is still missing.
    Collect,
    /// As `Collect`, right before the movement step, so that the first half of `PostUpdate` overlaps
    /// the scene's work too.
    Step,
    /// As `Step`, without the wait.
    Poll,
    /// As `Step`, and an answer that missed its frame is taken as the next one starts
    /// ([`receive_earlier_reply`]).
    StepEarly,
    /// As `StepEarly`, without the wait.
    PollEarly,
}

impl LateReplyMode {
    const ALL: [(Self, &'static str); 6] = [
        (Self::Off, "off"),
        (Self::Collect, "collect"),
        (Self::Step, "step"),
        (Self::Poll, "poll"),
        (Self::StepEarly, "step-early"),
        (Self::PollEarly, "poll-early"),
    ];

    fn parse(name: &str) -> Option<Self> {
        let mode = Self::ALL.iter().find(|(_, known)| *known == name)?;
        Some(mode.0)
    }

    /// The most this mode blocks a frame of `frame_target`. An uncapped frame rate has no target,
    /// and its loop runs until every scene has answered.
    fn limit(self, frame_target: Option<Duration>) -> Duration {
        match self {
            Self::Collect | Self::Step | Self::StepEarly => {
                frame_target.unwrap_or_default().mul_f64(WAIT_SHARE)
            }
            Self::Off | Self::Poll | Self::PollEarly => Duration::ZERO,
        }
    }
}

/// The state of [`LateReplyMode`], in [`SceneUpdates`].
#[derive(Default)]
pub struct LateReplies {
    pub mode: LateReplyMode,
    /// Taken from the channel while looking for one scene's reply; the next loop has them first.
    held: VecDeque<(SceneId, SceneResponse)>,
    /// The scene a pass receives from alone.
    pub(crate) only: Option<Entity>,
    /// The pass receives an answer that missed the frame before, which it counts to: this frame's
    /// own answer is then a later one to whatever asks if the scene has answered since
    /// (`RendererSceneContext::last_update_frame`: the movement pick, continuous raycasts).
    pub(crate) earlier: bool,
    /// A reply was received after `SceneSets::PostLoop` picked the frame's movement.
    pub received_after_pick: bool,
    /// How a walk ended, from a reply received after `SceneSets::RestrictedActions` looked for it.
    pub walk_success: Option<bool>,
    pub trace: ReplyTrace,
}

impl SceneUpdates {
    /// The next reply to process: one held back, else the channel's; while a pass receives from
    /// one scene alone, that scene's.
    pub(crate) fn next_reply(&mut self) -> Option<(SceneId, SceneResponse)> {
        if let Some(scene) = self.late.only {
            let index = self.late.held.iter().position(|(id, _)| id.0 == scene)?;
            return self.late.held.remove(index);
        }
        self.late.held.pop_front().or_else(|| self.receive_next())
    }

    fn receive_next(&mut self) -> Option<(SceneId, SceneResponse)> {
        match self.receiver().try_recv() {
            Ok(reply) => Some(reply),
            Err(TryRecvError::Empty) => None,
            Err(TryRecvError::Disconnected) => panic!("render thread receiver exploded"),
        }
    }

    /// Whether `scene` has ended its tick, with what has arrived so far moved from the channel to
    /// the held replies.
    fn has_answered(&mut self, scene: Entity) -> bool {
        while let Some(reply) = self.receive_next() {
            self.late.held.push_back(reply);
        }
        self.late.held.iter().any(|(id, response)| {
            id.0 == scene && matches!(response, SceneResponse::Ok(..) | SceneResponse::Error(_))
        })
    }
}

/// The priority scene that was sent a tick this frame and has not answered it. One still busy with
/// an earlier frame's tick is not waited for: it has not seen this frame's input.
fn missing_reply(world: &World) -> Option<Entity> {
    let updates = world.resource::<SceneUpdates>();
    let now = world.resource::<Time>().elapsed_secs_f64();
    updates.priority_scenes.values().copied().find(|scene| {
        updates.jobs_in_flight.contains(scene)
            && world
                .get::<RendererSceneContext>(*scene)
                .is_some_and(|context| context.in_flight() && context.last_sent == now)
    })
}

/// Waits at most `limit` for `scene` to answer and, when it has, runs one pass of the scene loop's
/// `schedule` for its replies alone. Whether it answered.
fn receive_from(
    world: &mut World,
    schedule: &mut Schedule,
    scene: Entity,
    limit: Duration,
) -> bool {
    let start = Instant::now();
    let end = start + limit;
    // a timed wait can wake late, so the stretch before `end` is polled, as in the scene loop
    let last_wait_end = world.resource::<LoopPacing>().wait_end(end, start);
    let answered = loop {
        let seen = replies_seen();
        if world.resource_mut::<SceneUpdates>().has_answered(scene) {
            break true;
        }
        let now = Instant::now();
        if now >= end {
            break false;
        }
        if now < last_wait_end {
            world.resource_mut::<LoopPacing>().wait_for_reply(
                seen,
                last_wait_end,
                last_wait_end - now,
            );
        } else {
            std::hint::spin_loop();
        }
    };
    let waited = start.elapsed();
    let mut updates = world.resource_mut::<SceneUpdates>();
    updates.late.trace.set(Field::Waited, ms(waited));
    if answered {
        updates.late.only = Some(scene);
        schedule.run(world);
        world.resource_mut::<SceneUpdates>().late.only = None;
    }
    answered
}

/// Receives this frame's missing reply. It runs between `Update` and `PostUpdate`
/// ([`LateReplyMode::Collect`]) or right before the movement step. What picks the frame's movement in
/// `PostLoop` picks again after it when [`LateReplies::received_after_pick`] says so.
pub fn collect_late_reply(world: &mut World) {
    let Some(scene) = missing_reply(world) else {
        return;
    };
    let updates = world.resource::<SceneUpdates>();
    let limit = updates.late.mode.limit(updates.frame_target);
    let mut schedule = std::mem::take(&mut world.resource_mut::<SceneLoopSchedule>().schedule);
    let start = Instant::now();
    let answered = receive_from(world, &mut schedule, scene, limit);
    world.resource_mut::<SceneLoopSchedule>().schedule = schedule;
    world
        .resource_mut::<LoopPacing>()
        .not_in_the_tail(start.elapsed());
    world
        .resource_mut::<SceneUpdates>()
        .late
        .received_after_pick = answered;
}

/// Runs between `Update` and `PostUpdate`.
#[derive(ScheduleLabel, Clone, Debug, PartialEq, Eq, Hash)]
pub struct ReceiveLateReply;

/// Receives, without waiting, the answer to an earlier frame's tick that came after that frame had
/// looked for it. It runs before the frame's raycasts and input for scenes (`SceneSets::Input`), so
/// the scene is sent this frame's tick as if it had answered in time; received in the loop, whose
/// queue is built by then, the answer would cost the scene this frame's tick.
pub fn receive_earlier_reply(world: &mut World) {
    let updates = world.resource::<SceneUpdates>();
    let Some(scene) = updates
        .priority_scenes
        .values()
        .copied()
        .find(|scene| updates.jobs_in_flight.contains(scene))
    else {
        return;
    };
    if !world.resource_mut::<SceneUpdates>().has_answered(scene) {
        return;
    }
    let mut schedule = std::mem::take(&mut world.resource_mut::<SceneLoopSchedule>().schedule);
    let late = &mut world.resource_mut::<SceneUpdates>().late;
    late.only = Some(scene);
    late.earlier = true;
    schedule.run(world);
    world.resource_mut::<SceneLoopSchedule>().schedule = schedule;
    let late = &mut world.resource_mut::<SceneUpdates>().late;
    late.only = None;
    late.earlier = false;
    // the column is for the answer to this frame's own tick
    late.trace.set(Field::Received, 0.0);
}

fn as_the_frame_starts(updates: Res<SceneUpdates>) -> bool {
    matches!(
        updates.late.mode,
        LateReplyMode::StepEarly | LateReplyMode::PollEarly
    )
}

fn before_post_update(updates: Res<SceneUpdates>) -> bool {
    updates.late.mode == LateReplyMode::Collect
}

fn before_the_step(updates: Res<SceneUpdates>) -> bool {
    matches!(
        updates.late.mode,
        LateReplyMode::Step
            | LateReplyMode::Poll
            | LateReplyMode::StepEarly
            | LateReplyMode::PollEarly
    )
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
}

const FIELDS: usize = Field::Mode as usize + 1;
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
    move |mut updates| updates.late.trace.stamp(field)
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
    let late = &mut updates.late;
    late.trace.set(Field::Frame, frame.0.into());
    late.trace.set(Field::Elapsed, time.elapsed_secs_f64());
    late.trace.set(Field::Keys, held.into());
    late.trace.set(Field::Mode, late.mode as u8 as f64);
}

pub(crate) struct LateReplyPlugin;

impl Plugin for LateReplyPlugin {
    fn build(&self, app: &mut App) {
        app.init_schedule(ReceiveLateReply)
            .edit_schedule(ReceiveLateReply, |schedule| {
                schedule.set_executor_kind(ExecutorKind::SingleThreaded);
            })
            .add_systems(
                ReceiveLateReply,
                collect_late_reply.run_if(before_post_update),
            )
            .add_systems(
                Update,
                receive_earlier_reply
                    .run_if(as_the_frame_starts)
                    .after(SceneSets::PostInit)
                    .before(SceneSets::Input),
            )
            .add_systems(
                PostUpdate,
                (
                    stamp(Field::MovementStart),
                    collect_late_reply.run_if(before_the_step),
                )
                    .chain()
                    .after(PostUpdateSets::ColliderUpdate)
                    .before(PostUpdateSets::PlayerUpdate),
            );
        app.world_mut()
            .resource_mut::<MainScheduleOrder>()
            .insert_before(PostUpdate, ReceiveLateReply);
        if app.world().get_resource::<NoRenderApp>().is_some() {
            return;
        }
        app.add_systems(First, |mut updates: ResMut<SceneUpdates>| {
            updates.late.trace.next_frame()
        })
        .add_systems(PreUpdate, start_row.after(InputSystem))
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
            ReceiveLateReply,
            stamp(Field::UpdateEnd).before(collect_late_reply),
        )
        .add_console_command::<LateReplyCommand, _>(late_reply)
        .add_console_command::<LateReplyTraceCommand, _>(late_reply_trace);
    }
}

/// Switches what the engine does with a movement reply that misses the scene loop.
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/late_reply")]
struct LateReplyCommand {
    mode: String,
}

fn late_reply(mut input: ConsoleCommand<LateReplyCommand>, mut updates: ResMut<SceneUpdates>) {
    if let Some(Ok(command)) = input.take() {
        match LateReplyMode::parse(&command.mode) {
            Some(mode) => {
                updates.late.mode = mode;
                input.reply_ok(format!("late reply mode {}", command.mode));
            }
            None => input.reply_failed(format!(
                "choose one of {}",
                LateReplyMode::ALL.map(|(_, name)| name).join(", ")
            )),
        }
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
        let trace = &updates.late.trace;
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

#[cfg(test)]
mod tests;
