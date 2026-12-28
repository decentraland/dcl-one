//! Scene media playback: [`MediaPlayer`] plays a source on the target's backend, FFmpeg
//! natively and HTML media on the web, and owns its outputs (audio, and frames kept in an
//! image). [`MediaPlayerPlugin`] runs what the backend needs on the app and inserts the
//! [`MediaPlayerSpawner`] that opens players.

mod av;
#[cfg(not(target_arch = "wasm32"))]
mod ffmpeg;
#[cfg(target_arch = "wasm32")]
mod html;
mod player;
mod plugin;
#[cfg(any(test, target_arch = "wasm32"))]
mod retry;
#[cfg(any(test, target_arch = "wasm32"))]
mod source_state;

pub use av::{AVCommand, VideoInfo};
pub use player::{
    MEDIA_PLAYER_BACKEND_NAME, MediaImageSizing, MediaImageUpdate, MediaPlayer, MediaPlayerClosed,
    MediaPlayerOutput, MediaPlayerSource, MediaPlayerSpawner, MediaReopenSchedule,
    MediaReopenUnsupported, MediaRetryStatus, media_reopen_schedule, set_media_first_reopen_delay,
};
pub use plugin::MediaPlayerPlugin;

pub(crate) use av::{VideoData, VideoFrame};

/// Page-wide media element id.
pub type MediaId = u32;

/// What the page thread runs: it hosts the media elements, which the engine's worker has no DOM
/// for.
#[cfg(target_arch = "wasm32")]
pub mod page {
    pub use crate::html::host::{adopt_video_element, media_host_main};
}
