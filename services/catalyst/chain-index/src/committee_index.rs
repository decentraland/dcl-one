//! The published curation committee index: the `MemberSet` logs the shop's
//! committee walk keeps in `shop.committee_event`, folded at the block its
//! cursor published. A read answers `None` while there is no current
//! publication for the chain asked for, under the readiness rule the
//! `published` module states, the same one the registry index uses. The
//! builder decides the curation committee from it.

use sqlx::PgExecutor;
use sqlx::types::Json;

use crate::published::published;

/// The committee walk's name in `shop.chain_cursor`.
pub const INDEXER: &str = "committee";

/// The wallets on the committee at the published block, lowercased and
/// ordered by address: those whose newest `MemberSet` at or before that
/// block, across the chain's contracts, set them. `None` without a current
/// publication on `chain_id`.
pub async fn members(
    db: impl PgExecutor<'_>,
    chain_id: i64,
) -> anyhow::Result<Option<Vec<String>>> {
    let result = sqlx::query_scalar::<_, Option<Json<Vec<String>>>>(concat!(
        published!(),
        ", latest AS (
           SELECT DISTINCT ON (e.member) e.member, e.is_member
           FROM shop.committee_event e CROSS JOIN published p
           WHERE e.network = 'matic' AND e.block_number <= p.folded_block
           ORDER BY e.member, e.block_number DESC, e.log_index DESC
         )
         SELECT CASE WHEN EXISTS (SELECT 1 FROM published)
           THEN coalesce(jsonb_agg(member ORDER BY member) FILTER (WHERE is_member), '[]'::jsonb)
         END
         FROM latest"
    ))
    .bind(INDEXER)
    .bind(chain_id)
    .fetch_one(db)
    .await?;
    Ok(result.map(|rows| rows.0))
}
