//! What a session says it signs with grants no relay authority. The web Shop's
//! email accounts send their resale's two relayed calls (the Marketplace's
//! permission over the collection, and the old listing's cancellation) with a
//! `web2` session, a browser wallet with `web3`. The relay authorizes a call by
//! its meta-transaction signature alone. It decides these calls the same with
//! no session, or with signed headers naming either kind. Only payment reads
//! `walletKind`: a quote's options, and a Credits part's MANA rest
//! (`mana::quote::tests::a_signed_identity_is_an_account_unless_its_metadata_names_a_wallet`).
use super::*;
use crate::outfits::testkit::{signed_headers_with, wallet_of};

alloy_sol_types::sol! {
    function setApprovalForAll(address operator, bool approved) external;
}

/// The Polygon marketplace the web Shop lists on (`listings::offchain_marketplace_v3(137)`).
const MARKETPLACE: &str = "0xe38ef22abe871513555cba89adfe45ab4f548ada";
const POLYGON_MANA: &str = "0xa1c57f48f0deb89f569dfbe6e2b7f46d33606fd4";

/// The relay's answer to `calldata` sent to `contract` for `key`'s account, as a session naming
/// `wallet_kind` sends it (none: no signed headers at all).
async fn relay_as(
    app: &axum::Router,
    wallet_kind: Option<&str>,
    key: &PrivateKeySigner,
    contract: &str,
    calldata: &str,
) -> (u16, Value) {
    let user = format!("{:#x}", key.address());
    let headers = match wallet_kind {
        None => axum::http::HeaderMap::new(),
        Some(kind) => {
            signed_headers_with(
                &wallet_of(key.clone()),
                "post",
                "/v1/transactions",
                &format!(r#"{{"walletKind":"{kind}"}}"#),
            )
            .await
        }
    };
    let pairs: Vec<(String, String)> = headers
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_str().unwrap().to_string()))
        .collect();
    let pairs: Vec<(&str, &str)> = pairs
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    let (status, text) = send(
        app,
        "POST",
        "/v1/transactions",
        Some(tx_body(&user, contract, calldata)),
        &pairs,
    )
    .await;
    (status, serde_json::from_str(&text).unwrap_or_default())
}

#[tokio::test]
async fn a_resales_relayed_calls_are_decided_the_same_whatever_wallet_kind_the_session_names() {
    use super::super::abi::trade_fixtures::{leg, trade_of};
    let _mirror_rows = crate::market::tests::support::MIRROR_STATE_LOCK
        .lock()
        .await;
    let Some(pool) = scratch_pool().await else {
        return;
    };
    seed_collection(&pool, COLLECTION).await;
    let (chain_url, raws) = spawn_fake_chain().await;
    let relayer_key = PrivateKeySigner::random();
    let app = router(state(
        pool.clone(),
        Settings {
            polygon_rpc_url: Some(chain_url),
            meta_tx_broadcast_enabled: true,
            relayer_private_key: Some(hex::encode(relayer_key.to_bytes())),
            ..Settings::for_tests()
        },
    ));
    let marketplace: Address = MARKETPLACE.parse().unwrap();
    let grant = setApprovalForAllCall {
        operator: marketplace,
        approved: true,
    }
    .abi_encode();
    // A resale listing: one token of the collection for 1 MANA.
    let cancel = super::super::abi::offchain::cancelSignatureCall {
        _trades: vec![trade_of(
            vec![leg(3, COLLECTION.parse().unwrap(), U256::from(42u64))],
            vec![leg(
                1,
                POLYGON_MANA.parse().unwrap(),
                U256::from(1_000_000_000_000_000_000u64),
            )],
        )],
    }
    .abi_encode();

    let mut decisions = Vec::new();
    for wallet_kind in [None, Some("web2"), Some("web3")] {
        // An account of its own for each session, so no quota or replay record of one reaches
        // another.
        let key = PrivateKeySigner::random();
        let user = format!("{:#x}", key.address());
        let forger = PrivateKeySigner::random();
        let mut outcomes = Vec::new();
        for (call, target, inner) in [
            ("setApprovalForAll", COLLECTION, &grant),
            ("cancelSignature", MARKETPLACE, &cancel),
        ] {
            let sent_before = raws.lock().unwrap().len();
            let (status, body) = relay_as(
                &app,
                wallet_kind,
                &key,
                target,
                &signed_split_calldata(&key, inner),
            )
            .await;
            let relayed = raws.lock().unwrap().len() - sent_before;
            // The refused control: the same call signed by another key for this account.
            let (refused, refused_body) = relay_as(
                &app,
                wallet_kind,
                &key,
                target,
                &signed_split_calldata_as(key.address(), &forger, inner),
            )
            .await;
            let refused_sent = raws.lock().unwrap().len() - sent_before - relayed;
            outcomes.push(json!({
                "call": call,
                "relayed": [status, body["txHash"].as_str().is_some_and(|h| h.starts_with("0x")), relayed],
                "refused": [refused, refused_body, refused_sent],
            }));
        }
        let rows = row_count(&pool, &user).await;
        cleanup_user(&pool, &user).await;
        decisions.push(json!({ "outcomes": outcomes, "reservations": rows }));
    }
    for decision in &decisions {
        for outcome in decision["outcomes"].as_array().unwrap() {
            assert_eq!(outcome["relayed"], json!([200, true, 1]), "{decisions:#?}");
            assert_eq!(outcome["refused"][0], 400, "{decisions:#?}");
            assert_eq!(outcome["refused"][1]["ok"], false, "{decisions:#?}");
            assert!(
                outcome["refused"][1]["message"]
                    .as_str()
                    .is_some_and(|m| m.contains("signature was not produced by the userAddress")),
                "the signature check refuses it: {decisions:#?}"
            );
            assert_eq!(
                outcome["refused"][2], 0,
                "nothing goes out for a forged call: {decisions:#?}"
            );
        }
    }
    assert_eq!(
        decisions[0]["reservations"], 2,
        "both relayed calls, and neither refused one, are charged to the account: {decisions:#?}"
    );
    assert_eq!(decisions[0], decisions[1], "web2 decides as no session");
    assert_eq!(decisions[0], decisions[2], "web3 decides as no session");
}
