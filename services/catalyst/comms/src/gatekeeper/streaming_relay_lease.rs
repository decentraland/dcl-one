//! Serialize only the gap between a final LiveKit inventory and publisher startup.
use super::{CommsState, PUBLISHER, ParticipantInfo, fresh, now_ms};
use sqlx::{Connection, PgConnection, PgPool};
use tokio::time::{Duration, sleep, timeout};

pub(super) const LAUNCH_ID: &str = "dcl.castRelayLaunch";

// A dedicated connection keeps concurrent launches out of the pool used for
// renewal. Closing it rolls back the transaction even on task cancellation.
// The server-side timeout also covers a stalled node or lost connection.
async fn acquire(pool: &PgPool, room: &str) -> Result<Option<PgConnection>, sqlx::Error> {
    let mut conn = PgConnection::connect_with(&pool.connect_options()).await?;
    sqlx::query("BEGIN").execute(&mut conn).await?;
    // Allow for 2s inventory, 1s stdin, 5s registration and 2s termination.
    sqlx::query("SET LOCAL idle_in_transaction_session_timeout = '12s'")
        .execute(&mut conn)
        .await?;
    let held: bool = sqlx::query_scalar(
        "SELECT pg_try_advisory_xact_lock(hashtextextended('comms.cast.start:' || $1, 0))",
    )
    .bind(room)
    .fetch_one(&mut conn)
    .await?;
    Ok(held.then_some(conn))
}

pub(super) async fn claim(
    state: &CommsState,
    room: &str,
    observed: &mut Option<(String, i64)>,
) -> Option<PgConnection> {
    let lease = acquire(&state.pool, room)
        .await
        .map_err(|error| {
            tracing::warn!(room, %error, "Cast startup lock unavailable");
        })
        .ok()??;
    // Another replica may have started between initial discovery and acquisition.
    let participants = state
        .room_service()
        .list_participants(room)
        .await
        .map_err(|error| {
            tracing::warn!(room, %error, "Cast publisher recheck unavailable");
        })
        .ok()?;
    if participants
        .iter()
        .any(|p| p.identity == PUBLISHER && fresh(p, now_ms(), observed))
    {
        return None;
    }
    Some(lease)
}

// The fixed publisher identity alone could refer to a previous launch.
pub(super) async fn registered<Fut: Future<Output = Option<ParticipantInfo>> + Send>(
    launch: &str,
    mut lookup: impl FnMut() -> Fut,
) -> bool {
    timeout(Duration::from_secs(5), async {
        loop {
            if let Some(p) = lookup().await
                && p.identity == PUBLISHER
                && p.attributes.get(LAUNCH_ID).is_some_and(|id| id == launch)
            {
                return;
            }
            sleep(Duration::from_millis(250)).await;
        }
    })
    .await
    .is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn waits_for_this_launch_and_bounds_missing_registration() {
        let mut attempts = 0;
        assert!(
            registered("new", || {
                attempts += 1;
                let launch = if attempts < 16 { "old" } else { "new" };
                std::future::ready(Some(ParticipantInfo {
                    identity: PUBLISHER.into(),
                    sid: launch.into(),
                    metadata: None,
                    attributes: [(LAUNCH_ID.into(), launch.into())].into(),
                    joined_at: None,
                    can_update_metadata: Some(true),
                }))
            })
            .await
        );
        assert_eq!(attempts, 16);
        assert!(!registered("new", || std::future::ready(None)).await);
    }

    #[tokio::test]
    async fn startup_is_exclusive_per_room_and_leaves_the_pool_available() {
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
            assert!(
                std::env::var_os("GITHUB_ACTIONS").is_none(),
                "Cast lease test requires CATALYST_TEST_DATABASE_URL in CI"
            );
            eprintln!("skipping Cast lease test: CATALYST_TEST_DATABASE_URL not set");
            return;
        };
        let _pooled = pool.acquire().await.unwrap();
        let mut first = acquire(&pool, "room-a").await.unwrap().unwrap();
        assert!(acquire(&pool, "room-a").await.unwrap().is_none());
        assert!(acquire(&pool, "room-b").await.unwrap().is_some());
        sqlx::query("ROLLBACK").execute(&mut first).await.unwrap();
        assert!(acquire(&pool, "room-a").await.unwrap().is_some());
    }
}
