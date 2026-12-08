use bevy::prelude::*;

pub(crate) struct WebviewCoreComponentsPlugin;

impl Plugin for WebviewCoreComponentsPlugin {
    fn build(&self, app: &mut App) {
        app.register_type::<WebviewSize>()
            .register_type::<ServoWebviewUri>();
    }
}

/// Specifies the URI of an offscreen Servo webview.
///
/// `cef://localhost/<path>` and `servo://localhost/<path>` are automatically served from the
/// local Bevy assets directory through the in-process loopback HTTP server; `http(s)://` URLs
/// are loaded directly (e.g. a Vite dev server via `REACT_HUD_URL`).
#[derive(Component, Debug, Clone, PartialEq, Eq, Hash, Reflect)]
#[reflect(Component, Debug)]
#[require(WebviewSize)]
pub struct ServoWebviewUri(pub String);

impl ServoWebviewUri {
    pub fn new(uri: impl Into<String>) -> Self {
        Self(uri.into())
    }
}

/// Logical view dimensions and the device scale factor used for offscreen painting.
#[derive(Reflect, Component, Debug, Copy, Clone, PartialEq)]
#[reflect(Component, Debug, Default)]
pub struct WebviewSize {
    pub logical: Vec2,
    pub scale_factor: f32,
}

impl Default for WebviewSize {
    fn default() -> Self {
        Self {
            logical: Vec2::splat(800.0),
            scale_factor: 1.0,
        }
    }
}

impl From<&Window> for WebviewSize {
    fn from(window: &Window) -> Self {
        Self {
            logical: window.size().max(Vec2::ONE),
            scale_factor: window.scale_factor(),
        }
    }
}
