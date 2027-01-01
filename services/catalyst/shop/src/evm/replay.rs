//! Bind an exact signed execution to a validation lease, then to its quota
//! reservation. No database connection is held across the RPC checks.
use super::abi::{DecodeCall, approveCall, buyCall, offchain};
use super::transaction::{TransactionData, meta_tx_inner_call};
use crate::policy_entry::{credits_managers, manager_routes};
use crate::shared::auth_relays;
use crate::types::ChainId;
use alloy_primitives::{Address, U256};
use sqlx::PgPool;

pub(super) struct SignedCall {
    attempt: i64,
    previous: Option<Previous>,
    retry_seconds: Option<i32>,
}

pub(super) enum Previous {
    Unknown,
    Sent(String),
}

pub(super) enum Admission {
    Validate(SignedCall),
    Replay(Previous),
}

/// The two checkout clients can deliberately repost after their own
/// nonce checks. Only a verifier of the current nonce can use this path.
fn checkout_retry(chain: u64, tx: &TransactionData) -> Option<i32> {
    let chain = ChainId(chain);
    let routes = manager_routes(chain)?;
    let target = tx.params[0].parse::<Address>().ok()?;
    let inner = meta_tx_inner_call(&tx.params[1])?;
    if target == routes.mana {
        let grant = approveCall::decode_call(&inner).ok()?;
        return (grant.amount > U256::ZERO
            && (grant.spender == routes.collection_store
                || grant.spender == routes.legacy_marketplace
                || routes.marketplaces.contains(&grant.spender)
                || credits_managers(chain).contains(&grant.spender)))
        .then_some(60);
    }
    let buyer = tx.from.parse::<Address>().ok()?;
    let sale = if target == routes.collection_store {
        let buy = buyCall::decode_call(&inner).ok()?;
        !buy.itemsToBuy.is_empty()
            && buy.itemsToBuy.iter().all(|item| {
                item.ids.len() == 1 && item.prices.len() == 1 && item.beneficiaries == [buyer]
            })
    } else if routes.marketplaces.contains(&target) {
        let trades = if let Ok(sale) = offchain::acceptCall::decode_call(&inner) {
            sale._trades
        } else {
            offchain::acceptWithCouponCall::decode_call(&inner)
                .ok()?
                ._trades
        };
        !trades.is_empty() && trades.iter().all(|trade| {
            matches!(trade.sent.as_slice(), [item]
                if item.beneficiary == buyer && item.assetType == U256::from(crate::types::ASSET_TYPE_COLLECTION_ITEM))
            && matches!(trade.received.as_slice(), [asset]
                if asset.contractAddress == routes.mana && asset.assetType == U256::from(crate::types::ASSET_TYPE_ERC20))
        })
    } else {
        false
    };
    sale.then_some(15 * 60)
}

/// Serialize a wallet's admissions and reservations until the transaction ends.
/// The prefix keeps it apart from the locks other parts take on its address.
pub(super) async fn lock_wallet(conn: &mut sqlx::PgConnection, wallet: &str) -> sqlx::Result<()> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext('relay-quota:' || $1))")
        .bind(wallet)
        .execute(conn)
        .await?;
    Ok(())
}

impl SignedCall {
    /// Serialize admission on the quota wallet, before any mutable check can
    /// answer not_sent while another replica is still validating this call.
    pub(super) async fn begin(
        pool: &PgPool,
        chain: u64,
        tx: &TransactionData,
        verifies_nonce: bool,
    ) -> sqlx::Result<Admission> {
        let chain_id = crate::types::chain_id_column::<i32>(chain)?;
        let digest = auth_relays::call_hash(&tx.from, &tx.params[0], &tx.params[1]);
        let retry_seconds = if verifies_nonce {
            checkout_retry(chain, tx)
        } else {
            None
        };
        let mut db = pool.begin().await?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
            .execute(&mut *db)
            .await?;
        lock_wallet(&mut db, &tx.from.to_ascii_lowercase()).await?;
        let prior: Option<(Option<String>, bool)> = sqlx::query_as(
            "SELECT CASE WHEN r.accepted THEN t.tx_hash END,
                    COALESCE(r.retry_after <= timezone('UTC',statement_timestamp()),false)
             FROM economy.relay_requests r LEFT JOIN economy.transactions t ON t.id=r.transaction_id
             WHERE r.chain_id=$1 AND r.signed_call=$2
               AND r.expires_at > timezone('UTC',statement_timestamp())
             ORDER BY r.attempt DESC LIMIT 1 FOR UPDATE OF r",
        )
        .bind(chain_id)
        .bind(&digest)
        .fetch_optional(&mut *db)
        .await?;
        let mut previous = None;
        if let Some((hash, due)) = prior {
            let answer = match hash.as_deref().and_then(auth_relays::tx_hash) {
                Some(hash) => Previous::Sent(hash),
                None => Previous::Unknown,
            };
            if !due || retry_seconds.is_none() {
                db.commit().await?;
                return Ok(Admission::Replay(answer));
            }
            previous = Some(answer);
        }
        let attempt = sqlx::query_scalar(
            "INSERT INTO economy.relay_requests (chain_id,signed_call,expires_at,retry)
             VALUES ($1,$2,timezone('UTC',clock_timestamp()) + interval '1 minute',$3)
             RETURNING attempt",
        )
        .bind(chain_id)
        .bind(digest)
        .bind(previous.is_some())
        .fetch_one(&mut *db)
        .await?;
        db.commit().await?;
        Ok(Admission::Validate(Self {
            attempt,
            previous,
            retry_seconds,
        }))
    }

    /// Only the current validator can prove that no relay was attempted.
    /// A failed retry leaves the preceding evidence intact.
    pub(super) async fn refused(self, pool: &PgPool) -> sqlx::Result<Option<Previous>> {
        let released = sqlx::query(
            "DELETE FROM economy.relay_requests WHERE attempt=$1 AND transaction_id IS NULL
             AND expires_at > timezone('UTC',clock_timestamp())",
        )
        .bind(self.attempt)
        .execute(pool)
        .await?;
        if released.rows_affected() == 0 {
            return Ok(Some(Previous::Unknown));
        }
        Ok(self.previous)
    }

    /// The quota transaction must roll back if the lease has expired.
    pub(super) async fn reserve(
        &self,
        conn: &mut sqlx::PgConnection,
        id: i64,
    ) -> sqlx::Result<bool> {
        let result = sqlx::query(
            "UPDATE economy.relay_requests SET transaction_id=$2,
                expires_at=timezone('UTC',statement_timestamp()) + interval '1 day',
                retry_after=timezone('UTC',statement_timestamp()) + $3::int * interval '1 second'
             WHERE attempt=$1 AND transaction_id IS NULL
                AND expires_at > timezone('UTC',clock_timestamp())",
        )
        .bind(self.attempt)
        .bind(id)
        .bind(self.retry_seconds)
        .execute(conn)
        .await?;
        Ok(result.rows_affected() == 1)
    }
}

/// A direct signer can have waited in the local send queue past the retry
/// gate. Fence it before broadcast and start the hold from the checkpoint.
pub(super) async fn before_direct_send(conn: &mut sqlx::PgConnection, id: i64) -> sqlx::Result<()> {
    sqlx::query(
        "UPDATE economy.relay_requests
         SET retry_after=timezone('UTC',statement_timestamp()) + (retry_after - expires_at) + interval '1 day',
             expires_at=timezone('UTC',statement_timestamp()) + interval '1 day'
         WHERE transaction_id=$1
            AND COALESCE(retry_after,expires_at) > timezone('UTC',clock_timestamp())
         RETURNING attempt",
    ).bind(id).fetch_one(conn).await?;
    Ok(())
}

/// A bounded sweep independent of whether another client retries that call.
pub(super) async fn sweep(pool: &PgPool) -> sqlx::Result<bool> {
    let result = sqlx::query(
        "DELETE FROM economy.relay_requests WHERE attempt IN (
            SELECT attempt FROM economy.relay_requests
            WHERE expires_at <= timezone('UTC',now())
            ORDER BY expires_at LIMIT 256 FOR UPDATE SKIP LOCKED
        )",
    )
    .execute(pool)
    .await?;
    Ok(result.rows_affected() == 256)
}
