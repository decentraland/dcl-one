//! An additive deployment with an incumbent session and a rollback reader.
use catalyst::db::{
    MIGRATIONS_SQL, SCHEMA_SQL,
    schema_migrate::{migrate, status},
    scratch::{OwnedDatabase, Schema},
};
use sqlx::Connection;

#[tokio::test]
async fn expansion_preserves_an_old_writer_and_a_reconnecting_reader() {
    let Some(db) = OwnedDatabase::new("rollout", Schema::Full, 4).await else {
        assert_ne!(std::env::var("GITHUB_ACTIONS").as_deref(), Ok("true"));
        return;
    };
    let mut old = db.pool.acquire().await.unwrap();
    let next = format!(
        "{MIGRATIONS_SQL}\n-- ════ step 9999_rollout_fixture\n\
         ALTER TABLE ops.rate_limit_buckets ADD COLUMN IF NOT EXISTS rollout_tag text;\n"
    );
    let table = "CREATE UNLOGGED TABLE ops.rate_limit_buckets (";
    let expanded = SCHEMA_SQL.replacen(table, &format!("{table}\n    rollout_tag text,"), 1);
    assert_ne!(expanded, SCHEMA_SQL);
    let code = async |schema: &str, steps: &str| {
        status(&db.pool, schema, steps).await.unwrap().exit_code()
    };
    assert_eq!(code(&expanded, &next).await, 3);
    migrate(&db.pool, &expanded, &next).await.unwrap();
    assert_eq!(code(&expanded, &next).await, 0);
    assert_eq!(code(SCHEMA_SQL, MIGRATIONS_SQL).await, 0);
    sqlx::query(
        "INSERT INTO ops.rate_limit_buckets (scope, key, full_at) VALUES ('roll', 'a', now())",
    )
    .execute(&mut *old)
    .await
    .unwrap();
    let tag: Option<String> = sqlx::query_scalar(
        "SELECT rollout_tag FROM ops.rate_limit_buckets WHERE scope='roll' AND key='a'",
    )
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(tag, None);
    sqlx::query("INSERT INTO ops.rate_limit_buckets (scope, key, full_at, rollout_tag) VALUES ('roll', 'b', now(), 'new')")
        .execute(&db.pool).await.unwrap();
    old.close().await.unwrap();
    let mut rollback = sqlx::PgConnection::connect(&db.url).await.unwrap();
    let count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM ops.rate_limit_buckets WHERE scope='roll'")
            .fetch_one(&mut rollback)
            .await
            .unwrap();
    assert_eq!(count, 2);
    rollback.close().await.unwrap();
    db.drop().await;
}

#[tokio::test]
async fn serve_preflight_refuses_read_only_sessions_on_a_current_layout() {
    let Some(db) = OwnedDatabase::new("rollout_ro", Schema::Full, 2).await else {
        assert_ne!(std::env::var("GITHUB_ACTIONS").as_deref(), Ok("true"));
        return;
    };
    let mut url = url::Url::parse(&db.url).unwrap();
    url.query_pairs_mut()
        .append_pair("options", "-c default_transaction_read_only=on");
    let mut status = tokio::process::Command::new(env!("CARGO_BIN_EXE_catalyst"));
    status
        .env_clear()
        .env("DATABASE_URL", url.as_str())
        .args(["schema", "status"]);
    #[cfg(windows)]
    status.env("SystemRoot", std::env::var_os("SystemRoot").unwrap());
    let plain = status.output().await.unwrap();
    assert!(plain.status.success(), "{plain:?}");
    let checked = status.arg("--for-serve").output().await.unwrap();
    assert!(!checked.status.success());
    assert!(
        String::from_utf8_lossy(&checked.stderr).contains("opens read-only sessions"),
        "{checked:?}"
    );
    db.drop().await;
}

/// Exercise the PR's actual common-schema upgrade with a live session using
/// the incumbent reservation format. The base renderer comes from HEAD^1.
#[tokio::test]
async fn incumbent_and_candidate_share_relay_reservations_through_expansion() {
    use catalyst::db::schema_migrate::{fresh_steps, parse_steps, record_steps};
    let Some(base) = std::env::var_os("CATALYST_TEST_ROLLOUT_BASE") else {
        assert!(
            std::env::var_os("CATALYST_TEST_ROLLOUT_REQUIRED").is_none(),
            "missing required CATALYST_TEST_ROLLOUT_BASE fixture"
        );
        eprintln!("skipping base upgrade because CATALYST_TEST_ROLLOUT_BASE is unset");
        return;
    };
    let base = std::path::PathBuf::from(base);
    let prior = std::fs::read_to_string(base.join("schema.sql")).unwrap();
    let ledger = std::fs::read_to_string(base.join("migrations.sql")).unwrap();
    let db = OwnedDatabase::new("relay_roll", Schema::Blank, 4)
        .await
        .expect("set CATALYST_TEST_DATABASE_URL for the rollout check");
    let mut tx = db.pool.begin().await.unwrap();
    // Only the trusted base revision supplies this fixture.
    sqlx::raw_sql(sqlx::AssertSqlSafe(prior.clone()))
        .execute(&mut *tx)
        .await
        .unwrap();
    let steps = fresh_steps(parse_steps(&ledger)).unwrap();
    record_steps(&mut *tx, &steps, true).await.unwrap();
    tx.commit().await.unwrap();
    assert_eq!(
        status(&db.pool, &prior, &ledger).await.unwrap().exit_code(),
        0
    );
    // A legacy request can already be signed when the receipt columns and
    // trigger arrive. The old binary must still be able to claim that row.
    sqlx::query("INSERT INTO explore_api.auth_requests
        (request_id, method, params, code, challenge, created_at, expiration, status, outcome)
        VALUES ('incumbent','sign','[]',0,'challenge',now(), now()+interval '5 minutes','signed','{}')")
        .execute(&db.pool).await.unwrap();
    check_relay_expansion(&db, &[]).await;
    let outcome = sqlx::query_scalar::<_, String>(
        "UPDATE explore_api.auth_requests AS r
         SET status='fulfilled', outcome=NULL, params='[]', challenge=''
         FROM (SELECT request_id,outcome FROM explore_api.auth_requests
               WHERE request_id='incumbent' AND status='signed' AND expiration >= now() FOR UPDATE) AS signed
         WHERE r.request_id=signed.request_id RETURNING signed.outcome::text",
    ).fetch_one(&db.pool).await.unwrap();
    assert_eq!(outcome, "{}");
    assert_eq!(
        status(&db.pool, &prior, &ledger).await.unwrap().exit_code(),
        0
    );
    db.drop().await;
}

/// An incumbent can lack either table independently or both. Exercise
/// each upgrade even if the PR's base already includes the whole layout.
#[tokio::test]
async fn migration_adds_relay_tables_to_existing_reservations() {
    const RECOVERY: &str = "economy.relay_recovery";
    const REQUESTS: &str = "economy.relay_requests";
    for (statement, missing) in [
        ("DROP TABLE economy.relay_recovery", &[RECOVERY][..]),
        ("DROP TABLE economy.relay_requests", &[REQUESTS][..]),
        (
            "DROP TABLE economy.relay_recovery, economy.relay_requests",
            &[RECOVERY, REQUESTS][..],
        ),
    ] {
        let Some(db) = OwnedDatabase::new("relay_expand", Schema::Full, 4).await else {
            assert_ne!(std::env::var("GITHUB_ACTIONS").as_deref(), Ok("true"));
            return;
        };
        // Exercise missing indexes on each surviving table as well.
        sqlx::query(
            "DROP INDEX economy.transactions_user_created_idx, economy.transactions_free_created_idx,
             economy.relay_recovery_due_idx, economy.relay_requests_call_idx,
             economy.relay_requests_expiry_idx",
        )
        .execute(&db.pool)
        .await
        .unwrap();
        sqlx::query(statement).execute(&db.pool).await.unwrap();
        assert_eq!(
            status(&db.pool, SCHEMA_SQL, MIGRATIONS_SQL)
                .await
                .unwrap()
                .exit_code(),
            3
        );
        check_relay_expansion(&db, missing).await;
        db.drop().await;
    }
}

/// Keep the writer open while the real object pass runs. The outer bound
/// catches a hang. No test lock timeout can produce the expected SQLSTATE.
async fn check_blocked_migration(db: &OwnedDatabase, missing: &[&str]) {
    use catalyst::db::schema_migrate::MigrateError;

    let failure = tokio::time::timeout(
        std::time::Duration::from_secs(20),
        migrate(&db.pool, SCHEMA_SQL, MIGRATIONS_SQL),
    )
    .await
    .expect("migration queued behind a purchase")
    .expect_err("an active writer must prevent foreign key creation");
    let MigrateError::Sqlx(sqlx::Error::Database(err)) = failure else {
        panic!("unexpected migration failure: {failure}");
    };
    assert_eq!(err.code().as_deref(), Some("55P03"));
    for table in missing {
        let absent: bool = sqlx::query_scalar("SELECT to_regclass($1) IS NULL")
            .bind(*table)
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert!(absent, "failed migration left {table} behind");
    }
}

async fn check_relay_expansion(db: &OwnedDatabase, missing: &[&str]) {
    let mut old = db.pool.acquire().await.unwrap();
    let reserve = "INSERT INTO economy.transactions
        (session_id,user_address,chain_id,contract_address,free_call)
        VALUES ($1,'buyer',137,'contract',true) RETURNING id";
    let mut writer = old.begin().await.unwrap();
    sqlx::query_scalar::<_, i64>(reserve)
        .bind("old")
        .fetch_one(&mut *writer)
        .await
        .unwrap();
    if !missing.is_empty() {
        check_blocked_migration(db, missing).await;
    }
    writer.commit().await.unwrap();
    let upgraded = migrate(&db.pool, SCHEMA_SQL, MIGRATIONS_SQL).await.unwrap();
    if !missing.is_empty() {
        use catalyst::db::schema_migrate::Object;
        for (table, index) in [
            (
                "economy.transactions",
                "economy.transactions_user_created_idx",
            ),
            (
                "economy.transactions",
                "economy.transactions_free_created_idx",
            ),
            ("economy.relay_recovery", "economy.relay_recovery_due_idx"),
            ("economy.relay_requests", "economy.relay_requests_call_idx"),
            (
                "economy.relay_requests",
                "economy.relay_requests_expiry_idx",
            ),
        ] {
            let index = Object::Index(index.into());
            if missing.contains(&table) {
                assert!(
                    upgraded.created.contains(&index),
                    "{index} must be built with its table"
                );
            } else {
                assert!(
                    upgraded.built_concurrently.contains(&index),
                    "{index} must be built after commit"
                );
            }
        }
    }
    assert_eq!(
        status(&db.pool, SCHEMA_SQL, MIGRATIONS_SQL)
            .await
            .unwrap()
            .exit_code(),
        0
    );
    let id: i64 = sqlx::query_scalar(reserve)
        .bind("new")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO economy.relay_recovery (transaction_id,next_attempt,accepted_hash)
                 VALUES ($1,now(),'0x' || repeat('a',64))",
    )
    .bind(id)
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO economy.relay_requests (transaction_id,chain_id,signed_call,expires_at,retry)
         VALUES ($1,137,'0x' || repeat('b',64),timezone('UTC',now()) + interval '1 day',false)",
    )
    .bind(id)
    .execute(&db.pool)
    .await
    .unwrap();
    // Execute the incumbent's cached query after expansion, then switch back
    // to a fresh connection with no knowledge of the new lookup tables.
    let mut writer = old.begin().await.unwrap();
    sqlx::query_scalar::<_, i64>(reserve)
        .bind("overlap")
        .fetch_one(&mut *writer)
        .await
        .unwrap();
    // Current layouts must never take the writer-conflicting FK lock.
    tokio::time::timeout(
        std::time::Duration::from_secs(20),
        migrate(&db.pool, SCHEMA_SQL, MIGRATIONS_SQL),
    )
    .await
    .expect("current layout queued behind a purchase")
    .unwrap();
    writer.commit().await.unwrap();
    old.close().await.unwrap();
    let mut rollback = sqlx::PgConnection::connect(&db.url).await.unwrap();
    let sessions: Vec<String> = sqlx::query_scalar(
        "SELECT session_id FROM economy.transactions
        WHERE user_address='buyer' AND free_call ORDER BY id",
    )
    .fetch_all(&mut rollback)
    .await
    .unwrap();
    assert_eq!(sessions, ["old", "new", "overlap"]);
    sqlx::query("DELETE FROM economy.transactions WHERE session_id='new'")
        .execute(&mut rollback)
        .await
        .unwrap();
    let remaining: (i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM economy.relay_recovery),
                (SELECT count(*) FROM economy.relay_requests)",
    )
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(remaining, (0, 0), "deletion must cascade to both tables");
    rollback.close().await.unwrap();
}
