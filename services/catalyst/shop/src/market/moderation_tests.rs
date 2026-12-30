//! The shared check's own rules, and that no query of this crate reads a
//! position's table past it. The routes are in `market_tests/moderation.rs`.

use std::collections::BTreeMap;
use std::path::Path;

use super::*;

/// Every position's table and the stored listing legs.
const TABLES: [&str; 10] = [
    "shop.legacy_order",
    "shop.nft_order",
    "shop.nft_bid",
    "signatures.rentals",
    "shop.item_offer",
    "shop.land_listing",
    "shop.account_listing_token",
    "shop.account_listing_offer",
    "shop.trade_listing_legs",
    "shop.fed_actions",
];

/// The reads that name a table without the check, by file: how many, and why
/// none of them shows a position to somebody else than its maker.
const WITHOUT_CHECK: &[(&str, &str, usize, &str)] = &[
    (
        "mana/facts.rs",
        "shop.nft_order",
        1,
        "facts of one payment, which asks refuse",
    ),
    (
        "mana/tracker.rs",
        "shop.nft_order",
        1,
        "settles a sent call",
    ),
    (
        "market/account_listing.rs",
        "shop.account_listing_offer",
        2,
        "the offers of a checked token",
    ),
    (
        "market/account_listing.rs",
        "shop.account_listing_token",
        1,
        "the sellers the build compares",
    ),
    (
        "market/account_listing.rs",
        "shop.nft_order",
        2,
        "the sellers the build compares",
    ),
    (
        "market/admin.rs",
        "shop.fed_actions",
        2,
        "an operator's own target, by its hash",
    ),
    (
        "market/catalog.rs",
        "shop.legacy_order",
        1,
        "the next expiry, for a cache key",
    ),
    (
        "market/catalog.rs",
        "shop.trade_listing_legs",
        1,
        "checked by its own clause",
    ),
    (
        "market/ethereum_sales.rs",
        "shop.nft_bid",
        1,
        "the fold deletes",
    ),
    (
        "market/federation.rs",
        "shop.fed_actions",
        5,
        "one action by its hash, and the feeds, which carry the log whole",
    ),
    (
        "market/item_offer.rs",
        "shop.item_offer",
        11,
        "the summary's build",
    ),
    (
        "market/item_offer.rs",
        "shop.trade_listing_legs",
        8,
        "the summary's build",
    ),
    (
        "market/land_listing.rs",
        "shop.land_listing",
        10,
        "the summary's build and its boundaries",
    ),
    (
        "market/land_listing.rs",
        "shop.nft_order",
        1,
        "the summary's build",
    ),
    (
        "market/land_listing.rs",
        "shop.trade_listing_legs",
        1,
        "the summary's build",
    ),
    (
        "market/land_map.rs",
        "shop.nft_order",
        1,
        "the newest position, for the marks",
    ),
    (
        "market/legacy_order_rebuild.rs",
        "shop.legacy_order",
        3,
        "the fold",
    ),
    (
        "market/legacy_orders.rs",
        "shop.legacy_order",
        3,
        "the fold and its rewinds",
    ),
    (
        "market/nft_index.rs",
        "shop.nft_order",
        2,
        "the rewind and the clear",
    ),
    (
        "market/rentals.rs",
        "signatures.rentals",
        1,
        "the lessor's own, in their signed activity",
    ),
    ("market/sales_index.rs", "shop.nft_bid", 7, "the fold"),
    (
        "market/trade_listing.rs",
        "shop.trade_listing_legs",
        5,
        "the legs' build",
    ),
    (
        "rentals/db.rs",
        "signatures.rentals",
        6,
        "one listing by id, the maker's own, and one checked by its own clause",
    ),
    ("rentals/index.rs", "signatures.rentals", 4, "the fold"),
    (
        "rentals/status.rs",
        "signatures.rentals",
        7,
        "one listing's status",
    ),
];

/// Flags an asset, as the operator route stores it.
pub(crate) async fn flag(pool: &PgPool, network: &str, contract: &str, kind: &str, id: &str) {
    sqlx::query(
        "INSERT INTO shop.moderated_assets (network, contract_address, kind, asset_id, flagged_by) \
         VALUES ($1, lower($2), $3, $4::text::numeric, 'test')",
    )
    .bind(network)
    .bind(contract)
    .bind(kind)
    .bind(id)
    .execute(pool)
    .await
    .unwrap();
}

/// Clears the flags of a contract.
pub(crate) async fn clear(pool: &PgPool, contract: &str) {
    sqlx::query("DELETE FROM shop.moderated_assets WHERE contract_address = lower($1)")
        .bind(contract)
        .execute(pool)
        .await
        .unwrap();
}

fn sources(dir: &Path, out: &mut Vec<std::path::PathBuf>) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        let name = path.file_name().unwrap().to_str().unwrap().to_owned();
        let of_tests = ["test", "tests", "fixtures", "parity", "checks"]
            .iter()
            .any(|word| name.trim_end_matches(".rs").ends_with(word));
        if of_tests {
            continue;
        }
        if path.is_dir() {
            sources(&path, out);
        } else if name.ends_with(".rs") {
            out.push(path);
        }
    }
}

#[test]
fn a_query_names_a_position_table_through_the_check() {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    sources(&src, &mut files);
    let table = regex::Regex::new(r"\b(?:FROM|JOIN)\s+((?:shop|signatures)\.[a-z_]+)").unwrap();
    let tests = regex::Regex::new(
        r"#\[cfg\(test\)\]\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([a-z]+\))? )?mod \w+ \{",
    )
    .unwrap();
    let mut found: BTreeMap<(String, String), usize> = BTreeMap::new();
    for file in &files {
        let text = std::fs::read_to_string(file).unwrap();
        let code = tests.find(&text).map_or(&*text, |m| &text[..m.start()]);
        for name in table.captures_iter(code).map(|c| c[1].to_owned()) {
            if TABLES.contains(&name.as_str()) {
                let file = file.strip_prefix(&src).unwrap().to_str().unwrap();
                *found.entry((file.replace('\\', "/"), name)).or_default() += 1;
            }
        }
    }
    let known: BTreeMap<_, _> = WITHOUT_CHECK
        .iter()
        .map(|(file, table, count, _)| ((file.to_string(), table.to_string()), *count))
        .collect();
    assert_eq!(
        found, known,
        "name a position's table through moderation::shown, or list why the read needs no check"
    );
}

#[tokio::test]
async fn the_check_is_left_out_only_while_the_flags_are_known_to_be_none() {
    let order = || shown(Position::LegacyOrder);
    let contracts = |contracts: Vec<String>, ethereum_item: bool| {
        let flagged = Flagged {
            contracts,
            ethereum_item,
        };
        View::Known(flagged.into(), 1)
    };
    let one = format!("0x{:040x}", 1);
    assert_eq!(
        with_view(contracts(vec![], false), async { order() }).await,
        "shop.legacy_order"
    );
    let copies = "JOIN shop.nft n ON";
    for ethereum_item in [false, true] {
        let named = with_view(contracts(vec![one.clone()], ethereum_item), async {
            order()
        })
        .await;
        assert!(
            named.contains(&format!("p.contract_address = ANY('{{{one}}}'::text[])"))
                && named.contains(copies) == ethereum_item,
            "{named}"
        );
    }
    let many = (0..=MAX_NAMED).map(|n| format!("0x{n:040x}")).collect();
    for view in [contracts(many, true), View::Unknown] {
        let asks = with_view(view, async { order() }).await;
        assert!(
            asks.contains("p.contract_address IN (SELECT f.contract_address")
                && asks.contains(copies),
            "{asks}"
        );
    }
    assert_eq!(own(async { order() }).await, "shop.legacy_order");
    // The other forms of the check are left out by the same rule.
    with_view(contracts(vec![], false), async {
        assert_eq!(shown(Position::FedAction), "shop.fed_actions");
        assert_eq!(store_sells_sql(), "search_is_store_minter");
        assert_eq!(rental_hidden_sql("r"), None);
        assert_eq!(and_rental_shown("r"), "");
    })
    .await;
}

#[tokio::test]
async fn a_process_keeps_the_flags_it_confirmed_and_drops_them_after_a_write() {
    let Some(db) = super::super::tests::support::OwnDb::create("flags_kept").await else {
        return;
    };
    let named = |view: View| match view {
        View::Known(flagged, revision) => Some((flagged.contracts.clone(), revision)),
        _ => None,
    };
    let contract = format!("0x{:040x}", 7);
    let flags = Flags::default();
    assert!(matches!(flags.view(), View::Unknown), "nothing read yet");
    flags.refresh(&db.pool).await.unwrap();
    assert_eq!(named(flags.view()), Some((vec![], 0)));
    assert!(flags.confirm(Some(0)));

    flag(&db.pool, "matic", &contract, "token", "1").await;
    let revision: i64 = sqlx::query_scalar(AssertSqlSafe(format!("SELECT {REVISION_SQL}")))
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert!(revision > 0 && !flags.confirm(Some(revision)), "a new flag");
    flags.refresh(&db.pool).await.unwrap();
    assert_eq!(named(flags.view()), Some((vec![contract], revision)));

    flags.forget();
    assert!(matches!(flags.view(), View::Unknown), "dropped by a write");
    flags.refresh(&db.pool).await.unwrap();
    flags.held.write().confirmed = Instant::now().checked_sub(CURRENT_FOR);
    assert!(matches!(flags.view(), View::Unknown), "no longer confirmed");
    db.drop().await;
}

/// Rows a subgraph answered leave out the open ones on a flagged token,
/// whatever the reader knows of the flags, and keep the finished ones.
#[tokio::test]
async fn rows_of_a_subgraph_leave_out_open_positions_on_a_flagged_token() {
    let Some(db) = super::super::tests::support::OwnDb::create("flags_rows").await else {
        return;
    };
    let contract = format!("0x{:040x}", 8);
    let copy_of = |item: u32| (alloy_primitives::U256::from(item) << 216u32).to_string();
    let rows = [
        ("open", copy_of(3)),
        ("sold", copy_of(3)),
        ("open", copy_of(4)),
    ];
    let kept = async |view: View| {
        let mut left = rows.to_vec();
        let read = retain_shown(&db.pool, &mut left, |(status, token)| {
            (*status == "open").then(|| ("matic", contract.clone(), token.clone()))
        });
        (with_view(view, read).await.unwrap(), left)
    };
    flag(&db.pool, "matic", &contract, "item", "3").await;
    let view = view_on(&mut db.pool.acquire().await.unwrap())
        .await
        .unwrap();
    for view in [view, View::Unknown] {
        assert_eq!(kept(view).await, (1, rows[1..].to_vec()));
    }
    assert_eq!(kept(View::Own).await, (0, rows.to_vec()));
    clear(&db.pool, &contract).await;
    assert_eq!(kept(View::Unknown).await, (0, rows.to_vec()));
    db.drop().await;
}

/// A wallet's NAMEs keep their prices without a query while nothing is
/// flagged, and are listed without any while the flags cannot be read.
#[tokio::test]
async fn names_are_listed_without_prices_while_the_flags_cannot_be_read() {
    let pool = PgPool::connect_lazy("postgres://postgres@127.0.0.1:1/postgres").unwrap();
    pool.close().await;
    let names: Vec<_> = [Some("5"), None]
        .map(|price| super::super::graph::OwnedName {
            name: "alpha".into(),
            contract_address: "0xNames".into(),
            token_id: "9".into(),
            price: price.map(str::to_owned),
        })
        .into();
    let shown = async |view: View| {
        let mut shown = names.clone();
        with_view(view, hide_name_prices(&pool, &mut shown)).await;
        shown
    };
    let nothing = View::Known(Flagged::default().into(), 1);
    assert_eq!(shown(nothing).await, names);
    let unpriced = shown(View::Unknown).await;
    assert_eq!(unpriced.len(), 2);
    assert!(unpriced.iter().all(|name| name.price.is_none()));
}
