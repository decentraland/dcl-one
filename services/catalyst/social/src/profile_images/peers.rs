//! The sync sources (`SYNC_SOURCE`), asked whether they hold a profile by a
//! worker with an origin (`PROFILE_IMAGES_ORIGIN_URL`). A profile a source
//! holds came from the network the origin draws for, so the worker leaves its
//! pictures to the origin, which `/profile-images` asks before anything is
//! drawn here; it draws only the profiles deployed here, which no source holds.
//! A profile the origin has not drawn has no picture here until it does.
//!
//! A source holds an entity when `HEAD {source}/contents/{entity}` (its entity
//! file) answers 2xx. A 404 from every source means none holds it. A source
//! that answers anything else, or not at all, leaves the question open unless
//! another source holds the entity.

use std::time::Duration;

use crate::http::Outbound;

/// One request's limit.
const TIMEOUT: Duration = Duration::from_secs(10);

pub struct Peers {
    http: Outbound,
    sources: Vec<String>,
}

impl Peers {
    /// `sources`: peer content URLs, as `parse_sync_sources` returns them.
    pub fn new(http: Outbound, sources: Vec<String>) -> Self {
        Self {
            http,
            sources: sources
                .into_iter()
                .map(|source| source.trim_end_matches('/').to_string())
                .collect(),
        }
    }

    pub fn sources(&self) -> &[String] {
        &self.sources
    }

    /// Whether a source holds `entity`, a deployment's id. `Err` names a
    /// source that could not answer, when no source holds it.
    pub async fn hold(&self, entity: &str) -> Result<bool, String> {
        let mut unanswered = None;
        for source in &self.sources {
            let url = format!("{source}/contents/{entity}");
            let sent = self
                .http
                .request(reqwest::Method::HEAD, &url)
                .timeout(TIMEOUT)
                .send()
                .await;
            match sent {
                Ok(resp) if resp.status().is_success() => return Ok(true),
                Ok(resp) if resp.status() == reqwest::StatusCode::NOT_FOUND => {}
                Ok(resp) => unanswered = Some(format!("{source} answered {}", resp.status())),
                Err(e) => unanswered = Some(format!("{source}: {e}")),
            }
        }
        unanswered.map_or(Ok(false), Err)
    }
}
