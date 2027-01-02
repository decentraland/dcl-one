#[cfg(feature = "media-player")]
mod ffmpeg_or_html;

// This crate links comms, and with it libwebrtc. Keep this test here, not in `media-player`:
// libwebrtc bundles chromium's ffmpeg, and if those symbols shadow the ffmpeg the engine links,
// https sourcing and decoding fail in exactly this binary and nowhere ffmpeg is linked on its own.
#[cfg(all(feature = "media-player", not(target_arch = "wasm32")))]
#[test]
fn https_source_opens_beside_libwebrtc() {
    ffmpeg_or_html::test_https_source_opens();
}

/// A player's threads outlive its app; once it is gone they must leave promptly, even while
/// the source stalls, which is what the client's exit relies on.
///
/// The join covers every av thread in the process, so this assumes the tests run one at a
/// time (`--test-threads=1`, as CI does); alongside another test's live app it can time out.
#[cfg(all(feature = "media-player", not(target_arch = "wasm32")))]
#[test]
fn av_threads_leave_once_their_app_is_gone() {
    ffmpeg_or_html::test_stalled_source_shutdown();
}
