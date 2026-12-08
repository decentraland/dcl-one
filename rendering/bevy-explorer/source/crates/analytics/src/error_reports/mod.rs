//! Error reports to Sentry from the desktop build; on the web every call here does nothing.

#[cfg(not(target_arch = "wasm32"))]
mod native;
#[cfg(not(target_arch = "wasm32"))]
pub use native::{init, layer, set_consent, set_player, set_scene, Guard};

#[cfg(target_arch = "wasm32")]
mod inert;
#[cfg(target_arch = "wasm32")]
pub use inert::{init, set_consent, set_player, set_scene, Guard};

/// What the run knows when it starts.
pub struct Settings {
    pub release: String,
    /// `prod` or `dev`, as the analytics events carry it.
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
    pub wallet: String,
    /// A scene being developed: network failures there are not reported.
    pub local_scene: bool,
}

/// The scene the player stands in.
pub struct SceneTags {
    pub base_parcel: String,
    pub name: String,
    pub sdk_version: String,
}
