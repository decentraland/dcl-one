//! Hands error reports (Sentry) the terms, the wallet and the local-scene flag as they change, and
//! shows their state in the debug panel.

use bevy::prelude::*;
use bevy_console::ConsoleCommand;
use common::structs::AppConfig;
use console::{AddDebugSection, DebugSection, DoAddConsoleCommand};

use crate::{error_reports, segment_system::SegmentConfig};

pub(crate) struct ErrorReportsPlugin;

impl Plugin for ErrorReportsPlugin {
    fn build(&self, app: &mut App) {
        app.add_console_command::<ErrorReportsDebug, _>(error_reports_debug)
            .add_debug_section(DebugSection {
                title: "Error reports",
                query: "/debug_error_reports",
                fields: &[
                    ("Reporting", "enabled"),
                    ("Terms accepted", "consent"),
                    ("Error events reported", "events"),
                ],
                actions: &[],
                inputs: &[],
            });
    }
}

/// Show whether this run reports errors to Sentry, and how many it reported.
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/debug_error_reports")]
struct ErrorReportsDebug;

fn error_reports_debug(mut cmd: ConsoleCommand<ErrorReportsDebug>) {
    if cmd.take().is_none() {
        return;
    }
    cmd.reply_ok(
        serde_json::json!({
            "enabled": error_reports::enabled(),
            "consent": error_reports::consented(),
            "events": error_reports::events(),
        })
        .to_string(),
    );
}

pub fn refresh_error_context(config: Res<SegmentConfig>, app_config: Res<AppConfig>) {
    if app_config.is_changed() {
        error_reports::set_consent(app_config.terms_accepted());
    }
    if config.is_changed() {
        let common = config.common();
        error_reports::set_player(error_reports::Player {
            session_id: common.session_id.clone(),
            wallet: common.dcl_eth_address.clone(),
            local_scene: common.is_local_scene,
        });
    }
}
