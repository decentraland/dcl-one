//! Root-owned process fencing. The row stores no native or selected assignment state.
use crate::comms::interfaces::{PulseGeneration, PulseGenerationBinding};
use anyhow::Context;
use sqlx::{Connection, PgPool};
use std::sync::Arc;
use std::time::Duration;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

/// Pause between two attempts to start.
const STARTUP_RETRY: Duration = Duration::from_secs(3);
/// How often a wait whose reason has not changed is logged again.
const STARTUP_LOG_INTERVAL: Duration = Duration::from_secs(60);
const LEASE_HELD: &str = "another Pulse generation holds this deployment lease";

pub struct HeldPulseGeneration {
    binding: PulseGenerationBinding,
    leases: Arc<crate::jobs::Leases>,
    guard: tokio::sync::Mutex<Option<crate::jobs::LeaseGuard>>,
    lost: CancellationToken,
}
impl PulseGeneration for HeldPulseGeneration {
    fn binding(&self) -> &PulseGenerationBinding {
        &self.binding
    }
    fn lost(&self) -> &CancellationToken {
        &self.lost
    }
}
impl HeldPulseGeneration {
    /// [`HeldPulseGeneration::acquire_with`] on the default lease settings.
    pub async fn acquire(pool: PgPool, audience: String) -> anyhow::Result<Arc<Self>> {
        Self::acquire_with(pool, audience, crate::jobs::LeaseSettings::default()).await
    }

    /// `settings` are the deployment's (`JOB_LEASE_NAMESPACE` and its
    /// timings): two deployments on one database with the same audience hold
    /// different locks, as their fleet jobs do.
    pub async fn acquire_with(
        pool: PgPool,
        audience: String,
        settings: crate::jobs::LeaseSettings,
    ) -> anyhow::Result<Arc<Self>> {
        let leases = Arc::new(crate::jobs::Leases::unfenced(pool, settings));
        Self::try_acquire(&leases, &audience)
            .await?
            .context(LEASE_HELD)
    }

    /// `None` while another generation holds the deployment lease. `leases` are
    /// unfenced: the epoch row is this lease's fence, so it claims no job generation.
    async fn try_acquire(
        leases: &Arc<crate::jobs::Leases>,
        audience: &str,
    ) -> anyhow::Result<Option<Arc<Self>>> {
        anyhow::ensure!(
            !audience.is_empty() && audience.len() <= 256,
            "invalid Pulse deployment audience"
        );
        let Some(guard) = leases
            .try_acquire(&format!("pulse-generation:{audience}"))
            .await?
        else {
            return Ok(None);
        };
        let source = uuid::Uuid::new_v4().to_string();
        let write_audience = audience.to_owned();
        let write_source = source.clone();
        let epoch = guard.with_connection(move |connection| Box::pin(async move {
            let mut tx = connection.begin().await?;
            sqlx::query("SET LOCAL statement_timeout='2000ms'").execute(&mut *tx).await?;
            sqlx::query("SET LOCAL lock_timeout='1500ms'").execute(&mut *tx).await?;
            // The election lock is held by this exact session throughout allocation/commit.
            let epoch: i64 = sqlx::query_scalar("INSERT INTO social.pulse_authority_generation(deployment_audience,epoch,source_incarnation) VALUES($1,nextval('social.archipelago_v4_connection_epoch'),$2::uuid) ON CONFLICT(deployment_audience) DO UPDATE SET epoch=EXCLUDED.epoch,source_incarnation=EXCLUDED.source_incarnation,updated_at=timezone('UTC',clock_timestamp()) WHERE social.pulse_authority_generation.epoch<EXCLUDED.epoch RETURNING epoch")
                .bind(write_audience).bind(write_source).fetch_one(&mut *tx).await?;
            let epoch = u64::try_from(epoch).ok().filter(|e| *e > 0).ok_or(sqlx::Error::RowNotFound)?;
            tx.commit().await?;
            Ok(epoch)
        })).await;
        let epoch = match epoch {
            Ok(epoch) => epoch,
            Err(error) => {
                // The next attempt, here or in another process, needs the lock.
                guard.release().await;
                return Err(error.into());
            }
        };
        let lost = guard.lost().clone();
        Ok(Some(Arc::new(Self {
            binding: PulseGenerationBinding {
                audience: audience.to_owned(),
                epoch,
                source_incarnation: source,
            },
            leases: leases.clone(),
            guard: tokio::sync::Mutex::new(Some(guard)),
            lost,
        })))
    }
    async fn keepalive(&self) {
        let mut interval = tokio::time::interval(self.leases.settings().keepalive);
        loop {
            interval.tick().await;
            self.leases.keepalive_once().await;
            if self.lost.is_cancelled() {
                return;
            }
        }
    }
    #[cfg(any(test, feature = "test-support"))]
    #[allow(clippy::unwrap_used, reason = "test support")]
    pub async fn end_lease_backend_for_test(&self, admin: &PgPool) {
        let pid = self.leases.backend_pid().await.unwrap();
        sqlx::query("SELECT pg_terminate_backend($1)")
            .bind(pid)
            .execute(admin)
            .await
            .unwrap();
    }
    #[cfg(any(test, feature = "test-support"))]
    pub async fn observe_lease_loss_for_test(&self) {
        self.leases.keepalive_once().await;
    }
    pub async fn close(&self) {
        self.lost.cancel();
        if let Some(guard) = self.guard.lock().await.take() {
            guard.release().await;
        }
    }
}

/// The lease settings `serve` and `index` read from their configuration
/// (`JOB_LEASE_NAMESPACE`, `JOB_LEASE_KEEPALIVE_MS`, `JOB_LEASE_POLL_MS`),
/// which `catalyst pulse` reads from its environment: an unset or blank
/// variable keeps its default.
pub fn lease_settings(
    var: impl Fn(&str) -> Option<String>,
) -> anyhow::Result<crate::jobs::LeaseSettings> {
    let set = |name: &str| var(name).filter(|value| !value.trim().is_empty());
    let default = crate::jobs::LeaseSettings::default();
    let millis = |name: &str, default: u64| -> anyhow::Result<u64> {
        match set(name) {
            Some(value) => value
                .trim()
                .parse()
                .with_context(|| format!("{name} must be a number of milliseconds")),
            None => Ok(default),
        }
    };
    crate::jobs::LeaseSettings::from_millis(
        set("JOB_LEASE_NAMESPACE")
            .map(|value| value.trim().to_string())
            .unwrap_or(default.namespace.clone()),
        millis(
            "JOB_LEASE_KEEPALIVE_MS",
            crate::jobs::DEFAULT_LEASE_KEEPALIVE_MS,
        )?,
        millis("JOB_LEASE_POLL_MS", crate::jobs::DEFAULT_LEASE_POLL_MS)?,
    )
    .map_err(anyhow::Error::msg)
}

/// Whether waiting can clear a startup failure: the database is unreachable, full, starting or
/// stopping. A refused login, a missing database or table and a bad certificate stay errors. So
/// do two outages that look like one of those: a stopped PostgreSQL behind a Unix socket (no such
/// file) and a pooler that cannot reach its server (`08P01`).
fn clears_with_time(error: &anyhow::Error) -> bool {
    let error = match error.downcast_ref::<crate::db::PoolError>() {
        Some(crate::db::PoolError::Connect(error)) => error,
        Some(_) => return false,
        None => match error.downcast_ref::<sqlx::Error>() {
            Some(error) => error,
            None => return false,
        },
    };
    match error {
        sqlx::Error::PoolTimedOut | sqlx::Error::PoolClosed => true,
        // A certificate file that cannot be read is an I/O error too, and a server certificate
        // that is refused is `InvalidData`.
        sqlx::Error::Io(error) => !matches!(
            error.kind(),
            std::io::ErrorKind::NotFound
                | std::io::ErrorKind::PermissionDenied
                | std::io::ErrorKind::InvalidData
        ),
        // Connection failure, insufficient resources, operator intervention, lock timeout. A
        // pooler reports a refused login as 08P01.
        sqlx::Error::Database(error) => error.code().is_some_and(|code| {
            code == "55P03"
                || code != "08P01"
                    && ["08", "53", "57"]
                        .iter()
                        .any(|class| code.starts_with(class))
        }),
        _ => false,
    }
}

/// Repeats `attempt` until it has a value. `None` means the deployment lease is taken.
async fn retry_startup<T>(
    mut attempt: impl AsyncFnMut() -> anyhow::Result<Option<T>>,
) -> anyhow::Result<T> {
    let started = Instant::now();
    let mut logged: Option<(String, Instant)> = None;
    loop {
        let reason = match attempt().await {
            Ok(Some(value)) => return Ok(value),
            Ok(None) => LEASE_HELD.to_owned(),
            Err(error) if clears_with_time(&error) => format!("{error:#}"),
            Err(error) => return Err(error),
        };
        if logged
            .as_ref()
            .is_none_or(|(last, at)| *last != reason || at.elapsed() >= STARTUP_LOG_INTERVAL)
        {
            tracing::warn!(
                %reason,
                waited_secs = started.elapsed().as_secs(),
                retry_secs = STARTUP_RETRY.as_secs(),
                "Pulse is waiting to start and accepts no players"
            );
            logged = Some((reason, Instant::now()));
        }
        tokio::time::sleep(STARTUP_RETRY).await;
    }
}

/// Waits for the database and the deployment lease, then runs Pulse. Losing the lease ends the
/// process.
pub async fn run_from_env() -> anyhow::Result<()> {
    let startup = crate::comms::pulse::env::Startup::from_env()?;
    let audience = startup
        .control_audience()
        .context("catalyst pulse requires a deployment audience for generation fencing")?
        .to_owned();
    let database = std::env::var("DATABASE_URL")
        .context("configured Pulse requires DATABASE_URL for its generation lease")?;
    let settings = lease_settings(|name| std::env::var(name).ok())?;
    let pool_settings = crate::db::PoolSettings {
        max_connections: 2,
        ..Default::default()
    };
    let mut shutdown = Box::pin(crate::serve::shutdown_signal());
    let acquire = async {
        let pool = retry_startup(async || {
            crate::db::connect_pool(&database, &pool_settings)
                .await
                .map(Some)
                .context("cannot connect to the database")
        })
        .await?;
        let leases = Arc::new(crate::jobs::Leases::unfenced(pool.clone(), settings));
        let authority = retry_startup(async || {
            HeldPulseGeneration::try_acquire(&leases, &audience)
                .await
                .context("cannot take the deployment lease")
        })
        .await?;
        anyhow::Ok((pool, authority))
    };
    let (pool, authority) = tokio::select! {
        biased;
        () = &mut shutdown => {
            tracing::info!("Pulse stopped before it held the deployment lease");
            return Ok(());
        }
        acquired = acquire => acquired?,
    };
    tracing::info!(
        epoch = authority.binding().epoch,
        "Pulse holds the deployment lease"
    );
    let pulse = startup.run(Some(authority.clone()), shutdown);
    tokio::pin!(pulse);
    let result = tokio::select! {
        result = &mut pulse => result,
        _ = authority.keepalive() => pulse.await,
    };
    authority.close().await;
    drop(authority);
    pool.close().await;
    result
}
