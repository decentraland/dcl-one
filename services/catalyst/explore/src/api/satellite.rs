//! `/satellite/{z}/{x}/{y}`: the 256 px satellite pyramid (zoom 0 to 9 over
//! the 512x512-parcel world), painted from the 17x17-parcel top-down region
//! renders over the parcel grid of the built tile grid.
//!
//! The renders come out of the rendering rig behind the dev gateway, not from
//! this node. The old `catalyrst-satellite-mirror` timer copied them into a
//! directory the map service rescanned every 15 s; here the `satellite` pass
//! (a periodic job, `explore_api.mirror_passes`) copies them into the ONE blob
//! store and keys each one in `explore.satellite_region` by region centre and
//! variant (`<cx>/<cy>.png`, and the `<cy>.t.png` thumbnail the low zooms
//! sample, which the old timer never fetched): the manifest first, then one
//! conditional GET per listed region and variant. A region checked in this
//! pass carries `checked_at >= started_at`, so a killed pass resumes where it
//! stopped. A denied optional thumbnail keeps its last confirmed copy for four
//! polling intervals. The denial does not renew its stamp. A complete pass deletes the regions the manifest no longer lists
//! (refused when the manifest lists fewer than half of the held regions: a
//! truncated manifest must not empty the map). Nothing is served from the
//! upstream at request time. The upstream is `SATELLITE_MIRROR_UPSTREAM_URL`,
//! with no default: unset, the pass is not scheduled. A render rig on a
//! private (tailnet) address is refused by the SSRF guard: an operator whose
//! node reaches the rig privately sets
//! `SATELLITE_MIRROR_ALLOW_PRIVATE_UPSTREAM` (the relay's opt-in rule), and
//! the pass then reads that one configured upstream unguarded.
//!
//! The index is held in memory ([`SatelliteState`]) and reloaded after every
//! pass; its generation (a signature over the region set and blob ids) and
//! the grid's land version key the output cache, so a new render or a land
//! change is never served from a stale tile while price-only grid updates keep
//! cached tiles warm. Decoded regions sit in a byte-budgeted
//! LRU (`SATELLITE_SOURCE_BUDGET_MB`), encoded tiles in an entry-bounded one
//! (`SATELLITE_OUTPUT_ENTRIES`), and one fetch/decode per region runs at a
//! time (with a short `REGION_RETRY_AFTER` cooldown on failed or missing blobs
//! so adjacent tiles do not hammer storage). At most `MAX_CONCURRENT_RENDERS`
//! tiles hold decoded batches, decode regions, or paint/encode at once, one
//! render per tile (coalescing concurrent same-tile requests even when a tile
//! is incomplete), and a render paints its regions in batches of
//! `RENDER_BATCH_BYTES`; a miss that cannot start within `RENDER_QUEUE_WAIT`
//! answers 503. Storage reads run outside the render slot so slow or failing
//! regions do not starve unrelated cold tiles.

use std::borrow::Borrow;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::hash::Hash;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use anyhow::Context as _;
use axum::extract::{Path, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use bytes::Bytes;
use chrono::NaiveDateTime;
use parking_lot::{Mutex, RwLock};
use sqlx::PgPool;
use tiny_skia::{IntSize, Pixmap};

use super::Shared;
use super::map::Grid;
use super::map::tiles::TileType;
use super::mirror::{self, Conditional};
use crate::casts;
use crate::jobs::JobContext;
use crate::storage::Storage;

pub const MIRROR: &str = "satellite";
pub const DEFAULT_INTERVAL: Duration = Duration::from_secs(6 * 3600);
pub const DEFAULT_SOURCE_BUDGET_BYTES: usize = 256 << 20;
pub const DEFAULT_OUTPUT_ENTRIES: usize = 4096;

const MANIFEST_CAP: usize = 1 << 20;
const MANIFEST_MAX_REGIONS: usize = 16_384;
const REGION_CAP: usize = 32 << 20;
/// The most a region may decode to (RGBA). A region is 17 parcels a side and
/// the deepest zoom draws a parcel 256 px wide, so 4352 px a side (72 MiB)
/// is all a tile can show; a PNG of [`REGION_CAP`] bytes can declare far more.
/// Decoding a PNG that is not RGBA holds its own pixels beside the RGBA ones,
/// up to 1.75 times this for a moment.
const REGION_DECODED_CAP: u64 = 128 << 20;
/// Tiles rendered or decoded at once. A render acquires a slot before starting,
/// flushes any buffered decoded regions onto the 256 KiB tile canvas and
/// releases its slot while awaiting storage I/O or another region fetch, and
/// holds a slot during PNG decoding, painting, and encoding. Past the source
/// budget each slot holds at most a batch ([`RENDER_BATCH_BYTES`]), the region
/// that closed it ([`REGION_DECODED_CAP`]) and one decode: about 420 MiB a
/// slot in the worst case, 1.7 GiB across them.
const MAX_CONCURRENT_RENDERS: usize = 4;
/// Decoded bytes one render holds before it paints them and drops its own
/// references: a low zoom overlaps every region, far past the source budget
/// when the thumbnails are absent. A region the source LRU still holds stays
/// in memory under that budget.
const RENDER_BATCH_BYTES: usize = 64 << 20;
/// How long a miss waits for its tile's render and a render slot, together,
/// before it answers 503.
const RENDER_QUEUE_WAIT: Duration = Duration::from_secs(10);
/// Short cooldown before retrying a missing or unreadable region blob under
/// the same index generation, so adjacent tiles sharing an unhealthy region
/// skip duplicate storage reads while partial tiles stay uncached (`no-store`).
const REGION_RETRY_AFTER: Duration = Duration::from_secs(2);

/// A miss that could not start rendering within [`RENDER_QUEUE_WAIT`].
#[derive(Debug)]
pub struct RenderBusy;

impl std::fmt::Display for RenderBusy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("satellite renderer busy")
    }
}

impl std::error::Error for RenderBusy {}
const MANIFEST_TIMEOUT: Duration = Duration::from_secs(60);
const REGION_TIMEOUT: Duration = Duration::from_secs(300);
const COORD_BOUND: i32 = 512;
const CACHE_CONTROL: &str = "public, max-age=3600, stale-while-revalidate=3600";

const WORLD_MIN: f64 = -256.0;
const WORLD_MAX: f64 = 256.0;
const WORLD_PARCELS: f64 = WORLD_MAX - WORLD_MIN;

const TILE_PX: u32 = 256;
const TILE_DIM: usize = TILE_PX as usize;
const ROW_BYTES: usize = TILE_DIM * 4;

const REGION_PARCELS: f64 = 17.0;
const REGION_HALF: i32 = 8;

const MAX_ZOOM: i32 = 9;

const THUMB_ZOOM_MAX: i32 = 4;

const MAX_SAMPLES: i32 = 3;

// The engine's clear colour: every region pixel with no geometry under it is exactly
// this, so it is keyed out while sampling and the parcel base layer shows through.
const VOID: [u8; 4] = [15, 18, 26, 255];

// Parcel base layer, drawn under the renders from the parcel grid (same data as the
// minimap) so land the renderer has nothing for is still land, not a black slab.
// Daylight tones to sit with the renders; roads and plazas keep their minimap hue.
fn base_color(t: TileType) -> [u8; 4] {
    match t {
        TileType::Road => [0x8f, 0x8f, 0x97, 255],
        TileType::Plaza => [0x7f, 0xbf, 0x7a, 255],
        TileType::District => [0x8d, 0x91, 0xd9, 255],
        TileType::Owned => [0x78, 0xb0, 0x6b, 255],
        TileType::Unowned => [0x6e, 0xa5, 0x62, 255],
    }
}

// Parcel edges get a slightly darker line once a parcel is wide enough to show one;
// `top`/`left` mark an estate neighbour, so estates read as one block like the minimap.
const GRID_MIN_PX: f64 = 12.0;

fn darken(c: [u8; 4]) -> [u8; 4] {
    [
        mean_u8(u32::from(c[0]) * 85, 100),
        mean_u8(u32::from(c[1]) * 85, 100),
        mean_u8(u32::from(c[2]) * 85, 100),
        c[3],
    ]
}

/// `sum / n` as a channel, where `sum` is at most `n` times 255.
#[inline]
#[allow(
    clippy::cast_possible_truncation,
    reason = "a weighted mean of u8 channels is at most 255"
)]
fn mean_u8(sum: u32, n: u32) -> u8 {
    (sum / n) as u8
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Variant {
    Full,
    Thumb,
}

impl Variant {
    pub const ALL: [Variant; 2] = [Variant::Full, Variant::Thumb];

    pub fn as_str(self) -> &'static str {
        match self {
            Variant::Full => "full",
            Variant::Thumb => "thumb",
        }
    }

    fn parse(s: &str) -> Option<Self> {
        match s {
            "full" => Some(Variant::Full),
            "thumb" => Some(Variant::Thumb),
            _ => None,
        }
    }

    /// The object under the upstream directory: `<cx>/<cy>.png`, `<cx>/<cy>.t.png`.
    fn upstream_path(self, cx: i32, cy: i32) -> String {
        match self {
            Variant::Full => format!("{cx}/{cy}.png"),
            Variant::Thumb => format!("{cx}/{cy}.t.png"),
        }
    }
}

struct Lru<K, V> {
    budget: usize,
    used: usize,
    seq: u64,
    map: HashMap<K, (V, usize, u64)>,
    order: BTreeMap<u64, K>,
}

impl<K: Clone + Hash + Eq, V: Clone> Lru<K, V> {
    fn new(budget: usize) -> Self {
        Self {
            budget: budget.max(1),
            used: 0,
            seq: 0,
            map: HashMap::new(),
            order: BTreeMap::new(),
        }
    }

    fn get(&mut self, key: &K) -> Option<V> {
        let (value, _, seq) = self.map.get_mut(key)?;
        self.order.remove(seq);
        self.seq += 1;
        *seq = self.seq;
        self.order.insert(self.seq, key.clone());
        Some(value.clone())
    }

    /// Inserts `value` weighing `weight`, evicting the least recently used
    /// entries past the budget; the newest entry always stays.
    fn insert(&mut self, key: K, value: V, weight: usize) {
        if let Some((_, w, seq)) = self.map.remove(&key) {
            self.order.remove(&seq);
            self.used -= w;
        }
        self.seq += 1;
        self.used += weight;
        self.map.insert(key.clone(), (value, weight, self.seq));
        self.order.insert(self.seq, key);
        while self.used > self.budget && self.map.len() > 1 {
            let Some((_, victim)) = self.order.pop_first() else {
                break;
            };
            if let Some((_, w, _)) = self.map.remove(&victim) {
                self.used -= w;
            }
        }
    }

    fn peek<Q>(&self, key: &Q) -> Option<&V>
    where
        K: Borrow<Q>,
        Q: Hash + Eq + ?Sized,
    {
        self.map.get(key).map(|(value, _, _)| value)
    }

    fn remove<Q>(&mut self, key: &Q) -> Option<V>
    where
        K: Borrow<Q>,
        Q: Hash + Eq + ?Sized,
    {
        let (value, w, seq) = self.map.remove(key)?;
        self.order.remove(&seq);
        self.used -= w;
        Some(value)
    }

    fn clear(&mut self) {
        self.map.clear();
        self.order.clear();
        self.used = 0;
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.map.len()
    }
}

struct Region {
    w: u32,
    h: u32,
    /// Source pixels per parcel.
    ppp: f64,
    data: Vec<u8>,
}

impl Region {
    fn bytes(&self) -> usize {
        self.data.len() + std::mem::size_of::<Region>()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct RegionBlobs {
    full: Option<String>,
    thumb: Option<String>,
}

#[derive(Default)]
struct Index {
    regions: HashMap<(i32, i32), RegionBlobs>,
    generation: u64,
    signature: u64,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct TileKey {
    z: i32,
    x: i32,
    y: i32,
}

#[derive(Clone)]
struct CachedTile {
    generation: u64,
    /// The land version tag of the grid the base layer was painted from (`None`: no grid).
    base_tag: Option<u64>,
    bytes: Bytes,
}

#[derive(Clone)]
struct RenderedTile {
    bytes: Bytes,
    complete: bool,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct TileFlightKey {
    tile: TileKey,
    generation: u64,
    base_tag: Option<u64>,
}

#[derive(Clone)]
enum TileFlightOutcome {
    Done(RenderedTile),
    Failed(String),
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct RegionFlightKey {
    generation: u64,
    cid: String,
}

#[derive(Clone)]
enum RegionFetch {
    Ready(Arc<Region>),
    Unavailable,
}

#[derive(Clone, Copy)]
struct FailedRegion {
    generation: u64,
    retry_at: tokio::time::Instant,
}

struct Flight<T> {
    id: u64,
    rx: tokio::sync::watch::Receiver<Option<T>>,
}

struct FlightGuard<'a, K: Eq + Hash, T> {
    flights: &'a Mutex<HashMap<K, Flight<T>>>,
    key: K,
    id: u64,
    tx: Option<tokio::sync::watch::Sender<Option<T>>>,
}

impl<K: Eq + Hash, T> FlightGuard<'_, K, T> {
    fn finish(mut self, outcome: T) {
        self.remove_entry();
        if let Some(tx) = self.tx.take() {
            let _ = tx.send(Some(outcome));
        }
    }

    fn remove_entry(&self) {
        let mut flights = self.flights.lock();
        if flights.get(&self.key).is_some_and(|f| f.id == self.id) {
            flights.remove(&self.key);
        }
    }
}

impl<K: Eq + Hash, T> Drop for FlightGuard<'_, K, T> {
    fn drop(&mut self) {
        self.remove_entry();
    }
}

#[cfg(test)]
type RetrieveHook = Arc<
    dyn Fn(
            String,
        ) -> std::pin::Pin<
            Box<dyn std::future::Future<Output = Option<anyhow::Result<Option<Bytes>>>> + Send>,
        > + Send
        + Sync,
>;

pub struct SatelliteState {
    index: RwLock<Arc<Index>>,
    reload: tokio::sync::Mutex<Option<i64>>,
    sources: Mutex<Lru<String, Arc<Region>>>,
    failed_regions: Mutex<Lru<String, FailedRegion>>,
    region_flights: Mutex<HashMap<RegionFlightKey, Flight<RegionFetch>>>,
    output: Mutex<Lru<TileKey, CachedTile>>,
    /// One render per tile at a time: concurrent misses share its result,
    /// including incomplete renders that stay out of the output LRU.
    tile_flights: Mutex<HashMap<TileFlightKey, Flight<TileFlightOutcome>>>,
    flight_seq: AtomicU64,
    renders: tokio::sync::Semaphore,
    render_batch_bytes: usize,
    region_retry_after: Mutex<Duration>,
    empty_png: Bytes,
    #[cfg(test)]
    overlap_scans: std::sync::atomic::AtomicUsize,
    #[cfg(test)]
    tile_renders: std::sync::atomic::AtomicUsize,
    #[cfg(test)]
    region_reads: std::sync::atomic::AtomicUsize,
    #[cfg(test)]
    region_retrieve_hook: RwLock<Option<RetrieveHook>>,
}

impl SatelliteState {
    pub fn new(source_budget_bytes: usize, output_entries: usize) -> Self {
        let empty = Pixmap::new(TILE_PX, TILE_PX)
            .and_then(|p| p.encode_png().ok())
            .unwrap_or_default();
        Self {
            reload: tokio::sync::Mutex::new(None),
            index: RwLock::new(Arc::new(Index::default())),
            sources: Mutex::new(Lru::new(source_budget_bytes)),
            failed_regions: Mutex::new(Lru::new(MANIFEST_MAX_REGIONS)),
            region_flights: Mutex::new(HashMap::new()),
            output: Mutex::new(Lru::new(output_entries)),
            tile_flights: Mutex::new(HashMap::new()),
            flight_seq: AtomicU64::new(0),
            renders: tokio::sync::Semaphore::new(MAX_CONCURRENT_RENDERS),
            render_batch_bytes: RENDER_BATCH_BYTES,
            region_retry_after: Mutex::new(REGION_RETRY_AFTER),
            empty_png: Bytes::from(empty),
            #[cfg(test)]
            overlap_scans: std::sync::atomic::AtomicUsize::new(0),
            #[cfg(test)]
            tile_renders: std::sync::atomic::AtomicUsize::new(0),
            #[cfg(test)]
            region_reads: std::sync::atomic::AtomicUsize::new(0),
            #[cfg(test)]
            region_retrieve_hook: RwLock::new(None),
        }
    }

    fn next_flight_id(&self) -> u64 {
        self.flight_seq.fetch_add(1, Ordering::Relaxed) + 1
    }

    pub fn generation(&self) -> u64 {
        self.index.read().generation
    }

    pub fn region_count(&self) -> usize {
        self.index.read().regions.len()
    }

    /// Replaces the index with `rows` (cx, cy, variant, blob); the generation
    /// moves only when the set or a blob id changed.
    fn install(&self, mut rows: Vec<(i32, i32, Variant, String)>) {
        rows.sort_by(|a, b| (a.0, a.1, a.2.as_str()).cmp(&(b.0, b.1, b.2.as_str())));
        let mut sig: u64 = 0xcbf2_9ce4_8422_2325;
        let mut mix = |bytes: &[u8]| {
            for b in bytes {
                sig ^= *b as u64;
                sig = sig.wrapping_mul(0x0000_0100_0000_01b3);
            }
        };
        let mut regions: HashMap<(i32, i32), RegionBlobs> = HashMap::new();
        for (cx, cy, variant, cid) in rows {
            mix(format!("{cx},{cy},{},{cid};", variant.as_str()).as_bytes());
            let entry = regions.entry((cx, cy)).or_default();
            match variant {
                Variant::Full => entry.full = Some(cid),
                Variant::Thumb => entry.thumb = Some(cid),
            }
        }
        let bumped = {
            let mut idx = self.index.write();
            if sig != idx.signature || idx.generation == 0 {
                let generation = idx.generation + 1;
                tracing::info!(
                    regions = regions.len(),
                    generation,
                    "satellite region set changed; bumping generation"
                );
                *idx = Arc::new(Index {
                    regions,
                    generation,
                    signature: sig,
                });
                true
            } else {
                false
            }
        };
        if bumped {
            self.failed_regions.lock().clear();
        }
    }

    pub(super) async fn has_revision(&self, observed: i64) -> bool {
        *self.reload.lock().await == Some(observed)
    }

    /// The persisted index (at startup and after every pass).
    pub async fn load(&self, pool: &PgPool) -> anyhow::Result<()> {
        let mut installed = self.reload.lock().await;
        let revision = crate::shared::cache::projection_revision(pool, "satellite").await?;
        if *installed == Some(revision) {
            return Ok(());
        }
        let rows: Vec<(i32, i32, String, String)> =
            sqlx::query_as("SELECT cx, cy, variant, blob_cid FROM explore.satellite_region")
                .fetch_all(pool)
                .await
                .context("reading explore.satellite_region")?;
        self.install(
            rows.into_iter()
                .filter_map(|(cx, cy, v, cid)| Variant::parse(&v).map(|v| (cx, cy, v, cid)))
                .collect(),
        );
        *installed = Some(revision);
        Ok(())
    }

    /// The PNG of tile `z/x/y`, `None` outside the pyramid. Regions whose
    /// blob is missing or unreadable are skipped (logged), as the old renderer
    /// skipped an unreadable file; such partial tiles are not cached in the
    /// output LRU so recovery serves complete imagery once the short retry
    /// window passes. A miss that cannot start its render in time is a
    /// [`RenderBusy`] error.
    pub async fn tile_png(
        &self,
        storage: &Storage,
        z: i32,
        x: i32,
        y: i32,
        base: Option<Arc<Grid>>,
    ) -> anyhow::Result<Option<Bytes>> {
        Ok(self
            .render_tile(storage, z, x, y, base)
            .await?
            .map(|tile| tile.bytes))
    }

    async fn acquire_render_slot(
        &self,
        deadline: tokio::time::Instant,
    ) -> anyhow::Result<tokio::sync::SemaphorePermit<'_>> {
        let Ok(slot) = tokio::time::timeout_at(deadline, self.renders.acquire()).await else {
            return Err(RenderBusy.into());
        };
        slot.context("satellite render limit closed")
    }

    fn region_recently_failed(&self, cid: &str, generation: u64) -> bool {
        let mut failed = self.failed_regions.lock();
        let Some(entry) = failed.peek(cid) else {
            return false;
        };
        if entry.generation == generation && tokio::time::Instant::now() < entry.retry_at {
            true
        } else {
            failed.remove(cid);
            false
        }
    }

    fn record_region_failure(&self, cid: &str, generation: u64) {
        let retry_after = *self.region_retry_after.lock();
        if retry_after.is_zero() {
            return;
        }
        let retry_at = tokio::time::Instant::now() + retry_after;
        let mut failed = self.failed_regions.lock();
        if let Some(existing) = failed.peek(cid)
            && existing.generation > generation
        {
            return;
        }
        failed.insert(
            cid.to_string(),
            FailedRegion {
                generation,
                retry_at,
            },
            1,
        );
    }

    async fn render_tile(
        &self,
        storage: &Storage,
        z: i32,
        x: i32,
        y: i32,
        base: Option<Arc<Grid>>,
    ) -> anyhow::Result<Option<RenderedTile>> {
        if !(0..=MAX_ZOOM).contains(&z) {
            return Ok(None);
        }
        let n = 1i32 << z;
        if x < 0 || y < 0 || x >= n || y >= n {
            return Ok(None);
        }
        let key = TileKey { z, x, y };
        // `paint_base` reads only parcel presence, tile type and estate edge
        // joins, all of which are hashed into `land_version` / `land_tag`.
        let base_tag = base.as_ref().map(|g| g.land_tag);
        let index = self.index.read().clone();
        if let Some(hit) = self.output.lock().get(&key)
            && hit.generation == index.generation
            && hit.base_tag == base_tag
        {
            return Ok(Some(RenderedTile {
                bytes: hit.bytes,
                complete: true,
            }));
        }

        let want_thumb = z <= THUMB_ZOOM_MAX;
        let (wx0, wx1, wy0, wy1) = tile_world_bounds(z, x, y);
        let mut overlap: Vec<(i32, i32, String)> = index
            .regions
            .iter()
            .filter(|&(&(cx, cy), _)| {
                #[cfg(test)]
                self.overlap_scans
                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let rx0 = (cx - REGION_HALF) as f64;
                let rx1 = (cx + REGION_HALF + 1) as f64;
                let ry0 = (cy - REGION_HALF) as f64;
                let ry1 = (cy + REGION_HALF + 1) as f64;
                rx0 < wx1 && rx1 > wx0 && ry0 < wy1 && ry1 > wy0
            })
            .filter_map(|(&(cx, cy), blobs)| {
                let cid = if want_thumb {
                    blobs.thumb.clone().or_else(|| blobs.full.clone())
                } else {
                    blobs.full.clone().or_else(|| blobs.thumb.clone())
                };
                cid.map(|cid| (cx, cy, cid))
            })
            .collect();
        overlap.sort_by_key(|&(cx, cy, _)| (cx, cy));

        if overlap.is_empty() && base.is_none() {
            let rendered = RenderedTile {
                bytes: self.empty_png.clone(),
                complete: true,
            };
            self.output.lock().insert(
                key,
                CachedTile {
                    generation: index.generation,
                    base_tag,
                    bytes: rendered.bytes.clone(),
                },
                1,
            );
            return Ok(Some(rendered));
        }

        // One deadline for coalesced tile waits and render slots together: a
        // miss behind another render of its tile does not start a second wait
        // when that one gives up.
        let deadline = tokio::time::Instant::now() + RENDER_QUEUE_WAIT;
        let flight_key = TileFlightKey {
            tile: key,
            generation: index.generation,
            base_tag,
        };

        let guard = loop {
            let role = {
                let mut flights = self.tile_flights.lock();
                if let Some(existing) = flights.get(&flight_key) {
                    Err(existing.rx.clone())
                } else if let Some(hit) = self.output.lock().get(&key)
                    && hit.generation == index.generation
                    && hit.base_tag == base_tag
                {
                    return Ok(Some(RenderedTile {
                        bytes: hit.bytes,
                        complete: true,
                    }));
                } else {
                    let id = self.next_flight_id();
                    let (tx, rx) = tokio::sync::watch::channel(None);
                    flights.insert(flight_key, Flight { id, rx });
                    Ok(FlightGuard {
                        flights: &self.tile_flights,
                        key: flight_key,
                        id,
                        tx: Some(tx),
                    })
                }
            };

            match role {
                Ok(guard) => break guard,
                Err(mut rx) => {
                    match tokio::time::timeout_at(deadline, rx.wait_for(|v| v.is_some())).await {
                        Ok(Ok(outcome)) => {
                            return match outcome.as_ref().expect("completed tile flight") {
                                TileFlightOutcome::Done(rendered) => Ok(Some(rendered.clone())),
                                TileFlightOutcome::Failed(err) => Err(anyhow::anyhow!("{err}")),
                            };
                        }
                        Ok(Err(_)) => {
                            if tokio::time::Instant::now() >= deadline {
                                return Err(RenderBusy.into());
                            }
                            continue;
                        }
                        Err(_) => return Err(RenderBusy.into()),
                    }
                }
            }
        };

        let result = self
            .render_tile_uncached(storage, key, base, overlap, index.generation, deadline)
            .await;

        match result {
            Ok(rendered) => {
                if rendered.complete {
                    self.output.lock().insert(
                        key,
                        CachedTile {
                            generation: index.generation,
                            base_tag,
                            bytes: rendered.bytes.clone(),
                        },
                        1,
                    );
                }
                guard.finish(TileFlightOutcome::Done(rendered.clone()));
                Ok(Some(rendered))
            }
            Err(e) if e.is::<RenderBusy>() => {
                drop(guard);
                Err(e)
            }
            Err(e) => {
                guard.finish(TileFlightOutcome::Failed(format!("{e:#}")));
                Err(e)
            }
        }
    }

    async fn render_tile_uncached(
        &self,
        storage: &Storage,
        key: TileKey,
        base: Option<Arc<Grid>>,
        overlap: Vec<(i32, i32, String)>,
        generation: u64,
        deadline: tokio::time::Instant,
    ) -> anyhow::Result<RenderedTile> {
        let TileKey { z, x, y } = key;
        let mut slot = Some(self.acquire_render_slot(deadline).await?);
        #[cfg(test)]
        self.tile_renders.fetch_add(1, Ordering::Relaxed);

        let mut complete = true;
        let mut canvas: Option<Vec<u8>> = None;
        let mut regions = Vec::new();
        let mut held = 0usize;

        for (cx, cy, cid) in overlap {
            let fetched = if let Some(r) = self.sources.lock().get(&cid) {
                RegionFetch::Ready(r)
            } else if self.region_recently_failed(&cid, generation) {
                RegionFetch::Unavailable
            } else {
                // Flush buffered decoded regions onto the 256 KiB canvas before
                // releasing the render slot so awaiting storage I/O holds no
                // render slot and no decoded region batch.
                if !regions.is_empty() {
                    let (batch, base) = (std::mem::take(&mut regions), base.clone());
                    held = 0;
                    canvas = Some(
                        tokio::task::spawn_blocking(move || {
                            let mut out =
                                canvas.unwrap_or_else(|| new_canvas(z, x, y, base.as_deref()));
                            paint_regions(&mut out, z, x, y, &batch);
                            out
                        })
                        .await
                        .context("satellite render task")?,
                    );
                }
                slot = None;
                self.fetch_region(storage, cx, cy, &cid, generation, deadline)
                    .await?
            };

            match fetched {
                RegionFetch::Ready(r) => {
                    if slot.is_none() {
                        slot = Some(self.acquire_render_slot(deadline).await?);
                    }
                    held += r.bytes();
                    regions.push((cx, cy, r));
                }
                RegionFetch::Unavailable => {
                    complete = false;
                }
            }

            if held >= self.render_batch_bytes {
                let (batch, base) = (std::mem::take(&mut regions), base.clone());
                held = 0;
                canvas = Some(
                    tokio::task::spawn_blocking(move || {
                        let mut out =
                            canvas.unwrap_or_else(|| new_canvas(z, x, y, base.as_deref()));
                        paint_regions(&mut out, z, x, y, &batch);
                        out
                    })
                    .await
                    .context("satellite render task")?,
                );
            }
        }

        if slot.is_none() {
            slot = Some(self.acquire_render_slot(deadline).await?);
        }
        let empty = self.empty_png.clone();
        let (bytes, encoded) = tokio::task::spawn_blocking(move || {
            let mut out = canvas.unwrap_or_else(|| new_canvas(z, x, y, base.as_deref()));
            paint_regions(&mut out, z, x, y, &regions);
            match encode_tile(out) {
                Some(png) => (Bytes::from(png), true),
                None => (empty, false),
            }
        })
        .await
        .context("satellite render task")?;
        drop(slot);
        complete &= encoded;
        Ok(RenderedTile { bytes, complete })
    }

    async fn retrieve_region_blob(
        &self,
        storage: &Storage,
        cid: &str,
    ) -> anyhow::Result<Option<Bytes>> {
        #[cfg(test)]
        {
            self.region_reads.fetch_add(1, Ordering::Relaxed);
            let hook = self.region_retrieve_hook.read().clone();
            if let Some(hook) = hook
                && let Some(injected) = hook(cid.to_string()).await
            {
                return injected;
            }
        }
        storage
            .retrieve(cid)
            .await
            .context("reading the region blob")
    }

    /// The decoded region behind `cid` for `generation`: the source LRU, else
    /// the short failure retry window, else one coalesced fetch/decode flight.
    /// Storage I/O runs without holding a render slot; only PNG decoding takes
    /// a slot so slow or failing reads do not starve unrelated tiles.
    async fn fetch_region(
        &self,
        storage: &Storage,
        cx: i32,
        cy: i32,
        cid: &str,
        generation: u64,
        deadline: tokio::time::Instant,
    ) -> anyhow::Result<RegionFetch> {
        let flight_key = RegionFlightKey {
            generation,
            cid: cid.to_string(),
        };
        loop {
            let role = {
                let mut flights = self.region_flights.lock();
                if let Some(existing) = flights.get(&flight_key) {
                    Err(existing.rx.clone())
                } else if let Some(r) = self.sources.lock().get(&flight_key.cid) {
                    return Ok(RegionFetch::Ready(r));
                } else if self.region_recently_failed(&flight_key.cid, generation) {
                    return Ok(RegionFetch::Unavailable);
                } else {
                    let id = self.next_flight_id();
                    let (tx, rx) = tokio::sync::watch::channel(None);
                    flights.insert(flight_key.clone(), Flight { id, rx });
                    Ok(FlightGuard {
                        flights: &self.region_flights,
                        key: flight_key.clone(),
                        id,
                        tx: Some(tx),
                    })
                }
            };

            match role {
                Err(mut rx) => {
                    match tokio::time::timeout_at(deadline, rx.wait_for(|v| v.is_some())).await {
                        Ok(Ok(outcome)) => {
                            return Ok(outcome.as_ref().expect("completed region flight").clone());
                        }
                        Ok(Err(_)) => {
                            if tokio::time::Instant::now() >= deadline {
                                return Err(RenderBusy.into());
                            }
                            continue;
                        }
                        Err(_) => return Err(RenderBusy.into()),
                    }
                }
                Ok(guard) => {
                    let raw = match self.retrieve_region_blob(storage, cid).await {
                        Ok(Some(raw)) => raw,
                        Ok(None) => {
                            tracing::warn!(
                                cx,
                                cy,
                                blob = %cid,
                                "satellite region blob missing from the store; skipped"
                            );
                            self.record_region_failure(cid, generation);
                            guard.finish(RegionFetch::Unavailable);
                            return Ok(RegionFetch::Unavailable);
                        }
                        Err(e) => {
                            tracing::warn!(
                                cx,
                                cy,
                                blob = %cid,
                                error = %format!("{e:#}"),
                                "satellite region unreadable; skipped"
                            );
                            self.record_region_failure(cid, generation);
                            guard.finish(RegionFetch::Unavailable);
                            return Ok(RegionFetch::Unavailable);
                        }
                    };

                    // Acquire a render slot only for CPU/memory-heavy PNG decoding.
                    // If this returns `RenderBusy`, drop the flight without recording
                    // a region failure so waiting tiles can still retry.
                    let decode_slot = self.acquire_render_slot(deadline).await?;
                    let decoded = tokio::task::spawn_blocking(move || decode_region(&raw)).await;
                    drop(decode_slot);

                    match decoded {
                        Ok(Ok(region)) => {
                            let region = Arc::new(region);
                            self.sources.lock().insert(
                                cid.to_string(),
                                region.clone(),
                                region.bytes(),
                            );
                            self.failed_regions.lock().remove(cid);
                            guard.finish(RegionFetch::Ready(region.clone()));
                            return Ok(RegionFetch::Ready(region));
                        }
                        Ok(Err(e)) => {
                            tracing::warn!(
                                cx,
                                cy,
                                blob = %cid,
                                error = %format!("{e:#}"),
                                "satellite region unreadable; skipped"
                            );
                            self.record_region_failure(cid, generation);
                            guard.finish(RegionFetch::Unavailable);
                            return Ok(RegionFetch::Unavailable);
                        }
                        Err(e) => {
                            return Err(e).context("region decode task");
                        }
                    }
                }
            }
        }
    }

    #[cfg(test)]
    fn cached_sources(&self) -> usize {
        self.sources.lock().len()
    }

    #[cfg(test)]
    fn set_region_retry_after(&self, retry_after: Duration) {
        *self.region_retry_after.lock() = retry_after;
    }

    #[cfg(test)]
    fn set_region_retrieve_hook<F>(&self, hook: F)
    where
        F: Fn(
                String,
            ) -> std::pin::Pin<
                Box<dyn std::future::Future<Output = Option<anyhow::Result<Option<Bytes>>>> + Send>,
            > + Send
            + Sync
            + 'static,
    {
        *self.region_retrieve_hook.write() = Some(Arc::new(hook));
    }
}

fn decode_region(raw: &[u8]) -> anyhow::Result<Region> {
    // The declared size is checked before the decoder allocates for it.
    let (w, h) = png_dimensions(raw).context("region is not a PNG")?;
    let decoded = u64::from(w)
        .checked_mul(u64::from(h))
        .and_then(|pixels| pixels.checked_mul(4));
    anyhow::ensure!(
        decoded.is_some_and(|bytes| bytes <= REGION_DECODED_CAP),
        "region is {w}x{h}, which decodes past {REGION_DECODED_CAP} bytes"
    );
    let pm = Pixmap::decode_png(raw)
        .map_err(|e| anyhow::anyhow!("region is not a decodable PNG: {e}"))?;
    let (w, h) = (pm.width(), pm.height());
    Ok(Region {
        w,
        h,
        ppp: w as f64 / REGION_PARCELS,
        data: pm.take(),
    })
}

/// The tile's pixels before any region: the parcel base layer, or nothing.
fn new_canvas(z: i32, x: i32, y: i32, base: Option<&Grid>) -> Vec<u8> {
    let (wx0, _wx1, _wy0, wy1) = tile_world_bounds(z, x, y);
    let mut out = vec![0u8; (TILE_PX * TILE_PX * 4) as usize];
    if let Some(base) = base {
        paint_base(
            &mut out,
            base,
            wx0,
            wy1,
            parcels_per_tile(z) / TILE_PX as f64,
        );
    }
    out
}

fn encode_tile(out: Vec<u8>) -> Option<Vec<u8>> {
    Pixmap::from_vec(out, IntSize::from_wh(TILE_PX, TILE_PX)?)?
        .encode_png()
        .ok()
}

/// Paints `regions` over `out` in order; a tile painted in several calls is
/// the tile painted in one.
fn paint_regions(out: &mut [u8], z: i32, x: i32, y: i32, regions: &[(i32, i32, Arc<Region>)]) {
    let (wx0, _wx1, _wy0, wy1) = tile_world_bounds(z, x, y);

    let ppp_out = parcels_per_tile(z) / TILE_PX as f64;

    for (cx, cy, region) in regions {
        let (cx, cy) = (*cx, *cy);
        let rx0 = f64::from(cx - REGION_HALF);
        let ry_top = f64::from(cy + REGION_HALF + 1);
        let ry_bot = f64::from(cy - REGION_HALF);

        // Bounds below 0 clamp to 0, which leaves the same (possibly empty) range.
        let ox_lo = casts::f64_u32(((rx0 - wx0) / ppp_out).floor());
        let ox_hi = casts::f64_u32(((f64::from(cx + REGION_HALF + 1) - wx0) / ppp_out).ceil());
        let ox_hi = ox_hi.min(TILE_PX);
        let oy_lo = casts::f64_u32(((wy1 - ry_top) / ppp_out).floor());
        let oy_hi = casts::f64_u32(((wy1 - ry_bot) / ppp_out).ceil());
        let oy_hi = oy_hi.min(TILE_PX);

        let fp = ppp_out * region.ppp;
        let samples = casts::f64_i32(fp.round()).clamp(1, MAX_SAMPLES);

        for oy in oy_lo..oy_hi {
            let world_y = wy1 - (f64::from(oy) + 0.5) * ppp_out;
            for ox in ox_lo..ox_hi {
                let world_x = wx0 + (f64::from(ox) + 0.5) * ppp_out;

                let sc = (world_x - rx0) * region.ppp;
                let sr = (ry_top - world_y) * region.ppp;

                // `hit` counts samples that landed on rendered geometry; void samples
                // count toward `seen` only, so a pixel half on a building and half on
                // nothing blends the building over the base at 50%.
                let (mut r, mut g, mut b, mut a, mut hit, mut seen) =
                    (0u32, 0u32, 0u32, 0u32, 0u32, 0u32);
                for sy in 0..samples {
                    let fy = sr + (f64::from(sy) + 0.5) / f64::from(samples) * fp - fp / 2.0;
                    let Ok(py) = u32::try_from(casts::f64_i32(fy.floor())) else {
                        continue;
                    };
                    if py >= region.h {
                        continue;
                    }
                    for sx in 0..samples {
                        let fx = sc + (f64::from(sx) + 0.5) / f64::from(samples) * fp - fp / 2.0;
                        let Ok(px) = u32::try_from(casts::f64_i32(fx.floor())) else {
                            continue;
                        };
                        if px >= region.w {
                            continue;
                        }
                        let i = ((py * region.w + px) * 4) as usize;
                        seen += 1;
                        if region.data[i..i + 4] == VOID {
                            continue;
                        }
                        r += region.data[i] as u32;
                        g += region.data[i + 1] as u32;
                        b += region.data[i + 2] as u32;
                        a += region.data[i + 3] as u32;
                        hit += 1;
                    }
                }
                if hit == 0 {
                    continue;
                }
                let o = ((oy * TILE_PX + ox) * 4) as usize;
                let src = [
                    mean_u8(r, hit),
                    mean_u8(g, hit),
                    mean_u8(b, hit),
                    mean_u8(a, hit),
                ];
                if hit == seen || out[o + 3] == 0 {
                    out[o..o + 4].copy_from_slice(&src);
                } else {
                    // Coverage blend over whatever the base painted here.
                    for c in 0..4 {
                        let under = u32::from(out[o + c]);
                        let over = u32::from(src[c]);
                        out[o + c] = mean_u8(over * hit + under * (seen - hit), seen);
                    }
                }
            }
        }
    }
}

#[derive(Clone, Copy)]
struct XRun {
    px: i32,
    ox_start: usize,
    ox_end: usize,
    left_edge: bool,
}

#[inline]
fn fill_rgba_run(row: &mut [u8], ox_start: usize, ox_end: usize, color: [u8; 4]) {
    row[ox_start * 4..ox_end * 4]
        .as_chunks_mut::<4>()
        .0
        .fill(color);
}

/// Paint the parcel grid into a zeroed 256x256 RGBA canvas: colour by tile
/// type, transparent where the grid has no parcel. Parcels wider than
/// `GRID_MIN_PX` get a darker top/left edge unless that edge joins an estate
/// neighbour. Precomputes horizontal parcel runs and reuses identical scanlines
/// across zooms and negative/positive coordinates without allocating.
fn paint_base(out: &mut [u8], base: &Grid, wx0: f64, wy1: f64, ppp_out: f64) {
    let px_per_parcel = 1.0 / ppp_out;
    let grid = px_per_parcel >= GRID_MIN_PX;

    let mut runs = [XRun {
        px: 0,
        ox_start: 0,
        ox_end: 0,
        left_edge: false,
    }; TILE_DIM];
    let mut run_count = 0usize;
    for ox in 0..TILE_PX {
        let world_x = wx0 + (f64::from(ox) + 0.5) * ppp_out;
        let px = casts::f64_i32(world_x.floor());
        let left_edge = grid && (casts::f64_i32((wx0 + f64::from(ox) * ppp_out).floor()) != px);
        let ox_idx = ox as usize;
        if run_count > 0 && runs[run_count - 1].px == px && !left_edge {
            runs[run_count - 1].ox_end = ox_idx + 1;
        } else {
            runs[run_count] = XRun {
                px,
                ox_start: ox_idx,
                ox_end: ox_idx + 1,
                left_edge,
            };
            run_count += 1;
        }
    }

    let mut row_tiles: [Option<([u8; 4], bool, bool)>; TILE_DIM] = [None; TILE_DIM];
    let mut last_py: Option<i32> = None;
    let mut row_has_any = false;
    let mut last_rendered: Option<(i32, bool)> = None;
    let mut last_rendered_row = 0usize;

    for oy in 0..TILE_PX {
        let world_y = wy1 - (f64::from(oy) + 0.5) * ppp_out;
        let py = casts::f64_i32(world_y.floor());
        // Top edge of the parcel is its highest world row: the first pixel row that
        // maps into it.
        let top_edge = grid && (casts::f64_i32((wy1 - f64::from(oy) * ppp_out).floor()) != py);

        if last_py != Some(py) {
            last_py = Some(py);
            row_has_any = false;
            for i in 0..run_count {
                let px = runs[i].px;
                row_tiles[i] = base
                    .tiles
                    .get_at(px, py)
                    .map(|tile| (base_color(tile.tile_type), tile.top, tile.left));
                if row_tiles[i].is_some() {
                    row_has_any = true;
                }
            }
        }
        if !row_has_any {
            continue;
        }

        let row_start = (oy as usize) * ROW_BYTES;
        if last_rendered == Some((py, top_edge)) {
            out.copy_within(last_rendered_row..last_rendered_row + ROW_BYTES, row_start);
            continue;
        }

        let row = &mut out[row_start..row_start + ROW_BYTES];
        for i in 0..run_count {
            let Some((color, top, left)) = row_tiles[i] else {
                continue;
            };
            let run = runs[i];
            if top_edge && !top {
                fill_rgba_run(row, run.ox_start, run.ox_end, darken(color));
            } else if run.left_edge && !left {
                let dark = darken(color);
                let first = run.ox_start * 4;
                row[first..first + 4].copy_from_slice(&dark);
                if run.ox_start + 1 < run.ox_end {
                    fill_rgba_run(row, run.ox_start + 1, run.ox_end, color);
                }
            } else {
                fill_rgba_run(row, run.ox_start, run.ox_end, color);
            }
        }
        last_rendered = Some((py, top_edge));
        last_rendered_row = row_start;
    }
}

#[inline]
fn parcels_per_tile(z: i32) -> f64 {
    WORLD_PARCELS / (1i32 << z) as f64
}

fn tile_world_bounds(z: i32, x: i32, y: i32) -> (f64, f64, f64, f64) {
    let span = parcels_per_tile(z);
    let x0 = WORLD_MIN + x as f64 * span;
    let x1 = x0 + span;
    let y1 = WORLD_MAX - y as f64 * span;
    let y0 = y1 - span;
    (x0, x1, y0, y1)
}

/// `GET /satellite/{z}/{x}/{y}[.png|.jpg]` (at the root, the explore bundle's
/// path, and under `/api`, the gateway's). `.jpg` is the suffix /about
/// advertises when the satellite view is this node's own; the tile is a PNG
/// either way.
pub async fn tile(
    State(state): State<Shared>,
    Path((z, x, y_ext)): Path<(i32, i32, String)>,
) -> Response {
    let y_str = y_ext
        .strip_suffix(".png")
        .or_else(|| y_ext.strip_suffix(".jpg"))
        .unwrap_or(&y_ext);
    let Ok(y) = y_str.parse::<i32>() else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let base = state.map.snapshot();
    match state
        .satellite
        .render_tile(&state.content.storage, z, x, y, base)
        .await
    {
        Ok(Some(rendered)) => {
            let mut resp = Response::new(axum::body::Body::from(rendered.bytes));
            let h = resp.headers_mut();
            h.insert(header::CONTENT_TYPE, HeaderValue::from_static("image/png"));
            h.insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static(if rendered.complete {
                    CACHE_CONTROL
                } else {
                    "no-store"
                }),
            );
            resp
        }
        Ok(None) => StatusCode::NOT_FOUND.into_response(),
        Err(e) if e.is::<RenderBusy>() => super::map::busy("satellite renderer busy"),
        Err(e) => super::internal_error("rendering the satellite tile", format!("{e:#}")),
    }
}

/// The manifest: a JSON array of `[cx, cy]` region centres. Deduplicated and
/// sorted; a malformed entry or an out-of-range centre refuses the manifest.
pub fn parse_manifest(body: &[u8]) -> anyhow::Result<Vec<(i32, i32)>> {
    let pairs: Vec<(i64, i64)> =
        serde_json::from_slice(body).context("manifest is not a JSON array of [cx, cy] pairs")?;
    anyhow::ensure!(
        pairs.len() <= MANIFEST_MAX_REGIONS,
        "manifest lists {} regions, more than {MANIFEST_MAX_REGIONS}",
        pairs.len()
    );
    let mut out: Vec<(i32, i32)> = Vec::with_capacity(pairs.len());
    for (cx, cy) in pairs {
        anyhow::ensure!(
            (-(COORD_BOUND as i64)..=COORD_BOUND as i64).contains(&cx)
                && (-(COORD_BOUND as i64)..=COORD_BOUND as i64).contains(&cy),
            "manifest region {cx},{cy} is outside the world"
        );
        out.push((i32::try_from(cx)?, i32::try_from(cy)?));
    }
    out.sort_unstable();
    out.dedup();
    Ok(out)
}

/// PNG signature and IHDR dimensions, without decoding the image.
pub fn png_dimensions(body: &[u8]) -> Option<(u32, u32)> {
    const SIG: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
    if body.len() < 24 || &body[..8] != SIG || &body[12..16] != b"IHDR" {
        return None;
    }
    let w = u32::from_be_bytes(body[16..20].try_into().ok()?);
    let h = u32::from_be_bytes(body[20..24].try_into().ok()?);
    (w > 0 && h > 0).then_some((w, h))
}

/// cx, cy, variant, blob_cid, last_modified, etag, checked_at.
type HeldRow = (
    i32,
    i32,
    String,
    String,
    Option<String>,
    Option<String>,
    NaiveDateTime,
);

struct HeldRegion {
    blob_cid: String,
    last_modified: Option<String>,
    etag: Option<String>,
    checked_at: NaiveDateTime,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct PassCounts {
    pub listed: usize,
    pub fetched: usize,
    pub not_modified: usize,
    pub resumed_skips: usize,
    pub missing_thumbs: usize,
    pub retained_thumbs: usize,
    pub denied_absent: usize,
    pub denied_expired: usize,
    pub denied_missing_blob: usize,
    pub failed: usize,
    pub pruned: u64,
}

/// What the manifest GET answered, fetched ahead of the pass marker (see
/// [`run_pass`]).
enum Manifest {
    Regions(Vec<(i32, i32)>),
    /// The upstream does not hold a manifest (404, 403 or 410).
    Missing(StatusCode),
}

fn upstream_base(state: &Shared) -> anyhow::Result<String> {
    state
        .settings
        .satellite_upstream
        .as_deref()
        .map(|u| u.trim_end_matches('/').to_string())
        .context("SATELLITE_MIRROR_UPSTREAM_URL is unset: no satellite mirror")
}

async fn fetch_manifest(state: &Shared, manifest_url: &str) -> anyhow::Result<Manifest> {
    let reach = if state.settings.satellite_allow_private {
        mirror::Reach::PrivateAllowed
    } else {
        mirror::Reach::Public
    };
    match mirror::fetch_conditional(
        &state.http,
        &state.settings,
        manifest_url,
        None,
        None,
        MANIFEST_CAP,
        MANIFEST_TIMEOUT,
        reach,
    )
    .await?
    {
        Conditional::Fetched { body, .. } => Ok(Manifest::Regions(parse_manifest(&body)?)),
        Conditional::Missing(status) => Ok(Manifest::Missing(status)),
        Conditional::NotModified => anyhow::bail!(
            "{} answered 304 to an unconditional GET",
            mirror::shown(manifest_url)
        ),
    }
}

/// A 404 for the manifest, the one answer that means "not seeded" when this
/// node holds no region (a 403 is the bucket refusing to say, and any
/// transport error is reported through the marker).
fn manifest_not_found(manifest: &anyhow::Result<Manifest>) -> bool {
    matches!(manifest, Ok(Manifest::Missing(status)) if *status == StatusCode::NOT_FOUND)
}

async fn holds_any_region(pool: &PgPool) -> anyhow::Result<bool> {
    sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM explore.satellite_region)")
        .fetch_one(pool)
        .await
        .context("checking explore.satellite_region for held regions")
}

/// One pass (see the module doc); `now` is the pass clock.
///
/// The manifest is fetched ahead of the pass marker: a 404 over a tree this
/// node never seeded (`explore.satellite_region` empty) is not a pass at all,
/// nothing to mirror and nothing to keep, so the marker is neither started
/// nor completed and the job sees a plain Ok (no error backoff), with one
/// notice per process. Every other answer, a 404 over a seeded tree
/// included, is carried into the marker and reported as a failed pass.
pub async fn run_pass(state: &Shared, ctx: &JobContext, now: NaiveDateTime) -> anyhow::Result<()> {
    let window = state
        .settings
        .satellite_interval
        .max(Duration::from_secs(3600))
        * 4;
    let manifest_url = format!("{}/manifest.json", upstream_base(state)?);
    let manifest = fetch_manifest(state, &manifest_url).await;
    if manifest_not_found(&manifest) && !holds_any_region(&state.pool).await? {
        static NOT_SEEDED: std::sync::Once = std::sync::Once::new();
        NOT_SEEDED.call_once(|| {
            tracing::info!("satellite render tree not seeded (run catalyst-satellite-seed)")
        });
        ctx.progress(format!(
            "{MIRROR}: render tree not seeded (run catalyst-satellite-seed)"
        ));
        return Ok(());
    }
    mirror::run_resumable(&state.pool, MIRROR, ctx, now, window, |started_at| async move {
        let manifest = match manifest? {
            Manifest::Regions(regions) => regions,
            Manifest::Missing(status) => anyhow::bail!("{} answered {status}; keeping the held regions", mirror::shown(&manifest_url)),
        };
        let counts = pass_body(state, ctx, started_at, now, manifest).await?;
        tracing::info!(
            listed = counts.listed,
            fetched = counts.fetched,
            not_modified = counts.not_modified,
            resumed_skips = counts.resumed_skips,
            thumbs_absent = counts.missing_thumbs,
            thumbs_retained = counts.retained_thumbs,
            denied_absent = counts.denied_absent,
            denied_expired = counts.denied_expired,
            denied_missing_blob = counts.denied_missing_blob,
            pruned = counts.pruned,
            %started_at,
            "satellite regions mirrored"
        );
        ctx.progress(format!(
            "{MIRROR}: {} regions listed, {} fetched, {} unchanged, {} resumed, {} thumbs absent, {} denied thumbs retained, {} pruned",
            counts.listed, counts.fetched, counts.not_modified, counts.resumed_skips, counts.missing_thumbs, counts.retained_thumbs, counts.pruned
        ));
        Ok(mirror::PassOutcome { items: casts::len_i64(counts.listed), cursor: None })
    })
    .await
}

/// The body of a pass under its marker: `manifest` is what [`fetch_manifest`]
/// listed.
pub async fn pass_body(
    state: &Shared,
    ctx: &JobContext,
    started_at: NaiveDateTime,
    now: NaiveDateTime,
    manifest: Vec<(i32, i32)>,
) -> anyhow::Result<PassCounts> {
    let base = upstream_base(state)?;
    anyhow::ensure!(
        !manifest.is_empty(),
        "the manifest lists no regions; keeping the held regions"
    );

    let rows: Vec<HeldRow> = sqlx::query_as(
        "SELECT cx, cy, variant, blob_cid, last_modified, etag, checked_at FROM explore.satellite_region",
    )
    .fetch_all(&state.pool)
    .await
    .context("reading explore.satellite_region")?;
    let mut held: HashMap<(i32, i32, Variant), HeldRegion> = HashMap::new();
    for (cx, cy, v, blob_cid, last_modified, etag, checked_at) in rows {
        if let Some(v) = Variant::parse(&v) {
            held.insert(
                (cx, cy, v),
                HeldRegion {
                    blob_cid,
                    last_modified,
                    etag,
                    checked_at,
                },
            );
        }
    }

    let mut counts = PassCounts {
        listed: manifest.len(),
        ..Default::default()
    };
    // Use this attempt's clock even when the pass resumes an older start.
    let denial_grace = state
        .settings
        .satellite_interval
        .max(Duration::from_secs(60))
        .saturating_mul(4);
    let mut last_error: Option<String> = None;
    for &(cx, cy) in &manifest {
        for variant in Variant::ALL {
            anyhow::ensure!(
                !ctx.is_cancelled(),
                "cancelled after {} fetches; the next pass resumes",
                counts.fetched
            );
            let current = held.get(&(cx, cy, variant));
            if current.is_some_and(|h| h.checked_at >= started_at) {
                counts.resumed_skips += 1;
                continue;
            }
            let within_grace = current
                .is_some_and(|h| (now - h.checked_at).to_std().unwrap_or_default() < denial_grace);
            match mirror_region(state, &base, cx, cy, variant, current, within_grace).await {
                Ok(RegionOutcome::Fetched) => counts.fetched += 1,
                Ok(RegionOutcome::NotModified) => counts.not_modified += 1,
                Ok(RegionOutcome::ThumbRetained) => counts.retained_thumbs += 1,
                Ok(RegionOutcome::ThumbAbsent) => counts.missing_thumbs += 1,
                Ok(RegionOutcome::ThumbDeniedAbsent) => {
                    counts.missing_thumbs += 1;
                    counts.denied_absent += 1;
                }
                Ok(RegionOutcome::ThumbExpired) => {
                    counts.missing_thumbs += 1;
                    counts.denied_expired += 1;
                }
                Ok(RegionOutcome::ThumbBlobLost) => {
                    counts.missing_thumbs += 1;
                    counts.denied_missing_blob += 1;
                }
                Err(e) => {
                    counts.failed += 1;
                    let message = format!("{cx},{cy} {}: {e:#}", variant.as_str());
                    tracing::warn!(cx, cy, variant = variant.as_str(), error = %message, "satellite region not mirrored");
                    last_error = Some(message);
                }
            }
        }
        ctx.progress(format!(
            "{MIRROR}: at region {cx},{cy}; {} fetched, {} unchanged, {} failed",
            counts.fetched, counts.not_modified, counts.failed
        ));
    }
    if counts.retained_thumbs + counts.denied_expired + counts.denied_missing_blob > 0 {
        tracing::warn!(
            retained = counts.retained_thumbs,
            absent = counts.denied_absent,
            expired = counts.denied_expired,
            missing_blob = counts.denied_missing_blob,
            "upstream denied satellite thumbnails with HTTP 403"
        );
    } else if counts.denied_absent > 0 {
        tracing::debug!(
            absent = counts.denied_absent,
            "upstream returned HTTP 403 for absent optional satellite thumbnails"
        );
    }
    if counts.failed > 0 {
        tracing::warn!(
            failed = counts.failed,
            fetched = counts.fetched,
            not_modified = counts.not_modified,
            resumed_skips = counts.resumed_skips,
            "satellite pass incomplete"
        );
        state.satellite.load(&state.pool).await?;
        anyhow::bail!(
            "{} region fetches failed (last: {}); the next pass retries them",
            counts.failed,
            last_error.unwrap_or_default()
        );
    }

    let held_full = held.keys().filter(|(_, _, v)| *v == Variant::Full).count();
    let listed: HashSet<(i32, i32)> = manifest.iter().copied().collect();
    let stale = held
        .keys()
        .filter(|(cx, cy, _)| !listed.contains(&(*cx, *cy)))
        .count();
    if stale > 0 {
        if manifest.len() * 2 < held_full {
            tracing::warn!(
                listed = manifest.len(),
                held = held_full,
                "the manifest lists fewer than half the held regions; not pruning"
            );
        } else {
            let (xs, ys): (Vec<i32>, Vec<i32>) = manifest.iter().copied().unzip();
            counts.pruned = sqlx::query(
                "DELETE FROM explore.satellite_region r
                 WHERE NOT EXISTS (SELECT 1 FROM unnest($1::int[], $2::int[]) AS m(cx, cy) WHERE m.cx = r.cx AND m.cy = r.cy)",
            )
            .bind(&xs)
            .bind(&ys)
            .execute(&state.pool)
            .await
            .context("pruning the regions the manifest no longer lists")?
            .rows_affected();
        }
    }
    state.satellite.load(&state.pool).await?;
    Ok(counts)
}

enum RegionOutcome {
    Fetched,
    NotModified,
    ThumbAbsent,
    ThumbRetained,
    ThumbDeniedAbsent,
    ThumbExpired,
    ThumbBlobLost,
}

async fn mirror_region(
    state: &Shared,
    base: &str,
    cx: i32,
    cy: i32,
    variant: Variant,
    current: Option<&HeldRegion>,
    within_grace: bool,
) -> anyhow::Result<RegionOutcome> {
    let url = format!("{base}/{}", variant.upstream_path(cx, cy));
    // Validators only for a copy the store still holds: a blob lost from the
    // store must be fetched again, never confirmed by a 304.
    let usable = match current {
        Some(h) => state
            .content
            .storage
            .exist(&h.blob_cid)
            .await
            .context("probing the held region blob")?,
        None => false,
    };
    let (etag, last_modified) = match (usable, current) {
        (true, Some(h)) => (h.etag.as_deref(), h.last_modified.as_deref()),
        _ => (None, None),
    };
    let reach = if state.settings.satellite_allow_private {
        mirror::Reach::PrivateAllowed
    } else {
        mirror::Reach::Public
    };
    match mirror::fetch_conditional(
        &state.http,
        &state.settings,
        &url,
        etag,
        last_modified,
        REGION_CAP,
        REGION_TIMEOUT,
        reach,
    )
    .await?
    {
        Conditional::NotModified => {
            touch_region(&state.pool, cx, cy, variant).await?;
            Ok(RegionOutcome::NotModified)
        }
        Conditional::Missing(status) if variant == Variant::Thumb => {
            // Buckets may answer 403 for a missing key. Keep a recently
            // confirmed thumbnail without making a denial a successful check.
            if status == StatusCode::FORBIDDEN {
                let Some(row) = current else {
                    return Ok(RegionOutcome::ThumbDeniedAbsent);
                };
                if usable && within_grace {
                    return Ok(RegionOutcome::ThumbRetained);
                }
                // A concurrent fetch may have refreshed or replaced this copy.
                let dropped = sqlx::query(
                    "DELETE FROM explore.satellite_region
                      WHERE cx = $1 AND cy = $2 AND variant = 'thumb'
                        AND blob_cid = $3 AND checked_at = $4",
                )
                .bind(cx)
                .bind(cy)
                .bind(&row.blob_cid)
                .bind(row.checked_at)
                .execute(&state.pool)
                .await
                .context("dropping a denied thumbnail")?;
                return Ok(if dropped.rows_affected() == 0 {
                    RegionOutcome::ThumbRetained
                } else if usable {
                    RegionOutcome::ThumbExpired
                } else {
                    RegionOutcome::ThumbBlobLost
                });
            }
            sqlx::query(
                "DELETE FROM explore.satellite_region WHERE cx = $1 AND cy = $2 AND variant = 'thumb'",
            )
            .bind(cx)
            .bind(cy)
            .execute(&state.pool)
            .await
            .context("dropping an absent thumbnail")?;
            tracing::debug!(cx, cy, %status, "no thumbnail upstream");
            Ok(RegionOutcome::ThumbAbsent)
        }
        Conditional::Missing(status) => anyhow::bail!("{} answered {status}", mirror::shown(&url)),
        Conditional::Fetched {
            body,
            etag,
            last_modified,
            ..
        } => {
            let (width, height) = png_dimensions(&body)
                .with_context(|| format!("{} is not a PNG", mirror::shown(&url)))?;
            let (width, height) = (i32::try_from(width), i32::try_from(height));
            let (Ok(width), Ok(height)) = (width, height) else {
                anyhow::bail!("{} is too large for a region", mirror::shown(&url));
            };
            let body = Bytes::from(body);
            let (check, cid) = {
                let body = body.clone();
                tokio::task::spawn_blocking(move || {
                    (
                        decode_region(&body).map(|_| ()),
                        crate::auth::hash::hash_bytes_v1(&body),
                    )
                })
                .await
                .context("region verify task")?
            };
            check.with_context(|| mirror::shown(&url))?;
            if !state
                .content
                .storage
                .exist(&cid)
                .await
                .context("probing the region blob")?
            {
                state
                    .content
                    .storage
                    .store(&cid, body.clone())
                    .await
                    .context("storing the region blob")?;
            }
            sqlx::query(
                "INSERT INTO explore.satellite_region
                     (cx, cy, variant, blob_cid, byte_size, width, height, last_modified, etag, fetched_at, checked_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, timezone('UTC', now()), timezone('UTC', now()))
                 ON CONFLICT (cx, cy, variant) DO UPDATE
                 SET blob_cid = EXCLUDED.blob_cid, byte_size = EXCLUDED.byte_size, width = EXCLUDED.width,
                     height = EXCLUDED.height, last_modified = EXCLUDED.last_modified, etag = EXCLUDED.etag,
                     fetched_at = EXCLUDED.fetched_at, checked_at = EXCLUDED.checked_at",
            )
            .bind(cx)
            .bind(cy)
            .bind(variant.as_str())
            .bind(&cid)
            .bind(casts::len_i64(body.len()))
            .bind(width)
            .bind(height)
            .bind(last_modified)
            .bind(etag)
            .execute(&state.pool)
            .await
            .context("recording the region")?;
            Ok(RegionOutcome::Fetched)
        }
    }
}

async fn touch_region(pool: &PgPool, cx: i32, cy: i32, variant: Variant) -> anyhow::Result<()> {
    sqlx::query("UPDATE explore.satellite_region SET checked_at = timezone('UTC', now()) WHERE cx = $1 AND cy = $2 AND variant = $3")
        .bind(cx)
        .bind(cy)
        .bind(variant.as_str())
        .execute(pool)
        .await
        .context("restamping the region")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::map::tiles::Tile;

    #[tokio::test]
    async fn an_unchanged_satellite_revision_skips_the_region_scan() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let state = SatelliteState::new(1 << 20, 64);
        state.load(&pool).await.unwrap();
        let mut tx = pool.begin().await.unwrap();
        sqlx::query("LOCK TABLE explore.satellite_region IN ACCESS EXCLUSIVE MODE")
            .execute(&mut *tx)
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(1), state.load(&pool))
            .await
            .expect("an unchanged revision reads no region rows")
            .unwrap();
        tx.rollback().await.unwrap();
        sqlx::query("INSERT INTO explore.satellite_region(cx,cy,variant,blob_cid,byte_size,width,height,fetched_at,checked_at) VALUES(0,0,'full','changed',1,1,1,now(),now())")
            .execute(&pool).await.unwrap();
        state.load(&pool).await.unwrap();
        assert_eq!(state.region_count(), 1);
        sqlx::query("TRUNCATE explore.satellite_region")
            .execute(&pool)
            .await
            .unwrap();
        state.load(&pool).await.unwrap();
        assert_eq!(state.region_count(), 0);
    }

    fn grid(tiles: &[(i32, i32, &str)], stamp: i64) -> Arc<Grid> {
        let tiles = tiles
            .iter()
            .map(|&(x, y, t)| {
                let tile: Tile = serde_json::from_value(serde_json::json!({
                    "id": format!("{x},{y}"), "x": x, "y": y, "type": t,
                    "top": false, "left": false, "topLeft": false, "updatedAt": stamp,
                }))
                .unwrap();
                (format!("{x},{y}"), tile)
            })
            .collect();
        Arc::new(Grid::from_tiles(
            tiles,
            stamp,
            chrono::Utc::now().naive_utc(),
        ))
    }

    fn pixel(png: &[u8], x: u32, y: u32) -> [u8; 4] {
        let pm = Pixmap::decode_png(png).unwrap();
        let i = ((y * pm.width() + x) * 4) as usize;
        pm.data()[i..i + 4].try_into().unwrap()
    }

    struct Tmp(std::path::PathBuf);

    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    async fn storage() -> (Storage, Tmp) {
        let dir = std::env::temp_dir().join(format!(
            "catalyst-satellite-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        (Storage::from_config(&dir).await.unwrap(), Tmp(dir))
    }

    #[tokio::test]
    async fn warm_hit_skips_overlap_scan() {
        let (store, _tmp) = storage().await;
        let st = SatelliteState::new(1 << 20, 64);
        st.install(
            (0..50)
                .map(|i| (10_000 + i, 10_000, Variant::Full, format!("bafy{i}")))
                .collect(),
        );

        st.overlap_scans
            .store(0, std::sync::atomic::Ordering::Relaxed);
        let first = st.tile_png(&store, 9, 0, 0, None).await.unwrap().unwrap();
        assert_eq!(
            st.overlap_scans.load(std::sync::atomic::Ordering::Relaxed),
            50,
            "cold miss must scan every seeded region"
        );

        st.overlap_scans
            .store(0, std::sync::atomic::Ordering::Relaxed);
        let second = st.tile_png(&store, 9, 0, 0, None).await.unwrap().unwrap();
        assert_eq!(
            st.overlap_scans.load(std::sync::atomic::Ordering::Relaxed),
            0,
            "warm hit must not run the overlap scan"
        );
        assert_eq!(
            first.as_ptr(),
            second.as_ptr(),
            "the warm hit is the cached bytes"
        );
    }

    // z=9 tiles are one parcel each; tile (256, 255) is parcel (0, 0).
    #[tokio::test]
    async fn base_layer_paints_parcels_and_leaves_the_rest_clear() {
        let (store, _tmp) = storage().await;
        let st = SatelliteState::new(1 << 20, 64);
        let base = grid(&[(0, 0, "road")], 1);
        let road = st
            .tile_png(&store, 9, 256, 255, Some(base.clone()))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(pixel(&road, 128, 128), base_color(TileType::Road));
        let outside = st
            .tile_png(&store, 9, 0, 0, Some(base))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(pixel(&outside, 128, 128)[3], 0, "no parcel -> transparent");

        // A newer grid must not be served from the tile cache.
        let base2 = grid(&[(0, 0, "plaza")], 2);
        let plaza = st
            .tile_png(&store, 9, 256, 255, Some(base2))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(pixel(&plaza, 128, 128), base_color(TileType::Plaza));
    }

    pub(crate) fn void_region_with_white_origin() -> Vec<u8> {
        // Region (0,0) covers parcels -8..=8; paint it all VOID except one white parcel.
        let px = 17 * 4;
        let mut pm = Pixmap::new(px, px).unwrap();
        for p in pm.data_mut().as_chunks_mut::<4>().0 {
            p.copy_from_slice(&VOID);
        }
        let white = tiny_skia::Paint {
            shader: tiny_skia::Shader::SolidColor(tiny_skia::Color::WHITE),
            ..Default::default()
        };
        // Parcel (0,0) sits 8 parcels from the region's left and top edges.
        pm.fill_rect(
            tiny_skia::Rect::from_xywh(32.0, 32.0, 4.0, 4.0).unwrap(),
            &white,
            tiny_skia::Transform::identity(),
            None,
        );
        pm.encode_png().unwrap()
    }

    #[tokio::test]
    async fn void_render_pixels_show_the_base_layer() {
        let (store, _tmp) = storage().await;
        let png = void_region_with_white_origin();
        let cid = crate::auth::hash::hash_bytes_v1(&png);
        store.store(&cid, Bytes::from(png)).await.unwrap();

        let st = SatelliteState::new(1 << 20, 64);
        st.install(vec![(0, 0, Variant::Full, cid)]);
        let base = grid(&[(0, 0, "road"), (1, 0, "plaza")], 1);
        let rendered = st
            .tile_png(&store, 9, 256, 255, Some(base.clone()))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(pixel(&rendered, 128, 128), [255, 255, 255, 255]);
        let void = st
            .tile_png(&store, 9, 257, 255, Some(base))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(pixel(&void, 128, 128), base_color(TileType::Plaza));
        assert_eq!(st.cached_sources(), 1, "both tiles decoded the region once");
    }

    #[tokio::test]
    async fn a_new_region_set_moves_the_generation_and_misses_the_output_cache() {
        let (store, _tmp) = storage().await;
        let png = void_region_with_white_origin();
        let cid = crate::auth::hash::hash_bytes_v1(&png);
        store.store(&cid, Bytes::from(png)).await.unwrap();
        let st = SatelliteState::new(1 << 20, 64);
        st.install(vec![]);
        let g0 = st.generation();
        let before = st
            .tile_png(&store, 9, 256, 255, None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(pixel(&before, 128, 128)[3], 0);
        st.install(vec![(0, 0, Variant::Full, cid.clone())]);
        assert_eq!(st.generation(), g0 + 1);
        let after = st
            .tile_png(&store, 9, 256, 255, None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(pixel(&after, 128, 128), [255, 255, 255, 255]);
        st.install(vec![(0, 0, Variant::Full, cid)]);
        assert_eq!(st.generation(), g0 + 1, "the same set keeps the generation");
    }

    #[tokio::test]
    async fn zooms_up_to_four_sample_the_thumbnail_and_a_missing_blob_is_skipped() {
        let (store, _tmp) = storage().await;
        let full = void_region_with_white_origin();
        let full_cid = crate::auth::hash::hash_bytes_v1(&full);
        store.store(&full_cid, Bytes::from(full)).await.unwrap();
        let st = SatelliteState::new(1 << 20, 64);
        st.install(vec![
            (0, 0, Variant::Full, full_cid),
            (
                0,
                0,
                Variant::Thumb,
                "bafkreiabsentthumbnailblobthatthestoredoesnothold".into(),
            ),
        ]);
        let low = st.tile_png(&store, 4, 8, 7, None).await.unwrap().unwrap();
        assert_eq!(
            pixel(&low, 0, 0)[3],
            0,
            "the absent thumbnail is skipped, not replaced by the full render"
        );
        assert_eq!(st.cached_sources(), 0);
        st.tile_png(&store, 9, 256, 255, None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(st.cached_sources(), 1, "zoom 9 samples the full render");
    }

    #[tokio::test]
    async fn out_of_pyramid_tiles_are_none() {
        let (store, _tmp) = storage().await;
        let st = SatelliteState::new(1 << 20, 64);
        for (z, x, y) in [
            (-1, 0, 0),
            (10, 0, 0),
            (0, 1, 0),
            (0, 0, 1),
            (3, -1, 0),
            (3, 8, 0),
        ] {
            assert!(
                st.tile_png(&store, z, x, y, None).await.unwrap().is_none(),
                "{z}/{x}/{y}"
            );
        }
        assert!(st.tile_png(&store, 0, 0, 0, None).await.unwrap().is_some());
    }

    #[test]
    fn the_manifest_is_a_bounded_list_of_region_centres() {
        assert_eq!(
            parse_manifest(b"[[17,0],[-153,153],[17,0]]").unwrap(),
            vec![(-153, 153), (17, 0)]
        );
        assert_eq!(parse_manifest(b"[]").unwrap(), vec![]);
        for bad in [
            &b"{}"[..],
            b"[[1]]",
            b"[[1,2,3]]",
            b"[[\"a\",1]]",
            b"[[600,0]]",
            b"not json",
        ] {
            assert!(
                parse_manifest(bad).is_err(),
                "{}",
                String::from_utf8_lossy(bad)
            );
        }
    }

    #[test]
    fn only_a_manifest_404_can_mean_not_seeded() {
        assert!(manifest_not_found(&Ok(Manifest::Missing(
            StatusCode::NOT_FOUND
        ))));
        assert!(!manifest_not_found(&Ok(Manifest::Missing(
            StatusCode::FORBIDDEN
        ))));
        assert!(!manifest_not_found(&Ok(Manifest::Missing(
            StatusCode::GONE
        ))));
        assert!(!manifest_not_found(&Ok(Manifest::Regions(vec![(17, 0)]))));
        assert!(!manifest_not_found(&Ok(Manifest::Regions(Vec::new()))));
        assert!(!manifest_not_found(&Err(anyhow::anyhow!(
            "connect timeout"
        ))));
    }

    #[test]
    fn png_dimensions_read_the_ihdr_only() {
        let png = void_region_with_white_origin();
        assert_eq!(png_dimensions(&png), Some((68, 68)));
        assert_eq!(png_dimensions(b"GIF89a....................."), None);
        assert_eq!(png_dimensions(&png[..20]), None);
    }

    #[test]
    fn a_region_declaring_more_than_the_decoded_cap_is_refused_before_decoding() {
        let mut png = void_region_with_white_origin();
        assert!(decode_region(&png).is_ok());
        // 60000 x 60000 in the IHDR: 14.4 GB of RGBA.
        png[16..20].copy_from_slice(&60_000u32.to_be_bytes());
        png[20..24].copy_from_slice(&60_000u32.to_be_bytes());
        let refused = decode_region(&png).err().expect("an oversized region");
        assert!(refused.to_string().contains("decodes past"), "{refused}");
    }

    #[test]
    fn a_region_whose_declared_size_overflows_is_refused() {
        let mut png = void_region_with_white_origin();
        // 2^31 x 2^31 x 4 is 2^64: the product must not wrap to a small size.
        png[16..20].copy_from_slice(&(1u32 << 31).to_be_bytes());
        png[20..24].copy_from_slice(&(1u32 << 31).to_be_bytes());
        let refused = decode_region(&png).err().expect("an oversized region");
        assert!(refused.to_string().contains("decodes past"), "{refused}");
    }

    /// A region of one opaque colour, 4 px a parcel.
    fn solid_region(color: tiny_skia::Color) -> Vec<u8> {
        let mut pm = Pixmap::new(17 * 4, 17 * 4).unwrap();
        pm.fill(color);
        pm.encode_png().unwrap()
    }

    /// Two regions that overlap on parcels 0..=8: the later one paints over
    /// the earlier, so their order shows in the tile.
    fn overlapping_regions() -> [(i32, i32, Vec<u8>); 2] {
        [
            (
                0,
                0,
                solid_region(tiny_skia::Color::from_rgba8(200, 0, 0, 255)),
            ),
            (
                8,
                0,
                solid_region(tiny_skia::Color::from_rgba8(0, 0, 200, 255)),
            ),
        ]
    }

    #[test]
    fn regions_painted_in_batches_match_one_pass() {
        let regions = overlapping_regions()
            .map(|(cx, cy, png)| (cx, cy, Arc::new(decode_region(&png).unwrap())));
        let base = grid(&[(0, 0, "road"), (17, 0, "plaza")], 1);
        let (z, x, y) = (4, 8, 7);

        let mut whole = new_canvas(z, x, y, Some(&base));
        paint_regions(&mut whole, z, x, y, &regions);

        let mut batched = new_canvas(z, x, y, Some(&base));
        paint_regions(&mut batched, z, x, y, &regions[..1]);
        paint_regions(&mut batched, z, x, y, &regions[1..]);
        assert_eq!(batched, whole);

        let mut reversed = new_canvas(z, x, y, Some(&base));
        paint_regions(&mut reversed, z, x, y, &regions[1..]);
        paint_regions(&mut reversed, z, x, y, &regions[..1]);
        assert_ne!(reversed, whole, "the overlap shows the paint order");
    }

    #[tokio::test]
    async fn a_tile_rendered_in_several_batches_is_the_tile_rendered_in_one() {
        let (store, _tmp) = storage().await;
        let mut rows = Vec::new();
        for (cx, cy, png) in overlapping_regions() {
            let cid = crate::auth::hash::hash_bytes_v1(&png);
            store.store(&cid, Bytes::from(png)).await.unwrap();
            rows.push((cx, cy, Variant::Full, cid));
        }
        let base = grid(&[(0, 0, "road")], 1);

        let one = SatelliteState::new(1 << 20, 64);
        one.install(rows.clone());
        let whole = one
            .tile_png(&store, 5, 16, 15, Some(base.clone()))
            .await
            .unwrap()
            .unwrap();

        // Every region closes a batch.
        let mut several = SatelliteState::new(1 << 20, 64);
        several.render_batch_bytes = 1;
        several.install(rows);
        let batched = several
            .tile_png(&store, 5, 16, 15, Some(base))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(batched, whole);
        assert_eq!(pixel(&whole, 4, 250), [0, 0, 200, 255], "the later region");
    }

    #[tokio::test(start_paused = true)]
    async fn a_miss_with_every_render_slot_taken_answers_busy_at_the_deadline() {
        let (store, _tmp) = storage().await;
        let st = SatelliteState::new(1 << 20, 64);
        // The blob is never read: the miss gives up before its first region.
        st.install(vec![(0, 0, Variant::Full, "absent".to_string())]);
        let _taken = st
            .renders
            .acquire_many(u32::try_from(MAX_CONCURRENT_RENDERS).unwrap())
            .await
            .unwrap();
        let started = tokio::time::Instant::now();
        // Three misses on one tile wait behind each other and one deadline.
        let misses =
            futures::future::join_all((0..3).map(|_| st.tile_png(&store, 9, 256, 255, None)));
        for miss in misses.await {
            assert!(miss.expect_err("a busy renderer").is::<RenderBusy>());
        }
        assert_eq!(started.elapsed(), RENDER_QUEUE_WAIT);
    }

    #[test]
    fn the_lru_keeps_the_newest_entry_and_evicts_the_least_recent() {
        let mut lru: Lru<u32, u32> = Lru::new(10);
        lru.insert(1, 1, 4);
        lru.insert(2, 2, 4);
        assert_eq!(lru.get(&1), Some(1));
        lru.insert(3, 3, 4);
        assert_eq!(
            (lru.get(&2), lru.get(&1), lru.get(&3)),
            (None, Some(1), Some(3))
        );
        lru.insert(4, 4, 100);
        assert_eq!(
            (lru.len(), lru.get(&4)),
            (1, Some(4)),
            "an entry over budget still stays alone"
        );
    }

    /// Reference pixel-by-pixel base layer sampler used to verify exact RGBA
    /// parity of the run-based, row-reusing implementation.
    fn paint_base_reference(out: &mut [u8], base: &Grid, wx0: f64, wy1: f64, ppp_out: f64) {
        let px_per_parcel = 1.0 / ppp_out;
        let grid = px_per_parcel >= GRID_MIN_PX;
        for oy in 0..TILE_PX {
            let world_y = wy1 - (f64::from(oy) + 0.5) * ppp_out;
            let py = casts::f64_i32(world_y.floor());
            let top_edge = grid && (casts::f64_i32((wy1 - f64::from(oy) * ppp_out).floor()) != py);
            for ox in 0..TILE_PX {
                let world_x = wx0 + (f64::from(ox) + 0.5) * ppp_out;
                let px = casts::f64_i32(world_x.floor());
                let Some(tile) = base
                    .tiles
                    .get(&crate::api::map::tiles::coords_to_id(px, py))
                else {
                    continue;
                };
                let color = base_color(tile.tile_type);
                let left_edge =
                    grid && (casts::f64_i32((wx0 + f64::from(ox) * ppp_out).floor()) != px);
                let c = if (top_edge && !tile.top) || (left_edge && !tile.left) {
                    darken(color)
                } else {
                    color
                };
                let o = ((oy * TILE_PX + ox) * 4) as usize;
                out[o..o + 4].copy_from_slice(&c);
            }
        }
    }

    #[test]
    fn base_layer_sampling_matches_reference_across_all_zooms_and_signs() {
        let mut tiles = HashMap::new();
        // Populate negative corners, origin cluster, positive corners, and sparse pockets.
        let regions: &[(std::ops::RangeInclusive<i32>, std::ops::RangeInclusive<i32>)] = &[
            (-256..=-240, -256..=-240),
            (-256..=-240, 240..=255),
            (-18..=18, -18..=18),
            (140..=155, -155..=-140),
            (240..=255, 240..=255),
        ];
        for (xr, yr) in regions {
            for x in xr.clone() {
                for y in yr.clone() {
                    // Leave gaps so both hits and misses occur within tiles.
                    if (x * 7 + y * 13).rem_euclid(5) == 0 {
                        continue;
                    }
                    let id = crate::api::map::tiles::coords_to_id(x, y);
                    let kind = match (x.rem_euclid(5), y.rem_euclid(3)) {
                        (0, _) => "road",
                        (1, _) => "plaza",
                        (2, _) => "district",
                        (3, _) => "owned",
                        _ => "unowned",
                    };
                    let tile: Tile = serde_json::from_value(serde_json::json!({
                        "id": id,
                        "x": x,
                        "y": y,
                        "type": kind,
                        "top": x.rem_euclid(2) == 0,
                        "left": y.rem_euclid(2) == 0,
                        "topLeft": (x + y).rem_euclid(2) == 0,
                        "updatedAt": 1,
                    }))
                    .unwrap();
                    tiles.insert(id, tile);
                }
            }
        }
        let populated = Arc::new(Grid::from_tiles(tiles, 1, chrono::Utc::now().naive_utc()));
        let empty = Arc::new(Grid::from_tiles(
            HashMap::new(),
            1,
            chrono::Utc::now().naive_utc(),
        ));

        for z in 0..=MAX_ZOOM {
            let n = 1i32 << z;
            let ppp_out = parcels_per_tile(z) / f64::from(TILE_PX);
            // Sample negative-world corner, origin neighbourhood, positive-world corner,
            // and an empty ocean quadrant at every zoom level.
            let coords = [
                (0, 0),
                (0, n - 1),
                (n / 2, n / 2),
                ((n / 2).saturating_sub(1), (n / 2).saturating_sub(1)),
                (n - 1, 0),
                (n - 1, n - 1),
                (n / 4, n / 4),
            ];
            for &(tx, ty) in &coords {
                if tx >= n || ty >= n {
                    continue;
                }
                let (wx0, _wx1, _wy0, wy1) = tile_world_bounds(z, tx, ty);
                for (label, g) in [("populated", &populated), ("empty", &empty)] {
                    let mut actual = vec![0u8; (TILE_PX * TILE_PX * 4) as usize];
                    let mut expected = vec![0u8; (TILE_PX * TILE_PX * 4) as usize];
                    paint_base(&mut actual, g, wx0, wy1, ppp_out);
                    paint_base_reference(&mut expected, g, wx0, wy1, ppp_out);
                    assert_eq!(actual, expected, "{label} z={z} tile=({tx},{ty})");
                }
            }
        }
    }

    #[tokio::test]
    async fn base_cache_survives_price_only_updates_and_invalidates_on_land_changes() {
        let (store, _tmp) = storage().await;
        let st = SatelliteState::new(1 << 20, 64);

        let make_grid = |kind: &str, top: bool, price: Option<f64>, stamp: i64| {
            let mut tiles = HashMap::new();
            let tile: Tile = serde_json::from_value(serde_json::json!({
                "id": "0,0",
                "x": 0,
                "y": 0,
                "type": kind,
                "top": top,
                "left": false,
                "topLeft": false,
                "price": price,
                "updatedAt": stamp,
            }))
            .unwrap();
            tiles.insert("0,0".to_string(), tile);
            Arc::new(Grid::from_tiles(
                tiles,
                stamp,
                chrono::Utc::now().naive_utc(),
            ))
        };

        let g1 = make_grid("owned", false, Some(1000.0), 1);
        let t1 = st
            .tile_png(&store, 9, 256, 255, Some(g1.clone()))
            .await
            .unwrap()
            .unwrap();

        // Price and timestamp change moves content_tag but keeps land_version/land_tag.
        let g2 = make_grid("owned", false, Some(2500.0), 2);
        assert_ne!(g1.content_tag, g2.content_tag);
        assert_eq!(g1.land_tag, g2.land_tag);
        let t2 = st
            .tile_png(&store, 9, 256, 255, Some(g2))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            t1.as_ptr(),
            t2.as_ptr(),
            "price-only update must hit cached satellite tile"
        );

        // Changing an estate join flag changes land_tag and repaints the top edge.
        let g3 = make_grid("owned", true, Some(2500.0), 3);
        assert_ne!(g1.land_tag, g3.land_tag);
        let t3 = st
            .tile_png(&store, 9, 256, 255, Some(g3))
            .await
            .unwrap()
            .unwrap();
        assert_ne!(t1.as_ptr(), t3.as_ptr());
        assert_eq!(pixel(&t1, 128, 0), darken(base_color(TileType::Owned)));
        assert_eq!(pixel(&t3, 128, 0), base_color(TileType::Owned));
    }

    #[tokio::test(start_paused = true)]
    async fn incomplete_tile_is_not_cached_and_recovers_after_blob_restore_and_price_update() {
        let state = crate::api::tests_support::state_without_db().await;
        let png = void_region_with_white_origin();
        let cid = crate::auth::hash::hash_bytes_v1(&png);
        state
            .satellite
            .install(vec![(0, 0, Variant::Full, cid.clone())]);
        let gen_before = state.satellite.generation();

        let make_grid = |price: f64, stamp: i64| {
            let mut tiles = HashMap::new();
            let tile: Tile = serde_json::from_value(serde_json::json!({
                "id": "0,0",
                "x": 0,
                "y": 0,
                "type": "road",
                "top": false,
                "left": false,
                "topLeft": false,
                "price": price,
                "updatedAt": stamp,
            }))
            .unwrap();
            tiles.insert("0,0".to_string(), tile);
            Grid::from_tiles(tiles, stamp, chrono::Utc::now().naive_utc())
        };

        let g1 = make_grid(1000.0, 1);
        let land_tag_1 = g1.land_tag;
        let content_tag_1 = g1.content_tag;
        state.map.set(g1);

        // Missing region blob: partial base-only tile returned, neither LRU-cached nor HTTP-cached.
        let missing_resp = tile(State(state.clone()), Path((9, 256, "255.png".into()))).await;
        assert_eq!(missing_resp.status(), StatusCode::OK);
        assert_eq!(missing_resp.headers()[header::CACHE_CONTROL], "no-store");
        let missing_body = axum::body::to_bytes(missing_resp.into_body(), 1 << 20)
            .await
            .unwrap();
        assert_eq!(pixel(&missing_body, 128, 128), base_color(TileType::Road));
        assert_eq!(
            state.satellite.output.lock().len(),
            0,
            "missing-blob partial tile must not be inserted into output cache"
        );

        // Corrupt/unreadable region blob: advance past the short retry window so
        // storage is re-read and decode failure is exercised directly.
        tokio::time::advance(REGION_RETRY_AFTER).await;
        state
            .content
            .storage
            .store(&cid, Bytes::from_static(b"not-a-png"))
            .await
            .unwrap();
        let corrupt_resp = tile(State(state.clone()), Path((9, 256, "255.png".into()))).await;
        assert_eq!(corrupt_resp.status(), StatusCode::OK);
        assert_eq!(corrupt_resp.headers()[header::CACHE_CONTROL], "no-store");
        let corrupt_body = axum::body::to_bytes(corrupt_resp.into_body(), 1 << 20)
            .await
            .unwrap();
        assert_eq!(pixel(&corrupt_body, 128, 128), base_color(TileType::Road));
        assert_eq!(
            state.satellite.output.lock().len(),
            0,
            "unreadable-blob partial tile must not be inserted into output cache"
        );

        // Restore the valid blob under the exact same CID (generation unchanged) and
        // apply a price-only grid update (land_tag unchanged, content_tag changed).
        state.content.storage.delete(&cid).await.unwrap();
        state
            .content
            .storage
            .store(&cid, Bytes::from(png))
            .await
            .unwrap();
        let g2 = make_grid(2500.0, 2);
        assert_eq!(g2.land_tag, land_tag_1);
        assert_ne!(g2.content_tag, content_tag_1);
        state.map.set(g2);
        assert_eq!(state.satellite.generation(), gen_before);

        // Once the short retry window passes, the next request recovers complete
        // imagery, caches it, and restores Cache-Control.
        tokio::time::advance(REGION_RETRY_AFTER).await;
        let recovered_resp = tile(State(state.clone()), Path((9, 256, "255.png".into()))).await;
        assert_eq!(recovered_resp.status(), StatusCode::OK);
        assert_eq!(
            recovered_resp.headers()[header::CACHE_CONTROL],
            CACHE_CONTROL
        );
        let recovered_body = axum::body::to_bytes(recovered_resp.into_body(), 1 << 20)
            .await
            .unwrap();
        assert_eq!(pixel(&recovered_body, 128, 128), [255, 255, 255, 255]);
        assert_eq!(
            state.satellite.output.lock().len(),
            1,
            "complete tile must be cached once recovered"
        );

        // A further price-only grid update now hits the cached complete tile.
        let g3 = Arc::new(make_grid(3000.0, 3));
        assert_eq!(g3.land_tag, land_tag_1);
        state
            .satellite
            .overlap_scans
            .store(0, std::sync::atomic::Ordering::Relaxed);
        let warm = state
            .satellite
            .tile_png(&state.content.storage, 9, 256, 255, Some(g3))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            state
                .satellite
                .overlap_scans
                .load(std::sync::atomic::Ordering::Relaxed),
            0,
            "complete tile must stay warm across price-only updates"
        );
        assert_eq!(pixel(&warm, 128, 128), [255, 255, 255, 255]);
    }

    #[tokio::test(start_paused = true)]
    async fn concurrent_failing_region_coalesces_without_starving_unrelated_cold_tile_and_recovers()
    {
        use std::sync::atomic::AtomicUsize;

        let state = crate::api::tests_support::state_without_db().await;
        let retry_after = Duration::from_secs(2);
        state.satellite.set_region_retry_after(retry_after);

        // Affected region (0, 0) covers parcels -8..=8; its blob is initially absent.
        let affected_png = void_region_with_white_origin();
        let bad_cid = crate::auth::hash::hash_bytes_v1(&affected_png);

        // Unrelated healthy region (68, 0) covers parcels 60..=76 and is stored on disk.
        let healthy_png = solid_region(tiny_skia::Color::from_rgba8(0, 0, 200, 255));
        let good_cid = crate::auth::hash::hash_bytes_v1(&healthy_png);
        state
            .content
            .storage
            .store(&good_cid, Bytes::from(healthy_png))
            .await
            .unwrap();

        state.satellite.install(vec![
            (0, 0, Variant::Full, bad_cid.clone()),
            (68, 0, Variant::Full, good_cid.clone()),
        ]);
        let gen_before = state.satellite.generation();

        let make_grid = |price: f64, stamp: i64| {
            let mut tiles = HashMap::new();
            for (x, kind) in [
                (0, "road"),
                (1, "plaza"),
                (2, "district"),
                (3, "owned"),
                (4, "unowned"),
                (5, "road"),
                (68, "road"),
            ] {
                let id = format!("{x},0");
                let t: Tile = serde_json::from_value(serde_json::json!({
                    "id": id,
                    "x": x,
                    "y": 0,
                    "type": kind,
                    "top": false,
                    "left": false,
                    "topLeft": false,
                    "price": price,
                    "updatedAt": stamp,
                }))
                .unwrap();
                tiles.insert(id, t);
            }
            Grid::from_tiles(tiles, stamp, chrono::Utc::now().naive_utc())
        };

        let g1 = make_grid(1000.0, 1);
        let land_tag_1 = g1.land_tag;
        let content_tag_1 = g1.content_tag;
        state.map.set(g1);

        let bad_reads = Arc::new(AtomicUsize::new(0));
        let good_reads = Arc::new(AtomicUsize::new(0));
        let bad_read_started = Arc::new(tokio::sync::Notify::new());
        let release_bad_read = Arc::new(tokio::sync::Notify::new());

        {
            let bad_reads = bad_reads.clone();
            let good_reads = good_reads.clone();
            let bad_cid = bad_cid.clone();
            let good_cid = good_cid.clone();
            let started = bad_read_started.clone();
            let release = release_bad_read.clone();
            state.satellite.set_region_retrieve_hook(move |cid| {
                let bad_reads = bad_reads.clone();
                let good_reads = good_reads.clone();
                let bad_cid = bad_cid.clone();
                let good_cid = good_cid.clone();
                let started = started.clone();
                let release = release.clone();
                Box::pin(async move {
                    if cid == bad_cid {
                        if bad_reads.fetch_add(1, Ordering::SeqCst) == 0 {
                            started.notify_one();
                            release.notified().await;
                        }
                    } else if cid == good_cid {
                        good_reads.fetch_add(1, Ordering::SeqCst);
                    }
                    None
                })
            });
        }

        // Launch 3 concurrent requests for tile (9, 256, 255) plus 4 adjacent tiles
        // (9, 257..=260, 255) — 5 distinct tiles (> MAX_CONCURRENT_RENDERS) all
        // sharing the slow/failing region (0, 0).
        let mut same_tile_tasks = Vec::new();
        for _ in 0..3 {
            let st = state.clone();
            same_tile_tasks.push(tokio::spawn(async move {
                tile(State(st), Path((9, 256, "255.png".into()))).await
            }));
        }
        let mut adjacent_tasks = Vec::new();
        for tx in 257..=260 {
            let st = state.clone();
            adjacent_tasks.push(tokio::spawn(async move {
                tile(State(st), Path((9, tx, "255.png".into()))).await
            }));
        }

        bad_read_started.notified().await;
        for _ in 0..16 {
            tokio::task::yield_now().await;
        }
        assert_eq!(
            state.satellite.tile_flights.lock().len(),
            5,
            "all 5 distinct affected tiles should be in flight simultaneously"
        );
        assert_eq!(
            state.satellite.region_flights.lock().len(),
            1,
            "all affected tiles must coalesce onto one region flight"
        );
        assert_eq!(
            state.satellite.renders.available_permits(),
            MAX_CONCURRENT_RENDERS,
            "slow region I/O must not hold global render slots"
        );

        // While the failing region read is still blocked, an unrelated cold tile
        // overlapping region (68, 0) renders and succeeds immediately.
        let cold_resp = tokio::time::timeout(
            Duration::from_millis(500),
            tile(State(state.clone()), Path((9, 324, "255.png".into()))),
        )
        .await
        .expect("unrelated cold tile must not starve behind slow region I/O");
        assert_eq!(cold_resp.status(), StatusCode::OK);
        assert_eq!(cold_resp.headers()[header::CACHE_CONTROL], CACHE_CONTROL);
        let cold_body = axum::body::to_bytes(cold_resp.into_body(), 1 << 20)
            .await
            .unwrap();
        assert_eq!(pixel(&cold_body, 128, 128), [0, 0, 200, 255]);
        assert_eq!(good_reads.load(Ordering::SeqCst), 1);
        assert_eq!(state.satellite.output.lock().len(), 1);

        // Unblock the failing region read; every affected request completes with
        // partial imagery, Cache-Control: no-store, and no output-LRU insertion.
        release_bad_read.notify_one();

        let mut same_bodies = Vec::new();
        for task in same_tile_tasks {
            let resp = task.await.unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
            assert_eq!(resp.headers()[header::CACHE_CONTROL], "no-store");
            let body = axum::body::to_bytes(resp.into_body(), 1 << 20)
                .await
                .unwrap();
            assert_eq!(pixel(&body, 128, 128), base_color(TileType::Road));
            same_bodies.push(body);
        }
        assert_eq!(same_bodies[0], same_bodies[1]);
        assert_eq!(same_bodies[0], same_bodies[2]);

        for task in adjacent_tasks {
            let resp = task.await.unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
            assert_eq!(resp.headers()[header::CACHE_CONTROL], "no-store");
        }

        assert_eq!(
            bad_reads.load(Ordering::SeqCst),
            1,
            "failing region must be read from storage only once across concurrent requests and adjacent tiles"
        );
        assert_eq!(
            state.satellite.tile_renders.load(Ordering::Relaxed),
            6,
            "3 same-tile requests must coalesce into 1 render (+4 adjacent +1 unrelated = 6)"
        );
        assert_eq!(
            state.satellite.output.lock().len(),
            1,
            "only the complete unrelated tile may be cached in the output LRU"
        );

        // Another adjacent tile arriving within the retry window skips storage
        // completely and still returns Cache-Control: no-store.
        let during_cooldown = tile(State(state.clone()), Path((9, 261, "255.png".into()))).await;
        assert_eq!(during_cooldown.status(), StatusCode::OK);
        assert_eq!(during_cooldown.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(
            bad_reads.load(Ordering::SeqCst),
            1,
            "adjacent tile within retry window must not re-read failing region"
        );
        assert_eq!(state.satellite.output.lock().len(), 1);

        // Restore the blob under the exact same CID (generation unchanged) with a
        // price-only grid update (land_tag unchanged, content_tag changed), then
        // advance past the retry window and verify complete recovery + caching.
        state
            .content
            .storage
            .store(&bad_cid, Bytes::from(affected_png))
            .await
            .unwrap();
        let g2 = make_grid(2500.0, 2);
        assert_eq!(g2.land_tag, land_tag_1);
        assert_ne!(g2.content_tag, content_tag_1);
        state.map.set(g2);
        assert_eq!(state.satellite.generation(), gen_before);

        tokio::time::advance(retry_after).await;

        let recovered = tile(State(state.clone()), Path((9, 256, "255.png".into()))).await;
        assert_eq!(recovered.status(), StatusCode::OK);
        assert_eq!(recovered.headers()[header::CACHE_CONTROL], CACHE_CONTROL);
        let recovered_body = axum::body::to_bytes(recovered.into_body(), 1 << 20)
            .await
            .unwrap();
        assert_eq!(pixel(&recovered_body, 128, 128), [255, 255, 255, 255]);
        assert_eq!(
            bad_reads.load(Ordering::SeqCst),
            2,
            "same-CID recovery should retry storage once after the retry window"
        );
        assert_eq!(
            state.satellite.output.lock().len(),
            2,
            "recovered complete tile must be inserted into the output LRU"
        );
    }
}
