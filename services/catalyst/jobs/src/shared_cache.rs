//! Local caches use the existing job-wakes listener. Eager observers share
//! one recovery SELECT per pool and period. Lazy caches check on request.
//! Observations are hints: only a domain reader can install a new snapshot.
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use futures::FutureExt;
use parking_lot::Mutex;
use sqlx::postgres::PgRow;
use sqlx::{Decode, PgPool, Postgres, QueryBuilder, Row, Type};
use tokio::sync::watch;
use tokio::time::{Instant, MissedTickBehavior};

use crate::{JobReport, JobState, Jobs, catch_panic, instrumentation::PeriodicJob};

pub const RECOVERY: Duration = Duration::from_secs(5);
const PROBE_TIMEOUT: Duration = Duration::from_millis(500);
const SIGNAL_GAP: Duration = Duration::from_secs(1);

const MAX_ACTIVE_SENDS: usize = 4;
static SEND_SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(MAX_ACTIVE_SENDS);
// A task owns its entry. Dropping a runtime must not keep its database pool alive.
static SENDERS: Mutex<Vec<std::sync::Weak<HintSender>>> = Mutex::new(Vec::new());

struct HintSender {
    pool: PgPool,
    topic: &'static str,
    pending: std::sync::atomic::AtomicBool,
}

/// One sender per pool and static topic. Commits during a send request one
/// more pass. Each pass rejoins the semaphore's FIFO queue so a burst on one
/// topic cannot take all the slots or discard another topic's wake.
pub fn hint(pool: &PgPool, topic: &'static str) {
    let mut senders = SENDERS.lock();
    senders.retain(|sender| sender.strong_count() > 0);
    if let Some(sender) = senders
        .iter()
        .filter_map(std::sync::Weak::upgrade)
        .find(|sender| sender.topic == topic && std::ptr::eq(sender.pool.options(), pool.options()))
    {
        sender
            .pending
            .store(true, std::sync::atomic::Ordering::Relaxed);
        return;
    }
    let sender = Arc::new(HintSender {
        pool: pool.clone(),
        topic,
        pending: std::sync::atomic::AtomicBool::new(false),
    });
    senders.push(Arc::downgrade(&sender));
    drop(senders);
    tokio::spawn(sender.run());
}

impl HintSender {
    async fn run(self: Arc<Self>) {
        loop {
            let _slot = SEND_SLOTS.acquire().await.expect("send slots stay open");
            // Commits queued before dispatch are covered by this send.
            self.pending
                .store(false, std::sync::atomic::Ordering::Relaxed);
            crate::notify(&self.pool, self.topic).await;
            // Checking for more work and retiring must be atomic with hint().
            let mut senders = SENDERS.lock();
            if !self.pending.load(std::sync::atomic::Ordering::Relaxed) {
                senders.retain(|sender| !std::ptr::eq(sender.as_ptr(), Arc::as_ptr(&self)));
                return;
            }
        }
    }
}

/// The probe can only skip a read. A signal, absent marker or mismatch
/// always checks the domain's current value before anything is installed.
pub async fn refresh_if_changed(
    observed: Option<i64>,
    current: &std::sync::atomic::AtomicI64,
    refresh: impl Future<Output = anyhow::Result<()>>,
) -> anyhow::Result<()> {
    if observed == Some(current.load(std::sync::atomic::Ordering::Acquire)) {
        return Ok(());
    }
    refresh.await
}

/// Preserve the existing worker series when moving a refresh onto demand.
pub async fn measured_refresh(
    name: &'static str,
    deadline: Duration,
    work: impl Future<Output = anyhow::Result<()>>,
) -> anyhow::Result<()> {
    let metrics = PeriodicJob::new(name);
    let pass = metrics.begin();
    let start = Instant::now();
    let result = catch_panic(tokio::time::timeout(deadline, work)).await;
    pass.finish(
        match &result {
            Ok(Ok(Ok(()))) => "success",
            Ok(Ok(Err(e))) if e.is::<tokio::time::error::Elapsed>() => "timeout",
            Ok(Ok(Err(_))) => "error",
            Ok(Err(_)) => "timeout",
            Err(_) => "panic",
        },
        start.elapsed(),
    );
    result.map_err(anyhow::Error::msg)??
}

/// A display cache which only checks its source when requested. The listener
/// stores one pending permit per topic, including after a reconnect.
#[derive(Default)]
pub struct LazyRevision {
    generation: AtomicU64,
    source: OnceLock<LazySource>,
}

struct LazySource {
    pool: PgPool,
    topic: &'static str,
    expression: &'static str,
    signal: Arc<tokio::sync::Notify>,
    checked: tokio::sync::Mutex<Option<Check>>,
    metrics: PeriodicJob,
}

struct Check {
    revision: Option<i64>,
    recover_at: Instant,
    next_signal: Instant,
}

impl LazyRevision {
    /// Register once during startup. The owning domain supplies a static
    /// scalar SQL expression, just as for an eager cache. Repeating the same
    /// registration is safe. A different source or job registry is a startup
    /// error because the signal remains bound to its original listener.
    pub fn watch(&self, jobs: &Jobs, pool: &PgPool, topic: &'static str, expression: &'static str) {
        let source = self.source.get_or_init(|| LazySource {
            pool: pool.clone(),
            topic,
            expression,
            signal: jobs.lazy_signal(topic),
            checked: Default::default(),
            metrics: PeriodicJob::new(&format!("lazy-cache-probe-{topic}")),
        });
        assert!(
            source.topic == topic
                && source.expression == expression
                && std::ptr::eq(source.pool.options(), pool.options())
                && jobs.owns_cache_signal(topic, &source.signal),
            "a display cache must have one revision source"
        );
    }

    /// Tag each fill before reading the data. A later check can invalidate
    /// that generation while the fill is still in flight.
    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::Acquire)
    }

    /// A current, unexpired value can be served while another request checks
    /// the marker. Cold readers wait for that check before starting a fill.
    /// Only contention calls `current`. A `None` result means the check is
    /// complete or unnecessary. Look up the current generation in the cache
    /// again before filling, even when the callback returned no entry.
    pub async fn check_or_hit<T>(&self, current: impl FnOnce(u64) -> Option<T>) -> Option<T> {
        let source = self.source.get()?;
        let mut checked = match source.checked.try_lock() {
            Ok(guard) => guard,
            Err(_) => {
                let generation = self.generation();
                if let Some(hit) = current(generation)
                    && generation == self.generation()
                {
                    return Some(hit);
                }
                source.checked.lock().await
            }
        };
        let start = Instant::now();
        let early = checked.as_ref().is_some_and(|last| start < last.recover_at);
        // Keep the pending permit through bursts. Only consecutive early
        // checks are spaced out. A cold read starts no cooldown.
        if early
            && checked
                .as_ref()
                .is_some_and(|last| start < last.next_signal)
        {
            return None;
        }
        let signalled = source.signal.notified().now_or_never().is_some();
        if early && !signalled {
            return None;
        }
        // Mark the check due before the await. If this request is cancelled
        // after consuming a signal, the next caller retries against the same
        // installed marker. A cold cache already has a check due.
        let previous = checked.as_mut().and_then(|last| {
            last.recover_at = start;
            last.revision
        });
        let mut query = probe_query();
        query.push(source.expression);
        let pass = source.metrics.begin();
        let result = probe(&source.pool, query)
            .await
            .and_then(|row| row.try_get::<i64, _>(0));
        pass.finish(probe_outcome(&result), start.elapsed());
        let revision = match result {
            Ok(revision) => Some(revision),
            Err(error) => {
                // Don't invalidate every page against the same exhausted pool.
                // Retry even without a new signal, bounded to once per second.
                let retry_at = Instant::now() + SIGNAL_GAP;
                *checked = Some(Check {
                    revision: previous,
                    recover_at: retry_at,
                    next_signal: retry_at,
                });
                tracing::warn!(topic = source.topic, %error, "revision unavailable, retaining display cache");
                return None;
            }
        };
        if previous != revision {
            self.generation.fetch_add(1, Ordering::AcqRel);
        }
        *checked = Some(Check {
            revision,
            recover_at: start + RECOVERY,
            next_signal: if early {
                Instant::now() + SIGNAL_GAP
            } else {
                start
            },
        });
        None
    }

    /// Wait for a pending check when no cached value is available.
    pub async fn check(&self) {
        self.check_or_hit(|_| None::<()>).await;
    }
}

#[derive(Default)]
pub(super) struct Caches {
    batches: Vec<Batch>,
    reports: Vec<Arc<Mutex<JobReport>>>,
}

// Also cover observers dropped before their first poll or when job-wakes exits.
pub(super) struct ReaderLifetime {
    name: &'static str,
    metrics: PeriodicJob,
    report: Arc<Mutex<JobReport>>,
    cancel: tokio_util::sync::CancellationToken,
}

impl ReaderLifetime {
    pub(super) async fn run(&self, refresh: impl Future<Output = anyhow::Result<Option<String>>>) {
        self.report.lock().progress = Some("running".to_owned());
        let start = Instant::now();
        let pass = self.metrics.begin();
        let result = catch_panic(refresh).await;
        let (outcome, error, detail) = match result {
            Ok(Ok(detail)) => ("success", None, detail),
            Ok(Err(error)) => ("error", Some(format!("{error:#}")), None),
            Err(error) => ("panic", Some(error), None),
        };
        pass.finish(outcome, start.elapsed());
        let mut state = self.report.lock();
        if let Some(message) = &error
            && state.last_error.as_ref() != Some(message)
        {
            tracing::warn!(name = self.name, %message, "observer pass failed");
        }
        state.passes += 1;
        state.last_error = error;
        let status = if outcome == "success" { "ok" } else { outcome };
        let suffix = detail.map(|s| format!(": {s}")).unwrap_or_default();
        state.progress = Some(format!(
            "pass {} {status} in {} ms{suffix}",
            state.passes,
            start.elapsed().as_millis()
        ));
    }
}

impl Drop for ReaderLifetime {
    fn drop(&mut self) {
        let mut report = self.report.lock();
        if self.cancel.is_cancelled() {
            report.state = JobState::Finished;
        } else {
            report.state = JobState::Failed;
            report.last_error = Some("cache observer stopped unexpectedly".to_owned());
        }
    }
}

struct Batch {
    pool: PgPool,
    every: Duration,
    expressions: Arc<Mutex<Vec<&'static str>>>,
    latest: watch::Receiver<Option<Arc<PgRow>>>,
}

impl Batch {
    fn start(
        jobs: &Jobs,
        pool: PgPool,
        every: Duration,
        first: &'static str,
        ordinal: usize,
    ) -> Self {
        let expressions = Arc::new(Mutex::new(vec![first]));
        let (updates, latest) = watch::channel(None);
        let start = if jobs.first_pass_now() {
            Instant::now()
        } else {
            Instant::now() + every
        };
        let mut ticks = tokio::time::interval_at(start, every);
        ticks.set_missed_tick_behavior(MissedTickBehavior::Skip);
        let batch = Self {
            pool: pool.clone(),
            every,
            expressions: expressions.clone(),
            latest,
        };
        let cancel = jobs.root_token();
        jobs.observe("shared-cache", async move {
            let worker = if ordinal == 1 {
                "shared-cache-probe".to_owned()
            } else {
                format!("shared-cache-probe-{ordinal}")
            };
            let metrics = PeriodicJob::new(&worker);
            let mut failed = false;
            loop {
                tokio::select! {
                    biased;
                    _ = cancel.cancelled() => break,
                    _ = ticks.tick() => {}
                }
                let start = Instant::now();
                let pass = metrics.begin();
                let result = catch_panic(async {
                    let mut query = probe_query();
                    {
                        let mut columns = query.separated(", ");
                        for &expression in expressions.lock().iter() {
                            columns.push(expression);
                        }
                    }
                    probe(&pool, query).await
                })
                .await
                .unwrap_or_else(|message| Err(sqlx::Error::Protocol(format!("cache probe panicked: {message}"))));
                pass.finish(probe_outcome(&result), start.elapsed());
                if let Err(error) = &result
                    && !failed
                {
                    tracing::warn!(%worker, %error, "shared cache probe failed, using independent reads");
                }
                failed = result.is_err();
                // A slow reader sees the latest observation when it finishes.
                if updates.send(result.ok().map(Arc::new)).is_err() {
                    break;
                }
                if failed {
                    crate::instrumentation::cache_fallback();
                }
            }
        });
        batch
    }
}

fn probe_outcome<T>(result: &sqlx::Result<T>) -> &'static str {
    match result {
        Ok(_) => "success",
        Err(sqlx::Error::PoolTimedOut) => "timeout",
        // PostgreSQL uses query_canceled when the statement deadline expires.
        Err(sqlx::Error::Database(error)) if error.code().as_deref() == Some("57014") => "timeout",
        Err(_) => "error",
    }
}

fn probe_query() -> QueryBuilder<Postgres> {
    QueryBuilder::new(
        "SELECT set_config('statement_timeout', CASE
             WHEN current_setting('statement_timeout')::interval = interval '0' THEN '400ms'
             ELSE LEAST(EXTRACT(EPOCH FROM current_setting('statement_timeout')::interval)*1000,400)::bigint::text || 'ms'
         END,true); SELECT "
    )
}

async fn probe(pool: &PgPool, query: QueryBuilder<Postgres>) -> sqlx::Result<PgRow> {
    let deadline = Instant::now() + PROBE_TIMEOUT;
    let mut conn = tokio::time::timeout_at(deadline, pool.acquire())
        .await
        .map_err(|_| sqlx::Error::PoolTimedOut)??;
    // A single simple-query message uses one implicit transaction. PostgreSQL
    // applies the local timeout to the following SELECT, even while it waits
    // for relation locks. Consume both results so the setting resets before reuse.
    let read = sqlx::raw_sql(query.into_sql()).fetch_all(&mut *conn);
    match tokio::time::timeout_at(deadline, read).await {
        Ok(result) => result?.pop().ok_or(sqlx::Error::RowNotFound),
        Err(_) => {
            // A blocked combined statement must not retain the only connection
            // while the independent readers are trying to recover.
            conn.close_on_drop();
            Err(sqlx::Error::PoolTimedOut)
        }
    }
}

impl Jobs {
    /// Register a static scalar SQL expression and the topic sent after commit.
    /// None asks the reader to check its own source after a signal or failed probe.
    /// A matching marker can skip that read. Never install the marker itself.
    pub fn watch_cache<T, F, Fut>(
        &self,
        pool: &PgPool,
        name: &'static str,
        expression: &'static str,
        every: Duration,
        mut refresh: F,
    ) where
        T: for<'r> Decode<'r, Postgres> + Type<Postgres> + Send + 'static,
        F: FnMut(Option<T>) -> Fut + Send + 'static,
        Fut: Future<Output = anyhow::Result<()>> + Send + 'static,
    {
        self.watch_cache_with_progress(pool, name, expression, every, move |observed| {
            let pass = refresh(observed);
            async move { pass.await.map(|()| None) }
        });
    }

    /// Permit a domain to retain its operator-facing progress detail.
    pub fn watch_cache_with_progress<T, F, Fut>(
        &self,
        pool: &PgPool,
        name: &'static str,
        expression: &'static str,
        every: Duration,
        mut refresh: F,
    ) where
        T: for<'r> Decode<'r, Postgres> + Type<Postgres> + Send + 'static,
        F: FnMut(Option<T>) -> Fut + Send + 'static,
        Fut: Future<Output = anyhow::Result<Option<String>>> + Send + 'static,
    {
        let signal = self.cache_signal(name);
        let cancel = self.root_token();
        let lifetime = self.reader_report(name);
        let mut caches = self.caches.lock();
        // Clones of the same pool share their options by reference. Separate
        // pools can have different databases, permissions or search paths.
        let (index, mut latest) = if let Some(batch) = caches
            .batches
            .iter()
            .find(|b| b.every == every && std::ptr::eq(b.pool.options(), pool.options()))
        {
            let mut columns = batch.expressions.lock();
            columns.push(expression);
            (columns.len() - 1, batch.latest.clone())
        } else {
            let batch = Batch::start(
                self,
                pool.clone(),
                every,
                expression,
                caches.batches.len() + 1,
            );
            let latest = batch.latest.clone();
            caches.batches.push(batch);
            (0, latest)
        };
        drop(caches);
        self.observe(name, async move {
            let mut warned_decode = false;
            let mut next_signal = Instant::now();
            loop {
                // Bound bursts without pushing back the recovery deadline.
                let hint = tokio::select! {
                    biased;
                    _ = cancel.cancelled() => break,
                    result = latest.changed() => {
                        if result.is_err() { break; }
                        latest.borrow_and_update().clone()
                    }
                    _ = async {
                        tokio::time::sleep_until(next_signal).await;
                        signal.notified().await;
                    } => {
                        let _ = signal.notified().now_or_never();
                        None
                    }
                };
                lifetime.run(async {
                    let marker = hint.as_ref().and_then(|row| match row.try_get::<T, _>(index) {
                        Ok(marker) => Some(marker),
                        Err(error) => {
                            if !warned_decode {
                                tracing::warn!(name, %error, "cache marker decode failed, using independent read");
                                warned_decode = true;
                            }
                            None
                        }
                    });
                    refresh(marker).await
                }).await;
                next_signal = Instant::now() + SIGNAL_GAP;
            }
        });
    }

    pub(super) fn reader_report(&self, name: &'static str) -> ReaderLifetime {
        let report = Arc::new(Mutex::new(JobReport {
            name: name.to_owned(),
            state: JobState::Running,
            started_at: std::time::Instant::now(),
            progress: None,
            last_error: None,
            passes: 0,
            fleet_wide: false,
        }));
        self.caches.lock().reports.push(report.clone());
        ReaderLifetime {
            name,
            metrics: PeriodicJob::new(name),
            report,
            cancel: self.root_token(),
        }
    }

    /// Keep each cache visible to operators separately from the listener task.
    pub fn cache_reports(&self) -> Vec<JobReport> {
        self.caches
            .lock()
            .reports
            .iter()
            .map(|r| r.lock().clone())
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::postgres::PgPoolOptions;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn expired_refresh_deadlines_reach_the_backoff_handler() {
        let result = measured_refresh(
            "test-refresh-deadline",
            Duration::from_millis(10),
            std::future::pending(),
        )
        .await;
        assert!(result.unwrap_err().is::<tokio::time::error::Elapsed>());
    }

    #[tokio::test]
    async fn matching_scalar_markers_skip_only_the_authoritative_reload() {
        let current = std::sync::atomic::AtomicI64::new(7);
        let calls = AtomicUsize::new(0);
        for hint in [Some(7), Some(8), None] {
            refresh_if_changed(hint, &current, async {
                calls.fetch_add(1, Ordering::Relaxed);
                Ok(())
            })
            .await
            .unwrap();
        }
        assert_eq!(calls.load(Ordering::Relaxed), 2);
        assert_eq!(current.load(Ordering::Acquire), 7);
    }

    #[tokio::test]
    async fn cache_hints_are_bounded_while_the_pool_is_busy() {
        let all = u32::try_from(MAX_ACTIVE_SENDS).unwrap();
        let Some(pool) = catalyst_db::scratch::pool(all).await else {
            return;
        };
        // Saturate the pool under paused time, then release one warmed
        // connection per active send so their deadlines do not stack.
        let mut held = Vec::with_capacity(MAX_ACTIVE_SENDS);
        for _ in 0..MAX_ACTIVE_SENDS {
            held.push(pool.acquire().await.unwrap());
        }
        let listening = catalyst_db::scratch::pool(1).await.unwrap();
        let mut listener = sqlx::postgres::PgListener::connect_with(&listening)
            .await
            .unwrap();
        listener.listen("catalyst_jobs").await.unwrap();
        async fn wait_for_active_sends(count: usize) {
            let free = MAX_ACTIVE_SENDS - count;
            tokio::time::timeout(Duration::from_millis(50), async {
                while SEND_SLOTS.available_permits() != free {
                    tokio::time::sleep(Duration::from_millis(1)).await;
                }
            })
            .await
            .expect("senders should start before the paused send deadline");
        }
        // All pool slots stay occupied until the one-second send times out.
        tokio::time::pause();
        hint(&pool, "cache-test-timeout");
        wait_for_active_sends(1).await;
        tokio::time::advance(Duration::from_millis(1100)).await;
        let slots = tokio::time::timeout(Duration::from_millis(50), SEND_SLOTS.acquire_many(all))
            .await
            .expect("timeout releases the send slot")
            .unwrap();
        assert!(SENDERS.lock().is_empty());

        // Duplicates arriving before dispatch collapse. Once in flight, even
        // a large burst needs only one follow-up, behind the fifth topic.
        for _ in 0..100 {
            hint(&pool, "cache-test-hot");
        }
        assert_eq!(SENDERS.lock().len(), 1);
        drop(slots);
        wait_for_active_sends(1).await;
        for topic in [
            "cache-test-a",
            "cache-test-b",
            "cache-test-c",
            "cache-test-denylist",
        ] {
            hint(&pool, topic);
        }
        assert_eq!(SENDERS.lock().len(), 5);
        wait_for_active_sends(MAX_ACTIVE_SENDS).await;
        for _ in 0..100 {
            hint(&pool, "cache-test-hot");
        }
        tokio::time::resume();
        drop(held);
        tokio::time::timeout(Duration::from_secs(5), async {
            while !SENDERS.lock().is_empty() {
                tokio::task::yield_now().await;
            }
            crate::notify(&pool, "cache-test-barrier").await;
            let mut messages = Vec::new();
            loop {
                let message = listener.recv().await.unwrap();
                match message.payload() {
                    "cache-test-barrier" => break,
                    topic if topic.starts_with("cache-test-") => messages.push(topic.to_owned()),
                    _ => {}
                }
            }
            messages.sort();
            assert_eq!(
                messages,
                [
                    "cache-test-a",
                    "cache-test-b",
                    "cache-test-c",
                    "cache-test-denylist",
                    "cache-test-hot",
                    "cache-test-hot"
                ]
            );
        })
        .await
        .unwrap();
        assert_eq!(SEND_SLOTS.available_permits(), MAX_ACTIVE_SENDS);
    }

    #[tokio::test]
    async fn waiting_for_a_pool_slot_uses_the_same_half_second_probe_budget() {
        let Some(pool) = catalyst_db::scratch::pool(1).await else {
            return;
        };
        let held = pool.acquire().await.unwrap();
        let mut query = probe_query();
        query.push("1");
        tokio::time::pause();
        let start = Instant::now();
        let result = probe(&pool, query).await;
        assert_eq!(probe_outcome(&result), "timeout");
        assert!(matches!(result, Err(sqlx::Error::PoolTimedOut)));
        // Tokio rounds a deadline up to the next millisecond tick.
        assert!(
            (Duration::from_millis(500)..=Duration::from_millis(501)).contains(&start.elapsed())
        );
        tokio::time::resume();
        drop(held);
        pool.close().await;
    }

    #[tokio::test]
    async fn probe_bounds_server_wait_and_preserves_shorter_pool_timeout() {
        let Some(source) = catalyst_db::scratch::pool(1).await else {
            return;
        };
        for (prior, expected) in [("5s", "400ms"), ("150ms", "150ms")] {
            let options = (*source.connect_options())
                .clone()
                .options([("statement_timeout", prior)]);
            let pool = PgPoolOptions::new()
                .max_connections(1)
                .connect_with(options)
                .await
                .unwrap();
            let mut query = probe_query();
            query.push("current_setting('statement_timeout'), pg_backend_pid()");
            let result = probe(&pool, query).await;
            assert_eq!(probe_outcome(&result), "success");
            let settings = result.unwrap();
            assert_eq!(settings.get::<String, _>(0), expected);
            let pid: i32 = settings.get(1);
            let mut slow = probe_query();
            slow.push("pg_sleep(3)");
            // Not through `probe`: on a slow host its own deadline can pass before the server cancels.
            let result = sqlx::raw_sql(slow.into_sql()).fetch_all(&pool).await;
            assert_eq!(probe_outcome(&result), "timeout");
            let error = result.unwrap_err();
            assert_eq!(
                error.as_database_error().unwrap().code().as_deref(),
                Some("57014")
            );
            let after: (i32, String) =
                sqlx::query_as("SELECT pg_backend_pid(), current_setting('statement_timeout')")
                    .fetch_one(&pool)
                    .await
                    .unwrap();
            assert_eq!(after, (pid, prior.to_string()));
            pool.close().await;
        }
    }

    #[tokio::test]
    async fn eight_readers_share_one_query_and_an_independent_pool_gets_its_own() {
        let recorder = dcl_metrics::Registry::new(&[crate::instrumentation::FAMILIES])
            .unwrap()
            .builder(dcl_metrics::PrometheusBuilder::new())
            .unwrap()
            .build_recorder();
        let _local = dcl_metrics::set_default_local_recorder(&recorder);
        let Some(other) = catalyst_db::scratch::pool(1).await else {
            return;
        };
        let reads = Arc::new(AtomicUsize::new(0));
        let counter = reads.clone();
        let pool = PgPoolOptions::new()
            .min_connections(1)
            .max_connections(1)
            .before_acquire(move |_, _| {
                counter.fetch_add(1, Ordering::Relaxed);
                Box::pin(async { Ok(true) })
            })
            .connect_with((*other.connect_options()).clone())
            .await
            .unwrap();
        let jobs = Jobs::new().with_fleet_jobs(false);
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let before = reads.load(Ordering::Relaxed);
        for (i, name) in ["a", "b", "c", "d", "e", "f", "g", "h", "other"]
            .into_iter()
            .enumerate()
        {
            let tx = tx.clone();
            let (source, expression) = if i == 8 {
                (&other, "9::bigint")
            } else {
                (&pool, "1::bigint")
            };
            jobs.watch_cache(
                source,
                name,
                expression,
                Duration::from_millis(500),
                move |revision: Option<i64>| {
                    let tx = tx.clone();
                    async move {
                        tx.send((name, revision))?;
                        Ok(())
                    }
                },
            );
        }
        assert_eq!(jobs.report().len(), 1);
        assert_eq!(jobs.report()[0].name, "job-wakes");
        let mut seen = std::collections::HashSet::new();
        tokio::time::timeout(Duration::from_secs(5), async {
            while seen.len() < 9 {
                let (name, marker) = rx.recv().await.unwrap();
                assert_eq!(marker, Some(if name == "other" { 9 } else { 1 }));
                seen.insert(name);
            }
        })
        .await
        .unwrap();
        assert_eq!(reads.load(Ordering::Relaxed) - before, 1);
        let body = recorder.handle().render();
        for worker in ["shared-cache-probe", "shared-cache-probe-2"] {
            assert!(body.contains(&format!(
                r#"dcl_job_last_success_timestamp_seconds{{worker="{worker}"}}"#
            )));
        }
        assert!(jobs.shutdown(Duration::from_secs(2)).await.is_empty());
        assert!(
            jobs.cache_reports()
                .iter()
                .all(|r| r.state == JobState::Finished)
        );
    }

    #[tokio::test]
    async fn a_bad_marker_falls_back_and_listener_exit_stops_its_reader() {
        let Some(pool) = catalyst_db::scratch::pool(1).await else {
            return;
        };
        let jobs = Jobs::new().with_first_pass_now(true);
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        jobs.watch_cache(
            &pool,
            "decode",
            "'wrong'::text",
            RECOVERY,
            move |hint: Option<i64>| {
                tx.send(hint).unwrap();
                async { Ok(()) }
            },
        );
        // A failed batch also gives the first reader None. A second marker in
        // the same query must decode, proving the failure was column-local.
        let (valid, mut received) = tokio::sync::mpsc::unbounded_channel();
        jobs.watch_cache(
            &pool,
            "valid",
            "42::bigint",
            RECOVERY,
            move |hint: Option<i64>| {
                valid.send(hint).unwrap();
                async { Ok(()) }
            },
        );
        assert_eq!(
            tokio::time::timeout(RECOVERY, rx.recv()).await.unwrap(),
            Some(None)
        );
        assert_eq!(
            tokio::time::timeout(RECOVERY, received.recv())
                .await
                .unwrap(),
            Some(Some(42))
        );
        jobs.observe("test", async { panic!("listener stopped") });
        tokio::time::timeout(RECOVERY, async {
            while jobs.cache_reports()[0].state == JobState::Running {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert_eq!(jobs.cache_reports()[0].state, JobState::Failed);
        jobs.shutdown(RECOVERY).await;
    }

    #[tokio::test]
    async fn failed_batch_and_panicking_reader_do_not_block_other_caches() {
        let Some(pool) = catalyst_db::scratch::pool(1).await else {
            return;
        };
        let recorder = dcl_metrics::Registry::new(&[crate::instrumentation::FAMILIES])
            .unwrap()
            .builder(dcl_metrics::PrometheusBuilder::new())
            .unwrap()
            .build_recorder();
        let _local = dcl_metrics::set_default_local_recorder(&recorder);
        let jobs = Jobs::new();
        jobs.watch_cache(
            &pool,
            "broken",
            "(SELECT 1 FROM missing_cache_table)",
            Duration::from_millis(100),
            |_: Option<i64>| async { anyhow::bail!("source unavailable") },
        );
        jobs.watch_cache(
            &pool,
            "panic",
            "1",
            Duration::from_millis(100),
            |_: Option<i32>| async { panic!("observer failed") },
        );
        let fallback = pool.clone();
        jobs.watch_cache(
            &pool,
            "ok",
            "2",
            Duration::from_millis(100),
            move |hint: Option<i32>| {
                let pool = fallback.clone();
                async move {
                    assert!(hint.is_none());
                    sqlx::query("SELECT 2").execute(&pool).await?;
                    Ok(())
                }
            },
        );
        tokio::time::timeout(Duration::from_secs(5), async {
            while jobs.cache_reports().iter().any(|r| r.passes < 2) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let reports = jobs.cache_reports();
        assert_eq!(reports[0].last_error.as_deref(), Some("source unavailable"));
        assert!(
            reports[1]
                .last_error
                .as_deref()
                .unwrap()
                .contains("observer failed")
        );
        assert!(reports[2].last_error.is_none());
        assert!(jobs.shutdown(Duration::from_secs(2)).await.is_empty());
        let body = recorder.handle().render();
        let count = |name: &str| {
            body.lines()
                .find_map(|line| line.strip_prefix(name))
                .unwrap()
                .parse::<u64>()
                .unwrap()
        };
        let failures = count(r#"dcl_job_runs_total{worker="shared-cache-probe",outcome="error"} "#);
        assert!(failures >= 2);
        assert_eq!(count("dcl_shared_cache_fallback_batches_total "), failures);
        assert_eq!(
            count(r#"dcl_job_duration_seconds_count{worker="shared-cache-probe"} "#),
            failures
        );
    }
}
