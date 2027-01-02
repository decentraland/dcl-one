//! Present a reserved batch without changing its membership or payment evidence.
use super::{Event, ManaUsdRate, Settings, Value, alerts, json};
use alloy_primitives::U256;

fn amount(e: &Event) -> Option<U256> {
    let key = match e.field("method") {
        "MANA" | "Credits" | "Credits + MANA" => "gross",
        "sharedCredits" | "sharedCreditsWithMana" => "paidWei",
        _ => return None,
    };
    U256::from_str_radix(e.field(key), 10)
        .ok()
        .filter(|n| !n.is_zero())
}

fn estimate(wei: U256, rate: ManaUsdRate) -> Option<i64> {
    // One rounding at the cent, independent of the displayed MANA precision.
    let scale = U256::from(10).pow(U256::from(16 + rate.decimals()));
    let scaled = wei
        .checked_mul(rate.rate())?
        .checked_add(scale / U256::from(2))?;
    (scaled / scale).try_into().ok()
}

fn price(wei: U256, rate: Option<ManaUsdRate>) -> String {
    let step = U256::from(10_000_000_000_000_000u64);
    let cents = wei / step + U256::from(u8::from(wei % step >= step / U256::from(2)));
    let mana = match i64::try_from(cents) {
        Ok(0) => "&lt;0.01".into(),
        Ok(n) => alerts::usd(n)
            .trim_start_matches('$')
            .trim_end_matches(".00")
            .to_owned(),
        Err(_) => alerts::mana(&wei.to_string()),
    };
    let usd = match rate.and_then(|r| estimate(wei, r)) {
        Some(0) => " (&lt;$0.01)".into(),
        Some(n) => format!(" (≈ {})", alerts::usd(n)),
        None => String::new(),
    };
    format!("*{mana} MANA*{usd}")
}

fn payment(e: &Event) -> String {
    match e.field("method") {
        "sharedCredits" => "*Credits*".into(),
        "MANA" => "*MANA*".into(),
        _ => super::safe(e.field("payment"), 100),
    }
}

fn lines(e: &Event) -> &[Value] {
    e.data["lines"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
}

fn icon(line: &Value) -> &'static str {
    match line["label"].as_str() {
        Some("NAME") => "🏷️",
        Some("LAND") => "🌎",
        Some("Emote") => "💃",
        Some("Wearable") => "🧥",
        _ => "🛍️",
    }
}

fn registration(e: &Event) -> bool {
    e.field("venue") == "name_fee" && e.field("network") == "ethereum"
}

fn network(e: &Event) -> &'static str {
    if e.field("network") == "matic" {
        "Polygon"
    } else {
        "Ethereum"
    }
}

fn section(text: String) -> Value {
    json!({"type":"section","text":{"type":"mrkdwn","text":text,"verbatim":true}})
}

fn single(s: &Settings, e: &Event, rate: Option<ManaUsdRate>) -> Value {
    let lines = lines(e);
    let mut names = lines
        .iter()
        .take(3)
        .map(|l| super::sale_item(s, e, l))
        .collect::<Vec<_>>()
        .join(", ");
    if lines.len() > 3 {
        names.push_str(&format!(" +{} more", lines.len() - 3));
    }
    if names.is_empty() {
        names = "Shop item".into()
    }
    let one = lines.len() == 1;
    let emoji = if one { icon(&lines[0]) } else { "🛍️" };
    let mut meta = Vec::new();
    let mut image = None;
    let mut title = if registration(e) {
        if e.wallet().is_some() {
            format!("{} registered {names}", super::person(s, e))
        } else {
            format!("{names} was registered")
        }
    } else if one && lines[0]["label"] == "LAND" {
        if e.wallet().is_some() {
            meta.push(format!("Buyer {}", super::person(s, e)));
        }
        format!("*LAND sold*\n{names}")
    } else if e.wallet().is_some() && amount(e).is_some() && super::recipient(s, e, lines).is_none()
    {
        format!("{} bought {names}", super::person(s, e))
    } else {
        if e.wallet().is_some() {
            meta.push(super::parties(s, e, lines));
        }
        format!("{names} sold")
    };
    if let Some(wei) = amount(e) {
        title.push_str(&format!("  ·  {}", price(wei, rate)));
        meta.push(payment(e));
    } else if !matches!(e.field("method"), "" | "unknown") {
        title.push_str(&format!("  ·  *{}*", super::safe(e.field("payment"), 100)));
    }
    if !registration(e) && !e.field("surface").is_empty() {
        meta.push(super::safe(e.field("surface"), 24));
    }
    if let [line] = lines
        && let Some(contract) = line["contract"]
            .as_str()
            .and_then(crate::credits::usage::normalize_address)
        && e.field("network") == "matic"
        && let Some(kind @ ("Emote" | "Wearable")) = line["label"].as_str()
        && let Some(id) = super::numeric_id(line, "item")
    {
        let url = format!(
            "{}/lambdas/collections/contents/urn:decentraland:matic:collections-v2:{contract}:{id}/thumbnail",
            s.site
        );
        image =
            Some(json!({"type":"image","image_url":url,"alt_text":format!("{kind} thumbnail")}));
    }
    let mut text = format!("{emoji} {title}");
    let chain = network(e);
    let transaction = super::tx(e, &format!("{chain} ↗"));
    if !meta.is_empty() {
        text.push('\n');
        text.push_str(&meta.join("  ·  "));
    }
    text.push_str(super::origin(e));
    if transaction.is_empty() {
        text.push_str(&format!("  ·  {chain}"));
    } else {
        text.push_str(&transaction);
    }
    let mut block = section(text);
    if let Some(image) = image {
        block["accessory"] = image;
    }
    block
}

fn comparable(s: &Settings, e: &Event) -> bool {
    let [line] = lines(e) else { return false };
    e.wallet().is_some()
        && amount(e).is_some()
        && !e.data["window"].is_null()
        && (registration(e) || matches!(line["label"].as_str(), Some("Wearable" | "Emote")))
        && super::recipient(s, e, lines(e)).is_none()
        && e.field("hash").len() == 66
        && !super::tx(e, "").is_empty()
}

fn group(s: &Settings, rows: &[&Event], rate: Option<ManaUsdRate>) -> Option<Value> {
    let first = rows[0];
    let n = rows.len();
    let total = rows
        .iter()
        .try_fold(U256::ZERO, |sum, e| sum.checked_add(amount(e)?))?;
    let what = if registration(first) {
        "registered"
    } else {
        "bought"
    };
    let noun = if registration(first) {
        "NAMEs"
    } else {
        "items"
    };
    let mut hashes = Vec::new();
    for e in rows {
        if !hashes.contains(&e.field("hash")) {
            hashes.push(e.field("hash"));
        }
    }
    let who = super::person(s, first);
    let line = &lines(first)[0];
    let same = !registration(first)
        && super::numeric_id(line, "item").is_some()
        && line["contract"]
            .as_str()
            .and_then(crate::credits::usage::normalize_address)
            .is_some()
        && rows.iter().all(|e| {
            let other = &lines(e)[0];
            ["contract", "item", "label", "name"]
                .iter()
                .all(|k| line[*k] == other[*k])
                && amount(e) == amount(first)
                && payment(e) == payment(first)
        });
    let mut text = if same {
        let mut unit = format!("{} each", price(amount(first)?, None));
        if first.field("method") != "MANA" {
            unit.push_str(&format!("  ·  {}", payment(first)));
        }
        format!(
            "{} {who} bought *{n} ×* {}  ·  {}\n{unit}",
            icon(line),
            super::sale_item(s, first, line),
            price(total, rate)
        )
    } else {
        let emoji = if registration(first) {
            "🏷️"
        } else {
            "🛍️"
        };
        let mut text = format!(
            "{emoji} {who} {what} *{n} {noun}*  ·  {}",
            price(total, rate)
        );
        for e in rows {
            let line = &lines(e)[0];
            text.push_str(&format!(
                "\n{} {}  ·  {}  ·  {}{}",
                icon(line),
                super::sale_item(s, e, line),
                price(amount(e)?, rate),
                payment(e),
                super::tx(e, "↗")
            ));
        }
        text.push_str(&format!(
            "\n{} transaction{}",
            hashes.len(),
            if hashes.len() == 1 { "" } else { "s" }
        ));
        text
    };
    if !registration(first) && !first.field("surface").is_empty() {
        text.push_str(&format!("  ·  {}", super::safe(first.field("surface"), 24)));
    }
    text.push_str(super::origin(first));
    text.push_str(&format!("  ·  {}", network(first)));
    if same {
        for (i, hash) in hashes.iter().enumerate() {
            let e = rows.iter().find(|e| e.field("hash") == *hash)?;
            text.push_str(&super::tx(e, &format!("Tx {} ↗", i + 1)));
        }
    }
    (text.chars().count() <= 3000).then(|| section(text))
}

pub(super) fn blocks(s: &Settings, rows: &[Event], rate: Option<ManaUsdRate>) -> Vec<Value> {
    let mut groups: Vec<Vec<&Event>> = Vec::new();
    for e in rows {
        if comparable(s, e)
            && let Some(group) = groups.iter_mut().find(|g| {
                let first = g[0];
                comparable(s, first)
                    && first.wallet() == e.wallet()
                    && first.data["window"] == e.data["window"]
                    && registration(first) == registration(e)
                    && ["network", "surface", "source"]
                        .iter()
                        .all(|k| first.field(k) == e.field(k))
            })
        {
            group.push(e);
        } else {
            groups.push(vec![e]);
        }
    }
    let mut blocks = Vec::new();
    for g in groups {
        if g.len() > 1
            && let Some(block) = group(s, &g, rate)
        {
            blocks.push(block);
        } else {
            blocks.extend(g.into_iter().map(|e| single(s, e, rate)));
        }
    }
    blocks
}
