//! Commit and upgrade contracts for owner display revisions.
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
                panic!("display revision tests require CATALYST_TEST_DATABASE_URL in CI")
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
            "catalyst_test_lib_{}_display_{}",
            std::process::id(),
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

async fn revision(pool: &PgPool, owner: &str) -> i64 {
    sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT COALESCE((SELECT revision FROM {owner} WHERE singleton), 0)"
    )))
    .fetch_one(pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn display_revisions_upgrade_preserves_rows_and_covers_every_statement_writer() {
    let Some(db) = OwnedDatabase::new().await else {
        return;
    };
    sqlx::raw_sql(
        "INSERT INTO worlds.worlds(name) VALUES ('revision.dcl.eth');
        DROP TABLE worlds.index_revision CASCADE;
        DROP TABLE credits.packs_revision CASCADE;
        DROP TABLE shop.picks_revision CASCADE;
        DROP TABLE camera_reel.withheld_revision CASCADE;
        DROP FUNCTION worlds.advance_index_revision() CASCADE;
        DROP FUNCTION credits.advance_packs_revision() CASCADE;
        DROP FUNCTION shop.advance_picks_revision() CASCADE;
        DROP FUNCTION camera_reel.advance_withheld_revision() CASCADE;
        DELETE FROM meta.schema_steps WHERE step LIKE '0101%';",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    let done = schema_migrate::migrate(&db.pool, SCHEMA_SQL, MIGRATIONS_SQL)
        .await
        .unwrap();
    assert!(!done.is_empty());
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM worlds.worlds WHERE name='revision.dcl.eth')",
    )
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert!(exists);
    assert!(
        schema_migrate::migrate(&db.pool, SCHEMA_SQL, MIGRATIONS_SQL)
            .await
            .unwrap()
            .is_empty()
    );
    // Empty statements also fire. This covers direct SQL/import writers without
    // depending on application invalidation or one fixture's row shape.
    for (table, owner, key) in [
        ("worlds.worlds", "worlds.index_revision", "name"),
        ("worlds.world_scenes", "worlds.index_revision", "world_name"),
        ("credits.packs", "credits.packs_revision", "sku"),
        ("shop.picks", "shop.picks_revision", "item_id"),
        (
            "camera_reel.withheld_blobs",
            "camera_reel.withheld_revision",
            "hash",
        ),
    ] {
        for statement in [
            format!("INSERT INTO {table} SELECT * FROM {table} WHERE false"),
            format!("UPDATE {table} SET {key}={key} WHERE false"),
            format!("DELETE FROM {table} WHERE false"),
            format!("TRUNCATE {table} CASCADE"),
        ] {
            let before = revision(&db.pool, owner).await;
            sqlx::raw_sql(sqlx::AssertSqlSafe(statement))
                .execute(&db.pool)
                .await
                .unwrap();
            assert!(revision(&db.pool, owner).await > before, "{table}");
        }
    }
    db.close().await;
}

#[tokio::test]
async fn display_revision_changes_follow_commit_order_and_rollback() {
    let Some(db) = OwnedDatabase::new().await else {
        return;
    };
    let reader = PgPoolOptions::new()
        .max_connections(2)
        .connect_with((*db.pool.connect_options()).clone())
        .await
        .unwrap();
    let initial = revision(&reader, "worlds.index_revision").await;
    let mut first = db.pool.begin().await.unwrap();
    sqlx::query("UPDATE worlds.worlds SET name=name WHERE false")
        .execute(&mut *first)
        .await
        .unwrap();
    assert_eq!(revision(&reader, "worlds.index_revision").await, initial);
    let second_pool = reader.clone();
    let second = tokio::spawn(async move {
        sqlx::query("UPDATE worlds.world_scenes SET world_name=world_name WHERE false")
            .execute(&second_pool)
            .await
            .unwrap();
    });
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    assert!(
        !second.is_finished(),
        "the shared revision serializes writer commits"
    );
    first.commit().await.unwrap();
    second.await.unwrap();
    assert_eq!(
        revision(&reader, "worlds.index_revision").await,
        initial + 2
    );
    let mut rolled_back = db.pool.begin().await.unwrap();
    sqlx::query("DELETE FROM worlds.worlds WHERE false")
        .execute(&mut *rolled_back)
        .await
        .unwrap();
    rolled_back.rollback().await.unwrap();
    assert_eq!(
        revision(&reader, "worlds.index_revision").await,
        initial + 2
    );
    reader.close().await;
    db.close().await;
}
