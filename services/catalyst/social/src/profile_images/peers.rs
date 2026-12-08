//! The sync sources (`SYNC_SOURCE`), asked whether they hold a profile by a
//! worker with an origin (`PROFILE_IMAGES_ORIGIN_URL`). A profile a source
//! holds came from the network the origin draws for, so the worker leaves its
//! pictures to the origin, which `/profile-images` asks before anything is
//! drawn here; it draws only the profiles deployed here, which no source holds.
//! A profile the origin has not drawn has no picture here until it does.
//!
//! A source holds an entity when `GET {source}/contents/{entity}` (its entity
//! file, a few kilobytes) answers 2xx. Sources are read as sync downloads a
//! file: with the sync client, which trusts the `SYNC_SOURCE` hosts, following
//! at most two checked redirects. When none holds it, one 404 is enough to draw
//! it here: a source that answers anything else, or not at all, does not hold
//! back the profiles deployed here while another answers. With no source
//! answering, the question stays open.

use std::time::Duration;

use crate::http::{CheckedRedirectClient, get_following_checked_redirects};

/// One request's limit.
const TIMEOUT: Duration = Duration::from_secs(10);

/// Redirects followed per request, as sync's file downloads follow them.
const MAX_REDIRECTS: usize = 2;

pub struct Peers {
    http: CheckedRedirectClient,
    sources: Vec<String>,
}

impl Peers {
    /// `http`: the sync client (`content::sync::sync_http_client`). `sources`:
    /// peer content URLs, as `parse_sync_sources` returns them.
    pub fn new(http: CheckedRedirectClient, sources: Vec<String>) -> Self {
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
    /// source that could not answer, when no source answered at all.
    pub async fn hold(&self, entity: &str) -> Result<bool, String> {
        let mut missing = false;
        let mut unanswered = None;
        for source in &self.sources {
            let url = format!("{source}/contents/{entity}");
            let got = tokio::time::timeout(
                TIMEOUT,
                get_following_checked_redirects(&self.http, &url, MAX_REDIRECTS),
            )
            .await;
            match got {
                Ok(Ok(resp)) if resp.status().is_success() => return Ok(true),
                Ok(Ok(resp)) if resp.status() == reqwest::StatusCode::NOT_FOUND => missing = true,
                Ok(Ok(resp)) => unanswered = Some(format!("{source} answered {}", resp.status())),
                Ok(Err(e)) => unanswered = Some(format!("{source}: {e}")),
                Err(_) => {
                    unanswered = Some(format!("{source}: no answer in {}s", TIMEOUT.as_secs()))
                }
            }
        }
        match unanswered {
            Some(error) if !missing => Err(error),
            _ => Ok(false),
        }
    }
}
