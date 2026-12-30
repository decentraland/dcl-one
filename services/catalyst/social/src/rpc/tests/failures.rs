//! What each call answers when its database call fails. The friends, the
//! mutual friends, the blocked users and the blocking status are a remote
//! error, where upstream answers empty lists: a client could not tell a
//! failed read from having no friends or blocks. The others answer as
//! upstream's `rpc-server/services` specs (`decentraland/social-service-ea`
//! at `fb3dcb8`) assert for a rejected component: `internalServerError` for
//! the request lists, the incoming call and a block or unblock (which tells
//! no one). The pool points at a closed port, so every query fails without a
//! database.

use tokio_util::sync::CancellationToken;

use super::*;
use crate::rpc::drpc::rpc_protocol::RemoteError;
use crate::rpc::proto::errors::InternalServerError;
use crate::rpc::service::SocialError;

fn unreachable_pool() -> PgPool {
    sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(250))
        .connect_lazy("postgres://postgres@127.0.0.1:1/unreachable")
        .unwrap()
}

fn unreachable_ctx() -> Context {
    let pool = unreachable_pool();
    test_ctx(Db::new(pool.clone()), Arc::new(FakeVoiceRooms::new(pool)))
}

const PAGE: Option<Pagination> = Some(Pagination {
    limit: 10,
    offset: 0,
});

/// The error a client is sent, which no list can be read from.
fn assert_internal<T: std::fmt::Debug>(call: &str, answer: Result<T, SocialError>) {
    let error = RemoteError::from(answer.expect_err(call));
    assert_eq!(
        (error.error_code, error.error_message.as_str()),
        (500, "Internal Server Error"),
        "{call}"
    );
}

#[tokio::test]
async fn a_failed_read_of_the_friends_or_blocks_is_an_error_not_an_empty_list() {
    let ctx = unreachable_ctx();
    let me = addr("fail0");
    let svc = SocialServiceImpl;
    let friends = GetFriendsPayload { pagination: PAGE };
    assert_internal(
        "GetFriends",
        svc.get_friends(friends, procedure_ctx(&ctx, &me, 72)).await,
    );
    let mutual = GetMutualFriendsPayload {
        user: Some(User {
            address: addr("fail7"),
        }),
        pagination: PAGE,
    };
    assert_internal(
        "GetMutualFriends",
        svc.get_mutual_friends(mutual, procedure_ctx(&ctx, &me, 77))
            .await,
    );
    let blocked = GetBlockedUsersPayload { pagination: PAGE };
    assert_internal(
        "GetBlockedUsers",
        svc.get_blocked_users(blocked, procedure_ctx(&ctx, &me, 73))
            .await,
    );
    assert_internal(
        "GetBlockingStatus",
        svc.get_blocking_status(procedure_ctx(&ctx, &me, 74)).await,
    );
}

/// Only the profiles can't be read: the lists still name every wallet, so a
/// client keeps its connection, its friends and its blocks.
#[tokio::test]
async fn unreadable_profiles_leave_the_friends_and_blocked_users_by_address() {
    let Some(pool) = scratch_pool().await else {
        return;
    };
    let db = Db::new(pool.clone());
    let ctx = Context::new(
        VoiceSettings::default(),
        db.clone(),
        Profiles::new(Some(unreachable_pool())),
        Arc::new(FakeVoiceRooms::new(pool)),
    );
    let (me, friend, blocked) = (addr("fail4"), addr("fail5"), addr("fail6"));
    let other = addr("fail8");
    for wallet in [&me, &other] {
        db.apply_friendship_action(wallet, &friend, "accept", true, None, None)
            .await
            .unwrap();
    }
    db.block_user_recording_action(&me, &blocked).await.unwrap();

    let svc = SocialServiceImpl;
    let friends = svc
        .get_friends(
            GetFriendsPayload { pagination: PAGE },
            procedure_ctx(&ctx, &me, 75),
        )
        .await
        .unwrap();
    let page = Some(PaginatedResponse { total: 1, page: 1 });
    assert_eq!(
        friends.friends,
        vec![FriendProfile {
            address: friend.clone(),
            ..Default::default()
        }]
    );
    assert_eq!(friends.pagination_data, page);
    let mutual = svc
        .get_mutual_friends(
            GetMutualFriendsPayload {
                user: Some(User {
                    address: other.clone(),
                }),
                pagination: PAGE,
            },
            procedure_ctx(&ctx, &me, 78),
        )
        .await
        .unwrap();
    assert_eq!(mutual, friends);

    let blocks = svc
        .get_blocked_users(
            GetBlockedUsersPayload { pagination: PAGE },
            procedure_ctx(&ctx, &me, 76),
        )
        .await
        .unwrap();
    let [profile] = blocks.profiles.as_slice() else {
        panic!("{blocks:?}");
    };
    assert_eq!((&profile.address, profile.name.as_str()), (&blocked, ""));
    assert!(profile.blocked_at.is_some());
    assert_eq!(blocks.pagination_data, page);

    cleanup_pair(&db, &me, &friend).await;
    cleanup_pair(&db, &other, &friend).await;
    cleanup_pair(&db, &me, &blocked).await;
}

/// Only the profiles can't be read: the streams still name the wallet of each
/// update, in the first list and after it.
#[tokio::test]
async fn unreadable_profiles_leave_the_friend_updates_by_address() {
    let Some(pool) = scratch_pool().await else {
        return;
    };
    let db = Db::new(pool.clone());
    let ctx = Context::new(
        VoiceSettings::default(),
        db.clone(),
        Profiles::new(Some(unreachable_pool())),
        Arc::new(FakeVoiceRooms::new(pool)),
    );
    let (me, friend) = (addr("fail9"), addr("faila"));
    db.apply_friendship_action(&me, &friend, "accept", true, None, None)
        .await
        .unwrap();
    ctx.topology().set_members_for_tests([friend.as_str()]);
    let by_address = || {
        Some(FriendProfile {
            address: friend.clone(),
            ..Default::default()
        })
    };
    let online = || FriendConnectivityUpdate {
        stream_closed: None,
        friend: by_address(),
        status: ConnectivityStatus::Online as i32,
    };

    let svc = SocialServiceImpl;
    let mut updates = svc
        .subscribe_to_friend_connectivity_updates(
            procedure_ctx(&ctx, &me, 79),
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert_eq!(next_update(&mut updates).await, online(), "first list");
    ctx.pubsub()
        .publish(&me, SocialEvent::FriendConnectivity(online()));
    assert_eq!(next_update(&mut updates).await, online(), "after it");

    let mut updates = svc
        .subscribe_to_friendship_updates(procedure_ctx(&ctx, &me, 80), CancellationToken::new())
        .await
        .unwrap();
    let request = FriendshipUpdate {
        stream_closed: None,
        update: Some(friendship_update::Update::Request(
            friendship_update::RequestResponse {
                friend: by_address(),
                ..Default::default()
            },
        )),
    };
    ctx.pubsub()
        .publish(&me, SocialEvent::Friendship(request.clone()));
    assert_eq!(next_update(&mut updates).await, request);
    cleanup_pair(&db, &me, &friend).await;
}

/// The first list has two pages, and the profiles' database accepts a
/// connection and then says nothing.
#[tokio::test]
async fn the_first_list_waits_once_for_profiles_that_do_not_answer() {
    let Some(pool) = scratch_pool().await else {
        return;
    };
    let silent = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!(
        "postgres://postgres@{}/silent",
        silent.local_addr().unwrap()
    );
    let reads = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counted = reads.clone();
    let server = tokio::spawn(async move {
        let mut open = Vec::new();
        while let Ok((socket, _)) = silent.accept().await {
            counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            open.push(socket);
        }
    });
    let profiles = sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(250))
        .connect_lazy(&url)
        .unwrap();
    let ctx = Context::new(
        VoiceSettings::default(),
        Db::new(pool.clone()),
        Profiles::new(Some(profiles)),
        Arc::new(FakeVoiceRooms::new(pool.clone())),
    );
    let me = addr("failb");
    let mut friends: Vec<String> = (0..257).map(|n| addr(&format!("failc{n}"))).collect();
    friends.sort();
    sqlx::query(
        "INSERT INTO social.friendships (id, address_requester, address_requested, is_active, last_action, last_actor) \
         SELECT gen_random_uuid(), $1, friend, true, 'accept', $1 FROM unnest($2::text[]) AS friend",
    )
    .bind(&me)
    .bind(&friends)
    .execute(&pool)
    .await
    .unwrap();
    ctx.topology()
        .set_members_for_tests(friends.iter().map(String::as_str));

    let mut updates = SocialServiceImpl
        .subscribe_to_friend_connectivity_updates(
            procedure_ctx(&ctx, &me, 81),
            CancellationToken::new(),
        )
        .await
        .unwrap();
    for friend in &friends {
        let update = next_update(&mut updates).await;
        assert_eq!(update.friend.unwrap().address, *friend);
    }
    assert_eq!(reads.load(std::sync::atomic::Ordering::SeqCst), 1);
    server.abort();
    sqlx::query("DELETE FROM social.friendships WHERE address_requester = $1")
        .bind(&me)
        .execute(&pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn the_other_failed_calls_answer_as_upstream_does() {
    let ctx = unreachable_ctx();
    let me = addr("fail1");
    let other = addr("fail2");
    let svc = SocialServiceImpl;

    for incoming in [true, false] {
        let payload = GetFriendshipRequestsPayload { pagination: PAGE };
        let pctx = procedure_ctx(&ctx, &me, 63);
        let answer = if incoming {
            svc.get_pending_friendship_requests(payload, pctx).await
        } else {
            svc.get_sent_friendship_requests(payload, pctx).await
        }
        .unwrap();
        assert_eq!(
            answer.response,
            Some(
                paginated_friendship_requests_response::Response::InternalServerError(
                    InternalServerError { message: None }
                )
            ),
            "incoming {incoming}"
        );
        assert_eq!(answer.pagination_data, None);
    }

    let mut to_other = ctx.pubsub().subscribe(&other);
    let user = || {
        Some(User {
            address: other.clone(),
        })
    };
    let block = svc
        .block_user(
            BlockUserPayload { user: user() },
            procedure_ctx(&ctx, &me, 67),
        )
        .await
        .unwrap();
    assert!(
        matches!(
            block.response,
            Some(block_user_response::Response::InternalServerError(_))
        ),
        "{block:?}"
    );
    let unblock = svc
        .unblock_user(
            UnblockUserPayload { user: user() },
            procedure_ctx(&ctx, &me, 68),
        )
        .await
        .unwrap();
    assert!(
        matches!(
            unblock.response,
            Some(unblock_user_response::Response::InternalServerError(_))
        ),
        "{unblock:?}"
    );
    assert!(
        to_other.try_recv().is_err(),
        "a failed write told the other party"
    );

    let incoming = svc
        .get_incoming_private_voice_chat_request(procedure_ctx(&ctx, &me, 66))
        .await
        .unwrap();
    assert!(
        matches!(
            incoming.response,
            Some(
                get_incoming_private_voice_chat_request_response::Response::InternalServerError(_)
            )
        ),
        "{incoming:?}"
    );
}

/// Voice procedures keep source application error arms on dependency failure;
/// community voice answers its fixed handler message rather than a RemoteError.
#[tokio::test]
async fn voice_dependency_failures_use_application_error_arms() {
    let ctx = unreachable_ctx();
    let me = addr("fail3");
    let svc = SocialServiceImpl;
    let end = svc
        .end_private_voice_chat(
            EndPrivateVoiceChatPayload {
                call_id: Uuid::new_v4().to_string(),
            },
            procedure_ctx(&ctx, &me, 69),
        )
        .await
        .unwrap();
    assert!(matches!(
        end.response,
        Some(end_private_voice_chat_response::Response::InternalServerError(_))
    ));
    let community = svc
        .start_community_voice_chat(
            StartCommunityVoiceChatPayload {
                community_id: Uuid::new_v4().to_string(),
            },
            procedure_ctx(&ctx, &me, 70),
        )
        .await
        .unwrap();
    assert!(matches!(community.response,
        Some(start_community_voice_chat_response::Response::InternalServerError(error))
        if error.message.as_deref()==Some("Failed to start community voice chat")
    ));
}

/// Gatekeeper execution errors propagate through all shared operations. An
/// unsuccessful end publishes no ENDED notification (upstream
/// community-voice.ts:323-366; moderation.ts awaits every executor call).
#[tokio::test]
async fn community_executor_failures_are_reported_and_do_not_announce_an_end() {
    use crate::comms::gatekeeper::voice::rooms::NoVoiceRuntime;
    use crate::rpc::service::{Refusal, ops};

    let Some(pool) = scratch_pool().await else {
        return;
    };
    let owner = addr("vfowner");
    let community = seed_community(&pool, true, &owner, "owner").await;
    let cid = community.to_string();
    let ctx = test_ctx(Db::new(pool.clone()), Arc::new(NoVoiceRuntime));
    let mut updates = ctx.pubsub().subscribe(&owner);
    for (action, result) in [
        (
            "raise",
            ops::request_to_speak(&ctx, &owner, &cid, true).await,
        ),
        (
            "lower",
            ops::request_to_speak(&ctx, &owner, &cid, false).await,
        ),
        (
            "promote",
            ops::set_speaker(&ctx, &owner, &cid, &owner, true)
                .await
                .map(|_| ()),
        ),
        (
            "demote",
            ops::set_speaker(&ctx, &owner, &cid, &owner, false)
                .await
                .map(|_| ()),
        ),
        ("kick", ops::kick_player(&ctx, &owner, &cid, &owner).await),
        (
            "mute",
            ops::mute_speaker(&ctx, &owner, &cid, &owner, true).await,
        ),
        (
            "reject",
            ops::reject_speak_request(&ctx, &owner, &cid, &owner).await,
        ),
        (
            "end",
            ops::end_community_voice_chat(&ctx, &owner, &cid).await,
        ),
    ] {
        assert!(
            matches!(result, Err(Refusal::Internal(_))),
            "{action}: {result:?}"
        );
    }
    let end = SocialServiceImpl
        .end_community_voice_chat(
            EndCommunityVoiceChatPayload { community_id: cid },
            procedure_ctx(&ctx, &owner, 71),
        )
        .await
        .unwrap();
    assert!(
        matches!(
            end.response,
            Some(end_community_voice_chat_response::Response::InternalServerError(_))
        ),
        "{end:?}"
    );
    assert!(
        updates.try_recv().is_err(),
        "failed execution announced an end"
    );
    drop_community(&pool, community).await;
}
