//! A receipt can predate the local publication. Report only events involving
//! the signed session. Inclusion neither transfers authority nor proves that
//! the recipient still owns a token.

use super::{
    MarketplaceState, SharedState, chain_walk::ChainNet, nft_index as nft, trade_events,
    wire::ApiError,
};
use crate::chain_index::catalogue::published_sql_on;
use crate::shared::{
    cache::Coalesce,
    limits::{ClientSlots, KeyedLimiter, RateLimitDecision, RateLimiter, preauth_keys},
    signed_fetch,
};
use axum::{
    Json,
    extract::{ConnectInfo, OriginalUri, State},
    http::{HeaderMap, header},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{sync::Arc, time::Duration};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::time::{Instant, timeout, timeout_at};

pub(super) const PATH: &str = "/v1/transaction-effects";

pub(super) struct Checks {
    sources: KeyedLimiter,
    active_sources: ClientSlots,
    signatures: Semaphore,
    publications: Semaphore,
    accounts: RateLimiter,
    attempts: parking_lot::Mutex<Recent>,
    wallets: ClientSlots,
    chains: ClientSlots,
    flights: Coalesce<(i64, String), Option<Arc<Evidence>>>,
}

impl Default for Checks {
    fn default() -> Self {
        Self {
            sources: KeyedLimiter::new(16384),
            active_sources: ClientSlots::new(8),
            signatures: Semaphore::new(32),
            publications: Semaphore::new(16),
            accounts: RateLimiter::new(8, Duration::from_secs(8)).with_max_buckets(16384),
            attempts: Default::default(),
            wallets: ClientSlots::new(4),
            chains: ClientSlots::new(16),
            flights: Default::default(),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Query {
    chain_id: i64,
    tx_hash: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Metadata {
    signer: String,
    intent: String,
    body_sha256: String,
}

fn busy() -> ApiError {
    ApiError::http(429, "Too many receipt checks")
}
fn unavailable() -> ApiError {
    ApiError::http(503, "Receipt unavailable")
}
fn over_limit() -> ApiError {
    ApiError::http(422, "Transaction exceeds the receipt check limits")
}
fn invalid() -> ApiError {
    ApiError::bad_request("Invalid transaction reference")
}

pub(super) async fn check(
    State(state): State<SharedState>,
    OriginalUri(uri): OriginalUri,
    peer: Option<axum::Extension<ConnectInfo<std::net::SocketAddr>>>,
    mut headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    let source = crate::shared::client_ip::distinct_client_ip(
        &headers,
        peer.map(|axum::Extension(ConnectInfo(addr))| addr),
        &state.settings.market.trusted_proxy_cidrs,
    );
    headers.remove(signed_fetch::ORIGINAL_PATH_HEADER);
    let deadline = Instant::now() + Duration::from_millis(2500);
    let result = timeout_at(
        deadline,
        run(
            &state,
            uri.path(),
            &headers,
            source.as_deref(),
            &body,
            deadline,
        ),
    )
    .await
    .unwrap_or_else(|_| Err(unavailable()));
    let mut response = result.into_response();
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("private, no-store"),
    );
    response
}

async fn run(
    state: &MarketplaceState,
    path: &str,
    headers: &HeaderMap,
    source: Option<&str>,
    body: &[u8],
    deadline: Instant,
) -> Result<Json<Value>, ApiError> {
    let limits = &state.effects;
    let _source = limits.source(source)?;
    let mut q: Query = serde_json::from_slice(body).map_err(|_| invalid())?;
    if !fixed(&q.tx_hash, 32) {
        return Err(invalid());
    }
    q.tx_hash.make_ascii_lowercase();
    let net = ChainNet::ALL
        .into_iter()
        .find(|&n| state.settings.market.indexes.chain_id(n) == q.chain_id)
        .ok_or_else(invalid)?;
    let denied = || ApiError::unauthorized("Invalid receipt signature");
    let metadata: Metadata = serde_json::from_slice(
        headers
            .get(signed_fetch::AUTH_METADATA_HEADER)
            .ok_or_else(denied)?
            .as_bytes(),
    )
    .map_err(|_| denied())?;
    if metadata.signer != "dcl:marketplace"
        || metadata.intent != "dcl:transaction-effects"
        || metadata.body_sha256 != hex::encode(Sha256::digest(body))
    {
        return Err(denied());
    }
    let signature = limits.signatures.try_acquire().map_err(|_| busy())?;
    let signer = signed_fetch::require_signer_with(
        headers,
        "post",
        &signed_fetch::SignedPath::local(path),
        &signed_fetch::VerificationProfile::builder(),
        super::signed::fresh(state.eip1654.as_deref()),
    )
    .await
    .map_err(super::signed::to_api)?
    .into_string()
    .to_ascii_lowercase();
    drop(signature);
    let _wallet = limits
        .wallets
        .of(signer.clone())
        .try_acquire_owned()
        .map_err(|_| busy())?;
    if !limits.admit(&signer, &q) {
        return Err(busy());
    }
    // A follower can become the reader if the original caller leaves.
    let chain = limits
        .chains
        .of(net.db_name().to_owned())
        .try_acquire_owned()
        .map_err(|_| busy())?;
    let receipt = limits
        .flights
        .run((q.chain_id, q.tx_hash.clone()), || acquire(state, &q))
        .await
        .ok_or_else(unavailable)?;
    drop(chain);
    let status = |status: &str| Ok(Json(json!({"status":status,"published":false})));
    let (block, hash, events) = match receipt.as_ref() {
        Evidence::Pending => return status("pending"),
        Evidence::Reverted => return status("reverted"),
        Evidence::OverLimit => return Err(over_limit()),
        Evidence::Mined {
            block,
            hash,
            events,
        } => (block, hash, events),
    };
    if !within_budget(events, &signer) {
        return Err(over_limit());
    }
    let _publication = limits.publications.try_acquire().map_err(|_| busy())?;
    let Some(published) = published(state, net, &q, (*block, hash), events, &signer, deadline)
        .await
        .map_err(|err| {
            crate::db::read_scope::observe(&err);
            unavailable()
        })?
    else {
        return Ok(Json(json!({"status":"uncertain","published":false})));
    };
    Ok(Json(
        json!({"status":"included","blockNumber":block.to_string(),"blockHash":hash,"published":published}),
    ))
}

#[derive(Default)]
struct Recent {
    by_wallet: std::collections::HashMap<String, Vec<(i64, String)>>,
    expiry: std::collections::VecDeque<(std::time::Instant, String)>,
}

impl Checks {
    fn source(&self, ip: Option<&str>) -> Result<OwnedSemaphorePermit, ApiError> {
        let keys = ip
            .map(preauth_keys)
            .unwrap_or_else(|| vec![("unattributed".to_owned(), 30)]);
        if !self.sources.allow(&keys) {
            return Err(busy());
        }
        // The last key covers the whole /48 for IPv6.
        let (network, _) = keys.into_iter().next_back().ok_or_else(busy)?;
        self.active_sources
            .of(network)
            .try_acquire_owned()
            .map_err(|_| busy())
    }

    fn admit(&self, signer: &str, q: &Query) -> bool {
        if self.accounts.check(signer) == RateLimitDecision::Deny {
            return false;
        }
        self.attempts
            .lock()
            .admit(signer, q, std::time::Instant::now())
    }
}

impl Recent {
    fn admit(&mut self, signer: &str, q: &Query, now: std::time::Instant) -> bool {
        while let Some((at, _)) = self.expiry.front() {
            if now.duration_since(*at) < Duration::from_secs(60) {
                break;
            }
            self.evict_oldest();
        }
        if let Some(seen) = self.by_wallet.get(signer) {
            if seen
                .iter()
                .any(|(chain, hash)| *chain == q.chain_id && *hash == q.tx_hash)
            {
                return true;
            }
            if seen.len() >= 8 {
                return false;
            }
        }
        if self.expiry.len() >= 16384 {
            self.evict_oldest();
        }
        self.by_wallet
            .entry(signer.to_owned())
            .or_default()
            .push((q.chain_id, q.tx_hash.clone()));
        self.expiry.push_back((now, signer.to_owned()));
        true
    }

    // Both queues use first admission order. Retries never move an entry.
    fn evict_oldest(&mut self) {
        if let Some((_, key)) = self.expiry.pop_front()
            && let Some(entries) = self.by_wallet.get_mut(&key)
        {
            entries.remove(0);
            if entries.is_empty() {
                self.by_wallet.remove(&key);
            }
        }
    }
}

enum Evidence {
    OverLimit,
    Pending,
    Reverted,
    Mined {
        block: i64,
        hash: String,
        events: Vec<Event>,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Receipt {
    transaction_hash: String,
    transaction_index: String,
    block_hash: String,
    block_number: String,
    status: String,
    logs: Vec<PositionedLog>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PositionedLog {
    transaction_index: String,
    removed: bool,
    #[serde(flatten)]
    log: crate::chain_index::rpc::RpcLog,
}

fn fixed(s: &str, n: usize) -> bool {
    s.len() == 2 + n * 2 && s.starts_with("0x") && s[2..].bytes().all(|b| b.is_ascii_hexdigit())
}

fn quantity(s: &str) -> Option<i64> {
    let d = s.strip_prefix("0x")?;
    if (d.starts_with('0') && d.len() > 1) || !d.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    i64::from_str_radix(d, 16).ok()
}

async fn acquire(state: &MarketplaceState, q: &Query) -> Option<Arc<Evidence>> {
    #[derive(Deserialize)]
    struct Reply {
        jsonrpc: String,
        id: u8,
        result: Value,
        error: Option<Value>,
    }
    let url = state
        .venue_rpc_url(u64::try_from(q.chain_id).ok()?)
        .filter(|u| state.upstream_allowed(u))?;
    enum Payload {
        Json(Value),
        OverLimit,
    }
    let read = async |id: u8, method: &str, params: Value, cap: usize| {
        timeout(Duration::from_millis(900), async {
            let mut reply = state
                .http
                .post(&url)
                .max_redirects(0)
                .json(&json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))
                .send()
                .await
                .ok()?;
            if reply.status() != axum::http::StatusCode::OK {
                return None;
            }
            // Distinguish a permanent size limit from transient transport failure,
            // including responses without a Content-Length.
            let mut body = Vec::new();
            if reply.content_length().is_some_and(|n| n > cap as u64) {
                return Some(Payload::OverLimit);
            }
            while let Some(chunk) = reply.chunk().await.ok()? {
                if chunk.len() > cap - body.len() {
                    return Some(Payload::OverLimit);
                }
                body.extend_from_slice(&chunk);
            }
            let reply: Reply = serde_json::from_slice(&body).ok()?;
            (reply.jsonrpc == "2.0" && reply.id == id && reply.error.is_none())
                .then_some(Payload::Json(reply.result))
        })
        .await
        .ok()
        .flatten()
    };
    let Payload::Json(chain) = read(1, "eth_chainId", json!([]), 1024).await? else {
        return None;
    };
    if quantity(chain.as_str()?)? != q.chain_id {
        return None;
    }
    let Payload::Json(raw) = read(
        2,
        "eth_getTransactionReceipt",
        json!([q.tx_hash]),
        383 * 1024,
    )
    .await?
    else {
        return Some(Arc::new(Evidence::OverLimit));
    };
    if raw.is_null() {
        return Some(Arc::new(Evidence::Pending));
    }
    let r: Receipt = serde_json::from_value(raw).ok()?;
    let block = quantity(&r.block_number)?;
    if r.transaction_hash.to_ascii_lowercase() != q.tx_hash || !fixed(&r.block_hash, 32) {
        return None;
    }
    let Payload::Json(header) = read(
        3,
        "eth_getBlockByNumber",
        json!([r.block_number, false]),
        128 * 1024,
    )
    .await?
    else {
        return Some(Arc::new(Evidence::OverLimit));
    };
    let index = usize::try_from(quantity(&r.transaction_index)?).ok()?;
    if quantity(header["number"].as_str()?)? != block
        || !r.block_hash.eq_ignore_ascii_case(header["hash"].as_str()?)
        || !q
            .tx_hash
            .eq_ignore_ascii_case(header["transactions"].get(index)?.as_str()?)
    {
        return None;
    }
    match r.status.as_str() {
        // Polygon may retain a fee log even when execution has reverted.
        "0x0" => return Some(Arc::new(Evidence::Reverted)),
        "0x1" => (),
        _ => return None,
    }
    if r.logs.len() > 320 {
        return Some(Arc::new(Evidence::OverLimit));
    }
    let events = events(q, &r, block)?;
    Some(Arc::new(Evidence::Mined {
        block,
        hash: r.block_hash.to_ascii_lowercase(),
        events,
    }))
}

// Preserve the position independently of which log(s) the caller may see.
// A Traded marker only makes us wait for that publication. It never gives
// anyone a role, and does not assert a sale or a price.
struct Event {
    pos: i32,
    kind: &'static str,
    emitter: String,
    asset: Option<String>,
    parties: Vec<String>,
    identity: Value,
}

impl Event {
    fn marker(&self) -> bool {
        matches!(
            self.kind,
            trade_events::KIND_TRADED | nft::KIND_ORDER_SUCCESSFUL
        )
    }
    fn involves(&self, signer: &str) -> bool {
        !self.marker() && self.parties.iter().any(|p| p == signer)
    }
}

// One movement and one execution marker per cart unit can both be required.
// Bound the per-caller probes after shared receipt acquisition.
fn within_budget(events: &[Event], signer: &str) -> bool {
    events.iter().filter(|e| e.marker()).count() <= 32
        && events.iter().filter(|e| e.involves(signer)).count() <= 32
}

fn events(q: &Query, r: &Receipt, block: i64) -> Option<Vec<Event>> {
    let height = u64::try_from(block).ok()?;
    let net = ChainNet::ALL
        .into_iter()
        .find(|&n| n.chain_id() == q.chain_id || n.testnet_chain_id() == q.chain_id)?;
    let contracts = nft::deployments::Deployments::for_chain(net, q.chain_id)?;
    let mut previous = None;
    let mut seen = Vec::new();
    for row in &r.logs {
        let log = &row.log;
        let pos = i32::try_from(quantity(&log.log_index)?).ok()?;
        if row.removed
            || row.transaction_index != r.transaction_index
            || quantity(&log.block_number)? != block
            || !log.block_hash.as_ref()?.eq_ignore_ascii_case(&r.block_hash)
            || !log
                .transaction_hash
                .as_ref()?
                .eq_ignore_ascii_case(&q.tx_hash)
            || !fixed(&log.address, 20)
            || log.topics.len() > 4
            || !log.topics.iter().all(|t| fixed(t, 32))
            || !log.data.starts_with("0x")
            || !log.data.len().is_multiple_of(2)
            || !log.data[2..].bytes().all(|b| b.is_ascii_hexdigit())
            || previous.is_some_and(|p: i32| p.checked_add(1) != Some(pos))
        {
            return None;
        }
        previous = Some(pos);
        let Some(topic) = log.topics.first() else {
            continue;
        };
        let topic = topic.to_ascii_lowercase();
        let emitter = log.address.to_ascii_lowercase();
        // An older collection may also carry its token ID in the data word.
        // Exclude the currency by its configured address, never by shape alone.
        if super::listings::mana_token(q.chain_id) == Some(emitter.as_str()) {
            continue;
        }
        let topics = log.topics.len();
        let size = log.data.len();
        let address = |i: usize| {
            log.topics
                .get(i)
                .is_some_and(|t| t[2..26].bytes().all(|c| c == b'0'))
        };
        if let Some((_, _, v3)) = trade_events::deployments(q.chain_id)
            .iter()
            .find(|(market, at, _)| emitter == *market && height >= *at)
        {
            let cancelled = match topic.as_str() {
                trade_events::TOPIC_SIGNATURE_CANCELLED
                    if topics == 3 && size == 2 && address(1) =>
                {
                    true
                }
                trade_events::TOPIC_TRADED if !v3 && topics == 3 && address(1) => false,
                trade_events::TOPIC_TRADED_V3 if *v3 && topics == 4 && address(1) => false,
                _ => continue,
            };
            let e = trade_events::decode_log(log, 0).ok()??;
            seen.push(Event {
                pos,
                kind: e.kind,
                emitter,
                asset: None,
                identity: json!({"caller":e.caller, "handle":e.hashed_signature,
                                "signer":e.signer, "assets":e.assets}),
                parties: if cancelled { vec![e.caller] } else { vec![] },
            });
        } else {
            let legacy = contracts
                .markets
                .iter()
                .any(|(m, b)| emitter == *m && height >= *b);
            match topic.as_str() {
                nft::TOPIC_TRANSFER
                    if !legacy
                        && address(1)
                        && address(2)
                        && ((topics == 4 && size == 2) || (topics == 3 && size == 66)) => {}
                nft::TOPIC_ORDER_CREATED if legacy && topics == 3 && address(2) && size == 258 => {}
                nft::TOPIC_ORDER_SUCCESSFUL
                    if legacy && topics == 4 && address(2) && address(3) && size == 194 => {}
                nft::TOPIC_ORDER_CANCELLED
                    if legacy && topics == 3 && address(2) && size == 130 => {}
                _ => continue,
            }
            let e = nft::decode_log(log, 0).ok()??;
            // LAND transfers use the registry publication. Their legacy order
            // also has to close in the separate Shop NFT publication.
            if e.kind == nft::KIND_ORDER_SUCCESSFUL
                && !contracts.land.is_some_and(|l| {
                    e.contract_address == l.land_registry || e.contract_address == l.estate_registry
                })
            {
                continue;
            }
            if e.to_address.as_deref() == Some(nft::ZERO_ADDRESS) {
                continue;
            }
            let identity = json!({
                "token":e.token_id, "sender":e.from_address, "recipient":e.to_address,
                "amount":e.amount, "expiry":e.expires_at, "order":e.detail
            });
            let parties = e
                .from_address
                .into_iter()
                .chain(e.to_address)
                .filter(|p| p != nft::ZERO_ADDRESS)
                .collect();
            seen.push(Event {
                pos,
                kind: e.kind,
                emitter,
                asset: Some(e.contract_address),
                parties,
                identity,
            });
        }
    }
    Some(seen)
}

// A movement and a cancellation can publish at different times. The receipt
// may also carry movements for another account. Only the authenticated
// account's positions can supply a reason to answer included.
async fn published(
    state: &MarketplaceState,
    net: ChainNet,
    q: &Query,
    (block, hash): (i64, &str),
    events: &[Event],
    signer: &str,
    deadline: Instant,
) -> sqlx::Result<Option<bool>> {
    let Some(d) = nft::deployments::Deployments::for_chain(net, q.chain_id) else {
        return Ok(None);
    };
    let Ok(chain_id) = i32::try_from(q.chain_id) else {
        return Ok(None);
    };
    let mut keys = Vec::new();
    let mut land = None;
    let mut participant = false;
    for e in events {
        if e.involves(signer) {
            participant = true;
        } else if !e.marker() {
            continue;
        }
        let registry = d.land.filter(|l| {
            e.asset
                .as_deref()
                .is_some_and(|a| a == l.land_registry || a == l.estate_registry)
        });
        let source = if e.asset.is_none() {
            "trade_events"
        } else if registry.is_some() && e.kind == nft::KIND_TRANSFER {
            land = registry;
            "land"
        } else {
            "nft"
        };
        let fixed = registry.is_some() || e.asset.is_none() || e.asset.as_deref() == d.registrar();
        keys.push(json!({
            "pos":e.pos, "kind":e.kind, "emitter":e.emitter,
            "asset":e.asset, "known":fixed, "source":source, "identity":e.identity
        }));
    }
    if !participant {
        return Ok(None);
    }
    let mut tx = state.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await?;
    let land_ready = if let Some(l) = land {
        use crate::land_authz::indexer;
        bound(&mut tx, deadline).await?;
        indexer::cursor_observed(&mut *tx, l.network)
            .await?
            .is_some_and(|o| {
                indexer::observation_ready(&o, l.land_registry, l.estate_registry)
                    && o.cursor.folded_block.is_some_and(|b| b >= block)
            })
    } else {
        false
    };
    let indexes = &state.settings.market.indexes;
    let ready = published_sql_on(
        "c",
        "timezone('UTC', now())",
        indexes.chain_id_ethereum,
        indexes.chain_id_matic,
    );
    let sql = format!(
        r#"
       WITH positions AS (
         SELECT * FROM jsonb_to_recordset($1) AS p(pos int, kind text, emitter text, asset text, known bool, source text, identity jsonb)
       ), recognized AS (
         -- A scalar lookup by the collection key keeps a small batch from hashing the catalogue.
         SELECT * FROM positions p WHERE p.known OR (
           SELECT a.chain_id=$3 AND ($3 IN (1,137) OR a.testnet_verified)
           FROM shop.collections a WHERE a.network=$2 AND a.contract_address=p.asset)
       )
       SELECT bool_or(p.kind NOT IN ('traded','order_successful')),
              bool_and(CASE WHEN p.source='land' THEN $7 AND EXISTS (
                 SELECT FROM land_authz.authz_event l
                 JOIN land_authz.index_cursor k ON k.network=$8
                 WHERE (k.folded_block>$4 OR lower(k.folded_block_hash)=$6)
                   AND (k.checkpoint_block IS DISTINCT FROM $4 OR k.checkpoint_hash IS NULL
                        OR lower(k.checkpoint_hash)=$6)
                   AND (l.block_number,l.log_index)=($4,p.pos)
                   AND l.token_address=p.emitter AND l.tx_hash=$5 AND l.kind=p.kind
                   AND l.token_id=(p.identity->>'token')::numeric
                   AND l.from_address=p.identity->>'sender' AND l.account=p.identity->>'recipient')
              ELSE EXISTS (SELECT FROM shop.chain_cursor c
                  WHERE (c.indexer,c.network)=(p.source,$2) AND {ready}
                    AND c.diverged_at IS NULL AND c.rebuild_requested_at IS NULL
                    -- During a pass last_block_hash belongs to a block past the fold.
                    AND (c.folded_block>$4 OR (c.folded_block=$4 AND $6=CASE WHEN c.last_block=$4 THEN c.last_block_hash
                         ELSE (SELECT h.block_hash FROM shop.chain_checkpoint h
                               WHERE (h.indexer,h.network,h.block_number)=(p.source,$2,$4)) END)))
                AND NOT EXISTS (SELECT FROM shop.chain_checkpoint h
                  WHERE (h.indexer,h.network,h.block_number)=(p.source,$2,$4) AND h.block_hash<>$6)
                AND CASE WHEN p.source='trade_events' THEN EXISTS (
                  SELECT FROM shop.trade_event e WHERE (e.network,e.block_number,e.log_index)=($2,$4,p.pos)
                    AND e.marketplace_address=p.emitter AND e.tx_hash=$5 AND e.kind=p.kind
                    AND e.caller=p.identity->>'caller' AND e.hashed_signature=p.identity->>'handle'
                    AND e.signer IS NOT DISTINCT FROM p.identity->>'signer'
                    AND e.assets IS NOT DISTINCT FROM NULLIF(p.identity->'assets','null'::jsonb))
                ELSE EXISTS (
                  SELECT FROM shop.nft_event e WHERE (e.network,e.block_number,e.log_index)=($2,$4,p.pos)
                    AND e.emitter=p.emitter AND e.contract_address=p.asset AND e.tx_hash=$5 AND e.kind=p.kind
                    AND e.token_id=(p.identity->>'token')::numeric AND e.from_address=p.identity->>'sender'
                    AND e.to_address IS NOT DISTINCT FROM p.identity->>'recipient'
                    AND e.amount IS NOT DISTINCT FROM (p.identity->>'amount')::numeric
                    AND e.expires_at IS NOT DISTINCT FROM (p.identity->>'expiry')::bigint
                    AND e.detail IS NOT DISTINCT FROM p.identity->>'order')
                END END)
       FROM recognized p"#
    );
    bound(&mut tx, deadline).await?;
    let (involved, covered): (Option<bool>, Option<bool>) =
        sqlx::query_as(sqlx::AssertSqlSafe(sql))
            .bind(Value::Array(keys))
            .bind(net.db_name())
            .bind(chain_id)
            .bind(block)
            .bind(&q.tx_hash)
            .bind(hash)
            .bind(land_ready)
            .bind(land.map(|l| l.network))
            .fetch_one(&mut *tx)
            .await?;
    tx.commit().await?;
    Ok(involved
        .unwrap_or(false)
        .then_some(covered.unwrap_or(false)))
}

// RPC and pool acquisition spend the same budget as the two publication reads.
// Refresh the PostgreSQL bound before each statement that can wait for a table.
async fn bound(conn: &mut sqlx::PgConnection, deadline: Instant) -> sqlx::Result<()> {
    super::catalogue::limit_statement_to(
        conn,
        deadline.min(Instant::now() + crate::db::read_scope::statement_bound()),
    )
    .await
}

#[cfg(test)]
#[path = "transaction_effects_tests.rs"]
mod tests;
