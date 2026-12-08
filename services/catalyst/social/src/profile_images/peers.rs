//! The sync sources (`SYNC_SOURCE`, and the DAO catalyst list when sync reads
//! it), asked whether they hold a profile by a worker with an origin
//! (`PROFILE_IMAGES_ORIGIN_URL`). A profile a source
//! holds came from the network the origin draws for, so the worker leaves its
//! pictures to the origin, which `/profile-images` asks before anything is
//! drawn here; it draws only the profiles deployed here, which no source holds.
//! A profile the origin has not drawn has no picture here until it does.
//!
//! A source holds an entity when `GET {source}/contents/{entity}` (its entity
//! file, a few kilobytes) answers 2xx with that file: a body whose hash is not
//! the entity id, as from a host that answers 200 for any path, is no answer.
//! Sources are read as sync downloads a
//! file: with the sync client, which trusts the `SYNC_SOURCE` hosts, following
//! at most two checked redirects. All are asked at once, and the first 2xx
//! settles it, so a question takes at most one request's limit. When none
//! holds it, one 404 is enough to draw it here: a source that answers anything
//! else, or not at all, does not hold back the profiles deployed here while
//! another answers. With no source answering, the question stays open.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use futures::StreamExt;
use futures::stream::FuturesUnordered;

use parking_lot::RwLock;

use crate::auth::verify_hash;
use crate::http::{
    CheckedRedirectClient, SendError, get_following_checked_redirects, read_body_capped,
};

/// One request's limit, its body included.
const TIMEOUT: Duration = if cfg!(test) {
    Duration::from_millis(500)
} else {
    Duration::from_secs(10)
};

/// The most of an answer read, whole so its connection serves the next
/// request: entity files are a few kilobytes.
const BODY_MAX: usize = 64 * 1024;

/// Redirects followed per request, as sync's file downloads follow them.
const MAX_REDIRECTS: usize = 2;

/// A handle: its clones share the sources, so a refresh reaches the worker.
#[derive(Clone)]
pub struct Peers {
    http: CheckedRedirectClient,
    sources: Arc<RwLock<Vec<String>>>,
}

impl Peers {
    /// `http`: the sync client (`content::sync::sync_http_client`). `sources`:
    /// peer content URLs, as `parse_sync_sources` returns them.
    pub fn new(http: CheckedRedirectClient, sources: Vec<String>) -> Self {
        let peers = Self {
            http,
            sources: Arc::default(),
        };
        peers.set_sources(sources);
        peers
    }

    pub fn sources(&self) -> Vec<String> {
        self.sources.read().clone()
    }

    /// Replaces the sources, without a trailing `/` and without repeats
    /// (compared case-insensitively).
    pub fn set_sources(&self, sources: Vec<String>) {
        let mut seen = HashSet::new();
        let sources = sources
            .into_iter()
            .map(|source| source.trim_end_matches('/').to_string())
            .filter(|source| seen.insert(source.to_ascii_lowercase()))
            .collect();
        *self.sources.write() = sources;
    }

    /// Whether a source holds `entity`, a deployment's id. `Err` names a
    /// source that could not answer, when no source answered at all.
    pub async fn hold(&self, entity: &str) -> Result<bool, String> {
        let sources = self.sources();
        let mut answers: FuturesUnordered<_> = sources
            .iter()
            .map(|source| async move {
                let url = format!("{source}/contents/{entity}");
                let got = tokio::time::timeout(TIMEOUT, async {
                    let resp =
                        get_following_checked_redirects(&self.http, &url, MAX_REDIRECTS).await?;
                    let status = resp.status();
                    // Past the cap it is no entity file.
                    let body = read_body_capped(resp, BODY_MAX).await.ok();
                    Ok::<_, SendError>((status, body))
                })
                .await;
                (source, got)
            })
            .collect();
        let mut missing = false;
        let mut unanswered = None;
        while let Some((source, got)) = answers.next().await {
            match got {
                Ok(Ok((status, Some(body))))
                    if status.is_success() && verify_hash(&body, entity) =>
                {
                    return Ok(true);
                }
                Ok(Ok((status, _))) if status.is_success() => {
                    unanswered = Some(format!(
                        "{source} answered {status} without {entity}'s file"
                    ))
                }
                Ok(Ok((reqwest::StatusCode::NOT_FOUND, _))) => missing = true,
                Ok(Ok((status, _))) => unanswered = Some(format!("{source} answered {status}")),
                Ok(Err(e)) => unanswered = Some(format!("{source}: {e}")),
                Err(_) => {
                    unanswered = Some(format!("{source}: no answer in {} ms", TIMEOUT.as_millis()))
                }
            }
        }
        match unanswered {
            Some(error) if !missing => Err(error),
            _ => Ok(false),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A source on loopback that takes connections and never answers.
    async fn silent() -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let mut open = Vec::new();
            while let Ok((socket, _)) = listener.accept().await {
                open.push(socket);
            }
        });
        format!("http://{addr}/content")
    }

    /// A source on loopback that holds nothing.
    async fn empty() -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = axum::Router::new().fallback(|| async { axum::http::StatusCode::NOT_FOUND });
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        format!("http://{addr}/content")
    }

    fn peers(sources: Vec<String>) -> Peers {
        let http = crate::content::sync::sources_http_client(&sources).unwrap();
        Peers::new(http, sources)
    }

    #[test]
    fn each_source_is_asked_once() {
        let http = crate::content::sync::sources_http_client(&[]).unwrap();
        let peers = Peers::new(http, vec!["https://a.example/content/".into()]);
        peers.set_sources(vec![
            "https://b.example/content".into(),
            "https://A.example/content".into(),
            "https://a.example/content/".into(),
        ]);
        assert_eq!(
            peers.sources(),
            ["https://b.example/content", "https://A.example/content"]
        );
    }

    #[tokio::test]
    async fn a_source_that_does_not_answer_holds_nothing_back_while_another_does() {
        let (silent, empty) = (silent().await, empty().await);
        let alone = peers(vec![silent.clone()]).hold("bafkreientity").await;
        assert!(alone.unwrap_err().contains("no answer in 500 ms"));
        assert_eq!(
            peers(vec![silent, empty]).hold("bafkreientity").await,
            Ok(false)
        );
    }
}
