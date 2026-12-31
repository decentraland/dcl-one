//! The waitlist over the scratch database (shop-server@dc1a8be96
//! test/unit/controllers/handlers/{create,get,delete}-notify-request.spec.ts,
//! notify-on-sale-handler.spec.ts, test/unit/logic/notify/consumer.spec.ts,
//! test/unit/ports/email.spec.ts re-expressed through the router, the outbox
//! and a recording mailer), plus the crash and idempotency cases the local
//! outbox adds.

#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_possible_wrap,
    clippy::cast_precision_loss,
    reason = "test fixtures use small literal values"
)]

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use axum::Router;
use axum::http::{HeaderMap, StatusCode};
use parking_lot::Mutex;
use serde_json::json;
use sqlx::PgPool;

use super::delivery::*;
use super::*;
use crate::outfits::testkit::{scratch_wallet, send, signed_headers, signed_headers_with};
use crate::shared::notifications::SendFailure;

const BASE: &str = "https://decentraland.org/shop/";

type Sent = (String, Alert);

fn links() -> Links {
    Links {
        shop_url: BASE.into(),
        assets_url: "https://node.test/notifications/assets/email".into(),
        preferences_url: "https://decentraland.org/account".into(),
        item_images: None,
    }
}

/// The catalogue of these tests: the store's own rule over `shop.items`.
async fn watch_pass(pool: &PgPool) -> anyhow::Result<WatchSummary> {
    let from = pool.clone();
    let sales = move |keys: Vec<(String, String)>| -> BoxFuture<'static, _> {
        let pool = from.clone();
        Box::pin(async move {
            let (contracts, ids): (Vec<_>, Vec<_>) = keys.into_iter().unzip();
            let rows: Vec<(String, String, String)> = sqlx::query_as(
                "SELECT i.contract_address::text, i.item_id::text, i.name FROM shop.items i \
                 JOIN unnest($1::text[], $2::text[]) k(c, id) ON k.c = i.contract_address AND k.id::numeric = i.item_id \
                 WHERE i.available > 0 AND i.search_is_store_minter AND i.search_is_collection_approved",
            )
            .bind(contracts)
            .bind(ids)
            .fetch_all(&pool)
            .await?;
            Ok(rows
                .into_iter()
                .map(|(contract, id, name)| {
                    let sale = ItemOnSale {
                        name,
                        image: "https://node.test/hat.png".into(),
                        rarity: "epic".into(),
                        network: "MATIC".into(),
                    };
                    ((contract, id), sale)
                })
                .collect())
        })
    };
    super::delivery::watch_pass(pool, &sales, BASE).await
}

/// The inbox notices of an item, as (wallet, metadata).
async fn notices(pool: &PgPool, contract: &str) -> Vec<(String, serde_json::Value)> {
    sqlx::query_as("SELECT address::text, metadata FROM social.notifications WHERE type = $1 AND metadata->>'contractAddress' = $2 ORDER BY created_at, id")
        .bind(KIND)
        .bind(contract)
        .fetch_all(pool)
        .await
        .unwrap()
}

#[derive(Default)]
struct Recorder {
    configured: bool,
    sent: Mutex<Vec<Sent>>,
    fail_next: Mutex<Vec<SendFailure>>,
    calls: AtomicUsize,
}

#[async_trait::async_trait]
impl AvailabilityMailer for Recorder {
    fn is_configured(&self) -> bool {
        self.configured
    }
    async fn send_html(
        &self,
        _: &str,
        _: &str,
        _: &str,
        _: &str,
        _: &serde_json::Value,
    ) -> Result<Option<String>, SendFailure> {
        unreachable!("the recorder overrides send_item_available")
    }
    async fn send_item_available(
        &self,
        to: &str,
        alert: &Alert,
        _: &Links,
    ) -> Result<Option<String>, SendFailure> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        if let Some(f) = self.fail_next.lock().pop() {
            return Err(f);
        }
        self.sent.lock().push((to.to_string(), alert.clone()));
        Ok(Some(format!("msg-{}", alert.outbox_id)))
    }
}

#[test]
fn email_format_and_body_schema_follow_ajv() {
    for ok in [
        "a@b.co",
        "first.last+tag@example.org",
        "x@sub.domain.museum",
    ] {
        assert!(is_email(ok), "{ok}");
    }
    for bad in [
        "",
        "plain",
        "@no-local.com",
        "no-domain@",
        "a b@c.d",
        "a@nodot",
        "a@-bad.com",
        "a@b..c",
        ".a@b.co",
        &format!("{}@b.co", "x".repeat(65)),
    ] {
        assert!(!is_email(bad), "{bad:?}");
    }
    let req = CreateNotifyRequest {
        contract_address: "0xABCDEF0000000000000000000000000000000001".into(),
        item_id: "7".into(),
        chain_id: 137,
        email: "a@b.co".into(),
    };
    assert!(validate_create(&req).is_ok());
    assert!(
        validate_create(&CreateNotifyRequest {
            contract_address: "0x12".into(),
            ..req.clone()
        })
        .is_err()
    );
    assert!(
        validate_create(&CreateNotifyRequest {
            item_id: String::new(),
            ..req.clone()
        })
        .is_err()
    );
    assert!(
        validate_create(&CreateNotifyRequest {
            item_id: "9".repeat(79),
            ..req.clone()
        })
        .is_err()
    );
    assert!(
        validate_create(&CreateNotifyRequest {
            chain_id: 0,
            ..req.clone()
        })
        .is_err()
    );
    assert!(
        validate_create(&CreateNotifyRequest {
            email: "nope".into(),
            ..req.clone()
        })
        .is_err()
    );
    let extra: Result<CreateNotifyRequest, _> = serde_json::from_str(
        r#"{"contractAddress":"0xabcdef0000000000000000000000000000000001","itemId":"1","chainId":137,"email":"a@b.co","address":"0x1"}"#,
    );
    assert!(
        extra.is_err(),
        "additionalProperties: false (the address is never taken from the body)"
    );
}

#[test]
fn the_email_is_web2_copy_with_every_value_escaped() {
    let alert = Alert {
        item_name: Some("<b>Hat</b> & \"cap\"".into()),
        image: Some("https://x.test/hat.png?a=1&b=2".into()),
        item_url: "https://x.test/item/0xa/1?a=1&b=2".into(),
        outbox_id: 1,
    };
    let e = render_item_available_email(&alert, &links());
    assert_eq!(
        e.subject, "An item you asked about is now available",
        "the creator's item name never reaches the subject"
    );
    assert!(
        e.text
            .contains("View item: https://x.test/item/0xa/1?a=1&b=2")
    );
    assert!(
        e.html
            .contains("&lt;b&gt;Hat&lt;/b&gt; &amp; &quot;cap&quot; is now available")
    );
    for link in [
        r#"href="https://x.test/item/0xa/1?a=1&amp;b=2""#,
        r#"src="https://x.test/hat.png?a=1&amp;b=2""#,
        r#"src="https://node.test/notifications/assets/email/logo.png""#,
        r#"href="https://decentraland.org/account""#,
    ] {
        assert!(e.html.contains(link), "{link}");
    }
    assert!(!e.html.contains("<b>Hat</b>"));
    assert!(e.html.contains("</style>\n</head>"), "fits a phone");
    for banned in ["MANA", "wallet", "chain", "Unsubscribe", "/unsubscribe"] {
        assert!(
            !e.html.contains(banned) && !e.text.contains(banned),
            "{banned} is not in the copy"
        );
    }
    // Without a name or a picture a mail client can load.
    let plain = render_item_available_email(
        &Alert {
            item_name: Some("  ".into()),
            image: Some("/lambdas/hat.png".into()),
            ..alert
        },
        &links(),
    );
    assert!(plain.html.contains("An item you wanted is now available"));
    assert!(!plain.html.contains("hat.png"));

    assert_eq!(
        item_url(BASE, "0xa", "1"),
        "https://decentraland.org/shop/item/0xa/1"
    );
    assert_eq!(backoff(1), std::time::Duration::from_secs(30));
    assert_eq!(backoff(3), std::time::Duration::from_secs(120));
    assert_eq!(backoff(9), std::time::Duration::from_secs(3600));
}

struct Rig {
    pool: PgPool,
    app: Router,
    mailer: Arc<Recorder>,
    buyer: crate::outfits::testkit::Wallet,
    _serial: tokio::sync::MutexGuard<'static, ()>,
}

/// The delivery and watcher passes claim every due row in the scratch
/// database, so tests that run them must not see each other's rows.
static PASSES: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn rig(configured: bool) -> Option<Rig> {
    let pool = crate::db::scratch::pool(4).await?;
    let serial = PASSES.lock().await;
    let mailer = Arc::new(Recorder {
        configured,
        ..Default::default()
    });
    let state = Arc::new(State::new(
        pool.clone(),
        mailer.clone(),
        crate::market::tests::support::state_without_db(),
        Settings {
            links: links(),
            writes_enabled: true,
            ..Default::default()
        },
        None,
    ));
    let app = Router::new().nest("/shop-api", shop_router(state));
    Some(Rig {
        pool,
        app,
        mailer,
        buyer: scratch_wallet(),
        _serial: serial,
    })
}

fn contract() -> String {
    format!("0x{:040x}", rand_u128())
}

fn rand_u128() -> u128 {
    uuid::Uuid::new_v4().as_u128() & ((1u128 << 120) - 1)
}

async fn subscribe(
    r: &Rig,
    wallet: &crate::outfits::testkit::Wallet,
    contract: &str,
    item: &str,
    email: &str,
) -> StatusCode {
    let h = signed_headers(wallet, "post", "/shop-api/v1/notify-requests").await;
    let (status, _, v) = send(
        &r.app,
        "POST",
        "/shop-api/v1/notify-requests",
        h,
        Some(
            json!({ "contractAddress": contract, "itemId": item, "chainId": 137, "email": email }),
        ),
    )
    .await;
    assert!(status == StatusCode::CREATED, "{status} {v}");
    status
}

async fn outbox_rows(pool: &PgPool, contract: &str) -> Vec<(String, i32)> {
    sqlx::query_as("SELECT status, attempts FROM shop.item_notify_outbox WHERE contract_address = $1 ORDER BY id").bind(contract).fetch_all(pool).await.unwrap()
}

#[tokio::test]
async fn one_email_holds_a_bounded_number_of_pending_requests() {
    let Some(r) = rig(true).await else { return };
    let c = contract();
    let mailbox = format!("cap-{}", uuid::Uuid::new_v4().simple());
    let email = format!("{mailbox}@example.com");
    let first = scratch_wallet();
    assert_eq!(
        post_notify(&r, &first, &c, "0".into(), &email).await,
        StatusCode::CREATED
    );
    // Concurrent requests from fresh wallets, each with its own +tag alias.
    let wallets: Vec<_> = (0..super::MAX_PENDING_PER_EMAIL + 4)
        .map(|_| scratch_wallet())
        .collect();
    let statuses = futures::future::join_all(wallets.iter().enumerate().map(|(i, w)| {
        let (r, c, email) = (&r, &c, format!("{mailbox}+{i}@Example.com"));
        async move { post_notify(r, w, c, (i + 1).to_string(), &email).await }
    }))
    .await;
    let created = statuses
        .iter()
        .filter(|s| **s == StatusCode::CREATED)
        .count() as i64;
    assert_eq!(
        created,
        super::MAX_PENDING_PER_EMAIL - 1,
        "aliases and races share one mailbox cap: {statuses:?}"
    );
    assert!(
        statuses
            .iter()
            .all(|s| *s == StatusCode::CREATED || *s == StatusCode::TOO_MANY_REQUESTS)
    );
    assert_eq!(
        post_notify(&r, &first, &c, "0".into(), &email).await,
        StatusCode::CREATED,
        "re-subscribing an existing row is not a new request"
    );
    sqlx::query("DELETE FROM shop.item_notify_requests WHERE email ILIKE $1")
        .bind(format!("{mailbox}%"))
        .execute(&r.pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn one_wallet_holds_a_bounded_number_of_pending_requests() {
    let Some(r) = rig(true).await else { return };
    let c = contract();
    let wallet = scratch_wallet();
    for i in 0..super::MAX_PENDING_PER_WALLET {
        let email = format!("w{i}-{}@example.com", uuid::Uuid::new_v4().simple());
        assert_eq!(
            post_notify(&r, &wallet, &c, i.to_string(), &email).await,
            StatusCode::CREATED
        );
    }
    assert_eq!(
        post_notify(&r, &wallet, &c, "x".into(), "another@example.com").await,
        StatusCode::TOO_MANY_REQUESTS
    );
    sqlx::query("DELETE FROM shop.item_notify_requests WHERE address = $1")
        .bind(wallet.address.to_ascii_lowercase())
        .execute(&r.pool)
        .await
        .unwrap();
}

async fn post_notify(
    r: &Rig,
    wallet: &crate::outfits::testkit::Wallet,
    c: &str,
    item: String,
    email: &str,
) -> StatusCode {
    let h = signed_headers(wallet, "post", "/shop-api/v1/notify-requests").await;
    send(
        &r.app,
        "POST",
        "/shop-api/v1/notify-requests",
        h,
        Some(json!({ "contractAddress": c, "itemId": item, "chainId": 137, "email": email })),
    )
    .await
    .0
}

#[tokio::test]
async fn the_signer_owns_the_subscription_and_the_wire_is_upstreams() {
    let Some(r) = rig(true).await else { return };
    let c = contract();
    let path = format!(
        "/shop-api/v1/notify-requests?contractAddress={}&itemId=7",
        c.to_uppercase()
    );

    let (status, _, v) = send(
        &r.app,
        "POST",
        "/shop-api/v1/notify-requests",
        HeaderMap::new(),
        Some(json!({})),
    )
    .await;
    assert_eq!(
        (status, v),
        (
            StatusCode::UNAUTHORIZED,
            json!({ "error": "unauthorized", "message": "This endpoint requires a signed-fetch request (ADR-44)." })
        )
    );
    let h = signed_headers_with(
        &r.buyer,
        "post",
        "/shop-api/v1/notify-requests",
        r#"{"signer":"decentraland-kernel-scene"}"#,
    )
    .await;
    let (status, _, v) = send(
        &r.app,
        "POST",
        "/shop-api/v1/notify-requests",
        h,
        Some(json!({ "contractAddress": c, "itemId": "7", "chainId": 137, "email": "a@b.co" })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "a scene-signed chain must not act as the buyer: {v}"
    );
    let h = signed_headers(&r.buyer, "post", "/shop-api/v1/notify-requests").await;
    let (status, _, v) = send(
        &r.app,
        "POST",
        "/shop-api/v1/notify-requests",
        h,
        Some(
            json!({ "contractAddress": c, "itemId": "7", "chainId": 137, "email": "not-an-email" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{v}");

    subscribe(&r, &r.buyer, &c.to_uppercase(), "7", "buyer@example.com").await;
    let h = signed_headers(&r.buyer, "get", "/shop-api/v1/notify-requests").await;
    let (status, _, v) = send(&r.app, "GET", &path, h, None).await;
    assert_eq!(
        (status, v),
        (
            StatusCode::OK,
            json!({ "subscribed": true, "email": "buyer@example.com" })
        )
    );
    let stranger = scratch_wallet();
    let h = signed_headers(&stranger, "get", "/shop-api/v1/notify-requests").await;
    let (_, _, v) = send(&r.app, "GET", &path, h, None).await;
    assert_eq!(
        v,
        json!({ "subscribed": false }),
        "another wallet never sees the email"
    );
    let h = signed_headers(&r.buyer, "get", "/shop-api/v1/notify-requests").await;
    let (status, _, v) = send(
        &r.app,
        "GET",
        "/shop-api/v1/notify-requests?itemId=7",
        h,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{v}");
    let h = signed_headers(&r.buyer, "get", "/shop-api/v1/notify-requests").await;
    let (status, _, _) = send(
        &r.app,
        "GET",
        "/shop-api/v1/notify-requests?contractAddress=0x12&itemId=7",
        h,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // The row is stored lowercase; a re-subscribe updates the email in place (one row).
    subscribe(&r, &r.buyer, &c, "7", "new@example.com").await;
    let rows: Vec<(String, String, String)> = sqlx::query_as("SELECT address, contract_address, email FROM shop.item_notify_requests WHERE contract_address = $1").bind(&c).fetch_all(&r.pool).await.unwrap();
    assert_eq!(
        rows,
        vec![(
            r.buyer.address.clone(),
            c.clone(),
            "new@example.com".to_string()
        )]
    );

    // Opt out: one of the two is ambiguous; one item; then all (idempotent, counts).
    subscribe(&r, &r.buyer, &c, "8", "new@example.com").await;
    let h = signed_headers(&r.buyer, "delete", "/shop-api/v1/notify-requests").await;
    let (status, _, _) = send(
        &r.app,
        "DELETE",
        "/shop-api/v1/notify-requests?contractAddress=0xabc",
        h,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let h = signed_headers(&r.buyer, "delete", "/shop-api/v1/notify-requests").await;
    let (status, _, v) = send(&r.app, "DELETE", &path, h, None).await;
    assert_eq!((status, v), (StatusCode::OK, json!({ "unsubscribed": 1 })));
    let h = signed_headers(&r.buyer, "get", "/shop-api/v1/notify-requests").await;
    let (_, _, v) = send(&r.app, "GET", &path, h, None).await;
    assert_eq!(
        v,
        json!({ "subscribed": false }),
        "an unsubscribed row reads as not subscribed"
    );
    let h = signed_headers(&stranger, "delete", "/shop-api/v1/notify-requests").await;
    let (_, _, v) = send(&r.app, "DELETE", "/shop-api/v1/notify-requests", h, None).await;
    assert_eq!(
        v,
        json!({ "unsubscribed": 0 }),
        "a stranger cancels nothing of the buyer's"
    );
    let h = signed_headers(&r.buyer, "delete", "/shop-api/v1/notify-requests").await;
    let (_, _, v) = send(&r.app, "DELETE", "/shop-api/v1/notify-requests", h, None).await;
    assert_eq!(
        v["unsubscribed"], 1,
        "the remaining item; the already-unsubscribed one stays put"
    );
    let h = signed_headers(&r.buyer, "delete", "/shop-api/v1/notify-requests").await;
    let (_, _, v) = send(&r.app, "DELETE", "/shop-api/v1/notify-requests", h, None).await;
    assert_eq!(v["unsubscribed"], 0);
}

#[tokio::test]
async fn notification_dispatch_sends_a_queued_waitlist_email_before_the_next_poll() {
    let Some(r) = rig(true).await else { return };
    let c = contract();
    subscribe(&r, &r.buyer, &c, "1", "dispatch@example.com").await;
    let state = Arc::new(State::new(
        r.pool.clone(),
        r.mailer.clone(),
        crate::market::tests::support::state_without_db(),
        Settings {
            watch_interval: Duration::from_secs(600),
            delivery_interval: Duration::from_secs(600),
            ..Default::default()
        },
        None,
    ));
    let jobs = Jobs::new()
        .with_wake_pool(r.pool.clone())
        .with_first_pass_now(true);
    state.spawn_jobs(&jobs);
    jobs.start_notification_dispatcher();
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let reports = jobs.report();
            if reports
                .iter()
                .any(|j| j.name == "notification-dispatch" && j.passes >= 2)
                && reports
                    .iter()
                    .any(|j| j.name == "job-wakes" && j.progress.as_deref() == Some("listening"))
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let item = OnSaleItem {
            contract_address: c.clone(),
            item_id: "1".into(),
            item_name: Some("Dispatch Hat".into()),
        };
        assert_eq!(item_on_sale(&r.pool, &item, BASE, "test").await.unwrap(), 1);
        while outbox_rows(&r.pool, &c).await != [("sent".to_owned(), 1)] {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(
            item_on_sale(&r.pool, &item, BASE, "duplicate")
                .await
                .unwrap(),
            0
        );
    })
    .await
    .unwrap();
    assert!(jobs.shutdown(Duration::from_secs(5)).await.is_empty());
    let sent = r.mailer.sent.lock();
    assert_eq!(
        sent.iter()
            .filter(|row| row.0 == "dispatch@example.com")
            .count(),
        1
    );
}

#[tokio::test]
async fn an_on_sale_signal_enqueues_once_and_the_worker_notifies_each_subscriber_exactly_once() {
    let Some(r) = rig(true).await else { return };
    let c = contract();
    let second = scratch_wallet();
    let third = scratch_wallet();
    subscribe(&r, &r.buyer, &c, "1", "one@example.com").await;
    subscribe(&r, &second, &c, "1", "two@example.com").await;
    subscribe(&r, &third, &c, "2", "other-item@example.com").await;
    let item = OnSaleItem {
        contract_address: c.clone(),
        item_id: "1".into(),
        item_name: Some("Neon Hat".into()),
    };

    assert_eq!(
        item_on_sale(&r.pool, &item, BASE, "test").await.unwrap(),
        2,
        "one row per pending subscriber of that item"
    );
    assert_eq!(
        item_on_sale(&r.pool, &item, BASE, "test-again")
            .await
            .unwrap(),
        0,
        "a duplicate trigger enqueues nothing while the rows are pending"
    );

    let summary = run_pass(&r.pool, r.mailer.as_ref(), &links())
        .await
        .unwrap();
    assert_eq!((summary.claimed, summary.sent), (2, 2), "{summary:?}");
    let sent = r.mailer.sent.lock().clone();
    let mut to: Vec<String> = sent.iter().map(|s| s.0.clone()).collect();
    to.sort();
    assert_eq!(
        to,
        vec!["one@example.com".to_string(), "two@example.com".to_string()]
    );
    assert_eq!(sent[0].1.item_name.as_deref(), Some("Neon Hat"));
    assert_eq!(
        sent[0].1.item_url,
        format!("https://decentraland.org/shop/item/{c}/1")
    );
    assert_eq!(
        outbox_rows(&r.pool, &c).await,
        vec![("sent".to_string(), 1), ("sent".to_string(), 1)]
    );
    let statuses: Vec<(String, String)> = sqlx::query_as("SELECT item_id, status FROM shop.item_notify_requests WHERE contract_address = $1 ORDER BY id").bind(&c).fetch_all(&r.pool).await.unwrap();
    assert_eq!(
        statuses,
        vec![
            ("1".into(), "notified".into()),
            ("1".into(), "notified".into()),
            ("2".into(), "pending".into())
        ]
    );
    let msg: Option<String> = sqlx::query_scalar("SELECT provider_message_id FROM shop.item_notify_outbox WHERE contract_address = $1 AND status = 'sent' LIMIT 1").bind(&c).fetch_one(&r.pool).await.unwrap();
    assert!(msg.unwrap().starts_with("msg-"));

    // Notified rows are never re-notified: a second signal finds no pending subscriber; a second pass sends nothing.
    assert_eq!(item_on_sale(&r.pool, &item, BASE, "test").await.unwrap(), 0);
    let summary = run_pass(&r.pool, r.mailer.as_ref(), &links())
        .await
        .unwrap();
    assert_eq!(summary.claimed, 0);
    assert_eq!(r.mailer.calls.load(Ordering::SeqCst), 2);

    // A re-subscribe queues again, and the next signal reaches them once more.
    subscribe(&r, &r.buyer, &c, "1", "one@example.com").await;
    assert_eq!(item_on_sale(&r.pool, &item, BASE, "test").await.unwrap(), 1);
    let summary = run_pass(&r.pool, r.mailer.as_ref(), &links())
        .await
        .unwrap();
    assert_eq!(summary.sent, 1);

    // An unsubscribe between enqueue and send skips the row without a send.
    subscribe(&r, &second, &c, "1", "two@example.com").await;
    assert_eq!(item_on_sale(&r.pool, &item, BASE, "test").await.unwrap(), 1);
    let h = signed_headers(&second, "delete", "/shop-api/v1/notify-requests").await;
    let (_, _, v) = send(&r.app, "DELETE", "/shop-api/v1/notify-requests", h, None).await;
    assert_eq!(v["unsubscribed"], 1);
    let before = r.mailer.calls.load(Ordering::SeqCst);
    let summary = run_pass(&r.pool, r.mailer.as_ref(), &links())
        .await
        .unwrap();
    assert_eq!(
        (summary.claimed, summary.skipped, summary.sent),
        (1, 1, 0),
        "{summary:?}"
    );
    assert_eq!(r.mailer.calls.load(Ordering::SeqCst), before);
}

#[tokio::test]
async fn a_send_failure_retries_under_the_lease_and_a_dead_worker_never_loses_the_row() {
    let Some(r) = rig(true).await else { return };
    let c = contract();
    subscribe(&r, &r.buyer, &c, "1", "one@example.com").await;
    let item = OnSaleItem {
        contract_address: c.clone(),
        item_id: "1".into(),
        item_name: None,
    };
    assert_eq!(item_on_sale(&r.pool, &item, BASE, "test").await.unwrap(), 1);

    // Transient: the row backs off (30 s after the first attempt) and the request stays pending.
    r.mailer
        .fail_next
        .lock()
        .push(SendFailure::Transient("sendgrid 503".into()));
    let summary = run_pass(&r.pool, r.mailer.as_ref(), &links())
        .await
        .unwrap();
    assert_eq!((summary.claimed, summary.retried), (1, 1));
    let (status, attempts, next_in): (String, i32, f64) = sqlx::query_as(
        "SELECT status, attempts, EXTRACT(EPOCH FROM next_attempt_at - timezone('UTC', now()))::float8 FROM shop.item_notify_outbox WHERE contract_address = $1",
    )
    .bind(&c)
    .fetch_one(&r.pool)
    .await
    .unwrap();
    assert_eq!((status.as_str(), attempts), ("pending", 1));
    assert!(
        (20.0..=31.0).contains(&next_in),
        "backoff 30 s, got {next_in}"
    );
    let summary = run_pass(&r.pool, r.mailer.as_ref(), &links())
        .await
        .unwrap();
    assert_eq!(summary.claimed, 0, "not due yet");

    // The crash shape: a claim without an outcome leaves the row leased, due again after LEASE, still pending.
    sqlx::query("UPDATE shop.item_notify_outbox SET next_attempt_at = timezone('UTC', now()) WHERE contract_address = $1").bind(&c).execute(&r.pool).await.unwrap();
    let claimed = claim(&r.pool, chrono::Utc::now().naive_utc(), 10)
        .await
        .unwrap();
    assert_eq!(claimed.len(), 1);
    assert_eq!(claimed[0].email, "one@example.com");
    let summary = run_pass(&r.pool, r.mailer.as_ref(), &links())
        .await
        .unwrap();
    assert_eq!(
        summary.claimed, 0,
        "leased: nobody else takes it before the lease ends"
    );
    let (status, attempts, next_in): (String, i32, f64) = sqlx::query_as(
        "SELECT status, attempts, EXTRACT(EPOCH FROM next_attempt_at - timezone('UTC', now()))::float8 FROM shop.item_notify_outbox WHERE contract_address = $1",
    )
    .bind(&c)
    .fetch_one(&r.pool)
    .await
    .unwrap();
    assert_eq!((status.as_str(), attempts), ("pending", 2));
    assert!(
        (290.0..=301.0).contains(&next_in),
        "the lease, got {next_in}"
    );
    // After the lease the row is delivered once, with the generic item name.
    sqlx::query("UPDATE shop.item_notify_outbox SET next_attempt_at = timezone('UTC', now()) WHERE contract_address = $1").bind(&c).execute(&r.pool).await.unwrap();
    let summary = run_pass(&r.pool, r.mailer.as_ref(), &links())
        .await
        .unwrap();
    assert_eq!((summary.claimed, summary.sent), (1, 1));
    assert_eq!(r.mailer.sent.lock().last().unwrap().1.item_name, None);
    assert_eq!(
        outbox_rows(&r.pool, &c).await,
        vec![("sent".to_string(), 3)]
    );

    // Permanent: failed at once. Anything that can heal: retried, however often it failed.
    subscribe(&r, &r.buyer, &c, "1", "one@example.com").await;
    assert_eq!(item_on_sale(&r.pool, &item, BASE, "test").await.unwrap(), 1);
    r.mailer
        .fail_next
        .lock()
        .push(SendFailure::Permanent("sendgrid 400".into()));
    let summary = run_pass(&r.pool, r.mailer.as_ref(), &links())
        .await
        .unwrap();
    assert_eq!(summary.failed, 1);
    let claimed = Claimed {
        id: 0,
        request_id: 0,
        attempts: 200,
        lease_until: crate::shared::now_utc(),
        contract_address: c.clone(),
        item_id: "1".into(),
        item_name: None,
        image: None,
        email: String::new(),
        request_pending: true,
    };
    for error in [
        SendFailure::Transient("x".into()),
        SendFailure::NotConfigured,
        SendFailure::NoSigningKey,
    ] {
        let outcome = outcome_of(&claimed, Err(error));
        assert!(
            matches!(outcome, Outcome::Retry { after, .. } if after == Duration::from_secs(3600)),
            "{outcome:?}"
        );
    }
    assert_eq!(
        outcome_of(&claimed, Err(SendFailure::KeyRefused)),
        Outcome::KeyRefused
    );
    for (attempts, ends) in [(4, false), (5, true), (200, true)] {
        assert_eq!(
            outcome_after(attempts, Err(SendFailure::Unanswered("timed out".into())))
                == Outcome::Failed("timed out".into()),
            ends,
            "an email that may have arrived goes out five times at most"
        );
    }
    let first_claim = Claimed {
        attempts: 1,
        ..claimed
    };
    assert_eq!(
        outcome_of(&first_claim, Err(SendFailure::NotConfigured)),
        Outcome::Retry {
            after: backoff(1),
            error: "email delivery not configured".into(),
        }
    );
}

#[test]
fn a_pass_the_provider_took_nothing_of_is_told_from_the_others() {
    let summary = |sent, failed, retried| PassSummary {
        sent,
        failed,
        retried,
        ..PassSummary::default()
    };
    assert!(summary(0, 0, 1).provider_down());
    for answered in [summary(0, 0, 0), summary(1, 0, 1), summary(0, 1, 1)] {
        assert!(!answered.provider_down(), "{answered:?}");
    }
}

/// A refused key costs one provider call a pass and no alert.
#[tokio::test]
async fn a_refused_key_stops_the_pass_and_loses_no_alert() {
    let Some(r) = rig(true).await else { return };
    let c = contract();
    subscribe(&r, &r.buyer, &c, "1", "one@example.com").await;
    let second = scratch_wallet();
    subscribe(&r, &second, &c, "1", "two@example.com").await;
    let item = OnSaleItem {
        contract_address: c.clone(),
        item_id: "1".into(),
        item_name: None,
    };
    assert_eq!(item_on_sale(&r.pool, &item, BASE, "test").await.unwrap(), 2);
    r.mailer.fail_next.lock().push(SendFailure::KeyRefused);
    let summary = run_pass(&r.pool, r.mailer.as_ref(), &links())
        .await
        .unwrap();
    assert_eq!((summary.claimed, summary.retried), (2, 0), "{summary:?}");
    assert!(summary.key_refused && !summary.provider_down());
    assert_eq!(r.mailer.calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        outbox_rows(&r.pool, &c).await,
        [("pending".into(), 0), ("pending".into(), 0)],
        "a refused key spends no attempt"
    );
    let waits: Vec<f64> = sqlx::query_scalar("SELECT EXTRACT(EPOCH FROM next_attempt_at - timezone('UTC', now()))::float8 FROM shop.item_notify_outbox WHERE contract_address = $1")
        .bind(&c)
        .fetch_all(&r.pool)
        .await
        .unwrap();
    assert!(
        waits.iter().all(|wait| (270.0..=301.0).contains(wait)),
        "both wait the five minutes: {waits:?}"
    );

    sqlx::query("UPDATE shop.item_notify_outbox SET next_attempt_at = timezone('UTC', now()) WHERE contract_address = $1").bind(&c).execute(&r.pool).await.unwrap();
    let summary = run_pass(&r.pool, r.mailer.as_ref(), &links())
        .await
        .unwrap();
    assert_eq!((summary.sent, summary.key_refused), (2, false));
}

/// Refuses its key and loses the claim of the row it was given.
struct LosesTheClaim(PgPool, AtomicUsize);

#[async_trait::async_trait]
impl AvailabilityMailer for LosesTheClaim {
    fn is_configured(&self) -> bool {
        true
    }
    async fn send_html(
        &self,
        _: &str,
        _: &str,
        _: &str,
        _: &str,
        custom_args: &serde_json::Value,
    ) -> Result<Option<String>, SendFailure> {
        self.1.fetch_add(1, Ordering::SeqCst);
        let id = custom_args["shop_notify_outbox_id"].as_str().unwrap();
        sqlx::query("UPDATE shop.item_notify_outbox SET attempts = attempts + 1 WHERE id = $1")
            .bind(id.parse::<i64>().unwrap())
            .execute(&self.0)
            .await
            .unwrap();
        Err(SendFailure::KeyRefused)
    }
}

#[tokio::test]
async fn a_refused_key_stops_the_pass_whose_claim_was_lost_meanwhile() {
    let Some(r) = rig(true).await else { return };
    let c = contract();
    subscribe(&r, &r.buyer, &c, "1", "one@example.com").await;
    subscribe(&r, &scratch_wallet(), &c, "1", "two@example.com").await;
    let item = OnSaleItem {
        contract_address: c.clone(),
        item_id: "1".into(),
        item_name: None,
    };
    assert_eq!(item_on_sale(&r.pool, &item, BASE, "test").await.unwrap(), 2);
    let mailer = LosesTheClaim(r.pool.clone(), AtomicUsize::new(0));
    let summary = run_pass(&r.pool, &mailer, &links()).await.unwrap();
    assert_eq!((summary.lost, summary.key_refused), (1, true));
    assert_eq!(mailer.1.load(Ordering::SeqCst), 1);
}

/// A batch's sends can outlast the claim's lease. The row is then claimed
/// again, and the first claim neither sends for it nor records over it.
#[tokio::test]
async fn a_claim_whose_lease_ended_neither_sends_nor_records_over_the_next_claim() {
    let Some(r) = rig(true).await else { return };
    let c = contract();
    subscribe(&r, &r.buyer, &c, "1", "one@example.com").await;
    let item = OnSaleItem {
        contract_address: c.clone(),
        item_id: "1".into(),
        item_name: None,
    };
    assert_eq!(item_on_sale(&r.pool, &item, BASE, "test").await.unwrap(), 1);
    let now = crate::shared::now_utc();
    let first = claim(&r.pool, now, BATCH).await.unwrap();
    assert_eq!(first.len(), 1);
    assert_eq!(
        claim_at_dispatch(&r.pool, &first[0]).await.unwrap(),
        Some(None)
    );
    sqlx::query("UPDATE shop.item_notify_outbox SET next_attempt_at = $2 WHERE id = $1")
        .bind(first[0].id)
        .bind(now)
        .execute(&r.pool)
        .await
        .unwrap();
    let second = claim(&r.pool, now, BATCH).await.unwrap();
    assert_eq!(second[0].attempts, 2);

    assert_eq!(claim_at_dispatch(&r.pool, &first[0]).await.unwrap(), None);
    for stale in [
        Outcome::Sent(Some("stale".into())),
        Outcome::Failed("stale".into()),
        Outcome::Skipped("stale".into()),
        Outcome::Retry {
            after: std::time::Duration::from_secs(30),
            error: "stale".into(),
        },
        Outcome::KeyRefused,
    ] {
        assert!(!record(&r.pool, &first[0], now, &stale).await.unwrap());
    }
    assert_eq!(
        outbox_rows(&r.pool, &c).await,
        vec![("pending".to_string(), 2)]
    );
    let (error, request): (Option<String>, String) = sqlx::query_as(
        "SELECT o.last_error, r.status FROM shop.item_notify_outbox o \
         JOIN shop.item_notify_requests r ON r.id = o.request_id WHERE o.id = $1",
    )
    .bind(first[0].id)
    .fetch_one(&r.pool)
    .await
    .unwrap();
    assert_eq!((error, request.as_str()), (None, "pending"));

    assert!(
        record(
            &r.pool,
            &second[0],
            now,
            &Outcome::Sent(Some("fresh".into()))
        )
        .await
        .unwrap()
    );
    assert_eq!(
        outbox_rows(&r.pool, &c).await,
        vec![("sent".to_string(), 2)]
    );
    let (message, request): (Option<String>, String) = sqlx::query_as(
        "SELECT o.provider_message_id, r.status FROM shop.item_notify_outbox o \
         JOIN shop.item_notify_requests r ON r.id = o.request_id WHERE o.id = $1",
    )
    .bind(first[0].id)
    .fetch_one(&r.pool)
    .await
    .unwrap();
    assert_eq!(
        (message.as_deref(), request.as_str()),
        (Some("fresh"), "notified")
    );
    assert_eq!(
        claim_at_dispatch(&r.pool, &second[0]).await.unwrap(),
        None,
        "ended"
    );
}

#[tokio::test]
async fn the_watcher_runs_on_every_replica_and_only_eligible_replicas_register_for_delivery() {
    let pool = PgPool::connect_lazy("postgres://localhost/unused").unwrap();
    for (configured, skip_delivery, eligible) in [
        (false, false, false),
        (true, false, true),
        (false, true, true),
        (true, true, true),
    ] {
        let state = Arc::new(State::new(
            pool.clone(),
            Arc::new(Recorder {
                configured,
                ..Default::default()
            }),
            crate::market::tests::support::state_without_db(),
            Settings {
                skip_delivery,
                ..Default::default()
            },
            None,
        ));
        let jobs = Jobs::new();
        state.spawn_jobs(&jobs);
        let handlers = jobs.delivery_names();
        assert!(
            handlers
                .iter()
                .any(|name| name == "shop-notify-availability")
        );
        assert_eq!(
            handlers.iter().any(|name| name == "shop-notify-deliveries"),
            eligible
        );
        assert!(
            jobs.report()
                .iter()
                .all(|job| !job.name.starts_with("shop-notify-"))
        );
        jobs.shutdown(Duration::from_secs(1)).await;
    }
}

#[tokio::test]
async fn a_replica_without_mail_credentials_leaves_due_alerts_for_a_capable_replica() {
    let Some(r) = rig(false).await else { return };
    let c = contract();
    subscribe(&r, &r.buyer, &c, "1", "one@example.com").await;
    let item = OnSaleItem {
        contract_address: c.clone(),
        item_id: "1".into(),
        item_name: None,
    };
    assert_eq!(item_on_sale(&r.pool, &item, BASE, "test").await.unwrap(), 1);
    let held = run_pass(&r.pool, r.mailer.as_ref(), &links())
        .await
        .unwrap();
    assert_eq!(held, PassSummary::default());
    assert_eq!(outbox_rows(&r.pool, &c).await, [("pending".into(), 0)]);
    let capable = Recorder {
        configured: true,
        ..Default::default()
    };
    let delivered = run_pass(&r.pool, &capable, &links()).await.unwrap();
    assert_eq!(delivered.sent, 1);
    assert_eq!(outbox_rows(&r.pool, &c).await, [("sent".into(), 1)]);
}

#[tokio::test]
async fn fleet_skip_policy_leaves_subscribers_pending_even_on_a_mail_capable_replica() {
    let Some(r) = rig(true).await else { return };
    let c = contract();
    subscribe(&r, &r.buyer, &c, "1", "one@example.com").await;
    assert_eq!(
        item_on_sale(
            &r.pool,
            &OnSaleItem {
                contract_address: c.clone(),
                item_id: "1".into(),
                item_name: None
            },
            BASE,
            "test"
        )
        .await
        .unwrap(),
        1
    );
    let policy = DeliveryPolicy::for_replica(r.mailer.as_ref(), true).unwrap();
    let summary = run_eligible_pass(&r.pool, r.mailer.as_ref(), &links(), policy)
        .await
        .unwrap();
    assert_eq!((summary.claimed, summary.skipped, summary.sent), (1, 1, 0));
    assert_eq!(r.mailer.calls.load(Ordering::SeqCst), 0);
    let status: String = sqlx::query_scalar(
        "SELECT status FROM shop.item_notify_requests WHERE contract_address = $1",
    )
    .bind(&c)
    .fetch_one(&r.pool)
    .await
    .unwrap();
    assert_eq!(
        status, "pending",
        "a skipped delivery is not a notification"
    );
}

async fn seed_item(pool: &PgPool, contract: &str, item_id: &str, available: i64, minter: bool) {
    let urn = format!("urn:decentraland:matic:collections-v2:{contract}:{item_id}");
    sqlx::query(
        "INSERT INTO shop.items (network, contract_address, item_id, chain_id, item_type, urn, creator, rarity, total_supply, max_supply, available, price, name, category, search_is_store_minter, search_is_collection_approved, created_at, updated_at, reviewed_at, mirrored_at) \
         VALUES ('matic', $1, $2::numeric, 137, 'wearable_v2', $3, '0x00000000000000000000000000000000000000c0', 'epic', 10, 100, $4, 1000, 'Neon Hat', 'hat', $5, true, 1, 1, 1, timezone('UTC', now())) \
         ON CONFLICT (network, contract_address, item_id) DO UPDATE SET available = EXCLUDED.available, search_is_store_minter = EXCLUDED.search_is_store_minter",
    )
    .bind(contract)
    .bind(item_id)
    .bind(urn)
    .bind(available)
    .bind(minter)
    .execute(pool)
    .await
    .unwrap();
}

/// An alert that waited while its item left sale again is dropped, not its
/// request: the item's next return sends it.
#[tokio::test]
async fn an_alert_for_an_item_off_sale_again_waits_for_its_next_return() {
    let Some(r) = rig(true).await else { return };
    let c = contract();
    subscribe(&r, &r.buyer, &c, "5", "one@example.com").await;
    let observe = async |available: i64| {
        seed_item(&r.pool, &c, "5", available, true).await;
        watch_pass(&r.pool).await.unwrap();
    };
    for available in [0, 3, 0] {
        observe(available).await;
    }
    assert_eq!(outbox_rows(&r.pool, &c).await, [("pending".into(), 0)]);
    let summary = run_pass(&r.pool, r.mailer.as_ref(), &links())
        .await
        .unwrap();
    assert_eq!((summary.sent, summary.skipped), (0, 1), "{summary:?}");
    let request: String = sqlx::query_scalar(
        "SELECT status FROM shop.item_notify_requests WHERE contract_address = $1",
    )
    .bind(&c)
    .fetch_one(&r.pool)
    .await
    .unwrap();
    assert_eq!(request, "pending");

    observe(3).await;
    let stored = format!(
        "{}/urn:x:5/thumbnail",
        crate::market::collections_fold::IMAGE_BASE
    );
    sqlx::query("UPDATE shop.items SET image = $2 WHERE contract_address = $1")
        .bind(&c)
        .bind(stored)
        .execute(&r.pool)
        .await
        .unwrap();
    let links = Links {
        item_images: Some("https://node.test".into()),
        ..links()
    };
    let summary = run_pass(&r.pool, r.mailer.as_ref(), &links).await.unwrap();
    assert_eq!(summary.sent, 1, "{summary:?}");
    assert_eq!(
        r.mailer.sent.lock().last().unwrap().1.image.as_deref(),
        Some("https://node.test/lambdas/collections/contents/urn:x:5/thumbnail"),
        "the picture is on the configured catalyst"
    );
}

/// The item's return can commit between the look that found it off sale and the skip: the
/// watcher left the pending alert in place, so the skip must too.
#[tokio::test]
async fn an_alert_whose_item_returns_before_its_skip_is_still_sent() {
    let Some(r) = rig(true).await else { return };
    let c = contract();
    subscribe(&r, &r.buyer, &c, "5", "one@example.com").await;
    for available in [0, 3, 0] {
        seed_item(&r.pool, &c, "5", available, true).await;
        watch_pass(&r.pool).await.unwrap();
    }
    let now = crate::shared::now_utc();
    let claimed = claim(&r.pool, now, BATCH).await.unwrap().remove(0);
    let reason = claim_at_dispatch(&r.pool, &claimed).await.unwrap();
    let skip = Outcome::Skipped(reason.unwrap().expect("off sale"));

    let mut watcher = r.pool.begin().await.unwrap();
    sqlx::query("UPDATE shop.item_availability_watch SET on_sale = true WHERE contract_address = $1 AND item_id = '5'")
        .bind(&c)
        .execute(&mut *watcher)
        .await
        .unwrap();
    let (landed, ()) = tokio::join!(record(&r.pool, &claimed, now, &skip), async {
        tokio::time::sleep(Duration::from_millis(200)).await;
        watcher.commit().await.unwrap();
    });
    assert!(!landed.unwrap(), "the item is back on sale");
    assert_eq!(outbox_rows(&r.pool, &c).await, [("pending".into(), 1)]);

    sqlx::query("UPDATE shop.item_notify_outbox SET next_attempt_at = timezone('UTC', now()) WHERE contract_address = $1").bind(&c).execute(&r.pool).await.unwrap();
    let summary = run_pass(&r.pool, r.mailer.as_ref(), &links())
        .await
        .unwrap();
    assert_eq!(summary.sent, 1, "{summary:?}");
}

#[tokio::test]
async fn the_watcher_baselines_first_and_notifies_the_next_on_sale_transition() {
    let Some(r) = rig(true).await else { return };
    let c = contract();
    subscribe(&r, &r.buyer, &c, "5", "one@example.com").await;
    // Not mirrored yet: nothing observed, nothing enqueued.
    let s = watch_pass(&r.pool).await.unwrap();
    assert!(s.items >= 1);
    assert_eq!(outbox_rows(&r.pool, &c).await, vec![]);

    // First observation is the baseline, even when already on sale.
    seed_item(&r.pool, &c, "5", 3, true).await;
    watch_pass(&r.pool).await.unwrap();
    assert_eq!(
        outbox_rows(&r.pool, &c).await,
        vec![],
        "an item already on sale when observed first does not notify"
    );
    let on_sale: Option<bool> = sqlx::query_scalar("SELECT on_sale FROM shop.item_availability_watch WHERE contract_address = $1 AND item_id = '5'").bind(&c).fetch_one(&r.pool).await.unwrap();
    assert_eq!(on_sale, Some(true));

    // An unchanged batch must leave both the value and the row version alone.
    let version = async || {
        sqlx::query_scalar::<_, String>(
        "SELECT xmin::text FROM shop.item_availability_watch WHERE contract_address=$1 AND item_id='5'"
    ).bind(&c).fetch_one(&r.pool).await.unwrap()
    };
    let original = version().await;
    let stable = watch_pass(&r.pool).await.unwrap();
    assert!(stable.observed >= 1);
    assert_eq!(version().await, original);

    // Sold out, then restocked: the transition enqueues the waitlist once.
    seed_item(&r.pool, &c, "5", 0, true).await;
    watch_pass(&r.pool).await.unwrap();
    assert_eq!(outbox_rows(&r.pool, &c).await, vec![]);
    seed_item(&r.pool, &c, "5", 2, true).await;
    let (first, second) = tokio::join!(watch_pass(&r.pool), watch_pass(&r.pool));
    let (first, second) = (first.unwrap(), second.unwrap());
    assert_eq!(first.transitions + second.transitions, 1);
    assert_eq!(first.enqueued + second.enqueued, 1);
    assert_eq!(
        outbox_rows(&r.pool, &c).await,
        vec![("pending".to_string(), 0)]
    );
    watch_pass(&r.pool).await.unwrap();
    assert_eq!(
        outbox_rows(&r.pool, &c).await,
        vec![("pending".to_string(), 0)],
        "no transition, no second row"
    );
    let summary = run_pass(&r.pool, r.mailer.as_ref(), &links())
        .await
        .unwrap();
    assert_eq!(summary.sent, 1);
    assert_eq!(
        r.mailer.sent.lock()[0].1.item_name.as_deref(),
        Some("Neon Hat"),
        "the mirror's name rides on the email"
    );

    // A store minter that is switched off is not on sale, whatever the stock
    // says. The watcher observes items with a pending subscriber only.
    subscribe(&r, &scratch_wallet(), &c, "5", "two@example.com").await;
    seed_item(&r.pool, &c, "5", 5, false).await;
    watch_pass(&r.pool).await.unwrap();
    let on_sale: Option<bool> = sqlx::query_scalar("SELECT on_sale FROM shop.item_availability_watch WHERE contract_address = $1 AND item_id = '5'").bind(&c).fetch_one(&r.pool).await.unwrap();
    assert_eq!(on_sale, Some(false));
    sqlx::query("DELETE FROM shop.items WHERE contract_address = $1")
        .bind(&c)
        .execute(&r.pool)
        .await
        .unwrap();
}

/// A flagged item is announced to nobody: neither an alert queued before the
/// flag nor a return to sale under it, and clearing the flag is no return.
/// The request stays pending for the item's next one.
#[tokio::test]
async fn a_flagged_item_is_not_announced_and_neither_is_the_end_of_its_flag() {
    let Some(r) = rig(true).await else { return };
    let c = contract();
    subscribe(&r, &r.buyer, &c, "5", "one@example.com").await;
    let observe = async |available: i64| {
        seed_item(&r.pool, &c, "5", available, true).await;
        watch_pass(&r.pool).await.unwrap();
        run_pass(&r.pool, r.mailer.as_ref(), &links())
            .await
            .unwrap()
            .sent
    };
    observe(0).await;
    seed_item(&r.pool, &c, "5", 3, true).await;
    watch_pass(&r.pool).await.unwrap();
    assert_eq!(outbox_rows(&r.pool, &c).await, [("pending".into(), 0)]);
    crate::market::moderation::tests::flag(&r.pool, "matic", &c, "item", "5").await;
    assert_eq!(observe(3).await, 0, "queued before the flag");
    assert_eq!(outbox_rows(&r.pool, &c).await.len(), 1);

    assert_eq!((observe(0).await, observe(3).await), (0, 0), "under it");
    crate::market::moderation::tests::clear(&r.pool, &c).await;
    assert_eq!(observe(3).await, 0, "the flag's end");
    assert_eq!(outbox_rows(&r.pool, &c).await.len(), 1);
    assert_eq!(notices(&r.pool, &c).await.len(), 1);

    assert_eq!(
        (observe(0).await, observe(3).await),
        (0, 1),
        "its next return"
    );
}

/// The inbox tells a subscriber once per return, beside the one email, and
/// keeps to what the wallet turned off there.
#[tokio::test]
async fn an_item_on_sale_again_reaches_the_inbox_of_each_subscriber_that_takes_it() {
    let Some(r) = rig(true).await else { return };
    let c = contract();
    let muted = scratch_wallet();
    subscribe(&r, &r.buyer, &c, "5", "one@example.com").await;
    subscribe(&r, &muted, &c, "5", "two@example.com").await;
    sqlx::query(
        "INSERT INTO social.subscriptions (address, details) VALUES ($1, '{\"ignore_all_in_app\": true}')",
    )
    .bind(muted.address.to_lowercase())
    .execute(&r.pool)
    .await
    .unwrap();
    for available in [0, 3] {
        assert_eq!(notices(&r.pool, &c).await, []);
        seed_item(&r.pool, &c, "5", available, true).await;
        watch_pass(&r.pool).await.unwrap();
    }
    watch_pass(&r.pool).await.unwrap();
    let told = notices(&r.pool, &c).await;
    assert_eq!(told.len(), 2);
    let shown: Vec<(String, bool)> = sqlx::query_as(
        "SELECT address::text, read_at IS NULL FROM social.notifications \
         WHERE type = $1 AND metadata->>'contractAddress' = $2",
    )
    .bind(KIND)
    .bind(&c)
    .fetch_all(&r.pool)
    .await
    .unwrap();
    for (wallet, unread) in shown {
        assert_eq!(unread, wallet == r.buyer.address.to_lowercase());
    }
    assert_eq!(
        told[0].1,
        json!({
            "title": "Now available",
            "description": "Neon Hat is now available in the Shop.",
            "link": format!("https://decentraland.org/shop/item/{c}/5"),
            "contractAddress": c,
            "itemId": "5",
            "nftName": "Neon Hat",
            "image": "https://node.test/hat.png",
            "rarity": "epic",
            "network": "MATIC",
        })
    );
    // Social's own mailer sends nothing for it: the waitlist's email does.
    let mailed: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM social.notification_deliveries d JOIN social.notifications n ON n.id = d.notification_id \
         WHERE n.metadata->>'contractAddress' = $1 AND d.state = 'pending'",
    )
    .bind(&c)
    .fetch_one(&r.pool)
    .await
    .unwrap();
    assert_eq!(mailed, 0);
    let summary = run_pass(&r.pool, r.mailer.as_ref(), &links())
        .await
        .unwrap();
    assert_eq!(summary.sent, 2);
}

/// A look that failed is no verdict: nothing is recorded, so the item's
/// return is still seen by the next pass.
#[tokio::test]
async fn a_catalogue_that_cannot_answer_decides_nothing() {
    let Some(r) = rig(true).await else { return };
    let c = contract();
    subscribe(&r, &r.buyer, &c, "5", "one@example.com").await;
    seed_item(&r.pool, &c, "5", 0, true).await;
    watch_pass(&r.pool).await.unwrap();
    seed_item(&r.pool, &c, "5", 3, true).await;
    let down = |_: Vec<(String, String)>| -> BoxFuture<'static, _> {
        Box::pin(async { anyhow::bail!("not ready") })
    };
    assert!(
        super::delivery::watch_pass(&r.pool, &down, BASE)
            .await
            .is_err()
    );
    assert_eq!(outbox_rows(&r.pool, &c).await, []);
    watch_pass(&r.pool).await.unwrap();
    let summary = run_pass(&r.pool, r.mailer.as_ref(), &links())
        .await
        .unwrap();
    assert_eq!(summary.sent, 1);
}

#[tokio::test]
async fn watcher_reaches_item_501_after_unknown_prefix_and_resumes_its_sweep() {
    let Some(db) = crate::test_db::OwnDatabase::create("watcher_sweep").await else {
        return;
    };
    let c = "0x0000000000000000000000000000000000000001";
    sqlx::query("INSERT INTO shop.item_notify_requests (address, email, contract_address, item_id, chain_id) SELECT $1, 'test@example.com', $1, lpad(n::text, 4, '0'), 137 FROM generate_series(1, 501) n")
        .bind(c).execute(&db.pool).await.unwrap();
    seed_item(&db.pool, c, "0501", 0, true).await;
    let first = watch_pass(&db.pool).await.unwrap();
    assert_eq!((first.items, first.observed), (500, 0));
    // Each invocation reloads its durable cursor; a new process has no
    // in-memory traversal state to restore. Unknown items stay pending.
    // A new lexical key inside the current range is outside its identity
    // cohort, so it cannot consume the final item's observation slot.
    sqlx::query("INSERT INTO shop.item_notify_requests (address, email, contract_address, item_id, chain_id) VALUES ($1, 'test@example.com', $1, '0500a', 137)")
        .bind(c).execute(&db.pool).await.unwrap();
    let tail = watch_pass(&db.pool).await.unwrap();
    assert_eq!((tail.items, tail.observed, tail.enqueued), (1, 1, 0));
    seed_item(&db.pool, c, "0501", 2, true).await;
    assert_eq!(watch_pass(&db.pool).await.unwrap().observed, 0);
    let changed = watch_pass(&db.pool).await.unwrap();
    assert_eq!((changed.transitions, changed.enqueued), (1, 1));
    assert_eq!(
        outbox_rows(&db.pool, c).await,
        vec![("pending".to_string(), 0)]
    );
    watch_pass(&db.pool).await.unwrap();
    assert_eq!(watch_pass(&db.pool).await.unwrap().enqueued, 0);
    let pending: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM shop.item_notify_requests WHERE status = 'pending'",
    )
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(pending, 502);
    db.drop().await;
}
