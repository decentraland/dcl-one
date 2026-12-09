//! The live half of the destinations feed: the headcounts that order
//! `most_active` and fill `user_count`, and the wallets `with_connected_users`
//! lists. The old service asked two services of its fleet over HTTP; here
//! both are in the process. Headcounts are the presence collector's latest
//! snapshot (`presence.hot_scene_snapshots` by base parcel,
//! `presence.world_membership` by world name, `live_users` when known), read
//! once per 30 s (sooner when the snapshot reaches its bound first, one read
//! shared by concurrent requests) and only while it is fresh
//! ([`STALE_AFTER_INTERVALS`]). They count the players of this deployment,
//! whichever replica serves them (one leased collector over shared sources),
//! and are the only figure a row answers ([`fill_user_counts`]): the
//! `user_count` the catalogue mirrors from the old places service is never
//! shown or ordered on, and without a fresh snapshot every row answers 0. A
//! failed read keeps the last good counts until their snapshot passes the
//! bound; it, and a read that found no fresh snapshot, is read again after
//! [`FAILURE_TTL`]. Each read's outcome is counted
//! (`dcl_places_live_counts_reads_total`) and a stale, missing or failing
//! snapshot is logged once per change. Connected wallets come from the comms
//! module's LiveKit rooms through [`Participants`], attached once comms is up
//! (`main`), cached 30 s (15 s for an unknown answer), at most 16 lookups in
//! flight; without comms the answer is `null` ("unknown"), never an empty
//! room.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use dcl_metrics::{CounterFamily, Descriptor};
use futures::future::BoxFuture;
use sqlx::PgPool;

use super::rows::{PlaceListFilters, PlaceRow};
use crate::shared::cache::TtlMap;

const COUNTS_TTL: Duration = Duration::from_secs(30);
/// How long a failed read, or one that found no fresh snapshot, is answered
/// before a request reads again: short, so a passing database fault or a
/// collector that just recovered costs seconds, not a whole [`COUNTS_TTL`].
pub const FAILURE_TTL: Duration = Duration::from_secs(5);
/// The collector's default interval (`PRESENCE_SNAPSHOT_INTERVAL_SECS`);
/// `ExploreState` passes the configured one (`Live::with_snapshot_interval`).
pub const DEFAULT_SNAPSHOT_INTERVAL: Duration = Duration::from_secs(300);
/// A snapshot older than this many collector intervals is no snapshot: a
/// collector that stopped, or whose passes keep failing (their wait doubles
/// up to an hour), must not pin its last headcounts. A pass starts one
/// interval after the previous one ended, whether that one failed or not,
/// and stamps its snapshot as it starts. So the latest snapshot is at most
/// one interval and two passes old while every pass succeeds, and two
/// intervals and three passes old across one failed pass: three is the
/// smallest whole bound that keeps the counts through one failure, as long
/// as three passes take less than one interval. After two failures in a row
/// the wait is two intervals, and the snapshot reads as none. The bound uses
/// this process's interval, not the collecting one's: every process on one
/// database sets the same `PRESENCE_SNAPSHOT_INTERVAL_SECS`.
pub const STALE_AFTER_INTERVALS: u32 = 3;

/// The age past which a snapshot reads as none, for a collector interval.
pub fn stale_after(interval: Duration) -> Duration {
    interval.saturating_mul(STALE_AFTER_INTERVALS)
}

const READS: CounterFamily<1> = CounterFamily::new(
    "dcl_places_live_counts_reads_total",
    "Reads of the presence snapshot behind Places' player counts, by outcome: fresh, stale (older than three collector intervals), missing (no snapshot) or failed.",
    None,
    &["outcome"],
);
pub const FAMILIES: &[Descriptor] = &[READS.descriptor];

/// What one read of the latest presence snapshot found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SnapshotRead {
    Fresh,
    /// The latest snapshot is older than the bound: its counts are not read.
    Stale,
    /// No snapshot at all.
    Missing,
    /// The read failed.
    Failed,
}

impl SnapshotRead {
    fn label(self) -> &'static str {
        match self {
            Self::Fresh => "fresh",
            Self::Stale => "stale",
            Self::Missing => "missing",
            Self::Failed => "failed",
        }
    }

    /// The outcome worth logging, if any. No snapshot is expected for one
    /// bound after this process starts: a collector that runs on start
    /// writes one well within that. After it, no snapshot means no process
    /// on the database collects, which the startup warning cannot tell.
    pub fn reported(self, uptime: Duration, bound: Duration) -> Option<Self> {
        (self != Self::Missing || uptime >= bound).then_some(self)
    }
}

/// A good read's counts and how long its snapshot stays within the bound
/// from that read (`None`: no fresh snapshot, nothing to keep). The time is
/// fixed at the read, so keeping the counts through failed reads can never
/// extend them past their snapshot's age.
#[derive(Clone)]
struct Held {
    counts: Arc<LiveUserCounts>,
    snapshot_left: Option<Duration>,
}

impl Held {
    /// How long the read is answered without reading again: [`COUNTS_TTL`],
    /// or less when its snapshot passes the bound first, so a cached fresh
    /// read never answers 0 while a newer snapshot waits to be read. A read
    /// that found no fresh snapshot is answered for [`FAILURE_TTL`], so a
    /// collector that recovers shows its counts within seconds.
    fn answered_for(&self) -> Duration {
        self.snapshot_left
            .map_or(FAILURE_TTL, |left| left.min(COUNTS_TTL))
    }
}
const PARTICIPANTS_TTL: Duration = Duration::from_secs(30);
const UNKNOWN_TTL: Duration = Duration::from_secs(15);
const COMMS_CONCURRENCY: usize = 16;

/// Who stands in a scene's or a world's room; `None` when that cannot be
/// told (no comms, no scene at the pointer), an empty list when nobody does.
pub trait Participants: Send + Sync {
    fn participants<'a>(&'a self, world: bool, key: &'a str) -> BoxFuture<'a, Option<Vec<String>>>;
}

/// The headcounts of the latest fresh presence snapshot; empty without one.
#[derive(Debug, Clone, Default)]
pub struct LiveUserCounts {
    /// Players by base position; only positions with players.
    pub places: Vec<(String, i32)>,
    /// Players by lowercase world name; only worlds with players.
    pub worlds: Vec<(String, i32)>,
    /// The same two lists keyed, for `fill_user_counts`.
    by_place: HashMap<String, i32>,
    by_world: HashMap<String, i32>,
}

impl LiveUserCounts {
    /// One entry per key (world names lowercased, the higher count where two
    /// spellings meet) and none without players, so the SQL order built from
    /// the lists (`query::user_count_sql`) and `fill_user_counts` read the
    /// same figure for every row.
    pub fn new(places: Vec<(String, i32)>, worlds: Vec<(String, i32)>) -> Self {
        fn keyed(pairs: impl Iterator<Item = (String, i32)>) -> HashMap<String, i32> {
            let mut by_key: HashMap<String, i32> = HashMap::new();
            for (key, n) in pairs.filter(|(_, n)| *n > 0) {
                let held = by_key.entry(key).or_insert(n);
                *held = (*held).max(n);
            }
            by_key
        }
        fn listed(by_key: &HashMap<String, i32>) -> Vec<(String, i32)> {
            let mut list: Vec<(String, i32)> =
                by_key.iter().map(|(k, n)| (k.clone(), *n)).collect();
            list.sort_unstable();
            list
        }
        let by_place = keyed(places.into_iter());
        let by_world = keyed(worlds.into_iter().map(|(name, n)| (name.to_lowercase(), n)));
        Self {
            places: listed(&by_place),
            worlds: listed(&by_world),
            by_place,
            by_world,
        }
    }

    /// This node's figure for a row: a world by its lowercase name, a place
    /// by its base position; `None` when the snapshot holds no players there.
    fn local(&self, row: &PlaceRow, lower: &mut String) -> Option<i32> {
        if row.world {
            let name = row.world_name.as_deref().unwrap_or(&row.id);
            lower.clear();
            lower.extend(name.chars().flat_map(char::to_lowercase));
            self.by_world.get(lower.as_str()).copied()
        } else {
            self.by_place.get(row.base_position.as_str()).copied()
        }
    }
}

pub struct Live {
    pool: PgPool,
    /// The age past which the latest snapshot is ignored.
    snapshot_max_age: Duration,
    /// The last good read: answered for [`COUNTS_TTL`] or until its snapshot
    /// passes the bound, whichever comes first ([`Held::answered_for`]), and
    /// kept through failed reads while its snapshot is within the bound.
    counts: TtlMap<(), Held>,
    /// A failed read, answered for [`FAILURE_TTL`].
    failed: TtlMap<(), ()>,
    started: Instant,
    /// The outcome last logged, so a lasting fault is logged once.
    reported: Mutex<Option<SnapshotRead>>,
    participants: OnceLock<Arc<dyn Participants>>,
    known: TtlMap<(bool, String), Option<Vec<String>>>,
    unknown: TtlMap<(bool, String), Option<Vec<String>>>,
}

impl Live {
    pub fn new(pool: PgPool) -> Self {
        Self {
            pool,
            snapshot_max_age: stale_after(DEFAULT_SNAPSHOT_INTERVAL),
            counts: TtlMap::bounded(COUNTS_TTL, 1),
            failed: TtlMap::bounded(FAILURE_TTL, 1),
            started: Instant::now(),
            reported: Mutex::new(None),
            participants: OnceLock::new(),
            known: TtlMap::bounded(PARTICIPANTS_TTL, 10_000),
            unknown: TtlMap::bounded(UNKNOWN_TTL, 10_000),
        }
    }

    /// The collector's configured interval, which bounds a snapshot's age.
    pub fn with_snapshot_interval(mut self, interval: Duration) -> Self {
        self.snapshot_max_age = stale_after(interval);
        self
    }

    /// Attaches the comms module (once; a second call is ignored).
    pub fn set_participants(&self, participants: Arc<dyn Participants>) {
        let _ = self.participants.set(participants);
    }

    /// The latest presence snapshot's headcounts; empty when no fresh
    /// snapshot exists. Concurrent callers share one read, so a failing
    /// database sees one transaction per process, not one per request. A
    /// failed read answers the last good counts while their snapshot is
    /// within the bound, else none, and is retried after [`FAILURE_TTL`].
    pub async fn live_user_counts(&self) -> Arc<LiveUserCounts> {
        let seen = self.counts.get_stale(&());
        if let Some(held) = seen
            .as_ref()
            .and_then(|held| self.counts.get_within(&(), held.answered_for()))
        {
            return held.counts;
        }
        if self.failed.get_fresh(&()).is_some() {
            return self.kept().unwrap_or_default();
        }
        // The read just answered is accepted however short its own window:
        // a caller that waited on it does not read again. Only the one this
        // caller found expired is not.
        let expired = seen.map(|held| held.counts);
        let newer = |held: &Held| {
            !expired
                .as_ref()
                .is_some_and(|e| Arc::ptr_eq(e, &held.counts))
        };
        match self
            .counts
            .get_or_fetch_shared_if((), newer, || self.read())
            .await
        {
            Ok(held) => held.counts,
            Err(()) => self.kept().unwrap_or_default(),
        }
    }

    /// One read of the snapshot, counted and logged; a failure is kept for
    /// [`FAILURE_TTL`] before the callers that shared it return.
    async fn read(&self) -> Result<Held, ()> {
        match read_counts(&self.pool, self.snapshot_max_age).await {
            Ok(read) => {
                self.note(read.outcome, read.age, None);
                let snapshot_left = (read.outcome == SnapshotRead::Fresh).then(|| {
                    self.snapshot_max_age
                        .saturating_sub(read.age.unwrap_or_default())
                });
                Ok(Held {
                    counts: Arc::new(read.counts),
                    snapshot_left,
                })
            }
            Err(e) => {
                self.note(SnapshotRead::Failed, None, Some(&e));
                self.failed.insert((), ());
                Err(())
            }
        }
    }

    /// The last good read's counts while its snapshot is within the bound.
    fn kept(&self) -> Option<Arc<LiveUserCounts>> {
        let held = self.counts.get_stale(&())?;
        self.counts.get_within(&(), held.snapshot_left?)?;
        Some(held.counts)
    }

    /// Counts the read and logs a change of outcome: a warning on entering
    /// a stale, missing or failing state, a line on recovering from one.
    fn note(&self, outcome: SnapshotRead, age: Option<Duration>, error: Option<&sqlx::Error>) {
        READS.handle([outcome.label()]).increment(1);
        let bound = self.snapshot_max_age;
        let Some(outcome) = outcome.reported(self.started.elapsed(), bound) else {
            return;
        };
        let mut reported = self.reported.lock().unwrap_or_else(|e| e.into_inner());
        let before = reported.replace(outcome);
        if before == Some(outcome) {
            return;
        }
        let age_secs = age.map(|a| a.as_secs());
        let bound_secs = bound.as_secs();
        match outcome {
            SnapshotRead::Fresh if before.is_some() => tracing::info!(
                age_secs,
                bound_secs,
                "player counts read a fresh presence snapshot again"
            ),
            SnapshotRead::Fresh => {}
            SnapshotRead::Stale => tracing::warn!(
                age_secs,
                bound_secs,
                "the latest presence snapshot is older than three collector intervals: every place and world answers user_count 0 until the collector writes one (is it running and passing?)"
            ),
            SnapshotRead::Missing => tracing::warn!(
                bound_secs,
                "no presence snapshot exists: every place and world answers user_count 0; no process on this database runs the presence collector (PRESENCE_COLLECTOR_ENABLED)"
            ),
            SnapshotRead::Failed => tracing::warn!(
                error = error.map(tracing::field::display),
                "the presence snapshot read failed: player counts keep the last good snapshot while it is within the bound, else read 0"
            ),
        }
    }

    async fn participants_of(&self, world: bool, key: String) -> Option<Vec<String>> {
        let cache_key = (world, key);
        if let Some(v) = self
            .known
            .get_fresh(&cache_key)
            .or_else(|| self.unknown.get_fresh(&cache_key))
        {
            return v;
        }
        let answer = match self.participants.get() {
            Some(p) => p.participants(world, &cache_key.1).await,
            None => None,
        };
        match &answer {
            Some(_) => self.known.insert(cache_key, answer.clone()),
            None => self.unknown.insert(cache_key, answer.clone()),
        }
        answer
    }

    /// One lookup per distinct location, at most 16 in flight.
    pub async fn connected_by_key(
        self: &Arc<Self>,
        keys: Vec<(bool, String)>,
    ) -> HashMap<(bool, String), Option<Vec<String>>> {
        let mut keys = keys.into_iter();
        let mut set = tokio::task::JoinSet::new();
        let mut out = HashMap::new();
        loop {
            for (world, key) in keys.by_ref().take(COMMS_CONCURRENCY - set.len()) {
                let live = self.clone();
                set.spawn(async move {
                    let addresses = live.participants_of(world, key.clone()).await;
                    ((world, key), addresses)
                });
            }
            let Some(result) = set.join_next().await else {
                break;
            };
            if let Ok((key, addresses)) = result {
                out.insert(key, addresses);
            }
        }
        out
    }
}

/// What [`read_counts`] found: the latest snapshot's outcome and age, and
/// its headcounts when it is fresh.
struct SnapshotCounts {
    outcome: SnapshotRead,
    /// The latest snapshot's age by the database's clock; `None` without one.
    age: Option<Duration>,
    counts: LiveUserCounts,
}

/// The headcounts of the latest snapshot, when it is no older than
/// `max_age` by the database's clock; an older one reads as none.
async fn read_counts(pool: &PgPool, max_age: Duration) -> Result<SnapshotCounts, sqlx::Error> {
    let mut tx = pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        .execute(&mut *tx)
        .await?;
    let latest: Option<(i64, f64, bool)> = sqlx::query_as(
        "SELECT id, \
                GREATEST(EXTRACT(EPOCH FROM timezone('UTC', now()) - taken_at), 0)::float8, \
                taken_at >= timezone('UTC', now()) - make_interval(secs => $1) \
         FROM presence.snapshots ORDER BY taken_at DESC, id DESC LIMIT 1",
    )
    .bind(max_age.as_secs_f64())
    .fetch_optional(&mut *tx)
    .await?;
    let none = |outcome, age| SnapshotCounts {
        outcome,
        age,
        counts: LiveUserCounts::default(),
    };
    let (snapshot_id, age) = match latest {
        None => {
            tx.commit().await?;
            return Ok(none(SnapshotRead::Missing, None));
        }
        Some((_, age, false)) => {
            tx.commit().await?;
            return Ok(none(
                SnapshotRead::Stale,
                Some(Duration::from_secs_f64(age)),
            ));
        }
        Some((id, age, true)) => (id, Duration::from_secs_f64(age)),
    };
    let places: Vec<(String, i32)> = sqlx::query_as(
        "SELECT base_x::text || ',' || base_y::text, max(users_count) \
         FROM presence.hot_scene_snapshots \
         WHERE snapshot_id = $1 AND base_x IS NOT NULL AND base_y IS NOT NULL AND users_count > 0 \
         GROUP BY base_x, base_y",
    )
    .bind(snapshot_id)
    .fetch_all(&mut *tx)
    .await?;
    let worlds: Vec<(String, i32)> = sqlx::query_as(
        "SELECT world_name, COALESCE(live_users, count) FROM presence.world_membership \
         WHERE snapshot_id = $1 AND world_name <> '' AND COALESCE(live_users, count) > 0",
    )
    .bind(snapshot_id)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(SnapshotCounts {
        outcome: SnapshotRead::Fresh,
        age: Some(age),
        counts: LiveUserCounts::new(places, worlds),
    })
}

/// `most_active` orders by the headcounts (the old
/// `inject_live_user_counts`); other orders read none.
pub async fn inject_live_user_counts(
    live: &Live,
    filters: &mut PlaceListFilters,
) -> Option<Arc<LiveUserCounts>> {
    if !matches!(filters.order_by, super::rows::PlaceOrderBy::MostActive) {
        return None;
    }
    let counts = live.live_user_counts().await;
    apply_count_order(filters, &counts);
    Some(counts)
}

/// Hands a `most_active` list the snapshot's headcounts, so its SQL orders on
/// the figure `fill_user_counts` then shows (`query::user_count_sql`): every
/// route that lists under that order calls both with the same counts.
pub fn apply_count_order(filters: &mut PlaceListFilters, counts: &LiveUserCounts) {
    if !matches!(filters.order_by, super::rows::PlaceOrderBy::MostActive) {
        return;
    }
    filters.place_user_counts = counts.places.clone();
    filters.world_user_counts = counts.worlds.clone();
}

/// Every row's `user_count`: the snapshot's figure for it (a world by its
/// lowercase name, a place by its base position), else 0. Whatever the row
/// held is replaced, so no route answers a mirrored figure.
pub fn fill_user_counts(rows: &mut [PlaceRow], counts: &LiveUserCounts) {
    let mut lower = String::new();
    for row in rows.iter_mut() {
        row.user_count = Some(counts.local(row, &mut lower).unwrap_or(0));
    }
}

/// The room a row names: a world by its name, a place by its base position.
pub fn comms_key(d: &PlaceRow) -> Option<(bool, String)> {
    if d.world {
        d.world_name.clone().map(|name| (true, name))
    } else {
        Some((false, d.base_position.clone()))
    }
}

/// `connected_addresses` for each row, and a `user_count` no lower than the
/// wallets seen in its room (the old rule).
pub async fn fill_connected(live: &Arc<Live>, rows: &mut [PlaceRow]) {
    let mut keys: Vec<(bool, String)> = Vec::new();
    for key in rows.iter().filter_map(comms_key) {
        if !keys.contains(&key) {
            keys.push(key);
        }
    }
    let connected = live.connected_by_key(keys).await;
    for d in rows.iter_mut() {
        let addresses = comms_key(d)
            .and_then(|k| connected.get(&k).cloned())
            .flatten();
        let seen = addresses
            .as_ref()
            .map(|a| crate::casts::len_i32(a.len()))
            .unwrap_or(0);
        if seen > d.user_count.unwrap_or(0) {
            d.user_count = Some(seen);
        }
        d.connected_addresses = Some(addresses);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixed(Option<Vec<String>>);

    impl Participants for Fixed {
        fn participants<'a>(
            &'a self,
            _world: bool,
            _key: &'a str,
        ) -> BoxFuture<'a, Option<Vec<String>>> {
            let v = self.0.clone();
            Box::pin(async move { v })
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn connected_lookups_bound_spawned_tasks_and_keep_results_after_one_lookup_panics() {
        struct Rooms;
        impl Participants for Rooms {
            fn participants<'a>(
                &'a self,
                _: bool,
                key: &'a str,
            ) -> BoxFuture<'a, Option<Vec<String>>> {
                Box::pin(async move {
                    assert_ne!(key, "0", "injected lookup panic");
                    Some(vec![key.to_string()])
                })
            }
        }
        let pool = PgPool::connect_lazy("postgres://localhost/unused").unwrap();
        let live = Arc::new(Live::new(pool));
        live.set_participants(Arc::new(Rooms));
        let keys = || (0..100).map(|i| (false, i.to_string())).collect();
        let runtime = tokio::runtime::Handle::current().metrics();
        let baseline = runtime.num_alive_tasks();
        let mut cancelled = Box::pin(live.connected_by_key(keys()));
        assert!(futures::poll!(&mut cancelled).is_pending());
        assert_eq!(runtime.num_alive_tasks() - baseline, COMMS_CONCURRENCY);
        drop(cancelled);
        assert!(crate::shared::test_wait::until(async || Arc::strong_count(&live) == 1).await);

        let connected = live.connected_by_key(keys()).await;
        assert_eq!(connected.len(), 99);
        assert!(!connected.contains_key(&(false, "0".to_string())));
        for i in 1..100 {
            let key = i.to_string();
            assert_eq!(connected[&(false, key.clone())], Some(vec![key]));
        }
    }

    fn row(world: bool, id: &str, pos: &str, name: Option<&str>, count: Option<i32>) -> PlaceRow {
        PlaceRow {
            id: id.into(),
            world,
            base_position: pos.into(),
            world_name: name.map(str::to_string),
            user_count: count,
            ..PlaceRow::default()
        }
    }

    const MAX_AGE: Duration = DEFAULT_SNAPSHOT_INTERVAL.saturating_mul(STALE_AFTER_INTERVALS);

    async fn presence_db(tag: &str) -> Option<crate::db::scratch::OwnedDatabase> {
        use crate::db::scratch::{OwnedDatabase, Schema};

        let db = OwnedDatabase::new(tag, Schema::Blank, 1).await?;
        sqlx::raw_sql(include_str!(concat!(
            env!("DCL_ONE_ROOT"),
            "/schemas/34_presence.sql"
        )))
        .execute(&db.pool)
        .await
        .unwrap();
        Some(db)
    }

    #[tokio::test]
    async fn genesis_counts_use_the_latest_hot_scene_population() {
        let Some(db) = presence_db("places_hot_counts").await else {
            return;
        };
        let none = read_counts(&db.pool, MAX_AGE).await.unwrap().counts;
        assert!(none.places.is_empty() && none.worlds.is_empty());

        sqlx::raw_sql(
            "INSERT INTO presence.snapshots (taken_at) VALUES
                 (timezone('UTC', now()) - interval '4 minutes'),
                 (timezone('UTC', now()) - interval '2 minutes');
             INSERT INTO presence.hot_scene_snapshots (snapshot_id, scene_id, base_x, base_y, users_count)
             VALUES (1, 'old', 8, 9, 7), (2, 'current', -3, -2, 2), (2, 'no-base', NULL, -2, 4),
                    (2, 'unknown', 1, 2, NULL), (2, 'empty', 2, 3, 0), (2, 'same-base', -3, -2, 1);
             INSERT INTO presence.scene_occupancy (snapshot_id, taken_at, pointer, addresses, count)
             VALUES (2, timezone('UTC', now()), '-3,-2', '[]', 0);
             INSERT INTO presence.world_membership (snapshot_id, taken_at, world_name, addresses, count, live_users)
             VALUES (1, timezone('UTC', now()), 'old.dcl.eth', '[]', 0, 9),
                    (2, timezone('UTC', now()), 'World.dcl.eth', '[]', 0, 3),
                    (2, timezone('UTC', now()), 'quiet.dcl.eth', '[]', 0, 0),
                    (2, timezone('UTC', now()), 'roster.dcl.eth', '[\"0xa\"]', 1, NULL);",
        )
        .execute(&db.pool)
        .await
        .unwrap();
        let counts = read_counts(&db.pool, MAX_AGE).await.unwrap().counts;
        assert_eq!(counts.places, [("-3,-2".into(), 2)]);
        assert_eq!(
            counts.worlds,
            [("roster.dcl.eth".into(), 1), ("world.dcl.eth".into(), 3)],
            "lowercase names, only the worlds with players"
        );

        sqlx::query("INSERT INTO presence.snapshots (taken_at) VALUES (timezone('UTC', now()))")
            .execute(&db.pool)
            .await
            .unwrap();
        let quiet = read_counts(&db.pool, MAX_AGE).await.unwrap().counts;
        assert!(quiet.places.is_empty() && quiet.worlds.is_empty());
        db.drop().await;
    }

    /// A collector that ran and then stopped: its last headcounts are
    /// nobody's population any more, so every row answers 0, the one a
    /// mirrored figure came with included.
    #[tokio::test]
    async fn a_snapshot_older_than_three_collector_intervals_reads_as_none() {
        let Some(db) = presence_db("places_stale_counts").await else {
            return;
        };
        sqlx::raw_sql(
            "INSERT INTO presence.snapshots (taken_at)
             VALUES (timezone('UTC', now()) - interval '16 minutes');
             INSERT INTO presence.hot_scene_snapshots (snapshot_id, scene_id, base_x, base_y, users_count)
             VALUES (1, 'left', 1, 2, 30);
             INSERT INTO presence.world_membership (snapshot_id, taken_at, world_name, addresses, count, live_users)
             VALUES (1, timezone('UTC', now()) - interval '16 minutes', 'left.dcl.eth', '[]', 0, 4);",
        )
        .execute(&db.pool)
        .await
        .unwrap();
        let stale = read_counts(&db.pool, MAX_AGE).await.unwrap().counts;
        assert!(stale.places.is_empty() && stale.worlds.is_empty());
        let mut rows = vec![
            row(false, "p", "1,2", None, Some(12)),
            row(true, "w", "0,0", Some("left.dcl.eth"), None),
        ];
        fill_user_counts(&mut rows, &stale);
        assert_eq!(
            rows.iter().map(|r| r.user_count).collect::<Vec<_>>(),
            [Some(0), Some(0)],
            "neither the stale headcount nor the mirrored figure"
        );

        // The bound follows the collector's interval: the same snapshot is
        // fresh for a node that collects every ten minutes.
        let slow = Live::new(db.pool.clone()).with_snapshot_interval(Duration::from_secs(600));
        assert_eq!(slow.live_user_counts().await.places, [("1,2".into(), 30)]);
        let default = Live::new(db.pool.clone());
        assert!(default.live_user_counts().await.places.is_empty());
        db.drop().await;
    }

    /// A good pass, a failed one and the collector's wait after it: the
    /// newest snapshot is then more than two intervals old, and its counts
    /// are still the deployment's until the next pass lands.
    #[tokio::test]
    async fn a_snapshot_survives_one_failed_collector_pass() {
        let Some(db) = presence_db("places_one_failed_pass").await else {
            return;
        };
        sqlx::raw_sql(
            "INSERT INTO presence.snapshots (taken_at)
             VALUES (timezone('UTC', now()) - interval '11 minutes');
             INSERT INTO presence.hot_scene_snapshots (snapshot_id, scene_id, base_x, base_y, users_count)
             VALUES (1, 'busy', 1, 2, 30);
             INSERT INTO presence.world_membership (snapshot_id, taken_at, world_name, addresses, count, live_users)
             VALUES (1, timezone('UTC', now()) - interval '11 minutes', 'busy.dcl.eth', '[]', 0, 4);",
        )
        .execute(&db.pool)
        .await
        .unwrap();
        // Eleven minutes at the default 300 s interval: past two, within three.
        let counts = Live::new(db.pool.clone()).live_user_counts().await;
        assert_eq!(counts.places, [("1,2".into(), 30)]);
        assert_eq!(counts.worlds, [("busy.dcl.eth".into(), 4)]);
        // The same age is past three intervals of a node that collects every 200 s.
        let fast = Live::new(db.pool.clone()).with_snapshot_interval(Duration::from_secs(200));
        assert!(fast.live_user_counts().await.places.is_empty());
        db.drop().await;
    }

    /// Moves the presence tables out of the read's reach and back: a read
    /// meanwhile fails as one against an unavailable database would.
    async fn presence_reachable(pool: &PgPool, reachable: bool) {
        let sql = if reachable {
            "ALTER SCHEMA presence_away RENAME TO presence"
        } else {
            "ALTER SCHEMA presence RENAME TO presence_away"
        };
        sqlx::query(sql).execute(pool).await.unwrap();
    }

    async fn busy_snapshot(pool: &PgPool, age: &str) {
        let id: i64 = sqlx::query_scalar(
            "INSERT INTO presence.snapshots (taken_at)
             VALUES (timezone('UTC', now()) - $1::interval) RETURNING id",
        )
        .bind(age)
        .fetch_one(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO presence.hot_scene_snapshots (snapshot_id, scene_id, base_x, base_y, users_count)
             VALUES ($1, 'busy', 1, 2, 30)",
        )
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    }

    /// One failed read does not zero the site: the last good counts are
    /// answered, but only while their snapshot is within the bound, timed
    /// from the good read, so a database fault cannot pin them.
    #[tokio::test]
    async fn a_failed_read_keeps_the_last_counts_until_their_snapshot_passes_the_bound() {
        let Some(db) = presence_db("places_failed_read_keeps").await else {
            return;
        };
        // Eleven minutes old: four left of the default bound.
        busy_snapshot(&db.pool, "11 minutes").await;
        let live = Live::new(db.pool.clone());
        assert_eq!(live.live_user_counts().await.places, [("1,2".into(), 30)]);

        presence_reachable(&db.pool, false).await;
        live.counts.backdate(&(), COUNTS_TTL);
        assert_eq!(
            live.live_user_counts().await.places,
            [("1,2".into(), 30)],
            "the read failed: the last good counts stand"
        );
        live.counts.backdate(&(), Duration::from_secs(4 * 60));
        assert!(
            live.live_user_counts().await.places.is_empty(),
            "the kept counts' snapshot is past the bound"
        );
        live.failed.backdate(&(), FAILURE_TTL);
        assert!(
            live.live_user_counts().await.places.is_empty(),
            "a second failure keeps nothing either"
        );
        presence_reachable(&db.pool, true).await;
        db.drop().await;
    }

    /// A failed read is answered only for a few seconds: the next request
    /// after that reads again, long before a good read's 30 s are up.
    #[tokio::test]
    async fn a_failed_read_is_retried_after_the_short_failure_window() {
        let Some(db) = presence_db("places_failed_read_retried").await else {
            return;
        };
        presence_reachable(&db.pool, false).await;
        let live = Live::new(db.pool.clone());
        assert!(live.live_user_counts().await.places.is_empty());

        presence_reachable(&db.pool, true).await;
        busy_snapshot(&db.pool, "1 minute").await;
        assert!(
            live.live_user_counts().await.places.is_empty(),
            "within the failure window the failure is answered"
        );
        live.failed.backdate(&(), FAILURE_TTL);
        assert_eq!(live.live_user_counts().await.places, [("1,2".into(), 30)]);
        assert!(FAILURE_TTL < COUNTS_TTL);
        db.drop().await;
    }

    /// A read that found no fresh snapshot is answered only for the short
    /// window: once the collector writes one, the counts show within seconds.
    #[tokio::test]
    async fn a_read_without_a_fresh_snapshot_is_answered_only_briefly() {
        let Some(db) = presence_db("places_empty_read_brief").await else {
            return;
        };
        let live = Live::new(db.pool.clone());
        assert!(live.live_user_counts().await.places.is_empty());

        busy_snapshot(&db.pool, "1 minute").await;
        assert!(
            live.live_user_counts().await.places.is_empty(),
            "within the short window the empty read is answered"
        );
        live.counts.backdate(&(), FAILURE_TTL);
        assert_eq!(
            live.live_user_counts().await.places,
            [("1,2".into(), 30)],
            "past it, well within 30 s, the new snapshot is read"
        );
        db.drop().await;
    }

    /// A read whose snapshot has less than 30 s left is answered only until
    /// the snapshot passes the bound: the next request reads again and finds
    /// the collector's newer snapshot, instead of answering 0 from the cache.
    #[tokio::test]
    async fn a_good_read_is_answered_no_longer_than_its_snapshot_is_fresh() {
        let Some(db) = presence_db("places_read_within_bound").await else {
            return;
        };
        // Twenty seconds left of the default fifteen-minute bound.
        busy_snapshot(&db.pool, "14 minutes 40 seconds").await;
        let live = Live::new(db.pool.clone());
        assert_eq!(live.live_user_counts().await.places, [("1,2".into(), 30)]);

        let id: i64 = sqlx::query_scalar(
            "INSERT INTO presence.snapshots (taken_at) VALUES (timezone('UTC', now())) RETURNING id",
        )
        .fetch_one(&db.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO presence.hot_scene_snapshots (snapshot_id, scene_id, base_x, base_y, users_count)
             VALUES ($1, 'next', 1, 2, 12)",
        )
        .bind(id)
        .execute(&db.pool)
        .await
        .unwrap();
        assert_eq!(
            live.live_user_counts().await.places,
            [("1,2".into(), 30)],
            "within the snapshot's time the read is answered"
        );
        live.counts.backdate(&(), Duration::from_secs(21));
        assert_eq!(
            live.live_user_counts().await.places,
            [("1,2".into(), 12)],
            "past it, well within 30 s, the newer snapshot is read"
        );
        db.drop().await;
    }

    /// While the pool cannot hand out a connection, the requests that come
    /// at once wait on one read and share its failure, and the requests that
    /// come once it is answered share one read again: each makes one count.
    #[tokio::test]
    async fn concurrent_requests_share_one_read_failed_or_not() {
        let Some(db) = presence_db("places_shared_read").await else {
            return;
        };
        busy_snapshot(&db.pool, "1 minute").await;
        let recorder = dcl_metrics::Registry::new(&[FAMILIES])
            .unwrap()
            .builder(dcl_metrics::PrometheusBuilder::new())
            .unwrap()
            .build_recorder();
        let _recording = dcl_metrics::set_default_local_recorder(&recorder);
        let pool = sqlx::postgres::PgPoolOptions::new()
            .max_connections(1)
            .acquire_timeout(Duration::from_millis(300))
            .connect_with((*db.pool.connect_options()).clone())
            .await
            .unwrap();
        let live = Live::new(pool.clone());
        let requests = || futures::future::join_all((0..8).map(|_| live.live_user_counts()));

        let held = pool.acquire().await.unwrap();
        let answers = requests().await;
        assert!(answers.iter().all(|counts| counts.places.is_empty()));
        drop(held);

        live.failed.backdate(&(), FAILURE_TTL);
        let answers = requests().await;
        assert!(
            answers
                .iter()
                .all(|counts| counts.places == [("1,2".into(), 30)])
        );

        let scrape = recorder.handle().render();
        for outcome in ["failed", "fresh"] {
            let line = format!("dcl_places_live_counts_reads_total{{outcome=\"{outcome}\"}} 1");
            assert!(scrape.lines().any(|l| l == line), "{line} in\n{scrape}");
        }
        pool.close().await;
        db.drop().await;
    }

    /// The condition behind the runtime warning and
    /// `dcl_places_live_counts_reads_total`: a read tells a fresh snapshot,
    /// a stale one, none and a failure apart, and counts each.
    #[tokio::test]
    async fn each_snapshot_read_is_counted_fresh_stale_missing_or_failed() {
        let Some(db) = presence_db("places_read_outcomes").await else {
            return;
        };
        let recorder = dcl_metrics::Registry::new(&[FAMILIES])
            .unwrap()
            .builder(dcl_metrics::PrometheusBuilder::new())
            .unwrap()
            .build_recorder();
        let _recording = dcl_metrics::set_default_local_recorder(&recorder);
        let live = Live::new(db.pool.clone());
        let read_again = || {
            live.counts.backdate(&(), COUNTS_TTL);
            live.failed.backdate(&(), FAILURE_TTL);
        };

        let missing = read_counts(&db.pool, MAX_AGE).await.unwrap();
        assert_eq!(
            (missing.outcome, missing.age),
            (SnapshotRead::Missing, None)
        );
        assert!(live.live_user_counts().await.places.is_empty());

        busy_snapshot(&db.pool, "16 minutes").await;
        let stale = read_counts(&db.pool, MAX_AGE).await.unwrap();
        assert_eq!(stale.outcome, SnapshotRead::Stale);
        assert!(
            stale
                .age
                .is_some_and(|a| a >= Duration::from_secs(16 * 60) && a < MAX_AGE * 2)
        );
        assert!(stale.counts.places.is_empty());
        read_again();
        assert!(live.live_user_counts().await.places.is_empty());

        busy_snapshot(&db.pool, "1 minute").await;
        let fresh = read_counts(&db.pool, MAX_AGE).await.unwrap();
        assert_eq!(fresh.outcome, SnapshotRead::Fresh);
        assert!(
            fresh
                .age
                .is_some_and(|a| a >= Duration::from_secs(60) && a < MAX_AGE)
        );
        read_again();
        assert_eq!(live.live_user_counts().await.places, [("1,2".into(), 30)]);

        presence_reachable(&db.pool, false).await;
        read_again();
        live.live_user_counts().await;
        presence_reachable(&db.pool, true).await;

        let scrape = recorder.handle().render();
        for outcome in ["fresh", "stale", "missing", "failed"] {
            let line = format!("dcl_places_live_counts_reads_total{{outcome=\"{outcome}\"}} 1");
            assert!(scrape.lines().any(|l| l == line), "{line} in\n{scrape}");
        }
        db.drop().await;
    }

    /// No snapshot is expected while a collector that runs on start has had
    /// less than one bound to write one; stale and failed reads always are
    /// worth a warning.
    #[test]
    fn a_missing_snapshot_is_reported_only_after_one_bound_of_uptime() {
        let bound = MAX_AGE;
        let early = bound - Duration::from_secs(1);
        assert_eq!(SnapshotRead::Missing.reported(early, bound), None);
        assert_eq!(
            SnapshotRead::Missing.reported(bound, bound),
            Some(SnapshotRead::Missing)
        );
        for outcome in [
            SnapshotRead::Stale,
            SnapshotRead::Failed,
            SnapshotRead::Fresh,
        ] {
            assert_eq!(outcome.reported(Duration::ZERO, bound), Some(outcome));
        }
    }

    /// The fill replaces whatever a row holds: a figure the old places
    /// service reported never survives it, larger or not.
    #[test]
    fn a_row_answers_the_snapshot_headcount_and_never_a_mirrored_one() {
        let counts = LiveUserCounts::new(
            vec![("1,2".into(), 7), ("5,5".into(), 2)],
            vec![("MyWorld.dcl.eth".into(), 3), ("busy.dcl.eth".into(), 8)],
        );
        let mut rows = vec![
            // In the snapshot, no figure of its own.
            row(false, "p", "1,2", None, None),
            row(true, "w", "0,0", Some("myworld.DCL.eth"), None),
            // Holding a mirrored figure and absent from the snapshot.
            row(false, "q", "9,9", None, Some(40)),
            row(true, "x", "0,0", Some("elsewhere.dcl.eth"), Some(6)),
            // In both: the snapshot's, even when the mirrored one is larger.
            row(false, "r", "5,5", None, Some(9)),
            row(false, "s", "1,2", None, Some(4)),
            row(true, "busy.dcl.eth", "0,0", None, Some(50)),
            // In neither.
            row(false, "t", "8,8", None, None),
        ];
        fill_user_counts(&mut rows, &counts);
        assert_eq!(
            rows.iter().map(|r| r.user_count).collect::<Vec<_>>(),
            [
                Some(7),
                Some(3),
                Some(0),
                Some(0),
                Some(2),
                Some(7),
                Some(8),
                Some(0)
            ]
        );
        let mut unseen = vec![
            row(false, "q", "9,9", None, Some(40)),
            row(false, "r", "8,8", None, None),
        ];
        fill_user_counts(&mut unseen, &LiveUserCounts::default());
        assert_eq!(
            unseen.iter().map(|r| r.user_count).collect::<Vec<_>>(),
            [Some(0), Some(0)],
            "no snapshot: nobody is counted"
        );
    }

    /// The SQL order and `fill_user_counts` read one list: a key appears
    /// once, a world under its lowercase name with the higher of two
    /// spellings' counts, and an entry without players is no entry.
    #[test]
    fn the_headcounts_hold_one_entry_per_key_and_only_players() {
        let counts = LiveUserCounts::new(
            vec![("1,2".into(), 7), ("3,4".into(), 0), ("1,2".into(), 9)],
            vec![
                ("Twice.dcl.eth".into(), 2),
                ("twice.DCL.eth".into(), 5),
                ("empty.dcl.eth".into(), 0),
            ],
        );
        assert_eq!(counts.places, [("1,2".into(), 9)]);
        assert_eq!(counts.worlds, [("twice.dcl.eth".into(), 5)]);
    }

    #[test]
    fn only_most_active_lists_carry_the_headcounts() {
        use super::super::rows::{ActiveRows, PlaceListFilters, PlaceOrderBy};
        let counts = LiveUserCounts::new(vec![("1,2".into(), 7)], vec![("w.dcl.eth".into(), 2)]);
        for destinations_mode in [true, false] {
            let mut f = PlaceListFilters {
                order_by: PlaceOrderBy::MostActive,
                destinations_mode,
                ..Default::default()
            };
            apply_count_order(&mut f, &counts);
            assert_eq!(
                (&f.place_user_counts, &f.world_user_counts, f.active),
                (&counts.places, &counts.worlds, ActiveRows::All)
            );
        }
        let mut f = PlaceListFilters {
            destinations_mode: true,
            ..Default::default()
        };
        apply_count_order(&mut f, &counts);
        assert!(f.place_user_counts.is_empty() && f.world_user_counts.is_empty());
    }

    /// The old `destinations_connected_tests`: omitted unless asked (the
    /// flag gates the call site), an empty room and an unknown one read
    /// differently, and an unreachable source leaves each row unknown.
    #[tokio::test]
    async fn an_empty_room_and_an_unknown_one_read_differently() {
        let Some(pool) = crate::db::scratch::pool(1).await else {
            return;
        };
        let live = Arc::new(Live::new(pool.clone()));
        let mut rows = vec![
            row(false, "p", "1,2", None, Some(0)),
            row(true, "w", "0,0", Some("w.dcl.eth"), Some(0)),
        ];
        fill_connected(&live, &mut rows).await;
        assert!(
            rows.iter().all(|r| r.connected_addresses == Some(None)),
            "no comms attached: unknown"
        );

        let empty = Arc::new(Live::new(pool.clone()));
        empty.set_participants(Arc::new(Fixed(Some(vec![]))));
        let mut rows = vec![row(false, "p", "1,2", None, Some(0))];
        fill_connected(&empty, &mut rows).await;
        assert_eq!(rows[0].connected_addresses, Some(Some(vec![])));

        let two = Arc::new(Live::new(pool));
        two.set_participants(Arc::new(Fixed(Some(vec!["0xa".into(), "0xb".into()]))));
        let mut rows = vec![row(false, "p", "1,2", None, Some(1))];
        fill_connected(&two, &mut rows).await;
        assert_eq!(
            (rows[0].connected_addresses.clone(), rows[0].user_count),
            (
                Some(Some(vec!["0xa".to_string(), "0xb".to_string()])),
                Some(2)
            ),
            "the room's wallets raise the headcount"
        );
    }
}
