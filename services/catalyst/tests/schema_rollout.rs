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
