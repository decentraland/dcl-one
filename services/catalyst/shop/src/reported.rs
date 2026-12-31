//! Tokens reported as stolen: the Shop takes no new sale, offer or rental of
//! one, and prepares or relays none. An Estate holding a reported parcel
//! counts as reported while it holds it. Cancelling, claiming a rental back
//! and transferring stay open.
//!
//! The list is `reported/tokens.json` (`chain:contract` to token ids), the
//! old Marketplace's `webapp/src/lib/stolenNfts.json`
//! (decentraland/marketplace 3721d766): a new report is a change to that
//! file. A wallet that calls the contracts itself is out of this rule's
//! reach, and so are a parcel that joined an Estate after the last block the
//! LAND index published and any Estate's parcels on a node without that index.

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use alloy_primitives::{Address, U256};
use alloy_sol_types::SolCall;
use sqlx::PgPool;

use crate::evm::abi::{self, DecodeCall, SaleKind, estate, offchain};
use crate::land_authz::LAND_MAINNET;
use crate::policy_entry::USE_CREDITS_SELECTOR;
use crate::policy_entry::credits_abi::useCreditsCall;
use crate::types::{
    ASSET_TYPE_COLLECTION_ITEM, ASSET_TYPE_ERC721, AssetId, ChainId, EvmAddress, TokenRef,
    parse_decimal,
};

const TOKENS_JSON: &str = include_str!("reported/tokens.json");

type Listed = HashMap<(u64, Address), HashSet<U256>>;

static LISTED: LazyLock<Listed> = LazyLock::new(|| {
    let raw: HashMap<String, Vec<String>> =
        serde_json::from_str(TOKENS_JSON).expect("reported/tokens.json parses");
    raw.into_iter()
        .map(|(key, ids)| {
            let (chain, contract) = key.split_once(':').expect("a chain:contract key");
            let key = (
                chain.parse().expect("a chain id"),
                contract.parse().expect("a contract address"),
            );
            let ids = ids
                .iter()
                .map(|id| parse_decimal(id).expect("a decimal token id"))
                .collect();
            (key, ids)
        })
        .collect()
});

/// The reported parcels, as `land_authz.estate_land` keys them.
static LISTED_PARCELS: LazyLock<Vec<String>> = LazyLock::new(|| {
    let land = LAND_MAINNET
        .land_registry
        .parse()
        .expect("the LAND registry's address");
    LISTED
        .get(&(ChainId::ETHEREUM.0, land))
        .map(|ids| ids.iter().map(U256::to_string).collect())
        .unwrap_or_default()
});

/// One existing token.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Token {
    pub chain_id: u64,
    pub contract: Address,
    pub token_id: U256,
}

impl Token {
    /// The token an asset row names, `None` for one that is not a token
    /// (`asset_type`) or does not read as one: the entry's own checks refuse
    /// a malformed asset.
    pub fn of_asset(
        chain_id: u64,
        asset_type: i64,
        contract: &str,
        token_id: Option<&str>,
    ) -> Option<Self> {
        (asset_type == i64::from(ASSET_TYPE_ERC721)).then_some(())?;
        Some(Self {
            chain_id,
            contract: contract.trim().parse().ok()?,
            token_id: parse_decimal(token_id?.trim()).ok()?,
        })
    }

    fn is_listed(&self) -> bool {
        LISTED
            .get(&(self.chain_id, self.contract))
            .is_some_and(|ids| ids.contains(&self.token_id))
    }

    /// Whether the token is an Estate of the chain that has reported parcels.
    fn is_estate(&self) -> bool {
        self.chain_id == ChainId::ETHEREUM.0
            && LAND_MAINNET.estate_registry.parse() == Ok(self.contract)
    }
}

/// Why a sale, an offer or a rental is not taken.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum Refusal {
    #[error("This item was reported as stolen, so this can't be completed.")]
    Reported,
    /// The Estate's parcels can't be read now, so nothing says it holds no
    /// reported one.
    #[error("This Estate's parcels can't be checked right now. Try again in a few minutes.")]
    Unchecked,
}

/// Refuses when any of `tokens` is reported, or is an Estate that holds a
/// reported parcel or whose LAND index can't answer.
///
/// Workload: a lookup in memory, and for an Estate only, one bounded read of
/// `land_authz.estate_land` by its primary key (the reported parcels) on the
/// LAND index's published snapshot.
pub async fn refuse(pool: &PgPool, tokens: impl IntoIterator<Item = Token>) -> Result<(), Refusal> {
    let mut estates = Vec::new();
    for token in tokens {
        if token.is_listed() {
            return Err(Refusal::Reported);
        }
        if token.is_estate() {
            estates.push(token.token_id.to_string());
        }
    }
    if estates.is_empty() || LISTED_PARCELS.is_empty() {
        return Ok(());
    }
    match any_holds_a_listed_parcel(pool, &estates).await {
        Ok(Some(false)) => Ok(()),
        Ok(Some(true)) => Err(Refusal::Reported),
        Ok(None) => Err(Refusal::Unchecked),
        Err(error) => {
            tracing::warn!(%error, "reported tokens: an Estate's parcels could not be read");
            Err(Refusal::Unchecked)
        }
    }
}

/// `None` while the LAND index may not answer. A database no LAND index ever
/// ran on (`LAND_AUTHZ_INDEX_ENABLED` off, the rentals read from the graph)
/// has no parcels to ask: the list alone answers there. One whose index ran
/// and was turned off keeps its cursor, so it stays `None`: its parcels are
/// out of date, not absent.
async fn any_holds_a_listed_parcel(
    pool: &PgPool,
    estates: &[String],
) -> Result<Option<bool>, sqlx::Error> {
    let Some(mut snapshot) = crate::land_authz::indexer::ready_snapshot(
        pool,
        LAND_MAINNET.network,
        LAND_MAINNET.land_registry,
        LAND_MAINNET.estate_registry,
    )
    .await?
    else {
        let indexed = crate::land_authz::indexer::cursor(pool, LAND_MAINNET.network)
            .await?
            .is_some();
        return Ok((!indexed).then_some(false));
    };
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM land_authz.estate_land \
         WHERE land_token_id = ANY($1::text[]::numeric[]) \
           AND estate_token_id = ANY($2::text[]::numeric[]))",
    )
    .bind(&*LISTED_PARCELS)
    .bind(estates)
    .fetch_one(&mut *snapshot.tx)
    .await
    .map(Some)
}

/// Whether a relayed meta-transaction sells, buys or offers on a listed
/// token. The relay's chain has no Estate, so the list alone answers.
pub fn relays_a_reported_sale(
    chain_id: u64,
    target: Address,
    full_data: &[u8],
) -> Result<bool, Undecodable> {
    let Some(call) = abi::decode_meta_tx_full(full_data) else {
        return Ok(false);
    };
    sold_tokens(chain_id, target, &call.function_signature)
        .map(|tokens| tokens.iter().any(Token::is_listed))
}

/// A sale call whose arguments do not decode, so nothing says which tokens it
/// names.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("the sale call does not decode")]
pub struct Undecodable;

/// The existing tokens a contract call sells, buys or offers on, a
/// `useCredits` read through to the call it wraps. The method alone decides,
/// whichever sale contract of the chain the call names; empty for a call that
/// is none of those.
pub fn sold_tokens(chain_id: u64, target: Address, call: &[u8]) -> Result<Vec<Token>, Undecodable> {
    let (Moves::Settled(assets) | Moves::Offered(assets)) = moves(chain_id, target, call)?;
    Ok(assets
        .into_iter()
        .filter_map(|asset| match asset.token {
            TokenRef::Token { token_id } => Some(Token {
                chain_id,
                contract: asset.contract.address(),
                token_id,
            }),
            TokenRef::Item { .. } => None,
        })
        .collect())
}

/// The assets a contract call settles a sale of, minted items included, read
/// as [`sold_tokens`] is; empty for a new offer, which sells nothing yet.
pub fn settled_assets(
    chain_id: u64,
    target: Address,
    call: &[u8],
) -> Result<Vec<AssetId>, Undecodable> {
    Ok(match moves(chain_id, target, call)? {
        Moves::Settled(assets) => assets,
        Moves::Offered(_) => Vec::new(),
    })
}

/// [`settled_assets`] of the call a relayed meta-transaction carries.
pub fn relayed_assets(
    chain_id: u64,
    target: Address,
    full_data: &[u8],
) -> Result<Vec<AssetId>, Undecodable> {
    match abi::decode_meta_tx_full(full_data) {
        Some(call) => settled_assets(chain_id, target, &call.function_signature),
        None => Ok(Vec::new()),
    }
}

/// What a call does with the assets it names.
enum Moves {
    Settled(Vec<AssetId>),
    /// Offers to buy them.
    Offered(Vec<AssetId>),
}

fn moves(chain_id: u64, target: Address, call: &[u8]) -> Result<Moves, Undecodable> {
    if call.starts_with(&USE_CREDITS_SELECTOR) {
        let used = useCreditsCall::decode_call(call).map_err(|_| Undecodable)?;
        let external = used._args.externalCall;
        let inner = [&external.selector[..], &external.data].concat();
        return sale_moves(chain_id, external.target, &inner);
    }
    sale_moves(chain_id, target, call)
}

fn sale_moves(chain_id: u64, target: Address, call: &[u8]) -> Result<Moves, Undecodable> {
    let chain = ChainId(chain_id);
    let token = |contract, id| vec![AssetId::token(chain, EvmAddress::new(contract), id)];
    let of_trades = |trades: Vec<offchain::Trade>| {
        trades
            .iter()
            .flat_map(|trade| trade.sent.iter().chain(&trade.received))
            .filter_map(|asset| {
                let contract = EvmAddress::new(asset.contractAddress);
                if asset.assetType == U256::from(ASSET_TYPE_ERC721) {
                    Some(AssetId::token(chain, contract, asset.value))
                } else if asset.assetType == U256::from(ASSET_TYPE_COLLECTION_ITEM) {
                    Some(AssetId::item(chain, contract, asset.value))
                } else {
                    None
                }
            })
            .collect()
    };
    // The legacy Bid contract settles a bid when it receives the token with
    // the bid's id: a transfer to it is a sale, any other is not.
    let transferred = |to, ids: Vec<U256>| {
        if abi::sale_target(chain_id, to) == Some(SaleKind::BidV2) {
            ids.into_iter().flat_map(|id| token(target, id)).collect()
        } else {
            Vec::new()
        }
    };
    let Some(selector) = call.first_chunk::<4>() else {
        return Ok(Moves::Settled(Vec::new()));
    };
    match *selector {
        offchain::acceptCall::SELECTOR => {
            offchain::acceptCall::decode_call(call).map(|c| of_trades(c._trades))
        }
        offchain::acceptWithCouponCall::SELECTOR => {
            offchain::acceptWithCouponCall::decode_call(call).map(|c| of_trades(c._trades))
        }
        abi::executeOrderCall::SELECTOR => {
            abi::executeOrderCall::decode_call(call).map(|c| token(c.nftAddress, c.assetId))
        }
        estate::safeExecuteOrderCall::SELECTOR => {
            estate::safeExecuteOrderCall::decode_call(call).map(|c| token(c.nftAddress, c.assetId))
        }
        abi::buyCall::SELECTOR => abi::buyCall::decode_call(call).map(|c| {
            c.itemsToBuy
                .iter()
                .flat_map(|entry| {
                    let collection = EvmAddress::new(entry.collection);
                    entry
                        .ids
                        .iter()
                        .map(move |id| AssetId::item(chain, collection, *id))
                })
                .collect()
        }),
        abi::placeBidCall::SELECTOR => {
            return abi::placeBidCall::decode_call(call)
                .map(|c| Moves::Offered(token(c._tokenAddress, c._tokenId)))
                .map_err(|_| Undecodable);
        }
        estate::placeBidCall::SELECTOR => {
            return estate::placeBidCall::decode_call(call)
                .map(|c| Moves::Offered(token(c._tokenAddress, c._tokenId)))
                .map_err(|_| Undecodable);
        }
        abi::safeTransferFromCall::SELECTOR => {
            abi::safeTransferFromCall::decode_call(call).map(|c| transferred(c.to, vec![c.tokenId]))
        }
        abi::safeBatchTransferFromCall::SELECTOR => {
            abi::safeBatchTransferFromCall::decode_call(call).map(|c| transferred(c.to, c.tokenIds))
        }
        _ => Ok(Vec::new()),
    }
    .map(Moves::Settled)
    .map_err(|_| Undecodable)
}

/// A parcel of the list, for the tests of the routes.
#[cfg(test)]
pub(crate) fn a_reported_parcel() -> String {
    LISTED_PARCELS[0].clone()
}

#[cfg(test)]
mod tests;
