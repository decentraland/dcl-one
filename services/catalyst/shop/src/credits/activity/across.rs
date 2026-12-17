//! Connect a single Ethereum NameBought to its Polygon payment through
//! the two Across SpokePools. Never use a bridge address as the buyer.
use super::{chain, shared_credits};
use crate::chain_index::rpc::{Rpc, RpcLog, hex_to_i64};
use crate::credits::name_route::route::POLYGON_TO_ETHEREUM as PINS;
use crate::market::{chain_walk::ChainNet, ethereum_sales, sale_fold};
use crate::{policy_entry, types::ChainId};
use alloy_primitives::{Address, B256, U256, address, keccak256};
use alloy_sol_types::{SolEvent, sol};
use serde_json::{Value, json};

const NAME_TREASURY: Address = address!("0x9a6ebe7e2a7722f8200d0ffb63a1f6406a0d7dce");
const POOL: Address = address!("0x5c7bcd6e7de5423a257d81b442095a1a6ced35c5");

sol! {
    struct Execution {
        bytes32 updatedRecipient;
        bytes32 updatedMessageHash;
        uint256 updatedOutputAmount;
        uint8 fillType;
    }
    event FilledRelay(bytes32 inputToken, bytes32 outputToken, uint256 inputAmount,
        uint256 outputAmount, uint256 repaymentChainId, uint256 indexed originChainId,
        uint256 indexed depositId, uint32 fillDeadline, uint32 exclusivityDeadline,
        bytes32 exclusiveRelayer, bytes32 indexed relayer, bytes32 depositor,
        bytes32 recipient, bytes32 messageHash, Execution execution);
    event FundsDeposited(bytes32 inputToken, bytes32 outputToken, uint256 inputAmount,
        uint256 outputAmount, uint256 indexed destinationChainId, uint256 indexed depositId,
        uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityDeadline,
        bytes32 indexed depositor, bytes32 recipient, bytes32 exclusiveRelayer, bytes message);
    event Transfer(address indexed from, address indexed to, uint256 amount);
}

fn decode<E: SolEvent>(log: &RpcLog) -> Option<E> {
    let topics = log
        .topics
        .iter()
        .map(|t| t.parse::<B256>())
        .collect::<Result<Vec<_>, _>>()
        .ok()?;
    let data = alloy_primitives::hex::decode(log.data.strip_prefix("0x")?).ok()?;
    E::decode_raw_log_validate(topics, &data).ok()
}

fn one_event<E: SolEvent>(logs: &[RpcLog], contract: Address) -> Option<(usize, E)> {
    let mut found = logs.iter().enumerate().filter(|(_, l)| {
        l.address.parse::<Address>().ok() == Some(contract)
            && l.topics.first().and_then(|v| v.parse::<B256>().ok()) == Some(E::SIGNATURE_HASH)
    });
    let (i, l) = found.next()?;
    if found.next().is_some() {
        return None;
    }
    Some((i, decode(l)?))
}

fn fill(data: &Value, logs: &[RpcLog]) -> Option<FilledRelay> {
    let caller = data["caller"].as_str()?.parse::<Address>().ok()?;
    if caller != PINS.handler
        || data["broker"] == true
        || data["currency"].as_str()?.parse::<Address>().ok()? != PINS.ethereum_mana
    {
        return None;
    }
    let mut sales = logs
        .iter()
        .enumerate()
        .filter(|(_, l)| sale_fold::venue_event(ChainNet::Ethereum, l).is_some());
    let (name_pos, name) = sales.next()?;
    let (fill_pos, f) = one_event::<FilledRelay>(logs, POOL)?;
    if sales.next().is_some()
        || fill_pos >= name_pos
        || !name
            .address
            .eq_ignore_ascii_case(ethereum_sales::NAME_CONTROLLER)
        || f.originChainId != U256::from(PINS.origin_chain_id)
        || f.recipient != caller.into_word()
        || f.execution.updatedRecipient != f.recipient
        || f.execution.updatedMessageHash != f.messageHash
        || f.execution.updatedOutputAmount != f.outputAmount
        || f.inputToken != PINS.input_token.into_word()
        || f.outputToken != PINS.output_token.into_word()
        || !policy_entry::passthrough_executors(ChainId::POLYGON)
            .iter()
            .any(|a| a.into_word() == f.depositor)
    {
        return None;
    }
    // A refund after registration can leave the generic sale split unsettled.
    // Require the actual price transfer during this fill, before NameBought.
    let gross = data["gross"].as_str()?.parse::<U256>().ok()?;
    let transfers = logs[fill_pos + 1..name_pos]
        .iter()
        .filter(|l| l.address.parse::<Address>().ok() == Some(PINS.ethereum_mana))
        .filter_map(decode::<Transfer>)
        .filter(|t| t.from == caller && t.to == NAME_TREASURY && t.amount == gross);
    (gross != U256::ZERO && transfers.count() == 1).then_some(f)
}

fn origin(f: &FilledRelay, logs: &[RpcLog]) -> Option<shared_credits::Payment> {
    let (pos, d) = one_event::<FundsDeposited>(logs, PINS.spoke_pool)?;
    if d.destinationChainId != U256::from(PINS.destination_chain_id)
        || f.depositId != d.depositId
        || f.depositor != d.depositor
        || f.recipient != d.recipient
        || f.inputToken != d.inputToken
        || f.outputToken != d.outputToken
        || f.inputAmount != d.inputAmount
        || f.outputAmount != d.outputAmount
        || f.fillDeadline != d.fillDeadline
        || f.exclusivityDeadline != d.exclusivityDeadline
        || f.exclusiveRelayer != d.exclusiveRelayer
        || f.messageHash != keccak256(&d.message)
        || logs
            .iter()
            .any(|l| sale_fold::venue_event(ChainNet::Matic, l).is_some())
    {
        return None;
    }
    let mut funding = logs[..pos]
        .iter()
        .filter(|l| l.address.parse::<Address>().ok() == Some(PINS.swap_token))
        .filter_map(decode::<Transfer>)
        .filter(|t| {
            t.to.into_word() == d.depositor && shared_credits::manager(&format!("{:#x}", t.from))
        });
    let t = funding.next()?;
    if funding.next().is_some() {
        return None;
    }
    shared_credits::payment(logs, &format!("{:#x}", t.from), t.amount, pos)
}

async fn lookup(rpc: &Rpc<'_>, f: &FilledRelay) -> Option<shared_credits::Payment> {
    let (tip, _) = chain::checked_tip(rpc, ChainNet::Matic).await.ok()?;
    // One bounded, indexed deposit lookup. Never search the full history.
    let from = tip.number.saturating_sub(2047);
    let (found, _, _) = rpc
        .get_logs_bounded(
            from,
            tip.number,
            &json!(PINS.spoke_pool),
            &json!([
                FundsDeposited::SIGNATURE_HASH,
                B256::from(U256::from(PINS.destination_chain_id)),
                B256::from(f.depositId),
                f.depositor
            ]),
            1,
        )
        .await
        .ok()?;
    let [log] = found.as_slice() else { return None };
    let number = u64::try_from(hex_to_i64(&log.block_number)?).ok()?;
    if !(from..=tip.number).contains(&number) {
        return None;
    }
    let hash = log.transaction_hash.as_deref()?;
    let (header, answer) = tokio::join!(
        rpc.block_header(number),
        rpc.call("eth_getTransactionReceipt", json!([hash]))
    );
    let header = header.ok()?;
    if header.number != number || log.block_hash.as_deref() != Some(&header.hash) {
        return None;
    }
    let logs = chain::receipt(
        &answer.ok()?["result"],
        hash,
        i64::try_from(number).ok()?,
        &header.hash,
    )
    .ok()?;
    origin(f, &logs)
}

pub(super) async fn registration(rpc: &Rpc<'_>, data: &mut Value, logs: &[RpcLog]) {
    let Some(f) = fill(data, logs) else { return };
    // A missing origin proof must not suppress the confirmed registration.
    if let Ok(Some(payment)) =
        tokio::time::timeout(std::time::Duration::from_secs(2), lookup(rpc, &f)).await
    {
        payment.apply(data);
    }
}

#[cfg(test)]
mod tests {
    use super::super::shared_credits::fixtures::*;
    use super::*;

    fn event<E: SolEvent>(i: u64, address: Address, e: E) -> RpcLog {
        let topics: Vec<String> = e
            .encode_log_data()
            .topics()
            .iter()
            .map(|t| format!("{t:#x}"))
            .collect();
        log(
            i,
            &format!("{address:#x}"),
            &topics,
            &alloy_primitives::hex::encode_prefixed(e.encode_data()),
        )
    }

    #[test]
    fn one_name_links_to_the_original_polygon_deposit_only() {
        let executor = policy_entry::passthrough_executors(ChainId::POLYGON)[1];
        let value = PRICE * 5;
        let msg = alloy_primitives::Bytes::from_static(b"registration");
        let id = U256::from(42);
        let deposit = FundsDeposited {
            inputToken: PINS.input_token.into_word(),
            outputToken: PINS.output_token.into_word(),
            inputAmount: U256::from(6),
            outputAmount: U256::from(5),
            destinationChainId: U256::from(1),
            depositId: id,
            quoteTimestamp: 1,
            fillDeadline: 100,
            exclusivityDeadline: 2,
            depositor: executor.into_word(),
            recipient: PINS.handler.into_word(),
            exclusiveRelayer: B256::ZERO,
            message: msg,
        };
        let relay = FilledRelay {
            inputToken: deposit.inputToken,
            outputToken: deposit.outputToken,
            inputAmount: deposit.inputAmount,
            outputAmount: deposit.outputAmount,
            repaymentChainId: U256::from(137),
            originChainId: U256::from(137),
            depositId: id,
            fillDeadline: 100,
            exclusivityDeadline: 2,
            exclusiveRelayer: B256::ZERO,
            relayer: B256::ZERO,
            depositor: deposit.depositor,
            recipient: deposit.recipient,
            messageHash: keccak256(&deposit.message),
            execution: Execution {
                updatedRecipient: deposit.recipient,
                updatedMessageHash: keccak256(&deposit.message),
                updatedOutputAmount: deposit.outputAmount,
                fillType: 0,
            },
        };
        let mut eth = vec![
            event(0, POOL, relay),
            event(
                1,
                PINS.ethereum_mana,
                Transfer {
                    from: PINS.handler,
                    to: NAME_TREASURY,
                    amount: U256::from(value),
                },
            ),
            log(
                2,
                ethereum_sales::NAME_CONTROLLER,
                &[ethereum_sales::TOPIC_NAME_BOUGHT.into()],
                "0x",
            ),
        ];
        let mut polygon = vec![
            event(
                0,
                PINS.swap_token,
                Transfer {
                    from: MANAGER.parse().unwrap(),
                    to: executor,
                    amount: U256::from(value),
                },
            ),
            event(1, PINS.spoke_pool, deposit),
        ];
        polygon.extend(debits(value, value));
        let mut data = json!({"caller":PINS.handler,"currency":PINS.ethereum_mana,"gross":value.to_string(),"settled":false});
        let mut f = fill(&data, &eth).unwrap();
        origin(&f, &polygon).unwrap().apply(&mut data);
        assert_eq!(data["payment"], "Credits (100 MANA equivalent)");
        assert_eq!(data["address"], BUYER);
        assert!(data.get("funding").is_none());
        f.depositId += U256::from(1);
        assert!(origin(&f, &polygon).is_none());
        f.depositId = id;
        f.messageHash = B256::ZERO;
        assert!(origin(&f, &polygon).is_none());
        let f = fill(&data, &eth).unwrap();
        assert!(origin(&f, &polygon[1..]).is_none());
        polygon.push(polygon[1].clone());
        assert!(origin(&f, &polygon).is_none());
        assert!(fill(&data, &eth[1..]).is_none());
        eth.push(eth[2].clone());
        assert!(fill(&data, &eth).is_none());
        eth.pop();
        eth[0].address = BUYER.to_owned();
        assert!(fill(&data, &eth).is_none());
    }
}
