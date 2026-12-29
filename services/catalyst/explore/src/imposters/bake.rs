//! Bake-on-miss: a tile the store misses is queued for the engine's `impost`
//! renderer (`engine/src/bin/impost.rs`, shipped in the engine's
//! `batch-tools` package with its `dcl_deno_ipc` sidecar), run under an
//! optional display wrapper with a hard timeout that kills its whole process
//! group. It loads the scenes of the realm the missing request named (its
//! `?realm=`, once the realm table admits it), and each run gets private XDG data/cache/config dirs inside its staging
//! directory, so its session log and caches go with it.
//! A bake is asked for one archive, `v{version}/{level}/{x},{y}.{key}.zip`:
//! the renderer is told that key (`--expect-key`) and exits with
//! [`STALE_KEY_EXIT`], baking nothing, when the realm's scenes give the tile
//! another key or it writes another version. That key rests for the realm
//! retry interval (60 seconds) without counting a failure. Another key can
//! queue immediately. A valid publication or local cache hit skips the bake.
//! An unreadable publication defers it and a corrupt one allows repair. With
//! `PUBLIC_URL` set the renderer downloads the tiles this node already holds
//! from its `/bvimposters` (`--imposter-source`) and bakes only the missing
//! ones; without it, it bakes every tile under the one asked for.
//! The renderer writes zips for every level up to the tile's under a
//! staging directory (`imposters/v{version}/{level}/`); each one is
//! verified against its key (the key in the name must be the spec's) and
//! landed in the store, then the store is evicted back under its budget.
//!
//! With `IMPOSTERS_DIR` set there is no store: each verified zip is
//! published under its key ([`crate::publication`]), whatever realm the
//! renderer loaded, since an archive belongs to no realm. A zip that cannot
//! be published is skipped, and one that conflicts
//! with a healthy archive published under its key is dropped and logged. A
//! bake that kept nothing for either reason is not counted against the tile
//! nor as its success, but still waits out the cooldown. A conflict on the
//! requested archive has the same outcome even if children were kept. The queue is then
//! rows of `ops.imposter_bakes` ([`super::bake_rows`]), not the markers
//! below, and `IMPOSTER_BAKES_DIR`, which is required, holds only each
//! bake's staging. Without publications, `IMPOSTER_BAKES_DIR` moves the
//! queue and staging out of the store root into that local workspace
//! (`wanted/`, `inflight/`, `staging/`). Each bake's staging directory is
//! made as `.pending-<uuid>`, locked, and only then named `bake-<uuid>`
//! ([`StagingLock::create`]); the sweep at startup removes only directories
//! of exactly those names whose lock it can take (or an unlocked, empty
//! `.pending-` one) and that are a day old, and keeps any other name, link,
//! file or entry it cannot inspect.
//!
//! Without publications the queue lives under the store root
//! (`BVIMPOSTERS_STORE_ROOT`), or in `IMPOSTER_BAKES_DIR` when set: a miss
//! leaves a marker `bake/wanted/v<version>,<level>,<x>,<y>,<key>,<realm>` (at
//! most `queue_depth` of them, an archive once and a realm's tile once, under
//! the latest key asked for), none while a held marker of the realm has a tile
//! above the missed one (the renderer's own downloads of the tiles below
//! it miss), and the worker, while its process holds the
//! `imposters-bake` lease, takes them oldest first, one at a time, holding
//! the tile under `bake/inflight/` meanwhile; a marker another holder has
//! locked is left to it. An API replica stands the worker down. The
//! supported setup is a root local to each process: only the lease
//! holder's own misses are baked. A root shared between processes is not
//! supported: with job leases off every process would bake, and nothing
//! here refuses that. The marker's lock and record only keep a second
//! holder of one root from taking or removing a marker in use. A held
//! marker records its holder (a token drawn per queue) and when the bake
//! started, and the holder keeps the file locked while it bakes. The worker reclaims a held marker,
//! counting a failed bake, once no process holds its lock or it is older
//! than the bake timeout plus a grace; a marker without a record goes by its
//! age alone. A lease that ends while the renderer runs kills it, and the
//! tile goes back to the queue unless another holder took its marker or a
//! newer key is waiting. A harvest that has started runs to its end and counts. Either
//! way the bake's staging directory is removed. A renderer that fails or
//! outlives the timeout has the archives it finished harvested too. Failures
//! feed the bake quarantine (`quarantine`), but not a timeout that placed an
//! archive that was not there. A bake starts only once the realm
//! answers `/about` with 200 (a bootstrapping node answers 503, and the
//! renderer then never loads a scene); until then the tile is dropped
//! without counting against it, and the next miss asks again. A renderer
//! that cannot load the realm or its pointers rests the key for 60 seconds
//! without counting a tile failure.
//! The renderer's output is drained into bounded memory tails; a failed bake
//! carries those tails.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use anyhow::{Context, Result, anyhow};
use dcl_imposter_tiles::{REALM_UNAVAILABLE_EXIT, STALE_KEY_EXIT};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use crate::filecache::FileCache;
use crate::imposters::key::{ImposterKey, TileKey, parse_version, parse_zip_request};
use crate::imposters::quarantine::Quarantine;
use crate::publication::{Outcome, PublishedStore};

/// How often the baker looks for markers other processes left ([`BakeConfig::poll`]).
pub const POLL: Duration = Duration::from_secs(5);
/// `BVIMPOSTERS_BAKE_TIMEOUT_SECS` when unset.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(1800);
/// An archive baked (or whose bake could not be kept) is not baked again for this long; another
/// key of its tile, as a redeployed scene gives it, is not held back.
pub(crate) const BAKE_COOLDOWN: Duration = Duration::from_secs(600);
const MAX_RECENT_BAKES: usize = 10_000;
/// How long past the bake timeout a held marker stays its holder's: the realm
/// check, the harvest and the eviction pass run outside the timeout.
pub(crate) const HOLD_GRACE: Duration = Duration::from_secs(300);

#[derive(Clone, Debug)]
pub struct BakeConfig {
    /// `BVIMPOSTERS_BAKE_WRAPPER`: a command prefix giving the renderer its
    /// display (e.g. `xvfb-run -a`); empty runs it directly.
    pub wrapper: String,
    pub confined: Option<Arc<crate::shared::generator_work::GeneratorWorkVolume>>,
    /// `BVIMPOSTERS_IMPOST_BIN`.
    pub bin: String,
    /// This node's `/bvimposters` (under `PUBLIC_URL`), which the renderer
    /// downloads the tiles it already holds from; empty bakes them all
    /// (`--no-download`).
    pub imposter_source: String,
    pub timeout: Duration,
    pub queue_depth: usize,
    /// [`POLL`]; no environment variable sets it.
    pub poll: Duration,
}

/// Where bakes work and where their zips go.
#[derive(Clone)]
pub struct BakeTarget {
    /// The pod-local store every zip lands in; `None` when the zips are
    /// published instead.
    pub store: Option<Arc<FileCache>>,
    /// The queue's `wanted/` and `inflight/` directories.
    pub queue_dir: PathBuf,
    /// Each bake's private staging directory goes beneath this.
    pub staging_dir: PathBuf,
    /// `IMPOSTERS_DIR`: every harvested zip is published here, and kept
    /// nowhere else.
    pub published: Option<PublishedStore>,
}

impl BakeTarget {
    /// The queue under `<store root>/bake`, staging in the store's `tmp/`,
    /// the zips into the store alone.
    pub fn legacy(store: Arc<FileCache>) -> Self {
        Self {
            queue_dir: store.root().join("bake"),
            staging_dir: store.tmp_dir(),
            store: Some(store),
            published: None,
        }
    }

    /// The legacy layout, with the queue and staging in `IMPOSTER_BAKES_DIR`
    /// (`workspace`) when set.
    pub fn new(store: Arc<FileCache>, workspace: Option<PathBuf>) -> Self {
        let mut target = Self::legacy(store);
        if let Some(workspace) = workspace {
            target.queue_dir = workspace.clone();
            target.staging_dir = workspace.join("staging");
            sweep_abandoned_staging(&target.staging_dir);
        }
        target
    }

    /// Staging in `IMPOSTER_BAKES_DIR` (`workspace`), every zip published
    /// to `IMPOSTERS_DIR` and nothing landed on the pod; the queue is rows,
    /// so no marker directory is made.
    pub fn shared(workspace: PathBuf, published: PublishedStore) -> Self {
        let staging_dir = workspace.join("staging");
        sweep_abandoned_staging(&staging_dir);
        Self {
            store: None,
            queue_dir: workspace,
            staging_dir,
            published: Some(published),
        }
    }

    /// Whether `archive` is already kept: published, or in the store.
    async fn holds(&self, archive: &ImposterKey) -> bool {
        let rel = archive.rel();
        match (&self.published, &self.store) {
            (Some(published), _) => published.present(&rel).await,
            (None, Some(store)) => store.path(&rel).is_some_and(|path| path.is_file()),
            (None, None) => false,
        }
    }

    /// Before rendering, use the route's verification. A corrupt publication
    /// needs repair, while one we cannot read may still be good.
    pub(super) async fn needs_bake(&self, archive: &ImposterKey) -> bool {
        if self.published.is_none() {
            return !self.holds(archive).await;
        }
        match super::read_published(self.published.as_ref(), archive).await {
            Ok(bytes) => bytes.is_none(),
            Err(error) => {
                tracing::warn!(archive = %archive.rel(), %error, "bake deferred, publication unreadable");
                false
            }
        }
    }
}

/// The renderer found that the realm's scenes give the tile another key than
/// the one asked for, or that it writes another version: nothing was baked,
/// and it is no failure of the tile.
#[derive(Debug)]
pub struct StaleKey;

impl std::fmt::Display for StaleKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(
            "the realm's scenes give the tile another key, or the renderer writes another version",
        )
    }
}

impl std::error::Error for StaleKey {}

/// The preflight succeeded but the renderer could not load the realm.
#[derive(Debug)]
pub(crate) struct RealmUnavailable;

impl std::fmt::Display for RealmUnavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the renderer could not load the realm")
    }
}

impl std::error::Error for RealmUnavailable {}

/// A bake whose zips were all good but none could be published: the
/// publications failed, not the tile, so it is not quarantined.
#[derive(Debug)]
pub struct PublishUnavailable(pub usize);

impl std::fmt::Display for PublishUnavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} baked zips could not be published", self.0)
    }
}

impl std::error::Error for PublishUnavailable {}

/// A healthy publication conflicts with the requested archive or with all
/// the bake could publish. Preserve the existing failure count in either case.
#[derive(Debug)]
pub struct BakeConflict(pub usize);

impl std::fmt::Display for BakeConflict {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{} baked zips conflict with their publications and were dropped",
            self.0
        )
    }
}

impl std::error::Error for BakeConflict {}

/// A bake that did not make the archive it was asked for: its renderer ran
/// out of time or failed, or ended without it. The archives it had finished
/// are kept.
#[derive(Debug)]
pub struct Unfinished {
    pub baked: Baked,
    pub timed_out: bool,
    /// The renderer ended well and zips of it could not be published.
    pub unpublished: bool,
    error: anyhow::Error,
}

impl Unfinished {
    /// Whether the bake is no failure of the archive: it only needs more time
    /// (it ran out of it having published archives that were not there, which
    /// the next one downloads), or the publications failed.
    pub fn uncounted(&self) -> bool {
        self.unpublished || (self.timed_out && self.baked.placed > 0)
    }
}

impl std::fmt::Display for Unfinished {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:#}", self.error)?;
        if self.baked.kept > 0 {
            write!(f, " ({} finished archives kept)", self.baked.kept)?;
        }
        Ok(())
    }
}

impl std::error::Error for Unfinished {}

/// A bake stopped while its renderer ran: nothing was harvested.
#[derive(Debug)]
pub struct Cancelled;

impl std::fmt::Display for Cancelled {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the bake was cancelled before its harvest")
    }
}

impl std::error::Error for Cancelled {}

/// The lock file a bake holds in its staging directory from creation
/// through harvest.
const STAGING_OWNER: &str = ".owner";
/// A bake's staging directory: `bake-<uuid>`, made under this name only
/// once its lock is held.
const STAGING_PREFIX: &str = "bake-";
/// A staging directory being made: `.pending-<uuid>`, until its lock is held.
const PENDING_PREFIX: &str = ".pending-";

/// Whether `name` is `<prefix><uuid>` exactly as this module writes it (a
/// lowercase hyphenated uuid); any other name is no staging directory.
fn generated(name: &str, prefix: &str) -> bool {
    name.strip_prefix(prefix).is_some_and(|id| {
        uuid::Uuid::parse_str(id).is_ok_and(|uuid| uuid.hyphenated().to_string() == id)
    })
}

/// Where [`StagingLock::create_paused`] can stop, for tests to interleave a
/// sweep: the directory made, its lock file made, the lock held, and the
/// directory renamed to its final name.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Creation {
    Made,
    Opened,
    Locked,
    Named,
}

/// A bake's hold on its staging directory: an exclusive lock on
/// [`STAGING_OWNER`], held by the process until dropped (or the process
/// dies), however long the bake pauses or its harvest takes.
pub(crate) struct StagingLock(
    #[expect(dead_code, reason = "held only to keep the lock until dropped")] std::fs::File,
);

impl StagingLock {
    /// Makes a new staging directory under `dir`, already locked: it is
    /// made as `.pending-<uuid>`, its lock file is made and locked, and
    /// only then is it renamed `bake-<uuid>`, so a `bake-` directory never
    /// exists unlocked while its bake lives. Each step after the first
    /// checks that a sweep did not remove what the previous made; one that
    /// did fails the bake, never lets it work in a removed directory.
    pub(crate) fn create(dir: &Path) -> Result<(PathBuf, Self)> {
        Self::create_paused(dir, |_, _| {})
    }

    fn create_paused(
        dir: &Path,
        mut pause: impl FnMut(Creation, &Path),
    ) -> Result<(PathBuf, Self)> {
        std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
        let id = uuid::Uuid::new_v4();
        let pending = dir.join(format!("{PENDING_PREFIX}{id}"));
        std::fs::create_dir(&pending).with_context(|| format!("creating {}", pending.display()))?;
        pause(Creation::Made, &pending);
        let file = owner_file(&pending, true)
            .with_context(|| format!("creating the lock of {}", pending.display()))?;
        pause(Creation::Opened, &pending);
        match file.try_lock() {
            Ok(()) => {}
            Err(std::fs::TryLockError::WouldBlock) => {
                anyhow::bail!(
                    "{} was taken by a sweep while being made",
                    pending.display()
                )
            }
            Err(std::fs::TryLockError::Error(e)) => {
                return Err(e).with_context(|| format!("locking {}", pending.display()));
            }
        }
        pause(Creation::Locked, &pending);
        anyhow::ensure!(
            same_file(&file, &pending.join(STAGING_OWNER)),
            "{} was swept while being made",
            pending.display()
        );
        let staging = dir.join(format!("{STAGING_PREFIX}{id}"));
        std::fs::rename(&pending, &staging)
            .with_context(|| format!("naming {}", staging.display()))?;
        pause(Creation::Named, &staging);
        anyhow::ensure!(
            same_file(&file, &staging.join(STAGING_OWNER)),
            "{} was swept while being made",
            staging.display()
        );
        Ok((staging, Self(file)))
    }

    /// Takes the lock of an existing `staging` directory without creating
    /// anything; `Ok(None)` when a live holder has it, `NotFound` when it
    /// has no lock file.
    pub(crate) fn try_take(staging: &Path) -> std::io::Result<Option<Self>> {
        let file = owner_file(staging, false)?;
        match file.try_lock() {
            Ok(()) => {}
            Err(std::fs::TryLockError::WouldBlock) => return Ok(None),
            Err(std::fs::TryLockError::Error(e)) => return Err(e),
        }
        Ok(Some(Self(file)))
    }
}

/// A bake's staging directory with its lock: however the bake ends, the
/// directory is removed and only then unlocked.
struct Staging {
    path: PathBuf,
    owner: Option<StagingLock>,
}

impl Staging {
    /// Removes the directory now; blocking.
    fn remove(mut self) {
        Self::remove_dir(&std::mem::take(&mut self.path));
    }

    /// A killed renderer's processes may still write for a moment.
    fn remove_dir(path: &Path) {
        for _ in 0..20 {
            match std::fs::remove_dir_all(path) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                    std::thread::sleep(Duration::from_millis(100));
                }
                _ => return,
            }
        }
        tracing::warn!(dir = %path.display(), "bake staging not removed");
    }

    /// [`Staging::remove`] off the async threads.
    async fn discard(self) {
        let _ = tokio::task::spawn_blocking(move || self.remove()).await;
    }
}

impl Drop for Staging {
    fn drop(&mut self) {
        if self.path.as_os_str().is_empty() {
            return;
        }
        let (path, owner) = (std::mem::take(&mut self.path), self.owner.take());
        let remove = move || {
            Self::remove_dir(&path);
            drop(owner);
        };
        match tokio::runtime::Handle::try_current() {
            Ok(runtime) => drop(runtime.spawn_blocking(remove)),
            Err(_) => remove(),
        }
    }
}

/// The lock file of `staging`, made new when `create`, never through a link.
fn owner_file(staging: &Path, create: bool) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(create);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    options.open(staging.join(STAGING_OWNER))
}

/// Removes staging directories a bake left more than a day ago whose
/// holder is gone: only real directories named exactly as
/// [`StagingLock::create`] names them, and only once their lock can be
/// taken; a directory whose lock a live process holds is kept, however
/// old. A `.pending-` directory that never got its lock file is removed
/// only while empty, so a creator paused before making it finds no
/// directory and fails, or keeps the one it filled. Anything else (other
/// names, links, files, a `bake-` directory without a lock file, entries
/// that cannot be inspected) is kept. The store's `tmp/` sweep covers the
/// legacy layout.
fn sweep_abandoned_staging(dir: &Path) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    let cutoff = SystemTime::now() - Duration::from_secs(86_400);
    for entry in rd.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        let pending = generated(name, PENDING_PREFIX);
        if !pending && !generated(name, STAGING_PREFIX) {
            continue;
        }
        let path = entry.path();
        let md = match std::fs::symlink_metadata(&path) {
            Ok(md) => md,
            Err(e) => {
                tracing::warn!(dir = %path.display(), error = %e, "bake staging uninspectable, kept");
                continue;
            }
        };
        if !md.file_type().is_dir() {
            tracing::warn!(path = %path.display(), "bake staging name on no directory, kept");
            continue;
        }
        if !md.modified().is_ok_and(|m| m < cutoff) {
            continue;
        }
        match StagingLock::try_take(&path) {
            Ok(Some(_held)) => {
                let _ = std::fs::remove_dir_all(&path);
            }
            Ok(None) => {
                tracing::info!(dir = %path.display(), "old bake staging still held, kept");
            }
            Err(e) if pending && e.kind() == std::io::ErrorKind::NotFound => {
                if let Err(e) = std::fs::remove_dir(&path) {
                    tracing::info!(dir = %path.display(), error = %e, "unlocked pending bake staging not empty, kept");
                }
            }
            Err(e) => {
                tracing::warn!(dir = %path.display(), error = %e, "bake staging lock unreadable, kept");
            }
        }
    }
}

pub struct BakeQueue {
    cfg: BakeConfig,
    http: reqwest::Client,
    target: BakeTarget,
    quarantine: Arc<Quarantine>,
    wanted: PathBuf,
    inflight: PathBuf,
    notify: Notify,
    /// Keep the local worker and concurrent misses from moving or replacing
    /// a marker between a scan of the queue and its write.
    markers_lock: parking_lot::Mutex<()>,
    /// Deadline for each recently baked or stale archive, independent of other keys.
    recent: parking_lot::Mutex<std::collections::HashMap<ImposterKey, std::time::Instant>>,
    /// Names this queue as the holder in the markers it takes.
    token: String,
}

/// A marker's name: the archive, then the realm its renderer loads,
/// percent-encoded so it holds no comma or slash.
fn marker_name(archive: &ImposterKey, realm: &str) -> String {
    format!(
        "v{},{},{},{},{},{}",
        archive.version,
        archive.tile.level,
        archive.tile.x,
        archive.tile.y,
        archive.hex(),
        urlencoding::encode(realm)
    )
}

/// The longest marker name a filesystem takes.
const MAX_MARKER_NAME: usize = 255;

fn parse_marker(name: &str) -> Option<ImposterKey> {
    let mut parts = name.split(',');
    let version = parse_version(parts.next()?)?;
    let level = parts.next()?.parse().ok()?;
    let x = parts.next()?.parse().ok()?;
    let y = parts.next()?.parse().ok()?;
    let key = dcl_imposter_tiles::parse_key(parts.next()?)?;
    marker_realm(parts.next()?)?;
    if parts.next().is_some() {
        return None;
    }
    ImposterKey::new(version, level, x, y, key)
}

/// The realm a marker's name ends with, decoded; `None` when it names none.
fn marker_realm(encoded: &str) -> Option<String> {
    let realm = urlencoding::decode(encoded).ok()?.into_owned();
    (!realm.is_empty()).then_some(realm)
}

/// The realm of the marker at `path`.
fn realm_of(path: &Path) -> Option<String> {
    let name = path.file_name()?.to_str()?;
    marker_realm(name.rsplit_once(',')?.1)
}

/// A held marker's record: its holder's token and when the bake started.
fn holder_record(token: &str, started: SystemTime) -> String {
    let secs = started
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    format!("{token} {secs}\n")
}

fn parse_record(text: &str) -> Option<(&str, SystemTime)> {
    let (token, secs) = text.trim().split_once(' ')?;
    let secs = secs.parse().ok()?;
    Some((token, SystemTime::UNIX_EPOCH + Duration::from_secs(secs)))
}

/// Whether `path` still names the file `file` has open: a marker removed and
/// created again, or renamed over, since the open is another file.
#[cfg(unix)]
fn same_file(file: &std::fs::File, path: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    match (file.metadata(), std::fs::metadata(path)) {
        (Ok(a), Ok(b)) => a.dev() == b.dev() && a.ino() == b.ino(),
        _ => false,
    }
}

#[cfg(not(unix))]
fn same_file(_file: &std::fs::File, path: &Path) -> bool {
    path.exists()
}

/// The markers under `dir` of archives in the version this build's renderer
/// writes, oldest first. Those of another version are another build's, and
/// left to it; a name that is no archive is dropped.
fn markers(dir: &Path) -> Vec<(ImposterKey, PathBuf)> {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut found: Vec<(SystemTime, ImposterKey, PathBuf)> = Vec::new();
    for entry in rd.flatten() {
        let path = entry.path();
        let Some(tile) = entry.file_name().to_str().and_then(parse_marker) else {
            let _ = std::fs::remove_file(&path);
            continue;
        };
        if tile.version != dcl_imposter_tiles::BAKE_VERSION {
            continue;
        }
        let modified = entry
            .metadata()
            .and_then(|m| m.modified())
            .unwrap_or(SystemTime::UNIX_EPOCH);
        found.push((modified, tile, path));
    }
    found.sort_by(|a, b| (a.0, &a.2).cmp(&(b.0, &b.2)));
    found
        .into_iter()
        .map(|(_, tile, path)| (tile, path))
        .collect()
}

/// A marker taken for a bake: its path under `inflight/`, the open file
/// that keeps it locked, and when it was queued.
struct Claim {
    held: PathBuf,
    lock: std::fs::File,
    queued: Option<SystemTime>,
}

impl BakeQueue {
    pub fn new(cfg: BakeConfig, target: BakeTarget, quarantine: Arc<Quarantine>) -> Arc<Self> {
        let wanted = target.queue_dir.join("wanted");
        let inflight = target.queue_dir.join("inflight");
        for dir in [&wanted, &inflight] {
            if let Err(e) = std::fs::create_dir_all(dir) {
                tracing::warn!(dir = %dir.display(), error = %e, "creating the bake queue");
            }
        }
        Arc::new(Self {
            cfg,
            http: realm_client(),
            target,
            quarantine,
            wanted,
            inflight,
            notify: Notify::new(),
            markers_lock: parking_lot::Mutex::new(()),
            recent: parking_lot::Mutex::new(std::collections::HashMap::new()),
            token: uuid::Uuid::new_v4().simple().to_string(),
        })
    }

    /// Takes `wanted` for a bake: locks it, writes this holder's record and
    /// moves it under `inflight/`. The returned file keeps the lock. A marker
    /// removed and queued again since it was opened is another file, and is
    /// left for the next pass. The record is best effort (a full disk fails
    /// it): a marker without one goes by its age.
    fn claim(&self, archive: &ImposterKey, wanted: &Path) -> std::io::Result<Claim> {
        let _guard = self.markers_lock.lock();
        let mut file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(wanted)?;
        file.try_lock()?;
        if !same_file(&file, wanted) {
            return Err(std::io::ErrorKind::NotFound.into());
        }
        let queued = file.metadata().and_then(|m| m.modified()).ok();
        let record = holder_record(&self.token, SystemTime::now());
        if let Err(e) = file
            .set_len(0)
            .and_then(|()| file.write_all(record.as_bytes()))
        {
            tracing::warn!(archive = %archive.rel(), error = %e, "bake marker record not written");
        }
        let name = wanted.file_name().ok_or(std::io::ErrorKind::InvalidInput)?;
        let held = self.inflight.join(name);
        std::fs::rename(wanted, &held)?;
        Ok(Claim {
            held,
            lock: file,
            queued,
        })
    }

    /// The oldest wanted marker this queue can take. A marker another holder
    /// has locked, or has already moved, is left to it; one that cannot be
    /// taken for any other reason is dropped.
    fn claim_next(&self) -> Option<(ImposterKey, PathBuf, Claim)> {
        for (tile, wanted) in markers(&self.wanted) {
            match self.claim(&tile, &wanted) {
                Ok(claim) => return Some((tile, wanted, claim)),
                Err(e)
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::NotFound
                    ) => {}
                Err(e) => {
                    tracing::warn!(archive = %tile.rel(), error = %e, "bake marker unmovable, dropped");
                    let _ = std::fs::remove_file(&wanted);
                }
            }
        }
        None
    }

    /// Whether the marker of `claim` is still this queue's: it names this
    /// holder, or carries no record (its write failed) and is the file the
    /// claim locked.
    fn still_ours(&self, claim: &Claim) -> bool {
        let text = std::fs::read_to_string(&claim.held).unwrap_or_default();
        match parse_record(&text) {
            Some((token, _)) => token == self.token,
            None => same_file(&claim.lock, &claim.held),
        }
    }

    /// Puts a claimed marker back in the queue with the age it was queued
    /// at, unless a newer key is queued for the tile. A marker another holder
    /// took is left to it. Answers whether it went back.
    fn requeue(&self, archive: &ImposterKey, wanted: &Path, claim: &Claim) -> bool {
        let _guard = self.markers_lock.lock();
        if !self.still_ours(claim) {
            tracing::warn!(archive = %archive.rel(), "bake marker taken by another holder, not requeued");
            return false;
        }
        let realm = realm_of(&claim.held);
        if markers(&self.wanted)
            .iter()
            .any(|(queued, path)| queued.tile == archive.tile && realm_of(path) == realm)
        {
            let _ = std::fs::remove_file(&claim.held);
            return false;
        }
        if let Some(queued) = claim.queued {
            let _ = claim.lock.set_modified(queued);
        }
        if let Err(e) = std::fs::rename(&claim.held, wanted) {
            tracing::warn!(archive = %archive.rel(), error = %e, "bake marker not requeued");
            return false;
        }
        true
    }

    /// Counts a failed bake for each held marker whose holder is gone (no
    /// lock on it) or overdue, and removes it. A marker without a record
    /// goes by its age alone.
    fn reclaim(&self) {
        let now = SystemTime::now();
        for (archive, held) in markers(&self.inflight) {
            let Ok(file) = std::fs::File::open(&held) else {
                continue;
            };
            let text = std::fs::read_to_string(&held).unwrap_or_default();
            let record = parse_record(&text);
            let started = match record {
                Some((_, started)) => started,
                None => file.metadata().and_then(|m| m.modified()).unwrap_or(now),
            };
            let overdue =
                now.duration_since(started).unwrap_or_default() > self.cfg.timeout + HOLD_GRACE;
            let gone = record.is_some() && file.try_lock().is_ok();
            // A claim may have renamed a new marker over this one since the open.
            if !(gone || overdue) || !same_file(&file, &held) {
                continue;
            }
            tracing::warn!(archive = %archive.rel(), overdue, "bake failed, its baker died during it");
            self.quarantine.record_failure(&archive);
            let _ = std::fs::remove_file(held);
        }
    }

    fn recently_baked(&self, archive: &ImposterKey) -> bool {
        self.recent
            .lock()
            .get(archive)
            .is_some_and(|until| *until > std::time::Instant::now())
    }

    fn rest_archive(&self, archive: ImposterKey, duration: Duration) {
        let mut recent = self.recent.lock();
        let now = std::time::Instant::now();
        if recent.len() >= MAX_RECENT_BAKES {
            recent.retain(|_, until| *until > now);
        }
        recent.insert(archive, now + duration);
    }

    /// The worker, a fleet-wide job: it bakes in the process holding the
    /// `imposters-bake` lease and stands down in an API replica.
    pub fn spawn_worker(self: &Arc<Self>, jobs: &crate::jobs::Jobs) {
        let this = self.clone();
        jobs.spawn_leased("imposters-bake", move |ctx| {
            let this = this.clone();
            async move {
                this.worker(ctx.cancel).await;
                Ok(())
            }
        });
    }

    /// Queues `archive` for a bake that loads `realm`, unless it was baked
    /// within the cooldown, is queued or held already, a held marker of
    /// `realm` has a tile above it (the renderer also asks for missing
    /// children, which can be requested again after it finishes), or the queue is
    /// full. The marker `realm` has for another key of the tile is replaced:
    /// the latest key it asked for is the one baked.
    pub fn enqueue(&self, archive: ImposterKey, realm: &str) -> bool {
        if self.recently_baked(&archive) {
            return false;
        }
        let _guard = self.markers_lock.lock();
        let of_realm = |marker: &Path| realm_of(marker).as_deref() == Some(realm);
        if markers(&self.inflight).iter().any(|(held, marker)| {
            *held == archive
                || (held.tile != archive.tile
                    && held.tile.covers(&archive.tile)
                    && of_realm(marker))
        }) {
            return false;
        }
        let mut wanted = markers(&self.wanted);
        if wanted.iter().any(|(queued, _)| *queued == archive) {
            return false;
        }
        if let Some(index) = wanted
            .iter()
            .position(|(queued, marker)| queued.tile == archive.tile && of_realm(marker))
        {
            let (_, stale) = wanted.remove(index);
            let _ = std::fs::remove_file(stale);
        }
        if wanted.len() >= self.cfg.queue_depth {
            return false;
        }
        let name = marker_name(&archive, realm);
        if name.len() > MAX_MARKER_NAME {
            tracing::warn!(archive = %archive.rel(), %realm, "bake not enqueued, the realm's address is too long for a marker");
            return false;
        }
        let created = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(self.wanted.join(&name));
        if created.is_err() {
            return false;
        }
        self.notify.notify_one();
        true
    }

    pub fn snapshot(&self) -> (Vec<TileKey>, Option<TileKey>) {
        let queue = markers(&self.wanted)
            .into_iter()
            .map(|(archive, _)| archive.tile)
            .collect();
        let inflight = markers(&self.inflight)
            .into_iter()
            .map(|(archive, _)| archive.tile)
            .next();
        (queue, inflight)
    }

    async fn worker(self: Arc<Self>, cancel: CancellationToken) {
        loop {
            if cancel.is_cancelled() {
                return;
            }
            self.reclaim();
            let Some((archive, wanted, claim)) = self.claim_next() else {
                tokio::select! {
                    _ = self.notify.notified() => {}
                    _ = tokio::time::sleep(self.cfg.poll) => {}
                    _ = cancel.cancelled() => return,
                }
                continue;
            };
            let tile = archive.tile;
            // A claimed marker parsed, so it names its realm.
            let realm = realm_of(&claim.held).unwrap_or_default();
            if self.quarantine.is_quarantined(&archive) {
                tracing::info!(archive = %archive.rel(), "bake suppressed, archive quarantined");
            } else if self.recently_baked(&archive) {
                tracing::info!(archive = %archive.rel(), "bake suppressed, archive baked recently");
            } else if !self.target.needs_bake(&archive).await {
                tracing::info!(archive = %archive.rel(), "bake suppressed by stored archive");
            } else if let Err(reason) = realm_ready(&self.http, &realm).await {
                tracing::info!(tile = %tile.label(), %reason, "bake deferred, realm not ready");
            } else {
                match run_bake(&self.cfg, &self.target, &realm, archive, &cancel).await {
                    Err(e) if e.is::<Cancelled>() => {
                        self.requeue(&archive, &wanted, &claim);
                        return;
                    }
                    Err(e) if e.is::<RealmUnavailable>() => {
                        tracing::info!(tile = %tile.label(), "bake deferred, renderer could not load realm");
                        self.rest_archive(archive, super::bake_rows::REALM_RETRY);
                    }
                    Err(e) if e.is::<StaleKey>() => {
                        tracing::info!(archive = %archive.rel(), "bake skipped, the realm's scenes give the tile another key");
                        self.rest_archive(archive, super::bake_rows::REALM_RETRY);
                    }
                    Ok(baked) => {
                        tracing::info!(tile = %tile.label(), count = baked.kept, degraded = baked.degraded, "bake harvested");
                        self.quarantine.record_success(&archive);
                        self.rest_archive(archive, BAKE_COOLDOWN);
                    }
                    Err(e) => {
                        tracing::warn!(tile = %tile.label(), error = %format!("{e:#}"), "bake failed");
                        if e.downcast_ref::<Unfinished>()
                            .is_some_and(Unfinished::uncounted)
                        {
                            self.rest_archive(archive, BAKE_COOLDOWN);
                        } else {
                            self.quarantine.record_failure(&archive);
                        }
                    }
                }
            }
            if self.still_ours(&claim) {
                let _ = std::fs::remove_file(&claim.held);
            } else {
                tracing::warn!(tile = %tile.label(), "bake marker taken by another holder, left to it");
            }
        }
    }
}

/// The client that asks the realm whether it is ready: built as every
/// upstream client is (`dcl_http::HttpClientCfg`), so a reserved name
/// such as `realm.localhost` never reaches the system resolver.
pub(crate) fn realm_client() -> reqwest::Client {
    dcl_http::http_client(
        "imposters-realm",
        &dcl_http::HttpClientCfg::default()
            .with_total_timeout(Duration::from_secs(10))
            .following_redirects(10),
    )
}

/// The renderer gives up on a realm whose `/about` is not a 200.
pub(crate) async fn realm_ready(http: &reqwest::Client, server: &str) -> Result<(), String> {
    let url = format!("{}/about", server.trim_end_matches('/'));
    match http.get(&url).send().await {
        Ok(resp) if resp.status() == reqwest::StatusCode::OK => Ok(()),
        Ok(resp) => Err(format!("{url} answered {}", resp.status())),
        Err(e) => Err(format!("{url}: {e}")),
    }
}

pub fn bake_args(
    archive: &ImposterKey,
    server: &str,
    cfg: &BakeConfig,
    staging: &Path,
) -> Vec<String> {
    let tile = archive.tile;
    let extent = 1i32 << tile.level;
    let half = extent / 2;
    let mut args = vec!["--server".to_string(), server.to_string()];
    if cfg.imposter_source.is_empty() {
        args.push("--no-download".to_string());
    } else {
        args.push("--imposter-source".to_string());
        args.push(cfg.imposter_source.clone());
    }
    args.extend([
        "--expect-key".to_string(),
        archive.expect_arg(),
        "--location".to_string(),
        format!("{},{}", tile.x + half, tile.y + half),
        "--range".to_string(),
        half.max(1).to_string(),
        "--levels".to_string(),
        tile.level.to_string(),
        "--threads".to_string(),
        "4".to_string(),
        "--zip-output".to_string(),
        staging.display().to_string(),
    ]);
    args
}

/// A bake's kept archives, and those of them that hold a scene that failed.
#[derive(Debug, Default)]
pub struct Baked {
    pub kept: usize,
    /// Those of `kept` that were not there before.
    pub placed: usize,
    pub degraded: usize,
}

impl From<Harvested> for Baked {
    fn from(harvested: Harvested) -> Self {
        Self {
            kept: harvested.kept,
            placed: harvested.placed,
            degraded: harvested.degraded,
        }
    }
}

/// Runs the renderer for `tile` against the realm at `server` (the address a
/// missing request named) and harvests what it wrote. `cancel` stops
/// the bake only while the renderer runs (its process group is killed, the
/// answer is [`Cancelled`]). A renderer that fails or outlives the timeout
/// answers [`Unfinished`], with what it had finished harvested all the same,
/// and so does one that ends without `archive`.
/// A harvest that has started runs to its end, also
/// when this future is dropped, so what it published is what is answered.
pub async fn run_bake(
    cfg: &BakeConfig,
    target: &BakeTarget,
    server: &str,
    archive: ImposterKey,
    cancel: &CancellationToken,
) -> Result<Baked> {
    let tile = archive.tile;
    let staging = {
        let dir = target.staging_dir.clone();
        let (path, owner) = tokio::task::spawn_blocking(move || StagingLock::create(&dir))
            .await
            .context("staging task")??;
        Staging {
            path,
            owner: Some(owner),
        }
    };
    let staging_dir = staging.path.clone();
    let staging_path = staging_dir.as_path();

    let mut argv: Vec<String> = cfg.wrapper.split_whitespace().map(String::from).collect();
    argv.push(cfg.bin.clone());
    argv.extend(bake_args(&archive, server, cfg, staging_path));
    let program = argv.remove(0);

    tracing::info!(tile = %tile.label(), %program, args = ?argv, "bake starting");
    let mut cmd = tokio::process::Command::new(&program);
    cmd.args(&argv);
    #[cfg(unix)]
    cmd.process_group(0);
    cmd.kill_on_drop(true);
    let job = match cfg
        .confined
        .as_ref()
        .map(|volume| {
            volume.prepare_claimed_job(
                staging_path,
                crate::shared::generator_work::GpuAccess::CharDevices,
            )
        })
        .transpose()
    {
        Ok(job) => job,
        Err(e) => {
            staging.discard().await;
            return Err(e).context("preparing confined bake");
        }
    };
    let spawned = match &job {
        Some(job) => job
            .spawn(cmd, crate::shared::generator_work::ChildOutput::Capture)
            .map_err(anyhow::Error::from),
        None => {
            crate::shared::generator_work::unconfined_env(&mut cmd);
            cmd.env("XDG_DATA_HOME", staging_path.join("xdg/data"))
                .env("XDG_CACHE_HOME", staging_path.join("xdg/cache"))
                .env("XDG_CONFIG_HOME", staging_path.join("xdg/config"))
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            cmd.spawn().map_err(anyhow::Error::from)
        }
    };
    let child = match spawned {
        Ok(child) => child,
        Err(e) => {
            staging.discard().await;
            return Err(e).with_context(|| format!("spawning {program}"));
        }
    };
    // Dropping the wait kills the renderer's process group.
    let output = tokio::select! {
        output = tokio::time::timeout(
            cfg.timeout,
            crate::shared::generator_work::wait_bounded(child),
        ) => output,
        _ = cancel.cancelled() => {
            staging.discard().await;
            return Err(Cancelled.into());
        }
    };
    let failure = match output {
        Ok(Ok(output)) if output.status.success() => None,
        Ok(Ok(output)) if output.status.code() == Some(i32::from(REALM_UNAVAILABLE_EXIT)) => {
            staging.discard().await;
            return Err(RealmUnavailable.into());
        }
        Ok(Ok(output)) if output.status.code() == Some(i32::from(STALE_KEY_EXIT)) => {
            staging.discard().await;
            return Err(StaleKey.into());
        }
        result => {
            let timed_out = result.is_err();
            let error = match result {
                Ok(Ok(output)) => {
                    let text = format!(
                        "{}\n{}",
                        String::from_utf8_lossy(&output.stdout),
                        String::from_utf8_lossy(&output.stderr)
                    );
                    let lines: Vec<_> = text
                        .lines()
                        .filter(|line| !line.is_empty())
                        .rev()
                        .take(3)
                        .collect();
                    let tail = lines.into_iter().rev().collect::<Vec<_>>().join(" | ");
                    anyhow!("bake exited with {}; impost: {tail}", output.status)
                }
                Ok(Err(e)) => anyhow!(e).context("waiting for bake process"),
                Err(_) => anyhow!("bake timed out after {:?}", cfg.timeout),
            };
            Some((timed_out, error))
        }
    };

    // Also what a renderer that failed or ran out of time had finished: an
    // archive gets its spec last, and one without it fails its verification.
    // The task owns the staging: it ends, removes the directory and only
    // then unlocks it even when nothing awaits it any more.
    let harvested = {
        let target = target.clone();
        tokio::task::spawn_blocking(move || {
            let harvested = harvest(&target, &staging.path, archive);
            staging.remove();
            harvested
        })
        .await
        .context("harvest task")?
    };
    let harvested = match harvested {
        Ok(harvested) => harvested,
        Err(e) if failure.is_some() => {
            tracing::warn!(tile = %tile.label(), error = %format!("{e:#}"), "an unfinished bake's archives were not kept");
            Harvested::default()
        }
        Err(e) => return Err(e),
    };
    if let Some(store) = &target.store
        && let Some(pass) = store.spawn_evict_if_over_budget()
        && let Err(error) = pass.await
    {
        tracing::warn!(%error, "imposter eviction task failed");
    }
    if harvested.conflicted > 0 {
        // Usual when a tile already published is baked again.
        tracing::warn!(tile = %tile.label(), conflicted = harvested.conflicted, kept = harvested.kept, "baked zips conflict with their publications; the published archives stay");
    }
    if let Some((timed_out, error)) = failure {
        return Err(Unfinished {
            baked: harvested.into(),
            timed_out,
            unpublished: false,
            error,
        }
        .into());
    }
    // A competing writer may have published a healthy copy of the requested
    // tile while the renderer ran. Keeping children does not change that.
    if matches!(harvested.requested, Some(Outcome::Conflict(_)))
        || (harvested.kept == 0 && harvested.conflicted > 0)
    {
        return Err(BakeConflict(harvested.conflicted).into());
    }
    if harvested.kept == 0 {
        if harvested.unpublished > 0 {
            return Err(PublishUnavailable(harvested.unpublished).into());
        }
        if harvested.refused > 0 {
            return Err(anyhow!(
                "bake produced no harvestable zips; {} staged entries refused (a link, no regular file or too large)",
                harvested.refused
            ));
        }
        return Err(anyhow!("bake produced no harvestable zips"));
    }
    // An old, damaged publication can still exist after only the children
    // were kept. Also check for eviction from a budgeted local store.
    if harvested.requested.is_none() || !target.holds(&archive).await {
        return Err(Unfinished {
            unpublished: harvested.unpublished > 0,
            baked: harvested.into(),
            timed_out: false,
            error: anyhow!("bake did not make the archive it was asked for"),
        }
        .into());
    }
    Ok(harvested.into())
}

/// Whether a publication failed on the key's file rather than on the ledger:
/// an I/O error, or a key that changed under every attempt (which a file
/// removed or replaced by another host looks like).
fn file_fault(e: &anyhow::Error) -> bool {
    e.is::<crate::publication::Busy>()
        || e.chain()
            .any(|cause| cause.downcast_ref::<std::io::Error>().is_some())
}

/// What [`harvest`] kept, how many verified zips it could not publish, and
/// how many conflict with a healthy archive published under their key.
#[derive(Debug, Default, PartialEq, Eq)]
struct Harvested {
    kept: usize,
    /// The outcome for the requested key alone. Absent if it was missing,
    /// failed verification or could not be stored.
    requested: Option<Outcome>,
    /// Those of `kept` that were not there before.
    placed: usize,
    unpublished: usize,
    conflicted: usize,
    /// Staged entries refused: a link, no regular file, too large.
    refused: usize,
    /// Those of `kept` whose spec says they hold a scene that failed.
    degraded: usize,
}

/// Directory entries one harvest walks at most, across its version and level
/// directories: a level-5 tile holds 1,365 tiles of levels 0 to 5.
const HARVEST_MAX_ENTRIES: usize = 4096;
/// Refused staged entries a harvest logs one by one; the rest are counted.
const HARVEST_REFUSALS_LOGGED: usize = 8;

/// Whether `path` is a directory itself, not a link to one.
fn real_dir(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|md| md.file_type().is_dir())
}

/// The bytes of the regular file the renderer left at `path`, at most `cap`
/// of them: opened without following a link and without waiting on a FIFO,
/// then checked on its descriptor, and read only up to `cap`, so a file
/// that grows past it is refused too.
fn read_staged(path: &Path, cap: usize) -> std::io::Result<Vec<u8>> {
    use std::io::Read as _;
    let refused = |why: &str| std::io::Error::new(std::io::ErrorKind::InvalidData, why.to_string());
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC);
    }
    let file = options.open(path)?;
    let md = file.metadata()?;
    if !md.file_type().is_file() {
        return Err(refused("not a regular file"));
    }
    let cap64 = u64::try_from(cap).unwrap_or(u64::MAX);
    if md.len() > cap64 {
        return Err(refused("larger than an archive may be"));
    }
    let mut bytes = Vec::with_capacity(usize::try_from(md.len()).unwrap_or(cap));
    file.take(cap64.saturating_add(1)).read_to_end(&mut bytes)?;
    if bytes.len() > cap {
        return Err(refused("grew past the size an archive may be"));
    }
    Ok(bytes)
}

/// Counts a refused staged entry, logging the first ones.
fn refuse(harvested: &mut Harvested, path: &Path, why: &dyn std::fmt::Display) {
    harvested.refused += 1;
    if harvested.refused <= HARVEST_REFUSALS_LOGGED {
        tracing::warn!(path = %path.display(), reason = %why, "staged bake output refused");
    }
}

/// Keeps every verified zip up to the requested level under `staging/imposters/v*/`:
/// landed in the store, or with publications on published under its key.
/// What the renderer left is not trusted: no link is followed (a directory
/// on the way that is a link is skipped, an archive is opened with
/// `O_NOFOLLOW`), an archive that is no regular file or is larger than
/// [`super::MAX_ARCHIVE_BYTES`] is refused without blocking, and at most
/// [`HARVEST_MAX_ENTRIES`] entries are walked. A refused entry is logged and
/// counted ([`Harvested::refused`]); its siblings are still kept.
fn harvest(target: &BakeTarget, staging: &Path, requested: ImposterKey) -> Result<Harvested> {
    let mut harvested = Harvested::default();
    let mut walked = 0usize;
    let imposters = staging.join("imposters");
    match std::fs::symlink_metadata(&imposters) {
        // Nothing staged.
        Err(_) => return Ok(harvested),
        Ok(md) if !md.file_type().is_dir() => {
            refuse(&mut harvested, &imposters, &"not a directory");
            return Ok(harvested);
        }
        Ok(_) => {}
    }
    let Ok(versions) = std::fs::read_dir(&imposters) else {
        return Ok(harvested);
    };
    'walk: for version in versions.flatten() {
        walked += 1;
        if walked > HARVEST_MAX_ENTRIES {
            break 'walk;
        }
        let version_name = version.file_name().to_string_lossy().into_owned();
        if parse_version(&version_name).is_none() {
            continue;
        }
        if !real_dir(&version.path()) {
            refuse(&mut harvested, &version.path(), &"not a directory");
            continue;
        }
        for level in 0..=requested.tile.level {
            let level_dir = version.path().join(level.to_string());
            if std::fs::symlink_metadata(&level_dir).is_err() {
                continue;
            }
            if !real_dir(&level_dir) {
                refuse(&mut harvested, &level_dir, &"not a directory");
                continue;
            }
            let Ok(rd) = std::fs::read_dir(&level_dir) else {
                continue;
            };
            for entry in rd.flatten() {
                walked += 1;
                if walked > HARVEST_MAX_ENTRIES {
                    break 'walk;
                }
                let name = entry.file_name().to_string_lossy().into_owned();
                let Some(key) = parse_zip_request(&version_name, &level.to_string(), &name) else {
                    continue;
                };
                let bytes = match read_staged(&entry.path(), super::MAX_ARCHIVE_BYTES) {
                    Ok(bytes) => bytes,
                    Err(e) => {
                        refuse(&mut harvested, &entry.path(), &e);
                        continue;
                    }
                };
                let degraded = match super::zips::verify_zip(&bytes, &key) {
                    Ok(spec) => spec.degraded,
                    Err(e) => {
                        tracing::warn!(file = %name, error = %format!("{e:#}"), "harvest zip failed verification");
                        continue;
                    }
                };
                let rel = key.rel();
                let outcome = if let Some(published) = &target.published {
                    // Harvest runs on a blocking thread of the runtime.
                    let body = bytes::Bytes::from(bytes);
                    let publish = || {
                        tokio::runtime::Handle::current().block_on(super::publish_verified(
                            published,
                            &rel,
                            &key,
                            body.clone(),
                        ))
                    };
                    let outcome = match publish() {
                        // A file fault on the mount costs one more try, not a bake.
                        Err(e) if file_fault(&e) => {
                            tracing::debug!(key = %rel, error = %format!("{e:#}"), "publishing a baked zip failed; trying once more");
                            publish()
                        }
                        outcome => outcome,
                    };
                    match outcome {
                        Ok(outcome) => outcome,
                        Err(e) => {
                            tracing::warn!(key = %rel, error = %format!("{e:#}"), "publishing a baked zip failed");
                            harvested.unpublished += 1;
                            continue;
                        }
                    }
                } else if let Some(store) = &target.store {
                    // Written through the store, never renamed from staging,
                    // which may lie on another filesystem.
                    let held = store.path(&rel).is_some_and(|path| path.is_file());
                    store.land_blocking(&rel, &bytes)?;
                    if held { Outcome::Kept } else { Outcome::Placed }
                } else {
                    continue;
                };
                if key == requested {
                    harvested.requested = Some(outcome);
                }
                if matches!(outcome, Outcome::Conflict(_)) {
                    harvested.conflicted += 1;
                    continue;
                }
                harvested.kept += 1;
                harvested.placed += usize::from(outcome == Outcome::Placed);
                harvested.degraded += usize::from(degraded);
            }
        }
    }
    if walked > HARVEST_MAX_ENTRIES {
        tracing::warn!(
            limit = HARVEST_MAX_ENTRIES,
            "the bake left more staged entries than a harvest walks; the rest are not kept"
        );
    }
    if harvested.refused > HARVEST_REFUSALS_LOGGED {
        tracing::warn!(
            refused = harvested.refused,
            "staged bake output refused (the first ones logged)"
        );
    }
    Ok(harvested)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::filecache::tests::{TempDir, tempdir};
    use crate::imposters::bake_rows::{BakeRows as _, MemoryBakeRows, Policy, RowBakes};
    use crate::imposters::zips;
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;
    use std::sync::Mutex;

    /// The realm the tests' bakes are queued for and load.
    const TEST_REALM: &str = "https://catalyst.example";

    fn test_cfg(bin: &str) -> BakeConfig {
        BakeConfig {
            confined: None,
            // Through sh, not exec: exec of the just-written script fails with
            // ETXTBSY while a sibling test's forked child still holds its write fd.
            wrapper: "/bin/sh".to_string(),
            bin: bin.to_string(),
            imposter_source: String::new(),
            timeout: Duration::from_secs(30),
            queue_depth: 1,
            poll: POLL,
        }
    }

    /// A key per small number, as distinct as real ones.
    fn k(n: u64) -> u128 {
        (u128::from(n) << 64) | u128::from(n)
    }

    /// The archive a miss of `tile` asks for: the key the fake renderers
    /// write for 2,4.
    fn asked(tile: TileKey) -> ImposterKey {
        ImposterKey::new(1, tile.level, tile.x, tile.y, k(777)).unwrap()
    }

    /// [`run_bake`] of the archive [`asked`] for `tile`.
    async fn run_bake_tile(
        cfg: &BakeConfig,
        target: &BakeTarget,
        tile: TileKey,
        cancel: &CancellationToken,
    ) -> Result<usize> {
        run_bake(cfg, target, TEST_REALM, asked(tile), cancel)
            .await
            .map(|baked| baked.kept)
    }

    #[test]
    fn production_bake_poll_is_five_seconds() {
        assert_eq!(POLL, Duration::from_secs(5));
    }

    #[cfg(unix)]
    fn write_script(dir: &Path, name: &str, body: &str) -> String {
        let path = dir.join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path.display().to_string()
    }

    fn store(dir: &TempDir) -> Arc<FileCache> {
        let store = Arc::new(FileCache::new(dir.0.join("root"), u64::MAX));
        store.init().unwrap();
        store
    }

    fn staging_entries(store: &FileCache) -> usize {
        std::fs::read_dir(store.tmp_dir())
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with("bake-"))
            .count()
    }

    #[test]
    fn args_for_level_zero() {
        let cfg = test_cfg("/bin/impost");
        let archive = asked(TileKey::new(0, 7, -3).unwrap());
        let args = bake_args(&archive, TEST_REALM, &cfg, Path::new("/s/j1"));
        assert_eq!(
            args,
            vec![
                "--server",
                "https://catalyst.example",
                "--no-download",
                "--expect-key",
                "v1/0/7,-3=00000000000003090000000000000309",
                "--location",
                "7,-3",
                "--range",
                "1",
                "--levels",
                "0",
                "--threads",
                "4",
                "--zip-output",
                "/s/j1",
            ]
        );
    }

    /// With this node's store named, the renderer downloads what it holds
    /// and bakes only the rest.
    #[test]
    fn a_bake_downloads_from_the_node_when_it_is_named() {
        let mut cfg = test_cfg("/bin/impost");
        cfg.imposter_source = "https://node.example/bvimposters".to_string();
        let args = bake_args(
            &asked(TileKey::new(0, 7, -3).unwrap()),
            TEST_REALM,
            &cfg,
            Path::new("/s/j1"),
        );
        assert_eq!(
            args[2..4],
            ["--imposter-source", "https://node.example/bvimposters"]
        );
        assert!(!args.contains(&"--no-download".to_string()));
    }

    #[test]
    fn args_for_level_two() {
        let cfg = test_cfg("/bin/impost");
        let archive = asked(TileKey::new(2, -64, -128).unwrap());
        let args = bake_args(&archive, TEST_REALM, &cfg, Path::new("/s/j2"));
        assert_eq!(args[4], "v1/2/-64,-128=00000000000003090000000000000309");
        assert_eq!(args[6], "-62,-126");
        assert_eq!(args[8], "2");
        assert_eq!(args[10], "2");
    }

    #[cfg(unix)]
    fn multi_level_bake_script(dir: &TempDir) -> String {
        let fixtures = dir.0.join("fixtures");
        std::fs::create_dir_all(&fixtures).unwrap();
        std::fs::write(
            fixtures.join("2,4.00000000000003090000000000000309.zip"),
            zips::test_zip_bytes(2, 4, k(777)),
        )
        .unwrap();
        std::fs::write(
            fixtures.join("2,4.00000000000003780000000000000378.zip"),
            zips::test_zip_bytes(2, 4, k(888)),
        )
        .unwrap();
        std::fs::write(
            fixtures.join("3,5.00000000000003e700000000000003e7.zip"),
            zips::test_zip_bytes(3, 5, k(999)),
        )
        .unwrap();
        let body = format!(
            "out=\"\"\nwhile [ $# -gt 0 ]; do\n  if [ \"$1\" = \"--zip-output\" ]; then out=\"$2\"; fi\n  shift\ndone\nmkdir -p \"$out/imposters/v1/0\" \"$out/imposters/v1/1\"\ncp '{f}/2,4.00000000000003090000000000000309.zip' \"$out/imposters/v1/1/\"\ncp '{f}/2,4.00000000000003780000000000000378.zip' \"$out/imposters/v1/0/\"\ncp '{f}/3,5.00000000000003e700000000000003e7.zip' \"$out/imposters/v1/0/\"",
            f = fixtures.display()
        );
        write_script(&dir.0, "fake-impost.sh", &body)
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn fake_bake_harvests_all_levels() {
        let dir = tempdir("bake-harvest");
        let store = store(&dir);
        let script = multi_level_bake_script(&dir);
        let tile = TileKey::new(1, 2, 4).unwrap();
        let harvested = run_bake_tile(
            &test_cfg(&script),
            &BakeTarget::legacy(store.clone()),
            tile,
            &CancellationToken::new(),
        )
        .await
        .unwrap();
        assert_eq!(harvested, 3);
        assert!(
            store
                .store_dir()
                .join("v1")
                .join("1")
                .join("2,4.00000000000003090000000000000309.zip")
                .exists()
        );
        assert!(
            store
                .store_dir()
                .join("v1")
                .join("0")
                .join("2,4.00000000000003780000000000000378.zip")
                .exists()
        );
        assert!(
            store
                .store_dir()
                .join("v1")
                .join("0")
                .join("3,5.00000000000003e700000000000003e7.zip")
                .exists()
        );
        assert_eq!(staging_entries(&store), 0);
    }

    #[cfg(unix)]
    fn shared_bake_script(dir: &TempDir) -> String {
        let fixtures = dir.0.join("fixtures");
        std::fs::create_dir_all(&fixtures).unwrap();
        std::fs::write(
            fixtures.join("2,4.00000000000003090000000000000309.zip"),
            zips::test_degraded_zip_bytes(2, 4, k(777)),
        )
        .unwrap();
        std::fs::write(
            fixtures.join("3,5.00000000000003e700000000000003e7.zip"),
            zips::test_zip_bytes(3, 5, k(999)),
        )
        .unwrap();
        let body = format!(
            "out=\"\"\nwhile [ $# -gt 0 ]; do\n  if [ \"$1\" = \"--zip-output\" ]; then out=\"$2\"; fi\n  shift\ndone\nmkdir -p \"$out/imposters/v1/0\"\ncp '{f}/2,4.00000000000003090000000000000309.zip' \"$out/imposters/v1/0/\"\ncp '{f}/3,5.00000000000003e700000000000003e7.zip' \"$out/imposters/v1/0/\"",
            f = fixtures.display()
        );
        write_script(&dir.0, "fake-impost.sh", &body)
    }

    /// With publications, a bake publishes each zip under its key and writes
    /// nothing outside its workspace.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_shared_bake_publishes_and_keeps_nothing_local() {
        let dir = tempdir("bake-shared");
        let script = shared_bake_script(&dir);
        let shared = dir.0.join("shared");
        std::fs::create_dir_all(&shared).unwrap();
        let published = PublishedStore::open(
            shared.clone(),
            crate::publication::IMPOSTERS,
            crate::publication::MemoryLedger::shared(),
        )
        .unwrap();
        let workspace = dir.0.join("bakes");
        let target = BakeTarget::shared(workspace.clone(), published.clone());
        let tile = TileKey::new(0, 2, 4).unwrap();
        assert_eq!(
            run_bake_tile(&test_cfg(&script), &target, tile, &CancellationToken::new())
                .await
                .unwrap(),
            2
        );
        for (x, y, crc) in [(2, 4, 777), (3, 5, 999)] {
            let key = crate::imposters::key::ImposterKey::new(1, 0, x, y, k(crc)).unwrap();
            assert!(published.contains(&key.rel()));
        }
        assert!(!shared.join("realms").exists(), "under no realm");
        let mut top: Vec<_> = std::fs::read_dir(&dir.0)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        top.sort();
        assert_eq!(top, ["bakes", "fake-impost.sh", "fixtures", "shared"]);
        assert_eq!(
            std::fs::read_dir(workspace.join("staging"))
                .unwrap()
                .count(),
            0
        );
    }

    /// A bake whose zips are good but cannot be published (the ledger is
    /// down) fails as [`PublishUnavailable`], which the worker does not
    /// count against the tile, and still removes its staging.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_unpublishable_bake_is_not_the_tiles_failure() {
        let dir = tempdir("bake-shared-down");
        let script = shared_bake_script(&dir);
        let shared = dir.0.join("shared");
        std::fs::create_dir_all(&shared).unwrap();
        let published = PublishedStore::open(
            shared,
            crate::publication::IMPOSTERS,
            Arc::new(crate::publication::DownLedger),
        )
        .unwrap();
        let workspace = dir.0.join("bakes");
        let target = BakeTarget::shared(workspace.clone(), published);
        let err = run_bake_tile(
            &test_cfg(&script),
            &target,
            TileKey::new(0, 2, 4).unwrap(),
            &CancellationToken::new(),
        )
        .await
        .unwrap_err();
        assert_eq!(
            err.downcast_ref::<PublishUnavailable>().map(|e| e.0),
            Some(2)
        );
        assert_eq!(
            std::fs::read_dir(workspace.join("staging"))
                .unwrap()
                .count(),
            0
        );
    }

    /// Runs one bake of `archive` through the row baker, queued for
    /// `realm` (a [`ready_realm`]): queues it, and returns how many times the
    /// renderer ran once the baker is done with it.
    #[cfg(unix)]
    async fn bake_through_the_worker(
        dir: &TempDir,
        published: PublishedStore,
        rows: Arc<MemoryBakeRows>,
        realm: &str,
        archive: ImposterKey,
    ) -> usize {
        let inner = shared_bake_script(dir);
        let runs = dir.0.join("runs");
        let bin = write_script(
            &dir.0,
            "counting-impost.sh",
            &format!(
                "echo run >> '{}'\nexec /bin/sh '{inner}' \"$@\"",
                runs.display()
            ),
        );
        let cfg = test_cfg(&bin);
        // The realm asked for readiness is not the one the fake renderer names.
        let target = BakeTarget::shared(dir.0.join("bakes"), published);
        let mut policy = Policy::new(2, Duration::from_secs(3600), cfg.timeout);
        policy.poll = Duration::from_millis(50);
        let bakes = RowBakes::new(rows.clone(), 1, policy, Some((cfg, target)));
        let cancel = CancellationToken::new();
        let worker = tokio::spawn(bakes.clone().worker(cancel.clone()));
        assert!(
            rows.enqueue(realm, archive, false, 1)
                .await
                .unwrap()
                .queued()
        );
        let ran = || std::fs::read_to_string(&runs).map_or(0, |text| text.lines().count());
        tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                let open = rows.snapshot(2).await.unwrap();
                if ran() > 0 && open.queued.is_empty() && open.baking.is_empty() {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the worker baked the tile");
        cancel.cancel();
        worker.await.unwrap();
        ran()
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_damaged_publication_is_baked_again() {
        let dir = tempdir("bake-worker-repair");
        let shared = dir.0.join("shared");
        std::fs::create_dir_all(&shared).unwrap();
        let published = PublishedStore::open(
            shared,
            crate::publication::IMPOSTERS,
            crate::publication::MemoryLedger::shared(),
        )
        .unwrap();
        let archive = asked(TileKey::new(0, 2, 4).unwrap());
        let bytes = zips::test_zip_bytes(2, 4, k(777));
        let rel = archive.rel();
        crate::imposters::publish_verified(&published, &rel, &archive, bytes.into())
            .await
            .unwrap();
        let target = BakeTarget::shared(dir.0.join("bakes"), published.clone());
        assert!(!target.needs_bake(&archive).await);
        let path = published.path(&rel).unwrap();
        std::fs::write(&path, b"cut short").unwrap();
        assert!(target.needs_bake(&archive).await);
        let realm = ready_realm().await;
        let runs =
            bake_through_the_worker(&dir, published, MemoryBakeRows::shared(), &realm, archive)
                .await;
        assert_eq!(runs, 1);
        assert!(!target.needs_bake(&archive).await);
        let repaired = std::fs::read(path).unwrap();
        assert!(zips::verify_zip(&repaired, &archive).unwrap().degraded);
    }

    /// A bake counts the archives it kept whose spec says degraded.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_bake_counts_its_degraded_archives() {
        let dir = tempdir("bake-degraded");
        let cfg = test_cfg(&shared_bake_script(&dir));
        let target = BakeTarget::legacy(store(&dir));
        let archive = asked(TileKey::new(0, 2, 4).unwrap());
        let baked = run_bake(
            &cfg,
            &target,
            TEST_REALM,
            archive,
            &CancellationToken::new(),
        )
        .await
        .unwrap();
        assert_eq!((baked.kept, baked.degraded), (2, 1));
    }

    /// A renderer that ends well without the archive it was asked for has the
    /// ones it made published, and counts as a failure: a success
    /// would reset the count, and the tile would be baked for nothing for ever.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_bake_without_the_archive_asked_for_is_no_success() {
        for damaged in [false, true] {
            check_missing_bake_output(damaged).await;
        }
    }

    #[cfg(unix)]
    async fn check_missing_bake_output(damaged: bool) {
        let dir = tempdir("bake-worker-other");
        let shared = dir.0.join("shared");
        std::fs::create_dir_all(&shared).unwrap();
        let published = PublishedStore::open(
            shared,
            crate::publication::IMPOSTERS,
            crate::publication::MemoryLedger::shared(),
        )
        .unwrap();
        let rows = MemoryBakeRows::shared();
        let realm = ready_realm().await;
        // The renderer makes 2,4 and 3,5 of level 0, not the tile above them.
        let above = asked(TileKey::new(1, 2, 4).unwrap());
        let made = asked(TileKey::new(0, 2, 4).unwrap());
        // A previous publication was damaged. Merely finding its file after
        // the children were kept must not turn the failed repair into success.
        if damaged {
            published
                .publish(&above.rel(), bytes::Bytes::from_static(b"truncated"))
                .await
                .unwrap();
        }
        let runs =
            bake_through_the_worker(&dir, published.clone(), rows.clone(), &realm, above).await;
        assert_eq!(runs, 1);
        assert_eq!(rows.row(&above), Some((1, 1)), "a failure");
        assert_eq!(published.present(&above.rel()).await, damaged);
        assert!(published.present(&made.rel()).await, "kept all the same");
    }

    /// A bake the ledger could not record is not the tile's failure, but the
    /// tile waits out the cooldown: a miss during the outage does not run
    /// the renderer again.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_unpublishable_bake_waits_out_the_cooldown() {
        let dir = tempdir("bake-worker-down");
        let shared = dir.0.join("shared");
        std::fs::create_dir_all(&shared).unwrap();
        let published = PublishedStore::open(
            shared,
            crate::publication::IMPOSTERS,
            Arc::new(crate::publication::DownLedger),
        )
        .unwrap();
        let rows = MemoryBakeRows::shared();
        let realm = ready_realm().await;
        let tile = TileKey::new(0, 2, 4).unwrap();
        let runs =
            bake_through_the_worker(&dir, published, rows.clone(), &realm, asked(tile)).await;
        assert_eq!(runs, 1);
        assert_eq!(
            rows.row(&asked(tile)),
            Some((0, 1)),
            "not the tile's failure"
        );
        assert!(
            !rows
                .enqueue(&realm, asked(tile), false, 1)
                .await
                .unwrap()
                .queued(),
            "the next miss waits out the cooldown"
        );
        assert!(
            !dir.0.join("bakes/wanted").exists() && !dir.0.join("bakes/quarantine.json").exists(),
            "the queue and its failures are rows, not files"
        );
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_conflicting_parent_is_uncounted_even_when_its_children_are_kept() {
        let dir = tempdir("bake-parent-conflict");
        let shared = dir.0.join("shared");
        std::fs::create_dir_all(&shared).unwrap();
        let published = PublishedStore::open(
            shared,
            crate::publication::IMPOSTERS,
            crate::publication::MemoryLedger::shared(),
        )
        .unwrap();
        let target = BakeTarget::shared(dir.0.join("bakes"), published.clone());
        let parent = asked(TileKey::new(1, 2, 4).unwrap());
        assert!(target.needs_bake(&parent).await);

        // Another writer wins between the worker's check and the harvest.
        let other = zips::stored_zip_bytes(&[
            (parent.spec_member_name(), zips::test_spec(1, parent.key)),
            ("2,4.boimp".into(), vec![9; 32]),
            ("2,4-floor.boimp".into(), vec![9; 32]),
        ])
        .unwrap();
        let rel = parent.rel();
        crate::imposters::publish_verified(&published, &rel, &parent, other.clone().into())
            .await
            .unwrap();
        let cfg = test_cfg(&multi_level_bake_script(&dir));
        let error = run_bake_tile(&cfg, &target, parent.tile, &CancellationToken::new())
            .await
            .unwrap_err();
        assert_eq!(error.downcast_ref::<BakeConflict>().map(|e| e.0), Some(1));
        assert_eq!(std::fs::read(published.path(&rel).unwrap()).unwrap(), other);
        let child = ImposterKey::new(1, 0, 2, 4, k(888)).unwrap();
        assert!(!target.needs_bake(&child).await);
    }

    /// A bake whose archives conflict with healthy publications keeps the
    /// published bytes, waits out the cooldown and counts neither as the
    /// tile's failure nor as a success that would clear its failures.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_bake_that_conflicts_with_its_publications_is_no_success() {
        let dir = tempdir("bake-worker-conflict");
        let shared = dir.0.join("shared");
        std::fs::create_dir_all(&shared).unwrap();
        let published = PublishedStore::open(
            shared,
            crate::publication::IMPOSTERS,
            crate::publication::MemoryLedger::shared(),
        )
        .unwrap();
        let mut kept = Vec::new();
        for (x, y, crc) in [(2, 4, 777), (3, 5, 999)] {
            let key = crate::imposters::key::ImposterKey::new(1, 0, x, y, k(crc)).unwrap();
            let other = zips::stored_zip_bytes(&[
                (key.spec_member_name(), zips::test_spec(1, k(crc))),
                (format!("{x},{y}.boimp"), vec![9; 32]),
                (format!("{x},{y}-floor.boimp"), vec![9; 32]),
            ])
            .unwrap();
            let rel = key.rel();
            assert!(matches!(
                crate::imposters::publish_verified(&published, &rel, &key, other.clone().into())
                    .await
                    .unwrap(),
                Outcome::Placed
            ));
            kept.push((rel, other));
        }
        // The renderer writes both archives, though it was asked for another
        // key of the tile: the one asked for is not published, so it runs. It
        // failed once before and is due again.
        let rows = MemoryBakeRows::shared();
        let realm = ready_realm().await;
        let other_key = ImposterKey::new(1, 0, 2, 4, k(1)).unwrap();
        assert!(
            rows.enqueue(&realm, other_key, false, 1)
                .await
                .unwrap()
                .queued()
        );
        let failed = rows.claim(Duration::from_secs(60)).await.unwrap().unwrap();
        assert!(rows.rest(&failed, 1, Duration::ZERO, None).await.unwrap());
        let runs =
            bake_through_the_worker(&dir, published.clone(), rows.clone(), &realm, other_key).await;
        assert_eq!(runs, 1);
        for (rel, other) in kept {
            assert_eq!(std::fs::read(published.path(&rel).unwrap()).unwrap(), other);
        }
        assert!(
            !rows
                .enqueue(&realm, other_key, false, 1)
                .await
                .unwrap()
                .queued(),
            "the next miss waits out the cooldown"
        );
        assert_eq!(
            rows.row(&other_key),
            Some((1, 2)),
            "the earlier failure still counts: a conflict is neither a failure nor a success"
        );
    }

    /// A bake that fails as the tile's own is counted, rests for the
    /// cooldown, and at the limit is refused for the refusal time.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_failed_bake_is_counted_and_refused_at_the_limit() {
        let dir = tempdir("bake-worker-failed");
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let server = format!("http://{}", listener.local_addr().unwrap());
        let realm = axum::Router::new().route("/about", axum::routing::get(|| async { "{}" }));
        tokio::spawn(async move { axum::serve(listener, realm).await });
        let shared = dir.0.join("shared");
        std::fs::create_dir_all(&shared).unwrap();
        let published = PublishedStore::open(
            shared,
            crate::publication::IMPOSTERS,
            crate::publication::MemoryLedger::shared(),
        )
        .unwrap();
        let cfg = test_cfg(&write_script(&dir.0, "fail.sh", "exit 1"));
        let target = BakeTarget::shared(dir.0.join("bakes"), published);
        let mut policy = Policy::new(2, Duration::from_secs(3600), cfg.timeout);
        policy.poll = Duration::from_millis(20);
        policy.cooldown = Duration::ZERO;
        let rows = MemoryBakeRows::shared();
        let bakes = RowBakes::new(rows.clone(), 1, policy, Some((cfg, target)));
        let cancel = CancellationToken::new();
        let worker = tokio::spawn(bakes.worker(cancel.clone()));
        let tile = TileKey::new(0, 2, 4).unwrap();
        for failures in 1..=2 {
            assert!(
                rows.enqueue(&server, asked(tile), false, 1)
                    .await
                    .unwrap()
                    .queued()
            );
            assert!(
                crate::shared::test_wait::until(async || {
                    rows.row(&asked(tile)) == Some((failures, i64::from(failures)))
                        && rows.snapshot(2).await.unwrap().baking.is_empty()
                })
                .await,
                "failure {failures} was never recorded"
            );
        }
        let refused = rows.snapshot(2).await.unwrap().refused;
        assert_eq!(refused.len(), 1, "{refused:?}");
        assert!(
            !rows
                .enqueue(&server, asked(tile), false, 1)
                .await
                .unwrap()
                .queued()
        );
        cancel.cancel();
        worker.await.unwrap();
    }

    /// A failed content read after the readiness check returns the claim to
    /// the queue without charging a failure or immediately starting a new bake.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_row_worker_defers_an_unavailable_realm() {
        let dir = tempdir("bake-worker-unavailable");
        let realm = ready_realm().await;
        let shared = dir.0.join("shared");
        std::fs::create_dir_all(&shared).unwrap();
        let published = PublishedStore::open(
            shared,
            crate::publication::IMPOSTERS,
            crate::publication::MemoryLedger::shared(),
        )
        .unwrap();
        let cfg = test_cfg(&write_script(
            &dir.0,
            "outage.sh",
            &format!("exit {REALM_UNAVAILABLE_EXIT}"),
        ));
        let target = BakeTarget::shared(dir.0.join("bakes"), published);
        let policy = Policy::new(2, Duration::from_secs(3600), cfg.timeout);
        let retry = policy.realm_retry;
        let rows = MemoryBakeRows::shared();
        let archive = asked(TileKey::new(0, 2, 4).unwrap());
        assert!(
            rows.enqueue(&realm, archive, false, 1)
                .await
                .unwrap()
                .queued()
        );
        let bakes = RowBakes::new(rows.clone(), 1, policy, Some((cfg, target)));
        let cancel = CancellationToken::new();
        let worker = tokio::spawn(bakes.worker(cancel.clone()));
        assert!(
            crate::shared::test_wait::until(async || {
                rows.row(&archive) == Some((0, 1))
                    && rows.snapshot(2).await.unwrap().queued == [archive.tile]
            })
            .await
        );
        cancel.cancel();
        worker.await.unwrap();

        assert!(rows.claim(retry).await.unwrap().is_none());
        rows.advance(retry);
        assert_eq!(rows.claim(retry).await.unwrap().unwrap().archive, archive);
    }

    /// A stale key rests without a failure. A new key for the same tile can queue at once.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_key_gone_stale_in_the_queue_leaves_the_tile_open() {
        let dir = tempdir("bake-worker-stale");
        let realm = ready_realm().await;
        let shared = dir.0.join("shared");
        std::fs::create_dir_all(&shared).unwrap();
        let published = PublishedStore::open(
            shared,
            crate::publication::IMPOSTERS,
            crate::publication::MemoryLedger::shared(),
        )
        .unwrap();
        let cfg = test_cfg(&write_script(
            &dir.0,
            "stale.sh",
            &format!("exit {STALE_KEY_EXIT}"),
        ));
        let target = BakeTarget::shared(dir.0.join("bakes"), published);
        let mut policy = Policy::new(2, Duration::from_secs(3600), cfg.timeout);
        policy.poll = Duration::from_millis(20);
        let retry = policy.realm_retry;
        let rows = MemoryBakeRows::shared();
        let bakes = RowBakes::new(rows.clone(), 1, policy, Some((cfg, target)));
        let cancel = CancellationToken::new();
        let worker = tokio::spawn(bakes.worker(cancel.clone()));
        let tile = TileKey::new(0, 2, 4).unwrap();
        for (claims, key) in [(1, k(1)), (2, k(2))] {
            let archive = ImposterKey { key, ..asked(tile) };
            assert!(
                rows.enqueue(&realm, archive, false, 1)
                    .await
                    .unwrap()
                    .queued(),
                "the previous key does not delay the next one"
            );
            assert!(
                crate::shared::test_wait::until(async || {
                    rows.row(&archive) == Some((0, claims))
                        && rows.snapshot(2).await.unwrap().baking.is_empty()
                })
                .await
            );
            assert!(matches!(
                rows.enqueue(&realm, archive, false, 1).await.unwrap(),
                crate::imposters::bake_rows::Enqueued::Resting(rest) if !rest.is_zero() && rest <= retry
            ));
        }
        cancel.cancel();
        worker.await.unwrap();
    }

    /// A renderer of the level-1 tile 2,4 that finishes the archive of 2,4
    /// below it, which holds a scene that failed, leaves the tile's own
    /// without its spec and that of 3,4 cut short, and then hangs; once
    /// `crash` exists, it also finishes 3,5 and fails instead.
    #[cfg(unix)]
    fn unfinished_bake_script(dir: &TempDir, crash: &Path) -> String {
        let fixtures = dir.0.join("fixtures");
        std::fs::create_dir_all(&fixtures).unwrap();
        let finished = zips::test_degraded_zip_bytes(2, 4, k(777));
        let name = |x: i32, y: i32, key: u128| format!("{x},{y}.{key:032x}.zip");
        let no_spec = [("2,4-floor.boimp".to_string(), vec![2u8; 32])];
        for (file, bytes) in [
            (name(2, 4, k(777)), finished.clone()),
            (name(3, 4, k(888)), finished[..finished.len() / 2].to_vec()),
            (
                format!("parent-{}", name(2, 4, k(777))),
                zips::stored_zip_bytes(&no_spec).unwrap(),
            ),
            (name(3, 5, k(999)), zips::test_zip_bytes(3, 5, k(999))),
        ] {
            std::fs::write(fixtures.join(file), bytes).unwrap();
        }
        let body = format!(
            r#"while [ $# -gt 0 ]; do
  if [ "$1" = "--zip-output" ]; then out="$2"; fi
  shift
done
mkdir -p "$out/imposters/v1/0" "$out/imposters/v1/1"
cp '{f}/{done}' '{f}/{cut}' "$out/imposters/v1/0/"
cp '{f}/parent-{done}' "$out/imposters/v1/1/{done}"
if [ ! -f '{crash}' ]; then exec sleep 60; fi
cp '{f}/{late}' "$out/imposters/v1/0/"
exit 1"#,
            f = fixtures.display(),
            done = name(2, 4, k(777)),
            cut = name(3, 4, k(888)),
            late = name(3, 5, k(999)),
            crash = crash.display(),
        );
        write_script(&dir.0, "unfinished-impost.sh", &body)
    }

    /// A bake that runs out of time or fails publishes the archives it had
    /// finished, and none it had not. A timeout
    /// counts as a failure only when it published nothing new; a renderer
    /// that fails always does.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_unfinished_bake_keeps_the_archives_it_finished() {
        let dir = tempdir("bake-worker-unfinished");
        let realm = ready_realm().await;
        let shared = dir.0.join("shared");
        std::fs::create_dir_all(&shared).unwrap();
        let published = PublishedStore::open(
            shared,
            crate::publication::IMPOSTERS,
            crate::publication::MemoryLedger::shared(),
        )
        .unwrap();
        let crash = dir.0.join("crash");
        let mut cfg = test_cfg(&unfinished_bake_script(&dir, &crash));
        cfg.timeout = Duration::from_secs(3);
        let target = BakeTarget::shared(dir.0.join("bakes"), published.clone());
        let mut policy = Policy::new(5, Duration::from_secs(3600), cfg.timeout);
        policy.poll = Duration::from_millis(20);
        policy.cooldown = Duration::ZERO;
        let rows = MemoryBakeRows::shared();
        let bakes = RowBakes::new(rows.clone(), 1, policy, Some((cfg, target)));
        let cancel = CancellationToken::new();
        let worker = tokio::spawn(bakes.worker(cancel.clone()));
        let tile = TileKey::new(1, 2, 4).unwrap();
        let finished = ImposterKey::new(1, 0, 2, 4, k(777)).unwrap();
        let cut = ImposterKey::new(1, 0, 3, 4, k(888)).unwrap();
        let late = ImposterKey::new(1, 0, 3, 5, k(999)).unwrap();

        for (run, crashes, failures, why) in [
            (1, false, 0, "it timed out having published a new archive"),
            (2, false, 1, "it timed out with nothing new"),
            (3, true, 2, "the renderer failed"),
        ] {
            if crashes {
                std::fs::write(&crash, "").unwrap();
            }
            assert!(
                rows.enqueue(&realm, asked(tile), false, 1)
                    .await
                    .unwrap()
                    .queued()
            );
            assert!(
                crate::shared::test_wait::until(async || {
                    let open = rows.snapshot(5).await.unwrap();
                    rows.row(&asked(tile))
                        .is_some_and(|(_, claims)| claims == run)
                        && open.queued.is_empty()
                        && open.baking.is_empty()
                })
                .await,
                "bake {run} never ended"
            );
            assert_eq!(rows.row(&asked(tile)), Some((failures, run)), "{why}");
            assert!(published.present(&finished.rel()).await);
            assert!(!published.present(&cut.rel()).await, "cut short");
            assert!(!published.present(&asked(tile).rel()).await, "no spec");
            assert_eq!(published.present(&late.rel()).await, crashes);
        }
        cancel.cancel();
        worker.await.unwrap();
    }

    /// A bake whose outcome cannot be written is written once the store is
    /// back, and the baker claims nothing else meanwhile; a realm that is
    /// not ready gives the tile back uncounted.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_unwritten_outcome_is_retried_and_an_unready_realm_gives_the_tile_back() {
        let dir = tempdir("bake-worker-retry");
        let ready = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let answer = ready.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let server = format!("http://{}", listener.local_addr().unwrap());
        let realm = axum::Router::new().route(
            "/about",
            axum::routing::get(move || {
                let answer = answer.clone();
                async move {
                    if answer.load(std::sync::atomic::Ordering::Relaxed) {
                        axum::http::StatusCode::OK
                    } else {
                        axum::http::StatusCode::SERVICE_UNAVAILABLE
                    }
                }
            }),
        );
        tokio::spawn(async move { axum::serve(listener, realm).await });
        let shared = dir.0.join("shared");
        std::fs::create_dir_all(&shared).unwrap();
        let published = PublishedStore::open(
            shared,
            crate::publication::IMPOSTERS,
            crate::publication::MemoryLedger::shared(),
        )
        .unwrap();
        // The renderer marks its run, then waits for the gate before it fails.
        let marker = dir.0.join("baked");
        let gate = dir.0.join("gate");
        let script = write_script(
            &dir.0,
            "marking.sh",
            &format!(
                "echo run >> '{}'\nwhile [ ! -f '{}' ]; do sleep 0.1; done\nexit 1",
                marker.display(),
                gate.display()
            ),
        );
        let cfg = test_cfg(&script);
        let target = BakeTarget::shared(dir.0.join("bakes"), published);
        let mut policy = Policy::new(3, Duration::from_secs(3600), cfg.timeout);
        policy.poll = Duration::from_millis(20);
        policy.realm_retry = Duration::ZERO;
        let rows = MemoryBakeRows::shared();
        let bakes = RowBakes::new(rows.clone(), 2, policy, Some((cfg, target)));
        let cancel = CancellationToken::new();
        let worker = tokio::spawn(bakes.worker(cancel.clone()));
        let (tile, other) = (
            TileKey::new(0, 2, 4).unwrap(),
            TileKey::new(0, 3, 5).unwrap(),
        );
        assert!(
            rows.enqueue(&server, asked(tile), false, 2)
                .await
                .unwrap()
                .queued()
        );

        // Not ready: claimed and given back, again and again, uncounted.
        assert!(
            crate::shared::test_wait::until(async || {
                rows.row(&asked(tile))
                    .is_some_and(|(_, claims)| claims >= 3)
            })
            .await
        );
        assert_eq!(rows.row(&asked(tile)).unwrap().0, 0);
        assert!(!marker.exists(), "the renderer never ran");

        // Ready; once the bake runs its outcome is made unwritable: the
        // baker keeps to that tile.
        let ran = || std::fs::read_to_string(&marker).map_or(0, |text| text.lines().count());
        ready.store(true, std::sync::atomic::Ordering::Relaxed);
        assert!(crate::shared::test_wait::until(async || ran() == 1).await);
        rows.unwritable
            .store(true, std::sync::atomic::Ordering::Relaxed);
        assert!(
            rows.enqueue(&server, asked(other), false, 2)
                .await
                .unwrap()
                .queued()
        );
        std::fs::write(&gate, b"").unwrap();
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert_eq!(ran(), 1, "no other tile is claimed meanwhile");
        assert_eq!(rows.row(&asked(other)), Some((0, 0)));
        let claims = rows.row(&asked(tile)).unwrap().1;

        rows.unwritable
            .store(false, std::sync::atomic::Ordering::Relaxed);
        assert!(
            crate::shared::test_wait::until(async || {
                rows.row(&asked(tile)) == Some((1, claims))
                    && rows
                        .row(&asked(other))
                        .is_some_and(|(failures, later)| failures == 1 && later > claims)
            })
            .await,
            "the outcome was written once the store took it, then the next tile baked"
        );
        assert_eq!(ran(), 2);
        cancel.cancel();
        worker.await.unwrap();
    }

    /// A realm that answers `/about`, for the baker's readiness check.
    #[cfg(unix)]
    async fn ready_realm() -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let server = format!("http://{}", listener.local_addr().unwrap());
        let realm = axum::Router::new().route("/about", axum::routing::get(|| async { "{}" }));
        tokio::spawn(async move { axum::serve(listener, realm).await });
        server
    }

    fn staged_bakes(workspace: &Path) -> usize {
        std::fs::read_dir(workspace.join("staging")).map_or(0, |rd| rd.flatten().count())
    }

    /// A ledger whose holds wait for the gate, to stop a harvest mid-way.
    #[derive(Debug)]
    struct GatedLedger {
        inner: Arc<dyn crate::publication::Ledger>,
        gate: tokio::sync::Semaphore,
        entered: std::sync::atomic::AtomicBool,
    }

    #[async_trait::async_trait]
    impl crate::publication::Ledger for GatedLedger {
        async fn first_from(&self, namespace: &str, from: &str) -> Result<Option<String>> {
            self.inner.first_from(namespace, from).await
        }

        async fn read(
            &self,
            namespace: &str,
            key: &str,
        ) -> Result<Option<crate::publication::Row>> {
            self.inner.read(namespace, key).await
        }

        async fn hold(
            &self,
            namespace: &str,
            key: &str,
        ) -> Result<Box<dyn crate::publication::Hold>> {
            self.entered
                .store(true, std::sync::atomic::Ordering::Relaxed);
            let _open = self.gate.acquire().await?;
            self.inner.hold(namespace, key).await
        }

        async fn keys_after(
            &self,
            namespace: &str,
            after: Option<&str>,
            limit: usize,
        ) -> Result<Vec<String>> {
            self.inner.keys_after(namespace, after, limit).await
        }
    }

    /// A lease lost while the renderer runs kills it and gives the tile back
    /// uncounted, with nothing published and no staging left; the next
    /// holder bakes and publishes it once.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_bake_cancelled_during_its_render_goes_back_to_the_queue() {
        let dir = tempdir("bake-worker-cancel");
        let server = ready_realm().await;
        let shared = dir.0.join("shared");
        std::fs::create_dir_all(&shared).unwrap();
        let published = PublishedStore::open(
            shared,
            crate::publication::IMPOSTERS,
            crate::publication::MemoryLedger::shared(),
        )
        .unwrap();
        let inner = shared_bake_script(&dir);
        let (runs, gate) = (dir.0.join("runs"), dir.0.join("gate"));
        let bin = write_script(
            &dir.0,
            "gated-impost.sh",
            &format!(
                "echo run >> '{}'\nwhile [ ! -f '{}' ]; do sleep 0.1; done\nexec /bin/sh '{inner}' \"$@\"",
                runs.display(),
                gate.display()
            ),
        );
        let cfg = test_cfg(&bin);
        let workspace = dir.0.join("bakes");
        let target = BakeTarget::shared(workspace.clone(), published.clone());
        let mut policy = Policy::new(2, Duration::from_secs(3600), cfg.timeout);
        policy.poll = Duration::from_millis(20);
        let rows = MemoryBakeRows::shared();
        let bakes = RowBakes::new(rows.clone(), 1, policy, Some((cfg, target)));
        let ran = || std::fs::read_to_string(&runs).map_or(0, |text| text.lines().count());
        let tile = TileKey::new(0, 2, 4).unwrap();
        let key = crate::imposters::key::ImposterKey::new(1, 0, 2, 4, k(777)).unwrap();
        let archive = published.path(&key.rel()).unwrap();

        let cancel = CancellationToken::new();
        let worker = tokio::spawn(bakes.clone().worker(cancel.clone()));
        assert!(
            rows.enqueue(&server, asked(tile), false, 1)
                .await
                .unwrap()
                .queued()
        );
        assert!(crate::shared::test_wait::until(async || ran() == 1).await);
        assert_eq!(staged_bakes(&workspace), 1);
        cancel.cancel();
        worker.await.unwrap();
        let open = rows.snapshot(2).await.unwrap();
        assert_eq!((open.queued, open.baking), (vec![tile], vec![]));
        assert_eq!(rows.row(&asked(tile)).unwrap().0, 0, "uncounted");
        assert_eq!(staged_bakes(&workspace), 0, "the staging is removed");
        assert!(!archive.exists(), "a cancelled render publishes nothing");

        // The renderer was killed: opening its gate now publishes nothing.
        std::fs::write(&gate, b"").unwrap();
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert!(!archive.exists());

        let cancel = CancellationToken::new();
        let worker = tokio::spawn(bakes.worker(cancel.clone()));
        assert!(
            crate::shared::test_wait::until(async || {
                let open = rows.snapshot(2).await.unwrap();
                ran() == 2 && open.queued.is_empty() && open.baking.is_empty()
            })
            .await
        );
        cancel.cancel();
        worker.await.unwrap();
        assert_eq!(ran(), 2, "one render per holder");
        assert_eq!(
            std::fs::read(&archive).unwrap(),
            zips::test_degraded_zip_bytes(2, 4, k(777))
        );
        assert_eq!(rows.row(&asked(tile)).unwrap().0, 0);
        assert_eq!(staged_bakes(&workspace), 0);
    }

    /// A lease lost once the harvest has started does not give the tile
    /// back: the harvest ends, its real outcome is written and its staging
    /// removed, so no second holder renders the tile meanwhile.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_bake_cancelled_during_its_harvest_ends_and_records_its_outcome() {
        let dir = tempdir("bake-worker-cancel-harvest");
        let server = ready_realm().await;
        let shared = dir.0.join("shared");
        std::fs::create_dir_all(&shared).unwrap();
        let ledger = Arc::new(GatedLedger {
            inner: crate::publication::MemoryLedger::shared(),
            gate: tokio::sync::Semaphore::new(0),
            entered: Default::default(),
        });
        let published =
            PublishedStore::open(shared, crate::publication::IMPOSTERS, ledger.clone()).unwrap();
        let cfg = test_cfg(&shared_bake_script(&dir));
        let workspace = dir.0.join("bakes");
        let target = BakeTarget::shared(workspace.clone(), published.clone());
        let mut policy = Policy::new(2, Duration::from_secs(3600), cfg.timeout);
        policy.poll = Duration::from_millis(20);
        let rows = MemoryBakeRows::shared();
        let bakes = RowBakes::new(rows.clone(), 1, policy, Some((cfg, target)));
        let tile = TileKey::new(0, 2, 4).unwrap();
        let cancel = CancellationToken::new();
        let worker = tokio::spawn(bakes.worker(cancel.clone()));
        assert!(
            rows.enqueue(&server, asked(tile), false, 1)
                .await
                .unwrap()
                .queued()
        );
        assert!(
            crate::shared::test_wait::until(async || {
                ledger.entered.load(std::sync::atomic::Ordering::Relaxed)
            })
            .await,
            "the harvest never reached the ledger"
        );
        cancel.cancel();
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(!worker.is_finished(), "the harvest is awaited");
        let open = rows.snapshot(2).await.unwrap();
        assert_eq!(
            (open.queued, open.baking),
            (vec![], vec![tile]),
            "the tile is not given back while its harvest publishes"
        );
        assert_eq!(staged_bakes(&workspace), 1);

        ledger.gate.add_permits(64);
        worker.await.unwrap();
        let open = rows.snapshot(2).await.unwrap();
        assert_eq!((open.queued, open.baking), (vec![], vec![]));
        assert_eq!(rows.row(&asked(tile)).unwrap().0, 0);
        assert!(
            !rows
                .enqueue(&server, asked(tile), false, 1)
                .await
                .unwrap()
                .queued(),
            "recorded as baked: the tile rests"
        );
        for (x, y, crc, baked) in [
            (2, 4, 777, zips::test_degraded_zip_bytes(2, 4, k(777))),
            (3, 5, 999, zips::test_zip_bytes(3, 5, k(999))),
        ] {
            let key = crate::imposters::key::ImposterKey::new(1, 0, x, y, k(crc)).unwrap();
            assert_eq!(
                std::fs::read(published.path(&key.rel()).unwrap()).unwrap(),
                baked
            );
        }
        assert_eq!(staged_bakes(&workspace), 0);
    }

    /// A zip without its spec is a bad bake, not an unavailable
    /// publication: it is skipped, so the bake fails as the tile's own.
    #[test]
    fn a_zip_without_its_spec_is_skipped_not_unpublished() {
        let dir = tempdir("bake-shared-nospec");
        let shared = dir.0.join("shared");
        std::fs::create_dir_all(&shared).unwrap();
        let published = PublishedStore::open(
            shared,
            crate::publication::IMPOSTERS,
            Arc::new(crate::publication::DownLedger),
        )
        .unwrap();
        let staging = dir.0.join("bakes/staging/bake-x");
        let level = staging.join("imposters/v1/0");
        std::fs::create_dir_all(&level).unwrap();
        let no_spec = zips::stored_zip_bytes(&[("2,4.boimp".to_string(), vec![1; 8])]).unwrap();
        std::fs::write(
            level.join("2,4.00000000000003090000000000000309.zip"),
            no_spec,
        )
        .unwrap();
        let target = BakeTarget::shared(dir.0.join("bakes"), published);
        let archive = asked(TileKey::new(0, 2, 4).unwrap());
        assert_eq!(
            harvest(&target, &staging, archive).unwrap(),
            Harvested::default()
        );
    }

    /// With publications, a harvest publishes every version directory's
    /// zips under their keys, whatever realm the renderer loaded; a
    /// directory that names no version is skipped and counted nowhere.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_harvest_publishes_each_version_under_its_keys() {
        let dir = tempdir("bake-harvest-rule");
        let shared = dir.0.join("shared");
        std::fs::create_dir_all(&shared).unwrap();
        let published = PublishedStore::open(
            shared.clone(),
            crate::publication::IMPOSTERS,
            crate::publication::MemoryLedger::shared(),
        )
        .unwrap();
        let staging = dir.0.join("bakes/staging/bake-x");
        let stage = |dir: &str, version: u16, x: i32| {
            let level = staging.join("imposters").join(dir).join("0");
            std::fs::create_dir_all(&level).unwrap();
            std::fs::write(
                level.join(format!("{x},4.00000000000003090000000000000309.zip")),
                zips::test_zip_bytes_of(version, x, 4, k(777)),
            )
            .unwrap();
        };
        stage("v1", 1, 2);
        stage("v2", 2, 3);
        for skipped in ["realms", "v0", "v01", "enc"] {
            stage(skipped, 1, 4);
        }
        let target = BakeTarget::shared(dir.0.join("bakes"), published.clone());
        let archive = asked(TileKey::new(0, 2, 4).unwrap());
        let harvested =
            tokio::task::block_in_place(|| harvest(&target, &staging, archive)).unwrap();
        assert_eq!(
            harvested,
            Harvested {
                kept: 2,
                requested: Some(Outcome::Placed),
                placed: 2,
                unpublished: 0,
                conflicted: 0,
                refused: 0,
                degraded: 0,
            }
        );
        for (version, x) in [(1, 2), (2, 3)] {
            let key = ImposterKey::new(version, 0, x, 4, k(777)).unwrap();
            assert!(published.contains(&key.rel()), "{}", key.rel());
        }
        let mut tops: Vec<_> = std::fs::read_dir(&shared)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|name| !name.starts_with('.'))
            .collect();
        tops.sort();
        assert_eq!(tops, ["v1", "v2"], "nothing else is written");
    }

    /// What the renderer leaves is not trusted: an archive that is a link
    /// (to a valid archive elsewhere, to a device, to a FIFO), a FIFO, a file
    /// larger than an archive may be, a linked level directory and a linked
    /// version directory are each refused at once, without following the link
    /// or waiting on the FIFO, and the valid sibling archive is published.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_harvest_refuses_links_special_files_and_oversized_archives() {
        use std::os::unix::fs::symlink;
        let dir = tempdir("bake-harvest-untrusted");
        let shared = dir.0.join("shared");
        std::fs::create_dir_all(&shared).unwrap();
        let published = PublishedStore::open(
            shared.clone(),
            crate::publication::IMPOSTERS,
            crate::publication::MemoryLedger::shared(),
        )
        .unwrap();
        let staging = dir.0.join("bakes/staging/bake-x");
        let versions = staging.join("imposters");
        let level = versions.join("v1/0");
        std::fs::create_dir_all(&level).unwrap();
        let zip = |x: i32| zips::test_zip_bytes(x, 4, k(777));
        std::fs::write(
            level.join("2,4.00000000000003090000000000000309.zip"),
            zip(2),
        )
        .unwrap();
        // Valid archives outside the staging, which only a followed link reaches.
        let outside = dir.0.join("outside");
        std::fs::create_dir_all(outside.join("level")).unwrap();
        std::fs::create_dir_all(outside.join("version/0")).unwrap();
        std::fs::write(
            outside.join("3,4.00000000000003090000000000000309.zip"),
            zip(3),
        )
        .unwrap();
        std::fs::write(
            outside.join("level/0,0.00000000000003090000000000000309.zip"),
            zips::test_zip_bytes(0, 0, k(777)),
        )
        .unwrap();
        std::fs::write(
            outside.join("version/0/9,4.00000000000003090000000000000309.zip"),
            zip(9),
        )
        .unwrap();
        symlink(
            outside.join("3,4.00000000000003090000000000000309.zip"),
            level.join("3,4.00000000000003090000000000000309.zip"),
        )
        .unwrap();
        symlink(
            "/dev/zero",
            level.join("4,4.00000000000003090000000000000309.zip"),
        )
        .unwrap();
        let fifo = level.join("6,4.00000000000003090000000000000309.zip");
        let made = std::process::Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .unwrap();
        assert!(made.success() && fifo.exists());
        symlink(
            &fifo,
            level.join("7,4.00000000000003090000000000000309.zip"),
        )
        .unwrap();
        std::fs::File::create(level.join("8,4.00000000000003090000000000000309.zip"))
            .unwrap()
            .set_len(u64::try_from(crate::imposters::MAX_ARCHIVE_BYTES).unwrap() + 1)
            .unwrap();
        symlink(outside.join("level"), level.with_file_name("1")).unwrap();
        symlink(outside.join("version"), versions.join("v2")).unwrap();

        let target = BakeTarget::shared(dir.0.join("bakes"), published.clone());
        let harvested = tokio::time::timeout(
            Duration::from_secs(10),
            tokio::task::spawn_blocking({
                let staging = staging.clone();
                move || harvest(&target, &staging, asked(TileKey::new(1, 2, 4).unwrap()))
            }),
        )
        .await
        .expect("the harvest never blocks")
        .unwrap()
        .unwrap();
        assert_eq!(
            harvested,
            Harvested {
                kept: 1,
                requested: None,
                placed: 1,
                unpublished: 0,
                conflicted: 0,
                refused: 7,
                degraded: 0,
            }
        );
        let files: Vec<_> = std::fs::read_dir(shared.join("v1/0"))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(files, ["2,4.00000000000003090000000000000309.zip"]);
        assert!(!shared.join("v1/1").exists(), "the linked level");
        assert!(!shared.join("v2").exists(), "the linked version");
    }

    /// A publication that fails on the key's file is tried once more before
    /// its zip counts as unpublished; a second failure counts.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_harvest_retries_a_publication_that_met_a_file_fault_once() {
        use crate::publication::ATTEMPTS;
        use std::sync::atomic::Ordering::SeqCst;
        let dir = tempdir("bake-harvest-retry");
        let shared = dir.0.join("shared");
        std::fs::create_dir_all(shared.join("v1/0")).unwrap();
        let published = PublishedStore::open(
            shared.clone(),
            crate::publication::IMPOSTERS,
            crate::publication::MemoryLedger::shared(),
        )
        .unwrap();
        let staging = dir.0.join("bakes/staging/bake-x");
        let level = staging.join("imposters/v1/0");
        std::fs::create_dir_all(&level).unwrap();
        let zip = zips::test_zip_bytes(2, 4, k(777));
        std::fs::write(level.join("2,4.00000000000003090000000000000309.zip"), &zip).unwrap();
        // The tile's archive is already there: the publication hashes it.
        std::fs::write(
            shared.join("v1/0/2,4.00000000000003090000000000000309.zip"),
            &zip,
        )
        .unwrap();
        let target = BakeTarget::shared(dir.0.join("bakes"), published.clone());
        let archive = asked(TileKey::new(0, 2, 4).unwrap());
        let harvest =
            || tokio::task::block_in_place(|| harvest(&target, &staging, archive)).unwrap();

        published.faults().hash_read_fails.store(ATTEMPTS, SeqCst);
        let harvested = harvest();
        assert_eq!((harvested.kept, harvested.unpublished), (1, 0));
        assert_eq!(harvested.requested, Some(Outcome::Kept));
        assert_eq!(published.faults().hash_read_fails.load(SeqCst), 0);
        published
            .faults()
            .hash_read_fails
            .store(2 * ATTEMPTS, SeqCst);
        let harvested = harvest();
        assert_eq!((harvested.kept, harvested.unpublished), (0, 1));
        assert_eq!(harvested.requested, None);
        assert_eq!(published.faults().hash_read_fails.load(SeqCst), 0);
    }

    /// An unconfined bake gets the kept variables and the job's own, none of the node's
    /// others: a variable this test gives its own process and the test database URL stand in
    /// for its secrets.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_unconfined_bake_gets_none_of_the_nodes_secrets() {
        const NAME: &str =
            "imposters::bake::tests::an_unconfined_bake_gets_none_of_the_nodes_secrets";
        const NODE_SECRET: &str = "DCL_TEST_NODE_SECRET_BAKE";
        assert!(!crate::shared::generator_work::unconfined_inherited(
            NODE_SECRET
        ));
        if std::env::var_os(NODE_SECRET).is_none() {
            // Run again in a process whose environment holds the secret, never mutating this one.
            let out = std::process::Command::new(std::env::current_exe().unwrap())
                .args([NAME, "--exact", "--test-threads=1"])
                .env(NODE_SECRET, "secret")
                .output()
                .unwrap();
            let stdout = String::from_utf8_lossy(&out.stdout);
            assert!(
                out.status.success() && stdout.contains("test result: ok. 1 passed"),
                "{stdout}{}",
                String::from_utf8_lossy(&out.stderr)
            );
            return;
        }
        let dir = tempdir("bake-env");
        let store = store(&dir);
        let seen = dir.0.join("env.txt");
        let script = write_script(
            &dir.0,
            "env-impost.sh",
            &format!("env > '{}'", seen.display()),
        );
        let tile = TileKey::new(1, 2, 4).unwrap();
        // It writes no archive, so the bake fails after the child ran.
        let _ = run_bake_tile(
            &test_cfg(&script),
            &BakeTarget::legacy(store.clone()),
            tile,
            &CancellationToken::new(),
        )
        .await;
        let env = std::fs::read_to_string(&seen).unwrap();
        let names: Vec<&str> = env.lines().filter_map(|l| l.split('=').next()).collect();
        for name in &names {
            assert!(
                crate::shared::generator_work::unconfined_inherited(name)
                    || name.starts_with("XDG_")
                    // what the shell running the script sets itself
                    || ["PWD", "OLDPWD", "SHLVL", "_"].contains(name),
                "{name} reached the bake"
            );
        }
        assert!(names.contains(&"XDG_CACHE_HOME"), "{names:?}");
        assert!(!names.contains(&NODE_SECRET), "{names:?}");
        assert!(!names.contains(&"CATALYST_TEST_DATABASE_URL"));
        assert!(!names.contains(&"DATABASE_URL"));
    }

    /// The harvest writes verified bytes through the store instead of
    /// renaming staging files, so a staging directory on another
    /// filesystem than the store (`IMPOSTER_BAKES_DIR` on local scratch)
    /// cannot fail it with a cross-device rename.
    #[test]
    fn harvest_lands_through_the_store_never_by_renaming_staging() {
        let dir = tempdir("bake-harvest-copy");
        let store = store(&dir);
        let staging = dir.0.join("scratch/staging/bake-x");
        let level = staging.join("imposters/v1/0");
        std::fs::create_dir_all(&level).unwrap();
        let bytes = zips::test_zip_bytes(2, 4, k(888));
        std::fs::write(
            level.join("2,4.00000000000003780000000000000378.zip"),
            &bytes,
        )
        .unwrap();
        let target = BakeTarget::new(store.clone(), Some(dir.0.join("scratch")));
        let archive = ImposterKey::new(1, 0, 2, 4, k(888)).unwrap();
        let harvested = harvest(&target, &staging, archive).unwrap();
        assert_eq!(harvested.kept, 1);
        assert_eq!(harvested.requested, Some(Outcome::Placed));
        assert_eq!(
            std::fs::read(
                store
                    .store_dir()
                    .join("v1/0/2,4.00000000000003780000000000000378.zip")
            )
            .unwrap(),
            bytes
        );
        assert!(
            level
                .join("2,4.00000000000003780000000000000378.zip")
                .exists(),
            "the staging file is copied, not renamed across directories"
        );
        assert_eq!(staging_entries(&store), 0);
    }

    fn age(path: &Path, by: Duration) {
        std::fs::File::open(path)
            .unwrap()
            .set_times(std::fs::FileTimes::new().set_modified(SystemTime::now() - by))
            .unwrap();
    }

    /// A bake paused for longer than the sweep's age keeps its staging: the
    /// sweep at a restart skips a directory whose lock a live holder has,
    /// and removes it once the holder is gone.
    #[test]
    fn the_startup_sweep_spares_staging_a_live_bake_holds() {
        let dir = tempdir("bake-sweep-lock");
        let store = store(&dir);
        let workspace = dir.0.join("scratch");
        let staging = workspace.join("staging");
        let (held, lock) = StagingLock::create(&staging).unwrap();
        let (abandoned, gone) = StagingLock::create(&staging).unwrap();
        drop(gone);
        assert!(StagingLock::try_take(&held).unwrap().is_none());
        for path in [&held, &abandoned] {
            age(path, Duration::from_secs(2 * 86_400));
        }
        // Tests that spawn processes run beside this one, and a child keeps
        // a copy of an open lock descriptor until it execs: a released
        // directory may still look held, so it is swept again until it goes.
        let swept = |path: &Path| {
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            loop {
                BakeTarget::new(store.clone(), Some(workspace.clone()));
                if !path.exists() || std::time::Instant::now() > deadline {
                    return !path.exists();
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        };
        assert!(swept(&abandoned));
        assert!(held.exists(), "a held staging directory is never swept");
        drop(lock);
        age(&held, Duration::from_secs(2 * 86_400));
        assert!(swept(&held));
    }

    /// The sweep removes only real directories named exactly as a bake
    /// names them, a day old and unlocked; every other name, a link, a
    /// file, a `bake-` directory without its lock file and a non-empty
    /// unlocked `.pending-` one are kept, and nothing is created in any of
    /// them or behind a link.
    #[cfg(unix)]
    #[test]
    fn the_sweep_removes_only_generated_abandoned_directories() {
        let dir = tempdir("bake-sweep-names");
        let staging = dir.0.join("staging");
        let outside = dir.0.join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::create_dir_all(&staging).unwrap();
        let id = || uuid::Uuid::new_v4().to_string();
        let mkdir = |name: &str, owner: bool| {
            let path = staging.join(name);
            std::fs::create_dir(&path).unwrap();
            if owner {
                std::fs::write(path.join(STAGING_OWNER), b"").unwrap();
            }
            path
        };
        let removed = [
            mkdir(&format!("bake-{}", id()), true),
            mkdir(&format!(".pending-{}", id()), true),
            mkdir(&format!(".pending-{}", id()), false),
        ];
        let filled_pending = mkdir(&format!(".pending-{}", id()), false);
        std::fs::write(filled_pending.join("work"), b"x").unwrap();
        let upper = id().to_uppercase();
        let kept = [
            mkdir("bake-held", true),
            mkdir(&format!("bake-{upper}"), true),
            mkdir(&format!("bake-{}x", id()), true),
            mkdir(&format!("bake-{}", id().replace('-', "")), true),
            mkdir(&format!(".retired-{}", id()), true),
            mkdir(&format!("pending-{}", id()), true),
            mkdir(&format!("bake-{}", id()), false),
            filled_pending,
        ];
        let fresh = mkdir(&format!("bake-{}", id()), true);
        let link = staging.join(format!("bake-{}", id()));
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        let file = staging.join(format!("bake-{}", id()));
        std::fs::write(&file, b"x").unwrap();
        for path in removed.iter().chain(&kept) {
            age(path, Duration::from_secs(2 * 86_400));
        }
        sweep_abandoned_staging(&staging);
        for path in &removed {
            assert!(!path.exists(), "{}", path.display());
        }
        for path in kept.iter().chain([&fresh]) {
            assert!(path.is_dir(), "{}", path.display());
        }
        assert!(!kept[6].join(STAGING_OWNER).exists(), "no lock file made");
        assert!(link.symlink_metadata().unwrap().file_type().is_symlink());
        assert!(file.is_file());
        assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 0);
    }

    /// A sweep running at every point where a bake pauses while making its
    /// staging directory, with the directory already a day old: before the
    /// lock is held the sweep may remove the directory, and the bake then
    /// fails; once it is held the sweep keeps it. No bake ever goes on in a
    /// directory the sweep removed or without holding its lock.
    #[test]
    fn a_sweep_during_a_paused_creation_never_removes_a_live_staging() {
        let dir = tempdir("bake-sweep-paused");
        let staging = dir.0.join("staging");
        for at in [
            Creation::Made,
            Creation::Opened,
            Creation::Locked,
            Creation::Named,
        ] {
            let created = StagingLock::create_paused(&staging, |step, path| {
                if step == at {
                    age(path, Duration::from_secs(2 * 86_400));
                    sweep_abandoned_staging(&staging);
                }
            });
            match (at, created) {
                (Creation::Made | Creation::Opened, Err(_)) => {}
                (Creation::Locked | Creation::Named, Ok((path, lock))) => {
                    assert!(path.is_dir(), "{at:?}");
                    assert!(StagingLock::try_take(&path).unwrap().is_none(), "{at:?}");
                    drop(lock);
                    std::fs::remove_dir_all(&path).unwrap();
                }
                (at, created) => panic!("{at:?}: {:?}", created.map(|(path, _)| path)),
            }
            let left: Vec<_> = std::fs::read_dir(&staging).unwrap().flatten().collect();
            assert!(left.is_empty(), "{at:?}: {left:?}");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn failing_bin_is_an_error() {
        let dir = tempdir("bake-fail");
        let store = store(&dir);
        let script = write_script(&dir.0, "fail.sh", "echo no realm >&2; exit 1");
        let err = run_bake_tile(
            &test_cfg(&script),
            &BakeTarget::legacy(store.clone()),
            TileKey::new(0, 0, 0).unwrap(),
            &CancellationToken::new(),
        )
        .await
        .unwrap_err();
        assert!(err.to_string().ends_with("; impost: no realm"), "{err}");
        assert_eq!(staging_entries(&store), 0);
    }

    #[tokio::test]
    async fn missing_bin_is_an_error_and_cleans_staging() {
        let dir = tempdir("bake-missing");
        let store = store(&dir);
        let cfg = test_cfg(&dir.0.join("no-such-bin").display().to_string());
        assert!(
            run_bake_tile(
                &cfg,
                &BakeTarget::legacy(store.clone()),
                TileKey::new(0, 0, 0).unwrap(),
                &CancellationToken::new()
            )
            .await
            .is_err()
        );
        assert_eq!(staging_entries(&store), 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn timeout_kills_the_bake_and_cleans_staging() {
        let dir = tempdir("bake-timeout");
        let store = store(&dir);
        let script = write_script(&dir.0, "hang.sh", "exec sleep 60");
        let mut cfg = test_cfg(&script);
        cfg.timeout = Duration::from_millis(200);
        let err = run_bake_tile(
            &cfg,
            &BakeTarget::legacy(store.clone()),
            TileKey::new(0, 0, 0).unwrap(),
            &CancellationToken::new(),
        )
        .await
        .unwrap_err();
        assert!(
            err.to_string().contains("timed out"),
            "expected the timeout error, got: {err:#}"
        );
        assert_eq!(staging_entries(&store), 0);
    }

    /// Without publications too, what a bake finished before its timeout is
    /// kept, and only the first such bake made progress.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_timed_out_bake_lands_what_it_finished() {
        let dir = tempdir("bake-timeout-kept");
        let store = store(&dir);
        let mut cfg = test_cfg(&unfinished_bake_script(&dir, &dir.0.join("crash")));
        cfg.timeout = Duration::from_secs(3);
        let tile = TileKey::new(1, 2, 4).unwrap();
        for progressed in [true, false] {
            let err = run_bake_tile(
                &cfg,
                &BakeTarget::legacy(store.clone()),
                tile,
                &CancellationToken::new(),
            )
            .await
            .unwrap_err();
            let unfinished = err.downcast_ref::<Unfinished>().unwrap();
            assert_eq!(unfinished.baked.kept, 1, "{err}");
            assert_eq!(unfinished.uncounted(), progressed);
            let finished = ImposterKey::new(1, 0, 2, 4, k(777)).unwrap();
            assert!(store.path(&finished.rel()).unwrap().is_file());
            assert!(!store.path(&asked(tile).rel()).unwrap().exists());
            assert_eq!(staging_entries(&store), 0);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn empty_harvest_is_an_error() {
        let dir = tempdir("bake-empty");
        let store = store(&dir);
        let script = write_script(&dir.0, "noop.sh", "exit 0");
        assert!(
            run_bake_tile(
                &test_cfg(&script),
                &BakeTarget::legacy(store.clone()),
                TileKey::new(0, 0, 0).unwrap(),
                &CancellationToken::new()
            )
            .await
            .is_err()
        );
        assert_eq!(staging_entries(&store), 0);
    }

    #[tokio::test]
    async fn queue_coalesces_and_bounds() {
        let dir = tempdir("bake-queue");
        let store = store(&dir);
        let quarantine = Arc::new(Quarantine::load(dir.0.join("quarantine.json"), 3, 86400));
        let queue = BakeQueue::new(test_cfg("/bin/true"), BakeTarget::legacy(store), quarantine);
        let a = TileKey::new(0, 0, 0).unwrap();
        let b = TileKey::new(0, 1, 0).unwrap();
        assert!(queue.enqueue(asked(a), TEST_REALM));
        assert!(!queue.enqueue(asked(a), TEST_REALM));
        assert!(!queue.enqueue(asked(b), TEST_REALM));
        let (pending, inflight) = queue.snapshot();
        assert_eq!(pending, vec![a]);
        assert_eq!(inflight, None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_file_bake_that_made_progress_rests_its_key_for_the_cooldown() {
        let dir = tempdir("bake-file-progress");
        let mut cfg = test_cfg(&unfinished_bake_script(&dir, &dir.0.join("crash")));
        cfg.timeout = Duration::from_secs(3);
        check_file_worker_delay(&dir, cfg, TileKey::new(1, 2, 4).unwrap(), BAKE_COOLDOWN).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_stale_or_unavailable_file_bake_rests_only_its_key_for_the_realm_delay() {
        for code in [STALE_KEY_EXIT, REALM_UNAVAILABLE_EXIT] {
            let dir = tempdir("bake-file-stale");
            let cfg = test_cfg(&write_script(&dir.0, "defer.sh", &format!("exit {code}")));
            check_file_worker_delay(
                &dir,
                cfg,
                TileKey::new(0, 2, 4).unwrap(),
                crate::imposters::bake_rows::REALM_RETRY,
            )
            .await;
        }
    }

    #[cfg(unix)]
    async fn check_file_worker_delay(
        dir: &TempDir,
        cfg: BakeConfig,
        tile: TileKey,
        delay: Duration,
    ) {
        let realm = ready_realm().await;
        let quarantine = Arc::new(Quarantine::load(dir.0.join("quarantine.json"), 1, 86400));
        let queue = BakeQueue::new(cfg, BakeTarget::legacy(store(dir)), quarantine.clone());
        let tile = asked(tile);
        let start = std::time::Instant::now();
        assert!(queue.enqueue(tile, &realm));
        let cancel = CancellationToken::new();
        let worker = tokio::spawn(queue.clone().worker(cancel.clone()));
        assert!(crate::shared::test_wait::until(async || queue.recently_baked(&tile)).await);
        cancel.cancel();
        worker.await.unwrap();

        let until = queue.recent.lock()[&tile];
        assert!((start + delay..=std::time::Instant::now() + delay).contains(&until));
        assert!(!quarantine.is_quarantined(&tile));
        assert!(!queue.enqueue(tile, &realm));
        assert!(queue.enqueue(ImposterKey { key: k(2), ..tile }, &realm));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn renderer_realm_failure_is_distinct_from_a_display_wrapper_failure() {
        let dir = tempdir("bake-realm-failure");
        let tile = TileKey::new(0, 2, 4).unwrap();
        let target = BakeTarget::legacy(store(&dir));
        for code in [REALM_UNAVAILABLE_EXIT, 3] {
            let cfg = test_cfg(&write_script(&dir.0, "failed.sh", &format!("exit {code}")));
            let error = run_bake_tile(&cfg, &target, tile, &CancellationToken::new())
                .await
                .unwrap_err();
            assert!(!error.is::<StaleKey>());
            assert_eq!(
                error.is::<RealmUnavailable>(),
                code == REALM_UNAVAILABLE_EXIT
            );
        }
    }

    #[tokio::test]
    async fn a_recently_baked_tile_is_not_queued_again() {
        let dir = tempdir("bake-cooldown");
        let store = store(&dir);
        let quarantine = Arc::new(Quarantine::load(dir.0.join("quarantine.json"), 3, 86400));
        let mut cfg = test_cfg("/bin/true");
        cfg.queue_depth = 4;
        let queue = BakeQueue::new(cfg, BakeTarget::legacy(store), quarantine);
        let baked = TileKey::new(0, 0, 0).unwrap();
        let other = TileKey::new(0, 1, 0).unwrap();
        queue.rest_archive(asked(baked), BAKE_COOLDOWN);
        assert!(!queue.enqueue(asked(baked), TEST_REALM));
        assert!(queue.enqueue(asked(other), TEST_REALM));
    }

    fn queue(dir: &TempDir, max_failures: u32) -> (Arc<BakeQueue>, Arc<Quarantine>) {
        let quarantine = Arc::new(Quarantine::load(
            dir.0.join("quarantine.json"),
            max_failures,
            86400,
        ));
        let queue = BakeQueue::new(
            test_cfg("/bin/true"),
            BakeTarget::legacy(store(dir)),
            quarantine.clone(),
        );
        (queue, quarantine)
    }

    impl BakeQueue {
        /// A wanted marker for a tile that already has a held one, as a miss
        /// racing the holder's release leaves.
        fn enqueue_unchecked(&self, tile: &TileKey) -> bool {
            std::fs::write(
                self.wanted.join(marker_name(&asked(*tile), TEST_REALM)),
                b"",
            )
            .is_ok()
        }
    }

    fn hold(queue: &BakeQueue, tile: &TileKey, record: &str) -> PathBuf {
        let held = queue.inflight.join(marker_name(&asked(*tile), TEST_REALM));
        std::fs::write(&held, record).unwrap();
        held
    }

    #[test]
    fn a_marker_whose_holder_is_gone_is_reclaimed() {
        let dir = tempdir("bake-gone");
        let (queue, quarantine) = queue(&dir, 1);
        let tile = TileKey::new(0, 1, 2).unwrap();
        let held = hold(&queue, &tile, &holder_record("other", SystemTime::now()));
        queue.reclaim();
        assert!(!held.exists());
        assert!(quarantine.is_quarantined(&asked(tile)));
    }

    #[test]
    fn a_marker_a_live_holder_keeps_is_left_until_overdue() {
        let dir = tempdir("bake-live");
        let (queue, quarantine) = queue(&dir, 1);
        let wanted_tile = TileKey::new(0, 3, 4).unwrap();
        assert!(queue.enqueue(asked(wanted_tile), TEST_REALM));
        let other = BakeQueue::new(
            test_cfg("/bin/true"),
            queue.target.clone(),
            quarantine.clone(),
        );
        let wanted = queue
            .wanted
            .join(marker_name(&asked(wanted_tile), TEST_REALM));
        let claim = other.claim(&asked(wanted_tile), &wanted).unwrap();
        let held = claim.held.clone();
        queue.reclaim();
        assert!(held.exists(), "a locked, fresh marker is its holder's");
        assert!(other.still_ours(&claim) && !queue.still_ours(&claim));
        assert!(!quarantine.is_quarantined(&asked(wanted_tile)));

        let overdue = SystemTime::now() - queue.cfg.timeout - HOLD_GRACE - Duration::from_secs(1);
        std::fs::write(&held, holder_record(&other.token, overdue)).unwrap();
        queue.reclaim();
        assert!(!held.exists(), "an overdue marker is reclaimed");
        assert!(quarantine.is_quarantined(&asked(wanted_tile)));
        drop(claim);
    }

    #[test]
    fn a_wanted_marker_another_holder_locked_is_skipped_not_dropped() {
        let dir = tempdir("bake-contended");
        let (queue, _quarantine) = queue(&dir, 1);
        let busy = TileKey::new(0, 1, 1).unwrap();
        assert!(queue.enqueue(asked(busy), TEST_REALM));
        let busy_marker = queue.wanted.join(marker_name(&asked(busy), TEST_REALM));
        let other = std::fs::File::open(&busy_marker).unwrap();
        other.try_lock().unwrap();
        assert!(queue.claim_next().is_none());
        assert!(busy_marker.exists(), "a contended marker is kept");

        let wanted: Vec<TileKey> = (2..4).map(|x| TileKey::new(0, x, 1).unwrap()).collect();
        for tile in &wanted {
            std::fs::write(
                queue.wanted.join(marker_name(&asked(*tile), TEST_REALM)),
                b"",
            )
            .unwrap();
        }
        let (tile, _, claim) = queue.claim_next().unwrap();
        assert_ne!(tile.tile, busy, "the next marker is taken instead");
        assert!(queue.still_ours(&claim));
        assert!(busy_marker.exists());
        drop(other);
    }

    /// A marker removed and queued again after it was opened is another
    /// file: a lock on the old one says nothing about the new one.
    #[test]
    fn a_marker_queued_again_since_it_was_opened_is_another_file() {
        let dir = tempdir("bake-requeued-inode");
        let (queue, _quarantine) = queue(&dir, 1);
        let tile = TileKey::new(0, 3, 3).unwrap();
        assert!(queue.enqueue(asked(tile), TEST_REALM));
        let marker = queue.wanted.join(marker_name(&asked(tile), TEST_REALM));
        let opened = std::fs::File::open(&marker).unwrap();
        assert!(same_file(&opened, &marker));
        // Keep the old inode alive so the new marker cannot reuse its number.
        std::fs::remove_file(&marker).unwrap();
        assert!(!same_file(&opened, &marker), "a removed marker is gone");
        assert!(queue.enqueue(asked(tile), TEST_REALM));
        assert!(
            !same_file(&opened, &marker),
            "the new marker is another file"
        );
    }

    /// A claim renamed over a held marker since `reclaim` would have opened
    /// it: the old holder's unlocked file must not cost the new marker.
    #[test]
    fn a_claimed_marker_that_replaced_a_dead_one_is_not_reclaimed() {
        let dir = tempdir("bake-replaced");
        let (queue, quarantine) = queue(&dir, 1);
        let tile = TileKey::new(0, 4, 4).unwrap();
        let held = hold(&queue, &tile, &holder_record("dead", SystemTime::now()));
        let stale = std::fs::File::open(&held).unwrap();
        assert!(queue.enqueue_unchecked(&tile));
        let claim = queue
            .claim(
                &asked(tile),
                &queue.wanted.join(marker_name(&asked(tile), TEST_REALM)),
            )
            .unwrap();
        assert!(stale.try_lock().is_ok(), "the replaced file is unlocked");
        assert!(!same_file(&stale, &held), "and is no longer the marker");
        queue.reclaim();
        assert!(held.exists(), "the live marker is kept");
        assert!(!quarantine.is_quarantined(&asked(tile)));
        drop(claim);
    }

    #[test]
    fn a_cancelled_bake_goes_back_to_the_queue_at_its_old_age() {
        let dir = tempdir("bake-requeue");
        let (queue, _quarantine) = queue(&dir, 1);
        let tile = TileKey::new(0, 6, 6).unwrap();
        assert!(queue.enqueue(asked(tile), TEST_REALM));
        let wanted = queue.wanted.join(marker_name(&asked(tile), TEST_REALM));
        let queued = SystemTime::now() - Duration::from_secs(600);
        std::fs::File::options()
            .write(true)
            .open(&wanted)
            .unwrap()
            .set_modified(queued)
            .unwrap();
        let queued = std::fs::metadata(&wanted).unwrap().modified().unwrap();

        let claim = queue.claim(&asked(tile), &wanted).unwrap();
        assert!(queue.requeue(&asked(tile), &wanted, &claim));
        assert!(!claim.held.exists());
        assert_eq!(
            std::fs::metadata(&wanted).unwrap().modified().unwrap(),
            queued
        );
    }

    #[test]
    fn a_cancelled_bake_whose_marker_another_holder_took_is_not_requeued() {
        let dir = tempdir("bake-requeue-taken");
        let (queue, _quarantine) = queue(&dir, 1);
        let tile = TileKey::new(0, 7, 7).unwrap();
        assert!(queue.enqueue(asked(tile), TEST_REALM));
        let wanted = queue.wanted.join(marker_name(&asked(tile), TEST_REALM));
        let claim = queue.claim(&asked(tile), &wanted).unwrap();
        std::fs::write(&claim.held, holder_record("other", SystemTime::now())).unwrap();
        assert!(!queue.requeue(&asked(tile), &wanted, &claim));
        assert!(claim.held.exists() && !wanted.exists());
    }

    /// A marker whose record could not be written is still its claimer's,
    /// by the file it locked.
    #[test]
    fn a_claim_without_a_record_is_still_its_holders() {
        let dir = tempdir("bake-no-record");
        let (queue, _quarantine) = queue(&dir, 1);
        let tile = TileKey::new(0, 8, 8).unwrap();
        assert!(queue.enqueue(asked(tile), TEST_REALM));
        let claim = queue
            .claim(
                &asked(tile),
                &queue.wanted.join(marker_name(&asked(tile), TEST_REALM)),
            )
            .unwrap();
        claim.lock.set_len(0).unwrap();
        assert!(queue.still_ours(&claim));
        std::fs::remove_file(&claim.held).unwrap();
        std::fs::write(&claim.held, b"").unwrap();
        assert!(
            !queue.still_ours(&claim),
            "another file under the name is not"
        );
    }

    #[test]
    fn a_marker_without_a_record_goes_by_age() {
        let dir = tempdir("bake-legacy");
        let (queue, quarantine) = queue(&dir, 1);
        let tile = TileKey::new(0, 5, 6).unwrap();
        let held = hold(&queue, &tile, "");
        queue.reclaim();
        assert!(held.exists(), "a fresh marker without a record is left");
        let old = SystemTime::now() - queue.cfg.timeout - HOLD_GRACE - Duration::from_secs(1);
        std::fs::File::options()
            .write(true)
            .open(&held)
            .unwrap()
            .set_modified(old)
            .unwrap();
        queue.reclaim();
        assert!(!held.exists());
        assert!(quarantine.is_quarantined(&asked(tile)));
    }

    #[tokio::test]
    async fn a_tile_its_baker_died_holding_counts_as_a_failure() {
        let dir = tempdir("bake-dead");
        let (queue, quarantine) = queue(&dir, 1);
        let tile = TileKey::new(1, 2, -4).unwrap();
        hold(&queue, &tile, &holder_record("dead", SystemTime::now()));
        assert_eq!(queue.snapshot().1, Some(tile));
        let jobs = crate::jobs::Jobs::new();
        queue.spawn_worker(&jobs);
        assert!(
            crate::shared::test_wait::until(async || quarantine.is_quarantined(&asked(tile))).await,
            "the dead baker's tile was never quarantined"
        );
        assert_eq!(queue.snapshot(), (Vec::new(), None));
    }

    #[test]
    fn markers_name_their_archive() {
        let archive = asked(TileKey::new(2, -4, 8).unwrap());
        let name = marker_name(&archive, TEST_REALM);
        assert_eq!(parse_marker(&name), Some(archive));
        assert_eq!(
            realm_of(Path::new(&name)).as_deref(),
            Some(TEST_REALM),
            "the realm comes back from the name"
        );
        let hex = archive.hex();
        assert_eq!(
            parse_marker("2,-4,8"),
            None,
            "a marker of the earlier layout"
        );
        assert_eq!(
            parse_marker(&format!("v1,2,-4,8,{hex}")),
            None,
            "a marker that names no realm"
        );
        assert_eq!(
            parse_marker(&format!("v1,1,1,0,{hex},x")),
            None,
            "not level-aligned"
        );
        assert_eq!(parse_marker(&format!("v0,2,-4,8,{hex},x")), None);
        assert_eq!(parse_marker("v1,2,-4,8,42,x"), None, "a 32-bit key");
    }

    /// A miss of another key of a queued tile replaces its marker: the key
    /// clients ask for now is the one baked.
    #[tokio::test]
    async fn the_latest_key_of_a_tile_is_the_one_queued() {
        let dir = tempdir("bake-latest-key");
        let (queue, _quarantine) = queue(&dir, 1);
        let tile = TileKey::new(0, 1, 1).unwrap();
        let newer = ImposterKey::new(1, 0, 1, 1, k(2)).unwrap();
        assert!(queue.enqueue(asked(tile), TEST_REALM));
        assert!(queue.enqueue(newer, TEST_REALM));
        let queued: Vec<_> = markers(&queue.wanted).into_iter().map(|(a, _)| a).collect();
        assert_eq!(queued, [newer]);
    }

    /// Two worlds with other scenes at one tile wait and bake apart; a third
    /// with the scenes of one of them shares its marker.
    #[tokio::test]
    async fn realms_with_other_scenes_at_a_tile_queue_apart() {
        let dir = tempdir("bake-two-worlds");
        let quarantine = Arc::new(Quarantine::load(dir.0.join("quarantine.json"), 1, 86400));
        let mut cfg = test_cfg("/bin/true");
        cfg.queue_depth = 4;
        let queue = BakeQueue::new(cfg, BakeTarget::legacy(store(&dir)), quarantine);
        let ours = asked(TileKey::new(0, 0, 0).unwrap());
        let theirs = ImposterKey::new(1, 0, 0, 0, k(2)).unwrap();
        assert!(queue.enqueue(ours, TEST_REALM));
        assert!(queue.enqueue(theirs, "https://other.example.test"));
        assert!(!queue.enqueue(theirs, "https://third.example.test"));
        let queued: std::collections::HashSet<_> =
            markers(&queue.wanted).into_iter().map(|(a, _)| a).collect();
        assert_eq!(queued, [ours, theirs].into());

        let (held, _, _claim) = queue.claim_next().unwrap();
        let newer = ImposterKey::new(1, 0, 0, 0, k(3)).unwrap();
        let (baking, waiting) = if held == ours {
            (TEST_REALM, "https://other.example.test")
        } else {
            ("https://other.example.test", TEST_REALM)
        };
        assert!(queue.enqueue(newer, waiting), "in place of its older key");
        let redeployed = ImposterKey::new(1, 0, 0, 0, k(4)).unwrap();
        assert!(
            queue.enqueue(redeployed, baking),
            "its running bake makes only the older key"
        );
        let queued: std::collections::HashSet<_> =
            markers(&queue.wanted).into_iter().map(|(a, _)| a).collect();
        assert_eq!(queued, [newer, redeployed].into());
    }

    #[test]
    fn concurrent_redeployments_leave_one_wanted_marker() {
        let dir = tempdir("bake-concurrent-replacement");
        let (queue, _quarantine) = queue(&dir, 1);
        let first = asked(TileKey::new(0, 1, 1).unwrap());
        assert!(queue.enqueue(first, TEST_REALM));
        let (_, _, _claim) = queue.claim_next().unwrap();
        let start = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            for key in [k(2), k(3)] {
                let start = &start;
                let queue = &queue;
                scope.spawn(move || {
                    start.wait();
                    assert!(queue.enqueue(ImposterKey { key, ..first }, TEST_REALM));
                });
            }
        });
        assert_eq!(markers(&queue.wanted).len(), 1);
    }

    #[test]
    fn a_running_bake_keeps_only_the_latest_replacement_at_depth_one() {
        let dir = tempdir("bake-running-replacement");
        let (queue, _quarantine) = queue(&dir, 1);
        let first = asked(TileKey::new(2, 0, 0).unwrap());
        let second = ImposterKey { key: k(2), ..first };
        let latest = ImposterKey { key: k(3), ..first };
        let child = asked(TileKey::new(1, 0, 0).unwrap());
        assert!(queue.enqueue(first, TEST_REALM));
        let (_, wanted, claim) = queue.claim_next().unwrap();
        assert!(!queue.enqueue(child, TEST_REALM));
        assert!(queue.enqueue(second, TEST_REALM));
        assert!(!queue.enqueue(second, TEST_REALM));
        assert!(queue.enqueue(latest, TEST_REALM));
        assert!(!queue.enqueue(asked(TileKey::new(2, 4, 0).unwrap()), TEST_REALM));
        assert!(!queue.requeue(&first, &wanted, &claim));
        assert!(!claim.held.exists());
        assert_eq!(markers(&queue.wanted).len(), 1);
        let (next, _, replacement) = queue.claim_next().unwrap();
        assert_eq!(next, latest);
        std::fs::remove_file(&replacement.held).unwrap();
        assert!(
            queue.enqueue(child, TEST_REALM),
            "retry after the parent finished"
        );
    }

    /// A marker of another version is another build's: it takes no place of
    /// this one's, is not claimed here, and stays for that build.
    #[tokio::test]
    async fn a_marker_of_another_version_is_left_to_its_build() {
        let dir = tempdir("bake-other-version");
        let (queue, _quarantine) = queue(&dir, 1);
        let ours = asked(TileKey::new(0, 1, 1).unwrap());
        let other = ImposterKey {
            version: ours.version + 1,
            ..ours
        };
        let left = queue.wanted.join(marker_name(&other, TEST_REALM));
        std::fs::write(&left, b"").unwrap();
        assert!(queue.enqueue(ours, TEST_REALM), "the only place is free");
        assert_eq!(queue.claim_next().unwrap().0, ours);
        assert!(queue.claim_next().is_none(), "not ours to bake");
        assert!(left.exists());
    }

    /// While a tile is baking no miss of a tile below it is queued: that
    /// bake makes it, and the renderer's own downloads of the tiles below
    /// miss.
    #[tokio::test]
    async fn a_tile_a_held_bake_covers_is_not_queued() {
        let dir = tempdir("bake-covered");
        let (queue, _quarantine) = queue(&dir, 1);
        let held = TileKey::new(2, 0, 0).unwrap();
        hold(
            &queue,
            &held,
            &holder_record(&queue.token, SystemTime::now()),
        );
        for (level, x, y) in [(2, 0, 0), (1, 2, 2), (0, 3, 3)] {
            assert!(!queue.enqueue(asked(TileKey::new(level, x, y).unwrap()), TEST_REALM));
        }
        assert!(
            queue.enqueue(asked(TileKey::new(0, 4, 0).unwrap()), TEST_REALM),
            "outside it"
        );
    }

    #[tokio::test]
    async fn a_realm_that_is_not_ready_is_not_baked_against() {
        let status = Arc::new(Mutex::new(axum::http::StatusCode::SERVICE_UNAVAILABLE));
        let answer = status.clone();
        let app = axum::Router::new().route(
            "/about",
            axum::routing::get(move || {
                let answer = answer.clone();
                async move { *answer.lock().unwrap() }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let server = format!(
            "http://realm.localhost:{}",
            listener.local_addr().unwrap().port()
        );
        tokio::spawn(async move { axum::serve(listener, app).await });
        let http = realm_client();
        let reason = realm_ready(&http, &server).await.unwrap_err();
        assert!(reason.contains("503"), "{reason}");
        *status.lock().unwrap() = axum::http::StatusCode::OK;
        realm_ready(&http, &format!("{server}/")).await.unwrap();
    }

    /// The realm probe answers a reserved name itself, as every built client
    /// does: an island's `.invalid` realm never becomes a DNS query.
    #[tokio::test]
    async fn the_realm_probe_resolves_no_reserved_name_through_dns() {
        let err = realm_client()
            .get("http://realm.invalid/about")
            .send()
            .await
            .unwrap_err();
        let mut chain = Vec::new();
        let mut source: Option<&dyn std::error::Error> = Some(&err);
        while let Some(e) = source {
            chain.push(e.to_string());
            source = e.source();
        }
        assert!(chain.iter().any(|e| e.contains("RFC 6761")), "{chain:?}");
    }
    /// A confined bake writes its zips, and HOME, TMPDIR and the XDG dirs,
    /// inside its job; the harvest lands them in the store; a write into the
    /// store, beside the job or into the store's tmp/ is refused; and the job
    /// is gone afterwards.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    #[ignore = "requires GENERATOR_WORK_TEST_PROTECTED_DIR on a separate block filesystem"]
    async fn a_confined_bake_writes_only_inside_its_job() {
        let dir = tempdir("bake-confined");
        let store = store(&dir);
        let work = dir.0.join("work");
        let fixtures = dir.0.join("fixtures");
        std::fs::create_dir_all(&fixtures).unwrap();
        std::fs::write(
            fixtures.join("2,4.00000000000003090000000000000309.zip"),
            zips::test_zip_bytes(2, 4, k(777)),
        )
        .unwrap();
        let escapes = [
            store.store_dir().join("escaped"),
            store.tmp_dir().join("escaped"),
            work.join("escaped"),
            dir.0.join("escaped"),
        ];
        let body = format!(
            "out=\"\"\nwhile [ $# -gt 0 ]; do\n  if [ \"$1\" = \"--zip-output\" ]; then out=\"$2\"; fi\n  shift\ndone\n\
             [ \"$PWD\" = \"$out\" ] || exit 7\n\
             case \"$HOME|$TMPDIR|$XDG_CACHE_HOME\" in \"$out/home|$out/tmp|$out/home/.cache\") ;; *) exit 8 ;; esac\n\
             for f in '{}' '{}' '{}' '{}'; do echo x > \"$f\" && exit 9; done\n\
             mkdir -p \"$out/imposters/v1/1\" \"$TMPDIR/scratch\"\n\
             cp '{f}/2,4.00000000000003090000000000000309.zip' \"$out/imposters/v1/1/\"",
            escapes[0].display(),
            escapes[1].display(),
            escapes[2].display(),
            escapes[3].display(),
            f = fixtures.display()
        );
        let script = write_script(&dir.0, "confined-impost.sh", &body);
        let Some(protected) = std::env::var_os("GENERATOR_WORK_TEST_PROTECTED_DIR") else {
            panic!(
                "set GENERATOR_WORK_TEST_PROTECTED_DIR to run the confined bake acceptance test"
            );
        };
        std::fs::create_dir_all(&work).unwrap();
        let volume = crate::shared::generator_work::open_confined(
            &work,
            &[PathBuf::from(protected)],
            crate::shared::generator_work::GpuAccess::CharDevices,
        )
        .unwrap();
        let mut cfg = test_cfg(&script);
        cfg.wrapper.clear();
        cfg.confined = Some(Arc::new(volume));
        let target = BakeTarget::new(store.clone(), Some(work.clone()));
        let tile = TileKey::new(1, 2, 4).unwrap();
        let mut result = run_bake_tile(&cfg, &target, tile, &CancellationToken::new()).await;
        for _ in 0..20 {
            if !result
                .as_ref()
                .is_err_and(|e| format!("{e:#}").contains("Text file busy"))
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
            result = run_bake_tile(&cfg, &target, tile, &CancellationToken::new()).await;
        }
        let harvested = result.unwrap();
        assert_eq!(harvested, 1);
        assert!(
            store
                .store_dir()
                .join("v1")
                .join("1")
                .join("2,4.00000000000003090000000000000309.zip")
                .exists()
        );
        for escape in &escapes {
            assert!(!escape.exists(), "{} was written", escape.display());
        }
        assert_eq!(
            std::fs::read_dir(&target.staging_dir).unwrap().count(),
            0,
            "the claimed job is removed"
        );
        assert_eq!(staging_entries(&store), 0);
    }
}
