//! The asset-bundle CDN the explorer loads bundles from, served as a
//! bounded read-through cache of the upstream CDN (`ab-cdn.decentraland.org`,
//! `ABGEN_UPSTREAM_AB_CDN` in the old bundle): `GET`/`HEAD /ab-cdn/<path>`
//! for the shapes the boot corpus hits, `LOD/{n}/{cid}_{n}_{platform}`,
//! `manifest/{cid}_{platform}.json`, `v{n}/{cid}_{platform}`,
//! `v{n}/{cid}/{file}` (`scene.json`, `main.crdt`, `bin/index.js`, the
//! bundle itself) and `v{n}/assets/{file}`. The old gateway rewrote
//! `v{n}/assets/x` to `v{n}/x` for the abgen server's own layout; the
//! upstream CDN keeps the `assets/` segment (probed 2026-09-25: the boot
//! corpus' `v49/assets/{cid}_{hash}_mac` answers 200 there and `v49/{cid}_
//! {hash}_mac` 404), so the request path is the upstream path and the cache
//! key, no rewrite. A fetched body is kept under [`crate::filecache`] (its
//! own directory beside the ONE blob store: the key is upstream's path, not
//! a hash of the bytes); an upstream 404 is remembered for a minute; an
//! upstream failure answers 502 without caching.
//!
//! Responses carry the producer's headers (abgen `lambda/README.md` at
//! `2ffe9780367b`, `space::object_headers`): bundles and other versioned
//! objects are content-addressed and `public, max-age=31536000, immutable`;
//! manifests (`manifest/…`) are rewritten in place by every reconversion
//! (a failure tombstone, a forced rebuild) and answer `application/json`
//! with `private, max-age=0, no-cache`.
//!
//! With `ASSET_BUNDLES_DIR` set, the publications there are the only disk
//! tier: bodies are kept under the same producer keys
//! ([`crate::publication`]), shared by every replica and never evicted, and
//! nothing is written to the pod's own disk (`AB_CDN_CACHE_DIR` is not
//! used). A bundle is published immutably as it lands and answered from the
//! publications first; a body that cannot be published is still served,
//! from memory. A manifest is mutable:
//! every request asks the upstream first and, only when the upstream has
//! none or cannot answer, falls back to the published one. A fetched
//! manifest that reports explicit success (`exitCode` 0, or 12 when some
//! assets failed and the bundles stand; a missing code is no success) has
//! its listed files fetched and published under its version lane
//! (`<version>/assets/<file>`, else `<version>/<entityId>/<file>`), then
//! replaces the published manifest, so a replica with the upstream disabled
//! serves both. A failure or malformed manifest is served, never published.
//!
//! The rest of the old bundle, the abgen registry write side, JIT
//! conversion, LOD manifest building and its denylist/queues admin, is a
//! prebuilt external binary with no source in this tree and stays out
//! (`explore::api::registry` keeps the cached upstream reader for the
//! registry reads).

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use crate::shared::routing::get;
use anyhow::Context as _;
use axum::Router;
use axum::extract::{Path, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};

use super::Shared;
use crate::filecache::{FileCache, Served, Source, Supply, valid_rel};
use crate::publication::{ASSET_BUNDLES, Ledger, Outcome, PublishedStore, overlapping};

pub const DEFAULT_UPSTREAM: &str = "https://ab-cdn.decentraland.org";
pub const DEFAULT_CACHE_DIR: &str = "/var/lib/catalyst/ab-cdn";
pub const DEFAULT_CACHE_MAX_BYTES: u64 = 21_474_836_480;
/// Served bytes memoised in memory across requests.
const MEM_CACHE_BYTES: usize = 64 << 20;
/// A bundle is tens of MB at most; anything past this is not a bundle.
pub const BODY_CAP: usize = 256 << 20;
const UPSTREAM_TIMEOUT: Duration = Duration::from_secs(120);
/// Upstream reads in flight at once. Each buffers a whole object before it
/// lands in the file cache, and every uncached key is a read of its own, so
/// a burst of distinct misses is bounded here. The slot covers the read
/// only: a fetched body stays in memory, outside this bound, until its
/// client has read it, as a body served from the file cache does.
const UPSTREAM_IN_FLIGHT: usize = 16;
/// How long a miss waits for an upstream slot before it answers 503.
const UPSTREAM_SLOT_WAIT: Duration = Duration::from_secs(10);

/// A miss that found no upstream slot within [`UPSTREAM_SLOT_WAIT`].
#[derive(Debug)]
struct UpstreamBusy;

impl std::fmt::Display for UpstreamBusy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("asset-bundle CDN upstream busy")
    }
}

impl std::error::Error for UpstreamBusy {}
pub const MAINTENANCE_INTERVAL: Duration = Duration::from_secs(600);
const IMMUTABLE: &str = "public, max-age=31536000, immutable";
/// The producer's policy for the in-place rewritten `manifest/…` objects.
const MANIFEST_CACHE_CONTROL: &str = "private, max-age=0, no-cache";
/// The producer's exit codes of a manifest whose bundles stand: a clean
/// conversion and one where some assets failed.
const SUCCESS_EXIT_CODES: [i64; 2] = [0, 12];

pub struct Cache {
    /// `AB_CDN_CACHE_DIR`, the pod-local cache; `None` with publications.
    pub store: Option<Arc<FileCache>>,
    /// `ASSET_BUNDLES_DIR`: the durable publications, the only disk tier
    /// when set; `None` = the local cache alone.
    pub published: Option<PublishedStore>,
    supply: Supply<String>,
    upstream_reads: tokio::sync::Semaphore,
    /// Manifests whose dependency completion runs in the background, each
    /// with the newest fetched body waiting for the run in flight to end.
    refreshing: Arc<parking_lot::Mutex<std::collections::HashMap<String, Option<bytes::Bytes>>>>,
}

impl Cache {
    pub fn new(
        dir: PathBuf,
        max_bytes: u64,
        published: Option<PathBuf>,
        ledger: Arc<dyn Ledger>,
    ) -> anyhow::Result<Self> {
        if let Some(root) = &published {
            anyhow::ensure!(
                !overlapping(root, &dir),
                "ASSET_BUNDLES_DIR ({}) and AB_CDN_CACHE_DIR ({}) must not contain each other: \
                 the cache's eviction must never reach a publication",
                root.display(),
                dir.display()
            );
        }
        let (supply, store, published) = match published {
            Some(root) => {
                crate::publication::warn_left_behind("AB_CDN_CACHE_DIR", &dir, "ASSET_BUNDLES_DIR");
                let published = PublishedStore::open(root.clone(), ASSET_BUNDLES, ledger.clone())
                    .with_context(|| {
                    format!(
                        "opening the asset-bundle publications at {}",
                        root.display()
                    )
                })?;
                (
                    Supply::shared(published.clone(), MEM_CACHE_BYTES),
                    None,
                    Some(published),
                )
            }
            None => {
                let store = Arc::new(FileCache::new(dir.clone(), max_bytes));
                store.init().with_context(|| {
                    format!("initializing the ab-cdn cache at {}", dir.display())
                })?;
                (
                    Supply::new(store.clone(), MEM_CACHE_BYTES),
                    Some(store),
                    None,
                )
            }
        };
        Ok(Self {
            supply,
            upstream_reads: tokio::sync::Semaphore::new(UPSTREAM_IN_FLIGHT),
            refreshing: Default::default(),
            published,
            store,
        })
    }

    /// Waits until no fetched body is still being published or landed.
    #[cfg(test)]
    pub(crate) async fn landed(&self) {
        self.supply.landed().await;
    }

    /// Memory, then the disk tier (the publications or the local cache),
    /// then `fetch`, published or landed (see the module docs).
    async fn serve<F, Fut>(&self, key: &str, fetch: F) -> anyhow::Result<Served>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = anyhow::Result<Option<Vec<u8>>>>,
    {
        let key_owned = key.to_string();
        let Some(published) = &self.published else {
            return self.supply.get(&key_owned, key, fetch, |_| Ok(())).await;
        };
        self.supply
            .get_into(&key_owned, key, fetch, |_| Ok(()), {
                let (published, key) = (published.clone(), key.to_string());
                move |bytes| async move { publish_bundle(&published, &key, bytes).await }
            })
            .await
    }

    /// A manifest (see the module docs): the upstream first; its fallback
    /// is the published manifest. `fetch` reads any key upstream; a
    /// successful manifest's completion runs on with it in the background.
    async fn serve_manifest<F, Fut>(&self, key: &str, fetch: F) -> anyhow::Result<Served>
    where
        F: Fn(String) -> Fut + Send + Sync + 'static,
        Fut: std::future::Future<Output = anyhow::Result<Option<Vec<u8>>>> + Send,
    {
        let Some(published) = &self.published else {
            return self
                .supply
                .get(&key.to_string(), key, || fetch(key.to_string()), |_| Ok(()))
                .await;
        };
        let failure = match fetch(key.to_string()).await {
            Ok(Some(bytes)) => {
                if manifest_success(key, &bytes).is_ok() {
                    self.spawn_refresh(
                        published.clone(),
                        key,
                        bytes::Bytes::from(bytes.clone()),
                        fetch,
                    );
                }
                return Ok(Served::Hit(bytes.into(), Source::Upstream));
            }
            Ok(None) => None,
            Err(e) => Some(e),
        };
        let check_key = key.to_string();
        let verified = published
            .read_verified(key, move |b| {
                manifest_success(&check_key, b)
                    .map(|_| ())
                    .map_err(|reason| anyhow::anyhow!(reason))
            })
            .await?;
        if let Some(bytes) = verified {
            return Ok(Served::Hit(bytes.into(), Source::Published));
        }
        match failure {
            Some(e) => Err(e),
            None => Ok(Served::Miss),
        }
    }

    /// Runs [`refresh_manifest`] for `key` unless one already runs.
    fn spawn_refresh<F, Fut>(
        &self,
        published: PublishedStore,
        key: &str,
        bytes: bytes::Bytes,
        fetch: F,
    ) where
        F: Fn(String) -> Fut + Send + Sync + 'static,
        Fut: std::future::Future<Output = anyhow::Result<Option<Vec<u8>>>> + Send,
    {
        {
            let mut refreshing = self.refreshing.lock();
            if let Some(waiting) = refreshing.get_mut(key) {
                // The run in flight takes the newest body when it ends.
                *waiting = Some(bytes);
                return;
            }
            refreshing.insert(key.to_string(), None);
        }
        let refreshing = self.refreshing.clone();
        let key = key.to_string();
        tokio::spawn(async move {
            let mut bytes = bytes;
            loop {
                match refresh_manifest(&published, &key, &bytes, &fetch).await {
                    Ok(Ok(())) => {}
                    Ok(Err(reason)) => {
                        tracing::debug!(key, reason, "manifest served, not published")
                    }
                    Err(e) => {
                        tracing::warn!(key, error = %format!("{e:#}"), "manifest completion failed")
                    }
                }
                let mut runs = refreshing.lock();
                match runs.get_mut(&key).and_then(Option::take) {
                    Some(newer) => bytes = newer,
                    None => {
                        runs.remove(&key);
                        break;
                    }
                }
            }
        });
    }
}

/// Publishes a fetched bundle immutably. A different body already
/// published under its name is kept and reported: content-addressed names
/// never change bytes, so it is a producer or storage fault, not a refresh.
async fn publish_bundle(
    published: &PublishedStore,
    key: &str,
    bytes: bytes::Bytes,
) -> anyhow::Result<Outcome> {
    let outcome = published.publish(key, bytes).await?;
    if let Outcome::Conflict(_) = outcome {
        tracing::error!(key, "asset bundle conflicts with its publication");
    }
    Ok(outcome)
}

/// What a successful manifest names.
#[derive(Debug, PartialEq, Eq)]
pub struct ManifestFiles {
    pub entity: String,
    pub version: String,
    pub files: Vec<String>,
}

/// The manifest at `key` (`manifest/<entityId>_<platform>.json`) when it
/// reports explicit success (an `exitCode` in [`SUCCESS_EXIT_CODES`]) and
/// names a version lane and a non-empty list of plain file names; the
/// reason when not.
pub fn manifest_success(key: &str, bytes: &[u8]) -> Result<ManifestFiles, &'static str> {
    let entity = key
        .strip_prefix("manifest/")
        .and_then(|name| name.strip_suffix(".json"))
        .and_then(|stem| stem.rsplit_once('_'))
        .map(|(entity, _platform)| entity)
        .filter(|entity| !entity.is_empty() && !entity.contains('/') && !entity.starts_with('.'))
        .ok_or("not a manifest key")?;
    let json: serde_json::Value =
        serde_json::from_slice(bytes).map_err(|_| "manifest is not JSON")?;
    let code = json
        .get("exitCode")
        .and_then(|code| code.as_i64())
        .ok_or("no exit code")?;
    if !SUCCESS_EXIT_CODES.contains(&code) {
        return Err("a failure manifest");
    }
    let version = json
        .get("version")
        .and_then(|v| v.as_str())
        .filter(|v| {
            v.strip_prefix('v')
                .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
        })
        .ok_or("no version lane")?;
    let files = json
        .get("files")
        .and_then(|f| f.as_array())
        .filter(|f| !f.is_empty())
        .ok_or("no file list")?
        .iter()
        .map(|file| {
            file.as_str()
                .filter(|f| !f.is_empty() && !f.contains(['/', '\\']) && !f.starts_with('.'))
                .map(String::from)
                .ok_or("a listed file is no plain name")
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(ManifestFiles {
        entity: entity.to_string(),
        version: version.to_string(),
        files,
    })
}

/// Completes a fetched manifest: every listed file not yet published is
/// fetched (its lane's `assets/` key, else the entity's) and published,
/// then the manifest replaces the published one. `Ok(Err(reason))` when
/// the manifest is no success or a file cannot be had, and nothing is
/// replaced.
pub async fn refresh_manifest<F, Fut>(
    published: &PublishedStore,
    key: &str,
    bytes: &[u8],
    fetch: F,
) -> anyhow::Result<Result<(), &'static str>>
where
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = anyhow::Result<Option<Vec<u8>>>>,
{
    let manifest = match manifest_success(key, bytes) {
        Ok(manifest) => manifest,
        Err(reason) => return Ok(Err(reason)),
    };
    for file in &manifest.files {
        let candidates = [
            format!("{}/assets/{file}", manifest.version),
            format!("{}/{}/{file}", manifest.version, manifest.entity),
        ];
        if candidates.iter().any(|rel| published.contains(rel)) {
            continue;
        }
        let mut found = false;
        for rel in &candidates {
            if let Some(body) = fetch(rel.clone()).await? {
                publish_bundle(published, rel, body.into()).await?;
                found = published.contains(rel);
                break;
            }
        }
        if !found {
            return Ok(Err("a listed file is not available"));
        }
    }
    if published.read(key).await?.as_deref() != Some(bytes) {
        published
            .replace_async(key, bytes::Bytes::copy_from_slice(bytes))
            .await?;
    }
    Ok(Ok(()))
}

pub fn routes() -> Router<Shared> {
    Router::new().route("/{*path}", get(object))
}

/// The cache key of a request path: the request path itself (the upstream
/// CDN's layout, `assets/` included), admitted only for the three families
/// the CDN serves, each a plain relative path with an object name after the
/// family segment.
pub fn object_key(path: &str) -> Option<String> {
    let path = path.trim_start_matches('/');
    let mut segments = path.split('/');
    let first = segments.next()?;
    let rest: Vec<&str> = segments.collect();
    let versioned = first
        .strip_prefix('v')
        .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()));
    if !(versioned || first == "LOD" || first == "manifest") {
        return None;
    }
    let object = match rest.split_first() {
        Some((&"assets", tail)) if versioned => tail,
        Some(_) => &rest[..],
        None => return None,
    };
    if object.is_empty() {
        return None;
    }
    // The key is appended to the upstream URL: no escapes, query, fragment or
    // control characters (a URL parser drops tabs and newlines).
    if path.contains(['%', '?', '#', '\\']) || path.chars().any(char::is_control) {
        return None;
    }
    valid_rel(path).then(|| path.to_string())
}

/// The type from the name; a bundle (`{cid}_{platform}`, no extension:
/// the LOD, versioned and `assets/` objects) is `application/wasm`, as the
/// upstream CDN answers for every platform suffix.
fn content_type_for(key: &str) -> &'static str {
    let name = key.rsplit('/').next().unwrap_or(key);
    if !name.contains('.')
        && ["_mac", "_windows", "_webgl", "_linux", "_android", "_ios"]
            .iter()
            .any(|p| name.ends_with(p))
    {
        return "application/wasm";
    }
    match name.rsplit('.').next() {
        Some("json") => "application/json",
        Some("js") => "application/javascript",
        Some("wasm") => "application/wasm",
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("txt") => "text/plain",
        _ => "application/octet-stream",
    }
}

/// The producer's cache policy of a key (see the module docs).
fn cache_control_for(key: &str) -> &'static str {
    if key.starts_with("manifest/") {
        MANIFEST_CACHE_CONTROL
    } else {
        IMMUTABLE
    }
}

async fn fetch_upstream(state: &Shared, key: &str) -> anyhow::Result<Option<Vec<u8>>> {
    // No upstream CDN: what this node and abgen hold is all there is.
    if state.settings.sources.ab_cdn.is_empty() {
        return Ok(None);
    }
    let url = format!("{}/{key}", state.settings.sources.ab_cdn);
    let target = state.settings.guarded_url(&url)?;
    let shown = super::mirror::shown(&url);
    let Ok(slot) =
        tokio::time::timeout(UPSTREAM_SLOT_WAIT, state.ab_cdn.upstream_reads.acquire()).await
    else {
        return Err(UpstreamBusy.into());
    };
    let _slot = slot.context("ab-cdn upstream limit closed")?;
    let resp = state
        .http
        .get(target)
        .timeout(UPSTREAM_TIMEOUT)
        .send()
        .await
        .with_context(|| format!("{shown}: request failed"))?;
    let status = resp.status();
    if status == reqwest::StatusCode::NOT_FOUND || status == reqwest::StatusCode::FORBIDDEN {
        return Ok(None);
    }
    if !status.is_success() {
        anyhow::bail!("{shown} answered {status}");
    }
    let body = crate::http::read_body_capped(resp, BODY_CAP)
        .await
        .with_context(|| format!("{shown}: reading the body"))?;
    Ok(Some(body))
}

async fn object(State(state): State<Shared>, Path(path): Path<String>) -> Response {
    let Some(key) = object_key(&path) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !state.settings.ab_cdn_enabled {
        return (
            StatusCode::NOT_FOUND,
            "asset-bundle CDN disabled on this node",
        )
            .into_response();
    }
    let manifest = key.starts_with("manifest/");
    let served = if manifest {
        let st = state.clone();
        state
            .ab_cdn
            .serve_manifest(&key, move |k| {
                let st = st.clone();
                async move { fetch_upstream(&st, &k).await }
            })
            .await
    } else {
        state
            .ab_cdn
            .serve(&key, || fetch_upstream(&state, &key))
            .await
    };
    let cache_control = cache_control_for(&key);
    match served {
        Ok(Served::Hit(bytes, source)) => {
            let mut resp = (
                [
                    (
                        header::CONTENT_TYPE,
                        HeaderValue::from_static(content_type_for(&key)),
                    ),
                    (
                        header::CACHE_CONTROL,
                        HeaderValue::from_static(cache_control),
                    ),
                ],
                bytes,
            )
                .into_response();
            let source = match source {
                Source::Store => "store",
                Source::Upstream => "upstream",
                Source::Published => "published",
            };
            resp.headers_mut()
                .insert("x-ab-cdn-source", HeaderValue::from_static(source));
            resp
        }
        Ok(Served::Miss) => StatusCode::NOT_FOUND.into_response(),
        Err(err) if err.is::<UpstreamBusy>() => super::map::busy("asset-bundle CDN busy"),
        Err(err) => {
            tracing::warn!(error = %format!("{err:#}"), key, "ab-cdn read-through failed");
            (StatusCode::BAD_GATEWAY, "asset-bundle CDN upstream failed").into_response()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn object_keys_are_the_upstream_paths_of_the_three_families_and_refuse_the_rest() {
        assert_eq!(
            object_key("LOD/0/bafkreib_0_mac").as_deref(),
            Some("LOD/0/bafkreib_0_mac")
        );
        assert_eq!(
            object_key("/manifest/bafk_mac.json").as_deref(),
            Some("manifest/bafk_mac.json")
        );
        assert_eq!(
            object_key("v16/bafybe_mac").as_deref(),
            Some("v16/bafybe_mac")
        );
        assert_eq!(
            object_key("v49/bafk/bin/index.js").as_deref(),
            Some("v49/bafk/bin/index.js")
        );
        assert_eq!(
            object_key("v49/assets/bafk_31d_mac").as_deref(),
            Some("v49/assets/bafk_31d_mac"),
            "the CDN keeps the assets/ segment"
        );
        assert_eq!(
            object_key("v49/assets/dir/x").as_deref(),
            Some("v49/assets/dir/x")
        );
        for bad in [
            "",
            "v49",
            "v/x",
            "vx/y",
            "assets/x",
            "content/x",
            "v49/../x",
            "LOD//x",
            "v49/assets",
            "v49/assets/",
            "LOD",
            "manifest",
            "v49/%2e%2e/x",
            "v49/bafk/%2e%2e/%2e%2e/secret",
            "v49/bafk/x?y=1",
            "v49/bafk/x#frag",
            "v49/bafk\\..\\x",
            "v49/bafk/.\t./.\t./x",
            "v49/bafk/.\n./x",
            "v49/bafk/x\r",
        ] {
            assert_eq!(object_key(bad), None, "{bad:?}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_miss_with_every_upstream_slot_taken_answers_503_without_a_request() {
        let state = crate::api::tests_support::state_without_db().await;
        let _taken = state
            .ab_cdn
            .upstream_reads
            .acquire_many(u32::try_from(UPSTREAM_IN_FLIGHT).unwrap())
            .await
            .unwrap();
        let started = tokio::time::Instant::now();
        let resp = object(
            State(state.clone()),
            Path("v1/a-bundle-this-node-does-not-hold_mac".to_string()),
        )
        .await;
        assert_eq!(started.elapsed(), UPSTREAM_SLOT_WAIT);
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(resp.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(resp.headers()[header::RETRY_AFTER], "5");
    }

    fn no_upstream() -> std::future::Ready<anyhow::Result<Option<Vec<u8>>>> {
        std::future::ready(Ok(None))
    }

    fn bytes_of(served: Served) -> (Vec<u8>, Source) {
        match served {
            Served::Hit(bytes, source) => (bytes.to_vec(), source),
            Served::Miss => panic!("a miss"),
        }
    }

    type Origin = Arc<parking_lot::Mutex<std::collections::HashMap<String, Vec<u8>>>>;

    /// An upstream CDN serving `origin`'s keys, a miss for the rest.
    fn origin_fetch(
        origin: &Origin,
    ) -> impl Fn(String) -> std::future::Ready<anyhow::Result<Option<Vec<u8>>>> + Send + Sync + 'static
    {
        let origin = origin.clone();
        move |key| std::future::ready(Ok(origin.lock().get(&key).cloned()))
    }

    fn disabled_origin(_key: String) -> std::future::Ready<anyhow::Result<Option<Vec<u8>>>> {
        std::future::ready(Err(anyhow::anyhow!("upstream disabled")))
    }

    fn manifest_json(files: &[&str], exit_code: Option<i64>) -> Vec<u8> {
        let mut json = serde_json::json!({
            "version": "v49",
            "files": files,
            "date": "2026-12-01T00:00:00Z"
        });
        if let Some(code) = exit_code {
            json["exitCode"] = code.into();
        }
        serde_json::to_vec(&json).unwrap()
    }

    async fn wait_published(published: &PublishedStore, key: &str, body: &[u8]) {
        for _ in 0..500 {
            if published.read(key).await.ok().flatten().as_deref() == Some(body) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("{key} never published with the expected body");
    }

    fn shared_dir(dir: &crate::filecache::tests::TempDir) -> PathBuf {
        let shared = dir.0.join("shared");
        std::fs::create_dir_all(&shared).unwrap();
        shared
    }

    /// Pod A fetches only a manifest: its files are fetched and published
    /// first, then the manifest, and nothing lands on its own disk. Pod B, a
    /// replacement with the upstream disabled, serves the manifest and every
    /// bundle from the publications.
    #[tokio::test]
    async fn a_manifest_completes_its_files_and_survives_an_origin_disabled_replacement() {
        let dir = crate::filecache::tests::tempdir("ab-cdn-publications");
        let ledger = crate::publication::MemoryLedger::shared();
        let shared = shared_dir(&dir);
        let manifest = "manifest/bafkentity_mac.json";
        let scene_bundle = "v49/assets/bafkscene_mac";
        let entity_bundle = "v49/bafkentity/bafkwear_mac";
        let manifest_body = manifest_json(&["bafkscene_mac", "bafkwear_mac"], Some(0));
        let origin: Origin = Default::default();
        origin.lock().extend([
            (manifest.to_string(), manifest_body.clone()),
            (scene_bundle.to_string(), b"scene".to_vec()),
            (entity_bundle.to_string(), b"wear".to_vec()),
        ]);

        let pod_a = Cache::new(dir.0.join("a"), 0, Some(shared.clone()), ledger.clone()).unwrap();
        let published = pod_a.published.clone().unwrap();
        let (body, source) = bytes_of(
            pod_a
                .serve_manifest(manifest, origin_fetch(&origin))
                .await
                .unwrap(),
        );
        assert_eq!((body, source), (manifest_body.clone(), Source::Upstream));
        wait_published(&published, manifest, &manifest_body).await;
        assert!(published.contains(scene_bundle));
        assert!(published.contains(entity_bundle));

        assert!(pod_a.store.is_none());
        assert!(!dir.0.join("a").exists(), "no local cache directory");
        drop(pod_a);

        let pod_b = Cache::new(dir.0.join("b"), 0, Some(shared), ledger.clone()).unwrap();
        let (got, source) = bytes_of(
            pod_b
                .serve_manifest(manifest, disabled_origin)
                .await
                .unwrap(),
        );
        assert_eq!((got, source), (manifest_body, Source::Published));
        for (key, body) in [(scene_bundle, &b"scene"[..]), (entity_bundle, b"wear")] {
            let failing = || std::future::ready(Err(anyhow::anyhow!("upstream disabled")));
            let (got, source) = bytes_of(pod_b.serve(key, failing).await.unwrap());
            assert_eq!((got.as_slice(), source), (body, Source::Published), "{key}");
        }
        assert!(matches!(
            pod_b
                .serve("v49/assets/never_mac", no_upstream)
                .await
                .unwrap(),
            Served::Miss
        ));
    }

    /// A bundle requested on its own is published to the shared tier, never
    /// written to the pod's disk, and a replacement serves it from there.
    #[tokio::test]
    async fn a_bundle_requested_alone_is_published_not_cached_locally() {
        let dir = crate::filecache::tests::tempdir("ab-cdn-direct-miss");
        let ledger = crate::publication::MemoryLedger::shared();
        let shared = shared_dir(&dir);
        let pod_a = Cache::new(dir.0.join("a"), 0, Some(shared.clone()), ledger.clone()).unwrap();
        let key = "LOD/1/bafkentity_1_mac";
        let (body, source) = bytes_of(
            pod_a
                .serve(key, || std::future::ready(Ok(Some(b"lod".to_vec()))))
                .await
                .unwrap(),
        );
        assert_eq!((body, source), (b"lod".to_vec(), Source::Upstream));
        pod_a.landed().await;
        assert_eq!(std::fs::read(shared.join(key)).unwrap(), b"lod");
        assert!(!dir.0.join("a").exists(), "no local cache directory");
        let pod_b = Cache::new(dir.0.join("b"), 0, Some(shared), ledger).unwrap();
        let (body, source) = bytes_of(pod_b.serve(key, no_upstream).await.unwrap());
        assert_eq!((body, source), (b"lod".to_vec(), Source::Published));
    }

    /// A fetched bundle that cannot be published is still served, and not
    /// remembered: the next request fetches and tries to publish it again.
    #[tokio::test]
    async fn a_bundle_that_cannot_be_published_is_served_and_retried() {
        let dir = crate::filecache::tests::tempdir("ab-cdn-publish-fails");
        let ledger = crate::publication::MemoryLedger::shared();
        let shared = shared_dir(&dir);
        // A file where the key's directory belongs refuses the publication.
        std::fs::write(shared.join("v49"), b"not a directory").unwrap();
        let cache = Cache::new(dir.0.join("a"), 0, Some(shared), ledger).unwrap();
        let key = "v49/assets/bafkscene_mac";
        let fetches = std::sync::atomic::AtomicUsize::new(0);
        for _ in 0..2 {
            let (body, source) = bytes_of(
                cache
                    .serve(key, || {
                        fetches.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        std::future::ready(Ok(Some(b"scene".to_vec())))
                    })
                    .await
                    .unwrap(),
            );
            assert_eq!((body, source), (b"scene".to_vec(), Source::Upstream));
            cache.landed().await;
        }
        assert_eq!(fetches.load(std::sync::atomic::Ordering::SeqCst), 2);
    }

    /// A published manifest is no frozen answer: the upstream's newer
    /// successful manifest replaces it once its files are published, a
    /// failure tombstone or a manifest without an exit code is served but
    /// never published, and one whose file cannot be had replaces nothing.
    #[tokio::test]
    async fn a_published_manifest_is_refreshed_only_by_a_verified_successor() {
        let dir = crate::filecache::tests::tempdir("ab-cdn-refresh");
        let ledger = crate::publication::MemoryLedger::shared();
        let shared = shared_dir(&dir);
        let cache = Cache::new(dir.0.join("a"), 0, Some(shared), ledger.clone()).unwrap();
        let published = cache.published.clone().unwrap();
        let key = "manifest/bafkentity_windows.json";
        let origin: Origin = Default::default();
        let first = manifest_json(&["a_windows"], Some(0));
        origin.lock().extend([
            (key.to_string(), first.clone()),
            ("v49/assets/a_windows".to_string(), b"a".to_vec()),
        ]);
        cache
            .serve_manifest(key, origin_fetch(&origin))
            .await
            .unwrap();
        wait_published(&published, key, &first).await;

        let second = manifest_json(&["a_windows", "b_windows"], Some(12));
        origin.lock().extend([
            (key.to_string(), second.clone()),
            ("v49/bafkentity/b_windows".to_string(), b"b".to_vec()),
        ]);
        let (got, _) = bytes_of(
            cache
                .serve_manifest(key, origin_fetch(&origin))
                .await
                .unwrap(),
        );
        assert_eq!(got, second);
        wait_published(&published, key, &second).await;
        assert!(published.contains("v49/bafkentity/b_windows"));

        for (downgrade, reason) in [
            (manifest_json(&["a_windows"], Some(5)), "a failure manifest"),
            (manifest_json(&["a_windows"], None), "no exit code"),
        ] {
            origin.lock().insert(key.to_string(), downgrade.clone());
            let (got, source) = bytes_of(
                cache
                    .serve_manifest(key, origin_fetch(&origin))
                    .await
                    .unwrap(),
            );
            assert_eq!((got, source), (downgrade.clone(), Source::Upstream));
            assert_eq!(
                refresh_manifest(&published, key, &downgrade, origin_fetch(&origin))
                    .await
                    .unwrap(),
                Err(reason)
            );
            assert_eq!(published.read(key).await.unwrap().unwrap(), second);
        }

        let missing_file = manifest_json(&["a_windows", "gone_windows"], Some(0));
        assert_eq!(
            refresh_manifest(&published, key, &missing_file, origin_fetch(&origin))
                .await
                .unwrap(),
            Err("a listed file is not available")
        );
        assert_eq!(published.read(key).await.unwrap().unwrap(), second);

        // The upstream disabled: the published successor answers.
        let (got, source) = bytes_of(cache.serve_manifest(key, disabled_origin).await.unwrap());
        assert_eq!((got, source), (second, Source::Published));
    }

    /// A published manifest that no longer verifies is never served, and
    /// the read leaves it in place for the next refresh to replace.
    #[tokio::test]
    async fn a_corrupt_published_manifest_is_never_served() {
        let dir = crate::filecache::tests::tempdir("ab-cdn-corrupt");
        let ledger = crate::publication::MemoryLedger::shared();
        let shared = shared_dir(&dir);
        let cache = Cache::new(dir.0.join("a"), 0, Some(shared), ledger.clone()).unwrap();
        let published = cache.published.clone().unwrap();
        let key = "manifest/bafkentity_mac.json";
        published.replace(key, b"{truncated").unwrap();
        assert!(cache.serve_manifest(key, disabled_origin).await.is_err());
        assert_eq!(published.read(key).await.unwrap().unwrap(), b"{truncated");
    }

    #[test]
    fn only_an_explicitly_successful_manifest_counts() {
        let key = "manifest/bafkentity_windows.json";
        assert_eq!(
            manifest_success(
                key,
                br#"{"version":"v49","files":["a_windows"],"exitCode":12}"#
            ),
            Ok(ManifestFiles {
                entity: "bafkentity".into(),
                version: "v49".into(),
                files: vec!["a_windows".into()],
            })
        );
        for bad in [
            &br#"{"version":"v49","files":["a_windows"],"exitCode":1}"#[..],
            br#"{"version":"v49","files":["a_windows"],"exitCode":5}"#,
            br#"{"version":"v49","files":["a_windows"]}"#,
            br#"{"version":"v49","files":["a_windows"],"exitCode":"0"}"#,
            br#"{"files":["a_windows"],"exitCode":0}"#,
            br#"{"version":"49","files":["a_windows"],"exitCode":0}"#,
            br#"{"version":"v49","files":[],"exitCode":0}"#,
            br#"{"version":"v49","files":["../a_windows"],"exitCode":0}"#,
            br#"{"version":"v49","files":[".hidden"],"exitCode":0}"#,
            br#"{"version":"v49","files":{"bafk":["bevy/t2/x"]},"exitCode":0}"#,
            b"not json",
        ] {
            assert!(
                manifest_success(key, bad).is_err(),
                "{}",
                String::from_utf8_lossy(bad)
            );
        }
        let ok = br#"{"version":"v49","files":["a_windows"],"exitCode":0}"#;
        assert!(manifest_success("v49/assets/a_windows", ok).is_err());
    }

    #[test]
    fn manifests_revalidate_and_bundles_are_immutable() {
        assert_eq!(
            cache_control_for("manifest/bafk_mac.json"),
            "private, max-age=0, no-cache"
        );
        for key in [
            "v49/assets/bafk_mac",
            "v49/bafk/scene.json",
            "LOD/0/bafk_0_mac",
        ] {
            assert_eq!(
                cache_control_for(key),
                "public, max-age=31536000, immutable"
            );
        }
    }

    #[test]
    fn a_publication_directory_inside_the_cache_is_refused() {
        let dir = crate::filecache::tests::tempdir("ab-cdn-nested");
        let ledger = crate::publication::MemoryLedger::shared();
        std::fs::create_dir_all(dir.0.join("cache/store/pub")).unwrap();
        std::fs::create_dir_all(dir.0.join("pub")).unwrap();
        std::fs::create_dir_all(dir.0.join("elsewhere")).unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(dir.0.join("cache/store"), dir.0.join("alias")).unwrap();
            assert!(
                Cache::new(
                    dir.0.join("cache"),
                    0,
                    Some(dir.0.join("alias/pub")),
                    ledger.clone()
                )
                .is_err()
            );
        }
        assert!(
            Cache::new(
                dir.0.join("cache"),
                0,
                Some(dir.0.join("elsewhere/../cache/store/pub")),
                ledger.clone(),
            )
            .is_err()
        );
        assert!(
            Cache::new(
                dir.0.join("cache"),
                0,
                Some(dir.0.join("missing")),
                ledger.clone()
            )
            .is_err()
        );
        assert!(
            Cache::new(
                dir.0.join("cache"),
                0,
                Some(dir.0.join("cache/store/pub")),
                ledger.clone()
            )
            .is_err()
        );
        assert!(
            Cache::new(
                dir.0.join("pub/cache"),
                0,
                Some(dir.0.join("pub")),
                ledger.clone()
            )
            .is_err()
        );
        assert!(
            Cache::new(
                dir.0.join("cache"),
                0,
                Some(PathBuf::from("relative")),
                ledger.clone()
            )
            .is_err()
        );
    }

    #[test]
    fn content_types_come_from_the_name() {
        assert_eq!(content_type_for("v49/bafk/scene.json"), "application/json");
        assert_eq!(
            content_type_for("v49/bafk/bin/index.js"),
            "application/javascript"
        );
        assert_eq!(
            content_type_for("v49/bafk/main.crdt"),
            "application/octet-stream"
        );
        assert_eq!(
            content_type_for("LOD/0/bafk_0_mac"),
            "application/wasm",
            "a bundle, as the CDN answers"
        );
        assert_eq!(
            content_type_for("v49/assets/bafk_31d_mac"),
            "application/wasm"
        );
        assert_eq!(content_type_for("v16/bafybe_windows"), "application/wasm");
        assert_eq!(
            content_type_for("manifest/bafk_mac.json"),
            "application/json"
        );
    }
}
