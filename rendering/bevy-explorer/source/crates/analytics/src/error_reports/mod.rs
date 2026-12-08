//! Error reports to Sentry: the desktop build sends a panic itself, the web build hands one to the
//! page, whose browser SDK sends it. Log lines are breadcrumbs that ride on a crash, never events.

use std::sync::atomic::Ordering;

mod routing;
pub use routing::{layer, set_consent, set_player, set_scene};

#[cfg(not(target_arch = "wasm32"))]
mod native;
#[cfg(not(target_arch = "wasm32"))]
use native as platform;
#[cfg(not(target_arch = "wasm32"))]
pub use native::{init, Guard};

#[cfg(any(target_arch = "wasm32", test))]
mod queue;
#[cfg(target_arch = "wasm32")]
mod web;
#[cfg(target_arch = "wasm32")]
use web as platform;
#[cfg(target_arch = "wasm32")]
pub use web::{dsn, init, report_panic, take};

/// What the run knows when it starts.
pub struct Settings {
    /// The Explorer's version string; the web build's page takes it from the engine instead.
    pub release: String,
    /// `prod` or `dev`, as the analytics events carry it; the web build's page takes it too.
    pub environment: &'static str,
    /// The analytics session id, so a report joins its Segment events.
    pub session_id: String,
    /// The terms are already accepted.
    pub consent: bool,
    pub catalyst_url: String,
    pub content_url: String,
    pub lambda_url: String,
}

/// Who is playing, as it changes with sign-in and the realm.
pub struct Player {
    /// The session the Segment events carry; the engine mints it when the host passes none.
    pub session_id: String,
    pub wallet: String,
}

/// The scene the player stands in.
pub struct SceneTags {
    pub base_parcel: String,
    pub name: String,
    pub sdk_version: String,
}

/// Whether this run reports: the build has a DSN and `init` started it.
pub fn enabled() -> bool {
    routing::ENABLED.load(Ordering::Relaxed)
}

/// Whether the terms are accepted, as reports see it.
pub fn consented() -> bool {
    routing::CONSENT.load(Ordering::Relaxed)
}

/// Panics reported this session; the web page's own crash reports are not counted here.
pub fn panics() -> u32 {
    routing::PANICS.load(Ordering::Relaxed)
}
