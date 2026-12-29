//! Operator flags on one asset (`shop.moderated_assets`): a token, or a
//! collection's item with every copy of it. No read shows an open position
//! (a listing, a trade, a bid, a mint offer, a rental listing) on a flagged
//! asset, and no route helps to buy it. What the chain did stays: ownership,
//! finished sales and history. Clearing a flag needs no rebuild, since the
//! stored summaries hold every position and the check runs when one is read.
//!
//! A flag names one asset. An Estate is an asset of its own: it has its own
//! flag, apart from those of its parcels.
//!
//! Every read of a position names its table through [`shown`] (or takes
//! [`Asset::and_shown`] beside its own clauses), the rows of a subgraph ask
//! [`on_flagged`], and every payment asks [`refuse`]. A test
//! (`moderation_tests.rs`) reads the queries written in this crate's Rust
//! files and fails when one names a position's table itself. The federation's
//! lists leave a flagged item out; its feeds for peers carry the log whole,
//! since their cursor and digest count every action.
//!
//! The check costs a read nothing while there is no flag: each process keeps
//! the flagged contracts ([`FLAGS`]), follows them through the shared cache
//! probe and leaves the check out of the statement when there are none. A
//! new flag reaches the process that wrote it at once and the others with
//! its hint, or with the next probe ([`shared_cache::RECOVERY`], 5 s) when
//! the hint is lost; contracts not confirmed for [`CURRENT_FOR`] count as
//! not known, and the statement asks the table. The payment side always asks
//! the table.

use std::collections::HashSet;
use std::future::Future;
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

use parking_lot::RwLock;
use sqlx::{AssertSqlSafe, PgConnection, PgPool};

use super::catalog::ITEM_ID_SHIFT;
use crate::jobs::shared_cache;
use crate::types::{AssetId, TokenRef};

/// The flags' revision, advanced by each change to `shop.moderated_assets`.
pub(super) const REVISION_SQL: &str =
    "COALESCE((SELECT revision FROM meta.projection_revisions WHERE name = 'moderated-assets'), 0)";
const TOPIC: &str = "moderated-assets";
/// How long the flagged contracts are used without a probe confirming them.
const CURRENT_FOR: Duration = Duration::from_secs(3 * shared_cache::RECOVERY.as_secs());
/// The most contracts a statement names. Past it the statement reads them.
const MAX_NAMED: usize = 256;

/// What is flagged, as far as a statement is written for it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Flagged {
    contracts: Vec<String>,
    /// An Ethereum collection's item is: its copies are looked up.
    ethereum_item: bool,
}

/// What a read knows of the flags.
#[derive(Clone, Debug)]
pub enum View {
    /// What is flagged, and the revision it was read at.
    Known(Arc<Flagged>, i64),
    /// Nothing: the statement asks the table.
    Unknown,
    /// Every position: the reader made them.
    Own,
}

tokio::task_local! {
    static VIEW: View;
}

/// What the process knows, for every read that sets no view of its own.
static FLAGS: LazyLock<Flags> = LazyLock::new(Flags::default);

/// The running read's view. This crate's tests read every position unless
/// they set one.
fn view() -> View {
    VIEW.try_with(View::clone)
        .unwrap_or_else(|_| if cfg!(test) { View::Own } else { FLAGS.view() })
}

impl View {
    pub fn revision(&self) -> Option<i64> {
        match self {
            Self::Known(_, revision) => Some(*revision),
            Self::Unknown | Self::Own => None,
        }
    }
}

/// For the key of an answer that is kept: the revision of the flags the
/// running read knows. It keeps nothing when it knows none.
pub(super) fn known_revision() -> Option<i64> {
    match view() {
        View::Known(_, revision) => Some(revision),
        View::Own => Some(-1),
        View::Unknown => None,
    }
}

/// Runs a read with what it knows of the flags.
pub async fn with_view<T>(view: View, read: impl Future<Output = T>) -> T {
    VIEW.scope(view, read).await
}

/// Runs a read of the signer's own positions, flagged or not.
pub async fn own<T>(read: impl Future<Output = T>) -> T {
    with_view(View::Own, read).await
}

/// What is flagged, as last read.
#[derive(Default)]
struct Flags {
    held: RwLock<Held>,
}

#[derive(Default)]
struct Held {
    flagged: Arc<Flagged>,
    revision: Option<i64>,
    confirmed: Option<Instant>,
    /// Advanced by [`Flags::forget`]: a read that began before it is dropped.
    forgotten: u64,
}

impl Flags {
    fn view(&self) -> View {
        let held = self.held.read();
        match (held.revision, held.confirmed) {
            (Some(revision), Some(at)) if at.elapsed() < CURRENT_FOR => {
                View::Known(held.flagged.clone(), revision)
            }
            _ => View::Unknown,
        }
    }

    /// Whether `seen` is the revision held, which it then confirms.
    fn confirm(&self, seen: Option<i64>) -> bool {
        let mut held = self.held.write();
        let same = seen.is_some() && seen == held.revision;
        if same {
            held.confirmed = Some(Instant::now());
        }
        same
    }

    /// Drops what is held, after a write of this process.
    fn forget(&self) {
        let mut held = self.held.write();
        *held = Held {
            forgotten: held.forgotten + 1,
            ..Held::default()
        };
    }

    async fn refresh(&self, pool: &PgPool) -> sqlx::Result<()> {
        let forgotten = self.held.read().forgotten;
        let began = Instant::now();
        let (revision, flagged) = read(pool).await?;
        let mut held = self.held.write();
        if held.forgotten == forgotten {
            *held = Held {
                flagged: flagged.into(),
                revision: Some(revision),
                confirmed: Some(began),
                forgotten,
            };
        }
        Ok(())
    }
}

/// Follows the flags in this process, on every replica, jobs or not.
pub fn follow(jobs: &crate::jobs::Jobs, pool: &PgPool) {
    let reads = pool.clone();
    jobs.watch_cache(
        pool,
        TOPIC,
        REVISION_SQL,
        shared_cache::RECOVERY,
        move |seen: Option<i64>| {
            let pool = reads.clone();
            async move {
                if !FLAGS.confirm(seen) {
                    FLAGS.refresh(&pool).await?;
                }
                Ok(())
            }
        },
    );
}

/// After a committed write of a flag: this process asks the table until its
/// next read, the other replicas are told, and the map checks its inputs.
pub(super) fn changed(pool: &PgPool) {
    FLAGS.forget();
    shared_cache::hint(pool, TOPIC);
    crate::jobs::hint(pool, crate::shared::notifications::wake::MAP_INPUTS);
}

async fn read(executor: impl sqlx::PgExecutor<'_>) -> sqlx::Result<(i64, Flagged)> {
    let (revision, contracts, ethereum_item) = sqlx::query_as(AssertSqlSafe(format!(
        "SELECT {REVISION_SQL}, ARRAY(SELECT DISTINCT f.contract_address::text FROM shop.moderated_assets f ORDER BY 1), \
           EXISTS (SELECT 1 FROM shop.moderated_assets f WHERE f.wearable_id IS NOT NULL)"
    )))
    .fetch_one(executor)
    .await?;
    Ok((
        revision,
        Flagged {
            contracts,
            ethereum_item,
        },
    ))
}

/// The view of `conn`'s own snapshot, for a read whose answer is kept past
/// the request.
pub async fn view_on(conn: &mut PgConnection) -> sqlx::Result<View> {
    let (revision, flagged) = read(conn).await?;
    Ok(View::Known(flagged.into(), revision))
}

/// What a row is a position on, as SQL expressions over the row.
#[derive(Clone, Copy)]
pub(crate) struct Asset<'a> {
    /// `ethereum` or `matic`.
    network: &'a str,
    contract: &'a str,
    token: Option<&'a str>,
    item: Option<&'a str>,
}

impl<'a> Asset<'a> {
    /// A token, numeric: flagged itself or as a copy of its item.
    pub fn token(network: &'a str, contract: &'a str, token: &'a str) -> Self {
        Self {
            network,
            contract,
            token: Some(token),
            item: None,
        }
    }

    /// A collection's item, numeric.
    pub fn item(network: &'a str, contract: &'a str, item: &'a str) -> Self {
        Self {
            network,
            contract,
            token: None,
            item: Some(item),
        }
    }

    /// A row that sells a token or mints an item: the other is NULL.
    pub fn token_or_item(
        network: &'a str,
        contract: &'a str,
        token: &'a str,
        item: &'a str,
    ) -> Self {
        Self {
            network,
            contract,
            token: Some(token),
            item: Some(item),
        }
    }

    /// ` AND …`, or nothing while no asset is flagged: the clause of a read
    /// that shows the row to anybody.
    pub fn and_shown(self) -> String {
        self.shown_sql()
            .map(|sql| format!(" AND {sql}"))
            .unwrap_or_default()
    }

    /// [`Asset::and_shown`] for rows that hold finished positions too, which
    /// `closed` tells: those stay.
    pub fn and_shown_unless(self, closed: &str) -> String {
        self.shown_sql()
            .map(|sql| format!(" AND ({closed} OR {sql})"))
            .unwrap_or_default()
    }

    /// The row's asset is flagged, or `None` when the read needs no check.
    pub fn hidden_sql(self) -> Option<String> {
        let (named, ethereum_item) = named_sql(self.contract)?;
        Some(format!("({named} AND {})", self.flagged_sql(ethereum_item)))
    }

    /// The row's asset is not flagged, or `None` as in [`Asset::hidden_sql`].
    fn shown_sql(self) -> Option<String> {
        self.hidden_sql().map(|hidden| not_sql(&hidden))
    }

    /// The row's asset is flagged. An uncorrelated `IN` is one hashed set a
    /// statement builds when a row first needs it, and leaves its plan free to
    /// run in parallel. `ethereum_item` says whether it looks for the copies
    /// of a flagged item there.
    fn flagged_sql(self, ethereum_item: bool) -> String {
        let Self {
            network,
            contract,
            token,
            item,
        } = self;
        let flagged = |kind: &str, id: &str| {
            format!(
                "({network}, {contract}, COALESCE({id}, -1)) IN (SELECT f.network, f.contract_address, f.asset_id \
                 FROM shop.moderated_assets f WHERE f.kind = '{kind}' AND f.wearable_id IS NULL)"
            )
        };
        let mut any = Vec::new();
        if let Some(token) = token {
            any.push(flagged("token", token));
        }
        if let (Some(token), true) = (token, ethereum_item) {
            // An Ethereum collection's token id says nothing of its item.
            any.push(format!(
                "({network} = 'ethereum' AND ({contract}, COALESCE({token}, -1)) IN (SELECT n.contract_address, n.token_id \
                 FROM shop.moderated_assets f JOIN shop.nft n ON n.network = 'ethereum' \
                   AND n.contract_address = f.contract_address AND n.wearable_id = f.wearable_id \
                 WHERE f.wearable_id IS NOT NULL))"
            ));
        }
        let of_token = token.map(|token| format!("div({token}, {ITEM_ID_SHIFT}::numeric)"));
        match (item, of_token) {
            (Some(item), Some(token)) => {
                any.push(flagged("item", &format!("COALESCE({item}, {token})")))
            }
            (Some(item), None) => any.push(flagged("item", item)),
            (None, Some(token)) => any.push(flagged("item", &token)),
            (None, None) => {}
        }
        format!("({})", any.join(" OR "))
    }
}

fn flagged_contract_sql(contract: &str) -> String {
    format!("{contract} IN (SELECT f.contract_address FROM shop.moderated_assets f)")
}

/// `contract` has a flag, as the running read knows them, and whether an
/// Ethereum item is flagged; `None` when the read needs no check.
fn named_sql(contract: &str) -> Option<(String, bool)> {
    let flagged = match view() {
        View::Own => return None,
        View::Unknown => return Some((flagged_contract_sql(contract), true)),
        View::Known(flagged, _) => flagged,
    };
    let named = match flagged.contracts.len() {
        0 => return None,
        1..=MAX_NAMED => {
            let contracts = flagged.contracts.join(",");
            format!("{contract} = ANY('{{{contracts}}}'::text[])")
        }
        _ => flagged_contract_sql(contract),
    };
    Some((named, flagged.ethereum_item))
}

/// Not `hidden`. `IS DISTINCT FROM 1` keeps the planner's estimate of the
/// rows left: it takes a negated subquery for half of them.
fn not_sql(hidden: &str) -> String {
    format!("{hidden}::int IS DISTINCT FROM 1")
}

/// The numeric `token` of `contract` is flagged, asked of the table whatever
/// the view: for a notice.
pub(crate) fn token_flagged_sql(network: &str, contract: &str, token: &str) -> String {
    let flagged = Asset::token(network, contract, token).flagged_sql(true);
    format!("COALESCE({flagged}, false)")
}

/// The item `item` (a stored id, text) of `contract` is flagged on a network
/// that lists it, asked of the table whatever the view: for a notice.
pub(crate) fn item_flagged_sql(contract: &str, item: &str) -> String {
    format!(
        "EXISTS (SELECT 1 FROM shop.items mi WHERE mi.contract_address = {contract} AND mi.item_id = {} AND {})",
        super::catalog::uint_or_null(item),
        Asset::item("mi.network", "mi.contract_address", "mi.item_id").flagged_sql(true)
    )
}

/// The tables whose rows are positions.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Position {
    /// `shop.legacy_order`, one row per order.
    LegacyOrder,
    /// `shop.nft_order`, the newest order of a token.
    NftOrder,
    /// `shop.nft_bid`.
    Bid,
    /// `signatures.rentals`.
    Rental,
    /// `shop.item_offer`.
    ItemOffer,
    /// `shop.land_listing`.
    LandListing,
    /// `shop.account_listing_token`.
    AccountToken,
    /// `shop.fed_actions`, whose bids and orders name an item.
    FedAction,
}

impl Position {
    pub(super) const fn table(self) -> &'static str {
        match self {
            Self::LegacyOrder => "shop.legacy_order",
            Self::NftOrder => "shop.nft_order",
            Self::Bid => "shop.nft_bid",
            Self::Rental => "signatures.rentals",
            Self::ItemOffer => "shop.item_offer",
            Self::LandListing => "shop.land_listing",
            Self::AccountToken => "shop.account_listing_token",
            Self::FedAction => "shop.fed_actions",
        }
    }
}

/// What a read selects a position from, for `FROM {shown} alias`: the table
/// as it is while no asset is flagged, else the table without the open
/// positions on a flagged asset. A closed one is history and stays.
pub(crate) fn shown(position: Position) -> String {
    let table = position.table();
    let (asset, open) = match position {
        Position::LegacyOrder | Position::NftOrder | Position::Bid => (
            Asset::token("p.network", "p.contract_address", "p.token_id"),
            "p.status <> 'open' OR ",
        ),
        Position::Rental => return rentals(),
        Position::FedAction => return fed_actions(),
        Position::ItemOffer => (
            Asset::token_or_item(
                "p.network_key",
                "p.contract_address",
                "p.token_num",
                "p.item_id",
            ),
            "",
        ),
        Position::LandListing => (
            Asset::token("'ethereum'", "p.token_address", "p.token_id"),
            "",
        ),
        Position::AccountToken => (Asset::token("p.network", "p.contract", "p.token_id"), ""),
    };
    match asset.shown_sql() {
        Some(sql) => format!("(SELECT * FROM {table} p WHERE {open}{sql})"),
        None => table.to_owned(),
    }
}

fn rentals() -> String {
    let table = Position::Rental.table();
    match and_rental_shown("p").as_str() {
        "" => table.to_owned(),
        and => format!("(SELECT * FROM {table} p WHERE true{and})"),
    }
}

/// The clause of a read that names `signatures.rentals` as `r` itself: ` AND …`
/// or nothing, as in [`Asset::and_shown`].
pub(crate) fn and_rental_shown(r: &str) -> String {
    rental_hidden_sql(r)
        .map(|hidden| {
            format!(
                " AND (signatures.offer_status({r}.status, {r}.expiration) <> 'open' OR {})",
                not_sql(&hidden)
            )
        })
        .unwrap_or_default()
}

/// [`Asset::hidden_sql`] of a `signatures.rentals` row `r`.
pub(super) fn rental_hidden_sql(r: &str) -> Option<String> {
    let (network, contract, token) = (
        format!("lower({r}.network)"),
        format!("{r}.contract_address"),
        format!("{r}.token_id"),
    );
    Asset::token(&network, &contract, &token).hidden_sql()
}

fn fed_actions() -> String {
    let table = Position::FedAction.table();
    match named_sql(&fed_contract_sql("p.item_id")) {
        Some((named, _)) => {
            let hidden = format!("({named} AND {})", fed_item_flagged_sql("p.item_id"));
            format!("(SELECT * FROM {table} p WHERE {})", not_sql(&hidden))
        }
        None => table.to_owned(),
    }
}

/// The contract of `id`, an item as the federation names it: `<contract>-<item>`,
/// the contract as its signer typed it.
fn fed_contract_sql(id: &str) -> String {
    format!("lower(split_part({id}, '-', 1))")
}

/// `id`, an item as the federation names it, is flagged. It names no network,
/// and the item by its id, as typed (`03` is item 3), or by the name of an
/// Ethereum one; there a number can also be a token's, a parcel's or an
/// Estate's.
fn fed_item_flagged_sql(id: &str) -> String {
    let (contract, item) = (fed_contract_sql(id), format!("split_part({id}, '-', 2)"));
    format!(
        "(({contract}, CASE WHEN {item} ~ '^[0-9]+$' THEN {item}::numeric ELSE -1 END) IN (SELECT f.contract_address, f.asset_id \
           FROM shop.moderated_assets f WHERE f.kind = 'item' OR f.network = 'ethereum') \
         OR ({contract}, {item}) IN (SELECT f.contract_address, f.wearable_id FROM shop.moderated_assets f \
           WHERE f.wearable_id IS NOT NULL))"
    )
}

/// Whether a `shop.items` row `i` is offered by the store: the store may mint
/// it, and it is not flagged.
pub(crate) fn store_mints_sql(i: &str) -> String {
    let (network, contract, item) = (
        format!("{i}.network"),
        format!("{i}.contract_address"),
        format!("{i}.item_id"),
    );
    match Asset::item(&network, &contract, &item).shown_sql() {
        Some(sql) => format!("({i}.search_is_store_minter AND {sql})"),
        None => format!("{i}.search_is_store_minter"),
    }
}

/// Whether the store sells an item of a `shop.collections` row: it may mint
/// them, and the ones in stock are not all flagged.
pub(super) fn store_sells_sql() -> String {
    let minter = "search_is_store_minter";
    let Some((named, _)) = named_sql("i.contract_address") else {
        return minter.to_owned();
    };
    let all_flagged = format!(
        "(collections.network, collections.contract_address) IN (SELECT i.network, i.contract_address FROM shop.items i \
           WHERE {named} AND i.search_is_store_minter AND i.available > 0 \
           GROUP BY i.network, i.contract_address HAVING NOT bool_or({}))",
        store_mints_sql("i")
    );
    format!("({minter} AND {})", not_sql(&format!("({all_flagged})")))
}

/// Assets to look up by key, one column each.
#[derive(Default)]
struct Keys {
    networks: Vec<&'static str>,
    contracts: Vec<String>,
    tokens: Vec<Option<String>>,
    items: Vec<Option<String>>,
}

impl Keys {
    fn of(assets: impl IntoIterator<Item = AssetId>) -> Self {
        let mut keys = Self::default();
        for asset in assets {
            // A chain outside the catalogue has no flag.
            let Some(network) = crate::policy_entry::mirror_network(asset.chain_id) else {
                continue;
            };
            let (token, item) = match asset.token {
                TokenRef::Token { token_id } => (Some(token_id.to_string()), None),
                TokenRef::Item { item_id } => (None, Some(item_id.to_string())),
            };
            keys.push(network, asset.contract.to_string(), token, item);
        }
        keys
    }

    fn push(
        &mut self,
        network: &'static str,
        contract: String,
        token: Option<String>,
        item: Option<String>,
    ) {
        self.networks.push(network);
        self.contracts.push(contract);
        self.tokens.push(token);
        self.items.push(item);
    }

    /// Whether each is flagged, in their order. No key asks nothing.
    async fn flagged(self, executor: impl sqlx::PgExecutor<'_>) -> sqlx::Result<Vec<bool>> {
        if self.networks.is_empty() {
            return Ok(Vec::new());
        }
        let asset = Asset::token_or_item("a.network", "a.contract", "a.token", "a.item");
        sqlx::query_scalar(AssertSqlSafe(format!(
            "SELECT COALESCE({} AND {}, false) \
             FROM unnest($1::text[], $2::text[], $3::text[]::numeric[], $4::text[]::numeric[]) \
               WITH ORDINALITY AS a(network, contract, token, item, n) ORDER BY a.n",
            flagged_contract_sql("a.contract"),
            asset.flagged_sql(true),
        )))
        .bind(self.networks)
        .bind(self.contracts)
        .bind(self.tokens)
        .bind(self.items)
        .fetch_all(executor)
        .await
    }
}

/// Which of `rows`, that no table holds (a subgraph's), are open on a flagged
/// token. A row is an open position's network, contract and token id, or
/// `None` for one without.
pub(crate) async fn on_flagged(
    pool: &PgPool,
    rows: impl IntoIterator<Item = Option<(&'static str, String, String)>>,
) -> sqlx::Result<HashSet<usize>> {
    let named = match view() {
        View::Own => return Ok(HashSet::new()),
        View::Known(flagged, _) => Some(flagged),
        View::Unknown => None,
    };
    let mut keys = Keys::default();
    let mut at = Vec::new();
    for (i, row) in rows.into_iter().enumerate() {
        if let Some((network, contract, token)) = row
            && named
                .as_ref()
                .is_none_or(|named| named.contracts.contains(&contract))
        {
            keys.push(network, contract, Some(token), None);
            at.push(i);
        }
    }
    let flagged = keys.flagged(pool).await?;
    let rows = at.into_iter().zip(flagged);
    Ok(rows
        .filter_map(|(i, flagged)| flagged.then_some(i))
        .collect())
}

/// `rows` without those [`on_flagged`], and how many were left out.
pub(crate) async fn retain_shown<T>(
    pool: &PgPool,
    rows: &mut Vec<T>,
    open: impl Fn(&T) -> Option<(&'static str, String, String)>,
) -> sqlx::Result<i64> {
    let hidden = on_flagged(pool, rows.iter().map(open)).await?;
    let mut i = 0;
    rows.retain(|_| {
        i += 1;
        !hidden.contains(&(i - 1))
    });
    Ok(super::casts::len_i64(hidden.len()))
}

/// Takes the order's price off each of a wallet's tokens from the Ethereum
/// subgraph that is flagged, and off all of them while the flags cannot be
/// read: the wallet holds them either way. `open` names a row's contract,
/// token id and price.
pub(crate) async fn hide_prices<T>(
    pool: &PgPool,
    rows: &mut [T],
    open: impl for<'a> Fn(&'a mut T) -> (&'a str, &'a str, &'a mut Option<String>),
) {
    let priced = rows.iter_mut().map(|row| {
        let (contract, token, price) = open(row);
        price.as_ref()?;
        Some(("ethereum", contract.to_lowercase(), token.to_owned()))
    });
    let hidden = on_flagged(pool, priced).await.unwrap_or_else(|e| {
        tracing::warn!(error = %e, "the flags could not be read; prices are left out");
        (0..rows.len()).collect()
    });
    for i in hidden {
        *open(&mut rows[i]).2 = None;
    }
}

/// [`hide_prices`] of a wallet's NAMEs.
pub(crate) async fn hide_name_prices(pool: &PgPool, names: &mut [super::graph::OwnedName]) {
    hide_prices(pool, names, |name| {
        (&name.contract_address, &name.token_id, &mut name.price)
    })
    .await;
}

/// Why a payment is not helped.
#[derive(Debug, thiserror::Error)]
pub enum Refusal {
    #[error("This item is not available for purchase.")]
    Flagged,
    /// The flags can't be read, so nothing says the asset has none.
    #[error("This item can't be checked right now. Try again in a few minutes.")]
    Unchecked(#[source] sqlx::Error),
}

impl From<Refusal> for super::wire::ApiError {
    fn from(refusal: Refusal) -> Self {
        match refusal {
            Refusal::Flagged => Self::http(403, refusal.to_string()),
            Refusal::Unchecked(error) => error.into(),
        }
    }
}

/// Refuses when any of `assets` is flagged, as `conn` sees the table now: a
/// caller that reserves or signs asks on the transaction that does it. Each
/// asset is a few lookups by key.
pub async fn refuse(
    conn: &mut PgConnection,
    assets: impl IntoIterator<Item = AssetId>,
) -> Result<(), Refusal> {
    refused(Keys::of(assets).flagged(conn).await)
}

/// [`refuse`] for a route that signs or prepares outside a transaction.
pub async fn refuse_on_pool(
    pool: &PgPool,
    assets: impl IntoIterator<Item = AssetId>,
) -> Result<(), Refusal> {
    refused(Keys::of(assets).flagged(pool).await)
}

/// [`refuse_on_pool`] for `id`, an item as the federation names it.
pub(super) async fn refuse_fed_item(pool: &PgPool, id: &str) -> Result<(), Refusal> {
    let flagged = sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT COALESCE({}, false)",
        fed_item_flagged_sql("$1::text")
    )))
    .bind(id)
    .fetch_all(pool)
    .await;
    refused(flagged)
}

fn refused(flagged: sqlx::Result<Vec<bool>>) -> Result<(), Refusal> {
    if flagged.map_err(Refusal::Unchecked)?.contains(&true) {
        return Err(Refusal::Flagged);
    }
    Ok(())
}

#[cfg(test)]
#[path = "moderation_tests.rs"]
pub(crate) mod tests;
