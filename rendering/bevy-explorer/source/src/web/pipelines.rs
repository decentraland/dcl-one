use std::{sync::Mutex, time::Duration};

use bevy::{
    prelude::*,
    render::{render_resource::PipelineCache, Extract, ExtractSchedule, RenderApp},
};
use bevy_console::ConsoleCommand;
use common::{structs::WorldHold, sync::MutexExt};
use console::{AddDebugSection, DebugSection, DoAddConsoleCommand};
use scene_runner::SceneUpdates;

pub(super) struct PipelinePacingPlugin;

impl Plugin for PipelinePacingPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<PacingStats>()
            .add_console_command::<PipelineState, _>(pipeline_state)
            .add_debug_section(DebugSection {
                title: "World entry pipelines",
                query: "/pipeline_state",
                fields: &[
                    ("Pacing active", "active"),
                    ("Deferred starts", "deferred"),
                    ("Oldest wait (ms)", "oldestMs"),
                ],
                actions: &[],
                inputs: &[],
            });
        app.sub_app_mut(RenderApp)
            .init_resource::<Lobby>()
            .add_systems(
                ExtractSchedule,
                (
                    enter.run_if(resource_exists::<Lobby>),
                    report.run_if(resource_exists::<PacingActive>),
                ),
            );
    }
}

#[derive(Resource, Default)]
struct Lobby;

#[derive(Resource)]
struct PacingActive;

fn enter(
    hold: Extract<Option<Res<WorldHold>>>,
    updates: Extract<Res<SceneUpdates>>,
    mut commands: Commands,
    mut cache: ResMut<PipelineCache>,
) {
    if hold.is_none() {
        commands.remove_resource::<Lobby>();
        commands.insert_resource(PacingActive);
        let target = updates
            .frame_target
            .unwrap_or(Duration::from_secs_f64(1.0 / 60.0));
        cache.pace_pipeline_starts(target);
    }
}

#[derive(Resource, Default)]
struct PacingStats(Mutex<Option<(usize, Duration)>>);

fn report(mut commands: Commands, cache: Res<PipelineCache>, stats: Extract<Res<PacingStats>>) {
    let wait = cache.pipeline_wait();
    *stats.0.lock_ignore_poison() = wait;
    if wait.is_none() {
        commands.remove_resource::<PacingActive>();
    }
}

#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/pipeline_state")]
struct PipelineState;

fn pipeline_state(mut input: ConsoleCommand<PipelineState>, stats: Res<PacingStats>) {
    if input.take().is_some() {
        let wait = *stats.0.lock_ignore_poison();
        let (deferred, oldest) = wait.unwrap_or_default();
        input.reply_ok(
            serde_json::json!({
                "active": wait.is_some(), "deferred": deferred, "oldestMs": oldest.as_millis()
            })
            .to_string(),
        );
    }
}
