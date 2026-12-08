//! The engine's HTTP client for the services it calls for a scene with a delegation's signature
//! (storage, Credits).

use bevy::log::error;

/// As long as a scene server lets a scene's own fetch take.
pub(crate) const REQUEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

/// The scene client's base (user agent, TLS, connect timeout, public-only resolver) with no
/// redirects, since a redirect would carry the signed headers wherever it points, and
/// [`REQUEST_TIMEOUT`]. None if it cannot be built, which only refuses.
pub(crate) fn http_client() -> Option<&'static reqwest::Client> {
    static CLIENT: std::sync::OnceLock<Option<reqwest::Client>> = std::sync::OnceLock::new();
    CLIENT
        .get_or_init(|| {
            common::scene_http::scene_client_builder(false)
                .redirect(reqwest::redirect::Policy::none())
                .timeout(REQUEST_TIMEOUT)
                .build()
                .map_err(|error| error!("signed service: cannot build the HTTP client: {error}"))
                .ok()
        })
        .as_ref()
}

/// The response body, or None past `cap` bytes.
pub(crate) async fn capped_body(mut response: reqwest::Response, cap: usize) -> Option<Vec<u8>> {
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if body.len() + chunk.len() > cap {
            return None;
        }
        body.extend_from_slice(&chunk);
    }
    Some(body)
}
