//! A live community call follows who belongs to the community, who moderates it, its privacy and
//! its closing, through the gatekeeper's own voice room over a fake LiveKit server.
use super::*;
use crate::comms::gatekeeper::{self, CommsState};
use crate::comms::interfaces::test_support::{StubDirectory, StubPolicy, StubScenes};

/// `(method, participant)` of every room call the LiveKit server got.
type RoomCalls = Arc<std::sync::Mutex<Vec<(String, String)>>>;

struct Media {
    calls: RoomCalls,
    server: tokio::task::JoinHandle<()>,
}

impl Media {
    /// Attaches a gatekeeper whose LiveKit server accepts everything.
    async fn attach(rig: &Rig) -> Self {
        let calls = RoomCalls::default();
        let recorded = calls.clone();
        let router = axum::Router::new().route(
            "/twirp/livekit.RoomService/{method}",
            axum::routing::post(
                move |axum::extract::Path(method): axum::extract::Path<String>,
                      axum::Json(body): axum::Json<Value>| async move {
                    let who = body["identity"].as_str().unwrap_or_default().to_owned();
                    recorded.lock().unwrap().push((method, who));
                    axum::Json(json!({}))
                },
            ),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut settings = gatekeeper::Settings::for_tests();
        settings.livekit.api_url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        rig.state.set_voice_eviction(Arc::new(CommsState::new(
            rig.pool.clone(),
            crate::http::Outbound::for_tests(),
            settings,
            None,
            None,
            Arc::new(StubPolicy::default()),
            Arc::new(StubScenes::default()),
            Arc::new(crate::comms::presence::Presence::new()),
            Arc::new(StubDirectory::default()),
        )));
        Self { calls, server }
    }

    fn removed(&self) -> Vec<String> {
        let mut removed: Vec<_> = self
            .calls
            .lock()
            .unwrap()
            .iter()
            .filter(|(method, _)| method == "RemoveParticipant")
            .map(|(_, who)| who.clone())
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
    }
    let before = stamp(&member).await;
    let status = assign(&rig, id, &owner, &member, "moderator").await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(
        stamp(&member).await,
        before,
        "the same role writes no seat, so a pending room event still matches it"
    );

    let status = assign(&rig, id, &owner, &heir, "owner").await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(
        seats(&rig, id).await,
        seated(&[(&owner, true), (&member, true), (&heir, true)])
    );

    // a public call stays open to a guest, who moderates it no longer
    let path = format!("/v1/communities/{id}/members/{}", member.address);
    let status = member_request(&rig, "delete", &heir, path).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(
        seats(&rig, id).await,
        seated(&[(&owner, true), (&member, false), (&heir, true)])
    );
    assert!(media.removed().is_empty());
    rig.finish();
}

#[tokio::test]
async fn a_late_role_change_leaves_the_seat_with_the_stored_role() {
    let _voice = VOICE_ROWS.lock().await;
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let _media = Media::attach(&rig).await;
    let owner = wallet();
    let id = rig.community(&owner, false).await;
    for (stored, late) in [("member", true), ("moderator", false)] {
        let w = wallet();
        rig.member(id, &w, stored).await;
        rig.voice(id, &w, "connected", !late).await;
        rig.state.call_follows_role(id, &w.address, late).await;
        assert_eq!(seats(&rig, id).await[w.address.as_str()], !late, "{stored}");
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

/// Reports each removal and holds it until the test lets it go.
struct HeldVoice {
    reached: tokio::sync::Semaphore,
    release: tokio::sync::Semaphore,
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
            Ok(())
        })
    }
}

#[tokio::test]
async fn a_kick_whose_request_ends_early_still_tells_the_member() {
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let voice = Arc::new(HeldVoice {
        reached: tokio::sync::Semaphore::new(0),
        release: tokio::sync::Semaphore::new(0),
    });
    rig.state.set_voice_eviction(voice.clone());
    let (owner, kicked) = (wallet(), wallet());
    let id = rig.community(&owner, true).await;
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
