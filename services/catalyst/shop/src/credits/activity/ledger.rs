use super::{Event, FRESH, Settings, admit, alerts};
use anyhow::Result;
use serde_json::{Value, json};
use sqlx::{FromRow, PgPool};

pub(super) async fn start(pool: &PgPool, live: bool, at: i64, activation: i64) -> Result<i64> {
    // An ordinary tick only reads the activation. Handoffs recheck under
    // the exclusive lock below, and each writer still fences its epoch.
    if (!live || (activation > 0 && activation <= at))
        && let Some(started) = sqlx::query_scalar(
            "SELECT s.position FROM credits.shop_activity_progress s
            JOIN credits.shop_activity_progress e ON e.live=s.live AND e.source='epoch'
            WHERE s.live=$1 AND s.source='start' AND e.position=$2",
        )
        .bind(live)
        .bind(activation)
        .fetch_optional(pool)
        .await?
    {
        return Ok(started);
    }
    let mut tx = pool.begin().await?;
    sqlx::query(
        "INSERT INTO credits.shop_activity_progress(live,source,position)
        VALUES ($1,'start',$2),($1,'send',0),($1,'epoch',0) ON CONFLICT DO NOTHING",
    )
    .bind(live)
    .bind(at)
    .execute(&mut *tx)
    .await?;
    if live {
        let epoch:i64=sqlx::query_scalar("SELECT position FROM credits.shop_activity_progress WHERE live AND source='epoch' FOR UPDATE")
            .fetch_one(&mut *tx).await?;
        anyhow::ensure!(
            activation >= epoch && activation <= at && activation > 0,
            "invalid activity activation"
        );
        if activation > epoch {
            anyhow::ensure!(
                activation >= at - FRESH,
                "stale activation for new Shop handoff"
            );
            sqlx::query("UPDATE credits.shop_activity_progress SET position=$1 WHERE live AND source IN ('start','epoch')")
                .bind(activation).execute(&mut *tx).await?;
            sqlx::query("DELETE FROM credits.shop_activity_progress WHERE live AND source NOT IN ('start','epoch','send')").execute(&mut *tx).await?;
            sqlx::query(
                "UPDATE credits.shop_activity SET state=CASE WHEN state='reserved' THEN 'uncertain' ELSE 'expired' END WHERE live AND state IN ('pending','reserved')",
            )
            .execute(&mut *tx)
            .await?;
            sqlx::query("DELETE FROM credits.shop_activity_proof WHERE live")
                .execute(&mut *tx)
                .await?;
        }
    }
    let started = sqlx::query_scalar(
        "SELECT position FROM credits.shop_activity_progress WHERE live=$1 AND source='start'",
    )
    .bind(live)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(started)
}

// Acquire before any writer changes the epoch's state. A handoff takes
// the exclusive lock and invalidates earlier work before reopening intake.
pub(in super::super) async fn fence(conn: &mut sqlx::PgConnection, s: &Settings) -> Result<()> {
    if s.live {
        let epoch:i64=sqlx::query_scalar("SELECT position FROM credits.shop_activity_progress WHERE live AND source='epoch' FOR SHARE").fetch_one(conn).await?;
        anyhow::ensure!(epoch == s.activation, "Shop activation changed");
    }
    Ok(())
}

#[derive(FromRow)]
struct Fact {
    id: i64,
    kind: String,
    dedupe_key: String,
    payload: Value,
    created: i64,
    stripe_time: Option<i64>,
}

async fn episode(
    pool: &mut sqlx::PgConnection,
    data: &Value,
) -> sqlx::Result<Option<(String, i64, i64)>> {
    sqlx::query_as(include_str!("episode.sql"))
        .bind(data["address"].as_str())
        .bind(
            data["sourceItem"]
                .as_str()
                .or_else(|| data["item"].as_str()),
        )
        .bind(alerts::REPEATED_EXPIRY_WINDOW_SECS)
        .bind(alerts::REPEATED_EXPIRY_ATTEMPTS)
        .bind(data["newest"].as_str())
        .fetch_optional(pool)
        .await
}

// Both senders race for the same decision. In particular a dispute's
// earlier provider record can arrive between them. Once either reader
// commits, later evidence must not transfer the alert to the other.
async fn decision(
    conn: &mut sqlx::PgConnection,
    id: i64,
    at: i64,
    start: i64,
) -> sqlx::Result<(i64, bool)> {
    sqlx::query(
        "INSERT INTO credits.shop_activity_input(live,alert_id,transition,activity_owned,processed)
        VALUES(true,$1,$2,$3,false) ON CONFLICT DO NOTHING",
    )
    .bind(id)
    .bind(at)
    .bind(at >= start)
    .execute(&mut *conn)
    .await?;
    sqlx::query_as("SELECT coalesce(transition,$2),activity_owned FROM credits.shop_activity_input WHERE live AND alert_id=$1")
        .bind(id).bind(at).fetch_one(conn).await
}

// None means the evidence is not available yet. Do not spend a posting
// attempt or mark the financial alarm delivered while ownership is unknown.
pub(in super::super) async fn activity_owns(
    pool: &mut sqlx::PgConnection,
    id: i64,
    kind: &str,
    data: &Value,
    created: i64,
    start: i64,
) -> sqlx::Result<Option<bool>> {
    if !matches!(
        kind,
        alerts::PACK_CREDITED
            | alerts::PACK_REVERSED
            | alerts::PURCHASE_SETTLED
            | alerts::REPEATED_EXPIRY
            | super::super::daily_summary::DAILY_SUMMARY
    ) {
        return Ok(Some(false));
    }
    if let Some(owned) = sqlx::query_scalar(
        "SELECT activity_owned FROM credits.shop_activity_input WHERE live AND alert_id=$1",
    )
    .bind(id)
    .fetch_optional(&mut *pool)
    .await?
    {
        return Ok(Some(owned));
    }
    if created < start {
        return Ok(Some(false));
    }
    let occurred = match kind {
        alerts::PACK_CREDITED | alerts::PACK_REVERSED => {
            sqlx::query_as::<_, Fact>(include_str!("ledger.sql"))
                .bind(start)
                .bind(true)
                .bind(id)
                .fetch_optional(&mut *pool)
                .await?
                .and_then(|f| f.stripe_time)
        }
        alerts::PURCHASE_SETTLED => {
            sqlx::query_scalar::<_, i64>(
                "SELECT floor(extract(epoch FROM block_time))::bigint FROM credits.usages
            WHERE salt=$1 AND chain_id=$2 AND tx_hash=$3 AND block_time IS NOT NULL
            ORDER BY block_number,log_index LIMIT 1",
            )
            .bind(data["salt"].as_str())
            .bind(data["chainId"].as_i64())
            .bind(data["txHash"].as_str())
            .fetch_optional(&mut *pool)
            .await?
        }
        alerts::REPEATED_EXPIRY => {
            // A successful sibling or a resolved episode suppresses both messages.
            let Some((_, at, _)) = episode(pool, data).await? else {
                return Ok(Some(true));
            };
            Some(at)
        }
        super::super::daily_summary::DAILY_SUMMARY => Some(created),
        _ => return Ok(Some(false)),
    };
    let Some(at) = occurred else { return Ok(None) };
    if kind == alerts::PURCHASE_SETTLED {
        return Ok(Some(at >= start));
    }
    Ok(Some(decision(pool, id, at, start).await?.1))
}

pub(super) async fn unresolved(pool: &PgPool, e: &Event) -> Result<bool> {
    Ok(episode(&mut *pool.acquire().await?, &e.data)
        .await?
        .is_some_and(|(first, _, _)| e.data["first"] == first))
}

pub(super) async fn recap(pool: &PgPool, live: bool, day: i64) -> Result<Value> {
    let mut tx = pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await?;
    let (omit, incomplete) = super::chain::recap_omissions(&mut tx, live, day).await?;
    let mut result:Value=sqlx::query_scalar("WITH e AS MATERIALIZED (SELECT kind,data FROM credits.shop_activity
            WHERE live=$1 AND identity<>ALL($3) AND (canonical IS NOT NULL OR (NOT data?'block' AND NOT data?'orphan'))
              AND coalesce(canonical_time,occurred) >= $2 AND coalesce(canonical_time,occurred) < $2 + 86400::bigint),
        assets AS (SELECT line->>'label' label,count(*) n FROM e
            CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(data->'lines')='array' THEN data->'lines' END) line WHERE kind='sale' GROUP BY 1)
        SELECT jsonb_build_object('sales',count(*) FILTER(WHERE kind='sale'),
        'buyers',count(DISTINCT data->>'address') FILTER(WHERE kind='sale'),
        'unknownBuyers',count(*) FILTER(WHERE kind='sale' AND data->>'address' IS NULL),
        'collections',count(*) FILTER(WHERE kind='collection'),
        'credits',count(*) FILTER(WHERE data->>'method'='Credits'),
        'mana',count(*) FILTER(WHERE data->>'method'='MANA'),
        'split',count(*) FILTER(WHERE data->>'method'='Credits + MANA'),
        'other',count(*) FILTER(WHERE data->>'method'='other'),
        'unknown',count(*) FILTER(WHERE data->>'method'='unknown'),
        'packs',coalesce(sum((data->>'quantity')::bigint) FILTER(WHERE kind='pack_credited'),0),
        'gross',coalesce(sum((data->>'chargedCents')::bigint) FILTER(WHERE kind='pack_credited' AND lower(data->>'currency')='usd'),0),
        'reversals',count(*) FILTER(WHERE kind='pack_reversed'),
        'reversed',coalesce(sum((data->>'amount')::bigint) FILTER(WHERE kind='pack_reversed' AND lower(data->>'currency')='usd'),0),
        'items',(SELECT jsonb_object_agg(label,n) FROM assets WHERE label IS NOT NULL)) FROM e")
        .bind(live).bind(day).bind(omit).fetch_one(&mut *tx).await?;
    tx.commit().await?;
    result["incomplete"] = json!(incomplete);
    Ok(result)
}

// The webhook's original event time is independent of retries and of the
// time its effects were committed. Read completed facts regardless of the
// legacy webhook's delivery status so a shadow comparison never claims it.
pub(super) async fn intake(pool: &PgPool, s: &Settings, start: i64, now: i64) -> Result<()> {
    let facts = sqlx::query_as::<_, Fact>(include_str!("ledger.sql"))
        .bind(start.max(now.div_euclid(86400) * 86400 - 86400))
        .bind(s.live)
        .bind(None::<i64>)
        .fetch_all(pool)
        .await?;
    // Acknowledge source rows independently of the event key. Multiple
    // attempts can collapse onto a single checkout, or produce no post.
    // Crash before acknowledgement is safe because admission is idempotent.
    let mut processed = Vec::new();
    for fact in facts {
        if fact.created > now {
            continue;
        }
        processed.push(fact.id);
        let mut data = fact.payload;
        let mut id = format!("{}:{}", fact.kind, fact.dedupe_key);
        let occurred = match fact.kind.as_str() {
            super::super::daily_summary::DAILY_SUMMARY => {
                // Retain the original operator report and its accounting basis
                // separately from the activity channel's purchase counts.
                admit(
                    pool,
                    s,
                    &Event {
                        identity: format!("daily_financial:{}", fact.dedupe_key),
                        kind: "daily_financial".into(),
                        occurred: fact.created,
                        due: now,
                        data,
                        batch: None,
                    },
                )
                .await?;
                let date = &fact.dedupe_key;
                let Some(closed) = chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d")
                    .ok()
                    .filter(|d| d.to_string() == *date)
                    .and_then(|d| d.and_hms_opt(0, 0, 0))
                else {
                    tracing::warn!(id = fact.id, "Malformed Shop summary day");
                    continue;
                };
                let day = closed.and_utc().timestamp();
                if day < start || day + 86400 > fact.created {
                    continue;
                }
                data = recap(pool, s.live, day).await?;
                data["day"] = json!(date);
                fact.created
            }
            alerts::REPEATED_EXPIRY => {
                data["sourceItem"] = data["item"].clone();
                let Some((first, expired, attempts)) =
                    episode(&mut *pool.acquire().await?, &data).await?
                else {
                    continue;
                };
                id = format!(
                    "repeated_expiry:{}:{}:{first}",
                    data["address"], data["sourceItem"]
                );
                data["first"] = json!(first);
                data["attempts"] = json!(attempts);
                if let Some((contract, id)) = data["item"]
                    .as_str()
                    .and_then(|v| v.split_once(':'))
                    .map(|(a, b)| (a.to_owned(), b.to_owned()))
                {
                    data["name"] = json!(format!("Item #{id}"));
                    if id.bytes().all(|c| c.is_ascii_digit()) && id.len() <= 78 {
                        let name:Option<String>=sqlx::query_scalar("SELECT name FROM shop.items WHERE network='matic' AND contract_address=$1 AND item_id=$2::text::numeric")
                            .bind(&contract).bind(&id).fetch_optional(pool).await?;
                        if let Some(name) = name {
                            data["name"] = json!(name)
                        }
                        data["contract"] = json!(contract);
                        data["item"] = json!(id);
                    }
                }
                expired
            }
            _ => {
                let Some(at) = fact.stripe_time else { continue };
                if let Some(key) = data["activityKey"].as_str() {
                    id = format!("{}:{key}", fact.kind)
                }
                at
            }
        };
        if occurred > now {
            processed.pop();
            continue;
        }
        let occurred = if s.live {
            let mut tx = pool.begin().await?;
            fence(&mut tx, s).await?;
            let (transition, owned) = decision(&mut tx, fact.id, occurred, start).await?;
            tx.commit().await?;
            if !owned || transition < start {
                continue;
            }
            transition
        } else if occurred < start {
            continue;
        } else {
            occurred
        };
        data["alertKey"] = json!(fact.dedupe_key);
        admit(
            pool,
            s,
            &Event {
                identity: id,
                kind: fact.kind,
                occurred,
                due: now,
                data,
                batch: None,
            },
        )
        .await?;
    }
    let mut tx = pool.begin().await?;
    fence(&mut tx, s).await?;
    sqlx::query("INSERT INTO credits.shop_activity_input(live,alert_id) SELECT $1,unnest($2::bigint[]) ON CONFLICT(live,alert_id) DO UPDATE SET processed=true")
        .bind(s.live).bind(processed).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(())
}
