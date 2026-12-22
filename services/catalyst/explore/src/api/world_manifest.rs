//! `GET /world-manifest.json` serves the Genesis City document computed
//! from active scene pointers and roads by [`native`]. Every process loads
//! the blob named by the single row in `explore.world_manifest`. Without a
//! held document the route answers the unavailable envelope.

use std::sync::Arc;

use anyhow::Context as _;
use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use bytes::Bytes;
use chrono::NaiveDateTime;
use parking_lot::RwLock;
use sqlx::PgPool;

use super::Shared;
use crate::storage::Storage;

pub mod native;
pub mod universe;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Counts {
    pub occupied: i32,
    pub roads: i32,
    pub empty: i32,
}

pub struct Held {
    pub body: Bytes,
    pub cid: String,
    pub counts: Counts,
    pub fetched_at: NaiveDateTime,
}

#[derive(Default)]
pub struct WorldManifestState {
    current: RwLock<Option<Arc<Held>>>,
    reload: tokio::sync::Mutex<()>,
}

/// A known replacement must not leave the previous document current on error
/// or cancellation. Successful reads install their bytes before disarming this.
struct PendingReplacement<'a>(Option<&'a WorldManifestState>);

impl Drop for PendingReplacement<'_> {
    fn drop(&mut self) {
        if let Some(state) = self.0 {
            *state.current.write() = None;
        }
    }
}

impl WorldManifestState {
    pub fn snapshot(&self) -> Option<Arc<Held>> {
        self.current.read().clone()
    }

    fn set(&self, held: Held) {
        *self.current.write() = Some(Arc::new(held));
    }

    /// Read the local publication. A missing blob can be rebuilt from
    /// matching scene pointers and roads by the publisher.
    pub async fn load(&self, pool: &PgPool, storage: &Storage) -> anyhow::Result<()> {
        let _reload = self.reload.lock().await;
        let row: Option<(String, i32, i32, i32, NaiveDateTime)> = sqlx::query_as(
            "SELECT blob_cid, occupied_count, roads_count, empty_count, fetched_at FROM explore.world_manifest WHERE id = 1",
        )
        .fetch_optional(pool)
        .await
        .context("reading explore.world_manifest")?;
        let Some((cid, occupied, roads, empty, fetched_at)) = row else {
            *self.current.write() = None;
            return Ok(());
        };
        let counts = Counts {
            occupied,
            roads,
            empty,
        };
        if let Some(held) = self.snapshot().filter(|held| held.cid == cid) {
            if held.fetched_at != fetched_at || held.counts != counts {
                self.set(Held {
                    body: held.body.clone(),
                    cid,
                    counts,
                    fetched_at,
                });
            }
            return Ok(());
        }
        // Keep serving during the read, then atomically install the replacement.
        // Failed or cancelled reads clear the superseded document.
        let mut replacement = PendingReplacement(Some(self));
        match storage
            .retrieve(&cid)
            .await
            .context("reading the world manifest blob")?
        {
            Some(body) => self.set(Held {
                body,
                cid,
                counts,
                fetched_at,
            }),
            None => anyhow::bail!("world manifest blob {cid} is unavailable"),
        }
        replacement.0 = None;
        Ok(())
    }
}

fn http_date(t: chrono::DateTime<chrono::Utc>) -> String {
    t.format("%a, %d %b %Y %H:%M:%S GMT").to_string()
}

/// Revalidate on every use so a newly occupied parcel reaches clients as
/// soon as the process loads the publication.
pub async fn get(State(state): State<Shared>, headers: HeaderMap) -> Response {
    let Some(held) = state.world_manifest.snapshot() else {
        let message = if state.settings.content_read_through && !state.settings.content_sync_enabled
        {
            "No stored world manifest is available. This read-through node cannot publish one with sync disabled."
        } else {
            "No world manifest is available. Publication requires active Genesis scenes and, when enabled, a ready scene sync."
        };
        return super::unavailable("world-manifest", None, message);
    };
    let etag = format!("\"{}\"", held.cid);
    // Compared weakly: a CDN that compresses on the fly weakens the tag, and
    // `no-cache` costs a full body on every revalidation without the 304.
    let mut resp = if super::map::http_cache::if_none_match(&headers, &etag) {
        StatusCode::NOT_MODIFIED.into_response()
    } else {
        let mut r = Response::new(axum::body::Body::from(held.body.clone()));
        r.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
        r
    };
    let h = resp.headers_mut();
    if let Ok(v) = HeaderValue::from_str(&etag) {
        h.insert(header::ETAG, v);
    }
    if let Ok(v) = HeaderValue::from_str(&http_date(held.fetched_at.and_utc())) {
        h.insert(header::LAST_MODIFIED, v);
    }
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    resp
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn http_dates_are_imf_fixdate() {
        let t = chrono::DateTime::parse_from_rfc3339("2026-09-25T11:57:32Z")
            .unwrap()
            .with_timezone(&chrono::Utc);
        assert_eq!(http_date(t), "Fri, 25 Sep 2026 11:57:32 GMT");
    }
}
