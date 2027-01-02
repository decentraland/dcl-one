use bevy::prelude::*;

/// Runs the backend and inserts the [`crate::MediaPlayerSpawner`]. Every plugin that opens players
/// adds it unless the app has it. Natively it initializes FFmpeg and starts the players' sounds on the
/// main thread; on the web it relays the page's media events and copies frames into images on
/// the render worker.
pub struct MediaPlayerPlugin;

impl Plugin for MediaPlayerPlugin {
    #[cfg(target_arch = "wasm32")]
    fn build(&self, app: &mut App) {
        app.add_plugins(crate::html::plugin::HtmlMediaPlugin)
            .insert_resource(crate::MediaPlayerSpawner {});
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn build(&self, app: &mut App) {
        crate::ffmpeg::build_ffmpeg_plugin(app);
    }
}
