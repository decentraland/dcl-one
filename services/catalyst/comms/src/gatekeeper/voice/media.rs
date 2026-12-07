//! Persist the media target independently of the voice presence rows.
use super::*;

impl VoiceDb {
    pub(in crate::gatekeeper::voice) async fn confirmed_room_sid(
        &self,
        name: &str,
    ) -> sqlx::Result<Option<String>> {
        sqlx::query_scalar("SELECT room_sid FROM social.voice_rooms WHERE room_name=$1 AND NOT media_closed AND retired_at IS NULL AND room_sid IS NOT NULL")
            .bind(name).fetch_optional(&self.pool).await
    }

    pub(in crate::gatekeeper::voice) async fn claim_confirmed_rooms(
        &self,
    ) -> sqlx::Result<Vec<(String, String)>> {
        // The retry time also bounds inventory checks while a confirmed room is active.
        // Retirement resets it so an outstanding observation never delays teardown.
        sqlx::query_as(
            "WITH due AS (
            SELECT incarnation FROM social.voice_rooms WHERE NOT media_closed AND retired_at IS NULL
            AND room_sid IS NOT NULL AND position('.' IN room_name)>0 AND retry_at<=now()
            ORDER BY retry_at,incarnation LIMIT $1 FOR UPDATE SKIP LOCKED)
            UPDATE social.voice_rooms v SET retry_at=now()+interval '60 seconds'
            FROM due WHERE v.incarnation=due.incarnation RETURNING v.room_name,v.room_sid",
        )
        .bind(self.config().expired_batch_size.clamp(0, 100))
        .fetch_all(&self.pool)
        .await
    }

    pub async fn current_room(
        &self,
        kind: &str,
        id: Uuid,
    ) -> sqlx::Result<Option<(String, Option<String>)>> {
        sqlx::query_as("SELECT room_name, room_sid FROM social.voice_rooms WHERE kind=$1 AND logical_id=$2 AND NOT media_closed AND retired_at IS NULL")
            .bind(kind).bind(id).fetch_optional(&self.pool).await
    }

    pub async fn claim_room_provision(&self, name: &str) -> sqlx::Result<bool> {
        Ok(sqlx::query("UPDATE social.voice_rooms SET provision_started=true,retry_at=now()+interval '10 seconds' WHERE room_name=$1 AND retired_at IS NULL AND room_sid IS NULL AND NOT provision_started")
            .bind(name).execute(&self.pool).await?.rows_affected() == 1)
    }

    /// Inventory confirmed absence. An unacknowledged create may still arrive,
    /// so abandon its name before dispatching another. SID confirmation and
    /// this update serialize on the same row, before any token can be minted.
    pub(in crate::gatekeeper::voice) async fn replace_unissued_room(
        &self,
        name: &str,
    ) -> sqlx::Result<Option<String>> {
        sqlx::query_scalar(
            "UPDATE social.voice_rooms SET incarnation=$2,
            room_name='voice-chat-' || kind || '-' || logical_id::text || '.' || $2::uuid::text,
            retry_at=now()+interval '10 seconds'
            WHERE room_name=$1 AND NOT media_closed AND retired_at IS NULL AND provision_started
            AND room_sid IS NULL AND retry_at<=now() RETURNING room_name",
        )
        .bind(name)
        .bind(Uuid::new_v4())
        .fetch_optional(&self.pool)
        .await
    }

    pub async fn confirm_room(&self, name: &str, sid: &str) -> sqlx::Result<bool> {
        let active: Option<bool> = sqlx::query_scalar(
            "UPDATE social.voice_rooms SET room_sid=$2,provision_started=true WHERE room_name=$1 AND NOT media_closed AND (room_sid IS NULL OR room_sid=$2) RETURNING retired_at IS NULL")
            .bind(name).bind(sid).fetch_optional(&self.pool).await?;
        Ok(active == Some(true))
    }
}

/// Caller holds the parent call/community lock. The partial unique index keeps
/// an ending room in its slot until the worker has observed media closure.
pub(super) async fn reserve_on(
    conn: &mut sqlx::PgConnection,
    kind: &str,
    id: Uuid,
    participants: &[String],
) -> sqlx::Result<Option<String>> {
    let incarnation = Uuid::new_v4();
    let name = format!("voice-chat-{kind}-{id}.{incarnation}");
    sqlx::query_scalar("INSERT INTO social.voice_rooms(incarnation,kind,logical_id,room_name,participants) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(kind,logical_id) WHERE NOT media_closed DO UPDATE SET logical_id=excluded.logical_id
        WHERE social.voice_rooms.retired_at IS NULL AND position('.' IN social.voice_rooms.room_name) > 0 RETURNING room_name")
        .bind(incarnation).bind(kind).bind(id).bind(name).bind(participants).fetch_optional(conn).await
}

pub(super) async fn parties_ending(
    conn: &mut sqlx::PgConnection,
    parties: &[String],
) -> sqlx::Result<bool> {
    sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM social.voice_rooms WHERE participants && $1 AND retired_at IS NOT NULL AND NOT media_closed)")
        .bind(parties).fetch_one(conn).await
}

// The state update runs in the same transaction that removes presence. A
// replacement keeps the old obligation distinct even if ranking is retried.
pub(in crate::gatekeeper) async fn retire_on(
    conn: &mut sqlx::PgConnection,
    kind: &str,
    id: Uuid,
    count: i64,
    at: NaiveDateTime,
) -> sqlx::Result<()> {
    sqlx::query("UPDATE social.voice_rooms SET retired_at=$3,participant_count=$4,accounted=(kind='private' OR $4=0),retry_at=now() WHERE kind=$1 AND logical_id=$2 AND NOT media_closed AND retired_at IS NULL")
        .bind(kind).bind(id).bind(at).bind(count).execute(conn).await?;
    Ok(())
}
