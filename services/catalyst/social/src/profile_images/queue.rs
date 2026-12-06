//! Single-flight per entity over the renderer: followers of an in-flight
//! render receive the leader's outcome, a bounded semaphore caps concurrent
//! renderer processes, and bounded negative memos remember profiles the
//! database did not hold and avatars the renderer could not draw complete.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use bytes::Bytes;
use parking_lot::Mutex;
use sqlx::PgPool;
use tokio::sync::{Semaphore, broadcast};

use super::cache::{ImageCache, ImageKind, ImageSource};
use super::render::{AvatarRenderer, RenderError};
use super::resolver::{ResolveResult, resolve_avatar};

#[derive(Clone, Debug)]
pub enum RenderOutcome {
    Rendered { body: Bytes, face: Bytes },
    NotFound,
    Failed(String),
}

const NOT_FOUND_TTL: Duration = Duration::from_secs(300);
/// A work directory with no claim (left by a version before claims) or a claim
/// with no directory older than this is abandoned. A claimed directory is
/// judged by its lock alone, whatever its age.
const STALE_WORKDIR_AGE: Duration = Duration::from_secs(60 * 60);
/// How often each process sweeps the work root for abandoned renders.
const WORKDIR_SWEEP_INTERVAL: Duration = Duration::from_secs(10 * 60);
const NOT_FOUND_MAX: usize = 65536;
const UNDRAWABLE_MESSAGE: &str =
    "the avatar renderer could not draw this avatar complete; not rendered again for a while";
/// How long an avatar the renderer could not draw complete is not rendered again.
const UNDRAWABLE_TTL: Duration = Duration::from_secs(300);

/// Bounded negative memo, for profiles the resolver reported missing and for avatars the
/// renderer could not draw complete.
struct MissMemo {
    map: Mutex<HashMap<String, Instant>>,
    ttl: Duration,
}

impl MissMemo {
    fn new(ttl: Duration) -> Self {
        Self {
            map: Mutex::new(HashMap::new()),
            ttl,
        }
    }

    fn hit(&self, entity: &str) -> bool {
        self.map
            .lock()
            .get(entity)
            .copied()
            .is_some_and(|at| at.elapsed() < self.ttl)
    }

    fn record(&self, entity: &str) {
        let mut m = self.map.lock();
        if m.len() >= NOT_FOUND_MAX {
            m.retain(|_, at| at.elapsed() < self.ttl);
        }
        if m.len() < NOT_FOUND_MAX {
            m.insert(entity.to_string(), Instant::now());
        }
    }
}

struct Inner {
    inflight: Mutex<HashMap<String, broadcast::Sender<RenderOutcome>>>,
    not_found: MissMemo,
    /// Avatars whose last render exited non-zero without writing the pictures.
    undrawable: MissMemo,
    limiter: Semaphore,
    cache: ImageCache,
    pool: PgPool,
    renderer: AvatarRenderer,
    /// The content endpoint the renderer downloads wearables from: this node's own.
    content_base: String,
    workdir_root: PathBuf,
}

#[derive(Clone)]
pub struct RenderQueue {
    inner: Arc<Inner>,
}

impl RenderQueue {
    pub fn new(
        cache: ImageCache,
        pool: PgPool,
        renderer: AvatarRenderer,
        content_base: String,
        max_concurrent: usize,
        workdir_root: impl Into<PathBuf>,
    ) -> Self {
        let workdir_root = workdir_root.into();
        let inner = Arc::new(Inner {
            inflight: Mutex::new(HashMap::new()),
            not_found: MissMemo::new(NOT_FOUND_TTL),
            undrawable: MissMemo::new(UNDRAWABLE_TTL),
            limiter: Semaphore::new(max_concurrent.max(1)),
            cache,
            pool,
            renderer,
            content_base,
            workdir_root,
        });
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            let queue = Arc::downgrade(&inner);
            let root = inner.workdir_root.clone();
            crate::shared::task::spawn_on(&runtime, async move {
                // a crashed process's work is reclaimed at the next start, and a
                // cancelled or killed render's within an interval; ends with the queue
                while queue.strong_count() > 0 {
                    let root = root.clone();
                    let _ = tokio::task::spawn_blocking(move || {
                        sweep_abandoned_workdirs(&root, STALE_WORKDIR_AGE)
                    })
                    .await;
                    tokio::time::sleep(WORKDIR_SWEEP_INTERVAL).await;
                }
            });
        }
        Self { inner }
    }

    pub async fn render_once(&self, entity: &str) -> RenderOutcome {
        if self.inner.not_found.hit(entity) {
            return RenderOutcome::NotFound;
        }
        if let Some(cached) = self.cached(entity).await {
            return cached;
        }
        if self.inner.undrawable.hit(entity) {
            return RenderOutcome::Failed(UNDRAWABLE_MESSAGE.into());
        }

        let (leader, mut rx, tx) = {
            let mut map = self.inner.inflight.lock();
            if let Some(existing) = map.get(entity) {
                (false, existing.subscribe(), existing.clone())
            } else {
                let (tx, rx) = broadcast::channel(1);
                map.insert(entity.to_string(), tx.clone());
                (true, rx, tx)
            }
        };

        if !leader {
            return match rx.recv().await {
                Ok(outcome) => outcome,
                Err(_) => Box::pin(self.render_once(entity)).await,
            };
        }

        let mut guard = InflightGuard {
            inner: Arc::clone(&self.inner),
            entity: entity.to_string(),
            tx,
            outcome: None,
        };

        let outcome = self.do_render(entity).await;
        guard.outcome = Some(outcome.clone());
        outcome
    }

    async fn cached(&self, entity: &str) -> Option<RenderOutcome> {
        let (body, face) = tokio::join!(
            self.inner.cache.get(entity, ImageKind::Body),
            self.inner.cache.get(entity, ImageKind::Face)
        );
        Some(RenderOutcome::Rendered {
            body: body?,
            face: face?,
        })
    }

    async fn do_render(&self, entity: &str) -> RenderOutcome {
        let _permit = match self.inner.limiter.acquire().await {
            Ok(p) => p,
            Err(_) => return RenderOutcome::Failed("render semaphore closed".into()),
        };

        let avatar = match resolve_avatar(&self.inner.pool, entity).await {
            ResolveResult::Avatar(v) => v,
            ResolveResult::NotFound => {
                self.inner.not_found.record(entity);
                return RenderOutcome::NotFound;
            }
            ResolveResult::Error(e) => {
                tracing::error!(entity = %entity, error = %e, "profile resolve failed");
                return RenderOutcome::Failed(format!("resolve: {e}"));
            }
        };

        // Held until the finished pictures are read and cached; dropping it
        // (cancellation included) removes the directory.
        let root = self.inner.workdir_root.clone();
        let owned = entity.to_string();
        let claim = match tokio::task::spawn_blocking(move || WorkClaim::acquire(&root, &owned))
            .await
            .map_err(std::io::Error::other)
            .and_then(|claimed| claimed)
        {
            Ok(claim) => claim,
            Err(e) => {
                tracing::error!(entity = %entity, error = %e, "render work directory not claimed");
                return RenderOutcome::Failed(format!("render work directory: {e}"));
            }
        };

        let job = match self.inner.renderer.confined() {
            Some(volume) => match volume.prepare_claimed_job(
                &claim.dir,
                crate::shared::generator_work::GpuAccess::CharDevices,
            ) {
                Ok(job) => Some(job),
                Err(e) => return RenderOutcome::Failed(format!("render confinement: {e}")),
            },
            None => None,
        };
        let work = match &job {
            Some(job) => super::render::RenderWork::Confined(job),
            None => super::render::RenderWork::Unconfined(&claim.dir),
        };
        let result = self
            .inner
            .renderer
            .render(entity, &avatar, &self.inner.content_base, work)
            .await;

        let outcome = match result {
            Ok(out) => {
                let (body, face) = tokio::join!(
                    tokio::fs::read(&out.body_path),
                    tokio::fs::read(&out.face_path)
                );
                match (body, face) {
                    (Ok(b), Ok(f)) => {
                        keep_render(&self.inner.cache, entity, Bytes::from(b), Bytes::from(f)).await
                    }
                    _ => RenderOutcome::Failed("rendered png unreadable".into()),
                }
            }
            Err(e) if e.is_incomplete_avatar() => {
                // the renderer said the avatar cannot be drawn complete, and it would not be
                // on the next poll either, each one a cold render through the limiter
                tracing::error!(entity = %entity, error = %e, "avatar render failed; not rendered again for a while");
                self.inner.undrawable.record(entity);
                RenderOutcome::Failed(e.to_string())
            }
            Err(RenderError::OutputMissing { .. }) => {
                tracing::warn!(entity = %entity, "the avatar renderer produced no usable output");
                RenderOutcome::Failed("render produced no output".into())
            }
            Err(e) => {
                tracing::error!(entity = %entity, error = %e, "avatar render failed");
                RenderOutcome::Failed(e.to_string())
            }
        };

        drop(claim);
        outcome
    }
}

/// Caches a finished render and answers it. As the origin path, a render the
/// cache could not keep (a store-lock timeout included) is still served.
async fn keep_render(cache: &ImageCache, entity: &str, body: Bytes, face: Bytes) -> RenderOutcome {
    let (w1, w2) = tokio::join!(
        cache.put(entity, ImageKind::Body, ImageSource::Render, &body),
        cache.put(entity, ImageKind::Face, ImageSource::Render, &face)
    );
    if let Err(e) = w1.and(w2) {
        tracing::warn!(entity, error = %e, "a rendered profile image was not cached");
    }
    RenderOutcome::Rendered { body, face }
}

struct InflightGuard {
    inner: Arc<Inner>,
    entity: String,
    tx: broadcast::Sender<RenderOutcome>,
    outcome: Option<RenderOutcome>,
}

impl Drop for InflightGuard {
    fn drop(&mut self) {
        {
            let mut map = self.inner.inflight.lock();
            map.remove(&self.entity);
        }
        let outcome = self
            .outcome
            .take()
            .unwrap_or_else(|| RenderOutcome::Failed("render task aborted".into()));
        let _ = self.tx.send(outcome);
    }
}

/// A work directory no other render uses. Unique per render: every pod runs
/// as process 1 and the in-flight guard is per process, so on a shared cache
/// directory two processes rendering one entity would otherwise share, and
/// delete, one directory.
fn workdir_for(root: &Path, entity: &str) -> PathBuf {
    root.join(format!("render-{entity}-{}", uuid::Uuid::new_v4().simple()))
}

/// The claim file of a work directory: its sibling `<name>.lock`.
fn claim_path_of(dir: &Path) -> PathBuf {
    let mut name = dir.file_name().unwrap_or_default().to_os_string();
    name.push(".lock");
    dir.with_file_name(name)
}

/// A render's ownership of its work directory: an exclusive lock on the
/// sibling claim file, taken before the directory exists and held until it is
/// removed. The operating system releases the lock when the process dies, so
/// the sweeper tells a crashed or killed render from one still running or
/// still processing its output, however long that takes, without trusting
/// modification times. The lock is `flock`, so it holds between processes on
/// one host; the work root belongs on pod-local scratch.
struct WorkClaim {
    dir: PathBuf,
    claim_path: PathBuf,
    lock: Option<std::fs::File>,
}

impl WorkClaim {
    fn acquire(root: &Path, entity: &str) -> std::io::Result<Self> {
        std::fs::create_dir_all(root)?;
        let dir = workdir_for(root, entity);
        let claim_path = claim_path_of(&dir);
        let lock = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&claim_path)?;
        hold_claim(&lock, &claim_path)?;
        let claim = Self {
            dir,
            claim_path,
            lock: Some(lock),
        };
        std::fs::create_dir(&claim.dir)?;
        Ok(claim)
    }
}

/// Locks a new claim file and checks it is still the one at `claim_path`.
/// Until it is locked, a sweep takes it for an orphan claim if it is older
/// than the unclaimed age (a process paused that long) and removes it; the
/// lock then sits on a removed file and the claim fails, so no render works
/// in a directory without a claim.
fn hold_claim(lock: &std::fs::File, claim_path: &Path) -> std::io::Result<()> {
    // blocks only while a sweep probes this new claim
    lock.lock()?;
    if same_file(lock, claim_path) {
        Ok(())
    } else {
        Err(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "the render claim was removed before it was held",
        ))
    }
}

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

impl Drop for WorkClaim {
    /// Removes the directory, then the claim file, then releases the lock, off
    /// the async workers when a runtime is there.
    fn drop(&mut self) {
        let (dir, claim_path, lock) = (
            std::mem::take(&mut self.dir),
            std::mem::take(&mut self.claim_path),
            self.lock.take(),
        );
        let release = move || {
            let _ = std::fs::remove_dir_all(&dir);
            let _ = std::fs::remove_file(&claim_path);
            drop(lock);
        };
        match tokio::runtime::Handle::try_current() {
            Ok(runtime) => drop(runtime.spawn_blocking(release)),
            Err(_) => release(),
        }
    }
}

/// Whether nobody holds the claim at `claim_path`: the lock was free. The
/// returned file keeps it held until dropped.
fn take_abandoned(claim_path: &Path) -> std::io::Result<Option<std::fs::File>> {
    let file = std::fs::OpenOptions::new().write(true).open(claim_path)?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(std::fs::TryLockError::WouldBlock) => Ok(None),
        Err(std::fs::TryLockError::Error(e)) => Err(e),
    }
}

fn older_than(metadata: &std::fs::Metadata, age: Duration) -> bool {
    metadata
        .modified()
        .ok()
        .and_then(|t| t.elapsed().ok())
        .is_some_and(|elapsed| elapsed >= age)
}

/// Removes abandoned render work under `root`: a `render-*` directory whose
/// claim no process holds, whatever its age; a directory with no claim file
/// (left by a version before claims) older than `unclaimed_age`; and a claim
/// file older than that with no directory and no holder. A held claim is never
/// touched. Other names are left alone. Best effort.
fn sweep_abandoned_workdirs(root: &Path, unclaimed_age: Duration) -> usize {
    let Ok(entries) = std::fs::read_dir(root) else {
        return 0;
    };
    let mut removed = 0;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        if !name.starts_with("render-") || metadata.is_symlink() {
            continue;
        }
        let path = entry.path();
        if let Some(dir_name) = name.strip_suffix(".lock") {
            let orphan = metadata.is_file()
                && !root.join(dir_name).exists()
                && older_than(&metadata, unclaimed_age);
            if orphan && let Ok(Some(_held)) = take_abandoned(&path) {
                let _ = std::fs::remove_file(&path);
            }
            continue;
        }
        if !metadata.is_dir() {
            continue;
        }
        let claim_path = claim_path_of(&path);
        let abandoned = match take_abandoned(&claim_path) {
            Ok(Some(held)) => Some(Some(held)),
            Ok(None) => None,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                older_than(&metadata, unclaimed_age).then_some(None)
            }
            Err(_) => None,
        };
        if let Some(_held) = abandoned
            && std::fs::remove_dir_all(&path).is_ok()
        {
            let _ = std::fs::remove_file(&claim_path);
            removed += 1;
        }
    }
    if removed > 0 {
        tracing::info!(removed, root = %root.display(), "removed abandoned render work directories");
    }
    removed
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A render the cache cannot keep (the collector holds the store lock) is still served.
    #[tokio::test]
    async fn a_render_the_cache_cannot_keep_is_still_served() {
        let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
            return;
        };
        let dir =
            std::env::temp_dir().join(format!("render-keep-{}", uuid::Uuid::new_v4().simple()));
        let storage = Arc::new(crate::storage::Storage::from_config(&dir).await.unwrap());
        let cache = ImageCache::new(pool.clone(), storage, 60, None);
        let collector = crate::storage::gc::lock_store_exclusive(&pool)
            .await
            .unwrap();
        let outcome = keep_render(
            &cache,
            "entity",
            Bytes::from_static(b"body"),
            Bytes::from_static(b"face"),
        )
        .await;
        collector.rollback().await.unwrap();
        assert!(
            matches!(&outcome, RenderOutcome::Rendered { body, face } if body == "body" && face == "face"),
            "{outcome:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn renders_of_one_entity_get_their_own_work_directories() {
        let root = Path::new("/cache/.render-tmp");
        assert_ne!(workdir_for(root, "bafy"), workdir_for(root, "bafy"));
    }

    fn age(path: &Path, by: Duration) {
        let file = std::fs::File::open(path).unwrap();
        file.set_modified(std::time::SystemTime::now() - by)
            .unwrap();
    }

    /// What a crashed or killed process leaves: its directory and claim file,
    /// with the lock released by the operating system.
    fn crash(mut claim: WorkClaim) -> (PathBuf, PathBuf) {
        drop(claim.lock.take());
        let paths = (claim.dir.clone(), claim.claim_path.clone());
        std::mem::forget(claim);
        paths
    }

    #[test]
    fn an_aged_active_render_is_kept_and_abandoned_work_reclaimed() {
        let root =
            std::env::temp_dir().join(format!("render-sweep-{}", uuid::Uuid::new_v4().simple()));
        let long = 2 * STALE_WORKDIR_AGE;

        // still rendering (or processing its output) long past the stale age
        let active = WorkClaim::acquire(&root, "active").unwrap();
        std::fs::write(active.dir.join("avatars.json"), b"{}").unwrap();
        age(&active.dir, long);
        age(&active.claim_path, long);
        // a process that died a moment ago: reclaimed although fresh
        let (crashed, crashed_claim) = crash(WorkClaim::acquire(&root, "crashed").unwrap());
        std::fs::write(crashed.join("partial.png"), b"half").unwrap();
        // directories from before claims fall back to their age
        let (unclaimed_old, unclaimed_new) = (root.join("render-c-1"), root.join("render-d-2"));
        // a claim whose directory is gone, old and new (a new one may be a
        // render between creating its claim and its directory)
        let (orphan_old, orphan_new) = (root.join("render-e-3.lock"), root.join("render-f-4.lock"));
        let other = root.join("keep");
        for dir in [&unclaimed_old, &unclaimed_new, &other] {
            std::fs::create_dir_all(dir).unwrap();
        }
        for file in [&orphan_old, &orphan_new] {
            std::fs::write(file, b"").unwrap();
        }
        for path in [&unclaimed_old, &orphan_old, &other] {
            age(path, long);
        }

        assert_eq!(sweep_abandoned_workdirs(&root, STALE_WORKDIR_AGE), 2);
        assert!(active.dir.join("avatars.json").exists() && active.claim_path.exists());
        assert!(!crashed.exists() && !crashed_claim.exists());
        assert!(!unclaimed_old.exists() && unclaimed_new.exists());
        assert!(!orphan_old.exists() && orphan_new.exists());
        assert!(other.exists());

        // a second sweep still leaves the running render alone
        assert_eq!(sweep_abandoned_workdirs(&root, STALE_WORKDIR_AGE), 0);
        assert!(active.dir.exists());
        // finishing removes its directory and claim (no runtime here: inline)
        let (dir, claim_path) = (active.dir.clone(), active.claim_path.clone());
        drop(active);
        assert!(!dir.exists() && !claim_path.exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    /// A render paused between creating its claim file and locking it, past
    /// the unclaimed age, finds the sweep removed the file and fails instead
    /// of working in a directory without a claim.
    #[test]
    fn a_claim_swept_before_it_was_locked_is_refused() {
        let root =
            std::env::temp_dir().join(format!("render-pause-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&root).unwrap();
        let claim_path = claim_path_of(&workdir_for(&root, "paused"));
        let lock = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&claim_path)
            .unwrap();
        age(&claim_path, 2 * STALE_WORKDIR_AGE);
        assert_eq!(sweep_abandoned_workdirs(&root, STALE_WORKDIR_AGE), 0);
        assert!(!claim_path.exists(), "taken for an orphan claim");
        let refused = hold_claim(&lock, &claim_path).unwrap_err();
        assert_eq!(refused.kind(), std::io::ErrorKind::NotFound);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// A render cancelled mid-way (its request dropped) still cleans up.
    #[tokio::test]
    async fn a_dropped_claim_removes_its_work() {
        let root =
            std::env::temp_dir().join(format!("render-drop-{}", uuid::Uuid::new_v4().simple()));
        let claim = WorkClaim::acquire(&root, "bafy").unwrap();
        std::fs::create_dir_all(claim.dir.join("xdg/cache")).unwrap();
        let (dir, claim_path) = (claim.dir.clone(), claim.claim_path.clone());
        assert!(
            matches!(take_abandoned(&claim_path), Ok(None)),
            "held while alive"
        );
        drop(claim);
        for _ in 0..500 {
            if !dir.exists() && !claim_path.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(!dir.exists() && !claim_path.exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn miss_memo_remembers_recent_misses_only() {
        let memo = MissMemo::new(NOT_FOUND_TTL);
        assert!(!memo.hit("a"));
        memo.record("a");
        assert!(memo.hit("a"));
        assert!(!memo.hit("b"));
        memo.map
            .lock()
            .insert("old".into(), Instant::now() - NOT_FOUND_TTL * 2);
        assert!(!memo.hit("old"));
    }

    #[test]
    fn a_failed_render_is_not_repeated_within_the_ttl_and_is_after_it() {
        let memo = MissMemo::new(UNDRAWABLE_TTL);
        assert!(!memo.hit("broken"), "nothing failed yet: render");
        memo.record("broken");
        assert!(memo.hit("broken"), "within the TTL: do not render again");
        assert!(!memo.hit("fine"), "another avatar is unaffected");
        memo.map.lock().insert(
            "broken".into(),
            Instant::now() - UNDRAWABLE_TTL - Duration::from_secs(1),
        );
        assert!(!memo.hit("broken"), "after the TTL: render again");
    }

    #[test]
    fn the_failure_memo_stays_bounded() {
        let memo = MissMemo::new(UNDRAWABLE_TTL);
        for i in 0..NOT_FOUND_MAX + 10 {
            memo.record(&i.to_string());
        }
        assert_eq!(memo.map.lock().len(), NOT_FOUND_MAX);
        memo.map
            .lock()
            .insert("0".into(), Instant::now() - UNDRAWABLE_TTL * 2);
        memo.record("new");
        assert!(
            memo.hit("new") && !memo.hit("0"),
            "the expired entry makes room and is gone"
        );
    }
}
