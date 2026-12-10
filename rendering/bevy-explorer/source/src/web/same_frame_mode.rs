use bevy::prelude::*;
use bevy_console::ConsoleCommand;
use common::{
    structs::{CurrentRealm, PreviewMode},
    util::is_loopback_url,
};
use console::DoAddConsoleCommand;
use scene_runner::same_frame_probe::PhaseProbe;

pub(super) fn install(app: &mut App) {
    app.add_console_command::<PhaseModeCommand, _>(phase_mode);
}

/// Arm the local locomotion proof once, or read the current mode.
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/movement_same_frame")]
struct PhaseModeCommand {
    mode: String,
}

fn phase_mode(
    mut input: ConsoleCommand<PhaseModeCommand>,
    preview: Res<PreviewMode>,
    realm: Res<CurrentRealm>,
    mut probe: ResMut<PhaseProbe>,
) {
    let Some(Ok(command)) = input.take() else {
        return;
    };
    let Some(controller) = PhaseProbe::controller_cid() else {
        return input.reply_failed("private Movement Controller is not wired");
    };
    if !preview.is_preview || !realm.connected || !is_loopback_url(&realm.about_url) {
        return input.reply_failed("same-frame locomotion proof requires a ready loopback preview");
    }

    match command.mode.as_str() {
        "read" => {}
        "control" | "split" => {
            if probe.mode() != command.mode && !probe.arm(command.mode == "split") {
                return input.reply_failed("same-frame locomotion mode is already latched");
            }
        }
        _ => return input.reply_failed("expected read, control or split"),
    }
    let record = serde_json::json!({
        "mode": probe.mode(),
        "controllerCid": controller,
        "realmAbout": realm.about_url,
    });
    input.reply_ok(record.to_string());
}
