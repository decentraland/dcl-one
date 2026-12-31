//! PostgreSQL carries hints only. The job still reads its durable inputs on
//! every pass and its timer covers missing, delayed and discarded hints.
use std::collections::HashMap;
use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;

use futures::channel::mpsc;
use futures::future::BoxFuture;
use futures::{FutureExt, StreamExt};
use parking_lot::Mutex;
use sqlx::PgPool;
use sqlx::postgres::{PgListener, PgPoolOptions};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use crate::{JobContext, Jobs, PeriodicCfg};

#[path = "payload.rs"]
mod payload;

const CHANNEL: &str = "catalyst_jobs";
const TIMEOUT: Duration = Duration::from_secs(5);

/// Wake subscribers after committing the work. Send a static topic only.
/// The caller's commit remains successful even if the hint is lost.
pub async fn notify(pool: &PgPool, topic: &str) {
    match tokio::time::timeout(Duration::from_secs(1), send(pool, topic)).await {
        Ok(Ok(_)) => {}
        Ok(Err(error)) => tracing::warn!(%error, "job wake failed"),
        Err(_) => tracing::warn!("job wake timed out"),
    }
}

async fn send(pool: &PgPool, topic: &str) -> sqlx::Result<()> {
    sqlx::query("SELECT pg_notify($1, $2)")
        .bind(CHANNEL)
        .bind(topic)
        .execute(pool)
        .await?;
    Ok(())
}

type Observers = mpsc::UnboundedSender<BoxFuture<'static, ()>>;

type ChannelObserver = (&'static str, fn());
type Routes = &'static [(&'static str, &'static str, &'static str)];

#[derive(Default)]
pub(super) struct Wakes {
    pool: Option<PgPool>,
    routes: Routes,
    channel_observer: Option<ChannelObserver>,
    payloads: Arc<payload::Channels>,
    observers: OnceLock<Observers>,
    subscribers: Arc<Subscribers>,
}

#[derive(Default)]
struct Subscribers(Mutex<HashMap<&'static str, Vec<Subscription>>>);

struct Subscription {
    job: Weak<Notify>,
    catch_up: bool,
}

impl Subscribers {
    fn subscribe(&self, topics: &[&'static str]) -> Arc<Notify> {
        self.register(topics, true)
    }

    fn register(&self, topics: &[&'static str], catch_up: bool) -> Arc<Notify> {
        let wake = Arc::new(Notify::new());
        let mut by_topic = self.0.lock();
        for &topic in topics {
            let jobs = by_topic.entry(topic).or_default();
            jobs.retain(|s| s.job.strong_count() > 0);
            jobs.push(Subscription {
                job: Arc::downgrade(&wake),
                catch_up,
            });
        }
        wake
    }

    fn signal(&self, topic: &str) {
        if let Some(jobs) = self.0.lock().get(topic) {
            for job in jobs.iter().filter_map(|s| s.job.upgrade()) {
                // One pending permit per job even when several topics fired.
                job.notify_one();
            }
        }
    }

    fn catch_up(&self) {
        for jobs in self.0.lock().values() {
            for job in jobs
                .iter()
                .filter(|s| s.catch_up)
                .filter_map(|s| s.job.upgrade())
            {
                job.notify_one();
            }
        }
    }

    fn dispatch(&self, routes: Routes, channel: &str, payload: &str) {
        if channel == CHANNEL {
            self.signal(payload);
        } else {
            for &(source, prefix, topic) in routes {
                if channel == source && payload.starts_with(prefix) {
                    self.signal(topic);
                }
            }
        }
    }
}

// A single permit represents every commit since the last send. A commit
// during the query leaves a trailing permit. Never queue behind API work.
async fn send_batch(pool: &PgPool, topic: &'static str) -> &'static str {
    if pool.size() >= pool.options().get_max_connections() && pool.num_idle() == 0 {
        return "busy";
    }
    match tokio::time::timeout(Duration::from_millis(50), send(pool, topic)).await {
        Ok(Ok(_)) => "sent",
        Ok(Err(_)) => "error",
        Err(_) => "timeout",
    }
}

impl Jobs {
    /// Forward committed work through the shared wake task. Only for jobs
    /// with durable discovery on a recovery timer. No per-request task.
    pub fn forward_wakes(
        &self,
        signal: Arc<Notify>,
        pool: PgPool,
        topic: &'static str,
        interval: Duration,
    ) {
        let cancel = self.root_token();
        self.observe(topic, async move {
            let forward = async {
                loop {
                    signal.notified().await;
                    let outcome = send_batch(&pool, topic).await;
                    crate::instrumentation::FORWARDED_WAKES
                        .handle([topic, outcome])
                        .increment(1);
                    // One permit covers a failed batch plus any new commits.
                    // Retry no sooner than the next interval, even under load.
                    if outcome != "sent" {
                        signal.notify_one();
                    }
                    tokio::time::sleep(interval).await;
                }
            };
            tokio::select! {
                biased;
                _ = cancel.cancelled() => {}
                _ = forward => {}
            }
        });
    }

    // The listener captures its configuration once. Reject late builder calls
    // instead of accepting settings that the running listener cannot see.
    fn assert_wake_setup_open(&self) {
        assert!(
            self.wakes.observers.get().is_none(),
            "wake listener already started"
        );
    }

    /// Supply the database for wake-ups in a single-process registry.
    /// [`Jobs::with_leases`] already uses its lease database.
    pub fn with_wake_pool(mut self, pool: PgPool) -> Self {
        self.assert_wake_setup_open();
        self.wakes.pool = Some(pool);
        self
    }

    /// Map existing PostgreSQL channels to job topics. Each entry is a
    /// (channel, payload prefix, topic) tuple. Payloads stay in the listener.
    pub fn with_wake_channels(mut self, routes: Routes) -> Self {
        self.assert_wake_setup_open();
        self.wakes.routes = routes;
        self
    }

    /// Observe real messages on one additional channel using the shared listener.
    /// Configure after the pool and wake routes and before registering jobs.
    /// The callback runs inline, receives no payload and must never block.
    pub fn with_channel_observer(mut self, channel: &'static str, observe: fn()) -> Self {
        self.assert_wake_setup_open();
        assert!(
            self.wakes.pool.is_some(),
            "configure the wake pool before observing a channel"
        );
        self.wakes.channel_observer = Some((channel, observe));
        self.start_listener();
        self
    }

    pub(super) fn subscribe(&self, cfg: &PeriodicCfg) -> Option<Arc<Notify>> {
        if cfg.wake_topics.is_empty() {
            return None;
        }
        let wake = self.wakes.subscribers.subscribe(&cfg.wake_topics);
        if self.wakes.pool.is_some() {
            self.start_listener();
        }
        Some(wake)
    }

    /// Refresh a local cache on registration, on changes, and after missed
    /// signals. The shared listener polls these callbacks alongside LISTEN.
    /// No additional job, connection or Tokio task is started per cache.
    pub fn on_wake<F, Fut>(&self, topic: &'static str, recovery: Duration, refresh: F)
    where
        F: FnMut() -> Fut + Send + 'static,
        Fut: Future<Output = anyhow::Result<()>> + Send + 'static,
    {
        let observer = self.wake_observer(topic, recovery, refresh, None);
        let cancel = self.root_token();
        self.observe(topic, async move {
            tokio::select! {
                biased;
                _ = cancel.cancelled() => {}
                _ = observer => {}
            }
        });
    }

    /// As on_wake, but allow a pass with side effects to finish up to the
    /// registry shutdown deadline. A pending signal cannot start another pass.
    pub fn on_wake_draining<F, Fut>(&self, topic: &'static str, recovery: Duration, refresh: F)
    where
        F: FnMut() -> Fut + Send + 'static,
        Fut: Future<Output = anyhow::Result<()>> + Send + 'static,
    {
        let report = self.reader_report(topic);
        self.observe(
            topic,
            self.wake_observer(topic, recovery, refresh, Some(report)),
        );
    }

    fn wake_observer<F, Fut>(
        &self,
        topic: &'static str,
        recovery: Duration,
        mut refresh: F,
        report: Option<crate::shared_cache::ReaderLifetime>,
    ) -> impl Future<Output = ()> + Send + 'static + use<F, Fut>
    where
        F: FnMut() -> Fut + Send + 'static,
        Fut: Future<Output = anyhow::Result<()>> + Send + 'static,
    {
        let signal = self.cache_signal(topic);
        let cancel = self.root_token();
        async move {
            while !cancel.is_cancelled() {
                // Every signal received through the start of this read is covered.
                let _ = signal.notified().now_or_never();
                if let Some(report) = &report {
                    report.run(async { refresh().await.map(|()| None) }).await;
                } else {
                    match crate::catch_panic(async { refresh().await }).await {
                        Ok(Ok(())) => {}
                        Ok(Err(error)) => tracing::warn!(topic, %error, "wake observer failed"),
                        Err(error) => tracing::error!(topic, %error, "wake observer panicked"),
                    }
                }
                if !wait(&cancel, recovery, Some(&signal), Duration::from_secs(1)).await {
                    return;
                }
            }
        }
    }

    pub(super) fn cache_signal(&self, topic: &'static str) -> Arc<Notify> {
        self.wakes.subscribers.subscribe(&[topic])
    }

    pub fn owns_cache_signal(&self, topic: &str, signal: &Arc<Notify>) -> bool {
        self.wakes
            .subscribers
            .0
            .lock()
            .get(topic)
            .is_some_and(|subscribers| {
                subscribers
                    .iter()
                    .any(|subscriber| std::ptr::eq(subscriber.job.as_ptr(), Arc::as_ptr(signal)))
            })
    }

    /// Only actual messages can advance this timer. Use when an ordinary
    /// periodic pass covers missed notifications, including during reconnect.
    pub fn message_signal(&self, topic: &'static str) -> Arc<Notify> {
        let signal = self.wakes.subscribers.register(&[topic], false);
        if self.wakes.pool.is_some() {
            self.start_listener();
        }
        signal
    }

    /// A request consumes the pending permit. No observer or timer is needed.
    pub fn lazy_signal(&self, topic: &'static str) -> Arc<Notify> {
        self.lazy_signals(&[topic])
    }

    /// One pending permit for any of these inputs, including while a pass is running.
    pub fn lazy_signals(&self, topics: &[&'static str]) -> Arc<Notify> {
        let signal = self.wakes.subscribers.subscribe(topics);
        if self.wakes.pool.is_some() {
            self.start_listener();
        }
        signal
    }

    pub(super) fn observe(
        &self,
        topic: &'static str,
        observer: impl Future<Output = ()> + Send + 'static,
    ) {
        if self
            .start_listener()
            .unbounded_send(observer.boxed())
            .is_err()
        {
            tracing::warn!(topic, "cache registered after listener stopped");
        }
    }

    fn start_listener(&self) -> &Observers {
        self.wakes.observers.get_or_init(|| {
            let subscribers = self.wakes.subscribers.clone();
            let routes = self.wakes.routes;
            let observer = self.wakes.channel_observer;
            let payloads = self.wakes.payloads.clone();
            // LISTEN belongs to a session. A separate one-slot pool
            // bounds reconnects and leaves the serving pool available.
            let listener_pool = self.wakes.pool.as_ref().map(|pool| {
                PgPoolOptions::new()
                    .max_connections(1)
                    .connect_lazy_with((*pool.connect_options()).clone())
            });
            let (tx, readers) = mpsc::unbounded::<BoxFuture<'static, ()>>();
            self.spawn("job-wakes", move |ctx| async move {
                tokio::select! {
                    biased;
                    // Stop admitting readers, then drain their in-flight passes.
                    // The registry's shutdown deadline still bounds the whole job.
                    _ = readers.take_until(ctx.cancel.cancelled())
                        .for_each_concurrent(None, std::convert::identity) => {}
                    _ = async {
                        if let Some(pool) = listener_pool {
                            listen(&ctx, &pool, routes, &subscribers, observer, &payloads).await;
                        } else {
                            std::future::pending::<()>().await;
                        }
                    } => {}
                }
                Ok(())
            });
            tx
        })
    }
}

async fn listen(
    ctx: &JobContext,
    pool: &PgPool,
    routes: Routes,
    subscribers: &Subscribers,
    observer: Option<ChannelObserver>,
    payloads: &payload::Channels,
) {
    let mut channels = vec![CHANNEL];
    if let Some((channel, _)) = observer
        && channel != CHANNEL
    {
        channels.push(channel);
    }
    for source in routes
        .iter()
        .map(|r| r.0)
        .chain(payloads.names.iter().copied())
    {
        if !channels.contains(&source) {
            channels.push(source);
        }
    }
    let mut retry = Duration::from_secs(1);
    loop {
        let registered = async {
            let mut listener = PgListener::connect_with(pool).await?;
            // A lost connection comes back through this loop, which catches up.
            listener.eager_reconnect(false);
            listener.listen_all(channels.iter().copied()).await?;
            Ok::<_, sqlx::Error>(listener)
        };
        let result: sqlx::Result<()> = async {
            let mut listener = tokio::time::timeout(TIMEOUT, registered)
                .await
                .map_err(|_| sqlx::Error::PoolTimedOut)??;
            retry = Duration::from_secs(1);
            ctx.progress("listening");
            subscribers.catch_up();
            payloads.catch_up();
            loop {
                match tokio::time::timeout(Duration::from_secs(30), listener.try_recv()).await {
                    Ok(Ok(Some(message))) => {
                        if let Some((channel, observe)) = observer
                            && message.channel() == channel
                        {
                            observe();
                        }
                        subscribers.dispatch(routes, message.channel(), message.payload());
                        payloads.dispatch(message.channel(), message.payload());
                    }
                    Ok(Ok(None)) => {
                        return Err(sqlx::Error::Io(
                            std::io::ErrorKind::ConnectionAborted.into(),
                        ));
                    }
                    Ok(Err(error)) => return Err(error),
                    Err(_) => {
                        tokio::time::timeout(
                            TIMEOUT,
                            sqlx::query("SELECT 1").execute(&mut listener),
                        )
                        .await
                        .map_err(|_| sqlx::Error::PoolTimedOut)??;
                    }
                }
            }
        }
        .await;
        if let Err(error) = result {
            tracing::warn!(%error, "job wake listener disconnected");
            ctx.error("job wake listener disconnected");
            ctx.progress("retrying");
        }
        tokio::time::sleep(retry).await;
        retry = (retry * 2).min(Duration::from_secs(30));
    }
}

/// Wait for the recovery deadline or one coalesced hint after `min_gap`.
/// Pass `None` during backoff. Returns false when the lease is cancelled.
pub async fn wait(
    cancel: &CancellationToken,
    delay: Duration,
    wake: Option<&Notify>,
    min_gap: Duration,
) -> bool {
    let Some(wake) = wake else {
        return crate::sleep_or_cancel(cancel, delay).await;
    };
    tokio::select! {
        biased;
        _ = cancel.cancelled() => false,
        _ = tokio::time::sleep(delay) => true,
        _ = async {
            // Bound the rate of extra passes under a continuous event stream.
            tokio::time::sleep(min_gap).await;
            wake.notified().await;
        } => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::mpsc::unbounded_channel;

    #[tokio::test(start_paused = true)]
    async fn local_activity_ignores_hints_after_failure_until_a_read_succeeds() {
        let jobs = Jobs::new();
        let (tx, mut rx) = unbounded_channel();
        let gap = Duration::from_millis(500);
        let mut fail = true;
        jobs.watch_local_activity(
            "socket",
            Arc::new(Notify::new()),
            gap,
            Duration::from_secs(60),
            move || {
                tx.send(tokio::time::Instant::now()).unwrap();
                std::future::ready(if std::mem::take(&mut fail) {
                    Err(anyhow::anyhow!("pool exhausted"))
                } else {
                    Ok(true)
                })
            },
        );
        let failed = rx.recv().await.unwrap();
        jobs.wakes.subscribers.signal("socket");
        let recovered = rx.recv().await.unwrap();
        assert_eq!(recovered - failed, gap);
        jobs.wakes.subscribers.signal("socket");
        assert_eq!(rx.recv().await.unwrap() - recovered, gap / 2);
        assert!(jobs.shutdown(Duration::from_secs(1)).await.is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn local_activity_ignores_remote_hints_until_bound_then_coalesces_and_recovers() {
        let jobs = Jobs::new();
        let local = Arc::new(Notify::new());
        let (tx, mut rx) = unbounded_channel();
        let mut bound = false;
        let gap = Duration::from_millis(500);
        jobs.watch_local_activity(
            "socket",
            local.clone(),
            gap,
            Duration::from_secs(60),
            move || {
                tx.send(tokio::time::Instant::now()).unwrap();
                let was_bound = bound;
                bound = true;
                std::future::ready(Ok(was_bound))
            },
        );
        let first = rx.recv().await.unwrap();
        jobs.wakes.subscribers.signal("socket");
        tokio::time::advance(gap * 2).await;
        tokio::task::yield_now().await;
        assert!(rx.try_recv().is_err());
        local.notify_one();
        let second = rx.recv().await.unwrap();
        assert!(second - first >= gap * 2);
        for _ in 0..10 {
            jobs.wakes.subscribers.signal("socket");
        }
        let third = rx.recv().await.unwrap();
        assert_eq!(third - second, gap / 2);
        assert_eq!(rx.recv().await.unwrap() - third, gap);
        assert_eq!(jobs.report()[0].name, "job-wakes");
        assert!(jobs.shutdown(Duration::from_secs(1)).await.is_empty());
    }

    #[tokio::test]
    async fn a_full_pool_defers_a_hint_and_bursts_share_a_single_send() {
        let Some(pool) = catalyst_db::scratch::isolated_pool(1).await else {
            return;
        };
        let held = pool.acquire().await.unwrap();
        assert_eq!(send_batch(&pool, "batch").await, "busy");
        drop(held);
        // The pool takes the connection back on a task of its own.
        tokio::time::timeout(Duration::from_secs(10), async {
            while pool.num_idle() == 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        let mut listener = PgListener::connect_with(
            &PgPoolOptions::new().connect_lazy_with((*pool.connect_options()).clone()),
        )
        .await
        .unwrap();
        listener.listen(CHANNEL).await.unwrap();
        let jobs = Jobs::new();
        let signal = Arc::new(Notify::new());
        // A send that misses its 50 ms budget on a loaded host is retried
        // after one interval. Keep the interval longer than the quiet window.
        jobs.forward_wakes(
            signal.clone(),
            pool.clone(),
            "batch",
            Duration::from_secs(2),
        );
        for _ in 0..100 {
            signal.notify_one();
        }
        let first = tokio::time::timeout(Duration::from_secs(30), listener.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(first.payload(), "batch");
        signal.notify_one();
        assert!(
            tokio::time::timeout(Duration::from_millis(100), listener.recv())
                .await
                .is_err()
        );
        assert!(jobs.shutdown(Duration::from_secs(1)).await.is_empty());
    }

    #[tokio::test]
    async fn a_single_hint_survives_a_full_pool_and_reaches_an_idle_subscriber() {
        let Some(pool) = catalyst_db::scratch::isolated_pool(1).await else {
            return;
        };
        let reader = Jobs::new().with_wake_pool(pool.clone());
        let wake = reader
            .subscribe(&PeriodicCfg::every(Duration::from_secs(5)).with_idle_wake("receipt"))
            .unwrap();
        tokio::time::timeout(Duration::from_secs(10), wake.notified())
            .await
            .unwrap();

        let writer = Jobs::new();
        let held = pool.acquire().await.unwrap();
        let signal = Arc::new(Notify::new());
        writer.forward_wakes(
            signal.clone(),
            pool.clone(),
            "receipt",
            Duration::from_millis(50),
        );
        signal.notify_one();
        assert!(
            tokio::time::timeout(Duration::from_millis(150), wake.notified())
                .await
                .is_err()
        );
        drop(held);
        tokio::time::timeout(Duration::from_secs(10), wake.notified())
            .await
            .unwrap();
        assert!(writer.shutdown(Duration::from_secs(2)).await.is_empty());
        assert!(reader.shutdown(Duration::from_secs(2)).await.is_empty());
    }

    #[tokio::test]
    async fn repeated_lazy_watch_reuses_the_same_subscription() {
        let pool = PgPoolOptions::new().connect_lazy_with(Default::default());
        let jobs = Jobs::new();
        let revision = crate::shared_cache::LazyRevision::default();
        revision.watch(&jobs, &pool, "lazy", "42::bigint");
        revision.watch(&jobs, &pool.clone(), "lazy", "42::bigint");
        assert_eq!(jobs.wakes.subscribers.0.lock()["lazy"].len(), 1);
    }

    #[tokio::test]
    #[should_panic(expected = "a display cache must have one revision source")]
    async fn lazy_watch_rejects_a_different_jobs_registry() {
        let pool = PgPoolOptions::new().connect_lazy_with(Default::default());
        let revision = crate::shared_cache::LazyRevision::default();
        let first = Jobs::new();
        revision.watch(&first, &pool, "lazy", "42::bigint");
        revision.watch(&Jobs::new(), &pool, "lazy", "42::bigint");
    }

    #[tokio::test]
    async fn lazy_notifications_and_recovery_only_read_on_demand() {
        use crate::shared_cache::{LazyRevision, RECOVERY};
        use std::sync::atomic::{AtomicUsize, Ordering};

        let Some(db) = catalyst_db::scratch::pool(1).await else {
            return;
        };
        let count = Arc::new(AtomicUsize::new(0));
        let tracked = count.clone();
        let pool = PgPoolOptions::new()
            .min_connections(1)
            .max_connections(1)
            .before_acquire(move |_, _| {
                tracked.fetch_add(1, Ordering::Relaxed);
                Box::pin(async { Ok(true) })
            })
            .connect_with((*db.connect_options()).clone())
            .await
            .unwrap();
        let jobs = Jobs::new().with_fleet_jobs(false).with_first_pass_now(true);
        let recorder = dcl_metrics::Registry::new(&[crate::instrumentation::FAMILIES])
            .unwrap()
            .builder(dcl_metrics::PrometheusBuilder::new())
            .unwrap()
            .build_recorder();
        let _local = dcl_metrics::set_default_local_recorder(&recorder);
        let revision = LazyRevision::default();
        revision.watch(&jobs, &pool, "lazy", "42::bigint");
        assert!(jobs.report().is_empty());
        assert!(jobs.cache_reports().is_empty());
        let before = count.load(Ordering::Relaxed);
        for _ in 0..10 {
            jobs.wakes.subscribers.signal("lazy");
        }
        tokio::task::yield_now().await;
        assert_eq!(count.load(Ordering::Relaxed), before);
        futures::future::join_all((0..20).map(|_| revision.check())).await;
        assert_eq!(count.load(Ordering::Relaxed) - before, 1);
        let installed = revision.generation();

        jobs.wakes.subscribers.signal("other");
        revision.check().await;
        assert_eq!(count.load(Ordering::Relaxed) - before, 1);
        jobs.wakes.subscribers.catch_up();
        revision.check().await;
        assert_eq!(count.load(Ordering::Relaxed) - before, 2);
        assert_eq!(
            revision.generation(),
            installed,
            "same marker keeps pages valid"
        );

        jobs.wakes.subscribers.signal("lazy");
        revision.check().await;
        assert_eq!(count.load(Ordering::Relaxed) - before, 2);
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::time::resume();
        revision.check().await;
        assert_eq!(count.load(Ordering::Relaxed) - before, 3);
        tokio::time::pause();
        tokio::time::advance(RECOVERY * 3).await;
        tokio::time::resume();
        assert_eq!(count.load(Ordering::Relaxed) - before, 3);
        revision.check().await;
        assert_eq!(count.load(Ordering::Relaxed) - before, 4);

        // Cancellation after consuming the permit must not delay the retry.
        let held = pool.acquire().await.unwrap();
        jobs.wakes.subscribers.signal("lazy");
        assert!(revision.check().now_or_never().is_none());
        let interrupted = count.load(Ordering::Relaxed);
        drop(held);
        revision.check().await;
        assert_eq!(count.load(Ordering::Relaxed) - interrupted, 1);
        assert_eq!(
            revision.generation(),
            installed,
            "cancelled check kept the marker"
        );

        let held = pool.acquire().await.unwrap();
        jobs.wakes.subscribers.signal("lazy");
        tokio::time::pause();
        {
            let mut leader = std::pin::pin!(revision.check());
            assert!(leader.as_mut().now_or_never().is_none());
            assert_eq!(
                revision.check_or_hit(Some).now_or_never(),
                Some(Some(installed)),
                "a hot hit must not queue behind the probe"
            );
            assert!(
                revision.check().now_or_never().is_none(),
                "cold readers wait"
            );
            leader.await;
        }
        assert_eq!(
            revision.generation(),
            installed,
            "timeout kept current pages"
        );
        assert!(
            revision.check().now_or_never().is_some(),
            "failure backs off"
        );
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::time::resume();
        let before_retry = count.load(Ordering::Relaxed);
        drop(held);
        revision.check().await;
        assert_eq!(count.load(Ordering::Relaxed) - before_retry, 1);
        assert_eq!(revision.generation(), installed);
        let body = recorder.handle().render();
        assert!(
            body.contains(
                r#"dcl_job_runs_total{worker="lazy-cache-probe-lazy",outcome="success"} 6"#
            )
        );
        assert!(
            body.contains(
                r#"dcl_job_runs_total{worker="lazy-cache-probe-lazy",outcome="timeout"} 1"#
            )
        );
        assert!(
            body.contains(r#"dcl_job_duration_seconds_count{worker="lazy-cache-probe-lazy"} 7"#)
        );
        assert!(body.contains(r#"dcl_job_in_progress{worker="lazy-cache-probe-lazy"} 0"#));
        pool.close().await;
    }

    #[tokio::test(start_paused = true)]
    async fn idle_hints_never_accelerate_the_active_schedule() {
        let cfg = PeriodicCfg::every(Duration::from_secs(5)).with_idle_wake("batch");
        let signal = Notify::new();
        let cancel = CancellationToken::new();
        signal.notify_one();
        let start = tokio::time::Instant::now();
        assert!(
            wait(
                &cancel,
                Duration::from_secs(60),
                Some(&signal),
                cfg.wake_min_gap
            )
            .await
        );
        assert_eq!(start.elapsed(), cfg.interval);
    }

    #[tokio::test(start_paused = true)]
    async fn shared_cache_keeps_one_signal_during_a_read_and_drains_on_shutdown() {
        let jobs = Jobs::new();
        let pool = PgPoolOptions::new().connect_lazy_with(Default::default());
        let (tx, mut passes) = unbounded_channel();
        let finish = Arc::new(Notify::new());
        let release = finish.clone();
        jobs.watch_cache(
            &pool,
            "reader",
            "1",
            Duration::from_secs(60),
            move |_: Option<i32>| {
                let release = release.clone();
                tx.send(tokio::time::Instant::now()).unwrap();
                async move {
                    release.notified().await;
                    Ok(())
                }
            },
        );
        jobs.wakes.subscribers.signal("reader");
        let started = passes.recv().await.unwrap();
        for _ in 0..100 {
            jobs.wakes.subscribers.signal("reader");
        }
        tokio::time::advance(Duration::from_secs(2)).await;
        finish.notify_one();
        assert_eq!(
            passes.recv().await.unwrap() - started,
            Duration::from_secs(3)
        );
        jobs.wakes.subscribers.signal("reader");
        let drain = async {
            jobs.root_token().cancelled().await;
            tokio::task::yield_now().await;
            finish.notify_one();
        };
        let (aborted, ()) = tokio::join!(jobs.shutdown(Duration::from_secs(2)), drain);
        assert!(aborted.is_empty());
        assert_eq!(jobs.cache_reports()[0].passes, 2);
        assert!(passes.try_recv().is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn draining_observer_finishes_the_active_pass_and_discards_pending_wakes() {
        let jobs = Jobs::new();
        let (tx, mut events) = unbounded_channel();
        let release = Arc::new(Notify::new());
        let gate = release.clone();
        jobs.on_wake_draining("effects", Duration::from_secs(30), move || {
            let gate = gate.clone();
            let tx = tx.clone();
            async move {
                tx.send("start").unwrap();
                gate.notified().await;
                tx.send("finish").unwrap();
                Ok(())
            }
        });
        assert_eq!(events.recv().await, Some("start"));
        for _ in 0..100 {
            jobs.wakes.subscribers.signal("effects");
        }
        release.notify_one();
        assert_eq!(events.recv().await, Some("finish"));
        assert_eq!(events.recv().await, Some("start"));
        jobs.wakes.subscribers.signal("effects");
        let drain = async {
            jobs.root_token().cancelled().await;
            tokio::task::yield_now().await;
            release.notify_one();
        };
        let (aborted, ()) = tokio::join!(jobs.shutdown(Duration::from_secs(2)), drain);
        assert!(aborted.is_empty());
        assert_eq!(events.recv().await, Some("finish"));
        assert_eq!(events.recv().await, None);
    }

    #[tokio::test(start_paused = true)]
    async fn draining_observer_reports_failure_and_recovery() {
        let jobs = Jobs::new();
        let (tx, mut passes) = unbounded_channel();
        let mut fail = true;
        jobs.on_wake_draining("policy", Duration::from_secs(30), move || {
            tx.send(()).unwrap();
            std::future::ready(if std::mem::take(&mut fail) {
                Err(anyhow::anyhow!("policy unavailable"))
            } else {
                Ok(())
            })
        });
        passes.recv().await.unwrap();
        let first = &jobs.cache_reports()[0];
        assert_eq!(first.name, "policy");
        assert_eq!(first.last_error.as_deref(), Some("policy unavailable"));
        assert_eq!(first.passes, 1);
        passes.recv().await.unwrap();
        let next = &jobs.cache_reports()[0];
        assert!(next.last_error.is_none());
        assert_eq!(next.passes, 2);
        assert!(jobs.shutdown(Duration::from_secs(1)).await.is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn stuck_draining_observer_respects_shutdown_deadline() {
        let jobs = Jobs::new();
        let (tx, mut starts) = unbounded_channel();
        jobs.on_wake_draining("stuck", Duration::from_secs(60), move || {
            tx.send(()).unwrap();
            std::future::pending()
        });
        starts.recv().await.unwrap();
        assert_eq!(
            jobs.shutdown(Duration::from_secs(1)).await,
            vec!["job-wakes"]
        );
    }

    #[tokio::test(start_paused = true)]
    async fn local_observers_share_the_listener_and_recover_without_signals() {
        let jobs = Jobs::new();
        let (tx, mut passes) = unbounded_channel();
        let start = tokio::time::Instant::now();
        let recovery = Duration::from_secs(5);
        jobs.on_wake("busy", recovery, std::future::pending);
        jobs.on_wake("cache", recovery, move || {
            tx.send(start.elapsed()).unwrap();
            std::future::ready(Ok(()))
        });

        assert_eq!(passes.recv().await, Some(Duration::ZERO));
        assert_eq!(jobs.report().len(), 1);
        assert_eq!(jobs.report()[0].name, "job-wakes");
        for _ in 0..100 {
            jobs.wakes.subscribers.signal("cache");
        }
        assert_eq!(passes.recv().await, Some(Duration::from_secs(1)));
        jobs.wakes.subscribers.signal("busy");
        assert_eq!(passes.recv().await, Some(Duration::from_secs(6)));
        assert!(jobs.shutdown(Duration::from_secs(1)).await.is_empty());
    }

    #[tokio::test]
    #[should_panic(expected = "configure the wake pool")]
    async fn channel_observer_requires_a_pool() {
        Jobs::new().with_channel_observer("observed", || {});
    }

    #[tokio::test]
    #[should_panic(expected = "wake listener already started")]
    async fn wake_routes_cannot_change_after_listener_start() {
        let jobs = Jobs::new();
        jobs.start_listener();
        jobs.with_wake_channels(&[("late", "", "late")]);
    }

    #[tokio::test]
    #[should_panic(expected = "wake listener already started")]
    async fn channel_observer_cannot_be_added_after_a_subscription() {
        let pool = PgPoolOptions::new()
            .connect_lazy("postgres://localhost/unused")
            .unwrap();
        let jobs = Jobs::new().with_wake_pool(pool);
        let _subscription =
            jobs.subscribe(&PeriodicCfg::every(Duration::from_secs(60)).with_wake("first"));
        jobs.with_channel_observer("late", || {});
    }

    #[tokio::test(start_paused = true)]
    async fn bursts_during_a_pass_coalesce_across_topics_and_the_timer_still_fires() {
        let jobs = Jobs::new();
        let (tx, mut passes) = unbounded_channel();
        let start = tokio::time::Instant::now();
        jobs.spawn_periodic(
            "subscriber",
            PeriodicCfg::every(Duration::from_secs(60))
                .with_wake("first")
                .with_wake("second"),
            move |_| {
                let tx = tx.clone();
                async move {
                    tx.send(start.elapsed()).unwrap();
                    tokio::time::sleep(Duration::from_secs(2)).await;
                    Ok(())
                }
            },
        );
        assert_eq!(passes.recv().await, Some(Duration::ZERO));
        for _ in 0..100 {
            jobs.wakes.subscribers.signal("first");
            jobs.wakes.subscribers.signal("second");
        }
        assert_eq!(passes.recv().await, Some(Duration::from_secs(3)));
        jobs.wakes.subscribers.signal("other");
        assert_eq!(passes.recv().await, Some(Duration::from_secs(65)));
        // The current pass finishes its two seconds of work on shutdown.
        assert!(jobs.shutdown(Duration::from_secs(3)).await.is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn hints_do_not_preempt_failure_backoff_or_survive_the_retry() {
        let jobs = Jobs::new();
        let (tx, mut passes) = unbounded_channel();
        let start = tokio::time::Instant::now();
        let mut n = 0;
        jobs.spawn_periodic_leased(
            "flaky",
            PeriodicCfg::every(Duration::from_secs(10))
                .with_error_backoff(Duration::from_secs(30))
                .with_wake("source"),
            move |_| {
                n += 1;
                tx.send(start.elapsed()).unwrap();
                std::future::ready(if n <= 2 {
                    Err(anyhow::anyhow!("offline"))
                } else {
                    Ok(())
                })
            },
        );
        for at in [0, 10] {
            assert_eq!(passes.recv().await, Some(Duration::from_secs(at)));
            jobs.wakes.subscribers.signal("source");
        }
        assert_eq!(passes.recv().await, Some(Duration::from_secs(30)));
        assert_eq!(passes.recv().await, Some(Duration::from_secs(40)));
        jobs.wakes.subscribers.signal("source");
        assert_eq!(passes.recv().await, Some(Duration::from_secs(41)));
        assert!(jobs.shutdown(Duration::from_secs(1)).await.is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_leased_pass_coalesces_inputs_and_respects_recovery_backoff_and_cancellation() {
        let jobs = Jobs::new();
        let signal = jobs.lazy_signals(&["market", "land"]);
        let cancel = CancellationToken::new();
        let gap = Duration::from_secs(5);
        let recovery = Duration::from_secs(60);
        let started = tokio::time::Instant::now();
        for source in ["market", "land", "market"] {
            jobs.wakes.subscribers.signal(source);
        }
        assert!(wait(&cancel, recovery, Some(&signal), gap).await);
        assert_eq!(started.elapsed(), gap);
        assert!(wait(&cancel, recovery, Some(&signal), gap).await);
        assert_eq!(started.elapsed(), gap + recovery);
        jobs.wakes.subscribers.catch_up();
        assert!(wait(&cancel, recovery, None, gap).await);
        assert_eq!(started.elapsed(), gap + recovery * 2);
        assert!(wait(&cancel, recovery, Some(&signal), gap).await);
        assert_eq!(started.elapsed(), gap * 2 + recovery * 2);
        cancel.cancel();
        assert!(!wait(&cancel, recovery, Some(&signal), gap).await);
    }

    #[tokio::test]
    async fn repeated_reconnects_do_not_invent_messages() {
        let jobs = Jobs::new();
        let messages = jobs.message_signal("purchase");
        let regular = jobs.lazy_signal("purchase");
        for _ in 0..10 {
            jobs.wakes.subscribers.catch_up();
            assert!(regular.notified().now_or_never().is_some());
            assert!(messages.notified().now_or_never().is_none());
        }
        jobs.wakes.subscribers.dispatch(&[], CHANNEL, "purchase");
        assert!(messages.notified().now_or_never().is_some());
        assert!(regular.notified().now_or_never().is_some());
    }

    #[tokio::test]
    async fn channel_filters_and_reconnect_catch_up_only_signal_live_subscribers() {
        let subscribers = Subscribers::default();
        let all = subscribers.subscribe(&["all"]);
        let profiles = subscribers.subscribe(&["profiles"]);
        let routes: Routes = &[("events", "", "all"), ("events", "profile:", "profiles")];
        subscribers.dispatch(routes, "events", "scene:1");
        assert!(all.notified().now_or_never().is_some());
        assert!(profiles.notified().now_or_never().is_none());
        subscribers.dispatch(routes, "events", "profile:2");
        assert!(all.notified().now_or_never().is_some());
        assert!(profiles.notified().now_or_never().is_some());
        drop(all);
        subscribers.catch_up();
        assert!(profiles.notified().now_or_never().is_some());
    }

    #[tokio::test]
    async fn a_disconnected_listener_catches_up_and_resubscribes() {
        let Some(pool) = catalyst_db::scratch::pool(1).await else {
            return;
        };
        // Label only this test's listener. Its lazy parent opens no session.
        let name = format!("wake-test-{}", uuid::Uuid::new_v4());
        let options = (*pool.connect_options()).clone().application_name(&name);
        let jobs = Jobs::new().with_wake_pool(PgPoolOptions::new().connect_lazy_with(options));
        let signal = jobs
            .subscribe(&PeriodicCfg::every(Duration::from_secs(600)).with_wake("reconnected"))
            .unwrap();
        let receive = || tokio::time::timeout(Duration::from_secs(10), signal.notified());
        receive().await.expect("initial registration");
        let stopped: Vec<bool> = sqlx::query_scalar(
            "SELECT pg_terminate_backend(pid) FROM pg_stat_activity
             WHERE application_name = $1 AND datname = current_database() AND usename = current_user",
        )
        .bind(&name)
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(stopped, [true]);
        receive().await.expect("catch up after reconnect");
        // The loop that registers and catches up made the new connection.
        let report = jobs.report();
        assert_eq!(
            report[0].last_error.as_deref(),
            Some("job wake listener disconnected"),
            "{report:?}"
        );
        notify(&pool, "reconnected").await;
        receive().await.expect("message on replacement session");
        assert!(jobs.shutdown(Duration::from_secs(1)).await.is_empty());
    }

    #[tokio::test]
    async fn one_listener_serves_multiple_topics_and_leaves_a_single_slot_pool_free() {
        let Some(pool) = catalyst_db::scratch::pool(1).await else {
            return;
        };
        use std::sync::atomic::{AtomicUsize, Ordering};
        static OBSERVED: AtomicUsize = AtomicUsize::new(0);
        let jobs = Jobs::new()
            .with_wake_pool(pool.clone())
            .with_wake_channels(&[("test_native_job", "changed:", "native")])
            .with_channel_observer("test.observed", || {
                OBSERVED.fetch_add(1, Ordering::Relaxed);
            });
        let cfg = PeriodicCfg::every(Duration::from_secs(600));
        let a = jobs.subscribe(&cfg.clone().with_wake("test_hint")).unwrap();
        let b = jobs.subscribe(&cfg.with_wake("native")).unwrap();
        let receive = |signal: Arc<Notify>| async move {
            tokio::time::timeout(Duration::from_secs(10), signal.notified())
                .await
                .expect("listener did not wake subscriber");
        };
        // Registration sends one catch-up to cover the window before LISTEN.
        receive(a.clone()).await;
        receive(b.clone()).await;
        // A cache read can be slow. PostgreSQL messages for other subscribers
        // still have to arrive while that read is in flight.
        let (tx, mut started) = unbounded_channel();
        jobs.on_wake("slow-cache", Duration::from_secs(60), move || {
            tx.send(()).unwrap();
            std::future::pending()
        });
        tokio::time::timeout(Duration::from_secs(5), started.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(jobs.report().len(), 1);
        notify(&pool, "test_hint").await;
        receive(a.clone()).await;
        assert!(b.notified().now_or_never().is_none());
        // A later message on the same connection confirms the listener has
        // observed every commit up to that point.
        let mut tx = pool.begin().await.unwrap();
        sqlx::query("SELECT pg_notify('catalyst_jobs', 'test_hint')")
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.rollback().await.unwrap();
        assert_eq!(OBSERVED.load(Ordering::Relaxed), 0);
        sqlx::query("SELECT pg_notify('test.observed', 'one'), pg_notify('test.observed', 'two')")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("SELECT pg_notify('test_native_job', 'changed:1')")
            .execute(&pool)
            .await
            .unwrap();
        receive(b).await;
        assert_eq!(OBSERVED.load(Ordering::Relaxed), 2);
        assert!(a.notified().now_or_never().is_none());
        assert!(jobs.shutdown(Duration::from_secs(1)).await.is_empty());
    }
}
