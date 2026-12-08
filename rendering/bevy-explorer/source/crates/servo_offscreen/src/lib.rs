//! Servo offscreen-rendered webview for Bevy: paints the React HUD into a Bevy `Image` via
//! Servo's `SoftwareRenderingContext` with a transparent background, serves bundled assets from
//! an in-process loopback HTTP server, and bridges page JS <-> Bevy via `window.cef.{emit,listen}`.

mod browsers;
mod components;
mod cursor;
mod ipc;
mod keyboard;
mod server;

use bevy::prelude::*;
use std::path::PathBuf;

pub mod prelude {
    pub use crate::ServoOffscreenPlugin;
    pub use crate::browsers::{Browsers, EditCommand, RenderPaintElementType, RenderTexture};
    pub use crate::components::{ServoWebviewUri, WebviewSize};
    pub use crate::downloads_dir;
    pub use crate::ipc::{HostEmitEvent, JsEmitEventPlugin};
}

/// Where downloads are saved, created when missing (parity with `cef_offscreen::downloads_dir`).
pub fn downloads_dir() -> Option<PathBuf> {
    let dir = directories::UserDirs::new()?.home_dir().join("Downloads");
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir)
}

/// Hosts offscreen Servo webviews inside Bevy: Servo runtime + event-loop pump, loopback asset
/// & IPC server, webview lifecycle (`ServoWebviewUri` + `WebviewSize`), keyboard forwarding,
/// and cursor-icon relay.
pub struct ServoOffscreenPlugin;

impl Plugin for ServoOffscreenPlugin {
    fn build(&self, app: &mut App) {
        app.add_plugins((
            components::WebviewCoreComponentsPlugin,
            ipc::IpcPlugin,
            cursor::SystemCursorIconPlugin,
            browsers::BrowsersPlugin,
            keyboard::KeyboardPlugin,
        ));
    }
}
