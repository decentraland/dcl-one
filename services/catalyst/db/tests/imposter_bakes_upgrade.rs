//! The imposter bake queue reaches an existing database through the object
//! pass: a database without `ops.imposter_bakes`, and one that holds the
//! table but not the sequence its claims are drawn from, end as a fresh one
//! does, with no step run and the rows they held kept. A queue without the
//! rows' class gets it from step 0132, every row it held counting as never
//! baked, and its claim index in the new order.
//! The configured DSN is used only to create and destroy this test's database.
#![allow(clippy::unwrap_used, reason = "test support")]
use catalyst_db::{MIGRATIONS_SQL, SCHEMA_SQL, schema_migrate};
use sqlx::{
    PgPool,
    postgres::{PgConnectOptions, PgPoolOptions},
};

struct OwnedDatabase {
    pool: PgPool,
    admin: PgPool,
    name: String,
}

impl OwnedDatabase {
    async fn new() -> Option<Self> {
        let url = match std::env::var("CATALYST_TEST_DATABASE_URL") {
            Ok(url) => url,
            Err(_) if std::env::var_os("GITHUB_ACTIONS").is_some() => {
                panic!("the imposter bake queue upgrade requires CATALYST_TEST_DATABASE_URL in CI")
            }
            Err(_) => return None,
        };
        let options: PgConnectOptions = url.parse().unwrap();
        let admin = PgPoolOptions::new()
            .max_connections(1)
            .connect_with(options.clone().database("postgres"))
            .await
            .unwrap();
        let name = format!(
            "catalyst_test_imposter_bakes_{}",
            uuid::Uuid::new_v4().simple()
        );
        sqlx::query(sqlx::AssertSqlSafe(format!("CREATE DATABASE \"{name}\"")))
            .execute(&admin)
            .await
            .unwrap();
        let pool = PgPoolOptions::new()
            .max_connections(2)
            .connect_with(
                options
                    .database(&name)
                    .options([("TimeZone", "UTC"), ("search_path", "content,meta")]),
            )
            .await
            .unwrap();
        catalyst_db::apply_schema(&pool).await.unwrap();
        Some(Self { pool, admin, name })
    }

    async fn close(self) {
        self.pool.close().await;
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "DROP DATABASE \"{}\" WITH (FORCE)",
            self.name
        )))
        .execute(&self.admin)
        .await
        .unwrap();
        self.admin.close().await;
    }
}

async fn count(pool: &PgPool, sql: &'static str) -> i64 {
    sqlx::query_scalar(sql).fetch_one(pool).await.unwrap()
}

/// The end state `schemas/60_ops.sql` describes: the table with its checks,
/// its open-rows index and the claims sequence, and nothing left to do.
async fn assert_end_state(pool: &PgPool) {
    assert_eq!(
        count(
            pool,
            "SELECT count(*) FROM pg_indexes WHERE schemaname = 'ops' \
             AND tablename = 'imposter_bakes' \
             AND indexname IN ('imposter_bakes_pkey', 'imposter_bakes_claim_idx')"
        )
        .await,
        2,
        "the table and its index come from the object pass"
    );
    assert_eq!(
        count(
            pool,
            "SELECT count(*) FROM pg_indexes WHERE schemaname = 'ops' \
             AND indexname = 'imposter_bakes_open_idx'"
        )
        .await,
        0,
        "the index in the earlier claim order is gone"
    );
    assert_eq!(
        count(
            pool,
            "SELECT count(*) FROM pg_constraint \
             WHERE conrelid = 'ops.imposter_bakes'::regclass AND contype = 'c'"
        )
        .await,
        4,
        "the status, realm, level and failures checks"
    );

    // A row is queued by default, never baked, and a claim draws a fence above 0.
    sqlx::query("INSERT INTO ops.imposter_bakes (realm, level, x, y) VALUES ('probe', 0, 1, 2)")
        .execute(pool)
        .await
        .unwrap();
    assert_eq!(
        count(
            pool,
            "SELECT count(*) FROM ops.imposter_bakes WHERE realm = 'probe' AND NOT rebake"
        )
        .await,
        1
    );
    let (status, claims): (String, i64) = sqlx::query_as(
        "UPDATE ops.imposter_bakes \
            SET status = 'baking', claims = nextval('ops.imposter_bake_claims') \
          WHERE realm = 'probe' RETURNING (SELECT status FROM ops.imposter_bakes \
                                           WHERE realm = 'probe'), claims",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(status, "queued");
    assert!(claims >= 1, "a drawn claim is never an unclaimed row's 0");
    let refused = sqlx::query("UPDATE ops.imposter_bakes SET status = 'done'")
        .execute(pool)
        .await
        .unwrap_err();
    assert!(
        refused.to_string().contains("imposter_bakes_status_check"),
        "{refused}"
    );
    sqlx::query("DELETE FROM ops.imposter_bakes WHERE realm = 'probe'")
        .execute(pool)
        .await
        .unwrap();

    assert!(
        schema_migrate::migrate(pool, SCHEMA_SQL, MIGRATIONS_SQL)
            .await
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn a_database_without_the_bake_queue_gets_it_from_the_object_pass() {
    let Some(db) = OwnedDatabase::new().await else {
        eprintln!("SKIP: the imposter bake queue upgrade needs CATALYST_TEST_DATABASE_URL");
        return;
    };
    let pool = &db.pool;
    sqlx::raw_sql("DROP TABLE ops.imposter_bakes; DROP SEQUENCE ops.imposter_bake_claims;")
        .execute(pool)
        .await
        .unwrap();
    let done = schema_migrate::migrate(pool, SCHEMA_SQL, MIGRATIONS_SQL)
        .await
        .unwrap();
    assert!(done.steps.is_empty(), "{:?}", done.steps);
    assert_end_state(pool).await;
    db.close().await;
}

/// A database that holds the table with rows whose claims were counted, and
/// no sequence: the rows stay, and the sequence arrives.
#[tokio::test]
async fn a_bake_queue_without_the_claims_sequence_gets_it_and_keeps_its_rows() {
    let Some(db) = OwnedDatabase::new().await else {
        eprintln!("SKIP: the imposter bake queue upgrade needs CATALYST_TEST_DATABASE_URL");
        return;
    };
    let pool = &db.pool;
    sqlx::raw_sql(
        "DROP SEQUENCE ops.imposter_bake_claims; \
         INSERT INTO ops.imposter_bakes (realm, level, x, y, status, failures, claims) \
         VALUES ('main', 0, 4, 6, 'resting', 2, 3);",
    )
    .execute(pool)
    .await
    .unwrap();
    let done = schema_migrate::migrate(pool, SCHEMA_SQL, MIGRATIONS_SQL)
        .await
        .unwrap();
    assert!(done.steps.is_empty(), "{:?}", done.steps);
    assert_eq!(
        count(
            pool,
            "SELECT count(*) FROM ops.imposter_bakes \
             WHERE realm = 'main' AND status = 'resting' AND failures = 2 AND claims = 3"
        )
        .await,
        1,
        "the row is kept as it was"
    );
    assert_end_state(pool).await;
    db.close().await;
}

/// A queue of the earlier shape, its rows unclassed and its index in the
/// earlier claim order: the step adds the class, every row never baked, and
/// drops the index; the object pass makes the one in the new order.
#[tokio::test]
async fn a_bake_queue_without_the_class_gets_it_from_the_step() {
    let Some(db) = OwnedDatabase::new().await else {
        eprintln!("SKIP: the imposter bake queue upgrade needs CATALYST_TEST_DATABASE_URL");
        return;
    };
    let pool = &db.pool;
    sqlx::raw_sql(
        "DROP INDEX ops.imposter_bakes_claim_idx; \
         ALTER TABLE ops.imposter_bakes DROP COLUMN rebake; \
         CREATE INDEX imposter_bakes_open_idx ON ops.imposter_bakes (queued_at, level, x, y) \
             WHERE status IN ('queued', 'baking'); \
         INSERT INTO ops.imposter_bakes (realm, level, x, y) VALUES ('main', 0, 4, 6); \
         DELETE FROM meta.schema_steps WHERE step = '0132_imposter_bake_class';",
    )
    .execute(pool)
    .await
    .unwrap();
    let done = schema_migrate::migrate(pool, SCHEMA_SQL, MIGRATIONS_SQL)
        .await
        .unwrap();
    assert_eq!(done.steps, ["0132_imposter_bake_class"]);
    assert_eq!(
        count(
            pool,
            "SELECT count(*) FROM ops.imposter_bakes \
             WHERE realm = 'main' AND status = 'queued' AND NOT rebake"
        )
        .await,
        1,
        "the row is kept, never baked"
    );
    assert_end_state(pool).await;
    db.close().await;
}

#[tokio::test]
async fn a_fresh_database_already_has_the_bake_queue() {
    let Some(db) = OwnedDatabase::new().await else {
        eprintln!("SKIP: the imposter bake queue upgrade needs CATALYST_TEST_DATABASE_URL");
        return;
    };
    assert_end_state(&db.pool).await;
    db.close().await;
}
