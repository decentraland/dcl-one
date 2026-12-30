//! In a process of its own: `set_server_mode` holds for the whole process.

use bevy::prelude::*;
use bevy_console::{ConsoleCommand, ConsoleConfiguration};
use common::structs::PreviewMode;
use console::{ConsolePlugin, DoAddConsoleCommand, PendingConsoleResponses};

/// A command for previews only.
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/preview_only")]
struct PreviewOnly;

#[test]
fn a_scene_server_registers_no_console_command() {
    fn must_not_run() {
        panic!("server ran a console command system");
    }

    common::structs::set_server_mode();
    let mut app = App::new();
    // in a preview too, where a client has the preview-only commands
    app.insert_resource(PreviewMode {
        is_preview: true,
        ..default()
    })
    .add_plugins(ConsolePlugin {
        add_bevy_console: false,
    })
    .add_preview_console_command::<PreviewOnly, _>(must_not_run);
    let (sender, receiver) = tokio::sync::oneshot::channel();
    sender.send(()).unwrap();
    app.world_mut()
        .resource_mut::<PendingConsoleResponses>()
        .push_oneshot(receiver, |()| panic!("server polled a console reply"), None);
    app.update();
    app.update();

    let commands = &app.world().resource::<ConsoleConfiguration>().commands;
    assert!(commands.is_empty(), "{:?}", commands.keys());
}
