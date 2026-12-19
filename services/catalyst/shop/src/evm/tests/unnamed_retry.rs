use super::*;
use std::sync::atomic::Ordering;

use super::super::replay::{Previous, SignedCall};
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
    let key = SignedCall::new(137, &tx).unwrap();
    let reserve = |id| tc.reserve(10, None, &sender, id, 137, COLLECTION, now(), Some(&key));
    reserve("first").await.unwrap();
    assert!(reserve("duplicate").await.is_err());
    assert!(matches!(
        key.lookup(&pool).await.unwrap(),
        Some(Previous::Unknown)
    ));
    assert!(
        SignedCall::new(80002, &tx)
            .unwrap()
            .lookup(&pool)
            .await
            .unwrap()
            .is_none()
    );
    tc.release_reservation("first").await.unwrap();
    reserve("second").await.unwrap();
    let hash = format!("0x{:064x}", 42);
    tc.confirm_reservation("second", &hash, false)
        .await
        .unwrap();
    assert!(matches!(
        key.lookup(&pool).await.unwrap(),
        Some(Previous::Unknown)
    ));
    sqlx::query(
        "UPDATE economy.relay_requests SET expires_at=timezone('UTC',now()) - interval '1 second'",
    )
    .execute(&pool)
    .await
    .unwrap();
    assert!(key.lookup(&pool).await.unwrap().is_none());
    reserve("third").await.unwrap();
    assert!(matches!(
        key.lookup(&pool).await.unwrap(),
        Some(Previous::Unknown)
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
