//! A separate database initialized with today's schema for each migration test.
use sqlx::{
    PgPool,
    postgres::{PgConnectOptions, PgPoolOptions},
};

pub async fn pool(
    admin: &PgPool,
    name: &str,
    options: PgConnectOptions,
    connections: u32,
) -> PgPool {
    // The workspace builds the template once. A standalone database crate test
    // can run without test-support, in which case apply the schema directly.
    #[cfg(feature = "test-support")]
    catalyst_db::scratch::create_database_with_schema(admin, name).await;
    #[cfg(not(feature = "test-support"))]
    sqlx::query(sqlx::AssertSqlSafe(format!("CREATE DATABASE \"{name}\"")))
        .execute(admin)
        .await
        .unwrap();

    let pool = PgPoolOptions::new()
        .max_connections(connections)
        .connect_with(
            options
                .database(name)
                .options([("TimeZone", "UTC"), ("search_path", "content,meta")]),
        )
        .await
        .unwrap();
    #[cfg(not(feature = "test-support"))]
    catalyst_db::apply_schema(&pool).await.unwrap();
    pool
}
