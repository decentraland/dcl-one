use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Arc,
};

use bevy::{
    diagnostic::{Diagnostic, DiagnosticPath, Diagnostics, RegisterDiagnostic},
    prelude::*,
    render::{
        render_resource::PipelineCache, Extract, ExtractSchedule, Render, RenderApp, RenderSet,
    },
};
use bevy_console::ConsoleCommand;
use common::structs::WorldHold;
use console::{AddDebugSection, DebugSection, DoAddConsoleCommand};
use scene_runner::{update_scene::raycast_budget::UNCAPPED_FRAME, SceneUpdates};

pub(super) struct PipelinePacingPlugin;

impl Plugin for PipelinePacingPlugin {
    fn build(&self, app: &mut App) {
        let stats = PacingStats::default();
        app.insert_resource(stats.clone())
            .register_diagnostic(Diagnostic::new(DEFERRED))
            .add_systems(Update, record_deferred)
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
            .insert_resource(stats)
            .init_resource::<Lobby>()
            .add_systems(ExtractSchedule, update_target)
            .add_systems(Render, report.in_set(RenderSet::Cleanup));
    }
}

#[derive(Resource, Default)]
struct Lobby;

fn update_target(
    lobby: Option<Res<Lobby>>,
    hold: Extract<Option<Res<WorldHold>>>,
    updates: Extract<Res<SceneUpdates>>,
    mut commands: Commands,
    mut cache: ResMut<PipelineCache>,
) {
    if lobby.is_some() {
        if hold.is_some() {
            return;
        }
        commands.remove_resource::<Lobby>();
    } else if cache.pipeline_wait().is_none() {
        return;
    }
    cache.pace_pipeline_starts(updates.frame_target.unwrap_or(UNCAPPED_FRAME));
}

const DEFERRED: DiagnosticPath = DiagnosticPath::const_new("render/deferred_pipelines");

#[derive(Resource, Clone, Default)]
struct PacingStats(Arc<Snapshot>);

#[derive(Default)]
struct Snapshot {
    active: AtomicBool,
    deferred: AtomicUsize,
    oldest_ms: AtomicUsize,
}

fn record_deferred(
    stats: Res<PacingStats>,
    mut diagnostics: Diagnostics,
    mut previous: Local<Option<usize>>,
) {
    let count = stats.0.deferred.load(Ordering::Relaxed);
    if *previous != Some(count) {
        diagnostics.add_measurement(&DEFERRED, || count as f64);
        *previous = Some(count);
    }
}

fn report(cache: Res<PipelineCache>, stats: Res<PacingStats>) {
    let wait = cache.pipeline_wait();
    if wait.is_none() && !stats.0.active.load(Ordering::Relaxed) {
        return;
    }
    stats.0.active.store(wait.is_some(), Ordering::Relaxed);
    stats
        .0
        .deferred
        .store(wait.as_ref().map_or(0, |w| w.deferred), Ordering::Relaxed);
    stats.0.oldest_ms.store(
        wait.map_or(0, |w| w.oldest.as_millis() as usize),
        Ordering::Relaxed,
    );
}

#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/pipeline_state")]
struct PipelineState;

fn pipeline_state(mut input: ConsoleCommand<PipelineState>, stats: Res<PacingStats>) {
    if input.take().is_some() {
        input.reply_ok(
            serde_json::json!({
                "active": stats.0.active.load(Ordering::Relaxed),
                "deferred": stats.0.deferred.load(Ordering::Relaxed),
                "oldestMs": stats.0.oldest_ms.load(Ordering::Relaxed)
            })
            .to_string(),
        );
    }
}
