use super::*;
use crate::evm::abi::trade_fixtures::{accept_of, coupon_accept_of, leg, trade_of, wrap_combined};
use crate::test_db::OwnDatabase;
use alloy_primitives::address;

alloy_sol_types::sol! {
    function cancelOrder(address nftAddress, uint256 assetId) external;
    function setApprovalForAll(address operator, bool approved) external;
}

const POLYGON: u64 = 137;
const MARKETPLACE: Address = address!("0x540fb08edb56aae562864b390542c97f562825ba");
const MARKETPLACE_V2: Address = address!("0x480a0f4e360e8964e68858dd231c2922f1df45ef");
const BID_V2: Address = address!("0xb96697fa4a3361ba35b774a42c58daccaad1b8e1");
const COLLECTION: Address = address!("0x0de00d1d548c0ff2766754cedf695fd5c9e753dd");
const LISTED_ID: U256 = U256::from_limbs([359, 0, 0, 0]);
const CLEAN_ID: U256 = U256::from_limbs([358, 0, 0, 0]);

fn count(chain: u64, contract: &str) -> usize {
    LISTED[&(chain, contract.parse().unwrap())].len()
}

fn land(token_id: U256) -> Token {
    Token {
        chain_id: 1,
        contract: LAND_MAINNET.land_registry.parse().unwrap(),
        token_id,
    }
}

fn estate_token(id: u64) -> Token {
    Token {
        chain_id: 1,
        contract: LAND_MAINNET.estate_registry.parse().unwrap(),
        token_id: U256::from(id),
    }
}

#[test]
fn the_list_is_the_old_marketplaces() {
    let of = |chain: u64| -> usize {
        LISTED
            .iter()
            .filter(|((c, _), _)| *c == chain)
            .map(|(_, ids)| ids.len())
            .sum()
    };
    assert_eq!((LISTED.len(), of(1), of(137)), (9, 1_497, 15));
    assert_eq!(count(1, LAND_MAINNET.land_registry), 11);
    assert_eq!(count(1, LAND_MAINNET.estate_registry), 2);
    assert_eq!(LISTED_PARCELS.len(), 11);
    // Every id is written once, in canonical decimal.
    let raw: HashMap<String, Vec<String>> = serde_json::from_str(TOKENS_JSON).unwrap();
    let written: usize = raw.values().map(Vec::len).sum();
    assert_eq!(written, 1_512);
    for (key, ids) in raw {
        assert_eq!(key, key.to_lowercase());
        for id in ids {
            assert_eq!(parse_decimal(&id).unwrap().to_string(), id);
        }
    }
}

#[test]
fn only_a_token_asset_names_a_token() {
    let contract = format!("{COLLECTION:#X}").replacen("0X", "0x", 1);
    let token = Token::of_asset(POLYGON, 3, &contract, Some("359")).unwrap();
    assert!(token.is_listed(), "an address is matched in any case");
    assert!(
        !Token {
            chain_id: 1,
            ..token
        }
        .is_listed(),
        "another chain"
    );
    assert_eq!(Token::of_asset(POLYGON, 4, &contract, Some("359")), None);
    assert_eq!(Token::of_asset(POLYGON, 3, &contract, None), None);
}

#[test]
fn a_relayed_sale_or_offer_is_refused_only_for_a_listed_token() {
    let mana = Address::repeat_byte(0x77);
    let price = || leg(1, mana, U256::from(5));
    for (id, reported) in [(LISTED_ID, true), (CLEAN_ID, false)] {
        let nft = || leg(3, COLLECTION, id);
        let listing = || trade_of(vec![nft()], vec![price()]);
        let clean = trade_of(vec![leg(3, COLLECTION, CLEAN_ID)], vec![price()]);
        let bundle = trade_of(vec![leg(3, COLLECTION, CLEAN_ID), nft()], vec![price()]);
        let user = Address::repeat_byte(0x22);
        let calls = [
            ("a listing", MARKETPLACE, accept_of(vec![listing()])),
            (
                "a bid",
                MARKETPLACE,
                accept_of(vec![trade_of(vec![price()], vec![nft()])]),
            ),
            ("a bundle", MARKETPLACE, accept_of(vec![bundle])),
            (
                "the second trade",
                MARKETPLACE,
                accept_of(vec![clean, listing()]),
            ),
            (
                "under a coupon",
                MARKETPLACE,
                coupon_accept_of(vec![listing()]),
            ),
            (
                "a legacy order",
                MARKETPLACE_V2,
                wrap_combined(
                    abi::executeOrderCall {
                        nftAddress: COLLECTION,
                        assetId: id,
                        price: U256::from(5),
                    }
                    .abi_encode(),
                ),
            ),
            (
                "a legacy order with a fingerprint",
                MARKETPLACE_V2,
                wrap_combined(
                    estate::safeExecuteOrderCall {
                        nftAddress: COLLECTION,
                        assetId: id,
                        price: U256::from(5),
                        fingerprint: Default::default(),
                    }
                    .abi_encode(),
                ),
            ),
            (
                "a legacy bid",
                BID_V2,
                wrap_combined(
                    abi::placeBidCall {
                        _tokenAddress: COLLECTION,
                        _tokenId: id,
                        _price: U256::from(5),
                        _duration: U256::from(86_400),
                    }
                    .abi_encode(),
                ),
            ),
            (
                "a legacy bid with a fingerprint",
                BID_V2,
                wrap_combined(
                    estate::placeBidCall {
                        _tokenAddress: COLLECTION,
                        _tokenId: id,
                        _price: U256::from(5),
                        _duration: U256::from(86_400),
                        _fingerprint: Default::default(),
                    }
                    .abi_encode(),
                ),
            ),
            (
                "a legacy bid's acceptance",
                COLLECTION,
                wrap_combined(
                    abi::safeTransferFromCall {
                        from: user,
                        to: BID_V2,
                        tokenId: id,
                        data: vec![1; 32].into(),
                    }
                    .abi_encode(),
                ),
            ),
            (
                "a legacy bid's acceptance by a batch transfer",
                COLLECTION,
                wrap_combined(
                    abi::safeBatchTransferFromCall {
                        from: user,
                        to: BID_V2,
                        tokenIds: vec![CLEAN_ID, id],
                        data: vec![1; 32].into(),
                    }
                    .abi_encode(),
                ),
            ),
        ];
        for (what, target, data) in calls {
            assert_eq!(
                relays_a_reported_sale(POLYGON, target, &data),
                Ok(reported),
                "{what} of {id}"
            );
        }
    }
}

#[test]
fn transferring_or_cancelling_a_listed_token_stays_open() {
    let transfer = wrap_combined(
        abi::safeTransferFromCall {
            from: Address::repeat_byte(0x22),
            to: Address::repeat_byte(0x33),
            tokenId: LISTED_ID,
            data: Default::default(),
        }
        .abi_encode(),
    );
    assert_eq!(
        relays_a_reported_sale(POLYGON, COLLECTION, &transfer),
        Ok(false)
    );
    let cancel = wrap_combined(
        offchain::cancelSignatureCall {
            _trades: vec![trade_of(
                vec![leg(3, COLLECTION, LISTED_ID)],
                vec![leg(1, Address::repeat_byte(0x77), U256::from(5))],
            )],
        }
        .abi_encode(),
    );
    assert_eq!(
        relays_a_reported_sale(POLYGON, MARKETPLACE, &cancel),
        Ok(false)
    );
}

#[test]
fn use_credits_is_read_through_to_the_call_it_wraps() {
    use crate::policy_entry::{credits_managers, encode_use_credits, manager_routes};
    let routes = manager_routes(ChainId(POLYGON)).unwrap();
    // Every typed route is a sale target the rule decodes.
    assert!(
        routes
            .marketplaces
            .iter()
            .all(|m| abi::sale_target(POLYGON, *m) == Some(SaleKind::OffChainMarketplace))
    );
    for (id, reported) in [(LISTED_ID, true), (CLEAN_ID, false)] {
        let accept = offchain::acceptCall {
            _trades: vec![trade_of(
                vec![leg(3, COLLECTION, id)],
                vec![leg(1, routes.mana, U256::from(5))],
            )],
        }
        .abi_encode();
        let order = abi::executeOrderCall {
            nftAddress: COLLECTION,
            assetId: id,
            price: U256::from(5),
        }
        .abi_encode();
        for (target, call) in [
            (routes.marketplaces[0], accept),
            (routes.legacy_marketplace, order),
        ] {
            let used = encode_use_credits(
                target,
                call[..4].try_into().unwrap(),
                call[4..].to_vec(),
                U256::from(5),
                U256::ZERO,
                U256::from(5),
            );
            for manager in credits_managers(ChainId(POLYGON)) {
                assert_eq!(
                    relays_a_reported_sale(POLYGON, *manager, &wrap_combined(used.clone())),
                    Ok(reported)
                );
            }
        }
    }
}

#[tokio::test]
async fn an_estate_counts_while_it_holds_a_reported_parcel() {
    let Some(db) = OwnDatabase::create("reported_tokens").await else {
        return;
    };
    let pool = &db.pool;
    let parcel: U256 = LISTED_PARCELS[0].parse().unwrap();
    assert_eq!(refuse(pool, [land(parcel)]).await, Err(Refusal::Reported));
    assert_eq!(refuse(pool, [land(U256::from(1))]).await, Ok(()));
    assert_eq!(
        refuse(pool, [estate_token(23)]).await,
        Ok(()),
        "a node without the LAND index has only the list"
    );
    let listed = LISTED[&(1, LAND_MAINNET.estate_registry.parse().unwrap())]
        .iter()
        .next()
        .unwrap();
    assert_eq!(
        refuse(
            pool,
            [Token {
                token_id: *listed,
                ..estate_token(0)
            }]
        )
        .await,
        Err(Refusal::Reported)
    );

    crate::test_db::publish_land_owner(pool, LAND_MAINNET.estate_registry, "23", "0x01").await;
    let folded = async |at: &str| {
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE land_authz.index_cursor SET folded_at = {at}"
        )))
        .execute(pool)
        .await
        .unwrap();
    };
    folded("timezone('UTC', now()) - interval '1 day'").await;
    assert_eq!(
        refuse(pool, [estate_token(23)]).await,
        Err(Refusal::Unchecked),
        "a stopped index"
    );
    folded("timezone('UTC', now())").await;
    assert_eq!(refuse(pool, [estate_token(23)]).await, Ok(()));
    sqlx::query(
        "INSERT INTO land_authz.estate_land (land_token_id, estate_token_id, updated_block, updated_log) \
         VALUES ($1::text::numeric, 23, 1, 0)",
    )
    .bind(&LISTED_PARCELS[0])
    .execute(pool)
    .await
    .unwrap();
    assert_eq!(
        refuse(pool, [land(U256::from(1)), estate_token(23)]).await,
        Err(Refusal::Reported)
    );
    assert_eq!(
        refuse(pool, [estate_token(24)]).await,
        Ok(()),
        "another Estate"
    );
    sqlx::query("DELETE FROM land_authz.estate_land")
        .execute(pool)
        .await
        .unwrap();
    assert_eq!(refuse(pool, [estate_token(23)]).await, Ok(()), "it left");
    db.drop().await;
}

#[test]
fn a_sale_call_that_does_not_decode_names_no_tokens() {
    use crate::policy_entry::{credits_managers, encode_use_credits};
    let order = abi::executeOrderCall {
        nftAddress: COLLECTION,
        assetId: LISTED_ID,
        price: U256::from(5),
    }
    .abi_encode();
    let cut = &order[..order.len() - 1];
    assert_eq!(sold_tokens(POLYGON, MARKETPLACE_V2, cut), Err(Undecodable));
    let manager = credits_managers(ChainId(POLYGON))[0];
    let wrapped = |data: &[u8]| {
        encode_use_credits(
            MARKETPLACE_V2,
            order[..4].try_into().unwrap(),
            data.to_vec(),
            U256::from(5),
            U256::ZERO,
            U256::from(5),
        )
    };
    let cut_inner = wrapped(&order[4..order.len() - 1]);
    assert_eq!(sold_tokens(POLYGON, manager, &cut_inner), Err(Undecodable));
    assert_eq!(
        sold_tokens(POLYGON, manager, &USE_CREDITS_SELECTOR),
        Err(Undecodable)
    );
    assert_eq!(
        sold_tokens(POLYGON, manager, &wrapped(&order[4..])).map(|tokens| tokens.len()),
        Ok(1)
    );
    assert_eq!(
        sold_tokens(POLYGON, Address::ZERO, &wrapped(&order[4..])).map(|tokens| tokens.len()),
        Ok(1),
        "a checkout may not name the manager"
    );
    for other in [&[][..], &[0xde, 0xad], &[0xde, 0xad, 0xbe, 0xef]] {
        assert_eq!(sold_tokens(POLYGON, manager, other), Ok(Vec::new()));
    }
}

/// Trades may share one encoding, so a small call can name far more data than
/// it carries: it is refused, not expanded.
#[test]
fn a_call_that_expands_past_its_bound_is_not_decoded() {
    let mut asset = leg(3, COLLECTION, LISTED_ID);
    asset.extra = vec![1; 16 * 1024].into();
    let one = offchain::acceptCall {
        _trades: vec![trade_of(vec![asset], vec![])],
    }
    .abi_encode();
    let word = |n: usize| U256::from(n).to_be_bytes::<32>();
    let shared = |trades: usize| {
        let mut call = one[..4 + 32].to_vec();
        call.extend(word(trades));
        call.extend((0..trades).flat_map(|_| word(trades * 32)));
        call.extend(&one[4 + 3 * 32..]);
        call
    };
    assert_eq!(shared(1), one);
    assert_eq!(
        sold_tokens(POLYGON, MARKETPLACE, &shared(2)).map(|tokens| tokens.len()),
        Ok(2)
    );
    let big = shared(1_024);
    assert!(big.len() < 64 * 1024, "{}", big.len());
    assert_eq!(sold_tokens(POLYGON, MARKETPLACE, &big), Err(Undecodable));
}

/// What a call settles: a listing, a bid's acceptance and a mint, on every
/// route the relay takes. An offer, a transfer, a cancellation and a
/// permission settle nothing.
#[test]
fn a_settling_call_names_the_tokens_and_items_it_sells() {
    use crate::policy_entry::{credits_managers, encode_use_credits, manager_routes};
    let routes = manager_routes(ChainId(POLYGON)).unwrap();
    let store = routes.collection_store;
    let price = || leg(1, routes.mana, U256::from(5));
    let token = AssetId::token(ChainId(POLYGON), COLLECTION.into(), CLEAN_ID);
    let item = AssetId::item(ChainId(POLYGON), COLLECTION.into(), U256::from(4));
    let sold = |target: Address, call: &[u8]| settled_assets(POLYGON, target, call).unwrap();
    let accept = |sent: Vec<_>, received: Vec<_>| {
        offchain::acceptCall {
            _trades: vec![trade_of(sent, received)],
        }
        .abi_encode()
    };
    let minted = accept(vec![leg(4, COLLECTION, U256::from(4))], vec![price()]);
    let buy = abi::buyCall {
        itemsToBuy: vec![abi::ItemToBuy {
            collection: COLLECTION,
            ids: vec![U256::from(4)],
            prices: vec![U256::from(5)],
            beneficiaries: vec![Address::repeat_byte(0x22)],
        }],
    }
    .abi_encode();
    let transfer = |to: Address| {
        abi::safeTransferFromCall {
            from: Address::repeat_byte(0x22),
            to,
            tokenId: CLEAN_ID,
            data: vec![1; 32].into(),
        }
        .abi_encode()
    };
    let bid = abi::placeBidCall {
        _tokenAddress: COLLECTION,
        _tokenId: CLEAN_ID,
        _price: U256::from(5),
        _duration: U256::from(86_400),
    }
    .abi_encode();
    let order = abi::executeOrderCall {
        nftAddress: COLLECTION,
        assetId: CLEAN_ID,
        price: U256::from(5),
    }
    .abi_encode();
    let cancel = offchain::cancelSignatureCall {
        _trades: vec![trade_of(vec![leg(3, COLLECTION, CLEAN_ID)], vec![price()])],
    }
    .abi_encode();
    let list = abi::createOrderCall {
        nftAddress: COLLECTION,
        assetId: CLEAN_ID,
        priceInWei: U256::from(5),
        expiresAt: U256::from(86_400),
    }
    .abi_encode();
    let cancel_order = cancelOrderCall {
        nftAddress: COLLECTION,
        assetId: CLEAN_ID,
    }
    .abi_encode();
    let permission = setApprovalForAllCall {
        operator: MARKETPLACE,
        approved: false,
    }
    .abi_encode();
    for (what, target, call, assets) in [
        ("a cancelled listing", MARKETPLACE, cancel, vec![]),
        ("a legacy listing", MARKETPLACE_V2, list, vec![]),
        (
            "a cancelled legacy listing",
            MARKETPLACE_V2,
            cancel_order,
            vec![],
        ),
        ("a permission turned off", COLLECTION, permission, vec![]),
        (
            "a listing",
            MARKETPLACE,
            accept(vec![leg(3, COLLECTION, CLEAN_ID)], vec![price()]),
            vec![token],
        ),
        (
            "a bid's acceptance",
            MARKETPLACE,
            accept(vec![price()], vec![leg(3, COLLECTION, CLEAN_ID)]),
            vec![token],
        ),
        ("an item order", MARKETPLACE, minted.clone(), vec![item]),
        ("a store mint", store, buy.clone(), vec![item]),
        ("a legacy order", MARKETPLACE_V2, order, vec![token]),
        (
            "a legacy bid's acceptance",
            COLLECTION,
            transfer(BID_V2),
            vec![token],
        ),
        (
            "a transfer",
            COLLECTION,
            transfer(Address::repeat_byte(0x33)),
            vec![],
        ),
        ("a legacy bid", BID_V2, bid, vec![]),
    ] {
        assert_eq!(sold(target, &call), assets, "{what}");
        assert_eq!(
            relayed_assets(POLYGON, target, &wrap_combined(call)),
            Ok(assets),
            "{what}, relayed"
        );
    }
    for (target, call) in [(MARKETPLACE, minted), (store, buy)] {
        let used = encode_use_credits(
            target,
            call[..4].try_into().unwrap(),
            call[4..].to_vec(),
            U256::from(5),
            U256::ZERO,
            U256::from(5),
        );
        let manager = credits_managers(ChainId(POLYGON))[0];
        assert_eq!(sold(manager, &used), vec![item], "with credits");
    }
}
