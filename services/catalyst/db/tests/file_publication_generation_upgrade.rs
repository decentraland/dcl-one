//! The publication ledger's steps (0130 generation, 0131 checks), the
//! manifests' step (0134 their body check and shared bundle lists) and the
//! object pass bring a database to the same end state from the table's first shape and fresh, and the
//! manifest table arrives through the object pass alone. A manifest row
//! written before the lists has none. A ledger that carries the withdrawn `retired_at` column loses its
//! check and index and keeps the column and its rows: a step drops no column
//! and deletes no row. A step the ledger records and this binary no longer
//! embeds is ignored.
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
                panic!("the publication ledger upgrade requires CATALYST_TEST_DATABASE_URL in CI")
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
            "catalyst_test_file_publications_{}",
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

const GENERATION: &str = "0130_file_publication_generation";
const CHECKS: &str = "0131_file_publication_checks";
const ASSETS: &str = "0134_asset_bundle_manifest_body_and_assets";
/// A step an earlier build of the ledger recorded; this binary has none.
const WITHDRAWN: &str = "0127_file_publication_retired_at";

async fn count(pool: &PgPool, sql: &'static str) -> i64 {
    sqlx::query_scalar(sql).fetch_one(pool).await.unwrap()
}

/// The table in its first shape, with two rows, and no sequence or manifest
/// table.
const FIRST_SHAPE: &str = "DROP TABLE ops.file_publications; \
     DROP TABLE ops.asset_bundle_manifests; \
     DROP SEQUENCE ops.file_publication_generation; \
     CREATE TABLE ops.file_publications ( \
         namespace text NOT NULL, \
         key text NOT NULL, \
         sha256 bytea, \
         size bigint, \
         published_at timestamp without time zone NOT NULL DEFAULT now(), \
         CONSTRAINT file_publications_pkey PRIMARY KEY (namespace, key), \
         CONSTRAINT file_publications_namespace_check \
             CHECK (namespace IN ('asset-bundles', 'imposters')), \
         CONSTRAINT file_publications_key_check CHECK (length(key) BETWEEN 1 AND 2048), \
         CONSTRAINT file_publications_digest_check CHECK ( \
             (sha256 IS NULL AND size IS NULL) \
             OR (length(sha256) = 32 AND size >= 0))); \
     INSERT INTO ops.file_publications (namespace, key, sha256, size) VALUES \
         ('asset-bundles', 'v1/a', decode(repeat('ab', 32), 'hex'), 7), \
         ('imposters', 'realms/x/0/1,2.3.zip', decode(repeat('cd', 32), 'hex'), 0);";

/// A ledger that also holds a tombstone column, its check, its index and a
/// tombstone row, and the manifest table as first created.
const WITH_RETIRED_AT: &str = "ALTER TABLE ops.file_publications \
         ADD COLUMN generation bigint NOT NULL DEFAULT 0, \
         ADD COLUMN retired_at timestamp without time zone, \
         ADD CONSTRAINT file_publications_retired_check \
             CHECK (retired_at IS NULL OR sha256 IS NULL); \
     CREATE INDEX file_publications_retired_at_idx \
         ON ops.file_publications (namespace, retired_at) WHERE retired_at IS NOT NULL; \
     INSERT INTO ops.file_publications (namespace, key, generation, retired_at) \
         VALUES ('asset-bundles', 'v1/retired', 5, now()); \
     CREATE SEQUENCE ops.file_publication_generation AS bigint; \
     CREATE TABLE ops.asset_bundle_manifests ( \
         key text NOT NULL, \
         entity_id text NOT NULL, \
         body bytea, \
         sha256 bytea, \
         revision timestamp without time zone, \
         generation bigint NOT NULL, \
         published_at timestamp without time zone NOT NULL DEFAULT now(), \
         retired_at timestamp without time zone, \
         CONSTRAINT asset_bundle_manifests_pkey PRIMARY KEY (key), \
         CONSTRAINT asset_bundle_manifests_key_check CHECK (length(key) BETWEEN 1 AND 2048), \
         CONSTRAINT asset_bundle_manifests_entity_id_check \
             CHECK (length(entity_id) BETWEEN 1 AND 128), \
         CONSTRAINT asset_bundle_manifests_body_check CHECK ( \
             (body IS NULL AND sha256 IS NULL AND retired_at IS NOT NULL) \
             OR (octet_length(body) BETWEEN 1 AND 4194304 AND length(sha256) = 32 \
                 AND retired_at IS NULL))); \
     CREATE INDEX asset_bundle_manifests_entity_id_idx \
         ON ops.asset_bundle_manifests (entity_id); \
     CREATE INDEX asset_bundle_manifests_retired_at_idx \
         ON ops.asset_bundle_manifests (retired_at) WHERE retired_at IS NOT NULL;";

/// A live manifest row of the table as first created.
const LIVE_MANIFEST: &str = "INSERT INTO ops.asset_bundle_manifests \
         (key, entity_id, body, sha256, generation) \
     VALUES ('manifest/old_mac.json', 'old', '\\x7b7d', decode(repeat('ef', 32), 'hex'), 3);";

/// The constraints and indexes of the two tables, as the catalogue spells them.
async fn layout(pool: &PgPool) -> Vec<String> {
    let mut facts: Vec<String> = sqlx::query_scalar(
        "SELECT 'constraint ' || conrelid::regclass::text || ' ' || conname || ' ' \
                || pg_get_constraintdef(oid) \
           FROM pg_constraint \
          WHERE conrelid IN ('ops.file_publications'::regclass, \
                             'ops.asset_bundle_manifests'::regclass) \
         UNION ALL SELECT 'index ' || indexdef FROM pg_indexes \
          WHERE schemaname = 'ops' \
            AND tablename IN ('file_publications', 'asset_bundle_manifests') \
         UNION ALL SELECT 'column ' || table_name || '.' || column_name || ' ' || data_type \
                || ' ' || is_nullable || ' ' || coalesce(column_default, '') \
           FROM information_schema.columns \
          WHERE table_schema = 'ops' \
            AND table_name IN ('file_publications', 'asset_bundle_manifests')",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    facts.sort();
    facts
}

/// Each statement is refused by the check named in it.
async fn assert_refused(pool: &PgPool, check: &str, statements: &[&'static str]) {
    for statement in statements {
        let refused = sqlx::query(*statement).execute(pool).await.unwrap_err();
        assert!(
            refused.to_string().contains(check),
            "{statement}: {refused}"
        );
    }
}

/// What an operator runs after the checks step: both checks validated.
const VALIDATE: &str = "ALTER TABLE ops.file_publications \
         VALIDATE CONSTRAINT file_publications_digest_check; \
     ALTER TABLE ops.asset_bundle_manifests \
         VALIDATE CONSTRAINT asset_bundle_manifests_body_check;";

async fn forget_steps(pool: &PgPool, steps: &[&str]) {
    for step in steps {
        sqlx::query("DELETE FROM meta.schema_steps WHERE step = $1")
            .bind(step)
            .execute(pool)
            .await
            .unwrap();
    }
}

/// The end state `schemas/60_ops.sql` describes, with `rows` upgraded rows
/// at generation 0, and the manifest table with its checks and indexes.
async fn assert_end_state(pool: &PgPool, rows: i64) {
    assert_eq!(
        count(
            pool,
            "SELECT count(*) FROM ops.file_publications \
             WHERE generation = 0 AND length(sha256) = 32"
        )
        .await,
        rows,
        "the rows are kept at generation 0"
    );
    let first: i64 = sqlx::query_scalar("SELECT nextval('ops.file_publication_generation')")
        .fetch_one(pool)
        .await
        .unwrap();
    assert!(
        first >= 1,
        "a drawn generation is never an upgraded row's 0"
    );
    assert_eq!(
        count(
            pool,
            "SELECT count(*) FROM pg_indexes WHERE schemaname = 'ops' \
             AND tablename = 'asset_bundle_manifests' \
             AND indexname IN ('asset_bundle_manifests_pkey', \
                               'asset_bundle_manifests_retired_at_idx', \
                               'asset_bundle_manifests_assets_idx', \
                               'asset_bundle_manifests_unlisted_idx', \
                               'asset_bundle_manifests_denied_idx')"
        )
        .await,
        5,
        "the manifest table and its indexes come from the object pass"
    );
    assert_eq!(
        count(
            pool,
            "SELECT count(*) FROM pg_indexes WHERE schemaname = 'ops' \
             AND indexname IN ('asset_bundle_manifests_entity_id_idx', \
                               'file_publications_retired_at_idx')"
        )
        .await,
        0
    );

    // A NULL beside a value passes neither check.
    assert_refused(
        pool,
        "asset_bundle_manifests_body_check",
        &[
            "INSERT INTO ops.asset_bundle_manifests (key, entity_id, body, generation) \
             VALUES ('manifest/mix_mac.json', 'mix', '\\x7b7d', 1)",
            "INSERT INTO ops.asset_bundle_manifests (key, entity_id, sha256, generation) \
             VALUES ('manifest/mix_mac.json', 'mix', decode(repeat('ef', 32), 'hex'), 1)",
            "INSERT INTO ops.asset_bundle_manifests (key, entity_id, generation) \
             VALUES ('manifest/mix_mac.json', 'mix', 1)",
        ],
    )
    .await;
    assert_refused(
        pool,
        "file_publications_digest_check",
        &[
            "INSERT INTO ops.file_publications (namespace, key, sha256) \
             VALUES ('asset-bundles', 'v1/mix', decode(repeat('ef', 32), 'hex'))",
            "INSERT INTO ops.file_publications (namespace, key, size) \
             VALUES ('asset-bundles', 'v1/mix', 1)",
        ],
    )
    .await;

    // A live manifest holds a body and a digest; a tombstone neither.
    sqlx::query(
        "INSERT INTO ops.asset_bundle_manifests (key, entity_id, body, sha256, generation) \
         VALUES ('manifest/probe_mac.json', 'probe', '\\x7b7d', decode(repeat('ef', 32), 'hex'), \
                 nextval('ops.file_publication_generation'))",
    )
    .execute(pool)
    .await
    .unwrap();
    let refused = sqlx::query(
        "UPDATE ops.asset_bundle_manifests SET retired_at = now() \
         WHERE key = 'manifest/probe_mac.json'",
    )
    .execute(pool)
    .await
    .unwrap_err();
    assert!(
        refused
            .to_string()
            .contains("asset_bundle_manifests_body_check"),
        "{refused}"
    );
    sqlx::query(
        "UPDATE ops.asset_bundle_manifests SET body = NULL, sha256 = NULL, retired_at = now(), \
                generation = nextval('ops.file_publication_generation') \
         WHERE key = 'manifest/probe_mac.json'",
    )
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
async fn the_generation_step_upgrades_the_first_shape_with_rows() {
    let Some(db) = OwnedDatabase::new().await else {
        eprintln!("SKIP: the publication ledger upgrade needs CATALYST_TEST_DATABASE_URL");
        return;
    };
    let pool = &db.pool;
    sqlx::raw_sql(FIRST_SHAPE).execute(pool).await.unwrap();
    forget_steps(pool, &[GENERATION, CHECKS]).await;
    let done = schema_migrate::migrate(pool, SCHEMA_SQL, MIGRATIONS_SQL)
        .await
        .unwrap();
    assert_eq!(done.steps, [GENERATION, CHECKS]);
    assert_end_state(pool, 2).await;
    db.close().await;
}

/// A ledger that ran the withdrawn tombstone step: it records that step,
/// holds the column, its check, its index and a tombstone row, and the
/// manifest table with its first check and index. The checks step drops the
/// old check and index and replaces both digest checks; the recorded step
/// this binary lacks is ignored by the migration and by its status. The
/// column and the row with no digest stay, the only difference from a fresh
/// layout, and the row can take a digest again.
#[tokio::test]
async fn a_ledger_that_ran_the_withdrawn_tombstone_step_upgrades_and_starts() {
    let Some(db) = OwnedDatabase::new().await else {
        eprintln!("SKIP: the publication ledger upgrade needs CATALYST_TEST_DATABASE_URL");
        return;
    };
    let Some(fresh) = OwnedDatabase::new().await else {
        unreachable!("the first database was created");
    };
    let pool = &db.pool;
    sqlx::raw_sql(FIRST_SHAPE).execute(pool).await.unwrap();
    sqlx::raw_sql(WITH_RETIRED_AT).execute(pool).await.unwrap();
    sqlx::raw_sql(LIVE_MANIFEST).execute(pool).await.unwrap();
    forget_steps(pool, &[CHECKS, ASSETS]).await;
    sqlx::query(
        "INSERT INTO meta.schema_steps (step, sha256, created_fresh) \
         VALUES ($1, repeat('0', 64), false)",
    )
    .bind(WITHDRAWN)
    .execute(pool)
    .await
    .unwrap();

    let before = schema_migrate::status(pool, SCHEMA_SQL, MIGRATIONS_SQL)
        .await
        .unwrap();
    assert_eq!(before.pending_steps, [CHECKS, ASSETS]);
    assert!(before.drifted_steps.is_empty() && before.refused_step.is_none());
    let done = schema_migrate::migrate(pool, SCHEMA_SQL, MIGRATIONS_SQL)
        .await
        .unwrap();
    assert_eq!(done.steps, [CHECKS, ASSETS]);
    assert_eq!(
        count(
            pool,
            "SELECT count(*) FROM ops.asset_bundle_manifests \
             WHERE key = 'manifest/old_mac.json' AND assets IS NULL AND body IS NOT NULL"
        )
        .await,
        1,
        "a live row written before the lists keeps its body and has none"
    );
    sqlx::query("DELETE FROM ops.asset_bundle_manifests WHERE key = 'manifest/old_mac.json'")
        .execute(pool)
        .await
        .unwrap();
    let after = schema_migrate::status(pool, SCHEMA_SQL, MIGRATIONS_SQL)
        .await
        .unwrap();
    assert!(
        after.pending_steps.is_empty()
            && after.drifted_steps.is_empty()
            && after.refused_step.is_none(),
        "{:?} {:?} {:?}",
        after.pending_steps,
        after.drifted_steps,
        after.refused_step
    );
    assert_eq!(
        count(
            pool,
            "SELECT count(*) FROM meta.schema_steps \
             WHERE step = '0127_file_publication_retired_at'"
        )
        .await,
        1,
        "the withdrawn step's record is left alone"
    );

    // The row left without a digest takes one: no check ties it to `retired_at`.
    sqlx::query(
        "UPDATE ops.file_publications \
            SET sha256 = decode(repeat('ab', 32), 'hex'), size = 7, \
                generation = nextval('ops.file_publication_generation') \
          WHERE namespace = 'asset-bundles' AND key = 'v1/retired'",
    )
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("DELETE FROM ops.file_publications WHERE key = 'v1/retired'")
        .execute(pool)
        .await
        .unwrap();

    // The step leaves both checks unvalidated; these rows pass them.
    assert_eq!(
        count(
            pool,
            "SELECT count(*) FROM pg_constraint WHERE NOT convalidated \
               AND conname IN ('file_publications_digest_check', \
                               'asset_bundle_manifests_body_check')"
        )
        .await,
        2
    );
    sqlx::raw_sql(VALIDATE).execute(pool).await.unwrap();
    let column = "column file_publications.retired_at timestamp without time zone YES ";
    let mut upgraded = layout(pool).await;
    assert!(upgraded.iter().any(|fact| fact == column), "{upgraded:?}");
    upgraded.retain(|fact| fact != column);
    assert_eq!(
        upgraded,
        layout(&fresh.pool).await,
        "but for the column no step may drop, the layout is a fresh one"
    );
    assert_end_state(pool, 2).await;
    fresh.close().await;
    db.close().await;
}

/// A ledger holding rows only a hand could have written, which the older
/// checks let through (a NULL beside a value makes them unknown, which
/// passes) and the tightened ones refuse: a size with no digest, and a
/// manifest row with no body that is not retired. The checks step does not
/// fail on them and startup is not blocked: the rows stay, every new write
/// is checked, and validating a check fails until its rows are cleared.
#[tokio::test]
async fn rows_that_violate_the_tightened_checks_do_not_block_the_step() {
    let Some(db) = OwnedDatabase::new().await else {
        eprintln!("SKIP: the publication ledger upgrade needs CATALYST_TEST_DATABASE_URL");
        return;
    };
    let Some(fresh) = OwnedDatabase::new().await else {
        unreachable!("the first database was created");
    };
    let pool = &db.pool;
    sqlx::raw_sql(FIRST_SHAPE).execute(pool).await.unwrap();
    sqlx::raw_sql(WITH_RETIRED_AT).execute(pool).await.unwrap();
    sqlx::raw_sql(
        "DELETE FROM ops.file_publications WHERE key = 'v1/retired'; \
         INSERT INTO ops.file_publications (namespace, key, sha256, size) \
             VALUES ('asset-bundles', 'v1/by-hand', NULL, 5); \
         INSERT INTO ops.asset_bundle_manifests (key, entity_id, body, sha256, generation) \
             VALUES ('manifest/by-hand_mac.json', 'by-hand', NULL, NULL, 1);",
    )
    .execute(pool)
    .await
    .unwrap();
    forget_steps(pool, &[CHECKS, ASSETS]).await;

    let done = schema_migrate::migrate(pool, SCHEMA_SQL, MIGRATIONS_SQL)
        .await
        .unwrap();
    assert_eq!(done.steps, [CHECKS, ASSETS]);
    let after = schema_migrate::status(pool, SCHEMA_SQL, MIGRATIONS_SQL)
        .await
        .unwrap();
    assert!(
        after.pending_steps.is_empty()
            && after.drifted_steps.is_empty()
            && after.refused_step.is_none()
    );
    assert_eq!(
        count(
            pool,
            "SELECT (SELECT count(*) FROM ops.file_publications WHERE key = 'v1/by-hand') \
                  + (SELECT count(*) FROM ops.asset_bundle_manifests)"
        )
        .await,
        2,
        "the rows are left as they were"
    );

    // New writes of the same shapes are refused.
    assert_refused(
        pool,
        "file_publications_digest_check",
        &[
            "INSERT INTO ops.file_publications (namespace, key, sha256, size) \
             VALUES ('asset-bundles', 'v1/new', NULL, 5)",
            "UPDATE ops.file_publications SET size = 6 WHERE key = 'v1/by-hand'",
        ],
    )
    .await;
    assert_refused(
        pool,
        "asset_bundle_manifests_body_check",
        &[
            "INSERT INTO ops.asset_bundle_manifests (key, entity_id, body, sha256, generation) \
             VALUES ('manifest/new_mac.json', 'new', NULL, NULL, 2)",
        ],
    )
    .await;

    // Validation names the check while its rows are there, and passes once
    // the operator has cleared them.
    assert_refused(
        pool,
        "file_publications_digest_check",
        &["ALTER TABLE ops.file_publications \
           VALIDATE CONSTRAINT file_publications_digest_check"],
    )
    .await;
    assert_refused(
        pool,
        "asset_bundle_manifests_body_check",
        &["ALTER TABLE ops.asset_bundle_manifests \
           VALIDATE CONSTRAINT asset_bundle_manifests_body_check"],
    )
    .await;
    assert_eq!(
        count(
            pool,
            "SELECT count(*) FROM ops.file_publications \
              WHERE (sha256 IS NULL) <> (size IS NULL)"
        )
        .await,
        1,
        "the query that finds a ledger row to clear"
    );
    assert_eq!(
        count(
            pool,
            "SELECT count(*) FROM ops.asset_bundle_manifests \
              WHERE (body IS NULL) <> (sha256 IS NULL) OR (body IS NULL) <> (retired_at IS NOT NULL)"
        )
        .await,
        1,
        "the query that finds a manifest row to clear"
    );
    sqlx::raw_sql(
        "UPDATE ops.file_publications SET sha256 = NULL, size = NULL \
          WHERE (sha256 IS NULL) <> (size IS NULL); \
         DELETE FROM ops.asset_bundle_manifests \
          WHERE (body IS NULL) <> (sha256 IS NULL) OR (body IS NULL) <> (retired_at IS NOT NULL);",
    )
    .execute(pool)
    .await
    .unwrap();
    sqlx::raw_sql(VALIDATE).execute(pool).await.unwrap();
    sqlx::query("DELETE FROM ops.file_publications WHERE key = 'v1/by-hand'")
        .execute(pool)
        .await
        .unwrap();
    let column = "column file_publications.retired_at timestamp without time zone YES ";
    let mut upgraded = layout(pool).await;
    upgraded.retain(|fact| fact != column);
    assert_eq!(upgraded, layout(&fresh.pool).await);
    fresh.close().await;
    db.close().await;
}

#[tokio::test]
async fn a_fresh_database_already_has_the_end_state() {
    let Some(db) = OwnedDatabase::new().await else {
        eprintln!("SKIP: the publication ledger upgrade needs CATALYST_TEST_DATABASE_URL");
        return;
    };
    let pool = &db.pool;
    let recorded: i64 =
        sqlx::query_scalar("SELECT count(*) FROM meta.schema_steps WHERE step = ANY($1)")
            .bind([GENERATION, CHECKS, ASSETS])
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(recorded, 3, "a fresh bootstrap records the steps");
    assert_eq!(
        count(
            pool,
            "SELECT count(*) FROM information_schema.columns \
             WHERE table_schema = 'ops' AND table_name = 'file_publications' \
               AND column_name = 'retired_at'"
        )
        .await,
        0
    );
    assert_end_state(pool, 0).await;
    db.close().await;
}
