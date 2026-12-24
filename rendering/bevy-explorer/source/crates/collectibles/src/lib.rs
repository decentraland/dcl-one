#![forbid(unsafe_code)]

pub mod base_wearables;
pub mod emotes;
pub mod ext;
pub mod smart_wearables;
pub mod spring_bones;
pub mod urn;
pub mod wearables;

use std::{marker::PhantomData, path::PathBuf};

use bevy::{
    diagnostic::FrameCount,
    ecs::system::SystemParam,
    platform::collections::{HashMap, HashSet},
    platform::time::Instant,
    prelude::*,
};

use common::{runtime_analytics::RuntimeAnalytics, util::TaskExt};
pub use emotes::*;
use ipfs::{
    bevy_variants::VariantEntityKind,
    ipfs_path::{IpfsPath, IpfsType},
    ActiveEntityTask, ContentMap, IpfsAssetServer, IpfsIo, IpfsModifier,
    MAX_ACTIVE_ENTITY_POINTERS,
};
use serde::Deserialize;
use urn::CollectibleUrn;
use wearables::WearablePlugin;

pub struct CollectiblesPlugin;

impl Plugin for CollectiblesPlugin {
    fn build(&self, app: &mut bevy::prelude::App) {
        app.add_plugins((EmotesPlugin, WearablePlugin));
    }
}

pub struct CollectiblesTypePlugin<T: CollectibleType>(PhantomData<fn() -> T>);

impl<T: CollectibleType> Default for CollectiblesTypePlugin<T> {
    fn default() -> Self {
        Self(Default::default())
    }
}

impl<T: CollectibleType> Plugin for CollectiblesTypePlugin<T> {
    fn build(&self, app: &mut App) {
        app.init_resource::<Collectibles<T>>()
            .add_event::<RuntimeAnalytics>()
            .add_event::<CollectibleReplaced<T>>()
            .init_asset::<Collectible<T>>()
            .init_asset::<CollectibleData<T>>()
            .add_systems(
                Update,
                (request_collectibles::<T>, retain_collectibles::<T>),
            );
    }
}

pub trait CollectibleType: std::fmt::Debug + TypePath + Send + Sync + 'static {
    type Meta: for<'a> Deserialize<'a>;
    type ExtraData: Clone + Send + Sync + 'static;
    /// The off-chain collections a bare name (`"sittingChair2"`) may come from. A bare name parses
    /// to a urn under `UNKNOWN_SOURCE_COLLECTION`; the manager requests the name under every
    /// source collection instead and aliases the unknown-source urn to whichever has it. Lookups
    /// by the unknown-source urn then work, and `CollectibleManager::source_urn` gives the real one.
    fn source_collections() -> &'static [&'static str];
    fn extension() -> &'static str;
    /// The Bevy variant content type of this collectible's entities.
    fn variant_entity_kind() -> VariantEntityKind;
    fn data_extension() -> &'static str;
    /// Extra content-path aliases a collectible's collection carries, beside `collectible.{ext}`.
    fn with_content_aliases(content: ContentMap) -> ContentMap {
        content
    }
    /// Whether the content server can resolve `urn` by pointer. One it can't (a scene emote, which
    /// its scene supplies) is never requested.
    fn resolves_by_pointer(_urn: &CollectibleUrn<Self>) -> bool
    where
        Self: Sized,
    {
        true
    }
}

/// The collectibles an entity refers to: an avatar's worn wearables, the emotes in its animation
/// graph or playing, the player's equipped emotes. [`retain_collectibles`] keeps them loaded.
#[derive(Component, Debug, PartialEq)]
pub struct UsedCollectibles<T: CollectibleType>(pub HashSet<CollectibleUrn<T>>);

/// Releases the loaded collectibles no [`UsedCollectibles`] names a few frames after their last
/// ask, and their metadata and resolutions `POINTER_RETAIN_TICKS` frames after theirs (see
/// [`Collectibles::retain`]). Runs only when an entity's set changed or when an
/// entry may have expired. [`CollectiblesTypePlugin`] schedules it.
pub fn retain_collectibles<T: CollectibleType>(
    used: Query<&UsedCollectibles<T>>,
    changed: Query<(), Changed<UsedCollectibles<T>>>,
    mut removed: RemovedComponents<UsedCollectibles<T>>,
    mut collectibles: ResMut<Collectibles<T>>,
    frame: Res<FrameCount>,
) {
    let used_changed = removed.read().count() > 0 || !changed.is_empty();
    if !used_changed && frame.0 < collectibles.next_sweep {
        return;
    }
    let urns = used
        .iter()
        .flat_map(|used| used.0.iter())
        .collect::<HashSet<_>>();
    collectibles.retain(frame.0, |urn| urns.contains(urn));
}

pub enum PointerResult<T: CollectibleType> {
    Hash(String),
    Builtin(Handle<Collectible<T>>),
    Missing,
}

/// What `urn` resolves to changed under whoever shows it: an inline item was registered again, so
/// its files are to be read again, or removed.
#[derive(Event)]
pub struct CollectibleReplaced<T: CollectibleType> {
    pub urn: CollectibleUrn<T>,
}

/// A urn's resolution, with the last frame it may go unasked before [`Collectibles::retain`]
/// drops it.
struct Pointer<T: CollectibleType> {
    result: PointerResult<T>,
    expiry: u32,
    /// Never dropped: a built-in collectible, or an inline one only its host can register again.
    pinned: bool,
}

impl<T: CollectibleType> Pointer<T> {
    fn pinned(result: PointerResult<T>) -> Self {
        Self {
            result,
            expiry: 0,
            pinned: true,
        }
    }

    fn resolved(result: PointerResult<T>, frame: u32) -> Self {
        let mut pointer = Self {
            result,
            expiry: 0,
            pinned: false,
        };
        pointer.touch(frame);
        pointer
    }

    /// Kept until `frame` plus its horizon: a supplied collectible is the loaded asset itself and
    /// follows the asset rule; a hash or a miss is a short string, kept far longer, so a replay
    /// or an avatar rebuild doesn't ask the content server again.
    fn touch(&mut self, frame: u32) {
        let horizon = match self.result {
            PointerResult::Builtin(_) => RETAIN_TICKS,
            PointerResult::Hash(_) | PointerResult::Missing => POINTER_RETAIN_TICKS,
        };
        self.expiry = frame.saturating_add(horizon);
    }
}

#[derive(Asset, TypePath)]
pub struct Collectible<T: CollectibleType> {
    pub representations: HashMap<String, T>,
    pub data: CollectibleData<T>,
}

#[derive(Debug, Asset, TypePath)]
pub struct CollectibleData<T: CollectibleType> {
    pub hash: String,
    pub urn: String,
    pub thumbnail: String,
    pub available_representations: HashSet<String>,
    pub name: String,
    pub description: String,
    pub extra_data: T::ExtraData,
}

impl<T: CollectibleType> Clone for CollectibleData<T> {
    fn clone(&self) -> Self {
        Self {
            hash: self.hash.clone(),
            urn: self.urn.clone(),
            thumbnail: self.thumbnail.clone(),
            available_representations: self.available_representations.clone(),
            name: self.name.clone(),
            description: self.description.clone(),
            extra_data: self.extra_data.clone(),
        }
    }
}

#[derive(Resource)]
pub struct Collectibles<T: CollectibleType> {
    pointers: HashMap<CollectibleUrn<T>, Pointer<T>>,
    pointer_request: HashSet<CollectibleUrn<T>>,
    /// requested urn -> the `source_collections` urn it resolved to
    aliases: HashMap<CollectibleUrn<T>, CollectibleUrn<T>>,
    cache: HashMap<CollectibleUrn<T>, (u32, Handle<Collectible<T>>)>,
    data_cache: HashMap<CollectibleUrn<T>, (u32, Handle<CollectibleData<T>>)>,
    /// The first frame an entry not kept at the last sweep may have expired: no sweep runs
    /// before it unless what entities use changes.
    next_sweep: u32,
}

impl<T: CollectibleType> Collectibles<T> {
    /// The urn to name a collectible by outside the manager (on the wire): the source-collection
    /// urn it resolved to, else the bare name it was requested by, else the urn as given.
    pub fn source_urn<'a>(&'a self, urn: &'a CollectibleUrn<T>) -> &'a str {
        match self.aliases.get(urn) {
            Some(source) => source.as_str(),
            None => urn.unknown_source_name().unwrap_or(urn.as_str()),
        }
    }

    /// Resolves `urn` to an entity registered directly with the ipfs layer under `hash` (an
    /// unpublished item a host supplies), instead of asking the realm's content server. A previous
    /// resolution of the same urn is dropped, so a re-registered item loads afresh.
    pub fn insert_inline(&mut self, urn: CollectibleUrn<T>, hash: String) {
        self.insert_pointer(urn, PointerResult::Hash(hash));
    }

    /// The hash `urn` was last pointed at with [`Self::insert_inline`] or
    /// [`Self::register_inline`], while it still is.
    pub fn inline_hash(&self, urn: &CollectibleUrn<T>) -> Option<&str> {
        match self.pointers.get(urn).map(|p| &p.result) {
            Some(PointerResult::Hash(hash)) => Some(hash),
            _ => None,
        }
    }

    /// Registers an unpublished item with the ipfs layer under `hash` and points `urn` at it:
    /// `files` are read under `base_url`, and `definition`, named as the files are, is its entity
    /// document.
    pub fn register_inline(
        &mut self,
        ipfs: &IpfsIo,
        urn: CollectibleUrn<T>,
        hash: String,
        definition: String,
        files: ContentMap,
        base_url: String,
    ) {
        let files = files
            .with(
                format!("collectible.{}", T::extension()),
                definition.clone(),
            )
            .with(format!("collectible.{}", T::data_extension()), definition);
        ipfs.add_collection(
            hash.clone(),
            files,
            Some(IpfsModifier {
                base_url: Some(base_url),
            }),
            None,
        );
        self.insert_inline(urn, hash);
    }

    /// Drops an item [`Self::insert_inline`] registered; the urn then reads as missing instead of
    /// being asked of the realm's content server.
    pub fn remove_inline(&mut self, urn: CollectibleUrn<T>) {
        self.insert_pointer(urn, PointerResult::Missing);
    }

    fn insert_pointer(&mut self, urn: CollectibleUrn<T>, pointer: PointerResult<T>) {
        self.cache.remove(&urn);
        self.data_cache.remove(&urn);
        self.aliases.remove(&urn);
        self.pointer_request.remove(&urn);
        self.pointers.insert(urn, Pointer::pinned(pointer));
    }

    /// Records the content server's answer for `urn`. A collectible the engine supplied (built-in,
    /// releasable or inline) keeps its own resolution, and a miss never replaces a hash.
    fn resolve(&mut self, urn: CollectibleUrn<T>, result: PointerResult<T>, frame: u32) {
        if let Some(existing) = self.pointers.get(&urn) {
            match (&existing.result, &result) {
                _ if existing.pinned => return,
                (PointerResult::Builtin(_), _)
                | (PointerResult::Hash(_), PointerResult::Missing) => return,
                _ => {}
            }
        }
        let pointer = Pointer::resolved(result, frame);
        self.expires_at(pointer.expiry);
        self.pointers.insert(urn, pointer);
    }

    /// Notes that an entry expires at `expiry`, so a sweep runs once it may have.
    fn expires_at(&mut self, expiry: u32) {
        self.next_sweep = self.next_sweep.min(expiry.saturating_add(1));
    }

    /// Drops what `keep` does not name and nothing asked for lately: the loaded collectibles
    /// `RETAIN_TICKS` frames after the last ask, their metadata `POINTER_RETAIN_TICKS` frames
    /// after its last ask, and the resolutions (pointer, alias) of urns left with neither
    /// `POINTER_RETAIN_TICKS` frames after their last ask or the release of their collectible or
    /// metadata, whichever is later. A pinned resolution (built-in or inline) stays;
    /// a releasable built-in goes with its collectible. Dropping a collectible's handle frees it,
    /// and with it the models, textures and sounds only it holds.
    pub fn retain(&mut self, frame: u32, keep: impl Fn(&CollectibleUrn<T>) -> bool) {
        let counts = (self.cache.len(), self.data_cache.len(), self.pointers.len());
        let mut released = Vec::new();
        let mut kept = |urn: &CollectibleUrn<T>, expiry: u32| {
            let kept = expiry >= frame || keep(urn);
            if !kept {
                released.push(urn.clone());
            }
            kept
        };
        self.cache.retain(|urn, (expiry, _)| kept(urn, *expiry));
        self.data_cache
            .retain(|urn, (expiry, _)| kept(urn, *expiry));
        // a released collectible's hash counts its horizon from now, not from its last lookup,
        // which may be long past for something owned all along; a built-in's pointer holds the
        // collectible itself and goes with it
        let until = frame.saturating_add(POINTER_RETAIN_TICKS);
        for urn in released {
            if let Some(pointer) = self.pointers.get_mut(&urn) {
                if !matches!(pointer.result, PointerResult::Builtin(_)) {
                    pointer.expiry = pointer.expiry.max(until);
                }
            }
        }
        let (cache, data_cache) = (&self.cache, &self.data_cache);
        self.pointers.retain(|urn, pointer| {
            pointer.pinned
                || pointer.expiry >= frame
                || cache.contains_key(urn)
                || data_cache.contains_key(urn)
                || keep(urn)
        });
        let pointers = &self.pointers;
        self.aliases.retain(|urn, _| pointers.contains_key(urn));
        // the next frame one of the entries left could expire
        let (cache, data_cache) = (&self.cache, &self.data_cache);
        self.next_sweep = cache
            .iter()
            .map(|(urn, (expiry, _))| (urn, *expiry))
            .chain(data_cache.iter().map(|(urn, (expiry, _))| (urn, *expiry)))
            .chain(
                pointers
                    .iter()
                    .filter(|(urn, pointer)| {
                        !pointer.pinned
                            && !cache.contains_key(*urn)
                            && !data_cache.contains_key(*urn)
                    })
                    .map(|(urn, pointer)| (urn, pointer.expiry)),
            )
            .filter(|(urn, _)| !keep(urn))
            .map(|(_, expiry)| expiry.saturating_add(1))
            .min()
            .unwrap_or(u32::MAX);
        if counts != (self.cache.len(), self.data_cache.len(), self.pointers.len()) {
            debug!(
                "{}/{} {} remain ({}/{} data, {}/{} pointers)",
                self.cache.len(),
                counts.0,
                std::any::type_name::<T>(),
                self.data_cache.len(),
                counts.1,
                self.pointers.len(),
                counts.2,
            );
        }
    }
}

impl<T: CollectibleType> Default for Collectibles<T> {
    fn default() -> Self {
        Self {
            pointers: Default::default(),
            pointer_request: Default::default(),
            aliases: Default::default(),
            cache: Default::default(),
            data_cache: Default::default(),
            next_sweep: 0,
        }
    }
}

#[derive(SystemParam)]
pub struct CollectibleManager<'w, 's, T: CollectibleType> {
    collectibles: ResMut<'w, Collectibles<T>>,
    assets: ResMut<'w, Assets<Collectible<T>>>,
    datas: ResMut<'w, Assets<CollectibleData<T>>>,
    ipfas: IpfsAssetServer<'w, 's>,
    frame: Res<'w, FrameCount>,
}

#[derive(Debug)]
pub enum CollectibleError {
    Loading,
    Missing,
    /// its file failed to load; `may_pass` when it could not be downloaded for a reason that may
    /// pass on a retry (`ipfs::may_pass_on_retry`)
    Failed {
        may_pass: bool,
    },
    NoRepresentation,
}

/// Frames a loaded collectible stays after the last ask, unless a retain predicate keeps it (see
/// [`Collectibles::retain`]).
const RETAIN_TICKS: u32 = 3;

/// Frames a resolution (a urn's hash, or the content server's answer that it has none) stays
/// after the later of its last ask and its collectible's release, and a collectible's metadata
/// after its last ask: both small, and asked again soon by readers nothing owns them for (the
/// emote report queue on a server without avatars). Five minutes at 60 fps, 75 s at 240 fps.
const POINTER_RETAIN_TICKS: u32 = 18_000;

impl<T: CollectibleType> CollectibleManager<'_, '_, T> {
    /// Keeps `urn`'s resolution for its horizon more (see `Pointer::touch`).
    fn touch(&mut self, urn: &CollectibleUrn<T>) {
        let frame = self.frame.0;
        if let Some(pointer) = self.collectibles.pointers.get_mut(urn) {
            pointer.touch(frame);
        }
    }

    /// Queues `urn` for the content server, unless it can't resolve it.
    fn request(&mut self, urn: &CollectibleUrn<T>) {
        if T::resolves_by_pointer(urn) {
            self.collectibles.pointer_request.insert(urn.clone());
        }
    }

    fn pointer(&self, urn: &CollectibleUrn<T>) -> Option<&PointerResult<T>> {
        self.collectibles.pointers.get(urn).map(|p| &p.result)
    }

    pub fn get_hash(
        &mut self,
        urn: impl AsRef<CollectibleUrn<T>>,
    ) -> Result<String, CollectibleError> {
        self.touch(urn.as_ref());
        match self.pointer(urn.as_ref()) {
            Some(PointerResult::Missing) => Err(CollectibleError::Missing),
            Some(PointerResult::Hash(hash)) => Ok(hash.to_owned()),
            Some(PointerResult::Builtin(_)) => Err(CollectibleError::NoRepresentation),
            None => {
                self.request(urn.as_ref());
                Err(CollectibleError::Loading)
            }
        }
    }

    pub fn get_representation(
        &mut self,
        urn: impl AsRef<CollectibleUrn<T>>,
        body_shape: &str,
    ) -> Result<&T, CollectibleError> {
        self.touch(urn.as_ref());
        match self.pointer(urn.as_ref()) {
            Some(PointerResult::Missing) => Err(CollectibleError::Missing),
            Some(PointerResult::Hash(hash)) => {
                let hash = hash.clone();
                let frame = self.frame.0;
                let collectibles = &mut *self.collectibles;
                if !collectibles.cache.contains_key(urn.as_ref()) {
                    collectibles.expires_at(frame + RETAIN_TICKS);
                }
                let (expiry, handle) = collectibles
                    .cache
                    .entry(urn.as_ref().clone())
                    .or_insert_with(|| {
                        let ipfs_path = IpfsPath::new(IpfsType::new_content_file(
                            hash.clone(),
                            format!("collectible.{}", T::extension()),
                        ));

                        (
                            0,
                            self.ipfas
                                .asset_server()
                                .load::<Collectible<T>>(PathBuf::from(&ipfs_path)),
                        )
                    });

                *expiry = self.frame.0 + RETAIN_TICKS;

                if let Some(reps) = self.assets.get(handle.id()) {
                    match reps.representations.get(body_shape.to_lowercase().as_str()) {
                        Some(collectible) => Ok(collectible),
                        None => Err(CollectibleError::NoRepresentation),
                    }
                } else if let bevy::asset::LoadState::Failed(error) =
                    self.ipfas.asset_server().load_state(handle.id())
                {
                    Err(CollectibleError::Failed {
                        may_pass: ipfs::may_pass_on_retry(&error),
                    })
                } else {
                    Err(CollectibleError::Loading)
                }
            }
            Some(PointerResult::Builtin(handle)) => {
                let reps = self.assets.get(handle).unwrap();
                match reps.representations.get(body_shape) {
                    Some(collectible) => Ok(collectible),
                    None => Err(CollectibleError::NoRepresentation),
                }
            }
            None => {
                self.request(urn.as_ref());
                Err(CollectibleError::Loading)
            }
        }
    }

    pub fn get_data(
        &mut self,
        urn: impl AsRef<CollectibleUrn<T>>,
    ) -> Result<&CollectibleData<T>, CollectibleError> {
        self.touch(urn.as_ref());
        match self.pointer(urn.as_ref()) {
            Some(PointerResult::Missing) => Err(CollectibleError::Missing),
            Some(PointerResult::Hash(hash)) => {
                let hash = hash.clone();
                let frame = self.frame.0;
                let collectibles = &mut *self.collectibles;
                if !collectibles.data_cache.contains_key(urn.as_ref()) {
                    collectibles.expires_at(frame + POINTER_RETAIN_TICKS);
                }
                let (expiry, handle) = collectibles
                    .data_cache
                    .entry(urn.as_ref().clone())
                    .or_insert_with(|| {
                        let ipfs_path = IpfsPath::new(IpfsType::new_content_file(
                            hash,
                            format!("collectible.{}", T::data_extension()),
                        ));

                        (
                            0,
                            self.ipfas
                                .asset_server()
                                .load::<CollectibleData<T>>(PathBuf::from(&ipfs_path)),
                        )
                    });

                *expiry = self.frame.0 + POINTER_RETAIN_TICKS;

                if let Some(reps) = self.datas.get(handle.id()) {
                    Ok(reps)
                } else if let bevy::asset::LoadState::Failed(error) =
                    self.ipfas.asset_server().load_state(handle.id())
                {
                    Err(CollectibleError::Failed {
                        may_pass: ipfs::may_pass_on_retry(&error),
                    })
                } else {
                    Err(CollectibleError::Loading)
                }
            }
            Some(PointerResult::Builtin(handle)) => Ok(&self.assets.get(handle).unwrap().data),
            None => {
                self.request(urn.as_ref());
                Err(CollectibleError::Loading)
            }
        }
    }

    /// As [`Collectibles::source_urn`].
    pub fn source_urn<'a>(&'a self, urn: &'a CollectibleUrn<T>) -> &'a str {
        self.collectibles.source_urn(urn)
    }

    /// Registers a collectible the engine supplies, kept for the session.
    pub fn add_builtin(&mut self, urn: CollectibleUrn<T>, value: Collectible<T>) {
        self.add_supplied(urn, value, true);
    }

    /// As [`Self::add_builtin`], but [`Collectibles::retain`] releases it like a fetched one
    /// once nothing asks for it: a scene emote, which its scene can supply again.
    pub fn add_releasable(&mut self, urn: CollectibleUrn<T>, value: Collectible<T>) {
        self.add_supplied(urn, value, false);
    }

    fn add_supplied(&mut self, urn: CollectibleUrn<T>, value: Collectible<T>, pinned: bool) {
        let frame = self.frame.0;
        if let Some(Pointer {
            result: PointerResult::Builtin(h),
            pinned: kept,
            ..
        }) = self.collectibles.pointers.get_mut(&urn)
        {
            // a built-in registered over a releasable one is kept
            *kept |= pinned;
            let asset = self.assets.get_mut(&*h).unwrap();
            asset.representations.extend(value.representations);
            asset
                .data
                .available_representations
                .extend(value.data.available_representations);
            self.touch(&urn);
        } else {
            let handle = self.assets.add(value);
            let mut pointer = Pointer::resolved(PointerResult::Builtin(handle), frame);
            pointer.pinned = pinned;
            self.collectibles.expires_at(pointer.expiry);
            self.collectibles.pointers.insert(urn, pointer);
        }
    }
}

pub fn request_collectibles<T: CollectibleType>(
    mut collectibles: ResMut<Collectibles<T>>,
    frame: Res<FrameCount>,
    mut active_task: Local<Option<(ActiveEntityTask, HashSet<CollectibleUrn<T>>, Instant, usize)>>,
    ipfas: IpfsAssetServer,
    mut analytics: EventWriter<RuntimeAnalytics>,
) {
    if let Some((mut task, mut requested_entities, started, count)) = active_task.take() {
        match task.complete() {
            Some(Ok(entities)) => {
                let elapsed = started.elapsed();
                ipfas.ipfs().record_attachment_batch(entities.len());
                debug!("got results: {:?}", entities.len());

                for entity in entities {
                    // a draft's id is the engine's: a server's entity under it would replace the draft
                    if common::self_preview::is_draft_hash(&entity.id) {
                        warn!("ignoring a collectible entity with a reserved id");
                        continue;
                    }
                    let collection = T::with_content_aliases(entity.content)
                        .with(format!("collectible.{}", T::extension()), entity.id.clone())
                        .with(
                            format!("collectible.{}", T::data_extension()),
                            entity.id.clone(),
                        );

                    ipfas.ipfs().add_collection(
                        entity.id.clone(),
                        collection,
                        Some(IpfsModifier {
                            base_url: Some(base_wearables::content_url()),
                        }),
                        entity.metadata.as_ref().map(ToString::to_string),
                    );
                    // abgen's variants of the wearable's or emote's files, as for a scene: its
                    // models, textures and sounds read as their variants once the manifest is in
                    ipfas
                        .ipfs()
                        .request_bevy_variants(&entity.id, T::variant_entity_kind());

                    let Some(metadata) = entity.metadata else {
                        warn!("no metadata on wearable");
                        continue;
                    };
                    debug!("loaded collectible {:?} -> {:?}", entity.pointers, metadata);
                    for pointer in entity.pointers.into_iter() {
                        let Ok(pointer) = CollectibleUrn::<T>::try_from(pointer.as_str()) else {
                            warn!("bad pointer: {}", pointer);
                            continue;
                        };

                        debug!("{} -> {}", pointer, entity.id);
                        requested_entities.remove(&pointer);
                        collectibles.resolve(
                            pointer,
                            PointerResult::Hash(entity.id.clone()),
                            frame.0,
                        );
                    }
                }

                // any urns left in the hashset were requested but not returned
                let failed_count = requested_entities
                    .iter()
                    .filter(|urn| urn.unknown_source_name().is_none())
                    .count();
                analytics.write(RuntimeAnalytics::AvatarAttachmentRetrieved {
                    count,
                    failed_count,
                    elapsed,
                    success: true,
                });
                for urn in &requested_entities {
                    debug!("missing {urn}");
                    collectibles.resolve(urn.clone(), PointerResult::Missing, frame.0);
                }

                // an unknown-source urn is never returned, so it always lands here: resolve it to
                // whichever source collection has the name
                for urn in requested_entities {
                    if let Some((source, hash)) = source_hash(&collectibles, &urn) {
                        debug!("{urn} -> {source}");
                        collectibles.resolve(urn.clone(), PointerResult::Hash(hash), frame.0);
                        collectibles.aliases.insert(urn, source);
                    }
                }
            }
            Some(Err(e)) => {
                analytics.write(RuntimeAnalytics::AvatarAttachmentRetrieved {
                    count,
                    failed_count: count,
                    elapsed: started.elapsed(),
                    success: false,
                });
                warn!("failed to resolve entities: {e}");
            }
            None => {
                debug!("waiting for collectible resolve");
                *active_task = Some((task, requested_entities, started, count));
            }
        }
    } else if let Some((requested, pointers)) = plan_round(&mut collectibles, frame.0) {
        let count = pointers.len();
        debug!("requesting: {:?} ({:?})", requested, pointers);
        // ask the catalyst the entities' files are fetched from (`base_url` above), not the
        // realm's content server: a realm on another environment resolves the same pointer
        // to a hash that catalyst doesn't have
        *active_task = Some((
            ipfas.ipfs().active_entities(
                ipfs::ActiveEntitiesRequest::Pointers(pointers),
                Some(base_wearables::base_url().as_str()),
            ),
            requested,
            Instant::now(),
            count,
        ));
    }
}

/// Takes the urns of one round from the queue: at most as many as keep its request within the
/// content server's limit, the rest staying queued for the next round. A urn adds one pointer, an
/// unknown-source name one per source collection, sent in the same request. A name whose sources
/// are all settled already needs no request and is settled here. None when there is nothing to
/// ask for.
fn plan_round<T: CollectibleType>(
    collectibles: &mut Collectibles<T>,
    frame: u32,
) -> Option<(HashSet<CollectibleUrn<T>>, Vec<String>)> {
    let limit = MAX_ACTIVE_ENTITY_POINTERS / T::source_collections().len().max(1);
    let mut requested = HashSet::new();
    for urn in std::mem::take(&mut collectibles.pointer_request) {
        if collectibles.pointers.contains_key(&urn) {
            continue;
        }
        if requested.len() < limit {
            requested.insert(urn);
        } else {
            collectibles.pointer_request.insert(urn);
        }
    }

    // fetch an unknown-source name under every source collection, in the same round trip
    let mut sources = Vec::new();
    for source in requested.iter().flat_map(source_urns::<T>) {
        match collectibles.pointers.get_mut(&source) {
            // the reply resolves the name from it, so it must outlast the request
            Some(known) => known.touch(frame),
            None => sources.push(source),
        }
    }
    requested.extend(sources);

    // an unknown-source urn stays in the set (to be resolved from the results) but isn't a
    // pointer any server knows
    let pointers = requested
        .iter()
        .filter(|urn| urn.unknown_source_name().is_none())
        .map(ToString::to_string)
        .collect::<Vec<_>>();

    if pointers.is_empty() {
        // every name left has all its sources settled, and no reply would settle it
        for urn in requested {
            match source_hash(collectibles, &urn) {
                Some((source, hash)) => {
                    collectibles.resolve(urn.clone(), PointerResult::Hash(hash), frame);
                    collectibles.aliases.insert(urn, source);
                }
                None => collectibles.resolve(urn, PointerResult::Missing, frame),
            }
        }
        return None;
    }
    Some((requested, pointers))
}

/// The first of `urn`'s source collections, in priority order, that has the name, and its hash.
fn source_hash<T: CollectibleType>(
    collectibles: &Collectibles<T>,
    urn: &CollectibleUrn<T>,
) -> Option<(CollectibleUrn<T>, String)> {
    source_urns::<T>(urn).find_map(|source| {
        match collectibles.pointers.get(&source).map(|p| &p.result) {
            Some(PointerResult::Hash(hash)) => Some((source, hash.clone())),
            _ => None,
        }
    })
}

/// The places an unknown-source name may be found: the name under each of the type's
/// `source_collections`. A urn under a real collection names exactly one place, so none.
fn source_urns<T: CollectibleType>(
    urn: &CollectibleUrn<T>,
) -> impl Iterator<Item = CollectibleUrn<T>> + '_ {
    urn.unknown_source_name().into_iter().flat_map(|name| {
        T::source_collections()
            .iter()
            .filter_map(move |collection| CollectibleUrn::new(&format!("{collection}:{name}")).ok())
    })
}

#[cfg(test)]
mod retain_tests {
    use super::*;
    use bevy::{
        asset::io::memory::{Dir, MemoryAssetReader},
        ecs::system::RunSystemOnce,
    };
    use ipfs::{IpfsIo, IpfsResource};
    use std::sync::Arc;

    const DANCE: &str = "urn:decentraland:matic:collections-v2:0xabc:0";
    const HASH: &str = "bafydance";

    /// The emote tables and their sweep, with an empty content source: lookups start loads that
    /// never finish, which is enough to hold and drop their handles.
    fn app() -> App {
        let mut app = App::new();
        app.add_plugins((MinimalPlugins, AssetPlugin::default()))
            .init_asset::<Collectible<Emote>>()
            .init_asset::<CollectibleData<Emote>>()
            .init_resource::<Collectibles<Emote>>()
            .insert_resource(IpfsResource {
                inner: Arc::new(IpfsIo::new(
                    false,
                    Box::new(MemoryAssetReader {
                        root: Dir::default(),
                    }),
                    None,
                    Default::default(),
                    1,
                    tokio::sync::mpsc::unbounded_channel().0,
                )),
            })
            .add_systems(Update, retain_collectibles::<Emote>);
        app.update();
        app
    }

    fn frame(app: &App) -> u32 {
        app.world().resource::<FrameCount>().0
    }

    /// The frame the next update runs at (the count advances at the end of each update).
    fn jump_to(app: &mut App, frame: u32) {
        app.world_mut().resource_mut::<FrameCount>().0 = frame;
    }

    fn urn(urn: &str) -> EmoteUrn {
        EmoteUrn::new(urn).unwrap()
    }

    /// The content server's answer that `urn` is entity `hash`, as `request_collectibles` records
    /// it.
    fn reply(app: &mut App, urn: &EmoteUrn, hash: &str) {
        let frame = frame(app);
        app.world_mut()
            .resource_mut::<Collectibles<Emote>>()
            .resolve(urn.clone(), PointerResult::Hash(hash.to_owned()), frame);
    }

    /// As a player does: look up `urn`'s emote and its metadata.
    fn look_up(app: &mut App, urn: &'static str) {
        app.world_mut()
            .run_system_once(move |mut emotes: CollectibleManager<Emote>| {
                let _ = emotes.get_representation(self::urn(urn), "body");
                let _ = emotes.get_data(self::urn(urn));
            })
            .unwrap();
    }

    /// `urn`'s hash as a lookup gets it now, and whether that asked the content server for it.
    fn hash_of(app: &mut App, urn: &'static str) -> (Option<String>, bool) {
        let hash = app
            .world_mut()
            .run_system_once(move |mut emotes: CollectibleManager<Emote>| {
                emotes.get_hash(self::urn(urn)).ok()
            })
            .unwrap();
        let mut emotes = app.world_mut().resource_mut::<Collectibles<Emote>>();
        let asked = emotes.pointer_request.remove(&self::urn(urn));
        (hash, asked)
    }

    fn collectible_file() -> String {
        format!("collectible.{}", Emote::extension())
    }

    fn data_file() -> String {
        format!("collectible.{}", Emote::data_extension())
    }

    /// Whether a handle to content file `file` of entity `hash` is held.
    fn held(app: &App, file: String) -> bool {
        let path = IpfsPath::new(IpfsType::new_content_file(HASH.to_owned(), file));
        app.world()
            .resource::<AssetServer>()
            .get_path_id(PathBuf::from(&path))
            .is_some()
    }

    fn settle(app: &mut App) {
        for _ in 0..RETAIN_TICKS + 4 {
            app.update();
        }
    }

    /// Updates until the loads the lookups started have failed (the content source is empty):
    /// a load in flight keeps its path known to the asset server after its last handle drops.
    fn finish_loads(app: &mut App) {
        for _ in 0..2000 {
            let server = app.world().resource::<AssetServer>();
            let pending = [collectible_file(), data_file()].into_iter().any(|file| {
                let path = IpfsPath::new(IpfsType::new_content_file(HASH.to_owned(), file));
                server
                    .get_path_id(PathBuf::from(&path))
                    .is_some_and(|id| !server.get_load_state(id).is_some_and(|s| s.is_failed()))
            });
            if !pending {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(1));
            app.update();
        }
        panic!("the lookups' loads never finished");
    }

    /// A urn's hash outlives its loaded emote: the emote goes a few frames after the last ask,
    /// while the hash answers lookups without asking the content server until
    /// `POINTER_RETAIN_TICKS` frames after the last ask, the release of the emote or that of its
    /// metadata, whichever is latest.
    #[test]
    fn a_resolution_outlives_its_collectible_then_goes() {
        let mut app = app();
        reply(&mut app, &urn(DANCE), HASH);
        look_up(&mut app, DANCE);
        assert!(held(&app, collectible_file()) && held(&app, data_file()));
        finish_loads(&mut app);

        settle(&mut app);
        assert!(!held(&app, collectible_file()), "the emote is released");
        assert!(held(&app, data_file()), "its metadata stays");
        let asked = frame(&app);
        assert_eq!(hash_of(&mut app, DANCE), (Some(HASH.to_owned()), false));

        // the metadata goes a horizon after its ask; the hash counts on from there
        let released = asked + POINTER_RETAIN_TICKS + 1;
        jump_to(&mut app, released);
        // the sweep drops the handle; the asset server forgets the path on the next update
        app.update();
        app.update();
        assert!(!held(&app, data_file()), "the metadata is released");

        jump_to(&mut app, released + POINTER_RETAIN_TICKS);
        app.update();
        jump_to(&mut app, released + POINTER_RETAIN_TICKS + 1);
        app.update();
        assert_eq!(
            hash_of(&mut app, DANCE),
            (None, true),
            "then its hash goes, and a lookup asks the content server again"
        );
    }

    /// A collectible owned for longer than the pointer horizon since its last lookup keeps its
    /// hash for that horizon after its release.
    #[test]
    fn a_resolution_outlives_a_long_owned_collectible() {
        let mut app = app();
        reply(&mut app, &urn(DANCE), HASH);
        look_up(&mut app, DANCE);
        let owner = app
            .world_mut()
            .spawn(UsedCollectibles::<Emote>(HashSet::from_iter([urn(DANCE)])))
            .id();
        finish_loads(&mut app);
        let asked = frame(&app);

        // owned, with no lookup, well past the pointer horizon
        jump_to(&mut app, asked + POINTER_RETAIN_TICKS + 600);
        app.update();
        assert!(held(&app, collectible_file()), "its owner keeps it");

        app.world_mut().despawn(owner);
        let released = frame(&app);
        app.update();
        app.update();
        assert!(!held(&app, collectible_file()), "released with its owner");

        // near the end of the horizon counted from the release, long after the last ask's
        jump_to(&mut app, released + POINTER_RETAIN_TICKS - 1);
        app.update();
        let checked = frame(&app);
        assert_eq!(hash_of(&mut app, DANCE), (Some(HASH.to_owned()), false));

        jump_to(&mut app, checked + POINTER_RETAIN_TICKS + 1);
        app.update();
        assert_eq!(hash_of(&mut app, DANCE), (None, true));
    }

    /// A reply never replaces what the engine supplied, and a miss never replaces a hash: a late
    /// answer for a scene emote can't drop the clip it registered meanwhile, nor one for an inline
    /// item its local file.
    #[test]
    fn a_reply_keeps_a_supplied_collectible_and_a_known_hash() {
        let mut app = app();
        let scene = urn("urn:decentraland:off-chain:scene-emote:bafyscene-bafyfile-false");
        let inline = urn("urn:decentraland:matic:collections-v2:0xabc:9");
        let supplied = scene.clone();
        app.world_mut()
            .run_system_once(move |mut emotes: CollectibleManager<Emote>| {
                emotes.add_releasable(
                    supplied.clone(),
                    Collectible {
                        representations: HashMap::new(),
                        data: CollectibleData {
                            hash: String::new(),
                            urn: supplied.as_str().to_owned(),
                            thumbnail: String::new(),
                            available_representations: HashSet::new(),
                            name: String::new(),
                            description: String::new(),
                            extra_data: EmoteExtraData::default(),
                        },
                    },
                );
            })
            .unwrap();
        app.world_mut()
            .resource_mut::<Collectibles<Emote>>()
            .insert_inline(inline.clone(), "bafylocal".to_owned());
        {
            let frame = frame(&app);
            let mut emotes = app.world_mut().resource_mut::<Collectibles<Emote>>();
            emotes.resolve(scene.clone(), PointerResult::Missing, frame);
            emotes.resolve(
                scene.clone(),
                PointerResult::Hash("bafyother".to_owned()),
                frame,
            );
            emotes.resolve(
                inline.clone(),
                PointerResult::Hash("bafyother".to_owned()),
                frame,
            );
            emotes.resolve(urn(DANCE), PointerResult::Hash(HASH.to_owned()), frame);
            emotes.resolve(urn(DANCE), PointerResult::Missing, frame);
        }

        let (scene_data, inline_hash, dance_hash) = app
            .world_mut()
            .run_system_once(move |mut emotes: CollectibleManager<Emote>| {
                (
                    emotes
                        .get_data(scene.clone())
                        .map(|data| data.urn.clone())
                        .ok(),
                    emotes.get_hash(inline.clone()).ok(),
                    emotes.get_hash(urn(DANCE)).ok(),
                )
            })
            .unwrap();
        assert_eq!(
            scene_data.as_deref(),
            Some("urn:decentraland:off-chain:scene-emote:bafyscene-bafyfile-false"),
            "the scene emote is still the one its scene supplied"
        );
        assert_eq!(inline_hash.as_deref(), Some("bafylocal"));
        assert_eq!(dance_hash.as_deref(), Some(HASH));

        let scene = urn("urn:decentraland:off-chain:scene-emote:bafyscene-bafyfile-false");
        assert!(
            !Emote::resolves_by_pointer(&scene),
            "a scene emote is never requested"
        );
        assert!(Emote::resolves_by_pointer(&urn(DANCE)));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sources<T: CollectibleType>(urn: &str) -> Vec<String> {
        source_urns(&CollectibleUrn::<T>::new(urn).unwrap())
            .map(String::from)
            .collect()
    }

    #[test]
    fn a_removed_inline_item_reads_as_missing_and_is_asked_of_no_server() {
        let urn = EmoteUrn::new("urn:decentraland:off-chain:builder-preview:an-item").unwrap();
        let mut emotes = Collectibles::<Emote>::default();
        emotes.insert_inline(urn.clone(), "hash".to_owned());
        emotes.pointer_request.insert(urn.clone());
        emotes.remove_inline(urn.clone());
        assert!(matches!(
            emotes.pointers.get(&urn).map(|p| &p.result),
            Some(PointerResult::Missing)
        ));
        assert!(emotes.pointer_request.is_empty());
    }

    #[test]
    fn bare_emote_names_are_tried_under_every_source_collection() {
        let bare = EmoteUrn::new("sittingChair2").unwrap();
        assert_eq!(
            bare.as_str(),
            "urn:decentraland:off-chain:unknown-source:sittingchair2"
        );
        assert_eq!(bare.unknown_source_name(), Some("sittingchair2"));
        assert_eq!(
            sources::<Emote>("sittingChair2"),
            [
                "urn:decentraland:off-chain:base-emotes:sittingchair2",
                "urn:decentraland:off-chain:base-scene-emotes:sittingchair2"
            ]
        );
        assert!(EmoteUrn::new("urn:decentraland:off-chain:base-emotes:wave")
            .unwrap()
            .unknown_source_name()
            .is_none());
        assert!(sources::<Emote>("urn:decentraland:off-chain:base-scene-emotes:punch").is_empty());
        assert!(sources::<Emote>("urn:decentraland:matic:collections-v2:0xabc:0").is_empty());
        assert!(sources::<wearables::Wearable>(
            "urn:decentraland:off-chain:base-avatars:f_eyes_00"
        )
        .is_empty());
    }
}

#[cfg(test)]
mod round_tests {
    use super::*;
    use crate::wearables::Wearable;

    fn wearable(i: usize) -> CollectibleUrn<Wearable> {
        CollectibleUrn::new(&format!("urn:decentraland:matic:collections-v2:0xabc:{i}")).unwrap()
    }

    fn emote(urn: &str) -> CollectibleUrn<Emote> {
        CollectibleUrn::new(urn).unwrap()
    }

    fn result<T: CollectibleType>(
        collectibles: &Collectibles<T>,
        urn: &CollectibleUrn<T>,
    ) -> Option<String> {
        collectibles
            .pointers
            .get(urn)
            .map(|pointer| match &pointer.result {
                PointerResult::Hash(hash) => hash.clone(),
                PointerResult::Missing => "missing".to_owned(),
                PointerResult::Builtin(_) => "builtin".to_owned(),
            })
    }

    #[test]
    fn a_round_over_the_server_limit_sends_a_request_worth_and_keeps_the_rest_queued() {
        let mut collectibles = Collectibles::<Wearable>::default();
        let urns = (0..2500).map(wearable).collect::<HashSet<_>>();
        collectibles.pointer_request.extend(urns.iter().cloned());

        let (requested, pointers) = plan_round(&mut collectibles, 0).expect("a request");

        assert_eq!(pointers.len(), ipfs::MAX_ACTIVE_ENTITY_POINTERS);
        assert_eq!(requested.len(), ipfs::MAX_ACTIVE_ENTITY_POINTERS);
        assert_eq!(collectibles.pointer_request.len(), 1500);
        assert!(requested.is_disjoint(&collectibles.pointer_request));
        let all = requested
            .union(&collectibles.pointer_request)
            .cloned()
            .collect::<HashSet<_>>();
        assert_eq!(all, urns, "every urn is sent or still queued");
    }

    #[test]
    fn a_round_of_emote_names_keeps_each_name_with_its_sources_within_the_limit() {
        let mut collectibles = Collectibles::<Emote>::default();
        let names = (0..1200)
            .map(|i| emote(&format!("wave{i}")))
            .collect::<Vec<_>>();
        collectibles.pointer_request.extend(names.iter().cloned());

        let (requested, pointers) = plan_round(&mut collectibles, 0).expect("a request");

        assert!(pointers.len() <= ipfs::MAX_ACTIVE_ENTITY_POINTERS);
        let sent = names
            .iter()
            .filter(|name| requested.contains(*name))
            .collect::<Vec<_>>();
        assert_eq!(sent.len(), 500);
        for name in &sent {
            for source in source_urns(name) {
                assert!(pointers.contains(&source.to_string()), "{source}");
            }
        }
        assert_eq!(pointers.len(), 1000);
        assert_eq!(collectibles.pointer_request.len(), 700);
    }

    #[test]
    fn a_name_whose_sources_are_settled_resolves_without_a_request() {
        let mut collectibles = Collectibles::<Emote>::default();
        let found = emote("urn:decentraland:off-chain:base-emotes:wave");
        collectibles.resolve(
            found.clone(),
            PointerResult::Hash("wave-hash".to_owned()),
            0,
        );
        collectibles.resolve(
            emote("urn:decentraland:off-chain:base-scene-emotes:wave"),
            PointerResult::Missing,
            0,
        );
        for source in Emote::source_collections() {
            collectibles.resolve(emote(&format!("{source}:nod")), PointerResult::Missing, 0);
        }
        let (wave, nod) = (emote("wave"), emote("nod"));
        collectibles
            .pointer_request
            .extend([wave.clone(), nod.clone()]);

        assert!(plan_round(&mut collectibles, 0).is_none(), "no request");

        assert_eq!(result(&collectibles, &wave).as_deref(), Some("wave-hash"));
        assert_eq!(collectibles.aliases.get(&wave), Some(&found));
        assert_eq!(result(&collectibles, &nod).as_deref(), Some("missing"));
        assert!(collectibles.pointer_request.is_empty());
    }
}
