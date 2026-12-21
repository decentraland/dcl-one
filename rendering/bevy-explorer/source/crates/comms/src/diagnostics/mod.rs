//! Multiplayer diagnostics: a bounded stream of events that explains what the
//! multiplayer layer is doing, readable by the console and by automation.

use bevy::prelude::*;

mod console;
#[cfg(test)]
mod cost_tests;
pub mod event;
pub(crate) mod ring;
mod sink;

pub use event::{DiagnosticEvent, EventKind, EventPage, EventQuery, Layer, Tier};
pub use sink::{DiagnosticsSink, SinkStatus};

/// Registers the diagnostics sink and its console commands and debug section.
pub struct DiagnosticsPlugin;

impl Plugin for DiagnosticsPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<DiagnosticsSink>();
        console::add_console(app);
    }
}
