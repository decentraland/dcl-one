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
//! key, no rewrite. Every object is content-addressed by its
//! name, so a fetched body is kept immutable under
//! [`crate::filecache`] (its own directory beside the ONE blob
//! store: the key is upstream's path, not a hash of the bytes) and served
//! with a year-long immutable cache policy; an upstream 404 is remembered
//! for a minute; an upstream failure answers 502 without caching.
//!
//! With `ASSET_BUNDLES_DIR` set, the node also keeps durable publications
//! there under the same producer keys ([`crate::publication`]), shared by
//! every replica and never evicted: a request is answered from them first,
//! then from the cache, then upstream. A fetched bundle is published as it
//! lands; a successful manifest only once every file it lists is published
//! under its version lane (`<version>/<entityId>/<file>` or
//! `<version>/assets/<file>`), and a failure manifest or one in another
//! shape is served without being published. An existing publication is
//! kept: replacing or retiring one is its publisher's explicit act. Objects
//! the cache held before the setting are served from it, not copied.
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
use crate::publication::{PublishedStore, nested};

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

pub struct Cache {
    pub store: Arc<FileCache>,
    /// `ASSET_BUNDLES_DIR`: the durable publications; `None` = cache alone.
    pub published: Option<PublishedStore>,
    supply: Supply<String>,
    upstream_reads: tokio::sync::Semaphore,
}

impl Cache {
    pub fn new(dir: PathBuf, max_bytes: u64, published: Option<PathBuf>) -> anyhow::Result<Self> {
        if let Some(root) = &published {
            anyhow::ensure!(
                !nested(root, &dir) && !nested(&dir, root),
                "ASSET_BUNDLES_DIR ({}) and AB_CDN_CACHE_DIR ({}) must not contain each other: \
                 the cache's eviction must never reach a publication",
                root.display(),
                dir.display()
            );
        }
        let store = Arc::new(FileCache::new(dir.clone(), max_bytes));
        store
            .init()
            .with_context(|| format!("initializing the ab-cdn cache at {}", dir.display()))?;
        let published = published
            .map(|root| {
                PublishedStore::open(root.clone()).with_context(|| {
                    format!(
                        "opening the asset-bundle publications at {}",
                        root.display()
                    )
                })
            })
            .transpose()?;
        Ok(Self {
            supply: Supply::new(store.clone(), MEM_CACHE_BYTES),
            upstream_reads: tokio::sync::Semaphore::new(UPSTREAM_IN_FLIGHT),
            published,
            store,
        })
    }

    /// A publication, then the cache, then `fetch` (see the module docs).
    async fn serve<F, Fut>(&self, key: &str, fetch: F) -> anyhow::Result<Served>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = anyhow::Result<Option<Vec<u8>>>>,
    {
        let key_owned = key.to_string();
        let Some(published) = &self.published else {
            return self.supply.get(&key_owned, key, fetch, |_| Ok(())).await;
        };
        if let Some(bytes) = published.read(key).await {
            return Ok(Served::Hit(bytes.into(), Source::Published));
        }
        if key.starts_with("manifest/") {
            // Outside the memory cache: until its files are published, every
            // miss asks upstream again and checks them anew.
            if let hit @ Served::Hit(..) = self.supply.get_stored(key).await {
                return Ok(hit);
            }
            return match fetch().await? {
                Some(bytes) => {
                    let bytes = bytes::Bytes::from(bytes);
                    publish_fetched(published, key, bytes.clone()).await?;
                    Ok(Served::Hit(bytes, Source::Upstream))
                }
                None => Ok(Served::Miss),
            };
        }
        self.supply
            .get_into(
                &key_owned,
                key,
                fetch,
                |_| Ok(()),
                |bytes| async move { publish_fetched(published, key, bytes).await },
            )
            .await
    }
}

/// Publishes a fetched object under its key: a bundle at once, a manifest
/// only when [`manifest_complete`]. A manifest left unpublished is served
/// and kept nowhere, so the next request asks again.
async fn publish_fetched(
    published: &PublishedStore,
    key: &str,
    bytes: bytes::Bytes,
) -> anyhow::Result<()> {
    if key.starts_with("manifest/") {
        let check = published.clone();
        let (k, b) = (key.to_string(), bytes.clone());
        let complete = tokio::task::spawn_blocking(move || manifest_complete(&check, &k, &b))
            .await
            .context("manifest check task")?;
        if let Err(reason) = complete {
            tracing::debug!(key, reason, "manifest served, not published");
            return Ok(());
        }
    }
    published.publish_async(key, bytes).await?;
    Ok(())
}

/// Whether the manifest at `key` (`manifest/<entityId>_<platform>.json`)
/// is a successful one whose every listed file is already published under
/// its version lane; the reason when not.
pub fn manifest_complete(
    published: &PublishedStore,
    key: &str,
    bytes: &[u8],
) -> Result<(), &'static str> {
    let entity = key
        .strip_prefix("manifest/")
        .and_then(|name| name.strip_suffix(".json"))
        .and_then(|stem| stem.rsplit_once('_'))
        .map(|(entity, _platform)| entity)
        .filter(|entity| !entity.is_empty() && !entity.contains('/'))
        .ok_or("not a manifest key")?;
    let json: serde_json::Value =
        serde_json::from_slice(bytes).map_err(|_| "manifest is not JSON")?;
    if json
        .get("exitCode")
        .is_some_and(|code| code.as_i64() != Some(0))
    {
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
        .ok_or("no file list")?;
    for file in files {
        let file = file
            .as_str()
            .filter(|f| !f.contains('/'))
            .ok_or("a listed file is no plain name")?;
        let present = [
            format!("{version}/{entity}/{file}"),
            format!("{version}/assets/{file}"),
        ]
        .iter()
        .any(|rel| published.contains(rel));
        if !present {
            return Err("a listed file is not published yet");
        }
    }
    Ok(())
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
    let served = state
        .ab_cdn
        .serve(&key, || fetch_upstream(&state, &key))
        .await;
    match served {
        Ok(Served::Hit(bytes, source)) => {
            let mut resp = (
                [
                    (
                        header::CONTENT_TYPE,
                        HeaderValue::from_static(content_type_for(&key)),
                    ),
                    (header::CACHE_CONTROL, HeaderValue::from_static(IMMUTABLE)),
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

    fn upstream(
        body: &[u8],
    ) -> impl FnOnce() -> std::future::Ready<anyhow::Result<Option<Vec<u8>>>> {
        let body = body.to_vec();
        move || std::future::ready(Ok(Some(body)))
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

    /// A bundle and its manifest published on pod A are served on pod B, a
    /// replacement with its own empty cache and no upstream, after both
    /// caches evict everything; the manifest was published only once the
    /// files it lists were.
    #[tokio::test]
    async fn publications_survive_replacement_and_eviction_without_an_upstream() {
        let dir = crate::filecache::tests::tempdir("ab-cdn-publications");
        let shared = dir.0.join("shared");
        let manifest = "manifest/bafkentity_mac.json";
        let scene_bundle = "v49/assets/bafkscene_mac";
        let entity_bundle = "v49/bafkentity/bafkwear_mac";
        let manifest_body = serde_json::to_vec(&serde_json::json!({
            "version": "v49",
            "files": ["bafkscene_mac", "bafkwear_mac"],
            "exitCode": 0,
            "date": "2026-12-01T00:00:00Z"
        }))
        .unwrap();

        let pod_a = Cache::new(dir.0.join("a"), 0, Some(shared.clone())).unwrap();
        let published = pod_a.published.clone().unwrap();
        let (body, source) = bytes_of(
            pod_a
                .serve(manifest, upstream(&manifest_body))
                .await
                .unwrap(),
        );
        assert_eq!((body, source), (manifest_body.clone(), Source::Upstream));
        assert!(
            !published.contains(manifest),
            "its files are not published yet"
        );
        for (key, body) in [(scene_bundle, &b"scene"[..]), (entity_bundle, b"wear")] {
            let (got, source) = bytes_of(pod_a.serve(key, upstream(body)).await.unwrap());
            assert_eq!((got.as_slice(), source), (body, Source::Upstream));
            assert!(published.contains(key));
        }
        bytes_of(
            pod_a
                .serve(manifest, upstream(&manifest_body))
                .await
                .unwrap(),
        );
        assert!(published.contains(manifest), "published once its files are");

        // The local cache keeps a zero budget; an eviction pass of entries
        // past the protection age empties it and leaves the publications.
        for (path, _, _) in pod_a.store.scan() {
            touch_old(&path);
        }
        pod_a.store.evict_pass().unwrap();
        assert_eq!(pod_a.store.usage().entries, 0);
        drop(pod_a);

        let pod_b = Cache::new(dir.0.join("b"), 0, Some(shared)).unwrap();
        for (key, body) in [
            (manifest, manifest_body.as_slice()),
            (scene_bundle, b"scene"),
            (entity_bundle, b"wear"),
        ] {
            let failing = || std::future::ready(Err(anyhow::anyhow!("upstream disabled")));
            let (got, source) = bytes_of(pod_b.serve(key, failing).await.unwrap());
            assert_eq!((got.as_slice(), source), (body, Source::Published), "{key}");
        }
        pod_b.store.evict_pass().unwrap();
        assert!(matches!(
            pod_b
                .serve("v49/assets/never_mac", no_upstream)
                .await
                .unwrap(),
            Served::Miss
        ));
    }

    fn touch_old(path: &std::path::Path) {
        let old = std::time::SystemTime::now() - Duration::from_secs(7200);
        let f = std::fs::File::options().write(true).open(path).unwrap();
        f.set_times(std::fs::FileTimes::new().set_modified(old))
            .unwrap();
    }

    #[test]
    fn a_manifest_is_complete_only_when_successful_and_every_file_is_published() {
        let dir = crate::filecache::tests::tempdir("ab-cdn-manifest");
        let published = PublishedStore::open(dir.0.join("shared")).unwrap();
        let key = "manifest/bafkentity_windows.json";
        let ok = br#"{"version":"v49","files":["a_windows","b_windows"],"exitCode":0}"#;
        assert!(manifest_complete(&published, key, ok).is_err());
        published.publish("v49/assets/a_windows", b"a").unwrap();
        assert!(manifest_complete(&published, key, ok).is_err());
        published.publish("v49/bafkentity/b_windows", b"b").unwrap();
        assert_eq!(manifest_complete(&published, key, ok), Ok(()));
        for bad in [
            &br#"{"version":"v49","files":["a_windows"],"exitCode":1}"#[..],
            br#"{"files":["a_windows"]}"#,
            br#"{"version":"49","files":["a_windows"]}"#,
            br#"{"version":"v49","files":[]}"#,
            br#"{"version":"v49","files":["../a_windows"]}"#,
            br#"{"version":"v49","files":{"bafk":["bevy/t2/x"]}}"#,
            b"not json",
        ] {
            assert!(
                manifest_complete(&published, key, bad).is_err(),
                "{}",
                String::from_utf8_lossy(bad)
            );
        }
        assert!(manifest_complete(&published, "v49/assets/a_windows", ok).is_err());
    }

    #[test]
    fn a_publication_directory_inside_the_cache_is_refused() {
        let dir = crate::filecache::tests::tempdir("ab-cdn-nested");
        assert!(Cache::new(dir.0.join("cache"), 0, Some(dir.0.join("cache/store/pub"))).is_err());
        assert!(Cache::new(dir.0.join("pub/cache"), 0, Some(dir.0.join("pub"))).is_err());
        assert!(Cache::new(dir.0.join("cache"), 0, Some(PathBuf::from("relative"))).is_err());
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
