//! Item activity is a page of display rows. The selected token has its own
//! scoped trade read so purchase identity never depends on that page.
use super::*;
use crate::market::{
    Source,
    catalogue::{self, Access, Purpose},
    mirrors::Mirror,
    orders, owned_items, unavailable,
    wire::{InvalidParameterError, is_address},
};
use alloy_primitives::U256;

const PAGE: i64 = 5;

#[derive(Clone, Copy)]
enum Sort {
    Cheapest,
    MostExpensive,
    IssueNumber,
}

impl Sort {
    fn order(self) -> String {
        let primary = match self {
            Self::Cheapest => "mana ASC",
            Self::MostExpensive => "mana DESC",
            Self::IssueNumber => "issue ASC",
        };
        format!("{primary} NULLS LAST, classic, tie_price, listing_id COLLATE \"C\", token")
    }
}

struct Item {
    network: Network,
    contract: String,
    id: String,
}

struct Page {
    sort: Sort,
    skip: i64,
    exclude: Option<String>,
}

fn invalid(name: &str) -> InvalidParameterError {
    InvalidParameterError::new(name, "")
}

fn uint(name: &str, value: &str) -> Result<String, InvalidParameterError> {
    if !crate::market::catalog::is_canonical_item_id(value)
        || U256::from_str_radix(value, 10).is_err()
    {
        return Err(invalid(name));
    }
    Ok(value.to_string())
}

impl Item {
    fn parse(p: &Params<'_>) -> Result<Self, InvalidParameterError> {
        let network = match p.get_string("network", None).as_deref() {
            Some("MATIC") => Network::Matic,
            Some("ETHEREUM") => Network::Ethereum,
            _ => return Err(invalid("network")),
        };
        let contract = p
            .get_string("contractAddress", None)
            .filter(|s| is_address(s))
            .ok_or_else(|| invalid("contractAddress"))?
            .to_ascii_lowercase();
        let id = uint("itemId", &p.get_string("itemId", None).unwrap_or_default())?;
        Ok(Self {
            network,
            contract,
            id,
        })
    }

    fn filters(&self) -> UnifiedCatalogFilters {
        UnifiedCatalogFilters {
            base: ShopCatalogFilters {
                network: Some(self.network),
                contract_address: Some(self.contract.clone()),
                item_id: Some(self.id.clone()),
                listing_type: Some(ShopListingType::Secondary),
                ..Default::default()
            },
            include_legacy_secondary: true,
            ..Default::default()
        }
    }
}

impl Page {
    fn parse(p: &Params<'_>) -> Result<Self, InvalidParameterError> {
        let sort = match p.get_string("sortBy", None).as_deref() {
            None | Some("cheapest") => Sort::Cheapest,
            Some("mostExpensive") => Sort::MostExpensive,
            Some("issueNumber") => Sort::IssueNumber,
            _ => return Err(invalid("sortBy")),
        };
        if p.get_string("first", None).is_some_and(|s| s != "5") {
            return Err(invalid("first"));
        }
        let skip = match p.get_string("skip", None) {
            None => 0,
            Some(raw) => raw
                .parse::<i64>()
                .ok()
                .filter(|n| *n >= 0 && n % PAGE == 0 && n.to_string() == raw)
                .ok_or_else(|| invalid("skip"))?,
        };
        let exclude = p
            .get_string("excludeTradeTokenId", None)
            .map(|s| uint("excludeTradeTokenId", &s))
            .transpose()?;
        Ok(Self {
            sort,
            skip,
            exclude,
        })
    }
}

/// Keep only keys and sort values in the materialized list. The legacy
/// predicates own the first binds. The other builders continue from there.
fn page_sql(
    state: &MarketplaceState,
    item: &Item,
    page: &Page,
    rate: ManaUsdRate,
    now: chrono::DateTime<Utc>,
) -> Result<Builder, ApiError> {
    let (book, binds) = orders::item_book(state, item.network, &item.contract, &item.id, now)?;
    let mut b = Builder::new();
    for bind in binds {
        b.bind_string(bind);
    }
    let trades = queries::item_resales(
        &mut b,
        state,
        &item.filters(),
        None,
        rate,
        FeedClock::of(state, now),
    );
    let exclude = page
        .exclude
        .as_ref()
        .map(|token| {
            let p = b.bind_string(token.clone());
            format!("WHERE t.token_id <> {p}")
        })
        .unwrap_or_default();
    let classic_issue = match item.network {
        Network::Matic => format!("mod(o.token_id, {ITEM_ID_SHIFT}::numeric)"),
        Network::Ethereum => "n.issued_id".into(),
    };
    let skip = b.bind_i64(page.skip);
    let order = page.sort.order();
    b.push(&format!(
        ", eligible AS MATERIALIZED (
           (SELECT DISTINCT ON (o.order_id, o.token_id)
                true AS classic, o.order_id AS listing_id, o.token_id AS token,
                {classic_issue} AS issue, o.seller, o.price AS mana,
                o.expires_at, o.price AS tie_price
            {book}
            ORDER BY o.order_id, o.token_id, o.price, o.marketplace_address)
           UNION ALL
           SELECT false, t.trade_id, t.token_id::numeric, t.issued_id::numeric,
                  t.seller, t.mana_wei::numeric, NULL::bigint, t.usd_wei
           FROM ({trades}) t {exclude}
         )
         SELECT counted.total, counted.sole_seller, counted.single_copy, page.*, page.token::text AS token_id,
                page.issue::text AS issued_id, page.mana::text AS mana_wei
         FROM (
             SELECT count(*) AS total,
                    CASE WHEN count(seller) = count(*) AND min(seller) = max(seller)
                         THEN min(seller) END AS sole_seller,
                    CASE WHEN count(token) = count(*) THEN min(token) = max(token) END AS single_copy
             FROM eligible
         ) counted
         LEFT JOIN LATERAL (
             SELECT e.*, true AS page_present FROM eligible e
             WHERE counted.total > {skip}
             ORDER BY {order} LIMIT {PAGE} OFFSET {skip}
         ) page ON true ORDER BY {order}"
    ));
    Ok(b)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ListingPage {
    data: Vec<Listing>,
    total: i64,
    sole_seller: Option<String>,
    single_copy: Option<bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Listing {
    source: &'static str,
    listing_id: String,
    token_id: String,
    issued_id: Option<String>,
    seller: Option<String>,
    mana_wei: Option<String>,
    expires_at: Option<i64>,
}

async fn read(
    state: &MarketplaceState,
    item: &Item,
) -> Result<(CatalogueRead, ManaUsdRate), Response> {
    if !owned_items::walks_here(state) {
        return Err(unavailable(
            Source::NftIndex,
            "the item listing book is not available",
        ));
    }
    let rate = mana_usd_rate(state).await?;
    let mut read = catalogue::begin(
        state,
        Purpose::Priced,
        &[Mirror::Items],
        Some(item.network.graph()),
        Access::ReadOnly,
    )
    .await?;
    orders::require_item_book(state, &mut read.tx, item.network, read.now).await?;
    Ok((read, rate))
}

pub(crate) async fn get_item_listings(
    State(state): State<SharedState>,
    Query(pairs): Query<Vec<(String, String)>>,
) -> Result<Response, Response> {
    let p = Params::new(&pairs);
    let item = Item::parse(&p).map_err(|e| ApiError::from(e).into_response())?;
    let page = Page::parse(&p).map_err(|e| ApiError::from(e).into_response())?;
    let (mut read, rate) = read(&state, &item).await?;
    let b = page_sql(&state, &item, &page, rate, read.now).map_err(readers::index_api_error)?;
    let rows = fetch(&mut read.tx, b)
        .await
        .map_err(readers::index_api_error)?;
    let sole_seller = rows.first().and_then(|row| row.get("sole_seller"));
    let single_copy = rows.first().and_then(|row| row.get("single_copy"));
    let (rows, total) = counted_page(rows);
    let data = rows
        .iter()
        .map(|r| Listing {
            source: if r.get("classic") { "classic" } else { "trade" },
            listing_id: r.get("listing_id"),
            token_id: r.get("token_id"),
            issued_id: r.get("issued_id"),
            seller: r.get("seller"),
            mana_wei: r.get("mana_wei"),
            expires_at: r.get("expires_at"),
        })
        .collect();
    Ok(Json(ListingPage {
        data,
        total,
        sole_seller,
        single_copy,
    })
    .into_response())
}

pub(crate) async fn get_token_resale(
    State(state): State<SharedState>,
    Query(pairs): Query<Vec<(String, String)>>,
) -> Result<Response, Response> {
    let p = Params::new(&pairs);
    let item = Item::parse(&p).map_err(|e| ApiError::from(e).into_response())?;
    let token = uint(
        "tokenId",
        &p.get_string("tokenId", None).unwrap_or_default(),
    )
    .map_err(|e| ApiError::from(e).into_response())?;
    let (mut read, rate) = read(&state, &item).await?;
    let b = token_resale_query(&state, &item, token, rate, read.now);
    let rows = fetch(&mut read.tx, b)
        .await
        .map_err(readers::index_api_error)?;
    Ok(Json(rows.first().map(|r| listing_of(&state, r))).into_response())
}

fn token_resale_query(
    state: &SharedState,
    item: &Item,
    token: String,
    rate: ManaUsdRate,
    now: chrono::DateTime<chrono::Utc>,
) -> Builder {
    let mut b = Builder::new();
    let id = b.bind_string(token);
    let trades = queries::item_resales(
        &mut b,
        state,
        &item.filters(),
        Some(&id),
        rate,
        FeedClock::of(state, now),
    );
    b.push(&format!(
        " SELECT t.*, CEIL(t.usd_wei / {USD_WEI_PER_CREDIT}::numeric)::bigint AS price_credits
          FROM ({trades}) t WHERE t.token_id = {id}
          ORDER BY t.usd_wei, t.trade_id LIMIT 1"
    ));
    b
}

/// The plan of a token's read on Polygon, with the work it did.
#[cfg(test)]
pub(crate) async fn explain_token_resale(
    state: &SharedState,
    contract: &str,
    id: &str,
    token: &str,
) -> serde_json::Value {
    let item = Item {
        network: Network::Matic,
        contract: contract.to_owned(),
        id: id.to_owned(),
    };
    let Ok((mut read, rate)) = read(state, &item).await else {
        panic!("the item's listings are not published")
    };
    let b = token_resale_query(state, &item, token.to_owned(), rate, read.now);
    let sql = format!("EXPLAIN (ANALYZE, FORMAT JSON) {}", b.sql);
    sqlx::query_scalar_with(sqlx::AssertSqlSafe(sql), b.args)
        .fetch_one(&mut *read.tx)
        .await
        .unwrap()
}
