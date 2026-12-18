//! Serialize only the gap between a final LiveKit inventory and publisher startup.
use super::{CommsState, PUBLISHER, fresh, now_ms};
use sqlx::{Connection, PgConnection, PgPool};

// A dedicated connection keeps concurrent launches out of the pool used for
// renewal. Closing it rolls back the transaction even on task cancellation.
// The server-side timeout also covers a stalled node or lost connection.
async fn acquire(pool: &PgPool, room: &str) -> Result<Option<PgConnection>, sqlx::Error> {
    let mut conn = PgConnection::connect_with(&pool.connect_options()).await?;
    sqlx::query("BEGIN").execute(&mut conn).await?;
    sqlx::query("SET LOCAL idle_in_transaction_session_timeout = '8s'")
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn startup_is_exclusive_per_room_and_leaves_the_pool_available() {
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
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
