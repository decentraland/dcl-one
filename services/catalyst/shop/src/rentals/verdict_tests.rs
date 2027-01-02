//! The cases of `tooling/index-proof/RentalCases.lean` against the production
//! queries, and the lock that its model of a new listing relies on. The answers
//! for a refresh wait for #6385, those for a new listing for #6269, and the
//! lines that [`Case::waits`] names for #6399.

use std::collections::{BTreeMap, HashMap};
use std::time::Duration;

use alloy_primitives::U256;
use chrono::{DateTime, NaiveDateTime, TimeDelta, Utc};
use sqlx::{Connection, PgConnection, PgPool, Row};
use uuid::Uuid;

use super::index::tests as logs;
use super::index::{
    self, INDEXER_RENTALS, RENTALS_MAINNET, RentalEvent, RentalsChain, RentalsIndex, Verdict,
};
use crate::chain_index::rpc::BlockHeader;
use crate::market::chain_walk;

pub(super) const CHAIN: RentalsChain = RentalsChain::Mainnet;
const LAND: &str = "0xf87e31492faf9a91b02ee0deaad50d51d56d5d4d";
const CASES: &str = include_str!("verdict_cases.txt");
const LESSOR: u64 = 7;

/// One line of the table, as `RentalCases.lean` describes it.
pub(super) struct Case {
    pub(super) line: &'static str,
    nonces: Vec<String>,
    pub(super) stored: &'static str,
    moment: &'static str,
    since: i64,
    pub(super) published: i64,
    /// The cursor's last block and its time.
    tip: [i64; 2],
    events: Vec<RentalEvent>,
    full: &'static str,
    incremental: &'static str,
    single: &'static str,
    folded: &'static str,
    raced: &'static str,
}

impl Case {
    /// Whether the line has a rent on the listing that the log up to `through`
    /// does not have, or a rented listing without one that may not reopen. A
    /// fold clears or keeps such a rent, and ends such a listing, only with #6399.
    fn waits(&self, through: i64) -> bool {
        let mut stored = self.stored.splitn(3, '/');
        let (status, stored) = (stored.next().unwrap(), stored.nth(1).unwrap());
        let logged = self.events.iter().find(|e| {
            e.block_number <= through
                && e.signature.as_deref() == Some(&format!("0x{}", hex::encode([171; 65])))
                && e.token_id.as_deref() == Some("1")
        });
        let rent = logged.map_or_else(
            || rent(None, None, None),
            |e| rent(Some(e.block_time), e.tenant.as_deref(), e.rental_days),
        );
        let rented = matches!(status, "executed" | "claimed");
        let refused = rented && logged.is_none() && self.moment == "taken";
        refused || stored != rent && (rented || logged.is_none())
    }
}

pub(super) fn cases() -> Vec<Case> {
    CASES.lines().map(case).collect()
}

fn case(line: &'static str) -> Case {
    let fields: Vec<_> = line.split(' ').collect();
    let [
        contract,
        signer,
        asset,
        stored,
        moment,
        since,
        published,
        tip,
        events,
        full,
        incremental,
        single,
        folded,
        raced,
        _refreshed,
        _closed,
    ] = fields[..]
    else {
        panic!("malformed case {line}");
    };
    Case {
        line,
        nonces: [contract, signer, asset].map(str::to_owned).to_vec(),
        stored,
        moment,
        since: since.parse().unwrap(),
        published: published.parse().unwrap(),
        tip: {
            let (block, time) = tip.split_once(':').unwrap();
            [block, time].map(|n| n.parse().unwrap())
        },
        events: events.split(',').filter(|e| *e != "-").map(event).collect(),
        full,
        incremental,
        single,
        folded,
        raced,
    }
}

fn address(n: u64) -> String {
    format!("0x{n:040x}")
}

/// An event of the table as the walk decodes it from its log.
fn event(text: &str) -> RentalEvent {
    let fields: Vec<_> = text.split(':').collect();
    let (block, index) = fields[1].split_once('.').unwrap();
    let (block, index): (u64, u64) = (block.parse().unwrap(), index.parse().unwrap());
    let field = |i: usize| -> u64 { fields[i].parse().unwrap() };
    let raised = *fields.last().unwrap();
    let log = match fields[0] {
        "rented" => logs::rented_log(
            LAND,
            U256::from(field(3)),
            &address(LESSOR),
            &address(field(4)),
            field(5),
            U256::from(1_u8),
            &[u8::try_from(field(2)).unwrap(); 65],
            block,
            index,
        ),
        "claimed" => logs::claimed_log(LAND, U256::from(field(2)), &address(LESSOR), block, index),
        "asset" => logs::asset_index_log(
            &address(field(2)),
            LAND,
            U256::from(field(3)),
            0,
            block,
            index,
        ),
        "signer" => logs::signer_index_log(&address(field(2)), 0, block, index),
        "contract" => logs::contract_index_log(0, block, index),
        other => panic!("unknown event {other}"),
    };
    let time = i64::try_from(100 * block + index).unwrap();
    let mut event = index::decode_log(&log, time).unwrap().unwrap();
    // The log helpers take a small index.
    if event.new_index.is_some() {
        event.new_index = Some(raised.to_owned());
    }
    event
}

/// Events that no listing of the cases may see, before and after `since`: of
/// another Rentals contract, of another network, and of the same token of
/// another contract.
fn strangers() -> [(RentalsChain, Vec<RentalEvent>); 3] {
    let at = |kinds: &[&str], change: fn(&mut RentalEvent)| -> Vec<RentalEvent> {
        let mut events = Vec::new();
        for block in [1, 60] {
            for kind in kinds {
                let mut event = event(&kind.replace('@', &format!("{block}.{}", events.len())));
                event.log_index += 1000;
                change(&mut event);
                events.push(event);
            }
        }
        events
    };
    let all = [
        "rented:@:171:1:99:99",
        "claimed:@:1",
        "asset:@:7:1:99",
        "signer:@:7:99",
        "contract:@:99",
    ];
    [
        (CHAIN, at(&all, |e| e.rentals_address = address(98))),
        (RentalsChain::Sepolia, at(&all, |_| {})),
        (
            CHAIN,
            at(&all[1..3], |e| {
                e.log_index += 1000;
                e.contract_address = Some(address(97));
            }),
        ),
    ]
}

/// The listing of the cases, and another one of its asset.
pub(super) struct Listings {
    pub(super) main: Uuid,
    other: Uuid,
}

pub(super) fn now() -> DateTime<Utc> {
    DateTime::from_timestamp(1_800_000_000, 0).unwrap()
}

pub(super) async fn database() -> Option<PgPool> {
    let pool = crate::db::scratch::isolated_pool(4).await;
    if std::env::var_os("INDEX_PROOF_REQUIRED").is_some() {
        assert!(pool.is_some(), "test database required");
    }
    pool
}

impl Listings {
    pub(super) async fn seed(pool: &PgPool) -> Self {
        let seed = async |signature: String, venue: &str| {
            let id = logs::seed_listing(
                pool,
                LAND,
                "1",
                ["0"; 3],
                &signature,
                &address(LESSOR),
                venue,
            )
            .await;
            sqlx::query(
                "UPDATE signatures.rentals SET status='cancelled', expiration=$2 WHERE id=$1",
            )
            .bind(id)
            .bind(now().naive_utc())
            .execute(pool)
            .await
            .unwrap();
            id
        };
        Self {
            // Stored as the lessor sent it. The logs carry it in lower case.
            main: seed(
                format!("0x{}", hex::encode_upper([171; 65])),
                RENTALS_MAINNET,
            )
            .await,
            // A reopening looks at every listing of the asset, of any venue.
            other: seed("0x01".into(), &address(99)).await,
        }
    }

    /// Replaces the listings' state and the whole log with the case's.
    pub(super) async fn arrange(&self, conn: &mut PgConnection, case: &Case) {
        let mut parts = case.stored.split('/');
        let status = parts.next().unwrap();
        let reason = parts.next().filter(|r| *r != "-");
        // The start, the tenant and the days, each a number or a dash.
        let rent: Vec<Option<i64>> = parts.map(|n| n.parse().ok()).collect();
        // The deadline itself is still valid.
        let expiration = if case.moment == "expired" {
            now() - TimeDelta::microseconds(1)
        } else {
            now()
        };
        sqlx::query("UPDATE signatures.rentals SET status='cancelled', cancel_reason=NULL")
            .execute(&mut *conn)
            .await
            .unwrap();
        sqlx::query(
            "UPDATE signatures.rentals SET status=$2::signatures.rental_status, cancel_reason=$3, nonces=$4, expiration=$5, \
                 started_at=to_timestamp($6::bigint) AT TIME ZONE 'UTC', rented_days=$7::bigint::int WHERE id=$1",
        )
        .bind(self.main)
        .bind(status)
        .bind(reason)
        .bind(&case.nonces)
        .bind(expiration.naive_utc())
        .bind(rent[0])
        .bind(rent[2])
        .execute(&mut *conn)
        .await
        .unwrap();
        sqlx::query("UPDATE signatures.rental_listings SET tenant=$2 WHERE id=$1")
            .bind(self.main)
            .bind(rent[1].map(|n| address(u64::try_from(n).unwrap())))
            .execute(&mut *conn)
            .await
            .unwrap();
        if case.moment == "taken" {
            sqlx::query("UPDATE signatures.rentals SET status='open' WHERE id=$1")
                .bind(self.other)
                .execute(&mut *conn)
                .await
                .unwrap();
        }
        sqlx::query(
            "INSERT INTO shop.chain_cursor (indexer, network, start_block, last_block, last_block_time, full_history, chain_id) \
             VALUES ($1, 'ethereum', 0, $2, $3, true, 1) ON CONFLICT (indexer, network) DO UPDATE \
             SET last_block = EXCLUDED.last_block, last_block_time = EXCLUDED.last_block_time",
        )
        .bind(INDEXER_RENTALS)
        .bind(case.tip[0])
        .bind(case.tip[1])
        .execute(&mut *conn)
        .await
        .unwrap();
        sqlx::query("DELETE FROM shop.rental_event")
            .execute(&mut *conn)
            .await
            .unwrap();
        let written = index::insert_events(conn, CHAIN, &case.events).await;
        assert_eq!(written.unwrap(), case.events.len(), "{}", case.line);
        for (chain, events) in strangers() {
            let written = index::insert_events(conn, chain, &events).await;
            assert_eq!(written.unwrap(), events.len(), "{}", case.line);
        }
    }

    /// The stored row, as the table writes it.
    pub(super) async fn row(&self, conn: &mut PgConnection) -> String {
        let row = sqlx::query(
            "SELECT r.status::text AS status, r.cancel_reason, extract(epoch FROM r.started_at)::bigint AS started, l.tenant, r.rented_days \
             FROM signatures.rentals r JOIN signatures.rental_listings l USING (id) WHERE id=$1",
        )
        .bind(self.main)
        .fetch_one(conn)
        .await
        .unwrap();
        let status: String = row.get("status");
        let reason: Option<String> = row.get("cancel_reason");
        let tenant: Option<String> = row.get("tenant");
        let rent = rent(
            row.get("started"),
            tenant.as_deref(),
            row.get("rented_days"),
        );
        format!("{status}/{}/{rent}", reason.as_deref().unwrap_or("-"))
    }
}

fn rent(started: Option<i64>, tenant: Option<&str>, days: Option<i32>) -> String {
    let dash = || "-".to_owned();
    let tenant = tenant.map(|t| u64::from_str_radix(&t[2..], 16).unwrap());
    [
        started.map_or_else(dash, |n| n.to_string()),
        tenant.map_or_else(dash, |n| n.to_string()),
        days.map_or_else(dash, |n| n.to_string()),
    ]
    .join("/")
}

/// The one verdict that a query may answer, as the table writes it.
fn answer(verdicts: &[Verdict], listing: Uuid) -> String {
    match verdicts {
        [] => "-".to_owned(),
        [v] => {
            assert_eq!(v.id, listing);
            let rent = rent(v.started_at, v.tenant.as_deref(), v.rented_days);
            format!("{}/{rent}", v.status)
        }
        more => panic!("one listing has {} verdicts", more.len()),
    }
}

#[tokio::test]
async fn the_verdicts_agree_with_lean() {
    let Some(pool) = database().await else {
        return;
    };
    let listings = Listings::seed(&pool).await;
    let now: NaiveDateTime = now().naive_utc();
    let mut lines = BTreeMap::new();
    for case in cases() {
        let line = case.line;
        let mut tx = pool.begin().await.unwrap();
        listings.arrange(&mut tx, &case).await;
        assert_eq!(listings.row(&mut tx).await, case.stored, "stored: {line}");
        let one = Some((listings.main, case.published));
        for (query, since, listing, expected) in [
            ("incremental", case.since, None, case.incremental),
            ("single", 0, one, case.single),
            ("full", -1, None, case.full),
        ] {
            let waits = case.waits(listing.map_or(i64::MAX, |(_, published)| published));
            *lines.entry((query, waits)).or_insert(0) += 1;
            if waits {
                continue;
            }
            let verdicts =
                index::changed_verdicts(&mut tx, CHAIN, RENTALS_MAINNET, since, listing).await;
            let verdicts = verdicts.unwrap();
            assert_eq!(
                answer(&verdicts, listings.main),
                expected,
                "{query}: {line}"
            );
            if query != "full" {
                continue;
            }
            // Another writer may close the listing after the fold read it.
            for (closing, expected) in [("open", case.raced), ("none", case.folded)] {
                let mut write = tx.begin().await.unwrap();
                sqlx::query(
                    "UPDATE signatures.rentals SET status='cancelled', cancel_reason='transferred' WHERE id=$1 AND status::text=$2",
                )
                .bind(listings.main)
                .bind(closing)
                .execute(&mut *write)
                .await
                .unwrap();
                index::apply_verdicts(&mut write, &verdicts, now)
                    .await
                    .unwrap();
                let row = listings.row(&mut write).await;
                assert_eq!(row, expected, "folded, {closing} closed: {line}");
                write.rollback().await.unwrap();
            }
        }
        tx.rollback().await.unwrap();
    }
    let [runs, waits] = [false, true];
    let expected = BTreeMap::from([
        (("full", runs), 533),
        (("full", waits), 201),
        (("incremental", runs), 533),
        (("incremental", waits), 201),
        (("single", runs), 475),
        (("single", waits), 259),
    ]);
    assert_eq!(lines, expected);
}

/// A window commits only once the cursor's holder is done. Whoever locks the
/// cursor after the window reads its events in the next statement.
#[tokio::test]
async fn a_window_waits_for_the_cursor_lock_and_the_next_lock_sees_it() {
    let Some(pool) = database().await else {
        return;
    };
    let listings = Listings::seed(&pool).await;
    sqlx::query("UPDATE signatures.rentals SET status='open' WHERE id=$1")
        .bind(listings.main)
        .execute(&pool)
        .await
        .unwrap();
    let settings = chain_walk::IndexSettings::default();
    let owner = chain_walk::test_owner(&pool, &RentalsIndex::mainnet(), &settings).await;
    let verdicts = async |conn: &mut PgConnection| {
        let one = Some((listings.main, i64::MAX));
        index::changed_verdicts(conn, CHAIN, RENTALS_MAINNET, 0, one)
            .await
            .unwrap()
            .len()
    };

    let mut holder = pool.begin().await.unwrap();
    let held = index::lock_cursor(&mut holder, CHAIN).await.unwrap();
    let held = held.expect("the walk has a cursor");
    let walk = tokio::spawn({
        let (pool, before) = (pool.clone(), held.last_block);
        async move {
            let block = u64::try_from(before).unwrap() + 1;
            let raise =
                logs::asset_index_log(&address(LESSOR), LAND, U256::from(1_u8), 1, block, 0);
            let header = BlockHeader {
                number: block,
                hash: format!("0x{block:064x}"),
                timestamp: 1_700_000_000,
            };
            let times = HashMap::from([(before + 1, header.timestamp)]);
            let ix = RentalsIndex::mainnet();
            chain_walk::commit_window(
                &pool,
                &ix,
                &owner,
                (before, None),
                &header,
                &[raise],
                &times,
            )
            .await
            .map(|_| ())
        }
    });
    wait_for_blocked(&pool, &mut holder).await;
    assert_eq!(verdicts(&mut holder).await, 0);
    holder.commit().await.unwrap();
    walk.await.unwrap().unwrap();

    let mut next = pool.begin().await.unwrap();
    let moved = index::lock_cursor(&mut next, CHAIN).await.unwrap().unwrap();
    assert_eq!(moved.last_block, held.last_block + 1);
    assert_eq!(verdicts(&mut next).await, 1);
}

/// Waits until another session waits for `holder`.
async fn wait_for_blocked(pool: &PgPool, holder: &mut PgConnection) {
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(holder)
        .await
        .unwrap();
    let waiting = async {
        while !sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid)))",
        )
        .bind(pid)
        .fetch_one(pool)
        .await
        .unwrap()
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(5), waiting)
        .await
        .expect("the window waits for the lock");
}
