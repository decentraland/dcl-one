//! Display-only evidence from the Polygon Credits managers outside this
//! node. The receipt gives MANA coverage, never the number of Credits
//! debited in the upstream ledger. Do not feed salts into settlement.
use super::{alerts, chain};
use crate::chain_index::rpc::RpcLog;
use crate::credits::usage;
use crate::market::{chain_walk::ChainNet, sale_fold};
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

impl Payment {
    pub(super) fn apply(self, data: &mut Value) {
        let amount = |wei: U256| {
            let text = alerts::mana(&wei.to_string());
            if text == "0" {
                "<0.0001".to_string()
            } else {
                text
            }
        };
        let mut payment = format!("Credits ({} MANA equivalent)", amount(self.covered));
        // The local Credits methods fence financial handoff, even on older
        // senders. An external debit can only contribute to the public recap.
        let method = if self.extra.is_zero() {
            "sharedCredits"
        } else {
            payment.push_str(&format!(" + {} MANA", amount(self.extra)));
            "sharedCreditsWithMana"
        };
        data["method"] = json!(method);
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

#[cfg(test)]
pub(super) mod fixtures {
    use super::*;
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
