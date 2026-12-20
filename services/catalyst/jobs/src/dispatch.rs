//! Separate dispatchers for notifications, file and media maintenance and expiry. Modules register a
//! bounded pass over durable work, never a task or a private scheduling loop.
//! Queues keep their own lease names for upgrades and unequal replica capabilities.
//! A periodic group runs locally or takes separate fleet leases for its operations.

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

const EXPIRY: &str = "expiry-dispatch";
const EXPIRY_DEADLINE: Duration = Duration::from_secs(60);

/// Local work runs on every process. Row-claimed work runs independently
/// on enabled fleet workers. Shared work takes a lease, either
/// on fleet workers alone or on any replica with the resource configured.
/// Both shared scopes report `fleet_wide`, even with leases disabled. In
/// that case every eligible process runs independently without a fence.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Scope {
    Local,
    // Every enabled fleet worker may claim different rows in PostgreSQL.
    Worker,
    Fleet,
    AnyReplica,
}

// The dispatchers share scheduling machinery but have independent registries.
pub(super) type Expiries = Routes;
pub(super) type Deliveries = Routes;
pub(super) type FileOperations = Routes;

#[derive(Default)]
pub(super) struct Routes {
    named_group: bool,
    handlers: Vec<Handler>,

    pending: Vec<Route>,
    started: bool,
}

impl Routes {
    /// Publish operation progress and any outstanding failures on the parent.
    pub(super) fn report_operations(&mut self) {
        let handlers: Arc<[Handler]> = self.handlers.clone().into();
        for route in &mut self.pending {
            route.operations = Some(handlers.clone());
        }
    }
}

#[derive(Clone)]
pub(super) struct Handler {
    fleet_wide: bool,
    name: String,
    registered: std::time::Instant,
    trace: Arc<parking_lot::Mutex<super::Trace>>,
}

struct Route {
    retired: bool,
    named_group: bool,
    operations: Option<Arc<[Handler]>>,
    fleet_wide: bool,
    trace: Arc<parking_lot::Mutex<super::Trace>>,
    name: String,
    cfg: PeriodicCfg,
    body: JobBody<Option<Duration>>,
    wake: Option<Arc<Notify>>,
    guard: Option<LeaseGuard>,
    due: Instant,
    earliest_wake: Option<Instant>,
    failures: u32,
}

// Box just one future per pass. None means that the handler has
// permanently drained. A recurring operation always schedules a delay.
pub(super) fn recurring_body<F, Fut>(mut body: F) -> JobBody<Option<Duration>>
where
    F: FnMut(JobContext) -> Fut + Send + 'static,
    Fut: Future<Output = anyhow::Result<Duration>> + Send + 'static,
{
    boxed_body(move |ctx| {
        let pass = body(ctx);
        async move { pass.await.map(Some) }
    })
}

/// One process-local dispatcher with independent periodic operations.
/// Each operation keeps its own schedule, metrics, errors and panic boundary.
#[must_use]
pub struct PeriodicGroup<'a> {
    jobs: &'a Jobs,
    scope: Scope,
    routes: parking_lot::Mutex<Routes>,
}

impl PeriodicGroup<'_> {
    pub fn register<F, Fut>(&mut self, name: &'static str, cfg: PeriodicCfg, body: F)
    where
        F: FnMut(JobContext) -> Fut + Send + 'static,
        Fut: Future<Output = anyhow::Result<()>> + Send + 'static,
    {
        let pass = fixed_periodic_body(cfg.interval, body);
        self.jobs
            .register_route(&self.routes, self.scope, name.into(), cfg, pass);
    }
}

// Only named groups require exclusive names. Ordinary jobs may restart
// under the same name. All registration paths share one lock so concurrent
// registrations cannot publish ambiguous fleet observations.
#[derive(PartialEq, Eq)]
pub(super) enum ReportSource {
    Group,
    Other,
}

impl Jobs {
    pub(super) fn record_report_name(&self, name: &str) {
        let mut names = self.report_names.lock();
        assert!(
            names.get(name) != Some(&ReportSource::Group),
            "duplicate group job name: {name}"
        );
        names.insert(name.to_owned(), ReportSource::Other);
    }

    /// Configure and start together so no registered operation can be forgotten.
    pub fn spawn_local_group(
        &self,
        name: &'static str,
        configure: impl FnOnce(&mut PeriodicGroup<'_>),
    ) {
        self.spawn_group(name, Scope::Local, configure);
    }

    /// Each operation competes for its original lease, including during
    /// a rolling upgrade with standalone workers. The group itself is local.
    /// Passes keep their own time limits and cooperative cancellation.
    pub fn spawn_leased_group(
        &self,
        name: &'static str,
        configure: impl FnOnce(&mut PeriodicGroup<'_>),
    ) {
        self.spawn_group(name, Scope::Fleet, configure);
    }

    fn spawn_group(
        &self,
        name: &'static str,
        scope: Scope,
        configure: impl FnOnce(&mut PeriodicGroup<'_>),
    ) {
        let mut group = PeriodicGroup {
            jobs: self,
            scope,
            routes: parking_lot::Mutex::new(Routes {
                named_group: true,
                ..Default::default()
            }),
        };
        configure(&mut group);
        let routes = group.routes.get_mut();
        routes.report_operations();
        if routes.handlers.is_empty() {
            return;
        }
        assert!(
            !routes.handlers.iter().any(|h| h.name == name),
            "group operation shadows dispatcher: {name}"
        );
        {
            let mut names = self.report_names.lock();
            let candidates =
                std::iter::once(name).chain(routes.handlers.iter().map(|h| h.name.as_str()));
            for candidate in candidates.clone() {
                assert!(
                    !names.contains_key(candidate),
                    "duplicate group job name: {candidate}"
                );
            }
            names.extend(candidates.map(|n| (n.to_owned(), ReportSource::Group)));
        }
        self.group_handlers.lock().append(&mut routes.handlers);
        self.start_dispatcher(name, &group.routes);
    }

    #[cfg(any(test, feature = "test-support"))]
    pub fn local_group_reports(&self) -> Vec<super::JobReport> {
        self.group_reports()
            .into_iter()
            .filter(|r| !r.fleet_wide)
            .collect()
    }

    /// All periodic group operations, including standbys.
    pub fn group_reports(&self) -> Vec<super::JobReport> {
        Self::handler_reports(&self.group_handlers.lock())
    }
}

impl JobContext {
    /// Stop a cancellation-safe delivery operation on shutdown or lease loss.
    /// Only use this for work that can be dropped and safely retried.
    pub async fn interruptible<T>(&self, work: impl Future<Output = T>) -> std::io::Result<T> {
        self.cancel
            .run_until_cancelled(work)
            .await
            .ok_or_else(|| std::io::Error::from(std::io::ErrorKind::Interrupted))
    }
}

impl Jobs {
    /// Each media operation retains its original lease, standby eligibility and budget.
    /// Cancellation must be handled by the operation at a safe boundary.
    pub fn register_media<F, Fut>(&self, name: &'static str, cfg: PeriodicCfg, body: F)
    where
        F: FnMut(JobContext) -> Fut + Send + 'static,
        Fut: Future<Output = anyhow::Result<()>> + Send + 'static,
    {
        let pass = fixed_periodic_body(cfg.interval, body);
        self.register_route(&self.media, Scope::Fleet, name.into(), cfg, pass);
    }

    /// A workflow whose previous owner released its lease on a failed batch.
    /// Preserve that handoff and retry window while sharing media scheduling.
    pub fn register_media_with_handoff<F, Fut>(
        &self,
        name: &'static str,
        mut cfg: PeriodicCfg,
        body: F,
    ) where
        F: FnMut(JobContext) -> Fut + Send + 'static,
        Fut: Future<Output = anyhow::Result<()>> + Send + 'static,
    {
        cfg.handoff_on_failure = true;
        self.register_media(name, cfg, body);
    }

    pub fn start_media_dispatcher(&self) {
        self.media.lock().report_operations();
        self.start_dispatcher("comms-media-maintenance", &self.media);
    }

    pub fn media_reports(&self) -> Vec<super::JobReport> {
        Self::reports(&self.media)
    }

    /// Register a notification source or channel before starting the dispatcher.
    pub fn register_delivery<F, Fut>(&self, name: impl Into<String>, cfg: PeriodicCfg, body: F)
    where
        F: FnMut(JobContext) -> Fut + Send + 'static,
        Fut: Future<Output = anyhow::Result<()>> + Send + 'static,
    {
        let pass = fixed_periodic_body(cfg.interval, body);
        self.register_route(&self.deliveries, Scope::Fleet, name.into(), cfg, pass);
    }

    /// Retire this replica's handler after a successful `Break`. Other
    /// contenders verify the drain under the original lease in turn.
    /// `Continue` and failures keep the ordinary cadence and retry policy.
    pub fn register_delivery_until_drained<F, Fut>(
        &self,
        name: impl Into<String>,
        cfg: PeriodicCfg,
        mut body: F,
    ) where
        F: FnMut(JobContext) -> Fut + Send + 'static,
        Fut: Future<Output = anyhow::Result<std::ops::ControlFlow<()>>> + Send + 'static,
    {
        let interval = cfg.interval;
        let pass = boxed_body(move |ctx| {
            let run = body(ctx);
            async move {
                run.await
                    .map(|step| step.continue_value().map(|()| interval))
            }
        });
        self.register_route(&self.deliveries, Scope::Fleet, name.into(), cfg, pass);
    }

    /// Run on each enabled fleet worker when SQL claims individual rows.
    /// A single route lease would strand work needing a different provider.
    pub fn register_claimed_delivery<F, Fut>(
        &self,
        name: impl Into<String>,
        cfg: PeriodicCfg,
        body: F,
    ) where
        F: FnMut(JobContext) -> Fut + Send + 'static,
        Fut: Future<Output = anyhow::Result<Duration>> + Send + 'static,
    {
        self.register_route(
            &self.deliveries,
            Scope::Worker,
            name.into(),
            cfg,
            recurring_body(body),
        );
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
        self.register_route(
            &self.deliveries,
            Scope::Fleet,
            name.into(),
            cfg,
            recurring_body(body),
        );
    }

    /// Register retryable SQL maintenance, including expiry, counter folds
    /// and journal-backed projections. Each pass must be safe to drop between
    /// polls. An issued statement may still complete under the pool timeout.
    pub fn register_expiry<F, Fut>(&self, name: impl Into<String>, cfg: PeriodicCfg, mut body: F)
    where
        F: FnMut(JobContext) -> Fut + Send + 'static,
        Fut: Future<Output = anyhow::Result<()>> + Send + 'static,
    {
        let interval = cfg.interval;
        self.register_expiry_with_delay(name, cfg, move |ctx| {
            let run = body(ctx);
            async move { run.await.map(|()| interval) }
        });
    }

    /// Like `register_expiry`, but successful passes choose their next delay.
    /// Errors still use the configured retry interval.
    pub fn register_expiry_with_delay<F, Fut>(
        &self,
        name: impl Into<String>,
        cfg: PeriodicCfg,
        mut body: F,
    ) where
        F: FnMut(JobContext) -> Fut + Send + 'static,
        Fut: Future<Output = anyhow::Result<Duration>> + Send + 'static,
    {
        let pass = recurring_body(move |ctx| {
            let cancel = ctx.cancel.clone();
            let run = body(ctx);
            async move {
                tokio::select! {
                    biased;
                    _ = cancel.cancelled() => Err(std::io::Error::from(std::io::ErrorKind::Interrupted).into()),
                    result = tokio::time::timeout(EXPIRY_DEADLINE, run) =>
                        result.map_err(|_| anyhow::anyhow!("expiry pass timed out"))?,
                }
            }
        });
        self.register_route(&self.expiries, Scope::Fleet, name.into(), cfg, pass);
    }

    pub(super) fn register_route(
        &self,
        group: &parking_lot::Mutex<Routes>,
        scope: Scope,
        name: String,
        cfg: PeriodicCfg,
        body: JobBody<Option<Duration>>,
    ) {
        let fleet_wide = matches!(scope, Scope::Fleet | Scope::AnyReplica);
        let eligible = match scope {
            Scope::Fleet => self.eligible_for_lease(&name),
            Scope::Worker => self.fleet_jobs,
            Scope::Local | Scope::AnyReplica => true,
        };
        let leased = fleet_wide && self.leases.is_some();
        let mut routes = group.lock();
        assert!(!routes.started, "dispatcher already started");
        assert!(
            !routes.handlers.iter().any(|h| h.name == name),
            "duplicate route {name}"
        );
        if !routes.named_group {
            self.record_report_name(&name);
        }
        let trace = Arc::new(parking_lot::Mutex::new(super::Trace {
            state: if !eligible {
                Some(super::JobState::StoodDown)
            } else if leased {
                Some(super::JobState::Standby)
            } else {
                None
            },
            fleet_wide,
            awaiting_first_pass: leased,
            ..Default::default()
        }));
        routes.handlers.push(Handler {
            fleet_wide,
            name: name.clone(),
            registered: std::time::Instant::now(),
            trace: trace.clone(),
        });
        if !eligible {
            return;
        }
        if leased {
            self.leased.lock().push(name.clone());
        }
        let cfg = self.periodic_cfg(cfg);
        let named_group = routes.named_group;
        routes.pending.push(Route {
            retired: false,
            named_group,
            operations: None,
            fleet_wide,
            trace,
            wake: self.subscribe(&cfg),
            guard: None,
            due: Instant::now()
                + if leased {
                    Duration::ZERO
                } else {
                    cfg.first_delay(&name)
                },
            earliest_wake: None,
            failures: 0,
            name,
            cfg,
            body,
        });
    }

    /// Keep the handler names visible to the operator console after startup.
    pub fn delivery_names(&self) -> Vec<String> {
        Self::names(&self.deliveries)
    }

    pub fn expiry_names(&self) -> Vec<String> {
        Self::names(&self.expiries)
    }

    pub fn expiry_reports(&self) -> Vec<super::JobReport> {
        Self::reports(&self.expiries)
    }

    fn names(group: &parking_lot::Mutex<Routes>) -> Vec<String> {
        group
            .lock()
            .handlers
            .iter()
            .map(|h| h.name.clone())
            .collect()
    }

    /// Handler observations are separate from running task registrations.
    pub fn delivery_reports(&self) -> Vec<super::JobReport> {
        Self::reports(&self.deliveries)
    }

    pub fn file_maintenance_reports(&self) -> Vec<super::JobReport> {
        Self::reports(&self.files)
    }

    fn reports(group: &parking_lot::Mutex<Routes>) -> Vec<super::JobReport> {
        Self::handler_reports(&group.lock().handlers)
    }

    fn handler_reports(handlers: &[Handler]) -> Vec<super::JobReport> {
        handlers
            .iter()
            .map(|h| {
                let t = h.trace.lock();
                super::JobReport {
                    name: h.name.clone(),
                    state: t.state.unwrap_or(super::JobState::Running),
                    started_at: h.registered,
                    progress: t.progress.clone(),
                    last_error: t.lease_error.clone().or_else(|| t.last_error.clone()),
                    passes: t.passes,
                    fleet_wide: h.fleet_wide,
                }
            })
            .collect()
    }

    /// Start after all modules register. A plain API replica has no routes.
    pub fn start_notification_dispatcher(&self) {
        self.start_dispatcher(NAME, &self.deliveries);
    }

    /// Only start a local task when at least one cleanup is eligible.
    pub fn start_expiry_dispatcher(&self) {
        self.start_dispatcher(EXPIRY, &self.expiries);
    }

    pub(super) fn start_dispatcher(&self, name: &'static str, group: &parking_lot::Mutex<Routes>) {
        let (routes, named_group) = {
            let mut routes = group.lock();
            if routes.started {
                return;
            }
            routes.started = true;
            (std::mem::take(&mut routes.pending), routes.named_group)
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
        if !named_group {
            self.record_report_name(name);
        }
        self.spawn_registered(name.into(), self.root.child_token(), false, move |ctx| {
            dispatch(ctx, routes, signal, leases)
        });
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
                route.enter_standby(&ctx);
                route.earliest_wake = None;
                // A lost session must not shorten an outstanding retry delay.
                if route.failures == 0 {
                    route.due = now;
                }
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
            Some(route) = active.next(), if !active.is_empty() => {
                if !route.retired {
                    idle.push(route);
                } else if idle.is_empty() && active.is_empty() {
                    break;
                }
            },
            _ = signal.notified() => {},
            _ = async { if let Some(at) = next { tokio::time::sleep_until(at).await } }, if next.is_some() => {},
            _ = async { if let Some(token) = session { token.cancelled().await } }, if watching => {},
        }
    }
    // Poll releases alongside in-flight passes. A slow channel cannot
    // keep an idle or already finished channel off its replacement server.
    futures::stream::iter(idle)
        .chain(active)
        .for_each_concurrent(None, |route| async move {
            if let Some(guard) = route.guard {
                guard.release().await;
            }
            route.trace.lock().state = Some(super::JobState::Finished);
        })
        .await;
    Ok(())
}

fn is_interruption(error: &anyhow::Error) -> bool {
    error
        .downcast_ref::<std::io::Error>()
        .is_some_and(|e| e.kind() == std::io::ErrorKind::Interrupted)
}

impl Route {
    fn interrupted(&self, outcome: &anyhow::Result<Option<Duration>>) -> bool {
        let Some(guard) = &self.guard else {
            return false;
        };
        if guard.lost().is_cancelled() {
            return true;
        }
        // A successor can claim the next generation before the keeper sees
        // the disconnect. A failed database query alone cannot prove that.
        let Err(error) = outcome else {
            return false;
        };
        matches!(
            error.downcast_ref::<super::FenceError>(),
            Some(super::FenceError::Fenced { name, held, .. })
                if name == &self.name && *held == guard.fence().generation()
        )
    }

    fn enter_standby(&self, ctx: &JobContext) {
        {
            let mut trace = self.trace.lock();
            trace.state = Some(super::JobState::Standby);
            trace.awaiting_first_pass = true;
        }
        self.refresh_parent_error(ctx);
    }

    fn refresh_parent_error(&self, ctx: &JobContext) {
        let Some(operations) = &self.operations else {
            return;
        };
        let outstanding = operations.iter().find_map(|handler| {
            let trace = handler.trace.lock();
            // The old error remains historical during startup jitter and
            // while the first pass of a new lease is in flight.
            let error = if trace.awaiting_first_pass {
                trace.lease_error.as_ref()
            } else {
                trace.last_error.as_ref()
            };
            error.map(|error| format!("{}: {error}", handler.name))
        });
        ctx.trace.lock().last_error = outstanding;
    }

    async fn run(mut self, ctx: JobContext, leases: Option<Arc<Leases>>) -> Self {
        self.earliest_wake = None;
        if self.fleet_wide
            && let Some(leases) = &leases
            && self.guard.is_none()
        {
            match leases.try_acquire(&self.name).await {
                Ok(guard) => {
                    self.trace.lock().lease_error = None;
                    self.guard = guard;
                }
                Err(error) => {
                    tracing::warn!(route = %self.name, %error, "handler lease unavailable");
                    self.trace.lock().lease_error = Some(format!("lease unavailable: {error}"));
                }
            }
            if self.guard.is_none() {
                self.enter_standby(&ctx);
                self.due = Instant::now() + leases.settings.standby_wait(&self.name);
                return self;
            }
            self.trace.lock().state = None;
            self.refresh_parent_error(&ctx);
            // Apply startup jitter on every acquisition, including takeover.
            let delay = self.cfg.first_delay(&self.name);
            if !delay.is_zero() {
                self.due = Instant::now() + delay;
                return self;
            }
        }
        if ctx.is_cancelled() {
            return self;
        }
        let mut pass = ctx.clone();
        pass.cancel = ctx.cancel.child_token();
        pass.trace = self.trace.clone();
        let version = pass.trace.lock().progress_version;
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
        // A cooperative cancellation is not a completed pass. The dispatcher
        // releases the guard during shutdown or observes its loss on the next poll.
        if ctx.is_cancelled()
            && let Ok(Err(error)) = &result
            && is_interruption(error)
        {
            measure.finish("interrupted", started.elapsed());
            return self;
        }
        // Panics always count as failures, even during a takeover.
        if let Ok(outcome) = &result
            && self.interrupted(outcome)
        {
            // A real delivery error can coincide with cancellation. Keep its
            // details visible without changing the handler's retry history.
            if let Err(error) = outcome
                && !is_interruption(error)
            {
                tracing::warn!(route = %self.name, error = %format_args!("{error:#}"),
                    "handler returned an error during lease loss");
            }
            measure.finish("interrupted", started.elapsed());
            self.enter_standby(&ctx);
            if let Some(guard) = self.guard.take()
                && !guard.lost().is_cancelled()
            {
                guard.release().await;
            }
            return self;
        }
        let now = Instant::now();
        let (outcome, error) = match result {
            Ok(Ok(delay)) => {
                if let Some(delay) = delay {
                    self.due = now + delay;
                    self.earliest_wake = Some(now + self.cfg.wake_min_gap);
                } else {
                    self.retired = true;
                }
                self.failures = 0;
                self.trace.lock().last_error = None;
                ("success", None)
            }
            Ok(Err(error)) => ("error", Some(format!("{error:#}"))),
            Err(panic) => ("panic", Some(panic)),
        };
        measure.finish(outcome, started.elapsed());
        if let Some(error) = error {
            self.failures = self.failures.saturating_add(1);
            if self.cfg.handoff_on_failure
                && let Some(leases) = &leases
                && let Some(guard) = self.guard.take()
            {
                guard.release().await;
                self.due = Instant::now() + leases.settings.handoff_wait(self.failures);
                self.trace.lock().state = Some(super::JobState::Standby);
            } else {
                self.due = now + self.cfg.wait_after_failure(self.failures);
            }
            tracing::warn!(route = %self.name, %error, "handler failed");
            self.trace.lock().last_error = Some(error);
        }
        if self.retired
            && let Some(guard) = self.guard.take()
        {
            Box::pin(guard.release()).await;
        }
        let first_pass = {
            let mut trace = self.trace.lock();
            if self.retired {
                trace.state = Some(super::JobState::Finished);
            }
            trace.passes += 1;
            trace.awaiting_first_pass = false;
            if trace.progress_version == version {
                // Named groups show timing on every operation. Other dispatchers
                // retain their compact fleet status and local file pass timings.
                trace.progress = Some(
                    if self.named_group || (!self.fleet_wide && self.operations.is_some()) {
                        format!(
                            "pass {} {outcome} in {} ms",
                            trace.passes,
                            started.elapsed().as_millis()
                        )
                    } else {
                        outcome.to_owned()
                    },
                );
            }
            trace.passes == 1
        };
        // Copy the detail straight into the parent report. Avoid keeping a
        // temporary copy or a trace lock while publishing the report.
        let report = |detail: &str| {
            let mut message = String::with_capacity(self.name.len() + 2 + detail.len());
            message.push_str(&self.name);
            message.push_str(": ");
            message.push_str(detail);
            message
        };
        let message = if self.operations.is_some() {
            // Preserve the first-pass marker under each file operation's lease name.
            if first_pass {
                tracing::info!(job = %self.name, "first pass done");
            }
            self.refresh_parent_error(&ctx);
            report(self.trace.lock().progress.as_deref().unwrap_or_default())
        } else {
            report(outcome)
        };
        ctx.progress(message);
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
    async fn media_routes_keep_separate_budgets_and_skip_ineligible_nodes() {
        let disabled = Jobs::new().with_fleet_jobs(false);
        disabled.register_media(
            "cleanup",
            PeriodicCfg::every(Duration::from_secs(1)),
            |_| async { panic!("ineligible") },
        );
        disabled.start_media_dispatcher();
        assert!(disabled.report().is_empty());
        assert_eq!(
            disabled.media_reports()[0].state,
            crate::JobState::StoodDown
        );

        let jobs = Jobs::new().with_first_pass_now(true);
        let cfg = PeriodicCfg::every(Duration::from_secs(1));
        jobs.register_media("blocked", cfg.clone(), |ctx| async move {
            ctx.cancel.cancelled().await;
            Ok(())
        });
        let (tx, mut rx) = unbounded_channel();
        jobs.register_media("cleanup", cfg, move |_| {
            tx.send(()).unwrap();
            async { Ok(()) }
        });
        jobs.start_media_dispatcher();
        jobs.start_media_dispatcher();
        assert_eq!(jobs.report().len(), 1);
        assert_eq!(jobs.media_reports().len(), 2);
        for _ in 0..2 {
            tokio::time::timeout(Duration::from_secs(3), rx.recv())
                .await
                .unwrap()
                .unwrap();
        }
        assert!(jobs.shutdown(Duration::from_secs(2)).await.is_empty());
    }

    #[tokio::test]
    async fn delivery_retries_until_drained_then_releases_only_its_own_lease() {
        let Some(pool) = catalyst_db::scratch::pool(4).await else {
            return;
        };
        let settings = LeaseSettings {
            namespace: format!("dispatcher-{}", uuid::Uuid::new_v4()),
            poll: Duration::from_millis(100),
            keepalive: Duration::from_secs(5),
        };
        let jobs = Jobs::with_leases(pool.clone(), settings.clone());
        let peer = Jobs::with_leases(pool.clone(), settings);
        let mut attempts = 0;
        let period = Duration::from_millis(20);
        jobs.register_delivery_until_drained("repair", PeriodicCfg::every(period), move |ctx| {
            assert!(ctx.fence().is_some());
            attempts += 1;
            std::future::ready(match attempts {
                1 => Err(anyhow::anyhow!("temporarily unavailable")),
                2 => Ok(std::ops::ControlFlow::Continue(())),
                _ => Ok(std::ops::ControlFlow::Break(())),
            })
        });
        jobs.register_delivery("sibling", PeriodicCfg::every(period), |_| async { Ok(()) });
        jobs.start_notification_dispatcher();
        tokio::time::timeout(Duration::from_secs(10), async {
            while jobs.delivery_reports()[0].state != crate::JobState::Finished {
                tokio::time::sleep(period).await;
            }
            let before = jobs.delivery_reports()[1].passes;
            while jobs.delivery_reports()[1].passes < before + 2 {
                tokio::time::sleep(period).await;
            }
        })
        .await
        .unwrap();
        let reports = jobs.delivery_reports();
        assert_eq!(reports[0].passes, 3);
        assert!(reports[0].last_error.is_none());
        let leases = peer.leases().unwrap();
        let repair = leases.try_acquire("repair").await.unwrap().unwrap();
        assert!(leases.try_acquire("sibling").await.unwrap().is_none());
        repair.release().await;
        assert!(jobs.shutdown(Duration::from_secs(3)).await.is_empty());
        assert!(peer.shutdown(Duration::from_secs(3)).await.is_empty());
        pool.close().await;
    }

    #[tokio::test]
    async fn failed_media_batch_hands_off_without_releasing_other_owners() {
        let Some(pool) = catalyst_db::scratch::pool(5).await else {
            return;
        };
        let settings = LeaseSettings {
            namespace: format!("handoff-{}", uuid::Uuid::new_v4()),
            poll: Duration::from_secs(10),
            ..Default::default()
        };
        let holder = Jobs::with_leases(pool.clone(), settings.clone());
        let peer = Jobs::with_leases(pool, settings);
        let cfg = PeriodicCfg::every(Duration::from_secs(300));
        holder.register_media_with_handoff("release", cfg.clone(), |_| async {
            anyhow::bail!("provider unavailable")
        });
        holder.register_media("retain", cfg.clone(), |_| async { Ok(()) });
        holder.start_media_dispatcher();
        tokio::time::timeout(Duration::from_secs(10), async {
            while !holder.media_reports().iter().all(|r| r.passes == 1) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            let reports = holder.media_reports();
            assert_eq!(reports[0].state, crate::JobState::Standby);
            assert_eq!(
                reports[0].last_error.as_deref(),
                Some("provider unavailable")
            );
            let leases = peer.leases().unwrap();
            assert!(leases.try_acquire("retain").await.unwrap().is_none());
            let claim = leases
                .try_acquire("release")
                .await
                .unwrap()
                .expect("handed off");
            claim.release().await;
        })
        .await
        .unwrap();
        assert!(holder.shutdown(Duration::from_secs(2)).await.is_empty());
        assert!(peer.shutdown(Duration::from_secs(2)).await.is_empty());
    }

    #[tokio::test]
    async fn local_group_keeps_failures_visible_while_healthy_operations_continue() {
        let jobs = Jobs::new();
        jobs.spawn_local_group("room", |group| {
            group.register(
                "inventory",
                PeriodicCfg::every(Duration::from_secs(60)),
                |_| async { anyhow::bail!("offline") },
            );
            group.register(
                "metadata",
                PeriodicCfg::every(Duration::from_millis(10)),
                |_| async { Ok(()) },
            );
        });
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if jobs
                    .local_group_reports()
                    .iter()
                    .any(|r| r.name == "metadata" && r.passes >= 2)
                    && jobs.report().iter().any(|r| {
                        r.name == "room" && r.last_error.as_deref() == Some("inventory: offline")
                    })
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert!(jobs.shutdown(Duration::from_secs(5)).await.is_empty());
    }

    #[tokio::test]
    async fn local_names_are_exclusive_across_all_report_sources_in_both_orders() {
        use std::panic::{AssertUnwindSafe, catch_unwind};
        for source in ["files", "delivery", "expiry", "cache", "task", "media"] {
            for local_first in [true, false] {
                for conflict in ["group", "operation"] {
                    let jobs = Jobs::new();
                    let every = Duration::from_secs(60);
                    let local = || {
                        jobs.spawn_local_group("group", |group| {
                            group.register("operation", PeriodicCfg::every(every), |_| async {
                                Ok(())
                            });
                        })
                    };
                    let other = || match source {
                        "files" => {
                            let mut files = crate::file_maintenance::FileMaintenance::default();
                            files.register(conflict, every, || async { Ok(String::new()) });
                            files.spawn(&jobs);
                        }
                        "media" => {
                            jobs.register_media(conflict, PeriodicCfg::every(every), |_| async {
                                Ok(())
                            })
                        }
                        "delivery" => {
                            jobs.register_delivery(conflict, PeriodicCfg::every(every), |_| async {
                                Ok(())
                            })
                        }
                        "expiry" => {
                            jobs.register_expiry(conflict, PeriodicCfg::every(every), |_| async {
                                Ok(())
                            })
                        }
                        "cache" => drop(jobs.reader_report(conflict)),
                        _ => {
                            jobs.spawn(conflict, |_| async { Ok(()) });
                        }
                    };
                    if local_first {
                        local();
                        assert!(catch_unwind(AssertUnwindSafe(other)).is_err());
                    } else {
                        other();
                        assert!(catch_unwind(AssertUnwindSafe(local)).is_err());
                        assert!(jobs.local_group_reports().is_empty());
                    }
                    jobs.shutdown(Duration::from_secs(1)).await;
                }
            }
        }
    }

    #[tokio::test]
    #[should_panic(expected = "group operation shadows dispatcher")]
    async fn a_local_operation_cannot_shadow_its_dispatcher() {
        Jobs::new().spawn_local_group("room", |group| {
            group.register(
                "room",
                PeriodicCfg::every(Duration::from_secs(5)),
                |_| async { Ok(()) },
            );
        });
    }

    #[tokio::test]
    async fn a_returning_maintenance_owner_reports_only_its_new_lease_failures() {
        use crate::file_maintenance::{FileMaintenance, NAME as MAINTENANCE};
        let Some(pool) = catalyst_db::scratch::pool(5).await else {
            return;
        };
        let settings = LeaseSettings {
            namespace: format!("maintenance-{}", uuid::Uuid::new_v4()),
            poll: Duration::from_millis(50),
            // Drive the keeper only after the peer has acquired the lease.
            keepalive: Duration::from_secs(60),
        };
        let owner = Jobs::with_leases(pool.clone(), settings.clone());
        let peer = Jobs::with_leases(pool.clone(), settings);
        let parent = || {
            owner
                .report()
                .into_iter()
                .find(|r| r.name == MAINTENANCE)
                .unwrap()
        };
        let (tx, mut started) = unbounded_channel();
        let mut files = FileMaintenance::default();
        files.register_shared("shared", Duration::from_millis(50), move |ctx| {
            let (finish, outcome) = tokio::sync::oneshot::channel::<anyhow::Result<String>>();
            tx.send((ctx.fence().unwrap().generation(), finish)).unwrap();
            async move {
                tokio::select! {
                    _ = ctx.cancel.cancelled() => Err(std::io::Error::from(std::io::ErrorKind::Interrupted).into()),
                    result = outcome => result?,
                }
            }
        });
        files.spawn(&owner);
        // Before the current-thread runtime polls the dispatcher, registration
        // must already distinguish a leased operation from a local one.
        let trace = owner.files.lock().handlers[0].trace.clone();
        assert!(trace.lock().awaiting_first_pass);

        tokio::time::timeout(Duration::from_secs(15), async {
            let (first, fail) = started.recv().await.unwrap();
            fail.send(Err(anyhow::anyhow!("old error"))).unwrap();
            // Keep the retry in flight until the keeper detects session loss.
            let (retry, _pending) = started.recv().await.unwrap();
            assert_eq!(retry, first);
            assert_eq!(parent().last_error.as_deref(), Some("shared: old error"));
            let leases = owner.leases().unwrap();
            sqlx::query("SELECT pg_terminate_backend($1,3000)")
                .bind(leases.backend_pid().await.unwrap())
                .execute(&pool)
                .await
                .unwrap();

            let (tx, mut acquired) = unbounded_channel();
            let mut files = FileMaintenance::default();
            files.register_shared("shared", Duration::from_secs(60), move |ctx| {
                tx.send(ctx.fence().unwrap().generation()).unwrap();
                async { Ok("clean".into()) }
            });
            files.spawn(&peer);
            let second = acquired.recv().await.unwrap();
            assert!(second > first);
            while peer.file_maintenance_reports()[0].passes == 0 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            assert!(peer.file_maintenance_reports()[0].last_error.is_none());
            leases.keepalive_once().await;
            while owner.file_maintenance_reports()[0].state != crate::JobState::Standby {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            assert!(parent().last_error.is_none());
            assert!(peer.shutdown(Duration::from_secs(3)).await.is_empty());

            let (third, finish) = started.recv().await.unwrap();
            assert!(third > second);
            let operation = &owner.file_maintenance_reports()[0];
            assert_eq!(operation.state, crate::JobState::Running);
            assert_eq!(operation.last_error.as_deref(), Some("old error"));
            assert_eq!(parent().passes, 1);
            assert!(parent().last_error.is_none());
            finish.send(Err(anyhow::anyhow!("new error"))).unwrap();
            while parent().passes < 2 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            assert_eq!(parent().last_error.as_deref(), Some("shared: new error"));
            assert!(owner.shutdown(Duration::from_secs(3)).await.is_empty());
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn standby_keeps_pass_history_without_reporting_it_as_a_parent_failure() {
        let jobs = Jobs::new();
        let cfg = PeriodicCfg::every(Duration::from_secs(60));
        jobs.register_delivery("shared", cfg.clone(), |_| async {
            anyhow::bail!("new failure")
        });
        jobs.register_delivery("local", cfg, |_| async { Ok(()) });
        let (shared, local) = {
            let mut routes = jobs.deliveries.lock();
            routes.report_operations();
            let local = routes.pending.pop().unwrap();
            (routes.pending.pop().unwrap(), local)
        };
        let ctx = JobContext {
            cancel: jobs.root_token().child_token(),
            trace: Arc::default(),
            name: Arc::from("parent"),
            lease: None,
        };
        shared.trace.lock().last_error = Some("failed".into());
        local.trace.lock().last_error = Some("busy".into());
        shared.refresh_parent_error(&ctx);
        assert_eq!(
            ctx.trace.lock().last_error.as_deref(),
            Some("shared: failed")
        );
        shared.enter_standby(&ctx);
        assert_eq!(ctx.trace.lock().last_error.as_deref(), Some("local: busy"));
        local.trace.lock().last_error = None;
        local.refresh_parent_error(&ctx);
        assert!(ctx.trace.lock().last_error.is_none());
        assert_eq!(shared.trace.lock().last_error.as_deref(), Some("failed"));
        shared.trace.lock().lease_error = Some("offline".into());
        shared.enter_standby(&ctx);
        assert_eq!(
            ctx.trace.lock().last_error.as_deref(),
            Some("shared: offline")
        );
        shared.trace.lock().lease_error = None;
        shared.enter_standby(&ctx);
        assert!(ctx.trace.lock().last_error.is_none());

        // A sibling may finish between acquisition and the next shared pass.
        shared.trace.lock().state = None;
        shared.refresh_parent_error(&ctx);
        assert!(ctx.trace.lock().last_error.is_none());
        local.refresh_parent_error(&ctx);
        assert!(ctx.trace.lock().last_error.is_none());
        assert_eq!(shared.trace.lock().last_error.as_deref(), Some("failed"));

        shared.run(ctx.clone(), None).await;
        assert_eq!(
            ctx.trace.lock().last_error.as_deref(),
            Some("shared: new failure")
        );
    }

    #[tokio::test(start_paused = true)]
    async fn adaptive_expiry_keeps_idle_delay_and_retries_on_the_configured_interval() {
        let jobs = Jobs::new();
        let (tx, mut rx) = unbounded_channel();
        let start = Instant::now();
        let active = Duration::from_secs(5);
        let mut attempt = 0;
        jobs.register_expiry_with_delay("adaptive", PeriodicCfg::every(active), move |_| {
            tx.send(start.elapsed().as_secs()).unwrap();
            attempt += 1;
            std::future::ready(match attempt {
                1 => Ok(Duration::from_secs(30)),
                2 => Err(anyhow::anyhow!("transient error")),
                _ => Ok(active),
            })
        });
        jobs.start_expiry_dispatcher();
        for due in [0, 30, 35, 40] {
            assert_eq!(rx.recv().await, Some(due));
        }
        assert_eq!(jobs.report().len(), 1);
        assert_eq!(jobs.report()[0].name, EXPIRY);
        assert_eq!(jobs.expiry_reports()[0].passes, 4);
        assert!(jobs.expiry_reports()[0].last_error.is_none());
        assert!(jobs.shutdown(Duration::from_secs(1)).await.is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn expiry_batches_can_outlast_one_deadline_and_retry_a_stalled_batch() {
        let jobs = Jobs::new();
        let (tx, mut rx) = unbounded_channel();
        let mut attempt = 0;
        jobs.register_expiry_with_delay(
            "retention",
            PeriodicCfg::every(Duration::from_secs(5)).with_error_backoff(Duration::from_secs(60)),
            move |_| {
                attempt += 1;
                let pass = attempt;
                tx.send(Instant::now()).unwrap();
                async move {
                    if pass == 3 {
                        std::future::pending::<()>().await;
                    }
                    tokio::time::sleep(Duration::from_secs(40)).await;
                    Ok(crate::expiry_batch_delay(
                        pass < 4,
                        Duration::from_secs(3600),
                    ))
                }
            },
        );
        jobs.start_expiry_dispatcher();
        let mut previous = rx.recv().await.unwrap();
        for delay_ms in [40_010, 40_010, 65_000, 3_640_000] {
            let now = rx.recv().await.unwrap();
            assert_eq!(now - previous, Duration::from_millis(delay_ms));
            previous = now;
        }
        assert_eq!(jobs.expiry_reports()[0].passes, 4);
        assert!(jobs.expiry_reports()[0].last_error.is_none());
        assert!(jobs.shutdown(Duration::from_secs(1)).await.is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn expiry_deadlines_do_not_delay_peers_or_start_notification_work() {
        let jobs = Jobs::new();
        let cfg = PeriodicCfg::every(Duration::from_secs(25));
        jobs.register_expiry("slow", cfg.clone(), |_| std::future::pending());
        let (tx, mut rx) = unbounded_channel();
        jobs.register_expiry("peer", cfg.after_first_interval(), move |_| {
            tx.send(Instant::now()).unwrap();
            std::future::ready(Ok(()))
        });
        let start = Instant::now();
        jobs.start_expiry_dispatcher();
        jobs.start_expiry_dispatcher();
        assert_eq!(jobs.report().len(), 1);
        assert_eq!(jobs.report()[0].name, EXPIRY);
        assert!(jobs.delivery_names().is_empty());
        for seconds in [25, 50, 75] {
            assert_eq!(
                rx.recv().await.unwrap() - start,
                Duration::from_secs(seconds)
            );
        }
        let reports = jobs.expiry_reports();
        assert_eq!(reports[0].passes, 1);
        assert_eq!(
            reports[0].last_error.as_deref(),
            Some("expiry pass timed out")
        );
        assert_eq!(reports[1].passes, 3);
        assert!(jobs.shutdown(Duration::from_secs(1)).await.is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn shutdown_does_not_record_an_incomplete_expiry_pass() {
        let jobs = Jobs::new();
        let (tx, mut rx) = unbounded_channel();
        jobs.register_expiry(
            "pending",
            PeriodicCfg::every(Duration::from_secs(60)),
            move |_| {
                tx.send(()).unwrap();
                std::future::pending()
            },
        );
        jobs.start_expiry_dispatcher();
        rx.recv().await.unwrap();
        assert!(jobs.shutdown(Duration::from_secs(1)).await.is_empty());
        let report = &jobs.expiry_reports()[0];
        assert_eq!(report.passes, 0);
        assert!(report.last_error.is_none());
    }

    #[tokio::test]
    async fn lease_loss_interrupts_an_expiry_pass_and_reacquisition_restarts_it() {
        let Some(pool) = catalyst_db::scratch::pool(4).await else {
            return;
        };
        let settings = LeaseSettings {
            namespace: format!("expiry-{}", uuid::Uuid::new_v4()),
            poll: Duration::from_millis(100),
            // Keep the background keeper idle until the peer owns the lease
            // and the test drives loss detection with keepalive_once().
            keepalive: Duration::from_secs(60),
        };
        let jobs = Jobs::with_leases(pool.clone(), settings.clone());
        let peer = Arc::new(Leases::new(pool.clone(), settings));
        let name = "opensea-cache-expiry";
        let (tx, mut rx) = unbounded_channel();
        jobs.register_expiry(
            name,
            PeriodicCfg::every(Duration::from_secs(3600)),
            move |ctx| {
                tx.send(ctx.cancel).unwrap();
                std::future::pending()
            },
        );
        jobs.start_expiry_dispatcher();
        let leases = jobs.leases().unwrap();
        tokio::time::timeout(Duration::from_secs(10), async {
            let first = rx.recv().await.unwrap();
            assert!(!first.is_cancelled());
            sqlx::query("SELECT pg_terminate_backend($1,3000)")
                .bind(leases.backend_pid().await.unwrap())
                .execute(&pool)
                .await
                .unwrap();
            // Hold the lease elsewhere before waking the old owner so standby
            // remains observable even if it retries immediately.
            let guard = peer.try_acquire(name).await.unwrap().unwrap();
            leases.keepalive_once().await;
            first.cancelled().await;
            while jobs.expiry_reports()[0].state != crate::JobState::Standby {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            let report = &jobs.expiry_reports()[0];
            assert_eq!(report.passes, 0);
            assert!(report.last_error.is_none());
            guard.release().await;

            // No completed pass or backoff should delay the next acquisition.
            let second = rx.recv().await.unwrap();
            assert!(!second.is_cancelled());
            assert_eq!(jobs.expiry_reports()[0].passes, 0);
        })
        .await
        .unwrap();
        assert!(jobs.shutdown(Duration::from_secs(2)).await.is_empty());
    }

    #[tokio::test]
    async fn leased_group_failure_does_not_block_a_healthy_sibling() {
        let Some(pool) = catalyst_db::scratch::pool(4).await else {
            return;
        };
        let jobs = Jobs::with_leases(
            pool,
            LeaseSettings {
                namespace: format!("group-{}", uuid::Uuid::new_v4()),
                ..Default::default()
            },
        );
        jobs.spawn_leased_group("group", |group| {
            group.register(
                "failed",
                PeriodicCfg::every(Duration::from_secs(60)),
                |ctx| async move {
                    assert!(ctx.fence().is_some());
                    anyhow::bail!("failed operation")
                },
            );
            group.register(
                "healthy",
                PeriodicCfg::every(Duration::from_millis(20)),
                |ctx| async move {
                    assert!(ctx.fence().is_some());
                    Ok(())
                },
            );
        });
        tokio::time::timeout(Duration::from_secs(10), async {
            let mut before = None;
            loop {
                let reports = jobs.group_reports();
                if reports[0]
                    .last_error
                    .as_deref()
                    .is_some_and(|e| e.contains("failed operation"))
                {
                    let healthy = &reports[1];
                    assert!(healthy.last_error.is_none());
                    if healthy.passes > *before.get_or_insert(healthy.passes) {
                        break;
                    }
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert!(jobs.shutdown(Duration::from_secs(2)).await.is_empty());
    }

    #[tokio::test]
    async fn leased_group_takes_over_each_legacy_job_independently() {
        let Some(pool) = catalyst_db::scratch::pool(5).await else {
            return;
        };
        let settings = LeaseSettings {
            namespace: format!("group-{}", uuid::Uuid::new_v4()),
            poll: Duration::from_millis(100),
            ..Default::default()
        };
        let old = Jobs::with_leases(pool.clone(), settings.clone());
        let new = Jobs::with_leases(pool, settings)
            .with_fleet_jobs(false)
            .with_standby_jobs(&["held", "free"]);
        let cfg = PeriodicCfg::every(Duration::from_secs(300));
        let (tx, mut rx) = unbounded_channel();
        let first = tx.clone();
        old.spawn_periodic_leased("held", cfg.clone(), move |ctx| {
            first
                .send(("old", ctx.fence().unwrap().generation()))
                .unwrap();
            std::future::ready(Ok(()))
        });
        tokio::time::timeout(Duration::from_secs(10), async {
            let (name, generation) = rx.recv().await.unwrap();
            assert_eq!(name, "old");
            new.spawn_leased_group("group", |group| {
                for name in ["held", "free", "disabled"] {
                    let tx = tx.clone();
                    group.register(name, cfg.clone(), move |ctx| {
                        tx.send((name, ctx.fence().unwrap().generation())).unwrap();
                        std::future::ready(Ok(()))
                    });
                }
            });
            new.verify_lease_names().await.unwrap();
            assert_eq!(rx.recv().await.unwrap().0, "free");
            // The body signals before its report is published.
            let reports = loop {
                let reports = new.group_reports();
                if reports[1].passes > 0 {
                    break reports;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            };
            let progress = reports[1].progress.as_deref().unwrap();
            assert!(progress.starts_with("pass 1 success in ") && progress.ends_with(" ms"));
            assert!(new.local_group_reports().is_empty());
            assert!(reports.iter().all(|op| op.fleet_wide));
            assert_eq!(reports[0].state, crate::JobState::Standby);
            assert_eq!(reports[2].state, crate::JobState::StoodDown);
            assert!(old.shutdown(Duration::from_secs(2)).await.is_empty());
            let (name, successor) = rx.recv().await.unwrap();
            assert_eq!(name, "held");
            assert!(successor > generation);
        })
        .await
        .unwrap();
        assert!(new.shutdown(Duration::from_secs(2)).await.is_empty());
    }

    #[tokio::test]
    async fn media_standby_takes_only_cleanup_from_the_old_worker() {
        let Some(pool) = catalyst_db::scratch::pool(5).await else {
            return;
        };
        let settings = LeaseSettings {
            namespace: format!("media-{}", uuid::Uuid::new_v4()),
            poll: Duration::from_millis(100),
            ..Default::default()
        };
        let old = Jobs::with_leases(pool.clone(), settings.clone());
        let new = Jobs::with_leases(pool, settings)
            .with_fleet_jobs(false)
            .with_standby_jobs(&["shared", "other"]);
        let cfg = PeriodicCfg::every(Duration::from_secs(300));
        let (tx, mut rx) = unbounded_channel();
        let first = tx.clone();
        old.spawn_periodic_leased("shared", cfg.clone(), move |_| {
            first.send("old").unwrap();
            std::future::ready(Ok(()))
        });
        tokio::time::timeout(Duration::from_secs(10), async {
            assert_eq!(rx.recv().await, Some("old"));
            for name in ["shared", "other", "primary-only"] {
                let tx = tx.clone();
                new.register_media(name, cfg.clone(), move |_| {
                    tx.send(name).unwrap();
                    std::future::ready(Ok(()))
                });
            }
            new.verify_lease_names().await.unwrap();
            new.start_media_dispatcher();
            assert_eq!(new.media_reports()[2].state, crate::JobState::StoodDown);
            assert_eq!(rx.recv().await, Some("other"));
            assert_eq!(new.media_reports()[0].state, crate::JobState::Standby);
            assert!(old.shutdown(Duration::from_secs(2)).await.is_empty());
            assert_eq!(rx.recv().await, Some("shared"));
        })
        .await
        .unwrap();
        assert!(new.shutdown(Duration::from_secs(2)).await.is_empty());
    }

    #[tokio::test]
    async fn expiry_respects_the_previous_workers_lease_during_rollout() {
        let Some(pool) = catalyst_db::scratch::pool(5).await else {
            return;
        };
        let settings = LeaseSettings {
            namespace: format!("expiry-{}", uuid::Uuid::new_v4()),
            poll: Duration::from_millis(100),
            ..Default::default()
        };
        let old = Jobs::with_leases(pool.clone(), settings.clone());
        let new = Jobs::with_leases(pool, settings);
        let cfg = PeriodicCfg::every(Duration::from_secs(300));
        let (tx, mut rx) = unbounded_channel();
        let first = tx.clone();
        old.spawn_periodic_leased("shared", cfg.clone(), move |_| {
            first.send("old").unwrap();
            std::future::ready(Ok(()))
        });
        tokio::time::timeout(Duration::from_secs(10), async {
            assert_eq!(rx.recv().await, Some("old"));
            for name in ["shared", "other"] {
                let tx = tx.clone();
                new.register_expiry(name, cfg.clone(), move |_| {
                    tx.send(name).unwrap();
                    std::future::ready(Ok(()))
                });
            }
            new.verify_lease_names().await.unwrap();
            new.start_expiry_dispatcher();
            assert_eq!(rx.recv().await, Some("other"));
            assert_eq!(new.expiry_reports()[0].state, crate::JobState::Standby);
            assert!(old.shutdown(Duration::from_secs(2)).await.is_empty());
            assert_eq!(rx.recv().await, Some("shared"));
        })
        .await
        .unwrap();
        assert!(new.shutdown(Duration::from_secs(2)).await.is_empty());
    }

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
        let reports = jobs.delivery_reports();
        let recovered = reports.iter().find(|r| r.name == "retry").unwrap();
        assert_eq!(recovered.passes, 3);
        assert!(recovered.last_error.is_none());
        assert!(jobs.shutdown(Duration::from_secs(10)).await.is_empty());
    }

    #[tokio::test]
    async fn row_claims_can_run_on_two_workers_with_route_leases_enabled() {
        let Some(pool) = catalyst_db::scratch::pool(3).await else {
            return;
        };
        let settings = LeaseSettings {
            namespace: format!("claimed-{}", uuid::Uuid::new_v4()),
            poll: Duration::from_millis(50),
            keepalive: Duration::from_secs(60),
        };
        let first = Jobs::with_leases(pool.clone(), settings.clone());
        let second = Jobs::with_leases(pool, settings);
        let (tx, mut rx) = unbounded_channel();
        for (id, jobs) in [(1, &first), (2, &second)] {
            let tx = tx.clone();
            jobs.register_claimed_delivery(
                "claimed",
                PeriodicCfg::every(Duration::from_secs(60)),
                move |ctx| {
                    assert!(ctx.lease().is_none());
                    tx.send(id).unwrap();
                    async { Ok(Duration::from_secs(60)) }
                },
            );
            jobs.start_notification_dispatcher();
        }
        let workers = tokio::time::timeout(Duration::from_secs(5), async {
            (rx.recv().await.unwrap(), rx.recv().await.unwrap())
        })
        .await
        .unwrap();
        assert_ne!(workers.0, workers.1);
        for jobs in [&first, &second] {
            assert!(jobs.shutdown(Duration::from_secs(2)).await.is_empty());
        }
    }

    #[tokio::test]
    async fn api_only_replicas_start_no_dispatcher() {
        let jobs = Jobs::new().with_fleet_jobs(false);
        jobs.register_claimed_delivery(
            "claimed",
            PeriodicCfg::every(Duration::from_secs(60)),
            |_| async { panic!("ineligible claimed route") },
        );
        jobs.register_delivery(
            "test",
            PeriodicCfg::every(Duration::from_secs(60)),
            |_| async {
                panic!("ineligible route");
            },
        );
        jobs.register_expiry(
            "expiry",
            PeriodicCfg::every(Duration::from_secs(60)),
            |_| async {
                panic!("ineligible expiry");
            },
        );
        jobs.start_expiry_dispatcher();
        jobs.start_notification_dispatcher();
        assert!(jobs.report().is_empty());
        assert_eq!(jobs.expiry_reports()[0].state, crate::JobState::StoodDown);
        let reports = jobs.delivery_reports();
        assert_eq!(reports.len(), 2);
        for report in reports {
            assert_eq!(report.state, crate::JobState::StoodDown);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn wakes_during_a_pass_coalesce_respect_the_gap_and_keep_the_returned_deadline() {
        let jobs = Jobs::new();
        let (tx, mut events) = unbounded_channel();
        let start = Instant::now();
        let cfg = PeriodicCfg::every(Duration::from_secs(60))
            .with_wake("fold")
            .with_batched_wakes();
        jobs.register_delivery_with_delay("fold", cfg, move |_| {
            tx.send(start.elapsed().as_secs()).unwrap();
            async {
                tokio::time::sleep(Duration::from_secs(2)).await;
                Ok(Duration::from_secs(23))
            }
        });
        let wake = jobs.deliveries.lock().pending[0].wake.clone().unwrap();
        jobs.start_notification_dispatcher();
        assert_eq!(events.recv().await, Some(0));
        for _ in 0..100 {
            wake.notify_one();
        }
        assert_eq!(events.recv().await, Some(17));
        assert_eq!(events.recv().await, Some(42));
        assert!(jobs.shutdown(Duration::from_secs(5)).await.is_empty());
    }

    #[test]
    fn cooperative_interruption_can_carry_progress_without_becoming_a_delivery_error() {
        let interrupted = anyhow::Error::new(std::io::Error::from(std::io::ErrorKind::Interrupted))
            .context("3 rows passed before interruption");
        assert!(is_interruption(&interrupted));
        let failed = anyhow::Error::new(std::io::Error::from(std::io::ErrorKind::TimedOut));
        assert!(!is_interruption(&failed));
    }

    #[tokio::test(start_paused = true)]
    async fn interrupted_shutdown_preserves_the_last_failure() {
        let jobs = Jobs::new();
        let (tx, mut rx) = unbounded_channel();
        let mut first = true;
        jobs.register_delivery(
            "partial",
            PeriodicCfg::every(Duration::from_secs(1)),
            move |ctx| {
                let fail = std::mem::take(&mut first);
                let tx = tx.clone();
                async move {
                    if fail {
                        anyhow::bail!("previous failure");
                    }
                    tx.send(()).unwrap();
                    ctx.interruptible(std::future::pending::<()>()).await?;
                    Ok(())
                }
            },
        );
        jobs.start_notification_dispatcher();
        rx.recv().await.unwrap();
        assert!(jobs.shutdown(Duration::from_secs(1)).await.is_empty());
        let report = &jobs.delivery_reports()[0];
        assert_eq!(report.passes, 1);
        assert_eq!(report.last_error.as_deref(), Some("previous failure"));
    }

    #[tokio::test(start_paused = true)]
    async fn handler_panic_retains_its_own_error_and_other_handlers_keep_running() {
        let jobs = Jobs::new();
        let cfg = PeriodicCfg::every(Duration::from_secs(5));
        jobs.register_delivery("bad", cfg.clone(), |_| async { panic!("broken handler") });
        let (tx, mut rx) = unbounded_channel();
        jobs.register_delivery("healthy", cfg, move |ctx| {
            ctx.progress("delivered");
            tx.send(()).unwrap();
            std::future::ready(Ok(()))
        });
        jobs.start_notification_dispatcher();
        for _ in 0..2 {
            rx.recv().await.unwrap();
        }
        tokio::task::yield_now().await;
        let rows = jobs.delivery_reports();
        assert!(rows[0].passes >= 1);
        assert!(
            rows[0]
                .last_error
                .as_ref()
                .unwrap()
                .contains("broken handler")
        );
        assert_eq!(rows[1].passes, 2);
        assert!(rows[1].last_error.is_none());
        assert_eq!(rows[1].progress.as_deref(), Some("delivered"));
        assert!(jobs.shutdown(Duration::from_secs(5)).await.is_empty());
    }

    #[tokio::test]
    async fn session_loss_preserves_the_retry_deadline_and_failure_count() {
        let Some(pool) = catalyst_db::scratch::pool(4).await else {
            return;
        };
        let jobs = Jobs::with_leases(
            pool.clone(),
            LeaseSettings {
                namespace: format!("retry-{}", uuid::Uuid::new_v4()),
                ..Default::default()
            },
        );
        let period = Duration::from_millis(300);
        let (tx, mut rx) = unbounded_channel();
        jobs.register_delivery(
            "failing",
            PeriodicCfg::every(period).with_error_backoff(Duration::from_secs(5)),
            move |_| {
                tx.send(Instant::now()).unwrap();
                std::future::ready(Err(anyhow::anyhow!("retry")))
            },
        );
        jobs.start_notification_dispatcher();
        tokio::time::timeout(Duration::from_secs(10), async {
            let first = rx.recv().await.unwrap();
            let leases = jobs.leases().unwrap();
            sqlx::query("SELECT pg_terminate_backend($1,3000)")
                .bind(leases.backend_pid().await.unwrap())
                .execute(&pool)
                .await
                .unwrap();
            leases.keepalive_once().await;
            let second = rx.recv().await.unwrap();
            let third = rx.recv().await.unwrap();
            assert!(second.duration_since(first) >= period);
            assert!(third.duration_since(second) >= period * 2);
        })
        .await
        .unwrap();
        assert!(jobs.shutdown(Duration::from_secs(5)).await.is_empty());
    }

    #[tokio::test]
    async fn lease_loss_during_interruptible_work_preserves_retry_history() {
        let Some(pool) = catalyst_db::scratch::pool(4).await else {
            return;
        };
        #[derive(Clone, Default)]
        struct Logs(Arc<parking_lot::Mutex<Vec<u8>>>);

        impl std::io::Write for Logs {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                self.0.lock().extend_from_slice(bytes);
                Ok(bytes.len())
            }

            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }

        // This current-thread test drives both passes under the same subscriber.
        let logs = Logs::default();
        let sink = logs.clone();
        let subscriber = tracing_subscriber::fmt()
            .with_writer(move || sink.clone())
            .with_ansi(false)
            .without_time()
            .with_max_level(tracing::Level::WARN)
            .finish();
        let _guard = tracing::subscriber::set_default(subscriber);
        // Prevent a callsite visited by another test from caching disabled interest.
        let _second = tracing::Dispatch::new(tracing::subscriber::NoSubscriber::default());
        let warning = "handler returned an error during lease loss";
        lose_lease_while_parked(pool.clone(), true).await;
        let quiet = String::from_utf8(std::mem::take(&mut *logs.0.lock())).unwrap();
        assert!(!quiet.contains(warning), "{quiet}");
        lose_lease_while_parked(pool, false).await;
        let failed = String::from_utf8(std::mem::take(&mut *logs.0.lock())).unwrap();
        assert!(
            failed.contains(warning) && failed.contains("delivery failed"),
            "{failed}"
        );
    }

    async fn lose_lease_while_parked(pool: sqlx::PgPool, cooperative: bool) {
        use anyhow::Context;
        let owner = Arc::new(Leases::new(
            pool.clone(),
            LeaseSettings {
                namespace: format!("interrupt-{}", uuid::Uuid::new_v4()),
                ..Default::default()
            },
        ));
        let jobs = Jobs::new();
        let started = Arc::new(Notify::new());
        let signal = started.clone();
        jobs.register_delivery(
            "mail",
            PeriodicCfg::every(Duration::from_secs(60)),
            move |ctx| {
                let signal = signal.clone();
                async move {
                    signal.notify_one();
                    let result = ctx.interruptible(std::future::pending::<()>()).await;
                    if cooperative {
                        result.context("3 rows passed before interruption")
                    } else {
                        anyhow::bail!("delivery failed")
                    }
                }
            },
        );
        // Drive one pass so a fast reacquisition cannot hide the standby state.
        let mut route = jobs.deliveries.lock().pending.pop().unwrap();
        route.guard = Some(owner.try_acquire("mail").await.unwrap().unwrap());
        route.failures = 2;
        {
            let mut trace = route.trace.lock();
            trace.passes = 3;
            trace.last_error = Some("previous failure".into());
        }
        let ctx = JobContext {
            cancel: jobs.root_token().child_token(),
            trace: Arc::default(),
            name: Arc::from(NAME),
            lease: None,
        };
        let lose_lease = async {
            started.notified().await;
            sqlx::query("SELECT pg_terminate_backend($1,3000)")
                .bind(owner.backend_pid().await.unwrap())
                .execute(&pool)
                .await
                .unwrap();
            owner.keepalive_once().await;
        };
        let (route, ()) = tokio::time::timeout(Duration::from_secs(10), async {
            tokio::join!(route.run(ctx, Some(owner.clone())), lose_lease)
        })
        .await
        .unwrap();
        assert!(route.guard.is_none());
        assert_eq!(route.failures, 2);
        let report = &jobs.delivery_reports()[0];
        assert_eq!(report.state, crate::JobState::Standby);
        assert_eq!(report.passes, 3);
        assert_eq!(report.last_error.as_deref(), Some("previous failure"));
    }

    #[tokio::test]
    async fn a_new_fence_interrupts_the_pass_before_keepalive_detects_session_loss() {
        use anyhow::Context;
        let Some(pool) = catalyst_db::scratch::pool(4).await else {
            return;
        };
        let settings = LeaseSettings {
            namespace: format!("fence-{}", uuid::Uuid::new_v4()),
            ..Default::default()
        };
        // Drive the route without a background keeper so the old owner can
        // only learn about the takeover from the transaction's fence check.
        let owner = Arc::new(Leases::new(pool.clone(), settings.clone()));
        let successor = Arc::new(Leases::new(pool.clone(), settings));
        let guard = owner.try_acquire("mail").await.unwrap().unwrap();
        let pid = owner.backend_pid().await.unwrap();
        sqlx::query("SELECT pg_terminate_backend($1,3000)")
            .bind(pid)
            .execute(&pool)
            .await
            .unwrap();
        let next = successor.try_acquire("mail").await.unwrap().unwrap();
        assert!(!guard.lost().is_cancelled());

        let jobs = Jobs::new();
        jobs.register_delivery(
            "mail",
            PeriodicCfg::every(Duration::from_secs(60)),
            move |ctx| {
                let pool = pool.clone();
                async move {
                    let mut tx = pool.begin().await?;
                    ctx.check_fence(&mut tx).await.context("committing mail")?;
                    tx.commit().await?;
                    Ok(())
                }
            },
        );
        let mut route = jobs.deliveries.lock().pending.pop().unwrap();
        route.guard = Some(guard);
        let db_error = crate::FenceError::Database(sqlx::Error::PoolTimedOut);
        assert!(!route.interrupted(&Err(db_error.into())));
        route.failures = 2;
        route.trace.lock().last_error = Some("previous failure".into());
        let due = route.due;
        let ctx = JobContext {
            cancel: jobs.root_token().child_token(),
            trace: Arc::default(),
            name: Arc::from(NAME),
            lease: None,
        };
        let route = route.run(ctx, Some(owner.clone())).await;
        assert!(route.guard.is_none());
        assert!(owner.held().is_empty());
        assert_eq!(route.failures, 2);
        assert_eq!(route.due, due);
        let report = &jobs.delivery_reports()[0];
        assert_eq!(report.state, crate::JobState::Standby);
        assert_eq!(report.passes, 0);
        assert_eq!(report.last_error.as_deref(), Some("previous failure"));
        next.release().await;
    }

    #[tokio::test]
    async fn session_loss_rearms_idle_and_busy_routes_and_shutdown_releases_idle_first() {
        let Some(pool) = catalyst_db::scratch::pool(4).await else {
            return;
        };
        let recorder = dcl_metrics::Registry::new(&[crate::instrumentation::FAMILIES])
            .unwrap()
            .builder(dcl_metrics::PrometheusBuilder::new())
            .unwrap()
            .build_recorder();
        let _local = dcl_metrics::set_default_local_recorder(&recorder);
        let jobs = Jobs::with_leases(
            pool.clone(),
            LeaseSettings {
                namespace: format!("drain-{}", uuid::Uuid::new_v4()),
                ..Default::default()
            },
        );
        let (tx, mut rx) = unbounded_channel();
        let finish = Arc::new(Notify::new());
        for name in ["busy", "idle"] {
            let tx = tx.clone();
            let finish = finish.clone();
            let mut first = true;
            jobs.register_delivery_with_delay(
                name,
                PeriodicCfg::every(Duration::from_millis(150)).after_first_interval(),
                move |ctx| {
                    let first = std::mem::take(&mut first);
                    let finish = finish.clone();
                    let tx = tx.clone();
                    async move {
                        tx.send((name, Instant::now())).unwrap();
                        if name == "busy" {
                            ctx.cancel.cancelled().await;
                            if first {
                                anyhow::bail!("cancelled by lease loss");
                            }
                            finish.notified().await;
                        }
                        Ok(Duration::from_secs(600))
                    }
                },
            );
        }
        jobs.start_notification_dispatcher();
        let leases = jobs.leases().unwrap();
        tokio::time::timeout(Duration::from_secs(15), async {
            for _ in 0..2 {
                rx.recv().await.unwrap();
            }
            let pid = leases.backend_pid().await.unwrap();
            sqlx::query("SELECT pg_terminate_backend($1,3000)")
                .bind(pid)
                .execute(&pool)
                .await
                .unwrap();
            let lost = Instant::now();
            leases.keepalive_once().await;
            let mut names = Vec::new();
            for _ in 0..2 {
                let (name, at) = rx.recv().await.unwrap();
                assert!(at.duration_since(lost) >= Duration::from_millis(150));
                names.push(name);
            }
            names.sort();
            assert_eq!(names, ["busy", "idle"]);
            let busy = jobs
                .delivery_reports()
                .into_iter()
                .find(|r| r.name == "busy")
                .unwrap();
            assert_eq!(busy.passes, 0, "a cancelled pass did not complete");
            assert!(busy.last_error.is_none());
            let metrics = recorder.handle().render();
            assert!(
                metrics.contains(r#"dcl_job_runs_total{worker="busy",outcome="interrupted"} 1"#)
            );
            assert!(!metrics.contains(r#"dcl_job_runs_total{worker="busy",outcome="error"}"#));
            let drain = async {
                while leases.held().iter().any(|n| n == "idle") {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                assert_eq!(leases.held(), vec!["busy"]);
                finish.notify_one();
            };
            let (aborted, ()) = tokio::join!(jobs.shutdown(Duration::from_secs(5)), drain);
            assert!(aborted.is_empty());
        })
        .await
        .unwrap();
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
        // Emulate a failed connection followed by a successful poll while
        // the legacy server still owns this lease. No handler has run yet.
        let ws = owner.deliveries.lock().handlers[0].trace.clone();
        ws.lock().lease_error = Some("lease unavailable".into());
        assert!(owner.delivery_reports()[0].last_error.is_some());
        owner.start_notification_dispatcher();
        tokio::time::timeout(Duration::from_secs(5), async {
            while ws.lock().lease_error.is_some() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let standby_report = &owner.delivery_reports()[0];
        assert_eq!(standby_report.state, crate::JobState::Standby);
        assert!(standby_report.last_error.is_none());
        assert_eq!(standby_report.passes, 0);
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
