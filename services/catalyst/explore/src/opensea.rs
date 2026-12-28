// from: catalyrst/nixos/opensea-resolver.mjs (the resolver), catalyrst/nixos/web-gateway.nix (the `opensea.<domain>` vhost: its proxy cache and the `@dcl_opensea` fallback), catalyrst/nixos/singles.nix (catalyrst-opensea-resolver: RPC_MAINNET/RPC_POLYGON)
//! The OpenSea metadata resolver behind `opensea.<domain>`: `GET
//! /api/v2/chain/{ethereum|matic|polygon}/contract/{0x..40}/nfts/{digits}`
//! answers OpenSea's v2 NFT envelope (`{nft: {identifier, collection,
//! contract, token_standard, name, description, image_url, ...}}`), plus
//! `GET /health`. Served under `/opensea` (the vhost's paths, as the other
//! per-subdomain services are); any other path is the old `{errors:
//! ["unknown route"]}` 404.
//!
//! Resolution, in the old order: this node's own data first (the node
//! script read the squid `nft` table; v2 has no squid, so a LAND or Estate
//! token answers from the built tile grid, as `/api/v2/contracts/.../
//! tokens/...` does, and a collections-v2 item token from the `shop.items`
//! mirror), then CryptoKitties' API for its contract, then the chain:
//! `tokenURI(id)` (ERC-721) or `uri(id)` with `{id}` substituted (ERC-1155)
//! by `eth_call` against the network's JSON-RPC, and the metadata document
//! it names, read inline (`data:`), from four IPFS gateways in turn, from
//! Arweave or over http(s). Every outbound call goes through
//! `http::Outbound` (the SSRF guard, DNS pinned, redirects re-checked per
//! hop), with the script's timeouts (6 s RPC, 10 s http; 4 s for each IPFS
//! gateway, so that all four fit in one answer) and its 2,000,000-byte body
//! cap.
//!
//! The nginx proxy cache in front of it is `explore.opensea_nft`, keyed by
//! the request (chain as asked, lowercased contract, token id digits): an
//! answer is fresh for 30 days (`proxy_cache_valid 200 30d`), a stale row is
//! re-resolved on the next request and served when that fails
//! (`proxy_cache_use_stale`), and a row not resolved for twice that window is
//! deleted by the expiry handler on acquisition and hourly thereafter.
//! A token this node's own data rules out (a LAND id that is no parcel's, an
//! item issue past its supply) is a 404 that asks nothing further. A document
//! over `STORED_CAP` or past the day's `STORED_KIB_PER_DAY`, of which a client
//! network has `STORED_KIB_PER_NETWORK`, is served, not stored, and at most
//! `REMOTE_IN_FLIGHT` requests of a process ask the remote legs at once, of
//! them `PER_NETWORK` for one client network, `PER_BLOCK` for the networks of
//! an IPv6 /48 and `PER_CONTRACT` for one contract; a network's bounds apply
//! when the client's address is known. One that gets no slot within `SLOT_WAIT`,
//! or no answer within `ANSWER_WITHIN`, the reads of the database included,
//! answers its stored copy, or 503. So does, for `SLOW_TTL`, a token whose
//! remote legs or fallback ran out of time, and for `FAILED_TTL` one whose
//! source failed at once.
//! When the resolver has no answer (or fails) the request goes to
//! `OPENSEA_FALLBACK_URL` (`opensea.decentraland.org`, the old
//! `@dcl_opensea` location): its 200 is cached like a resolved one, its 404
//! remembered for five minutes. That 404 counts only when every remote leg
//! says too that there is no such token: after one that failed, or while the
//! grid that would hold a LAND or Estate is not loaded, the stored copy
//! answers, or 503. Deviations: redirects are the ONE client's
//! two guarded hops (the script followed five), the query string is not
//! forwarded to the fallback, and the item and LAND legs keep their upstream
//! image/metadata URLs where the script rewrote `peer.decentraland.org` to
//! the node's domain (v2's lambdas do not serve `/lambdas/collections/*`).
//! The remote legs (CryptoKitties, the chain and the metadata it names) run
//! only over a configured RPC upstream: with none (an island) the resolver
//! answers from this node's data alone.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Weak};
use std::time::Duration;

use crate::shared::routing::{erase, get};
use alloy_primitives::U256;
use anyhow::Context as _;
use axum::extract::{ConnectInfo, Path, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::{Extension, Router};
use base64::Engine as _;
use bytes::Bytes;
use chrono::NaiveDateTime;
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::PgPool;
use tokio::sync::Semaphore;
use tokio::time::{Instant, timeout, timeout_at};

use crate::api::Shared;
use crate::api::auth_api::network_key;
use crate::api::map::meta;
use crate::api::registry::slots;
use crate::http::jsonrpc::{Rpc, RpcError};
use crate::shared::cache::TtlMap;
use crate::shared::client_ip::{distinct_client_ip, is_internal, source_key};
use crate::shared::fleet_limit::FleetLimiter;

pub const DEFAULT_FALLBACK: &str = "https://opensea.decentraland.org";
pub const DEFAULT_RPC_ETHEREUM: &str = "https://rpc.decentraland.org/mainnet";
pub const DEFAULT_RPC_POLYGON: &str = "https://rpc.decentraland.org/polygon";
pub const CRYPTOKITTIES: &str = "0x06012c8cf97bead5deae237070f9587f8e7a266d";
pub const CRYPTOKITTIES_API: &str = "https://api.cryptokitties.co";
pub const IPFS_GATEWAYS: [&str; 4] = [
    "https://ipfs.io/ipfs/",
    "https://dweb.link/ipfs/",
    "https://w3s.link/ipfs/",
    "https://nftstorage.link/ipfs/",
];

/// `proxy_cache_valid 200 30d`.
pub const FRESH_FOR: Duration = Duration::from_secs(30 * 86_400);
/// A row older than this is deleted by the expiry job.
pub const KEEP_FOR: Duration = Duration::from_secs(60 * 86_400);
/// `proxy_cache_valid 404 5m` on the fallback.
const FALLBACK_MISS_TTL: Duration = Duration::from_secs(300);
/// How long a token that ran out of time outside is not asked for again.
const SLOW_TTL: Duration = Duration::from_secs(60);
/// The same for a token whose source failed at once.
const FAILED_TTL: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 5 });
const REMEMBERED_ENTRIES: usize = 10_000;
const BODY_CAP: usize = 2_000_000;
const RPC_TIMEOUT: Duration = Duration::from_secs(6);
/// For each gateway.
const IPFS_TIMEOUT: Duration = Duration::from_millis(if cfg!(test) { 1_500 } else { 4_000 });
const HTTP_TIMEOUT: Duration = Duration::from_secs(10);
const EXPIRY_BATCH: i64 = 1000;
const EXPIRY_MAX_BATCHES: usize = 50;
/// Collections v2 token ids carry the item id above the low 216 bits.
const ISSUED_ID_BITS: usize = 216;
/// A longer document is served and not stored.
const STORED_CAP: usize = 256 * 1024;
/// What the node stores of the remote legs' documents, in KiB a day.
const STORED_KIB_PER_DAY: u32 = 64 * 1024;
/// Of it, what one IPv4 address or IPv6 /48 asked for.
const STORED_KIB_PER_NETWORK: u32 = 8 * 1024;
const REMOTE_IN_FLIGHT: usize = 64;
/// For an IPv4 address or an IPv6 /64. The Explorer asks for all the NFTs of a
/// scene at once. Three addresses leave a slot free.
const PER_NETWORK: usize = 21;
/// For every /64 of an IPv6 /48 together.
const PER_BLOCK: usize = 32;
const PER_CONTRACT: usize = 32;
/// Under the 30 s the Explorer waits; it does not ask again after a 503.
const ANSWER_WITHIN: Duration = Duration::from_secs(if cfg!(test) { 8 } else { 25 });
/// Shorter, so that a slot taken last still has time to answer.
const SLOT_WAIT: Duration = Duration::from_secs(if cfg!(test) { 3 } else { 15 });
/// What slow remote legs leave of `ANSWER_WITHIN` for the fallback.
const FALLBACK_SHARE: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 5 });
/// All the gateways in turn. Remote legs cut off after less, for a slot that
/// came late, do not show that a token is slow.
const LEGS_IN_FULL: Duration = IPFS_TIMEOUT.saturating_mul(4);
const _: () = assert!(
    IPFS_GATEWAYS.len() == 4
        && LEGS_IN_FULL.as_millis() < ANSWER_WITHIN.as_millis() - FALLBACK_SHARE.as_millis()
);
/// What an answer waits for its own storing, also past `ANSWER_WITHIN`.
const STORE_WITHIN: Duration = Duration::from_secs(2);

static STORED: std::sync::LazyLock<FleetLimiter> = std::sync::LazyLock::new(|| {
    FleetLimiter::new(
        "explore.opensea_kib",
        STORED_KIB_PER_DAY,
        Duration::from_secs(86_400),
    )
});
static STORED_BY_NETWORK: std::sync::LazyLock<FleetLimiter> = std::sync::LazyLock::new(|| {
    FleetLimiter::new(
        "explore.opensea_network_kib",
        STORED_KIB_PER_NETWORK,
        Duration::from_secs(86_400),
    )
});

#[derive(Clone, Debug)]
pub struct Settings {
    /// `OPENSEA_FALLBACK_URL`; `None` answers the resolver's own 404.
    pub fallback: Option<String>,
    /// JSON-RPC per network: the relay's `RPC_UPSTREAM_MAINNET` /
    /// `RPC_UPSTREAM_POLYGON` when set and public; empty skips the chain leg.
    pub rpc_ethereum: String,
    pub rpc_polygon: String,
    /// Empty skips the CryptoKitties leg (no Ethereum RPC upstream).
    pub cryptokitties_api: String,
    pub ipfs_gateways: Vec<String>,
}

impl Settings {
    pub fn defaults() -> Self {
        Self {
            fallback: Some(DEFAULT_FALLBACK.to_string()),
            rpc_ethereum: DEFAULT_RPC_ETHEREUM.to_string(),
            rpc_polygon: DEFAULT_RPC_POLYGON.to_string(),
            cryptokitties_api: CRYPTOKITTIES_API.to_string(),
            ipfs_gateways: IPFS_GATEWAYS.iter().map(|g| g.to_string()).collect(),
        }
    }

    /// A configured relay upstream when it passes the SSRF guard, else none
    /// (the chain leg is skipped); the refusal names the variable, never the
    /// URL (a gateway key may sit in its path). The mirror posture sets the
    /// relay upstreams; unset or empty reads no chain.
    pub fn pick_rpc(configured: Option<&str>, var: &str) -> String {
        match configured.map(str::trim).filter(|u| !u.is_empty()) {
            Some(u) if crate::http::is_safe_http_url(u) => u.to_string(),
            Some(_) => {
                tracing::warn!(
                    variable = var,
                    "the configured RPC upstream is not a public endpoint; the OpenSea resolver reads no chain"
                );
                String::new()
            }
            None => String::new(),
        }
    }
}

/// Up to `each` slots per key; a key stays while a request holds or awaits one.
struct Shares {
    each: usize,
    keys: parking_lot::Mutex<HashMap<String, Weak<Semaphore>>>,
}

impl Shares {
    fn new(each: usize) -> Self {
        Self {
            each,
            keys: Default::default(),
        }
    }

    fn of(&self, key: &str) -> Arc<Semaphore> {
        let mut keys = self.keys.lock();
        keys.retain(|_, share| share.strong_count() > 0);
        let share = keys.entry(key.to_owned()).or_default();
        share.upgrade().unwrap_or_else(|| {
            let new = Arc::new(Semaphore::new(self.each));
            *share = Arc::downgrade(&new);
            new
        })
    }
}

/// What the resolver keeps between requests: the fallback's remembered 404s,
/// the tokens that ran out of time, one resolution per key at a time and the
/// remote resolutions' slots.
pub struct Runtime {
    misses: TtlMap<String, Bytes>,
    slow: TtlMap<String, ()>,
    failed: TtlMap<String, ()>,
    locks: crate::keyed_locks::KeyedLocks<String>,
    remote: Semaphore,
    networks: Shares,
    blocks: Shares,
    contracts: Shares,
}

impl Default for Runtime {
    fn default() -> Self {
        Self {
            misses: TtlMap::bounded(FALLBACK_MISS_TTL, REMEMBERED_ENTRIES),
            slow: TtlMap::bounded(SLOW_TTL, REMEMBERED_ENTRIES),
            failed: TtlMap::bounded(FAILED_TTL, REMEMBERED_ENTRIES),
            locks: crate::keyed_locks::KeyedLocks::default(),
            remote: Semaphore::new(REMOTE_IN_FLIGHT),
            networks: Shares::new(PER_NETWORK),
            blocks: Shares::new(PER_BLOCK),
            contracts: Shares::new(PER_CONTRACT),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NftRequest {
    /// As asked: `ethereum`, `matic` or `polygon` (the answer's `opensea_url` carries it).
    pub chain: String,
    /// Lowercased.
    pub contract: String,
    /// A uint256 in decimal, without leading zeros.
    pub id: String,
}

impl NftRequest {
    /// The old route regex: `(ethereum|matic|polygon)`, `0x[0-9a-fA-F]{40}`,
    /// `\d+` (at most 78 digits: a uint256).
    pub fn parse(chain: &str, contract: &str, id: &str) -> Option<Self> {
        if !matches!(chain, "ethereum" | "matic" | "polygon") {
            return None;
        }
        let hex = contract.strip_prefix("0x")?;
        if hex.len() != 40 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        if id.is_empty() || id.len() > 78 || !id.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let id = U256::from_str_radix(id, 10).ok()?;
        Some(Self {
            chain: chain.to_string(),
            contract: contract.to_ascii_lowercase(),
            id: id.to_string(),
        })
    }

    fn key(&self) -> String {
        format!("{}/{}/{}", self.chain, self.contract, self.id)
    }

    fn is_polygon(&self) -> bool {
        self.chain != "ethereum"
    }
}

#[derive(Serialize)]
struct Envelope {
    nft: Nft,
}

/// Field order as the node script wrote it.
#[derive(Serialize)]
struct Nft {
    identifier: String,
    collection: String,
    contract: String,
    token_standard: &'static str,
    name: Value,
    description: Value,
    image_url: Value,
    display_image_url: Value,
    animation_url: Value,
    display_animation_url: Value,
    metadata_url: Value,
    opensea_url: String,
    updated_at: &'static str,
    is_disabled: bool,
    is_nsfw: bool,
    is_suspicious: bool,
    creator: Value,
    traits: Vec<Value>,
    owners: Vec<Value>,
    rarity: Value,
}

#[derive(Default)]
struct Found {
    name: Value,
    description: Value,
    image: Value,
    animation: Value,
    metadata_url: Value,
    standard: &'static str,
    /// An unresolved LAND or Estate document, or an item's issue the mirror has
    /// not counted, can be served but never stored.
    provisional: bool,
}

/// What this node's own data says of a token.
enum Local {
    Found(Box<Found>),
    /// No such token exists.
    Absent,
    Unknown,
    /// The map grid is not loaded: the token may be in it.
    Unloaded,
}

/// Why a source gave no document. Of several sources, the greatest holds.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Miss {
    /// It says that there is none.
    Absent,
    /// It failed: there may be one.
    Failed,
    /// It ran out of time: there may be one.
    Slow,
}

fn render(req: &NftRequest, f: Found) -> String {
    let body = Envelope {
        nft: Nft {
            identifier: req.id.clone(),
            collection: req.contract.clone(),
            contract: req.contract.clone(),
            token_standard: if f.standard.is_empty() {
                "erc721"
            } else {
                f.standard
            },
            name: f.name,
            description: f.description,
            image_url: f.image.clone(),
            display_image_url: f.image,
            animation_url: f.animation.clone(),
            display_animation_url: f.animation,
            metadata_url: f.metadata_url,
            opensea_url: format!(
                "https://opensea.io/assets/{}/{}/{}",
                req.chain, req.contract, req.id
            ),
            updated_at: "",
            is_disabled: false,
            is_nsfw: false,
            is_suspicious: false,
            creator: Value::Null,
            traits: vec![],
            owners: vec![],
            rarity: Value::Null,
        },
    };
    serde_json::to_string(&body).unwrap_or_else(|_| "{}".to_string())
}

fn string_or_null(s: Option<String>) -> Value {
    s.map(Value::String).unwrap_or(Value::Null)
}

/// `x ?? null`: a missing or null field is null, any other value passes as is.
fn or_null(v: Option<&Value>) -> Value {
    v.cloned().unwrap_or(Value::Null)
}

fn ipfs_path(uri: &str) -> Option<&str> {
    let rest = uri.strip_prefix("ipfs://")?;
    let rest = rest.strip_prefix("ipfs/").unwrap_or(rest);
    (!rest.is_empty()).then_some(rest)
}

/// The script's `toHttp`: ipfs:// through a gateway, ar:// through
/// arweave.net, http(s) and data: as they are, anything else null.
pub fn to_http(uri: Option<&Value>, gateway: &str) -> Value {
    let Some(uri) = uri.and_then(Value::as_str).filter(|u| !u.is_empty()) else {
        return Value::Null;
    };
    if let Some(p) = ipfs_path(uri) {
        if gateway.is_empty() {
            return Value::Null;
        }
        return Value::String(format!("{gateway}{p}"));
    }
    if let Some(p) = uri.strip_prefix("ar://") {
        return Value::String(format!("https://arweave.net/{p}"));
    }
    if uri.starts_with("http://") || uri.starts_with("https://") || uri.starts_with("data:") {
        return Value::String(uri.to_string());
    }
    Value::Null
}

/// A `data:` URL's payload: base64 when the header says so, percent-decoded otherwise.
pub fn decode_data_url(uri: &str) -> Option<Vec<u8>> {
    let rest = uri.strip_prefix("data:")?;
    let (header, payload) = rest.split_once(',')?;
    if header.split(';').any(|p| p.eq_ignore_ascii_case("base64")) {
        let cleaned: String = payload.chars().filter(|c| !c.is_whitespace()).collect();
        base64::engine::general_purpose::STANDARD
            .decode(cleaned.as_bytes())
            .ok()
    } else {
        Some(urlencoding::decode_binary(payload.as_bytes()).into_owned())
    }
}

/// The script's `decodeAbiString`: an ABI-encoded `string` return value,
/// `None` for anything shorter than one head word or an empty string.
pub fn decode_abi_string(hex_result: Option<&str>) -> Option<String> {
    let raw = hex::decode(hex_result?.strip_prefix("0x")?).ok()?;
    if raw.len() < 64 {
        return None;
    }
    let word = |at: usize| -> Option<usize> {
        let end = at.checked_add(32)?;
        let w = raw.get(at..end)?;
        let v = U256::from_be_slice(w);
        if v.bit_len() > 48 {
            return None;
        }
        usize::try_from(v.to::<u64>()).ok()
    };
    let off = word(0)?;
    let len = word(off).unwrap_or(0);
    let start = off.checked_add(32)?.min(raw.len());
    let end = start.saturating_add(len).min(raw.len());
    let s = String::from_utf8_lossy(&raw[start..end]).into_owned();
    (!s.is_empty()).then_some(s)
}

/// `BigInt(id).toString(16).padStart(64, '0')`; `None` past a uint256.
pub fn id_hex(id: &str) -> Option<String> {
    let v = U256::from_str_radix(id, 10).ok()?;
    Some(format!("{:0>64}", format!("{v:x}")))
}

/// The script's `fetchText`: the body of a 2xx under the cap.
async fn fetch_text(
    state: &Shared,
    url: &str,
    limit: Duration,
    accept: &str,
) -> Result<Vec<u8>, Miss> {
    if url.starts_with("data:") {
        return decode_data_url(url).ok_or(Miss::Absent);
    }
    let target = state.settings.guarded_url(url).map_err(|_| Miss::Absent)?;
    let fetched = timeout(limit, async {
        let request = state.http.get(target).header(header::ACCEPT, accept);
        let resp = request.send().await.map_err(|e| match e.is_timeout() {
            true => Miss::Slow,
            false => Miss::Failed,
        })?;
        match resp.status() {
            status if status.is_success() => {}
            StatusCode::NOT_FOUND | StatusCode::GONE => return Err(Miss::Absent),
            _ => return Err(Miss::Failed),
        }
        if resp.content_length().is_some_and(|n| n > BODY_CAP as u64) {
            return Err(Miss::Absent);
        }
        crate::http::read_body_capped(resp, BODY_CAP)
            .await
            .map_err(|_| Miss::Failed)
    });
    fetched.await.unwrap_or(Err(Miss::Slow))
}

/// The first `OPENSEA_IPFS_GATEWAYS` entry; none (empty) leaves `ipfs://`
/// unresolved.
fn first_gateway(state: &Shared) -> String {
    state
        .settings
        .opensea
        .ipfs_gateways
        .first()
        .cloned()
        .unwrap_or_default()
}

/// The script's `fetchMetadata`: the document and the IPFS gateway that
/// served it (images from the same document go through that gateway).
async fn fetch_metadata(state: &Shared, uri: &str) -> Result<(Value, Option<String>), Miss> {
    if let Some(rest) = uri.strip_prefix("data:application/json") {
        let (header, payload) = rest.split_once(',').ok_or(Miss::Absent)?;
        let base64 = header.split(';').any(|p| p == "base64");
        let charset_only = header
            .split(';')
            .filter(|p| !p.is_empty())
            .all(|p| p == "base64" || p.starts_with("charset="));
        if charset_only {
            let body = if base64 {
                base64::engine::general_purpose::STANDARD
                    .decode(payload.as_bytes())
                    .map_err(|_| Miss::Absent)?
            } else {
                urlencoding::decode_binary(payload.as_bytes()).into_owned()
            };
            let meta = serde_json::from_slice(&body).map_err(|_| Miss::Absent)?;
            return Ok((meta, None));
        }
    }
    let attempts: Vec<(String, Option<String>)> = match ipfs_path(uri) {
        Some(p) => state
            .settings
            .opensea
            .ipfs_gateways
            .iter()
            .map(|g| (format!("{g}{p}"), Some(g.clone())))
            .collect(),
        None => match to_http(
            Some(&Value::String(uri.to_string())),
            first_gateway(state).as_str(),
        ) {
            Value::String(u) => vec![(u, None)],
            _ => vec![],
        },
    };
    let timeout = if ipfs_path(uri).is_some() {
        IPFS_TIMEOUT
    } else {
        HTTP_TIMEOUT
    };
    let mut miss = Miss::Absent;
    for (url, gateway) in attempts {
        match fetch_text(state, &url, timeout, "application/json").await {
            Ok(text) => {
                if let Ok(meta) = serde_json::from_slice::<Value>(&text) {
                    return Ok((meta, gateway));
                }
            }
            Err(other) => miss = miss.max(other),
        }
    }
    Err(miss)
}

/// Whether the contract itself ended the call: a revert, or what compilers
/// wrote before there was one.
fn ended_by_contract(e: &RpcError) -> bool {
    e.is_revert()
        || matches!(e, RpcError::Response { message, .. } if {
            let message = message.to_ascii_lowercase();
            message.contains("invalid opcode") || message.contains("invalid jump")
        })
}

/// The string a contract's view answers.
async fn call_string(state: &Shared, rpc: &str, to: &str, data: &str) -> Result<String, Miss> {
    let target = state.settings.guarded_url(rpc).map_err(|_| Miss::Failed)?;
    // The client's error does not tell a timeout, so the limit is set here.
    let rpc = Rpc::new(&state.http, target.as_str()).with_body_cap(BODY_CAP);
    let call = rpc.call_hex("eth_call", json!([{"to": to, "data": data}, "latest"]));
    match timeout(RPC_TIMEOUT, call).await {
        Ok(Ok(result)) => decode_abi_string(Some(&result)).ok_or(Miss::Absent),
        Ok(Err(e)) if ended_by_contract(&e) => Err(Miss::Absent),
        Ok(Err(_)) => Err(Miss::Failed),
        Err(_) => Err(Miss::Slow),
    }
}

/// This node's own copy of the token: the tile grid for LAND and Estates,
/// the items mirror for a collections-v2 item.
async fn local(state: &Shared, req: &NftRequest) -> anyhow::Result<Local> {
    let s = &state.settings;
    if !req.is_polygon()
        && (req.contract == s.land_contract_address || req.contract == s.estate_contract_address)
    {
        let Some(grid) = state.map.snapshot() else {
            return Ok(Local::Unloaded);
        };
        let (nft, missing) = if req.contract == s.land_contract_address {
            // A parcel has one id. The grid holds every LAND.
            let parcel = meta::decode_land_token_id(&req.id)
                .filter(|(x, y)| meta::encode_land_token_id(*x, *y) == req.id);
            let nft = match parcel {
                Some((x, y)) => meta::parcel_nft(state, &grid, x, y).await,
                None => None,
            };
            (nft, Local::Absent)
        } else {
            // A dissolved Estate has no parcel in the grid.
            (meta::estate_nft(state, &grid, &req.id), Local::Unknown)
        };
        let found = nft.map(|(n, resolved)| Found {
            name: Value::String(n.name),
            description: if n.description.is_empty() {
                Value::Null
            } else {
                Value::String(n.description)
            },
            image: Value::String(n.image),
            metadata_url: Value::String(format!(
                "{}/api/v2/contracts/{}/tokens/{}",
                s.public_url, req.contract, req.id
            )),
            standard: "erc721",
            provisional: !resolved,
            ..Found::default()
        });
        return Ok(found.map_or(missing, |f| Local::Found(Box::new(f))));
    }
    if req.is_polygon() {
        let token = U256::from_str_radix(&req.id, 10).context("the token id")?;
        let item_id = token.wrapping_shr(ISSUED_ID_BITS);
        let issued_id = token & ((U256::from(1u8) << ISSUED_ID_BITS) - U256::from(1u8));
        let row: Option<(String, Option<String>, i32, bool, bool)> = sqlx::query_as(
            "SELECT name, image, chain_id, $3::numeric BETWEEN 1 AND max_supply, $3::numeric <= total_supply
             FROM shop.items WHERE network = 'matic' AND contract_address = $1 AND item_id = $2::numeric",
        )
        .bind(&req.contract)
        .bind(item_id.to_string())
        .bind(issued_id.to_string())
        .fetch_optional(&state.pool)
        .await
        .context("reading shop.items")?;
        let Some((name, image, chain_id, possible, minted)) = row else {
            return Ok(Local::Unknown);
        };
        if !possible {
            return Ok(Local::Absent);
        }
        return Ok(Local::Found(Box::new(Found {
            name: Value::String(name),
            image: string_or_null(image),
            metadata_url: Value::String(format!(
                "https://peer.decentraland.org/lambdas/collections/standard/erc721/{chain_id}/{}/{item_id}/{issued_id}",
                req.contract
            )),
            standard: "erc721",
            provisional: !minted,
            ..Found::default()
        })));
    }
    Ok(Local::Unknown)
}

async fn cryptokitty(state: &Shared, req: &NftRequest) -> Result<Found, Miss> {
    let api = &state.settings.opensea.cryptokitties_api;
    if req.chain != "ethereum" || req.contract != CRYPTOKITTIES || api.is_empty() {
        return Err(Miss::Absent);
    }
    let url = format!("{}/v3/kitties/{}", api.trim_end_matches('/'), req.id);
    let text = fetch_text(state, &url, HTTP_TIMEOUT, "application/json").await?;
    let k: Value = serde_json::from_slice(&text).map_err(|_| Miss::Absent)?;
    let image = match k.get("image_url_png") {
        Some(v) if !v.is_null() => v.clone(),
        _ => or_null(k.get("image_url")),
    };
    Ok(Found {
        name: or_null(k.get("name")),
        description: or_null(k.get("bio")),
        image,
        standard: "erc721",
        ..Found::default()
    })
}

async fn on_chain(state: &Shared, req: &NftRequest) -> Result<Found, Miss> {
    let id_hex = id_hex(&req.id).ok_or(Miss::Absent)?;
    let rpc = if req.is_polygon() {
        &state.settings.opensea.rpc_polygon
    } else {
        &state.settings.opensea.rpc_ethereum
    };
    if rpc.is_empty() {
        return Err(Miss::Absent);
    }
    let token_uri = format!("0xc87b56dd{id_hex}");
    let (uri, standard) = match call_string(state, rpc, &req.contract, &token_uri).await {
        Ok(uri) => (uri, "erc721"),
        Err(miss) => {
            let uri = format!("0x0e89341c{id_hex}");
            match call_string(state, rpc, &req.contract, &uri).await {
                Ok(uri) => (uri.replace("{id}", &id_hex), "erc1155"),
                Err(other) => return Err(miss.max(other)),
            }
        }
    };
    let (meta, gateway) = fetch_metadata(state, &uri).await?;
    let gw = gateway.unwrap_or_else(|| first_gateway(state));
    let image = match meta.get("image") {
        Some(v) if !v.is_null() => Some(v),
        _ => meta.get("image_url"),
    };
    Ok(Found {
        name: or_null(meta.get("name")),
        description: or_null(meta.get("description")),
        image: to_http(image, &gw),
        animation: to_http(meta.get("animation_url"), &gw),
        metadata_url: to_http(Some(&Value::String(uri.clone())), &gw),
        standard,
        provisional: false,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    Local,
    CryptoKitties,
    Chain,
    Fallback,
}

impl Source {
    pub fn as_str(self) -> &'static str {
        match self {
            Source::Local => "local",
            Source::CryptoKitties => "cryptokitties",
            Source::Chain => "chain",
            Source::Fallback => "fallback",
        }
    }
}

/// What the resolver answered: the rendered envelope, the leg that
/// produced it, and whether it may be stored.
pub struct Resolved {
    pub document: String,
    pub source: Source,
    /// `false` for an answer built without a fact this node could not read.
    pub cacheable: bool,
}

fn resolved(req: &NftRequest, found: Found, source: Source) -> Resolved {
    Resolved {
        cacheable: !found.provisional,
        document: render(req, found),
        source,
    }
}

/// The remote legs, in order.
async fn remote(state: &Shared, req: &NftRequest) -> Result<Resolved, Miss> {
    let miss = match cryptokitty(state, req).await {
        Ok(found) => return Ok(resolved(req, found, Source::CryptoKitties)),
        Err(miss) => miss,
    };
    match on_chain(state, req).await {
        Ok(found) => Ok(resolved(req, found, Source::Chain)),
        Err(other) => Err(miss.max(other)),
    }
}

struct Cached {
    document: String,
    resolved_at: NaiveDateTime,
}

async fn read_cache(pool: &PgPool, req: &NftRequest) -> sqlx::Result<Option<Cached>> {
    let row: Option<(String, NaiveDateTime)> = sqlx::query_as(
        "SELECT document::text, resolved_at FROM explore.opensea_nft WHERE chain = $1 AND contract_address = $2 AND token_id = $3",
    )
    .bind(&req.chain)
    .bind(&req.contract)
    .bind(&req.id)
    .fetch_optional(pool)
    .await?;
    Ok(row.map(|(document, resolved_at)| Cached {
        document,
        resolved_at,
    }))
}

async fn write_cache(
    pool: &PgPool,
    req: &NftRequest,
    document: &str,
    source: Source,
) -> sqlx::Result<()> {
    sqlx::query(
        "INSERT INTO explore.opensea_nft (chain, contract_address, token_id, document, source, resolved_at)
         VALUES ($1, $2, $3, $4::json, $5, timezone('UTC', now()))
         ON CONFLICT (chain, contract_address, token_id) DO UPDATE
         SET document = EXCLUDED.document, source = EXCLUDED.source, resolved_at = EXCLUDED.resolved_at",
    )
    .bind(&req.chain)
    .bind(&req.contract)
    .bind(&req.id)
    .bind(document)
    .bind(source.as_str())
    .execute(pool)
    .await?;
    Ok(())
}

/// Whether the day's budget of the network and that of the node take a remote
/// document. The network's spend comes first and is given back when the node's
/// is refused.
async fn within_budget(pool: &PgPool, network: Option<&str>, document: &str) -> bool {
    let kib = u32::try_from(document.len().div_ceil(1024)).unwrap_or(u32::MAX);
    let mut share = None;
    if let Some(network) = network {
        let key = network_key(network);
        match STORED_BY_NETWORK.reserve(pool, &key, kib).await {
            Ok(spent) => share = Some(spent),
            Err(_) => return false,
        }
    }
    let admitted = STORED.reserve(pool, "node", kib).await.is_ok();
    if let Some(share) = share.filter(|_| !admitted) {
        share.refund(pool).await;
    }
    admitted
}

/// Stores an answer: this node's own (one row per existing token), or a remote
/// one within `STORED_CAP` and the day's budgets. Gives up after `STORE_WITHIN`.
async fn store(
    state: &Shared,
    req: &NftRequest,
    network: Option<&str>,
    document: &str,
    source: Source,
) {
    let written = timeout(STORE_WITHIN, async {
        if source != Source::Local
            && (document.len() > STORED_CAP || !within_budget(&state.pool, network, document).await)
        {
            return Ok(());
        }
        write_cache(&state.pool, req, document, source).await
    });
    match written.await {
        Ok(Ok(())) => {}
        Ok(Err(e)) => tracing::warn!(error = %e, "writing explore.opensea_nft"),
        Err(_) => tracing::warn!("writing explore.opensea_nft ran out of time"),
    }
}

/// The expiry job: rows resolved before `now - KEEP_FOR`, in bounded batches.
pub async fn expire(pool: &PgPool, now: NaiveDateTime) -> anyhow::Result<u64> {
    let cutoff = now - chrono::Duration::from_std(KEEP_FOR).unwrap_or(chrono::Duration::MAX);
    let mut total = 0;
    for _ in 0..EXPIRY_MAX_BATCHES {
        let n = sqlx::query(
            "DELETE FROM explore.opensea_nft WHERE ctid IN
                 (SELECT ctid FROM explore.opensea_nft WHERE resolved_at < $1 LIMIT $2 FOR UPDATE SKIP LOCKED)
               AND resolved_at < $1",
        )
        .bind(cutoff)
        .bind(EXPIRY_BATCH)
        .execute(pool)
        .await
        .context("expiring explore.opensea_nft")?
        .rows_affected();
        total += n;
        if n < EXPIRY_BATCH as u64 {
            break;
        }
    }
    Ok(total)
}

enum FallbackOutcome {
    Disabled,
    Found(String),
    NotFound(Bytes),
    TimedOut,
    Failed(StatusCode),
}

async fn fallback(state: &Shared, req: &NftRequest) -> FallbackOutcome {
    let Some(base) = state.settings.opensea.fallback.as_deref() else {
        return FallbackOutcome::Disabled;
    };
    let url = format!(
        "{}/api/v2/chain/{}/contract/{}/nfts/{}",
        base.trim_end_matches('/'),
        req.chain,
        req.contract,
        req.id
    );
    let Ok(target) = state.settings.guarded_url(&url) else {
        return FallbackOutcome::Failed(StatusCode::BAD_GATEWAY);
    };
    let resp = match state
        .http
        .get(target)
        .timeout(ANSWER_WITHIN)
        .header(header::ACCEPT, "application/json")
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            tracing::warn!(error = %e, "the OpenSea fallback is unreachable");
            return if e.is_timeout() {
                FallbackOutcome::TimedOut
            } else {
                FallbackOutcome::Failed(StatusCode::BAD_GATEWAY)
            };
        }
    };
    let status = resp.status();
    let Ok(body) = crate::http::read_body_capped(resp, BODY_CAP).await else {
        return FallbackOutcome::Failed(StatusCode::BAD_GATEWAY);
    };
    if status == reqwest::StatusCode::NOT_FOUND {
        return FallbackOutcome::NotFound(Bytes::from(body));
    }
    if !status.is_success() {
        return FallbackOutcome::Failed(
            StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY),
        );
    }
    match String::from_utf8(body) {
        Ok(text) if serde_json::from_str::<Value>(&text).is_ok() => FallbackOutcome::Found(text),
        _ => FallbackOutcome::Failed(StatusCode::BAD_GATEWAY),
    }
}

fn json_response(status: StatusCode, body: impl Into<axum::body::Body>) -> Response {
    (
        status,
        [(header::CONTENT_TYPE, "application/json")],
        body.into(),
    )
        .into_response()
}

fn errors(status: StatusCode, message: &str) -> Response {
    json_response(status, json!({ "errors": [message] }).to_string())
}

fn retry_after(seconds: u64, message: &str) -> Response {
    let mut resp = errors(StatusCode::SERVICE_UNAVAILABLE, message);
    resp.headers_mut()
        .insert(header::RETRY_AFTER, HeaderValue::from(seconds));
    resp
}

fn busy() -> Response {
    retry_after(1, "the resolver is busy")
}

/// The answer for a token in `Runtime::slow` that has no stored copy.
fn slow() -> Response {
    retry_after(SLOW_TTL.as_secs(), "the token's metadata is slow to answer")
}

/// The same for one in `Runtime::failed`.
fn failed() -> Response {
    retry_after(FAILED_TTL.as_secs(), "a source of the token failed")
}

/// What is left of `SLOT_WAIT`.
fn slot_wait(entered: Instant) -> Duration {
    (entered + SLOT_WAIT).saturating_duration_since(Instant::now())
}

enum Outside {
    Found(String, Source),
    NotFound(Bytes),
    /// The remote legs or the fallback had their time and ran out of it:
    /// nobody has said that the token does not exist.
    Slow,
    /// The remote legs ended, and one of the sources failed. The answer when
    /// the cache holds no copy.
    Ended(Response),
    /// The same answer when the remote legs did not end, or were not asked.
    Failed(Response),
}

/// This node's own data when it holds no document of the token.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Own {
    /// It knows of no such token.
    Unknown,
    /// Not loaded: it does not say that there is none.
    Unloaded,
    /// The read failed.
    Failed,
}

/// The remote legs, unless the read of this node's own data failed, then the
/// fallback, in one of the process's slots.
async fn outside(state: &Shared, req: &NftRequest, own: Own, entered: Instant) -> Outside {
    let contract = state.opensea.contracts.of(&req.contract);
    let Some(_slot) = slots(&[&contract, &state.opensea.remote], slot_wait(entered)).await else {
        return Outside::Failed(busy());
    };
    let deadline = entered + ANSWER_WITHIN;
    let until = match state.settings.opensea.fallback {
        Some(_) => deadline - FALLBACK_SHARE,
        None => deadline,
    };
    // What the legs say, and whether they had the time to say it.
    let (miss, in_full) = if own == Own::Failed {
        (Miss::Failed, false)
    } else {
        let left = until.saturating_duration_since(Instant::now());
        match timeout(left, remote(state, req)).await {
            Ok(Ok(r)) => return Outside::Found(r.document, r.source),
            Ok(Err(miss)) if own == Own::Unloaded => (miss.max(Miss::Failed), true),
            Ok(Err(miss)) => (miss, true),
            Err(_) => (Miss::Slow, left >= LEGS_IN_FULL),
        }
    };
    let fallback = timeout_at(deadline, fallback(state, req)).await;
    match fallback.unwrap_or(FallbackOutcome::TimedOut) {
        FallbackOutcome::Found(document) => Outside::Found(document, Source::Fallback),
        FallbackOutcome::NotFound(body) if miss == Miss::Absent => {
            Outside::NotFound(match serde_json::from_slice::<Value>(&body) {
                Ok(_) => body,
                Err(_) => Bytes::from(json!({ "errors": ["NFT not found"] }).to_string()),
            })
        }
        _ if in_full && miss == Miss::Slow => Outside::Slow,
        FallbackOutcome::TimedOut if in_full => Outside::Slow,
        FallbackOutcome::Failed(status) if in_full => {
            Outside::Ended(errors(status, "the OpenSea fallback failed"))
        }
        FallbackOutcome::Failed(status) => {
            Outside::Failed(errors(status, "the OpenSea fallback failed"))
        }
        FallbackOutcome::Disabled if own == Own::Failed => {
            Outside::Failed(errors(StatusCode::INTERNAL_SERVER_ERROR, "resolver error"))
        }
        FallbackOutcome::Disabled if miss == Miss::Absent => {
            Outside::Failed(errors(StatusCode::NOT_FOUND, "NFT not found"))
        }
        // A source failed or had too little time: the token may exist.
        _ if in_full => Outside::Ended(failed()),
        _ => Outside::Failed(busy()),
    }
}

/// The cache, this node's own data, then what is outside it, one request per
/// key at a time; the stale copy when that fails or takes past
/// `ANSWER_WITHIN`. `network` is the `source_key` of the client when its address
/// is known; `now` is the request clock.
pub async fn answer(
    state: &Shared,
    req: &NftRequest,
    network: Option<&str>,
    now: NaiveDateTime,
) -> Response {
    let entered = Instant::now();
    let deadline = entered + ANSWER_WITHIN;
    let fresh_after = now - chrono::Duration::from_std(FRESH_FOR).unwrap_or(chrono::Duration::MAX);
    let cached = match timeout_at(deadline, read_cache(&state.pool, req)).await {
        Ok(Ok(c)) => c,
        Ok(Err(e)) => {
            tracing::warn!(error = %e, "reading explore.opensea_nft");
            None
        }
        Err(_) => return busy(),
    };
    if let Some(c) = &cached
        && c.resolved_at >= fresh_after
    {
        return json_response(StatusCode::OK, c.document.clone());
    }
    let key = req.key();
    if let Some(body) = state.opensea.misses.get_fresh(&key) {
        return json_response(StatusCode::NOT_FOUND, body);
    }
    let held_off = || match state.opensea.slow.get_fresh(&key) {
        Some(()) => Some(slow()),
        None => state.opensea.failed.get_fresh(&key).map(|()| failed()),
    };
    let stored_or = |otherwise: Response| match &cached {
        Some(c) => json_response(StatusCode::OK, c.document.clone()),
        None => otherwise,
    };
    let Ok(own) = timeout_at(deadline, local(state, req)).await else {
        return stored_or(busy());
    };
    let own = match own {
        Ok(Local::Found(found)) => {
            let own = resolved(req, *found, Source::Local);
            if !own.cacheable {
                // A stored answer, even stale, was built from every fact.
                return (
                    [(header::CACHE_CONTROL, "no-store")],
                    stored_or(json_response(StatusCode::OK, own.document)),
                )
                    .into_response();
            }
            store(state, req, network, &own.document, own.source).await;
            return json_response(StatusCode::OK, own.document);
        }
        Ok(Local::Absent) => return errors(StatusCode::NOT_FOUND, "NFT not found"),
        Ok(Local::Unknown) => Own::Unknown,
        Ok(Local::Unloaded) => Own::Unloaded,
        Err(e) => {
            tracing::warn!(error = %format!("{e:#}"), key = %key, "the OpenSea resolver failed");
            if cached.is_some() {
                return stored_or(busy());
            }
            Own::Failed
        }
    };
    if let Some(wait) = held_off() {
        return stored_or(wait);
    }
    // Before the key, which requests of other networks may wait for.
    let shares: Vec<Arc<Semaphore>> = network.map_or_else(Vec::new, |network| {
        let block = state.opensea.blocks.of(&network_key(network));
        vec![state.opensea.networks.of(network), block]
    });
    let shares: Vec<&Semaphore> = shares.iter().map(|share| &**share).collect();
    let Some(_shares) = slots(&shares, slot_wait(entered)).await else {
        return stored_or(busy());
    };
    let lock = state.opensea.locks.claim(&key);
    let Ok(_guard) = timeout_at(deadline, lock.lock()).await else {
        return stored_or(busy());
    };
    // The request that held the key may have answered this one.
    match timeout_at(deadline, read_cache(&state.pool, req)).await {
        Ok(Ok(Some(c))) if c.resolved_at >= fresh_after => {
            return json_response(StatusCode::OK, c.document);
        }
        Ok(_) => {}
        Err(_) => return stored_or(busy()),
    }
    if let Some(body) = state.opensea.misses.get_fresh(&key) {
        return json_response(StatusCode::NOT_FOUND, body);
    }
    if let Some(wait) = held_off() {
        return stored_or(wait);
    }
    match outside(state, req, own, entered).await {
        Outside::Found(document, source) => {
            store(state, req, network, &document, source).await;
            json_response(StatusCode::OK, document)
        }
        Outside::NotFound(body) => {
            state.opensea.misses.insert(key.clone(), body.clone());
            json_response(StatusCode::NOT_FOUND, body)
        }
        Outside::Slow => {
            state.opensea.slow.insert(key.clone(), ());
            stored_or(slow())
        }
        Outside::Ended(otherwise) => {
            state.opensea.failed.insert(key.clone(), ());
            stored_or(otherwise)
        }
        Outside::Failed(otherwise) => stored_or(otherwise),
    }
}

async fn get_nft(
    State(state): State<Shared>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Path((chain, contract, id)): Path<(String, String, String)>,
) -> Response {
    let Some(req) = NftRequest::parse(&chain, &contract, &id) else {
        return errors(StatusCode::NOT_FOUND, "unknown route");
    };
    let peer = peer.map(|Extension(ConnectInfo(peer))| peer);
    // A private address that a proxy forwards names no one client.
    let network = distinct_client_ip(&headers, peer, &state.settings.trusted_proxy_cidrs)
        .filter(|ip| !ip.parse::<IpAddr>().is_ok_and(is_internal))
        .map(|ip| source_key(&ip));
    answer(
        &state,
        &req,
        network.as_deref(),
        chrono::Utc::now().naive_utc(),
    )
    .await
}

async fn health() -> Response {
    json_response(StatusCode::OK, json!({ "ok": true }).to_string())
}

async fn unknown_route() -> Response {
    errors(StatusCode::NOT_FOUND, "unknown route")
}

/// The vhost's routes; mounted under `/opensea`.
pub fn routes() -> Router<Shared> {
    Router::new()
        .route(
            "/api/v2/chain/{chain}/contract/{contract}/nfts/{id}",
            get(get_nft),
        )
        .route("/health", get(health))
        .fallback(erase(unknown_route))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_route_accepts_what_the_old_regex_did() {
        let ok = NftRequest::parse("matic", "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01", "007")
            .unwrap();
        assert_eq!(
            (ok.chain.as_str(), ok.contract.as_str(), ok.id.as_str()),
            ("matic", "0xabcdef0123456789abcdef0123456789abcdef01", "7"),
            "one spelling of an id"
        );
        assert!(
            NftRequest::parse("polygon", "0x06012c8cf97bead5deae237070f9587f8e7a266d", "1")
                .is_some()
        );
        for (c, a, i) in [
            ("bsc", "0x06012c8cf97bead5deae237070f9587f8e7a266d", "1"),
            ("ethereum", "06012c8cf97bead5deae237070f9587f8e7a266d", "1"),
            ("ethereum", "0x06012c8cf97bead5deae237070f9587f8e7a266", "1"),
            (
                "ethereum",
                "0x06012c8cf97bead5deae237070f9587f8e7a266g",
                "1",
            ),
            (
                "ethereum",
                "0x06012c8cf97bead5deae237070f9587f8e7a266d",
                "1a",
            ),
            ("ethereum", "0x06012c8cf97bead5deae237070f9587f8e7a266d", ""),
            (
                "ethereum",
                "0x06012c8cf97bead5deae237070f9587f8e7a266d",
                &"9".repeat(78),
            ),
        ] {
            assert!(NftRequest::parse(c, a, i).is_none(), "{c} {a} {i}");
        }
    }

    #[test]
    fn uris_become_http_the_way_the_script_did() {
        let g = "https://gw.example/ipfs/";
        let s = |v: &str| Value::String(v.to_string());
        assert_eq!(
            to_http(Some(&s("ipfs://Qmabc/1.json")), g),
            s("https://gw.example/ipfs/Qmabc/1.json")
        );
        assert_eq!(
            to_http(Some(&s("ipfs://ipfs/Qmabc")), g),
            s("https://gw.example/ipfs/Qmabc")
        );
        assert_eq!(
            to_http(Some(&s("ar://tx123")), g),
            s("https://arweave.net/tx123")
        );
        assert_eq!(
            to_http(Some(&s("https://x.example/a.png")), g),
            s("https://x.example/a.png")
        );
        assert_eq!(
            to_http(Some(&s("data:image/png;base64,AAA")), g),
            s("data:image/png;base64,AAA")
        );
        assert_eq!(to_http(Some(&s("ftp://x")), g), Value::Null);
        assert_eq!(to_http(Some(&s("")), g), Value::Null);
        assert_eq!(to_http(Some(&json!(5)), g), Value::Null);
        assert_eq!(to_http(None, g), Value::Null);
        // No gateway configured (island): an ipfs:// URI stays unresolved.
        assert_eq!(to_http(Some(&s("ipfs://bafy/1.json")), ""), Value::Null);
    }

    #[test]
    fn abi_strings_decode_like_decode_abi_string() {
        let word = |s: &str| format!("{:0<64}", hex::encode(s));
        let encoded = format!("0x{:064x}{:064x}{}", 32, 5, word("hello"));
        assert_eq!(decode_abi_string(Some(&encoded)).as_deref(), Some("hello"));
        let empty = format!("0x{:064x}{:064x}", 32, 0);
        assert_eq!(decode_abi_string(Some(&empty)), None);
        assert_eq!(decode_abi_string(Some("0x1234")), None);
        assert_eq!(decode_abi_string(Some("0xzz")), None);
        assert_eq!(decode_abi_string(None), None);
        let overlong = format!("0x{:064x}{:064x}{}", 32, 1000, word("abc"));
        assert!(
            decode_abi_string(Some(&overlong))
                .unwrap()
                .starts_with("abc"),
            "a length past the data is clamped"
        );
    }

    #[test]
    fn ids_pad_to_one_word_and_data_urls_decode() {
        assert_eq!(id_hex("255").unwrap(), format!("{:0>64}", "ff"));
        assert_eq!(id_hex(&"9".repeat(78)), None, "past a uint256");
        assert_eq!(
            decode_data_url("data:application/json;base64,eyJhIjoxfQ==").unwrap(),
            br#"{"a":1}"#
        );
        assert_eq!(
            decode_data_url("data:application/json;utf8,%7B%22a%22%3A1%7D").unwrap(),
            br#"{"a":1}"#
        );
        assert_eq!(decode_data_url("data:text/plain"), None);
    }

    #[test]
    fn the_envelope_keeps_the_script_field_order_and_nulls() {
        let req = NftRequest::parse(
            "ethereum",
            "0x06012C8cf97bead5deae237070f9587f8e7a266d",
            "42",
        )
        .unwrap();
        let doc = render(
            &req,
            Found {
                name: json!("Kitty"),
                image: json!("https://img"),
                standard: "erc721",
                ..Found::default()
            },
        );
        let v: Value = serde_json::from_str(&doc).unwrap();
        assert_eq!(v["nft"]["identifier"], "42");
        assert_eq!(
            v["nft"]["contract"],
            "0x06012c8cf97bead5deae237070f9587f8e7a266d"
        );
        assert_eq!(v["nft"]["display_image_url"], "https://img");
        assert_eq!(v["nft"]["description"], Value::Null);
        assert_eq!(
            v["nft"]["opensea_url"],
            "https://opensea.io/assets/ethereum/0x06012c8cf97bead5deae237070f9587f8e7a266d/42"
        );
        assert_eq!(v["nft"]["traits"], json!([]));
        let keys: Vec<&str> = doc
            .split("\":")
            .filter_map(|p| p.rsplit('"').next())
            .collect();
        let order = [
            "identifier",
            "collection",
            "contract",
            "token_standard",
            "name",
            "description",
            "image_url",
            "display_image_url",
        ];
        let positions: Vec<usize> = order
            .iter()
            .map(|k| keys.iter().position(|x| x == k).unwrap())
            .collect();
        assert!(positions.windows(2).all(|w| w[0] < w[1]), "{doc}");
    }

    /// No upstream, a blank one (an island's) or a private one reads no
    /// chain: the old fallback to decentraland.org's RPC reached out from a
    /// node configured to reach nothing.
    #[test]
    fn an_unset_blank_or_private_rpc_upstream_reads_no_chain() {
        assert_eq!(Settings::pick_rpc(None, "RPC_UPSTREAM_MAINNET"), "");
        assert_eq!(Settings::pick_rpc(Some("  "), "RPC_UPSTREAM_MAINNET"), "");
        assert_eq!(
            Settings::pick_rpc(Some("http://10.0.0.5:8545"), "RPC_UPSTREAM_MAINNET"),
            ""
        );
        assert_eq!(
            Settings::pick_rpc(Some("https://eth.example.org/KEY"), "RPC_UPSTREAM_MAINNET"),
            "https://eth.example.org/KEY"
        );
    }

    #[tokio::test]
    async fn local_estate_reads_description_from_the_grid_and_maps_empty_to_null() {
        let state = crate::api::tests_support::state_without_db().await;
        let tile: crate::api::map::tiles::Tile = serde_json::from_value(json!({
            "id": "1,1", "x": 1, "y": 1, "type": "owned", "top": false, "left": false,
            "topLeft": false, "updatedAt": 0, "estateId": "500", "name": "Kept"
        }))
        .unwrap();
        let tiles: std::collections::HashMap<String, crate::api::map::tiles::Tile> =
            [("1,1".to_string(), tile)].into();
        let documents = crate::api::map::build::EstateDocuments {
            names: [("500".into(), "Estate name".into())].into(),
            descriptions: [("500".into(), "Estate description".into())].into(),
        };
        state
            .map
            .set(crate::api::map::Grid::from_tiles_with_estates(
                tiles.clone(),
                documents,
                1,
                chrono::Utc::now().naive_utc(),
            ));
        let req =
            NftRequest::parse("ethereum", &state.settings.estate_contract_address, "500").unwrap();
        let Local::Found(found) = local(&state, &req).await.unwrap() else {
            panic!("the grid holds the Estate");
        };
        assert_eq!(found.name, json!("Estate name"));
        assert_eq!(found.description, json!("Estate description"));
        assert!(!found.provisional);

        state.map.set(crate::api::map::Grid::from_tiles(
            tiles,
            2,
            chrono::Utc::now().naive_utc(),
        ));
        let Local::Found(found) = local(&state, &req).await.unwrap() else {
            panic!("the grid holds the Estate");
        };
        assert_eq!(found.description, Value::Null);
        assert!(found.provisional);
    }
}
