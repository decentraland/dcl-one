//! Display-only evidence from the Polygon Credits managers outside this
//! node. The receipt gives MANA coverage, never the number of Credits
//! debited in the upstream ledger. Do not feed salts into settlement.
use super::chain;
use crate::chain_index::rpc::RpcLog;
use crate::credits::usage;
use crate::market::{chain_walk::ChainNet, listings, sale_fold, trade_events};
use crate::{policy_entry, types::ChainId};
use alloy_primitives::{Address, U256};
use serde_json::{Value, json};
use std::collections::HashSet;

pub(super) fn manager(address: &str) -> bool {
    address.parse::<Address>().is_ok_and(|a| {
        policy_entry::is_credits_manager(ChainId::POLYGON, a)
            && policy_entry::SHARED_UPSTREAM_MANAGERS.contains(&a)
    })
}

pub(super) fn topic(log: &RpcLog, signature: &str) -> bool {
    log.topics
        .first()
        .is_some_and(|t| t.eq_ignore_ascii_case(signature))
}

pub(super) struct Payment {
    pub buyer: String,
    covered: U256,
    extra: U256,
}

// Round the gross once at display precision and apportion the last
// ten-thousandth to the larger remainder. Never change the ledger amounts.
fn display_amounts(covered: U256, extra: U256) -> (String, String) {
    let step = U256::from(100_000_000_000_000u64);
    let (a, b) = (covered % step, extra % step);
    let units = (a + b + step / U256::from(2)) / step;
    let format_part = |wei: U256, up: bool| {
        let rounded = wei / step + U256::from(u8::from(up));
        if rounded.is_zero() && !wei.is_zero() {
            return "<0.0001".to_owned();
        }
        let scale = U256::from(10_000);
        let digits = format!("{}.{:04}", rounded / scale, rounded % scale);
        digits
            .trim_end_matches('0')
            .trim_end_matches('.')
            .to_owned()
    };
    (
        format_part(covered, units > U256::ONE || (units == U256::ONE && a >= b)),
        format_part(extra, units > U256::ONE || (units == U256::ONE && b > a)),
    )
}

impl Payment {
    pub(super) fn apply(self, data: &mut Value) {
        let (covered, extra) = display_amounts(self.covered, self.extra);
        let mut payment = format!("Credits ({covered} MANA equivalent)");
        // The local Credits methods fence financial handoff, even on older
        // senders. An external debit can only contribute to the public recap.
        let method = if self.extra.is_zero() {
            "sharedCredits"
        } else {
            payment.push_str(&format!(" + {extra} MANA"));
            "sharedCreditsWithMana"
        };
        data["method"] = json!(method);
        // The source debit of a bridged NAME can differ from the registration fee.
        data["paidWei"] = json!((self.covered + self.extra).to_string());
        data["payment"] = json!(payment);
        data["address"] = json!(self.buyer);
    }
}

// One external call, one matching total, and all its individual debits.
// A receipt-wide sum cannot price one purchase in a multi-call.
pub(super) fn payment(logs: &[RpcLog], payer: &str, gross: U256, after: usize) -> Option<Payment> {
    if !manager(payer) || gross.is_zero() {
        return None;
    }
    let mut total = None;
    let mut sum = U256::ZERO;
    let mut sender = None;
    let mut ids = HashSet::new();
    for (pos, log) in logs.iter().enumerate() {
        if !topic(log, usage::CREDIT_USED_TOPIC) && !topic(log, usage::CREDITS_USED_TOPIC) {
            continue;
        }
        if pos <= after || total.is_some() || !log.address.eq_ignore_ascii_case(payer) {
            return None;
        }
        if topic(log, usage::CREDITS_USED_TOPIC) {
            let transferred = log.data.strip_prefix("0x")?.get(..64)?;
            if U256::from_str_radix(transferred, 16).ok()? != gross {
                return None;
            }
            total = Some(chain::split(log, payer)?);
        } else {
            let debit = usage::decode_log(log).ok()?;
            if !ids.insert(debit.credit_id) || sender.as_ref().is_some_and(|s| s != &debit.sender) {
                return None;
            }
            sender = Some(debit.sender);
            sum = sum.checked_add(debit.value_wei.parse().ok()?)?;
        }
    }
    let (buyer, covered, extra) = total?;
    if sender? != buyer
        || covered.is_zero()
        || sum != covered
        || covered.checked_add(extra)? != gross
    {
        return None;
    }
    Some(Payment {
        buyer,
        covered,
        extra,
    })
}

pub(super) fn sale(logs: &[RpcLog], payer: &str, gross: U256) -> Option<Payment> {
    let mut venues = logs
        .iter()
        .enumerate()
        .filter(|(_, l)| sale_fold::venue_event(ChainNet::Matic, l).is_some());
    let (pos, _) = venues.next()?;
    if venues.next().is_some() {
        return None;
    }
    payment(logs, payer, gross, pos)
}

// Only full coverage can be assigned to individual trades without knowing
// how the wallet apportioned a mixed payment. Bind every sibling to the
// manager and recipient, then report only the anchored execution's gross.
pub(super) fn primary_group(
    logs: &[RpcLog],
    payer: &str,
    gross: U256,
    index: i32,
) -> Option<Payment> {
    let mana = listings::mana_token(137)?;
    let mut total = U256::ZERO;
    let mut recipient = None;
    let mut target = None;
    let mut last = None;
    let mut count = 0;
    for (pos, log) in logs.iter().enumerate() {
        let Some(kind) = sale_fold::venue_event(ChainNet::Matic, log) else {
            continue;
        };
        if kind != "trade" {
            return None;
        }
        let trade = trade_events::decode_log(log, 0).ok()??;
        let assets = trade.assets?;
        let [item] = assets["sent"].as_array()?.as_slice() else {
            return None;
        };
        let [price] = assets["received"].as_array()?.as_slice() else {
            return None;
        };
        let to = item["beneficiary"].as_str()?;
        let amount = price["value"].as_str()?.parse::<U256>().ok()?;
        if trade.caller != payer
            || item["assetType"] != "4"
            || !matches!(price["assetType"].as_str()?, "1" | "2")
            || price["contractAddress"] != mana
            || amount.is_zero()
            || recipient.as_deref().is_some_and(|prior| prior != to)
        {
            return None;
        }
        recipient = Some(to.to_owned());
        total = total.checked_add(amount)?;
        if trade.log_index == index && target.replace(amount).is_some() {
            return None;
        }
        last = Some(pos);
        count += 1;
    }
    if count < 2 || target? != gross {
        return None;
    }
    let mut paid = payment(logs, payer, total, last?)?;
    if !paid.extra.is_zero() || paid.buyer != recipient? {
        return None;
    }
    paid.covered = gross;
    Some(paid)
}

#[cfg(test)]
pub(super) mod fixtures {
    use super::*;
    #[test]
    fn displayed_parts_add_up_at_four_decimal_places() {
        let cases = [
            (85_178_460, 14_821_540, "85.1785", "14.8215"),
            (85_178_440, 14_821_560, "85.1784", "14.8216"),
            (85_178_450, 14_821_550, "85.1785", "14.8215"),
            (999_999, 999_999, "1", "1"),
            (1_000_100, 0, "1.0001", "0"),
            (1, 1, "<0.0001", "<0.0001"),
        ];
        for (a, b, covered, extra) in cases {
            let wei = |v: u64| U256::from(v) * U256::from(1_000_000_000_000u64);
            assert_eq!(
                display_amounts(wei(a), wei(b)),
                (covered.to_owned(), extra.to_owned())
            );
        }
    }

    pub(crate) const MANAGER: &str = "0x8b3a40ca1b6f5cafc99d112a4d02e897d1fd8cc5";
    pub(crate) const BUYER: &str = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    pub(crate) const PRICE: u128 = 20_000_000_000_000_000_000;
    pub(crate) fn log(i: u64, address: &str, topics: &[String], data: &str) -> RpcLog {
        serde_json::from_value(
            json!({"address":address,"blockNumber":"0x1","logIndex":format!("0x{i:x}"),
         "transactionHash":format!("0x{:064x}",42),"topics":topics,"data":data}),
        )
        .unwrap()
    }
    pub(crate) fn debits(gross: u128, covered: u128) -> [RpcLog; 2] {
        let buyer = format!("0x{:0>64}", &BUYER[2..]);
        [
            log(
                2,
                MANAGER,
                &[
                    usage::CREDIT_USED_TOPIC.into(),
                    buyer.clone(),
                    format!("0x{:064x}", 4),
                ],
                &format!("0x{gross:064x}{:064x}{:064x}{covered:064x}", 999, 9),
            ),
            log(
                3,
                MANAGER,
                &[usage::CREDITS_USED_TOPIC.into(), buyer],
                &format!("0x{gross:064x}{covered:064x}"),
            ),
        ]
    }
}
