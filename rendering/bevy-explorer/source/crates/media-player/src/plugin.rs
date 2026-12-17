use bevy::prelude::*;

pub struct MediaPlugin;

impl Plugin for MediaPlugin {
    #[cfg(target_arch = "wasm32")]
    fn build(&self, app: &mut App) {
        app.add_plugins(crate::html::plugin::HtmlMediaPlugin);
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn build(&self, app: &mut App) {
        crate::ffmpeg::build_ffmpeg_plugin(app);
    }
}
