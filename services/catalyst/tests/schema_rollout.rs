//! An additive deployment with an incumbent session and a rollback reader.
use catalyst::db::{
    MIGRATIONS_SQL, SCHEMA_SQL,
    schema_migrate::{migrate, status},
    scratch::{OwnedDatabase, Schema},
};
use sqlx::Connection;
use std::collections::{BTreeMap, BTreeSet};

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

/// The base revision's rendered schema, when the run was given one.
fn rollout_base() -> Option<std::path::PathBuf> {
    let base = std::env::var_os("CATALYST_TEST_ROLLOUT_BASE");
    if base.is_none() {
        assert!(
            std::env::var_os("CATALYST_TEST_ROLLOUT_REQUIRED").is_none(),
            "missing required CATALYST_TEST_ROLLOUT_BASE fixture"
        );
        eprintln!("skipping base upgrade because CATALYST_TEST_ROLLOUT_BASE is unset");
    }
    base.map(Into::into)
}

/// A database with the layout of `base`, and that layout and its steps.
async fn base_database(tag: &str, base: &std::path::Path) -> (OwnedDatabase, String, String) {
    use catalyst::db::schema_migrate::{fresh_steps, parse_steps, record_steps};
    let prior = std::fs::read_to_string(base.join("schema.sql")).unwrap();
    let ledger = std::fs::read_to_string(base.join("migrations.sql")).unwrap();
    let db = OwnedDatabase::new(tag, Schema::Blank, 4)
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
    (db, prior, ledger)
}

/// What a write of the build already running meets: `(kind, relation, name)`
/// to its definition. A column is `nullable` or not, and `defaulted`; without
/// a default a NOT NULL one is `filled` when its table has a BEFORE INSERT row
/// trigger, else `required`. A generated column is its expression. A foreign
/// key without a referential action on delete or on update is also a
/// `reference` of the table it points to, whose deletes or key updates it can
/// fail; one with an action `carries` them on to its own table.
type Contract = BTreeMap<(String, String, String), String>;

async fn contract(pool: &sqlx::PgPool) -> Contract {
    let rows: Vec<(String, String, String, String)> = sqlx::query_as(
        "WITH tables AS (
             SELECT c.oid, n.nspname || '.' || c.relname AS name
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE c.relkind IN ('r', 'p') AND n.nspname !~ '^(pg_|information_schema$)'
         )
         SELECT 'column', t.name, t.name || '.' || a.attname,
                CASE WHEN a.attgenerated <> '' THEN
                          (SELECT 'generated ' || CASE WHEN a.attnotnull THEN 'not null ' ELSE '' END
                                  || pg_get_expr(d.adbin, d.adrelid)
                           FROM pg_attrdef d WHERE d.adrelid = a.attrelid AND d.adnum = a.attnum)
                     WHEN NOT a.attnotnull AND a.atthasdef THEN 'nullable defaulted'
                     WHEN NOT a.attnotnull THEN 'nullable'
                     WHEN a.atthasdef OR a.attidentity <> '' THEN 'defaulted'
                     WHEN EXISTS (SELECT 1 FROM pg_trigger g WHERE g.tgrelid = t.oid
                                    AND NOT g.tgisinternal AND g.tgtype & 7 = 7) THEN 'filled'
                     ELSE 'required' END
         FROM tables t JOIN pg_attribute a ON a.attrelid = t.oid
         WHERE a.attnum > 0 AND NOT a.attisdropped
         UNION ALL
         SELECT CASE WHEN c.contype IN ('p', 'u') THEN 'unique' ELSE 'constraint' END,
                t.name, t.name || '.' || c.conname, pg_get_constraintdef(c.oid)
         FROM tables t JOIN pg_constraint c ON c.conrelid = t.oid
         WHERE c.contype IN ('c', 'f', 'p', 'u', 'x')
         UNION ALL
         SELECT 'unique', t.name, t.name || '.' || x.relname, pg_get_indexdef(i.indexrelid)
         FROM tables t JOIN pg_index i ON i.indrelid = t.oid JOIN pg_class x ON x.oid = i.indexrelid
         WHERE i.indisunique AND NOT EXISTS (SELECT 1 FROM pg_constraint c
                                             WHERE c.conindid = i.indexrelid AND c.contype IN ('p', 'u', 'x'))
         UNION ALL
         SELECT 'reference', t.name, o.name || '.' || c.conname, pg_get_constraintdef(c.oid)
         FROM tables t JOIN pg_constraint c ON c.confrelid = t.oid JOIN tables o ON o.oid = c.conrelid
         WHERE c.contype = 'f' AND c.conparentid = 0
           AND (c.confdeltype IN ('a', 'r') OR c.confupdtype IN ('a', 'r'))
         UNION ALL
         SELECT 'carries', o.name, t.name, ''
         FROM tables t JOIN pg_constraint c ON c.confrelid = t.oid JOIN tables o ON o.oid = c.conrelid
         WHERE c.contype = 'f' AND NOT (c.confdeltype IN ('a', 'r') AND c.confupdtype IN ('a', 'r'))
         UNION ALL
         SELECT 'trigger', t.name, t.name || '.' || g.tgname, pg_get_triggerdef(g.oid)
         FROM tables t JOIN pg_trigger g ON g.tgrelid = t.oid WHERE NOT g.tgisinternal
         UNION ALL
         SELECT 'function', '', n.nspname || '.' || p.proname,
                string_agg(pg_get_functiondef(p.oid), ';' ORDER BY p.oid::regprocedure::text)
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE p.prokind IN ('f', 'p') AND n.nspname !~ '^(pg_|information_schema$)'
         GROUP BY n.nspname, p.proname",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    rows.into_iter()
        .map(|(kind, relation, name, state)| ((kind, relation, name), state))
        .collect()
}

/// The `-- running build: <object> <reason>` lines of a layout and its steps.
fn notes(sql: &str) -> BTreeSet<&str> {
    sql.lines()
        .filter_map(|line| line.trim().strip_prefix("-- running build: "))
        .collect()
}

/// The notes `after` has and `before` has not: a note settles only the change
/// it is written with.
fn new_notes<'a>(before: &str, after: &'a str) -> Vec<&'a str> {
    let old = notes(before);
    let new = notes(after).into_iter();
    new.filter(|note| !old.contains(note)).collect()
}

/// Why a column that was `was` (None: the running build does not know it) and
/// is now `state` can fail a write of the running build; None when it can't.
fn column_change(was: Option<&str>, state: &str) -> Option<&'static str> {
    let generated = |state: &str| state.starts_with("generated ");
    let nullable = |state: &str| state.starts_with("nullable");
    let defaulted = |state: &str| state.ends_with("defaulted");
    match was {
        _ if generated(state) => Some("is generated by an expression every write runs"),
        Some(was) if generated(was) => Some("is no longer generated"),
        Some(was) if nullable(was) && !nullable(state) => Some("no longer takes NULL"),
        Some(was) if defaulted(was) && !defaulted(state) => Some("lost its default"),
        Some("filled") if state == "required" => Some("lost the trigger that fills it"),
        None if state == "filled" => Some("has no default, so a trigger must fill it"),
        _ => None,
    }
}

/// What of `after` can fail a write the build of `before` makes. A new
/// required column always does; the rest passes once one of `notes` names the
/// object and says why that build keeps working.
fn refused(before: &Contract, after: &Contract, notes: &[&str]) -> Vec<String> {
    let known: BTreeSet<&str> = before.keys().map(|(_, r, _)| &**r).collect();
    // The tables a delete or an update of the running build ends up in.
    let mut reached = known.clone();
    loop {
        let carried = after.keys().filter(|(kind, table, from)| {
            kind == "carries" && reached.contains(&**from) && !reached.contains(&**table)
        });
        let carried: Vec<&str> = carried.map(|(_, table, _)| &**table).collect();
        if carried.is_empty() {
            break;
        }
        reached.extend(carried);
    }
    let noted = |name: &str| {
        notes.iter().any(|note| {
            note.split_once(' ')
                .is_some_and(|(object, reason)| object == name && !reason.trim().is_empty())
        })
    };
    let mut out = Vec::new();
    for (key @ (kind, relation, name), state) in after {
        let was = before.get(key).map(String::as_str);
        let met = if kind == "reference" {
            &reached
        } else {
            &known
        };
        if was == Some(state) || kind == "carries" || !met.contains(&**relation) {
            continue;
        }
        let why = match (&**kind, was, &**state) {
            ("column", None, "required") => {
                out.push(format!(
                    "{name}: the running build does not know this column, so its inserts fail; \
                     keep a default until no process runs that build"
                ));
                continue;
            }
            ("column", ..) => match column_change(was, state) {
                Some(why) => why,
                None => continue,
            },
            ("reference", ..) => {
                "is a new or changed foreign key that can refuse the running build's deletes or key updates"
            }
            ("function", None, _) => continue,
            ("function", ..) => "is a function the running build's statements may call, changed",
            ("trigger", ..) => "is a new or changed trigger on the running build's writes",
            _ => "is a new or changed rule on the running build's writes",
        };
        if !noted(name) {
            out.push(format!("{name}: {why}"));
        }
    }
    for key @ (kind, _, name) in before.keys() {
        if kind == "unique" && !after.contains_key(key) && !noted(name) {
            out.push(format!(
                "{name}: is gone, and the running build may name its columns in ON CONFLICT"
            ));
        }
    }
    out
}

/// The build already running keeps serving while a migration commits and until
/// the rollout ends. This change must not break its writes, or must say in
/// writing why it does not.
#[tokio::test]
async fn a_schema_change_leaves_the_running_build_its_writes() {
    let Some(base) = rollout_base() else {
        return;
    };
    let (db, prior, ledger) = base_database("running_build", &base).await;
    let before = contract(&db.pool).await;
    migrate(&db.pool, SCHEMA_SQL, MIGRATIONS_SQL).await.unwrap();
    let after = contract(&db.pool).await;
    let (old, new) = (
        format!("{prior}\n{ledger}"),
        format!("{SCHEMA_SQL}\n{MIGRATIONS_SQL}"),
    );
    let refused = refused(&before, &after, &new_notes(&old, &new));
    assert!(
        refused.is_empty(),
        "this change can break the build already running:\n  {}\nWhere that build keeps working, say why \
         in the step or beside the object under schemas/, one line each:\n  \
         -- running build: <object as named above> <reason>",
        refused.join("\n  ")
    );
    db.drop().await;
}

/// Each kind of change the check refuses, what a note settles and what needs none.
#[tokio::test]
async fn the_running_build_check_refuses_what_breaks_a_write() {
    let Some(db) = OwnedDatabase::new("running_rule", Schema::Blank, 2).await else {
        assert_ne!(std::env::var("GITHUB_ACTIONS").as_deref(), Ok("true"));
        return;
    };
    sqlx::raw_sql(
        "CREATE SCHEMA r;
         CREATE TABLE r.t (id int PRIMARY KEY, a text, b text NOT NULL DEFAULT '', c int, d int DEFAULT 1,
                           CONSTRAINT t_c_key UNIQUE (c));
         CREATE UNIQUE INDEX t_id_c_uidx ON r.t (id, c);
         CREATE TABLE r.filled (id int PRIMARY KEY);
         CREATE FUNCTION r.f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
         CREATE TRIGGER fill BEFORE INSERT ON r.filled FOR EACH ROW EXECUTE FUNCTION r.f()",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    let before = contract(&db.pool).await;
    let named = |after: &Contract, notes: &[&str]| -> BTreeSet<String> {
        refused(&before, after, notes)
            .iter()
            .map(|line| line.split_once(':').unwrap().0.to_string())
            .collect()
    };

    sqlx::raw_sql(
        "ALTER TABLE r.t ADD COLUMN plain text, ADD COLUMN counted int NOT NULL DEFAULT 0;
         CREATE INDEX t_a_idx ON r.t (a);
         CREATE TABLE r.new (id int PRIMARY KEY, c int, x text NOT NULL CHECK (x <> ''),
                             FOREIGN KEY (id, c) REFERENCES r.t (id, c) ON DELETE CASCADE ON UPDATE CASCADE);
         CREATE TABLE r.apart (id int PRIMARY KEY);
         CREATE TABLE r.apart_child (id int REFERENCES r.apart (id));
         CREATE FUNCTION r.g() RETURNS int LANGUAGE sql AS 'SELECT 1'",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    let additive = named(&contract(&db.pool).await, &[]);
    assert!(additive.is_empty(), "{additive:?}");

    sqlx::raw_sql(
        "ALTER TABLE r.t ADD COLUMN needed text NOT NULL DEFAULT '';
         ALTER TABLE r.t ALTER COLUMN needed DROP DEFAULT, ALTER COLUMN b DROP DEFAULT, ALTER COLUMN a SET NOT NULL;
         ALTER TABLE r.filled ADD COLUMN x text NOT NULL;
         ALTER TABLE r.t ADD CONSTRAINT t_c_check CHECK (c > 0);
         ALTER TABLE r.t DROP CONSTRAINT t_c_key;
         CREATE UNIQUE INDEX t_a_key ON r.t (a);
         CREATE UNIQUE INDEX t_b_uidx ON r.t (b);
         CREATE TABLE r.child (b text REFERENCES r.t (b));
         CREATE TABLE r.moved (id int REFERENCES r.t (id) ON DELETE CASCADE);
         CREATE TABLE r.leaf (id int REFERENCES r.new (id) ON UPDATE CASCADE);
         ALTER TABLE r.t ADD COLUMN made int GENERATED ALWAYS AS (c + 1) STORED, ALTER COLUMN d DROP DEFAULT;
         CREATE OR REPLACE FUNCTION r.f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END';
         CREATE TRIGGER late AFTER INSERT ON r.t FOR EACH ROW EXECUTE FUNCTION r.f()",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    let after = contract(&db.pool).await;
    let breaking = [
        "r.t.needed",
        "r.t.a",
        "r.t.b",
        "r.t.d",
        "r.t.made",
        "r.t.t_b_uidx",
        "r.child.child_b_fkey",
        "r.moved.moved_id_fkey",
        "r.leaf.leaf_id_fkey",
        "r.filled.x",
        "r.t.t_c_check",
        "r.f",
        "r.t.late",
        "r.t.t_a_key",
        "r.t.t_c_key",
    ];
    assert_eq!(
        named(&after, &["r.t.t_c_check"]),
        breaking.map(String::from).into(),
        "a note without a reason settles nothing"
    );
    let notes = breaking.map(|name| format!("{name} the running build never writes it"));
    assert_eq!(
        named(&after, &notes.each_ref().map(String::as_str)),
        [breaking[0].to_string()].into(),
        "no note settles a new required column"
    );
    db.drop().await;
}

/// A note counts only in the change that writes it, and only on a line of its own.
#[test]
fn the_running_build_check_reads_the_notes_a_change_adds() {
    let base = "CREATE TABLE r.t (id int);\n-- running build: r.t.old it was settled then\n";
    let after = format!(
        "{base}    -- running build: r.t.new every build writes it\n\
         -- a running build: r.t.prose is not a note\nSELECT 1; -- running build: r.t.tail nor is this\n"
    );
    assert_eq!(new_notes(base, &after), ["r.t.new every build writes it"]);
    assert!(new_notes(&after, &after).is_empty());
}

/// Exercise the PR's actual common-schema upgrade with a live session using
/// the incumbent reservation format. The base renderer comes from HEAD^1.
#[tokio::test]
async fn incumbent_and_candidate_share_relay_reservations_through_expansion() {
    let Some(base) = rollout_base() else {
        return;
    };
    let (db, prior, ledger) = base_database("relay_roll", &base).await;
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
