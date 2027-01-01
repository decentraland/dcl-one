use super::{Event, Settings, alerts};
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
    let Some(payer) = e.wallet() else { return who };
    if !matches!(
        e.field("method"),
        "MANA" | "Credits" | "Credits + MANA" | "sharedCredits" | "sharedCreditsWithMana"
    ) {
        return who;
    }
    let mut text = format!("Paid by {who}");
    // The financial beneficiary ("recipient") need not receive the asset.
    if let [line] = lines
        && let Some(delivered) = line["deliveredTo"]
            .as_str()
            .and_then(super::super::usage::normalize_address)
        && delivered != payer
        && !manager(s, &delivered)
    {
        let to = account(s, &delivered, e.field("deliveryProfile"));
        text.push_str(&format!("  ·  Received by {to}"));
    }
    text
}

fn sale(s: &Settings, e: &Event) -> (String, Value) {
    let lines = e.data["lines"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let mut names = lines
        .iter()
        .take(3)
        .map(|l| sale_item(s, e, l))
        .collect::<Vec<_>>()
        .join(", ");
    if lines.len() > 3 {
        names.push_str(&format!(" +{} more", lines.len() - 3))
    }
    let kind = if lines.len() == 1 {
        lines[0]["label"].as_str().unwrap_or("Item")
    } else {
        "Bundle"
    };
    if names.is_empty() {
        names = safe(kind, 24)
    }
    let network = if e.field("network") == "matic" {
        "Polygon"
    } else {
        "Ethereum"
    };
    let price = safe(e.field("payment"), 100);
    let emoji = match kind {
        "NAME" => "🏷️",
        "LAND" => "🌎",
        "Emote" => "💃",
        "Wearable" => "🧥",
        _ => "🛍️",
    };
    let mut meta = safe(kind, 24);
    let surface = safe(e.field("surface"), 24);
    if !surface.is_empty() {
        meta.push_str(&format!("  ·  {surface}"));
    }
    let mut image = None;
    if let [line] = lines
        && let Some(contract) = line["contract"]
            .as_str()
            .and_then(super::super::usage::normalize_address)
    {
        if let Some(collection) = line["collection"].as_str().filter(|v| !v.is_empty()) {
            let label = safe(collection, 32);
            meta.push_str(&format!(
                "  ·  <{}/shop/collection/{contract}|{label}>",
                s.site
            ));
        }
        // Only a catalogue item identifies a thumbnail. A token id identifies a copy.
        if e.field("network") == "matic"
            && matches!(kind, "Emote" | "Wearable")
            && let Some(id) = numeric_id(line, "item")
        {
            let url = format!(
                "{}/lambdas/collections/contents/urn:decentraland:matic:collections-v2:{contract}:{id}/thumbnail",
                s.site
            );
            image = Some(
                json!({"type":"image","image_url":url,"alt_text":format!("{kind} thumbnail")}),
            );
        }
    }
    meta.push_str(origin(e));
    let transaction = tx(e, &format!("{network} ↗"));
    if transaction.is_empty() {
        meta.push_str(&format!("  ·  {network}"));
    } else {
        meta.push_str(&transaction);
    }
    let people = parties(s, e, lines);
    let text = format!("{emoji} {names}  ·  *{price}*\n{people}\n{meta}");
    let mut block = json!({"type":"section","text":{"type":"mrkdwn","text":text,"verbatim":true}});
    if let Some(image) = image {
        block["accessory"] = image;
    }
    (text, block)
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
        "collection" => {
            let title = safe(e.field("name"), 64);
            let name = if let Some(contract) =
                super::super::usage::normalize_address(e.field("contract"))
            {
                format!("<{}/shop/collection/{contract}|{title}>", s.site)
            } else {
                title
            };
            let counts = if d["completeCounts"] == true {
                format!(
                    "*{} wearables*  ·  *{} emotes*",
                    number("wearables"),
                    number("emotes")
                )
            } else {
                format!("*{} items*", number("count"))
            };
            (
                "🎨 Collection published".into(),
                format!("{name} by {who}\n{counts}"),
                format!(
                    "{}{}",
                    if e.field("network") == "matic" {
                        "Polygon"
                    } else {
                        "Ethereum"
                    },
                    tx(e, "View transaction")
                ),
            )
        }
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
        _ => {
            let items = d["items"].as_object().into_iter().flatten();
            let total: u64 = items.clone().filter_map(|(_, n)| n.as_u64()).sum();
            let items = items
                .map(|(k, v)| format!("{v} {}", safe(k, 20)))
                .collect::<Vec<_>>()
                .join("  ·  ");
            let mut context = if d["incomplete"] == true {
                let gaps = d["coverageGaps"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .map(|name| safe(name, 32))
                    .take(10)
                    .collect::<Vec<_>>()
                    .join(", ");
                let mut label = "⚠️ Incomplete chain coverage".to_string();
                if !gaps.is_empty() {
                    label.push_str(&format!(" ({gaps})"));
                }
                label
            } else {
                "Confirmed activity".to_string()
            };
            if number("unknownBuyers") > 0 {
                context.push_str(&format!("  ·  Buyer unknown × {}", number("unknownBuyers")));
            }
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
            (
                format!("📊 Shop recap for {}", e.field("day")),
                format!(
                    "*{} purchases*  ·  *{total} items*  ·  {} known buyers  ·  {} collections\n*Items sold*  {}\n*Payments*  {} MANA only  ·  {} Credits only  ·  {} Credits + MANA  ·  {} other  ·  {} unclassified\n*Stripe*  {} packs sold  ·  {} USD gross\n*Reversals*  {}  ·  {} USD",
                    number("sales"),
                    number("buyers"),
                    number("collections"),
                    if items.is_empty() { "None" } else { &items },
                    number("mana"),
                    number("credits"),
                    number("split"),
                    number("other"),
                    number("unknown"),
                    number("packs"),
                    cents(number("gross")),
                    number("reversals"),
                    cents(number("reversed"))
                ),
                context,
            )
        }
    }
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
    let delayed = (head.lifetime() > super::FRESH && now - head.occurred >= super::FRESH)
        .then(|| chrono::DateTime::from_timestamp(head.occurred, 0))
        .flatten()
        .map(|at| {
            let time = at.format("%Y-%m-%d %H:%M:%S");
            if head.sale() {
                format!(
                    "Delayed · {} min since block · {time} UTC",
                    (now - head.occurred) / 60
                )
            } else {
                format!("Delayed · {time} UTC")
            }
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
    let mut blocks = Vec::new();
    let mut fallback = String::new();
    if let Some(label) = delayed {
        blocks.push(json!({"type":"context","elements":[{"type":"plain_text","text":label}]}));
        fallback.push_str(&label);
        fallback.push('\n');
    }
    if head.sale() {
        for e in rows {
            let (text, block) = sale(s, e);
            if !fallback.is_empty() && !fallback.ends_with('\n') {
                fallback.push('\n');
            }
            fallback.push_str(&text);
            blocks.push(block);
        }
    } else {
        let (title, text, context) = details(s, head);
        blocks.push(json!({"type":"header","text":{"type":"plain_text","text":title}}));
        blocks.push(json!({"type":"section","text":{"type":"mrkdwn","text":text,"verbatim":true}}));
        blocks.push(
            json!({"type":"context","elements":[{"type":"mrkdwn","text":context,"verbatim":true}]}),
        );
        fallback.push_str(&format!("{title}\n{text}\n{context}"));
    }
    // Accessible fallback retains labels only, without rich-link targets.
    let mut plain = String::new();
    for (i, part) in fallback.split('<').enumerate() {
        if i == 0 {
            plain.push_str(part)
        } else if let Some((_, tail)) = part.split_once('|') {
            plain.push_str(&tail.replacen('>', "", 1))
        }
    }
    json!({"channel":s.channels[usize::from(head.private())],"text":plain,"blocks":blocks,"unfurl_links":false,"unfurl_media":false,"parse":"none"})
}
