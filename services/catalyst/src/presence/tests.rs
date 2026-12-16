//! The old crate's two database contracts (every table written in one
//! transaction, first-wins duplicates, nulls kept, a failed child insert
//! rolling the whole pass back, the memo serving the collector's commit) over
//! a fake [`Sources`], plus what v2 adds: the empty-archive envelope, the
//! route shapes after a pass, the gate on the job, the bounded retention
//! sweep and the daily rollup. DB-backed tests use the process's scratch
//! database (`CATALYST_TEST_DATABASE_URL`) under one lock (this module is the
//! only writer of `presence.*`, and "the latest snapshot" is a whole-table
//! fact), uuid-scope their keys and delete their snapshots; without the
//! variable they skip.

use std::sync::Arc;

use async_trait::async_trait;
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use chrono::{DateTime, Duration, NaiveDate, Utc};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

use super::collector::{self, SnapshotData, pass_clock, store_snapshot};
use super::model::{HotScene, Island, Peer};
use super::sources::{Observation, Sources};
use super::*;
use crate::db::SCHEMA_SQL;

static DB_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// A pass clock the tables can hold back exactly (microseconds).
fn now() -> DateTime<Utc> {
    pass_clock(Utc::now()).and_utc()
}

#[derive(Default)]
struct FakeSources {
    peers: Vec<Peer>,
    islands: Vec<Island>,
    hot_scenes: Vec<HotScene>,
    occupancy: Vec<(String, Option<String>, Vec<String>)>,
    worlds: Vec<(String, Vec<String>)>,
    /// The view is [`State::Unavailable`](crate::comms::population::State).
    unavailable: bool,
}

#[async_trait]
impl Sources for FakeSources {
    async fn observe(&self) -> anyhow::Result<Option<Observation>> {
        if self.unavailable {
            return Ok(None);
        }
        Ok(Some(Observation {
            realm: "main".into(),
            peers: self.peers.clone(),
            islands: self.islands.clone(),
            hot_scenes: self.hot_scenes.clone(),
            occupancy: self.occupancy.clone(),
            worlds: self.worlds.clone(),
        }))
    }
}

fn peer(address: &str, parcel: Option<(i32, i32)>) -> Peer {
    Peer {
        address: address.into(),
        parcel_x: parcel.map(|p| p.0),
        parcel_y: parcel.map(|p| p.1),
        position_x: parcel.map(|p| p.0 as f64 * 16.0),
        position_y: None,
        position_z: parcel.map(|p| p.1 as f64 * 16.0),
        last_ping: Some(42),
    }
}

fn hot_scene(
    id: &str,
    name: Option<&str>,
    base: Option<(i32, i32)>,
    users: Option<i32>,
    parcels: i32,
) -> HotScene {
    HotScene {
        scene_id: id.into(),
        name: name.map(Into::into),
        base_x: base.map(|b| b.0),
        base_y: base.map(|b| b.1),
        users_count: users,
        parcel_count: parcels,
        creator: None,
        description: None,
    }
}

/// The old `sample()`: duplicate peer and pointer keys, nulls, an empty world.
fn sample(taken_at: DateTime<Utc>) -> SnapshotData {
    SnapshotData {
        taken_at: taken_at.naive_utc(),
        realm: "main".into(),
        peers: vec![
            peer("0xaa", Some((1, -2))),
            peer("0xbb", None),
            peer("0xaa", Some((3, 4))),
        ],
        islands: vec![Island {
            island_id: "I1".into(),
            peer_count: 2,
            max_peers: None,
            center_x: Some(1.5),
            center_y: None,
            center_z: Some(-3.25),
            radius: Some(100.0),
        }],
        hot_scenes: vec![
            hot_scene("s1", Some("Plaza"), Some((1, -2)), Some(2), 4),
            hot_scene("s2", None, None, None, 0),
        ],
        occupancy: vec![
            (
                "1,-2".into(),
                Some("Plaza".into()),
                vec!["0xaa".into(), "0xbb".into()],
            ),
            ("1,-2".into(), Some("Dup".into()), vec![]),
            ("7,7".into(), None, vec![]),
        ],
        world_rows: vec![
            ("alice.eth".into(), vec!["0xcc".into()]),
            ("empty.eth".into(), vec![]),
        ],
        worlds_live_total: Some(4),
    }
}

async fn state(sources: FakeSources, writes_enabled: bool) -> Option<SharedState> {
    let pool = crate::db::scratch::pool(4).await?;
    Some(Arc::new(PresenceState::new(
        pool,
        Settings::new(writes_enabled),
        Arc::new(sources),
    )))
}

/// A state over a pool that never connects: for what touches no row.
fn state_without_db(writes_enabled: bool) -> SharedState {
    state_without_db_with(Settings::new(writes_enabled))
}

fn state_without_db_with(settings: Settings) -> SharedState {
    let pool = sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(std::time::Duration::from_millis(500))
        .connect_lazy("postgres://nobody@127.0.0.1:1/nowhere")
        .unwrap();
    Arc::new(PresenceState::new(
        pool,
        settings,
        Arc::new(FakeSources::default()),
    ))
}

async fn get(app: &Router, path: &str) -> (StatusCode, Option<String>, Value) {
    let res = app
        .clone()
        .oneshot(Request::builder().uri(path).body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = res.status();
    let retry_after = res
        .headers()
        .get(header::RETRY_AFTER)
        .map(|v| v.to_str().unwrap().to_string());
    let bytes = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    (
        status,
        retry_after,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn delete_snapshots(pool: &sqlx::PgPool, ids: &[i64]) {
    sqlx::query("DELETE FROM presence.snapshots WHERE id = ANY($1)")
        .bind(ids)
        .execute(pool)
        .await
        .unwrap();
}

async fn count_where(pool: &sqlx::PgPool, sql: &'static str, id: i64) -> i64 {
    sqlx::query_scalar(sql)
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn store_snapshot_writes_every_table_and_memo_serves_latest() {
    let _lock = DB_LOCK.lock().await;
    let Some(state) = state(FakeSources::default(), true).await else {
        return;
    };
    let pool = &state.pool;
    let before = state
        .queries
        .current_bundle()
        .await
        .unwrap()
        .current
        .as_ref()
        .map(|c| c.snapshot_id);

    let taken_at = now();
    let id = store_snapshot(pool, &sample(taken_at)).await.unwrap();

    let counts: (i64, i64, i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM presence.peer_snapshots WHERE snapshot_id = $1), \
                (SELECT count(*) FROM presence.island_snapshots WHERE snapshot_id = $1), \
                (SELECT count(*) FROM presence.hot_scene_snapshots WHERE snapshot_id = $1), \
                (SELECT count(*) FROM presence.scene_occupancy WHERE snapshot_id = $1), \
                (SELECT count(*) FROM presence.world_membership WHERE snapshot_id = $1)",
    )
    .bind(id)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(
        counts,
        (2, 1, 2, 2, 2),
        "ON CONFLICT DO NOTHING keeps first-wins per key"
    );

    let (parcel_x, position_z, last_ping): (Option<i32>, Option<f64>, Option<i64>) = sqlx::query_as(
        "SELECT parcel_x, position_z, last_ping FROM presence.peer_snapshots WHERE snapshot_id = $1 AND address = '0xaa'",
    )
    .bind(id)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(
        (parcel_x, position_z, last_ping),
        (Some(1), Some(-32.0), Some(42))
    );

    let (name, addresses, count, realm, occ_taken_at): (
        Option<String>,
        Value,
        i32,
        String,
        chrono::NaiveDateTime,
    ) = sqlx::query_as(
        "SELECT scene_name, addresses, count, realm, taken_at FROM presence.scene_occupancy \
             WHERE snapshot_id = $1 AND pointer = '1,-2'",
    )
    .bind(id)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(name.as_deref(), Some("Plaza"));
    assert_eq!(addresses, json!(["0xaa", "0xbb"]));
    assert_eq!((count, realm.as_str()), (2, "main"));
    assert_eq!(
        occ_taken_at,
        taken_at.naive_utc(),
        "the children carry the pass's clock, not now()"
    );

    let (w_count, live): (i32, Option<i32>) =
        sqlx::query_as("SELECT count, live_users FROM presence.world_membership WHERE snapshot_id = $1 AND world_name = 'empty.eth'")
            .bind(id)
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!((w_count, live), (0, Some(0)), "one number for both columns");

    let snap: (i32, i32, i32, i32, i32, Option<i32>) = sqlx::query_as(
        "SELECT peers_count, scenes_polled, scene_users_total, worlds_polled, active_worlds, worlds_live_total \
         FROM presence.snapshots WHERE id = $1",
    )
    .bind(id)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(snap, (3, 3, 2, 2, 1, Some(4)));

    // Still the pre-commit memo until the collector refreshes it.
    assert_eq!(
        state
            .queries
            .current_bundle()
            .await
            .unwrap()
            .current
            .as_ref()
            .map(|c| c.snapshot_id),
        before
    );
    state.queries.refresh_current().await.unwrap();
    let bundle = state.queries.current_bundle().await.unwrap();
    assert_eq!(bundle.current.as_ref().map(|c| c.snapshot_id), Some(id));
    assert_eq!(bundle.scenes.len(), 2);
    assert_eq!(bundle.scenes[0].pointer, "1,-2");
    assert_eq!(bundle.worlds.len(), 2);
    assert_eq!(bundle.worlds[0].world_name, "alice.eth");

    delete_snapshots(pool, &[id]).await;
}

#[tokio::test]
async fn snapshot_batches_preserve_duplicates_nulls_and_atomicity() {
    let _lock = DB_LOCK.lock().await;
    let tag = Uuid::new_v4().simple().to_string();
    let mut peers: Vec<Peer> = (0..513)
        .map(|i| Peer {
            address: format!("peer-{tag}-{i}"),
            parcel_x: None,
            parcel_y: None,
            position_x: None,
            position_y: None,
            position_z: None,
            last_ping: None,
        })
        .collect();
    peers.push(peer(&format!("peer-{tag}-0"), Some((99, 99))));
    let roster = vec!["0xabc".to_string(), "0xdef".to_string()];
    let sources = FakeSources {
        peers,
        islands: vec![Island {
            island_id: "island-1".into(),
            peer_count: 1,
            max_peers: None,
            center_x: None,
            center_y: None,
            center_z: None,
            radius: None,
        }],
        hot_scenes: vec![hot_scene("scene-1", Some("tour"), Some((0, 0)), Some(2), 1)],
        occupancy: vec![("0,0".to_string(), Some("tour".to_string()), roster.clone())],
        worlds: vec![("test.eth".to_string(), roster)],
        ..FakeSources::default()
    };
    let Some(state) = state(sources, true).await else {
        return;
    };
    let pool = &state.pool;

    let fn_name = format!("presence_count_insert_{tag}");
    let calls = format!("presence_insert_calls_{tag}");
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "CREATE TABLE {calls} (table_name text); \
         CREATE FUNCTION {fn_name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO {calls} VALUES (TG_TABLE_NAME); RETURN NULL; END $$;"
    )))
    .execute(pool)
    .await
    .unwrap();
    let tables = [
        "snapshots",
        "peer_snapshots",
        "island_snapshots",
        "hot_scene_snapshots",
        "scene_occupancy",
        "world_membership",
    ];
    for table in tables {
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "CREATE TRIGGER count_insert_{tag} AFTER INSERT ON presence.{table} FOR EACH STATEMENT EXECUTE FUNCTION {fn_name}()"
        )))
        .execute(pool)
        .await
        .unwrap();
    }

    let summary = collector::run_pass(&state, now())
        .await
        .unwrap()
        .expect("the view is available");
    assert_eq!(
        (
            summary.peers,
            summary.islands,
            summary.hot_scenes,
            summary.scene_users,
            summary.world_users
        ),
        (514, 1, 1, 2, 2)
    );
    let id = summary.snapshot_id;
    let (peer_rows, nulls): (i64, i64) = sqlx::query_as(
        "SELECT count(*), count(*) FILTER (WHERE parcel_x IS NULL AND last_ping IS NULL) FROM presence.peer_snapshots WHERE snapshot_id = $1",
    )
    .bind(id)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(
        (peer_rows, nulls),
        (513, 513),
        "the duplicate address keeps the first (null) row"
    );
    let (addresses, count, live_users): (Value, i32, i32) = sqlx::query_as(
        "SELECT addresses, count, live_users FROM presence.world_membership WHERE snapshot_id = $1",
    )
    .bind(id)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(
        (addresses, count, live_users),
        (json!(["0xabc", "0xdef"]), 2, 2)
    );
    let statements: i64 =
        sqlx::query_scalar(sqlx::AssertSqlSafe(format!("SELECT count(*) FROM {calls}")))
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(statements, 6, "one parent, five unnest child tables");
    assert_eq!(
        state
            .queries
            .current_bundle()
            .await
            .unwrap()
            .current
            .as_ref()
            .map(|c| c.snapshot_id),
        Some(id),
        "the pass refreshed the memo"
    );

    sqlx::query(sqlx::AssertSqlSafe(format!(
        "ALTER TABLE presence.hot_scene_snapshots ADD CONSTRAINT fail_next_{tag} CHECK (snapshot_id = {id}) NOT VALID"
    )))
    .execute(pool)
    .await
    .unwrap();
    let err = collector::run_pass(&state, now())
        .await
        .expect_err("the child insert must fail the pass");
    assert!(format!("{err:#}").contains("insert hot scenes"), "{err:#}");
    let later: i64 = count_where(
        pool,
        "SELECT count(*) FROM presence.snapshots WHERE id > $1",
        id,
    )
    .await;
    assert_eq!(later, 0, "failure must roll back the entire snapshot");

    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "ALTER TABLE presence.hot_scene_snapshots DROP CONSTRAINT fail_next_{tag}; \
         DROP FUNCTION {fn_name}() CASCADE; DROP TABLE {calls};"
    )))
    .execute(pool)
    .await
    .unwrap();
    delete_snapshots(pool, &[id]).await;
}

#[tokio::test]
async fn routes_answer_the_envelope_while_the_archive_is_empty_and_the_archive_after_a_pass() {
    let _lock = DB_LOCK.lock().await;
    let tag = Uuid::new_v4().simple().to_string();
    let pointer = format!("{},{}", 1000 + (tag.as_bytes()[0] as i32), -1000);
    let world = format!("{tag}.dcl.eth");
    let sources = FakeSources {
        peers: vec![peer("0xaa", Some((1, -2)))],
        hot_scenes: vec![
            hot_scene("s1", Some("Plaza"), Some((1, -2)), Some(1), 1),
            hot_scene("s2", Some("Fair"), None, None, 0),
        ],
        occupancy: vec![(
            "1,-2".to_string(),
            Some("Plaza".to_string()),
            vec!["0xaa".to_string()],
        )],
        worlds: vec![(world.clone(), vec!["0xcc".to_string(), "0xdd".to_string()])],
        ..FakeSources::default()
    };
    let Some(state) = state(sources, true).await else {
        return;
    };
    let pool = state.pool.clone();
    let app = Router::new().nest("/presence", router(state.clone()));

    // This module is the only writer of presence.*: an empty archive is a whole-table fact.
    let parked: Vec<(i64, chrono::NaiveDateTime)> =
        sqlx::query_as("SELECT id, taken_at FROM presence.snapshots")
            .fetch_all(&pool)
            .await
            .unwrap();
    sqlx::query("DELETE FROM presence.snapshots")
        .execute(&pool)
        .await
        .unwrap();
    state.queries.refresh_current().await.unwrap();
    for path in [
        "/presence/current",
        "/presence/current/scenes",
        "/presence/current/worlds",
        "/presence/scenes/history?pointer=1,-2",
        "/presence/worlds/history?world=x.eth",
    ] {
        let (status, retry_after, body) = get(&app, path).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{path}");
        assert_eq!(retry_after.as_deref(), Some("60"), "{path}");
        assert_eq!(body["error"], "Service Unavailable");
        assert_eq!(body["source"], SOURCE_NAME);
        assert_eq!(body["configure"], SOURCE_CONFIGURE);
        assert!(
            body["message"]
                .as_str()
                .unwrap()
                .contains("DATA_WRITES_ENABLED=true"),
            "{body}"
        );
    }

    let first_at = now() - Duration::minutes(5);
    let mut first = sample(first_at);
    first.occupancy = vec![(pointer.clone(), Some("Old".into()), vec!["0x11".into()])];
    first.world_rows = vec![(world.clone(), vec!["0x11".into()])];
    let first_id = store_snapshot(&pool, &first).await.unwrap();
    let pass_at = now();
    let summary = collector::run_pass(&state, pass_at)
        .await
        .unwrap()
        .expect("the view is available");
    assert_eq!(
        (
            summary.scenes_polled,
            summary.scene_users,
            summary.worlds_polled,
            summary.world_users
        ),
        (1, 1, 1, 2)
    );

    let (status, _, body) = get(&app, "/presence/current").await;
    assert_eq!(status, StatusCode::OK);
    let current = &body["current"];
    assert_eq!(current["snapshot_id"], summary.snapshot_id);
    assert_eq!(
        current["taken_at"],
        pass_at
            .naive_utc()
            .and_utc()
            .to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true)
    );
    assert_eq!(
        (
            current["peers_count"].as_i64(),
            current["worlds_live_total"].as_i64()
        ),
        (Some(1), Some(2))
    );

    let (status, _, body) = get(&app, "/presence/current/scenes").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        body["scenes"].as_array().unwrap().len(),
        1,
        "the scene without a base parcel is never polled"
    );
    assert_eq!(body["scenes"][0]["pointer"], "1,-2");
    assert_eq!(body["scenes"][0]["count"], 1);
    assert_eq!(body["scenes"][0]["realm"], "main");

    let (status, _, body) = get(&app, "/presence/current/worlds").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        body["worlds"],
        json!([{ "taken_at": current["taken_at"], "world_name": world, "count": 2, "live_users": 2 }])
    );

    let (status, _, body) = get(&app, &format!("/presence/worlds/history?world={world}")).await;
    assert_eq!(status, StatusCode::OK);
    let history = body["history"].as_array().unwrap();
    assert_eq!(history.len(), 2, "newest first, across snapshots");
    assert_eq!(
        (history[0]["count"].as_i64(), history[1]["count"].as_i64()),
        (Some(2), Some(1))
    );
    let (_, _, body) = get(
        &app,
        &format!("/presence/worlds/history?world={world}&limit=1"),
    )
    .await;
    assert_eq!(body["history"].as_array().unwrap().len(), 1);
    let (_, _, body) = get(
        &app,
        &format!("/presence/worlds/history?world={world}&limit=0"),
    )
    .await;
    assert_eq!(
        body["history"].as_array().unwrap().len(),
        2,
        "a non-positive limit is the default"
    );

    let (status, _, body) = get(&app, &format!("/presence/scenes/history?pointer={pointer}")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["pointer"], pointer);
    assert_eq!(
        body["history"],
        json!([{ "taken_at": first_at.naive_utc().and_utc().to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true), "pointer": pointer, "scene_name": "Old", "realm": "main", "count": 1 }])
    );
    let (status, _, body) = get(&app, "/presence/scenes/history?pointer=999,999").await;
    assert_eq!(
        (status, body["history"].as_array().unwrap().len()),
        (StatusCode::OK, 0),
        "an unknown pointer is an empty history once the archive has a pass"
    );
    let (status, _, _) = get(&app, "/presence/scenes/history").await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "pointer is required");

    delete_snapshots(&pool, &[first_id, summary.snapshot_id]).await;
    if !parked.is_empty() {
        // Whatever another presence test left behind is gone; the lock made that impossible, but say so.
        panic!(
            "presence.snapshots held {} rows from outside this test: {:?}",
            parked.len(),
            parked
        );
    }
}

#[tokio::test]
async fn writes_disabled_attaches_no_collector_and_a_pass_refuses() {
    let state = state_without_db(false);
    let jobs = Jobs::new();
    state.spawn_jobs(&jobs);
    assert!(
        jobs.report().is_empty(),
        "no job without DATA_WRITES_ENABLED"
    );
    let err = collector::run_pass(&state, now())
        .await
        .expect_err("a pass on a read-only node must refuse before reading anything");
    assert!(
        err.to_string().contains("DATA_WRITES_ENABLED=false"),
        "{err}"
    );

    let state = state_without_db(true);
    state.spawn_jobs(&jobs);
    let report = jobs.report();
    assert_eq!(report.len(), 1);
    assert_eq!(report[0].name, "presence-collector");
    jobs.shutdown(std::time::Duration::from_secs(1)).await;
}

/// `PRESENCE_COLLECTOR_ENABLED`, when set, decides the collector over
/// `DATA_WRITES_ENABLED`, and the refusals name it: the pass's error and
/// the empty archive's envelope.
#[tokio::test]
async fn the_collector_override_is_the_switch_a_refusal_names() {
    let off = Settings::from_switches(Some(false), true);
    assert_eq!((off.writes_enabled, off.switch), (false, COLLECTOR_SWITCH));
    let on = Settings::from_switches(Some(true), false);
    assert_eq!((on.writes_enabled, on.switch), (true, COLLECTOR_SWITCH));
    let unset = Settings::from_switches(None, false);
    assert_eq!(
        (unset.writes_enabled, unset.switch),
        (false, SOURCE_CONFIGURE)
    );

    let err = collector::run_pass(&state_without_db_with(off), now())
        .await
        .expect_err("a disabled collector refuses");
    assert_eq!(
        err.to_string(),
        "the presence collector records nothing while PRESENCE_COLLECTOR_ENABLED=false"
    );
    let res = unavailable(COLLECTOR_SWITCH);
    let body: Value =
        serde_json::from_slice(&axum::body::to_bytes(res.into_body(), 4096).await.unwrap())
            .unwrap();
    assert_eq!(body["configure"], COLLECTOR_SWITCH);
    assert!(
        body["message"]
            .as_str()
            .unwrap()
            .contains("PRESENCE_COLLECTOR_ENABLED=true"),
        "{body}"
    );
}

/// A pass while the view is unavailable records nothing: no snapshot row, not
/// a row of zeros, and no error that would back the job off for an hour.
#[tokio::test]
async fn a_pass_while_the_view_is_unavailable_records_nothing() {
    let _lock = DB_LOCK.lock().await;
    let sources = FakeSources {
        peers: vec![peer("0xaa", Some((1, -2)))],
        unavailable: true,
        ..Default::default()
    };
    let Some(state) = state(sources, true).await else {
        return;
    };
    let before: i64 = sqlx::query_scalar("SELECT count(*) FROM presence.snapshots")
        .fetch_one(&state.pool)
        .await
        .unwrap();
    let at = now() + Duration::days(4002);
    let outcome = collector::run_pass(&state, at).await.unwrap();
    assert!(outcome.is_none(), "nothing is recorded: {outcome:?}");
    let after: i64 = sqlx::query_scalar("SELECT count(*) FROM presence.snapshots")
        .fetch_one(&state.pool)
        .await
        .unwrap();
    assert_eq!(after, before);
    assert_eq!(snapshots_at(&state.pool, at).await, 0);
}

/// The scheduled job over an unavailable view: every pass reports "nothing
/// recorded", never an error (which would back the job off for an hour), and
/// it still runs the archive's upkeep: the expired snapshot goes although no new
/// one is recorded.
#[tokio::test]
async fn the_scheduled_job_keeps_the_upkeep_going_while_the_view_is_unavailable() {
    let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
        return;
    };
    let old = now() - Duration::days(7);
    let old_id = store_snapshot(&pool, &sample(old)).await.unwrap();
    let mut settings = Settings::new(true);
    settings.retention_days = Some(1);
    settings.snapshot_interval = std::time::Duration::from_millis(50);
    let sources = FakeSources {
        unavailable: true,
        ..Default::default()
    };
    let state = Arc::new(PresenceState::new(
        pool.clone(),
        settings,
        Arc::new(sources),
    ));
    let jobs = Jobs::new().with_first_pass_now(true);
    state.spawn_jobs(&jobs);
    let report = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            let report = jobs.report().remove(0);
            if report.passes >= 2 {
                return report;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the job runs its passes");
    assert_eq!(report.last_error, None);
    assert!(
        report
            .progress
            .as_deref()
            .is_some_and(|p| p.contains("unavailable; nothing recorded")),
        "{:?}",
        report.progress
    );
    let swept = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            let kept: bool =
                sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM presence.snapshots WHERE id=$1)")
                    .bind(old_id)
                    .fetch_one(&pool)
                    .await
                    .unwrap();
            if !kept {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await;
    jobs.shutdown(std::time::Duration::from_secs(2)).await;
    assert!(swept.is_ok(), "the retention sweep runs on a skipped pass");
    let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM presence.snapshots")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(
        rows, 0,
        "the expired snapshot is gone and none was recorded"
    );
}

/// `count` and `live_users` of a World are the one number the view holds, and
/// the pass records exactly what the observation says.
#[tokio::test]
async fn world_count_and_live_users_are_one_number() {
    let _lock = DB_LOCK.lock().await;
    let tag = Uuid::new_v4().simple().to_string();
    let world = format!("{tag}.dcl.eth");
    let sources = FakeSources {
        worlds: vec![(
            world.clone(),
            vec!["0xaa".into(), "0xbb".into(), "0xcc".into()],
        )],
        ..Default::default()
    };
    let Some(state) = state(sources, true).await else {
        return;
    };
    let summary = collector::run_pass(&state, now() + Duration::days(4003))
        .await
        .unwrap()
        .expect("the view is available");
    let (count, live): (i32, Option<i32>) = sqlx::query_as(
        "SELECT count, live_users FROM presence.world_membership WHERE snapshot_id = $1",
    )
    .bind(summary.snapshot_id)
    .fetch_one(&state.pool)
    .await
    .unwrap();
    assert_eq!((count, live), (3, Some(3)));
    let total: Option<i32> =
        sqlx::query_scalar("SELECT worlds_live_total FROM presence.snapshots WHERE id = $1")
            .bind(summary.snapshot_id)
            .fetch_one(&state.pool)
            .await
            .unwrap();
    assert_eq!(total, Some(3));
    delete_snapshots(&state.pool, &[summary.snapshot_id]).await;
}

async fn snapshots_at(pool: &sqlx::PgPool, at: DateTime<Utc>) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM presence.snapshots WHERE taken_at = $1")
        .bind(at.naive_utc())
        .fetch_one(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn a_cancelled_pass_records_no_snapshot() {
    let _lock = DB_LOCK.lock().await;
    let sources = FakeSources {
        peers: vec![peer("0xaa", Some((1, -2)))],
        ..Default::default()
    };
    let Some(state) = state(sources, true).await else {
        return;
    };
    let at = now() + Duration::days(4000);
    let cancel = tokio_util::sync::CancellationToken::new();
    cancel.cancel();
    let refused = collector::run_leased_pass(&state, at, &cancel, None)
        .await
        .unwrap_err();
    assert_eq!(refused.to_string(), collector::CANCELLED);
    assert_eq!(snapshots_at(&state.pool, at).await, 0);
}

#[tokio::test]
async fn a_pass_that_lost_its_lease_records_no_snapshot() {
    let _lock = DB_LOCK.lock().await;
    let sources = FakeSources {
        peers: vec![peer("0xaa", Some((1, -2)))],
        ..Default::default()
    };
    let Some(state) = state(sources, true).await else {
        return;
    };
    let pool = &state.pool;
    // The lease as a pass holds it once another process has claimed past it.
    let namespace = format!("test-{}", Uuid::new_v4().simple());
    let leases = Arc::new(crate::jobs::Leases::new(
        pool.clone(),
        crate::jobs::LeaseSettings {
            namespace: namespace.clone(),
            ..Default::default()
        },
    ));
    let held = leases.try_acquire(SOURCE_NAME).await.unwrap().unwrap();
    let fence = held.fence().clone();
    let at = now() + Duration::days(4001);
    let cancel = tokio_util::sync::CancellationToken::new();

    let current = collector::run_leased_pass(&state, at, &cancel, Some(&fence))
        .await
        .unwrap()
        .expect("the view is available");
    assert_eq!(snapshots_at(pool, at).await, 1, "the holder records");

    sqlx::query("UPDATE ops.job_lease_fence SET generation = generation + 1 WHERE namespace = $1")
        .bind(&namespace)
        .execute(pool)
        .await
        .unwrap();
    let stale_at = at + Duration::seconds(1);
    let refused = collector::run_leased_pass(&state, stale_at, &cancel, Some(&fence))
        .await
        .unwrap_err();
    assert!(
        refused
            .downcast_ref::<crate::jobs::FenceError>()
            .is_some_and(crate::jobs::FenceError::is_fenced),
        "{refused:#}"
    );
    assert_eq!(snapshots_at(pool, stale_at).await, 0);
    held.release().await;
    delete_snapshots(pool, &[current.snapshot_id]).await;
}

#[tokio::test]
async fn maintenance_failures_reach_the_job_report_while_snapshots_continue() {
    let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
        return;
    };
    let old = now() - Duration::days(7);
    let old_id = store_snapshot(&pool, &sample(old)).await.unwrap();
    // Fail aggregation first. Once repaired, let the new rollup commit but
    // fail the retention watermark update, rolling its deletion back.
    sqlx::query("ALTER TABLE presence.daily_stats RENAME TO unavailable_stats")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("ALTER TABLE presence.retention_progress ADD CONSTRAINT test_stop_retention CHECK (false) NOT VALID")
        .execute(&pool)
        .await
        .unwrap();
    let mut settings = Settings::new(true);
    settings.retention_days = Some(1);
    settings.snapshot_interval = std::time::Duration::from_millis(50);
    let state = Arc::new(PresenceState::new(
        pool.clone(),
        settings,
        Arc::new(FakeSources::default()),
    ));
    let jobs = Jobs::new().with_first_pass_now(true);
    state.spawn_jobs(&jobs);

    async fn progress(jobs: &Jobs, phase: &str) -> crate::jobs::JobReport {
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                let report = jobs.report().remove(0);
                if report.passes > 0
                    && report
                        .progress
                        .as_deref()
                        .is_some_and(|p| p.contains(" ok in ") && p.contains(phase))
                {
                    return report;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("missing {phase} in {:?}", jobs.report()))
    }
    let aggregation = progress(&jobs, "daily aggregation through").await;
    assert!(
        aggregation
            .last_error
            .as_deref()
            .unwrap()
            .contains("daily_stats")
    );
    assert!(state.last_aggregated.lock().is_none());
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM presence.snapshots")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(count >= 2, "snapshot committed before aggregation");
    sqlx::query("ALTER TABLE presence.unavailable_stats RENAME TO daily_stats")
        .execute(&pool)
        .await
        .unwrap();

    let retention = progress(&jobs, "retention sweep before").await;
    assert!(
        retention
            .last_error
            .as_deref()
            .unwrap()
            .contains("test_stop_retention")
    );
    let rolled_up: i32 =
        sqlx::query_scalar("SELECT snapshots_taken FROM presence.daily_stats WHERE date=$1")
            .bind(old.date_naive())
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(rolled_up, 1);
    let retained: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM presence.snapshots WHERE id=$1)")
            .bind(old_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(retained);
    sqlx::query("ALTER TABLE presence.retention_progress DROP CONSTRAINT test_stop_retention")
        .execute(&pool)
        .await
        .unwrap();
    let recovered = progress(&jobs, "archive maintenance complete").await;
    assert!(recovered.passes > retention.passes && retention.passes > aggregation.passes);
    assert!(
        recovered
            .last_error
            .as_deref()
            .unwrap()
            .contains("test_stop_retention"),
        "last_error retains the most recent historical failure"
    );
    assert_eq!(snapshots_at(&pool, old).await, 0);
    jobs.shutdown(std::time::Duration::from_secs(2)).await;
}

/// One pass deletes at most `RETENTION_SWEEP_LIMIT` expired snapshots, oldest first.
#[tokio::test]
async fn the_retention_sweep_stops_at_the_real_limit() {
    let Some(ref pool) = crate::db::scratch::isolated_pool(4).await else {
        return;
    };
    let at = now();
    for minutes in 0..RETENTION_SWEEP_LIMIT + 2 {
        let mut data = sample(at - Duration::days(30) - Duration::minutes(minutes));
        data.peers.clear();
        store_snapshot(pool, &data).await.unwrap();
    }
    let cutoff = (at - Duration::days(7)).naive_utc();
    for expected in [RETENTION_SWEEP_LIMIT, 2] {
        assert_eq!(
            collector::sweep_retention(pool, cutoff, RETENTION_SWEEP_LIMIT)
                .await
                .unwrap(),
            u64::try_from(expected).unwrap()
        );
    }
}

#[tokio::test]
async fn the_retention_sweep_is_bounded_and_keeps_recent_snapshots() {
    let Some(ref pool) = crate::db::scratch::isolated_pool(4).await else {
        return;
    };
    let at = now();
    let mut ids = Vec::new();
    for days_ago in [30, 20, 10, 8, 1] {
        let mut data = sample(at - Duration::days(days_ago));
        data.peers.clear();
        ids.push(store_snapshot(pool, &data).await.unwrap());
    }
    let cutoff = (at - Duration::days(7)).naive_utc();
    assert_eq!(
        collector::sweep_retention(pool, cutoff, 3).await.unwrap(),
        3,
        "oldest first, at most the limit"
    );
    let left: Vec<i64> =
        sqlx::query_scalar("SELECT id FROM presence.snapshots WHERE id = ANY($1) ORDER BY id")
            .bind(&ids)
            .fetch_all(pool)
            .await
            .unwrap();
    assert_eq!(left, ids[3..].to_vec());
    assert_eq!(
        collector::sweep_retention(pool, cutoff, 3).await.unwrap(),
        1
    );
    assert_eq!(
        collector::sweep_retention(pool, cutoff, 3).await.unwrap(),
        0
    );
    let children: i64 = count_where(
        pool,
        "SELECT count(*) FROM presence.scene_occupancy WHERE snapshot_id = $1",
        ids[0],
    )
    .await;
    assert_eq!(children, 0, "the children went with the snapshot");
    let recent: i64 = count_where(
        pool,
        "SELECT count(*) FROM presence.world_membership WHERE snapshot_id = $1",
        ids[4],
    )
    .await;
    assert_eq!(recent, 2);
    delete_snapshots(pool, &ids).await;
}

#[tokio::test]
async fn daily_stats_rolls_a_day_up_and_rebuilds_on_rerun() {
    let _lock = DB_LOCK.lock().await;
    let Some(state) = state(FakeSources::default(), true).await else {
        return;
    };
    let pool = &state.pool;
    let day = NaiveDate::from_ymd_opt(2001, 2, 3).unwrap();
    let at = |h: u32| day.and_hms_opt(h, 0, 0).unwrap().and_utc();
    let mut a = sample(at(1));
    a.peers.truncate(1);
    let b = sample(at(23));
    let ids = vec![
        store_snapshot(pool, &a).await.unwrap(),
        store_snapshot(pool, &b).await.unwrap(),
    ];

    collector::aggregate_day(pool, day).await.unwrap();
    let row: (i32, i32, f64, i32, i32, i32) = sqlx::query_as(
        "SELECT snapshots_taken, peak_peers, avg_peers, peak_hot_scene_users, peak_scene_users, peak_world_users \
         FROM presence.daily_stats WHERE date = $1",
    )
    .bind(day)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(row, (2, 3, 2.0, 2, 2, 1));

    delete_snapshots(pool, &ids[1..]).await;
    collector::aggregate_day(pool, day).await.unwrap();
    let (taken, peak): (i32, i32) = sqlx::query_as(
        "SELECT snapshots_taken, peak_peers FROM presence.daily_stats WHERE date = $1",
    )
    .bind(day)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(
        (taken, peak),
        (1, 1),
        "derived: re-aggregating rebuilds the row"
    );

    delete_snapshots(pool, &ids).await;
    sqlx::query("DELETE FROM presence.daily_stats WHERE date = $1")
        .bind(day)
        .execute(pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn rollup_retains_the_deletion_boundary_after_retention_is_disabled() {
    let Some(ref pool) = crate::db::scratch::isolated_pool(4).await else {
        return;
    };
    let day = NaiveDate::from_ymd_opt(2026, 1, 2).unwrap();
    let next = day.succ_opt().unwrap();
    for at in [
        day.and_hms_opt(1, 0, 0).unwrap(),
        day.and_hms_opt(20, 0, 0).unwrap(),
        next.and_hms_opt(1, 0, 0).unwrap(),
    ] {
        store_snapshot(pool, &sample(at.and_utc())).await.unwrap();
    }
    let cutoff = day.and_hms_opt(12, 0, 0).unwrap();
    let mut tx = pool.begin().await.unwrap();
    assert_eq!(
        collector::sweep_retention(&mut *tx, cutoff, 5)
            .await
            .unwrap(),
        1
    );
    tx.rollback().await.unwrap();
    let initial: Option<NaiveDate> =
        sqlx::query_scalar("SELECT incomplete_through FROM presence.retention_progress")
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(initial, None);
    assert_eq!(
        collector::sweep_retention(pool, cutoff, 5).await.unwrap(),
        1
    );
    assert_eq!(
        collector::sweep_retention(pool, cutoff, 5).await.unwrap(),
        0
    );
    let boundary: NaiveDate =
        sqlx::query_scalar("SELECT incomplete_through FROM presence.retention_progress")
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(boundary, day);
    assert!(collector::backfill_days(pool, next, None).await.unwrap());
    let rows: Vec<(NaiveDate, i32)> =
        sqlx::query_as("SELECT date, snapshots_taken FROM presence.daily_stats ORDER BY date")
            .fetch_all(pool)
            .await
            .unwrap();
    assert_eq!(rows, vec![(next, 1)]);
}

#[tokio::test]
async fn rollup_recovers_missing_days_in_batches_and_keeps_completed_summaries() {
    let Some(ref pool) = crate::db::scratch::isolated_pool(4).await else {
        return;
    };
    let first = NaiveDate::from_ymd_opt(1972, 2, 1).unwrap();
    let yesterday = first + Duration::days(6);
    let mut ids = Vec::new();
    for n in 0..6 {
        let at = (first + Duration::days(n)).and_hms_opt(12, 0, 0).unwrap();
        ids.push(store_snapshot(pool, &sample(at.and_utc())).await.unwrap());
    }
    // The later summary survives input retention while the earlier gap is filled.
    collector::aggregate_day(pool, first + Duration::days(5))
        .await
        .unwrap();
    delete_snapshots(pool, &ids[5..]).await;
    assert!(
        !collector::backfill_days(pool, yesterday, None)
            .await
            .unwrap()
    );
    assert!(
        collector::backfill_days(pool, yesterday, None)
            .await
            .unwrap()
    );
    let counts: Vec<i32> = sqlx::query_scalar(
        "SELECT snapshots_taken FROM presence.daily_stats WHERE date BETWEEN $1 AND $2 ORDER BY date",
    )
    .bind(first)
    .bind(yesterday)
    .fetch_all(pool)
    .await
    .unwrap();
    assert_eq!(counts, vec![1, 1, 1, 1, 1, 1, 0]);
    delete_snapshots(pool, &ids).await;
    sqlx::query("DELETE FROM presence.daily_stats WHERE date BETWEEN $1 AND $2")
        .bind(first)
        .bind(yesterday)
        .execute(pool)
        .await
        .unwrap();
}

mod module_sources {
    use crate::comms::{
        gatekeeper::bus::InProcessBus,
        protocol::bus::statistics::{
            Change, Frames, Member, Peer, SNAPSHOTS_SUBJECT, Snapshot, Update, frames,
        },
        stats,
    };
    /// A member of `realm` standing on `parcel`.
    fn member(n: u32, realm: &str, parcel: Option<(i32, i32)>, position: [f64; 3]) -> Member {
        Member {
            wallet: format!("0x{n:040x}").into(),
            realm: Some(realm.into()),
            position,
            parcel,
            updated_ms: 1_700_000_000_123,
        }
    }
    fn genesis_member(n: u32, parcel: (i32, i32)) -> Member {
        member(
            n,
            "main",
            Some(parcel),
            [f64::from(parcel.0) * 16., 0., f64::from(parcel.1) * 16.],
        )
    }
    use async_trait::async_trait;
    use serde_json::{Value, json};
    use std::sync::Arc;
    struct NoContent;
    #[async_trait]
    impl stats::content::Source for NoContent {
        async fn fetch(
            &self,
            _: &[String],
        ) -> Result<Vec<crate::content::OrderedJson>, stats::content::Error> {
            panic!("empty peer population must not fetch content")
        }
    }
    #[tokio::test]
    async fn validated_historical_sync_order_reaches_hot_scenes_http() {
        use crate::content::sync_deployer::{LiveSyncDeployer, SyncValidation};
        use alloy::signers::{Signer as _, local::PrivateKeySigner};
        let pool = crate::db::scratch::pool(3)
            .await
            .expect("test database required");
        let temp = std::env::temp_dir().join(format!("ordered-ingestion-{}", uuid::Uuid::new_v4()));
        let storage = Arc::new(crate::storage::Storage::from_config(&temp).await.unwrap());
        let code = bytes::Bytes::from_static(b"export function onUpdate() {}");
        let hash = dcl_auth::hash_bytes_v1(&code);
        storage.store(&hash, code).await.unwrap();
        // Historical sync legitimately skips the modern primitive-type metadata schema.
        // Access is explicitly controlled; all other content validation runs.
        let metadata = r#"{"main":"bin/index.js","scene":{"base":"23,24","parcels":["23,24"]},"display":{"title":{"z":9007199254740993,"a":2},"description":"archive text"},"contact":{"name":"creator"},"source":{"origin":"builder","projectId":"project"}}"#;
        let raw = format!(
            r#"{{"version":"v3","type":"scene","pointers":["23,24"],"timestamp":1650000000000,"content":[{{"file":"bin/index.js","hash":"{hash}"}}],"metadata":{metadata}}}"#
        );
        let id = dcl_auth::hash_bytes_v1(raw.as_bytes());
        storage
            .store(&id, bytes::Bytes::copy_from_slice(raw.as_bytes()))
            .await
            .unwrap();
        let key = PrivateKeySigner::random();
        let chain = serde_json::from_value(serde_json::json!([
            {"type":"SIGNER","payload":format!("{:#x}",key.address()),"signature":""},
            {"type":"ECDSA_SIGNED_ENTITY","payload":id,"signature":key.sign_message(id.as_bytes()).await.unwrap().to_string()}
        ])).unwrap();
        let sources = crate::content::validator::Sources::new(
            storage.clone(),
            crate::http::Outbound::for_tests(),
            None,
            crate::content::validator::Settings {
                ignore_blockchain_access: true,
                eth_network: "mainnet".into(),
                ..Default::default()
            },
        );
        let deployer = LiveSyncDeployer::new(
            pool.clone(),
            storage.clone(),
            1,
            SyncValidation::Content(Arc::new(sources)),
        );
        deployer
            .deploy_entity(
                raw.as_bytes(),
                &id,
                &chain,
                crate::content::sync::DeploymentContext::Synced,
                None,
                None,
            )
            .await
            .unwrap();
        deployer.flush().await.unwrap();
        assert_eq!(
            storage.retrieve(&id).await.unwrap().unwrap().as_ref(),
            raw.as_bytes()
        );
        let stored: String = sqlx::query_scalar(
            "SELECT entity_metadata::text FROM content.deployments WHERE entity_id=$1",
        )
        .bind(&id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(stored, format!(r#"{{"v":{metadata}}}"#));
        eprintln!("historical_sync_sql={stored}");
        let reader = Arc::new(stats::Reader::default());
        let bus = InProcessBus::new();
        let _sub = reader.subscribe(&bus);
        let source = Arc::new(stats::content::Content {
            pool: pool.clone(),
            denylist: Arc::new(crate::content::Denylist::default()),
        });
        // The archive still reads the heartbeat peer; the `/hot-scenes` route reads the member.
        let snapshot = Snapshot {
            peers: vec![Peer {
                address: "historical".into(),
                position: [368., 0., 384.],
                time: 1,
            }],
            members: vec![genesis_member(1, (23, 24))],
            taken_at_ms: 1,
            ..Default::default()
        };
        for frame in frames(&snapshot, uuid::Uuid::nil(), 1, 65536).unwrap() {
            bus.inject(SNAPSHOTS_SUBJECT, &frame);
        }
        let archive = super::super::sources::observe(&reader, source.as_ref(), "")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(archive.hot_scenes.len(), 1);
        assert_eq!(archive.hot_scenes[0].scene_id, id);
        assert_eq!(archive.hot_scenes[0].name, None);
        assert_eq!(
            archive.hot_scenes[0].description.as_deref(),
            Some("archive text")
        );
        assert_eq!(archive.hot_scenes[0].creator.as_deref(), Some("creator"));
        assert_eq!(
            archive.occupancy,
            vec![("23,24".to_string(), None, vec![format!("0x{:040x}", 1)])],
            "occupancy is the view's wallets on the scene's parcels"
        );
        struct Hooks;
        #[async_trait]
        impl stats::http::Hooks for Hooks {
            async fn probe(&self, _: bool) -> stats::http::Lifecycle {
                Default::default()
            }
            async fn diagnostics(&self) -> Result<String, stats::content::Error> {
                Ok(String::new())
            }
        }
        let app = stats::http::standalone(stats::http::State::new(
            reader,
            source,
            Arc::new(Hooks),
            Default::default(),
        ));
        async fn request(
            app: axum::Router,
            method: &str,
            path: &str,
        ) -> (axum::http::StatusCode, axum::http::HeaderMap, String) {
            use tower::ServiceExt;
            let response = app
                .oneshot(
                    axum::http::Request::builder()
                        .method(method)
                        .uri(path)
                        .body(axum::body::Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            let status = response.status();
            let headers = response.headers().clone();
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            (status, headers, String::from_utf8(body.to_vec()).unwrap())
        }
        let (status, headers, body) = request(app.clone(), "GET", "/hot-scenes").await;
        assert_eq!(status, axum::http::StatusCode::OK);
        assert_eq!(
            body,
            format!(
                r#"[{{"id":"{id}","name":{{"z":9007199254740992,"a":2}},"baseCoords":[23,24],"usersTotalCount":1,"parcels":[[23,24]],"creator":"creator","projectId":"project","description":"archive text"}}]"#
            )
        );
        assert_eq!(headers["content-length"], body.len().to_string());
        eprintln!("historical_sync_hot_scenes={body}");
        assert!(request(app, "HEAD", "/hot-scenes").await.2.is_empty());
        sqlx::query("DELETE FROM content.active_pointers WHERE entity_id=$1")
            .bind(&id)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("DELETE FROM content.content_files WHERE deployment IN (SELECT id FROM content.deployments WHERE entity_id=$1)").bind(&id).execute(&pool).await.unwrap();
        sqlx::query("DELETE FROM content.deployments WHERE entity_id=$1")
            .bind(&id)
            .execute(&pool)
            .await
            .unwrap();
        drop(storage);
        std::fs::remove_dir_all(temp).unwrap();
    }

    #[tokio::test]
    async fn selected_sql_archive_observes_shared_content_policy() {
        let pool = crate::db::scratch::pool(2)
            .await
            .expect("test database required");
        let tag = uuid::Uuid::new_v4();
        let coordinate = 1_600_000 + (tag.as_u128() % 100_000) as i32;
        let ids = [format!("allowed-{tag}"), format!("denied-{tag}")];
        // Synthetic persisted rows test the read policy, not deployment admission.
        for (i, id) in ids.iter().enumerate() {
            let pointer = format!("{},0", coordinate + i32::try_from(i).unwrap());
            let metadata = serde_json::json!({"v":{"scene":{"base":pointer,"parcels":[pointer]},"display":{"title":"allowed title","description":"text"},"contact":{"name":"creator"}}});
            sqlx::query("INSERT INTO content.deployments (deployer_address,version,entity_type,entity_id,entity_metadata,entity_timestamp,entity_pointers,local_timestamp,auth_chain) VALUES ('0x0000000000000000000000000000000000000001','v3','scene',$1,$2,to_timestamp(1),$3,to_timestamp(1),'[]'::json)").bind(id).bind(metadata).bind(vec![pointer.clone()]).execute(&pool).await.unwrap();
            sqlx::query("INSERT INTO content.active_pointers (pointer,entity_id,entity_type) VALUES ($1,$2,'scene')").bind(pointer).bind(id).execute(&pool).await.unwrap();
        }
        let denylist = Arc::new(crate::content::Denylist::default());
        denylist.set_operator([ids[1].clone()]);
        let source = stats::content::Content {
            pool,
            denylist: denylist.clone(),
        };
        let reader = Arc::new(stats::Reader::default());
        let bus = InProcessBus::new();
        let _sub = reader.subscribe(&bus);
        let snapshot = Snapshot {
            members: (0..2)
                .map(|i| genesis_member(u32::try_from(i).unwrap() + 1, (coordinate + i, 0)))
                .collect(),
            taken_at_ms: 1,
            ..Default::default()
        };
        for frame in frames(&snapshot, uuid::Uuid::nil(), 1, 65536).unwrap() {
            bus.inject(SNAPSHOTS_SUBJECT, &frame);
        }
        let result = super::super::sources::observe(&reader, &source, "")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            result.peers.len(),
            2,
            "content policy leaves the retained population intact"
        );
        assert_eq!(result.hot_scenes.len(), 1);
        let scene = &result.hot_scenes[0];
        assert_eq!(scene.scene_id, ids[0]);
        assert_eq!(scene.name.as_deref(), Some("allowed title"));
        assert_eq!(scene.description.as_deref(), Some("text"));
        assert_eq!(scene.creator.as_deref(), Some("creator"));
        assert_eq!(scene.users_count, Some(1));
        denylist.set_operator(ids);
        let next = super::super::sources::observe(&reader, &source, "")
            .await
            .unwrap()
            .unwrap();
        assert!(next.hot_scenes.is_empty());
        assert_eq!(next.peers.len(), 2);
        source.pool.close().await;
        assert!(
            super::super::sources::observe(&reader, &source, "")
                .await
                .is_err(),
            "SQL failure remains an archive failure even when every ID is denied"
        );
        for frame in frames(&Snapshot::default(), uuid::Uuid::nil(), 2, 65536).unwrap() {
            bus.inject(SNAPSHOTS_SUBJECT, &frame);
        }
        let empty = super::super::sources::observe(&reader, &source, "")
            .await
            .unwrap()
            .unwrap();
        assert!(
            empty.hot_scenes.is_empty(),
            "empty population skips the closed SQL source"
        );
        assert!(empty.peers.is_empty());
    }

    #[tokio::test]
    async fn archive_reads_selected_sql_metadata_and_omits_non_string_fields() {
        let pool = crate::db::scratch::pool(2)
            .await
            .expect("test database required");
        let id = format!("archive-{}", uuid::Uuid::new_v4());
        let coordinate = 1_500_000 + (uuid::Uuid::new_v4().as_u128() % 100_000) as i32;
        let pointer = format!("{coordinate},0");
        let metadata = format!(
            r#"{{"v":{{"scene":{{"base":"{pointer}","parcels":["{pointer}","{pointer}"]}},"display":{{"title":{{"z":1,"a":2}},"description":{{"z":true,"a":null}}}},"contact":{{"name":["legacy"]}}}}}}"#
        );
        sqlx::query("INSERT INTO content.deployments (deployer_address,version,entity_type,entity_id,entity_metadata,entity_timestamp,entity_pointers,local_timestamp,auth_chain) VALUES ('0x0000000000000000000000000000000000000001','v3','scene',$1,$2::json,to_timestamp(1),$3,to_timestamp(1),'[]'::json)").bind(&id).bind(metadata).bind(vec![pointer.clone()]).execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO content.active_pointers (pointer,entity_id,entity_type) VALUES ($1,$2,'scene')").bind(&pointer).bind(&id).execute(&pool).await.unwrap();
        let reader = Arc::new(stats::Reader::default());
        let bus = InProcessBus::new();
        let _sub = reader.subscribe(&bus);
        let snapshot = Snapshot {
            members: vec![genesis_member(1, (coordinate, 0))],
            taken_at_ms: 1,
            ..Default::default()
        };
        for frame in frames(&snapshot, uuid::Uuid::nil(), 1, 65536).unwrap() {
            bus.inject(SNAPSHOTS_SUBJECT, &frame);
        }
        let source = stats::content::Content {
            pool,
            denylist: Arc::new(crate::content::Denylist::default()),
        };
        let result = super::super::sources::observe(&reader, &source, "")
            .await
            .unwrap()
            .unwrap();
        let scene = &result.hot_scenes[0];
        assert_eq!(scene.scene_id, id);
        assert_eq!(
            scene.users_count,
            Some(1),
            "a repeated parcel holds its user once"
        );
        assert_eq!(scene.parcel_count, 2);
        assert_eq!(scene.base_x, Some(coordinate));
        assert_eq!(scene.name, None);
        assert_eq!(scene.creator, None);
        assert_eq!(scene.description, None);
        use stats::content::Source;
        let docs = source.fetch(std::slice::from_ref(&pointer)).await.unwrap();
        let http = stats::content::hot_scenes(&docs, &[(pointer, 1)], "").unwrap();
        assert!(http.contains(r#""name":{"z":1,"a":2}"#));
        assert!(http.contains(r#""usersTotalCount":2"#));
        assert!(http.contains(&format!(r#""id":"{id}""#)));
    }

    /// Nothing received yet, or nothing for longer than the stale window: the
    /// archive reads no content and answers "unknown", not an empty realm.
    #[tokio::test]
    async fn an_unavailable_view_yields_no_observation() {
        let reader = stats::Reader::default();
        assert!(
            super::super::sources::observe(&reader, &NoContent, "")
                .await
                .unwrap()
                .is_none()
        );
    }

    /// A clock the test moves by hand.
    struct ManualClock {
        base: std::time::Instant,
        offset: parking_lot::Mutex<std::time::Duration>,
    }
    impl crate::comms::population::Clock for ManualClock {
        fn now(&self) -> std::time::Instant {
            self.base + *self.offset.lock()
        }
    }

    /// The view's age decides: a pass over a `Stale` view still reads the last
    /// state, and one over a view silent past the stale window reads nothing.
    #[tokio::test]
    async fn a_stale_view_is_recorded_and_an_aged_out_one_is_not() {
        use crate::comms::population::{State, View};
        struct Empty;
        #[async_trait]
        impl stats::content::Source for Empty {
            async fn fetch(
                &self,
                _: &[String],
            ) -> Result<Vec<crate::content::OrderedJson>, stats::content::Error> {
                Ok(Vec::new())
            }
        }
        let clock = Arc::new(ManualClock {
            base: std::time::Instant::now(),
            offset: parking_lot::Mutex::new(std::time::Duration::ZERO),
        });
        let reader = Arc::new(stats::Reader::with_population(Arc::new(View::with_clock(
            "main",
            clock.clone(),
        ))));
        let bus = InProcessBus::new();
        let _sub = reader.subscribe(&bus);
        let snapshot = Snapshot {
            members: vec![genesis_member(1, (4, 4))],
            taken_at_ms: 1,
            ..Default::default()
        };
        publish_snapshot(&bus, &snapshot, 1);
        let advance = |secs| *clock.offset.lock() = std::time::Duration::from_secs(secs);
        advance(20);
        assert_eq!(reader.population().read().state(), State::Stale);
        let stale = super::super::sources::observe(&reader, &Empty, "")
            .await
            .unwrap()
            .expect("a stale view is still the last known state");
        assert_eq!(stale.peers.len(), 1);
        advance(31);
        assert_eq!(reader.population().read().state(), State::Unavailable);
        assert!(
            super::super::sources::observe(&reader, &Empty, "")
                .await
                .unwrap()
                .is_none()
        );
    }

    /// Occupancy is the wallets the view places on a scene's parcels, grouped
    /// by the scene's realm: a wallet in a World or in no realm is on no scene.
    #[tokio::test]
    async fn occupancy_is_read_from_the_view_by_realm_and_parcel() {
        struct OneScene;
        #[async_trait]
        impl stats::content::Source for OneScene {
            async fn fetch(
                &self,
                pointers: &[String],
            ) -> Result<Vec<crate::content::OrderedJson>, stats::content::Error> {
                assert_eq!(pointers, &["4,4", "5,4", "9,9"]);
                Ok(vec![
                    serde_json::from_str(
                        r#"{"id":"s","metadata":{"scene":{"base":"4,4","parcels":["4,4","5,4"]}}}"#,
                    )
                    .unwrap(),
                ])
            }
        }
        let reader = Arc::new(stats::Reader::default());
        let bus = InProcessBus::new();
        let _sub = reader.subscribe(&bus);
        let snapshot = Snapshot {
            members: vec![
                genesis_member(2, (5, 4)),
                genesis_member(1, (4, 4)),
                member(3, "bob.dcl.eth", Some((4, 4)), [64., 0., 64.]),
                genesis_member(4, (9, 9)),
            ],
            taken_at_ms: 1,
            ..Default::default()
        };
        publish_snapshot(&bus, &snapshot, 1);
        let seen = super::super::sources::observe(&reader, &OneScene, "")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            seen.occupancy,
            vec![(
                "4,4".to_string(),
                None,
                vec![format!("0x{:040x}", 1), format!("0x{:040x}", 2)]
            )]
        );
        assert_eq!(seen.peers.len(), 3, "the World member is no Genesis peer");
        assert_eq!(
            seen.worlds,
            vec![("bob.dcl.eth".to_string(), vec![format!("0x{:040x}", 3)])]
        );
    }

    /// A parcel listed twice in a scene holds its users once, in the scene's
    /// count as in its occupancy; the snapshot is labelled with the realm name
    /// the view itself classifies Genesis by.
    #[tokio::test]
    async fn a_repeated_parcel_counts_once_and_the_label_is_the_views_realm() {
        struct Repeated;
        #[async_trait]
        impl stats::content::Source for Repeated {
            async fn fetch(
                &self,
                _: &[String],
            ) -> Result<Vec<crate::content::OrderedJson>, stats::content::Error> {
                Ok(vec![
                    serde_json::from_str(
                        r#"{"id":"s","metadata":{"scene":{"base":"4,4","parcels":["4,4","4,4","5,4"]}}}"#,
                    )
                    .unwrap(),
                ])
            }
        }
        let reader = Arc::new(stats::Reader::default());
        reader.population().set_genesis_realm("zone");
        let bus = InProcessBus::new();
        let _sub = reader.subscribe(&bus);
        let at = |n, parcel: (i32, i32)| {
            member(
                n,
                "zone",
                Some(parcel),
                [f64::from(parcel.0) * 16., 0., f64::from(parcel.1) * 16.],
            )
        };
        let snapshot = Snapshot {
            members: vec![at(1, (4, 4)), at(2, (4, 4)), at(3, (5, 4))],
            taken_at_ms: 1,
            ..Default::default()
        };
        publish_snapshot(&bus, &snapshot, 1);
        let seen = super::super::sources::observe(&reader, &Repeated, "")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(seen.realm, "zone");
        assert_eq!(seen.hot_scenes[0].users_count, Some(3));
        assert_eq!(seen.occupancy[0].2.len(), 3);
    }

    /// The archive ranks scenes on the distinct-parcel count it stores, so a scene
    /// that lists its busiest parcel twice does not outrank (or push out) a scene
    /// with more users.
    #[tokio::test]
    async fn scenes_are_ranked_on_the_stored_count() {
        struct Two;
        #[async_trait]
        impl stats::content::Source for Two {
            async fn fetch(
                &self,
                _: &[String],
            ) -> Result<Vec<crate::content::OrderedJson>, stats::content::Error> {
                Ok(vec![
                    serde_json::from_str(
                        r#"{"id":"twice","metadata":{"scene":{"base":"4,4","parcels":["4,4","4,4"]}}}"#,
                    )
                    .unwrap(),
                    serde_json::from_str(
                        r#"{"id":"busier","metadata":{"scene":{"base":"9,9","parcels":["9,9"]}}}"#,
                    )
                    .unwrap(),
                ])
            }
        }
        let reader = Arc::new(stats::Reader::default());
        let bus = InProcessBus::new();
        let _sub = reader.subscribe(&bus);
        let snapshot = Snapshot {
            members: vec![
                genesis_member(1, (4, 4)),
                genesis_member(2, (4, 4)),
                genesis_member(3, (9, 9)),
                genesis_member(4, (9, 9)),
                genesis_member(5, (9, 9)),
            ],
            taken_at_ms: 1,
            ..Default::default()
        };
        publish_snapshot(&bus, &snapshot, 1);
        let seen = super::super::sources::observe(&reader, &Two, "")
            .await
            .unwrap()
            .unwrap();
        let order: Vec<(&str, Option<i32>)> = seen
            .hot_scenes
            .iter()
            .map(|scene| (scene.scene_id.as_str(), scene.users_count))
            .collect();
        assert_eq!(order, [("busier", Some(3)), ("twice", Some(2))]);
    }

    #[tokio::test]
    async fn archive_rejects_count_overflow_instead_of_saturating() {
        use prost::Message;
        let bus = Arc::new(InProcessBus::new());
        let reader = Arc::new(stats::Reader::default());
        let _subscription = reader.subscribe(bus.as_ref());
        let snapshot = Snapshot {
            islands: crate::comms::protocol::archipelago::archipelago::IslandStatusMessage {
                data: vec![
                    crate::comms::protocol::archipelago::archipelago::IslandData {
                        id: "oversized-capacity".into(),
                        max_peers: u32::MAX,
                        center: Some(Default::default()),
                        ..Default::default()
                    },
                ],
            }
            .encode_to_vec(),
            ..Default::default()
        };
        for frame in frames(&snapshot, uuid::Uuid::nil(), 1, 65536).unwrap() {
            bus.inject(SNAPSHOTS_SUBJECT, &frame);
        }
        assert!(
            super::super::sources::observe(&reader, &NoContent, "")
                .await
                .is_err()
        );
    }

    fn numeric_snapshot() -> Snapshot {
        use crate::comms::protocol::archipelago::{
            Position,
            archipelago::{
                IslandData, IslandStatusMessage, ServiceDiscoveryMessage, ServiceStatus,
            },
        };
        use prost::Message;
        Snapshot {
            peers: [
                ("negative", [-0.5, 0., 0.]),
                ("large", [f64::from(2_f32.powi(35)), 0., 0.]),
                ("zErO", [-0., 0., -0.]),
                ("extreme", [f64::from(f32::MAX), 0., -f64::from(f32::MAX)]),
                ("nonfinite", [f64::NAN, f64::INFINITY, f64::NEG_INFINITY]),
            ]
            .into_iter()
            .map(|(address, position)| Peer {
                address: address.into(),
                position,
                time: 1_700_000_000_123,
            })
            .collect(),
            islands: IslandStatusMessage {
                data: vec![IslandData {
                    id: "supported".into(),
                    peers: ["negative", "unknown", "large", "negative", "nonfinite"]
                        .map(str::to_owned)
                        .to_vec(),
                    max_peers: 0,
                    center: Some(Position {
                        x: 0.1,
                        y: 2.,
                        z: 3.,
                    }),
                    radius: 1.0000000001,
                }],
            }
            .encode_to_vec(),
            discovery: ServiceDiscoveryMessage {
                status: Some(ServiceStatus {
                    current_time: u64::try_from(chrono::Utc::now().timestamp_millis()).unwrap(),
                    user_count: u32::MAX,
                    ..Default::default()
                }),
                ..Default::default()
            }
            .encode_to_vec(),
            members: vec![
                genesis_member(1, (-1, 0)),
                // Finite but outside any parcel: counted, placed nowhere.
                member(2, "main", None, [f64::from(2_f32.powi(35)), 0., 0.]),
                genesis_member(3, (0, 0)),
                member(
                    4,
                    "main",
                    None,
                    [f64::from(f32::MAX), 0., -f64::from(f32::MAX)],
                ),
                // A World member is no Genesis peer: it reaches the worlds only.
                member(5, "foo.dcl.eth", Some((5, 5)), [80., 0., 80.]),
            ],
            taken_at_ms: 1,
        }
    }

    fn publish_snapshot(bus: &InProcessBus, snapshot: &Snapshot, revision: u64) {
        for frame in frames(snapshot, uuid::Uuid::nil(), revision, 65536).unwrap() {
            bus.inject(SNAPSHOTS_SUBJECT, &frame);
        }
    }

    #[tokio::test]
    async fn numeric_statistics_reach_about_and_realm_routes_without_signed_narrowing() {
        use crate::content::about_comms::{AboutCommsState, CommsCore, Settings};
        let reader = Arc::new(stats::Reader::default());
        let bus = InProcessBus::new();
        let _subscription = reader.subscribe(&bus);
        let mut snapshot = numeric_snapshot();
        // The about answers read the population's members, not the heartbeat peers or the
        // discovery count: two Genesis members on negative and zero parcels, one in a World.
        let member =
            |wallet: &str, realm: &str, parcel| crate::comms::protocol::bus::statistics::Member {
                wallet: wallet.into(),
                realm: Some(realm.into()),
                position: [0.; 3],
                parcel,
                updated_ms: 1_700_000_000_123,
            };
        snapshot.members = vec![
            member(
                "0x00000000000000000000000000000000000000a1",
                "main",
                Some((-1, 0)),
            ),
            member(
                "0x00000000000000000000000000000000000000a2",
                "main",
                Some((0, 0)),
            ),
            member(
                "0x00000000000000000000000000000000000000a3",
                "a.dcl.eth",
                Some((7, 7)),
            ),
        ];
        snapshot.taken_at_ms = 1_700_000_000_123;
        publish_snapshot(&bus, &snapshot, 1);
        assert_eq!(reader.realm_view(), (3, vec![((-1, 0), 1), ((0, 0), 1)]));

        let files = std::env::temp_dir().join(format!("numeric-about-{}", uuid::Uuid::new_v4()));
        let storage = Arc::new(crate::storage::Storage::from_config(&files).await.unwrap());
        let mut settings = crate::content::Settings::for_tests();
        settings.about_resource_check = false;
        settings.content_public_url = "https://content.example/content".into();
        settings.realm_name = Some("numeric".into());
        let content = Arc::new(crate::content::ContentState::new(
            super::state_without_db(true).pool.clone(),
            settings,
            storage,
        ));
        content.sync.set_state(crate::content::SyncState::Syncing);
        let max_users = u64::from(u32::MAX) + 1;
        let about = Arc::new(AboutCommsState::new(Settings {
            protocol: "v3".into(),
            fixed_adapter: "ws-room:wss://comms.example/ws".into(),
            version: None,
            commit_hash: None,
            v4: None,
            max_users: Some(max_users),
            offline_when_unreachable: false,
        }));
        assert!(about.attach_core(reader.clone()));
        assert!(content.attach_about_comms(about));
        let app = crate::content::build_router(content.clone());
        for path in ["/about", "/lambdas/about"] {
            let (status, _, body) = super::get(&app, path).await;
            assert_eq!(status, axum::http::StatusCode::OK);
            assert_eq!(body["comms"]["usersCount"], 3);
            assert_eq!(body["comms"]["healthy"], true);
            assert_eq!(body["acceptingUsers"], true);
        }
        let (status, _, body) = super::get(&app, "/lambdas/explore/realms").await;
        assert_eq!(status, axum::http::StatusCode::OK);
        assert_eq!(
            body,
            serde_json::json!([{
                "serverName":"numeric", "url":"https://content.example",
                "usersCount":3, "maxUsers":max_users,
                "userParcels":[[-1,0],[0,0]],
            }])
        );
        // The heartbeat peers are still held, and none of them is an input to these answers.
        assert_eq!(reader.snapshot().peers.len(), 5);
        drop(app);
        drop(content);
        std::fs::remove_dir_all(files).unwrap();
    }

    type ContentResult = Result<Vec<crate::content::OrderedJson>, stats::content::Error>;

    struct BlockedContent {
        entered: tokio::sync::Semaphore,
        release: tokio::sync::Semaphore,
        next: std::sync::Mutex<Option<ContentResult>>,
    }
    impl BlockedContent {
        fn new() -> Self {
            Self {
                entered: tokio::sync::Semaphore::new(0),
                release: tokio::sync::Semaphore::new(0),
                next: std::sync::Mutex::new(None),
            }
        }
        async fn wait_for_fetch(&self) {
            tokio::time::timeout(std::time::Duration::from_secs(5), self.entered.acquire())
                .await
                .expect("collector reaches content I/O")
                .unwrap()
                .forget();
        }
    }
    #[async_trait]
    impl stats::content::Source for BlockedContent {
        async fn fetch(
            &self,
            pointers: &[String],
        ) -> Result<Vec<crate::content::OrderedJson>, stats::content::Error> {
            assert_eq!(pointers, &["-1,0", "0,0"]);
            self.entered.add_permits(1);
            self.release.acquire().await.unwrap().forget();
            self.next
                .lock()
                .unwrap()
                .take()
                .expect("controlled content outcome")
        }
    }
    struct ReaderSources {
        reader: Arc<stats::Reader>,
        content: Arc<BlockedContent>,
    }
    #[async_trait]
    impl super::Sources for ReaderSources {
        async fn observe(&self) -> anyhow::Result<Option<super::super::sources::Observation>> {
            super::super::sources::observe(
                &self.reader,
                self.content.as_ref(),
                "https://content.example/content/",
            )
            .await
        }
    }
    fn archive_document() -> crate::content::OrderedJson {
        serde_json::from_str(r#"{"id":"retained","metadata":{"scene":{"base":"-1,0","parcels":["-1,0","-1,0"]},"display":{"title":"Retained"}}}"#).unwrap()
    }

    #[tokio::test]
    async fn archive_retains_one_statistics_snapshot_while_content_awaits() {
        use crate::comms::protocol::archipelago::archipelago::IslandStatusMessage;
        use prost::Message;
        let _lock = super::DB_LOCK.lock().await;
        let pool = crate::db::scratch::pool(4)
            .await
            .expect("test database required");
        let reader = Arc::new(stats::Reader::default());
        let bus = InProcessBus::new();
        let _subscription = reader.subscribe(&bus);
        let snapshot = numeric_snapshot();
        publish_snapshot(&bus, &snapshot, 1);
        let content = Arc::new(BlockedContent::new());
        *content.next.lock().unwrap() = Some(Ok(vec![archive_document()]));
        let state = Arc::new(super::PresenceState::new(
            pool.clone(),
            super::Settings::new(true),
            Arc::new(ReaderSources {
                reader: reader.clone(),
                content: content.clone(),
            }),
        ));
        let app = axum::Router::new().nest("/presence", super::router(state.clone()));
        let paths = [
            "/presence/current",
            "/presence/current/scenes",
            "/presence/current/worlds",
            "/presence/scenes/history?pointer=-1,0",
        ];
        let mut previous = Vec::new();
        for path in paths {
            previous.push(super::get(&app, path).await);
        }
        let pass_at = super::now();
        *state.last_aggregated.lock() = Some((pass_at - chrono::Duration::days(1)).date_naive());
        let before: i64 = sqlx::query_scalar("SELECT count(*) FROM presence.snapshots")
            .fetch_one(&pool)
            .await
            .unwrap();
        let running = state.clone();
        let pass = tokio::spawn(async move { super::collector::run_pass(&running, pass_at).await });
        content.wait_for_fetch().await;
        let update = Update::Change {
            revision: 2,
            change: Change::Remove("zErO".into()),
        };
        for frame in Frames::new(&update, uuid::Uuid::nil(), 2, 65536).unwrap() {
            bus.inject(SNAPSHOTS_SUBJECT, &frame);
        }
        let live = reader.snapshot();
        assert_eq!(live.peers.len(), 4);
        assert!(live.peers.iter().all(|peer| peer.address != "zErO"));
        let removal = Update::Change {
            revision: 3,
            change: Change::Members {
                taken_at_ms: 2,
                upserts: Vec::new(),
                removes: vec![format!("0x{:040x}", 3)],
            },
        };
        for frame in Frames::new(&removal, uuid::Uuid::nil(), 3, 65536).unwrap() {
            bus.inject(SNAPSHOTS_SUBJECT, &frame);
        }
        assert_eq!(reader.population().total(), 4, "the view moved on");
        publish_snapshot(&bus, &Snapshot::default(), 4);
        assert!(reader.snapshot().peers.is_empty());
        assert_eq!(reader.population().total(), 0);
        let during: i64 = sqlx::query_scalar("SELECT count(*) FROM presence.snapshots")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(
            during, before,
            "blocked source I/O must not persist a partial pass"
        );
        for (path, expected) in paths.into_iter().zip(&previous) {
            assert_eq!(
                &super::get(&app, path).await,
                expected,
                "blocked source I/O must preserve {path}"
            );
        }
        content.release.add_permits(1);
        let summary = tokio::time::timeout(std::time::Duration::from_secs(5), pass)
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .expect("the view was available when the pass began");
        assert_eq!(
            (
                summary.peers,
                summary.islands,
                summary.hot_scenes,
                summary.scene_users,
                summary.worlds_polled,
                summary.world_users
            ),
            (4, 1, 1, 1, 1, 1),
            "the pass wrote the state it retained, not the one the view moved to"
        );
        let id = summary.snapshot_id;
        type PeerRow = (String, Vec<Option<i32>>, Vec<Option<f64>>, Option<i64>);
        let peers: Vec<PeerRow> = sqlx::query_as(
            "SELECT address, ARRAY[parcel_x,parcel_y], ARRAY[position_x,position_y,position_z], last_ping FROM presence.peer_snapshots WHERE snapshot_id=$1 ORDER BY address"
        ).bind(id).fetch_all(&pool).await.unwrap();
        let t = Some(1_700_000_000_123);
        assert_eq!(
            peers,
            vec![
                (
                    format!("0x{:040x}", 1),
                    vec![Some(-1), Some(0)],
                    vec![Some(-16.), Some(0.), Some(0.)],
                    t
                ),
                (
                    format!("0x{:040x}", 2),
                    vec![None, None],
                    vec![Some(34_359_738_368.), Some(0.), Some(0.)],
                    t
                ),
                (
                    format!("0x{:040x}", 3),
                    vec![Some(0), Some(0)],
                    vec![Some(0.), Some(0.), Some(0.)],
                    t
                ),
                (
                    format!("0x{:040x}", 4),
                    vec![None, None],
                    vec![
                        Some(f64::from(f32::MAX)),
                        Some(0.),
                        Some(-f64::from(f32::MAX))
                    ],
                    t
                ),
            ]
        );
        let worlds: Vec<(String, Value, i32, Option<i32>)> = sqlx::query_as(
            "SELECT world_name, addresses, count, live_users FROM presence.world_membership WHERE snapshot_id=$1"
        ).bind(id).fetch_all(&pool).await.unwrap();
        assert_eq!(
            worlds,
            vec![(
                "foo.dcl.eth".into(),
                json!([format!("0x{:040x}", 5)]),
                1,
                Some(1)
            )],
            "occupancy and worlds come from the view, with one number for a World"
        );
        type IslandRow = (String, i32, Option<i32>, Vec<Option<f64>>, Option<f64>);
        let island: IslandRow = sqlx::query_as(
            "SELECT island_id, peer_count, max_peers, ARRAY[center_x,center_y,center_z], radius FROM presence.island_snapshots WHERE snapshot_id=$1"
        ).bind(id).fetch_one(&pool).await.unwrap();
        assert_eq!(
            island,
            (
                "supported".into(),
                4,
                Some(0),
                vec![Some(f64::from(0.1_f32)), Some(2.), Some(3.)],
                Some(1.0000000001)
            )
        );
        let scene: (String, Option<i32>, Option<i32>, Option<i32>, i32) = sqlx::query_as(
            "SELECT scene_id, base_x, base_y, users_count, parcel_count FROM presence.hot_scene_snapshots WHERE snapshot_id=$1"
        ).bind(id).fetch_one(&pool).await.unwrap();
        assert_eq!(scene, ("retained".into(), Some(-1), Some(0), Some(1), 2));
        let mut committed = Vec::new();
        for path in paths {
            let (status, _, body) = super::get(&app, path).await;
            assert_eq!(status, axum::http::StatusCode::OK, "{path}");
            committed.push(body);
        }
        assert_eq!(committed[0]["current"]["snapshot_id"], id);
        assert_eq!(committed[0]["current"]["peers_count"], 4);
        assert_eq!(committed[0]["current"]["islands_count"], 1);
        assert_eq!(committed[0]["current"]["hot_scenes_count"], 1);
        assert_eq!(committed[1]["scenes"][0]["pointer"], "-1,0");
        assert_eq!(committed[1]["scenes"][0]["scene_name"], "Retained");
        assert_eq!(committed[1]["scenes"][0]["count"], 1);
        assert_eq!(committed[2]["worlds"].as_array().unwrap().len(), 1);
        assert_eq!(committed[2]["worlds"][0]["world_name"], "foo.dcl.eth");
        assert_eq!(
            (
                committed[2]["worlds"][0]["count"].as_i64(),
                committed[2]["worlds"][0]["live_users"].as_i64()
            ),
            (Some(1), Some(1))
        );
        assert_eq!(committed[3]["history"].as_array().unwrap().len(), 1);
        assert_eq!(committed[3]["history"][0], committed[1]["scenes"][0]);

        for (index, (answer, expected_error)) in [
            (
                Err(stats::content::Error),
                "archive active content query failed",
            ),
            (
                Ok(vec![
                    serde_json::from_str(
                        r#"{"id":"bad","metadata":{"scene":{"base":true,"parcels":[]}}}"#,
                    )
                    .unwrap(),
                ]),
                "archive hot scene projection failed",
            ),
            (
                Ok(vec![archive_document()]),
                "synthetic maxPeers conversion",
            ),
        ]
        .into_iter()
        .enumerate()
        {
            let mut next = snapshot.clone();
            if index == 2 {
                // This exceeds the current producer's maxPeers=0; it tests checked storage only.
                let mut islands = IslandStatusMessage::decode(next.islands.as_slice()).unwrap();
                islands.data[0].max_peers = u32::MAX;
                next.islands = islands.encode_to_vec();
            }
            publish_snapshot(&bus, &next, 5 + index as u64);
            *content.next.lock().unwrap() = Some(answer);
            let running = state.clone();
            let pass = tokio::spawn(async move {
                super::collector::run_pass(
                    &running,
                    pass_at + chrono::Duration::seconds(i64::try_from(index).unwrap() + 1),
                )
                .await
            });
            content.wait_for_fetch().await;
            content.release.add_permits(1);
            let error = tokio::time::timeout(std::time::Duration::from_secs(5), pass)
                .await
                .unwrap()
                .unwrap()
                .unwrap_err();
            if index == 2 {
                assert!(error.is::<std::num::TryFromIntError>(), "{error:#}");
            } else {
                assert!(format!("{error:#}").contains(expected_error), "{error:#}");
            }
            assert_eq!(
                super::count_where(
                    &pool,
                    "SELECT count(*) FROM presence.snapshots WHERE id > $1",
                    id
                )
                .await,
                0
            );
            for (path, expected) in paths.into_iter().zip(&committed) {
                let (status, _, body) = super::get(&app, path).await;
                assert_eq!(status, axum::http::StatusCode::OK);
                assert_eq!(
                    &body, expected,
                    "failed pass leaves the cached current view and stored history unchanged: {path}"
                );
            }
        }
        super::delete_snapshots(&pool, &[id]).await;
    }
}

#[test]
fn history_limit_clamps_like_the_old_route() {
    assert_eq!(clamp_history_limit(None), 200);
    assert_eq!(clamp_history_limit(Some(0)), 200);
    assert_eq!(clamp_history_limit(Some(-5)), 200);
    assert_eq!(clamp_history_limit(Some(50)), 50);
    assert_eq!(clamp_history_limit(Some(9000)), 5000);
}

#[test]
fn rows_serialize_utc_timestamps_in_the_old_wire_form() {
    let row = WorldHeadcountRow {
        taken_at: chrono::DateTime::from_timestamp(1_700_000_000, 0)
            .unwrap()
            .naive_utc(),
        world_name: "x.dcl.eth".into(),
        count: 2,
        live_users: None,
    };
    let v = serde_json::to_value(&row).unwrap();
    assert_eq!(v["taken_at"], "2023-11-14T22:13:20Z");
    assert!(v["live_users"].is_null());
}

#[tokio::test]
async fn the_envelope_has_the_data_plane_shape() {
    let ours = unavailable(SOURCE_CONFIGURE);
    assert_eq!(ours.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(ours.headers().get(header::RETRY_AFTER).unwrap(), "60");
    let theirs = crate::shop::market::unavailable(crate::shop::market::Source::TradesMirror, "x");
    let keys = |res: axum::response::Response| async move {
        let body: Value =
            serde_json::from_slice(&axum::body::to_bytes(res.into_body(), 4096).await.unwrap())
                .unwrap();
        let mut keys: Vec<String> = body.as_object().unwrap().keys().cloned().collect();
        keys.sort();
        keys
    };
    assert_eq!(keys(ours).await, keys(theirs).await);
}

#[test]
fn settings_use_the_defaults_for_unset_or_zero_knobs() {
    let s = Settings::new(false).with_knobs(0, Some(0));
    assert_eq!(s.snapshot_interval, std::time::Duration::from_secs(60));
    assert_eq!(s.retention_days, None);
    let s = Settings::new(true).with_knobs(120, Some(30));
    assert_eq!(
        (
            s.writes_enabled,
            s.snapshot_interval.as_secs(),
            s.retention_days
        ),
        (true, 120, Some(30))
    );
}

#[test]
fn the_schema_carries_the_snapshot_relations() {
    for table in [
        "snapshots",
        "peer_snapshots",
        "island_snapshots",
        "hot_scene_snapshots",
        "scene_occupancy",
        "world_membership",
        "daily_stats",
    ] {
        assert!(
            SCHEMA_SQL.contains(&format!("CREATE TABLE {SCHEMA}.{table} (")),
            "{table}"
        );
    }
}

#[tokio::test]
async fn current_bundle_retains_children_when_retention_commits_between_reads() {
    let _lock = DB_LOCK.lock().await;
    let Some(state) = state(FakeSources::default(), true).await else {
        return;
    };
    let id = store_snapshot(&state.pool, &sample(now())).await.unwrap();
    let mut retention = state.pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE presence.scene_occupancy IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *retention)
        .await
        .unwrap();
    let blocker: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *retention)
        .await
        .unwrap();
    let reader = tokio::spawn({
        let state = state.clone();
        async move { state.queries.current_bundle().await.unwrap() }
    });
    // The header has been read when the child SELECT blocks on this lock.
    assert!(
        crate::shared::test_wait::until(async || {
            sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)))",
        )
        .bind(blocker)
        .fetch_one(&state.pool)
        .await
        .unwrap()
        })
        .await
    );
    sqlx::query("DELETE FROM presence.snapshots WHERE id=$1")
        .bind(id)
        .execute(&mut *retention)
        .await
        .unwrap();
    retention.commit().await.unwrap();
    let bundle = reader.await.unwrap();
    assert_eq!(bundle.current.as_ref().unwrap().snapshot_id, id);
    assert_eq!(bundle.scenes.len(), 2);
    assert_eq!(bundle.worlds.len(), 2);
    assert_eq!(
        count_where(
            &state.pool,
            "SELECT count(*) FROM presence.snapshots WHERE id=$1",
            id
        )
        .await,
        0
    );
}
