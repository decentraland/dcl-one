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
    let code = async |steps: &str| {
        status(&db.pool, SCHEMA_SQL, steps)
            .await
            .unwrap()
            .exit_code()
    };
    assert_eq!(code(&next).await, 3);
    migrate(&db.pool, SCHEMA_SQL, &next).await.unwrap();
    assert_eq!(code(&next).await, 0);
    assert_eq!(code(MIGRATIONS_SQL).await, 0);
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
