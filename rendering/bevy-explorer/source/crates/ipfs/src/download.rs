use super::*;
use common::sync::{MutexExt, RwLockExt};
use priority_gate::{DownloadAttempts, DownloadReaders, GateClosed, Registration};
use std::sync::Mutex;
use tokio::sync::oneshot;

pub(super) struct SharedDownload {
    readers: DownloadReaders,
    result: watch::Receiver<Option<Result<SharedBytes, AssetReaderError>>>,
}

pub(super) struct SharedReader {
    _registration: Registration,
    download: Arc<SharedDownload>,
}

impl SharedReader {
    pub(super) fn result(&self) -> watch::Receiver<Option<Result<SharedBytes, AssetReaderError>>> {
        self.download.result.clone()
    }
}

pub(super) type InFlightDownloads = Mutex<InFlightMap>;

const IN_FLIGHT_PRUNE_MIN_ENTRIES: usize = 64;

/// Tracks active downloads by URL and amortizes dead weak-entry cleanup behind a high-water mark
/// so bursts of new downloads do not scan the whole map under the lock on every insertion.
pub(super) struct InFlightMap {
    entries: HashMap<String, Weak<SharedDownload>>,
    next_prune_len: usize,
}

impl Default for InFlightMap {
    fn default() -> Self {
        Self {
            entries: HashMap::default(),
            next_prune_len: IN_FLIGHT_PRUNE_MIN_ENTRIES,
        }
    }
}

impl InFlightMap {
    fn get(&self, key: &str) -> Option<&Weak<SharedDownload>> {
        self.entries.get(key)
    }

    fn insert(&mut self, key: String, value: Weak<SharedDownload>) {
        if self.entries.len() >= self.next_prune_len {
            self.entries.retain(|_, entry| entry.strong_count() > 0);
            self.next_prune_len = self
                .entries
                .len()
                .saturating_mul(2)
                .max(IN_FLIGHT_PRUNE_MIN_ENTRIES);
        }
        self.entries.insert(key, value);
    }

    fn remove_if_same(&mut self, key: &str, identity: &Weak<SharedDownload>) {
        if self
            .entries
            .get(key)
            .is_some_and(|entry| entry.ptr_eq(identity))
        {
            self.entries.remove(key);
        }
        if self.entries.len() < self.next_prune_len / 4 {
            self.next_prune_len = self
                .entries
                .len()
                .saturating_mul(2)
                .max(IN_FLIGHT_PRUNE_MIN_ENTRIES);
        }
    }

    #[cfg(test)]
    pub(super) fn len(&self) -> usize {
        self.entries.len()
    }

    #[cfg(test)]
    pub(super) fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    #[cfg(test)]
    pub(super) fn next_prune_len(&self) -> usize {
        self.next_prune_len
    }
}

/// Maximum concurrent background native disk cache writes (staging file open + `sync_all`).
#[cfg(not(target_arch = "wasm32"))]
const MAX_CONCURRENT_CACHE_WRITES: usize = 8;
/// Maximum total pending (queued + active) background native disk cache write jobs.
#[cfg(not(target_arch = "wasm32"))]
const MAX_PENDING_CACHE_WRITES: usize = 64;
/// Maximum total payload bytes retained across all pending background native disk cache writes.
/// Single payloads larger than this ceiling, or arriving when the ceiling would be exceeded,
/// skip optional disk caching so slow storage cannot accumulate unbounded memory.
#[cfg(not(target_arch = "wasm32"))]
const MAX_PENDING_CACHE_BYTES: usize = 64 * 1024 * 1024;

#[cfg(not(target_arch = "wasm32"))]
struct PendingKeyState {
    generation: u64,
    live_jobs: usize,
    bytes: Option<SharedBytes>,
    commit_lock: Arc<tokio::sync::Mutex<()>>,
}

#[cfg(not(target_arch = "wasm32"))]
#[derive(Default)]
struct PendingCacheState {
    closed: bool,
    next_generation: u64,
    pending_jobs: usize,
    pending_bytes: usize,
    keys: HashMap<String, PendingKeyState>,
}

#[cfg(not(target_arch = "wasm32"))]
struct CacheWriterInner {
    max_pending_jobs: usize,
    max_pending_bytes: usize,
    concurrency: Arc<tokio::sync::Semaphore>,
    trim_lock: std::sync::RwLock<()>,
    state: Mutex<PendingCacheState>,
    idle: tokio::sync::Notify,
    #[cfg(test)]
    before_commit_hook: Mutex<Option<BeforeCommitHook>>,
    #[cfg(test)]
    before_forget_unlink_hook: Mutex<Option<BeforeForgetUnlinkHook>>,
}

#[cfg(not(target_arch = "wasm32"))]
impl CacheWriterInner {
    fn is_current(&self, key: &str, generation: u64) -> bool {
        let state = self.state.lock_ignore_poison();
        !state.closed
            && state
                .keys
                .get(key)
                .is_some_and(|entry| entry.generation == generation && entry.bytes.is_some())
    }

    fn is_closed(&self) -> bool {
        self.state.lock_ignore_poison().closed
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
type BeforeCommitHook = Box<
    dyn Fn(
            &str,
            Option<u64>,
        ) -> Option<std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>>
        + Send,
>;

#[cfg(all(test, not(target_arch = "wasm32")))]
type BeforeForgetUnlinkHook = Box<
    dyn Fn(&Path) -> Option<std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>> + Send,
>;

#[cfg(not(target_arch = "wasm32"))]
struct CacheWriteGuard {
    inner: Arc<CacheWriterInner>,
    key: String,
    generation: u64,
    bytes: usize,
}

#[cfg(not(target_arch = "wasm32"))]
impl Drop for CacheWriteGuard {
    fn drop(&mut self) {
        let became_idle = {
            let mut state = self.inner.state.lock_ignore_poison();
            state.pending_jobs = state.pending_jobs.saturating_sub(1);
            state.pending_bytes = state.pending_bytes.saturating_sub(self.bytes);
            if let Some(entry) = state.keys.get_mut(&self.key) {
                if entry.generation == self.generation {
                    entry.bytes = None;
                }
                entry.live_jobs = entry.live_jobs.saturating_sub(1);
                if entry.live_jobs == 0 {
                    state.keys.remove(&self.key);
                }
            }
            state.pending_jobs == 0
        };
        if became_idle {
            self.inner.idle.notify_waiters();
        }
    }
}

/// Anchors a key's per-key commit lock while `forget_disk_cache` invalidates and deletes it.
#[cfg(not(target_arch = "wasm32"))]
pub(super) struct CacheKeyHandle {
    inner: Arc<CacheWriterInner>,
    key: String,
    commit_lock: Arc<tokio::sync::Mutex<()>>,
}

#[cfg(not(target_arch = "wasm32"))]
impl CacheKeyHandle {
    pub(super) async fn lock_commit_owned(&self) -> tokio::sync::OwnedMutexGuard<()> {
        self.commit_lock.clone().lock_owned().await
    }
}

#[cfg(not(target_arch = "wasm32"))]
impl Drop for CacheKeyHandle {
    fn drop(&mut self) {
        let mut state = self.inner.state.lock_ignore_poison();
        if let Some(entry) = state.keys.get_mut(&self.key) {
            entry.live_jobs = entry.live_jobs.saturating_sub(1);
            if entry.live_jobs == 0 {
                state.keys.remove(&self.key);
            }
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
enum CacheReserveOutcome {
    Accepted {
        generation: u64,
        commit_lock: Arc<tokio::sync::Mutex<()>>,
        guard: CacheWriteGuard,
    },
    AlreadyPending,
    Saturated,
    Closed,
}

/// Bounds optional background native disk cache publication in both live jobs and retained bytes,
/// exposes in-flight bytes to immediate cache reads, and serializes per-key commit and eviction
/// across the final generation check and filesystem operation without holding global locks on I/O.
#[cfg(not(target_arch = "wasm32"))]
pub(super) struct BackgroundCacheWriter {
    inner: Arc<CacheWriterInner>,
}

#[cfg(not(target_arch = "wasm32"))]
impl Default for BackgroundCacheWriter {
    fn default() -> Self {
        Self::with_limits(
            MAX_CONCURRENT_CACHE_WRITES,
            MAX_PENDING_CACHE_WRITES,
            MAX_PENDING_CACHE_BYTES,
        )
    }
}

#[cfg(not(target_arch = "wasm32"))]
impl BackgroundCacheWriter {
    pub(super) fn with_limits(
        max_concurrent: usize,
        max_pending_jobs: usize,
        max_pending_bytes: usize,
    ) -> Self {
        Self {
            inner: Arc::new(CacheWriterInner {
                max_pending_jobs,
                max_pending_bytes,
                concurrency: Arc::new(tokio::sync::Semaphore::new(max_concurrent)),
                trim_lock: std::sync::RwLock::new(()),
                state: Mutex::new(PendingCacheState::default()),
                idle: tokio::sync::Notify::new(),
                #[cfg(test)]
                before_commit_hook: Mutex::new(None),
                #[cfg(test)]
                before_forget_unlink_hook: Mutex::new(None),
            }),
        }
    }

    fn try_reserve(
        &self,
        key: String,
        data: SharedBytes,
        deduplicate: bool,
    ) -> CacheReserveOutcome {
        let len = data.len();
        let mut state = self.inner.state.lock_ignore_poison();
        if state.closed {
            return CacheReserveOutcome::Closed;
        }
        if deduplicate
            && state
                .keys
                .get(&key)
                .is_some_and(|entry| entry.bytes.is_some())
        {
            return CacheReserveOutcome::AlreadyPending;
        }
        if state.pending_jobs >= self.inner.max_pending_jobs
            || len > self.inner.max_pending_bytes
            || state.pending_bytes.saturating_add(len) > self.inner.max_pending_bytes
        {
            return CacheReserveOutcome::Saturated;
        }
        state.next_generation = state.next_generation.wrapping_add(1).max(1);
        let generation = state.next_generation;
        state.pending_jobs += 1;
        state.pending_bytes += len;
        let entry = state
            .keys
            .entry(key.clone())
            .or_insert_with(|| PendingKeyState {
                generation,
                live_jobs: 0,
                bytes: None,
                commit_lock: Arc::new(tokio::sync::Mutex::new(())),
            });
        entry.generation = generation;
        entry.live_jobs += 1;
        entry.bytes = Some(data);
        let commit_lock = entry.commit_lock.clone();
        CacheReserveOutcome::Accepted {
            generation,
            commit_lock,
            guard: CacheWriteGuard {
                inner: self.inner.clone(),
                key,
                generation,
                bytes: len,
            },
        }
    }

    fn is_current(&self, key: &str, generation: u64) -> bool {
        self.inner.is_current(key, generation)
    }

    pub(super) fn is_closed(&self) -> bool {
        self.inner.is_closed()
    }

    /// Closes cache publication, invalidates pending background writes, and acquires the exclusive
    /// trim lock so any rename already in progress completes before scanning while writes stalled
    /// in staging or `sync_all` cannot block shutdown.
    pub(super) fn close_for_trim(&self) -> std::sync::RwLockWriteGuard<'_, ()> {
        {
            let mut state = self.inner.state.lock_ignore_poison();
            state.closed = true;
            state.next_generation = state.next_generation.wrapping_add(1).max(1);
            let invalidated = state.next_generation;
            for entry in state.keys.values_mut() {
                entry.generation = invalidated;
                entry.bytes = None;
            }
            self.inner.concurrency.close();
        }
        self.inner.trim_lock.write_ignore_poison()
    }

    async fn acquire_io_permit(
        &self,
    ) -> Result<tokio::sync::OwnedSemaphorePermit, tokio::sync::AcquireError> {
        self.inner.concurrency.clone().acquire_owned().await
    }

    pub(super) fn pending_bytes(&self, key: &str) -> Option<SharedBytes> {
        self.inner
            .state
            .lock_ignore_poison()
            .keys
            .get(key)
            .and_then(|entry| entry.bytes.clone())
    }

    pub(super) fn has_pending(&self, key: &str) -> bool {
        self.inner
            .state
            .lock_ignore_poison()
            .keys
            .get(key)
            .is_some_and(|entry| entry.bytes.is_some())
    }

    /// Acquires a per-key handle whose commit lock serializes eviction against concurrent
    /// background publication for `key` without holding the global state lock during disk I/O.
    pub(super) fn begin_forget(&self, key: &str) -> CacheKeyHandle {
        let mut state = self.inner.state.lock_ignore_poison();
        let next_gen = state.next_generation;
        let entry = state
            .keys
            .entry(key.to_owned())
            .or_insert_with(|| PendingKeyState {
                generation: next_gen,
                live_jobs: 0,
                bytes: None,
                commit_lock: Arc::new(tokio::sync::Mutex::new(())),
            });
        entry.live_jobs += 1;
        CacheKeyHandle {
            inner: self.inner.clone(),
            key: key.to_owned(),
            commit_lock: entry.commit_lock.clone(),
        }
    }

    /// Invalidates any pending background write for `key` while the caller holds `key`'s commit
    /// lock. Returns whether readable pending bytes existed for `key`.
    pub(super) fn invalidate_for_forget(&self, key: &str) -> bool {
        let mut state = self.inner.state.lock_ignore_poison();
        state.next_generation = state.next_generation.wrapping_add(1).max(1);
        let invalidated = state.next_generation;
        if let Some(entry) = state.keys.get_mut(key) {
            entry.generation = invalidated;
            entry.bytes.take().is_some()
        } else {
            false
        }
    }

    /// Unlinks `cached` inside a non-cancellable background task while retaining both `handle`
    /// and the owned per-key commit guard until `std::fs::remove_file` finishes. Dropping the
    /// caller's future cannot release the commit lock early or let a late unlink remove a
    /// freshly published file for the same key.
    pub(super) async fn remove_cached_file(
        &self,
        handle: CacheKeyHandle,
        commit: tokio::sync::OwnedMutexGuard<()>,
        cached: PathBuf,
    ) -> std::io::Result<()> {
        let (done_tx, done_rx) = oneshot::channel();
        #[cfg(test)]
        let inner = self.inner.clone();
        IoTaskPool::get_or_init(bevy::tasks::TaskPool::new)
            .spawn_compat(async move {
                #[cfg(test)]
                {
                    let fut = inner
                        .before_forget_unlink_hook
                        .lock_ignore_poison()
                        .as_ref()
                        .and_then(|hook| hook(&cached));
                    if let Some(fut) = fut {
                        fut.await;
                    }
                }
                let result = async_std::task::spawn_blocking(move || {
                    // Drop order is LIFO: `commit` releases before `handle` unanchors the key.
                    let _handle = handle;
                    let _commit = commit;
                    std::fs::remove_file(&cached)
                })
                .await;
                let _ = done_tx.send(result);
            })
            .detach();
        match done_rx.await {
            Ok(result) => result,
            Err(_) => Err(std::io::Error::other("cache eviction task aborted")),
        }
    }

    #[cfg(test)]
    async fn run_before_commit_hook(&self, key: &str, generation: Option<u64>) {
        let fut = self
            .inner
            .before_commit_hook
            .lock_ignore_poison()
            .as_ref()
            .and_then(|hook| hook(key, generation));
        if let Some(fut) = fut {
            fut.await;
        }
    }

    #[cfg(test)]
    pub(super) fn set_before_commit_hook(&self, hook: Option<BeforeCommitHook>) {
        *self.inner.before_commit_hook.lock_ignore_poison() = hook;
    }

    #[cfg(test)]
    pub(super) fn set_before_forget_unlink_hook(&self, hook: Option<BeforeForgetUnlinkHook>) {
        *self.inner.before_forget_unlink_hook.lock_ignore_poison() = hook;
    }

    #[cfg(test)]
    pub(super) async fn wait_idle(&self) {
        loop {
            let notified = self.inner.idle.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.inner.state.lock_ignore_poison().pending_jobs == 0 {
                return;
            }
            notified.await;
        }
    }

    #[cfg(test)]
    pub(super) fn pending_stats(&self) -> (usize, usize) {
        let state = self.inner.state.lock_ignore_poison();
        (state.pending_jobs, state.pending_bytes)
    }

    #[cfg(test)]
    pub(super) fn concurrency_semaphore(&self) -> Arc<tokio::sync::Semaphore> {
        self.inner.concurrency.clone()
    }
}

/// How a download is attempted: its headers and body-inactivity timeouts, and how many attempts
/// it may make.
#[derive(Clone, Copy, Debug)]
pub(crate) struct FetchPolicy {
    pub(crate) headers_timeout: Duration,
    pub(crate) idle_timeout: Duration,
    pub(crate) max_attempts: u32,
}

impl FetchPolicy {
    /// Content with no other source: a slow-but-progressing transfer is never killed, only a
    /// stall (no chunk for 10s) or a dead connection, and those are retried.
    pub(crate) const CONTENT: FetchPolicy = FetchPolicy {
        headers_timeout: Duration::from_secs(30),
        idle_timeout: Duration::from_secs(10),
        max_attempts: MAX_ATTEMPTS,
    };
}

const MAX_ATTEMPTS: u32 = 4;

impl IpfsIo {
    pub(super) fn share_download(
        self: &Arc<Self>,
        key: CacheKey,
        token: u16,
        path: PathBuf,
        remote: String,
        scene: Option<String>,
    ) -> (
        SharedReader,
        Option<impl ConditionalSendFuture<Output = ()> + 'static>,
    ) {
        // a far LOD the client named is a variant: one short attempt, the scene's own meshes
        // being the fallback
        let policy = if self.is_named_far_lod(&remote) {
            crate::bevy_variants::VARIANT_FETCH
        } else {
            FetchPolicy::CONTENT
        };
        self.share_download_with(key, token, path, remote, scene, policy)
    }

    /// [`Self::share_download`] under its own timeouts and attempts. Readers that join an
    /// in-flight download share the policy it was started with.
    pub(super) fn share_download_with(
        self: &Arc<Self>,
        key: CacheKey,
        token: u16,
        path: PathBuf,
        remote: String,
        scene: Option<String>,
        policy: FetchPolicy,
    ) -> (
        SharedReader,
        Option<impl ConditionalSendFuture<Output = ()> + 'static>,
    ) {
        let mut entries = self.in_flight.lock_ignore_poison();
        if let Some(download) = entries.get(&remote).and_then(Weak::upgrade) {
            if let Some(reader) = download.readers.try_register(scene.clone()) {
                debug!("[{token:?}]: remote url: `{remote}` joining in-flight download");
                return (
                    SharedReader {
                        _registration: reader,
                        download,
                    },
                    None,
                );
            }
        }
        let (cancel, cancelled) = oneshot::channel();
        let (reader, attempts) = DownloadReaders::first(
            &self.request_slots,
            scene,
            Some(cancel),
            self.preview_request_delay(),
        );
        let (sender, result) = watch::channel(None);
        let download = Arc::new(SharedDownload {
            readers: reader.readers.clone(),
            result,
        });
        let identity = Arc::downgrade(&download);
        entries.insert(remote.clone(), identity.clone());
        drop(entries);

        let io = self.clone();
        let task = async move {
            // The last registration cancels the transport, queue wait or backoff on both executors.
            let result = tokio::select! {
                biased;
                _ = cancelled => None,
                result = io.request_metrics.measure(io.clone().download_inner(
                    token, path, remote.clone(), Some(key), attempts, policy,
                )) => Some(result),
            };
            // Another reader may already have started a new generation for the same URL.
            let mut entries = io.in_flight.lock_ignore_poison();
            entries.remove_if_same(&remote, &identity);
            drop(entries);
            if let Some(result) = result {
                sender.send_replace(Some(result));
            }
        };
        (
            SharedReader {
                _registration: reader,
                download,
            },
            Some(task),
        )
    }

    pub(super) async fn download(
        self: Arc<Self>,
        token: u16,
        path: PathBuf,
        remote: String,
        cache_key: Option<CacheKey>,
        scene: Option<String>,
    ) -> Result<SharedBytes, AssetReaderError> {
        let (_reader, attempts) = DownloadReaders::first(
            &self.request_slots,
            scene,
            None,
            self.preview_request_delay(),
        );
        self.request_metrics
            .measure(self.clone().download_inner(
                token,
                path,
                remote,
                cache_key,
                attempts,
                FetchPolicy::CONTENT,
            ))
            .await
    }

    /// Fetch unsigned content through its owner's gate queue, or the unowned queue.
    pub async fn fetch_request(
        &self,
        request: reqwest::Request,
        client: reqwest::Client,
        headers_timeout: Duration,
        idle_timeout: Duration,
        owner: Option<String>,
    ) -> Result<platform::FetchedResponse, platform::FetchError<anyhow::Error>> {
        let (_reader, attempts) = DownloadReaders::first(
            &self.request_slots,
            owner,
            None,
            self.preview_request_delay(),
        );
        self.request_metrics
            .measure(self.fetch_request_inner(
                attempts,
                request,
                &client,
                FetchPolicy {
                    headers_timeout,
                    idle_timeout,
                    max_attempts: MAX_ATTEMPTS,
                },
                None,
                async_std::task::sleep,
            ))
            .await
    }

    /// [`Self::fetch_request`] in a single attempt: for a request with a fallback of its own,
    /// where a retry would only hold a request slot the fallback could use.
    pub(crate) async fn fetch_request_once(
        &self,
        request: reqwest::Request,
        client: reqwest::Client,
        headers_timeout: Duration,
        idle_timeout: Duration,
        owner: Option<String>,
    ) -> Result<platform::FetchedResponse, platform::FetchError<anyhow::Error>> {
        let (_reader, attempts) = DownloadReaders::first(
            &self.request_slots,
            owner,
            None,
            self.preview_request_delay(),
        );
        self.request_metrics
            .measure(self.fetch_request_inner(
                attempts,
                request,
                &client,
                FetchPolicy {
                    headers_timeout,
                    idle_timeout,
                    max_attempts: 1,
                },
                None,
                async_std::task::sleep,
            ))
            .await
    }

    /// A retry competes with every other waiting download, even for an immediate timeout retry.
    async fn fetch_request_inner<F: std::future::Future<Output = ()>>(
        &self,
        mut attempts: DownloadAttempts,
        request: reqwest::Request,
        client: &reqwest::Client,
        policy: FetchPolicy,
        mut timing: Option<&mut DownloadTiming>,
        retry_wait: impl Fn(Duration) -> F,
    ) -> Result<platform::FetchedResponse, platform::FetchError<anyhow::Error>> {
        let is_get = request.method() == reqwest::Method::GET;
        let max = policy.max_attempts.max(1);
        let mut original = Some(request);
        for attempt in 1..=max {
            // Keep a replayable GET for the next attempt. Consume every other request once.
            let request = original
                .as_ref()
                .filter(|_| is_get && attempt < max)
                .and_then(reqwest::Request::try_clone)
                .or_else(|| original.take())
                .expect("request is replayable or this is its only attempt");
            let permit = attempts
                .acquire()
                .await
                .map_err(|e| platform::FetchError::Send(anyhow!(e)))?;
            let mut observe = timing.as_deref_mut().map(DownloadTiming::begin_attempt);
            let result = platform::http::fetch_with_permit(
                permit,
                request,
                |request| {
                    add_saturating(&self.request_metrics.attempts, 1);
                    if attempt > 1 {
                        add_saturating(&self.request_metrics.retries, 1);
                    }
                    async { client.execute(request).await.map_err(anyhow::Error::from) }
                },
                policy.headers_timeout,
                policy.idle_timeout,
                |bytes| {
                    add_saturating(&self.request_metrics.bytes, bytes as u64);
                    if let Some(observe) = &mut observe {
                        observe(bytes);
                    }
                },
            )
            .await;
            let retry = match &result {
                Err(platform::FetchError::Status(status, headers)) => {
                    add_saturating(&self.request_metrics.status_failures, 1);
                    server_retry_delay(*status, headers)
                        .filter(|delay| *delay <= platform::http::MAX_RETRY_AFTER)
                        // A host that is briefly unavailable (a gateway error, or GitHub Pages'
                        // 503 under load) answers the same request a moment later and says
                        // nothing usable about when: wait a little longer each time, then ask.
                        .or_else(|| {
                            matches!(status.as_u16(), 502..=504)
                                .then(|| Duration::from_millis(500 * u64::from(attempt)))
                        })
                }
                Err(platform::FetchError::Headers | platform::FetchError::Stalled) => {
                    Some(Duration::ZERO)
                }
                Err(platform::FetchError::Send(e))
                    if e.downcast_ref::<reqwest::Error>()
                        .is_some_and(reqwest::Error::is_timeout) =>
                {
                    Some(Duration::ZERO)
                }
                _ => None,
            };
            if let (Some(request), Some(delay)) = (&original, retry) {
                let url = request.url();
                match &result {
                    Err(platform::FetchError::Status(status, _)) => warn!(
                        "content request to `{url}` returned {status}, retrying in {delay:?} (attempt {attempt}/{max})"
                    ),
                    Err(platform::FetchError::Stalled) => warn!(
                        "body from `{url}` stalled, retrying in {delay:?} (attempt {attempt}/{max})"
                    ),
                    _ => warn!("request to `{url}` timed out, retrying in {delay:?} (attempt {attempt}/{max})"),
                }
                if !delay.is_zero() {
                    retry_wait(delay).await;
                }
                continue;
            }
            return result;
        }
        unreachable!()
    }

    async fn download_inner(
        self: Arc<Self>,
        token: u16,
        path: PathBuf,
        remote: String,
        cache_key: Option<CacheKey>,
        attempts: DownloadAttempts,
        policy: FetchPolicy,
    ) -> Result<SharedBytes, AssetReaderError> {
        let start = web_time::Instant::now();
        let ipfs_io_read_state = IpfsIoReadState {
            #[cfg(feature = "ipfs_debug")]
            sender: &self.debug_overlay_sender,
            path: Cow::Owned(path),
            #[cfg(feature = "ipfs_debug")]
            start,
        };

        debug!("[{token:?}]: remote url: `{remote}` awaiting a request slot");
        // a request slot, granted nearest scene first
        let _deferred_in_flight = DeferredDropper::new(&IPFS_IN_FLIGHT);
        let mut no_cache = false;
        let client = &self.client;
        let request = client.get(&remote);
        #[cfg(target_arch = "wasm32")]
        let request = if skips_browser_cache(cache_key.as_ref()) {
            request.fetch_cache_reload()
        } else {
            request
        };

        let request = ipfs_io_read_state.send_failure(request.build().map_err(|e| {
            AssetReaderError::Io(Arc::new(std::io::Error::other(format!("[{token:?}]: {e}"))))
        }))?;

        // Headers-phase timeout + body inactivity timeout; the total transfer
        // time is unbounded, so a slow-but-progressing download is never
        // killed — only a stall or a dead connection trips.
        let mut timing = DownloadTiming::default();
        let fetched = match self
            .fetch_request_inner(
                attempts,
                request,
                client,
                policy,
                Some(&mut timing),
                async_std::task::sleep,
            )
            .await
        {
            Ok(fetched) => fetched,
            Err(e) => {
                if matches!(&e, platform::FetchError::Send(e) if e.is::<GateClosed>()) {
                    return Err(AssetReaderError::Io(Arc::new(std::io::Error::new(
                        ErrorKind::Interrupted,
                        GateClosed,
                    ))));
                }
                #[cfg(not(target_arch = "wasm32"))]
                if matches!(&e, platform::FetchError::Send(e) if e.downcast_ref::<reqwest::Error>().is_some_and(reqwest::Error::is_connect))
                {
                    self.request_metrics
                        .downloads
                        .lock_ignore_poison()
                        .connect_failed += 1;
                }
                self.far_lod_fetched(
                    &remote,
                    Err(match &e {
                        platform::FetchError::Status(status, _) => Some(*status),
                        _ => None,
                    }),
                );
                // a catalyst only activates an entity once it holds all of its files, so a server
                // that says a content hash's url is wrong says so for the rest of the session;
                // preview always asks again
                let session = match (&e, &cache_key) {
                    (platform::FetchError::Status(status, _), Some(CacheKey::Content(_)))
                        if !self.is_preview && failed_remotes::is_definitive(*status) =>
                    {
                        Some(*status)
                    }
                    _ => None,
                };
                let detail = match e {
                    platform::FetchError::Headers => "timed out awaiting headers".to_owned(),
                    platform::FetchError::Stalled => {
                        format!("stalled (no data for {}s)", policy.idle_timeout.as_secs())
                    }
                    platform::FetchError::Send(e) => format!("server responded `{e}`"),
                    platform::FetchError::Status(s, _) => {
                        format!("server responded with status {s}")
                    }
                    platform::FetchError::Body(e) => format!("body stream error: {e}"),
                };
                self.failed_remotes.lock_ignore_poison().record(
                    remote.clone(),
                    session,
                    Instant::now(),
                );
                return ipfs_io_read_state.send_failure(Err(AssetReaderError::Io(Arc::new(
                    std::io::Error::other(format!(
                        "[{token:?}] failed to retrieve `{remote}`: {detail}"
                    )),
                ))));
            }
        };

        if let Some(cache_control) = fetched.headers.get("cache-control") {
            if cache_control
                .to_str()
                .unwrap_or_default()
                .contains("no-store")
            {
                no_cache = true;
            }
        }

        if let Some(start) = timing.started {
            self.request_metrics
                .downloads
                .lock_ignore_poison()
                .download(fetched.body.len(), start.elapsed(), timing.first_byte);
        }
        let data = SharedBytes(Arc::new(fetched.body));

        // The starting read's key determines the check for every reader sharing the download.
        // A cached content hash answers for every server, so only verified bytes belong under it.
        let verified = match &cache_key {
            Some(CacheKey::Content(hash)) => match content_hash::check_content_hash(hash, &data) {
                content_hash::Check::Matches => true,
                content_hash::Check::Differs => {
                    let message = format!(
                        "[{token:?}] `{remote}` ({} bytes) does not hash to `{hash}`",
                        data.len()
                    );
                    warn!("{message}");
                    self.failed_remotes.lock_ignore_poison().record(
                        remote.clone(),
                        None,
                        Instant::now(),
                    );
                    return ipfs_io_read_state.send_failure(Err(AssetReaderError::Io(Arc::new(
                        std::io::Error::other(message),
                    ))));
                }
                content_hash::Check::Unknown => {
                    warn!("`{remote}` is named `{hash}`, which is not a content hash this client checks: not caching it");
                    false
                }
            },
            _ => true,
        };

        // fill the web cache, which callers read before they download: content under its hash,
        // for every server, once checked; a url under its own key
        #[cfg(target_arch = "wasm32")]
        {
            let kept = match &cache_key {
                Some(CacheKey::Content(hash)) if verified => {
                    web_cache::share(&remote, hash, &data).await
                }
                Some(CacheKey::Url(_)) if !no_cache => web_cache::keep(&remote, &data).await,
                _ => Ok(()),
            };
            if let Err(e) = kept {
                warn!("failed to cache `{remote}`: {e:?}");
            }
        }

        #[cfg(not(target_arch = "wasm32"))]
        if let Some(key) = cache_key
            .as_ref()
            .filter(|_| !no_cache && self.cache_path().is_some())
        {
            if verified {
                self.schedule_cache_write(key, data.clone(), &remote);
            }
        }

        debug!("[{token:?}]: completed remote url: `{remote}`");
        self.far_lod_fetched(&remote, Ok(()));
        self.failed_remotes.lock_ignore_poison().forget(&remote);
        ipfs_io_read_state.send_success(data.len());
        Ok(data)
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn schedule_cache_write(self: &Arc<Self>, key: &CacheKey, data: SharedBytes, remote: &str) {
        let key_name = key.name().to_owned();
        let deduplicate = matches!(key, CacheKey::Content(_));
        let (generation, commit_lock, guard) = match self.cache_writer.try_reserve(
            key_name.clone(),
            data.clone(),
            deduplicate,
        ) {
            CacheReserveOutcome::Accepted {
                generation,
                commit_lock,
                guard,
            } => (generation, commit_lock, guard),
            CacheReserveOutcome::AlreadyPending | CacheReserveOutcome::Closed => return,
            CacheReserveOutcome::Saturated => {
                warn!(
                        "skipping background cache write for `{remote}` ({} bytes): pending cache write budget saturated",
                        data.len()
                    );
                return;
            }
        };
        let io = self.clone();
        let remote = remote.to_owned();
        IoTaskPool::get_or_init(bevy::tasks::TaskPool::new)
            .spawn_compat(async move {
                let _guard = guard;
                if !io.cache_writer.is_current(&key_name, generation) {
                    return;
                }
                let Ok(_permit) = io.cache_writer.acquire_io_permit().await else {
                    return;
                };
                if !io.cache_writer.is_current(&key_name, generation) {
                    return;
                }
                if let Err(error) = io
                    .cache_bytes_with_commit(&key_name, &data, Some((&commit_lock, generation)))
                    .await
                {
                    warn!("failed to cache `{remote}`: {error}");
                }
            })
            .detach();
    }

    #[cfg(all(test, not(target_arch = "wasm32")))]
    pub(crate) async fn flush_cache_writes(&self) {
        self.cache_writer.wait_idle().await;
    }

    /// Atomically publish bytes under a native cache key. Each writer owns its staging file.
    pub async fn cache_bytes(&self, key: &str, data: &[u8]) -> anyhow::Result<()> {
        self.cache_bytes_with_commit(key, data, None).await
    }

    async fn cache_bytes_with_commit(
        &self,
        key: &str,
        data: &[u8],
        #[cfg_attr(target_arch = "wasm32", allow(unused_variables))] commit: Option<(
            &tokio::sync::Mutex<()>,
            u64,
        )>,
    ) -> anyhow::Result<()> {
        #[cfg(not(target_arch = "wasm32"))]
        if commit.is_none() && self.cache_writer.is_closed() {
            return Ok(());
        }
        let Some(root) = self.cache_path() else {
            return Ok(());
        };
        let Some(destination) = root.join_relative(key) else {
            anyhow::bail!("refusing to cache under `{key}`");
        };
        let pid = std::process::id();
        let (path, file) = loop {
            let sequence = self.next_cache_part.fetch_add(1, Ordering::Relaxed);
            let Some(path) = root.join_relative(format!("{key}.part-{pid}-{sequence}")) else {
                anyhow::bail!("refusing to cache under `{key}`");
            };
            match async_fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
                .await
            {
                Ok(file) => break (path, file),
                Err(error) if error.kind() == ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(error.into()),
            }
        };
        #[cfg_attr(not(target_arch = "wasm32"), allow(unused_mut))]
        let mut staging = CacheTemp {
            path,
            published: false,
        };
        // On cancellation the file handle must close before the guard removes the staging file.
        let mut file = file;
        file.write_all(data).await?;
        file.sync_all().await?;
        drop(file);
        #[cfg(not(target_arch = "wasm32"))]
        {
            let (commit_guard, generation) = if let Some((commit_lock, generation)) = commit {
                #[cfg(test)]
                self.cache_writer
                    .run_before_commit_hook(key, Some(generation))
                    .await;
                let guard = commit_lock.lock().await;
                (Some(guard), Some(generation))
            } else {
                #[cfg(test)]
                self.cache_writer.run_before_commit_hook(key, None).await;
                (None, None)
            };
            let _commit_guard = commit_guard;
            let key = key.to_owned();
            let writer = self.cache_writer.inner.clone();
            async_std::task::spawn_blocking(move || -> std::io::Result<()> {
                let mut staging = staging;
                {
                    let _trim_read = writer.trim_lock.read_ignore_poison();
                    let may_publish = match generation {
                        Some(generation) => writer.is_current(&key, generation),
                        None => !writer.is_closed(),
                    };
                    if may_publish {
                        std::fs::rename(&staging.path, &destination)?;
                        staging.published = true;
                    }
                }
                Ok(())
            })
            .await?;
        }
        #[cfg(target_arch = "wasm32")]
        {
            async_fs::rename(&staging.path, destination).await?;
            staging.published = true;
        }
        Ok(())
    }
}

struct CacheTemp {
    path: PathBuf,
    published: bool,
}

impl Drop for CacheTemp {
    fn drop(&mut self) {
        if !self.published {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

#[derive(Default)]
pub(super) struct RequestMetrics {
    pub(super) downloads: Mutex<request_metrics::DownloadStats>,
    pub(super) attempts: AtomicU64,
    pub(super) bytes: AtomicU64,
    pub(super) duration_ms: AtomicU64,
    pub(super) retries: AtomicU64,
    pub(super) status_failures: AtomicU64,
    pub(super) cancelled: AtomicU64,
}

fn add_saturating(counter: &AtomicU64, value: u64) {
    counter.update(Ordering::Relaxed, Ordering::Relaxed, |old| {
        old.saturating_add(value)
    });
}

/// The transfer starts at the first grant. First-byte latency belongs to the successful attempt.
#[derive(Default)]
struct DownloadTiming {
    started: Option<Instant>,
    first_byte: Option<Duration>,
}

impl DownloadTiming {
    fn begin_attempt(&mut self) -> impl FnMut(usize) + '_ {
        let now = Instant::now();
        self.started.get_or_insert(now);
        self.first_byte = None;
        move |bytes| {
            if bytes > 0 && self.first_byte.is_none() {
                self.first_byte = Some(now.elapsed());
            }
        }
    }
}

struct RequestMeasurement<'a> {
    metrics: &'a RequestMetrics,
    started: Instant,
    completed: bool,
}
impl Drop for RequestMeasurement<'_> {
    fn drop(&mut self) {
        add_saturating(
            &self.metrics.duration_ms,
            self.started.elapsed().as_millis().min(u64::MAX as u128) as u64,
        );
        if !self.completed {
            add_saturating(&self.metrics.cancelled, 1);
        }
    }
}

impl RequestMetrics {
    pub(super) fn counters(&self) -> [(DiagnosticPath, &AtomicU64); 6] {
        [
            (
                const { DiagnosticPath::const_new("IPFS_REQUEST_ATTEMPTS") },
                &self.attempts,
            ),
            (
                const { DiagnosticPath::const_new("IPFS_REQUEST_BYTES") },
                &self.bytes,
            ),
            (
                const { DiagnosticPath::const_new("IPFS_REQUEST_DURATION_MS") },
                &self.duration_ms,
            ),
            (
                const { DiagnosticPath::const_new("IPFS_REQUEST_RETRIES") },
                &self.retries,
            ),
            (
                const { DiagnosticPath::const_new("IPFS_REQUEST_STATUS_FAILURES") },
                &self.status_failures,
            ),
            (
                const { DiagnosticPath::const_new("IPFS_REQUEST_CANCELLED") },
                &self.cancelled,
            ),
        ]
    }

    pub(super) async fn measure<T>(&self, operation: impl std::future::Future<Output = T>) -> T {
        let mut measurement = RequestMeasurement {
            metrics: self,
            started: Instant::now(),
            completed: false,
        };
        let result = operation.await;
        measurement.completed = true;
        result
    }
}

/// A stopgap for a defect of the profile image host, to remove once that host is fixed
/// (decentraland/dcl-one#3483): whether the browser's own cache is left out of a download (the
/// request is sent with the `reload` cache mode).
///
/// `profile-images.decentraland.org` redirects a face to a bucket that sends its CORS headers
/// only to a request with an `Origin`, and `Vary: Origin` on no other answer. The page shows the
/// player's own face in an `<img>`, a request without an `Origin`, so the browser holds a copy
/// without the headers and answers the engine's request with it: that request fails. The browser
/// is right to reuse the copy; the server owes the `Vary`.
///
/// Only a url download is sent this way. One named by a content hash, and one with no cache key
/// (preview content, an inline entity's files), keep the browser's cache.
#[cfg(any(target_arch = "wasm32", test))]
fn skips_browser_cache(cache_key: Option<&CacheKey>) -> bool {
    matches!(cache_key, Some(CacheKey::Url(_)))
}

#[cfg(all(test, not(target_arch = "wasm32")))]
#[path = "download_tests.rs"]
mod tests;
