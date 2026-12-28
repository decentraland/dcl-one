//! A self-preview session's builder collections: the bridge hands over a launch collection's
//! complete item list; this module checks it, signs, renews and recovers the collection's read
//! grant with the session's identity, and registers each item as an off-chain `builder-preview`
//! collectible whose files are read under a private prefix. No scene sees the grant.

use alloy_core::primitives::Address;
use bevy::{
    asset::AsyncReadExt,
    ecs::system::SystemParam,
    platform::time::Instant,
    prelude::*,
    tasks::{AsyncComputeTaskPool, IoTaskPool, Task},
};
use collectibles::{
    emotes::Emote,
    smart_wearables::{scene_id, BODY_SHAPES},
    urn::builder_preview_urn,
    wearables::{scene_json_files, Wearable},
    CollectibleReplaced, CollectibleType, Collectibles,
};
use common::{
    base_domain::{self, Service},
    frame::{self, Encoding, Scale},
    gateway::Gateway,
    rpc::{RpcResultSender, RpcStreamSender},
    self_preview::{
        builder_granted_base, builder_unsigned_base, draft_hash, lowercase_uuid, SelfPreview,
        BUILDER_STORAGE_PATH,
    },
    util::{is_loopback_url, TaskCompat, TaskExt},
};
use ipfs::{
    ipfs_path::{IpfsKey, IpfsPath, IpfsType},
    ContentMap, IpfsResource,
};
use serde_json::{json, Value};
use system_bridge::{
    PreviewCollection, PreviewCollectionResult, PreviewFailureReason, PreviewItem, PreviewItemKind,
    SelfPreviewEvent, SelfPreviewEventKind, SystemApi,
};
use wallet::{
    preview_grant::{self, GrantError},
    Wallet,
};

const MAX_ITEMS: usize = 500;
const MAX_FILES: usize = 300;
const MAX_ITEM_METADATA_BYTES: usize = 64 * 1024;
const MAX_HASH: usize = 128;
const MAX_FILE_NAME: usize = 512;

/// `Issued` is set this far back, so a clock read through `Date` (whole seconds, plus latency)
/// does not put it ahead of the node's.
const ISSUED_BACK: i64 = 10;
/// A grant is signed again this long before it expires; a throttled tab's first frame back
/// still finds a live one.
const RENEW_BEFORE: i64 = 180;
/// The wait before a failed renewal or recovery is tried again.
const RENEW_RETRY: f64 = 30.0;
/// Recoveries tried after a refused read before the collection fails as unavailable.
const RECOVER_TRIES: u8 = 3;
/// Registrations of an unchanged draft at once after a file of it answered 404; past them it is
/// registered again on ever fewer repeats (every 2, 4, 8, then 16), so a file the builder never
/// stored doesn't rebuild its wearer on every poll and a late upload is still found.
const MISSING_TRIES: u8 = 3;
const MAX_MISSING_SPACING: u8 = 16;
const PROBE_BODY: usize = 1024;
const REQUEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
const MAX_THUMBNAIL_BYTES: usize = 1024 * 1024;
/// A small picture larger than this is still decoded, so padding doesn't reach the HUD.
const MAX_PASS_THROUGH_BYTES: usize = 256 * 1024;
const MAX_THUMBNAIL_SIDE: u32 = 1024;
const THUMBNAIL_SIZE: u32 = 256;

/// The builder collections of this session and their grants.
#[derive(Resource, Default)]
pub struct PreviewCollections {
    pub(super) collections: Vec<Registered>,
    tasks: Vec<GrantTask>,
    probes: Vec<ProbeTask>,
    /// Draft pictures asked for, read and decoded one at a time.
    thumbnails: Vec<ThumbnailTask>,
    account: Option<Address>,
    /// The builder's clock minus the local one, in seconds, from the last readable `Date`.
    clock_offset: Option<i64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum CollectionState {
    Signing,
    Registered,
    /// Decentraland's builder without grants: files are read unsigned and never renewed.
    Unsigned,
    /// The account changed; nothing reads until the bridge hands the collection over again.
    Stale,
    Failed(PreviewFailureReason),
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct GrantTimes {
    /// Unix seconds on the builder's clock.
    expires: i64,
    /// No renewal starts before this, on the builder's clock.
    renew_from: f64,
    /// Signed because the previous grant was refused as expired.
    after_expiry: bool,
}

pub(super) struct Registered {
    pub id: String,
    pub base_url: String,
    /// The base before this one: a read asked under it may be refused after the files moved.
    old_base: Option<String>,
    /// A read under `base_url` was refused and nothing has asked why yet.
    denied: bool,
    pub grant: Option<GrantTimes>,
    /// The complete list last handed over, kept to register again after a refused read and to
    /// answer thumbnails.
    pub items: Vec<PreviewItem>,
    /// The items the collectibles hold now.
    pub registered: Vec<Held>,
    /// Items registered again under a new hash, or dropped, after their first registration.
    pub updates: usize,
    pub state: CollectionState,
    /// Bumped by a new registration or an account change; a task of an older one is dropped.
    generation: u64,
    busy: bool,
    /// A recovery that failed on a transient error: when to try again, on the local monotonic
    /// clock, and the tries made.
    recover_retry: Option<(Instant, u8)>,
}

/// A draft the collectibles hold.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct Held {
    pub kind: PreviewItemKind,
    pub id: String,
    /// The fingerprint of the version registered, so an unchanged one is kept.
    print: u64,
    hash: String,
    /// The hash of the registration before, kept until the next one: a build of it may still be
    /// reading its files, and dropping them under it would record a failure for the urn.
    retired: Option<String>,
    /// Whether a file of this registration answered 404, read before its upload ended; only such
    /// an unchanged item is registered again on a repeat.
    failed: bool,
    /// How many times this version was registered again for a missing file.
    missing_tries: u8,
    /// Repeats that skipped it since, past `MISSING_TRIES`.
    missing_skips: u8,
    /// A wearable that carries a scene.
    smart: bool,
}

impl Held {
    pub(super) fn hash(&self) -> &str {
        &self.hash
    }

    /// Whether a repeat registers this draft, whose file answered 404, again: for its first tries
    /// or after an upload ended, then on ever fewer repeats.
    fn try_again(&mut self, uploaded: bool) -> bool {
        if uploaded {
            self.missing_tries = 0;
        }
        if self.missing_tries < MISSING_TRIES {
            return true;
        }
        self.missing_skips = self.missing_skips.saturating_add(1);
        let spacing = 2u8
            .saturating_pow(u32::from(self.missing_tries - MISSING_TRIES + 1))
            .min(MAX_MISSING_SPACING);
        if self.missing_skips < spacing {
            return false;
        }
        self.missing_skips = 0;
        true
    }

    fn hashes(&self) -> Vec<String> {
        std::iter::once(self.hash.clone())
            .chain(self.retired.clone())
            .collect()
    }
}

/// Unregisters `held`, unless another collection holds the same item: one moved between two
/// previewed collections keeps its urn, and only the files the urn no longer reads go.
/// Returns the urn it took out, if it did.
fn drop_draft(drafts: &mut Drafts, held: &Held, elsewhere: &[Held]) -> Option<String> {
    if elsewhere
        .iter()
        .any(|h| h.kind == held.kind && h.id == held.id)
    {
        let current = drafts.current_hash(held.kind, &held.id);
        for hash in held.hashes() {
            if current.as_deref() != Some(hash.as_str()) {
                drop_files(&drafts.ipfs, &hash);
            }
        }
        return None;
    }
    drafts.unregister(held.kind, &held.id, &held.hashes());
    Some(builder_preview_urn(&held.id))
}

/// The drafts every collection but the one at `at` holds.
fn held_elsewhere(collections: &[Registered], at: usize) -> Vec<Held> {
    collections
        .iter()
        .enumerate()
        // a failed collection is never listed again, so it cannot tell whether it still holds an item
        .filter(|(i, c)| *i != at && !matches!(c.state, CollectionState::Failed(_)))
        .flat_map(|(_, c)| c.registered.iter().cloned())
        .collect()
}

/// Takes every draft of the collection at `at` off whoever shows it; returns the urns taken out.
fn drop_drafts(collections: &mut [Registered], at: usize, drafts: &mut Drafts) -> Vec<String> {
    let elsewhere = held_elsewhere(collections, at);
    let entry = &mut collections[at];
    let mut dropped = Vec::new();
    for held in std::mem::take(&mut entry.registered) {
        dropped.extend(drop_draft(drafts, &held, &elsewhere));
        entry.updates += 1;
    }
    dropped
}

impl Registered {
    fn live(&self) -> bool {
        matches!(
            self.state,
            CollectionState::Registered | CollectionState::Unsigned
        )
    }

    /// The answer to the bridge: the urn of each item the collectibles hold now, which of them
    /// are smart wearables, and the urns `dropped` took out.
    fn registered_answer(&self, dropped: Vec<String>) -> PreviewCollectionResult {
        PreviewCollectionResult::Registered {
            urns: self
                .registered
                .iter()
                .map(|held| (held.id.clone(), builder_preview_urn(&held.id)))
                .collect(),
            smart: self
                .registered
                .iter()
                .filter(|held| held.smart)
                .map(|held| held.id.clone())
                .collect(),
            dropped,
        }
    }

    pub fn count(&self, kind: PreviewItemKind) -> usize {
        self.registered.iter().filter(|h| h.kind == kind).count()
    }
}

enum Purpose {
    Register(Vec<RpcResultSender<Result<PreviewCollectionResult, String>>>),
    Renew,
    /// After a read refused as expired: sign again and register the kept items again.
    Recover,
}

struct GrantTask {
    id: String,
    generation: u64,
    account: Option<Address>,
    purpose: Purpose,
    task: Task<Result<Granted, PreviewFailureReason>>,
}

struct Granted {
    base_url: String,
    grant: Option<GrantTimes>,
    clock_offset: Option<i64>,
}

#[derive(Debug, PartialEq, Eq)]
enum Probe {
    Expired,
    Invalid,
    /// The grant reads now, or the answer says nothing about it.
    Other,
    /// The node did not answer, or answered 429 or 5xx: why the read was refused is still
    /// unknown.
    NoAnswer,
}

struct ProbeTask {
    id: String,
    generation: u64,
    task: Task<Probe>,
}

/// The builder service's base URL, without a trailing slash.
pub(super) fn builder_api() -> String {
    normalised(base_domain::service(Service::BuilderApi))
}

/// `base` as a request spells it (host case, default port), so a refused read's base matches the
/// one its collection is read under.
fn normalised(base: impl AsRef<str>) -> String {
    let base = base.as_ref();
    ipfs::normalized_base(base).unwrap_or_else(|| base.trim_end_matches('/').to_owned())
}

/// The builder of the session's Decentraland deployment, which serves draft files unsigned when it
/// has no grant route. A grant is not tied to a node, so another deployment's builder gets none.
fn upstream(builder_api: &str) -> bool {
    base_domain::DECENTRALAND_DOMAINS.contains(&base_domain::get())
        && normalised(base_domain::composed_service(Service::BuilderApi)) == builder_api
}

/// A file prefix no node accepts, for a collection with no grant. Each collection has its own, so
/// moving one's files leaves the others'.
fn dead_base(builder_api: &str, collection_id: &str) -> String {
    // random per session, so no other collection can be put on it and moved with it
    static SESSION: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    let session = SESSION.get_or_init(|| uuid::Uuid::new_v4().simple().to_string());
    builder_granted_base(builder_api, &format!("-{collection_id}-{session}"))
}

/// The client of the pre-check and the probe. Natively it follows no redirect, which would carry
/// the signature or the grant wherever it points; on the web the browser follows them, and
/// [`signs_for`] keeps both to the page's own node or Decentraland's builder.
#[cfg_attr(not(target_arch = "wasm32"), allow(unused_variables))]
fn grant_client(ipfs: &IpfsResource) -> reqwest::Client {
    #[cfg(not(target_arch = "wasm32"))]
    {
        static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
        CLIENT
            .get_or_init(|| {
                crate::signed_service::build(platform::http_client_builder())
                    .expect("a client with no redirects builds")
            })
            .clone()
    }
    #[cfg(target_arch = "wasm32")]
    ipfs.client()
}

/// Whether a grant may be sent to `builder_api`: Decentraland's own builder, the builder route of
/// the node that serves the page (`page_origin`), or loopback where there is no page. Any other
/// builder came from a link or a flag that could point the token at a host that would replay it
/// on the real node.
pub(super) fn signs_for(builder_api: &str, page_origin: Option<&str>) -> bool {
    upstream(builder_api)
        || match page_origin {
            Some(origin) => Gateway::parse(origin)
                .ok()
                .and_then(|node| node.service(Service::BuilderApi))
                .is_some_and(|own| normalised(own) == builder_api),
            None => is_loopback_url(builder_api),
        }
}

/// The items of `collection` the engine can load; an error refuses the whole collection.
pub(super) fn validate(
    collection: &PreviewCollection,
    session: &SelfPreview,
) -> Result<Vec<PreviewItem>, String> {
    if !session.active {
        return Err("not a self-preview session".to_owned());
    }
    if !session
        .builder_collections
        .contains(&collection.collection_id)
    {
        return Err("the session did not launch with this collection".to_owned());
    }
    let mut accepted = Vec::new();
    let mut skipped = 0;
    for item in &collection.items {
        let problem = if accepted.len() == MAX_ITEMS {
            Some(format!("past the first {MAX_ITEMS} items"))
        } else if accepted.iter().any(|a: &PreviewItem| a.id == item.id) {
            Some("its id is listed twice".to_owned())
        } else {
            item_problem(item)
        };
        match problem {
            Some(problem) => {
                if skipped == 0 {
                    warn!(
                        "self preview: collection {} leaves out an item: {problem}",
                        collection.collection_id
                    );
                }
                skipped += 1;
            }
            None => accepted.push(item.clone()),
        }
    }
    if skipped > 1 {
        warn!(
            "self preview: collection {} leaves out {skipped} items",
            collection.collection_id
        );
    }
    Ok(accepted)
}

fn item_problem(item: &PreviewItem) -> Option<String> {
    if lowercase_uuid(&item.id).as_deref() != Some(item.id.as_str()) {
        return Some("its id is not a lowercase UUID".to_owned());
    }
    if item.metadata.len() > MAX_ITEM_METADATA_BYTES {
        return Some(format!(
            "more than {MAX_ITEM_METADATA_BYTES} bytes of metadata"
        ));
    }
    if item.contents.is_empty() || item.contents.len() > MAX_FILES {
        return Some(format!("no files or more than {MAX_FILES}"));
    }
    for (file, hash) in &item.contents {
        if file.is_empty() || file.len() > MAX_FILE_NAME {
            return Some("an empty or overlong file name".to_owned());
        }
        if !(1..=MAX_HASH).contains(&hash.len()) || !hash.bytes().all(|b| b.is_ascii_alphanumeric())
        {
            return Some("a malformed file hash".to_owned());
        }
    }
    None
}

/// The entity document of an item, as a catalyst would serve it, its metadata's `id` the urn.
fn entity_document(item: &PreviewItem, hash: &str, urn: &str) -> Result<Vec<u8>, String> {
    let mut metadata: Value = serde_json::from_str(&item.metadata)
        .map_err(|e| format!("item {}: metadata is not JSON: {e}", item.id))?;
    let Some(object) = metadata.as_object_mut() else {
        return Err(format!("item {}: metadata is not an object", item.id));
    };
    object.insert("id".to_owned(), Value::String(urn.to_owned()));
    let content: Vec<Value> = item
        .contents
        .iter()
        .map(|(file, hash)| json!({ "file": file, "hash": hash }))
        .collect();
    serde_json::to_vec(&json!({
        "id": hash,
        "pointers": [urn],
        "content": content,
        "metadata": metadata,
    }))
    .map_err(|e| e.to_string())
}

fn register_item<T: CollectibleType>(
    ipfs: &IpfsResource,
    collectibles: &mut Collectibles<T>,
    item: &PreviewItem,
    hash: &str,
    base_url: &str,
) -> Result<(), String> {
    let urn = builder_preview_urn(&item.id);
    let hash = hash.to_owned();
    let document = format!("inline-doc-{hash}");
    let bytes = entity_document(item, &hash, &urn)?;
    let parsed = collectibles::urn::CollectibleUrn::<T>::new_quiet(&urn)
        .map_err(|e| format!("{urn}: {e:?}"))?;
    let files = T::with_content_aliases(ContentMap::from_content(item.contents.clone()));
    ipfs.add_inline_document(hash.clone(), document.clone(), bytes);
    collectibles.register_inline(ipfs, parsed, hash, document, files, base_url.to_owned());
    Ok(())
}

/// Drops a registered version's files and any smart wearable scene derived from them.
fn drop_files(ipfs: &IpfsResource, hash: &str) {
    ipfs.remove_collection(hash);
    for shape in BODY_SHAPES {
        ipfs.remove_collection(&scene_id(hash, shape));
    }
}

fn unregister_item<T: CollectibleType>(
    ipfs: &IpfsResource,
    collectibles: &mut Collectibles<T>,
    id: &str,
    hashes: &[String],
) {
    for hash in hashes {
        drop_files(ipfs, hash);
    }
    let Ok(urn) = collectibles::urn::CollectibleUrn::<T>::new_quiet(&builder_preview_urn(id))
    else {
        return;
    };
    // an item moved to another collection keeps the urn under that collection's registration, and
    // one this collection never registered is another's
    if collectibles
        .inline_hash(&urn)
        .is_none_or(|current| hashes.iter().any(|hash| hash == current))
    {
        collectibles.remove_inline(urn);
    }
}

fn replaced<T: CollectibleType>(events: &mut EventWriter<CollectibleReplaced<T>>, id: &str) {
    if let Ok(urn) = collectibles::urn::CollectibleUrn::<T>::new_quiet(&builder_preview_urn(id)) {
        events.write(CollectibleReplaced { urn });
    }
}

/// Where drafts are registered, and who is told that one changed.
#[derive(SystemParam)]
pub(super) struct Drafts<'w> {
    ipfs: Res<'w, IpfsResource>,
    wearables: ResMut<'w, Collectibles<Wearable>>,
    emotes: ResMut<'w, Collectibles<Emote>>,
    replaced_wearables: EventWriter<'w, CollectibleReplaced<Wearable>>,
    replaced_emotes: EventWriter<'w, CollectibleReplaced<Emote>>,
}

impl Drafts<'_> {
    fn register(&mut self, item: &PreviewItem, hash: &str, base_url: &str) -> Result<(), String> {
        match item.kind {
            PreviewItemKind::Wearable => {
                register_item(&self.ipfs, &mut self.wearables, item, hash, base_url)
            }
            PreviewItemKind::Emote => {
                register_item(&self.ipfs, &mut self.emotes, item, hash, base_url)
            }
        }
    }

    fn unregister(&mut self, kind: PreviewItemKind, id: &str, hashes: &[String]) {
        match kind {
            PreviewItemKind::Wearable => {
                unregister_item(&self.ipfs, &mut self.wearables, id, hashes)
            }
            PreviewItemKind::Emote => unregister_item(&self.ipfs, &mut self.emotes, id, hashes),
        }
        self.tell(kind, id);
    }

    /// The hash `id`'s urn reads its files under now.
    fn current_hash(&self, kind: PreviewItemKind, id: &str) -> Option<String> {
        let urn = builder_preview_urn(id);
        match kind {
            PreviewItemKind::Wearable => {
                collectibles::urn::CollectibleUrn::<Wearable>::new_quiet(&urn)
                    .ok()
                    .and_then(|urn| self.wearables.inline_hash(&urn).map(str::to_owned))
            }
            PreviewItemKind::Emote => collectibles::urn::CollectibleUrn::<Emote>::new_quiet(&urn)
                .ok()
                .and_then(|urn| self.emotes.inline_hash(&urn).map(str::to_owned)),
        }
    }

    fn tell(&mut self, kind: PreviewItemKind, id: &str) {
        match kind {
            PreviewItemKind::Wearable => replaced(&mut self.replaced_wearables, id),
            PreviewItemKind::Emote => replaced(&mut self.replaced_emotes, id),
        }
    }
}

/// Makes the registered drafts `entry`'s kept items, read under its base: one the list no longer
/// holds, or that no longer registers, is dropped, and one that changed is registered under a new
/// hash. Whoever shows a changed one is told; so is whoever shows a kept one `again` names, which
/// is registered again. An item `elsewhere` holds stays registered.
/// Returns the urns taken out.
fn apply_items(
    entry: &mut Registered,
    builder_api: &str,
    drafts: &mut Drafts,
    again: impl Fn(&PreviewItem) -> bool,
    elsewhere: &[Held],
) -> Vec<String> {
    drafts.ipfs.add_private_prefix(
        &format!("{builder_api}{BUILDER_STORAGE_PATH}"),
        &builder_unsigned_base(builder_api),
    );
    let before = std::mem::take(&mut entry.registered);
    let mut dropped = Vec::new();
    for held in &before {
        if !entry
            .items
            .iter()
            .any(|i| i.kind == held.kind && i.id == held.id)
        {
            dropped.extend(drop_draft(drafts, held, elsewhere));
            entry.updates += 1;
        }
    }
    for item in &entry.items {
        let print = fingerprint(item);
        let previous = before
            .iter()
            .find(|h| h.kind == item.kind && h.id == item.id);
        // re-parsing a list's unchanged items would cost a frame on the web for nothing
        if let Some(held) = previous.filter(|h| h.print == print && !again(item)) {
            entry.registered.push(held.clone());
            continue;
        }
        let hash = draft_hash(&item.id);
        match drafts.register(item, &hash, &entry.base_url) {
            Ok(()) => {
                let retired = previous.map(|held| {
                    if let Some(older) = &held.retired {
                        drop_files(&drafts.ipfs, older);
                    }
                    if held.print != print {
                        entry.updates += 1;
                    }
                    held.hash.clone()
                });
                drafts.tell(item.kind, &item.id);
                let smart = item.kind == PreviewItemKind::Wearable
                    && !scene_json_files(&ContentMap::from_content(item.contents.clone()))
                        .is_empty();
                let missing_tries = previous
                    .filter(|held| held.print == print)
                    .map_or(0, |held| {
                        held.missing_tries.saturating_add(u8::from(held.failed))
                    });
                entry.registered.push(Held {
                    kind: item.kind,
                    id: item.id.clone(),
                    print,
                    hash,
                    retired,
                    failed: false,
                    missing_tries,
                    missing_skips: 0,
                    smart,
                });
            }
            Err(e) => {
                warn!("self preview: {e}");
                let mut hashes = previous.map(Held::hashes).unwrap_or_default();
                hashes.push(hash);
                drafts.unregister(item.kind, &item.id, &hashes);
                if previous.is_some() {
                    entry.updates += 1;
                    dropped.push(builder_preview_urn(&item.id));
                }
            }
        }
    }
    dropped
}

fn lost(reason: PreviewFailureReason) -> bool {
    matches!(
        reason,
        PreviewFailureReason::NoAccess | PreviewFailureReason::NotFound
    )
}

fn fingerprint(item: &PreviewItem) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    let wearable = item.kind == PreviewItemKind::Wearable;
    (wearable, &item.id, &item.metadata, &item.contents).hash(&mut hasher);
    hasher.finish()
}

/// Points `entry`'s files, and any smart wearable scene derived from them, at `base_url`.
fn move_to(entry: &mut Registered, ipfs: &IpfsResource, base_url: String) {
    if entry.base_url != base_url {
        ipfs.rebase(&entry.base_url, &base_url);
        entry.old_base = Some(std::mem::replace(&mut entry.base_url, base_url));
    }
}

fn local_seconds() -> f64 {
    web_time::SystemTime::now()
        .duration_since(web_time::UNIX_EPOCH)
        .map_or(0.0, |d| d.as_secs_f64())
}

fn reason_of(error: &GrantError) -> PreviewFailureReason {
    match error {
        GrantError::NoDelegate => PreviewFailureReason::NoAccess,
        GrantError::Unsupported => PreviewFailureReason::WalletUnsupported,
        GrantError::LoginExpired => PreviewFailureReason::LoginExpired,
        GrantError::Sign(_) => PreviewFailureReason::Unavailable,
    }
}

/// The node refuses a signed request stamped further than this from its own clock.
const SIGNATURE_SKEW: i64 = 60;

/// What the pre-check's status means; `Ok(true)` reads files unsigned. The bridge listed the
/// collection first, so a 404 from Decentraland's builders is the missing grant route. A 401 with
/// the builder's clock out of the signature's window is the device clock, not the account.
fn precheck_outcome(
    status: u16,
    builder_api: &str,
    offset: Option<i64>,
) -> Result<bool, PreviewFailureReason> {
    match status {
        200..=299 => Ok(false),
        401 if offset.is_some_and(|o| o.abs() > SIGNATURE_SKEW) => Err(PreviewFailureReason::Clock),
        401 | 403 => Err(PreviewFailureReason::NoAccess),
        404 | 405 if upstream(builder_api) => Ok(true),
        404 => Err(PreviewFailureReason::NotFound),
        _ => Err(PreviewFailureReason::Unavailable),
    }
}

/// The most a builder's `Date` moves a grant's times: a grant that needs more is refused as the
/// device clock, and no builder gets one signed for a window that starts far ahead.
const MAX_CLOCK_OFFSET: i64 = 3600;

/// The builder's clock minus `local`, from an HTTP `Date` value, within [`MAX_CLOCK_OFFSET`].
fn clock_offset(date: &str, local: f64) -> Option<i64> {
    let server = platform::http::http_date_seconds(date)?;
    Some((server - local.round() as i64).clamp(-MAX_CLOCK_OFFSET, MAX_CLOCK_OFFSET))
}

/// `Issued` and the expiry, on the builder's clock, for a grant signed at `local`.
fn grant_window(local: f64, offset: Option<i64>) -> (i64, i64) {
    let issued = local.floor() as i64 + offset.unwrap_or(0) - ISSUED_BACK;
    (issued, issued + i64::from(preview_grant::MAX_TTL))
}

async fn obtain(
    wallet: Wallet,
    client: reqwest::Client,
    builder_api: String,
    collection_id: String,
    precheck: bool,
    mut offset: Option<i64>,
) -> Result<Granted, PreviewFailureReason> {
    let now = local_seconds().floor() as i64 + offset.unwrap_or(0);
    preview_grant::supported(&wallet, now)
        .await
        .map_err(|e| reason_of(&e))?;
    let collection =
        uuid::Uuid::parse_str(&collection_id).map_err(|_| PreviewFailureReason::NotFound)?;
    if precheck {
        let url = format!("{builder_api}/v1/collections/{collection_id}/preview-access");
        let headers = wallet::sign_service_request("GET", &url, &wallet, String::new())
            .await
            .map_err(|_| PreviewFailureReason::Unavailable)?;
        let mut request = client.get(&url).timeout(REQUEST_TIMEOUT);
        for (key, value) in headers {
            request = request.header(key, value);
        }
        let response = platform::TracedJsonResponse::send(request)
            .await
            .map_err(|_| PreviewFailureReason::Unavailable)?;
        // hidden on the web unless the builder exposes it, then the local clock stands
        if let Some(date) = response
            .headers()
            .get(http::header::DATE)
            .and_then(|v| v.to_str().ok())
        {
            offset = clock_offset(date, local_seconds()).or(offset);
        }
        if precheck_outcome(response.discard().as_u16(), &builder_api, offset)? {
            return Ok(Granted {
                base_url: builder_unsigned_base(&builder_api),
                grant: None,
                clock_offset: offset,
            });
        }
    }
    let local = local_seconds();
    let (issued, expires) = grant_window(local, offset);
    let issued = u32::try_from(issued).map_err(|_| PreviewFailureReason::Clock)?;
    let token = preview_grant::build(&wallet, collection, issued, preview_grant::MAX_TTL)
        .await
        .map_err(|e| reason_of(&e))?;
    Ok(Granted {
        base_url: builder_granted_base(&builder_api, &token),
        grant: Some(GrantTimes {
            expires,
            renew_from: (expires - RENEW_BEFORE) as f64,
            after_expiry: false,
        }),
        clock_offset: offset,
    })
}

/// Why the node refused a grant, from a 401 body's `data.message`.
fn probe_reason(body: &[u8]) -> Probe {
    let message = serde_json::from_slice::<Value>(body)
        .ok()
        .and_then(|v| v["data"]["message"].as_str().map(str::to_owned));
    match message.as_deref() {
        Some("Expired grant") => Probe::Expired,
        Some("Invalid grant") => Probe::Invalid,
        _ => Probe::Other,
    }
}

#[derive(Debug, PartialEq, Eq)]
enum ProbeAction {
    Recover,
    /// Recover after [`RENEW_RETRY`], as a recovery that failed on a transient error.
    RecoverLater,
    Fail(PreviewFailureReason),
    Nothing,
}

/// A refused grant is signed again once, after the pre-check reads the builder's clock again:
/// `retried` is a grant signed that way which should still hold. That one refused as expired means
/// the clock is off; refused as invalid, the node cannot read the engine's grants.
fn after_probe(outcome: Probe, retried: bool) -> ProbeAction {
    match outcome {
        Probe::Expired | Probe::Invalid if !retried => ProbeAction::Recover,
        Probe::Expired => ProbeAction::Fail(PreviewFailureReason::Clock),
        Probe::Invalid => ProbeAction::Fail(PreviewFailureReason::Unavailable),
        Probe::NoAnswer => ProbeAction::RecoverLater,
        Probe::Other => ProbeAction::Nothing,
    }
}

fn renewal_due(grant: GrantTimes, calibrated_now: f64) -> bool {
    calibrated_now >= grant.renew_from
}

/// Reads one file name under `base_url`: the node checks the grant before the hash, so the answer
/// says whether the grant reads now.
async fn probe(client: reqwest::Client, base_url: String) -> Probe {
    let request = client.get(format!("{base_url}0")).timeout(REQUEST_TIMEOUT);
    let Ok(response) = platform::TracedJsonResponse::send(request).await else {
        return Probe::NoAnswer;
    };
    let status = response.status().as_u16();
    if status != 401 {
        response.discard();
        // a node too busy or broken to answer says nothing about the grant either
        return if status == 429 || status >= 500 {
            Probe::NoAnswer
        } else {
            Probe::Other
        };
    }
    match response.body_prefix(PROBE_BODY).await {
        Ok(body) => probe_reason(&body),
        Err(_) => Probe::NoAnswer,
    }
}

#[derive(Resource, Default)]
pub(super) struct EventSenders(Vec<RpcStreamSender<SelfPreviewEvent>>);

impl EventSenders {
    fn failed(&mut self, collection_id: &str, reason: PreviewFailureReason, dropped: Vec<String>) {
        self.0.retain(|s| !s.is_closed());
        for sender in &self.0 {
            let _ = sender.send(SelfPreviewEvent {
                kind: SelfPreviewEventKind::Failed,
                collection_id: collection_id.to_owned(),
                reason: Some(reason),
                dropped: dropped.clone(),
            });
        }
    }
}

impl PreviewCollections {
    fn calibrated_now(&self) -> f64 {
        local_seconds() + self.clock_offset.unwrap_or(0) as f64
    }

    fn spawn(&mut self, at: usize, purpose: Purpose, wallet: &Wallet, ipfs: &IpfsResource) {
        let precheck = !matches!(purpose, Purpose::Renew);
        let entry = &mut self.collections[at];
        entry.busy = true;
        let task = IoTaskPool::get().spawn_compat(obtain(
            wallet.snapshot(),
            grant_client(ipfs),
            builder_api(),
            entry.id.clone(),
            precheck,
            self.clock_offset,
        ));
        self.tasks.push(GrantTask {
            id: entry.id.clone(),
            generation: entry.generation,
            account: self.account,
            purpose,
            task,
        });
    }

    /// Drops every grant and draft when the signed-in account changes, so nothing of the previous
    /// account's is listed or read.
    fn follow_account(&mut self, account: Option<Address>, drafts: &mut Drafts) {
        if account == self.account {
            return;
        }
        self.account = account;
        for reading in self.thumbnails.drain(..) {
            for sender in reading.senders {
                sender.send(None);
            }
        }
        for entry in &mut self.collections {
            entry.generation += 1;
            entry.busy = false;
            entry.recover_retry = None;
            entry.grant = None;
            entry.state = CollectionState::Stale;
            // a smart wearable's running scene keeps its own entry, so its base moves first
            let dead = dead_base(&builder_api(), &entry.id);
            move_to(entry, &drafts.ipfs, dead);
            entry.items.clear();
            for held in std::mem::take(&mut entry.registered) {
                drafts.unregister(held.kind, &held.id, &held.hashes());
                entry.updates += 1;
            }
        }
    }

    /// After a failed renewal: whether the current grant still reads. The next renewal then waits.
    fn keeps_grant(&mut self, at: usize) -> bool {
        let now = self.calibrated_now();
        match &mut self.collections[at].grant {
            Some(grant) if now < grant.expires as f64 => {
                grant.renew_from = now + RENEW_RETRY;
                true
            }
            _ => false,
        }
    }

    /// Moves `entry`'s files to a dead base and reports why. A collection the account can no longer
    /// read, or that is gone, also takes its drafts off whoever shows them; an outage keeps them, so
    /// the avatar is not undressed while the builder is down.
    fn fail(
        &mut self,
        at: usize,
        reason: PreviewFailureReason,
        drafts: &mut Drafts,
        senders: &mut EventSenders,
    ) {
        let entry = &mut self.collections[at];
        // collections read without a grant share one base, so moving it would move the others too
        let unsigned = entry.state == CollectionState::Unsigned;
        entry.state = CollectionState::Failed(reason);
        entry.grant = None;
        entry.recover_retry = None;
        if !unsigned {
            let dead = dead_base(&builder_api(), &entry.id);
            move_to(entry, &drafts.ipfs, dead);
        }
        let dropped = if lost(reason) {
            drop_drafts(&mut self.collections, at, drafts)
        } else {
            Vec::new()
        };
        let entry = &self.collections[at];
        warn!("self preview: collection {} failed: {reason:?}", entry.id);
        senders.failed(&entry.id, reason, dropped);
    }
}

/// Marks the draft whose file `remote` answered 404 under its collection's base, or the one it
/// just moved from, so the next listing registers it again.
fn mark_missing(collections: &mut [Registered], remote: &str) {
    let Some(at) = remote.rfind('/') else {
        return;
    };
    let (base, file) = (&remote[..=at], &remote[at + 1..]);
    for entry in collections
        .iter_mut()
        .filter(|entry| entry.base_url == base || entry.old_base.as_deref() == Some(base))
    {
        let Registered {
            items, registered, ..
        } = entry;
        for held in registered.iter_mut() {
            held.failed |= items.iter().any(|item| {
                item.kind == held.kind
                    && item.id == held.id
                    && item.contents.iter().any(|(_, hash)| hash == file)
            });
        }
    }
}

pub(super) fn set_preview_collection(
    mut events: EventReader<SystemApi>,
    preview: Res<SelfPreview>,
    wallet: Res<Wallet>,
    mut drafts: Drafts,
    mut state: ResMut<PreviewCollections>,
    mut senders: ResMut<EventSenders>,
) {
    for event in events.read() {
        let SystemApi::SetPreviewCollection(collection, sender) = event else {
            continue;
        };
        let items = match validate(collection, &preview) {
            Ok(valid) => valid,
            Err(e) => {
                warn!(
                    "self preview: collection {} refused: {e}",
                    collection.collection_id
                );
                sender.send(Err(e));
                continue;
            }
        };
        state.follow_account(wallet.address(), &mut drafts);
        if let Some(reason) = collection.failed {
            if let Some(at) = state
                .collections
                .iter()
                .position(|c| c.id == collection.collection_id)
            {
                state.collections[at].generation += 1;
                state.collections[at].busy = false;
                state.fail(at, reason, &mut drafts, &mut senders);
            }
            sender.send(Ok(PreviewCollectionResult::Failed { reason }));
            continue;
        }
        let at = match state
            .collections
            .iter()
            .position(|c| c.id == collection.collection_id)
        {
            Some(at) => at,
            None => {
                state.collections.push(Registered {
                    id: collection.collection_id.clone(),
                    base_url: dead_base(&builder_api(), &collection.collection_id),
                    old_base: None,
                    denied: false,
                    grant: None,
                    items: Vec::new(),
                    registered: Vec::new(),
                    updates: 0,
                    state: CollectionState::Stale,
                    generation: 0,
                    busy: false,
                    recover_retry: None,
                });
                state.collections.len() - 1
            }
        };
        let elsewhere = held_elsewhere(&state.collections, at);
        let entry = &mut state.collections[at];
        entry.items = items;
        if entry.live() {
            // a repeat while the grant holds: no pre-check and no signature. Registering a healthy
            // draft again would restart its smart wearable and rebuild whoever wears it
            let uploaded = collection.uploaded == Some(true);
            let failed: Vec<String> = entry
                .registered
                .iter_mut()
                .filter(|held| held.failed)
                .filter_map(|held| held.try_again(uploaded).then(|| held.id.clone()))
                .collect();
            let dropped = apply_items(
                entry,
                &builder_api(),
                &mut drafts,
                |item| failed.contains(&item.id),
                &elsewhere,
            );
            sender.send(Ok(entry.registered_answer(dropped)));
            continue;
        }
        if entry.state == CollectionState::Signing {
            let generation = entry.generation;
            let waiting = state
                .tasks
                .iter_mut()
                .find(|t| t.id == collection.collection_id && t.generation == generation);
            if let Some(GrantTask {
                purpose: Purpose::Register(senders),
                ..
            }) = waiting
            {
                senders.push(sender.clone());
                continue;
            }
        }
        let builder_api = builder_api();
        if !signs_for(&builder_api, platform::page_origin().as_deref()) {
            info!("self preview: the session's builder is not one a grant is sent to");
            let entry = &mut state.collections[at];
            entry.state = CollectionState::Failed(PreviewFailureReason::Unavailable);
            sender.send(Ok(PreviewCollectionResult::Failed {
                reason: PreviewFailureReason::Unavailable,
            }));
            continue;
        }
        let entry = &mut state.collections[at];
        entry.generation += 1;
        entry.state = CollectionState::Signing;
        state.spawn(
            at,
            Purpose::Register(vec![sender.clone()]),
            &wallet,
            &drafts.ipfs,
        );
    }
}

/// Finishes grant and probe tasks, renews grants before they expire and asks the node why a
/// private read was refused.
pub(super) fn drive_grants(
    mut events: EventReader<SystemApi>,
    mut senders: ResMut<EventSenders>,
    wallet: Res<Wallet>,
    mut drafts: Drafts,
    mut state: ResMut<PreviewCollections>,
) {
    senders
        .0
        .extend(events.read().filter_map(|event| match event {
            SystemApi::GetSelfPreviewEventStream(sender) => Some(sender.clone()),
            _ => None,
        }));
    if state.collections.is_empty() {
        return;
    }
    state.follow_account(wallet.address(), &mut drafts);
    let builder_api = builder_api();

    let mut finished = Vec::new();
    state.tasks.retain_mut(|t| match t.task.complete() {
        Some(result) => {
            finished.push((
                t.id.clone(),
                t.generation,
                t.account,
                std::mem::replace(&mut t.purpose, Purpose::Renew),
                result,
            ));
            false
        }
        None => true,
    });
    for (id, generation, account, purpose, result) in finished {
        let Some(at) = state
            .collections
            .iter()
            .position(|c| c.id == id && c.generation == generation)
            .filter(|_| account == state.account)
        else {
            if let Purpose::Register(waiting) = purpose {
                for sender in waiting {
                    sender.send(Err("the account changed".to_owned()));
                }
            }
            continue;
        };
        state.collections[at].busy = false;
        match result {
            Ok(granted) => {
                if granted.clock_offset.is_some() {
                    state.clock_offset = granted.clock_offset;
                }
                let elsewhere = held_elsewhere(&state.collections, at);
                let entry = &mut state.collections[at];
                entry.recover_retry = None;
                move_to(entry, &drafts.ipfs, granted.base_url);
                entry.state = if granted.grant.is_some() {
                    CollectionState::Registered
                } else {
                    CollectionState::Unsigned
                };
                entry.grant = granted.grant.map(|g| GrantTimes {
                    after_expiry: matches!(purpose, Purpose::Recover),
                    ..g
                });
                // a read refused meanwhile failed for good where it was shown
                let dropped =
                    if std::mem::take(&mut entry.denied) || !matches!(purpose, Purpose::Renew) {
                        let dropped =
                            apply_items(entry, &builder_api, &mut drafts, |_| true, &elsewhere);
                        entry.old_base = None;
                        dropped
                    } else {
                        Vec::new()
                    };
                if let Purpose::Register(waiting) = purpose {
                    for sender in waiting {
                        sender.send(Ok(entry.registered_answer(dropped.clone())));
                    }
                }
            }
            Err(reason) => match purpose {
                Purpose::Register(waiting) => {
                    state.collections[at].state = CollectionState::Failed(reason);
                    let dropped = if lost(reason) {
                        drop_drafts(&mut state.collections, at, &mut drafts)
                    } else {
                        Vec::new()
                    };
                    senders.failed(&id, reason, dropped);
                    for sender in waiting {
                        sender.send(Ok(PreviewCollectionResult::Failed { reason }));
                    }
                }
                Purpose::Renew if state.keeps_grant(at) => {
                    warn!("self preview: renewing collection {id} failed: {reason:?}");
                }
                Purpose::Recover if reason == PreviewFailureReason::Unavailable => {
                    let entry = &mut state.collections[at];
                    let tries = entry.recover_retry.map_or(0, |(_, tries)| tries) + 1;
                    if tries < RECOVER_TRIES {
                        warn!("self preview: recovering collection {id} failed, trying again");
                        let wait = std::time::Duration::from_secs_f64(RENEW_RETRY);
                        entry.recover_retry = Some((Instant::now() + wait, tries));
                    } else {
                        state.fail(at, reason, &mut drafts, &mut senders);
                    }
                }
                Purpose::Renew | Purpose::Recover => {
                    state.fail(at, reason, &mut drafts, &mut senders)
                }
            },
        }
    }

    let mut probed = Vec::new();
    state.probes.retain_mut(|p| match p.task.complete() {
        Some(outcome) => {
            probed.push((p.id.clone(), p.generation, outcome));
            false
        }
        None => true,
    });
    for (id, generation, outcome) in probed {
        let Some(at) = state
            .collections
            .iter()
            .position(|c| c.id == id && c.generation == generation)
        else {
            continue;
        };
        state.collections[at].busy = false;
        let now = state.calibrated_now();
        let retried = state.collections[at]
            .grant
            .is_some_and(|g| g.after_expiry && now < g.expires as f64);
        match after_probe(outcome, retried) {
            ProbeAction::Recover => state.spawn(at, Purpose::Recover, &wallet, &drafts.ipfs),
            ProbeAction::RecoverLater => {
                let entry = &mut state.collections[at];
                let tries = entry.recover_retry.map_or(0, |(_, tries)| tries);
                let wait = std::time::Duration::from_secs_f64(RENEW_RETRY);
                entry.recover_retry = Some((Instant::now() + wait, tries));
            }
            ProbeAction::Fail(reason) => state.fail(at, reason, &mut drafts, &mut senders),
            ProbeAction::Nothing => (),
        }
    }

    let now = state.calibrated_now();
    for at in 0..state.collections.len() {
        let entry = &state.collections[at];
        if entry.busy || entry.state != CollectionState::Registered {
            continue;
        }
        match entry.recover_retry {
            Some((at_time, _)) if Instant::now() >= at_time => {
                state.spawn(at, Purpose::Recover, &wallet, &drafts.ipfs)
            }
            Some(_) => (),
            None if entry.grant.is_some_and(|g| renewal_due(g, now)) => {
                state.spawn(at, Purpose::Renew, &wallet, &drafts.ipfs)
            }
            None => (),
        }
    }

    let state = &mut *state;
    for base in drafts.ipfs.take_private_denied() {
        for at in 0..state.collections.len() {
            let elsewhere = held_elsewhere(&state.collections, at);
            let entry = &mut state.collections[at];
            if entry.base_url == base {
                entry.denied = true;
            } else if entry.old_base.as_ref() == Some(&base) && entry.live() {
                // asked before the files moved, refused after; the new hashes leave such reads behind
                apply_items(entry, &builder_api, &mut drafts, |_| true, &elsewhere);
                entry.old_base = None;
            }
        }
    }
    for remote in drafts.ipfs.take_private_missing() {
        mark_missing(&mut state.collections, &remote);
    }
    for entry in &mut state.collections {
        // a waiting recovery answers the refusal; `denied` stays for it
        if !entry.denied || entry.busy || entry.recover_retry.is_some() {
            continue;
        }
        entry.denied = false;
        if entry.grant.is_none() {
            continue;
        }
        entry.busy = true;
        state.probes.push(ProbeTask {
            id: entry.id.clone(),
            generation: entry.generation,
            task: IoTaskPool::get()
                .spawn_compat(probe(grant_client(&drafts.ipfs), entry.base_url.clone())),
        });
    }
}

/// Signs every granted collection's grant again now (`/self_preview renew`), a waiting recovery
/// included; returns how many.
pub(super) fn renew_now(
    state: &mut PreviewCollections,
    wallet: &Wallet,
    ipfs: &IpfsResource,
) -> usize {
    let due: Vec<(usize, bool)> = (0..state.collections.len())
        .filter_map(|at| {
            let c = &state.collections[at];
            (!c.busy && c.state == CollectionState::Registered && c.grant.is_some())
                .then_some((at, c.recover_retry.is_some()))
        })
        .collect();
    for &(at, recovering) in &due {
        let purpose = if recovering {
            Purpose::Recover
        } else {
            Purpose::Renew
        };
        state.spawn(at, purpose, wallet, ipfs);
    }
    due.len()
}

/// The thumbnail file an item's metadata names, when the item holds it.
fn thumbnail_file(item: &PreviewItem) -> Option<String> {
    let metadata: Value = serde_json::from_str(&item.metadata).ok()?;
    let file = metadata["thumbnail"].as_str()?;
    item.contents
        .iter()
        .any(|(f, _)| f == file)
        .then(|| file.to_owned())
}

/// `bytes` as a data URL of an image no larger than the thumbnail size, or None for anything that
/// is not an image within bounds. A PNG or JPEG already that small is sent as it is, undecoded.
pub(super) fn thumbnail_data_url(bytes: &[u8]) -> Option<String> {
    use base64::Engine;
    if bytes.len() > MAX_THUMBNAIL_BYTES {
        return None;
    }
    let reader = || {
        image::ImageReader::new(std::io::Cursor::new(bytes))
            .with_guessed_format()
            .ok()
    };
    let mime = match reader()?.format() {
        Some(image::ImageFormat::Png) => Some("image/png"),
        Some(image::ImageFormat::Jpeg) => Some("image/jpeg"),
        _ => None,
    };
    if let Some(mime) = mime.filter(|_| bytes.len() <= MAX_PASS_THROUGH_BYTES) {
        let (width, height) = reader()?.into_dimensions().ok()?;
        if width <= THUMBNAIL_SIZE && height <= THUMBNAIL_SIZE {
            return Some(format!(
                "data:{mime};base64,{}",
                base64::engine::general_purpose::STANDARD.encode(bytes)
            ));
        }
    }
    let mut reader = reader()?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_THUMBNAIL_SIDE);
    limits.max_image_height = Some(MAX_THUMBNAIL_SIDE);
    reader.limits(limits);
    let fit = Scale::Within {
        width: THUMBNAIL_SIZE,
        height: THUMBNAIL_SIZE,
    };
    let png = frame::encode(&fit.apply(reader.decode().ok()?), Encoding::Png).ok()?;
    Some(format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(png)
    ))
}

/// The registered version of a draft and its thumbnail file, when a live collection holds both.
fn thumbnail_source(state: &PreviewCollections, item_id: &str) -> Option<(String, String)> {
    state.collections.iter().filter(|c| c.live()).find_map(|c| {
        let held = c.registered.iter().find(|h| h.id == item_id)?;
        let item = c
            .items
            .iter()
            .find(|i| i.id == held.id && i.kind == held.kind)?;
        Some((held.hash().to_owned(), thumbnail_file(item)?))
    })
}

/// A thumbnail to read, and everyone who asked for it.
struct ThumbnailTask {
    path: std::path::PathBuf,
    senders: Vec<RpcResultSender<Option<String>>>,
    task: Option<Task<Option<String>>>,
}

/// Answers draft thumbnails from the files the engine reads under the grant, so the page gets the
/// picture and never the URL.
pub(super) fn answer_thumbnails(
    mut events: EventReader<SystemApi>,
    ipfs: Res<IpfsResource>,
    mut state: ResMut<PreviewCollections>,
) {
    for event in events.read() {
        let SystemApi::GetPreviewThumbnail(item_id, sender) = event else {
            continue;
        };
        let Some((hash, file)) = thumbnail_source(&state, item_id) else {
            sender.send(None);
            continue;
        };
        let path = std::path::PathBuf::from(
            &IpfsPath::new(IpfsType::new_content_file(hash, file)).with_keyvalue(
                // one byte over the bound, so a larger file is told apart
                IpfsKey::Prefix,
                (MAX_THUMBNAIL_BYTES + 1).to_string(),
            ),
        );
        if let Some(reading) = state.thumbnails.iter_mut().find(|t| t.path == path) {
            reading.senders.push(sender.clone());
            continue;
        }
        state.thumbnails.push(ThumbnailTask {
            path,
            senders: vec![sender.clone()],
            task: None,
        });
    }
    let Some(reading) = state.thumbnails.first_mut() else {
        return;
    };
    let task = reading.task.get_or_insert_with(|| {
        let ipfs = ipfs.inner.clone();
        let file = reading.path.clone();
        IoTaskPool::get().spawn_compat(async move {
            let mut reader = ipfs.read(&file).await.ok()?;
            let mut bytes = Vec::new();
            reader.read_to_end(&mut bytes).await.ok()?;
            // on the web an IO task runs on the engine worker
            AsyncComputeTaskPool::get()
                .spawn(async move { thumbnail_data_url(&bytes) })
                .await
        })
    });
    if let Some(url) = task.complete() {
        for sender in state.thumbnails.remove(0).senders {
            sender.send(url.clone());
        }
    }
}

fn reason_name(reason: PreviewFailureReason) -> String {
    serde_json::to_value(reason)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_default()
}

/// The debug panel's builder readings, added to `out`: each launch collection as
/// `[id, state, items]`, how many drafts changed or left after their first registration, the
/// seconds each grant has left on the builder's clock, each recovery waiting to be tried again (its
/// failed tries and when it runs), the clock offset, the file host (scheme and host only), and why
/// a reading is null. No grant or full URL is in them.
pub(super) fn diagnostics(
    state: &PreviewCollections,
    session: &SelfPreview,
    out: &mut serde_json::Map<String, Value>,
) {
    let now = state.calibrated_now();
    let mut collections = Vec::new();
    let mut seconds_left = serde_json::Map::new();
    let mut unavailable = serde_json::Map::new();
    let mut recovering = serde_json::Map::new();
    for id in &session.builder_collections {
        let Some(c) = state.collections.iter().find(|c| c.id == *id) else {
            collections.push(json!([id, "waiting", 0]));
            continue;
        };
        let status = match c.state {
            CollectionState::Signing => "signing".to_owned(),
            CollectionState::Registered => "registered".to_owned(),
            CollectionState::Unsigned => "unsigned".to_owned(),
            CollectionState::Stale => "stale".to_owned(),
            CollectionState::Failed(reason) => format!("failed:{}", reason_name(reason)),
        };
        collections.push(json!([id, status, c.registered.len()]));
        if let Some((at, tries)) = c.recover_retry {
            let wait = at.saturating_duration_since(Instant::now()).as_secs();
            recovering.insert(id.clone(), json!({ "tries": tries, "inSeconds": wait }));
        }
        match c.grant {
            Some(g) => {
                seconds_left.insert(id.clone(), json!((g.expires as f64 - now).floor()));
            }
            None => {
                seconds_left.insert(id.clone(), Value::Null);
                let why = if c.state == CollectionState::Unsigned {
                    "the builder has no read grants: files are read unsigned"
                } else {
                    "no grant is held"
                };
                unavailable.insert(id.clone(), json!(why));
            }
        }
    }
    if state.clock_offset.is_none() {
        unavailable.insert(
            "clockOffset".to_owned(),
            json!("no builder Date header was readable: the local clock is used"),
        );
    }
    let file_host = (!state.collections.is_empty())
        .then(builder_api)
        .and_then(|api| url::Url::parse(&api).ok())
        .map(|url| url.origin().ascii_serialization());
    if file_host.is_none() {
        unavailable.insert(
            "fileHost".to_owned(),
            json!("no builder collection is registered"),
        );
    }
    out.insert("collections".to_owned(), Value::Array(collections));
    out.insert(
        "draftUpdates".to_owned(),
        json!(state.collections.iter().map(|c| c.updates).sum::<usize>()),
    );
    out.insert("grantSecondsLeft".to_owned(), Value::Object(seconds_left));
    out.insert("recovering".to_owned(), Value::Object(recovering));
    out.insert(
        "clockOffset".to_owned(),
        state.clock_offset.map_or(Value::Null, |o| json!(o)),
    );
    out.insert(
        "fileHost".to_owned(),
        file_host.map_or(Value::Null, Value::String),
    );
    out.insert("unavailable".to_owned(), Value::Object(unavailable));
}

/// Item counts for diagnostics, by kind.
pub(super) fn registered_items(state: &PreviewCollections) -> [usize; 2] {
    state
        .collections
        .iter()
        .filter(|c| c.live())
        .fold([0, 0], |[w, e], c| {
            [
                w + c.count(PreviewItemKind::Wearable),
                e + c.count(PreviewItemKind::Emote),
            ]
        })
}

#[cfg(test)]
mod tests;
