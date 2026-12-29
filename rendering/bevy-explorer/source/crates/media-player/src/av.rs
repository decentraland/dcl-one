//! What a [`crate::MediaPlayer`] and its backend exchange, the same on every target: the player
//! drives the source with [`AVCommand`]s and the backend reports [`VideoData`].

#[derive(Debug)]
pub enum AVCommand {
    Play,
    Pause,
    Repeat(bool),
    Seek(f64),
    /// The source's audio gain, 0 to 1. Applied where the backend mixes: the page element on the
    /// web, the kira sound on native.
    Volume(f32),
    /// 0 (left) to 1 (right) at 0.5 in the centre, for a sound heard from one place: its channels
    /// are mixed to one first, so that each is heard from any side. `None`, as at the start, plays
    /// the sound as it is. Applied where [`Self::Volume`] is; on the web through the page's audio
    /// context, which can reload an audio stream the first time.
    Panning(Option<f32>),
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
