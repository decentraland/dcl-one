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
            Some(&key)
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
