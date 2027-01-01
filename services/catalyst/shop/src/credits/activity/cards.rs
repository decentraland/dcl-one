use super::{Event, Settings, alerts};
use crate::types::ManaUsdRate;

#[path = "sale_cards.rs"]
mod sales;
use serde_json::{Value, json};
use sqlx::PgPool;
use std::time::Duration;

pub(super) fn decorate(pool: PgPool, live: bool, key: String, address: String) {
    // No queue for profile work and no wait on the dispatch path.
    let Some(mut conn) = pool.try_acquire() else {
        return;
    };
    tokio::spawn(async move {
        let update = write_profiles(&mut conn, live, &key, &address);
        let _ = tokio::time::timeout(Duration::from_millis(150), update).await;
    });
}

pub(super) async fn write_profiles(
    conn: &mut sqlx::PgConnection,
    live: bool,
    key: &str,
    address: &str,
) -> Result<u64, sqlx::Error> {
    let result = sqlx::query(
        // A no-op UPDATE can make dispatch skip a due row under SKIP LOCKED.
        "WITH profiles AS (
             SELECT src.kind,src.data->'lines' AS lines,
                    jsonb_object_agg(
                        CASE WHEN p.pointer=$1 THEN 'profile' ELSE 'deliveryProfile' END,
                        left(d.entity_metadata->'v'->'avatars'->0->>'name',128)) AS names
             FROM credits.shop_activity src
             JOIN content.active_pointers p ON p.entity_type='profile'
               AND p.pointer IN ($1, CASE WHEN src.kind='sale' AND src.data#>'{lines,1}' IS NULL
                    THEN lower(src.data#>>'{lines,0,deliveredTo}') END)
             JOIN content.deployments d ON d.entity_id=p.entity_id
               AND NOT EXISTS (SELECT 1 FROM content.denylist l WHERE l.id = d.entity_id)
             WHERE src.live=$2 AND src.identity=$3
               AND json_typeof(d.entity_metadata->'v'->'avatars'->0->'name')='string'
             GROUP BY src.live,src.identity
         )
         UPDATE credits.shop_activity a SET data=a.data || profiles.names
         FROM profiles
         WHERE a.live=$2 AND a.identity=$3 AND a.state='pending' AND a.batch IS NULL
           AND a.data->>'address'=$1 AND a.kind=profiles.kind
           AND (a.data->'lines') IS NOT DISTINCT FROM profiles.lines
           AND NOT a.data @> profiles.names",
    )
    .bind(address)
    .bind(live)
    .bind(key)
    .execute(conn)
    .await?;
    Ok(result.rows_affected())
}

fn safe(raw: &str, n: usize) -> String {
    raw.chars().filter(|c| !c.is_control() && !matches!(*c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'|'\u{200b}'..='\u{200f}'|'\u{061c}'|'\u{feff}'))
        .map(|c|match c{'@'=>'＠','|'=>'¦','*'=>'∗','_'=>'＿','~'=>'∼','\u{60}'=>'’',c=>c})
        .collect::<String>().split_whitespace().collect::<Vec<_>>().join(" ").chars().take(n).collect::<String>()
        .replace('&',"&amp;").replace('<',"&lt;").replace('>',"&gt;")
}

fn person(s: &Settings, e: &Event) -> String {
    let Some(address) = e.wallet() else {
        return "Buyer unavailable".into();
    };
    account(s, &address, e.field("profile"))
}

fn account(s: &Settings, address: &str, profile: &str) -> String {
    let mut label = safe(profile, 32);
    if label.is_empty() {
        label = format!("{}…{}", &address[..4], &address[40..])
    }
    format!("<{}/shop/accounts/{address}|{label}>", s.site)
}

// These labels describe where checkout started. A generic client declaration
// cannot identify a particular application or the device that funded a wallet.
fn origin(e: &Event) -> &'static str {
    if e.sale()
        && let Some(label) = alerts::shop_checkout_label(e.field("source"))
    {
        return label;
    }
    match e.field("source") {
        "website" | "web" => "  ·  Web",
        "client" => "  ·  Client",
        "mobile" => "  ·  Mobile",
        "in_world" => "  ·  In-world Shop",
        "builder" => "  ·  Builder",
        _ => "",
    }
}

fn cents(c: i64) -> String {
    if c % 100 == 0 {
        format!("${}", c / 100)
    } else {
        format!("${}.{:02}", c / 100, c % 100)
    }
}

fn tx(e: &Event, label: &str) -> String {
    let id = if e.field("network") == "matic" {
        137
    } else {
        1
    };
    alerts::tx_ref(Some(id), Some(e.field("hash")))
        .map(|v| format!("  ·  {}", v.replace("|tx>", &format!("|{label}>"))))
        .unwrap_or_default()
}

fn numeric_id<'a>(line: &'a Value, field: &str) -> Option<&'a str> {
    line[field]
        .as_str()
        .filter(|v| crate::rentals::db::is_decimal(v))
}

fn item(s: &Settings, line: &Value) -> String {
    let name = safe(
        line["name"]
            .as_str()
            .filter(|v| !v.is_empty())
            .unwrap_or("Shop item"),
        64,
    );
    if let Some(contract) = line["contract"]
        .as_str()
        .and_then(super::super::usage::normalize_address)
    {
        for (field, route) in [("item", "item"), ("token", "token")] {
            if let Some(id) = numeric_id(line, field) {
                return format!("<{}/shop/{route}/{contract}/{id}|{name}>", s.site);
            }
        }
    }
    name
}

fn sale_item(s: &Settings, e: &Event, line: &Value) -> String {
    // Registration events contain the label, not a transfer's token id.
    if e.field("network") == "ethereum"
        && e.field("venue") == "name_fee"
        && line["label"] == "NAME"
        && let Some(raw) = line["name"].as_str()
        && let Ok(label) = crate::types::NameLabel::parse(raw)
    {
        let registrar = crate::market::nft_index::DCL_REGISTRAR;
        return format!(
            "<{}/shop/token/{registrar}/{}|{}>",
            s.site,
            label.token_id(),
            safe(raw, 15)
        );
    }
    item(s, line)
}

// A legacy order may deliver to the manager before it forwards the token.
// That first transfer alone does not establish a gift recipient.
fn manager(s: &Settings, address: &str) -> bool {
    use crate::{policy_entry, types::ChainId};
    s.manager
        .as_deref()
        .is_some_and(|m| m.eq_ignore_ascii_case(address))
        || address.parse().is_ok_and(|target| {
            [ChainId::POLYGON, ChainId::AMOY]
                .into_iter()
                .any(|chain| policy_entry::is_credits_manager(chain, target))
        })
}

fn parties(s: &Settings, e: &Event, lines: &[Value]) -> String {
    let who = person(s, e);
    if e.wallet().is_none() {
        return who;
    }
    if !matches!(
        e.field("method"),
        "MANA" | "Credits" | "Credits + MANA" | "sharedCredits" | "sharedCreditsWithMana"
    ) {
        return who;
    }
    let mut text = format!("Paid by {who}");
    if let Some(to) = recipient(s, e, lines) {
        text.push_str(&format!("  ·  Received by {to}"));
    }
    text
}

fn recipient(s: &Settings, e: &Event, lines: &[Value]) -> Option<String> {
    let [line] = lines else { return None };
    let delivered = super::super::usage::normalize_address(line["deliveredTo"].as_str()?)?;
    (delivered != e.wallet()? && !manager(s, &delivered))
        .then(|| account(s, &delivered, e.field("deliveryProfile")))
}

fn details(s: &Settings, e: &Event) -> (String, String, String) {
    let d = &e.data;
    let who = person(s, e);
    let number = |k: &str| d[k].as_i64().unwrap_or_default();
    let amount = |k: &str| alerts::credits_text(e.field(k));
    let currency = safe(&e.field("currency").to_uppercase(), 4);
    let money = |k: &str| {
        if currency == "USD" {
            format!("{} USD", cents(number(k)))
        } else {
            format!("{} minor units {currency}", number(k))
        }
    };
    match e.kind.as_str() {
        "activity_review" => (
            "🔎 Shop activity review".into(),
            e.field("review").into(),
            "Times in UTC".into(),
        ),
        "iap_credited" => (
            "📱 Credits purchased".into(),
            format!("*{} Credits* added to {who}", amount("credits")),
            "Apple App Store · Mobile".into(),
        ),
        "iap_refunded" => (
            "↩️ App Store refund".into(),
            format!(
                "{who} · *{} Credits* recovered · {} outstanding",
                amount("credits"),
                amount("shortfall")
            ),
            "Apple App Store · Mobile".into(),
        ),
        "iap_restored" => (
            "✅ App Store refund reversed".into(),
            format!("*{} Credits* restored to {who}", amount("credits")),
            "Apple App Store · Mobile".into(),
        ),
        alerts::PACK_CREDITED => {
            let n = number("quantity").max(1);
            let total = amount("credits");
            let packs = match total.parse::<i64>() {
                Ok(t) if n > 1 && t % n == 0 => format!("{n} × {} Credits packs", t / n),
                _ => format!("{n} pack(s)"),
            };
            (
                "💳 Credits pack purchased".into(),
                format!(
                    "*{total} Credits* added to {who}\n{packs}  ·  *{}* paid via Stripe",
                    money("chargedCents")
                ),
                format!("Order complete{}", origin(e)),
            )
        }
        alerts::PACK_REVERSED => {
            let loss = if d["hasShortfall"] == true {
                format!(". Review the {} Credits outstanding.", amount("shortfall"))
            } else {
                String::new()
            };
            if e.field("reversalKind") == "chargeback" {
                (
                    "⚠️ Chargeback opened".into(),
                    format!(
                        "*{}* disputed  ·  {who}\n*{} of {} Credits* recovered{loss}",
                        money("amount"),
                        amount("removed"),
                        amount("chargedBack")
                    ),
                    "Stripe".into(),
                )
            } else {
                (
                    "↩️ Credits pack refunded".into(),
                    format!(
                        "*{}* refunded via Stripe  ·  {who}\n*{} Credits* removed from the wallet{loss}",
                        money("amount"),
                        amount("removed")
                    ),
                    "Stripe".into(),
                )
            }
        }
        "dispute_won" => (
            "✅ Dispute won".into(),
            format!(
                "*{} Credits* restored to {who}\nStripe closed the *{}* dispute in our favor.",
                amount("restored"),
                money("amount")
            ),
            "Stripe".into(),
        ),
        alerts::REPEATED_EXPIRY => (
            "⏳ Checkout stuck".into(),
            format!(
                "{who} had *{} expired attempts in 30 minutes* for {}.\nCheck the relay and settlement status before retrying.",
                number("attempts"),
                item(s, d)
            ),
            "Polygon".into(),
        ),
        _ => (
            "Shop activity".into(),
            "Unrecognized notification".into(),
            "Check the sender version".into(),
        ),
    }
}

fn collection(s: &Settings, e: &Event) -> String {
    let title = safe(e.field("name"), 64);
    let name = match super::super::usage::normalize_address(e.field("contract")) {
        Some(contract) => format!("<{}/shop/collection/{contract}|{title}>", s.site),
        None => title,
    };
    let counts = if e.data["completeCounts"] == true {
        [("wearables", "wearable"), ("emotes", "emote")]
            .into_iter()
            .filter_map(|(key, label)| count(e.data[key].as_u64()?, label))
            .collect::<Vec<_>>()
            .join("  ·  ")
    } else {
        count(e.data["count"].as_u64().unwrap_or_default(), "item").unwrap_or_default()
    };
    let title = if e.wallet().is_some() {
        format!("{} published {name}", person(s, e))
    } else {
        format!("{name} published")
    };
    let chain = if e.field("network") == "matic" {
        "Polygon"
    } else {
        "Ethereum"
    };
    let total = if counts.is_empty() {
        "Collection published"
    } else {
        &counts
    };
    format!("🎨 {title}\n{total}{}", tx(e, &format!("{chain} ↗")))
}

fn count(n: u64, label: &str) -> Option<String> {
    (n > 0).then(|| {
        format!(
            "{n} {label}{}",
            if n > 1 && label != "LAND" { "s" } else { "" }
        )
    })
}

fn recap(d: &Value) -> Vec<Value> {
    let n = |key: &str| d[key].as_i64().unwrap_or_default();
    let day = safe(d["day"].as_str().unwrap_or_default(), 10);
    let date = chrono::NaiveDate::parse_from_str(&day, "%Y-%m-%d")
        .map(|day| day.format("%b %-d, %Y").to_string())
        .unwrap_or(day);
    let items = d["items"].as_object().into_iter().flatten();
    let total: u64 = items.clone().filter_map(|(_, n)| n.as_u64()).sum();
    let items = items
        .filter_map(|(kind, n)| {
            let (emoji, name) = match kind.as_str() {
                "Emote" => ("💃", "emote"),
                "Wearable" => ("🧥", "wearable"),
                "LAND" => ("🌎", "LAND"),
                "NAME" => ("🏷️", "NAME"),
                _ => ("🛍️", kind.as_str()),
            };
            count(n.as_u64()?, &safe(name, 20)).map(|text| format!("{emoji} {text}"))
        })
        .collect::<Vec<_>>();
    let payments = [
        ("mana", "MANA only"),
        ("credits", "Credits only"),
        ("split", "Credits + MANA"),
        ("other", "other"),
        ("unknown", "unclassified"),
    ]
    .into_iter()
    .filter(|(k, _)| n(k) > 0)
    .map(|(k, l)| format!("{} {l}", n(k)))
    .collect::<Vec<_>>();
    let column = |name: &str, rows: Vec<String>| {
        let lines = if rows.is_empty() {
            "None".into()
        } else {
            rows.join("\n")
        };
        json!({"type":"mrkdwn","text":format!("*{name}*\n{lines}"),"verbatim":true})
    };
    let summary = format!(
        "*{} purchases*  ·  {total} items  ·  {} known buyers  ·  {} collections published",
        n("sales"),
        n("buyers"),
        n("collections")
    );
    let mut blocks = vec![
        json!({"type":"header","text":{"type":"plain_text","text":format!("📊 Shop daily recap · {date}")}}),
        json!({"type":"section","text":{"type":"mrkdwn","text":summary,"verbatim":true}}),
        json!({"type":"section","fields":[column("Items sold",items),column("Payments",payments)]}),
    ];
    let mut notes = Vec::new();
    if n("packs") > 0 || n("gross") > 0 {
        notes.push(format!(
            "Stripe  ·  {} packs sold  ·  {} USD gross",
            n("packs"),
            cents(n("gross"))
        ));
    }
    if n("reversals") > 0 || n("reversed") > 0 {
        notes.push(format!(
            "Reversals  ·  {}  ·  {} USD",
            n("reversals"),
            cents(n("reversed"))
        ));
    }
    if d["incomplete"] == true {
        let gaps = gaps(d);
        let source = if !gaps.is_empty() && gaps.iter().all(|g| g.starts_with("Ethereum ")) {
            "Ethereum"
        } else if !gaps.is_empty() && gaps.iter().all(|g| g.starts_with("Polygon ")) {
            "Polygon"
        } else {
            "chain"
        };
        notes.push(format!("⚠️ Partial {source} data. Totals may change."));
    }
    if !notes.is_empty() {
        blocks.push(
            json!({"type":"context","elements":[{"type":"plain_text","text":notes.join("\n")}]}),
        );
    }
    blocks
}

fn gaps(d: &Value) -> Vec<String> {
    d["coverageGaps"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(|s| safe(s, 32))
        .take(10)
        .collect()
}

fn recap_review(d: &Value) -> Option<String> {
    let number = |k: &str| d[k].as_i64().unwrap_or_default();
    if d["incomplete"] != true && number("unknownBuyers") == 0 && number("unknown") == 0 {
        return None;
    }
    let mut context = safe(d["day"].as_str()?, 10);
    if d["incomplete"] == true {
        context.push_str("  ·  Incomplete chain coverage");
        let gaps = gaps(d);
        if !gaps.is_empty() {
            context.push_str(&format!(" ({})", gaps.join(", ")))
        }
    }
    context.push_str(&format!(
        "\n{} missing buyers  ·  {} unclassified payments",
        number("unknownBuyers"),
        number("unknown")
    ));
    // Only link validated public transaction hashes. Several purchases
    // can share a transaction and only a few examples fit on the card.
    let links = d["unverified"]
        .as_array()
        .into_iter()
        .flatten()
        .take(3)
        .filter_map(|pair| {
            let (id, name) = match pair[0].as_str()? {
                "matic" => (137, "Polygon"),
                "ethereum" => (1, "Ethereum"),
                _ => return None,
            };
            let hash = pair[1].as_str().filter(|v| v.len() == 66)?;
            alerts::tx_ref(Some(id), Some(hash))
                .map(|link| link.replace("|tx>", &format!("|{name} {} ↗>", &hash[..8])))
        })
        .collect::<Vec<_>>();
    if !links.is_empty() {
        context.push_str(&format!("\nReview  {}", links.join("  ·  ")));
    }

    Some(context)
}

// A review describes a public post, not another purchase. Store neither payer
// details nor the public message in this separate, private notification.
pub(super) fn review(s: &Settings, rows: &[Event], now: i64) -> Option<Event> {
    let head = rows.first()?;
    let text = match head.kind.as_str() {
        "daily_summary" => recap_review(&head.data)?,
        "sale" => {
            let mut notices = Vec::new();
            for e in rows {
                let mut issues = Vec::new();
                if e.wallet().is_none() {
                    issues.push("Missing buyer".into())
                }
                if matches!(e.field("method"), "" | "unknown") {
                    issues.push("Missing payment".into())
                }
                if now - e.occurred >= super::FRESH {
                    issues.push(format!("{} min after block", (now - e.occurred) / 60));
                }
                if issues.is_empty() {
                    continue;
                }
                let name = e.data["lines"]
                    .get(0)
                    .map(|l| sale_item(s, e, l))
                    .filter(|label| label.chars().count() <= 380)
                    .unwrap_or_else(|| "Sale".into());
                let chain = if e.field("network") == "matic" {
                    "Polygon"
                } else {
                    "Ethereum"
                };
                let time = chrono::DateTime::from_timestamp(e.occurred, 0)?
                    .format("%Y-%m-%d %H:%M:%S")
                    .to_string();
                notices.push(format!(
                    "{}  ·  {}  ·  {time}{}",
                    name,
                    issues.join("  ·  "),
                    tx(e, chain)
                ));
            }
            if notices.is_empty() {
                return None;
            }
            notices.join("\n")
        }
        _ => return None,
    };
    Some(Event {
        kind: "activity_review".into(),
        identity: format!("activity_review:{}", head.batch?),
        occurred: now,
        due: now,
        data: json!({"review":text}),
        batch: None,
    })
}

pub(super) fn remove_thumbnails(body: &mut Value) -> bool {
    let mut removed = false;
    if let Some(blocks) = body["blocks"].as_array_mut() {
        for block in blocks {
            if block["accessory"]["type"] == "image"
                && let Some(section) = block.as_object_mut()
            {
                section.remove("accessory");
                removed = true;
            }
        }
    }
    removed
}

pub(super) fn render(s: &Settings, rows: &[Event]) -> Value {
    render_at(s, rows, chrono::Utc::now().timestamp())
}

pub(super) fn render_at(s: &Settings, rows: &[Event], now: i64) -> Value {
    let head = &rows[0];
    let delayed =
        (!head.sale() && head.lifetime() > super::FRESH && now - head.occurred >= super::FRESH)
            .then(|| chrono::DateTime::from_timestamp(head.occurred, 0))
            .flatten()
            .map(|at| {
                let time = at.format("%Y-%m-%d %H:%M:%S");
                format!("Delayed · {time} UTC")
            });
    if head.kind == "daily_financial" {
        let report = super::super::daily_summary::message(&head.data);
        let text = match delayed {
            Some(label) => format!("{label}\n{report}"),
            None => report,
        };
        return json!({"channel":s.channels[1],"text":text,
            "unfurl_links":false,"unfurl_media":false,"parse":"none"});
    }
    let mut blocks = match head.kind.as_str() {
        "sale" => sales::blocks(
            s,
            rows,
            crate::mana::feed_rate::current()
                .and_then(Result::ok)
                .map(|r| r.rate),
        ),
        "daily_summary" => recap(&head.data),
        "collection" => vec![
            json!({"type":"section","text":{"type":"mrkdwn","text":collection(s,head),"verbatim":true}}),
        ],
        _ => {
            let (title, text, context) = details(s, head);
            vec![
                json!({"type":"header","text":{"type":"plain_text","text":title}}),
                json!({"type":"section","text":{"type":"mrkdwn","text":text,"verbatim":true}}),
                json!({"type":"context","elements":[{"type":"mrkdwn","text":context,"verbatim":true}]}),
            ]
        }
    };
    if let Some(label) = delayed {
        blocks.insert(
            0,
            json!({"type":"context","elements":[{"type":"plain_text","text":label}]}),
        );
    }
    let fallback = blocks
        .iter()
        .flat_map(|b| {
            std::iter::once(&b["text"]).chain(
                ["fields", "elements"]
                    .into_iter()
                    .flat_map(|k| b[k].as_array().into_iter().flatten()),
            )
        })
        .filter_map(|v| v["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n");
    // Accessible fallback retains labels only, without rich-link targets.
    let mut plain = String::new();
    for (i, part) in fallback.split('<').enumerate() {
        if i == 0 {
            plain.push_str(part)
        } else if let Some((_, tail)) = part.split_once('|') {
            plain.push_str(&tail.replacen('>', "", 1))
        }
    }
    let plain: String = plain.chars().take(4000).collect();
    json!({"channel":s.channels[usize::from(head.private())],"text":plain,"blocks":blocks,"unfurl_links":false,"unfurl_media":false,"parse":"none"})
}
