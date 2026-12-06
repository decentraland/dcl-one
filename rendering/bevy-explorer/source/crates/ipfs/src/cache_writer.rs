//! The native disk cache's writes. A verified download hands its bytes to the background writer
//! and returns; a bounded set of jobs publishes them, and cache reads see the pending bytes.

use super::*;
use async_std::io::WriteExt;
use common::sync::{MutexExt, RwLockExt};
use std::{
    ffi::OsStr,
    hash::{BuildHasher, Hash, Hasher},
    path::Component,
    sync::{Mutex, OnceLock},
};

/// Maximum concurrent background writes (staging file open + `sync_all`).
const MAX_CONCURRENT_CACHE_WRITES: usize = 8;
/// Maximum pending (queued + active) background writes.
const MAX_PENDING_CACHE_WRITES: usize = 64;
/// Maximum total bytes that the pending background writes retain. A download whose bytes find no
/// room writes its entry itself before it returns them, so slow storage cannot hold unbounded
/// memory.
const MAX_PENDING_CACHE_BYTES: usize = 64 * 1024 * 1024;
/// The locks that order the commits and evictions of one key. Two keys that share a lock wait
/// only for each other's rename or unlink.
const COMMIT_LOCKS: usize = 64;

/// A cache key must name a single entry directly inside the cache root (no `.`, `..`, or path
/// separators), so aliases cannot split a file's commit lock or pending write.
fn is_single_cache_key(key: &str) -> bool {
    let mut components = Path::new(key).components();
    matches!(
        (components.next(), components.next()),
        (Some(Component::Normal(_)), None)
    )
}

/// The newest background write of a key that has not ended.
struct PendingWrite {
    generation: u64,
    bytes: SharedBytes,
}

#[derive(Default)]
struct PendingCacheState {
    closed: bool,
    last_generation: u64,
    pending_jobs: usize,
    pending_bytes: usize,
    writes: HashMap<String, PendingWrite>,
}

impl PendingCacheState {
    /// Whether the write `generation` is still the one to publish under `key`: no eviction, newer
    /// write, direct write or trim ended it.
    fn is_current(&self, key: &str, generation: u64) -> bool {
        self.writes
            .get(key)
            .is_some_and(|write| write.generation == generation)
    }
}

/// Bounds the background writes of the native disk cache in jobs and in retained bytes, answers
/// cache reads from the pending bytes, and orders the commits and evictions of each key without
/// a lock of its state held during disk I/O.
pub(super) struct CacheWriter {
    /// Part of the name of each staging file of this writer. No other process has it.
    staging_tag: String,
    next_part: AtomicU64,
    concurrency: tokio::sync::Semaphore,
    /// Each lock is made at its first use.
    commit_locks: [OnceLock<Arc<tokio::sync::Mutex<()>>>; COMMIT_LOCKS],
    /// A commit reads it for its rename. The exit trim takes it, and so waits for a rename in
    /// progress.
    trim_lock: std::sync::RwLock<()>,
    saturated_fallbacks: AtomicU64,
    state: Mutex<PendingCacheState>,
}

impl Default for CacheWriter {
    fn default() -> Self {
        // the system seeds each `RandomState`
        let token = std::hash::RandomState::new().build_hasher().finish();
        Self {
            staging_tag: format!(".part-{token:016x}-"),
            next_part: AtomicU64::new(0),
            concurrency: tokio::sync::Semaphore::new(MAX_CONCURRENT_CACHE_WRITES),
            commit_locks: [const { OnceLock::new() }; COMMIT_LOCKS],
            trim_lock: Default::default(),
            saturated_fallbacks: AtomicU64::new(0),
            state: Default::default(),
        }
    }
}

impl CacheWriter {
    fn commit_lock(&self, key: &str) -> &Arc<tokio::sync::Mutex<()>> {
        let mut hasher = std::hash::DefaultHasher::new();
        key.hash(&mut hasher);
        self.commit_locks[hasher.finish() as usize % COMMIT_LOCKS].get_or_init(Default::default)
    }

    /// Closes cache publication and ends the pending background writes. The returned guard is the
    /// trim lock: a rename in progress ends before the trim lists the files, and a write stalled
    /// in staging or `sync_all` does not hold the trim.
    pub(super) fn close_for_trim(&self) -> std::sync::RwLockWriteGuard<'_, ()> {
        {
            let mut state = self.state.lock_ignore_poison();
            state.closed = true;
            state.writes.clear();
        }
        self.concurrency.close();
        self.trim_lock.write_ignore_poison()
    }

    /// Whether `file_name` is a staging file of this writer.
    pub(super) fn is_own_staging(&self, file_name: &OsStr) -> bool {
        file_name
            .to_str()
            .is_some_and(|name| name.contains(&self.staging_tag))
    }

    pub(super) fn pending_bytes(&self, key: &str) -> Option<SharedBytes> {
        let state = self.state.lock_ignore_poison();
        state.writes.get(key).map(|write| write.bytes.clone())
    }

    pub(super) fn stats(&self) -> CacheWriterStats {
        let state = self.state.lock_ignore_poison();
        CacheWriterStats {
            pending_jobs: state.pending_jobs,
            pending_bytes: state.pending_bytes,
            saturated_fallbacks: self.saturated_fallbacks.load(Ordering::Relaxed),
        }
    }
}

/// The room of one background write in the writer's bounds, given back when its job ends.
struct PendingJob {
    writer: Arc<CacheWriter>,
    key: String,
    generation: u64,
    len: usize,
}

impl Drop for PendingJob {
    fn drop(&mut self) {
        let mut state = self.writer.state.lock_ignore_poison();
        state.pending_jobs -= 1;
        state.pending_bytes -= self.len;
        if state.is_current(&self.key, self.generation) {
            state.writes.remove(&self.key);
        }
    }
}

impl IpfsIo {
    /// Drops the native cache entry under `key` and its pending background write, and returns
    /// whether either existed. Web eviction goes through `web_cache`.
    pub(super) async fn forget_disk_cache(&self, key: &CacheKey) -> Result<bool, std::io::Error> {
        let name = key.name().to_owned();
        let Some(cached) = self
            .cache_path()
            .filter(|_| is_single_cache_key(&name))
            .map(|root| root.join(&name))
        else {
            return Ok(false);
        };
        let writer = self.cache_writer.clone();
        let commit = writer.commit_lock(&name).clone().lock_owned().await;
        // The blocking task owns the commit guard until the unlink ends, so dropping the caller's
        // future cannot let a late unlink remove a file published after it.
        async_std::task::spawn_blocking(move || {
            let _commit = commit;
            let had_pending = {
                let mut state = writer.state.lock_ignore_poison();
                state.writes.remove(&name).is_some()
            };
            match std::fs::remove_file(&cached) {
                Ok(()) => Ok(true),
                Err(error) if error.kind() == ErrorKind::NotFound => Ok(had_pending),
                Err(error) => Err(error),
            }
        })
        .await
    }

    /// Hands `data` to the background cache writer. Returns `false` when the writer does not
    /// take it, for want of room or for a key that is not a single name: the caller then makes
    /// the write with [`Self::cache_bytes`], which reports such a key.
    pub(super) fn schedule_cache_write(
        self: &Arc<Self>,
        key: &CacheKey,
        data: SharedBytes,
        remote: &str,
    ) -> bool {
        let name = key.name();
        if !is_single_cache_key(name) {
            return false;
        }
        let writer = &self.cache_writer;
        let generation = {
            let mut state = writer.state.lock_ignore_poison();
            // after the exit trim nothing is written; the same content needs one write
            if state.closed
                || (matches!(key, CacheKey::Content(_)) && state.writes.contains_key(name))
            {
                return true;
            }
            if state.pending_jobs >= MAX_PENDING_CACHE_WRITES
                || state.pending_bytes + data.len() > MAX_PENDING_CACHE_BYTES
            {
                writer.saturated_fallbacks.fetch_add(1, Ordering::Relaxed);
                debug!(
                    "no room in the background cache writer for `{remote}` ({} bytes)",
                    data.len()
                );
                return false;
            }
            state.last_generation += 1;
            state.pending_jobs += 1;
            state.pending_bytes += data.len();
            let generation = state.last_generation;
            let bytes = data.clone();
            state
                .writes
                .insert(name.to_owned(), PendingWrite { generation, bytes });
            generation
        };
        let job = PendingJob {
            writer: writer.clone(),
            key: name.to_owned(),
            generation,
            len: data.len(),
        };
        let io = self.clone();
        let remote = remote.to_owned();
        IoTaskPool::get()
            .spawn_compat(async move {
                let Ok(_permit) = job.writer.concurrency.acquire().await else {
                    return;
                };
                let state = &job.writer.state;
                if !state
                    .lock_ignore_poison()
                    .is_current(&job.key, job.generation)
                {
                    return;
                }
                let published = io
                    .publish_cache_entry(&job.key, &data, Some(job.generation))
                    .await;
                if let Err(error) = published {
                    warn!("failed to cache `{remote}`: {error}");
                }
            })
            .detach();
        true
    }

    /// Atomically publishes `data` under a native cache key, in place of the entry and of the
    /// pending background write of the key. Each writer owns its staging file. Returns `false`,
    /// with nothing written, after [`Self::trim_cache`] closed the cache.
    pub async fn cache_bytes(&self, key: &str, data: &[u8]) -> anyhow::Result<bool> {
        if self.cache_writer.state.lock_ignore_poison().closed {
            return Ok(false);
        }
        self.publish_cache_entry(key, data, None).await
    }

    /// Stages `data` and renames it over the entry of `key`. A background write passes its
    /// generation and publishes only while it is the newest write of the key. Returns whether
    /// the entry holds `data`.
    async fn publish_cache_entry(
        &self,
        key: &str,
        data: &[u8],
        generation: Option<u64>,
    ) -> anyhow::Result<bool> {
        let Some(root) = self.cache_path() else {
            return Ok(false);
        };
        if !is_single_cache_key(key) {
            anyhow::bail!("refusing to cache under `{key}`");
        }
        let writer = self.cache_writer.clone();
        let destination = root.join(key);
        let sequence = writer.next_part.fetch_add(1, Ordering::Relaxed);
        let path = root.join(format!("{key}{}{sequence}", writer.staging_tag));
        let file = async_fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .await?;
        let staging = CacheTemp {
            path,
            published: false,
        };
        // On cancellation the file handle must close before the guard removes the staging file.
        let mut file = file;
        file.write_all(data).await?;
        file.sync_all().await?;
        drop(file);
        let key = key.to_owned();
        let commit = writer.commit_lock(&key).clone().lock_owned().await;
        let published = async_std::task::spawn_blocking(move || -> std::io::Result<bool> {
            // The blocking task owns the staging file and the commit guard, so dropping the
            // caller's future cannot release the key while `rename` is queued or runs. Drop
            // order is LIFO: the trim lock, the commit guard, the staging file.
            let mut staging = staging;
            let _commit = commit;
            let _trim = writer.trim_lock.read_ignore_poison();
            let may_publish = {
                let state = writer.state.lock_ignore_poison();
                match generation {
                    Some(generation) => state.is_current(&key, generation),
                    None => !state.closed,
                }
            };
            if !may_publish {
                return Ok(false);
            }
            std::fs::rename(&staging.path, &destination)?;
            staging.published = true;
            // A direct write ends the pending background write of its key only once its own
            // bytes are in place: a failed write leaves the pending bytes and their write.
            if generation.is_none() {
                writer.state.lock_ignore_poison().writes.remove(&key);
            }
            Ok(true)
        });
        Ok(published.await?)
    }
}

struct CacheTemp {
    path: PathBuf,
    published: bool,
}

// R14 exception: removes the staging file `publish_cache_entry` created. A cancelled write is
// dropped mid-await, so this is the only code of it that still runs, on the task that held it.
impl Drop for CacheTemp {
    fn drop(&mut self) {
        if !self.published {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

#[cfg(test)]
#[path = "cache_writer_tests.rs"]
pub(crate) mod tests;
