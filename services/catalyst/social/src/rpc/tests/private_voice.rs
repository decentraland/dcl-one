//! Private voice calls through the RPC handlers, the cases of upstream's
//! `logic/voice-logic.spec.ts` and the private-voice `rpc-server/services`
//! specs (`decentraland/social-service-ea` at `fb3dcb8`) Catalyst implements
//! but the call-flow test does not reach: the caller's own privacy, a
//! self-call in another case, the not-found answers, whose grant each party
//! receives, the incoming request, a disconnect and the expiry sweep.

use tokio::sync::broadcast::Receiver;

use super::*;

struct Rig {
    db: Db,
    ctx: Context,
}

impl Rig {
    async fn new() -> Option<Self> {
        let pool = scratch_pool().await?;
        let db = Db::new(pool.clone());
        let ctx = test_ctx(db.clone(), Arc::new(FakeVoiceRooms::new(pool)));
        Some(Self { db, ctx })
    }

    async fn start(&self, me: &str, callee: &str) -> start_private_voice_chat_response::Response {
        SocialServiceImpl
            .start_private_voice_chat(
                StartPrivateVoiceChatPayload {
                    callee: Some(User {
                        address: callee.to_string(),
                    }),
                },
                procedure_ctx(&self.ctx, me, 51),
            )
            .await
            .unwrap()
            .response
            .unwrap()
    }

    async fn call(&self, caller: &str, callee: &str) -> String {
        match self.start(caller, callee).await {
            start_private_voice_chat_response::Response::Ok(ok) => ok.call_id,
            other => panic!("{other:?}"),
        }
    }

    async fn accept(
        &self,
        me: &str,
        call_id: &str,
    ) -> accept_private_voice_chat_response::Response {
        SocialServiceImpl
            .accept_private_voice_chat(
                AcceptPrivateVoiceChatPayload {
                    call_id: call_id.to_string(),
                },
                procedure_ctx(&self.ctx, me, 52),
            )
            .await
            .unwrap()
            .response
            .unwrap()
    }

    async fn reject(
        &self,
        me: &str,
        call_id: &str,
    ) -> reject_private_voice_chat_response::Response {
        SocialServiceImpl
            .reject_private_voice_chat(
                RejectPrivateVoiceChatPayload {
                    call_id: call_id.to_string(),
                },
                procedure_ctx(&self.ctx, me, 53),
            )
            .await
            .unwrap()
            .response
            .unwrap()
    }

    async fn end(&self, me: &str, call_id: &str) -> end_private_voice_chat_response::Response {
        SocialServiceImpl
            .end_private_voice_chat(
                EndPrivateVoiceChatPayload {
                    call_id: call_id.to_string(),
                },
                procedure_ctx(&self.ctx, me, 54),
            )
            .await
            .unwrap()
            .response
            .unwrap()
    }

    async fn incoming(
        &self,
        me: &str,
    ) -> get_incoming_private_voice_chat_request_response::Response {
        SocialServiceImpl
            .get_incoming_private_voice_chat_request(procedure_ctx(&self.ctx, me, 55))
            .await
            .unwrap()
            .response
            .unwrap()
    }

    async fn calls_between(&self, a: &str, b: &str) -> i64 {
        sqlx::query_scalar(
            "SELECT count(*) FROM social.private_voice_chats \
             WHERE (caller_address = $1 AND callee_address = $2) OR (caller_address = $2 AND callee_address = $1)",
        )
        .bind(a)
        .bind(b)
        .fetch_one(self.db.pool())
        .await
        .unwrap()
    }

    async fn forget(&self, wallets: &[&str]) {
        for w in wallets {
            sqlx::query("DELETE FROM social.private_voice_chats WHERE caller_address = $1 OR callee_address = $1")
                .bind(w)
                .execute(self.db.pool())
                .await
                .unwrap();
            sqlx::query("DELETE FROM social.user_settings WHERE address = $1")
                .bind(w)
                .execute(self.db.pool())
                .await
                .unwrap();
        }
    }
}

fn voice_updates(rx: &mut Receiver<Arc<SocialEvent>>) -> Vec<PrivateVoiceChatUpdate> {
    std::iter::from_fn(|| rx.try_recv().ok())
        .filter_map(|e| match e.as_ref() {
            SocialEvent::PrivateVoice(u) => Some(u.clone()),
            _ => None,
        })
        .collect()
}

fn checksummed(a: &str) -> String {
    a.to_uppercase().replacen("0X", "0x", 1)
}

/// The caller's own `only_friends` refuses a stranger and admits a friend; a
/// self-call is refused in any letter case; a refused start writes no call.
#[tokio::test]
async fn a_start_follows_the_callers_privacy_and_refuses_yourself() {
    let Some(rig) = Rig::new().await else {
        return;
    };
    let _turn = VOICE_TABLE.lock().await;
    let (caller, callee) = (addr("pvc1"), addr("pvc2"));
    assert!(matches!(
        rig.start(&caller, &checksummed(&caller)).await,
        start_private_voice_chat_response::Response::ForbiddenError(_)
    ));
    rig.db
        .upsert_social_settings(&caller, Some("only_friends"), None, None)
        .await
        .unwrap();
    match rig.start(&caller, &callee).await {
        start_private_voice_chat_response::Response::ForbiddenError(e) => assert_eq!(
            e.message.as_deref(),
            Some(
                "The callee or the caller are not accepting voice calls from users that are not friends"
            )
        ),
        other => panic!("{other:?}"),
    }
    rig.db.block_user(&callee, &caller).await.unwrap();
    assert!(matches!(
        rig.start(&caller, &callee).await,
        start_private_voice_chat_response::Response::ForbiddenError(_)
    ));
    assert_eq!(
        rig.calls_between(&caller, &callee).await,
        0,
        "a refused start writes no call"
    );
    rig.db.unblock_user(&callee, &caller).await.unwrap();
    rig.db
        .apply_friendship_action(&caller, &callee, "accept", true, None, None)
        .await
        .unwrap();
    rig.call(&caller, &callee).await;
    rig.forget(&[&caller, &callee]).await;
    cleanup_pair(&rig.db, &caller, &callee).await;
}

/// Unknown ids answer not found (accept, reject, end); a second reject of
/// the same call too; malformed identifiers retain PostgreSQL syntax errors
/// inside application internal-server-error oneofs.
#[tokio::test]
async fn an_unknown_call_is_not_found() {
    let Some(rig) = Rig::new().await else {
        return;
    };
    let _turn = VOICE_TABLE.lock().await;
    let (caller, callee) = (addr("pvn1"), addr("pvn2"));
    let unknown = Uuid::new_v4().to_string();
    assert!(matches!(
        rig.accept(&callee, &unknown).await,
        accept_private_voice_chat_response::Response::NotFound(_)
    ));
    assert!(matches!(
        rig.reject(&callee, &unknown).await,
        reject_private_voice_chat_response::Response::NotFound(_)
    ));
    assert!(matches!(
        rig.end(&callee, &unknown).await,
        end_private_voice_chat_response::Response::NotFound(_)
    ));
    assert!(matches!(
        rig.accept(&callee, "not-a-uuid").await,
        accept_private_voice_chat_response::Response::InternalServerError(_)
    ));
    assert!(matches!(
        rig.reject(&callee, "not-a-uuid").await,
        reject_private_voice_chat_response::Response::InternalServerError(_)
    ));

    let call_id = rig.call(&caller, &callee).await;
    assert!(matches!(
        rig.reject(&callee, &call_id).await,
        reject_private_voice_chat_response::Response::Ok(_)
    ));
    assert!(matches!(
        rig.reject(&callee, &call_id).await,
        reject_private_voice_chat_response::Response::NotFound(_)
    ));
    rig.forget(&[&caller, &callee]).await;
}

/// Only the callee rejects (upstream `voice.ts:156-157`) and only a party
/// ends (`voice.ts:189-191`): anyone else holding the id gets the unknown
/// call's not-found, the call stays and nobody is told. The callee rejects and
/// either party ends as before.
#[tokio::test]
async fn only_the_callee_rejects_and_only_a_party_ends() {
    let Some(rig) = Rig::new().await else {
        return;
    };
    let _turn = VOICE_TABLE.lock().await;
    let (caller, callee, stranger) = (addr("pvp1"), addr("pvp2"), addr("pvp3"));
    let call_id = rig.call(&caller, &callee).await;
    let (mut to_caller, mut to_callee) = (
        rig.ctx.pubsub().subscribe(&caller),
        rig.ctx.pubsub().subscribe(&callee),
    );
    let refused_rejects = [
        rig.reject(&stranger, &call_id).await,
        rig.reject(&caller, &call_id).await,
    ];
    let refused_end = rig.end(&stranger, &call_id).await;
    let left = rig.calls_between(&caller, &callee).await;
    let heard = voice_updates(&mut to_caller).len() + voice_updates(&mut to_callee).len();
    let rejected = rig.reject(&callee, &call_id).await;
    let mut ended = Vec::new();
    for party in [&caller, &callee] {
        let id = rig.call(&caller, &callee).await;
        ended.push(rig.end(party, &id).await);
    }
    let after = rig.calls_between(&caller, &callee).await;
    rig.forget(&[&caller, &callee, &stranger]).await;
    for refused in &refused_rejects {
        assert!(
            matches!(
                refused,
                reject_private_voice_chat_response::Response::NotFound(_)
            ),
            "{refused:?}"
        );
    }
    assert!(
        matches!(
            refused_end,
            end_private_voice_chat_response::Response::NotFound(_)
        ),
        "{refused_end:?}"
    );
    assert_eq!(left, 1, "a refused reject or end deleted the call");
    assert_eq!(heard, 0, "a refused reject or end told a party");
    assert!(
        matches!(
            rejected,
            reject_private_voice_chat_response::Response::Ok(_)
        ),
        "{rejected:?}"
    );
    for answer in &ended {
        assert!(
            matches!(answer, end_private_voice_chat_response::Response::Ok(_)),
            "{answer:?}"
        );
    }
    assert_eq!(after, 0);
}

/// Each party receives its own grant: the callee in the response, the caller
/// in ACCEPTED; the incoming request names the caller until it is answered.
#[tokio::test]
async fn each_party_gets_its_own_grant_and_the_callee_sees_the_incoming_call() {
    let Some(rig) = Rig::new().await else {
        return;
    };
    let _turn = VOICE_TABLE.lock().await;
    let (caller, callee) = (addr("pva1"), addr("pva2"));
    assert!(matches!(
        rig.incoming(&callee).await,
        get_incoming_private_voice_chat_request_response::Response::NotFound(_)
    ));
    let call_id = rig.call(&caller, &callee).await;
    match rig.incoming(&callee).await {
        get_incoming_private_voice_chat_request_response::Response::Ok(ok) => {
            assert_eq!(ok.call_id, call_id);
            assert_eq!(ok.caller.unwrap().address, caller);
        }
        other => panic!("{other:?}"),
    }
    let mut to_caller = rig.ctx.pubsub().subscribe(&caller);
    match rig.accept(&callee, &call_id).await {
        accept_private_voice_chat_response::Response::Ok(ok) => {
            assert_eq!(ok.call_id, call_id);
            let url = ok.credentials.unwrap().connection_url;
            assert!(url.ends_with(&format!("for={callee}")), "{url}");
        }
        other => panic!("{other:?}"),
    }
    let updates = voice_updates(&mut to_caller);
    assert_eq!(updates.len(), 1);
    assert_eq!(
        updates[0].status,
        PrivateVoiceChatStatus::VoiceChatAccepted as i32
    );
    let url = &updates[0].credentials.as_ref().unwrap().connection_url;
    assert!(url.ends_with(&format!("for={caller}")), "{url}");
    assert!(updates[0].caller.is_none());
    assert!(updates[0].callee.is_none());
    assert!(matches!(
        rig.incoming(&callee).await,
        get_incoming_private_voice_chat_request_response::Response::NotFound(_)
    ));
    assert!(matches!(
        rig.accept(&callee, &call_id).await,
        accept_private_voice_chat_response::Response::NotFound(_)
    ));
    assert!(matches!(
        rig.reject(&callee, &call_id).await,
        reject_private_voice_chat_response::Response::NotFound(_)
    ));
    rig.forget(&[&caller, &callee]).await;
}

/// The caller dropping its last socket ends the pending call and tells the callee.
#[tokio::test]
async fn a_caller_that_disconnects_ends_the_call_for_the_callee() {
    let Some(rig) = Rig::new().await else {
        return;
    };
    let _turn = VOICE_TABLE.lock().await;
    let (caller, callee) = (addr("pvd1"), addr("pvd2"));
    rig.ctx.end_private_voice_chat_on_disconnect(&caller).await;
    let call_id = rig.call(&caller, &callee).await;
    let mut to_callee = rig.ctx.pubsub().subscribe(&callee);
    rig.ctx.end_private_voice_chat_on_disconnect(&caller).await;
    let updates = voice_updates(&mut to_callee);
    assert!(
        updates
            .iter()
            .any(|u| u.call_id == call_id
                && u.status == PrivateVoiceChatStatus::VoiceChatEnded as i32),
        "{updates:?}"
    );
    assert_eq!(rig.calls_between(&caller, &callee).await, 0);
    rig.forget(&[&caller, &callee]).await;
}

/// The sweep pages through every expired call, one batch at a time, and
/// tells both parties of each.
#[tokio::test]
async fn the_expiry_sweep_pages_through_and_tells_both_parties() {
    let Some(rig) = Rig::new().await else {
        return;
    };
    let _turn = VOICE_TABLE.lock().await;
    let voice_db = VoiceDb::new(rig.db.pool().clone(), Default::default());
    let mut pairs = Vec::new();
    for i in 0..3 {
        let (caller, callee) = (addr(&format!("pve{i}a")), addr(&format!("pve{i}b")));
        let id = voice_db
            .seed_pending_private_call(&caller, &callee)
            .await
            .unwrap();
        backdate(&rig.db, id, EXPIRATION_MS + 3_600_000).await;
        let rx = (
            rig.ctx.pubsub().subscribe(&caller),
            rig.ctx.pubsub().subscribe(&callee),
        );
        pairs.push((id, caller, callee, rx));
    }
    let mut swept = 0;
    for _ in 0..100 {
        let batch = rig
            .ctx
            .sweep_private_voice_chats_if_due(EXPIRATION_MS, 1)
            .await
            .unwrap();
        if batch == 0 {
            break;
        }
        assert_eq!(batch, 1);
        swept += batch;
    }
    assert!(swept >= 3, "{swept}");
    for (id, caller, callee, (mut to_caller, mut to_callee)) in pairs {
        for rx in [&mut to_caller, &mut to_callee] {
            let updates = voice_updates(rx);
            assert!(
                updates.iter().any(|u| u.call_id == id.to_string()
                    && u.status == PrivateVoiceChatStatus::VoiceChatExpired as i32),
                "{updates:?}"
            );
        }
        assert!(!call_exists(&rig.db, id).await);
        rig.forget(&[&caller, &callee]).await;
    }
}

/// Upstream's start handler (community rooms) and `isUserInAVoiceChat`
/// (another private room): either party already in a room is a conflict
/// that names it, and no call is written.
#[tokio::test]
async fn either_party_already_in_a_voice_room_is_a_conflict_naming_it() {
    let Some(rig) = Rig::new().await else {
        return;
    };
    let _turn = VOICE_TABLE.lock().await;
    let pool = rig.db.pool().clone();
    let (caller, callee, owner, third) = (addr("pvr1"), addr("pvr2"), addr("pvr3"), addr("pvr4"));
    let conflict = |answer: start_private_voice_chat_response::Response| match answer {
        start_private_voice_chat_response::Response::ConflictingError(e) => {
            e.message.unwrap_or_default()
        }
        other => panic!("{other:?}"),
    };

    let community = seed_community(&pool, true, &owner, "owner").await;
    for (who, message) in [
        (
            &caller,
            "Cannot start private voice chat while in a community voice chat",
        ),
        (
            &callee,
            "Cannot start private voice chat: the callee is in a community voice chat",
        ),
    ] {
        sqlx::query("INSERT INTO social.community_voice_chat_users (community_id, address, status) VALUES ($1, $2, 'connected')")
            .bind(community)
            .bind(who)
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(conflict(rig.start(&caller, &callee).await), message);
        sqlx::query("DELETE FROM social.community_voice_chat_users WHERE community_id = $1")
            .bind(community)
            .execute(&pool)
            .await
            .unwrap();
    }
    drop_community(&pool, community).await;

    let voice_db = VoiceDb::new(pool.clone(), Default::default());
    for who in [&callee, &caller] {
        // An older call of `who`, past the busy window, whose room they are in.
        let id = voice_db
            .seed_pending_private_call(who, &third)
            .await
            .unwrap();
        backdate(&rig.db, id, EXPIRATION_MS + 3_600_000).await;
        sqlx::query("INSERT INTO social.private_voice_chat_participants (call_id, address, status) VALUES ($1, $2, 'connected')")
            .bind(id)
            .bind(who)
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(
            conflict(rig.start(&caller, &callee).await),
            format!("One of the users is already in a voice chat: {who}")
        );
        sqlx::query("DELETE FROM social.private_voice_chats WHERE id = $1")
            .bind(id)
            .execute(&pool)
            .await
            .unwrap();
    }
    assert_eq!(rig.calls_between(&caller, &callee).await, 0);
    rig.forget(&[&caller, &callee, &third]).await;
}

/// Block and privacy authorization precede presence disclosure (upstream
/// social-service-ea@b6b2cef voice.ts:48-68), whichever party is in a room.
#[tokio::test]
async fn privacy_denial_hides_either_partys_community_call_presence() {
    let Some(rig) = Rig::new().await else {
        return;
    };
    let _turn = VOICE_TABLE.lock().await;
    let (caller, callee, owner) = (addr("pvpr1"), addr("pvpr2"), addr("pvpr3"));
    let community = seed_community(rig.db.pool(), true, &owner, "owner").await;
    let mut updates = rig.ctx.pubsub().subscribe(&callee);
    for occupant in [&caller, &callee] {
        sqlx::query("INSERT INTO social.community_voice_chat_users (community_id, address, status) VALUES ($1, $2, 'connected')")
            .bind(community).bind(occupant).execute(rig.db.pool()).await.unwrap();
        for restricted in [&caller, &callee] {
            for who in [&caller, &callee] {
                rig.db
                    .upsert_social_settings(
                        who,
                        Some(if who == restricted {
                            "only_friends"
                        } else {
                            "all"
                        }),
                        None,
                        None,
                    )
                    .await
                    .unwrap();
            }
            match rig.start(&caller, &callee).await {
                start_private_voice_chat_response::Response::ForbiddenError(error) => {
                    assert_eq!(
                        error.message.as_deref(),
                        Some(
                            "The callee or the caller are not accepting voice calls from users that are not friends"
                        )
                    );
                }
                other => panic!("{other:?}"),
            }
            assert_eq!(rig.calls_between(&caller, &callee).await, 0);
            assert!(updates.try_recv().is_err());
        }
        sqlx::query("DELETE FROM social.community_voice_chat_users WHERE community_id = $1")
            .bind(community)
            .execute(rig.db.pool())
            .await
            .unwrap();
    }
    drop_community(rig.db.pool(), community).await;
    rig.forget(&[&caller, &callee]).await;
}

/// The start's refusal messages: a self-call and a blocked pair answer the
/// not-friends message, as upstream's `VoiceChatNotAllowedError`
/// (`src/logic/voice/voice.ts:36-58`, `src/logic/voice/errors.ts:1-5` at
/// `b6b2cef`).
#[tokio::test]
async fn a_refused_start_says_why() {
    let Some(rig) = Rig::new().await else {
        return;
    };
    let _turn = VOICE_TABLE.lock().await;
    let (caller, callee) = (addr("pvm1"), addr("pvm2"));
    let message = |answer: start_private_voice_chat_response::Response| match answer {
        start_private_voice_chat_response::Response::InvalidRequest(e) => e.message,
        start_private_voice_chat_response::Response::ForbiddenError(e) => e.message,
        other => panic!("{other:?}"),
    };
    assert_eq!(
        message(rig.start(&caller, " ").await).as_deref(),
        Some("Callee address is missing in the request payload")
    );
    let not_allowed = Some(
        "The callee or the caller are not accepting voice calls from users that are not friends",
    );
    assert_eq!(
        message(rig.start(&caller, &caller).await).as_deref(),
        not_allowed
    );
    rig.db.block_user(&caller, &callee).await.unwrap();
    assert_eq!(
        message(rig.start(&caller, &callee).await).as_deref(),
        not_allowed
    );
    cleanup_pair(&rig.db, &caller, &callee).await;
    rig.forget(&[&caller, &callee]).await;
}

/// Upstream `parseEmittedUpdateToPrivateVoiceChatUpdate`
/// (`subscribe-to-private-voice-chat-updates.ts:36-41` at `b6b2cef`): an
/// update names the caller on REQUESTED only and never the callee; and an end
/// tells only the party that did not end it (`src/logic/voice/voice.ts:203-208`).
#[tokio::test]
async fn updates_name_the_caller_of_a_request_only_and_an_end_tells_the_other_party() {
    let Some(rig) = Rig::new().await else {
        return;
    };
    let _turn = VOICE_TABLE.lock().await;
    let (caller, callee) = (addr("pvu1"), addr("pvu2"));
    let subscribe = |me: &str| {
        let pctx = procedure_ctx(&rig.ctx, me, rand_id());
        async move {
            SocialServiceImpl
                .subscribe_to_private_voice_chat_updates(pctx, Default::default())
                .await
                .unwrap()
        }
    };
    let (mut to_caller, mut to_callee) = (subscribe(&caller).await, subscribe(&callee).await);
    let call_id = rig.call(&caller, &callee).await;
    let requested = next_update(&mut to_callee).await;
    assert_eq!(
        requested.status,
        PrivateVoiceChatStatus::VoiceChatRequested as i32
    );
    assert_eq!(requested.caller.map(|u| u.address), Some(caller.clone()));
    assert!(requested.callee.is_none());
    assert!(matches!(
        rig.end(&caller, &call_id).await,
        end_private_voice_chat_response::Response::Ok(_)
    ));
    let ended = next_update(&mut to_callee).await;
    assert_eq!(ended.status, PrivateVoiceChatStatus::VoiceChatEnded as i32);
    assert!(
        ended.caller.is_none() && ended.callee.is_none(),
        "{ended:?}"
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(100), to_caller.next())
            .await
            .is_err(),
        "the ender hears nothing"
    );
    rig.forget(&[&caller, &callee]).await;
}

fn rand_id() -> u32 {
    static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(20_000);
    NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

/// Replays actual pinned voice-db/domain/RPC executions, including PostgreSQL's
/// permissive UUID input forms and the stricter privileged media identifier guard.
#[tokio::test]
async fn private_identifier_wire_and_pending_side_effects_match_executed_upstream() {
    let Some(rig) = Rig::new().await else {
        return;
    };
    let _turn = VOICE_TABLE.lock().await;
    let fixture: serde_json::Value = serde_json::from_str(include_str!(concat!(
        env!("DCL_ONE_ROOT"),
        "/services/catalyst/tests/fixtures/conformance/social/private-id-source-cases.json"
    )))
    .unwrap();
    let a = fixture["caller"].as_str().unwrap();
    let b = fixture["target"].as_str().unwrap();
    let call: Uuid = fixture["call"].as_str().unwrap().parse().unwrap();
    assert_eq!(fixture["cases"].as_array().unwrap().len(), 48);
    // Query-only warm samples separate the extra UUID-boundary round trip from
    // the domain/media operation; this is an observation, not a timing gate.
    let mut cast_micros = Vec::with_capacity(128);
    for _ in 0..128 {
        let at = std::time::Instant::now();
        let parsed: Uuid = sqlx::query_scalar("SELECT $1::text::uuid")
            .bind(call.to_string())
            .fetch_one(rig.db.pool())
            .await
            .unwrap();
        assert_eq!(parsed, call);
        cast_micros.push(at.elapsed().as_micros());
    }
    cast_micros.sort_unstable();
    println!(
        "RPC UUID cast query128samples: p50={}us p95={}us max={}us",
        cast_micros[64], cast_micros[121], cast_micros[127]
    );
    for case in fixture["cases"].as_array().unwrap() {
        let label = case["id"].as_str().unwrap();
        sqlx::query("DELETE FROM social.private_voice_chats WHERE id=$1")
            .bind(call)
            .execute(rig.db.pool())
            .await
            .unwrap();
        if case["pending"].as_bool().unwrap() {
            sqlx::query("INSERT INTO social.private_voice_chats(id,caller_address,callee_address) VALUES($1,$2,$3)")
                .bind(call).bind(a).bind(b).execute(rig.db.pool()).await.unwrap();
        }
        let mut one = rig.ctx.pubsub().subscribe(a);
        let mut two = rig.ctx.pubsub().subscribe(b);
        let actor = case["caller"].as_str().unwrap();
        let id = case["call_id"].as_str().unwrap();
        let bytes = match case["method"].as_str().unwrap() {
            "accept" => AcceptPrivateVoiceChatResponse {
                response: Some(rig.accept(actor, id).await),
            }
            .encode_to_vec(),
            "reject" => RejectPrivateVoiceChatResponse {
                response: Some(rig.reject(actor, id).await),
            }
            .encode_to_vec(),
            "end" => EndPrivateVoiceChatResponse {
                response: Some(rig.end(actor, id).await),
            }
            .encode_to_vec(),
            other => panic!("unknown source operation {other}"),
        };
        assert_eq!(
            hex::encode(bytes),
            case["expected_hex"].as_str().unwrap(),
            "{label}"
        );
        // Accepted rows also own media facts in the destination. Compare the
        // source's pending-intent relation, excluding accepted media membership.
        let remaining: i64 = sqlx::query_scalar("SELECT count(*) FROM social.private_voice_chats c WHERE id=$1 AND NOT EXISTS(SELECT 1 FROM social.private_voice_chat_participants p WHERE p.call_id=c.id)")
            .bind(call).fetch_one(rig.db.pool()).await.unwrap();
        assert_eq!(
            remaining,
            case["remaining_rows"].as_i64().unwrap(),
            "{label}"
        );
        let actual: Vec<_> = [&mut one, &mut two]
            .into_iter()
            .flat_map(|rx| {
                let mut updates = Vec::new();
                while let Ok(event) = rx.try_recv() {
                    updates.push(event);
                }
                updates
            })
            .collect();
        let expected = case["updates"].as_array().unwrap();
        assert_eq!(
            actual.len(),
            expected.len(),
            "{label}: mutation event count"
        );
        for (actual, expected) in actual.iter().zip(expected) {
            let SocialEvent::PrivateVoice(update) = &**actual else {
                panic!("wrong mutation event");
            };
            assert_eq!(
                update.call_id,
                expected["callId"].as_str().unwrap(),
                "{label}: raw call spelling"
            );
            let status = match expected["status"].as_str().unwrap() {
                "accepted" => PrivateVoiceChatStatus::VoiceChatAccepted,
                "rejected" => PrivateVoiceChatStatus::VoiceChatRejected,
                "ended" => PrivateVoiceChatStatus::VoiceChatEnded,
                other => panic!("unexpected source status {other}"),
            };
            assert_eq!(update.status, status as i32, "{label}");
        }
    }
    sqlx::query("DELETE FROM social.private_voice_chats WHERE id=$1")
        .bind(call)
        .execute(rig.db.pool())
        .await
        .unwrap();
}
