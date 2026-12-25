//! The imposter bake queue reaches an existing database through the object
//! pass: a database without `ops.imposter_bakes` and its claims sequence
//! ends as a fresh one does, with no step run. A queue of the earlier 32-bit
//! keys gets its rows' archives (`version`, `key`) and their primary key from
//! step 0148, the earlier rows kept as naming none.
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
            "SELECT count(*) FROM pg_constraint \
             WHERE conrelid = 'ops.imposter_bakes'::regclass AND contype = 'c'"
        )
        .await,
        5,
        "the status, realm, level, failures and archive checks"
    );

    // A row is queued by default, never baked, and a claim draws a fence above 0.
    const ROW: &str = "INSERT INTO ops.imposter_bakes (realm, version, level, x, y, key) \
                       VALUES ($1, 1, 0, 1, 2, $2)";
    let key = "0123456789abcdef0123456789abcdef";
    let other = "fedcba9876543210fedcba9876543210";
    for (realm, key) in [("probe", key), ("other", other)] {
        sqlx::query(ROW)
            .bind(realm)
            .bind(key)
            .execute(pool)
            .await
            .unwrap();
    }
    let refused = sqlx::query(ROW)
        .bind("other")
        .bind(key)
        .execute(pool)
        .await
        .unwrap_err();
    assert!(
        refused.to_string().contains("imposter_bakes_pkey"),
        "an archive once, whatever the realm: {refused}"
    );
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
    for (version, key) in [
        (1i16, "0123456789ABCDEF0123456789abcdef"),
        (1, "42"),
        (1, ""),
        (-1, "0123456789abcdef0123456789abcdef"),
    ] {
        let refused = sqlx::query("UPDATE ops.imposter_bakes SET version = $1, key = $2")
            .bind(version)
            .bind(key)
            .execute(pool)
            .await
            .unwrap_err();
        assert!(
            refused.to_string().contains("imposter_bakes_archive_check"),
            "{version} {key:?}: {refused}"
        );
    }
    let refused = sqlx::query("UPDATE ops.imposter_bakes SET status = 'done'")
        .execute(pool)
        .await
        .unwrap_err();
    assert!(
        refused.to_string().contains("imposter_bakes_status_check"),
        "{refused}"
    );
    sqlx::query("DELETE FROM ops.imposter_bakes WHERE realm IN ('probe', 'other')")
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

/// A queue of the earlier 32-bit keys takes step 0148: its rows stay, naming no
/// archive, two realms' rows of one tile included, and a row's realm may be an
/// address of up to 255 characters.
#[tokio::test]
async fn a_queue_of_the_earlier_keys_gains_the_archive_columns() {
    let Some(db) = OwnedDatabase::new().await else {
        eprintln!("SKIP: the imposter bake queue upgrade needs CATALYST_TEST_DATABASE_URL");
        return;
    };
    let pool = &db.pool;
    sqlx::raw_sql(
        "ALTER TABLE ops.imposter_bakes DROP CONSTRAINT imposter_bakes_archive_check;
         ALTER TABLE ops.imposter_bakes DROP CONSTRAINT imposter_bakes_pkey;
         ALTER TABLE ops.imposter_bakes DROP COLUMN version, DROP COLUMN key;
         ALTER TABLE ops.imposter_bakes
             ADD CONSTRAINT imposter_bakes_pkey PRIMARY KEY (realm, level, x, y);
         ALTER TABLE ops.imposter_bakes DROP CONSTRAINT imposter_bakes_realm_check;
         ALTER TABLE ops.imposter_bakes
             ADD CONSTRAINT imposter_bakes_realm_check CHECK (length(realm) BETWEEN 1 AND 63);
         DELETE FROM meta.schema_steps WHERE step = '0148_imposter_bake_archives';
         INSERT INTO ops.imposter_bakes (realm, level, x, y)
             VALUES ('main', 0, 3, 4), ('other', 0, 3, 4);",
    )
    .execute(pool)
    .await
    .unwrap();
    let done = schema_migrate::migrate(pool, SCHEMA_SQL, MIGRATIONS_SQL)
        .await
        .unwrap();
    assert_eq!(done.steps, ["0148_imposter_bake_archives"]);
    assert_eq!(
        count(
            pool,
            "SELECT count(*) FROM ops.imposter_bakes \
              WHERE realm IN ('main', 'other') AND x = 3 AND version = 0"
        )
        .await,
        2,
        "the earlier rows are kept, naming no archive"
    );
    let address = |len: usize| format!("https://{}", "a".repeat(len - "https://".len()));
    const ROW: &str = "INSERT INTO ops.imposter_bakes (realm, version, level, x, y, key) \
                       VALUES ($1, 1, 0, 5, 6, $2)";
    sqlx::query(ROW)
        .bind(address(255))
        .bind("0123456789abcdef0123456789abcdef")
        .execute(pool)
        .await
        .unwrap();
    assert!(
        sqlx::query(ROW)
            .bind(address(256))
            .bind("fedcba9876543210fedcba9876543210")
            .execute(pool)
            .await
            .is_err(),
        "a realm longer than an address a row holds is refused"
    );
    sqlx::query("DELETE FROM ops.imposter_bakes")
        .execute(pool)
        .await
        .unwrap();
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
