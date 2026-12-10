//! On-demand HTTP asset source for externalized Explorer assets on `wasm32`.
//!
//! Large non-boot assets (classified in `crates/assets/src/policy.rs`) are
//! omitted from the WASM binary and staged beside `engine/` at
//! `engine/assets/`. Each request is validated against the compile-time
//! [`crate::WEB_EXTERNAL_ASSETS`] allowlist and fetched with a per-file content
//! hash (`?v=<hash>`) and `RequestCache::ForceCache` so warm visits reuse the
//! browser HTTP disk cache without revalidation while content changes
//! immediately bust the cache.

use std::path::{Component, Path};
#[cfg(target_arch = "wasm32")]
use std::sync::OnceLock;

/// Name of the Bevy `AssetSource` registered for externalized web assets.
#[cfg(target_arch = "wasm32")]
pub(crate) const WEB_ASSET_SOURCE: &str = "web-assets";

#[cfg(target_arch = "wasm32")]
static ASSETS_BASE_URL: OnceLock<String> = OnceLock::new();

/// Validates and normalizes an HTTP(S) base URL for staged web assets.
///
/// Rejects non-HTTP(S) schemes, missing hosts, embedded credentials, query
/// strings, fragments, and whitespace/control characters so invalid values
/// cannot poison `ASSETS_BASE_URL` or smuggle parameters.
pub(crate) fn validate_base_url(base_url: &str) -> Option<String> {
    if base_url.is_empty()
        || base_url
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '?' | '#'))
    {
        return None;
    }
    let rest = base_url
        .strip_prefix("https://")
        .or_else(|| base_url.strip_prefix("http://"))?;
    let authority = rest.split('/').next()?;
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    Some(base_url.trim_end_matches('/').to_owned())
}

/// Sets the absolute HTTP base URL where staged web assets are hosted
/// (for example `https://decentraland.org/play/engine/assets`).
///
/// Called from JS (`engine.js` / `headless.js`) right after WASM instantiation
/// so the base URL is visible in shared linear memory across all workers.
/// Invalid URLs are ignored rather than poisoning the `OnceLock`.
#[cfg(target_arch = "wasm32")]
pub fn set_assets_base_url(base_url: impl Into<String>) {
    let raw = base_url.into();
    let Some(normalized) = validate_base_url(&raw) else {
        bevy::log::error!("ignoring invalid web assets base URL: {raw:?}");
        return;
    };
    let _ = ASSETS_BASE_URL.set(normalized);
}

/// Returns the configured web assets base URL, if set.
#[cfg(target_arch = "wasm32")]
pub(crate) fn assets_base_url() -> Option<&'static str> {
    ASSETS_BASE_URL.get().map(String::as_str)
}

/// Normalizes a relative asset path into forward-slash form, rejecting empty
/// paths and any path traversal or root/prefix components.
pub(crate) fn normalize_asset_path(path: &Path) -> Option<String> {
    let mut parts = Vec::new();
    for component in path.components() {
        match component {
            Component::Normal(segment) => parts.push(segment.to_str()?),
            Component::CurDir => {}
            _ => return None,
        }
    }
    if parts.is_empty() {
        return None;
    }
    Some(parts.join("/"))
}

/// Looks up the compile-time content hash for an externalized web asset.
pub(crate) fn lookup_external_hash(relative_path: &str) -> Option<&'static str> {
    crate::WEB_EXTERNAL_ASSETS
        .binary_search_by_key(&relative_path, |(path, _)| *path)
        .ok()
        .map(|idx| crate::WEB_EXTERNAL_ASSETS[idx].1)
}

/// Resolves an allowlisted externalized asset path to its cache-busted URL.
/// Returns `None` for any invalid base URL or path not in [`crate::WEB_EXTERNAL_ASSETS`].
pub(crate) fn resolve_external_url(base_url: &str, path: &Path) -> Option<String> {
    let base = validate_base_url(base_url)?;
    let relative = normalize_asset_path(path)?;
    let hash = lookup_external_hash(&relative)?;
    Some(format!("{base}/{relative}?v={hash}"))
}

#[cfg(target_arch = "wasm32")]
mod wasm_reader {
    use std::path::Path;
    use std::sync::{Arc, OnceLock};
    use std::time::Duration;

    use bevy::asset::io::{
        AssetReader, AssetReaderError, AssetSource, PathStream, Reader, VecReader,
    };
    use bevy::prelude::*;

    use super::{assets_base_url, resolve_external_url, WEB_ASSET_SOURCE};

    const HEADERS_TIMEOUT: Duration = Duration::from_secs(30);
    const IDLE_TIMEOUT: Duration = Duration::from_secs(30);

    static HTTP_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

    /// Registers the `web-assets://` [`AssetSource`]. Must be added before
    /// `AssetPlugin`.
    pub struct WebAssetsSourcePlugin;

    impl Plugin for WebAssetsSourcePlugin {
        fn build(&self, app: &mut App) {
            app.register_asset_source(
                WEB_ASSET_SOURCE,
                AssetSource::build().with_reader(|| Box::new(WebAssetsReader)),
            );
        }
    }

    struct WebAssetsReader;

    async fn fetch_bytes(url: &str, path: &Path) -> Result<VecReader, AssetReaderError> {
        let client = HTTP_CLIENT.get_or_init(reqwest::Client::new);
        let fetched = platform::http::retry_fetch(
            (),
            platform::http::DEFAULT_RETRY_ATTEMPTS,
            true,
            |(), _| async move {
                let request = client
                    .get(url)
                    .fetch_cache_force_cache()
                    .fetch_credentials_omit();
                (
                    (),
                    platform::http::fetch(request, HEADERS_TIMEOUT, IDLE_TIMEOUT).await,
                )
            },
            |e: &reqwest::Error| Some(e),
            |attempt, max, _, delay| {
                bevy::log::warn!(
                    "web asset {path:?} fetch failed (attempt {attempt}/{max}); retrying in {delay:?}"
                );
            },
            async_std::task::sleep,
        )
        .await
        .map_err(|err| match err {
            platform::FetchError::Status(status, _) if matches!(status.as_u16(), 403 | 404) => {
                AssetReaderError::NotFound(path.to_path_buf())
            }
            platform::FetchError::Status(status, _) => AssetReaderError::HttpError(status.as_u16()),
            platform::FetchError::Headers | platform::FetchError::Stalled => {
                AssetReaderError::Io(Arc::new(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    format!("timed out fetching web asset {path:?}"),
                )))
            }
            platform::FetchError::Send(e) | platform::FetchError::Body(e) => {
                AssetReaderError::Io(Arc::new(std::io::Error::other(format!(
                    "fetch web asset {path:?}: {e}"
                ))))
            }
        })?;
        Ok(VecReader::new(fetched.body))
    }

    impl AssetReader for WebAssetsReader {
        async fn read<'a>(&'a self, path: &'a Path) -> Result<impl Reader + 'a, AssetReaderError> {
            let base_url = assets_base_url().ok_or_else(|| {
                AssetReaderError::Io(Arc::new(std::io::Error::other(
                    "web assets base URL not initialized (engine_set_assets_base_url was not called)",
                )))
            })?;
            let url = resolve_external_url(base_url, path)
                .ok_or_else(|| AssetReaderError::NotFound(path.to_path_buf()))?;
            fetch_bytes(&url, path).await
        }

        async fn read_meta<'a>(
            &'a self,
            path: &'a Path,
        ) -> Result<impl Reader + 'a, AssetReaderError> {
            // Externalized Explorer assets ship without `.meta` sidecar files;
            // failing immediately avoids a wasted HTTP 404 round-trip per load.
            Err::<VecReader, _>(AssetReaderError::NotFound(path.to_path_buf()))
        }

        async fn read_directory<'a>(
            &'a self,
            path: &'a Path,
        ) -> Result<Box<PathStream>, AssetReaderError> {
            Err(AssetReaderError::NotFound(path.to_path_buf()))
        }

        async fn is_directory<'a>(&'a self, _path: &'a Path) -> Result<bool, AssetReaderError> {
            Ok(false)
        }
    }
}

#[cfg(target_arch = "wasm32")]
pub use wasm_reader::WebAssetsSourcePlugin;
