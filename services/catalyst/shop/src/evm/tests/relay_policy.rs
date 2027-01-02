//! Relay policy regressions at the HTTP and RPC boundaries.
use super::*;
use axum::extract::ConnectInfo;
use std::net::SocketAddr;

async fn client_request(
    app: &axum::Router,
    path: &str,
    peer: &str,
    claimed: &str,
) -> axum::response::Response {
    app.clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(path)
                .extension(ConnectInfo(peer.parse::<SocketAddr>().unwrap()))
                .header("x-real-ip", claimed)
                .header("x-forwarded-for", claimed)
                .header("content-type", "application/json")
                .body(Body::from("{}"))
                .unwrap(),
        )
        .await
        .unwrap()
}

#[tokio::test]
async fn relay_policy_throttles_before_parsing_across_aliases_and_ignores_spoofed_headers() {
    let state = state(lazy_pool(), Settings::for_tests());
    let app =
        super::super::router(state.clone()).nest("/transactions-api", super::super::router(state));
    for n in 0..30 {
        let path = if n % 2 == 0 {
            "/v1/transactions"
        } else {
            "/transactions-api/v1/transactions"
        };
        let response =
            client_request(&app, path, "203.0.113.1:1234", &format!("198.51.100.{n}")).await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }
    let response = client_request(
        &app,
        "/v1/transactions",
        "203.0.113.1:5678",
        "198.51.100.200",
    )
    .await;
    assert_burst_limited(response).await;
    assert_eq!(
        client_request(
            &app,
            "/v1/transactions",
            "203.0.113.2:1234",
            "198.51.100.200"
        )
        .await
        .status(),
        StatusCode::BAD_REQUEST
    );
}

async fn assert_burst_limited(response: axum::response::Response) {
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    let retry_after = response.headers()["retry-after"].to_str().unwrap();
    assert!(retry_after.parse::<u64>().unwrap() > 0);
    let body: Value = serde_json::from_slice(
        &axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(body["ok"], false);
    assert_eq!(body["code"], "rate_limited");
    assert_eq!(body["error"], "rate_limited");
    assert!(body.get("not_sent").is_none(), "{body}");
    assert!(body.get("quota").is_none());
}

#[tokio::test]
async fn relay_policy_trusts_only_configured_proxies_and_groups_ipv6_sources() {
    let app = router(state(
        lazy_pool(),
        Settings {
            trusted_proxy_cidrs: vec!["10.0.0.0/8".parse().unwrap()],
            ..Settings::for_tests()
        },
    ));
    for n in 0..30 {
        assert_eq!(
            client_request(
                &app,
                "/v1/transactions",
                "10.0.0.1:1234",
                &format!("2001:db8:1:1::{n:x}")
            )
            .await
            .status(),
            StatusCode::BAD_REQUEST
        );
    }
    assert_eq!(
        client_request(
            &app,
            "/v1/transactions",
            "10.0.0.2:1234",
            "2001:db8:1:1::ffff"
        )
        .await
        .status(),
        StatusCode::TOO_MANY_REQUESTS
    );
    assert_eq!(
        client_request(&app, "/v1/transactions", "10.0.0.1:1234", "2001:db8:1:2::1")
            .await
            .status(),
        StatusCode::BAD_REQUEST
    );
}

type RpcRequests = Arc<Mutex<Vec<Value>>>;
async fn recording_rpc(chain: String) -> (String, RpcRequests) {
    let requests: RpcRequests = Arc::default();
    let seen = requests.clone();
    let app = axum::Router::new().route(
        "/",
        post(move |Json(request): Json<Value>| {
            let chain = chain.clone();
            let seen = seen.clone();
            async move {
                seen.lock().unwrap().push(request.clone());
                Json(
                    reqwest::Client::new()
                        .post(chain)
                        .json(&request)
                        .send()
                        .await
                        .unwrap()
                        .json::<Value>()
                        .await
                        .unwrap(),
                )
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (format!("http://{address}"), requests)
}

#[tokio::test]
async fn relay_policy_simulates_the_selected_direct_and_oz_broadcasters() {
    let _mirror_rows = crate::market::tests::support::MIRROR_STATE_LOCK
        .lock()
        .await;
    let Some(pool) = scratch_pool().await else {
        return;
    };
    seed_collection(&pool, COLLECTION).await;
    for direct in [false, true] {
        let (chain, _) = spawn_fake_chain().await;
        let (rpc, seen) = recording_rpc(chain).await;
        let relayer_key = PrivateKeySigner::random();
        let state = state(
            pool.clone(),
            Settings {
                polygon_rpc_url: Some(rpc),
                oz_relayer_url: Some(spawn_fake_relayer().await),
                oz_relayer_id: Some("relayer-under-test".into()),
                oz_relayer_api_key: Some("api-key-under-test".into()),
                meta_tx_broadcast_enabled: true,
                relayer_private_key: Some(hex::encode(relayer_key.to_bytes())),
                ..Settings::for_tests()
            },
        );
        state
            .relayer_control
            .set_signer(
                if direct {
                    super::super::admin::SignerPreference::Direct
                } else {
                    super::super::admin::SignerPreference::Oz
                },
                "token:economy-admin",
            )
            .await
            .unwrap();
        let key = PrivateKeySigner::random();
        let user = format!("{:#x}", key.address());
        let (status, body) = post_transaction(
            &router(state),
            &user,
            COLLECTION,
            &signed_split_calldata(&key, FS),
        )
        .await;
        assert_eq!(status, 200, "{body}");
        let expected = if direct {
            format!("{:#x}", relayer_key.address())
        } else {
            OZ_BROADCASTER.into()
        };
        {
            let requests = seen.lock().unwrap();
            let estimates: Vec<_> = requests
                .iter()
                .filter(|r| r["method"] == "eth_estimateGas")
                .collect();
            assert!(!estimates.is_empty());
            for request in estimates {
                assert_eq!(request["params"][0]["from"], expected);
            }
        }
        cleanup_user(&pool, &user).await;
    }
    RelayerControl::new(pool)
        .set_signer(
            super::super::admin::SignerPreference::Auto,
            "token:economy-admin",
        )
        .await
        .unwrap();
}

/// A node on which a sale reverts while its seller lets no marketplace move the token, as the
/// marketplace's own transfer does, and runs while it may.
async fn rpc_of_a_seller(chain: String, sells: Arc<std::sync::atomic::AtomicBool>) -> String {
    let app = axum::Router::new().route(
        "/",
        post(move |Json(request): Json<Value>| {
            let (chain, sells) = (chain.clone(), sells.clone());
            async move {
                if request["method"] == "eth_estimateGas"
                    && !sells.load(std::sync::atomic::Ordering::SeqCst)
                {
                    return Json(json!({
                        "jsonrpc": "2.0",
                        "id": request["id"],
                        "error": {
                            "code": 3,
                            "message": "execution reverted: ERC721: transfer caller is not owner nor approved",
                        },
                    }));
                }
                let answer = reqwest::Client::new().post(chain).json(&request).send();
                Json(answer.await.unwrap().json::<Value>().await.unwrap())
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    format!("http://{address}")
}

/// A resale its seller's permission no longer covers is refused by the dry run of either
/// broadcaster, with nothing dispatched and no quota taken; the same signed call goes out once the
/// permission is back.
#[tokio::test]
async fn relay_policy_dispatches_no_resale_the_marketplace_may_not_take() {
    use super::super::abi::offchain;
    use std::sync::atomic::{AtomicBool, Ordering};
    let _mirror_rows = crate::market::tests::support::MIRROR_STATE_LOCK
        .lock()
        .await;
    let Some(pool) = scratch_pool().await else {
        return;
    };
    let market = OFF_CHAIN_MARKETPLACES[0];
    seed_collection(&pool, COLLECTION).await;
    for direct in [false, true] {
        let (chain, raws) = spawn_fake_chain().await;
        let sells = Arc::new(AtomicBool::new(false));
        let (relayer, dispatched) = counting_relayer().await;
        let state = state(
            pool.clone(),
            Settings {
                polygon_rpc_url: Some(rpc_of_a_seller(chain, sells.clone()).await),
                oz_relayer_url: Some(relayer),
                oz_relayer_id: Some("relayer-under-test".into()),
                oz_relayer_api_key: Some("api-key-under-test".into()),
                meta_tx_broadcast_enabled: true,
                relayer_private_key: Some(hex::encode(PrivateKeySigner::random().to_bytes())),
                ..Settings::for_tests()
            },
        );
        let preference = if direct {
            super::super::admin::SignerPreference::Direct
        } else {
            super::super::admin::SignerPreference::Oz
        };
        state
            .relayer_control
            .set_signer(preference, "token:economy-admin")
            .await
            .unwrap();
        let app = router(state);
        let key = PrivateKeySigner::random();
        let user = format!("{:#x}", key.address());
        let mut trade = offchain_trade(VICTIM.parse().unwrap(), 3, COLLECTION.parse().unwrap(), 7);
        trade.sent[0].beneficiary = key.address();
        trade.received[0].assetType = U256::ONE;
        let sale = offchain::acceptCall {
            _trades: vec![trade],
        }
        .abi_encode();
        let call = signed_split_calldata(&key, &sale);
        let sent = || raws.lock().unwrap().len() + dispatched.load(Ordering::SeqCst);

        let (status, body) = post_transaction(&app, &user, market, &call).await;
        assert_eq!(status, 400, "direct {direct}: {body}");
        assert_eq!(body["not_sent"], true, "direct {direct}: {body}");
        assert!(
            body["message"]
                .as_str()
                .unwrap()
                .contains("not owner nor approved"),
            "direct {direct}: {body}"
        );
        assert_eq!(sent(), 0, "direct {direct}: nothing went out");
        assert_eq!(row_count(&pool, &user).await, 0, "no quota is taken");

        sells.store(true, Ordering::SeqCst);
        let (status, body) = post_transaction(&app, &user, market, &call).await;
        assert_eq!(status, 200, "direct {direct}: {body}");
        assert_eq!(sent(), 1, "direct {direct}: the same call goes out once");
        cleanup_user(&pool, &user).await;
    }
    RelayerControl::new(pool)
        .set_signer(
            super::super::admin::SignerPreference::Auto,
            "token:economy-admin",
        )
        .await
        .unwrap();
}

/// [`spawn_fake_relayer`], and how many transactions it was given.
async fn counting_relayer() -> (String, Arc<std::sync::atomic::AtomicUsize>) {
    let given = Arc::<std::sync::atomic::AtomicUsize>::default();
    let counted = given.clone();
    let app = empty_relayer_list(axum::Router::new()).route(
        "/api/v1/relayers/{relayer_id}/transactions",
        post(move || {
            let n = counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
            async move {
                Json(json!({ "success": true, "data": { "id": format!("sale-{n}"), "hash": format!("0x5a1e{n:060x}"), "status": "submitted" } }))
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (format!("http://{address}"), given)
}

#[tokio::test]
async fn relay_policy_gas_flag_precedes_configuration_and_updates_without_rebuilding_state() {
    let _mirror_rows = crate::market::tests::support::MIRROR_STATE_LOCK
        .lock()
        .await;
    let Some(pool) = scratch_pool().await else {
        return;
    };
    seed_collection(&pool, COLLECTION).await;
    let (chain, raws) = spawn_fake_chain().await;
    let flags = crate::market::features::DappsFlags::for_tests(&[]);
    let relayer_key = PrivateKeySigner::random();
    let state = State::new(
        pool.clone(),
        Outbound::for_tests(),
        Settings {
            polygon_rpc_url: Some(chain),
            max_gas_price_allowed_in_wei: Some(500_000_000),
            meta_tx_broadcast_enabled: true,
            relayer_private_key: Some(hex::encode(relayer_key.to_bytes())),
            ..Settings::for_tests()
        },
    )
    .unwrap()
    .with_flags(flags.clone());
    let app = router(Arc::new(state));
    let key = PrivateKeySigner::random();
    let user = format!("{:#x}", key.address());
    let calldata = signed_split_calldata(&key, FS);
    let (status, body) = post_transaction(&app, &user, COLLECTION, &calldata).await;
    assert_eq!(status, 503, "fallback: {body}");
    assert_eq!(body["code"], "high_congestion");
    flags.set_variant_for_tests("max-gas-price-allowed", json!("2000000000"));
    assert_eq!(
        post_transaction(&app, &user, COLLECTION, &calldata).await.0,
        200
    );
    // A retry would return the accepted hash before looking up the flag.
    let calldata = signed_split_calldata(&key, &[0xaa, 0xbb, 0xcc, 0xee]);
    flags.set_variant_for_tests("max-gas-price-allowed", json!("100000000"));
    assert_eq!(
        post_transaction(&app, &user, COLLECTION, &calldata).await.0,
        503
    );
    flags.set_for_tests("max-gas-price-allowed", false);
    assert_eq!(
        post_transaction(&app, &user, COLLECTION, &calldata).await.0,
        503
    );
    // A variant switched off, or one without a payload value, falls back to configuration:
    // even a generous variant value is ignored then.
    for variant in [
        json!({ "enabled": false, "payload": { "value": "2000000000" } }),
        json!({ "payload": { "value": "2000000000" } }),
        json!({ "name": "no-payload", "enabled": true }),
        json!({ "payload": { "value": null } }),
        json!(null),
    ] {
        flags.set_variant_object_for_tests("max-gas-price-allowed", true, variant.clone());
        let (status, body) = post_transaction(&app, &user, COLLECTION, &calldata).await;
        assert_eq!(status, 503, "{variant}: {body}");
        assert_eq!(body["code"], "high_congestion", "{variant}: config applies");
    }
    flags.set_variant_object_for_tests(
        "max-gas-price-allowed",
        false,
        json!({ "payload": { "value": "not-a-number" } }),
    );
    let (status, body) = post_transaction(&app, &user, COLLECTION, &calldata).await;
    assert_eq!(
        body["code"], "high_congestion",
        "a disabled flag is never read: {body}"
    );
    assert_eq!(status, 503);
    for malformed in [
        json!("not-a-number"),
        json!(""),
        json!("-1"),
        json!(1.5),
        json!(2_000_000_000u64),
        json!({}),
    ] {
        flags.set_variant_for_tests("max-gas-price-allowed", malformed.clone());
        let (status, body) = post_transaction(&app, &user, COLLECTION, &calldata).await;
        assert_eq!(status, 503, "{malformed}: {body}");
        assert_ne!(
            body["code"], "high_congestion",
            "{malformed} refuses: {body}"
        );
        assert_eq!(body["not_sent"], true);
    }
    assert_eq!(raws.lock().unwrap().len(), 1, "no refused request was sent");
    cleanup_user(&pool, &user).await;
}

/// A node that answers everything but its gas price.
async fn rpc_without_gas_price(chain: String) -> String {
    let app = axum::Router::new().route(
        "/",
        post(move |Json(request): Json<Value>| {
            let chain = chain.clone();
            async move {
                if request["method"] == "eth_gasPrice" {
                    return Err(StatusCode::BAD_GATEWAY);
                }
                let answer = reqwest::Client::new().post(chain).json(&request).send();
                Ok(Json(answer.await.unwrap().json::<Value>().await.unwrap()))
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    format!("http://{address}")
}

#[tokio::test]
async fn relay_policy_without_a_gas_price_is_unavailable() {
    let _mirror_rows = crate::market::tests::support::MIRROR_STATE_LOCK
        .lock()
        .await;
    let Some(pool) = scratch_pool().await else {
        return;
    };
    seed_collection(&pool, COLLECTION).await;
    let (chain, raws) = spawn_fake_chain().await;
    let app = router(state(
        pool.clone(),
        Settings {
            polygon_rpc_url: Some(rpc_without_gas_price(chain).await),
            max_gas_price_allowed_in_wei: Some(2_000_000_000),
            meta_tx_broadcast_enabled: true,
            relayer_private_key: Some(hex::encode(PrivateKeySigner::random().to_bytes())),
            ..Settings::for_tests()
        },
    ));
    let key = PrivateKeySigner::random();
    let user = format!("{:#x}", key.address());
    let (status, body) =
        post_transaction(&app, &user, COLLECTION, &signed_split_calldata(&key, FS)).await;
    assert_eq!(status, 503, "{body}");
    assert_eq!(body["not_sent"], true, "{body}");
    assert!(raws.lock().unwrap().is_empty(), "nothing reached the node");
    assert_eq!(row_count(&pool, &user).await, 0, "no slot is taken");
}

/// Store-minter setup on a proven collection passes the network gas ceiling, and
/// nothing else does: a wider minter list keeps the ceiling, and the allowlist,
/// the wallet quota and the direct signer's fee cap still apply.
#[tokio::test]
async fn relay_policy_exempts_only_genuine_creator_setup_from_the_gas_ceiling() {
    use super::super::creator_gas::setMintersCall;
    let _mirror_rows = crate::market::tests::support::MIRROR_STATE_LOCK
        .lock()
        .await;
    let Some(pool) = scratch_pool().await else {
        return;
    };
    seed_collection(&pool, COLLECTION).await;
    let nonce = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let (chain, raws) = spawn_fake_chain_with_nonce(nonce.clone()).await;
    let relayer_key = PrivateKeySigner::random();
    let app = |fee_cap| {
        let relay_state = state(
            pool.clone(),
            Settings {
                polygon_rpc_url: Some(chain.clone()),
                max_gas_price_allowed_in_wei: Some(500_000_000),
                max_transactions_per_day: 1,
                meta_tx_broadcast_enabled: true,
                relayer_private_key: Some(hex::encode(relayer_key.to_bytes())),
                relayer_max_fee_per_gas_wei: fee_cap,
                ..Settings::for_tests()
            },
        );
        router(relay_state.clone()).nest("/transactions-api", router(relay_state))
    };
    let store = crate::policy_entry::manager_routes(crate::types::ChainId::POLYGON)
        .unwrap()
        .collection_store;
    let set_minters = |minters: Vec<Address>| {
        let values = vec![true; minters.len()];
        setMintersCall {
            _minters: minters,
            _values: values,
        }
        .abi_encode()
    };
    let mut users = Vec::new();
    let mut user = || {
        let key = PrivateKeySigner::random();
        users.push(format!("{:#x}", key.address()));
        key
    };

    let capped = user();
    let (status, body) = post_transaction(
        &app(Some(1)),
        &format!("{:#x}", capped.address()),
        COLLECTION,
        &signed_split_calldata(&capped, &set_minters(vec![store])),
    )
    .await;
    assert_eq!(status, 503, "{body}");
    assert!(
        body["message"]
            .as_str()
            .is_some_and(|m| m.contains("RELAYER_MAX_FEE_PER_GAS_WEI")),
        "the direct signer's fee cap still applies: {body}"
    );
    assert!(raws.lock().unwrap().is_empty());

    let app = app(None);
    let creator = user();
    let from = format!("{:#x}", creator.address());
    let other = Address::repeat_byte(0x22);
    let (status, body) = post_transaction(
        &app,
        &from,
        COLLECTION,
        &signed_split_calldata(&creator, &set_minters(vec![store, other])),
    )
    .await;
    assert_eq!(status, 503, "{body}");
    assert_eq!(
        body["code"], "high_congestion",
        "a wider minter list: {body}"
    );
    let setup = signed_split_calldata(&creator, &set_minters(vec![store]));
    let (status, body) = post_transaction(&app, &from, COLLECTION, &setup).await;
    assert_eq!(status, 200, "store-minter setup passes the ceiling: {body}");
    assert_eq!(raws.lock().unwrap().len(), 1);
    nonce.store(1, std::sync::atomic::Ordering::SeqCst);
    let fresh = signed_split_calldata_at(&creator, &set_minters(vec![store]), U256::ONE);
    let (status, body) = post_transaction(&app, &from, COLLECTION, &fresh).await;
    assert_eq!(status, 429, "the wallet quota still applies: {body}");

    nonce.store(0, std::sync::atomic::Ordering::SeqCst);
    let outsider = user();
    let (status, body) = post_transaction(
        &app,
        &format!("{:#x}", outsider.address()),
        "0x00000000000000000000000000000000000b0b00",
        &signed_split_calldata(&outsider, &set_minters(vec![store])),
    )
    .await;
    assert_eq!(status, 400, "the allowlist still applies: {body}");
    assert_eq!(raws.lock().unwrap().len(), 1);
    for path in ["/v1/transactions", "/transactions-api/v1/transactions"] {
        nonce.store(0, std::sync::atomic::Ordering::SeqCst);
        let revoker = user();
        let from = format!("{:#x}", revoker.address());
        let revoke = setMintersCall {
            _minters: vec![store],
            _values: vec![false],
        }
        .abi_encode();
        let (status, text) = send(
            &app,
            "POST",
            path,
            Some(tx_body(
                &from,
                COLLECTION,
                &signed_split_calldata(&revoker, &revoke),
            )),
            &[],
        )
        .await;
        assert_eq!(
            status, 200,
            "revocation passes congestion on {path}: {text}"
        );
        nonce.store(1, std::sync::atomic::Ordering::SeqCst);
        let (status, text) = send(
            &app,
            "POST",
            path,
            Some(tx_body(
                &from,
                COLLECTION,
                &signed_split_calldata_at(&revoker, &revoke, U256::ONE),
            )),
            &[],
        )
        .await;
        assert_eq!(
            status, 429,
            "revocation still spends wallet quota on {path}: {text}"
        );
    }
    assert_eq!(
        raws.lock().unwrap().len(),
        3,
        "only the grant and two revocations were sent"
    );
    for user in users {
        cleanup_user(&pool, &user).await;
    }
}

#[tokio::test]
async fn relay_policy_diagnoses_neighboring_nonces_without_accepting_them() {
    let _mirror_rows = crate::market::tests::support::MIRROR_STATE_LOCK
        .lock()
        .await;
    let Some(pool) = scratch_pool().await else {
        return;
    };
    seed_collection(&pool, COLLECTION).await;
    let nonce = Arc::new(std::sync::atomic::AtomicU64::new(7));
    let (chain, raws) = spawn_fake_chain_with_nonce(nonce.clone()).await;
    let relayer_key = PrivateKeySigner::random();
    let app = router(state(
        pool.clone(),
        Settings {
            polygon_rpc_url: Some(chain),
            meta_tx_broadcast_enabled: true,
            relayer_private_key: Some(hex::encode(relayer_key.to_bytes())),
            ..Settings::for_tests()
        },
    ));
    let key = PrivateKeySigner::random();
    let user = format!("{:#x}", key.address());
    for combined in [false, true] {
        for signed in [6_u64, 8] {
            let calldata = if combined {
                signed_combined_calldata_at(&key, FS, U256::from(signed))
            } else {
                signed_split_calldata_at(&key, FS, U256::from(signed))
            };
            let (status, body) = post_transaction(&app, &user, COLLECTION, &calldata).await;
            assert_eq!(status, 400, "{body}");
            assert_eq!(body["code"], "invalid_transaction");
            assert_eq!(body["reason"], "stale_meta_transaction_nonce");
            assert_eq!(body["expectedNonce"], "7");
            assert_eq!(body["signedNonce"], signed.to_string());
            assert_eq!(body["not_sent"], true);
        }
    }
    nonce.store(0, std::sync::atomic::Ordering::SeqCst);
    let (status, body) = post_transaction(
        &app,
        &user,
        COLLECTION,
        &signed_split_calldata_at(&key, FS, U256::MAX),
    )
    .await;
    assert_eq!(status, 400, "{body}");
    assert!(body.get("reason").is_none(), "zero must not wrap: {body}");
    let attacker = PrivateKeySigner::random();
    let (_, body) = post_transaction(
        &app,
        &user,
        COLLECTION,
        &signed_split_calldata_as(key.address(), &attacker, FS),
    )
    .await;
    assert!(
        body.get("reason").is_none(),
        "an invalid signature is not a nonce diagnosis: {body}"
    );
    assert_eq!(row_count(&pool, &user).await, 0);
    assert!(raws.lock().unwrap().is_empty());
}

#[tokio::test]
async fn relay_policy_refuses_exhausted_wallets_before_gas_work() {
    let _mirror_rows = crate::market::tests::support::MIRROR_STATE_LOCK
        .lock()
        .await;
    let Some(pool) = scratch_pool().await else {
        return;
    };
    seed_collection(&pool, COLLECTION).await;
    let nonce = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let (chain, raws) = spawn_fake_chain_with_nonce(nonce.clone()).await;
    let (rpc, seen) = recording_rpc(chain).await;
    let relayer_key = PrivateKeySigner::random();
    let app = router(state(
        pool.clone(),
        Settings {
            polygon_rpc_url: Some(rpc),
            max_transactions_per_day: 1,
            max_gas_price_allowed_in_wei: Some(2_000_000_000),
            meta_tx_broadcast_enabled: true,
            relayer_private_key: Some(hex::encode(relayer_key.to_bytes())),
            ..Settings::for_tests()
        },
    ));
    let key = PrivateKeySigner::random();
    let user = format!("{:#x}", key.address());
    assert_eq!(
        post_transaction(&app, &user, COLLECTION, &signed_split_calldata(&key, FS))
            .await
            .0,
        200
    );
    seen.lock().unwrap().clear();
    let (status, body) =
        post_transaction(&app, &user, COLLECTION, &signed_split_calldata(&key, FS)).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["deduplicated"], true);
    assert!(seen.lock().unwrap().is_empty());
    // A distinct signed execution is still subject to the wallet quota.
    nonce.store(1, std::sync::atomic::Ordering::SeqCst);
    let (status, body) = post_transaction(
        &app,
        &user,
        COLLECTION,
        &signed_combined_calldata_at(&key, FS, U256::ONE),
    )
    .await;
    assert_eq!(status, 429, "{body}");
    assert_eq!(body["code"], "quota_reached");
    assert_eq!(body["quota"], 1);
    assert_eq!(body["not_sent"], true);
    assert!(
        !seen
            .lock()
            .unwrap()
            .iter()
            .any(|r| r["method"] == "eth_estimateGas" || r["method"] == "eth_gasPrice")
    );
    assert_eq!(raws.lock().unwrap().len(), 1);
    assert_eq!(row_count(&pool, &user).await, 1);
    assert!(body["retryAt"].is_i64());
    cleanup_user(&pool, &user).await;
}

#[tokio::test]
async fn relay_policy_throttled_signed_requests_never_claim_the_previous_call_was_not_sent() {
    let key = PrivateKeySigner::random();
    let signed = tx_body(
        &format!("{:#x}", key.address()),
        COLLECTION,
        &signed_split_calldata(&key, FS),
    );
    let app = router(state(lazy_pool(), Settings::for_tests()));
    for _ in 0..30 {
        client_request(&app, "/v1/transactions", "203.0.113.9:1234", "203.0.113.9").await;
    }
    for named in [false, true] {
        let mut request = Request::builder()
            .method("POST")
            .uri("/v1/transactions")
            .extension(ConnectInfo(
                "203.0.113.9:1234".parse::<SocketAddr>().unwrap(),
            ))
            .header("content-type", "application/json");
        if named {
            request = request.header(
                crate::shared::auth_relays::HEADER,
                Uuid::new_v4().to_string(),
            );
        }
        let response = app
            .clone()
            .oneshot(request.body(Body::from(signed.clone())).unwrap())
            .await
            .unwrap();
        assert_burst_limited(response).await;
    }
}

#[test]
fn relay_policy_metrics_count_real_handler_refusals_with_bounded_labels() {
    let registry = dcl_metrics::Registry::new(&[super::super::metrics::FAMILIES]).unwrap();
    let recorder = registry
        .build_recorder(dcl_metrics::PrometheusBuilder::new())
        .unwrap();
    let handle = recorder.handle();
    dcl_metrics::with_local_recorder(&recorder, || {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let app = router(state(lazy_pool(), Settings::for_tests()));
                for _ in 0..31 {
                    client_request(&app, "/v1/transactions", "203.0.113.5:1234", "203.0.113.5")
                        .await;
                }
            });
    });
    let scrape = handle.render();
    assert!(
        scrape.contains("catalyst_relay_requests_total{result=\"not_sent\"} 30"),
        "{scrape}"
    );
    assert!(
        scrape.contains("catalyst_relay_requests_total{result=\"rate_limited\"} 1"),
        "{scrape}"
    );
    assert!(
        scrape.contains("catalyst_relay_validation_total{reason=\"schema\"} 30"),
        "{scrape}"
    );
    assert!(
        scrape.contains("catalyst_relay_request_duration_seconds_count{result=\"rate_limited\"} 1"),
        "{scrape}"
    );
    assert!(!scrape.contains("203.0.113.5"));
}

#[tokio::test]
async fn relay_policy_missing_oz_broadcaster_is_unavailable_before_quota() {
    let _mirror_rows = crate::market::tests::support::MIRROR_STATE_LOCK
        .lock()
        .await;
    let Some(pool) = scratch_pool().await else {
        return;
    };
    seed_collection(&pool, COLLECTION).await;
    let oz = axum::Router::new()
        .route(
            "/api/v1/relayers/",
            axum::routing::get(|| async { Json(json!({"data": [{"address": OZ_BROADCASTER}]})) }),
        )
        .route(
            "/api/v1/relayers/{id}",
            axum::routing::get(|| async { Json(json!({"data": {"network_type": "evm"}})) }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, oz).await.unwrap();
    });
    let (chain, raws) = spawn_fake_chain().await;
    let (rpc, seen) = recording_rpc(chain).await;
    let app = oz_app_over_chain(&pool, format!("http://{address}"), rpc);
    let key = PrivateKeySigner::random();
    let user = format!("{:#x}", key.address());
    let (status, body) =
        post_transaction(&app, &user, COLLECTION, &signed_split_calldata(&key, FS)).await;
    assert_eq!(status, 503, "{body}");
    assert_eq!(body["not_sent"], true);
    assert!(
        !seen
            .lock()
            .unwrap()
            .iter()
            .any(|r| r["method"] == "eth_estimateGas")
    );
    assert_eq!(row_count(&pool, &user).await, 0);
    assert!(raws.lock().unwrap().is_empty());
}

/// A bid's acceptance on Polygon as the web encodes it (`web-bid-accept.json` beside this file, whose bytes apps/sites
/// `bidAccept.relay.test.ts` checks the web builds): the off-chain marketplace's `accept` of a bidder's
/// trade paying 2 MANA for a token whose id is 2^255 + 7, wrapped in its `executeMetaTransaction` for
/// the seller. Answers that seller and the bytes.
fn web_bid_accept() -> (String, String) {
    let fixture: serde_json::Value = serde_json::from_str(include_str!(concat!(
        env!("DCL_ONE_ROOT"),
        "/services/catalyst/shop/src/evm/tests/web-bid-accept.json"
    )))
    .unwrap();
    let field = |name: &str| fixture[name].as_str().unwrap().to_owned();
    (field("seller"), field("calldata"))
}

/// A price in dollars is held to the minimum as the MANA it settles for at the purchase quote's rate. While there is no
/// rate, one that may be under it is refused for now, not as too low; beside a price in MANA under it no rate helps.
#[tokio::test]
async fn relay_policy_holds_a_dollar_price_to_the_minimum_in_mana() {
    use crate::evm::abi::trade_fixtures::{accept_by, leg, trade_of};
    let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
        return;
    };
    let (upstream, forwards) = spawn_counting_upstream(
        r#"{"ok":true,"txHash":"0x00000000000000000000000000000000000000000000000000000000000000ab"}"#,
    )
    .await;
    let app = router(state(
        pool.clone(),
        Settings {
            transactions_upstream_url: Some(upstream),
            ..Settings::for_tests()
        },
    ));
    let mana: Address = "0xa1c57f48f0deb89f569dfbe6e2b7f46d33606fd4"
        .parse()
        .unwrap();
    // A listing for so many hundredths of a dollar, and one for so many of a MANA.
    let hundredths = |amount: u64| U256::from(amount) * U256::from(10_000_000_000_000_000u64);
    let in_dollars = |cents: u64| leg(2, Address::ZERO, hundredths(cents));
    let in_mana = |amount: u64| leg(1, mana, hundredths(amount));
    let buy_all = async |prices: Vec<crate::evm::abi::offchain::Asset>| {
        let buyer = PrivateKeySigner::random().address();
        let nft = || vec![leg(3, Address::repeat_byte(0xd1), U256::ONE)];
        let listings = prices.into_iter().map(|p| trade_of(nft(), vec![p]));
        let calldata = format!("0x{}", hex::encode(accept_by(buyer, listings.collect())));
        let market = OFF_CHAIN_MARKETPLACES[0];
        post_transaction(&app, &format!("{buyer:#x}"), market, &calldata).await
    };
    let buy = async |cents: u64| buy_all(vec![in_dollars(cents)]).await;
    let (status, body) = buy(60).await;
    assert_eq!(
        (status, &body["code"], &body["not_sent"]),
        (503, &json!("unknown"), &json!(true)),
        "no rate: {body}"
    );
    let (status, body) = buy_all(vec![in_mana(50), in_dollars(500)]).await;
    assert_eq!(
        (status, &body["code"]),
        (400, &json!("sale_price_too_low")),
        "no rate, 0.5 MANA beside $5: {body}"
    );
    let (status, body) = buy_all(vec![in_mana(200), in_dollars(60)]).await;
    assert_eq!(status, 503, "no rate, 2 MANA beside $0.60: {body}");
    let (status, body) = buy(100).await;
    assert_eq!((status, &body["ok"]), (200, &json!(true)), "{body}");
    // At $0.50 per MANA it is 1.2 MANA, and $0.40 is 0.8.
    sqlx::query("INSERT INTO economy.price_snapshots (mana_usd) VALUES (0.5)")
        .execute(&pool)
        .await
        .unwrap();
    let (status, body) = buy(60).await;
    assert_eq!((status, &body["ok"]), (200, &json!(true)), "{body}");
    let (status, body) = buy(40).await;
    assert_eq!(
        (status, &body["code"]),
        (400, &json!("sale_price_too_low")),
        "{body}"
    );
    assert_eq!(forwards.load(std::sync::atomic::Ordering::SeqCst), 2);
}

/// Polygon's off-chain marketplaces a bid may name, as the web knows them
/// (`deployedOffChainMarketplaces`): v3, where it signs new trades (`latestOffChainMarketplace`),
/// and v2 and v1, whose trades are still accepted there.
const OFF_CHAIN_MARKETPLACES: [&str; 3] = [
    "0xe38ef22abe871513555cba89adfe45ab4f548ada",
    "0xa40b1d129b8906888720686f3a01921ddf37716f",
    "0x540fb08edb56aae562864b390542c97f562825ba",
];

/// A bid's acceptance is priced at the MANA the bid pays, never its token id, on every route the
/// relay takes: a local broadcaster and an upstream forward, with or without a chain to verify on.
/// Under the floor, or of a shape it cannot price (whatever the floor), it is refused before anything
/// is forwarded or broadcast.
#[tokio::test]
async fn relay_policy_prices_a_bid_acceptance_at_its_mana_on_every_route() {
    // The relayer control's signer preference is shared: a test that sets it to Direct or Oz would leave the forward
    // without a chain with no route.
    let _mirror_rows = crate::market::tests::support::MIRROR_STATE_LOCK
        .lock()
        .await;
    let Some(pool) = scratch_pool().await else {
        return;
    };
    let (upstream, forwards) = spawn_counting_upstream(
        r#"{"ok":true,"txHash":"0x00000000000000000000000000000000000000000000000000000000000000ab"}"#,
    )
    .await;
    let (chain, raws) = spawn_fake_chain().await;
    let replica = |floor: &str, local: bool, verified: bool| {
        router(state(
            pool.clone(),
            Settings {
                min_sale_value_in_wei: floor.into(),
                transactions_upstream_url: (!local).then(|| upstream.clone()),
                relayer_private_key: local
                    .then(|| hex::encode(PrivateKeySigner::random().to_bytes())),
                meta_tx_broadcast_enabled: local,
                polygon_rpc_url: verified.then(|| chain.clone()),
                ..Settings::for_tests()
            },
        ))
    };
    let routes = [(true, true), (false, true), (false, false)];
    let (bid_seller, web_bid_accept) = web_bid_accept();
    // A bid paying an ERC-20 that is not Polygon's MANA: the same bytes with that token's address.
    let other_token = web_bid_accept.replace(
        "a1c57f48f0deb89f569dfbe6e2b7f46d33606fd4",
        "7777777777777777777777777777777777777777",
    );
    assert_ne!(other_token, web_bid_accept);
    // Built for the same seller: trades of a shape the relay can't price, whatever the floor.
    let unpriceable = {
        use crate::evm::abi::trade_fixtures::{accept_by, leg, trade_of};
        let seller: Address = bid_seller.parse().unwrap();
        let mana: Address = "0xa1c57f48f0deb89f569dfbe6e2b7f46d33606fd4"
            .parse()
            .unwrap();
        let token = Address::repeat_byte(0xd1);
        let five = U256::from(5_000_000_000_000_000_000u64);
        // An asset type past i32, whose low bits read as an ERC-20 (1) or a token (3).
        let wide = |low: u64| (1u64 << 32) + low;
        let hex_of = |calldata: Vec<u8>| format!("0x{}", hex::encode(calldata));
        [
            (
                "a listing priced in a wide asset type",
                trade_of(
                    vec![leg(3, token, U256::ONE)],
                    vec![leg(wide(1), mana, five)],
                ),
            ),
            (
                "a bid for a wide asset type",
                trade_of(
                    vec![leg(1, mana, five)],
                    vec![leg(wide(3), token, U256::ONE)],
                ),
            ),
            (
                "a listing with a price in MANA and one in another ERC-20",
                trade_of(
                    vec![leg(3, token, U256::ONE)],
                    vec![leg(1, mana, five), leg(1, Address::repeat_byte(0x77), five)],
                ),
            ),
        ]
        .map(|(what, trade)| (what, hex_of(accept_by(seller, vec![trade]))))
    };
    for (local, verified) in routes {
        for marketplace in OFF_CHAIN_MARKETPLACES {
            let route = format!("local {local}, chain {verified}, {marketplace}");
            let app = replica("2000000000000000001", local, verified);
            let (status, body) =
                post_transaction(&app, &bid_seller, marketplace, &web_bid_accept).await;
            assert_eq!(status, 400, "{route}: {body}");
            assert_eq!(body["code"], "sale_price_too_low", "{route}: {body}");
            for floor in ["0", "1000000000000000000"] {
                let app = replica(floor, local, verified);
                let refused = std::iter::once(("a bid paying another ERC-20", &other_token))
                    .chain(unpriceable.iter().map(|(what, calldata)| (*what, calldata)));
                for (what, calldata) in refused {
                    let (status, body) =
                        post_transaction(&app, &bid_seller, marketplace, calldata).await;
                    assert_eq!(status, 400, "{route}, floor {floor}, {what}: {body}");
                    assert_eq!(
                        body["code"], "invalid_transaction",
                        "{route}, floor {floor}, {what}: {body}"
                    );
                    assert!(
                        body["message"]
                            .as_str()
                            .is_some_and(|m| m.contains("cannot price")),
                        "{route}, floor {floor}, {what}: refused for its price: {body}"
                    );
                }
            }
        }
    }
    assert_eq!(forwards.load(std::sync::atomic::Ordering::SeqCst), 0);
    assert!(raws.lock().unwrap().is_empty());
    // At the floor, a forward that leaves the signature to the upstream relays it, on each marketplace.
    for (sent, marketplace) in OFF_CHAIN_MARKETPLACES.into_iter().enumerate() {
        let app = replica("2000000000000000000", false, false);
        let (status, body) =
            post_transaction(&app, &bid_seller, marketplace, &web_bid_accept).await;
        assert_eq!(status, 200, "{marketplace}: {body}");
        assert_eq!(
            forwards.load(std::sync::atomic::Ordering::SeqCst),
            sent + 1,
            "{marketplace}"
        );
    }
    cleanup_user(&pool, &bid_seller).await;
}

/// The acceptance of a bid on a copy of a flagged item is neither forwarded nor recorded; it is
/// relayed once the flag is cleared.
#[tokio::test]
async fn relay_policy_does_not_settle_a_sale_of_a_flagged_asset() {
    use crate::market::moderation;
    let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
        return;
    };
    let (upstream, forwards) = spawn_counting_upstream(
        r#"{"ok":true,"txHash":"0x00000000000000000000000000000000000000000000000000000000000000ab"}"#,
    )
    .await;
    let app = router(state(
        pool.clone(),
        Settings {
            transactions_upstream_url: Some(upstream),
            ..Settings::for_tests()
        },
    ));
    let (seller, calldata) = web_bid_accept();
    let marketplace = OFF_CHAIN_MARKETPLACES[0];
    let sold = crate::reported::relayed_assets(
        137,
        marketplace.parse().unwrap(),
        &hex::decode(calldata.trim_start_matches("0x")).unwrap(),
    )
    .unwrap();
    let [asset] = &sold[..] else {
        panic!("one token is sold: {sold:?}")
    };
    // The token is copy 7 of item 2^255 / 2^216.
    let (contract, item) = (asset.contract.to_string(), (1u64 << 39).to_string());
    moderation::tests::flag(&pool, "matic", &contract, "item", &item).await;
    let (status, body) = post_transaction(&app, &seller, marketplace, &calldata).await;
    assert_eq!(status, 403, "{body}");
    assert_eq!(
        body["message"],
        moderation::Refusal::Flagged.to_string(),
        "{body}"
    );
    assert_eq!(forwards.load(std::sync::atomic::Ordering::SeqCst), 0);
    assert_eq!(row_count(&pool, &seller).await, 0, "nothing is reserved");

    moderation::tests::clear(&pool, &contract).await;
    let (status, body) = post_transaction(&app, &seller, marketplace, &calldata).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(forwards.load(std::sync::atomic::Ordering::SeqCst), 1);
}
