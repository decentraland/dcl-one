//! The satellite map's photo tiles as JPEG, `GET /satellite-maps/sections/{sx},{sy}/{version}/{level}/{x},{y}.jpg`,
//! and the capture versions they are served at, `GET /satellite-maps/manifest.json`.
//!
//! The Bevy capture worker publishes versioned JPEG files under `SATELLITE_MAPS_PUBLISHED_DIR`. Its manifest overlays
//! the upstream sections. Previous local versions remain readable during a rollout or rollback. For an upstream
//! section available as Basis Universal KTX2 (`SatelliteMaps/...ktx2` on the abgen CDN), this route reads and converts
//! it with `dcl_satellite_tiles`, the code the engine runs. The JPEG is kept in a bounded file cache of its own,
//! `<AB_CDN_CACHE_DIR>/satellite-maps` with the `SATELLITE_MAPS_CACHE_MAX_BYTES` budget, so tiles never evict asset
//! bundles.
//!
//! - **Versions.** A tile is read upstream only at the version the upstream manifest names for its section. The
//!   manifest is re-read every five minutes, and at most every 30 seconds when a request names a version it lacks. So
//!   tile requests can discover a new capture before the five-minute refresh. `manifest.json` answers
//!   the versions this node serves.
//! - **Caching.** A tile's path carries its capture version, so a tile never changes: it is served with a year-long
//!   immutable cache policy. An upstream 404 or 403 is remembered for a minute and answers 404. An upstream failure, a
//!   tile that is not a single-level Basis KTX2, or a failed conversion answers 502, and nothing is cached.
//! - **Cancellation.** A miss's read, conversion and landing run in a task of their own. A request the client drops, as
//!   map panning does all the time, still leaves its tile in the cache.
//! - **Base chunks.** `GET /satellite-maps/base/{version}/{col},{row}.jpg` is the map's base layer: the 64 chunks of the
//!   8 by 8 grid as light JPEGs, drawn under the tiles at every zoom. The upstream publishes them as they are at
//!   `base/{version}/{col},{row}.jpg` and names the set's version in its manifest (`"base"`). They are read through
//!   like a tile, with no conversion, and a version the manifest does not name is never read. A manifest without
//!   `"base"` has no set, and clients keep their own source for the layer.
//! - **Pinned base set.** `SATELLITE_MAPS_BASE_SOURCE_URL` and `_VERSION` give the node a set of its own, read at a URL
//!   template and named by a version (a commit of the repository it reads). While the upstream manifest names no set,
//!   `manifest.json` advertises that version as `"base"` and the chunks are read through the same route and file
//!   cache. While the upstream manifest names a set, the pinned one is not read; when the held manifest names none
//!   again (a restart while the upstream is down), the pin serves again. Nothing the repository gets after the pin is
//!   read. A tile source must not name its set with the pin's version: both are kept under that version, and a chunk
//!   already kept is served before either source is asked.
//!
//! The mirror posture sets `SATELLITE_MAPS_UPSTREAM_URL` to the CDN's `dcl-dev/SatelliteMaps` prefix. When it is
//! blank, or the asset-bundle CDN is off (`AB_CDN_ENABLED`), only locally published sections are available.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::Duration;

use crate::shared::routing::get;
use anyhow::Context as _;
use axum::Router;
use axum::extract::{Path, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use dcl_satellite_tiles::{SECTIONS, Tile};
use tokio::io::AsyncReadExt;
use tokio::sync::{OwnedSemaphorePermit, Semaphore, broadcast};
use tokio::time::Instant;

use super::Shared;
use crate::filecache::{FileCache, Served, Source, Supply};

pub const DEFAULT_UPSTREAM: &str = "https://abgen-cdn.decentraland.org/dcl-dev/SatelliteMaps";
/// The tiles' file cache budget. A version has 87,360 tiles of a few hundred KB, so this holds the most viewed few
/// thousand.
pub const DEFAULT_CACHE_MAX_BYTES: u64 = 2_147_483_648;
/// Encoded tiles memoised in memory across requests (a 1024px JPEG is a few hundred KB).
const MEM_CACHE_BYTES: usize = 64 << 20;
/// A tile is 1024px square; its KTX2 is well under this.
const BODY_CAP: usize = 16 << 20;
/// A base chunk is a 512px JPEG of some tens of KB.
const BASE_CHUNK_CAP: usize = 2 << 20;
/// The manifest names 64 sections.
const MANIFEST_CAP: usize = 64 << 10;
const UPSTREAM_TIMEOUT: Duration = Duration::from_secs(30);
/// A manifest read holds back the misses that wait for it, so it gives up sooner than a tile read.
const MANIFEST_TIMEOUT: Duration = Duration::from_secs(10);
/// Upstream tile reads in flight at once.
const UPSTREAM_IN_FLIGHT: usize = 8;
/// Conversions running at once: each takes tens of milliseconds of one core and a few MB of memory.
const TRANSCODES_IN_FLIGHT: usize = 4;
/// How long a miss waits for an upstream or conversion slot before it answers 503.
const SLOT_WAIT: Duration = Duration::from_secs(10);
/// How long a manifest read is trusted.
const MANIFEST_TTL: Duration = Duration::from_secs(300);
/// The soonest the manifest is read again after a read, failed or not, for a version it lacks.
const MANIFEST_RECHECK: Duration = Duration::from_secs(30);
const IMMUTABLE: &str = "public, max-age=31536000, immutable";
/// An upstream miss is remembered for a minute.
const NOT_FOUND_CACHE: &str = "public, max-age=60";
const MANIFEST_CACHE: &str = "public, max-age=60";
const NO_STORE: &str = "no-store";

/// The tile queue is full or a miss waited too long for a slot.
#[derive(Debug)]
struct Busy;

impl std::fmt::Display for Busy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("satellite map tiles busy")
    }
}

impl std::error::Error for Busy {}

/// A tile at a version the manifest does not name for its section, or a base chunk at one it does not name for the set.
#[derive(Debug)]
struct NotCurrent;

impl std::fmt::Display for NotCurrent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("not the current capture")
    }
}

impl std::error::Error for NotCurrent {}

/// A KTX2 tile's JPEG, or why it has none.
type Transcoder = fn(&[u8]) -> Result<Vec<u8>, &'static str>;

/// Bound detached work across distinct keys as well as clients waiting on a hot tile.
const MAX_TILE_READS: usize = 128;
const MAX_TILE_CLIENTS: usize = 256;
type TileResult = Arc<anyhow::Result<Served>>;

pub struct Tiles {
    reads: parking_lot::Mutex<HashMap<String, broadcast::Sender<TileResult>>>,
    pub(super) supply: Supply<String>,
    versions: Versions,
    upstream_reads: Arc<Semaphore>,
    transcodes: Arc<Semaphore>,
    transcoder: Transcoder,
}

impl Tiles {
    pub(super) fn new(settings: &super::Settings) -> anyhow::Result<Self> {
        let supply = if !settings.ab_cdn_enabled || settings.sources.satellite_maps.is_empty() {
            Supply::memory(MEM_CACHE_BYTES)
        } else {
            let dir = settings.ab_cdn_cache_dir.join("satellite-maps");
            if let Some(root) = &settings.ab_cdn_publication_dir {
                anyhow::ensure!(
                    !crate::publication::overlapping(root, &dir),
                    "satellite map cache and ASSET_BUNDLES_DIR must not overlap"
                );
            }
            let store = Arc::new(FileCache::new(
                dir.clone(),
                settings.satellite_maps_cache_max_bytes,
            ));
            match store.init() {
                Ok(()) => Supply::new(store, MEM_CACHE_BYTES),
                // A node using shared publications may have no writable local cache.
                Err(error) if settings.ab_cdn_publication_dir.is_some() => {
                    tracing::warn!(%error, "keeping satellite map tiles in memory only");
                    Supply::memory(MEM_CACHE_BYTES)
                }
                Err(error) => {
                    return Err(error)
                        .with_context(|| format!("satellite map tile cache {}", dir.display()));
                }
            }
        };
        Ok(Self::with(
            supply,
            UPSTREAM_IN_FLIGHT,
            TRANSCODES_IN_FLIGHT,
            dcl_satellite_tiles::tile_jpeg,
        ))
    }

    fn with(
        supply: Supply<String>,
        reads: usize,
        transcodes: usize,
        transcoder: Transcoder,
    ) -> Self {
        Self {
            reads: Default::default(),
            supply,
            versions: Versions::default(),
            upstream_reads: Arc::new(Semaphore::new(reads)),
            transcodes: Arc::new(Semaphore::new(transcodes)),
            transcoder,
        }
    }

    /// Reads a tile's KTX2 with `read` under an upstream slot, then converts it under a conversion slot.
    ///
    /// - The conversion slot is taken before the upstream slot is let go. So a read body waits for a conversion only
    ///   while it holds an upstream slot: at most `UPSTREAM_IN_FLIGHT` bodies wait, and no new read starts meanwhile.
    /// - The conversion slot moves into the blocking task, so it stays taken until the conversion ends.
    async fn read_and_transcode<F, Fut>(&self, read: F) -> anyhow::Result<Option<Vec<u8>>>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = anyhow::Result<Option<Vec<u8>>>>,
    {
        let upstream = acquire(&self.upstream_reads, "upstream").await?;
        let Some(ktx2) = read().await? else {
            return Ok(None);
        };
        let transcode = acquire(&self.transcodes, "transcode").await?;
        drop(upstream);
        let transcoder = self.transcoder;
        let jpeg = tokio::task::spawn_blocking(move || {
            let _slot = transcode;
            transcoder(&ktx2)
        })
        .await
        .context("the transcode task failed")?
        .map_err(|e| anyhow::anyhow!(e))?;
        Ok(Some(jpeg))
    }
}

/// A slot of `limit`, or [`Busy`] when none frees within [`SLOT_WAIT`].
async fn acquire(limit: &Arc<Semaphore>, what: &str) -> anyhow::Result<OwnedSemaphorePermit> {
    let Ok(slot) = tokio::time::timeout(SLOT_WAIT, limit.clone().acquire_owned()).await else {
        return Err(Busy.into());
    };
    slot.with_context(|| format!("satellite map {what} limit closed"))
}

/// What an upstream manifest names: each section's capture version, and the version of the base chunk set when it has
/// one.
#[derive(Debug, Default, PartialEq, Eq)]
struct Document {
    sections: HashMap<(u32, u32), String>,
    base: Option<String>,
}

/// The upstream manifest as last read.
#[derive(Debug)]
struct Manifest {
    sections: HashMap<(u32, u32), String>,
    base: Option<String>,
    read_at: Instant,
}

impl Manifest {
    /// Whether `tile` is at its section's current version.
    fn names(&self, tile: &Tile) -> bool {
        self.sections.get(&(tile.sx, tile.sy)) == Some(&tile.version)
    }

    /// Whether `version` is the base chunk set's current version.
    fn names_base(&self, version: &str) -> bool {
        self.base.as_deref() == Some(version)
    }
}

/// The manifest, read once at a time and re-read as [`Versions::current`] says.
#[derive(Default)]
struct Versions {
    held: parking_lot::RwLock<Option<Arc<Manifest>>>,
    /// When the last read started, whatever its outcome.
    tried_at: parking_lot::Mutex<Option<Instant>>,
    reading: tokio::sync::Mutex<()>,
}

impl Versions {
    /// The manifest to judge `tile` by (any tile when `None`). It is read with `read` when none is held, or when the held
    /// one is older than [`MANIFEST_TTL`] or lacks `tile`'s version, and the last read started over [`MANIFEST_RECHECK`]
    /// ago. A failed read keeps the held manifest; with none held, the failure is the answer.
    async fn current<F, Fut>(&self, tile: Option<&Tile>, read: F) -> anyhow::Result<Arc<Manifest>>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = anyhow::Result<Document>>,
    {
        self.current_naming(|m| tile.is_none_or(|t| m.names(t)), read)
            .await
    }

    /// [`Self::current`] for the base chunk set at `version`.
    async fn current_base<F, Fut>(&self, version: &str, read: F) -> anyhow::Result<Arc<Manifest>>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = anyhow::Result<Document>>,
    {
        self.current_naming(|m| m.names_base(version), read).await
    }

    /// The manifest to judge a request by: the held one while it is fresh and `names` what the request asks for.
    async fn current_naming<N, F, Fut>(&self, names: N, read: F) -> anyhow::Result<Arc<Manifest>>
    where
        N: Fn(&Manifest) -> bool,
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = anyhow::Result<Document>>,
    {
        let settled = |held: &Option<Arc<Manifest>>| {
            held.as_ref()
                .filter(|m| m.read_at.elapsed() < MANIFEST_TTL && names(m))
                .cloned()
        };
        if let Some(manifest) = settled(&self.held.read()) {
            return Ok(manifest);
        }
        let _reading = self.reading.lock().await;
        // a read that finished while this one waited may have settled it
        let held = self.held.read().clone();
        if let Some(manifest) = settled(&held) {
            return Ok(manifest);
        }
        let recent = self
            .tried_at
            .lock()
            .is_some_and(|at| at.elapsed() < MANIFEST_RECHECK);
        if recent {
            return held.context("the satellite map manifest is unavailable");
        }
        // A cancelled read leaves the next caller free to try immediately.
        let started = Instant::now();
        let result = read().await;
        *self.tried_at.lock() = Some(started);
        match result {
            Ok(Document { sections, base }) => {
                let manifest = Arc::new(Manifest {
                    sections,
                    base,
                    read_at: Instant::now(),
                });
                *self.held.write() = Some(manifest.clone());
                Ok(manifest)
            }
            Err(e) => match held {
                Some(manifest) => {
                    tracing::warn!(error = %format!("{e:#}"), "satellite map manifest read failed, keeping the last one");
                    Ok(manifest)
                }
                None => Err(e),
            },
        }
    }
}

/// A manifest body, `{"sections": {"<sx>,<sy>": "<version>", ...}, "base": "<version>"}`. A section entry outside the 8
/// by 8 sections or with an unusable version is skipped; a body with no usable entry is refused. `"base"` is optional,
/// and one that is not a usable version is as if it were absent.
fn parse_manifest(body: &[u8]) -> anyhow::Result<Document> {
    #[derive(serde::Deserialize)]
    struct Wire {
        // each value is checked on its own, so one that is not a string skips only its entry
        sections: HashMap<String, serde_json::Value>,
        #[serde(default)]
        base: serde_json::Value,
    }
    let document: Wire = serde_json::from_slice(body).context("not a satellite map manifest")?;
    let base = match document.base {
        serde_json::Value::String(version) if dcl_satellite_tiles::is_version(&version) => {
            Some(version)
        }
        _ => None,
    };
    let section = |key: &str| -> Option<(u32, u32)> {
        let (sx, sy) = key.split_once(',')?;
        let (sx, sy) = (sx.parse().ok()?, sy.parse().ok()?);
        (sx < SECTIONS && sy < SECTIONS).then_some((sx, sy))
    };
    let sections: HashMap<_, _> = document
        .sections
        .into_iter()
        .filter_map(|(key, version)| match version {
            serde_json::Value::String(version) if dcl_satellite_tiles::is_version(&version) => {
                Some((section(&key)?, version))
            }
            _ => None,
        })
        .collect();
    anyhow::ensure!(
        !sections.is_empty(),
        "the satellite map manifest names no section"
    );
    Ok(Document { sections, base })
}

async fn read_manifest(state: &Shared) -> anyhow::Result<Document> {
    let upstream = &state.settings.sources.satellite_maps;
    let url = format!("{}/manifest.json", upstream.trim_end_matches('/'));
    let target = state.settings.guarded_url(&url)?;
    let shown = super::mirror::shown(&url);
    let resp = state
        .http
        .get(target)
        .timeout(MANIFEST_TIMEOUT)
        .send()
        .await
        .with_context(|| format!("{shown}: request failed"))?;
    let status = resp.status();
    anyhow::ensure!(status.is_success(), "{shown} answered {status}");
    let body = crate::http::read_body_capped(resp, MANIFEST_CAP)
        .await
        .with_context(|| format!("{shown}: reading the body"))?;
    parse_manifest(&body).with_context(|| shown.clone())
}

pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/manifest.json", get(manifest))
        .route("/base/{version}/{name}", get(base_chunk))
        .route("/{*path}", get(tile))
}

/// The JPEG's key in the file cache: a plain relative path, no escapes or commas.
fn cache_key(tile: &Tile) -> String {
    let Tile {
        sx,
        sy,
        version,
        level,
        x,
        y,
    } = tile;
    format!("{sx}_{sy}/{version}/{level}/{x}_{y}.jpg")
}

/// A base chunk: one of the 8 by 8 chunks of the satellite grid, as the JPEG the upstream publishes at
/// `base/<version>/<col>,<row>.jpg`. The version is that of the whole set, which the manifest names.
#[derive(Debug, Clone, PartialEq, Eq)]
struct BaseChunk {
    version: String,
    col: u32,
    row: u32,
}

impl BaseChunk {
    /// The chunk a request names: a version that passes [`dcl_satellite_tiles::is_version`] and `<col>,<row>.jpg` inside
    /// the grid. The route has decoded the path, so the comma is a `,`; a `%2C` left in the name (a client that encoded
    /// the `%` too) is taken for one.
    fn parse(version: &str, name: &str) -> Option<Self> {
        fn int(s: &str) -> Option<u32> {
            if s.is_empty() || s.len() > 2 || !s.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            s.parse().ok()
        }
        if !dcl_satellite_tiles::is_version(version) {
            return None;
        }
        let stem = name.strip_suffix(".jpg")?;
        let (col, row) = stem.split_once("%2C").or_else(|| stem.split_once(','))?;
        let (col, row) = (int(col)?, int(row)?);
        (col < SECTIONS && row < SECTIONS).then(|| Self {
            version: version.to_owned(),
            col,
            row,
        })
    }

    /// Where the upstream has it, under its base.
    fn source_path(&self) -> String {
        format!("base/{}/{},{}.jpg", self.version, self.col, self.row)
    }

    /// The JPEG's key in the file cache, apart from every tile's: tiles start with their section.
    fn cache_key(&self) -> String {
        format!("base/{}/{}_{}.jpg", self.version, self.col, self.row)
    }
}

/// A source of the base chunks that is this node's own: a URL template for the chunk at a cell and a version, and the
/// version it names (`SATELLITE_MAPS_BASE_SOURCE_URL` and `_VERSION`). While the tile source's manifest names no set,
/// the manifest advertises this version as `"base"` and the chunks are read at the template's URL. While the tile
/// source's manifest names a set, this one is not read; it is the fallback again whenever the held manifest names none.
///
/// The version is the pin: a commit of the repository the template reads, so what the repository changes later reaches
/// no client until the version does. It is also the chunk's path in the file cache, so a new pin is a new set.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BaseSource {
    template: String,
    version: String,
}

impl BaseSource {
    pub const URL_KEY: &'static str = "SATELLITE_MAPS_BASE_SOURCE_URL";
    pub const VERSION_KEY: &'static str = "SATELLITE_MAPS_BASE_SOURCE_VERSION";

    pub fn new(template: &str, version: &str) -> Self {
        Self {
            template: template.trim().to_owned(),
            version: version.trim().to_owned(),
        }
    }

    /// The version this node's own set is at; `None` when there is no template, which is how the source is turned off.
    fn pin(&self) -> Option<&str> {
        (!self.template.is_empty() && !self.version.is_empty()).then_some(self.version.as_str())
    }

    /// Refuses a source the node could not read: a template without the three places a chunk's address goes, or
    /// without the version that says which set it is.
    pub fn check(&self) -> anyhow::Result<()> {
        if self.template.is_empty() {
            return Ok(());
        }
        anyhow::ensure!(
            !self.version.is_empty(),
            "{} needs {} (a commit of the repository): the version names the set the URL reads, and the \
             manifest advertises it; blank {} to read no base chunks",
            Self::URL_KEY,
            Self::VERSION_KEY,
            Self::URL_KEY,
        );
        anyhow::ensure!(
            dcl_satellite_tiles::is_version(&self.version),
            "{} is not a version: 1 to 64 letters, digits, '.', '_' or '-'",
            Self::VERSION_KEY,
        );
        for place in ["{version}", "{col}", "{row}"] {
            anyhow::ensure!(
                self.template.contains(place),
                "{} has no {place}: it must name the chunk's version, column and row",
                Self::URL_KEY,
            );
        }
        Ok(())
    }

    /// The URL of one chunk's JPEG.
    fn url(&self, chunk: &BaseChunk) -> String {
        self.template
            .replace("{version}", &chunk.version)
            .replace("{col}", &chunk.col.to_string())
            .replace("{row}", &chunk.row.to_string())
    }

    /// The URL of the first chunk, which `Settings::validate` holds to the rules of every upstream; `None` without a source.
    pub fn sample_url(&self) -> Option<String> {
        let version = self.pin()?;
        let chunk = BaseChunk {
            version: version.to_owned(),
            col: 0,
            row: 0,
        };
        Some(self.url(&chunk))
    }
}

/// Where a base set is read: the tile source's, or this node's own [`BaseSource`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BaseOrigin {
    Upstream,
    Pinned,
}

/// Which source holds the set at `version`, if either does.
///
/// The tile source's manifest rules while it names a set: only that version is read, from it. While it names none,
/// the node's own pin is the set. A tile source that does not answer and has never answered names none that this node
/// knows of, so the pinned set stays readable then, as the manifest advertises it.
async fn base_origin(state: &Shared, version: &str) -> anyhow::Result<Option<BaseOrigin>> {
    let versions = &state.satellite_maps.versions;
    if state.settings.satellite_maps_base.pin() == Some(version) {
        let named = match versions.current(None, || read_manifest(state)).await {
            Ok(manifest) => manifest.base.clone(),
            Err(error) => {
                tracing::warn!(error = %format!("{error:#}"), "satellite map manifest failed, reading the pinned base set");
                None
            }
        };
        return Ok(match named.as_deref() {
            None => Some(BaseOrigin::Pinned),
            Some(upstream) => (upstream == version).then_some(BaseOrigin::Upstream),
        });
    }
    let manifest = versions
        .current_base(version, || read_manifest(state))
        .await?;
    Ok(manifest.names_base(version).then_some(BaseOrigin::Upstream))
}

/// What a miss reads upstream.
#[derive(Debug, Clone)]
enum Job {
    Tile(Tile),
    Base(BaseChunk),
}

async fn fetch(state: &Shared, job: &Job) -> anyhow::Result<Option<Vec<u8>>> {
    match job {
        Job::Tile(tile) => fetch_and_transcode(state, tile).await,
        Job::Base(chunk) => fetch_base(state, chunk).await,
    }
}

/// The base chunk's JPEG as the upstream has it. `None` when the upstream has no such chunk; [`NotCurrent`] when the
/// chunk's version is not the one the manifest names, or this node's pinned one while the manifest names none
/// ([`base_origin`]). Bytes that are no JPEG are refused, so none lands in the cache.
async fn fetch_base(state: &Shared, chunk: &BaseChunk) -> anyhow::Result<Option<Vec<u8>>> {
    let tiles = &state.satellite_maps;
    let Some(origin) = base_origin(state, &chunk.version).await? else {
        return Err(NotCurrent.into());
    };
    let url = match origin {
        BaseOrigin::Upstream => {
            let upstream = &state.settings.sources.satellite_maps;
            format!("{}/{}", upstream.trim_end_matches('/'), chunk.source_path())
        }
        BaseOrigin::Pinned => state.settings.satellite_maps_base.url(chunk),
    };
    let target = state.settings.guarded_url(&url)?;
    let shown = super::mirror::shown(&url);
    // the context keeps the error's type, so a `Busy` is still one
    let _slot = acquire(&tiles.upstream_reads, "upstream")
        .await
        .map_err(|e| e.context(shown.clone()))?;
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
    anyhow::ensure!(status.is_success(), "{shown} answered {status}");
    let body = crate::http::read_body_capped(resp, BASE_CHUNK_CAP)
        .await
        .with_context(|| format!("{shown}: reading the body"))?;
    anyhow::ensure!(body.starts_with(&[0xFF, 0xD8, 0xFF]), "{shown} is no JPEG");
    Ok(Some(body))
}

/// The tile's JPEG: the upstream KTX2, converted. `None` when the upstream has no such tile; [`NotCurrent`] when the tile
/// is not at its section's current version.
async fn fetch_and_transcode(state: &Shared, tile: &Tile) -> anyhow::Result<Option<Vec<u8>>> {
    let tiles = &state.satellite_maps;
    let manifest = tiles
        .versions
        .current(Some(tile), || read_manifest(state))
        .await?;
    if !manifest.names(tile) {
        return Err(NotCurrent.into());
    }
    let upstream = &state.settings.sources.satellite_maps;
    let url = format!("{}/{}", upstream.trim_end_matches('/'), tile.source_path());
    let target = state.settings.guarded_url(&url)?;
    let shown = super::mirror::shown(&url);
    let read = move || async move {
        let resp = state
            .http
            .get(target)
            .timeout(UPSTREAM_TIMEOUT)
            .send()
            .await
            .context("request failed")?;
        let status = resp.status();
        if status == reqwest::StatusCode::NOT_FOUND || status == reqwest::StatusCode::FORBIDDEN {
            return Ok(None);
        }
        anyhow::ensure!(status.is_success(), "answered {status}");
        let body = crate::http::read_body_capped(resp, BODY_CAP)
            .await
            .context("reading the body")?;
        Ok(Some(body))
    };
    // the context keeps the error's type, so a `Busy` is still one
    tiles
        .read_and_transcode(read)
        .await
        .map_err(|e| e.context(shown))
}

fn serves_tiles(state: &Shared) -> bool {
    state.settings.ab_cdn_enabled && !state.settings.sources.satellite_maps.is_empty()
}

// This namespace belongs to the Bevy publisher. Keep it within the shared 64-byte version limit.
fn bevy_version(version: &str) -> bool {
    version.strip_prefix("bevy-").is_some_and(|hash| {
        hash.len() == 56
            && hash
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

async fn published_sections(root: &std::path::Path) -> anyhow::Result<BTreeMap<String, String>> {
    let file = match tokio::fs::File::open(root.join("manifest.json")).await {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
        Err(e) => return Err(e.into()),
    };
    let mut bytes = Vec::new();
    file.take(MANIFEST_CAP as u64 + 1)
        .read_to_end(&mut bytes)
        .await?;
    anyhow::ensure!(
        bytes.len() <= MANIFEST_CAP,
        "published satellite manifest is too large"
    );
    #[derive(serde::Deserialize)]
    struct Published {
        sections: BTreeMap<String, String>,
    }
    let doc: Published = serde_json::from_slice(&bytes)?;
    for (section, version) in &doc.sections {
        let valid_section = matches!(section.as_bytes(), [b'0'..=b'7', b',', b'0'..=b'7']);
        anyhow::ensure!(
            valid_section && bevy_version(version),
            "invalid published satellite section"
        );
    }
    Ok(doc.sections)
}

async fn published_tile(root: &std::path::Path, tile: &Tile) -> std::io::Result<Response> {
    let path = root
        .join("sections")
        .join(format!("{},{}", tile.sx, tile.sy))
        .join(&tile.version)
        .join(tile.level.to_string())
        .join(format!("{},{}.jpg", tile.x, tile.y));
    let file = tokio::fs::File::open(path).await?;
    let len = file.metadata().await?.len();
    Ok((
        [
            (header::CONTENT_TYPE, HeaderValue::from_static("image/jpeg")),
            (header::CACHE_CONTROL, HeaderValue::from_static(IMMUTABLE)),
            (header::CONTENT_LENGTH, HeaderValue::from(len)),
            (
                axum::http::HeaderName::from_static("x-satellite-source"),
                HeaderValue::from_static("bevy"),
            ),
        ],
        axum::body::Body::from_stream(tokio_util::io::ReaderStream::new(file)),
    )
        .into_response())
}

fn plain(status: StatusCode, cache: &'static str, body: &'static str) -> Response {
    (
        status,
        [(header::CACHE_CONTROL, HeaderValue::from_static(cache))],
        body,
    )
        .into_response()
}

async fn tile(State(state): State<Shared>, Path(path): Path<String>) -> Response {
    let Some(tile) = Tile::parse(path.trim_start_matches('/'), "jpg") else {
        return plain(
            StatusCode::NOT_FOUND,
            NOT_FOUND_CACHE,
            "no such satellite map tile",
        );
    };
    if let Some(root) = &state.settings.satellite_maps_published_dir
        && bevy_version(&tile.version)
    {
        return match published_tile(root, &tile).await {
            Ok(response) => response,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                plain(StatusCode::NOT_FOUND, NO_STORE, "no such published tile")
            }
            Err(e) => {
                tracing::warn!(error = %e, "published satellite tile read failed");
                plain(
                    StatusCode::SERVICE_UNAVAILABLE,
                    NO_STORE,
                    "published tile unavailable",
                )
            }
        };
    }
    if !serves_tiles(&state) {
        return plain(
            StatusCode::NOT_FOUND,
            NO_STORE,
            "satellite map tiles off on this node",
        );
    }
    let key = cache_key(&tile);
    read_through(&state, &key, Job::Tile(tile)).await
}

/// A base chunk's JPEG: the upstream's, read through the file cache.
async fn base_chunk(
    State(state): State<Shared>,
    Path((version, name)): Path<(String, String)>,
) -> Response {
    let Some(chunk) = BaseChunk::parse(&version, &name) else {
        return plain(
            StatusCode::NOT_FOUND,
            NOT_FOUND_CACHE,
            "no such satellite map base chunk",
        );
    };
    if !serves_tiles(&state) {
        return plain(
            StatusCode::NOT_FOUND,
            NO_STORE,
            "satellite map tiles off on this node",
        );
    }
    let key = chunk.cache_key();
    read_through(&state, &key, Job::Base(chunk)).await
}

/// The answer to a request for what `job` reads, through the file cache under `key`.
async fn read_through(state: &Shared, key: &str, job: Job) -> Response {
    let Ok(mut result) = TileRead::subscribe(state, key, job) else {
        return super::map::busy("satellite map tiles busy");
    };
    match result.recv().await {
        Ok(served) => answer(&served, key),
        Err(error) => answer(&Err(error.into()), key),
    }
}

/// Only the producer outlives its client. Concurrent requests share its result,
/// including failures, until the read ends. Dropping a waiter drops its receiver.
struct TileRead {
    state: Shared,
    key: String,
}

impl Drop for TileRead {
    fn drop(&mut self) {
        // Release the key even if the producer panics.
        self.state.satellite_maps.reads.lock().remove(&self.key);
    }
}

impl TileRead {
    fn subscribe(
        state: &Shared,
        key: &str,
        job: Job,
    ) -> Result<broadcast::Receiver<TileResult>, Busy> {
        let mut reads = state.satellite_maps.reads.lock();
        if let Some(sender) = reads.get(key) {
            if sender.receiver_count() >= MAX_TILE_CLIENTS {
                return Err(Busy);
            }
            return Ok(sender.subscribe());
        }
        if reads.len() >= MAX_TILE_READS {
            return Err(Busy);
        }
        let (sender, receiver) = broadcast::channel(1);
        reads.insert(key.to_owned(), sender.clone());
        drop(reads);
        let read = Self {
            state: state.clone(),
            key: key.to_owned(),
        };
        tokio::spawn(async move {
            let result = read
                .state
                .satellite_maps
                .supply
                .get(
                    &read.key,
                    &read.key,
                    || fetch(&read.state, &job),
                    |_| Ok(()),
                )
                .await;
            // A request arriving after this response may retry a transient error.
            drop(read);
            let _ = sender.send(Arc::new(result));
        });
        Ok(receiver)
    }
}

/// The response to a tile request, from what the cache served.
fn answer(served: &anyhow::Result<Served>, key: &str) -> Response {
    match served {
        Ok(Served::Hit(bytes, source)) => {
            let source = match source {
                Source::Store => "store",
                Source::Published => "published",
                Source::Upstream => "upstream",
            };
            (
                [
                    (header::CONTENT_TYPE, HeaderValue::from_static("image/jpeg")),
                    (header::CACHE_CONTROL, HeaderValue::from_static(IMMUTABLE)),
                    (
                        header::HeaderName::from_static("x-satellite-source"),
                        HeaderValue::from_static(source),
                    ),
                ],
                bytes.clone(),
            )
                .into_response()
        }
        Ok(Served::Miss) => plain(
            StatusCode::NOT_FOUND,
            NOT_FOUND_CACHE,
            "no such satellite map tile",
        ),
        Err(err) if err.is::<NotCurrent>() => plain(
            StatusCode::NOT_FOUND,
            NOT_FOUND_CACHE,
            "not the current satellite map capture",
        ),
        Err(err) if err.is::<Busy>() => super::map::busy("satellite map tiles busy"),
        Err(err) => {
            tracing::warn!(error = %format!("{err:#}"), key, "satellite map tile failed");
            plain(
                StatusCode::BAD_GATEWAY,
                NO_STORE,
                "satellite map tile upstream failed",
            )
        }
    }
}

/// The capture versions this node serves tiles at: `{"sections": {"<sx>,<sy>": "<version>", ...}}`.
async fn manifest(State(state): State<Shared>) -> Response {
    let mut local = BTreeMap::new();
    let mut cache = MANIFEST_CACHE;
    if let Some(root) = &state.settings.satellite_maps_published_dir {
        match published_sections(root).await {
            Ok(sections) => local = sections,
            Err(err) => {
                tracing::warn!(error = %err, "published satellite manifest read failed");
                if !serves_tiles(&state) {
                    return plain(
                        StatusCode::SERVICE_UNAVAILABLE,
                        NO_STORE,
                        "published satellite manifest unavailable",
                    );
                }
                cache = NO_STORE;
            }
        }
    }
    if !serves_tiles(&state) && local.is_empty() {
        return plain(
            StatusCode::NOT_FOUND,
            NO_STORE,
            "satellite map tiles off on this node",
        );
    }
    let mut base = None;
    if serves_tiles(&state) {
        // sections published here all round need nothing from the upstream's, so its failure costs only the base set
        let complete = local.len() >= (SECTIONS * SECTIONS) as usize;
        match state
            .satellite_maps
            .versions
            .current(None, || read_manifest(&state))
            .await
        {
            Ok(manifest) => {
                base.clone_from(&manifest.base);
                if !complete {
                    for ((sx, sy), version) in &manifest.sections {
                        local
                            .entry(format!("{sx},{sy}"))
                            .or_insert_with(|| version.clone());
                    }
                }
            }
            Err(err) if !complete => {
                tracing::warn!(error = %format!("{err:#}"), "satellite map manifest failed");
                cache = NO_STORE;
                if local.is_empty() {
                    return plain(
                        StatusCode::BAD_GATEWAY,
                        NO_STORE,
                        "satellite map manifest upstream failed",
                    );
                }
            }
            Err(_) => {}
        }
    }
    // The set this node reads itself stands in while the tile source's manifest names none: a tile source with no set
    // yet, or a failed read when sections published here are complete. Without published sections, a failed read
    // answers 502 above, so no client learns the pin then and each keeps the community's chunks, though the chunk
    // route still serves the pinned set.
    if base.is_none() && serves_tiles(&state) {
        base = state.settings.satellite_maps_base.pin().map(str::to_owned);
    }
    let mut document = serde_json::json!({ "sections": local });
    if let Some(base) = base {
        document["base"] = base.into();
    }
    (
        [(header::CACHE_CONTROL, HeaderValue::from_static(cache))],
        axum::Json(document),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tiles_are_keyed_without_escapes_or_commas() {
        let tile = Tile::parse("sections/3%2C3/2026-11-09-143044/5/12%2C12.jpg", "jpg").unwrap();
        assert_eq!(cache_key(&tile), "3_3/2026-11-09-143044/5/12_12.jpg");
        assert!(crate::filecache::valid_rel(&cache_key(&tile)));
    }

    #[test]
    fn a_manifest_keeps_its_usable_sections() {
        let sections = parse_manifest(
            br#"{"sections": {"0,0": "2026-11-09-143044", "7,7": "v2", "8,0": "v", "0,-1": "v", "1,1": "../x",
                "2,2": "", "x": "v", "3,3,3": "v", "4,4": null, "5,5": 7, "6,6": ["v"]}, "other": 1}"#,
        )
        .unwrap();
        assert_eq!(
            sections,
            Document {
                sections: HashMap::from([
                    ((0, 0), "2026-11-09-143044".to_owned()),
                    ((7, 7), "v2".to_owned())
                ]),
                base: None,
            }
        );
        assert!(parse_manifest(br#"{"sections": {"9,9": "v"}}"#).is_err());
        assert!(parse_manifest(br#"{"sections": {"4,4": null}}"#).is_err());
        assert!(parse_manifest(br#"{"sections": []}"#).is_err());
        assert!(parse_manifest(b"not json").is_err());
    }

    #[test]
    fn a_manifest_names_its_base_set_only_by_a_usable_version() {
        use serde_json::json;
        let base = |value: serde_json::Value| {
            let body = json!({"sections": {"0,0": "v"}, "base": value}).to_string();
            parse_manifest(body.as_bytes()).unwrap().base
        };
        assert_eq!(base(json!("base-1")), Some("base-1".to_owned()));
        for unusable in [
            json!(""),
            json!("../x"),
            json!("a/b"),
            json!(".."),
            json!(7),
            json!(null),
            json!(["v"]),
        ] {
            assert_eq!(base(unusable.clone()), None, "{unusable}");
        }
        let none = parse_manifest(br#"{"sections": {"0,0": "v"}}"#).unwrap();
        assert_eq!(none.base, None);
    }

    #[test]
    fn a_base_chunk_is_a_version_and_a_cell_of_the_grid() {
        let chunk = BaseChunk::parse("base-1", "3%2C4.jpg").unwrap();
        assert_eq!(
            chunk,
            BaseChunk {
                version: "base-1".to_owned(),
                col: 3,
                row: 4
            }
        );
        assert_eq!(BaseChunk::parse("base-1", "3,4.jpg"), Some(chunk.clone()));
        assert_eq!(chunk.source_path(), "base/base-1/3,4.jpg");
        assert_eq!(chunk.cache_key(), "base/base-1/3_4.jpg");
        assert!(crate::filecache::valid_rel(&chunk.cache_key()));
        assert_eq!(BaseChunk::parse("base-1", "07,07.jpg").unwrap().col, 7);
        for (version, name) in [
            ("base-1", "8,0.jpg"),
            ("base-1", "0,8.jpg"),
            ("base-1", "-1,0.jpg"),
            ("base-1", "100,0.jpg"),
            ("base-1", "3,4.png"),
            ("base-1", "3,4"),
            ("base-1", "3_4.jpg"),
            ("base-1", ",.jpg"),
            ("..", "3,4.jpg"),
            ("", "3,4.jpg"),
            ("a/b", "3,4.jpg"),
        ] {
            assert_eq!(BaseChunk::parse(version, name), None, "{version} {name}");
        }
        // no tile key is a base chunk's: tiles start with their section
        let tile = Tile::parse("sections/3%2C3/base-1/5/12%2C12.jpg", "jpg").unwrap();
        assert_ne!(cache_key(&tile), chunk.cache_key());
    }

    const REPOSITORY: &str =
        "https://media.example.org/media/parcels/{version}/maps/lod-0/3/{col}%2C{row}.jpg";

    #[test]
    fn a_base_source_names_a_chunk_by_its_version_and_cell() {
        let source = BaseSource::new(&format!("  {REPOSITORY}\n"), " 62a5638 ");
        source.check().unwrap();
        assert_eq!(source.pin(), Some("62a5638"));
        let chunk = BaseChunk::parse("62a5638", "3%2C4.jpg").unwrap();
        assert_eq!(
            source.url(&chunk),
            "https://media.example.org/media/parcels/62a5638/maps/lod-0/3/3%2C4.jpg"
        );
        assert_eq!(
            source.sample_url().as_deref(),
            Some("https://media.example.org/media/parcels/62a5638/maps/lod-0/3/0%2C0.jpg")
        );
        // the pinned key is a base chunk's, apart from every tile's
        assert!(crate::filecache::valid_rel(&chunk.cache_key()));
    }

    #[test]
    fn a_base_source_without_a_template_reads_nothing_whatever_version_is_left() {
        for source in [BaseSource::default(), BaseSource::new("", "62a5638")] {
            source.check().unwrap();
            assert_eq!(source.pin(), None);
            assert_eq!(source.sample_url(), None);
        }
    }

    #[test]
    fn a_base_source_needs_a_usable_version_and_the_places_of_a_chunk() {
        let refused = |template: &str, version: &str, expected: &str| {
            let error = format!(
                "{:#}",
                BaseSource::new(template, version).check().unwrap_err()
            );
            assert!(error.contains(expected), "{expected}: {error}");
        };
        refused(REPOSITORY, "", BaseSource::VERSION_KEY);
        refused(REPOSITORY, "a/b", BaseSource::VERSION_KEY);
        refused(REPOSITORY, "..", BaseSource::VERSION_KEY);
        refused(REPOSITORY, &"a".repeat(65), BaseSource::VERSION_KEY);
        refused(
            &REPOSITORY.replace("{version}", "62a5638"),
            "62a5638",
            "{version}",
        );
        refused(&REPOSITORY.replace("{col}", "3"), "62a5638", "{col}");
        refused(&REPOSITORY.replace("{row}", "4"), "62a5638", "{row}");
        // a commit is 40 hex digits: well inside the limit
        BaseSource::new(REPOSITORY, &"a".repeat(40))
            .check()
            .unwrap();
    }

    fn sections(version: &str) -> Document {
        Document {
            sections: HashMap::from([((3, 3), version.to_owned())]),
            base: None,
        }
    }

    fn tile_at(version: &str) -> Tile {
        Tile::parse(&format!("sections/3%2C3/{version}/5/12%2C12.jpg"), "jpg").unwrap()
    }

    #[tokio::test(start_paused = true)]
    async fn cancelling_a_cold_manifest_read_allows_an_immediate_retry() {
        let versions = Versions::default();
        let mut read = Box::pin(versions.current(None, std::future::pending));
        assert!(futures::poll!(&mut read).is_pending());
        drop(read);
        let retry = versions
            .current(None, || async { Ok(sections("a")) })
            .await
            .unwrap();
        assert!(retry.names(&tile_at("a")));
    }

    /// The base chunk set's version is judged by the same manifest and the same 30 seconds: one it lacks re-reads it
    /// at most that often, and a set it names is read without a read.
    #[tokio::test(start_paused = true)]
    async fn the_base_version_is_reread_when_the_held_manifest_lacks_it() {
        let versions = Versions::default();
        let with_base = |base: Option<&str>| Document {
            sections: sections("a").sections,
            base: base.map(str::to_owned),
        };
        let reads = std::sync::atomic::AtomicUsize::new(0);
        let read = |answer: Document| {
            reads.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            std::future::ready(Ok(answer))
        };
        let reads_so_far = || reads.load(std::sync::atomic::Ordering::SeqCst);

        let manifest = versions
            .current_base("b1", || read(with_base(None)))
            .await
            .unwrap();
        assert!(!manifest.names_base("b1"), "the manifest names no set");
        assert_eq!(reads_so_far(), 1);
        // a set named later is found once 30 seconds have passed, not before
        let held = versions
            .current_base("b1", || read(with_base(Some("b1"))))
            .await
            .unwrap();
        assert!(!held.names_base("b1"));
        assert_eq!(reads_so_far(), 1);
        tokio::time::advance(MANIFEST_RECHECK).await;
        let found = versions
            .current_base("b1", || read(with_base(Some("b1"))))
            .await
            .unwrap();
        assert!(found.names_base("b1"));
        assert_eq!(reads_so_far(), 2);
        // named: trusted without another read
        versions
            .current_base("b1", || read(with_base(None)))
            .await
            .unwrap();
        assert_eq!(reads_so_far(), 2);
    }

    /// The manifest is read once and trusted for five minutes; a version it lacks re-reads it at most every 30 seconds;
    /// a failed read keeps the last one, and with none held it fails the request.
    #[tokio::test(start_paused = true)]
    async fn the_manifest_is_reread_when_old_or_lacking_a_version_at_most_every_30_seconds() {
        let versions = Versions::default();
        let reads = std::sync::atomic::AtomicUsize::new(0);
        let read = |answer: anyhow::Result<Document>| {
            reads.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            std::future::ready(answer)
        };
        let reads_so_far = || reads.load(std::sync::atomic::Ordering::SeqCst);

        // with nothing held, a failed read fails the request, and the next read waits 30 seconds
        let failed = versions
            .current(Some(&tile_at("a")), || read(Err(anyhow::anyhow!("down"))))
            .await;
        assert!(failed.is_err());
        assert!(
            versions
                .current(None, || read(Ok(sections("a"))))
                .await
                .is_err()
        );
        assert_eq!(reads_so_far(), 1);
        tokio::time::advance(MANIFEST_RECHECK).await;

        let manifest = versions
            .current(Some(&tile_at("a")), || read(Ok(sections("a"))))
            .await
            .unwrap();
        assert!(manifest.names(&tile_at("a")));
        assert_eq!(reads_so_far(), 2);
        // trusted: no read for its own version, nor for another one within 30 seconds of the last read
        tokio::time::advance(Duration::from_secs(10)).await;
        versions
            .current(Some(&tile_at("a")), || read(Ok(sections("b"))))
            .await
            .unwrap();
        let manifest = versions
            .current(Some(&tile_at("b")), || read(Ok(sections("b"))))
            .await
            .unwrap();
        assert!(!manifest.names(&tile_at("b")));
        assert_eq!(reads_so_far(), 2);

        // 30 seconds after the last read, a version it lacks reads it again: a new capture
        tokio::time::advance(Duration::from_secs(20)).await;
        let manifest = versions
            .current(Some(&tile_at("b")), || read(Ok(sections("b"))))
            .await
            .unwrap();
        assert!(manifest.names(&tile_at("b")));
        assert_eq!(reads_so_far(), 3);

        // five minutes on it is read again even for its own version; a failed read keeps the last one
        tokio::time::advance(MANIFEST_TTL).await;
        let manifest = versions
            .current(Some(&tile_at("b")), || read(Err(anyhow::anyhow!("down"))))
            .await
            .unwrap();
        assert!(manifest.names(&tile_at("b")));
        assert_eq!(reads_so_far(), 4);
        versions
            .current(Some(&tile_at("b")), || read(Ok(sections("c"))))
            .await
            .unwrap();
        assert_eq!(
            reads_so_far(),
            4,
            "a failed read also waits 30 seconds for the next"
        );
    }

    fn header<'a>(response: &'a Response, name: &str) -> Option<&'a str> {
        response.headers().get(name).and_then(|v| v.to_str().ok())
    }

    #[test]
    fn each_outcome_answers_its_status_and_cache_policy() {
        let hit = answer(
            &Ok(Served::Hit(
                bytes::Bytes::from_static(&[0xFF, 0xD8]),
                Source::Upstream,
            )),
            "k",
        );
        assert_eq!(hit.status(), StatusCode::OK);
        assert_eq!(header(&hit, "cache-control"), Some(IMMUTABLE));
        assert_eq!(header(&hit, "content-type"), Some("image/jpeg"));
        assert_eq!(header(&hit, "x-satellite-source"), Some("upstream"));

        for not_found in [
            answer(&Ok(Served::Miss), "k"),
            answer(&Err(NotCurrent.into()), "k"),
        ] {
            assert_eq!(not_found.status(), StatusCode::NOT_FOUND);
            assert_eq!(header(&not_found, "cache-control"), Some(NOT_FOUND_CACHE));
        }

        // a busy node says when to come back and is never cached, even under context
        let busy = answer(&Err(anyhow::Error::new(Busy).context("abgen-cdn/x")), "k");
        assert_eq!(busy.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(header(&busy, "retry-after"), Some("5"));
        assert_eq!(header(&busy, "cache-control"), Some(NO_STORE));

        let failed = answer(
            &Err(anyhow::anyhow!("not a single-level Basis KTX2 tile")),
            "k",
        );
        assert_eq!(failed.status(), StatusCode::BAD_GATEWAY);
        assert_eq!(header(&failed, "cache-control"), Some(NO_STORE));
    }

    /// A transcoder that waits for the test to let it finish, counting the transcodes that have started.
    mod gate {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::{Condvar, Mutex};

        pub static STARTED: AtomicUsize = AtomicUsize::new(0);
        static OPEN: Mutex<bool> = Mutex::new(false);
        static TURN: Condvar = Condvar::new();

        pub fn held(_: &[u8]) -> Result<Vec<u8>, &'static str> {
            STARTED.fetch_add(1, Ordering::SeqCst);
            let mut open = OPEN.lock().unwrap();
            while !*open {
                open = TURN.wait(open).unwrap();
            }
            Ok(vec![0xFF, 0xD8, 0xFF])
        }

        pub fn open() {
            *OPEN.lock().unwrap() = true;
            TURN.notify_all();
        }

        pub fn started() -> usize {
            STARTED.load(Ordering::SeqCst)
        }
    }

    async fn until(what: &str, done: impl Fn() -> bool) {
        for _ in 0..500 {
            if done() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("timed out waiting for {what}");
    }

    /// The transcode slot stays taken until the transcode ends, even when its request goes away; a read body waits for a
    /// transcode slot holding its upstream slot, so a read beyond the upstream slots never starts meanwhile.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn transcode_slots_outlive_their_requests_and_bodies_wait_on_their_upstream_slots() {
        // a failing assertion still lets the held transcodes end, or the runtime would wait on them forever
        struct OpenOnExit;
        impl Drop for OpenOnExit {
            fn drop(&mut self) {
                gate::open();
            }
        }
        let _open_on_exit = OpenOnExit;
        let dir = std::env::temp_dir().join(format!("satellite-maps-slots-{}", std::process::id()));
        let store = Arc::new(crate::filecache::FileCache::new(dir.clone(), u64::MAX));
        store.init().unwrap();
        let tiles = Arc::new(Tiles::with(
            Supply::new(store, MEM_CACHE_BYTES),
            2,
            1,
            gate::held,
        ));
        let body = || async { Ok(Some(vec![1u8, 2, 3])) };

        // A takes the one transcode slot; its request is then cancelled
        let a = tokio::spawn({
            let tiles = tiles.clone();
            async move { tiles.read_and_transcode(body).await }
        });
        until("A's transcode", || gate::started() == 1).await;
        a.abort();
        assert!(a.await.unwrap_err().is_cancelled());
        assert_eq!(
            tiles.transcodes.available_permits(),
            0,
            "the cancelled request's transcode still holds its slot"
        );
        assert_eq!(
            tiles.upstream_reads.available_permits(),
            2,
            "A let its upstream slot go once it had a transcode slot"
        );

        // B and C read their bodies and wait for the transcode slot, each holding an upstream slot
        let waiting: Vec<_> = (0..2)
            .map(|_| {
                let tiles = tiles.clone();
                tokio::spawn(async move { tiles.read_and_transcode(body).await })
            })
            .collect();
        until("B and C on their upstream slots", || {
            tiles.upstream_reads.available_permits() == 0
        })
        .await;
        // D cannot start its read: no upstream slot is free
        let read_started = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let d = tokio::spawn({
            let (tiles, read_started) = (tiles.clone(), read_started.clone());
            async move {
                tiles
                    .read_and_transcode(move || async move {
                        read_started.store(true, std::sync::atomic::Ordering::SeqCst);
                        Ok(Some(vec![4u8]))
                    })
                    .await
            }
        });
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(
            !read_started.load(std::sync::atomic::Ordering::SeqCst),
            "no read beyond the upstream slots starts"
        );
        assert_eq!(
            gate::started(),
            1,
            "nothing else transcodes while A's transcode runs"
        );

        // A's transcode ends: the slot frees, and B, C and D each transcode in turn
        gate::open();
        until("the transcode slot back", || {
            tiles.transcodes.available_permits() == 1
                && tiles.upstream_reads.available_permits() == 2
                && gate::started() == 4
        })
        .await;
        for task in waiting {
            assert!(task.await.unwrap().unwrap().is_some());
        }
        assert!(d.await.unwrap().unwrap().is_some());
        let _ = std::fs::remove_dir_all(dir);
    }
}
