// from: shop-server@dc1a8be96:src/logic/notify/consumer.ts (notifyItemAvailable, buildItemUrl, buildUnsubscribeUrl, the page size), src/ports/email/component.ts (escapeHtml, renderItemAvailableEmail, sendItemAvailable), src/logic/notify/on-sale.ts (the on-sale signal)
//! The notification dispatcher runs the waitlist's trigger and sender.
//! The transactional outbox keeps the two handlers independent.
//!
//! - [`watch_pass`] asks the catalogue which pending items their creator
//!   sells ([`Sales`]) and records the result in
//!   `shop.item_availability_watch`. The first observation establishes a
//!   baseline. A later transition to available enqueues one outbox row per
//!   subscriber, with its inbox notice, in the same transaction. An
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
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use chrono::NaiveDateTime;
use futures::future::BoxFuture;
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

use crate::email::{self, BODY, CONTENT_WIDTH, FONT, HEADING};
use crate::market::{MarketplaceState, moderation};
use crate::shared::identity::Address;
use crate::shared::notifications::{
    KEY_REFUSED, MAX_UNANSWERED_ATTEMPTS, NewNotification, SendFailure, insert_in_app_notifications,
};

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
/// The fan-out's bound on notices per insert.
const NOTICES_PER_STATEMENT: usize = 500;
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

/// The inbox type of the notice: the event upstream's waitlist listens to.
pub const KIND: &str = "item_published";

/// An item its creator sells now, as its notice shows it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ItemOnSale {
    pub name: String,
    pub image: String,
    pub rarity: String,
    pub network: String,
}

/// Those of the asked (contract, item ID) keys their creator sells now (the
/// catalogue's rule; a fake in tests). A failed look decides nothing.
pub type Sales<'a> = &'a (
        dyn Fn(
    Vec<(String, String)>,
) -> BoxFuture<'static, anyhow::Result<HashMap<(String, String), ItemOnSale>>>
            + Send
            + Sync
    );

/// The catalogue as [`Sales`]: what the item page sells, a creator's v3
/// order included.
pub async fn catalogue_sales(
    state: Arc<MarketplaceState>,
    keys: Vec<(String, String)>,
) -> anyhow::Result<HashMap<(String, String), ItemOnSale>> {
    let ids = keys.iter().map(|(c, i)| format!("{c}-{i}")).collect();
    let items = crate::market::catalog::items_sold_by_creator(&state, ids)
        .await
        .map_err(|refused| {
            anyhow::anyhow!(
                "the shop catalogue cannot tell what is on sale yet ({})",
                refused.status()
            )
        })?;
    Ok(items
        .into_iter()
        .map(|item| {
            (
                (item.contract_address, item.item_id),
                ItemOnSale {
                    name: item.name,
                    image: item.thumbnail,
                    rarity: item.rarity,
                    network: item.network.wire().to_string(),
                },
            )
        })
        .collect())
}

/// Where an alert's links and pictures point.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Links {
    /// `SHOP_BASE_URL`.
    pub shop_url: String,
    /// The email images' base, no trailing slash.
    pub assets_url: String,
    /// The account's notification preferences.
    pub preferences_url: String,
}

/// One alert to send.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Alert {
    pub item_name: Option<String>,
    pub image: Option<String>,
    pub item_url: String,
    pub outbox_id: i64,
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

    /// Sends the "your item is available" email; the provider's message id when it gives one.
    async fn send_item_available(
        &self,
        to: &str,
        alert: &Alert,
        links: &Links,
    ) -> Result<Option<String>, SendFailure> {
        let email = render_item_available_email(alert, links);
        self.send_html(
            to,
            &email.subject,
            &email.html,
            &email.text,
            &json!({ "shop_notify_outbox_id": alert.outbox_id.to_string() }),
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

pub const ITEM_AVAILABLE_SUBJECT: &str = "An item you asked about is now available";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RenderedEmail {
    pub subject: String,
    pub html: String,
    pub text: String,
}

const PICTURE: u32 = 240;
/// Behind a picture still loading, blocked or with transparency.
const PICTURE_FALLBACK: &str = "#ECEBED";

/// The "your item is available" email, in the Shop's email frame: web2 copy
/// only (no wallets, chains or MANA), the item's picture when it has one, one
/// call to action deep-linking the item, every interpolated value
/// HTML-escaped; the subject is fixed text (the item name is the creator's)
/// and the text is plain. The alert is sent once, so it has nothing to
/// unsubscribe from.
pub fn render_item_available_email(alert: &Alert, links: &Links) -> RenderedEmail {
    let name = alert
        .item_name
        .as_deref()
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .unwrap_or(GENERIC_ITEM_NAME);
    let subject = ITEM_AVAILABLE_SUBJECT.to_string();
    let note = "You asked for this email on the item's page. We only send it once.";
    let text = format!(
        "{name} is now available in the Decentraland Shop.\n\n\
         You asked us to tell you. It could sell out, so take a look while it's there.\n\n\
         View item: {url}\n\n\
         {note}\n\
         Manage your notifications: {preferences}",
        url = alert.item_url,
        preferences = links.preferences_url,
    );
    let safe_name = escape_html(name);
    let picture = alert
        .image
        .as_deref()
        .filter(|image| image.starts_with("https://"))
        .map(|image| {
            let (src, href) = (escape_html(image), escape_html(&alert.item_url));
            format!(
                r#"<tr><td align="center" style="padding:24px 0 0 0;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:separate;">
<tr><td width="{PICTURE}" height="{PICTURE}" align="center" valign="middle" bgcolor="{PICTURE_FALLBACK}" style="width:{PICTURE}px;height:{PICTURE}px;background-color:{PICTURE_FALLBACK};border-radius:12px;">
<a href="{href}" target="_blank" style="text-decoration:none;"><img src="{src}" width="{PICTURE}" height="{PICTURE}" alt="{safe_name}" style="display:block;width:{PICTURE}px;height:{PICTURE}px;border:0;border-radius:12px;" /></a>
</td></tr>
</table>
</td></tr>

"#
            )
        })
        .unwrap_or_default();
    let content = format!(
        r#"<tr><td align="center" width="{CONTENT_WIDTH}" style="padding:24px 0 0 0;font-family:{FONT};font-size:20px;line-height:24px;font-weight:700;color:{HEADING};">
{safe_name} is now available
</td></tr>

{picture}<tr><td align="center" style="padding:24px 0 0 0;font-family:{FONT};font-size:14px;line-height:24px;font-weight:400;color:{BODY};">
You asked us to tell you. It could sell out, so take a look while it's there.
</td></tr>

"#
    );
    let html = email::frame(&email::Frame {
        title: &subject,
        preheader: &format!("{name} is in the Decentraland Shop."),
        assets_url: &links.assets_url,
        content: &content,
        button: ("view item", &alert.item_url),
        note,
        footer: ("Manage your notifications", &links.preferences_url),
        narrows: true,
    });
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

/// The wait after the `attempts`-th failure: 30 s, 60 s, 120 s ... capped at an hour.
pub fn backoff(attempts: i32) -> Duration {
    let factor = 1u32 << u32::try_from(attempts.clamp(1, 16).saturating_sub(1)).unwrap_or(0);
    BACKOFF_BASE.saturating_mul(factor).min(BACKOFF_MAX)
}

/// Enqueues one delivery per pending subscriber of the item, each with its
/// inbox notice (the `pending_once` unique makes a duplicate trigger a no-op
/// for both), in the caller's transaction, so both commit with the signal.
/// The inbox keeps each wallet's own preferences. A flagged item
/// (`moderation`) is announced to nobody. Returns the rows enqueued.
pub async fn enqueue_on(
    conn: &mut sqlx::PgConnection,
    item: &OnSaleItem,
    sale: &ItemOnSale,
    shop_base_url: &str,
    trigger: &str,
) -> sqlx::Result<u64> {
    let queued: Vec<(i64, String)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "WITH queued AS ( \
             INSERT INTO shop.item_notify_outbox (request_id, contract_address, item_id, item_name, trigger) \
             SELECT r.id, r.contract_address, r.item_id, $3, $4 \
             FROM shop.item_notify_requests r \
             WHERE r.contract_address = $1 AND r.item_id = $2 AND r.status = 'pending' AND NOT {flagged} \
             ON CONFLICT (request_id) WHERE status = 'pending' DO NOTHING \
             RETURNING id, request_id \
         ) \
         SELECT q.id, r.address::text FROM queued q JOIN shop.item_notify_requests r ON r.id = q.request_id \
         ORDER BY q.id",
        flagged = moderation::item_flagged_sql("$1", "$2"),
    )))
    .bind(&item.contract_address)
    .bind(&item.item_id)
    .bind(&item.item_name)
    .bind(trigger)
    .fetch_all(&mut *conn)
    .await?;
    let metadata = notice_metadata(item, sale, shop_base_url);
    let now = now_utc();
    for page in queued.chunks(NOTICES_PER_STATEMENT) {
        let batch: Vec<NewNotification> = page
            .iter()
            .filter_map(|(outbox_id, address)| {
                Some(NewNotification {
                    id: Uuid::new_v5(
                        &Uuid::NAMESPACE_OID,
                        format!("item-available:{outbox_id}").as_bytes(),
                    ),
                    address: Address::parse(address).ok()?,
                    kind: KIND.into(),
                    metadata: metadata.clone(),
                    occurred_at: now,
                })
            })
            .collect();
        insert_in_app_notifications(&mut *conn, &batch).await?;
    }
    Ok(crate::shared::casts::len_u64(queued.len()))
}

/// The notice in the shape the Shop's other notices store.
fn notice_metadata(item: &OnSaleItem, sale: &ItemOnSale, shop_base_url: &str) -> serde_json::Value {
    let name = item
        .item_name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty());
    let mut metadata = json!({
        "title": "Now available",
        "description": format!("{} is now available in the Shop.", name.unwrap_or(GENERIC_ITEM_NAME)),
        "link": item_url(shop_base_url, &item.contract_address, &item.item_id),
        "contractAddress": item.contract_address,
        "itemId": item.item_id,
    });
    for (key, value) in [
        ("nftName", name.unwrap_or_default()),
        ("image", &sale.image),
        ("rarity", &sale.rarity),
        ("network", &sale.network),
    ] {
        if !value.is_empty() {
            metadata[key] = json!(value);
        }
    }
    metadata
}

/// Queue an item's waitlist for the dispatcher. Repeated calls for a pending
/// item are idempotent.
pub async fn item_on_sale(
    pool: &PgPool,
    item: &OnSaleItem,
    shop_base_url: &str,
    trigger: &str,
) -> sqlx::Result<u64> {
    let mut tx = pool.begin().await?;
    let sale = ItemOnSale::default();
    let enqueued = enqueue_on(&mut tx, item, &sale, shop_base_url, trigger).await?;
    tx.commit().await?;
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

/// One item of the page the catalogue knows, before this pass's verdict.
#[derive(sqlx::FromRow)]
struct Known {
    contract: String,
    /// The waitlist's spelling of the item ID, which keys the watch.
    id: String,
    /// The catalogue's: canonical decimal.
    item_id: String,
    name: String,
    /// The last recorded observation.
    on_sale: Option<bool>,
}

/// The page's items the catalogue holds, with their last observation. Both the
/// watch and the waitlist key are (contract, item), so preserve one catalogue
/// row per key even when a contract appears on more than one network. Missing
/// items have no verdict.
async fn known(pool: &PgPool, keys: Vec<(String, String)>) -> sqlx::Result<Vec<Known>> {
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
        "SELECT k.contract, k.id, i.item_id, i.name, w.on_sale
         FROM unnest($1::text[], $2::text[]) AS k(contract, id)
         CROSS JOIN LATERAL (
             SELECT item_id::text AS item_id, name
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
/// (bounded): ask once which of them their creator sells, record each change
/// and, on a false -> true transition, enqueue the waitlist in the same
/// transaction. Only a change needs a write transaction, and it is recorded
/// only over the observation it was decided against. What is recorded is what
/// the creator sells, flagged (`moderation`) or not, so clearing a flag is no
/// transition.
pub async fn watch_pass(
    pool: &PgPool,
    sales: Sales<'_>,
    shop_base_url: &str,
) -> anyhow::Result<WatchSummary> {
    let items = watch_batch(pool).await?;
    let mut summary = WatchSummary {
        items: items.len(),
        ..Default::default()
    };
    let observed = known(pool, items).await?;
    summary.observed = observed.len();
    if observed.is_empty() {
        return Ok(summary);
    }
    let keys = observed
        .iter()
        .map(|k| (k.contract.clone(), k.item_id.clone()))
        .collect();
    let on_sale_now = moderation::own(sales(keys)).await?;
    for Known {
        contract,
        id: item_id,
        item_id: canonical,
        name,
        on_sale: decided_against,
    } in observed
    {
        let sale = on_sale_now.get(&(contract.clone(), canonical));
        let on_sale = sale.is_some();
        if decided_against == Some(on_sale) {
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
        if previous != decided_against {
            // Another pass observed the item meanwhile: the next one decides.
            tx.rollback().await?;
            continue;
        }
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
        if let (Some(false), Some(sale)) = (previous, sale) {
            let item = OnSaleItem {
                contract_address: contract.clone(),
                item_id: item_id.clone(),
                item_name: Some(name),
            };
            let trigger = format!("catalogue:{}", now.format("%Y-%m-%dT%H:%M:%SZ"));
            let enqueued = enqueue_on(&mut tx, &item, sale, shop_base_url, &trigger).await?;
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
    /// The catalogue's picture of the item now.
    pub image: Option<String>,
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
         RETURNING o.id, o.request_id, o.attempts, o.next_attempt_at, o.contract_address, o.item_id, o.item_name, \
             (SELECT i.image FROM shop.items i WHERE i.contract_address = o.contract_address \
                AND i.item_id = CASE WHEN o.item_id ~ '^[0-9]{1,78}$' THEN o.item_id::numeric END LIMIT 1), \
             r.email, r.status",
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
                image,
                email,
                status,
            )| {
                Claimed {
                    id,
                    request_id,
                    attempts,
                    lease_until,
                    contract_address,
                    image: image.map(|i| crate::market::catalog::fix_thumbnail(&i, &item_id)),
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
/// claimed again after this claim's lease ended, or ended. A flagged item's row
/// (`moderation`) ends without a send.
/// "On sale" is the watcher's own verdict, so a row dropped for it is enqueued
/// again by the watcher's next transition. It names the claim, not the time
/// left on it: a claim whose lease ran out and that nobody took yet still
/// sends, so the queue stays at-least-once.
pub(super) async fn claim_at_dispatch(
    pool: &PgPool,
    claimed: &Claimed,
) -> sqlx::Result<Option<Option<String>>> {
    sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT CASE WHEN r.status <> 'pending' THEN 'the request is no longer pending' \
                     WHEN {flagged} THEN 'the item is not available' \
                     WHEN NOT w.on_sale THEN $4 END \
         FROM shop.item_notify_outbox o \
         JOIN shop.item_notify_requests r ON r.id = o.request_id \
         LEFT JOIN shop.item_availability_watch w \
             ON w.contract_address = o.contract_address AND w.item_id = o.item_id \
         WHERE o.id = $1 AND o.status = 'pending' AND o.attempts = $2 AND o.next_attempt_at = $3",
        flagged = moderation::item_flagged_sql("o.contract_address", "o.item_id"),
    )))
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
    links: &Links,
) -> anyhow::Result<PassSummary> {
    match DeliveryPolicy::for_replica(mailer, false) {
        Some(policy) => run_eligible_pass(pool, mailer, links, policy).await,
        None => Ok(PassSummary::default()),
    }
}

/// Recheck each claim before sending and record the outcome against its original attempt.
pub(super) async fn run_eligible_pass(
    pool: &PgPool,
    mailer: &dyn AvailabilityMailer,
    links: &Links,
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
                    let alert = Alert {
                        item_name: row.item_name.clone(),
                        image: row.image.clone(),
                        item_url: item_url(&links.shop_url, &row.contract_address, &row.item_id),
                        outbox_id: row.id,
                    };
                    let result = mailer.send_item_available(&row.email, &alert, links).await;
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
