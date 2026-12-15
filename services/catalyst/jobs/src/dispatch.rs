//! One notification dispatcher per eligible server. Modules register a
//! bounded pass over durable work, never a task or a private scheduling loop.
//! Queues keep their own lease names for upgrades and unequal replica capabilities.

use std::sync::Arc;
use std::time::Duration;

use futures::stream::FuturesUnordered;
use futures::{FutureExt, StreamExt};
use tokio::sync::Notify;
use tokio::time::Instant;

use super::{
    JobBody, JobContext, Jobs, LeaseGuard, Leases, PeriodicCfg, boxed_body, catch_panic,
    fixed_periodic_body, instrumentation::PeriodicJob,
};

const NAME: &str = "notification-dispatch";

#[derive(Default)]
pub(super) struct Deliveries {
    names: Vec<String>,
    pending: Vec<Route>,
    started: bool,
}

struct Route {
    name: String,
    cfg: PeriodicCfg,
    body: JobBody<Duration>,
    wake: Option<Arc<Notify>>,
    guard: Option<LeaseGuard>,
    due: Instant,
    earliest_wake: Option<Instant>,
    failures: u32,
}

impl Jobs {
    /// Register a notification source or channel before starting the dispatcher.
    pub fn register_delivery<F, Fut>(&self, name: impl Into<String>, cfg: PeriodicCfg, body: F)
    where
        F: FnMut(JobContext) -> Fut + Send + 'static,
        Fut: Future<Output = anyhow::Result<()>> + Send + 'static,
    {
        let pass = fixed_periodic_body(cfg.interval, body);
        self.register_route(name.into(), cfg, pass);
    }

    /// A source may have a separate deadline for remote reconciliation.
    pub fn register_delivery_with_delay<F, Fut>(
        &self,
        name: impl Into<String>,
        cfg: PeriodicCfg,
        body: F,
    ) where
        F: FnMut(JobContext) -> Fut + Send + 'static,
        Fut: Future<Output = anyhow::Result<Duration>> + Send + 'static,
    {
        self.register_route(name.into(), cfg, boxed_body(body));
    }

    fn register_route(&self, name: String, cfg: PeriodicCfg, body: JobBody<Duration>) {
        if !self.eligible_for_lease(&name) {
            return;
        }
        let mut routes = self.deliveries.lock();
        assert!(!routes.started, "notification dispatcher already started");
        assert!(
            !routes.names.contains(&name),
            "duplicate notification route {name}"
        );
        routes.names.push(name.clone());
        if self.leases.is_some() {
            self.leased.lock().push(name.clone());
        }
        let cfg = self.periodic_cfg(cfg);
        routes.pending.push(Route {
            wake: self.subscribe(&cfg),
            guard: None,
            due: Instant::now() + cfg.first_delay(&name),
            earliest_wake: None,
            failures: 0,
            name,
            cfg,
            body,
        });
    }

    /// Keep the handler names visible to the operator console after startup.
    pub fn delivery_names(&self) -> Vec<String> {
        self.deliveries.lock().names.clone()
    }

    /// Start after all modules register. A plain API replica has no routes.
    pub fn start_notification_dispatcher(&self) {
        let routes = {
            let mut routes = self.deliveries.lock();
            if routes.started {
                return;
            }
            routes.started = true;
            std::mem::take(&mut routes.pending)
        };
        if routes.is_empty() {
            return;
        }
        let mut topics = PeriodicCfg::every(Duration::ZERO);
        for route in &routes {
            for &topic in &route.cfg.wake_topics {
                topics = topics.with_wake(topic);
            }
        }
        // Subscribe last. When this permit arrives the matching routes already
        // have theirs, even if several different topics arrived together.
        let signal = self.subscribe(&topics).unwrap_or_default();
        let leases = self.leases.clone();
        self.spawn(NAME, move |ctx| dispatch(ctx, routes, signal, leases));
    }
}

// A route lives either in the idle set or in one in-flight pass. Poll all
// passes in this task so a slow provider never blocks other ready channels.
async fn dispatch(
    ctx: JobContext,
    mut idle: Vec<Route>,
    signal: Arc<Notify>,
    leases: Option<Arc<Leases>>,
) -> anyhow::Result<()> {
    let mut active = FuturesUnordered::new();
    loop {
        if ctx.is_cancelled() {
            break;
        }
        let now = Instant::now();
        let mut next = None;
        let mut index = 0;
        while index < idle.len() {
            let route = &mut idle[index];
            if route
                .guard
                .as_ref()
                .is_some_and(|g| g.lost().is_cancelled())
            {
                route.guard = None;
                route.due = now;
            }
            if let Some(wake) = &route.wake
                && wake.notified().now_or_never().is_some()
                && let Some(earliest) = route.earliest_wake
            {
                route.due = route.due.min(earliest);
            }
            if route.due <= now {
                let route = idle.swap_remove(index);
                active.push(route.run(ctx.clone(), leases.clone()));
            } else {
                next = Some(route.due.min(next.unwrap_or(route.due)));
                index += 1;
            }
        }
        // One session owns all held leases. A session loss cancels them all.
        let session = idle
            .iter()
            .find_map(|route| route.guard.as_ref().map(|g| g.lost().clone()));
        let watching = session.is_some();
        tokio::select! {
            _ = ctx.cancel.cancelled() => break,
            Some(route) = active.next(), if !active.is_empty() => idle.push(route),
            _ = signal.notified() => {},
            _ = async { if let Some(at) = next { tokio::time::sleep_until(at).await } }, if next.is_some() => {},
            _ = async { if let Some(token) = session { token.cancelled().await } }, if watching => {},
        }
    }
    while let Some(route) = active.next().await {
        idle.push(route);
    }
    for route in idle {
        if let Some(guard) = route.guard {
            guard.release().await;
        }
    }
    Ok(())
}

impl Route {
    async fn run(mut self, ctx: JobContext, leases: Option<Arc<Leases>>) -> Self {
        self.earliest_wake = None;
        if let Some(leases) = leases
            && self.guard.is_none()
        {
            match leases.try_acquire(&self.name).await {
                Ok(guard) => self.guard = guard,
                Err(error) => {
                    tracing::warn!(route = %self.name, %error, "notification lease unavailable");
                    ctx.error(format!("{}: lease unavailable", self.name));
                }
            }
            if self.guard.is_none() {
                self.due = Instant::now() + leases.settings.standby_wait(&self.name);
                return self;
            }
            self.failures = 0;
        }
        if ctx.is_cancelled() {
            return self;
        }
        let mut pass = ctx.clone();
        pass.cancel = ctx.cancel.child_token();
        pass.name = Arc::from(self.name.as_str());
        pass.lease = self.guard.as_ref().map(LeaseGuard::control);
        let metrics = PeriodicJob::new(&self.name);
        let measure = metrics.begin();
        let started = Instant::now();
        let cancel = pass.cancel.clone();
        let result = {
            let run = catch_panic(async { (self.body)(pass).await });
            tokio::pin!(run);
            if let Some(guard) = &self.guard {
                tokio::select! {
                    result = &mut run => result,
                    _ = guard.lost().cancelled() => {
                        cancel.cancel();
                        run.await
                    }
                }
            } else {
                run.await
            }
        };
        cancel.cancel();
        let now = Instant::now();
        let (outcome, error) = match result {
            Ok(Ok(delay)) => {
                self.due = now + delay;
                self.earliest_wake = Some(now + Duration::from_secs(1));
                self.failures = 0;
                ("success", None)
            }
            Ok(Err(error)) => ("error", Some(format!("{error:#}"))),
            Err(panic) => ("panic", Some(panic)),
        };
        measure.finish(outcome, started.elapsed());
        if let Some(error) = error {
            self.failures = self.failures.saturating_add(1);
            self.due = now + self.cfg.wait_after_failure(self.failures);
            tracing::warn!(route = %self.name, %error, "notification handler failed");
            ctx.error(format!("{}: {error}", self.name));
        }
        ctx.progress(format!("{}: {outcome}", self.name));
        ctx.pass_done();
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::LeaseSettings;
    use tokio::sync::mpsc::unbounded_channel;

    #[tokio::test(start_paused = true)]
    async fn one_dispatcher_handles_slow_and_failing_channels_independently() {
        let jobs = Jobs::new();
        let (tx, mut messages) = unbounded_channel();
        let start = Instant::now();
        let cfg =
            PeriodicCfg::every(Duration::from_secs(5)).with_error_backoff(Duration::from_secs(30));
        for name in ["slow", "retry", "ok"] {
            let tx = tx.clone();
            let mut passes = 0;
            jobs.register_delivery(name, cfg.clone(), move |_| {
                passes += 1;
                let tx = tx.clone();
                async move {
                    if name == "slow" {
                        tokio::time::sleep(Duration::from_secs(8)).await;
                    }
                    tx.send((name, start.elapsed().as_secs())).unwrap();
                    if name == "retry" && passes <= 2 {
                        anyhow::bail!("retry this route");
                    }
                    Ok(())
                }
            });
        }
        jobs.start_notification_dispatcher();
        jobs.start_notification_dispatcher();
        assert_eq!(jobs.report().len(), 1);
        assert_eq!(jobs.report()[0].name, NAME);
        let mut events = Vec::new();
        for _ in 0..8 {
            events.push(messages.recv().await.unwrap());
        }
        events.sort();
        assert_eq!(
            events,
            [
                ("ok", 0),
                ("ok", 5),
                ("ok", 10),
                ("ok", 15),
                ("retry", 0),
                ("retry", 5),
                ("retry", 15),
                ("slow", 8)
            ]
        );
        assert!(jobs.shutdown(Duration::from_secs(10)).await.is_empty());
    }

    #[tokio::test]
    async fn api_only_replicas_start_no_dispatcher() {
        let jobs = Jobs::new().with_fleet_jobs(false);
        jobs.register_delivery(
            "test",
            PeriodicCfg::every(Duration::from_secs(60)),
            |_| async {
                panic!("ineligible route");
            },
        );
        jobs.start_notification_dispatcher();
        assert!(jobs.report().is_empty());
    }

    #[tokio::test]
    async fn dispatch_respects_old_leases_and_routes_wakes_to_eligible_replicas() {
        let Some(pool) = catalyst_db::scratch::pool(3).await else {
            return;
        };
        let settings = LeaseSettings {
            namespace: format!("dispatcher-{}", uuid::Uuid::new_v4()),
            poll: Duration::from_millis(100),
            keepalive: Duration::from_secs(5),
        };
        let old = Jobs::with_leases(pool.clone(), settings.clone());
        let owner = Jobs::with_leases(pool.clone(), settings.clone());
        let standby = Jobs::with_leases(pool.clone(), settings);
        let legacy = old
            .leases()
            .unwrap()
            .try_acquire("ws")
            .await
            .unwrap()
            .unwrap();
        let (tx, mut events) = unbounded_channel();
        let register = |jobs: &Jobs, replica: &'static str, channel: &'static str| {
            let tx = tx.clone();
            let cfg = PeriodicCfg::every(Duration::from_secs(600)).with_wake(channel);
            jobs.register_delivery(channel, cfg, move |ctx| {
                assert!(ctx.fence().is_some());
                tx.send((replica, channel)).unwrap();
                std::future::ready(Ok(()))
            });
        };
        async fn next(
            rx: &mut tokio::sync::mpsc::UnboundedReceiver<(&'static str, &'static str)>,
        ) -> (&'static str, &'static str) {
            tokio::time::timeout(Duration::from_secs(10), rx.recv())
                .await
                .unwrap()
                .unwrap()
        }
        // Complete listener initialization so startup catch-up is distinct
        // from the two committed hints below.
        for jobs in [&owner, &standby] {
            let ready = jobs
                .subscribe(&PeriodicCfg::every(Duration::from_secs(60)).with_wake("test"))
                .unwrap();
            tokio::time::timeout(Duration::from_secs(10), ready.notified())
                .await
                .unwrap();
        }
        register(&owner, "owner", "ws");
        register(&owner, "owner", "email");
        owner.start_notification_dispatcher();
        let event = next(&mut events).await;
        assert_eq!(event, ("owner", "email"));
        legacy.release().await;
        let event = next(&mut events).await;
        assert_eq!(event, ("owner", "ws"));
        register(&standby, "standby", "ws");
        standby.start_notification_dispatcher();
        crate::notify(&pool, "ws").await;
        let event = next(&mut events).await;
        assert_eq!(event, ("owner", "ws"));
        assert!(owner.shutdown(Duration::from_secs(5)).await.is_empty());
        let event = next(&mut events).await;
        assert_eq!(event, ("standby", "ws"));
        assert!(events.try_recv().is_err());
        for jobs in [&standby, &old] {
            assert!(jobs.shutdown(Duration::from_secs(5)).await.is_empty());
        }
    }
}
