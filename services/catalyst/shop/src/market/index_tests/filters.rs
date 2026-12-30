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
/// change its filter without its cursor saying so.
#[tokio::test]
async fn every_index_declares_the_contracts_and_topics_it_asks_for() {
    let Some(db) = ScratchDb::create().await else {
        return;
    };
    let late = 1_000_000_000;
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
                    .map(move |a| (a.to_ascii_lowercase(), topics.clone()))
            })
            .collect();
        let mut declared: Vec<(String, String)> = index
            .fixed_reads()
            .into_iter()
            .filter(|read| !read.contract.starts_with('$'))
            .map(|read| (read.contract, read.topics.to_string()))
            .collect();
        asked.sort();
        declared.sort();
        assert_eq!(asked, declared, "{} {}", index.indexer(), index.chain_id());
        assert!(!declared.is_empty());
    }
    db.drop().await;
}

/// The filter each index reads with. A change here leaves the blocks that
/// deployed indexes already read without the logs of the new contracts or
/// topics: say in the pull request how they are read (a rebuild, or a repair
/// that writes the new name to `shop.chain_cursor.filter`), then update it.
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
