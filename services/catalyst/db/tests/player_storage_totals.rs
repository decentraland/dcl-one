//! The per-scene totals of `worlds.player_storage` reach an existing database
//! through the object pass, and stay exact for every kind of statement.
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
                panic!(
                    "the player storage totals upgrade requires CATALYST_TEST_DATABASE_URL in CI"
                )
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
            "catalyst_test_player_totals_{}",
            uuid::Uuid::new_v4().simple()
        );
        sqlx::query(sqlx::AssertSqlSafe(format!("CREATE DATABASE \"{name}\"")))
            .execute(&admin)
            .await
            .unwrap();
        let pool = PgPoolOptions::new()
            .max_connections(5)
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

async fn run(pool: &PgPool, sql: &'static str) {
    sqlx::raw_sql(sql).execute(pool).await.unwrap();
}

/// The stored totals, once they are those of a recount.
async fn totals(pool: &PgPool) -> Vec<(String, String, i64)> {
    let stored = sqlx::query_as(
        "SELECT realm, scene_namespace, sum(bytes)::bigint FROM worlds.player_storage_totals \
         GROUP BY 1, 2 HAVING sum(bytes) <> 0 ORDER BY 1, 2",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    let counted: Vec<(String, String, i64)> = sqlx::query_as(
        "SELECT realm, scene_namespace, sum(octet_length(key) + value_size)::bigint \
         FROM worlds.player_storage GROUP BY 1, 2 ORDER BY 1, 2",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    assert_eq!(stored, counted);
    stored
}

fn total(scene: &str, bytes: i64) -> (String, String, i64) {
    ("main".into(), scene.into(), bytes)
}

const INSERT: &str = "INSERT INTO worlds.player_storage (realm, scene_namespace, player_address, key, value, value_size) \
     VALUES ('main', '0,0', '0x00000000000000000000000000000000000000a1', 'k1', '1', 10), \
            ('main', '0,0', '0x00000000000000000000000000000000000000a2', 'k1', '1', 20), \
            ('main', '1,1', '0x00000000000000000000000000000000000000a1', 'k1', '1', 30)";

/// A value held uncommitted while the object pass waits for the table is in
/// the seed, once; a second run creates and seeds nothing.
#[tokio::test]
async fn the_object_pass_counts_the_values_already_stored() {
    let Some(db) = OwnedDatabase::new().await else {
        return;
    };
    let pool = &db.pool;
    run(
        pool,
        "DROP TABLE worlds.player_storage_totals; DROP FUNCTION worlds.count_player_storage() CASCADE",
    )
    .await;
    run(pool, INSERT).await;

    let mut held = pool.begin().await.unwrap();
    sqlx::raw_sql(
        "INSERT INTO worlds.player_storage (realm, scene_namespace, player_address, key, value, value_size) \
         VALUES ('main', '1,1', '0x00000000000000000000000000000000000000a3', 'held', '1', 5)",
    )
    .execute(&mut *held)
    .await
    .unwrap();
    let migration = tokio::spawn({
        let pool = pool.clone();
        async move { schema_migrate::migrate(&pool, SCHEMA_SQL, MIGRATIONS_SQL).await }
    });
    let wait = async {
        while sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
        )
        .fetch_one(pool)
        .await
        .unwrap()
            == 0
        {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    };
    tokio::time::timeout(std::time::Duration::from_secs(30), wait)
        .await
        .expect("the migration waits for the open writer");
    held.commit().await.unwrap();
    let done = migration.await.unwrap().unwrap();

    assert!(done.steps.is_empty(), "{done:?}");
    assert!(
        done.created.contains(&schema_migrate::Object::Relation(
            "worlds.player_storage_totals".into()
        )),
        "{done:?}"
    );
    assert_eq!(totals(pool).await, [total("0,0", 34), total("1,1", 41)]);
    assert!(
        schema_migrate::migrate(pool, SCHEMA_SQL, MIGRATIONS_SQL)
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(totals(pool).await, [total("0,0", 34), total("1,1", 41)]);
    db.close().await;
}

/// Upserts, updates that move rows, deletes and TRUNCATE from any writer keep
/// the totals, and a missing total blocks no delete.
#[tokio::test]
async fn every_statement_keeps_the_totals() {
    let Some(db) = OwnedDatabase::new().await else {
        return;
    };
    let pool = &db.pool;
    run(pool, INSERT).await;
    assert_eq!(totals(pool).await, [total("0,0", 34), total("1,1", 32)]);
    // One statement that inserts a value and replaces another.
    run(
        pool,
        "INSERT INTO worlds.player_storage (realm, scene_namespace, player_address, key, value, value_size) \
         VALUES ('main', '0,0', '0x00000000000000000000000000000000000000a1', 'k1', '1', 1), \
                ('main', '0,0', '0x00000000000000000000000000000000000000a4', 'k1', '1', 4) \
         ON CONFLICT (realm, scene_namespace, player_address, key) DO UPDATE SET value_size = EXCLUDED.value_size",
    )
    .await;
    assert_eq!(totals(pool).await, [total("0,0", 31), total("1,1", 32)]);
    run(
        pool,
        "UPDATE worlds.player_storage SET scene_namespace = '2,2', key = 'longer', value_size = 7, \
             player_address = '0x00000000000000000000000000000000000000b7' WHERE scene_namespace = '1,1'",
    )
    .await;
    assert_eq!(totals(pool).await, [total("0,0", 31), total("2,2", 13)]);
    run(
        pool,
        "DELETE FROM worlds.player_storage WHERE value_size > 5",
    )
    .await;
    assert_eq!(totals(pool).await, [total("0,0", 9)]);
    run(pool, "TRUNCATE worlds.player_storage").await;
    assert_eq!(totals(pool).await, []);

    run(pool, INSERT).await;
    run(pool, "DELETE FROM worlds.player_storage_totals").await;
    run(pool, "DELETE FROM worlds.player_storage").await;
    db.close().await;
}
