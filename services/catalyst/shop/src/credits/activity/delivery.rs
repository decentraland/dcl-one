use super::{Event, FRESH, Settings, cards};
use crate::http::Outbound;
use anyhow::{Result, ensure};
use chrono::Utc;
use sqlx::PgPool;
use std::time::Duration;
use uuid::Uuid;

const MAX_SHARED_PAUSE: i64 = 30 * 60;

pub(super) enum Outcome {
    Sent(String),
    Refused(i64),
    Rejected,
    Uncertain,
    Shadow,
}

async fn post(http: &Outbound, endpoint: &str, token: &str, body: serde_json::Value) -> Outcome {
    let Ok(r) = http
        .post(endpoint)
        .max_redirects(0)
        .header("authorization", format!("Bearer {token}"))
        .timeout(Duration::from_secs(8))
        .json(&body)
        .send()
        .await
    else {
        return Outcome::Uncertain;
    };
    if r.status().as_u16() == 429 {
        let delay = r
            .headers()
            .get("retry-after")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<i64>().ok())
            .unwrap_or(60);
        return Outcome::Refused(delay.max(1));
    }
    if r.status().is_server_error() {
        return Outcome::Uncertain;
    }
    if !r.status().is_success() {
        return Outcome::Rejected;
    }
    let Ok(answer) = r.json::<serde_json::Value>().await else {
        return Outcome::Uncertain;
    };
    match answer["ok"].as_bool() {
        Some(true) => Outcome::Sent(answer["ts"].as_str().unwrap_or("").to_owned()),
        Some(false) => Outcome::Rejected,
        None => Outcome::Uncertain,
    }
}

// One lock for both channels also serializes retries and rate limits across
// replicas. Once committed, a reservation has no automatic expiry.
pub(super) async fn reserve(
    pool: &PgPool,
    s: &Settings,
    now: i64,
    verified: Option<&[Event]>,
) -> Result<Vec<Event>> {
    if verified.is_some_and(<[Event]>::is_empty) {
        return Ok(Vec::new());
    }
    match reserve_snapshot(pool, s, now, verified).await {
        // Never carry this snapshot through contention. PostgreSQL
        // aborted the reservation. Revalidate on the next pass.
        Err(error)
            if matches!(error.downcast_ref::<sqlx::Error>(),
            Some(sqlx::Error::Database(db)) if matches!(db.code().as_deref(),Some("40001"|"55P03"))) =>
        {
            Ok(Vec::new())
        }
        other => other,
    }
}

async fn reserve_snapshot(
    pool: &PgPool,
    s: &Settings,
    now: i64,
    verified: Option<&[Event]>,
) -> Result<Vec<Event>> {
    let mut tx = pool.begin().await?;
    if verified.is_some() {
        sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
            .execute(&mut *tx)
            .await?;
    }
    super::ledger::lock_epoch(&mut tx, s, true).await?;
    let due: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT FROM credits.shop_activity
        WHERE live=$1 AND state='pending' AND (due<=$2 OR occurred<=$3))",
    )
    .bind(s.live)
    .bind(now)
    .bind(now - FRESH)
    .fetch_one(&mut *tx)
    .await?;
    if !due {
        tx.commit().await?;
        return Ok(vec![]);
    }
    let next: i64 = sqlx::query_scalar(
        "SELECT greatest(s.position,provider.position)
        FROM credits.shop_activity_progress s LEFT JOIN credits.shop_activity_progress provider
        ON provider.live=s.live AND provider.source='chat.postMessage'
        WHERE s.live=$1 AND s.source='send' FOR UPDATE OF s NOWAIT",
    )
    .bind(s.live)
    .fetch_one(&mut *tx)
    .await?;
    // A refused batch can be retried only while every member is eligible.
    if verified.is_none() {
        sqlx::query(
            "UPDATE credits.shop_activity SET state='expired',
            due=CASE WHEN canonical?'pendingHeader' AND batch IS NULL THEN 0 ELSE due END
         WHERE live=$1 AND state='pending' AND (occurred <= $2 OR batch IN
           (SELECT batch FROM credits.shop_activity WHERE live=$1 AND state='pending'
              AND batch IS NOT NULL AND occurred <= $2))",
        )
        .bind(s.live)
        .bind(now - FRESH)
        .execute(&mut *tx)
        .await?;
    }
    if next > now {
        tx.commit().await?;
        return Ok(vec![]);
    }
    let rows=sqlx::query_as::<_,Event>(
        "WITH head AS (SELECT * FROM credits.shop_activity WHERE live=$1 AND epoch=$3 AND state='pending' AND due<=$2 ORDER BY due,identity LIMIT 1)
         SELECT a.identity,a.kind,a.occurred,a.due,a.data||jsonb_build_object('validation',a.canonical) AS data,a.batch FROM credits.shop_activity a,head h
         WHERE a.live=$1 AND a.epoch=$3 AND a.state='pending' AND a.due<=$2
         AND (a.identity=h.identity OR (h.batch IS NOT NULL AND a.batch=h.batch)
            OR (h.batch IS NULL AND a.batch IS NULL AND h.kind='sale' AND a.kind='sale' AND a.data->>'window'=h.data->>'window'))
         ORDER BY a.occurred,a.data->>'network',(a.data->>'block')::bigint,
                  (a.data->>'index')::integer,a.identity LIMIT 5 FOR UPDATE OF a NOWAIT")
        .bind(s.live).bind(now).bind(s.activation).fetch_all(&mut *tx).await?;
    if rows.is_empty() {
        tx.commit().await?;
        return Ok(rows);
    }
    let Some(verified) = verified else {
        tx.commit().await?;
        return Ok(rows);
    };
    // A repair may commit while the header request is in flight.
    if rows.len() != verified.len()
        || rows.iter().any(|e| e.occurred <= now - FRESH)
        || rows
            .iter()
            .zip(verified)
            .any(|(a, b)| a.identity != b.identity || a.data["validation"] != b.data["validation"])
    {
        // A fresh pass may immediately try these rows with NOWAIT.
        tx.rollback().await?;
        return Ok(Vec::new());
    }
    for row in &rows {
        if !super::chain::revision_ready(&mut tx, s, row).await? {
            tx.rollback().await?;
            return Ok(Vec::new());
        }
    }
    let batch = rows[0].batch.unwrap_or_else(Uuid::new_v4);
    let keys = rows.iter().map(|r| r.identity.as_str()).collect::<Vec<_>>();
    // Resolution can remove funding from the display data. Preserve
    // debit identities before a later repair moves the canonical proof.
    // A refused batch keeps its first frozen evidence.
    let n=sqlx::query("UPDATE credits.shop_activity SET state='reserved',batch=$1,
        data=CASE WHEN kind='sale' AND batch IS NULL AND jsonb_typeof(canonical#>'{funding,salts}')='array'
              THEN data||jsonb_build_object('settlementSalts',canonical#>'{funding,salts}') ELSE data END,
        canonical=canonical-'pendingHeader' WHERE live=$2 AND identity=ANY($3) AND state='pending'")
        .bind(batch).bind(s.live).bind(keys).execute(&mut *tx).await?;
    ensure!(
        n.rows_affected() == rows.len() as u64,
        "concurrent Shop reservation"
    );
    sqlx::query(
        "UPDATE credits.shop_activity_progress SET position=$2 WHERE live=$1 AND source='send'",
    )
    .bind(s.live)
    .bind(now + 2)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(rows
        .into_iter()
        .map(|mut r| {
            r.batch = Some(batch);
            r
        })
        .collect())
}

pub(super) async fn finish(
    pool: &PgPool,
    s: &Settings,
    batch: Uuid,
    now: i64,
    outcome: Outcome,
) -> Result<()> {
    let mut tx = pool.begin().await?;
    super::ledger::fence(&mut tx, s).await?;
    let live = s.live;
    let mut ts = None;
    let state = match outcome {
        Outcome::Shadow => "shadow",
        Outcome::Sent(t) => {
            ts = Some(t);
            "sent"
        }
        Outcome::Refused(delay) => {
            let until = now.saturating_add(delay.min(MAX_SHARED_PAUSE));
            sqlx::query("UPDATE credits.shop_activity_progress SET position=greatest(position,$2) WHERE live=$1 AND source='send'")
                .bind(live).bind(until).execute(&mut *tx).await?;
            if delay > MAX_SHARED_PAUSE {
                // Both channels use the same method in one workspace. The
                // independent legacy webhook can take over during this hold.
                tracing::error!(
                    delay,
                    "Slack chat.postMessage restricted beyond 30 minutes. Review financial handback immediately"
                );
                sqlx::query(
                    "INSERT INTO credits.shop_activity_progress AS p(live,source,position)
                    VALUES($1,'chat.postMessage',$2) ON CONFLICT(live,source) DO UPDATE
                    SET position=greatest(p.position,excluded.position)",
                )
                .bind(live)
                .bind(now.saturating_add(delay))
                .execute(&mut *tx)
                .await?;
            }
            "pending"
        }
        Outcome::Rejected => "rejected",
        Outcome::Uncertain => "uncertain",
    };
    sqlx::query(
        "UPDATE credits.shop_activity SET state=$2,slack_ts=$3 WHERE batch=$1 AND state='reserved'",
    )
    .bind(batch)
    .bind(state)
    .bind(ts)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    if !matches!(state, "sent" | "shadow") {
        tracing::warn!(state, "Shop activity delivery outcome")
    }
    Ok(())
}

pub(super) async fn dispatch(pool: &PgPool, s: &Settings, http: &Outbound) -> Result<usize> {
    let now = Utc::now().timestamp();
    let mut verified = Vec::new();
    for row in reserve(pool, s, now, None).await? {
        let valid = tokio::time::timeout(
            Duration::from_secs(3),
            super::chain::current(pool, s, http, &row),
        )
        .await;
        if row.sale() && row.batch.is_none() && !matches!(valid, Ok(Ok(Some(true)))) {
            // Preserve a previously verified anchor for an independent
            // retry if the header read was transient. Neither a flagged
            // proof nor the held sale is eligible for a complete recap.
            sqlx::query("UPDATE credits.shop_activity SET
                canonical=canonical||jsonb_build_object('pendingHeader',true),due=least($5,occurred+$6)
                WHERE live=$1 AND epoch=$2 AND identity=$3 AND coalesce(canonical,'null'::jsonb)=$4
                  AND state='pending' AND batch IS NULL")
                .bind(s.live).bind(s.activation).bind(&row.identity).bind(&row.data["validation"])
                .bind(now+60).bind(FRESH-15).execute(pool).await?;
            return Ok(0);
        }
        if matches!(valid, Ok(Ok(Some(false)))) {
            sqlx::query("UPDATE credits.shop_activity SET state='expired',canonical=CASE WHEN identity=$2 THEN NULL ELSE canonical END,data=CASE WHEN identity=$2 THEN data||'{\"orphan\":true}'::jsonb ELSE data END WHERE live=$1 AND state='pending' AND epoch=$4 AND (identity=$2 OR batch=$3)
                AND EXISTS(SELECT FROM credits.shop_activity target WHERE target.live=$1 AND target.identity=$2
                   AND coalesce(target.canonical,'null'::jsonb)=$5 FOR UPDATE)")
               .bind(s.live).bind(&row.identity).bind(row.batch).bind(s.activation).bind(&row.data["validation"]).execute(pool).await?;
            return Ok(0);
        }
        if !matches!(valid, Ok(Ok(Some(true)))) {
            tracing::warn!(
                network = row.field("network"),
                venue = row.field("venue"),
                "Shop batch awaiting canonical publication"
            );
            sqlx::query("UPDATE credits.shop_activity SET due=$3 WHERE live=$1 AND state='pending' AND epoch=$5 AND (identity=$2 OR batch=$4)
                AND EXISTS(SELECT FROM credits.shop_activity target WHERE target.live=$1 AND target.identity=$2
                   AND coalesce(target.canonical,'null'::jsonb)=$6 FOR UPDATE)")
              .bind(s.live).bind(&row.identity).bind(now+60).bind(row.batch).bind(s.activation).bind(&row.data["validation"]).execute(pool).await?;
            return Ok(0);
        }
        verified.push(row);
    }
    if verified.is_empty() {
        return Ok(0);
    }
    let now = Utc::now().timestamp();
    let rows = reserve(pool, s, now, Some(&verified)).await?;
    let Some(head) = rows.first() else {
        return Ok(0);
    };
    let body = cards::render(s, &rows);
    for row in &rows {
        tracing::info!(
            live = s.live,
            kind = row.kind,
            network = row.field("network"),
            venue = row.field("venue"),
            age = now - row.occurred,
            method = row.field("method"),
            "Shop dispatch age"
        );
    }
    let outcome = if s.live {
        let endpoint = "https://slack.com/api/chat.postMessage";
        #[cfg(test)]
        let endpoint = s.test_endpoint.as_deref().unwrap_or(endpoint);
        post(http, endpoint, &s.token, body).await
    } else {
        Outcome::Shadow
    };
    finish(
        pool,
        s,
        head.batch.expect("reserved batch"),
        Utc::now().timestamp(),
        outcome,
    )
    .await?;
    Ok(1)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn one_request_even_when_the_server_returns_an_ambiguous_error() {
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };
        let calls = Arc::new(AtomicUsize::new(0));
        let capture = calls.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/hook", listener.local_addr().unwrap());
        let app = axum::Router::new().route(
            "/hook",
            axum::routing::post(move || async move {
                capture.fetch_add(1, Ordering::SeqCst);
                axum::http::StatusCode::BAD_GATEWAY
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        assert!(matches!(
            post(
                &Outbound::for_tests(),
                &url,
                "example",
                serde_json::json!({})
            )
            .await,
            Outcome::Uncertain
        ));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        server.abort();
    }
}
