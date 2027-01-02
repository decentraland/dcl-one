//! A live community call follows who belongs to the community, who moderates it, its privacy and
//! its closing, through the gatekeeper's own voice room over a fake LiveKit server.
use super::*;
use crate::comms::gatekeeper::{self, CommsState};
use crate::comms::interfaces::test_support::{StubDirectory, StubPolicy, StubScenes};
use crate::communities::fed::{CommunityBan, CommunityLeave, CommunityRoleUpdate, CommunityUpdate};
use crate::fed::{TypedMessage, domains, test_support::sign};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

/// Every room call the LiveKit server got: its method and body.
type RoomCalls = Arc<std::sync::Mutex<Vec<(String, Value)>>>;

struct Media {
    calls: RoomCalls,
    /// Set, the server does not say who a participant is.
    unreadable: Arc<AtomicBool>,
    /// The server refuses this many removals.
    refusals: Arc<AtomicUsize>,
    /// And this many updates of a participant.
    refused_updates: Arc<AtomicUsize>,
    gatekeeper: Arc<CommsState>,
    server: tokio::task::JoinHandle<()>,
}

impl Media {
    /// Attaches a gatekeeper whose LiveKit server accepts every change. Each
    /// participant there is a speaker with a name.
    async fn attach(rig: &Rig) -> Self {
        let calls = RoomCalls::default();
        let unreadable = Arc::new(AtomicBool::new(false));
        let refusals = Arc::new(AtomicUsize::new(0));
        let refused_updates = Arc::new(AtomicUsize::new(0));
        let (recorded, refuses) = (calls.clone(), unreadable.clone());
        let left = (refusals.clone(), refused_updates.clone());
        let router = axum::Router::new().route(
            "/twirp/livekit.RoomService/{method}",
            axum::routing::post(
                move |axum::extract::Path(method): axum::extract::Path<String>,
                      axum::Json(body): axum::Json<Value>| async move {
                    let read = method == "GetParticipant";
                    let known = json!({"identity": body["identity"], "metadata": r#"{"name":"kept","isSpeaker":true}"#});
                    let left = match method.as_str() {
                        "RemoveParticipant" => Some(&left.0),
                        "UpdateParticipant" => Some(&left.1),
                        _ => None,
                    };
                    let one_less = |n: usize| n.checked_sub(1);
                    let refused = left.is_some_and(|left| {
                        left.try_update(Ordering::SeqCst, Ordering::SeqCst, one_less)
                            .is_ok()
                    });
                    recorded.lock().unwrap().push((method, body));
                    if refused || read && refuses.load(Ordering::SeqCst) {
                        return (StatusCode::SERVICE_UNAVAILABLE, axum::Json(json!({})));
                    }
                    (StatusCode::OK, axum::Json(if read { known } else { json!({}) }))
                },
            ),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut settings = gatekeeper::Settings::for_tests();
        settings.livekit.api_url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let gatekeeper = Arc::new(CommsState::new(
            rig.pool.clone(),
            crate::http::Outbound::for_tests(),
            settings,
            None,
            None,
            Arc::new(StubPolicy::default()),
            Arc::new(StubScenes::default()),
            Arc::new(crate::comms::presence::Presence::new()),
            Arc::new(StubDirectory::default()),
        ));
        rig.state.set_voice_eviction(gatekeeper.clone());
        Self {
            calls,
            unreadable,
            refusals,
            refused_updates,
            gatekeeper,
            server,
        }
    }

    /// The wallet's updates since the last look: its merged metadata, if any,
    /// and whether it may publish, if that changed.
    fn updates(&self, w: &Wallet) -> Vec<(Value, Option<bool>)> {
        let mut updates = Vec::new();
        self.calls.lock().unwrap().retain(|(method, body)| {
            let own = method == "UpdateParticipant" && body["identity"] == w.address.as_str();
            if own {
                let metadata = body["metadata"].as_str();
                updates.push((
                    metadata.map_or(Value::Null, |m| serde_json::from_str(m).unwrap()),
                    body["permission"]["canPublish"].as_bool(),
                ));
            }
            !own
        });
        updates
    }

    fn removed(&self) -> Vec<String> {
        let mut removed: Vec<_> = self
            .calls
            .lock()
            .unwrap()
            .iter()
            .filter(|(method, _)| method == "RemoveParticipant")
            .map(|(_, body)| body["identity"].as_str().unwrap().to_owned())
            .collect();
        removed.sort();
        removed
    }
}

impl Drop for Media {
    fn drop(&mut self) {
        self.server.abort();
    }
}

/// The seats of a call, each with whether it moderates.
async fn seats(rig: &Rig, id: CommunityId) -> std::collections::BTreeMap<String, bool> {
    sqlx::query_as::<_, (String, bool)>(
        "SELECT address, is_moderator FROM social.community_voice_chat_users WHERE community_id = $1",
    )
    .bind(id)
    .fetch_all(&rig.pool)
    .await
    .unwrap()
    .into_iter()
    .collect()
}

fn seated(expected: &[(&Wallet, bool)]) -> std::collections::BTreeMap<String, bool> {
    expected
        .iter()
        .map(|(w, moderates)| (w.address.to_string(), *moderates))
        .collect()
}

/// Waits for the work a request leaves in a task.
async fn eventually_seated(rig: &Rig, id: CommunityId, expected: &[(&Wallet, bool)]) {
    let expected = seated(expected);
    let waited = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        while seats(rig, id).await != expected {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await;
    if waited.is_err() {
        assert_eq!(seats(rig, id).await, expected);
    }
}

async fn member_request(rig: &Rig, method: &'static str, by: &Wallet, path: String) -> StatusCode {
    hit(&rig.app, Case::new(method, path).signed(by).await)
        .await
        .0
}

async fn assign(rig: &Rig, id: CommunityId, by: &Wallet, to: &Wallet, role: &str) -> StatusCode {
    let path = format!("/v1/communities/{id}/members/{}", to.address);
    let case = Case::new("patch", path).signed(by).await;
    hit(&rig.app, case.json(&json!({ "role": role }))).await.0
}

#[tokio::test]
async fn a_ban_takes_the_seat_in_a_public_or_private_call() {
    let _voice = VOICE_ROWS.lock().await;
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let media = Media::attach(&rig).await;
    for private in [false, true] {
        let (owner, banned) = (wallet(), wallet());
        let id = rig.community(&owner, private).await;
        rig.member(id, &banned, "member").await;
        let bans = format!("/v1/communities/{id}/members/{}/bans", banned.address);
        // nobody is in a call yet
        let before = media.removed();
        let status = member_request(&rig, "post", &owner, bans.clone()).await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        assert_eq!(media.removed(), before, "private={private}");

        rig.voice(id, &owner, "connected", true).await;
        rig.voice(id, &banned, "connected", false).await;
        let status = member_request(&rig, "post", &owner, bans).await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        assert_eq!(seats(&rig, id).await, seated(&[(&owner, true)]));
        assert!(media.removed().contains(&banned.address.to_string()));
    }
    rig.finish();
}

#[tokio::test]
async fn a_repeated_kick_takes_a_seat_that_is_still_there() {
    let _voice = VOICE_ROWS.lock().await;
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let media = Media::attach(&rig).await;
    let (owner, kicked) = (wallet(), wallet());
    let id = rig.community(&owner, true).await;
    rig.voice(id, &owner, "connected", true).await;
    // the member row is gone already, the seat is not
    rig.voice(id, &kicked, "connected", false).await;
    let path = format!("/v1/communities/{id}/members/{}", kicked.address);
    let status = member_request(&rig, "delete", &owner, path).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(seats(&rig, id).await, seated(&[(&owner, true)]));
    assert_eq!(media.removed(), [kicked.address.to_string()]);
    assert!(
        notified(&rig, &kicked, id).await.is_empty(),
        "a wallet that was no member hears nothing"
    );
    rig.finish();
}

async fn notified(rig: &Rig, w: &Wallet, id: CommunityId) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT type FROM social.notifications WHERE address = $1 AND metadata->>'communityId' = $2",
    )
    .bind(&w.address)
    .bind(id.to_string())
    .fetch_all(&rig.pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn a_call_is_moderated_by_the_current_owner_and_moderators() {
    let _voice = VOICE_ROWS.lock().await;
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let media = Media::attach(&rig).await;
    let (owner, member, heir) = (wallet(), wallet(), wallet());
    let id = rig.community(&owner, false).await;
    for w in [&member, &heir] {
        rig.member(id, w, "member").await;
        rig.voice(id, w, "connected", false).await;
    }
    rig.voice(id, &owner, "connected", true).await;
    rig.profile(&heir, "Heir", true).await;
    rig.name_owner(&heir, "Heir");
    let stamp = "SELECT webhook_version FROM social.community_voice_chat_users WHERE community_id = $1 AND address = $2";
    let stamp = async |w: &Wallet| {
        sqlx::query_scalar::<_, Uuid>(stamp)
            .bind(id)
            .bind(&w.address)
            .fetch_one(&rig.pool)
            .await
            .unwrap()
    };

    for (role, moderates) in [("moderator", true), ("member", false), ("moderator", true)] {
        let status = assign(&rig, id, &owner, &member, role).await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        assert_eq!(
            seats(&rig, id).await,
            seated(&[(&owner, true), (&member, moderates), (&heir, false)]),
            "{role}"
        );
        assert_eq!(media.updates(&member), [follows(role)]);
    }
    let before = stamp(&member).await;
    let status = assign(&rig, id, &owner, &member, "moderator").await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(
        stamp(&member).await,
        before,
        "the same role writes no seat, so a pending room event still matches it"
    );
    assert_eq!(media.updates(&member), [follows("moderator")]);

    let status = assign(&rig, id, &owner, &heir, "owner").await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(
        seats(&rig, id).await,
        seated(&[(&owner, true), (&member, true), (&heir, true)])
    );

    assert_eq!(media.updates(&heir), [follows("owner")]);
    assert_eq!(media.updates(&owner), [follows("moderator")]);

    // a public call stays open to a guest, who moderates it no longer
    let path = format!("/v1/communities/{id}/members/{}", member.address);
    let status = member_request(&rig, "delete", &heir, path).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(
        seats(&rig, id).await,
        seated(&[(&owner, true), (&member, false), (&heir, true)])
    );
    assert_eq!(media.updates(&member), [follows("none")]);
    assert!(media.removed().is_empty());
    rig.finish();
}

/// A participant shown with `role`: who does not moderate stops speaking.
fn follows(role: &str) -> (Value, Option<bool>) {
    if ["owner", "moderator"].contains(&role) {
        let shown = json!({"name": "kept", "isSpeaker": true, "role": role});
        return (shown, None);
    }
    let shown =
        json!({"name": "kept", "isSpeaker": false, "isRequestingToSpeak": false, "role": role});
    (shown, Some(false))
}

#[tokio::test]
async fn a_member_who_never_moderated_leaves_a_public_call_as_it_was() {
    let _voice = VOICE_ROWS.lock().await;
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let media = Media::attach(&rig).await;
    let (owner, member) = (wallet(), wallet());
    let id = rig.community(&owner, false).await;
    rig.member(id, &member, "member").await;
    rig.voice(id, &member, "connected", false).await;
    let path = format!("/v1/communities/{id}/members/{}", member.address);
    let status = member_request(&rig, "delete", &member, path).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(seats(&rig, id).await, seated(&[(&member, false)]));
    assert!(media.calls.lock().unwrap().is_empty());
    rig.finish();
}

#[tokio::test]
async fn a_demotion_ends_speaking_when_livekit_cannot_read_the_participant() {
    let _voice = VOICE_ROWS.lock().await;
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let media = Media::attach(&rig).await;
    let (owner, member) = (wallet(), wallet());
    let id = rig.community(&owner, false).await;
    rig.member(id, &member, "moderator").await;
    rig.voice(id, &member, "connected", true).await;
    media.unreadable.store(true, Ordering::SeqCst);
    let status = assign(&rig, id, &owner, &member, "member").await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(seats(&rig, id).await, seated(&[(&member, false)]));
    assert_eq!(media.updates(&member), [(Value::Null, Some(false))]);
    rig.finish();
}

#[tokio::test]
async fn a_late_role_change_leaves_the_seat_with_the_stored_role() {
    let _voice = VOICE_ROWS.lock().await;
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let media = Media::attach(&rig).await;
    let owner = wallet();
    let id = rig.community(&owner, false).await;
    for (stored, late) in [("member", "moderator"), ("moderator", "member")] {
        for unreadable in [false, true] {
            media.unreadable.store(unreadable, Ordering::SeqCst);
            let w = wallet();
            let moderates = stored == "moderator";
            rig.member(id, &w, stored).await;
            rig.voice(id, &w, "connected", moderates).await;
            rig.state.call_follows_role(id, &w.address, late).await;
            assert_eq!(
                seats(&rig, id).await[w.address.as_str()],
                moderates,
                "{stored}"
            );
            let updates = media.updates(&w);
            if !unreadable {
                assert_eq!(updates, [follows(late), follows(stored)]);
            }
        }
    }
    rig.finish();
}

#[tokio::test]
async fn a_community_that_becomes_private_keeps_only_its_members_in_the_call() {
    let _voice = VOICE_ROWS.lock().await;
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let media = Media::attach(&rig).await;
    let (owner, member, guest, other) = (wallet(), wallet(), wallet(), wallet());
    let id = rig.community(&owner, false).await;
    rig.member(id, &member, "member").await;
    rig.voice(id, &owner, "connected", true).await;
    for w in [&member, &guest, &other] {
        rig.voice(id, w, "connected", false).await;
    }
    for edit in ["privacy", "description"] {
        let value: &[u8] = if edit == "privacy" {
            b"private"
        } else {
            b"new"
        };
        let (body, ct) = multipart(&[(edit, value)]);
        let case = Case::new("put", format!("/v1/communities/{id}"));
        let (status, v) = hit(&rig.app, case.signed(&owner).await.body(body, &ct)).await;
        assert_eq!(status, StatusCode::OK, "{v}");
        eventually_seated(&rig, id, &[(&owner, true), (&member, false)]).await;
    }
    let mut guests = [guest.address.to_string(), other.address.to_string()];
    guests.sort();
    // the LiveKit call follows the seat's removal
    let removed = async {
        while media.removed() != guests {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    };
    tokio::time::timeout(std::time::Duration::from_secs(10), removed)
        .await
        .expect("both guests leave the room");
    rig.finish();
}

#[tokio::test]
async fn guests_leave_a_call_when_the_request_that_makes_it_private_ends_early() {
    let _voice = VOICE_ROWS.lock().await;
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let _media = Media::attach(&rig).await;
    let (owner, guest) = (wallet(), wallet());
    let id = rig.community(&owner, false).await;
    rig.voice(id, &owner, "connected", true).await;
    rig.voice(id, &guest, "connected", false).await;
    // the edit waits for the row until the test lets it go
    let mut held = rig.pool.begin().await.unwrap();
    let holder: i32 = sqlx::query_scalar(
        "SELECT pg_backend_pid() FROM social.communities WHERE id = $1 FOR UPDATE",
    )
    .bind(id)
    .fetch_one(&mut *held)
    .await
    .unwrap();
    let (body, ct) = multipart(&[("privacy", b"private")]);
    let case = Case::new("put", format!("/v1/communities/{id}"));
    let case = case.signed(&owner).await.body(body, &ct);
    let app = rig.app.clone();
    let request = tokio::spawn(async move { hit(&app, case).await });
    assert!(crate::shared::test_wait::until(async || blocked_by(&rig.pool, holder).await).await);
    request.abort();
    assert!(request.await.unwrap_err().is_cancelled());
    held.rollback().await.unwrap();
    eventually_seated(&rig, id, &[(&owner, true)]).await;
    rig.finish();
}

/// The community is gone for a repeat of the request, so its members are told
/// although the request that deleted it ended early.
#[tokio::test]
async fn members_learn_of_a_deletion_whose_request_ends_early() {
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let (owner, member) = (wallet(), wallet());
    let id = rig.community(&owner, false).await;
    rig.member(id, &member, "member").await;
    let mut held = rig.pool.begin().await.unwrap();
    let holder: i32 = sqlx::query_scalar(
        "SELECT pg_backend_pid() FROM social.communities WHERE id = $1 FOR UPDATE",
    )
    .bind(id)
    .fetch_one(&mut *held)
    .await
    .unwrap();
    let case = Case::new("delete", format!("/v1/communities/{id}"))
        .signed(&owner)
        .await;
    {
        let mut request = Box::pin(hit(&rig.app, case));
        tokio::select! {
            answer = &mut request => panic!("answered while the row was held: {answer:?}"),
            waits = crate::shared::test_wait::until(async || blocked_by(&rig.pool, holder).await) => assert!(waits),
        }
    }
    held.rollback().await.unwrap();
    let told = crate::shared::test_wait::until(async || {
        notified(&rig, &member, id).await == ["community_deleted"]
    });
    assert!(told.await, "the member hears of the deletion");
    rig.finish();
}

/// The post is stored although the request that sent it ended early, and so are its notices.
#[tokio::test]
async fn members_learn_of_a_post_whose_request_ends_early() {
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let (owner, member) = (wallet(), wallet());
    let id = rig.community(&owner, false).await;
    rig.member(id, &member, "member").await;
    // The stored post waits for its community's row.
    let mut held = rig.pool.begin().await.unwrap();
    let holder: i32 = sqlx::query_scalar(
        "SELECT pg_backend_pid() FROM social.communities WHERE id = $1 FOR UPDATE",
    )
    .bind(id)
    .fetch_one(&mut *held)
    .await
    .unwrap();
    let case = Case::new("post", format!("/v1/communities/{id}/posts"))
        .signed(&owner)
        .await
        .json(&json!({ "content": "hello" }));
    {
        let mut request = Box::pin(hit(&rig.app, case));
        tokio::select! {
            answer = &mut request => panic!("answered while the row was held: {answer:?}"),
            waits = crate::shared::test_wait::until(async || blocked_by(&rig.pool, holder).await) => assert!(waits),
        }
    }
    held.rollback().await.unwrap();
    let told = crate::shared::test_wait::until(async || {
        notified(&rig, &member, id).await == ["community_post_added"]
    });
    assert!(told.await, "the member hears of the post");
    rig.finish();
}

/// Whether a session waits for a lock of `holder`.
async fn blocked_by(pool: &sqlx::PgPool, holder: i32) -> bool {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)))",
    )
    .bind(holder)
    .fetch_one(pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn a_removal_that_livekit_refuses_is_repeated_after_the_answer() {
    let _voice = VOICE_ROWS.lock().await;
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let media = Media::attach(&rig).await;
    let (owner, banned) = (wallet(), wallet());
    let id = rig.community(&owner, false).await;
    rig.voice(id, &owner, "connected", true).await;
    rig.voice(id, &banned, "connected", false).await;
    media.refusals.store(1, Ordering::SeqCst);
    let bans = format!("/v1/communities/{id}/members/{}/bans", banned.address);
    let status = member_request(&rig, "post", &owner, bans).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(media.removed(), [banned.address.to_string()]);
    let twice = [banned.address.to_string(), banned.address.to_string()];
    assert!(crate::shared::test_wait::until(async || media.removed() == twice).await);
    rig.finish();
}

#[tokio::test]
async fn a_repeated_removal_leaves_a_wallet_that_has_a_seat_again() {
    use super::super::VoiceEviction;
    let _voice = VOICE_ROWS.lock().await;
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let media = Media::attach(&rig).await;
    let (owner, out, back) = (wallet(), wallet(), wallet());
    let id = rig.community(&owner, false).await;
    rig.voice(id, &owner, "connected", true).await;
    for w in [&out, &back] {
        rig.voice(id, w, "connected", false).await;
    }
    media.refusals.store(2, Ordering::SeqCst);
    for w in [&out, &back] {
        let refused = media.gatekeeper.evict(id, w.address.as_str()).await;
        assert!(refused.is_err());
    }
    assert_eq!(seats(&rig, id).await, seated(&[(&owner, true)]));
    rig.voice(id, &back, "not_connected", false).await;
    let first = std::mem::take(&mut *media.calls.lock().unwrap()).swap_remove(0);
    for (w, gone) in [(&out, true), (&back, false)] {
        let repeated = media.gatekeeper.evict_again(id, w.address.as_str()).await;
        assert_eq!(repeated, Ok(gone));
    }
    assert_eq!(first.1["identity"], out.address.as_str());
    assert_eq!(*media.calls.lock().unwrap(), [first], "from the same room");
    // without a seat left, the next call may have the same room
    sqlx::query("DELETE FROM social.community_voice_chat_users WHERE community_id = $1")
        .bind(id)
        .execute(&rig.pool)
        .await
        .unwrap();
    let repeated = media.gatekeeper.evict_again(id, out.address.as_str()).await;
    assert_eq!(repeated, Ok(true));
    let calls = media.calls.lock().unwrap();
    assert_eq!((calls.len(), &calls[1]), (2, &calls[0]));
    rig.finish();
}

/// The first write of `event` to the wallet's seat fails. A sequence keeps its
/// count when the write it counts is undone.
async fn seat_write_fails_once(rig: &Rig, w: &Wallet, event: &str) {
    let name = format!("social.once_{}", Uuid::new_v4().simple());
    let sql = format!(
        "CREATE SEQUENCE {name}_n; \
         CREATE FUNCTION {name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN \
           IF nextval('{name}_n') = 1 THEN RAISE EXCEPTION 'the database fails once'; END IF; \
           RETURN COALESCE(NEW, OLD); END $$; \
         CREATE TRIGGER once_{} BEFORE {event} ON social.community_voice_chat_users FOR EACH ROW \
           WHEN (OLD.address = '{}') EXECUTE FUNCTION {name}()",
        Uuid::new_v4().simple(),
        w.address
    );
    sqlx::raw_sql(sqlx::AssertSqlSafe(sql))
        .execute(&rig.pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn a_removal_that_fails_in_the_database_runs_again_for_who_is_still_out() {
    let _voice = VOICE_ROWS.lock().await;
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let media = Media::attach(&rig).await;
    let (owner, banned, back) = (wallet(), wallet(), wallet());
    let id = rig.community(&owner, false).await;
    rig.voice(id, &owner, "connected", true).await;
    for w in [&back, &banned] {
        rig.voice(id, w, "connected", false).await;
        seat_write_fails_once(&rig, w, "DELETE").await;
    }
    // no ban of this wallet is stored any more when its removal runs again
    rig.state.call_follows_ban(id, &back.address).await;
    let bans = format!("/v1/communities/{id}/members/{}/bans", banned.address);
    let status = member_request(&rig, "post", &owner, bans).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let all = seated(&[(&owner, true), (&back, false), (&banned, false)]);
    assert_eq!(seats(&rig, id).await, all);
    assert!(media.removed().is_empty());
    eventually_seated(&rig, id, &[(&owner, true), (&back, false)]).await;
    let out = [banned.address.to_string()];
    assert!(crate::shared::test_wait::until(async || media.removed() == out).await);
    rig.finish();
}

#[tokio::test]
async fn a_role_change_that_fails_is_repeated_after_the_answer() {
    let _voice = VOICE_ROWS.lock().await;
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let media = Media::attach(&rig).await;
    let (owner, refused, unwritten) = (wallet(), wallet(), wallet());
    let id = rig.community(&owner, false).await;
    for w in [&refused, &unwritten] {
        rig.member(id, w, "moderator").await;
        rig.voice(id, w, "connected", true).await;
    }
    seat_write_fails_once(&rig, &unwritten, "UPDATE").await;
    // the update and the one without metadata that takes its place
    media.refused_updates.store(2, Ordering::SeqCst);
    for (w, updates, moderates) in [(&refused, 2, false), (&unwritten, 0, true)] {
        let status = assign(&rig, id, &owner, w, "member").await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        assert_eq!(seats(&rig, id).await[w.address.as_str()], moderates);
        assert_eq!(media.updates(w).len(), updates);
    }
    for w in [&refused, &unwritten] {
        let mut updates = Vec::new();
        let shown = crate::shared::test_wait::until(async || {
            updates.extend(media.updates(w));
            !updates.is_empty()
        });
        assert!(shown.await);
        assert_eq!(updates, [follows("member")]);
    }
    let members = seated(&[(&refused, false), (&unwritten, false)]);
    assert_eq!(seats(&rig, id).await, members);
    rig.finish();
}

/// The first look at each community's seats fails.
struct LateSeats {
    seats: Vec<String>,
    looked: std::sync::Mutex<std::collections::HashSet<CommunityId>>,
    removed: std::sync::Mutex<Vec<(CommunityId, String)>>,
}

impl super::super::VoiceEviction for LateSeats {
    fn evict<'a>(
        &'a self,
        community: CommunityId,
        target: &'a str,
    ) -> futures::future::BoxFuture<'a, Result<(), String>> {
        let removal = (community, target.to_owned());
        self.removed.lock().unwrap().push(removal);
        Box::pin(async { Ok(()) })
    }
    fn seats(
        &self,
        community: CommunityId,
    ) -> futures::future::BoxFuture<'_, Result<Vec<String>, String>> {
        let first = self.looked.lock().unwrap().insert(community);
        let seats = self.seats.clone();
        Box::pin(async move { (!first).then_some(seats).ok_or("no answer".into()) })
    }
}

#[tokio::test]
async fn guests_leave_a_call_that_is_still_private_when_its_seats_are_read_late() {
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let (owner, guest) = (wallet(), wallet());
    let public = rig.community(&owner, false).await;
    let private = rig.community(&owner, true).await;
    let voice = Arc::new(LateSeats {
        seats: vec![owner.address.to_string(), guest.address.to_string()],
        looked: Default::default(),
        removed: Default::default(),
    });
    rig.state.set_voice_eviction(voice.clone());
    for id in [public, private] {
        rig.state.call_follows_privacy(id).await;
    }
    assert!(voice.removed.lock().unwrap().is_empty());
    let left = [(private, guest.address.to_string())];
    let removed =
        crate::shared::test_wait::until(async || !voice.removed.lock().unwrap().is_empty());
    assert!(removed.await);
    assert_eq!(*voice.removed.lock().unwrap(), left);
    rig.finish();
}

#[tokio::test]
async fn an_exit_leaves_a_wallet_that_belongs_to_the_community_with_its_role() {
    let _voice = VOICE_ROWS.lock().await;
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let media = Media::attach(&rig).await;
    let (owner, back) = (wallet(), wallet());
    let id = rig.community(&owner, true).await;
    rig.member(id, &back, "member").await;
    // it moderated before it left and came back
    for w in [&owner, &back] {
        rig.voice(id, w, "connected", true).await;
        rig.state.call_follows_exit(id, &w.address).await;
    }
    let expected = seated(&[(&owner, true), (&back, false)]);
    assert_eq!(seats(&rig, id).await, expected);
    assert_eq!(media.updates(&owner), [follows("owner")]);
    assert_eq!(media.updates(&back), [follows("member")]);
    assert!(media.removed().is_empty());
    rig.finish();
}

#[tokio::test]
async fn closing_a_community_ends_its_call() {
    let _voice = VOICE_ROWS.lock().await;
    let Some(rig) = Rig::new(admin_settings(None)).await else {
        return;
    };
    let _media = Media::attach(&rig).await;
    for suspended in [false, true] {
        let (owner, member) = (wallet(), wallet());
        let id = rig.community(&owner, false).await;
        rig.member(id, &member, "member").await;
        rig.voice(id, &owner, "connected", true).await;
        rig.voice(id, &member, "connected", false).await;
        let status = if suspended {
            let path = format!("/v1/admin/communities/{id}/suspend");
            hit(&rig.app, Case::new("post", path).bearer(ADMIN_TOKEN))
                .await
                .0
        } else {
            member_request(&rig, "delete", &owner, format!("/v1/communities/{id}")).await
        };
        assert!(status.is_success(), "{status}");
        eventually_seated(&rig, id, &[]).await;
    }
    rig.finish();
}

/// Only `live` has a call. Reports each removal and holds it until the test lets it go.
struct HeldVoice {
    live: CommunityId,
    reached: tokio::sync::Semaphore,
    release: tokio::sync::Semaphore,
    removed: tokio::sync::Semaphore,
}

impl HeldVoice {
    fn new(live: CommunityId) -> Self {
        let none = || tokio::sync::Semaphore::new(0);
        Self {
            live,
            reached: none(),
            release: none(),
            removed: none(),
        }
    }
}

impl super::super::VoiceEviction for HeldVoice {
    fn evict<'a>(
        &'a self,
        _: CommunityId,
        _: &'a str,
    ) -> futures::future::BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            self.reached.add_permits(1);
            self.release.acquire().await.unwrap().forget();
            self.removed.add_permits(1);
            Ok(())
        })
    }
    fn seats(
        &self,
        community: CommunityId,
    ) -> futures::future::BoxFuture<'_, Result<Vec<String>, String>> {
        let seats = (community == self.live).then(|| wallet().address.to_string());
        Box::pin(async { Ok(seats.into_iter().collect()) })
    }
}

#[tokio::test]
async fn a_kick_whose_request_ends_early_still_tells_the_member() {
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let (owner, kicked) = (wallet(), wallet());
    let id = rig.community(&owner, true).await;
    let voice = Arc::new(HeldVoice::new(id));
    rig.state.set_voice_eviction(voice.clone());
    rig.member(id, &kicked, "member").await;
    let path = format!("/v1/communities/{id}/members/{}", kicked.address);
    let case = Case::new("delete", path).signed(&owner).await;
    let app = rig.app.clone();
    let request = tokio::spawn(async move { hit(&app, case).await });
    let wait = std::time::Duration::from_secs(10);
    tokio::time::timeout(wait, voice.reached.acquire())
        .await
        .expect("the kick reaches the call")
        .unwrap()
        .forget();
    request.abort();
    assert!(request.await.unwrap_err().is_cancelled());
    assert!(notified(&rig, &kicked, id).await.is_empty());
    voice.release.add_permits(1);
    let told = async {
        while notified(&rig, &kicked, id).await != ["community_member_removed"] {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    };
    tokio::time::timeout(wait, told)
        .await
        .expect("the notice follows the removal");
    rig.finish();
}

#[tokio::test]
async fn a_leave_waits_for_no_other_communitys_call() {
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let (owner, member) = (wallet(), wallet());
    let (live, quiet) = (
        rig.community(&owner, true).await,
        rig.community(&owner, true).await,
    );
    rig.member(quiet, &member, "member").await;
    let voice = Arc::new(HeldVoice::new(live));
    rig.state.set_voice_eviction(voice.clone());
    let wait = std::time::Duration::from_secs(30);
    let mut held = tokio::task::JoinSet::new();
    for _ in 0..80 {
        let path = format!("/v1/communities/{live}/members/{}", wallet().address);
        let (app, case) = (
            rig.app.clone(),
            Case::new("delete", path).signed(&owner).await,
        );
        held.spawn(async move { hit(&app, case).await });
    }
    tokio::time::timeout(wait, voice.reached.acquire_many(80))
        .await
        .expect("every kick reaches the call")
        .unwrap()
        .forget();
    let path = format!("/v1/communities/{quiet}/members/{}", member.address);
    let leave = member_request(&rig, "delete", &member, path);
    let status = tokio::time::timeout(wait, leave)
        .await
        .expect("a community without a call asks nothing of LiveKit");
    assert_eq!(status, StatusCode::NO_CONTENT);
    voice.release.add_permits(80);
    held.join_all().await;
    rig.finish();
}

/// The wallet's own signed action on the community, stamped `age` seconds ago.
async fn send_signed<T: TypedMessage>(
    rig: &Rig,
    method: &'static str,
    path: String,
    by: &Wallet,
    message: T,
    age: i64,
) {
    let signed_at = chrono::Utc::now().timestamp() - age;
    let signed = sign(&by.signer, domains::communities(), message, signed_at);
    let case = Case::new(method, path).signed(by).await;
    let (status, v) = hit(&rig.app, case.json(&serde_json::to_value(&signed).unwrap())).await;
    assert_eq!(status, StatusCode::OK, "{v}");
}

#[tokio::test]
async fn a_signed_change_reaches_the_call_once_it_applies() {
    let _voice = VOICE_ROWS.lock().await;
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let media = Media::attach(&rig).await;
    let (owner, member, guest, banned) = (wallet(), wallet(), wallet(), wallet());
    let id = rig.community(&owner, false).await;
    let community_id = id.as_uuid().simple().to_string();
    let base = format!("/v1/communities/{id}");
    for w in [&member, &banned] {
        rig.member(id, w, "member").await;
    }
    for w in [&member, &banned, &guest] {
        rig.voice(id, w, "connected", false).await;
    }
    let of = |w: &Wallet| format!("{base}/members/{}", w.address);
    let to = |role: &str| CommunityRoleUpdate {
        community_id: community_id.clone(),
        target: member.address.to_string(),
        role: role.into(),
    };
    send_signed(&rig, "patch", of(&member), &owner, to("mod"), 10).await;
    assert!(seats(&rig, id).await[member.address.as_str()]);
    assert_eq!(media.updates(&member), [follows("moderator")]);
    // signed before the promotion, it changes nothing
    send_signed(&rig, "patch", of(&member), &owner, to("member"), 20).await;
    assert!(seats(&rig, id).await[member.address.as_str()]);
    assert_eq!(media.updates(&member), []);

    let leave = CommunityLeave {
        community_id: community_id.clone(),
        member: member.address.to_string(),
    };
    send_signed(&rig, "delete", of(&member), &member, leave, 5).await;
    assert!(!seats(&rig, id).await[member.address.as_str()]);
    assert_eq!(media.updates(&member), [follows("none")]);

    let ban = CommunityBan {
        community_id: community_id.clone(),
        target: banned.address.to_string(),
        reason: None,
    };
    let bans = format!("{}/bans", of(&banned));
    send_signed(&rig, "post", bans, &owner, ban, 5).await;
    assert_eq!(media.removed(), [banned.address.to_string()]);

    let update = CommunityUpdate {
        community_id,
        name: None,
        description: None,
        private: Some(true),
        unlisted: None,
    };
    send_signed(&rig, "patch", base.clone(), &owner, update, 0).await;
    // no seat is a member's
    eventually_seated(&rig, id, &[]).await;
    rig.finish();
}

#[tokio::test]
async fn a_signed_leave_whose_request_ends_early_still_frees_the_seat() {
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let (owner, member) = (wallet(), wallet());
    let id = rig.community(&owner, true).await;
    let voice = Arc::new(HeldVoice::new(id));
    rig.state.set_voice_eviction(voice.clone());
    rig.member(id, &member, "member").await;
    let path = format!("/v1/communities/{id}/members/{}", member.address);
    let leave = CommunityLeave {
        community_id: id.as_uuid().simple().to_string(),
        member: member.address.to_string(),
    };
    let now = chrono::Utc::now().timestamp();
    let signed = sign(&member.signer, domains::communities(), leave, now);
    let case = Case::new("delete", path).signed(&member).await;
    let case = case.json(&serde_json::to_value(&signed).unwrap());
    let app = rig.app.clone();
    let request = tokio::spawn(async move { hit(&app, case).await });
    let wait = std::time::Duration::from_secs(10);
    tokio::time::timeout(wait, voice.reached.acquire())
        .await
        .expect("the leave reaches the call")
        .unwrap()
        .forget();
    request.abort();
    assert!(request.await.unwrap_err().is_cancelled());
    voice.release.add_permits(1);
    tokio::time::timeout(wait, voice.removed.acquire())
        .await
        .expect("the removal ends")
        .unwrap()
        .forget();
    rig.finish();
}

/// Runs `change` in the transaction that stores the wallet's seat, so a start or
/// a join finds it after it read the community.
async fn while_joining(rig: &Rig, w: &Wallet, change: String) {
    let name = format!("social.join_{}", Uuid::new_v4().simple());
    let sql = format!(
        "CREATE FUNCTION {name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN {change}; RETURN NULL; END $$; \
         CREATE TRIGGER while_joining_{} AFTER INSERT ON social.community_voice_chat_users FOR EACH ROW \
           WHEN (NEW.address = '{}') EXECUTE FUNCTION {name}()",
        Uuid::new_v4().simple(),
        w.address
    );
    sqlx::raw_sql(sqlx::AssertSqlSafe(sql))
        .execute(&rig.pool)
        .await
        .unwrap();
}

/// The role in the token of a join, or the refusal's text.
async fn join(rig: &Rig, media: &Media, id: CommunityId, w: &Wallet) -> Result<String, String> {
    take_seat(rig, media, id, w, false).await
}

/// The role in the token of a start or a join, or the refusal's text.
async fn take_seat(
    rig: &Rig,
    media: &Media,
    id: CommunityId,
    w: &Wallet,
    start: bool,
) -> Result<String, String> {
    use crate::rpc::{context::Context, db::Db, profiles::Profiles, service::ops};
    use base64::Engine as _;
    let ctx = Context::new(
        crate::rpc::context::VoiceSettings::default(),
        Db::new(rig.pool.clone()),
        Profiles::new(None),
        media.gatekeeper.clone(),
    );
    ctx.set_communities(rig.state.clone());
    let (me, id) = (w.address.as_str(), id.to_string());
    let url = if start {
        ops::start_community_voice_chat(&ctx, me, &id, false).await
    } else {
        ops::join_community_voice_chat(&ctx, me, &id, false).await
    }
    .map_err(|refusal| refusal.message().to_string())?;
    let token = url.split("access_token=").nth(1).expect("a token");
    let claims = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(token.split('.').nth(1).unwrap())
        .unwrap();
    let claims: Value = serde_json::from_slice(&claims).unwrap();
    let metadata: Value = serde_json::from_str(claims["metadata"].as_str().unwrap()).unwrap();
    Ok(metadata["role"].as_str().unwrap().to_owned())
}

#[tokio::test]
async fn a_join_follows_a_change_that_lands_while_its_seat_is_stored() {
    let _voice = VOICE_ROWS.lock().await;
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let media = Media::attach(&rig).await;
    let (owner, member, moderator, guest) = (wallet(), wallet(), wallet(), wallet());
    let id = rig.community(&owner, false).await;
    rig.voice(id, &owner, "connected", true).await;
    for (w, before, after) in [
        (&member, "member", "moderator"),
        (&moderator, "moderator", "member"),
    ] {
        rig.member(id, w, before).await;
        let change = format!(
            "UPDATE social.community_members SET role = '{after}' WHERE community_id = NEW.community_id AND member_address = NEW.address"
        );
        while_joining(&rig, w, change).await;
        assert_eq!(join(&rig, &media, id, w).await.as_deref(), Ok(after));
    }
    assert_eq!(
        seats(&rig, id).await,
        seated(&[(&owner, true), (&member, true), (&moderator, false)])
    );
    assert!(media.removed().is_empty());

    let private = "UPDATE social.communities SET private = true WHERE id = NEW.community_id";
    while_joining(&rig, &guest, private.into()).await;
    let refused = join(&rig, &media, id, &guest).await.unwrap_err();
    assert!(refused.contains("is not a member"), "{refused}");
    assert_eq!(
        seats(&rig, id).await,
        seated(&[(&owner, true), (&member, true), (&moderator, false)])
    );
    assert_eq!(media.removed(), [guest.address.to_string()]);
    rig.finish();
}

#[tokio::test]
async fn a_refused_join_frees_its_seat_when_the_first_try_fails() {
    let _voice = VOICE_ROWS.lock().await;
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let media = Media::attach(&rig).await;
    let (owner, guest) = (wallet(), wallet());
    let id = rig.community(&owner, false).await;
    rig.voice(id, &owner, "connected", true).await;
    let private = "UPDATE social.communities SET private = true WHERE id = NEW.community_id";
    while_joining(&rig, &guest, private.into()).await;
    seat_write_fails_once(&rig, &guest, "DELETE").await;
    let refused = join(&rig, &media, id, &guest).await.unwrap_err();
    assert!(refused.contains("is not a member"), "{refused}");
    eventually_seated(&rig, id, &[(&owner, true)]).await;
    let out = [guest.address.to_string()];
    assert!(crate::shared::test_wait::until(async || media.removed() == out).await);
    rig.finish();
}

#[tokio::test]
async fn a_refused_join_whose_caller_goes_away_still_frees_its_seat() {
    let _voice = VOICE_ROWS.lock().await;
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let media = Media::attach(&rig).await;
    let (owner, guest) = (wallet(), wallet());
    let id = rig.community(&owner, false).await;
    rig.voice(id, &owner, "connected", true).await;
    let private = "UPDATE social.communities SET private = true WHERE id = NEW.community_id";
    while_joining(&rig, &guest, private.into()).await;
    // The removal of the seat waits for `held`.
    let key = format!("hashtextextended('{}', 0)", guest.address);
    let name = format!("social.held_{}", Uuid::new_v4().simple());
    let sql = format!(
        "CREATE FUNCTION {name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN \
           PERFORM pg_advisory_xact_lock({key}); RETURN OLD; END $$; \
         CREATE TRIGGER held_{} BEFORE DELETE ON social.community_voice_chat_users FOR EACH ROW \
           WHEN (OLD.address = '{}') EXECUTE FUNCTION {name}()",
        Uuid::new_v4().simple(),
        guest.address
    );
    sqlx::raw_sql(sqlx::AssertSqlSafe(sql))
        .execute(&rig.pool)
        .await
        .unwrap();
    let mut held = rig.pool.begin().await.unwrap();
    let holder: i32 = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT pg_backend_pid() FROM pg_advisory_xact_lock({key})"
    )))
    .fetch_one(&mut *held)
    .await
    .unwrap();
    let removing = crate::shared::test_wait::until(async || {
        sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)))",
        )
        .bind(holder)
        .fetch_one(&rig.pool)
        .await
        .unwrap()
    });
    tokio::select! {
        answer = join(&rig, &media, id, &guest) => panic!("answered before its seat is removed: {answer:?}"),
        removing = removing => assert!(removing, "the refused join removes its seat"),
    }
    held.rollback().await.unwrap();
    eventually_seated(&rig, id, &[(&owner, true)]).await;
    rig.finish();
}

#[tokio::test]
async fn a_start_follows_a_change_that_lands_while_its_seat_is_stored() {
    let _voice = VOICE_ROWS.lock().await;
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let media = Media::attach(&rig).await;
    let ban = "INSERT INTO social.community_bans (community_id, banned_address, banned_by, active) \
               VALUES (NEW.community_id, NEW.address, NEW.address, true)";
    let role = |role| {
        format!(
            "UPDATE social.community_members SET role = '{role}' \
             WHERE community_id = NEW.community_id AND member_address = NEW.address"
        )
    };
    let transfer = format!(
        "UPDATE social.community_members SET role = 'moderator' \
         WHERE community_id = NEW.community_id AND role = 'owner'; {}",
        role("owner")
    );
    let private = "UPDATE social.communities SET private = true WHERE id = NEW.community_id";
    for (change, refusal) in [
        (ban.to_owned(), Some("Banned users cannot")),
        (role("member"), Some("Only community owners and moderators")),
        (transfer, None),
        (private.to_owned(), None),
    ] {
        let (owner, starter) = (wallet(), wallet());
        let id = rig.community(&owner, false).await;
        rig.member(id, &starter, "moderator").await;
        while_joining(&rig, &starter, change.clone()).await;
        let started = take_seat(&rig, &media, id, &starter, true).await;
        let scope: Option<String> = sqlx::query_scalar(
            "SELECT notification_scope FROM social.community_voice_notifications WHERE community_id = $1",
        )
        .bind(id)
        .fetch_optional(&rig.pool)
        .await
        .unwrap();
        if let Some(expected) = refusal {
            let refused = started.unwrap_err();
            assert!(refused.contains(expected), "{refused}");
            assert!(seats(&rig, id).await.is_empty());
            assert!(media.removed().contains(&starter.address.to_string()));
            assert_eq!(scope, None, "nobody hears of a start that was refused");
            continue;
        }
        let becomes = if change == private {
            "moderator"
        } else {
            "owner"
        };
        assert_eq!(started.as_deref(), Ok(becomes));
        assert_eq!(seats(&rig, id).await, seated(&[(&starter, true)]));
        let audience = if change == private { "members" } else { "all" };
        assert_eq!(scope.as_deref(), Some(audience));
    }
    rig.finish();
}
