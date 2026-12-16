use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Arc,
};

use bevy::{
    diagnostic::{Diagnostic, DiagnosticPath, Diagnostics, DiagnosticsStore, RegisterDiagnostic},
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
            .register_diagnostic(Diagnostic::new(ACTIVE))
            .register_diagnostic(Diagnostic::new(DEFERRED))
            .register_diagnostic(Diagnostic::new(OLDEST).with_suffix("ms"))
            .add_systems(Update, record)
            .add_console_command::<PipelineState, _>(pipeline_state)
            .add_debug_section(DebugSection {
                title: "World entry pipelines",
                query: "/pipeline_state",
                fields: &[
                    ("Pacing active", "active"),
                    ("Frame target (ms)", "targetMs"),
                    ("Deferred starts", "deferred"),
                    ("Oldest wait (ms)", "oldestMs"),
                ],
                actions: &[],
                inputs: &[],
            });
        app.sub_app_mut(RenderApp)
            .insert_resource(stats)
            .init_resource::<Lobby>()
            .add_systems(
                ExtractSchedule,
                (
                    leave_lobby.run_if(resource_exists::<Lobby>),
                    update_target.run_if(not(resource_exists::<Lobby>)),
                ),
            )
            .add_systems(Render, report.in_set(RenderSet::Cleanup));
    }
}

#[derive(Resource, Default)]
struct Lobby;

fn leave_lobby(
    hold: Extract<Option<Res<WorldHold>>>,
    updates: Extract<Res<SceneUpdates>>,
    mut commands: Commands,
    mut cache: ResMut<PipelineCache>,
) {
    if hold.is_none() {
        commands.remove_resource::<Lobby>();
        cache.pace_pipeline_starts(updates.frame_target.unwrap_or(UNCAPPED_FRAME));
    }
}

fn update_target(updates: Extract<Res<SceneUpdates>>, mut cache: ResMut<PipelineCache>) {
    if cache.pipeline_wait().is_some() {
        cache.pace_pipeline_starts(updates.frame_target.unwrap_or(UNCAPPED_FRAME));
    }
}

#[derive(Resource, Clone, Default)]
struct PacingStats(Arc<Snapshot>);

#[derive(Default)]
struct Snapshot {
    active: AtomicBool,
    deferred: AtomicUsize,
    oldest_ms: AtomicUsize,
}

fn report(cache: Res<PipelineCache>, stats: Res<PacingStats>) {
    let wait = cache.pipeline_wait();
    if wait.is_none() && !stats.0.active.load(Ordering::Relaxed) {
        return;
    }
    let active = wait.is_some();
    let deferred = wait.as_ref().map_or(0, |w| w.deferred);
    if stats.0.deferred.swap(deferred, Ordering::Relaxed) != deferred {
        super::set_deferred_pipelines(deferred);
    }
    stats.0.oldest_ms.store(
        wait.map_or(0, |w| w.oldest.as_millis() as usize),
        Ordering::Relaxed,
    );
    stats.0.active.store(active, Ordering::Relaxed);
}

#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/pipeline_state")]
struct PipelineState;

const ACTIVE: DiagnosticPath = DiagnosticPath::const_new("render/pipeline_pacing_active");
const DEFERRED: DiagnosticPath = DiagnosticPath::const_new("render/pipeline_deferred");
const OLDEST: DiagnosticPath = DiagnosticPath::const_new("render/pipeline_oldest_ms");

// Copy the render snapshot into diagnostics, including a final zero on exit.
fn record(stats: Res<PacingStats>, mut diagnostics: Diagnostics, mut was_active: Local<bool>) {
    let active = stats.0.active.load(Ordering::Relaxed);
    if active || *was_active {
        diagnostics.add_measurement(&ACTIVE, || u8::from(active) as f64);
        diagnostics.add_measurement(&DEFERRED, || {
            stats.0.deferred.load(Ordering::Relaxed) as f64
        });
        diagnostics.add_measurement(&OLDEST, || stats.0.oldest_ms.load(Ordering::Relaxed) as f64);
    }
    *was_active = active;
}

fn pipeline_state(
    mut input: ConsoleCommand<PipelineState>,
    diagnostics: Res<DiagnosticsStore>,
    updates: Res<SceneUpdates>,
) {
    if input.take().is_some() {
        let value = |path: &DiagnosticPath| {
            diagnostics
                .get(path)
                .and_then(Diagnostic::value)
                .unwrap_or_default() as usize
        };
        input.reply_ok(
            serde_json::json!({
                "active": value(&ACTIVE) != 0,
                "targetMs": updates.frame_target.unwrap_or(UNCAPPED_FRAME).as_secs_f64() * 1000.0,
                "deferred": value(&DEFERRED),
                "oldestMs": value(&OLDEST)
            })
            .to_string(),
        );
    }
}
