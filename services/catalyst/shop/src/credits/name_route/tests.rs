//! A NAME paid with credits, through the routers as `serve` mounts them over a
//! database of the test's own: the NAME credit, the route the node checks and
//! co-signs over Across's recorded answer (made out to this node's executor and
//! the signer), the relay's acceptance of that call exactly once, and every
//! refusal before anything is stored or signed.

use std::sync::{Arc, Mutex};

use alloy::signers::local::PrivateKeySigner;
use alloy_primitives::{Address, B256, U256, address};
use alloy_sol_types::SolCall;
use async_trait::async_trait;
use axum::Router;
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;

use super::across::{Quote, QuoteRequest, Quotes};
use super::route::{self, POLYGON_TO_ETHEREUM, Pins, SwapAndDepositData};
use super::route_tests::{RATE_AT_QUOTE, rebound};
use super::{Availability, NameHolders, NameRoutes, Settings as RouteSettings, TEST_EXECUTOR};
use crate::credits::digest::{ExternalCallIdentity, parse_bytes32};
use crate::credits::settlement::{FixedGate, IssuanceGate};
use crate::credits::tests::{
    FakeMarket, OwnDatabase, Wallet, app, call, scratch_wallet, seed_wallet, send, signed_headers,
};
use crate::credits::{RawSettings, Settings, SharedState, State};
use crate::guards::relay::guard_meta_transaction;
use crate::http::Outbound;
use crate::policy_entry::{DCL_ONE_POLYGON_MANAGER, EXECUTOR_EXECUTE_SELECTOR, credits_abi};

const NAME: &str = "dclonefixture1";
const RECOVERY: Address = address!("0x00000000000000000000000000000000000000ee");
/// 100 MANA at 0.05 USD: 5 USD, 50 credits.
const NAME_CENTS: i64 = 500;
const LEGACY: &str = "/credits/credits-name-route";
const CANONICAL: &str = "/shop-api/v1/names/credit-route";

fn manager() -> String {
    format!("{DCL_ONE_POLYGON_MANAGER:#x}")
}

fn now_s() -> u64 {
    u64::try_from(chrono::Utc::now().timestamp()).unwrap()
}

/// Across, answering with its recorded route made out to the request.
#[derive(Default)]
struct Recorded {
    asked: Mutex<Vec<QuoteRequest>>,
    /// Applied to the route before it is answered.
    change: Mutex<Option<fn(&mut SwapAndDepositData)>>,
    /// Seconds from now the quote expires at.
    expires_in: Mutex<Option<u64>>,
    /// The answer names no expiry.
    no_expiry: Mutex<bool>,
    down: Mutex<bool>,
}

#[async_trait]
impl Quotes for Recorded {
    async fn swap_approval(&self, pins: &Pins, request: &QuoteRequest) -> Result<Quote, String> {
        self.asked.lock().unwrap().push(request.clone());
        if *self.down.lock().unwrap() {
            return Err("Across answered 500".to_string());
        }
        let change = *self.change.lock().unwrap();
        let fill_deadline = u32::try_from(now_s() + 6 * 3600).unwrap();
        let data = rebound(
            request.executor,
            request.recovery,
            &request.name,
            request.beneficiary,
            fill_deadline,
            |swap| {
                if let Some(change) = change {
                    change(swap);
                }
            },
        );
        Ok(Quote {
            id: "n8vjs-test".to_string(),
            to: pins.periphery,
            chain_id: pins.origin_chain_id,
            data,
            expires_at: (!*self.no_expiry.lock().unwrap())
                .then(|| now_s() + self.expires_in.lock().unwrap().unwrap_or(300)),
            expected_fill_time: 7,
        })
    }
}

/// The names index: the labels in it are held, any case.
#[derive(Default)]
struct Held(Mutex<Vec<String>>, Mutex<bool>);

#[async_trait]
impl NameHolders for Held {
    async fn is_held(&self, label: &str) -> Result<bool, String> {
        if *self.1.lock().unwrap() {
            return Err("the names index is stale".to_string());
        }
        Ok(self
            .0
            .lock()
            .unwrap()
            .iter()
            .any(|held| held.eq_ignore_ascii_case(label)))
    }
}

/// A manager that issues purchase credits and allows no NAME route.
struct NoNameRoutes;

#[async_trait]
impl IssuanceGate for NoNameRoutes {
    async fn check(&self, _manager: Address, _signer: Address) -> Result<(), String> {
        Ok(())
    }

    async fn check_publication(&self, _: Address, _: Address, _: Address) -> Result<(), String> {
        Ok(())
    }

    async fn check_name_route(
        &self,
        _: Address,
        _: Address,
        executor: Address,
        _: Address,
    ) -> Result<(), String> {
        Err(format!(
            "the manager does not allow execute on the NAME executor {executor:#x}"
        ))
    }
}

/// A manager that allows everything, reading every account's code as given.
struct AccountCode(Result<bool, String>);

#[async_trait]
impl IssuanceGate for AccountCode {
    async fn check(&self, _manager: Address, _signer: Address) -> Result<(), String> {
        Ok(())
    }

    async fn check_publication(&self, _: Address, _: Address, _: Address) -> Result<(), String> {
        Ok(())
    }

    async fn check_name_route(
        &self,
        _: Address,
        _: Address,
        _: Address,
        _: Address,
    ) -> Result<(), String> {
        Ok(())
    }

    async fn account_has_code(&self, _account: Address) -> Result<bool, String> {
        self.0.clone()
    }
}

/// A contract wallet that accepts every signature: what lets a test sign in
/// as one.
struct AnyContract;

#[async_trait]
impl crate::auth::Eip1654Validator for AnyContract {
    fn fresh_validator(&self) -> Option<&dyn crate::auth::Eip1654Validator> {
        Some(self)
    }

    async fn validate_signature(
        &self,
        _contract_address: &str,
        _hash: &[u8],
        _signature: &[u8],
    ) -> Result<bool, crate::auth::AuthError> {
        Ok(true)
    }

    async fn validate_signature_at_block(
        &self,
        _contract_address: &str,
        _hash: &[u8],
        _signature: &[u8],
        _block: u64,
    ) -> Result<bool, crate::auth::AuthError> {
        Ok(true)
    }
}

fn settings(
    recovery: Option<Address>,
    co_signer_key: Option<String>,
    signer_key: String,
) -> Settings {
    let mut settings = Settings::parse(RawSettings {
        writes_enabled: true,
        credits_onchain_authorize_enabled: true,
        credits_signer_key: Some(signer_key),
        credits_external_call_signer_key: co_signer_key,
        credits_manager_contract: Some(manager()),
        name_route_recovery: recovery.map(|r| format!("{r:#x}")),
        name_route_across_api_url: super::across::DEFAULT_API_URL.to_string(),
        mana_price_max_staleness_secs: 3600,
        ..RawSettings::default()
    })
    .unwrap();
    settings.usage = crate::credits::usage::Settings {
        enabled: true,
        rpc_url: Some("http://127.0.0.1:9/".into()),
        chain_id: 137,
        contract: Some(manager()),
        ..crate::credits::usage::Settings::default()
    };
    settings
}

fn key() -> (String, Address) {
    let signer = PrivateKeySigner::random();
    (hex::encode(signer.to_bytes()), signer.address())
}

struct Lane {
    _db: OwnDatabase,
    pool: PgPool,
    app: Router,
    buyer: Wallet,
    /// Who signs the credits.
    signer: Address,
    co_signer: Address,
    across: Arc<Recorded>,
    held: Arc<Held>,
}

#[derive(Default)]
struct Without {
    recovery: bool,
    name_route_grant: bool,
    handover_fold: bool,
    /// Reads every account's code as this instead.
    plain_accounts: Option<Result<bool, String>>,
    /// The MANA/USD rate the market answers, instead of 0.05.
    mana_usd: Option<&'static str>,
}

async fn lane(without: Without) -> Option<Lane> {
    let db = OwnDatabase::create("name_route").await?;
    let pool = db.pool.clone();
    let (signer_key, signer) = key();
    let (co_signer_key, co_signer) = key();
    sqlx::query("INSERT INTO credits.usage_index_cursor (chain_id, contract, last_block, folded_block, folded_at) VALUES (137, $1, 100, 100, timezone('UTC', now()))")
        .bind(manager())
        .execute(&pool)
        .await
        .unwrap();
    let across = Arc::new(Recorded::default());
    let held = Arc::new(Held::default());
    let gate: Arc<dyn IssuanceGate> = match (without.name_route_grant, without.plain_accounts) {
        (true, _) => Arc::new(NoNameRoutes),
        (false, Some(code)) => Arc::new(AccountCode(code)),
        (false, None) => Arc::new(FixedGate(Ok(()))),
    };
    let state: SharedState = Arc::new(
        State::with_sources(
            pool.clone(),
            Outbound::for_tests(),
            {
                let mut config = settings(
                    (!without.recovery).then_some(RECOVERY),
                    Some(co_signer_key),
                    signer_key,
                );
                if without.handover_fold {
                    // Keep the fixture's test executor. Its existing cursor has
                    // a fresh fold, but no publication for the transfer.
                    config.usage.start_block = 100;
                    config.usage.handover_block = Some(100);
                }
                config
            },
            Arc::new(FakeMarket::default().with_mana_usd(without.mana_usd.unwrap_or("0.05"))),
            Some(Arc::new(AnyContract)),
        )
        .with_gate(gate)
        .with_name_route_quotes(across.clone())
        .with_name_holders(held.clone()),
    );
    let buyer = scratch_wallet();
    seed_wallet(&pool, &buyer.address, "0", "3000").await;
    let app = app(state.clone()).nest("/shop-api", crate::credits::shop_router(state));
    Some(Lane {
        _db: db,
        pool,
        app,
        buyer,
        signer,
        co_signer,
        across,
        held,
    })
}

async fn route(lane: &Lane, path: &str, query: &str) -> (StatusCode, Value) {
    route_on(&lane.app, &lane.buyer, path, query).await
}

/// [`route`] from a spawned task, which can't borrow the lane.
async fn route_on(app: &Router, buyer: &Wallet, path: &str, query: &str) -> (StatusCode, Value) {
    let headers = signed_headers(buyer, "get", path).await;
    let (status, _, body) = send(app, "GET", &format!("{path}?{query}"), headers, None).await;
    (status, body)
}

async fn name_credit(lane: &Lane, name: &str) -> (StatusCode, Value) {
    call(
        &lane.app,
        &lane.buyer,
        "post",
        "/credits/credits/authorize",
        &[],
        Some(json!({ "usdPriceCents": NAME_CENTS, "name": name })),
    )
    .await
}

async fn authorizations(pool: &PgPool) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM credits.authorizations")
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn stored(pool: &PgPool) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM credits.name_routes")
        .fetch_one(pool)
        .await
        .unwrap()
}

/// The external call a route answer names, as the manager hashes it.
fn sent(sender: Address, answer: &Value) -> ExternalCallIdentity {
    let call = &answer["externalCall"];
    let bytes =
        |field: &str| hex::decode(call[field].as_str().unwrap().trim_start_matches("0x")).unwrap();
    ExternalCallIdentity {
        sender,
        chain_id: 137,
        manager: DCL_ONE_POLYGON_MANAGER,
        target: call["target"].as_str().unwrap().parse().unwrap(),
        selector: bytes("selector").try_into().unwrap(),
        data: bytes("data"),
        expires_at: U256::from(call["expiresAt"].as_u64().unwrap()),
        salt: parse_bytes32(call["salt"].as_str().unwrap()).unwrap(),
    }
}

#[derive(Clone)]
struct UseCredits {
    sender: String,
    args: credits_abi::UseCreditsArgs,
}

impl UseCredits {
    fn new(sender: &str, credit: &Value, call: &ExternalCallIdentity) -> Self {
        let credit = &credit["credit"];
        let value = U256::from_str_radix(credit["amount"].as_str().unwrap(), 10).unwrap();
        Self {
            sender: sender.to_string(),
            args: credits_abi::UseCreditsArgs {
                credits: vec![credits_abi::Credit {
                    value,
                    expiresAt: U256::from(credit["expiresAt"].as_u64().unwrap()),
                    salt: parse_bytes32(credit["id"].as_str().unwrap()).unwrap(),
                }],
                creditsSignatures: vec![Default::default()],
                externalCall: credits_abi::ExternalCall {
                    target: call.target,
                    selector: call.selector.into(),
                    data: call.data.clone().into(),
                    expiresAt: call.expires_at,
                    salt: call.salt,
                },
                customExternalCallSignature: Default::default(),
                maxUncreditedValue: U256::ZERO,
                maxCreditedValue: value.min(route::NAME_PRICE_WEI),
            },
        }
    }

    fn with(&self, change: impl FnOnce(&mut credits_abi::UseCreditsArgs)) -> Self {
        let mut changed = self.clone();
        change(&mut changed.args);
        changed
    }

    async fn relayed(&self, pool: &PgPool) -> Result<(), String> {
        let inner = credits_abi::useCreditsCall {
            _args: self.args.clone(),
        }
        .abi_encode();
        let meta = crate::evm::abi::executeMetaTransactionCall {
            userAddress: self.sender.parse().unwrap(),
            functionSignature: inner.into(),
            sigR: B256::ZERO,
            sigS: B256::ZERO,
            sigV: 27,
        };
        guard_meta_transaction(
            pool,
            137,
            &self.sender,
            &manager(),
            &format!("0x{}", hex::encode(meta.abi_encode())),
        )
        .await
        .map_err(|e| e.to_string())
    }
}

#[tokio::test]
async fn a_name_credit_pays_through_a_route_the_node_checked_signed_and_relays_once() {
    let Some(lane) = lane(Without::default()).await else {
        return;
    };
    let (status, credit) = name_credit(&lane, NAME).await;
    assert_eq!(
        status,
        StatusCode::OK,
        "a NAME credit is issued while NAME routes are on: {credit}"
    );
    assert_eq!(credit["usdCents"], NAME_CENTS);
    let line: (String, String, i64) = sqlx::query_as(
        "SELECT sale_kind, registered_name, asset_chain_id FROM credits.authorization_lines",
    )
    .fetch_one(&lane.pool)
    .await
    .unwrap();
    assert_eq!(
        line,
        ("primary_name_registration".to_string(), NAME.to_string(), 1),
        "the credit's one line is the NAME"
    );

    let (status, answer) = route(&lane, LEGACY, &format!("name={NAME}&chainId=137")).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let buyer: Address = lane.buyer.address.parse().unwrap();
    let asked = lane.across.asked.lock().unwrap().clone();
    assert_eq!(
        asked,
        vec![QuoteRequest {
            executor: TEST_EXECUTOR,
            recovery: RECOVERY,
            name: NAME.to_string(),
            beneficiary: buyer,
        }],
        "one quote, for this node's executor, recovery address, the NAME and the signer"
    );
    assert_eq!(
        answer["externalCall"]["target"],
        format!("{TEST_EXECUTOR:#x}")
    );
    assert_eq!(
        answer["externalCall"]["selector"],
        format!("0x{}", hex::encode(EXECUTOR_EXECUTE_SELECTOR))
    );
    assert_eq!(answer["provider"], "across");
    assert_eq!(answer["fromChainId"], "137");
    assert_eq!(answer["toChainId"], "1");
    assert_eq!(answer["quoteId"], "n8vjs-test");
    let call = sent(buyer, &answer);
    assert_eq!(
        call.salt[..16],
        route::binding(NAME, buyer)[..],
        "the salt's first half binds the NAME and the beneficiary"
    );
    let expires = u64::try_from(call.expires_at).unwrap();
    assert!(
        (now_s() + 290..=now_s() + 300).contains(&expires),
        "the quote's expiry, under the route's TTL"
    );
    let signature: alloy_primitives::Signature = answer["customExternalCallSignature"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert_eq!(
        signature
            .recover_address_from_msg(call.hash().as_slice())
            .unwrap(),
        lane.co_signer,
        "co-signed by the external-call signer over the manager's own hash"
    );
    let (hash, sender, name, relayed): (String, String, String, Option<chrono::NaiveDateTime>) =
        sqlx::query_as("SELECT call_hash, sender, name, relayed_at FROM credits.name_routes")
            .fetch_one(&lane.pool)
            .await
            .unwrap();
    assert_eq!(
        (hash, sender, name.as_str(), relayed),
        (
            crate::credits::digest::bytes32_hex(call.hash()),
            lane.buyer.address.clone(),
            NAME,
            None
        )
    );

    let relay = UseCredits::new(&lane.buyer.address, &credit, &call);
    for (refused, why) in [
        (
            relay.with(|a| a.maxUncreditedValue = U256::from(1u8)),
            "MANA beyond what the credit leaves of the NAME price",
        ),
        (
            relay.with(|a| a.maxCreditedValue = a.credits[0].value + U256::from(1u8)),
            "more credit than the credit holds",
        ),
        (
            relay.with(|a| {
                a.credits.push(a.credits[0].clone());
                a.creditsSignatures.push(Default::default());
            }),
            "a second credit",
        ),
        (
            relay.with(|a| a.externalCall.expiresAt += U256::from(1u8)),
            "a call that is not the signed one",
        ),
        (
            relay.with(|a| a.credits[0].salt = B256::repeat_byte(7)),
            "a credit this node did not issue",
        ),
        (
            relay.with(|a| a.credits[0].value += U256::from(1u8)),
            "a credit worth other than what was authorized",
        ),
        (
            relay.with(|a| a.credits[0].expiresAt += U256::from(1u8)),
            "a credit expiring other than when it was authorized",
        ),
    ] {
        let result = refused.relayed(&lane.pool).await;
        assert!(result.is_err(), "{why} is refused");
    }
    let mut other = relay.clone();
    other.sender = scratch_wallet().address;
    assert!(
        other.relayed(&lane.pool).await.is_err(),
        "another sender's relay is refused"
    );

    // The credit's authorization as issued: still authorized, the sender's, on this chain and manager.
    let id = credit["credit"]["id"].as_str().unwrap();
    for (change, why) in [
        (
            "UPDATE credits.authorizations SET status = 'consumed' WHERE id = $1",
            "a credit no longer authorized",
        ),
        (
            "UPDATE credits.authorizations SET address = '0x00000000000000000000000000000000000000ee' WHERE id = $1",
            "another account's credit",
        ),
        (
            "UPDATE credits.authorizations SET contract = '0x0000000000000000000000000000000000000c0d' WHERE id = $1",
            "a credit on another manager",
        ),
        (
            "UPDATE credits.authorizations SET chain_id = 80002 WHERE id = $1",
            "a credit on another chain",
        ),
    ] {
        let issued: (String, String, String, i64) = sqlx::query_as(
            "SELECT status, address, contract, chain_id FROM credits.authorizations WHERE id = $1",
        )
        .bind(id)
        .fetch_one(&lane.pool)
        .await
        .unwrap();
        sqlx::query(change)
            .bind(id)
            .execute(&lane.pool)
            .await
            .unwrap();
        assert!(relay.relayed(&lane.pool).await.is_err(), "{why} is refused");
        sqlx::query(
            "UPDATE credits.authorizations SET status = $2, address = $3, contract = $4, chain_id = $5 \
             WHERE id = $1",
        )
        .bind(id)
        .bind(&issued.0)
        .bind(&issued.1)
        .bind(&issued.2)
        .bind(issued.3)
        .execute(&lane.pool)
        .await
        .unwrap();
    }

    // An authorization past its expiry, even when the relayed credit names that expiry.
    let issued_expiry: chrono::NaiveDateTime =
        sqlx::query_scalar("SELECT expires_at FROM credits.authorizations WHERE id = $1")
            .bind(id)
            .fetch_one(&lane.pool)
            .await
            .unwrap();
    let past = now_s() - 60;
    sqlx::query("UPDATE credits.authorizations SET expires_at = $2 WHERE id = $1")
        .bind(id)
        .bind(
            chrono::DateTime::from_timestamp(i64::try_from(past).unwrap(), 0)
                .unwrap()
                .naive_utc(),
        )
        .execute(&lane.pool)
        .await
        .unwrap();
    assert!(
        relay
            .with(|a| a.credits[0].expiresAt = U256::from(past))
            .relayed(&lane.pool)
            .await
            .is_err(),
        "an expired credit is refused"
    );
    sqlx::query("UPDATE credits.authorizations SET expires_at = $2 WHERE id = $1")
        .bind(id)
        .bind(issued_expiry)
        .execute(&lane.pool)
        .await
        .unwrap();

    // A line naming the NAME covers the route only as a NAME registration.
    for kind in ["primary_mint", "primary_name_registration"] {
        sqlx::query(
            "UPDATE credits.authorization_lines SET sale_kind = $2 WHERE authorization_id = $1",
        )
        .bind(id)
        .bind(kind)
        .execute(&lane.pool)
        .await
        .unwrap();
        if kind == "primary_mint" {
            assert!(
                relay.relayed(&lane.pool).await.is_err(),
                "a credit whose line is not a NAME registration is refused"
            );
        }
    }

    relay.relayed(&lane.pool).await.unwrap();
    let relayed: Option<chrono::NaiveDateTime> =
        sqlx::query_scalar("SELECT relayed_at FROM credits.name_routes")
            .fetch_one(&lane.pool)
            .await
            .unwrap();
    assert!(relayed.is_some(), "the route is marked relayed");
    let again = relay.relayed(&lane.pool).await.unwrap_err();
    assert!(
        again.contains("NAME executor"),
        "a route relays once: {again}"
    );

    // The canonical path answers the same route shape, for a new quote.
    let (status, answer) = route(
        &lane,
        CANONICAL,
        &format!("name={NAME}&chainId=137&provider=across"),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_ne!(
        sent(buyer, &answer).salt,
        call.salt,
        "every route has its own salt"
    );
    assert_eq!(stored(&lane.pool).await, 2);
}

#[tokio::test]
async fn a_route_expires_within_its_ttl_whatever_the_quote_says() {
    let Some(lane) = lane(Without::default()).await else {
        return;
    };
    let (status, credit) = name_credit(&lane, NAME).await;
    assert_eq!(status, StatusCode::OK, "{credit}");
    *lane.across.expires_in.lock().unwrap() = Some(3_600);
    let (status, answer) = route(&lane, LEGACY, &format!("name={NAME}&chainId=137")).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let expires = answer["externalCall"]["expiresAt"].as_u64().unwrap();
    assert!(
        (now_s() + super::ROUTE_TTL_SECS - 10..=now_s() + super::ROUTE_TTL_SECS).contains(&expires),
        "a quote valid for an hour makes a route valid for the TTL: {expires}"
    );
    *lane.across.expires_in.lock().unwrap() = None;
    *lane.across.no_expiry.lock().unwrap() = true;
    let (status, answer) = route(&lane, LEGACY, &format!("name={NAME}&chainId=137")).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let expires = answer["externalCall"]["expiresAt"].as_u64().unwrap();
    assert!(
        (now_s() + super::ROUTE_TTL_SECS - 10..=now_s() + super::ROUTE_TTL_SECS).contains(&expires),
        "a quote without an expiry makes a route valid for the TTL: {expires}"
    );
}

#[tokio::test]
async fn a_route_is_issued_only_for_the_signers_live_authorization_of_that_name() {
    let Some(lane) = lane(Without::default()).await else {
        return;
    };
    let refused = async |lane: &Lane, why: &str| {
        let (status, v) = route(lane, LEGACY, &format!("name={NAME}&chainId=137")).await;
        assert_eq!(
            (status, v["code"].as_str()),
            (StatusCode::CONFLICT, Some("NAME_NOT_AUTHORIZED")),
            "{why}: {v}"
        );
    };
    refused(&lane, "no authorization").await;

    let (status, other_name) = name_credit(&lane, "othername").await;
    assert_eq!(status, StatusCode::OK, "{other_name}");
    refused(&lane, "an authorization for another NAME").await;

    let other = scratch_wallet();
    seed_wallet(&lane.pool, &other.address, "0", "3000").await;
    let (status, theirs) = call(
        &lane.app,
        &other,
        "post",
        "/credits/credits/authorize",
        &[],
        Some(json!({ "usdPriceCents": NAME_CENTS, "name": NAME })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{theirs}");
    refused(&lane, "another account's authorization").await;

    let (status, ours) = name_credit(&lane, NAME).await;
    assert_eq!(status, StatusCode::OK, "{ours}");
    let id = ours["credit"]["id"].as_str().unwrap().to_string();
    for (change, why) in [
        (
            "UPDATE credits.authorizations SET expires_at = timezone('UTC', now()) - interval '1 minute' WHERE id = $1",
            "an expired authorization",
        ),
        (
            "UPDATE credits.authorizations SET status = 'consumed' WHERE id = $1",
            "a consumed authorization",
        ),
        (
            "UPDATE credits.authorizations SET status = 'released' WHERE id = $1",
            "a released authorization",
        ),
    ] {
        let issued: (String, chrono::NaiveDateTime) =
            sqlx::query_as("SELECT status, expires_at FROM credits.authorizations WHERE id = $1")
                .bind(&id)
                .fetch_one(&lane.pool)
                .await
                .unwrap();
        sqlx::query(change)
            .bind(&id)
            .execute(&lane.pool)
            .await
            .unwrap();
        refused(&lane, why).await;
        sqlx::query("UPDATE credits.authorizations SET status = $2, expires_at = $3 WHERE id = $1")
            .bind(&id)
            .bind(&issued.0)
            .bind(issued.1)
            .execute(&lane.pool)
            .await
            .unwrap();
    }
    assert!(
        lane.across.asked.lock().unwrap().is_empty(),
        "nothing was quoted"
    );
    assert_eq!(stored(&lane.pool).await, 0, "nothing was stored or signed");

    let (status, answer) = route(&lane, LEGACY, &format!("name={NAME}&chainId=137")).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let stored_for: Option<String> =
        sqlx::query_scalar("SELECT authorization_id FROM credits.name_routes")
            .fetch_one(&lane.pool)
            .await
            .unwrap();
    assert_eq!(
        stored_for.as_deref(),
        Some(id.as_str()),
        "the route names its authorization"
    );
    let buyer: Address = lane.buyer.address.parse().unwrap();
    let relay = UseCredits::new(&lane.buyer.address, &other_name, &sent(buyer, &answer));
    assert!(
        relay.relayed(&lane.pool).await.is_err(),
        "a credit for another NAME pays no route"
    );
}

#[tokio::test]
async fn the_relay_spends_only_the_authorization_the_route_was_issued_for() {
    let Some(lane) = lane(Without::default()).await else {
        return;
    };
    let (status, first) = name_credit(&lane, NAME).await;
    assert_eq!(status, StatusCode::OK, "{first}");
    let (status, second) = name_credit(&lane, NAME).await;
    assert_eq!(status, StatusCode::OK, "{second}");
    let (status, other_name) = name_credit(&lane, "othername").await;
    assert_eq!(status, StatusCode::OK, "{other_name}");
    let id = |credit: &Value| credit["credit"]["id"].as_str().unwrap().to_string();
    let bound = async |lane: &Lane| -> String {
        sqlx::query_scalar(
            "SELECT authorization_id FROM credits.name_routes ORDER BY created_at DESC, call_hash LIMIT 1",
        )
        .fetch_one(&lane.pool)
        .await
        .unwrap()
    };

    // Moves `second`'s stored expiry, so the lookup's order is known.
    let shift = async |lane: &Lane, credit: &Value, by: &str| {
        sqlx::query(
            "UPDATE credits.authorizations SET expires_at = expires_at + $2::interval WHERE id = $1",
        )
        .bind(id(credit))
        .bind(by)
        .execute(&lane.pool)
        .await
        .unwrap();
    };

    // `second` expires last: only the named credit can bind the first route.
    shift(&lane, &second, "1 minute").await;
    // Named: the route is for that credit, whichever expires last.
    let (status, answer) = route(
        &lane,
        LEGACY,
        &format!(
            "name={NAME}&chainId=137&creditId={}",
            id(&first).to_uppercase().replace("0X", "0x")
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(bound(&lane).await, id(&first));
    // Back to the expiry `second` was signed with, so the relay below can
    // only refuse it for not being the route's authorization.
    shift(&lane, &second, "-1 minute").await;
    let buyer: Address = lane.buyer.address.parse().unwrap();
    let call = sent(buyer, &answer);
    assert!(
        UseCredits::new(&lane.buyer.address, &second, &call)
            .relayed(&lane.pool)
            .await
            .is_err(),
        "another live NAME authorization for the same NAME does not pay this route"
    );
    let relayed: i64 =
        sqlx::query_scalar("SELECT count(*) FROM credits.name_routes WHERE relayed_at IS NOT NULL")
            .fetch_one(&lane.pool)
            .await
            .unwrap();
    assert_eq!(relayed, 0, "the refused relay left the route unspent");
    UseCredits::new(&lane.buyer.address, &first, &call)
        .relayed(&lane.pool)
        .await
        .unwrap();

    // Unnamed: the live NAME authorization that expires last.
    shift(&lane, &second, "1 minute").await;
    let (status, answer) = route(&lane, LEGACY, &format!("name={NAME}&chainId=137")).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(bound(&lane).await, id(&second));

    for (credit, expected, why) in [
        (
            id(&other_name),
            StatusCode::CONFLICT,
            "a credit for another NAME",
        ),
        (
            format!("0x{}", "ab".repeat(32)),
            StatusCode::CONFLICT,
            "no such credit",
        ),
        (
            "0x1234".to_string(),
            StatusCode::BAD_REQUEST,
            "not a credit id",
        ),
    ] {
        let (status, v) = route(
            &lane,
            LEGACY,
            &format!("name={NAME}&chainId=137&creditId={credit}"),
        )
        .await;
        assert_eq!(status, expected, "{why}: {v}");
    }
}

#[tokio::test]
async fn a_contract_wallet_gets_no_route() {
    let Some(contract) = lane(Without::default()).await else {
        return;
    };
    let (status, credit) = name_credit(&contract, NAME).await;
    assert_eq!(status, StatusCode::OK, "{credit}");
    let mut headers = signed_headers(&contract.buyer, "get", LEGACY).await;
    let link_header = format!("{}1", crate::shared::signed_fetch::AUTH_CHAIN_HEADER_PREFIX);
    let mut link: Value =
        serde_json::from_str(headers.get(&link_header).unwrap().to_str().unwrap()).unwrap();
    link["type"] = json!("ECDSA_EIP_1654_SIGNED_ENTITY");
    link["signature"] = json!("0x00");
    headers.insert(
        axum::http::HeaderName::from_bytes(link_header.as_bytes()).unwrap(),
        axum::http::HeaderValue::from_str(&link.to_string()).unwrap(),
    );
    let (status, _, v) = send(
        &contract.app,
        "GET",
        &format!("{LEGACY}?name={NAME}&chainId=137"),
        headers,
        None,
    )
    .await;
    assert_eq!(
        (status, v["code"].as_str()),
        (StatusCode::BAD_REQUEST, Some("CONTRACT_WALLET")),
        "a signature a contract validated: {v}"
    );
    assert!(contract.across.asked.lock().unwrap().is_empty());
    assert_eq!(stored(&contract.pool).await, 0);

    for (code, expected, why) in [
        (
            Ok(true),
            (StatusCode::BAD_REQUEST, "CONTRACT_WALLET"),
            "code at the signer's address",
        ),
        (
            Err("eth_getCode timed out".to_string()),
            (StatusCode::SERVICE_UNAVAILABLE, "ROUTE_UNAVAILABLE"),
            "code that cannot be read",
        ),
    ] {
        let Some(lane) = lane(Without {
            plain_accounts: Some(code),
            ..Without::default()
        })
        .await
        else {
            return;
        };
        let (status, credit) = name_credit(&lane, NAME).await;
        assert_eq!(status, StatusCode::OK, "{credit}");
        let (status, v) = route(&lane, LEGACY, &format!("name={NAME}&chainId=137")).await;
        assert_eq!(
            (status, v["code"].as_str()),
            (expected.0, Some(expected.1)),
            "{why}: {v}"
        );
        assert!(lane.across.asked.lock().unwrap().is_empty(), "{why}");
        assert_eq!(stored(&lane.pool).await, 0, "{why}");
    }
}

#[tokio::test]
async fn an_expired_route_is_not_relayed_and_the_tick_purges_it_a_day_later() {
    let Some(lane) = lane(Without::default()).await else {
        return;
    };
    let (_, credit) = name_credit(&lane, NAME).await;
    let (status, answer) = route(&lane, LEGACY, &format!("name={NAME}&chainId=137")).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let buyer: Address = lane.buyer.address.parse().unwrap();
    sqlx::query(
        "UPDATE credits.name_routes SET expires_at = timezone('UTC', now()) - interval '1 second'",
    )
    .execute(&lane.pool)
    .await
    .unwrap();
    let relay = UseCredits::new(&lane.buyer.address, &credit, &sent(buyer, &answer));
    assert!(
        relay.relayed(&lane.pool).await.is_err(),
        "an expired route is refused"
    );

    // The index has read up to now: a route goes a day past its expiry.
    sqlx::query("UPDATE credits.usage_index_cursor SET folded_block_time = timezone('UTC', now())")
        .execute(&lane.pool)
        .await
        .unwrap();
    // A node with no usage index purges no route: nothing says its execution was read.
    let unindexed = crate::credits::store::Credits::new(lane.pool.clone());
    let credits = crate::credits::store::Credits::new(lane.pool.clone()).with_usage_index(137);
    crate::credits::maintenance::run_once(&credits)
        .await
        .unwrap();
    assert_eq!(
        stored(&lane.pool).await,
        1,
        "kept for a day past its expiry"
    );
    sqlx::query(
        "UPDATE credits.name_routes SET expires_at = timezone('UTC', now()) - interval '25 hours'",
    )
    .execute(&lane.pool)
    .await
    .unwrap();
    crate::credits::maintenance::run_once(&unindexed)
        .await
        .unwrap();
    assert_eq!(stored(&lane.pool).await, 1, "no index: no purge");
    crate::credits::maintenance::run_once(&credits)
        .await
        .unwrap();
    assert_eq!(stored(&lane.pool).await, 0, "purged a day past its expiry");

    // The stored data hash is the signed call's data's: the usage index
    // matches the executor's log against it.
    let (status, answer) = route(&lane, LEGACY, &format!("name={NAME}&chainId=137")).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let data =
        alloy_primitives::hex::decode(answer["externalCall"]["data"].as_str().unwrap()).unwrap();
    let data_hash: String = sqlx::query_scalar("SELECT data_hash FROM credits.name_routes")
        .fetch_one(&lane.pool)
        .await
        .unwrap();
    assert_eq!(
        data_hash,
        format!("{:#x}", super::route::data_hash(&data)),
        "the stored hash is the signed call's data's"
    );
}

#[tokio::test]
async fn a_route_is_refused_before_anything_is_quoted_stored_or_signed() {
    let Some(lane) = lane(Without::default()).await else {
        return;
    };
    for (query, expected, why) in [
        (
            format!("name={NAME}&chainId=137&provider=axelar"),
            StatusCode::BAD_REQUEST,
            "another provider",
        ),
        (format!("name={NAME}"), StatusCode::BAD_REQUEST, "no chain"),
        (
            format!("name={NAME}&chainId=1"),
            StatusCode::BAD_REQUEST,
            "Ethereum as the origin",
        ),
        (
            "name=a&chainId=137".to_string(),
            StatusCode::BAD_REQUEST,
            "a one-letter NAME",
        ),
        (
            "name=no%20space&chainId=137".to_string(),
            StatusCode::BAD_REQUEST,
            "a NAME with a space",
        ),
        (
            "name=%C3%B1and%C3%BA&chainId=137".to_string(),
            StatusCode::BAD_REQUEST,
            "a non-ASCII NAME",
        ),
    ] {
        let (status, v) = route(&lane, LEGACY, &query).await;
        assert_eq!(status, expected, "{why}: {v}");
    }
    let (status, v) = route(&lane, LEGACY, &format!("name={NAME}&chainId=80002")).await;
    assert_eq!(
        (status, v["code"].as_str()),
        (StatusCode::NOT_FOUND, Some("NAMES_DISABLED")),
        "{v}"
    );

    lane.held.0.lock().unwrap().push(NAME.to_uppercase());
    let (status, v) = route(&lane, LEGACY, &format!("name={NAME}&chainId=137")).await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "a held NAME, any case: {v}"
    );
    let (status, v) = name_credit(&lane, NAME).await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "no credit for a held NAME: {v}"
    );
    lane.held.0.lock().unwrap().clear();

    *lane.held.1.lock().unwrap() = true;
    let (status, v) = route(&lane, LEGACY, &format!("name={NAME}&chainId=137")).await;
    assert_eq!(
        (status, v["code"].as_str()),
        (StatusCode::SERVICE_UNAVAILABLE, Some("ROUTE_UNAVAILABLE")),
        "{v}"
    );
    *lane.held.1.lock().unwrap() = false;

    assert!(
        lane.across.asked.lock().unwrap().is_empty(),
        "nothing was quoted"
    );
    assert_eq!(stored(&lane.pool).await, 0, "nothing was stored");
    assert_eq!(authorizations(&lane.pool).await, 0, "nothing was pledged");
}

#[tokio::test]
async fn a_route_that_fails_a_check_is_answered_unavailable_and_never_signed() {
    let Some(lane) = lane(Without::default()).await else {
        return;
    };
    let (status, credit) = name_credit(&lane, NAME).await;
    assert_eq!(status, StatusCode::OK, "{credit}");
    type Case = (fn(&mut SwapAndDepositData), &'static str, &'static str);
    let cases: [Case; 3] = [
        (
            |swap| swap.swapTokenAmount += alloy_primitives::uint!(40_000_000_000_000_000_000_U256),
            "ROUTE_COST_TOO_HIGH",
            "an overhead over the cap",
        ),
        (
            |swap| swap.depositData.depositor = Address::repeat_byte(9),
            "ROUTE_UNAVAILABLE",
            "another depositor",
        ),
        (
            |swap| {
                swap.depositData.outputAmount = U256::from(1u8);
                swap.minExpectedInputTokenAmount = U256::from(1u8);
            },
            "ROUTE_UNAVAILABLE",
            "a deposit worth nothing at the feed",
        ),
    ];
    for (change, code, why) in cases {
        *lane.across.change.lock().unwrap() = Some(change);
        let (status, v) = route(&lane, LEGACY, &format!("name={NAME}&chainId=137")).await;
        assert_eq!(
            (status, v["code"].as_str()),
            (StatusCode::SERVICE_UNAVAILABLE, Some(code)),
            "{why}: {v}"
        );
    }
    *lane.across.change.lock().unwrap() = None;
    *lane.across.expires_in.lock().unwrap() = Some(30);
    let (status, v) = route(&lane, LEGACY, &format!("name={NAME}&chainId=137")).await;
    assert_eq!(
        (status, v["code"].as_str()),
        (StatusCode::SERVICE_UNAVAILABLE, Some("ROUTE_UNAVAILABLE")),
        "a quote about to expire: {v}"
    );
    *lane.across.expires_in.lock().unwrap() = None;
    *lane.across.down.lock().unwrap() = true;
    let (status, v) = route(&lane, LEGACY, &format!("name={NAME}&chainId=137")).await;
    assert_eq!(
        (status, v["code"].as_str()),
        (StatusCode::SERVICE_UNAVAILABLE, Some("ROUTE_UNAVAILABLE")),
        "Across down: {v}"
    );
    assert_eq!(stored(&lane.pool).await, 0, "no refused route was stored");
}

#[tokio::test]
async fn without_a_recovery_address_or_the_managers_grant_no_route_and_no_name_credit() {
    let Some(off) = lane(Without {
        recovery: true,
        ..Without::default()
    })
    .await
    else {
        return;
    };
    let (status, v) = route(&off, LEGACY, &format!("name={NAME}&chainId=137")).await;
    assert_eq!(
        (status, v["source"].as_str()),
        (StatusCode::SERVICE_UNAVAILABLE, Some(super::SOURCE)),
        "{v}"
    );
    let (status, v) = name_credit(&off, NAME).await;
    assert_eq!(
        (status, v["source"].as_str()),
        (
            StatusCode::SERVICE_UNAVAILABLE,
            Some(crate::credits::batch::NAME_EXECUTOR_SOURCE)
        ),
        "{v}"
    );
    assert_eq!(authorizations(&off.pool).await, 0, "nothing was pledged");

    let Some(ungranted) = lane(Without {
        name_route_grant: true,
        ..Without::default()
    })
    .await
    else {
        return;
    };
    let (status, v) = route(&ungranted, LEGACY, &format!("name={NAME}&chainId=137")).await;
    assert_eq!(
        (status, v["source"].as_str()),
        (
            StatusCode::SERVICE_UNAVAILABLE,
            Some(crate::credits::settlement::GATE_SOURCE)
        ),
        "{v}"
    );
    assert!(ungranted.across.asked.lock().unwrap().is_empty());
}

#[test]
fn routes_are_off_until_fully_configured() {
    let (signer_key, _) = key();
    let (co_signer_key, _) = key();
    let quotes: Arc<dyn Quotes> = Arc::new(Recorded::default());
    let on = |settings: &Settings| {
        matches!(
            NameRoutes::configured(settings, quotes.clone()),
            Availability::On(_)
        )
    };
    let full = settings(
        Some(RECOVERY),
        Some(co_signer_key.clone()),
        signer_key.clone(),
    );
    match NameRoutes::configured(&full, quotes.clone()) {
        Availability::On(routes) => {
            assert_eq!(
                (routes.executor, routes.manager, routes.recovery),
                (TEST_EXECUTOR, DCL_ONE_POLYGON_MANAGER, RECOVERY)
            );
            assert_eq!(routes.tag, route::integrator_tag([0xdc, 0x1d]));
        }
        Availability::Off(why) => panic!("{why}"),
    }
    assert!(
        !on(&settings(
            None,
            Some(co_signer_key.clone()),
            signer_key.clone()
        )),
        "no recovery address"
    );
    assert!(
        !on(&settings(Some(RECOVERY), None, signer_key.clone())),
        "no external-call signer"
    );
    let mut amoy = full.clone();
    amoy.usage.chain_id = 80002;
    assert!(!on(&amoy), "Polygon only");
    let mut shared = full.clone();
    shared.credits_manager_contract =
        Some("0x8b3a40ca1b6f5cafc99d112a4d02e897d1fd8cc5".to_string());
    assert!(!on(&shared), "a shared upstream manager");
    let mut read_only = full.clone();
    read_only.writes_enabled = false;
    assert!(!on(&read_only), "no co-signing on read-only nodes");
    let mut closed = full;
    closed.credits_onchain_authorize_enabled = false;
    assert!(!on(&closed), "authorization off");
}

#[test]
fn the_executor_comes_from_the_registry_beside_dcl_ones_manager() {
    assert_eq!(
        super::registry_executor(137, DCL_ONE_POLYGON_MANAGER),
        Some(TEST_EXECUTOR)
    );
    assert_eq!(
        super::registry_executor(137, address!("0x8b3a40ca1b6f5cafc99d112a4d02e897d1fd8cc5")),
        None,
        "never paired with another manager"
    );
    assert_eq!(super::registry_executor(1, DCL_ONE_POLYGON_MANAGER), None);
    for upstream in crate::policy_entry::passthrough_executors(crate::types::ChainId::POLYGON) {
        assert!(
            !super::registry_executors(137).contains(upstream),
            "never a shared upstream executor"
        );
    }
}

#[test]
fn the_settings_refuse_what_could_overpay_or_leak() {
    let url = super::across::DEFAULT_API_URL;
    let ok = RouteSettings::parse(
        Some("0x00000000000000000000000000000000000000EE"),
        "https://app.across.to/api/",
        "0xdc1d",
        40,
        1000,
    )
    .unwrap();
    assert_eq!(ok.recovery, Some(RECOVERY));
    assert_eq!(
        ok.across_api_url.as_deref(),
        Some("https://app.across.to/api")
    );
    assert_eq!(ok.integrator_id, [0xdc, 0x1d]);
    for edge in [super::MIN_MAX_OVERHEAD_MANA, super::MAX_MAX_OVERHEAD_MANA] {
        assert!(
            RouteSettings::parse(None, url, "0xdc1d", edge, 1000).is_ok(),
            "{edge} MANA is a cap"
        );
    }
    assert_eq!(
        alloy_primitives::U256::from(super::MIN_MAX_OVERHEAD_MANA)
            * alloy_primitives::U256::from(10u8).pow(alloy_primitives::U256::from(18u8)),
        route::MIN_FEE_BUFFER_WEI,
        "the smallest cap is the fee buffer's floor, so a buffer never exceeds its cap"
    );
    assert_eq!(RouteSettings::default().recovery, None);
    assert_eq!(
        RouteSettings::default().across_api_url,
        None,
        "no Across outside the mirror posture"
    );
    for (recovery, url, id, overhead, bps, why) in [
        (
            Some("0x0000000000000000000000000000000000000000"),
            url,
            "0xdc1d",
            40,
            1000,
            "the zero address",
        ),
        (Some("nope"), url, "0xdc1d", 40, 1000, "not an address"),
        (
            None,
            "http://app.across.to/api",
            "0xdc1d",
            40,
            1000,
            "plain http",
        ),
        (
            None,
            "https://127.0.0.1/api",
            "0xdc1d",
            40,
            1000,
            "a private host",
        ),
        (None, url, "dc1d", 40, 1000, "no 0x"),
        (None, url, "0xdc1d00", 40, 1000, "three bytes"),
        (None, url, "0xdc1d", 0, 1000, "no overhead"),
        (
            None,
            url,
            "0xdc1d",
            1,
            1000,
            "a cap under the fee buffer's floor",
        ),
        (None, url, "0xdc1d", 51, 1000, "over half the NAME"),
        (None, url, "0xdc1d", 100, 1000, "a second NAME's worth"),
        (None, url, "0xdc1d", 40, 5001, "over half the NAME"),
    ] {
        assert!(
            RouteSettings::parse(recovery, url, id, overhead, bps).is_err(),
            "{why}"
        );
    }
}

#[test]
fn only_dcl_ones_executor_decodes_as_a_name_route() {
    use crate::types::{ChainId, CustomEffect, ExternalCall};
    let effect = |target: Address, selector: [u8; 4]| {
        let data = credits_abi::useCreditsCall {
            _args: credits_abi::UseCreditsArgs {
                credits: vec![],
                creditsSignatures: vec![],
                externalCall: credits_abi::ExternalCall {
                    target,
                    selector: selector.into(),
                    data: vec![1, 2, 3].into(),
                    expiresAt: U256::ZERO,
                    salt: B256::ZERO,
                },
                customExternalCallSignature: Default::default(),
                maxUncreditedValue: U256::ZERO,
                maxCreditedValue: U256::ZERO,
            },
        }
        .abi_encode();
        match crate::policy_entry::decode_use_credits(&data, ChainId::POLYGON)
            .unwrap()
            .call
        {
            ExternalCall::Custom { effect, .. } => effect,
            other => panic!("{other:?}"),
        }
    };
    assert_eq!(
        effect(TEST_EXECUTOR, EXECUTOR_EXECUTE_SELECTOR),
        CustomEffect::NameRoute
    );
    assert_eq!(
        effect(TEST_EXECUTOR, [0, 0, 0, 1]),
        CustomEffect::Opaque,
        "another function"
    );
    let upstream = crate::policy_entry::passthrough_executors(ChainId::POLYGON)[1];
    assert_eq!(
        effect(upstream, EXECUTOR_EXECUTE_SELECTOR),
        CustomEffect::Opaque,
        "upstream's executor"
    );
    assert_eq!(POLYGON_TO_ETHEREUM.origin_chain_id, 137);
}

/// The Shop's pin of a NAME route (`checkName`, library/shop) is tested
/// against this vector: a route this node builds for a NAME and a buyer.
const SIGNED_ROUTE: &str = concat!(
    env!("DCL_ONE_ROOT"),
    "/services/catalyst/tests/fixtures/shop/across-name-route/signed-route.json"
);

#[test]
fn the_shops_route_vector_is_the_one_this_node_builds() {
    let name = "DclOne1";
    let beneficiary = address!("0x00000000000000000000000000000000000000be");
    let quotes: Arc<dyn Quotes> = Arc::new(Recorded::default());
    let (signer_key, _) = key();
    let (co_signer_key, _) = key();
    let Availability::On(routes) = NameRoutes::configured(
        &settings(Some(RECOVERY), Some(co_signer_key), signer_key),
        quotes,
    ) else {
        panic!("the routes are configured");
    };
    let expires_at = 1_797_100_700u64;
    let quote = Quote {
        id: "fixture".to_string(),
        to: POLYGON_TO_ETHEREUM.periphery,
        chain_id: 137,
        data: rebound(
            routes.executor,
            routes.recovery,
            name,
            beneficiary,
            1_797_120_000,
            |_| {},
        ),
        expires_at: Some(expires_at),
        expected_fill_time: 7,
    };
    // The fee buffer `issue` would sign: the one the route's own check answers.
    let terms = route::Terms {
        executor: routes.executor,
        recovery: routes.recovery,
        name: name.to_string(),
        beneficiary,
        max_overhead_wei: routes.max_overhead_wei,
        min_output_amount: route::min_output_amount(RATE_AT_QUOTE, 8, 6, routes.rate_tolerance_bps)
            .unwrap(),
        expires_at,
        tag: routes.tag,
    };
    let checked = route::check(&routes.pins, &terms, quote.to, quote.chain_id, &quote.data)
        .expect("the vector's route passes the node's checks");
    assert!(
        checked.fee_buffer_wei > route::MIN_FEE_BUFFER_WEI,
        "the recorded route needs more than the floor"
    );
    let call = super::signed_call(
        &routes,
        beneficiary,
        name,
        &quote,
        checked.fee_buffer_wei,
        expires_at,
        [0x11; 16],
    );
    let vector = json!({
        "about": "A NAME route as dcl-one's node builds it (services/catalyst/shop/src/credits/name_route), for the Shop's checkName pin. Regenerate with NAME_ROUTE_WRITE_FIXTURE=1.",
        "name": name,
        "beneficiary": format!("{beneficiary:#x}"),
        "chainId": 137,
        "creditsManager": format!("{DCL_ONE_POLYGON_MANAGER:#x}"),
        "executor": format!("{TEST_EXECUTOR:#x}"),
        "binding": format!("0x{}", hex::encode(route::binding(name, beneficiary))),
        "externalCall": super::answer(&routes, &call, "0x", &quote.id, quote.expected_fill_time)["externalCall"],
        "callHash": crate::credits::digest::bytes32_hex(call.hash()),
    });
    let text = serde_json::to_string_pretty(&vector).unwrap() + "\n";
    if std::env::var_os("NAME_ROUTE_WRITE_FIXTURE").is_some() {
        std::fs::write(SIGNED_ROUTE, &text).unwrap();
    }
    assert_eq!(
        std::fs::read_to_string(SIGNED_ROUTE).unwrap_or_default(),
        text,
        "the Shop's vector drifted from the node: regenerate it with NAME_ROUTE_WRITE_FIXTURE=1"
    );
}

/// Step 0137 on a database with the first NAME route tables: `credits.name_routes` without the
/// authorization and data hash, `credits.usage_settlements` with the two-kind
/// check. The rows written before it keep their values, the new kind and its
/// NAME are accepted only together, a malformed data hash is refused, and a
/// second migrate applies nothing.
#[tokio::test]
async fn the_name_route_settlement_step_widens_an_applied_database() {
    let Some(db) = OwnDatabase::create("name_route_step").await else {
        return;
    };
    let pool = db.pool.clone();
    sqlx::raw_sql(
        "ALTER TABLE credits.name_routes DROP CONSTRAINT name_routes_data_hash_check, \
             DROP COLUMN data_hash, DROP COLUMN authorization_id;
         ALTER TABLE credits.usage_settlements DROP CONSTRAINT usage_settlements_route_name_check, \
             DROP CONSTRAINT usage_settlements_kind_check, DROP COLUMN route_name;
         ALTER TABLE credits.usage_settlements \
             ADD CONSTRAINT usage_settlements_kind_check CHECK (kind IN ('purchase', 'remainder'));
         DELETE FROM meta.schema_steps WHERE step = '0137_credits_name_route_settlement';",
    )
    .execute(&pool)
    .await
    .unwrap();
    let sender = format!("0x{}", "11".repeat(20));
    sqlx::query(
        "INSERT INTO credits.name_routes (call_hash, sender, chain_id, manager, name, quote_id, expires_at) \
         VALUES ($1, $2, 137, $2, 'before', 'q', timezone('UTC', now()))",
    )
    .bind(format!("0x{}", "aa".repeat(32)))
    .bind(&sender)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO credits.usage_settlements (chain_id, block_number, log_index, authorization_id, address, kind, value_wei, debited_credits, tx_ref) \
         VALUES (137, 1, 0, 'a', $1, 'purchase', 1, 1, 'credit-used:a')",
    )
    .bind(&sender)
    .execute(&pool)
    .await
    .unwrap();

    let done =
        crate::db::schema_migrate::migrate(&pool, crate::db::SCHEMA_SQL, crate::db::MIGRATIONS_SQL)
            .await
            .unwrap();
    assert_eq!(done.steps, ["0137_credits_name_route_settlement"]);
    let route: (String, Option<String>, Option<String>) =
        sqlx::query_as("SELECT name, authorization_id, data_hash FROM credits.name_routes")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(route, ("before".to_string(), None, None));
    let settled: (String, Option<String>) =
        sqlx::query_as("SELECT kind, route_name FROM credits.usage_settlements")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(settled, ("purchase".to_string(), None));

    let settle = |log: i32, kind: &'static str, name: Option<&'static str>| {
        sqlx::query(
            "INSERT INTO credits.usage_settlements (chain_id, block_number, log_index, authorization_id, address, kind, value_wei, debited_credits, tx_ref, route_name) \
             VALUES (137, 2, $1, 'b', $2, $3, 1, 1, 'credit-used:b', $4)",
        )
        .bind(log)
        .bind(&sender)
        .bind(kind)
        .bind(name)
        .execute(&pool)
    };
    settle(
        0,
        super::super::settlement::NAME_ROUTE_OTHER_CREDIT,
        Some("routename"),
    )
    .await
    .expect("the new kind, with its NAME");
    settle(1, super::super::settlement::NAME_ROUTE_OTHER_CREDIT, None)
        .await
        .expect("the new kind, with no NAME known");
    assert!(
        settle(2, "purchase", Some("routename")).await.is_err(),
        "a NAME on another kind"
    );
    assert!(settle(3, "other", None).await.is_err(), "an unknown kind");
    assert!(
        sqlx::query("UPDATE credits.name_routes SET data_hash = '0x12'")
            .execute(&pool)
            .await
            .is_err(),
        "a malformed data hash"
    );
    let again =
        crate::db::schema_migrate::migrate(&pool, crate::db::SCHEMA_SQL, crate::db::MIGRATIONS_SQL)
            .await
            .unwrap();
    assert!(again.steps.is_empty(), "{:?}", again.steps);
    db.drop().await;
}

/// A MANA/USD rate that is no positive decimal leaves the route unavailable
/// (503), with nothing stored or signed. The buyer's NAME authorization is
/// written directly: authorizing reads the same rate first.
#[tokio::test]
async fn a_malformed_oracle_rate_answers_unavailable() {
    for rate in ["abc", "0", "-0.05"] {
        let Some(lane) = lane(Without {
            mana_usd: Some(rate),
            ..Without::default()
        })
        .await
        else {
            return;
        };
        let id = format!("0x{}", "5a".repeat(32));
        sqlx::query(
            "INSERT INTO credits.authorizations (id, address, usd_cents, amount_wei, status, expires_at, chain_id, contract) \
             VALUES ($1, $2, $3, 1, 'authorized', timezone('UTC', now()) + interval '5 minutes', 137, $4)",
        )
        .bind(&id)
        .bind(&lane.buyer.address)
        .bind(NAME_CENTS)
        .bind(manager())
        .execute(&lane.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO credits.authorization_lines (authorization_id, position, quoted_cents, charged_cents, sale_kind, asset_kind, asset_chain_id, asset_contract, registered_name) \
             VALUES ($1, 0, $2, $2, 'primary_name_registration', 'name', 1, '0x00000000000000000000000000000000000000c1', $3)",
        )
        .bind(&id)
        .bind(NAME_CENTS)
        .bind(NAME)
        .execute(&lane.pool)
        .await
        .unwrap();
        let (status, v) = route(&lane, LEGACY, &format!("name={NAME}&chainId=137")).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{rate}: {v}");
        assert_eq!(stored(&lane.pool).await, 0, "{rate}");
    }
}

/// Cancels `salt` for the lane's buyer, as the dialog does after a refused route.
async fn cancel(lane: &Lane, salt: &str) -> (StatusCode, Value) {
    call(
        &lane.app,
        &lane.buyer,
        "post",
        "/credits/credits/authorize/cancel",
        &[],
        Some(json!({ "salts": [salt] })),
    )
    .await
}

async fn status_of(pool: &PgPool, id: &str) -> (String, bool) {
    sqlx::query_as("SELECT status, signature_withheld FROM credits.authorizations WHERE id = $1")
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// The buyer's wallet holds exactly one NAME's worth of credits.
async fn one_names_worth(lane: &Lane) {
    sqlx::query("UPDATE credits.wallets SET available = $2::numeric / 10, earned_available = 0 WHERE address = $1")
        .bind(&lane.buyer.address)
        .bind(NAME_CENTS)
        .execute(&lane.pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn manager_handover_checks_the_fold_before_the_name_authorization() {
    let Some(lane) = lane(Without {
        handover_fold: true,
        ..Without::default()
    })
    .await
    else {
        return;
    };
    let (status, body) = route(&lane, LEGACY, &format!("name={NAME}&chainId=137")).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body}");
    assert_eq!(body["code"], "ROUTE_UNAVAILABLE");
    assert!(lane.across.asked.lock().unwrap().is_empty());
    lane._db.drop().await;
}

#[tokio::test]
async fn a_name_credit_is_signed_only_beside_its_stored_route() {
    let Some(lane) = lane(Without::default()).await else {
        return;
    };
    let (status, credit) = name_credit(&lane, NAME).await;
    assert_eq!(status, StatusCode::OK, "{credit}");
    let id = credit["credit"]["id"].as_str().unwrap().to_string();
    assert!(
        credit["credit"].get("signature").is_none(),
        "the authorization answers the NAME's credit unsigned: {credit}"
    );
    assert_eq!(
        status_of(&lane.pool, &id).await,
        ("authorized".to_string(), true),
        "reserved with its signature withheld"
    );

    let (status, answer) = route(&lane, LEGACY, &format!("name={NAME}&chainId=137")).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let carried = &answer["credit"];
    assert_eq!(
        carried["id"], credit["credit"]["id"],
        "the route carries the credit it was issued for"
    );
    for field in ["amount", "availableAmount", "expiresAt", "contract"] {
        assert_eq!(
            carried[field], credit["credit"][field],
            "{field} is the authorization's"
        );
    }
    let signature = carried["signature"].as_str().unwrap();
    let identity = crate::credits::digest::CreditIdentity {
        sender: lane.buyer.address.parse().unwrap(),
        chain_id: 137,
        manager: DCL_ONE_POLYGON_MANAGER,
        value: U256::from_str_radix(carried["amount"].as_str().unwrap(), 10).unwrap(),
        expires_at: carried["expiresAt"].as_u64().unwrap(),
        salt: parse_bytes32(&id).unwrap(),
    };
    assert_eq!(
        crate::credits::digest::recover_credit_signer(identity.credit_hash(), signature),
        Some(lane.signer),
        "signed beside the route, by the credits signer, as the reserved credit: {signature}"
    );
    assert_eq!(
        status_of(&lane.pool, &id).await,
        ("authorized".to_string(), false),
        "the stored route cleared the flag"
    );
    assert_eq!(stored(&lane.pool).await, 1);

    // A NAME's credit holds that line alone.
    let (status, v) = call(
        &lane.app,
        &lane.buyer,
        "post",
        "/credits/credits/authorize/batch",
        &[],
        Some(json!({ "items": [{ "usdPriceCents": NAME_CENTS, "name": "another1" }, { "usdPriceCents": NAME_CENTS, "name": "another2" }] })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{v}");
    assert!(v.to_string().contains("a NAME is authorized alone"), "{v}");
}

#[tokio::test]
async fn a_refused_route_leaves_the_balance_spendable_at_once() {
    fn costly(swap: &mut SwapAndDepositData) {
        swap.swapTokenAmount += alloy_primitives::uint!(40_000_000_000_000_000_000_U256);
    }
    type Refuse = fn(&Lane);
    let refusals: [(&str, Refuse, StatusCode, &str); 2] = [
        (
            "Across is down",
            |lane| *lane.across.down.lock().unwrap() = true,
            StatusCode::SERVICE_UNAVAILABLE,
            "ROUTE_UNAVAILABLE",
        ),
        (
            "the route costs too much",
            |lane| *lane.across.change.lock().unwrap() = Some(costly),
            StatusCode::SERVICE_UNAVAILABLE,
            "ROUTE_COST_TOO_HIGH",
        ),
    ];
    for (why, refuse, expected, code) in refusals {
        let Some(lane) = lane(Without::default()).await else {
            return;
        };
        one_names_worth(&lane).await;
        let (status, credit) = name_credit(&lane, NAME).await;
        assert_eq!(status, StatusCode::OK, "{why}: {credit}");
        let id = credit["credit"]["id"].as_str().unwrap().to_string();
        refuse(&lane);
        let (status, v) = route(&lane, LEGACY, &format!("name={NAME}&chainId=137")).await;
        assert_eq!(
            (status, v["code"].as_str()),
            (expected, Some(code)),
            "{why}: {v}"
        );
        let (status, v) = cancel(&lane, &id).await;
        assert_eq!(status, StatusCode::OK, "{why}: {v}");
        assert!(
            v["spendableAtSeconds"].is_null(),
            "{why}: spendable now: {v}"
        );
        assert_eq!(
            status_of(&lane.pool, &id).await.0,
            "released",
            "{why}: released outright"
        );
        let (status, again) = name_credit(&lane, NAME).await;
        assert_eq!(
            status,
            StatusCode::OK,
            "{why}: the balance is spendable again at once: {again}"
        );
    }

    // A route refused for its rate is refused the same way.
    {
        let Some(lane) = lane(Without::default()).await else {
            return;
        };
        one_names_worth(&lane).await;
        let (_, credit) = name_credit(&lane, NAME).await;
        let id = credit["credit"]["id"].as_str().unwrap().to_string();
        *lane.across.down.lock().unwrap() = true;
        let mut limited = false;
        for _ in 0..=super::ROUTES_PER_MINUTE * 2 {
            let (status, _) = route(&lane, LEGACY, &format!("name={NAME}&chainId=137")).await;
            if status == StatusCode::TOO_MANY_REQUESTS {
                limited = true;
                break;
            }
        }
        assert!(limited, "the rate refuses the wallet's routes");
        let (status, v) = cancel(&lane, &id).await;
        assert_eq!(status, StatusCode::OK, "{v}");
        assert_eq!(status_of(&lane.pool, &id).await.0, "released");
        let (status, again) = name_credit(&lane, NAME).await;
        assert_eq!(
            status,
            StatusCode::OK,
            "a rate-limited wallet's balance is spendable again at once: {again}"
        );
    }

    // A contract wallet's route is refused the same way.
    let Some(lane) = lane(Without {
        plain_accounts: Some(Ok(true)),
        ..Without::default()
    })
    .await
    else {
        return;
    };
    one_names_worth(&lane).await;
    let (_, credit) = name_credit(&lane, NAME).await;
    let id = credit["credit"]["id"].as_str().unwrap().to_string();
    let (status, v) = route(&lane, LEGACY, &format!("name={NAME}&chainId=137")).await;
    assert_eq!(
        (status, v["code"].as_str()),
        (StatusCode::BAD_REQUEST, Some("CONTRACT_WALLET")),
        "{v}"
    );
    cancel(&lane, &id).await;
    let (status, again) = name_credit(&lane, NAME).await;
    assert_eq!(
        status,
        StatusCode::OK,
        "a contract wallet's balance is spendable again at once: {again}"
    );
}

#[tokio::test]
async fn a_cancel_and_a_route_on_one_credit_settle_by_its_lock() {
    // The cancel first: released, and the route is then refused, with no signature.
    let Some(lane) = lane(Without::default()).await else {
        return;
    };
    let (_, credit) = name_credit(&lane, NAME).await;
    let id = credit["credit"]["id"].as_str().unwrap().to_string();
    cancel(&lane, &id).await;
    assert_eq!(
        status_of(&lane.pool, &id).await,
        ("released".to_string(), true)
    );
    let (status, v) = route(&lane, LEGACY, &format!("name={NAME}&chainId=137")).await;
    assert_eq!(
        (status, v["code"].as_str()),
        (StatusCode::CONFLICT, Some("NAME_NOT_AUTHORIZED")),
        "{v}"
    );
    assert!(v.get("credit").is_none());
    assert_eq!(stored(&lane.pool).await, 0);

    // The route first: its signature is out, so the cancel retires it, held until it expires.
    let (_, credit) = name_credit(&lane, NAME).await;
    let id = credit["credit"]["id"].as_str().unwrap().to_string();
    let (status, _) = route(
        &lane,
        LEGACY,
        &format!("name={NAME}&chainId=137&creditId={id}"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (_, v) = cancel(&lane, &id).await;
    assert!(
        !v["spendableAtSeconds"].is_null(),
        "retired: spendable only once the chain is read past its expiry: {v}"
    );
    assert_eq!(
        status_of(&lane.pool, &id).await,
        ("retired".to_string(), false)
    );

    // Under the lock: a cancel waits for the transaction that stores a route, and retires what it left.
    let (_, credit) = name_credit(&lane, NAME).await;
    let id = credit["credit"]["id"].as_str().unwrap().to_string();
    let mut holder = lane.pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM credits.authorizations WHERE id = $1 FOR UPDATE")
        .bind(&id)
        .execute(&mut *holder)
        .await
        .unwrap();
    let cancelling = {
        let (app, buyer, id) = (lane.app.clone(), lane.buyer.clone(), id.clone());
        tokio::spawn(async move {
            call(
                &app,
                &buyer,
                "post",
                "/credits/credits/authorize/cancel",
                &[],
                Some(json!({ "salts": [id] })),
            )
            .await
        })
    };
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(
        !cancelling.is_finished(),
        "the cancel waits on the credit's row lock"
    );
    sqlx::query("UPDATE credits.authorizations SET signature_withheld = false WHERE id = $1")
        .bind(&id)
        .execute(&mut *holder)
        .await
        .unwrap();
    holder.commit().await.unwrap();
    cancelling.await.unwrap();
    assert_eq!(
        status_of(&lane.pool, &id).await.0,
        "retired",
        "the cancel read the flag the route's transaction left"
    );

    // Under the lock the other way: a route waits for a cancel that holds the
    // credit's row, and is then refused, with nothing stored or signed.
    let (_, credit) = name_credit(&lane, NAME).await;
    let id = credit["credit"]["id"].as_str().unwrap().to_string();
    let routes_before = stored(&lane.pool).await;
    let mut holder = lane.pool.begin().await.unwrap();
    sqlx::query(
        "UPDATE credits.authorizations SET status = CASE WHEN signature_withheld THEN 'released' ELSE 'retired' END WHERE id = $1",
    )
    .bind(&id)
    .execute(&mut *holder)
    .await
    .unwrap();
    let routing = {
        let (app, buyer, query) = (
            lane.app.clone(),
            lane.buyer.clone(),
            format!("name={NAME}&chainId=137&creditId={id}"),
        );
        tokio::spawn(async move { route_on(&app, &buyer, LEGACY, &query).await })
    };
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    holder.commit().await.unwrap();
    let (status, v) = routing.await.unwrap();
    assert_eq!(
        (status, v["code"].as_str()),
        (StatusCode::CONFLICT, Some("NAME_NOT_AUTHORIZED")),
        "the route read the cancel's release under the lock: {v}"
    );
    assert!(v.get("credit").is_none());
    assert_eq!(stored(&lane.pool).await, routes_before, "nothing stored");
    assert_eq!(
        status_of(&lane.pool, &id).await,
        ("released".to_string(), true)
    );
}

#[tokio::test]
async fn a_live_route_is_answered_again_until_it_nears_its_expiry() {
    let Some(lane) = lane(Without::default()).await else {
        return;
    };
    let (_, credit) = name_credit(&lane, NAME).await;
    let id = credit["credit"]["id"].as_str().unwrap().to_string();
    let query = format!("name={NAME}&chainId=137&creditId={id}");
    let (status, first) = route(&lane, LEGACY, &query).await;
    assert_eq!(status, StatusCode::OK, "{first}");
    let (status, second) = route(&lane, LEGACY, &query).await;
    assert_eq!(status, StatusCode::OK, "{second}");
    assert_eq!(
        second, first,
        "the same route, the same call and signatures, the same credit"
    );
    assert_eq!(lane.across.asked.lock().unwrap().len(), 1, "one quote");
    assert_eq!(stored(&lane.pool).await, 1, "one stored route");

    // Under its minimum life: no second live route. The expiry and the call's hash
    // move together, so the stored call is still whole and only its life refuses it.
    let buyer: Address = lane.buyer.address.parse().unwrap();
    let mut near = sent(buyer, &first);
    let soon = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
        + 30;
    near.expires_at = U256::from(soon);
    sqlx::query(
        "UPDATE credits.name_routes SET expires_at = timezone('UTC', to_timestamp($1::bigint)), call_hash = $2",
    )
    .bind(i64::try_from(soon).unwrap())
    .bind(crate::credits::digest::bytes32_hex(near.hash()))
    .execute(&lane.pool)
    .await
    .unwrap();
    let (status, v) = route(&lane, LEGACY, &query).await;
    assert_eq!(
        (status, v["code"].as_str()),
        (StatusCode::CONFLICT, Some("ROUTE_PENDING")),
        "{v}"
    );
    assert_eq!(lane.across.asked.lock().unwrap().len(), 1);

    // Once it expires, a new route is issued for the still-live credit.
    sqlx::query(
        "UPDATE credits.name_routes SET expires_at = timezone('UTC', now()) - interval '1 second'",
    )
    .execute(&lane.pool)
    .await
    .unwrap();
    let (status, third) = route(&lane, LEGACY, &query).await;
    assert_eq!(status, StatusCode::OK, "{third}");
    assert_ne!(
        third["externalCall"]["salt"], first["externalCall"]["salt"],
        "a new route"
    );
    assert_eq!(lane.across.asked.lock().unwrap().len(), 2);
    assert_eq!(stored(&lane.pool).await, 2);
}

#[tokio::test]
async fn a_withheld_credit_is_released_at_expiry_and_never_alerted_or_stamped() {
    let Some(lane) = lane(Without::default()).await else {
        return;
    };
    let (_, credit) = name_credit(&lane, NAME).await;
    let id = credit["credit"]["id"].as_str().unwrap().to_string();
    let (status, v) = call(
        &lane.app,
        &lane.buyer,
        "post",
        "/credits/credits/authorize/submitted",
        &[],
        Some(json!({ "salts": [id], "txHash": format!("0x{}", "d4".repeat(32)) })),
    )
    .await;
    assert_eq!(
        (status, v["recorded"].as_i64()),
        (StatusCode::OK, Some(0)),
        "a credit never handed out is never submitted: {v}"
    );
    // Two more withheld credits for the same NAME, copied from it, so three expire in
    // one sweep: enough attempts for the repeated-expiry alert, were they attempts.
    let mut copies = vec![];
    for n in 0..2u8 {
        let copy = format!("0x{}", format!("{:02x}", 0xc0 + n).repeat(32));
        let mut tx = lane.pool.begin().await.unwrap();
        for statement in [
            "CREATE TEMP TABLE a_copy ON COMMIT DROP AS SELECT * FROM credits.authorizations WHERE id = $1",
            "CREATE TEMP TABLE l_copy ON COMMIT DROP AS SELECT * FROM credits.authorization_lines WHERE authorization_id = $1",
        ] {
            sqlx::query(statement)
                .bind(&id)
                .execute(&mut *tx)
                .await
                .unwrap();
        }
        for statement in [
            "UPDATE a_copy SET id = $1, idempotency_key = NULL",
            "UPDATE l_copy SET authorization_id = $1",
            "INSERT INTO credits.authorizations SELECT * FROM a_copy",
            "INSERT INTO credits.authorization_lines SELECT * FROM l_copy",
        ] {
            let query = sqlx::query(statement);
            let query = if statement.contains("$1") {
                query.bind(&copy)
            } else {
                query
            };
            query.execute(&mut *tx).await.unwrap();
        }
        tx.commit().await.unwrap();
        copies.push(copy);
    }
    // Expired a minute ago, while the index has read nothing past it: the clock alone releases them.
    sqlx::query("UPDATE credits.authorizations SET expires_at = timezone('UTC', now()) - interval '1 minute' WHERE id = $1 OR id = ANY($2)")
        .bind(&id)
        .bind(&copies)
        .execute(&lane.pool)
        .await
        .unwrap();
    sqlx::query("UPDATE credits.usage_index_cursor SET folded_block_time = timezone('UTC', now()) - interval '1 day'")
        .execute(&lane.pool)
        .await
        .unwrap();
    let credits = crate::credits::store::Credits::new(lane.pool.clone()).with_usage_index(137);
    crate::credits::maintenance::run_once(&credits)
        .await
        .unwrap();
    assert_eq!(status_of(&lane.pool, &id).await.0, "released");
    for copy in &copies {
        assert_eq!(status_of(&lane.pool, copy).await.0, "released");
    }
    let alerts: i64 = sqlx::query_scalar("SELECT count(*) FROM credits.alerts")
        .fetch_one(&lane.pool)
        .await
        .unwrap();
    assert_eq!(alerts, 0, "no alert for a credit that could never be spent");
}
