//! The imposter supply for the bevy-explorer web client's distant LOD
//! (the old `catalyrst-bvimposters` single, port 5165, which the explorer
//! reaches at the `/bvimposters` prefix baked into its wasm):
//! `GET /imposters/realms/{realm}/{level}/{x},{y}.{crc}.zip` and the
//! `-spec.json` member of the same zip, served from a crc-keyed,
//! realm-independent zip store ([`crate::filecache`], its own
//! bounded directory beside the ONE hash-addressed store because the key is
//! tile + crc, not a content hash); the crc is the ETag, so a matching
//! `If-None-Match` costs no store work; `GET /status` reports the store.
//! A miss in the store is read through to the upstream imposter CDN
//! (`BVIMPOSTERS_UPSTREAM_URL`: the community CDN under `NODE_POSTURE=mirror`,
//! none on an island; temporary, until this node bakes its own tiles,
//! decentraland/dcl-one#1711), under the realm key its tiles are stored
//! under (`BVIMPOSTERS_UPSTREAM_REALM`; the crc derives only from scene entity
//! ids, so it is realm-independent and the realm of the request is ignored):
//! a fetched zip is checked against the requested key (its own spec must name
//! the requested crc; that is a consistency check, not authentication of the
//! content) before it lands in the store, a tile outside the bake bounds is
//! never fetched, at most [`UPSTREAM_CONCURRENCY`] fetches run at once, an
//! upstream miss or a zip that fails the check is remembered for a minute and
//! an upstream failure answers 502 without being cached. Past that, with `BVIMPOSTERS_BAKE_ENABLED` a miss
//! queues the tile for the engine's `impost` renderer ([`bake`]), unless its
//! bakes keep failing ([`quarantine`]), and the zips it writes land in the
//! store; off, the store holds what the upstream and an operator's seed
//! provide. Every other miss is a plain 404 (the explorer treats an absent
//! imposter as "none yet"). One periodic job sweeps interrupted landings and
//! evicts down to the byte budget.
//!
//! `IMPOSTERS_DIR` replaces that local store with durable, realm-specific
//! publications ([`crate::publication`],
//! `realms/<encoded-realm>/<level>/<x>,<y>.<crc>.zip`), shared by every
//! replica and never evicted; the local store is then never created, and
//! the pod keeps archives only in its memory cache. A request is answered
//! first from the archive of its own realm (no other realm's archive stands
//! in for it), verified against its key on every read (a corrupt one is
//! never served, and a verified archive for its key replaces it through the
//! store's repair, decided under the key's ledger hold; a read changes
//! nothing). The memory cache and the upstream are keyed without a realm,
//! so with publications on they answer only requests of the upstream's
//! configured realm (none without an upstream); every other realm is
//! answered from its publications alone and is baked only when it is the
//! realm the renderer loads. A tile read from the upstream is published
//! under the upstream's realm key, and one that cannot be published is
//! served without being kept; a baked one is published under the realm
//! directory the renderer wrote, and a seed only under a realm its operator
//! names. Bakes then work in `IMPOSTER_BAKES_DIR`,
//! which holds the queue, staging and quarantine ([`bake`]). Without
//! `IMPOSTERS_DIR` all of this is as before, and `IMPOSTER_BAKES_DIR` only
//! moves the bake queue and staging out of the store root.
//!
//! The bake queue sits under the store root (or `IMPOSTER_BAKES_DIR`) and
//! one leased process bakes it: with a root local to each process, the lease holder bakes its own
//! misses, and a store root shared between processes lets every replica's
//! misses reach it ([`bake`]). A local store refills from the upstream when
//! one is configured. The operator subcommands
//! `catalyst bvimposters seed <dir>` ([`seed`]) and `catalyst bvimposters
//! quarantine [list]` ([`quarantine_list::apply`]) work on the local store.

pub mod bake;
pub mod key;
pub mod quarantine;
pub mod quarantine_list;
pub mod seed;
pub mod zips;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use crate::shared::routing::get;
use anyhow::Context as _;
use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, State as AxState};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde_json::json;

use crate::filecache::{FileCache, Served, Source, Supply};
use crate::jobs::{Jobs, PeriodicCfg};
use crate::publication::{IMPOSTERS, Ledger, Outcome, PublishedStore, overlapping};
use key::{ImposterKey, parse_spec_request, parse_zip_request};

pub const DEFAULT_STORE_ROOT: &str = "/var/lib/catalyst/bvimposters";
pub const DEFAULT_STORE_MAX_BYTES: u64 = 21_474_836_480;
pub const DEFAULT_MEM_CACHE_BYTES: u64 = 268_435_456;
const MAINTENANCE_INTERVAL: Duration = Duration::from_secs(600);
pub const DEFAULT_UPSTREAM_REALM: &str = "https://realm-provider-ea.decentraland.org/main/about";
const UPSTREAM_TIMEOUT: Duration = Duration::from_secs(30);
/// A tile zip is a few MiB at most; anything past this is not one.
const UPSTREAM_BODY_CAP: usize = 64 << 20;
/// Upstream fetches in flight at once, across every tile.
const UPSTREAM_CONCURRENCY: usize = 8;

/// The old `BVIMPOSTERS_*` variables as `Config` carries them.
#[derive(Clone, Debug, Default)]
pub struct RawSettings {
    pub store_root: Option<String>,
    pub store_max_bytes: Option<u64>,
    pub mem_cache_bytes: Option<u64>,
    /// The imposter CDN a missed tile is read through from; unset or empty, none.
    pub upstream_url: Option<String>,
    /// The realm key the upstream's tiles are stored under; unset, the default.
    pub upstream_realm: Option<String>,
    /// `IMPOSTERS_DIR`: the durable publications; unset, none.
    pub publication_dir: Option<PathBuf>,
    /// `IMPOSTER_BAKES_DIR`: the bake workspace; unset, under the store root.
    pub bake_dir: Option<PathBuf>,
    pub bake: RawBakeSettings,
}

/// The old `BVIMPOSTERS_BAKE_*` / `BVIMPOSTERS_IMPOST_*` variables.
#[derive(Clone, Debug, Default)]
pub struct RawBakeSettings {
    pub enabled: bool,
    /// Strict generator confinement: protected storage roots; None leaves it off.
    pub confine: Option<Vec<PathBuf>>,
    pub wrapper: Option<String>,
    pub impost_bin: Option<String>,
    pub impost_server: Option<String>,
    pub impost_content_server: Option<String>,
    pub impost_sdk6_adaption_layer: Option<String>,
    pub queue_depth: Option<u64>,
    pub timeout_secs: Option<u64>,
    pub max_failures: Option<u64>,
    pub quarantine_secs: Option<u64>,
}

/// The upstream imposter CDN and the realm key its tiles live under.
/// Temporary: the read-through goes once this node bakes its own tiles
/// (decentraland/dcl-one#1711).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Upstream {
    /// No trailing slash.
    pub base: String,
    pub realm: String,
}

#[derive(Clone, Debug)]
pub struct Settings {
    pub store_root: PathBuf,
    pub store_max_bytes: u64,
    pub mem_cache_bytes: usize,
    /// Read-through for a missed tile; `None` = no upstream.
    pub upstream: Option<Upstream>,
    /// `IMPOSTERS_DIR`; `None` = the local store alone.
    pub publication_dir: Option<PathBuf>,
    /// `IMPOSTER_BAKES_DIR`; `None` = `bake/` and `tmp/` under the store root.
    pub bake_dir: Option<PathBuf>,
    /// Bake-on-miss; `None` = off.
    pub bake: Option<bake::BakeConfig>,
    pub bake_max_failures: u32,
    pub bake_quarantine_secs: u64,
}

impl Settings {
    pub fn resolve(raw: RawSettings) -> anyhow::Result<Self> {
        let non_empty = |v: &Option<String>| {
            v.as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        };
        let store_root = PathBuf::from(
            non_empty(&raw.store_root).unwrap_or_else(|| DEFAULT_STORE_ROOT.to_string()),
        );
        let upstream = match non_empty(&raw.upstream_url) {
            Some(url) => {
                let base = url.trim_end_matches('/').to_string();
                anyhow::ensure!(
                    base.starts_with("http://") || base.starts_with("https://"),
                    "BVIMPOSTERS_UPSTREAM_URL must be an http(s) URL"
                );
                Some(Upstream {
                    base,
                    realm: non_empty(&raw.upstream_realm)
                        .unwrap_or_else(|| DEFAULT_UPSTREAM_REALM.to_string()),
                })
            }
            None => None,
        };
        for (name, dir) in [
            ("IMPOSTERS_DIR", &raw.publication_dir),
            ("IMPOSTER_BAKES_DIR", &raw.bake_dir),
        ] {
            if let Some(dir) = dir {
                anyhow::ensure!(dir.is_absolute(), "{name} must be absolute");
            }
        }
        if let Some(published) = &raw.publication_dir {
            anyhow::ensure!(
                !raw.bake.enabled || raw.bake_dir.is_some(),
                "BVIMPOSTERS_BAKE_ENABLED with IMPOSTERS_DIR requires IMPOSTER_BAKES_DIR"
            );
            if let Some(bakes) = &raw.bake_dir {
                anyhow::ensure!(
                    !overlapping(bakes, published),
                    "IMPOSTER_BAKES_DIR must lie outside IMPOSTERS_DIR: bake work stays local"
                );
            }
        }
        // Strict confinement's jobs must be canonical children of the root it verified.
        let mut bake_dir = raw.bake_dir.clone();
        let bake = if raw.bake.enabled {
            let server = non_empty(&raw.bake.impost_server)
                .context("BVIMPOSTERS_IMPOST_SERVER (the realm the renderer loads) is required with BVIMPOSTERS_BAKE_ENABLED")?;
            let confined = if let Some(protected) = &raw.bake.confine {
                anyhow::ensure!(
                    non_empty(&raw.bake.wrapper).is_none(),
                    "GENERATOR_CONFINEMENT=strict requires the imposter baker without a display wrapper"
                );
                let root = raw
                    .bake_dir
                    .as_ref()
                    .context("GENERATOR_CONFINEMENT=strict requires IMPOSTER_BAKES_DIR")?;
                let root = std::fs::canonicalize(root)
                    .with_context(|| format!("resolving IMPOSTER_BAKES_DIR {}", root.display()))?;
                bake_dir = Some(root.clone());
                let mut protected = protected.clone();
                match &raw.publication_dir {
                    Some(published) => protected.push(published.clone()),
                    None => protected.push(store_root.clone()),
                }
                Some(Arc::new(
                    crate::shared::generator_work::open_confined(
                        &root,
                        &protected,
                        crate::shared::generator_work::GpuAccess::CharDevices,
                    )
                    .context("IMPOSTER_BAKES_DIR confinement")?,
                ))
            } else {
                None
            };
            Some(bake::BakeConfig {
                confined,
                wrapper: non_empty(&raw.bake.wrapper).unwrap_or_default(),
                bin: non_empty(&raw.bake.impost_bin).unwrap_or_else(|| "impost".to_string()),
                server,
                content_server: non_empty(&raw.bake.impost_content_server).unwrap_or_default(),
                sdk6_adaption_layer: non_empty(&raw.bake.impost_sdk6_adaption_layer)
                    .unwrap_or_default(),
                timeout: Duration::from_secs(
                    raw.bake.timeout_secs.filter(|s| *s > 0).unwrap_or(1800),
                ),
                queue_depth: raw.bake.queue_depth.unwrap_or(1).clamp(1, 2) as usize,
                poll: bake::POLL,
            })
        } else {
            None
        };
        Ok(Self {
            store_root,
            store_max_bytes: raw
                .store_max_bytes
                .filter(|b| *b > 0)
                .unwrap_or(DEFAULT_STORE_MAX_BYTES),
            mem_cache_bytes: crate::casts::to_usize(
                raw.mem_cache_bytes
                    .filter(|b| *b > 0)
                    .unwrap_or(DEFAULT_MEM_CACHE_BYTES),
            ),
            upstream,
            publication_dir: raw.publication_dir,
            bake_dir,
            bake,
            bake_max_failures: raw
                .bake
                .max_failures
                .filter(|n| *n > 0)
                .map_or(3, |n| u32::try_from(n).unwrap_or(u32::MAX)),
            bake_quarantine_secs: raw.bake.quarantine_secs.unwrap_or(86_400),
        })
    }

    pub fn for_tests(store_root: PathBuf) -> Self {
        Self {
            store_root,
            store_max_bytes: u64::MAX,
            mem_cache_bytes: 64 << 20,
            upstream: None,
            publication_dir: None,
            bake_dir: None,
            bake: None,
            bake_max_failures: 3,
            bake_quarantine_secs: 86_400,
        }
    }
}

pub struct State {
    pub settings: Settings,
    /// The pod-local store, only without publications: with them every
    /// archive lives in `published` alone.
    pub store: Option<Arc<FileCache>>,
    pub supply: Supply<ImposterKey>,
    /// `IMPOSTERS_DIR`: the realm-specific durable publications.
    pub published: Option<PublishedStore>,
    /// With publications on, the one realm directory the memory cache and
    /// upstream answer for: the upstream's realm.
    store_realm: Option<String>,
    /// The bake failure quarantine (`quarantine.json` in `IMPOSTER_BAKES_DIR`
    /// with publications, else in the store root).
    pub quarantine: Arc<quarantine::Quarantine>,
    pub bake: Option<Arc<bake::BakeQueue>>,
    /// Asks the upstream imposter CDN: the node's shared guarded client.
    http: crate::http::Outbound,
    /// Bounds the upstream fetches in flight.
    upstream_slots: tokio::sync::Semaphore,
}

pub type Shared = Arc<State>;

impl State {
    /// Creates the store directories and runs the boot sweep.
    pub async fn new(
        settings: Settings,
        http: crate::http::Outbound,
        ledger: Arc<dyn Ledger>,
    ) -> anyhow::Result<Shared> {
        let published = settings
            .publication_dir
            .clone()
            .map(|root| {
                PublishedStore::open(root.clone(), IMPOSTERS, ledger.clone()).with_context(|| {
                    format!("opening the imposter publications at {}", root.display())
                })
            })
            .transpose()?;
        let store = match &published {
            Some(_) => {
                crate::publication::warn_left_behind(
                    "BVIMPOSTERS_STORE_ROOT",
                    &settings.store_root,
                    "IMPOSTERS_DIR",
                );
                None
            }
            None => {
                let store = Arc::new(FileCache::new(
                    settings.store_root.clone(),
                    settings.store_max_bytes,
                ));
                store.init().with_context(|| {
                    format!(
                        "initializing the imposter store at {}",
                        settings.store_root.display()
                    )
                })?;
                let sweep = store.clone();
                tokio::task::spawn_blocking(move || sweep.maintenance_pass())
                    .await
                    .context("imposter store boot sweep")?;
                Some(store)
            }
        };
        tracing::info!(
            store = store
                .as_ref()
                .map(|_| settings.store_root.display().to_string()),
            publications = settings
                .publication_dir
                .as_ref()
                .map(|d| d.display().to_string()),
            budget_bytes = settings.store_max_bytes,
            bake = settings.bake.is_some(),
            upstream = settings.upstream.as_ref().map(|u| u.base.as_str()),
            upstream_realm = settings.upstream.as_ref().map(|u| u.realm.as_str()),
            "imposter supply"
        );
        let quarantine_dir = match (&published, &settings.bake_dir) {
            (Some(_), Some(bakes)) => bakes,
            _ => &settings.store_root,
        };
        let quarantine = Arc::new(quarantine::Quarantine::load(
            quarantine_dir.join("quarantine.json"),
            settings.bake_max_failures,
            settings.bake_quarantine_secs,
        ));
        let store_realm = published
            .as_ref()
            .and(settings.upstream.as_ref())
            .and_then(|up| key::realm_dir_of(&up.realm));
        let bake = match settings.bake.clone() {
            Some(cfg) => {
                tracing::info!(bin = %cfg.bin, server = %cfg.server, queue_depth = cfg.queue_depth, "imposter bake-on-miss enabled");
                let target = match (&store, &published) {
                    (Some(store), _) => {
                        bake::BakeTarget::new(store.clone(), settings.bake_dir.clone())
                    }
                    (None, Some(published)) => bake::BakeTarget::shared(
                        settings
                            .bake_dir
                            .clone()
                            .context("imposter bakes with publications need IMPOSTER_BAKES_DIR")?,
                        published.clone(),
                    ),
                    (None, None) => unreachable!("a store exists without publications"),
                };
                Some(bake::BakeQueue::new(cfg, target, quarantine.clone()))
            }
            None => None,
        };
        let supply = match (&store, &published) {
            (Some(store), _) => Supply::new(store.clone(), settings.mem_cache_bytes),
            // The publication is read (verified) by `read_published` first; an
            // unverified second read here could serve a corrupt archive.
            (None, Some(_)) => Supply::memory(settings.mem_cache_bytes),
            (None, None) => unreachable!("a store exists without publications"),
        };
        Ok(Arc::new(Self {
            supply,
            published,
            store_realm,
            settings,
            store,
            quarantine,
            bake,
            http,
            upstream_slots: tokio::sync::Semaphore::new(UPSTREAM_CONCURRENCY),
        }))
    }

    /// The supply's name for `key`: the store's realm-free file, or with
    /// publications the upstream realm's publication (only logged there).
    fn supply_rel(&self, key: &ImposterKey) -> String {
        match &self.store_realm {
            Some(realm) => key.published_rel(realm),
            None => key.rel(),
        }
    }

    /// Whether the supply (memory cache, store or upstream) may answer a
    /// request of the encoded `realm`: always without publications (the
    /// legacy behaviour), else only for the upstream's own realm.
    fn realm_free_serves(&self, realm: &str) -> bool {
        self.published.is_none()
            || self
                .store_realm
                .as_deref()
                .is_some_and(|own| key::realm_dir_of_encoded(realm).as_deref() == Some(own))
    }

    /// Queues a bake of a tile missed in the encoded `realm`. With
    /// publications on, only a miss of the realm the renderer loads queues
    /// one: a bake of another realm would never answer it.
    fn maybe_enqueue_bake_for(&self, realm: &str, tile: key::TileKey) {
        if self.published.is_some()
            && let Some(bake) = &self.settings.bake
            && key::realm_dir_of_encoded(realm) != key::realm_dir_of(&bake.server)
        {
            return;
        }
        self.maybe_enqueue_bake(tile);
    }

    fn maybe_enqueue_bake(&self, tile: key::TileKey) {
        let Some(bake) = self.bake.as_ref() else {
            return;
        };
        if !key::within_bake_bounds(&tile) {
            return;
        }
        if self.quarantine.is_quarantined(&tile) {
            tracing::info!(tile = %tile.label(), "bake suppressed, tile quarantined");
            return;
        }
        if bake.enqueue(tile) {
            tracing::info!(tile = %tile.label(), "bake enqueued");
        }
    }

    /// The sweep + eviction pass every ten minutes, after the boot pass, and
    /// the publications' hourly staging sweep.
    pub fn spawn_jobs(self: &Arc<Self>, jobs: &Jobs) {
        if let Some(bake) = &self.bake {
            bake.spawn_worker(jobs);
        }
        if let Some(published) = self.published.clone() {
            published.spawn_staging_sweep(jobs, "imposters-staging-sweep");
        }
        let Some(store) = self.store.clone() else {
            return;
        };
        jobs.spawn_periodic(
            "imposters-maintenance",
            PeriodicCfg::every(MAINTENANCE_INTERVAL).after_first_interval(),
            move |_ctx| {
                let store = store.clone();
                async move {
                    tokio::task::spawn_blocking(move || store.maintenance_pass())
                        .await
                        .context("imposter store maintenance")?;
                    Ok(())
                }
            },
        );
    }
}

/// `/status`, `/ping` and the tile route; mounted under `/bvimposters`.
pub fn router(state: Shared) -> Router {
    Router::new()
        .route("/status", get(status))
        .route("/ping", get(|| async { "ok" }))
        .route("/imposters/realms/{realm}/{level}/{file}", get(imposter))
        .with_state(state)
}

async fn status(AxState(state): AxState<Shared>) -> Response {
    let usage = state.store.as_ref().map(|store| store.usage_snapshot());
    let (bake_queue, bake_inflight) = state
        .bake
        .as_ref()
        .map(|bake| bake.snapshot())
        .unwrap_or_default();
    let quarantine: Vec<_> = state
        .quarantine
        .entries()
        .into_iter()
        .map(|(key, entry)| json!({ "key": key, "until": entry.until, "failures": entry.failures }))
        .collect();
    axum::Json(json!({
        "store_bytes": usage.as_ref().map(|u| u.bytes),
        "store_entries": usage.as_ref().map(|u| u.entries),
        "budget_bytes": state.store.as_ref().map(|store| store.max_bytes()),
        "bake_enabled": state.bake.is_some(),
        "publications": state.published.is_some(),
        "bake_queue": bake_queue.iter().map(key::TileKey::label).collect::<Vec<_>>(),
        "bake_inflight": bake_inflight.map(|tile| tile.label()),
        "quarantine": quarantine,
    }))
    .into_response()
}

/// The upstream's URL of a tile: its store layout
/// (`/imposters/realms/{realm}/{level}/{x},{y}.{crc}.zip`) with the realm
/// percent-encoded as one path segment and every `%` encoded again, as the
/// engine builds it.
pub fn upstream_zip_url(up: &Upstream, key: &ImposterKey) -> String {
    let realm = urlencoding::encode(&up.realm).replace('%', "%25");
    format!("{}/imposters/realms/{realm}/{}", up.base, key.rel())
}

/// `Ok(None)` for an upstream 404/403 and for a zip that fails the check
/// against the key, both remembered as a miss; `Err` for a failing upstream.
/// `Outbound::get` runs the SSRF guard on the host and on every redirect hop.
async fn fetch_upstream(state: &State, key: &ImposterKey) -> anyhow::Result<Option<Vec<u8>>> {
    let Some(up) = &state.settings.upstream else {
        return Ok(None);
    };
    let url = upstream_zip_url(up, key);
    let shown = crate::api::mirror::shown(&url);
    let _slot = state
        .upstream_slots
        .acquire()
        .await
        .context("imposter upstream slots closed")?;
    let resp = state
        .http
        .get(&url)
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
    let body = crate::http::read_body_capped(resp, UPSTREAM_BODY_CAP)
        .await
        .with_context(|| format!("{shown}: reading the body"))?;
    if let Err(err) = zips::verify_zip(&body, key) {
        tracing::warn!(error = %format!("{err:#}"), url = %shown, "imposter upstream zip rejected");
        return Ok(None);
    }
    Ok(Some(body))
}

/// Whether `bytes` are an archive of `key` that may be served: the zip
/// matches the key and carries its spec.
pub(crate) fn verify_archive(bytes: &[u8], key: &ImposterKey) -> anyhow::Result<()> {
    zips::verify_zip(bytes, key)?;
    zips::extract_spec(bytes, key)?.context("no spec member")?;
    Ok(())
}

/// The archive published for the request's own realm, if any, verified
/// against its key (a corrupt one is reported absent and left in place for
/// [`publish_verified`] to repair).
async fn read_published(state: &State, realm: &str, key: &ImposterKey) -> Option<Bytes> {
    let published = state.published.as_ref()?;
    let dir = key::realm_dir_of_encoded(realm)?;
    let check = *key;
    published
        .read_verified(&key.published_rel(&dir), move |bytes| {
            verify_archive(bytes, &check)
        })
        .await
        .ok()
        .flatten()
        .map(Bytes::from)
}

/// Publishes `bytes` under the key once they pass [`verify_archive`]; bytes
/// that fail it are refused with an error before the publication is touched,
/// whether the key is absent, identical or taken. A different archive already
/// published under the key is replaced only when it fails [`verify_archive`]
/// or no longer matches its record; a healthy one is kept and reported, never
/// overwritten (see [`crate::publication`]).
pub(crate) async fn publish_verified(
    published: &PublishedStore,
    rel: &str,
    key: &ImposterKey,
    bytes: Bytes,
) -> anyhow::Result<Outcome> {
    verify_archive(&bytes, key)
        .with_context(|| format!("{rel}: refusing to publish an invalid imposter archive"))?;
    let check = *key;
    let outcome = published
        .repair(rel, bytes, move |b| verify_archive(b, &check))
        .await?;
    if let Outcome::Conflict(_) = outcome {
        tracing::error!(key = rel, "imposter archive conflicts with its publication");
    }
    Ok(outcome)
}

/// Keeps an upstream zip: in the local store, or with publications on,
/// published under the upstream's own realm key (never the request's). A
/// zip that cannot be kept is still served (see [`Supply::get_into`]).
async fn land_upstream(state: &State, key: &ImposterKey, bytes: Bytes) -> anyhow::Result<Outcome> {
    match (&state.store, &state.published, &state.store_realm) {
        (Some(store), _, _) => store
            .land(&key.rel(), &bytes)
            .await
            .map(|()| Outcome::Placed),
        (None, Some(published), Some(dir)) => {
            publish_verified(published, &key.published_rel(dir), key, bytes).await
        }
        _ => Ok(Outcome::Placed),
    }
}

pub async fn imposter(
    AxState(state): AxState<Shared>,
    Path((realm, level, file)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> Response {
    if file.ends_with("-spec.json") {
        return spec(&state, &realm, &level, &file).await;
    }
    let Some(key) = parse_zip_request(&level, &file) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if etag_matches(&headers, key.crc) {
        return not_modified(key.crc);
    }
    if let Some(bytes) = read_published(&state, &realm, &key).await {
        return zip_response(bytes, key.crc, Source::Published);
    }
    if !state.realm_free_serves(&realm) {
        state.maybe_enqueue_bake_for(&realm, key.tile);
        return StatusCode::NOT_FOUND.into_response();
    }
    let served = if state.settings.upstream.is_some() && key::within_bake_bounds(&key.tile) {
        state
            .supply
            .get_into(
                &key,
                &state.supply_rel(&key),
                || fetch_upstream(&state, &key),
                |_| Ok(()),
                {
                    let state = state.clone();
                    move |bytes| async move { land_upstream(&state, &key, bytes).await }
                },
            )
            .await
    } else {
        // No upstream, or a tile outside the bake bounds (never fetched): the
        // store alone, so a tile baked meanwhile is never hidden behind a
        // remembered miss.
        state.supply.get_stored(&state.supply_rel(&key)).await
    };
    match served {
        Ok(Served::Hit(bytes, source)) => zip_response(bytes, key.crc, source),
        Ok(Served::Miss) => {
            state.maybe_enqueue_bake_for(&realm, key.tile);
            StatusCode::NOT_FOUND.into_response()
        }
        Err(err) => {
            tracing::warn!(error = %format!("{err:#}"), key = %key.rel(), "imposter upstream failed");
            state.maybe_enqueue_bake_for(&realm, key.tile);
            (StatusCode::BAD_GATEWAY, "imposter upstream failed").into_response()
        }
    }
}

async fn spec(state: &Shared, realm: &str, level: &str, file: &str) -> Response {
    let Some(key) = parse_spec_request(level, file) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let zip = match read_published(state, realm, &key).await {
        Some(zip) => Some(zip),
        None if state.realm_free_serves(realm) => state
            .supply
            .get_local(&key, &state.supply_rel(&key))
            .await
            .ok()
            .flatten(),
        None => None,
    };
    let Some(zip) = zip else {
        return StatusCode::NOT_FOUND.into_response();
    };
    match zips::extract_spec(&zip, &key) {
        Ok(Some(spec)) => (
            [(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/json"),
            )],
            spec,
        )
            .into_response(),
        Ok(None) => {
            tracing::warn!(%level, %file, "stored zip missing spec member");
            StatusCode::NOT_FOUND.into_response()
        }
        // Bytes that are no readable zip are a bad entry: evicted.
        Err(e) => {
            tracing::warn!(%level, %file, error = %format!("{e:#}"), "stored zip unreadable, evicting");
            state.supply.discard(&key, &key.rel());
            StatusCode::NOT_FOUND.into_response()
        }
    }
}

fn etag_value(crc: u32) -> Option<HeaderValue> {
    HeaderValue::from_str(&format!("\"{crc}\"")).ok()
}

/// The crc in the key is the ETag; a matching If-None-Match needs no store work.
fn etag_matches(headers: &HeaderMap, crc: u32) -> bool {
    let Some(raw) = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    let wanted = format!("\"{crc}\"");
    raw.split(',').map(str::trim).any(|tag| {
        tag == "*" || tag == wanted || tag.strip_prefix("W/").is_some_and(|t| t == wanted)
    })
}

fn not_modified(crc: u32) -> Response {
    let mut response = StatusCode::NOT_MODIFIED.into_response();
    let headers = response.headers_mut();
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=31536000, immutable"),
    );
    if let Some(etag) = etag_value(crc) {
        headers.insert(header::ETAG, etag);
    }
    response
}

fn zip_response(bytes: Bytes, crc: u32, source: Source) -> Response {
    let source_value = match source {
        Source::Store => HeaderValue::from_static("store"),
        Source::Upstream => HeaderValue::from_static("cdn"),
        Source::Published => HeaderValue::from_static("published"),
    };
    let mut response = (
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/zip"),
            ),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("public, max-age=31536000, immutable"),
            ),
        ],
        bytes,
    )
        .into_response();
    if let Some(etag) = etag_value(crc) {
        response.headers_mut().insert(header::ETAG, etag);
    }
    response
        .headers_mut()
        .insert(HeaderName::from_static("x-bvi-source"), source_value);
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::filecache::tests::{TempDir, tempdir};

    async fn state_with(dir: &TempDir) -> Shared {
        let settings = Settings::for_tests(dir.0.join("root"));
        std::fs::create_dir_all(&settings.store_root).unwrap();
        State::new(
            settings,
            crate::http::Outbound::for_tests(),
            ledger_for(dir),
        )
        .await
        .unwrap()
    }

    /// The ledger of one test's publications: pods of one test, which share
    /// its temporary directory, share it as replicas share the database.
    fn ledger_for(dir: &TempDir) -> Arc<dyn Ledger> {
        static LEDGERS: std::sync::LazyLock<
            parking_lot::Mutex<std::collections::HashMap<PathBuf, Arc<dyn Ledger>>>,
        > = std::sync::LazyLock::new(Default::default);
        LEDGERS
            .lock()
            .entry(dir.0.clone())
            .or_insert_with(crate::publication::MemoryLedger::shared)
            .clone()
    }

    fn put_zip(state: &Shared, key: &ImposterKey) {
        let path = state.store.as_ref().unwrap().path(&key.rel()).unwrap();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, zips::test_zip_bytes(key.tile.x, key.tile.y, key.crc)).unwrap();
    }

    async fn get_zip_with(state: &Shared, key: &ImposterKey, headers: HeaderMap) -> Response {
        imposter(
            AxState(state.clone()),
            Path((
                "content".to_string(),
                key.tile.level.to_string(),
                key.zip_name(),
            )),
            headers,
        )
        .await
    }

    #[cfg(unix)]
    fn fake_impost(dir: &TempDir, body: &str) -> String {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.0.join("impost.sh");
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path.display().to_string()
    }

    #[cfg(unix)]
    async fn bake_state(dir: &TempDir, bin: String, max_failures: u32) -> (Shared, Jobs) {
        // a realm that is ready: the bake waits for `/about` to answer 200
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let server = format!("http://{}", listener.local_addr().unwrap());
        let realm = Router::new().route("/about", get(|| async { "{}" }));
        tokio::spawn(async move { axum::serve(listener, realm).await });
        let mut settings = Settings::for_tests(dir.0.join("root"));
        settings.bake = Some(bake::BakeConfig {
            confined: None,
            // Through sh, not exec: exec of the just-written script fails with
            // ETXTBSY while a sibling test's forked child still holds its write fd.
            wrapper: "/bin/sh".into(),
            bin,
            server,
            content_server: String::new(),
            sdk6_adaption_layer: String::new(),
            timeout: Duration::from_secs(20),
            queue_depth: 1,
            // A replica's marker reaches the baker by this poll, not a notify.
            poll: Duration::from_millis(100),
        });
        settings.bake_max_failures = max_failures;
        std::fs::create_dir_all(&settings.store_root).unwrap();
        let state = State::new(
            settings,
            crate::http::Outbound::for_tests(),
            ledger_for(dir),
        )
        .await
        .unwrap();
        let jobs = Jobs::new();
        state.spawn_jobs(&jobs);
        (state, jobs)
    }

    #[cfg(unix)]
    async fn status_of(state: &Shared) -> serde_json::Value {
        let response = status(AxState(state.clone())).await;
        serde_json::from_slice(
            &axum::body::to_bytes(response.into_body(), 1 << 20)
                .await
                .unwrap(),
        )
        .unwrap()
    }

    /// With bake-on-miss on, a missed tile is queued for the renderer, the
    /// zips it writes land in the store and the next request is a hit; a
    /// tile whose bakes keep failing is quarantined and not queued again.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_miss_is_baked_and_a_poison_tile_is_quarantined() {
        let dir = tempdir("imp-bake");
        let key = ImposterKey::new(0, 2, 4, 777).unwrap();
        let fixture = dir.0.join("2,4.777.zip");
        std::fs::write(&fixture, zips::test_zip_bytes(2, 4, 777)).unwrap();
        let body = format!(
            "out=\"\"\nwhile [ $# -gt 0 ]; do\n  if [ \"$1\" = \"--zip-output\" ]; then out=\"$2\"; fi\n  shift\ndone\nmkdir -p \"$out/imposters/realms/enc/0\"\ncp '{}' \"$out/imposters/realms/enc/0/\"",
            fixture.display()
        );
        let (state, _jobs) = bake_state(&dir, fake_impost(&dir, &body), 3).await;
        assert_eq!(status_of(&state).await["bake_enabled"], true);
        assert_eq!(
            get_zip_with(&state, &key, HeaderMap::new()).await.status(),
            StatusCode::NOT_FOUND
        );
        let landed = state.store.as_ref().unwrap().path(&key.rel()).unwrap();
        assert!(
            crate::shared::test_wait::until(async || landed.exists()).await,
            "the baked zip landed in the store"
        );
        let fresh = State::new(
            state.settings.clone(),
            crate::http::Outbound::for_tests(),
            ledger_for(&dir),
        )
        .await
        .unwrap();
        let response = get_zip_with(&fresh, &key, HeaderMap::new()).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["x-bvi-source"], "store");

        let poison_dir = tempdir("imp-bake-poison");
        let (poisoned, _jobs) =
            bake_state(&poison_dir, fake_impost(&poison_dir, "exit 1"), 1).await;
        let tile_key = ImposterKey::new(0, 6, 8, 9).unwrap();
        assert_eq!(
            get_zip_with(&poisoned, &tile_key, HeaderMap::new())
                .await
                .status(),
            StatusCode::NOT_FOUND
        );
        assert!(
            crate::shared::test_wait::until(async || {
                poisoned.quarantine.is_quarantined(&tile_key.tile)
            })
            .await,
            "the failing tile was never quarantined"
        );
        let status = status_of(&poisoned).await;
        assert_eq!(status["quarantine"][0]["key"], "0/6,8", "{status}");
        get_zip_with(&poisoned, &tile_key, HeaderMap::new()).await;
        assert_eq!(
            poisoned.bake.as_ref().unwrap().snapshot().0,
            Vec::<key::TileKey>::new(),
            "a quarantined tile is not queued"
        );
    }

    /// With a store root shared between processes, an API replica runs no
    /// baker, yet its miss is baked: the marker it leaves under the shared
    /// root reaches the process holding the lease.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_replica_miss_is_baked_by_the_leased_baker() {
        let dir = tempdir("imp-bake-replica");
        let key = ImposterKey::new(0, 4, 2, 555).unwrap();
        let fixture = dir.0.join("4,2.555.zip");
        std::fs::write(&fixture, zips::test_zip_bytes(4, 2, 555)).unwrap();
        let body = format!(
            "out=\"\"\nwhile [ $# -gt 0 ]; do\n  if [ \"$1\" = \"--zip-output\" ]; then out=\"$2\"; fi\n  shift\ndone\nmkdir -p \"$out/imposters/realms/enc/0\"\ncp '{}' \"$out/imposters/realms/enc/0/\"",
            fixture.display()
        );
        let (baker, _jobs) = bake_state(&dir, fake_impost(&dir, &body), 3).await;
        let replica = State::new(
            baker.settings.clone(),
            crate::http::Outbound::for_tests(),
            ledger_for(&dir),
        )
        .await
        .unwrap();
        let replica_jobs = Jobs::new().with_fleet_jobs(false);
        replica.spawn_jobs(&replica_jobs);
        assert_eq!(status_of(&replica).await["bake_enabled"], true);
        assert_eq!(
            get_zip_with(&replica, &key, HeaderMap::new())
                .await
                .status(),
            StatusCode::NOT_FOUND
        );
        let landed = baker.store.as_ref().unwrap().path(&key.rel()).unwrap();
        assert!(
            crate::shared::test_wait::until(async || landed.exists()).await,
            "the replica's miss was baked"
        );
        let response = get_zip_with(&replica, &key, HeaderMap::new()).await;
        assert_eq!(response.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn if_none_match_on_the_crc_etag_short_circuits() {
        let dir = tempdir("imp-etag");
        let state = state_with(&dir).await;
        let key = ImposterKey::new(0, 2, 100, 777).unwrap();

        let mut headers = HeaderMap::new();
        headers.insert(header::IF_NONE_MATCH, HeaderValue::from_static("\"777\""));
        let response = get_zip_with(&state, &key, headers).await;
        assert_eq!(response.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(response.headers()[header::ETAG], "\"777\"");

        let mut headers = HeaderMap::new();
        headers.insert(
            header::IF_NONE_MATCH,
            HeaderValue::from_static("W/\"1\", \"777\""),
        );
        assert_eq!(
            get_zip_with(&state, &key, headers).await.status(),
            StatusCode::NOT_MODIFIED
        );

        put_zip(&state, &key);
        let mut headers = HeaderMap::new();
        headers.insert(header::IF_NONE_MATCH, HeaderValue::from_static("\"778\""));
        let response = get_zip_with(&state, &key, headers).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::ETAG], "\"777\"");
        assert_eq!(response.headers()["x-bvi-source"], "store");
        assert_eq!(response.headers()[header::CONTENT_TYPE], "application/zip");
    }

    #[tokio::test]
    async fn spec_is_served_from_the_stored_zip() {
        let dir = tempdir("imp-spec");
        let state = state_with(&dir).await;
        let key = ImposterKey::new(0, 0, 100, 3504527830).unwrap();
        let path = |state: &Shared| {
            imposter(
                AxState(state.clone()),
                Path((
                    "content".to_string(),
                    "0".to_string(),
                    "0,100.3504527830-spec.json".to_string(),
                )),
                HeaderMap::new(),
            )
        };
        assert_eq!(
            path(&state).await.status(),
            StatusCode::NOT_FOUND,
            "a spec is never fetched on its own"
        );
        put_zip(&state, &key);
        let response = path(&state).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
        let body = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["crc"], 3504527830u64);

        // A readable zip without the spec member is kept.
        let stored = state.store.as_ref().unwrap().path(&key.rel()).unwrap();
        std::fs::write(&stored, zips::test_zip_bytes(1, 1, 3504527830)).unwrap();
        let fresh = || {
            State::new(
                state.settings.clone(),
                crate::http::Outbound::for_tests(),
                ledger_for(&dir),
            )
        };
        assert_eq!(
            path(&fresh().await.unwrap()).await.status(),
            StatusCode::NOT_FOUND
        );
        assert!(stored.exists());

        // Bytes that are no readable zip are bad: evicted.
        std::fs::write(&stored, b"not a zip").unwrap();
        assert_eq!(
            path(&fresh().await.unwrap()).await.status(),
            StatusCode::NOT_FOUND
        );
        assert!(!stored.exists());
    }

    #[test]
    fn strict_bake_refuses_implicit_work_or_display_wrapper() {
        let raw = || RawSettings {
            bake: RawBakeSettings {
                enabled: true,
                confine: Some(vec![]),
                impost_server: Some("http://localhost".into()),
                ..Default::default()
            },
            ..Default::default()
        };
        let error = Settings::resolve(raw()).unwrap_err().to_string();
        assert!(error.contains("IMPOSTER_BAKES_DIR"), "{error}");
        let mut wrapped = raw();
        wrapped.bake.wrapper = Some("xvfb-run".into());
        let error = Settings::resolve(wrapped).unwrap_err().to_string();
        assert!(error.contains("display wrapper"), "{error}");
    }

    #[test]
    fn upstream_url_matches_the_engines() {
        let up = Upstream {
            base: "https://bevy-imposters.dclregenesislabs.xyz".to_string(),
            realm: "https://realm-provider.decentraland.org/main".to_string(),
        };
        // The engine's vector is not level-aligned, so the key is built directly.
        let key = ImposterKey {
            tile: key::TileKey {
                level: 3,
                x: -29,
                y: 55,
            },
            crc: 12345,
        };
        assert_eq!(
            upstream_zip_url(&up, &key),
            "https://bevy-imposters.dclregenesislabs.xyz/imposters/realms/https%253A%252F%252Frealm-provider.decentraland.org%252Fmain/3/-29,55.12345.zip"
        );
    }

    /// A tile the store lacks is read through from the upstream under its
    /// fixed realm key, checked, landed and then served from the store; an
    /// upstream 404 stays a 404, a bad upstream answers 502, a tile outside
    /// the bake bounds is never fetched and a zip that fails the check is
    /// remembered as a miss.
    #[tokio::test]
    async fn a_miss_reads_through_the_upstream() {
        let dir = tempdir("imp-upstream");
        let key = ImposterKey::new(0, 2, 4, 777).unwrap();
        let absent = ImposterKey::new(0, 6, 8, 9).unwrap();
        let broken = ImposterKey::new(0, 10, 12, 5).unwrap();
        let outside = ImposterKey::new(0, 500, 0, 11).unwrap();
        let forged = ImposterKey::new(0, 14, 16, 13).unwrap();
        let zip = zips::test_zip_bytes(2, 4, 777);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counted = hits.clone();
        let upstream = Router::new().route(
            "/imposters/realms/{realm}/{level}/{file}",
            get(
                move |Path((realm, _, file)): Path<(String, String, String)>| {
                    let zip = zip.clone();
                    let counted = counted.clone();
                    async move {
                        counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        // the realm arrives double-encoded: decoded once, still encoded
                        assert_eq!(
                            realm,
                            "https%3A%2F%2Frealm-provider-ea.decentraland.org%2Fmain%2Fabout"
                        );
                        match file.as_str() {
                            "2,4.777.zip" => (StatusCode::OK, zip),
                            "10,12.5.zip" => (StatusCode::INTERNAL_SERVER_ERROR, Vec::new()),
                            // a zip whose spec names another crc than the key's
                            "14,16.13.zip" => (StatusCode::OK, zips::test_zip_bytes(14, 16, 99)),
                            _ => (StatusCode::NOT_FOUND, Vec::new()),
                        }
                    }
                },
            ),
        );
        tokio::spawn(async move { axum::serve(listener, upstream).await });
        let mut settings = Settings::for_tests(dir.0.join("root"));
        settings.upstream = Some(Upstream {
            base,
            realm: DEFAULT_UPSTREAM_REALM.to_string(),
        });
        std::fs::create_dir_all(&settings.store_root).unwrap();
        let state = State::new(
            settings,
            crate::http::Outbound::for_tests(),
            ledger_for(&dir),
        )
        .await
        .unwrap();

        let response = get_zip_with(&state, &key, HeaderMap::new()).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["x-bvi-source"], "cdn");
        state.supply.landed().await;
        assert!(
            state
                .store
                .as_ref()
                .unwrap()
                .path(&key.rel())
                .unwrap()
                .exists()
        );
        let response = get_zip_with(&state, &key, HeaderMap::new()).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["x-bvi-source"], "store");
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 1);

        assert_eq!(
            get_zip_with(&state, &absent, HeaderMap::new())
                .await
                .status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            get_zip_with(&state, &broken, HeaderMap::new())
                .await
                .status(),
            StatusCode::BAD_GATEWAY
        );

        let before = hits.load(std::sync::atomic::Ordering::SeqCst);
        assert_eq!(
            get_zip_with(&state, &outside, HeaderMap::new())
                .await
                .status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), before);

        assert_eq!(
            get_zip_with(&state, &forged, HeaderMap::new())
                .await
                .status(),
            StatusCode::NOT_FOUND
        );
        let after = hits.load(std::sync::atomic::Ordering::SeqCst);
        assert_eq!(after, before + 1);
        assert_eq!(
            get_zip_with(&state, &forged, HeaderMap::new())
                .await
                .status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), after);
        assert!(
            !state
                .store
                .as_ref()
                .unwrap()
                .path(&forged.rel())
                .unwrap()
                .exists()
        );
    }

    /// A local upstream answering every zip with `zip`, counting its hits.
    async fn upstream_serving(zip: Vec<u8>) -> (String, Arc<std::sync::atomic::AtomicUsize>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counted = hits.clone();
        let upstream = Router::new().route(
            "/imposters/realms/{realm}/{level}/{file}",
            get(move || {
                let zip = zip.clone();
                let counted = counted.clone();
                async move {
                    counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    (StatusCode::OK, zip)
                }
            }),
        );
        tokio::spawn(async move { axum::serve(listener, upstream).await });
        (base, hits)
    }

    async fn shared_pod(
        dir: &TempDir,
        base: String,
        realm: &str,
        ledger: Arc<dyn Ledger>,
    ) -> Shared {
        let shared = dir.0.join("shared");
        std::fs::create_dir_all(&shared).unwrap();
        let mut settings = Settings::for_tests(dir.0.join("local"));
        settings.publication_dir = Some(shared);
        settings.upstream = Some(Upstream {
            base,
            realm: realm.to_string(),
        });
        State::new(settings, crate::http::Outbound::for_tests(), ledger)
            .await
            .unwrap()
    }

    /// With publications, an upstream miss is published under the
    /// upstream's realm and kept nowhere on the pod; the next request,
    /// and a replacement pod, read the publication.
    #[tokio::test]
    async fn an_upstream_miss_is_published_not_kept_locally() {
        let dir = tempdir("imp-upstream-shared");
        let realm = "https://realm-a.example.test/main";
        let enc = key::realm_dir_of(realm).unwrap();
        let key = ImposterKey::new(0, 2, 4, 777).unwrap();
        let (base, hits) = upstream_serving(realm_zip(2, 4, 777, 1)).await;
        let pod = shared_pod(&dir, base.clone(), realm, ledger_for(&dir)).await;
        assert!(pod.store.is_none());

        let (status, source, body) =
            body_of(get_in_realm(&pod, &enc, 0, key.zip_name()).await).await;
        assert_eq!((status, source.as_deref()), (StatusCode::OK, Some("cdn")));
        assert_eq!(body, realm_zip(2, 4, 777, 1));
        pod.supply.landed().await;
        assert!(
            pod.published
                .as_ref()
                .unwrap()
                .contains(&key.published_rel(&enc))
        );
        assert!(
            !dir.0.join("local").exists(),
            "nothing is written to the local store root"
        );

        let (status, source, _) = body_of(get_in_realm(&pod, &enc, 0, key.zip_name()).await).await;
        assert_eq!(
            (status, source.as_deref()),
            (StatusCode::OK, Some("published"))
        );
        let (status, _, _) =
            body_of(get_in_realm(&pod, &enc, 0, "2,4.777-spec.json".to_string()).await).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 1);

        drop(pod);
        let replacement = shared_pod(&dir, base, realm, ledger_for(&dir)).await;
        let (status, source, _) =
            body_of(get_in_realm(&replacement, &enc, 0, key.zip_name()).await).await;
        assert_eq!(
            (status, source.as_deref()),
            (StatusCode::OK, Some("published"))
        );
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    /// A corrupt archive published in the upstream's own realm is never
    /// served, not even from the supply: the miss is read from the upstream
    /// and repairs the publication.
    #[tokio::test]
    async fn a_corrupt_archive_of_the_upstream_realm_is_repaired_not_served() {
        let dir = tempdir("imp-upstream-corrupt");
        let realm = "https://realm-a.example.test/main";
        let enc = key::realm_dir_of(realm).unwrap();
        let key = ImposterKey::new(0, 2, 4, 777).unwrap();
        let rel = key.published_rel(&enc);
        let good = realm_zip(2, 4, 777, 1);
        let (base, hits) = upstream_serving(good.clone()).await;
        let pod = shared_pod(&dir, base, realm, ledger_for(&dir)).await;
        let published = pod.published.clone().unwrap();
        let no_spec = zips::stored_zip_bytes(&[("2,4.boimp".to_string(), vec![1; 8])]).unwrap();
        for (round, corrupt) in [b"truncated".to_vec(), realm_zip(2, 4, 778, 1), no_spec]
            .into_iter()
            .enumerate()
        {
            assert!(published.retire(&rel).await.is_ok());
            published.publish(&rel, corrupt.into()).await.unwrap();
            pod.supply.discard(&key, &rel);
            let (status, source, body) =
                body_of(get_in_realm(&pod, &enc, 0, key.zip_name()).await).await;
            assert_eq!((status, source.as_deref()), (StatusCode::OK, Some("cdn")));
            assert_eq!(body, good);
            pod.supply.landed().await;
            assert_eq!(
                published.read(&rel).await.unwrap().unwrap(),
                good,
                "repaired"
            );
            assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), round + 1);
        }
    }

    /// An upstream zip that cannot be published is still served, never a
    /// 502, and not remembered: the next request fetches and tries again.
    #[tokio::test]
    async fn an_upstream_zip_that_cannot_be_published_is_served_and_retried() {
        let dir = tempdir("imp-upstream-down");
        let realm = "https://realm-a.example.test/main";
        let enc = key::realm_dir_of(realm).unwrap();
        let key = ImposterKey::new(0, 2, 4, 777).unwrap();
        let (base, hits) = upstream_serving(realm_zip(2, 4, 777, 1)).await;
        let pod = shared_pod(&dir, base, realm, Arc::new(crate::publication::DownLedger)).await;
        for round in 1..=2 {
            let (status, source, body) =
                body_of(get_in_realm(&pod, &enc, 0, key.zip_name()).await).await;
            assert_eq!((status, source.as_deref()), (StatusCode::OK, Some("cdn")));
            assert_eq!(body, realm_zip(2, 4, 777, 1));
            pod.supply.landed().await;
            assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), round);
        }
        assert!(
            !pod.published
                .as_ref()
                .unwrap()
                .contains(&key.published_rel(&enc))
        );
        assert!(!dir.0.join("local").exists());
    }

    #[tokio::test]
    async fn the_store_alone_answers() {
        let dir = tempdir("imp-store");
        let state = state_with(&dir).await;
        let key = ImposterKey::new(1, 2, -4, 9).unwrap();
        assert_eq!(
            get_zip_with(&state, &key, HeaderMap::new()).await.status(),
            StatusCode::NOT_FOUND
        );
        put_zip(&state, &key);
        let response = get_zip_with(&state, &key, HeaderMap::new()).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["x-bvi-source"], "store");
        let app = router(state.clone());
        use tower::ServiceExt;
        let resp = app
            .oneshot(
                axum::http::Request::builder()
                    .uri("/status")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let body = axum::body::to_bytes(resp.into_body(), 1 << 20)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["bake_enabled"], false);
        assert!(v.get("readthrough_enabled").is_none());
    }

    #[test]
    fn settings_resolve_defaults_and_require_a_realm_to_bake() {
        let s = Settings::resolve(RawSettings::default()).unwrap();
        assert_eq!(s.store_root, PathBuf::from(DEFAULT_STORE_ROOT));
        assert_eq!(s.store_max_bytes, DEFAULT_STORE_MAX_BYTES);
        assert!(s.bake.is_none());
        let enabled = |server: Option<&str>| RawSettings {
            bake: RawBakeSettings {
                enabled: true,
                impost_server: server.map(str::to_string),
                ..Default::default()
            },
            ..Default::default()
        };
        assert!(
            Settings::resolve(enabled(None)).is_err(),
            "a bake with no realm to render is refused"
        );
        let s = Settings::resolve(enabled(Some("http://127.0.0.1:5210"))).unwrap();
        let bake = s.bake.unwrap();
        assert_eq!(bake.server, "http://127.0.0.1:5210");
        assert_eq!(bake.bin, "impost");
        assert_eq!(bake.queue_depth, 1);
    }

    fn realm_zip(x: i32, y: i32, crc: u32, fill: u8) -> Vec<u8> {
        let spec = json!({"imposters": {}, "crc": crc});
        zips::stored_zip_bytes(&[
            (
                format!("{x},{y}-spec.json"),
                serde_json::to_vec(&spec).unwrap(),
            ),
            (format!("{x},{y}.boimp"), vec![fill; 64]),
            (format!("{x},{y}-floor.boimp"), vec![fill; 32]),
        ])
        .unwrap()
    }

    async fn body_of(response: Response) -> (StatusCode, Option<String>, Vec<u8>) {
        let status = response.status();
        let source = response
            .headers()
            .get("x-bvi-source")
            .map(|v| v.to_str().unwrap().to_string());
        let body = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap()
            .to_vec();
        (status, source, body)
    }

    async fn get_in_realm(state: &Shared, realm: &str, level: u8, file: String) -> Response {
        imposter(
            AxState(state.clone()),
            Path((realm.to_string(), level.to_string(), file)),
            HeaderMap::new(),
        )
        .await
    }

    /// Two realms bake the same tile coordinates on pod A, which keeps no
    /// local store; pod B (a replacement with no upstream and no baker)
    /// serves each realm its own bytes and spec, and a third realm none of
    /// them.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn realm_archives_survive_replacement_without_aliasing() {
        let dir = tempdir("imp-publications");
        let shared = dir.0.join("shared");
        std::fs::create_dir_all(&shared).unwrap();
        let realm_a = "https://realm-a.example.test/main";
        let realm_b = "https://realm-b.example.test";
        let enc_a = key::realm_dir_of(realm_a).unwrap();
        let enc_b = key::realm_dir_of(realm_b).unwrap();
        let key = ImposterKey::new(0, 2, 4, 777).unwrap();

        let mut settings = Settings::for_tests(dir.0.join("a"));
        settings.publication_dir = Some(shared.clone());
        settings.bake_dir = Some(dir.0.join("bakes-a"));
        let pod_a = State::new(
            settings,
            crate::http::Outbound::for_tests(),
            ledger_for(&dir),
        )
        .await
        .unwrap();
        assert!(pod_a.store.is_none());
        let staging = dir.0.join("bakes-a/staging/bake-fixture");
        for (enc, fill) in [(&enc_a, 1u8), (&enc_b, 2u8)] {
            let level = staging.join("imposters/realms").join(enc).join("0");
            std::fs::create_dir_all(&level).unwrap();
            std::fs::write(level.join(key.zip_name()), realm_zip(2, 4, 777, fill)).unwrap();
        }
        let target =
            bake::BakeTarget::shared(dir.0.join("bakes-a"), pod_a.published.clone().unwrap());
        assert_eq!(
            tokio::task::block_in_place(|| bake::harvest(&target, &staging, 0)).unwrap(),
            bake::Harvested {
                kept: 2,
                unpublished: 0
            }
        );
        assert!(
            !dir.0.join("a").exists(),
            "nothing is written to the local store root"
        );
        let published = pod_a.published.clone().unwrap();
        for enc in [&enc_a, &enc_b] {
            assert!(published.contains(&key.published_rel(enc)));
        }
        drop(pod_a);

        let mut settings = Settings::for_tests(dir.0.join("b"));
        settings.publication_dir = Some(shared);
        let pod_b = State::new(
            settings,
            crate::http::Outbound::for_tests(),
            ledger_for(&dir),
        )
        .await
        .unwrap();
        for (enc, fill) in [(&enc_a, 1u8), (&enc_b, 2u8)] {
            let (status, source, body) =
                body_of(get_in_realm(&pod_b, enc, 0, key.zip_name()).await).await;
            assert_eq!(status, StatusCode::OK, "{enc}");
            assert_eq!(source.as_deref(), Some("published"));
            assert_eq!(body, realm_zip(2, 4, 777, fill));
            let (status, _, spec) =
                body_of(get_in_realm(&pod_b, enc, 0, "2,4.777-spec.json".to_string()).await).await;
            assert_eq!(status, StatusCode::OK);
            let spec: serde_json::Value = serde_json::from_slice(&spec).unwrap();
            assert_eq!(spec["crc"], 777);
        }
        let other = key::realm_dir_of("https://realm-c.example.test").unwrap();
        let (status, _, _) = body_of(get_in_realm(&pod_b, &other, 0, key.zip_name()).await).await;
        assert_eq!(
            status,
            StatusCode::NOT_FOUND,
            "no other realm's archive stands in"
        );
    }

    fn test_bake(server: &str) -> bake::BakeConfig {
        bake::BakeConfig {
            confined: None,
            wrapper: String::new(),
            bin: "impost".to_string(),
            server: server.to_string(),
            content_server: String::new(),
            sdk6_adaption_layer: String::new(),
            timeout: Duration::from_secs(30),
            queue_depth: 8,
            poll: bake::POLL,
        }
    }

    /// Realm A's archive is published. Realm B, with the same coordinates
    /// and crc but no archive of its own, gets a 404 for the zip and the
    /// spec and queues no bake of realm A's renderer; realm A, the
    /// upstream's realm, is served; a bake publishes each realm under its
    /// own key; and without publications every realm reads the realm-free
    /// store as before.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_realm_without_its_archive_never_gets_another_realms_bytes() {
        let dir = tempdir("imp-realm-isolation");
        let shared = dir.0.join("shared");
        std::fs::create_dir_all(&shared).unwrap();
        let realm_a = "https://realm-a.example.test/main";
        let realm_b = "https://realm-b.example.test";
        let enc_a = key::realm_dir_of(realm_a).unwrap();
        let enc_b = key::realm_dir_of(realm_b).unwrap();
        let key = ImposterKey::new(0, 2, 4, 777).unwrap();
        let zip = "2,4.777.zip".to_string();
        let spec = "2,4.777-spec.json".to_string();

        let mut settings = Settings::for_tests(dir.0.join("a"));
        settings.publication_dir = Some(shared.clone());
        settings.bake_dir = Some(dir.0.join("bakes"));
        settings.upstream = Some(Upstream {
            // Never reached: realm A is answered from the store, realm B
            // never asks.
            base: "http://127.0.0.1:9".to_string(),
            realm: realm_a.to_string(),
        });
        settings.bake = Some(test_bake(realm_a));
        let pod = State::new(
            settings,
            crate::http::Outbound::for_tests(),
            ledger_for(&dir),
        )
        .await
        .unwrap();
        assert!(pod.store.is_none());
        let published = pod.published.clone().unwrap();
        publish_verified(
            &published,
            &key.published_rel(&enc_a),
            &key,
            realm_zip(2, 4, 777, 1).into(),
        )
        .await
        .unwrap();

        let (status, source, body) =
            body_of(get_in_realm(&pod, &enc_a, 0, zip.clone()).await).await;
        assert_eq!(
            (status, source.as_deref()),
            (StatusCode::OK, Some("published"))
        );
        assert_eq!(body, realm_zip(2, 4, 777, 1));
        // Realm A's bytes are now in the memory cache too.
        for file in [zip.clone(), spec.clone()] {
            let (status, _, _) = body_of(get_in_realm(&pod, &enc_b, 0, file.clone()).await).await;
            assert_eq!(status, StatusCode::NOT_FOUND, "{file}");
        }
        let (queued, _) = pod.bake.as_ref().unwrap().snapshot();
        assert!(
            queued.is_empty(),
            "realm B queues no bake of realm A: {queued:?}"
        );

        // A miss of the renderer's own realm still queues its bake.
        let missing = ImposterKey::new(0, 3, 5, 9).unwrap();
        let (status, _, _) = body_of(get_in_realm(&pod, &enc_a, 0, missing.zip_name()).await).await;
        assert_ne!(status, StatusCode::OK);
        let (queued, _) = pod.bake.as_ref().unwrap().snapshot();
        assert_eq!(queued, vec![missing.tile]);

        // A bake staging both realms publishes each under its own realm.
        let staging = dir.0.join("bakes/staging/bake-fixture");
        for (enc, fill) in [(&enc_a, 3u8), (&enc_b, 4u8)] {
            let level = staging.join("imposters/realms").join(enc).join("0");
            std::fs::create_dir_all(&level).unwrap();
            std::fs::write(level.join(missing.zip_name()), realm_zip(3, 5, 9, fill)).unwrap();
        }
        let target = bake::BakeTarget::shared(dir.0.join("bakes"), published.clone());
        assert_eq!(
            tokio::task::block_in_place(|| bake::harvest(&target, &staging, 0)).unwrap(),
            bake::Harvested {
                kept: 2,
                unpublished: 0
            }
        );
        for (enc, fill) in [(&enc_a, 3u8), (&enc_b, 4u8)] {
            let (status, source, body) =
                body_of(get_in_realm(&pod, enc, 0, missing.zip_name()).await).await;
            assert_eq!(
                (status, source.as_deref()),
                (StatusCode::OK, Some("published"))
            );
            assert_eq!(body, realm_zip(3, 5, 9, fill));
        }
        published
            .retire(&missing.published_rel(&enc_b))
            .await
            .unwrap();
        let (status, _, _) = body_of(get_in_realm(&pod, &enc_b, 0, missing.zip_name()).await).await;
        assert_eq!(
            status,
            StatusCode::NOT_FOUND,
            "a retired realm B archive is not refilled from realm A"
        );

        // Publications on without an upstream: each realm gets its own
        // publication and nothing else.
        let mut settings = Settings::for_tests(dir.0.join("a"));
        settings.publication_dir = Some(shared.clone());
        let no_upstream = State::new(
            settings,
            crate::http::Outbound::for_tests(),
            ledger_for(&dir),
        )
        .await
        .unwrap();
        let (status, _, _) =
            body_of(get_in_realm(&no_upstream, &enc_a, 0, zip.clone()).await).await;
        assert_eq!(status, StatusCode::OK);
        let (status, _, _) =
            body_of(get_in_realm(&no_upstream, &enc_b, 0, zip.clone()).await).await;
        assert_eq!(status, StatusCode::NOT_FOUND);

        // Legacy: no publications, every realm reads the realm-free store.
        let legacy = State::new(
            Settings::for_tests(dir.0.join("legacy")),
            crate::http::Outbound::for_tests(),
            ledger_for(&dir),
        )
        .await
        .unwrap();
        legacy
            .store
            .as_ref()
            .unwrap()
            .land(&key.rel(), &realm_zip(2, 4, 777, 1))
            .await
            .unwrap();
        for enc in [&enc_a, &enc_b] {
            let (status, _, body) = body_of(get_in_realm(&legacy, enc, 0, zip.clone()).await).await;
            assert_eq!(
                (status, body),
                (StatusCode::OK, realm_zip(2, 4, 777, 1)),
                "{enc}"
            );
        }
    }

    /// A published archive that no longer matches its key, or lost its
    /// spec, is answered as absent, never served and never changed by the
    /// read; a plain publication cannot overwrite it, and a verified
    /// archive repairs it, leaving nothing beside the key. A healthy
    /// archive is never replaced that way.
    #[tokio::test]
    async fn a_corrupt_published_archive_is_never_served() {
        let dir = tempdir("imp-corrupt");
        let shared = dir.0.join("shared");
        std::fs::create_dir_all(&shared).unwrap();
        let mut settings = Settings::for_tests(dir.0.join("a"));
        settings.publication_dir = Some(shared);
        let pod = State::new(
            settings,
            crate::http::Outbound::for_tests(),
            ledger_for(&dir),
        )
        .await
        .unwrap();
        let published = pod.published.clone().unwrap();
        let enc = key::realm_dir_of("https://realm-a.example.test").unwrap();
        let key = ImposterKey::new(0, 2, 4, 777).unwrap();
        let rel = key.published_rel(&enc);
        let good = realm_zip(2, 4, 777, 1);
        let no_spec = zips::stored_zip_bytes(&[("2,4.boimp".to_string(), vec![1; 8])]).unwrap();
        for corrupt in [b"truncated".to_vec(), realm_zip(2, 4, 778, 1), no_spec] {
            published
                .publish(&rel, corrupt.clone().into())
                .await
                .unwrap();
            for file in [key.zip_name(), "2,4.777-spec.json".to_string()] {
                let (status, _, _) = body_of(get_in_realm(&pod, &enc, 0, file).await).await;
                assert_eq!(status, StatusCode::NOT_FOUND);
            }
            assert_eq!(
                published.read(&rel).await.unwrap().unwrap(),
                corrupt,
                "a read changes nothing"
            );
            assert!(matches!(
                published.publish(&rel, good.clone().into()).await.unwrap(),
                Outcome::Conflict(_)
            ));
            assert!(published.retire(&rel).await.unwrap());
        }
        published
            .publish(&rel, Bytes::from_static(b"truncated"))
            .await
            .unwrap();
        publish_verified(&published, &rel, &key, good.clone().into())
            .await
            .unwrap();
        let (status, source, _) = body_of(get_in_realm(&pod, &enc, 0, key.zip_name()).await).await;
        assert_eq!(
            (status, source.as_deref()),
            (StatusCode::OK, Some("published"))
        );
        let other = realm_zip(2, 4, 777, 2);
        assert_ne!(other, good);
        publish_verified(&published, &rel, &key, other.clone().into())
            .await
            .unwrap();
        assert_eq!(
            published.read(&rel).await.unwrap().unwrap(),
            good,
            "healthy bytes stay"
        );
        let key_path = published.path(&rel).unwrap();
        let beside = std::fs::read_dir(key_path.parent().unwrap())
            .unwrap()
            .flatten()
            .count();
        assert_eq!(beside, 1, "nothing is left beside the key");
    }

    /// Bytes that fail [`verify_archive`] (not a zip, a zip of another crc,
    /// a zip without its spec) are refused before the publication is touched:
    /// an absent key stays absent, a corrupt key keeps its bytes for a valid
    /// repair, and a healthy key keeps serving. Valid bytes still publish.
    #[tokio::test]
    async fn invalid_bytes_are_never_published() {
        let dir = tempdir("imp-invalid");
        let shared = dir.0.join("shared");
        std::fs::create_dir_all(&shared).unwrap();
        let mut settings = Settings::for_tests(dir.0.join("a"));
        settings.publication_dir = Some(shared);
        let pod = State::new(
            settings,
            crate::http::Outbound::for_tests(),
            ledger_for(&dir),
        )
        .await
        .unwrap();
        let published = pod.published.clone().unwrap();
        let enc = key::realm_dir_of("https://realm-a.example.test").unwrap();
        let key = ImposterKey::new(0, 2, 4, 777).unwrap();
        let rel = key.published_rel(&enc);
        let good = realm_zip(2, 4, 777, 1);
        let no_spec = zips::stored_zip_bytes(&[("2,4.boimp".to_string(), vec![1; 8])]).unwrap();
        let invalid = [b"truncated".to_vec(), realm_zip(2, 4, 778, 1), no_spec];
        let entries = |path: &std::path::Path| {
            std::fs::read_dir(path)
                .map(|rd| rd.flatten().count())
                .unwrap_or(0)
        };
        let parent = published
            .path(&rel)
            .unwrap()
            .parent()
            .unwrap()
            .to_path_buf();

        for bad in &invalid {
            assert!(
                publish_verified(&published, &rel, &key, bad.clone().into())
                    .await
                    .is_err()
            );
            assert!(!published.contains(&rel), "an absent key stays absent");
        }
        let (status, _, _) = body_of(get_in_realm(&pod, &enc, 0, key.zip_name()).await).await;
        assert_eq!(status, StatusCode::NOT_FOUND);

        published
            .publish(&rel, Bytes::from_static(b"corrupt"))
            .await
            .unwrap();
        let before = entries(&parent);
        for bad in &invalid {
            assert!(
                publish_verified(&published, &rel, &key, bad.clone().into())
                    .await
                    .is_err()
            );
            assert_eq!(published.read(&rel).await.unwrap().unwrap(), b"corrupt");
            assert_eq!(entries(&parent), before, "nothing is set aside");
        }
        publish_verified(&published, &rel, &key, good.clone().into())
            .await
            .unwrap();
        assert_eq!(published.read(&rel).await.unwrap().unwrap(), good);

        let before = entries(&parent);
        for bad in &invalid {
            assert!(
                publish_verified(&published, &rel, &key, bad.clone().into())
                    .await
                    .is_err()
            );
            assert_eq!(
                published.read(&rel).await.unwrap().unwrap(),
                good,
                "healthy bytes stay"
            );
            assert_eq!(entries(&parent), before);
        }
        publish_verified(&published, &rel, &key, good.clone().into())
            .await
            .unwrap();
        let (status, source, body) =
            body_of(get_in_realm(&pod, &enc, 0, key.zip_name()).await).await;
        assert_eq!(
            (status, source.as_deref(), body),
            (StatusCode::OK, Some("published"), good)
        );
    }

    #[test]
    fn publication_directories_stay_apart_from_bakes() {
        let raw = |publication: &str, bakes: Option<&str>| RawSettings {
            store_root: Some("/var/lib/catalyst/bvimposters".into()),
            publication_dir: Some(PathBuf::from(publication)),
            bake_dir: bakes.map(PathBuf::from),
            ..RawSettings::default()
        };
        assert!(
            Settings::resolve(raw(
                "/shared/imposters",
                Some("/local/scratch/imposter-bakes")
            ))
            .is_ok()
        );
        let mut baking = raw("/shared/imposters", None);
        baking.bake.enabled = true;
        baking.bake.impost_server = Some("https://catalyst.example".into());
        let err = Settings::resolve(baking).unwrap_err();
        assert!(format!("{err:#}").contains("IMPOSTER_BAKES_DIR"), "{err:#}");
        assert!(
            Settings::resolve(raw("/shared/imposters", Some("/shared/imposters/bakes"))).is_err()
        );
        assert!(Settings::resolve(raw("relative", None)).is_err());
    }
}
