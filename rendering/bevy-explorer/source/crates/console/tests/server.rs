//! In a process of its own: `set_server_mode` holds for the whole process.

use bevy::prelude::*;
use bevy_console::ConsoleConfiguration;
use common::structs::PreviewMode;
use console::ConsolePlugin;

#[test]
fn a_scene_server_registers_no_console_command() {
    common::structs::set_server_mode();
    let mut app = App::new();
    // a preview server too: the preview-only commands are left out with the rest
    app.insert_resource(PreviewMode {
        is_preview: true,
        ..default()
    })
    .add_plugins(ConsolePlugin {
        add_bevy_console: false,
    });
    app.update();

    let commands = &app.world().resource::<ConsoleConfiguration>().commands;
    assert!(commands.is_empty(), "{:?}", commands.keys());
}
