//! Classify old provider versions without withdrawing the current registry.
//! Checkpoints near the head are the only ones kept, so an old event has none
//! of its own. The archive must hold every one in the window, at its provider
//! and block time and with a review's own approval and root, in blocks whose
//! headers match the logs, between two reads of the published tip.

use std::time::Duration;

use anyhow::{Context, ensure};
use sqlx::PgPool;

use super::{Change, LogSource, Owner, ThirdPartyRegistryIndex, decode, log_group, valid_id};
use crate::chain_index::rpc::RpcError;
use crate::market::chain_walk::{ChainIndex, Fenced, INDEXER_THIRD_PARTY_REGISTRY, log_position};
use crate::market::sale_history::{RepairAttempt, error_requests, remember_upper};

/// The walk waits for a run's reads.
const READ_TIMEOUT: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 30 });

pub(super) async fn backfill_reviews(
    index: ThirdPartyRegistryIndex,
    pool: &PgPool,
    source: &dyn LogSource,
    owner: &Owner,
    window_blocks: u64,
    remaining: usize,
) -> anyhow::Result<usize> {
    if remaining < 4 {
        return Ok(0);
    }
    let Some((head, hash, from, upper)) = sqlx::query_as::<_, (i64, String, i64, Option<i64>)>(
        "SELECT p.block_number,p.block_hash,old.block_number,c.sale_repair_upper
         FROM shop.chain_cursor c
         JOIN shop.chain_checkpoint p ON (p.indexer,p.network,p.block_number)=(c.indexer,c.network,c.folded_block)
         CROSS JOIN LATERAL (
             SELECT block_number FROM shop.third_party_registry_event
             WHERE is_review IS NULL AND block_number<=p.block_number ORDER BY block_number LIMIT 1
         ) old
         WHERE c.indexer=$1 AND c.network='matic' AND c.chain_id=$2 AND c.full_history
           AND c.quarantined_at IS NULL AND c.diverged_at IS NULL AND c.rebuild_requested_at IS NULL",
    )
    .bind(INDEXER_THIRD_PARTY_REGISTRY)
    .bind(index.chain_id())
    .fetch_optional(pool)
    .await?
    else {
        return Ok(0);
    };
    let from = u64::try_from(from)?;
    let mut used = 0;
    let full = from
        .saturating_add(window_blocks.saturating_sub(1))
        .min(u64::try_from(head)?);
    // The last run left a narrower end for this range when its reads were cut,
    // or when it asked for less itself. The sales repair uses the same column
    // on its own cursors.
    let to = upper
        .and_then(|upper| u64::try_from(upper).ok())
        .filter(|upper| *upper >= from)
        .map_or(full, |upper| upper.min(full));
    let window = (from, to, full, remaining);
    match classify(index, pool, source, owner, (head, hash), window, &mut used).await {
        Ok(()) => Ok(used),
        Err(error) => {
            let requests = used + error_requests(&error);
            Err(error.context(RepairAttempt {
                repair: "registry review",
                from,
                requests,
            }))
        }
    }
}

/// The versions an archive window holds through `reached`, a column each.
#[derive(Default)]
struct Archived {
    /// Where the log read ended. The request budget can end `reached` before.
    answered: u64,
    reached: u64,
    blocks: Vec<i64>,
    logs: Vec<i32>,
    ids: Vec<String>,
    /// What each review sets. Another event has no approval.
    approvals: Vec<Option<bool>>,
    roots: Vec<Option<String>>,
    times: Vec<i64>,
}

/// Keep a narrower end for the next run. The caller reports the read that was
/// cut, so only a lost lease is an error here.
async fn narrow(
    pool: &PgPool,
    owner: &Owner,
    from: u64,
    to: u64,
    upper: u64,
) -> anyhow::Result<()> {
    match remember_upper(pool, owner, from, to, upper).await {
        Err(error)
            if !error
                .chain()
                .any(|cause| cause.downcast_ref::<Fenced>().is_some()) =>
        {
            tracing::warn!(from, upper, error = %format!("{error:#}"), "registry review repair: the narrower range was not kept");
            Ok(())
        }
        kept => kept,
    }
}

/// One window, its requests added to `used`. When its reads are cut, the next
/// run takes a narrower one, and each answer lets the next one grow again.
async fn classify(
    index: ThirdPartyRegistryIndex,
    pool: &PgPool,
    source: &dyn LogSource,
    owner: &Owner,
    (head, hash): (i64, String),
    (from, to, full, remaining): (u64, u64, u64, usize),
    used: &mut usize,
) -> anyhow::Result<()> {
    let anchor = (u64::try_from(head)?, hash.as_str());
    let reads = read(index, source, anchor, (from, to, remaining), used);
    let found = match tokio::time::timeout(READ_TIMEOUT, reads).await {
        Ok(Err(error)) => {
            if let Some(RpcError::Budget { upper, .. }) = error.downcast_ref() {
                narrow(pool, owner, from, to, *upper).await?;
            }
            return Err(error);
        }
        Ok(found) => found?,
        Err(late) => {
            narrow(pool, owner, from, to, to).await?;
            return Err(late).context("registry review reads timed out");
        }
    };

    let mut tx = pool.begin().await?;
    let anchored: bool = sqlx::query_scalar(
        "SELECT EXISTS (
           SELECT 1 FROM shop.chain_cursor c
           JOIN shop.chain_checkpoint p ON (p.indexer,p.network,p.block_number)=(c.indexer,c.network,c.folded_block)
           WHERE c.indexer=$1 AND c.network='matic' AND p.block_number=$2 AND p.block_hash=$3
             AND c.quarantined_at IS NULL AND c.diverged_at IS NULL AND c.rebuild_requested_at IS NULL
           FOR UPDATE OF c
         )",
    )
    .bind(INDEXER_THIRD_PARTY_REGISTRY)
    .bind(head)
    .bind(hash)
    .fetch_one(&mut *tx)
    .await?;
    ensure!(
        anchored,
        "registry review publication changed during repair"
    );
    let missing: Option<(i64, i32)> = sqlx::query_as(
        "WITH fixed AS (
             UPDATE shop.third_party_registry_event e SET is_review=a.approved IS NOT NULL
             FROM unnest($1::bigint[],$2::integer[],$3::text[],$4::boolean[],$5::text[],$6::bigint[])
                 AS a(block_number,log_index,provider_id,approved,root,block_time)
             WHERE (e.block_number,e.log_index,e.provider_id,e.block_time)
                   =(a.block_number,a.log_index,a.provider_id,a.block_time)
               -- A review without a root keeps the provider's older one.
               AND e.state @> jsonb_strip_nulls(jsonb_build_object('approved',a.approved,'root',a.root))
               AND e.block_number BETWEEN $7 AND $8 AND e.is_review IS NULL
             RETURNING e.block_number,e.log_index
         )
         SELECT e.block_number,e.log_index FROM shop.third_party_registry_event e
         WHERE e.block_number BETWEEN $7 AND $8 AND e.is_review IS NULL
           AND NOT EXISTS (SELECT 1 FROM fixed f WHERE (f.block_number,f.log_index)=(e.block_number,e.log_index))
         ORDER BY 1,2 LIMIT 1",
    )
    .bind(found.blocks).bind(found.logs).bind(found.ids)
    .bind(found.approvals).bind(found.roots).bind(found.times)
    .bind(i64::try_from(from)?).bind(i64::try_from(found.reached)?)
    .fetch_optional(&mut *tx).await?;
    if let Some((block, log)) = missing {
        anyhow::bail!(
            "registry review archive does not match the indexed event at block {block}, log {log}"
        );
    }
    owner.check(&mut tx).await?;
    // After a narrower range the next one is a quarter wider, so that a fixed
    // limit of the endpoint cuts few runs. A full one leaves no limit.
    let width = found.answered - from + 1;
    let wider = (found.answered < full).then(|| width + (width / 4).max(1));
    sqlx::query(
        "UPDATE shop.chain_cursor SET sale_repair_upper=(
             SELECT block_number+$3::bigint-1 FROM shop.third_party_registry_event
             WHERE is_review IS NULL AND block_number>$4 ORDER BY block_number LIMIT 1
         )
         WHERE indexer=$1 AND network=$2",
    )
    .bind(owner.indexer)
    .bind(owner.net.db_name())
    .bind(wider.map(i64::try_from).transpose()?)
    .bind(i64::try_from(found.reached)?)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

/// The archive's versions from `from` to `to`, between two reads of the tip.
async fn read(
    index: ThirdPartyRegistryIndex,
    source: &dyn LogSource,
    (tip, hash): (u64, &str),
    (from, to, remaining): (u64, u64, usize),
    used: &mut usize,
) -> anyhow::Result<Archived> {
    let before = source.header(tip).await?;
    *used += before.requests;
    ensure!(
        before.value.hash.eq_ignore_ascii_case(hash),
        "registry review repair anchor changed"
    );
    let groups = [log_group(index.contract)];
    // Leave one event block's header and the last read of the tip.
    let budget = remaining.saturating_sub(*used + 2);
    let batch = source
        .archive_window(from, to, &groups, &mut 1, budget)
        .await?;
    *used += batch.requests;
    let mut found = Archived {
        answered: batch.reached,
        reached: batch.reached,
        ..Archived::default()
    };
    for group in batch
        .logs
        .chunk_by(|a, b| log_position(a).0 == log_position(b).0)
    {
        let number = u64::try_from(log_position(&group[0]).0)?;
        if *used + 1 >= remaining {
            found.reached = number - 1;
            break;
        }
        let header = source.header(number).await?;
        *used += header.requests;
        for log in group {
            ensure!(
                log.block_hash
                    .as_deref()
                    .is_some_and(|hash| hash.eq_ignore_ascii_case(&header.value.hash)),
                "registry review repair log was not on the canonical branch"
            );
            let event = decode(index.contract, log)?;
            if valid_id(&event.id) {
                found.blocks.push(event.block);
                found.logs.push(event.index);
                found.ids.push(event.id);
                let (approved, root) = match event.change {
                    Change::Reviewed { approved, root } => (Some(approved), root),
                    _ => (None, None),
                };
                found.approvals.push(approved);
                found.roots.push(root.map(|root| format!("{root:#x}")));
                found.times.push(header.value.timestamp);
            }
        }
    }
    let after = source.header(tip).await?;
    *used += after.requests;
    ensure!(
        after.value.same_block(&before.value),
        "registry review repair anchor changed"
    );
    source.lane_read();
    Ok(found)
}
