//! The `collections` index on Polygon: the collection factories'
//! `ProxyCreated` logs and the events of every collection they created
//! (items added, rescued and edited, mints, global and item minters and
//! managers, approval, editability, completion, creatorship and ownership),
//! kept in `shop.collection_event` with the cursor advance and deleted past a
//! rewind. It is the native source `shop.collections` and `shop.items` are
//! to be folded from, in place of the collections subgraph; until that
//! projection exists the index only keeps the log, and its publication
//! (`folded_block`) says the log is complete to that block. The walk runs on
//! the node's Polygon chain, mainnet ([`POLYGON`]) or Amoy ([`AMOY`]).
//!
//! A window's address filter is fixed before its logs are read. A
//! collection created inside a window emits its `initialize` events right
//! after the factory's `ProxyCreated`, in the same transaction, so taking the
//! filter from the walked `ProxyCreated` logs would miss them. The filter
//! takes the factories' own lists instead (`collections(i)`, read by the gate
//! before each attempt into `shop.collection_hint`), a superset of what any
//! window can create; a window that walks a `ProxyCreated` of an address its
//! filter did not take fails before it commits, and the next attempt reads
//! the lists again. A hint is only a filter: a collection exists for the
//! index once its factory's `ProxyCreated` is walked.
//!
//! `initialize` sets the name, symbol, creator, approval and editability
//! without an event. They are read once per walked collection at the walk's
//! own cursor block, by the hash the walk stored for it
//! (`shop.collection_seed`, with that block), for the projection to take a
//! value from the last walked event that sets it, and from that read only
//! when no event does and the read is at or below the block it folds to. The
//! pass that walks a collection reads it before it publishes, and a fold
//! that would leave a walked collection without its read is not published:
//! the standing publication stays until a later pass has it. The gate reads
//! any still missing before each attempt.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};

use alloy_primitives::{Address, B256, Bytes, U256, hex};
use alloy_sol_types::{SolCall, SolEvent, SolValue, sol};
use anyhow::{Context, ensure};
use parking_lot::Mutex;
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool};

use super::casts::{self, RowCount};
use super::chain_walk::{self, ChainIndex, ChainNet, INDEXER_COLLECTIONS, LogGroup, Owner};
use super::collections_fold::{IMAGE_BASE, IMAGE_BASE_AMOY};
use crate::chain_index::curations;
use crate::chain_index::rpc::{BlockHeader, Cooldowns, HEADER_BATCH, Rpc, RpcLog};
use crate::chain_index::runtime::admission;

/// The collection factories on Polygon mainnet (`CollectionFactory` and
/// `CollectionFactoryV3` under `matic` in `evm/addresses.json`) with the
/// block the pinned collections subgraph starts each from
/// (`decentraland/collections-graph` `config/matic.json` at ab6c586).
pub const FACTORIES: [(&str, u64); 2] = [
    ("0xb549b2442b2bd0a53795bc5cdcbfe0caf7aca9f8", 15_202_000),
    ("0x3195e88ae10704b359764cb38e429d24f1c2f781", 28_121_692),
];

/// The first mainnet factory's start: a full history begins here.
pub const START_BLOCK: u64 = FACTORIES[0].1;

/// One Polygon chain's collection factories, in deployment order, each with
/// the block a full history of it starts at, and how the collections subgraph
/// of that chain names what they create.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Factories {
    pub(super) chain: i64,
    contracts: &'static [(&'static str, u64)],
    /// The CollectionStore: what it may mint is on sale there, and its mints
    /// are primary sales.
    pub(super) store: &'static str,
    /// The network segment of its collection and item URNs.
    urn_protocol: &'static str,
    /// The base of its items' thumbnails.
    image_base: &'static str,
}

/// Polygon mainnet's [`FACTORIES`].
pub const POLYGON: Factories = Factories {
    chain: 137,
    contracts: &FACTORIES,
    store: super::sales_index::STORE_MATIC,
    urn_protocol: "matic",
    image_base: IMAGE_BASE,
};

/// Amoy's single `CollectionFactoryV3` (`amoy` in `evm/addresses.json`),
/// from the same subgraph's `config/amoy.json` `address_factory_v3` and
/// `startBlock_factory_v3` (`decentraland/collections-graph` at ab6c586).
pub const AMOY: Factories = Factories {
    chain: 80_002,
    contracts: &[("0x802de0c509add2ee29de24de7225daaff4741c43", 5_763_249)],
    store: super::sales_index::STORE_AMOY,
    urn_protocol: "amoy",
    image_base: IMAGE_BASE_AMOY,
};

impl Factories {
    /// The factories of the Polygon chain `chain_id`, or `None` for a chain
    /// that deploys none.
    pub fn for_chain(chain_id: i64) -> Option<Self> {
        [POLYGON, AMOY].into_iter().find(|f| f.chain == chain_id)
    }

    /// The first factory's start: a full history begins here.
    pub fn start_block(self) -> u64 {
        self.contracts[0].1
    }

    /// What every collection URN of the chain starts with.
    pub fn urn_prefix(self) -> String {
        format!("urn:decentraland:{}:collections-v2:", self.urn_protocol)
    }

    pub fn collection_urn(self, contract: &str) -> String {
        format!("{}{contract}", self.urn_prefix())
    }

    pub fn item_image(self, item_urn: &str) -> String {
        format!("{}/{item_urn}/thumbnail", self.image_base)
    }

    fn deployed(self, emitter: &str) -> bool {
        self.contracts.iter().any(|(f, _)| *f == emitter)
    }
}

/// List indexes one refresh reads at most: a size an endpoint misreports
/// costs a bounded read, and a fresh node fills its lists over several
/// attempts.
pub const HINT_READS_PER_REFRESH: usize = 1_000;

/// Maximum list indexes read and kept together.
pub const HINT_CHUNK: usize = 200;

/// Check after each batch or individual response so a slow provider can
/// make factory hints and creation reads durable within the idle window.
const READ_FLUSH_AFTER: std::time::Duration = std::time::Duration::from_secs(30);

/// The largest list size taken as an answer: no factory lists near this
/// many collections, so a larger one is a faulty endpoint's.
pub const MAX_LIST_SIZE: u32 = 1_000_000;

/// What one refresh of the factory lists did: the hints it added or made
/// final, the indexes below the finalized size it left for the next one,
/// and the provisional indexes past it the budget left unread.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Refreshed {
    pub added: usize,
    pub remaining: usize,
    pub provisional_unread: usize,
}

/// The first key of the advisory lock (with the network's chain id) over the
/// gate's reads of the chain, the factory lists and the creation reads:
/// `read`. A rewind holds it exclusive, a write of those reads shared.
pub const READS_LOCK: i32 = 0x7265_6164;

/// Calls per JSON-RPC batch the gate sends (one HTTP request each).
pub const CALLS_PER_BATCH: usize = 100;

/// Collections whose creation state one gate (or one pass, before it
/// publishes) reads at most; the rest wait for the next attempt, so a fresh
/// node's first gates stay short.
pub const SEEDS_PER_GATE: usize = 500;

/// How long a pass's creation reads may take before its publication waits
/// for a later pass ([`CollectionsIndex::reading`]).
pub const CREATION_READ_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// Heights of final factory list rows one gate asks the endpoint for at
/// most ([`revalidate_reads`]); the rest wait for the next attempts, in turn.
pub const HEIGHTS_PER_GATE: usize = 100;

sol! {
    interface Factory {
        event ProxyCreated(address indexed _address, bytes32 _salt);
        function collectionsSize() external view returns (uint256);
        function collections(uint256 index) external view returns (address);
    }

    interface Collection {
        struct Item {
            string rarity;
            uint256 maxSupply;
            uint256 totalSupply;
            uint256 price;
            address beneficiary;
            string metadata;
            string contentHash;
        }
        event AddItem(uint256 indexed _itemId, Item _item);
        event RescueItem(uint256 indexed _itemId, string _contentHash, string _metadata);
        event UpdateItemData(uint256 indexed _itemId, uint256 _price, address _beneficiary, string _metadata);
        event Issue(address indexed _beneficiary, uint256 indexed _tokenId, uint256 indexed _itemId, uint256 _issuedId, address _caller);
        event SetGlobalMinter(address indexed _minter, bool _value);
        event SetGlobalManager(address indexed _manager, bool _value);
        event SetItemMinter(uint256 indexed _itemId, address indexed _minter, uint256 _value);
        event SetItemManager(uint256 indexed _itemId, address indexed _manager, bool _value);
        event SetApproved(bool _previousValue, bool _newValue);
        event SetEditable(bool _previousValue, bool _newValue);
        event Complete();
        event CreatorshipTransferred(address indexed _previousCreator, address indexed _newCreator);
        event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
        function name() external view returns (string);
        function symbol() external view returns (string);
        function creator() external view returns (address);
        function isApproved() external view returns (bool);
        function isEditable() external view returns (bool);
    }
}

pub const KIND_PROXY_CREATED: &str = "proxy_created";
pub const KIND_ADD_ITEM: &str = "add_item";
pub const KIND_RESCUE_ITEM: &str = "rescue_item";
pub const KIND_UPDATE_ITEM_DATA: &str = "update_item_data";
pub const KIND_ISSUE: &str = "issue";
pub const KIND_SET_GLOBAL_MINTER: &str = "set_global_minter";
pub const KIND_SET_GLOBAL_MANAGER: &str = "set_global_manager";
pub const KIND_SET_ITEM_MINTER: &str = "set_item_minter";
pub const KIND_SET_ITEM_MANAGER: &str = "set_item_manager";
pub const KIND_SET_APPROVED: &str = "set_approved";
pub const KIND_SET_EDITABLE: &str = "set_editable";
pub const KIND_COMPLETE: &str = "complete";
pub const KIND_CREATORSHIP_TRANSFERRED: &str = "creatorship_transferred";
pub const KIND_OWNERSHIP_TRANSFERRED: &str = "ownership_transferred";

/// The topics walked on every collection, in the event declaration order.
pub const COLLECTION_TOPICS: [B256; 13] = [
    Collection::AddItem::SIGNATURE_HASH,
    Collection::RescueItem::SIGNATURE_HASH,
    Collection::UpdateItemData::SIGNATURE_HASH,
    Collection::Issue::SIGNATURE_HASH,
    Collection::SetGlobalMinter::SIGNATURE_HASH,
    Collection::SetGlobalManager::SIGNATURE_HASH,
    Collection::SetItemMinter::SIGNATURE_HASH,
    Collection::SetItemManager::SIGNATURE_HASH,
    Collection::SetApproved::SIGNATURE_HASH,
    Collection::SetEditable::SIGNATURE_HASH,
    Collection::Complete::SIGNATURE_HASH,
    Collection::CreatorshipTransferred::SIGNATURE_HASH,
    Collection::OwnershipTransferred::SIGNATURE_HASH,
];

/// One row of `shop.collection_event`. `contract_address` is the collection
/// (for `proxy_created`, the one created). The other columns hold what each
/// kind carries and are NULL otherwise:
/// - `account`: the factory of a `proxy_created`; the minter or manager of
///   the four `set_*_minter`/`set_*_manager`; the new creator or owner of a
///   transfer; the caller of an `issue`.
/// - `previous_account`: the previous creator or owner of a transfer.
/// - `flag`: the value of `set_global_minter`, `set_global_manager` and
///   `set_item_manager`; the new value of `set_approved` and `set_editable`.
/// - `amount`: the price of `add_item` and `update_item_data`, the allowance
///   of `set_item_minter`, the issued id of an `issue`.
/// - `max_supply`, `rarity`: `add_item`'s; `beneficiary`: `add_item`'s and
///   `update_item_data`'s; `metadata`: `add_item`'s, `rescue_item`'s and
///   `update_item_data`'s; `content_hash`: `add_item`'s and `rescue_item`'s.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CollectionEvent {
    pub block_number: i64,
    pub log_index: i32,
    pub block_time: i64,
    pub kind: &'static str,
    pub contract_address: String,
    pub item_id: Option<String>,
    pub account: Option<String>,
    pub previous_account: Option<String>,
    pub flag: Option<bool>,
    pub amount: Option<String>,
    pub max_supply: Option<String>,
    pub rarity: Option<String>,
    pub beneficiary: Option<String>,
    pub metadata: Option<String>,
    pub content_hash: Option<String>,
    /// The log's transaction, lowercase: kept for the kinds a committee
    /// curation can be ([`curations::TX_KINDS`]).
    pub tx_hash: Option<String>,
}

pub(super) fn address(a: Address) -> String {
    format!("{a:#x}")
}

/// A string as Postgres `text` stores it: NUL removed (the contracts take
/// any bytes; `decode_raw_log` already read them as lossy UTF-8).
pub(super) fn text(s: String) -> String {
    if s.contains('\0') {
        s.replace('\0', "")
    } else {
        s
    }
}

/// One log as a row: `Ok(None)` for a topic the index does not walk, an
/// error for a log of a walked topic that does not decode (the factories'
/// collections share one ABI, so it is not data to skip).
pub fn decode_log(
    factories: Factories,
    log: &RpcLog,
    block_time: i64,
) -> anyhow::Result<Option<CollectionEvent>> {
    let (block, index) = chain_walk::log_position(log);
    ensure!(
        block >= 0 && block != i64::MAX && (0..=i64::from(i32::MAX)).contains(&index),
        "collections log without a valid position"
    );
    let index = i32::try_from(index).context("collections log without a valid position")?;
    let topics = log
        .topics
        .iter()
        .map(|t| t.parse::<B256>())
        .collect::<Result<Vec<_>, _>>()
        .context("collections log topic")?;
    let Some(topic0) = topics.first().copied() else {
        return Ok(None);
    };
    let data = hex::decode(log.data.trim_start_matches("0x")).context("collections log data")?;
    let emitter = log.address.to_ascii_lowercase();
    let tx_hash = log.transaction_hash.as_deref().map(str::to_ascii_lowercase);
    let base = |kind: &'static str| CollectionEvent {
        block_number: block,
        log_index: index,
        block_time,
        kind,
        contract_address: emitter.clone(),
        tx_hash: tx_hash.clone(),
        ..Default::default()
    };
    let decoded = |what: &'static str| {
        move |e: alloy_sol_types::Error| anyhow::anyhow!("{what} at block {block} log {index}: {e}")
    };
    let event = match topic0 {
        Factory::ProxyCreated::SIGNATURE_HASH => {
            ensure!(
                factories.deployed(&emitter),
                "ProxyCreated at block {block} log {index} from {emitter}, not a collection factory"
            );
            let e = Factory::ProxyCreated::decode_raw_log(topics, &data)
                .map_err(decoded("ProxyCreated"))?;
            CollectionEvent {
                contract_address: address(e._address),
                account: Some(emitter.clone()),
                ..base(KIND_PROXY_CREATED)
            }
        }
        Collection::AddItem::SIGNATURE_HASH => {
            let e =
                Collection::AddItem::decode_raw_log(topics, &data).map_err(decoded("AddItem"))?;
            CollectionEvent {
                item_id: Some(e._itemId.to_string()),
                amount: Some(e._item.price.to_string()),
                max_supply: Some(e._item.maxSupply.to_string()),
                rarity: Some(text(e._item.rarity)),
                beneficiary: Some(address(e._item.beneficiary)),
                metadata: Some(text(e._item.metadata)),
                content_hash: Some(text(e._item.contentHash)),
                ..base(KIND_ADD_ITEM)
            }
        }
        Collection::RescueItem::SIGNATURE_HASH => {
            let e = Collection::RescueItem::decode_raw_log(topics, &data)
                .map_err(decoded("RescueItem"))?;
            CollectionEvent {
                item_id: Some(e._itemId.to_string()),
                metadata: Some(text(e._metadata)),
                content_hash: Some(text(e._contentHash)),
                ..base(KIND_RESCUE_ITEM)
            }
        }
        Collection::UpdateItemData::SIGNATURE_HASH => {
            let e = Collection::UpdateItemData::decode_raw_log(topics, &data)
                .map_err(decoded("UpdateItemData"))?;
            CollectionEvent {
                item_id: Some(e._itemId.to_string()),
                amount: Some(e._price.to_string()),
                beneficiary: Some(address(e._beneficiary)),
                metadata: Some(text(e._metadata)),
                ..base(KIND_UPDATE_ITEM_DATA)
            }
        }
        Collection::Issue::SIGNATURE_HASH => {
            let e = Collection::Issue::decode_raw_log(topics, &data).map_err(decoded("Issue"))?;
            CollectionEvent {
                item_id: Some(e._itemId.to_string()),
                amount: Some(e._issuedId.to_string()),
                account: Some(address(e._caller)),
                ..base(KIND_ISSUE)
            }
        }
        Collection::SetGlobalMinter::SIGNATURE_HASH => {
            let e = Collection::SetGlobalMinter::decode_raw_log(topics, &data)
                .map_err(decoded("SetGlobalMinter"))?;
            CollectionEvent {
                account: Some(address(e._minter)),
                flag: Some(e._value),
                ..base(KIND_SET_GLOBAL_MINTER)
            }
        }
        Collection::SetGlobalManager::SIGNATURE_HASH => {
            let e = Collection::SetGlobalManager::decode_raw_log(topics, &data)
                .map_err(decoded("SetGlobalManager"))?;
            CollectionEvent {
                account: Some(address(e._manager)),
                flag: Some(e._value),
                ..base(KIND_SET_GLOBAL_MANAGER)
            }
        }
        Collection::SetItemMinter::SIGNATURE_HASH => {
            let e = Collection::SetItemMinter::decode_raw_log(topics, &data)
                .map_err(decoded("SetItemMinter"))?;
            CollectionEvent {
                item_id: Some(e._itemId.to_string()),
                account: Some(address(e._minter)),
                amount: Some(e._value.to_string()),
                ..base(KIND_SET_ITEM_MINTER)
            }
        }
        Collection::SetItemManager::SIGNATURE_HASH => {
            let e = Collection::SetItemManager::decode_raw_log(topics, &data)
                .map_err(decoded("SetItemManager"))?;
            CollectionEvent {
                item_id: Some(e._itemId.to_string()),
                account: Some(address(e._manager)),
                flag: Some(e._value),
                ..base(KIND_SET_ITEM_MANAGER)
            }
        }
        Collection::SetApproved::SIGNATURE_HASH => {
            let e = Collection::SetApproved::decode_raw_log(topics, &data)
                .map_err(decoded("SetApproved"))?;
            CollectionEvent {
                flag: Some(e._newValue),
                ..base(KIND_SET_APPROVED)
            }
        }
        Collection::SetEditable::SIGNATURE_HASH => {
            let e = Collection::SetEditable::decode_raw_log(topics, &data)
                .map_err(decoded("SetEditable"))?;
            CollectionEvent {
                flag: Some(e._newValue),
                ..base(KIND_SET_EDITABLE)
            }
        }
        Collection::Complete::SIGNATURE_HASH => {
            Collection::Complete::decode_raw_log(topics, &data).map_err(decoded("Complete"))?;
            base(KIND_COMPLETE)
        }
        Collection::CreatorshipTransferred::SIGNATURE_HASH => {
            let e = Collection::CreatorshipTransferred::decode_raw_log(topics, &data)
                .map_err(decoded("CreatorshipTransferred"))?;
            CollectionEvent {
                account: Some(address(e._newCreator)),
                previous_account: Some(address(e._previousCreator)),
                ..base(KIND_CREATORSHIP_TRANSFERRED)
            }
        }
        Collection::OwnershipTransferred::SIGNATURE_HASH => {
            let e = Collection::OwnershipTransferred::decode_raw_log(topics, &data)
                .map_err(decoded("OwnershipTransferred"))?;
            CollectionEvent {
                account: Some(address(e.newOwner)),
                previous_account: Some(address(e.previousOwner)),
                ..base(KIND_OWNERSHIP_TRANSFERRED)
            }
        }
        _ => return Ok(None),
    };
    Ok(Some(event))
}

/// Inserts `rows` (duplicates dropped); the rows written.
pub async fn insert_events(
    conn: &mut PgConnection,
    net: ChainNet,
    rows: &[CollectionEvent],
) -> anyhow::Result<usize> {
    let mut written = 0usize;
    for chunk in rows.chunks(1_000) {
        let inserted: Vec<(i64, i32)> = sqlx::query_as(
            "INSERT INTO shop.collection_event \
                 (network, block_number, log_index, block_time, kind, contract_address, item_id, account, \
                  previous_account, flag, amount, max_supply, rarity, beneficiary, metadata, content_hash) \
             SELECT $1, b, l, t, k, c, i::numeric, a, pa, f, am::numeric, ms::numeric, r, bn, m, h \
             FROM UNNEST($2::bigint[], $3::int[], $4::bigint[], $5::text[], $6::text[], $7::text[], $8::text[], \
                         $9::text[], $10::bool[], $11::text[], $12::text[], $13::text[], $14::text[], $15::text[], \
                         $16::text[]) \
                  AS u(b, l, t, k, c, i, a, pa, f, am, ms, r, bn, m, h) \
             ON CONFLICT (network, block_number, log_index) DO NOTHING \
             RETURNING block_number, log_index",
        )
        .bind(net.db_name())
        .bind(chain_walk::event_column(chunk, |r| r.block_number))
        .bind(chain_walk::event_column(chunk, |r| r.log_index))
        .bind(chain_walk::event_column(chunk, |r| r.block_time))
        .bind(chain_walk::event_column(chunk, |r| r.kind))
        .bind(chain_walk::event_column(chunk, |r| r.contract_address.as_str()))
        .bind(chain_walk::event_column(chunk, |r| r.item_id.as_deref()))
        .bind(chain_walk::event_column(chunk, |r| r.account.as_deref()))
        .bind(chain_walk::event_column(chunk, |r| r.previous_account.as_deref()))
        .bind(chain_walk::event_column(chunk, |r| r.flag))
        .bind(chain_walk::event_column(chunk, |r| r.amount.as_deref()))
        .bind(chain_walk::event_column(chunk, |r| r.max_supply.as_deref()))
        .bind(chain_walk::event_column(chunk, |r| r.rarity.as_deref()))
        .bind(chain_walk::event_column(chunk, |r| r.beneficiary.as_deref()))
        .bind(chain_walk::event_column(chunk, |r| r.metadata.as_deref()))
        .bind(chain_walk::event_column(chunk, |r| r.content_hash.as_deref()))
        .fetch_all(&mut *conn)
        .await?;
        written += inserted.len();
        insert_txs(conn, net, chunk, &inserted.into_iter().collect()).await?;
    }
    Ok(written)
}

/// The rows of the curation-kind events this insert wrote (`inserted`, the
/// positions its event insert returned), unresolved for the gate
/// ([`resolve_curators_until`]), each with its log's transaction hash: the walked
/// branch's own evidence, the only one a row ever takes. An event the insert
/// found already stored (another write's) gets no row here, nor does a log
/// without a well-formed hash; its collection's curations stay unknown until
/// the collections walk reads it again. Polygon only: the subgraph's curations
/// are Polygon's.
async fn insert_txs(
    conn: &mut PgConnection,
    net: ChainNet,
    rows: &[CollectionEvent],
    inserted: &HashSet<(i64, i32)>,
) -> anyhow::Result<()> {
    if net != ChainNet::Matic {
        return Ok(());
    }
    let txs: Vec<(&CollectionEvent, &str)> = rows
        .iter()
        .filter(|r| {
            curations::TX_KINDS.contains(&r.kind)
                && inserted.contains(&(r.block_number, r.log_index))
        })
        .filter_map(|r| Some((r, r.tx_hash.as_deref().filter(|h| is_tx_hash(h))?)))
        .collect();
    if txs.is_empty() {
        return Ok(());
    }
    sqlx::query(
        "INSERT INTO shop.collection_event_tx (network, block_number, log_index, tx_hash) \
         SELECT $1, b, l, h FROM UNNEST($2::bigint[], $3::int[], $4::text[]) AS u(b, l, h) \
         ON CONFLICT (network, block_number, log_index) DO NOTHING",
    )
    .bind(net.db_name())
    .bind(txs.iter().map(|(r, _)| r.block_number).collect::<Vec<_>>())
    .bind(txs.iter().map(|(r, _)| r.log_index).collect::<Vec<_>>())
    .bind(txs.iter().map(|(_, h)| *h).collect::<Vec<_>>())
    .execute(&mut *conn)
    .await?;
    Ok(())
}

pub(super) fn is_tx_hash(h: &str) -> bool {
    h.len() == 66
        && h.starts_with("0x")
        && h[2..]
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// A collection the filter may take and the factory that listed it (`None`
/// for a walked one with no hint).
pub type Known = (String, Option<String>);

/// The Polygon walk. `addresses` keeps, per pass, the hinted and walked
/// collections; `filter` the collections the current window's groups took,
/// for its `write` to check.
pub struct CollectionsIndex {
    factories: Factories,
    addresses: Mutex<Option<Vec<Known>>>,
    filter: Mutex<HashSet<String>>,
    /// Whether its publication projects the log into `shop.collections`
    /// and `shop.items` (a process that runs no collections mirror);
    /// otherwise it keeps the log alone.
    project: bool,
    /// Where a projecting pass takes the creation reads of what it walked
    /// before it publishes; without it only the gate reads them.
    reads: Option<CreationReads>,
}

/// The endpoint a pass takes its creation reads from, and how long it waits
/// for them.
struct CreationReads {
    http: crate::http::Outbound,
    url: String,
    holds: Cooldowns,
    timeout: std::time::Duration,
}

impl Default for CollectionsIndex {
    fn default() -> Self {
        Self::on(POLYGON, false)
    }
}

impl CollectionsIndex {
    /// The mainnet walk keeping the log alone.
    pub fn new() -> Self {
        Self::default()
    }

    /// The walk over `factories`' chain, projecting the log into the
    /// catalogue when `project`.
    pub fn on(factories: Factories, project: bool) -> Self {
        Self {
            factories,
            addresses: Mutex::default(),
            filter: Mutex::default(),
            project,
            reads: None,
        }
    }

    /// The walk, each projecting pass taking the creation reads of the
    /// collections it walked from `url` before it publishes, within
    /// [`CREATION_READ_TIMEOUT`] ([`ChainIndex::fold`]).
    pub fn reading(mut self, http: crate::http::Outbound, url: String, holds: Cooldowns) -> Self {
        self.reads = Some(CreationReads {
            http,
            url,
            holds,
            timeout: CREATION_READ_TIMEOUT,
        });
        self
    }

    /// [`CollectionsIndex::reading`]'s reads, waited for `timeout` at most.
    #[cfg(test)]
    fn reading_within(mut self, timeout: std::time::Duration) -> Self {
        if let Some(reads) = &mut self.reads {
            reads.timeout = timeout;
        }
        self
    }

    /// The hinted and walked collections, read once per pass.
    async fn load(&self, pool: &PgPool) -> anyhow::Result<Vec<Known>> {
        if let Some(known) = self.addresses.lock().clone() {
            return Ok(known);
        }
        let known: Vec<Known> = sqlx::query_as(
            "SELECT address, factory FROM shop.collection_hint WHERE network = $1 \
             UNION \
             SELECT e.contract_address, NULL FROM shop.collection_event e \
             WHERE e.network = $1 AND e.kind = 'proxy_created' \
               AND NOT EXISTS (SELECT 1 FROM shop.collection_hint h WHERE h.network = $1 AND h.address = e.contract_address)",
        )
        .bind(ChainNet::Matic.db_name())
        .fetch_all(pool)
        .await?;
        *self.addresses.lock() = Some(known.clone());
        Ok(known)
    }

    fn reset(&self) {
        *self.addresses.lock() = None;
        self.filter.lock().clear();
    }
}

/// The groups of window `[_, to]` over `known` (address, factory): each
/// factory deployed by `to` with `ProxyCreated`, and every collection of
/// those factories (and every walked one) with the collection topics.
pub fn groups_for(
    factories: Factories,
    to: u64,
    known: &[Known],
) -> (Vec<LogGroup>, HashSet<String>) {
    let live: Vec<&str> = factories
        .contracts
        .iter()
        .filter(|(_, from)| *from <= to)
        .map(|(f, _)| *f)
        .collect();
    let mut collections: Vec<String> = known
        .iter()
        .filter(|(_, factory)| factory.as_deref().is_none_or(|f| live.contains(&f)))
        .map(|(a, _)| a.clone())
        .collect();
    collections.sort();
    collections.dedup();
    let filter: HashSet<String> = collections.iter().cloned().collect();
    let topics: Vec<String> = COLLECTION_TOPICS
        .iter()
        .map(|t| format!("{t:#x}"))
        .collect();
    let mut groups = vec![LogGroup {
        addresses: live.iter().map(|f| f.to_string()).collect(),
        topics: json!([[format!("{:#x}", Factory::ProxyCreated::SIGNATURE_HASH)]]),
    }];
    if !collections.is_empty() {
        groups.push(LogGroup {
            addresses: collections,
            topics: json!([topics]),
        });
    }
    (groups, filter)
}

#[async_trait::async_trait]
impl ChainIndex for CollectionsIndex {
    fn indexer(&self) -> &'static str {
        INDEXER_COLLECTIONS
    }

    fn net(&self) -> ChainNet {
        ChainNet::Matic
    }

    fn chain_id(&self) -> i64 {
        self.factories.chain
    }

    fn start_block(&self) -> u64 {
        self.factories.start_block()
    }

    fn abandon(&self) {
        self.reset();
    }

    fn begin_pass(&self) {
        self.reset();
    }

    async fn groups(
        &self,
        pool: &PgPool,
        _from: u64,
        to: u64,
        _anchor: (u64, i64),
    ) -> anyhow::Result<Vec<LogGroup>> {
        let known = self.load(pool).await?;
        let (groups, filter) = groups_for(self.factories, to, &known);
        *self.filter.lock() = filter;
        Ok(groups)
    }

    async fn write(
        &self,
        conn: &mut PgConnection,
        logs: &[RpcLog],
        times: &HashMap<i64, i64>,
    ) -> anyhow::Result<usize> {
        let mut rows = Vec::with_capacity(logs.len());
        for log in logs {
            let block = chain_walk::log_position(log).0;
            let time = times
                .get(&block)
                .copied()
                .with_context(|| format!("collections: no block time for block {block}"))?;
            if let Some(row) = decode_log(self.factories, log, time)? {
                rows.push(row);
            }
        }
        {
            let filter = self.filter.lock();
            if let Some(missed) = rows
                .iter()
                .find(|r| r.kind == KIND_PROXY_CREATED && !filter.contains(&r.contract_address))
            {
                anyhow::bail!(
                    "collections matic: block {} created {}, which this window's filter did not take; \
                     the next attempt reads the factory lists again",
                    missed.block_number,
                    missed.contract_address
                );
            }
        }
        insert_events(conn, ChainNet::Matic, &rows).await
    }

    /// Deletes the log past `to` and the creation reads taken past it, makes
    /// the factory list rows read past it provisional again (a branch the
    /// chain may have left), raises the walk's epoch and clears the
    /// projection's block. An operator's rebuild runs it from the start. It
    /// holds the reads lock exclusive first, so a read written while it runs
    /// is undone by it, and one taken before it is refused after it
    /// ([`ReadsToken`]).
    async fn rewind(&self, conn: &mut PgConnection, to: i64) -> anyhow::Result<()> {
        sqlx::query("SELECT pg_advisory_xact_lock($1, $2)")
            .bind(READS_LOCK)
            .bind(ChainNet::Matic.chain_id_i32())
            .execute(&mut *conn)
            .await?;
        sqlx::query("DELETE FROM shop.collection_event WHERE network = $1 AND block_number > $2")
            .bind(ChainNet::Matic.db_name())
            .bind(to)
            .execute(&mut *conn)
            .await?;
        sqlx::query("DELETE FROM shop.collection_seed WHERE network = $1 AND read_block > $2")
            .bind(ChainNet::Matic.db_name())
            .bind(to)
            .execute(&mut *conn)
            .await?;
        sqlx::query(
            "UPDATE shop.collection_hint SET finalized = false, read_block = NULL, read_hash = NULL, \
                    verified = false \
             WHERE network = $1 AND finalized AND (read_block IS NULL OR read_block > $2)",
        )
        .bind(ChainNet::Matic.db_name())
        .bind(to)
        .execute(&mut *conn)
        .await?;
        sqlx::query(
            "INSERT INTO shop.collection_walk (network, epoch) VALUES ($1, 1) \
             ON CONFLICT (network) DO UPDATE SET epoch = shop.collection_walk.epoch + 1",
        )
        .bind(ChainNet::Matic.db_name())
        .execute(&mut *conn)
        .await?;
        super::collections_projection::invalidate(conn, ChainNet::Matic).await?;
        self.reset();
        Ok(())
    }

    /// The log is the fold: the catalogue is projected from it when the
    /// fold is published ([`ChainIndex::publish`]). A projecting pass first
    /// takes the creation reads of the collections walked since the standing
    /// publication, at the block it reached ([`read_seeds`] with
    /// [`Unread::SincePublication`]), within the reads' timeout, so the
    /// publication finds them. A read that fails or times out is logged and
    /// fails nothing: the publication waits for it.
    async fn fold(
        &self,
        pool: &PgPool,
        _since: Option<i64>,
        upto: i64,
        _owner: &Owner,
    ) -> anyhow::Result<bool> {
        let Some(reads) = self.reads.as_ref().filter(|_| self.project) else {
            return Ok(true);
        };
        let cost = crate::chain_index::rpc::RpcCost::new(
            INDEXER_COLLECTIONS,
            self.net().db_name(),
            "seeds",
        );
        let rpc = Rpc::at(&reads.http, &reads.url)
            .with_cooldowns(&reads.holds)
            .with_cost(&cost);
        let read = async {
            reads.holds.ended(&reads.url).await;
            read_seeds(pool, &rpc, Unread::SincePublication).await
        };
        match tokio::time::timeout(reads.timeout, read).await {
            Ok(Ok(0)) => {}
            Ok(Ok(seeded)) => tracing::info!(
                upto,
                seeded,
                "collections matic: creation state read before the publication"
            ),
            Ok(Err(e)) => tracing::warn!(
                upto,
                error = %format!("{e:#}"),
                "collections matic: reading creation state before the publication failed; the publication waits for a later pass"
            ),
            Err(_) => tracing::warn!(
                upto,
                timeout_ms = casts::millis(reads.timeout),
                "collections matic: reading creation state before the publication timed out; the publication waits for a later pass"
            ),
        }
        Ok(true)
    }

    /// Projects the log into the catalogue when this process owns it
    /// ([`super::collections_projection::project_in`]), in the transaction
    /// that publishes the fold at `upto`: a reader's snapshot sees the rows,
    /// the block they stand at and the publication together, so the
    /// projection and the publication never disagree. A projection that
    /// leaves a walked collection waiting for its creation read is not
    /// published: its transaction rolls back and the standing publication,
    /// whose catalogue is complete, keeps serving.
    async fn publish(&self, conn: &mut PgConnection, upto: i64) -> anyhow::Result<Option<String>> {
        if !self.project {
            return Ok(None);
        }
        let out = super::collections_projection::project_in(
            conn,
            ChainNet::Matic,
            self.factories.chain,
            upto,
        )
        .await?;
        if out.waiting > 0 {
            return Ok(Some(format!(
                "{} walked matic collections wait for their creation read",
                out.waiting
            )));
        }
        tracing::info!(
            upto,
            rebuilt = out.rebuilt,
            collections = out.collections,
            replayed = out.replayed,
            "collections matic: projected"
        );
        Ok(None)
    }
}

/// The block parameter of a read of the state at the block whose hash is
/// `hash` (EIP-1898): what is read and the hash it is stored with are one
/// block's, and the read is refused once that block is not canonical.
pub fn at_block(hash: &str) -> Value {
    json!({ "blockHash": hash, "requireCanonical": true })
}

/// What one `eth_call` answered: the bytes it returned, `None` when it
/// returned nothing or reverted (no contract at the block), or the JSON-RPC
/// error code of any other refusal (`-1` for an answer that never came).
pub type Answer = Result<Option<Vec<u8>>, i64>;

fn answer_of(envelope: &Value) -> Answer {
    if let Some(result) = envelope.get("result") {
        return Ok(result
            .as_str()
            .and_then(|s| hex::decode(s.trim_start_matches("0x")).ok())
            .filter(|b| !b.is_empty()));
    }
    let error = envelope.get("error");
    let code = error.and_then(|e| e.get("code")).and_then(Value::as_i64);
    let reverted = code == Some(3)
        || error
            .and_then(|e| e.get("message"))
            .and_then(Value::as_str)
            .is_some_and(|m| m.to_ascii_lowercase().contains("revert"));
    if reverted {
        Ok(None)
    } else {
        Err(code.unwrap_or(-1))
    }
}

/// The answers of `calls` (to, data) at `block`, in their order, sent as
/// [`rpc_envelopes`] sends them. A call the endpoint answers with an error,
/// inside a batch answered whole, keeps its code.
pub async fn eth_calls(
    rpc: &Rpc<'_>,
    calls: &[(String, Vec<u8>)],
    block: &Value,
) -> anyhow::Result<Vec<Answer>> {
    let requests = eth_requests(calls, block);
    Ok(rpc_envelopes(rpc, &requests)
        .await?
        .iter()
        .map(answer_of)
        .collect())
}

fn eth_requests(calls: &[(String, Vec<u8>)], block: &Value) -> Vec<(&'static str, Value)> {
    calls
        .iter()
        .map(|(to, data)| {
            (
                "eth_call",
                json!([{ "to": to, "data": format!("0x{}", hex::encode(data)) }, block]),
            )
        })
        .collect()
}

/// The envelopes of `requests` (method, params), in their order, in
/// JSON-RPC batches of at most [`CALLS_PER_BATCH`]. A batch the endpoint
/// refuses (a transport error, a status, or an answer that lacks some of its
/// requests, as geth answers a batch past its limit) is halved and sent
/// again; a single request it refuses as a batch is sent as a plain request,
/// whose failure fails the read. A batch answered with no element at all (an
/// endpoint that does not take batches) is sent request by request.
pub async fn rpc_envelopes(
    rpc: &Rpc<'_>,
    requests: &[(&str, Value)],
) -> anyhow::Result<Vec<Value>> {
    let mut out = Vec::with_capacity(requests.len());
    PendingCalls::new(requests)
        .read_into(rpc, None, &mut out)
        .await?;
    Ok(out)
}

enum RequestGroup {
    Batch(usize, usize),
    Split(usize, usize),
    Single(usize),
}

/// Keep the unprocessed suffix in reverse order. Splits and plain requests
/// stay queued across commits, preserving both request IDs and fallback mode.
struct PendingCalls<'a> {
    requests: &'a [(&'a str, Value)],
    todo: Vec<RequestGroup>,
}

/// Save the prefix before another response like the last one would cross
/// the target. A slower next response or a lock wait can still time out.
fn flush_due(deadline: tokio::time::Instant, sent: tokio::time::Instant) -> bool {
    let now = tokio::time::Instant::now();
    admission::flush_deadline(deadline).saturating_duration_since(now) <= now.duration_since(sent)
}

impl<'a> PendingCalls<'a> {
    fn new(requests: &'a [(&'a str, Value)]) -> Self {
        let todo = (0..requests.len())
            .step_by(CALLS_PER_BATCH)
            .map(|start| RequestGroup::Batch(start, CALLS_PER_BATCH.min(requests.len() - start)))
            .rev()
            .collect();
        Self { requests, todo }
    }

    /// Without a flush deadline the caller receives the entire result.
    /// A failed single call leaves the preceding envelopes in order for
    /// the factory writer to validate and commit before returning the error.
    async fn read_into(
        &mut self,
        rpc: &Rpc<'_>,
        flush: Option<tokio::time::Instant>,
        out: &mut Vec<Value>,
    ) -> anyhow::Result<()> {
        let requests = self.requests;
        let single = |i: usize| {
            let (method, params) = &requests[i];
            async move {
                let answer = rpc
                    .call(method, params.clone())
                    .await
                    .map_err(|e| anyhow::anyhow!("{method}: {e}"))?;
                Ok::<_, anyhow::Error>(answer)
            }
        };
        while let Some(group) = self.todo.pop() {
            let timing = flush.map(|deadline| (deadline, tokio::time::Instant::now()));
            let due = || timing.is_some_and(|(deadline, start)| flush_due(deadline, start));
            let (start, len, child) = match group {
                RequestGroup::Single(i) => {
                    out.push(single(i).await?);
                    if due() {
                        break;
                    }
                    continue;
                }
                RequestGroup::Batch(start, len) => (start, len, false),
                RequestGroup::Split(start, len) => (start, len, true),
            };
            let body: Vec<Value> = (start..start + len)
                .map(|i| {
                    let (method, params) = &requests[i];
                    json!({ "jsonrpc": "2.0", "id": i, "method": method, "params": params })
                })
                .collect();
            let refused = match admission::splittable(child, rpc.batch(&body))
                .await
                .and_then(Result::ok)
            {
                Some(answers) if answers.is_empty() => {
                    self.todo
                        .extend((start..start + len).rev().map(RequestGroup::Single));
                    if !out.is_empty() && due() {
                        break;
                    }
                    continue;
                }
                Some(answers) => {
                    let mut got: Vec<Option<Value>> = vec![None; len];
                    for answer in answers {
                        let Some(id) = answer.get("id").and_then(Value::as_u64) else {
                            continue;
                        };
                        let id = casts::to_usize(id);
                        if (start..start + len).contains(&id) {
                            got[id - start] = Some(answer);
                        }
                    }
                    // A batch an endpoint answers in part was refused whole: a
                    // batch past geth's limit is answered by one -32600 error
                    // with the first request's id.
                    if got.iter().all(Option::is_some) {
                        out.extend(got.into_iter().flatten());
                        false
                    } else {
                        true
                    }
                }
                None => true,
            };
            if refused && len > 1 {
                let half = len / 2;
                self.todo
                    .push(RequestGroup::Split(start + half, len - half));
                self.todo.push(RequestGroup::Split(start, half));
            } else if refused {
                self.todo.push(RequestGroup::Single(start));
            }
            if !out.is_empty() && due() {
                break;
            }
        }
        Ok(())
    }
}

/// The JSON-RPC error codes among `answers`, for a log line: how many, and
/// the first.
fn refusals(answers: &[Answer]) -> Option<(usize, i64)> {
    let mut codes = answers.iter().filter_map(|a| a.as_ref().err());
    let first = *codes.next()?;
    Some((1 + codes.count(), first))
}

/// Reads the factories' lists into `shop.collection_hint`. Every index the
/// list holds at the finalized block `finalized` is read there once, by its
/// hash ([`at_block`]), a row read at a finalized block being final and
/// keeping that height and hash; the indexes past it are read at
/// the latest block at every refresh until the finalized block reaches
/// them, so the filter already takes a collection the walk can reach before
/// it is final. A provisional address a reorg replaced stays a hint the
/// filter takes in vain; the address read at the finalized block is added
/// beside it. Once each list is final up to the finalized block, a refresh
/// costs the four `collectionsSize()` reads.
///
/// At most [`HINT_READS_PER_REFRESH`] indexes are read in one refresh, in
/// chunks kept as soon as they are read: first the indexes below the
/// finalized sizes of both lists that have no final row (`remaining`
/// counts the ones left), then, with what is left of it, the provisional
/// ones (`provisional_unread` counts the ones left). A size past
/// [`MAX_LIST_SIZE`] fails the refresh before anything is read, and the
/// indexes still to read are found from the stored rows, so a refresh's
/// work is bounded by the table and the budget whatever an endpoint
/// answers. An index without an answer (none, a refusal, or not an address)
/// fails the refresh, so no attempt walks on a list it could not read whole.
pub async fn refresh_hints(
    factories: Factories,
    pool: &PgPool,
    rpc: &Rpc<'_>,
    finalized: &BlockHeader,
) -> anyhow::Result<Refreshed> {
    refresh_hints_every(factories, pool, rpc, finalized, READ_FLUSH_AFTER).await
}

async fn refresh_hints_every(
    factories: Factories,
    pool: &PgPool,
    rpc: &Rpc<'_>,
    finalized: &BlockHeader,
    flush_after: std::time::Duration,
) -> anyhow::Result<Refreshed> {
    let net = ChainNet::Matic;
    let token = reads_token(pool, net).await?;
    let final_block = i64::try_from(finalized.number).context("finalized block out of range")?;
    let final_hash = finalized.hash.clone();
    let at_final = at_block(&finalized.hash);
    let latest = json!("latest");
    let size_calls: Vec<(String, Vec<u8>)> = factories
        .contracts
        .iter()
        .map(|(f, _)| (f.to_string(), Factory::collectionsSizeCall {}.abi_encode()))
        .collect();
    let size = |answer: Answer, factory: &str| -> anyhow::Result<u32> {
        let size = answer
            .ok()
            .flatten()
            .and_then(|b| U256::abi_decode(&b).ok())
            .with_context(|| format!("{factory}.collectionsSize() did not answer"))?;
        u32::try_from(size)
            .ok()
            .filter(|s| *s <= MAX_LIST_SIZE)
            .with_context(|| {
                format!("{factory}.collectionsSize() answered {size}, past {MAX_LIST_SIZE}")
            })
    };
    let final_sizes = eth_calls(rpc, &size_calls, &at_final).await?;
    let latest_sizes = eth_calls(rpc, &size_calls, &latest).await?;
    let mut lists = Vec::new();
    for (((factory, _), final_size), latest_size) in factories
        .contracts
        .iter()
        .zip(final_sizes)
        .zip(latest_sizes)
    {
        lists.push((
            *factory,
            size(final_size, factory)?,
            size(latest_size, factory)?,
        ));
    }
    admission::completed("factory sizes");
    let mut out = Refreshed::default();
    let mut unread = Vec::new();
    let mut budget = HINT_READS_PER_REFRESH;
    // The indexes below each finalized size without a final row, every
    // list's before any provisional read.
    let mut finals_to_read = Vec::new();
    for (factory, final_size, _) in &lists {
        let have: HashSet<i32> = sqlx::query_scalar(
            "SELECT idx FROM shop.collection_hint \
             WHERE network = $1 AND factory = $2 AND finalized AND idx < $3",
        )
        .bind(net.db_name())
        .bind(factory)
        .bind(casts::to_i32(*final_size)?)
        .fetch_all(pool)
        .await?
        .into_iter()
        .collect();
        let holes = (*final_size as usize).saturating_sub(have.len());
        let mut indexes = Vec::new();
        let mut i = 0u32;
        while i < *final_size && indexes.len() < budget.min(holes) {
            // `final_size` fits an `integer`, so every index below it does.
            let Ok(index) = i32::try_from(i) else { break };
            if !have.contains(&index) {
                indexes.push(index);
            }
            i += 1;
        }
        budget -= indexes.len();
        out.remaining += holes - indexes.len();
        finals_to_read.push((*factory, indexes));
    }
    let mut provisional_to_read = Vec::new();
    for (factory, final_size, latest_size) in &lists {
        let indexes: Vec<i32> = (*final_size..*latest_size)
            .take(budget)
            .map_while(|i| i32::try_from(i).ok())
            .collect();
        budget -= indexes.len();
        out.provisional_unread +=
            (*latest_size).saturating_sub(*final_size) as usize - indexes.len();
        provisional_to_read.push((*factory, indexes));
    }
    for (reads, block, finalized) in [
        (finals_to_read, &at_final, true),
        (provisional_to_read, &latest, false),
    ] {
        for (factory, indexes) in reads {
            // Each chunk is kept as soon as it is read: an error later in
            // the refresh loses none of it.
            for chunk in indexes.chunks(HINT_CHUNK) {
                let calls: Vec<(String, Vec<u8>)> = chunk
                    .iter()
                    .map(|i| {
                        // Indexes come from `u32` sizes, so they are non-negative.
                        let index = U256::from(i.unsigned_abs());
                        (
                            factory.to_string(),
                            Factory::collectionsCall { index }.abi_encode(),
                        )
                    })
                    .collect();
                let requests = eth_requests(&calls, block);
                let mut pending = PendingCalls::new(&requests);
                let mut offset = 0;
                while offset < chunk.len() {
                    let flush = tokio::time::Instant::now() + flush_after;
                    let mut envelopes = Vec::with_capacity(chunk.len() - offset);
                    let result = pending.read_into(rpc, Some(flush), &mut envelopes).await;
                    if envelopes.is_empty() {
                        result?;
                        anyhow::bail!("factory list read returned no envelopes");
                    }
                    let answers: Vec<_> = envelopes.iter().map(answer_of).collect();
                    let indexes = &chunk[offset..offset + answers.len()];
                    offset += answers.len();
                    if let Some((count, first)) = refusals(&answers) {
                        tracing::warn!(
                            count,
                            first_code = first,
                            factory,
                            "collections matic: factory list reads refused"
                        );
                    }
                    let mut idxs = Vec::new();
                    let mut addrs = Vec::new();
                    for (i, answer) in indexes.iter().zip(answers) {
                        match answer
                            .ok()
                            .flatten()
                            .and_then(|b| Address::abi_decode(&b).ok())
                            .filter(|a| !a.is_zero())
                        {
                            Some(a) => {
                                idxs.push(*i);
                                addrs.push(address(a));
                            }
                            None => unread.push(format!("{factory}[{i}]")),
                        }
                    }
                    // Under the reads lock, and only while the walk has not
                    // rewound since the reads began: a rewind makes the rows it
                    // finds read past it provisional, and a chunk read before
                    // it must not finalize them again.
                    let saved = async {
                        let mut tx = pool.begin().await?;
                        sqlx::query("SELECT pg_advisory_xact_lock_shared($1, $2)")
                            .bind(READS_LOCK)
                            .bind(net.chain_id_i32())
                            .execute(&mut *tx)
                            .await?;
                        anyhow::ensure!(
                            reads_token(&mut *tx, net).await? == token,
                            "the walk rewound while the factory lists were read; the next attempt reads them again"
                        );
                        let added = sqlx::query(
                            "INSERT INTO shop.collection_hint \
                                 (network, factory, idx, address, finalized, read_block, read_hash) \
                             SELECT $1, $2, i, a, $5, $6, $7 FROM UNNEST($3::int[], $4::text[]) AS u(i, a) \
                             ON CONFLICT (network, address) DO UPDATE \
                             SET finalized = true, factory = EXCLUDED.factory, idx = EXCLUDED.idx, \
                                 read_block = EXCLUDED.read_block, read_hash = EXCLUDED.read_hash, verified = false \
                             WHERE EXCLUDED.finalized AND NOT shop.collection_hint.finalized",
                        )
                        .bind(net.db_name())
                        .bind(factory)
                        .bind(&idxs)
                        .bind(&addrs)
                        .bind(finalized)
                        .bind(finalized.then_some(final_block))
                        .bind(finalized.then_some(final_hash.as_str()))
                        .execute(&mut *tx)
                        .await?
                        .rows_usize();
                        tx.commit().await?;
                        Ok::<_, anyhow::Error>(added)
                    }.await;
                    out.added += match (saved, &result) {
                        (Err(save), Err(read)) => {
                            return Err(save.context(format!(
                                "saving partial factory hints after RPC failure: {read:#}"
                            )));
                        }
                        (saved, _) => saved?,
                    };
                    // A chunk with no validated addresses is not gate progress.
                    if !idxs.is_empty() {
                        admission::completed("factory chunk commit");
                    }
                    result?;
                }
            }
        }
    }
    if let Some(first) = unread.first() {
        anyhow::bail!(
            "{} factory list indexes did not answer (first {first}); {} hints kept",
            unread.len(),
            out.added
        );
    }
    Ok(out)
}

/// What `initialize` set without an event, as one read at `read_block`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Seed {
    pub contract_address: String,
    pub name: String,
    pub symbol: String,
    pub creator: String,
    pub is_approved: bool,
    pub is_editable: bool,
    pub read_block: i64,
}

/// The five answers of one collection, or `None` when any is missing (a
/// contract not yet deployed at the block, or a refused call).
pub fn seed_of(contract: &str, answers: &[Answer], read_block: u64) -> Option<Seed> {
    let [name, symbol, creator, approved, editable] = answers else {
        return None;
    };
    let bytes = |a: &Answer| a.as_ref().ok()?.clone();
    let string = |a: &Answer| {
        Bytes::abi_decode(&bytes(a)?)
            .ok()
            .map(|s| text(String::from_utf8_lossy(&s).into_owned()))
    };
    Some(Seed {
        contract_address: contract.to_string(),
        name: string(name)?,
        symbol: string(symbol)?,
        creator: address(Address::abi_decode(&bytes(creator)?).ok()?),
        is_approved: bool::abi_decode(&bytes(approved)?).ok()?,
        is_editable: bool::abi_decode(&bytes(editable)?).ok()?,
        read_block: i64::try_from(read_block).ok()?,
    })
}

/// The walk as [`read_seeds`] reads it, in one snapshot: its owner
/// generation and epoch (the [`ReadsToken`]), its cursor block and that
/// block's hash, and its published fold.
type WalkReads = (i64, i64, i64, Option<String>, Option<i64>);

/// Which walked collections [`read_seeds`] takes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unread {
    /// Every one without a proven read: the gate's, before each attempt.
    All,
    /// Those walked past the standing publication (every one when there is
    /// none): a pass's, before it publishes. A range of the primary key, so
    /// it costs what was walked since that publication, not every
    /// collection ever walked.
    SincePublication,
}

/// Reads the creation state of up to [`SEEDS_PER_GATE`] walked collections
/// without a proven one (those `which` names), oldest first, at the walk's
/// own cursor block, named by the hash the walk stored for it
/// ([`at_block`]), into `shop.collection_seed`. The cursor and the walk's
/// [`ReadsToken`] are read in one snapshot and the write is fenced by that
/// token, so every read is of the walked branch and is written proven
/// (`verified`); a rewind below it deletes it in the cursor's own
/// transaction. No header proves anything here: the hash is the walk's. An
/// endpoint that no longer holds that block canonical, or does not serve its
/// state, refuses the read, and the collection waits for the next attempt.
/// Returns the reads written.
///
/// The gate takes no part in the walk's ownership and needs none. The token
/// is the walk's as stored, not this process's generation, so a process whose
/// walk another one took passes the same check. What it writes is fixed by
/// the block hash it read under that token, not by anything it remembers: the
/// reads are the same whichever process makes them, and a proven row is never
/// replaced.
pub async fn read_seeds(pool: &PgPool, rpc: &Rpc<'_>, which: Unread) -> anyhow::Result<usize> {
    read_seeds_every(pool, rpc, which, READ_FLUSH_AFTER).await
}

async fn read_seeds_every(
    pool: &PgPool,
    rpc: &Rpc<'_>,
    which: Unread,
    flush_after: std::time::Duration,
) -> anyhow::Result<usize> {
    // The gate and fold bound the entire operation. A separate page
    // timeout can discard a successful split before its first full seed.
    let net = ChainNet::Matic;
    let walk: Option<WalkReads> = sqlx::query_as(
        "SELECT c.owner_generation, COALESCE(w.epoch, 0), c.last_block, c.last_block_hash, c.folded_block \
         FROM shop.chain_cursor c LEFT JOIN shop.collection_walk w ON w.network = c.network \
         WHERE c.indexer = $1 AND c.network = $2",
    )
    .bind(INDEXER_COLLECTIONS)
    .bind(net.db_name())
    .fetch_optional(pool)
    .await?;
    let Some((generation, epoch, walked, Some(hash), published)) = walk else {
        return Ok(0);
    };
    let Ok(at) = u64::try_from(walked) else {
        return Ok(0);
    };
    let past = published.filter(|_| which == Unread::SincePublication);
    let pending: Vec<String> = match past {
        None => sqlx::query_scalar(
            "SELECT e.contract_address FROM shop.collection_event e \
             WHERE e.network = $1 AND e.kind = 'proxy_created' AND e.block_number <= $2 \
               AND NOT EXISTS (SELECT 1 FROM shop.collection_seed s \
                               WHERE s.network = $1 AND s.contract_address = e.contract_address AND s.verified) \
             ORDER BY e.block_number, e.log_index LIMIT $3",
        )
        .bind(net.db_name())
        .bind(walked)
        .bind(casts::len_i64(SEEDS_PER_GATE))
        .fetch_all(pool)
        .await?,
        // The range names no `kind`, so none of the events' partial indexes
        // fits it and the primary key is its only index, for the generic
        // plan too: it reads the blocks walked since the publication,
        // nothing older.
        Some(past) => sqlx::query_scalar(
            "WITH walked AS MATERIALIZED ( \
                 SELECT kind, contract_address, block_number, log_index FROM shop.collection_event \
                 WHERE network = $1 AND block_number > $2 AND block_number <= $3 \
             ) \
             SELECT w.contract_address FROM walked w \
             WHERE w.kind = 'proxy_created' \
               AND NOT EXISTS (SELECT 1 FROM shop.collection_seed s \
                               WHERE s.network = $1 AND s.contract_address = w.contract_address AND s.verified) \
             ORDER BY w.block_number, w.log_index LIMIT $4",
        )
        .bind(net.db_name())
        .bind(past)
        .bind(walked)
        .bind(casts::len_i64(SEEDS_PER_GATE))
        .fetch_all(pool)
        .await?,
    };
    if pending.is_empty() {
        return Ok(0);
    }
    let selectors: [Vec<u8>; 5] = [
        Collection::nameCall {}.abi_encode(),
        Collection::symbolCall {}.abi_encode(),
        Collection::creatorCall {}.abi_encode(),
        Collection::isApprovedCall {}.abi_encode(),
        Collection::isEditableCall {}.abi_encode(),
    ];
    let calls: Vec<(String, Vec<u8>)> = pending
        .iter()
        .flat_map(|c| selectors.iter().map(move |s| (c.clone(), s.clone())))
        .collect();
    let requests = eth_requests(&calls, &at_block(&hash));
    let mut queue = PendingCalls::new(&requests);
    let mut answers = Vec::with_capacity(requests.len());
    let mut remaining = pending.as_slice();
    let mut written = 0;
    while !remaining.is_empty() {
        let mut page = Vec::new();
        let deadline = tokio::time::Instant::now() + flush_after;
        let result = queue.read_into(rpc, Some(deadline), &mut page).await;
        // A split batch can stop between selectors. Carry those answers
        // into the next page and commit only complete collections, even
        // when the following single request failed.
        answers.extend(page.iter().map(answer_of));
        let count = answers.len() / selectors.len();
        if count > 0 {
            let (contracts, rest) = remaining.split_at(count);
            let complete = &answers[..count * selectors.len()];
            if let Some((count, first)) = refusals(complete) {
                tracing::warn!(
                    count,
                    first_code = first,
                    "collections matic: creation reads refused; they are read again later"
                );
            }
            let seeds: Vec<Seed> = contracts
                .iter()
                .zip(complete.chunks_exact(selectors.len()))
                .filter_map(|(c, a)| seed_of(c, a, at))
                .collect();
            if seeds.len() < count {
                tracing::warn!(
                    unseedable = count - seeds.len(),
                    attempted = count,
                    "collections matic: incomplete or invalid creation answers remain pending"
                );
            }
            let saved = commit_seeds(pool, net, &seeds, &hash, Some((generation, epoch))).await;
            let added = match (saved, &result) {
                (Err(save), Err(read)) => {
                    return Err(save.context(format!(
                        "saving partial creation reads after RPC failure: {read:#}"
                    )));
                }
                (saved, _) => saved?,
            };
            let Some(added) = added else {
                // A rewind or takeover invalidated every remaining request.
                return Ok(written);
            };
            if added > 0 {
                admission::completed("creation batch");
                written += added;
            }
            answers.drain(..count * selectors.len());
            remaining = rest;
        }
        result?;
        anyhow::ensure!(!page.is_empty(), "missing creation responses");
    }
    Ok(written)
}

/// What a write of the gate's reads checks has not moved since the reads
/// began: the walk's owner generation and its epoch (`shop.collection_walk`,
/// raised by every rewind and rebuild); `None` before the walk has a cursor.
pub type ReadsToken = Option<(i64, i64)>;

/// The walk's [`ReadsToken`] now.
pub async fn reads_token<'e>(
    executor: impl sqlx::PgExecutor<'e>,
    net: ChainNet,
) -> sqlx::Result<ReadsToken> {
    sqlx::query_as(
        "SELECT c.owner_generation, COALESCE(w.epoch, 0) FROM shop.chain_cursor c \
         LEFT JOIN shop.collection_walk w ON w.network = c.network \
         WHERE c.indexer = $1 AND c.network = $2",
    )
    .bind(INDEXER_COLLECTIONS)
    .bind(net.db_name())
    .fetch_optional(executor)
    .await
}

/// Writes `seeds`, read at the walk's cursor block `read_hash` since `token`
/// was taken, as proven (`verified`): a collection's first proven read
/// stands, and one replaces a row written before reads were proven. Under
/// the reads lock, shared, it writes nothing when a rewind, a rebuild or a
/// new owner moved the walk since `token`: that block may no longer be the
/// walked branch's.
pub async fn write_seeds(
    pool: &PgPool,
    net: ChainNet,
    seeds: &[Seed],
    read_hash: &str,
    token: ReadsToken,
) -> anyhow::Result<usize> {
    Ok(commit_seeds(pool, net, seeds, read_hash, token)
        .await?
        .unwrap_or(0))
}

/// None means the snapshot was fenced. An idempotent insert is Some(0).
async fn commit_seeds(
    pool: &PgPool,
    net: ChainNet,
    seeds: &[Seed],
    read_hash: &str,
    token: ReadsToken,
) -> anyhow::Result<Option<usize>> {
    if seeds.is_empty() {
        // Nothing to write or lock, but a stale snapshot must stop paging.
        return Ok((reads_token(pool, net).await? == token).then_some(0));
    }
    let mut tx = pool.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock_shared($1, $2)")
        .bind(READS_LOCK)
        .bind(net.chain_id_i32())
        .execute(&mut *tx)
        .await?;
    if reads_token(&mut *tx, net).await? != token {
        tracing::info!(
            network = net.db_name(),
            "collections: the walk moved while the creation reads were taken; they are read again"
        );
        return Ok(None);
    }
    let written = sqlx::query(
        "INSERT INTO shop.collection_seed \
             (network, contract_address, name, symbol, creator, is_approved, is_editable, read_block, read_hash, verified) \
         SELECT $1, c, n, s, cr, a, e, b, $9, true \
         FROM UNNEST($2::text[], $3::text[], $4::text[], $5::text[], $6::bool[], $7::bool[], $8::bigint[]) \
              AS u(c, n, s, cr, a, e, b) \
         ON CONFLICT (network, contract_address) DO UPDATE \
         SET name = EXCLUDED.name, symbol = EXCLUDED.symbol, creator = EXCLUDED.creator, \
             is_approved = EXCLUDED.is_approved, is_editable = EXCLUDED.is_editable, \
             read_block = EXCLUDED.read_block, read_hash = EXCLUDED.read_hash, verified = true, \
             read_at = EXCLUDED.read_at \
         WHERE NOT shop.collection_seed.verified",
    )
    .bind(net.db_name())
    .bind(seeds.iter().map(|s| s.contract_address.as_str()).collect::<Vec<_>>())
    .bind(seeds.iter().map(|s| s.name.as_str()).collect::<Vec<_>>())
    .bind(seeds.iter().map(|s| s.symbol.as_str()).collect::<Vec<_>>())
    .bind(seeds.iter().map(|s| s.creator.as_str()).collect::<Vec<_>>())
    .bind(seeds.iter().map(|s| s.is_approved).collect::<Vec<_>>())
    .bind(seeds.iter().map(|s| s.is_editable).collect::<Vec<_>>())
    .bind(seeds.iter().map(|s| s.read_block).collect::<Vec<_>>())
    .bind(read_hash)
    .execute(&mut *tx)
    .await?
    .rows_usize();
    tx.commit().await?;
    Ok(Some(written))
}

fn accept_headers(
    chunk: &[u64],
    headers: Vec<BlockHeader>,
    out: &mut HashMap<u64, String>,
    single_first: &AtomicBool,
) {
    let before = out.len();
    for header in headers {
        let h = &header.hash;
        if chunk.contains(&header.number)
            && h.len() == 66
            && h.starts_with("0x")
            && h[2..].bytes().all(|c| c.is_ascii_hexdigit())
        {
            out.entry(header.number).or_insert(header.hash);
        }
    }
    if out.len() > before {
        single_first.store(false, Ordering::Relaxed);
        admission::completed("header batch");
    }
}

/// Return checked heights. Only the contiguous prefix in rotation order
/// may advance the checkpoint, even if the batch also answered later heights.
async fn block_hashes(
    rpc: &Rpc<'_>,
    heights: &[u64],
    single_first: &AtomicBool,
) -> anyhow::Result<HashMap<u64, String>> {
    let until = tokio::time::Instant::now() + std::time::Duration::from_secs(90);
    let mut out = HashMap::new();
    // A shared walk must neither consume nor arm a solo retry.
    let shared = AtomicBool::new(false);
    let single_first = if admission::is_solo() {
        single_first
    } else {
        &shared
    };
    for chunk in heights.chunks(HEADER_BATCH) {
        // Keep one batch alive across all missing heights. A fast single
        // only settles its own height and cannot cancel the other replies.
        let batch = rpc.block_header_batch(chunk);
        tokio::pin!(batch);
        let mut pending = false;
        if !single_first.swap(false, Ordering::Relaxed) {
            single_first.store(true, Ordering::Relaxed);
            match admission::splittable(false, batch.as_mut()).await {
                Some(Ok(headers)) => accept_headers(chunk, headers, &mut out, single_first),
                Some(Err(_)) => {}
                None => pending = true,
            }
        }
        for &number in chunk {
            if out.contains_key(&number) {
                continue;
            }
            if tokio::time::Instant::now() >= until && !out.is_empty() {
                return Ok(out);
            }
            let single = rpc.block_header(number);
            tokio::pin!(single);
            let reply = tokio::select! {
                biased;
                headers = &mut batch, if pending => {
                    pending = false;
                    if let Ok(headers) = headers {
                        accept_headers(chunk, headers, &mut out, single_first);
                    }
                    if out.contains_key(&number) {
                        continue;
                    }
                    single.await
                }
                reply = &mut single => reply,
            };
            // A refused single must not discard a healthy batch either.
            if reply.is_err() && pending {
                pending = false;
                if let Ok(headers) = batch.as_mut().await {
                    accept_headers(chunk, headers, &mut out, single_first);
                }
                if out.contains_key(&number) {
                    continue;
                }
            }
            let header = match reply {
                Ok(header) => header,
                Err(error) if out.contains_key(&heights[0]) => {
                    tracing::warn!(number, %error, "collections: retaining checked header prefix and retrying the missing height next pass");
                    return Ok(out);
                }
                Err(error) => anyhow::bail!("block header {number}: {error}"),
            };
            single_first.store(false, Ordering::Relaxed);
            out.insert(number, header.hash);
            admission::completed("single header");
        }
    }
    Ok(out)
}

// A legacy hint can take its creation height. A recorded read also needs
// the full walk to cover its read height and the creation to precede it.
// Batch the requested groups, then update through the same eligibility index.
// The statement-local map names the exact heap row we judged. A concurrently
// replaced hint is checked on a later pass.
const DECIDE_FACTORY_HINTS: &str = "
WITH walk AS MATERIALIZED (
    SELECT last_block FROM shop.chain_cursor WHERE network=$1 AND indexer=$2 AND full_history LIMIT 1
), pending AS MATERIALIZED (
    SELECT h.ctid AS tid, h.factory, h.idx, h.address, h.read_hash, h.read_block
    FROM shop.collection_hint h WHERE h.network=$1 AND h.finalized IS TRUE AND h.verified IS FALSE
      AND shop.collection_hint_proof_height(h.read_hash, h.read_block)
          <= COALESCE((SELECT last_block::numeric FROM walk), '-Infinity'::numeric)
), factories AS (
    SELECT factory, array_agg((idx/32)::bigint) AS groups FROM pending
    WHERE EXISTS (TABLE walk) GROUP BY factory
), slots AS MATERIALIZED (
    SELECT s.* FROM factories f CROSS JOIN LATERAL (
        SELECT s.slot_group, s.addresses, s.blocks, s.factory FROM shop.collection_factory_slots s
        WHERE s.network=$1 AND s.factory=f.factory AND s.slot_group=ANY(f.groups) OFFSET 0
    ) s
), proofs AS MATERIALIZED (
    SELECT jsonb_object_agg(h.tid::text, s.blocks[h.idx%32+1]) AS by_tid
    FROM pending h LEFT JOIN slots s ON s.factory=h.factory AND s.slot_group=h.idx/32
        AND s.addresses[h.idx%32+1]=h.address
        AND (h.read_hash IS NULL OR h.read_block IS NULL OR s.blocks[h.idx%32+1]<=h.read_block)
), decided AS (
    UPDATE shop.collection_hint h SET (verified, finalized, read_block, read_hash) = (
        SELECT created IS NOT NULL, created IS NOT NULL,
               CASE WHEN created IS NULL THEN NULL WHEN h.read_hash IS NULL OR h.read_block IS NULL
                    THEN created ELSE h.read_block END,
               CASE WHEN created IS NOT NULL THEN h.read_hash END
        FROM (SELECT (p.by_tid->>h.ctid::text)::bigint AS created OFFSET 0) proof
    ) FROM proofs p WHERE h.network=$1 AND h.finalized IS TRUE AND h.verified IS FALSE
      AND shop.collection_hint_proof_height(h.read_hash, h.read_block)
          <= COALESCE((SELECT last_block::numeric FROM walk), '-Infinity'::numeric)
      AND p.by_tid ? h.ctid::text
    RETURNING h.finalized
)
SELECT count(*) FROM decided WHERE NOT finalized";

/// Checks the final factory list rows against the chain. Each keeps the
/// height and hash of the finalized block it was read at ([`at_block`]);
/// until it is `verified`:
/// - one with no hash (written before hashes were kept, by an index
///   already published) is proven by the walk's log when the walk has its
///   full history and holds its exact slot (its height becomes that
///   creation's block); otherwise it is undone without a read: it becomes
///   provisional again, to be read again;
/// - at or below the walk's cursor, on a walk with its full history, the
///   walk's own log decides, slot by slot: a factory's list grows only by
///   the push after each `ProxyCreated` it emits, so slot i is its i-th
///   walked `ProxyCreated`. That `ProxyCreated` naming the row's address, at
///   or before that height, proves the row (`verified`; from then a rewind
///   below it undoes it). Anything else (another address in that slot, or
///   none yet) means the walked branch does not hold it there, and the row is
///   undone, to be read again into the slot the walk has it in;
/// - otherwise (ahead of the walk, or on a walk without its full history,
///   whose log lacks the older collections) the endpoint's hash at that
///   height is asked. Another hash undoes the row; the same one leaves it as
///   it is. A header never proves a row: two replies may come from two
///   branches.
///
/// At most `max_heights` heights are asked, in turn from where the last
/// check stopped (`shop.collection_walk.checked_through`), so every height
/// is asked within a few attempts. A missing first height fails the call.
/// A later failure leaves the next turn starting at that height.
/// The writes hold the reads lock exclusive, raise the
/// walk's epoch when a row is undone (so a read in flight from a left
/// branch is not written either), and are dropped when a rewind or a new
/// owner moved the walk since the check began. The creation reads need no
/// check: [`read_seeds`] takes them at the walk's own block.
///
/// Returns the rows undone.
#[cfg(test)]
async fn revalidate_reads(
    pool: &PgPool,
    rpc: &Rpc<'_>,
    max_heights: usize,
) -> anyhow::Result<usize> {
    revalidate_with_retry(pool, rpc, max_heights, &AtomicBool::new(false)).await
}

/// One round-robin page plus one height to distinguish the last page from
/// a partial turn. The caller only advances past the hashes actually checked.
async fn pending_heights(
    pool: &PgPool,
    walked: Option<i64>,
    through: Option<i64>,
    max_heights: usize,
) -> sqlx::Result<Vec<i64>> {
    // Seek on proof height so legacy rows sort below every page boundary.
    // Only finite heights from read_block reach the final bigint cast.
    // Both halves use one snapshot. A full suffix leaves a zero limit
    // for the wrap, so we never need to sort the full set of heights.
    let limit = i64::try_from(max_heights.saturating_add(1)).unwrap_or(i64::MAX);
    sqlx::query_scalar(
        "WITH suffix AS (
             SELECT DISTINCT shop.collection_hint_proof_height(read_hash, read_block) AS height
             FROM shop.collection_hint
             WHERE network = $1 AND finalized IS TRUE AND verified IS FALSE
               AND shop.collection_hint_proof_height(read_hash, read_block)
                   > GREATEST($2::bigint, $3::bigint)::numeric
             ORDER BY height LIMIT $4
         ), wrap AS (
             SELECT DISTINCT shop.collection_hint_proof_height(read_hash, read_block) AS height
             FROM shop.collection_hint
             WHERE network = $1 AND finalized IS TRUE AND verified IS FALSE
               AND shop.collection_hint_proof_height(read_hash, read_block) > $2::bigint::numeric
               AND shop.collection_hint_proof_height(read_hash, read_block) <= $3::bigint::numeric
             ORDER BY height LIMIT ($4 - (SELECT count(*) FROM suffix))
         )
         SELECT height::bigint FROM (
             SELECT 1 AS part, height FROM suffix
             UNION ALL SELECT 2, height FROM wrap
         ) page ORDER BY part, height",
    )
    .bind(ChainNet::Matic.db_name())
    .bind(walked.unwrap_or(-1).max(-1))
    .bind(through.unwrap_or(-1))
    .bind(limit)
    .fetch_all(pool)
    .await
}

/// The cursor and rotation from one snapshot. A missing walk row and an
/// existing row with a NULL rotation both need the same initial scan.
#[derive(Debug, PartialEq, Eq)]
struct WalkState {
    token: ReadsToken,
    walked: Option<i64>,
    checked_through: Option<i64>,
    walk_row: bool,
}

async fn revalidation_state<'e>(
    executor: impl sqlx::PgExecutor<'e>,
    net: ChainNet,
) -> sqlx::Result<WalkState> {
    // Always return one row. Rotation can exist before the first cursor,
    // while a partial walk carries a token but cannot decide old hints.
    let (generation, epoch, walked, through): (Option<i64>, Option<i64>, Option<i64>, Option<i64>) =
        sqlx::query_as(
            "SELECT c.owner_generation, w.epoch,
                    CASE WHEN c.full_history THEN c.last_block END, w.checked_through
             FROM (VALUES ($2::text)) AS n(network)
             LEFT JOIN shop.chain_cursor c ON c.network = n.network AND c.indexer = $1
             LEFT JOIN shop.collection_walk w ON w.network = n.network",
        )
        .bind(INDEXER_COLLECTIONS)
        .bind(net.db_name())
        .fetch_one(executor)
        .await?;
    let token = generation.map(|g| (g, epoch.unwrap_or(0)));
    Ok(WalkState {
        token,
        walked,
        checked_through: through,
        walk_row: epoch.is_some(),
    })
}

async fn revalidate_with_retry(
    pool: &PgPool,
    rpc: &Rpc<'_>,
    max_heights: usize,
    single_first: &AtomicBool,
) -> anyhow::Result<usize> {
    let net = ChainNet::Matic;
    let state = revalidation_state(pool, net).await?;
    let mut turn = pending_heights(pool, state.walked, state.checked_through, max_heights).await?;
    let pending = turn.len();
    turn.truncate(max_heights);
    let mut left = Vec::new();
    if !turn.is_empty() {
        let ask = turn
            .iter()
            .map(|h| casts::to_u64(*h))
            .collect::<Result<Vec<u64>, _>>()?;
        let hashes = block_hashes(rpc, &ask, single_first).await?;
        // Never treat an unchecked suffix as a hash mismatch. Only the
        // contiguous prefix advances checked_through in the fenced write.
        turn.truncate(ask.iter().take_while(|n| hashes.contains_key(*n)).count());
        let stored: Vec<(i64, String)> = sqlx::query_as(
            "SELECT DISTINCT read_block, read_hash FROM shop.collection_hint \
             WHERE network = $1 AND finalized IS TRUE AND verified IS FALSE \
               AND shop.collection_hint_proof_height(read_hash, read_block) = ANY(($2::bigint[])::numeric[])",
        )
        .bind(net.db_name())
        .bind(&turn)
        .fetch_all(pool)
        .await?;
        left = stored
            .into_iter()
            .filter(|(block, hash)| {
                u64::try_from(*block).ok().and_then(|b| hashes.get(&b)) != Some(hash)
            })
            .collect();
    }
    let next_through = (pending > turn.len())
        .then(|| turn.last().copied())
        .flatten();
    apply_revalidation(pool, net, state.token, next_through, &left).await
}

async fn apply_revalidation(
    pool: &PgPool,
    net: ChainNet,
    token: ReadsToken,
    next_through: Option<i64>,
    left: &[(i64, String)],
) -> anyhow::Result<usize> {
    let mut tx = pool.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock($1, $2)")
        .bind(READS_LOCK)
        .bind(net.chain_id_i32())
        .execute(&mut *tx)
        .await?;
    let current = revalidation_state(&mut *tx, net).await?;
    if current.token != token {
        tracing::info!(
            network = net.db_name(),
            "collections: the walk moved while the lists were checked; the next attempt checks them again"
        );
        return Ok(0);
    }
    let demoted: i64 = sqlx::query_scalar(DECIDE_FACTORY_HINTS)
        .bind(net.db_name())
        .bind(INDEXER_COLLECTIONS)
        .fetch_one(&mut *tx)
        .await?;
    let mut undone = usize::try_from(demoted)?;
    for (block, hash) in left {
        undone += sqlx::query(
            "UPDATE shop.collection_hint h SET finalized = false, read_block = NULL, read_hash = NULL, verified = false \
             WHERE h.network = $1 AND h.finalized IS TRUE AND h.verified IS FALSE \
               AND shop.collection_hint_proof_height(h.read_hash, h.read_block) = $2::bigint::numeric AND h.read_hash = $3",
        )
        .bind(net.db_name())
        .bind(block)
        .bind(hash)
        .execute(&mut *tx)
        .await?
        .rows_usize();
    }
    // The rotation can move without changing the token. Compare under
    // the advisory lock, and still create the first empty checkpoint.
    if current.walk_row && undone == 0 && current.checked_through == next_through {
        tx.commit().await?;
        return Ok(0);
    }
    // The SQL guard protects against writers outside READS_LOCK. Only
    // skipping the statement above avoids the conflict row lock.
    sqlx::query(
        "INSERT INTO shop.collection_walk (network, epoch, checked_through) VALUES ($1, $2, $3) \
         ON CONFLICT (network) DO UPDATE \
         SET epoch = shop.collection_walk.epoch + $2, checked_through = EXCLUDED.checked_through \
         WHERE EXCLUDED.epoch <> 0 \
            OR shop.collection_walk.checked_through IS DISTINCT FROM EXCLUDED.checked_through",
    )
    .bind(net.db_name())
    .bind(i64::from(undone > 0))
    .bind(next_through)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(undone)
}

/// The gate before each attempt: the endpoint must serve `factories`' chain
/// (what it
/// reads is kept until a rewind or rebuild past it, or until the chain leaves
/// the branch it was read on: [`revalidate_reads`], which runs first and
/// fails the attempt if it cannot check); then the factories' lists at
/// Polygon's finalized block, read once (a failure fails the attempt: a
/// filter without the newest collections would fail the windows that walk
/// them); then the creation reads of the walked collections at the walk's
/// own block ([`read_seeds`]; a failure is only logged: the walk does not
/// need them, and a projecting pass takes the reads of what it walked
/// itself before it publishes, publishing only once every walked collection
/// has its read).
/// While the lists are not read whole up to the
/// finalized sizes (a fresh node's take several attempts), the attempt
/// waits for the next interval; provisional indexes past them never hold
/// it back (a window that walks a collection the filter lacks still fails).
#[cfg(test)]
async fn gate(
    factories: Factories,
    pool: &PgPool,
    rpc: &Rpc<'_>,
    graph: Option<super::curation_attestation::Graph<'_>>,
) -> anyhow::Result<Option<String>> {
    gate_with_retry(factories, pool, rpc, graph, &AtomicBool::new(false)).await
}

pub(super) async fn gate_with_retry(
    factories: Factories,
    pool: &PgPool,
    rpc: &Rpc<'_>,
    graph: Option<super::curation_attestation::Graph<'_>>,
    single_first: &AtomicBool,
) -> anyhow::Result<Option<String>> {
    super::ensure_chain(&chain_walk::RpcSource::new(*rpc), factories.chain)
        .await
        .context("collections matic: the endpoint's chain")?;
    admission::completed("chain identity");
    let finalized = rpc
        .finalized_header()
        .await
        .context("collections matic: the finalized block")?;
    admission::completed("finalized header");
    let undone = revalidate_with_retry(pool, rpc, HEIGHTS_PER_GATE, single_first)
        .await
        .context("collections matic: checking the reads ahead of the walk")?;
    admission::completed("read revalidation");
    if undone > 0 {
        tracing::warn!(
            undone,
            "collections matic: reads of a branch the chain left are read again"
        );
    }
    let hinted = refresh_hints(factories, pool, rpc, &finalized)
        .await
        .context("collections matic: reading the factory lists")?;
    admission::completed("factory refresh");
    if hinted.added > 0 {
        tracing::info!(
            hinted = hinted.added,
            "collections matic: new collections in the factory lists"
        );
    }
    if hinted.provisional_unread > 0 {
        tracing::warn!(
            unread = hinted.provisional_unread,
            "collections matic: provisional factory list indexes left for the next refresh"
        );
    }
    if hinted.remaining > 0 {
        return Ok(Some(format!(
            "collections matic: {} factory list indexes still to read",
            hinted.remaining
        )));
    }
    // Keep the two large SQL/RPC futures off the supervisor's stack.
    let (seeds, repaired) = optional_reads(
        Box::pin(read_seeds(pool, rpc, Unread::All)),
        Box::pin(repair_curations(pool, rpc, graph, finalized.number)),
    )
    .await;
    match seeds {
        None => tracing::warn!("collections matic: creation budget spent; retrying next pass"),
        Some(Ok(seeded)) => {
            admission::completed("creation reads");
            if seeded > 0 {
                tracing::info!(seeded, "collections matic: creation state read");
            }
        }
        Some(Err(e)) => {
            tracing::warn!(error = %format!("{e:#}"), "collections matic: reading creation state failed; the next attempt retries")
        }
    }
    if repaired.is_none() {
        tracing::warn!("collections matic: curation budget spent; retrying next pass");
    }
    Ok(None)
}

/// Curation does not depend on seed reads. Poll both in the gate task
/// so even a stalled creation query cannot consume curation's turn.
/// Dropping the gate cancels both futures.
async fn optional_reads<T>(
    seeds: impl std::future::Future<Output = T>,
    repair: impl std::future::Future<Output = ()>,
) -> (Option<T>, Option<()>) {
    use std::time::Duration;
    tokio::join!(
        admission::optional(Duration::from_secs(120), Duration::from_secs(30), seeds),
        admission::optional(Duration::from_secs(30), Duration::from_secs(1), repair),
    )
}

async fn repair_curations(
    pool: &PgPool,
    rpc: &Rpc<'_>,
    graph: Option<super::curation_attestation::Graph<'_>>,
    finalized: u64,
) {
    match super::curation_attestation::attest(pool, rpc, graph, finalized)
        .await
        .inspect(|_| admission::completed("curation attestation"))
    {
        Ok(done) if done == super::curation_attestation::Attested::default() => {}
        Ok(done) => tracing::info!(
            pages = done.pages,
            confirmed = done.confirmed,
            negatives = done.negatives,
            disagreed = done.disagreed,
            "collections matic: pre-upgrade curation transactions repaired"
        ),
        Err(e) => tracing::warn!(
            error = %format!("{e:#}"),
            "collections matic: the curation repair failed; the next attempt retries"
        ),
    }
    // The check of curations resolved before the strict rule logs what it
    // did itself.
    let (rechecked, resolved) = curate(pool, rpc).await;
    if let Err(e) = rechecked {
        tracing::warn!(
            error = %format!("{e:#}"),
            "collections matic: checking curations resolved before the strict rule failed; the next attempt retries"
        );
    }
    match resolved {
        Ok(0) => {}
        Ok(resolved) => tracing::info!(resolved, "collections matic: curation transactions read"),
        Err(e) => tracing::warn!(
            error = %format!("{e:#}"),
            "collections matic: reading curation transactions failed; the next attempt retries"
        ),
    }
}

/// Due transactions the resolution picks per gate attempt, at most (the check
/// half as many positions): the unit of work, one read each, whatever its
/// number of events. Their other events, due or not, come with them for the
/// fence, up to [`rows_per_attempt`].
pub(super) const TXS_PER_GATE: i64 = 200;

/// The rows an attempt holds at most, for its memory, for a `page` of due
/// transactions (or positions): twice the page. The rows the selection
/// picked fill it first, then their transactions' other due rows (one
/// another writer holds among them), then rows waiting their retry, so the
/// cut never drops a picked row for another; a transaction with more due
/// rows than this is taken alone, up to it, and the rest of its rows come in
/// a later attempt.
pub(super) fn rows_per_attempt(page: i64) -> i64 {
    page.saturating_mul(2).max(1)
}

/// `rows` as groups of consecutive rows `same` puts together, in order.
fn groups<T>(rows: Vec<T>, same: impl Fn(&T, &T) -> bool) -> Vec<Vec<T>> {
    let mut groups: Vec<Vec<T>> = Vec::new();
    for row in rows {
        match groups.last_mut() {
            Some(at) if same(&at[0], &row) => at.push(row),
            _ => groups.push(vec![row]),
        }
    }
    groups
}

/// Transactions (the resolution) or positions (the check) read and saved
/// together, with all their rows: a chunk's reads are a few RPC requests (two
/// batches, or twenty plain requests on an endpoint without batches).
pub(super) const TXS_PER_CHUNK: usize = 10;

/// The share of a gate attempt the resolution's reads may take: the walk is
/// never held longer for them.
pub(super) const CURATION_BUDGET: std::time::Duration = std::time::Duration::from_secs(15);

/// A kept curation transaction's log as a row. Its topic is a curation
/// kind's ([`tx_kind_topic`]), never a factory's `ProxyCreated`, so the
/// chain's factories do not enter the decoding.
pub(super) fn decode_curation_log(
    log: &RpcLog,
    block_time: i64,
) -> anyhow::Result<Option<CollectionEvent>> {
    decode_log(POLYGON, log, block_time)
}

/// The topic of each kind whose transaction is kept ([`curations::TX_KINDS`]).
pub(super) fn tx_kind_topic(kind: &str) -> Option<String> {
    match kind {
        KIND_SET_APPROVED => Some(format!("{:#x}", Collection::SetApproved::SIGNATURE_HASH)),
        KIND_RESCUE_ITEM => Some(format!("{:#x}", Collection::RescueItem::SIGNATURE_HASH)),
        _ => None,
    }
}

/// A `0x`-prefixed hex quantity of `v`: digits only (`from_str_radix` would
/// take a sign).
pub(super) fn hex_field(v: &Value, key: &str) -> Option<i64> {
    let digits = v.get(key)?.as_str()?.strip_prefix("0x")?;
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    i64::from_str_radix(digits, 16).ok()
}

/// An unresolved event: its position, collection and kind, the hash its
/// own log carried, its transaction's index in the block once a read found
/// it, and the row's version (`xmin`): a row written again since the read
/// (its event removed and walked anew) is another row.
struct Pending {
    block: i64,
    log_index: i32,
    collection: String,
    kind: &'static str,
    tx_hash: String,
    tx_index: Option<i32>,
    version: String,
    /// Its retry is still ahead: taken with a due event of its transaction,
    /// it is settled by their read, but a failed read leaves its retry state
    /// alone.
    waiting: bool,
}

/// What one attempt learned of a pending event.
#[derive(Clone, Debug, PartialEq)]
enum Outcome {
    /// Its transaction, read and settled by the strict rule
    /// ([`curations::committee_call`]): its index in the block and the
    /// curator, `None` for a proven call of no committee function.
    Read(i32, Option<String>),
    /// Its transaction's index in the block, found; the transaction itself
    /// was not read before the deadline.
    Placed(i32),
    /// A request it needed failed or timed out, or the chain's answer did
    /// not settle it (the index, when found in this attempt's logs), and why.
    Failed(Option<i32>, Unsettled),
    /// The index it kept from an earlier attempt gave another transaction,
    /// or none (a `null` answer): forgotten, so the next attempt finds it
    /// again in the logs. A request that failed, or an answer not
    /// well-formed, says nothing of the position and keeps it.
    Mislaid(Unsettled),
    /// Not asked before the deadline.
    Untried,
}

/// Why a read settled no curation event: the row's `reason`, a closed set.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Unsettled {
    /// A committee call the rule names no curator for
    /// ([`curations::Committee::Undecodable`]).
    Undecodable,
    /// An answer not well-formed: no hash, or a sender or input that is not
    /// hex of the right shape.
    Malformed,
    /// Its position holds another transaction.
    OtherTx,
    /// Its position holds no transaction, or its block's logs hold no log
    /// of it.
    NoTx,
    /// The request failed or timed out.
    Rpc,
}

impl Unsettled {
    pub(super) const ALL: [Unsettled; 5] = [
        Self::Undecodable,
        Self::Malformed,
        Self::OtherTx,
        Self::NoTx,
        Self::Rpc,
    ];

    /// The row's `reason`.
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Undecodable => "undecodable",
            Self::Malformed => "malformed",
            Self::OtherTx => "other_tx",
            Self::NoTx => "no_tx",
            Self::Rpc => "rpc",
        }
    }
}

/// What a transaction read at an event's position says of the event with
/// hash `hash`.
#[derive(Clone, Debug, PartialEq)]
enum TxAnswer {
    /// Its own transaction: the strict rule's reading, `None` when its
    /// sender or input is not well-formed.
    Own(Option<curations::Committee>),
    /// Another transaction (another hash).
    Other,
    /// No transaction (`null`).
    Null,
    /// Not a transaction answer: no hash to compare, or one that is no
    /// transaction hash.
    Unreadable,
}

fn tx_answer(tx: &Value, hash: &str) -> TxAnswer {
    if tx.is_null() {
        return TxAnswer::Null;
    }
    let Some(answered) = tx
        .get("hash")
        .and_then(Value::as_str)
        .filter(|h| is_tx_hash(&h.to_ascii_lowercase()))
    else {
        return TxAnswer::Unreadable;
    };
    if !answered.eq_ignore_ascii_case(hash) {
        return TxAnswer::Other;
    }
    TxAnswer::Own(
        match (
            tx.get("from").and_then(Value::as_str),
            tx.get("input").and_then(Value::as_str),
        ) {
            (Some(from), Some(input)) => curations::committee_call(from, input),
            _ => None,
        },
    )
}

/// One reply of [`curation_envelopes`].
pub(super) enum Reply {
    /// The envelope's `result`, `null` included.
    Answer(Value),
    /// An envelope with neither an error nor a `result` member: no answer,
    /// and not the endpoint's failure either.
    Malformed,
    Failed,
    Untried,
}

fn reply_of(envelope: &Value) -> Reply {
    // An `"error": null` beside a result is no error.
    if envelope.get("error").is_some_and(|e| !e.is_null()) {
        Reply::Failed
    } else {
        envelope
            .get("result")
            .cloned()
            .map_or(Reply::Malformed, Reply::Answer)
    }
}

/// What this process learned of endpoints and arrays, by address: those
/// that answered an array with none of its requests (a 2xx body that is not
/// the array, or an array of none of them) and have answered no plain
/// request since (`pending`, whichever call that comes in), and those that
/// then did (`refusing`): they refuse arrays, they are not down, and they
/// get plain requests only. An array answered, in whole or in part, or a
/// plain request that fails, clears a pending refusal, and one with no plain
/// answer within [`REFUSAL_PENDING_FOR`] expires; a failed array (a transport
/// error, an error status, a timeout) is no refusal.
struct ArrayRefusals {
    /// When each refusal was seen, on Tokio's clock, the one [`time_left`] reads.
    pending: BTreeMap<String, tokio::time::Instant>,
    refusing: BTreeSet<String>,
}

static ARRAY_REFUSALS: std::sync::Mutex<ArrayRefusals> = std::sync::Mutex::new(ArrayRefusals {
    pending: BTreeMap::new(),
    refusing: BTreeSet::new(),
});

/// How long a refusal stays pending: a plain answer later than this, after
/// one refused array, says nothing about arrays.
#[cfg(not(test))]
pub(super) const REFUSAL_PENDING_FOR: std::time::Duration = std::time::Duration::from_secs(600);
#[cfg(test)]
pub(super) const REFUSAL_PENDING_FOR: std::time::Duration = std::time::Duration::from_secs(2);

/// `f` over what this process learned of arrays; `None` should a panic
/// have poisoned it, when nothing is learned or used.
fn array_refusals<T>(f: impl FnOnce(&mut ArrayRefusals) -> T) -> Option<T> {
    ARRAY_REFUSALS
        .lock()
        .ok()
        .map(|mut learned| f(&mut learned))
}

/// The same clock that enforces the gate and RPC timeouts.
fn time_left(deadline: std::time::Instant) -> std::time::Duration {
    tokio::time::Instant::from_std(deadline).saturating_duration_since(tokio::time::Instant::now())
}

/// `requests` as one batch; when the endpoint refuses it, times out, or
/// answers it in part or with nothing (an endpoint without batches), one
/// plain request each, in order, for those it did not answer. A single
/// request goes plain at once: a batch of one would cost an endpoint without
/// batches a second round trip. Every send waits at most `cap`, and none
/// starts at or past `deadline`. A request answered with an error or timed
/// out is `Failed`, on its own: the others keep their answers. One never
/// sent, or cut short by the deadline rather than by `cap`, is `Untried`.
/// There is no halving: a stalled request costs one `cap` in the batch and
/// one on its own. An endpoint that answered none of an array, or failed
/// it, and then answers a plain request, in this call or a later one,
/// refuses arrays: for the rest of the process it gets plain requests only
/// ([`ArrayRefusals`]), so the refusal costs one round trip, not one a
/// round.
pub(super) async fn curation_envelopes(
    rpc: &Rpc<'_>,
    requests: &[(&str, Value)],
    deadline: std::time::Instant,
    cap: std::time::Duration,
) -> Vec<Reply> {
    let mut out: Vec<Reply> = requests.iter().map(|_| Reply::Untried).collect();
    let left = || time_left(deadline);
    if requests.is_empty() || left().is_zero() {
        return out;
    }
    let url = rpc.url();
    let refusing = array_refusals(|learned| learned.refusing.contains(url)).unwrap_or(false);
    if requests.len() > 1 && !refusing {
        let body: Vec<Value> = requests
            .iter()
            .enumerate()
            .map(|(i, (method, params))| json!({ "jsonrpc": "2.0", "id": i, "method": method, "params": params }))
            .collect();
        let wait = left().min(cap);
        let batch = tokio::time::timeout(wait, rpc.batch(&body)).await;
        if batch.is_err() && wait < cap {
            // The deadline, not the endpoint, cut it short.
            return out;
        }
        // A failed array (a transport error, an error status) or one cut at
        // the cap is down or slow, not refusing: nothing is learned from it.
        if let Ok(Ok(answers)) = batch {
            let mut got: Vec<Option<&Value>> = vec![None; requests.len()];
            for answer in &answers {
                if let Some(id) = answer.get("id").and_then(Value::as_u64)
                    && let Some(slot) = got.get_mut(casts::to_usize(id))
                {
                    *slot = Some(answer);
                }
            }
            if got.iter().all(Option::is_none) {
                array_refusals(|learned| {
                    learned
                        .pending
                        .insert(url.to_string(), tokio::time::Instant::now())
                });
            } else {
                array_refusals(|learned| learned.pending.remove(url));
            }
            if got.iter().all(Option::is_some) {
                return got.into_iter().flatten().map(reply_of).collect();
            }
            // Answered in part: keep those, send only the rest one by one.
            for (slot, answer) in out.iter_mut().zip(&got) {
                if let Some(answer) = answer {
                    *slot = reply_of(answer);
                }
            }
        }
    }
    for (slot, (method, params)) in out.iter_mut().zip(requests) {
        if !matches!(slot, Reply::Untried) {
            continue;
        }
        let wait = left().min(cap);
        if wait.is_zero() {
            break;
        }
        *slot = match tokio::time::timeout(wait, rpc.call(method, params.clone())).await {
            Ok(Ok(envelope)) => {
                // Answered plainly after refusing an array: it refuses
                // arrays; it is not down.
                array_refusals(|learned| {
                    if learned
                        .pending
                        .remove(url)
                        .is_some_and(|at| at.elapsed() < REFUSAL_PENDING_FOR)
                    {
                        learned.refusing.insert(url.to_string());
                    }
                });
                reply_of(&envelope)
            }
            Ok(Err(_)) => {
                array_refusals(|learned| learned.pending.remove(url));
                Reply::Failed
            }
            // Cut by the deadline rather than the cap: not the endpoint's
            // failure, so not the event's.
            Err(_) if wait < cap => Reply::Untried,
            Err(_) => {
                array_refusals(|learned| learned.pending.remove(url));
                Reply::Failed
            }
        };
    }
    out
}

/// [`resolve_curators_until`] with the whole [`CURATION_BUDGET`], for a test.
#[cfg(test)]
pub async fn resolve_curators(pool: &PgPool, rpc: &Rpc<'_>) -> anyhow::Result<usize> {
    resolve_curators_within(pool, rpc, TXS_PER_GATE, TXS_PER_CHUNK, CURATION_BUDGET).await
}

#[cfg(test)]
pub(super) async fn resolve_curators_within(
    pool: &PgPool,
    rpc: &Rpc<'_>,
    page: i64,
    chunk: usize,
    budget: std::time::Duration,
) -> anyhow::Result<usize> {
    let deadline = (tokio::time::Instant::now() + budget).into_std();
    resolve_curators_until(pool, rpc, page, chunk, deadline, budget / 3).await
}

/// Reads the transactions not resolved yet, `page` due transactions at most
/// ([`TXS_PER_GATE`] in the gate), the one with the least tried due event
/// first, then the oldest: each one's curator by the subgraph's rule, read
/// strictly ([`curations::committee_call`]).
///
/// - **Settled only when proven.** A committee call naming a curator
///   resolves the event with it; a well-formed transaction that calls no
///   committee function resolves it with a NULL curator. Either marks the
///   row `strict`. A committee call the rule names no curator for
///   (`undecodable`), or an answer that is not well-formed (`malformed`),
///   settles nothing: the event stays unresolved, so its collection reads
///   unknown, and is deferred on its own backoff with its `reason`, as a
///   failed read is.
/// - **The hash** is always the one the walk read with the event, from the
///   same log ([`insert_txs`]): the walked branch's own evidence. Nothing
///   here supplies a missing one.
/// - **The position.** A transaction is read by its index in its block
///   (`eth_getTransactionByBlockNumberAndIndex`), which an endpoint answers
///   from the block's data, without the transaction-hash index a pruned
///   node keeps only for recent blocks. The index comes from the block's
///   `eth_getLogs`: the log at the event's index, from its collection, of
///   its kind, with its hash. Once found it is kept, so a later attempt
///   reads only the transaction.
/// - **The answer** counts only when its hash is the event's own: a hash
///   names one transaction, so its sender and input are the curator's
///   evidence. Events at one position share its read, each checked against
///   its own hash. A kept index that gives another transaction, or none, is
///   forgotten, so the next attempt finds the event in the logs again.
/// - **The write** requires the row to be the version read and its hash
///   unchanged: a rewind or a replacement since the read leaves the event
///   unresolved, to be read again. The selection takes, with each
///   transaction picked, its other unresolved events in its block (due or
///   not), each with its version, up to [`rows_per_attempt`]: the events
///   picked first, so neither a held nor a waiting event pushes them out. A transaction's events stay together in a chunk: one read
///   serves them, each checked against its own log and hash and written
///   through its own fenced write. There is no other write: an event changed
///   since the selection gets nothing.
/// - **Fairness.** Each event has its own outcome ([`Outcome`]): only one
///   whose own request failed, timed out or was answered without it is
///   deferred ([`defer`]), so a stalled block or transaction never holds
///   the events read with it. An event taken while its retry is ahead keeps
///   its retry state when its transaction's read fails. A chunk whose save
///   fails has its due events deferred, and the next chunk runs.
/// - **Locks.** The selection skips a due event another writer holds
///   (`FOR UPDATE SKIP LOCKED`), so it never takes a transaction's slot while
///   it is held. Each save locks its rows first the same way: a row another
///   writer holds is skipped, never waited on, and read again by a later
///   attempt.
/// - **Time.** Transactions are read and saved [`TXS_PER_CHUNK`] at a time,
///   with all their events. No request starts in the last tenth of the window
///   to `deadline`, which is kept for the save, each waits `cap` at most
///   ([`curation_envelopes`]), and every transaction's lock and statement
///   waits end by `deadline`: what a chunk read is saved, an event not
///   reached is left as it was, and the step is cut at `deadline`.
pub(super) async fn resolve_curators_until(
    pool: &PgPool,
    rpc: &Rpc<'_>,
    page: i64,
    chunk: usize,
    deadline: std::time::Instant,
    cap: std::time::Duration,
) -> anyhow::Result<usize> {
    let mut resolved = 0;
    tokio::time::timeout_at(
        tokio::time::Instant::from_std(deadline),
        resolve_share(pool, rpc, page, chunk, deadline, cap, &mut resolved),
    )
    .await
    .unwrap_or_else(|_| Err(anyhow::anyhow!("the resolution ran out of the gate's time")))?;
    Ok(resolved)
}

/// [`resolve_curators_until`]'s work, its count in `resolved` as each chunk
/// is saved.
async fn resolve_share(
    pool: &PgPool,
    rpc: &Rpc<'_>,
    page: i64,
    chunk: usize,
    deadline: std::time::Instant,
    cap: std::time::Duration,
    resolved: &mut usize,
) -> anyhow::Result<()> {
    // The reads stop a tenth of the window before its end, so what they
    // read is saved within it.
    let window = time_left(deadline);
    let calls_end = deadline - window / 10;
    // The work: the due transactions, the one with the least tried, then the
    // oldest, due event first, `page` of them. A due event another writer
    // holds is not picked while it is held (`SKIP LOCKED`), so it never sits
    // at the head of the queue. Then, for the fence, every unresolved event
    // of those transactions in their blocks, each with its version, up to
    // the attempt's rows: the events picked first (`due`), then their
    // transactions' other due events (one held by another writer among
    // them), then those waiting their retry, so no other event pushes the
    // picked ones out. Each transaction's events come together, for its one
    // read.
    // The selection's row locks end with its transaction, committed at once,
    // so the saves after the reads find the rows free.
    let mut tx = bounded(pool, deadline, cap).await?;
    let rows = sqlx::query(
        "WITH due AS ( \
             SELECT block_number, log_index, tx_hash, attempts \
             FROM shop.collection_event_tx \
             WHERE network = $1 AND NOT resolved \
               AND (retry_after IS NULL OR retry_after <= timezone('UTC', now())) \
             ORDER BY attempts, block_number, log_index LIMIT $3 \
             FOR UPDATE SKIP LOCKED), \
         ranked AS ( \
             SELECT block_number, tx_hash, \
                    row_number() OVER (ORDER BY attempts, block_number, log_index) AS rank \
             FROM due), \
         txs AS ( \
             SELECT block_number, tx_hash, min(rank) AS rank FROM ranked \
             GROUP BY 1, 2 ORDER BY 3 LIMIT $2), \
         kept AS ( \
             SELECT x.block_number, x.log_index, x.tx_hash, x.tx_index, \
                    x.xmin::text AS version, e.kind, e.contract_address, t.rank, \
                    coalesce(x.retry_after > timezone('UTC', now()), false) AS waiting, \
                    count(*) OVER () AS total \
             FROM shop.collection_event_tx x \
             JOIN txs t ON t.block_number = x.block_number AND t.tx_hash = x.tx_hash \
             JOIN shop.collection_event e \
               ON e.network = x.network AND e.block_number = x.block_number \
              AND e.log_index = x.log_index \
             LEFT JOIN due d ON d.block_number = x.block_number AND d.log_index = x.log_index \
             WHERE x.network = $1 AND NOT x.resolved \
             ORDER BY d.log_index IS NULL, waiting, t.rank, x.log_index LIMIT $3) \
         SELECT block_number, log_index, tx_hash, tx_index, version, kind, contract_address, \
                waiting, total \
         FROM kept ORDER BY rank, waiting, log_index",
    )
    .bind(ChainNet::Matic.db_name())
    .bind(page)
    .bind(rows_per_attempt(page))
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let total: i64 = match rows.first() {
        Some(row) => {
            use sqlx::Row;
            row.try_get("total")?
        }
        None => 0,
    };
    let mut pending = Vec::with_capacity(rows.len());
    for row in &rows {
        use sqlx::Row;
        let kind: String = row.try_get("kind")?;
        let Some(kind) = curations::TX_KINDS.iter().copied().find(|k| *k == kind) else {
            continue;
        };
        pending.push(Pending {
            block: row.try_get("block_number")?,
            log_index: row.try_get("log_index")?,
            collection: row.try_get("contract_address")?,
            kind,
            tx_hash: row.try_get("tx_hash")?,
            tx_index: row.try_get("tx_index")?,
            version: row.try_get("version")?,
            waiting: row.try_get("waiting")?,
        });
    }
    // A transaction's events together, so they share its read.
    let left = casts::page(total).saturating_sub(rows.len());
    let txs = groups(pending, |a, b| a.block == b.block && a.tx_hash == b.tx_hash);
    if left > 0 {
        tracing::info!(
            left,
            "collections matic: curation events past the attempt's rows, left for a later attempt"
        );
    }
    let mut txs = txs.into_iter().peekable();
    while txs.peek().is_some() {
        if time_left(calls_end).is_zero() {
            break;
        }
        let rows: Vec<Pending> = txs.by_ref().take(chunk.max(1)).flatten().collect();
        let rows = rows.as_slice();
        let outcomes = read_chunk(rpc, rows, calls_end, cap).await;
        // A chunk whose save fails goes behind the others like any unread
        // event, and the next chunk still runs.
        match save_chunk(pool, rows, &outcomes, deadline, cap).await {
            Ok(saved) => *resolved += saved,
            Err(e) => {
                tracing::warn!(
                    error = %format!("{e:#}"),
                    events = rows.len(),
                    "collections matic: saving a chunk of curation transactions failed"
                );
                // Its due events behind the others, if the time and their
                // locks allow; a row another writer holds waits for a later
                // attempt, and the next chunk runs.
                let due: Vec<&Pending> = rows.iter().filter(|p| !p.waiting).collect();
                if let Err(e) = defer(pool, &due, deadline, cap).await {
                    tracing::warn!(
                        error = %format!("{e:#}"),
                        "collections matic: deferring a chunk of curation transactions failed"
                    );
                }
            }
        }
    }
    Ok(())
}

/// The index in its block of `p`'s transaction, from `log` if it is the
/// chain's log at `p`'s position: its collection, its kind and its hash.
fn index_in(p: &Pending, log: &Value) -> Option<i32> {
    let same = hex_field(log, "logIndex")? == i64::from(p.log_index)
        && log
            .get("address")?
            .as_str()?
            .eq_ignore_ascii_case(&p.collection)
        && Some(log.get("topics")?.get(0)?.as_str()?.to_ascii_lowercase()) == tx_kind_topic(p.kind)
        && log
            .get("transactionHash")?
            .as_str()?
            .eq_ignore_ascii_case(&p.tx_hash);
    if !same {
        return None;
    }
    i32::try_from(hex_field(log, "transactionIndex")?).ok()
}

/// Each of `rows`' outcomes ([`Outcome`]), from one `eth_getLogs` per block
/// for the rows whose index is not known yet, then one read per
/// transaction position, before `deadline`.
async fn read_chunk(
    rpc: &Rpc<'_>,
    rows: &[Pending],
    deadline: std::time::Instant,
    cap: std::time::Duration,
) -> Vec<Outcome> {
    let topics: Vec<String> = curations::TX_KINDS
        .iter()
        .filter_map(|k| tx_kind_topic(k))
        .collect();
    let mut unplaced: BTreeMap<i64, BTreeSet<String>> = BTreeMap::new();
    for p in rows.iter().filter(|p| p.tx_index.is_none()) {
        unplaced
            .entry(p.block)
            .or_default()
            .insert(p.collection.clone());
    }
    let requests: Vec<(&str, Value)> = unplaced
        .iter()
        .map(|(block, addresses)| {
            let at = format!("0x{block:x}");
            (
                "eth_getLogs",
                json!([{ "fromBlock": at, "toBlock": at, "address": addresses, "topics": [topics] }]),
            )
        })
        .collect();
    let logs: HashMap<i64, Reply> = unplaced
        .keys()
        .copied()
        .zip(curation_envelopes(rpc, &requests, deadline, cap).await)
        .collect();
    let mut outcomes: Vec<Outcome> = rows
        .iter()
        .map(|p| match p.tx_index {
            Some(index) => Outcome::Placed(index),
            None => match logs.get(&p.block) {
                Some(Reply::Answer(Value::Array(logs))) => logs
                    .iter()
                    .find_map(|log| index_in(p, log))
                    .map_or(Outcome::Failed(None, Unsettled::NoTx), Outcome::Placed),
                Some(Reply::Untried) | None => Outcome::Untried,
                Some(Reply::Answer(_) | Reply::Malformed) => {
                    Outcome::Failed(None, Unsettled::Malformed)
                }
                Some(Reply::Failed) => Outcome::Failed(None, Unsettled::Rpc),
            },
        })
        .collect();
    let mut positions: BTreeSet<(i64, i32)> = BTreeSet::new();
    for (p, outcome) in rows.iter().zip(&outcomes) {
        if let Outcome::Placed(index) = outcome {
            positions.insert((p.block, *index));
        }
    }
    let requests: Vec<(&str, Value)> = positions
        .iter()
        .map(|(block, index)| {
            (
                "eth_getTransactionByBlockNumberAndIndex",
                json!([format!("0x{block:x}"), format!("0x{index:x}")]),
            )
        })
        .collect();
    let replies = curation_envelopes(rpc, &requests, deadline, cap).await;
    // What each position answered: the transaction's hash and curator, a
    // failure, or nothing yet. Shared by the rows at a position, but each
    // row takes it only if the hash is its own.
    let mut answered: HashMap<(i64, i32), Reply> = HashMap::new();
    for (position, reply) in positions.iter().zip(replies) {
        answered.insert(*position, reply);
    }
    for (p, outcome) in rows.iter().zip(outcomes.iter_mut()) {
        let Outcome::Placed(index) = *outcome else {
            continue;
        };
        let kept = p.tx_index.is_some();
        // The index to store when an attempt settles nothing: one just found
        // in the logs, unless the read contradicts it.
        let found = (!kept).then_some(index);
        *outcome = match answered.get(&(p.block, index)) {
            None | Some(Reply::Untried) => Outcome::Placed(index),
            Some(Reply::Answer(tx)) => match tx_answer(tx, &p.tx_hash) {
                // Only a proven reading settles it: a curator, or a call of
                // no committee function.
                TxAnswer::Own(Some(curations::Committee::NotCalled)) => Outcome::Read(index, None),
                TxAnswer::Own(Some(curations::Committee::Curator(curator))) => {
                    Outcome::Read(index, Some(curator))
                }
                // Its own transaction, so the position stands: it waits on
                // its backoff, unknown.
                TxAnswer::Own(Some(curations::Committee::Undecodable)) => {
                    Outcome::Failed(found, Unsettled::Undecodable)
                }
                TxAnswer::Own(None) => Outcome::Failed(found, Unsettled::Malformed),
                // Another transaction, or none, at the position: a kept
                // one is forgotten; one just found in the logs is not kept.
                TxAnswer::Other if kept => Outcome::Mislaid(Unsettled::OtherTx),
                TxAnswer::Other => Outcome::Failed(None, Unsettled::OtherTx),
                TxAnswer::Null if kept => Outcome::Mislaid(Unsettled::NoTx),
                TxAnswer::Null => Outcome::Failed(found, Unsettled::NoTx),
                // Not a transaction answer: it says nothing of the position,
                // as an envelope without a result says nothing.
                TxAnswer::Unreadable => Outcome::Failed(found, Unsettled::Malformed),
            },
            // A failed request says nothing of the position: kept.
            // An envelope without a result says nothing of the position.
            Some(Reply::Malformed) => Outcome::Failed(found, Unsettled::Malformed),
            Some(Reply::Failed) => Outcome::Failed(found, Unsettled::Rpc),
        };
    }
    outcomes
}

/// Release the save's locks before the caller defers failed rows. Dropping
/// a transaction only queues its rollback, so SKIP LOCKED on a second
/// connection could skip the very rows we need to defer.
/// If rollback fails, the session may still hold locks. Any rows skipped
/// during deferral remain due for a later attempt.
async fn finish_save<T>(
    tx: sqlx::Transaction<'_, sqlx::Postgres>,
    result: anyhow::Result<T>,
) -> anyhow::Result<T> {
    match result {
        Ok(saved) => {
            tx.commit().await?;
            Ok(saved)
        }
        Err(error) => {
            tx.rollback()
                .await
                .with_context(|| format!("rolling back failed curation save ({error:#})"))?;
            Err(error)
        }
    }
}

/// Saves a chunk's outcomes: each read event resolved, if its row is still
/// the version read with the same hash; each index found in the logs kept on its
/// row, and each mislaid one forgotten (same fence); each failed or mislaid
/// event deferred ([`defer`]); an event not reached left as it was. The
/// events resolved.
async fn save_chunk(
    pool: &PgPool,
    rows: &[Pending],
    outcomes: &[Outcome],
    deadline: std::time::Instant,
    lock_cap: std::time::Duration,
) -> anyhow::Result<usize> {
    let mut tx = bounded(pool, deadline, lock_cap).await?;
    let result = write_outcomes(&mut tx, rows, outcomes).await;
    finish_save(tx, result).await
}

async fn write_outcomes(
    conn: &mut PgConnection,
    rows: &[Pending],
    outcomes: &[Outcome],
) -> anyhow::Result<usize> {
    let net = ChainNet::Matic.db_name();
    let positions: Vec<(i64, i32)> = rows.iter().map(|p| (p.block, p.log_index)).collect();
    let free = lock_free(conn, &positions).await?;
    let held: Vec<(&Pending, &Outcome)> = rows
        .iter()
        .zip(outcomes)
        .filter(|(p, _)| free.contains(&(p.block, p.log_index)))
        .collect();
    let read: Vec<(&Pending, i32, Option<&str>)> = held
        .iter()
        .copied()
        .filter_map(|(p, o)| match o {
            Outcome::Read(index, curator) => Some((p, *index, curator.as_deref())),
            _ => None,
        })
        .collect();
    let mut resolved = 0;
    if !read.is_empty() {
        resolved += sqlx::query(
            "UPDATE shop.collection_event_tx x SET tx_index = u.t, resolved = true, curator = u.c, strict = true, reason = NULL \
             FROM UNNEST($2::bigint[], $3::int[], $4::text[], $5::int[], $6::text[], $7::text[]) \
                  AS u(b, l, h, t, c, v) \
             WHERE x.network = $1 AND x.block_number = u.b AND x.log_index = u.l AND NOT x.resolved \
               AND x.tx_hash = u.h AND x.xmin::text = u.v",
        )
        .bind(net)
        .bind(read.iter().map(|(p, ..)| p.block).collect::<Vec<_>>())
        .bind(read.iter().map(|(p, ..)| p.log_index).collect::<Vec<_>>())
        .bind(read.iter().map(|(p, ..)| p.tx_hash.as_str()).collect::<Vec<_>>())
        .bind(read.iter().map(|(_, t, _)| *t).collect::<Vec<_>>())
        .bind(read.iter().map(|(.., c)| *c).collect::<Vec<_>>())
        .bind(read.iter().map(|(p, ..)| p.version.as_str()).collect::<Vec<_>>())
        .execute(&mut *conn)
        .await?
        .rows_usize();
    }
    let placed: Vec<(&Pending, i32)> = held
        .iter()
        .copied()
        .filter_map(|(p, o)| match o {
            Outcome::Placed(index) if p.tx_index.is_none() => Some((p, *index)),
            _ => None,
        })
        .collect();
    if !placed.is_empty() {
        sqlx::query(
            "UPDATE shop.collection_event_tx x SET tx_index = u.t \
             FROM UNNEST($2::bigint[], $3::int[], $4::text[], $5::int[], $6::text[]) AS u(b, l, h, t, v) \
             WHERE x.network = $1 AND x.block_number = u.b AND x.log_index = u.l AND NOT x.resolved \
               AND x.tx_hash = u.h AND x.xmin::text = u.v",
        )
        .bind(net)
        .bind(placed.iter().map(|(p, _)| p.block).collect::<Vec<_>>())
        .bind(placed.iter().map(|(p, _)| p.log_index).collect::<Vec<_>>())
        .bind(placed.iter().map(|(p, _)| p.tx_hash.as_str()).collect::<Vec<_>>())
        .bind(placed.iter().map(|(_, t)| *t).collect::<Vec<_>>())
        .bind(placed.iter().map(|(p, _)| p.version.as_str()).collect::<Vec<_>>())
        .execute(&mut *conn)
        .await?;
    }
    let deferred: Vec<(&Pending, Defer, Option<Unsettled>)> = held
        .iter()
        .copied()
        .filter_map(|(p, o)| match o {
            // An event taken while its retry is ahead keeps its retry state:
            // a read that failed for its transaction settles nothing of it.
            _ if p.waiting => None,
            Outcome::Failed(found, why) => Some((
                p,
                Defer::Keep(found.filter(|_| p.tx_index.is_none())),
                Some(*why),
            )),
            Outcome::Mislaid(why) => Some((p, Defer::Forget, Some(*why))),
            _ => None,
        })
        .collect();
    if !deferred.is_empty() {
        defer_each(conn, &deferred).await?;
    }
    Ok(resolved)
}

/// What [`defer_each`] does with a row's kept index.
#[derive(Clone, Copy, Debug)]
enum Defer {
    /// Keeps it, or stores the one this attempt found (`Some`).
    Keep(Option<i32>),
    /// Forgets it.
    Forget,
}

/// Raises `attempts` of `rows` still unresolved and puts their next read off
/// (`retry_after`: 30 s, doubling per attempt, at most 6 h), so an event that
/// keeps failing neither goes first nor takes the gate's time on every
/// attempt. Warns at an event's 1st, 2nd, 4th, 8th... attempt. Each whole,
/// its `reason` as it was.
async fn defer(
    pool: &PgPool,
    rows: &[&Pending],
    deadline: std::time::Instant,
    lock_cap: std::time::Duration,
) -> anyhow::Result<()> {
    if rows.is_empty() {
        return Ok(());
    }
    let mut tx = bounded(pool, deadline, lock_cap).await?;
    let positions: Vec<(i64, i32)> = rows.iter().map(|p| (p.block, p.log_index)).collect();
    let free = lock_free(&mut tx, &positions).await?;
    let whole: Vec<(&Pending, Defer, Option<Unsettled>)> = rows
        .iter()
        .filter(|p| free.contains(&(p.block, p.log_index)))
        .map(|p| (*p, Defer::Keep(None), None))
        .collect();
    defer_each(&mut tx, &whole).await?;
    tx.commit().await?;
    Ok(())
}

/// [`defer`], each row with what to do with its index and why it is
/// deferred (its `reason`; `None` keeps the one it has), fenced as every
/// other write here: the row must still be the version read with its hash,
/// so a row written again meanwhile takes no other row's failure.
async fn defer_each(
    conn: &mut PgConnection,
    rows: &[(&Pending, Defer, Option<Unsettled>)],
) -> anyhow::Result<()> {
    let tried: Vec<(i32, i64, i32, String, Option<String>)> = sqlx::query_as(
        "UPDATE shop.collection_event_tx x SET attempts = x.attempts + 1, \
             retry_after = timezone('UTC', now()) + least(interval '30 seconds' * power(2, least(x.attempts, 20)), interval '6 hours'), \
             tx_index = CASE WHEN u.forget THEN NULL ELSE coalesce(u.t, x.tx_index) END, \
             reason = coalesce(u.r, x.reason) \
         FROM UNNEST($2::bigint[], $3::int[], $4::text[], $5::text[], $6::int[], $7::bool[], $8::text[]) \
              AS u(b, l, h, v, t, forget, r) \
         WHERE x.network = $1 AND x.block_number = u.b AND x.log_index = u.l AND NOT x.resolved \
           AND x.tx_hash = u.h AND x.xmin::text = u.v \
         RETURNING x.attempts, x.block_number, x.log_index, x.tx_hash, x.reason",
    )
    .bind(ChainNet::Matic.db_name())
    .bind(rows.iter().map(|(p, ..)| p.block).collect::<Vec<_>>())
    .bind(rows.iter().map(|(p, ..)| p.log_index).collect::<Vec<_>>())
    .bind(rows.iter().map(|(p, ..)| p.tx_hash.as_str()).collect::<Vec<_>>())
    .bind(rows.iter().map(|(p, ..)| p.version.as_str()).collect::<Vec<_>>())
    .bind(
        rows.iter()
            .map(|(_, d, _)| match d {
                Defer::Keep(found) => *found,
                Defer::Forget => None,
            })
            .collect::<Vec<_>>(),
    )
    .bind(rows.iter().map(|(_, d, _)| matches!(d, Defer::Forget)).collect::<Vec<_>>())
    .bind(rows.iter().map(|(.., why)| why.map(Unsettled::name)).collect::<Vec<_>>())
    .fetch_all(&mut *conn)
    .await?;
    let noted: Vec<&(i32, i64, i32, String, Option<String>)> = tried
        .iter()
        .filter(|(attempts, ..)| attempts.count_ones() == 1)
        .collect();
    if let Some((attempts, block, log_index, hash, reason)) = noted.first() {
        tracing::warn!(
            events = noted.len(),
            attempts,
            block,
            log_index,
            tx = %hash,
            reason = reason.as_deref().unwrap_or("unchanged row"),
            "collections matic: curation transactions unsettled (no matching log, no answer, another hash, an answer not well-formed, a committee call naming no curator, or a failed request); they go behind the others"
        );
    }
    Ok(())
}

/// The gate's curation step: [`recheck_until`] and [`resolve_curators_until`]
/// within one [`CURATION_BUDGET`], each with its own share, so neither
/// starves the other. The re-check takes at most half the resolver's
/// transactions, as positions ([`TXS_PER_GATE`]), and a third of the budget, bounded whole (its requests
/// and its database waits), and goes first, so an event it returns to
/// unresolved can be read in the same attempt; the resolver takes the rest
/// of the budget, two thirds at least, and reads the events never tried
/// first, so a large legacy population never holds new events back. Each
/// step's outcome, apart.
pub async fn curate(
    pool: &PgPool,
    rpc: &Rpc<'_>,
) -> (anyhow::Result<Rechecked>, anyhow::Result<usize>) {
    curate_within(pool, rpc, TXS_PER_GATE, TXS_PER_CHUNK, CURATION_BUDGET).await
}

pub(super) async fn curate_within(
    pool: &PgPool,
    rpc: &Rpc<'_>,
    page: i64,
    chunk: usize,
    budget: std::time::Duration,
) -> (anyhow::Result<Rechecked>, anyhow::Result<usize>) {
    let started = std::time::Instant::now();
    let rechecked = recheck_until(pool, rpc, recheck_page(page), chunk, started + budget / 3).await;
    let resolved =
        resolve_curators_until(pool, rpc, page, chunk, started + budget, budget / 3).await;
    (rechecked, resolved)
}

/// The rows the re-check takes per attempt for a resolver's `page`: half of
/// it, one at least.
pub(super) fn recheck_page(page: i64) -> i64 {
    (page / 2).max(1)
}

/// What one attempt of [`recheck_until`] did: the rows it read and
/// classified (`checked`, its siblings in their transactions included), those
/// kept and marked strict, those returned to unresolved (`flipped`), the
/// flipped ones whose position gave an answer not well-formed, another
/// transaction or none (`unclassifiable`), and those whose read failed,
/// backed off unchecked (`deferred`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Rechecked {
    pub checked: i64,
    pub kept: i64,
    pub flipped: i64,
    pub unclassifiable: i64,
    pub deferred: i64,
}

impl std::ops::AddAssign for Rechecked {
    fn add_assign(&mut self, other: Self) {
        self.checked += other.checked;
        self.kept += other.kept;
        self.flipped += other.flipped;
        self.unclassifiable += other.unclassifiable;
        self.deferred += other.deferred;
    }
}

/// A row resolved with a NULL curator before the strict rule, as the
/// re-check reads it: its position, hash, kept index and version (`xmin`).
#[derive(sqlx::FromRow)]
struct Legacy {
    block_number: i64,
    log_index: i32,
    tx_hash: String,
    tx_index: i32,
    version: String,
    /// Its retry is still ahead: taken with a due row at its position, it
    /// takes their verdict, but a failed read leaves its retry state alone.
    #[sqlx(default)]
    waiting: bool,
    /// The rows the selection matched, its cap aside.
    #[sqlx(default)]
    total: i64,
}

/// What the re-check concluded of a legacy row.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Verdict {
    /// Its transaction calls no committee function: kept, marked strict.
    Keep,
    /// Anything else: returned to unresolved, with why (`None` for a curator,
    /// which the resolver reads at once) and whether its index is forgotten
    /// (its position holds another transaction, or none).
    Flip(Option<Unsettled>, bool),
    /// Its request failed: left unchecked, backed off.
    Defer,
    /// Not asked before the calls' end: left as it was.
    Untried,
}

/// [`recheck_until`] with its share of the whole [`CURATION_BUDGET`], for a
/// test.
#[cfg(test)]
pub async fn recheck_curators(pool: &PgPool, rpc: &Rpc<'_>) -> anyhow::Result<Rechecked> {
    let started = std::time::Instant::now();
    recheck_until(
        pool,
        rpc,
        recheck_page(TXS_PER_GATE),
        TXS_PER_CHUNK,
        started + CURATION_BUDGET / 3,
    )
    .await
}

/// Checks again the rows resolved with a NULL curator before the strict
/// rule (`NOT strict`), which may hide a committee call the old reading
/// could not tell from no call. Every node can: each is read by its stored
/// position through the walk's RPC (`eth_getTransactionByBlockNumberAndIndex`),
/// with the resolver's pacing ([`curation_envelopes`], [`TXS_PER_CHUNK`]),
/// `page` due positions at most, the one with the least tried due row first,
/// then the oldest, and checked against its own hash. A due row another
/// writer holds is not picked while it is held (`SKIP LOCKED`).
///
/// - A transaction that calls no committee function keeps the row resolved
///   and marks it `strict`.
/// - Anything else returns it to unresolved, its `reason` set, so the
///   resolver reads it under the strict rule: a committee call, with a
///   curator or without one (`undecodable`), an answer not well-formed
///   (`malformed`), another transaction or none at the position (`other_tx`,
///   `no_tx`; the index is forgotten and found again in the logs). A
///   returned row goes behind the events never tried (`attempts` at least
///   1, never lowered, so a row an older binary resolves again during a
///   rolling deploy comes back on its backoff). One whose transaction an
///   immediate read cannot settle (`undecodable`, `malformed`) waits its
///   backoff; a curator, another transaction or none is read at once.
/// - A failed request leaves it unchecked: it keeps reading as unknown, and
///   is deferred on its own backoff (`reason` `rpc`), so the next attempt
///   reads the rows behind it.
/// - The transaction's other legacy rows at its position are read with it:
///   the selection takes them, each with its version, up to
///   [`rows_per_attempt`] (the rows picked first), and
///   each takes the verdict through its own write, fenced as every write
///   here. A row
///   written since (a rewind, a replacement) is left alone and read again.
///
/// **Bounded whole** (one third of [`CURATION_BUDGET`]): its requests stop a
/// quarter of its share before its deadline, each waiting a quarter of the
/// share at most, so a stalled batch and a stalled request still leave time
/// for the requests after them and for the save; every transaction's lock
/// and statement waits end by the deadline, and the step is cut there.
///
/// Every write requires the row to be the version read, with its hash and
/// index, still resolved NULL and unmarked: a rewind or a write since the
/// read leaves it alone. A checked row is strict or unresolved, so it is
/// never read again: the step is idempotent, and a restart goes on with
/// the rows left. The counts are raised in `shop.curation_recheck` in the
/// transaction that writes the rows.
pub(super) async fn recheck_until(
    pool: &PgPool,
    rpc: &Rpc<'_>,
    page: i64,
    chunk: usize,
    deadline: std::time::Instant,
) -> anyhow::Result<Rechecked> {
    let mut done = Rechecked::default();
    let outcome = tokio::time::timeout_at(
        tokio::time::Instant::from_std(deadline),
        recheck_share(pool, rpc, page, chunk, deadline, &mut done),
    )
    .await
    .unwrap_or_else(|_| {
        Err(anyhow::anyhow!(
            "the check ran out of its share of the gate"
        ))
    });
    if done != Rechecked::default() {
        tracing::info!(
            checked = done.checked,
            kept = done.kept,
            flipped = done.flipped,
            unclassifiable = done.unclassifiable,
            deferred = done.deferred,
            "collections matic: curations resolved before the strict rule checked again"
        );
    }
    outcome.map(|()| done)
}

/// [`recheck_until`]'s work, its progress in `done` as each chunk is saved.
async fn recheck_share(
    pool: &PgPool,
    rpc: &Rpc<'_>,
    page: i64,
    chunk: usize,
    deadline: std::time::Instant,
    done: &mut Rechecked,
) -> anyhow::Result<()> {
    let share = deadline.saturating_duration_since(std::time::Instant::now());
    let calls_end = deadline - share / 4;
    let cap = share / 4;
    // The work: the due positions, the one with the least tried, then the
    // oldest, due row first, `page` of them. A due row another writer holds
    // is not picked while it is held (`SKIP LOCKED`). Then, for the fence,
    // every legacy row of those transactions at those positions, each with
    // its version, up to the attempt's rows: the rows picked first (`due`),
    // then their positions' other due rows (one held by another writer
    // among them), then those waiting their retry, so no other row pushes
    // the picked ones out. Each position's rows come together, for its one
    // read. The selection's row locks end with its transaction, committed at
    // once, so the saves after the reads find the rows free.
    let mut tx = bounded(pool, deadline, cap).await?;
    let rows: Vec<Legacy> = sqlx::query_as(
        "WITH due AS ( \
             SELECT block_number, log_index, tx_hash, tx_index, attempts \
             FROM shop.collection_event_tx \
             WHERE network = $1 AND resolved AND curator IS NULL AND NOT strict \
               AND (retry_after IS NULL OR retry_after <= timezone('UTC', now())) \
             ORDER BY attempts, block_number, log_index LIMIT $3 \
             FOR UPDATE SKIP LOCKED), \
         ranked AS ( \
             SELECT block_number, tx_hash, tx_index, \
                    row_number() OVER (ORDER BY attempts, block_number, log_index) AS rank \
             FROM due), \
         positions AS ( \
             SELECT block_number, tx_hash, tx_index, min(rank) AS rank FROM ranked \
             GROUP BY 1, 2, 3 ORDER BY 4 LIMIT $2), \
         kept AS ( \
             SELECT x.block_number, x.log_index, x.tx_hash, x.tx_index, \
                    x.xmin::text AS version, p.rank, \
                    coalesce(x.retry_after > timezone('UTC', now()), false) AS waiting, \
                    count(*) OVER () AS total \
             FROM shop.collection_event_tx x \
             JOIN positions p ON p.block_number = x.block_number AND p.tx_hash = x.tx_hash \
                             AND p.tx_index = x.tx_index \
             LEFT JOIN due d ON d.block_number = x.block_number AND d.log_index = x.log_index \
             WHERE x.network = $1 AND x.resolved AND x.curator IS NULL AND NOT x.strict \
             ORDER BY d.log_index IS NULL, waiting, p.rank, x.log_index LIMIT $3) \
         SELECT block_number, log_index, tx_hash, tx_index, version, waiting, total \
         FROM kept ORDER BY rank, waiting, log_index",
    )
    .bind(ChainNet::Matic.db_name())
    .bind(page)
    .bind(rows_per_attempt(page))
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let total = rows.first().map_or(0, |r| r.total);
    let left = casts::page(total).saturating_sub(rows.len());
    let positions = groups(rows, |a, b| {
        a.block_number == b.block_number && a.tx_index == b.tx_index && a.tx_hash == b.tx_hash
    });
    if left > 0 {
        tracing::info!(
            left,
            "collections matic: legacy curation rows past the check's rows, left for a later attempt"
        );
    }
    let mut positions = positions.into_iter().peekable();
    while positions.peek().is_some() {
        if std::time::Instant::now() >= calls_end {
            break;
        }
        let rows: Vec<Legacy> = positions.by_ref().take(chunk.max(1)).flatten().collect();
        let rows = rows.as_slice();
        let verdicts = recheck_chunk(rpc, rows, calls_end, cap).await;
        match save_recheck_by(pool, rows, &verdicts, deadline, cap).await {
            Ok(saved) => *done += saved,
            Err(e) => {
                tracing::warn!(
                    error = %format!("{e:#}"),
                    rows = rows.len(),
                    "collections matic: saving a chunk of curation checks failed"
                );
                // Its due rows behind the others, if the share and their
                // locks allow; the next chunk runs either way.
                let due: Vec<(&Legacy, Option<Unsettled>)> = rows
                    .iter()
                    .filter(|r| !r.waiting)
                    .map(|r| (r, None))
                    .collect();
                let deferred = async {
                    let mut tx = bounded(pool, deadline, cap).await?;
                    let positions: Vec<(i64, i32)> = due
                        .iter()
                        .map(|(r, _)| (r.block_number, r.log_index))
                        .collect();
                    let free = lock_free(&mut tx, &positions).await?;
                    let due: Vec<(&Legacy, Option<Unsettled>)> = due
                        .iter()
                        .copied()
                        .filter(|(r, _)| free.contains(&(r.block_number, r.log_index)))
                        .collect();
                    defer_legacy(&mut tx, &due).await?;
                    tx.commit().await?;
                    anyhow::Ok(())
                };
                if let Err(e) = deferred.await {
                    tracing::warn!(
                        error = %format!("{e:#}"),
                        "collections matic: deferring a chunk of curation checks failed"
                    );
                }
            }
        }
    }
    Ok(())
}

/// A transaction whose statements end by `deadline` and whose lock waits
/// end by `lock_cap` too (`statement_timeout`, `lock_timeout`), as the
/// repair's do, so a row another writer holds costs one wait, and the
/// attempt goes on with the next chunk; an error once `deadline` has passed.
async fn bounded(
    pool: &PgPool,
    deadline: std::time::Instant,
    lock_cap: std::time::Duration,
) -> anyhow::Result<sqlx::Transaction<'static, sqlx::Postgres>> {
    let left = time_left(deadline);
    anyhow::ensure!(!left.is_zero(), "the gate's curation time has passed");
    let mut tx = pool.begin().await?;
    sqlx::query(
        "SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)",
    )
    .bind(format!("{}ms", left.min(lock_cap).as_millis().max(1)))
    .bind(format!("{}ms", left.as_millis().max(1)))
    .execute(&mut *tx)
    .await?;
    Ok(tx)
}

/// The rows at `positions` (block, log index) the transaction `conn` could
/// lock now (`FOR UPDATE SKIP LOCKED`): a row another writer holds is
/// skipped, never waited on, and left as it is for a later attempt.
async fn lock_free(
    conn: &mut PgConnection,
    positions: &[(i64, i32)],
) -> anyhow::Result<HashSet<(i64, i32)>> {
    let locked: Vec<(i64, i32)> = sqlx::query_as(
        "SELECT x.block_number, x.log_index FROM shop.collection_event_tx x \
         JOIN UNNEST($2::bigint[], $3::int[]) AS u(b, l) \
           ON x.network = $1 AND x.block_number = u.b AND x.log_index = u.l \
         FOR UPDATE OF x SKIP LOCKED",
    )
    .bind(ChainNet::Matic.db_name())
    .bind(positions.iter().map(|(b, _)| *b).collect::<Vec<_>>())
    .bind(positions.iter().map(|(_, l)| *l).collect::<Vec<_>>())
    .fetch_all(&mut *conn)
    .await?;
    Ok(locked.into_iter().collect())
}

/// Each of `rows`' verdicts, from one read per transaction position, the
/// requests ending by `calls_end`, each waiting `cap` at most.
async fn recheck_chunk(
    rpc: &Rpc<'_>,
    rows: &[Legacy],
    calls_end: std::time::Instant,
    cap: std::time::Duration,
) -> Vec<Verdict> {
    let positions: BTreeSet<(i64, i32)> =
        rows.iter().map(|r| (r.block_number, r.tx_index)).collect();
    let requests: Vec<(&str, Value)> = positions
        .iter()
        .map(|(block, index)| {
            (
                "eth_getTransactionByBlockNumberAndIndex",
                json!([format!("0x{block:x}"), format!("0x{index:x}")]),
            )
        })
        .collect();
    let replies = curation_envelopes(rpc, &requests, calls_end, cap).await;
    let answered: HashMap<(i64, i32), Reply> = positions.iter().copied().zip(replies).collect();
    rows.iter()
        .map(|r| match answered.get(&(r.block_number, r.tx_index)) {
            None | Some(Reply::Untried) => Verdict::Untried,
            Some(Reply::Failed) => Verdict::Defer,
            // No answer to read; it says nothing of the position either.
            Some(Reply::Malformed) => Verdict::Flip(Some(Unsettled::Malformed), false),
            Some(Reply::Answer(tx)) => match tx_answer(tx, &r.tx_hash) {
                TxAnswer::Own(Some(curations::Committee::NotCalled)) => Verdict::Keep,
                TxAnswer::Own(Some(curations::Committee::Curator(_))) => Verdict::Flip(None, false),
                TxAnswer::Own(Some(curations::Committee::Undecodable)) => {
                    Verdict::Flip(Some(Unsettled::Undecodable), false)
                }
                TxAnswer::Own(None) | TxAnswer::Unreadable => {
                    Verdict::Flip(Some(Unsettled::Malformed), false)
                }
                TxAnswer::Other => Verdict::Flip(Some(Unsettled::OtherTx), true),
                TxAnswer::Null => Verdict::Flip(Some(Unsettled::NoTx), true),
            },
        })
        .collect()
}

/// Whether a flip's reason makes it unclassifiable: its position gave no
/// well-formed answer for its own transaction.
pub(super) fn unclassifiable(reason: Option<&str>) -> bool {
    [Unsettled::Malformed, Unsettled::OtherTx, Unsettled::NoTx]
        .iter()
        .any(|why| reason == Some(why.name()))
}

/// [`save_recheck_by`] with five seconds to run, for a test.
#[cfg(test)]
async fn save_recheck(
    pool: &PgPool,
    rows: &[Legacy],
    verdicts: &[Verdict],
) -> anyhow::Result<Rechecked> {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    save_recheck_by(
        pool,
        rows,
        verdicts,
        deadline,
        std::time::Duration::from_secs(5),
    )
    .await
}

/// Saves a chunk's verdicts, the deferrals and the counts in one
/// transaction whose waits end by `deadline`. Each write requires its row
/// as it was read: still resolved NULL and unmarked, at the position and
/// with the hash read, and the version (`xmin`) the selection took. A row
/// that does not match is left as it is, written nothing for and counted
/// nowhere, and read again. What it did.
async fn save_recheck_by(
    pool: &PgPool,
    rows: &[Legacy],
    verdicts: &[Verdict],
    deadline: std::time::Instant,
    lock_cap: std::time::Duration,
) -> anyhow::Result<Rechecked> {
    let mut tx = bounded(pool, deadline, lock_cap).await?;
    let result = write_verdicts(&mut tx, rows, verdicts).await;
    finish_save(tx, result).await
}

async fn write_verdicts(
    conn: &mut PgConnection,
    rows: &[Legacy],
    verdicts: &[Verdict],
) -> anyhow::Result<Rechecked> {
    let net = ChainNet::Matic.db_name();
    let positions: Vec<(i64, i32)> = rows.iter().map(|r| (r.block_number, r.log_index)).collect();
    let free = lock_free(conn, &positions).await?;
    let held: Vec<(&Legacy, &Verdict)> = rows
        .iter()
        .zip(verdicts)
        .filter(|(r, _)| free.contains(&(r.block_number, r.log_index)))
        .collect();
    let kept: Vec<&Legacy> = held
        .iter()
        .copied()
        .filter_map(|(r, v)| (*v == Verdict::Keep).then_some(r))
        .collect();
    let flipped: Vec<(&Legacy, Option<Unsettled>, bool)> = held
        .iter()
        .copied()
        .filter_map(|(r, v)| match v {
            Verdict::Flip(why, forget) => Some((r, *why, *forget)),
            _ => None,
        })
        .collect();
    let deferred: Vec<(&Legacy, Option<Unsettled>)> = held
        .iter()
        .copied()
        // A row taken while its retry is ahead keeps its retry state.
        .filter_map(|(r, v)| {
            (*v == Verdict::Defer && !r.waiting).then_some((r, Some(Unsettled::Rpc)))
        })
        .collect();
    let mut done = Rechecked::default();
    if !kept.is_empty() {
        done.kept = sqlx::query(
            "UPDATE shop.collection_event_tx x SET strict = true, reason = NULL, retry_after = NULL \
             FROM UNNEST($2::bigint[], $3::int[], $4::text[], $5::int[], $6::text[]) AS u(b, l, h, t, v) \
             WHERE x.network = $1 AND x.block_number = u.b AND x.log_index = u.l \
               AND x.resolved AND x.curator IS NULL AND NOT x.strict \
               AND x.tx_hash = u.h AND x.tx_index = u.t AND x.xmin::text = u.v",
        )
        .bind(net)
        .bind(kept.iter().map(|r| r.block_number).collect::<Vec<_>>())
        .bind(kept.iter().map(|r| r.log_index).collect::<Vec<_>>())
        .bind(kept.iter().map(|r| r.tx_hash.as_str()).collect::<Vec<_>>())
        .bind(kept.iter().map(|r| r.tx_index).collect::<Vec<_>>())
        .bind(kept.iter().map(|r| r.version.as_str()).collect::<Vec<_>>())
        .execute(&mut *conn)
        .await?
        .rows_i64();
    }
    if !flipped.is_empty() {
        let returned: Vec<Option<String>> = sqlx::query_scalar(
            "UPDATE shop.collection_event_tx x SET resolved = false, curator = NULL, strict = false, \
                 reason = u.r, attempts = greatest(x.attempts, 1), \
                 retry_after = CASE WHEN u.r IN ('undecodable', 'malformed') \
                     THEN timezone('UTC', now()) + least(interval '30 seconds' * power(2, least(x.attempts, 20)), interval '6 hours') \
                 END, \
                 tx_index = CASE WHEN u.forget THEN NULL ELSE x.tx_index END \
             FROM UNNEST($2::bigint[], $3::int[], $4::text[], $5::int[], $6::text[], $7::text[], $8::bool[]) \
                  AS u(b, l, h, t, v, r, forget) \
             WHERE x.network = $1 AND x.block_number = u.b AND x.log_index = u.l \
               AND x.resolved AND x.curator IS NULL AND NOT x.strict \
               AND x.tx_hash = u.h AND x.tx_index = u.t AND x.xmin::text = u.v \
             RETURNING x.reason",
        )
        .bind(net)
        .bind(flipped.iter().map(|(r, ..)| r.block_number).collect::<Vec<_>>())
        .bind(flipped.iter().map(|(r, ..)| r.log_index).collect::<Vec<_>>())
        .bind(flipped.iter().map(|(r, ..)| r.tx_hash.as_str()).collect::<Vec<_>>())
        .bind(flipped.iter().map(|(r, ..)| r.tx_index).collect::<Vec<_>>())
        .bind(flipped.iter().map(|(r, ..)| r.version.as_str()).collect::<Vec<_>>())
        .bind(flipped.iter().map(|(_, why, _)| why.map(Unsettled::name)).collect::<Vec<_>>())
        .bind(flipped.iter().map(|(.., forget)| *forget).collect::<Vec<_>>())
        .fetch_all(&mut *conn)
        .await?;
        done.flipped = casts::len_i64(returned.len());
        done.unclassifiable = casts::len_i64(
            returned
                .iter()
                .filter(|r| unclassifiable(r.as_deref()))
                .count(),
        );
    }
    done.checked = done.kept + done.flipped;
    if done.checked > 0 {
        sqlx::query(
            "INSERT INTO shop.curation_recheck (network, checked, kept, flipped, unclassifiable) \
             VALUES ($1, $2, $3, $4, $5) \
             ON CONFLICT (network) DO UPDATE SET checked = shop.curation_recheck.checked + EXCLUDED.checked, \
                 kept = shop.curation_recheck.kept + EXCLUDED.kept, \
                 flipped = shop.curation_recheck.flipped + EXCLUDED.flipped, \
                 unclassifiable = shop.curation_recheck.unclassifiable + EXCLUDED.unclassifiable",
        )
        .bind(net)
        .bind(done.checked)
        .bind(done.kept)
        .bind(done.flipped)
        .bind(done.unclassifiable)
        .execute(&mut *conn)
        .await?;
    }
    if !deferred.is_empty() {
        done.deferred = defer_legacy(conn, &deferred).await?;
    }
    Ok(done)
}

/// Raises `attempts` of legacy rows still resolved NULL and unmarked, and
/// puts their next check off as [`defer_each`] does, with their `reason`
/// (`None` keeps the one they have). Fenced on the version read. How many.
async fn defer_legacy(
    conn: &mut PgConnection,
    rows: &[(&Legacy, Option<Unsettled>)],
) -> anyhow::Result<i64> {
    let deferred = sqlx::query(
        "UPDATE shop.collection_event_tx x SET attempts = x.attempts + 1, \
             retry_after = timezone('UTC', now()) + least(interval '30 seconds' * power(2, least(x.attempts, 20)), interval '6 hours'), \
             reason = coalesce(u.r, x.reason) \
         FROM UNNEST($2::bigint[], $3::int[], $4::text[], $5::text[], $6::text[]) AS u(b, l, h, v, r) \
         WHERE x.network = $1 AND x.block_number = u.b AND x.log_index = u.l \
           AND x.resolved AND x.curator IS NULL AND NOT x.strict \
           AND x.tx_hash = u.h AND x.xmin::text = u.v",
    )
    .bind(ChainNet::Matic.db_name())
    .bind(rows.iter().map(|(r, _)| r.block_number).collect::<Vec<_>>())
    .bind(rows.iter().map(|(r, _)| r.log_index).collect::<Vec<_>>())
    .bind(rows.iter().map(|(r, _)| r.tx_hash.as_str()).collect::<Vec<_>>())
    .bind(rows.iter().map(|(r, _)| r.version.as_str()).collect::<Vec<_>>())
    .bind(rows.iter().map(|(_, why)| why.map(Unsettled::name)).collect::<Vec<_>>())
    .execute(&mut *conn)
    .await?
    .rows_i64();
    Ok(deferred)
}

/// The curation rows' settlement for `/v1/indexes`, read on `conn`: the rows
/// whose last read settled nothing, by `reason` (each of [`Unsettled::ALL`],
/// 0 included), and the re-check's cumulative counts. With a `deadline`, each
/// statement ends by it, server side.
pub(super) async fn curation_settlement(
    conn: &mut PgConnection,
    deadline: Option<std::time::Instant>,
) -> sqlx::Result<Value> {
    if let Some(deadline) = deadline {
        super::curation_attestation::bound(&mut *conn, deadline).await?;
    }
    let by: Vec<(String, i64)> = sqlx::query_as(
        "SELECT reason, count(*) FROM shop.collection_event_tx \
         WHERE network = 'matic' AND reason IS NOT NULL \
           AND (NOT resolved OR (curator IS NULL AND NOT strict)) GROUP BY reason",
    )
    .fetch_all(&mut *conn)
    .await?;
    let reasons: serde_json::Map<String, Value> = Unsettled::ALL
        .iter()
        .map(|why| {
            let n = by
                .iter()
                .find(|(r, _)| r == why.name())
                .map_or(0, |(_, n)| *n);
            (why.name().to_string(), json!(n))
        })
        .collect();
    if let Some(deadline) = deadline {
        super::curation_attestation::bound(&mut *conn, deadline).await?;
    }
    let recheck: Option<(i64, i64, i64, i64)> = sqlx::query_as(
        "SELECT checked, kept, flipped, unclassifiable FROM shop.curation_recheck WHERE network = 'matic'",
    )
    .fetch_optional(&mut *conn)
    .await?;
    let (checked, kept, flipped, unclassifiable) = recheck.unwrap_or_default();
    Ok(json!({
        "reasons": reasons,
        "recheck": {
            "checked": checked, "kept": kept, "flipped": flipped, "unclassifiable": unclassifiable,
        },
    }))
}

#[cfg(test)]
mod factory_slot_tests;

#[cfg(test)]
pub(super) mod tests {
    #![allow(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        clippy::cast_possible_wrap,
        clippy::cast_precision_loss,
        reason = "test fixtures use small literal values"
    )]

    use super::*;
    use alloy_primitives::LogData;
    use std::sync::Arc;

    use crate::chain_index::logs::{LogSource, Read, Window};
    use crate::chain_index::rpc::{BlockHeader, RpcError};

    const V3: &str = "0x3195e88ae10704b359764cb38e429d24f1c2f781";
    /// The collection the fixture follows from its creation (block 97,707,994).
    pub(in crate::market) const CREATED: &str = "0x5f255679f7192bae8440746311757c4a5f752107";
    /// An older collection the fixture holds a manager grant and a rescue of.
    pub(in crate::market) const OLDER: &str = "0xa968767179877418fe9313a54a3abe4d1ee24f0f";
    const CREATOR: &str = "0x23be90335e79d3245615985d91f69814f98a0fab";

    /// Real Polygon logs: the factory's ProxyCreated of `CREATED` and every
    /// log both collections emitted from then to block 97,895,000, the
    /// collection topics and others (Transfer, BaseURI, meta-transactions).
    fn fixture() -> Vec<RpcLog> {
        serde_json::from_str(include_str!(concat!(
            env!("DCL_ONE_ROOT"),
            "/services/catalyst/tests/fixtures/shop/collections-polygon-logs.json"
        )))
        .unwrap()
    }

    fn at(logs: &[RpcLog], block: i64, index: i64) -> &RpcLog {
        logs.iter()
            .find(|l| chain_walk::log_position(l) == (block, index))
            .unwrap()
    }

    fn rpc_log(address: &str, data: LogData, block: u64, index: u64) -> RpcLog {
        RpcLog {
            address: address.into(),
            topics: data.topics().iter().map(|t| format!("{t:#x}")).collect(),
            data: format!("0x{}", hex::encode(&data.data)),
            block_number: format!("0x{block:x}"),
            log_index: format!("0x{index:x}"),
            block_timestamp: None,
            block_hash: None,
            transaction_hash: None,
        }
    }

    #[test]
    fn topics_are_the_contracts_event_signatures() {
        let expect = [
            (
                Factory::ProxyCreated::SIGNATURE_HASH,
                "0xcfaab0d6675a72a93c114f48dd85add1076be0c88545968759ef034da7ad146f",
            ),
            (
                Collection::AddItem::SIGNATURE_HASH,
                "0x1464db75caec2c4f1b56b5246ef01a229ff5edc3b0fcf9b2953fec53b3987d8f",
            ),
            (
                Collection::RescueItem::SIGNATURE_HASH,
                "0x87a972ab2db2d47a0bbefe72cefc4fe5a38b1b9d2bc4b9f366b59fdb6dbd9581",
            ),
            (
                Collection::UpdateItemData::SIGNATURE_HASH,
                "0xc3835f7dd5063bbc8fdc7077944498159008d73d30bf55fe6513e683c8c38209",
            ),
            (
                Collection::Issue::SIGNATURE_HASH,
                super::super::sales_index::TOPIC_ISSUE,
            ),
            (
                Collection::SetGlobalMinter::SIGNATURE_HASH,
                "0x27defe4b442489e757345f4f743096c5db8d2399e1474bb9653118cdf5313869",
            ),
            (
                Collection::SetGlobalManager::SIGNATURE_HASH,
                "0x68bb2af98a57ecc88afb707f2d75e1e253c3e30191071548355731e21322a432",
            ),
            (
                Collection::SetItemMinter::SIGNATURE_HASH,
                "0x45a634291439a8ec187e2b70279696615889c34c17c3a1208a7f85544e13b565",
            ),
            (
                Collection::SetItemManager::SIGNATURE_HASH,
                "0x1271b13cf757efd2a177fe5f26c2111b69ce904f1d0e3372832dc4e4773298cc",
            ),
            (
                Collection::SetApproved::SIGNATURE_HASH,
                "0x9ea3c7bd2b8ff87a3768286a529f5932ca385584c8ddf42eea8eade2ac1fb121",
            ),
            (
                Collection::SetEditable::SIGNATURE_HASH,
                "0xc8ca126810b77bfdcb10ae82ef3bc72619d404f9e3c4bf2057f03f057dcf230a",
            ),
            (
                Collection::Complete::SIGNATURE_HASH,
                "0x01b7dcb42d49142a99e4c98da755263c600213a33b780986779405b9823501d3",
            ),
            (
                Collection::CreatorshipTransferred::SIGNATURE_HASH,
                "0xf25c6226b06a6bf4b2c2391bb66962bb4290c323cf8b5814efb185aba3f42d5f",
            ),
            (
                Collection::OwnershipTransferred::SIGNATURE_HASH,
                "0x8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e0",
            ),
        ];
        for (topic, hex) in expect {
            assert_eq!(format!("{topic:#x}"), hex);
        }
        assert_eq!(
            COLLECTION_TOPICS.len(),
            expect.len() - 1,
            "every collection topic is walked"
        );
    }

    #[test]
    fn factories_match_the_pinned_address_book() {
        let pinned: Value = serde_json::from_str(include_str!("../evm/addresses.json")).unwrap();
        let book = |name: &str| pinned["matic"][name].as_str().unwrap().to_lowercase();
        assert_eq!(
            FACTORIES.map(|(f, _)| f.to_string()),
            [book("CollectionFactory"), book("CollectionFactoryV3")]
        );
    }

    /// The real creation transaction and the collection's later logs decode
    /// to the rows the projection needs; the logs of other topics are not rows.
    #[test]
    fn real_polygon_logs_decode_to_rows() {
        let logs = fixture();
        let row = |block, index| {
            decode_log(POLYGON, at(&logs, block, index), 7)
                .unwrap()
                .unwrap()
        };
        let created = row(97_707_994, 30);
        assert_eq!(
            (
                created.kind,
                created.contract_address.as_str(),
                created.account.as_deref()
            ),
            (KIND_PROXY_CREATED, CREATED, Some(V3))
        );
        assert_eq!(
            (created.block_number, created.log_index, created.block_time),
            (97_707_994, 30, 7)
        );
        let init_owner = row(97_707_994, 31);
        assert_eq!(
            (
                init_owner.kind,
                init_owner.previous_account.as_deref(),
                init_owner.account.as_deref()
            ),
            (
                KIND_OWNERSHIP_TRANSFERRED,
                Some("0x0000000000000000000000000000000000000000"),
                Some(V3)
            )
        );
        let handed = row(97_707_994, 36);
        assert_eq!(
            (
                handed.previous_account.as_deref(),
                handed.account.as_deref()
            ),
            (Some(V3), Some("0xbf6755a83c0dcdbb2933a96ea778e00b717d7004"))
        );
        let helmet = row(97_707_994, 33);
        assert_eq!(helmet.kind, KIND_ADD_ITEM);
        assert_eq!(helmet.contract_address, CREATED);
        assert_eq!(helmet.item_id.as_deref(), Some("0"));
        assert_eq!(helmet.rarity.as_deref(), Some("epic"));
        assert_eq!(helmet.max_supply.as_deref(), Some("1000"));
        assert_eq!(
            helmet.amount.as_deref(),
            Some(U256::MAX.to_string().as_str()),
            "the builder's not-for-sale price"
        );
        assert_eq!(helmet.beneficiary.as_deref(), Some(CREATOR));
        assert_eq!(
            helmet.metadata.as_deref(),
            Some(
                "1:w:Vintage Leather Helmet:Vintage racing leather with stitched detail and warm nickel.:helmet:BaseMale,BaseFemale"
            )
        );
        assert_eq!(helmet.content_hash.as_deref(), Some(""));
        assert_eq!(row(97_707_994, 34).rarity.as_deref(), Some("legendary"));
        assert_eq!(row(97_707_994, 35).kind, KIND_COMPLETE);
        let rescue = row(97_732_792, 9);
        assert_eq!(
            (rescue.kind, rescue.item_id.as_deref()),
            (KIND_RESCUE_ITEM, Some("0"))
        );
        assert_eq!(
            rescue.content_hash.as_deref(),
            Some("bafkreihkpym6g2ykw4ah7nu4435jubdtaxpjrrvcn4jre3dfxqd5k634em")
        );
        assert_eq!(rescue.metadata, helmet.metadata);
        let approved = row(97_732_808, 165);
        assert_eq!(
            (approved.kind, approved.flag),
            (KIND_SET_APPROVED, Some(true))
        );
        let mint = row(97_751_770, 85);
        assert_eq!(
            (
                mint.kind,
                mint.item_id.as_deref(),
                mint.amount.as_deref(),
                mint.account.as_deref()
            ),
            (KIND_ISSUE, Some("0"), Some("1"), Some(CREATOR))
        );
        let minter = row(97_754_539, 3);
        assert_eq!(
            (minter.kind, minter.account.as_deref(), minter.flag),
            (
                KIND_SET_GLOBAL_MINTER,
                Some("0xc36f78a5a475576edaf6c9010ddb5c968fb0a0de"),
                Some(true)
            )
        );
        let manager = row(97_012_160, 65);
        assert_eq!(
            (
                manager.kind,
                manager.contract_address.as_str(),
                manager.account.as_deref(),
                manager.flag
            ),
            (
                KIND_SET_GLOBAL_MANAGER,
                OLDER,
                Some("0xe44ecce4e86c2263a093415da2bbdcecb1a4a1c6"),
                Some(true)
            )
        );
        // Transfer (the nft index's), BaseURI and the meta-transaction log.
        for (block, index) in [(97_751_770, 84), (97_707_994, 32), (97_751_770, 83)] {
            assert_eq!(
                decode_log(POLYGON, at(&logs, block, index), 7).unwrap(),
                None
            );
        }
        let rows = logs
            .iter()
            .filter_map(|l| decode_log(POLYGON, l, 7).unwrap())
            .count();
        assert_eq!(rows, 19);
    }

    /// The kinds the fixture lacks, from logs encoded with the contracts' ABI.
    #[test]
    fn every_other_kind_decodes_from_the_contract_abi() {
        let c = Address::repeat_byte(0xc1);
        let who = Address::repeat_byte(0xab);
        let decode = |data: LogData| {
            decode_log(POLYGON, &rpc_log(&address(c), data, 9, 2), 1)
                .unwrap()
                .unwrap()
        };
        let update = decode(
            Collection::UpdateItemData {
                _itemId: U256::from(4),
                _price: U256::from(5_000u64),
                _beneficiary: who,
                _metadata: "1:e:Wave:hi:greetings:BaseMale:1:so".into(),
            }
            .encode_log_data(),
        );
        assert_eq!(
            (
                update.kind,
                update.item_id.as_deref(),
                update.amount.as_deref(),
                update.beneficiary.as_deref()
            ),
            (
                KIND_UPDATE_ITEM_DATA,
                Some("4"),
                Some("5000"),
                Some(address(who).as_str())
            )
        );
        assert_eq!(
            update.metadata.as_deref(),
            Some("1:e:Wave:hi:greetings:BaseMale:1:so")
        );
        let item_minter = decode(
            Collection::SetItemMinter {
                _itemId: U256::from(3),
                _minter: who,
                _value: U256::MAX,
            }
            .encode_log_data(),
        );
        assert_eq!(
            (
                item_minter.kind,
                item_minter.item_id.as_deref(),
                item_minter.account.as_deref()
            ),
            (KIND_SET_ITEM_MINTER, Some("3"), Some(address(who).as_str()))
        );
        assert_eq!(item_minter.amount, Some(U256::MAX.to_string()));
        let item_manager = decode(
            Collection::SetItemManager {
                _itemId: U256::from(3),
                _manager: who,
                _value: false,
            }
            .encode_log_data(),
        );
        assert_eq!(
            (item_manager.kind, item_manager.flag),
            (KIND_SET_ITEM_MANAGER, Some(false))
        );
        let editable = decode(
            Collection::SetEditable {
                _previousValue: true,
                _newValue: false,
            }
            .encode_log_data(),
        );
        assert_eq!(
            (editable.kind, editable.flag),
            (KIND_SET_EDITABLE, Some(false))
        );
        let creator = decode(
            Collection::CreatorshipTransferred {
                _previousCreator: Address::repeat_byte(0xcc),
                _newCreator: who,
            }
            .encode_log_data(),
        );
        assert_eq!(
            (
                creator.kind,
                creator.previous_account.as_deref(),
                creator.account.as_deref()
            ),
            (
                KIND_CREATORSHIP_TRANSFERRED,
                Some(address(Address::repeat_byte(0xcc)).as_str()),
                Some(address(who).as_str())
            )
        );
        assert_eq!(creator.contract_address, address(c));
    }

    /// Bytes `text` cannot hold are dropped, invalid UTF-8 is replaced; a
    /// ProxyCreated from another contract and a payload that does not decode
    /// fail instead of being skipped.
    #[test]
    fn odd_payloads_are_stored_or_refused_never_skipped() {
        let c = address(Address::repeat_byte(0xc1));
        let item = Collection::Item {
            rarity: "ep\0ic".into(),
            maxSupply: U256::from(10),
            totalSupply: U256::ZERO,
            price: U256::from(1),
            beneficiary: Address::repeat_byte(0xbe),
            metadata: "1:w:A\0B:d:hat:BaseMale".into(),
            contentHash: String::new(),
        };
        let added = decode_log(
            POLYGON,
            &rpc_log(
                &c,
                Collection::AddItem {
                    _itemId: U256::from(1),
                    _item: item,
                }
                .encode_log_data(),
                9,
                0,
            ),
            1,
        )
        .unwrap()
        .unwrap();
        assert_eq!(added.rarity.as_deref(), Some("epic"));
        assert_eq!(added.metadata.as_deref(), Some("1:w:AB:d:hat:BaseMale"));
        let mut bad_utf8 = rpc_log(
            &c,
            Collection::RescueItem {
                _itemId: U256::from(1),
                _contentHash: "h".into(),
                _metadata: "xyz".into(),
            }
            .encode_log_data(),
            9,
            1,
        );
        // The metadata's three bytes are the last word's first three.
        let at = bad_utf8.data.len() - 64;
        bad_utf8.data.replace_range(at..at + 2, "ff");
        let rescue = decode_log(POLYGON, &bad_utf8, 1).unwrap().unwrap();
        assert_eq!(rescue.metadata.as_deref(), Some("\u{fffd}yz"));

        let foreign = rpc_log(
            &c,
            Factory::ProxyCreated {
                _address: Address::repeat_byte(0x11),
                _salt: B256::ZERO,
            }
            .encode_log_data(),
            9,
            2,
        );
        assert!(
            decode_log(POLYGON, &foreign, 1)
                .unwrap_err()
                .to_string()
                .contains("not a collection factory")
        );
        let mut short = rpc_log(
            &c,
            Collection::SetApproved {
                _previousValue: false,
                _newValue: true,
            }
            .encode_log_data(),
            9,
            3,
        );
        short.data.truncate(66);
        assert!(decode_log(POLYGON, &short, 1).is_err());
    }

    #[test]
    fn the_filter_takes_each_factory_and_its_collections_from_its_deployment() {
        let known = vec![
            (
                "0x00000000000000000000000000000000000000a2".to_string(),
                Some(FACTORIES[0].0.to_string()),
            ),
            (
                "0x00000000000000000000000000000000000000a3".to_string(),
                Some(FACTORIES[1].0.to_string()),
            ),
            (
                "0x00000000000000000000000000000000000000aa".to_string(),
                None,
            ),
        ];
        let (groups, filter) = groups_for(POLYGON, FACTORIES[1].1 - 1, &known);
        assert_eq!(groups[0].addresses, vec![FACTORIES[0].0.to_string()]);
        assert_eq!(
            groups[1].addresses,
            vec![
                "0x00000000000000000000000000000000000000a2",
                "0x00000000000000000000000000000000000000aa"
            ]
        );
        assert_eq!(filter.len(), 2);
        let (groups, filter) = groups_for(POLYGON, FACTORIES[1].1, &known);
        assert_eq!(groups[0].addresses.len(), 2);
        assert_eq!(groups[1].addresses.len(), 3);
        assert!(filter.contains("0x00000000000000000000000000000000000000a3"));
        assert_eq!(
            groups[1].topics[0].as_array().unwrap().len(),
            COLLECTION_TOPICS.len()
        );
        let (groups, _) = groups_for(POLYGON, FACTORIES[0].1, &[]);
        assert_eq!(groups.len(), 1, "no collection yet, no empty group");
    }

    #[test]
    fn a_seed_needs_all_five_answers() {
        let answers: [Answer; 5] = [
            Ok(Some("World Track Memorabilia".to_string().abi_encode())),
            Ok(Some("DCL-WRLDTRCKMMRBL".to_string().abi_encode())),
            Ok(Some(CREATOR.parse::<Address>().unwrap().abi_encode())),
            Ok(Some(true.abi_encode())),
            Ok(Some(false.abi_encode())),
        ];
        let seed = seed_of(CREATED, &answers, 97_800_000).unwrap();
        assert_eq!(
            seed,
            Seed {
                contract_address: CREATED.into(),
                name: "World Track Memorabilia".into(),
                symbol: "DCL-WRLDTRCKMMRBL".into(),
                creator: CREATOR.into(),
                is_approved: true,
                is_editable: false,
                read_block: 97_800_000,
            }
        );
        let mut missing = answers.clone();
        missing[2] = Ok(None);
        assert_eq!(seed_of(CREATED, &missing, 1), None);
        let mut refused = answers.clone();
        refused[4] = Err(-32005);
        assert_eq!(seed_of(CREATED, &refused, 1), None);
        assert_eq!(seed_of(CREATED, &answers[..4], 1), None);
    }

    /// A chain that answers `logs` by the groups' addresses and first
    /// topics, with one hash per block and a finalized block.
    struct Chain {
        logs: Vec<RpcLog>,
        finalized: u64,
    }

    fn header(number: u64) -> BlockHeader {
        BlockHeader {
            number,
            hash: format!("0x{number:064x}"),
            timestamp: 1_600_000_000 + 2 * number as i64,
        }
    }

    #[async_trait::async_trait]
    impl LogSource for Chain {
        async fn chain_id(&self) -> Result<Read<u64>, RpcError> {
            Ok(Read {
                value: 137,
                requests: 1,
            })
        }
        async fn head(&self) -> Result<Read<u64>, RpcError> {
            Ok(Read {
                value: self.finalized + 64,
                requests: 1,
            })
        }
        async fn finalized(&self) -> Result<Read<BlockHeader>, RpcError> {
            Ok(Read {
                value: header(self.finalized),
                requests: 1,
            })
        }
        async fn header(&self, number: u64) -> Result<Read<BlockHeader>, RpcError> {
            Ok(Read {
                value: header(number),
                requests: 1,
            })
        }
        async fn window(
            &self,
            from: u64,
            to: u64,
            groups: &[LogGroup],
            _chunk: &mut usize,
        ) -> Result<Window, RpcError> {
            let takes = |l: &RpcLog| {
                groups.iter().any(|g| {
                    g.addresses
                        .iter()
                        .any(|a| a.eq_ignore_ascii_case(&l.address))
                        && g.topics[0]
                            .as_array()
                            .unwrap()
                            .iter()
                            .any(|t| t.as_str().unwrap().eq_ignore_ascii_case(&l.topics[0]))
                })
            };
            let mut logs: Vec<RpcLog> = self
                .logs
                .iter()
                .filter(|l| {
                    let b = chain_walk::log_position(l).0 as u64;
                    (from..=to).contains(&b) && takes(l)
                })
                .cloned()
                .collect();
            logs.sort_by_key(chain_walk::log_position);
            Ok(Window {
                logs,
                reached: to,
                requests: groups.len(),
                charge: groups.len(),
                portal_sends: 0,
                shortening: Default::default(),
            })
        }
        async fn block_times(&self, logs: &[RpcLog]) -> Result<Read<HashMap<i64, i64>>, RpcError> {
            let value = logs
                .iter()
                .map(|l| {
                    let b = chain_walk::log_position(l).0;
                    (b, header(b as u64).timestamp)
                })
                .collect();
            Ok(Read { value, requests: 1 })
        }
    }

    fn walk_settings() -> chain_walk::IndexSettings {
        chain_walk::IndexSettings {
            collections_enabled: true,
            start_block_matic: Some(97_012_000),
            requests_per_pass: 1_000,
            ..Default::default()
        }
    }

    async fn hint(pool: &PgPool, idx: i32, address: &str) {
        sqlx::query("INSERT INTO shop.collection_hint (network, factory, idx, address, finalized) VALUES ('matic', $1, $2, $3, true)")
            .bind(V3)
            .bind(idx)
            .bind(address)
            .execute(pool)
            .await
            .unwrap();
    }

    async fn kinds(pool: &PgPool) -> Vec<(String, i64)> {
        sqlx::query_as(
            "SELECT kind, count(*) FROM shop.collection_event WHERE network = 'matic' GROUP BY kind ORDER BY kind",
        )
        .fetch_all(pool)
        .await
        .unwrap()
    }

    /// The walk over the real logs keeps every walked topic of the hinted
    /// collections, nothing else, and a rewind drops what lies past it.
    #[tokio::test]
    async fn the_walk_keeps_the_hinted_collections_log() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        hint(&pool, 0, OLDER).await;
        hint(&pool, 1, CREATED).await;
        let chain = Chain {
            logs: fixture(),
            finalized: 97_895_000,
        };
        let settings = walk_settings();
        let ix = CollectionsIndex::new();
        let owner = chain_walk::test_owner(&pool, &ix, &settings).await;
        let out = chain_walk::run_pass(&pool, &chain, &ix, &settings, &owner, None, &|_| {})
            .await
            .unwrap();
        assert_eq!(out.indexed_to, 97_895_000);
        assert_eq!(
            kinds(&pool).await,
            [
                ("add_item", 2),
                ("complete", 1),
                ("issue", 5),
                ("ownership_transferred", 2),
                ("proxy_created", 1),
                ("rescue_item", 4),
                ("set_approved", 1),
                ("set_global_manager", 1),
                ("set_global_minter", 2),
            ]
            .map(|(k, n)| (k.to_string(), n))
        );
        let (contract, item, amount, max): (String, String, String, String) = sqlx::query_as(
            "SELECT contract_address, item_id::text, amount::text, max_supply::text FROM shop.collection_event \
             WHERE network = 'matic' AND block_number = 97707994 AND log_index = 34",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(
            (contract.as_str(), item.as_str(), max.as_str()),
            (CREATED, "1", "100")
        );
        assert_eq!(amount, U256::MAX.to_string());
        let time: i64 = sqlx::query_scalar(
            "SELECT block_time FROM shop.collection_event WHERE network = 'matic' AND kind = 'proxy_created'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(time, header(97_707_994).timestamp);

        let mut tx = pool.begin().await.unwrap();
        ix.rewind(&mut tx, 97_750_000).await.unwrap();
        tx.commit().await.unwrap();
        let left: i64 = sqlx::query_scalar("SELECT count(*) FROM shop.collection_event")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(
            left, 11,
            "the older collection's two rows and the nine of the creation up to its approval"
        );
    }

    /// The Amoy walk reads Amoy's own factory, from the block its history
    /// starts at, and binds its cursor to Amoy's chain: a full history on
    /// 80002. The mainnet walk refuses that factory's creations.
    #[tokio::test]
    async fn the_amoy_walk_binds_a_full_history_to_amoys_chain() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let factory = AMOY.contracts[0].0;
        let from = AMOY.start_block();
        let created = "0x00000000000000000000000000000000000000c1";
        sqlx::query("INSERT INTO shop.collection_hint (network, factory, idx, address, finalized) VALUES ('matic', $1, 0, $2, true)")
            .bind(factory)
            .bind(created)
            .execute(&pool)
            .await
            .unwrap();
        let proxy = rpc_log(
            factory,
            Factory::ProxyCreated {
                _address: created.parse().unwrap(),
                _salt: B256::ZERO,
            }
            .encode_log_data(),
            from + 10,
            0,
        );
        let chain = Chain {
            logs: vec![
                proxy.clone(),
                rpc_log(
                    created,
                    Collection::SetApproved {
                        _previousValue: false,
                        _newValue: true,
                    }
                    .encode_log_data(),
                    from + 11,
                    0,
                ),
            ],
            finalized: from + 20,
        };
        let settings = chain_walk::IndexSettings {
            collections_enabled: true,
            requests_per_pass: 1_000,
            ..Default::default()
        };
        let ix = CollectionsIndex::on(AMOY, true);
        let owner = chain_walk::test_owner(&pool, &ix, &settings).await;
        chain_walk::run_pass(&pool, &chain, &ix, &settings, &owner, None, &|_| {})
            .await
            .unwrap();
        let cursor = chain_walk::cursor(&pool, INDEXER_COLLECTIONS, ChainNet::Matic)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            (cursor.chain_id, cursor.full_history, cursor.start_block),
            (Some(AMOY.chain), true, from as i64)
        );
        assert_eq!(
            kinds(&pool).await,
            [("proxy_created", 1), ("set_approved", 1)].map(|(k, n)| (k.to_string(), n))
        );
        assert!(
            decode_log(POLYGON, &proxy, 1).is_err(),
            "the mainnet walk takes no creation from Amoy's factory"
        );
    }

    /// A window that walks a ProxyCreated its filter did not take commits
    /// nothing; once the factory list has it, the walk takes the creation
    /// and the collection's own logs from that window on.
    #[tokio::test]
    async fn a_collection_missing_from_the_hints_fails_its_window() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        hint(&pool, 0, OLDER).await;
        let chain = Chain {
            logs: fixture(),
            finalized: 97_895_000,
        };
        let settings = walk_settings();
        let ix = CollectionsIndex::new();
        let owner = chain_walk::test_owner(&pool, &ix, &settings).await;
        let err = chain_walk::run_pass(&pool, &chain, &ix, &settings, &owner, None, &|_| {})
            .await
            .unwrap_err();
        assert!(format!("{err:#}").contains(CREATED), "{err:#}");
        let cursor = chain_walk::cursor(&pool, INDEXER_COLLECTIONS, ChainNet::Matic)
            .await
            .unwrap()
            .unwrap();
        assert!(
            cursor.last_block < 97_707_994,
            "the window holding the creation was not committed"
        );
        assert_eq!(
            kinds(&pool).await,
            [("rescue_item", 1), ("set_global_manager", 1)].map(|(k, n)| (k.to_string(), n))
        );

        hint(&pool, 1, CREATED).await;
        chain_walk::run_pass(&pool, &chain, &ix, &settings, &owner, None, &|_| {})
            .await
            .unwrap();
        let created: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM shop.collection_event WHERE contract_address = $1",
        )
        .bind(CREATED)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(created, 17);
    }

    /// A pass alone after a successful one takes the hints the gate added
    /// since: the index reads them again at the start of every pass.
    #[tokio::test]
    async fn a_pass_alone_takes_the_hints_added_since_the_last() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        hint(&pool, 0, OLDER).await;
        let settings = walk_settings();
        let ix = CollectionsIndex::new();
        let owner = chain_walk::test_owner(&pool, &ix, &settings).await;
        let early = Chain {
            logs: fixture(),
            finalized: 97_700_000,
        };
        chain_walk::run_pass(&pool, &early, &ix, &settings, &owner, None, &|_| {})
            .await
            .unwrap();
        hint(&pool, 1, CREATED).await;
        let later = Chain {
            logs: fixture(),
            finalized: 97_895_000,
        };
        chain_walk::run_pass(&pool, &later, &ix, &settings, &owner, None, &|_| {})
            .await
            .unwrap();
        let created: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM shop.collection_event WHERE contract_address = $1",
        )
        .bind(CREATED)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(created, 17);
    }

    /// An operator's rebuild undoes the gate's reads in flight: a token
    /// taken after the job claimed the walk again, before the rebuild's
    /// cleanup, writes nothing after it; one taken after it writes.
    #[tokio::test]
    async fn a_rebuild_refuses_creation_reads_taken_before_it() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        hint(&pool, 0, OLDER).await;
        hint(&pool, 1, CREATED).await;
        let settings = walk_settings();
        let ix = CollectionsIndex::new();
        let chain = Chain {
            logs: fixture(),
            finalized: 97_895_000,
        };
        let owner = chain_walk::test_owner(&pool, &ix, &settings).await;
        chain_walk::run_pass(&pool, &chain, &ix, &settings, &owner, None, &|_| {})
            .await
            .unwrap();
        // The operator's rebuild request, as DATABASE.md gives it.
        sqlx::query(
            "UPDATE shop.chain_cursor SET rebuild_requested_at = timezone('UTC', now()), \
                    folded_block = NULL, folded_at = NULL, owner_generation = owner_generation + 1 \
             WHERE indexer = 'collections' AND network = 'matic'",
        )
        .execute(&pool)
        .await
        .unwrap();
        // A walk that rewound before: its epoch row exists already.
        sqlx::query("INSERT INTO shop.collection_walk (network, epoch) VALUES ('matic', 5)")
            .execute(&pool)
            .await
            .unwrap();
        let owner = chain_walk::test_owner(&pool, &ix, &settings).await;
        let in_flight = reads_token(&pool, ChainNet::Matic).await.unwrap();
        chain_walk::run_pass(&pool, &chain, &ix, &settings, &owner, None, &|_| {})
            .await
            .unwrap();
        let left: i64 = sqlx::query_scalar("SELECT count(*) FROM shop.collection_event")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(left, 0, "the rebuild ran");
        let read = Seed {
            contract_address: CREATED.into(),
            name: "n".into(),
            symbol: "s".into(),
            creator: CREATOR.into(),
            is_approved: true,
            is_editable: true,
            read_block: 97_800_000,
        };
        assert_eq!(
            write_seeds(
                &pool,
                ChainNet::Matic,
                std::slice::from_ref(&read),
                &header(97_800_000).hash,
                in_flight
            )
            .await
            .unwrap(),
            0
        );
        let now = reads_token(&pool, ChainNet::Matic).await.unwrap();
        assert_eq!(
            write_seeds(
                &pool,
                ChainNet::Matic,
                &[read],
                &header(97_800_000).hash,
                now
            )
            .await
            .unwrap(),
            1
        );
    }

    /// A rewind makes the factory list rows read past it provisional: a
    /// branch that puts another collection at an index read final before
    /// gets its own read, and the window that creates that collection
    /// commits.
    #[tokio::test]
    async fn a_replacement_branch_gets_its_own_factory_list_reads() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        for (idx, address, read_block) in [(0, OLDER, 97_000_000i64), (1, CREATED, 97_750_000)] {
            sqlx::query(
                "INSERT INTO shop.collection_hint (network, factory, idx, address, finalized, read_block) \
                 VALUES ('matic', $1, $2, $3, true, $4)",
            )
            .bind(V3)
            .bind(idx)
            .bind(address)
            .bind(read_block)
            .execute(&pool)
            .await
            .unwrap();
        }
        let settings = walk_settings();
        let ix = CollectionsIndex::new();
        let owner = chain_walk::test_owner(&pool, &ix, &settings).await;
        let chain = Chain {
            logs: fixture(),
            finalized: 97_895_000,
        };
        chain_walk::run_pass(&pool, &chain, &ix, &settings, &owner, None, &|_| {})
            .await
            .unwrap();

        // A reorg to 97,700,000: the branch past it creates `replacement`
        // where CREATED was, at the same list index.
        let replacement = "0x00000000000000000000000000000000000000b7";
        let to = 97_700_000i64;
        let cur = chain_walk::cursor(&pool, INDEXER_COLLECTIONS, ChainNet::Matic)
            .await
            .unwrap()
            .unwrap();
        let at = header(to as u64);
        let mut tx = pool.begin().await.unwrap();
        ChainIndex::rewind(&ix, &mut tx, to).await.unwrap();
        chain_walk::rewind(
            &mut tx,
            INDEXER_COLLECTIONS,
            ChainNet::Matic,
            (cur.last_block, cur.last_block_hash.as_deref()),
            to,
            Some((at.hash.as_str(), at.timestamp)),
        )
        .await
        .unwrap();
        owner.check(&mut tx).await.unwrap();
        tx.commit().await.unwrap();
        let finals: Vec<(String, bool)> =
            sqlx::query_as("SELECT address, finalized FROM shop.collection_hint ORDER BY idx")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(
            finals,
            vec![(OLDER.into(), true), (CREATED.into(), false)],
            "only the row read past the rewind is read again"
        );

        let size = Factory::collectionsSizeCall {}.abi_encode();
        let mut calls = HashMap::new();
        for block in ["0x64", "latest"] {
            calls.insert(
                call_key(FACTORIES[0].0, size.clone(), block),
                word(U256::ZERO),
            );
            calls.insert(call_key(V3, size.clone(), block), word(U256::from(2)));
        }
        calls.insert(call_key(V3, nth(1), "0x64"), addr(replacement));
        let url = fake_rpc(
            Arc::new(std::sync::Mutex::new(calls)),
            Batches::Upto(100),
            Arc::default(),
        )
        .await;
        let http = crate::http::Outbound::for_tests();
        let refreshed = refresh_hints(POLYGON, &pool, &Rpc::at(&http, &url), &final_at(100))
            .await
            .unwrap();
        assert_eq!((refreshed.added, refreshed.remaining), (1, 0));

        let branch = Chain {
            logs: replaced(replacement),
            finalized: 97_895_000,
        };
        chain_walk::run_pass(&pool, &branch, &ix, &settings, &owner, None, &|_| {})
            .await
            .unwrap();
        assert_eq!(
            created_rows(&pool, replacement).await,
            vec![(replacement.to_string(), 17)]
        );
    }

    /// The fixture's logs on a branch that creates `replacement` where
    /// CREATED was: same blocks, same list index.
    fn replaced(replacement: &str) -> Vec<RpcLog> {
        let created_topic = format!("0x{:0>64}", &CREATED[2..]);
        let replacement_topic = format!("0x{:0>64}", &replacement[2..]);
        fixture()
            .into_iter()
            .map(|mut l| {
                if l.address.eq_ignore_ascii_case(CREATED) {
                    l.address = replacement.into();
                }
                for t in &mut l.topics {
                    if t.eq_ignore_ascii_case(&created_topic) {
                        *t = replacement_topic.clone();
                    }
                }
                l
            })
            .collect()
    }

    /// The walked rows of CREATED and `replacement`, per contract.
    async fn created_rows(pool: &PgPool, replacement: &str) -> Vec<(String, i64)> {
        sqlx::query_as(
            "SELECT contract_address, count(*) FROM shop.collection_event \
             WHERE contract_address IN ($1, $2) GROUP BY contract_address",
        )
        .bind(CREATED)
        .bind(replacement)
        .fetch_all(pool)
        .await
        .unwrap()
    }

    /// A V3 list row read final at `read_block` on the branch whose block
    /// there hashes to `read_hash`.
    async fn hint_read(pool: &PgPool, idx: i32, address: &str, read_block: u64, read_hash: &str) {
        sqlx::query(
            "INSERT INTO shop.collection_hint (network, factory, idx, address, finalized, read_block, read_hash) \
             VALUES ('matic', $1, $2, $3, true, $4, $5)",
        )
        .bind(V3)
        .bind(idx)
        .bind(address)
        .bind(read_block as i64)
        .bind(read_hash)
        .execute(pool)
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn revalidation_state_matches_the_write_fence_even_for_partial_history() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let net = ChainNet::Matic;
        sqlx::query("INSERT INTO shop.collection_walk(network, epoch, checked_through) VALUES ('matic',7,42)")
            .execute(&pool).await.unwrap();
        assert_eq!(
            revalidation_state(&pool, net).await.unwrap(),
            WalkState {
                token: None,
                walked: None,
                checked_through: Some(42),
                walk_row: true
            }
        );
        for full in [false, true] {
            sqlx::query(
                "INSERT INTO shop.chain_cursor(indexer,network,start_block,last_block,full_history)
                VALUES ('collections','matic',0,100,$1) ON CONFLICT (indexer,network)
                DO UPDATE SET full_history=EXCLUDED.full_history",
            )
            .bind(full)
            .execute(&pool)
            .await
            .unwrap();
            let token = reads_token(&pool, net).await.unwrap();
            assert_eq!(token.unwrap().1, 7);
            assert_eq!(
                revalidation_state(&pool, net).await.unwrap(),
                WalkState {
                    token,
                    walked: full.then_some(100),
                    checked_through: Some(42),
                    walk_row: true
                }
            );
        }
    }

    #[tokio::test]
    async fn existing_cursor_inserts_a_checkpoint_then_skips_a_repeated_partial_turn() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let net = ChainNet::Matic;
        sqlx::query(
            "INSERT INTO shop.chain_cursor(indexer,network,start_block,last_block,full_history)
            VALUES ('collections','matic',0,0,true)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let before = revalidation_state(&pool, net).await.unwrap();
        assert!(!before.walk_row);
        assert_eq!(before.token.unwrap().1, 0);
        let http = crate::http::Outbound::for_tests();
        let url = fake_rpc(Arc::default(), Batches::Upto(100), Arc::default()).await;
        let rpc = Rpc::at(&http, &url);
        assert_eq!(revalidate_reads(&pool, &rpc, 1).await.unwrap(), 0);
        let inserted = revalidation_state(&pool, net).await.unwrap();
        assert!(inserted.walk_row);
        assert_eq!(inserted.token, before.token);
        hint_read(&pool, 0, OLDER, 10, &header(10).hash).await;
        hint_read(&pool, 1, CREATED, 20, &header(20).hash).await;
        assert_eq!(revalidate_reads(&pool, &rpc, 1).await.unwrap(), 0);
        // Another checker read the same page before this one committed.
        let checkpoint = || async {
            sqlx::query_as::<_, (i64, String, String)>(
                "SELECT checked_through, xmin::text, xmax::text FROM shop.collection_walk WHERE network='matic'"
            ).fetch_one(&pool).await.unwrap()
        };
        let partial = checkpoint().await;
        assert_eq!(partial.0, 10);
        // The first ON CONFLICT update can leave a nonzero xmax. Compare
        // both transaction IDs across the replay to detect a write or lock.
        assert_eq!(
            apply_revalidation(&pool, net, inserted.token, Some(10), &[])
                .await
                .unwrap(),
            0
        );
        assert_eq!(checkpoint().await, partial);
    }

    #[tokio::test]
    async fn idle_checks_insert_then_preserve_the_walk_tuple_until_rotation_changes() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let http = crate::http::Outbound::for_tests();
        let url = fake_rpc(Arc::default(), Batches::Upto(100), Arc::default()).await;
        let rpc = Rpc::at(&http, &url);
        let checkpoint = || async {
            sqlx::query_as::<_, (String, i64, Option<i64>)>(
                "SELECT xmin::text, epoch, checked_through FROM shop.collection_walk WHERE network='matic'",
            ).fetch_one(&pool).await.unwrap()
        };
        assert_eq!(revalidate_reads(&pool, &rpc, 1).await.unwrap(), 0);
        let first = checkpoint().await;
        assert_eq!((first.1, first.2), (0, None));
        assert_eq!(revalidate_reads(&pool, &rpc, 1).await.unwrap(), 0);
        assert_eq!(first, checkpoint().await);
        let xmax: String =
            sqlx::query_scalar("SELECT xmax::text FROM shop.collection_walk WHERE network='matic'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(xmax, "0");
        sqlx::query("UPDATE shop.collection_walk SET checked_through=42 WHERE network='matic'")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(revalidate_reads(&pool, &rpc, 1).await.unwrap(), 0);
        assert_eq!(checkpoint().await.2, None);
        // A demotion must change epoch even with the same NULL rotation.
        hint_read(&pool, 0, CREATED, 10, &left_branch()).await;
        assert_eq!(revalidate_reads(&pool, &rpc, 1).await.unwrap(), 1);
        let changed = checkpoint().await;
        assert_eq!((changed.1, changed.2), (1, None));
    }

    #[tokio::test]
    async fn pending_pages_match_the_full_rotation_with_one_lookahead() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        assert!(
            pending_heights(&pool, None, None, 100)
                .await
                .unwrap()
                .is_empty()
        );
        sqlx::query(
            "INSERT INTO shop.collection_hint
             (network, factory, idx, address, finalized, verified, read_block, read_hash)
             SELECT 'matic','f',n,n::text,n <> 208,n = 209,
                    CASE WHEN n <> 207 THEN n / 2 END,
                    CASE WHEN n NOT IN (206,207) THEN 'h' END
             FROM generate_series(0,209) n
             UNION ALL SELECT 'ethereum','f',0,'other',true,false,103,'h'",
        )
        .execute(&pool)
        .await
        .unwrap();
        for (walked, through, limit) in [
            (None, None, 100),
            (Some(2), Some(100), 100),
            (Some(1), Some(102), 100),
            (Some(101), Some(999), 1),
            (Some(102), None, 100),
            (None, Some(99), 0),
            (Some(-10), Some(3), 200),
        ] {
            let mut expected: Vec<i64> = (0..103).filter(|h| *h > walked.unwrap_or(-1)).collect();
            let pivot = expected.partition_point(|h| *h <= through.unwrap_or(-1));
            expected.rotate_left(pivot);
            expected.truncate(limit + 1);
            assert_eq!(
                pending_heights(&pool, walked, through, limit)
                    .await
                    .unwrap(),
                expected
            );
        }
    }

    #[tokio::test]
    #[ignore = "manual timings with an isolated PostgreSQL database"]
    async fn benchmark_collection_pending_pages() {
        let pool = crate::db::scratch::isolated_pool(2)
            .await
            .expect("set CATALYST_TEST_DATABASE_URL");
        let http = crate::http::Outbound::for_tests();
        let url = fake_rpc(Arc::default(), Batches::Upto(100), Arc::default()).await;
        let rpc = Rpc::at(&http, &url);
        for (rows, density, legacy) in [
            (0, 1, 0),
            (100, 1, 0),
            (10_000, 100, 0),
            (10_000, 1, 0),
            (50_000, 1, 0),
            (50_000, 500, 0),
            (50_000, 1, 48_000),
        ] {
            sqlx::query("TRUNCATE shop.collection_hint")
                .execute(&pool)
                .await
                .unwrap();
            sqlx::query(
                "INSERT INTO shop.collection_hint
                 (network, factory, idx, address, finalized, read_block, read_hash)
                 SELECT 'matic','f',n,n::text,true,n/$2,CASE WHEN n >= $3 THEN 'h' END
                 FROM generate_series(0,$1::int - 1) n",
            )
            .bind(rows)
            .bind(density)
            .bind(legacy)
            .execute(&pool)
            .await
            .unwrap();
            sqlx::query("ANALYZE shop.collection_hint")
                .execute(&pool)
                .await
                .unwrap();
            let mut samples = Vec::new();
            for i in 0..23 {
                let start = std::time::Instant::now();
                if rows == 0 {
                    // The empty case includes the idle checkpoint write path.
                    assert_eq!(
                        revalidate_reads(&pool, &rpc, HEIGHTS_PER_GATE)
                            .await
                            .unwrap(),
                        0
                    );
                } else {
                    let through = i64::from(rows / density - 10);
                    let page = pending_heights(&pool, None, Some(through), HEIGHTS_PER_GATE)
                        .await
                        .unwrap();
                    assert_eq!(page.len(), ((rows - legacy) / density).min(101) as usize);
                    assert_eq!(page[9], i64::from(legacy / density));
                }
                if i >= 3 {
                    samples.push(start.elapsed());
                }
            }
            samples.sort_unstable();
            eprintln!(
                "pending_pages rows={rows} density={density} legacy={legacy} p50={:?} p95={:?}",
                samples[9], samples[18]
            );
        }
    }

    /// The hash of a block on a branch the chain left: never the fake
    /// chain's.
    fn left_branch() -> String {
        format!("0x{}", "ab".repeat(32))
    }

    /// The fake endpoint's answers for a gate whose finalized block is
    /// `finalized`: v2's list empty and v3's holding two collections, at
    /// that block and the latest.
    fn gate_calls(finalized: u64) -> HashMap<(String, String, String), String> {
        let at = format!("0x{finalized:x}");
        let mut calls = HashMap::new();
        calls.insert(
            ("block".to_string(), "finalized".to_string(), String::new()),
            format!("{at} {}", header(finalized).hash),
        );
        let size = Factory::collectionsSizeCall {}.abi_encode();
        for block in [at.as_str(), "latest"] {
            calls.insert(
                call_key(FACTORIES[0].0, size.clone(), block),
                word(U256::ZERO),
            );
            calls.insert(call_key(V3, size.clone(), block), word(U256::from(2)));
        }
        calls
    }

    /// A list row read final ahead of the walk is bound to the hash of the
    /// block it was read at. When the chain leaves that branch above the
    /// walk's cursor (no rewind of the walk sees it) and puts another
    /// collection at the index, the window that creates it fails until the
    /// gate finds the hash changed and reads the index again; then it
    /// commits, with no rebuild.
    #[tokio::test]
    async fn a_list_slot_changed_ahead_of_the_walk_is_read_again() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        hint_read(&pool, 0, OLDER, 97_000_000, &header(97_000_000).hash).await;
        hint_read(&pool, 1, CREATED, 97_750_000, &left_branch()).await;
        let replacement = "0x00000000000000000000000000000000000000b7";
        let branch = |finalized| Chain {
            logs: replaced(replacement),
            finalized,
        };
        let settings = walk_settings();
        let ix = CollectionsIndex::new();
        let owner = chain_walk::test_owner(&pool, &ix, &settings).await;
        chain_walk::run_pass(
            &pool,
            &branch(97_700_000),
            &ix,
            &settings,
            &owner,
            None,
            &|_| {},
        )
        .await
        .unwrap();
        let err = chain_walk::run_pass(
            &pool,
            &branch(97_895_000),
            &ix,
            &settings,
            &owner,
            None,
            &|_| {},
        )
        .await
        .unwrap_err();
        assert!(format!("{err:#}").contains(replacement), "{err:#}");

        let mut calls = gate_calls(97_895_000);
        calls.insert(
            call_key(V3, nth(1), &format!("0x{:x}", 97_895_000)),
            addr(replacement),
        );
        let url = fake_rpc(
            Arc::new(std::sync::Mutex::new(calls)),
            Batches::Upto(100),
            Arc::default(),
        )
        .await;
        let http = crate::http::Outbound::for_tests();
        let rpc = Rpc::at(&http, &url);
        let before = reads_token(&pool, ChainNet::Matic).await.unwrap();
        assert_eq!(gate(POLYGON, &pool, &rpc, None).await.unwrap(), None);
        assert_ne!(
            reads_token(&pool, ChainNet::Matic).await.unwrap(),
            before,
            "a read in flight from the left branch is not written"
        );
        let hints: Vec<(i32, String, bool, Option<i64>, bool)> = sqlx::query_as(
            "SELECT idx, address, finalized, read_block, verified FROM shop.collection_hint ORDER BY idx, address",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(
            hints,
            vec![
                (0, OLDER.into(), true, Some(97_000_000), false),
                (1, replacement.into(), true, Some(97_895_000), false),
                (1, CREATED.into(), false, None, false),
            ],
            "the row whose hash holds kept (unproven: this walk lacks its full history); the left branch's read again"
        );
        chain_walk::run_pass(
            &pool,
            &branch(97_895_000),
            &ix,
            &settings,
            &owner,
            None,
            &|_| {},
        )
        .await
        .unwrap();
        assert_eq!(
            created_rows(&pool, replacement).await,
            vec![(replacement.to_string(), 17)]
        );
    }

    /// The catalogue's name for `contract`, when it has a row.
    async fn projected_name(pool: &PgPool, contract: &str) -> Option<String> {
        sqlx::query_scalar(
            "SELECT name FROM shop.collections WHERE network = 'matic' AND contract_address = $1",
        )
        .bind(contract)
        .fetch_optional(pool)
        .await
        .unwrap()
    }

    /// `contract`'s five creation calls answering `name` at `block`.
    fn creation_answers(
        calls: &mut HashMap<(String, String, String), String>,
        contract: &str,
        block: &str,
        name: &str,
    ) {
        for (call, answer) in [
            (Collection::nameCall {}.abi_encode(), word(name.to_string())),
            (
                Collection::symbolCall {}.abi_encode(),
                word("S".to_string()),
            ),
            (Collection::creatorCall {}.abi_encode(), addr(CREATOR)),
            (Collection::isApprovedCall {}.abi_encode(), word(true)),
            (Collection::isEditableCall {}.abi_encode(), word(true)),
        ] {
            calls.insert(call_key(contract, call, block), answer);
        }
    }

    /// The final list reads go by the finalized block's hash: a list slot
    /// stored with that hash is that block's, even when the endpoint's block
    /// at that number is another branch's.
    #[tokio::test]
    async fn final_reads_are_pinned_to_the_finalized_hash() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let (on_a, on_b) = (
            "0x00000000000000000000000000000000000000a1",
            "0x00000000000000000000000000000000000000b2",
        );
        let a = left_branch();
        let size = Factory::collectionsSizeCall {}.abi_encode();
        let mut calls = HashMap::new();
        calls.insert(
            ("block".to_string(), "finalized".to_string(), String::new()),
            format!("0x64 {a}"),
        );
        for block in [a.as_str(), "0x64", "latest"] {
            calls.insert(
                call_key(FACTORIES[0].0, size.clone(), block),
                word(U256::ZERO),
            );
            calls.insert(call_key(V3, size.clone(), block), word(U256::from(1)));
        }
        calls.insert(call_key(V3, nth(0), &a), addr(on_a));
        calls.insert(call_key(V3, nth(0), "0x64"), addr(on_b));
        let url = fake_rpc(
            Arc::new(std::sync::Mutex::new(calls)),
            Batches::Upto(100),
            Arc::default(),
        )
        .await;
        let http = crate::http::Outbound::for_tests();
        assert_eq!(
            gate(POLYGON, &pool, &Rpc::at(&http, &url), None)
                .await
                .unwrap(),
            None
        );
        let hints: Vec<(String, Option<i64>, Option<String>)> = sqlx::query_as(
            "SELECT address, read_block, read_hash FROM shop.collection_hint WHERE finalized",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(hints, vec![(on_a.to_string(), Some(100), Some(a))]);
    }

    /// A creation read is taken at the walk's own cursor block, by the hash
    /// the walk stored for it, whatever the endpoint says of other blocks:
    /// with the endpoint's finalized block on branch A and the walk on
    /// branch B, the read is B's, proven as written, and the next pass
    /// publishes it. Before the walk has passed a creation there is nothing
    /// to read.
    #[tokio::test]
    async fn creation_reads_are_taken_at_the_walks_own_block() {
        let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
            return;
        };
        let below = header(97_000_000).hash;
        hint_read(&pool, 0, OLDER, 97_000_000, &below).await;
        hint_read(&pool, 1, CREATED, 97_000_000, &below).await;
        let settings = walk_settings();
        let ix = CollectionsIndex::on(POLYGON, true);
        let owner = chain_walk::test_owner(&pool, &ix, &settings).await;
        let pass = |finalized| {
            let chain = Chain {
                logs: fixture(),
                finalized,
            };
            let (pool, ix, settings, owner) = (&pool, &ix, &settings, &owner);
            async move {
                chain_walk::run_pass(pool, &chain, ix, settings, owner, None, &|_| {})
                    .await
                    .unwrap()
            }
        };
        pass(97_700_000).await;

        let a = left_branch();
        let b = format!("0x{:x}", 97_895_000);
        let mut calls = gate_calls(97_895_000);
        calls.insert(
            ("block".to_string(), "finalized".to_string(), String::new()),
            format!("{b} {a}"),
        );
        let size = Factory::collectionsSizeCall {}.abi_encode();
        calls.insert(call_key(FACTORIES[0].0, size.clone(), &a), word(U256::ZERO));
        calls.insert(call_key(V3, size, &a), word(U256::from(2)));
        creation_answers(&mut calls, CREATED, &a, "Left");
        creation_answers(&mut calls, CREATED, &b, "Kept");
        let url = fake_rpc(
            Arc::new(std::sync::Mutex::new(calls)),
            Batches::Upto(100),
            Arc::default(),
        )
        .await;
        let http = crate::http::Outbound::for_tests();
        let rpc = Rpc::at(&http, &url);
        let seeds = || async {
            sqlx::query_as::<_, (String, i64, Option<String>, bool)>(
                "SELECT name, read_block, read_hash, verified FROM shop.collection_seed",
            )
            .fetch_all(&pool)
            .await
            .unwrap()
        };
        // The walk starts late, so it never publishes: the catalogue is
        // projected here, as a publication would project it.
        let project = || async {
            super::super::collections_projection::project(
                &pool,
                &owner,
                ChainNet::Matic,
                POLYGON.chain,
                97_895_000,
            )
            .await
            .unwrap()
        };
        assert_eq!(gate(POLYGON, &pool, &rpc, None).await.unwrap(), None);
        assert_eq!(seeds().await, vec![], "nothing walked to read yet");
        let summaries: i64 = sqlx::query_scalar("SELECT count(*) FROM shop.curation_status")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(summaries, 0, "the gate never writes status summaries");
        pass(97_895_000).await;
        project().await;
        assert_eq!(
            projected_name(&pool, CREATED).await,
            None,
            "walked, waiting for its creation read"
        );
        assert_eq!(gate(POLYGON, &pool, &rpc, None).await.unwrap(), None);
        assert_eq!(
            seeds().await,
            vec![(
                "Kept".to_string(),
                97_895_000,
                Some(header(97_895_000).hash),
                true
            )],
            "branch B's state at the walk's block, proven as written"
        );
        pass(97_895_000).await;
        project().await;
        assert_eq!(
            projected_name(&pool, CREATED).await.as_deref(),
            Some("Kept")
        );
    }

    /// Gives the collections walk its whole history: a walk started past the
    /// index's start block (`start_block_matic`) never publishes, and the
    /// catalogue is projected only by a publication.
    async fn whole_history(pool: &PgPool) {
        sqlx::query(
            "UPDATE shop.chain_cursor SET full_history = true WHERE indexer = 'collections'",
        )
        .execute(pool)
        .await
        .unwrap();
    }

    /// `Chain`, holding a pass in its close: the pass's second head read,
    /// the close's own after the fold, waits for `release` and signals
    /// `arrived` first.
    struct Held<'a> {
        chain: &'a Chain,
        heads: std::sync::atomic::AtomicUsize,
        arrived: tokio::sync::Notify,
        release: tokio::sync::Notify,
    }

    #[async_trait::async_trait]
    impl LogSource for Held<'_> {
        async fn chain_id(&self) -> Result<Read<u64>, RpcError> {
            self.chain.chain_id().await
        }
        async fn head(&self) -> Result<Read<u64>, RpcError> {
            if self.heads.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 1 {
                self.arrived.notify_one();
                self.release.notified().await;
            }
            self.chain.head().await
        }
        async fn finalized(&self) -> Result<Read<BlockHeader>, RpcError> {
            self.chain.finalized().await
        }
        async fn header(&self, number: u64) -> Result<Read<BlockHeader>, RpcError> {
            self.chain.header(number).await
        }
        async fn window(
            &self,
            from: u64,
            to: u64,
            groups: &[LogGroup],
            chunk: &mut usize,
        ) -> Result<Window, RpcError> {
            self.chain.window(from, to, groups, chunk).await
        }
        async fn block_times(&self, logs: &[RpcLog]) -> Result<Read<HashMap<i64, i64>>, RpcError> {
            self.chain.block_times(logs).await
        }
    }

    /// A read of the owned network while a pass closes, after its fold and
    /// before its publication (the close reads the heads in between), is
    /// served the standing publication: the projection commits with the
    /// publication, so the catalogue never stands at a fold that is not
    /// published. The publication then moves the projection with it.
    #[tokio::test]
    async fn a_read_while_a_pass_closes_is_served_the_standing_publication() {
        use crate::market::catalogue::{self, Access, Purpose};
        use crate::market::graph::Network;
        use crate::market::mirrors::Mirror;
        let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
            return;
        };
        let below = header(97_000_000).hash;
        hint_read(&pool, 0, OLDER, 97_000_000, &below).await;
        let settings = walk_settings();
        let ix = CollectionsIndex::on(POLYGON, true);
        let owner = chain_walk::test_owner(&pool, &ix, &settings).await;
        let first = Chain {
            logs: fixture(),
            finalized: 97_700_000,
        };
        // The walk starts late (`start_block_matic`): it is given its whole
        // history, so its passes publish.
        let earlier = Chain {
            logs: fixture(),
            finalized: 97_600_000,
        };
        let bounded = std::time::Duration::from_secs(30);
        tokio::time::timeout(
            bounded,
            chain_walk::run_pass(&pool, &earlier, &ix, &settings, &owner, None, &|_| {}),
        )
        .await
        .expect("the earlier pass ends")
        .unwrap();
        whole_history(&pool).await;
        let out = tokio::time::timeout(
            bounded,
            chain_walk::run_pass(&pool, &first, &ix, &settings, &owner, None, &|_| {}),
        )
        .await
        .expect("the first publishing pass ends")
        .unwrap();
        assert!(out.published, "{out:?}");
        let state =
            crate::market::tests::support::state_with_empty_readers(Some(pool.clone())).await;
        let read = || async {
            catalogue::begin(
                &state,
                Purpose::Describe,
                &[Mirror::Items],
                Some(Network::Matic),
                Access::ReadOnly,
            )
            .await
            .map(|r| r.key())
            .map_err(|r| r.status())
        };

        let standing = read().await.expect("the first publication serves");
        let marks = || async {
            sqlx::query_as::<_, (Option<i64>, Option<i64>)>(
                "SELECT p.projected_through, c.folded_block FROM shop.collection_projection p \
                 JOIN shop.chain_cursor c ON c.indexer = 'collections' AND c.network = p.network \
                 WHERE p.network = 'matic'",
            )
            .fetch_one(&pool)
            .await
            .unwrap()
        };
        assert_eq!(marks().await, (Some(97_700_000), Some(97_700_000)));

        // Short of the next collection the fixture creates (at 97,707,994),
        // which only the factory lists' gate can admit.
        let second = Chain {
            logs: fixture(),
            finalized: 97_705_000,
        };
        let held = Held {
            chain: &second,
            heads: Default::default(),
            arrived: tokio::sync::Notify::new(),
            release: tokio::sync::Notify::new(),
        };
        let pass = tokio::time::timeout(
            bounded,
            chain_walk::run_pass(&pool, &held, &ix, &settings, &owner, None, &|_| {}),
        );
        let during = async {
            tokio::time::timeout(bounded, held.arrived.notified())
                .await
                .expect("the pass reaches its close");
            let folded_through: Option<i64> = sqlx::query_scalar(
                "SELECT fold_through FROM shop.chain_cursor WHERE indexer = 'collections' AND network = 'matic'",
            )
            .fetch_one(&pool)
            .await
            .unwrap();
            let seen = (folded_through, marks().await, read().await);
            held.release.notify_one();
            seen
        };
        let (passed, (folded_through, during_marks, during_read)) = tokio::join!(pass, during);
        passed.expect("the held pass ends").unwrap();
        assert_eq!(folded_through, Some(97_705_000), "held after the fold");
        assert_eq!(
            during_marks,
            (Some(97_700_000), Some(97_700_000)),
            "the projection waits for the publication"
        );
        assert_eq!(during_read, Ok(standing), "the standing publication serves");
        assert_eq!(
            marks().await,
            (Some(97_705_000), Some(97_705_000)),
            "published together"
        );
    }

    /// A projecting walk with its whole history, published at 97,700,000:
    /// short of the collection the fixture creates at 97,707,994, whose
    /// factory list row is read, so the next pass walks the creation.
    async fn published_before_the_creation(
        pool: &PgPool,
        ix: &CollectionsIndex,
        settings: &chain_walk::IndexSettings,
        owner: &Owner,
    ) {
        let below = header(97_000_000).hash;
        hint_read(pool, 0, OLDER, 97_000_000, &below).await;
        hint_read(pool, 1, CREATED, 97_000_000, &below).await;
        // The walk starts late (`start_block_matic`): it is given its whole
        // history, so its passes publish.
        for (finalized, publishes) in [(97_600_000, false), (97_700_000, true)] {
            if publishes {
                whole_history(pool).await;
            }
            let chain = Chain {
                logs: fixture(),
                finalized,
            };
            let out = chain_walk::run_pass(pool, &chain, ix, settings, owner, None, &|_| {})
                .await
                .unwrap();
            assert_eq!(out.published, publishes, "{out:?}");
        }
    }

    /// The projection's block and pending count, the published fold and the
    /// walked block.
    async fn standing(pool: &PgPool) -> (Option<i64>, i32, Option<i64>, i64) {
        sqlx::query_as(
            "SELECT p.projected_through, p.pending, c.folded_block, c.last_block \
             FROM shop.collection_projection p \
             JOIN shop.chain_cursor c ON c.indexer = 'collections' AND c.network = p.network \
             WHERE p.network = 'matic'",
        )
        .fetch_one(pool)
        .await
        .unwrap()
    }

    /// A priced read of Polygon's catalogue through the shop's gate, as the
    /// in-world feeds open it: the publication it is served, or the status
    /// of the answer it is refused with.
    async fn priced_read(pool: &PgPool) -> Result<String, u16> {
        use crate::market::catalogue::{self, Access, Purpose};
        use crate::market::graph::Network;
        use crate::market::mirrors::Mirror;
        let state =
            crate::market::tests::support::state_with_empty_readers(Some(pool.clone())).await;
        catalogue::begin(
            &state,
            Purpose::Priced,
            &[Mirror::Items],
            Some(Network::Matic),
            Access::ReadOnly,
        )
        .await
        .map(|r| r.key())
        .map_err(|r| r.status().as_u16())
    }

    /// The pass that walks a collection's `ProxyCreated` takes its creation
    /// read before it publishes: the publication carries no pending
    /// collection, the catalogue has the collection's row, and a priced read
    /// right after the pass is served, with no refusal in between.
    #[tokio::test]
    async fn a_pass_that_walks_a_creation_publishes_it_with_its_read() {
        let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
            return;
        };
        let mut calls = HashMap::new();
        creation_answers(&mut calls, CREATED, &format!("0x{:x}", 97_895_000), "Kept");
        let seen = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let url = fake_rpc(
            Arc::new(std::sync::Mutex::new(calls)),
            Batches::Upto(100),
            seen.clone(),
        )
        .await;
        let settings = walk_settings();
        let ix = CollectionsIndex::on(POLYGON, true).reading(
            crate::http::Outbound::for_tests(),
            url,
            Cooldowns::default(),
        );
        let owner = chain_walk::test_owner(&pool, &ix, &settings).await;
        published_before_the_creation(&pool, &ix, &settings, &owner).await;
        assert_eq!(
            seen.load(std::sync::atomic::Ordering::SeqCst),
            0,
            "nothing walked to read before the creation"
        );
        let standing_key = priced_read(&pool)
            .await
            .expect("the first publication serves");
        assert!(
            standing_key.contains("matic:index@97700000#"),
            "{standing_key}"
        );

        let chain = Chain {
            logs: fixture(),
            finalized: 97_895_000,
        };
        let out = chain_walk::run_pass(&pool, &chain, &ix, &settings, &owner, None, &|_| {})
            .await
            .unwrap();
        assert!(out.published, "{out:?}");
        assert_eq!(
            seen.load(std::sync::atomic::Ordering::SeqCst),
            5,
            "the creation's five calls, read once by the pass"
        );
        assert_eq!(
            standing(&pool).await,
            (Some(97_895_000), 0, Some(97_895_000), 97_895_000),
            "published with the creation read: nothing pending"
        );
        assert_eq!(
            projected_name(&pool, CREATED).await.as_deref(),
            Some("Kept")
        );
        let key = priced_read(&pool)
            .await
            .expect("the new publication serves");
        assert!(key.contains("matic:index@97895000#"), "{key}");
    }

    /// An endpoint that takes connections and never answers.
    async fn silent_rpc() -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((socket, _)) = listener.accept().await {
                held.push(socket);
            }
        });
        format!("http://{addr}")
    }

    /// An endpoint that refuses every request with a rate limit, and how many
    /// it got.
    async fn refusing_rpc() -> (String, Arc<std::sync::atomic::AtomicUsize>) {
        let sent = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = sent.clone();
        let app = axum::Router::new().fallback(move || {
            counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            async { axum::http::StatusCode::TOO_MANY_REQUESTS }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (url, sent)
    }

    /// A creation read that fails or times out inside the pass withdraws
    /// nothing: the fold is not published, the standing publication (and the
    /// catalogue it projected) keeps serving priced reads, and the next pass
    /// whose read succeeds publishes the collection with nothing pending.
    #[tokio::test]
    async fn a_creation_read_that_fails_keeps_the_standing_publication() {
        let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
            return;
        };
        let at = format!("0x{:x}", 97_895_000);
        let mut refusing = HashMap::new();
        for call in [
            Collection::nameCall {}.abi_encode(),
            Collection::symbolCall {}.abi_encode(),
            Collection::creatorCall {}.abi_encode(),
            Collection::isApprovedCall {}.abi_encode(),
            Collection::isEditableCall {}.abi_encode(),
        ] {
            refusing.insert(call_key(CREATED, call, &at), "error:-32000".to_string());
        }
        let answers = Arc::new(std::sync::Mutex::new(refusing));
        let url = fake_rpc(answers.clone(), Batches::Upto(100), Arc::default()).await;
        let http = crate::http::Outbound::for_tests();
        let settings = walk_settings();
        let ix =
            CollectionsIndex::on(POLYGON, true).reading(http.clone(), url, Cooldowns::default());
        let owner = chain_walk::test_owner(&pool, &ix, &settings).await;
        published_before_the_creation(&pool, &ix, &settings, &owner).await;
        let standing_key = priced_read(&pool)
            .await
            .expect("the first publication serves");
        let chain = Chain {
            logs: fixture(),
            finalized: 97_895_000,
        };
        let kept = (Some(97_700_000), 0, Some(97_700_000), 97_895_000);

        let out = chain_walk::run_pass(&pool, &chain, &ix, &settings, &owner, None, &|_| {})
            .await
            .unwrap();
        assert!(!out.published, "{out:?}");
        assert_eq!(
            standing(&pool).await,
            kept,
            "refused: walked on, the standing publication kept"
        );
        assert_eq!(projected_name(&pool, CREATED).await, None);
        assert_eq!(
            priced_read(&pool).await,
            Ok(standing_key.clone()),
            "the standing publication serves"
        );

        let silent = CollectionsIndex::on(POLYGON, true)
            .reading(http.clone(), silent_rpc().await, Cooldowns::default())
            .reading_within(std::time::Duration::from_millis(300));
        let started = std::time::Instant::now();
        let out = tokio::time::timeout(
            std::time::Duration::from_secs(20),
            chain_walk::run_pass(&pool, &chain, &silent, &settings, &owner, None, &|_| {}),
        )
        .await
        .expect("a read that never answers is cut at its timeout")
        .unwrap();
        assert!(
            started.elapsed() < std::time::Duration::from_secs(10),
            "{:?}",
            started.elapsed()
        );
        assert!(!out.published, "{out:?}");
        assert_eq!(standing(&pool).await, kept, "timed out: kept");
        assert_eq!(priced_read(&pool).await, Ok(standing_key));

        // A refused read holds its endpoint, and the next pass's reads wait.
        let (refusing, sent) = refusing_rpc().await;
        let holds = Cooldowns::default();
        let held = CollectionsIndex::on(POLYGON, true)
            .reading(http.clone(), refusing.clone(), holds.clone())
            .reading_within(std::time::Duration::from_millis(300));
        let mut requests = Vec::new();
        for _ in 0..2 {
            let out = chain_walk::run_pass(&pool, &chain, &held, &settings, &owner, None, &|_| {})
                .await
                .unwrap();
            assert!(!out.published, "{out:?}");
            requests.push(sent.load(std::sync::atomic::Ordering::SeqCst));
        }
        assert!(holds.until(&refusing).is_some(), "the hold still stands");
        assert!(requests[0] > 0);
        assert_eq!(requests[1], requests[0], "a read during the hold");

        creation_answers(&mut answers.lock().unwrap(), CREATED, &at, "Kept");
        let out = chain_walk::run_pass(&pool, &chain, &ix, &settings, &owner, None, &|_| {})
            .await
            .unwrap();
        assert!(out.published, "{out:?}");
        assert_eq!(
            standing(&pool).await,
            (Some(97_895_000), 0, Some(97_895_000), 97_895_000)
        );
        assert_eq!(
            projected_name(&pool, CREATED).await.as_deref(),
            Some("Kept")
        );
        let key = priced_read(&pool)
            .await
            .expect("the new publication serves");
        assert!(key.contains("matic:index@97895000#"), "{key}");
    }

    /// `Chain`, read through an endpoint whose nodes disagree: every finalized
    /// read after the first answers `behind` blocks lower, the head reads
    /// `ahead` blocks past the chain's, and the header at `other_at` answers
    /// another hash on its first `other_reads` reads.
    struct Skewed<'a> {
        chain: &'a Chain,
        behind: u64,
        ahead: u64,
        other_at: Option<u64>,
        other_reads: usize,
        finalized_reads: std::sync::atomic::AtomicUsize,
        header_reads: std::sync::atomic::AtomicUsize,
    }

    impl<'a> Skewed<'a> {
        fn new(chain: &'a Chain) -> Self {
            Self {
                chain,
                behind: 0,
                ahead: 0,
                other_at: None,
                other_reads: 0,
                finalized_reads: Default::default(),
                header_reads: Default::default(),
            }
        }
    }

    #[async_trait::async_trait]
    impl LogSource for Skewed<'_> {
        async fn chain_id(&self) -> Result<Read<u64>, RpcError> {
            self.chain.chain_id().await
        }
        async fn head(&self) -> Result<Read<u64>, RpcError> {
            let head = self.chain.head().await?;
            Ok(Read {
                value: head.value + self.ahead,
                requests: head.requests,
            })
        }
        async fn finalized(&self) -> Result<Read<BlockHeader>, RpcError> {
            let first = self
                .finalized_reads
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                == 0;
            let number = if first {
                self.chain.finalized
            } else {
                self.chain.finalized - self.behind
            };
            Ok(Read {
                value: header(number),
                requests: 1,
            })
        }
        async fn header(&self, number: u64) -> Result<Read<BlockHeader>, RpcError> {
            if self.other_at == Some(number)
                && self
                    .header_reads
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                    < self.other_reads
            {
                return Ok(Read {
                    value: BlockHeader {
                        hash: format!("0x{:064x}", u64::MAX - number),
                        ..header(number)
                    },
                    requests: 1,
                });
            }
            self.chain.header(number).await
        }
        async fn window(
            &self,
            from: u64,
            to: u64,
            groups: &[LogGroup],
            chunk: &mut usize,
        ) -> Result<Window, RpcError> {
            self.chain.window(from, to, groups, chunk).await
        }
        async fn block_times(&self, logs: &[RpcLog]) -> Result<Read<HashMap<i64, i64>>, RpcError> {
            self.chain.block_times(logs).await
        }
    }

    /// A walk with its whole history, published at 97,700,000, short of the
    /// collection the fixture creates (no gate runs here).
    async fn published_walk(
        pool: &PgPool,
        ix: &CollectionsIndex,
        settings: &chain_walk::IndexSettings,
        owner: &Owner,
    ) {
        let below = header(97_000_000).hash;
        hint_read(pool, 0, OLDER, 97_000_000, &below).await;
        for (finalized, publishes) in [(97_600_000, false), (97_700_000, true)] {
            if publishes {
                whole_history(pool).await;
            }
            let chain = Chain {
                logs: fixture(),
                finalized,
            };
            let out = chain_walk::run_pass(pool, &chain, ix, settings, owner, None, &|_| {})
                .await
                .unwrap();
            assert_eq!(out.published, publishes, "{out:?}");
        }
    }

    /// The cursor's published fold, its last block and whether it diverged.
    async fn publication(pool: &PgPool) -> (Option<i64>, i64, bool) {
        sqlx::query_as(
            "SELECT folded_block, last_block, diverged_at IS NOT NULL FROM shop.chain_cursor \
             WHERE indexer = 'collections' AND network = 'matic'",
        )
        .fetch_one(pool)
        .await
        .unwrap()
    }

    /// The close publishes against the higher of the pass's safe head and its
    /// read after the fold: a node behind answering that read (Polygon's
    /// finalized block never goes back) withdraws nothing. A head too far
    /// past the fold still withdraws the publication.
    #[tokio::test]
    async fn a_lower_safe_head_after_the_fold_withdraws_nothing() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let settings = walk_settings();
        let ix = CollectionsIndex::new();
        let owner = chain_walk::test_owner(&pool, &ix, &settings).await;
        published_walk(&pool, &ix, &settings, &owner).await;

        let chain = Chain {
            logs: fixture(),
            finalized: 97_702_000,
        };
        let behind = Skewed {
            behind: 30,
            ..Skewed::new(&chain)
        };
        let out = chain_walk::run_pass(&pool, &behind, &ix, &settings, &owner, None, &|_| {})
            .await
            .unwrap();
        assert!(out.published, "{out:?}");
        assert_eq!(
            publication(&pool).await,
            (Some(97_702_000), 97_702_000, false)
        );

        let chain = Chain {
            logs: fixture(),
            finalized: 97_704_000,
        };
        let far = Skewed {
            ahead: 200,
            ..Skewed::new(&chain)
        };
        let out = chain_walk::run_pass(&pool, &far, &ix, &settings, &owner, None, &|_| {})
            .await
            .unwrap();
        assert!(!out.published, "{out:?}");
        assert_eq!(
            publication(&pool).await,
            (None, 97_704_000, false),
            "264 blocks behind the head: withdrawn"
        );
    }

    /// One read of the cursor block on another hash withdraws nothing when a
    /// fresh read answers the stored one; two in a row withdraw the
    /// publication and recover, as a reorg past the confirmation depth does.
    #[tokio::test]
    async fn one_read_of_another_hash_at_the_cursor_withdraws_nothing() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let settings = walk_settings();
        let ix = CollectionsIndex::new();
        let owner = chain_walk::test_owner(&pool, &ix, &settings).await;
        published_walk(&pool, &ix, &settings, &owner).await;

        let chain = Chain {
            logs: fixture(),
            finalized: 97_702_000,
        };
        let once = Skewed {
            other_at: Some(97_700_000),
            other_reads: 1,
            ..Skewed::new(&chain)
        };
        let out = chain_walk::run_pass(&pool, &once, &ix, &settings, &owner, None, &|_| {})
            .await
            .unwrap();
        assert!(out.published, "{out:?}");
        assert_eq!(
            publication(&pool).await,
            (Some(97_702_000), 97_702_000, false)
        );

        let chain = Chain {
            logs: fixture(),
            finalized: 97_704_000,
        };
        let twice = Skewed {
            other_at: Some(97_702_000),
            other_reads: 2,
            ..Skewed::new(&chain)
        };
        let out = chain_walk::run_pass(&pool, &twice, &ix, &settings, &owner, None, &|_| {})
            .await
            .unwrap();
        assert!(!out.published, "{out:?}");
        let (folded, last, _) = publication(&pool).await;
        assert_eq!(folded, None, "withdrawn");
        assert!(last < 97_702_000, "recovered below the cursor: {last}");
    }

    /// A publication at REPEATABLE READ whose projection writes a collection
    /// while another writer holds Polygon's missing-watch fence (a watch
    /// deleted, not committed) fails its close as a serialization failure and
    /// keeps the standing publication; the next pass publishes, and the
    /// missing-watch set stays the anti-join.
    #[tokio::test]
    async fn a_publish_at_repeatable_read_retries_past_the_watch_fence() {
        let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
            return;
        };
        let mut calls = HashMap::new();
        creation_answers(&mut calls, CREATED, &format!("0x{:x}", 97_895_000), "Kept");
        let url = fake_rpc(
            Arc::new(std::sync::Mutex::new(calls)),
            Batches::Upto(100),
            Arc::default(),
        )
        .await;
        let settings = walk_settings();
        let ix = CollectionsIndex::on(POLYGON, true).reading(
            crate::http::Outbound::for_tests(),
            url,
            Cooldowns::default(),
        );
        let owner = chain_walk::test_owner(&pool, &ix, &settings).await;
        published_before_the_creation(&pool, &ix, &settings, &owner).await;
        let watched = "0x00000000000000000000000000000000000000e1";
        sqlx::query("INSERT INTO shop.nft_contract (network, contract_address, walked_from_block) VALUES ('matic', $1, 1)")
            .bind(watched)
            .execute(&pool)
            .await
            .unwrap();
        let mut held = pool.begin().await.unwrap();
        sqlx::query("DELETE FROM shop.nft_contract WHERE contract_address = $1")
            .bind(watched)
            .execute(&mut *held)
            .await
            .unwrap();
        let repeatable = sqlx::postgres::PgPoolOptions::new()
            .max_connections(2)
            .connect_with(
                (*pool.connect_options())
                    .clone()
                    .options([("default_transaction_isolation", "repeatable read")]),
            )
            .await
            .unwrap();
        let chain = Chain {
            logs: fixture(),
            finalized: 97_895_000,
        };
        let pass = chain_walk::run_pass(&repeatable, &chain, &ix, &settings, &owner, None, &|_| {});
        let release = async {
            let wait = async {
                loop {
                    let n: i64 = sqlx::query_scalar(
                        "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
                    )
                    .fetch_one(&pool)
                    .await
                    .unwrap();
                    if n > 0 {
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                }
            };
            tokio::time::timeout(std::time::Duration::from_secs(30), wait)
                .await
                .expect("the publication waits on the fence");
            held.commit().await.unwrap();
        };
        let (failed, ()) = tokio::join!(pass, release);
        let err = failed.unwrap_err();
        assert!(
            err.chain().any(|c| c
                .downcast_ref::<sqlx::Error>()
                .and_then(|e| e.as_database_error())
                .and_then(|d| d.code())
                .is_some_and(|code| code == "40001")),
            "{err:#}"
        );
        assert_eq!(
            standing(&pool).await,
            (Some(97_700_000), 0, Some(97_700_000), 97_895_000),
            "the standing publication is kept"
        );
        let out = chain_walk::run_pass(&repeatable, &chain, &ix, &settings, &owner, None, &|_| {})
            .await
            .unwrap();
        assert!(out.published, "{out:?}");
        assert_eq!(
            projected_name(&pool, CREATED).await.as_deref(),
            Some("Kept")
        );
        let (set, live): (Vec<String>, Vec<String>) = (
            sqlx::query_scalar("SELECT contract_address::text FROM shop.nft_watch_missing ORDER BY 1")
                .fetch_all(&pool)
                .await
                .unwrap(),
            sqlx::query_scalar(
                "SELECT c.contract_address::text FROM shop.collections c WHERE NOT EXISTS ( \
                     SELECT 1 FROM shop.nft_contract k WHERE k.network = c.network AND k.contract_address = c.contract_address) \
                 ORDER BY 1",
            )
            .fetch_all(&pool)
            .await
            .unwrap(),
        );
        assert_eq!(set, live);
        assert!(set.contains(&CREATED.to_string()), "{set:?}");
        repeatable.close().await;
    }

    /// A pass whose window writes a factory creation, or whose publication
    /// writes the catalogue row it projects, while another writer holds the
    /// store-sale Issue fence (`shop.claim_store_sale_issue_fence`) fails at
    /// once (lock_not_available) and keeps the standing publication; the next
    /// pass, from the same block, publishes.
    #[tokio::test]
    async fn a_pass_retries_past_a_held_store_fence() {
        let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
            return;
        };
        let mut calls = HashMap::new();
        creation_answers(&mut calls, CREATED, &format!("0x{:x}", 97_895_000), "Kept");
        let url = fake_rpc(
            Arc::new(std::sync::Mutex::new(calls)),
            Batches::Upto(100),
            Arc::default(),
        )
        .await;
        let settings = walk_settings();
        let ix = CollectionsIndex::on(POLYGON, true).reading(
            crate::http::Outbound::for_tests(),
            url,
            Cooldowns::default(),
        );
        let owner = chain_walk::test_owner(&pool, &ix, &settings).await;
        published_before_the_creation(&pool, &ix, &settings, &owner).await;
        let before = standing(&pool).await;
        let mut held = pool.begin().await.unwrap();
        sqlx::query("SELECT shop.claim_store_sale_issue_fence()")
            .execute(&mut *held)
            .await
            .unwrap();
        let chain = Chain {
            logs: fixture(),
            finalized: 97_895_000,
        };
        let err = chain_walk::run_pass(&pool, &chain, &ix, &settings, &owner, None, &|_| {})
            .await
            .unwrap_err();
        assert!(
            err.chain().any(|c| c
                .downcast_ref::<sqlx::Error>()
                .and_then(|e| e.as_database_error())
                .and_then(|d| d.code())
                .is_some_and(|code| code == "55P03")),
            "{err:#}"
        );
        let failed = standing(&pool).await;
        assert_eq!(
            (failed.0, failed.1, failed.2),
            (before.0, before.1, before.2),
            "the standing publication is kept"
        );
        assert_eq!(projected_name(&pool, CREATED).await, None);
        held.commit().await.unwrap();
        let out = chain_walk::run_pass(&pool, &chain, &ix, &settings, &owner, None, &|_| {})
            .await
            .unwrap();
        assert!(out.published, "{out:?}");
        assert_eq!(
            projected_name(&pool, CREATED).await.as_deref(),
            Some("Kept")
        );
        let generation: i64 =
            sqlx::query_scalar("SELECT generation FROM shop.store_sale_issue_fence")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert!(
            generation >= 2,
            "the held claim and the retry's: {generation}"
        );
    }

    #[tokio::test]
    async fn pending_factory_hint_index_upgrades_without_changing_hints() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        sqlx::raw_sql(
            "DROP INDEX shop.collection_hint_pending_proof_idx;
             INSERT INTO shop.collection_hint(network, factory, idx, address, finalized, verified)
             VALUES ('matic','f',0,'a',true,false), ('matic','f',1,'b',true,true)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let read_hints = "SELECT to_jsonb(h) FROM shop.collection_hint h ORDER BY network, address";
        let before: Vec<Value> = sqlx::query_scalar(read_hints)
            .fetch_all(&pool)
            .await
            .unwrap();
        let raw_index: i64 =
            sqlx::query_scalar("SELECT 'shop.collection_hint_pending_idx'::regclass::oid::bigint")
                .fetch_one(&pool)
                .await
                .unwrap();
        let index = crate::db::schema_migrate::Object::Index(
            "shop.collection_hint_pending_proof_idx".into(),
        );
        for should_create in [true, false] {
            let migration = crate::db::schema_migrate::migrate(
                &pool,
                crate::db::SCHEMA_SQL,
                crate::db::MIGRATIONS_SQL,
            )
            .await
            .unwrap();
            assert_eq!(migration.created.contains(&index), should_create);
            let (valid, keys, predicate): (bool, String, String) = sqlx::query_as(
                "SELECT indisvalid, pg_get_indexdef(indexrelid), pg_get_expr(indpred, indrelid)
                 FROM pg_index WHERE indexrelid='shop.collection_hint_pending_proof_idx'::regclass AND 'shop.collection_hint_pending_idx'::regclass::oid::bigint = $1",
            )
            .bind(raw_index)
            .fetch_one(&pool)
            .await
            .unwrap();
            assert!(valid && keys.contains("collection_hint_proof_height(read_hash, read_block)"));
            assert_eq!(predicate, "((finalized IS TRUE) AND (verified IS FALSE))");
            let after: Vec<Value> = sqlx::query_scalar(read_hints)
                .fetch_all(&pool)
                .await
                .unwrap();
            assert_eq!(before, after);
        }
    }

    #[tokio::test]
    async fn guarded_factory_hint_proofs_match_the_ranked_log() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        sqlx::raw_sql(
            "INSERT INTO shop.collection_event(network,block_number,log_index,block_time,kind,account,contract_address)
             VALUES ('matic',10,1,1,'proxy_created','f','a'), ('matic',20,1,1,'proxy_created','f','b'),
                    ('matic',20,2,1,'proxy_created','f','c'), ('matic',40,1,1,'proxy_created','f','d'),
                    ('matic',50,1,1,'proxy_created','f','e'), ('matic',10,2,1,'proxy_created','g','other')",
        ).execute(&pool).await.unwrap();
        let url = fake_rpc(Arc::default(), Batches::Upto(100), Arc::default()).await;
        let http = crate::http::Outbound::for_tests();
        let rpc = Rpc::at(&http, &url);
        assert_eq!(revalidate_reads(&pool, &rpc, 0).await.unwrap(), 0);
        for full in [None, Some(false), Some(true)] {
            if let Some(full) = full {
                sqlx::query("INSERT INTO shop.chain_cursor(indexer, network, start_block, last_block, full_history)
                             VALUES ('collections','matic',0,100,$1) ON CONFLICT (indexer,network)
                             DO UPDATE SET full_history=EXCLUDED.full_history")
                    .bind(full).execute(&pool).await.unwrap();
            }
            sqlx::raw_sql(
                "DELETE FROM shop.collection_hint;
                 INSERT INTO shop.collection_hint(network,factory,idx,address,finalized,verified,read_block,read_hash)
                 VALUES ('matic','f',0,'a',true,false,NULL,NULL), ('matic','f',1,'b',true,false,20,'seen'),
                        ('matic','f',2,'c',true,false,19,'early'), ('matic','f',3,'d',true,false,40,NULL),
                        ('matic','f',4,'e',true,false,NULL,'kept'), ('matic','g',0,'wrong',true,false,30,'seen'),
                        ('matic','f',5,'later',true,false,101,'future'), ('matic','f',6,'missing',true,false,NULL,NULL),
                        ('matic','f',7,'provisional',false,false,NULL,NULL), ('matic','f',8,'verified',true,true,15,'seen'),
                        ('ethereum','f',0,'a',true,false,NULL,NULL)",
            ).execute(&pool).await.unwrap();
            let mut reference = pool.begin().await.unwrap();
            // Rank the whole log without a pending-hint guard, as the original proof did.
            sqlx::raw_sql(
                "CREATE TEMP TABLE expected ON COMMIT DROP AS
                 WITH slots AS (
                     SELECT network, account AS factory, contract_address AS address, block_number,
                            row_number() OVER (PARTITION BY network, account ORDER BY block_number, log_index)-1 AS idx
                     FROM shop.collection_event WHERE kind='proxy_created'),
                 proofs AS (
                     SELECT h.*, h.read_hash IS NULL OR h.read_block IS NULL AS legacy,
                            c.last_block AS walked, s.block_number AS created
                     FROM shop.collection_hint h
                     LEFT JOIN shop.chain_cursor c ON c.network=h.network AND c.indexer='collections' AND c.full_history
                     LEFT JOIN slots s ON (s.network,s.factory,s.address,s.idx)=(h.network,h.factory,h.address,h.idx)),
                 decisions AS (
                     SELECT *, network='matic' AND finalized AND NOT verified
                                  AND (legacy OR COALESCE(read_block<=walked,false)) AS pending,
                            walked IS NOT NULL AND created IS NOT NULL AND (legacy OR created<=read_block) AS proven
                     FROM proofs)
                 SELECT network, factory, idx, address, CASE WHEN pending THEN proven ELSE finalized END AS finalized,
                        CASE WHEN pending AND NOT proven THEN NULL WHEN pending AND legacy THEN created ELSE read_block END AS read_block,
                        CASE WHEN pending AND NOT proven THEN NULL ELSE read_hash END AS read_hash,
                        CASE WHEN pending THEN proven ELSE verified END AS verified
                 FROM decisions",
            ).execute(&mut *reference).await.unwrap();
            let demoted: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM expected e JOIN shop.collection_hint h USING(network,address)
                                                   WHERE h.finalized AND NOT e.finalized",
            )
            .fetch_one(&mut *reference)
            .await
            .unwrap();
            assert_eq!(
                revalidate_reads(&pool, &rpc, 0).await.unwrap(),
                usize::try_from(demoted).unwrap()
            );
            let differences: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM ((TABLE expected EXCEPT ALL TABLE shop.collection_hint)
                          UNION ALL (TABLE shop.collection_hint EXCEPT ALL TABLE expected)) diff",
            )
            .fetch_one(&mut *reference)
            .await
            .unwrap();
            assert_eq!(differences, 0);
            reference.commit().await.unwrap();
            assert_eq!(revalidate_reads(&pool, &rpc, 0).await.unwrap(), 0);
        }
    }

    /// A list row at or below the cursor of a walk with its full history is
    /// decided by the walk's own log, with no header asked: the row of a
    /// collection the walk created by that height is proven, the row of one
    /// it never created there is undone.
    #[tokio::test]
    async fn the_walk_decides_the_list_rows_it_has_passed() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let elsewhere = "0x00000000000000000000000000000000000000e9";
        let read_at = 97_800_000u64;
        // CREATED is the first collection V3 created in this walk's log.
        hint_read(&pool, 0, CREATED, read_at, &left_branch()).await;
        hint_read(&pool, 1, elsewhere, read_at, &left_branch()).await;
        let settings = walk_settings();
        let ix = CollectionsIndex::new();
        let owner = chain_walk::test_owner(&pool, &ix, &settings).await;
        let chain = Chain {
            logs: fixture(),
            finalized: 97_895_000,
        };
        chain_walk::run_pass(&pool, &chain, &ix, &settings, &owner, None, &|_| {})
            .await
            .unwrap();
        // As a walk from the factories' deployment holds it.
        sqlx::query(
            "UPDATE shop.chain_cursor SET full_history = true WHERE indexer = 'collections' AND network = 'matic'",
        )
        .execute(&pool)
        .await
        .unwrap();
        // A header asked at that height would fail the check.
        let mut calls = HashMap::new();
        calls.insert(
            ("block".to_string(), format!("0x{read_at:x}"), String::new()),
            "null".to_string(),
        );
        let url = fake_rpc(
            Arc::new(std::sync::Mutex::new(calls)),
            Batches::Upto(100),
            Arc::default(),
        )
        .await;
        let http = crate::http::Outbound::for_tests();
        let rpc = Rpc::at(&http, &url);
        let before = reads_token(&pool, ChainNet::Matic).await.unwrap();
        assert_eq!(
            revalidate_reads(&pool, &rpc, HEIGHTS_PER_GATE)
                .await
                .unwrap(),
            1
        );
        assert_ne!(reads_token(&pool, ChainNet::Matic).await.unwrap(), before);
        let rows: Vec<(String, bool, bool)> = sqlx::query_as(
            "SELECT address, finalized, verified FROM shop.collection_hint ORDER BY idx",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(
            rows,
            vec![
                (CREATED.to_string(), true, true),
                (elsewhere.to_string(), false, false)
            ]
        );
    }

    /// A list row written before reads kept their block (by an index
    /// already published) needs no read where a full-history walk holds its
    /// exact slot: it is proven, with the creation's block as its height, so
    /// the published walk does not wait for its lists to be read again. One
    /// the walk does not hold is undone, to be read again.
    #[tokio::test]
    async fn legacy_list_rows_the_walk_holds_need_no_read() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let elsewhere = "0x00000000000000000000000000000000000000e9";
        hint(&pool, 0, CREATED).await;
        hint(&pool, 1, elsewhere).await;
        let settings = walk_settings();
        let ix = CollectionsIndex::new();
        let owner = chain_walk::test_owner(&pool, &ix, &settings).await;
        let chain = Chain {
            logs: fixture(),
            finalized: 97_895_000,
        };
        chain_walk::run_pass(&pool, &chain, &ix, &settings, &owner, None, &|_| {})
            .await
            .unwrap();
        // As a walk from the factories' deployment holds it: here CREATED is
        // V3's first collection.
        sqlx::query(
            "UPDATE shop.chain_cursor SET full_history = true WHERE indexer = 'collections' AND network = 'matic'",
        )
        .execute(&pool)
        .await
        .unwrap();
        let url = fake_rpc(Arc::default(), Batches::Upto(100), Arc::default()).await;
        let http = crate::http::Outbound::for_tests();
        assert_eq!(
            revalidate_reads(&pool, &Rpc::at(&http, &url), HEIGHTS_PER_GATE)
                .await
                .unwrap(),
            1
        );
        let rows: Vec<(String, bool, bool, Option<i64>)> = sqlx::query_as(
            "SELECT address, finalized, verified, read_block FROM shop.collection_hint ORDER BY idx",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(
            rows,
            vec![
                (CREATED.to_string(), true, true, Some(97_707_994)),
                (elsewhere.to_string(), false, false, None)
            ]
        );
        let mut tx = pool.begin().await.unwrap();
        ix.rewind(&mut tx, 97_707_993).await.unwrap();
        tx.commit().await.unwrap();
        let after_rewind: (bool, bool, Option<i64>) = sqlx::query_as(
            "SELECT finalized, verified, read_block FROM shop.collection_hint WHERE address = $1",
        )
        .bind(CREATED)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(after_rewind, (false, false, None));
    }

    /// With CREATE2 an address keeps its identity on a branch that created
    /// it in another order, so the walk's own order of a factory's
    /// `ProxyCreated` decides each slot. Branch A listed [Z, X]; the walked
    /// branch created X, then Y. Y's window fails until the gate undoes the
    /// rows read on A and reads the slots again as (0, X) and (1, Y); then it
    /// commits, with no rebuild.
    #[tokio::test]
    async fn a_changed_creation_order_is_read_into_the_walks_slots() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let (z, y) = (
            "0x00000000000000000000000000000000000000a7",
            "0x00000000000000000000000000000000000000b8",
        );
        let read_at = 97_800_000u64;
        hint_read(&pool, 0, z, read_at, &left_branch()).await;
        hint_read(&pool, 1, CREATED, read_at, &left_branch()).await;
        // The walked branch: the fixture's creation of CREATED by V3 at
        // 97,707,994, then V3's creation of Y.
        let mut logs = fixture();
        logs.push(rpc_log(
            V3,
            Factory::ProxyCreated {
                _address: y.parse().unwrap(),
                _salt: B256::ZERO,
            }
            .encode_log_data(),
            97_810_000,
            0,
        ));
        let branch = |finalized| Chain {
            logs: logs.clone(),
            finalized,
        };
        let settings = walk_settings();
        let ix = CollectionsIndex::new();
        let owner = chain_walk::test_owner(&pool, &ix, &settings).await;
        chain_walk::run_pass(
            &pool,
            &branch(97_800_000),
            &ix,
            &settings,
            &owner,
            None,
            &|_| {},
        )
        .await
        .unwrap();
        // As a walk from the factories' deployment holds it: here CREATED is
        // V3's first collection.
        sqlx::query(
            "UPDATE shop.chain_cursor SET full_history = true WHERE indexer = 'collections' AND network = 'matic'",
        )
        .execute(&pool)
        .await
        .unwrap();
        let err = chain_walk::run_pass(
            &pool,
            &branch(97_895_000),
            &ix,
            &settings,
            &owner,
            None,
            &|_| {},
        )
        .await
        .unwrap_err();
        assert!(format!("{err:#}").contains(y), "{err:#}");

        let at = format!("0x{:x}", 97_895_000);
        let mut calls = gate_calls(97_895_000);
        calls.insert(call_key(V3, nth(0), &at), addr(CREATED));
        calls.insert(call_key(V3, nth(1), &at), addr(y));
        let url = fake_rpc(
            Arc::new(std::sync::Mutex::new(calls)),
            Batches::Upto(100),
            Arc::default(),
        )
        .await;
        let http = crate::http::Outbound::for_tests();
        assert_eq!(
            gate(POLYGON, &pool, &Rpc::at(&http, &url), None)
                .await
                .unwrap(),
            None
        );
        let finals: Vec<(i32, String)> = sqlx::query_as(
            "SELECT idx, address FROM shop.collection_hint WHERE finalized ORDER BY idx",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(finals, vec![(0, CREATED.to_string()), (1, y.to_string())]);
        chain_walk::run_pass(
            &pool,
            &branch(97_895_000),
            &ix,
            &settings,
            &owner,
            None,
            &|_| {},
        )
        .await
        .unwrap();
        let walked: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM shop.collection_event WHERE kind = 'proxy_created' AND contract_address = $1",
        )
        .bind(y)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(walked, 1, "Y's window committed");
    }

    /// An endpoint that takes no batches still has its headers read, one
    /// request each, attempt after attempt; a list row with no hash to check
    /// is undone without asking for its block, even one the endpoint does
    /// not serve.
    #[tokio::test]
    async fn the_gate_checks_reads_on_an_endpoint_without_batches() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let (a, b, c, legacy) = (
            "0x00000000000000000000000000000000000000a1",
            "0x00000000000000000000000000000000000000b2",
            "0x00000000000000000000000000000000000000c3",
            "0x00000000000000000000000000000000000000d4",
        );
        hint_read(&pool, 0, a, 100, &header(100).hash).await;
        hint_read(&pool, 1, b, 100, &left_branch()).await;
        sqlx::query(
            "INSERT INTO shop.collection_hint (network, factory, idx, address, finalized, read_block) \
             VALUES ('matic', $1, 2, $2, true, 7)",
        )
        .bind(V3)
        .bind(legacy)
        .execute(&pool)
        .await
        .unwrap();
        let mut calls = gate_calls(100);
        calls.insert(
            ("block".to_string(), "0x7".to_string(), String::new()),
            "null".into(),
        );
        calls.insert(call_key(V3, nth(1), "0x64"), addr(c));
        let url = fake_rpc(
            Arc::new(std::sync::Mutex::new(calls)),
            Batches::BadRequest,
            Arc::default(),
        )
        .await;
        let http = crate::http::Outbound::for_tests();
        let rpc = Rpc::at(&http, &url);
        let state = || async {
            sqlx::query_as::<_, (String, bool, Option<String>)>(
                "SELECT address, finalized, read_hash FROM shop.collection_hint ORDER BY idx, address",
            )
            .fetch_all(&pool)
            .await
            .unwrap()
        };
        let expected = vec![
            (a.to_string(), true, Some(header(100).hash)),
            (b.to_string(), false, None),
            (c.to_string(), true, Some(header(100).hash)),
            (legacy.to_string(), false, None),
        ];
        for attempt in 0..2 {
            assert_eq!(
                gate(POLYGON, &pool, &rpc, None).await.unwrap(),
                None,
                "attempt {attempt}"
            );
            assert_eq!(state().await, expected, "attempt {attempt}");
        }
    }

    /// The heights checked in one attempt are bounded, and the next attempt
    /// goes on where the last stopped, so a changed block past the bound is
    /// still found.
    #[tokio::test]
    async fn the_heights_checked_go_round_in_turn() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let addresses = [
            "0x00000000000000000000000000000000000000a1",
            "0x00000000000000000000000000000000000000b2",
            "0x00000000000000000000000000000000000000c3",
        ];
        hint_read(&pool, 0, addresses[0], 10, &header(10).hash).await;
        hint_read(&pool, 1, addresses[1], 20, &header(20).hash).await;
        hint_read(&pool, 2, addresses[2], 30, &left_branch()).await;
        let url = fake_rpc(Arc::default(), Batches::Upto(100), Arc::default()).await;
        let http = crate::http::Outbound::for_tests();
        let rpc = Rpc::at(&http, &url);
        assert_eq!(revalidate_reads(&pool, &rpc, 2).await.unwrap(), 0);
        assert_eq!(
            revalidate_reads(&pool, &rpc, 2).await.unwrap(),
            1,
            "30, then 10 again"
        );
        let finals: Vec<String> = sqlx::query_scalar(
            "SELECT address FROM shop.collection_hint WHERE finalized ORDER BY idx",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(finals, addresses[..2].to_vec());
    }

    #[tokio::test]
    async fn serial_seed_reads_flush_before_the_solo_idle_cutoff() {
        let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
            return;
        };
        bind_collections_cursor(&pool, 137).await;
        let hash = header(100).hash;
        sqlx::query("UPDATE shop.chain_cursor SET last_block=100, last_block_hash=$1 WHERE indexer='collections' AND network='matic'")
            .bind(&hash).execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO shop.collection_event(network,block_number,log_index,block_time,kind,contract_address)
            VALUES ('matic',99,1,10,'proxy_created',$1), ('matic',99,2,10,'proxy_created',$2)")
            .bind(OLDER).bind(CREATED).execute(&pool).await.unwrap();
        let mut calls = gate_calls(100);
        calls.insert(call_key(V3, nth(0), "0x64"), addr(OLDER));
        calls.insert(call_key(V3, nth(1), "0x64"), addr(CREATED));
        creation_answers(&mut calls, OLDER, "0x64", "First");
        creation_answers(&mut calls, CREATED, "0x64", "Second");
        let due = Arc::new(Due::default());
        let url = timed_rpc(
            Arc::new(std::sync::Mutex::new(calls)),
            Batches::Refused,
            Arc::default(),
            10_000,
            Some(due.clone()),
        )
        .await;
        let http = crate::http::Outbound::for_tests();
        let rpc = Rpc::at(&http, &url);
        use std::time::Duration;
        let saved = on_replies(
            &[&due],
            admission::solo(Duration::from_secs(60), async {
                admission::optional(
                    Duration::from_secs(120),
                    Duration::from_secs(30),
                    read_seeds(&pool, &rpc, Unread::All),
                )
                .await
                .unwrap()
            }),
        )
        .await
        .unwrap();
        assert_eq!(saved, 2);
    }

    #[tokio::test]
    async fn creation_gate_keeps_complete_seeds_and_retries_a_slow_partial_collection() {
        let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
            return;
        };
        bind_collections_cursor(&pool, 137).await;
        let hash = header(100).hash;
        sqlx::query("UPDATE shop.chain_cursor SET last_block=100, last_block_hash=$1 WHERE indexer='collections' AND network='matic'")
            .bind(&hash).execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO shop.collection_event(network,block_number,log_index,block_time,kind,contract_address)
            VALUES ('matic',99,1,10,'proxy_created',$1), ('matic',99,2,10,'proxy_created',$2)")
            .bind(OLDER).bind(CREATED).execute(&pool).await.unwrap();
        let mut calls = gate_calls(100);
        calls.insert(call_key(V3, nth(0), "0x64"), addr(OLDER));
        calls.insert(call_key(V3, nth(1), "0x64"), addr(CREATED));
        creation_answers(&mut calls, OLDER, "0x64", "First");
        creation_answers(&mut calls, CREATED, "0x64", "Second");
        let calls = Arc::new(std::sync::Mutex::new(calls));
        let http = crate::http::Outbound::for_tests();
        let url = fake_rpc(calls.clone(), Batches::FailSingleAfter(7), Arc::default()).await;
        assert!(
            read_seeds_every(
                &pool,
                &Rpc::at(&http, &url),
                Unread::All,
                std::time::Duration::ZERO
            )
            .await
            .is_err()
        );
        let names = || async {
            sqlx::query_scalar::<_, String>(
                "SELECT name FROM shop.collection_seed WHERE verified ORDER BY name",
            )
            .fetch_all(&pool)
            .await
            .unwrap()
        };
        assert_eq!(names().await, ["First"]);
        let due = Arc::new(Due::default());
        let url = timed_rpc(
            calls,
            Batches::Upto(100),
            Arc::default(),
            13_000,
            Some(due.clone()),
        )
        .await;
        let rpc = Rpc::at(&http, &url);
        on_replies(&[&due], async {
            let start = tokio::time::Instant::now();
            let verdict = admission::solo(
                std::time::Duration::from_secs(60),
                gate(POLYGON, &pool, &rpc, None),
            )
            .await
            .unwrap();
            assert_eq!(verdict, None);
            assert!(start.elapsed() > CREATION_READ_TIMEOUT);
        })
        .await;
        assert_eq!(names().await, ["First", "Second"]);
    }

    #[tokio::test]
    async fn serial_creation_calls_can_finish_after_forty_five_seconds_and_publish() {
        let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
            return;
        };
        let finalized = 97_895_000;
        let at = format!("0x{finalized:x}");
        let mut calls = gate_calls(finalized);
        calls.insert(call_key(V3, nth(0), &at), addr(OLDER));
        calls.insert(call_key(V3, nth(1), &at), addr(CREATED));
        creation_answers(&mut calls, CREATED, &at, "Kept");
        let due = Arc::new(Due::default());
        let url = timed_rpc(
            Arc::new(std::sync::Mutex::new(calls)),
            Batches::Refused,
            Arc::default(),
            9_200,
            Some(due.clone()),
        )
        .await;
        let http = crate::http::Outbound::for_tests();
        let rpc = Rpc::at(&http, &url);
        let ix = CollectionsIndex::on(POLYGON, true).reading(
            http.clone(),
            url.clone(),
            Cooldowns::default(),
        );
        let settings = walk_settings();
        let owner = chain_walk::test_owner(&pool, &ix, &settings).await;
        published_before_the_creation(&pool, &ix, &settings, &owner).await;
        let chain = Chain {
            logs: fixture(),
            finalized,
        };
        let pass = || async {
            chain_walk::run_pass(&pool, &chain, &ix, &settings, &owner, None, &|_| {})
                .await
                .unwrap()
        };
        assert!(!on_replies(&[&due], pass()).await.published);
        assert_eq!(standing(&pool).await.2, Some(97_700_000));
        on_replies(&[&due], async {
            let start = tokio::time::Instant::now();
            let verdict = admission::solo(
                std::time::Duration::from_secs(60),
                gate(POLYGON, &pool, &rpc, None),
            )
            .await
            .unwrap();
            assert_eq!(verdict, None);
            assert!(start.elapsed() >= std::time::Duration::from_secs(46));
        })
        .await;
        assert!(on_replies(&[&due], pass()).await.published);
        assert_eq!(standing(&pool).await.2, Some(97_895_000));
        assert_eq!(
            projected_name(&pool, CREATED).await.as_deref(),
            Some("Kept")
        );
    }

    #[tokio::test]
    async fn slow_seed_pages_stop_at_the_budget_or_a_changed_token() {
        use std::time::Duration;
        for (rewind, takeover) in [(false, false), (true, false), (false, true)] {
            let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
                return;
            };
            bind_collections_cursor(&pool, 137).await;
            sqlx::query("UPDATE shop.chain_cursor SET last_block=100, last_block_hash=$1 WHERE indexer='collections' AND network='matic'")
                .bind(header(100).hash).execute(&pool).await.unwrap();
            if rewind {
                sqlx::raw_sql(
                    "CREATE FUNCTION public.advance_epoch() RETURNS trigger LANGUAGE plpgsql AS $$
                    BEGIN INSERT INTO shop.collection_walk (network, epoch) VALUES ('matic', 1);
                    RETURN NULL; END $$;
                    CREATE TRIGGER advance_epoch AFTER INSERT ON shop.collection_seed
                    FOR EACH STATEMENT EXECUTE FUNCTION public.advance_epoch()",
                )
                .execute(&pool)
                .await
                .unwrap();
            }
            if takeover {
                sqlx::raw_sql("CREATE FUNCTION public.take_over() RETURNS trigger LANGUAGE plpgsql AS $$
                    BEGIN UPDATE shop.chain_cursor SET owner_generation=owner_generation+1 WHERE indexer='collections';
                    RETURN NULL; END $$;
                    CREATE TRIGGER take_over AFTER INSERT ON shop.collection_seed
                    FOR EACH STATEMENT EXECUTE FUNCTION public.take_over()")
                    .execute(&pool).await.unwrap();
            }
            let mut calls = HashMap::new();
            let addresses: Vec<_> = (1..=240).map(|n| format!("0x{n:040x}")).collect();
            // After takeover the next page is undecodable. Its empty
            // commit must still observe the generation change.
            for address in addresses
                .iter()
                .take(if takeover { 40 } else { addresses.len() })
            {
                creation_answers(&mut calls, address, "0x64", "Read");
            }
            sqlx::query("INSERT INTO shop.collection_event(network,block_number,log_index,block_time,kind,contract_address)
                SELECT 'matic',99,i::int,10,'proxy_created',a FROM unnest($1::text[]) WITH ORDINALITY AS t(a,i)")
                .bind(addresses).execute(&pool).await.unwrap();
            let due = Arc::new(Due::default());
            let seen = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let url = timed_rpc(
                Arc::new(std::sync::Mutex::new(calls)),
                Batches::Upto(100),
                seen.clone(),
                13_000,
                Some(due.clone()),
            )
            .await;
            let http = crate::http::Outbound::for_tests();
            let rpc = Rpc::at(&http, &url);
            let result = on_replies(
                &[&due],
                admission::solo(Duration::from_secs(60), async {
                    Ok(admission::optional(
                        Duration::from_secs(120),
                        Duration::from_secs(30),
                        read_seeds(&pool, &rpc, Unread::All),
                    )
                    .await)
                }),
            )
            .await
            .unwrap();
            let saved: i64 =
                sqlx::query_scalar("SELECT count(*) FROM shop.collection_seed WHERE verified")
                    .fetch_one(&pool)
                    .await
                    .unwrap();
            if rewind || takeover {
                assert_eq!(result.unwrap().unwrap(), 40);
                assert_eq!(saved, 40);
                assert_eq!(seen.load(std::sync::atomic::Ordering::SeqCst), 400);
            } else {
                assert!(result.is_none());
                assert_eq!(saved, 160);
            }
        }
    }

    /// How the fake endpoint takes a JSON-RPC batch.
    #[derive(Clone, Copy, Debug)]
    enum Batches {
        /// Up to this many calls; a 413 past it.
        Upto(usize),
        /// None: an error object, with a 200 (an endpoint that takes none).
        Refused,
        /// None: a 400 (plain requests only).
        BadRequest,
        /// Up to this many calls; past it, geth's answer: one -32600 error
        /// with the first request's id.
        Geth(usize),
        FailSingleAfter(usize),
        StallFullBatch,
        StallHeaders,
        LateHeaders,
        FastFirstHeader,
        StalledWithSlowSingles,
        NullHeaders,
        SlowSeeds,
        SlowVenues,
        SlowLarge,
        UnrequestedHeader,
    }

    /// The fake endpoint's `eth_call` answers by (to, data hex, block): a
    /// hex result, or `error:<code>` for a refusal.
    type Answers = Arc<std::sync::Mutex<HashMap<(String, String, String), String>>>;

    /// A JSON-RPC endpoint for the gate: chain 137, finalized block 100, and
    /// `calls` answering `eth_call`; "0x" otherwise (no contract there). It
    /// takes batches as `batches` says. `seen` counts the `eth_call`s it
    /// answered.
    async fn fake_rpc(
        calls: Answers,
        batches: Batches,
        seen: Arc<std::sync::atomic::AtomicUsize>,
    ) -> String {
        delayed_rpc(calls, batches, seen, 0).await
    }

    async fn delayed_rpc(
        calls: Answers,
        batches: Batches,
        seen: Arc<std::sync::atomic::AtomicUsize>,
        delay_ms: u64,
    ) -> String {
        timed_rpc(calls, batches, seen, delay_ms, None).await
    }

    async fn timed_rpc(
        calls: Answers,
        batches: Batches,
        seen: Arc<std::sync::atomic::AtomicUsize>,
        delay_ms: u64,
        due: Option<Arc<Due>>,
    ) -> String {
        use axum::http::StatusCode;
        use axum::response::IntoResponse;
        use axum::{Json, extract::State, routing::post};
        fn answer(
            calls: &HashMap<(String, String, String), String>,
            req: &Value,
            seen: &std::sync::atomic::AtomicUsize,
        ) -> Value {
            let id = req["id"].clone();
            let result = match req["method"].as_str().unwrap_or_default() {
                "eth_chainId" => json!("0x89"),
                // `("block", tag, "")` overrides a header: "<number hex> <hash>",
                // or "null" for a block the endpoint does not serve.
                "eth_getBlockByNumber" => {
                    let tag = req["params"][0].as_str().unwrap_or_default().to_string();
                    match calls.get(&("block".to_string(), tag.clone(), String::new())) {
                        Some(v) if v == "null" => Value::Null,
                        Some(v) => {
                            let (n, h) = v.split_once(' ').unwrap();
                            json!({ "number": n, "hash": h, "timestamp": "0x5f5e1000" })
                        }
                        None if tag == "finalized" => json!({
                            "number": "0x64", "hash": format!("0x{:064x}", 100), "timestamp": "0x5f5e1000"
                        }),
                        None => {
                            let n = u64::from_str_radix(tag.trim_start_matches("0x"), 16).unwrap();
                            json!({ "number": tag, "hash": format!("0x{n:064x}"), "timestamp": "0x5f5e1000" })
                        }
                    }
                }
                "eth_call" => {
                    seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let p = &req["params"];
                    // A read pinned to the fake chain's own hash of block n
                    // (0x{n:064x}) answers as a read at n; one pinned to any
                    // other hash answers by that hash.
                    let block = match &p[1] {
                        Value::String(tag) => tag.clone(),
                        pinned => {
                            let hash = pinned["blockHash"].as_str().unwrap().to_string();
                            u64::from_str_radix(hash.trim_start_matches("0x"), 16)
                                .ok()
                                .filter(|n| format!("0x{n:064x}") == hash)
                                .map_or(hash, |n| format!("0x{n:x}"))
                        }
                    };
                    let key = (
                        p[0]["to"].as_str().unwrap().to_lowercase(),
                        p[0]["data"].as_str().unwrap().to_string(),
                        block,
                    );
                    let found = calls.get(&key).cloned().unwrap_or_else(|| "0x".into());
                    if let Some(code) = found.strip_prefix("error:") {
                        let code: i64 = code.parse().unwrap();
                        return json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": "refused" } });
                    }
                    json!(found)
                }
                _ => {
                    return json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": "no" } });
                }
            };
            json!({ "jsonrpc": "2.0", "id": id, "result": result })
        }
        type Shared = (
            Answers,
            Batches,
            Arc<std::sync::atomic::AtomicUsize>,
            u64,
            Option<Arc<Due>>,
        );
        async fn handle(
            State((calls, batches, seen, delay_ms, due)): State<Shared>,
            Json(body): Json<Value>,
        ) -> axum::response::Response {
            if matches!(
                batches,
                Batches::LateHeaders | Batches::FastFirstHeader | Batches::StalledWithSlowSingles
            ) {
                let historical_batch = body
                    .as_array()
                    .is_some_and(|r| r[0]["method"] == "eth_getBlockByNumber");
                if historical_batch && matches!(batches, Batches::StalledWithSlowSingles) {
                    due.unwrap().wait(62_000).await;
                    return StatusCode::GATEWAY_TIMEOUT.into_response();
                }
                if matches!(batches, Batches::FastFirstHeader) && !historical_batch {
                    if body["method"] == "eth_getBlockByNumber" && body["params"][0] == "0x14" {
                        due.unwrap().wait(62_000).await;
                    }
                } else if historical_batch
                    || (body["method"] == "eth_getBlockByNumber"
                        && body["params"][0] != "finalized")
                {
                    due.unwrap().wait(31_003).await;
                }
            } else if matches!(batches, Batches::StallHeaders | Batches::NullHeaders) {
                if let Some(reqs) = body
                    .as_array()
                    .filter(|r| r[0]["method"] == "eth_getBlockByNumber")
                {
                    if matches!(batches, Batches::StallHeaders) {
                        due.unwrap().wait(62_000).await;
                        return StatusCode::GATEWAY_TIMEOUT.into_response();
                    }
                    return Json(Value::Array(
                        reqs.iter()
                            .map(|r| {
                                json!({
                                    "jsonrpc": "2.0", "id":r["id"], "result":null
                                })
                            })
                            .collect(),
                    ))
                    .into_response();
                }
                if matches!(batches, Batches::NullHeaders)
                    && body["method"] == "eth_getBlockByNumber"
                    && body["params"][0] != "finalized"
                {
                    due.unwrap().wait(31_002).await;
                }
            } else if matches!(batches, Batches::SlowVenues) {
                due.unwrap().wait(31_002).await;
                return Json(json!({"jsonrpc":"2.0","id":body["id"],"result":"0x61a8"}))
                    .into_response();
            } else if matches!(batches, Batches::SlowSeeds) {
                if let Some(reqs) = body.as_array() {
                    due.unwrap()
                        .wait(if reqs.len() >= 50 { 31_001 } else { 6_000 })
                        .await;
                }
            } else if matches!(batches, Batches::StallFullBatch) {
                if body
                    .as_array()
                    .is_some_and(|requests| requests.len() == CALLS_PER_BATCH)
                {
                    due.unwrap().wait(62_000).await;
                    return StatusCode::GATEWAY_TIMEOUT.into_response();
                }
            } else if matches!(batches, Batches::SlowLarge) {
                if body.as_array().is_some_and(|requests| requests.len() >= 50) {
                    due.unwrap().wait(31_001).await;
                }
            } else if let Some(due) = due {
                let serial = matches!(body["params"][0]["to"].as_str(), Some(CREATED | OLDER));
                let batch = body.as_array().is_some_and(|requests| requests.len() >= 5)
                    && !matches!(batches, Batches::Refused);
                if serial || batch {
                    due.wait(delay_ms).await;
                }
            } else if delay_ms != 0 {
                tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
            }
            let calls = calls.lock().unwrap().clone();
            match (body, batches) {
                (Value::Array(_), Batches::Refused | Batches::FailSingleAfter(_)) => Json(json!({
                    "jsonrpc": "2.0", "id": null, "error": { "code": -32600, "message": "batches are not supported" }
                }))
                .into_response(),
                (Value::Array(_), Batches::BadRequest) => StatusCode::BAD_REQUEST.into_response(),
                (Value::Array(reqs), Batches::Upto(max)) if reqs.len() > max => {
                    StatusCode::PAYLOAD_TOO_LARGE.into_response()
                }
                (Value::Array(reqs), Batches::Geth(max)) if reqs.len() > max => Json(json!([{
                    "jsonrpc": "2.0", "id": reqs[0]["id"], "error": { "code": -32600, "message": "batch too large" }
                }]))
                .into_response(),
                (Value::Array(reqs), Batches::UnrequestedHeader) => {
                    let mut replies:Vec<_> = reqs.iter().map(|r| answer(&calls, r, &seen)).collect();
                    replies.push(json!({"jsonrpc":"2.0","id":99,"result":{
                        "number":"0x65","hash":header(101).hash,"timestamp":"0x5f5e1000"
                    }}));
                    Json(Value::Array(replies)).into_response()
                }
                (Value::Array(reqs), _) => {
                    Json(Value::Array(reqs.iter().map(|r| answer(&calls, r, &seen)).collect())).into_response()
                }
                (_, Batches::FailSingleAfter(n)) if seen.load(std::sync::atomic::Ordering::SeqCst) >= n => StatusCode::BAD_GATEWAY.into_response(),
                (one, _) => Json(answer(&calls, &one, &seen)).into_response(),
            }
        }
        let app = axum::Router::new()
            .route("/", post(handle))
            .with_state((calls, batches, seen, delay_ms, due));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        format!("http://{addr}")
    }

    #[tokio::test(start_paused = true)]
    async fn curation_runs_even_when_creation_reaches_the_idle_cutoff() {
        use std::time::Duration;
        admission::solo(Duration::from_secs(60), async {
            let start = tokio::time::Instant::now();
            let (seeds, repair) = optional_reads(std::future::pending::<()>(), async {
                tokio::time::sleep(Duration::from_secs(15)).await;
            })
            .await;
            assert_eq!(start.elapsed(), Duration::from_secs(59));
            assert_eq!((seeds, repair), (None, Some(())));
            Ok(())
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn late_header_batch_can_win_and_a_stalled_one_is_skipped_on_retry() {
        use std::time::Duration;
        for mode in [
            Batches::LateHeaders,
            Batches::FastFirstHeader,
            Batches::StalledWithSlowSingles,
        ] {
            let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
                return;
            };
            hint_read(&pool, 0, OLDER, 10, &header(10).hash).await;
            hint_read(&pool, 1, CREATED, 20, &header(20).hash).await;
            let due = Arc::new(Due::default());
            let url = timed_rpc(
                Arc::new(std::sync::Mutex::new(gate_calls(100))),
                mode,
                Arc::default(),
                0,
                Some(due.clone()),
            )
            .await;
            let http = crate::http::Outbound::for_tests();
            let rpc = Rpc::at(&http, &url);
            let single_first = AtomicBool::new(false);
            for pass in 0..2 {
                let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
                *due.0.lock().unwrap() = Some(tx);
                let steps = match (mode, pass) {
                    // Start the fallback at 30 s, then let the batch win.
                    (Batches::LateHeaders | Batches::FastFirstHeader, _) => [30_001, 1_003],
                    // Neither request can answer in the first idle window.
                    (_, 0) => [30_001, 30_001],
                    // The retry gets two independent, validated replies.
                    _ => [31_004, 31_004],
                };
                let mut advances = steps.into_iter();
                let (result, elapsed) = held_clock(
                    &mut rx,
                    |_, _| {
                        Duration::from_millis(
                            advances.next().expect("unexpected extra header read"),
                        )
                    },
                    admission::solo(
                        Duration::from_secs(60),
                        gate_with_retry(POLYGON, &pool, &rpc, None, &single_first),
                    ),
                )
                .await;
                assert_eq!(elapsed, Duration::from_millis(steps.iter().sum()));
                let saved: bool = sqlx::query_scalar(
                    "SELECT EXISTS(SELECT 1 FROM shop.collection_walk WHERE network='matic')",
                )
                .fetch_one(&pool)
                .await
                .unwrap();
                if matches!(mode, Batches::StalledWithSlowSingles) && pass == 0 {
                    assert!(result.unwrap_err().to_string().contains("no progress"));
                    assert!(!saved && single_first.load(Ordering::Relaxed));
                } else {
                    assert_eq!(result.unwrap(), None);
                    assert!(saved && !single_first.load(Ordering::Relaxed));
                }
            }
        }
    }

    #[tokio::test]
    async fn missing_middle_header_saves_only_the_prefix_and_retries_missing_first() {
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        hint_read(&pool, 0, OLDER, 10, &header(10).hash).await;
        hint_read(&pool, 1, CREATED, 20, &header(20).hash).await;
        hint_read(
            &pool,
            2,
            "0x00000000000000000000000000000000000000ff",
            30,
            &left_branch(),
        )
        .await;
        let calls = HashMap::from([(
            ("block".into(), "0x14".into(), String::new()),
            "null".to_owned(),
        )]);
        let url = fake_rpc(
            Arc::new(std::sync::Mutex::new(calls)),
            Batches::Upto(100),
            Arc::default(),
        )
        .await;
        let http = crate::http::Outbound::for_tests();
        let rpc = Rpc::at(&http, &url);
        assert_eq!(
            revalidate_reads(&pool, &rpc, HEIGHTS_PER_GATE)
                .await
                .unwrap(),
            0
        );
        assert!(
            revalidate_reads(&pool, &rpc, HEIGHTS_PER_GATE)
                .await
                .is_err()
        );
        let through: i64 = sqlx::query_scalar(
            "SELECT checked_through FROM shop.collection_walk WHERE network='matic'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(through, 10);
        let saved: i64 =
            sqlx::query_scalar("SELECT count(*) FROM shop.collection_hint WHERE finalized")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(saved, 3);
    }

    #[tokio::test]
    async fn header_revalidation_admits_stalled_batches_and_slow_null_fallbacks() {
        use std::time::Duration;
        for (mode, count) in [
            (Batches::StallHeaders, 2),
            (Batches::NullHeaders, 2),
            (Batches::NullHeaders, 12),
        ] {
            let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
                return;
            };
            let mut calls = gate_calls(100);
            for i in 0..count {
                let height = if count == 2 { (i + 1) * 10 } else { i + 1 };
                hint_read(
                    &pool,
                    i32::try_from(i).unwrap(),
                    &format!("0x{:040x}", i + 1),
                    height,
                    &header(height).hash,
                )
                .await;
            }
            for block in ["0x64", "latest"] {
                calls.insert(
                    call_key(V3, Factory::collectionsSizeCall {}.abi_encode(), block),
                    word(U256::from(count)),
                );
            }
            let due = Arc::new(Due::default());
            let url = timed_rpc(
                Arc::new(std::sync::Mutex::new(calls)),
                mode,
                Arc::default(),
                0,
                Some(due.clone()),
            )
            .await;
            let http = crate::http::Outbound::for_tests();
            let rpc = Rpc::at(&http, &url);
            let mut elapsed = Duration::ZERO;
            for pass in 1..=if count == 2 { 2 } else { 4 } {
                let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
                *due.0.lock().unwrap() = Some(tx);
                let (result, spent) = held_clock(
                    &mut rx,
                    |_, _| {
                        Duration::from_millis(if matches!(mode, Batches::StallHeaders) {
                            30_001
                        } else {
                            31_003
                        })
                    },
                    admission::solo(Duration::from_secs(60), gate(POLYGON, &pool, &rpc, None)),
                )
                .await;
                assert_eq!(result.unwrap(), None);
                elapsed += spent;
                let through: Option<i64> = sqlx::query_scalar(
                    "SELECT checked_through FROM shop.collection_walk WHERE network='matic'",
                )
                .fetch_one(&pool)
                .await
                .unwrap();
                assert_eq!(through, (count > 2).then_some(pass * 3));
                let saved: i64 =
                    sqlx::query_scalar("SELECT count(*) FROM shop.collection_hint WHERE finalized")
                        .fetch_one(&pool)
                        .await
                        .unwrap();
                assert_eq!(saved, i64::try_from(count).unwrap());
            }
            if count > 2 {
                assert!(elapsed > Duration::from_secs(300));
            }
        }
    }

    #[tokio::test]
    async fn split_seed_page_can_save_after_forty_five_seconds() {
        use std::time::Duration;
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        bind_collections_cursor(&pool, 137).await;
        sqlx::query("UPDATE shop.chain_cursor SET last_block=100, last_block_hash=$1 WHERE indexer='collections'")
            .bind(header(100).hash).execute(&pool).await.unwrap();
        let mut calls = HashMap::new();
        let addresses: Vec<_> = (1..=20).map(|i| format!("0x{i:040x}")).collect();
        for address in &addresses {
            creation_answers(&mut calls, address, "0x64", "Read");
        }
        sqlx::query("INSERT INTO shop.collection_event(network,block_number,log_index,block_time,kind,contract_address)
                SELECT 'matic',99,i::int,10,'proxy_created',a FROM unnest($1::text[]) WITH ORDINALITY AS t(a,i)")
                .bind(addresses).execute(&pool).await.unwrap();
        let due = Arc::new(Due::default());
        let url = timed_rpc(
            Arc::new(std::sync::Mutex::new(calls)),
            Batches::SlowSeeds,
            Arc::default(),
            0,
            Some(due.clone()),
        )
        .await;
        let http = crate::http::Outbound::for_tests();
        let rpc = Rpc::at(&http, &url);
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        *due.0.lock().unwrap() = Some(tx);
        let mut steps = [30_001, 10_001, 6_001, 6_001, 18_001, 6_001, 6_001].into_iter();
        let (result, elapsed) = held_clock(
            &mut rx,
            |_, _| Duration::from_millis(steps.next().unwrap()),
            admission::solo(Duration::from_secs(60), async {
                admission::optional(
                    Duration::from_secs(120),
                    Duration::from_secs(30),
                    read_seeds(&pool, &rpc, Unread::All),
                )
                .await
                .unwrap()
            }),
        )
        .await;
        assert!(elapsed > Duration::from_secs(45));
        assert_eq!(result.unwrap(), 20);
    }

    #[tokio::test]
    async fn validated_venue_reads_renew_solo_idle() {
        use super::super::sales_index;
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let due = Arc::new(Due::default());
        let url = timed_rpc(
            Arc::default(),
            Batches::SlowVenues,
            Arc::default(),
            0,
            Some(due.clone()),
        )
        .await;
        let http = crate::http::Outbound::for_tests();
        let rpc = Rpc::at(&http, &url);
        let checks = on_replies(
            &[&due],
            admission::solo(
                std::time::Duration::from_secs(60),
                sales_index::check_venues(&rpc, &pool, sales_index::POLYGON),
            ),
        )
        .await
        .unwrap();
        assert_eq!(checks.len(), 2);
    }

    #[tokio::test]
    async fn stalled_full_factory_batch_splits_before_solo_idle_timeout() {
        factory_split_admission(Batches::StallFullBatch, &[30_001]).await;
    }

    #[tokio::test]
    async fn slow_successful_batches_split_twice_before_solo_idle_timeout() {
        // The first quarter commits after the first two timeouts. That
        // renews idle before the second half gets its own fallback.
        factory_split_admission(Batches::SlowLarge, &[30_001, 10_001, 20_001]).await;
    }

    async fn factory_split_admission(batches: Batches, steps: &[u64]) {
        use std::time::Duration;
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
            return;
        };
        let (v2, v3) = (FACTORIES[0].0, FACTORIES[1].0);
        let size = Factory::collectionsSizeCall {}.abi_encode();
        let mut calls = HashMap::new();
        for block in ["0x64", "latest"] {
            calls.insert(call_key(v2, size.clone(), block), word(U256::from(100)));
            calls.insert(call_key(v3, size.clone(), block), word(U256::ZERO));
        }
        for i in 0..100 {
            calls.insert(
                call_key(v2, nth(i), "0x64"),
                addr(&format!("0x{:040x}", 0x1000 + i)),
            );
        }
        let due = Arc::new(Due::default());
        let url = timed_rpc(
            Arc::new(std::sync::Mutex::new(calls)),
            batches,
            Arc::default(),
            0,
            Some(due.clone()),
        )
        .await;
        let http = crate::http::Outbound::for_tests();
        let rpc = Rpc::at(&http, &url);
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        *due.0.lock().unwrap() = Some(tx);
        // Each delayed request announces its actual reply time. Advance
        // only to the next timeout, leaving that reply outstanding.
        let mut advances = steps.iter();
        let (result, elapsed) = held_clock(
            &mut rx,
            |_, at| {
                let step =
                    Duration::from_millis(*advances.next().expect("unexpected delayed batch"));
                assert!(tokio::time::Instant::now() + step < at);
                step
            },
            admission::solo(Duration::from_secs(60), gate(POLYGON, &pool, &rpc, None)),
        )
        .await;
        assert_eq!(result.unwrap(), None);
        assert_eq!(elapsed, Duration::from_millis(steps.iter().sum()));
        let saved: i64 =
            sqlx::query_scalar("SELECT count(*) FROM shop.collection_hint WHERE finalized")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(saved, 100);
    }

    // A production-duration replay of the old fixed timeout and the solo
    // progress policy, against the same list on independent databases.
    #[tokio::test]
    #[ignore = "runs delayed RPC fixtures for several minutes on scratch PostgreSQL"]
    async fn slow_factory_gate_deadline_comparison() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::time::{Duration, Instant};

        async fn exercise(batches: Batches, delay_ms: u64, progress: bool, expect_retry: bool) {
            let pool = crate::db::scratch::isolated_pool(2)
                .await
                .expect("scratch PostgreSQL");
            let (v2, v3) = (FACTORIES[0].0, FACTORIES[1].0);
            let size = Factory::collectionsSizeCall {}.abi_encode();
            let mut calls = HashMap::new();
            let total = if expect_retry { 200_u64 } else { 1_000_u64 };
            for block in ["0x64", "latest"] {
                calls.insert(call_key(v2, size.clone(), block), word(U256::from(total)));
                calls.insert(call_key(v3, size.clone(), block), word(U256::ZERO));
            }
            for i in 0..total {
                calls.insert(
                    call_key(v2, nth(i), "0x64"),
                    addr(&format!("0x{:040x}", 0x1000 + i)),
                );
            }
            let url = delayed_rpc(
                Arc::new(std::sync::Mutex::new(calls)),
                batches,
                Arc::default(),
                delay_ms,
            )
            .await;
            let http = crate::http::Outbound::for_tests();
            let sent = AtomicUsize::new(0);
            let rpc = Rpc::at(&http, &url).counting(&sent);
            let idle = Duration::from_secs(60);
            for attempt in 1..=2 {
                let start = Instant::now();
                let check = gate(POLYGON, &pool, &rpc, None);
                let verdict = if progress {
                    admission::solo(idle, check).await
                } else {
                    tokio::time::timeout(idle, check)
                        .await
                        .unwrap_or_else(|_| Err(anyhow::anyhow!("fixed deadline")))
                };
                let elapsed = start.elapsed();
                let rows: Vec<(i32, String)> = sqlx::query_as(
                    "SELECT idx, address FROM shop.collection_hint WHERE finalized ORDER BY idx",
                )
                .fetch_all(&pool)
                .await
                .unwrap();
                eprintln!(
                    "factory replay: {batches:?} delay_ms={delay_ms} progress={progress} attempt={attempt} elapsed={elapsed:?} http={} rows={} verdict={verdict:?}",
                    sent.swap(0, Ordering::Relaxed),
                    rows.len()
                );
                for (i, (idx, address)) in rows.iter().enumerate() {
                    assert_eq!(usize::try_from(*idx).unwrap(), i);
                    assert_eq!(address, &format!("0x{:040x}", 0x1000 + i));
                }
                if expect_retry && attempt == 1 {
                    assert!(verdict.unwrap_err().to_string().contains("total limit"));
                    assert!(!rows.is_empty() && rows.len() < total as usize);
                    continue;
                }
                if progress {
                    assert_eq!(verdict.unwrap(), None);
                    assert_eq!(rows.len(), total as usize);
                    break;
                }
                if matches!(verdict, Ok(None)) {
                    assert_eq!(rows.len(), total as usize);
                    break;
                }
                assert!(verdict.unwrap_err().to_string().contains("fixed deadline"));
            }
        }
        let profiles = [
            (Batches::Upto(100), 0),
            (Batches::Upto(100), 3000),
            (Batches::Upto(100), 4500),
            (Batches::Upto(100), 13000),
            (Batches::Refused, 75),
        ];
        futures::future::join_all(
            profiles
                .into_iter()
                .flat_map(|(batches, delay)| {
                    [false, true].map(|progress| exercise(batches, delay, progress, false))
                })
                .chain([exercise(Batches::Refused, 1600, true, true)]),
        )
        .await;
    }

    /// The fake chain's header at `number`, as the gate reads the finalized one.
    fn final_at(number: u64) -> BlockHeader {
        BlockHeader {
            number,
            hash: format!("0x{number:064x}"),
            timestamp: 0,
        }
    }

    fn call_key(to: &str, data: Vec<u8>, block: &str) -> (String, String, String) {
        (
            to.to_string(),
            format!("0x{}", hex::encode(data)),
            block.to_string(),
        )
    }

    fn word(v: impl SolValue) -> String {
        format!("0x{}", hex::encode(v.abi_encode()))
    }

    fn nth(i: u64) -> Vec<u8> {
        Factory::collectionsCall {
            index: U256::from(i),
        }
        .abi_encode()
    }

    fn addr(a: &str) -> String {
        word(a.parse::<Address>().unwrap())
    }

    /// The gate reads each list index once at the finalized block and the
    /// newer ones at the latest block until they are final; an index whose
    /// answer is missing fails the attempt and is read again, never skipped.
    /// No creation state is read for a listed collection the walk has not
    /// created, even one the finalized block answers for.
    #[tokio::test]
    async fn the_gate_reads_the_factory_lists() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let (v2, v3) = (FACTORIES[0].0, FACTORIES[1].0);
        let a = "0x00000000000000000000000000000000000000a1";
        let b = "0x00000000000000000000000000000000000000b2";
        let c = "0x00000000000000000000000000000000000000c3";
        let p = "0x00000000000000000000000000000000000000e5";
        let size = Factory::collectionsSizeCall {}.abi_encode();
        let mut calls = HashMap::new();
        for block in ["0x64", "latest"] {
            calls.insert(call_key(v2, size.clone(), block), word(U256::from(2)));
        }
        calls.insert(call_key(v3, size.clone(), "0x64"), word(U256::from(1)));
        calls.insert(call_key(v3, size.clone(), "latest"), word(U256::from(2)));
        calls.insert(call_key(v2, nth(0), "0x64"), addr(a));
        calls.insert(call_key(v3, nth(0), "0x64"), addr(b));
        calls.insert(call_key(v3, nth(1), "latest"), addr(p));
        for (call, answer) in [
            (
                Collection::nameCall {}.abi_encode(),
                word("Alpha".to_string()),
            ),
            (
                Collection::symbolCall {}.abi_encode(),
                word("ALP".to_string()),
            ),
            (Collection::creatorCall {}.abi_encode(), addr(CREATOR)),
            (Collection::isApprovedCall {}.abi_encode(), word(false)),
            (Collection::isEditableCall {}.abi_encode(), word(true)),
        ] {
            calls.insert(call_key(a, call, "0x64"), answer);
        }
        let calls = Arc::new(std::sync::Mutex::new(calls));
        let seen = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let url = fake_rpc(calls.clone(), Batches::Upto(100), seen.clone()).await;
        let http = crate::http::Outbound::for_tests();
        let rpc = Rpc::at(&http, &url);
        let hints = || async {
            sqlx::query_as::<_, (String, i32, String, bool)>(
                "SELECT factory, idx, address, finalized FROM shop.collection_hint ORDER BY address",
            )
            .fetch_all(&pool)
            .await
            .unwrap()
        };
        // v2's index 1 does not answer: the attempt fails, the read hints stay.
        let err = gate(POLYGON, &pool, &rpc, None).await.unwrap_err();
        assert!(format!("{err:#}").contains(&format!("{v2}[1]")), "{err:#}");
        let seeded: i64 = sqlx::query_scalar("SELECT count(*) FROM shop.collection_seed")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(seeded, 0, "nothing past a list it could not read whole");
        calls
            .lock()
            .unwrap()
            .insert(call_key(v2, nth(1), "0x64"), addr(c));
        assert_eq!(gate(POLYGON, &pool, &rpc, None).await.unwrap(), None);
        assert_eq!(
            hints().await,
            vec![
                (v2.into(), 0, a.into(), true),
                (v3.into(), 0, b.into(), true),
                (v2.into(), 1, c.into(), true),
                (v3.into(), 1, p.into(), false),
            ]
        );
        let seeds: Vec<(String, String, String, String, bool, bool, i64)> = sqlx::query_as(
            "SELECT contract_address, name, symbol, creator, is_approved, is_editable, read_block FROM shop.collection_seed",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(
            seeds,
            vec![],
            "creation reads wait for the walk to create each collection"
        );

        // The provisional index is read again at every refresh; a reorg put
        // another collection there, and the finalized block reaches it.
        let d = "0x00000000000000000000000000000000000000d4";
        calls
            .lock()
            .unwrap()
            .insert(call_key(v3, nth(1), "latest"), addr(d));
        assert_eq!(
            refresh_hints(POLYGON, &pool, &rpc, &final_at(100))
                .await
                .unwrap()
                .added,
            1,
            "d, provisional"
        );
        calls
            .lock()
            .unwrap()
            .insert(call_key(v3, size.clone(), "0x64"), word(U256::from(2)));
        calls
            .lock()
            .unwrap()
            .insert(call_key(v3, nth(1), "0x64"), addr(d));
        assert_eq!(
            refresh_hints(POLYGON, &pool, &rpc, &final_at(100))
                .await
                .unwrap()
                .added,
            1,
            "d made final"
        );
        assert_eq!(
            hints()
                .await
                .into_iter()
                .filter(|h| h.0 == v3)
                .collect::<Vec<_>>(),
            vec![
                (v3.into(), 0, b.into(), true),
                (v3.into(), 1, d.into(), true),
                (v3.into(), 1, p.into(), false)
            ],
            "the address the reorg replaced stays a provisional hint"
        );
        // Every list final up to the finalized block: only the four sizes.
        let before = seen.load(std::sync::atomic::Ordering::SeqCst);
        assert_eq!(
            refresh_hints(POLYGON, &pool, &rpc, &final_at(100))
                .await
                .unwrap()
                .added,
            0
        );
        assert_eq!(seen.load(std::sync::atomic::Ordering::SeqCst) - before, 4);
    }

    /// A fresh node's lists are read over several attempts, at most
    /// [`HINT_READS_PER_REFRESH`] indexes each, the attempt waiting until
    /// they are whole; what a refresh read is kept even when an index in it
    /// is refused.
    #[tokio::test]
    async fn long_lists_are_read_over_several_attempts() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let (v2, v3) = (FACTORIES[0].0, FACTORIES[1].0);
        let total = HINT_READS_PER_REFRESH as u64 + 200;
        let size = Factory::collectionsSizeCall {}.abi_encode();
        let mut calls = HashMap::new();
        for block in ["0x64", "latest"] {
            calls.insert(call_key(v2, size.clone(), block), word(U256::from(total)));
            calls.insert(call_key(v3, size.clone(), block), word(U256::ZERO));
        }
        for i in 0..total {
            let a = format!("0x{:040x}", 0x1000 + i);
            calls.insert(call_key(v2, nth(i), "0x64"), addr(&a));
        }
        calls.insert(call_key(v2, nth(450), "0x64"), "error:-32005".into());
        let calls = Arc::new(std::sync::Mutex::new(calls));
        let url = fake_rpc(calls.clone(), Batches::Upto(100), Arc::default()).await;
        let http = crate::http::Outbound::for_tests();
        let rpc = Rpc::at(&http, &url);
        let count = || async {
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM shop.collection_hint")
                .fetch_one(&pool)
                .await
                .unwrap()
        };
        let err = gate(POLYGON, &pool, &rpc, None).await.unwrap_err();
        assert!(
            format!("{err:#}").contains(&format!("{v2}[450]")),
            "{err:#}"
        );
        assert_eq!(
            count().await,
            HINT_READS_PER_REFRESH as i64 - 1,
            "the chunks around it kept"
        );
        calls.lock().unwrap().insert(
            call_key(v2, nth(450), "0x64"),
            addr(&format!("0x{:040x}", 0x1000 + 450)),
        );
        assert_eq!(
            gate(POLYGON, &pool, &rpc, None).await.unwrap(),
            None,
            "201 left: one attempt"
        );
        assert_eq!(count().await, total as i64);

        let fresh = crate::db::scratch::isolated_pool(2).await.unwrap();
        let waiting = gate(POLYGON, &fresh, &rpc, None).await.unwrap();
        assert_eq!(
            waiting.as_deref(),
            Some("collections matic: 200 factory list indexes still to read")
        );
        assert_eq!(gate(POLYGON, &fresh, &rpc, None).await.unwrap(), None);
    }

    /// A size no list reaches fails the refresh at once, before any index
    /// is enumerated or read.
    #[tokio::test]
    async fn an_implausible_list_size_fails_without_reading() {
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
            return;
        };
        let size = Factory::collectionsSizeCall {}.abi_encode();
        for huge in [
            U256::from(u64::MAX),
            U256::from(MAX_LIST_SIZE) + U256::from(1),
        ] {
            let mut calls = HashMap::new();
            for (f, _) in FACTORIES {
                for block in ["0x64", "latest"] {
                    calls.insert(call_key(f, size.clone(), block), word(huge));
                }
            }
            let seen = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let url = fake_rpc(
                Arc::new(std::sync::Mutex::new(calls)),
                Batches::Upto(100),
                seen.clone(),
            )
            .await;
            let http = crate::http::Outbound::for_tests();
            let started = std::time::Instant::now();
            let err = refresh_hints(POLYGON, &pool, &Rpc::at(&http, &url), &final_at(100))
                .await
                .unwrap_err();
            assert!(started.elapsed() < std::time::Duration::from_secs(2));
            assert!(format!("{err:#}").contains("past 1000000"), "{err:#}");
            assert_eq!(
                seen.load(std::sync::atomic::Ordering::SeqCst),
                4,
                "the sizes alone"
            );
        }
    }

    /// The final indexes of both lists come before any provisional one, and
    /// a provisional tail longer than one refresh never holds the attempt
    /// back once the lists are final: consecutive gates walk.
    #[tokio::test]
    async fn a_long_provisional_tail_never_holds_the_walk() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let (v2, v3) = (FACTORIES[0].0, FACTORIES[1].0);
        let size = Factory::collectionsSizeCall {}.abi_encode();
        let tail = HINT_READS_PER_REFRESH as u64 + 1;
        let mut calls = HashMap::new();
        calls.insert(call_key(v2, size.clone(), "0x64"), word(U256::from(600)));
        calls.insert(
            call_key(v2, size.clone(), "latest"),
            word(U256::from(600 + tail)),
        );
        calls.insert(call_key(v3, size.clone(), "0x64"), word(U256::from(600)));
        calls.insert(call_key(v3, size.clone(), "latest"), word(U256::from(600)));
        for i in 0..600 {
            calls.insert(
                call_key(v2, nth(i), "0x64"),
                addr(&format!("0x{:040x}", 0x1000 + i)),
            );
            calls.insert(
                call_key(v3, nth(i), "0x64"),
                addr(&format!("0x{:040x}", 0x9000 + i)),
            );
        }
        for i in 600..600 + tail {
            calls.insert(
                call_key(v2, nth(i), "latest"),
                addr(&format!("0x{:040x}", 0x1000 + i)),
            );
        }
        let url = fake_rpc(
            Arc::new(std::sync::Mutex::new(calls)),
            Batches::Upto(100),
            Arc::default(),
        )
        .await;
        let http = crate::http::Outbound::for_tests();
        let rpc = Rpc::at(&http, &url);
        let first = refresh_hints(POLYGON, &pool, &rpc, &final_at(100))
            .await
            .unwrap();
        assert_eq!(
            (first.remaining, first.provisional_unread),
            (200, tail as usize),
            "v2's 600 and 400 of v3's: every final read before a provisional one"
        );
        let second = refresh_hints(POLYGON, &pool, &rpc, &final_at(100))
            .await
            .unwrap();
        assert_eq!(
            (second.remaining, second.provisional_unread),
            (0, tail as usize - 800)
        );
        for _ in 0..2 {
            assert_eq!(
                gate(POLYGON, &pool, &rpc, None).await.unwrap(),
                None,
                "the final lists are whole"
            );
        }
        let provisional: i64 =
            sqlx::query_scalar("SELECT count(*) FROM shop.collection_hint WHERE NOT finalized")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(provisional, HINT_READS_PER_REFRESH as i64);
        let seeded: i64 = sqlx::query_scalar("SELECT count(*) FROM shop.collection_seed")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(seeded, 0, "no code anywhere: nothing seeded");
    }

    /// Holes are counted below the finalized size the endpoint answers now:
    /// a final row stored past it (read through an endpoint that was ahead)
    /// does not hide a hole below it.
    #[tokio::test]
    async fn a_lagging_endpoint_still_reads_the_holes_below_its_size() {
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
            return;
        };
        let (v2, v3) = (FACTORIES[0].0, FACTORIES[1].0);
        sqlx::query(
            "INSERT INTO shop.collection_hint (network, factory, idx, address, finalized) \
             VALUES ('matic', $1, 1, '0x00000000000000000000000000000000000000b1', true)",
        )
        .bind(v2)
        .execute(&pool)
        .await
        .unwrap();
        let size = Factory::collectionsSizeCall {}.abi_encode();
        let a = "0x00000000000000000000000000000000000000a0";
        let mut calls = HashMap::new();
        for block in ["0x64", "latest"] {
            calls.insert(call_key(v2, size.clone(), block), word(U256::from(1)));
            calls.insert(call_key(v3, size.clone(), block), word(U256::ZERO));
        }
        calls.insert(call_key(v2, nth(0), "0x64"), addr(a));
        let url = fake_rpc(
            Arc::new(std::sync::Mutex::new(calls)),
            Batches::Upto(100),
            Arc::default(),
        )
        .await;
        let http = crate::http::Outbound::for_tests();
        let refreshed = refresh_hints(POLYGON, &pool, &Rpc::at(&http, &url), &final_at(100))
            .await
            .unwrap();
        assert_eq!((refreshed.added, refreshed.remaining), (1, 0));
        let read: bool = sqlx::query_scalar(
            "SELECT finalized FROM shop.collection_hint WHERE factory = $1 AND idx = 0 AND address = $2",
        )
        .bind(v2)
        .bind(a)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(read);
    }

    /// An endpoint that does not take batches is asked each call alone; one
    /// that refuses a large batch is sent halves; a call refused with an
    /// error keeps its code, a call that returned nothing is no answer.
    #[tokio::test]
    async fn calls_adapt_to_the_endpoints_batches() {
        let to = "0x00000000000000000000000000000000000000a1";
        let name = Collection::nameCall {}.abi_encode();
        let symbol = Collection::symbolCall {}.abi_encode();
        let mut answers = HashMap::new();
        answers.insert(
            call_key(to, name.clone(), "latest"),
            word("Alpha".to_string()),
        );
        answers.insert(
            call_key(to, symbol.clone(), "latest"),
            "error:-32005".to_string(),
        );
        let answers = Arc::new(std::sync::Mutex::new(answers));
        let http = crate::http::Outbound::for_tests();
        let calls: Vec<(String, Vec<u8>)> = [
            &name,
            &symbol,
            &name,
            &name,
            &Collection::creatorCall {}.abi_encode(),
        ]
        .into_iter()
        .map(|d| (to.to_string(), d.clone()))
        .collect();
        for batches in [
            Batches::Refused,
            Batches::Upto(2),
            Batches::Upto(100),
            Batches::BadRequest,
            Batches::Geth(2),
        ] {
            let seen = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let url = fake_rpc(answers.clone(), batches, seen.clone()).await;
            let got = eth_calls(&Rpc::at(&http, &url), &calls, &json!("latest"))
                .await
                .unwrap();
            let alpha = Ok(Some("Alpha".to_string().abi_encode()));
            assert_eq!(
                got,
                vec![alpha.clone(), Err(-32005), alpha.clone(), alpha, Ok(None)],
                "{batches:?}"
            );
            assert_eq!(
                seen.load(std::sync::atomic::Ordering::SeqCst),
                calls.len(),
                "each call answered once"
            );
            assert_eq!(refusals(&got), Some((1, -32005)));
        }
    }

    #[tokio::test]
    async fn unvalidated_envelopes_do_not_extend_the_solo_gate() {
        let to = FACTORIES[0].0;
        let calls = HashMap::from([(call_key(to, nth(0), "latest"), addr(to))]);
        let url = fake_rpc(
            Arc::new(std::sync::Mutex::new(calls)),
            Batches::Refused,
            Arc::default(),
        )
        .await;
        let http = crate::http::Outbound::for_tests();
        let rpc = Rpc::at(&http, &url);
        admission::solo(std::time::Duration::from_secs(60), async {
            let results = eth_calls(&rpc, &[(to.to_owned(), nth(0))], &json!("latest")).await?;
            assert!(matches!(results.as_slice(), [Ok(Some(_))]));
            assert_eq!(admission::last_step(), "start");
            Ok(())
        })
        .await
        .unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn a_slow_response_reserves_time_to_save_before_the_next_request() {
        let start = tokio::time::Instant::now();
        let deadline = start + READ_FLUSH_AFTER;
        tokio::time::advance(std::time::Duration::from_secs(1)).await;
        assert!(!flush_due(deadline, start));
        tokio::time::advance(std::time::Duration::from_millis(28_900)).await;
        assert!(flush_due(deadline, start));
        assert!(tokio::time::Instant::now() < deadline);
    }

    #[tokio::test]
    async fn invalid_fallback_headers_cannot_refresh_the_gate() {
        let http = crate::http::Outbound::for_tests();
        for (batches, reply) in [
            (Batches::Refused, format!("0x65 0x{:064x}", 101)),
            (Batches::Refused, "0x64 0x1234".to_owned()),
            (Batches::UnrequestedHeader, "0x64 0x1234".to_owned()),
        ] {
            let calls = HashMap::from([(("block".into(), "0x64".into(), String::new()), reply)]);
            let url = fake_rpc(
                Arc::new(std::sync::Mutex::new(calls)),
                batches,
                Arc::default(),
            )
            .await;
            let rpc = Rpc::at(&http, &url);
            admission::solo(std::time::Duration::from_secs(60), async {
                assert!(
                    block_hashes(&rpc, &[100], &AtomicBool::new(false))
                        .await
                        .is_err()
                );
                assert_eq!(admission::last_step(), "start");
                Ok(())
            })
            .await
            .unwrap();
        }
    }

    #[tokio::test]
    async fn full_factory_batches_also_observe_the_flush_deadline() {
        let http = crate::http::Outbound::for_tests();
        let url = fake_rpc(
            Arc::default(),
            Batches::Upto(CALLS_PER_BATCH),
            Arc::default(),
        )
        .await;
        let rpc = Rpc::at(&http, &url);
        let input = vec![(FACTORIES[0].0.to_owned(), nth(0)); CALLS_PER_BATCH + 1];
        let requests = eth_requests(&input, &json!("latest"));
        let mut pending = PendingCalls::new(&requests);
        let mut page = Vec::new();
        pending
            .read_into(&rpc, Some(tokio::time::Instant::now()), &mut page)
            .await
            .unwrap();
        assert_eq!(page.len(), CALLS_PER_BATCH);
        page.clear();
        pending.read_into(&rpc, None, &mut page).await.unwrap();
        assert_eq!(page.len(), 1);
    }

    #[tokio::test]
    async fn a_rewind_epoch_change_between_flushes_rejects_the_second_prefix() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        bind_collections_cursor(&pool, 137).await;
        // Model the rewind epoch changing at the first commit, without a timer race.
        sqlx::raw_sql(
            "CREATE FUNCTION public.advance_epoch() RETURNS trigger LANGUAGE plpgsql AS $$
             BEGIN
               INSERT INTO shop.collection_walk (network, epoch) VALUES ('matic', 1)
               ON CONFLICT (network) DO UPDATE SET epoch = shop.collection_walk.epoch + 1;
               RETURN NULL;
             END $$;
             CREATE TRIGGER advance_epoch AFTER INSERT ON shop.collection_hint
             FOR EACH STATEMENT EXECUTE FUNCTION public.advance_epoch()",
        )
        .execute(&pool)
        .await
        .unwrap();
        let (v2, v3) = (FACTORIES[0].0, FACTORIES[1].0);
        let size = Factory::collectionsSizeCall {}.abi_encode();
        let mut calls = HashMap::new();
        for block in ["0x64", "latest"] {
            calls.insert(call_key(v2, size.clone(), block), word(U256::from(2)));
            calls.insert(call_key(v3, size.clone(), block), word(U256::ZERO));
        }
        for i in 0..2 {
            calls.insert(
                call_key(v2, nth(i), "0x64"),
                addr(&format!("0x{:040x}", 0x1000 + i)),
            );
        }
        let url = fake_rpc(
            Arc::new(std::sync::Mutex::new(calls)),
            Batches::Refused,
            Arc::default(),
        )
        .await;
        let http = crate::http::Outbound::for_tests();
        let err = refresh_hints_every(
            POLYGON,
            &pool,
            &Rpc::at(&http, &url),
            &final_at(100),
            std::time::Duration::ZERO,
        )
        .await
        .unwrap_err();
        assert!(err.to_string().contains("walk rewound"), "{err:#}");
        let saved: Vec<i32> =
            sqlx::query_scalar("SELECT idx FROM shop.collection_hint WHERE finalized")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(saved, [0]);
    }

    #[tokio::test]
    async fn a_failed_factory_fallback_saves_the_valid_prefix_before_retry() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let (v2, v3) = (FACTORIES[0].0, FACTORIES[1].0);
        let size = Factory::collectionsSizeCall {}.abi_encode();
        let mut calls = HashMap::new();
        for block in ["0x64", "latest"] {
            calls.insert(call_key(v2, size.clone(), block), word(U256::from(3)));
            calls.insert(call_key(v3, size.clone(), block), word(U256::ZERO));
        }
        for i in 0..3 {
            calls.insert(
                call_key(v2, nth(i), "0x64"),
                addr(&format!("0x{:040x}", 0x1000 + i)),
            );
        }
        let calls = Arc::new(std::sync::Mutex::new(calls));
        let http = crate::http::Outbound::for_tests();
        // Four size reads and two addresses succeed. The last request gets a 502.
        let url = fake_rpc(calls.clone(), Batches::FailSingleAfter(6), Arc::default()).await;
        let rpc = Rpc::at(&http, &url);
        let error = admission::solo(std::time::Duration::from_secs(60), async {
            let result = refresh_hints(POLYGON, &pool, &rpc, &final_at(100)).await;
            assert_eq!(admission::last_step(), "factory chunk commit");
            result
        })
        .await
        .unwrap_err();
        assert!(error.to_string().contains("eth_call"), "{error:#}");
        let saved: Vec<i32> =
            sqlx::query_scalar("SELECT idx FROM shop.collection_hint WHERE finalized ORDER BY idx")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(saved, [0, 1]);
        let seen = Arc::new(AtomicUsize::new(0));
        let url = fake_rpc(calls, Batches::Refused, seen.clone()).await;
        let retry = refresh_hints(POLYGON, &pool, &Rpc::at(&http, &url), &final_at(100))
            .await
            .unwrap();
        assert_eq!(retry.added, 1);
        assert_eq!(seen.load(Ordering::SeqCst), 5);
    }

    #[tokio::test]
    async fn fallback_flushes_resume_in_order_without_reprobing_the_batch() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let to = FACTORIES[0].0;
        let mut calls = HashMap::new();
        let mut input = Vec::new();
        for i in 0..5 {
            calls.insert(call_key(to, nth(i), "latest"), word(U256::from(i)));
            input.push((to.to_string(), nth(i)));
        }
        let requests = eth_requests(&input, &json!("latest"));
        let answers = Arc::new(std::sync::Mutex::new(calls));
        let http = crate::http::Outbound::for_tests();
        for batches in [
            Batches::Refused,
            Batches::BadRequest,
            Batches::Geth(2),
            Batches::Upto(2),
        ] {
            let url = fake_rpc(answers.clone(), batches, Arc::default()).await;
            let sends = AtomicUsize::new(0);
            let rpc = Rpc::at(&http, &url).counting(&sends);
            let expected = rpc_envelopes(&rpc, &requests).await.unwrap();
            let count = sends.swap(0, Ordering::Relaxed);
            let mut pending = PendingCalls::new(&requests);
            let mut actual = Vec::new();
            while actual.len() < requests.len() {
                let mut page = Vec::new();
                pending
                    .read_into(&rpc, Some(tokio::time::Instant::now()), &mut page)
                    .await
                    .unwrap();
                assert!(!page.is_empty() && page.len() <= 2);
                actual.extend(page);
            }
            assert_eq!(
                actual.iter().map(answer_of).collect::<Vec<_>>(),
                expected.iter().map(answer_of).collect::<Vec<_>>()
            );
            assert_eq!(sends.load(Ordering::Relaxed), count);
        }
    }

    #[tokio::test]
    async fn a_bad_hint_between_flushes_leaves_only_its_own_position_to_retry() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let (v2, v3) = (FACTORIES[0].0, FACTORIES[1].0);
        let size = Factory::collectionsSizeCall {}.abi_encode();
        let mut calls = HashMap::new();
        for block in ["0x64", "latest"] {
            calls.insert(call_key(v2, size.clone(), block), word(U256::from(3)));
            calls.insert(call_key(v3, size.clone(), block), word(U256::ZERO));
        }
        for i in [0, 2] {
            calls.insert(
                call_key(v2, nth(i), "0x64"),
                addr(&format!("0x{:040x}", 0x1000 + i)),
            );
        }
        let calls = Arc::new(std::sync::Mutex::new(calls));
        let seen = Arc::new(AtomicUsize::new(0));
        let url = fake_rpc(calls.clone(), Batches::Refused, seen.clone()).await;
        let http = crate::http::Outbound::for_tests();
        let rpc = Rpc::at(&http, &url);
        let err = refresh_hints_every(
            POLYGON,
            &pool,
            &rpc,
            &final_at(100),
            std::time::Duration::ZERO,
        )
        .await
        .unwrap_err();
        assert!(err.to_string().contains(&format!("{v2}[1]")));
        let saved: Vec<i32> =
            sqlx::query_scalar("SELECT idx FROM shop.collection_hint WHERE finalized ORDER BY idx")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(saved, [0, 2]);
        calls.lock().unwrap().insert(
            call_key(v2, nth(1), "0x64"),
            addr(&format!("0x{:040x}", 0x1001)),
        );
        seen.store(0, Ordering::SeqCst);
        let retry = refresh_hints(POLYGON, &pool, &rpc, &final_at(100))
            .await
            .unwrap();
        assert_eq!(retry.added, 1);
        assert_eq!(seen.load(Ordering::SeqCst), 5, "four sizes and one hole");
    }

    /// An endpoint of another chain is refused before anything is read.
    #[tokio::test]
    async fn the_gate_refuses_another_chain() {
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
            return;
        };
        use axum::{Json, routing::post};
        let app = axum::Router::new().route(
            "/",
            post(|Json(req): Json<Value>| async move {
                Json(json!({ "jsonrpc": "2.0", "id": req["id"], "result": "0x13882" }))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let http = crate::http::Outbound::for_tests();
        let url = format!("http://{addr}");
        let err = gate(POLYGON, &pool, &Rpc::at(&http, &url), None)
            .await
            .unwrap_err();
        assert!(format!("{err:#}").contains("chain"), "{err:#}");
        let hints: i64 = sqlx::query_scalar("SELECT count(*) FROM shop.collection_hint")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(hints, 0);
    }

    /// The curation fixture: the transactions behind the real logs' curation
    /// kinds, the times of the blocks the subgraph curated in, and the
    /// subgraph's curations of `CREATED` and `OLDER`.
    pub(in crate::market) fn curation_fixture() -> Value {
        serde_json::from_str(include_str!(concat!(
            env!("DCL_ONE_ROOT"),
            "/services/catalyst/tests/fixtures/shop/collections-polygon-curations.json"
        )))
        .unwrap()
    }

    /// The real logs' rows, with the fixture's block times (a block the
    /// subgraph curated in) or the block number.
    pub(in crate::market) fn curation_rows(fixture: &Value) -> Vec<CollectionEvent> {
        fixture_logs_rows(&fixture["block_times"])
    }

    pub(in crate::market) fn fixture_logs_rows(times: &Value) -> Vec<CollectionEvent> {
        fixture()
            .iter()
            .filter_map(|log| {
                let block = chain_walk::log_position(log).0;
                let time = times[block.to_string()].as_i64().unwrap_or(block);
                decode_log(POLYGON, log, time).unwrap()
            })
            .collect()
    }

    /// When a fake endpoint's delayed replies are due, told to a test that
    /// moves a paused clock to each ([`on_replies`]).
    #[derive(Default)]
    pub(in crate::market) struct Due(
        std::sync::Mutex<Option<tokio::sync::mpsc::UnboundedSender<tokio::time::Instant>>>,
    );

    impl Due {
        /// Waits `ms` on Tokio's clock, having told the test listening, if
        /// any, when the wait ends.
        pub(in crate::market) async fn wait(&self, ms: u64) {
            if ms == 0 {
                return;
            }
            let due = tokio::time::Instant::now() + std::time::Duration::from_millis(ms);
            let listening = self.0.lock().unwrap().clone();
            if let Some(listening) = listening {
                let _ = listening.send(due);
            }
            tokio::time::sleep_until(due).await;
        }
    }

    /// The collections index's cursor on `matic`, bound to `chain`: the
    /// chain a curations read names.
    pub(in crate::market) async fn bind_collections_cursor(pool: &PgPool, chain: i64) {
        sqlx::query(
            "INSERT INTO shop.chain_cursor (indexer, network, start_block, last_block, full_history, chain_id) \
             VALUES ('collections', 'matic', 0, 0, true, $1) \
             ON CONFLICT (indexer, network) DO UPDATE SET chain_id = EXCLUDED.chain_id",
        )
        .bind(chain)
        .execute(pool)
        .await
        .unwrap();
    }

    /// The fixture's rows of `collection_event_tx`: block, log index, hash,
    /// resolved, attempts.
    pub(in crate::market) async fn tx_rows(
        pool: &PgPool,
    ) -> Vec<(i64, i32, Option<String>, bool, i32)> {
        sqlx::query_as(
            "SELECT block_number, log_index, tx_hash, resolved, attempts \
             FROM shop.collection_event_tx ORDER BY 1, 2",
        )
        .fetch_all(pool)
        .await
        .unwrap()
    }

    /// A hex quantity is `0x` and hex digits: no sign, no empty digits.
    #[test]
    fn a_hex_field_takes_digits_only() {
        let v = json!({ "a": "0x1f", "b": "0x-1", "c": "0x", "d": "1f", "e": "0x+1" });
        assert_eq!(hex_field(&v, "a"), Some(31));
        for key in ["b", "c", "d", "e", "f"] {
            assert_eq!(hex_field(&v, key), None, "{key}");
        }
    }

    #[tokio::test]
    async fn a_failed_save_releases_its_locks_before_deferral() {
        use sqlx::Connection;

        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let mut writer = pool.acquire().await.unwrap();
        insert_events(
            &mut writer,
            ChainNet::Matic,
            &curation_rows(&curation_fixture()),
        )
        .await
        .unwrap();
        let positions: Vec<_> = tx_rows(&pool)
            .await
            .into_iter()
            .map(|r| (r.0, r.1))
            .collect();
        let mut retry = pool.acquire().await.unwrap();
        let mut tx = writer.begin().await.unwrap();
        let held = lock_free(&mut tx, &positions).await.unwrap();
        assert_eq!(held.len(), 5);
        assert!(lock_free(&mut retry, &positions).await.unwrap().is_empty());

        // Simulate a client-side error with the transaction still open.
        // Keep the writer checked out so no pool ping can flush a queued rollback.
        let failure = anyhow::anyhow!("failed to save");
        assert!(finish_save::<()>(tx, Err(failure)).await.is_err());
        assert_eq!(lock_free(&mut retry, &positions).await.unwrap(), held);
    }

    /// Runs `work` on a paused clock that moves only when an endpoint
    /// announces a request it holds, by what `step` makes of the instant the
    /// clock paused at and the announcement, and how far the clock moved.
    /// `work` first runs at that instant, so a deadline it takes then and an
    /// end `step` measures from the same instant agree exactly, however long
    /// the runner took to pause the clock. A blocking task in flight keeps
    /// Tokio from moving the clock itself while PostgreSQL or a loopback
    /// request does real I/O, and bounds the whole run, every held request
    /// alike, to a minute.
    pub(in crate::market) async fn held_clock<A, T>(
        announced: &mut tokio::sync::mpsc::UnboundedReceiver<A>,
        mut step: impl FnMut(tokio::time::Instant, A) -> std::time::Duration,
        work: impl std::future::Future<Output = T>,
    ) -> (T, std::time::Duration) {
        let (release, guard) = std::sync::mpsc::channel::<()>();
        let mut watchdog = tokio::task::spawn_blocking(move || {
            guard.recv_timeout(crate::shared::test_wait::HANG_GUARD)
        });
        tokio::time::pause();
        let start = tokio::time::Instant::now();
        tokio::pin!(work);
        let out = loop {
            tokio::select! {
                out = &mut work => break out,
                Some(announcement) = announced.recv() => {
                    tokio::time::advance(step(start, announcement)).await;
                }
                _ = &mut watchdog => panic!("a held request was never released"),
            }
        };
        let moved = start.elapsed();
        tokio::time::resume();
        drop(release);
        assert!(matches!(
            watchdog.await.unwrap(),
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected)
        ));
        (out, moved)
    }

    /// `work` on a [`held_clock`] that moves to each reply the endpoints'
    /// [`Due`]s announce, a tick past it: timers fire on whole milliseconds,
    /// rounded up. A reply then takes its time on that clock alone, however
    /// slow the runner.
    pub(in crate::market) async fn on_replies<T>(
        dues: &[&Due],
        work: impl std::future::Future<Output = T>,
    ) -> T {
        let (announce, mut announced) = tokio::sync::mpsc::unbounded_channel();
        for due in dues {
            *due.0.lock().unwrap() = Some(announce.clone());
        }
        let (out, _) = held_clock(
            &mut announced,
            |_, at: tokio::time::Instant| {
                (at + std::time::Duration::from_millis(1))
                    .saturating_duration_since(tokio::time::Instant::now())
            },
            // Keep SQL on the same real-time hang guard as the clock driver.
            super::super::curation_attestation::TEST_SQL_DEADLINE.scope(
                std::time::Instant::now() + crate::shared::test_wait::HANG_GUARD,
                work,
            ),
        )
        .await;
        for due in dues {
            *due.0.lock().unwrap() = None;
        }
        out
    }

    /// The chain check and the rows come from one snapshot: a reader that
    /// took its snapshot before another chain's binding and event were
    /// committed answers from that snapshot alone, never the new event
    /// under the old chain's rules.
    #[tokio::test]
    async fn the_walked_chain_and_the_rows_share_one_snapshot() {
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        bind_collections_cursor(&pool, 137).await;
        // The cursor read waits on a lock the writer holds, once the
        // reader's statement has its snapshot.
        sqlx::raw_sql(
            "ALTER TABLE shop.chain_cursor RENAME TO held_cursor; \
             CREATE FUNCTION shop.held(bigint) RETURNS bigint LANGUAGE plpgsql VOLATILE AS \
               $$ BEGIN PERFORM pg_advisory_xact_lock(2996, 481); RETURN $1; END $$; \
             CREATE VIEW shop.chain_cursor AS \
               SELECT indexer, network, shop.held(chain_id) AS chain_id FROM shop.held_cursor",
        )
        .execute(&pool)
        .await
        .unwrap();
        let mut writer = pool.begin().await.unwrap();
        sqlx::query("SELECT pg_advisory_xact_lock(2996, 481)")
            .execute(&mut *writer)
            .await
            .unwrap();
        let mut conn = pool.acquire().await.unwrap();
        let reader_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *conn)
            .await
            .unwrap();
        let reader = tokio::spawn(async move {
            curations::latest_curations(&mut conn, 137, &[CREATED.to_owned()], 10_000_000).await
        });
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                let waits: bool =
                    sqlx::query_scalar("SELECT pg_backend_pid() = ANY(pg_blocking_pids($1))")
                        .bind(reader_pid)
                        .fetch_one(&mut *writer)
                        .await
                        .unwrap();
                if waits {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the reader waits on the cursor read");
        sqlx::query(
            "UPDATE shop.held_cursor SET chain_id = 80002 WHERE indexer = 'collections' AND network = 'matic'",
        )
        .execute(&mut *writer)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO shop.collection_event (network, block_number, log_index, block_time, kind, contract_address, flag) \
             VALUES ('matic', 10000000, 1, 1, 'set_approved', $1, true)",
        )
        .bind(CREATED)
        .execute(&mut *writer)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO shop.collection_event_tx (network, block_number, log_index, tx_hash, tx_index, resolved, curator) \
             VALUES ('matic', 10000000, 1, $1, 0, true, $2)",
        )
        .bind(format!("0x{:064x}", 7))
        .bind(OLDER)
        .execute(&mut *writer)
        .await
        .unwrap();
        writer.commit().await.unwrap();
        let read = reader.await.unwrap().unwrap();
        assert_eq!(read[CREATED], curations::Newest::Uncurated, "{read:?}");
    }
    /// A rewind takes the transactions with their events.
    #[tokio::test]
    async fn a_rewind_drops_the_transactions_past_it() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let mut conn = pool.acquire().await.unwrap();
        insert_events(
            &mut conn,
            ChainNet::Matic,
            &curation_rows(&curation_fixture()),
        )
        .await
        .unwrap();
        CollectionsIndex::default()
            .rewind(&mut conn, 97_732_800)
            .await
            .unwrap();
        let left: Vec<i64> =
            sqlx::query_scalar("SELECT block_number FROM shop.collection_event_tx ORDER BY 1")
                .fetch_all(&mut *conn)
                .await
                .unwrap();
        assert_eq!(left, [97_163_148, 97_732_792, 97_732_792]);
    }

    #[tokio::test]
    async fn curation_status_registers_no_job() {
        use super::super::chain_walk::IndexSettings;
        use super::super::{MarketSettings, MarketplaceState, Settings};
        use std::sync::Arc;
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let state = |collections_enabled: bool| {
            let market = MarketSettings::default().with_indexes(IndexSettings {
                collections_enabled,
                ..IndexSettings::default()
            });
            Arc::new(MarketplaceState::new(
                pool.clone(),
                crate::http::Outbound::for_tests(),
                Settings::for_tests().with_market(market),
            ))
        };
        let names = |jobs: &crate::jobs::Jobs| -> Vec<String> {
            jobs.report().into_iter().map(|j| j.name).collect()
        };
        for collections_enabled in [true, false] {
            let worker = crate::jobs::Jobs::new().with_fleet_jobs(false);
            state(collections_enabled).spawn_index_jobs(&worker, None);
            assert!(
                !names(&worker)
                    .iter()
                    .any(|n| n == "curation-status-summary"),
                "collections index {collections_enabled}: {:?}",
                names(&worker)
            );
            worker.shutdown(std::time::Duration::from_secs(5)).await;
        }
        let api = crate::jobs::Jobs::new().with_fleet_jobs(false);
        state(true).spawn_api_jobs(&api);
        assert!(
            !names(&api).iter().any(|n| n == "curation-status-summary"),
            "{:?}",
            names(&api)
        );
        api.shutdown(std::time::Duration::from_secs(5)).await;
    }

    /// A row's settlement: resolved, curator, strict, reason, attempts.
    pub(in crate::market) type Settlement = (bool, Option<String>, bool, Option<String>, i32);

    pub(in crate::market) async fn settlement_of(
        pool: &PgPool,
        block: i64,
        log_index: i32,
    ) -> Settlement {
        sqlx::query_as(
            "SELECT resolved, curator, strict, reason, attempts FROM shop.collection_event_tx \
             WHERE network = 'matic' AND block_number = $1 AND log_index = $2",
        )
        .bind(block)
        .bind(log_index)
        .fetch_one(pool)
        .await
        .unwrap()
    }

    /// The curation fixture's events stored, each row resolved with a NULL
    /// curator before the strict rule, at its transaction's position.
    pub(in crate::market) async fn legacy_curations(pool: &PgPool, fixture: &Value) {
        let mut conn = pool.acquire().await.unwrap();
        insert_events(&mut conn, ChainNet::Matic, &curation_rows(fixture))
            .await
            .unwrap();
        let (hashes, indexes): (Vec<String>, Vec<i32>) = fixture["transactions"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(h, t)| (h.clone(), t["transactionIndex"].as_i64().unwrap() as i32))
            .unzip();
        sqlx::query(
            "UPDATE shop.collection_event_tx x SET resolved = true, curator = NULL, strict = false, \
                 reason = NULL, attempts = 0, retry_after = NULL, tx_index = u.t \
             FROM UNNEST($1::text[], $2::int[]) AS u(h, t) WHERE x.tx_hash = u.h",
        )
        .bind(&hashes)
        .bind(&indexes)
        .execute(&mut *conn)
        .await
        .unwrap();
    }

    /// A check's write requires the row as it read it: one written since
    /// (a rewind, a resolution, any change) is left alone, and nothing is
    /// counted for it.
    #[tokio::test]
    async fn a_row_written_since_the_check_read_it_is_left_alone() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let fixture = curation_fixture();
        legacy_curations(&pool, &fixture).await;
        let rows: Vec<Legacy> = sqlx::query_as(
            "SELECT block_number, log_index, tx_hash, tx_index, xmin::text AS version \
             FROM shop.collection_event_tx WHERE block_number = 97163148",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        sqlx::query(
            "UPDATE shop.collection_event_tx SET attempts = attempts WHERE block_number = 97163148",
        )
        .execute(&pool)
        .await
        .unwrap();
        for verdict in [
            Verdict::Keep,
            Verdict::Flip(Some(Unsettled::Undecodable), false),
            Verdict::Defer,
        ] {
            let done = save_recheck(&pool, &rows, &[verdict]).await.unwrap();
            assert_eq!(done, Rechecked::default(), "{verdict:?}");
            assert_eq!(
                settlement_of(&pool, 97_163_148, 413).await,
                (true, None, false, None, 0),
                "{verdict:?}"
            );
        }
    }

    #[tokio::test]
    async fn a_position_miss_cannot_clear_a_replacement_siblings_index() {
        let pool = crate::db::scratch::isolated_pool(3).await.unwrap();
        legacy_curations(&pool, &curation_fixture()).await;
        let old: Legacy = sqlx::query_as("SELECT block_number, log_index, tx_hash, tx_index, xmin::text AS version FROM shop.collection_event_tx WHERE block_number=97732792 AND log_index=9")
            .fetch_one(&pool).await.unwrap();
        let idx = old.tx_index;
        let mut tx = pool.begin().await.unwrap();
        sqlx::query("CREATE TEMP TABLE replaced ON COMMIT DROP AS SELECT * FROM shop.collection_event_tx WHERE block_number=97732792 AND log_index IN (9,10)").execute(&mut *tx).await.unwrap();
        sqlx::query("DELETE FROM shop.collection_event_tx WHERE block_number=97732792 AND log_index IN (9,10)").execute(&mut *tx).await.unwrap();
        sqlx::query("INSERT INTO shop.collection_event_tx SELECT * FROM replaced")
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.commit().await.unwrap();
        let done = save_recheck(
            &pool,
            &[old],
            &[Verdict::Flip(Some(Unsettled::OtherTx), true)],
        )
        .await
        .unwrap();
        let after:(bool,Option<i32>,Option<String>)=sqlx::query_as("SELECT resolved,tx_index,reason FROM shop.collection_event_tx WHERE block_number=97732792 AND log_index=10").fetch_one(&pool).await.unwrap();
        assert_eq!(
            (after, done.flipped),
            ((true, Some(idx), None), 0),
            "stale other_tx applied outside the chunk"
        );
    }
    #[test]
    fn missing_result_and_invalid_hash_are_malformed() {
        let expected = format!("0x{:064x}", 7);
        let explicit = reply_of(&json!({"jsonrpc":"2.0","id":0,"result":null}));
        assert!(matches!(explicit,Reply::Answer(v) if tx_answer(&v,&expected)==TxAnswer::Null));
        let missing = reply_of(&json!({"jsonrpc":"2.0","id":0}));
        let absent_reported =
            matches!(missing,Reply::Answer(v) if tx_answer(&v,&expected)==TxAnswer::Null);
        let other_reported = tx_answer(&json!({"hash":"not-a-hash"}), &expected) == TxAnswer::Other;
        assert_eq!(
            (absent_reported, other_reported),
            (false, false),
            "malformed answers reported as no_tx and other_tx"
        );
    }

    /// The attempt's row bound, for its memory.
    #[test]
    fn an_attempt_holds_twice_its_page_in_rows() {
        assert_eq!(rows_per_attempt(TXS_PER_GATE), 400);
        assert_eq!(rows_per_attempt(recheck_page(TXS_PER_GATE)), 200);
    }

    /// Each answer's class, exactly: an envelope without a result is no
    /// answer, an error is a failure, an explicit `null` is no transaction,
    /// a missing hash or one that is no transaction hash is unreadable, a
    /// valid other hash is another transaction, and the event's own hash is
    /// its own (not well-formed without a sender and an input).
    #[test]
    fn each_answer_is_classified_exactly() {
        let own = format!("0x{:064x}", 7);
        let other = format!("0x{:064x}", 8);
        assert!(matches!(
            reply_of(&json!({"jsonrpc": "2.0", "id": 0})),
            Reply::Malformed
        ));
        assert!(matches!(
            reply_of(
                &json!({"jsonrpc": "2.0", "id": 0, "error": {"code": -32000, "message": "x"}})
            ),
            Reply::Failed
        ));
        assert!(matches!(
            reply_of(&json!({"jsonrpc": "2.0", "id": 0, "result": null})),
            Reply::Answer(Value::Null)
        ));
        assert_eq!(tx_answer(&Value::Null, &own), TxAnswer::Null);
        assert_eq!(tx_answer(&json!({}), &own), TxAnswer::Unreadable);
        assert_eq!(
            tx_answer(&json!({"hash": "not-a-hash"}), &own),
            TxAnswer::Unreadable
        );
        assert_eq!(tx_answer(&json!({"hash": other}), &own), TxAnswer::Other);
        assert_eq!(tx_answer(&json!({"hash": own}), &own), TxAnswer::Own(None));
    }
}
