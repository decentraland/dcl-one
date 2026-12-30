//! The sync leader's status, shared through the database with every other
//! process of the fleet. The orchestrator persists `sync_frontier` in
//! `content.system_properties` ([`super::repository`]).
//! The leader's publisher writes `sync_state` (the
//! [`SyncState`] wire form, [`SyncState::to_property`]) and `sync_holder`
//! (which process wrote it), and refreshes `sync_heartbeat` on every pass,
//! so the heartbeat means "the process holding the `sync` lease is alive"
//! through the hours a from-scratch bootstrap spends inside one snapshot
//! phase (on 2026-09-27 a fresh node showed `up=false` for the whole phase
//! and the release readiness wait, which needs `up`, would have timed out);
//! the frontier remains the progress signal. A process that does not hold
//! the lease reads the four together on demand and caches the result,
//! so /about, /status and the health check read the same answer from
//! any process behind nginx; a stale heartbeat still means the leader is
//! down, wherever it ran.

use std::sync::Arc;
use std::time::Duration;

use sqlx::PgPool;

use crate::jobs::{JobContext, Jobs, PeriodicCfg};
use crate::shared::casts::ApproxF64;
use crate::{SyncState, SyncStatus};

pub const STATE_KEY: &str = "sync_state";
pub const HOLDER_KEY: &str = "sync_holder";
pub const FRONTIER_KEY: &str = "sync_frontier";
pub const HEARTBEAT_KEY: &str = "sync_heartbeat";

/// The leader's publish interval and the follower cache lifetime.
pub const INTERVAL: Duration = Duration::from_secs(5);

/// `<hostname>:<pid>`, what `sync_holder` records. `/etc/hostname` comes
/// first: the hardened unit (`ProcSubset=pid`) hides `/proc/sys`, and
/// systemd does not export `HOSTNAME`.
pub fn holder_id() -> String {
    let host = ["/etc/hostname", "/proc/sys/kernel/hostname"]
        .iter()
        .filter_map(|path| std::fs::read_to_string(path).ok())
        .map(|h| h.trim().to_string())
        .find(|h| !h.is_empty())
        .or_else(|| std::env::var("HOSTNAME").ok())
        .unwrap_or_else(|| "unknown-host".to_string());
    format!("{host}:{}", std::process::id())
}

/// Standalone publisher without a lease. The sync worker calls
/// `publish_fenced` with the generation of its parent job.
pub async fn publish(pool: &PgPool, status: &SyncStatus, holder: &str) -> sqlx::Result<()> {
    let mut conn = pool.acquire().await?;
    let now_ms = write_status(&mut conn, status, holder).await?;
    record_heartbeat(status, now_ms);
    Ok(())
}

async fn publish_fenced(
    pool: &PgPool,
    status: &SyncStatus,
    holder: &str,
    fence: Option<&crate::jobs::Fence>,
) -> anyhow::Result<()> {
    let Some(fence) = fence else {
        return Ok(publish(pool, status, holder).await?);
    };
    let mut tx = pool.begin().await?;
    let now_ms = write_status(&mut tx, status, holder).await?;
    fence.check(&mut tx).await?;
    tx.commit().await?;
    record_heartbeat(status, now_ms);
    Ok(())
}

async fn write_status(
    conn: &mut sqlx::PgConnection,
    status: &SyncStatus,
    holder: &str,
) -> sqlx::Result<i64> {
    let now_ms = chrono::Utc::now().timestamp_millis();
    sqlx::query(
        "INSERT INTO content.system_properties (key, value) VALUES ($1, $2), ($3, $4), ($5, $6)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
         WHERE content.system_properties.value IS DISTINCT FROM EXCLUDED.value",
    )
    .bind(STATE_KEY)
    .bind(status.state().to_property())
    .bind(HOLDER_KEY)
    .bind(holder)
    .bind(HEARTBEAT_KEY)
    .bind(now_ms.to_string())
    .execute(conn)
    .await?;
    Ok(now_ms)
}

fn record_heartbeat(status: &SyncStatus, now_ms: i64) {
    crate::metrics::SYNC_HEARTBEAT
        .handle([])
        .set(now_ms.approx_f64() / 1000.);
    status.set_heartbeat_ms(now_ms);
}

/// What the database says about the fleet's sync.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Published {
    pub state: SyncState,
    pub holder: Option<String>,
    pub frontier_ms: Option<i64>,
    pub heartbeat_ms: Option<i64>,
}

/// `None` until a leader has published a state.
pub async fn read(pool: &PgPool) -> sqlx::Result<Option<Published>> {
    let rows: Vec<(String, String)> =
        sqlx::query_as("SELECT key, value FROM content.system_properties WHERE key = ANY($1)")
            .bind([STATE_KEY, HOLDER_KEY, FRONTIER_KEY, HEARTBEAT_KEY])
            .fetch_all(pool)
            .await?;
    let get = |k: &str| {
        rows.iter()
            .find(|(key, _)| key == k)
            .map(|(_, v)| v.as_str())
    };
    let Some(state) = get(STATE_KEY).and_then(SyncState::from_property) else {
        return Ok(None);
    };
    Ok(Some(Published {
        state,
        holder: get(HOLDER_KEY).map(str::to_string),
        frontier_ms: get(FRONTIER_KEY).and_then(|v| v.parse().ok()),
        heartbeat_ms: get(HEARTBEAT_KEY).and_then(|v| v.parse().ok()),
    }))
}

#[derive(Default)]
pub(crate) struct Follower {
    pool: std::sync::OnceLock<PgPool>,
    refresh: Arc<tokio::sync::Mutex<()>>,
    role: parking_lot::Mutex<Role>,
    #[cfg(test)]
    reads: std::sync::atomic::AtomicUsize,
}

#[derive(Default)]
struct Role {
    authority: bool,
    generation: u64,
    expires: Option<tokio::time::Instant>,
}

impl Follower {
    pub(crate) fn is_authority(&self) -> bool {
        self.role.lock().authority
    }

    pub(crate) fn set_authority(&self, authority: bool) {
        let mut role = self.role.lock();
        if role.authority != authority {
            role.authority = authority;
            role.generation += 1;
            role.expires = None;
        }
    }

    fn needs_refresh(&self) -> Option<u64> {
        let role = self.role.lock();
        if role.authority
            || role
                .expires
                .is_some_and(|until| until > tokio::time::Instant::now())
        {
            return None;
        }
        Some(role.generation)
    }
}

impl SyncStatus {
    /// Enable shared status on a server. Standalone users keep their local state.
    pub fn attach_fleet(&self, pool: PgPool) {
        self.follower.pool.get_or_init(|| pool);
    }

    /// Wait for the first observation after startup or a lease change.
    /// Once warm, one reader refreshes in the background while all callers
    /// keep using the last observation and its original heartbeat.
    pub async fn refresh(self: &Arc<Self>) {
        let Some(pool) = self.follower.pool.get() else {
            return;
        };
        let Some(generation) = self.follower.needs_refresh() else {
            return;
        };
        if self.follower.role.lock().expires.is_some() {
            let Ok(guard) = self.follower.refresh.clone().try_lock_owned() else {
                return;
            };
            if self.follower.needs_refresh() != Some(generation) {
                return;
            }
            let state = self.clone();
            let pool = pool.clone();
            tokio::spawn(async move {
                let _guard = guard;
                state.load_snapshot(&pool, generation).await;
            });
            return;
        }
        let _guard = self.follower.refresh.lock().await;
        if let Some(current) = self.follower.needs_refresh() {
            self.load_snapshot(pool, current).await;
        }
    }

    /// The stored frontier, for a process that leads the sync before it ever
    /// followed: only a follower's refresh reads it otherwise.
    pub(crate) async fn load_frontier(&self, pool: &PgPool) {
        match read(pool).await {
            Ok(Some(Published {
                frontier_ms: Some(ms),
                ..
            })) => self.advance_sync_frontier_ms(ms),
            Ok(_) => {}
            Err(error) => tracing::warn!(%error, "could not read the stored sync frontier"),
        }
    }

    async fn load_snapshot(&self, pool: &PgPool, generation: u64) {
        #[cfg(test)]
        self.follower
            .reads
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let result = tokio::time::timeout(Duration::from_millis(500), read(pool)).await;
        let mut role = self.follower.role.lock();
        // A lease can be acquired and lost again during one SELECT.
        if role.generation != generation {
            return;
        }
        role.expires = Some(tokio::time::Instant::now() + INTERVAL);
        match result {
            Ok(Ok(snapshot)) => self.apply_snapshot(snapshot),
            // Keep the last observation on a transient error. In particular,
            // never advance its heartbeat, so a stalled leader still ages out.
            Ok(Err(error)) => tracing::warn!(%error, "could not read Content sync status"),
            Err(_) => tracing::warn!("Content sync status read timed out"),
        }
    }

    fn apply_snapshot(&self, snapshot: Option<Published>) {
        let (state, frontier, heartbeat) = match snapshot {
            Some(p) => (p.state, p.frontier_ms, p.heartbeat_ms),
            None => (SyncState::Bootstrapping, None, None),
        };
        self.set_sync_frontier_ms(frontier.unwrap_or(-1));
        self.set_heartbeat_ms(heartbeat.unwrap_or(-1));
        self.set_state(state);
    }
}

/// The leader's helper `sync-status-publish`, scoped to the leased sync job:
/// publishes right away and then every [`INTERVAL`].
pub fn spawn_publisher(jobs: &Jobs, parent: &JobContext, pool: PgPool, status: Arc<SyncStatus>) {
    let holder = holder_id();
    // A scoped child has no lease of its own. Pin its parent's generation
    // so a delayed tick cannot replace the successor's readiness.
    let fence = parent.fence().cloned();
    // A transient write failure must not leave a recovered process silent
    // for a full minute. Keep the same liveness cadence after failures.
    let cfg = PeriodicCfg::every(INTERVAL);
    jobs.spawn_periodic_scoped(parent, "sync-status-publish", cfg, move |ctx| {
        let pool = pool.clone();
        let status = status.clone();
        let holder = holder.clone();
        let fence = fence.clone();
        async move {
            publish_fenced(&pool, &status, &holder, fence.as_ref()).await?;
            ctx.progress(format!("published {} as {holder}", status.state_name()));
            Ok(())
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_property_form_round_trips_every_state() {
        for state in [
            SyncState::Bootstrapping,
            SyncState::Syncing,
            SyncState::Failed,
            SyncState::PartiallySynced {
                ready_types: vec!["profile".into(), "wearable".into()],
            },
            SyncState::PartiallySynced {
                ready_types: vec![],
            },
        ] {
            assert_eq!(SyncState::from_property(&state.to_property()), Some(state));
        }
        assert_eq!(SyncState::from_property("Nonsense"), None);
    }

    #[tokio::test]
    async fn a_late_sync_heartbeat_cannot_replace_the_next_leaders_status() {
        let Some(pool) = catalyst_db::scratch::isolated_pool(4).await else {
            return;
        };
        let jobs = Jobs::with_leases(pool.clone(), Default::default());
        let guard = jobs
            .leases()
            .unwrap()
            .try_acquire("sync")
            .await
            .unwrap()
            .unwrap();
        let local = Arc::new(SyncStatus::default());
        local.set_state(SyncState::Syncing);
        publish_fenced(&pool, &local, "previous", Some(guard.fence()))
            .await
            .unwrap();
        let beat = local.heartbeat_ms().unwrap();

        sqlx::query(
            "UPDATE ops.job_lease_fence SET generation = generation + 1 WHERE name = 'sync'",
        )
        .execute(&pool)
        .await
        .unwrap();
        publish(&pool, &SyncStatus::default(), "current")
            .await
            .unwrap();
        let successor = read(&pool).await.unwrap().unwrap();
        assert_eq!(successor.state, SyncState::Bootstrapping);
        let repo = crate::sync::repository::LiveDeploymentRepository::with_status_publisher(
            pool.clone(),
            local.clone(),
        );
        // A late page also cannot refresh the fleet's heartbeat directly.
        repo.set_sync_heartbeat(1).await.unwrap();
        let error = publish_fenced(&pool, &local, "previous", Some(guard.fence()))
            .await
            .unwrap_err();
        assert!(
            error
                .downcast_ref::<crate::jobs::FenceError>()
                .is_some_and(crate::jobs::FenceError::is_fenced)
        );
        assert_eq!(local.heartbeat_ms(), Some(beat));
        assert_eq!(read(&pool).await.unwrap().unwrap(), successor);
        guard.release().await;
    }

    /// However slow the database, this read does not reach its time limit.
    async fn refresh_on_a_held_clock(status: &Arc<SyncStatus>) {
        tokio::time::pause();
        let clock = crate::shared::test_wait::hold_paused_clock();
        status.refresh().await;
        drop(clock);
        tokio::time::resume();
    }

    #[tokio::test]
    async fn a_busy_sync_publishes_bootstrap_and_keeps_followers_current() {
        let Some(pool) = catalyst_db::scratch::isolated_pool(4).await else {
            return;
        };
        let jobs = Arc::new(Jobs::with_leases(pool.clone(), Default::default()));
        let local = Arc::new(SyncStatus::default());
        let registry = jobs.clone();
        let leader = local.clone();
        let db = pool.clone();
        jobs.spawn_leased("sync", move |ctx| {
            spawn_publisher(&registry, &ctx, db.clone(), leader.clone());
            async move {
                // The orchestrator remains inside a long bootstrap pass.
                ctx.cancel.cancelled().await;
                Ok(())
            }
        });
        let replica = Arc::new(SyncStatus::default());
        replica.attach_fleet(pool.clone());
        tokio::time::timeout(INTERVAL * 3, async {
            while local.heartbeat_ms().is_none() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            refresh_on_a_held_clock(&replica).await;
            let first = replica.heartbeat_ms().unwrap();
            assert_eq!(replica.state(), SyncState::Bootstrapping);
            local.set_state(SyncState::Syncing);
            while local.heartbeat_ms() <= Some(first) {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            replica.follower.role.lock().expires = None;
            refresh_on_a_held_clock(&replica).await;
            assert!(replica.heartbeat_ms() > Some(first));
            assert_eq!(replica.state(), SyncState::Syncing);
        })
        .await
        .unwrap();
        assert!(jobs.shutdown(Duration::from_secs(5)).await.is_empty());
    }

    #[tokio::test]
    async fn quiet_publishes_keep_the_state_and_holder_tuples_but_refresh_the_heartbeat() {
        let Some(pool) = catalyst_db::scratch::isolated_pool(1).await else {
            return;
        };
        async fn version(pool: &PgPool, key: &str) -> String {
            sqlx::query_scalar("SELECT xmin::text FROM content.system_properties WHERE key=$1")
                .bind(key)
                .fetch_one(pool)
                .await
                .unwrap()
        }
        let status = SyncStatus::default();
        status.set_authority(true);
        status.set_state(SyncState::Bootstrapping);
        publish(&pool, &status, "first").await.unwrap();
        let holder = version(&pool, HOLDER_KEY).await;
        let state = version(&pool, STATE_KEY).await;
        sqlx::query("UPDATE content.system_properties SET value='1' WHERE key=$1")
            .bind(HEARTBEAT_KEY)
            .execute(&pool)
            .await
            .unwrap();
        publish(&pool, &status, "first").await.unwrap();
        assert_eq!(holder, version(&pool, HOLDER_KEY).await);
        assert_eq!(state, version(&pool, STATE_KEY).await);
        let beat: i64 =
            sqlx::query_scalar("SELECT value::bigint FROM content.system_properties WHERE key=$1")
                .bind(HEARTBEAT_KEY)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert!(beat > 1);
        assert_eq!(Some(beat), status.heartbeat_ms());
        status.set_state(SyncState::Syncing);
        publish(&pool, &status, "first").await.unwrap();
        assert_ne!(state, version(&pool, STATE_KEY).await);
        assert_eq!(holder, version(&pool, HOLDER_KEY).await);
        sqlx::query("DELETE FROM content.system_properties WHERE key=$1")
            .bind(STATE_KEY)
            .execute(&pool)
            .await
            .unwrap();
        publish(&pool, &status, "second").await.unwrap();
        assert_ne!(holder, version(&pool, HOLDER_KEY).await);
        let restored: String =
            sqlx::query_scalar("SELECT value FROM content.system_properties WHERE key=$1")
                .bind(STATE_KEY)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(restored, SyncState::Syncing.to_property());
    }

    /// A process can take the lease before its first refresh. It still knows
    /// that this database followed its peers before.
    #[tokio::test]
    async fn a_new_leader_admits_entry_once_the_database_holds_a_frontier() {
        let Some(pool) = catalyst_db::scratch::isolated_pool(2).await else {
            return;
        };
        let leader = SyncStatus::default();
        publish(&pool, &leader, "previous").await.unwrap();
        leader.load_frontier(&pool).await;
        assert_eq!(leader.state(), SyncState::Bootstrapping);
        assert!(!leader.admits_entry(), "a first sync");

        sqlx::query(
            "INSERT INTO content.system_properties (key, value) VALUES ($1, '1700000000000')",
        )
        .bind(FRONTIER_KEY)
        .execute(&pool)
        .await
        .unwrap();
        leader.load_frontier(&pool).await;
        assert_eq!(leader.sync_frontier_ms(), Some(1_700_000_000_000));
        assert!(leader.admits_entry() && !leader.is_ready());
        assert!(!leader.takes_some_deploys());
    }

    #[tokio::test]
    async fn a_follower_mirrors_what_the_leader_published_and_an_authority_ignores_it() {
        let Some(pool) = catalyst_db::scratch::isolated_pool(2).await else {
            return;
        };
        let leader = SyncStatus::default();
        leader.set_authority(true);
        leader.set_state(SyncState::PartiallySynced {
            ready_types: vec!["profile".into()],
        });
        let before = chrono::Utc::now().timestamp_millis();
        let follower = Arc::new(SyncStatus::default());
        follower.attach_fleet(pool.clone());
        sqlx::query(
            "INSERT INTO content.system_properties (key, value) VALUES ($1, '1700000000000')
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
        )
        .bind(FRONTIER_KEY)
        .execute(&pool)
        .await
        .unwrap();
        publish(&pool, &leader, "test-host:1").await.unwrap();
        let beat = leader.heartbeat_ms().unwrap();
        assert!(beat >= before);
        // However slow the database, the read must not reach its time limit.
        tokio::time::pause();
        let _clock = crate::shared::test_wait::hold_paused_clock();
        follower.refresh().await;
        assert_eq!(follower.heartbeat_ms(), Some(beat));
        assert_eq!(follower.sync_frontier_ms(), Some(1_700_000_000_000));
        assert_eq!(follower.state_name(), "Syncing");
        assert!(follower.is_type_ready("profile"));
        assert!(!follower.is_type_ready("scene"));
        let published = read(&pool).await.unwrap().unwrap();
        assert_eq!(published.holder.as_deref(), Some("test-host:1"));

        let authority = Arc::new(SyncStatus::default());
        authority.set_authority(true);
        authority.set_state(SyncState::Failed);
        authority.attach_fleet(pool.clone());
        authority.refresh().await;
        assert_eq!(authority.state_name(), "Failed");
    }

    /// A leader that lost the lease stops exporting its own last state: once it is no longer the
    /// authority, its mirror exports what the new leader published.
    #[tokio::test]
    async fn a_former_leader_exports_the_state_its_successor_published() {
        let Some(pool) = catalyst_db::scratch::isolated_pool(2).await else {
            return;
        };
        let (_metrics, handle) = crate::sync::metrics::local_recorder();
        let gauge =
            || crate::sync::metrics::sample(&handle.render(), "dcl_content_server_sync_state");
        let successor = SyncStatus::default();
        successor.set_authority(true);
        successor.set_state(SyncState::Bootstrapping);
        publish(&pool, &successor, "successor:1").await.unwrap();

        let former = Arc::new(SyncStatus::default());
        former.attach_fleet(pool.clone());
        former.set_authority(true);
        former.set_state(SyncState::Syncing);
        assert_eq!(gauge(), Some(1.0));
        former.refresh().await;
        assert_eq!(gauge(), Some(1.0), "the authority keeps its own state");

        // However slow the database, the read must not reach its time limit.
        tokio::time::pause();
        let _clock = crate::shared::test_wait::hold_paused_clock();
        former.set_authority(false);
        former.refresh().await;
        assert_eq!(former.state_name(), "Bootstrapping");
        assert_eq!(gauge(), Some(0.0));
    }

    #[tokio::test]
    async fn reads_share_a_snapshot_until_expiry_and_missing_state_clears_it() {
        let Some(pool) = catalyst_db::scratch::isolated_pool(1).await else {
            return;
        };
        let leader = SyncStatus::default();
        leader.set_state(SyncState::Syncing);
        publish(&pool, &leader, "leader").await.unwrap();
        let replica = Arc::new(SyncStatus::default());
        replica.attach_fleet(pool.clone());
        assert_eq!(replica.state(), SyncState::Bootstrapping);
        // However slow the database, the reads must not reach their time limit.
        tokio::time::pause();
        let _clock = crate::shared::test_wait::hold_paused_clock();
        tokio::join!(replica.refresh(), replica.refresh());
        assert_eq!(
            replica
                .follower
                .reads
                .load(std::sync::atomic::Ordering::Relaxed),
            1
        );
        assert!(replica.takes_deploys());
        sqlx::query("DELETE FROM content.system_properties WHERE key = $1")
            .bind(STATE_KEY)
            .execute(&pool)
            .await
            .unwrap();
        replica.refresh().await;
        assert!(replica.takes_deploys());
        replica.follower.role.lock().expires = Some(tokio::time::Instant::now());
        replica.refresh().await;
        drop(replica.follower.refresh.lock().await);
        assert_eq!(replica.state(), SyncState::Bootstrapping);
        assert_eq!(replica.heartbeat_ms(), None);
        assert!(!replica.takes_deploys());
    }

    #[tokio::test]
    async fn a_read_started_before_a_lease_change_cannot_overwrite_local_state() {
        let Some(pool) = catalyst_db::scratch::isolated_pool(1).await else {
            return;
        };
        let replica = Arc::new(SyncStatus::default());
        replica.attach_fleet(pool.clone());
        let connection = pool.acquire().await.unwrap();
        // However slow the database, the reads must not reach their time limit.
        tokio::time::pause();
        let _clock = crate::shared::test_wait::hold_paused_clock();
        let refresh = replica.refresh();
        tokio::pin!(refresh);
        tokio::select! {
            biased;
            _ = &mut refresh => panic!("expected a blocked query"),
            _ = tokio::task::yield_now() => {}
        }
        replica.set_authority(true);
        replica.set_state(SyncState::Syncing);
        replica.set_authority(false);
        drop(connection);
        refresh.await;
        assert_eq!(replica.state(), SyncState::Syncing);
        replica.refresh().await;
        assert_eq!(replica.state(), SyncState::Bootstrapping);
    }

    #[tokio::test]
    async fn warm_readers_skip_a_blocked_refresh_and_timeout_keeps_the_old_heartbeat() {
        let Some(pool) = catalyst_db::scratch::isolated_pool(1).await else {
            return;
        };
        let replica = Arc::new(SyncStatus::default());
        replica.attach_fleet(pool.clone());
        publish(&pool, &SyncStatus::default(), "leader")
            .await
            .unwrap();
        refresh_on_a_held_clock(&replica).await;
        let beat = replica.heartbeat_ms().unwrap();
        let _held = pool.acquire().await.unwrap();
        replica.follower.role.lock().expires = Some(tokio::time::Instant::now());
        tokio::time::timeout(Duration::from_millis(100), async {
            replica.refresh().await;
            replica.refresh().await;
        })
        .await
        .unwrap();
        assert!(replica.follower.refresh.try_lock().is_err());
        drop(replica.follower.refresh.lock().await);
        assert_eq!(replica.heartbeat_ms(), Some(beat));
        assert!(replica.follower.needs_refresh().is_none());
    }

    #[tokio::test]
    async fn a_database_error_does_not_forge_a_heartbeat() {
        let Some(pool) = catalyst_db::scratch::isolated_pool(1).await else {
            return;
        };
        let replica = Arc::new(SyncStatus::default());
        replica.attach_fleet(pool.clone());
        replica.set_heartbeat_ms(42);
        pool.close().await;
        replica.refresh().await;
        assert_eq!(replica.heartbeat_ms(), Some(42));
        assert!(replica.follower.needs_refresh().is_none());
    }
    #[tokio::test]
    async fn a_cold_timeout_does_not_forge_a_heartbeat_or_retry_for_each_waiter() {
        let Some(pool) = catalyst_db::scratch::isolated_pool(1).await else {
            return;
        };
        let replica = Arc::new(SyncStatus::default());
        replica.attach_fleet(pool.clone());
        replica.set_heartbeat_ms(42);
        let held = pool.acquire().await.unwrap();
        // Hold the only connection so the second reader queues behind the
        // first until the bounded read times out.
        tokio::join!(replica.refresh(), replica.refresh());
        drop(held);
        assert_eq!(
            replica
                .follower
                .reads
                .load(std::sync::atomic::Ordering::Relaxed),
            1
        );
        assert_eq!(replica.heartbeat_ms(), Some(42));
        assert!(replica.follower.needs_refresh().is_none());
    }
}
