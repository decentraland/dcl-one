//! The av backend's interface, the same on every platform: a source is driven with
//! [`AVCommand`]s and reports [`VideoData`]. Native decodes with ffmpeg on a thread; the web
//! plays the source in a page media element ([`crate::html`]).

#[derive(Debug)]
pub enum AVCommand {
    Play,
    Pause,
    Repeat(bool),
    Seek(f64),
    /// Applied where the backend mixes: the page element on the web, the kira sound on native.
    Volume(f32),
    /// 0 (left) to 1 (right) at 0.5 in the centre, for a sound heard from one place: its channels
    /// are mixed to one first, so that each is heard from any side. `None`, as at the start, plays
    /// the sound as it is. Applied where [`Self::Volume`] is; on the web through the page's audio
    /// context, which can reload an audio stream the first time ([`crate::source_state`]).
    Panning(Option<f32>),
    Dispose,
}

pub struct VideoInfo {
    pub width: u32,
    pub height: u32,
    pub rate: f64,
    pub length: f64,
}

pub enum VideoData {
    Info(VideoInfo),
    Frame(VideoFrame, f64),
}

/// A decoded frame. Native carries the pixels; on the web the page copied the frame straight to
/// the render worker, which writes it into the target image itself, so only the arrival is
/// reported.
pub struct VideoFrame {
    #[cfg(all(not(target_arch = "wasm32"), feature = "ffmpeg"))]
    pub(crate) frame: ffmpeg_next::frame::Video,
}

impl VideoFrame {
    /// The frame's rgba pixels, if they come through the engine.
    pub fn data(&self) -> Option<&[u8]> {
        #[cfg(all(not(target_arch = "wasm32"), feature = "ffmpeg"))]
        {
            Some(self.frame.data(0))
        }
        #[cfg(not(all(not(target_arch = "wasm32"), feature = "ffmpeg")))]
        {
            None
        }
    }
}
