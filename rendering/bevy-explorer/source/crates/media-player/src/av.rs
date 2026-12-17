//! What a [`crate::MediaPlayer`] and its backend exchange, the same on every target: the player
//! drives the source with [`AVCommand`]s and the backend reports [`VideoData`].

#[derive(Debug)]
pub enum AVCommand {
    Play,
    Pause,
    Repeat(bool),
    Seek(f64),
    /// The source's audio gain, 0 to 1.
    Volume(f32),
    Dispose,
}

/// A video's size, frame rate (0 where the backend does not report one) and length in seconds.
pub struct VideoInfo {
    pub width: u32,
    pub height: u32,
    pub rate: f64,
    pub length: f64,
}

pub(crate) enum VideoData {
    Info(VideoInfo),
    Frame(VideoFrame, f64),
}

/// A decoded frame. Native carries the pixels; on the web the page copied the frame straight to
/// the render worker, which writes it into the target image itself, so only the arrival is
/// reported.
pub(crate) struct VideoFrame {
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) frame: ffmpeg_next::frame::Video,
}

impl VideoFrame {
    /// The frame's rgba pixels, if they come through the engine.
    pub(crate) fn data(&self) -> Option<&[u8]> {
        #[cfg(not(target_arch = "wasm32"))]
        {
            Some(self.frame.data(0))
        }
        #[cfg(target_arch = "wasm32")]
        {
            None
        }
    }
}
