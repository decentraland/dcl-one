//! The history of an event an Ethereum walk began to read after its cursor
//! had passed older blocks. Each published pass reads one bounded window of
//! it with the walk's spare requests, until the archive meets the walk.
//!
//! `shop.worker_progress` keeps one row per archive, at scope 1: read through
//! `position`, owed through `ceiling`. `key_ceiling` holds the forward block
//! and hash, `key_position` the archive predecessor's hash and the rewind
//! count that justified the prefix. A row that does not explain the cursor, as
//! after a writer that advances only the cursor, reopens the whole repair.

use std::sync::Arc;
use std::time::Duration;

use anyhow::ensure;
use serde_json::json;
use sqlx::{PgConnection, PgPool};

use super::casts;
use super::chain_walk::{self, ChainNet, LogGroup, LogSource, Owner};
use crate::chain_index::rpc::{BlockHeader, RpcLog};

pub(super) struct Archive<T> {
    pub worker: &'static str,
    /// The walk whose cursor the archive ends at.
    pub indexer: &'static str,
    /// What its errors call it.
    pub name: &'static str,
    /// The emitter and its deployment block.
    pub emitter: &'static str,
    pub deployment: i64,
    pub topics: &'static [&'static str],
    /// Treats a log it cannot decode as the forward walk does.
    pub decode: fn(&RpcLog, i64) -> anyhow::Result<Option<T>>,
    /// CTEs that run with each write (`$4` the previous checkpoint) and each
    /// read of the row.
    pub on_record: &'static str,
    pub on_read: &'static str,
}

/// What an archive still owes, `(position, ceiling]`.
#[derive(sqlx::FromRow)]
pub(super) struct Owed {
    pub position: i64,
    pub ceiling: i64,
    position_hash: Option<String>,
    pub rewinds: i32,
}

/// One window read against the published cursor `tip`.
pub(super) struct Window<T> {
    tip: (i64, String),
    lower: BlockHeader,
    pub end: BlockHeader,
    pub rows: Vec<T>,
    pub requests: usize,
}

/// How long one window's reads may take. A test's endpoint is local.
pub(super) const READ_TIME_LIMIT: Duration = Duration::from_secs(if cfg!(test) { 3 } else { 30 });

/// The full windows read in a row before a narrowed one is doubled.
const FULL_BEFORE_WIDER: u32 = 4;

/// How many blocks the archive of one held projection asks for at a time,
/// kept in memory: a window that runs into [`READ_TIME_LIMIT`] is halved, or
/// every pass would ask for the same one again.
#[derive(Clone, Debug, Default)]
pub struct ArchiveWidth(Arc<parking_lot::Mutex<Option<(u64, u32)>>>);

impl ArchiveWidth {
    fn of(&self, window_blocks: u64) -> u64 {
        self.0
            .lock()
            .map_or(window_blocks, |(width, _)| width.min(window_blocks))
    }

    fn timed_out(&self, asked: u64) {
        *self.0.lock() = Some(((asked / 2).max(1), 0));
    }

    fn read(&self, got: u64) {
        let mut narrowed = self.0.lock();
        if let Some((width, full)) = narrowed.as_mut().filter(|(width, _)| got >= *width) {
            *full += 1;
            if *full == FULL_BEFORE_WIDER {
                (*width, *full) = (width.saturating_mul(2), 0);
            }
        }
    }
}

/// Owners compare by what they hold, not by what their archive remembers.
impl PartialEq for ArchiveWidth {
    fn eq(&self, _: &Self) -> bool {
        true
    }
}

impl Eq for ArchiveWidth {}

impl<T> Window<T> {
    pub fn completes(&self, owed: &Owed) -> bool {
        u64::try_from(owed.ceiling).ok() == Some(self.end.number)
    }
}

impl<T> Archive<T> {
    /// The forward window and its marker commit together.
    pub async fn record(
        &self,
        conn: &mut PgConnection,
        previous: (i64, Option<&str>),
        next: (i64, Option<&str>),
    ) -> sqlx::Result<()> {
        let checkpoint = |(block, hash): (i64, Option<&str>)| {
            [block.to_string(), hash.unwrap_or_default().to_owned()]
        };
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "{}INSERT INTO shop.worker_progress AS p (worker, scope, position, ceiling, key_position, key_ceiling)
             SELECT $1, 1, least($2::bigint - 1, $3), $3, ARRAY[NULL::text, c.reorg_rewinds::text], $5
             FROM shop.chain_cursor c WHERE c.indexer=$6 AND c.network='ethereum'
             ON CONFLICT (worker, scope) DO UPDATE SET (position, ceiling, key_position, key_ceiling) = (
                 SELECT CASE WHEN covered THEN p.position ELSE EXCLUDED.position END,
                        CASE WHEN covered THEN p.ceiling ELSE EXCLUDED.ceiling END,
                        CASE WHEN covered THEN p.key_position ELSE EXCLUDED.key_position END,
                        EXCLUDED.key_ceiling
                 FROM (SELECT p.key_ceiling=$4 AND p.key_position[2]=EXCLUDED.key_position[2] AS covered) proof
             )",
            self.on_record
        )))
        .bind(self.worker)
        .bind(self.deployment)
        .bind(previous.0.max(0))
        .bind(checkpoint(previous).as_slice())
        .bind(checkpoint(next).as_slice())
        .bind(self.indexer)
        .execute(conn)
        .await?;
        Ok(())
    }

    /// The marker after the walk rewinds to `to`, in its transaction. Only a
    /// marker that explains the cursor keeps its prefix; the walker counts the
    /// rewind in this transaction after the cleanup. True when the rewind
    /// completes an open repair.
    pub async fn rewind(&self, conn: &mut PgConnection, to: i64) -> sqlx::Result<bool> {
        let completed: Option<bool> = sqlx::query_scalar(
            "WITH retained AS (
                SELECT p.position < p.ceiling AND p.position >= $2 AS completed,
                       (c.reorg_rewinds + 1)::text AS next_rewind,
                       (SELECT block_hash FROM shop.chain_checkpoint
                        WHERE indexer=c.indexer AND network=c.network AND block_number=$2) AS kept_hash
                FROM shop.worker_progress p JOIN shop.chain_cursor c
                  ON p.key_ceiling=ARRAY[c.last_block::text, coalesce(c.last_block_hash, '')]
                 AND p.key_position[2]=c.reorg_rewinds::text
                WHERE p.worker=$1 AND p.scope=1 AND c.indexer=$3 AND c.network='ethereum'
                FOR UPDATE OF p
             )
             UPDATE shop.worker_progress p SET
               key_position=ARRAY[CASE WHEN p.position <= $2 THEN p.key_position[1] END, r.next_rewind],
               position=least(p.position,greatest($2,0)), ceiling=least(p.ceiling,greatest($2,0)),
               key_ceiling=ARRAY[$2::bigint::text, coalesce(r.kept_hash,'')]
             FROM retained r WHERE p.worker=$1 AND p.scope=1 RETURNING r.completed",
        )
        .bind(self.worker)
        .bind(to)
        .bind(self.indexer)
        .fetch_optional(conn)
        .await?;
        Ok(completed == Some(true))
    }

    /// What is owed below the published cursor, `None` once complete. Without
    /// a marker that explains the cursor, that is the whole archive.
    pub async fn owed(&self, pool: &PgPool, owner: &Owner) -> anyhow::Result<Option<Owed>> {
        let sql = format!(
            "{}SELECT position, ceiling, key_position[1] AS position_hash, c.reorg_rewinds AS rewinds
             FROM shop.worker_progress p JOIN shop.chain_cursor c
             ON p.key_ceiling = ARRAY[c.last_block::text, coalesce(c.last_block_hash, '')]
             AND p.key_position[2]=c.reorg_rewinds::text
             WHERE worker = $1 AND scope = 1 AND c.indexer=$2 AND c.network='ethereum' AND c.chain_id=1",
            self.on_read
        );
        let marker = || {
            sqlx::query_as::<_, Owed>(sqlx::AssertSqlSafe(sql.clone()))
                .bind(self.worker)
                .bind(self.indexer)
        };
        let owed = match marker().fetch_optional(pool).await? {
            Some(owed) => owed,
            None => {
                let mut tx = pool.begin().await?;
                let (block, hash): (i64, Option<String>) = sqlx::query_as(
                    "SELECT last_block, last_block_hash FROM shop.chain_cursor WHERE indexer=$1 AND network='ethereum'
                     AND chain_id=1 AND folded_block=last_block FOR UPDATE",
                )
                .bind(self.indexer)
                .fetch_one(&mut *tx)
                .await?;
                let tip = (block, hash.as_deref());
                self.record(&mut tx, tip, tip).await?;
                let owed = marker().fetch_one(&mut *tx).await?;
                owner.check(&mut tx).await?;
                tx.commit().await?;
                owed
            }
        };
        Ok((owed.position < owed.ceiling).then_some(owed))
    }

    /// Reads the next window. No transaction stays open while the archive
    /// answers. `remaining` bounds the per-event header reads, beside the
    /// requests of the bracket around them.
    pub async fn read(
        &self,
        pool: &PgPool,
        source: &dyn LogSource,
        owner: &Owner,
        owed: &Owed,
        window_blocks: u64,
        remaining: usize,
    ) -> anyhow::Result<Window<T>> {
        let tip: (i64, String) = sqlx::query_as(
            "SELECT last_block, last_block_hash FROM shop.chain_cursor WHERE indexer=$4 AND network='ethereum'
             AND folded_block=last_block AND last_block >= $1 AND owner_generation=$2 AND reorg_rewinds=$3 AND chain_id=1
             AND last_block_hash IS NOT NULL AND quarantined_at IS NULL",
        )
        .bind(owed.ceiling)
        .bind(owner.generation)
        .bind(owed.rewinds)
        .bind(self.indexer)
        .fetch_one(pool)
        .await?;
        let position = casts::to_u64(owed.position)?;
        let width = owner.archive_width.of(window_blocks);
        let to = casts::to_u64(owed.ceiling)?.min(position.saturating_add(width));
        let read = self.read_window(source, tip, owed, to, remaining);
        let Ok(window) = tokio::time::timeout(READ_TIME_LIMIT, read).await else {
            owner.archive_width.timed_out(to - position);
            anyhow::bail!(
                "{} archive timed out at {} blocks",
                self.name,
                to - position
            );
        };
        let window = window?;
        owner
            .archive_width
            .read(window.end.number.saturating_sub(position));
        Ok(window)
    }

    /// Checks the window against its predecessor and the published cursor.
    /// The endpoint can shorten the requested range, so the hash at the
    /// actual end is the next window's predecessor.
    async fn read_window(
        &self,
        source: &dyn LogSource,
        tip: (i64, String),
        owed: &Owed,
        to: u64,
        remaining: usize,
    ) -> anyhow::Result<Window<T>> {
        let name = self.name;
        let (block, position) = (casts::to_u64(tip.0)?, casts::to_u64(owed.position)?);
        let chain = source.chain_id().await?;
        ensure!(
            chain.value == ChainNet::Ethereum.chain_id_u64(),
            "{name} requires Ethereum mainnet"
        );
        // Asked first, so a refused repair does not read a window.
        let asked = chain_walk::require_old_logs(source, name, position + 1, to).await?;
        let before = source.header(block).await?;
        ensure!(
            before.value.hash.eq_ignore_ascii_case(&tip.1),
            "{name} checkpoint diverged"
        );
        let lower = source.header(position).await?;
        ensure!(
            owed.position_hash
                .as_ref()
                .is_none_or(|h| h.eq_ignore_ascii_case(&lower.value.hash)),
            "{name} predecessor changed"
        );
        let upper = source.header(to).await?;
        let group = [LogGroup {
            addresses: vec![self.emitter.into()],
            topics: json!([self.topics]),
        }];
        let mut chunk = 1;
        let window = source.window(position + 1, to, &group, &mut chunk).await?;
        source.lane_read();
        // A provider can briefly return logs from another branch between equal
        // endpoint headers. Check each event block and take its canonical time.
        // In a dense window, persist a shorter prefix to bound these reads.
        let mut rows = Vec::new();
        let mut event_requests = 0;
        let mut reached_block = window.reached;
        for (i, logs) in window
            .logs
            .chunk_by(|a, b| chain_walk::log_position(a).0 == chain_walk::log_position(b).0)
            .enumerate()
        {
            let number = casts::to_u64(chain_walk::log_position(&logs[0]).0)?;
            if i == remaining {
                reached_block = number - 1;
                break;
            }
            let header = source.header(number).await?;
            event_requests += header.requests;
            for log in logs {
                ensure!(
                    log.block_hash
                        .as_deref()
                        .is_some_and(|h| h.eq_ignore_ascii_case(&header.value.hash)),
                    "{name} event is missing its canonical block hash"
                );
                rows.extend((self.decode)(log, header.value.timestamp)?);
            }
        }
        let reached = source.header(reached_block).await?;
        let mut end_requests = reached.requests;
        let mut upper_after = reached.value.clone();
        if reached_block != to {
            // The next window starts from this hash, which no read before it confirmed.
            let again = source.header(reached_block).await?;
            ensure!(
                reached.value.same_block(&again.value),
                "the end of a shortened {name} window answered two hashes or times"
            );
            let end = source.header(to).await?;
            end_requests += again.requests + end.requests;
            upper_after = end.value;
        }
        let lower_after = source.header(position).await?;
        ensure!(
            lower.value.same_block(&lower_after.value) && upper.value.same_block(&upper_after),
            "{name} window bounds changed"
        );
        let after = source.header(block).await?;
        ensure!(
            before.value.same_block(&after.value),
            "chain changed during {name}"
        );
        let requests = chain.requests
            + before.requests
            + lower.requests
            + upper.requests
            + asked
            + window.requests
            + event_requests
            + end_requests
            + lower_after.requests
            + after.requests;
        Ok(Window {
            tip,
            lower: lower.value,
            end: reached.value,
            rows,
            requests,
        })
    }

    /// Locks the cursor before the marker, as the forward commit does, and
    /// refuses a window whose cursor moved during its reads or whose bounds
    /// disagree with a recovery point. Old bounds may have aged out of the
    /// walk's 64.
    pub async fn hold(
        &self,
        conn: &mut PgConnection,
        owner: &Owner,
        owed: &Owed,
        window: &Window<T>,
    ) -> anyhow::Result<()> {
        let current: (i64, String) = sqlx::query_as(
            "SELECT last_block,last_block_hash FROM shop.chain_cursor WHERE indexer=$5 AND network='ethereum'
             AND folded_block=last_block AND last_block=$1 AND last_block_hash=$2 AND owner_generation=$3
             AND reorg_rewinds=$4 AND chain_id=1 AND quarantined_at IS NULL FOR UPDATE",
        )
        .bind(window.tip.0)
        .bind(&window.tip.1)
        .bind(owner.generation)
        .bind(owed.rewinds)
        .bind(self.indexer)
        .fetch_one(&mut *conn)
        .await?;
        ensure!(
            current == window.tip,
            "published cursor changed during {}",
            self.name
        );
        let conflicts: bool = sqlx::query_scalar(
            "SELECT EXISTS (
            SELECT 1 FROM shop.chain_checkpoint WHERE indexer=$5 AND network='ethereum'
            AND ((block_number=$1 AND block_hash<>$2) OR (block_number=$3 AND block_hash<>$4)))",
        )
        .bind(owed.position)
        .bind(&window.lower.hash)
        .bind(casts::to_i64(window.end.number)?)
        .bind(&window.end.hash)
        .bind(self.indexer)
        .fetch_one(conn)
        .await?;
        ensure!(
            !conflicts,
            "{} disagrees with a retained checkpoint",
            self.name
        );
        Ok(())
    }

    /// Moves the marker to the window's end.
    pub async fn advance(
        &self,
        conn: &mut PgConnection,
        owed: &Owed,
        window: &Window<T>,
    ) -> anyhow::Result<()> {
        let advanced = sqlx::query(
            "UPDATE shop.worker_progress SET position=$4, key_position[1]=$5
            WHERE worker=$1 AND scope=1 AND position=$2 AND ceiling=$3 AND key_position[2]=$6::integer::text",
        )
        .bind(self.worker)
        .bind(owed.position)
        .bind(owed.ceiling)
        .bind(casts::to_i64(window.end.number)?)
        .bind(&window.end.hash)
        .bind(owed.rewinds)
        .execute(conn)
        .await?;
        ensure!(advanced.rows_affected() == 1, "{} range changed", self.name);
        Ok(())
    }
}
