//! The operator's money and catalogue writes and their listings: grants
//! (also the path every purchase grant takes, `kind` = `purchase`), revokes,
//! the claim block, the pack catalogue and the purchase/ledger pages. Every
//! mutation writes its `ops.admin_audit` row in the same transaction.

use serde_json::Value as JsonValue;
use sha2::{Digest, Sha256};
use sqlx::Row;

use super::errors::ApiError;
use super::store::{AuditEntry, Credits};
use super::wallet::{GrantOutcome, LEDGER_SPLIT_INSERT_WITH_AUDIT};
use crate::jobs::Fence;
use crate::types::UsdCents;

#[derive(Debug, Clone)]
pub struct PackAdminRow {
    pub sku: String,
    pub title: String,
    pub credits: String,
    pub price_cents: i64,
    pub currency: String,
    pub active: bool,
    pub sort_order: i32,
}

#[derive(Debug, Clone)]
pub struct PurchaseAdminRow {
    pub id: i64,
    pub address: String,
    pub sku: String,
    pub credits: String,
    pub amount_cents: i64,
    pub currency: String,
    pub stripe_payment_intent: Option<String>,
    pub method: String,
    pub status: String,
    pub created_at: chrono::NaiveDateTime,
}

#[derive(Debug, Clone)]
pub struct LedgerEntryRow {
    pub id: i64,
    pub address: String,
    pub kind: String,
    pub amount: String,
    pub tx_ref: Option<String>,
    pub created_at: chrono::NaiveDateTime,
}

pub(super) enum WalletDecision<'a> {
    Flag(&'a super::admin::Flag),
    Unflag(&'a String),
}

impl WalletDecision<'_> {
    /// The ordered fields and their normalization are a replay contract.
    /// Preserve address normalization, sorting, deduplication and the source
    /// and IP rules in FlagBody::validate across upgrades. Changing them can
    /// turn a retry of a committed decision into a 409 conflict.
    fn digest(&self) -> Vec<u8> {
        let fields = match self {
            Self::Flag(f) => serde_json::json!(["flag", f.addresses, f.source, f.ip]),
            Self::Unflag(address) => serde_json::json!(["unflag", address]),
        };
        Sha256::digest(fields.to_string().as_bytes()).to_vec()
    }
}

pub(super) struct WalletDecisionResult {
    pub deleted: bool,
    pub replayed: bool,
}

pub struct WalletFlagRow {
    pub address: String,
    pub source: String,
    pub ip: Option<String>,
    pub linked_addresses: Vec<String>,
    pub flagged_at: chrono::NaiveDateTime,
}

#[derive(Debug, Clone, Copy)]
pub struct GrantRequest<'a> {
    pub address: &'a str,
    pub amount: &'a str,
    pub kind: &'a str,
    pub reason: Option<&'a str>,
    pub actor: Option<&'a str>,
    pub idempotency_key: Option<&'a str>,
    pub detail: &'a JsonValue,
    /// The studio giving an operator grant: its notice reads "A gift from {studio}".
    pub studio_name: Option<&'a str>,
}

/// What an operator's revoke did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OperatorRevoke {
    /// The balance left.
    pub available: String,
    /// What was removed: less than asked when the balance held less.
    pub applied: String,
    /// The credits already signed for open purchases that the balance left
    /// does not cover.
    pub uncovered: String,
    pub replayed: bool,
}

#[derive(Debug, Clone, Copy)]
pub struct PackSpec<'a> {
    pub sku: &'a str,
    pub title: &'a str,
    pub credits: &'a str,
    pub price_cents: i64,
    pub currency: &'a str,
    pub active: bool,
    pub sort_order: i32,
}

fn with_fields(detail: &JsonValue, fields: &[(&str, JsonValue)]) -> JsonValue {
    let mut detail = detail.clone();
    if let JsonValue::Object(map) = &mut detail {
        for (k, v) in fields {
            map.insert((*k).to_string(), v.clone());
        }
    }
    detail
}

const CREDITS_GRANT_NS: uuid::Uuid =
    uuid::Uuid::from_u128(0x8d2f_41c7_5a90_4e3b_b7d6_0c1e_9a4f_62d8);

/// The credits-server USD `ON_DEMAND_CREDITS_GRANTED` event as the old
/// parser stored it, keyed on the grant's audit row.
struct GrantNotice<'a> {
    pub address: crate::shared::identity::Address,
    pub audit_id: i64,
    pub amount: &'a str,
    pub usd_cents: Option<i64>,
    pub studio_name: Option<&'a str>,
    pub shop_base_url: &'a str,
}

fn credits_granted_notification(
    notice: GrantNotice<'_>,
) -> crate::shared::notifications::NewNotification {
    let GrantNotice {
        address,
        audit_id,
        amount,
        usd_cents,
        studio_name,
        shop_base_url,
    } = notice;
    let credits = amount
        .parse::<serde_json::Number>()
        .map_or_else(|_| JsonValue::String(amount.into()), JsonValue::Number);
    let mut metadata = serde_json::json!({ "creditsGranted": credits, "denomination": "USD" });
    if let Some(cents) = usd_cents {
        metadata["usdCents"] = cents.into();
    }
    let studio = studio_name.map(str::trim).filter(|s| !s.is_empty());
    if let Some(studio) = studio {
        metadata["studioName"] = studio.into();
    }
    let amount = format!("{} Credits", en_us_amount(amount));
    let (title, description) = match studio {
        Some(studio) => (
            format!("A gift from {studio}"),
            format!("{studio} gifted you {amount}. They never expire: spend them in the Shop."),
        ),
        None => (
            "Credits added to your account".to_string(),
            format!("You received {amount}. They never expire: spend them in the Shop."),
        ),
    };
    metadata["title"] = title.into();
    metadata["description"] = description.into();
    metadata["link"] = shop_base_url.into();
    let mut n = crate::shared::notifications::NewNotification::now(
        address,
        "credits_on_demand_granted",
        metadata,
    );
    n.id = uuid::Uuid::new_v5(
        &CREDITS_GRANT_NS,
        format!("credits-grant:{audit_id}").as_bytes(),
    );
    n
}

/// `Number(x).toLocaleString('en-US')` on a plain decimal: grouped
/// thousands, at most three fraction digits (truncated).
fn en_us_amount(amount: &str) -> String {
    let (int, frac) = amount.split_once('.').unwrap_or((amount, ""));
    if int.is_empty() || !int.bytes().all(|b| b.is_ascii_digit()) {
        return amount.to_string();
    }
    let int = match int.trim_start_matches('0') {
        "" => "0",
        t => t,
    };
    let mut out = String::new();
    for (i, c) in int.chars().enumerate() {
        if i > 0 && (int.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    let frac = frac
        .get(..frac.len().min(3))
        .unwrap_or("")
        .trim_end_matches('0');
    if !frac.is_empty() {
        out.push('.');
        out.push_str(frac);
    }
    out
}

impl Credits {
    pub async fn admin_grant_credits(
        &self,
        grant: GrantRequest<'_>,
    ) -> Result<GrantOutcome, ApiError> {
        let mut tx = self.pool.begin().await?;
        let notify = grant.kind == "grant";
        let outcome = self.admin_grant_credits_in_tx(&mut tx, grant).await?;
        tx.commit().await?;
        if notify && !outcome.replayed {
            crate::jobs::notify(&self.pool, crate::shared::notifications::wake::DELIVERY).await;
        }
        Ok(outcome)
    }

    /// A grant, purchase or mock credits the paid balance. The wallet upsert
    /// keeps an unenrolled wallet at `has_started_program = false`. The ledger
    /// entry, audit link and idempotency snapshot commit together.
    pub(crate) async fn admin_grant_credits_in_tx(
        &self,
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        grant: GrantRequest<'_>,
    ) -> Result<GrantOutcome, ApiError> {
        Ok(self.paid_credit_in_tx(tx, grant).await?.0)
    }

    /// [`Self::admin_grant_credits_in_tx`], with the id of the ledger row it
    /// wrote (`None` on a replay, which writes none): a studio grant names it
    /// in its budget entry.
    pub(crate) async fn paid_credit_in_tx(
        &self,
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        grant: GrantRequest<'_>,
    ) -> Result<(GrantOutcome, Option<i64>), ApiError> {
        self.credit_split_in_tx(tx, grant, "0").await
    }

    /// The earned part is the exact amount removed from that bucket by the
    /// refund being undone. Ordinary grants and purchases are entirely paid.
    pub(super) async fn credit_split_in_tx(
        &self,
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        grant: GrantRequest<'_>,
        earned: &str,
    ) -> Result<(GrantOutcome, Option<i64>), ApiError> {
        let GrantRequest {
            address,
            amount,
            kind,
            reason,
            actor,
            idempotency_key,
            detail,
            studio_name,
        } = grant;
        if !matches!(kind, "grant" | "purchase" | "refund") {
            return Err(ApiError::bad_request(
                "admin_grant_credits kind must be one of grant|purchase|refund",
            ));
        }
        let amount = super::money::CreditAmount::parse_positive(amount)?;
        let amount = amount.as_str();
        let actor = actor.unwrap_or(super::store::SYSTEM_ACTOR);

        if let Some(key) = idempotency_key {
            let claimed = sqlx::query(
                "INSERT INTO credits.idempotency \
                     (scope, idempotency_key, address, amount, available, actor) \
                 VALUES ('grant', $1, $2, $3::numeric, 0, $4) \
                 ON CONFLICT (scope, idempotency_key) DO NOTHING \
                 RETURNING idempotency_key",
            )
            .bind(key)
            .bind(address)
            .bind(amount)
            .bind(actor)
            .fetch_optional(&mut **tx)
            .await?
            .is_some();

            if !claimed {
                let prior = sqlx::query(
                    "SELECT available::text AS available, amount::text AS amount, \
                            (lower(address) = lower($2)) AS addr_match, \
                            (amount = $3::numeric) AS amount_match \
                     FROM credits.idempotency WHERE scope = 'grant' AND idempotency_key = $1",
                )
                .bind(key)
                .bind(address)
                .bind(amount)
                .fetch_one(&mut **tx)
                .await?;
                let addr_match: bool = prior.get("addr_match");
                let amount_match: bool = prior.get("amount_match");
                if !addr_match || !amount_match {
                    return Err(ApiError::conflict(
                        "idempotency key already used for a different grant (address/amount mismatch)",
                    ));
                }
                return Ok((
                    GrantOutcome {
                        available: prior.get("available"),
                        applied: prior.get("amount"),
                        replayed: true,
                    },
                    None,
                ));
            }
        }

        let row = sqlx::query(
            "INSERT INTO credits.wallets (address, available, earned_available, has_started_program, updated_at) \
             VALUES ($1, $2::numeric,$3::numeric, FALSE, timezone('UTC', now())) \
             ON CONFLICT (address) DO UPDATE \
                 SET available = credits.wallets.available + $2::numeric, earned_available = credits.wallets.earned_available + $3::numeric, updated_at = timezone('UTC', now()) \
             RETURNING available::text AS available",
        )
        .bind(address)
        .bind(amount)
        .bind(earned)
        .fetch_one(&mut **tx)
        .await?;
        let available: String = row.get("available");

        let detail = with_fields(
            detail,
            &[
                ("amount", JsonValue::String(amount.to_string())),
                ("reason", serde_json::json!(reason)),
                ("kind", JsonValue::String(kind.to_string())),
            ],
        );
        let (audit_id, usd_cents, ledger_id): (i64, Option<i64>, i64) = sqlx::query_as(
            "WITH a AS ( \
                 INSERT INTO ops.admin_audit (actor, domain, action, target, detail, result) \
                 VALUES ($5, 'credits', 'grant', $1, $6, 'ok') RETURNING id \
             ), l AS ( \
                 INSERT INTO credits.ledger (address, kind, amount, bucket, captcha_ok, admin_audit_id) \
                 SELECT $1, $3, v.amount, v.bucket, FALSE, a.id FROM a,
                    (VALUES ('paid'::text,$2::numeric-$8::numeric),('earned'::text,$8::numeric)) v(bucket,amount)
                  WHERE v.amount > 0 RETURNING id \
             ), i AS ( \
                 UPDATE credits.idempotency \
                 SET available = $4::numeric, applied = $2::numeric \
                 WHERE scope = 'grant' AND idempotency_key = $7 \
             ) \
             SELECT a.id, CASE WHEN c = trunc(c) AND c < 9e18 THEN c::int8 END, l.id \
             FROM a, l, (SELECT $2::numeric * 10 AS c) cents ORDER BY l.id LIMIT 1",
        )
        .bind(address)
        .bind(amount)
        .bind(kind)
        .bind(&available)
        .bind(actor)
        .bind(&detail)
        .bind(idempotency_key)
        .bind(earned)
        .fetch_one(&mut **tx)
        .await?;

        // Only an operator grant notifies; purchases and refunds do not.
        if kind == "grant"
            && let Ok(recipient) = crate::shared::identity::Address::parse(address)
        {
            let notification = credits_granted_notification(GrantNotice {
                address: recipient,
                audit_id,
                amount,
                usd_cents,
                studio_name,
                shop_base_url: &self.shop_base_url,
            });
            crate::shared::notifications::queue_shop_notifications(&mut **tx, &[notification])
                .await?;
        }

        Ok((
            GrantOutcome {
                available,
                applied: amount.to_string(),
                replayed: false,
            },
            Some(ledger_id),
        ))
    }

    /// Removes credits, down to a zero balance. A repeat under the same key
    /// answers the first result. The wallet is never blocked here: the
    /// operator decides that from `uncovered`.
    pub async fn admin_revoke_credits(
        &self,
        address: &str,
        amount: &str,
        reason: Option<&str>,
        actor: Option<&str>,
        idempotency_key: Option<&str>,
        detail: &JsonValue,
    ) -> Result<OperatorRevoke, ApiError> {
        let amount = super::money::CreditAmount::parse_positive(amount)?;
        let amount = amount.as_str();
        let actor = actor.unwrap_or(super::store::SYSTEM_ACTOR);
        let mut tx = self.pool.begin().await?;

        if let Some(key) = idempotency_key {
            let claimed = sqlx::query(
                "INSERT INTO credits.idempotency \
                     (scope, idempotency_key, address, amount, available, actor) \
                 VALUES ('revoke', $1, $2, $3::numeric, 0, $4) \
                 ON CONFLICT (scope, idempotency_key) DO NOTHING",
            )
            .bind(key)
            .bind(address)
            .bind(amount)
            .bind(actor)
            .execute(&mut *tx)
            .await?
            .rows_affected()
                == 1;
            if !claimed {
                let (available, applied, uncovered, same): (String, String, String, bool) =
                    sqlx::query_as(
                        "SELECT available::text, applied::text, uncovered::text, \
                                address = $2 AND amount = $3::numeric \
                         FROM credits.idempotency WHERE scope = 'revoke' AND idempotency_key = $1",
                    )
                    .bind(key)
                    .bind(address)
                    .bind(amount)
                    .fetch_one(&mut *tx)
                    .await?;
                if !same {
                    return Err(ApiError::conflict(
                        "idempotency key already used for a different revoke (address/amount mismatch)",
                    ));
                }
                return Ok(OperatorRevoke {
                    available,
                    applied,
                    uncovered,
                    replayed: true,
                });
            }
        }

        let current = sqlx::query(
            "SELECT available::text AS available, earned_available::text AS earned \
             FROM credits.wallets WHERE address = $1 FOR UPDATE",
        )
        .bind(address)
        .fetch_optional(&mut *tx)
        .await?;

        let Some(current) = current else {
            tx.rollback().await?;
            return Err(ApiError::not_found("user has no credits balance"));
        };
        let available_before: String = current.get("available");
        let earned_before: String = current.get("earned");

        let row = sqlx::query(
            "WITH held AS ( \
               SELECT COALESCE(SUM(usd_cents), 0)::numeric / $5::numeric AS credits \
               FROM credits.authorizations \
               WHERE address = $1 AND status IN ('authorized', 'retired') \
             ) \
             UPDATE credits.wallets \
             SET available = GREATEST(available - $2::numeric, 0), \
                 earned_available = LEAST(earned_available, GREATEST(available - $2::numeric, 0)), \
                 updated_at = timezone('UTC', now()) \
             WHERE address = $1 \
             RETURNING available::text AS available, \
                       trim_scale(GREATEST((SELECT credits FROM held) - available, 0))::text AS uncovered, \
                       ($3::numeric - GREATEST($3::numeric - $2::numeric, 0))::text AS removed, \
                       ($4::numeric - earned_available)::text AS earned_removed, \
                       GREATEST(($3::numeric - GREATEST($3::numeric - $2::numeric, 0)) \
                                - ($4::numeric - earned_available), 0)::text AS paid_removed",
        )
        .bind(address)
        .bind(amount)
        .bind(&available_before)
        .bind(&earned_before)
        .bind(UsdCents::CENTS_PER_CREDIT)
        .fetch_one(&mut *tx)
        .await?;
        let available_after: String = row.get("available");
        let uncovered: String = row.get("uncovered");
        let removed: String = row.get("removed");
        let earned_removed: String = row.get("earned_removed");
        let paid_removed: String = row.get("paid_removed");

        let detail = with_fields(
            detail,
            &[
                ("requested", JsonValue::String(amount.to_string())),
                ("removed", JsonValue::String(removed.clone())),
                ("amount", JsonValue::String(removed.clone())),
                ("uncovered", JsonValue::String(uncovered.clone())),
                ("reason", serde_json::json!(reason)),
            ],
        );
        sqlx::query(LEDGER_SPLIT_INSERT_WITH_AUDIT)
            .bind(address)
            .bind(&earned_removed)
            .bind(&paid_removed)
            .bind(None::<&str>)
            .bind("consume")
            .bind("revoke")
            .bind(actor)
            .bind(&detail)
            .execute(&mut *tx)
            .await?;
        if let Some(key) = idempotency_key {
            sqlx::query(
                "UPDATE credits.idempotency \
                 SET available = $2::numeric, applied = $3::numeric, uncovered = $4::numeric \
                 WHERE scope = 'revoke' AND idempotency_key = $1",
            )
            .bind(key)
            .bind(&available_after)
            .bind(&removed)
            .bind(&uncovered)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;

        Ok(OperatorRevoke {
            available: available_after,
            applied: removed,
            uncovered,
            replayed: false,
        })
    }

    /// `user.block` and `user.unblock`. An unblock also deletes the wallet's
    /// multi-accounting flag (`credits.wallet_flags`, in the same
    /// transaction), so the claim opens again.
    pub async fn admin_set_blocked(
        &self,
        address: &str,
        blocked: bool,
        reason: Option<&str>,
        actor: Option<&str>,
        detail: &JsonValue,
    ) -> Result<bool, ApiError> {
        let mut tx = self.pool.begin().await?;
        sqlx::query(
            "INSERT INTO credits.wallets (address, is_blocked_for_claiming, has_started_program, updated_at) \
             VALUES ($1, $2, FALSE, timezone('UTC', now())) \
             ON CONFLICT (address) DO UPDATE \
                 SET is_blocked_for_claiming = $2, updated_at = timezone('UTC', now())",
        )
        .bind(address)
        .bind(blocked)
        .execute(&mut *tx)
        .await?;
        // The operator now owns the block: a reversed App Store refund no longer lifts it.
        sqlx::query(
            "UPDATE credits.iap_transactions SET raised_block = false WHERE address = $1 AND raised_block",
        )
        .bind(address)
        .execute(&mut *tx)
        .await?;
        if !blocked {
            sqlx::query("DELETE FROM credits.wallet_flags WHERE address = $1")
                .bind(address)
                .execute(&mut *tx)
                .await?;
        }

        let action = if blocked {
            "user.block"
        } else {
            "user.unblock"
        };
        let detail = with_fields(detail, &[("reason", serde_json::json!(reason))]);
        Self::audit(
            &mut *tx,
            AuditEntry {
                action,
                actor: actor.unwrap_or(super::store::SYSTEM_ACTOR),
                target: Some(address),
                detail: &detail,
            },
        )
        .await?;
        tx.commit().await?;
        Ok(blocked)
    }

    /// Reserve the operation key before touching any wallet. A simultaneous
    /// retry waits on the primary key. After a rollback it can claim the key,
    /// after a commit a fresh READ COMMITTED statement sees the receipt.
    pub(super) async fn wallet_decision(
        &self,
        decision: WalletDecision<'_>,
        actor: &str,
        key: Option<&str>,
        fence: Option<&Fence>,
    ) -> Result<WalletDecisionResult, ApiError> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
            .execute(&mut *tx)
            .await?;
        let key_hash = key.map(|k| Sha256::digest(k.as_bytes()).to_vec());
        if let Some(hash) = &key_hash {
            let digest = decision.digest();
            let inserted = sqlx::query(
                "INSERT INTO credits.wallet_flag_receipts (key_hash, decision_hash) \
                 VALUES ($1, $2) ON CONFLICT (key_hash) DO NOTHING",
            )
            .bind(hash)
            .bind(&digest)
            .execute(&mut *tx)
            .await?
            .rows_affected();
            if inserted == 0 {
                let deleted = sqlx::query_scalar(
                    "SELECT deleted FROM credits.wallet_flag_receipts \
                     WHERE key_hash = $1 AND decision_hash = $2",
                )
                .bind(hash)
                .bind(&digest)
                .fetch_optional(&mut *tx)
                .await?
                .ok_or_else(|| {
                    ApiError::conflict("Idempotency-Key already used for another wallet decision")
                })?;
                tx.commit().await?;
                return Ok(WalletDecisionResult {
                    deleted,
                    replayed: true,
                });
            }
        }

        let (action, targets, mut detail, deleted) = match decision {
            WalletDecision::Flag(flag) => {
                sqlx::query(
                    "INSERT INTO credits.wallet_flags (address, source, ip, linked_addresses) \
                     SELECT unnest($1::text[]), $2, $3, $1 \
                     ON CONFLICT (address) DO UPDATE \
                         SET source = EXCLUDED.source, ip = EXCLUDED.ip, \
                             linked_addresses = EXCLUDED.linked_addresses",
                )
                .bind(&flag.addresses)
                .bind(&flag.source)
                .bind(flag.ip.as_deref())
                .execute(&mut *tx)
                .await?;
                ("user.flag", flag.addresses.as_slice(), flag.detail(), false)
            }
            WalletDecision::Unflag(address) => {
                let deleted = sqlx::query("DELETE FROM credits.wallet_flags WHERE address = $1")
                    .bind(address)
                    .execute(&mut *tx)
                    .await?
                    .rows_affected()
                    > 0;
                if let Some(hash) = &key_hash
                    && deleted
                {
                    sqlx::query("UPDATE credits.wallet_flag_receipts SET deleted = true WHERE key_hash = $1")
                        .bind(hash)
                        .execute(&mut *tx)
                        .await?;
                }
                (
                    "user.unflag",
                    std::slice::from_ref(address),
                    serde_json::json!({"address": address}),
                    deleted,
                )
            }
        };
        if let Some(hash) = key_hash {
            detail["idempotencyKeyHash"] = hex::encode(hash).into();
        }
        for address in targets {
            Self::audit(
                &mut *tx,
                AuditEntry {
                    action,
                    actor,
                    target: Some(address),
                    detail: &detail,
                },
            )
            .await?;
        }
        check_fence(fence, &mut tx).await?;
        tx.commit().await?;
        Ok(WalletDecisionResult {
            deleted,
            replayed: false,
        })
    }

    pub async fn admin_list_flags(
        &self,
        address: Option<&str>,
        limit: i64,
        offset: i64,
    ) -> Result<Vec<WalletFlagRow>, ApiError> {
        let rows = sqlx::query(
            "SELECT address, source, ip, linked_addresses, flagged_at FROM credits.wallet_flags \
             WHERE $1::text IS NULL OR address = $1 \
             ORDER BY flagged_at DESC, address LIMIT $2 OFFSET $3",
        )
        .bind(address)
        .bind(limit)
        .bind(offset)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(|r| WalletFlagRow {
                address: r.get("address"),
                source: r.get("source"),
                ip: r.get("ip"),
                linked_addresses: r.get("linked_addresses"),
                flagged_at: r.get("flagged_at"),
            })
            .collect())
    }

    pub async fn admin_list_packs(&self) -> Result<Vec<PackAdminRow>, ApiError> {
        let rows = sqlx::query(
            "SELECT sku, title, credits::text AS credits, price_cents, currency, active, sort_order \
             FROM credits.packs ORDER BY sort_order, price_cents, sku",
        )
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.into_iter().map(map_pack_admin).collect())
    }

    pub async fn admin_create_pack(
        &self,
        pack: PackSpec<'_>,
        actor: &str,
        detail: &JsonValue,
    ) -> Result<PackAdminRow, ApiError> {
        let PackSpec {
            sku,
            title,
            credits,
            price_cents,
            currency,
            active,
            sort_order,
        } = pack;
        let mut tx = self.pool.begin().await?;
        let exists = sqlx::query("SELECT 1 FROM credits.packs WHERE sku = $1")
            .bind(sku)
            .fetch_optional(&mut *tx)
            .await?
            .is_some();
        if exists {
            tx.rollback().await?;
            return Err(ApiError::conflict("pack sku already exists"));
        }
        let row = sqlx::query(
            "INSERT INTO credits.packs (sku, title, credits, price_cents, currency, active, sort_order) \
             VALUES ($1, $2, $3::numeric, $4, $5, $6, $7) \
             RETURNING sku, title, credits::text AS credits, price_cents, currency, active, sort_order",
        )
        .bind(sku)
        .bind(title)
        .bind(credits)
        .bind(price_cents)
        .bind(currency)
        .bind(active)
        .bind(sort_order)
        .fetch_one(&mut *tx)
        .await?;
        let pack = map_pack_admin(row);
        Self::audit(
            &mut *tx,
            AuditEntry {
                action: "pack.create",
                actor,
                target: Some(sku),
                detail,
            },
        )
        .await?;
        tx.commit().await?;
        self.invalidate_packs();
        crate::jobs::hint(&self.pool, super::packs::PACKS_RELOAD_TOPIC);
        Ok(pack)
    }

    pub async fn admin_update_pack(
        &self,
        pack: PackSpec<'_>,
        actor: &str,
        detail: &JsonValue,
    ) -> Result<PackAdminRow, ApiError> {
        let PackSpec {
            sku,
            title,
            credits,
            price_cents,
            currency,
            active,
            sort_order,
        } = pack;
        let mut tx = self.pool.begin().await?;
        let row = sqlx::query(
            "UPDATE credits.packs SET \
                 title = $2, credits = $3::numeric, price_cents = $4, currency = $5, active = $6, sort_order = $7 \
             WHERE sku = $1 \
             RETURNING sku, title, credits::text AS credits, price_cents, currency, active, sort_order",
        )
        .bind(sku)
        .bind(title)
        .bind(credits)
        .bind(price_cents)
        .bind(currency)
        .bind(active)
        .bind(sort_order)
        .fetch_optional(&mut *tx)
        .await?;
        let row = row.ok_or_else(|| ApiError::not_found("pack not found"))?;
        let pack = map_pack_admin(row);
        Self::audit(
            &mut *tx,
            AuditEntry {
                action: "pack.update",
                actor,
                target: Some(sku),
                detail,
            },
        )
        .await?;
        tx.commit().await?;
        self.invalidate_packs();
        crate::jobs::hint(&self.pool, super::packs::PACKS_RELOAD_TOPIC);
        Ok(pack)
    }

    pub async fn admin_delete_pack(
        &self,
        sku: &str,
        actor: &str,
        detail: &JsonValue,
    ) -> Result<(), ApiError> {
        let mut tx = self.pool.begin().await?;
        let res = sqlx::query("DELETE FROM credits.packs WHERE sku = $1")
            .bind(sku)
            .execute(&mut *tx)
            .await?;
        if res.rows_affected() == 0 {
            tx.rollback().await?;
            return Err(ApiError::not_found("pack not found"));
        }
        Self::audit(
            &mut *tx,
            AuditEntry {
                action: "pack.delete",
                actor,
                target: Some(sku),
                detail,
            },
        )
        .await?;
        tx.commit().await?;
        self.invalidate_packs();
        crate::jobs::hint(&self.pool, super::packs::PACKS_RELOAD_TOPIC);
        Ok(())
    }

    pub async fn admin_list_purchases(
        &self,
        status: Option<&str>,
        address: Option<&str>,
        limit: i64,
        offset: i64,
    ) -> Result<Vec<PurchaseAdminRow>, ApiError> {
        let rows = sqlx::query(
            "SELECT id, address, sku, credits::text AS credits, amount_cents, currency, \
                    stripe_payment_intent, method, status, created_at \
             FROM credits.purchases \
             WHERE ($1::text IS NULL OR status = $1) \
               AND ($2::text IS NULL OR address = $2) \
             ORDER BY id DESC LIMIT $3 OFFSET $4",
        )
        .bind(status)
        .bind(address)
        .bind(limit)
        .bind(offset)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(|r| PurchaseAdminRow {
                id: r.get("id"),
                address: r.get("address"),
                sku: r.get("sku"),
                credits: r.get("credits"),
                amount_cents: r.get("amount_cents"),
                currency: r.get("currency"),
                stripe_payment_intent: r.get("stripe_payment_intent"),
                method: r.get("method"),
                status: r.get("status"),
                created_at: r.get("created_at"),
            })
            .collect())
    }

    pub async fn admin_list_ledger(
        &self,
        address: &str,
        limit: i64,
        offset: i64,
    ) -> Result<Vec<LedgerEntryRow>, ApiError> {
        let rows = sqlx::query(
            "SELECT id, address, kind, amount::text AS amount, tx_ref, created_at \
             FROM credits.ledger WHERE address = $1 \
             ORDER BY id DESC LIMIT $2 OFFSET $3",
        )
        .bind(address)
        .bind(limit)
        .bind(offset)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(|r| LedgerEntryRow {
                id: r.get("id"),
                address: r.get("address"),
                kind: r.get("kind"),
                amount: r.get("amount"),
                tx_ref: r.get("tx_ref"),
                created_at: r.get("created_at"),
            })
            .collect())
    }
}

fn map_pack_admin(r: sqlx::postgres::PgRow) -> PackAdminRow {
    PackAdminRow {
        sku: r.get("sku"),
        title: r.get("title"),
        credits: r.get("credits"),
        price_cents: r.get("price_cents"),
        currency: r.get("currency"),
        active: r.get("active"),
        sort_order: r.get("sort_order"),
    }
}

/// The fence check of a leased job's write, as the last statement before its
/// commit; a pass whose lease another process took gets a conflict.
async fn check_fence(fence: Option<&Fence>, tx: &mut sqlx::PgConnection) -> Result<(), ApiError> {
    crate::jobs::check_fence(fence, tx)
        .await
        .map_err(|refused| match refused {
            crate::jobs::FenceError::Database(e) => ApiError::from(e),
            fenced => ApiError::conflict(fenced.to_string()),
        })
}
