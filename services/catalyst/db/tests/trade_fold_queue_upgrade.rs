//! Upgrade regression for the trade-events fold queue: the object pass
//! creates the queue, its trigger and the refold index, and queues once every
//! trade that has no verdict row.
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
                panic!("trade fold queue upgrade requires CATALYST_TEST_DATABASE_URL in CI")
            }
            Err(_) => return None,
        };
        let options: PgConnectOptions = url.parse().unwrap();
        let admin = PgPoolOptions::new()
            .max_connections(1)
            .connect_with(options.clone().database("postgres"))
            .await
            .unwrap();
        let name = format!("catalyst_test_fold_queue_{}", uuid::Uuid::new_v4().simple());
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

async fn insert_trade(pool: &PgPool, network: &str, signature: &str) -> String {
    sqlx::query_scalar(
        "INSERT INTO shop.trades (network, chain_id, signature, hashed_signature, checks, signer, type, \
             expires_at, effective_since) \
         VALUES ($1, 137, $2, $2, '{}', '0x00000000000000000000000000000000000000a1', 'public_nft_order', \
             timezone('UTC', now()), timezone('UTC', now())) \
         RETURNING id::text",
    )
    .bind(network)
    .bind(signature)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn verdict(pool: &PgPool, trade: &str, folded_block: i64) {
    sqlx::query(
        "INSERT INTO shop.trade_chain_state (trade_id, network, status, folded_block) \
         VALUES ($1::uuid, 'matic', 'open', $2)",
    )
    .bind(trade)
    .bind(folded_block)
    .execute(pool)
    .await
    .unwrap();
}

async fn queued(pool: &PgPool) -> Vec<(String, String)> {
    sqlx::query_as("SELECT trade_id::text, network FROM shop.trade_fold_queue ORDER BY trade_id")
        .fetch_all(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn the_object_pass_queues_every_trade_without_a_verdict_once() {
    let Some(db) = OwnedDatabase::new().await else {
        return;
    };
    let pool = &db.pool;
    // The layout before the queue.
    sqlx::raw_sql(
        "DROP TRIGGER trades_queue_fold ON shop.trades; \
         DROP TRIGGER trades_requeue_fold ON shop.trades; \
         DROP FUNCTION shop.queue_trade_fold(); \
         DROP FUNCTION shop.requeue_trade_fold(); \
         DROP TABLE shop.trade_fold_queue; \
         DROP INDEX shop.trade_chain_state_unfolded_idx",
    )
    .execute(pool)
    .await
    .unwrap();
    let folded = insert_trade(pool, "matic", "folded").await;
    verdict(pool, &folded, 10).await;
    let refold = insert_trade(pool, "matic", "refold").await;
    verdict(pool, &refold, -1).await;
    let new = insert_trade(pool, "MATIC", "new").await;
    let stray = insert_trade(pool, "polygon", "stray").await;

    let done = schema_migrate::migrate(pool, SCHEMA_SQL, MIGRATIONS_SQL)
        .await
        .unwrap();
    assert!(done.steps.is_empty());
    for created in [
        schema_migrate::Object::Relation("shop.trade_fold_queue".into()),
        schema_migrate::Object::Index("shop.trade_chain_state_unfolded_idx".into()),
        schema_migrate::Object::Index("shop.trade_fold_queue_network_idx".into()),
        schema_migrate::Object::Function {
            schema: "shop".into(),
            name: "queue_trade_fold".into(),
        },
        schema_migrate::Object::Function {
            schema: "shop".into(),
            name: "requeue_trade_fold".into(),
        },
        schema_migrate::Object::Trigger {
            name: "trades_queue_fold".into(),
            table: "shop.trades".into(),
        },
        schema_migrate::Object::Trigger {
            name: "trades_requeue_fold".into(),
            table: "shop.trades".into(),
        },
    ] {
        assert!(done.created.contains(&created), "{created:?}: {done:?}");
    }
    // The trades with no verdict row; the refold index serves the other.
    let mut want = vec![(new, "matic".to_string()), (stray, "polygon".to_string())];
    want.sort();
    assert_eq!(queued(pool).await, want);
    let unfolded: Vec<String> = sqlx::query_scalar(
        "SELECT trade_id::text FROM shop.trade_chain_state WHERE folded_block < 0",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    assert_eq!(unfolded, vec![refold]);

    // The trigger queues the next trade, and a second run queues nothing again.
    sqlx::query("DELETE FROM shop.trade_fold_queue")
        .execute(pool)
        .await
        .unwrap();
    let later = insert_trade(pool, "ethereum", "later").await;
    assert!(
        schema_migrate::migrate(pool, SCHEMA_SQL, MIGRATIONS_SQL)
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(queued(pool).await, vec![(later, "ethereum".to_string())]);
    db.close().await;
}
