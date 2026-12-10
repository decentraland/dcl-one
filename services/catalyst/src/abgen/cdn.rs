//! The asset-bundle CDN as the conversion's result: a converted entity has a
//! manifest for each platform at `manifest/<entityId>_<platform>.json`, which the
//! converter writes once that platform's bundles are published, a scene with no
//! convertible model included (its manifest lists no files). The rule comes from the
//! converter, `decentraland/abgen` at commit `66774a1f42d5`: `crate/src/manifest.rs`
//! (the manifest's fields and its `exitCode` values 0 and 12), `crate/src/live.rs` (the
//! `manifest/` key and the write after each platform's bundles, made whatever the bundle
//! count), `lambda/src/output.rs` and `lambda/src/notify.rs` (the failure manifest, whose
//! other `exitCode` names no bundle). It has been checked against one published manifest,
//! not against a full run. The node reads the
//! address the function publishes to, `ABGEN_RESULT_CDN`, itself: not the
//! upstream of its own `/ab-cdn` route, which is another CDN, and not through
//! that route, whose cache would keep an absent or failed answer. The address
//! must be a passive store: a GET of a missing manifest must start no work. The
//! layout is the same for a Genesis scene, a world scene, a wearable and an emote: the
//! converter's wearable lane writes the same two manifests at the same keys (its
//! `lambda/src/output.rs`, read at commit `2ffe978`, not checked against a published
//! wearable manifest). The Bevy lane's
//! manifest is not read: its failure does not fail the conversion. A failure tombstone
//! whose `Last-Modified` is later than the send being verified ends that send's wait
//! ([`Seen::Failed`]); one with no readable date, or an older one, is [`Seen::Absent`].

use std::time::Duration;

use anyhow::Context;
use chrono::NaiveDateTime;

use crate::http::{self, HttpClientCfg, Outbound};
use crate::worlds::core::reprocess::PLATFORMS;

/// One request's budget, connection included.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
/// A manifest is read up to this many bytes.
const MANIFEST_BODY_CAP: usize = 4 << 20;
/// An answer that is no manifest has up to this many bytes read and dropped, so the
/// connection returns to the pool instead of being closed.
const DRAIN_CAP: usize = 4 * 1024;
/// `exitCode` of a manifest whose conversion left bundles standing: all
/// converted, or some assets tolerated as failed (the converter's `12`). A
/// failure tombstone carries another code and names no bundle.
fn standing(exit_code: i64) -> bool {
    matches!(exit_code, 0 | 12)
}

/// What the CDN says about an entity's conversion.
#[derive(Debug, PartialEq, Eq)]
pub enum Seen {
    /// Every platform's manifest is there and stands.
    Converted,
    /// A manifest is missing (404, or 403 as a bucket answers a missing
    /// key) or is a failure tombstone that is not known to follow the send: the
    /// conversion has not finished.
    Absent,
    /// A failure tombstone whose `Last-Modified` is later than the send being
    /// verified: the conversion of that send ended without bundles. The manifest may
    /// also be an earlier send's, which the caller rules out before it ends the wait.
    Failed,
    /// No answer to count: a transport error, another status or a manifest
    /// that does not parse. The reason names no URL.
    Unknown(String),
}

pub struct Cdn {
    client: Outbound,
    base: String,
}

impl Cdn {
    /// A reader of the CDN at `base`: a public `http(s)` URL with no credentials, query
    /// or fragment; the message names no value.
    pub fn new(base: &str) -> anyhow::Result<Self> {
        // The request path refuses private, internal and single-label hosts and follows no
        // redirect, so such an address would answer `Unknown` for every check: refuse it here.
        let valid = http::is_safe_http_url(base)
            && url::Url::parse(base.trim()).is_ok_and(|url| {
                url.query().is_none()
                    && url.fragment().is_none()
                    && url.username().is_empty()
                    && url.password().is_none()
            });
        anyhow::ensure!(
            valid,
            "ABGEN_RESULT_CDN is not a public http(s) URL without credentials, query or fragment"
        );
        let client = Outbound::new(HttpClientCfg::default().with_total_timeout(REQUEST_TIMEOUT))
            .context("building the asset-bundle CDN client")?;
        Ok(Self::with_client(client, base))
    }

    pub(super) fn with_client(client: Outbound, base: &str) -> Self {
        Self {
            client,
            base: base.trim().trim_end_matches('/').to_string(),
        }
    }

    /// Whether the conversion of `entity_id` has published its result. One
    /// request while the first platform's manifest is missing, one for each
    /// platform once it is there. `sent` is when the send being verified was accepted
    /// (UTC): a failure tombstone modified after it is [`Seen::Failed`].
    pub async fn seen(&self, entity_id: &str, sent: NaiveDateTime) -> Seen {
        if entity_id.is_empty() || !entity_id.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return Seen::Unknown("the entity id is not a content id".to_string());
        }
        // The converter publishes the platforms in this order, so the last one is written last:
        // checked first, a conversion still running is seen at the first request.
        for platform in PLATFORMS.iter().rev() {
            match self.manifest(entity_id, platform, sent).await {
                Seen::Converted => {}
                other => return other,
            }
        }
        Seen::Converted
    }

    async fn manifest(&self, entity_id: &str, platform: &str, sent: NaiveDateTime) -> Seen {
        let url = format!("{}/manifest/{entity_id}_{platform}.json", self.base);
        let response = match self.client.get(url).timeout(REQUEST_TIMEOUT).send().await {
            Ok(response) => response,
            Err(e) => return Seen::Unknown(format!("the CDN request failed: {e}")),
        };
        let status = response.status();
        if matches!(status.as_u16(), 403 | 404) {
            drain(response).await;
            return Seen::Absent;
        }
        if status.as_u16() != 200 {
            drain(response).await;
            return Seen::Unknown(format!("the CDN answered {}", status.as_u16()));
        }
        // An HTTP date is read as an RFC 2822 one: `GMT` is a zone that format names.
        let modified = response
            .headers()
            .get(reqwest::header::LAST_MODIFIED)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| chrono::DateTime::parse_from_rfc2822(value).ok())
            .map(|time| time.naive_utc());
        let body = match http::read_body_capped(response, MANIFEST_BODY_CAP).await {
            Ok(body) => body,
            Err(e) => return Seen::Unknown(format!("reading the manifest: {e}")),
        };
        let code = serde_json::from_slice::<serde_json::Value>(&body)
            .ok()
            .and_then(|manifest| manifest.get("exitCode").and_then(serde_json::Value::as_i64));
        match code {
            Some(code) if standing(code) => Seen::Converted,
            Some(_) if modified.is_some_and(|time| time > sent) => Seen::Failed,
            Some(_) => Seen::Absent,
            None => Seen::Unknown("the manifest has no exit code".to_string()),
        }
    }
}

/// Reads and drops a small, capped part of an answer that is not used.
async fn drain(response: reqwest::Response) {
    let _ = http::read_body_capped(response, DRAIN_CAP).await;
}

#[cfg(test)]
pub(super) mod fake {
    use std::collections::HashMap;
    use std::sync::Arc;

    use axum::extract::{Path, State};
    use axum::http::{HeaderMap, HeaderValue, StatusCode};
    use parking_lot::Mutex;

    /// What the stand-in serves for one key: status, body and `Last-Modified`.
    type Object = (u16, String, Option<String>);

    /// A local stand-in for the CDN: serves `manifest/<name>` from a table
    /// (status and body), 404 for what it does not hold, counting requests.
    #[derive(Clone, Default)]
    pub struct Fake {
        pub origin: String,
        objects: Arc<Mutex<HashMap<String, Object>>>,
        hits: Arc<Mutex<Vec<String>>>,
        fallback: Arc<Mutex<u16>>,
    }

    impl Fake {
        pub async fn start() -> Self {
            let fake = Self {
                fallback: Arc::new(Mutex::new(404)),
                ..Self::default()
            };
            let app = axum::Router::new()
                .route("/manifest/{name}", axum::routing::get(serve))
                .with_state(fake.clone());
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let origin = format!("http://{}", listener.local_addr().unwrap());
            tokio::spawn(async move {
                axum::serve(listener, app).await.unwrap();
            });
            Self { origin, ..fake }
        }

        /// Serves a manifest with `exit_code` for `entity_id` on `platform`.
        pub fn publish(&self, entity_id: &str, platform: &str, exit_code: i64) {
            self.answer(
                entity_id,
                platform,
                200,
                &serde_json::json!({ "version": "v1", "files": [], "exitCode": exit_code })
                    .to_string(),
            );
        }

        pub fn answer(&self, entity_id: &str, platform: &str, status: u16, body: &str) {
            self.objects.lock().insert(
                format!("{entity_id}_{platform}.json"),
                (status, body.to_string(), None),
            );
        }

        /// Serves a manifest with `exit_code` and the `Last-Modified` header `modified`.
        pub fn publish_modified(
            &self,
            entity_id: &str,
            platform: &str,
            exit_code: i64,
            modified: &str,
        ) {
            self.objects.lock().insert(
                format!("{entity_id}_{platform}.json"),
                (
                    200,
                    serde_json::json!({ "version": "v1", "files": [], "exitCode": exit_code })
                        .to_string(),
                    Some(modified.to_string()),
                ),
            );
        }

        /// The status for every object not set with [`Fake::answer`].
        pub fn fall_back_to(&self, status: u16) {
            *self.fallback.lock() = status;
        }

        pub fn hits(&self) -> usize {
            self.hits.lock().len()
        }
    }

    async fn serve(
        State(fake): State<Fake>,
        Path(name): Path<String>,
    ) -> (StatusCode, HeaderMap, String) {
        fake.hits.lock().push(name.clone());
        let held = fake.objects.lock().get(&name).cloned();
        let (status, body, modified) = held.unwrap_or((*fake.fallback.lock(), String::new(), None));
        let mut headers = HeaderMap::new();
        if let Some(value) = modified.and_then(|text| HeaderValue::from_str(&text).ok()) {
            headers.insert(axum::http::header::LAST_MODIFIED, value);
        }
        (StatusCode::from_u16(status).unwrap(), headers, body)
    }
}
