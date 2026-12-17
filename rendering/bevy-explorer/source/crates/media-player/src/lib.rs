mod av;
#[cfg(not(target_arch = "wasm32"))]
mod ffmpeg;
#[cfg(target_arch = "wasm32")]
pub mod html;
pub mod plugin;
#[cfg(any(test, target_arch = "wasm32"))]
mod retry;
#[cfg(any(test, target_arch = "wasm32"))]
mod source_state;

pub use av::*;
#[cfg(not(target_arch = "wasm32"))]
pub use ffmpeg::*;
#[cfg(target_arch = "wasm32")]
pub use html::*;
#[cfg(any(test, target_arch = "wasm32"))]
pub use retry::{MAX_REOPENS, MediaRetryStatus, first_reopen_delay, set_first_reopen_delay};

/// Page-wide media element id.
pub type MediaId = u32;
