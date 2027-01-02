// from: credits-server@465e628bc:src/controllers/handlers/{authorize-usd-credit,authorize-usd-credit-batch,cancel-usd-intents,record-intent-submission}.ts (the reserve, retire and stamp rules), catalyrst/crates/catalyrst-credits/src/ports/authorize.rs (the wallet-locked budget)
//! The credit store: ONE ephemeral credit per settlement group
//! (`credits.authorizations` + `credits.authorization_lines`), reserved under
//! the wallet row lock with the outstanding pledged budget subtracted, so N
//! concurrent calls cannot each pledge the full balance; replayed by the
//! server-derived idempotency key (the same row, hence the same signature:
//! the digest is deterministic); retired by the client (`cancel`: the
//! pledge keeps counting, a signed credit stays spendable until it expires),
//! or released outright when its signature was never handed out (a NAME
//! credit before its route: `signature_withheld`, `name_route`);
//! released or expired by the sweep once the CreditUsed index has read the
//! chain past the expiry; consumed by the settlement pass whatever its
//! status. The budget a wallet may pledge is `available` at the peg minus
//! `SUM(usd_cents)` of its `authorized` and `retired` rows.

use chrono::NaiveDateTime;
use sqlx::Row;

use super::errors::ApiError;
use super::metrics::{self, Pledge};
use super::settlement;
use super::store::{Credits, now};
use crate::market::moderation;
use crate::types::{AssetId, UsdCents};

/// Upstream's live-intent ceiling per wallet: complete or cancel a purchase
/// before starting another once this many credits are outstanding.
pub const MAX_LIVE_CREDITS_PER_WALLET: i64 = 10;

#[derive(Debug, Clone)]
pub struct AuthorizationRow {
    pub id: String,
    pub address: String,
    pub usd_cents: i64,
    pub amount_wei: String,
    pub status: String,
    pub expires_at: NaiveDateTime,
    pub chain_id: Option<i64>,
    pub contract: Option<String>,
    pub credit_hash: Option<String>,
    pub quoted_cents: Option<i64>,
    pub oracle_rate: Option<String>,
    pub oracle_decimals: Option<i16>,
    pub submitted_tx_hash: Option<String>,
}

/// One line of a group as the store writes it: the identity the payment
/// rule derived (`sale_kind`, `asset_kind`, the asset), the quote and the
/// charge, and the client's own naming of the line for its history.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupLine {
    pub quoted_cents: i64,
    pub charged_cents: i64,
    pub sale_kind: &'static str,
    pub asset_kind: &'static str,
    pub asset_chain_id: i64,
    pub asset_contract: String,
    pub asset_item_id: Option<String>,
    pub asset_token_id: Option<String>,
    pub trade_id: Option<String>,
    pub contract_address: Option<String>,
    pub item_id: Option<String>,
    pub registered_name: Option<String>,
}

/// A group to reserve: everything the signed credit binds plus its lines.
pub struct NewGroup<'a> {
    /// The salt, `0x` + 64 lowercase hex.
    pub id: &'a str,
    pub address: &'a str,
    pub chain_id: i64,
    pub contract: &'a str,
    pub credit_hash: &'a str,
    pub quoted_cents: i64,
    pub charged_cents: i64,
    pub amount_wei: &'a str,
    /// The part of `amount_wei` that is the purchase's
    /// (`CreditSizing::purchase_share`); `None` leaves the row without one,
    /// and its first use settles at the charge alone.
    pub purchase_wei: Option<&'a str>,
    pub oracle_rate: &'a str,
    pub oracle_decimals: i16,
    pub source: Option<&'a str>,
    pub expires_at: NaiveDateTime,
    pub lines: &'a [GroupLine],
    /// Every token and item the credit may pay for, all of a bundle's.
    pub assets: &'a [AssetId],
}

/// A pledge one purchase may hold only once, which a fresh request takes
/// instead of reserving another: the live `authorized` pledge of the same
/// wallet whose single line names `sale_kind` on `asset_contract`. It is
/// taken while it holds the same charge in credits, carries at least the
/// `settles_wei` the call pulls, and outlives `live_until`, the call it
/// co-signs; one that does not is retired and a fresh pledge reserved. Taking
/// it binds it to `request_digest`, so the relay carries the call the client
/// holds now, and raises its purchase's share to `purchase_wei`, this call's,
/// when that is higher (never above its signed value); a request that already has a pledge of its own is answered
/// before this, and a request whose pledge is already in flight is refused
/// rather than given a second credit.
pub struct PledgeReuse<'a> {
    pub sale_kind: &'a str,
    pub asset_contract: &'a str,
    pub settles_wei: &'a str,
    pub purchase_wei: &'a str,
    pub live_until: NaiveDateTime,
    pub request_digest: &'a str,
}

#[derive(Debug, Clone)]
pub struct ReserveOutcome {
    pub id: String,
    pub amount_wei: String,
    pub usd_cents: i64,
    pub expires_at: NaiveDateTime,
    pub replayed: bool,
}

/// Why a reserve did not insert (the wire distinguishes the two).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReserveRefusal {
    Insufficient {
        balance_cents: i64,
        required_cents: i64,
    },
    TooManyLive {
        balance_cents: i64,
    },
    /// The key is an operation's and its row holds other lines.
    OperationReused,
}

/// The authorization a key already reserved, and the lines its operation
/// asked for (`None` for a key that names no operation).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PriorAuthorization {
    pub id: String,
    pub request_digest: Option<String>,
}

/// What a wallet can still pledge: the balance at the peg minus its live
/// pledges and the debits it owes beyond them (`settlement::owed_cents`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Spendable {
    pub balance_cents: i64,
    pub held_cents: i64,
    pub owed_cents: i64,
    pub live: i64,
}

impl Spendable {
    pub fn spendable_cents(self) -> i64 {
        self.balance_cents
            .saturating_sub(self.held_cents)
            .saturating_sub(self.owed_cents)
            .max(0)
    }

    /// What the wallet has to add before the debits of its used credits can
    /// all be made, `unused_cents` of its holds being for credits not used
    /// yet: a debit beyond a hold leaves those covered, one of a held price
    /// does not.
    pub fn lacking_cents(self, unused_cents: i64) -> i64 {
        let passed_over = if self.owed_cents > 0 { 0 } else { unused_cents };
        self.owed_cents
            .saturating_add(self.held_cents - passed_over)
            .saturating_sub(self.balance_cents)
            .max(0)
    }
}

/// The statuses that hold a pledge against the balance.
pub const LIVE_STATUSES: &str = "('authorized', 'retired')";

impl Credits {
    /// What [`Self::reserve_credit_group`] would refuse for `address` asking
    /// `charged_cents`, read without a lock: lets a caller refuse before
    /// paying for an external read (the marketplace feed). The reservation
    /// stays the arbiter; this only answers early what it would answer later.
    pub async fn would_refuse(
        &self,
        address: &str,
        charged_cents: i64,
    ) -> Result<Option<ReserveRefusal>, ApiError> {
        let spendable = self.spendable(address).await?;
        let balance_cents = spendable.spendable_cents();
        Ok(if spendable.live >= MAX_LIVE_CREDITS_PER_WALLET {
            Some(ReserveRefusal::TooManyLive { balance_cents })
        } else if charged_cents > balance_cents {
            Some(ReserveRefusal::Insufficient {
                balance_cents,
                required_cents: charged_cents,
            })
        } else {
            None
        })
    }

    /// Reserves ONE credit for the group: BEGIN; lock the wallet row (the
    /// budget is `available` in cents at the peg, flooring); then, in that
    /// snapshot, the idempotency probe, the outstanding pledged sum, the
    /// live-credit count and the conditional INSERT as one statement; the
    /// lines follow in the same transaction. `Ok(Err(refusal))` is a refusal
    /// with the figures the wire answers. A new credit for a flagged asset
    /// (`market::moderation`) is a 403; one already reserved replays.
    pub async fn reserve_credit_group(
        &self,
        g: &NewGroup<'_>,
        idempotency_key: &str,
        request_digest: Option<&str>,
        reuse: Option<&PledgeReuse<'_>>,
    ) -> Result<Result<ReserveOutcome, ReserveRefusal>, ApiError> {
        let first = g.lines.first();
        let mut tx = self.pool.begin().await?;

        let wallet = sqlx::query(
            "SELECT floor(available * $2::numeric)::bigint AS available_cents, \
                    is_blocked_for_claiming AS blocked \
             FROM credits.wallets WHERE address = $1 FOR UPDATE",
        )
        .bind(g.address)
        .bind(UsdCents::CENTS_PER_CREDIT)
        .fetch_optional(&mut *tx)
        .await?;
        if wallet.as_ref().is_some_and(|w| w.get::<bool, _>("blocked")) {
            return Err(ApiError::forbidden(
                "wallet is blocked from the credits program",
            ));
        }
        let balance_cents = wallet
            .map(|w| w.get::<i64, _>("available_cents"))
            .unwrap_or(0);

        if reuse.is_some()
            && let Some(replayed) = Self::pledge_of_key(&mut tx, idempotency_key).await?
        {
            tx.commit().await?;
            return Ok(Ok(replayed));
        }
        if let Some(reuse) = reuse
            && let Some(taken) = Self::take_live_pledge(&mut tx, g, reuse).await?
        {
            tx.commit().await?;
            return Ok(Ok(taken));
        }

        // Read under the wallet's lock, which every debit takes: what is owed
        // here is still owed when the pledge commits.
        let owed_cents = settlement::owed_cents(&mut tx, self.usage_chain, g.address).await?;
        let budget_cents = (balance_cents - owed_cents).max(0);
        let row = sqlx::query(
            "WITH prior AS ( \
                 SELECT id, amount_wei::text AS amount_wei, usd_cents, expires_at, request_digest \
                 FROM credits.authorizations WHERE idempotency_key = $10::text \
             ), live AS ( \
                 SELECT COALESCE(SUM(usd_cents), 0)::bigint AS held, count(*)::bigint AS n \
                 FROM credits.authorizations \
                 WHERE address = $2::text AND status IN ('authorized', 'retired') \
             ), ins AS ( \
                 INSERT INTO credits.authorizations \
                     (id, address, usd_cents, amount_wei, trade_id, contract_address, item_id, source, status, \
                      expires_at, idempotency_key, chain_id, contract, credit_hash, quoted_cents, oracle_rate, oracle_decimals, \
                      request_digest, signature_withheld, purchase_wei) \
                 SELECT $1::text, $2::text, $3::bigint, $4::numeric, $5::text, $6::text, $7::text, $8::text, 'authorized', \
                        $9::timestamp, $10::text, NULLIF($12::bigint, 0), NULLIF($13::text, ''), NULLIF($14::text, ''), \
                        $15::bigint, NULLIF($16::text, '')::numeric, NULLIF($17::smallint, 0), $19::text, $20::boolean, \
                        $21::numeric \
                 FROM live l \
                 WHERE NOT EXISTS (SELECT 1 FROM prior) AND $3::bigint <= $11::bigint - l.held AND l.n < $18::bigint \
                 RETURNING id \
             ) \
             SELECT p.id AS prior_id, p.amount_wei AS prior_wei, p.usd_cents AS prior_cents, p.expires_at AS prior_expires, \
                    p.request_digest AS prior_digest, \
                    l.held, l.n, EXISTS (SELECT 1 FROM ins) AS inserted \
             FROM live l LEFT JOIN prior p ON TRUE",
        )
        .bind(g.id)
        .bind(g.address)
        .bind(g.charged_cents)
        .bind(g.amount_wei)
        .bind(first.and_then(|l| l.trade_id.as_deref()))
        .bind(first.and_then(|l| l.contract_address.as_deref()))
        .bind(first.and_then(|l| l.item_id.as_deref()))
        .bind(g.source)
        .bind(g.expires_at)
        .bind(idempotency_key)
        .bind(budget_cents)
        .bind(g.chain_id)
        .bind(g.contract)
        .bind(g.credit_hash)
        .bind(g.quoted_cents)
        .bind(g.oracle_rate)
        .bind(g.oracle_decimals)
        .bind(MAX_LIVE_CREDITS_PER_WALLET)
        .bind(request_digest)
        .bind(withholds_signature(g.lines))
        .bind(g.purchase_wei)
        .fetch_one(&mut *tx)
        .await?;

        if let Some(prior_id) = row.get::<Option<String>, _>("prior_id") {
            // An operation's retry replays its row only for the lines it asked for.
            if request_digest.is_some()
                && row.get::<Option<String>, _>("prior_digest").as_deref() != request_digest
            {
                tx.rollback().await?;
                return Ok(Err(ReserveRefusal::OperationReused));
            }
            tx.commit().await?;
            return Ok(Ok(ReserveOutcome {
                id: prior_id,
                amount_wei: row.get("prior_wei"),
                usd_cents: row.get("prior_cents"),
                expires_at: row.get("prior_expires"),
                replayed: true,
            }));
        }
        if !row.get::<bool, _>("inserted") {
            tx.rollback().await?;
            let held: i64 = row.get("held");
            let live: i64 = row.get("n");
            let spendable = (budget_cents - held).max(0);
            return Ok(Err(if live >= MAX_LIVE_CREDITS_PER_WALLET {
                ReserveRefusal::TooManyLive {
                    balance_cents: spendable,
                }
            } else {
                ReserveRefusal::Insufficient {
                    balance_cents: spendable,
                    required_cents: g.charged_cents,
                }
            }));
        }
        if let Err(refusal) = moderation::refuse(&mut tx, g.assets.iter().copied()).await {
            tx.rollback().await?;
            return Err(match refusal {
                moderation::Refusal::Flagged => ApiError::forbidden(refusal.to_string()),
                moderation::Refusal::Unchecked(error) => error.into(),
            });
        }
        for (position, line) in (0i32..).zip(g.lines.iter()) {
            sqlx::query(
                "INSERT INTO credits.authorization_lines \
                     (authorization_id, position, quoted_cents, charged_cents, sale_kind, asset_kind, asset_chain_id, \
                      asset_contract, asset_item_id, asset_token_id, trade_id, contract_address, item_id, registered_name) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::numeric, $10::numeric, $11, $12, $13, $14)",
            )
            .bind(g.id)
            .bind(position)
            .bind(line.quoted_cents)
            .bind(line.charged_cents)
            .bind(line.sale_kind)
            .bind(line.asset_kind)
            .bind(line.asset_chain_id)
            .bind(&line.asset_contract)
            .bind(line.asset_item_id.as_deref())
            .bind(line.asset_token_id.as_deref())
            .bind(line.trade_id.as_deref())
            .bind(line.contract_address.as_deref())
            .bind(line.item_id.as_deref())
            .bind(line.registered_name.as_deref())
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        metrics::pledges(Pledge::Authorized, 1);
        Ok(Ok(ReserveOutcome {
            id: g.id.to_string(),
            amount_wei: g.amount_wei.to_string(),
            usd_cents: g.charged_cents,
            expires_at: g.expires_at,
            replayed: false,
        }))
    }

    /// The pledge this exact signed request already reserved, answered again
    /// without moving its binding; `None` when it holds no live one. The
    /// caller takes this before any rebinding, so a duplicate that arrives
    /// late cannot send the relay back to the call it carries.
    async fn pledge_of_key(
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        idempotency_key: &str,
    ) -> Result<Option<ReserveOutcome>, ApiError> {
        let row: Option<(String, String, i64, NaiveDateTime)> = sqlx::query_as(
            "SELECT id, amount_wei::text, usd_cents, expires_at FROM credits.authorizations \
             WHERE idempotency_key = $1 AND status = 'authorized'",
        )
        .bind(idempotency_key)
        .fetch_optional(&mut **tx)
        .await?;
        Ok(
            row.map(|(id, amount_wei, usd_cents, expires_at)| ReserveOutcome {
                id,
                amount_wei,
                usd_cents,
                expires_at,
                replayed: true,
            }),
        )
    }

    /// The live pledge `reuse` names, bound to the call it carries and
    /// answered as a replay; `None` when there is none to take. The pledge is
    /// taken while it holds the same charge in credits, carries at least the
    /// MANA this call settles, and outlives the call it would co-sign; one
    /// that does not is retired here, keeping its hold until the sweep reads
    /// its expiry, and a fresh one reserved instead. Its own value is
    /// answered, so a rate that moved between the two requests costs nothing
    /// as long as the credit still covers the call. A pledge whose credit is
    /// already on its way to the chain is left exactly as it is, neither
    /// rebound nor given up: the request is refused instead, so one draft
    /// never holds a second credit while the first can still be spent. The
    /// caller holds the wallet's row, so two first requests for one draft
    /// reserve once.
    async fn take_live_pledge(
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        g: &NewGroup<'_>,
        reuse: &PledgeReuse<'_>,
    ) -> Result<Option<ReserveOutcome>, ApiError> {
        type OpenPledge = (String, String, i64, NaiveDateTime, bool, bool);
        let open: Option<OpenPledge> = sqlx::query_as(
            "SELECT a.id, a.amount_wei::text, a.usd_cents, a.expires_at, \
                    a.usd_cents = $4::bigint AND a.amount_wei >= $7::numeric AND a.expires_at > $5 AS fits, \
                    a.submitted_tx_hash IS NOT NULL AS in_flight \
             FROM credits.authorizations a \
             JOIN credits.authorization_lines l ON l.authorization_id = a.id \
             WHERE a.address = $1 AND a.status = 'authorized' AND a.expires_at > $6 \
               AND l.sale_kind = $2 AND l.asset_contract = $3 \
             ORDER BY a.expires_at DESC LIMIT 1 FOR UPDATE OF a",
        )
        .bind(g.address)
        .bind(reuse.sale_kind)
        .bind(reuse.asset_contract)
        .bind(g.charged_cents)
        .bind(reuse.live_until)
        .bind(now())
        .bind(reuse.settles_wei)
        .fetch_optional(&mut **tx)
        .await?;
        let Some((id, amount_wei, usd_cents, expires_at, fits, in_flight)) = open else {
            return Ok(None);
        };
        if in_flight {
            return Err(ApiError::conflict(
                "A publication of this collection is already on its way to the chain. Wait for it to finish; if it does not, its credit frees itself when it expires.",
            ));
        }
        if !fits {
            sqlx::query(
                "UPDATE credits.authorizations SET status = 'retired', retired_at = $2 WHERE id = $1",
            )
            .bind(&id)
            .bind(now())
            .execute(&mut **tx)
            .await?;
            metrics::pledges(Pledge::Retired, 1);
            return Ok(None);
        }
        // A row without a share keeps none: its first use settles at the charge.
        let bound = sqlx::query(
            "UPDATE credits.authorizations SET request_digest = $2, \
                    purchase_wei = CASE WHEN purchase_wei IS NULL THEN NULL \
                                        ELSE GREATEST(purchase_wei, LEAST(amount_wei, $3::numeric)) END \
             WHERE id = $1 AND status = 'authorized' AND submitted_tx_hash IS NULL",
        )
        .bind(&id)
        .bind(reuse.request_digest)
        .bind(reuse.purchase_wei)
        .execute(&mut **tx)
        .await?
        .rows_affected();
        if bound != 1 {
            return Err(ApiError::Internal(format!(
                "the publication pledge {id} could not be bound to its call"
            )));
        }
        Ok(Some(ReserveOutcome {
            id,
            amount_wei,
            usd_cents,
            expires_at,
            replayed: true,
        }))
    }

    /// The balance at the peg, the live pledges and their count, and what is
    /// owed beyond them.
    pub async fn spendable(&self, address: &str) -> Result<Spendable, ApiError> {
        self.spendable_on(&mut *self.pool.acquire().await?, address)
            .await
    }

    /// [`Self::spendable`] on `conn`, for a read within one snapshot.
    pub(crate) async fn spendable_on(
        &self,
        conn: &mut sqlx::PgConnection,
        address: &str,
    ) -> Result<Spendable, ApiError> {
        let row = sqlx::query(
            "SELECT COALESCE((SELECT floor(available * $2::numeric)::bigint FROM credits.wallets WHERE address = $1), 0) AS balance, \
                    COALESCE(SUM(usd_cents), 0)::bigint AS held, count(*)::bigint AS live \
             FROM credits.authorizations WHERE address = $1 AND status IN ('authorized', 'retired')",
        )
        .bind(address)
        .bind(UsdCents::CENTS_PER_CREDIT)
        .fetch_one(&mut *conn)
        .await?;
        Ok(Spendable {
            balance_cents: row.get("balance"),
            held_cents: row.get("held"),
            owed_cents: settlement::owed_cents(conn, self.usage_chain, address).await?,
            live: row.get("live"),
        })
    }

    /// Flip past-expiry pledges: `authorized` to `expired`, `retired` to
    /// `released`, bounded by the CreditUsed index (`usage::expiry_bound_sql`:
    /// never before the chain has been read past the expiry, so none without
    /// an index), queueing the alerts the expiry shows. The maintenance
    /// tick runs these same CTEs (`alerts::expiry_ctes`).
    pub async fn expire_stale_authorizations(&self) -> Result<u64, ApiError> {
        let sql = format!(
            "WITH {} SELECT status FROM expired",
            super::alerts::expiry_ctes("$1", "$2")
        );
        let statuses: Vec<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(sql))
            .bind(now())
            .bind(self.usage_chain)
            .fetch_all(&self.pool)
            .await?;
        if !statuses.is_empty() {
            crate::jobs::notify(&self.pool, super::alerts::WAKE).await;
        }
        let released = statuses.iter().filter(|s| *s == "released").count() as u64;
        metrics::pledges(Pledge::Released, released);
        metrics::pledges(Pledge::Expired, statuses.len() as u64 - released);
        Ok(statuses.len() as u64)
    }

    /// The client cancelled: the signer's `authorized` rows among `salts`
    /// become `retired`, and keep counting until the sweep releases them; the
    /// answer names when that is at the earliest. A row whose signature was
    /// never handed out (`signature_withheld`) is released outright instead:
    /// nothing spendable exists. Each row's update takes its row lock, which
    /// a NAME route's issuance holds while it stores the route and clears the
    /// flag, so a cancel sees the flag as that issuance left it.
    pub async fn retire_intents(
        &self,
        salts: &[String],
        address: &str,
    ) -> Result<Retired, ApiError> {
        let rows = sqlx::query(
            "UPDATE credits.authorizations \
             SET status = CASE WHEN signature_withheld THEN 'released' ELSE 'retired' END, retired_at = $3 \
             WHERE id = ANY($1) AND address = $2 AND status = 'authorized' \
             RETURNING id, expires_at, status",
        )
        .bind(salts)
        .bind(address)
        .bind(now())
        .fetch_all(&self.pool)
        .await?;
        let released = rows
            .iter()
            .filter(|r| r.get::<String, _>("status") == "released")
            .count();
        metrics::pledges(Pledge::Retired, (rows.len() - released) as u64);
        metrics::pledges(Pledge::Released, released as u64);
        let latest = rows
            .iter()
            .filter(|r| r.get::<String, _>("status") == "retired")
            .map(|r| r.get::<NaiveDateTime, _>("expires_at"))
            .max();
        Ok(Retired {
            retired: i64::try_from(rows.len()).unwrap_or(i64::MAX),
            released: i64::try_from(released).unwrap_or(i64::MAX),
            ids: rows.iter().map(|r| r.get("id")).collect(),
            latest_expiry: latest,
        })
    }

    /// Stamps the transaction the caller reported submitting `salts` in, on
    /// the caller's own rows only, keeping the first hash reported.
    pub async fn record_submission(
        &self,
        salts: &[String],
        address: &str,
        tx_hash: &str,
    ) -> Result<i64, ApiError> {
        let res = sqlx::query(
            "UPDATE credits.authorizations SET submitted_tx_hash = COALESCE(submitted_tx_hash, $3), submitted_at = COALESCE(submitted_at, $4) \
             WHERE id = ANY($1) AND address = $2 AND NOT signature_withheld",
        )
        .bind(salts)
        .bind(address)
        .bind(tx_hash)
        .bind(now())
        .execute(&self.pool)
        .await?;
        Ok(i64::try_from(res.rows_affected()).unwrap_or(i64::MAX))
    }

    /// The authorization `address` already reserved under `idempotency_key`,
    /// if any. The key is derived from the signer, and the address is
    /// checked too, so no other wallet finds the row.
    pub async fn authorization_for_key(
        &self,
        idempotency_key: &str,
        address: &str,
    ) -> Result<Option<PriorAuthorization>, ApiError> {
        let row: Option<(String, Option<String>)> = sqlx::query_as(
            "SELECT id, request_digest FROM credits.authorizations WHERE idempotency_key = $1 AND address = $2",
        )
        .bind(idempotency_key)
        .bind(address)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(|(id, request_digest)| PriorAuthorization { id, request_digest }))
    }

    pub async fn get_authorization(&self, id: &str) -> Result<Option<AuthorizationRow>, ApiError> {
        let row = sqlx::query(
            "SELECT id, address, usd_cents, amount_wei::text AS amount_wei, status, expires_at, chain_id, contract, credit_hash, \
                    quoted_cents, oracle_rate::text AS oracle_rate, oracle_decimals, submitted_tx_hash \
             FROM credits.authorizations WHERE id = $1",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(|r| AuthorizationRow {
            id: r.get("id"),
            address: r.get("address"),
            usd_cents: r.get("usd_cents"),
            amount_wei: r.get("amount_wei"),
            status: r.get("status"),
            expires_at: r.get("expires_at"),
            chain_id: r.get("chain_id"),
            contract: r.get("contract"),
            credit_hash: r.get("credit_hash"),
            quoted_cents: r.get("quoted_cents"),
            oracle_rate: r.get("oracle_rate"),
            oracle_decimals: r.get("oracle_decimals"),
            submitted_tx_hash: r.get("submitted_tx_hash"),
        }))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Retired {
    /// Rows the cancel took, retired or released.
    pub retired: i64,
    /// Of those, the ones released outright (their signature never left).
    pub released: i64,
    pub ids: Vec<String>,
    /// The latest expiry among the retired rows: the pledge rejoins the
    /// balance once the chain has been read past it. None when every row was
    /// released, already spendable.
    pub latest_expiry: Option<NaiveDateTime>,
}

/// Whether a credit holding `lines` is reserved with its signature withheld:
/// a NAME line's credit, signed only with its route (`name_route`).
pub fn withholds_signature(lines: &[GroupLine]) -> bool {
    lines.iter().any(|l| l.registered_name.is_some())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{ManaUsdRate, ManaWei};

    fn wei(text: &str) -> ManaWei {
        ManaWei::new(alloy_primitives::U256::from_str_radix(text, 10).unwrap())
    }

    /// The MANA of `cents` at `rate`, with no buffer.
    fn unbuffered(cents: UsdCents, rate: ManaUsdRate) -> Option<ManaWei> {
        ManaWei::from_usd_cents(cents, rate.rate(), rate.decimals(), 0)
    }

    #[test]
    fn a_five_dollar_pack_pledges_the_mana_of_five_hundred_cents() {
        let rate = ManaUsdRate::parse_usd_per_mana("0.25").unwrap();
        let budget = UsdCents::from_credits(50).unwrap();
        assert_eq!(budget, UsdCents::new(500), "50 credits at ten cents");
        assert_eq!(
            unbuffered(budget, rate),
            Some(wei("20000000000000000000")),
            "500 cents at 0.25 USD/MANA is 20 MANA"
        );
        assert_eq!(
            unbuffered(UsdCents::new(5_000), rate),
            Some(wei("200000000000000000000")),
            "the old 100-cent peg signed 200 MANA for the same pack"
        );
        assert_ne!(
            unbuffered(budget, rate),
            unbuffered(UsdCents::new(5_000), rate)
        );
    }

    #[test]
    fn the_mana_of_a_price_is_the_integer_oracle_path() {
        let rate = ManaUsdRate::parse_usd_per_mana("0.30").unwrap();
        assert_eq!(
            rate.rate(),
            alloy_primitives::U256::from(300_000_000_000_000_000u64)
        );
        assert_eq!(rate.decimals(), 18);
        let base = unbuffered(UsdCents::new(200), rate).unwrap();
        assert_eq!(
            base,
            wei("6666666666666666666"),
            "each step floors; numeric division would round the tail up"
        );
        assert_eq!(
            ManaWei::from_usd_cents(UsdCents::new(200), rate.rate(), 18, 200),
            Some(wei("6799999999999999999")),
            "the rounding-vectors.json case at buffer 200"
        );
        assert_eq!(unbuffered(UsdCents::new(0), rate), None);
        assert_eq!(ManaUsdRate::parse_usd_per_mana("0"), None);
        assert_eq!(ManaUsdRate::parse_usd_per_mana("0.5x"), None);
        assert_eq!(
            ManaUsdRate::parse_usd_per_mana("1").unwrap().rate(),
            alloy_primitives::U256::from(1_000_000_000_000_000_000u64)
        );
        assert_eq!(
            ManaUsdRate::parse_usd_per_mana(".5").unwrap().rate(),
            alloy_primitives::U256::from(500_000_000_000_000_000u64)
        );
        assert_eq!(
            ManaUsdRate::parse_usd_per_mana("0.1234567890123456789")
                .unwrap()
                .rate(),
            alloy_primitives::U256::from(123_456_789_012_345_678u64)
        );
    }

    #[test]
    fn spendable_never_goes_negative() {
        assert_eq!(
            Spendable {
                balance_cents: 500,
                held_cents: 700,
                owed_cents: 0,
                live: 2
            }
            .spendable_cents(),
            0
        );
        assert_eq!(
            Spendable {
                balance_cents: 500,
                held_cents: 200,
                owed_cents: 50,
                live: 1
            }
            .spendable_cents(),
            250
        );
    }
}
