//! The common sales prefix. Check each walk's history identity before
//! publishing. A normal advance preserves its identity and covered prefix.
//! A late collection provably created above the marker's block withholds no
//! read; the pass still waits for its intake and then appends its sales.
#[cfg(test)]
mod admission_tests;
mod creators;
mod last_sale;
mod settlements;
pub(crate) use settlements::venue_event;
mod trade_prices;

use std::collections::{BTreeSet, HashMap};

use anyhow::{Context, ensure};
use chrono::{DateTime, NaiveDateTime, Utc};
use sqlx::{FromRow, PgConnection, PgPool, Postgres, Transaction};

use uuid::Uuid;

use super::casts;
use super::chain_walk::{self, ChainNet};
use super::{ethereum_sales, listings, nft_index, sale_history, sales_index, trade_events};
use crate::chain_index::rpc::{BlockHeader, Rpc};

// The input decoder version is independent of how public sales are derived.
pub(super) const PUBLICATION_VERSION: i32 = 5;

const ADMISSION_REFUSALS: dcl_metrics::CounterFamily<2> = dcl_metrics::CounterFamily::new(
    "catalyst_shop_sales_admission_refusals_total",
    "Sales reads refused a network's publication, by the check that refused it.",
    Some(dcl_metrics::Unit::Count),
    &["network", "reason"],
);
pub const FAMILIES: &[dcl_metrics::Descriptor] = &[ADMISSION_REFUSALS.descriptor];

/// Why a read refuses a publication, or why the pass waits: a label of
/// `catalyst_shop_sales_admission_refusals_total`.
type Refusal = &'static str;

/// Limit concurrent response bodies. Keep only decoded evidence for publication.
pub(super) const RPC_READS_IN_FLIGHT: usize = 2;

/// Interrupt reads at the deadline. Once writing, roll back at a safe
/// boundary instead of interrupting a statement or abandoning COMMIT.
const PASS_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(300);

/// How long one scheduled pass goes on to the next window of a replay. The
/// network's sales are withheld until the last one.
const REPLAY_BUDGET: std::time::Duration = std::time::Duration::from_secs(60);

/// Track cancellations and errors as well as successful folds. A dropped
/// transaction can still have server-side rollback work outstanding.
struct FoldTimer {
    started: std::time::Instant,
    network: &'static str,
    committed: bool,
}

impl Drop for FoldTimer {
    fn drop(&mut self) {
        let outcome = if self.committed {
            "committed"
        } else {
            "abandoned"
        };
        sale_history::FOLD_TRANSACTION_SECONDS
            .handle([self.network, outcome])
            .record(self.started.elapsed().as_secs_f64());
    }
}

/// Charge pool waits, SQL and lock contention against the remaining head
/// lag. Never renew from the time of a delayed commit.
struct HeadObservation {
    height: u64,
    at: NaiveDateTime,
    sampled: std::time::Instant,
}

impl HeadObservation {
    async fn read(rpc: &Rpc<'_>) -> anyhow::Result<Self> {
        let sampled = std::time::Instant::now();
        let at = Utc::now().naive_utc();
        Ok(Self {
            height: rpc.head_block().await?,
            at,
            sampled,
        })
    }

    fn fresh(&self, net: ChainNet, to: u64) -> bool {
        let elapsed = self.sampled.elapsed().as_millis() / u128::from(net.min_block_ms());
        let upper = self
            .height
            .saturating_add(u64::try_from(elapsed).unwrap_or(u64::MAX));
        chain_walk::within_publish_lag(net, upper, to)
    }
}

#[test]
fn publication_waits_consume_remaining_sales_lag_before_renewal() {
    for net in ChainNet::ALL {
        let to = 1000;
        let mut observation = HeadObservation {
            height: to + net.confirmations() + net.publish_lag() - 1,
            at: Utc::now().naive_utc(),
            sampled: std::time::Instant::now(),
        };
        assert!(observation.fresh(net, to));
        observation.sampled -= std::time::Duration::from_millis(2 * net.min_block_ms());
        assert!(!observation.fresh(net, to));
    }
}

/// Headers read for this pass. The window end is checked again against
/// the provider before publication, even when every receipt uses that block.
struct FoldReads<'a> {
    rpc: &'a Rpc<'a>,
    wait: &'a ProviderWait,
    headers: HashMap<u64, BlockHeader>,
    retry_until: std::time::Instant,
}

impl FoldReads<'_> {
    /// Allow two full request timeouts for work before deferring expensive
    /// single-call fallback. Already started reads finish and the next fold
    /// can retry unresolved receipts. Mandatory proofs have no such shortcut.
    const RETRY_BUDGET: std::time::Duration = std::time::Duration::from_secs(120);

    async fn missing_headers(
        &self,
        heights: BTreeSet<u64>,
    ) -> anyhow::Result<HashMap<u64, BlockHeader>> {
        let missing: Vec<_> = heights
            .into_iter()
            .filter(|h| !self.headers.contains_key(h))
            .collect();
        let (mut found, _) = self.wait.on(self.rpc.block_headers(&missing)).await?;
        // An unexpected result in a batch must never replace a cached header.
        found.retain(|h, _| missing.binary_search(h).is_ok());
        Ok(found)
    }
}

fn venue_query(
    net: ChainNet,
    from: i64,
    to: i64,
    sql: &'static str,
) -> sqlx::query::Query<'static, Postgres, sqlx::postgres::PgArguments> {
    let orders: Vec<_> = nft_index::deployments::Deployments::mainnet(net)
        .markets
        .iter()
        .map(|d| d.0)
        .collect();
    let trades: Vec<_> = trade_events::marketplaces(net)
        .iter()
        .map(|d| d.0)
        .collect();
    let bid = match net {
        ChainNet::Ethereum => ethereum_sales::ERC721_BID,
        ChainNet::Matic => sales_index::BID_V2_MATIC,
    };
    sqlx::query(sql)
        .bind(net.db_name())
        .bind(from)
        .bind(to)
        .bind(orders)
        .bind(bid)
        .bind(trades)
        .bind(&ethereum_sales::NAME_CONTROLLERS[..])
}

#[derive(FromRow)]
struct Input {
    indexer: String,
    last_block: i64,
    hash: String,
    folded_block: i64,
    folded_at: NaiveDateTime,
    epoch: Uuid,
    revision: i64,
    dirty_from: Option<i64>,
}

#[derive(FromRow, PartialEq, Eq)]
struct InputChange {
    indexer: String,
    base_epoch: Uuid,
    base_revision: i64,
    end_epoch: Uuid,
    end_revision: i64,
    through_block: i64,
    through_hash: Option<String>,
}

async fn changes(conn: &mut PgConnection, net: ChainNet) -> sqlx::Result<Vec<InputChange>> {
    sqlx::query_as("SELECT * FROM shop.sale_input_change WHERE network=$1 ORDER BY indexer")
        .bind(net.db_name())
        .fetch_all(conn)
        .await
}

#[derive(FromRow)]
struct FactoryProof {
    last_block: i64,
    hash: String,
    epoch: Uuid,
    revision: i64,
    required_from: i64,
    required_to: i64,
}

struct Inputs {
    factory: Option<FactoryProof>,
    rows: Vec<Input>,
    late_collections: i64,
    /// The late collections the last publication covered: the count less
    /// the changed keys added, plus those removed.
    covered_collections: i64,
    first_backfill: Option<i64>,
    collection_changes: Vec<String>,
    /// The lowest folded block of `rows`.
    common: i64,
}

impl Inputs {
    fn epochs(&self) -> Vec<Uuid> {
        self.rows.iter().map(|r| r.epoch).collect()
    }

    fn revisions(&self) -> Vec<i64> {
        self.rows.iter().map(|r| r.revision).collect()
    }

    fn reusable_prefix<'a>(
        &self,
        marker: Option<&Marker>,
        changes: &'a [InputChange],
        missing: &BTreeSet<i64>,
        anchors: &mut Vec<(i64, &'a str)>,
    ) -> Result<i64, &'static str> {
        let marker = marker.ok_or("missing_publication")?;
        if !matches!(marker.input_version, 1..=PUBLICATION_VERSION)
            || marker.input_epochs.len() < self.rows.len()
            || marker.input_revisions.len() < self.rows.len()
        {
            return Err("incompatible_publication");
        }
        // An older producer can advance the revision without reading the
        // witness. Only accounting can acknowledge a recorded dispute.
        if changes.iter().any(|change| change.through_hash.is_none()) {
            return Err("boundary_hash_mismatch");
        }
        let mut prefix = marker.block_number.min(self.common);
        if let Some(from) = self.first_backfill {
            prefix = prefix.min(from.checked_sub(1).ok_or("incompatible_publication")?);
        }
        for (i, row) in self.rows.iter().enumerate() {
            let previous = (marker.input_epochs[i], marker.input_revisions[i]);
            if previous == (row.epoch, row.revision) {
                continue;
            }
            let epoch_changed = previous.0 != row.epoch;
            let reason = if epoch_changed {
                "epoch_change"
            } else {
                "revision_without_boundary"
            };
            let witness = changes.iter().find(|c| c.indexer == row.indexer);
            let linked = witness.is_some_and(|c| {
                (c.base_epoch, c.base_revision) == previous
                    && (c.end_epoch, c.end_revision) == (row.epoch, row.revision)
            });
            let has_dirty_bound = !epoch_changed && row.dirty_from.is_some();
            if !linked && !has_dirty_bound {
                return Err(reason);
            }
            // The numeric bound bridges ordinary same-epoch legacy writers.
            // Any still-unacknowledged witness can disprove that prefix.
            if let Some(change) = witness.filter(|c| {
                linked
                    || (c.end_epoch == row.epoch
                        && c.end_revision > previous.1
                        && c.end_revision <= row.revision)
            }) {
                if missing.contains(&change.through_block) {
                    if !has_dirty_bound {
                        return Err("boundary_hash_unavailable");
                    }
                } else {
                    let hash = change.through_hash.as_deref().ok_or(reason)?;
                    anchors.push((change.through_block, hash));
                    prefix = prefix.min(change.through_block);
                }
            }
            // Existing writers record the earliest dirty block for a
            // same-epoch repair, including while upgrading binaries.
            if let Some(from) = row.dirty_from {
                prefix = prefix.min(from.checked_sub(1).ok_or(reason)?);
            }
        }
        Ok(prefix)
    }

    fn cursor_headers(&self) -> impl Iterator<Item = (i64, &str)> {
        self.rows
            .iter()
            .map(|r| (r.last_block, r.hash.as_str()))
            .chain(self.factory.iter().map(|f| (f.last_block, f.hash.as_str())))
    }

    fn covers(&self, marker: &Marker) -> bool {
        self.same_inputs(marker)
            && marker.late_collections == self.late_collections
            && self.collection_changes.is_empty()
    }

    fn same_inputs(&self, marker: &Marker) -> bool {
        matches!(marker.input_version, 1..=PUBLICATION_VERSION)
            && marker.input_epochs.starts_with(&self.epochs())
            && marker.input_revisions.starts_with(&self.revisions())
            && marker.block_number <= self.common
    }

    /// `covers`, except that late collections whose every change is above the
    /// marker's block leave the history through it as it is.
    fn covers_through(&self, marker: &Marker) -> bool {
        self.same_inputs(marker)
            && marker.late_collections == self.covered_collections
            && self
                .first_backfill
                .is_none_or(|first| first > marker.block_number)
    }
}

/// The net count of late collections a changed key `address/current/covered`
/// adds: 1 for an addition, -1 for a removal.
fn added(change: &str) -> i64 {
    let mut parts = change.rsplitn(3, '/');
    let covered = parts.next() != Some("-");
    let current = parts.next() != Some("-");
    i64::from(current) - i64::from(covered)
}

#[derive(FromRow, PartialEq, Eq)]
struct Marker {
    block_number: i64,
    block_hash: String,
    input_version: i32,
    generation: Uuid,
    input_epochs: Vec<Uuid>,
    input_revisions: Vec<i64>,
    late_collections: i64,
    published_at: Option<NaiveDateTime>,
    last_sale_through: Option<i64>,
    last_sale_generation: Option<Uuid>,
}

impl Marker {
    /// Whether `shop.nft_last_sale` was kept for this publication's
    /// generation. Every writer rotates the generation when it replaces
    /// history or corrects a published sale; a writer from before step 0078
    /// does so without touching the table, which then no longer matches.
    fn last_sale_matches(&self) -> bool {
        self.last_sale_through.is_some() && self.last_sale_generation == Some(self.generation)
    }
}

async fn marker(c: &mut PgConnection, net: ChainNet) -> Result<Option<Marker>, sqlx::Error> {
    sqlx::query_as("SELECT * FROM shop.sale_publication WHERE network=$1")
        .bind(net.db_name())
        .fetch_optional(c)
        .await
}

/// Who reads the inputs: a read's admission of the publication through the
/// given block, which withholds on a late collection's intake at or below it,
/// or the pass, which waits for every intake and needs the changes.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Reader {
    Admission(i64),
    Pass,
}

/// A late collection (a watch with a `backfill_from_block`) still owed a
/// backfill or a refold, as `nft_contract_backfill_owed_idx`'s predicate,
/// with `bound` added to it.
fn backfill_owed_sql(bound: &str) -> String {
    format!(
        "EXISTS (SELECT 1 FROM shop.nft_contract WHERE network = $1 AND backfill_from_block IS NOT NULL \
         AND (refold_owed OR ({})){bound})",
        super::nft_index::BACKFILL_PENDING_SQL
    )
}

/// Undiscovered collections the admission probes before it withholds.
const UNDISCOVERED_PROBES: i64 = 16;

/// Changed watches a reader can compare before deferring to the accounting pass.
const CHANGED_PROBES: i64 = 16;

/// The admission's backfill check through `$2`, with the marker's block in
/// the same snapshot: (marker block, late count, earliest changed backfill or
/// -1 if unknown or over the cap, net added, owed at or below `$2`,
/// undiscovered at or below `$2`). Only a factory creation from a healthy
/// collections cursor puts an undiscovered collection above `$2`.
///
/// For a new watch, the timestamp estimate can reach behind the publication.
/// A factory creation above it proves the same address safe for both the
/// changed and owed checks. Never override an existing covered bound. The
/// accounting pass still processes the entire estimated range.
fn admission_backfill_sql() -> String {
    format!(
        include_str!("admission_backfill.sql"),
        changes = CHANGED_PROBES,
        owed = backfill_owed_sql(
            " AND backfill_from_block <= $2 AND NOT EXISTS (SELECT FROM proven p WHERE p.contract_address = nft_contract.contract_address)",
        ),
        probes = UNDISCOVERED_PROBES,
    )
}

/// The pass's backfill tuple in one statement, so a bare pooled connection
/// reads it in one snapshot: the count, whether one is owed, the earliest
/// changed block, and each changed key as `address/current/covered`, in
/// address order. The changed keys drive the joins.
fn pass_backfill_sql() -> String {
    format!(
        "SELECT (SELECT late_collections FROM shop.sale_backfill_state WHERE network = $1), {}, d.first, d.changes \
         FROM (SELECT min(least(k.backfill_from_block, s.backfill_from_block)) AS first, \
                      coalesce(array_agg(c.contract_address || '/' || coalesce(k.backfill_from_block::text, '-') || '/' \
                                         || coalesce(s.backfill_from_block::text, '-') ORDER BY c.contract_address), \
                               '{{}}'::text[]) AS changes \
               FROM shop.sale_backfill_change c \
               LEFT JOIN shop.nft_contract k ON k.network = c.network AND k.contract_address = c.contract_address \
                    AND k.backfill_from_block IS NOT NULL \
               LEFT JOIN shop.sale_covered_collection s ON s.network = c.network AND s.contract_address = c.contract_address \
               WHERE c.network = $1) d",
        backfill_owed_sql("")
    )
}

async fn inputs(
    c: &mut PgConnection,
    net: ChainNet,
    now: DateTime<Utc>,
    through: Option<i64>,
    reader: Reader,
) -> anyhow::Result<Result<Inputs, Refusal>> {
    let rows: Vec<Input> = sqlx::query_as(include_str!("inputs.sql"))
        .bind(net.db_name())
        .bind(net.chain_id())
        .bind(sale_history::VERSION)
        .bind(now.naive_utc())
        .bind(casts::to_i64(
            nft_index::deployments::Deployments::mainnet(net).start,
        )?)
        .bind(
            trade_events::marketplaces(net)
                .iter()
                .map(|d| d.1)
                .min()
                .map(casts::to_i64)
                .context("missing trade deployments")??,
        )
        .fetch_all(&mut *c)
        .await?;
    if !rows
        .iter()
        .map(|r| r.indexer.as_str())
        .eq(sale_history::INPUTS)
    {
        return Ok(Err("inputs"));
    }
    let Some(common) = rows.iter().map(|r| r.folded_block).min() else {
        return Ok(Err("inputs"));
    };
    // The late collections and the covered ones, kept by the triggers of
    // `shop.nft_contract` and `shop.sale_covered_collection`. A network
    // without its state row withholds.
    let (late, covered, first_backfill, collection_changes, owed, undiscovered) = match reader {
        Reader::Admission(through) => {
            type Row = (Option<i64>, Option<i64>, Option<i64>, i64, bool, bool);
            let (marker, late, first, added, owed, undiscovered): Row =
                sqlx::query_as(sqlx::AssertSqlSafe(admission_backfill_sql()))
                    .bind(net.db_name())
                    .bind(through)
                    .fetch_one(&mut *c)
                    .await?;
            if marker != Some(through) {
                return Ok(Err("publication_moved"));
            }
            if first.is_some_and(|first| first <= through) {
                return Ok(Err("changed"));
            }
            (
                late,
                late.map(|l| l - added),
                first,
                Vec::new(),
                owed,
                undiscovered,
            )
        }
        Reader::Pass => {
            let (late, owed, first, changes): (Option<i64>, bool, Option<i64>, Vec<String>) =
                sqlx::query_as(sqlx::AssertSqlSafe(pass_backfill_sql()))
                    .bind(net.db_name())
                    .fetch_one(&mut *c)
                    .await?;
            // A collection created by the nft walk's last block time that the
            // walk has no watch for (`shop.nft_watch_missing`, kept exact by
            // triggers): one probe of its (network, created_at) index.
            let undiscovered: bool = sqlx::query_scalar(UNDISCOVERED_SQL)
                .bind(net.db_name())
                .fetch_one(&mut *c)
                .await?;
            let added: i64 = changes.iter().map(|c| added(c)).sum();
            (
                late,
                late.map(|l| l - added),
                first,
                changes,
                owed,
                undiscovered,
            )
        }
    };
    let (Some(late_collections), Some(covered_collections)) = (late, covered) else {
        return Ok(Err("backfill_state"));
    };
    // A Bought line outside the current catalogue may name a late genuine
    // collection. Only a complete factory walk through that purchase can
    // distinguish it from an unrelated address.
    if owed {
        return Ok(Err("owed"));
    }
    if undiscovered {
        return Ok(Err("undiscovered"));
    }
    let factory = if net == ChainNet::Matic {
        let (needs_issue, first, last): (bool, Option<i64>, Option<i64>) =
            sqlx::query_as(include_str!("store_coverage.sql"))
                .bind(through.unwrap_or(common).min(common))
                .bind(sale_history::VERSION)
                .fetch_one(&mut *c)
                .await?;
        if needs_issue {
            return Ok(Err("store_issue"));
        }
        // Missing and inconsistent proofs both withhold under the same reason.
        async fn factory_proof(
            c: &mut PgConnection,
            now: DateTime<Utc>,
            first: i64,
            last: i64,
            rows: &[Input],
        ) -> anyhow::Result<Option<FactoryProof>> {
            let proof:Option<FactoryProof>=sqlx::query_as("SELECT last_block,last_block_hash AS hash,
                sale_input_epoch AS epoch,reorg_rewinds::bigint AS revision,$4::bigint AS required_from,$2::bigint AS required_to
                FROM shop.chain_cursor WHERE indexer='collections' AND network='matic'
                  AND chain_id=137 AND full_history AND start_block<=$1 AND folded_block>=$2
                  AND folded_at BETWEEN $3::timestamp - interval '30 minutes' AND $3::timestamp + interval '10 minutes' AND last_block_hash IS NOT NULL
                  AND quarantined_at IS NULL AND diverged_at IS NULL AND rebuild_requested_at IS NULL")
                .bind(casts::to_i64(super::collections_index::START_BLOCK)?).bind(last).bind(now.naive_utc()).bind(first)
                .fetch_optional(&mut *c).await?;
            let Some(proof) = proof else {
                return Ok(None);
            };
            if rows.iter().any(|r| {
                r.last_block == proof.last_block && !r.hash.eq_ignore_ascii_case(&proof.hash)
            }) {
                return Ok(None);
            }
            Ok(Some(proof))
        }
        if let (Some(first), Some(last)) = (first, last) {
            let Some(proof) = factory_proof(c, now, first, last, &rows).await? else {
                return Ok(Err("factory"));
            };
            Some(proof)
        } else {
            None
        }
    } else {
        None
    };
    Ok(Ok(Inputs {
        factory,
        rows,
        late_collections,
        covered_collections,
        first_backfill,
        collection_changes,
        common,
    }))
}

pub struct SalesSnapshot {
    pub transaction: Transaction<'static, Postgres>,
    pub expires_at: DateTime<Utc>,
    /// Identity of the published history, stable across append-only advances.
    pub generations: Vec<(ChainNet, Uuid)>,
    pub(crate) published_through: Vec<i64>,
}

/// Readiness and subsequent queries share this read-only transaction. The
/// earliest deadline applies to all requested networks.
pub async fn snapshot(
    pool: &PgPool,
    nets: &[ChainNet],
    now: DateTime<Utc>,
) -> anyhow::Result<Option<SalesSnapshot>> {
    page_snapshot(pool, nets, now, false).await
}

pub(super) async fn page_snapshot(
    pool: &PgPool,
    nets: &[ChainNet],
    now: DateTime<Utc>,
    category: bool,
) -> anyhow::Result<Option<SalesSnapshot>> {
    ensure!(!nets.is_empty(), "a sales snapshot needs a network");
    let mut tx = pool.begin().await?;
    if category {
        // TRUNCATE bypasses MVCC. Before the first snapshot, allow a short
        // autovacuum truncation to finish. Bound waiting on exclusive DDL.
        sqlx::query("SET LOCAL lock_timeout='250ms'")
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "LOCK TABLE shop.sale_asset, shop.sale_execution, shop.sale_payment,
            shop.items, shop.nft_event, shop.v1_royalty_collection, shop.v1_royalty_item,
            shop.sale_category, shop.sale_category_dirty, shop.sale_category_scan, shop.sale_category_item_epoch,
            shop.collections, shop.collection_seed, shop.collection_event,
            shop.mirror_state, shop.collection_projection, shop.sale_publication
            IN ACCESS SHARE MODE",
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query("SET LOCAL lock_timeout TO DEFAULT")
            .execute(&mut *tx)
            .await?;
    }
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        .execute(&mut *tx)
        .await?;
    sqlx::query("SELECT set_config('statement_timeout', $1, true)")
        .bind(format!(
            "{}ms",
            super::nft_reads::READ_STATEMENT_TIMEOUT.as_millis()
        ))
        .execute(&mut *tx)
        .await?;
    let mut deadline = now + chain_walk::READY_WINDOW;
    let mut generations = Vec::with_capacity(nets.len());
    let mut published_through = Vec::with_capacity(nets.len());
    for &net in nets {
        let Some((marker, fresh_until)) = valid(&mut tx, net, now).await? else {
            return Ok(None);
        };
        generations.push((net, marker.generation));
        published_through.push(marker.block_number);
        deadline = deadline.min(fresh_until);
    }
    Ok((now <= deadline).then_some(SalesSnapshot {
        transaction: tx,
        expires_at: deadline,
        generations,
        published_through,
    }))
}

/// `net`'s publication on `c` when it is valid and fresh at `now`, with the
/// instant its inputs keep it fresh until. A refusal is counted by reason.
async fn valid(
    c: &mut PgConnection,
    net: ChainNet,
    now: DateTime<Utc>,
) -> anyhow::Result<Option<(Marker, DateTime<Utc>)>> {
    let admitted = admit(c, net, now).await?;
    if let Err(reason) = admitted {
        ADMISSION_REFUSALS
            .handle([net.db_name(), reason])
            .increment(1);
    }
    Ok(admitted.ok())
}

async fn admit(
    c: &mut PgConnection,
    net: ChainNet,
    now: DateTime<Utc>,
) -> anyhow::Result<Result<(Marker, DateTime<Utc>), Refusal>> {
    let Some(marker) = marker(c, net).await? else {
        return Ok(Err("no_publication"));
    };
    let through = marker.block_number;
    let inputs = match inputs(c, net, now, Some(through), Reader::Admission(through)).await? {
        Ok(inputs) => inputs,
        Err(reason) => return Ok(Err(reason)),
    };
    let Some(at) = marker.published_at else {
        return Ok(Err("unpublished"));
    };
    if inputs.factory.is_some() {
        return Ok(Err("store_lines"));
    }
    if marker.input_version != PUBLICATION_VERSION || !inputs.same_inputs(&marker) {
        return Ok(Err("history"));
    }
    if !inputs.covers_through(&marker) {
        return Ok(Err("late_count"));
    }
    if at > (now + chain_walk::MAX_CLOCK_SKEW).naive_utc() {
        return Ok(Err("unpublished"));
    }
    let earliest = inputs
        .rows
        .iter()
        .map(|r| r.folded_at)
        .fold(at, std::cmp::min);
    let fresh_until = earliest.and_utc() + chain_walk::READY_WINDOW;
    if now > fresh_until {
        return Ok(Err("stale"));
    }
    Ok(Ok((marker, fresh_until)))
}

/// `net`'s publication as a read on `c` may take it at `now`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Published {
    /// The block through which it holds every sale.
    pub through: i64,
    /// Identity of the published history, stable across append-only advances.
    pub generation: Uuid,
    /// The instant its inputs keep it fresh until.
    pub fresh_until: DateTime<Utc>,
}

/// `net`'s publication on `c` when it is valid and fresh at `now`: a read on
/// the caller's own snapshot may take its sales up to its block.
pub async fn published(
    c: &mut PgConnection,
    net: ChainNet,
    now: DateTime<Utc>,
) -> anyhow::Result<Option<Published>> {
    Ok(valid(c, net, now)
        .await?
        .filter(|(_, fresh_until)| now <= *fresh_until)
        .map(|(marker, fresh_until)| Published {
            through: marker.block_number,
            generation: marker.generation,
            fresh_until,
        }))
}

/// Of `nets`, those whose `shop.nft_last_sale` a read on `c` may take at
/// `now`: a valid, fresh publication whose table was built from its input
/// history and reaches its block.
pub async fn last_sale_networks(
    c: &mut PgConnection,
    nets: &[ChainNet],
    now: DateTime<Utc>,
) -> anyhow::Result<Vec<ChainNet>> {
    let mut admitted = Vec::new();
    for &net in nets {
        if let Some((marker, fresh_until)) = valid(c, net, now).await?
            && now <= fresh_until
            && marker.last_sale_matches()
            && marker.last_sale_through >= Some(marker.block_number)
        {
            admitted.push(net);
        }
    }
    Ok(admitted)
}

/// The staged receipt list and the inserting transaction use the same
/// catalogue, deployment filters and range.
fn execution_query(
    net: ChainNet,
    from: i64,
    to: i64,
    sql: &'static str,
) -> sqlx::query::Query<'static, Postgres, sqlx::postgres::PgArguments> {
    let registry_assets: &[&str] = match net {
        ChainNet::Ethereum => &[
            crate::land_authz::LAND_REGISTRY_MAINNET,
            crate::land_authz::ESTATE_REGISTRY_MAINNET,
            nft_index::DCL_REGISTRAR,
        ],
        ChainNet::Matic => &[],
    };
    venue_query(net, from, to, sql)
        .bind(sales_index::STORE_MATIC)
        .bind(registry_assets)
}

pub(super) async fn write_rows(
    c: &mut PgConnection,
    net: ChainNet,
    from: i64,
    to: i64,
) -> anyhow::Result<()> {
    execution_query(net, from, to, concat!(
        "INSERT INTO shop.sale_execution (network, block_number, log_index, tx_hash, venue, kind, block_time) ",
        include_str!("executions.sql")
    ))
        .execute(&mut *c)
        .await?;
    venue_query(
        net,
        from,
        to,
        concat!(
            include_str!("venue_positions.sql"),
            include_str!("legs.sql")
        ),
    )
    .bind(listings::mana_token(net.chain_id()).context("missing MANA deployment")?)
    .execute(&mut *c)
    .await?;
    sqlx::query(
        "UPDATE shop.sale_asset a SET item_id=n.item_id FROM shop.nft n
        WHERE a.network=$1 AND a.block_number>$2 AND a.block_number<=$3 AND a.item_id IS NULL
          AND (a.network,a.contract_address,a.token_id)=(n.network,n.contract_address,n.token_id)
          AND n.item_id IS NOT NULL AND n.minted_block<=a.block_number",
    )
    .bind(net.db_name())
    .bind(from)
    .bind(to)
    .execute(&mut *c)
    .await?;
    Ok(())
}

async fn repair_ids(c: &mut PgConnection, net: ChainNet, through: i64) -> anyhow::Result<()> {
    // The old and new IDs share a unique namespace. Stage the changed rows
    // before exchanging IDs so an old fill cannot occupy another's new ID.
    venue_query(net, -1_i64, through, concat!(
        "CREATE TEMP TABLE sale_id_repair ON COMMIT DROP AS ",
        include_str!("venue_positions.sql"),
        "SELECT a.network,a.block_number,a.log_index,a.ordinal,
                CASE WHEN v.fill IS NOT NULL THEN concat(e.network,'-',e.tx_hash,'-',v.fill,'-',a.ordinal) END AS new_id
         FROM shop.sale_execution e JOIN shop.sale_asset a USING(network,block_number,log_index)
         LEFT JOIN positions v USING(block_number,tx_hash,log_index)
         WHERE e.network=$1 AND e.block_number<=$3
           AND (v.fill IS NULL OR a.public_id<>concat(e.network,'-',e.tx_hash,'-',v.fill,'-',a.ordinal))"
    )).execute(&mut *c).await?;
    ensure!(
        !sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS (SELECT FROM sale_id_repair WHERE new_id IS NULL)"
        )
        .fetch_one(&mut *c)
        .await?,
        "published sale is missing its raw venue event"
    );
    for update in [
        "UPDATE shop.sale_asset a SET public_id='pending/'||a.public_id FROM sale_id_repair r WHERE
         (a.network,a.block_number,a.log_index,a.ordinal)=(r.network,r.block_number,r.log_index,r.ordinal)",
        "UPDATE shop.sale_asset a SET public_id=r.new_id FROM sale_id_repair r WHERE
         (a.network,a.block_number,a.log_index,a.ordinal)=(r.network,r.block_number,r.log_index,r.ordinal)",
    ] {
        sqlx::query(update).execute(&mut *c).await?;
    }
    Ok(())
}

pub(super) async fn rollups(
    c: &mut PgConnection,
    net: ChainNet,
    days: &[i64],
) -> anyhow::Result<()> {
    if days.is_empty() {
        return Ok(());
    }
    // A refold can move an old relationship to another buyer or seller.
    // Its earliest surviving purchase can be outside the days being rebuilt.
    sqlx::query(concat!(
        include_str!("first_purchase_candidates.sql"),
        include_str!("allocated_money.sql"),
        include_str!("repair_first_purchases.sql"),
    ))
    .bind(net.db_name())
    .bind(days)
    .execute(&mut *c)
    .await?;
    const ACCOUNTS: &str =
        "SELECT DISTINCT address FROM shop.sale_account_day WHERE network=$1 AND day=ANY($2)";
    let mut touched: Vec<String> = sqlx::query_scalar(ACCOUNTS)
        .bind(net.db_name())
        .bind(days)
        .fetch_all(&mut *c)
        .await?;
    for clear in [
        "DELETE FROM shop.sale_analytics_day WHERE network=$1 AND day=ANY($2)",
        "DELETE FROM shop.sale_item_day WHERE network=$1 AND day=ANY($2)",
        "DELETE FROM shop.sale_account_day WHERE network=$1 AND day=ANY($2)",
    ] {
        sqlx::query(clear)
            .bind(net.db_name())
            .bind(days)
            .execute(&mut *c)
            .await?;
    }
    sqlx::query(concat!(
        "WITH execution AS MATERIALIZED (SELECT *, block_time/86400*86400 AS day FROM shop.sale_execution
         WHERE network=$1 AND block_time/86400*86400=ANY($2))",
        include_str!("allocated_money.sql"),
        include_str!("rollups.sql")
    ))
        .bind(net.db_name())
        .bind(days)
        .bind(ethereum_sales::BURNING_NAME_CONTROLLER)
        .execute(&mut *c)
        .await?;
    touched.extend(
        sqlx::query_scalar::<_, String>(ACCOUNTS)
            .bind(net.db_name())
            .bind(days)
            .fetch_all(&mut *c)
            .await?,
    );
    touched.sort_unstable();
    touched.dedup();
    sqlx::query("DELETE FROM shop.sale_account_total WHERE network=$1 AND address=ANY($2)")
        .bind(net.db_name())
        .bind(&touched)
        .execute(&mut *c)
        .await?;
    sqlx::query("INSERT INTO shop.sale_account_total(network,currency,address,sales,purchases,spent,gross_sold,net_sold,unknown_proceeds,received,royalties,fees_received)
       SELECT network,currency,address,sum(sales),sum(purchases),sum(spent),sum(gross_sold),sum(net_sold),sum(unknown_proceeds),sum(received),sum(royalties),sum(fees_received)
       FROM shop.sale_account_day WHERE network=$1 AND address=ANY($2) GROUP BY network,currency,address")
      .bind(net.db_name()).bind(touched).execute(&mut *c).await?;
    Ok(())
}

/// One window, with an idle pass run in full.
#[cfg(test)]
pub(super) async fn pass(pool: &PgPool, rpc: &Rpc<'_>, net: ChainNet) -> anyhow::Result<()> {
    let jobs = crate::jobs::Jobs::new();
    let ctx = super::market_tests::job_ctx(&jobs).await;
    let limits = PassLimits {
        reuse: chrono::Duration::zero(),
        ..PassLimits::SCHEDULED
    };
    run_pass(pool, rpc, net, &ctx, limits).await.map(drop)
}

#[cfg(test)]
pub(super) async fn pass_without_retry_budget(
    pool: &PgPool,
    rpc: &Rpc<'_>,
    net: ChainNet,
) -> anyhow::Result<()> {
    let jobs = crate::jobs::Jobs::new();
    let ctx = super::market_tests::job_ctx(&jobs).await;
    let limits = PassLimits {
        retry: std::time::Duration::ZERO,
        reuse: chrono::Duration::zero(),
    };
    run_pass(pool, rpc, net, &ctx, limits).await.map(drop)
}

pub(super) async fn scheduled_pass(
    pool: &PgPool,
    rpc: &Rpc<'_>,
    net: ChainNet,
    ctx: &crate::jobs::JobContext,
) -> anyhow::Result<()> {
    pass_within(pool, rpc, net, ctx, REPLAY_BUDGET).await
}

/// Folds one window, then the next at once while [`run_pass`] has more to do
/// and `budget` has not run out. A window without the lease ends in an error. A
/// request that the provider refuses or leaves unanswered after a finished
/// window ends the pass without one: the next pass meets it in its first
/// window, so the retry wait grows only while no window finishes. A stalled
/// database, and answers that contradict each other, fail the pass.
pub(super) async fn pass_within(
    pool: &PgPool,
    rpc: &Rpc<'_>,
    net: ChainNet,
    ctx: &crate::jobs::JobContext,
    budget: std::time::Duration,
) -> anyhow::Result<()> {
    let started = std::time::Instant::now();
    let mut finished = false;
    loop {
        match run_pass(pool, rpc, net, ctx, PassLimits::SCHEDULED).await {
            Ok(true) if started.elapsed() < budget => finished = true,
            Ok(_) => return Ok(()),
            Err(error) if finished && !ctx.is_cancelled() && provider_failed(&error) => {
                tracing::warn!(network = net.db_name(), error = %format!("{error:#}"), "sales accounting stopped after a finished window; the next pass retries");
                return Ok(());
            }
            Err(error) => return Err(error),
        }
    }
}

fn provider_failed(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        cause.is::<crate::chain_index::rpc::RpcError>()
            || cause.is::<crate::http::jsonrpc::RpcError>()
            || cause.is::<ProviderLate>()
    })
}

/// The evidence ran out of time while it waited for the provider.
#[derive(Debug, thiserror::Error)]
#[error("sales accounting evidence timed out on the provider")]
struct ProviderLate;

/// How many provider calls the evidence waits for.
#[derive(Default)]
struct ProviderWait(std::sync::atomic::AtomicUsize);

impl ProviderWait {
    async fn on<T>(&self, call: impl Future<Output = T>) -> T {
        use std::sync::atomic::Ordering::Relaxed;
        self.0.fetch_add(1, Relaxed);
        let answer = call.await;
        self.0.fetch_sub(1, Relaxed);
        answer
    }

    /// `evidence` within `deadline`. Out of time in SQL or on the pool is a
    /// plain error, not the provider's.
    async fn until<T>(
        &self,
        deadline: tokio::time::Instant,
        evidence: impl Future<Output = anyhow::Result<T>>,
    ) -> anyhow::Result<T> {
        match tokio::time::timeout_at(deadline, evidence).await {
            Ok(evidence) => evidence,
            Err(_) if self.0.load(std::sync::atomic::Ordering::Relaxed) > 0 => {
                Err(ProviderLate.into())
            }
            Err(_) => anyhow::bail!("sales accounting evidence timed out on the database"),
        }
    }
}

#[derive(Clone, Copy)]
struct PassLimits {
    /// How long rejected receipt batches are retried one by one.
    retry: std::time::Duration,
    /// The age up to which a publication with nothing owed stands.
    reuse: chrono::Duration,
}

impl PassLimits {
    const SCHEDULED: Self = Self {
        retry: FoldReads::RETRY_BUDGET,
        reuse: chain_walk::PUBLICATION_REUSE,
    };
}

/// Whether the standing publication serves as well as the one a pass would
/// leave: it covers these inputs, and nothing below or past it is owed.
async fn idle(
    c: &mut PgConnection,
    net: ChainNet,
    start: &Inputs,
    previous: Option<&Marker>,
    pending: &[InputChange],
    reuse: chrono::Duration,
) -> sqlx::Result<bool> {
    let now = Utc::now().naive_utc();
    let Some(standing) = previous.filter(|m| {
        pending.is_empty()
            && start.factory.is_none()
            && start.rows.iter().all(|r| r.dirty_from.is_none())
            && m.input_version == PUBLICATION_VERSION
            && start.covers(m)
            && m.last_sale_matches()
            && m.last_sale_through >= Some(m.block_number)
            && m.published_at
                .is_some_and(|at| at <= now && now - at < reuse)
    }) else {
        return Ok(false);
    };
    let owed: bool = sqlx::query_scalar(include_str!("owed.sql"))
        .bind(net.db_name())
        .bind(standing.block_number)
        .bind(start.common)
        .fetch_one(c)
        .await?;
    Ok(!owed)
}

struct PreparedFold {
    start: Inputs,
    previous: Option<Marker>,
    pending: Vec<InputChange>,
    initial: i64,
    prefix: Result<i64, Refusal>,
    same_history: bool,
    appended: bool,
    from: i64,
    to: i64,
    hash: String,
    creators: creators::Prepared,
    receipts: settlements::Prepared,
    observation: HeadObservation,
}

async fn prepare(
    pool: &PgPool,
    rpc: &Rpc<'_>,
    net: ChainNet,
    limits: PassLimits,
    wait: &ProviderWait,
) -> anyhow::Result<Option<PreparedFold>> {
    let mut c = pool.acquire().await?;
    let Ok(start) = inputs(&mut c, net, Utc::now(), None, Reader::Pass).await? else {
        return Ok(None);
    };
    let previous = marker(&mut c, net).await?;
    let pending = changes(&mut c, net).await?;
    if idle(
        &mut c,
        net,
        &start,
        previous.as_ref(),
        &pending,
        limits.reuse,
    )
    .await?
    {
        return Ok(None);
    }
    drop(c);
    let initial = casts::to_i64(nft_index::deployments::Deployments::mainnet(net).start)? - 1;
    let mut anchors = Vec::new();
    let mut missing = BTreeSet::new();
    let mut prefix = start.reusable_prefix(previous.as_ref(), &pending, &missing, &mut anchors);
    let mut verified_marker = None;
    if prefix.is_ok() && !anchors.is_empty() {
        let retained_marker = previous.as_ref().filter(|m| prefix == Ok(m.block_number));
        if let Some(marker) = retained_marker {
            anchors.push((marker.block_number, &marker.block_hash));
        }
        // At most three input witnesses and one retained marker. Observe
        // each distinct height once; a pruned sibling cannot cause a second
        // provider answer to replace a contradiction already observed.
        let heights: std::collections::BTreeMap<_, _> = anchors.iter().copied().collect();
        for (height, expected) in heights {
            // A missing header cannot reconcile two stored hashes. Include
            // the cursor tips even when the provider serves a stale fork.
            if anchors
                .iter()
                .copied()
                .chain(start.cursor_headers())
                .any(|(h, hash)| h == height && !hash.eq_ignore_ascii_case(expected))
            {
                prefix = Err("boundary_hash_mismatch");
                break;
            }
            match wait.on(rpc.block_header(casts::to_u64(height)?)).await {
                Ok(header) => {
                    if !expected.eq_ignore_ascii_case(&header.hash) {
                        prefix = Err("boundary_hash_mismatch");
                        break;
                    }
                }
                Err(error @ crate::chain_index::rpc::RpcError::BlockUnavailable(_)) => {
                    if retained_marker.is_some_and(|m| m.block_number == height) {
                        return Err(error.into());
                    }
                    missing.insert(height);
                }
                Err(error) => return Err(error.into()),
            }
        }
        if prefix.is_ok() {
            verified_marker = retained_marker.map(|m| m.block_number);
            if !missing.is_empty() {
                prefix =
                    start.reusable_prefix(previous.as_ref(), &pending, &missing, &mut Vec::new());
            }
        }
    }
    let same_history = prefix.is_ok() && previous.as_ref().is_some_and(|m| start.covers(m));
    // Only late collections above the marker changed: this pass appends their
    // sales and replaces nothing it published.
    let appended = !same_history
        && previous
            .as_ref()
            .is_some_and(|m| prefix == Ok(m.block_number) && start.covers_through(m));
    let from = prefix.unwrap_or(initial).max(initial);
    let preserved_marker = previous
        .as_ref()
        .filter(|m| m.block_number == from && Some(from) != verified_marker);
    let limit = start.common.min(from + 250_000);
    // Limit RPC receipt work even in a dense block range. Never split a block.
    let to: i64 = sqlx::query_scalar(include_str!("window.sql"))
        .bind(net.db_name())
        .bind(from)
        .bind(limit)
        .fetch_one(pool)
        .await?;
    ensure!(to >= from, "common sales prefix precedes its start");
    use crate::chain_index::logs::{LogSource, RpcSource};
    ensure!(
        wait.on(RpcSource::new(*rpc).chain_id()).await?.value == net.chain_id_u64(),
        "wrong sales accounting RPC chain"
    );
    let to_block = casts::to_u64(to)?;
    let headers: BTreeSet<u64> = start
        .cursor_headers()
        .map(|(height, _)| height)
        .chain([to])
        .chain(preserved_marker.iter().map(|m| m.block_number))
        .map(casts::to_u64)
        .collect::<Result<_, _>>()?;
    let (mut blocks, _) = wait
        .on(rpc.block_headers(&headers.iter().copied().collect::<Vec<_>>()))
        .await?;
    // Never let a spurious batch result stand in for a later header read.
    blocks.retain(|height, _| headers.contains(height));
    for (height, expected) in start.cursor_headers() {
        ensure!(
            blocks[&casts::to_u64(height)?]
                .hash
                .eq_ignore_ascii_case(expected),
            "sales input is on a different branch"
        );
    }
    if prefix.is_ok() {
        // The window end is chosen after verifying the witnesses. If its
        // batch observes another fork at a shared height, retry the pass.
        for (height, expected) in &anchors {
            if let Some(block) = blocks.get(&casts::to_u64(*height)?) {
                ensure!(
                    block.hash.eq_ignore_ascii_case(expected),
                    "sales witness changed during fold"
                );
            }
        }
    }
    if let Some(m) = preserved_marker {
        ensure!(
            blocks[&casts::to_u64(m.block_number)?]
                .hash
                .eq_ignore_ascii_case(&m.block_hash),
            "sales prefix changed branch"
        );
    }
    let hash = blocks[&to_block].hash.clone();
    let mut reads = FoldReads {
        rpc,
        wait,
        headers: blocks,
        retry_until: std::time::Instant::now() + limits.retry,
    };
    let creators = creators::prepare(pool, &mut reads, net, from, to).await?;
    let receipts = settlements::prepare(pool, &reads, net, from, to).await?;
    // The end witness follows every receipt, header and creator read above.
    // Sample the head only after verifying the witness. While the witness
    // is in flight this prefix may leave the publishable range.
    let point = wait.on(rpc.block_header(to_block)).await?;
    ensure!(
        point.hash.eq_ignore_ascii_case(&hash),
        "sales prefix changed during fold"
    );
    let observation = wait.on(HeadObservation::read(rpc)).await?;
    Ok(Some(PreparedFold {
        start,
        previous,
        pending,
        initial,
        prefix,
        same_history,
        appended,
        from,
        to,
        hash,
        creators,
        receipts,
        observation,
    }))
}

/// Folds one window; whether the inputs, or the ledger that the latest sales
/// still miss, reach past it.
async fn run_pass(
    pool: &PgPool,
    rpc: &Rpc<'_>,
    net: ChainNet,
    ctx: &crate::jobs::JobContext,
    limits: PassLimits,
) -> anyhow::Result<bool> {
    let mana = listings::mana_token(net.chain_id()).context("missing MANA deployment")?;
    let deadline = tokio::time::Instant::now() + PASS_TIMEOUT;
    let wait = ProviderWait::default();
    let stage = async {
        let Some(plan) = prepare(pool, rpc, net, limits, &wait).await? else {
            return Ok(None);
        };
        Ok::<_, anyhow::Error>(Some((plan, pool.acquire().await?)))
    };
    let Some((plan, mut connection)) = ctx.interruptible(wait.until(deadline, stage)).await??
    else {
        return Ok(false);
    };
    let PreparedFold {
        start,
        previous,
        pending,
        initial,
        prefix,
        same_history,
        appended,
        from,
        to,
        hash,
        creators,
        receipts,
        observation,
    } = plan;
    let head = observation.height;
    let to_block = casts::to_u64(to)?;
    let check = || -> anyhow::Result<()> {
        if ctx.is_cancelled() {
            return Err(std::io::Error::from(std::io::ErrorKind::Interrupted).into());
        }
        ensure!(
            tokio::time::Instant::now() < deadline,
            "sales accounting pass timed out"
        );
        Ok(())
    };
    check()?;
    let mut tx = sqlx::Connection::begin(&mut *connection).await?;
    let mut timer = FoldTimer {
        started: std::time::Instant::now(),
        network: net.db_name(),
        committed: false,
    };
    check()?;
    let mut days: Vec<i64> = Vec::new();
    // The block through which `shop.nft_last_sale` holds the ledger. A table
    // without a publication kept for its generation (none yet, its coverage
    // cleared, or a writer from before step 0078 replaced or corrected the
    // published history) is rebuilt from the start.
    let mut last_sale_through = match previous.as_ref().filter(|m| m.last_sale_matches()) {
        Some(m) => m.last_sale_through.unwrap_or(initial).max(initial),
        None => {
            sqlx::query("DELETE FROM shop.nft_last_sale WHERE network=$1")
                .bind(net.db_name())
                .execute(&mut *tx)
                .await?;
            initial
        }
    };
    if !same_history {
        // Capture the old UTC days before the cascading delete. A replacement
        // can move the only purchase to another day, seller or item.
        days = sqlx::query_scalar("WITH removed AS (
            DELETE FROM shop.sale_execution WHERE network=$1 AND block_number>$2 RETURNING block_time)
            SELECT DISTINCT block_time/86400*86400 FROM removed")
            .bind(net.db_name()).bind(from).fetch_all(&mut *tx).await?;
        last_sale::rewind(&mut tx, net, from, mana).await?;
        last_sale_through = last_sale_through.min(from);
    }
    let upgrading_ids = previous.as_ref().is_some_and(|m| m.input_version == 1);
    if upgrading_ids {
        repair_ids(&mut tx, net, from).await?;
    }
    write_rows(&mut tx, net, from, to).await?;
    let (creator_days, corrected_creators) =
        creators::write(&mut tx, creators, net, from, to).await?;
    let (payment_days, corrected_payments, mut receipt_asset_changes) =
        settlements::write(&mut tx, receipts, net, from, to, mana).await?;
    days.extend(creator_days);
    days.extend(payment_days);
    let upgrading_rollups = previous
        .as_ref()
        .is_some_and(|m| matches!(m.input_version, 1 | 2));
    if upgrading_rollups {
        // Canonical rows and receipt evidence survive the rollup upgrade. The
        // publication fence below commits their repaired days and version together.
        let repair_days = sqlx::query_scalar::<_, i64>(concat!(
            "WITH execution AS MATERIALIZED (SELECT *, block_time/86400*86400 AS day
             FROM shop.sale_execution WHERE network=$1)",
            include_str!("allocated_money.sql"),
            "SELECT DISTINCT day FROM classified WHERE NOT allocated
             UNION SELECT DISTINCT a.day FROM priced a WHERE a.venue_kind='trade' AND a.kind='bid'
             UNION SELECT DISTINCT e.day FROM execution e JOIN shop.sale_asset a USING(network,block_number,log_index)
             WHERE a.price>0 AND NOT EXISTS (SELECT FROM classified p WHERE
                (p.network,p.block_number,p.log_index,p.asset_ordinal)=(a.network,a.block_number,a.log_index,a.ordinal))"
        )).bind(net.db_name()).fetch_all(&mut *tx).await?;
        days.extend(repair_days);
    }
    let upgrading_sellers = previous.as_ref().is_some_and(|m| m.input_version < 5);
    if upgrading_sellers {
        // Only trade bids can change seller. Republish their account and
        // first-purchase relationships together with the version fence.
        let bid_days = sqlx::query_scalar::<_, i64>(
            "SELECT DISTINCT e.block_time/86400*86400
            FROM shop.sale_asset a JOIN shop.sale_execution e USING(network,block_number,log_index)
            WHERE a.network=$1 AND a.kind='bid' AND e.kind='trade' AND a.price>0",
        )
        .bind(net.db_name())
        .fetch_all(&mut *tx)
        .await?;
        days.extend(bid_days);
    }
    let upgrading_prices = previous
        .as_ref()
        .is_some_and(|marker| matches!(marker.input_version, 1..=3));
    if upgrading_prices {
        let cleared = trade_prices::clear_unproved(&mut tx, net, from, mana).await?;
        let mut removed_mana = Vec::new();
        for (day, block, log, was_mana) in cleared {
            days.push(day);
            if was_mana {
                removed_mana.push((block, log));
            }
        }
        last_sale::remove_changed(&mut tx, net, &removed_mana).await?;
        receipt_asset_changes.extend(removed_mana);
    }
    days.sort_unstable();
    days.dedup();
    // These checkout providers take custody before delivery. Preserve the
    // immediate beneficiary and the payment sender alongside the public buyer.
    let corrected_buyers: bool = sqlx::query_scalar("WITH delivered AS (
        SELECT a.block_number,a.log_index,a.ordinal,
          (SELECT n.to_address FROM shop.nft_event n WHERE n.network=a.network AND n.contract_address=a.contract_address
            AND n.token_id=a.token_id AND n.block_number=a.block_number AND n.kind='transfer'
            AND n.from_address=a.beneficiary AND n.log_index>a.log_index ORDER BY n.log_index LIMIT 1) AS recipient
        FROM shop.sale_asset a JOIN shop.sale_execution e USING(network,block_number,log_index)
        WHERE a.network=$1 AND e.block_time/86400*86400=ANY($2) AND a.beneficiary=ANY($3)),
        updated AS (
            UPDATE shop.sale_asset a SET buyer=d.recipient FROM delivered d WHERE a.network=$1
              AND (a.block_number,a.log_index,a.ordinal)=(d.block_number,d.log_index,d.ordinal)
              AND d.recipient IS NOT NULL AND a.buyer IS DISTINCT FROM d.recipient
            RETURNING a.block_number)
        SELECT EXISTS(SELECT FROM updated WHERE block_number<=$4)")
        .bind(net.db_name()).bind(&days).bind(&["0xed038688ecf1193f8d9717eb3930f0bf0d745cb4","0xea749fd6ba492dbc14c24fe8a3d08769229b896c"][..])
        .bind(from).fetch_one(&mut *tx).await?;
    rollups(&mut tx, net, &days).await?;
    // A v5 writer still serves and folds this publication. If it appended or
    // corrected sales since our last pass, its day rollups can contain zeros.
    let needs_exclusions: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT FROM shop.sale_publication p WHERE p.network=$1 AND NOT EXISTS (
            SELECT FROM shop.sale_exclusion_coverage c WHERE (c.network,c.block_number,c.generation)=
                (p.network,p.block_number,p.generation)))",
    )
    .bind(net.db_name())
    .fetch_one(&mut *tx)
    .await?;
    if needs_exclusions {
        sqlx::query(concat!(
            "WITH execution AS MATERIALIZED (SELECT *, block_time/86400*86400 AS day FROM shop.sale_execution
             WHERE network=$1 AND block_number<=$2)",
            include_str!("allocated_money.sql"),
            "INSERT INTO shop.sale_analytics_day AS d
                (network,day,currency,sales,volume,name_fees,creator_earnings,venue_fees,store_fees,burn_fees,unknown_splits,unallocated_executions)
             SELECT $1,day,currency,0,0,0,0,0,0,0,0,executions FROM unallocated_by_day
             ON CONFLICT(network,day,currency) DO UPDATE SET unallocated_executions=excluded.unallocated_executions
             WHERE d.unallocated_executions<>excluded.unallocated_executions"
        )).bind(net.db_name()).bind(to).execute(&mut *tx).await?;
    }
    // After every write of the window, the token repairs included. A table
    // behind the ledger (an upgrade, a rebuild) catches up as the windows run.
    let last_sale_to = to.min(last_sale_through.saturating_add(last_sale::WINDOW_BLOCKS));
    last_sale::advance(&mut tx, net, last_sale_through, last_sale_to, mana).await?;
    last_sale_through = last_sale_through.max(last_sale_to);
    // A receipt can price or identify a token below the latest-sale table's
    // block. Recompute the tokens touched by either a receipt or the upgrade.
    last_sale::refresh(
        &mut tx,
        net,
        &receipt_asset_changes,
        last_sale_through,
        mana,
    )
    .await?;
    check()?;
    // Take the same cursor locks used by the owners before visibility.
    // A rewind or a repair committed during the fold changes this comparison.
    sqlx::query("SELECT indexer FROM shop.chain_cursor WHERE network=$1 AND indexer IN ('nft','sales','trade_events','collections') ORDER BY indexer FOR UPDATE")
        .bind(net.db_name()).fetch_all(&mut *tx).await?;
    ensure!(
        changes(&mut tx, net).await? == pending,
        "sales input change proof moved during fold"
    );
    let end = inputs(&mut tx, net, Utc::now(), Some(start.common), Reader::Pass)
        .await?
        .ok()
        .context("sales inputs withdrawn during fold")?;
    ensure!(
        start.epochs() == end.epochs()
            && start.revisions() == end.revisions()
            && start.late_collections == end.late_collections
            && start.collection_changes == end.collection_changes
            && to <= end.common,
        "sales history changed during fold"
    );
    ensure!(
        marker(&mut tx, net).await? == previous,
        "another sales fold committed"
    );
    // The factory attests only to the absence of a creation through the
    // purchased block. Its cursor clips this prefix on rewind and clears it
    // on rebuild. A newly discovered issuer always reopens Issue repair.
    match (&start.factory, &end.factory) {
        (Some(a), Some(b))
            if (a.epoch, a.revision) == (b.epoch, b.revision)
                && a.required_from == b.required_from
                && a.required_to == b.required_to =>
        {
            sqlx::query(
                "UPDATE shop.chain_cursor SET sale_input_version=$1,
                sale_verified_through=CASE WHEN sale_input_version=$1 THEN greatest(sale_verified_through,$2) ELSE $2 END
                WHERE indexer='collections' AND network='matic'",
            )
            .bind(sale_history::VERSION)
            .bind(a.required_to)
            .execute(&mut *tx)
            .await?;
        }
        (None, None) => {}
        _ => anyhow::bail!("store factory history changed during fold"),
    }
    // Acknowledging the earliest affected block is atomic with replacing the
    // suffix and recording the revisions. Owners use the same locked cursors.
    sqlx::query(
        "UPDATE shop.chain_cursor SET sale_dirty_from=NULL WHERE network=$1
        AND indexer IN ('nft','sales','trade_events') AND sale_dirty_from IS NOT NULL",
    )
    .bind(net.db_name())
    .execute(&mut *tx)
    .await?;
    if !pending.is_empty() {
        sqlx::query("DELETE FROM shop.sale_input_change WHERE network=$1")
            .bind(net.db_name())
            .execute(&mut *tx)
            .await?;
    }
    if !start.collection_changes.is_empty() {
        sqlx::query("DELETE FROM shop.sale_covered_collection s WHERE network=$1 AND NOT EXISTS
             (SELECT FROM shop.nft_contract c WHERE c.network=s.network AND c.contract_address=s.contract_address
               AND c.backfill_from_block IS NOT NULL)").bind(net.db_name()).execute(&mut *tx).await?;
        sqlx::query("INSERT INTO shop.sale_covered_collection AS s(network,contract_address,backfill_from_block)
             SELECT network,contract_address,backfill_from_block FROM shop.nft_contract WHERE network=$1 AND backfill_from_block IS NOT NULL
             ON CONFLICT(network,contract_address) DO UPDATE SET backfill_from_block=excluded.backfill_from_block
             WHERE s.backfill_from_block<>excluded.backfill_from_block").bind(net.db_name()).execute(&mut *tx).await?;
    }
    let previously_published = previous
        .as_ref()
        .filter(|_| same_history || appended)
        .and_then(|m| m.published_at);
    let renew = (to == start.common || previously_published.is_some())
        && head >= to_block
        && observation.fresh(net, to_block);
    let published_at = if renew {
        Some(observation.at)
    } else if to < start.common && head >= to_block {
        // This prefix extends the same verified history. Retain its original
        // freshness deadline until a near-head measurement earns a new one.
        previously_published
    } else {
        None
    };
    // Cached reads may lag an append by their TTL. Changes within that
    // prefix and a newly restored publication invalidate those results.
    let replace_generation = (!same_history && !appended)
        || upgrading_prices
        || upgrading_sellers
        || corrected_creators
        || corrected_payments
        || corrected_buyers
        || (previously_published.is_none() && published_at.is_some());
    // The table is kept for the generation this upsert leaves: a new one
    // when the history is replaced or corrected, else the one it keeps.
    sqlx::query("INSERT INTO shop.sale_publication (network,block_number,block_hash,input_version,input_epochs,input_revisions,late_collections,published_at,
            last_sale_through,generation,last_sale_generation)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$10,$11,$11) ON CONFLICT (network) DO UPDATE SET block_number=EXCLUDED.block_number,
        generation=CASE WHEN $9 THEN EXCLUDED.generation ELSE sale_publication.generation END,
        block_hash=EXCLUDED.block_hash,input_version=EXCLUDED.input_version,input_epochs=EXCLUDED.input_epochs,
        input_revisions=EXCLUDED.input_revisions,late_collections=EXCLUDED.late_collections,published_at=EXCLUDED.published_at,
        last_sale_through=EXCLUDED.last_sale_through,
        last_sale_generation=CASE WHEN $9 THEN EXCLUDED.generation ELSE sale_publication.generation END")
        .bind(net.db_name()).bind(to).bind(hash).bind(PUBLICATION_VERSION).bind(start.epochs()).bind(start.revisions())
        .bind(start.late_collections).bind(published_at).bind(replace_generation).bind(last_sale_through)
        .bind(Uuid::new_v4())
        .execute(&mut *tx).await?;
    sqlx::query("INSERT INTO shop.sale_exclusion_coverage AS c(network,block_number,generation)
        SELECT network,block_number,generation FROM shop.sale_publication WHERE network=$1
        ON CONFLICT(network) DO UPDATE SET block_number=excluded.block_number,generation=excluded.generation
        WHERE (c.block_number,c.generation) IS DISTINCT FROM (excluded.block_number,excluded.generation)")
        .bind(net.db_name()).execute(&mut *tx).await?;
    if !days.is_empty() {
        let unknown: i64 = sqlx::query_scalar(concat!(
            include_str!("../sale_reads/seller_evidence.sql"),
            "SELECT count(*) FROM unresolved u JOIN shop.sale_execution e USING(network,block_number,log_index)
             WHERE e.block_time/86400*86400=ANY($2) AND NOT EXISTS (SELECT FROM seller_evidence c
             WHERE (c.network,c.block_number,c.log_index,c.ordinal)=(u.network,u.block_number,u.log_index,u.ordinal))"
        )).bind(&[net.db_name()][..]).bind(&days).fetch_one(&mut *tx).await?;
        if unknown > 0 {
            tracing::warn!(
                network = net.db_name(),
                sales = unknown,
                "published sales with no seller candidate on the refolded days"
            );
        }
    }
    super::creator_rail::publish(&mut tx, net, super::creator_rail::Writer::Sales).await?;
    ctx.check_fence(&mut tx).await?;
    check()?;
    ensure!(
        !renew || observation.fresh(net, to_block),
        "sales publication exceeded its head lag budget"
    );
    tx.commit().await?;
    timer.committed = true;
    drop(timer);
    let reason = prefix.err().or_else(|| {
        (from == initial && previous.as_ref().is_some_and(|m| m.block_number > initial))
            .then_some("no_surviving_prefix")
    });
    if let Some(reason) = reason {
        sale_history::FULL_REPLAYS
            .handle([net.db_name(), reason])
            .increment(1);
    }
    Ok(to < start.common || last_sale_through < to)
}

/// Whether `$1` has a collection created by its nft walk's last block time
/// that the walk has no watch for (`sale_fold::inputs`).
const UNDISCOVERED_SQL: &str = "SELECT coalesce((SELECT min(m.created_at) FROM shop.nft_watch_missing m WHERE m.network = $1) \
     <= (SELECT n.last_block_time FROM shop.chain_cursor n WHERE n.indexer = 'nft' AND n.network = $1), false)";

#[cfg(test)]
mod provider_failure_tests {
    use super::ProviderWait;

    #[tokio::test(start_paused = true)]
    async fn evidence_out_of_time_fails_the_provider_only_while_it_waits_for_it() {
        let pending = std::future::pending::<anyhow::Result<()>>;
        let deadline = tokio::time::Instant::now() + super::PASS_TIMEOUT;
        let wait = ProviderWait::default();
        let late = wait.until(deadline, wait.on(pending())).await.unwrap_err();
        assert!(super::provider_failed(&late), "{late:#}");
        // The database, after an answer of the provider.
        let wait = ProviderWait::default();
        let stalled = async {
            wait.on(async {}).await;
            pending().await
        };
        let late = wait.until(deadline, stalled).await.unwrap_err();
        assert!(!super::provider_failed(&late), "{late:#}");
        // The write phase past the same deadline.
        assert!(!super::provider_failed(&anyhow::anyhow!(
            "sales accounting pass timed out"
        )));
    }
}

#[cfg(test)]
mod undiscovered_tests {
    use sqlx::PgPool;

    /// The anti-join the coverage check read before the set.
    const ANTI_JOIN: &str = "SELECT EXISTS(SELECT FROM shop.collections c JOIN shop.chain_cursor n \
             ON n.network = c.network AND n.indexer = 'nft' \
         WHERE c.network = $1 AND c.created_at <= n.last_block_time AND NOT EXISTS \
             (SELECT FROM shop.nft_contract k WHERE k.network = c.network AND k.contract_address = c.contract_address))";

    async fn both(pool: &PgPool, step: &str) -> [bool; 2] {
        let mut answers = [false; 2];
        for (i, network) in ["matic", "ethereum"].into_iter().enumerate() {
            let check: bool = sqlx::query_scalar(super::UNDISCOVERED_SQL)
                .bind(network)
                .fetch_one(pool)
                .await
                .unwrap();
            let old: bool = sqlx::query_scalar(ANTI_JOIN)
                .bind(network)
                .fetch_one(pool)
                .await
                .unwrap();
            assert_eq!(check, old, "{step}: {network}");
            answers[i] = check;
        }
        answers
    }

    async fn run(pool: &PgPool, sql: &str) {
        sqlx::raw_sql(sqlx::AssertSqlSafe(sql.to_string()))
            .execute(pool)
            .await
            .unwrap();
    }

    async fn cursor(pool: &PgPool, network: &str, time: Option<i64>) {
        sqlx::query(
            "INSERT INTO shop.chain_cursor (indexer, network, start_block, last_block, full_history, last_block_time) \
             VALUES ('nft', $1, 1, 1, true, $2) \
             ON CONFLICT (indexer, network) DO UPDATE SET last_block_time = EXCLUDED.last_block_time",
        )
        .bind(network)
        .bind(time)
        .execute(pool)
        .await
        .unwrap();
    }

    fn collection(network: &str, address: &str, created_at: i64) -> String {
        format!(
            "INSERT INTO shop.collections (network, contract_address, chain_id, name, creator, owner, urn, is_completed, \
                 is_approved, is_editable, created_at, updated_at, reviewed_at, mirrored_at) \
             VALUES ('{network}', '{address}', 1, 'c', '{address}', '{address}', 'urn:{address}', true, true, false, \
                 {created_at}, 0, 0, timezone('UTC', now()))"
        )
    }

    #[tokio::test]
    async fn an_open_account_reader_keeps_the_missing_watch_across_a_reseed() {
        use crate::market::account_listing::{Mode, mode};
        use crate::market::tests::support::OwnDb;

        let Some(db) = OwnDb::create("account_watch_reset").await else {
            return;
        };
        // The index job installs the TRUNCATE guards before any build.
        crate::market::account_listing::install(&db.pool)
            .await
            .unwrap();
        cursor(&db.pool, "matic", Some(100)).await;
        run(
            &db.pool,
            &collection("matic", "0x00000000000000000000000000000000000000a1", 100),
        )
        .await;
        let mut reader = db.pool.begin().await.unwrap();
        sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            .execute(&mut *reader)
            .await
            .unwrap();
        assert!(matches!(
            mode(&mut reader, chrono::Utc::now()).await.unwrap(),
            Mode::Exact("pre_cutover")
        ));

        // The reader has its snapshot and has yet to open the missing-watch table.
        let error = sqlx::query("TRUNCATE shop.nft_watch_missing")
            .execute(&db.pool)
            .await
            .unwrap_err();
        assert_eq!(
            error.as_database_error().unwrap().code().as_deref(),
            Some("55000")
        );

        let mut writer = db.pool.begin().await.unwrap();
        sqlx::raw_sql(
            "DELETE FROM shop.nft_watch_missing;
            INSERT INTO shop.nft_watch_missing(network,contract_address,created_at)
            SELECT c.network,c.contract_address,c.created_at FROM shop.collections c
            WHERE NOT EXISTS (SELECT FROM shop.nft_contract w
                WHERE (w.network,w.contract_address)=(c.network,c.contract_address))",
        )
        .execute(&mut *writer)
        .await
        .unwrap();
        writer.commit().await.unwrap();
        for query in [super::UNDISCOVERED_SQL, ANTI_JOIN] {
            assert!(
                sqlx::query_scalar::<_, bool>(query)
                    .bind("matic")
                    .fetch_one(&mut *reader)
                    .await
                    .unwrap()
            );
        }
        reader.commit().await.unwrap();
        assert_eq!(both(&db.pool, "after reseed").await, [true, false]);
        db.drop().await;
    }

    /// The check reads what the anti-join read, on both networks, around the
    /// nft walk's time: an unwatched collection created at that time counts,
    /// one created after it does not, a watched one never does, and neither
    /// does any collection of a network whose walk has no time.
    #[tokio::test]
    async fn the_check_answers_as_the_anti_join() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let (a, b, e) = (
            "0x00000000000000000000000000000000000000a1",
            "0x00000000000000000000000000000000000000b1",
            "0x00000000000000000000000000000000000000e1",
        );
        assert_eq!(both(&pool, "empty").await, [false, false]);
        run(&pool, &collection("matic", a, 100)).await;
        run(&pool, &collection("ethereum", e, 50)).await;
        assert_eq!(both(&pool, "no walk").await, [false, false]);
        cursor(&pool, "matic", None).await;
        cursor(&pool, "ethereum", None).await;
        assert_eq!(both(&pool, "a walk with no time").await, [false, false]);
        cursor(&pool, "matic", Some(99)).await;
        cursor(&pool, "ethereum", Some(49)).await;
        assert_eq!(both(&pool, "created after the walk").await, [false, false]);
        cursor(&pool, "matic", Some(100)).await;
        assert_eq!(
            both(&pool, "created at the walk's time").await,
            [true, false]
        );
        cursor(&pool, "ethereum", Some(1_000)).await;
        assert_eq!(both(&pool, "both networks").await, [true, true]);
        run(
            &pool,
            &format!("INSERT INTO shop.nft_contract (network, contract_address, walked_from_block) VALUES ('matic', '{a}', 1)"),
        )
        .await;
        assert_eq!(both(&pool, "watched").await, [false, true]);
        run(&pool, &collection("matic", b, 101)).await;
        assert_eq!(both(&pool, "a later one").await, [false, true]);
        cursor(&pool, "matic", Some(101)).await;
        assert_eq!(both(&pool, "the walk reaches it").await, [true, true]);
        run(
            &pool,
            &format!("DELETE FROM shop.collections WHERE contract_address IN ('{b}', '{e}')"),
        )
        .await;
        assert_eq!(both(&pool, "deleted").await, [false, false]);
    }
}

/// A published sales history written directly, for a test of what a reader
/// takes from it rather than of the fold that builds it.
#[cfg(test)]
pub(crate) mod test_support {
    use sqlx::PgPool;

    use super::super::chain_walk::ChainNet;
    use super::super::{listings, sale_history};
    use super::PUBLICATION_VERSION;

    /// Publishes `net`'s sales history through `block`, as a fold that just
    /// ran there would: its three input cursors folded at `block` now (an
    /// existing cursor keeps its position and gains the sales fields), and a
    /// publication over them, at `block` or at the lowest existing cursor's
    /// folded block below it. Returns the published block: the rows at or
    /// below it are the history a reader may take.
    pub async fn publish(pool: &PgPool, net: ChainNet, block: i64) -> i64 {
        sqlx::query(
            "INSERT INTO shop.chain_cursor (indexer, network, chain_id, start_block, last_block, last_block_hash, \
                 full_history, folded_block, folded_at, sale_input_version, sale_verified_through, sale_covered_rewinds) \
             SELECT ix, $1, $2, 1, $3, '0x' || repeat('0', 64), true, $3, timezone('UTC', now()), $4, $3, 0 \
             FROM unnest(ARRAY['nft', 'sales', 'trade_events']) AS ix \
             ON CONFLICT (indexer, network) DO UPDATE SET \
                 chain_id = EXCLUDED.chain_id, full_history = true, \
                 last_block_hash = coalesce(shop.chain_cursor.last_block_hash, EXCLUDED.last_block_hash), \
                 folded_block = coalesce(shop.chain_cursor.folded_block, EXCLUDED.folded_block), \
                 folded_at = EXCLUDED.folded_at, sale_input_version = EXCLUDED.sale_input_version, \
                 sale_verified_through = greatest(shop.chain_cursor.folded_block, EXCLUDED.sale_verified_through), \
                 sale_covered_rewinds = shop.chain_cursor.reorg_rewinds",
        )
        .bind(net.db_name())
        .bind(net.chain_id())
        .bind(block)
        .bind(sale_history::VERSION)
        .execute(pool)
        .await
        .unwrap();
        sqlx::query_scalar::<_, i64>(
            "INSERT INTO shop.sale_publication (network, block_number, block_hash, input_version, input_epochs, \
                 input_revisions, late_collections, published_at) \
             SELECT $1, least($2, min(folded_block)), '0x' || repeat('0', 64), $3, \
                 array_agg(sale_input_epoch ORDER BY indexer), array_agg(sale_history_revision ORDER BY indexer), \
                 (SELECT count(*) FROM shop.nft_contract WHERE network = $1 AND backfill_from_block IS NOT NULL), \
                 timezone('UTC', now()) \
             FROM shop.chain_cursor WHERE network = $1 AND indexer IN ('nft', 'sales', 'trade_events') \
             ON CONFLICT (network) DO UPDATE SET block_number = EXCLUDED.block_number, \
                 input_version = EXCLUDED.input_version, input_epochs = EXCLUDED.input_epochs, \
                 input_revisions = EXCLUDED.input_revisions, late_collections = EXCLUDED.late_collections, \
                 published_at = EXCLUDED.published_at, generation = gen_random_uuid() \
             RETURNING block_number",
        )
        .bind(net.db_name())
        .bind(block)
        .bind(PUBLICATION_VERSION)
        .fetch_one(pool)
        .await
        .unwrap()
    }

    /// The asset kind a sale through `execution` (`store`, `order`, `bid`,
    /// `trade`) carries: a store sale issues the token, a bid's sells it to
    /// the bidder, the others fill an order.
    pub fn asset_kind(execution: &str) -> &'static str {
        match execution {
            "store" => "mint",
            "bid" => "bid",
            _ => "order",
        }
    }

    /// One priced sale of one asset, as the fold writes it.
    #[derive(Clone, Debug)]
    pub struct Sale {
        pub net: ChainNet,
        pub block: i64,
        pub log: i32,
        pub ordinal: i32,
        pub time: i64,
        /// The execution's kind: `store`, `order`, `bid`, `trade` or `name_fee`.
        pub execution: &'static str,
        /// The asset's kind: `mint`, `order` or `bid`.
        pub kind: &'static str,
        pub contract: String,
        pub item_id: Option<String>,
        pub token_id: Option<String>,
        pub price: String,
        /// `None`: the network's MANA.
        pub currency: Option<String>,
        pub buyer: String,
        pub seller: Option<String>,
    }

    pub async fn insert(pool: &PgPool, sale: &Sale) {
        let net = sale.net.db_name();
        let currency = sale
            .currency
            .clone()
            .or_else(|| listings::mana_token(sale.net.chain_id()).map(str::to_string));
        sqlx::query(
            "INSERT INTO shop.sale_execution (network, block_number, log_index, tx_hash, venue, kind, block_time) \
             VALUES ($1, $2, $3, '0x' || lpad(to_hex($2::bigint), 48, '0') || lpad(to_hex($3::int), 16, '0'), $4, $5, $6) \
             ON CONFLICT DO NOTHING",
        )
        .bind(net)
        .bind(sale.block)
        .bind(sale.log)
        .bind("0x0000000000000000000000000000000000000001")
        .bind(sale.execution)
        .bind(sale.time)
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO shop.sale_asset (network, block_number, log_index, ordinal, public_id, beneficiary, kind, \
                 contract_address, token_id, item_id, seller, buyer, price, currency) \
             VALUES ($1, $2, $3, $4, $1 || '-' || $2 || '-' || $3 || '-' || $4, $5, $6, $7, $8::text::numeric, \
                 $9::text::numeric, $10, $5, $11::text::numeric, $12)",
        )
        .bind(net)
        .bind(sale.block)
        .bind(sale.log)
        .bind(sale.ordinal)
        .bind(&sale.buyer)
        .bind(sale.kind)
        .bind(&sale.contract)
        .bind(&sale.token_id)
        .bind(&sale.item_id)
        .bind(&sale.seller)
        .bind(&sale.price)
        .bind(currency)
        .execute(pool)
        .await
        .unwrap();
    }
}
