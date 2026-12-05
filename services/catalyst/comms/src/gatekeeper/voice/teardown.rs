//! Bounded, restartable work under the existing voice-expiry lease.
use super::*;

#[derive(sqlx::FromRow)]
struct Teardown {
    incarnation: Uuid,
    logical_id: Uuid,
    room_name: String,
    room_sid: Option<String>,
    provision_started: bool,
    media_closed: bool,
    accounted: bool,
    retired_at: chrono::NaiveDateTime,
    participant_count: i64,
}

pub(super) async fn drain(state: &CommsState, kind: &str) -> Result<(), ApiError> {
    use futures::{StreamExt, stream};
    // Advance the due time in the claim. Process death leaves a finite wait.
    // Every subsequent effect is fenced by immutable incarnation / stage.
    let items = sqlx::query_as::<_,Teardown>(
        "WITH due AS (SELECT incarnation FROM social.voice_rooms WHERE kind=$1 AND retired_at IS NOT NULL AND NOT(media_closed AND accounted) AND retry_at<=now()
         ORDER BY retry_at,incarnation LIMIT $2 FOR UPDATE SKIP LOCKED)
         UPDATE social.voice_rooms v SET retry_at=now()+interval '10 seconds' FROM due WHERE v.incarnation=due.incarnation RETURNING v.*")
        .bind(kind).bind(state.voice_db.config().expired_batch_size).fetch_all(&state.pool).await?;
    // Each failed item has its own durable retry deadline. Returning a job
    // error here would apply the scheduler's ten-minute backoff to every
    // other due room, including later private and community calls.
    stream::iter(items)
        .for_each_concurrent(
            crate::shared::livekit::KICK_CONCURRENCY,
            |item| async move {
                if let Err(e) = finish(state, kind, &item).await {
                    tracing::warn!(room=%item.room_name,error=%e,"voice teardown remains pending");
                }
            },
        )
        .await;
    Ok(())
}

pub(super) async fn finish_one(state: &CommsState, name: &str) -> Result<(), ApiError> {
    let item = sqlx::query_as::<_,Teardown>("UPDATE social.voice_rooms SET retry_at=now()+ interval '10 seconds' WHERE room_name=$1 AND retired_at IS NOT NULL AND NOT media_closed AND retry_at<=now() RETURNING *")
        .bind(name).fetch_optional(&state.pool).await?;
    if let Some(item) = item {
        let kind = if crate::rooms::community_id_from_room_name(name).is_some() {
            "community"
        } else {
            "private"
        };
        if let Err(e) = finish(state, kind, &item).await {
            tracing::warn!(room=name,error=%e,"voice teardown remains pending");
        }
    }
    let pending: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM social.voice_rooms WHERE room_name=$1 AND NOT media_closed)",
    )
    .bind(name)
    .fetch_one(&state.pool)
    .await?;
    if pending {
        return Err(ApiError::http(409, "Voice call is ending"));
    }
    Ok(())
}

async fn finish(state: &CommsState, kind: &str, item: &Teardown) -> Result<(), ApiError> {
    let media = if item.media_closed {
        Ok(())
    } else {
        finish_media(state, kind, item).await
    };
    let accounting = if item.accounted {
        Ok(())
    } else {
        finish_accounting(state, item).await
    };
    if media.is_err() || accounting.is_err() {
        let stage = match (media.is_err(), accounting.is_err()) {
            (true, true) => "media and accounting",
            (true, false) => "media",
            _ => "accounting",
        };
        sqlx::query("UPDATE social.voice_rooms SET last_failure_stage=$2 WHERE incarnation=$1 AND ((NOT media_closed AND $3) OR (NOT accounted AND $4))")
            .bind(item.incarnation).bind(stage).bind(media.is_err()).bind(accounting.is_err()).execute(&state.pool).await?;
    }
    media.and(accounting)
}

async fn finish_media(state: &CommsState, kind: &str, item: &Teardown) -> Result<(), ApiError> {
    let legacy = !item.room_name.contains('.');
    if legacy || item.provision_started {
        let client = if legacy {
            if !state.livekit.configured {
                return Err(service_unavailable("Legacy room provider unavailable"));
            }
            state.room_service()
        } else {
            state.voice_room_service()?
        };
        if item.provision_started && item.room_sid.is_none() {
            let info = tokio::time::timeout(
                std::time::Duration::from_secs(5),
                client.get_room_info(&item.room_name),
            )
            .await
            .map_err(|_| service_unavailable("Voice room observation timed out"))?
            .map_err(|_| service_unavailable("Voice room observation failed"))?;
            let sid = info
                .as_ref()
                .and_then(|v| v.get("sid"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| service_unavailable("Voice room provisioning outcome is unknown"))?;
            // Persist observation before dispatch. A lost delete response can now retry safely.
            state.voice_db.confirm_room(&item.room_name, sid).await?;
        }
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            client.delete_room(&item.room_name),
        )
        .await
        .map_err(|_| service_unavailable("Voice room deletion timed out"))?
        .map_err(|_| service_unavailable("Voice room deletion failed"))?;
        let observed = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            client.get_room_info(&item.room_name),
        )
        .await
        .map_err(|_| service_unavailable("Voice room closure check timed out"))?
        .map_err(|_| service_unavailable("Voice room closure check failed"))?;
        if observed.is_some() {
            return Err(service_unavailable("Voice room still exists"));
        }
    }
    let mut tx = state.pool.begin().await?;
    let changed = sqlx::query(
        "UPDATE social.voice_rooms SET media_closed=true WHERE incarnation=$1 AND NOT media_closed",
    )
    .bind(item.incarnation)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if changed != 0 && kind == "community" {
        // Complete the logical close callback before the unique slot can
        // admit another generation, including when two drainers overlap.
        state
            .social
            .community_voice_room_closed(CommunityId::from_uuid(item.logical_id))
            .await;
    }
    remove_completed(&mut tx, item.incarnation).await?;
    tx.commit().await?;
    Ok(())
}

async fn finish_accounting(state: &CommsState, item: &Teardown) -> Result<(), ApiError> {
    let key = format!("community-streaming-ended-{}", item.incarnation);
    let id = CommunityId::from_uuid(item.logical_id);
    let event = community_streaming_ended_event(
        &id.to_string(),
        item.participant_count,
        &key,
        item.retired_at.and_utc().timestamp_millis(),
    );
    state
        .social
        .record_community_voice_ended(id, &key, &event, item.retired_at)
        .await?;
    let mut tx = state.pool.begin().await?;
    sqlx::query(
        "UPDATE social.voice_rooms SET accounted=true WHERE incarnation=$1 AND NOT accounted",
    )
    .bind(item.incarnation)
    .execute(&mut *tx)
    .await?;
    remove_completed(&mut tx, item.incarnation).await?;
    tx.commit().await?;
    Ok(())
}

async fn remove_completed(conn: &mut sqlx::PgConnection, incarnation: Uuid) -> sqlx::Result<()> {
    sqlx::query(
        "DELETE FROM social.voice_rooms WHERE incarnation=$1 AND media_closed AND accounted",
    )
    .bind(incarnation)
    .execute(conn)
    .await?;
    Ok(())
}
