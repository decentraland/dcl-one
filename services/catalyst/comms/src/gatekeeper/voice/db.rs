//! Voice presence over `social.private_voice_chats` +
//! `social.private_voice_chat_participants` (a call and its presence share one
//! lifecycle; the room is `voice-chat-private-<call id>`) and
//! `social.community_voice_chat_users` keyed by `(community_id, address)` (the
//! room is `voice-chat-community-<community id>`). Generated names append
//! `:<generation uuid>` to either base. Presence is not
//! permission: the join paths re-check the platform ban before a row lands.
//! Liveness is `status`/`joined_at`/`status_updated_at` against a TTL, and
//! every cutoff is computed here and bound, never spelled into the statement.

use std::collections::BTreeMap;

use chrono::{Duration, NaiveDateTime};
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::{Address, CommunityId};

use crate::shared::now_utc;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VoiceChatUserStatus {
    Connected,
    ConnectionInterrupted,
    Disconnected,
    NotConnected,
}

impl VoiceChatUserStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            VoiceChatUserStatus::Connected => "connected",
            VoiceChatUserStatus::ConnectionInterrupted => "connection_interrupted",
            VoiceChatUserStatus::Disconnected => "disconnected",
            VoiceChatUserStatus::NotConnected => "not_connected",
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct VoiceDbConfig {
    pub connection_interrupted_ttl_ms: i64,
    pub initial_connection_ttl_ms: i64,
    pub community_no_moderator_ttl_ms: i64,
    pub expired_batch_size: i64,
}

impl Default for VoiceDbConfig {
    fn default() -> Self {
        Self {
            connection_interrupted_ttl_ms: 300_000,
            initial_connection_ttl_ms: 300_000,
            community_no_moderator_ttl_ms: 300_000,
            expired_batch_size: 50,
        }
    }
}

/// The cutoffs of one statement, computed once from `now`.
struct Cutoffs {
    interrupted: NaiveDateTime,
    initial: NaiveDateTime,
    no_moderator: NaiveDateTime,
}

impl VoiceDbConfig {
    /// The comms liveness predicate for a caller's SQL alias and cutoff bind positions.
    /// Arguments are SQL identifiers supplied by trusted in-tree query builders.
    pub fn connected_sql(alias: &str, interrupted: &str, initial: &str) -> String {
        let prefix = if alias.is_empty() {
            String::new()
        } else {
            format!("{alias}.")
        };
        CONNECTED_SQL
            .replace("status_updated_at", &format!("{prefix}status_updated_at"))
            .replace("joined_at", &format!("{prefix}joined_at"))
            .replace("status =", &format!("{prefix}status ="))
            .replace("$1", "__INTERRUPTED_CUTOFF__")
            .replace("$2", initial)
            .replace("__INTERRUPTED_CUTOFF__", interrupted)
    }

    pub fn sql_cutoffs(&self) -> (NaiveDateTime, NaiveDateTime) {
        let values = self.cutoffs();
        (values.interrupted, values.initial)
    }

    fn cutoffs(&self) -> Cutoffs {
        let now = now_utc();
        Cutoffs {
            interrupted: now - Duration::milliseconds(self.connection_interrupted_ttl_ms),
            initial: now - Duration::milliseconds(self.initial_connection_ttl_ms),
            no_moderator: now - Duration::milliseconds(self.community_no_moderator_ttl_ms),
        }
    }
}

const ACTIVE_CALL_OF_SQL: &str = "SELECT call_id FROM social.private_voice_chat_participants WHERE address = $3 AND ( \
                status = 'connected' \
                OR (status = 'connection_interrupted' AND status_updated_at > $1) \
                OR (status = 'not_connected' AND joined_at > $2) \
             ) \
             ORDER BY CASE status WHEN 'connected' THEN 1 WHEN 'connection_interrupted' THEN 2 WHEN 'not_connected' THEN 3 ELSE 4 END, \
                      status_updated_at DESC \
             LIMIT 1";

fn community_voice_presence_sql() -> String {
    format!(
        "SELECT EXISTS (SELECT 1 FROM social.community_voice_chat_users WHERE address = $3 AND {CONNECTED_SQL})"
    )
}

/// The "still counts as present" predicate over `$1` = the interrupted
/// cutoff and `$2` = the initial-connection cutoff.
const CONNECTED_SQL: &str = "(status = 'connected' \
     OR (status = 'connection_interrupted' AND status_updated_at > $1) \
     OR (status = 'not_connected' AND joined_at > $2))";

/// The community of `room.community_id` is inactive or suspended.
const CLOSED_COMMUNITY_SQL: &str = "(SELECT c.active AND NOT c.suspended \
     FROM social.communities c WHERE c.id = room.community_id) IS NOT TRUE";

#[derive(Debug, Clone)]
pub struct VoiceChatUserRow {
    pub address: String,
    pub status: String,
    pub joined_at: i64,
    pub status_updated_at: i64,
}

#[derive(Debug, Clone)]
pub struct CommunityVoiceChatUserRow {
    pub address: String,
    pub is_moderator: bool,
    pub status: String,
    pub joined_at: i64,
    pub status_updated_at: i64,
    pub sid: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ActiveCommunityVoiceChat {
    pub community_id: CommunityId,
    pub participant_count: i64,
    pub moderator_count: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrivateJoin {
    Inactive,
    NotInRoom,
    Joined { old_call: Uuid },
}

/// An accepted call that was ended: its row, and who was in it.
#[derive(Debug, Clone)]
pub struct EndedPrivateCall {
    pub(super) generation: Option<Uuid>,
    pub(super) cleanup_revision: Uuid,
    pub call: PrivateVoiceChatRow,
    pub users: Vec<String>,
}

#[derive(Debug)]
pub enum DeleteRoomError {
    RoomDoesNotExist,
    Db(sqlx::Error),
}

#[derive(Debug)]
pub enum CreatePrivateCallError {
    /// The room exists for another party pair: its id cannot admit these wallets.
    PartiesDiffer,
    Db(sqlx::Error),
}

impl From<sqlx::Error> for CreatePrivateCallError {
    fn from(e: sqlx::Error) -> Self {
        Self::Db(e)
    }
}

#[derive(Debug)]
pub enum CommunityJoinError {
    /// `community_voice_chat_users.community_id` references `communities`:
    /// a room can only exist for a community this database holds.
    CommunityNotFound,
    Db(sqlx::Error),
}

fn ms(t: NaiveDateTime) -> i64 {
    t.and_utc().timestamp_millis()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrivateVoiceChatRow {
    pub id: Uuid,
    pub caller_address: String,
    pub callee_address: String,
}

pub fn voice_row(r: &sqlx::postgres::PgRow) -> PrivateVoiceChatRow {
    PrivateVoiceChatRow {
        id: r.get::<Uuid, _>("id"),
        caller_address: r.get::<String, _>("caller_address"),
        callee_address: r.get::<String, _>("callee_address"),
    }
}

/// The outcome of creating a pending private call.
#[derive(Debug, Default)]
pub struct StartOutcome {
    /// The new call, or `None` when a participant is busy.
    pub started: Option<Uuid>,
}

/// A pending call to delete: one nobody accepted, so it has no participant
/// rows. An accepted call ends through `end_private_call` instead, which
/// deletes its room.
#[derive(Debug, Clone)]
pub enum PendingPrivateCall {
    Id(Uuid),
    /// Rejected: only by its callee (upstream `voice.ts:156-157`).
    Rejected {
        id: Uuid,
        callee: String,
    },
    /// Ended: only by one of its parties (upstream `voice.ts:189-191`).
    Ended {
        id: Uuid,
        party: String,
    },
}

/// Locks the source rows until required media cleanup has succeeded. Dropping
/// it rolls back without losing the old-call identity needed by a retry.
pub(super) struct PreparedPrivateJoin<'a> {
    txn: sqlx::Transaction<'a, sqlx::Postgres>,
    pub outcome: PrivateJoin,
    address: String,
    call_id: Uuid,
}

impl PreparedPrivateJoin<'_> {
    pub async fn commit(mut self) -> Result<PrivateJoin, sqlx::Error> {
        if let PrivateJoin::Joined { old_call } = &self.outcome {
            sqlx::query("UPDATE social.private_voice_chat_participants SET status = CASE WHEN call_id = $1 THEN 'connected' ELSE 'disconnected' END, status_updated_at = $4 WHERE address = $2 AND call_id IN ($1, $3)")
                .bind(self.call_id).bind(&self.address).bind(old_call).bind(now_utc())
                .execute(&mut *self.txn).await?;
        }
        self.txn.commit().await?;
        Ok(self.outcome)
    }
}

pub(super) const VOICE_DELETE_SLOTS: usize = 4;

#[derive(Clone)]
pub struct VoiceDb {
    // Shared by explicit ends, webhook deletes and expiry on this replica.
    // Metadata inventory and due repairs never compete for these permits.
    pub(super) deletes: std::sync::Arc<tokio::sync::Semaphore>,
    pool: PgPool,
    cfg: VoiceDbConfig,
}

pub(super) struct RetiredCommunity {
    pub members: i64,
    pub generation: Option<Uuid>,
    pub revision: Uuid,
    pub tx: sqlx::Transaction<'static, sqlx::Postgres>,
}

async fn lock_community(conn: &mut sqlx::PgConnection, id: Uuid) -> sqlx::Result<()> {
    sqlx::query(
        "SELECT pg_advisory_xact_lock(hashtextextended('voice.room:' || $1::uuid::text, 0))",
    )
    .bind(id)
    .execute(conn)
    .await?;
    Ok(())
}

pub(super) async fn locked_generation(
    conn: &mut sqlx::PgConnection,
    community: CommunityId,
) -> sqlx::Result<Option<Option<Uuid>>> {
    sqlx::query_scalar("SELECT room_generation FROM social.community_voice_chat_users WHERE community_id=$1 ORDER BY address LIMIT 1 FOR UPDATE")
        .bind(community).fetch_optional(conn).await
}

impl VoiceDb {
    pub fn new(pool: PgPool, cfg: VoiceDbConfig) -> Self {
        Self {
            pool,
            cfg,
            deletes: std::sync::Arc::new(tokio::sync::Semaphore::new(VOICE_DELETE_SLOTS)),
        }
    }

    /// Test setup only: insert a pending call without the busy check.
    #[cfg(any(test, feature = "test-support"))]
    pub async fn seed_pending_private_call(
        &self,
        caller: &str,
        callee: &str,
    ) -> Result<Uuid, sqlx::Error> {
        let id = Uuid::new_v4();
        sqlx::query("INSERT INTO social.private_voice_chats (id, caller_address, callee_address) VALUES ($1, $2, $3)")
            .bind(id)
            .bind(caller.to_lowercase())
            .bind(callee.to_lowercase())
            .execute(&self.pool)
            .await?;
        Ok(id)
    }

    /// Starts the call unless a participant is busy. Sorted per-participant
    /// advisory locks serialize overlapping starts. Pending calls remain busy
    /// until the expiry sweep deletes them, including calls older than its TTL.
    pub async fn create_pending_private_call(
        &self,
        caller: &str,
        callee: &str,
        _expiration_ms: i64,
    ) -> Result<StartOutcome, sqlx::Error> {
        let caller = caller.to_lowercase();
        let callee = callee.to_lowercase();
        let mut participants = vec![caller.clone(), callee.clone()];
        participants.sort();

        let mut tx = self.pool.begin().await?;
        // The fresh probe after waiting for a participant lock must see the
        // previous winner even when the role default is REPEATABLE READ.
        sqlx::query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
            .execute(&mut *tx)
            .await?;
        sqlx::query("SELECT pg_advisory_xact_lock(hashtext('private-voice:' || p)) FROM unnest($1::text[]) AS t(p)")
            .bind(&participants)
            .execute(&mut *tx)
            .await?;
        let inserted: Option<Uuid> = sqlx::query_scalar(
            "INSERT INTO social.private_voice_chats (id, caller_address, callee_address) \
             SELECT $1::uuid, $2::text, $3::text \
             WHERE NOT EXISTS ( \
               SELECT 1 FROM social.private_voice_chats \
               WHERE (caller_address = ANY($4) OR callee_address = ANY($4)) \
                 AND NOT EXISTS (SELECT 1 FROM social.private_voice_chat_participants p WHERE p.call_id = private_voice_chats.id) \
             ) \
             RETURNING id",
        )
        .bind(Uuid::new_v4())
        .bind(&caller)
        .bind(&callee)
        .bind(&participants)
        .fetch_optional(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(StartOutcome { started: inserted })
    }

    /// One bounded batch of expired pending calls, oldest first, deleted and
    /// returned. An accepted call (it has participant rows) never expires.
    pub async fn expire_pending_private_calls(
        &self,
        expiration_ms: i64,
        limit: i64,
    ) -> Result<Vec<PrivateVoiceChatRow>, sqlx::Error> {
        let mut txn = self.pool.begin().await?;
        let ids: Vec<Uuid> = sqlx::query_scalar(
            "SELECT id FROM social.private_voice_chats WHERE created_at < $1 \
             AND NOT EXISTS (SELECT 1 FROM social.private_voice_chat_participants p WHERE p.call_id=private_voice_chats.id) \
             ORDER BY created_at, id LIMIT $2 FOR UPDATE SKIP LOCKED"
        ).bind(now_utc() - Duration::milliseconds(expiration_ms)).bind(limit)
            .fetch_all(&mut *txn).await?;
        let rows = sqlx::query(
            "DELETE FROM social.private_voice_chats WHERE id=ANY($1) \
             AND NOT EXISTS (SELECT 1 FROM social.private_voice_chat_participants p WHERE p.call_id=private_voice_chats.id) \
             RETURNING id, caller_address, callee_address"
        ).bind(ids).fetch_all(&mut *txn).await?;
        txn.commit().await?;
        Ok(rows.iter().map(voice_row).collect())
    }

    /// Deletes the pending call and returns the facts social needs for
    /// signalling; `None` when there is no such pending call (an accepted one
    /// is never touched here).
    pub async fn finish_pending_private_call(
        &self,
        call: PendingPrivateCall,
    ) -> Result<Option<PrivateVoiceChatRow>, sqlx::Error> {
        let mut txn = self.pool.begin().await?;
        match &call {
            PendingPrivateCall::Id(id)
            | PendingPrivateCall::Rejected { id, .. }
            | PendingPrivateCall::Ended { id, .. } => {
                let _: Option<Uuid> = sqlx::query_scalar(
                    "SELECT id FROM social.private_voice_chats WHERE id=$1 FOR UPDATE",
                )
                .bind(id)
                .fetch_optional(&mut *txn)
                .await?;
            }
        }
        let row = match call {
            PendingPrivateCall::Id(id) => sqlx::query(
                "DELETE FROM social.private_voice_chats WHERE id = $1 \
                   AND NOT EXISTS (SELECT 1 FROM social.private_voice_chat_participants p WHERE p.call_id = private_voice_chats.id) \
                 RETURNING id, caller_address, callee_address",
            ).bind(id).fetch_optional(&mut *txn).await?,
            PendingPrivateCall::Rejected { id, callee } => sqlx::query(
                "DELETE FROM social.private_voice_chats WHERE id = $1 AND callee_address = $2 \
                   AND NOT EXISTS (SELECT 1 FROM social.private_voice_chat_participants p WHERE p.call_id = private_voice_chats.id) \
                 RETURNING id, caller_address, callee_address",
            ).bind(id).bind(callee.to_lowercase()).fetch_optional(&mut *txn).await?,
            PendingPrivateCall::Ended { id, party } => sqlx::query(
                "DELETE FROM social.private_voice_chats WHERE id = $1 AND (caller_address = $2 OR callee_address = $2) \
                   AND NOT EXISTS (SELECT 1 FROM social.private_voice_chat_participants p WHERE p.call_id = private_voice_chats.id) \
                 RETURNING id, caller_address, callee_address",
            ).bind(id).bind(party.to_lowercase()).fetch_optional(&mut *txn).await?,
        };
        txn.commit().await?;
        Ok(row.as_ref().map(voice_row))
    }

    pub fn config(&self) -> VoiceDbConfig {
        self.cfg
    }

    /// Accept only an existing pending intent. Holding its row lock makes acceptance and
    /// rejection mutually exclusive and prevents a late credentials request resurrecting a call.
    #[cfg(any(test, feature = "test-support"))]
    pub async fn accept_pending_private_call(
        &self,
        call_id: Uuid,
        caller: &Address,
        callee: &Address,
    ) -> Result<bool, sqlx::Error> {
        let Some((tx, _)) = self.prepare_pending_call(call_id, caller, callee).await? else {
            return Ok(false);
        };
        tx.commit().await?;
        Ok(true)
    }

    pub(super) async fn prepare_pending_call(
        &self,
        call_id: Uuid,
        caller: &Address,
        callee: &Address,
    ) -> sqlx::Result<Option<(sqlx::Transaction<'static, sqlx::Postgres>, String)>> {
        let mut txn = self.pool.begin().await?;
        let pending: Option<(String, String)> = sqlx::query_as(
            "SELECT caller_address, callee_address FROM social.private_voice_chats WHERE id=$1 FOR UPDATE"
        ).bind(call_id).fetch_optional(&mut *txn).await?;
        if pending
            .as_ref()
            .is_none_or(|(a, b)| a != caller.as_str() || b != callee.as_str())
        {
            return Ok(None);
        }
        let accepted: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM social.private_voice_chat_participants WHERE call_id=$1)",
        )
        .bind(call_id)
        .fetch_one(&mut *txn)
        .await?;
        if accepted {
            return Ok(None);
        }
        let now = now_utc();
        sqlx::query(
            "INSERT INTO social.private_voice_chat_participants (call_id, address, status, joined_at, status_updated_at) \
             SELECT $1, address, 'not_connected', $3, $3 FROM unnest($2::text[]) AS address"
        ).bind(call_id).bind(vec![caller.as_str(), callee.as_str()]).bind(now)
            .execute(&mut *txn).await?;
        let generation: Option<Uuid> = sqlx::query_scalar("UPDATE social.private_voice_chats SET room_generation=(SELECT gen_random_uuid() FROM social.voice_room_generation_mode WHERE enabled) WHERE id=$1 RETURNING room_generation")
            .bind(call_id).fetch_one(&mut *txn).await?;
        Ok(Some((txn, crate::rooms::private_room(call_id, generation))))
    }

    /// Opens (or re-opens) this media call with both participants atomically.
    /// Issuing credentials does not displace other pending intents or media;
    /// the actual participant join/webhook and expiry paths own that lifecycle.
    /// The existing return type is retained; no room is displaced here. An
    /// existing room of another party pair is refused, in either order of
    /// the two wallets, so its id never admits unrelated wallets.
    #[cfg(any(test, feature = "test-support"))]
    pub async fn create_private_call(
        &self,
        call_id: Uuid,
        caller: &Address,
        callee: &Address,
    ) -> Result<Vec<Uuid>, CreatePrivateCallError> {
        let (tx, _) = self.prepare_private_call(call_id, caller, callee).await?;
        tx.commit().await?;
        Ok(Vec::new())
    }

    pub(super) async fn prepare_private_call(
        &self,
        call_id: Uuid,
        caller: &Address,
        callee: &Address,
    ) -> Result<(sqlx::Transaction<'static, sqlx::Postgres>, String), CreatePrivateCallError> {
        let now = now_utc();
        let mut txn = self.pool.begin().await?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
            .execute(&mut *txn)
            .await?;
        // Same-id credential writers serialize before reading the immutable
        // party pair. The two-key advisory namespace is separate from the
        // existing single-key wallet locks. Never hold a row lock while waiting
        // for wallets: pending/expiry paths may already be waiting on that row.
        sqlx::query(
            "SELECT pg_advisory_xact_lock(hashtext('private-voice-call'),hashtext($1::text))",
        )
        .bind(call_id)
        .execute(&mut *txn)
        .await?;
        let old: Option<(String, String)> = sqlx::query_as(
            "SELECT caller_address,callee_address FROM social.private_voice_chats WHERE id=$1",
        )
        .bind(call_id)
        .fetch_optional(&mut *txn)
        .await?;
        let mut wallets = vec![caller.as_str().to_owned(), callee.as_str().to_owned()];
        wallets.sort();
        if let Some((a, b)) = old {
            let mut parties = vec![a.to_lowercase(), b.to_lowercase()];
            parties.sort();
            if parties != wallets {
                return Err(CreatePrivateCallError::PartiesDiffer);
            }
        }
        wallets.dedup();
        sqlx::query("SELECT pg_advisory_xact_lock(hashtext('private-voice:' || p)) FROM unnest($1::text[]) AS t(p)")
            .bind(&wallets).execute(&mut *txn).await?;
        let generation:Option<Uuid> = sqlx::query_scalar(
            "INSERT INTO social.private_voice_chats (id, caller_address, callee_address, created_at,room_generation) VALUES ($1, $2, $3, $4,(SELECT gen_random_uuid() FROM social.voice_room_generation_mode WHERE enabled)) \
             ON CONFLICT (id) DO UPDATE SET id = EXCLUDED.id RETURNING room_generation",
        )
        .bind(call_id)
        .bind(caller)
        .bind(callee)
        .bind(now)
        .fetch_one(&mut *txn)
        .await?;
        sqlx::query(
            "INSERT INTO social.private_voice_chat_participants (call_id, address, status, joined_at, status_updated_at) \
             SELECT $1, a.address, $3, $4, $4 FROM unnest($2::text[]) AS a(address) \
             ON CONFLICT (call_id, address) DO UPDATE SET status = $3, joined_at = $4, status_updated_at = $4",
        )
        .bind(call_id)
        .bind(vec![caller.as_str(), callee.as_str()])
        .bind(VoiceChatUserStatus::NotConnected.as_str())
        .bind(now)
        .execute(&mut *txn)
        .await?;
        Ok((txn, crate::rooms::private_room(call_id, generation)))
    }

    pub async fn participants_in(
        &self,
        call_id: Uuid,
    ) -> Result<Vec<VoiceChatUserRow>, sqlx::Error> {
        let rows: Vec<(String, String, NaiveDateTime, NaiveDateTime)> = sqlx::query_as(
            "SELECT address, status, joined_at, status_updated_at FROM social.private_voice_chat_participants WHERE call_id = $1",
        )
        .bind(call_id)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(
                |(address, status, joined_at, status_updated_at)| VoiceChatUserRow {
                    address,
                    status,
                    joined_at: ms(joined_at),
                    status_updated_at: ms(status_updated_at),
                },
            )
            .collect())
    }

    pub async fn is_private_room_active(&self, call_id: Uuid) -> Result<bool, sqlx::Error> {
        let users = self.participants_in(call_id).await?;
        Ok(is_private_room_active(&self.cfg, &users, ms(now_utc())))
    }

    async fn update_participant_status(
        &self,
        call_id: Uuid,
        address: &str,
        status: VoiceChatUserStatus,
    ) -> Result<(), sqlx::Error> {
        sqlx::query(
            "UPDATE social.private_voice_chat_participants SET status = $1, status_updated_at = $4 WHERE call_id = $2 AND address = $3",
        )
        .bind(status.as_str())
        .bind(call_id)
        .bind(address)
        .bind(now_utc())
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn mark_participant_disconnected(
        &self,
        call_id: Uuid,
        address: &str,
    ) -> Result<(), sqlx::Error> {
        self.update_participant_status(call_id, address, VoiceChatUserStatus::Disconnected)
            .await
    }

    pub async fn mark_participant_interrupted(
        &self,
        call_id: Uuid,
        address: &str,
    ) -> Result<(), sqlx::Error> {
        self.update_participant_status(call_id, address, VoiceChatUserStatus::ConnectionInterrupted)
            .await
    }

    /// The call `address` is currently present in, if any.
    pub async fn active_call_of(&self, address: &Address) -> Result<Option<Uuid>, sqlx::Error> {
        let c = self.cfg.cutoffs();
        let row: Option<(Uuid,)> = sqlx::query_as(ACTIVE_CALL_OF_SQL)
            .bind(c.interrupted)
            .bind(c.initial)
            .bind(address)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.map(|(id,)| id))
    }

    /// Shared SQL owner for a direct join and the webhook's cleanup-before-
    /// commit join. Existing direct consumers do not perform media cleanup.
    pub async fn join_user_to_active_call(
        &self,
        address: &str,
        call_id: Uuid,
    ) -> Result<PrivateJoin, sqlx::Error> {
        self.prepare_private_join(address, call_id)
            .await?
            .commit()
            .await
    }

    /// Read active membership/current call after locking involved call and
    /// participant rows deterministically. Media deletion may hold these locks
    /// for at most its five-second timeout; no status transition commits first.
    pub(super) async fn prepare_private_join(
        &self,
        address: &str,
        call_id: Uuid,
    ) -> Result<PreparedPrivateJoin<'_>, sqlx::Error> {
        for _ in 0..3 {
            let mut txn = self.pool.begin().await?;
            sqlx::query("SET LOCAL lock_timeout = '5s'")
                .execute(&mut *txn)
                .await?;
            sqlx::query("SET LOCAL statement_timeout = '5s'")
                .execute(&mut *txn)
                .await?;
            let locked: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM social.private_voice_chats WHERE id = $1 OR id IN (SELECT call_id FROM social.private_voice_chat_participants WHERE address = $2) ORDER BY id FOR UPDATE")
                .bind(call_id).bind(address).fetch_all(&mut *txn).await?;
            // Lock every participant contributing to the target's active
            // predicate, rather than only the wallet whose status will change.
            let _: Vec<(Uuid, String)> = sqlx::query_as("SELECT call_id, address FROM social.private_voice_chat_participants WHERE call_id = ANY($1::uuid[]) ORDER BY call_id, address FOR UPDATE")
                .bind(&locked).fetch_all(&mut *txn).await?;
            let c = self.cfg.cutoffs();
            let row: (bool, Option<Uuid>, bool) = sqlx::query_as(
                "WITH room AS (SELECT count(*) >= 2 AND NOT bool_or(status = 'disconnected' OR (status = 'connection_interrupted' AND status_updated_at < $1) OR (status = 'not_connected' AND joined_at < $2)) AS active FROM social.private_voice_chat_participants WHERE call_id = $4), cur AS (SELECT call_id FROM social.private_voice_chat_participants WHERE address = $3 AND (status = 'connected' OR (status = 'connection_interrupted' AND status_updated_at > $1) OR (status = 'not_connected' AND joined_at > $2)) ORDER BY CASE status WHEN 'connected' THEN 1 WHEN 'connection_interrupted' THEN 2 WHEN 'not_connected' THEN 3 ELSE 4 END, status_updated_at DESC LIMIT 1) SELECT COALESCE((SELECT active FROM room), false), (SELECT call_id FROM cur), EXISTS(SELECT 1 FROM social.private_voice_chat_participants WHERE call_id = $4 AND address = $3)"
            ).bind(c.interrupted).bind(c.initial).bind(address).bind(call_id).fetch_one(&mut *txn).await?;
            // A call created while the first locking statement waited may be
            // visible only to the second snapshot. Retry with that call locked.
            if (row.0 && !locked.contains(&call_id))
                || row.1.is_some_and(|id| !locked.contains(&id))
            {
                txn.rollback().await?;
                continue;
            }
            let outcome = match row {
                (false, _, _) => PrivateJoin::Inactive,
                (true, _, false) | (true, None, _) => PrivateJoin::NotInRoom,
                (true, Some(old_call), true) => PrivateJoin::Joined { old_call },
            };
            return Ok(PreparedPrivateJoin {
                txn,
                outcome,
                address: address.to_owned(),
                call_id,
            });
        }
        Err(sqlx::Error::Protocol(
            "private call changed during join preparation".into(),
        ))
    }

    /// Ends the call `address` is (or was) part of, `call_id` or else its
    /// latest, returning the call and who was in it; the participant rows go
    /// with the call (FK cascade).
    pub async fn delete_private_call_if_member(
        &self,
        call_id: Option<Uuid>,
        address: &Address,
    ) -> Result<EndedPrivateCall, DeleteRoomError> {
        let rows = sqlx::query(
            "WITH target AS ( \
                SELECT call_id FROM social.private_voice_chat_participants \
                WHERE address = $2 AND ($1::uuid IS NULL OR call_id = $1) \
                ORDER BY joined_at DESC LIMIT 1 \
             ), members AS ( \
                SELECT p.address FROM social.private_voice_chat_participants p JOIN target t ON p.call_id = t.call_id \
             ), del AS ( \
                DELETE FROM social.private_voice_chats WHERE id = (SELECT call_id FROM target) \
                RETURNING id, caller_address, callee_address, room_generation \
             ), queued AS (
                INSERT INTO social.voice_room_cleanup (community,room_id,logical_scope,due_at)
                SELECT false, COALESCE(room_generation,id), CASE WHEN room_generation IS NOT NULL THEN id END,
                       timezone('UTC',clock_timestamp()) + interval '1 minute' FROM del
                ON CONFLICT (community,room_id) DO UPDATE SET revision=EXCLUDED.revision, due_at=EXCLUDED.due_at
                RETURNING revision
             )
             SELECT d.id, d.caller_address, d.callee_address, d.room_generation, m.address, q.revision
             FROM del d CROSS JOIN members m CROSS JOIN queued q",
        )
        .bind(call_id)
        .bind(address)
        .fetch_all(&self.pool)
        .await
        .map_err(DeleteRoomError::Db)?;
        let Some(first) = rows.first() else {
            return Err(DeleteRoomError::RoomDoesNotExist);
        };
        Ok(EndedPrivateCall {
            generation: first.get("room_generation"),
            cleanup_revision: first.get("revision"),
            call: voice_row(first),
            users: rows.iter().map(|r| r.get::<String, _>("address")).collect(),
        })
    }

    #[cfg(test)]
    pub(in crate::gatekeeper) async fn delete_private_call(
        &self,
        call_id: Uuid,
    ) -> Result<(), sqlx::Error> {
        sqlx::query("DELETE FROM social.private_voice_chats WHERE id = $1")
            .bind(call_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// The bounded sweep: calls with a participant that never connected in
    /// time, stayed interrupted past the TTL, or left. Returns the calls whose
    /// LiveKit room must be torn down (the ones a participant never left
    /// voluntarily).
    pub async fn delete_expired_private_calls(&self) -> Result<Vec<Uuid>, sqlx::Error> {
        let c = self.cfg.cutoffs();
        // Credential issuance and webhook processing also lock calls before
        // participants. Skip busy parents and re-read after acquisition even
        // when the connection's default isolation is REPEATABLE READ.
        let mut tx = self.pool.begin().await?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
            .execute(&mut *tx)
            .await?;
        let calls: Vec<Uuid> = sqlx::query_scalar(
            "SELECT c.id FROM social.private_voice_chats c
             WHERE EXISTS (SELECT 1 FROM social.private_voice_chat_participants p WHERE p.call_id=c.id
                AND ((p.status='not_connected' AND p.joined_at <= $2)
                  OR (p.status='connection_interrupted' AND p.status_updated_at <= $1)
                  OR p.status='disconnected'))
             ORDER BY c.id LIMIT $3 FOR UPDATE OF c SKIP LOCKED",
        )
        .bind(c.interrupted).bind(c.initial).bind(self.cfg.expired_batch_size)
        .fetch_all(&mut *tx).await?;
        if calls.is_empty() {
            tx.commit().await?;
            return Ok(Vec::new());
        }
        // Direct participant updates can race without taking a parent lock.
        // Apply the cutoffs to the versions returned by FOR UPDATE, including
        // any refresh that committed while the participant lock was pending.
        let rows: Vec<(Uuid, bool)> = sqlx::query_as(
            "WITH locked AS MATERIALIZED (
                SELECT call_id,status,joined_at,status_updated_at
                FROM social.private_voice_chat_participants
                WHERE call_id=ANY($3) ORDER BY call_id,address FOR UPDATE
             ), expired AS (
                SELECT call_id, bool_or(status IN ('not_connected', 'connection_interrupted')) AS should_destroy_room
                FROM locked
                WHERE (status = 'not_connected' AND joined_at <= $2)
                   OR (status = 'connection_interrupted' AND status_updated_at <= $1)
                   OR status = 'disconnected'
                GROUP BY call_id
             ), del AS ( \
                DELETE FROM social.private_voice_chats c USING expired WHERE c.id = expired.call_id RETURNING c.id,c.room_generation
             ), queued AS (
                INSERT INTO social.voice_room_cleanup AS q (community,room_id,logical_scope)
                SELECT false,COALESCE(del.room_generation,del.id),CASE WHEN del.room_generation IS NOT NULL THEN del.id END FROM del JOIN expired e ON del.id=e.call_id WHERE e.should_destroy_room
                ON CONFLICT (community,room_id) DO UPDATE SET revision=EXCLUDED.revision, due_at=EXCLUDED.due_at
             ) \
             SELECT e.call_id, e.should_destroy_room FROM expired e JOIN del ON del.id=e.call_id",
        )
        .bind(c.interrupted)
        .bind(c.initial)
        .bind(calls)
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(rows
            .into_iter()
            .filter(|(_, destroy)| *destroy)
            .map(|(id, _)| id)
            .collect())
    }

    pub(super) async fn community_generation(&self, id: CommunityId) -> sqlx::Result<Option<Uuid>> {
        Ok(sqlx::query_scalar("SELECT room_generation FROM social.community_voice_chat_users WHERE community_id=$1 LIMIT 1")
            .bind(id).fetch_optional(&self.pool).await?.flatten())
    }

    pub(in crate::gatekeeper) async fn community_room(
        &self,
        id: CommunityId,
    ) -> sqlx::Result<String> {
        Ok(crate::rooms::community_room(
            id,
            self.community_generation(id).await?,
        ))
    }

    #[cfg(any(test, feature = "test-support"))]
    pub async fn join_user_to_community_room(
        &self,
        community_id: CommunityId,
        address: &Address,
        is_moderator: bool,
    ) -> Result<(), CommunityJoinError> {
        let (tx, _) = self
            .prepare_community_join(community_id, address, is_moderator)
            .await?;
        tx.commit().await.map_err(CommunityJoinError::Db)
    }

    // Mint locally while this transaction is open. A failed grant rolls back
    // the admission. A second replica observes the first member's generation.
    pub(super) async fn prepare_community_join(
        &self,
        community_id: CommunityId,
        address: &Address,
        is_moderator: bool,
    ) -> Result<(sqlx::Transaction<'static, sqlx::Postgres>, String), CommunityJoinError> {
        let mut tx = self.pool.begin().await.map_err(CommunityJoinError::Db)?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
            .execute(&mut *tx)
            .await
            .map_err(CommunityJoinError::Db)?;
        lock_community(&mut tx, community_id.as_uuid())
            .await
            .map_err(CommunityJoinError::Db)?;
        sqlx::query("SELECT id FROM social.communities WHERE id=$1 FOR KEY SHARE")
            .bind(community_id)
            .execute(&mut *tx)
            .await
            .map_err(CommunityJoinError::Db)?;
        let current = locked_generation(&mut tx, community_id)
            .await
            .map_err(CommunityJoinError::Db)?;
        let generation = match current {
            Some(existing) => existing,
            None => sqlx::query_scalar(
                "SELECT gen_random_uuid() FROM social.voice_room_generation_mode WHERE enabled",
            )
            .fetch_optional(&mut *tx)
            .await
            .map_err(CommunityJoinError::Db)?,
        };
        let now = now_utc();
        sqlx::query(
            "INSERT INTO social.community_voice_chat_users \
               (community_id, address, is_moderator, status, sid, joined_at, status_updated_at, created_at, room_generation) \
             VALUES ($1, $2, $3, $4, NULL, $5, $5, $5, $6) \
             ON CONFLICT (community_id, address) DO UPDATE SET \
               status = $4, joined_at = $5, status_updated_at = $5, is_moderator = $3, sid = NULL",
        )
        .bind(community_id)
        .bind(address)
        .bind(is_moderator)
        .bind(VoiceChatUserStatus::NotConnected.as_str())
        .bind(now)
        .bind(generation)
        .execute(&mut *tx)
        .await
        .map(|_| (tx, crate::rooms::community_room(community_id,generation)))
        .map_err(|e| match &e {
            sqlx::Error::Database(db) if db.code().as_deref() == Some("23503") => CommunityJoinError::CommunityNotFound,
            _ => CommunityJoinError::Db(e),
        })
    }

    pub async fn update_community_user_status(
        &self,
        community_id: CommunityId,
        address: &str,
        status: VoiceChatUserStatus,
        sid: Option<&str>,
    ) -> Result<(), sqlx::Error> {
        sqlx::query(
            "UPDATE social.community_voice_chat_users \
             SET status = $1, status_updated_at = $5, sid = COALESCE($4, sid) \
             WHERE community_id = $2 AND address = $3",
        )
        .bind(status.as_str())
        .bind(community_id)
        .bind(address)
        .bind(sid)
        .bind(now_utc())
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Sets whether a seat moderates the call. Answers the seat's room and whether it moderated
    /// before; `None` without a seat. An unchanged seat is not written, so its `webhook_version`
    /// stays.
    pub async fn set_community_moderator(
        &self,
        community_id: CommunityId,
        address: &str,
        moderates: bool,
    ) -> Result<Option<(String, bool)>, sqlx::Error> {
        let seat: Option<(Option<Uuid>, bool)> = sqlx::query_as(
            "WITH changed AS (UPDATE social.community_voice_chat_users SET is_moderator = $3 \
                 WHERE community_id = $1 AND address = $2 AND is_moderator <> $3) \
             SELECT room_generation, is_moderator FROM social.community_voice_chat_users \
              WHERE community_id = $1 AND address = $2",
        )
        .bind(community_id)
        .bind(address)
        .bind(moderates)
        .fetch_optional(&self.pool)
        .await?;
        Ok(seat.map(|(generation, moderated)| {
            (
                crate::rooms::community_room(community_id, generation),
                moderated,
            )
        }))
    }

    /// Whether the seat of `address` in the exact physical room moderates; `None` without one.
    pub(in crate::gatekeeper) async fn community_seat(
        &self,
        community_id: CommunityId,
        generation: Option<Uuid>,
        address: &Address,
    ) -> sqlx::Result<Option<bool>> {
        sqlx::query_scalar(
            "SELECT is_moderator FROM social.community_voice_chat_users
             WHERE community_id=$1 AND address=$2 AND room_generation IS NOT DISTINCT FROM $3",
        )
        .bind(community_id)
        .bind(address)
        .bind(generation)
        .fetch_optional(&self.pool)
        .await
    }

    /// Select the exact media target as part of removal. Even a participant
    /// missing from SQL can still need removal from the current provider room.
    /// Fails after a second of waiting for the room, whose deletion can take
    /// longer, so many removals do not keep the pool's connections.
    pub(super) async fn remove_community_user(
        &self,
        community_id: CommunityId,
        address: &str,
    ) -> sqlx::Result<String> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("SET LOCAL lock_timeout = '1s'")
            .execute(&mut *tx)
            .await?;
        lock_community(&mut tx, community_id.as_uuid()).await?;
        let generation: Option<Uuid> = sqlx::query_scalar(
            "WITH removed AS (
                DELETE FROM social.community_voice_chat_users WHERE community_id=$1 AND address=$2 RETURNING room_generation
             )
             SELECT room_generation FROM removed
             UNION ALL SELECT room_generation FROM social.community_voice_chat_users
                WHERE community_id=$1 AND NOT EXISTS(SELECT FROM removed)
             LIMIT 1")
            .bind(community_id).bind(address).fetch_optional(&mut *tx).await?.flatten();
        tx.commit().await?;
        Ok(crate::rooms::community_room(community_id, generation))
    }

    /// The community's room while `address` has no seat in it. Without any seat it is the name a
    /// next call may have again.
    pub(super) async fn community_room_without(
        &self,
        community_id: CommunityId,
        address: &str,
    ) -> sqlx::Result<Option<String>> {
        let call: Option<(Option<Uuid>, bool)> = sqlx::query_as(
            "SELECT room_generation, bool_or(address=$2) FROM social.community_voice_chat_users
             WHERE community_id=$1 GROUP BY room_generation LIMIT 1",
        )
        .bind(community_id)
        .bind(address)
        .fetch_optional(&self.pool)
        .await?;
        let (generation, seated) = call.unwrap_or_default();
        Ok((!seated).then(|| crate::rooms::community_room(community_id, generation)))
    }

    pub async fn community_users_in_room(
        &self,
        community_id: CommunityId,
    ) -> Result<Vec<CommunityVoiceChatUserRow>, sqlx::Error> {
        let rows: Vec<(
            String,
            bool,
            String,
            NaiveDateTime,
            NaiveDateTime,
            Option<String>,
        )> = sqlx::query_as(
            "SELECT address, is_moderator, status, joined_at, status_updated_at, sid \
             FROM social.community_voice_chat_users WHERE community_id = $1",
        )
        .bind(community_id)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(
                |(address, is_moderator, status, joined_at, status_updated_at, sid)| {
                    CommunityVoiceChatUserRow {
                        address,
                        is_moderator,
                        status,
                        joined_at: ms(joined_at),
                        status_updated_at: ms(status_updated_at),
                        sid,
                    }
                },
            )
            .collect())
    }

    pub fn is_active_community_user(&self, user: &CommunityVoiceChatUserRow, now_ms: i64) -> bool {
        is_active_community_user(&self.cfg, user, now_ms)
    }

    /// Serialize explicit end with admission. A separate statement after
    /// the lock sees every join that committed while we were waiting.
    pub(super) async fn retire_community(
        &self,
        community_id: CommunityId,
    ) -> sqlx::Result<Option<RetiredCommunity>> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
            .execute(&mut *tx)
            .await?;
        lock_community(&mut tx, community_id.as_uuid()).await?;
        let result: Option<(i64,Option<Uuid>,Uuid)> = sqlx::query_as(
            "WITH removed AS (
                DELETE FROM social.community_voice_chat_users WHERE community_id=$1
                RETURNING room_generation
             ), retired AS (
                SELECT count(*) AS members, (SELECT room_generation FROM removed LIMIT 1) AS generation FROM removed
             ), queued AS (
                INSERT INTO social.voice_room_cleanup (community,room_id,logical_scope,due_at)
                SELECT true,COALESCE(generation,$1),CASE WHEN generation IS NOT NULL THEN $1 END,
                       timezone('UTC',clock_timestamp()) + interval '1 minute' FROM retired WHERE members > 0
                ON CONFLICT (community,room_id) DO UPDATE SET revision=EXCLUDED.revision,due_at=EXCLUDED.due_at
                RETURNING revision
             )
             SELECT members,generation,revision FROM retired CROSS JOIN queued"
        ).bind(community_id).fetch_optional(&mut *tx).await?;
        Ok(
            result.map(|(members, generation, revision)| RetiredCommunity {
                members,
                generation,
                revision,
                tx,
            }),
        )
    }

    #[cfg(test)]
    /// Deletes the room's rows and returns how many there were (the
    /// participant count the ended event reports).
    pub(super) async fn delete_community_voice_chat(
        &self,
        community_id: CommunityId,
        generation: Option<Uuid>,
    ) -> Result<i64, sqlx::Error> {
        sqlx::query_scalar(
            "WITH d AS (DELETE FROM social.community_voice_chat_users WHERE community_id = $1 AND room_generation IS NOT DISTINCT FROM $2 RETURNING 1) SELECT count(*) FROM d",
        )
        .bind(community_id).bind(generation)
        .fetch_one(&self.pool)
        .await
    }

    /// The bounded sweep: rooms with no moderator row, whose moderators have
    /// all been inactive past `community_no_moderator_ttl_ms`, or whose
    /// community is inactive or suspended.
    pub async fn delete_expired_community_voice_chats(
        &self,
    ) -> Result<Vec<CommunityId>, sqlx::Error> {
        let c = self.cfg.cutoffs();
        let mut tx = self.pool.begin().await?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
            .execute(&mut *tx)
            .await?;
        let candidates: Vec<Uuid> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "WITH room_moderator_status AS ( \
                SELECT community_id, \
                    COUNT(CASE WHEN is_moderator THEN 1 END) AS moderator_count, \
                    COUNT(CASE WHEN is_moderator AND {CONNECTED_SQL} THEN 1 END) AS active_moderator_count, \
                    MAX(CASE WHEN is_moderator THEN status_updated_at END) AS last_moderator_activity \
                FROM social.community_voice_chat_users GROUP BY community_id \
             ), expired AS ( \
                SELECT community_id FROM room_moderator_status room \
                WHERE moderator_count = 0 \
                   OR (active_moderator_count = 0 AND last_moderator_activity <= $3) \
                   OR {CLOSED_COMMUNITY_SQL} \
                LIMIT $4 \
             ) \
             SELECT community_id FROM expired WHERE pg_try_advisory_xact_lock(hashtextextended('voice.room:' || community_id::text, 0))"
        )))
        .bind(c.interrupted).bind(c.initial).bind(c.no_moderator).bind(self.cfg.expired_batch_size)
        .fetch_all(&mut *tx).await?;
        // A waiter may have joined between the candidate snapshot and lock
        // acquisition. Re-read eligibility after locking before retiring a name.
        let rows: Vec<CommunityId> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "WITH expired AS (
                SELECT community_id FROM social.community_voice_chat_users room WHERE community_id=ANY($4)
                GROUP BY community_id HAVING count(*) FILTER (WHERE is_moderator)=0 OR
                (count(*) FILTER (WHERE is_moderator AND {CONNECTED_SQL})=0
                  AND max(status_updated_at) FILTER (WHERE is_moderator)<=$3)
                OR {CLOSED_COMMUNITY_SQL}
            ), removed AS (
                DELETE FROM social.community_voice_chat_users u USING expired
                WHERE u.community_id=expired.community_id RETURNING u.community_id,u.room_generation)
             INSERT INTO social.voice_room_cleanup (community,room_id,logical_scope)
             SELECT DISTINCT true,COALESCE(room_generation,community_id),CASE WHEN room_generation IS NOT NULL THEN community_id END FROM removed
             ON CONFLICT (community,room_id) DO UPDATE SET revision=EXCLUDED.revision,due_at=EXCLUDED.due_at
             RETURNING COALESCE(logical_scope,room_id)"
        )))
        .bind(c.interrupted).bind(c.initial).bind(c.no_moderator).bind(candidates)
        .fetch_all(&mut *tx).await?;
        tx.commit().await?;
        Ok(rows)
    }

    /// Postpone a bounded page before contacting the provider. A lost process
    /// leaves it eligible on the next pass. Failed rooms rotate behind new work.
    pub(super) async fn claim_room_cleanup(
        &self,
        community: bool,
        limit: i64,
    ) -> sqlx::Result<Vec<(Uuid, Uuid, Option<Uuid>)>> {
        sqlx::query_as("WITH due AS (
            SELECT room_id FROM social.voice_room_cleanup WHERE community=$1 AND due_at<=timezone('UTC',now())
            ORDER BY due_at,room_id LIMIT $2 FOR UPDATE SKIP LOCKED)
            UPDATE social.voice_room_cleanup q SET due_at=timezone('UTC',now())+interval '1 minute',revision=gen_random_uuid()
            FROM due WHERE q.community=$1 AND q.room_id=due.room_id RETURNING q.room_id,q.revision,q.logical_scope")
            .bind(community).bind(limit).fetch_all(&self.pool).await
    }

    /// An explicit end skipped its first attempt. A successor may already
    /// have claimed this room, so never change a different revision's deadline.
    pub(super) async fn make_room_cleanup_due(
        &self,
        community: bool,
        id: Uuid,
        revision: Uuid,
    ) -> sqlx::Result<()> {
        let advance = sqlx::query(
            "UPDATE social.voice_room_cleanup SET due_at=timezone('UTC',clock_timestamp())
             WHERE community=$1 AND room_id=$2 AND revision=$3
               AND due_at>timezone('UTC',clock_timestamp())",
        )
        .bind(community)
        .bind(id)
        .bind(revision)
        .execute(&self.pool);
        // Include checkout and any row-lock wait in the same short budget.
        // The committed fallback is already durable if this times out.
        tokio::time::timeout(std::time::Duration::from_millis(250), advance)
            .await
            .map_err(|_| sqlx::Error::Io(std::io::ErrorKind::TimedOut.into()))??;
        Ok(())
    }

    pub(super) async fn finish_room_cleanup(
        &self,
        community: bool,
        id: Uuid,
        revision: Uuid,
    ) -> sqlx::Result<()> {
        sqlx::query("DELETE FROM social.voice_room_cleanup WHERE community=$1 AND room_id=$2 AND revision=$3")
            .bind(community).bind(id).bind(revision).execute(&self.pool).await?;
        Ok(())
    }

    /// Serialize deletion of reusable names with admission. The insert trigger
    /// covers older replicas and leaves unrelated community writes unblocked.
    /// The caller commits only after a bounded DeleteRoom acknowledgement.
    pub(super) async fn begin_room_cleanup(
        &self,
        community: bool,
        id: Uuid,
        revision: Uuid,
    ) -> sqlx::Result<Option<sqlx::Transaction<'static, sqlx::Postgres>>> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
            .execute(&mut *tx)
            .await?;
        if community {
            lock_community(&mut tx, id).await?;
        }
        if !community {
            sqlx::query(
                "SELECT pg_advisory_xact_lock(hashtext('private-voice-call'),hashtext($1::text))",
            )
            .bind(id)
            .execute(&mut *tx)
            .await?;
        }
        let claimed=sqlx::query("DELETE FROM social.voice_room_cleanup WHERE community=$1 AND room_id=$2 AND revision=$3")
            .bind(community).bind(id).bind(revision).execute(&mut *tx).await?;
        if claimed.rows_affected() == 0 {
            return Ok(None);
        }
        let active = if community {
            "SELECT EXISTS(SELECT 1 FROM social.community_voice_chat_users WHERE community_id=$1 AND room_generation IS NULL)"
        } else {
            "SELECT EXISTS(SELECT 1 FROM social.private_voice_chats WHERE id=$1 AND room_generation IS NULL)"
        };
        if sqlx::query_scalar::<_, bool>(active)
            .bind(id)
            .fetch_one(&mut *tx)
            .await?
        {
            // The name now belongs to another room. Retire the old obligation.
            tx.commit().await?;
            return Ok(None);
        }
        Ok(Some(tx))
    }

    /// Rooms with a present moderator, with their present participant and
    /// moderator counts.
    pub async fn all_active_community_voice_chats(
        &self,
    ) -> Result<Vec<ActiveCommunityVoiceChat>, sqlx::Error> {
        let c = self.cfg.cutoffs();
        let rows: Vec<(CommunityId, i64, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
            "SELECT community_id, \
                COUNT(CASE WHEN {CONNECTED_SQL} THEN 1 END) AS participant_count, \
                COUNT(CASE WHEN is_moderator AND {CONNECTED_SQL} THEN 1 END) AS moderator_count \
             FROM social.community_voice_chat_users GROUP BY community_id \
             HAVING COUNT(CASE WHEN is_moderator AND {CONNECTED_SQL} THEN 1 END) > 0"
        )))
        .bind(c.interrupted)
        .bind(c.initial)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(
                |(community_id, participant_count, moderator_count)| ActiveCommunityVoiceChat {
                    community_id,
                    participant_count,
                    moderator_count,
                },
            )
            .collect())
    }

    pub async fn is_user_in_any_community_voice_chat(
        &self,
        address: &Address,
    ) -> Result<bool, sqlx::Error> {
        let c = self.cfg.cutoffs();
        sqlx::query_scalar(sqlx::AssertSqlSafe(community_voice_presence_sql()))
            .bind(c.interrupted)
            .bind(c.initial)
            .bind(address)
            .fetch_one(&self.pool)
            .await
    }

    /// Row count per room that still has a present moderator (what the
    /// ended event reports for rooms the sweep is about to delete).
    pub async fn active_community_participant_counts(
        &self,
    ) -> Result<BTreeMap<CommunityId, i64>, sqlx::Error> {
        let c = self.cfg.cutoffs();
        let rows: Vec<(CommunityId, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
            "SELECT community_id, COUNT(*) FROM social.community_voice_chat_users GROUP BY community_id \
             HAVING COUNT(CASE WHEN is_moderator AND {CONNECTED_SQL} THEN 1 END) > 0"
        )))
        .bind(c.interrupted)
        .bind(c.initial)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.into_iter().collect())
    }

    pub async fn bulk_community_status(
        &self,
        ids: &[CommunityId],
    ) -> Result<BTreeMap<CommunityId, (i64, i64)>, sqlx::Error> {
        if ids.is_empty() {
            return Ok(Default::default());
        }
        let c = self.cfg.cutoffs();
        let raw: Vec<Uuid> = ids.iter().map(CommunityId::as_uuid).collect();
        let rows: Vec<(CommunityId, i64, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
            "SELECT community_id, \
                COUNT(CASE WHEN {CONNECTED_SQL} THEN 1 END) AS participant_count, \
                COUNT(CASE WHEN is_moderator AND {CONNECTED_SQL} THEN 1 END) AS moderator_count \
             FROM social.community_voice_chat_users WHERE community_id = ANY($3) GROUP BY community_id"
        )))
        .bind(c.interrupted)
        .bind(c.initial)
        .bind(&raw)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.into_iter().map(|(id, p, m)| (id, (p, m))).collect())
    }
}

pub(crate) fn is_active_community_user(
    cfg: &VoiceDbConfig,
    user: &CommunityVoiceChatUserRow,
    now: i64,
) -> bool {
    let status = user.status.as_str();
    status == VoiceChatUserStatus::Connected.as_str()
        || (status == VoiceChatUserStatus::ConnectionInterrupted.as_str()
            && user.status_updated_at + cfg.connection_interrupted_ttl_ms > now)
        || (status == VoiceChatUserStatus::NotConnected.as_str()
            && user.joined_at + cfg.initial_connection_ttl_ms > now)
}

pub(crate) fn is_private_room_active(
    cfg: &VoiceDbConfig,
    users: &[VoiceChatUserRow],
    now: i64,
) -> bool {
    let interrupted = VoiceChatUserStatus::ConnectionInterrupted.as_str();
    let not_connected = VoiceChatUserStatus::NotConnected.as_str();
    let disconnected = VoiceChatUserStatus::Disconnected.as_str();
    let has_inactive_user = users.iter().any(|user| {
        (user.status == interrupted
            && user.status_updated_at + cfg.connection_interrupted_ttl_ms < now)
            || (user.status == not_connected
                && user.joined_at + cfg.initial_connection_ttl_ms < now)
            || user.status == disconnected
    });
    !has_inactive_user && users.len() >= 2
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn lookup_indexes_support_wallet_presence_queries() {
        let Some(pool) = crate::db::scratch::pool(1).await else {
            return;
        };
        let mut tx = pool.begin().await.unwrap();
        sqlx::query("SET LOCAL enable_seqscan = off")
            .execute(&mut *tx)
            .await
            .unwrap();
        let cutoffs = VoiceDbConfig::default().cutoffs();
        for (statement, index) in [
            (
                ACTIVE_CALL_OF_SQL.to_owned(),
                "private_voice_chat_participants_address_idx",
            ),
            (
                community_voice_presence_sql(),
                "community_voice_chat_users_address_idx",
            ),
        ] {
            let plan: Vec<String> =
                sqlx::query_scalar(sqlx::AssertSqlSafe(format!("EXPLAIN {statement}")))
                    .bind(cutoffs.interrupted)
                    .bind(cutoffs.initial)
                    .bind("wallet")
                    .fetch_all(&mut *tx)
                    .await
                    .unwrap();
            assert!(plan.iter().any(|line| line.contains(index)), "{plan:?}");
        }
    }

    async fn waiting_on(pool: &PgPool, blocker: i32) -> i32 {
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                let pid: Option<i32> = sqlx::query_scalar(
                    "SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) LIMIT 1",
                )
                .bind(blocker)
                .fetch_optional(pool)
                .await
                .unwrap();
                if let Some(pid) = pid {
                    return pid;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the production writer must reach the database barrier")
    }

    #[tokio::test]
    async fn explicit_end_acceleration_bounds_the_checkout_wait() {
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
            return;
        };
        let db = VoiceDb::new(pool.clone(), VoiceDbConfig::default());
        let _held = pool.acquire().await.unwrap();
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            db.make_room_cleanup_due(false, Uuid::new_v4(), Uuid::new_v4()),
        )
        .await
        .expect("a full pool must not block a committed end");
        assert!(matches!(
            result,
            Err(sqlx::Error::Io(e)) if e.kind() == std::io::ErrorKind::TimedOut
        ));
    }

    #[tokio::test]
    async fn a_removal_from_a_busy_room_fails_soon_and_frees_its_connection() {
        use sqlx::Connection as _;
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
            return;
        };
        let db = VoiceDb::new(pool.clone(), VoiceDbConfig::default());
        let member = Address::parse("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa").unwrap();
        let community = CommunityId::new();
        sqlx::query("INSERT INTO social.communities(id,name,owner_address) VALUES ($1,'test',$2)")
            .bind(community)
            .bind(&member)
            .execute(&pool)
            .await
            .unwrap();
        db.join_user_to_community_room(community, &member, false)
            .await
            .unwrap();
        let mut other = sqlx::PgConnection::connect_with(&pool.connect_options())
            .await
            .unwrap();
        let mut busy = other.begin().await.unwrap();
        lock_community(&mut busy, community.as_uuid())
            .await
            .unwrap();
        let removal = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            db.remove_community_user(community, member.as_str()),
        )
        .await
        .expect("a removal must not wait until the room is free");
        assert!(
            matches!(&removal, Err(sqlx::Error::Database(e)) if e.code().as_deref() == Some("55P03")),
            "{removal:?}"
        );
        // The pool's only connection reads the seat, which is still there.
        let without = || db.community_room_without(community, member.as_str());
        assert!(without().await.unwrap().is_none());
        busy.rollback().await.unwrap();
        db.remove_community_user(community, member.as_str())
            .await
            .unwrap();
        assert!(without().await.unwrap().is_some());
    }

    #[tokio::test]
    async fn generated_pending_acceptance_and_empty_community_end() {
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
            return;
        };
        let db = VoiceDb::new(pool.clone(), VoiceDbConfig::default());
        sqlx::query("INSERT INTO social.voice_room_generation_mode VALUES(true)")
            .execute(&pool)
            .await
            .unwrap();
        assert!(
            db.retire_community(CommunityId::new())
                .await
                .unwrap()
                .is_none()
        );
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM social.voice_room_cleanup")
                .fetch_one(&pool)
                .await
                .unwrap(),
            0
        );
        let caller = Address::parse("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa").unwrap();
        let callee = Address::parse("0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb").unwrap();
        let id = db
            .seed_pending_private_call(caller.as_str(), callee.as_str())
            .await
            .unwrap();
        let (tx, room) = db
            .prepare_pending_call(id, &caller, &callee)
            .await
            .unwrap()
            .unwrap();
        tx.commit().await.unwrap();
        let generation: Uuid = sqlx::query_scalar(
            "SELECT room_generation FROM social.private_voice_chats WHERE id=$1",
        )
        .bind(id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(room, crate::rooms::private_room(id, Some(generation)));
    }

    #[tokio::test]
    async fn private_expiry_rechecks_refresh_and_status_after_row_locks() {
        let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
            return;
        };
        let db = VoiceDb::new(pool.clone(), VoiceDbConfig::default());
        let call = db
            .seed_pending_private_call("first", "second")
            .await
            .unwrap();
        sqlx::query("INSERT INTO social.private_voice_chat_participants(call_id,address,status,joined_at) VALUES ($1,'first','not_connected',now()-interval '1 hour'), ($1,'second','connected',now())")
            .bind(call).execute(&pool).await.unwrap();
        let mut refresh = pool.begin().await.unwrap();
        sqlx::query("UPDATE social.private_voice_chats SET id=id WHERE id=$1")
            .bind(call)
            .execute(&mut *refresh)
            .await
            .unwrap();
        sqlx::query(
            "UPDATE social.private_voice_chat_participants SET joined_at=now() WHERE call_id=$1",
        )
        .bind(call)
        .execute(&mut *refresh)
        .await
        .unwrap();
        // A credential refresh holds the parent. Skip it without waiting.
        assert!(
            tokio::time::timeout(
                std::time::Duration::from_secs(3),
                db.delete_expired_private_calls()
            )
            .await
            .unwrap()
            .unwrap()
            .is_empty()
        );
        refresh.commit().await.unwrap();
        assert!(db.delete_expired_private_calls().await.unwrap().is_empty());

        sqlx::query("UPDATE social.private_voice_chat_participants SET status='connection_interrupted',status_updated_at=now()-interval '1 day' WHERE call_id=$1 AND address='first'")
            .bind(call).execute(&pool).await.unwrap();
        let mut status = pool.begin().await.unwrap();
        let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *status)
            .await
            .unwrap();
        sqlx::query("UPDATE social.private_voice_chat_participants SET status='connected' WHERE call_id=$1 AND address='first'")
            .bind(call).execute(&mut *status).await.unwrap();
        let release = async {
            waiting_on(&pool, pid).await;
            status.commit().await.unwrap();
        };
        let (expired, ()) = tokio::join!(db.delete_expired_private_calls(), release);
        assert!(expired.unwrap().is_empty());
        assert_eq!(db.participants_in(call).await.unwrap().len(), 2);
        assert!(db.claim_room_cleanup(false, 4).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn cleanup_claims_rotate_past_four_slow_rooms() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let db = VoiceDb::new(pool.clone(), VoiceDbConfig::default());
        sqlx::query("INSERT INTO social.voice_room_cleanup(community,room_id,due_at) SELECT false,gen_random_uuid(),now()-interval '1 hour' FROM generate_series(1,12)")
            .execute(&pool).await.unwrap();
        let mut seen = std::collections::HashSet::new();
        for _ in 0..3 {
            let wave = db.claim_room_cleanup(false, 4).await.unwrap();
            assert_eq!(wave.len(), 4);
            for room in wave {
                assert!(seen.insert(room.0));
            }
            // The slow wave consumed this pass. Advance only its retry
            // deadline, leaving untouched due times in their original order.
            sqlx::query("UPDATE social.voice_room_cleanup SET due_at=now()-interval '1 second' WHERE due_at>now()")
                .execute(&pool).await.unwrap();
        }
        assert_eq!(seen.len(), 12);
    }

    #[tokio::test]
    async fn legacy_explicit_end_skips_reoccupied_rooms() {
        let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
            return;
        };
        let db = VoiceDb::new(pool.clone(), VoiceDbConfig::default());
        let successor = VoiceDb::new(pool.clone(), VoiceDbConfig::default());
        let a = Address::parse("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa").unwrap();
        let b = Address::parse("0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb").unwrap();
        let community = CommunityId::new();
        sqlx::query("INSERT INTO social.communities(id,name,owner_address) VALUES ($1,'test',$2)")
            .bind(community)
            .bind(&a)
            .execute(&pool)
            .await
            .unwrap();
        db.join_user_to_community_room(community, &a, true)
            .await
            .unwrap();

        let RetiredCommunity {
            generation,
            revision,
            tx,
            ..
        } = db.retire_community(community).await.unwrap().unwrap();
        tx.commit().await.unwrap();
        assert!(generation.is_none());
        successor
            .join_user_to_community_room(community, &b, true)
            .await
            .unwrap();
        let call = Uuid::new_v4();
        db.create_private_call(call, &a, &b).await.unwrap();
        let ended = db
            .delete_private_call_if_member(Some(call), &a)
            .await
            .unwrap();
        assert!(ended.generation.is_none());
        successor.create_private_call(call, &a, &b).await.unwrap();
        for (community_room, id, rev) in [
            (false, call, ended.cleanup_revision),
            (true, community.as_uuid(), revision),
        ] {
            assert!(
                db.begin_room_cleanup(community_room, id, rev)
                    .await
                    .unwrap()
                    .is_none()
            );
        }
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM social.voice_room_cleanup")
                .fetch_one(&pool)
                .await
                .unwrap(),
            0
        );
    }

    #[tokio::test]
    async fn explicit_end_serializes_with_admission_and_survives_process_loss() {
        let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
            return;
        };
        let db = VoiceDb::new(pool.clone(), VoiceDbConfig::default());
        let successor = VoiceDb::new(pool.clone(), VoiceDbConfig::default());
        let a = Address::parse("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa").unwrap();
        let b = Address::parse("0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb").unwrap();
        let community = CommunityId::new();
        sqlx::query("INSERT INTO social.voice_room_generation_mode VALUES(true)")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO social.communities(id,name,owner_address) VALUES ($1,'test',$2)")
            .bind(community)
            .bind(&a)
            .execute(&pool)
            .await
            .unwrap();
        db.join_user_to_community_room(community, &a, true)
            .await
            .unwrap();
        let (mut tx, old) = db
            .prepare_community_join(community, &b, true)
            .await
            .unwrap();
        let pid = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        let end = successor.retire_community(community);
        let admit = async {
            waiting_on(&pool, pid).await;
            tx.commit().await.unwrap();
        };
        let (retired, ()) = tokio::join!(end, admit);
        let RetiredCommunity {
            members: count,
            generation,
            revision,
            tx,
        } = retired.unwrap().unwrap();
        tx.commit().await.unwrap();
        assert!(db.retire_community(community).await.unwrap().is_none());
        assert_eq!(count, 2);
        assert_eq!(crate::rooms::community_room(community, generation), old);
        db.join_user_to_community_room(community, &b, true)
            .await
            .unwrap();
        let new = db.community_room(community).await.unwrap();
        assert_ne!(new, old);
        let call = Uuid::new_v4();
        db.create_private_call(call, &a, &b).await.unwrap();
        let ended = db
            .delete_private_call_if_member(Some(call), &a)
            .await
            .unwrap();
        let (replacement, private_room) = db.prepare_private_call(call, &a, &b).await.unwrap();
        replacement.commit().await.unwrap();
        assert_ne!(
            private_room,
            crate::rooms::private_room(call, ended.generation)
        );
        // The sender exited after commit. Recovery has the original names
        // despite both IDs being reused before the first retry.
        sqlx::query("UPDATE social.voice_room_cleanup SET due_at=now()")
            .execute(&pool)
            .await
            .unwrap();
        for (is_community, logical, physical, first) in [
            (true, community.as_uuid(), generation.unwrap(), revision),
            (
                false,
                call,
                ended.generation.unwrap(),
                ended.cleanup_revision,
            ),
        ] {
            let page = successor.claim_room_cleanup(is_community, 4).await.unwrap();
            assert_eq!(page.len(), 1);
            let (id, rev, scope) = page[0];
            assert_eq!((id, scope), (physical, Some(logical)));
            assert_ne!(rev, first);
            db.make_room_cleanup_due(is_community, id, first)
                .await
                .unwrap();
            assert!(
                successor
                    .claim_room_cleanup(is_community, 4)
                    .await
                    .unwrap()
                    .is_empty()
            );
            db.finish_room_cleanup(is_community, id, first)
                .await
                .unwrap();
            let pending: Uuid = sqlx::query_scalar(
                "SELECT revision FROM social.voice_room_cleanup WHERE room_id=$1",
            )
            .bind(id)
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(pending, rev);
            successor
                .finish_room_cleanup(is_community, id, rev)
                .await
                .unwrap();
        }
        assert_eq!(db.community_room(community).await.unwrap(), new);
        assert_eq!(db.participants_in(call).await.unwrap().len(), 2);
    }

    #[tokio::test]
    async fn expiry_retries_only_the_original_media_room_after_process_loss() {
        let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
            return;
        };
        let db = VoiceDb::new(pool.clone(), VoiceDbConfig::default());
        let wallet = Address::parse(&format!("0x{}00000000", Uuid::new_v4().simple())).unwrap();
        let call = db
            .seed_pending_private_call(wallet.as_str(), "peer")
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO social.private_voice_chat_participants(call_id,address,status,joined_at)
            VALUES ($1,$2,'not_connected',now()-interval '1 hour')",
        )
        .bind(call)
        .bind(&wallet)
        .execute(&pool)
        .await
        .unwrap();
        assert_eq!(db.delete_expired_private_calls().await.unwrap(), vec![call]);
        let [(id, revision, _)]: [(Uuid, Uuid, Option<Uuid>); 1] = db
            .claim_room_cleanup(false, 4)
            .await
            .unwrap()
            .try_into()
            .unwrap();
        assert_eq!(id, call);
        drop(
            db.begin_room_cleanup(false, id, revision)
                .await
                .unwrap()
                .unwrap(),
        );
        sqlx::query("UPDATE social.voice_room_cleanup SET due_at=now() WHERE room_id=$1")
            .bind(id)
            .execute(&pool)
            .await
            .unwrap();
        let successor = VoiceDb::new(pool.clone(), VoiceDbConfig::default());
        let (_, next, _) = successor.claim_room_cleanup(false, 4).await.unwrap()[0];
        assert!(
            db.begin_room_cleanup(false, id, revision)
                .await
                .unwrap()
                .is_none()
        );
        successor
            .begin_room_cleanup(false, id, next)
            .await
            .unwrap()
            .unwrap()
            .commit()
            .await
            .unwrap();

        let community = CommunityId::new();
        sqlx::query(
            "INSERT INTO social.communities(id,name,owner_address,private,unlisted)
            VALUES ($1,'voice test',$2,true,true)",
        )
        .bind(community)
        .bind(&wallet)
        .execute(&pool)
        .await
        .unwrap();
        db.join_user_to_community_room(community, &wallet, false)
            .await
            .unwrap();
        assert_eq!(
            db.delete_expired_community_voice_chats().await.unwrap(),
            vec![community]
        );
        let (id, revision, _) = db.claim_room_cleanup(true, 4).await.unwrap()[0];
        let mut cleanup = db
            .begin_room_cleanup(true, id, revision)
            .await
            .unwrap()
            .unwrap();
        let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *cleanup)
            .await
            .unwrap();
        // A foreign-key check on the community still proceeds.
        sqlx::query("SELECT id FROM social.communities WHERE id=$1 FOR KEY SHARE NOWAIT")
            .bind(community)
            .execute(&pool)
            .await
            .unwrap();
        let admission = db.join_user_to_community_room(community, &wallet, true);
        let unblock = async {
            waiting_on(&pool, pid).await;
            cleanup.rollback().await.unwrap();
        };
        let (joined, ()) = tokio::join!(admission, unblock);
        joined.unwrap();
        assert!(
            successor
                .begin_room_cleanup(true, id, revision)
                .await
                .unwrap()
                .is_none()
        );
        assert_eq!(
            db.community_users_in_room(community).await.unwrap().len(),
            1
        );
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM social.voice_room_cleanup")
                .fetch_one(&pool)
                .await
                .unwrap(),
            0
        );
    }

    #[tokio::test]
    async fn expiry_ends_the_moderated_call_of_a_closed_community() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let db = VoiceDb::new(pool.clone(), VoiceDbConfig::default());
        let owner = Address::parse("0x1111111111111111111111111111111111111111").unwrap();
        let mut calls = Vec::new();
        for change in [
            "name = name",
            "active = false",
            "suspended = true, suspended_at = now(), suspended_by = 'op'",
        ] {
            let id = CommunityId::new();
            sqlx::query(
                "INSERT INTO social.communities(id,name,owner_address) VALUES ($1,'voice test',$2)",
            )
            .bind(id)
            .bind(&owner)
            .execute(&pool)
            .await
            .unwrap();
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "UPDATE social.communities SET {change} WHERE id = $1"
            )))
            .bind(id)
            .execute(&pool)
            .await
            .unwrap();
            db.join_user_to_community_room(id, &owner, true)
                .await
                .unwrap();
            calls.push(id);
        }
        let mut expired = db.delete_expired_community_voice_chats().await.unwrap();
        expired.sort_by_key(CommunityId::as_uuid);
        let mut closed = calls.split_off(1);
        closed.sort_by_key(CommunityId::as_uuid);
        assert_eq!(expired, closed);
        assert_eq!(db.community_users_in_room(calls[0]).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn private_conflicts_preserve_parties_and_wait_for_wallets_before_rows() {
        let Some(pool) = crate::db::scratch::pool(6).await else {
            return;
        };
        let db = VoiceDb::new(pool.clone(), VoiceDbConfig::default());
        let wallet = || Address::parse(&format!("0x{}00000000", Uuid::new_v4().simple())).unwrap();
        let (a, b, c, d, e, f, h) = (
            wallet(),
            wallet(),
            wallet(),
            wallet(),
            wallet(),
            wallet(),
            wallet(),
        );
        let call = db
            .seed_pending_private_call(a.as_str(), b.as_str())
            .await
            .unwrap();
        let unrelated = db
            .seed_pending_private_call(c.as_str(), d.as_str())
            .await
            .unwrap();
        let before: (String,String,NaiveDateTime) = sqlx::query_as("SELECT caller_address,callee_address,created_at FROM social.private_voice_chats WHERE id=$1")
            .bind(call).fetch_one(&pool).await.unwrap();
        let unrelated_before: String = sqlx::query_scalar(
            "SELECT to_jsonb(c)::text FROM social.private_voice_chats c WHERE id=$1",
        )
        .bind(unrelated)
        .fetch_one(&pool)
        .await
        .unwrap();
        let mut barrier = pool.begin().await.unwrap();
        let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *barrier)
            .await
            .unwrap();
        sqlx::query("SELECT pg_advisory_xact_lock(hashtext('private-voice:' || $1))")
            .bind(&a)
            .execute(&mut *barrier)
            .await
            .unwrap();
        let writer = db.clone();
        let (a1, b1) = (a.clone(), b.clone());
        let first = tokio::spawn(async move { writer.create_private_call(call, &a1, &b1).await });
        let first_pid = waiting_on(&pool, pid).await;
        // Acceptance takes this call's row lock. It must finish while the
        // credential writer waits for a wallet, proving there is no row→wallet
        // inversion. Existing callers/callees are retained on the later conflict.
        assert!(
            tokio::time::timeout(
                std::time::Duration::from_secs(10),
                db.accept_pending_private_call(call, &a, &b)
            )
            .await
            .unwrap()
            .unwrap()
        );
        let writer = db.clone();
        let (a1, b1) = (a.clone(), b.clone());
        // The same pair in the other order is the same room.
        let second = tokio::spawn(async move { writer.create_private_call(call, &b1, &a1).await });
        waiting_on(&pool, first_pid).await;
        let pending_db = db.clone();
        let (a1, h2) = (a.to_string(), h.to_string());
        let pending = tokio::spawn(async move {
            pending_db
                .create_pending_private_call(&a1, &h2, 60_000)
                .await
        });
        barrier.commit().await.unwrap();
        for writer in [first, second] {
            assert!(
                tokio::time::timeout(std::time::Duration::from_secs(10), writer)
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap()
                    .is_empty()
            );
        }
        let pending = tokio::time::timeout(std::time::Duration::from_secs(10), pending)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(
            pending.started.is_some(),
            "accepted media and a new pending intent coexist"
        );
        let after: (String,String,NaiveDateTime) = sqlx::query_as("SELECT caller_address,callee_address,created_at FROM social.private_voice_chats WHERE id=$1")
            .bind(call).fetch_one(&pool).await.unwrap();
        assert_eq!(
            after, before,
            "conflicts preserve the original party pair and creation time"
        );
        let parties: Vec<Address> = sqlx::query_scalar("SELECT address FROM social.private_voice_chat_participants WHERE call_id=$1 ORDER BY address")
            .bind(call).fetch_all(&pool).await.unwrap();
        let mut expected = vec![a.clone(), b.clone()];
        expected.sort();
        assert_eq!(parties, expected, "credentials keep the room's party pair");
        for (x, y) in [(&e, &f), (&a, &e), (&e, &b)] {
            assert!(
                matches!(
                    db.create_private_call(call, x, y).await,
                    Err(CreatePrivateCallError::PartiesDiffer)
                ),
                "another party pair cannot take this room"
            );
        }
        let parties: Vec<Address> = sqlx::query_scalar("SELECT address FROM social.private_voice_chat_participants WHERE call_id=$1 ORDER BY address")
            .bind(call).fetch_all(&pool).await.unwrap();
        assert_eq!(parties, expected, "a refused pair adds no participant");
        let unrelated_after: String = sqlx::query_scalar(
            "SELECT to_jsonb(c)::text FROM social.private_voice_chats c WHERE id=$1",
        )
        .bind(unrelated)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(unrelated_after, unrelated_before);
    }

    #[tokio::test]
    async fn private_credential_writer_does_not_lock_rows_while_waiting_behind_expiry() {
        let Some(pool) = crate::db::scratch::pool(6).await else {
            return;
        };
        let db = VoiceDb::new(pool.clone(), VoiceDbConfig::default());
        let wallet = || Address::parse(&format!("0x{}00000000", Uuid::new_v4().simple())).unwrap();
        let (a, b) = (wallet(), wallet());
        let call = db
            .seed_pending_private_call(a.as_str(), b.as_str())
            .await
            .unwrap();
        sqlx::query("UPDATE social.private_voice_chats SET created_at=created_at-interval '1 day' WHERE id=$1").bind(call).execute(&pool).await.unwrap();
        let mut barrier = pool.begin().await.unwrap();
        let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *barrier)
            .await
            .unwrap();
        sqlx::query("SELECT pg_advisory_xact_lock(hashtext('private-voice:' || $1))")
            .bind(&a)
            .execute(&mut *barrier)
            .await
            .unwrap();
        let writer = db.clone();
        let (a1, b1) = (a.clone(), b.clone());
        let media = tokio::spawn(async move { writer.create_private_call(call, &b1, &a1).await });
        waiting_on(&pool, pid).await;
        let expired = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            db.expire_pending_private_calls(60 * 60 * 1000, 100),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(
            expired.iter().any(|row| row.id == call),
            "expiry can acquire the pending row while media waits for wallets"
        );
        barrier.commit().await.unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(10), media)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        // The pending fact expired before media creation; the direct credential
        // service still creates its requested media, without restoring an intent.
        let parties: (String, String) = sqlx::query_as(
            "SELECT caller_address,callee_address FROM social.private_voice_chats WHERE id=$1",
        )
        .bind(call)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(parties, (b.to_string(), a.to_string()));
        assert!(
            db.finish_pending_private_call(PendingPrivateCall::Id(call))
                .await
                .unwrap()
                .is_none()
        );
    }

    #[tokio::test]
    async fn prepared_join_serializes_rows_and_rollback_preserves_replay_source() {
        let Some(pool) = crate::db::scratch::pool(6).await else {
            return;
        };
        let db = VoiceDb::new(pool, VoiceDbConfig::default());
        let a = Address::parse(&format!("0x{}00000000", Uuid::new_v4().simple())).unwrap();
        let b = Address::parse(&format!("0x{}00000000", Uuid::new_v4().simple())).unwrap();
        let call = Uuid::new_v4();
        db.create_private_call(call, &a, &b).await.unwrap();
        let first = db.prepare_private_join(a.as_str(), call).await.unwrap();
        assert_eq!(first.outcome, PrivateJoin::Joined { old_call: call });
        let mut second = Box::pin(db.prepare_private_join(a.as_str(), call));
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(50), &mut second)
                .await
                .is_err()
        );
        assert!(
            db.participants_in(call)
                .await
                .unwrap()
                .iter()
                .all(|row| row.status == "not_connected")
        );
        drop(first);
        let second = second.await.unwrap();
        assert_eq!(second.outcome, PrivateJoin::Joined { old_call: call });
        second.commit().await.unwrap();
        assert_eq!(db.active_call_of(&a).await.unwrap(), Some(call));
        db.delete_private_call(call).await.unwrap();
    }

    #[tokio::test]
    async fn pending_calls_serialize_shared_participants_and_return_deleted_rows() {
        let Some(pool) = crate::db::scratch::pool(6).await else {
            return;
        };
        let db = VoiceDb::new(pool, VoiceDbConfig::default());
        let caller = format!("0x{}00000000", Uuid::new_v4().simple());
        let callee = format!("0x{}00000000", Uuid::new_v4().simple());
        let other = format!("0x{}00000000", Uuid::new_v4().simple());
        let uppercase_caller = caller.to_uppercase();
        let (a, b) = tokio::join!(
            db.create_pending_private_call(&uppercase_caller, &callee, 60_000),
            db.create_pending_private_call(&other, &callee, 60_000),
        );
        let a = a.unwrap();
        let b = b.unwrap();
        assert_ne!(a.started.is_some(), b.started.is_some());
        let id = a.started.or(b.started).unwrap();
        let ended = db
            .finish_pending_private_call(PendingPrivateCall::Id(id))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ended.id, id);
        assert_eq!(ended.callee_address, callee);
        assert_eq!(
            ended.caller_address,
            if a.started.is_some() { caller } else { other }
        );
        assert!(
            db.finish_pending_private_call(PendingPrivateCall::Id(id))
                .await
                .unwrap()
                .is_none()
        );
    }

    #[tokio::test]
    async fn busy_start_preserves_stale_pending_calls() {
        let Some(pool) = crate::db::scratch::pool(6).await else {
            return;
        };
        let db = VoiceDb::new(pool.clone(), VoiceDbConfig::default());
        let caller = format!("0x{}00000000", Uuid::new_v4().simple());
        let callee = format!("0x{}00000000", Uuid::new_v4().simple());
        let old = db
            .seed_pending_private_call(&caller, &callee)
            .await
            .unwrap();
        sqlx::query("UPDATE social.private_voice_chats SET created_at = created_at - interval '1 day' WHERE id = $1")
            .bind(old).execute(&pool).await.unwrap();
        let next = format!("0x{}00000000", Uuid::new_v4().simple());
        assert!(
            db.create_pending_private_call(&caller, &next, 60_000)
                .await
                .unwrap()
                .started
                .is_none()
        );
        let restored = db
            .finish_pending_private_call(PendingPrivateCall::Id(old))
            .await
            .unwrap()
            .expect("busy start must preserve the stale pending call");
        assert_eq!(restored.caller_address, caller);
        assert_eq!(restored.callee_address, callee);
    }

    #[tokio::test]
    async fn pending_starts_use_fresh_snapshots_with_repeatable_read_role_defaults() {
        let Some(pool) = crate::db::scratch::pool(6).await else {
            return;
        };
        let name = format!("voice-isolation-{}", Uuid::new_v4().simple());
        let options = (*pool.connect_options()).clone().application_name(&name);
        let writers = sqlx::postgres::PgPoolOptions::new().max_connections(2)
            .after_connect(|connection, _| Box::pin(async move {
                sqlx::query("SET SESSION CHARACTERISTICS AS TRANSACTION ISOLATION LEVEL REPEATABLE READ")
                    .execute(connection).await?;
                Ok(())
            })).connect_with(options).await.unwrap();
        let isolation: String = sqlx::query_scalar("SHOW default_transaction_isolation")
            .fetch_one(&writers)
            .await
            .unwrap();
        assert_eq!(isolation, "repeatable read");
        let wallet = |prefix: &str| format!("0x{prefix}{}000000", Uuid::new_v4().simple());
        let (a, b, c, d) = (wallet("01"), wallet("02"), wallet("03"), wallet("04"));
        let db = VoiceDb::new(pool.clone(), VoiceDbConfig::default());
        let old = Uuid::new_v4();
        db.create_private_call(
            old,
            &Address::parse(&a).unwrap(),
            &Address::parse(&d).unwrap(),
        )
        .await
        .unwrap();
        sqlx::query("UPDATE social.private_voice_chat_participants SET joined_at=joined_at-interval '1 day' WHERE call_id=$1").bind(old).execute(&pool).await.unwrap();
        let mut blocker = pool.begin().await.unwrap();
        sqlx::query("SELECT pg_advisory_xact_lock(hashtext('private-voice:' || $1))")
            .bind(&a)
            .execute(&mut *blocker)
            .await
            .unwrap();
        let first = VoiceDb::new(writers.clone(), VoiceDbConfig::default());
        let second = first.clone();
        let (upper_a, lower_a, first_b, second_c) =
            (a.to_uppercase(), a.clone(), b.clone(), c.clone());
        let first = tokio::spawn(async move {
            first
                .create_pending_private_call(&upper_a, &first_b, 60_000)
                .await
        });
        let second = tokio::spawn(async move {
            second
                .create_pending_private_call(&second_c, &lower_a, 60_000)
                .await
        });
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                let waiting:i64 = sqlx::query_scalar("SELECT count(*) FROM pg_stat_activity WHERE application_name=$1 AND wait_event='advisory'").bind(&name).fetch_one(&pool).await.unwrap();
                if waiting == 2 { break; }
                tokio::task::yield_now().await;
            }
        }).await.expect("both role-default REPEATABLE READ writers must wait behind the same participant lock");
        blocker.commit().await.unwrap();
        let (first, second) = (
            first.await.unwrap().unwrap(),
            second.await.unwrap().unwrap(),
        );
        assert_ne!(
            first.started.is_some(),
            second.started.is_some(),
            "one pending wins across caller/callee roles and case"
        );
        let count:i64=sqlx::query_scalar("SELECT count(*) FROM social.private_voice_chats c WHERE (caller_address=$1 OR callee_address=$1) AND NOT EXISTS(SELECT 1 FROM social.private_voice_chat_participants p WHERE p.call_id=c.id)").bind(&a).fetch_one(&pool).await.unwrap();
        assert_eq!(count, 1);
        assert_eq!(
            db.participants_in(old).await.unwrap().len(),
            2,
            "the pending winner preserves historical media"
        );
        sqlx::query(
            "DELETE FROM social.private_voice_chats WHERE caller_address=$1 OR callee_address=$1",
        )
        .bind(&a)
        .execute(&pool)
        .await
        .unwrap();
        writers.close().await;
    }

    #[test]
    fn status_wire_values_and_default_ttls_match_upstream() {
        assert_eq!(VoiceChatUserStatus::Connected.as_str(), "connected");
        assert_eq!(
            VoiceChatUserStatus::ConnectionInterrupted.as_str(),
            "connection_interrupted"
        );
        assert_eq!(VoiceChatUserStatus::Disconnected.as_str(), "disconnected");
        assert_eq!(VoiceChatUserStatus::NotConnected.as_str(), "not_connected");
        let cfg = VoiceDbConfig::default();
        assert_eq!(
            (
                cfg.connection_interrupted_ttl_ms,
                cfg.initial_connection_ttl_ms,
                cfg.community_no_moderator_ttl_ms,
                cfg.expired_batch_size
            ),
            (300_000, 300_000, 300_000, 50)
        );
    }

    fn community_user(
        status: VoiceChatUserStatus,
        joined_at: i64,
        updated_at: i64,
    ) -> CommunityVoiceChatUserRow {
        CommunityVoiceChatUserRow {
            address: "0xabc".into(),
            is_moderator: true,
            status: status.as_str().into(),
            joined_at,
            status_updated_at: updated_at,
            sid: None,
        }
    }

    fn private_user(
        status: VoiceChatUserStatus,
        joined_at: i64,
        updated_at: i64,
    ) -> VoiceChatUserRow {
        VoiceChatUserRow {
            address: "0xabc".into(),
            status: status.as_str().into(),
            joined_at,
            status_updated_at: updated_at,
        }
    }

    #[test]
    fn active_community_user_rules() {
        let cfg = VoiceDbConfig::default();
        let now = 10_000_000;
        assert!(is_active_community_user(
            &cfg,
            &community_user(VoiceChatUserStatus::Connected, 0, 0),
            now
        ));
        assert!(is_active_community_user(
            &cfg,
            &community_user(
                VoiceChatUserStatus::ConnectionInterrupted,
                0,
                now - cfg.connection_interrupted_ttl_ms + 1
            ),
            now
        ));
        assert!(!is_active_community_user(
            &cfg,
            &community_user(
                VoiceChatUserStatus::ConnectionInterrupted,
                0,
                now - cfg.connection_interrupted_ttl_ms
            ),
            now
        ));
        assert!(is_active_community_user(
            &cfg,
            &community_user(
                VoiceChatUserStatus::NotConnected,
                now - cfg.initial_connection_ttl_ms + 1,
                0
            ),
            now
        ));
        assert!(!is_active_community_user(
            &cfg,
            &community_user(
                VoiceChatUserStatus::NotConnected,
                now - cfg.initial_connection_ttl_ms,
                0
            ),
            now
        ));
        assert!(!is_active_community_user(
            &cfg,
            &community_user(VoiceChatUserStatus::Disconnected, now, now),
            now
        ));
    }

    #[test]
    fn private_room_active_requires_two_active_users() {
        let cfg = VoiceDbConfig::default();
        let now = 10_000_000;
        let users = vec![
            private_user(VoiceChatUserStatus::Connected, now, now),
            private_user(VoiceChatUserStatus::Connected, now, now),
        ];
        assert!(is_private_room_active(&cfg, &users, now));
        assert!(!is_private_room_active(&cfg, &users[..1], now));
        let left = vec![
            private_user(VoiceChatUserStatus::Connected, now, now),
            private_user(VoiceChatUserStatus::Disconnected, now, now),
        ];
        assert!(!is_private_room_active(&cfg, &left, now));
        let stale = vec![
            private_user(VoiceChatUserStatus::Connected, now, now),
            private_user(
                VoiceChatUserStatus::NotConnected,
                now - cfg.initial_connection_ttl_ms - 1,
                now,
            ),
        ];
        assert!(!is_private_room_active(&cfg, &stale, now));
        let interrupted_ok = vec![
            private_user(VoiceChatUserStatus::Connected, now, now),
            private_user(
                VoiceChatUserStatus::ConnectionInterrupted,
                now,
                now - cfg.connection_interrupted_ttl_ms + 1,
            ),
        ];
        assert!(is_private_room_active(&cfg, &interrupted_ok, now));
    }
}
