// from: signatures-server@70fb704c:src/ports/rentals/component.ts (refreshRentalListing, isAssetControlledByLessor, updateMetadata's dissolved-estate and owner cancellations, updateRentalsListings' expiry close)
//! The rental-listing cancellations the Rentals contract's logs do not
//! carry, the old signatures-server's metadata and rentals jobs:
//!
//! - `transferred`: the asset's owner is no longer the lessor, unless the
//!   Rentals contract holds it for the lessor (its latest rent names them);
//! - `dissolved`: an estate without parcels;
//! - `expired`: an open listing past its `expiration`.
//!
//! Reads evaluate offer deadlines. After LAND publication we drain changed
//! listing IDs and decide ownership and dissolution from
//! the land-authz index (`land_authz.token_right`, `estate_land`,
//! `authz_event`) only while that index is published. The refresh route
//! ([`sync_listing`]) applies the same rules to one listing from the asset
//! row it has just read, after folding the listing's own Rentals logs.
//!
//! An unknown never cancels, since a cancellation does not reopen: no
//! published index, no indexed row, or an index that has not yet seen past
//! the listing's creation leave it open. So does a token in the Rentals
//! contract whose rent the rentals index has not reached: the latest indexed rent names who the
//! contract holds the token for only when it is no older than the token's
//! arrival there (the index compares blocks, the refresh route the rent's
//! block time with the latest transfer time). Every write is guarded by
//! `status = 'open'`, so a rent the fold recorded meanwhile wins.

use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, NaiveDateTime, Utc};
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use super::index;
use super::nft::LandNft;

use crate::land_authz::LandNetwork;
use crate::market::MarketplaceState;

pub const REASON_TRANSFERRED: &str = "transferred";
pub const REASON_DISSOLVED: &str = "dissolved";
pub const REASON_EXPIRED: &str = "expired";

/// Why an open listing must close, or `None` to keep it open.
///
/// `owner` is the asset's current owner (`None`: unknown);
/// `custody_lessor` the lessor of the rent the Rentals contract holds the
/// asset under, read only when the owner is that contract (`None`: unknown,
/// an empty string means the published arrival has no covering rent).
pub fn cancel_reason(
    expired: bool,
    dissolved: bool,
    owner: Option<&str>,
    lessor: &str,
    rentals_contract: &str,
    custody_lessor: Option<&str>,
) -> Option<&'static str> {
    if dissolved {
        return Some(REASON_DISSOLVED);
    }
    if let Some(owner) = owner
        && !owner.eq_ignore_ascii_case(lessor)
    {
        // The Rentals contract holds a rented asset on the lessor's behalf.
        let held_for_lessor = owner.eq_ignore_ascii_case(rentals_contract)
            && custody_lessor.is_none_or(|l| l.eq_ignore_ascii_case(lessor));
        if !held_for_lessor {
            return Some(REASON_TRANSFERRED);
        }
    }
    expired.then_some(REASON_EXPIRED)
}

async fn cancel_on(
    conn: &mut PgConnection,
    cancels: &[(Uuid, &'static str)],
    membership: Option<(i64, i64)>,
    now: NaiveDateTime,
) -> Result<u64, sqlx::Error> {
    if cancels.is_empty() {
        return Ok(0);
    }
    let ids: Vec<Uuid> = cancels.iter().map(|c| c.0).collect();
    let reasons: Vec<&str> = cancels.iter().map(|c| c.1).collect();
    Ok(sqlx::query(
        // PostgreSQL rechecks the locked asset after a concurrent fill commits.
        "WITH locked AS MATERIALIZED (
             SELECT r.id, u.reason FROM UNNEST($1::uuid[], $2::text[]) AS u(id, reason)
             JOIN signatures.rentals r ON r.id=u.id
             JOIN signatures.rental_assets a USING (contract_address, token_id)
             WHERE r.status='open' AND (u.reason <> 'dissolved' OR
                 (a.membership_block <= $4 AND r.created_at < to_timestamp($5) AT TIME ZONE 'UTC'))
             ORDER BY a.contract_address, a.token_id FOR UPDATE OF a
         )
         UPDATE signatures.rentals r SET status='cancelled', cancel_reason=u.reason, updated_at=$3
         FROM locked u WHERE r.id=u.id AND r.status='open'",
    )
    .bind(&ids)
    .bind(&reasons)
    .bind(now)
    .bind(membership.map(|(block, _)| block))
    .bind(membership.map(|(_, time)| epoch_f64(time)))
    .execute(&mut *conn)
    .await?
    .rows_affected())
}

/// Every open listing of the index's registries whose asset the index
/// holds, with what decides it. `$1`/`$2` the LAND and Estate registries,
/// `$3` the folded block, `$4` the published Rentals height from the same snapshot.
/// `moved` is whether the latest folded transfer came after the listing;
/// `dissolved` needs the estate's row, no parcels, and a folded head newer
/// than the listing (`$5`, the head's block time). `custody_lessor` is the
/// lessor of the latest indexed rent, NULL unless that rent's block is at or
/// after the latest folded transfer's: both indexes land whole blocks, and a
/// rent moves the token into the Rentals contract in its own transaction or
/// finds it there, so an older rent is not the one the contract holds the
/// token under.
const OWNERSHIP_SQL: &str = "
SELECT r.id, l.lessor, r.rental_contract_address, t.owner,
       (t.updated_block > $3 OR (r.contract_address=$2 AND
          (to_timestamp($5) AT TIME ZONE 'UTC' <= r.created_at OR a.membership_block > $3))) AS waiting,
       COALESCE(to_timestamp(lt.block_time) AT TIME ZONE 'UTC' > r.created_at, false) AS moved,
       CASE WHEN held.at_venue THEN COALESCE(
           $4::bigint >= lt.block_number
           AND NOT EXISTS (
               SELECT 1 FROM shop.rental_event pending
               WHERE pending.network=$6 AND pending.rentals_address=r.rental_contract_address
                 AND pending.contract_address=r.contract_address AND pending.token_id=r.token_id
                 AND pending.kind='rented'
                 AND pending.block_number > $4::bigint AND pending.block_number >= lt.block_number
           ), false
       ) ELSE false END AS custody_known,
       (r.contract_address = $2
        AND to_timestamp($5) AT TIME ZONE 'UTC' > r.created_at
        AND NOT EXISTS (SELECT 1 FROM land_authz.estate_land el WHERE el.estate_token_id = r.token_id)) AS dissolved,
       ren.signer AS custody_lessor
FROM signatures.rentals r
JOIN signatures.rental_listings l ON l.id = r.id
JOIN signatures.rental_assets a USING (contract_address,token_id)
JOIN land_authz.token_right t ON t.token_address = r.contract_address AND t.token_id = r.token_id
-- Only the Rentals contract can hold an asset on the lessor's behalf.
-- Keep burns conservative when the index has no owner.
CROSS JOIN LATERAL (SELECT t.owner IS NULL OR lower(t.owner)=lower(r.rental_contract_address) AS at_venue) held
LEFT JOIN LATERAL (
    SELECT e.block_number, e.log_index, e.block_time FROM land_authz.authz_event e
    WHERE e.token_address = r.contract_address AND e.token_id = r.token_id AND e.kind = 'transfer'
      AND e.block_number <= $3
    ORDER BY e.block_number DESC, e.log_index DESC LIMIT 1
) lt ON true
LEFT JOIN LATERAL (
    SELECT lower(x.signer) AS signer, x.block_number, x.log_index FROM shop.rental_event x
    WHERE held.at_venue AND x.network=$6 AND x.rentals_address=r.rental_contract_address
      AND x.kind='rented' AND x.contract_address=r.contract_address AND x.token_id=r.token_id
      AND x.block_number <= $4::bigint
    ORDER BY x.block_number DESC, x.log_index DESC LIMIT 1
) ren ON (ren.block_number,ren.log_index) > (lt.block_number,lt.log_index)
WHERE r.status = 'open' AND r.contract_address IN ($1, $2) AND r.chain_id=$7
  AND r.id=ANY($8) AND r.expiration >= $9";

/// Closes the open listings whose asset changed owner or whose estate was
/// dissolved, from the land-authz index of `land`; `None` while that index
/// is not published.
#[cfg(test)]
async fn cancel_moved(
    pool: &PgPool,
    land: LandNetwork,
    indexed_custody: bool,
    now: DateTime<Utc>,
) -> Result<Option<u64>, sqlx::Error> {
    Ok(cancel_batch(pool, land, indexed_custody, now, None)
        .await?
        .map(|(count, _)| count))
}

async fn cancel_batch(
    pool: &PgPool,
    land: LandNetwork,
    indexed_custody: bool,
    now: DateTime<Utc>,
    cutoff: Option<DateTime<Utc>>,
) -> Result<Option<(u64, bool)>, sqlx::Error> {
    let Some(mut snapshot) = crate::market::nft_reads::land_snapshot(pool, land).await else {
        return Ok(None);
    };
    let Some(folded) = snapshot.cursor.folded_block else {
        return Ok(None);
    };
    let Some(chain) = index::RentalsChain::from_land_network(land.network) else {
        return Ok(None);
    };
    // Read revisions in the same snapshot as the evidence. A later
    // publication can safely replace a revision while this batch runs.
    // Fetch the batch and its head time in one round trip. The uncorrelated
    // subquery runs once, inside this publication's repeatable-read snapshot.
    let keys: Vec<(Uuid, Uuid, Option<i64>)> = sqlx::query_as(
        "SELECT listing_id,revision,
                (SELECT block_time FROM land_authz.authz_event WHERE block_number <= $3
                 ORDER BY block_number DESC,log_index DESC LIMIT 1)
         FROM signatures.rental_recheck WHERE chain_id=$1
         AND queued_at <= COALESCE($2, 'infinity'::timestamptz)
         ORDER BY queued_at,listing_id LIMIT 256",
    )
    .bind(chain.id())
    .bind(cutoff)
    .bind(folded)
    .fetch_all(&mut *snapshot.tx)
    .await?;
    let Some(&(_, _, head_time)) = keys.first() else {
        return Ok(Some((0, false)));
    };
    let full = keys.len() == 256;
    let (ids, revisions): (Vec<_>, Vec<_>) = keys.into_iter().map(|(id, rev, _)| (id, rev)).unzip();
    // LAND establishes a third-party transfer or an empty estate independently.
    let rentals_cursor = if indexed_custody {
        crate::market::chain_walk::cursor(
            &mut *snapshot.tx,
            chain.indexer(),
            crate::market::chain_walk::ChainNet::Ethereum,
        )
        .await?
        .filter(|cursor| {
            crate::market::chain_walk::fresh_fold_on(cursor, chain.id(), now).is_some()
        })
    } else {
        None
    };
    let rentals_head = rentals_cursor
        .as_ref()
        .and_then(|cursor| cursor.folded_block);
    let rows = sqlx::query(OWNERSHIP_SQL)
        .bind(land.land_registry.to_ascii_lowercase())
        .bind(land.estate_registry.to_ascii_lowercase())
        .bind(folded)
        .bind(rentals_head)
        .bind(epoch_f64(head_time.unwrap_or(0)))
        .bind(chain.event_network())
        .bind(chain.id())
        .bind(&ids)
        .bind(cutoff.unwrap_or(now).naive_utc())
        .fetch_all(&mut *snapshot.tx)
        .await?;
    let mut land_cancels = Vec::new();
    let mut custody_cancels = Vec::new();
    let mut deferred: Vec<Uuid> = Vec::new();
    for row in rows {
        let lessor: &str = row.get("lessor");
        let venue: &str = row.get("rental_contract_address");
        // A burn is a transfer away. Only a post-listing transfer can close it.
        let owner = row.get::<bool, _>("moved").then(|| {
            row.get::<Option<String>, _>("owner")
                .unwrap_or_else(|| alloy_primitives::Address::ZERO.to_string())
        });
        let custody = row.get::<bool, _>("custody_known").then(|| {
            row.get::<Option<&str>, _>("custody_lessor")
                .unwrap_or_default()
        });
        let dissolved = row.get::<bool, _>("dissolved");
        if row.get::<bool, _>("waiting")
            || (!dissolved
                && custody.is_none()
                && owner
                    .as_deref()
                    .is_some_and(|o| o.eq_ignore_ascii_case(venue)))
        {
            deferred.push(row.get("id"));
            continue;
        }
        if let Some(reason) =
            cancel_reason(false, dissolved, owner.as_deref(), lessor, venue, custody)
        {
            let verdict = (row.get("id"), reason);
            if reason == REASON_TRANSFERRED
                && owner
                    .as_deref()
                    .is_some_and(|o| o.eq_ignore_ascii_case(venue))
            {
                custody_cancels.push(verdict);
            } else {
                land_cancels.push(verdict);
            }
        }
    }
    snapshot.tx.rollback().await?;

    // Fence each decision against the publications it used through commit.
    let mut tx = pool.begin().await?;
    if lock_land_publication(&mut tx, land).await?.as_ref() != Some(&snapshot.cursor) {
        return Ok(None);
    }
    if !custody_cancels.is_empty() {
        let listings: Vec<Uuid> = land_cancels
            .iter()
            .chain(&custody_cancels)
            .map(|(id, _)| *id)
            .collect();
        index::lock_listings(&mut tx, &listings).await?;
        let current = index::lock_cursor(&mut tx, chain).await?;
        if current.as_ref().is_some_and(|cursor| {
            Some(cursor) == rentals_cursor.as_ref()
                && crate::market::chain_walk::fresh_fold_on(cursor, chain.id(), now).is_some()
        }) {
            land_cancels.append(&mut custody_cancels);
        } else {
            // Only custody verdicts depend on the Rentals publication.
            deferred.extend(custody_cancels.iter().map(|(id, _)| *id));
        }
    }
    let membership = head_time.map(|time| (folded, time));
    let written = cancel_on(&mut tx, &land_cancels, membership, now.naive_utc()).await?;
    // Rotate undecidable custody behind other work. Delete only revisions
    // consumed here, in the transaction that records their decisions. A row
    // another transaction holds stays queued: a window holds those of its
    // events while it waits for a cursor locked here.
    sqlx::query(
        "WITH batch AS (SELECT q.listing_id AS id FROM signatures.rental_recheck q
          JOIN unnest($1::uuid[],$2::uuid[]) b(id,rev) ON q.listing_id=b.id AND q.revision=b.rev
          FOR UPDATE OF q SKIP LOCKED),
        deferred AS (UPDATE signatures.rental_recheck q SET queued_at=clock_timestamp()
          FROM batch b WHERE q.listing_id=b.id AND b.id=ANY($3))
        DELETE FROM signatures.rental_recheck q USING batch b
        WHERE q.listing_id=b.id AND NOT (b.id=ANY($3))",
    )
    .bind(ids)
    .bind(revisions)
    .bind(deferred)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    if written > 0 {
        crate::jobs::hint(pool, crate::shared::notifications::wake::MAP_INPUTS);
    }
    Ok(Some((written, full)))
}

#[derive(Debug, PartialEq, Eq)]
pub enum SyncOutcome {
    Applied,
    LandUnavailable,
    RentalsUnavailable,
}

/// The refresh route's status sync of one listing: its own Rentals logs
/// first (while the rentals index is published), then, if it is still
/// open and not left to the index's fold, expiry and the asset row the route
/// has just read (`nft`; `None` when the reader found no such token, which
/// decides nothing). The asset must have newer LAND evidence than the stored
/// asset time to establish a transfer, custody change or dissolved estate.
///
/// Anybody can ask for it, so it locks the two publication rows only for a
/// write ([`index::fold_listing`]).
pub async fn sync_listing(
    pool: &PgPool,
    id: Uuid,
    nft: Option<&LandNft>,
    now: DateTime<Utc>,
) -> Result<SyncOutcome, sqlx::Error> {
    let venue: Option<String> =
        sqlx::query_scalar("SELECT rental_contract_address FROM signatures.rentals WHERE id = $1")
            .bind(id)
            .fetch_optional(pool)
            .await?;
    let Some(venue) = venue else {
        return Ok(SyncOutcome::Applied);
    };
    let row = sqlx::query(
        "SELECT r.status::text AS status, r.expiration < $2 AS expired, l.lessor, \
                r.created_at, r.contract_address, r.token_id::text AS token_id, r.chain_id::bigint AS chain_id, a.membership_block, a.metadata_block \
         FROM signatures.rentals r JOIN signatures.rental_listings l ON l.id = r.id \
         JOIN signatures.rental_assets a ON a.contract_address = r.contract_address AND a.token_id = r.token_id \
         WHERE r.id = $1",
    )
    .bind(id)
    .bind(now.naive_utc())
    .fetch_optional(pool)
    .await?;
    let Some(row) = row else {
        return Ok(SyncOutcome::Applied);
    };
    let chain = index::RentalsChain::from_id(row.get("chain_id"))
        .filter(|chain| venue.eq_ignore_ascii_case(chain.venue()))
        .filter(|chain| {
            matches!(chain, index::RentalsChain::Mainnet)
                || nft.is_some_and(|asset| asset.land_cursor_updated_at.is_some())
        });
    if let Some(chain) = chain {
        let written = match index::fold_listing(pool, chain, &venue, id, now).await? {
            index::Refold::Unavailable => return Ok(SyncOutcome::RentalsUnavailable),
            index::Refold::LeftToTheFold => return Ok(SyncOutcome::Applied),
            index::Refold::Written(written) => written,
        };
        // The fold commits before the independent LAND checks below, which
        // can return early. Only the served chain's listings feed the map.
        if written > 0 && chain.id() == crate::market::catalog::served_chains().0 {
            crate::jobs::hint(pool, crate::shared::notifications::wake::MAP_INPUTS);
        }
    }
    let lessor: String = row.get("lessor");
    // Compare published source versions independently from legacy metadata timestamps.
    let stored_metadata_block: i64 = row.get("metadata_block");
    let created_at = row
        .get::<NaiveDateTime, _>("created_at")
        .and_utc()
        .timestamp();
    // Metadata can be filled while custody evidence is still unpublished.
    // Recheck the covering rent for a current venue observation on each refresh.
    let current = nft.filter(|n| n.metadata_block >= stored_metadata_block);
    let transfer = current
        .filter(|n| n.transferred_at > created_at || n.owner_address.eq_ignore_ascii_case(&venue));
    let owner = transfer.map(|n| n.owner_address.as_str());
    let dissolved = nft.is_some_and(|n| {
        n.category == "estate"
            && n.estate_size == Some(0)
            && n.metadata_block >= stored_metadata_block
            && n.membership_block >= row.get::<i64, _>("membership_block")
            && n.membership_checked_at.is_some_and(|at| at > created_at)
    });
    let land_revision = nft.and_then(|n| n.land_cursor_updated_at);
    for _ in 0..index::REFRESH_TRIES {
        let mut tx = pool.begin().await?;
        if let Some(expected) = land_revision {
            let Some(chain) = chain else {
                return Ok(SyncOutcome::LandUnavailable);
            };
            let current = land_publication(&mut tx, chain.land()).await?;
            if current.is_none_or(|cursor| cursor.updated_at != expected) {
                return Ok(SyncOutcome::LandUnavailable);
            }
        }
        let rentals_cursor = match chain {
            Some(chain) => index::cursor(&mut tx, chain).await?.filter(|cursor| {
                crate::market::chain_walk::fresh_fold_on(cursor, chain.id(), now).is_some()
            }),
            None => None,
        };
        if chain.is_some() && rentals_cursor.is_none() {
            return Ok(SyncOutcome::RentalsUnavailable);
        }
        let custody: Option<String> = match transfer {
            Some(n) if n.owner_address.eq_ignore_ascii_case(&venue) => {
                if let (Some(chain), Some(cursor)) = (chain, rentals_cursor.as_ref()) {
                    let evidence = index::rent_evidence_at(
                        &mut tx,
                        chain,
                        &venue,
                        row.get("contract_address"),
                        row.get("token_id"),
                        cursor.folded_block,
                    )
                    .await?;
                    match evidence.coverage(
                        n.transfer_block,
                        Some(n.metadata_block),
                        n.transferred_at,
                    ) {
                        index::RentCoverage::Pending => None,
                        index::RentCoverage::NoCoveringRent => Some(String::new()),
                        index::RentCoverage::Covered => evidence.signer,
                    }
                } else {
                    // Non-walking chains have no local custody evidence. A token
                    // at the Rentals venue stays unknown and cannot be cancelled.
                    None
                }
            }
            _ => None,
        };
        let Some(reason) = cancel_reason(
            row.get("expired"),
            dissolved,
            owner,
            &lessor,
            &venue,
            custody.as_deref(),
        ) else {
            return Ok(SyncOutcome::Applied);
        };
        // Only an open listing is written, whatever changed since it was read.
        let written = cancel_on(
            &mut tx,
            &[(id, reason)],
            nft.and_then(|n| Some((n.membership_block, n.membership_checked_at?))),
            now.naive_utc(),
        )
        .await?;
        if written == 0 {
            return Ok(SyncOutcome::Applied);
        }
        // Both publications must still be the ones that decided this.
        if let (Some(expected), Some(chain)) = (land_revision, chain)
            && !land_publication_matches(&mut tx, chain.land(), expected).await?
        {
            return Ok(SyncOutcome::LandUnavailable);
        }
        if let Some(chain) = chain
            && index::lock_cursor(&mut tx, chain).await? != rentals_cursor
        {
            tx.rollback().await?;
            continue;
        }
        tx.commit().await?;
        crate::jobs::hint(pool, crate::shared::notifications::wake::MAP_INPUTS);
        return Ok(SyncOutcome::Applied);
    }
    Ok(SyncOutcome::RentalsUnavailable)
}

/// Locks the LAND publication row and compares it with the one the caller
/// read its asset from.
pub(super) async fn land_publication_matches(
    conn: &mut PgConnection,
    land: LandNetwork,
    expected_updated_at: NaiveDateTime,
) -> Result<bool, sqlx::Error> {
    Ok(lock_land_publication(conn, land)
        .await?
        .is_some_and(|cursor| cursor.updated_at == expected_updated_at))
}

/// Hold the cursor stable while applying the same observation as the asset reader.
async fn lock_land_publication(
    conn: &mut PgConnection,
    land: LandNetwork,
) -> Result<Option<crate::land_authz::indexer::Cursor>, sqlx::Error> {
    sqlx::query("SELECT network FROM land_authz.index_cursor WHERE network=$1 FOR SHARE")
        .bind(land.network)
        .execute(&mut *conn)
        .await?;
    land_publication(conn, land).await
}

/// The published LAND cursor, not locked.
pub(super) async fn land_publication(
    conn: &mut PgConnection,
    land: LandNetwork,
) -> Result<Option<crate::land_authz::indexer::Cursor>, sqlx::Error> {
    use crate::land_authz::indexer::{cursor_observed, observation_ready};
    Ok(cursor_observed(&mut *conn, land.network)
        .await?
        .filter(|observation| {
            observation_ready(observation, land.land_registry, land.estate_registry)
        })
        .map(|observation| observation.cursor))
}

// Drop dead keys without spending the ownership-join budget. Revision
// matching preserves a concurrent relist, even when it reuses the ID.
async fn purge_obsolete(pool: &PgPool, chain: i64, cutoff: DateTime<Utc>) -> sqlx::Result<()> {
    sqlx::query(
        "WITH candidates AS MATERIALIZED (
            SELECT listing_id,revision FROM signatures.rental_recheck
            WHERE chain_id=$1 AND queued_at <= $2 ORDER BY queued_at,listing_id LIMIT 1024
        )
        DELETE FROM signatures.rental_recheck q USING candidates c
        WHERE q.listing_id=c.listing_id AND q.revision=c.revision AND NOT EXISTS (
            SELECT 1 FROM signatures.rentals r WHERE r.id=c.listing_id AND r.status='open'
            AND r.chain_id=$1 AND r.expiration >= timezone('UTC',$2::timestamptz)
        )",
    )
    .bind(chain)
    .bind(cutoff)
    .execute(pool)
    .await?;
    Ok(())
}

#[derive(Default)]
struct Seed {
    after: Option<Uuid>,
    complete: bool,
}

/// One consumer per LAND index owner. The queue survives handoff. Seed
/// pre-upgrade offers on first use, including when an older writer rolls back.
pub struct OwnershipChecks {
    state: Arc<MarketplaceState>,
    seed: tokio::sync::Mutex<Seed>,
}

impl OwnershipChecks {
    pub fn new(state: Arc<MarketplaceState>) -> Self {
        Self {
            state,
            seed: tokio::sync::Mutex::new(Seed::default()),
        }
    }

    pub async fn after_publication(&self) {
        match tokio::time::timeout(Duration::from_secs(2), self.drain()).await {
            Ok(Ok(())) => (),
            Ok(Err(error)) => tracing::warn!(%error,"rental ownership reconciliation failed"),
            Err(_) => tracing::warn!("rental ownership reconciliation timed out"),
        }
    }

    async fn drain(&self) -> sqlx::Result<()> {
        let Some(land) = self.state.land_network() else {
            return Ok(());
        };
        let Some(chain) = index::RentalsChain::from_land_network(land.network) else {
            return Ok(());
        };
        let pool = &self.state.pool;
        let indexed = land.network == crate::land_authz::LAND_MAINNET.network
            || crate::market::owned_items::walks_here(&self.state);
        // Use the database clock so undecidable revisions rotated to the tail
        // cannot consume another batch in this pass, even under clock skew.
        let cutoff: DateTime<Utc> = sqlx::query_scalar("SELECT clock_timestamp()")
            .fetch_one(pool)
            .await?;
        purge_obsolete(pool, chain.id(), cutoff).await?;
        let mut seed = self.seed.lock().await;
        for _ in 0..40 {
            // Interleave one bounded seed page with the oldest pending work.
            // Triggered requests already in the queue retain their priority.
            if !seed.complete {
                let page: Vec<Uuid> = sqlx::query_scalar(
                    "WITH page AS MATERIALIZED (
                        SELECT id,chain_id FROM signatures.rentals
                        WHERE status='open' AND chain_id=$1 AND expiration >= timezone('UTC',now())
                        AND ($2::uuid IS NULL OR id > $2)
                        ORDER BY id LIMIT 256
                     ), seeded AS (
                        INSERT INTO signatures.rental_recheck(listing_id,chain_id,queued_at)
                        SELECT id,chain_id,$3 FROM page ORDER BY id ON CONFLICT DO NOTHING
                     ) SELECT id FROM page ORDER BY id",
                )
                .bind(chain.id())
                .bind(seed.after)
                .bind(cutoff)
                .fetch_all(pool)
                .await?;
                seed.after = page.last().copied();
                seed.complete = page.len() < 256;
            }
            let Some((count, full)) =
                cancel_batch(pool, land, indexed, Utc::now(), Some(cutoff)).await?
            else {
                break;
            };
            if count > 0 {
                tracing::info!(count, "rental offers cancelled after LAND publication");
            }
            if !full && seed.complete {
                break;
            }
        }
        Ok(())
    }
}

/// Block seconds as the `double precision` the SQL takes.
#[allow(
    clippy::cast_precision_loss,
    reason = "block timestamps in seconds stay far below 2^53"
)]
fn epoch_f64(secs: i64) -> f64 {
    secs as f64
}

#[cfg(test)]
#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_possible_wrap,
    clippy::cast_precision_loss,
    reason = "test fixtures use small literal values"
)]
mod tests {
    use super::*;

    const LESSOR: &str = "0x00000000000000000000000000000000000000a1";
    const OTHER: &str = "0x00000000000000000000000000000000000000c3";
    const RENTALS: &str = "0x3a1469499d0be105d4f77045ca403a5f6dc2f3f5";

    #[test]
    fn the_reasons_follow_the_legacy_checks() {
        assert_eq!(
            cancel_reason(false, false, Some(LESSOR), LESSOR, RENTALS, None),
            None
        );
        assert_eq!(
            cancel_reason(
                false,
                false,
                Some(&LESSOR.to_uppercase()),
                LESSOR,
                RENTALS,
                None
            ),
            None,
            "addresses compare case-insensitively"
        );
        assert_eq!(
            cancel_reason(false, false, Some(OTHER), LESSOR, RENTALS, None),
            Some(REASON_TRANSFERRED)
        );
        assert_eq!(
            cancel_reason(false, false, None, LESSOR, RENTALS, None),
            None,
            "an unknown owner never cancels"
        );
        assert_eq!(
            cancel_reason(false, false, Some(RENTALS), LESSOR, RENTALS, Some(LESSOR)),
            None,
            "the Rentals contract holds it for the lessor"
        );
        assert_eq!(
            cancel_reason(false, false, Some(RENTALS), LESSOR, RENTALS, None),
            None,
            "custody unknown keeps it"
        );
        assert_eq!(
            cancel_reason(false, false, Some(RENTALS), LESSOR, RENTALS, Some(OTHER)),
            Some(REASON_TRANSFERRED),
            "held for another lessor"
        );
        assert_eq!(
            cancel_reason(true, true, Some(OTHER), LESSOR, RENTALS, None),
            Some(REASON_DISSOLVED)
        );
        assert_eq!(
            cancel_reason(true, false, Some(LESSOR), LESSOR, RENTALS, None),
            Some(REASON_EXPIRED)
        );
    }

    use crate::db::scratch::{OwnedDatabase, Schema};
    use crate::land_authz::{
        ESTATE_REGISTRY_MAINNET, LAND_MAINNET, LAND_REGISTRY_MAINNET, LAND_SEPOLIA,
    };
    use crate::rentals::index::tests::seed_listing;

    async fn listing(pool: &PgPool, contract: &str, token: &str, sig: u8) -> Uuid {
        seed_listing(
            pool,
            contract,
            token,
            ["0", "0", "0"],
            &format!("0x{}", hex::encode([sig; 65])),
            LESSOR,
            RENTALS,
        )
        .await
    }

    async fn state_of(pool: &PgPool, id: Uuid) -> (String, Option<String>) {
        sqlx::query_as("SELECT status::text, cancel_reason FROM signatures.rentals WHERE id = $1")
            .bind(id)
            .fetch_one(pool)
            .await
            .unwrap()
    }

    fn open() -> (String, Option<String>) {
        ("open".into(), None)
    }

    fn cancelled(reason: &str) -> (String, Option<String>) {
        ("cancelled".into(), Some(reason.into()))
    }

    async fn expire(pool: &PgPool, id: Uuid) {
        sqlx::query("UPDATE signatures.rentals SET expiration = timezone('UTC', now()) - interval '1 minute' WHERE id = $1")
            .bind(id)
            .execute(pool)
            .await
            .unwrap();
    }

    /// Expiry needs no index; an unexpired listing stays open.
    #[tokio::test]
    async fn reads_expire_only_due_open_listings_without_writes() {
        let Some(db) = OwnedDatabase::new("rental_expiry", Schema::Full, 2).await else {
            return;
        };
        let pool = &db.pool;
        let expired = listing(pool, LAND_REGISTRY_MAINNET, "1", 1).await;
        let live = listing(pool, LAND_REGISTRY_MAINNET, "2", 2).await;
        expire(pool, expired).await;
        let db_reader = super::super::db::Database::new(pool.clone());
        for (id, expected) in [(expired, "cancelled"), (live, "open")] {
            assert_eq!(
                db_reader
                    .get_listing_by_id(&id.to_string())
                    .await
                    .unwrap()
                    .unwrap()
                    .status,
                expected
            );
            assert_eq!(state_of(pool, id).await, open());
        }
        db.drop().await;
    }

    #[tokio::test]
    #[ignore = "manual PostgreSQL timing of takeover pages"]
    async fn benchmark_recheck_page() {
        let db = OwnedDatabase::new("rental_page", Schema::Full, 3)
            .await
            .unwrap();
        let pool = &db.pool;
        for sig in 0..=255 {
            listing(pool, LAND_REGISTRY_MAINNET, &sig.to_string(), sig).await;
        }
        publish_land_index(pool, 5).await;
        publish_rentals_index(pool).await;
        sqlx::query("INSERT INTO land_authz.token_right (token_address,token_id,owner,updated_block,updated_log)
           SELECT contract_address,token_id,$1,5,token_id::int FROM signatures.rentals")
            .bind(LESSOR).execute(pool).await.unwrap();
        sqlx::query("INSERT INTO land_authz.authz_event (block_number,log_index,block_time,token_address,kind,token_id,account)
           SELECT 5,token_id::int,$1,contract_address,'transfer',token_id,$2 FROM signatures.rentals")
            .bind(Utc::now().timestamp()+20).bind(LESSOR).execute(pool).await.unwrap();
        sqlx::raw_sql("ANALYZE signatures.rentals; ANALYZE land_authz.token_right; ANALYZE land_authz.authz_event; DELETE FROM signatures.rental_recheck")
            .execute(pool).await.unwrap();
        let mut samples = vec![];
        for _ in 0..21 {
            sqlx::query("INSERT INTO signatures.rental_recheck(listing_id,chain_id,queued_at) SELECT id,1,clock_timestamp()-interval '60 seconds' FROM signatures.rentals")
                .execute(pool).await.unwrap();
            let start = std::time::Instant::now();
            assert_eq!(
                cancel_batch(pool, LAND_MAINNET, true, Utc::now(), Some(Utc::now()))
                    .await
                    .unwrap(),
                Some((0, true))
            );
            samples.push(start.elapsed());
            assert_eq!(
                sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM signatures.rental_recheck")
                    .fetch_one(pool)
                    .await
                    .unwrap(),
                0
            );
        }
        samples.remove(0);
        samples.sort();
        eprintln!("rental page p50 {:?} p95 {:?}", samples[9], samples[18]);
        db.drop().await;
    }

    #[tokio::test]
    async fn obsolete_backlog_and_removed_evidence_do_not_hide_live_offers() {
        let Some(db) = OwnedDatabase::new("rental_backlog", Schema::Full, 2).await else {
            return;
        };
        let pool = &db.pool;
        let id = listing(pool, ESTATE_REGISTRY_MAINNET, "23", 1).await;
        sqlx::query("INSERT INTO signatures.rental_recheck(listing_id,chain_id) SELECT gen_random_uuid(),1 FROM generate_series(1,600)")
            .execute(pool).await.unwrap();
        let count = || {
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM signatures.rental_recheck")
                .fetch_one(pool)
        };
        purge_obsolete(pool, 1, Utc::now() + chrono::Duration::seconds(1))
            .await
            .unwrap();
        assert_eq!(count().await.unwrap(), 1);
        sqlx::raw_sql("DELETE FROM signatures.rental_recheck;
           INSERT INTO land_authz.estate_land(land_token_id,estate_token_id,updated_block,updated_log) VALUES (1,23,1,0);
           DELETE FROM land_authz.estate_land").execute(pool).await.unwrap();
        assert_eq!(count().await.unwrap(), 1);
        sqlx::query("INSERT INTO shop.rental_event(network,block_number,log_index,block_time,rentals_address,kind,contract_address,token_id,signer,tenant,rental_days,price_per_day,signature,tx_hash)
            SELECT 'ethereum',40,1,1800000000,rental_contract_address,'rented',contract_address,token_id,$2,$3,1,1,signature,'0xtx' FROM signatures.rentals WHERE id=$1")
            .bind(id).bind(LESSOR).bind(OTHER).execute(pool).await.unwrap();
        sqlx::raw_sql("DELETE FROM signatures.rental_recheck; DELETE FROM shop.rental_event")
            .execute(pool)
            .await
            .unwrap();
        assert_eq!(count().await.unwrap(), 1);
        db.drop().await;
    }

    #[tokio::test]
    async fn a_drained_listing_is_checked_again_only_after_an_asset_change() {
        let Some(db) = OwnedDatabase::new("rental_changes", Schema::Full, 3).await else {
            return;
        };
        let pool = &db.pool;
        let id = listing(pool, LAND_REGISTRY_MAINNET, "23", 1).await;
        let other = listing(pool, LAND_REGISTRY_MAINNET, "24", 2).await;
        let mut last = id.max(other);
        for token in 1000..1300 {
            let offer = seed_listing(
                pool,
                LAND_REGISTRY_MAINNET,
                &token.to_string(),
                ["0", "0", "0"],
                &format!("0x{token:0130x}"),
                LESSOR,
                RENTALS,
            )
            .await;
            last = last.max(offer);
        }
        publish_land_index(pool, 1).await;
        // Existing listings may predate the queue. Publication must seed
        // them once, then consume only changes raised by the triggers.
        sqlx::query("DELETE FROM signatures.rental_recheck")
            .execute(pool)
            .await
            .unwrap();
        let checks = OwnershipChecks::new(Arc::new(MarketplaceState::new(
            pool.clone(),
            crate::http::Outbound::for_tests(),
            crate::market::Settings::for_tests(),
        )));
        checks.drain().await.unwrap();
        let seed = checks.seed.lock().await;
        assert!(seed.complete);
        assert_eq!(seed.after, Some(last));
        drop(seed);
        let queued = || {
            sqlx::query_scalar::<_, Uuid>("SELECT listing_id FROM signatures.rental_recheck")
                .fetch_all(pool)
        };
        assert!(queued().await.unwrap().is_empty());
        sqlx::query("INSERT INTO land_authz.token_right(token_address,token_id,owner,updated_block,updated_log) VALUES ($1,23,$2,2,0)")
            .bind(LAND_REGISTRY_MAINNET).bind(OTHER).execute(pool).await.unwrap();
        assert_eq!(queued().await.unwrap(), [id]);
        // The ownership row is ahead of the published snapshot.
        checks.drain().await.unwrap();
        assert_eq!(queued().await.unwrap(), [id]);
        sqlx::query("INSERT INTO land_authz.authz_event(block_number,log_index,block_time,token_address,kind,token_id,account)
          VALUES (2,0,$1,$2,'transfer',23,$3)")
            .bind(Utc::now().timestamp()+10).bind(LAND_REGISTRY_MAINNET).bind(OTHER).execute(pool).await.unwrap();
        publish_land_index(pool, 2).await;
        checks.drain().await.unwrap();
        assert_eq!(state_of(pool, id).await, cancelled(REASON_TRANSFERRED));
        assert_eq!(state_of(pool, other).await, open());
        assert!(queued().await.unwrap().is_empty());
        db.drop().await;
    }

    #[tokio::test]
    async fn acknowledging_a_snapshot_preserves_a_newer_listing_revision() {
        let Some(db) = OwnedDatabase::new("rental_recheck_overlap", Schema::Full, 3).await else {
            return;
        };
        let pool = &db.pool;
        let id = listing(pool, LAND_REGISTRY_MAINNET, "29", 1).await;
        publish_land_index(pool, 1).await;
        let mut lock = pool.begin().await.unwrap();
        sqlx::query("SELECT 1 FROM land_authz.index_cursor WHERE network=$1 FOR UPDATE")
            .bind(LAND_MAINNET.network)
            .execute(&mut *lock)
            .await
            .unwrap();
        let reader = pool.clone();
        let pass =
            tokio::spawn(
                async move { cancel_moved(&reader, LAND_MAINNET, true, Utc::now()).await },
            );
        wait_for_land_cursor_lock(pool).await;
        sqlx::query("UPDATE signatures.rentals SET status='open' WHERE id=$1")
            .bind(id)
            .execute(pool)
            .await
            .unwrap();
        lock.commit().await.unwrap();
        assert_eq!(pass.await.unwrap().unwrap(), Some(0));
        let pending = || {
            sqlx::query_scalar::<_, Uuid>("SELECT listing_id FROM signatures.rental_recheck")
                .fetch_all(pool)
        };
        assert_eq!(pending().await.unwrap(), [id]);
        cancel_moved(pool, LAND_MAINNET, true, Utc::now())
            .await
            .unwrap();
        assert!(pending().await.unwrap().is_empty());
        db.drop().await;
    }

    /// A transfer after listing or a dissolved estate cancels the listing.
    /// An earlier transfer, Rentals custody, an unknown token or an
    /// unpublished index leaves it open.
    #[tokio::test]
    async fn the_pass_cancels_transferred_assets_and_dissolved_estates() {
        let Some(db) = OwnedDatabase::new("rental_moved", Schema::Full, 2).await else {
            return;
        };
        let pool = &db.pool;
        let (land, estate) = (LAND_REGISTRY_MAINNET, ESTATE_REGISTRY_MAINNET);
        let transferred = listing(pool, land, "1", 1).await;
        let trailing = listing(pool, land, "2", 2).await;
        let kept = listing(pool, land, "3", 3).await;
        let custody = listing(pool, land, "4", 4).await;
        let unindexed = listing(pool, land, "5", 5).await;
        let dissolved = listing(pool, estate, "10", 6).await;
        let whole = listing(pool, estate, "11", 7).await;
        let later = Utc::now().timestamp() + 3_600;
        let before = 1_600_000_000_i64;
        sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
            "INSERT INTO land_authz.token_right (token_address, token_id, owner, updated_block, updated_log) VALUES \
                ('{land}', 1, '{OTHER}', 5, 0), ('{land}', 2, '{OTHER}', 2, 0), ('{land}', 3, '{LESSOR}', 5, 1), \
                ('{land}', 4, '{RENTALS}', 5, 2), ('{estate}', 10, '{LESSOR}', 1, 0), ('{estate}', 11, '{LESSOR}', 1, 1), \
                ('{land}', 20, '{estate}', 1, 2); \
             INSERT INTO land_authz.estate_land VALUES (20, 11, 1, 3); \
             INSERT INTO land_authz.authz_event (block_number, log_index, block_time, token_address, kind, token_id, account) VALUES \
                (2, 0, {before}, '{land}', 'transfer', 2, '{OTHER}'), (5, 0, {later}, '{land}', 'transfer', 1, '{OTHER}'), \
                (5, 1, {later}, '{land}', 'transfer', 3, '{LESSOR}'), (5, 2, {later}, '{land}', 'transfer', 4, '{RENTALS}')"
        )))
        .execute(pool)
        .await
        .unwrap();

        publish_rentals_index(pool).await;
        let pass = cancel_moved(pool, LAND_MAINNET, true, Utc::now())
            .await
            .unwrap();
        assert_eq!(pass, None, "no published land-authz cursor");
        assert_eq!(state_of(pool, transferred).await, open());
        assert_eq!(state_of(pool, dissolved).await, open());
        assert_eq!(state_of(pool, custody).await, open());

        sqlx::query("UPDATE shop.chain_cursor SET folded_block=NULL WHERE indexer='rentals'")
            .execute(pool)
            .await
            .unwrap();

        sqlx::query(
            "INSERT INTO land_authz.index_cursor (network, land_registry, estate_registry, last_block, folded_block, folded_at, full_replay_started) \
             VALUES ($1, $2, $3, 5, 5, timezone('UTC', now()), true)",
        )
        .bind(LAND_MAINNET.network)
        .bind(land)
        .bind(estate)
        .execute(pool)
        .await
        .unwrap();

        let pass = cancel_moved(pool, LAND_MAINNET, true, Utc::now())
            .await
            .unwrap();
        assert_eq!(pass, Some(2));
        assert_eq!(
            state_of(pool, transferred).await,
            cancelled(REASON_TRANSFERRED)
        );
        assert_eq!(state_of(pool, custody).await, open());
        assert_eq!(state_of(pool, dissolved).await, cancelled(REASON_DISSOLVED));
        for id in [trailing, kept, unindexed, whole] {
            assert_eq!(state_of(pool, id).await, open(), "{id}");
        }
        db.drop().await;
    }

    /// The refresh route's sync: the listing's own Rentals logs while the
    /// index is published (a nonce bump), then the asset row it read (a
    /// transfer, a dissolved estate) and expiry; a closed listing is left.
    #[tokio::test]
    async fn the_refresh_syncs_the_status() {
        let Some(db) = OwnedDatabase::new("rental_refresh", Schema::Full, 2).await else {
            return;
        };
        let pool = &db.pool;
        publish_rentals_index(pool).await;
        let row = |owner: &str, category: &str, estate_size: Option<i32>| LandNft {
            nft_id: "x".into(),
            category: category.into(),
            owner_address: owner.into(),
            search_text: String::new(),
            distance_to_plaza: None,
            adjacent_to_road: None,
            estate_size,
            created_at: 0,
            // Newer than the seeded `nft_updated_at`.
            updated_at: Utc::now().timestamp() + 60,
            transferred_at: Utc::now().timestamp() + 60,
            transfer_block: Some(1),
            membership_block: 1,
            metadata_block: 1,
            membership_checked_at: Some(Utc::now().timestamp() + 60),
            land_cursor_updated_at: None,
        };
        let now = Utc::now();

        let held = listing(pool, LAND_REGISTRY_MAINNET, "1", 1).await;
        sync_listing(pool, held, Some(&row(LESSOR, "parcel", None)), now)
            .await
            .unwrap();
        assert_eq!(state_of(pool, held).await, open());
        sync_listing(pool, held, None, now).await.unwrap();
        assert_eq!(
            state_of(pool, held).await,
            open(),
            "no asset row decides nothing"
        );
        let older = LandNft {
            updated_at: 1_600_000_000,
            transferred_at: 1_600_000_000,
            ..row(OTHER, "parcel", None)
        };
        sync_listing(pool, held, Some(&older), now).await.unwrap();
        assert_eq!(
            state_of(pool, held).await,
            open(),
            "an asset row older than the stored one decides nothing"
        );
        sync_listing(pool, held, Some(&row(OTHER, "parcel", None)), now)
            .await
            .unwrap();
        assert_eq!(state_of(pool, held).await, cancelled(REASON_TRANSFERRED));
        sync_listing(pool, held, Some(&row(OTHER, "estate", Some(0))), now)
            .await
            .unwrap();
        assert_eq!(
            state_of(pool, held).await,
            cancelled(REASON_TRANSFERRED),
            "a closed listing is left"
        );

        let estate = listing(pool, ESTATE_REGISTRY_MAINNET, "10", 2).await;
        sync_listing(pool, estate, Some(&row(LESSOR, "estate", None)), now)
            .await
            .unwrap();
        assert_eq!(
            state_of(pool, estate).await,
            open(),
            "an unknown size is not dissolved"
        );
        sqlx::query(
            "UPDATE signatures.rental_assets SET nft_updated_at=to_timestamp($1) AT TIME ZONE 'UTC'
            WHERE contract_address=$2 AND token_id=10",
        )
        .bind(now.timestamp() - 120)
        .bind(ESTATE_REGISTRY_MAINNET)
        .execute(pool)
        .await
        .unwrap();
        let trailing = LandNft {
            membership_checked_at: Some(now.timestamp() - 60),
            ..row(LESSOR, "estate", Some(0))
        };
        sync_listing(pool, estate, Some(&trailing), now)
            .await
            .unwrap();
        assert_eq!(
            state_of(pool, estate).await,
            open(),
            "LAND's empty observation predates the listing"
        );
        sync_listing(pool, estate, Some(&row(LESSOR, "estate", Some(0))), now)
            .await
            .unwrap();
        assert_eq!(state_of(pool, estate).await, cancelled(REASON_DISSOLVED));

        let stale = listing(pool, LAND_REGISTRY_MAINNET, "2", 3).await;
        expire(pool, stale).await;
        sync_listing(pool, stale, Some(&row(LESSOR, "parcel", None)), now)
            .await
            .unwrap();
        assert_eq!(state_of(pool, stale).await, cancelled(REASON_EXPIRED));

        // A nonce bump the rentals index holds counts once it is published.
        let bumped = listing(pool, LAND_REGISTRY_MAINNET, "3", 4).await;
        sqlx::query("DELETE FROM shop.chain_cursor WHERE indexer='rentals'")
            .execute(pool)
            .await
            .unwrap();
        let bump = index::decode_log(
            &index::tests::asset_index_log(
                LESSOR,
                LAND_REGISTRY_MAINNET,
                alloy_primitives::U256::from(3u8),
                1,
                50,
                0,
            ),
            1_700_000_000,
        )
        .unwrap()
        .unwrap();
        let mut conn = pool.acquire().await.unwrap();
        index::insert_events(&mut conn, index::RentalsChain::Mainnet, &[bump])
            .await
            .unwrap();
        drop(conn);
        sync_listing(pool, bumped, Some(&row(LESSOR, "parcel", None)), now)
            .await
            .unwrap();
        assert_eq!(
            state_of(pool, bumped).await,
            open(),
            "the rentals index is not published"
        );
        sqlx::query(
            "INSERT INTO shop.chain_cursor (indexer, network, start_block, last_block, folded_block, folded_at, full_history, chain_id) \
             VALUES ('rentals', 'ethereum', 1, 49, 49, timezone('UTC', now()), true, 1)",
        )
        .execute(pool)
        .await
        .unwrap();
        sync_listing(pool, bumped, Some(&row(LESSOR, "parcel", None)), Utc::now())
            .await
            .unwrap();
        assert_eq!(
            state_of(pool, bumped).await,
            open(),
            "the nonce bump is above the published height"
        );
        sqlx::query(
            "UPDATE shop.chain_cursor SET last_block=50, folded_block=50 WHERE indexer='rentals'",
        )
        .execute(pool)
        .await
        .unwrap();
        sync_listing(pool, bumped, Some(&row(LESSOR, "parcel", None)), Utc::now())
            .await
            .unwrap();
        assert_eq!(state_of(pool, bumped).await, cancelled(index::CANCEL_NONCE));

        // A rent of the expired listing indexed after its cancellation
        // executes it.
        let rent = index::decode_log(
            &index::tests::rented_log(
                LAND_REGISTRY_MAINNET,
                alloy_primitives::U256::from(2u8),
                LESSOR,
                OTHER,
                7,
                alloy_primitives::U256::from(5u8),
                &[3u8; 65],
                50,
                1,
            ),
            Utc::now().timestamp() + 120,
        )
        .unwrap()
        .unwrap();
        let mut conn = pool.acquire().await.unwrap();
        index::insert_events(&mut conn, index::RentalsChain::Mainnet, &[rent])
            .await
            .unwrap();
        drop(conn);
        sync_listing(pool, stale, None, Utc::now()).await.unwrap();
        assert_eq!(state_of(pool, stale).await, ("executed".into(), None));
        db.drop().await;
    }
    const TENANT: &str = "0x00000000000000000000000000000000000000b2";

    /// Indexes a rent of LAND `token` by `lessor` at `block` (its log index
    /// too), under a signature no seeded listing carries.
    async fn index_rent(pool: &PgPool, token: u8, lessor: &str, block: u64, block_time: i64) {
        let rent = index::decode_log(
            &index::tests::rented_log(
                LAND_REGISTRY_MAINNET,
                alloy_primitives::U256::from(token),
                lessor,
                TENANT,
                7,
                alloy_primitives::U256::from(5u8),
                &[0xee, block as u8, token],
                block,
                block,
            ),
            block_time,
        )
        .unwrap()
        .unwrap();
        let mut conn = pool.acquire().await.unwrap();
        index::insert_events(&mut conn, index::RentalsChain::Mainnet, &[rent])
            .await
            .unwrap();
    }

    async fn publish_rentals_index(pool: &PgPool) {
        sqlx::query(
            "INSERT INTO shop.chain_cursor (indexer, network, start_block, last_block, folded_block, folded_at, full_history, chain_id) \
             VALUES ('rentals', 'ethereum', 1, 50, 50, timezone('UTC', now()), true, 1)",
        )
        .execute(pool)
        .await
        .unwrap();
    }

    async fn wait_for_cursor_lock(pool: &PgPool) {
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            loop {
                let waiting: bool = sqlx::query_scalar(
                    "SELECT EXISTS (SELECT 1 FROM pg_stat_activity \
                     WHERE datname=current_database() AND wait_event_type='Lock' \
                       AND query ILIKE '%shop.chain_cursor%' AND query ILIKE '%FOR SHARE%')",
                )
                .fetch_one(pool)
                .await
                .unwrap();
                if waiting {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("decision waits for the published cursor lock");
    }

    async fn wait_for_land_cursor_lock(pool: &PgPool) {
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            loop {
                let waiting: bool = sqlx::query_scalar(
                    "SELECT EXISTS (SELECT 1 FROM pg_stat_activity \
                     WHERE datname=current_database() AND wait_event_type='Lock' \
                       AND query ILIKE '%land_authz.index_cursor%' AND query ILIKE '%FOR SHARE%')",
                )
                .fetch_one(pool)
                .await
                .unwrap();
                if waiting {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("PATCH waits for the observed LAND cursor lock");
    }

    /// The parcel goes to the Rentals contract an hour from now, with no rent.
    async fn move_into_custody(pool: &PgPool, token: i32) {
        sqlx::query(
            "INSERT INTO land_authz.token_right (token_address, token_id, owner, updated_block, updated_log) VALUES ($1, $2, $3, 5, 0)",
        )
        .bind(LAND_MAINNET.land_registry)
        .bind(token)
        .bind(RENTALS)
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO land_authz.authz_event (block_number, log_index, block_time, token_address, kind, token_id, account) VALUES (5, 0, $1, $2, 'transfer', $3, $4)",
        )
        .bind(Utc::now().timestamp() + 3600)
        .bind(LAND_MAINNET.land_registry)
        .bind(token)
        .bind(RENTALS)
        .execute(pool)
        .await
        .unwrap();
    }

    /// A parcel nobody moved, read from the LAND publication `revision`.
    fn parcel(owner: &str, revision: NaiveDateTime) -> LandNft {
        LandNft {
            nft_id: "test".into(),
            category: "parcel".into(),
            owner_address: owner.into(),
            search_text: String::new(),
            distance_to_plaza: None,
            adjacent_to_road: None,
            estate_size: None,
            created_at: 1,
            updated_at: Utc::now().timestamp() + 3600,
            transferred_at: 1,
            transfer_block: Some(5),
            membership_block: 0,
            metadata_block: 5,
            membership_checked_at: None,
            land_cursor_updated_at: Some(revision),
        }
    }

    /// The lessor raises the asset's nonce, which closes its listings.
    async fn raise_asset_nonce(pool: &PgPool, token: u8) {
        let log = index::tests::asset_index_log(
            LESSOR,
            LAND_REGISTRY_MAINNET,
            alloy_primitives::U256::from(token),
            1,
            50,
            0,
        );
        let raise = index::decode_log(&log, 1_700_000_000).unwrap().unwrap();
        let mut conn = pool.acquire().await.unwrap();
        index::insert_events(&mut conn, index::RentalsChain::Mainnet, &[raise])
            .await
            .unwrap();
    }

    /// Anybody can ask for a refresh. One that writes nothing must not wait
    /// for a publication row, or hold one that a walk waits for.
    #[tokio::test]
    async fn a_refresh_that_writes_nothing_locks_no_publication() {
        let Some(db) = OwnedDatabase::new("rental_refresh_no_locks", Schema::Full, 4).await else {
            return;
        };
        let pool = &db.pool;
        publish_rentals_index(pool).await;
        let revision = publish_land_index(pool, 5).await;
        let unchanged = listing(pool, LAND_REGISTRY_MAINNET, "36", 36).await;
        // The log lacks its rent, and the asset has another open listing.
        let refused = listing(pool, LAND_REGISTRY_MAINNET, "37", 37).await;
        sqlx::query("UPDATE signatures.rentals SET status='executed',started_at=timezone('UTC',now()) WHERE id=$1")
            .bind(refused)
            .execute(pool)
            .await
            .unwrap();
        listing(pool, LAND_REGISTRY_MAINNET, "37", 38).await;
        let closed = listing(pool, LAND_REGISTRY_MAINNET, "39", 39).await;
        sqlx::query("UPDATE signatures.rentals SET status='cancelled',cancel_reason='transferred' WHERE id=$1")
            .bind(closed)
            .execute(pool)
            .await
            .unwrap();

        let mut walks = pool.begin().await.unwrap();
        for table in ["shop.chain_cursor", "land_authz.index_cursor"] {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT 1 FROM {table} FOR UPDATE"
            )))
            .execute(&mut *walks)
            .await
            .unwrap();
        }
        let moved = LandNft {
            transferred_at: Utc::now().timestamp() + 3600,
            ..parcel(OTHER, revision)
        };
        for (id, nft, status) in [
            (unchanged, parcel(LESSOR, revision), "open"),
            (refused, parcel(LESSOR, revision), "executed"),
            (closed, moved, "cancelled"),
        ] {
            let refresh = sync_listing(pool, id, Some(&nft), Utc::now());
            let outcome = tokio::time::timeout(std::time::Duration::from_secs(5), refresh)
                .await
                .unwrap_or_else(|_| panic!("the {status} listing waits for a walk"));
            assert_eq!(outcome.unwrap(), SyncOutcome::Applied);
            assert_eq!(state_of(pool, id).await.0, status);
        }
        walks.rollback().await.unwrap();
        db.drop().await;
    }

    /// The fold writes a window's verdicts before it is published. A refresh in
    /// between must not put back what the published events alone say, and still
    /// corrects a listing that the window does not touch.
    #[tokio::test]
    async fn a_refresh_leaves_the_verdicts_of_an_unpublished_window() {
        let Some(db) = OwnedDatabase::new("rental_unpublished", Schema::Full, 4).await else {
            return;
        };
        let pool = &db.pool;
        publish_rentals_index(pool).await;
        let revision = publish_land_index(pool, 5).await;
        // Published through block 50. (kind, block, listing signature)
        let earlier = ("rented", 40, 200);
        let claimed = |token| vec![earlier, ("rented", 45, token), ("claimed", 60, 0)];
        for (token, events, stored, expired, expected) in [
            // Rented in the window.
            (
                50,
                vec![earlier, ("rented", 60, 50)],
                "executed",
                false,
                "executed",
            ),
            // Claimed in the window, which is not folded yet. No ordinary fold
            // would correct an expiry written here.
            (51, claimed(51), "open", false, "open"),
            (52, claimed(52), "open", true, "open"),
            // An event of the window that changes nothing.
            (
                53,
                vec![("rented", 45, 53), ("rented", 60, 201)],
                "open",
                false,
                "executed",
            ),
        ] {
            let id = listing(pool, LAND_REGISTRY_MAINNET, &token.to_string(), token).await;
            for (kind, block, n) in events {
                let signature = (kind == "rented").then(|| format!("0x{}", hex::encode([n; 65])));
                sqlx::query(
                    "INSERT INTO shop.rental_event(network,block_number,log_index,block_time,rentals_address,kind,contract_address,token_id,signer,tenant,rental_days,price_per_day,signature,tx_hash) \
                     VALUES ('ethereum',$1,$2,1700000000,$3,$4,$5,$2,$6,$7,1,1,$8,'0x01')",
                )
                .bind(block)
                .bind(i32::from(token))
                .bind(RENTALS)
                .bind(kind)
                .bind(LAND_REGISTRY_MAINNET)
                .bind(LESSOR)
                .bind(OTHER)
                .bind(signature)
                .execute(pool)
                .await
                .unwrap();
            }
            sqlx::query(
                "UPDATE signatures.rentals SET status=$2::signatures.rental_status WHERE id=$1",
            )
            .bind(id)
            .bind(stored)
            .execute(pool)
            .await
            .unwrap();
            if expired {
                expire(pool, id).await;
            }
            let outcome = sync_listing(pool, id, Some(&parcel(LESSOR, revision)), Utc::now())
                .await
                .unwrap();
            assert_eq!(outcome, SyncOutcome::Applied, "{token}");
            assert_eq!(state_of(pool, id).await.0, expected, "{token}");
        }
        db.drop().await;
    }

    /// The fold updates its listings, then locks the cursor. A refresh or a
    /// status pass that closes the same listing must not lock them the other
    /// way round.
    #[tokio::test]
    async fn closing_a_listing_does_not_deadlock_with_the_fold_that_closes_it() {
        let Some(db) = OwnedDatabase::new("rental_close_order", Schema::Full, 4).await else {
            return;
        };
        let pool = &db.pool;
        publish_rentals_index(pool).await;
        let revision = publish_land_index(pool, 5).await;
        raise_asset_nonce(pool, 40).await;
        move_into_custody(pool, 42).await;
        for (token, writer) in [
            (40, "the nonce"),
            (41, "the transfer"),
            (42, "the status pass"),
        ] {
            let id = listing(pool, LAND_REGISTRY_MAINNET, &token.to_string(), token).await;
            let mut fold = pool.begin().await.unwrap();
            let pid: i32 = sqlx::query_scalar(
                "UPDATE signatures.rentals SET status='cancelled',cancel_reason='nonce' WHERE id=$1 RETURNING pg_backend_pid()",
            )
            .bind(id)
            .fetch_one(&mut *fold)
            .await
            .unwrap();
            let nft = LandNft {
                transferred_at: Utc::now().timestamp() + 3600,
                ..parcel(if token == 41 { OTHER } else { LESSOR }, revision)
            };
            let closing = pool.clone();
            let close = tokio::spawn(async move {
                if token == 42 {
                    cancel_moved(&closing, LAND_MAINNET, true, Utc::now())
                        .await
                        .map(|_| ())
                } else {
                    sync_listing(&closing, id, Some(&nft), Utc::now())
                        .await
                        .map(|_| ())
                }
            });
            tokio::time::timeout(std::time::Duration::from_secs(5), async {
                while !sqlx::query_scalar::<_, bool>(
                    "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid)))",
                )
                .bind(pid)
                .fetch_one(pool)
                .await
                .unwrap()
                {
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap_or_else(|_| panic!("{writer} waits for the listing"));
            sqlx::query("SELECT 1 FROM shop.chain_cursor WHERE indexer='rentals' FOR UPDATE")
                .execute(&mut *fold)
                .await
                .unwrap_or_else(|e| panic!("the fold against {writer}: {e}"));
            fold.commit().await.unwrap();
            close
                .await
                .unwrap()
                .unwrap_or_else(|e| panic!("{writer}: {e}"));
            assert_eq!(state_of(pool, id).await, cancelled(index::CANCEL_NONCE));
        }
        db.drop().await;
    }

    #[tokio::test]
    async fn refresh_revalidates_the_rentals_cursor_before_folding_events() {
        let Some(db) = OwnedDatabase::new("rental_refresh_cursor_rewind", Schema::Full, 4).await
        else {
            return;
        };
        let pool = &db.pool;
        let mut listener = sqlx::postgres::PgListener::connect_with(pool)
            .await
            .unwrap();
        listener.listen("catalyst_jobs").await.unwrap();
        let topic = crate::shared::notifications::wake::MAP_INPUTS;
        let id = listing(pool, LAND_REGISTRY_MAINNET, "33", 33).await;
        publish_rentals_index(pool).await;
        let bump = index::decode_log(
            &index::tests::asset_index_log(
                LESSOR,
                LAND_REGISTRY_MAINNET,
                alloy_primitives::U256::from(33u8),
                1,
                50,
                0,
            ),
            1_700_000_000,
        )
        .unwrap()
        .unwrap();
        let mut conn = pool.acquire().await.unwrap();
        index::insert_events(&mut conn, index::RentalsChain::Mainnet, &[bump])
            .await
            .unwrap();
        drop(conn);

        let mut lock = pool.begin().await.unwrap();
        sqlx::query(
            "SELECT 1 FROM shop.chain_cursor WHERE indexer='rentals' AND network='ethereum' FOR UPDATE",
        )
        .execute(&mut *lock)
        .await
        .unwrap();
        let route_pool = pool.clone();
        let refresh =
            tokio::spawn(async move { sync_listing(&route_pool, id, None, Utc::now()).await });
        wait_for_cursor_lock(pool).await;
        sqlx::query(
            "UPDATE shop.chain_cursor SET folded_block=NULL WHERE indexer='rentals' AND network='ethereum'",
        )
        .execute(&mut *lock)
        .await
        .unwrap();
        lock.commit().await.unwrap();

        assert_eq!(
            refresh.await.unwrap().unwrap(),
            SyncOutcome::RentalsUnavailable
        );
        assert_eq!(state_of(pool, id).await, open());
        crate::jobs::assert_no_hint(pool, &mut listener, topic).await;
        sqlx::query("UPDATE shop.chain_cursor SET folded_block=last_block WHERE indexer='rentals'")
            .execute(pool)
            .await
            .unwrap();
        sync_listing(pool, id, None, Utc::now()).await.unwrap();
        assert_eq!(state_of(pool, id).await, cancelled(index::CANCEL_NONCE));
        let hint = tokio::time::timeout(std::time::Duration::from_secs(5), listener.recv())
            .await
            .expect("committed fold wakes the grid")
            .unwrap();
        assert_eq!(hint.payload(), topic);
        sync_listing(pool, id, None, Utc::now()).await.unwrap();
        crate::jobs::assert_no_hint(pool, &mut listener, topic).await;
        drop(listener);
        db.drop().await;
    }

    /// A pass that publishes while a refresh writes costs the refresh another
    /// try, and not its answer.
    #[tokio::test]
    async fn a_refresh_decides_again_when_the_cursor_moved_and_is_still_published() {
        let Some(db) = OwnedDatabase::new("rental_refresh_retry", Schema::Full, 4).await else {
            return;
        };
        let pool = &db.pool;
        publish_rentals_index(pool).await;
        raise_asset_nonce(pool, 34).await;
        for (token, reason) in [(34, index::CANCEL_NONCE), (35, REASON_EXPIRED)] {
            let id = listing(pool, LAND_REGISTRY_MAINNET, &token.to_string(), token).await;
            if reason == REASON_EXPIRED {
                expire(pool, id).await;
            }
            let mut pass = pool.begin().await.unwrap();
            sqlx::query("SELECT 1 FROM shop.chain_cursor WHERE indexer='rentals' FOR UPDATE")
                .execute(&mut *pass)
                .await
                .unwrap();
            let refreshed = pool.clone();
            let refresh =
                tokio::spawn(async move { sync_listing(&refreshed, id, None, Utc::now()).await });
            wait_for_cursor_lock(pool).await;
            sqlx::query("UPDATE shop.chain_cursor SET last_block=last_block+1,folded_block=folded_block+1 WHERE indexer='rentals'")
                .execute(&mut *pass)
                .await
                .unwrap();
            pass.commit().await.unwrap();
            let outcome = refresh.await.unwrap().unwrap();
            assert_eq!(outcome, SyncOutcome::Applied, "{reason}");
            assert_eq!(state_of(pool, id).await, cancelled(reason));
        }
        db.drop().await;
    }

    #[tokio::test]
    async fn status_pass_discards_cancellation_after_a_rentals_rewind() {
        let Some(db) = OwnedDatabase::new("rental_status_cursor_rewind", Schema::Full, 4).await
        else {
            return;
        };
        let pool = &db.pool;
        let id = listing(pool, LAND_REGISTRY_MAINNET, "34", 34).await;
        publish_rentals_index(pool).await;
        publish_land_index(pool, 5).await;
        move_into_custody(pool, 34).await;

        let mut lock = pool.begin().await.unwrap();
        sqlx::query(
            "SELECT 1 FROM shop.chain_cursor WHERE indexer='rentals' AND network='ethereum' FOR UPDATE",
        )
        .execute(&mut *lock)
        .await
        .unwrap();
        let status_pool = pool.clone();
        let pass = tokio::spawn(async move {
            cancel_moved(&status_pool, LAND_MAINNET, true, Utc::now()).await
        });
        wait_for_cursor_lock(pool).await;
        sqlx::query(
            "UPDATE shop.chain_cursor SET folded_block=NULL WHERE indexer='rentals' AND network='ethereum'",
        )
        .execute(&mut *lock)
        .await
        .unwrap();
        lock.commit().await.unwrap();

        assert_eq!(pass.await.unwrap().unwrap(), Some(0));
        assert_eq!(
            sqlx::query_scalar::<_, Uuid>("SELECT listing_id FROM signatures.rental_recheck")
                .fetch_one(pool)
                .await
                .unwrap(),
            id
        );
        assert_eq!(state_of(pool, id).await, open());
        db.drop().await;
    }

    #[tokio::test]
    async fn refresh_discards_land_cancellation_after_a_rewind() {
        let Some(db) = OwnedDatabase::new("rental_patch_land_rewind", Schema::Full, 4).await else {
            return;
        };
        let pool = &db.pool;
        let id = listing(pool, LAND_REGISTRY_MAINNET, "35", 35).await;
        publish_rentals_index(pool).await;
        let nft = LandNft {
            transferred_at: Utc::now().timestamp() + 3600,
            ..parcel(OTHER, publish_land_index(pool, 5).await)
        };

        let mut lock = pool.begin().await.unwrap();
        sqlx::query("SELECT 1 FROM land_authz.index_cursor WHERE network=$1 FOR UPDATE")
            .bind(LAND_MAINNET.network)
            .execute(&mut *lock)
            .await
            .unwrap();
        let route_pool = pool.clone();
        let refresh =
            tokio::spawn(
                async move { sync_listing(&route_pool, id, Some(&nft), Utc::now()).await },
            );
        wait_for_land_cursor_lock(pool).await;
        sqlx::query("UPDATE land_authz.index_cursor SET folded_block=NULL WHERE network=$1")
            .bind(LAND_MAINNET.network)
            .execute(&mut *lock)
            .await
            .unwrap();
        lock.commit().await.unwrap();

        assert_eq!(
            refresh.await.unwrap().unwrap(),
            SyncOutcome::LandUnavailable
        );
        assert_eq!(state_of(pool, id).await, open());
        db.drop().await;
    }

    #[tokio::test]
    async fn sepolia_status_keeps_unknown_venue_custody_open() {
        let Some(db) = OwnedDatabase::new("rental_sepolia_status", Schema::Full, 2).await else {
            return;
        };
        let pool = &db.pool;
        let venue = crate::rentals::signature::rentals_contract(11_155_111).unwrap();
        let id = seed_listing(
            pool,
            LAND_SEPOLIA.land_registry,
            "55",
            ["0", "0", "0"],
            &format!("0x{}", hex::encode([55u8; 65])),
            LESSOR,
            venue,
        )
        .await;
        // The shared fixture defaults to mainnet. Exercise the signed Sepolia chain.
        sqlx::query("UPDATE signatures.rentals SET chain_id=11155111 WHERE id=$1")
            .bind(id)
            .execute(pool)
            .await
            .unwrap();
        sqlx::query(
            "UPDATE signatures.rental_assets SET chain_id=11155111 WHERE contract_address=$1",
        )
        .bind(LAND_SEPOLIA.land_registry)
        .execute(pool)
        .await
        .unwrap();
        let ix = index::RentalsIndex::sepolia(false);
        use crate::market::chain_walk::{ChainIndex, IndexSettings, test_owner};
        let owner = test_owner(pool, &ix, &IndexSettings::default()).await;
        sqlx::query("INSERT INTO shop.rental_event (network, block_number, log_index, block_time, rentals_address, kind, contract_address, token_id, signer, tenant, rental_days, price_per_day, signature, tx_hash)
                SELECT 'sepolia', 40, 0, 1800000000, rental_contract_address, 'rented', contract_address, token_id, $2, $3, 1, 1, signature, '0xtx' FROM signatures.rentals WHERE id=$1")
            .bind(id).bind(LESSOR).bind(OTHER).execute(pool).await.unwrap();
        ix.fold(pool, None, 40, &owner).await.unwrap();
        assert_eq!(
            state_of(pool, id).await,
            open(),
            "the Sepolia log walk only supplies wallet history"
        );
        let now = Utc::now().timestamp();
        sqlx::query(
            "INSERT INTO land_authz.index_cursor (network, land_registry, estate_registry, last_block, folded_block, folded_at, full_replay_started) \
             VALUES ($1, $2, $3, 40, 40, timezone('UTC', now()), true)",
        )
        .bind(LAND_SEPOLIA.network)
        .bind(LAND_SEPOLIA.land_registry)
        .bind(LAND_SEPOLIA.estate_registry)
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO land_authz.token_right (token_address, token_id, owner, updated_block, updated_log) VALUES ($1, 55, $2, 40, 0)",
        )
        .bind(LAND_SEPOLIA.land_registry)
        .bind(venue)
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO land_authz.authz_event (block_number, log_index, block_time, token_address, token_id, account, kind) VALUES (40, 0, $1, $2, 55, $3, 'transfer')",
        )
        .bind(now + 60)
        .bind(LAND_SEPOLIA.land_registry)
        .bind(venue)
        .execute(pool)
        .await
        .unwrap();
        // A separately published archival cursor on the same database does
        // not change the status policy of a graph-only Sepolia process.
        sqlx::query("UPDATE shop.chain_cursor SET last_block=42,folded_block=41,folded_at=timezone('UTC',now()),full_history=true WHERE indexer='rentals_sepolia'").execute(pool).await.unwrap();
        assert_eq!(
            cancel_moved(pool, LAND_SEPOLIA, false, Utc::now())
                .await
                .unwrap(),
            Some(0),
            "there is no custody evidence for the venue"
        );
        assert_eq!(state_of(pool, id).await, open());
        // A transfer away from the venue is established by LAND alone.
        sqlx::query(
            "UPDATE land_authz.token_right SET owner=$1, updated_block=41 WHERE token_id=55",
        )
        .bind(OTHER)
        .execute(pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO land_authz.authz_event (block_number, log_index, block_time, token_address, token_id, account, kind) VALUES (41, 0, $1, $2, 55, $3, 'transfer')")
            .bind(now + 61).bind(LAND_SEPOLIA.land_registry).bind(OTHER).execute(pool).await.unwrap();
        sqlx::query(
            "UPDATE land_authz.index_cursor SET last_block=41, folded_block=41 WHERE network=$1",
        )
        .bind(LAND_SEPOLIA.network)
        .execute(pool)
        .await
        .unwrap();
        assert_eq!(
            cancel_moved(pool, LAND_SEPOLIA, false, Utc::now())
                .await
                .unwrap(),
            Some(1)
        );
        assert_eq!(state_of(pool, id).await, cancelled(REASON_TRANSFERRED));
        db.drop().await;
    }

    #[tokio::test]
    async fn a_sepolia_catalogue_writer_refolds_listings_after_an_archival_writer() {
        use crate::land_authz::LAND_SEPOLIA;
        use crate::market::chain_walk::{ChainIndex, IndexSettings, test_owner};
        use crate::rentals::index::RentalsIndex;
        let venue = index::RentalsChain::Sepolia.venue();
        let Some(db) =
            crate::market::tests::support::OwnDb::create("sepolia_listing_cutover").await
        else {
            return;
        };
        let pool = &db.pool;
        let id = index::tests::seed_listing(
            pool,
            LAND_SEPOLIA.land_registry,
            "55",
            ["0"; 3],
            "0xabc123",
            LESSOR,
            venue,
        )
        .await;
        sqlx::query("UPDATE signatures.rentals SET chain_id=11155111 WHERE id=$1")
            .bind(id)
            .execute(pool)
            .await
            .unwrap();
        let archive = RentalsIndex::sepolia(false);
        let writer = RentalsIndex::sepolia(true);
        let settings = IndexSettings::default();
        let owner = test_owner(pool, &archive, &settings).await;
        sqlx::query("INSERT INTO shop.rental_event(network,block_number,log_index,block_time,rentals_address,kind,contract_address,token_id,signer,tenant,rental_days,price_per_day,signature,tx_hash)
            SELECT 'sepolia',40,1,1800000000,rental_contract_address,'rented',contract_address,token_id,$2,$3,1,1,signature,'0xtx' FROM signatures.rentals WHERE id=$1")
            .bind(id).bind(LESSOR).bind(OTHER).execute(pool).await.unwrap();
        archive.fold(pool, Some(40), 40, &owner).await.unwrap();
        assert_eq!(state_of(pool, id).await, open());
        let owner = test_owner(pool, &writer, &settings).await;
        writer.fold(pool, Some(40), 40, &owner).await.unwrap();
        assert_eq!(state_of(pool, id).await.0, "executed");
        let generation:i64=sqlx::query_scalar("SELECT position FROM shop.worker_progress WHERE worker='rental_listing_generation' AND scope=11155111").fetch_one(pool).await.unwrap();
        assert_eq!(generation, owner.generation);
        // The same generation's next fold finds no event past its block:
        // the stored verdict and the generation row stay.
        writer.fold(pool, Some(40), 40, &owner).await.unwrap();
        assert_eq!(state_of(pool, id).await.0, "executed");
        let generation:i64=sqlx::query_scalar("SELECT position FROM shop.worker_progress WHERE worker='rental_listing_generation' AND scope=11155111").fetch_one(pool).await.unwrap();
        assert_eq!(generation, owner.generation);
        db.drop().await;
    }

    /// Publishes the land-authz index at `block`, or moves it there. Returns
    /// the publication's revision, as the asset reader observes it.
    async fn publish_land_index(pool: &PgPool, block: i64) -> NaiveDateTime {
        sqlx::query_scalar(
            "INSERT INTO land_authz.index_cursor (network, land_registry, estate_registry, last_block, folded_block, folded_at, full_replay_started) \
             VALUES ($1, $2, $3, $4, $4, timezone('UTC', now()), true) \
             ON CONFLICT (network) DO UPDATE SET last_block = $4, folded_block = $4, folded_at = EXCLUDED.folded_at \
             RETURNING updated_at",
        )
        .bind(LAND_MAINNET.network)
        .bind(LAND_REGISTRY_MAINNET)
        .bind(ESTATE_REGISTRY_MAINNET)
        .bind(block)
        .fetch_one(pool)
        .await
        .unwrap()
    }

    /// Custody evidence: a token in the Rentals contract stays unknown
    /// until the Rentals cursor reaches its arrival. Once published, a
    /// covering rent keeps the listing only when it names this lessor; no
    /// covering rent means nobody holds custody and cancels it.
    #[tokio::test]
    async fn the_pass_reads_custody_from_a_rent_no_older_than_the_arrival() {
        let Some(db) = OwnedDatabase::new("rental_custody", Schema::Full, 2).await else {
            return;
        };
        let pool = &db.pool;
        let land = LAND_REGISTRY_MAINNET;
        let held = listing(pool, land, "1", 1).await;
        let rented_by_other = listing(pool, land, "2", 2).await;
        let unindexed = listing(pool, land, "3", 3).await;
        let no_rent = listing(pool, land, "4", 4).await;
        let cursor_behind_arrival = listing(pool, land, "5", 5).await;
        let later = Utc::now().timestamp() + 3_600;
        sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
            "INSERT INTO land_authz.token_right (token_address, token_id, owner, updated_block, updated_log) VALUES \
                ('{land}', 1, '{RENTALS}', 40, 0), ('{land}', 2, '{RENTALS}', 40, 1), ('{land}', 3, '{RENTALS}', 40, 2), \
                ('{land}', 4, '{RENTALS}', 40, 3), ('{land}', 5, '{RENTALS}', 45, 0); \
             INSERT INTO land_authz.authz_event (block_number, log_index, block_time, token_address, kind, token_id, account) VALUES \
                (40, 0, {later}, '{land}', 'transfer', 1, '{RENTALS}'), (40, 1, {later}, '{land}', 'transfer', 2, '{RENTALS}'), \
                (40, 2, {later}, '{land}', 'transfer', 3, '{RENTALS}'), (40, 3, {later}, '{land}', 'transfer', 4, '{RENTALS}'), \
                (45, 0, {later}, '{land}', 'transfer', 5, '{RENTALS}')"
        )))
        .execute(pool)
        .await
        .unwrap();
        publish_land_index(pool, 45).await;
        // The rent of each transfer's block, and for token 3 only a rent
        // from before the previous lessor's claim.
        index_rent(pool, 1, LESSOR, 40, later).await;
        index_rent(pool, 2, OTHER, 41, later).await;
        index_rent(pool, 3, OTHER, 10, 1_600_000_000).await;

        let pass = cancel_moved(pool, LAND_MAINNET, true, Utc::now())
            .await
            .unwrap();
        assert_eq!(pass, Some(0), "no published custody evidence");
        assert_eq!(state_of(pool, rented_by_other).await, open());

        publish_rentals_index(pool).await;
        sqlx::query(
            "UPDATE shop.chain_cursor SET last_block=40,folded_block=40 WHERE indexer='rentals'",
        )
        .execute(pool)
        .await
        .unwrap();
        let withheld = cancel_moved(pool, LAND_MAINNET, true, Utc::now())
            .await
            .unwrap();
        assert_eq!(withheld, Some(2));
        assert_eq!(
            state_of(pool, rented_by_other).await,
            open(),
            "rent 41 is above the published Rentals head"
        );
        assert_eq!(
            state_of(pool, unindexed).await,
            cancelled(REASON_TRANSFERRED)
        );
        assert_eq!(state_of(pool, no_rent).await, cancelled(REASON_TRANSFERRED));
        assert_eq!(
            state_of(pool, cursor_behind_arrival).await,
            open(),
            "the Rentals cursor has not reached the transfer into custody"
        );
        sqlx::query(
            "UPDATE shop.chain_cursor SET last_block=50,folded_block=50 WHERE indexer='rentals'",
        )
        .execute(pool)
        .await
        .unwrap();
        let pass = cancel_moved(pool, LAND_MAINNET, true, Utc::now())
            .await
            .unwrap();
        assert_eq!(pass, Some(2));
        assert_eq!(
            state_of(pool, rented_by_other).await,
            cancelled(REASON_TRANSFERRED),
            "held for another lessor"
        );
        assert_eq!(state_of(pool, held).await, open(), "held for the lessor");
        assert_eq!(
            state_of(pool, unindexed).await,
            cancelled(REASON_TRANSFERRED)
        );
        assert_eq!(state_of(pool, no_rent).await, cancelled(REASON_TRANSFERRED));
        assert_eq!(
            state_of(pool, cursor_behind_arrival).await,
            cancelled(REASON_TRANSFERRED)
        );
        db.drop().await;
    }

    /// A burned token (an indexed row without an owner) closes its listing
    /// once the folded transfer is newer than the listing. An estate
    /// without parcels closes only once the folded head is newer than the
    /// listing: a head at or before its creation decides nothing.
    #[tokio::test]
    async fn the_pass_cancels_a_burn_and_waits_for_a_head_past_the_listing() {
        let Some(db) = OwnedDatabase::new("rental_burn", Schema::Full, 2).await else {
            return;
        };
        let pool = &db.pool;
        let (land, estate) = (LAND_REGISTRY_MAINNET, ESTATE_REGISTRY_MAINNET);
        let burned = listing(pool, land, "1", 1).await;
        let empty = listing(pool, estate, "10", 2).await;
        let empty_at_head = listing(pool, estate, "11", 3).await;
        let later = Utc::now().timestamp() + 3_600;
        let before = 1_600_000_000_i64;
        // Created in the very second of the head the first pass folds.
        sqlx::query("UPDATE signatures.rentals SET created_at = to_timestamp($2) AT TIME ZONE 'UTC' WHERE id = $1")
            .bind(empty_at_head)
            .bind(before as f64)
            .execute(pool)
            .await
            .unwrap();
        let zero = alloy_primitives::Address::ZERO.to_string();
        sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
            "INSERT INTO land_authz.token_right (token_address, token_id, owner, updated_block, updated_log) VALUES \
                ('{land}', 1, NULL, 5, 0), ('{estate}', 10, '{LESSOR}', 1, 0), ('{estate}', 11, '{LESSOR}', 1, 1); \
             INSERT INTO land_authz.authz_event (block_number, log_index, block_time, token_address, kind, token_id, account) VALUES \
                (2, 0, {before}, '{land}', 'transfer', 1, '{LESSOR}'), (5, 0, {later}, '{land}', 'transfer', 1, '{zero}')"
        )))
        .execute(pool)
        .await
        .unwrap();

        publish_land_index(pool, 2).await;
        publish_rentals_index(pool).await;
        let pass = cancel_moved(pool, LAND_MAINNET, true, Utc::now())
            .await
            .unwrap();
        assert_eq!(pass, Some(0));
        assert_eq!(
            state_of(pool, burned).await,
            open(),
            "no folded transfer after the listing"
        );
        assert_eq!(
            state_of(pool, empty).await,
            open(),
            "the folded head is older than the listing"
        );
        assert_eq!(
            state_of(pool, empty_at_head).await,
            open(),
            "the folded head is as old as the listing"
        );

        publish_land_index(pool, 5).await;
        let pass = cancel_moved(pool, LAND_MAINNET, true, Utc::now())
            .await
            .unwrap();
        assert_eq!(pass, Some(3));
        assert_eq!(state_of(pool, burned).await, cancelled(REASON_TRANSFERRED));
        assert_eq!(state_of(pool, empty).await, cancelled(REASON_DISSOLVED));
        assert_eq!(
            state_of(pool, empty_at_head).await,
            cancelled(REASON_DISSOLVED)
        );
        db.drop().await;
    }

    /// The refresh route treats an older rent as no custody record for the
    /// token's current arrival, so the listing is transferred away.
    #[tokio::test]
    async fn the_refresh_reads_custody_from_a_rent_no_older_than_the_asset_row() {
        let Some(db) = OwnedDatabase::new("rental_refresh_custody", Schema::Full, 2).await else {
            return;
        };
        let pool = &db.pool;
        let arrived = Utc::now().timestamp() + 60;
        let in_custody = LandNft {
            nft_id: "x".into(),
            category: "parcel".into(),
            owner_address: RENTALS.into(),
            search_text: String::new(),
            distance_to_plaza: None,
            adjacent_to_road: None,
            estate_size: None,
            created_at: 0,
            updated_at: arrived,
            transferred_at: arrived,
            transfer_block: Some(40),
            membership_block: 0,
            metadata_block: 1,
            membership_checked_at: None,
            land_cursor_updated_at: None,
        };
        publish_rentals_index(pool).await;

        let unindexed = listing(pool, LAND_REGISTRY_MAINNET, "1", 1).await;
        index_rent(pool, 1, OTHER, 10, arrived - 86_400).await;
        sync_listing(pool, unindexed, Some(&in_custody), Utc::now())
            .await
            .unwrap();
        assert_eq!(
            state_of(pool, unindexed).await,
            cancelled(REASON_TRANSFERRED),
            "a rent older than the arrival does not cover custody"
        );
        index_rent(pool, 1, OTHER, 40, arrived).await;
        sync_listing(pool, unindexed, Some(&in_custody), Utc::now())
            .await
            .unwrap();
        assert_eq!(
            state_of(pool, unindexed).await,
            cancelled(REASON_TRANSFERRED),
            "held for another lessor"
        );

        let held = listing(pool, LAND_REGISTRY_MAINNET, "2", 2).await;
        index_rent(pool, 2, LESSOR, 41, arrived).await;
        sync_listing(pool, held, Some(&in_custody), Utc::now())
            .await
            .unwrap();
        assert_eq!(state_of(pool, held).await, open(), "held for the lessor");
        db.drop().await;
    }
    /// Expiration wins over an invalidated nonce even if the deadline
    /// passes after reading the verdict. A matching rent still wins.
    #[tokio::test]
    async fn the_fold_keeps_the_reason_of_an_expired_listing() {
        let Some(db) = OwnedDatabase::new("rental_fold_guard", Schema::Full, 2).await else {
            return;
        };
        let pool = &db.pool;
        let id = listing(pool, LAND_REGISTRY_MAINNET, "1", 1).await;
        let decoded = |log| index::decode_log(&log, 1_700_000_000).unwrap().unwrap();
        let token = alloy_primitives::U256::from(1u8);
        let mut conn = pool.acquire().await.unwrap();
        let bump = decoded(index::tests::asset_index_log(
            LESSOR,
            LAND_REGISTRY_MAINNET,
            token,
            1,
            50,
            0,
        ));
        index::insert_events(&mut conn, index::RentalsChain::Mainnet, &[bump])
            .await
            .unwrap();
        let verdicts =
            index::changed_verdicts(&mut conn, index::RentalsChain::Mainnet, RENTALS, -1, None)
                .await
                .unwrap();
        assert_eq!(
            verdicts
                .iter()
                .map(|v| (v.id, v.status))
                .collect::<Vec<_>>(),
            [(id, "cancelled")]
        );

        expire(pool, id).await;
        let written = index::apply_verdicts(&mut conn, &verdicts, Utc::now().naive_utc())
            .await
            .unwrap();
        assert_eq!(written, 1);
        assert_eq!(
            index::apply_verdicts(&mut conn, &verdicts, Utc::now().naive_utc())
                .await
                .unwrap(),
            0
        );
        assert_eq!(state_of(pool, id).await, cancelled(REASON_EXPIRED));

        let rent = decoded(index::tests::rented_log(
            LAND_REGISTRY_MAINNET,
            token,
            LESSOR,
            OTHER,
            7,
            alloy_primitives::U256::from(5u8),
            &[1u8; 65],
            51,
            0,
        ));
        index::insert_events(&mut conn, index::RentalsChain::Mainnet, &[rent])
            .await
            .unwrap();
        let verdicts =
            index::changed_verdicts(&mut conn, index::RentalsChain::Mainnet, RENTALS, -1, None)
                .await
                .unwrap();
        let written = index::apply_verdicts(&mut conn, &verdicts, Utc::now().naive_utc())
            .await
            .unwrap();
        assert_eq!(written, 1);
        assert_eq!(state_of(pool, id).await, ("executed".into(), None));
        drop(conn);
        db.drop().await;
    }

    /// A window holds the check rows of its events' listings while it waits
    /// for the cursor that the status pass holds.
    #[tokio::test]
    async fn the_status_pass_does_not_wait_for_a_window_that_waits_for_it() {
        let Some(db) = OwnedDatabase::new("rental_recheck_order", Schema::Full, 4).await else {
            return;
        };
        let pool = &db.pool;
        publish_rentals_index(pool).await;
        publish_land_index(pool, 5).await;
        move_into_custody(pool, 43).await;
        let closing = listing(pool, LAND_REGISTRY_MAINNET, "43", 43).await;
        let indexed = listing(pool, LAND_REGISTRY_MAINNET, "44", 44).await;
        let queued = async || -> Vec<Uuid> {
            sqlx::query_scalar("SELECT listing_id FROM signatures.rental_recheck")
                .fetch_all(pool)
                .await
                .unwrap()
        };
        assert_eq!(queued().await.len(), 2);

        let mut window = pool.begin().await.unwrap();
        let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *window)
            .await
            .unwrap();
        let event = index::decode_log(
            &index::tests::asset_index_log(
                OTHER,
                LAND_REGISTRY_MAINNET,
                alloy_primitives::U256::from(44u8),
                0,
                60,
                0,
            ),
            1_700_000_000,
        )
        .unwrap()
        .unwrap();
        index::insert_events(&mut window, index::RentalsChain::Mainnet, &[event])
            .await
            .unwrap();
        let passing = pool.clone();
        let pass =
            tokio::spawn(
                async move { cancel_moved(&passing, LAND_MAINNET, true, Utc::now()).await },
            );
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while !pass.is_finished()
                && !sqlx::query_scalar::<_, bool>(
                    "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid)))",
                )
                .bind(pid)
                .fetch_one(pool)
                .await
                .unwrap()
            {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the pass ends or waits for the window");
        sqlx::query("SELECT 1 FROM shop.chain_cursor WHERE indexer='rentals' FOR UPDATE")
            .execute(&mut *window)
            .await
            .expect("the window gets its cursor");
        window.commit().await.unwrap();
        assert_eq!(pass.await.unwrap().unwrap(), Some(1));
        assert_eq!(state_of(pool, closing).await, cancelled("transferred"));
        assert_eq!(queued().await, [indexed], "checked again after its event");
        db.drop().await;
    }

    #[tokio::test]
    async fn a_refresh_closes_an_expired_listing_whose_rent_is_gone() {
        let Some(db) = OwnedDatabase::new("rental_refresh_rent_gone", Schema::Full, 2).await else {
            return;
        };
        let pool = &db.pool;
        let id = listing(pool, LAND_REGISTRY_MAINNET, "36", 36).await;
        publish_rentals_index(pool).await;
        // An event of the asset that spends no nonce, so the log has a say.
        let event = index::decode_log(
            &index::tests::asset_index_log(
                LESSOR,
                LAND_REGISTRY_MAINNET,
                alloy_primitives::U256::from(36u8),
                0,
                40,
                0,
            ),
            1_700_000_000,
        )
        .unwrap()
        .unwrap();
        let mut conn = pool.acquire().await.unwrap();
        index::insert_events(&mut conn, index::RentalsChain::Mainnet, &[event])
            .await
            .unwrap();
        drop(conn);
        sqlx::query("UPDATE signatures.rentals SET status = 'executed' WHERE id = $1")
            .bind(id)
            .execute(pool)
            .await
            .unwrap();
        expire(pool, id).await;

        sync_listing(pool, id, None, Utc::now()).await.unwrap();
        assert_eq!(state_of(pool, id).await, cancelled("expired"));
        db.drop().await;
    }
}
