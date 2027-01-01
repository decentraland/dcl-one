//! The wallet model (`tooling/index-proof/Wallet.lean`) against the code it
//! describes, on PostgreSQL: each line of `wallet_cases.txt` (kind, inputs,
//! answer) is a wallet set up by its inputs, and the answer the production
//! statement must give. Here: whether a pledge is granted, whether the sweep
//! ends a hold, and what settling one use debits. [`waits_for`] names the lines
//! that describe code of an open pull request.

use std::collections::BTreeMap;

use chrono::{DateTime, Duration, NaiveDateTime};
use sqlx::PgPool;

use super::authorize::ReserveRefusal;
use super::store::{Credits, now};
use super::tests::{OwnDatabase, scratch_wallet};
use super::usage_tests::{auth_status, authorization, salt};

const TABLE: &str = include_str!("wallet_cases.txt");
/// The chain of every index row here.
pub(super) const CHAIN: i64 = 137;
/// MANA wei of one cent at the rate [`rated`] stores (1 USD per MANA).
pub(super) const WEI_PER_CENT: i64 = 10_000_000_000_000_000;

/// The pull request with the code that a line describes, while it is not merged.
fn waits_for(kind: &str, inputs: &[&str]) -> Option<&'static str> {
    match (kind, inputs) {
        // A wallet that owes a debit.
        ("pledge", [_, _, owed, _]) if *owed != "0" => Some("#6384"),
        // The hold of a credit with a use read.
        ("sweep", [.., "yes"]) => Some("#6384"),
        // A closed block whose fold a replay took back.
        ("sweep", [_, _, _, "unfolded", _, "no", _]) => Some("#6414"),
        ("pass" | "wallet", _) => Some("#6384"),
        _ => None,
    }
}

/// The kind, the inputs and the answer of each line.
fn lines() -> impl Iterator<Item = (&'static str, Vec<&'static str>, &'static str)> {
    TABLE.lines().map(|line| {
        let [kind, inputs, answer] = line.split('\t').collect::<Vec<_>>()[..] else {
            panic!("not a case: {line}");
        };
        (kind, inputs.split(' ').collect(), answer)
    })
}

/// The inputs and the answer of each line of `kind` that does not wait, which
/// are `runs`.
pub(super) fn cases(kind: &str, runs: usize) -> Vec<(Vec<&'static str>, &'static str)> {
    let rows: Vec<_> = lines()
        .filter(|(of, inputs, _)| *of == kind && waits_for(of, inputs).is_none())
        .map(|(_, inputs, answer)| (inputs, answer))
        .collect();
    assert_eq!(rows.len(), runs, "{kind} cases");
    rows
}

#[test]
fn every_line_runs_or_waits_for_a_pull_request() {
    let mut counts = BTreeMap::new();
    for (kind, inputs, _) in lines() {
        *counts.entry((kind, waits_for(kind, &inputs))).or_insert(0) += 1;
    }
    let expected = BTreeMap::from([
        (("pledge", None), 37),
        (("pledge", Some("#6384")), 70),
        (("sweep", None), 153),
        (("sweep", Some("#6384")), 24),
        (("sweep", Some("#6414")), 2),
        (("settle", None), 190),
        (("pass", Some("#6384")), 50),
        (("wallet", Some("#6384")), 135),
    ]);
    assert_eq!(counts, expected);
}

/// A database of the test's own, which the proof checks require.
pub(super) async fn database(label: &str) -> Option<OwnDatabase> {
    let db = OwnDatabase::create(label).await;
    if std::env::var_os("INDEX_PROOF_REQUIRED").is_some() {
        assert!(db.is_some(), "test database required");
    }
    db
}

pub(super) fn int(text: &str) -> i64 {
    text.parse().unwrap()
}

/// The numbers of a comma-separated column, `-` for none.
pub(super) fn ints(text: &str) -> Vec<i64> {
    match text {
        "-" => vec![],
        list => list.split(',').map(int).collect(),
    }
}

/// Second `n` of the times the table counts from.
pub(super) fn at(second: i64) -> NaiveDateTime {
    DateTime::from_timestamp(1_700_000_000 + second, 0)
        .unwrap()
        .naive_utc()
}

/// A wallet of `cents`, and nine tenths of a cent that buy nothing.
async fn wallet_of(pool: &PgPool, cents: i64) -> String {
    let address = scratch_wallet().address;
    sqlx::query("INSERT INTO credits.wallets (address, available) VALUES ($1, ($2 + 0.9) / 10)")
        .bind(&address)
        .bind(cents)
        .execute(pool)
        .await
        .unwrap();
    address
}

pub(super) async fn balance_cents(pool: &PgPool, address: &str) -> i64 {
    sqlx::query_scalar(
        "SELECT floor(available * 10)::bigint FROM credits.wallets WHERE address = $1",
    )
    .bind(address)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// The one cursor row of [`CHAIN`], whose fold bounds the sweep at `bound` and,
/// unless a replay took it back, stands.
pub(super) async fn cursor_at(
    pool: &PgPool,
    manager: &str,
    bound: Option<NaiveDateTime>,
    stands: bool,
) {
    sqlx::query(
        "INSERT INTO credits.usage_index_cursor (chain_id, contract, last_block, folded_block, folded_block_time) \
         VALUES ($1, $2, 1, $3, $4) \
         ON CONFLICT (chain_id) DO UPDATE SET contract = EXCLUDED.contract, folded_block = EXCLUDED.folded_block, \
             folded_block_time = EXCLUDED.folded_block_time",
    )
    .bind(CHAIN)
    .bind(manager)
    .bind((stands && bound.is_some()).then_some(1i64))
    .bind(bound)
    .execute(pool)
    .await
    .unwrap();
}

/// One CreditUsed log of `credit`, as the index stores it.
pub(super) async fn used(
    pool: &PgPool,
    (chain, manager): (i64, &str),
    (block, log): (i64, i32),
    credit: &str,
    cents: i64,
) {
    let usage = super::usage::Usage {
        block_number: block,
        log_index: log,
        contract: manager.to_string(),
        tx_hash: format!("0x{block:064x}"),
        block_time: None,
        sender: scratch_wallet().address,
        credit_id: credit.to_string(),
        salt: credit.to_string(),
        credit_value: "1".to_string(),
        credit_expires_at: "0".to_string(),
        value_wei: (i128::from(cents) * i128::from(WEI_PER_CENT)).to_string(),
    };
    let mut conn = pool.acquire().await.unwrap();
    let written = super::usage::insert_usages(&mut conn, chain, &[usage])
        .await
        .unwrap();
    assert_eq!(written, 1);
}

/// What `would_refuse` answers before the reservation and what the reservation
/// does.
#[tokio::test]
async fn a_pledge_is_granted_when_the_balance_covers_it_beside_what_the_wallet_holds_and_owes() {
    let Some(db) = database("wallet_pledges").await else {
        return;
    };
    let pool = &db.pool;
    let manager = scratch_wallet().address;
    cursor_at(pool, &manager, None, false).await;
    let credits = Credits::new(pool.clone()).with_usage_index(CHAIN);
    let later = now() + Duration::minutes(10);
    let mut block = 0;
    for (inputs, want) in cases("pledge", 37) {
        let [balance, holds, owed, charge] = inputs[..] else {
            panic!("{inputs:?}");
        };
        let (owed, charge) = (int(owed), int(charge));
        let address = wallet_of(pool, int(balance)).await;
        for (cents, status) in ints(holds)
            .iter()
            .zip(["authorized", "retired"].iter().cycle())
        {
            authorization(pool, &salt(), &address, *cents, status, later).await;
        }
        if owed > 0 {
            // Used after its hold ended, so all its charge is owed.
            block += 1;
            let credit = salt();
            authorization(pool, &credit, &address, owed, "released", later).await;
            used(pool, (CHAIN, &manager), (block, 0), &credit, owed).await;
        }

        let answer = |refusal: Option<ReserveRefusal>| match refusal {
            None => "granted".to_string(),
            Some(ReserveRefusal::Insufficient {
                balance_cents,
                required_cents,
            }) => {
                assert_eq!(required_cents, charge);
                format!("insufficient {balance_cents}")
            }
            Some(ReserveRefusal::TooManyLive { balance_cents }) => format!("live {balance_cents}"),
            Some(other) => panic!("{other:?}"),
        };
        let asked = credits.would_refuse(&address, charge).await.unwrap();
        assert_eq!(answer(asked), want, "asked first: {inputs:?}");
        let id = salt();
        let group = super::fixtures::pledge(&id, &address, charge, later);
        let reserved = credits
            .reserve_credit_group(&group, &id, None, None)
            .await
            .unwrap();
        assert_eq!(answer(reserved.err()), want, "reserved: {inputs:?}");
    }
    db.drop().await;
}

/// The status the maintenance tick's sweep leaves at a given clock and fold.
#[tokio::test]
async fn the_sweep_ends_a_hold_only_past_the_fold_and_the_clock() {
    let Some(db) = database("wallet_sweeps").await else {
        return;
    };
    let pool = &db.pool;
    let (manager, other) = (scratch_wallet().address, scratch_wallet().address);
    let address = wallet_of(pool, 0).await;
    let sweep = format!(
        "WITH {} SELECT count(*) FROM expired",
        super::alerts::expiry_ctes("$1", "$2")
    );
    let mut block = 0;
    for (inputs, want) in cases("sweep", 153) {
        let [expires, closed, clock, signed_for, status, withheld, read] = inputs[..] else {
            panic!("{inputs:?}");
        };
        let closed = (closed != "-").then(|| at(int(closed)));
        cursor_at(pool, &manager, closed, signed_for != "unfolded").await;
        let credit = salt();
        authorization(pool, &credit, &address, 100, status, at(int(expires))).await;
        let contract = match signed_for {
            "none" => None,
            "other" => Some(&other),
            _ => Some(&manager),
        };
        sqlx::query("UPDATE credits.authorizations SET contract = $2, signature_withheld = $3 WHERE id = $1")
            .bind(&credit)
            .bind(contract)
            .bind(withheld == "yes")
            .execute(pool)
            .await
            .unwrap();
        if read == "yes" {
            block += 1;
            used(pool, (CHAIN, &manager), (block, 0), &credit, 1).await;
        }
        let swept: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(sweep.as_str()))
            .bind(at(int(clock)))
            .bind((signed_for != "unindexed").then_some(CHAIN))
            .fetch_one(pool)
            .await
            .unwrap();
        assert_eq!(auth_status(pool, &credit).await, want, "{inputs:?}");
        assert_eq!(swept, i64::from(status != want), "{inputs:?}");
        // The next sweep reads every credit again.
        for table in ["usages", "authorizations"] {
            sqlx::query(sqlx::AssertSqlSafe(format!("DELETE FROM credits.{table}")))
                .execute(pool)
                .await
                .unwrap();
        }
    }
    db.drop().await;
}

/// The oracle rate of 1 USD per MANA on `credit`, signed for far more than
/// its uses take, with `share` cents as its purchase's part.
pub(super) async fn rated(pool: &PgPool, credit: &str, share: i64) {
    sqlx::query(
        "UPDATE credits.authorizations SET oracle_rate = 1000000000000000000, oracle_decimals = 18, \
             amount_wei = 100000::numeric * $2, purchase_wei = $3::numeric * $2 WHERE id = $1",
    )
    .bind(credit)
    .bind(WEI_PER_CENT)
    .bind(share)
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn settling_a_use_debits_what_the_model_says() {
    let Some(db) = database("wallet_settle").await else {
        return;
    };
    let pool = &db.pool;
    let credits = Credits::new(pool.clone()).with_usage_index(CHAIN);
    let later = now() + Duration::minutes(10);
    for (n, (inputs, want)) in (1..).zip(cases("settle", 190)) {
        let [balance, others, status, charge, above] = inputs[..] else {
            panic!("{inputs:?}");
        };
        let (others, charge, above) = (int(others), int(charge), int(above));
        // Each case has a manager, so a settlement pass reads its log alone.
        let manager = scratch_wallet().address;
        let address = wallet_of(pool, int(balance)).await;
        let credit = salt();
        authorization(pool, &credit, &address, charge, status, later).await;
        rated(pool, &credit, charge).await;
        if others > 0 {
            authorization(pool, &salt(), &address, others, "authorized", later).await;
        }
        let mut cents = charge + above;
        if status == "consumed" {
            // Its purchase is settled: this use is a later one.
            cents = above;
            used(pool, (CHAIN, &manager), (n, 0), &credit, charge).await;
            sqlx::query(
                "INSERT INTO credits.usage_settlements (chain_id, block_number, log_index, authorization_id, address, kind, \
                     value_wei, debited_credits, tx_ref) VALUES ($1, $2, 0, $3, $4, 'purchase', 1, 10, $3)",
            )
            .bind(CHAIN)
            .bind(n)
            .bind(&credit)
            .bind(&address)
            .execute(pool)
            .await
            .unwrap();
        }
        used(pool, (CHAIN, &manager), (n, 1), &credit, cents).await;

        let diffs = super::settlement::settle(&credits, CHAIN, &manager, -1, n)
            .await
            .unwrap();
        assert_eq!(diffs.len(), 1, "{inputs:?}: {diffs:?}");
        let row: Option<(i64, i64)> = sqlx::query_as(
            "SELECT (debited_credits * 10)::bigint, (COALESCE(unpaid_credits, 0) * 10)::bigint \
             FROM credits.usage_settlements WHERE chain_id = $1 AND block_number = $2 AND log_index = 1",
        )
        .bind(CHAIN)
        .bind(n)
        .fetch_optional(pool)
        .await
        .unwrap();
        assert_eq!(row.is_some(), diffs[0].consumed, "{inputs:?}: {diffs:?}");
        let debit = row.map_or("refused".to_string(), |(paid, unpaid)| {
            format!("{paid} {unpaid}")
        });
        let status = auth_status(pool, &credit).await;
        let left = balance_cents(pool, &address).await;
        assert_eq!(format!("{debit} {status} {left}"), want, "{inputs:?}");
    }
    db.drop().await;
}
