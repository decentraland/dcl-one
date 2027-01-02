//! Materialize bounded, finite event recurrence rules. Keeping the accepted
//! dates makes read-time occurrence selection independent of a rollover job.
//! The RFC 5545 engine applies weekday/month masks and calendar positions.
//! Upstream (`Event/utils.ts:138-233`, `toRRule`/`futureRecurrentDates`)
//! kept only the next `MAX_EVENT_RECURRENT` dates and re-rolled them from a
//! cron; this node stores a series of at most [`MAX_OCCURRENCES`], anchored
//! on the future when the rule is longer, and the reads project upstream's
//! ten (`events::MAX_EVENT_RECURRENT`). `count` and `until` may coexist as
//! upstream accepted them (`toRRule`, `:152-166`): the series stops at
//! whichever comes first. A rule bounded by `until` can outlive the stored
//! window, and an imported or adopted series holds only the dates its source
//! had expanded. The shared expiry dispatcher calls [`run_once`] to extend such
//! a local series before its stored dates run out (upstream's
//! `updateNextStartAt` cron, `cron.ts:23-48`).

use std::collections::BTreeSet;

use crate::shared::postgres::write_connection_unavailable;
use chrono::{DateTime, Duration, Timelike, Utc};
use serde_json::{Map, Value, json};
use sqlx::{Connection, PgConnection, PgPool};

use super::json_date;
use super::moderation::{finish_at_of, parse_rfc3339};
use crate::shared::errors::ApiError;

const MAX_OCCURRENCES: u16 = 1_000;
/// Ended occurrences a re-anchored window keeps, for the metrics job.
const ENDED_OCCURRENCE_GRACE_HOURS: i64 = 24;

/// `MAX_RECURRENT_PAST_ITERATIONS` (`Event/types.ts:110`).
pub(super) const MAX_RECURRENT_PAST_ITERATIONS: f64 = 50_000.0;
/// `createEvent.ts:121`, `updateEvent.ts:285`.
pub(super) const TOO_MANY_PAST_ITERATIONS_MESSAGE: &str = "Recurrence rule expands to too many past occurrences from the start date; choose a later start date or a coarser frequency";

/// `FREQUENCY_PERIOD_MS` (`Event/types.ts:115-123`), the allowed input
/// frequencies only (`AllowedInputFrequencies`, `:27-33`).
fn period_ms(frequency: &str) -> Option<f64> {
    Some(match frequency {
        "HOURLY" => 60.0 * 60.0 * 1_000.0,
        "DAILY" => 24.0 * 60.0 * 60.0 * 1_000.0,
        "WEEKLY" => 7.0 * 24.0 * 60.0 * 60.0 * 1_000.0,
        "MONTHLY" => 30.0 * 24.0 * 60.0 * 60.0 * 1_000.0,
        "YEARLY" => 365.0 * 24.0 * 60.0 * 60.0 * 1_000.0,
        _ => return None,
    })
}

fn number(raw: &Map<String, Value>, key: &str) -> Option<i64> {
    raw.get(key).and_then(Value::as_i64)
}

/// `estimateRecurrentPastIterations` (`Event/utils.ts:256-292`): the upper
/// bound of the past steps an expansion from `start_at` to `now` walks;
/// `0` when the rule would not iterate.
pub(super) fn estimate_past_iterations(raw: &Map<String, Value>, now: DateTime<Utc>) -> f64 {
    let recurrent = raw
        .get("recurrent")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let Some(frequency) = raw.get("recurrent_frequency").and_then(Value::as_str) else {
        return 0.0;
    };
    let count = number(raw, "recurrent_count").filter(|c| *c != 0);
    let until = raw
        .get("recurrent_until")
        .and_then(Value::as_str)
        .and_then(parse_rfc3339);
    if !recurrent || (count.is_none() && until.is_none()) {
        return 0.0;
    }
    let Some(start) = raw
        .get("start_at")
        .and_then(Value::as_str)
        .and_then(parse_rfc3339)
    else {
        return 0.0;
    };
    let Some(period) = period_ms(frequency) else {
        return 0.0;
    };
    let interval = number(raw, "recurrent_interval")
        .filter(|i| *i != 0)
        .unwrap_or(1);
    let interval = crate::casts::i64_f64(interval);
    let bound = match until {
        Some(until) => now.min(until),
        None => now,
    };
    let span = crate::casts::i64_f64((bound.timestamp_millis() - start.timestamp_millis()).max(0));
    let by_time = span / (period * interval);
    let by_count = count.map(crate::casts::i64_f64).unwrap_or(f64::INFINITY);
    by_time.min(by_count)
}

pub(super) fn recompute(raw: &mut Map<String, Value>, now: DateTime<Utc>) -> Result<(), ApiError> {
    let start = raw
        .get("start_at")
        .and_then(Value::as_str)
        .and_then(parse_rfc3339)
        .ok_or_else(|| ApiError::bad_request("invalid start_at"))?;
    let duration = number(raw, "duration").unwrap_or(0);
    if duration < 0 {
        return Err(ApiError::bad_request("duration must be positive"));
    }
    let frequency = raw.get("recurrent_frequency").and_then(Value::as_str);
    if frequency.is_some_and(|f| !matches!(f, "YEARLY" | "MONTHLY" | "WEEKLY" | "DAILY" | "HOURLY"))
    {
        return Err(ApiError::bad_request("unsupported recurrent_frequency"));
    }
    let interval = number(raw, "recurrent_interval").unwrap_or(1);
    let count = number(raw, "recurrent_count").filter(|c| *c != 0);
    let until = match raw.get("recurrent_until").and_then(Value::as_str) {
        Some(until) => Some(
            parse_rfc3339(until).ok_or_else(|| ApiError::bad_request("invalid recurrent_until"))?,
        ),
        None => None,
    };
    if !(1..=1000).contains(&interval) || count.is_some_and(|c| !(1..=1000).contains(&c)) {
        return Err(ApiError::bad_request(
            "recurrence interval/count out of range",
        ));
    }
    let weekdays = number(raw, "recurrent_weekday_mask").unwrap_or(0);
    let months = number(raw, "recurrent_month_mask").unwrap_or(0);
    if !(0..=127).contains(&weekdays) || !(0..=4095).contains(&months) {
        return Err(ApiError::bad_request("recurrence mask out of range"));
    }
    let recurrent = raw
        .get("recurrent")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        && frequency.is_some()
        && (count.is_some() || until.is_some());
    let mut dates = vec![start];
    // `futureRecurrentDates` (`utils.ts:204-211`): a rule that already ended
    // expands to nothing and the series falls back to the start. An occurrence
    // that starts by `until` can still be under way after it.
    let ended = until.is_some_and(|until| {
        until < start || finish_at_of(until, duration).is_some_and(|finish| finish < now)
    });
    if recurrent && !ended {
        let mut rule = format!(
            "DTSTART:{}\nRRULE:FREQ={};INTERVAL={interval}",
            start.format("%Y%m%dT%H%M%SZ"),
            frequency.unwrap_or("DAILY")
        );
        // `until` bounds the rule; a `count` beside it truncates the result
        // below (RFC 5545 forbids both in one RRULE; rrule.js took both).
        match (count, until) {
            (_, Some(until)) => {
                rule.push_str(&format!(";UNTIL={}", until.format("%Y%m%dT%H%M%SZ")))
            }
            (Some(count), None) => rule.push_str(&format!(";COUNT={count}")),
            (None, None) => {}
        }
        if weekdays != 0 {
            let days = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"]
                .iter()
                .enumerate()
                .filter_map(|(i, day)| (weekdays & (1 << i) != 0).then_some(*day))
                .collect::<Vec<_>>();
            rule.push_str(&format!(";BYDAY={}", days.join(",")));
        }
        if months != 0 {
            let selected = (0..12)
                .filter(|i| months & (1 << i) != 0)
                .map(|i| (i + 1).to_string())
                .collect::<Vec<_>>();
            rule.push_str(&format!(";BYMONTH={}", selected.join(",")));
        }
        for (field, parameter, max) in [
            ("recurrent_setpos", "BYSETPOS", 366),
            ("recurrent_monthday", "BYMONTHDAY", 31),
        ] {
            if let Some(value) = number(raw, field).filter(|v| *v != 0) {
                if !(-max..=max).contains(&value) {
                    return Err(ApiError::bad_request("recurrence position out of range"));
                }
                rule.push_str(&format!(";{parameter}={value}"));
            }
        }
        let set = rule
            .parse::<rrule::RRuleSet>()
            .map_err(|_| ApiError::bad_request("invalid recurrence rule"))?;
        let budget = count
            .map(|c| u16::try_from(c).map_or(MAX_OCCURRENCES, |c| c.min(MAX_OCCURRENCES)))
            .unwrap_or(MAX_OCCURRENCES);
        let mut result = set.clone().all(budget);
        if result.limited && count.is_none() {
            // Longer than the stored window: keep the occurrences from now on
            // (`futureRecurrentDates` kept only future ones) so the series
            // does not end before it reaches the present. An occurrence under
            // way (started less than `duration` ago) stays in the series, and
            // so do the occurrences of the last day: the reads project only
            // the unfinished ones, and the community metrics job
            // (`social/notifications/event_ended.rs`) still finds an
            // occurrence that ended since its last pass.
            let anchor = now
                - Duration::milliseconds(duration)
                - Duration::hours(ENDED_OCCURRENCE_GRACE_HOURS);
            // A new schedule usually starts in the future. An after-filter
            // cannot discard any dates in this case, so avoid a second
            // expansion. Compare before restoring fractional seconds.
            if result
                .dates
                .first()
                .is_some_and(|first| first.with_timezone(&Utc) < anchor)
            {
                let future = set.after(anchor.with_timezone(&rrule::Tz::UTC)).all(budget);
                if !future.dates.is_empty() {
                    result = future;
                }
            }
        }
        if !result.dates.is_empty() {
            dates = result
                .dates
                .into_iter()
                .map(|d| {
                    d.with_timezone(&Utc) + Duration::nanoseconds(i64::from(start.nanosecond()))
                })
                .collect();
        }
    }
    let finish = finish_at_of(*dates.last().unwrap_or(&start), duration)
        .ok_or_else(|| ApiError::bad_request("event finish out of range"))?;
    let next = dates
        .iter()
        .find(|d| finish_at_of(**d, duration).is_some_and(|f| f > now))
        .copied()
        .unwrap_or_else(|| *dates.last().unwrap_or(&start));
    raw.insert("recurrent".into(), json!(recurrent));
    // Stored as upstream's rows serialised (`Date#toJSON`, `.000Z`): the
    // form the mirror holds and the federation feed passes on.
    raw.insert(
        "recurrent_dates".into(),
        json!(dates.iter().map(json_date::wire).collect::<Vec<_>>()),
    );
    raw.insert("finish_at".into(), json!(json_date::wire(&finish)));
    raw.insert("next_start_at".into(), json!(json_date::wire(&next)));
    raw.insert(
        "next_finish_at".into(),
        json!(finish_at_of(next, duration).as_ref().map(json_date::wire)),
    );
    Ok(())
}

/// A stored window that ends within this many days is expanded again.
const REROLL_HORIZON_DAYS: i64 = 7;
/// Rows one pass expands at most; the next pass takes the rest.
const REROLL_BATCH: i64 = 500;
/// A series is looked at again this long after its last check. A complete one
/// has nothing to add, and a failed one gets its next try.
const RECHECK_HOURS: i64 = 24;
/// A rule bounded by `count` alone names no end date. Its series is looked at
/// until this long after its last stored date.
const COUNTED_SERIES_DAYS: i64 = 30;

/// Extends the local series whose stored dates end within
/// [`REROLL_HORIZON_DAYS`] and before their rule does: a rule longer than
/// [`MAX_OCCURRENCES`], or an imported series that came with fewer dates. A
/// rule whose `until` passed has nothing left to expand
/// (`getRecurrentFinishedEvents` reads live series only), and a mirrored row
/// is the mirror's to refresh. A rule that would walk more than
/// [`MAX_RECURRENT_PAST_ITERATIONS`] steps from `start_at` to the present is
/// left as stored (`cron.ts:27-38`). Answers the number of rows changed.
pub(crate) async fn run_once(pool: &PgPool, now: DateTime<Utc>) -> anyhow::Result<usize> {
    let mut changed = 0;
    let mut failed = 0;
    for id in due_series(pool, now).await? {
        // SQLx queues rollback on the connection when a transaction drops.
        // Keep the failure stamp on that same connection so SKIP LOCKED
        // cannot race our own failed write from a second session.
        let mut connection = pool.acquire().await?;
        match reroll(&mut connection, &id, now).await {
            Ok(true) => changed += 1,
            Ok(false) => {}
            Err(error) if write_connection_unavailable(&error) => return Err(error.into()),
            Err(error) => {
                failed += 1;
                tracing::warn!(%id, %error, "could not expand recurring event");
                // The failing write rolled back its check time. Rotate this series
                // independently so later pages can advance across restarts.
                if let Err(stamp_error) = sqlx::query(
                    "UPDATE explore.event SET recurrence_checked_at=$2::timestamptz AT TIME ZONE 'UTC' WHERE id IN \
                     (SELECT id FROM explore.event WHERE id=$1 AND origin='local' FOR UPDATE SKIP LOCKED)",
                )
                .bind(&id)
                .bind(now)
                .execute(&mut *connection)
                .await
                {
                    if write_connection_unavailable(&stamp_error) {
                        return Err(stamp_error.into());
                    }
                    tracing::warn!(%id, %stamp_error, "could not record recurrence attempt");
                }
            }
        }
    }
    anyhow::ensure!(
        failed == 0,
        "{failed} recurrence expansion(s) failed, {changed} updated"
    );
    Ok(changed)
}

/// Due series with an untouched or oldest check first. The finish time and ID
/// order ties so a full page rotates through currently eligible series. A
/// series checked in the last [`RECHECK_HOURS`] is not due: whether a short one
/// is complete shows only when its rule is expanded. `until` bounds the starts
/// of a series, so it is compared with the stored starts, not with their end.
fn due_series_sql() -> String {
    let until = format!(
        "{}(raw->>'recurrent_until')",
        crate::schema_functions::UTC_TIMESTAMP.name
    );
    let count = "CASE WHEN jsonb_typeof(raw->'recurrent_count') = 'number' \
                 THEN NULLIF((raw->>'recurrent_count')::float8, 0) END";
    // Exclude busy rows before counting against the limit. This statement
    // releases its locks before expansion. An editor can still win afterward,
    // so reroll independently locks and re-reads each selected event.
    // event_window_expiry_idx leads with `until`, so ended series are not read.
    format!(
        "SELECT id FROM explore.event \
         WHERE origin = 'local' AND recurrent AND NOT rejected AND NOT deleted \
           AND finish_at < $1::timestamptz AT TIME ZONE 'UTC' \
           AND (({until} > $3::timestamptz AT TIME ZONE 'UTC' AND {until} > ALL (recurrence_dates)) \
             OR ({until} IS NULL AND {count} IS NOT NULL AND finish_at > $4::timestamptz AT TIME ZONE 'UTC')) \
           AND ({count} IS NULL OR cardinality(recurrence_dates) < {count}) \
           AND (recurrence_checked_at IS NULL OR recurrence_checked_at < $5::timestamptz AT TIME ZONE 'UTC') \
         ORDER BY recurrence_checked_at NULLS FIRST, finish_at, id LIMIT $2 FOR UPDATE SKIP LOCKED"
    )
}

async fn due_series(pool: &PgPool, now: DateTime<Utc>) -> anyhow::Result<Vec<String>> {
    Ok(sqlx::query_scalar(sqlx::AssertSqlSafe(due_series_sql()))
        .bind(now + Duration::days(REROLL_HORIZON_DAYS))
        .bind(REROLL_BATCH)
        .bind(now)
        .bind(now - Duration::days(COUNTED_SERIES_DAYS))
        .bind(now - Duration::hours(RECHECK_HOURS))
        .fetch_all(pool)
        .await?)
}

fn stored_dates(raw: &Map<String, Value>) -> BTreeSet<DateTime<Utc>> {
    let dates = raw.get("recurrent_dates").and_then(Value::as_array);
    dates
        .into_iter()
        .flatten()
        .filter_map(|date| date.as_str().and_then(parse_rfc3339))
        .collect()
}

/// Expands the rule again and answers whether it goes past the stored dates.
/// An occurrence that ended without being stored stays out: the community
/// counts take each stored date in the past for an event that was held.
fn extend(raw: &mut Map<String, Value>, now: DateTime<Utc>) -> Result<bool, ApiError> {
    let stored = stored_dates(raw);
    recompute(raw, now)?;
    let duration = number(raw, "duration").unwrap_or(0);
    let mut dates = stored_dates(raw);
    dates.retain(|date| {
        stored.contains(date) || finish_at_of(*date, duration).is_some_and(|f| f > now)
    });
    raw.insert(
        "recurrent_dates".into(),
        json!(dates.iter().map(json_date::wire).collect::<Vec<_>>()),
    );
    Ok(dates.last() > stored.last())
}

/// Expands one series again under its row lock: the row is read afresh and
/// held until the write commits, so a moderation write (approve, reject,
/// delete: `raw` changes, the series does not) lands before or after this
/// one, never under it, and a row rejected or deleted since the batch was
/// read is left alone. Answers whether the row changed.
async fn reroll(connection: &mut PgConnection, id: &str, now: DateTime<Utc>) -> sqlx::Result<bool> {
    let mut tx = connection.begin().await?;
    let raw: Option<Value> = sqlx::query_scalar(
        "SELECT raw FROM explore.event \
         WHERE id = $1 AND origin = 'local' AND NOT rejected AND NOT deleted FOR UPDATE SKIP LOCKED",
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(Value::Object(mut raw)) = raw else {
        return Ok(false);
    };
    let changed = if estimate_past_iterations(&raw, now) > MAX_RECURRENT_PAST_ITERATIONS {
        tracing::warn!(event = %id, "recurrence rule walks too many past steps; series kept as stored");
        false
    } else {
        extend(&mut raw, now).unwrap_or_else(|_| {
            tracing::warn!(event = %id, "stored recurrence rule does not expand; series kept as stored");
            false
        })
    };
    if !changed {
        // Rotate the skipped row behind untouched series, including after a restart.
        sqlx::query("UPDATE explore.event SET recurrence_checked_at=$2::timestamptz AT TIME ZONE 'UTC' WHERE id=$1")
            .bind(id).bind(now).execute(&mut *tx).await?;
        tx.commit().await?;
        return Ok(false);
    }
    let text = |key: &str| raw.get(key).and_then(Value::as_str).map(str::to_owned);
    let (finish_at, next_start_at, next_finish_at) = (
        text("finish_at"),
        text("next_start_at"),
        text("next_finish_at"),
    );
    sqlx::query(
        "UPDATE explore.event SET recurrence_checked_at=$6::timestamptz AT TIME ZONE 'UTC', raw = $2, finish_at = $3::timestamptz AT TIME ZONE 'UTC', \
             next_start_at = $4::timestamptz AT TIME ZONE 'UTC', next_finish_at = $5::timestamptz AT TIME ZONE 'UTC' \
         WHERE id = $1",
    )
    .bind(id)
    .bind(Value::Object(raw))
    .bind(finish_at)
    .bind(next_start_at)
    .bind(next_finish_at)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(true)
}

/// The shared expiry dispatcher handles only series whose stored dates can run out.
/// Keep the existing lease during rolling upgrades with older API replicas.
pub(crate) fn spawn(pool: PgPool, jobs: &crate::jobs::Jobs) {
    let cfg = crate::jobs::PeriodicCfg::every(std::time::Duration::from_secs(3600))
        .with_jitter(std::time::Duration::from_secs(30))
        .with_error_backoff(std::time::Duration::from_secs(3600));
    jobs.register_expiry("explore-event-recurrence", cfg, move |_ctx| {
        let pool = pool.clone();
        async move {
            run_once(&pool, Utc::now()).await?;
            Ok(())
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event() -> Map<String, Value> {
        json!({"start_at":"2099-06-01T18:00:00.123Z", "duration":3600000, "recurrent":true, "recurrent_frequency":"WEEKLY", "recurrent_count":3})
            .as_object().unwrap().clone()
    }

    #[test]
    fn weekly_series_preserves_future_occurrences_and_precision() {
        let mut raw = event();
        recompute(&mut raw, parse_rfc3339("2099-06-02T00:00:00Z").unwrap()).unwrap();
        let dates = raw["recurrent_dates"].as_array().unwrap();
        assert_eq!(dates.len(), 3);
        assert_eq!(dates[1], "2099-06-08T18:00:00.123Z");
        assert_eq!(raw["next_start_at"], dates[1]);
        assert_eq!(raw["finish_at"], "2099-06-15T19:00:00.123Z");
    }

    /// The re-anchored window keeps the last day of ended occurrences: the
    /// reads project only the unfinished ones, and the community metrics job
    /// still finds an occurrence that ended since its last pass.
    #[test]
    fn re_anchoring_keeps_the_last_day_of_ended_occurrences() {
        let mut raw = hourly_year();
        recompute(&mut raw, parse_rfc3339("2099-07-10T12:30:00Z").unwrap()).unwrap();
        let dates = raw["recurrent_dates"].as_array().unwrap();
        assert_eq!(dates.len(), usize::from(MAX_OCCURRENCES));
        assert_eq!(dates[0], "2099-07-09T12:00:00.000Z");
        assert_eq!(raw["next_start_at"], "2099-07-10T12:00:00.000Z");
    }

    #[test]
    fn monthly_last_weekday_and_month_masks_use_calendar_rules() {
        let mut raw = event();
        raw.extend(json!({"recurrent_frequency":"MONTHLY", "recurrent_weekday_mask":62, "recurrent_setpos":-1, "recurrent_month_mask":160}).as_object().unwrap().clone());
        recompute(&mut raw, Utc::now()).unwrap();
        assert_eq!(raw["recurrent_dates"][0], "2099-06-30T18:00:00.123Z");
        assert_eq!(raw["recurrent_dates"][1], "2099-08-31T18:00:00.123Z");
    }

    /// `toRRule` (`Event/utils.ts:152-166`) passes both `until` and `count`;
    /// the series stops at whichever comes first. Fixture
    /// `events.create.recurrent_success_dates_capped` keeps `count`.
    #[test]
    fn count_and_until_coexist_and_the_earlier_bound_wins() {
        let mut raw = event();
        raw.insert("recurrent_until".into(), json!("2099-06-10T18:00:00Z"));
        recompute(&mut raw, Utc::now()).unwrap();
        assert_eq!(raw["recurrent_dates"].as_array().unwrap().len(), 2);
        raw.insert("recurrent_until".into(), json!("2199-06-10T18:00:00Z"));
        recompute(&mut raw, Utc::now()).unwrap();
        assert_eq!(raw["recurrent_dates"].as_array().unwrap().len(), 3);
    }

    /// The last occurrence starts before `until` and ends after it. The series
    /// is whole until then, and falls back to its start once it is over.
    #[test]
    fn a_series_is_whole_while_its_last_occurrence_is_live() {
        let nightly = json!({"start_at":"2099-12-21T23:00:00Z", "duration":7200000, "recurrent":true, "recurrent_frequency":"DAILY", "recurrent_until":"2099-12-28T23:59:59Z"});
        let at = |now: &str| {
            let mut raw = nightly.as_object().unwrap().clone();
            recompute(&mut raw, parse_rfc3339(now).unwrap()).unwrap();
            raw
        };
        let before = at("2099-12-28T23:50:00Z");
        assert_eq!(before["recurrent_dates"].as_array().unwrap().len(), 8);
        assert_eq!(before["next_start_at"], "2099-12-28T23:00:00.000Z");
        assert_eq!(before["finish_at"], "2099-12-29T01:00:00.000Z");
        assert_eq!(at("2099-12-29T00:10:00Z"), before);
        let over = at("2099-12-30T00:00:00Z");
        assert_eq!(over["recurrent_dates"], json!(["2099-12-21T23:00:00.000Z"]));
    }

    #[test]
    fn invalid_frequencies_are_rejected_and_long_rules_are_bounded() {
        let mut raw = event();
        raw.insert("recurrent_frequency".into(), json!("SECONDLY"));
        assert!(recompute(&mut raw, Utc::now()).is_err());
        raw.insert("recurrent_frequency".into(), json!("HOURLY"));
        raw.remove("recurrent_count");
        raw.insert("recurrent_until".into(), json!("2199-06-01T18:00:00Z"));
        recompute(&mut raw, Utc::now()).unwrap();
        assert_eq!(raw["recurrent_dates"].as_array().unwrap().len(), 1000);
    }

    /// A rule longer than the stored window is anchored on the present once
    /// its start is behind us, so the stored series still reaches the future.
    #[test]
    fn a_long_series_from_the_past_keeps_its_future_occurrences() {
        let mut raw = json!({"start_at":"2020-01-01T18:00:00Z", "duration":3600000, "recurrent":true, "recurrent_frequency":"DAILY", "recurrent_until":"2040-01-01T18:00:00Z"})
            .as_object().unwrap().clone();
        let now = parse_rfc3339("2030-06-01T00:00:00Z").unwrap();
        recompute(&mut raw, now).unwrap();
        let dates = raw["recurrent_dates"].as_array().unwrap();
        assert_eq!(dates.len(), 1000);
        assert_eq!(dates[0], "2030-05-31T18:00:00.000Z", "the last day kept");
        assert_eq!(raw["next_start_at"], dates[1]);
        let steps = estimate_past_iterations(&raw, now);
        assert!(
            (3790.0..3810.0).contains(&steps),
            "about ten and a half years of daily steps: {steps}"
        );
    }

    fn hourly_year() -> Map<String, Value> {
        json!({"start_at":"2099-06-01T18:00:00Z", "duration":3600000, "recurrent":true, "recurrent_frequency":"HOURLY", "recurrent_until":"2100-06-01T18:00:00Z"})
            .as_object().unwrap().clone()
    }

    /// An hourly rule over one year has 8761 occurrences. Written ahead of its
    /// start the series holds the first `MAX_OCCURRENCES`; expanded again from
    /// inside the rule it holds the next ones from the present, the occurrence
    /// under way included, and near the end the remaining ones.
    #[test]
    fn an_hourly_year_long_rule_is_stored_from_the_present_on() {
        let mut raw = hourly_year();
        recompute(&mut raw, parse_rfc3339("2099-01-01T00:00:00Z").unwrap()).unwrap();
        let dates = raw["recurrent_dates"].as_array().unwrap();
        assert_eq!(dates.len(), 1000);
        assert_eq!(dates[0], "2099-06-01T18:00:00.000Z");
        assert_eq!(raw["finish_at"], "2099-07-13T10:00:00.000Z");
        recompute(&mut raw, parse_rfc3339("2099-08-01T18:30:00Z").unwrap()).unwrap();
        let dates = raw["recurrent_dates"].as_array().unwrap();
        assert_eq!(dates.len(), 1000);
        assert_eq!(dates[0], "2099-07-31T18:00:00.000Z", "the last day kept");
        assert_eq!(raw["next_start_at"], "2099-08-01T18:00:00.000Z");
        assert_eq!(raw["next_finish_at"], "2099-08-01T19:00:00.000Z");
        assert_eq!(raw["finish_at"], "2099-09-11T10:00:00.000Z");
        recompute(&mut raw, parse_rfc3339("2100-05-31T00:00:00Z").unwrap()).unwrap();
        let dates = raw["recurrent_dates"].as_array().unwrap();
        assert!((67..=68).contains(&dates.len()), "{}", dates.len());
        assert_eq!(dates.last().unwrap(), "2100-06-01T18:00:00.000Z");
        assert_eq!(raw["finish_at"], "2100-06-01T19:00:00.000Z");
    }

    async fn insert(pool: &PgPool, id: &str, origin: &str, raw: &Map<String, Value>) {
        let text = |key: &str| raw.get(key).and_then(Value::as_str).map(str::to_owned);
        sqlx::query(
            "INSERT INTO explore.event (id, name, start_at, finish_at, next_start_at, next_finish_at, duration_ms, recurrent, approved, raw, origin) \
             VALUES ($1, 'series', $2::timestamptz AT TIME ZONE 'UTC', $3::timestamptz AT TIME ZONE 'UTC', $4::timestamptz AT TIME ZONE 'UTC', \
                     $5::timestamptz AT TIME ZONE 'UTC', $6, $7, true, $8, $9)",
        )
        .bind(id)
        .bind(text("start_at"))
        .bind(text("finish_at"))
        .bind(text("next_start_at"))
        .bind(text("next_finish_at"))
        .bind(number(raw, "duration"))
        .bind(raw.get("recurrent").and_then(Value::as_bool).unwrap_or(false))
        .bind(Value::Object(raw.clone()))
        .bind(origin)
        .execute(pool)
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn window_extension_uses_the_shared_dispatcher() {
        let pool = sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://localhost/unused")
            .unwrap();
        let jobs = crate::jobs::Jobs::new();
        spawn(pool, &jobs);
        assert_eq!(jobs.expiry_names(), ["explore-event-recurrence"]);
        assert!(jobs.report().is_empty());
    }

    /// The pass finds its candidates by the end of their rule, so the series
    /// that ended cost it nothing.
    #[tokio::test]
    async fn the_pass_reads_no_ended_series() {
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
            return;
        };
        let raw = imported(json!({"recurrent_until":"2099-06-30T00:00:00Z"}));
        insert(&pool, "0", "local", &raw).await;
        sqlx::raw_sql(
            "INSERT INTO explore.event (id, name, origin, recurrent, finish_at, raw)
             SELECT n::text, name, origin, recurrent, finish_at, raw
             FROM explore.event CROSS JOIN generate_series(1, 1000) n;
             ANALYZE explore.event",
        )
        .execute(&pool)
        .await
        .unwrap();
        let now = parse_rfc3339("2099-07-10T12:30:00Z").unwrap();
        let sql = sqlx::AssertSqlSafe(format!("EXPLAIN {}", due_series_sql()));
        let plan: Vec<String> = sqlx::query_scalar(sql)
            .bind(now + Duration::days(REROLL_HORIZON_DAYS))
            .bind(REROLL_BATCH)
            .bind(now)
            .bind(now - Duration::days(COUNTED_SERIES_DAYS))
            .bind(now - Duration::hours(RECHECK_HOURS))
            .fetch_all(&pool)
            .await
            .unwrap();
        let plan = plan.join("\n");
        let scans = plan.matches("Index Scan on event_window_expiry_idx");
        assert_eq!(scans.count(), 2, "by `until`, and without one: {plan}");
        assert!(!plan.contains("Seq Scan"), "{plan}");
    }

    /// Run with --ignored --nocapture against a disposable database. The write samples
    /// include PostgreSQL's generated columns and triggers, but exclude HTTP.
    #[tokio::test]
    #[ignore = "prints measurements; run with --ignored --nocapture"]
    async fn measure_schedule_materialization() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let now = parse_rfc3339("2099-01-01T00:00:00Z").unwrap();
        let mut counted = event();
        counted.insert("recurrent_count".into(), json!(1000));
        for (name, mut raw, expected) in [
            ("weekly", event(), 3),
            ("weekly-count", counted, 1000),
            ("hourly-year", hourly_year(), 1000),
        ] {
            let mut compute = Vec::new();
            let mut write = Vec::new();
            let mut edit = Vec::new();
            for i in 0..=20 {
                let started = std::time::Instant::now();
                recompute(&mut raw, now).unwrap();
                let elapsed = started.elapsed();
                assert_eq!(raw["recurrent_dates"].as_array().unwrap().len(), expected);
                let id = format!("{name}-{i}");
                let started = std::time::Instant::now();
                insert(&pool, &id, "local", &raw).await;
                let inserted = started.elapsed();
                let mut edited = raw.clone();
                edited.insert("start_at".into(), json!("2099-06-02T18:00:00Z"));
                recompute(&mut edited, now).unwrap();
                assert_ne!(edited["recurrent_dates"], raw["recurrent_dates"]);
                let started = std::time::Instant::now();
                let result = sqlx::query(
                    "UPDATE explore.event SET raw=$2,
                    start_at=($2::jsonb->>'start_at')::timestamptz AT TIME ZONE 'UTC',
                    finish_at=($2::jsonb->>'finish_at')::timestamptz AT TIME ZONE 'UTC',
                    next_start_at=($2::jsonb->>'next_start_at')::timestamptz AT TIME ZONE 'UTC',
                    next_finish_at=($2::jsonb->>'next_finish_at')::timestamptz AT TIME ZONE 'UTC'
                    WHERE id=$1",
                )
                .bind(&id)
                .bind(Value::Object(edited))
                .execute(&pool)
                .await
                .unwrap();
                assert_eq!(result.rows_affected(), 1);
                if i != 0 {
                    compute.push(elapsed);
                    write.push(inserted);
                    edit.push(started.elapsed());
                }
            }
            compute.sort_unstable();
            write.sort_unstable();
            edit.sort_unstable();
            eprintln!(
                "{name} {expected} dates, 20 samples, expansion p50/p95 {:?}/{:?}, insert p50/p95 {:?}/{:?}, update p50/p95 {:?}/{:?}",
                compute[9], compute[18], write[9], write[18], edit[9], edit[18]
            );
        }
    }

    async fn stored(pool: &PgPool, id: &str) -> (String, String, String) {
        sqlx::query_as(
            "SELECT raw->'recurrent_dates'->>0, next_start_at::text, finish_at::text FROM explore.event WHERE id = $1",
        )
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap()
    }
    /// The pass expands a local series whose window ends within the horizon;
    /// a mirrored row, a counted rule with all its dates, a series that already
    /// reaches its `until` and one whose `until` passed stay as stored, and a
    /// second pass changes nothing.
    #[tokio::test]
    async fn run_once_expands_the_truncated_local_series_again() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let written = parse_rfc3339("2099-01-01T00:00:00Z").unwrap();
        let run = uuid::Uuid::new_v4().simple().to_string();
        let id = |name: &str| format!("recurrence-{run}-{name}");
        let mut long = hourly_year();
        recompute(&mut long, written).unwrap();
        insert(&pool, &id("local"), "local", &long).await;
        insert(&pool, &id("mirrored"), "upstream", &long).await;
        let mut counted = event();
        recompute(&mut counted, written).unwrap();
        insert(&pool, &id("counted"), "local", &counted).await;
        let mut short = json!({"start_at":"2099-06-01T18:00:00Z", "duration":3600000, "recurrent":true, "recurrent_frequency":"DAILY", "recurrent_until":"2099-06-11T18:00:00Z"})
            .as_object().unwrap().clone();
        recompute(&mut short, written).unwrap();
        assert_eq!(short["recurrent_dates"].as_array().unwrap().len(), 11);
        insert(&pool, &id("short"), "local", &short).await;
        // Ended a month before `now`: `until` passed, nothing is left to expand.
        let mut ended = json!({"start_at":"2099-06-01T18:00:00Z", "duration":3600000, "recurrent":true, "recurrent_frequency":"DAILY", "recurrent_until":"2099-06-11T23:59:00Z"})
            .as_object().unwrap().clone();
        recompute(&mut ended, written).unwrap();
        assert_eq!(ended["recurrent_dates"].as_array().unwrap().len(), 11);
        insert(&pool, &id("ended"), "local", &ended).await;
        let mut count_until = event();
        count_until.insert("recurrent_until".into(), json!("2199-06-10T18:00:00Z"));
        recompute(&mut count_until, written).unwrap();
        insert(&pool, &id("count_until"), "local", &count_until).await;
        // Complete: the last occurrence (Jul 13) ends within the horizon and
        // before `until` (Jul 19), but the seven stored dates are the whole
        // series, so there is nothing to expand on any pass.
        let mut complete = json!({"start_at":"2099-06-01T18:00:00Z", "duration":3600000, "recurrent":true, "recurrent_frequency":"WEEKLY", "recurrent_until":"2099-07-19T18:00:00Z"})
            .as_object().unwrap().clone();
        recompute(&mut complete, written).unwrap();
        assert_eq!(complete["recurrent_dates"].as_array().unwrap().len(), 7);
        insert(&pool, &id("complete"), "local", &complete).await;

        let now = parse_rfc3339("2099-07-10T12:30:00Z").unwrap();
        let due: Vec<String> = due_series(&pool, now)
            .await
            .unwrap()
            .into_iter()
            .filter(|i| i.contains(&run))
            .collect();
        assert_eq!(
            due,
            vec![id("local"), id("complete")],
            "the truncated local series, and one whose `until` is still ahead"
        );
        assert_eq!(run_once(&pool, now).await.unwrap(), 1);
        assert_eq!(
            stored(&pool, &id("local")).await,
            (
                "2099-07-09T12:00:00.000Z".to_string(),
                "2099-07-10 12:00:00".to_string(),
                "2099-08-20 04:00:00".to_string()
            )
        );
        assert_eq!(
            run_once(&pool, now).await.unwrap(),
            0,
            "a second pass changes nothing"
        );
        let kept: i32 = sqlx::query_scalar(
            "SELECT jsonb_array_length(raw->'recurrent_dates') FROM explore.event WHERE id = $1",
        )
        .bind(id("ended"))
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(kept, 11, "an ended series keeps its stored occurrences");
        for (name, raw) in [
            ("mirrored", &long),
            ("counted", &counted),
            ("short", &short),
            ("ended", &ended),
            ("count_until", &count_until),
            ("complete", &complete),
        ] {
            let first = raw["recurrent_dates"][0].as_str().unwrap();
            assert_eq!(
                stored(&pool, &id(name)).await.0,
                first,
                "{name} kept as stored"
            );
        }
    }

    #[tokio::test]
    async fn a_skipped_series_rotates_behind_an_untouched_due_series() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let written = parse_rfc3339("2099-01-01T00:00:00Z").unwrap();
        let now = parse_rfc3339("2099-07-10T12:30:00Z").unwrap();
        let mut raw = hourly_year();
        recompute(&mut raw, written).unwrap();
        insert(&pool, "b-valid", "local", &raw).await;
        raw.insert("start_at".into(), json!("2000-01-01T00:00:00Z"));
        insert(&pool, "a-too-old", "local", &raw).await;
        assert_eq!(
            due_series(&pool, now).await.unwrap(),
            ["a-too-old", "b-valid"]
        );
        assert!(
            !reroll(&mut pool.acquire().await.unwrap(), "a-too-old", now)
                .await
                .unwrap()
        );
        assert_eq!(due_series(&pool, now).await.unwrap(), ["b-valid"]);
        assert_eq!(
            due_series(&pool, now + Duration::hours(25)).await.unwrap(),
            ["b-valid", "a-too-old"]
        );
    }

    #[tokio::test]
    async fn a_full_page_of_locked_series_does_not_hide_the_next_one() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let written = parse_rfc3339("2099-01-01T00:00:00Z").unwrap();
        let now = parse_rfc3339("2099-07-10T12:30:00Z").unwrap();
        let mut raw = hourly_year();
        recompute(&mut raw, written).unwrap();
        insert(&pool, "b-ready", "local", &raw).await;
        // Keep a full window on both sides of the lock. For the rest of the
        // page only the last start matters for eligibility and the finish time
        // stays tied. Avoid parsing 1,000 dates per row just to fill the page.
        sqlx::query(
            "INSERT INTO explore.event (id, name, origin, recurrent, finish_at, raw)
             SELECT 'a-' || n, name, origin, recurrent, finish_at,
                    CASE WHEN n = 1 THEN raw ELSE
                        jsonb_set(raw, '{recurrent_dates}', jsonb_build_array((raw->'recurrent_dates')->(-1)))
                    END
             FROM explore.event CROSS JOIN generate_series(1, $1::bigint) AS n
             WHERE id = 'b-ready'",
        )
        .bind(REROLL_BATCH)
        .execute(&pool)
        .await
        .unwrap();
        // A LIMIT applied before locking would see only the edited rows.
        let page = due_series(&pool, now).await.unwrap();
        assert_eq!(i64::try_from(page.len()).unwrap(), REROLL_BATCH);
        assert!(page.iter().all(|id| id.starts_with("a-")));
        let mut editor = pool.begin().await.unwrap();
        sqlx::query("SELECT id FROM explore.event WHERE id LIKE 'a-%' FOR UPDATE")
            .execute(&mut *editor)
            .await
            .unwrap();
        let changed =
            tokio::time::timeout(crate::shared::test_wait::HANG_GUARD, run_once(&pool, now))
                .await
                .unwrap()
                .unwrap();
        assert_eq!(changed, 1);
        assert!(due_series(&pool, now).await.unwrap().is_empty());
        editor.rollback().await.unwrap();
        let remaining = due_series(&pool, now).await.unwrap();
        assert_eq!(i64::try_from(remaining.len()).unwrap(), REROLL_BATCH);
        assert!(remaining.iter().all(|id| id.starts_with("a-")));
    }

    #[tokio::test]
    async fn a_failed_series_advances_and_later_series_are_updated() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let written = parse_rfc3339("2099-01-01T00:00:00Z").unwrap();
        let now = parse_rfc3339("2099-07-10T12:30:00Z").unwrap();
        let mut raw = hourly_year();
        recompute(&mut raw, written).unwrap();
        for id in ["a-broken", "b-valid"] {
            insert(&pool, id, "local", &raw).await;
        }
        // The sequence keeps the failing backend's ID across rollback.
        // Require the independent check-time update to use that backend.
        sqlx::raw_sql(
            "CREATE SEQUENCE explore.failure_backend;
             CREATE FUNCTION explore.fail_one_expansion() RETURNS trigger LANGUAGE plpgsql AS $$
             BEGIN
                 IF NEW.id='a-broken' THEN
                     PERFORM setval('explore.failure_backend', pg_backend_pid());
                     RAISE EXCEPTION 'failed expansion';
                 END IF;
                 RETURN NEW;
             END $$;
             CREATE TRIGGER fail_one_expansion BEFORE UPDATE OF raw ON explore.event
             FOR EACH ROW EXECUTE FUNCTION explore.fail_one_expansion();
             CREATE FUNCTION explore.check_backend() RETURNS trigger LANGUAGE plpgsql AS $$
             BEGIN
                 IF NEW.id='a-broken' AND pg_backend_pid() <> (SELECT last_value FROM explore.failure_backend) THEN
                     RAISE EXCEPTION 'rotation switched sessions';
                 END IF;
                 RETURN NEW;
             END $$;
             CREATE TRIGGER verify_rotation AFTER UPDATE OF recurrence_checked_at ON explore.event
             FOR EACH ROW EXECUTE FUNCTION explore.check_backend()",
        )
        .execute(&pool)
        .await
        .unwrap();
        let error = run_once(&pool, now).await.unwrap_err();
        assert!(
            error
                .to_string()
                .contains("1 recurrence expansion(s) failed, 1 updated")
        );
        let checked: bool = sqlx::query_scalar(
            "SELECT recurrence_checked_at IS NOT NULL FROM explore.event WHERE id='a-broken'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(checked);
    }

    #[tokio::test]
    async fn a_connection_failure_leaves_the_batch_for_the_next_pass() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let mut raw = hourly_year();
        recompute(&mut raw, parse_rfc3339("2099-01-01T00:00:00Z").unwrap()).unwrap();
        for id in ["a-first", "b-later"] {
            insert(&pool, id, "local", &raw).await;
        }
        let now = parse_rfc3339("2099-07-10T12:30:00Z").unwrap();
        for code in ["08006", "25006"] {
            sqlx::raw_sql(sqlx::AssertSqlSafe(format!("CREATE OR REPLACE FUNCTION explore.fail_connection() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN IF NEW.id='a-first' THEN RAISE EXCEPTION 'write unavailable' USING ERRCODE='{code}'; END IF; RETURN NEW; END $$;
                CREATE OR REPLACE TRIGGER fail_connection BEFORE UPDATE OF raw ON explore.event
                FOR EACH ROW EXECUTE FUNCTION explore.fail_connection()")))
                .execute(&pool).await.unwrap();
            let error = run_once(&pool, now).await.unwrap_err();
            assert!(write_connection_unavailable(error.downcast_ref().unwrap()));
            let checked: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM explore.event WHERE recurrence_checked_at IS NOT NULL",
            )
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(checked, 0);
        }
    }

    /// A daily rule from June 1st with the ten dates an import stores: June
    /// 20th to 29th, the earlier ones already dropped by the source.
    fn imported(bound: Value) -> Map<String, Value> {
        let mut raw = json!({"start_at":"2099-06-01T18:00:00.000Z", "duration":3600000, "recurrent":true, "recurrent_frequency":"DAILY",
            "recurrent_dates": (20..30).map(|day| format!("2099-06-{day}T18:00:00.000Z")).collect::<Vec<_>>(),
            "finish_at":"2099-06-29T19:00:00.000Z", "next_start_at":"2099-06-20T18:00:00.000Z", "next_finish_at":"2099-06-20T19:00:00.000Z"})
            .as_object().unwrap().clone();
        raw.extend(bound.as_object().unwrap().clone());
        raw
    }

    async fn stored_raw(pool: &PgPool, id: &str) -> Value {
        sqlx::query_scalar("SELECT raw FROM explore.event WHERE id = $1")
            .bind(id)
            .fetch_one(pool)
            .await
            .unwrap()
    }

    fn days(raw: &Value) -> Vec<&str> {
        let dates = raw["recurrent_dates"].as_array().unwrap();
        dates.iter().map(|d| &d.as_str().unwrap()[5..10]).collect()
    }

    /// A series stored with fewer dates than its rule gives is extended near
    /// the end of its dates, whichever bound the rule has. The occurrences
    /// that ended before the import stay out.
    #[tokio::test]
    async fn a_short_stored_series_is_extended_to_the_end_of_its_rule() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let bounds = [
            ("until", json!({"recurrent_until":"2099-07-10T23:59:59Z"})),
            ("count", json!({"recurrent_count":40})),
            (
                "both",
                json!({"recurrent_until":"2099-12-31T23:59:59Z", "recurrent_count":40}),
            ),
        ];
        for (id, bound) in &bounds {
            insert(&pool, id, "local", &imported(bound.clone())).await;
        }
        let early = parse_rfc3339("2099-06-21T12:00:00Z").unwrap();
        assert_eq!(run_once(&pool, early).await.unwrap(), 0, "a week is left");
        let now = parse_rfc3339("2099-06-26T12:00:00Z").unwrap();
        assert_eq!(run_once(&pool, now).await.unwrap(), 3);
        for (id, _) in &bounds {
            let raw = stored_raw(&pool, id).await;
            let dates = days(&raw);
            assert_eq!(
                (dates.len(), dates[0], dates[20]),
                (21, "06-20", "07-10"),
                "{id}"
            );
            assert_eq!(
                stored(&pool, id).await,
                (
                    "2099-06-20T18:00:00.000Z".into(),
                    "2099-06-26 18:00:00".into(),
                    "2099-07-10 19:00:00".into()
                ),
                "{id}"
            );
        }
    }

    /// Occurrences longer than the interval overlap, so the last stored one ends
    /// after `until` while later ones can still start by it.
    #[tokio::test]
    async fn a_series_of_overlapping_occurrences_is_extended_up_to_its_until() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let raw = imported(
            json!({"start_at":"2099-06-29T08:00:00.000Z", "duration":10800000, "recurrent_frequency":"HOURLY", "recurrent_until":"2099-06-29T19:00:00.000Z",
            "recurrent_dates": (8..18).map(|hour| format!("2099-06-29T{hour:02}:00:00.000Z")).collect::<Vec<_>>(),
            "finish_at":"2099-06-29T20:00:00.000Z", "next_start_at":"2099-06-29T08:00:00.000Z", "next_finish_at":"2099-06-29T11:00:00.000Z"}),
        );
        insert(&pool, "hourly", "local", &raw).await;
        let now = parse_rfc3339("2099-06-29T16:30:00Z").unwrap();
        assert_eq!(run_once(&pool, now).await.unwrap(), 1);
        let raw = stored_raw(&pool, "hourly").await;
        let dates = raw["recurrent_dates"].as_array().unwrap();
        assert_eq!(dates.len(), 12);
        assert_eq!(
            dates[10..],
            ["2099-06-29T18:00:00.000Z", "2099-06-29T19:00:00.000Z"]
        );
        assert_eq!(raw["finish_at"], "2099-06-29T22:00:00.000Z");
        // The last start is `until` itself: the series is whole, checked or not.
        sqlx::query("UPDATE explore.event SET recurrence_checked_at = NULL")
            .execute(&pool)
            .await
            .unwrap();
        assert!(due_series(&pool, now).await.unwrap().is_empty());
    }

    /// The stored dates ran out while the rule goes on: the series is listed
    /// again from the present, and the days it was not listed stay out.
    #[tokio::test]
    async fn a_series_past_its_stored_dates_goes_on_from_the_present() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        for (id, bound) in [
            ("until", json!({"recurrent_until":"2099-07-10T23:59:59Z"})),
            ("count", json!({"recurrent_count":40})),
        ] {
            insert(&pool, id, "local", &imported(bound)).await;
        }
        let now = parse_rfc3339("2099-07-05T18:30:00Z").unwrap();
        assert_eq!(run_once(&pool, now).await.unwrap(), 2);
        for id in ["until", "count"] {
            let raw = stored_raw(&pool, id).await;
            assert_eq!(
                days(&raw)[9..],
                [
                    "06-29", "07-05", "07-06", "07-07", "07-08", "07-09", "07-10"
                ]
            );
            assert_eq!(raw["next_start_at"], "2099-07-05T18:00:00.000Z", "live now");
        }
    }

    /// A complete short series is read once a day at most and never written:
    /// not by its rule's earlier dates, and not when its end is still ahead.
    #[tokio::test]
    async fn a_complete_short_series_is_not_read_on_each_pass() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let raw = imported(
            json!({"recurrent_interval":28, "recurrent_until":"2099-07-20T23:59:59Z",
            "recurrent_dates":["2099-06-29T18:00:00.000Z"]}),
        );
        insert(&pool, "complete", "local", &raw).await;
        let now = parse_rfc3339("2099-06-26T12:00:00Z").unwrap();
        assert_eq!(due_series(&pool, now).await.unwrap(), ["complete"]);
        assert_eq!(run_once(&pool, now).await.unwrap(), 0);
        assert_eq!(
            stored_raw(&pool, "complete").await,
            Value::Object(raw),
            "kept as stored"
        );
        let next_pass = now + Duration::hours(1);
        assert!(due_series(&pool, next_pass).await.unwrap().is_empty());
        let next_day = now + Duration::hours(25);
        assert_eq!(due_series(&pool, next_day).await.unwrap(), ["complete"]);
    }

    /// Never candidates: a series with every date its count gives, one of a
    /// count alone whose dates ended long ago, and a rule without an end,
    /// which would expand to its start.
    #[tokio::test]
    async fn a_series_with_nothing_to_add_is_not_a_candidate() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        insert(
            &pool,
            "all",
            "local",
            &imported(json!({"recurrent_count":10})),
        )
        .await;
        insert(&pool, "open", "local", &imported(json!({}))).await;
        let counted = imported(json!({"recurrent_count":40}));
        insert(&pool, "counted", "local", &counted).await;
        let near = parse_rfc3339("2099-06-26T12:00:00Z").unwrap();
        assert_eq!(due_series(&pool, near).await.unwrap(), ["counted"]);
        let long_after = parse_rfc3339("2099-08-01T12:00:00Z").unwrap();
        assert!(due_series(&pool, long_after).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_failed_expansion_is_tried_again_the_next_day() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let raw = imported(json!({"recurrent_until":"2099-07-10T23:59:59Z"}));
        insert(&pool, "series", "local", &raw).await;
        sqlx::raw_sql(
            "CREATE FUNCTION explore.fail_expansion() RETURNS trigger LANGUAGE plpgsql AS $$
             BEGIN RAISE EXCEPTION 'failed expansion'; END $$;
             CREATE TRIGGER fail_expansion BEFORE UPDATE OF raw ON explore.event
             FOR EACH ROW EXECUTE FUNCTION explore.fail_expansion()",
        )
        .execute(&pool)
        .await
        .unwrap();
        let now = parse_rfc3339("2099-06-26T12:00:00Z").unwrap();
        run_once(&pool, now).await.unwrap_err();
        assert_eq!(stored_raw(&pool, "series").await, Value::Object(raw));
        sqlx::raw_sql("DROP TRIGGER fail_expansion ON explore.event")
            .execute(&pool)
            .await
            .unwrap();
        let next_pass = now + Duration::hours(1);
        assert_eq!(run_once(&pool, next_pass).await.unwrap(), 0);
        let next_day = now + Duration::hours(25);
        assert_eq!(run_once(&pool, next_day).await.unwrap(), 1);
        assert_eq!(days(&stored_raw(&pool, "series").await).len(), 21);
    }

    /// A moderation write that lands between the batch read and the row's
    /// expansion wins: the row is read again under its lock, so a rejection
    /// (an approval, a deletion) is never written over.
    #[tokio::test]
    async fn a_moderation_write_between_the_batch_read_and_the_reroll_wins() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let written = parse_rfc3339("2099-01-01T00:00:00Z").unwrap();
        let id = format!("recurrence-{}-raced", uuid::Uuid::new_v4().simple());
        let mut long = hourly_year();
        recompute(&mut long, written).unwrap();
        insert(&pool, &id, "local", &long).await;
        let now = parse_rfc3339("2099-07-10T12:30:00Z").unwrap();
        assert!(due_series(&pool, now).await.unwrap().contains(&id));
        sqlx::query("UPDATE explore.event SET raw = raw || '{\"rejected\": true}' WHERE id = $1")
            .bind(&id)
            .execute(&pool)
            .await
            .unwrap();
        assert!(
            !reroll(&mut pool.acquire().await.unwrap(), &id, now)
                .await
                .unwrap(),
            "the row rejected meanwhile is left alone"
        );
        let (first, rejected): (String, bool) = sqlx::query_as(
            "SELECT raw->'recurrent_dates'->>0, rejected FROM explore.event WHERE id = $1",
        )
        .bind(&id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(
            (first.as_str(), rejected),
            ("2099-06-01T18:00:00.000Z", true)
        );
    }

    /// `estimateRecurrentPastIterations` (`Event/utils.ts:256-292`): the
    /// fixture `events.create.recurrence_too_many_past_iterations` rule.
    #[test]
    fn past_iteration_estimate_follows_upstream() {
        let raw = json!({"start_at":"2000-01-01T00:00:00Z", "recurrent":true, "recurrent_frequency":"HOURLY", "recurrent_until":"2040-01-01T00:00:00Z"})
            .as_object().unwrap().clone();
        let now = parse_rfc3339("2026-11-05T00:00:00Z").unwrap();
        assert!(estimate_past_iterations(&raw, now) > MAX_RECURRENT_PAST_ITERATIONS);
        let mut counted = raw.clone();
        counted.insert("recurrent_count".into(), json!(100));
        assert_eq!(estimate_past_iterations(&counted, now), 100.0);
        let mut off = raw.clone();
        off.insert("recurrent".into(), json!(false));
        assert_eq!(estimate_past_iterations(&off, now), 0.0);
        let mut unterminated = raw.clone();
        unterminated.remove("recurrent_until");
        assert_eq!(estimate_past_iterations(&unterminated, now), 0.0);
    }
}
