//! The explorer's backpack: `/lambdas/explorer/{address}/{wearables,emotes}`
//! and the same at `/explorer/{address}/...`. Three legs, merged, filtered,
//! sorted (UCA order, rarest or newest first) and paged in Rust exactly as
//! the old handler did: the base wearables (content entities), the owner's
//! on-chain copies (the `nft` index, `owned_items`; the item type from the
//! `items` mirror, the definitions from the content entities) and the third-party
//! wearables (`third_party`). Until the index is published and recent and
//! the items mirror has completed a pass, a read with the on-chain leg
//! answers the unavailable envelope (`nft-index`), as the other ownership
//! lambdas do.

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use axum::Json;
use axum::extract::{Path, Request, State};
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};
use sqlx::Row;

use crate::content::queries::{active_entity_docs_by_pointers, retain_non_denylisted};
use crate::shared::cache::{TtlMap, json_bytes};
use crate::shared::query_params::{
    JsPagination, MAX_PAGE_SIZE as SHARED_MAX_PAGE_SIZE, parse_pagination_js, parse_query_string,
    qs_get_array, qs_get_string,
};

use super::definitions::{
    default_sort_direction, locale_cmp, rarity_rank, validate_rarity, validate_sort,
};
use super::lambdas_catalog::cached_base_wearables;
use super::third_party::{
    FetchFailure, OnFailure, TpwElement, fetch_all_third_party_wearables, resolve_provider,
};
use super::{MarketplaceState, SharedState, bad_request};

const EXPLORER_CACHE_TTL: Duration = Duration::from_secs(30);
const EXPLORER_CACHE_MAX_ENTRIES: usize = 50_000;
/// The heap the backpacks may hold (`DATABASE.md`, "Response memo bounds").
const EXPLORER_CACHE_BYTES: usize = 256 << 20;

/// `(address, collection types, category, filters, publications)`: the
/// publications of the nft index the on-chain leg was read under (none without
/// that leg), so a page of another publication is never served.
pub type ExplorerKey = (
    String,
    String,
    &'static str,
    String,
    super::owned_items::Publications,
);

/// Every order [`validate_sort`] accepts.
const ORDERS: [(&str, &str); 6] = [
    ("rarity", "ASC"),
    ("rarity", "DESC"),
    ("name", "ASC"),
    ("name", "DESC"),
    ("date", "ASC"),
    ("date", "DESC"),
];

/// One query's whole backpack. A page of it, in any order, trimmed or not, is
/// rendered for each answer.
pub struct BackpackItems {
    items: Vec<Arc<OwnedItem>>,
    /// The positions of `items` in each of [`ORDERS`], sorted when first asked.
    orders: [OnceLock<Vec<u32>>; ORDERS.len()],
}

pub type Backpack = Arc<BackpackItems>;

impl BackpackItems {
    fn new(items: Vec<Arc<OwnedItem>>) -> Self {
        Self {
            items,
            orders: Default::default(),
        }
    }

    fn in_order(&self, sort: &str, direction: &str) -> impl ExactSizeIterator<Item = &OwnedItem> {
        let order = ORDERS.iter().position(|order| *order == (sort, direction));
        let positions = self.orders[order.unwrap_or_default()]
            .get_or_init(|| sorted_positions(&self.items, sort, direction));
        positions.iter().map(|&at| &*self.items[at as usize])
    }
}

pub fn explorer_cache() -> TtlMap<ExplorerKey, Backpack> {
    TtlMap::bounded(EXPLORER_CACHE_TTL, EXPLORER_CACHE_MAX_ENTRIES)
        .max_bytes(EXPLORER_CACHE_BYTES, backpack_bytes)
}

/// The heap one entry holds, with every order sorted. A base wearable is the
/// copy every entry shares, so it weighs the pointer to it.
fn backpack_bytes((address, types, _, filters, _): &ExplorerKey, backpack: &Backpack) -> usize {
    let key = [address, types, filters];
    let items = &backpack.items;
    let own = items.iter().filter(|item| !item.is_base);
    2 * key.map(String::capacity).iter().sum::<usize>()
        + size_of::<BackpackItems>()
        + items.capacity() * size_of::<Arc<OwnedItem>>()
        + items.len() * ORDERS.len() * size_of::<u32>()
        + own.map(|item| item.bytes()).sum::<usize>()
}

const MAX_PAGE_SIZE: i64 = SHARED_MAX_PAGE_SIZE as i64;
const VALID_COLLECTION_TYPES: [&str; 3] = ["base-wearable", "on-chain", "third-party"];

struct ExplorerQuery {
    pagination: JsPagination,
    name: Option<String>,
    categories: Vec<String>,
    rarity: Option<String>,
    sort: String,
    direction: String,
    collection_types: Vec<String>,
    trimmed: bool,
    include_amount: bool,
    /// `isSmartWearable=true|1` (wearables only).
    is_smart_wearable: bool,
    /// `network=ETHEREUM|MATIC` (wearables only); any other value is ignored.
    network: Option<&'static str>,
    /// Absent selects all providers. An explicit filter can resolve to none.
    providers: Option<Vec<String>>,
}

/// Validated in lamb2's order (decentraland/lamb2:src/controllers/handlers/explorer-handler.ts:174-195):
/// `pageSize`, then `rarity` (`createFilters`), then the sort, then
/// `collectionType`. An empty `name` or `rarity` filters nothing, as a
/// falsy value does there.
fn parse_query(
    query: Option<&str>,
    valid_collection_types: &[&str],
) -> Result<ExplorerQuery, Box<Response>> {
    let params = parse_query_string(query.unwrap_or(""));
    let get_first = |key: &str| -> Option<String> { qs_get_string(&params, key) };
    let pagination =
        parse_pagination_js(&params, MAX_PAGE_SIZE).map_err(|e| Box::new(bad_request(&e)))?;
    let name = get_first("name")
        .map(|n| n.to_lowercase())
        .filter(|n| !n.is_empty());
    let categories: Vec<String> = qs_get_array(&params, "category")
        .iter()
        .map(|v| v.to_lowercase())
        .collect();
    let rarity = get_first("rarity")
        .map(|r| r.to_lowercase())
        .filter(|r| !r.is_empty());
    if let Some(r) = &rarity {
        validate_rarity(r).map_err(|e| Box::new(bad_request(&e)))?;
    }
    let sort = get_first("orderBy")
        .map(|s| s.to_lowercase())
        .unwrap_or_else(|| "rarity".to_string());
    let direction = match get_first("direction") {
        Some(d) => d.to_uppercase(),
        None => default_sort_direction(&sort).to_string(),
    };
    validate_sort(&sort, &direction).map_err(|e| Box::new(bad_request(&e)))?;
    let collection_types: Vec<String> = qs_get_array(&params, "collectionType");
    if collection_types
        .iter()
        .any(|t| !valid_collection_types.contains(&t.as_str()))
    {
        return Err(Box::new(bad_request(&format!(
            "Invalid collection type. Valid types are: {}.",
            valid_collection_types.join(", ")
        ))));
    }
    let third_party_collection_ids = qs_get_array(&params, "thirdPartyCollectionId");
    let flag = |key: &str| matches!(get_first(key).as_deref(), Some("true") | Some("1"));
    let network = match get_first("network").as_deref() {
        Some("ETHEREUM") => Some("ETHEREUM"),
        Some("MATIC") => Some("MATIC"),
        _ => None,
    };
    Ok(ExplorerQuery {
        pagination,
        name,
        categories,
        rarity,
        sort,
        direction,
        collection_types,
        trimmed: flag("trimmed"),
        include_amount: flag("includeAmount"),
        is_smart_wearable: flag("isSmartWearable"),
        network,
        providers: third_party_providers(&third_party_collection_ids),
    })
}

impl ExplorerQuery {
    /// The on-chain item types the wearable filters keep, as the old
    /// lambdas asked the marketplace API or the subgraph
    /// (`marketplace-api-fetcher.ts`, `graph-pagination.ts`); `None` keeps
    /// every type. Either filter also drops the base and third-party legs.
    fn item_types(&self) -> Option<&'static [&'static str]> {
        if self.is_smart_wearable {
            Some(&["smart_wearable_v1"])
        } else {
            match self.network {
                Some("ETHEREUM") => Some(&["wearable_v1"]),
                Some("MATIC") => Some(&["wearable_v2", "smart_wearable_v1"]),
                _ => None,
            }
        }
    }
}

#[derive(Debug)]
pub struct OwnedItem {
    pub(super) urn: String,
    individual_data: Vec<Value>,
    rarity: String,
    item_type: Option<String>,
    amount: i64,
    pub(super) name: String,
    pub(super) category: String,
    min_transferred_at: f64,
    max_transferred_at: f64,
    pub(super) entity: Value,
    is_base: bool,
    is_third_party: bool,
}

impl OwnedItem {
    /// A base wearable, which every account has.
    pub(super) fn base(urn: String, name: String, category: String, entity: Value) -> Self {
        Self {
            individual_data: vec![json!({ "id": urn })],
            urn,
            rarity: String::new(),
            item_type: None,
            amount: 1,
            name,
            category,
            min_transferred_at: 0.0,
            max_transferred_at: 0.0,
            entity,
            is_base: true,
            is_third_party: false,
        }
    }

    fn bytes(&self) -> usize {
        let texts = [&self.urn, &self.rarity, &self.name, &self.category];
        let copies = self.individual_data.capacity() * size_of::<Value>();
        size_of::<Self>()
            + texts.map(String::capacity).iter().sum::<usize>()
            + self.item_type.as_ref().map_or(0, String::capacity)
            + copies
            + self.individual_data.iter().map(json_bytes).sum::<usize>()
            + json_bytes(&self.entity)
    }

    /// lamb2's `hasDate`: both transfer times present and non-zero
    /// (decentraland/lamb2:src/logic/sorting.ts:58-60).
    fn has_date(&self) -> bool {
        self.max_transferred_at != 0.0 && self.min_transferred_at != 0.0
    }
}

/// One owned copy: `(urn, token id, transferred at (seconds), rarity, price,
/// item type, item category)`.
type CopyRow = (
    String,
    String,
    i64,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
);

/// The owner's copies of `category` (the `nft` index), newest first,
/// grouped by URN in first-seen order.
async fn fetch_owned_items(
    state: &MarketplaceState,
    copies: &[super::owned_items::OwnedCopy],
    category: &str,
) -> Result<Vec<OwnedItem>, String> {
    let mut rows: Vec<CopyRow> = copies
        .iter()
        .map(|c| {
            (
                c.urn.clone(),
                c.token_id.clone(),
                c.transferred_at,
                Some(c.rarity.clone()).filter(|r| !r.is_empty()),
                Some(c.price.clone()),
                Some(c.item_type.clone()).filter(|t| !t.is_empty()),
                Some(c.category.clone()).filter(|t| !t.is_empty()),
            )
        })
        .collect();
    rows.sort_by_key(|row| std::cmp::Reverse(row.2));
    if rows.is_empty() {
        return Ok(Vec::new());
    }

    let mut grouped: HashMap<String, OwnedItem> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    for (urn, token_id, transferred_at, rarity, price, item_type, category) in rows {
        #[allow(
            clippy::cast_precision_loss,
            reason = "a millisecond timestamp, far below 2^53"
        )]
        let transferred_num = transferred_at as f64;
        let individual = json!({
            "id": format!("{urn}:{token_id}"),
            "tokenId": token_id,
            "transferredAt": transferred_at.to_string(),
            "price": price.unwrap_or_default(),
        });
        match grouped.get_mut(&urn) {
            Some(existing) => {
                existing.individual_data.push(individual);
                existing.amount += 1;
                existing.min_transferred_at = existing.min_transferred_at.min(transferred_num);
                existing.max_transferred_at = existing.max_transferred_at.max(transferred_num);
                if existing.rarity.is_empty()
                    && let Some(r) = rarity
                {
                    existing.rarity = r;
                }
                if existing.item_type.is_none() {
                    existing.item_type = item_type;
                }
                if existing.category.is_empty()
                    && let Some(c) = category
                {
                    existing.category = c;
                }
            }
            None => {
                order.push(urn.clone());
                grouped.insert(
                    urn.clone(),
                    OwnedItem {
                        urn: urn.clone(),
                        individual_data: vec![individual],
                        rarity: rarity.unwrap_or_default(),
                        item_type,
                        amount: 1,
                        name: String::new(),
                        category: category.unwrap_or_default(),
                        min_transferred_at: transferred_num,
                        max_transferred_at: transferred_num,
                        entity: Value::Null,
                        is_base: false,
                        is_third_party: false,
                    },
                );
            }
        }
    }

    let pointers: Vec<String> = order.iter().map(|u| u.to_lowercase()).collect();
    let (docs, types) = tokio::join!(
        active_entity_docs_by_pointers(&state.pool, &pointers),
        item_types(state, &order)
    );
    let mut docs = docs.map_err(|e| format!("entities: {e}"))?;
    retain_non_denylisted(&mut docs, &state.denylist);
    let mut entity_by_pointer: HashMap<String, Value> = HashMap::new();
    for entity in docs.iter().filter_map(|d| d.to_value()) {
        if let Some(ptrs) = entity.get("pointers").and_then(|p| p.as_array()) {
            for ptr in ptrs.iter().filter_map(Value::as_str) {
                entity_by_pointer
                    .entry(ptr.to_lowercase())
                    .or_insert_with(|| entity.clone());
            }
        }
    }
    let mut items: Vec<OwnedItem> = Vec::new();
    for urn in order {
        let Some(mut item) = grouped.remove(&urn) else {
            continue;
        };
        let Some(entity) = entity_by_pointer.get(&urn.to_lowercase()) else {
            continue;
        };
        // The category is the source item's, as lamb2 spreads the fetched
        // element (a v0 emote's entity has none); the entity's when the
        // subgraph has none.
        let (name, cat) = extract_name_category(entity, category);
        item.name = name;
        if item.category.is_empty() {
            item.category = cat;
        }
        item.entity = entity.clone();
        if item.item_type.is_none() {
            item.item_type = types.get(&urn).filter(|t| !t.is_empty()).cloned();
        }
        items.push(item);
    }
    Ok(items)
}

/// The mirrored item type of each URN (`wearable_v2`, `smart_wearable_v1`, ...).
async fn item_types(state: &MarketplaceState, urns: &[String]) -> HashMap<String, String> {
    if urns.is_empty() {
        return HashMap::new();
    }
    sqlx::query("SELECT urn, item_type FROM shop.items WHERE urn = ANY($1)")
        .bind(urns)
        .fetch_all(&state.pool)
        .await
        .unwrap_or_default()
        .iter()
        .map(|r| (r.get("urn"), r.get("item_type")))
        .collect()
}

fn extract_name_category(entity: &Value, category: &str) -> (String, String) {
    let md = entity.get("metadata").cloned().unwrap_or(Value::Null);
    let mut name = md
        .get("name")
        .and_then(|n| n.as_str())
        .unwrap_or("")
        .to_string();
    if name.is_empty() {
        name = md
            .get("i18n")
            .and_then(|i| i.as_array())
            .and_then(|arr| arr.first())
            .and_then(|e| e.get("text"))
            .and_then(|t| t.as_str())
            .unwrap_or("")
            .to_string();
    }
    let cat = if category == "emote" {
        md.get("emoteDataADR74")
            .or_else(|| md.get("emoteDataV0"))
            .and_then(|d| d.get("category"))
            .and_then(|c| c.as_str())
            .unwrap_or("")
            .to_string()
    } else {
        md.get("data")
            .and_then(|d| d.get("category"))
            .and_then(|c| c.as_str())
            .unwrap_or("")
            .to_string()
    };
    (name, cat)
}

fn sorted_positions(items: &[Arc<OwnedItem>], sort: &str, direction: &str) -> Vec<u32> {
    let mut positions: Vec<u32> = (0..).take(items.len()).collect();
    let item = |at: &u32| &*items[*at as usize];
    positions.sort_by(|a, b| compare_items(item(a), item(b), sort, direction));
    positions
}

fn compare_items(a: &OwnedItem, b: &OwnedItem, sort: &str, direction: &str) -> Ordering {
    let by_urn = |a: &OwnedItem, b: &OwnedItem| locale_cmp(&a.urn, &b.urn);
    match (sort, direction) {
        ("rarity", dir) => {
            // lamb2's `rarestOptional`: any non-empty rarity is rated, an
            // unknown one ranking below `common`
            // (decentraland/lamb2:src/logic/sorting.ts:38-52).
            let cmp = match (!a.rarity.is_empty(), !b.rarity.is_empty()) {
                (true, true) => rarity_rank(&b.rarity)
                    .cmp(&rarity_rank(&a.rarity))
                    .then_with(|| by_urn(a, b)),
                (false, false) => by_urn(a, b),
                (true, false) => Ordering::Less,
                (false, true) => Ordering::Greater,
            };
            if dir == "ASC" { cmp.reverse() } else { cmp }
        }
        ("name", dir) => {
            let cmp = locale_cmp(&a.name, &b.name).then_with(|| by_urn(a, b));
            if dir == "DESC" { cmp.reverse() } else { cmp }
        }
        ("date", "DESC") => match (a.has_date(), b.has_date()) {
            (true, true) => b
                .max_transferred_at
                .partial_cmp(&a.max_transferred_at)
                .unwrap_or(Ordering::Equal)
                .then_with(|| by_urn(a, b)),
            (false, false) => by_urn(a, b),
            (true, false) => Ordering::Less,
            (false, true) => Ordering::Greater,
        },
        ("date", _) => match (a.has_date(), b.has_date()) {
            (true, true) => a
                .min_transferred_at
                .partial_cmp(&b.min_transferred_at)
                .unwrap_or(Ordering::Equal)
                .then_with(|| by_urn(b, a)),
            (false, false) => by_urn(a, b),
            (true, false) => Ordering::Greater,
            (false, true) => Ordering::Less,
        },
        _ => Ordering::Equal,
    }
}

fn passes_filters(item: &OwnedItem, q: &ExplorerQuery) -> bool {
    if let Some(rarity) = &q.rarity
        && (item.rarity.is_empty() || &item.rarity != rarity)
    {
        return false;
    }
    if let Some(name) = &q.name
        && (item.name.is_empty() || !item.name.to_lowercase().contains(name))
    {
        return false;
    }
    if !q.categories.is_empty()
        && (item.category.is_empty() || !q.categories.contains(&item.category))
    {
        return false;
    }
    true
}

fn item_to_value(item: &OwnedItem, include_item_type: bool) -> Value {
    let mut obj = serde_json::Map::new();
    if item.is_base {
        obj.insert("type".to_string(), json!("base-wearable"));
        obj.insert("urn".to_string(), json!(item.urn));
        obj.insert("name".to_string(), json!(item.name));
        obj.insert("category".to_string(), json!(item.category));
        obj.insert(
            "individualData".to_string(),
            Value::Array(item.individual_data.clone()),
        );
        obj.insert("amount".to_string(), json!(item.amount));
        obj.insert("entity".to_string(), item.entity.clone());
        return Value::Object(obj);
    }
    if item.is_third_party {
        obj.insert("type".to_string(), json!("third-party"));
        obj.insert("urn".to_string(), json!(item.urn));
        obj.insert(
            "individualData".to_string(),
            Value::Array(item.individual_data.clone()),
        );
        obj.insert("amount".to_string(), json!(item.amount));
        obj.insert("name".to_string(), json!(item.name));
        obj.insert("category".to_string(), json!(item.category));
        obj.insert("entity".to_string(), item.entity.clone());
        return Value::Object(obj);
    }
    obj.insert("type".to_string(), json!("on-chain"));
    obj.insert("urn".to_string(), json!(item.urn));
    obj.insert("amount".to_string(), json!(item.amount));
    obj.insert(
        "individualData".to_string(),
        Value::Array(item.individual_data.clone()),
    );
    obj.insert("name".to_string(), json!(item.name));
    obj.insert("rarity".to_string(), json!(item.rarity));
    // Left out when neither the subgraph nor the items mirror knows it, as
    // lamb2's `itemType: undefined` is.
    if include_item_type && let Some(item_type) = &item.item_type {
        obj.insert("itemType".to_string(), json!(item_type));
    }
    obj.insert("category".to_string(), json!(item.category));
    obj.insert("entity".to_string(), item.entity.clone());
    Value::Object(obj)
}

/// The `trimmed=true` element (`buildTrimmedWearableEntity`/
/// `buildTrimmedEmoteEntity` in decentraland/lamb2:src/logic/utils.ts): the
/// entity id, the thumbnail's hash, the copies and a few metadata fields,
/// each left out when the entity has none; `amount` only with
/// `includeAmount`.
fn item_to_trimmed_value(item: &OwnedItem, category: &str, include_amount: bool) -> Value {
    let entity = &item.entity;
    let md = entity.get("metadata");
    let thumbnail = md
        .and_then(|m| m.get("thumbnail"))
        .and_then(Value::as_str)
        .and_then(|file| {
            entity
                .get("content")
                .and_then(Value::as_array)?
                .iter()
                .find(|c| c.get("file").and_then(Value::as_str) == Some(file))?
                .get("hash")
                .cloned()
        });
    let (name, data) = if category == "emote" {
        (
            md.and_then(|m| m.get("name")).cloned(),
            md.and_then(|m| m.get("emoteDataADR74")),
        )
    } else {
        (Some(json!(item.name)), md.and_then(|m| m.get("data")))
    };
    let representations: Vec<Value> = data
        .and_then(|d| d.get("representations"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|rep| {
            let mut r = serde_json::Map::new();
            if let Some(shapes) = rep.get("bodyShapes") {
                r.insert("bodyShapes".to_string(), shapes.clone());
            }
            Value::Object(r)
        })
        .collect();
    let mut trimmed_data = serde_json::Map::new();
    if let Some(c) = data.and_then(|d| d.get("category")) {
        trimmed_data.insert("category".to_string(), c.clone());
    }
    trimmed_data.insert("representations".to_string(), Value::Array(representations));
    let mut metadata = serde_json::Map::new();
    if let Some(id) = md.and_then(|m| m.get("id")) {
        metadata.insert("id".to_string(), id.clone());
    }
    if let Some(name) = name {
        metadata.insert("name".to_string(), name);
    }
    if let Some(rarity) = md.and_then(|m| m.get("rarity")) {
        metadata.insert("rarity".to_string(), rarity.clone());
    }
    if category != "emote" {
        metadata.insert(
            "isSmart".to_string(),
            json!(item.item_type.as_deref() == Some("smart_wearable_v1")),
        );
    }
    metadata.insert("data".to_string(), Value::Object(trimmed_data));
    let mut trimmed = serde_json::Map::new();
    if let Some(id) = entity.get("id") {
        trimmed.insert("id".to_string(), id.clone());
    }
    if let Some(hash) = thumbnail {
        trimmed.insert("thumbnail".to_string(), hash);
    }
    trimmed.insert(
        "individualData".to_string(),
        Value::Array(item.individual_data.clone()),
    );
    trimmed.insert("metadata".to_string(), Value::Object(metadata));
    let mut obj = serde_json::Map::new();
    obj.insert("entity".to_string(), Value::Object(trimmed));
    if include_amount {
        obj.insert("amount".to_string(), json!(item.individual_data.len()));
    }
    Value::Object(obj)
}

async fn fetch_base_items(state: &MarketplaceState) -> Result<Vec<Arc<OwnedItem>>, FetchFailure> {
    let base = cached_base_wearables(state)
        .await
        .map_err(|()| FetchFailure::Fetch("base wearables lookup failed".to_owned()))?;
    Ok(base.iter().map(|wearable| wearable.item.clone()).collect())
}

fn third_party_item(e: TpwElement) -> OwnedItem {
    OwnedItem {
        amount: crate::market::casts::len_i64(e.individual_data.len()),
        individual_data: e.individual_data,
        urn: e.urn,
        rarity: String::new(),
        item_type: None,
        name: e.name,
        category: e.category,
        min_transferred_at: 0.0,
        max_transferred_at: 0.0,
        entity: e.entity,
        is_base: false,
        is_third_party: true,
    }
}

/// The provider names `thirdPartyCollectionId` selects, each once, in
/// first-seen order. As in decentraland/lamb2's explorer handler
/// (explorer-handler.ts:106-143), each value is cut to its first five parts
/// and kept when it names a provider
/// (`urn:decentraland:<network>:collections-thirdparty:<name>`). lamb2
/// deduplicates the values as strings only, so two distinct values naming
/// one provider list its wearables twice and the response grows with the
/// number of values; here a provider is listed once, which keeps the
/// uncapped value list from multiplying the answer.
fn third_party_providers(collection_ids: &[String]) -> Option<Vec<String>> {
    if collection_ids.is_empty() {
        return None;
    }
    let mut seen = HashSet::new();
    Some(
        collection_ids
            .iter()
            .filter_map(|id| resolve_provider(id).ok())
            .filter(|provider| seen.insert(provider.clone()))
            .collect(),
    )
}

/// The third-party leg: every provider's wearables, or with
/// `thirdPartyCollectionId` only the providers it names
/// ([`third_party_providers`]); a name no approved provider has is
/// `Third Party not found`.
///
/// A node with the registry index off holds no third-party leg to read, so
/// an unnamed leg is empty and the backpack keeps its base and on-chain
/// items; `thirdPartyCollectionId` asks for that leg alone and answers the
/// index's own 503, as the dedicated third-party routes do.
async fn fetch_third_party_items(
    state: &MarketplaceState,
    owner: &str,
    providers: Option<&[String]>,
    on_failure: OnFailure,
) -> Result<Vec<OwnedItem>, FetchFailure> {
    let Some(providers) = providers else {
        let found = match fetch_all_third_party_wearables(state, owner, None, on_failure).await {
            Ok(found) => found,
            Err(FetchFailure::RegistryDisabled) => return Ok(Vec::new()),
            Err(failure) => return Err(failure),
        };
        return Ok(found.into_iter().map(third_party_item).collect());
    };
    let mut items = Vec::new();
    for provider in providers {
        let found =
            fetch_all_third_party_wearables(state, owner, Some(provider), on_failure).await?;
        items.extend(found.into_iter().map(third_party_item));
    }
    Ok(items)
}

async fn explorer_items(
    state: &MarketplaceState,
    addr: &str,
    query: Option<&str>,
    category: &'static str,
    valid_collection_types: &[&'static str],
) -> Response {
    let q = match parse_query(query, valid_collection_types) {
        Ok(q) => q,
        Err(resp) => return *resp,
    };
    // lamb2 takes any `:address`; one that is not an Ethereum address owns
    // nothing, so the on-chain leg asks no reader and is empty (the
    // third-party leg answers the same, `fetch_all_third_party_wearables`).
    let owner_valid = super::is_valid_eth_address(&addr.to_lowercase());
    let on_chain_allowed =
        q.collection_types.is_empty() || q.collection_types.iter().any(|t| t == "on-chain");
    let addr_lc = addr.to_lowercase();
    // The on-chain leg's copies, read on the gate's own snapshot (memoized
    // per owner), before the page cache: the gate holds on every request.
    let mut publications = super::owned_items::Publications::default();
    let copies = if owner_valid && on_chain_allowed {
        let gate = match super::owned_items::require_inventory(
            state,
            category,
            super::lambdas_internal_error,
        )
        .await
        {
            Ok(gate) => gate,
            Err(envelope) => return envelope,
        };
        publications = gate.publications();
        match super::owned_items::owned_copies(state, gate, &addr_lc, category).await {
            Ok(copies) => Some(copies),
            Err(e) => {
                let e = FetchFailure::Fetch(e.to_string());
                tracing::warn!(error = ?e, address = %addr_lc, category, "explorer backpack reader failed");
                return e.response(&addr_lc);
            }
        }
    } else {
        None
    };
    let mut ct_sorted = q.collection_types.clone();
    ct_sorted.sort();
    let mut cats_sorted = q.categories.clone();
    cats_sorted.sort();
    // As JSON, so that each way of filtering has its own entry: an empty category matches nothing,
    // and one with a comma is not two.
    let providers = q.providers.as_ref().map(|providers| {
        let mut names: Vec<_> = providers.iter().collect();
        names.sort_unstable();
        names
    });
    let filter_key = json!([
        q.name,
        cats_sorted,
        q.rarity,
        q.is_smart_wearable,
        q.network,
        providers
    ])
    .to_string();
    let cache_key: ExplorerKey = (
        addr_lc.clone(),
        ct_sorted.join(","),
        category,
        filter_key,
        publications,
    );
    let (pagination, trimmed, include_amount) = (q.pagination, q.trimmed, q.include_amount);
    let (sort, direction) = (q.sort.clone(), q.direction.clone());
    let valid: Vec<&'static str> = valid_collection_types.to_vec();
    let compute =
        || compute_explorer_items(state, &addr_lc, copies.as_deref(), q, category, &valid);
    let backpack = state.explorer_cache.get_or_fetch_shared(cache_key, compute);
    match backpack.await {
        Ok(backpack) => {
            let items = backpack.in_order(&sort, &direction);
            let total = crate::market::casts::len_i64(items.len());
            let (start, end) = pagination.slice_range(items.len());
            let page: Vec<Value> = items
                .skip(start)
                .take(end - start)
                .map(|item| {
                    if trimmed {
                        item_to_trimmed_value(item, category, include_amount)
                    } else {
                        item_to_value(item, category == "wearable")
                    }
                })
                .collect();
            Json(json!({ "elements": page, "totalAmount": total, "pageNum": pagination.page_num, "pageSize": pagination.page_size })).into_response()
        }
        Err(e) => {
            tracing::warn!(error = ?e, address = %addr_lc, category, "explorer backpack reader failed");
            e.response(&addr_lc)
        }
    }
}

async fn compute_explorer_items(
    state: &MarketplaceState,
    addr: &str,
    copies: Option<&Vec<super::owned_items::OwnedCopy>>,
    q: ExplorerQuery,
    category: &'static str,
    valid_collection_types: &[&'static str],
) -> Result<Backpack, FetchFailure> {
    let item_types = if category == "wearable" {
        q.item_types()
    } else {
        None
    };
    let base_allowed = item_types.is_none()
        && valid_collection_types.contains(&"base-wearable")
        && (q.collection_types.is_empty()
            || q.collection_types.iter().any(|t| t == "base-wearable"));
    let third_party_allowed = item_types.is_none()
        && valid_collection_types.contains(&"third-party")
        && (q.collection_types.is_empty() || q.collection_types.iter().any(|t| t == "third-party"));
    let base_leg = async {
        if base_allowed {
            fetch_base_items(state).await
        } else {
            Ok(Vec::new())
        }
    };
    let owned_leg = async {
        if let Some(copies) = copies {
            let mut owned = fetch_owned_items(state, copies, category).await?;
            if let Some(types) = item_types {
                owned.retain(|it| it.item_type.as_deref().is_some_and(|t| types.contains(&t)));
            }
            Ok::<_, String>(owned)
        } else {
            Ok(Vec::new())
        }
    };
    let third_party_leg = async {
        if third_party_allowed {
            // With the NFT worker, lamb2's path, a holdings read that fails is
            // its 502 (decentraland/lamb2:src/adapters/elements-fetcher.ts:265-274);
            // the chain path, which lamb2 has no twin of and which reads every
            // provider's items for every wallet, leaves out the contract or
            // the provider it could not read and serves the rest.
            let on_failure = if state.settings.nft_worker_base_url.is_some() {
                OnFailure::Fail
            } else {
                OnFailure::Skip
            };
            fetch_third_party_items(state, addr, q.providers.as_deref(), on_failure).await
        } else {
            Ok(Vec::new())
        }
    };
    let (base, owned, third_party) = tokio::join!(base_leg, owned_leg, third_party_leg);
    let mut items = base?;
    items.extend(
        owned
            .map_err(FetchFailure::Fetch)?
            .into_iter()
            .map(Arc::new),
    );
    items.extend(third_party?.into_iter().map(Arc::new));
    items.retain(|it| passes_filters(it, &q));
    Ok(Arc::new(BackpackItems::new(items)))
}

/// `GET /lambdas/explorer/{address}/wearables`, `/explorer/{address}/wearables`.
pub async fn explorer_wearables(
    State(state): State<SharedState>,
    Path(addr): Path<String>,
    req: Request,
) -> Response {
    let query = req.uri().query().map(|q| q.to_string());
    explorer_items(
        &state,
        &addr,
        query.as_deref(),
        "wearable",
        &VALID_COLLECTION_TYPES,
    )
    .await
}

/// `GET /lambdas/explorer/{address}/emotes`, `/explorer/{address}/emotes`.
pub async fn explorer_emotes(
    State(state): State<SharedState>,
    Path(addr): Path<String>,
    req: Request,
) -> Response {
    let query = req.uri().query().map(|q| q.to_string());
    explorer_items(&state, &addr, query.as_deref(), "emote", &["on-chain"]).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn owned(urn: &str, name: &str, rarity: &str, has_date: bool, max_at: f64) -> OwnedItem {
        OwnedItem {
            urn: urn.to_string(),
            individual_data: Vec::new(),
            rarity: rarity.to_string(),
            item_type: None,
            amount: 1,
            name: name.to_string(),
            category: String::new(),
            min_transferred_at: max_at,
            max_transferred_at: max_at,
            entity: Value::Null,
            is_base: !has_date,
            is_third_party: false,
        }
    }

    /// The URNs in one order, sorted twice from one entry: kept the second time.
    fn urns<'a>(backpack: &'a BackpackItems, sort: &str, direction: &str) -> Vec<&'a str> {
        let read = || backpack.in_order(sort, direction).map(|i| i.urn.as_str());
        assert!(read().eq(read()));
        read().collect()
    }

    #[test]
    fn third_party_filters_resolve_registry_networks_and_deduplicate_decoded_names() {
        assert_eq!(third_party_providers(&[]), None);
        for network in [
            "ethereum", "goerli", "sepolia", "arbitrum", "mainnet", "polygon", "unknown",
        ] {
            let id = format!("urn:decentraland:{network}:collections-thirdparty:tp");
            assert_eq!(third_party_providers(&[id]), Some(vec![]), "{network}");
        }
        let ids = [
            "urn:decentraland:matic:collections-thirdparty:first",
            "urn:decentraland:AMOY:collections-thirdparty:second:c1",
            "urn:decentraland:mumbai:collections-thirdparty:third",
            "urn:decentraland:ma%74ic:collections-thirdparty:f%69rst:c2",
            "urn:decentraland:matic:collections-thirdparty:%E0%A4",
            "urn:decentraland:off-chain:base-avatars:eyes_00",
        ]
        .map(str::to_owned);
        assert_eq!(
            third_party_providers(&ids).unwrap(),
            ["first", "second", "third"]
        );
    }

    #[test]
    fn locale_cmp_places_basefemale_between_balbo_and_basketball() {
        let mut v = vec!["basketball_shorts", "BaseFemale", "balbo_beard"];
        v.sort_by(|a, b| locale_cmp(a, b));
        assert_eq!(v, vec!["balbo_beard", "BaseFemale", "basketball_shorts"]);
        assert_eq!(locale_cmp("abc", "ABC"), std::cmp::Ordering::Less);
    }

    #[test]
    fn sort_rarity_rarest_optional_has_before_hasnot() {
        let items = [
            owned("urn:base_b", "B", "", false, 0.0),
            owned("urn:onchain_a", "A", "common", true, 0.0),
            owned("urn:onchain_c", "C", "legendary", true, 0.0),
            owned("urn:base_a", "A", "", false, 0.0),
        ]
        .map(Arc::new);
        let items = BackpackItems::new(items.to_vec());
        assert_eq!(
            urns(&items, "rarity", "DESC"),
            vec!["urn:onchain_c", "urn:onchain_a", "urn:base_a", "urn:base_b"]
        );
    }

    #[test]
    fn sort_rarity_asc_reverses() {
        let items = [
            owned("urn:onchain_a", "A", "common", true, 0.0),
            owned("urn:base_a", "A", "", false, 0.0),
            owned("urn:onchain_c", "C", "legendary", true, 0.0),
        ]
        .map(Arc::new);
        let items = BackpackItems::new(items.to_vec());
        assert_eq!(
            urns(&items, "rarity", "ASC"),
            vec!["urn:base_a", "urn:onchain_a", "urn:onchain_c"]
        );
    }

    #[test]
    fn sort_date_newest_optional() {
        let items = [
            owned("urn:base", "Base", "", false, 0.0),
            owned("urn:old", "Old", "common", true, 5.0),
            owned("urn:new", "New", "common", true, 9.0),
        ]
        .map(Arc::new);
        let items = BackpackItems::new(items.to_vec());
        assert_eq!(
            urns(&items, "date", "DESC"),
            vec!["urn:new", "urn:old", "urn:base"]
        );
    }

    #[test]
    fn the_query_validates_types_rarity_and_sort() {
        assert!(parse_query(Some("collectionType=nope"), &VALID_COLLECTION_TYPES).is_err());
        assert!(
            parse_query(Some("collectionType=third-party"), &["on-chain"]).is_err(),
            "emotes take on-chain only"
        );
        assert!(parse_query(Some("rarity=ultra"), &VALID_COLLECTION_TYPES).is_err());
        assert!(parse_query(Some("orderBy=price"), &VALID_COLLECTION_TYPES).is_err());
        let q = parse_query(
            Some("orderBy=NAME&trimmed=1&category=Hat"),
            &VALID_COLLECTION_TYPES,
        )
        .unwrap_or_else(|_| panic!("parse"));
        assert_eq!(
            (q.sort.as_str(), q.direction.as_str(), q.trimmed),
            ("name", "ASC", true)
        );
        assert_eq!(q.categories, vec!["hat".to_string()]);
    }

    #[test]
    fn a_trimmed_wearable_is_the_upstream_explorer_entity() {
        let mut item = owned("urn:x", "Hat", "rare", true, 1.0);
        item.item_type = Some("smart_wearable_v1".into());
        item.entity = json!({ "id": "bafyentity", "type": "wearable", "pointers": ["urn:x"], "timestamp": 1,
            "content": [{ "file": "thumb.png", "hash": "bafythumb" }],
            "metadata": { "id": "urn:x", "name": "Deployed name", "rarity": "rare", "thumbnail": "thumb.png", "image": "image.png",
                          "data": { "category": "hat", "tags": [], "representations": [{ "bodyShapes": ["BaseMale"], "mainFile": "m.glb", "contents": ["m.glb"] }] } } });
        item.individual_data = vec![json!({ "id": "urn:x:1", "tokenId": "1" })];
        assert_eq!(
            item_to_trimmed_value(&item, "wearable", false),
            json!({ "entity": {
                "id": "bafyentity",
                "thumbnail": "bafythumb",
                "individualData": [{ "id": "urn:x:1", "tokenId": "1" }],
                "metadata": { "id": "urn:x", "name": "Hat", "rarity": "rare", "isSmart": true,
                              "data": { "category": "hat", "representations": [{ "bodyShapes": ["BaseMale"] }] } }
            } })
        );
        assert_eq!(item_to_trimmed_value(&item, "wearable", true)["amount"], 1);

        // A base wearable: no rarity, no thumbnail file, not smart.
        let mut base = owned("urn:base", "Eyes", "", false, 0.0);
        base.entity = json!({ "id": "bafybase", "metadata": { "id": "urn:base", "data": { "category": "eyes" } } });
        base.individual_data = vec![json!({ "id": "urn:base" })];
        assert_eq!(
            item_to_trimmed_value(&base, "wearable", false),
            json!({ "entity": { "id": "bafybase", "individualData": [{ "id": "urn:base" }],
                "metadata": { "id": "urn:base", "name": "Eyes", "isSmart": false, "data": { "category": "eyes", "representations": [] } } } })
        );

        let full = item_to_value(&item, true);
        assert_eq!(full["type"], "on-chain");
        assert_eq!(full["itemType"], "smart_wearable_v1");
    }

    #[test]
    fn a_trimmed_emote_reads_its_adr74_data_and_has_no_smart_flag() {
        let mut item = owned("urn:dance", "ignored", "epic", true, 1.0);
        item.entity = json!({ "id": "bafydance", "content": [],
            "metadata": { "id": "urn:dance", "name": "Dance", "rarity": "epic",
                          "emoteDataADR74": { "category": "dance", "loop": true, "representations": [{ "bodyShapes": ["BaseFemale"], "mainFile": "d.glb" }] } } });
        assert_eq!(
            item_to_trimmed_value(&item, "emote", true),
            json!({ "entity": { "id": "bafydance", "individualData": [],
                "metadata": { "id": "urn:dance", "name": "Dance", "rarity": "epic",
                              "data": { "category": "dance", "representations": [{ "bodyShapes": ["BaseFemale"] }] } } },
                    "amount": 0 })
        );
    }

    #[test]
    fn the_wearable_filters_pick_the_item_types_the_old_lambdas_asked_for() {
        let types = |qs: &str| {
            parse_query(Some(qs), &VALID_COLLECTION_TYPES)
                .unwrap_or_else(|_| panic!("parse"))
                .item_types()
        };
        assert_eq!(types(""), None);
        assert_eq!(
            types("isSmartWearable=true"),
            Some(&["smart_wearable_v1"][..])
        );
        assert_eq!(
            types("isSmartWearable=1&network=ETHEREUM"),
            Some(&["smart_wearable_v1"][..])
        );
        assert_eq!(types("network=ETHEREUM"), Some(&["wearable_v1"][..]));
        assert_eq!(
            types("network=MATIC"),
            Some(&["wearable_v2", "smart_wearable_v1"][..])
        );
        assert_eq!(types("network=matic"), None, "any other value is ignored");
        assert_eq!(types("isSmartWearable=yes"), None);
        let q = parse_query(
            Some("thirdPartyCollectionId=urn:a&thirdPartyCollectionId=urn:b&includeAmount=1"),
            &VALID_COLLECTION_TYPES,
        )
        .unwrap_or_else(|_| panic!("parse"));
        assert_eq!(q.providers, Some(vec![]));
        assert!(q.include_amount);
    }
}
