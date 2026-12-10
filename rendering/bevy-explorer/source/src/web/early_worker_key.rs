use bevy::{
    diagnostic::{DiagnosticsStore, FrameCount},
    prelude::*,
    render::pipelined_rendering::{RenderAppChannels, diagnostics},
    time::{Real, TimeReceiver, TimeUpdateStrategy, Virtual},
    winit::{WebEarlyKeyExperiment, WebEarlyKeyTick},
};
use bevy_console::ConsoleCommand;
use common::{
    latency_probe,
    structs::{AppConfig, CurrentRealm, PreviewMode},
    util::is_loopback_url,
};
use console::DoAddConsoleCommand;
use input_manager::InputPriorities;
use scene_runner::same_frame_probe::PhaseProbe;

pub(super) fn install(app: &mut App) {
    app.add_console_command::<EarlyWorkerKeyCommand, _>(early_worker_key);
}

#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/movement_early_w")]
struct EarlyWorkerKeyCommand {
    mode: String,
}

fn early_worker_key(
    mut input: ConsoleCommand<EarlyWorkerKeyCommand>,
    world_check: EarlyWorkerState,
    mut commands: Commands,
) {
    let Some(Ok(command)) = input.take() else {
        return;
    };
    if PhaseProbe::controller_cid().is_none()
        || !world_check.preview.is_preview
        || !world_check.realm.connected
        || !is_loopback_url(&world_check.realm.about_url)
        || world_check.phase.mode() != "control"
        || !winit::platform::web::worker_attached()
    {
        return input.reply_failed("early W requires a connected loopback preview on the app worker with phase control armed");
    }
    let current = world_check
        .experiment
        .as_ref()
        .map(|experiment| if experiment.early { "early" } else { "control" });
    let mode = match command.mode.as_str() {
        "read" => current.unwrap_or("off"),
        mode @ ("control" | "early") => {
            if let Some(current) = current {
                if current != mode {
                    return input.reply_failed("early W mode is already latched");
                }
            } else {
                let early = mode == "early";
                if !winit::platform::web::set_worker_early_key_enabled(early) {
                    return input.reply_failed("no attached app worker");
                }
                commands.insert_resource(WebEarlyKeyExperiment {
                    early,
                    ready,
                    record,
                });
            }
            mode
        }
        _ => return input.reply_failed("expected read, control or early"),
    };
    input.reply_ok(serde_json::json!({"mode":mode,"phaseMode":world_check.phase.mode(),"realmAbout":world_check.realm.about_url}).to_string());
}

#[derive(bevy::ecs::system::SystemParam)]
struct EarlyWorkerState<'w> {
    preview: Res<'w, PreviewMode>,
    realm: Res<'w, CurrentRealm>,
    phase: Res<'w, PhaseProbe>,
    experiment: Option<Res<'w, WebEarlyKeyExperiment>>,
}

fn ready(world: &World) -> bool {
    super::page_has_focus()
        && super::viewport_active()
        && world.resource::<PreviewMode>().is_preview
        && world.resource::<PhaseProbe>().mode() == "control"
        && !world.resource::<InputPriorities>().keyboard_claimed()
        && {
            let realm = world.resource::<CurrentRealm>();
            realm.connected && is_loopback_url(&realm.about_url)
        }
        && matches!(
            world.get_resource::<TimeUpdateStrategy>(),
            Some(TimeUpdateStrategy::Automatic)
        )
        && world
            .get_resource::<Time<Virtual>>()
            .is_some_and(|time| time.effective_speed_f64() == 1.0)
        && world
            .get_resource::<TimeReceiver>()
            .is_some_and(|receiver| !receiver.0.is_empty())
        && world
            .get_resource::<RenderAppChannels>()
            .is_some_and(RenderAppChannels::returned_to_app)
}

fn record(world: &World, tick: WebEarlyKeyTick) {
    if !latency_probe::is_enabled() {
        return;
    }
    let diagnostics = world.resource::<DiagnosticsStore>();
    let handoff = diagnostics
        .get_measurement(&diagnostics::WAIT_HANDOFF)
        .filter(|value| value.time >= tick.started && value.time <= tick.completed);
    let render_return = diagnostics
        .get_measurement(&diagnostics::WAIT_RENDER)
        .filter(|value| value.time >= tick.started && value.time <= tick.completed);
    let frame = world.resource::<FrameCount>().0.wrapping_sub(1);
    let experiment = world.resource::<WebEarlyKeyExperiment>();
    let real = world.resource::<Time<Real>>();
    let virtual_time = world.resource::<Time<Virtual>>();
    latency_probe::mark_detail(
        "WebWorkerAppTick",
        frame,
        0,
        [0.0; 3],
        serde_json::json!({
            "mode": if experiment.early { "early" } else { "control" },
            "early": tick.early,
            "scheduledMs": tick.scheduled.map(latency_probe::stamp_at),
            "startedMs": latency_probe::stamp_at(tick.started),
            "completedMs": latency_probe::stamp_at(tick.completed),
            "handoffWaitMs": handoff.map(|value| value.value),
            "handoffAtMs": handoff.map(|value| latency_probe::stamp_at(value.time)),
            "renderReturnWaitMs": render_return.map(|value| value.value),
            "realElapsedMs": real.elapsed_secs_f64() * 1000.0,
            "virtualElapsedMs": virtual_time.elapsed_secs_f64() * 1000.0,
            "realStepMs": real.delta_secs_f64() * 1000.0,
            "virtualStepMs": virtual_time.delta_secs_f64() * 1000.0,
            "fpsTarget": world.resource::<AppConfig>().graphics.fps_target,
        }),
    );
}
