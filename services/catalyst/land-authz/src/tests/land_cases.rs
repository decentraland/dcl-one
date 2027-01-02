//! The fold and the rewind on PostgreSQL against `land_cases.txt`, printed by
//! `tooling/index-proof/LandCases.lean`. Each line is a log, a block to rewind
//! to, the events that replace what is past it, the rights rows right after
//! the rewind and the rows after the fold. In a line without a rewind the last
//! column is what the log folds to.

use std::collections::BTreeSet;

use sqlx::PgConnection;

use super::super::indexer::{fold_in_tx, insert_estate_data, rewind_reorg};
use super::*;

const CASES: &str = include_str!("land_cases.txt");

pub(super) fn address(n: &str) -> String {
    format!("0x{:040x}", n.parse::<u64>().unwrap())
}

fn number(address: &str) -> u64 {
    u64::from_str_radix(address.trim_start_matches("0x"), 16).unwrap()
}

/// The events and estate documents of one column.
pub(super) fn parse(column: &str) -> (Vec<AuthzEvent>, Vec<EstateDataEvent>) {
    let (mut events, mut documents) = (Vec::new(), Vec::new());
    for text in column.split(' ').filter(|text| *text != "none") {
        let (position, body) = text.split_once(':').unwrap();
        let (block, index) = position.split_once('.').unwrap();
        let (block, index) = (block.parse().unwrap(), index.parse().unwrap());
        let fields: Vec<&str> = body.split('/').collect();
        let registry = if fields[1] == "land" { LAND } else { ESTATE };
        let event = |kind, token: Option<&str>, account, operator, approved| AuthzEvent {
            token_address: registry.to_string(),
            ..ev(block, index, kind, token, account, operator, approved)
        };
        let member = |kind, account| AuthzEvent {
            estate_id: Some(fields[2].to_string()),
            ..event(kind, Some(fields[3]), account, None, None)
        };
        let account = |at: usize| address(fields[at]);
        events.push(match fields[0] {
            "transfer" => event(
                KIND_TRANSFER,
                Some(fields[2]),
                Some(&account(3)),
                None,
                None,
            ),
            "approval" => event(
                KIND_APPROVAL,
                Some(fields[2]),
                Some(&account(3)),
                Some(&account(4)),
                None,
            ),
            "update_operator" => event(
                KIND_UPDATE_OPERATOR,
                Some(fields[2]),
                None,
                Some(&account(3)),
                None,
            ),
            kind @ ("update_manager" | "approved_for_all") => event(
                if kind == KIND_UPDATE_MANAGER {
                    KIND_UPDATE_MANAGER
                } else {
                    KIND_APPROVED_FOR_ALL
                },
                None,
                Some(&account(2)),
                Some(&account(3)),
                Some(fields[4].parse().unwrap()),
            ),
            "add_land" => member(KIND_ADD_LAND, None),
            "remove_land" => member(KIND_REMOVE_LAND, Some(&account(4))),
            "document" => {
                documents.push(EstateDataEvent {
                    block_number: block,
                    log_index: index,
                    token_address: ESTATE.to_string(),
                    estate_id: fields[2].to_string(),
                    name: Some(fields[3].to_string()),
                    description: None,
                });
                continue;
            }
            other => panic!("unknown kind {other}"),
        });
    }
    (events, documents)
}

pub(super) async fn store(
    conn: &mut PgConnection,
    (events, documents): (&[AuthzEvent], &[EstateDataEvent]),
) {
    assert_eq!(insert_events(conn, events).await.unwrap(), events.len());
    let written = insert_estate_data(conn, documents).await.unwrap();
    assert_eq!(written, documents.len());
}

/// Every rights row, as the table prints it.
pub(super) async fn rights(conn: &mut PgConnection) -> BTreeSet<String> {
    let registry = |address: &str| if address == LAND { "land" } else { "estate" };
    let leg = |leg: Option<String>| leg.map_or("-".to_string(), |a| number(&a).to_string());
    type Token = (
        String,
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        i64,
        i32,
    );
    let tokens: Vec<Token> = sqlx::query_as(
        "SELECT token_address, token_id::text, owner, operator, update_operator, \
                updated_block, updated_log FROM land_authz.token_right",
    )
    .fetch_all(&mut *conn)
    .await
    .unwrap();
    let accounts: Vec<(String, String, String, String, bool, i64, i32)> = sqlx::query_as(
        "SELECT kind, token_address, account, operator, is_approved, updated_block, updated_log \
         FROM land_authz.account_right",
    )
    .fetch_all(&mut *conn)
    .await
    .unwrap();
    let members: Vec<(String, String, i64, i32)> = sqlx::query_as(
        "SELECT land_token_id::text, estate_token_id::text, updated_block, updated_log \
         FROM land_authz.estate_land",
    )
    .fetch_all(&mut *conn)
    .await
    .unwrap();
    let tokens =
        tokens
            .into_iter()
            .map(|(address, token, owner, operator, update, block, index)| {
                let (owner, operator, update) = (leg(owner), leg(operator), leg(update));
                let registry = registry(&address);
                format!("token/{registry}/{token}={owner}/{operator}/{update}/{block}.{index}")
            });
    let accounts =
        accounts
            .into_iter()
            .map(|(kind, address, account, operator, ok, block, index)| {
                let (account, operator) = (number(&account), number(&operator));
                let registry = registry(&address);
                format!("{kind}/{registry}/{account}/{operator}={ok}/{block}.{index}")
            });
    let members = members
        .into_iter()
        .map(|(land, estate, block, index)| format!("member/{land}={estate}/{block}.{index}"));
    tokens.chain(accounts).chain(members).collect()
}

pub(super) fn expected(column: &str) -> BTreeSet<String> {
    column
        .split(' ')
        .filter(|row| *row != "none")
        .map(String::from)
        .collect()
}

pub(super) async fn database() -> Option<ScratchDb> {
    let db = ScratchDb::create().await;
    assert!(
        db.is_some() || std::env::var_os("INDEX_PROOF_REQUIRED").is_none(),
        "test database required"
    );
    db
}

/// Every log folded in full, folded block by block, and folded in full up to
/// its first block and then in one step.
#[tokio::test]
async fn full_and_incremental_folds_match_lean() {
    let Some(db) = database().await else {
        return;
    };
    let settings = Settings::for_tests();
    indexer::ensure_cursor(&db.pool, &settings).await.unwrap();
    let mut cases = 0;
    for case in CASES.lines() {
        let columns: Vec<&str> = case.split('\t').collect();
        let [log, "-", "-", "-", rows] = columns[..] else {
            continue;
        };
        cases += 1;
        let (events, documents) = parse(log);
        let mut blocks: Vec<i64> = events.iter().map(|e| e.block_number).collect();
        blocks.extend(documents.iter().map(|d| d.block_number));
        blocks.sort_unstable();
        blocks.dedup();
        let (first, last) = (
            blocks.first().copied().unwrap_or(0),
            blocks.last().copied().unwrap_or(0),
        );
        for folds in [vec![last], blocks.clone(), vec![first, last]] {
            let mut tx = db.pool.begin().await.unwrap();
            let mut since = None;
            for upto in folds {
                let new = |block| since.is_none_or(|since| since < block) && block <= upto;
                let events: Vec<_> =
                    (events.iter().filter(|e| new(e.block_number)).cloned()).collect();
                let documents: Vec<_> =
                    (documents.iter().filter(|d| new(d.block_number)).cloned()).collect();
                store(&mut tx, (&events, &documents)).await;
                fold_in_tx(&mut tx, &settings, since).await.unwrap();
                since = Some(upto);
            }
            assert_eq!(rights(&mut tx).await, expected(rows), "{case}");
            tx.rollback().await.unwrap();
        }
    }
    assert_eq!(cases, 216);
    db.drop().await;
}

/// The rewind of a published index, then the replacement and the fold that
/// the cursor asks for.
#[tokio::test]
async fn a_rewind_and_its_refold_match_lean() {
    let Some(db) = database().await else {
        return;
    };
    let pool = &db.pool;
    let settings = Settings::for_tests();
    indexer::ensure_cursor(pool, &settings).await.unwrap();
    let mut conn = pool.acquire().await.unwrap();
    let head = 9;
    let mut cases = 0;
    for case in CASES.lines() {
        let columns: Vec<&str> = case.split('\t').collect();
        let [log, fork, replacement, rewound, rows] = columns[..] else {
            panic!("malformed case {case}");
        };
        let Ok(fork) = fork.parse::<i64>() else {
            continue;
        };
        cases += 1;
        let (events, documents) = parse(log);
        store(&mut conn, (&events, &documents)).await;
        set_cursor(&mut conn, &settings, None, head, None)
            .await
            .unwrap();
        fold(pool, &settings, None).await.unwrap();
        assert!(mark_folded(pool, &settings, head as u64).await.unwrap());

        assert!(
            rewind_reorg(pool, &settings, head, fork, None)
                .await
                .unwrap()
        );
        assert_eq!(rights(&mut conn).await, expected(rewound), "{case}");
        let kept = events.iter().filter(|e| e.block_number <= fork).count();
        assert_eq!(event_count(pool).await, kept as i64, "{case}");

        let (events, documents) = parse(replacement);
        store(&mut conn, (&events, &documents)).await;
        set_cursor(&mut conn, &settings, Some(fork), head, None)
            .await
            .unwrap();
        let since = cursor(pool, &settings.network)
            .await
            .unwrap()
            .unwrap()
            .folded_block;
        fold(pool, &settings, since).await.unwrap();
        assert_eq!(rights(&mut conn).await, expected(rows), "{case}");

        // Every row goes with the events that decided it.
        assert!(rewind_reorg(pool, &settings, head, 0, None).await.unwrap());
        assert_eq!(rights(&mut conn).await, BTreeSet::new(), "{case}");
        assert_eq!(event_count(pool).await, 0, "{case}");
    }
    assert_eq!(cases, 95);
    drop(conn);
    db.drop().await;
}
