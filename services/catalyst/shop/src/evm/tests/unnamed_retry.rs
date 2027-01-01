use super::*;
use std::sync::atomic::Ordering;

use super::super::replay::{Admission, Previous, SignedCall};
use super::super::transaction::TransactionData;

#[tokio::test]
async fn two_replicas_share_one_forward_and_one_quota_row() {
    let Some(pool) = crate::db::scratch::isolated_pool(8).await else {
        return;
    };
    seed_collection(&pool, COLLECTION).await;
    let (url, forwards) = spawn_counting_upstream(
        r#"{"ok":true,"txHash":"0x00000000000000000000000000000000000000000000000000000000000000ab"}"#,
    ).await;
    let (chain, _) = spawn_fake_chain().await;
    let replica = || {
        router(state(
            pool.clone(),
            Settings {
                transactions_upstream_url: Some(url.clone()),
                polygon_rpc_url: Some(chain.clone()),
                ..Settings::for_tests()
            },
        ))
    };
    let (a, b) = (replica(), replica());
    let key = PrivateKeySigner::random();
    let user = format!("{:#x}", key.address());
    let call = signed_split_calldata(&key, FS);
    let (left, right) = tokio::join!(
        post_transaction(&a, &user, COLLECTION, &call),
        post_transaction(&b, &user, COLLECTION, &call)
    );
    assert!(left.0 == 200 || right.0 == 200, "{left:?} {right:?}");
    for (status, response) in [left, right] {
        assert!(matches!(status, 200 | 409), "{response}");
        assert!(response.get("not_sent").is_none());
    }
    let uppercase = format!("0x{}", call[2..].to_ascii_uppercase());
    let (status, response) = post_transaction(&b, &user, COLLECTION, &uppercase).await;
    assert_eq!(status, 200, "{response}");
    assert_eq!(response["deduplicated"], true);
    assert_eq!(response["txHash"], format!("0x{:064x}", 0xab));
    assert_eq!(forwards.load(Ordering::SeqCst), 1);
    assert_eq!(row_count(&pool, &user).await, 1);
}

/// An admission waits for a reservation of its wallet, and not for a lock that
/// another part takes on the wallet's address.
#[tokio::test]
async fn an_admission_waits_for_the_wallets_quota_alone() {
    let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
        return;
    };
    let user = unique_address();
    let tx = TransactionData {
        from: user.clone(),
        params: vec![COLLECTION.to_owned(), split_sig_calldata(&user)],
    };
    let begin = || SignedCall::begin(&pool, 137, &tx, true);
    let mut other = pool.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1))")
        .bind(&user)
        .execute(&mut *other)
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(10), begin())
        .await
        .expect("it does not wait")
        .unwrap();
    let mut quota = pool.begin().await.unwrap();
    super::super::replay::lock_wallet(&mut quota, &user)
        .await
        .unwrap();
    let waiting = tokio::time::timeout(Duration::from_millis(500), begin()).await;
    assert!(waiting.is_err(), "it waits for the reservation");
}

#[tokio::test]
async fn release_and_expiry_allow_revalidation_but_a_failed_hash_is_never_success() {
    let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
        return;
    };
    let tc = component(pool.clone());
    let user = unique_address();
    let sender = sender(&user);
    let tx = TransactionData {
        from: user,
        params: vec![COLLECTION.to_owned(), split_sig_calldata(sender.as_str())],
    };
    let begin = || SignedCall::begin(&pool, 137, &tx, true);
    let Admission::Validate(key) = begin().await.unwrap() else {
        panic!()
    };
    tc.reserve(
        10,
        None,
        &sender,
        "first",
        137,
        COLLECTION,
        now(),
        Some(&key),
        &[],
    )
    .await
    .unwrap();
    assert!(
        tc.reserve(
            10,
            None,
            &sender,
            "duplicate",
            137,
            COLLECTION,
            now(),
            Some(&key),
            &[],
        )
        .await
        .is_err()
    );
    assert!(matches!(
        begin().await.unwrap(),
        Admission::Replay(Previous::Unknown)
    ));
    let Admission::Validate(other_chain) =
        SignedCall::begin(&pool, 80002, &tx, true).await.unwrap()
    else {
        panic!()
    };
    assert!(other_chain.refused(&pool).await.unwrap().is_none());
    assert!(tc.release_reservation("first").await.unwrap());
    let Admission::Validate(key) = begin().await.unwrap() else {
        panic!()
    };
    tc.reserve(
        10,
        None,
        &sender,
        "second",
        137,
        COLLECTION,
        now(),
        Some(&key),
        &[],
    )
    .await
    .unwrap();
    let hash = format!("0x{:064x}", 42);
    tc.confirm_reservation("second", &hash, false)
        .await
        .unwrap();
    assert!(matches!(
        begin().await.unwrap(),
        Admission::Replay(Previous::Unknown)
    ));
    sqlx::query(
        "UPDATE economy.relay_requests SET expires_at=timezone('UTC',now()) - interval '1 second'",
    )
    .execute(&pool)
    .await
    .unwrap();
    let Admission::Validate(key) = begin().await.unwrap() else {
        panic!()
    };
    tc.reserve(
        10,
        None,
        &sender,
        "third",
        137,
        COLLECTION,
        now(),
        Some(&key),
        &[],
    )
    .await
    .unwrap();
    assert!(matches!(
        begin().await.unwrap(),
        Admission::Replay(Previous::Unknown)
    ));
    assert_eq!(row_count(&pool, sender.as_str()).await, 2);
    sqlx::query(
        "UPDATE economy.relay_requests SET expires_at=timezone('UTC',now()) - interval '1 second'",
    )
    .execute(&pool)
    .await
    .unwrap();
    super::super::replay::sweep(&pool).await.unwrap();
    let remaining: i64 = sqlx::query_scalar("SELECT count(*) FROM economy.relay_requests")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(remaining, 0);
}

/// A response lost after the provider saw the call must not invite the
/// wallet to sign again, even if a replacement would reject a new call.
#[tokio::test]
async fn an_interrupted_send_is_unknown_until_recovery_and_then_replays_the_hash() {
    let Some(pool) = crate::db::scratch::isolated_pool(6).await else {
        return;
    };
    seed_collection(&pool, COLLECTION).await;
    let key = PrivateKeySigner::random();
    let user = format!("{:#x}", key.address());
    let call = signed_split_calldata(&key, FS);
    let gate = Arc::new(BroadcastGate::default());
    let (chain, raws) = spawn_fake_chain_with_gate(Default::default(), Some(gate.clone())).await;
    let signer = PrivateKeySigner::random();
    let app = router(state(
        pool.clone(),
        Settings {
            polygon_rpc_url: Some(chain.clone()),
            meta_tx_broadcast_enabled: true,
            relayer_private_key: Some(hex::encode(signer.to_bytes())),
            ..Settings::for_tests()
        },
    ));
    let first = tokio::spawn({
        let (user, call) = (user.clone(), call.clone());
        async move { post_transaction(&app, &user, COLLECTION, &call).await }
    });
    tokio::time::timeout(Duration::from_secs(8), gate.sent.notified())
        .await
        .unwrap();
    first.abort();
    assert!(first.await.unwrap_err().is_cancelled());
    gate.release.notify_one();
    let replacement = state(
        pool.clone(),
        Settings {
            polygon_rpc_url: Some(chain),
            data_writes_enabled: false,
            ops_writes_enabled: true,
            ..trial_relay()
        },
    );
    let app = router(replacement.clone());
    let (status, pending) = post_transaction(&app, &user, COLLECTION, &call).await;
    assert_eq!(status, 409, "{pending}");
    assert_eq!(pending["code"], "relay_unknown");
    assert!(pending.get("not_sent").is_none());
    assert!(pending.get("txHash").is_none());

    let hash = format!(
        "{:#x}",
        alloy_primitives::keccak256(&raws.lock().unwrap()[0])
    );
    *gate.lookup.lock().unwrap() =
        json!({"hash":hash,"from":format!("{:#x}",signer.address()),"nonce":"0x5"});
    sqlx::query("UPDATE economy.relay_recovery SET next_attempt=timezone('UTC',now())")
        .execute(&pool)
        .await
        .unwrap();
    super::approval_recovery::recover(&replacement).await;
    let (status, replay) = post_transaction(&app, &user, COLLECTION, &call).await;
    assert_eq!(status, 200, "{replay}");
    assert_eq!(replay["deduplicated"], true);
    assert_eq!(replay["txHash"], hash);
    assert_eq!(raws.lock().unwrap().len(), 1);
    assert_eq!(row_count(&pool, &user).await, 1);
}

#[tokio::test]
async fn a_validation_lease_covers_simulation_and_fences_the_expired_owner() {
    let Some(pool) = crate::db::scratch::isolated_pool(8).await else {
        return;
    };
    seed_collection(&pool, COLLECTION).await;
    let key = PrivateKeySigner::random();
    let user = format!("{:#x}", key.address());
    let call = signed_split_calldata(&key, FS);
    let gate = Arc::new(BroadcastGate {
        stall_simulation: true,
        ..Default::default()
    });
    let (chain, raws) = spawn_fake_chain_with_gate(Default::default(), Some(gate.clone())).await;
    let app = router(state(
        pool.clone(),
        Settings {
            polygon_rpc_url: Some(chain.clone()),
            meta_tx_broadcast_enabled: true,
            relayer_private_key: Some(hex::encode(PrivateKeySigner::random().to_bytes())),
            ..Settings::for_tests()
        },
    ));
    let first = tokio::spawn({
        let (user, call) = (user.clone(), call.clone());
        async move { post_transaction(&app, &user, COLLECTION, &call).await }
    });
    tokio::time::timeout(Duration::from_secs(8), gate.sent.notified())
        .await
        .unwrap();
    assert_eq!(row_count(&pool, &user).await, 0);
    let denying = router(state(
        pool.clone(),
        Settings {
            ops_writes_enabled: true,
            ..trial_relay()
        },
    ));
    let (status, response) = post_transaction(&denying, &user, COLLECTION, &call).await;
    assert_eq!(status, 409, "{response}");
    assert!(response.get("not_sent").is_none());

    sqlx::query(
        "UPDATE economy.relay_requests SET expires_at=timezone('UTC',now()) - interval '1 second'",
    )
    .execute(&pool)
    .await
    .unwrap();
    let (url, forwards) = spawn_counting_upstream(
        r#"{"ok":true,"txHash":"0x00000000000000000000000000000000000000000000000000000000000000ab"}"#,
    ).await;
    let replacement = router(state(
        pool.clone(),
        Settings {
            transactions_upstream_url: Some(url),
            polygon_rpc_url: Some(chain),
            ..Settings::for_tests()
        },
    ));
    let (status, response) = post_transaction(&replacement, &user, COLLECTION, &call).await;
    assert_eq!(status, 200, "{response}");
    gate.release.notify_one();
    let (status, response) = tokio::time::timeout(Duration::from_secs(8), first)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(status, 409, "{response}");
    assert!(response.get("not_sent").is_none());
    assert_eq!(forwards.load(Ordering::SeqCst), 1);
    assert!(raws.lock().unwrap().is_empty());
    assert_eq!(row_count(&pool, &user).await, 1);
}

#[tokio::test]
async fn checkout_retries_require_the_current_nonce_and_share_one_new_reservation() {
    use super::super::abi::{ItemToBuy, approveCall, buyCall, offchain};
    let Some(pool) = crate::db::scratch::isolated_pool(8).await else {
        return;
    };
    let mut hints = sqlx::postgres::PgListener::connect_with(&pool)
        .await
        .unwrap();
    hints.listen("catalyst_jobs").await.unwrap();
    let forwards = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counted = forwards.clone();
    let upstream = axum::Router::new().route(
        "/v1/transactions",
        post(move || {
            let n = counted.fetch_add(1, Ordering::SeqCst) + 1;
            async move { Json(json!({"ok":true, "txHash":format!("0x{n:064x}")})) }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        let _ = axum::serve(listener, upstream).await;
    });
    let nonce = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let (chain, _) = spawn_fake_chain_with_nonce(nonce.clone()).await;
    let replica = |endpoint| {
        router(state(
            pool.clone(),
            Settings {
                transactions_upstream_url: Some(url.clone()),
                polygon_rpc_url: endpoint,
                ..Settings::for_tests()
            },
        ))
    };
    let (a, b, unverified) = (
        replica(Some(chain.clone())),
        replica(Some(chain)),
        replica(None),
    );
    let routes = crate::policy_entry::manager_routes(crate::types::ChainId::POLYGON).unwrap();
    let key = PrivateKeySigner::random();
    let user = format!("{:#x}", key.address());
    let mut trade = offchain_trade(
        Address::repeat_byte(0x12),
        4,
        COLLECTION.parse().unwrap(),
        7,
    );
    trade.sent[0].beneficiary = key.address();
    trade.received[0].assetType = U256::ONE;
    let grant = approveCall {
        spender: MANAGER.parse().unwrap(),
        amount: U256::from(10),
    }
    .abi_encode();
    let sale = offchain::acceptCall {
        _trades: vec![trade],
    }
    .abi_encode();
    let buy = buyCall {
        itemsToBuy: vec![ItemToBuy {
            collection: COLLECTION.parse().unwrap(),
            ids: vec![U256::ONE],
            prices: vec![U256::from(5_000_000_000_000_000_000u128)],
            beneficiaries: vec![key.address()],
        }],
    }
    .abi_encode();
    for (target, inner, seconds) in [
        (routes.mana, grant, 60),
        (routes.marketplaces[0], sale, 900),
        (routes.collection_store, buy, 900),
    ] {
        let target = format!("{target:#x}");
        let call = signed_split_calldata(&key, &inner);
        let before = forwards.load(Ordering::SeqCst);
        let (status, response) = post_transaction(&a, &user, &target, &call).await;
        assert_eq!(status, 200, "{response}");
        let (status, response) = post_transaction(&b, &user, &target, &call).await;
        assert_eq!(status, 200, "{response}");
        assert_eq!(response["deduplicated"], true);
        let hold: i32 = sqlx::query_scalar(
            "SELECT extract(epoch FROM (retry_after - expires_at + interval '1 day'))::int
             FROM economy.relay_requests ORDER BY attempt DESC LIMIT 1",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(hold, seconds);
        sqlx::query("UPDATE economy.relay_requests SET retry_after=timezone('UTC',now()) - interval '1 second'
            WHERE attempt=(SELECT max(attempt) FROM economy.relay_requests)").execute(&pool).await.unwrap();
        let (_, response) = post_transaction(&unverified, &user, &target, &call).await;
        assert_eq!(response["deduplicated"], true);
        nonce.store(1, Ordering::SeqCst);
        let (status, response) = post_transaction(&b, &user, &target, &call).await;
        assert_eq!(status, 200, "{response}");
        assert_eq!(response["deduplicated"], true);
        assert_eq!(response["txHash"], format!("0x{:064x}", before + 1));
        assert_eq!(forwards.load(Ordering::SeqCst), before + 1);
        nonce.store(0, Ordering::SeqCst);
        let (left, right) = tokio::join!(
            post_transaction(&a, &user, &target, &call),
            post_transaction(&b, &user, &target, &call)
        );
        for (status, response) in [left, right] {
            assert!(matches!(status, 200 | 409), "{response}");
            assert!(response.get("not_sent").is_none());
        }
        assert_eq!(forwards.load(Ordering::SeqCst), before + 2);
        let (_, response) = post_transaction(&a, &user, &target, &call).await;
        assert_eq!(response["deduplicated"], true);
        assert_eq!(response["txHash"], format!("0x{:064x}", before + 2));
    }
    assert_eq!(row_count(&pool, &user).await, 6);
    let settled: i64 = sqlx::query_scalar(
        "SELECT count(DISTINCT t.tx_hash) FROM economy.transactions t
         JOIN economy.relay_requests r ON r.transaction_id=t.id
         WHERE t.user_address=$1 AND t.session_id IS NULL AND r.accepted",
    )
    .bind(&user)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(settled, 6);
    crate::jobs::assert_no_hint(&pool, &mut hints, crate::market::chain_jobs::PURCHASE).await;
}

#[tokio::test]
async fn an_expired_direct_send_cannot_overtake_a_replacement_or_erase_uncertainty() {
    let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
        return;
    };
    let tc = component(pool.clone());
    let key = PrivateKeySigner::random();
    let sender = sender(&format!("{:#x}", key.address()));
    let grant = super::super::abi::approveCall {
        spender: MANAGER.parse().unwrap(),
        amount: U256::ONE,
    }
    .abi_encode();
    let tx = TransactionData {
        from: sender.as_str().to_string(),
        params: vec![MANA.to_string(), signed_split_calldata(&key, &grant)],
    };
    let begin = || SignedCall::begin(&pool, 137, &tx, true);
    let Admission::Validate(first) = begin().await.unwrap() else {
        panic!()
    };
    tc.reserve(
        10,
        None,
        &sender,
        "queued",
        137,
        MANA,
        now(),
        Some(&first),
        &[],
    )
    .await
    .unwrap();
    let old: i64 = sqlx::query_scalar(
        "UPDATE economy.relay_requests SET retry_after=timezone('UTC',now()) - interval '1 second'
         RETURNING transaction_id",
    )
    .fetch_one(&pool)
    .await
    .unwrap();

    let Admission::Validate(retry) = begin().await.unwrap() else {
        panic!()
    };
    assert!(matches!(
        retry.refused(&pool).await.unwrap(),
        Some(Previous::Unknown)
    ));
    let Admission::Validate(retry) = begin().await.unwrap() else {
        panic!()
    };
    tc.reserve(
        10,
        None,
        &sender,
        "retry",
        137,
        MANA,
        now(),
        Some(&retry),
        &[],
    )
    .await
    .unwrap();
    let result =
        super::super::replay::before_direct_send(&mut pool.acquire().await.unwrap(), old).await;
    assert!(matches!(result, Err(sqlx::Error::RowNotFound)));
    assert!(!tc.release_reservation("retry").await.unwrap());
    assert!(matches!(
        SignedCall::begin(&pool, 137, &tx, false).await.unwrap(),
        Admission::Replay(Previous::Unknown)
    ));
    assert!(!tc.release_reservation("queued").await.unwrap());
    assert_eq!(row_count(&pool, sender.as_str()).await, 0);
}

#[tokio::test]
async fn a_paid_local_send_hints_once_and_answers_even_without_a_listener() {
    use super::super::abi::{ItemToBuy, buyCall};
    use crate::market::chain_jobs::PURCHASE;
    let Some(pool) = crate::db::scratch::isolated_pool(8).await else {
        return;
    };
    seed_collection(&pool, COLLECTION).await;
    seed_item(&pool, COLLECTION, 1, "wearable_v2", VICTIM).await;
    let target = format!(
        "{:#x}",
        crate::policy_entry::manager_routes(crate::types::ChainId::POLYGON)
            .unwrap()
            .collection_store
    );
    let mut listener = sqlx::postgres::PgListener::connect_with(&pool)
        .await
        .unwrap();
    listener.listen("catalyst_jobs").await.unwrap();
    let (chain, _) = spawn_fake_chain().await;
    let sent: Vec<_>=(1..=3).map(|id|json!({"success":true,"data":{"id":format!("oz-{id}"),"hash":format!("0x{id:064x}"),"status":"submitted"}})).collect();
    let (relay, count) = spawn_oz_scripted(sent.clone(), sent[2].clone()).await;
    let st = state(
        pool.clone(),
        Settings {
            oz_relayer_url: Some(relay),
            oz_relayer_id: Some("relay".into()),
            oz_relayer_api_key: Some("test".into()),
            polygon_rpc_url: Some(chain),
            oz_max_status_checks: 1,
            ..Settings::for_tests()
        },
    );
    let app = router(st);
    for id in 1..=3 {
        if id == 3 {
            listener.unlisten_all().await.unwrap();
        }
        let key = PrivateKeySigner::random();
        let user = format!("{:#x}", key.address());
        let buy = buyCall {
            itemsToBuy: vec![ItemToBuy {
                collection: COLLECTION.parse().unwrap(),
                ids: vec![U256::ONE],
                prices: vec![U256::from(5_000_000_000_000_000_000u128)],
                beneficiaries: vec![key.address()],
            }],
        }
        .abi_encode();
        let call = signed_split_calldata(&key, &buy);
        for replay in [false, true] {
            let (code, body) = tokio::time::timeout(
                crate::shared::test_wait::HANG_GUARD,
                post_transaction(&app, &user, &target, &call),
            )
            .await
            .unwrap();
            assert_eq!(code, 200, "{body}");
            assert_eq!(body["txHash"], format!("0x{id:064x}"));
            assert_eq!(body["deduplicated"] == true, replay);
            assert_eq!(count.load(Ordering::SeqCst), id);
            if id < 3 && !replay {
                tokio::time::timeout(crate::shared::test_wait::HANG_GUARD, async {
                    while listener.recv().await.unwrap().payload() != PURCHASE {}
                })
                .await
                .unwrap();
            } else if id < 3 {
                crate::jobs::assert_no_hint(&pool, &mut listener, PURCHASE).await;
            }
        }
        let stored: String =
            sqlx::query_scalar("SELECT tx_hash FROM economy.transactions WHERE user_address=$1")
                .bind(&user)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(stored, format!("0x{id:064x}"));
    }
}
