//! What each index asks the chain for, against what it declares and what its
//! cursor records (`chain_walk::filter_id`).

use super::*;
use crate::market::{
    collections_index::{self, CollectionsIndex},
    collections_v1::CollectionsV1Index,
    committee_index::CommitteeIndex,
    ethereum_sales::EthereumSalesIndex,
    mana_transfers::ManaTransfersIndex,
    third_party_registry::ThirdPartyRegistryIndex,
};
use crate::rentals::index::RentalsIndex;

/// Every index a node can run.
fn indexes() -> Vec<Box<dyn ChainIndex>> {
    let mut all: Vec<Box<dyn ChainIndex>> = vec![
        Box::new(EthereumSalesIndex),
        Box::new(CollectionsV1Index::projecting(false)),
        Box::new(RentalsIndex::mainnet()),
        Box::new(RentalsIndex::sepolia(true)),
    ];
    for net in ChainNet::ALL {
        all.push(Box::new(ManaTransfersIndex { net }));
        for chain in [net.chain_id(), net.testnet_chain_id()] {
            all.push(Box::new(NftIndex::for_chain(net, chain).unwrap()));
            all.push(Box::new(TradeEventsIndex {
                net,
                chain_id: chain,
            }));
        }
    }
    for chain in [137, 80_002, 11_155_111] {
        all.push(Box::new(sales_index::SalesIndex::for_chain(chain).unwrap()));
    }
    for chain in [137, 80_002] {
        all.push(Box::new(CommitteeIndex::for_chain(chain).unwrap()));
        all.push(Box::new(ThirdPartyRegistryIndex::for_chain(chain).unwrap()));
        let factories = collections_index::Factories::for_chain(chain).unwrap();
        all.push(Box::new(CollectionsIndex::on(factories, false)));
    }
    all
}

/// An index that asks for a contract or a topic it does not declare would
/// change its filter without its cursor saying so. The contracts found while
/// walking stand in the declaration as `$collections`: one is known here.
#[tokio::test]
async fn every_index_declares_the_contracts_and_topics_it_asks_for() {
    let Some(db) = ScratchDb::create().await else {
        return;
    };
    let late = 1_000_000_000;
    let found = [
        ("ethereum", 1),
        ("ethereum", 11_155_111),
        ("matic", 137),
        ("matic", 80_002),
    ]
    .map(|(network, chain)| (network, chain, format!("0x{chain:040x}")));
    for (network, chain, contract) in &found {
        seed_collection(&db.pool, network, contract, 0, contract, contract).await;
        sqlx::query("UPDATE shop.collections SET chain_id = $1, testnet_verified = true WHERE contract_address = $2")
            .bind(chain)
            .bind(contract)
            .execute(&db.pool)
            .await
            .unwrap();
        if let Some(factories) = collections_index::Factories::for_chain(*chain) {
            sqlx::query("INSERT INTO shop.collection_hint (network, factory, idx, address, finalized) VALUES ($1, $2, 0, $3, false)")
                .bind(network)
                .bind(&CollectionsIndex::on(factories, false).fixed_reads()[0].contract)
                .bind(contract)
                .execute(&db.pool)
                .await
                .unwrap();
        }
    }
    let named = |contract: &str| {
        let contract = contract.to_ascii_lowercase();
        match found.iter().any(|(_, _, known)| known == &contract) {
            true => "$collections".to_owned(),
            false => contract,
        }
    };
    for index in indexes() {
        let mut asked: Vec<(String, String)> = index
            .groups(&db.pool, late, late, (late, 2_000_000_000))
            .await
            .unwrap()
            .into_iter()
            .flat_map(|g| {
                let topics = g.topics.to_string();
                g.addresses
                    .into_iter()
                    .map(move |a| (named(&a), topics.clone()))
            })
            .collect();
        let mut declared: Vec<(String, String)> = index
            .fixed_reads()
            .into_iter()
            .map(|read| (read.contract, read.topics.to_string()))
            .collect();
        asked.sort();
        declared.sort();
        assert_eq!(asked, declared, "{} {}", index.indexer(), index.chain_id());
        assert!(!declared.is_empty());

        // Asked from its declared block on, and not before where it waits.
        let asked_at = async |block: u64, read: &chain_walk::FixedRead| {
            index
                .groups(&db.pool, block, block, (block, 2_000_000_000))
                .await
                .unwrap()
                .iter()
                .any(|g| {
                    g.topics == read.topics && g.addresses.iter().any(|a| named(a) == read.contract)
                })
        };
        let first = index.start_block();
        for read in index.fixed_reads() {
            let what = format!("{} {} {read:?}", index.indexer(), index.chain_id());
            assert!(read.from >= first, "{what}");
            assert!(asked_at(read.from, &read).await, "{what}");
            if !asked_at(first, &read).await {
                assert!(!asked_at(read.from - 1, &read).await, "{what}");
            }
        }
    }
    db.drop().await;
}

/// The filter each index reads with. A change here leaves the blocks that
/// deployed indexes already read without the logs of the new contracts or
/// topics. Say in the pull request how they are read (DATABASE.md, "A changed
/// filter"), and who writes the new name when it is not a rebuild. Then
/// update this list, never step 0153.
#[test]
fn a_changed_filter_needs_a_plan_for_the_blocks_already_read() {
    let mut now: Vec<String> = indexes()
        .iter()
        .map(|index| {
            let name = &chain_walk::filter_id(index.as_ref())[..16];
            format!("{} {} {name}", index.indexer(), index.chain_id())
        })
        .collect();
    now.sort();
    assert_eq!(
        now,
        [
            "collections 1 8149d30efa937a95",
            "collections 137 d5b46b46bcdb015b",
            "collections 80002 5d3708ee80d25318",
            "committee 137 f202d7d245056db0",
            "committee 80002 05423cf86bab9450",
            "mana_transfers 1 077ed59b9281ad57",
            "mana_transfers 137 02b5fc82c53e5679",
            "nft 1 fc6f435c4b22b804",
            "nft 11155111 c1f52679942d5752",
            "nft 137 0cb75cce66d94533",
            "nft 80002 eccdfa1a21480351",
            "rentals 1 479a25e3047d668d",
            "rentals_sepolia 11155111 2d2b567624dd305e",
            "sales 1 6aab980c168c1bb6",
            "sales 11155111 36567369121dd7ec",
            "sales 137 73dd079a90b6d7a3",
            "sales 80002 943faa6df02f27a4",
            "third_party_registry 137 48446d428bdedac4",
            "third_party_registry 80002 055a4c60a2e55076",
            "trade_events 1 4b6499cbd14f7221",
            "trade_events 11155111 37994ce0c4897140",
            "trade_events 137 4ed41b43843ebccb",
            "trade_events 80002 26f9ea03b833b900",
        ]
    );
}

/// What step 0153 writes: index, chain and name. Literals, because the step
/// never changes and the filters will.
const NAMED_BY_THE_STEP: &str = "
collections 1 8149d30efa937a95d7b16e439df00b80105f6d8066c6eae911a49156e6dfa0fc
collections 137 d5b46b46bcdb015bb9ff0972016c74b71af3af1c94b309555883a1febfe3f7ce
collections 80002 5d3708ee80d253184ddf1daba486832a4d807c9bd713d2272447bd3a6e368a83
committee 137 f202d7d245056db0b221bf0b76200f3d8f030f39cf24db25198843c9a22ff53d
committee 80002 05423cf86bab94509d0f6e819cd897315e7fa66be0f60e476680b4d08d433e0b
mana_transfers 1 077ed59b9281ad578da39069734a6c4ec2c26e7f8f8f2a4f2e7096b1f2f7de87
mana_transfers 137 02b5fc82c53e5679a3c444b00c7929b43b9cb219401738190023b72fbe464d3d
nft 1 fc6f435c4b22b8042fb0ac70e82f4b051e367a59bc57c48362406f5b500f4a98
nft 137 0cb75cce66d945333abbeae13fc2af0c2ec7f7724ee1081b2273891231851a24
nft 80002 eccdfa1a2148035131e8fe2c333c9ef57290eee3f11847108331c6ea55aac8ef
nft 11155111 c1f52679942d575291e0c1e8d5211c22b47dfa2bdc8bb7c951ff7ee2284bf40b
rentals 1 479a25e3047d668d03239983588de9b90d0b315713e45e484e0f39472a38ca01
rentals_sepolia 11155111 2d2b567624dd305ef578bea52b24c2f69d0e5566a76a84cd63634ef29684b225
sales 1 6aab980c168c1bb67d4a119231d5ace9c4f07ff7cf71faab8ed867eeb2bbbcce
sales 137 73dd079a90b6d7a348b75fa6a1684107eccea21ea99d1654bada346565bb65da
sales 80002 943faa6df02f27a4250ce7321bfee33122a72e785a4d9161f119f5daf9b5edb6
sales 11155111 36567369121dd7ec122b52bea526863b4f45c6095c22af28706dd2743cab9eae
third_party_registry 137 48446d428bdedac4edcf0122b390b08b86f3f700bdba4bd8347451c8ed3e09a8
third_party_registry 80002 055a4c60a2e5507650688b78ac892a04d7794d975c693ab7036a5b493c6a4fcf
trade_events 1 4b6499cbd14f722108ec656e6e1b4f3a4ac9d247956ad1252ea3406a488a3bb8
trade_events 137 4ed41b43843ebccb6dacf62fb1d2d3b034ab11385b58cf3d2db60066b3f06c2c
trade_events 80002 26f9ea03b833b9002978727fd71b8014d4451aceb14be6a3e62a2aa6e9e86491
trade_events 11155111 37994ce0c4897140ad2b5b41d3d86028aeb0fdac2636a7a31c503d255f8a660f
";

fn named_by_the_step() -> Vec<(&'static str, i64, &'static str)> {
    let rows = NAMED_BY_THE_STEP.split_whitespace().collect::<Vec<_>>();
    rows.chunks(3)
        .map(|row| (row[0], row[1].parse().unwrap(), row[2]))
        .collect()
}

/// Step 0153 names the histories that predate the column, by index and chain.
/// It leaves unnamed what it cannot tell: a cursor with no chain bound to it,
/// one on a chain no index had, and a Sepolia trade history read without V1.
#[tokio::test]
async fn the_step_names_the_histories_that_predate_the_column() {
    let Some(db) = ScratchDb::create().await else {
        return;
    };
    const STEP: &str = "0153_shop_chain_cursor_filter";
    let network = |chain: i64| {
        if matches!(chain, 1 | 11_155_111) {
            "ethereum"
        } else {
            "matic"
        }
    };
    let upgrade = || async {
        crate::db::schema_migrate::migrate(
            &db.pool,
            crate::db::SCHEMA_SQL,
            crate::db::MIGRATIONS_SQL,
        )
        .await
        .unwrap()
        .steps
    };
    let mainnets = |chain: i64| matches!(chain, 1 | 137);
    // One index has one row per network, so each pair of chains takes a turn.
    for turn in [true, false] {
        sqlx::raw_sql(
            "DELETE FROM shop.chain_cursor; ALTER TABLE shop.chain_cursor DROP COLUMN filter; \
             DELETE FROM meta.schema_steps WHERE step = '0153_shop_chain_cursor_filter'",
        )
        .execute(&db.pool)
        .await
        .unwrap();
        let mut expected: Vec<(String, Option<i64>, Option<String>)> = named_by_the_step()
            .into_iter()
            .filter(|(_, chain, _)| mainnets(*chain) == turn)
            .map(|(index, chain, name)| (index.to_owned(), Some(chain), Some(name.to_owned())))
            .collect();
        if turn {
            expected.push(("rentals_sepolia".into(), None, None));
        } else {
            expected.push(("rentals".into(), None, None));
            expected.push(("mana_transfers".into(), Some(80_002), None));
        }
        for (index, chain, _) in &expected {
            sqlx::query(
                "INSERT INTO shop.chain_cursor (indexer, network, start_block, last_block, full_history, chain_id, sepolia_trade_v1) \
                 VALUES ($1, $2, 0, 100, true, $3, true)",
            )
            .bind(index)
            .bind(network(chain.unwrap_or(1)))
            .bind(chain)
            .execute(&db.pool)
            .await
            .unwrap();
        }
        if !turn {
            sqlx::query(
                "UPDATE shop.chain_cursor SET sepolia_trade_v1 = false, quarantined_at = timezone('UTC', now()), quarantine_reason = 'V1' \
                 WHERE indexer = 'trade_events' AND network = 'ethereum'",
            )
            .execute(&db.pool)
            .await
            .unwrap();
            for row in &mut expected {
                if row.0 == "trade_events" && row.1 == Some(11_155_111) {
                    row.2 = None;
                }
            }
        }
        assert_eq!(upgrade().await, [STEP]);
        let mut named: Vec<(String, Option<i64>, Option<String>)> =
            sqlx::query_as("SELECT indexer, chain_id, filter FROM shop.chain_cursor")
                .fetch_all(&db.pool)
                .await
                .unwrap();
        expected.sort();
        named.sort();
        assert_eq!(named, expected);
    }
    // The same database once the V1 history is there.
    sqlx::raw_sql(
        "UPDATE shop.chain_cursor SET sepolia_trade_v1 = true, quarantined_at = NULL, quarantine_reason = NULL; \
         UPDATE shop.chain_cursor SET filter = 'another' WHERE indexer = 'nft'; \
         DELETE FROM meta.schema_steps WHERE step = '0153_shop_chain_cursor_filter'",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    assert_eq!(upgrade().await, [STEP]);
    let filter = |index: &'static str| {
        sqlx::query_scalar::<_, Option<String>>(
            "SELECT filter FROM shop.chain_cursor WHERE indexer = $1 AND network = 'ethereum'",
        )
        .bind(index)
        .fetch_one(&db.pool)
    };
    assert_eq!(filter("nft").await.unwrap().as_deref(), Some("another"));
    let sepolia_trades = named_by_the_step()
        .into_iter()
        .find(|(index, chain, _)| (*index, *chain) == ("trade_events", 11_155_111))
        .map(|(_, _, name)| name);
    assert_eq!(
        filter("trade_events").await.unwrap().as_deref(),
        sepolia_trades
    );
    db.drop().await;
}

/// The first change of a cursor after `heading` in DATABASE.md, for `index`.
fn documented(heading: &str, index: &dyn ChainIndex) -> String {
    let docs = include_str!(concat!(env!("DCL_ONE_ROOT"), "/DATABASE.md"));
    let (_, section) = docs.split_once(heading).expect(heading);
    let start = section.find("UPDATE shop.chain_cursor").unwrap();
    let (statement, _) = section[start..].split_once("```").unwrap();
    statement
        .replace("<indexer>", index.indexer())
        .replace("<network>", index.net().db_name())
        .replace("<start block>", &index.start_block().to_string())
}

/// A release that adds an older contract also moves the walk's start. The
/// plain request is refused; the one that names the new start rebuilds.
#[tokio::test]
async fn a_rebuild_from_an_earlier_block_names_its_start() {
    let Some(db) = ScratchDb::create().await else {
        return;
    };
    let index = ManaTransfersIndex {
        net: ChainNet::Matic,
    };
    let url = serve(FakeChain::new(1_000, vec![], 10_000, 100)).await;
    let st = state_over(db.pool.clone(), &url, index_settings(100, 100), false);
    assert!(publish(&st, &url, &index).await.published);
    let late = i64::try_from(index.start_block()).unwrap() + 10;
    sqlx::query("UPDATE shop.chain_cursor SET start_block = $1, filter = 'another'")
        .bind(late)
        .execute(&db.pool)
        .await
        .unwrap();
    let row = async || {
        sqlx::query_as::<_, (i64, bool, String, bool, i32)>(
            "SELECT start_block, full_history, filter, quarantined_at IS NOT NULL, rebuilds FROM shop.chain_cursor",
        )
        .fetch_one(&db.pool)
        .await
        .unwrap()
    };
    let request = async |heading: &str| {
        let statement = documented(heading, &index);
        let done = sqlx::query(sqlx::AssertSqlSafe(statement))
            .execute(&db.pool)
            .await
            .unwrap();
        assert_eq!(done.rows_affected(), 1);
    };

    request("- *Rebuild*, a history that cannot be proven.").await;
    assert!(!pass(&st, &url, &index).await.rebuilt);
    assert_eq!(row().await, (late, true, "another".to_owned(), true, 0));

    request("- *Rebuild*. Request it as above.").await;
    assert!(pass(&st, &url, &index).await.rebuilt);
    assert!(publish(&st, &url, &index).await.published);
    let current = chain_walk::filter_id(&index);
    assert_eq!(row().await, (late - 10, true, current.clone(), false, 1));

    // A row that has read nothing, from before the chain was bound: there is
    // no history to prove.
    sqlx::query(
        "UPDATE shop.chain_cursor SET start_block = $1, last_block = $1 - 1, last_block_hash = NULL, \
             chain_id = NULL, filter = 'another', fold_through = NULL, \
             folded_block = NULL, folded_at = NULL",
    )
    .bind(late)
    .execute(&db.pool)
    .await
    .unwrap();
    request("- *Rebuild*. Request it as above.").await;
    assert!(pass(&st, &url, &index).await.rebuilt);
    assert!(publish(&st, &url, &index).await.published);
    assert_eq!(row().await, (late - 10, true, current, false, 2));
    db.drop().await;
}

/// The name a repair writes also moves the start, so a recovery that goes
/// back to the start still covers the index.
#[tokio::test]
async fn a_repaired_index_publishes_after_a_recovery_to_its_start() {
    let Some(db) = ScratchDb::create().await else {
        return;
    };
    let index = ManaTransfersIndex {
        net: ChainNet::Matic,
    };
    let chain = FakeChain::new(1_000, vec![], 10_000, 100);
    let url = serve(chain.clone()).await;
    let st = state_over(db.pool.clone(), &url, index_settings(100, 100), false);
    assert!(publish(&st, &url, &index).await.published);
    let first = i64::try_from(index.start_block()).unwrap();
    sqlx::query("UPDATE shop.chain_cursor SET start_block = $1, filter = 'another'")
        .bind(first + 10)
        .execute(&db.pool)
        .await
        .unwrap();
    let write = documented("- *Repair*.", &index)
        .replace("<new name>", &chain_walk::filter_id(&index))
        .replace("<old name>", "another");
    let named = sqlx::query(sqlx::AssertSqlSafe(write))
        .execute(&db.pool)
        .await
        .unwrap();
    assert_eq!(named.rows_affected(), 1);

    // No point to go back to.
    sqlx::query("DELETE FROM shop.chain_checkpoint")
        .execute(&db.pool)
        .await
        .unwrap();
    chain.fork(40, 0xee, vec![]);
    assert_eq!(
        pass(&st, &url, &index).await.reorg_rewound_to,
        Some(first - 1)
    );
    assert!(publish(&st, &url, &index).await.published);
    let full: bool = sqlx::query_scalar("SELECT full_history FROM shop.chain_cursor")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert!(full);
    db.drop().await;
}
