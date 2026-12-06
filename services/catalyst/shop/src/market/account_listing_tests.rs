use super::*;
use crate::market::tests::support::OwnDb;
use sqlx::{Connection, Executor};

const SELLER: &str = "0x00000000000000000000000000000000000000a1";
const OTHER: &str = "0x00000000000000000000000000000000000000b2";
const COLLECTION: &str = "0x00000000000000000000000000000000000000c1";
const PAYMENT: &str = "0x000000000000000000000000000000000000aaaa";
/// A Polygon marketplace that cancels by digest.
const VENUE: &str = "0xe38ef22abe871513555cba89adfe45ab4f548ada";

async fn connect(pool: &PgPool) -> PgConnection {
    PgConnection::connect_with(&pool.connect_options())
        .await
        .unwrap()
}

fn market_state(pool: &PgPool) -> crate::market::MarketplaceState {
    crate::market::MarketplaceState::new(
        pool.clone(),
        crate::http::Outbound::for_tests(),
        crate::market::Settings::for_tests(),
    )
}

/// One Polygon collection with item 0, and its tokens 1..=5 owned by SELLER.
async fn seed(pool: &PgPool) {
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "INSERT INTO shop.collections (network, contract_address, chain_id, name, creator, owner, urn, is_completed,
             is_approved, is_editable, created_at, updated_at, reviewed_at, mirrored_at)
         VALUES ('matic', '{COLLECTION}', 137, 'c', '{SELLER}', '{SELLER}', 'urn:test:{COLLECTION}', true, true, false, 1, 1, 1, now());
         INSERT INTO shop.items (network, contract_address, item_id, chain_id, item_type, urn, creator, rarity,
             total_supply, max_supply, available, price, name, category, created_at, updated_at, reviewed_at, mirrored_at)
         VALUES ('matic', '{COLLECTION}', 0, 137, 'wearable_v2', 'urn:test:{COLLECTION}:0', '{SELLER}', 'rare', 1, 9, 1, 1,
             'hat', 'hat', 1, 1, 1, now());
         INSERT INTO shop.nft (network, contract_address, token_id, owner, item_id, issued_id, minted_block, minted_at,
             transferred_block, transferred_log, transferred_at)
         SELECT 'matic', '{COLLECTION}', g, '{SELLER}', 0, g, 1, 1000 - g, 1, 0, 1 FROM generate_series(1, 5) g"
    )))
    .execute(pool)
    .await
    .unwrap();
}

/// A complete v3 NFT order `n` by `signer` on token `token` of COLLECTION.
fn trade(n: u32, signer: &str, token: u32) -> String {
    format!(
        "INSERT INTO shop.trades (id, network, chain_id, signature, hashed_signature, checks, signer, type, expires_at,
             effective_since, contract, created_at)
         VALUES (md5('t{n}')::uuid, 'MATIC', 137, 's{n}', 'h{n}', '{{}}', '{signer}', 'public_nft_order',
             '2100-01-01', '2020-01-01', '{VENUE}', timestamp '2025-11-01' + {n} * interval '1 second');
         INSERT INTO shop.trade_assets (id, trade_id, direction, asset_type, contract_address, extra) VALUES
             (md5('s{n}')::uuid, md5('t{n}')::uuid, 'sent', 3, '{COLLECTION}', '0x'),
             (md5('r{n}')::uuid, md5('t{n}')::uuid, 'received', 1, '{PAYMENT}', '0x');
         INSERT INTO shop.trade_assets_erc721 (asset_id, token_id) VALUES (md5('s{n}')::uuid, '{token}');
         INSERT INTO shop.trade_assets_erc20 (asset_id, amount) VALUES (md5('r{n}')::uuid, 100);
         INSERT INTO shop.trade_chain_state (trade_id, network, digest, status, folded_block)
         VALUES (md5('t{n}')::uuid, 'matic', 'd{n}', 'open', 1);"
    )
}

fn order(token: u32, seller: &str, expires_ms: i64) -> String {
    format!(
        "INSERT INTO shop.nft_order (network, contract_address, token_id, order_id, marketplace_address, status, seller,
             price, expires_at, created_at, updated_at, updated_block, updated_log)
         VALUES ('matic', '{COLLECTION}', {token}, 'o{token}', '{VENUE}', 'open', '{seller}', 1, {expires_ms}, 1, 1, 1, 0)"
    )
}

async fn exec(conn: impl sqlx::PgExecutor<'_>, sql: &str) {
    sqlx::raw_sql(sqlx::AssertSqlSafe(sql.to_owned()))
        .execute(conn)
        .await
        .unwrap();
}

/// The rows as text: token rows without the bounds, offers, and the missing
/// entries some row references.
async fn rows(pool: &PgPool) -> (Vec<String>, Vec<String>, Vec<String>) {
    let tokens = sqlx::query_scalar(
        "SELECT format('%s %s %s %s %s %s %s %s %s %s %s %s %s %s', encode(seller, 'hex'), network, contract, token_id,
                kind, chain_id, owner_match, minted, item_key, transferred_block, max_transfer_block,
                backing_owner_match, legacy_expires_ms, v3_max_expires)
         FROM shop.account_listing_token ORDER BY 1",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    let offers = sqlx::query_scalar(
        "SELECT format('%s %s %s %s %s %s %s %s %s %s %s', encode(seller, 'hex'), network, contract, token_id, trade_id,
                recv_id, expires_at, verdict_block, excl_block, amount, venue_bit)
         FROM shop.account_listing_offer ORDER BY 1",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    let missing = sqlx::query_scalar(
        "SELECT m.item_key FROM shop.account_listing_missing m
         WHERE EXISTS (SELECT FROM shop.account_listing_token t WHERE t.item_key = m.item_key AND t.kind = 'collection')
         ORDER BY 1",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    (tokens, offers, missing)
}

/// The maintained rows equal a rebuild from the sources: the same rows,
/// bounds never below the exact ones, and no entry for a present key.
async fn assert_rebuilds(pool: &PgPool) {
    let maintained = rows(pool).await;
    let low: i64 = sqlx::query_scalar(
        "WITH exact AS (
           SELECT o.seller, o.network, o.contract, o.token_id, max(o.effective_since) AS eff, max(o.verdict_block) AS verdict,
                  max(o.excl_block) AS excl, bool_or(o.mirrored_from IS NOT NULL) AS mirrored, bit_or(o.venue_bit) AS venues
           FROM shop.account_listing_offer o GROUP BY 1, 2, 3, 4)
         SELECT count(*) FROM shop.account_listing_token t JOIN exact x USING (seller, network, contract, token_id)
         WHERE t.v3_max_effective < x.eff OR t.v3_max_verdict < x.verdict OR t.v3_max_excl < x.excl
            OR (x.mirrored AND NOT t.v3_any_mirrored) OR (t.v3_venue_mask & x.venues) <> x.venues",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(low, 0, "a bound below the exact one");
    let present: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM shop.account_listing_missing m WHERE NOT shop.account_listing_item_absent(m.item_key)",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(present, 0, "a missing entry for a present key");
    exec(
        pool,
        "DELETE FROM shop.account_listing_offer; DELETE FROM shop.account_listing_token;
         DELETE FROM shop.account_listing_missing",
    )
    .await;
    build(pool).await.unwrap();
    assert_eq!(maintained, rows(pool).await);
}

/// A writer's commit; on a serialization failure, its statements again in a
/// new transaction, as the real writers retry.
async fn committed(pool: &PgPool, result: sqlx::Result<()>, iso: &str, statements: &str) {
    match result {
        Ok(()) => {}
        Err(e) if e.as_database_error().and_then(|d| d.code()).as_deref() == Some("40001") => {
            let mut conn = connect(pool).await;
            exec(
                &mut conn,
                &format!("BEGIN ISOLATION LEVEL {iso}; {statements}; COMMIT"),
            )
            .await;
        }
        Err(e) => panic!("{e}"),
    }
}

async fn wait_blocked(pool: &PgPool, pid: i32) {
    for _ in 0..500 {
        let blocked: bool = sqlx::query_scalar("SELECT cardinality(pg_blocking_pids($1)) > 0")
            .bind(pid)
            .fetch_one(pool)
            .await
            .unwrap();
        if blocked {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let state: Option<(String, String)> = sqlx::query_as(
        "SELECT coalesce(state, ''), coalesce(left(query, 200), '') FROM pg_stat_activity WHERE pid = $1",
    )
    .bind(pid)
    .fetch_optional(pool)
    .await
    .unwrap();
    panic!("session {pid} never blocked: {state:?}");
}

async fn pid(conn: &mut PgConnection) -> i32 {
    sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(conn)
        .await
        .unwrap()
}

/// A writer that also inserts `k` into this table after a holder of `k`
/// finishes its commit phase, then waits at the deferred uniqueness check
/// while the holder keeps its row uncommitted: a pause after the commit
/// phase, identities still held.
async fn pause_table(pool: &PgPool) {
    exec(
        pool,
        "CREATE TABLE public.commit_pause (k integer, CONSTRAINT commit_pause_k UNIQUE (k) DEFERRABLE INITIALLY DEFERRED)",
    )
    .await;
}

async fn hold_pause(pool: &PgPool, k: i32) -> PgConnection {
    let mut holder = connect(pool).await;
    exec(
        &mut holder,
        &format!("BEGIN; INSERT INTO public.commit_pause VALUES ({k})"),
    )
    .await;
    holder
}

#[tokio::test]
async fn capture_starts_with_the_first_build_and_reads_switch_on_activation() {
    let Some(db) = OwnDb::create("account_capture").await else {
        return;
    };
    let pool = &db.pool;
    seed(pool).await;
    exec(pool, &order(1, SELLER, 4102444800000)).await;
    let count = async || {
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM shop.account_listing_token")
            .fetch_one(pool)
            .await
            .unwrap()
    };
    // Before the first build nothing is captured.
    assert_eq!(count().await, 0);
    let mut conn = pool.acquire().await.unwrap();
    assert!(matches!(
        mode(&mut conn, Utc::now()).await.unwrap(),
        Mode::Exact("pre_cutover")
    ));

    // A repeatable-read writer whose snapshot predates the build start fails
    // to serialize on its first captured write.
    let mut stale = connect(pool).await;
    stale
        .execute("BEGIN ISOLATION LEVEL REPEATABLE READ")
        .await
        .unwrap();
    stale.execute("SELECT 1").await.unwrap();
    let epoch = build(pool).await.unwrap();
    assert_eq!(count().await, 1);
    let late = sqlx::raw_sql(sqlx::AssertSqlSafe(order(2, SELLER, 4102444800000)))
        .execute(&mut stale)
        .await
        .unwrap_err();
    assert_eq!(
        late.as_database_error().unwrap().code().as_deref(),
        Some("40001")
    );
    stale.execute("ROLLBACK").await.unwrap();

    assert!(matches!(
        mode(&mut conn, Utc::now()).await.unwrap(),
        Mode::Exact("rollback")
    ));
    activate(pool, epoch).await.unwrap();
    assert!(matches!(mode(&mut conn, Utc::now()).await.unwrap(), Mode::Serving(e) if e == epoch));
    // Constants that are not this binary's turn the reader off.
    exec(
        &mut *conn,
        "UPDATE shop.account_listing_venue SET requires_digest = NOT requires_digest WHERE bit = 1",
    )
    .await;
    assert!(matches!(
        mode(&mut conn, Utc::now()).await.unwrap(),
        Mode::Exact("configuration_cutover")
    ));
    exec(
        &mut *conn,
        "UPDATE shop.account_listing_venue SET requires_digest = NOT requires_digest WHERE bit = 1",
    )
    .await;
    deactivate(pool).await.unwrap();
    assert!(matches!(
        mode(&mut conn, Utc::now()).await.unwrap(),
        Mode::Exact("rollback")
    ));
    drop(conn);
    db.drop().await;
}

#[tokio::test]
async fn maintained_rows_equal_a_rebuild_after_source_writes() {
    let Some(db) = OwnDb::create("account_rebuild").await else {
        return;
    };
    let pool = &db.pool;
    seed(pool).await;
    build(pool).await.unwrap();
    for sql in [
        order(1, SELLER, 4102444800000),
        trade(1, SELLER, 2),
        trade(2, SELLER, 2),
        trade(3, OTHER, 3),
        order(4, SELLER, 1),
        // A transfer away and the new owner's own listing.
        format!("UPDATE shop.nft SET owner = '{OTHER}', transferred_block = 2 WHERE token_id = 3"),
        // A cancellation, a verdict and an excluding event.
        format!(
            "INSERT INTO shop.trade_cancellations (target_hashed_signature, kind, signer, signature) VALUES ('h2', 'signer', '{SELLER}', 'c2')"
        ),
        "UPDATE shop.trade_chain_state SET folded_block = 7 WHERE trade_id = md5('t1')::uuid"
            .to_owned(),
        // A received leg's price edit and a closed legacy order.
        "UPDATE shop.trade_assets_erc20 SET amount = 7 WHERE asset_id = md5('r1')::uuid".to_owned(),
        "UPDATE shop.nft_order SET status = 'cancelled' WHERE token_id = 4".to_owned(),
        // The item goes: the rows on it reference an absent key.
        format!("DELETE FROM shop.items WHERE contract_address = '{COLLECTION}'"),
    ] {
        exec(pool, &sql).await;
    }
    let missing: Vec<String> =
        sqlx::query_scalar("SELECT item_key FROM shop.account_listing_missing")
            .fetch_all(pool)
            .await
            .unwrap();
    assert_eq!(missing, vec![format!("matic:{COLLECTION}:0")]);
    assert_rebuilds(pool).await;
    db.drop().await;
}

/// The v3.3 verdict's schedule: a new reference to a catalogue key while the
/// only other one goes and the item is deleted. One writer is held after its
/// commit phase, its collection identity still held: the token writer
/// (shared) while the reference's removal and the item delete commit, or the
/// catalogue writer (exclusive) while the token writer commits. The entry
/// must exist at the end in both orders and at both isolations.
#[tokio::test]
async fn a_new_reference_and_an_item_delete_meet_on_the_collection() {
    for (token_first, catalogue_iso) in [
        (true, "READ COMMITTED"),
        (false, "READ COMMITTED"),
        (true, "REPEATABLE READ"),
        (false, "REPEATABLE READ"),
        (true, "SERIALIZABLE"),
        (false, "SERIALIZABLE"),
    ] {
        let Some(db) = OwnDb::create("account_reference_race").await else {
            return;
        };
        let pool = &db.pool;
        seed(pool).await;
        pause_table(pool).await;
        build(pool).await.unwrap();
        exec(pool, &trade(41, SELLER, 1)).await;

        let (mut a, mut b) = (connect(pool).await, connect(pool).await);
        let (a_pid, b_pid) = (pid(&mut a).await, pid(&mut b).await);
        let pause = "INSERT INTO public.commit_pause VALUES (1)";
        let (a_writes, b_writes) = {
            let a = trade(42, SELLER, 2);
            let b = format!("DELETE FROM shop.items WHERE contract_address = '{COLLECTION}'");
            if token_first {
                (format!("{a}; {pause}"), b)
            } else {
                (a, format!("{b}; {pause}"))
            }
        };
        // The holder's row comes first: a deferred uniqueness recheck is
        // queued only for an insert that met a conflict.
        let holder = hold_pause(pool, 1).await;
        a.execute("BEGIN").await.unwrap();
        exec(&mut a, &a_writes).await;
        let remove_first = "BEGIN; DELETE FROM shop.trades WHERE id = md5('t41')::uuid; COMMIT;";
        let begin_b = format!("BEGIN ISOLATION LEVEL {catalogue_iso}; {b_writes}");
        // The held writer's retry runs without the pause row.
        let a_retry = trade(42, SELLER, 2);
        let b_retry = format!("DELETE FROM shop.items WHERE contract_address = '{COLLECTION}'");
        if token_first {
            let commit_a = tokio::spawn(async move { a.execute("COMMIT").await.map(|_| ()) });
            wait_blocked(pool, a_pid).await;
            exec(pool, remove_first).await;
            // B's snapshot sees neither the old reference nor A's new one.
            exec(&mut b, &begin_b).await;
            let commit_b = tokio::spawn(async move { b.execute("COMMIT").await.map(|_| ()) });
            wait_blocked(pool, b_pid).await;
            drop(holder);
            committed(pool, commit_a.await.unwrap(), "READ COMMITTED", &a_retry).await;
            committed(pool, commit_b.await.unwrap(), catalogue_iso, &b_retry).await;
        } else {
            exec(&mut b, &begin_b).await;
            let commit_b = tokio::spawn(async move { b.execute("COMMIT").await.map(|_| ()) });
            wait_blocked(pool, b_pid).await;
            let commit_a = tokio::spawn(async move { a.execute("COMMIT").await.map(|_| ()) });
            wait_blocked(pool, a_pid).await;
            drop(holder);
            committed(pool, commit_b.await.unwrap(), catalogue_iso, &b_retry).await;
            committed(pool, commit_a.await.unwrap(), "READ COMMITTED", &a_retry).await;
            exec(pool, remove_first).await;
        }
        let missing: Vec<String> =
            sqlx::query_scalar("SELECT item_key FROM shop.account_listing_missing")
                .fetch_all(pool)
                .await
                .unwrap();
        assert_eq!(
            missing,
            vec![format!("matic:{COLLECTION}:0")],
            "token_first={token_first} {catalogue_iso}"
        );
        assert_rebuilds(pool).await;
        db.drop().await;
    }
}

/// Shared holders do not starve an exclusive one: with two token writers
/// holding the collection shared and a catalogue writer waiting for it, a
/// third token writer waits behind the catalogue writer.
#[tokio::test]
async fn a_waiting_catalogue_writer_is_not_overtaken_by_new_shared_holders() {
    let Some(db) = OwnDb::create("account_fair_collection").await else {
        return;
    };
    let pool = &db.pool;
    seed(pool).await;
    pause_table(pool).await;
    build(pool).await.unwrap();
    let (h1, h2) = (hold_pause(pool, 1).await, hold_pause(pool, 2).await);
    let mut writers = Vec::new();
    for (n, k) in [(51, 1), (52, 2)] {
        let mut w = connect(pool).await;
        let p = pid(&mut w).await;
        exec(
            &mut w,
            &format!(
                "BEGIN; {}; INSERT INTO public.commit_pause VALUES ({k})",
                trade(n, SELLER, n - 50)
            ),
        )
        .await;
        writers.push(tokio::spawn(async move {
            w.execute("COMMIT").await.map(|_| ())
        }));
        wait_blocked(pool, p).await;
    }
    let mut catalogue = connect(pool).await;
    let catalogue_pid = pid(&mut catalogue).await;
    exec(
        &mut catalogue,
        &format!("BEGIN; DELETE FROM shop.items WHERE contract_address = '{COLLECTION}'"),
    )
    .await;
    let catalogue = tokio::spawn(async move { catalogue.execute("COMMIT").await.map(|_| ()) });
    wait_blocked(pool, catalogue_pid).await;
    let mut third = connect(pool).await;
    let third_pid = pid(&mut third).await;
    exec(&mut third, &format!("BEGIN; {}", trade(53, SELLER, 3))).await;
    let third = tokio::spawn(async move { third.execute("COMMIT").await.map(|_| ()) });
    wait_blocked(pool, third_pid).await;
    let behind: bool = sqlx::query_scalar("SELECT $2 = ANY (pg_blocking_pids($1))")
        .bind(third_pid)
        .bind(catalogue_pid)
        .fetch_one(pool)
        .await
        .unwrap();
    assert!(
        behind,
        "the third shared request was not queued behind the waiting exclusive one"
    );
    drop((h1, h2));
    for w in writers {
        w.await.unwrap().unwrap();
    }
    catalogue.await.unwrap().unwrap();
    third.await.unwrap().unwrap();
    assert_rebuilds(pool).await;
    db.drop().await;
}

/// A catalogue key the catalogue lacks turns the narrow reader off; the wide
/// one hides the collection rows on it, and only those.
#[tokio::test]
async fn the_wide_reader_hides_rows_on_missing_catalogue_keys() {
    let Some(db) = OwnDb::create("account_wide").await else {
        return;
    };
    let pool = &db.pool;
    seed(pool).await;
    exec(pool, &order(1, SELLER, 4102444800000)).await;
    exec(pool, &order(2, SELLER, 4102444800000)).await;
    build(pool).await.unwrap();
    let sources = crate::market::nft_reads::Sources {
        collections: true,
        ..Default::default()
    };
    let mut conn = pool.acquire().await.unwrap();
    let total = async |conn: &mut PgConnection| {
        page_keys(conn, SELLER, sources, &[], Utc::now(), None)
            .await
            .unwrap()
            .1
    };
    assert_eq!(total(&mut conn).await, 2);
    // Token 2 moves to an item the catalogue lacks.
    exec(pool, &format!("UPDATE shop.nft SET item_id = 7 WHERE contract_address = '{COLLECTION}' AND token_id = 2")).await;
    let missing: Vec<String> =
        sqlx::query_scalar("SELECT item_key FROM shop.account_listing_missing")
            .fetch_all(pool)
            .await
            .unwrap();
    assert_eq!(missing, vec![format!("matic:{COLLECTION}:7")]);
    let (keys, n) = page_keys(&mut conn, SELLER, sources, &[], Utc::now(), None)
        .await
        .unwrap();
    assert_eq!((keys.len(), n), (1, 1));
    assert_eq!(keys[0].token_id, "1");
    drop(conn);
    assert_rebuilds(pool).await;
    db.drop().await;
}

#[tokio::test]
async fn online_truncate_is_refused_and_an_offline_reset_needs_a_new_build() {
    let Some(db) = OwnDb::create("account_reset").await else {
        return;
    };
    let pool = &db.pool;
    seed(pool).await;
    exec(pool, &order(1, SELLER, 4102444800000)).await;
    let epoch = build(pool).await.unwrap();
    activate(pool, epoch).await.unwrap();
    for table in [
        "shop.nft_order",
        "shop.account_listing_token",
        "shop.land_data",
    ] {
        let mut tx = pool.begin().await.unwrap();
        exec(
            &mut *tx,
            "SET LOCAL shop.account_listing_offline_reset = on",
        )
        .await;
        let err = sqlx::raw_sql(sqlx::AssertSqlSafe(format!("TRUNCATE {table} CASCADE")))
            .execute(&mut *tx)
            .await
            .unwrap_err();
        assert_eq!(
            err.as_database_error().unwrap().code().as_deref(),
            Some("55000"),
            "{table}"
        );
        tx.rollback().await.unwrap();
    }
    // Offline: capture off, then truncate; the next build starts clean.
    exec(
        pool,
        "BEGIN; UPDATE shop.account_listing_state SET capturing = false, built = false, serving = false;
         SET LOCAL shop.account_listing_offline_reset = on; SET LOCAL shop.trade_listing_offline_reset = on;
         TRUNCATE shop.nft_order, shop.account_listing_token, shop.account_listing_offer; COMMIT;",
    )
    .await;
    let mut conn = pool.acquire().await.unwrap();
    assert!(matches!(
        mode(&mut conn, Utc::now()).await.unwrap(),
        Mode::Exact("pre_cutover")
    ));
    let next = build(pool).await.unwrap();
    assert!(next > epoch);
    assert_eq!(rows(pool).await.0.len(), 0);
    drop(conn);
    db.drop().await;
}

#[tokio::test]
async fn pruning_drops_expired_rows_and_an_older_clock_reads_exact() {
    let Some(db) = OwnDb::create("account_prune").await else {
        return;
    };
    let pool = &db.pool;
    seed(pool).await;
    let now = Utc::now();
    exec(
        pool,
        &order(
            1,
            SELLER,
            (now - chrono::Duration::days(2)).timestamp_millis(),
        ),
    )
    .await;
    exec(
        pool,
        &order(
            2,
            SELLER,
            (now + chrono::Duration::days(2)).timestamp_millis(),
        ),
    )
    .await;
    exec(
        pool,
        &trade(3, SELLER, 3).replace("'2100-01-01'", "now() - interval '2 days'"),
    )
    .await;
    let epoch = build(pool).await.unwrap();
    activate(pool, epoch).await.unwrap();
    assert_eq!(rows(pool).await.0.len(), 3);
    let before = (now - chrono::Duration::days(1)).naive_utc();
    assert_eq!(prune(pool, before).await.unwrap(), 2);
    let tokens: Vec<String> =
        sqlx::query_scalar("SELECT token_id::text FROM shop.account_listing_token ORDER BY 1")
            .fetch_all(pool)
            .await
            .unwrap();
    assert_eq!(tokens, vec!["2"]);
    assert_eq!(rows(pool).await.1.len(), 0);
    let mut conn = pool.acquire().await.unwrap();
    assert!(matches!(
        mode(&mut conn, now).await.unwrap(),
        Mode::Serving(_)
    ));
    assert!(matches!(
        mode(&mut conn, now - chrono::Duration::days(3))
            .await
            .unwrap(),
        Mode::Exact("pruned_clock")
    ));
    // An extension after the prune brings the row back.
    exec(
        pool,
        &format!(
            "UPDATE shop.nft_order SET expires_at = {} WHERE token_id = 1",
            (now + chrono::Duration::days(3)).timestamp_millis()
        ),
    )
    .await;
    assert_eq!(rows(pool).await.0.len(), 2);
    drop(conn);
    assert_rebuilds(pool).await;
    db.drop().await;
}

/// Nothing is installed by the schema: the index role's job installs, builds
/// and serves under `ACCOUNT_LISTINGS`, and rebuilds when the built rows'
/// constants are not this binary's.
#[tokio::test]
async fn the_index_job_installs_builds_and_serves_by_its_switch() {
    let Some(db) = OwnDb::create("account_job").await else {
        return;
    };
    let pool = &db.pool;
    let state = market_state(pool);
    seed(pool).await;
    exec(pool, &order(1, SELLER, 4102444800000)).await;
    let triggers = async || {
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM pg_trigger WHERE tgname IN ('account_listing_capture', 'account_listing_online_reset')",
        )
        .fetch_one(pool)
        .await
        .unwrap()
    };
    assert_eq!(triggers().await, 0);
    let mut conn = pool.acquire().await.unwrap();
    ensure(&state, Switch::Off).await.unwrap();
    assert_eq!(triggers().await, 0);
    assert!(matches!(
        mode(&mut conn, Utc::now()).await.unwrap(),
        Mode::Exact("pre_cutover")
    ));

    ensure(&state, Switch::Serve).await.unwrap();
    let expected: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM shop.account_listing_installs() WHERE object <> 'nft_contract_refold_owed_idx'",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(triggers().await, expected);
    let Mode::Serving(epoch) = mode(&mut conn, Utc::now()).await.unwrap() else {
        panic!("not serving after the job");
    };
    assert_eq!(rows(pool).await.0.len(), 1);
    // A second pass changes nothing.
    ensure(&state, Switch::Serve).await.unwrap();
    assert!(matches!(mode(&mut conn, Utc::now()).await.unwrap(), Mode::Serving(e) if e == epoch));

    ensure(&state, Switch::Build).await.unwrap();
    assert!(matches!(
        mode(&mut conn, Utc::now()).await.unwrap(),
        Mode::Exact("rollback")
    ));
    ensure(&state, Switch::Off).await.unwrap();
    assert!(matches!(
        mode(&mut conn, Utc::now()).await.unwrap(),
        Mode::Exact("rollback")
    ));

    // Constants that are not this binary's: the next pass rebuilds and serves.
    exec(
        &mut *conn,
        "UPDATE shop.account_listing_state SET registrar = 'other'",
    )
    .await;
    ensure(&state, Switch::Serve).await.unwrap();
    assert!(matches!(mode(&mut conn, Utc::now()).await.unwrap(), Mode::Serving(e) if e > epoch));
    drop(conn);
    assert_rebuilds(pool).await;
    db.drop().await;
}

/// The job serves rows only when the sampled sellers' pages read the same
/// through both readers: a row that differs keeps the exact reader.
#[tokio::test]
async fn a_row_that_differs_from_the_exact_reader_is_not_served() {
    let Some(db) = OwnDb::create("account_parity").await else {
        return;
    };
    let pool = &db.pool;
    let state = market_state(pool);
    seed(pool).await;
    exec(pool, &order(1, SELLER, 4102444800000)).await;
    ensure(&state, Switch::Build).await.unwrap();
    let mut conn = pool.acquire().await.unwrap();
    assert!(matches!(
        mode(&mut conn, Utc::now()).await.unwrap(),
        Mode::Exact("rollback")
    ));
    let epoch: i64 = sqlx::query_scalar("SELECT epoch FROM shop.account_listing_state")
        .fetch_one(pool)
        .await
        .unwrap();
    assert_eq!(parity(&state, epoch).await.unwrap(), None);

    // The seller's only listed token, lost by the rows: the seller is
    // picked from the orders and its total differs.
    exec(
        pool,
        "DELETE FROM shop.account_listing_token WHERE token_id = 1",
    )
    .await;
    let difference = parity(&state, epoch).await.unwrap().unwrap();
    assert!(difference.contains(SELLER), "{difference}");
    assert!(ensure(&state, Switch::Serve).await.is_err());
    assert!(matches!(
        mode(&mut conn, Utc::now()).await.unwrap(),
        Mode::Exact("rollback")
    ));

    // A rebuild restores the row; the next pass serves it.
    exec(
        pool,
        "UPDATE shop.account_listing_state SET registrar = 'other'",
    )
    .await;
    ensure(&state, Switch::Serve).await.unwrap();
    assert!(matches!(mode(&mut conn, Utc::now()).await.unwrap(), Mode::Serving(e) if e > epoch));
    drop(conn);
    db.drop().await;
}

/// An install waits at most its lock timeout for a table's writer and
/// retries; the build that follows reads what that writer committed.
#[tokio::test]
async fn a_writer_in_flight_at_install_is_read_by_the_build() {
    let Some(db) = OwnDb::create("account_install_busy").await else {
        return;
    };
    let pool = &db.pool;
    seed(pool).await;
    let mut writer = connect(pool).await;
    exec(
        &mut writer,
        &format!("BEGIN; {}", order(1, SELLER, 4102444800000)),
    )
    .await;
    // nft_order is busy: its trigger waits, the others go in.
    let (created, missing) = install(pool).await.unwrap();
    assert!(
        created > 0 && missing >= 1,
        "{created} created, {missing} missing"
    );
    let build = tokio::spawn({
        let pool = pool.clone();
        async move { build(&pool).await }
    });
    tokio::time::sleep(Duration::from_secs(3)).await;
    exec(&mut writer, "COMMIT").await;
    build.await.unwrap().unwrap();
    assert_eq!(install(pool).await.unwrap(), (0, 0));
    assert_eq!(rows(pool).await.0.len(), 1);
    assert_rebuilds(pool).await;
    db.drop().await;
}

/// Pages wait for every writer whose transaction is older than the capture
/// start: it may have written without capture.
#[tokio::test]
async fn build_pages_wait_for_writers_older_than_the_capture_start() {
    let Some(db) = OwnDb::create("account_settle").await else {
        return;
    };
    let pool = &db.pool;
    seed(pool).await;
    assert_eq!(install(pool).await.unwrap().1, 0);
    // A writer with an id, uncaptured (capture is off), still open.
    let mut writer = connect(pool).await;
    exec(
        &mut writer,
        &format!("BEGIN; {}", order(1, SELLER, 4102444800000)),
    )
    .await;
    let c = constants();
    let (build_id, epoch): (i64, i64) = sqlx::query_as(
        "SELECT build_id, epoch FROM shop.account_listing_begin($1, $2, $3, $4, $5, $6)",
    )
    .bind(&c.registrar)
    .bind(&c.land_registry)
    .bind(&c.estate_registry)
    .bind(&c.land_backed)
    .bind(c.eth_chain)
    .bind(c.matic_chain)
    .fetch_one(pool)
    .await
    .unwrap();
    let settled = async || {
        sqlx::query_scalar::<_, bool>("SELECT shop.account_listing_capture_settled()")
            .fetch_one(pool)
            .await
            .unwrap()
    };
    // No point yet: nothing is settled.
    assert!(!settled().await);
    assert!(
        sqlx::query_scalar::<_, bool>("SELECT shop.account_listing_capture_mark()")
            .fetch_one(pool)
            .await
            .unwrap()
    );
    assert!(!settled().await);
    let refused = sqlx::query("SELECT shop.account_listing_build_page($1, $2, '', 16)")
        .bind(build_id)
        .bind(epoch)
        .execute(pool)
        .await
        .unwrap_err();
    assert_eq!(
        refused.as_database_error().unwrap().code().as_deref(),
        Some("55000")
    );
    exec(&mut writer, "COMMIT").await;
    // Other sessions on the cluster may hold older transactions for a while.
    let started = Instant::now();
    while !settled().await {
        assert!(
            started.elapsed() < Duration::from_secs(30),
            "never settled after the writer ended"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    db.drop().await;
}

/// A READ COMMITTED writer whose trigger reads capture off while the build
/// start is still open, and that stays open after the start commits, is
/// waited for: its id may follow the start's, so only a point taken after
/// the start committed covers it. The build then reads its write.
#[tokio::test]
async fn a_writer_that_read_capture_off_inside_the_start_is_read_by_the_build() {
    let Some(db) = OwnDb::create("account_start_window").await else {
        return;
    };
    let pool = &db.pool;
    seed(pool).await;
    assert_eq!(install(pool).await.unwrap().1, 0);
    // The start, held between its first write and its commit.
    let mut start = connect(pool).await;
    exec(&mut start, "BEGIN").await;
    let c = constants();
    sqlx::query("SELECT build_id, epoch FROM shop.account_listing_begin($1, $2, $3, $4, $5, $6)")
        .bind(&c.registrar)
        .bind(&c.land_registry)
        .bind(&c.estate_registry)
        .bind(&c.land_backed)
        .bind(c.eth_chain)
        .bind(c.matic_chain)
        .execute(&mut start)
        .await
        .unwrap();
    // In the start's transaction there is no point to take.
    let early = sqlx::query("SELECT shop.account_listing_capture_mark()")
        .execute(&mut start)
        .await
        .unwrap_err();
    assert_eq!(
        early.as_database_error().unwrap().code().as_deref(),
        Some("55000")
    );
    exec(&mut start, "ROLLBACK; BEGIN").await;
    sqlx::query("SELECT build_id, epoch FROM shop.account_listing_begin($1, $2, $3, $4, $5, $6)")
        .bind(&c.registrar)
        .bind(&c.land_registry)
        .bind(&c.estate_registry)
        .bind(&c.land_backed)
        .bind(c.eth_chain)
        .bind(c.matic_chain)
        .execute(&mut start)
        .await
        .unwrap();
    // Its trigger reads capture off (the start is uncommitted); it stays open.
    let mut writer = connect(pool).await;
    exec(
        &mut writer,
        &format!("BEGIN; {}", order(2, SELLER, 4102444800000)),
    )
    .await;
    exec(&mut start, "COMMIT").await;
    assert!(
        sqlx::query_scalar::<_, bool>("SELECT shop.account_listing_capture_mark()")
            .fetch_one(pool)
            .await
            .unwrap()
    );
    let settled = async || {
        sqlx::query_scalar::<_, bool>("SELECT shop.account_listing_capture_settled()")
            .fetch_one(pool)
            .await
            .unwrap()
    };
    assert!(
        !settled().await,
        "settled while a writer that read capture off is open"
    );
    let building = tokio::spawn({
        let pool = pool.clone();
        async move { build(&pool).await }
    });
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(
        !building.is_finished(),
        "the build ran while that writer was open"
    );
    exec(&mut writer, "COMMIT").await;
    building.await.unwrap().unwrap();
    let listed: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM shop.account_listing_token WHERE token_id = 2 AND owner_match",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(listed, 1, "the build missed the writer's order");
    drop((start, writer));
    assert_rebuilds(pool).await;
    db.drop().await;
}
