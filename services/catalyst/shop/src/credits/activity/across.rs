//! Connect a single Ethereum NameBought to its Polygon payment through
//! the two Across SpokePools. Never use a bridge address as the buyer.
use super::{chain, shared_credits};
use crate::chain_index::rpc::{BlockHeader, Rpc, RpcLog, hex_to_i64};
use crate::credits::name_route::route::POLYGON_TO_ETHEREUM as PINS;
use crate::market::{chain_walk::ChainNet, ethereum_sales, sale_fold};
use crate::{policy_entry, types::ChainId};
use alloy_primitives::{Address, B256, U256, address, keccak256};
use alloy_sol_types::{SolEvent, sol};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::time::{Instant, timeout_at};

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

async fn lookup(
    rpc: &Rpc<'_>,
    f: &FilledRelay,
    tip: &BlockHeader,
    parent: Option<&str>,
) -> Option<shared_credits::Payment> {
    // One bounded, indexed deposit lookup. Never search the full history.
    let from = tip.number.saturating_sub(2047);
    let (found, _, _) = rpc
        .on_branch(Some(tip))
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
    if (number == tip.number && header != *tip)
        || (number.checked_add(1) == Some(tip.number)
            && !parent.is_some_and(|p| p.eq_ignore_ascii_case(&header.hash)))
    {
        return None;
    }
    let logs = chain::receipt(
        &answer.ok()?["result"],
        hash,
        i64::try_from(number).ok()?,
        &header.hash,
    )
    .ok()?;
    let payment = origin(f, &logs)?;
    // The finalized tag may advance. The original anchor must still be
    // canonical at its own height after fetching the receipt.
    let (again, link) = rpc.block_header_with_parent(tip.number).await.ok()?;
    if again != *tip
        || parent.is_some_and(|p| !link.as_deref().is_some_and(|l| l.eq_ignore_ascii_case(p)))
    {
        return None;
    }
    Some(payment)
}

pub(super) struct Pass<'a> {
    rpc: Rpc<'a>,
    until: Instant,
    tried: bool,
    anchor: Option<(BlockHeader, Option<String>)>,
}

impl<'a> Pass<'a> {
    pub(super) fn new(rpc: Rpc<'a>) -> Self {
        Self {
            rpc,
            // Reserve the final two seconds for consuming confirmed facts.
            until: Instant::now() + chain::SCAN_LIMIT - Duration::from_secs(2),
            tried: false,
            anchor: None,
        }
    }

    async fn payment(&mut self, f: &FilledRelay) -> Option<shared_credits::Payment> {
        if !self.tried {
            // Remember a failure even if the request gets cancelled.
            self.tried = true;
            self.anchor = chain::checked_tip(&self.rpc, ChainNet::Matic).await.ok();
        }
        let (tip, parent) = self.anchor.as_ref()?;
        lookup(&self.rpc, f, tip, parent.as_deref()).await
    }

    pub(super) async fn registration(&mut self, data: &mut Value, logs: &[RpcLog]) {
        let now = Instant::now();
        if now >= self.until {
            return;
        }
        let Some(f) = fill(data, logs) else { return };
        let deadline = self.until.min(now + Duration::from_secs(2));
        if let Ok(Some(payment)) = timeout_at(deadline, self.payment(&f)).await {
            payment.apply(data);
        }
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

    fn example() -> (Vec<RpcLog>, Vec<RpcLog>, Value) {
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
        let eth = vec![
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
        let data = json!({"caller":PINS.handler,"currency":PINS.ethereum_mana,"gross":value.to_string(),"settled":false,"method":"unknown","network":"ethereum"});
        (eth, polygon, data)
    }

    #[test]
    fn one_name_links_to_the_original_polygon_deposit_only() {
        let (mut eth, mut polygon, mut data) = example();
        let id = U256::from(42);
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

    use super::super::{
        Event, admit, handoff,
        tests::{config, simulated_live},
    };
    use crate::test_db::OwnDatabase;

    fn purchase(key: &str, data: Value, now: i64) -> Event {
        Event {
            identity: key.into(),
            kind: "sale".into(),
            occurred: now - 5,
            due: now,
            data,
            batch: None,
        }
    }

    #[tokio::test]
    async fn only_local_credits_block_the_next_sender() {
        let Some(db) = OwnDatabase::create("shop_external_handoff").await else {
            return;
        };
        let pool = &db.pool;
        let now = chrono::Utc::now().timestamp();
        let old = simulated_live(now - 10);
        let new = simulated_live(now);
        handoff(pool, &old, now).await.unwrap();
        let (eth, polygon, mut name) = example();
        origin(&fill(&name, &eth).unwrap(), &polygon)
            .unwrap()
            .apply(&mut name);
        assert_eq!(name["method"], "sharedCredits");
        admit(pool, &old, &purchase("name", name, now))
            .await
            .unwrap();
        let mut sale = json!({"network":"matic"});
        let mut logs = vec![log(
            1,
            "0xe38ef22abe871513555cba89adfe45ab4f548ada",
            &[crate::market::trade_events::TOPIC_TRADED.to_string()],
            "0x",
        )];
        logs.extend(debits(PRICE, PRICE / 2));
        shared_credits::sale(&logs, MANAGER, U256::from(PRICE))
            .unwrap()
            .apply(&mut sale);
        assert_eq!(sale["method"], "sharedCreditsWithMana");
        admit(pool, &old, &purchase("mixed", sale, now))
            .await
            .unwrap();
        let count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM credits.shop_activity WHERE live AND state='pending'",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        assert_eq!(count, 2);
        handoff(pool, &new, now).await.unwrap();
        let next = simulated_live(now + 1);
        for data in [
            json!({"method":"Credits"}),
            json!({"method":"Credits + MANA"}),
            json!({"method":"unknown","funding":{"salts":["pending"]}}),
        ] {
            let mut local = purchase("local", data, now);
            local.occurred = now;
            admit(pool, &new, &local).await.unwrap();
            assert!(
                handoff(pool, &next, now + 1)
                    .await
                    .unwrap_err()
                    .to_string()
                    .contains("drain outstanding")
            );
            sqlx::query("DELETE FROM credits.shop_activity WHERE identity='local'")
                .execute(pool)
                .await
                .unwrap();
        }
        db.drop().await;
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum View {
        Tip,
        WrongTip,
        Parent,
        WrongParent,
        Changed,
        Slow,
        Refused,
        NoTime,
    }

    async fn probe(view: View, pool: &sqlx::PgPool) {
        use std::sync::{Arc, Mutex};
        let (eth, polygon, data) = example();
        let hash = format!("0x{:064x}", 7);
        let other = format!("0x{:064x}", 8);
        let tx = format!("0x{:064x}", 42);
        let logs: Vec<_> = polygon
            .iter()
            .map(|l| {
                json!({"address":l.address,"topics":l.topics,"data":l.data,
            "blockNumber":"0x1","blockHash":hash,"transactionHash":tx,"logIndex":l.log_index})
            })
            .collect();
        let deposit = logs[1].clone();
        let receipt = json!({"status":"0x1","blockHash":hash,"blockNumber":"0x1","transactionHash":tx,"logs":logs});
        let calls = Arc::new(Mutex::new(Vec::<String>::new()));
        let capture = calls.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let block = move |height: &str, hash: &str, parent: &str| json!({"number":height,"timestamp":"0x10","hash":hash,"parentHash":parent});
        let app = axum::Router::new().route(
            "/",
            axum::routing::post(move |axum::Json(q): axum::Json<Value>| {
                let c = capture.clone();
                let receipt = receipt.clone();
                let deposit = deposit.clone();
                let hash = hash.clone();
                let other = other.clone();
                async move {
                    let (q, logs_end) = match crate::chain_index::rpc::log_batch(&q) {
                        Some((logs, end)) => (logs, Some(end)),
                        None => (q, None),
                    };
                    let key = if q["method"] == "eth_getBlockByNumber" {
                        q["params"][0].as_str().unwrap()
                    } else {
                        q["method"].as_str().unwrap()
                    };
                    let n = {
                        let mut calls = c.lock().unwrap();
                        calls.push(key.into());
                        calls.iter().filter(|v| *v == key).count()
                    };
                    let result = match key {
                        "eth_chainId" => json!("0x89"),
                        "finalized" => match view {
                            View::Slow => {
                                tokio::time::sleep(Duration::from_secs(3)).await;
                                Value::Null
                            }
                            View::Refused => Value::Null,
                            View::WrongTip => block("0x1", &other, &other),
                            View::Parent => block("0x2", &other, &hash),
                            View::WrongParent => block("0x2", &other, &other),
                            _ => block("0x1", &hash, &other),
                        },
                        "0x1" if view == View::Changed && n % 2 == 0 => {
                            block("0x1", &other, &other)
                        }
                        "0x1" => block("0x1", &hash, &other),
                        "0x2" => block("0x2", &other, &hash),
                        "eth_getLogs" => json!([deposit]),
                        "eth_getTransactionReceipt" => receipt,
                        _ => panic!("unexpected method"),
                    };
                    let answer = json!({"jsonrpc":"2.0","id":1,"result":result});
                    axum::Json(match logs_end {
                        Some(end) => {
                            let hash = if end == 1 { &hash } else { &other };
                            let header = BlockHeader {
                                number: end,
                                hash: hash.clone(),
                                timestamp: 16,
                            };
                            crate::chain_index::rpc::log_batch_answer(Some(header), answer)
                        }
                        None => answer,
                    })
                }
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let http = crate::http::Outbound::for_tests();
        let mut pass = Pass::new(Rpc::at(&http, &url));
        if view == View::NoTime {
            pass.until = Instant::now();
        }
        if view == View::Slow {
            pass.until = Instant::now() + Duration::from_millis(500);
        }
        let now = chrono::Utc::now().timestamp();
        for i in 0..2 {
            let mut facts = data.clone();
            pass.registration(&mut facts, &eth).await;
            let good = matches!(view, View::Tip | View::Parent);
            assert_eq!(
                facts["method"],
                if good { "sharedCredits" } else { "unknown" },
                "{view:?}"
            );
            if !good {
                assert!(facts["address"].is_null());
            }
            if i == 0 && matches!(view, View::Slow | View::Refused | View::NoTime) {
                let mut e = purchase(&format!("name-{view:?}"), facts, now);
                e.occurred = now - super::super::ETH_SALE_WINDOW + 10;
                admit(pool, &config(), &e).await.unwrap();
                let pending:bool=sqlx::query_scalar("SELECT state='pending' AND due<=$2 FROM credits.shop_activity WHERE identity=$1").bind(&e.identity).bind(now).fetch_one(pool).await.unwrap();
                assert!(pending);
                // Even with time for the second name, don't retry a failed anchor.
                if view == View::Slow {
                    pass.until = Instant::now() + Duration::from_secs(2);
                }
            }
        }
        server.abort();
        let calls = calls.lock().unwrap();
        for key in ["eth_chainId", "finalized"] {
            assert_eq!(
                calls.iter().filter(|v| *v == key).count(),
                usize::from(view != View::NoTime),
                "{view:?}"
            );
        }
    }

    #[tokio::test]
    async fn across_reads_pin_the_finalized_branch_and_leave_time_for_admission() {
        let Some(db) = OwnDatabase::create("shop_across_finality").await else {
            return;
        };
        let now = chrono::Utc::now().timestamp();
        super::super::ledger::start(&db.pool, false, now - 3600, 0)
            .await
            .unwrap();
        for view in [
            View::Tip,
            View::Parent,
            View::WrongTip,
            View::WrongParent,
            View::Changed,
            View::Slow,
            View::Refused,
            View::NoTime,
        ] {
            probe(view, &db.pool).await;
        }
        db.drop().await;
    }
}
