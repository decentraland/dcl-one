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
            .add_systems(Update, request_collectibles::<T>);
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
        Self {
            result,
            expiry: frame + RETAIN_TICKS,
            pinned: false,
        }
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

    /// Drops what nothing asked for within `RETAIN_TICKS` frames and `keep` does not name: the
    /// loaded collectibles and their metadata, then the resolutions (pointer, alias) of urns left
    /// with neither. A built-in or inline resolution stays. Dropping a collectible's handle frees
    /// it, and with it the models, textures and sounds only it holds.
    pub fn retain(&mut self, frame: u32, keep: impl Fn(&CollectibleUrn<T>) -> bool) {
        let counts = (self.cache.len(), self.data_cache.len(), self.pointers.len());
        self.cache
            .retain(|urn, (expiry, _)| *expiry >= frame || keep(urn));
        self.data_cache
            .retain(|urn, (expiry, _)| *expiry >= frame || keep(urn));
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

/// Frames a collectible, its metadata or its resolution stays after the last ask, unless a
/// retain predicate keeps it (see [`Collectibles::retain`]).
const RETAIN_TICKS: u32 = 3;

impl<T: CollectibleType> CollectibleManager<'_, '_, T> {
    /// Keeps `urn`'s resolution for `RETAIN_TICKS` frames more.
    fn touch(&mut self, urn: &CollectibleUrn<T>) {
        let expiry = self.frame.0 + RETAIN_TICKS;
        if let Some(pointer) = self.collectibles.pointers.get_mut(urn) {
            pointer.expiry = expiry;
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
                self.collectibles
                    .pointer_request
                    .insert(urn.as_ref().clone());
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
        match self
            .collectibles
            .pointers
            .get(urn.as_ref())
            .map(|p| &p.result)
        {
            Some(PointerResult::Missing) => Err(CollectibleError::Missing),
            Some(PointerResult::Hash(hash)) => {
                let hash = hash.clone();
                let (expiry, handle) = self
                    .collectibles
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
                self.collectibles
                    .pointer_request
                    .insert(urn.as_ref().clone());
                Err(CollectibleError::Loading)
            }
        }
    }

    pub fn get_data(
        &mut self,
        urn: impl AsRef<CollectibleUrn<T>>,
    ) -> Result<&CollectibleData<T>, CollectibleError> {
        self.touch(urn.as_ref());
        match self
            .collectibles
            .pointers
            .get(urn.as_ref())
            .map(|p| &p.result)
        {
            Some(PointerResult::Missing) => Err(CollectibleError::Missing),
            Some(PointerResult::Hash(hash)) => {
                let hash = hash.clone();
                let (expiry, handle) = self
                    .collectibles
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

                *expiry = self.frame.0 + RETAIN_TICKS;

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
                self.collectibles
                    .pointer_request
                    .insert(urn.as_ref().clone());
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
            ..
        }) = self.collectibles.pointers.get(&urn)
        {
            let asset = self.assets.get_mut(h).unwrap();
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
                        collectibles.pointers.insert(
                            pointer,
                            Pointer::resolved(PointerResult::Hash(entity.id.clone()), frame.0),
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
                    collectibles.pointers.insert(
                        urn.clone(),
                        Pointer::resolved(PointerResult::Missing, frame.0),
                    );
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
                        collectibles.pointers.insert(
                            urn.clone(),
                            Pointer::resolved(PointerResult::Hash(hash), frame.0),
                        );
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
        let sources = requested
            .iter()
            .flat_map(source_urns::<T>)
            .filter(|s| !collectibles.pointers.contains_key(s))
            .collect::<Vec<_>>();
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
