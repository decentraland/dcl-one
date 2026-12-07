use super::*;
use crate::gatekeeper::voice::{self, CommunityVoiceChatBody, rooms::VoiceRooms};
use tokio::sync::Notify;

#[derive(Default)]
struct Pause {
    entered: Notify,
    resume: Notify,
}

impl Pause {
    async fn wait(&self) {
        self.entered.notify_one();
        self.resume.notified().await;
    }

    async fn entered(&self) {
        tokio::time::timeout(std::time::Duration::from_secs(10), self.entered.notified())
            .await
            .expect("provider request reached fixture");
    }
}

async fn fixture(
    pool: PgPool,
    create: Option<Arc<Pause>>,
    probe: Option<Arc<Pause>>,
) -> (
    SharedState,
    tokio::task::JoinHandle<()>,
    tokio::sync::mpsc::UnboundedReceiver<String>,
) {
    let (removed, removals) = tokio::sync::mpsc::unbounded_channel();
    let app = axum::Router::new()
        .route(
            "/twirp/livekit.RoomService/ListRooms",
            axum::routing::post(|| async { Json(serde_json::json!({"rooms":[]})) }),
        )
        .route(
            "/twirp/livekit.RoomService/CreateRoom",
            axum::routing::post(move |Json(body): Json<serde_json::Value>| async move {
                if let Some(pause) = create {
                    pause.wait().await;
                }
                Json(serde_json::json!({"name":body["name"],"sid":"RM_seat"}))
            }),
        )
        .route(
            "/twirp/livekit.RoomService/GetParticipant",
            axum::routing::post(move || async move {
                if let Some(pause) = probe {
                    pause.wait().await;
                }
                Json(serde_json::json!({"identity":"fixture"}))
            }),
        )
        .route(
            "/twirp/livekit.RoomService/RemoveParticipant",
            axum::routing::post(move |Json(body): Json<serde_json::Value>| async move {
                let _ = removed.send(body["room"].as_str().unwrap().to_owned());
                Json(serde_json::json!({}))
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut settings = Settings::for_tests();
    settings.voice_livekit = Some(voice_provider_at(format!(
        "http://{}",
        listener.local_addr().unwrap()
    )));
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (state_with(pool, settings), server, removals)
}

fn request(id: CommunityId, who: &Address) -> CommunityVoiceChatBody {
    CommunityVoiceChatBody {
        community_id: id.to_string(),
        user_address: who.to_string(),
        user_role: Some("moderator".into()),
        action: Some("create".into()),
        profile_data: None,
    }
}

#[tokio::test]
async fn backfilled_community_eviction_uses_the_main_provider_and_releases_the_seat() {
    let Some(pool) = scratch().await else { return };
    let (observed, mut calls) = tokio::sync::mpsc::unbounded_channel();
    let failing = wallet();
    let refuse = failing.clone();
    let app = axum::Router::new().route(
        "/twirp/livekit.RoomService/{method}",
        axum::routing::post(
            move |axum::extract::Path(method): axum::extract::Path<String>,
                  Json(body): Json<serde_json::Value>| async move {
                observed.send((method.clone(), body.clone())).unwrap();
                if method == "RemoveParticipant" && body["identity"] == refuse.as_str() {
                    (
                        StatusCode::SERVICE_UNAVAILABLE,
                        Json(serde_json::json!({"code":"unavailable"})),
                    )
                } else {
                    (
                        StatusCode::OK,
                        Json(serde_json::json!({"identity":body["identity"]})),
                    )
                }
            },
        ),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut settings = Settings::for_tests();
    settings.livekit.api_url = format!("http://{}", listener.local_addr().unwrap());
    // Nothing listens at the dedicated endpoint. All observed work must use the main provider.
    settings.voice_livekit = Some(voice_provider_at("http://127.0.0.1:1".to_owned()));
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let state = state_with(pool.clone(), settings);
    for (who, rpc) in [(wallet(), true), (failing, false)] {
        let id = seed_community(&pool).await;
        state
            .voice_db
            .join_user_to_community_room(id, &who, false)
            .await
            .unwrap();
        let legacy = crate::rooms::community_voice_chat_room_name(&id);
        sqlx::query(
            "UPDATE social.voice_rooms SET room_name=$2 WHERE kind='community' AND logical_id=$1",
        )
        .bind(id)
        .bind(&legacy)
        .execute(&pool)
        .await
        .unwrap();
        let admission = voice::community_voice_credentials_for(&state, request(id, &who)).await;
        assert_eq!(admission.unwrap_err().code, 409);
        if rpc {
            state.kick_player(id.as_uuid(), who.as_str()).await.unwrap();
            let (method, body) = calls.try_recv().unwrap();
            assert_eq!(method, "GetParticipant");
            assert_eq!(body["room"], legacy);
            assert_eq!(body["identity"], who.as_str());
        } else {
            let result = voice::kick_from_community_room(&state, id, who.as_str()).await;
            assert_eq!(result.unwrap_err().code, 500);
        }
        let (method, body) = calls.try_recv().unwrap();
        assert_eq!(method, "RemoveParticipant");
        assert_eq!(body["room"], legacy);
        assert_eq!(body["identity"], who.as_str());
        assert!(calls.try_recv().is_err());
        assert!(
            state
                .voice_db
                .community_users_in_room(id)
                .await
                .unwrap()
                .is_empty()
        );
    }
    server.abort();
}

#[tokio::test]
async fn grant_rechecks_the_current_seat_and_speaker_rights_after_provisioning() {
    let Some(pool) = scratch().await else { return };
    let create = Arc::new(Pause::default());
    let (state, server, _) = fixture(pool.clone(), Some(create.clone()), None).await;
    for evicted in [true, false] {
        let id = seed_community(&pool).await;
        let who = wallet();
        let body = request(id, &who);
        let issuer = state.clone();
        let grant =
            tokio::spawn(
                async move { voice::community_voice_credentials_for(&issuer, body).await },
            );
        create.entered().await;
        if evicted {
            voice::kick_from_community_room(&state, id, who.as_str())
                .await
                .unwrap();
        } else {
            state
                .voice_db
                .join_user_to_community_room(id, &who, false)
                .await
                .unwrap();
        }
        create.resume.notify_one();
        let grant = grant.await.unwrap();
        assert_eq!(grant.unwrap_err().code, if evicted { 404 } else { 403 });
    }
    server.abort();
}

#[tokio::test]
async fn kick_keeps_the_seat_removed_across_an_unissued_name_rotation() {
    let Some(pool) = scratch().await else { return };
    let probe = Arc::new(Pause::default());
    let (state, server, mut removals) = fixture(pool.clone(), None, Some(probe.clone())).await;
    let id = seed_community(&pool).await;
    let (who, other) = (wallet(), wallet());
    let old = state
        .voice_db
        .join_user_to_community_room_name(id, &who, false, true)
        .await
        .unwrap();
    assert!(state.voice_db.claim_room_provision(&old).await.unwrap());
    sqlx::query("UPDATE social.voice_rooms SET retry_at=now() WHERE room_name=$1")
        .bind(&old)
        .execute(&pool)
        .await
        .unwrap();
    let moderator = state.clone();
    let target = who.clone();
    let kick =
        tokio::spawn(async move { moderator.kick_player(id.as_uuid(), target.as_str()).await });
    probe.entered().await;
    voice::community_voice_credentials_for(&state, request(id, &other))
        .await
        .unwrap();
    let (new, _) = state
        .voice_db
        .current_room("community", id.as_uuid())
        .await
        .unwrap()
        .unwrap();
    assert_ne!(old, new);
    let users = state.voice_db.community_users_in_room(id).await.unwrap();
    assert!(users.iter().all(|u| u.address != who.as_str()));
    assert!(users.iter().any(|u| u.address == other.as_str()));
    // This later admission belongs to the new physical room.
    state
        .voice_db
        .join_user_to_community_room(id, &who, false)
        .await
        .unwrap();
    probe.resume.notify_one();
    kick.await.unwrap().unwrap();
    assert_eq!(removals.try_recv().unwrap(), old);
    let users = state.voice_db.community_users_in_room(id).await.unwrap();
    assert!(users.iter().any(|u| u.address == who.as_str()));
    server.abort();
}
