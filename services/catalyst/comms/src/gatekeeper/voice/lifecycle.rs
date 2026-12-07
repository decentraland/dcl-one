//! Voice webhook transitions, notifications and expiry cleanup.
use super::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum DisconnectReason {
    UnknownReason,
    ClientInitiated,
    DuplicateIdentity,
    ServerShutdown,
    ParticipantRemoved,
    RoomDeleted,
    StateMismatch,
    JoinFailure,
    Migration,
    SignalClose,
    RoomClosed,
    UserUnavailable,
    UserRejected,
    SipTrunkFailure,
    Other(i64),
}

impl DisconnectReason {
    fn from_i64(v: i64) -> Self {
        match v {
            0 => Self::UnknownReason,
            1 => Self::ClientInitiated,
            2 => Self::DuplicateIdentity,
            3 => Self::ServerShutdown,
            4 => Self::ParticipantRemoved,
            5 => Self::RoomDeleted,
            6 => Self::StateMismatch,
            7 => Self::JoinFailure,
            8 => Self::Migration,
            9 => Self::SignalClose,
            10 => Self::RoomClosed,
            11 => Self::UserUnavailable,
            12 => Self::UserRejected,
            13 => Self::SipTrunkFailure,
            other => Self::Other(other),
        }
    }

    fn from_name(s: &str) -> Self {
        match s {
            "UNKNOWN_REASON" => Self::UnknownReason,
            "CLIENT_INITIATED" => Self::ClientInitiated,
            "DUPLICATE_IDENTITY" => Self::DuplicateIdentity,
            "SERVER_SHUTDOWN" => Self::ServerShutdown,
            "PARTICIPANT_REMOVED" => Self::ParticipantRemoved,
            "ROOM_DELETED" => Self::RoomDeleted,
            "STATE_MISMATCH" => Self::StateMismatch,
            "JOIN_FAILURE" => Self::JoinFailure,
            "MIGRATION" => Self::Migration,
            "SIGNAL_CLOSE" => Self::SignalClose,
            "ROOM_CLOSED" => Self::RoomClosed,
            "USER_UNAVAILABLE" => Self::UserUnavailable,
            "USER_REJECTED" => Self::UserRejected,
            "SIP_TRUNK_FAILURE" => Self::SipTrunkFailure,
            _ => Self::UnknownReason,
        }
    }

    pub fn parse(v: Option<&Value>) -> Self {
        match v {
            Some(Value::Number(n)) => Self::from_i64(n.as_i64().unwrap_or(0)),
            Some(Value::String(s)) => Self::from_name(s),
            _ => Self::UnknownReason,
        }
    }
}

#[path = "teardown.rs"]
mod teardown;

pub(in crate::gatekeeper) async fn drain_voice_teardowns(
    state: &CommsState,
    kind: &str,
) -> Result<(), ApiError> {
    teardown::drain(state, kind).await
}

pub(in crate::gatekeeper) async fn finish_retired_room(
    state: &CommsState,
    name: &str,
) -> Result<(), ApiError> {
    teardown::finish_one(state, name).await
}

/// Caller-visible end is committed. A failed cleanup stays queued for the leased worker.
pub(super) async fn finish_after_end(state: &CommsState, room: &str) {
    if let Err(error) = finish_retired_room(state, room).await {
        tracing::warn!(%room, %error, "voice room cleanup deferred after end");
    }
}

// Bound webhook media operations independently of the client's other call
// sites. DeleteRoom treats an already absent room as success.
pub(in crate::gatekeeper) async fn delete_webhook_room(
    state: &CommsState,
    room: &str,
) -> Result<(), ApiError> {
    tokio::time::timeout(
        std::time::Duration::from_secs(5),
        if room.contains('.') {
            state.voice_room_service()?
        } else {
            state.room_service()
        }
        .delete_room(room),
    )
    .await
    .map_err(|_| ApiError::internal("webhook room deletion timed out"))?
    .map_err(|_| ApiError::internal("webhook room deletion failed"))
}

async fn finish_webhook_community(
    state: &CommsState,
    id: CommunityId,
    _event_id: &str,
    _delete_media: bool,
) -> Result<(), ApiError> {
    state.voice_db.delete_community_voice_chat(id).await?;
    drain_voice_teardowns(state, "community").await
}

/// A finished notification is useful evidence only for its own provider room.
/// Retire and persist the SID in one transaction. Retry deletion even when the
/// event arrived first, so clearing the admission block has one owner.
pub(in crate::gatekeeper) async fn finish_provider_room(
    state: &CommsState,
    name: &str,
    sid: &str,
) -> Result<(), ApiError> {
    let community = crate::rooms::community_id_from_room_name(name);
    let Some(id) = community
        .map(|v| v.as_uuid())
        .or_else(|| crate::rooms::private_call_id_from_room_name(name))
    else {
        return Ok(());
    };
    let mut tx = state.pool.begin().await?;
    let parent = if community.is_some() {
        "SELECT id FROM social.communities WHERE id=$1 FOR UPDATE"
    } else {
        "SELECT id FROM social.private_voice_chats WHERE id=$1 FOR UPDATE"
    };
    sqlx::query(parent).bind(id).execute(&mut *tx).await?;
    let active: Option<bool> = sqlx::query_scalar("UPDATE social.voice_rooms SET room_sid=$2,provision_started=true WHERE room_name=$1 AND NOT media_closed AND (room_sid IS NULL OR room_sid=$2) RETURNING retired_at IS NULL")
        .bind(name).bind(sid).fetch_optional(&mut *tx).await?;
    if active == Some(true) {
        if let Some(community) = community {
            db::VoiceDb::retire_community_on(&mut tx, community, now_utc()).await?;
        } else {
            db::VoiceDb::retire_private_on(&mut tx, id, now_utc()).await?;
        }
    }
    tx.commit().await?;
    Ok(())
}

pub async fn handle_private_participant_joined(
    state: &CommsState,
    user_address: &str,
    call_id: Uuid,
) -> Result<(), ApiError> {
    let mut prepared = state
        .voice_db
        .prepare_private_join(user_address, call_id)
        .await?;
    match prepared.outcome.clone() {
        PrivateJoin::Inactive => {
            if let Some(name) = prepared.media_target(call_id).await? {
                delete_webhook_room(state, &name).await?;
            }
        }
        PrivateJoin::NotInRoom => {
            return Err(
                sqlx::Error::Protocol(format!("User {user_address} is not in a room")).into(),
            );
        }
        PrivateJoin::Joined { old_call } if old_call != call_id => {
            if let Some(name) = prepared.media_target(old_call).await? {
                delete_webhook_room(state, &name).await?;
            }
        }
        PrivateJoin::Joined { .. } => {}
    }
    prepared.commit().await?;
    Ok(())
}

pub async fn handle_private_participant_left(
    state: &CommsState,
    user_address: &str,
    call_id: Uuid,
    reason: DisconnectReason,
) -> Result<(), ApiError> {
    match reason {
        DisconnectReason::DuplicateIdentity => Ok(()),
        DisconnectReason::ClientInitiated | DisconnectReason::RoomDeleted => {
            if let Some(name) = state.voice_db.retire_current_private(call_id).await? {
                finish_retired_room(state, &name).await?;
            }
            Ok(())
        }
        _ => Ok(state
            .voice_db
            .mark_participant_interrupted(call_id, user_address)
            .await?),
    }
}

pub async fn expire_private_voice_chats(state: &CommsState) -> Result<(), ApiError> {
    state.voice_db.delete_expired_private_calls().await?;
    drain_voice_teardowns(state, "private").await
}

const EVENT_TYPE_STREAMING: &str = "streaming";
const EVENT_SUBTYPE_COMMUNITY_STREAMING_ENDED: &str = "community-streaming-ended";

/// The @dcl/schemas `CommunityStreamingEnded` event document (the old SNS
/// payload) social's ranking reads.
pub(super) fn community_streaming_ended_event(
    community_id: &str,
    participant_count: i64,
    key: &str,
    timestamp_ms: i64,
) -> Value {
    serde_json::json!({
        "type": EVENT_TYPE_STREAMING,
        "subType": EVENT_SUBTYPE_COMMUNITY_STREAMING_ENDED,
        "key": key,
        "timestamp": timestamp_ms,
        "metadata": { "communityId": community_id, "totalParticipants": participant_count },
    })
}

pub(in crate::gatekeeper) async fn destroy_community_voice_chat(
    state: &CommsState,
    community_id: CommunityId,
    _what: &'static str,
) -> Result<(), ApiError> {
    let (_, room) = state.voice_db.retire_community(community_id).await?;
    if let Some(room) = room {
        finish_after_end(state, &room).await;
    }
    Ok(())
}

pub async fn handle_community_participant_joined(
    state: &CommsState,
    user_address: &str,
    community_id: CommunityId,
    sid: Option<&str>,
) -> Result<(), ApiError> {
    if sid.is_none() {
        tracing::warn!(user = user_address, %community_id, "community participant joined without a session id");
    }
    Ok(state
        .voice_db
        .update_community_user_status(
            community_id,
            user_address,
            VoiceChatUserStatus::Connected,
            sid,
        )
        .await?)
}

/// A `participant_left` from a previous session (a different sid, or one that
/// predates the row's last update) is stale: the user reconnected.
pub(super) fn is_stale_leave(
    current_sid: Option<&str>,
    leaving_sid: Option<&str>,
    status_updated_at_ms: i64,
    leave_event_time_ms: Option<i64>,
) -> bool {
    let is_from_previous_session =
        matches!((leaving_sid, current_sid), (Some(leaving), Some(current)) if current != leaving);
    let user_state_is_newer_than_leave = current_sid.is_none()
        && leave_event_time_ms
            .map(|t| status_updated_at_ms > t + STALE_LEAVE_SKEW_MS)
            .unwrap_or(false);
    is_from_previous_session || user_state_is_newer_than_leave
}

pub async fn handle_community_participant_left(
    state: &CommsState,
    user_address: &str,
    community_id: CommunityId,
    reason: DisconnectReason,
    sid: Option<&str>,
    leave_event_time_ms: Option<i64>,
    event_id: &str,
) -> Result<(), ApiError> {
    match reason {
        DisconnectReason::DuplicateIdentity => {
            tracing::debug!(user = user_address, %community_id, "ignoring community disconnect due to duplicate identity");
            Ok(())
        }
        DisconnectReason::RoomDeleted => {
            finish_webhook_community(state, community_id, event_id, false).await
        }
        DisconnectReason::ClientInitiated => {
            let users_in_room = state.voice_db.community_users_in_room(community_id).await?;
            let leaving_user = users_in_room.iter().find(|u| u.address == user_address);
            if let Some(leaving_user) = leaving_user
                && is_stale_leave(
                    leaving_user.sid.as_deref(),
                    sid,
                    leaving_user.status_updated_at,
                    leave_event_time_ms,
                )
            {
                tracing::info!(user = user_address, %community_id, "ignoring stale participant_left: a newer session is active");
                return Ok(());
            }
            if leaving_user.is_some_and(|u| u.is_moderator) {
                let now = now_ms();
                let remaining = users_in_room
                    .iter()
                    .filter(|u| {
                        u.is_moderator
                            && u.address != user_address
                            && state.voice_db.is_active_community_user(u, now)
                    })
                    .count();
                if remaining == 0 {
                    tracing::debug!(%community_id, "no active moderators left in community room, destroying it");
                    return finish_webhook_community(state, community_id, event_id, true).await;
                }
            }
            state
                .voice_db
                .update_community_user_status(
                    community_id,
                    user_address,
                    VoiceChatUserStatus::Disconnected,
                    None,
                )
                .await?;
            Ok(())
        }
        _ => Ok(state
            .voice_db
            .update_community_user_status(
                community_id,
                user_address,
                VoiceChatUserStatus::ConnectionInterrupted,
                None,
            )
            .await?),
    }
}

pub async fn expire_community_voice_chats(state: &CommsState) -> Result<(), ApiError> {
    state
        .voice_db
        .delete_expired_community_voice_chats()
        .await?;
    drain_voice_teardowns(state, "community").await
}

/// One sweep of both presence tables (the `comms-voice-expiration` job).
pub async fn expire_voice_chats(state: &CommsState) -> anyhow::Result<()> {
    // Busy preflight can refuse a redial before any credential request reaches
    // the provider. Recover confirmed rooms even when their final webhook was lost.
    if let Err(error) = reconcile_confirmed_rooms(state).await {
        tracing::warn!(%error, "could not reconcile confirmed voice rooms");
    }
    let (private, community) = tokio::join!(
        expire_private_voice_chats(state),
        expire_community_voice_chats(state)
    );
    private.map_err(|e| anyhow::anyhow!("private voice expiration: {e}"))?;
    community.map_err(|e| anyhow::anyhow!("community voice expiration: {e}"))?;
    Ok(())
}

async fn reconcile_confirmed_rooms(state: &CommsState) -> Result<(), ApiError> {
    let Ok(service) = state.voice_room_service() else {
        return Ok(());
    };
    let snapshots = state.voice_db.claim_confirmed_rooms().await?;
    if snapshots.is_empty() {
        return Ok(());
    }
    let names = snapshots
        .iter()
        .map(|(name, _)| name.as_str())
        .collect::<Vec<_>>();
    let found = service
        .list_requested_rooms(&names)
        .await
        .map_err(|error| {
            service_unavailable(format!("Voice room inventory unavailable: {error}"))
        })?;
    for (name, sid) in snapshots {
        if !found.contains(&name) {
            finish_provider_room(state, &name, &sid).await?;
        }
    }
    Ok(())
}
