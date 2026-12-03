//! Reservations for the initial player JWTs issued by Catalyst.
use super::functions::bounded;
use crate::gatekeeper::CommsState;
use crate::presence::{ADMISSION_TTL, Presence, Scope};
use crate::shared::livekit::{AccessToken, TOKEN_LEEWAY};
use crate::world_identity::WorldName;
use sqlx::PgPool;
use std::collections::HashSet;

/// The World and scene adapter routes retain their own error envelopes.
pub(super) async fn reserve(
    state: &CommsState,
    world: &WorldName,
    scenes: bool,
    token: &AccessToken,
) -> anyhow::Result<Option<u64>> {
    let roster = state
        .presence
        .admission_roster(state, world.key(), scenes)
        .await?;
    let limit = state.world_mint.max_users_per_world;
    if roster.count >= limit {
        return Ok(None);
    }
    let issued = bounded(reserve_on(
        &state.pool,
        world,
        scenes,
        token,
        &state.presence,
        limit,
    ))
    .await?;
    Ok(issued.map(u64::try_from).transpose()?)
}

async fn reserve_on(
    pool: &PgPool,
    world: &WorldName,
    scenes: bool,
    token: &AccessToken,
    presence: &Presence,
    limit: i64,
) -> Result<Option<i64>, sqlx::Error> {
    // A verifier can accept the whole last NumericDate second, and a replica
    // can still use an observation taken just before that last connection.
    let lifetime = i64::try_from(token.ttl.as_secs() + TOKEN_LEEWAY + 1 + ADMISSION_TTL.as_secs())
        .map_err(|error| sqlx::Error::Encode(Box::new(error)))?;
    let mut tx = pool
        .begin_with("BEGIN ISOLATION LEVEL READ COMMITTED")
        .await?;
    sqlx::query("SET LOCAL statement_timeout = '500ms'")
        .execute(&mut *tx)
        .await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('world-admission:' || $1, $2))")
        .bind(world.key())
        .bind(i64::from(scenes))
        .execute(&mut *tx)
        .await?;
    // Use a new READ COMMITTED snapshot after taking the lock. Include a
    // bounded extra row to detect a lowered ceiling or an oversized scope.
    const READ_LIMIT: i64 = 100_000;
    let scan_limit = limit.min(READ_LIMIT);
    let held: Vec<(String, String)> = sqlx::query_as(
        "SELECT room, identity FROM social.world_admission_reservations
     WHERE world_name=$1 AND scenes=$2 AND expires_at > statement_timestamp()
     LIMIT $3",
    )
    .bind(world.key())
    .bind(scenes)
    .bind(scan_limit + 1)
    .fetch_all(&mut *tx)
    .await?;
    let scope = if scenes {
        Scope::Scenes(world.key().into())
    } else {
        Scope::Lobby(world.key().into())
    };
    // Invalidation, expiry or replacement while waiting for SQL must be visible here.
    let roster = presence
        .cached_admission(&scope)
        .ok_or_else(|| sqlx::Error::Protocol("World occupancy observation unavailable".into()))?;
    let room = token.grants.room.as_str();
    let identity = token.identity.as_str();
    let mut outstanding: HashSet<_> = held.iter().map(|(r, i)| (r.as_str(), i.as_str())).collect();
    let mut already_charged = outstanding.contains(&(room, identity));
    for (r, i) in roster.occupants() {
        already_charged |= (r, i) == (room, identity);
        outstanding.remove(&(r, i));
    }
    let charged = roster.count + crate::casts::len_i64(outstanding.len());
    if crate::casts::len_i64(held.len()) > READ_LIMIT && limit > READ_LIMIT {
        return Err(sqlx::Error::Protocol(
            "World capacity inventory exceeds the read budget".into(),
        ));
    }
    if crate::casts::len_i64(held.len()) > limit
        || roster.count >= limit
        || charged > limit
        || (charged == limit && !already_charged)
    {
        return Ok(None);
    }
    // Mint from this same database second, so expiry cannot drift from
    // the claim if a process pauses before it signs or returns the JWT.
    let issued_at: i64 = sqlx::query_scalar(
        "INSERT INTO social.world_admission_reservations AS r
            (world_name, scenes, room, identity, expires_at)
         VALUES ($1,$2,$3,$4, date_trunc('second', statement_timestamp()) + $5::bigint * interval '1 second')
         ON CONFLICT (world_name, scenes, room, identity) DO UPDATE
            SET expires_at = greatest(r.expires_at, excluded.expires_at)
         RETURNING floor(extract(epoch FROM statement_timestamp()))::bigint"
    )
    .bind(world.key())
    .bind(scenes)
    .bind(room)
    .bind(identity)
    .bind(lifetime)
    .fetch_one(&mut *tx)
    .await?;
    // Drain inactive scopes as well. Every insertion pays for up to four
    // expired rows, including when the deployment has no fleet-job runner.
    sqlx::query(
        "DELETE FROM social.world_admission_reservations WHERE ctid IN (
        SELECT ctid FROM social.world_admission_reservations
        WHERE expires_at <= statement_timestamp() ORDER BY expires_at
        LIMIT 4 FOR UPDATE SKIP LOCKED
     )",
    )
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Some(issued_at))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shared::livekit::join_grants;

    fn token(room: &str, identity: &str) -> AccessToken {
        AccessToken::new("key", "secret", identity, join_grants(room))
    }

    #[tokio::test]
    async fn waiting_replica_counts_a_reservation_committed_after_its_lock_request() {
        let Some(pool) = crate::db::scratch::pool(3).await else {
            return;
        };
        let label = format!("capacity-{}", uuid::Uuid::new_v4());
        let replica = sqlx::postgres::PgPoolOptions::new()
            .max_connections(1)
            .connect_with(
                pool.connect_options()
                    .as_ref()
                    .clone()
                    .application_name(&label),
            )
            .await
            .unwrap();
        sqlx::query("SET default_transaction_isolation = 'repeatable read'")
            .execute(&replica)
            .await
            .unwrap();
        let world = WorldName::parse(&format!("{label}.dcl.eth")).unwrap();
        let mut first = pool.begin().await.unwrap();
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('world-admission:' || $1, 0))")
            .bind(world.key())
            .execute(&mut *first)
            .await
            .unwrap();
        sqlx::query("INSERT INTO social.world_admission_reservations VALUES ($1,false,'lobby','one',clock_timestamp() + interval '5 minutes')")
            .bind(world.key()).execute(&mut *first).await.unwrap();

        let waiter = tokio::spawn(async move {
            let presence = Presence::new();
            presence.complete_empty_fixture();
            reserve_on(
                &replica,
                &world,
                false,
                &token("lobby", "two"),
                &presence,
                1,
            )
            .await
        });
        loop {
            let waiting: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM pg_stat_activity
                 WHERE application_name=$1 AND wait_event_type='Lock')",
            )
            .bind(&label)
            .fetch_one(&pool)
            .await
            .unwrap();
            if waiting || waiter.is_finished() {
                break;
            }
            tokio::task::yield_now().await;
        }
        first.commit().await.unwrap();
        // With a stalled test runner the lock can time out and correctly refuse.
        match waiter.await.unwrap() {
            Ok(outcome) => assert!(outcome.is_none()),
            Err(sqlx::Error::Database(error)) if error.code().as_deref() == Some("57014") => {}
            Err(error) => panic!("unexpected admission result: {error}"),
        }
    }

    #[tokio::test]
    async fn pending_grants_merge_with_observed_room_identities_and_expire_on_database_time() {
        let Some(pool) = crate::db::scratch::pool(2).await else {
            return;
        };
        let world =
            WorldName::parse(&format!("capacity-{}.dcl.eth", uuid::Uuid::new_v4())).unwrap();
        let presence = Presence::new();
        presence.complete_empty_fixture();
        let first = token("scene-a", "one");
        let issue = reserve_on(&pool, &world, true, &first, &presence, 2)
            .await
            .unwrap()
            .unwrap();
        let expiry: i64 = sqlx::query_scalar("SELECT extract(epoch FROM expires_at)::bigint FROM social.world_admission_reservations WHERE world_name=$1")
            .bind(world.key()).fetch_one(&pool).await.unwrap();
        assert_eq!(
            u64::try_from(expiry).unwrap(),
            u64::try_from(issue).unwrap()
                + first.ttl.as_secs()
                + TOKEN_LEEWAY
                + 1
                + ADMISSION_TTL.as_secs()
        );
        presence.peer_joined("one", world.key(), "scene-a", true);
        let second = token("scene-b", "one");
        assert!(
            reserve_on(&pool, &world, true, &second, &presence, 2)
                .await
                .unwrap()
                .is_some(),
            "an observed reservation counts once, and a second room needs its own slot"
        );
        assert!(
            reserve_on(&pool, &world, true, &second, &presence, 2)
                .await
                .unwrap()
                .is_some(),
            "reissuing the pending grant uses its existing slot"
        );
        let third = token("scene-a", "three");
        assert!(
            reserve_on(&pool, &world, true, &third, &presence, 2)
                .await
                .unwrap()
                .is_none()
        );
        sqlx::query("UPDATE social.world_admission_reservations SET expires_at=clock_timestamp() WHERE world_name=$1")
            .bind(world.key()).execute(&pool).await.unwrap();
        assert!(
            reserve_on(&pool, &world, true, &third, &presence, 2)
                .await
                .unwrap()
                .is_some()
        );
        presence.peer_joined("three", world.key(), "scene-a", true);
        assert!(
            reserve_on(&pool, &world, true, &third, &presence, 2)
                .await
                .unwrap()
                .is_none(),
            "a fully occupied roster retains the existing full-world refusal"
        );
    }
}
