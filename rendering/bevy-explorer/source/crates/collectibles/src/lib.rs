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
    ActiveEntityTask, ContentMap, IpfsAssetServer, IpfsModifier,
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
/// entry may have expired. [`CollectiblesTypePlugin`] schedules it; public for a harness that sets
/// up [`Collectibles`] without that plugin, which also starts the content-server requests.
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
        self.cache.remove(&urn);
        self.data_cache.remove(&urn);
        self.aliases.remove(&urn);
        self.pointer_request.remove(&urn);
        self.pointers
            .insert(urn, Pointer::pinned(PointerResult::Hash(hash)));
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

    /// Whether `urn` has a resolution: a pointer, missing or found, or an alias.
    #[cfg(test)]
    fn is_resolved(&self, urn: &CollectibleUrn<T>) -> bool {
        self.pointers.contains_key(urn) || self.aliases.contains_key(urn)
    }

    /// Whether the collectible or the metadata of `urn` is held, loaded or loading.
    #[cfg(test)]
    fn is_held(&self, urn: &CollectibleUrn<T>) -> bool {
        self.cache.contains_key(urn) || self.data_cache.contains_key(urn)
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
/// after the last ask once its collectible is released, and a collectible's metadata after its
/// last ask: both small, and asked again soon by readers nothing owns them for (the emote report
/// queue on a server without avatars). Counted in frames, like `RETAIN_TICKS`
/// and every other expiry here, so its length in time follows the frame rate: five minutes at
/// 60 fps, 75 s at 240 fps, ten minutes at 30 fps.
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
                    let found = source_urns::<T>(&urn).find_map(|source| {
                        match collectibles.pointers.get(&source).map(|p| &p.result) {
                            Some(PointerResult::Hash(hash)) => Some((source, hash.clone())),
                            _ => None,
                        }
                    });
                    if let Some((source, hash)) = found {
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
    } else {
        let requested = std::mem::take(&mut collectibles.pointer_request);

        let mut requested = requested
            .into_iter()
            .filter(|r| !collectibles.pointers.contains_key(r))
            .collect::<HashSet<_>>();

        // fetch an unknown-source name under every source collection, in the same round trip
        let mut sources = Vec::new();
        for source in requested.iter().flat_map(source_urns::<T>) {
            match collectibles.pointers.get_mut(&source) {
                // the reply resolves the name from it, so it must outlast the request
                Some(known) => known.touch(frame.0),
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

        if !pointers.is_empty() {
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

    const DANCE: &str = "urn:decentraland:matic:collections-v2:0xabc:0";

    fn app() -> App {
        let mut app = App::new();
        app.add_plugins((MinimalPlugins, AssetPlugin::default()))
            .init_asset::<Collectible<Emote>>()
            .init_asset::<CollectibleData<Emote>>()
            .init_resource::<Collectibles<Emote>>()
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

    /// A urn's hash outlives its loaded emote: the emote goes `RETAIN_TICKS` frames after the
    /// last ask, the hash and an alias to it `POINTER_RETAIN_TICKS` frames after its release, so a
    /// replay soon after asks the content server nothing.
    #[test]
    fn a_resolution_outlives_its_collectible_then_goes() {
        let mut app = app();
        let bare = urn("dance");
        let asked = frame(&app);
        {
            let world = app.world_mut();
            let handle = world
                .resource_mut::<Assets<Collectible<Emote>>>()
                .add(Collectible {
                    representations: HashMap::new(),
                    data: CollectibleData {
                        hash: "bafydance".to_owned(),
                        urn: DANCE.to_owned(),
                        thumbnail: String::new(),
                        available_representations: HashSet::new(),
                        name: String::new(),
                        description: String::new(),
                        extra_data: EmoteExtraData::default(),
                    },
                });
            let mut emotes = world.resource_mut::<Collectibles<Emote>>();
            emotes.resolve(
                urn(DANCE),
                PointerResult::Hash("bafydance".to_owned()),
                asked,
            );
            emotes.resolve(
                bare.clone(),
                PointerResult::Hash("bafydance".to_owned()),
                asked,
            );
            emotes.aliases.insert(bare.clone(), urn(DANCE));
            // the loaded emote, as `get_representation` leaves it
            emotes.expires_at(asked + RETAIN_TICKS);
            emotes
                .cache
                .insert(urn(DANCE), (asked + RETAIN_TICKS, handle));
        }

        // one update more: the asset store frees a dropped handle's asset on the next one
        for _ in 0..=RETAIN_TICKS + 2 {
            app.update();
        }
        let emotes = app.world().resource::<Collectibles<Emote>>();
        assert!(!emotes.is_held(&urn(DANCE)), "the emote is released");
        assert!(app
            .world()
            .resource::<Assets<Collectible<Emote>>>()
            .is_empty());
        assert!(emotes.is_resolved(&urn(DANCE)), "its hash stays");
        assert!(emotes.is_resolved(&bare));

        // the sweep that released it ran at `asked + RETAIN_TICKS + 1`; the hash counts from there
        jump_to(&mut app, asked + RETAIN_TICKS + 1 + POINTER_RETAIN_TICKS);
        app.update();
        assert!(app
            .world()
            .resource::<Collectibles<Emote>>()
            .is_resolved(&urn(DANCE)));

        app.update();
        let emotes = app.world().resource::<Collectibles<Emote>>();
        assert!(!emotes.is_resolved(&urn(DANCE)), "then its hash goes");
        assert!(!emotes.is_resolved(&bare), "with the alias to it");
        assert!(emotes.aliases.is_empty());
    }

    /// A collectible owned for longer than the pointer horizon since its last lookup keeps its
    /// hash for that horizon after its release, not just until then.
    #[test]
    fn a_resolution_outlives_a_long_owned_collectible() {
        let mut app = app();
        let asked = frame(&app);
        let owner = {
            let world = app.world_mut();
            let handle = world
                .resource_mut::<Assets<Collectible<Emote>>>()
                .add(Collectible {
                    representations: HashMap::new(),
                    data: CollectibleData {
                        hash: "bafydance".to_owned(),
                        urn: DANCE.to_owned(),
                        thumbnail: String::new(),
                        available_representations: HashSet::new(),
                        name: String::new(),
                        description: String::new(),
                        extra_data: EmoteExtraData::default(),
                    },
                });
            let mut emotes = world.resource_mut::<Collectibles<Emote>>();
            emotes.resolve(
                urn(DANCE),
                PointerResult::Hash("bafydance".to_owned()),
                asked,
            );
            emotes.expires_at(asked + RETAIN_TICKS);
            emotes
                .cache
                .insert(urn(DANCE), (asked + RETAIN_TICKS, handle));
            world
                .spawn(UsedCollectibles::<Emote>(HashSet::from_iter([urn(DANCE)])))
                .id()
        };

        // owned, with no lookup, well past the pointer horizon
        jump_to(&mut app, asked + POINTER_RETAIN_TICKS + 600);
        app.update();
        let emotes = app.world().resource::<Collectibles<Emote>>();
        assert!(emotes.is_held(&urn(DANCE)), "its owner keeps it");

        app.world_mut().despawn(owner);
        let released = frame(&app);
        app.update();
        let emotes = app.world().resource::<Collectibles<Emote>>();
        assert!(!emotes.is_held(&urn(DANCE)), "released with its owner");
        assert!(
            emotes.is_resolved(&urn(DANCE)),
            "its hash stays after the release"
        );

        jump_to(&mut app, released + POINTER_RETAIN_TICKS);
        app.update();
        assert!(app
            .world()
            .resource::<Collectibles<Emote>>()
            .is_resolved(&urn(DANCE)));
        app.update();
        assert!(!app
            .world()
            .resource::<Collectibles<Emote>>()
            .is_resolved(&urn(DANCE)));
    }

    /// A reply never replaces what the engine supplied, and a miss never replaces a hash: a late
    /// answer for a scene emote can't drop the clip it registered meanwhile, nor one for an inline
    /// item its local file.
    #[test]
    fn a_reply_keeps_a_supplied_collectible_and_a_known_hash() {
        let mut app = app();
        let world = app.world_mut();
        let handle = world
            .resource_mut::<Assets<Collectible<Emote>>>()
            .add(Collectible {
                representations: HashMap::new(),
                data: CollectibleData {
                    hash: String::new(),
                    urn: String::new(),
                    thumbnail: String::new(),
                    available_representations: HashSet::new(),
                    name: String::new(),
                    description: String::new(),
                    extra_data: EmoteExtraData::default(),
                },
            });
        let scene = urn("urn:decentraland:off-chain:scene-emote:bafyscene-bafyfile-false");
        let mut emotes = world.resource_mut::<Collectibles<Emote>>();
        emotes.pointers.insert(
            scene.clone(),
            Pointer::resolved(PointerResult::Builtin(handle), 0),
        );
        emotes.resolve(scene.clone(), PointerResult::Missing, 0);
        emotes.resolve(
            scene.clone(),
            PointerResult::Hash("bafyother".to_owned()),
            0,
        );
        assert!(matches!(
            emotes.pointers[&scene].result,
            PointerResult::Builtin(_)
        ));

        // an inline item, which can't be fetched again, keeps its hash and its pin
        let inline = urn("urn:decentraland:matic:collections-v2:0xabc:9");
        emotes.insert_inline(inline.clone(), "bafylocal".to_owned());
        emotes.resolve(
            inline.clone(),
            PointerResult::Hash("bafyother".to_owned()),
            0,
        );
        let pointer = &emotes.pointers[&inline];
        assert!(pointer.pinned);
        assert!(matches!(&pointer.result, PointerResult::Hash(hash) if hash == "bafylocal"));

        emotes.resolve(urn(DANCE), PointerResult::Hash("bafydance".to_owned()), 0);
        emotes.resolve(urn(DANCE), PointerResult::Missing, 0);
        assert!(matches!(
            &emotes.pointers[&urn(DANCE)].result,
            PointerResult::Hash(hash) if hash == "bafydance"
        ));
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
