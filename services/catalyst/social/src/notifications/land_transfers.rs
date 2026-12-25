//! The `land_transfer_received` producer: every Genesis LAND or Estate
//! transfer tells its recipient "Your wallet received Genesis parcel x,y" /
//! "estate #id". The source is the land_authz chain index (its `transfer`
//! events of the LAND and Estate registries), where the old service read the
//! squid's `transfer` table; the producer waits until that index is
//! published (`index_cursor.folded_block`, a completed replay) and never
//! reads past the published block, so a replay or a repair rewind is never
//! announced. The first pass starts at the newest published transfer: the
//! history is never replayed as notifications. Progress is
//! `social.land_transfer_cursor` (one row, the last `(block_number,
//! log_index)` handled). A page advances it in the transaction that queues
//! its notifications. Approval-only progress is a disposable read hint tied
//! to the current publication. The notification id is a uuid v5 of the event
//! position, so a retried page inserts nothing twice.

use std::time::Duration;

use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

use super::store::{NewNotification, insert_notifications_without_wake};
use crate::identity::Address;

pub const KIND: &str = "land_transfer_received";
const PAGE_SIZE: i64 = 200;
const POLL_SECS: u64 = 60;

pub fn notification_id(block_number: i64, log_index: i32) -> Uuid {
    Uuid::new_v5(
        &Uuid::NAMESPACE_OID,
        format!("genesis-land-transfer:{block_number}:{log_index}").as_bytes(),
    )
}

#[derive(sqlx::FromRow)]
struct Registries {
    network: String,
    rewrites: i64,
    cursor_block: Option<i64>,
    cursor_log: Option<i32>,
    needs_page: bool,
    land_registry: String,
    estate_registry: String,
    folded_block: i64,
}

/// Only the current lease holder reuses an empty scan. A rewrite may replace
/// an approval with a transfer at a position we have never delivered.
struct ApprovalTail {
    publication: Registries,
    cursor: (i64, i32),
    through: (i64, i32),
}

impl ApprovalTail {
    fn take_for_owner(
        cached: &mut Option<(Option<u64>, Self)>,
        owner: Option<u64>,
    ) -> Option<Self> {
        cached
            .take()
            .and_then(|(held, hint)| (held == owner).then_some(hint))
    }

    fn matches(&self, current: &Registries) -> bool {
        self.publication.network == current.network
            && self.publication.land_registry == current.land_registry
            && self.publication.estate_registry == current.estate_registry
            && self.publication.rewrites == current.rewrites
            && current.cursor_block.zip(current.cursor_log) == Some(self.cursor)
            && self.through.0 <= current.folded_block
    }
}

#[derive(sqlx::FromRow)]
struct TransferRow {
    block_number: i64,
    log_index: i32,
    block_time: i64,
    token_address: String,
    token_id: String,
    account: Option<String>,
    x: Option<i32>,
    y: Option<i32>,
}

fn is_recipient(address: &str, registries: &Registries) -> bool {
    crate::auth::is_eth_address(address)
        && address != crate::shared::identity::ZERO_ADDRESS
        && address != registries.land_registry
        && address != registries.estate_registry
}

fn metadata(row: &TransferRow, parcel: bool) -> serde_json::Value {
    let x = row.x.map(|v| v.to_string());
    let y = row.y.map(|v| v.to_string());
    let place = if parcel {
        match (&x, &y) {
            (Some(x), Some(y)) => format!("parcel {x},{y}"),
            _ => format!("parcel #{}", row.token_id),
        }
    } else {
        format!("estate #{}", row.token_id)
    };
    json!({
        "title": "LAND received",
        "description": format!("Your wallet received Genesis {place}."),
        "link": "/profile/me/assets",
        "category": if parcel { "parcel" } else { "estate" },
        "tokenId": row.token_id,
        "x": x,
        "y": y,
    })
}

impl Registries {
    // Validate after writing the page, just before commit. A rewind or a
    // registry change invalidates our work. Do not hold up a publication
    // while resolving recipients or writing Social rows.
    async fn still_published(&self, conn: &mut sqlx::PgConnection) -> sqlx::Result<bool> {
        Ok(sqlx::query(
            "SELECT 1 FROM land_authz.index_cursor
             WHERE network = $1 AND land_registry = $2 AND estate_registry = $3
               AND rewrites = $4 AND folded_block >= $5
             FOR SHARE SKIP LOCKED",
        )
        .bind(&self.network)
        .bind(&self.land_registry)
        .bind(&self.estate_registry)
        .bind(self.rewrites)
        .bind(self.folded_block)
        .fetch_optional(conn)
        .await?
        .is_some())
    }
}

/// One pass: every published transfer after the cursor, a page at a time.
/// Returns the notifications inserted.
pub async fn run_once(pool: &PgPool) -> anyhow::Result<u64> {
    scan(pool, &mut None).await
}

async fn scan(pool: &PgPool, tail: &mut Option<ApprovalTail>) -> anyhow::Result<u64> {
    let previous = tail.take();
    let start = previous.as_ref().map(|hint| hint.through);
    // Keep count(*) = 32 and LIMIT 32 in sync. A full prefix cannot rule
    // out transfers farther ahead, so it must trigger a locked page read.
    let registries: Option<Registries> = sqlx::query_as(
        "SELECT i.network, i.rewrites, i.land_registry, i.estate_registry, i.folded_block,
                c.block_number AS cursor_block, c.log_index AS cursor_log,
                (SELECT count(*) = 32 OR COALESCE(bool_or(
                            e.kind = 'transfer' AND e.token_address IN (i.land_registry, i.estate_registry)), false)
                 FROM (SELECT kind, token_address FROM land_authz.authz_event
                       WHERE (block_number, log_index) > (coalesce($1, c.block_number), coalesce($2, c.log_index))
                         AND block_number <= i.folded_block
                       ORDER BY block_number, log_index LIMIT 32) e) AS needs_page
         FROM land_authz.index_cursor i
         LEFT JOIN social.land_transfer_cursor c ON c.id = 1
         WHERE i.folded_block IS NOT NULL ORDER BY i.network LIMIT 1",
    )
    .bind(start.map(|p| p.0))
    .bind(start.map(|p| p.1))
    .fetch_optional(pool)
    .await?;
    let Some(registries) = registries else {
        return Ok(0);
    };
    if registries.cursor_block.is_none() {
        let mut tx = pool.begin().await?;
        sqlx::query(
            "INSERT INTO social.land_transfer_cursor (id, block_number, log_index)
             SELECT 1, coalesce(max(block_number), 0), coalesce(max(log_index), -1)
             FROM (SELECT block_number, log_index FROM land_authz.authz_event
                   WHERE kind = 'transfer' AND block_number <= $1
                   ORDER BY block_number DESC, log_index DESC LIMIT 1) latest
             ON CONFLICT (id) DO NOTHING",
        )
        .bind(registries.folded_block)
        .execute(&mut *tx)
        .await?;
        if registries.still_published(&mut tx).await? {
            tx.commit().await?;
        } else {
            tx.rollback().await?;
        }
        return Ok(0);
    }
    // The prefix and its validation inputs come from the same snapshot.
    // On a mismatch, ignore even a negative probe and read the durable page.
    if !registries.needs_page
        && previous
            .as_ref()
            .is_none_or(|hint| hint.matches(&registries))
    {
        *tail = previous;
        return Ok(0);
    }
    let mut emitted = 0;
    loop {
        let mut txn = pool.begin().await?;
        let (since_block, since_log): (i64, i32) =
            sqlx::query_as("SELECT block_number, log_index FROM social.land_transfer_cursor WHERE id = 1 FOR UPDATE").fetch_one(&mut *txn).await?;
        let rows: Vec<TransferRow> = sqlx::query_as(
            "SELECT e.block_number, e.log_index, e.block_time, e.token_address, e.token_id::text AS token_id, lower(e.account) AS account, \
                    CASE WHEN e.token_address = $4 THEN land_authz.token_x(e.token_id) END AS x, \
                    CASE WHEN e.token_address = $4 THEN land_authz.token_y(e.token_id) END AS y \
             FROM land_authz.authz_event e \
             WHERE (e.block_number, e.log_index) > ($1, $2) AND e.block_number <= $3 \
               AND e.kind = 'transfer' AND e.token_address IN ($4, $5) \
             ORDER BY e.block_number, e.log_index LIMIT $6",
        )
        .bind(since_block)
        .bind(since_log)
        .bind(registries.folded_block)
        .bind(&registries.land_registry)
        .bind(&registries.estate_registry)
        .bind(PAGE_SIZE)
        .fetch_all(&mut *txn)
        .await?;
        let Some(last) = rows.last() else {
            // Recheck for transfers and take the actual last log in one
            // snapshot. A transfer from another registry leaves the tail open.
            let through: Option<(i64, i32)> = sqlx::query_as(
                "SELECT block_number, log_index FROM land_authz.authz_event
                 WHERE (block_number, log_index) > ($1, $2) AND block_number <= $3
                   AND (SELECT block_number FROM land_authz.authz_event
                        WHERE (block_number, log_index) > ($1, $2) AND block_number <= $3
                          AND kind = 'transfer'
                        ORDER BY block_number, log_index LIMIT 1) IS NULL
                 ORDER BY block_number DESC, log_index DESC LIMIT 1",
            )
            .bind(since_block)
            .bind(since_log)
            .bind(registries.folded_block)
            .fetch_optional(&mut *txn)
            .await?;
            if let Some(through) = through
                && registries.still_published(&mut txn).await?
            {
                *tail = Some(ApprovalTail {
                    publication: registries,
                    cursor: (since_block, since_log),
                    through,
                });
            }
            txn.rollback().await?;
            break;
        };
        let (last_block, last_log) = (last.block_number, last.log_index);
        let batch: Vec<NewNotification> = rows
            .iter()
            .filter_map(|row| {
                let recipient = row
                    .account
                    .as_deref()
                    .filter(|a| is_recipient(a, &registries))?;
                let parcel = row.token_address == registries.land_registry;
                Some(NewNotification {
                    id: notification_id(row.block_number, row.log_index),
                    address: Address::parse(recipient).ok()?,
                    kind: KIND.to_string(),
                    metadata: metadata(row, parcel),
                    occurred_at: chrono::DateTime::from_timestamp(row.block_time, 0)
                        .unwrap_or_default()
                        .naive_utc(),
                })
            })
            .collect();
        // With their delivery rows, in the cursor's transaction; a replayed
        // page's ids conflict and insert nothing.
        let inserted = insert_notifications_without_wake(&mut *txn, &batch).await?;
        sqlx::query("UPDATE social.land_transfer_cursor SET block_number = $1, log_index = $2, updated_at = timezone('UTC', now()) WHERE id = 1")
            .bind(last_block)
            .bind(last_log)
            .execute(&mut *txn)
            .await?;
        if !registries.still_published(&mut txn).await? {
            txn.rollback().await?;
            break;
        }
        txn.commit().await?;
        emitted += inserted;
        if rows.len() < crate::casts::page(PAGE_SIZE) {
            break;
        }
    }
    Ok(emitted)
}

pub fn spawn(pool: PgPool, jobs: &crate::jobs::Jobs) {
    let cached = std::sync::Arc::new(parking_lot::Mutex::new(None));
    jobs.register_delivery(
        "land-transfer-notifications",
        crate::jobs::PeriodicCfg::every(Duration::from_secs(POLL_SECS))
            .with_wake(crate::shared::notifications::wake::LAND)
            .with_jitter(Duration::from_secs(10))
            .with_error_backoff(Duration::from_secs(600)),
        move |ctx| {
            let pool = pool.clone();
            let cached = cached.clone();
            async move {
                let owner = ctx.lease().map(|lease| lease.acquisition());
                let mut tail = ApprovalTail::take_for_owner(&mut cached.lock(), owner);
                let emitted = scan(&pool, &mut tail).await?;
                *cached.lock() = tail.map(|hint| (owner, hint));
                if emitted > 0 {
                    tracing::info!(emitted, "LAND transfer notifications emitted");
                    ctx.progress(format!("{emitted} emitted"));
                }
                Ok(())
            }
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_new_acquisition_discards_the_previous_owners_approval_tail() {
        let hint = ApprovalTail {
            publication: Registries {
                network: "ethereum".into(),
                rewrites: 1,
                cursor_block: Some(100),
                cursor_log: Some(0),
                needs_page: false,
                land_registry: "land".into(),
                estate_registry: "estate".into(),
                folded_block: 101,
            },
            cursor: (100, 0),
            through: (101, 32),
        };
        let mut cached = Some((Some(7), hint));
        let current = ApprovalTail::take_for_owner(&mut cached, Some(7)).unwrap();
        assert!(cached.is_none());
        cached = Some((Some(7), current));
        assert!(ApprovalTail::take_for_owner(&mut cached, Some(8)).is_none());
        assert!(cached.is_none());
    }

    async fn wait_for_land_pass(jobs: &crate::jobs::Jobs, after: u64) -> u64 {
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let reports = jobs.report();
                if reports.iter().any(|job| {
                    job.name == "job-wakes" && job.progress.as_deref() == Some("listening")
                }) && let Some(job) = reports
                    .iter()
                    .find(|job| job.name == "notification-dispatch" && job.passes > after)
                {
                    assert_eq!(job.last_error, None);
                    return job.passes;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the LAND worker should wake before its one-minute timer")
    }

    async fn assert_skips_cursor_lock(pool: &PgPool, tail: &mut Option<ApprovalTail>) {
        let mut holder = pool.begin().await.unwrap();
        sqlx::query("SELECT id FROM social.land_transfer_cursor WHERE id = 1 FOR UPDATE")
            .execute(&mut *holder)
            .await
            .unwrap();
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(5), scan(pool, tail))
                .await
                .expect("idle pass should not lock the cursor")
                .unwrap(),
            0
        );
        holder.rollback().await.unwrap();
    }

    #[test]
    fn transfer_id_is_stable_and_unique_per_event() {
        assert_eq!(notification_id(10, 1), notification_id(10, 1));
        assert_ne!(notification_id(10, 1), notification_id(10, 2));
        assert_ne!(notification_id(10, 1), notification_id(11, 1));
    }

    /// On a database of its own (the land_authz cursor row is global):
    /// nothing before the index is published; the first pass starts at the
    /// newest published transfer; later transfers notify their recipient, a
    /// parcel with its coordinates and an estate by id; nothing past the
    /// published block; transfers into the registries and burns notify
    /// nobody; a retried pass inserts nothing twice.
    #[tokio::test]
    async fn published_transfers_notify_their_recipients_once() {
        use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
        let Ok(base_url) = std::env::var("CATALYST_TEST_DATABASE_URL") else {
            return;
        };
        let opts: PgConnectOptions = base_url.parse().unwrap();
        let admin = PgPoolOptions::new()
            .max_connections(1)
            .connect_with(opts.database("postgres"))
            .await
            .unwrap();
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let name = pool.connect_options().get_database().unwrap().to_string();
        let land = "0xf87e31492faf9a91b02ee0deaad50d51d56d5d4d";
        let estate = "0x959e104e1a4db6317fa58f8295f586e1a978c297";
        let wallet = "0x00000000000000000000000000000000000000b0".to_string();
        let parcel_token = "340282366920938463463374607431768211457";
        let base: i64 = 1_000;
        let event = |block: i64,
                     log: i32,
                     token_address: &'static str,
                     token_id: &'static str,
                     to: String| {
            let pool = pool.clone();
            async move {
                sqlx::query(
                    "INSERT INTO land_authz.authz_event (block_number, log_index, block_time, token_address, kind, token_id, account) \
                     VALUES ($1, $2, 1700000000, $3, 'transfer', $4::numeric, $5)",
                )
                .bind(block)
                .bind(log)
                .bind(token_address)
                .bind(token_id)
                .bind(to)
                .execute(&pool)
                .await
                .unwrap();
            }
        };
        event(
            base,
            0,
            land,
            parcel_token,
            "0x00000000000000000000000000000000000000aa".into(),
        )
        .await;
        assert_eq!(
            run_once(&pool).await.unwrap(),
            0,
            "an unpublished index is not read"
        );
        sqlx::query("INSERT INTO land_authz.index_cursor (network, land_registry, estate_registry, last_block, folded_block) VALUES ('ethereum-sepolia', $1, $2, $3, $3)")
            .bind(land)
            .bind(estate)
            .bind(base + 5)
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(
            run_once(&pool).await.unwrap(),
            0,
            "the first pass starts at the newest published transfer"
        );
        // A registry approval alone must skip the cursor lock.
        sqlx::query(
            "INSERT INTO land_authz.authz_event
                (block_number, log_index, block_time, token_address, kind, token_id)
             VALUES ($1, 2, 1700000000, $2, 'approval', 1)",
        )
        .bind(base)
        .bind(land)
        .execute(&pool)
        .await
        .unwrap();
        assert_skips_cursor_lock(&pool, &mut None).await;
        // An unrelated registry and an unpublished transfer are both idle.
        // Hold the cursor from a second session to expose a needless lock.
        event(
            base + 1,
            0,
            "0x1111111111111111111111111111111111111111",
            "42",
            wallet.clone(),
        )
        .await;
        event(base + 9, 0, land, parcel_token, wallet.clone()).await;
        let mut writer = pool.begin().await.unwrap();
        sqlx::query("SELECT id FROM social.land_transfer_cursor WHERE id = 1 FOR UPDATE")
            .execute(&mut *writer)
            .await
            .unwrap();
        // A later log in the seeded block becomes visible only after commit.
        sqlx::query(
            "INSERT INTO land_authz.authz_event (block_number, log_index, block_time, token_address, kind, token_id, account)
             VALUES ($1, 1, 1700000000, $2, 'transfer', $3::numeric, $4)",
        )
        .bind(base).bind(land).bind(parcel_token).bind(&wallet)
        .execute(&mut *writer).await.unwrap();
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), run_once(&pool))
                .await
                .expect("idle pass should not lock the cursor")
                .unwrap(),
            0
        );
        writer.commit().await.unwrap();
        assert_eq!(
            run_once(&pool).await.unwrap(),
            1,
            "the next pass sees the new log in the seeded block"
        );
        event(base + 1, 1, estate, "42", wallet.clone()).await;
        event(base + 2, 0, land, parcel_token, estate.to_string()).await;
        event(
            base + 3,
            0,
            estate,
            "42",
            crate::shared::identity::ZERO_ADDRESS.to_string(),
        )
        .await;
        // A concurrent rewrite holds the publication row. The page is
        // rolled back without waiting for the indexer or moving the cursor.
        let mut rewrite = pool.begin().await.unwrap();
        sqlx::query(
            "UPDATE land_authz.index_cursor SET rewrites = rewrites + 1, folded_block = NULL",
        )
        .execute(&mut *rewrite)
        .await
        .unwrap();
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(5), run_once(&pool))
                .await
                .unwrap()
                .unwrap(),
            0
        );
        rewrite.rollback().await.unwrap();
        assert_eq!(run_once(&pool).await.unwrap(), 1);
        assert_eq!(run_once(&pool).await.unwrap(), 0, "nothing twice");
        let rows: Vec<(serde_json::Value,)> =
            sqlx::query_as("SELECT metadata FROM social.notifications WHERE address = $1 AND type = $2 ORDER BY occurred_at, metadata->>'category' DESC")
                .bind(&wallet)
                .bind(KIND)
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(
            rows[0].0["description"],
            "Your wallet received Genesis parcel 1,1."
        );
        assert_eq!(
            (rows[0].0["x"].as_str(), rows[0].0["y"].as_str()),
            (Some("1"), Some("1"))
        );
        assert_eq!(
            rows[1].0["description"],
            "Your wallet received Genesis estate #42."
        );
        // Every notification carries its delivery decision, as every other
        // producer's does: this type has no email template.
        let deliveries: Vec<(Option<String>, Option<String>)> = sqlx::query_as(
            "SELECT d.state, d.last_error FROM social.notifications n \
             LEFT JOIN social.notification_deliveries d ON d.notification_id = n.id AND d.channel = 'email' \
             WHERE n.address = $1 AND n.type = $2",
        )
        .bind(&wallet)
        .bind(KIND)
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(
            deliveries,
            vec![
                (
                    Some("skipped".to_string()),
                    Some("no email template".to_string())
                );
                2
            ]
        );
        let cursor: (i64, i32) =
            sqlx::query_as("SELECT block_number, log_index FROM social.land_transfer_cursor")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(
            cursor,
            (base + 3, 0),
            "the cursor stops at the published block"
        );
        // A later publication with no hint is recovered by a timer pass.
        // More than one page in a single block exercises the log cursor.
        sqlx::query(
            "INSERT INTO land_authz.authz_event
                (block_number,log_index,block_time,token_address,kind,token_id,account)
             SELECT $1,i,1700000001,$2,'transfer',i,$3 FROM generate_series(1,200) i",
        )
        .bind(base + 9)
        .bind(estate)
        .bind(&wallet)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("UPDATE land_authz.index_cursor SET last_block=$1, folded_block=$1")
            .bind(base + 9)
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(run_once(&pool).await.unwrap(), 201);
        assert_eq!(run_once(&pool).await.unwrap(), 0);

        // Drive the registered worker through PostgreSQL. An early signal
        // cannot make an unpublished transfer eligible.
        let jobs = crate::jobs::Jobs::with_leases(
            pool.clone(),
            crate::jobs::LeaseSettings {
                namespace: format!("land-{}", Uuid::new_v4()),
                ..Default::default()
            },
        )
        .with_first_pass_now(true);
        spawn(pool.clone(), &jobs);
        jobs.start_notification_dispatcher();
        let initial = wait_for_land_pass(&jobs, 0).await;
        event(base + 10, 0, estate, "43", wallet.clone()).await;
        let count = || {
            sqlx::query_scalar::<_, i64>(
                "SELECT count(*) FROM social.notifications WHERE id=$1 AND address=$2 AND type=$3",
            )
            .bind(notification_id(base + 10, 0))
            .bind(&wallet)
            .bind(KIND)
            .fetch_one(&pool)
        };
        crate::jobs::notify(&pool, crate::shared::notifications::wake::LAND).await;
        let early = wait_for_land_pass(&jobs, initial).await;
        assert_eq!(count().await.unwrap(), 0);
        sqlx::query("UPDATE land_authz.index_cursor SET last_block=$1, folded_block=$1")
            .bind(base + 10)
            .execute(&pool)
            .await
            .unwrap();
        crate::jobs::notify(&pool, crate::shared::notifications::wake::LAND).await;
        let published = wait_for_land_pass(&jobs, early).await;
        assert_eq!(count().await.unwrap(), 1);
        crate::jobs::notify(&pool, crate::shared::notifications::wake::LAND).await;
        wait_for_land_pass(&jobs, published).await;
        assert_eq!(count().await.unwrap(), 1);
        assert!(jobs.shutdown(Duration::from_secs(5)).await.is_empty());
        let replacement = "0x1111111111111111111111111111111111111111";
        event(base + 10, 1, replacement, "44", wallet.clone()).await;
        assert_eq!(run_once(&pool).await.unwrap(), 0);
        sqlx::query("UPDATE land_authz.index_cursor SET estate_registry=$1, rewrites=rewrites+1")
            .bind(replacement)
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(
            run_once(&pool).await.unwrap(),
            1,
            "each pass reads the current registries"
        );
        sqlx::query(
            "INSERT INTO land_authz.authz_event
                (block_number,log_index,block_time,token_address,kind,token_id)
             SELECT $1,i,1700000002,$2,'approval',i FROM generate_series(2,65) i",
        )
        .bind(base + 10)
        .bind(land)
        .execute(&pool)
        .await
        .unwrap();
        event(base + 10, 66, replacement, "45", wallet.clone()).await;
        assert_eq!(
            run_once(&pool).await.unwrap(),
            1,
            "the full page finds a transfer beyond the probe"
        );
        // Exactly one full probe of approvals. A concurrent publication
        // prevents caching the tail. A retry must leave durable progress alone.
        sqlx::query(
            "INSERT INTO land_authz.authz_event
                (block_number,log_index,block_time,token_address,kind,token_id)
             SELECT $1,i,1700000003,$2,'approval',i FROM generate_series(67,98) i",
        )
        .bind(base + 10)
        .bind(land)
        .execute(&pool)
        .await
        .unwrap();
        event(base + 11, 0, land, parcel_token, wallet.clone()).await;
        let position = || {
            sqlx::query_as::<_, (i64, i32)>(
                "SELECT block_number, log_index FROM social.land_transfer_cursor WHERE id=1",
            )
            .fetch_one(&pool)
        };
        let mut publisher = pool.begin().await.unwrap();
        sqlx::query("SELECT network FROM land_authz.index_cursor FOR UPDATE")
            .execute(&mut *publisher)
            .await
            .unwrap();
        let mut tail = None;
        assert_eq!(scan(&pool, &mut tail).await.unwrap(), 0);
        assert!(tail.is_none());
        assert_eq!(position().await.unwrap(), (base + 10, 66));
        publisher.rollback().await.unwrap();
        assert_eq!(scan(&pool, &mut tail).await.unwrap(), 0);
        assert_eq!(tail.as_ref().unwrap().through, (base + 10, 98));
        assert_eq!(position().await.unwrap(), (base + 10, 66));
        assert_skips_cursor_lock(&pool, &mut tail).await;

        // A later rewrite replaces one of the scanned approvals. Its recipient
        // must get one notice even though the cached prefix ends beyond it.
        let mut rewrite = pool.begin().await.unwrap();
        sqlx::query(
            "UPDATE land_authz.authz_event SET kind='transfer', account=$1
                     WHERE block_number=$2 AND log_index=73",
        )
        .bind(&wallet)
        .bind(base + 10)
        .execute(&mut *rewrite)
        .await
        .unwrap();
        sqlx::query("UPDATE land_authz.index_cursor SET rewrites=rewrites+1")
            .execute(&mut *rewrite)
            .await
            .unwrap();
        rewrite.commit().await.unwrap();
        assert_eq!(scan(&pool, &mut tail).await.unwrap(), 1);
        assert!(tail.is_none());
        assert_eq!(position().await.unwrap(), (base + 10, 73));
        assert_eq!(run_once(&pool).await.unwrap(), 0);

        event(base + 10, 99, land, parcel_token, wallet.clone()).await;
        assert_eq!(run_once(&pool).await.unwrap(), 1);
        sqlx::query("UPDATE land_authz.index_cursor SET last_block=$1, folded_block=$1")
            .bind(base + 11)
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(run_once(&pool).await.unwrap(), 1);
        assert_eq!(run_once(&pool).await.unwrap(), 0);

        // A transfer from a different registry may become relevant after
        // configuration changes, even beyond a full prefix of approvals.
        sqlx::query(
            "INSERT INTO land_authz.authz_event
                (block_number,log_index,block_time,token_address,kind,token_id)
             SELECT $1,i,1700000004,$2,'approval',i FROM generate_series(1,32) i",
        )
        .bind(base + 11)
        .bind(land)
        .execute(&pool)
        .await
        .unwrap();
        event(base + 11, 33, estate, "46", wallet.clone()).await;
        assert_eq!(run_once(&pool).await.unwrap(), 0);
        assert_eq!(position().await.unwrap(), (base + 11, 0));
        sqlx::query("UPDATE land_authz.index_cursor SET estate_registry=$1, rewrites=rewrites+1")
            .bind(estate)
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(run_once(&pool).await.unwrap(), 1);
        pool.close().await;
        let _ = sqlx::query(sqlx::AssertSqlSafe(format!(
            "DROP DATABASE \"{name}\" WITH (FORCE)"
        )))
        .execute(&admin)
        .await;
    }
}
