//! Durable operator intent. Mutations borrow the caller's transaction so the
//! console can commit its audit entry with the requested change.

use std::sync::{
    Arc,
    atomic::{AtomicI64, Ordering},
};
use std::time::Duration;

use serde::Serialize;
use sqlx::{FromRow, PgConnection, PgPool, Postgres, QueryBuilder, Row, postgres::PgRow};

pub const TIMEOUT: Duration = Duration::from_secs(3);
/// How soon every replica that can read the database follows an edit.
pub const PROPAGATION_TARGET_SECS: u64 = 11;
const SWITCHES_TOPIC: &str = "content-operator-switches";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct SyncIntent {
    pub paused: bool,
    pub revision: i64,
    pub force_generation: i64,
}

#[derive(Clone, Copy)]
pub enum SyncAction {
    Pause,
    Resume,
    Force,
}

/// PostgreSQL runs the local limits and the singleton read in the same
/// implicit transaction when sent in one simple-query message. Drain the
/// results through commit so the pool can reuse the original session settings.
async fn read_bounded(pool: &PgPool, select: &'static str) -> sqlx::Result<PgRow> {
    let mut query = QueryBuilder::<Postgres>::new(
        "SET LOCAL statement_timeout = '2000ms';
         SET LOCAL lock_timeout = '1000ms';
         SET LOCAL idle_in_transaction_session_timeout = '3000ms'; ",
    );
    query.push(select);
    tokio::time::timeout(TIMEOUT, sqlx::raw_sql(query.into_sql()).fetch_all(pool))
        .await
        .map_err(|_| sqlx::Error::PoolTimedOut)??
        .pop()
        .ok_or(sqlx::Error::RowNotFound)
}

pub async fn read_sync(pool: &PgPool) -> sqlx::Result<SyncIntent> {
    let row = read_bounded(
        pool,
        "SELECT paused, revision, force_generation FROM content.sync_control WHERE singleton",
    )
    .await?;
    SyncIntent::from_row(&row)
}

pub async fn edit_sync(conn: &mut PgConnection, action: SyncAction) -> sqlx::Result<SyncIntent> {
    sqlx::query_as(
        "UPDATE content.sync_control SET paused = $1, revision = revision + 1,
         force_generation = force_generation + $2, updated_at = timezone('UTC', clock_timestamp())
         WHERE singleton RETURNING paused, revision, force_generation",
    )
    .bind(matches!(action, SyncAction::Pause))
    .bind(i64::from(matches!(action, SyncAction::Force)))
    .fetch_one(conn)
    .await
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotIntent {
    pub requested_generation: i64,
    pub completed_generation: i64,
}

pub async fn read_snapshot(pool: &PgPool) -> sqlx::Result<SnapshotIntent> {
    let row = read_bounded(
        pool,
        "SELECT requested_generation, completed_generation FROM content.snapshot_control WHERE singleton",
    )
    .await?;
    SnapshotIntent::from_row(&row)
}

/// Between passes the generator also checks the few dozen windows a deleter
/// may have marked. Older writers set the generation time to the epoch.
pub(super) async fn read_snapshot_with_marks(
    pool: &PgPool,
) -> sqlx::Result<(SnapshotIntent, bool)> {
    let row = read_bounded(
        pool,
        "SELECT requested_generation, completed_generation,
                EXISTS (SELECT 1 FROM content.snapshots
                        WHERE outdated OR generation_time = 'epoch'::timestamp) AS marked
         FROM content.snapshot_control WHERE singleton",
    )
    .await?;
    Ok((SnapshotIntent::from_row(&row)?, row.try_get("marked")?))
}

pub async fn request_snapshot(conn: &mut PgConnection) -> sqlx::Result<SnapshotIntent> {
    sqlx::query_as(
        "UPDATE content.snapshot_control SET requested_generation = requested_generation + 1,
         updated_at = timezone('UTC', clock_timestamp()) WHERE singleton
         RETURNING requested_generation, completed_generation",
    )
    .fetch_one(conn)
    .await
}

pub(crate) async fn complete_snapshot(
    conn: &mut PgConnection,
    generation: i64,
) -> sqlx::Result<()> {
    sqlx::query_scalar::<_, i64>(
        "UPDATE content.snapshot_control SET completed_generation = GREATEST(completed_generation, $1),
         updated_at = timezone('UTC', clock_timestamp()) WHERE singleton
         RETURNING completed_generation",
    ).bind(generation).fetch_one(conn).await?;
    Ok(())
}

pub async fn read_cache_epoch(pool: &PgPool) -> sqlx::Result<i64> {
    read_bounded(
        pool,
        "SELECT epoch FROM content.deployment_cache_control WHERE singleton",
    )
    .await?
    .try_get("epoch")
}

pub async fn flush_cache(conn: &mut PgConnection) -> sqlx::Result<i64> {
    sqlx::query_scalar(
        "UPDATE content.deployment_cache_control SET epoch = epoch + 1 WHERE singleton RETURNING epoch",
    ).fetch_one(conn).await
}

/// Monotonic process observation; public cache hits never acquire a connection.
#[derive(Default)]
pub struct CacheEpoch(AtomicI64);

impl CacheEpoch {
    pub fn observe(&self, epoch: i64) {
        self.0.fetch_max(epoch, Ordering::SeqCst);
    }

    pub(crate) fn key(&self, key: &str) -> String {
        format!("{}:{key}", self.0.load(Ordering::SeqCst))
    }

    pub async fn refresh(&self, pool: &PgPool) -> sqlx::Result<()> {
        self.observe(read_cache_epoch(pool).await?);
        Ok(())
    }
}

/// The console's switches, one row for every replica.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Switches {
    pub read_only: bool,
    pub accepting_users: bool,
    pub challenge: Option<String>,
    pub revision: i64,
}

pub enum SwitchEdit {
    ReadOnly(bool),
    AcceptingUsers(bool),
    Challenge(String),
}

pub async fn read_switches(pool: &PgPool) -> sqlx::Result<Switches> {
    let row = read_bounded(
        pool,
        "SELECT read_only, accepting_users, challenge, revision
         FROM content.operator_switches WHERE singleton",
    )
    .await?;
    Switches::from_row(&row)
}

pub async fn edit_switches(conn: &mut PgConnection, edit: SwitchEdit) -> sqlx::Result<Switches> {
    let (read_only, accepting_users, challenge) = match edit {
        SwitchEdit::ReadOnly(on) => (Some(on), None, None),
        SwitchEdit::AcceptingUsers(on) => (None, Some(on), None),
        SwitchEdit::Challenge(text) => (None, None, Some(text)),
    };
    sqlx::query_as(
        "UPDATE content.operator_switches SET read_only = COALESCE($1, read_only),
         accepting_users = COALESCE($2, accepting_users), challenge = COALESCE($3, challenge),
         revision = revision + 1, updated_at = timezone('UTC', clock_timestamp())
         WHERE singleton RETURNING read_only, accepting_users, challenge, revision",
    )
    .bind(read_only)
    .bind(accepting_users)
    .bind(challenge)
    .fetch_one(conn)
    .await
}

/// Tells the other replicas to read the switches now.
pub fn hint_switches(pool: &PgPool) {
    crate::jobs::hint(pool, SWITCHES_TOPIC);
}

/// Every serve refreshes the cache epoch and the switches, including replicas
/// with fleet work disabled. Errors retain the last observation; the response
/// memo's independent five-second TTL holds.
pub fn spawn_cache_refresh(jobs: &crate::jobs::Jobs, content: Arc<crate::ContentState>) {
    let state = content.clone();
    jobs.watch_cache(
        &content.pool.clone(),
        SWITCHES_TOPIC,
        "(SELECT revision FROM content.operator_switches WHERE singleton)",
        crate::jobs::shared_cache::RECOVERY,
        move |seen: Option<i64>| {
            let content = state.clone();
            async move {
                if seen.is_none() || seen != content.switches_revision() {
                    content.load_switches().await?;
                }
                Ok(())
            }
        },
    );
    jobs.watch_cache(
        &content.pool.clone(),
        "content-cache-epoch",
        "(SELECT epoch FROM content.deployment_cache_control WHERE singleton)",
        crate::jobs::shared_cache::RECOVERY,
        move |seen| {
            let content = content.clone();
            async move {
                crate::jobs::shared_cache::refresh_if_changed(seen, &content.cache_epoch.0, async {
                    content.cache_epoch.refresh(&content.pool).await?;
                    Ok(())
                })
                .await
            }
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::SyncControl;
    use std::sync::Arc;
    use tokio_util::sync::CancellationToken;

    async fn other_pool(pool: &PgPool) -> PgPool {
        sqlx::postgres::PgPoolOptions::new()
            .max_connections(3)
            .connect_with((*pool.connect_options()).clone())
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn bounded_reads_restore_the_session_after_success_and_lock_timeout() {
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
            return;
        };
        const SETTINGS: &str = "SELECT pg_backend_pid(), current_setting('statement_timeout'),
            current_setting('lock_timeout'), current_setting('idle_in_transaction_session_timeout')";
        type Settings = (i32, String, String, String);
        let settings = || sqlx::query_as::<_, Settings>(SETTINGS).fetch_one(&pool);
        let original = settings().await.unwrap();
        let row = read_bounded(&pool, SETTINGS).await.unwrap();
        assert_eq!(
            Settings::from_row(&row).unwrap(),
            (original.0, "2s".into(), "1s".into(), "3s".into())
        );
        assert_eq!(read_cache_epoch(&pool).await.unwrap(), 0);
        assert_eq!(settings().await.unwrap(), original);
        let other = other_pool(&pool).await;
        let mut lock = other.begin().await.unwrap();
        sqlx::query("LOCK TABLE content.deployment_cache_control IN ACCESS EXCLUSIVE MODE")
            .execute(&mut *lock)
            .await
            .unwrap();
        let error = read_cache_epoch(&pool).await.unwrap_err();
        assert_eq!(
            error.as_database_error().unwrap().code().as_deref(),
            Some("55P03")
        );
        lock.rollback().await.unwrap();
        assert_eq!(settings().await.unwrap(), original);
    }

    #[tokio::test]
    async fn warm_public_memos_survive_exhausted_pool_and_refresh_failure() {
        use axum::{
            body::{Body, to_bytes},
            http::{Request, StatusCode},
        };
        use tower::ServiceExt;
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
            return;
        };
        let node = crate::tests::support::TestNode::with_pool_settings(
            "warm-cache-pool",
            pool.clone(),
            crate::Settings::for_tests(),
        )
        .await;
        node.state.sync.set_state(crate::SyncState::Syncing);
        sqlx::query("INSERT INTO content.snapshots (hash, init_timestamp, end_timestamp, replaced_hashes, number_of_entities, generation_time) VALUES ('cache-test-snapshot', '2020-01-01', '2020-01-02', '{}', 1, '2020-01-03')")
            .execute(&pool).await.unwrap();
        let routes = [
            "/content/deployments",
            "/content/pointer-changes",
            "/content/snapshots",
            "/content/entities/active/scenes",
        ];
        // Exercise the memoized history/list handlers through their router.
        let mut expected = Vec::new();
        for path in &routes[..] {
            let response = node
                .router()
                .oneshot(Request::get(*path).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            expected.push(to_bytes(response.into_body(), 1 << 20).await.unwrap());
        }
        let held = pool.acquire().await.unwrap();
        let refresh = tokio::spawn({
            let state = node.state.clone();
            async move { state.cache_epoch.refresh(&state.pool).await }
        });
        for (path, expected) in routes[..].iter().zip(&expected) {
            let response = tokio::time::timeout(
                Duration::from_millis(200),
                node.router()
                    .oneshot(Request::get(*path).body(Body::empty()).unwrap()),
            )
            .await
            .unwrap()
            .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(
                &to_bytes(response.into_body(), 1 << 20).await.unwrap(),
                expected
            );
        }
        assert!(refresh.await.unwrap().is_err());
        // Still inside the independent five-second payload TTL after failed refresh.
        let response = node
            .router()
            .oneshot(Request::get(routes[0]).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        drop(held);
    }

    #[tokio::test]
    async fn api_only_cache_refresh_observes_remote_flush_and_never_regresses() {
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        let node = crate::tests::support::TestNode::with_pool_settings(
            "api-only-cache-refresh",
            pool.clone(),
            crate::Settings::for_tests(),
        )
        .await;
        let jobs = crate::jobs::Jobs::new().with_fleet_jobs(false);
        spawn_cache_refresh(&jobs, node.state.clone());
        let epoch = flush_cache(&mut pool.acquire().await.unwrap())
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(12), async {
            while node.state.cache_epoch.key("key") != format!("{epoch}:key") {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        node.state.cache_epoch.observe(epoch - 1);
        assert_eq!(node.state.cache_epoch.key("key"), format!("{epoch}:key"));
        jobs.shutdown(Duration::from_secs(2)).await;
    }

    #[tokio::test]
    async fn pause_survives_a_new_control_and_force_releases_independent_waiters() {
        let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
            return;
        };
        let replica = other_pool(&pool).await;
        let mut conn = replica.acquire().await.unwrap();
        let pause = edit_sync(&mut conn, SyncAction::Pause).await.unwrap();
        drop(conn);
        let first = SyncControl::durable(pool.clone());
        let restarted = SyncControl::durable(other_pool(&pool).await);
        assert!(first.read().await.unwrap().paused);
        assert_eq!(restarted.read().await.unwrap(), pause);
        let cancel = CancellationToken::new();
        assert!(
            tokio::time::timeout(Duration::from_millis(30), first.wait_while_paused(&cancel))
                .await
                .is_err()
        );
        let mut conn = replica.acquire().await.unwrap();
        let force = edit_sync(&mut conn, SyncAction::Force).await.unwrap();
        assert_eq!(force.force_generation, pause.force_generation + 1);
        assert!(!force.paused);
        for control in [&first, &restarted] {
            assert!(
                !tokio::time::timeout(Duration::from_secs(2), control.wait_while_paused(&cancel))
                    .await
                    .unwrap()
            );
            assert_eq!(control.observed_revision(), Some(force.revision));
        }
        let mut tx = replica.begin().await.unwrap();
        edit_sync(&mut tx, SyncAction::Pause).await.unwrap();
        tx.rollback().await.unwrap();
        assert_eq!(read_sync(&pool).await.unwrap(), force);
    }

    #[tokio::test]
    async fn absent_or_blocked_authority_never_becomes_running_and_cancel_still_wins() {
        let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
            return;
        };
        let control = SyncControl::durable(pool.clone());
        assert!(!control.read().await.unwrap().paused);
        let mut lock = pool.begin().await.unwrap();
        sqlx::query("LOCK TABLE content.sync_control IN ACCESS EXCLUSIVE MODE")
            .execute(&mut *lock)
            .await
            .unwrap();
        let started = std::time::Instant::now();
        assert!(control.read().await.is_err());
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(control.is_paused());
        let cancel = CancellationToken::new();
        cancel.cancel();
        assert!(
            tokio::time::timeout(
                Duration::from_millis(100),
                control.wait_while_paused(&cancel)
            )
            .await
            .unwrap()
        );
        lock.rollback().await.unwrap();
        sqlx::query("DELETE FROM content.sync_control")
            .execute(&pool)
            .await
            .unwrap();
        assert!(control.read().await.is_err());
        assert!(SyncControl::durable(pool.clone()).read().await.is_err());
        assert!(
            read_sync(&pool).await.is_err(),
            "construction never reseeds missing authority"
        );
    }

    #[tokio::test]
    async fn snapshot_completion_cannot_consume_a_later_request_or_survive_lease_loss() {
        let Some(pool) = crate::db::scratch::isolated_pool(5).await else {
            return;
        };
        let replica = other_pool(&pool).await;
        let mut conn = replica.acquire().await.unwrap();
        let first = request_snapshot(&mut conn).await.unwrap();
        let second = request_snapshot(&mut conn).await.unwrap();
        complete_snapshot(&mut conn, first.requested_generation)
            .await
            .unwrap();
        let state = read_snapshot(&pool).await.unwrap();
        assert_eq!(state.requested_generation, second.requested_generation);
        assert_eq!(state.completed_generation, first.requested_generation);
        let jobs =
            crate::jobs::Jobs::with_leases(pool.clone(), crate::jobs::LeaseSettings::default());
        let guard = jobs
            .leases()
            .unwrap()
            .try_acquire("snapshot-generation-test")
            .await
            .unwrap()
            .unwrap();
        let pid = jobs.leases().unwrap().backend_pid().await.unwrap();
        sqlx::query("SELECT pg_terminate_backend($1)")
            .bind(pid)
            .execute(&mut *conn)
            .await
            .unwrap();
        let generation = second.requested_generation;
        assert!(
            guard
                .with_connection(move |conn| Box::pin(complete_snapshot(conn, generation)))
                .await
                .is_err()
        );
        assert_eq!(read_snapshot(&pool).await.unwrap(), state);
        complete_snapshot(&mut conn, generation).await.unwrap();
        assert_eq!(
            read_snapshot(&pool).await.unwrap().completed_generation,
            generation
        );
        drop(guard);
        assert!(jobs.shutdown(Duration::from_secs(3)).await.is_empty());
    }

    #[tokio::test]
    async fn a_flush_on_another_pool_prevents_old_fills_from_becoming_current() {
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        let replica = other_pool(&pool).await;
        let memo = Arc::new(crate::shared::cache::TtlMap::<String, String>::bounded(
            Duration::from_secs(60),
            8,
        ));
        let epoch = CacheEpoch::default();
        epoch.refresh(&pool).await.unwrap();
        let old_key = epoch.key("snapshots");
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        let old = tokio::spawn({
            let memo = memo.clone();
            async move {
                memo.get_or_fetch(old_key, || async move {
                    started_tx.send(()).unwrap();
                    release_rx.await.unwrap();
                    Ok::<_, ()>("old".to_string())
                })
                .await
                .unwrap()
            }
        });
        started_rx.await.unwrap();
        let mut conn = replica.acquire().await.unwrap();
        flush_cache(&mut conn).await.unwrap();
        epoch.refresh(&pool).await.unwrap();
        let current_key = epoch.key("snapshots");
        memo.get_or_fetch(current_key.clone(), || async { Ok::<_, ()>("new".into()) })
            .await
            .unwrap();
        release_tx.send(()).unwrap();
        assert_eq!(
            old.await.unwrap(),
            "old",
            "already admitted callers may finish"
        );
        assert_eq!(memo.get_fresh(&current_key).as_deref(), Some("new"));
        epoch.observe(0);
        assert_eq!(epoch.key("snapshots"), current_key);
        let restarted = CacheEpoch::default();
        restarted.refresh(&replica).await.unwrap();
        assert_eq!(restarted.key("snapshots"), current_key);
    }

    #[tokio::test]
    async fn additive_upgrade_installs_controls_once_and_preserves_intent() {
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        sqlx::query("DROP TABLE content.sync_control, content.snapshot_control, content.deployment_cache_control, content.operator_switches")
            .execute(&pool).await.unwrap();
        crate::db::schema_migrate::migrate(&pool, crate::db::SCHEMA_SQL, crate::db::MIGRATIONS_SQL)
            .await
            .unwrap();
        let mut conn = pool.acquire().await.unwrap();
        let paused = edit_sync(&mut conn, SyncAction::Pause).await.unwrap();
        let snapshot = request_snapshot(&mut conn).await.unwrap();
        let switches = edit_switches(&mut conn, SwitchEdit::Challenge("example-challenge".into()))
            .await
            .unwrap();
        let epoch = flush_cache(&mut conn).await.unwrap();
        drop(conn);
        crate::db::schema_migrate::migrate(&pool, crate::db::SCHEMA_SQL, crate::db::MIGRATIONS_SQL)
            .await
            .unwrap();
        assert_eq!(read_sync(&pool).await.unwrap(), paused);
        assert_eq!(read_snapshot(&pool).await.unwrap(), snapshot);
        assert_eq!(read_cache_epoch(&pool).await.unwrap(), epoch);
        assert_eq!(read_switches(&pool).await.unwrap(), switches);
    }

    /// No row or no answer changes nothing: before the first read the boot
    /// setting holds, after it the last switches read do.
    #[tokio::test]
    async fn unreadable_switches_keep_the_boot_setting_then_the_last_value() {
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        let nodes = |tag: &'static str, read_only: bool| {
            let settings = crate::Settings {
                read_only,
                ..crate::Settings::for_tests()
            };
            crate::tests::support::TestNode::with_pool_settings(tag, pool.clone(), settings)
        };
        let writable = nodes("switches-writable", false).await;
        let closed = nodes("switches-closed", true).await;
        sqlx::query("ALTER TABLE content.operator_switches RENAME TO hidden")
            .execute(&pool)
            .await
            .unwrap();
        for (node, read_only) in [(&writable, false), (&closed, true)] {
            node.state.load_switches().await.unwrap_err();
            assert_eq!(node.state.is_read_only(), read_only, "the boot setting");
            assert!(node.state.is_accepting_users());
        }
        sqlx::query("ALTER TABLE content.hidden RENAME TO operator_switches")
            .execute(&pool)
            .await
            .unwrap();
        let mut conn = pool.acquire().await.unwrap();
        edit_switches(&mut conn, SwitchEdit::ReadOnly(true))
            .await
            .unwrap();
        writable.state.load_switches().await.unwrap();
        assert!(writable.state.is_read_only());
        sqlx::query("DELETE FROM content.operator_switches")
            .execute(&pool)
            .await
            .unwrap();
        writable.state.load_switches().await.unwrap_err();
        assert!(writable.state.is_read_only(), "the last value read");
    }

    /// A slow read of older switches lands after a newer one.
    #[tokio::test]
    async fn an_older_read_does_not_undo_a_newer_switch() {
        let node = crate::tests::support::TestNode::without_db("switches-order").await;
        let switches = |read_only, revision| Switches {
            read_only,
            accepting_users: true,
            challenge: None,
            revision,
        };
        node.state.observe_switches(switches(true, 2));
        node.state.observe_switches(switches(false, 1));
        assert!(node.state.is_read_only());
        node.state.observe_switches(switches(false, 3));
        assert!(!node.state.is_read_only());
    }
}
