//! The default Account on-sale page (an owner's on-sale NFTs, newest first)
//! from `shop.account_listing_token` and `shop.account_listing_offer`: rows
//! of source facts that every source commit keeps (schema 35). This reader
//! applies the clocks, cursors and flags on its own snapshot, walks the
//! seller's rows in page order and stops at the page and at the capped total.
use anyhow::{Context, Result, bail, ensure};
use chrono::{DateTime, NaiveDateTime, Utc};
use sqlx::{PgConnection, PgPool, Row as _};
use std::time::{Duration, Instant};

use super::chain_walk::ChainNet;
use crate::chain_index::catalogue::{MAX_CLOCK_SKEW, READY_WINDOW, published_sql_on};
use crate::land_authz::{LAND_MAINNET, LAND_SEPOLIA};

/// The public total's cap; the reader counts one past it.
const TOTAL_CAP: i64 = 100_000;
/// Token keys per build page.
const BUILD_PAGE: i32 = 1024;
/// Token keys per prune batch.
const PRUNE_BATCH: i32 = 512;
/// How often the pruner runs, and how far behind now its watermark stays: a
/// page read at a clock older than the watermark reads the exact page.
const PRUNE_INTERVAL: Duration = Duration::from_secs(600);
const PRUNE_MARGIN: chrono::Duration = chrono::Duration::hours(1);
/// How often unreferenced missing entries (left by a catalogue writer at
/// REPEATABLE READ or SERIALIZABLE) are recomputed: while one exists, pages
/// take the wide reader.
const MISSING_INTERVAL: Duration = Duration::from_secs(60);

/// The deployment constants the writer reads, written by a build start. The
/// reader serves only while they equal this binary's.
#[derive(Debug, PartialEq, Eq)]
struct Constants {
    registrar: String,
    land_registry: String,
    estate_registry: String,
    land_backed: Vec<String>,
    eth_chain: i64,
    matic_chain: i64,
    /// `network|chain|address|requires_digest|bit`, in that order.
    venues: Vec<String>,
}

fn constants() -> Constants {
    let (eth_chain, matic_chain) = super::catalog::served_chains();
    let mut venues = Vec::new();
    let mut bit = 1i32;
    for (net, chain) in [
        (ChainNet::Ethereum, eth_chain),
        (ChainNet::Matic, matic_chain),
    ] {
        for &(address, _, requires_digest) in super::trade_events::deployments(chain) {
            venues.push(format!(
                "{}|{chain}|{address}|{requires_digest}|{bit}",
                net.db_name()
            ));
            bit <<= 1;
        }
    }
    Constants {
        registrar: super::nft_index::DCL_REGISTRAR.to_owned(),
        land_registry: LAND_MAINNET.land_registry.to_owned(),
        estate_registry: LAND_MAINNET.estate_registry.to_owned(),
        land_backed: [LAND_MAINNET, LAND_SEPOLIA]
            .iter()
            .flat_map(|n| [n.land_registry.to_owned(), n.estate_registry.to_owned()])
            .collect(),
        eth_chain,
        matic_chain,
        venues,
    }
}

/// The exact reader remains available before the first build, during a
/// rebuild and after a rollback.
pub(super) enum Mode {
    /// Serving the build of this epoch.
    Serving(i64),
    Exact(&'static str),
}

/// Whether the rows serve a page read at `instant` on this snapshot.
pub(super) async fn mode(conn: &mut PgConnection, instant: DateTime<Utc>) -> sqlx::Result<Mode> {
    let row = sqlx::query(
        "SELECT s.built, s.serving, s.epoch, s.registrar, s.land_registry, s.estate_registry, s.land_backed,
                s.eth_chain, s.matic_chain,
                (SELECT coalesce(array_agg(format('%s|%s|%s|%s|%s', v.network, v.chain_id, v.address, v.requires_digest::text, v.bit)
                                 ORDER BY v.bit), '{}') FROM shop.account_listing_venue v) AS venues,
                (SELECT p.before FROM shop.account_listing_pruned p WHERE p.singleton) AS pruned_before
         FROM shop.account_listing_state s WHERE s.singleton",
    )
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(Mode::Exact("pre_cutover"));
    };
    if !row.get::<bool, _>("built") {
        return Ok(Mode::Exact("pre_cutover"));
    }
    if !row.get::<bool, _>("serving") {
        return Ok(Mode::Exact("rollback"));
    }
    let stored = Constants {
        registrar: row
            .get::<Option<String>, _>("registrar")
            .unwrap_or_default(),
        land_registry: row
            .get::<Option<String>, _>("land_registry")
            .unwrap_or_default(),
        estate_registry: row
            .get::<Option<String>, _>("estate_registry")
            .unwrap_or_default(),
        land_backed: row
            .get::<Option<Vec<String>>, _>("land_backed")
            .unwrap_or_default(),
        eth_chain: row.get::<Option<i64>, _>("eth_chain").unwrap_or_default(),
        matic_chain: row.get::<Option<i64>, _>("matic_chain").unwrap_or_default(),
        venues: row.get("venues"),
    };
    // The rows' chains are the mainnet ones (the Account page is mainnet only).
    if stored != constants()
        || super::catalog::served_chains()
            != (ChainNet::Ethereum.chain_id(), ChainNet::Matic.chain_id())
    {
        return Ok(Mode::Exact("configuration_cutover"));
    }
    // Rows expired by the watermark may be gone: an older page clock reads
    // the exact page. The detail instant is never older than the page clock.
    let pruned: Option<NaiveDateTime> = row.get("pruned_before");
    if pruned.is_some_and(|before| page_clock(instant) < before) {
        return Ok(Mode::Exact("pruned_clock"));
    }
    Ok(Mode::Serving(row.get("epoch")))
}

pub(super) struct Fallback(pub &'static str, pub Instant);
impl Drop for Fallback {
    fn drop(&mut self) {
        tracing::info!(
            reason = self.0,
            latency_ms = self.1.elapsed().as_secs_f64() * 1000.0,
            "Account on-sale page used the exact reader"
        );
    }
}

/// The page's clock: the request instant at millisecond precision, as the
/// exact page binds it.
fn page_clock(instant: DateTime<Utc>) -> NaiveDateTime {
    DateTime::from_timestamp_millis(instant.timestamp_millis())
        .unwrap_or_default()
        .naive_utc()
}

/// One row of the page, in page order.
pub(super) struct Key {
    pub chain_id: i64,
    pub source: String,
    pub contract: String,
    pub token_id: String,
    pub minted_at: i64,
    pub legacy_sold_at: Option<i64>,
}

/// The cursors, flags and index bumps a decision reads, once per statement:
/// `now` the clock (a timestamp parameter), `seller` and `venue` the signers
/// whose index bumps apply (text parameters).
fn scalars_sql(now: &str, seller: &str, venue: &str) -> String {
    let (eth, matic) = super::catalog::served_chains();
    let published = published_sql_on("c", now, eth, matic);
    let trade_cursors = super::trade_events::trade_cursors_sql(now);
    let bumps = |net: &str, cursor: &str, signer: &str| {
        format!(
            "CASE WHEN {cursor}.caught_up THEN 0::smallint ELSE (
               SELECT coalesce(bit_or(v.bit), 0)::smallint FROM shop.account_listing_venue v
               WHERE v.network = '{net}' AND EXISTS (
                   SELECT FROM shop.trade_event e
                   WHERE e.network = '{net}' AND e.marketplace_address = v.address
                     AND e.block_number > {cursor}.folded_block AND e.new_index IS NOT NULL
                     AND (e.kind = 'contract_index_increased'
                          OR (e.kind = 'signer_index_increased' AND e.caller = {signer})))) END"
        )
    };
    format!(
        "SELECT ne.folded_block AS nft_eth, nm.folded_block AS nft_matic,
                te.folded_block AS t_eth, tm.folded_block AS t_matic,
                coalesce(te.caught_up, false) AS c_eth, coalesce(tm.caught_up, false) AS c_matic,
                lf.folded_block AS land_fold,
                {b_eth} AS b_eth, {b_matic} AS b_matic, {b_eth_venue} AS b_eth_venue,
                -- `refold_owed OR backfill pending`, one partial index per arm.
                (SELECT coalesce(array_agg(w.network || ':' || w.contract_address), '{{}}') FROM (
                   SELECT f.network, f.contract_address FROM shop.nft_contract f
                   WHERE f.network IN ('ethereum', 'matic') AND f.backfill_from_block IS NOT NULL
                     AND (f.refold_owed OR ({backfill}))
                   UNION ALL
                   SELECT f.network, f.contract_address FROM shop.nft_contract f
                   WHERE f.network IN ('ethereum', 'matic') AND f.refold_owed AND f.backfill_from_block IS NULL) w) AS flagged,
                (SELECT coalesce(array_agg(m.item_key), '{{}}') FROM shop.account_listing_missing m) AS missing
         FROM (SELECT 1) one
         LEFT JOIN LATERAL (SELECT c.folded_block FROM shop.chain_cursor c
                            WHERE c.indexer = 'nft' AND c.network = 'ethereum' AND {published}) ne ON true
         LEFT JOIN LATERAL (SELECT c.folded_block FROM shop.chain_cursor c
                            WHERE c.indexer = 'nft' AND c.network = 'matic' AND {published}) nm ON true
         LEFT JOIN LATERAL (SELECT c.folded_block, c.caught_up FROM ({trade_cursors}) c
                            WHERE c.network = 'ethereum' AND c.chain_id = {eth}) te ON true
         LEFT JOIN LATERAL (SELECT c.folded_block, c.caught_up FROM ({trade_cursors}) c
                            WHERE c.network = 'matic' AND c.chain_id = {matic}) tm ON true
         LEFT JOIN LATERAL (SELECT c.folded_block FROM land_authz.index_cursor c
                            WHERE c.network = '{land_network}' AND c.land_registry = '{land}'
                              AND c.estate_registry = '{estate}' AND c.full_replay_started
                              AND c.folded_block IS NOT NULL
                              AND c.folded_at BETWEEN {now} - interval '{window} seconds'
                                                  AND {now} + interval '{skew} seconds') lf ON true",
        b_eth = bumps("ethereum", "te", seller),
        b_matic = bumps("matic", "tm", seller),
        b_eth_venue = bumps("ethereum", "te", venue),
        backfill = super::nft_index::BACKFILL_PENDING_SQL,
        land_network = LAND_MAINNET.network,
        land = LAND_MAINNET.land_registry,
        estate = LAND_MAINNET.estate_registry,
        window = READY_WINDOW.num_seconds(),
        skew = MAX_CLOCK_SKEW.num_seconds(),
    )
}

fn address_key(address: &str) -> String {
    format!("decode('{}', 'hex')", address.trim_start_matches("0x"))
}

/// `eth` or `matic` of the scalars `sc`, by token row `q`'s chain.
fn by_chain(eth: &str, matic: &str) -> String {
    format!("CASE q.chain_id WHEN 1 THEN sc.{eth} ELSE sc.{matic} END")
}

/// The v3 backing proof of token row `q` (the sent asset's: its LAND right on
/// a LAND or Estate registry, else its NFT row) against the scalars `sc`;
/// `wide` also refuses a flagged contract (heap columns of `q`).
fn backing_sql(wide: bool) -> String {
    let land_backed = [LAND_MAINNET, LAND_SEPOLIA]
        .iter()
        .flat_map(|n| [address_key(n.land_registry), address_key(n.estate_registry)])
        .collect::<Vec<_>>()
        .join(", ");
    let land_served = format!(
        "{}, {}",
        address_key(LAND_MAINNET.land_registry),
        address_key(LAND_MAINNET.estate_registry)
    );
    let nft_fold = by_chain("nft_eth", "nft_matic");
    let flagged = if wide {
        " AND NOT ((q.network || ':' || q.contract) = ANY (sc.flagged))"
    } else {
        ""
    };
    format!(
        "(q.backing_owner_match AND {t_fold} IS NOT NULL
          AND CASE WHEN q.chain_id = 1 AND q.contract_key IN ({land_backed})
                   THEN q.contract_key IN ({land_served}) AND sc.land_fold IS NOT NULL
                        AND q.transferred_block <= sc.land_fold AND coalesce(q.max_transfer_block, -1) <= sc.land_fold
                   ELSE {nft_fold} IS NOT NULL AND q.transferred_block <= {nft_fold}
                        AND coalesce(q.max_transfer_block, -1) <= {nft_fold}{flagged} END)",
        t_fold = by_chain("t_eth", "t_matic"),
    )
}

/// Whether offer `o` of token row `q` passes the dynamic trade clauses at
/// `now` and `since`, with `bumped` the venue bits whose index moved.
fn offer_live_sql(now: &str, since: &str, bumped: &str) -> String {
    let t_fold = by_chain("t_eth", "t_matic");
    let caught = by_chain("c_eth", "c_matic");
    format!(
        "o.expires_at > {now} AND o.effective_since <= {now} AND o.verdict_block <= {t_fold}
         AND ({caught} OR (coalesce(o.excl_block, -1) <= {t_fold} AND (o.venue_bit & {bumped}) = 0))
         AND ({since}::timestamp IS NULL OR o.mirrored_from IS NULL OR o.mirrored_at >= {since}::timestamp)"
    )
}

/// The pieces of token row `q`'s decision (`custody`: the venue's index
/// bumps): the legacy alternative; the v3 one's base (an unexpired offer and
/// the backing proof), its bounds witness, and the exact probe of the offers
/// through the packed probe index.
struct Decision {
    legacy: String,
    v3_base: String,
    witness: String,
    probe: String,
}

fn decision(now_ms: &str, now: &str, since: &str, wide: bool, custody: bool) -> Decision {
    let t_fold = by_chain("t_eth", "t_matic");
    let caught = by_chain("c_eth", "c_matic");
    let bumped = if custody {
        "sc.b_eth_venue".to_owned()
    } else {
        by_chain("b_eth", "b_matic")
    };
    Decision {
        legacy: format!("coalesce(q.legacy_expires_ms > {now_ms}, false)"),
        v3_base: format!("(q.v3_max_expires > {now} AND {})", backing_sql(wide)),
        witness: format!(
            "coalesce(q.v3_max_effective <= {now} AND q.v3_max_verdict <= {t_fold}
                      AND ({caught} OR (coalesce(q.v3_max_excl, -1) <= {t_fold} AND (q.v3_venue_mask & {bumped}) = 0))
                      AND ({since}::timestamp IS NULL OR NOT q.v3_any_mirrored), false)"
        ),
        probe: format!(
            "EXISTS (SELECT FROM shop.account_listing_offer o
                     WHERE (o.seller, o.chain_id, o.contract_key, o.token_id) = (q.seller, q.chain_id, q.contract_key, q.token_id)
                       AND {})",
            offer_live_sql(now, since, &bumped).replace("o.mirrored_from IS NULL", "NOT o.mirrored")
        ),
    }
}

impl Decision {
    fn sql(&self) -> String {
        format!(
            "({} OR ({} AND ({} OR {})))",
            self.legacy, self.v3_base, self.witness, self.probe
        )
    }
}

/// The scalars a page statement binds after its seven parameters, in order,
/// with their types: read by [`scalars_sql`] on the same snapshot first, so
/// the statement holds no CTE scan and its total can run in parallel.
const PAGE_SCALARS: [(&str, &str); 12] = [
    ("nft_eth", "bigint"),
    ("nft_matic", "bigint"),
    ("t_eth", "bigint"),
    ("t_matic", "bigint"),
    ("c_eth", "boolean"),
    ("c_matic", "boolean"),
    ("land_fold", "bigint"),
    ("b_eth", "smallint"),
    ("b_matic", "smallint"),
    ("b_eth_venue", "smallint"),
    ("flagged", "text[]"),
    ("missing", "text[]"),
];

/// `sql` with each `sc.<scalar>` as its bound parameter ($8 onwards).
fn bind_scalars(sql: &str) -> String {
    let mut out = sql.to_owned();
    // Longest names first: `b_eth_venue` before `b_eth`.
    let mut order: Vec<(usize, &(&str, &str))> = PAGE_SCALARS.iter().enumerate().collect();
    order.sort_by_key(|(_, (name, _))| std::cmp::Reverse(name.len()));
    for (i, (name, ty)) in order {
        out = out.replace(&format!("sc.{name}"), &format!("${}::{ty}", i + 8));
    }
    debug_assert!(!out.contains("sc."), "{out}");
    out
}

/// The page and capped total statement. Parameters: $1 seller, $2 page clock
/// (ms), $3 page clock, $4 mirrored-since, $5 rentals venue, $6 admitted
/// custody keys (`contract-token`), $7 admitted kind codes, then
/// [`PAGE_SCALARS`]. `wide` applies the flagged contracts and the missing
/// catalogue keys per row; the narrow statement reads the page indexes alone.
///
/// The page walks each input in page order and stops at 24. The total walks
/// the direct rows' parallel-safe part (legacy, backing, bounds) in a
/// subquery a parallel index-only scan can serve, and applies the
/// correlated offer probe above it: that probe is parallel-restricted.
fn page_sql(wide: bool) -> String {
    let direct = decision("$2", "$3", "$4", wide, false);
    let custody = decision("$2", "$3", "$4", wide, true);
    let missing = if wide {
        " AND NOT (q.kind_code = 0 AND q.item_key = ANY (sc.missing))"
    } else {
        ""
    };
    let seller = "shop.account_listing_address($1)";
    let venue = "CASE WHEN cardinality($6::text[]) > 0
                      AND shop.account_listing_address($1) <> shop.account_listing_address($5)
                 THEN shop.account_listing_address($5) END";
    let rows = format!(
        "q.seller = {seller} AND q.owner_match AND q.kind_code = ANY ($7::smallint[]){missing}"
    );
    bind_scalars(&format!(
        "WITH direct AS NOT MATERIALIZED (
           SELECT q.chain_id, q.contract_key, q.token_id, q.kind_code, q.minted
           FROM shop.account_listing_token q WHERE {rows} AND {direct_sql}),
         custody AS NOT MATERIALIZED (
           SELECT q.chain_id, q.contract_key, q.token_id, q.kind_code, q.minted
           FROM unnest($6::text[]) ck
           -- One primary-key probe per admitted key (OFFSET 0 keeps it per key).
           CROSS JOIN LATERAL (SELECT r.* FROM shop.account_listing_token r
               WHERE (r.seller, r.network, r.contract, r.token_id, r.kind)
                   = ({venue}, 'ethereum', split_part(ck, '-', 1), split_part(ck, '-', 2)::numeric, 'land')
               OFFSET 0) q
           WHERE q.owner_match AND 1 = ANY ($7::smallint[]) AND {custody_sql}),
         page AS (
           SELECT m.* FROM (
             (SELECT * FROM direct d ORDER BY d.minted DESC NULLS LAST, d.contract_key, d.token_id, d.chain_id, d.kind_code LIMIT 24)
             UNION ALL
             (SELECT * FROM custody c ORDER BY c.minted DESC NULLS LAST, c.contract_key, c.token_id, c.chain_id, c.kind_code LIMIT 24)) m
           ORDER BY m.minted DESC NULLS LAST, m.contract_key, m.token_id, m.chain_id, m.kind_code LIMIT 24),
         total AS (
           SELECT count(*) AS n FROM (SELECT 1 FROM (
             SELECT 1 FROM (
               SELECT q.seller, q.chain_id, q.contract_key, q.token_id, {legacy} AS legacy_ok, {v3_base} AS v3_base,
                      {witness} AS witness
               FROM shop.account_listing_token q WHERE {rows} AND ({legacy} OR {v3_base}) OFFSET 0) q
             WHERE q.legacy_ok OR (q.v3_base AND (q.witness OR {probe}))
             UNION ALL SELECT 1 FROM custody) u LIMIT {limit}) x)
         SELECT total.n AS total, p.chain_id::bigint AS chain_id,
                shop.account_listing_address_text(p.contract_key) AS contract, p.token_id::text AS token_id,
                CASE p.kind_code WHEN 0 THEN 'collection' WHEN 1 THEN 'land' ELSE 'name' END AS kind, p.minted,
                CASE WHEN p.kind_code = 1 THEN (
                    SELECT max(s.block_time) FROM shop.nft_event s
                    WHERE s.network = 'ethereum' AND s.contract_address = shop.account_listing_address_text(p.contract_key)
                      AND s.token_id = p.token_id AND s.kind = 'order_successful') END AS legacy_sold_at
         FROM total LEFT JOIN page p ON true
         ORDER BY p.minted DESC NULLS LAST, p.contract_key, p.token_id, p.chain_id, p.kind_code",
        direct_sql = direct.sql(),
        custody_sql = custody.sql(),
        legacy = direct.legacy,
        v3_base = direct.v3_base,
        witness = direct.witness,
        probe = direct.probe,
        limit = TOTAL_CAP + 1,
    ))
}

/// The first 24 keys of `seller`'s on-sale page at `instant` and its total,
/// capped at 100,000: `sources` the admitted page sources, `custody` the
/// admitted LAND custody keys (`contract-token`) of the rentals venue. Two
/// statements on the caller's snapshot: the scalars, then the page.
pub(super) async fn page_keys(
    conn: &mut PgConnection,
    seller: &str,
    sources: super::nft_reads::Sources,
    custody: &[String],
    instant: DateTime<Utc>,
    since: Option<NaiveDateTime>,
) -> sqlx::Result<(Vec<Key>, i64)> {
    let mut kinds: Vec<i16> = Vec::new();
    if sources.collections {
        kinds.push(0);
    }
    if sources.land {
        kinds.push(1);
    }
    if sources.names {
        kinds.push(2);
    }
    let now = page_clock(instant);
    let rentals = crate::rentals::index::RENTALS_MAINNET;
    let sc = sqlx::query(sqlx::AssertSqlSafe(scalars_sql("$1", "$2", "$3")))
        .bind(now)
        .bind(seller)
        .bind(rentals)
        .fetch_one(&mut *conn)
        .await?;
    let flagged: Vec<String> = sc.get("flagged");
    let missing: Vec<String> = sc.get("missing");
    let wide = !flagged.is_empty() || !missing.is_empty();
    // The planner costs no cold I/O, so a large seller's total walk would
    // stay serial: free parallel setup and tuples for this statement only.
    // A small seller's index range stays under min_parallel_index_scan_size
    // and serial. The caller's values come back after it (transaction-local).
    let (setup, tuple): (String, String) = sqlx::query_as(
        "SELECT current_setting('parallel_setup_cost'), current_setting('parallel_tuple_cost')",
    )
    .fetch_one(&mut *conn)
    .await?;
    sqlx::query("SELECT set_config('parallel_setup_cost', '0', true), set_config('parallel_tuple_cost', '0', true)")
        .execute(&mut *conn)
        .await?;
    let rows = sqlx::query(sqlx::AssertSqlSafe(page_sql(wide)))
        .bind(seller)
        .bind(instant.timestamp_millis())
        .bind(now)
        .bind(since)
        .bind(rentals)
        .bind(custody)
        .bind(&kinds)
        .bind(sc.get::<Option<i64>, _>("nft_eth"))
        .bind(sc.get::<Option<i64>, _>("nft_matic"))
        .bind(sc.get::<Option<i64>, _>("t_eth"))
        .bind(sc.get::<Option<i64>, _>("t_matic"))
        .bind(sc.get::<bool, _>("c_eth"))
        .bind(sc.get::<bool, _>("c_matic"))
        .bind(sc.get::<Option<i64>, _>("land_fold"))
        .bind(sc.get::<i16, _>("b_eth"))
        .bind(sc.get::<i16, _>("b_matic"))
        .bind(sc.get::<i16, _>("b_eth_venue"))
        .bind(flagged)
        .bind(missing)
        .fetch_all(&mut *conn)
        .await?;
    // (On an error the transaction is over, and its local settings with it.)
    sqlx::query("SELECT set_config('parallel_setup_cost', $1, true), set_config('parallel_tuple_cost', $2, true)")
        .bind(setup)
        .bind(tuple)
        .execute(&mut *conn)
        .await?;
    let total = rows
        .first()
        .map_or(0, |r| r.get::<i64, _>("total"))
        .min(TOTAL_CAP);
    let keys = rows
        .iter()
        .filter(|r| r.get::<Option<String>, _>("contract").is_some())
        .map(|r| Key {
            chain_id: r.get("chain_id"),
            source: r.get("kind"),
            contract: r.get("contract"),
            token_id: r.get("token_id"),
            minted_at: r.get::<Option<i64>, _>("minted").unwrap_or_default(),
            legacy_sold_at: r.get("legacy_sold_at"),
        })
        .collect();
    Ok((keys, total))
}

/// The newest open v3 listing of each `(network, contract, token, owner)`,
/// signed by that owner, at the detail `instant` and `since`: the order a row
/// without a legacy one carries, as `orders::open_trade_orders_on` answers.
pub(super) async fn trade_orders(
    conn: &mut PgConnection,
    instant: NaiveDateTime,
    since: Option<NaiveDateTime>,
    wanted: &[(String, String, String, String)],
) -> sqlx::Result<std::collections::HashMap<(String, String, String), super::orders::Order>> {
    if wanted.is_empty() {
        return Ok(Default::default());
    }
    let (mut nets, mut addrs, mut tokens, mut owners) =
        (Vec::new(), Vec::new(), Vec::new(), Vec::new());
    for (net, addr, tok, owner) in wanted {
        nets.push(net.as_str());
        addrs.push(addr.as_str());
        tokens.push(tok.as_str());
        owners.push(owner.as_str());
    }
    let scalars = scalars_sql("$1", "NULL::text", "NULL::text");
    let rows = sqlx::query(sqlx::AssertSqlSafe(format!(
        "WITH sc AS MATERIALIZED ({scalars}),
         wanted AS (SELECT DISTINCT * FROM unnest($3::text[], $4::text[], $5::text[], $6::text[]) k(net, addr, tok, owner)
                    WHERE k.tok ~ '^(0|[1-9][0-9]{{0,77}})$')
         SELECT k.net, k.addr, k.tok, w.trade_id::text AS id, w.marketplace AS marketplace_address, w.contract AS nft_address,
                w.token_id::text AS token_id, w.amount::text AS price, shop.account_listing_address_text(w.seller) AS owner,
                w.beneficiary AS payee, (extract(epoch FROM w.created_at) * 1000)::bigint AS created_at,
                (extract(epoch FROM w.expires_at) * 1000)::bigint AS expires_at, upper(w.network) AS network,
                w.chain_id::bigint AS chain_id, mod(w.token_id, {shift}::numeric)::text AS issued_id
         FROM wanted k CROSS JOIN sc
         CROSS JOIN LATERAL (SELECT t.* FROM shop.account_listing_token t
             WHERE (t.seller, t.network, t.contract, t.token_id) = (shop.account_listing_address(k.owner), k.net, k.addr, k.tok::numeric)
             ORDER BY t.kind LIMIT 1) q
         -- The owner's index bumps on the row's network, read only while its cursor is not caught up.
         CROSS JOIN LATERAL (SELECT CASE WHEN {caught} THEN 0::smallint ELSE (
             SELECT coalesce(bit_or(v.bit), 0)::smallint FROM shop.account_listing_venue v
             WHERE v.network = q.network AND EXISTS (
                 SELECT FROM shop.trade_event e
                 WHERE e.network = q.network AND e.marketplace_address = v.address
                   AND e.block_number > {t_fold} AND e.new_index IS NOT NULL
                   AND (e.kind = 'contract_index_increased'
                        OR (e.kind = 'signer_index_increased' AND e.caller = k.owner)))) END AS bumped) b
         CROSS JOIN LATERAL (SELECT o.* FROM shop.account_listing_offer o
             WHERE (o.seller, o.network, o.contract, o.token_id) = (q.seller, q.network, q.contract, q.token_id)
               AND {live}
             ORDER BY o.created_at DESC, o.trade_id::text, o.amount, o.beneficiary LIMIT 1) w
         WHERE {backing}",
        shift = super::catalog::ITEM_ID_SHIFT,
        caught = by_chain("c_eth", "c_matic"),
        t_fold = by_chain("t_eth", "t_matic"),
        live = offer_live_sql("$1", "$2", "b.bumped"),
        backing = backing_sql(true),
    )))
    .bind(instant)
    .bind(since)
    .bind(nets)
    .bind(addrs)
    .bind(tokens)
    .bind(owners)
    .fetch_all(conn)
    .await?;
    Ok(rows
        .iter()
        .map(|r| {
            (
                (r.get("net"), r.get("addr"), r.get("tok")),
                super::orders::trade_row_order(r),
            )
        })
        .collect())
}

/// Build the rows from the sources and mark them built. The first build
/// turns capture on; every build recomputes every key with an open order or
/// an NFT order's sent leg, page by page under the writers' identities.
/// Returns the build's epoch.
pub async fn build(pool: &PgPool) -> Result<i64> {
    // Detach the lock-owning connection so a cancelled build drops its
    // session lock before another can start.
    let mut lock = pool.acquire().await?.detach();
    let locked: bool = sqlx::query_scalar(
        "SELECT pg_try_advisory_lock(hashtextextended('shop.account_listing_build', 0))",
    )
    .fetch_one(&mut lock)
    .await?;
    ensure!(locked, "another Account listing build is already running");
    let c = constants();
    let (build_id, epoch) = {
        let mut attempt = 0;
        loop {
            let mut tx = pool.begin().await?;
            let started: sqlx::Result<(i64, i64)> = sqlx::query_as(
                "SELECT build_id, epoch FROM shop.account_listing_begin($1, $2, $3, $4, $5, $6)",
            )
            .bind(&c.registrar)
            .bind(&c.land_registry)
            .bind(&c.estate_registry)
            .bind(&c.land_backed)
            .bind(c.eth_chain)
            .bind(c.matic_chain)
            .fetch_one(&mut *tx)
            .await;
            match started {
                Ok(ids) => {
                    sqlx::query("DELETE FROM shop.account_listing_venue")
                        .execute(&mut *tx)
                        .await?;
                    for venue in &c.venues {
                        let parts: Vec<&str> = venue.split('|').collect();
                        sqlx::query(
                            "INSERT INTO shop.account_listing_venue (network, chain_id, address, requires_digest, bit)
                             VALUES ($1, $2::bigint, $3, $4::boolean, $5::smallint)",
                        )
                        .bind(parts[0])
                        .bind(parts[1])
                        .bind(parts[2])
                        .bind(parts[3])
                        .bind(parts[4])
                        .execute(&mut *tx)
                        .await?;
                    }
                    tx.commit().await?;
                    break ids;
                }
                // A source writer is in flight: the start takes no wait.
                Err(e)
                    if e.as_database_error().and_then(|d| d.code()).as_deref() == Some("55P03")
                        && attempt < 60 =>
                {
                    attempt += 1;
                    tx.rollback().await?;
                    tokio::time::sleep(Duration::from_millis(500)).await;
                }
                Err(e) => return Err(e).context("starting the Account listing build"),
            }
        }
    };
    let mut cursor = String::new();
    loop {
        let mut tx = pool.begin().await?;
        let next: sqlx::Result<Option<String>> =
            sqlx::query_scalar("SELECT shop.account_listing_build_page($1, $2, $3, $4)")
                .bind(build_id)
                .bind(epoch)
                .bind(&cursor)
                .bind(BUILD_PAGE)
                .fetch_one(&mut *tx)
                .await;
        let next = match next {
            Ok(next) => next,
            Err(e) => return Err(e).context("an Account listing build page"),
        };
        // The commit phase recomputes the page's keys.
        match tx.commit().await {
            Ok(()) => {}
            Err(e) if e.as_database_error().and_then(|d| d.code()).as_deref() == Some("40001") => {
                continue;
            }
            Err(e) => return Err(e).context("committing an Account listing build page"),
        }
        match next {
            Some(key) => cursor = key,
            None => break,
        }
    }
    let finished: bool = sqlx::query_scalar("SELECT shop.account_listing_build_finish($1, $2)")
        .bind(build_id)
        .bind(epoch)
        .fetch_one(pool)
        .await?;
    if !finished {
        bail!("the Account listing build {build_id} was superseded");
    }
    Ok(epoch)
}

/// Serve the built rows of `epoch`.
pub async fn activate(pool: &PgPool, epoch: i64) -> Result<()> {
    let updated = sqlx::query(
        "UPDATE shop.account_listing_state SET serving = true WHERE singleton AND built AND epoch = $1",
    )
    .bind(epoch)
    .execute(pool)
    .await?
    .rows_affected();
    ensure!(
        updated == 1,
        "Account listing epoch {epoch} is not the built one"
    );
    Ok(())
}

/// Stop serving: the exact reader answers; capture continues.
pub async fn deactivate(pool: &PgPool) -> Result<()> {
    sqlx::query("UPDATE shop.account_listing_state SET serving = false WHERE singleton")
        .execute(pool)
        .await?;
    Ok(())
}

/// The periodic pruner: once capture is on, rows and offers expired
/// [`PRUNE_MARGIN`] ago go ([`prune`]); unreferenced missing entries are
/// recomputed every [`MISSING_INTERVAL`] ([`recompute_missing`]).
pub(super) fn spawn_prune(
    state: &std::sync::Arc<super::MarketplaceState>,
    jobs: &crate::jobs::Jobs,
) {
    let pool = state.pool.clone();
    jobs.spawn_periodic_leased(
        "account-listings-missing",
        crate::jobs::PeriodicCfg::every(MISSING_INTERVAL)
            .with_error_backoff(Duration::from_secs(600)),
        move |_ctx| {
            let pool = pool.clone();
            async move { recompute_missing(&pool).await }
        },
    );
    let pool = state.pool.clone();
    jobs.spawn_periodic_leased(
        "account-listings-prune",
        crate::jobs::PeriodicCfg::every(PRUNE_INTERVAL)
            .with_jitter(Duration::from_secs(60))
            .with_error_backoff(Duration::from_secs(3600)),
        move |_ctx| {
            let pool = pool.clone();
            async move {
                let capturing: bool = sqlx::query_scalar(
                    "SELECT capturing FROM shop.account_listing_state WHERE singleton",
                )
                .fetch_one(&pool)
                .await?;
                if capturing {
                    prune(&pool, Utc::now().naive_utc() - PRUNE_MARGIN).await?;
                }
                Ok(())
            }
        },
    );
}

/// Raise the watermark to `before` and drop the rows and offers expired by
/// it, batch by batch, each batch's keys recomputed under their identities.
/// Also recomputes the catalogue keys of unreferenced missing entries.
pub async fn prune(pool: &PgPool, before: NaiveDateTime) -> Result<u64> {
    let mut pruned = 0u64;
    loop {
        let mut tx = pool.begin().await?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
            .execute(&mut *tx)
            .await?;
        let n: i32 = sqlx::query_scalar("SELECT shop.account_listing_prune($1, $2)")
            .bind(before)
            .bind(PRUNE_BATCH)
            .fetch_one(&mut *tx)
            .await?;
        match tx.commit().await {
            Ok(()) => {}
            Err(e) if e.as_database_error().and_then(|d| d.code()).as_deref() == Some("40001") => {
                continue;
            }
            Err(e) => return Err(e.into()),
        }
        pruned += u64::try_from(n)?;
        if n < PRUNE_BATCH {
            break;
        }
    }
    recompute_missing(pool).await?;
    Ok(pruned)
}

/// Recompute the missing entries no row references, under their collections'
/// exclusive identities, at READ COMMITTED (exactly). Nothing to do is one
/// read of the (normally empty) missing set.
pub async fn recompute_missing(pool: &PgPool) -> Result<()> {
    for attempt in 1.. {
        let mut tx = pool.begin().await?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
            .execute(&mut *tx)
            .await?;
        sqlx::query("SELECT shop.account_listing_gc_missing()")
            .execute(&mut *tx)
            .await?;
        match tx.commit().await {
            Ok(()) => break,
            Err(e)
                if attempt < 3
                    && e.as_database_error().and_then(|d| d.code()).as_deref() == Some("40001") => {
            }
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}

#[cfg(test)]
#[path = "account_listing_tests.rs"]
mod tests;
