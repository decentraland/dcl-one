// from: shop@94584a5c:app/src/lib/marketplace.ts and marketplace@f3956826:webapp/src/modules/vendor/decentraland/contracts.ts (which contract a purchase settles on, per chain), decentraland-transactions 3.3.0 (the addresses and EIP-712 domains, as library/shop/market/lib/contracts.ts and library/shop/land/contracts.ts carry them), docs/shop/CONTRACTS.md ("Addresses")
//! The settlement venues of a chain: where a MANA purchase, listing, bid,
//! rental or NAME registration executes and what it pays with. One book
//! per process ([`Book::production`]); a controlled deployment (the anvil
//! tests) builds its own with [`Book::with_chain`], so no route ever reads
//! an address from a request.

use std::collections::HashMap;

use alloy_primitives::{Address, address};

use crate::market::chain_walk::ChainNet;
use crate::market::listings;
use crate::types::{ChainId, ContractRef, EvmAddress};

/// An off-chain marketplace deployment and the EIP-712 domain trades on it
/// are signed against.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Marketplace {
    pub address: Address,
    pub name: String,
    pub version: String,
    /// V3 keys a cancellation on the trade's EIP-712 digest; V1/V2 on
    /// keccak256 of the signature.
    pub cancels_by_digest: bool,
}

/// The contracts of one chain.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Chain {
    pub chain_id: ChainId,
    /// The index tables' spelling (`ethereum` | `matic`), when the chain is
    /// one the indexes walk.
    pub net: Option<ChainNet>,
    pub mana: Address,
    /// Newest first.
    pub marketplaces: Vec<Marketplace>,
    /// The legacy order book (`executeOrder`/`cancelOrder`).
    pub legacy_marketplace: Option<Address>,
    pub rentals: Option<Address>,
    pub land: Option<Address>,
    pub estate: Option<Address>,
    pub name_registrar: Option<Address>,
    pub name_controller: Option<Address>,
    /// The JSON-RPC endpoint the quotes and the tracker read this chain
    /// through; None makes every chain read answer "unavailable".
    pub rpc_url: Option<String>,
    /// Blocks a settlement stays behind the head before the tracker calls it
    /// final without an index (`ChainNet::confirmations` for the two
    /// production chains).
    pub confirmations: u64,
}

impl Chain {
    pub fn marketplace(&self, address: Address) -> Option<&Marketplace> {
        self.marketplaces.iter().find(|m| m.address == address)
    }

    /// Where a new listing or bid is signed (`getLatestOffChainMarketplaceContract`).
    pub fn latest_marketplace(&self) -> Option<&Marketplace> {
        self.marketplaces.first()
    }

    pub fn contract(&self, address: Address) -> ContractRef {
        ContractRef {
            chain_id: self.chain_id,
            contract: EvmAddress::new(address),
        }
    }

    pub fn is_land_registry(&self, address: Address) -> bool {
        self.land == Some(address)
    }

    pub fn is_estate_registry(&self, address: Address) -> bool {
        self.estate == Some(address)
    }

    /// The network of this chain's LAND registry, whose land-authz index
    /// confirms its parcels and estates; `None` without LAND.
    pub fn land_network(&self) -> Option<crate::land_authz::LandNetwork> {
        crate::land_authz::land_network_of_registry(&format!("{:#x}", self.land?))
    }
}

#[derive(Debug, Clone, Default)]
pub struct Book {
    chains: HashMap<u64, Chain>,
}

fn marketplace(m: listings::OffChainMarketplace) -> Marketplace {
    Marketplace {
        address: m.address.parse().expect("a pinned marketplace address"),
        name: m.name.to_string(),
        version: m.version.to_string(),
        cancels_by_digest: m.cancels_by_digest,
    }
}

impl Book {
    /// The production book over the pinned addresses; `rpc` gives each
    /// chain's endpoint (`MarketplaceState::chain_rpc_url`).
    pub fn production(rpc: impl Fn(u64) -> Option<String>) -> Self {
        let mut chains = HashMap::new();
        let ethereum = Chain {
            chain_id: ChainId::ETHEREUM,
            net: Some(ChainNet::Ethereum),
            mana: address!("0x0f5d2fb29fb7d3cfee444a200298f468908cc942"),
            marketplaces: [
                listings::offchain_marketplace_v3(1),
                listings::offchain_marketplace_v2(1),
                Some(listings::OffChainMarketplace {
                    contract: "OffChainMarketplaceV1",
                    name: "DecentralandMarketplaceEthereum",
                    version: "1.0.0",
                    address: "0x2d6b3508f9aca32d2550f92b2addba932e73c1ff",
                    cancels_by_digest: false,
                }),
            ]
            .into_iter()
            .flatten()
            .map(marketplace)
            .collect(),
            legacy_marketplace: Some(address!("0x8e5660b4ab70168b5a6feea0e0315cb49c8cd539")),
            rentals: Some(address!("0x3a1469499d0be105d4f77045ca403a5f6dc2f3f5")),
            land: Some(address!("0xf87e31492faf9a91b02ee0deaad50d51d56d5d4d")),
            estate: Some(address!("0x959e104e1a4db6317fa58f8295f586e1a978c297")),
            name_registrar: Some(address!("0x2a187453064356c898cae034eaed119e1663acb8")),
            name_controller: Some(address!("0xbe92b49aee993adea3a002adcda189a2b7dec56c")),
            rpc_url: rpc(1),
            confirmations: ChainNet::Ethereum.confirmations(),
        };
        let polygon = Chain {
            chain_id: ChainId::POLYGON,
            net: Some(ChainNet::Matic),
            mana: address!("0xa1c57f48f0deb89f569dfbe6e2b7f46d33606fd4"),
            marketplaces: [
                listings::offchain_marketplace_v3(137),
                listings::offchain_marketplace_v2(137),
                Some(listings::OffChainMarketplace {
                    contract: "OffChainMarketplaceV1",
                    name: "DecentralandMarketplacePolygon",
                    version: "1.0.0",
                    address: "0x540fb08edb56aae562864b390542c97f562825ba",
                    cancels_by_digest: false,
                }),
            ]
            .into_iter()
            .flatten()
            .map(marketplace)
            .collect(),
            legacy_marketplace: Some(address!("0x480a0f4e360e8964e68858dd231c2922f1df45ef")),
            rentals: None,
            land: None,
            estate: None,
            name_registrar: None,
            name_controller: None,
            rpc_url: rpc(137),
            confirmations: ChainNet::Matic.confirmations(),
        };
        chains.insert(1, ethereum);
        chains.insert(137, polygon);
        Self { chains }
    }

    /// Amoy settles trades through its pinned V3 and V2 marketplaces.
    /// Sepolia settles them through V3 only, since its older marketplaces are
    /// paused and a purchase there can only fail, and registers NAMEs. No
    /// mainnet venue is available to a testnet checkout.
    pub fn testnet(rpc: impl Fn(u64) -> Option<String>) -> Self {
        let amoy = Chain {
            chain_id: ChainId::AMOY,
            net: Some(ChainNet::Matic),
            mana: address!("0x7ad72b9f944ea9793cf4055d88f81138cc2c63a0"),
            marketplaces: [
                listings::offchain_marketplace_v3(listings::MATIC_AMOY),
                listings::offchain_marketplace_v2(listings::MATIC_AMOY),
            ]
            .into_iter()
            .flatten()
            .map(marketplace)
            .collect(),
            legacy_marketplace: None,
            rentals: None,
            land: None,
            estate: None,
            name_registrar: None,
            name_controller: None,
            rpc_url: rpc(ChainId::AMOY.0),
            confirmations: ChainNet::Matic.confirmations(),
        };
        let sepolia = Chain {
            chain_id: ChainId::SEPOLIA,
            net: Some(ChainNet::Ethereum),
            mana: address!("0xfa04d2e2ba9aec166c93dfeeba7427b2303befa9"),
            marketplaces: listings::offchain_marketplace_v3(listings::ETHEREUM_SEPOLIA)
                .map(marketplace)
                .into_iter()
                .collect(),
            legacy_marketplace: None,
            rentals: None,
            land: Some(address!("0x42f4ba48791e2de32f5fbf553441c2672864bb33")),
            estate: Some(address!("0x369a7fbe718c870c79f99fb423882e8dd8b20486")),
            name_registrar: Some(address!("0x7518456ae93eb98f3e64571b689c626616bb7f30")),
            name_controller: Some(address!("0xd2046364317c21fa8d121d84185c39e6e910cf89")),
            rpc_url: rpc(ChainId::SEPOLIA.0),
            confirmations: ChainNet::Ethereum.confirmations(),
        };
        Self::default().with_chain(amoy).with_chain(sepolia)
    }

    /// The chains whose prepared actions and reported purchases are open. A
    /// Sepolia resale is priced, and its buyer's wallet settles it; the
    /// server prepares and follows only NAME registrations there.
    pub(super) fn market_chain(&self, id: ChainId) -> Option<&Chain> {
        self.chain(id).filter(|_| id != ChainId::SEPOLIA)
    }

    pub(super) fn execution_chain(&self, id: ChainId, kind: &str) -> Option<&Chain> {
        if kind == "register_name" {
            self.chain(id)
        } else {
            self.market_chain(id)
        }
    }

    /// A book of one controlled chain (the anvil tests).
    pub fn with_chain(mut self, chain: Chain) -> Self {
        self.chains.insert(chain.chain_id.0, chain);
        self
    }

    pub fn chain(&self, chain_id: ChainId) -> Option<&Chain> {
        self.chains.get(&chain_id.0)
    }

    /// The chain a network spelling names (`ethereum` | `matic`).
    pub fn chain_of_net(&self, net: ChainNet) -> Option<&Chain> {
        self.chains.values().find(|c| c.net == Some(net))
    }

    pub fn chains(&self) -> impl Iterator<Item = &Chain> {
        self.chains.values()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_production_book_names_the_pinned_venues() {
        let book = Book::production(|_| None);
        let polygon = book.chain(ChainId::POLYGON).unwrap();
        assert_eq!(
            polygon
                .marketplaces
                .iter()
                .map(|m| format!("{:#x}", m.address))
                .collect::<Vec<_>>(),
            [
                "0xe38ef22abe871513555cba89adfe45ab4f548ada",
                "0xa40b1d129b8906888720686f3a01921ddf37716f",
                "0x540fb08edb56aae562864b390542c97f562825ba"
            ]
        );
        assert!(
            polygon.marketplaces[0].cancels_by_digest && !polygon.marketplaces[2].cancels_by_digest
        );
        assert_eq!(
            polygon.latest_marketplace().unwrap().name,
            "DecentralandMarketplacePolygon"
        );
        let ethereum = book.chain(ChainId::ETHEREUM).unwrap();
        assert_eq!(
            format!("{:#x}", ethereum.rentals.unwrap()),
            crate::rentals::index::RENTALS_MAINNET
        );
        assert_eq!(
            format!("{:#x}", ethereum.land.unwrap()),
            crate::land_authz::LAND_REGISTRY_MAINNET
        );
        assert_eq!(
            ethereum.land_network(),
            Some(crate::land_authz::LAND_MAINNET)
        );
        assert_eq!(polygon.land_network(), None);
        assert_eq!(
            format!("{:#x}", ethereum.legacy_marketplace.unwrap()),
            crate::market::nft_index::deployments::Deployments::mainnet(ChainNet::Ethereum).markets
                [0]
            .0
        );
        assert!(
            book.chain(ChainId::AMOY).is_none(),
            "no test chain in the production book"
        );
        assert_eq!(
            book.chain_of_net(ChainNet::Matic).unwrap().chain_id,
            ChainId::POLYGON
        );
    }

    #[test]
    fn the_testnet_book_keeps_amoys_pinned_venues() {
        let book = Book::testnet(|id| Some(format!("rpc-{id}")));
        let mut ids: Vec<u64> = book.chains().map(|c| c.chain_id.0).collect();
        ids.sort_unstable();
        assert_eq!(ids, [80_002, 11_155_111]);
        for absent in [ChainId::ETHEREUM, ChainId::POLYGON] {
            assert!(book.chain(absent).is_none(), "{absent:?}");
        }
        let amoy = book.chain(ChainId::AMOY).unwrap();
        assert_eq!(amoy.rpc_url.as_deref(), Some("rpc-80002"));
        assert_eq!(amoy.net, Some(ChainNet::Matic));
        assert_eq!(amoy.land_network(), None);
        let pinned: serde_json::Value =
            serde_json::from_str(include_str!("../evm/addresses.json")).unwrap();
        assert_eq!(
            format!("{:#x}", amoy.mana),
            pinned["amoy"]["MANAToken"].as_str().unwrap().to_lowercase()
        );
        let expected: Vec<Marketplace> = listings::offchain_marketplaces(listings::MATIC_AMOY)
            .into_iter()
            .map(marketplace)
            .collect();
        assert_eq!(
            amoy.marketplaces, expected,
            "the listings module's domains, newest first"
        );
        assert_eq!(
            format!("{:#x}", amoy.latest_marketplace().unwrap().address),
            "0x36fd1434a6c4b8ade80c9847c1d15033ce34488c"
        );
        let walked = crate::market::trade_events::deployments(listings::MATIC_AMOY);
        for m in &amoy.marketplaces {
            let (_, _, v3) = walked
                .iter()
                .find(|(a, _, _)| a.parse::<Address>().unwrap() == m.address)
                .unwrap_or_else(|| panic!("{:#x} is not walked by the Amoy index", m.address));
            assert_eq!(m.cancels_by_digest, *v3, "{:#x}", m.address);
        }
        assert!(
            amoy.legacy_marketplace.is_none()
                && amoy.rentals.is_none()
                && amoy.land.is_none()
                && amoy.estate.is_none()
                && amoy.name_registrar.is_none()
                && amoy.name_controller.is_none(),
            "unverified venues stay unavailable"
        );
    }

    #[test]
    fn sepolia_trades_on_its_own_pinned_contracts() {
        let book = Book::testnet(|_| None);
        let chain = book.chain(ChainId::SEPOLIA).unwrap();
        assert_eq!(chain.net, Some(ChainNet::Ethereum));
        assert_eq!(chain.confirmations, 12);
        let v3 = listings::offchain_marketplace_v3(listings::ETHEREUM_SEPOLIA).unwrap();
        assert_eq!(v3.address, "0x257db44ac97789c16ab277eae87dcde0c246cc9f");
        assert_eq!(chain.marketplaces, [marketplace(v3)]);
        let pins: serde_json::Value =
            serde_json::from_str(include_str!("../evm/addresses.json")).unwrap();
        for (address, key) in [
            (chain.mana, "MANAToken"),
            (chain.name_registrar.unwrap(), "DCLRegistrar"),
            (chain.name_controller.unwrap(), "DCLControllerV2"),
            (chain.land.unwrap(), "LANDProxy"),
            (chain.estate.unwrap(), "EstateProxy"),
        ] {
            assert_eq!(
                address,
                pins["sepolia"][key]
                    .as_str()
                    .unwrap()
                    .parse::<Address>()
                    .unwrap(),
                "{key}"
            );
        }
        assert_eq!(chain.land_network(), Some(crate::land_authz::LAND_SEPOLIA));
        assert!(book.market_chain(ChainId::SEPOLIA).is_none());
        for kind in crate::mana::executions::KINDS {
            assert_eq!(
                book.execution_chain(ChainId::SEPOLIA, kind).is_some(),
                kind == "register_name",
                "{kind}"
            );
        }
        assert!(chain.legacy_marketplace.is_none() && chain.rentals.is_none());
    }

    #[test]
    fn production_settles_on_exactly_its_two_chains_contracts() {
        let book = Book::production(|_| None);
        let mut ids: Vec<u64> = book.chains().map(|c| c.chain_id.0).collect();
        ids.sort_unstable();
        assert_eq!(ids, [1, 137]);
        let ethereum = book.chain(ChainId::ETHEREUM).unwrap();
        assert_eq!(
            format!("{:#x}", ethereum.mana),
            "0x0f5d2fb29fb7d3cfee444a200298f468908cc942"
        );
        assert_eq!(
            ethereum
                .marketplaces
                .iter()
                .map(|m| format!("{:#x}", m.address))
                .collect::<Vec<_>>(),
            [
                "0x0f11d0d1671519683bd48abf3dbe779e300941cd",
                "0x1b67d0e31eeb6b52d8eeed71d3616c2f5b33b8e7",
                "0x2d6b3508f9aca32d2550f92b2addba932e73c1ff"
            ]
        );
        for id in [ChainId::SEPOLIA, ChainId::AMOY] {
            assert!(book.chain(id).is_none(), "{id}");
        }
    }

    #[test]
    fn every_marketplace_the_trade_events_index_walks_is_in_the_book() {
        let book = Book::production(|_| None);
        for net in ChainNet::ALL {
            let chain = book.chain_of_net(net).unwrap();
            for (address, _, v3) in crate::market::trade_events::marketplaces(net) {
                let m = chain
                    .marketplace(address.parse().unwrap())
                    .unwrap_or_else(|| panic!("{address} on {net:?}"));
                assert_eq!(m.cancels_by_digest, *v3, "{address}");
            }
        }
    }
}
