//! Ranking contracts from social-service-ea b6b2cef, logic/community/ranking.ts,
//! communities-db.ts. Local lifecycle events use durable receipts. Mirrored
//! rankings are never recalculated here.
use std::{sync::Arc, time::Duration};

use crate::jobs::{Fence, FenceError};
use anyhow::Context as _;
use chrono::{NaiveDateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

#[derive(Debug, Default, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Metrics {
    pub events_count: i64,
    pub photos_count: i64,
    pub streams_count: i64,
    pub places_count: i64,
    pub posts_count: i64,
    pub new_members_count: i64,
    pub events_total_attendees: i64,
    pub streams_total_participants: i64,
    pub has_thumbnail: i64,
    pub has_description: i64,
    pub age_in_days: i32,
}

/// Reference implementation for parity tests against `ranking_score.sql`.
pub fn score(metrics: &Metrics) -> f64 {
    let values = [
        (metrics.has_thumbnail, 1.0_f64, false, 0.15),
        (metrics.has_description, 1.0, false, 0.1),
        (metrics.new_members_count, 50.0, true, 0.2),
        (metrics.events_count, 50.0, true, 0.15),
        (metrics.events_total_attendees, 1000.0, true, 0.1),
        (metrics.posts_count, 100.0, true, 0.1),
        (metrics.places_count, 10.0, false, 0.08),
        (metrics.streams_count, 20.0, true, 0.07),
        (metrics.streams_total_participants, 500.0, true, 0.04),
        (metrics.photos_count, 100.0, true, 0.01),
    ];
    let base: f64 = values
        .into_iter()
        .map(|(value, max, logarithmic, weight)| {
            let value = crate::casts::approx_f64(value.max(0));
            let normalized = if logarithmic {
                (1.0 + value).ln() / (1.0 + max).ln()
            } else {
                value / max
            };
            normalized.min(1.0) * weight
        })
        .sum();
    let boost = if metrics.age_in_days >= 30 {
        1.0
    } else {
        let by_age = if metrics.age_in_days <= 7 {
            1.15
        } else {
            1.05 + f64::from(30 - metrics.age_in_days) / 23.0 * (1.15 - 1.05)
        };
        (by_age - base * 0.3).max(1.0)
    };
    (base * boost).clamp(0.0, 1.0)
}

fn contribution(value: Option<f64>, maximum: i64) -> i64 {
    value
        .filter(|value| value.is_finite() && *value >= 0.0)
        .map(|value| crate::casts::f64_to_i64(value.trunc().min(crate::casts::approx_f64(maximum))))
        .unwrap_or(0)
}

const UPDATE: &str = "UPDATE social.communities SET
    ranking_events_count=LEAST(ranking_events_count::bigint+$2,2147483647)::int4,
    ranking_photos_count=LEAST(ranking_photos_count::bigint+$3,2147483647)::int4,
    ranking_streams_count=LEAST(ranking_streams_count::bigint+$4,2147483647)::int4,
    ranking_events_total_attendees=LEAST(ranking_events_total_attendees::bigint+$5,2147483647)::int4,
    ranking_streams_total_participants=LEAST(ranking_streams_total_participants::bigint+$6,2147483647)::int4
    WHERE id=$1";

async fn add(conn: &mut PgConnection, community: Uuid, delta: [i64; 5]) -> sqlx::Result<()> {
    let changed = sqlx::query(UPDATE)
        .bind(community)
        .bind(delta[0])
        .bind(delta[1])
        .bind(delta[2])
        .bind(delta[3])
        .bind(delta[4])
        .execute(conn)
        .await?
        .rows_affected();
    if changed == 0 {
        return Err(sqlx::Error::RowNotFound);
    }
    Ok(())
}

async fn local_delta(
    conn: &mut PgConnection,
    community: Uuid,
    kind: &str,
    key: &str,
    occurred_at: NaiveDateTime,
    delta: [i64; 5],
) -> sqlx::Result<()> {
    let inserted: Option<Uuid> = sqlx::query_scalar(
        "INSERT INTO social.community_ranking_events(kind,event_key,community_id,occurred_at)
         SELECT $1,$2,id,$4 FROM social.communities WHERE id=$3 AND origin='local'
         ON CONFLICT DO NOTHING RETURNING community_id",
    )
    .bind(kind)
    .bind(key)
    .bind(community)
    .bind(occurred_at)
    .fetch_optional(&mut *conn)
    .await?;
    if inserted.is_some() {
        add(conn, community, delta).await?;
    }
    Ok(())
}

/// Runs in the photo finalizer's transaction. All communities attached to the
/// place receive one contribution, including inactive communities as upstream.
/// Community place ids are stored lowercased; the photo's place matches lowercased.
pub async fn record_photo(
    conn: &mut PgConnection,
    key: &str,
    place: &str,
    occurred_at: NaiveDateTime,
) -> sqlx::Result<()> {
    sqlx::query("WITH receipts AS (
        INSERT INTO social.community_ranking_events(kind,event_key,community_id,occurred_at)
        SELECT 'photo',$1,p.community_id,$3 FROM social.community_places p
        JOIN social.communities c ON c.id=p.community_id AND c.origin='local' WHERE p.place_id=lower($2)
        ON CONFLICT DO NOTHING RETURNING community_id)
        UPDATE social.communities c SET ranking_photos_count=LEAST(c.ranking_photos_count::bigint+1,2147483647)::int4
        FROM receipts r WHERE c.id=r.community_id")
        .bind(key).bind(place).bind(occurred_at).execute(conn).await?;
    Ok(())
}

pub(crate) async fn record_stream(
    conn: &mut PgConnection,
    community: Uuid,
    key: &str,
    event: &Value,
    occurred_at: NaiveDateTime,
) -> sqlx::Result<()> {
    let participants = event["metadata"]["totalParticipants"]
        .as_f64()
        .unwrap_or(0.0);
    if participants > 1.0 {
        local_delta(
            conn,
            community,
            "stream",
            key,
            occurred_at,
            [0, 0, 1, 0, contribution(Some(participants), 500)],
        )
        .await?;
    }
    Ok(())
}

// The score saturates at 10 places and 100 posts. Stop counting there, in
// the order of each table's index: an unordered LIMIT can plan a full scan.
// Recent members are read in one grouped scan, which costs less than a
// limited one per community. These are private scoring inputs, never public
// counts. Keep the limits in sync with ranking_score.sql.
// Preserve updated_at for the importer's metadata conflict resolution.
const SCORE_BATCH: &str = concat!(
    "WITH metrics AS (SELECT c.id, c.ranking_events_count::bigint AS events_count,
    c.ranking_photos_count::bigint AS photos_count,c.ranking_streams_count::bigint AS streams_count,
    (SELECT count(*) FROM (SELECT 1 FROM social.community_places
        WHERE community_id=c.id ORDER BY added_at DESC LIMIT 10) limited) AS places_count,
    (SELECT count(*) FROM (SELECT 1 FROM social.community_posts
        WHERE community_id=c.id ORDER BY created_at DESC LIMIT 100) limited) AS posts_count,
    coalesce(members.n,0) AS new_members_count,
    c.ranking_events_total_attendees::bigint AS events_total_attendees,
    c.ranking_streams_total_participants::bigint AS streams_total_participants,
    (CASE WHEN EXISTS (SELECT 1 FROM social.community_thumbnails t WHERE t.community_id=c.id) THEN 1 ELSE 0 END)::int8 AS has_thumbnail,
    (CASE WHEN trim(c.description)<>'' THEN 1 ELSE 0 END)::int8 AS has_description,($2::date-c.created_at::date) AS age_in_days
    FROM social.communities c
    LEFT JOIN (
        SELECT community_id, count(*) AS n FROM social.community_members
        WHERE community_id=ANY($1) AND joined_at >= $2 - interval '7 days' GROUP BY community_id
    ) members ON members.community_id=c.id
    WHERE c.id=ANY($1) AND c.origin='local' AND c.active)
    ",
    include_str!("ranking_score.sql"),
    ", saved AS (
        UPDATE social.communities c SET ranking_score=v.score
        FROM scored v WHERE c.id=v.id AND c.origin='local' AND c.active
        AND c.ranking_score IS DISTINCT FROM v.score RETURNING c.id
    ), observed AS MATERIALIZED (
        SELECT community_id,revision FROM social.community_score_updates
        WHERE community_id=ANY($1)
    ), aging AS (
        INSERT INTO social.community_score_updates(community_id)
        SELECT id FROM metrics m WHERE new_members_count>0
        AND NOT EXISTS (SELECT 1 FROM observed WHERE community_id=m.id)
        AND (SELECT count(*) FROM saved) >= 0
        ORDER BY id ON CONFLICT DO NOTHING
    ), finished AS MATERIALIZED (
        SELECT q.community_id, q.revision FROM social.community_score_updates q
        JOIN observed o USING(community_id,revision)
        WHERE NOT EXISTS (SELECT 1 FROM metrics m WHERE m.id=o.community_id AND m.new_members_count>0)
          AND (SELECT count(*) FROM saved) >= 0
        ORDER BY q.community_id FOR UPDATE OF q SKIP LOCKED
    )
    DELETE FROM social.community_score_updates q USING finished f
    WHERE q.community_id=f.community_id AND q.revision=f.revision"
);

// All operations above use the same statement snapshot. A matching mark
// remains until the last member clears the inclusive seven-day window.
// Both queue changes depend on saved so a score writer takes community
// locks first. Skip a held mark and check the snapshot revision again so
// the DELETE cannot acknowledge a newer input. Retire marks for inactive
// or deleted communities without writing a score. Recheck the
// existence of a recent member only for older communities with no other
// reason to score. Membership writes never touch the queue.
// The previous positive count keeps a mark through the final transition
// to zero, even if all the qualifying membership rows were deleted.
const CANDIDATES: &str = "WITH page AS MATERIALIZED (
    (SELECT community_id AS id FROM social.community_score_updates
     WHERE community_id >= COALESCE($1::uuid,'00000000-0000-0000-0000-000000000000')
       AND community_id IS DISTINCT FROM $1 ORDER BY community_id LIMIT 100)
    UNION
    (SELECT id FROM social.communities WHERE origin='local' AND active
     AND id >= COALESCE($1::uuid,'00000000-0000-0000-0000-000000000000')
       AND id IS DISTINCT FROM $1 ORDER BY id LIMIT 100)
    ORDER BY id LIMIT 100
)
SELECT p.id, CASE WHEN $2::date IS NULL OR dirty.community_id IS NOT NULL
    OR c.created_at::date > $2::date - 30 THEN true
    ELSE EXISTS(SELECT 1 FROM social.community_members m
        WHERE m.community_id=p.id AND m.joined_at >= $3::timestamp - interval '7 days')
    END AS due
FROM page p
LEFT JOIN social.community_score_updates dirty ON dirty.community_id=p.id
LEFT JOIN social.communities c ON c.id=p.id
ORDER BY p.id";

#[derive(Default)]
struct RankingSchedule {
    generation: Option<i64>,
    last_daily: Option<NaiveDateTime>,
    next_audit: Option<NaiveDateTime>,
    failed: std::collections::BTreeSet<Uuid>,
}

fn lost_score_lease(error: &anyhow::Error) -> bool {
    error
        .downcast_ref::<FenceError>()
        .is_some_and(FenceError::is_fenced)
}

impl RankingSchedule {
    async fn run(
        &mut self,
        pool: &PgPool,
        now: NaiveDateTime,
        fence: Option<&Fence>,
    ) -> anyhow::Result<u64> {
        // A previous owner may have failed a page since we last held the
        // lease. Its retry list lives in that process, so start afresh.
        let generation = fence.map(Fence::generation);
        if generation != self.generation {
            *self = Self {
                generation,
                ..Self::default()
            };
        }
        let mut total = 0;
        let mut first_error = None;
        if self
            .last_daily
            .is_some_and(|last| now >= last && now < last + chrono::Duration::days(1))
        {
            // A batch failure rolls back every member. Isolate them on retry
            // so one expensive community cannot indefinitely hold its peers.
            for id in self.failed.clone() {
                match recalculate_ids(pool, &[id], now, fence).await {
                    Ok(()) => {
                        self.failed.remove(&id);
                        total += 1;
                    }
                    Err(error) if lost_score_lease(&error) => return Err(error),
                    Err(error) => {
                        first_error.get_or_insert(error);
                    }
                }
            }
        } else {
            // Use the last completed daily cutoff, not today's date. A
            // missed day must still include the transition out of the boost.
            let incremental = self.last_daily.filter(|last| {
                self.failed.is_empty()
                    && now >= *last
                    && self.next_audit.is_some_and(|due| now < due)
            });
            let mut after = None::<Uuid>;
            let mut failed = std::collections::BTreeSet::new();
            loop {
                let page: Vec<(Uuid, bool)> = sqlx::query_as(CANDIDATES)
                    .bind(after)
                    .bind(incremental.map(|last| last.date()))
                    .bind(now)
                    .fetch_all(pool)
                    .await?;
                let Some(&(last, _)) = page.last() else { break };
                after = Some(last);
                let ids: Vec<_> = page
                    .into_iter()
                    .filter_map(|(id, due)| due.then_some(id))
                    .collect();
                if ids.is_empty() {
                    continue;
                }
                match recalculate_ids(pool, &ids, now, fence).await {
                    Ok(()) => total += ids.len() as u64,
                    Err(error) if lost_score_lease(&error) => return Err(error),
                    Err(error) => {
                        tracing::warn!(%error, %last, "community ranking batch deferred");
                        failed.extend(ids);
                        first_error.get_or_insert(error);
                    }
                }
            }
            self.failed = failed;
            self.last_daily = Some(now);
            if incremental.is_none() {
                self.next_audit = Some(now + chrono::Duration::days(7));
            }
        }
        first_error.map_or(Ok(total), Err)
    }
}

pub(crate) async fn recalculate_ids(
    pool: &PgPool,
    ids: &[Uuid],
    now: NaiveDateTime,
    fence: Option<&Fence>,
) -> anyhow::Result<()> {
    let mut tx = pool.begin().await?;
    sqlx::query("SET LOCAL statement_timeout='2s'")
        .execute(&mut *tx)
        .await?;
    sqlx::query(SCORE_BATCH)
        .bind(ids)
        .bind(now)
        .execute(&mut *tx)
        .await?;
    // Lease loss can precede the keeper's cancellation. Check on the same
    // transaction so a stale calculation cannot overwrite its successor.
    crate::jobs::check_fence(fence, &mut tx).await?;
    tx.commit().await?;
    Ok(())
}

/// The events producer counts event-attendee rows (events 6a5f33a1,
/// Event/model.ts#getEventsEndingInRangeWithAttendeeCount). Local going rows are
/// authoritative here; a mirrored attendee preview never enters this count.
///
/// Writers journal what changed (`social.community_ranking_dirty`, from
/// triggers). Each pass drains the journal into the occurrences each event
/// could credit (`social.ranking_drain`), then credits up to
/// [`CREDITS_PER_PASS`] due occurrences, each verified against the event as
/// it is now (`social.ranking_credit`). The scan carries what the next pass
/// resumes from: the live candidates' cursor, the keys another writer's
/// uncommitted receipt deferred, and the drain's chunk.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct EndedScan {
    /// The clock-relative candidates' resume point, `(event, value)`; `None`
    /// starts from the first.
    live_after: Option<(String, String)>,
    /// Keys another writer's uncommitted receipt deferred, each with the pass
    /// from which it is tried again.
    deferred: std::collections::HashMap<String, u64>,
    pass: u64,
    /// Journal entries per drain transaction (0: [`DRAIN_CHUNK`]), kept
    /// across passes so a head that times out keeps shrinking pass after
    /// pass, down to `ranking_shrink_head`.
    drain_chunk: i32,
}

/// Credits per pass, as the scan this replaced (and the events producer).
const CREDITS_PER_PASS: i32 = 100;
/// Clock-relative candidates examined per pass.
const LIVE_PAGE: i32 = 100;
/// A deferred key sits out the next pass; its holder has committed or rolled
/// back by the one after.
const DEFER_PASSES: u64 = 2;
/// Journal entries per drain transaction at most: halved on a statement
/// timeout, doubled back after each drain that commits.
const DRAIN_CHUNK: i32 = 200;
/// Each drain and credit transaction's server-side bound.
const STATEMENT_TIMEOUT: &str = "SET LOCAL statement_timeout='2s'";
/// The drain's budget in a pass. Its last transaction may run past it, up to
/// its statement timeout: none is dropped midway.
const DRAIN_BUDGET: Duration = Duration::from_secs(3);

#[cfg(test)]
tokio::task_local! {
    /// A test's statement timeout in place of [`STATEMENT_TIMEOUT`]'s
    /// (`'0'`: none).
    static ENDED_STATEMENT_TIMEOUT: &'static str;
}

/// A cancelled statement (SQLSTATE 57014). The job never cancels its own
/// statements (a dropped future sends no cancel), so this is its statement
/// timeout or an operator's cancel, and both are handled alike: the drain
/// halves its chunk, the credit credits nothing. The SQLSTATE alone decides,
/// so a server's `lc_messages` does not matter.
fn is_statement_timeout(error: &sqlx::Error) -> bool {
    error
        .as_database_error()
        .is_some_and(|error| error.code().as_deref() == Some("57014"))
}

async fn bounded(pool: &PgPool) -> sqlx::Result<sqlx::Transaction<'static, sqlx::Postgres>> {
    let mut tx = pool.begin().await?;
    sqlx::query(STATEMENT_TIMEOUT).execute(&mut *tx).await?;
    #[cfg(test)]
    if let Ok(timeout) = ENDED_STATEMENT_TIMEOUT.try_with(|t| *t) {
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "SET LOCAL statement_timeout='{timeout}'"
        )))
        .execute(&mut *tx)
        .await?;
    }
    Ok(tx)
}

/// Consumes the journal until it is empty or `deadline` passes, in
/// transactions of `chunk` entries. A statement timeout halves `chunk`, which
/// the caller keeps across passes; a single entry that still times out goes
/// back to the journal's tail with half its window of dates
/// (`social.ranking_shrink_head`), so one long series never holds the rest.
/// Each commit doubles `chunk` back, up to [`DRAIN_CHUNK`]. The deadline is
/// checked between transactions only: a transaction dropped midway would
/// keep running on the server, holding the lock the credit waits for.
/// `true`: the journal was emptied.
async fn drain(
    pool: &PgPool,
    deadline: tokio::time::Instant,
    chunk: &mut i32,
) -> anyhow::Result<bool> {
    if *chunk < 1 {
        *chunk = DRAIN_CHUNK;
    }
    loop {
        let attempt = async {
            let mut tx = bounded(pool).await?;
            let consumed: i32 = sqlx::query_scalar("SELECT social.ranking_drain($1)")
                .bind(*chunk)
                .fetch_one(&mut *tx)
                .await?;
            tx.commit().await?;
            sqlx::Result::Ok(consumed)
        };
        match attempt.await {
            Ok(0) => return Ok(true),
            Ok(_) => *chunk = (*chunk * 2).min(DRAIN_CHUNK),
            Err(error) if is_statement_timeout(&error) && *chunk > 1 => *chunk /= 2,
            Err(error) if is_statement_timeout(&error) => {
                let mut tx = bounded(pool).await?;
                sqlx::query("SELECT social.ranking_shrink_head()")
                    .execute(&mut *tx)
                    .await?;
                tx.commit().await?;
            }
            Err(error) => return Err(error.into()),
        }
        if tokio::time::Instant::now() >= deadline {
            return Ok(false);
        }
    }
}

/// One credit transaction at `now`: up to [`CREDITS_PER_PASS`] due
/// occurrences, outside the deferred keys, from the live cursor on. A
/// statement timeout credits nothing and leaves the cursor; the next pass
/// tries again.
async fn credit(pool: &PgPool, now: NaiveDateTime, cursor: &mut EndedScan) -> anyhow::Result<u64> {
    cursor.pass += 1;
    let pass = cursor.pass;
    cursor.deferred.retain(|_, from| *from > pass);
    let skip: Vec<String> = cursor.deferred.keys().cloned().collect();
    let (after_event, after_value) = cursor.live_after.clone().unzip();
    let attempt = async {
        let mut tx = bounded(pool).await?;
        let rows: Vec<(Option<String>, String, Option<String>)> = sqlx::query_as(
            "SELECT event_key, outcome, value FROM social.ranking_credit($1, $2, $3, $4, $5, $6)",
        )
        .bind(now)
        .bind(CREDITS_PER_PASS)
        .bind(&skip)
        .bind(after_event)
        .bind(after_value)
        .bind(LIVE_PAGE)
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;
        sqlx::Result::Ok(rows)
    };
    let rows = match attempt.await {
        Ok(rows) => rows,
        Err(error) if is_statement_timeout(&error) => {
            tracing::warn!(
                "community ranking credit timed out; it credited nothing, and the next pass tries again"
            );
            return Ok(0);
        }
        Err(error) => return Err(error.into()),
    };
    let mut credited = 0;
    for (key, outcome, value) in rows {
        match outcome.as_str() {
            "credited" => credited += 1,
            "deferred" => {
                if let Some(key) = key {
                    cursor.deferred.insert(key, pass + DEFER_PASSES);
                }
            }
            "cursor" => cursor.live_after = key.zip(value),
            _ => {}
        }
    }
    Ok(credited)
}

/// One pass: the drain, within [`DRAIN_BUDGET`], then one credit. Credits
/// are verified against the event as it is now, so a pass whose drain ran out
/// of time, or failed, credits safely from what it reached; the journal's rest
/// is drained on the next pass. A drain error is returned after the credit.
pub async fn scan_ended(
    pool: &PgPool,
    now: NaiveDateTime,
    cursor: &mut EndedScan,
) -> anyhow::Result<u64> {
    let drained = drain(
        pool,
        tokio::time::Instant::now() + DRAIN_BUDGET,
        &mut cursor.drain_chunk,
    )
    .await;
    if let Ok(false) = drained {
        tracing::warn!(
            chunk = cursor.drain_chunk,
            "community ranking journal not emptied within the pass; the next pass goes on"
        );
    }
    let credited = credit(pool, now, cursor).await?;
    match drained {
        Err(error) => Err(error.context(format!(
            "community ranking drain failed; the pass still credited {credited}"
        ))),
        Ok(_) => Ok(credited),
    }
}

pub fn spawn_jobs(state: &Arc<super::State>, jobs: &crate::jobs::Jobs) {
    spawn_ranking(&state.pool, jobs);
}

fn spawn_ranking(pool: &PgPool, jobs: &crate::jobs::Jobs) {
    use crate::jobs::PeriodicCfg;
    use tokio::sync::Mutex;

    jobs.spawn_leased_group("community-ranking-maintenance", |group| {
        // Resume a fresh cursor on every lease acquisition.
        // Receipt and journal rows are the durable source after a takeover.
        let scanner = Arc::new(Mutex::new((None, EndedScan::default())));
        let events = pool.clone();
        group.register(
            "community-ranking-events",
            PeriodicCfg::every(Duration::from_secs(60)),
            move |ctx| {
                let (pool, scanner) = (events.clone(), scanner.clone());
                async move {
                    let mut state = scanner.lock().await;
                    let (owner, cursor) = &mut *state;
                    let acquisition = ctx.lease().map(|lease| lease.acquisition());
                    if *owner != acquisition {
                        *owner = acquisition;
                        *cursor = EndedScan::default();
                    }
                    let count = ctx
                        .interruptible(scan_ended(&pool, Utc::now().naive_utc(), cursor))
                        .await?
                        .context("community ranking event scan failed")?;
                    ctx.progress(format!("{count} local event occurrences ended"));
                    Ok(())
                }
            },
        );

        // Score retries and their daily deadline belong to the score lease.
        // Reacquiring the event lease alone leaves them intact.
        let schedule = Arc::new(Mutex::new(RankingSchedule::default()));
        let scores = pool.clone();
        group.register(
            "community-ranking",
            PeriodicCfg::every(Duration::from_secs(3_600)),
            move |ctx| {
                let (pool, schedule) = (scores.clone(), schedule.clone());
                async move {
                    let mut schedule = schedule.lock().await;
                    let count = ctx
                        .interruptible(schedule.run(&pool, Utc::now().naive_utc(), ctx.fence()))
                        .await?
                        .context("community ranking calculation failed")?;
                    if count > 0 {
                        tracing::info!(count, "community scores calculated");
                    }
                    Ok(())
                }
            },
        );
    });
}

#[cfg(test)]
pub(crate) static ENDED_SCAN_TESTS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[cfg(test)]
#[path = "ranking_scan_tests.rs"]
mod scan_tests;
