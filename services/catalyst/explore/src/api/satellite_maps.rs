//! The satellite map's photo tiles as JPEG: `GET /satellite-maps/sections/{sx},{sy}/{version}/{level}/{x},{y}.jpg`.
//!
//! The tiles exist upstream only as Basis Universal KTX2 (`SatelliteMaps/...ktx2` on the abgen CDN, the source the
//! explorer's map reads through its engine), which a browser cannot show. This route reads the KTX2 once, transcodes it
//! to RGBA with the same pure-Rust transcoder the engine uses, encodes a JPEG and keeps it in the asset-bundle CDN's
//! bounded file cache (`explore::api::ab_cdn`), under its own `satellite-maps/` family. The path carries the
//! section's capture version, so a tile never changes and is served with a year-long immutable cache policy; a new
//! capture is a new path. An upstream 404 or 403 is remembered for a minute and answers 404; an upstream failure, a
//! tile that is not a single-level Basis KTX2, or a failed transcode answers 502 without caching.
//!
//! The upstream is `SATELLITE_MAPS_UPSTREAM_URL` (the public CDN by default); blank, or with the asset-bundle CDN
//! cache off (`AB_CDN_ENABLED`), every tile answers 404.

use std::sync::Arc;
use std::time::Duration;

use crate::shared::routing::get;
use anyhow::Context as _;
use axum::Router;
use axum::extract::{Path, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use super::Shared;
use crate::filecache::{Served, Source, Supply};

pub const DEFAULT_UPSTREAM: &str = "https://abgen-cdn.decentraland.org/SatelliteMaps";
/// Encoded tiles memoised in memory across requests (a 1024px JPEG is a few hundred KB).
const MEM_CACHE_BYTES: usize = 64 << 20;
/// A tile is 1024px square; its KTX2 is well under this.
const BODY_CAP: usize = 16 << 20;
const UPSTREAM_TIMEOUT: Duration = Duration::from_secs(30);
/// Upstream reads in flight at once, and how long a miss waits for one before it answers 503.
const UPSTREAM_IN_FLIGHT: usize = 8;
/// Transcodes running at once: each takes tens of milliseconds of one core and a few MB of memory.
const TRANSCODES_IN_FLIGHT: usize = 4;
const SLOT_WAIT: Duration = Duration::from_secs(10);
const IMMUTABLE: &str = "public, max-age=31536000, immutable";

/// Sections along each axis of the satellite map.
const SECTIONS: u32 = 8;
const MIN_LEVEL: u32 = 3;
const MAX_LEVEL: u32 = 8;
/// The largest tile width or height taken; tiles are 1024 pixels square.
const MAX_TILE_SIZE: u32 = 2048;
const JPEG_QUALITY: u8 = 85;
const KTX2_MAGIC: &[u8; 12] = b"\xABKTX 20\xBB\r\n\x1A\n";
/// KHR_DF_MODEL_ETC1S: Basis Universal ETC1S, stored BasisLZ-supercompressed.
const DF_MODEL_ETC1S: u8 = 163;
/// KHR_DF_MODEL_UASTC: Basis Universal UASTC, stored plain or Zstandard-supercompressed.
const DF_MODEL_UASTC: u8 = 166;
const SUPERCOMPRESSION_NONE: u32 = 0;
const SUPERCOMPRESSION_BASIS_LZ: u32 = 1;
const SUPERCOMPRESSION_ZSTD: u32 = 2;

/// A miss that found no upstream or transcode slot within [`SLOT_WAIT`].
#[derive(Debug)]
struct Busy;

impl std::fmt::Display for Busy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("satellite map tiles busy")
    }
}

impl std::error::Error for Busy {}

/// A KTX2 tile's JPEG, or why it has none.
type Transcoder = fn(&[u8]) -> Result<Vec<u8>, &'static str>;

pub struct Tiles {
    supply: Supply<String>,
    upstream_reads: Arc<Semaphore>,
    transcodes: Arc<Semaphore>,
    transcoder: Transcoder,
}

impl Tiles {
    /// Over the asset-bundle CDN's file cache: its budget, eviction and maintenance cover these tiles too.
    pub fn new(store: Arc<crate::filecache::FileCache>) -> Self {
        Self::with(store, UPSTREAM_IN_FLIGHT, TRANSCODES_IN_FLIGHT, tile_jpeg)
    }

    fn with(
        store: Arc<crate::filecache::FileCache>,
        reads: usize,
        transcodes: usize,
        transcoder: Transcoder,
    ) -> Self {
        Self {
            supply: Supply::new(store, MEM_CACHE_BYTES),
            upstream_reads: Arc::new(Semaphore::new(reads)),
            transcodes: Arc::new(Semaphore::new(transcodes)),
            transcoder,
        }
    }

    /// Reads a tile's KTX2 with `read` under an upstream slot, then transcodes it under a transcode slot.
    ///
    /// - The transcode slot is taken before the upstream slot is let go, so a read body waits for a transcode only
    ///   while it holds an upstream slot: at most `UPSTREAM_IN_FLIGHT` bodies wait, and no new read starts meanwhile.
    /// - The transcode slot moves into the blocking task, so it stays taken until the transcode ends, even when the
    ///   request that started it goes away.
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

pub fn routes() -> Router<Shared> {
    Router::new().route("/{*path}", get(tile))
}

/// A requested tile: its section, the section's capture version, its level and its index in the level.
#[derive(Debug, PartialEq, Eq)]
pub struct TileId {
    sx: u32,
    sy: u32,
    version: String,
    level: u32,
    x: u32,
    y: u32,
}

impl TileId {
    /// The upstream KTX2's path under the tile source.
    fn upstream_path(&self) -> String {
        let Self {
            sx,
            sy,
            version,
            level,
            x,
            y,
        } = self;
        format!("sections/{sx}%2C{sy}/{version}/{level}/{x}%2C{y}.ktx2")
    }

    /// The JPEG's key in the file cache: a plain relative path, no escapes or commas.
    fn cache_key(&self) -> String {
        let Self {
            sx,
            sy,
            version,
            level,
            x,
            y,
        } = self;
        format!("satellite-maps/{sx}_{sy}/{version}/{level}/{x}_{y}.jpg")
    }
}

/// The tile a request path names: `sections/<sx>,<sy>/<version>/<level>/<x>,<y>.jpg` (an encoded `%2C` is taken
/// for `,`), with sections below 8, a level from 3 to 8 and a tile inside its section. None for anything else.
pub fn tile_id(path: &str) -> Option<TileId> {
    fn int(s: &str) -> Option<u32> {
        if s.is_empty() || s.len() > 10 || !s.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        s.parse().ok()
    }
    fn pair(s: &str) -> Option<(u32, u32)> {
        let (a, b) = s.split_once("%2C").or_else(|| s.split_once(','))?;
        Some((int(a)?, int(b)?))
    }

    let mut parts = path.split('/');
    let (sections, section, version, level, file) = (
        parts.next()?,
        parts.next()?,
        parts.next()?,
        parts.next()?,
        parts.next()?,
    );
    if parts.next().is_some() || sections != "sections" {
        return None;
    }
    let (sx, sy) = pair(section)?;
    if sx >= SECTIONS || sy >= SECTIONS {
        return None;
    }
    if version.is_empty()
        || version.len() > 64
        || version.chars().all(|c| c == '.')
        || !version
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return None;
    }
    let level = int(level).filter(|l| (MIN_LEVEL..=MAX_LEVEL).contains(l))?;
    let (x, y) = pair(file.strip_suffix(".jpg")?)?;
    // a tile is one of those subdividing the section it is requested under
    let shift = level - MIN_LEVEL;
    if x >> shift != sx || y >> shift != sy {
        return None;
    }
    Some(TileId {
        sx,
        sy,
        version: version.to_string(),
        level,
        x,
        y,
    })
}

/// Whether `bytes` start a single 2D Basis KTX2 image of a size this route takes: ETC1S, or UASTC (the tile source
/// publishes both). Checked before the transcoder reads the file, so no other codec's tables are initialized for it.
fn check_tile_header(bytes: &[u8]) -> bool {
    let u32_at = |at: usize| -> Option<u32> {
        Some(u32::from_le_bytes(bytes.get(at..at + 4)?.try_into().ok()?))
    };
    let valid = || -> Option<bool> {
        let (format, width, height) = (u32_at(12)?, u32_at(20)?, u32_at(24)?);
        let (depth, layers, faces) = (u32_at(28)?, u32_at(32)?, u32_at(36)?);
        let (levels, scheme) = (u32_at(40)?, u32_at(44)?);
        let dfd = usize::try_from(u32_at(48)?).ok()?;
        let dfd_len = usize::try_from(u32_at(52)?).ok()?;
        let descriptor = bytes.get(dfd..dfd.checked_add(dfd_len)?)?;
        Some(
            bytes.starts_with(KTX2_MAGIC)
                && format == 0
                && matches!(dfd_len, 44 | 60)
                && match descriptor.get(12) {
                    Some(&DF_MODEL_ETC1S) => scheme == SUPERCOMPRESSION_BASIS_LZ,
                    Some(&DF_MODEL_UASTC) => {
                        matches!(scheme, SUPERCOMPRESSION_NONE | SUPERCOMPRESSION_ZSTD)
                    }
                    _ => false,
                }
                && (1..=MAX_TILE_SIZE).contains(&width)
                && (1..=MAX_TILE_SIZE).contains(&height)
                && depth == 0
                && layers <= 1
                && faces == 1
                && levels == 1,
        )
    };
    valid() == Some(true)
}

/// Whether the KTX2's `KTXorientation` value says its rows run bottom to top (`ru`, as the tile source writes them).
/// Without the key, rows run top to bottom (`rd`).
fn rows_bottom_up(bytes: &[u8]) -> bool {
    let u32_at = |at: usize| -> Option<usize> {
        let v = u32::from_le_bytes(bytes.get(at..at.checked_add(4)?)?.try_into().ok()?);
        usize::try_from(v).ok()
    };
    let orientation = || -> Option<bool> {
        let (start, len) = (u32_at(56)?, u32_at(60)?);
        let kvd = bytes.get(start..start.checked_add(len)?)?;
        let mut at = 0usize;
        while at + 4 <= kvd.len() {
            let entry_len =
                usize::try_from(u32::from_le_bytes(kvd.get(at..at + 4)?.try_into().ok()?)).ok()?;
            let entry = kvd.get(at + 4..(at + 4).checked_add(entry_len)?)?;
            if let Some(value) = entry.strip_prefix(b"KTXorientation\0") {
                return Some(value.get(1) == Some(&b'u'));
            }
            // entries are padded to 4 bytes
            at = (at + 4 + entry_len).checked_next_multiple_of(4)?;
        }
        None
    };
    orientation().unwrap_or(false)
}

/// A satellite tile (single-level Basis KTX2) as a JPEG: transcoded to RGBA, alpha dropped, encoded at quality 85.
pub fn tile_jpeg(ktx2: &[u8]) -> Result<Vec<u8>, &'static str> {
    use basisu::{DecodeFlags, TargetFormat, Transcoder};

    if !check_tile_header(ktx2) {
        return Err("not a single-level Basis KTX2 tile");
    }
    let texture = Transcoder::new(ktx2).map_err(|_| "unreadable KTX2 tile")?;
    let info = texture
        .image_level_info(0)
        .map_err(|_| "unreadable KTX2 tile")?;
    let rgba = texture
        .transcode(0, TargetFormat::Rgba32, DecodeFlags::NONE)
        .map_err(|_| "tile transcode failed")?;
    let mut rgba = image::RgbaImage::from_raw(info.width, info.height, rgba)
        .ok_or("tile transcode returned the wrong size")?;
    // the decoded rows are in stored order; a JPEG's first row is its top
    if rows_bottom_up(ktx2) {
        image::imageops::flip_vertical_in_place(&mut rgba);
    }
    let rgb = image::DynamicImage::ImageRgba8(rgba).to_rgb8();
    let mut jpeg = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, JPEG_QUALITY)
        .encode(
            rgb.as_raw(),
            rgb.width(),
            rgb.height(),
            image::ExtendedColorType::Rgb8,
        )
        .map_err(|_| "tile JPEG encoding failed")?;
    Ok(jpeg)
}

/// The tile's JPEG: the upstream KTX2, transcoded. None when the upstream has no such tile.
async fn fetch_and_transcode(state: &Shared, tile: &TileId) -> anyhow::Result<Option<Vec<u8>>> {
    let upstream = &state.settings.sources.satellite_maps;
    let url = format!(
        "{}/{}",
        upstream.trim_end_matches('/'),
        tile.upstream_path()
    );
    let target = state.settings.guarded_url(&url)?;
    let shown = super::mirror::shown(&url);
    let read = {
        let shown = shown.clone();
        move || async move {
            let resp = state
                .http
                .get(target)
                .timeout(UPSTREAM_TIMEOUT)
                .send()
                .await
                .with_context(|| format!("{shown}: request failed"))?;
            let status = resp.status();
            if status == reqwest::StatusCode::NOT_FOUND || status == reqwest::StatusCode::FORBIDDEN
            {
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
    };
    state
        .satellite_maps
        .read_and_transcode(read)
        .await
        .map_err(|e| {
            if e.is::<Busy>() {
                e
            } else {
                e.context(shown.clone())
            }
        })
}

async fn tile(State(state): State<Shared>, Path(path): Path<String>) -> Response {
    let Some(tile) = tile_id(path.trim_start_matches('/')) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !state.settings.ab_cdn_enabled || state.settings.sources.satellite_maps.is_empty() {
        return (
            StatusCode::NOT_FOUND,
            "satellite map tiles off on this node",
        )
            .into_response();
    }
    let key = tile.cache_key();
    let served = state
        .satellite_maps
        .supply
        .get(
            &key,
            &key,
            || fetch_and_transcode(&state, &tile),
            |_| Ok(()),
        )
        .await;
    match served {
        Ok(Served::Hit(bytes, source)) => {
            let mut resp = (
                [
                    (header::CONTENT_TYPE, HeaderValue::from_static("image/jpeg")),
                    (header::CACHE_CONTROL, HeaderValue::from_static(IMMUTABLE)),
                ],
                bytes,
            )
                .into_response();
            let source = match source {
                Source::Store => "store",
                Source::Upstream => "upstream",
            };
            resp.headers_mut()
                .insert("x-satellite-source", HeaderValue::from_static(source));
            resp
        }
        Ok(Served::Miss) => StatusCode::NOT_FOUND.into_response(),
        Err(err) if err.is::<Busy>() => super::map::busy("satellite map tiles busy"),
        Err(err) => {
            tracing::warn!(error = %format!("{err:#}"), key, "satellite map tile failed");
            (
                StatusCode::BAD_GATEWAY,
                "satellite map tile upstream failed",
            )
                .into_response()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tile_paths_are_validated_strictly_and_keyed_without_escapes() {
        let ok = tile_id("sections/3%2C3/2026-11-09-143044/5/12%2C12.jpg").expect("a valid tile");
        assert_eq!(
            ok.upstream_path(),
            "sections/3%2C3/2026-11-09-143044/5/12%2C12.ktx2"
        );
        assert_eq!(
            ok.cache_key(),
            "satellite-maps/3_3/2026-11-09-143044/5/12_12.jpg"
        );
        assert_eq!(
            tile_id("sections/3,3/v1.2_a/5/12,12.jpg")
                .map(|t| t.upstream_path())
                .as_deref(),
            Some("sections/3%2C3/v1.2_a/5/12%2C12.ktx2")
        );
        // the last tile of the finest level and the first of the coarsest
        assert!(tile_id("sections/7%2C7/v/8/255%2C255.jpg").is_some());
        assert!(tile_id("sections/0%2C0/v/3/0%2C0.jpg").is_some());
        for bad in [
            "",
            "https://example.com/sections/3%2C3/v/5/12%2C12.jpg",
            "/sections/3%2C3/v/5/12%2C12.jpg",
            "sections/3%2C3/v/5/12%2C12.jpg/extra",
            "sections/3%2C3/v/5/12%2C12.ktx2",
            "sections/3%2C3/v/5/12%2C12.png",
            "other/3%2C3/v/5/12%2C12.jpg",
            "sections/8%2C0/v/5/12%2C12.jpg",
            "sections/0%2C8/v/5/12%2C12.jpg",
            "sections/-1%2C0/v/5/12%2C12.jpg",
            "sections/+1%2C0/v/5/12%2C12.jpg",
            "sections/3%2C3//5/12%2C12.jpg",
            "sections/3%2C3/../5/12%2C12.jpg",
            "sections/3%2C3/./5/12%2C12.jpg",
            "sections/3%2C3/v%2F1/5/12%2C12.jpg",
            "sections/3%2C3/v?x=1/5/12%2C12.jpg",
            "sections/3%2C3/v/2/0%2C0.jpg",
            "sections/3%2C3/v/9/0%2C0.jpg",
            "sections/3%2C3/v/5/32%2C0.jpg",
            "sections/3%2C3/v/5/12%2C16.jpg",
            "sections/3%2C3/v/3/2%2C3.jpg",
            "sections/3%2C3/v/5/1.jpg",
            "sections/3%2C3/v/5/1%2C1%2C1.jpg",
            "sections/3%2C3/v/5/%2C1.jpg",
        ] {
            assert_eq!(tile_id(bad), None, "{bad}");
        }
        assert!(tile_id(&format!("sections/3%2C3/{}/5/12%2C12.jpg", "a".repeat(65))).is_none());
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
        let tiles = Arc::new(Tiles::with(store, 2, 1, gate::held));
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

    #[test]
    fn a_basis_ktx2_tile_becomes_a_jpeg_and_anything_else_is_refused() {
        for fixture in [
            &include_bytes!("../../testdata/uastc_6.ktx2")[..],
            &include_bytes!("../../testdata/uastc_8.ktx2")[..],
        ] {
            let jpeg = tile_jpeg(fixture).expect("a JPEG");
            assert!(
                jpeg.starts_with(&[0xFF, 0xD8, 0xFF]),
                "a JPEG's start of image"
            );
            let decoded = image::load_from_memory_with_format(&jpeg, image::ImageFormat::Jpeg)
                .expect("a decodable JPEG");
            assert!(decoded.width() > 0 && decoded.height() > 0);
        }
        assert!(tile_jpeg(b"not a tile").is_err());
        assert!(tile_jpeg(&[]).is_err());
        let mut truncated = include_bytes!("../../testdata/uastc_6.ktx2").to_vec();
        truncated.truncate(80);
        assert!(tile_jpeg(&truncated).is_err());
    }
}
