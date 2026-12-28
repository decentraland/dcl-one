// from: shop-server@dc1a8be96:src/logic/notify/consumer.ts (notifyItemAvailable, buildItemUrl, buildUnsubscribeUrl, the page size), src/ports/email/component.ts (escapeHtml, renderItemAvailableEmail, sendItemAvailable), src/logic/notify/on-sale.ts (the on-sale signal)
//! The notification dispatcher runs the waitlist's trigger and sender.
//! The transactional outbox keeps the two handlers independent.
//!
//! - [`watch_pass`] reads each pending item's availability from `shop.items`
//!   and records the result in `shop.item_availability_watch`. The first
//!   observation establishes a baseline. A later transition to available
//!   enqueues one outbox row per subscriber in the same transaction. An
//!   indexer can also call [`item_on_sale`] to enqueue a known transition.
//! - `shop-notify-deliveries` claims due rows under a lease
//!   (`FOR UPDATE SKIP LOCKED`, `attempts + 1`, `next_attempt_at = now + LEASE`).
//!   It sends outside any transaction. [`record`] marks both the outbox row
//!   sent and the pending request notified in one statement. Transient
//!   failures back off from 30 seconds to an hour until the alert is sent, a
//!   send without an answer ends the row from the fifth attempt, and a refused
//!   key stops the pass. An alert whose item the watcher has
//!   seen leave sale ends `skipped`; its request stays pending, so the item's
//!   return enqueues it again.
//!   The fleet skip policy ends a row as `skipped`. Otherwise, only replicas
//!   with a configured mailer compete for this handler's lease.

use crate::shared::now_utc;
use std::time::Duration;

use chrono::NaiveDateTime;
use serde_json::json;
use sqlx::PgPool;

use crate::shared::notifications::{KEY_REFUSED, MAX_UNANSWERED_ATTEMPTS, SendFailure};

pub const BATCH: i64 = 100;
pub const LEASE: Duration = Duration::from_secs(300);
/// Page size of the fan-out, so a viral item never loads every subscriber at once.
pub const PENDING_PAGE_SIZE: i64 = 100;
/// The watcher's bound per pass on distinct items with a pending subscriber.
pub const WATCH_ITEMS_PER_PASS: i64 = 500;
const BACKOFF_BASE: Duration = Duration::from_secs(30);
const BACKOFF_MAX: Duration = Duration::from_secs(3600);
/// The row a refused key was tried on is due again after this, attempt uncounted.
const HOLD: Duration = LEASE;
const GENERIC_ITEM_NAME: &str = "An item you wanted";

/// An item a signal says is (again) available, normalised for the waitlist lookup.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OnSaleItem {
    /// Lowercased collection contract address.
    pub contract_address: String,
    pub item_id: String,
    /// The item name when the signal carried one (the email falls back to a generic name).
    pub item_name: Option<String>,
}

/// What the deliveries worker sends with. `serve` plugs in the notifications
/// module's SendGrid sender, which supplies [`send_html`](Self::send_html);
/// tests plug a recorder in.
#[async_trait::async_trait]
pub trait AvailabilityMailer: Send + Sync {
    fn is_configured(&self) -> bool;

    /// Sends one rendered email; the provider's message id when it gives one.
    async fn send_html(
        &self,
        to: &str,
        subject: &str,
        html: &str,
        text: &str,
        custom_args: &serde_json::Value,
    ) -> Result<Option<String>, SendFailure>;

    /// Sends the "your item is available again" email; the provider's message id when it gives one.
    async fn send_item_available(
        &self,
        to: &str,
        item_name: Option<&str>,
        item_url: &str,
        unsubscribe_url: &str,
        outbox_id: i64,
    ) -> Result<Option<String>, SendFailure> {
        let name = item_name
            .map(str::trim)
            .filter(|n| !n.is_empty())
            .unwrap_or(GENERIC_ITEM_NAME);
        let email = render_item_available_email(name, item_url, Some(unsubscribe_url));
        self.send_html(
            to,
            &email.subject,
            &email.html,
            &email.text,
            &json!({ "shop_notify_outbox_id": outbox_id.to_string() }),
        )
        .await
    }
}

/// Escapes the five HTML-significant characters, so creator-controlled
/// values (the item name) and URLs cannot inject markup into the body.
pub fn escape_html(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for c in value.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            other => out.push(other),
        }
    }
    out
}

pub const ITEM_AVAILABLE_SUBJECT: &str = "An item you asked about is available again";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RenderedEmail {
    pub subject: String,
    pub html: String,
    pub text: String,
}

/// The "your item is available again" email: web2 copy only (no wallets,
/// chains or MANA), inline styles, one call to action deep-linking the item,
/// every interpolated value HTML-escaped; the subject is fixed text (the item
/// name is the creator's) and the text is plain.
pub fn render_item_available_email(
    item_name: &str,
    item_url: &str,
    unsubscribe_url: Option<&str>,
) -> RenderedEmail {
    let subject = ITEM_AVAILABLE_SUBJECT.to_string();
    let mut text = format!(
        "Good news — {item_name} is available again in the Decentraland shop.\n\nView it here: {item_url}\n\nYou are receiving this because you asked to be notified when it came back. There is nothing else you need to do."
    );
    if let Some(u) = unsubscribe_url {
        text.push_str(&format!("\n\nStop these alerts: {u}"));
    }
    let safe_name = escape_html(item_name);
    let safe_url = escape_html(item_url);
    let unsubscribe_html = unsubscribe_url
        .map(|u| format!(r#"<p style="margin:8px 0 0 0;">Don't want these alerts? <a href="{}" style="color:#8f8b96;text-decoration:underline;">Unsubscribe</a>.</p>"#, escape_html(u)))
        .unwrap_or_default();
    let html = format!(
        r#"<!doctype html>
<html>
  <body style="margin:0;padding:0;background-color:#f4f4f7;font-family:Helvetica,Arial,sans-serif;color:#16141a;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f4f7;padding:24px 0;">
      <tr>
        <td align="center">
          <table role="presentation" width="480" cellpadding="0" cellspacing="0" style="background-color:#ffffff;border-radius:12px;overflow:hidden;">
            <tr>
              <td style="padding:32px 32px 8px 32px;">
                <h1 style="margin:0;font-size:22px;line-height:28px;color:#16141a;">Good news — it's back</h1>
              </td>
            </tr>
            <tr>
              <td style="padding:8px 32px 0 32px;font-size:15px;line-height:22px;color:#43404a;">
                <p style="margin:0 0 16px 0;"><strong>{safe_name}</strong> is available again in the Decentraland shop.</p>
                <p style="margin:0 0 24px 0;">You asked to be notified when it came back, so here it is. There's nothing else you need to do.</p>
              </td>
            </tr>
            <tr>
              <td style="padding:0 32px 32px 32px;" align="left">
                <a href="{safe_url}" style="display:inline-block;background-color:#ff2d55;color:#ffffff;text-decoration:none;font-size:15px;font-weight:bold;padding:14px 28px;border-radius:8px;">View item</a>
              </td>
            </tr>
            <tr>
              <td style="padding:0 32px 32px 32px;font-size:12px;line-height:18px;color:#8f8b96;border-top:1px solid #ece9f1;">
                <p style="margin:16px 0 0 0;">You're receiving this email because you signed up for an availability alert in the Decentraland shop.</p>
                {unsubscribe_html}
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>"#
    );
    RenderedEmail {
        subject,
        html,
        text,
    }
}

/// The Shop item page: `<base>/item/<contract>/<itemId>` (the canonical `/shop/item/...` page).
pub fn item_url(shop_base_url: &str, contract: &str, item_id: &str) -> String {
    format!(
        "{}/item/{contract}/{item_id}",
        shop_base_url.trim_end_matches('/')
    )
}

/// The opt-out link of the footer (the page calls `DELETE /v1/notify-requests` for the item).
pub fn unsubscribe_url(shop_base_url: &str, contract: &str, item_id: &str) -> String {
    format!(
        "{}/unsubscribe?contractAddress={contract}&itemId={item_id}",
        shop_base_url.trim_end_matches('/')
    )
}

/// The wait after the `attempts`-th failure: 30 s, 60 s, 120 s ... capped at an hour.
pub fn backoff(attempts: i32) -> Duration {
    let factor = 1u32 << u32::try_from(attempts.clamp(1, 16).saturating_sub(1)).unwrap_or(0);
    BACKOFF_BASE.saturating_mul(factor).min(BACKOFF_MAX)
}

/// Enqueues one delivery per pending subscriber of the item (the
/// `pending_once` unique makes a duplicate trigger a no-op) on the given
/// executor, so a caller can make it part of the transaction that records
/// the signal. Returns the rows enqueued.
pub async fn enqueue_on<'e, E>(executor: E, item: &OnSaleItem, trigger: &str) -> sqlx::Result<u64>
where
    E: sqlx::PgExecutor<'e>,
{
    let res = sqlx::query(
        "INSERT INTO shop.item_notify_outbox (request_id, contract_address, item_id, item_name, trigger) \
         SELECT r.id, r.contract_address, r.item_id, $3, $4 \
         FROM shop.item_notify_requests r \
         WHERE r.contract_address = $1 AND r.item_id = $2 AND r.status = 'pending' \
         ON CONFLICT (request_id) WHERE status = 'pending' DO NOTHING",
    )
    .bind(&item.contract_address)
    .bind(&item.item_id)
    .bind(&item.item_name)
    .bind(trigger)
    .execute(executor)
    .await?;
    Ok(res.rows_affected())
}

/// Queue an item's waitlist for the dispatcher. Repeated calls for a pending
/// item are idempotent.
pub async fn item_on_sale(pool: &PgPool, item: &OnSaleItem, trigger: &str) -> sqlx::Result<u64> {
    let enqueued = enqueue_on(pool, item, trigger).await?;
    if enqueued > 0 {
        crate::jobs::notify(pool, WAKE).await;
        tracing::info!(contract = %item.contract_address, item_id = %item.item_id, enqueued, trigger, "item on sale: waitlist deliveries enqueued");
    }
    Ok(enqueued)
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct WatchSummary {
    pub items: usize,
    pub observed: usize,
    pub transitions: usize,
    pub enqueued: u64,
}

/// Check a bounded page in one read. Both the watch and the waitlist key
/// are (contract, item), so preserve one catalogue verdict per key even
/// when a contract appears on more than one network. Missing items have
/// no verdict. Only a candidate for a change needs a write transaction.
async fn observations(
    pool: &PgPool,
    keys: Vec<(String, String)>,
) -> sqlx::Result<Vec<(String, String, bool)>> {
    let (contracts, ids): (Vec<_>, Vec<_>) = keys
        .into_iter()
        .filter(|(_, id)| {
            !id.is_empty() && id.len() <= 78 && id.bytes().all(|b| b.is_ascii_digit())
        })
        .unzip();
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    sqlx::query_as(
        "SELECT k.contract, k.id, w.on_sale IS DISTINCT FROM i.sale
         FROM unnest($1::text[], $2::text[]) AS k(contract, id)
         CROSS JOIN LATERAL (
             SELECT available > 0 AND search_is_store_minter AND search_is_collection_approved AS sale
             FROM shop.items WHERE contract_address = k.contract AND item_id = k.id::numeric
             LIMIT 1
         ) i
         LEFT JOIN shop.item_availability_watch w ON w.contract_address=k.contract AND w.item_id=k.id",
    )
    .bind(contracts)
    .bind(ids)
    .fetch_all(pool)
    .await
}

/// One watcher pass over the distinct items with a pending subscriber
/// (bounded): record the observation and, on a false -> true transition,
/// enqueue the waitlist in the same transaction.
pub async fn watch_pass(pool: &PgPool) -> anyhow::Result<WatchSummary> {
    let items = watch_batch(pool).await?;
    let mut summary = WatchSummary {
        items: items.len(),
        ..Default::default()
    };
    let observed = observations(pool, items).await?;
    summary.observed = observed.len();
    for (contract, item_id, changed) in observed {
        if !changed {
            continue;
        }
        let mut tx = pool.begin().await?;
        // Serialize even the first observation. A concurrent initializer can
        // establish the baseline while this transaction waits for the key.
        sqlx::query(
            "INSERT INTO shop.item_availability_watch (contract_address, item_id, observed_at)
             VALUES ($1, $2, timezone('UTC', now())) ON CONFLICT DO NOTHING",
        )
        .bind(&contract)
        .bind(&item_id)
        .execute(&mut *tx)
        .await?;
        let previous: Option<bool> = sqlx::query_scalar(
            "SELECT on_sale FROM shop.item_availability_watch WHERE contract_address = $1 AND item_id = $2 FOR UPDATE",
        )
        .bind(&contract)
        .bind(&item_id)
        .fetch_one(&mut *tx)
        .await?;
        let current: Option<(bool, String)> = sqlx::query_as(
            "SELECT (available > 0 AND search_is_store_minter AND search_is_collection_approved), name
             FROM shop.items WHERE contract_address = $1 AND item_id = $2::numeric LIMIT 1",
        )
        .bind(&contract)
        .bind(&item_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some((on_sale, name)) = current else {
            tx.rollback().await?;
            continue;
        };
        if previous == Some(on_sale) {
            tx.commit().await?;
            continue;
        }
        let transition = previous == Some(false) && on_sale;
        let now = now_utc();
        sqlx::query(
            "UPDATE shop.item_availability_watch SET on_sale = $3, observed_at = $4,
                 changed_at = CASE WHEN on_sale IS NULL AND NOT $3 THEN NULL ELSE $4 END
             WHERE contract_address = $1 AND item_id = $2",
        )
        .bind(&contract)
        .bind(&item_id)
        .bind(on_sale)
        .bind(now)
        .execute(&mut *tx)
        .await?;
        if transition {
            let item = OnSaleItem {
                contract_address: contract.clone(),
                item_id: item_id.clone(),
                item_name: Some(name),
            };
            let enqueued = enqueue_on(
                &mut *tx,
                &item,
                &format!("items-mirror:{}", now.format("%Y-%m-%dT%H:%M:%SZ")),
            )
            .await?;
            summary.transitions += 1;
            summary.enqueued += enqueued;
            tracing::info!(contract = %contract, item_id = %item_id, enqueued, "item on sale again: waitlist deliveries enqueued");
        }
        tx.commit().await?;
    }
    if summary.enqueued > 0 {
        crate::jobs::notify(pool, WAKE).await;
    }
    Ok(summary)
}

pub(super) const WAKE: &str = crate::shared::notifications::wake::AVAILABILITY;

/// A claimed outbox row with what the send needs (the email read from the
/// request at claim time, never copied into the outbox).
#[derive(Debug, Clone)]
pub struct Claimed {
    pub id: i64,
    pub request_id: i64,
    pub attempts: i32,
    /// With `attempts`, names this claim on the row.
    pub lease_until: NaiveDateTime,
    pub contract_address: String,
    pub item_id: String,
    pub item_name: Option<String>,
    pub email: String,
    /// Whether the request is still pending: an unsubscribed or already
    /// notified request makes the row `skipped` without a send.
    pub request_pending: bool,
}

/// Claims the due rows and, in the same statement, counts the attempt and
/// moves `next_attempt_at` to `now + LEASE`, so a crash before the outcome
/// lands makes the row due again later.
pub async fn claim(pool: &PgPool, now: NaiveDateTime, limit: i64) -> sqlx::Result<Vec<Claimed>> {
    let lease_until = now + chrono::Duration::from_std(LEASE).expect("LEASE fits");
    type Row = (
        i64,
        i64,
        i32,
        NaiveDateTime,
        String,
        String,
        Option<String>,
        String,
        String,
    );
    let rows: Vec<Row> = sqlx::query_as(
        "WITH due AS ( \
             SELECT o.id, o.request_id FROM shop.item_notify_outbox o \
             WHERE o.status = 'pending' AND o.next_attempt_at <= $1 \
             ORDER BY o.next_attempt_at, o.id LIMIT $2 FOR UPDATE SKIP LOCKED \
         ) \
         UPDATE shop.item_notify_outbox o \
         SET attempts = o.attempts + 1, next_attempt_at = $3, updated_at = $1 \
         FROM due JOIN shop.item_notify_requests r ON r.id = due.request_id \
         WHERE o.id = due.id \
         RETURNING o.id, o.request_id, o.attempts, o.next_attempt_at, o.contract_address, o.item_id, o.item_name, r.email, r.status",
    )
    .bind(now)
    .bind(limit)
    .bind(lease_until)
    .fetch_all(pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(
            |(
                id,
                request_id,
                attempts,
                lease_until,
                contract_address,
                item_id,
                item_name,
                email,
                status,
            )| {
                Claimed {
                    id,
                    request_id,
                    attempts,
                    lease_until,
                    contract_address,
                    item_id,
                    item_name,
                    email,
                    request_pending: status == "pending",
                }
            },
        )
        .collect())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    Sent(Option<String>),
    Skipped(String),
    Failed(String),
    Retry {
        after: Duration,
        error: String,
    },
    /// The provider refused the key, so no other row of the pass can be sent: back to
    /// `pending` after [`HOLD`] without counting the claim's attempt.
    KeyRefused,
}

impl Outcome {
    /// When a row that stays `pending` is due again, its `last_error` and the attempts to
    /// give back; `None` for an outcome that ends it.
    pub(crate) fn pending(&self, now: NaiveDateTime) -> Option<(NaiveDateTime, &str, i32)> {
        let (after, error, uncount) = match self {
            Outcome::Retry { after, error } => (*after, error.as_str(), 0),
            Outcome::KeyRefused => (HOLD, KEY_REFUSED, 1),
            Outcome::Sent(_) | Outcome::Skipped(_) | Outcome::Failed(_) => return None,
        };
        let next = now + chrono::Duration::from_std(after).expect("backoff fits");
        Some((next, error, uncount))
    }
}

/// The state transition for one claimed row's send result.
pub fn outcome_of(claimed: &Claimed, result: Result<Option<String>, SendFailure>) -> Outcome {
    match result {
        Err(SendFailure::NotConfigured | SendFailure::NoSigningKey) => outcome_after(
            claimed.attempts,
            Err(SendFailure::Transient(
                "email delivery not configured".to_owned(),
            )),
        ),
        result => outcome_after(claimed.attempts, result),
    }
}

/// The state transition for a send result on the `attempts`-th claim, shared
/// by the Shop's outboxes (this one and `credits::receipts`).
pub fn outcome_after(attempts: i32, result: Result<Option<String>, SendFailure>) -> Outcome {
    match result {
        Ok(message_id) => Outcome::Sent(message_id),
        Err(SendFailure::NotConfigured | SendFailure::NoSigningKey) => {
            Outcome::Skipped("email delivery not configured".to_string())
        }
        Err(SendFailure::Permanent(e)) => Outcome::Failed(e),
        Err(SendFailure::KeyRefused) => Outcome::KeyRefused,
        Err(SendFailure::Unanswered(e)) if attempts >= MAX_UNANSWERED_ATTEMPTS => {
            Outcome::Failed(e)
        }
        Err(SendFailure::Transient(e) | SendFailure::Unanswered(e)) => Outcome::Retry {
            after: backoff(attempts),
            error: e,
        },
    }
}

const OFF_SALE: &str = "the item is no longer on sale";

/// Why this claim's row is not to be sent now: `Some(None)` when nothing speaks
/// against it, `None` when the claim no longer holds the pending row, which was
/// claimed again after this claim's lease ended, or ended.
/// "On sale" is the watcher's own verdict, so a row dropped for it is enqueued
/// again by the watcher's next transition. It names the claim, not the time
/// left on it: a claim whose lease ran out and that nobody took yet still
/// sends, so the queue stays at-least-once.
pub(super) async fn claim_at_dispatch(
    pool: &PgPool,
    claimed: &Claimed,
) -> sqlx::Result<Option<Option<String>>> {
    sqlx::query_scalar(
        "SELECT CASE WHEN r.status <> 'pending' THEN 'the request is no longer pending' \
                     WHEN NOT w.on_sale THEN $4 END \
         FROM shop.item_notify_outbox o \
         JOIN shop.item_notify_requests r ON r.id = o.request_id \
         LEFT JOIN shop.item_availability_watch w \
             ON w.contract_address = o.contract_address AND w.item_id = o.item_id \
         WHERE o.id = $1 AND o.status = 'pending' AND o.attempts = $2 AND o.next_attempt_at = $3",
    )
    .bind(claimed.id)
    .bind(claimed.attempts)
    .bind(claimed.lease_until)
    .bind(OFF_SALE)
    .fetch_optional(pool)
    .await
}

/// Gives back the attempt of the rows a stopped pass claimed and did not try, which stay due
/// when the claim's lease ends.
async fn uncount(pool: &PgPool, untried: &[Claimed]) -> sqlx::Result<()> {
    let Some(claim) = untried.first() else {
        return Ok(());
    };
    let (ids, attempts): (Vec<i64>, Vec<i32>) =
        untried.iter().map(|row| (row.id, row.attempts)).unzip();
    sqlx::query(
        "UPDATE shop.item_notify_outbox o SET attempts = o.attempts - 1 \
         FROM unnest($1::bigint[], $2::integer[]) AS c(id, attempts) \
         WHERE o.id = c.id AND o.status = 'pending' AND o.attempts = c.attempts \
           AND o.next_attempt_at = $3",
    )
    .bind(ids)
    .bind(attempts)
    .bind(claim.lease_until)
    .execute(pool)
    .await?;
    Ok(())
}

/// Records an outcome on the row while this claim still holds it: a row another
/// pass claimed after this lease ended is left to that claim, and one whose item
/// is back on sale is not skipped for it. A sent row flips its request to
/// `notified` in the same statement, guarded on `status = 'pending'`: a
/// concurrent or duplicate delivery can never re-notify a row. True when this claim's outcome landed.
pub async fn record(
    pool: &PgPool,
    claimed: &Claimed,
    now: NaiveDateTime,
    outcome: &Outcome,
) -> sqlx::Result<bool> {
    let landed = match outcome {
        Outcome::Sent(message_id) => {
            // The outbox row is the statement's subject, so its count is the
            // claim's; the request flips in the data-modifying CTE.
            sqlx::query(
                "WITH o AS ( \
                     UPDATE shop.item_notify_outbox SET status = 'sent', sent_at = $2, provider_message_id = $3, last_error = NULL, updated_at = $2 \
                     WHERE id = $1 AND status = 'pending' AND attempts = $4 AND next_attempt_at = $5 RETURNING id, request_id \
                 ), notified AS ( \
                     UPDATE shop.item_notify_requests r SET status = 'notified', notified_at = $2, updated_at = $2 \
                     FROM o WHERE r.id = o.request_id AND r.status = 'pending' \
                 ) \
                 SELECT id FROM o",
            )
            .bind(claimed.id)
            .bind(now)
            .bind(message_id)
            .bind(claimed.attempts)
            .bind(claimed.lease_until)
            .fetch_optional(pool)
            .await?
            .is_some()
        }
        // Locks the watch row as the watcher does before it enqueues: the item's return is
        // either seen here or finds the row ended and enqueues another.
        Outcome::Skipped(reason) if reason == OFF_SALE => {
            sqlx::query(
                "WITH watch AS ( \
                     SELECT on_sale FROM shop.item_availability_watch \
                     WHERE contract_address = $5 AND item_id = $6 FOR UPDATE \
                 ) \
                 UPDATE shop.item_notify_outbox SET status = 'skipped', last_error = $2, updated_at = $3 \
                 WHERE id = $1 AND status = 'pending' AND attempts = $4 AND next_attempt_at = $7 \
                   AND EXISTS (SELECT FROM watch WHERE NOT on_sale)",
            )
            .bind(claimed.id)
            .bind(reason)
            .bind(now)
            .bind(claimed.attempts)
            .bind(&claimed.contract_address)
            .bind(&claimed.item_id)
            .bind(claimed.lease_until)
            .execute(pool)
            .await?
            .rows_affected()
                == 1
        }
        Outcome::Skipped(reason) | Outcome::Failed(reason) => {
            let state = if matches!(outcome, Outcome::Skipped(_)) {
                "skipped"
            } else {
                "failed"
            };
            sqlx::query("UPDATE shop.item_notify_outbox SET status = $2, last_error = $3, updated_at = $4 WHERE id = $1 AND status = 'pending' AND attempts = $5 AND next_attempt_at = $6")
                .bind(claimed.id)
                .bind(state)
                .bind(reason)
                .bind(now)
                .bind(claimed.attempts)
                .bind(claimed.lease_until)
                .execute(pool)
                .await?
                .rows_affected()
                == 1
        }
        Outcome::Retry { .. } | Outcome::KeyRefused => {
            let (next, error, uncount) = outcome.pending(now).expect("the row stays pending");
            sqlx::query("UPDATE shop.item_notify_outbox SET next_attempt_at = $2, last_error = $3, updated_at = $4, attempts = attempts - $7 WHERE id = $1 AND status = 'pending' AND attempts = $5 AND next_attempt_at = $6")
                .bind(claimed.id)
                .bind(next)
                .bind(error)
                .bind(now)
                .bind(claimed.attempts)
                .bind(claimed.lease_until)
                .bind(uncount)
                .execute(pool)
                .await?
                .rows_affected()
                == 1
        }
    };
    Ok(landed)
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct PassSummary {
    pub claimed: usize,
    pub sent: usize,
    pub skipped: usize,
    pub failed: usize,
    pub retried: usize,
    /// Rows left `pending`: claimed again elsewhere before their send or their
    /// outcome, or whose item came back on sale before its skip.
    pub lost: usize,
    /// The provider refused the key: the pass stopped there. The refused row is
    /// due again after [`HOLD`], the others when their lease ends.
    pub key_refused: bool,
}

impl PassSummary {
    /// Counts an outcome that landed.
    pub(crate) fn count(&mut self, outcome: &Outcome) {
        match outcome {
            Outcome::Sent(_) => self.sent += 1,
            Outcome::Skipped(_) => self.skipped += 1,
            Outcome::Failed(_) => self.failed += 1,
            Outcome::Retry { .. } => self.retried += 1,
            Outcome::KeyRefused => {}
        }
    }

    /// Whether the provider took nothing of what this pass tried to send.
    pub(crate) fn provider_down(&self) -> bool {
        self.retried > 0 && self.sent + self.failed == 0
    }
}

/// Only a capable sender or an explicit fleet skip policy can claim an alert.
#[derive(Clone, Copy)]
pub(super) enum DeliveryPolicy {
    Send,
    Skip,
}

impl DeliveryPolicy {
    pub(super) fn for_replica(
        mailer: &dyn AvailabilityMailer,
        skip_delivery: bool,
    ) -> Option<Self> {
        if skip_delivery {
            Some(Self::Skip)
        } else if mailer.is_configured() {
            Some(Self::Send)
        } else {
            None
        }
    }
}

/// Run the default delivery policy. A replica without mail credentials leaves all attempts pending.
pub async fn run_pass(
    pool: &PgPool,
    mailer: &dyn AvailabilityMailer,
    shop_base_url: &str,
) -> anyhow::Result<PassSummary> {
    match DeliveryPolicy::for_replica(mailer, false) {
        Some(policy) => run_eligible_pass(pool, mailer, shop_base_url, policy).await,
        None => Ok(PassSummary::default()),
    }
}

/// Recheck each claim before sending and record the outcome against its original attempt.
pub(super) async fn run_eligible_pass(
    pool: &PgPool,
    mailer: &dyn AvailabilityMailer,
    shop_base_url: &str,
    policy: DeliveryPolicy,
) -> anyhow::Result<PassSummary> {
    let claimed = claim(pool, now_utc(), BATCH).await?;
    let mut summary = PassSummary {
        claimed: claimed.len(),
        ..Default::default()
    };
    for (tried, row) in claimed.iter().enumerate() {
        let outcome = if !row.request_pending {
            Outcome::Skipped("the request is no longer pending".to_string())
        } else if matches!(policy, DeliveryPolicy::Skip) {
            Outcome::Skipped("availability email disabled by fleet policy".to_owned())
        } else {
            match claim_at_dispatch(pool, row).await? {
                None => {
                    summary.lost += 1;
                    tracing::info!(
                        outbox_id = row.id,
                        "availability alert claimed again elsewhere; left to that claim"
                    );
                    continue;
                }
                Some(Some(reason)) => Outcome::Skipped(reason),
                Some(None) => {
                    let url = item_url(shop_base_url, &row.contract_address, &row.item_id);
                    let opt_out =
                        unsubscribe_url(shop_base_url, &row.contract_address, &row.item_id);
                    let result = mailer
                        .send_item_available(
                            &row.email,
                            row.item_name.as_deref(),
                            &url,
                            &opt_out,
                            row.id,
                        )
                        .await;
                    outcome_of(row, result)
                }
            }
        };
        // One bucket per row: an outcome that did not land is `lost`.
        let landed = record(pool, row, now_utc(), &outcome).await?;
        if outcome == Outcome::KeyRefused {
            summary.key_refused = true;
            uncount(pool, &claimed[tried + 1..]).await?;
        }
        if landed {
            summary.count(&outcome);
        } else {
            summary.lost += 1;
            tracing::info!(
                outbox_id = row.id,
                "availability alert claimed again elsewhere or its item back on sale before its outcome; left pending"
            );
        }
        if summary.key_refused {
            break;
        }
        if landed && let Outcome::Failed(e) = &outcome {
            // The recipient is PII: the row id and the item identify the failure.
            tracing::warn!(outbox_id = row.id, contract = %row.contract_address, item_id = %row.item_id, error = %e, "availability alert failed");
        }
    }
    Ok(summary)
}

async fn watch_batch(pool: &PgPool) -> sqlx::Result<Vec<(String, String)>> {
    if !sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT FROM shop.item_notify_requests WHERE status='pending')",
    )
    .fetch_one(pool)
    .await?
    {
        return Ok(Vec::new());
    }
    let mut sweep = crate::worker_progress::Sweep::begin(pool, "item_availability", 0).await?;
    let mut items: Vec<(String, String)> = Vec::new();
    for _ in 0..2 {
        if sweep.key_position == sweep.key_ceiling {
            sweep.key_position = vec![String::new(), String::new()];
            sweep.ceiling = sqlx::query_scalar("SELECT COALESCE(max(id), 0) FROM shop.item_notify_requests WHERE status = 'pending'")
                .fetch_one(&mut *sweep.tx).await?;
            let upper: Option<(String, String)> = sqlx::query_as("SELECT contract_address, item_id FROM shop.item_notify_requests WHERE status = 'pending' AND id <= $1 ORDER BY contract_address DESC, item_id DESC LIMIT 1")
                .bind(sweep.ceiling).fetch_optional(&mut *sweep.tx).await?;
            let (contract, item) = upper.unwrap_or_default();
            sweep.key_ceiling = vec![contract, item];
        }
        items = sqlx::query_as("SELECT DISTINCT contract_address, item_id FROM shop.item_notify_requests WHERE status = 'pending' AND id <= $6 AND (contract_address, item_id) > ($1, $2) AND (contract_address, item_id) <= ($3, $4) ORDER BY contract_address, item_id LIMIT $5")
            .bind(&sweep.key_position[0]).bind(&sweep.key_position[1])
            .bind(&sweep.key_ceiling[0]).bind(&sweep.key_ceiling[1]).bind(WATCH_ITEMS_PER_PASS).bind(sweep.ceiling)
            .fetch_all(&mut *sweep.tx).await?;
        if let Some((contract, item)) = items.last() {
            sweep.key_position = vec![contract.clone(), item.clone()];
            break;
        }
        sweep.key_position = sweep.key_ceiling.clone();
    }
    sweep.commit().await?;
    Ok(items)
}
