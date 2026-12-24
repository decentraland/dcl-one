//! Multiplayer diagnostics: a bounded stream of events that explains what the
//! multiplayer layer is doing, readable by the console and by automation.

use bevy::prelude::*;

mod console;
#[cfg(test)]
mod cost_tests;
mod event;
mod ring;
mod sink;

pub use event::EventKind;
pub(crate) use event::{serialize_wallet, EventQuery, Layer};
pub use sink::DiagnosticsSink;

/// Registers the diagnostics sink and its console commands and debug section.
pub(crate) struct DiagnosticsPlugin;

impl Plugin for DiagnosticsPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<DiagnosticsSink>();
        console::add_console(app);
    }
}
