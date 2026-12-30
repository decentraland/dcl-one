//! The imposter supply for the bevy-explorer client's distant LOD (the old
//! `catalyrst-bvimposters` single, port 5165, which the explorer reaches at
//! the `/bvimposters` prefix):
//! `GET /imposters/v{version}/{level}/{x},{y}.{key}.zip?realm=<realm>`,
//! served from a store keyed by version, tile and key alone
//! ([`key::ImposterKey`]). The key derives from the scenes at the tile, so
//! an archive belongs to no realm: every realm with those scenes there is
//! answered from the same one, and a request's `realm` only decides whether
//! its miss may queue a bake. The key is the ETag, so a matching
//! `If-None-Match` costs no store work (`*` only for an existing archive);
//! the version is the engine's bake version, and the store serves any.
//! `GET /status` reports the store.
//!
//! An archive is read from the local store ([`crate::filecache`], its own
//! bounded directory beside the ONE hash-addressed store because the key is
//! not a content hash), or with `IMPOSTERS_DIR` from the durable
//! publications ([`crate::publication`], `v<version>/<level>/<x>,<y>.<key>.zip`),
//! shared by every replica and never evicted; the local store is then never
//! created, and the pod keeps archives only in its memory cache. A
//! published archive is verified against its key on every read (a corrupt
//! one is never served, and a verified archive for its key replaces it
//! through the store's repair, decided under the key's ledger hold).
//! Archives an older layout left under `IMPOSTERS_DIR/realms/` are never
//! read.
//!
//! A miss is read through to the upstream imposter store
//! (`BVIMPOSTERS_UPSTREAM_URL`, the same layout: the community store under
//! `NODE_POSTURE=mirror`, none on an island): a fetched zip is checked
//! against the requested key (its own spec must name the key; that is a
//! consistency check, not authentication of the content) before any byte is
//! served or kept, a tile outside the bake bounds is never fetched, at most
//! [`UPSTREAM_CONCURRENCY`] fetches run at once, an upstream miss (404/403)
//! is remembered for a minute, and an upstream failure or a zip that fails
//! the check answers 502 without being remembered. With publications, when
//! the ledger records other bytes for the key and the published archive
//! verifies, it is served instead of the fetched one. Past that, a miss whose
//! `realm` is a URL of a realm in the realm table queues its archive for the
//! engine's `impost` renderer ([`bake`]), which loads that URL, unless its
//! bakes keep failing; a replica with `BVIMPOSTERS_BAKE_ENABLED` bakes the
//! queue. The table ([`key::Realms`]: `BVIMPOSTERS_REALMS`, plus the node's
//! own addresses of the main realm under `PUBLIC_URL`, under `main` unless an
//! entry names them) is the only list of addresses a bake loads. Every other miss is a plain 404 (the explorer treats an
//! absent imposter as "none yet"). A table that fails its checks refuses
//! startup.
//!
//! Without publications the bake queue is marker files under the store
//! root (or `IMPOSTER_BAKES_DIR`) and one leased process bakes it, landing
//! the zips in the store; one periodic job sweeps interrupted landings and
//! evicts down to the byte budget. With publications the queue is rows of
//! `ops.imposter_bakes` ([`bake_rows`]): every replica queues its misses
//! there without waiting, the baker claims them, and the
//! rows count each tile's failures and hold its cooldown; a bake works in
//! `IMPOSTER_BAKES_DIR`, which holds only its staging, and publishes what
//! it made. The operator subcommands `catalyst bvimposters seed <dir>`
//! ([`seed`], an `impost --zip-output` tree) and `catalyst bvimposters
//! quarantine [list]` ([`quarantine_list::apply`]) work on the local store;
//! with `IMPOSTERS_DIR` the seed publishes instead and the quarantine
//! refuses.

pub mod bake;
pub mod bake_rows;
pub mod key;
pub mod quarantine;
pub mod quarantine_list;
mod scenes;
pub mod seed;
pub mod zips;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use crate::shared::routing::get;
use anyhow::Context as _;
use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, Query, State as AxState};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde_json::json;

use crate::filecache::{FileCache, Served, Source, Supply};
use crate::jobs::Jobs;
use crate::publication::{IMPOSTERS, Ledger, Outcome, PublishedStore, Record, overlapping};
use dcl_imposter_tiles::BAKE_VERSION;
use key::{ImposterKey, parse_zip_request};

pub const DEFAULT_STORE_ROOT: &str = "/var/lib/catalyst/bvimposters";
pub const DEFAULT_STORE_MAX_BYTES: u64 = 21_474_836_480;
pub const DEFAULT_MEM_CACHE_BYTES: u64 = 268_435_456;
const UPSTREAM_TIMEOUT: Duration = Duration::from_secs(30);
/// A tile zip is a few MiB at most; anything past this is not one, whether
/// the upstream sends it or a bake leaves it.
pub(crate) const MAX_ARCHIVE_BYTES: usize = 64 << 20;
const UPSTREAM_BODY_CAP: usize = MAX_ARCHIVE_BYTES;
/// Upstream fetches in flight at once.
const UPSTREAM_CONCURRENCY: usize = 8;
/// Missed keys checked against their realm's scenes at once; a miss past
/// them asks nothing, and its next miss asks again.
const KEY_CHECKS_IN_FLIGHT: usize = 8;

/// The old `BVIMPOSTERS_*` variables as `Config` carries them.
#[derive(Clone, Debug, Default)]
pub struct RawSettings {
    pub store_root: Option<String>,
    pub store_max_bytes: Option<u64>,
    pub mem_cache_bytes: Option<u64>,
    /// The imposter store a missed tile is read through from; unset or empty, none.
    pub upstream_url: Option<String>,
    /// `IMPOSTERS_DIR`: the durable publications; unset, none.
    pub publication_dir: Option<PathBuf>,
    /// `IMPOSTER_BAKES_DIR`: the bake workspace; unset, under the store root.
    pub bake_dir: Option<PathBuf>,
    /// `BVIMPOSTERS_REALMS`: each realm's name and spellings.
    pub realms: Vec<key::RealmEntry>,
    /// `PUBLIC_URL` when set: its about URL is a spelling of `main`, and a
    /// bake downloads the tiles this node holds from its `/bvimposters`.
    pub public_url: Option<String>,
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
    pub queue_depth: Option<u64>,
    pub timeout_secs: Option<u64>,
    pub max_failures: Option<u64>,
    pub quarantine_secs: Option<u64>,
}

/// The upstream imposter store. Temporary: the read-through goes once this node bakes its own
/// tiles (decentraland/dcl-one#1711).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Upstream {
    /// No trailing slash.
    pub base: String,
}

#[derive(Clone, Debug)]
pub struct Settings {
    pub store_root: PathBuf,
    pub store_max_bytes: u64,
    pub mem_cache_bytes: usize,
    /// Read-through for a missed tile; `None` = no upstream.
    pub upstream: Option<Upstream>,
    /// One upstream fetch's deadline, once it holds a slot.
    pub upstream_timeout: Duration,
    /// `IMPOSTERS_DIR`; `None` = the local store alone.
    pub publication_dir: Option<PathBuf>,
    /// `IMPOSTER_BAKES_DIR`; `None` = `bake/` and `tmp/` under the store root.
    pub bake_dir: Option<PathBuf>,
    /// The realm table's explicit entries.
    pub realms: Vec<key::RealmEntry>,
    /// The node's public URL, whose about URL is a spelling of `main`.
    pub public_url: Option<String>,
    /// Bake-on-miss; `None` = off.
    pub bake: Option<bake::BakeConfig>,
    /// `BVIMPOSTERS_BAKE_QUEUE_DEPTH`, 1 or 2: with publications, the rows
    /// queued or baking across the fleet, which every replica reads.
    pub bake_queue_depth: usize,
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
                Some(Upstream { base })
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
        let bake_queue_depth =
            crate::casts::to_usize(raw.bake.queue_depth.unwrap_or(1).clamp(1, 2));
        // Strict confinement's jobs must be canonical children of the root it verified.
        let mut bake_dir = raw.bake_dir.clone();
        let bake = if raw.bake.enabled {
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
                imposter_source: non_empty(&raw.public_url)
                    .map(|url| format!("{}/bvimposters", url.trim_end_matches('/')))
                    .unwrap_or_default(),
                timeout: raw
                    .bake
                    .timeout_secs
                    .filter(|s| *s > 0)
                    .map_or(bake::DEFAULT_TIMEOUT, Duration::from_secs),
                queue_depth: bake_queue_depth,
                poll: bake::POLL,
            })
        } else {
            None
        };
        let settings = Self {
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
            upstream_timeout: UPSTREAM_TIMEOUT,
            publication_dir: raw.publication_dir,
            bake_dir,
            realms: raw.realms,
            public_url: non_empty(&raw.public_url),
            bake,
            bake_queue_depth,
            bake_max_failures: raw
                .bake
                .max_failures
                .filter(|n| *n > 0)
                .map_or(3, |n| u32::try_from(n).unwrap_or(u32::MAX)),
            bake_quarantine_secs: raw.bake.quarantine_secs.unwrap_or(86_400),
        };
        settings.realm_table()?;
        Ok(settings)
    }

    /// The realm table, checked: the explicit entries with the node's own
    /// addresses under `public_url`. Only a miss by a request naming one of
    /// its realms queues a bake, of that realm.
    pub fn realm_table(&self) -> anyhow::Result<key::Realms> {
        key::Realms::build(&self.realms, self.public_url.as_deref())
    }

    pub fn for_tests(store_root: PathBuf) -> Self {
        Self {
            store_root,
            store_max_bytes: u64::MAX,
            mem_cache_bytes: 64 << 20,
            upstream: None,
            upstream_timeout: UPSTREAM_TIMEOUT,
            publication_dir: None,
            bake_dir: None,
            realms: Vec::new(),
            public_url: None,
            bake: None,
            bake_queue_depth: 1,
            bake_max_failures: 3,
            bake_quarantine_secs: 86_400,
        }
    }
}

/// Where missed tiles are queued and who bakes them.
pub enum Baker {
    /// Without publications: marker files under the store root or
    /// `IMPOSTER_BAKES_DIR`, baked by this process ([`bake::BakeQueue`]).
    Files(Arc<bake::BakeQueue>),
    /// With publications: rows of `ops.imposter_bakes`, which every replica
    /// fills and the baker drains ([`bake_rows`]).
    Rows(Arc<bake_rows::RowBakes>),
}

pub struct State {
    pub settings: Settings,
    /// The pod-local store, only without publications: with them every
    /// archive lives in `published` alone.
    pub store: Option<Arc<FileCache>>,
    pub supply: Supply<ImposterKey>,
    /// `IMPOSTERS_DIR`: the durable publications.
    pub published: Option<PublishedStore>,
    /// The realm table: which requests' misses bake.
    realms: key::Realms,
    /// The bake failure quarantine of the local store (`quarantine.json` in
    /// its root); with publications the bake rows count failures instead.
    pub quarantine: Arc<quarantine::Quarantine>,
    pub bake: Option<Baker>,
    /// Asks the upstream imposter CDN: the node's shared guarded client.
    http: crate::http::Outbound,
    /// Bounds the upstream fetches in flight.
    upstream_slots: tokio::sync::Semaphore,
    scenes: scenes::RealmScenes,
    /// One reader and one waiter per configured realm, including its aliases.
    realm_checks:
        parking_lot::Mutex<std::collections::HashMap<String, Arc<tokio::sync::Semaphore>>>,
    /// [`KEY_CHECKS_IN_FLIGHT`] permits across all realms.
    key_checks: Arc<tokio::sync::Semaphore>,
}

pub type Shared = Arc<State>;

impl State {
    /// Creates the store directories and runs the boot sweep. `bake_rows`
    /// is the bake queue of the publications; a node without them never
    /// asks it.
    pub async fn new(
        settings: Settings,
        http: crate::http::Outbound,
        ledger: Arc<dyn Ledger>,
        bake_rows: Arc<dyn bake_rows::BakeRows>,
    ) -> anyhow::Result<Shared> {
        let published = settings
            .publication_dir
            .clone()
            .map(|root| {
                PublishedStore::open_for_serve(root.clone(), IMPOSTERS, ledger.clone())
                    .with_context(|| {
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
                if let Err(error) = store.maintenance_pass().await {
                    tracing::warn!(error = %format!("{error:#}"), "imposter store boot sweep failed");
                }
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
            "imposter supply"
        );
        let quarantine = Arc::new(quarantine::Quarantine::load(
            settings.store_root.join("quarantine.json"),
            settings.bake_max_failures,
            settings.bake_quarantine_secs,
        ));
        let realms = settings.realm_table()?;
        if let Some(root) = &settings.publication_dir
            && root.join("realms").is_dir()
        {
            tracing::warn!(
                dir = %root.join("realms").display(),
                "IMPOSTERS_DIR holds archives of the per-realm layout, which are never served"
            );
        }
        let bake = match (&store, &published, settings.bake.clone()) {
            (Some(store), _, Some(cfg)) => {
                tracing::info!(bin = %cfg.bin, queue_depth = cfg.queue_depth, "imposter bake-on-miss enabled");
                let target = bake::BakeTarget::new(store.clone(), settings.bake_dir.clone());
                Some(Baker::Files(bake::BakeQueue::new(
                    cfg,
                    target,
                    quarantine.clone(),
                )))
            }
            (Some(_), _, None) => None,
            (None, Some(published), cfg) => {
                let baker = match cfg {
                    Some(cfg) => {
                        tracing::info!(bin = %cfg.bin, "imposter bake-on-miss enabled");
                        let target = bake::BakeTarget::shared(
                            settings.bake_dir.clone().context(
                                "imposter bakes with publications need IMPOSTER_BAKES_DIR",
                            )?,
                            published.clone(),
                        );
                        Some((cfg, target))
                    }
                    None => None,
                };
                let mut policy = bake_rows::Policy::new(
                    settings.bake_max_failures,
                    Duration::from_secs(settings.bake_quarantine_secs),
                    baker
                        .as_ref()
                        .map_or(bake::DEFAULT_TIMEOUT, |(cfg, _)| cfg.timeout),
                );
                if let Some((cfg, _)) = &baker {
                    policy.poll = cfg.poll;
                }
                Some(Baker::Rows(bake_rows::RowBakes::new(
                    bake_rows,
                    settings.bake_queue_depth,
                    policy,
                    baker,
                )))
            }
            (None, None, _) => unreachable!("a store exists without publications"),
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
            realms,
            settings,
            store,
            quarantine,
            bake,
            http,
            upstream_slots: tokio::sync::Semaphore::new(UPSTREAM_CONCURRENCY),
            #[cfg(not(test))]
            scenes: scenes::RealmScenes::new(),
            #[cfg(test)]
            scenes: scenes::RealmScenes::taking_any_key(),
            realm_checks: Default::default(),
            key_checks: Arc::new(tokio::sync::Semaphore::new(KEY_CHECKS_IN_FLIGHT)),
        }))
    }

    /// The address a bake of a tile missed by a request naming `realm` (its
    /// `?realm=`) loads, when that realm is in the table: the request's own.
    fn bake_address(&self, realm: Option<&str>) -> Option<String> {
        self.realms.bake_address(realm?)
    }

    /// Queues a bake of an archive missed by a request naming `realm`,
    /// inside the bake bounds, without waiting; only of the version this
    /// build's renderer writes, only a miss of a realm in the
    /// table asks, and only with the key that realm's scenes give the tile
    /// ([`scenes`]), and the bake loads that realm. With publications the row's class is read from the
    /// ledger first, detached ([`tile_published`]): a tile with an archive
    /// of its version under any key is a rebake, which waits behind every
    /// tile never baked.
    fn maybe_enqueue_bake_for(self: &Arc<Self>, realm: Option<&str>, archive: ImposterKey) {
        // Another version's bake would end at once, having taken a place.
        if archive.version != BAKE_VERSION || !key::within_bake_bounds(&archive.tile) {
            return;
        }
        let Some(address) = self.bake_address(realm) else {
            return;
        };
        match &self.bake {
            None => return,
            Some(Baker::Rows(rows)) if !rows.wants(&archive) => return,
            Some(Baker::Files(_)) if self.quarantine.is_quarantined(&archive) => {
                tracing::info!(archive = %archive.rel(), "bake suppressed, archive quarantined");
                return;
            }
            Some(_) => {}
        }
        // Reserve locally first. Waiting for one realm's scene list must
        // leave global slots for other realms, even across URL spellings.
        let Some(name) = self.realms.resolve(&address) else {
            return;
        };
        let slots = self
            .realm_checks
            .lock()
            .entry(name.to_owned())
            .or_insert_with(|| Arc::new(tokio::sync::Semaphore::new(2)))
            .clone();
        let Ok(local) = slots.try_acquire_owned() else {
            return;
        };
        let Ok(permit) = self.key_checks.clone().try_acquire_owned() else {
            return;
        };
        let state = self.clone();
        tokio::spawn(async move {
            let _permits = (local, permit);
            match state.scenes.give(&address, &archive).await {
                Ok(true) => state.enqueue_bake(address, archive),
                Ok(false) => {
                    tracing::debug!(archive = %archive.rel(), realm = %address, "bake not enqueued, the realm's scenes give the tile another key");
                }
                Err(e) => {
                    tracing::warn!(archive = %archive.rel(), realm = %address, error = %format!("{e:#}"), "bake not enqueued, the realm's scenes unread");
                }
            }
        });
    }

    fn enqueue_bake(&self, address: String, archive: ImposterKey) {
        match &self.bake {
            None => {}
            Some(Baker::Rows(rows)) => {
                let published = self.published.clone();
                rows.enqueue_classified(address, archive, tile_published(published, archive));
            }
            Some(Baker::Files(queue)) => {
                let queued = queue.enqueue(archive, &address);
                if queued {
                    tracing::info!(archive = %archive.rel(), "bake enqueued");
                }
            }
        }
    }

    pub fn register_file_maintenance(
        &self,
        files: &mut crate::jobs::file_maintenance::FileMaintenance,
    ) {
        if let Some(published) = &self.published {
            published.register_staging_sweep(files, "imposters-staging-sweep");
        }
        if let Some(Baker::Rows(rows)) = &self.bake {
            rows.register_sweep(files);
        }
        if let Some(store) = &self.store {
            store.register_maintenance(files, "imposters-maintenance");
        }
    }

    /// Start the configured baker under its existing fleet policy.
    pub fn spawn_jobs(self: &Arc<Self>, jobs: &Jobs) {
        let bakes = match &self.bake {
            Some(Baker::Files(_)) => true,
            Some(Baker::Rows(rows)) => rows.bakes(),
            None => false,
        };
        if bakes && !jobs.fleet_jobs() {
            tracing::warn!(
                "this replica is configured to bake imposters but stands fleet jobs down (FLEET_JOBS_ENABLED=false): it does not take the imposters-bake lease and never bakes"
            );
        }
        match &self.bake {
            Some(Baker::Files(queue)) => queue.spawn_worker(jobs),
            Some(Baker::Rows(rows)) => rows.spawn_jobs(jobs),
            None => {}
        }
    }
}

#[cfg(test)]
impl State {
    /// The queued tiles and the one baking, once this pod's enqueues ended.
    pub(crate) async fn bake_queue(&self) -> (Vec<key::TileKey>, Option<key::TileKey>) {
        let checks = u32::try_from(KEY_CHECKS_IN_FLIGHT).unwrap();
        drop(self.key_checks.acquire_many(checks).await.unwrap());
        match &self.bake {
            Some(Baker::Files(queue)) => queue.snapshot(),
            Some(Baker::Rows(rows)) => {
                let snapshot = rows.settled().await;
                (snapshot.queued, snapshot.baking.first().copied())
            }
            None => Default::default(),
        }
    }
}

/// Whether the ledger records an archive of `archive`'s tile in its version
/// under any key: one index probe. Nothing of the request but its tile and
/// version is asked.
async fn tile_published(
    published: Option<PublishedStore>,
    archive: ImposterKey,
) -> anyhow::Result<bool> {
    let Some(published) = published else {
        return Ok(false);
    };
    published.records_under(&archive.tile_prefix()).await
}

/// `/status`, `/ping` and the tile route; mounted under `/bvimposters`.
pub fn router(state: Shared) -> Router {
    Router::new()
        .route("/status", get(status))
        .route("/ping", get(|| async { "ok" }))
        .route("/imposters/{version}/{level}/{file}", get(imposter))
        .with_state(state)
}

async fn status(AxState(state): AxState<Shared>) -> Response {
    let usage = state.store.as_ref().map(|store| store.usage_snapshot());
    let mut rebakes = Vec::new();
    let (bake_enabled, bake_queue, bake_inflight, quarantine) = match &state.bake {
        Some(Baker::Rows(rows)) => {
            let snapshot = rows.snapshot().await;
            let refused = snapshot
                .refused
                .iter()
                .map(
                    |r| json!({ "key": r.archive.rel(), "until": r.until, "failures": r.failures }),
                )
                .collect();
            rebakes = snapshot.rebakes;
            (
                rows.bakes(),
                snapshot.queued,
                snapshot.baking.first().copied(),
                refused,
            )
        }
        files => {
            let (queue, inflight) = match files {
                Some(Baker::Files(queue)) => queue.snapshot(),
                _ => Default::default(),
            };
            let quarantine: Vec<_> = state
                .quarantine
                .entries()
                .into_iter()
                .map(|(key, entry)| {
                    json!({ "key": key, "until": entry.until, "failures": entry.failures })
                })
                .collect();
            (files.is_some(), queue, inflight, quarantine)
        }
    };
    axum::Json(json!({
        "store_bytes": usage.as_ref().map(|u| u.bytes),
        "store_entries": usage.as_ref().map(|u| u.entries),
        "budget_bytes": state.store.as_ref().map(|store| store.max_bytes()),
        "bake_enabled": bake_enabled,
        "publications": state.published.is_some(),
        "bake_queue": bake_queue.iter().map(key::TileKey::label).collect::<Vec<_>>(),
        "bake_queue_rebakes": rebakes.iter().map(key::TileKey::label).collect::<Vec<_>>(),
        "bake_inflight": bake_inflight.map(|tile| tile.label()),
        "quarantine": quarantine,
    }))
    .into_response()
}

/// The upstream's URL of an archive: the same store layout,
/// `/imposters/v{version}/{level}/{x},{y}.{key}.zip`.
pub fn upstream_zip_url(up: &Upstream, key: &ImposterKey) -> String {
    format!("{}/imposters/{}", up.base, key.rel())
}

/// `Ok(None)` for an upstream 404/403, remembered as a miss; `Err` for a
/// failing upstream and for a zip that fails [`verify_archive`], neither
/// remembered. `Outbound::get` runs the SSRF guard on the host and on every
/// redirect hop.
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
        .timeout(state.settings.upstream_timeout)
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
    verify_archive(&body, key).with_context(|| format!("{shown}: archive failed its check"))?;
    Ok(Some(body))
}

/// The bytes to serve for a verified upstream archive of `key`, and whether
/// they are the published copy: with publications, when the ledger records
/// other bytes for the key and the archive published there verifies, that
/// archive, and an error ([`crate::publication::Unreadable`]) when it could
/// not be read; otherwise the fetched bytes, also when the ledger cannot be
/// read or the published archive is absent or fails its check (a repair
/// replaces that one).
async fn prefer_published(
    state: &State,
    key: &ImposterKey,
    fetched: Vec<u8>,
) -> anyhow::Result<(Vec<u8>, bool)> {
    let Some(published) = &state.published else {
        return Ok((fetched, false));
    };
    let rel = key.rel();
    match published.recorded(&rel).await {
        Ok(Some(record)) if record.sha256 != Record::of(&fetched).sha256 => {}
        Ok(_) => return Ok((fetched, false)),
        Err(e) => {
            tracing::warn!(key = rel, error = %format!("{e:#}"), "imposter ledger unreadable; serving the fetched archive");
            return Ok((fetched, false));
        }
    }
    let check = *key;
    match published
        .read_verified(&rel, move |bytes| verify_archive(bytes, &check))
        .await
        .context("the upstream imposter archive differs from the published one")?
    {
        Some(kept) => {
            tracing::error!(
                key = rel,
                "upstream imposter archive conflicts with its publication; serving the published copy"
            );
            Ok((kept, true))
        }
        None => Ok((fetched, false)),
    }
}

/// Whether `bytes` are an archive of `key` that may be served: the zip
/// carries the key's spec member, and the spec names the key and its bake
/// version.
pub(crate) fn verify_archive(bytes: &[u8], key: &ImposterKey) -> anyhow::Result<()> {
    zips::verify_zip(bytes, key).map(drop)
}

/// The archive published under `key`, if any, verified against it (a
/// corrupt one is reported absent and left in place for
/// [`publish_verified`] to repair). An error when it could not be read
/// ([`crate::publication::Unreadable`]): the tile may be published.
async fn read_published(
    published: Option<&PublishedStore>,
    key: &ImposterKey,
) -> anyhow::Result<Option<Bytes>> {
    let Some(published) = published else {
        return Ok(None);
    };
    let check = *key;
    let read = published
        .read_verified(&key.rel(), move |bytes| verify_archive(bytes, &check))
        .await?;
    Ok(read.map(Bytes::from))
}

/// The answer for a tile whose published archive could not be read: the
/// tile may be published, so no miss and no bake.
fn unreadable() -> Response {
    crate::api::map::busy("imposter publication unreadable")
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
/// published under its key. A zip that cannot be kept is still served (see
/// [`Supply::get_into`]).
async fn land_upstream(state: &State, key: &ImposterKey, bytes: Bytes) -> anyhow::Result<Outcome> {
    match (&state.store, &state.published) {
        (Some(store), _) => store
            .land(&key.rel(), &bytes)
            .await
            .map(|()| Outcome::Placed),
        (None, Some(published)) => publish_verified(published, &key.rel(), key, bytes).await,
        (None, None) => Ok(Outcome::Placed),
    }
}

/// A request's query: the realm whose scenes the client derived the key
/// from, the URL of its about document.
#[derive(Debug, Default, serde::Deserialize)]
pub struct RealmQuery {
    realm: Option<String>,
}

pub async fn imposter(
    AxState(state): AxState<Shared>,
    Path((version, level, file)): Path<(String, String, String)>,
    Query(query): Query<RealmQuery>,
    headers: HeaderMap,
) -> Response {
    let Some(key) = parse_zip_request(&version, &level, &file) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    // The key names the archive's bytes, whatever realm asks.
    if etag_matches(&headers, &key, false) {
        return not_modified(&key);
    }
    // A published archive that could not be read still asks the upstream, and
    // never queues a bake: the tile may be published.
    let stored_unreadable = match read_published(state.published.as_ref(), &key).await {
        Ok(Some(bytes)) => {
            if etag_matches(&headers, &key, true) {
                return not_modified(&key);
            }
            return zip_response(bytes, &key, Source::Published);
        }
        Ok(None) => false,
        Err(_) => true,
    };
    let from_publication = std::sync::atomic::AtomicBool::new(false);
    let served = if state.settings.upstream.is_some() && key::within_bake_bounds(&key.tile) {
        state
            .supply
            .get_into(
                &key,
                &key.rel(),
                || async {
                    let Some(fetched) = fetch_upstream(&state, &key).await? else {
                        return Ok(None);
                    };
                    let (bytes, kept) = prefer_published(&state, &key, fetched).await?;
                    from_publication.store(kept, std::sync::atomic::Ordering::Relaxed);
                    Ok(Some(bytes))
                },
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
        state.supply.get_stored(&key.rel()).await
    };
    let realm = query.realm.as_deref();
    match served {
        Ok(Served::Hit(bytes, source)) => {
            if etag_matches(&headers, &key, true) {
                return not_modified(&key);
            }
            let source = if from_publication.load(std::sync::atomic::Ordering::Relaxed) {
                Source::Published
            } else {
                source
            };
            zip_response(bytes, &key, source)
        }
        Ok(Served::Miss) if stored_unreadable => unreadable(),
        Ok(Served::Miss) => {
            state.maybe_enqueue_bake_for(realm, key);
            StatusCode::NOT_FOUND.into_response()
        }
        Err(err) if stored_unreadable || err.is::<crate::publication::Unreadable>() => {
            tracing::warn!(error = %format!("{err:#}"), key = %key.rel(), "imposter publication unreadable");
            unreadable()
        }
        Err(err) => {
            tracing::warn!(error = %format!("{err:#}"), key = %key.rel(), "imposter upstream failed");
            state.maybe_enqueue_bake_for(realm, key);
            (StatusCode::BAD_GATEWAY, "imposter upstream failed").into_response()
        }
    }
}

fn etag_of(key: &ImposterKey) -> String {
    format!("\"{}\"", key.hex())
}

/// Whether If-None-Match names the key, the archive's ETag; `*` counts only
/// when `exists`, as it matches only a current representation.
fn etag_matches(headers: &HeaderMap, key: &ImposterKey, exists: bool) -> bool {
    let Some(raw) = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    let wanted = etag_of(key);
    raw.split(',').map(str::trim).any(|tag| {
        (exists && tag == "*")
            || tag == wanted
            || tag.strip_prefix("W/").is_some_and(|t| t == wanted)
    })
}

fn not_modified(key: &ImposterKey) -> Response {
    let mut response = StatusCode::NOT_MODIFIED.into_response();
    let headers = response.headers_mut();
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=31536000, immutable"),
    );
    if let Ok(etag) = HeaderValue::from_str(&etag_of(key)) {
        headers.insert(header::ETAG, etag);
    }
    response
}

fn zip_response(bytes: Bytes, key: &ImposterKey, source: Source) -> Response {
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
    if let Ok(etag) = HeaderValue::from_str(&etag_of(key)) {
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

    /// A key per small number, as distinct as real ones.
    fn k(n: u64) -> u128 {
        (u128::from(n) << 64) | u128::from(n)
    }

    /// The realm test requests name: a spelling of [`MAIN`]'s realm.
    const REALM: &str = "https://realm.example.test/main/about";

    /// The realm table of the tests that bake: `main`, as [`REALM`].
    const MAIN: &[(&str, &[&str])] = &[("main", &["https://realm.example.test/main"])];

    async fn state_with(dir: &TempDir) -> Shared {
        let settings = Settings::for_tests(dir.0.join("root"));
        std::fs::create_dir_all(&settings.store_root).unwrap();
        State::new(
            settings,
            crate::http::Outbound::for_tests(),
            ledger_for(dir),
            bake_rows::MemoryBakeRows::shared(),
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

    /// Realm table entries from literals.
    fn table(entries: &[(&str, &[&str])]) -> Vec<key::RealmEntry> {
        entries
            .iter()
            .map(|(name, spellings)| {
                (
                    name.to_string(),
                    spellings.iter().map(|s| s.to_string()).collect(),
                )
            })
            .collect()
    }

    /// A pod over the publications in `dir` with the realm table `realms`.
    async fn table_pod(
        dir: &TempDir,
        realms: &[(&str, &[&str])],
        edit: impl FnOnce(&mut Settings),
    ) -> Shared {
        let shared = dir.0.join("shared");
        std::fs::create_dir_all(&shared).unwrap();
        let mut settings = Settings::for_tests(dir.0.join("local"));
        settings.publication_dir = Some(shared);
        settings.realms = table(realms);
        edit(&mut settings);
        State::new(
            settings,
            crate::http::Outbound::for_tests(),
            ledger_for(dir),
            bake_rows::MemoryBakeRows::shared(),
        )
        .await
        .unwrap()
    }

    fn put_zip(state: &Shared, key: &ImposterKey) {
        let path = state.store.as_ref().unwrap().path(&key.rel()).unwrap();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, zips::test_zip_bytes(key.tile.x, key.tile.y, key.key)).unwrap();
    }

    async fn get_zip_with(state: &Shared, key: &ImposterKey, headers: HeaderMap) -> Response {
        get_zip_in(state, key, Some(REALM), headers).await
    }

    /// A request of `key` naming `realm` in its query.
    async fn get_zip_in(
        state: &Shared,
        key: &ImposterKey,
        realm: Option<&str>,
        headers: HeaderMap,
    ) -> Response {
        imposter(
            AxState(state.clone()),
            Path((
                format!("v{}", key.version),
                key.tile.level.to_string(),
                key.zip_name(),
            )),
            Query(RealmQuery {
                realm: realm.map(str::to_string),
            }),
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
    /// A baking node whose realm `main` is a local realm that is ready, which
    /// requests name by the returned address.
    async fn bake_state(dir: &TempDir, bin: String, max_failures: u32) -> (Shared, Jobs, String) {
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
            imposter_source: String::new(),
            timeout: Duration::from_secs(20),
            queue_depth: 1,
            // A replica's marker reaches the baker by this poll, not a notify.
            poll: Duration::from_millis(100),
        });
        settings.bake_max_failures = max_failures;
        settings.realms = vec![("main".to_string(), vec![server.clone()])];
        std::fs::create_dir_all(&settings.store_root).unwrap();
        let state = State::new(
            settings,
            crate::http::Outbound::for_tests(),
            ledger_for(dir),
            bake_rows::MemoryBakeRows::shared(),
        )
        .await
        .unwrap();
        let jobs = Jobs::new();
        state.spawn_jobs(&jobs);
        (state, jobs, server)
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
        let key = ImposterKey::new(1, 0, 2, 4, k(777)).unwrap();
        let fixture = dir.0.join("2,4.00000000000003090000000000000309.zip");
        std::fs::write(&fixture, zips::test_zip_bytes(2, 4, k(777))).unwrap();
        let body = format!(
            "out=\"\"\nwhile [ $# -gt 0 ]; do\n  if [ \"$1\" = \"--zip-output\" ]; then out=\"$2\"; fi\n  shift\ndone\nmkdir -p \"$out/imposters/v1/0\"\ncp '{}' \"$out/imposters/v1/0/\"",
            fixture.display()
        );
        let (state, _jobs, realm) = bake_state(&dir, fake_impost(&dir, &body), 3).await;
        assert_eq!(status_of(&state).await["bake_enabled"], true);
        assert_eq!(
            get_zip_in(&state, &key, Some(&realm), HeaderMap::new())
                .await
                .status(),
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
            bake_rows::MemoryBakeRows::shared(),
        )
        .await
        .unwrap();
        let response = get_zip_in(&fresh, &key, Some(&realm), HeaderMap::new()).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["x-bvi-source"], "store");

        let poison_dir = tempdir("imp-bake-poison");
        let (poisoned, _jobs, poisoned_realm) =
            bake_state(&poison_dir, fake_impost(&poison_dir, "exit 1"), 1).await;
        let tile_key = ImposterKey::new(1, 0, 6, 8, k(9)).unwrap();
        assert_eq!(
            get_zip_in(
                &poisoned,
                &tile_key,
                Some(&poisoned_realm),
                HeaderMap::new()
            )
            .await
            .status(),
            StatusCode::NOT_FOUND
        );
        assert!(
            crate::shared::test_wait::until(async || {
                poisoned.quarantine.is_quarantined(&tile_key)
            })
            .await,
            "the failing tile was never quarantined"
        );
        let status = status_of(&poisoned).await;
        assert_eq!(status["quarantine"][0]["key"], tile_key.rel(), "{status}");
        get_zip_in(
            &poisoned,
            &tile_key,
            Some(&poisoned_realm),
            HeaderMap::new(),
        )
        .await;
        assert_eq!(
            poisoned.bake_queue().await.0,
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
        let key = ImposterKey::new(1, 0, 4, 2, k(555)).unwrap();
        let fixture = dir.0.join("4,2.000000000000022b000000000000022b.zip");
        std::fs::write(&fixture, zips::test_zip_bytes(4, 2, k(555))).unwrap();
        let body = format!(
            "out=\"\"\nwhile [ $# -gt 0 ]; do\n  if [ \"$1\" = \"--zip-output\" ]; then out=\"$2\"; fi\n  shift\ndone\nmkdir -p \"$out/imposters/v1/0\"\ncp '{}' \"$out/imposters/v1/0/\"",
            fixture.display()
        );
        let (baker, _jobs, realm) = bake_state(&dir, fake_impost(&dir, &body), 3).await;
        let replica = State::new(
            baker.settings.clone(),
            crate::http::Outbound::for_tests(),
            ledger_for(&dir),
            bake_rows::MemoryBakeRows::shared(),
        )
        .await
        .unwrap();
        let replica_jobs = Jobs::new().with_fleet_jobs(false);
        replica.spawn_jobs(&replica_jobs);
        assert_eq!(status_of(&replica).await["bake_enabled"], true);
        assert_eq!(
            get_zip_in(&replica, &key, Some(&realm), HeaderMap::new())
                .await
                .status(),
            StatusCode::NOT_FOUND
        );
        let landed = baker.store.as_ref().unwrap().path(&key.rel()).unwrap();
        assert!(
            crate::shared::test_wait::until(async || landed.exists()).await,
            "the replica's miss was baked"
        );
        let response = get_zip_in(&replica, &key, Some(&realm), HeaderMap::new()).await;
        assert_eq!(response.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn if_none_match_on_the_crc_etag_short_circuits() {
        let dir = tempdir("imp-etag");
        let state = state_with(&dir).await;
        let key = ImposterKey::new(1, 0, 2, 100, k(777)).unwrap();
        let tag = format!("\"{}\"", key.hex());
        let other_tag = format!("\"{:032x}\"", k(778));

        let mut headers = HeaderMap::new();
        headers.insert(header::IF_NONE_MATCH, HeaderValue::from_str(&tag).unwrap());
        let response = get_zip_with(&state, &key, headers).await;
        assert_eq!(response.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(response.headers()[header::ETAG], tag.as_str());

        let mut headers = HeaderMap::new();
        headers.insert(
            header::IF_NONE_MATCH,
            HeaderValue::from_str(&format!("W/{other_tag}, {tag}")).unwrap(),
        );
        assert_eq!(
            get_zip_with(&state, &key, headers).await.status(),
            StatusCode::NOT_MODIFIED
        );

        let star = || {
            let mut headers = HeaderMap::new();
            headers.insert(header::IF_NONE_MATCH, HeaderValue::from_static("*"));
            headers
        };
        assert_eq!(
            get_zip_with(&state, &key, star()).await.status(),
            StatusCode::NOT_FOUND,
            "`*` matches no absent tile"
        );

        put_zip(&state, &key);
        assert_eq!(
            get_zip_with(&state, &key, star()).await.status(),
            StatusCode::NOT_MODIFIED,
            "`*` matches a stored tile"
        );
        let mut headers = HeaderMap::new();
        headers.insert(
            header::IF_NONE_MATCH,
            HeaderValue::from_str(&other_tag).unwrap(),
        );
        let response = get_zip_with(&state, &key, headers).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::ETAG], tag.as_str());
        assert_eq!(response.headers()["x-bvi-source"], "store");
        assert_eq!(response.headers()[header::CONTENT_TYPE], "application/zip");
    }

    #[test]
    fn strict_bake_refuses_implicit_work_or_display_wrapper() {
        let raw = || RawSettings {
            bake: RawBakeSettings {
                enabled: true,
                confine: Some(vec![]),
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
        };
        // The engine's vector is not level-aligned, so the key is built directly.
        let key = ImposterKey {
            version: 1,
            tile: key::TileKey {
                level: 3,
                x: -29,
                y: 55,
            },
            key: 0x1234_5678_9abc_def0_0fed_cba9_8765_4321,
        };
        assert_eq!(
            upstream_zip_url(&up, &key),
            "https://bevy-imposters.dclregenesislabs.xyz/imposters/v1/3/-29,55.123456789abcdef00fedcba987654321.zip"
        );
    }

    /// A tile the store lacks is read through from the upstream under its
    /// fixed realm key, checked, landed and then served from the store; an
    /// upstream 404 stays a 404, a bad upstream answers 502, a tile outside
    /// the bake bounds is never fetched, and a zip that fails the check (a
    /// spec naming another crc, no spec member) answers 502, is never kept
    /// and is fetched again by the next request.
    #[tokio::test]
    async fn a_miss_reads_through_the_upstream() {
        let dir = tempdir("imp-upstream");
        let key = ImposterKey::new(1, 0, 2, 4, k(777)).unwrap();
        let absent = ImposterKey::new(1, 0, 6, 8, k(9)).unwrap();
        let broken = ImposterKey::new(1, 0, 10, 12, k(5)).unwrap();
        let outside = ImposterKey::new(1, 0, 500, 0, k(11)).unwrap();
        let forged = ImposterKey::new(1, 0, 14, 16, k(13)).unwrap();
        let specless = ImposterKey::new(1, 0, 18, 20, k(17)).unwrap();
        let zip = zips::test_zip_bytes(2, 4, k(777));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counted = hits.clone();
        let upstream = Router::new().route(
            "/imposters/{version}/{level}/{file}",
            get(
                move |Path((version, _, file)): Path<(String, String, String)>| {
                    let zip = zip.clone();
                    let counted = counted.clone();
                    async move {
                        counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        // the same layout: no realm
                        assert_eq!(version, "v1");
                        match file.as_str() {
                            "2,4.00000000000003090000000000000309.zip" => (StatusCode::OK, zip),
                            "10,12.00000000000000050000000000000005.zip" => {
                                (StatusCode::INTERNAL_SERVER_ERROR, Vec::new())
                            }
                            // a zip whose spec names another crc than the key's
                            "14,16.000000000000000d000000000000000d.zip" => {
                                (StatusCode::OK, zips::test_zip_bytes(14, 16, k(99)))
                            }
                            "18,20.00000000000000110000000000000011.zip" => (
                                StatusCode::OK,
                                zips::stored_zip_bytes(&[("18,20.boimp".to_string(), vec![1; 8])])
                                    .unwrap(),
                            ),
                            _ => (StatusCode::NOT_FOUND, Vec::new()),
                        }
                    }
                },
            ),
        );
        tokio::spawn(async move { axum::serve(listener, upstream).await });
        let mut settings = Settings::for_tests(dir.0.join("root"));
        settings.upstream = Some(Upstream { base });
        std::fs::create_dir_all(&settings.store_root).unwrap();
        let state = State::new(
            settings,
            crate::http::Outbound::for_tests(),
            ledger_for(&dir),
            bake_rows::MemoryBakeRows::shared(),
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

        for rejected in [forged, specless] {
            for _ in 0..2 {
                let before = hits.load(std::sync::atomic::Ordering::SeqCst);
                assert_eq!(
                    get_zip_with(&state, &rejected, HeaderMap::new())
                        .await
                        .status(),
                    StatusCode::BAD_GATEWAY,
                    "{}",
                    rejected.rel()
                );
                assert_eq!(
                    hits.load(std::sync::atomic::Ordering::SeqCst),
                    before + 1,
                    "a rejected zip is not remembered"
                );
            }
            state.supply.landed().await;
            assert!(
                !state
                    .store
                    .as_ref()
                    .unwrap()
                    .path(&rejected.rel())
                    .unwrap()
                    .exists()
            );
        }
    }

    /// A local upstream answering every zip with `zip`, counting its hits.
    async fn upstream_serving(zip: Vec<u8>) -> (String, Arc<std::sync::atomic::AtomicUsize>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counted = hits.clone();
        let upstream = Router::new().route(
            "/imposters/{version}/{level}/{file}",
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

    async fn shared_pod(dir: &TempDir, base: String, ledger: Arc<dyn Ledger>) -> Shared {
        let shared = dir.0.join("shared");
        std::fs::create_dir_all(&shared).unwrap();
        let mut settings = Settings::for_tests(dir.0.join("local"));
        settings.publication_dir = Some(shared);
        settings.upstream = Some(Upstream { base });
        State::new(
            settings,
            crate::http::Outbound::for_tests(),
            ledger,
            bake_rows::MemoryBakeRows::shared(),
        )
        .await
        .unwrap()
    }

    /// With publications, an upstream miss is published under its key and
    /// kept nowhere on the pod; the next request, of any realm, and a
    /// replacement pod read the publication.
    #[tokio::test]
    async fn an_upstream_miss_is_published_not_kept_locally() {
        let dir = tempdir("imp-upstream-shared");
        let realm = "https://realm-a.example.test/main";
        let enc = key::realm_dir_of(realm).unwrap();
        let key = ImposterKey::new(1, 0, 2, 4, k(777)).unwrap();
        let (base, hits) = upstream_serving(realm_zip(2, 4, 777, 1)).await;
        let pod = shared_pod(&dir, base.clone(), ledger_for(&dir)).await;
        assert!(pod.store.is_none());

        let (status, source, body) =
            body_of(get_in_realm(&pod, &enc, 0, key.zip_name()).await).await;
        assert_eq!((status, source.as_deref()), (StatusCode::OK, Some("cdn")));
        assert_eq!(body, realm_zip(2, 4, 777, 1));
        pod.supply.landed().await;
        assert!(pod.published.as_ref().unwrap().contains(&key.rel()));
        assert!(
            !dir.0.join("local").exists(),
            "nothing is written to the local store root"
        );

        let (status, source, _) = body_of(get_in_realm(&pod, &enc, 0, key.zip_name()).await).await;
        assert_eq!(
            (status, source.as_deref()),
            (StatusCode::OK, Some("published"))
        );
        let elsewhere = key::realm_dir_of("https://worlds.example.test/world/a.dcl.eth").unwrap();
        let (status, source, _) =
            body_of(get_in_realm(&pod, &elsewhere, 0, key.zip_name()).await).await;
        assert_eq!(
            (status, source.as_deref()),
            (StatusCode::OK, Some("published")),
            "another realm with the same scenes reads the same archive"
        );
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 1);

        drop(pod);
        let replacement = shared_pod(&dir, base, ledger_for(&dir)).await;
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
        let key = ImposterKey::new(1, 0, 2, 4, k(777)).unwrap();
        let rel = key.rel();
        let good = realm_zip(2, 4, 777, 1);
        let (base, hits) = upstream_serving(good.clone()).await;
        let pod = shared_pod(&dir, base, ledger_for(&dir)).await;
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
        let key = ImposterKey::new(1, 0, 2, 4, k(777)).unwrap();
        let (base, hits) = upstream_serving(realm_zip(2, 4, 777, 1)).await;
        let pod = shared_pod(&dir, base, Arc::new(crate::publication::DownLedger)).await;
        for round in 1..=2 {
            let (status, source, body) =
                body_of(get_in_realm(&pod, &enc, 0, key.zip_name()).await).await;
            assert_eq!((status, source.as_deref()), (StatusCode::OK, Some("cdn")));
            assert_eq!(body, realm_zip(2, 4, 777, 1));
            pod.supply.landed().await;
            assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), round);
        }
        assert!(!pod.published.as_ref().unwrap().contains(&key.rel()));
        assert!(!dir.0.join("local").exists());
    }

    #[tokio::test]
    async fn the_store_alone_answers() {
        let dir = tempdir("imp-store");
        let state = state_with(&dir).await;
        let key = ImposterKey::new(1, 1, 2, -4, k(9)).unwrap();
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
    fn settings_resolve_defaults_and_the_bake() {
        let s = Settings::resolve(RawSettings::default()).unwrap();
        assert_eq!(s.store_root, PathBuf::from(DEFAULT_STORE_ROOT));
        assert_eq!(s.store_max_bytes, DEFAULT_STORE_MAX_BYTES);
        assert!(s.bake.is_none());
        let enabled = || RawSettings {
            realms: table(MAIN),
            bake: RawBakeSettings {
                enabled: true,
                ..Default::default()
            },
            ..Default::default()
        };
        let bake = Settings::resolve(enabled()).unwrap().bake.unwrap();
        assert_eq!(bake.bin, "impost");
        assert_eq!(bake.queue_depth, 1);
        assert_eq!(bake.imposter_source, "", "no PUBLIC_URL: bake every tile");
        let mut public = enabled();
        public.public_url = Some("https://play.example.test/".into());
        let bake = Settings::resolve(public).unwrap().bake.unwrap();
        assert_eq!(
            bake.imposter_source, "https://play.example.test/bvimposters",
            "the renderer downloads what this node holds"
        );
    }

    /// The realm table is checked at startup: an invalid one is refused,
    /// with or without publications, and an empty one starts. The implicit
    /// spellings make `main`. A miss bakes from the address its request
    /// named, when that is a URL of a realm in the table.
    #[test]
    fn the_realm_table_is_checked_at_startup() {
        let play: &[(&str, &[&str])] = &[("main", &["https://play.example.test"])];
        let raw = |realms: &[(&str, &[&str])], baking: bool| RawSettings {
            publication_dir: Some(PathBuf::from("/srv/imposters")),
            bake_dir: Some(PathBuf::from("/srv/bakes")),
            realms: table(realms),
            bake: RawBakeSettings {
                enabled: baking,
                ..Default::default()
            },
            ..Default::default()
        };
        let realms = Settings::resolve(raw(play, true))
            .unwrap()
            .realm_table()
            .unwrap();
        assert_eq!(
            realms.resolve("https://play.example.test/about"),
            Some("main")
        );
        assert_eq!(
            realms
                .bake_address("HTTPS://Play.Example.Test:443/about")
                .as_deref(),
            Some("https://play.example.test"),
            "a miss bakes from the address it named"
        );
        assert_eq!(realms.bake_address("main"), None, "a name is no address");
        assert_eq!(realms.bake_address("https://other.example.test"), None);
        assert!(Settings::resolve(raw(play, false)).is_ok());
        assert!(
            Settings::resolve(raw(&[], true)).is_ok(),
            "an empty table only warns"
        );
        let err = Settings::resolve(raw(&[("Main", &["a.test"])], false)).unwrap_err();
        assert!(format!("{err:#}").contains("BVIMPOSTERS_REALMS"), "{err:#}");

        let mut public = raw(&[], true);
        public.public_url = Some("https://play.example.test/".into());
        let realms = Settings::resolve(public).unwrap().realm_table().unwrap();
        assert_eq!(
            realms.resolve("https://play.example.test/about"),
            Some("main")
        );
        let mut upstream = raw(&[], true);
        upstream.upstream_url = Some("https://imposters.example.test".into());
        let realms = Settings::resolve(upstream).unwrap().realm_table().unwrap();
        assert_eq!(
            realms.bake_address("https://realm-provider-ea.decentraland.org/main/about"),
            None,
            "an upstream lists no realm"
        );

        let mut local = raw(&[("Main", &["a.test"])], false);
        local.publication_dir = None;
        let err = Settings::resolve(local).unwrap_err();
        assert!(format!("{err:#}").contains("BVIMPOSTERS_REALMS"), "{err:#}");
    }

    /// An archive of `x`,`y` keyed by [`k`]`(n)`, its bodies filled with `fill`.
    fn realm_zip(x: i32, y: i32, n: u64, fill: u8) -> Vec<u8> {
        zips::stored_zip_bytes(&[
            (format!("{x},{y}-spec.json"), zips::test_spec(1, k(n))),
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

    /// A request of `v1/{level}/{file}` naming the realm whose directory
    /// name is `realm` (percent-encoded).
    async fn get_in_realm(state: &Shared, realm: &str, level: u8, file: String) -> Response {
        let realm = urlencoding::decode(realm).unwrap().into_owned();
        imposter(
            AxState(state.clone()),
            Path(("v1".to_string(), level.to_string(), file)),
            Query(RealmQuery { realm: Some(realm) }),
            HeaderMap::new(),
        )
        .await
    }

    fn test_bake() -> bake::BakeConfig {
        bake::BakeConfig {
            confined: None,
            wrapper: String::new(),
            bin: "impost".to_string(),
            imposter_source: String::new(),
            timeout: Duration::from_secs(30),
            queue_depth: 8,
            poll: bake::POLL,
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
        settings.realms = table(&[("a", &["https://realm-a.example.test"])]);
        let pod = State::new(
            settings,
            crate::http::Outbound::for_tests(),
            ledger_for(&dir),
            bake_rows::MemoryBakeRows::shared(),
        )
        .await
        .unwrap();
        let published = pod.published.clone().unwrap();
        let enc = key::realm_dir_of("https://realm-a.example.test").unwrap();
        let key = ImposterKey::new(1, 0, 2, 4, k(777)).unwrap();
        let rel = key.rel();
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
        settings.realms = table(&[("a", &["https://realm-a.example.test"])]);
        let pod = State::new(
            settings,
            crate::http::Outbound::for_tests(),
            ledger_for(&dir),
            bake_rows::MemoryBakeRows::shared(),
        )
        .await
        .unwrap();
        let published = pod.published.clone().unwrap();
        let enc = key::realm_dir_of("https://realm-a.example.test").unwrap();
        let key = ImposterKey::new(1, 0, 2, 4, k(777)).unwrap();
        let rel = key.rel();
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

    /// With publications on, an upstream zip that fails the check answers
    /// 502, publishes nothing, is fetched again by the next request and
    /// queues a bake of the realm it named.
    #[tokio::test]
    async fn a_rejected_upstream_archive_answers_502_and_queues_a_bake() {
        let dir = tempdir("imp-upstream-rejected");
        let realm = "https://realm-a.example.test/main";
        let enc = key::realm_dir_of(realm).unwrap();
        let key = ImposterKey::new(1, 0, 2, 4, k(777)).unwrap();
        let (base, hits) = upstream_serving(realm_zip(2, 4, 778, 1)).await;
        let shared = dir.0.join("shared");
        std::fs::create_dir_all(&shared).unwrap();
        let mut settings = Settings::for_tests(dir.0.join("local"));
        settings.publication_dir = Some(shared);
        settings.bake_dir = Some(dir.0.join("bakes"));
        settings.upstream = Some(Upstream { base });
        settings.realms = vec![("main".to_string(), vec![realm.to_string()])];
        settings.bake = Some(test_bake());
        settings.bake_queue_depth = 8;
        let pod = State::new(
            settings,
            crate::http::Outbound::for_tests(),
            ledger_for(&dir),
            bake_rows::MemoryBakeRows::shared(),
        )
        .await
        .unwrap();
        for round in 1..=2 {
            let (status, _, _) = body_of(get_in_realm(&pod, &enc, 0, key.zip_name()).await).await;
            assert_eq!(status, StatusCode::BAD_GATEWAY);
            pod.supply.landed().await;
            assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), round);
        }
        assert!(!pod.published.as_ref().unwrap().contains(&key.rel()));
        assert_eq!(pod.bake_queue().await.0, vec![key.tile]);
    }

    /// An upstream archive that differs from the bytes the ledger records
    /// for the upstream realm's key is not served: the published archive
    /// is, and stays published.
    #[tokio::test]
    async fn a_conflicting_upstream_archive_serves_the_published_copy() {
        let dir = tempdir("imp-upstream-conflict");
        let realm = "https://realm-a.example.test/main";
        let enc = key::realm_dir_of(realm).unwrap();
        let key = ImposterKey::new(1, 0, 2, 4, k(777)).unwrap();
        let rel = key.rel();
        let (kept, fetched) = (realm_zip(2, 4, 777, 1), realm_zip(2, 4, 777, 2));
        let shared = dir.0.join("shared");
        std::fs::create_dir_all(&shared).unwrap();
        // Another replica publishes the key between this pod's read of its
        // publication and the upstream's answer.
        let other = PublishedStore::open(shared.clone(), IMPOSTERS, ledger_for(&dir)).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let upstream = Router::new().route(
            "/imposters/{version}/{level}/{file}",
            get({
                let (other, rel, kept, fetched) =
                    (other.clone(), rel.clone(), kept.clone(), fetched.clone());
                move || {
                    let (other, rel, kept, fetched) =
                        (other.clone(), rel.clone(), kept.clone(), fetched.clone());
                    async move {
                        if !other.contains(&rel) {
                            other.publish(&rel, kept.into()).await.unwrap();
                        }
                        (StatusCode::OK, fetched)
                    }
                }
            }),
        );
        tokio::spawn(async move { axum::serve(listener, upstream).await });
        let pod = shared_pod(&dir, base, ledger_for(&dir)).await;

        let (status, source, body) =
            body_of(get_in_realm(&pod, &enc, 0, key.zip_name()).await).await;
        assert_eq!(
            (status, source.as_deref()),
            (StatusCode::OK, Some("published"))
        );
        assert_eq!(body, kept);
        pod.supply.landed().await;
        let published = pod.published.as_ref().unwrap();
        assert_eq!(published.read(&rel).await.unwrap().unwrap(), kept);
        assert_eq!(
            published.recorded(&rel).await.unwrap(),
            Some(Record::of(&kept))
        );
    }

    /// The fetched archive is served as is when the key has no row or its
    /// row records these very bytes.
    #[tokio::test]
    async fn an_upstream_archive_matching_its_row_is_served_as_fetched() {
        let dir = tempdir("imp-upstream-match");
        let key = ImposterKey::new(1, 0, 2, 4, k(777)).unwrap();
        let zip = realm_zip(2, 4, 777, 1);
        let pod = shared_pod(&dir, "http://127.0.0.1:9".into(), ledger_for(&dir)).await;
        assert_eq!(
            prefer_published(&pod, &key, zip.clone()).await.unwrap(),
            (zip.clone(), false),
            "no row"
        );
        let published = pod.published.as_ref().unwrap();
        published
            .publish(&key.rel(), zip.clone().into())
            .await
            .unwrap();
        assert_eq!(
            prefer_published(&pod, &key, zip.clone()).await.unwrap(),
            (zip, false),
            "the row records these bytes"
        );
    }

    /// With publications on, a miss queues a bake when its request names a
    /// realm of the table by a URL, in any form of a configured spelling,
    /// and the bake loads that URL. A realm's bare name, an address the table
    /// does not list (the renderer's own included), an unknown realm and no
    /// realm queue none.
    #[tokio::test]
    async fn a_miss_of_a_listed_realm_queues_a_bake() {
        let dir = tempdir("imp-bake-gate");
        let pod = table_pod(
            &dir,
            &[
                ("main", &["https://play.example.test"]),
                ("other", &["https://other.example.test"]),
            ],
            |settings| {
                settings.bake_dir = Some(dir.0.join("bakes"));
                settings.bake = Some(test_bake());
                settings.bake_queue_depth = 8;
            },
        )
        .await;
        let queue = async || {
            let mut tiles = pod.bake_queue().await.0;
            tiles.sort();
            tiles
        };
        let mut queued = Vec::new();
        for (x, request) in [
            (0, "https://play.example.test/about"),
            (1, "https://play.example.test/"),
            (2, "HTTPS://Play.Example.TEST:443"),
            (3, "https://other.example.test/about"),
        ] {
            let key = ImposterKey::new(1, 0, x, 0, k(9)).unwrap();
            let enc = key::realm_dir_of(request).unwrap();
            let (status, _, _) = body_of(get_in_realm(&pod, &enc, 0, key.zip_name()).await).await;
            assert_eq!(status, StatusCode::NOT_FOUND);
            queued.push(key.tile);
            assert_eq!(queue().await, queued, "{request}");
        }
        for request in [
            "main",
            "other",
            "http://127.0.0.1:5210/about",
            "https://unknown.example.test/about",
        ] {
            let key = ImposterKey::new(1, 0, 4, 0, k(9)).unwrap();
            let enc = key::realm_dir_of(request).unwrap();
            let (status, _, _) = body_of(get_in_realm(&pod, &enc, 0, key.zip_name()).await).await;
            assert_eq!(status, StatusCode::NOT_FOUND);
            assert_eq!(queue().await, queued, "{request} queues none");
        }
        let key = ImposterKey::new(1, 0, 5, 0, k(9)).unwrap();
        let response = get_zip_in(&pod, &key, None, HeaderMap::new()).await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            queue().await,
            queued,
            "a request naming no realm queues none"
        );
    }

    #[tokio::test]
    async fn a_stalled_realm_leaves_bake_checks_for_other_realms() {
        let dir = tempdir("imp-stalled-realm");
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let slow = format!("http://{}", listener.local_addr().unwrap());
        let (healthy, _) = scenes::tests::serve(scenes::tests::Realm {
            scenes: vec![("a", vec!["2,4"])],
            lists: true,
            ..Default::default()
        })
        .await;
        let pod = table_pod(
            &dir,
            &[("main", &[slow.as_str()]), ("other", &[healthy.as_str()])],
            |settings| {
                settings.bake_dir = Some(dir.0.join("bakes"));
                settings.bake = Some(test_bake());
            },
        )
        .await;
        pod.scenes
            .any_key
            .store(false, std::sync::atomic::Ordering::Relaxed);
        let real = ImposterKey::new(1, 0, 2, 4, dcl_imposter_tiles::scene_key("a")).unwrap();
        for n in 1..=KEY_CHECKS_IN_FLIGHT {
            pod.maybe_enqueue_bake_for(
                Some(&slow),
                ImposterKey {
                    key: k(u64::try_from(n).unwrap()),
                    ..real
                },
            );
        }
        // Admission happens before spawning. The listener never answers.
        pod.maybe_enqueue_bake_for(Some(&healthy), real);
        assert_eq!(pod.key_checks.available_permits(), KEY_CHECKS_IN_FLIGHT - 3);
        let (connection, _) = tokio::time::timeout(Duration::from_secs(5), listener.accept())
            .await
            .unwrap()
            .unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            while pod.key_checks.available_permits() != KEY_CHECKS_IN_FLIGHT - 2 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        drop(connection);
        drop(listener);
        assert_eq!(pod.bake_queue().await.0, vec![real.tile]);
    }

    /// A key the realm's scenes don't give its tile queues nothing, nor does
    /// the one they give in a version this build's renderer does not write; and
    /// neither keeps the tile from its archive.
    #[tokio::test]
    async fn a_miss_of_a_key_the_realm_does_not_give_queues_no_bake() {
        for publications in [true, false] {
            let dir = tempdir("imp-bake-forged");
            let (server, _) = scenes::tests::serve(scenes::tests::Realm {
                scenes: vec![("a", vec!["2,4"])],
                lists: true,
                ..Default::default()
            })
            .await;
            let pod = table_pod(&dir, &[("main", &[server.as_str()])], |settings| {
                settings.bake = Some(test_bake());
                if publications {
                    settings.bake_dir = Some(dir.0.join("bakes"));
                } else {
                    settings.publication_dir = None;
                    std::fs::create_dir_all(&settings.store_root).unwrap();
                }
            })
            .await;
            pod.scenes
                .any_key
                .store(false, std::sync::atomic::Ordering::Relaxed);
            let real = ImposterKey::new(1, 0, 2, 4, dcl_imposter_tiles::scene_key("a")).unwrap();
            let forged = ImposterKey { key: k(9), ..real };
            let elsewhere = ImposterKey::new(1, 0, 3, 4, real.key).unwrap();
            let newer = ImposterKey {
                version: BAKE_VERSION + 1,
                ..real
            };
            for (asked, queued) in [
                (forged, vec![]),
                (elsewhere, vec![]),
                (newer, vec![]),
                (real, vec![real.tile]),
                (newer, vec![real.tile]),
            ] {
                let response = get_zip_in(&pod, &asked, Some(&server), HeaderMap::new()).await;
                assert_eq!(response.status(), StatusCode::NOT_FOUND);
                assert_eq!(pod.bake_queue().await.0, queued, "{}", asked.rel());
            }
        }
    }

    /// A published tile whose archive cannot be read answers 503, and queues
    /// no bake: the tile may be published.
    /// One fault is retried within the read.
    #[tokio::test]
    async fn an_unreadable_published_tile_answers_503_and_queues_no_bake() {
        use std::sync::atomic::Ordering::SeqCst;
        let dir = tempdir("imp-unreadable");
        let pod = table_pod(
            &dir,
            &[("main", &["https://play.example.test"])],
            |settings| {
                settings.bake_dir = Some(dir.0.join("bakes"));
                settings.bake = Some(test_bake());
                settings.bake_queue_depth = 8;
            },
        )
        .await;
        let key = ImposterKey::new(1, 0, 2, 4, k(777)).unwrap();
        let zip = realm_zip(2, 4, 777, 1);
        let published = pod.published.as_ref().unwrap();
        published
            .publish(&key.rel(), zip.clone().into())
            .await
            .unwrap();

        published.faults().read_fails.store(usize::MAX, SeqCst);
        for file in [key.zip_name()] {
            let response = get_in_realm(&pod, "https://play.example.test", 0, file.clone()).await;
            assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
            let (status, _, _) = body_of(response).await;
            assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{file}");
        }
        assert!(pod.bake_queue().await.0.is_empty());

        published.faults().read_fails.store(1, SeqCst);
        let (status, source, body) =
            body_of(get_in_realm(&pod, "https://play.example.test", 0, key.zip_name()).await).await;
        assert_eq!(
            (status, source.as_deref()),
            (StatusCode::OK, Some("published"))
        );
        assert_eq!(body, zip);

        // The rig queues a real miss.
        let missing = ImposterKey::new(1, 0, 3, 4, k(777)).unwrap();
        let (status, _, _) =
            body_of(get_in_realm(&pod, "https://play.example.test", 0, missing.zip_name()).await)
                .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(pod.bake_queue().await.0, vec![missing.tile]);
    }

    /// An upstream archive that differs from the recorded bytes is not served
    /// while the published archive cannot be read: the answer is 503, and
    /// the fetched archive is not remembered.
    #[tokio::test]
    async fn a_conflicting_upstream_archive_never_stands_in_for_an_unreadable_publication() {
        use std::sync::atomic::Ordering::SeqCst;
        let dir = tempdir("imp-upstream-conflict-unreadable");
        let realm = "https://realm-a.example.test/main";
        let enc = key::realm_dir_of(realm).unwrap();
        let key = ImposterKey::new(1, 0, 2, 4, k(777)).unwrap();
        let rel = key.rel();
        let (kept, fetched) = (realm_zip(2, 4, 777, 1), realm_zip(2, 4, 777, 2));
        let (base, _) = upstream_serving(fetched.clone()).await;
        let pod = shared_pod(&dir, base, ledger_for(&dir)).await;
        let published = pod.published.as_ref().unwrap();
        published.publish(&rel, kept.clone().into()).await.unwrap();

        published.faults().read_fails.store(usize::MAX, SeqCst);
        let err = prefer_published(&pod, &key, fetched).await.unwrap_err();
        assert!(err.is::<crate::publication::Unreadable>(), "{err:#}");
        let response = get_in_realm(&pod, &enc, 0, key.zip_name()).await;
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        let (status, _, _) = body_of(response).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        pod.supply.landed().await;

        published.faults().read_fails.store(0, SeqCst);
        let (status, source, body) =
            body_of(get_in_realm(&pod, &enc, 0, key.zip_name()).await).await;
        assert_eq!(
            (status, source.as_deref()),
            (StatusCode::OK, Some("published"))
        );
        assert_eq!(body, kept);
    }

    /// A replica that runs no baker asks for a bake of a miss of a realm of
    /// its table in the rows, and makes no local store or queue
    /// directory; its status shows the queue and no baker. With the rows
    /// down the miss is still a plain 404.
    #[tokio::test]
    async fn a_replica_without_a_baker_queues_its_misses_in_the_rows() {
        let dir = tempdir("imp-bake-gate-replica");
        let rows = bake_rows::MemoryBakeRows::shared();
        let shared = dir.0.join("shared");
        std::fs::create_dir_all(&shared).unwrap();
        let mut settings = Settings::for_tests(dir.0.join("local"));
        settings.publication_dir = Some(shared);
        settings.realms = vec![(
            "main".to_string(),
            vec!["https://play.example.test".to_string()],
        )];
        let pod = State::new(
            settings,
            crate::http::Outbound::for_tests(),
            ledger_for(&dir),
            rows.clone(),
        )
        .await
        .unwrap();
        assert!(matches!(&pod.bake, Some(Baker::Rows(rows)) if !rows.bakes()));
        let jobs = Jobs::new().with_fleet_jobs(false);
        let mut files = crate::jobs::file_maintenance::FileMaintenance::default();
        pod.register_file_maintenance(&mut files);
        pod.spawn_jobs(&jobs);
        files.spawn(&jobs);
        assert_eq!(jobs.report().len(), 1);
        assert_eq!(jobs.report()[0].name, "file-maintenance");
        let reports = jobs.file_maintenance_reports();
        let sweep = reports
            .iter()
            .find(|r| r.name == "imposters-bake-sweep")
            .unwrap();
        assert!(sweep.fleet_wide);
        assert_eq!(sweep.state, crate::jobs::JobState::Running);
        assert!(jobs.shutdown(Duration::from_secs(5)).await.is_empty());
        let key = ImposterKey::new(1, 0, 2, 4, k(777)).unwrap();
        let realm = "https://play.example.test";
        let (status, _, _) = body_of(get_in_realm(&pod, realm, 0, key.zip_name()).await).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(pod.bake_queue().await.0, vec![key.tile]);
        assert_eq!(rows.row(&key), Some((0, 0)));
        let status = status_of(&pod).await;
        assert_eq!(status["bake_enabled"], false, "{status}");
        assert_eq!(status["bake_queue"], json!(["0/2,4"]), "{status}");
        assert!(!dir.0.join("local").exists());

        rows.down.store(true, std::sync::atomic::Ordering::Relaxed);
        let other = ImposterKey::new(1, 0, 3, 5, k(778)).unwrap();
        let (status, _, _) = body_of(get_in_realm(&pod, realm, 0, other.zip_name()).await).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        rows.down.store(false, std::sync::atomic::Ordering::Relaxed);
        assert_eq!(pod.bake_queue().await.0, vec![key.tile]);
    }

    /// An archive's key names its bytes whatever realm asks, so a tag of
    /// the key answers 304 before any read, for any realm or none; `*`
    /// answers 304 only for an archive that exists.
    #[tokio::test]
    async fn the_keys_tag_answers_304_for_every_realm() {
        let dir = tempdir("imp-304-any-realm");
        let pod = table_pod(&dir, MAIN, |_| {}).await;
        let key = ImposterKey::new(1, 0, 2, 4, k(777)).unwrap();
        let absent = ImposterKey::new(1, 0, 2, 4, k(778)).unwrap();
        publish_verified(
            pod.published.as_ref().unwrap(),
            &key.rel(),
            &key,
            realm_zip(2, 4, 777, 7).into(),
        )
        .await
        .unwrap();
        let get = |realm: Option<&'static str>, key: ImposterKey, tag: String| {
            let pod = pod.clone();
            async move {
                let mut headers = HeaderMap::new();
                headers.insert(header::IF_NONE_MATCH, HeaderValue::from_str(&tag).unwrap());
                get_zip_in(&pod, &key, realm, headers).await.status()
            }
        };
        let tag = |key: &ImposterKey| format!("\"{}\"", key.hex());
        for realm in [
            Some(REALM),
            Some("https://unknown.example.test/about"),
            None,
        ] {
            assert_eq!(get(realm, key, tag(&key)).await, StatusCode::NOT_MODIFIED);
            assert_eq!(get(realm, key, "*".into()).await, StatusCode::NOT_MODIFIED);
            assert_eq!(
                get(realm, absent, tag(&absent)).await,
                StatusCode::NOT_MODIFIED
            );
            assert_eq!(get(realm, absent, "*".into()).await, StatusCode::NOT_FOUND);
        }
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
        let err = Settings::resolve(baking).unwrap_err();
        assert!(format!("{err:#}").contains("IMPOSTER_BAKES_DIR"), "{err:#}");
        assert!(
            Settings::resolve(raw("/shared/imposters", Some("/shared/imposters/bakes"))).is_err()
        );
        assert!(Settings::resolve(raw("relative", None)).is_err());
    }
}
