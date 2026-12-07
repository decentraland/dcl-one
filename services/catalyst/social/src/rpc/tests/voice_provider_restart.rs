use super::*;
use crate::rpc::service::{Refusal, ops};

#[tokio::test]
async fn delayed_empty_inventory_cannot_retire_a_room_confirmed_during_the_read() {
    use std::sync::atomic::{AtomicBool, Ordering};
    use tokio::sync::Notify;

    let Some(db) = OwnedDatabase::new("voice_observe_create", Schema::Full, 5).await else {
        return;
    };
    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let first = Arc::new(AtomicBool::new(true));
    let stub = axum::Router::new()
        .route(
            "/twirp/livekit.RoomService/ListRooms",
            axum::routing::post({
                let (entered, release) = (entered.clone(), release.clone());
                move || {
                    let (entered, release) = (entered.clone(), release.clone());
                    let pause = first.swap(false, Ordering::SeqCst);
                    async move {
                        if pause {
                            entered.notify_one();
                            release.notified().await;
                        }
                        axum::Json(serde_json::json!({"rooms":[]}))
                    }
                }
            }),
        )
        .route(
            "/twirp/livekit.RoomService/DeleteRoom",
            axum::routing::post(|| async { axum::Json(serde_json::json!({})) }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, stub).await.unwrap() });
    let s = Arc::new(state(db.pool.clone(), format!("http://{endpoint}")));
    let address = || Address::parse(&format!("0x00000000{}", Uuid::new_v4().simple())).unwrap();
    let parties = [address(), address()];
    let id = Uuid::new_v4();
    let name = s
        .voice_db
        .create_private_call_room(id, &parties[0], &parties[1])
        .await
        .unwrap();
    let read = tokio::spawn({
        let (s, parties) = (s.clone(), parties.clone());
        async move {
            voice::get_private_voice_chat_room_credentials(&s, &id.to_string(), &parties).await
        }
    });
    timeout(Duration::from_secs(5), entered.notified())
        .await
        .unwrap();
    assert!(s.voice_db.claim_room_provision(&name).await.unwrap());
    assert!(s.voice_db.confirm_room(&name, "RM_issued").await.unwrap());
    release.notify_one();
    assert_eq!(read.await.unwrap().unwrap_err().code, 503);
    assert_eq!(
        s.voice_db.current_room("private", id).await.unwrap(),
        Some((name, Some("RM_issued".into())))
    );
    // An empty read that starts after confirmation does close the original call.
    assert_eq!(
        voice::get_private_voice_chat_room_credentials(&s, &id.to_string(), &parties)
            .await
            .unwrap_err()
            .code,
        409
    );
    assert!(
        s.voice_db
            .current_room("private", id)
            .await
            .unwrap()
            .is_none()
    );
    assert!(s.voice_db.participants_in(id).await.unwrap().is_empty());
    server.abort();
    db.drop().await;
}

#[tokio::test]
async fn lost_provider_rooms_allow_private_and_community_redial_without_webhooks() {
    let Some(db) = OwnedDatabase::new("voice_provider_restart", Schema::Full, 8).await else {
        return;
    };
    let (endpoint, server) =
        super::super::stub_voice_service(Default::default(), Default::default()).await;
    let s = Arc::new(state(db.pool.clone(), format!("http://{endpoint}")));
    let ctx = crate::rpc::tests::test_ctx(crate::rpc::tests::Db::new(db.pool.clone()), s.clone());
    let addr = || Address::parse(&format!("0x00000000{}", Uuid::new_v4().simple())).unwrap();
    let (a, b, host) = (addr(), addr(), addr());
    let community = crate::rpc::tests::seed_community(&db.pool, true, host.as_str(), "owner").await;
    let cid = community.to_string();
    let private = ops::start_private_voice_chat(&ctx, a.as_str(), b.as_str())
        .await
        .unwrap();
    ops::accept_private_voice_chat(&ctx, b.as_str(), private)
        .await
        .unwrap();
    ops::start_community_voice_chat(&ctx, host.as_str(), &cid, false)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE social.private_voice_chat_participants SET status='connected' WHERE call_id=$1",
    )
    .bind(private)
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE social.community_voice_chat_users SET status='connected' WHERE community_id=$1",
    )
    .bind(community)
    .execute(&db.pool)
    .await
    .unwrap();
    let old_private = s
        .voice_db
        .current_room("private", private)
        .await
        .unwrap()
        .unwrap();
    let old_community = s
        .voice_db
        .current_room("community", community)
        .await
        .unwrap()
        .unwrap();
    let provider = s.voice_room_service().unwrap();
    // The restarted provider has no rooms and no finished callbacks reach Catalyst.
    for (name, _) in [&old_private, &old_community] {
        provider.delete_room(name).await.unwrap();
    }
    assert!(matches!(
        ops::start_private_voice_chat(&ctx, a.as_str(), b.as_str()).await,
        Err(Refusal::Conflict(_))
    ));
    assert!(matches!(
        ops::start_community_voice_chat(&ctx, host.as_str(), &cid, false).await,
        Err(Refusal::Conflict(_))
    ));
    sqlx::query("UPDATE social.voice_rooms SET retry_at=now()")
        .execute(&db.pool)
        .await
        .unwrap();
    voice::expire_voice_chats(&s).await.unwrap();
    let next = ops::start_private_voice_chat(&ctx, a.as_str(), b.as_str())
        .await
        .unwrap();
    ops::accept_private_voice_chat(&ctx, b.as_str(), next)
        .await
        .unwrap();
    ops::start_community_voice_chat(&ctx, host.as_str(), &cid, false)
        .await
        .unwrap();
    for (old, new) in [
        (
            old_private,
            s.voice_db
                .current_room("private", next)
                .await
                .unwrap()
                .unwrap(),
        ),
        (
            old_community,
            s.voice_db
                .current_room("community", community)
                .await
                .unwrap()
                .unwrap(),
        ),
    ] {
        assert_ne!(old.0, new.0);
        assert_ne!(old.1, new.1);
        assert!(provider.get_room_info(&old.0).await.unwrap().is_none());
    }
    server.abort();
    db.drop().await;
}
