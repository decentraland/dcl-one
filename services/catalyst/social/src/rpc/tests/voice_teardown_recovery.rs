//! Exercise the real SQL retirement and ranking boundaries in fresh worker
//! processes. The HTTP fixture tracks provider room existence independently.
use super::{CommsState, Outbound, StubPolicy, StubScenes, gatekeeper};
use crate::comms::gatekeeper::voice;
use crate::db::scratch::{OwnedDatabase, Schema};
use crate::{Address, CommunityId};
use sqlx::PgPool;
use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};
use tokio::process::{Child, Command};
use tokio::time::{Duration, timeout};
use uuid::Uuid;

#[path = "voice_provider_restart.rs"]
mod provider_restart;

fn state(pool: PgPool, endpoint: String) -> CommsState {
    let mut settings = gatekeeper::Settings::for_tests();
    let mut media = settings.livekit.clone();
    media.api_url = endpoint;
    settings.voice_livekit = Some(media);
    CommsState::new(
        pool.clone(),
        Outbound::for_tests(),
        settings,
        None,
        None,
        Arc::new(StubPolicy::default()),
        Arc::new(StubScenes::default()),
        Arc::new(crate::comms::presence::Presence::new()),
        Arc::new(crate::comms_directory::Directory::new(pool)),
    )
}

fn worker(url: &str, endpoint: &str, stage: &str) -> Child {
    let test = module_path!().split_once("::").unwrap().1;
    Command::new(std::env::current_exe().unwrap())
        .args([
            "--ignored",
            "--exact",
            &format!("{test}::teardown_worker_process"),
            "--nocapture",
        ])
        .env("CATALYST_VOICE_TEST_WORKER_DB", url)
        .env("CATALYST_VOICE_TEST_MEDIA", endpoint)
        .env("CATALYST_VOICE_TEST_STAGE", stage)
        .kill_on_drop(true)
        .spawn()
        .unwrap()
}

#[tokio::test]
#[ignore = "launched by the recovery test with an isolated worker database"]
async fn teardown_worker_process() {
    let url = std::env::var("CATALYST_VOICE_TEST_WORKER_DB").expect("recovery fixture database");
    let pool = PgPool::connect(&url).await.unwrap();
    let s = state(pool, std::env::var("CATALYST_VOICE_TEST_MEDIA").unwrap());
    match std::env::var("CATALYST_VOICE_TEST_STAGE").unwrap().as_str() {
        "retire" => {
            s.voice_db.delete_expired_private_calls().await.unwrap();
            s.voice_db
                .delete_expired_community_voice_chats()
                .await
                .unwrap();
            std::future::pending::<()>().await;
        }
        "drain" => voice::expire_voice_chats(&s).await.unwrap(),
        stage => panic!("unexpected worker stage {stage}"),
    }
}

async fn wait_for_rows(pool: &PgPool, query: &'static str, expected: i64) {
    timeout(Duration::from_secs(30), async {
        while sqlx::query_scalar::<_, i64>(query)
            .fetch_one(pool)
            .await
            .unwrap()
            != expected
        {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("worker must reach the committed boundary");
}

#[tokio::test]
async fn private_accept_recovers_an_unissued_create_without_reusing_its_name() {
    use voice::rooms::{VoiceRooms, VoiceUnavailable};
    let Some(db) = OwnedDatabase::new("voice_accept_retry", Schema::Full, 5).await else {
        return;
    };
    let (endpoint, server) =
        super::stub_voice_service(Default::default(), Default::default()).await;
    let s = state(db.pool.clone(), format!("http://{endpoint}"));
    let address = || Address::parse(&format!("0x00000000{}", Uuid::new_v4().simple())).unwrap();
    let (a, b) = (address(), address());
    let id = s
        .voice_db
        .seed_pending_private_call(a.as_str(), b.as_str())
        .await
        .unwrap();
    let voice::db::AcceptRoom::Reserved(old) = s
        .voice_db
        .accept_pending_private_call_room(id, &a, &b)
        .await
        .unwrap()
    else {
        panic!("missing pending room")
    };
    assert!(s.voice_db.claim_room_provision(&old).await.unwrap());
    sqlx::query("UPDATE social.voice_rooms SET retry_at=now() WHERE room_name=$1")
        .bind(&old)
        .execute(&db.pool)
        .await
        .unwrap();
    let accept = || s.private_voice_credentials(id, b.as_str(), a.as_str());
    assert_eq!(accept().await.unwrap().len(), 2);
    let (current, sid) = s
        .voice_db
        .current_room("private", id)
        .await
        .unwrap()
        .unwrap();
    assert_ne!(old, current);
    assert!(sid.is_some());
    assert!(!s.voice_db.confirm_room(&old, "RM_late").await.unwrap());
    assert!(matches!(accept().await, Err(VoiceUnavailable::NotFound)));

    s.voice_db
        .delete_private_call_if_member(Some(id), &a)
        .await
        .unwrap();
    let next = s
        .voice_db
        .seed_pending_private_call(a.as_str(), b.as_str())
        .await
        .unwrap();
    assert!(matches!(
        s.private_voice_credentials(next, b.as_str(), a.as_str())
            .await,
        Err(VoiceUnavailable::Ending)
    ));
    server.abort();
    db.drop().await;
}

#[tokio::test]
async fn never_issued_room_releases_its_callers_after_inventory_confirms_absence() {
    let Some(db) = OwnedDatabase::new("voice_unknown_create", Schema::Full, 5).await else {
        return;
    };
    let healthy = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let inventory = {
        let healthy = healthy.clone();
        move || {
            let available = healthy.load(std::sync::atomic::Ordering::SeqCst);
            async move {
                if available {
                    Ok(axum::Json(serde_json::json!({"rooms":[]})))
                } else {
                    Err(axum::http::StatusCode::SERVICE_UNAVAILABLE)
                }
            }
        }
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let app = axum::Router::new()
        .route(
            "/twirp/livekit.RoomService/ListRooms",
            axum::routing::post(inventory),
        )
        .route(
            "/twirp/livekit.RoomService/DeleteRoom",
            axum::routing::post(|| async { axum::http::StatusCode::NOT_FOUND }),
        );
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let s = state(db.pool.clone(), endpoint);
    let addr = || Address::parse(&format!("0x00000000{}", Uuid::new_v4().simple())).unwrap();
    let (a, b, c, d) = (addr(), addr(), addr(), addr());
    let (delayed, unrelated) = (Uuid::new_v4(), Uuid::new_v4());
    let physical = s
        .voice_db
        .create_private_call_room(delayed, &a, &b)
        .await
        .unwrap();
    assert!(s.voice_db.claim_room_provision(&physical).await.unwrap());
    assert!(!s.voice_db.claim_room_provision(&physical).await.unwrap());
    s.voice_db
        .create_private_call_room(unrelated, &c, &d)
        .await
        .unwrap();
    for (id, caller) in [(delayed, &a), (unrelated, &c)] {
        s.voice_db
            .delete_private_call_if_member(Some(id), caller)
            .await
            .unwrap();
    }
    voice::expire_private_voice_chats(&s).await.unwrap();
    let pending: Vec<(Uuid,Option<String>,String)> = sqlx::query_as(
        "SELECT logical_id,room_sid,last_failure_stage FROM social.voice_rooms WHERE NOT media_closed"
    ).fetch_all(&db.pool).await.unwrap();
    assert_eq!(pending, [(delayed, None, "media".into())]);
    assert!(
        s.voice_db
            .create_pending_private_call(a.as_str(), b.as_str(), 60000)
            .await
            .unwrap()
            .ending
    );
    assert!(
        s.voice_db
            .create_pending_private_call(c.as_str(), d.as_str(), 60000)
            .await
            .unwrap()
            .started
            .is_some()
    );

    healthy.store(true, std::sync::atomic::Ordering::SeqCst);
    sqlx::query("UPDATE social.voice_rooms SET retry_at=now() WHERE room_name=$1")
        .bind(&physical)
        .execute(&db.pool)
        .await
        .unwrap();
    voice::expire_private_voice_chats(&s).await.unwrap();
    // A delayed successful create cannot authorize credentials for its retired name.
    assert!(!s.voice_db.confirm_room(&physical, "RM_late").await.unwrap());
    assert!(
        s.voice_db
            .create_pending_private_call(a.as_str(), b.as_str(), 60000)
            .await
            .unwrap()
            .started
            .is_some()
    );
    server.abort();
    db.drop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn successor_recovers_both_voice_expiries_and_one_ranking_after_worker_loss() {
    let Some(db) = OwnedDatabase::new("voice_retire_restart", Schema::Full, 8).await else {
        return;
    };
    let names = Arc::new(Mutex::new(BTreeSet::new()));
    let removed = Arc::new(tokio::sync::Notify::new());
    let hold_reply = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let false_missing = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let handler = {
        let false_missing = false_missing.clone();
        let names = names.clone();
        let removed = removed.clone();
        let hold_reply = hold_reply.clone();
        move |axum::Json(body): axum::Json<serde_json::Value>| {
            let removed = removed.clone();
            let existed = !false_missing.load(std::sync::atomic::Ordering::SeqCst)
                && names.lock().unwrap().remove(body["room"].as_str().unwrap());
            let hold = hold_reply.load(std::sync::atomic::Ordering::SeqCst);
            async move {
                if existed && hold {
                    removed.notify_one();
                    std::future::pending::<()>().await;
                }
                (
                    if existed {
                        axum::http::StatusCode::OK
                    } else {
                        axum::http::StatusCode::NOT_FOUND
                    },
                    axum::Json(serde_json::json!({})),
                )
            }
        }
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let inventory = {
        let names = names.clone();
        move |axum::Json(body): axum::Json<serde_json::Value>| {
            let name = body["names"][0].as_str().unwrap();
            let found = names.lock().unwrap().contains(name);
            let rooms: Vec<_> = found
                .then(|| serde_json::json!({"name":name}))
                .into_iter()
                .collect();
            async move { axum::Json(serde_json::json!({"rooms":rooms})) }
        }
    };
    let app = axum::Router::new()
        .route(
            "/twirp/livekit.RoomService/ListRooms",
            axum::routing::post(inventory),
        )
        .route(
            "/twirp/livekit.RoomService/DeleteRoom",
            axum::routing::post(handler),
        );
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let s = state(db.pool.clone(), endpoint.clone());
    let addr = || Address::parse(&format!("0x00000000{}", Uuid::new_v4().simple())).unwrap();
    let (a, b) = (addr(), addr());
    let private = Uuid::new_v4();
    let community = CommunityId::new();
    sqlx::query("INSERT INTO social.communities(id,name,owner_address,origin) VALUES($1,'teardown test',$2,'local')")
        .bind(community).bind(&a).execute(&db.pool).await.unwrap();
    let p = s
        .voice_db
        .create_private_call_room(private, &a, &b)
        .await
        .unwrap();
    // Ordinary joins cannot open a community room before an authorized start.
    assert!(matches!(
        s.voice_db
            .join_user_to_community_room_name(community, &a, false, false)
            .await,
        Err(voice::db::CommunityJoinError::RoomNotFound)
    ));
    let c = s
        .voice_db
        .join_user_to_community_room_name(community, &a, false, true)
        .await
        .unwrap();
    s.voice_db
        .join_user_to_community_room_name(community, &b, false, false)
        .await
        .unwrap();
    for name in [&p, &c] {
        assert!(s.voice_db.claim_room_provision(name).await.unwrap());
        assert!(
            s.voice_db
                .confirm_room(name, &format!("RM_{}", Uuid::new_v4()))
                .await
                .unwrap()
        );
        names.lock().unwrap().insert(name.clone());
    }
    sqlx::query("UPDATE social.private_voice_chat_participants SET joined_at=now()-interval '2 hours' WHERE call_id=$1")
        .bind(private).execute(&db.pool).await.unwrap();
    let mut primary = worker(&db.url, &endpoint, "retire");
    wait_for_rows(
        &db.pool,
        "SELECT count(*) FROM social.voice_rooms WHERE retired_at IS NOT NULL AND NOT media_closed",
        2,
    )
    .await;
    primary.kill().await.unwrap();
    assert_eq!(names.lock().unwrap().len(), 2);
    assert!(
        s.voice_db
            .create_pending_private_call(a.as_str(), b.as_str(), 60000)
            .await
            .unwrap()
            .started
            .is_none()
    );
    assert!(matches!(
        s.voice_db
            .join_user_to_community_room_name(community, &a, true, false)
            .await,
        Err(voice::db::CommunityJoinError::Ending)
    ));
    wait_for_rows(
        &db.pool,
        "SELECT count(*) FROM social.community_voice_chat_users",
        0,
    )
    .await;
    wait_for_rows(
        &db.pool,
        "SELECT count(*) FROM social.private_voice_chats",
        0,
    )
    .await;
    // A missing proxy route also returns 404. Positive inventory must keep the block.
    false_missing.store(true, std::sync::atomic::Ordering::SeqCst);
    voice::expire_private_voice_chats(&s).await.unwrap();
    let pending: (bool, String) = sqlx::query_as(
        "SELECT media_closed,last_failure_stage FROM social.voice_rooms WHERE room_name=$1",
    )
    .bind(&p)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(pending, (false, "media".into()));
    assert!(names.lock().unwrap().contains(&p));
    assert!(
        s.voice_db
            .create_pending_private_call(a.as_str(), b.as_str(), 60000)
            .await
            .unwrap()
            .ending
    );
    false_missing.store(false, std::sync::atomic::Ordering::SeqCst);
    sqlx::query("UPDATE social.voice_rooms SET retry_at=now()")
        .execute(&db.pool)
        .await
        .unwrap();
    let mut successor = worker(&db.url, &endpoint, "drain");
    timeout(Duration::from_secs(30), removed.notified())
        .await
        .unwrap();
    successor.kill().await.unwrap();
    hold_reply.store(false, std::sync::atomic::Ordering::SeqCst);
    wait_for_rows(
        &db.pool,
        "SELECT count(*) FROM social.voice_rooms WHERE NOT media_closed",
        2,
    )
    .await;
    // Simulate process loss after Social commits but before the worker saves
    // accounting completion. This trigger is confined to this test database.
    sqlx::raw_sql("CREATE FUNCTION public.hold_voice_checkpoint() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
        CREATE TRIGGER hold_voice_checkpoint BEFORE UPDATE OF accounted ON social.voice_rooms FOR EACH ROW EXECUTE FUNCTION public.hold_voice_checkpoint()")
        .execute(&db.pool).await.unwrap();
    sqlx::query("UPDATE social.voice_rooms SET retry_at=now()")
        .execute(&db.pool)
        .await
        .unwrap();
    voice::expire_voice_chats(&s).await.unwrap();
    assert!(names.lock().unwrap().is_empty());
    let (incarnation,at,n): (Uuid,chrono::NaiveDateTime,i64)=sqlx::query_as("SELECT incarnation,retired_at,participant_count FROM social.voice_rooms WHERE logical_id=$1 AND media_closed AND NOT accounted")
        .bind(community).fetch_one(&db.pool).await.unwrap();
    assert_eq!(n, 2);
    assert!(
        s.voice_db
            .create_pending_private_call(a.as_str(), b.as_str(), 60000)
            .await
            .unwrap()
            .started
            .is_some()
    );
    let next = s
        .voice_db
        .create_private_call_room(private, &a, &b)
        .await
        .unwrap();
    assert_ne!(p, next);
    // A Social join authorized before the old close must not reopen it.
    assert!(matches!(
        s.voice_db
            .join_user_to_community_room_name(community, &a, true, false)
            .await,
        Err(voice::db::CommunityJoinError::RoomNotFound)
    ));
    let next = s
        .voice_db
        .join_user_to_community_room_name(community, &a, true, true)
        .await
        .unwrap();
    assert_ne!(c, next);
    sqlx::raw_sql("DROP TRIGGER hold_voice_checkpoint ON social.voice_rooms; UPDATE social.voice_rooms SET retry_at=now()")
        .execute(&db.pool).await.unwrap();
    voice::expire_voice_chats(&s).await.unwrap();
    let counters:(i32,i32)=sqlx::query_as("SELECT ranking_streams_count,ranking_streams_total_participants FROM social.communities WHERE id=$1")
        .bind(community).fetch_one(&db.pool).await.unwrap();
    assert_eq!(counters, (1, 2));
    let receipts:Vec<chrono::NaiveDateTime>=sqlx::query_scalar("SELECT occurred_at FROM social.community_ranking_events WHERE kind='stream' AND community_id=$1 AND event_key=$2")
        .bind(community).bind(format!("community-streaming-ended-{incarnation}")).fetch_all(&db.pool).await.unwrap();
    assert_eq!(receipts, [at]);
    server.abort();
    db.drop().await;
}
