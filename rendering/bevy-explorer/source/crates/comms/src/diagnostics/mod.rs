//! Multiplayer diagnostics: a bounded stream of events that explains what the
//! multiplayer layer is doing, readable by the console and by automation.

pub mod event;
// Nothing outside the tests uses the rings until the sink wraps them.
#[allow(dead_code)]
pub(crate) mod ring;

pub use event::{DiagnosticEvent, EventKind, EventPage, EventQuery, Layer, Tier};
