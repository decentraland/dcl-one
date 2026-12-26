//! `GET /v1/community-voice-chats/active`: the live community voice rooms
//! the signed caller may see, derived from `social.community_voice_chat_users`
//! (`queries::active_voice_for_user`). As upstream's
//! `getActiveCommunityVoiceChatsForUser` (`logic/community-voice/
//! community-voice.ts` at `b6b2cef`): a member's room carries no
//! `positions`/`worlds`; a non-member's carries those of the community's
//! places and is listed only when it has one. Also how a live call follows
//! its community: who may be in it, who moderates it and whether it goes on.

use axum::Json;
use axum::extract::{OriginalUri, State};
use axum::http::{HeaderMap, StatusCode};

use crate::{Address, CommunityId};
use futures::StreamExt;

use super::dto::{ActiveCommunityVoiceChat, ActiveVoiceChatsData};
use super::http::{CommError, EnvelopeData};
use super::places::{destinations_of, positions_and_worlds};
use super::standing::load_standing_from_database;
use super::write_support::EFFECT_SLOTS;
use super::{SharedState, queries, signed_path};

/// Guests removed at a time from the call of a community that becomes private.
const GUEST_REMOVALS: usize = 4;

/// Each of these runs after its change is committed. A failure is logged and
/// never fails the community request.
impl super::State {
    /// A leave or kick takes the seat in a private community. Anyone may
    /// listen to a public one, so there a moderator stops moderating and speaking.
    pub(super) async fn call_follows_exit(&self, community: CommunityId, wallet: &Address) {
        if self.voice.get().is_none() {
            return;
        }
        match queries::is_private(&self.pool, community).await {
            Ok(Some(true)) => self.remove_from_call(community, wallet.as_str()).await,
            Ok(Some(false)) => self.call_follows_role(community, wallet, "none").await,
            Ok(None) => {}
            Err(e) => {
                tracing::warn!(error = %e, %community, %wallet, "privacy lookup for the voice call failed; the seat stays")
            }
        }
    }

    /// A banned wallet has no seat, in a public community either.
    pub(super) async fn call_follows_ban(&self, community: CommunityId, wallet: &Address) {
        if !self.call_seats(community).await.is_empty() {
            self.remove_from_call(community, wallet.as_str()).await;
        }
    }

    /// Owners and moderators keep a call open and have its controls. Two
    /// changes can get here out of order, so what a seat was set to is compared
    /// with the stored role again.
    pub(super) async fn call_follows_role(
        &self,
        community: CommunityId,
        wallet: &Address,
        role: &str,
    ) {
        let Some(voice) = self.voice.get() else {
            return;
        };
        let (mut role, mut before) = (role.to_owned(), None);
        loop {
            match voice
                .set_role(community, wallet.as_str(), &role, before.as_deref())
                .await
            {
                Ok(true) => {}
                Ok(false) => return,
                Err(error) => {
                    tracing::warn!(error, %community, %wallet, role, "the voice call did not follow a role change");
                }
            }
            let stored = match load_standing_from_database(&self.pool, community, wallet).await {
                Ok(standing) => standing.stored_role_or_none().to_owned(),
                Err(error) => {
                    tracing::warn!(%error, %community, %wallet, "role lookup for the voice call failed");
                    return;
                }
            };
            if stored == role {
                return;
            }
            before = Some(std::mem::replace(&mut role, stored));
        }
    }

    /// A community that becomes private keeps only its members in the call.
    pub(super) async fn call_follows_privacy(&self, community: CommunityId) {
        let seats = self.call_seats(community).await;
        if seats.is_empty() {
            return;
        }
        let guests: Vec<String> = match sqlx::query_scalar(
            "SELECT seat FROM unnest($2::text[]) AS seat WHERE NOT EXISTS \
               (SELECT 1 FROM social.community_members m WHERE m.community_id = $1 AND m.member_address = seat)",
        )
        .bind(community)
        .bind(&seats)
        .fetch_all(&self.pool)
        .await
        {
            Ok(guests) => guests,
            Err(e) => {
                tracing::warn!(error = %e, %community, "member lookup for the voice call failed; its guests stay");
                return;
            }
        };
        futures::stream::iter(&guests)
            .for_each_concurrent(GUEST_REMOVALS, |guest| {
                self.remove_from_call(community, guest)
            })
            .await;
    }

    /// Ends the call of a closed community in a task of its own. The voice
    /// expiry job ends a call this one misses.
    pub(super) fn end_call(&self, community: CommunityId) {
        let (Some(voice), Ok(slot)) = (self.voice.get().cloned(), EFFECT_SLOTS.try_acquire())
        else {
            return;
        };
        crate::shared::task::spawn(async move {
            let _slot = slot;
            if let Err(error) = voice.end_call(community).await {
                tracing::warn!(error, %community, "failed to end the voice call of a closed community");
            }
        });
    }

    async fn call_seats(&self, community: CommunityId) -> Vec<String> {
        let Some(voice) = self.voice.get() else {
            return Vec::new();
        };
        voice.seats(community).await.unwrap_or_else(|error| {
            tracing::warn!(error, %community, "seat lookup for the voice call failed");
            Vec::new()
        })
    }

    async fn remove_from_call(&self, community: CommunityId, wallet: &str) {
        let Some(voice) = self.voice.get() else {
            tracing::warn!(%community, wallet, "no voice transport attached, the voice seat stays");
            return;
        };
        match voice.evict(community, wallet).await {
            Ok(()) => tracing::info!(%community, wallet, "removed a wallet from the voice call"),
            Err(error) => {
                tracing::warn!(error, %community, wallet, "failed to remove a wallet from the voice call")
            }
        }
    }
}

/// What a community voice STARTED update carries beyond the name (upstream
/// `startCommunityVoiceChat`): the positions and worlds of the community's
/// places and its thumbnail when one is stored. A failed lookup is none, as
/// upstream logs it and goes on.
pub(crate) async fn started_enrichment(
    state: &SharedState,
    id: CommunityId,
) -> (Vec<String>, Vec<String>, Option<String>) {
    let row: Result<(Vec<String>, Option<String>), _> = sqlx::query_as(
        "SELECT ARRAY(SELECT place_id FROM social.community_places WHERE community_id = $1 ORDER BY place_id), \
                (SELECT thumbnail_hash FROM social.community_thumbnails WHERE community_id = $1)",
    )
    .bind(id)
    .fetch_one(&state.pool)
    .await;
    let (place_ids, hash) = match row {
        Ok(row) => row,
        Err(e) => {
            tracing::warn!(error = %e, community_id = %id, "voice chat started: places lookup failed");
            return (Vec::new(), Vec::new(), None);
        }
    };
    let image = hash.map(|hash| state.versioned_thumbnail_url(id, Some(&hash)));
    let (positions, worlds) = match destinations_of(state, place_ids.iter().map(String::as_str))
        .await
    {
        Ok(destinations) => positions_and_worlds(&destinations),
        Err(e) => {
            tracing::warn!(error = %e, community_id = %id, "voice chat started: destinations lookup failed");
            (Vec::new(), Vec::new())
        }
    };
    (positions, worlds, image)
}

pub async fn get_active_voice_chats(
    State(state): State<SharedState>,
    headers: HeaderMap,
    original: OriginalUri,
) -> Result<Json<EnvelopeData<ActiveVoiceChatsData>>, CommError> {
    let signer = state
        .require_signer(
            &headers,
            "get",
            &signed_path(&original, "/v1/community-voice-chats/active"),
        )
        .await?;
    let stats = crate::comms::gatekeeper::voice::db::VoiceDb::new(
        state.pool.clone(),
        state.voice_presence_config(),
    )
    .all_active_community_voice_chats()
    .await
    .unwrap_or_else(|error| {
        // The companion voice component catches its SQL failures and returns
        // an empty provider result before Social reads any community rows.
        tracing::warn!(%error,"active voice: comms status SQL unavailable");
        Vec::new()
    });
    if stats.is_empty() {
        return Ok(Json(EnvelopeData {
            data: ActiveVoiceChatsData {
                active_chats: Vec::new(),
                total: 0,
            },
        }));
    }
    let rows = queries::active_voice_for_user(&state.pool, &signer, &stats)
        .await
        .map_err(|error| {
            CommError::MessageOnly(
                StatusCode::INTERNAL_SERVER_ERROR,
                super::http::database_message(&error),
            )
        })?;
    let ids: Vec<uuid::Uuid> = rows.iter().map(|row| row.community_id).collect();
    let nonmembers: Vec<uuid::Uuid> = rows
        .iter()
        .filter(|row| !row.is_member)
        .map(|row| row.community_id)
        .collect();
    let (thumbnails, places) = tokio::join!(
        queries::voice_thumbnail_hashes(&state.pool, &ids),
        queries::voice_place_ids(&state.pool, &nonmembers)
    );
    let thumbnails = thumbnails.unwrap_or_else(|error| {
        tracing::warn!(%error,"active voice thumbnails lookup failed");
        Default::default()
    });
    let places = places.unwrap_or_else(|error| {
        tracing::warn!(%error,"active voice places lookup failed");
        Default::default()
    });
    let mut active: Vec<ActiveCommunityVoiceChat> = Vec::with_capacity(rows.len());
    for r in rows {
        let (positions, worlds) = if r.is_member {
            (Vec::new(), Vec::new())
        } else {
            // upstream `getPlacesWithPositionsAndWorlds`: a failed lookup is
            // no places
            let ids = places.get(&r.community_id).cloned().unwrap_or_default();
            match destinations_of(&state, ids.iter().map(String::as_str)).await {
                Ok(destinations) => positions_and_worlds(&destinations),
                Err(e) => {
                    tracing::warn!(error = %e, community_id = %r.community_id, "active voice chat: destinations lookup failed");
                    (Vec::new(), Vec::new())
                }
            }
        };
        if !r.is_member && positions.is_empty() && worlds.is_empty() {
            continue;
        }
        let community_image = if let Some(hash) = thumbnails.get(&r.community_id) {
            match state.storage.exist(hash).await {
                Ok(true) => {
                    Some(state.versioned_thumbnail_url(
                        CommunityId::from_uuid(r.community_id),
                        Some(hash),
                    ))
                }
                Ok(false) => None,
                Err(error) => {
                    tracing::warn!(%error,community_id=%r.community_id,"active voice thumbnail existence lookup failed");
                    None
                }
            }
        } else {
            None
        };
        active.push(ActiveCommunityVoiceChat {
            community_image,
            community_id: r.community_id,
            community_name: r.community_name,
            is_member: r.is_member,
            positions,
            worlds,
            participant_count: r.participant_count,
            moderator_count: r.moderator_count,
        });
    }
    let total = active.len();
    Ok(Json(EnvelopeData {
        data: ActiveVoiceChatsData {
            active_chats: active,
            total,
        },
    }))
}
