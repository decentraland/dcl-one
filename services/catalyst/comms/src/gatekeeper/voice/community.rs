//! Community voice admission, status and speaker moderation.
use crate::metrics::declarations;

use super::*;

#[derive(Debug, Deserialize)]
pub struct CommunityVoiceChatBody {
    pub community_id: String,
    /// A claim: nothing here verifies the caller controls this wallet.
    pub user_address: String,
    /// A claim: nothing here verifies this role was ever stored.
    pub user_role: Option<String>,
    pub action: Option<String>,
    pub profile_data: Option<Value>,
}

/// The `action` values upstream's schema accepts (case-sensitive). Every one
/// but `create` joins as a listener.
const COMMUNITY_VOICE_ACTIONS: [&str; 6] = [
    "create",
    "join",
    "request-to-speak",
    "promote-speaker",
    "demote-speaker",
    "kick-player",
];

pub(in crate::gatekeeper) fn community_voice_action(
    action: Option<&str>,
) -> Result<&str, ApiError> {
    let action = action.ok_or_else(|| ApiError::bad_request("The property action is required"))?;
    if !COMMUNITY_VOICE_ACTIONS.contains(&action) {
        return Err(ApiError::bad_request("The property action is invalid"));
    }
    Ok(action)
}

/// The role name assumed when the body omits `user_role`; still a claim.
const CLAIMED_ROLE_WHEN_OMITTED: &str = "none";

/// Whether the role the platform service **claimed** is one this handler
/// grants publish rights and the persisted moderator flag for. Exactly
/// `owner | moderator` (lowercased): not `mod`, not `admin`.
pub(super) fn claimed_role_grants_speaker_rights(claimed_role_lowercased: &str) -> bool {
    matches!(claimed_role_lowercased, "owner" | "moderator")
}

pub(super) fn community_join_metadata(
    claimed_role: &str,
    is_speaker: bool,
    profile_data: Option<&Value>,
) -> serde_json::Map<String, Value> {
    let mut metadata = serde_json::Map::new();
    metadata.insert("role".into(), serde_json::json!(claimed_role));
    metadata.insert("isSpeaker".into(), serde_json::json!(is_speaker));
    metadata.insert("muted".into(), serde_json::json!(false));
    if let Some(profile) = profile_data.and_then(|v| v.as_object()) {
        if let Some(name) = profile.get("name") {
            metadata.insert("name".into(), name.clone());
        }
        if let Some(claimed) = profile.get("has_claimed_name") {
            metadata.insert("hasClaimedName".into(), claimed.clone());
        }
        if let Some(pic) = profile.get("profile_picture_url") {
            metadata.insert("profilePictureUrl".into(), pic.clone());
        }
    }
    metadata
}

fn parse_community_id(raw: &str) -> Result<CommunityId, ApiError> {
    if raw.trim().is_empty() {
        return Err(ApiError::bad_request(
            "The parameter communityId is required",
        ));
    }
    CommunityId::parse(raw)
        .map_err(|_| ApiError::bad_request("The parameter communityId is invalid"))
}

/// POST /community-voice-chat (service token). See the module note: the
/// claimed role decides speaker rights; the platform ban is re-checked.
pub async fn community_voice_chat_create_or_join(
    State(state): State<SharedState>,
    Json(body): Json<CommunityVoiceChatBody>,
) -> Result<Json<Value>, ApiError> {
    let connection_url = community_voice_credentials_for(&state, body).await?;
    Ok(Json(
        serde_json::json!({ "connection_url": connection_url }),
    ))
}

/// The grant of a community room for `body.user_address` with the role the
/// caller states (the route's body, or the social RPC's stored role through
/// `rooms`): the platform ban re-checked, the room row joined.
pub async fn community_voice_credentials_for(
    state: &CommsState,
    body: CommunityVoiceChatBody,
) -> Result<String, ApiError> {
    // The service-token route supports opening a room on the trusted caller’s behalf.
    community_voice_credentials(state, body, true).await
}

pub(super) async fn community_voice_credentials(
    state: &CommsState,
    body: CommunityVoiceChatBody,
    allow_create: bool,
) -> Result<String, ApiError> {
    let provider = state.voice_livekit()?;
    if body.community_id.trim().is_empty() {
        return Err(ApiError::bad_request(
            "The property community_id is required",
        ));
    }
    let community_id = CommunityId::parse(&body.community_id)
        .map_err(|_| ApiError::bad_request("The property community_id is invalid"))?;
    let claimed_wallet = Address::parse(&body.user_address)
        .map_err(|_| ApiError::bad_request("The property user_address is invalid"))?;
    let is_create = community_voice_action(body.action.as_deref())? == "create";
    let claimed_role = body
        .user_role
        .as_deref()
        .unwrap_or(CLAIMED_ROLE_WHEN_OMITTED)
        .to_lowercase();
    refuse_deny_listed(state, std::slice::from_ref(&claimed_wallet)).await?;
    state
        .moderation
        .platform_ban_decision(std::slice::from_ref(&claimed_wallet))
        .await
        .into_result()?;
    let speaker_rights = claimed_role_grants_speaker_rights(&claimed_role);
    let room_name = match state
        .voice_db
        .join_user_to_community_room_name(
            community_id,
            &claimed_wallet,
            speaker_rights,
            allow_create,
        )
        .await
    {
        Ok(room) => room,
        Err(CommunityJoinError::CommunityNotFound) => {
            return Err(ApiError::not_found("Community not found"));
        }
        Err(CommunityJoinError::RoomNotFound) => {
            return Err(ApiError::not_found("Community voice call has ended"));
        }
        Err(CommunityJoinError::Ending) => {
            return Err(super::super::errors::conflict(
                "Community voice call is ending",
            ));
        }
        Err(CommunityJoinError::Db(e)) => return Err(e.into()),
    };
    let room_name = provision_voice_room(state, room_name).await?;
    // Provisioning can wait on LiveKit while a kick, end or role change commits.
    // Hold the current seat through local signing; no provider call holds these locks.
    let mut tx = state.pool.begin().await?;
    sqlx::query("SELECT id FROM social.communities WHERE id=$1 FOR SHARE")
        .bind(community_id)
        .execute(&mut *tx)
        .await?;
    let moderator: bool = sqlx::query_scalar(
        "SELECT u.is_moderator FROM social.community_voice_chat_users u
         JOIN social.voice_rooms r ON r.kind='community' AND r.logical_id=u.community_id
         WHERE u.community_id=$1 AND u.address=$2 AND r.room_name=$3 AND r.room_sid IS NOT NULL
         AND r.retired_at IS NULL AND NOT r.media_closed FOR SHARE OF r,u",
    )
    .bind(community_id)
    .bind(&claimed_wallet)
    .bind(&room_name)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| ApiError::not_found("Community voice seat is no longer active"))?;
    if speaker_rights && !moderator {
        return Err(forbidden("Community voice role changed before admission"));
    }
    let is_speaker = is_create && speaker_rights;
    let metadata = community_join_metadata(&claimed_role, is_speaker, body.profile_data.as_ref());
    let mut grants = join_grants(&room_name);
    grants.can_publish = is_speaker;
    grants.can_update_own_metadata = false;
    let connection_url = mint(
        provider,
        claimed_wallet.as_str(),
        grants,
        Some(Value::Object(metadata).to_string()),
    )?;
    tx.commit().await?;
    Ok(connection_url)
}

/// Upstream answers inactive when the store fails; the counter keeps the outage visible.
fn status_read_failed(route: &'static str, error: &dyn std::fmt::Display) {
    declarations::COMMUNITY_VOICE_STATUS_READ_FAILURES
        .handle([route])
        .increment(1);
    tracing::error!(route, error = %error, "community voice status unreadable; answering inactive");
}

#[derive(Debug, serde::Serialize)]
pub struct CommunityVoiceChatStatusResponse {
    pub active: bool,
    pub participant_count: i64,
    pub moderator_count: i64,
}

pub(super) async fn community_status(
    state: &CommsState,
    community_id: CommunityId,
) -> Result<(bool, i64, i64), ApiError> {
    let users = state.voice_db.community_users_in_room(community_id).await?;
    let now = now_ms();
    let active_participants = crate::casts::len_i64(
        users
            .iter()
            .filter(|u| state.voice_db.is_active_community_user(u, now))
            .count(),
    );
    let active_moderators = crate::casts::len_i64(
        users
            .iter()
            .filter(|u| u.is_moderator && state.voice_db.is_active_community_user(u, now))
            .count(),
    );
    Ok((
        active_moderators > 0,
        active_participants,
        active_moderators,
    ))
}

/// GET /community-voice-chat/{id}/status (service token).
pub async fn community_voice_chat_status(
    State(state): State<SharedState>,
    Path(community_id): Path<String>,
) -> Result<Json<CommunityVoiceChatStatusResponse>, ApiError> {
    let community_id = parse_community_id(&community_id)?;
    // Upstream answers inactive when the store fails.
    let (active, participant_count, moderator_count) =
        match community_status(&state, community_id).await {
            Ok(status) => status,
            Err(error) => {
                status_read_failed("status", &error);
                (false, 0, 0)
            }
        };
    let (participant_count, moderator_count) = if active {
        (participant_count, moderator_count)
    } else {
        (0, 0)
    };
    Ok(Json(CommunityVoiceChatStatusResponse {
        active,
        participant_count,
        moderator_count,
    }))
}

#[derive(Debug, Deserialize)]
pub struct BulkCommunityStatusBody {
    pub community_ids: Vec<String>,
}

const MAX_BULK_COMMUNITY_IDS: usize = 100;

pub(super) fn validate_bulk_community_ids(ids: &[String]) -> Result<(), ApiError> {
    if ids.len() > MAX_BULK_COMMUNITY_IDS {
        return Err(ApiError::bad_request(format!(
            "community_ids must contain at most {MAX_BULK_COMMUNITY_IDS} items"
        )));
    }
    Ok(())
}

/// POST /community-voice-chat/status (service token): one statement for the
/// whole set; an id that is not a uuid, or a failed read, answers inactive.
pub async fn community_voice_chat_bulk_status(
    State(state): State<SharedState>,
    Json(body): Json<BulkCommunityStatusBody>,
) -> Result<Json<Value>, ApiError> {
    validate_bulk_community_ids(&body.community_ids)?;
    let parsed: Vec<Option<CommunityId>> = body
        .community_ids
        .iter()
        .map(|id| CommunityId::parse(id).ok())
        .collect();
    let ids: Vec<CommunityId> = parsed.iter().flatten().copied().collect();
    let by_id = state
        .voice_db
        .bulk_community_status(&ids)
        .await
        .unwrap_or_else(|error| {
            status_read_failed("bulk_status", &error);
            Default::default()
        });
    let data: Vec<Value> = body
        .community_ids
        .iter()
        .zip(&parsed)
        .map(|(raw, id)| {
            let (participant_count, moderator_count) =
                id.and_then(|id| by_id.get(&id).copied()).unwrap_or((0, 0));
            serde_json::json!({
                "community_id": raw,
                "active": moderator_count > 0,
                "participant_count": participant_count,
                "moderator_count": moderator_count,
            })
        })
        .collect();
    Ok(Json(serde_json::json!({ "data": data })))
}

/// GET /community-voice-chat/active (service token); a failed read lists none.
pub async fn community_voice_chat_active(
    State(state): State<SharedState>,
) -> Result<Json<Value>, ApiError> {
    let active = state
        .voice_db
        .all_active_community_voice_chats()
        .await
        .unwrap_or_else(|error| {
            status_read_failed("active", &error);
            Vec::new()
        });
    let data: Vec<Value> = active
        .into_iter()
        .map(|c| serde_json::json!({ "communityId": c.community_id.to_string(), "participantCount": c.participant_count, "moderatorCount": c.moderator_count }))
        .collect();
    let total = data.len();
    Ok(Json(serde_json::json!({ "data": data, "total": total })))
}

#[derive(Debug, Deserialize)]
pub struct EndCommunityVoiceChatBody {
    pub user_address: Option<String>,
}

/// DELETE /community-voice-chat/{id} (service token).
pub async fn community_voice_chat_end(
    State(state): State<SharedState>,
    Path(community_id): Path<String>,
    Json(body): Json<EndCommunityVoiceChatBody>,
) -> Result<Json<Value>, ApiError> {
    let community_id = parse_community_id(&community_id)?;
    if body
        .user_address
        .as_deref()
        .map(str::trim)
        .unwrap_or("")
        .is_empty()
    {
        return Err(ApiError::bad_request(
            "The property user_address is required",
        ));
    }
    destroy_community_voice_chat(&state, community_id, "livekit community voice room").await?;
    Ok(Json(
        serde_json::json!({ "message": "Community voice chat ended successfully" }),
    ))
}

/// The shape check of the moderation handlers' path parameters: non-empty,
/// the address lowercased. Not an authorization (see the module note).
pub(super) fn community_and_claimed_target(
    community_id: &str,
    claimed_user_address: &str,
) -> Result<(CommunityId, String), ApiError> {
    let community_id = parse_community_id(community_id)?;
    let addr = claimed_user_address.to_lowercase();
    if addr.trim().is_empty() {
        return Err(ApiError::bad_request(
            "The parameter userAddress is required",
        ));
    }
    Ok((community_id, addr))
}

pub(in crate::gatekeeper) async fn merge_metadata(
    state: &CommsState,
    room_name: &str,
    address: &str,
    patch: serde_json::Map<String, Value>,
) -> Result<(), ApiError> {
    state
        .voice_room_service()?
        .merge_participant_metadata(room_name, address, patch)
        .await
        .map_err(|e| ApiError::internal(format!("livekit update participant metadata: {e}")))
}

pub(in crate::gatekeeper) fn patch(entries: &[(&str, Value)]) -> serde_json::Map<String, Value> {
    entries
        .iter()
        .map(|(k, v)| (k.to_string(), v.clone()))
        .collect()
}

pub async fn community_request_to_speak(
    State(state): State<SharedState>,
    Path((community_id, user_address)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    state.voice_livekit()?;
    let (community_id, target) = community_and_claimed_target(&community_id, &user_address)?;
    merge_metadata(
        &state,
        &current_community_room(&state, community_id).await?,
        &target,
        patch(&[("isRequestingToSpeak", serde_json::json!(true))]),
    )
    .await?;
    Ok(Json(
        serde_json::json!({ "message": "Request to speak sent successfully" }),
    ))
}

pub async fn community_reject_speak_request(
    State(state): State<SharedState>,
    Path((community_id, user_address)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    state.voice_livekit()?;
    let (community_id, target) = community_and_claimed_target(&community_id, &user_address)?;
    merge_metadata(
        &state,
        &current_community_room(&state, community_id).await?,
        &target,
        patch(&[("isRequestingToSpeak", serde_json::json!(false))]),
    )
    .await?;
    Ok(Json(
        serde_json::json!({ "message": "Speak request rejected successfully" }),
    ))
}

pub(in crate::gatekeeper) async fn set_speaker(
    state: &CommsState,
    room: &str,
    target: &str,
    speaker: bool,
) -> Result<(), ApiError> {
    let service = state.voice_room_service()?;
    let result = service
        .merge_participant_metadata_with_permission(
            room,
            target,
            patch(&[
                ("isRequestingToSpeak", serde_json::json!(false)),
                ("isSpeaker", serde_json::json!(speaker)),
            ]),
            serde_json::json!({ "canPublish": speaker, "canSubscribe": true, "canPublishData": true }),
        )
        .await;
    if let Err(error) = result {
        if !speaker {
            // A failed metadata read must not prevent revoking publishing. Omit
            // metadata so an unread value is never replaced. Permission is a full
            // replacement, so retain the authorized listener permissions. Only
            // demotion may fall back; a failed promotion never grants publishing.
            service
                .update_participant(
                    room,
                    target,
                    None,
                    Some(serde_json::json!({
                        "canPublish": false, "canSubscribe": true, "canPublishData": true
                    })),
                )
                .await
                .map_err(|fallback| {
                    ApiError::internal(format!(
                        "livekit demotion incomplete: participant update: {error}; permission revocation: {fallback}"
                    ))
                })?;
            return Err(ApiError::internal(format!(
                "livekit demotion incomplete: permission revocation completed but participant update failed: {error}"
            )));
        }
        return Err(ApiError::internal(format!(
            "livekit update participant permissions: {error}"
        )));
    }
    Ok(())
}

pub async fn community_promote_speaker(
    State(state): State<SharedState>,
    Path((community_id, user_address)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    state.voice_livekit()?;
    let (community_id, target) = community_and_claimed_target(&community_id, &user_address)?;
    set_speaker(
        &state,
        &current_community_room(&state, community_id).await?,
        &target,
        true,
    )
    .await?;
    Ok(Json(
        serde_json::json!({ "message": "User promoted to speaker successfully" }),
    ))
}

pub async fn community_demote_speaker(
    State(state): State<SharedState>,
    Path((community_id, user_address)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    state.voice_livekit()?;
    let (community_id, target) = community_and_claimed_target(&community_id, &user_address)?;
    set_speaker(
        &state,
        &current_community_room(&state, community_id).await?,
        &target,
        false,
    )
    .await?;
    Ok(Json(
        serde_json::json!({ "message": "User demoted to listener successfully" }),
    ))
}

pub async fn community_kick_player(
    State(state): State<SharedState>,
    Path((community_id, user_address)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let (community_id, target) = community_and_claimed_target(&community_id, &user_address)?;
    kick_from_community_room(&state, community_id, &target).await?;
    Ok(Json(
        serde_json::json!({ "message": "User kicked from voice chat successfully" }),
    ))
}

/// Removes `target` from the community room: the LiveKit participant and the
/// presence row. The row is deleted even when the removal fails, and that
/// failure is returned; an absent participant is not a failure.
pub async fn kick_from_community_room(
    state: &CommsState,
    community_id: CommunityId,
    target: &str,
) -> Result<(), ApiError> {
    if let Some(room) = take_community_seat(state, community_id, target).await? {
        remove_media_participant(&eviction_room_service(state, &room)?, &room, target).await?;
    }
    Ok(())
}

pub(super) async fn take_community_seat(
    state: &CommsState,
    community_id: CommunityId,
    target: &str,
) -> Result<Option<String>, ApiError> {
    let mut tx = state.pool.begin().await?;
    sqlx::query("SELECT id FROM social.communities WHERE id=$1 FOR UPDATE")
        .bind(community_id)
        .execute(&mut *tx)
        .await?;
    let room: Option<String> = sqlx::query_scalar(
        "SELECT room_name FROM social.voice_rooms WHERE kind='community' AND logical_id=$1
         AND retired_at IS NULL AND NOT media_closed FOR UPDATE",
    )
    .bind(community_id)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(name) = &room {
        let legacy = name == &crate::rooms::community_voice_chat_room_name(&community_id);
        let current = crate::rooms::is_voice_media_room(name)
            && crate::rooms::community_id_from_room_name(name) == Some(community_id);
        if !legacy && !current {
            return Err(super::super::errors::conflict(
                "Community voice room does not match the community",
            ));
        }
        sqlx::query(
            "DELETE FROM social.community_voice_chat_users WHERE community_id=$1 AND address=$2",
        )
        .bind(community_id)
        .bind(target)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(room)
}

/// The room name was validated and captured with the removal of its SQL seat.
pub(super) fn eviction_room_service<'a>(
    state: &'a CommsState,
    room: &str,
) -> Result<super::super::livekit::RoomServiceClient<'a>, ApiError> {
    if crate::rooms::is_voice_media_room(room) {
        state.voice_room_service()
    } else if state.livekit.configured {
        Ok(state.room_service())
    } else {
        Err(service_unavailable("Legacy room provider unavailable"))
    }
}

pub(super) async fn remove_media_participant(
    service: &super::super::livekit::RoomServiceClient<'_>,
    room: &str,
    target: &str,
) -> Result<(), ApiError> {
    service.remove_participant(room, target).await.map_err(|error| {
        tracing::warn!(%error, %room, addr=%target, "failed to remove community voice participant");
        ApiError::internal(format!("livekit remove participant: {error}"))
    })
}

#[derive(Debug, Deserialize)]
pub struct MuteSpeakerBody {
    pub muted: bool,
}

pub async fn community_mute_speaker(
    State(state): State<SharedState>,
    Path((community_id, user_address)): Path<(String, String)>,
    Json(body): Json<MuteSpeakerBody>,
) -> Result<Json<Value>, ApiError> {
    state.voice_livekit()?;
    let (community_id, target) = community_and_claimed_target(&community_id, &user_address)?;
    merge_metadata(
        &state,
        &current_community_room(&state, community_id).await?,
        &target,
        patch(&[("muted", serde_json::json!(body.muted))]),
    )
    .await?;
    let action = if body.muted { "muted" } else { "unmuted" };
    Ok(Json(
        serde_json::json!({ "message": format!("User {action} successfully") }),
    ))
}

/// GET /users/{address}/community-voice-chat-status (service token); a failed
/// read answers not in a chat.
pub async fn check_user_community_status(
    State(state): State<SharedState>,
    Path(user_address): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let address =
        Address::parse(&user_address).map_err(|_| ApiError::bad_request("Invalid address"))?;
    let is_in = state
        .voice_db
        .is_user_in_any_community_voice_chat(&address)
        .await
        .unwrap_or_else(|error| {
            status_read_failed("user_status", &error);
            false
        });
    Ok(Json(
        serde_json::json!({ "userAddress": address.as_str(), "isInCommunityVoiceChat": is_in }),
    ))
}
