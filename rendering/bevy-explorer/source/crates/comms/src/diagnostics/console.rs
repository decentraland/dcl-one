//! The `/multiplayer_diagnostics` and `/multiplayer_events` console commands and
//! the "Multiplayer diagnostics" debug section.

use ::console::{AddDebugSection, DebugInput, DebugInputKind, DebugSection, DoAddConsoleCommand};
use alloy_core::primitives::Address;
use bevy::prelude::*;
use bevy_console::ConsoleCommand;
use common::util::AsH160;

use super::{DiagnosticsSink, EventQuery, Layer};

/// The longest note a mark keeps, in characters.
const MAX_NOTE_CHARS: usize = 200;

pub(super) fn add_console(app: &mut App) {
    app.add_console_command::<MultiplayerDiagnostics, _>(multiplayer_diagnostics)
        .add_console_command::<MultiplayerEvents, _>(multiplayer_events)
        .add_debug_section(DebugSection {
            title: "Multiplayer diagnostics",
            query: "/multiplayer_diagnostics status",
            fields: &[
                ("Recording detail", "enabled"),
                ("Latest event", "latestSeq"),
                ("Black box events", "blackBoxEvents"),
                ("Recorded events", "mainEvents"),
                ("Events dropped (web lock busy)", "dropped"),
            ],
            actions: &[],
            inputs: &[DebugInput {
                label: "Recording detail",
                field: "enabled",
                command: "/multiplayer_diagnostics {value}",
                kind: DebugInputKind::ActionButton {
                    enable: ("Start", "on"),
                    disable: ("Stop", "off"),
                },
            }],
        });
}

#[derive(clap::ValueEnum, Clone)]
enum Action {
    On,
    Off,
    Status,
    Mark,
}

/// Turn detailed multiplayer diagnostics on or off, read their status, or
/// leave a note in the event stream.
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/multiplayer_diagnostics")]
struct MultiplayerDiagnostics {
    action: Action,
    /// The note for `mark`, cut to 200 characters.
    note: Vec<String>,
}

fn multiplayer_diagnostics(
    mut input: ConsoleCommand<MultiplayerDiagnostics>,
    sink: Res<DiagnosticsSink>,
) {
    let Some(Ok(command)) = input.take() else {
        return;
    };
    if !matches!(command.action, Action::Mark) && !command.note.is_empty() {
        input.reply_failed("Only mark takes a note");
        return;
    }
    match command.action {
        Action::On => {
            sink.set_detail(true);
            input.reply_ok("Multiplayer diagnostics on");
        }
        Action::Off => {
            sink.set_detail(false);
            input.reply_ok("Multiplayer diagnostics off");
        }
        Action::Status => match serde_json::to_string(&sink.status()) {
            Ok(json) => input.reply_ok(json),
            Err(error) => input.reply_failed(format!("status does not serialize: {error}")),
        },
        Action::Mark => {
            let note: String = command
                .note
                .join(" ")
                .chars()
                .take(MAX_NOTE_CHARS)
                .collect();
            sink.record(None, super::EventKind::Mark { note });
            input.reply_ok("Marked");
        }
    }
}

/// Read multiplayer diagnostics events as JSON.
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/multiplayer_events")]
struct MultiplayerEvents {
    /// Only events after this seq.
    #[arg(long, default_value_t = 0)]
    since: u64,
    /// Only events of this wallet.
    #[arg(long)]
    wallet: Option<String>,
    /// Only events of this layer.
    #[arg(long)]
    layer: Option<Layer>,
    /// At most this many events (default 500, at most 5000).
    #[arg(long, default_value_t = 0)]
    limit: usize,
}

fn multiplayer_events(mut input: ConsoleCommand<MultiplayerEvents>, sink: Res<DiagnosticsSink>) {
    let Some(Ok(command)) = input.take() else {
        return;
    };
    let wallet: Option<Address> = match command.wallet {
        None => None,
        Some(text) => match text.as_h160() {
            Some(wallet) => Some(wallet),
            None => {
                input.reply_failed("Expected a wallet address");
                return;
            }
        },
    };
    let page = sink.read(&EventQuery {
        since: command.since,
        wallet,
        layer: command.layer,
        limit: command.limit,
    });
    match serde_json::to_string(&page) {
        Ok(json) => input.reply_ok(json),
        Err(error) => input.reply_failed(format!("events do not serialize: {error}")),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{mpsc, Arc};

    use alloy_core::primitives::Address;
    use bevy::prelude::*;
    use bevy_console::ConsoleCommandEntered;
    use serde_json::Value;

    use crate::diagnostics::{DiagnosticsPlugin, DiagnosticsSink, EventKind};

    fn app() -> App {
        let mut app = App::new();
        app.add_plugins((
            MinimalPlugins,
            console::ConsolePlugin {
                add_bevy_console: false,
            },
            DiagnosticsPlugin,
        ));
        app.update();
        app
    }

    fn console(app: &mut App, name: &str, args: &[&str]) -> Result<String, String> {
        let (tx, rx) = mpsc::channel();
        app.world_mut().send_event(ConsoleCommandEntered {
            command_name: name.into(),
            args: args.iter().map(|arg| (*arg).to_owned()).collect(),
            responder: Some(Arc::new(move |result| tx.send(result).unwrap())),
        });
        app.update();
        rx.try_recv().expect("the command replies")
    }

    fn json(app: &mut App, name: &str, args: &[&str]) -> Value {
        serde_json::from_str(&console(app, name, args).unwrap()).unwrap()
    }

    #[test]
    fn on_then_status_reports_enabled() {
        let mut app = app();
        let reply = console(&mut app, "/multiplayer_diagnostics", &["on"]).unwrap();
        assert_eq!(reply, "Multiplayer diagnostics on");
        let status = json(&mut app, "/multiplayer_diagnostics", &["status"]);
        assert_eq!(status["enabled"], true);
        assert_eq!(status["latestSeq"], 1);
    }

    /// Only `mark` takes words: anything after another action is refused, and nothing is done.
    #[test]
    fn words_after_on_are_refused() {
        let mut app = app();
        let error = console(&mut app, "/multiplayer_diagnostics", &["on", "now"]).unwrap_err();
        assert!(error.contains("Only mark takes a note"), "{error}");
        assert!(!app.world().resource::<DiagnosticsSink>().detail_enabled());
    }

    #[test]
    fn a_mark_is_read_back_with_its_note() {
        let mut app = app();
        console(
            &mut app,
            "/multiplayer_diagnostics",
            &["mark", "froze", "here"],
        )
        .unwrap();
        let page = json(&mut app, "/multiplayer_events", &[]);
        let last = page["events"].as_array().unwrap().last().unwrap().clone();
        assert_eq!(last["kind"], "mark");
        assert_eq!(last["note"], "froze here");
    }

    #[test]
    fn a_long_mark_is_cut_to_200_characters() {
        let mut app = app();
        let long = "é".repeat(300);
        console(&mut app, "/multiplayer_diagnostics", &["mark", &long]).unwrap();
        let page = json(&mut app, "/multiplayer_events", &[]);
        let note = page["events"][0]["note"].as_str().unwrap();
        assert_eq!(note.chars().count(), 200);
    }

    #[test]
    fn events_are_filtered_by_wallet_and_paged() {
        let mut app = app();
        let first = Address::with_last_byte(1);
        let second = Address::with_last_byte(2);
        let sink = app.world().resource::<DiagnosticsSink>().clone();
        sink.set_detail(true); // seq 1
        sink.record(Some(first), EventKind::PeerLeft { subject_id: 1 }); // 2
        sink.record(Some(second), EventKind::PeerLeft { subject_id: 2 }); // 3
        sink.record(Some(first), EventKind::PeerLeft { subject_id: 3 }); // 4

        let wallet = format!("{first:#x}");
        let page = json(
            &mut app,
            "/multiplayer_events",
            &["--wallet", &wallet, "--limit", "1"],
        );
        assert_eq!(page["events"].as_array().unwrap().len(), 1);
        assert_eq!(page["events"][0]["seq"], 2);
        assert_eq!(page["latestSeq"], 4);

        let next = json(
            &mut app,
            "/multiplayer_events",
            &["--wallet", &wallet, "--since", "2"],
        );
        assert_eq!(next["events"].as_array().unwrap().len(), 1);
        assert_eq!(next["events"][0]["seq"], 4);

        let diag = json(&mut app, "/multiplayer_events", &["--layer", "diagnostics"]);
        assert_eq!(diag["events"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn a_bad_wallet_is_refused() {
        let mut app = app();
        let error = console(&mut app, "/multiplayer_events", &["--wallet", "nope"]).unwrap_err();
        assert!(error.contains("Expected a wallet address"), "{error}");
    }

    #[test]
    fn the_section_is_listed_with_its_toggle() {
        let mut app = app();
        let sections = json(&mut app, "/debug_panel", &[]);
        let section = sections
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["title"] == "Multiplayer diagnostics")
            .expect("the section is listed");
        assert_eq!(section["query"], "/multiplayer_diagnostics status");
        let input = &section["inputs"][0];
        assert_eq!(input["field"], "enabled");
        assert_eq!(input["command"], "/multiplayer_diagnostics {value}");
    }
}
