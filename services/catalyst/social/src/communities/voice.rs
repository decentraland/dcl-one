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
use futures::StreamExt;
use sqlx::PgPool;
use std::sync::Arc;

use crate::comms::gatekeeper::voice::RoleChange;
use crate::rpc::db::{Db, DbError};
use crate::{Address, CommunityId, CommunityStanding};

use super::dto::{ActiveCommunityVoiceChat, ActiveVoiceChatsData};
use super::http::{CommError, EnvelopeData};
use super::places::{destinations_of, positions_and_worlds};
use super::standing::load_standing_from_database;
use super::{SharedState, VoiceEviction, queries, signed_path};

/// Steps of one community change that run at a time.
const STEPS: usize = 4;

/// The waits before each repeat of what a live call did not follow.
const REPEATS: [std::time::Duration; 3] = [
    std::time::Duration::from_secs(2),
    std::time::Duration::from_secs(10),
    std::time::Duration::from_secs(30),
];

/// Closed communities whose calls are being ended. One more is left to the expiry job.
static ENDING: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(64);

/// Community changes that wait for a repeat. One more has none.
static REPEATING: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(64);

/// Each of these runs after its change is committed. A failure is logged and
/// repeated, and never fails the community request.
impl super::State {
    /// A leave or kick takes the seat in a private community. Anyone may
    /// listen to a public one, so there a moderator stops moderating and speaking.
    pub(super) async fn call_follows_exit(&self, community: CommunityId, wallet: &Address) {
        if let Some(call) = self.live_call(community) {
            let left = call.follow(Step::Exit(wallet.clone()), false).await;
            call.repeat(left);
        }
    }

    /// A banned wallet has no seat, in a public community either.
    pub(super) async fn call_follows_ban(&self, community: CommunityId, wallet: &Address) {
        if let Some(call) = self.live_call(community)
            && call.may_have_seats().await
        {
            let left = call.follow(Step::Removal(wallet.to_string()), false).await;
            call.repeat(left);
        }
    }

    /// Owners and moderators keep a call open and have its controls.
    pub(super) async fn call_follows_role(
        &self,
        community: CommunityId,
        wallet: &Address,
        role: &str,
    ) {
        if let Some(call) = self.live_call(community) {
            let left = call.show_role(wallet.clone(), role.to_owned(), false).await;
            call.repeat(left.into_iter().collect());
        }
    }

    /// A community that becomes private keeps only its members in the call.
    pub(super) async fn call_follows_privacy(&self, community: CommunityId) {
        if let Some(call) = self.live_call(community) {
            let left = call.follow(Step::Guests, false).await;
            call.repeat(left);
        }
    }

    /// Ends the call of a closed community in a task of its own. The voice
    /// expiry job ends a call this one misses.
    pub(super) fn end_call(&self, community: CommunityId) {
        let Some(voice) = self.voice.get().cloned() else {
            return;
        };
        let Ok(slot) = ENDING.try_acquire() else {
            tracing::warn!(%community, "too many calls are ending, this one is left to the expiry job");
            return;
        };
        crate::shared::task::spawn(async move {
            let _slot = slot;
            if let Err(error) = voice.end_call(community).await {
                tracing::warn!(error, %community, "failed to end the voice call of a closed community");
            }
        });
    }

    fn live_call(&self, community: CommunityId) -> Option<LiveCall> {
        Some(LiveCall {
            voice: self.voice.get()?.clone(),
            pool: self.pool.clone(),
            community,
        })
    }
}

/// What a call still has to follow of a community change. A step that fails is
/// repeated, and then decides on what is stored by that time.
#[derive(Debug)]
enum Step {
    /// The wallet leaves the call if it may not be in it, or its seat gets its stored role.
    Exit(Address),
    /// The seat gets the stored role. `restate`: the participant may still show a moderator.
    Role { wallet: Address, restate: bool },
    /// The wallet leaves the call.
    Removal(String),
    /// Who is no member of a private community leaves the call.
    Guests,
}

/// Whether a wallet may be in the call, by the rule a join follows.
enum Place {
    /// The community is closed, and its call ends.
    Closed,
    Out,
    In(String),
}

/// A community's voice call, which may have nobody in it.
struct LiveCall {
    voice: Arc<dyn VoiceEviction>,
    pool: PgPool,
    community: CommunityId,
}

impl LiveCall {
    /// Answers what is left to repeat.
    async fn follow(&self, step: Step, again: bool) -> Vec<Step> {
        let left = match step {
            Step::Exit(wallet) => self.exit(wallet).await,
            Step::Role { wallet, restate } => match self.stored_role(&wallet).await {
                Some(role) => self.show_role(wallet, role, restate).await,
                None => Some(Step::Role { wallet, restate }),
            },
            Step::Removal(wallet) => self.remove(wallet, again).await,
            Step::Guests => return self.remove_guests().await,
        };
        left.into_iter().collect()
    }

    async fn exit(&self, wallet: Address) -> Option<Step> {
        if !self.may_have_seats().await {
            return None;
        }
        match self.place(wallet.as_str()).await {
            Ok(Place::Closed) => None,
            Ok(Place::Out) => self.remove(wallet.to_string(), false).await,
            Ok(Place::In(role)) => self.show_role(wallet, role, false).await,
            Err(error) => {
                tracing::warn!(%error, community = %self.community, %wallet, "lookup for a voice call exit failed");
                Some(Step::Exit(wallet))
            }
        }
    }

    /// Two changes can get here out of order, so what a seat was set to is
    /// compared with the stored role again.
    async fn show_role(
        &self,
        wallet: Address,
        mut role: String,
        mut restate: bool,
    ) -> Option<Step> {
        loop {
            let change = self
                .voice
                .set_role(self.community, wallet.as_str(), &role, restate)
                .await;
            restate |=
                CommunityStanding::from_rows(false, Some(&role)) >= CommunityStanding::Moderator;
            let failed = match change {
                Ok(RoleChange::NoSeat) => return None,
                Ok(RoleChange::Shown) => None,
                Ok(RoleChange::Unconfirmed(error)) => {
                    restate = true;
                    Some(error)
                }
                Err(error) => Some(error),
            };
            if let Some(error) = &failed {
                tracing::warn!(error, community = %self.community, %wallet, role, "the voice call did not follow a role change");
            }
            let stored = self.stored_role(&wallet).await;
            match stored {
                Some(stored) if stored != role => role = stored,
                Some(_) if failed.is_none() => return None,
                _ => return Some(Step::Role { wallet, restate }),
            }
        }
    }

    /// `None` when the lookup failed.
    async fn stored_role(&self, wallet: &Address) -> Option<String> {
        load_standing_from_database(&self.pool, self.community, wallet)
            .await
            .inspect_err(|error| {
                tracing::warn!(%error, community = %self.community, %wallet, "role lookup for the voice call failed")
            })
            .ok()
            .map(|standing| standing.stored_role_or_none().to_owned())
    }

    async fn place(&self, wallet: &str) -> Result<Place, DbError> {
        let community = self.community.as_uuid();
        let gate = Db::new(self.pool.clone())
            .community_voice_gate(community, wallet, wallet)
            .await?;
        Ok(match gate.community {
            Some(community) if !community.suspended => match gate.a.role {
                _ if gate.a.banned => Place::Out,
                None if community.private => Place::Out,
                role => Place::In(role.unwrap_or_else(|| "none".into())),
            },
            _ => Place::Closed,
        })
    }

    async fn remove(&self, wallet: String, again: bool) -> Option<Step> {
        let community = self.community;
        let removal = async {
            if again {
                if self.voice.evict_again(community, &wallet).await? {
                    return Ok(());
                }
                // Its seat was never deleted, or it was let in again.
                let place = self.place(&wallet).await;
                if !matches!(place.map_err(|e| e.to_string())?, Place::Out) {
                    return Ok(());
                }
            }
            self.voice.evict(community, &wallet).await?;
            tracing::info!(%community, wallet, "removed a wallet from the voice call");
            Ok::<(), String>(())
        };
        let error = removal.await.err()?;
        tracing::warn!(error, %community, wallet, again, "failed to remove a wallet from the voice call");
        Some(Step::Removal(wallet))
    }

    async fn remove_guests(&self) -> Vec<Step> {
        let guests = async {
            let seats = self.voice.seats(self.community).await?;
            if seats.is_empty() {
                return Ok(Vec::new());
            }
            sqlx::query_scalar(
                "SELECT seat FROM unnest($2::text[]) AS seat \
                 WHERE EXISTS (SELECT 1 FROM social.communities c WHERE c.id = $1 AND c.private) \
                   AND NOT EXISTS (SELECT 1 FROM social.community_members m \
                                    WHERE m.community_id = $1 AND m.member_address = seat)",
            )
            .bind(self.community)
            .bind(&seats)
            .fetch_all(&self.pool)
            .await
            .map_err(|error| error.to_string())
        };
        let guests: Vec<String> = match guests.await {
            Ok(guests) => guests,
            Err(error) => {
                tracing::warn!(error, community = %self.community, "guest lookup for the voice call failed");
                return vec![Step::Guests];
            }
        };
        futures::stream::iter(guests)
            .map(|wallet| self.remove(wallet, false))
            .buffer_unordered(STEPS)
            .filter_map(std::future::ready)
            .collect()
            .await
    }

    /// False when nobody has a seat, so the change asks LiveKit nothing. A
    /// failed lookup is no proof of that.
    async fn may_have_seats(&self) -> bool {
        match self.voice.seats(self.community).await {
            Ok(seats) => !seats.is_empty(),
            Err(error) => {
                tracing::warn!(error, community = %self.community, "seat lookup for the voice call failed");
                true
            }
        }
    }

    /// Repeats the failed steps of one community change in a task of its own. A
    /// process that stops loses them.
    fn repeat(self, mut left: Vec<Step>) {
        if left.is_empty() {
            return;
        }
        let community = self.community;
        let Ok(slot) = REPEATING.try_acquire() else {
            tracing::warn!(%community, ?left, "too many changes wait, these are not repeated");
            return;
        };
        crate::shared::task::spawn(async move {
            let _slot = slot;
            for wait in REPEATS {
                tokio::time::sleep(wait).await;
                left = futures::stream::iter(left)
                    .map(|step| self.follow(step, true))
                    .buffer_unordered(STEPS)
                    .concat()
                    .await;
                if left.is_empty() {
                    return;
                }
            }
            tracing::warn!(%community, ?left, "the voice call did not follow a community change");
        });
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    use tokio::time::Instant;

    /// Fails the first repeats of each wallet and records when each came.
    struct Failing {
        failures: usize,
        repeats: Mutex<Vec<(String, u64)>>,
        start: Instant,
    }

    impl VoiceEviction for Failing {
        fn evict<'a>(
            &'a self,
            _: CommunityId,
            _: &'a str,
        ) -> futures::future::BoxFuture<'a, Result<(), String>> {
            Box::pin(async { unreachable!("a repeat reads the seat first") })
        }
        fn evict_again<'a>(
            &'a self,
            _: CommunityId,
            target: &'a str,
        ) -> futures::future::BoxFuture<'a, Result<bool, String>> {
            Box::pin(async move {
                let mut repeats = self.repeats.lock().unwrap();
                repeats.push((target.to_owned(), self.start.elapsed().as_secs()));
                let tries = repeats.iter().filter(|(w, _)| w == target).count();
                // the second wallet never fails
                if target == "0xb" || tries > self.failures {
                    return Ok(true);
                }
                Err("LiveKit does not answer".into())
            })
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_removal_is_repeated_until_it_works_and_at_most_three_times() {
        for (failures, expected) in [(0, vec![2]), (1, vec![2, 12]), (9, vec![2, 12, 42])] {
            let voice = Arc::new(Failing {
                failures,
                repeats: Mutex::default(),
                start: Instant::now(),
            });
            let call = LiveCall {
                voice: voice.clone(),
                pool: PgPool::connect_lazy("postgres://127.0.0.1:1/unused").unwrap(),
                community: CommunityId::new(),
            };
            call.repeat(["0xa", "0xb"].map(|w| Step::Removal(w.into())).into());
            tokio::time::sleep(std::time::Duration::from_secs(3600)).await;
            let repeats = voice.repeats.lock().unwrap();
            let of = |wallet| -> Vec<u64> {
                let own = repeats.iter().filter(|(w, _)| w == wallet);
                own.map(|(_, at)| *at).collect()
            };
            assert_eq!(of("0xa"), expected);
            assert_eq!(of("0xb"), [2], "who is out is not tried again");
        }
    }
}
