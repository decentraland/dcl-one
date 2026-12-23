#![forbid(unsafe_code)]

mod batch_sizes;
pub mod bevy_variants;
pub mod cache_heal;
pub mod content_hash;
mod debug_panel;
mod download;
mod failed_remotes;
use common::sync::MutexExt;
#[cfg(not(target_arch = "wasm32"))]
use common::sync::RwLockExt;
use download::{FetchPolicy, InFlightDownloads, RequestMetrics};
pub use failed_remotes::{may_pass_on_retry, DownloadFailed, RETRY_AFTER as DOWNLOAD_RETRY_AFTER};
use failed_remotes::{FailedRemotes, Repeat};
mod priority_gate;
pub use priority_gate::{PriorityGate, Ticket};
#[cfg(feature = "ipfs_debug")]
mod ipfs_debug;
pub mod ipfs_path;
pub mod partition;
mod request_metrics;
#[cfg(any(target_arch = "wasm32", test))]
pub mod web_cache;
#[cfg(target_arch = "wasm32")]
mod web_cache_plugin;

use std::{
    borrow::Cow,
    io::ErrorKind,
    marker::PhantomData,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU16, AtomicU32, AtomicU64, Ordering},
        Arc, Weak,
    },
};

#[cfg(feature = "ipfs_debug")]
use common::structs::SceneJsFile;
use common::util::ReportErr;
use common::util::UrlLoopbackExt;
use futures_io::{AsyncRead, AsyncSeek};
use web_time::{Duration, Instant};

use anyhow::anyhow;
use async_std::io::WriteExt;
use bevy::{
    asset::{
        io::{
            AssetReader, AssetReaderError, AssetSource, AssetSourceId, AsyncSeekForward,
            ErasedAssetReader, Reader, VecReader,
        },
        meta::Settings,
        Asset, AssetLoader, AssetPath, LoadState, UntypedAssetId,
    },
    diagnostic::{
        Diagnostic, DiagnosticMeasurement, DiagnosticPath, DiagnosticsStore, RegisterDiagnostic,
    },
    ecs::{
        schedule::ScheduleConfigs,
        system::{ScheduleSystem, SystemParam},
    },
    gltf::GltfImageSettings,
    image::{ImageLoaderSettings, ImageSampler},
    platform::collections::HashMap,
    prelude::*,
    reflect::TypePath,
    tasks::{ConditionalSendFuture, IoTaskPool, Task},
};
use tokio::sync::watch;

#[cfg(not(target_arch = "wasm32"))]
use bevy::asset::io::file::FileAssetReader;
#[cfg(not(target_arch = "wasm32"))]
use platform::project_directories;

#[cfg(target_arch = "wasm32")]
use bevy::asset::io::wasm::HttpWasmAssetReader;

use bevy_console::{ConsoleCommand, PrintConsoleLine};
use common::{
    partition::vec3_to_parcel,
    platform_ban::{PlatformBanStatus, REALM_CHANGE_BANNED},
    rpc::{RpcResultReceiver, RpcResultSender},
    runtime_analytics::{LoadingEvent, LoadingOrigin, RealmLoadResult},
    sets::RealmLifecycle,
    structs::{
        server_mode, AppConfig, Arrivals, CommsConfig, CurrentRealm, OutOfWorld, PlayerBounds,
        PreviewMode, PrimaryUser, ServerConfiguration, WorldHold,
    },
    util::TaskCompat,
};
use ipfs_path::IpfsAsset;
use platform::AsyncRwLock;
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use wallet::Wallet;

use console::{DoAddConsoleCommand, PendingConsoleResponses};

#[allow(unused_imports)]
use platform::ReqwestBuilderExt;

#[cfg(feature = "ipfs_debug")]
use crate::ipfs_debug::{IpfsDebug, IpfsDebugReceiver, IpfsDebugStatus};
pub mod world_access;
use common::structs::WorldPasswordPrompter;
use world_access::WorldCommsSecret;

use common::util::JoinRelativeExt;

use self::ipfs_path::{content_file_path, CacheKey, IpfsKey, IpfsPath, IpfsType};
use common::partition::LoadPriority;

const IPFS_IN_FLIGHT_DIAGNOSTIC_PATH: DiagnosticPath = DiagnosticPath::const_new("IPFS_IN_FLIGHT");
static IPFS_IN_FLIGHT: AtomicU32 = AtomicU32::new(0);
const IPFS_SUCCESS_DIAGNOSTIC_PATH: DiagnosticPath = DiagnosticPath::const_new("IPFS_SUCCESS");
static IPFS_SUCCESS: AtomicU32 = AtomicU32::new(0);
const IPFS_FAILED_DIAGNOSTIC_PATH: DiagnosticPath = DiagnosticPath::const_new("IPFS_FAILED");
static IPFS_FAILED: AtomicU32 = AtomicU32::new(0);
const IPFS_CACHED_DIAGNOSTIC_PATH: DiagnosticPath = DiagnosticPath::const_new("IPFS_CACHED");
static IPFS_CACHED: AtomicU32 = AtomicU32::new(0);
const IPFS_NON_IPFS_DIAGNOSTIC_PATH: DiagnosticPath = DiagnosticPath::const_new("IPFS_NON_IPFS");
static IPFS_NON_IPFS: AtomicU32 = AtomicU32::new(0);

#[derive(Serialize, Deserialize, Debug)]
pub struct TypedIpfsRef {
    pub file: String,
    pub hash: String,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct EntityDefinitionJson {
    pub id: Option<String>,
    pub pointers: Vec<String>,
    pub content: Vec<TypedIpfsRef>,
    pub metadata: Option<serde_json::Value>,
}

#[derive(Asset, Debug, Default, TypePath)]
pub struct EntityDefinition {
    pub id: String,
    pub pointers: Vec<String>,
    pub content: ContentMap,
    pub metadata: Option<serde_json::Value>,
}

impl IpfsAsset for EntityDefinition {
    fn ext() -> &'static str {
        "entity_definition"
    }
}

impl IpfsAsset for SceneJsFile {
    fn ext() -> &'static str {
        "js"
    }
}

#[derive(Default)]
pub struct EntityDefinitionLoader;

impl EntityDefinitionLoader {
    pub async fn load_internal(
        &self,
        reader: &mut dyn Reader,
        _settings: &(),
        id_fn: impl FnOnce() -> String + Send + Sync,
    ) -> Result<EntityDefinition, anyhow::Error> {
        let mut bytes = Vec::default();
        reader.read_to_end(&mut bytes).await?;

        let maybe_definition_json = {
            // try to parse as a vec
            let definition_json_vec: Result<Vec<EntityDefinitionJson>, _> =
                serde_json::from_reader(bytes.as_slice());
            match definition_json_vec {
                Ok(mut vec) => vec.pop(),
                Err(_) => {
                    // else try to parse as a single item
                    Some(serde_json::from_reader(bytes.as_slice())?)
                }
            }
        };
        let Some(definition_json) = maybe_definition_json else {
            // if the source was an empty vec, we have loaded a pointer with no content, just set default
            return Ok(EntityDefinition::default());
        };
        let content = ContentMap::from_content(
            definition_json
                .content
                .into_iter()
                .map(|ipfs| (ipfs.file, ipfs.hash)),
        );
        let id = definition_json.id.unwrap_or_else(id_fn);

        let definition = EntityDefinition {
            id,
            pointers: definition_json.pointers,
            content,
            metadata: definition_json.metadata,
        };
        Ok(definition)
    }
}

impl AssetLoader for EntityDefinitionLoader {
    type Asset = EntityDefinition;
    type Settings = ();
    type Error = anyhow::Error;

    fn load(
        &self,
        reader: &mut dyn Reader,
        settings: &Self::Settings,
        load_context: &mut bevy::asset::LoadContext,
    ) -> impl ConditionalSendFuture<Output = Result<Self::Asset, Self::Error>> {
        let id_fn = || {
            // we must have been loaded as an entity with the format "$ipfs/$entity/{hash}.entity_type" - use the ipfs path to resolve the id
            load_context
                .path()
                .file_name()
                .unwrap()
                .to_str()
                .unwrap()
                .split_once('.')
                .unwrap()
                .0
                .to_owned()
        };

        self.load_internal(reader, settings, id_fn)
    }

    fn extensions(&self) -> &[&str] {
        &["entity_definition"]
    }
}

#[derive(Default)]
pub struct SceneJsLoader;

impl AssetLoader for SceneJsLoader {
    type Asset = SceneJsFile;
    type Settings = ();
    type Error = std::io::Error;

    async fn load(
        &self,
        reader: &mut dyn Reader,
        _settings: &Self::Settings,
        _load_context: &mut bevy::asset::LoadContext<'_>,
    ) -> Result<Self::Asset, Self::Error> {
        let mut bytes = Vec::default();
        reader.read_to_end(&mut bytes).await?;
        SceneJsFile::from_bytes(bytes).map_err(|e| std::io::Error::new(ErrorKind::InvalidData, e))
    }

    fn extensions(&self) -> &[&str] {
        &["js", "wasm"]
    }
}

#[derive(Debug, Clone, Default)]
pub struct ContentMap(pub HashMap<String, String>);

impl ContentMap {
    /// Keys are stored lowercase, and put through the same [`content_file_path`] the access side
    /// applies to a requested file, so the two agree. Anything the access side makes relative
    /// (`c:/x.png`, `/x.png`) would otherwise be deployable but unreferenceable.
    fn key(file: &str) -> String {
        content_file_path(file).to_lowercase()
    }

    pub fn from_content(content: impl IntoIterator<Item = (String, String)>) -> Self {
        let mut map = HashMap::<String, String>::default();
        for (file, hash) in content {
            let key = Self::key(&file);
            if let Some(prev) = map.get(&key) {
                if *prev != hash {
                    warn!("content map key `{key}` collision: `{prev}` shadowed by `{hash}`");
                }
            }
            map.insert(key, hash);
        }
        Self(map)
    }

    pub fn hash<'a>(&'a self, file: &str) -> Option<Cow<'a, str>> {
        self.0.get(Self::key(file).as_str()).map(Into::into)
    }

    pub fn files(&self) -> impl Iterator<Item = &String> {
        self.0.keys()
    }

    pub fn values(&self) -> impl Iterator<Item = (&String, &String)> {
        self.0.iter()
    }

    pub fn new_single(file: String, hash: String) -> Self {
        Self::from_content([(file, hash)])
    }

    pub fn with(mut self, file: String, hash: String) -> Self {
        self.0.insert(Self::key(&file), hash);
        self
    }

    /// The map as a scene packed under `prefix` sees it: every `{prefix}{file}` entry becomes
    /// `{file}` and wins over an unprefixed entry of the same name; unprefixed entries are kept;
    /// entries under another prefix (the other body shape of a smart wearable) are dropped.
    pub fn strip_prefix(&self, prefix: &str, other_prefixes: &[&str]) -> Self {
        let prefix = prefix.to_lowercase();
        let mut map = HashMap::<String, String>::default();
        for (file, hash) in self.0.iter() {
            if file.starts_with(&prefix) {
                continue;
            }
            if other_prefixes
                .iter()
                .any(|other| file.starts_with(&other.to_lowercase()))
            {
                continue;
            }
            map.insert(file.clone(), hash.clone());
        }
        for (file, hash) in self.0.iter() {
            if let Some(stripped) = file.strip_prefix(&prefix) {
                map.insert(stripped.to_owned(), hash.clone());
            }
        }
        Self(map)
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub enum SceneIpfsLocation {
    Hash(String),
    Urn(String),
    /// A content file of a registered collection whose loader produces the definition (a smart
    /// wearable's scene, `{shape}.smart_wearable` in the wearable's collection).
    ContentFile {
        hash: String,
        file: String,
    },
}

#[derive(Resource, Clone)]
pub struct IpfsResource {
    pub inner: Arc<IpfsIo>,
}

impl std::ops::Deref for IpfsResource {
    type Target = IpfsIo;

    fn deref(&self) -> &Self::Target {
        &self.inner
    }
}

#[derive(SystemParam)]
pub struct IpfsAssetServer<'w, 's> {
    server: Res<'w, AssetServer>,
    ipfs: Res<'w, IpfsResource>,
    _p: PhantomData<&'s ()>,
}

impl IpfsAssetServer<'_, '_> {
    pub fn load_content_file<T: Asset>(
        &self,
        file_path: &str,
        content_hash: &str,
    ) -> Result<Handle<T>, anyhow::Error> {
        // note - we can't resolve paths to hashes here because some loaders use the path to locate dependent assets (e.g. gltf embedded textures)
        // TODO we could use this immediate resolution for file types that don't rely on context
        // TODO or we could add a `canonicalize` method to bevy's AssetIo trait
        // let ipfs_io = self.asset_io().downcast_ref::<IpfsIo>().unwrap();
        // let context = ipfs_io.context.blocking_read();
        // let collection = context
        //     .collections
        //     .get(content_hash)
        //     .ok_or(anyhow::anyhow!("collection not found: {content_hash}"))?;
        // let hash = collection
        //     .hash(&normalize_path(file_path))
        //     .ok_or(anyhow::anyhow!(
        //         "file_path not found in collection: {file_path}"
        //     ))?;
        // // TODO use registered loaders to extract extension
        // let file_path = Path::new(file_path);
        // let file_name = file_path.file_name().unwrap().to_str().unwrap();
        // let path = format!("$ipfs/$entity//{hash}.{file_name}");
        // Ok(self.load(path))
        let ipfs_path = IpfsPath::new(IpfsType::new_content_file(
            content_hash.to_owned(),
            file_path.to_owned(),
        ));
        Ok(self.server.load(PathBuf::from(&ipfs_path)))
    }

    pub fn load_content_file_with_settings<T: Asset, S: Settings>(
        &self,
        file_path: &str,
        content_hash: &str,
        settings: impl Fn(&mut S) + Send + Sync + 'static,
    ) -> Result<Handle<T>, anyhow::Error> {
        self.load_content_file_variant(file_path, content_hash, "", settings)
    }

    /// Loads an image file with `settings`, on the asset path of their
    /// [`image_variant`](ipfs_path::image_variant): the path is named from the value the load
    /// applies, so no two sets of settings share one.
    pub fn load_image_variant(
        &self,
        file_path: &str,
        content_hash: &str,
        settings: GltfImageSettings,
    ) -> Result<Handle<Image>, anyhow::Error> {
        self.load_content_file_variant(
            file_path,
            content_hash,
            &ipfs_path::image_variant(&settings),
            move |s: &mut ImageLoaderSettings| {
                s.is_srgb = settings.is_srgb;
                s.sampler = ImageSampler::Descriptor(settings.sampler.clone());
                s.asset_usage = settings.asset_usage;
            },
        )
    }

    /// As `load_content_file_with_settings`, on an asset path of its own when `variant` is not
    /// empty: the asset server keeps one asset for a path, with the settings of its first load.
    pub fn load_content_file_variant<T: Asset, S: Settings>(
        &self,
        file_path: &str,
        content_hash: &str,
        variant: &str,
        settings: impl Fn(&mut S) + Send + Sync + 'static,
    ) -> Result<Handle<T>, anyhow::Error> {
        let mut ipfs_path = IpfsPath::new(IpfsType::new_content_file(
            content_hash.to_owned(),
            file_path.to_owned(),
        ));
        if !variant.is_empty() {
            ipfs_path = ipfs_path.with_keyvalue(IpfsKey::Variant, variant.to_owned());
        }
        Ok(self
            .server
            .load_with_settings(PathBuf::from(&ipfs_path), settings))
    }

    /// A content file loaded for its colliders only ([`ipfs_path::COLLIDERS_PART`]): the same
    /// file, downloaded and cached once with the whole file's loads, under an asset path of its
    /// own, so these settings never reach the whole file's asset.
    pub fn load_content_file_colliders<T: Asset, S: Settings>(
        &self,
        file_path: &str,
        content_hash: &str,
        settings: impl Fn(&mut S) + Send + Sync + 'static,
    ) -> Handle<T> {
        let ipfs_path = IpfsPath::new(IpfsType::new_content_file(
            content_hash.to_owned(),
            file_path.to_owned(),
        ))
        .with_keyvalue(IpfsKey::Part, ipfs_path::COLLIDERS_PART.to_owned());
        self.server
            .load_with_settings(PathBuf::from(&ipfs_path), settings)
    }

    pub fn load_urn<T: IpfsAsset>(&self, urn: &str) -> Result<Handle<T>, anyhow::Error> {
        let ext = T::ext();
        let ipfs_path = IpfsPath::new_from_urn::<T>(urn)?;
        let hash = ipfs_path
            .context_free_hash()?
            .ok_or(anyhow::anyhow!("urn did not resolve to a hash"))?;
        let path = format!("$ipfs/$entity/{hash}.{ext}");

        if let Some(base_url) = ipfs_path.base_url() {
            // update the context
            let ipfs_io = self.ipfs();
            let mut context = ipfs_io.context.blocking_write();
            context.modifiers.insert(
                hash,
                IpfsModifier {
                    base_url: Some(base_url.to_owned()),
                },
            );
        }
        Ok(self.server.load(path))
    }

    pub fn load_url_uncached<T: IpfsAsset>(&self, url: &str) -> Handle<T> {
        let ext = T::ext();
        let ipfs_path = IpfsPath::new_from_url_uncached(url, ext);
        self.server.load(PathBuf::from(&ipfs_path))
    }

    pub fn load_hash<T: IpfsAsset>(&self, hash: &str) -> Handle<T> {
        let ext = T::ext();
        let path = format!("$ipfs/$entity/{hash}.{ext}");
        self.server.load(path)
    }

    // Load a raw content hash that lives inside a scene's collection. Routes
    // the request through the scene's registered modifier (e.g. a portable's
    // local content server) so b64-prefixed content hashes resolve to the
    // scene's origin rather than the realm content URL.
    pub fn load_scene_content_hash<T: IpfsAsset>(
        &self,
        scene_hash: &str,
        content_hash: &str,
    ) -> Handle<T> {
        self.server
            .load(Self::scene_content_hash_path::<T>(scene_hash, content_hash))
    }

    /// The asset path [`Self::load_scene_content_hash`] loads.
    pub fn scene_content_hash_path<T: IpfsAsset>(
        scene_hash: &str,
        content_hash: &str,
    ) -> AssetPath<'static> {
        let ext = T::ext();
        AssetPath::from(format!(
            "$ipfs/$scene_content/{scene_hash}/{content_hash}.{ext}"
        ))
    }

    pub fn active_endpoint(&self) -> Option<String> {
        self.ipfs()
            .realm_config_receiver
            .borrow()
            .as_ref()
            .and_then(|c| c.about.content.as_ref())
            .map(|content| format!("{}/entities/active", content.public_url))
    }

    pub fn ipfs(&self) -> &Arc<IpfsIo> {
        &self.ipfs.inner
    }

    pub fn asset_server(&self) -> &AssetServer {
        &self.server
    }

    pub fn ipfs_cache_path(&self) -> Option<&Path> {
        self.ipfs().cache_path()
    }

    pub fn load_state(&self, id: impl Into<UntypedAssetId>) -> LoadState {
        self.server.load_state(id)
    }

    pub fn is_connected(&self) -> bool {
        self.ipfs.realm_config_receiver.borrow().is_some()
    }
}

#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct EndpointConfig {
    pub healthy: bool,
    pub public_url: String,
}

#[derive(Deserialize, Debug, Clone)]
pub struct ServerAbout {
    pub content: Option<EndpointConfig>,
    pub comms: Option<CommsConfig>,
    pub configurations: Option<ServerConfiguration>,
    pub lambdas: Option<EndpointConfig>,
}

impl ServerAbout {
    pub fn content_url(&self) -> Option<&str> {
        self.content.as_ref().map(|c| c.public_url.as_str())
    }

    /// Catalysts serve `content` and `lambdas` `publicUrl`s with a trailing slash; every
    /// consumer joins with `format!("{url}/…")`, and the rate limiter in front of the
    /// catalysts treats the resulting `/content//contents/` as its own path.
    pub fn trim_public_urls(&mut self) {
        for endpoint in [&mut self.content, &mut self.lambdas].into_iter().flatten() {
            let trimmed = endpoint.public_url.trim_end_matches('/').len();
            endpoint.public_url.truncate(trimmed);
        }
    }
}

impl Default for ServerAbout {
    fn default() -> Self {
        Self {
            content: None,
            comms: Some(CommsConfig {
                healthy: true,
                protocol: "v3".to_owned(),
                fixed_adapter: Some("offline:offline".to_owned()),
                adapter: None,
            }),
            configurations: Default::default(),
            lambdas: Default::default(),
        }
    }
}

#[derive(Debug, Default, Clone, Deserialize)]
pub struct ServerScenes {
    scenes: Vec<ServerScene>,
    total: usize,
}

// A world's scene entry: for multi-scene worlds, only `entity_id` is needed
#[derive(Debug, Clone, Deserialize)]
pub struct ServerScene {
    #[serde(rename = "entityId")]
    entity_id: String,
}

/// `GET {world}/manifest`: the world's occupied parcels and the parcel it spawns players on, the
/// document unity-explorer lands on (the asset-bundle-registry serves the same one). Only the
/// spawn is read; the worlds content server sends its coordinates as strings, the registry as
/// numbers.
#[derive(Debug, Deserialize)]
struct WorldManifest {
    spawn_coordinate: Option<ManifestCoordinate>,
}

#[derive(Debug, Deserialize)]
struct ManifestCoordinate {
    x: ManifestNumber,
    y: ManifestNumber,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum ManifestNumber {
    Number(i32),
    Text(String),
}

impl ManifestNumber {
    fn value(&self) -> Option<i32> {
        match self {
            Self::Number(value) => Some(*value),
            Self::Text(text) => text.trim().parse().ok(),
        }
    }
}

pub struct IpfsIoPlugin {
    pub preview: bool,
    pub starting_realm: Option<String>,
    pub content_server_override: Option<String>,
    pub num_slots: usize,
}

impl Plugin for IpfsIoPlugin {
    fn build(&self, app: &mut App) {
        info!("remote server: {:?}", self.starting_realm);

        let file_path = "assets".to_owned();
        #[cfg(not(target_arch = "wasm32"))]
        let default_reader = FileAssetReader::new(file_path.clone());
        #[cfg(target_arch = "wasm32")]
        let default_reader = HttpWasmAssetReader::new(file_path.clone());

        #[cfg(not(target_arch = "wasm32"))]
        let cache_root = Some(
            project_directories()
                .unwrap()
                .data_local_dir()
                .join("cache"),
        );
        #[cfg(target_arch = "wasm32")]
        let cache_root = None;
        info!("cache folder {cache_root:?}");
        if let Some(root) = &cache_root {
            std::fs::create_dir_all(root)
                .unwrap_or_else(|_| panic!("failed to write to assets folder {root:?}"));
        }

        #[cfg(feature = "ipfs_debug")]
        let (debug_overlay_sender, debug_overlay_receiver) = tokio::sync::mpsc::unbounded_channel();
        let ipfs_io = IpfsIo::new(
            self.preview,
            Box::new(default_reader),
            cache_root,
            HashMap::default(),
            self.num_slots,
            #[cfg(feature = "ipfs_debug")]
            debug_overlay_sender,
        );
        let ipfs_io = Arc::new(ipfs_io);
        let passthrough = PassThroughReader {
            inner: ipfs_io.clone(),
        };

        for (path, _) in ipfs_io.request_metrics.counters() {
            app.register_diagnostic(Diagnostic::new(path));
        }
        app.insert_resource(IpfsResource { inner: ipfs_io });
        app.insert_resource(RealmInitialLocation::BASE);

        #[cfg(feature = "hot_reload")]
        app.register_asset_source(
            AssetSourceId::Default,
            AssetSource::build()
                .with_reader(move || Box::new(passthrough.clone()))
                .with_watcher(AssetSource::get_default_watcher(
                    file_path,
                    Duration::from_millis(300),
                )),
        );
        #[cfg(not(feature = "hot_reload"))]
        app.register_asset_source(
            AssetSourceId::Default,
            AssetSource::build().with_reader(move || Box::new(passthrough.clone())),
        );

        app.add_event::<ChangeRealmEvent>();
        app.add_event::<LoadingEvent>();
        app.init_resource::<WorldCommsSecret>();
        app.init_resource::<CurrentRealm>();
        app.init_resource::<RealmFallback>();
        app.init_resource::<Arrivals>();
        app.add_systems(
            PostUpdate,
            (realm_change_systems(), clean_cache).before(RealmLifecycle),
        );

        app.add_console_command::<ChangeRealmCommand, _>(change_realm_command);
        app.add_plugins(debug_panel::WebRequestsDebugPanelPlugin);
        app.add_plugins(bevy_variants::BevyVariantsPlugin);
        app.add_plugins(cache_heal::CacheHealPlugin);
        #[cfg(target_arch = "wasm32")]
        app.add_plugins(web_cache_plugin::WebCachePlugin {
            preview: self.preview,
        });

        app.register_diagnostic(Diagnostic::new(IPFS_IN_FLIGHT_DIAGNOSTIC_PATH));
        app.register_diagnostic(Diagnostic::new(IPFS_SUCCESS_DIAGNOSTIC_PATH));
        app.register_diagnostic(Diagnostic::new(IPFS_FAILED_DIAGNOSTIC_PATH));
        app.register_diagnostic(Diagnostic::new(IPFS_CACHED_DIAGNOSTIC_PATH));
        app.register_diagnostic(Diagnostic::new(IPFS_NON_IPFS_DIAGNOSTIC_PATH));
        app.add_systems(PostUpdate, ipfs_diagnostics);
        app.add_systems(Update, apply_max_downloads);

        #[cfg(feature = "ipfs_debug")]
        app.add_plugins(ipfs_debug::IpfsDebugPlugin)
            .insert_resource(IpfsDebugReceiver(debug_overlay_receiver));
    }

    fn finish(&self, app: &mut App) {
        app.init_asset::<EntityDefinition>()
            .init_asset::<SceneJsFile>()
            .init_asset_loader::<EntityDefinitionLoader>()
            .init_asset_loader::<SceneJsLoader>();

        if let Some(realm) = &self.starting_realm {
            let ipfs = app.world().resource::<IpfsResource>().clone();
            let realm = realm.clone();
            let content_server_override = self.content_server_override.clone();
            IoTaskPool::get()
                .spawn_compat(async move {
                    // a failure is published by set_realm itself (no realm to stay in at boot)
                    let _ = ipfs.set_realm(realm, content_server_override, None).await;
                })
                .detach();
        }
    }
}

/// Where the player lands in a realm being changed to. `spawn_point` is the name of the spawn
/// point to be placed on there, which the landing hands to `OutOfWorld`.
#[derive(Resource, PartialEq, Debug)]
pub enum RealmInitialLocation {
    None,
    Base {
        spawn_point: Option<String>,
    },
    /// Land on this parcel of the new realm (a teleport that named its realm).
    Parcel {
        parcel: IVec2,
        spawn_point: Option<String>,
    },
}

impl RealmInitialLocation {
    /// The realm's own spawn, on its default spawn points.
    pub const BASE: Self = Self::Base { spawn_point: None };
}

/// Failed scene requests in a row that can end a landing in a new realm, see [`RealmFallback`].
const REALM_LANDING_ATTEMPTS: usize = 3;

/// How long a landing in a new realm waits before failed scene requests can end it: requests
/// that fail fast are retried at once, so without it a short outage would end the landing.
const REALM_LANDING_WAIT: Duration = Duration::from_secs(30);

/// How long a realm change waits for each answer it needs from the new realm: its about (with its
/// retries), its scene list and a world's manifest. A world's scene definitions wait
/// `LANDING_DEFINITION_WAIT`.
/// A realm that takes the request and never answers would keep the change pending, with the player
/// held on the loading screen until the HUD's two-minute limit ends it on Connection Error.
/// Bounded, the about (the change fails and the player stays) and then the scene list and the
/// manifest (each left out, as when it fails) end within 90 s.
const REALM_ANSWER_LIMIT: Duration = Duration::from_secs(30);

/// How long a world's first read waits for a definition's headers, at most `realm_answer_limit`.
/// A content server that never answers then fails three requests, 30 s apart with the failure
/// remembered between them, by about 80 s.
const LANDING_DEFINITION_WAIT: Duration = Duration::from_secs(20);

/// How many definitions a world's first read asks for at once, at most the request slots, so
/// each waits `LANDING_DEFINITION_WAIT` from when it is asked.
const LANDING_DEFINITION_WIDTH: usize = 16;

/// The scene definition at `path`, downloaded under `policy` if given: `None` if it is not one,
/// `Err` whether a read that failed may pass when asked again.
async fn read_definition(
    ipfs: &Arc<IpfsIo>,
    path: &IpfsPath,
    policy: Option<FetchPolicy>,
) -> Result<Option<EntityDefinition>, bool> {
    let hash = path.context_free_hash().unwrap().unwrap();
    let pathbuf = std::path::PathBuf::from(path);
    let mut reader = ipfs.read_with(&pathbuf, policy).await.map_err(|error| {
        may_pass_on_retry(&bevy::asset::AssetLoadError::AssetReaderError(error))
    })?;
    Ok(EntityDefinitionLoader
        .load_internal(&mut reader, &(), || hash)
        .await
        .ok())
}

/// The way back from a realm change whose landing cannot fetch the new realm's scenes.
///
/// It keeps the place the player was last in the world: the realm, as the change to it asked for
/// it, with its content server and password, and the parcel they stood on. When a change lands
/// (any change applied, the latest or one it superseded), that place is the way back. The player
/// then waits out of world for the landing parcel's scene, which only the new realm's content
/// server can name. The scene loader reports each failed request while that parcel is unresolved;
/// once `REALM_LANDING_ATTEMPTS` of them have failed in a row, each at least `retry_spacing` after
/// the last one counted (a second longer than a failure is answered from memory, so none is
/// counted twice whatever the frame it is seen on), no sooner than
/// `landing_wait` after the change landed and with no other change under way, the player is told
/// the change failed and taken back. An arrival in the world ends the landing, and the way back
/// itself arms nothing.
#[derive(Resource)]
pub struct RealmFallback {
    /// The realm [`change_realm`] set last, none for one that did not connect.
    set: Option<SetRealm>,
    /// How many times [`change_realm`] has set a realm.
    set_count: u64,
    /// Where the player was last in the world, kept while they are.
    last_in_world: Option<Place>,
    landing: Option<RealmLanding>,
    /// Some realm change is under way: a landing waits for it.
    changing: bool,
    /// The realm and password of the way back, until [`change_realm`] issues it.
    returning: Option<(String, Option<String>)>,
    landing_wait: Duration,
    retry_spacing: Duration,
}

impl Default for RealmFallback {
    fn default() -> Self {
        Self::new(
            REALM_LANDING_WAIT,
            DOWNLOAD_RETRY_AFTER + Duration::from_secs(1),
        )
    }
}

/// A realm as [`change_realm`] set it, which a change back asks for again.
#[derive(Clone)]
struct SetRealm {
    /// The realm's address, as the change to it resolved it.
    realm: String,
    content_server_override: Option<String>,
    secret: Option<String>,
}

/// A realm the player was in the world in, and where.
#[derive(Clone)]
struct Place {
    realm: SetRealm,
    /// Which realm setting it was, see `RealmFallback::set_count`.
    set_count: u64,
    parcel: IVec2,
}

/// A landing in a realm a change has set, and the way back from it.
struct RealmLanding {
    /// The realm the change asked for, as it was asked.
    failed_realm: String,
    back: Place,
    landed_at: Instant,
    /// The player's arrivals when the change landed: one more ends the landing.
    arrivals: u64,
    /// Failures counted, and when the last one was.
    failures: usize,
    last_failure: Option<Instant>,
    /// The loader's count of failures in a row when it last reported.
    in_a_row: usize,
    due: bool,
}

impl RealmFallback {
    /// A way back whose landings wait `landing_wait` before failures can end them, counting
    /// failures at least `retry_spacing` apart.
    pub fn new(landing_wait: Duration, retry_spacing: Duration) -> Self {
        Self {
            set: None,
            set_count: 0,
            last_in_world: None,
            landing: None,
            changing: false,
            returning: None,
            landing_wait,
            retry_spacing,
        }
    }

    /// Whether a landing has a way back armed, see [`RealmFallback`].
    pub fn is_landing(&self) -> bool {
        self.landing.is_some()
    }

    /// How long apart two failed requests must be seen to both be counted, longer than a
    /// failure is answered from memory. A request for scenes still unread waits as long.
    pub fn retry_spacing(&self) -> Duration {
        self.retry_spacing
    }

    /// A request for the current realm's scenes failed while the landing parcel is unresolved,
    /// the `in_a_row`th failure in a row.
    pub fn landing_request_failed(&mut self, in_a_row: usize) {
        let (Some(landing), false) = (self.landing.as_mut(), self.changing) else {
            return;
        };
        let now = Instant::now();
        if in_a_row <= landing.in_a_row {
            // a request was answered since
            landing.failures = 0;
            landing.last_failure = None;
        }
        landing.in_a_row = in_a_row;
        if landing
            .last_failure
            .is_none_or(|last| now.duration_since(last) >= self.retry_spacing)
        {
            landing.failures += 1;
            landing.last_failure = Some(now);
        }
        if landing.failures >= REALM_LANDING_ATTEMPTS
            && now.duration_since(landing.landed_at) >= self.landing_wait
        {
            landing.due = true;
        }
    }
}

/// Keeps where the player is while they are in the world, see [`RealmFallback`].
fn remember_where_the_player_is(
    mut fallback: ResMut<RealmFallback>,
    player: Query<&Transform, (With<PrimaryUser>, Without<OutOfWorld>)>,
    world_hold: Option<Res<WorldHold>>,
) {
    let Ok(transform) = player.single() else {
        return;
    };
    // a lobby is no realm to go back to
    if world_hold.is_some() {
        fallback.last_in_world = None;
        return;
    }
    let parcel = vec3_to_parcel(transform.translation);
    let set_count = fallback.set_count;
    match fallback.last_in_world.as_mut() {
        Some(place) if place.set_count == set_count => place.parcel = parcel,
        _ => {
            fallback.last_in_world = fallback.set.clone().map(|realm| Place {
                realm,
                set_count,
                parcel,
            });
        }
    }
}

/// Takes the player back to where they were in the world when a landing in a new realm cannot
/// fetch its scenes, see [`RealmFallback`].
fn return_after_a_failed_landing(
    mut fallback: ResMut<RealmFallback>,
    arrivals: Res<Arrivals>,
    in_world: Query<(), (With<PrimaryUser>, Without<OutOfWorld>)>,
    mut changes: ParamSet<(EventReader<ChangeRealmEvent>, EventWriter<ChangeRealmEvent>)>,
    mut target: ResMut<RealmInitialLocation>,
    mut print: EventWriter<PrintConsoleLine>,
) {
    let Some(landing) = fallback.landing.as_ref() else {
        return;
    };
    // an arrival counted since the landing, in the world now: not one in the realm left, counted
    // a frame late
    if arrivals.0 > landing.arrivals && !in_world.is_empty() {
        fallback.landing = None;
        return;
    }
    // a change asked for meanwhile goes ahead: it replaces the way back
    if !landing.due || fallback.changing || !changes.p0().is_empty() {
        return;
    }
    let RealmLanding {
        failed_realm, back, ..
    } = fallback.landing.take().unwrap();
    warn!(
        "the scenes of `{failed_realm}` failed to load: back to `{}` at {}",
        back.realm.realm, back.parcel
    );
    print.write(PrintConsoleLine::new(format!(
        "🔴 Teleport was not fully successful to {failed_realm} world!"
    )));
    *target = RealmInitialLocation::Parcel {
        parcel: back.parcel,
        spawn_point: None,
    };
    let SetRealm {
        realm,
        content_server_override,
        secret,
    } = back.realm;
    fallback.returning = Some((realm.clone(), secret));
    changes.p1().write(ChangeRealmEvent {
        new_realm: realm,
        content_server_override,
        response: RpcResultSender::default(),
        // the player is told whether they got back
        report: true,
    });
}

/// The systems that change realms, in order: where the player is, then the way back from a failed
/// landing, then the changes asked for.
pub fn realm_change_systems() -> ScheduleConfigs<ScheduleSystem> {
    (
        remember_where_the_player_is,
        return_after_a_failed_landing,
        change_realm,
    )
        .chain()
        .into_configs()
}

/// Switch to a new realm
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/changerealm")]
struct ChangeRealmCommand {
    new_realm: String,
    content_server_override: Option<String>,
}

fn change_realm_command(
    mut input: ConsoleCommand<ChangeRealmCommand>,
    mut writer: EventWriter<ChangeRealmEvent>,
    mut target: ResMut<RealmInitialLocation>,
    mut pending: ResMut<PendingConsoleResponses>,
) {
    if let Some(Ok(command)) = input.take() {
        *target = RealmInitialLocation::BASE;
        debug!("change realm command -> base");
        let (response, rx) = RpcResultSender::channel();
        let realm = command.new_realm.clone();
        writer.write(ChangeRealmEvent {
            new_realm: command.new_realm,
            content_server_override: command.content_server_override,
            response,
            report: false,
        });
        pending.push_receiver(
            rx,
            move |result| result.map(|()| format!("Realm set to `{realm}`")),
            input.take_responder(),
        );
    }
}

#[derive(Event, Clone)]
pub struct ChangeRealmEvent {
    pub new_realm: String,
    pub content_server_override: Option<String>,
    /// Answered once the new realm is set, or with the reason it could not be (the current realm
    /// is kept in that case).
    pub response: RpcResultSender<Result<(), String>>,
    /// Print the outcome to the console (and so the system chat): set when nothing else will tell
    /// the player, e.g. a scene that is torn down by the change it asked for.
    pub report: bool,
}

/// The ids [`change_realm`] issues, and whether a platform ban was known on its last run.
#[derive(Default)]
pub struct RealmChangeIds {
    issued: u64,
    /// The latest request's id; a stand-down issues an id of its own.
    latest_request: u64,
    was_banned: bool,
}

/// A launch's `--content-server` that waits with its realm. The launch's realm waits for the
/// player's word (`DecentralandArguments::realm_awaits_consent`), so the engine booted on another
/// one and the override, which is that realm's, was left out of the boot. The first change to
/// `realm` that lands takes it, as the boot would have; until one lands it stays, so a change that
/// fails is retried with it.
#[derive(Resource, Clone, Debug, PartialEq)]
pub struct HeldRealmContentServer {
    pub realm: String,
    pub content_server: String,
}

impl HeldRealmContentServer {
    fn is_for(&self, realm: &str) -> bool {
        map_realm_name(realm) == map_realm_name(&self.realm)
    }
}

/// A realm change being attempted, see [`change_realm`].
pub struct InFlightRealmChange {
    id: u64,
    realm: String,
    report: bool,
    /// The change arms a way back when it lands, see [`RealmFallback`].
    arms: bool,
    result: RpcResultReceiver<Result<(), RealmChangeError>>,
}

#[derive(Clone, Serialize)]
enum RealmChangeError {
    Refused(String),
    Load(String),
}

impl RealmChangeError {
    fn into_message(self) -> String {
        match self {
            Self::Refused(message) | Self::Load(message) => message,
        }
    }
}

pub fn change_realm(
    mut change_realm_requests: EventReader<ChangeRealmEvent>,
    ipfs: Res<IpfsResource>,
    mut realm_change: Local<Option<tokio::sync::watch::Receiver<Option<RealmConfig>>>>,
    mut current_realm: ResMut<CurrentRealm>,
    mut print: EventWriter<PrintConsoleLine>,
    preview_mode: Res<PreviewMode>,
    mut target: ResMut<RealmInitialLocation>,
    mut in_flight: Local<Vec<InFlightRealmChange>>,
    mut ids: Local<RealmChangeIds>,
    // the latest issued id and the refusal it carries
    mut latest_issued: Local<Option<tokio::sync::watch::Sender<world_access::Issued>>>,
    world_hold: Option<Res<WorldHold>>,
    wallet: Option<Res<Wallet>>,
    prompter: Option<Res<WorldPasswordPrompter>>,
    mut world_secret: ResMut<WorldCommsSecret>,
    (platform_ban, bounds): (Option<Res<PlatformBanStatus>>, Option<Res<PlayerBounds>>),
    (mut commands, players, mut loading, held_content_server, mut fallback, arrivals): (
        Commands,
        Query<(Entity, &Transform), With<PrimaryUser>>,
        EventWriter<LoadingEvent>,
        Option<Res<HeldRealmContentServer>>,
        ResMut<RealmFallback>,
        Res<Arrivals>,
    ),
) {
    // Polled before the realm watch: a change's result is sent after its realm config, so a
    // success seen here is applied below in this same run.
    let mut released = false;
    let mut held_realm_entered = false;
    let latest = ids.latest_request;
    in_flight.retain_mut(|change| {
        let result = match change.result.poll_once() {
            Ok(None) => return true,
            Ok(Some(result)) => result,
            Err(()) => {
                if change.id == latest {
                    loading.write(LoadingEvent::RealmResolved {
                        id: change.id,
                        result: RealmLoadResult::Refused,
                    });
                }
                return false;
            }
        };
        if result.is_ok() {
            // the way back from this landing, if it cannot fetch the new realm's scenes: where the
            // player was last in the world. A change applied after a later one was asked for lands
            // the player as well. A change within the realm the player is in has none: going back
            // would load the same realm from the same content server. Its config is published
            // before its result.
            let applied = ipfs.realm_config_receiver.borrow().as_ref().map(|config| {
                (
                    config.asked_as.clone(),
                    config.content_server_override.clone(),
                )
            });
            fallback.landing = fallback
                .last_in_world
                .clone()
                .filter(|_| change.arms)
                .filter(|back| {
                    applied.as_ref().is_none_or(|(realm, content_server)| {
                        (realm, content_server)
                            != (&back.realm.realm, &back.realm.content_server_override)
                    })
                })
                .map(|back| RealmLanding {
                    failed_realm: change.realm.clone(),
                    back,
                    landed_at: Instant::now(),
                    arrivals: arrivals.0,
                    failures: 0,
                    last_failure: None,
                    in_a_row: 0,
                    due: false,
                });
        }
        // A failed change leaves the player in the current realm, so the landing target it set up
        // for the new one must not carry over to a later change. Only the latest request owns it.
        if change.id == latest {
            if result.is_err() {
                *target = RealmInitialLocation::None;
            }
            loading.write(LoadingEvent::RealmResolved {
                id: change.id,
                result: match &result {
                    Ok(()) => RealmLoadResult::Applied,
                    Err(RealmChangeError::Refused(_)) => RealmLoadResult::Refused,
                    Err(RealmChangeError::Load(_)) => RealmLoadResult::Failed,
                },
            });
        }
        released |= result.is_ok();
        held_realm_entered |= result.is_ok()
            && held_content_server
                .as_deref()
                .is_some_and(|held| held.is_for(&change.realm));
        if change.report {
            print.write(PrintConsoleLine::new(match result {
                Ok(_) => format!("Realm set to `{}`", change.realm),
                Err(error) => format!(
                    "Failed to set realm `{}`: {}",
                    change.realm,
                    error.into_message()
                ),
            }));
        }
        false
    });

    match *realm_change {
        None => *realm_change = Some(ipfs.realm_config_receiver.clone()),
        Some(ref mut realm_change) => {
            if realm_change.has_changed().unwrap_or_default() {
                if let Some(RealmConfig {
                    about_url,
                    address: realm,
                    about,
                    connected,
                    secret,
                    spawn_parcel,
                    asked_as,
                    content_server_override,
                }) = &*realm_change.borrow_and_update()
                {
                    let mut config = about.configurations.clone().unwrap_or_default();
                    // An orchestrated engine is on no realm of its own: it hosts scenes from
                    // several at once, and its `--realm` is only where content is served from.
                    // Leaving the name set would hand every one of those scenes a realm none of
                    // them is in — the realm a scene belongs to arrives with it, on `add-scene`.
                    if common::structs::multi_tenant() {
                        config.realm_name = None;
                    }

                    *current_realm = CurrentRealm {
                        about_url: about_url.clone(),
                        address: realm.clone(),
                        connected: *connected,
                        config,
                        comms: about.comms.clone(),
                        public_url: about
                            .content
                            .as_ref()
                            .map(|c| c.public_url.clone())
                            .unwrap_or_default(),
                        spawn_parcel: *spawn_parcel,
                    };
                    // with the realm, before the comms login it starts
                    world_secret.0 = secret.clone();
                    // what a change back to it asks for
                    fallback.set_count += 1;
                    fallback.set = connected.then(|| SetRealm {
                        realm: asked_as.clone(),
                        content_server_override: content_server_override.clone(),
                        secret: secret.clone(),
                    });
                }
            }
        }
    }

    // the boot realm never lands in `in_flight`, so a lobby holds until it asks to enter a realm
    if released && world_hold.is_some() {
        commands.remove_resource::<WorldHold>();
    }
    // the launch's content server has reached its realm: a later change there carries its own
    let held_content_server = held_content_server.filter(|_| !held_realm_entered);
    if held_realm_entered {
        commands.remove_resource::<HeldRealmContentServer>();
    }

    let platform_ban = platform_ban.filter(|status| status.ban().is_some());
    let newly_banned = platform_ban.is_some() && !ids.was_banned;
    ids.was_banned = platform_ban.is_some();
    // a platform ban learnt while changes are in flight issues an id carrying the ban's refusal
    if newly_banned && !in_flight.is_empty() {
        ids.issued += 1;
        if let Some(latest_issued) = latest_issued.as_ref() {
            latest_issued.send_replace(world_access::Issued {
                id: ids.issued,
                refusal: REALM_CHANGE_BANNED,
            });
        }
    }

    if !change_realm_requests.is_empty() {
        // a run held to its parcels (`--bounds`) stays in the realm it started in, whatever asks
        // (a scene, the HUD's bridge scene, the console, a deep link): its parcels are that realm's,
        // and its walls stand there. The realm it starts in comes with the app, not as a request.
        let refused = if preview_mode.is_preview {
            Some("Changing realm is disabled in preview mode.")
        } else if bounds.is_some() {
            Some(PlayerBounds::HELD)
        } else {
            None
        };
        if let Some(refused) = refused {
            print.write(PrintConsoleLine {
                line: refused.to_owned(),
            });
            for request in change_realm_requests.read() {
                request.response.send(Err(refused.to_owned()));
            }
            // as for a change that failed: the landing asked for is not kept for a later change
            *target = RealmInitialLocation::None;
        } else {
            let mut requests = change_realm_requests.read().collect::<Vec<_>>();
            let request = requests.pop().unwrap();
            for superseded in requests {
                superseded
                    .response
                    .send(Err(world_access::SUPERSEDED.to_owned()));
            }

            let ipfs = ipfs.clone();
            let new_realm = map_realm_name(&request.new_realm);
            let content_server_override = request.content_server_override.clone().or_else(|| {
                held_content_server
                    .as_deref()
                    .filter(|held| held.is_for(&request.new_realm))
                    .map(|held| held.content_server.clone())
            });
            let response = request.response.clone();
            let (sx, rx) = RpcResultSender::channel();
            // a way back arms none of its own
            let returning = fallback
                .returning
                .take()
                .filter(|(realm, _)| *realm == request.new_realm);
            ids.issued += 1;
            ids.latest_request = ids.issued;
            let latest_issued = latest_issued.get_or_insert_with(|| {
                tokio::sync::watch::channel(world_access::Issued {
                    id: 0,
                    refusal: world_access::SUPERSEDED,
                })
                .0
            });
            // while banned, an earlier change this one supersedes still answers the ban
            latest_issued.send_replace(world_access::Issued {
                id: ids.issued,
                refusal: if platform_ban.is_some() {
                    REALM_CHANGE_BANNED
                } else {
                    world_access::SUPERSEDED
                },
            });
            let superseded = world_access::Superseded {
                latest: latest_issued.subscribe(),
                id: ids.issued,
            };
            in_flight.push(InFlightRealmChange {
                id: ids.issued,
                realm: request.new_realm.clone(),
                report: request.report,
                arms: returning.is_none(),
                result: rx,
            });
            loading.write(LoadingEvent::RealmRequested {
                id: ids.issued,
                origin: players
                    .single()
                    .ok()
                    .map(|(entity, transform)| LoadingOrigin::now(entity, transform.translation)),
                held: world_hold.is_some(),
            });
            // A world is entered only once it says the player may (see world_access). Not on a
            // server (it hosts, it never enters) and not without an identity (nothing to check
            // against, and no comms to be kept out of).
            let world = world_access::world_name(&new_realm)
                .filter(|_| !server_mode())
                .zip(wallet.as_deref().filter(|w| w.address().is_some()).cloned());
            // re-entering the current world, or going back to the one a change left: its password
            // is known
            let known_secret = match returning {
                Some((_, secret)) => secret,
                None => world
                    .as_ref()
                    .filter(|(world, _)| {
                        world_access::world_name(&current_realm.about_url).as_ref() == Some(world)
                    })
                    .and_then(|_| world_secret.0.clone()),
            };
            let prompter = prompter.as_deref().cloned();
            let client = ipfs.client();
            let banned = platform_ban.is_some();
            IoTaskPool::get()
                .spawn_compat(async move {
                    let mut superseded = superseded;
                    let result = async {
                        // a known platform ban refuses the change before world access
                        if banned {
                            return Err(RealmChangeError::Refused(REALM_CHANGE_BANNED.to_owned()));
                        }
                        let secret = match &world {
                            Some((world, wallet)) => {
                                world_access::check_world_access(
                                    &new_realm,
                                    world,
                                    wallet,
                                    known_secret,
                                    &client,
                                    prompter.as_ref(),
                                    &mut superseded,
                                )
                                .await?
                            }
                            None => None,
                        };
                        if superseded.is_superseded() {
                            return Err(RealmChangeError::Refused(superseded.refusal()));
                        }
                        ipfs.set_realm(new_realm, content_server_override, secret)
                            .await
                            .map_err(|e| RealmChangeError::Load(e.to_string()))
                    }
                    .await;
                    response.send(result.clone().map_err(RealmChangeError::into_message));
                    sx.send(result);
                })
                .detach();
        }
    }
    fallback.changing = !in_flight.is_empty();
}

pub fn map_realm_name(request: &str) -> String {
    if common::trusted_realm::is_world_name(request) {
        common::base_domain::url(
            common::base_domain::Service::WorldsServer,
            &format!("/world/{request}"),
        )
    } else {
        request.to_owned()
    }
}

pub struct IpfsModifier {
    pub base_url: Option<String>,
}

#[derive(Clone)]
pub struct IpfsEntity {
    pub collection: ContentMap,
    pub metadata: Option<String>,
}

#[derive(Default)]
pub struct IpfsContext {
    require_content_map: bool,
    about_url: String,
    base_url: String,
    entities: HashMap<String, IpfsEntity>,
    about: Option<ServerAbout>,
    modifiers: HashMap<String, IpfsModifier>,
    num_slots: usize,
}

impl IpfsContext {
    /// The prefix an entity's content hashes are fetched under (`{prefix}{hash}`): the
    /// `baseUrl` its urn carried, else the realm's contents endpoint.
    fn contents_base_url(&self, hash: &str) -> Option<String> {
        self.modifiers
            .get(hash)
            .and_then(|m| m.base_url.clone())
            .or_else(|| {
                self.about
                    .as_ref()
                    .and_then(ServerAbout::content_url)
                    .map(|url| format!("{url}/contents/"))
            })
    }
}

fn clean_cache(mut exit: EventReader<AppExit>, config: Res<AppConfig>, ipfas: IpfsAssetServer) {
    if exit.read().last().is_some() {
        ipfas.ipfs().trim_cache(config.cache_bytes);
    }
}

/// Realm state broadcast over the realm-config watch channel.
pub struct RealmConfig {
    pub about_url: String,
    pub address: String,
    pub about: ServerAbout,
    /// whether we actually connected; false when realm resolution failed
    pub connected: bool,
    /// The password the realm (a world) was entered with, for its signed comms login
    pub secret: Option<String>,
    /// The parcel the realm (a world) spawns players on, from its manifest
    pub spawn_parcel: Option<IVec2>,
    /// The realm's address as the change to it resolved it (a world name mapped to its server), and
    /// the content server asked for with it: a change back to this realm asks for them again
    pub asked_as: String,
    pub content_server_override: Option<String>,
}

fn server_retry_delay(
    status: StatusCode,
    headers: &reqwest::header::HeaderMap,
) -> Option<Duration> {
    if !matches!(
        status,
        StatusCode::TOO_MANY_REQUESTS | StatusCode::SERVICE_UNAVAILABLE
    ) {
        return None;
    }
    let value = headers.get(reqwest::header::RETRY_AFTER)?.to_str().ok()?;
    let now = web_time::SystemTime::now()
        .duration_since(web_time::UNIX_EPOCH)
        .ok()?;
    platform::http::parse_retry_after(value, std::time::UNIX_EPOCH + now)
}

fn readiness_retry_delay(
    status: StatusCode,
    headers: &reqwest::header::HeaderMap,
    remaining: Duration,
    retries: &mut u8,
) -> Option<Duration> {
    let delay = if let Some(delay) = server_retry_delay(status, headers) {
        if *retries >= 3 || delay > platform::http::MAX_RETRY_AFTER || delay >= remaining {
            return None;
        }
        *retries += 1;
        delay
    } else {
        Duration::from_millis(150)
    };
    (delay < remaining).then_some(delay)
}

pub struct IpfsIo {
    /// How long a realm change waits for each answer of the new realm, `REALM_ANSWER_LIMIT`.
    realm_answer_limit: Duration,
    /// Whether a connected realm has been published: before one (boot), a failed change publishes
    /// its realm as disconnected.
    realm_published: AtomicBool,
    /// Effective preview-only delay before a real outbound request, without holding a slot.
    preview_delay_ms: AtomicU32,
    is_preview: bool, // determines whether we always retry failed assets immediately
    default_io: Box<dyn ErasedAssetReader>,
    default_fs_path: Option<PathBuf>,
    next_cache_part: AtomicU64,
    realm_config_receiver: tokio::sync::watch::Receiver<Option<RealmConfig>>,
    realm_config_sender: tokio::sync::watch::Sender<Option<RealmConfig>>,
    pub context: AsyncRwLock<IpfsContext>,
    request_slots: Arc<PriorityGate>,
    request_metrics: RequestMetrics,
    reqno: AtomicU16,
    static_files: HashMap<&'static str, &'static str>,
    // Directories `file://` urls may read from. file realms are only minted by
    // lookup_local_realm from a locally-supplied path (which registers its root here) — but a
    // `file://` baseUrl can also be smuggled in a urn from a remote realm/portable, and those
    // must not read local disk.
    #[cfg(not(target_arch = "wasm32"))]
    allowed_file_roots: std::sync::RwLock<Vec<PathBuf>>,
    client: reqwest::Client,
    // downloads under way, by url (`share_download`)
    in_flight: InFlightDownloads,
    // urls that failed, answered from memory on a repeat request (`failed_remotes`)
    failed_remotes: std::sync::Mutex<FailedRemotes>,
    pub(crate) bevy_variants: bevy_variants::BevyVariants,
    // cached entries checked after a failed load (`cache_heal`)
    pub(crate) cache_heals: cache_heal::CacheHeals,
    #[cfg(feature = "ipfs_debug")]
    debug_overlay_sender: tokio::sync::mpsc::UnboundedSender<IpfsDebug>,
}

impl IpfsIo {
    pub fn new(
        is_preview: bool,
        default_io: Box<dyn ErasedAssetReader>,
        default_fs_path: Option<PathBuf>,
        static_paths: HashMap<&'static str, &'static str>,
        num_slots: usize,
        #[cfg(feature = "ipfs_debug")] debug_overlay_sender: tokio::sync::mpsc::UnboundedSender<
            IpfsDebug,
        >,
    ) -> Self {
        let (sender, receiver) = tokio::sync::watch::channel(None);

        Self {
            is_preview,
            default_io,
            default_fs_path,
            next_cache_part: AtomicU64::new(0),
            realm_config_receiver: receiver,
            realm_config_sender: sender,
            context: AsyncRwLock::new(IpfsContext {
                num_slots,
                ..Default::default()
            }),
            request_slots: PriorityGate::new(num_slots),
            request_metrics: RequestMetrics::default(),
            preview_delay_ms: AtomicU32::new(0),
            reqno: default(),
            static_files: static_paths,
            #[cfg(not(target_arch = "wasm32"))]
            allowed_file_roots: Default::default(),
            realm_answer_limit: REALM_ANSWER_LIMIT,
            realm_published: AtomicBool::new(false),
            client: platform::http_client_builder()
                .connect_timeout(Duration::from_secs(5))
                .use_native_tls()
                .user_agent("DCLExplorer/0.1")
                .build()
                .unwrap(),
            in_flight: Default::default(),
            failed_remotes: Default::default(),
            bevy_variants: Default::default(),
            cache_heals: Default::default(),
            #[cfg(feature = "ipfs_debug")]
            debug_overlay_sender,
        }
    }

    fn preview_request_delay(&self) -> Option<Duration> {
        if !self.is_preview {
            return None;
        }
        let ms = self.preview_delay_ms.load(Ordering::Relaxed);
        (ms > 0).then(|| Duration::from_millis(ms.into()))
    }

    /// Allow `file://` reads under `root` (canonical). See `allowed_file_roots`.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn add_allowed_file_root(&self, root: PathBuf) {
        let mut roots = self.allowed_file_roots.write_ignore_poison();
        if !roots.contains(&root) {
            roots.push(root);
        }
    }

    pub fn trim_cache(&self, max_size: u64) {
        let Some(cache_path) = self.cache_path() else {
            return;
        };

        let Ok(folder) = std::fs::read_dir(cache_path) else {
            return;
        };

        let mut files = folder
            .filter_map(|f| {
                let Ok(f) = f else { return None };

                let Ok(metadata) = f.metadata() else {
                    return None;
                };

                if metadata.is_file() {
                    let accessed = metadata
                        .accessed()
                        .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
                    Some((accessed, (metadata.len(), f.path())))
                } else {
                    None
                }
            })
            .collect::<Vec<_>>();

        files.sort_by_key(|(time, _)| *time);

        let mut total_size = 0;
        for (_, (_, to_delete)) in files.iter().rev().skip_while(|(_, (size, path))| {
            total_size += *size;
            debug!("keeping {path:?}, total now {total_size}/{max_size}");
            total_size < max_size
        }) {
            if let Err(e) = std::fs::remove_file(to_delete) {
                warn!("failed to remove cache file {to_delete:?}: {e}");
            }
        }
    }

    /// An entity that owns downloads under `hash` (a scene root, an avatar wearing a wearable)
    /// has appeared: its requests rank by `key`, the best of its holders' for a shared hash,
    /// until `release_download_priority`. A request whose hash nobody registered ranks with the
    /// requests that have no hash, after every registered one; a hash released while requests
    /// of its wait ranks last.
    pub fn register_download_priority(&self, hash: &str, key: LoadPriority) {
        self.request_slots.register(hash, key);
    }

    /// The owner of downloads under `hash` has gone.
    pub fn release_download_priority(&self, hash: &str) {
        self.request_slots.unregister(hash);
    }

    /// This frame's keys for the registered hashes, written in place: the first write of a hash
    /// replaces its key, later writes in the same call take the best.
    pub fn update_download_priorities<'a>(
        &self,
        keys: impl IntoIterator<Item = (&'a str, LoadPriority)>,
    ) {
        self.request_slots.publish(keys);
    }

    pub fn scene_priority(&self, scene: &str) -> Option<LoadPriority> {
        self.request_slots.scene_priority(scene)
    }

    /// Whether a grant before the next frame may read the download priorities: a download
    /// waits for a request slot, or holds one whose release can go to a newcomer.
    pub fn reads_download_priorities(&self) -> bool {
        self.request_slots.reads_keys()
    }

    /// The request slots themselves, for callers that queue their own tickets (tests).
    pub fn request_slots(&self) -> &Arc<PriorityGate> {
        &self.request_slots
    }

    /// Require deployed scene files even when the guest runs in client mode.
    /// Call before starting any scene so a URL miss cannot reach the cache or network.
    pub fn require_scene_content_map(&self) {
        self.context.blocking_write().require_content_map = true;
    }

    pub fn set_concurrent_remote_count(&self, count: usize) {
        let mut context = self.context.blocking_write();
        if count == context.num_slots {
            return;
        }

        if count > context.num_slots {
            self.request_slots.add_permits(count - context.num_slots);
            context.num_slots = count;
        } else {
            let freed = self.request_slots.forget_permits(context.num_slots - count);
            if freed != context.num_slots - count {
                // we couldn't free enough permits, never mind
                warn!(
                    "could only free {freed} permits, will catch up on settings apply or restart"
                );
            }
            context.num_slots -= freed;
        }
    }

    /// Switch to `new_realm`. The current realm is only left once the new one has answered, so a
    /// failure keeps the player where they are; before any realm was published (boot) a failure is
    /// published as a disconnected realm, as before. Not after: a change superseded by another
    /// that has cleared the about would otherwise publish its own failure over the other.
    pub async fn set_realm(
        &self,
        new_realm: String,
        content_server_override: Option<String>,
        secret: Option<String>,
    ) -> Result<(), anyhow::Error> {
        let res = self
            .set_realm_inner(new_realm.clone(), content_server_override, secret)
            .await;
        if let Err(e) = &res {
            error!("failed to set realm: {e}");
            if !self.realm_published.load(Ordering::SeqCst) {
                self.realm_config_sender
                    .send(Some(RealmConfig {
                        about_url: new_realm.clone(),
                        address: new_realm.clone(),
                        about: Default::default(),
                        connected: false,
                        secret: None,
                        spawn_parcel: None,
                        asked_as: new_realm,
                        content_server_override: None,
                    }))
                    .expect("channel closed");
            }
        }
        res
    }

    pub fn set_realm_about(&self, about: ServerAbout) {
        let mut write = self.context.blocking_write();
        write.base_url = String::default();
        write.about = Some(about.clone());
        self.realm_published.store(true, Ordering::SeqCst);
        self.realm_config_sender
            .send(Some(RealmConfig {
                about_url: "manual value".to_owned(),
                address: "manual value".to_owned(),
                about,
                connected: true,
                secret: None,
                spawn_parcel: None,
                asked_as: "manual value".to_owned(),
                content_server_override: None,
            }))
            .expect("channel closed");
    }

    pub async fn get_realm_info(&self) -> (String, Option<ServerAbout>) {
        let context = self.context.read().await;
        (
            context
                .about_url
                .strip_suffix("/about")
                .unwrap_or(&context.about_url)
                .to_owned(),
            context.about.clone(),
        )
    }

    async fn set_realm_inner(
        &self,
        new_realm: String,
        content_server_override: Option<String>,
        secret: Option<String>,
    ) -> Result<(), anyhow::Error> {
        let limit = self.realm_answer_limit;
        let no_answer = |what: &str| anyhow!("the realm's {what} did not answer within {limit:?}");
        let (final_url, mut about) = platform::within(limit, async {
            let mut retries = 0;
            loop {
                let about_raw = platform::TracedJsonResponse::send(
                    self.client.get(format!("{new_realm}/about")),
                )
                .await
                .map_err(|e| anyhow!(e))?;
                if about_raw.status() != StatusCode::OK {
                    return Err(anyhow!("status: {}", about_raw.discard()));
                }
                let final_url = about_raw.url().to_string();
                let about = about_raw.json::<ServerAbout>().await?;
                // with no scenes and no map data, we will not have much of value
                // sometimes this occurs for misdeployed load balancers, so let's retry a couple of times
                retries += 1;
                if retries == 3
                    || about.configurations.as_ref().is_some_and(|config| {
                        config
                            .scenes_urn
                            .as_ref()
                            .is_some_and(|scenes| !scenes.is_empty())
                            || config.map.is_some()
                    })
                {
                    return Ok((final_url, about));
                }
            }
        })
        .await
        .unwrap_or_else(|| Err(no_answer("about")))?;

        // The destination answered: only now leave the current realm.
        self.realm_config_sender.send(None).expect("channel closed");
        let mut write = self.context.write().await;
        if write.about.is_some() {
            info!("disconnecting");
        }

        write.about = None;
        drop(write);

        if let Err(e) = platform::within(limit, self.update_scene_urns(&mut about, &new_realm))
            .await
            .unwrap_or_else(|| Err(no_answer("scene list")))
        {
            error!("failed to update scene urns: {e}");
        }
        let spawn_parcel =
            match platform::within(limit, self.world_spawn_parcel(&about, &new_realm))
                .await
                .unwrap_or_else(|| Err(no_answer("manifest")))
            {
                Ok(spawn_parcel) => spawn_parcel,
                Err(e) => {
                    warn!("failed to fetch the world manifest: {e}");
                    None
                }
            };

        let mut write = self.context.write().await;
        if let (Some(cs), Some(content)) = (&content_server_override, about.content.as_mut()) {
            content.public_url = format!("{cs}/content/");
        }
        about.trim_public_urls();
        let base_url = about
            .content_url()
            .map(|c| c.strip_suffix("/content").unwrap_or(c));
        write.base_url = base_url.unwrap_or(&final_url).to_owned();
        write.about_url = final_url.clone();
        write.about = Some(about.clone());
        self.realm_published.store(true, Ordering::SeqCst);
        self.realm_config_sender
            .send(Some(RealmConfig {
                about_url: final_url,
                address: write.base_url.clone(),
                about,
                connected: true,
                secret,
                spawn_parcel,
                asked_as: new_realm,
                content_server_override,
            }))
            .expect("channel closed");
        Ok(())
    }

    async fn connected(&self) -> Result<(), anyhow::Error> {
        if self.realm_config_receiver.borrow().is_some() {
            return Ok(());
        }

        let mut watcher = self.realm_config_receiver.clone();

        loop {
            if self.realm_config_receiver.borrow().is_some() {
                return Ok(());
            }

            watcher.changed().await?;
        }
    }

    pub fn add_collection(
        &self,
        hash: String,
        collection: ContentMap,
        modifier: Option<IpfsModifier>,
        metadata: Option<String>,
    ) {
        Self::insert_collection(
            &mut self.context.blocking_write(),
            hash,
            collection,
            modifier,
            metadata,
        );
    }

    /// [`Self::add_collection`] for async code (an asset loader), which must not block.
    pub async fn add_collection_async(
        &self,
        hash: String,
        collection: ContentMap,
        modifier: Option<IpfsModifier>,
        metadata: Option<String>,
    ) {
        Self::insert_collection(
            &mut *self.context.write().await,
            hash,
            collection,
            modifier,
            metadata,
        );
    }

    fn insert_collection(
        context: &mut IpfsContext,
        hash: String,
        collection: ContentMap,
        modifier: Option<IpfsModifier>,
        metadata: Option<String>,
    ) {
        let entity = IpfsEntity {
            collection,
            metadata,
        };

        if let Some(modifier) = modifier {
            context.modifiers.insert(hash.clone(), modifier);
        }

        context.entities.insert(hash, entity);
    }

    /// Merge additional path→hash entries into an existing collection (creating it if absent),
    /// WITHOUT clobbering the collection's other entries — unlike `add_collection`, which replaces.
    /// Injects imported-asset files into the *current scene's* content map at runtime.
    pub async fn merge_collection(&self, hash: &str, extra: ContentMap) {
        let mut write = self.context.write().await;
        match write.entities.get_mut(hash) {
            Some(entity) => entity.collection.0.extend(extra.0),
            None => {
                write.entities.insert(
                    hash.to_owned(),
                    IpfsEntity {
                        collection: extra,
                        metadata: None,
                    },
                );
            }
        }
    }

    /// True if bytes for `hash` are already in the on-disk content cache.
    pub fn is_cached(&self, hash: &str) -> bool {
        self.cache_path()
            .and_then(|p| p.join_relative(hash))
            .map(|p| p.exists())
            .unwrap_or(false)
    }

    pub fn cache_path(&self) -> Option<&Path> {
        self.default_fs_path.as_deref()
    }

    /// The cached bytes under `key` on native. Web reads go through `web_cache`.
    async fn read_disk_cache(&self, key: &CacheKey) -> Result<Option<Vec<u8>>, std::io::Error> {
        let Some(cached) = self
            .cache_path()
            .and_then(|root| root.join_relative(key.name()))
        else {
            return Ok(None);
        };
        let Ok(mut reader) = self.default_io.read(&cached).await else {
            return Ok(None);
        };
        let mut buffer = Vec::default();
        reader.read_to_end(&mut buffer).await?;
        Ok(Some(buffer))
    }

    /// A registered export can supply the same immutable bytes to any scene.
    #[cfg(not(target_arch = "wasm32"))]
    async fn read_file_realm_cid(&self, hash: &str) -> Option<Vec<u8>> {
        if !content_hash::is_content_hash_filename(hash) {
            return None;
        }
        let roots = self.allowed_file_roots.read_ignore_poison().clone();
        for root in roots {
            let Ok(path) = async_fs::canonicalize(root.join_relative(hash)?).await else {
                continue;
            };
            if !path.starts_with(&root)
                || !async_fs::metadata(&path)
                    .await
                    .is_ok_and(|entry| entry.is_file())
            {
                continue;
            }
            if let Ok(bytes) = async_fs::read(path).await {
                if content_hash::matches_content_hash(hash, &bytes) {
                    return Some(bytes);
                }
            }
        }
        None
    }

    /// Drops the native cache entry under `key` and returns whether it existed. Web eviction
    /// goes through `web_cache`.
    #[cfg(not(target_arch = "wasm32"))]
    async fn forget_disk_cache(&self, key: &CacheKey) -> Result<bool, std::io::Error> {
        let Some(cached) = self
            .cache_path()
            .and_then(|root| root.join_relative(key.name()))
        else {
            return Ok(false);
        };
        match async_fs::remove_file(&cached).await {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error),
        }
    }

    // load entities from pointers and cache urls
    pub fn active_entities(
        self: &Arc<Self>,
        request: ActiveEntitiesRequest,
        endpoint: Option<&str>,
    ) -> ActiveEntityTask {
        let active_url = match endpoint {
            Some(url) => Some(url.to_owned()),
            None => self
                .realm_config_receiver
                .borrow()
                .as_ref()
                .and_then(|c| c.about.content.as_ref())
                .map(|content| content.public_url.to_owned()),
        }
        .map(|url| format!("{url}/entities/active"));

        match request {
            ActiveEntitiesRequest::Pointers(pointers) => {
                let client = self.client.clone();
                let delay = self.preview_request_delay();
                IoTaskPool::get().spawn_compat(async move {
                    let active_url = active_url.ok_or(anyhow!("not connected"))?;
                    if let Some(delay) = delay {
                        async_std::task::sleep(delay).await;
                    }
                    let body = serde_json::to_string(&ActiveEntitiesPointersRequest { pointers })?;
                    // Headers-phase timeout + body inactivity timeout (the total is
                    // left unbounded, so a large-but-progressing response — e.g. bulk
                    // scene resolution — isn't killed mid-transfer).
                    let fetched = platform::fetch(
                        client
                            .post(active_url)
                            .header("content-type", "application/json")
                            .body(body),
                        Duration::from_secs(30),
                        Duration::from_secs(10),
                    )
                    .await
                    .map_err(|e| fetch_error(e, "active-entities"))?;
                    let active_entities: ActiveEntitiesResponse =
                        serde_json::from_slice(&fetched.body).map_err(|e| anyhow!(e))?;
                    let mut res = Vec::default();
                    for entity in active_entities.0 {
                        // return active entity struct
                        res.push(EntityDefinition {
                            id: entity.id.unwrap(),
                            pointers: entity.pointers,
                            metadata: entity.metadata,
                            content: ContentMap::from_content(
                                entity
                                    .content
                                    .into_iter()
                                    .map(|ipfs| (ipfs.file, ipfs.hash)),
                            ),
                        });
                    }

                    Ok(res)
                })
            }
        }
    }

    /// The scene definitions at `paths`, for a realm that lists its scenes. A definition that
    /// is gone (a definitive status, or not a definition) is left out; the answer says whether
    /// one that may come back is unread ([`SceneDefinitions::unread`]).
    ///
    /// A `patient` read reads them as any content. Otherwise the loader may hold a landing on
    /// what this answers, so the read is bounded. The definitions are read a batch
    /// at a time. A quick failure is asked again as for any content, but a host slow to answer
    /// is not waited out, so a content server that never answers is known in
    /// `LANDING_DEFINITION_WAIT` while a slow but progressing transfer completes. Once that wait
    /// has passed with no definition answered at all (the content server down or hanging), no
    /// further batch is started.
    pub fn scene_definitions(
        self: &Arc<Self>,
        paths: Vec<IpfsPath>,
        patient: bool,
    ) -> SceneDefinitionsTask {
        let ipfs = self.clone();
        IoTaskPool::get().spawn_compat(async move {
            let mut answer = SceneDefinitions::default();
            if patient {
                for path in paths.iter() {
                    match read_definition(&ipfs, path, None).await {
                        Ok(ent) => answer.read.extend(ent),
                        Err(may_pass) => answer.unread |= may_pass,
                    }
                }
                return answer;
            }
            let policy = FetchPolicy {
                headers_timeout: LANDING_DEFINITION_WAIT.min(ipfs.realm_answer_limit),
                patient: false,
                ..FetchPolicy::CONTENT
            };
            let width = LANDING_DEFINITION_WIDTH.min(ipfs.context.read().await.num_slots.max(1));
            let started = web_time::Instant::now();
            let mut answered = false;
            let mut paths = paths.into_iter().peekable();
            while paths.peek().is_some() {
                if !answered && started.elapsed() >= policy.headers_timeout {
                    break;
                }
                let reads = paths
                    .by_ref()
                    .take(width)
                    .map(|path| {
                        let ipfs = ipfs.clone();
                        IoTaskPool::get().spawn_compat(async move {
                            read_definition(&ipfs, &path, Some(policy)).await
                        })
                    })
                    .collect::<Vec<_>>();
                for read in reads {
                    match read.await {
                        Ok(ent) => {
                            answered = true;
                            answer.read.extend(ent);
                        }
                        Err(may_pass) => {
                            answered |= !may_pass;
                            answer.unread |= may_pass;
                        }
                    }
                }
            }
            // the batches not started
            answer.unread |= paths.peek().is_some();
            answer
        })
    }

    /// Every active scene of the realm, from the content server's `GET /entities/active/scenes`
    /// (the content server of `endpoint`, else the realm's). An unchanged list is revalidated, not
    /// downloaded again: natively the last list that parsed is kept in the disk cache with its
    /// `ETag` ([`active_scenes_cache_key`]) and asked for with `If-None-Match`, a `304` reusing it;
    /// on web the browser's HTTP cache does the same. Older content servers do not serve it: the
    /// error then is a `status: 404 Not Found`, and the caller resolves parcels with
    /// [`Self::active_entities`] instead.
    pub fn active_scenes(self: &Arc<Self>, endpoint: Option<&str>) -> ActiveScenesTask {
        let url = match endpoint {
            Some(url) => Some(url.to_owned()),
            None => self
                .realm_config_receiver
                .borrow()
                .as_ref()
                .and_then(|c| c.about.content.as_ref())
                .map(|content| content.public_url.to_owned()),
        }
        .map(|url| format!("{url}/entities/active/scenes"));
        let io = self.clone();
        IoTaskPool::get().spawn_compat(async move {
            let url = url.ok_or(anyhow!("not connected"))?;
            let key = CacheKey::Url(active_scenes_cache_key(&url));
            let cached = io
                .read_disk_cache(&key)
                .await
                .ok()
                .flatten()
                .and_then(split_kept_scene_list);
            let mut request = io.client.get(url);
            if let Some((etag, _)) = &cached {
                request = request.header(reqwest::header::IF_NONE_MATCH, etag.as_str());
            }
            let fetched =
                platform::fetch(request, Duration::from_secs(30), Duration::from_secs(10)).await;
            match (fetched, cached) {
                (Ok(fetched), _) => {
                    let scenes = serde_json::from_slice(&fetched.body)?;
                    let etag = fetched
                        .headers
                        .get(reqwest::header::ETAG)
                        .and_then(|etag| etag.to_str().ok());
                    if let Some(etag) = etag.filter(|etag| !etag.contains('\n')) {
                        if fetched.body.len() <= MAX_KEPT_SCENE_LIST {
                            let kept = [etag.as_bytes(), b"\n", &fetched.body].concat();
                            if let Err(e) = io.cache_bytes(key.name(), &kept).await {
                                warn!("could not keep the active scene list: {e}");
                            }
                        }
                    }
                    Ok(ActiveSceneList {
                        scenes,
                        from_kept_copy: false,
                    })
                }
                (Err(platform::FetchError::Status(status, _)), Some((_, body)))
                    if status == reqwest::StatusCode::NOT_MODIFIED =>
                {
                    let scenes = serde_json::from_slice(&body);
                    if scenes.is_err() {
                        #[cfg(not(target_arch = "wasm32"))]
                        let _ = io.forget_disk_cache(&key).await;
                    }
                    Ok(ActiveSceneList {
                        scenes: scenes?,
                        from_kept_copy: true,
                    })
                }
                (Err(e), _) => Err(fetch_error(e, "active scene list")),
            }
        })
    }

    pub fn client(&self) -> reqwest::Client {
        self.client.clone()
    }

    pub async fn ipfs_hash(&self, ipfs_path: &IpfsPath) -> Option<String> {
        ipfs_path.hash(&*self.context.read().await)
    }

    pub async fn entity_definition(&self, hash: &str) -> Option<(IpfsEntity, String)> {
        let context = self.context.read().await;
        Some((
            context.entities.get(hash)?.clone(),
            context.contents_base_url(hash).unwrap_or_default(),
        ))
    }

    pub fn base_urls(&self) -> HashMap<String, String> {
        self.context
            .blocking_read()
            .modifiers
            .iter()
            .filter_map(|(k, v)| {
                v.base_url
                    .as_ref()
                    .map(|burl| (k.to_owned(), burl.to_owned()))
            })
            .collect()
    }

    // note - blocking. use from a blockable thread
    pub fn content_url(&self, file_path: &str, content_hash: &str) -> Option<String> {
        let ipfs_path = IpfsPath::new(IpfsType::new_content_file(
            content_hash.to_owned(),
            file_path.to_owned(),
        ));
        let res = ipfs_path.to_url(&self.context.blocking_read()).ok();
        res
    }

    /// Poll the scene's content server until each of `file_paths` (resolved via the scene
    /// collection) is fetchable, sharing one `timeout` budget; returns whether all became available.
    /// Used after writing imported files to wait for the dev server to index them before the
    /// renderer first tries to load them.
    pub async fn await_contents_available(
        &self,
        file_paths: &[String],
        content_hash: &str,
        timeout: Duration,
    ) -> bool {
        let deadline = Instant::now() + timeout;
        let mut all = true;
        for file_path in file_paths {
            let Some(url) = self.content_url(file_path, content_hash) else {
                all = false;
                continue;
            };
            let mut retries = 0;
            loop {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    all = false;
                    break;
                }
                let Ok(response) = async_std::future::timeout(
                    remaining,
                    self.client
                        .get(&url)
                        .timeout(Duration::from_secs(10))
                        .send(),
                )
                .await
                else {
                    all = false;
                    break;
                };
                let delay = match response {
                    Ok(resp) if resp.status().is_success() => break,
                    Ok(resp) => readiness_retry_delay(
                        resp.status(),
                        resp.headers(),
                        deadline.saturating_duration_since(Instant::now()),
                        &mut retries,
                    ),
                    Err(_) => Some(Duration::from_millis(150)),
                };
                let Some(delay) =
                    delay.filter(|d| *d < deadline.saturating_duration_since(Instant::now()))
                else {
                    all = false;
                    break;
                };
                async_std::task::sleep(delay).await;
            }
        }
        all
    }

    /// For a `dcl start` scene — whose files the dev server addresses by
    /// `b64-<base64(`{absolutePath}-{machineId}`)>` (see @dcl/sdk-commands `b64HashingFunction`) and
    /// serves by decoding that back to a path — compute the hash a newly-written file at
    /// project-relative `rel` (original case) will be served under, so the live content-map merge
    /// uses the dev server's hash rather than the source CID (which it doesn't know, hence the 404s
    /// that only a reload fixed). Recovers the project root + machine id from any existing `b64-`
    /// entry in the scene's collection. Returns None when the scene isn't b64-addressed (native /
    /// deployed scenes — there the source hash + local cache is used instead).
    pub async fn local_b64_hash_for(&self, scene_hash: &str, rel: &str) -> Option<String> {
        use base64::{prelude::BASE64_STANDARD, Engine};
        let read = self.context.read().await;
        let collection = &read.entities.get(scene_hash)?.collection;
        for (key, h) in collection.0.iter() {
            let Some((project_root, machine_id)) = b64_parts(key, h) else {
                continue;
            };
            let abs = format!("{project_root}/{rel}-{machine_id}");
            return Some(format!("b64-{}", BASE64_STANDARD.encode(abs.as_bytes())));
        }
        None
    }

    /// The clean absolute project root of a `dcl start` scene, recovered from any existing `b64-`
    /// collection entry — a file's encoded path has clean directory segments (only the filename
    /// carries the `-machineId` suffix), so slicing before `/{key}-` yields the real root. None for
    /// native/deployed scenes (entries aren't in the `b64-<path>-machineId` form). Lets the web save
    /// locate the project folder under a granted directory handle.
    pub async fn local_project_root(&self, scene_hash: &str) -> Option<String> {
        let read = self.context.read().await;
        let collection = &read.entities.get(scene_hash)?.collection;
        for (key, h) in collection.0.iter() {
            if let Some((project_root, _)) = b64_parts(key, h) {
                return Some(project_root);
            }
        }
        None
    }

    /// The stored entity metadata (the scene's scene.json) for a scene, if any.
    pub async fn scene_metadata(&self, scene_hash: &str) -> Option<String> {
        self.context
            .read()
            .await
            .entities
            .get(scene_hash)?
            .metadata
            .clone()
    }

    /// The sorted file paths in a scene's content map (the collection keys), or empty if the scene
    /// isn't loaded. For the editor's content-file pickers; includes imported assets merged into the
    /// collection. Paths are lowercased (as stored).
    pub async fn scene_content_files(&self, scene_hash: &str) -> Vec<String> {
        let read = self.context.read().await;
        let mut files: Vec<String> = read
            .entities
            .get(scene_hash)
            .map(|e| e.collection.0.keys().cloned().collect())
            .unwrap_or_default();
        files.sort();
        files
    }

    /// Re-fetch the current scene's entity from its content server and replace the collection. A
    /// `dcl start` dev server's content map is the *entire* project glob (minus .dclignore), not
    /// just the referenced files, so this picks up files added to the project *outside* the editor
    /// without a scene reload. Imported assets (written to disk by `/init_asset`) are naturally
    /// included. Acts only on local (`dcl start`, b64-addressed) scenes — deployed scenes have an
    /// immutable content map. Returns true if the collection was refreshed.
    pub async fn refresh_scene_collection(self: &Arc<Self>, scene_hash: &str) -> bool {
        // local scenes only; deployed content maps don't change
        if self.local_project_root(scene_hash).await.is_none() {
            return false;
        }
        // the scene's base parcel pointer, from its stored scene.json
        let pointer = {
            let read = self.context.read().await;
            read.entities
                .get(scene_hash)
                .and_then(|e| e.metadata.as_deref())
                .and_then(|m| serde_json::from_str::<serde_json::Value>(m).ok())
                .and_then(|j| {
                    j.get("scene")
                        .and_then(|s| s.get("base"))
                        .and_then(|b| b.as_str())
                        .map(str::to_owned)
                })
        };
        let Some(pointer) = pointer else {
            return false;
        };
        let Ok(defs) = self
            .active_entities(ActiveEntitiesRequest::Pointers(vec![pointer]), None)
            .await
        else {
            return false;
        };
        // exactly one scene at the base parcel; match by id when present, else take the first
        let Some(def) = defs
            .iter()
            .find(|d| d.id == scene_hash)
            .or_else(|| defs.first())
        else {
            return false;
        };
        let collection = def.content.clone();
        let mut write = self.context.write().await;
        match write.entities.get_mut(scene_hash) {
            Some(entity) => {
                entity.collection = collection;
                true
            }
            None => false,
        }
    }

    pub fn about_url(&self) -> Option<String> {
        self.realm_config_receiver
            .borrow()
            .as_ref()
            .map(|c| c.about_url.clone())
    }

    pub fn lambda_endpoint(&self) -> Option<String> {
        self.realm_config_receiver
            .borrow()
            .as_ref()
            .and_then(|c| c.about.lambdas.as_ref())
            .map(|l| l.public_url.clone())
    }

    pub fn contents_endpoint(&self) -> Option<String> {
        self.realm_config_receiver
            .borrow()
            .as_ref()
            .and_then(|c| c.about.content.as_ref())
            .map(|content| format!("{}/contents/", content.public_url))
    }

    pub fn entities_endpoint(&self) -> Option<String> {
        self.realm_config_receiver
            .borrow()
            .as_ref()
            .and_then(|c| c.about.content.as_ref())
            .map(|content| format!("{}/entities/", content.public_url))
    }

    async fn update_scene_urns(
        &self,
        about: &mut ServerAbout,
        new_realm: &str,
    ) -> Result<(), anyhow::Error> {
        let scenes_raw =
            platform::TracedJsonResponse::send(self.client.get(format!("{new_realm}/scenes")))
                .await
                .map_err(|e| anyhow!(e))?;
        if scenes_raw.status() == StatusCode::NOT_FOUND {
            scenes_raw.discard();
            return Ok(());
        } else if scenes_raw.status() != StatusCode::OK {
            return Err(anyhow!("status: {}", scenes_raw.discard()));
        }
        let scenes = scenes_raw.json::<ServerScenes>().await?;

        if scenes.total > 0 {
            if let Some(scenes_urn) = about.configurations.as_mut().and_then(|config| {
                config
                    .scenes_urn
                    .as_mut()
                    .filter(|scenes| !scenes.is_empty())
            }) {
                if scenes_urn.len() != scenes.total {
                    let ipfs_path = IpfsPath::new_from_urn::<EntityDefinition>(&scenes_urn[0])?;

                    *scenes_urn = scenes
                        .scenes
                        .into_iter()
                        .map(|scene| {
                            format!(
                                "urn:decentraland:entity:{}{}",
                                scene.entity_id,
                                if let Some(base_url) = ipfs_path.get(&IpfsKey::BaseUrl) {
                                    format!("?=&baseUrl={}", base_url)
                                } else {
                                    "".to_owned()
                                }
                            )
                        })
                        .collect();
                }
            }
        }
        Ok(())
    }

    /// The parcel a world spawns players on, from `GET {realm}/manifest`. A world's `about` lists
    /// its scenes but not where to land; the manifest's `spawn_coordinate` is the world setting
    /// unity-explorer lands on (the base of the first scene unless the owner set one). A realm
    /// without scene urns (a city) has no manifest to ask for.
    async fn world_spawn_parcel(
        &self,
        about: &ServerAbout,
        new_realm: &str,
    ) -> Result<Option<IVec2>, anyhow::Error> {
        let has_scene_urns = about
            .configurations
            .as_ref()
            .is_some_and(ServerConfiguration::lists_scenes);
        if !has_scene_urns {
            return Ok(None);
        }
        let manifest_raw = self
            .client
            .get(format!("{new_realm}/manifest"))
            .send()
            .await
            .map_err(|e| anyhow!(e))?;
        if manifest_raw.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        } else if manifest_raw.status() != StatusCode::OK {
            return Err(anyhow!("status: {}", manifest_raw.status()));
        }
        let manifest = manifest_raw
            .json::<WorldManifest>()
            .await
            .map_err(|e| anyhow!(e))?;
        Ok(manifest
            .spawn_coordinate
            .and_then(|spawn| Some(IVec2::new(spawn.x.value()?, spawn.y.value()?))))
    }
}

pub type ActiveEntityTask = Task<Result<Vec<EntityDefinition>, anyhow::Error>>;
pub type SceneDefinitionsTask = Task<SceneDefinitions>;

/// The answer to [`IpfsIo::scene_definitions`].
#[derive(Default)]
pub struct SceneDefinitions {
    pub read: Vec<EntityDefinition>,
    /// A definition asked for is unread for a reason that may pass: the realm's scenes are not
    /// all known yet.
    pub unread: bool,
}
pub type ActiveScenesTask = Task<Result<ActiveSceneList, anyhow::Error>>;

/// The realm's active scenes ([`IpfsIo::active_scenes`]).
#[derive(Debug)]
pub struct ActiveSceneList {
    pub scenes: Vec<ActiveScene>,
    /// The server named the kept copy unchanged (`304`): only natively, as on web the browser's
    /// HTTP cache revalidates out of sight.
    pub from_kept_copy: bool,
}

/// One scene of `GET /entities/active/scenes`: `pointers` are all its parcels, `base` its
/// `scene.base`.
#[derive(Deserialize, Debug)]
pub struct ActiveScene {
    pub id: String,
    pub pointers: Vec<String>,
    #[serde(default)]
    pub base: Option<String>,
}

/// The largest active scene list the disk cache keeps; a larger one is still used, and fetched whole
/// each time.
const MAX_KEPT_SCENE_LIST: usize = 32 * 1024 * 1024;

/// The disk cache name of the active scene list at `url`: a digest, so any url makes a valid file
/// name. The entry holds the list's `ETag`, a newline and the body ([`split_kept_scene_list`]),
/// and the cache trim counts it with the rest.
fn active_scenes_cache_key(url: &str) -> String {
    ipfs_path::digest_name(&format!("active-scenes {url}"))
}

/// The `ETag` and body of a kept active scene list.
fn split_kept_scene_list(mut kept: Vec<u8>) -> Option<(String, Vec<u8>)> {
    let newline = kept.iter().position(|b| *b == b'\n')?;
    let body = kept.split_off(newline + 1);
    kept.pop();
    Some((String::from_utf8(kept).ok()?, body))
}

/// A failed fetch of `what` as an error naming it.
fn fetch_error(e: platform::FetchError<reqwest::Error>, what: &str) -> anyhow::Error {
    match e {
        platform::FetchError::Headers => anyhow!("timed out awaiting {what} headers"),
        platform::FetchError::Send(e) => anyhow!("{what} request failed: {e}"),
        platform::FetchError::Status(s, _) => anyhow!("status: {s}"),
        platform::FetchError::Stalled => anyhow!("{what} response stalled"),
        platform::FetchError::Body(e) => anyhow!("{what} body failed: {e}"),
    }
}

#[derive(Debug)]
pub struct ActiveEntity {
    pub id: String,
    pub pointers: Vec<String>,
    pub content: ContentMap,
    pub metadata: Option<serde_json::Value>,
}

#[derive(Serialize)]
struct ActiveEntitiesPointersRequest {
    pointers: Vec<String>,
}

pub enum ActiveEntitiesRequest {
    Pointers(Vec<String>),
}

#[derive(Deserialize, Debug)]
pub struct ActiveEntitiesResponse(Vec<EntityDefinitionJson>);

impl IpfsIo {
    /// Read an asset: a plain path from the default reader, an ipfs path from the cache or the
    /// remote (`download`).
    pub async fn read<'a>(
        self: &'a Arc<Self>,
        path: &'a Path,
    ) -> Result<Box<dyn Reader + 'a>, AssetReaderError> {
        self.read_with(path, None).await
    }

    /// [`Self::read`], downloading under `policy` instead of the file's own when it is given. A
    /// read that joins a download already in flight shares the policy that one started with.
    async fn read_with<'a>(
        self: &'a Arc<Self>,
        path: &'a Path,
        policy: Option<FetchPolicy>,
    ) -> Result<Box<dyn Reader + 'a>, AssetReaderError> {
        platform::compat(async move {
            let wrap_err = |e: anyhow::Error| {
                if e.to_string().contains("file not found") {
                    bevy::asset::io::AssetReaderError::NotFound(path.to_owned())
                } else {
                    bevy::asset::io::AssetReaderError::Io(Arc::new(std::io::Error::other(format!(
                        "w: {e}"
                    ))))
                }
            };

            let start = web_time::Instant::now();
            let ipfs_io_read_state = IpfsIoReadState {
                #[cfg(feature = "ipfs_debug")]
                sender: &self.debug_overlay_sender,
                path: Cow::Borrowed(path),
                #[cfg(feature = "ipfs_debug")]
                start,
            };

            debug!("request: {:?}", path);

            let maybe_ipfs_path =
                ipfs_io_read_state.send_failure(IpfsPath::new_from_path(path).map_err(wrap_err))?;
            debug!("ipfs: {maybe_ipfs_path:?}");
            let ipfs_path = match maybe_ipfs_path {
                Some(ipfs_path) => ipfs_path,
                // non-ipfs files are loaded as normal
                None => {
                    let data = ipfs_io_read_state.send_failure(self.default_io.read(path).await)?;
                    ipfs_io_read_state.send_non_ipfs(0);
                    return Ok(data);
                }
            };

            // an image a colliders-part glTF references is never sampled: no request
            if ipfs_path.is_collider_texture() {
                return Ok(Box::new(VecReader::new(
                    ipfs_path::COLLIDER_TEXTURE_PNG.to_vec(),
                )));
            }

            #[cfg(target_arch = "wasm32")]
            if let Some(indexdb_path) = ipfs_path.to_indexdb() {
                use futures_lite::io::AsyncReadExt;
                let mut file =
                    ipfs_io_read_state.send_failure(web_fs::File::open(indexdb_path).await)?;
                let mut daft_buffer = Vec::default();
                ipfs_io_read_state.send_failure(file.read_to_end(&mut daft_buffer).await)?;
                ipfs_io_read_state.send_cached(daft_buffer.len());
                return Ok(Box::new(VecReader::new(daft_buffer)));
            }

            // a content file (scene, wearable or emote) abgen has a verified variant of reads as
            // what that variant decodes to (a texture's DDS)
            if let Some(variant) = self.read_bevy_variant(&ipfs_path, path).await {
                if variant.cached {
                    ipfs_io_read_state.send_cached(variant.bytes.len());
                }
                return Ok(Box::new(VecReader::new(variant.bytes)));
            }

            let cache_key = ipfs_path.cache_key(&*self.context.read().await);
            // a prefix load takes the first bytes of a whole file already held
            let prefix_len = ipfs_path.prefix_len();
            let prefix = |mut bytes: Vec<u8>| {
                if let Some(len) = prefix_len {
                    bytes.truncate(len);
                }
                bytes
            };

            if let Some(key) = &cache_key {
                debug!("hash: {}", key.name());
                if let Some(cached) =
                    ipfs_io_read_state.send_failure(self.read_disk_cache(key).await)?
                {
                    ipfs_io_read_state.send_cached(cached.len());
                    return Ok(Box::new(VecReader::new(prefix(cached))));
                }
                #[cfg(not(target_arch = "wasm32"))]
                if let CacheKey::Content(hash) = key {
                    if let Some(bytes) = self.read_file_realm_cid(hash).await {
                        ipfs_io_read_state.send_cached(bytes.len());
                        return Ok(Box::new(VecReader::new(prefix(bytes))));
                    }
                }
            }

            debug!(
                "remote ({})",
                cache_key
                    .as_ref()
                    .map(|key| format!("hash {} not found", key.name()))
                    .unwrap_or_else(|| "uncached".to_owned())
            );

            let token = self.reqno.fetch_add(1, Ordering::SeqCst);

            // wait till connected
            ipfs_io_read_state.send_failure(self.connected().await.map_err(wrap_err))?;

            let context = self.context.read().await;
            let remote = ipfs_path.to_url(&context).map_err(wrap_err);

            if remote.is_err() {
                // check for default file
                if let Some(static_path) = ipfs_path
                    .filename()
                    .and_then(|file_path| self.static_files.get(file_path.as_ref()))
                {
                    let data = ipfs_io_read_state
                        .send_failure(self.default_io.read(Path::new(static_path)).await)?;
                    ipfs_io_read_state.send_cached(0);
                    return Ok(data);
                }
            }
            let remote = ipfs_io_read_state.send_failure(remote)?;

            // file realm: a `file://` baseUrl (local static scene export, e.g. `--system-scene <dir>`)
            // reads straight from disk — no cache write, no request slot, no retries.
            #[cfg(not(target_arch = "wasm32"))]
            if remote.starts_with("file://") {
                // canonicalize (resolving `..` and symlinks) and require a registered root, so
                // urn-supplied baseUrls / content hashes can't address arbitrary disk paths
                let local = file_url_path(&remote)
                    .and_then(|local| std::fs::canonicalize(local).ok())
                    .filter(|canonical| {
                        self.allowed_file_roots
                            .read_ignore_poison()
                            .iter()
                            .any(|root| canonical.starts_with(root))
                    })
                    .ok_or_else(|| {
                        warn!("refusing file read outside registered file realms: `{remote}`");
                        AssetReaderError::Io(Arc::new(std::io::Error::other(format!(
                            "file realm read `{remote}`: not found or not permitted"
                        ))))
                    });
                let data = ipfs_io_read_state.send_failure(local.and_then(|local| {
                    std::fs::read(local).map_err(|e| {
                        AssetReaderError::Io(Arc::new(std::io::Error::other(format!(
                            "file realm read `{remote}`: {e}"
                        ))))
                    })
                }))?;
                ipfs_io_read_state.send_cached(data.len());
                return Ok(Box::new(VecReader::new(data)));
            }

            drop(context);

            // loopback content is local already, and a preview server's is mutable: never cached
            let cache_key =
                cache_key.filter(|_| !url::Url::parse(&remote).is_ok_and(|url| url.is_loopback()));

            #[cfg(target_arch = "wasm32")]
            let sw_caches = cache_key.is_some();

            // Read the web cache before acquiring a request slot so cache hits skip the download queue.
            #[cfg(target_arch = "wasm32")]
            if sw_caches {
                if let Some(cached) = web_cache::read(&remote).await {
                    ipfs_io_read_state.send_cached(cached.len());
                    return Ok(Box::new(VecReader::new(prefix(cached))));
                }
            }

            // `data:` and `blob:` urls (files of an entity registered inline, such as an unpublished
            // item a page supplies) are the page's own: the http client refuses their schemes, the
            // browser serves them without a request slot. The avatar preview only (`avatar-preview`)
            #[cfg(all(target_arch = "wasm32", feature = "avatar-preview"))]
            if remote.starts_with("data:") || remote.starts_with("blob:") {
                return match web_cache::fetch_local(&remote).await {
                    Ok(bytes) => {
                        ipfs_io_read_state.send_cached(bytes.len());
                        Ok(Box::new(VecReader::new(bytes)))
                    }
                    Err(e) => ipfs_io_read_state.send_failure(Err(AssetReaderError::Io(Arc::new(
                        std::io::Error::other(format!("failed to read `{remote}`: {e}")),
                    )))),
                };
            }

            // a prefix is fetched alone: never cached, and never shared with a whole-file download
            if let Some(len) = prefix_len {
                let scene = ipfs_path.scene_hash().map(str::to_owned);
                let data = self.clone().fetch_prefix(&remote, len, scene).await;
                let data = ipfs_io_read_state.send_failure(data)?;
                return Ok(Box::new(VecReader::new(data)));
            }

            // a failure is answered from memory for the retry window, or for the session when the
            // server said a content hash's url is wrong; preview always asks again
            let repeat = {
                let mut failed = self
                    .failed_remotes
                    .lock_ignore_poison();
                if self.is_preview {
                    failed.forget(&remote);
                    None
                } else {
                    // the answer may pass when the failure it repeats may
                    failed
                        .repeat(
                            &remote,
                            Instant::now(),
                            matches!(cache_key, Some(CacheKey::Content(_))),
                        )
                        .map(|repeat| (repeat, failed.may_pass(&remote)))
                }
            };
            if let Some((repeat, may_pass)) = repeat {
                let message = match repeat {
                    Repeat::Recent => format!("(repeat request for failed `{remote}`)"),
                    Repeat::Session(status) => format!(
                        "(repeat request for `{remote}`, which answered {status} earlier this session)"
                    ),
                };
                return ipfs_io_read_state
                    .send_failure(Err(DownloadFailed::reader_error(message, may_pass)));
            }

            // the scene the file belongs to decides its place in the request slot queue
            let scene = ipfs_path.scene_hash().map(str::to_owned);

            // nothing to share an uncacheable download under
            let Some(key) = cache_key else {
                let data = self
                    .clone()
                    .download(
                        token,
                        path.to_owned(),
                        remote,
                        None,
                        scene,
                        policy.unwrap_or(FetchPolicy::CONTENT),
                    )
                    .await?;
                return Ok(Box::new(AsyncCursor::new(data)));
            };
            // one download per url: a second read of a url already in flight (the same file
            // under another asset path, say) takes the first's bytes instead of queueing a
            // download of its own behind everything requested since. By url, not by hash: a
            // name the hash check can't verify is shared unchecked, and a scene names its own
            // server
            let policy = policy.unwrap_or_else(|| self.fetch_policy(&remote));
            let (download, task) =
                self.share_download(key, token, path.to_owned(), remote, scene, policy);
            let joined = task.is_none();
            if let Some(task) = task {
                IoTaskPool::get().spawn_compat(task).detach();
            }
            let mut result = download.result();
            let data = result
                .wait_for(Option::is_some)
                .await
                .ok()
                .and_then(|result| result.clone())
                // only a panic ends the task without a result: our own arc keeps it alive
                .unwrap_or_else(|| {
                    Err(AssetReaderError::Io(Arc::new(std::io::Error::other(
                        "download ended without a result",
                    ))))
                });
            if joined {
                let data = ipfs_io_read_state.send_failure(data)?;
                ipfs_io_read_state.send_cached(data.len());
                return Ok(Box::new(AsyncCursor::new(data)));
            }
            // the download reported for the reader that started it
            Ok(Box::new(AsyncCursor::new(data?)))
        })
        .await
    }
}

/// A download's bytes, shared with the readers that asked for the same key while it was in flight.
#[derive(Clone, Default)]
pub struct SharedBytes(Arc<Vec<u8>>);

impl AsRef<[u8]> for SharedBytes {
    fn as_ref(&self) -> &[u8] {
        &self.0
    }
}

impl std::ops::Deref for SharedBytes {
    type Target = [u8];

    fn deref(&self) -> &[u8] {
        &self.0
    }
}

pub struct AsyncCursor<T>(async_std::io::Cursor<T>);

impl<T> AsyncSeekForward for AsyncCursor<T>
where
    T: Unpin + AsRef<[u8]>,
{
    fn poll_seek_forward(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        offset: u64,
    ) -> std::task::Poll<std::io::Result<u64>> {
        std::pin::Pin::new(&mut self.get_mut().0)
            .poll_seek(cx, std::io::SeekFrom::Current(offset as i64))
    }
}

impl<T> AsyncRead for AsyncCursor<T>
where
    T: AsRef<[u8]> + Unpin,
{
    fn poll_read(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut [u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        std::pin::Pin::new(&mut self.get_mut().0).poll_read(cx, buf)
    }
}

impl<T> Reader for AsyncCursor<T> where T: AsRef<[u8]> + Unpin + Send + Sync {}

impl<T> AsyncCursor<T> {
    pub fn new(data: T) -> Self {
        Self(async_std::io::Cursor::new(data))
    }
}

#[derive(Clone)]
pub struct PassThroughReader {
    inner: Arc<IpfsIo>,
}

impl AssetReader for PassThroughReader {
    async fn read<'a>(&'a self, path: &'a Path) -> Result<impl Reader + 'a, AssetReaderError> {
        self.inner.read(path).await
    }

    async fn read_meta<'a>(&'a self, path: &'a Path) -> Result<impl Reader + 'a, AssetReaderError> {
        if IpfsPath::new_from_path(path).is_ok() {
            Err(AssetReaderError::NotFound(path.to_owned()))
        } else {
            self.inner.default_io.read_meta(path).await
        }
    }

    async fn read_directory<'a>(
        &'a self,
        path: &'a Path,
    ) -> Result<Box<bevy::asset::io::PathStream>, AssetReaderError> {
        self.inner.default_io.read_directory(path).await
    }

    async fn is_directory<'a>(&'a self, path: &'a Path) -> Result<bool, AssetReaderError> {
        self.inner.default_io.is_directory(path).await
    }
}

fn ipfs_diagnostics(mut diagnostics: ResMut<DiagnosticsStore>, ipfs: Res<IpfsResource>) {
    let time = web_time::Instant::now();

    let diagnostics_insert =
        |diagnostics: &mut DiagnosticsStore, path: &DiagnosticPath, atomic: &AtomicU32| {
            if let Some(diagnostic) = diagnostics.get_mut(path) {
                diagnostic.add_measurement(DiagnosticMeasurement {
                    time,
                    value: atomic.load(Ordering::Relaxed) as f64,
                });
            };
        };

    diagnostics_insert(
        &mut diagnostics,
        &IPFS_IN_FLIGHT_DIAGNOSTIC_PATH,
        &IPFS_IN_FLIGHT,
    );
    diagnostics_insert(
        &mut diagnostics,
        &IPFS_SUCCESS_DIAGNOSTIC_PATH,
        &IPFS_SUCCESS,
    );
    diagnostics_insert(&mut diagnostics, &IPFS_FAILED_DIAGNOSTIC_PATH, &IPFS_FAILED);
    diagnostics_insert(&mut diagnostics, &IPFS_CACHED_DIAGNOSTIC_PATH, &IPFS_CACHED);
    diagnostics_insert(
        &mut diagnostics,
        &IPFS_NON_IPFS_DIAGNOSTIC_PATH,
        &IPFS_NON_IPFS,
    );
    for (path, counter) in ipfs.inner.request_metrics.counters() {
        if let Some(diagnostic) = diagnostics.get_mut(&path) {
            diagnostic.add_measurement(DiagnosticMeasurement {
                time,
                value: counter.load(Ordering::Relaxed) as f64,
            });
        }
    }
}

struct IpfsIoReadState<'a> {
    #[cfg(feature = "ipfs_debug")]
    sender: &'a tokio::sync::mpsc::UnboundedSender<IpfsDebug>,
    path: Cow<'a, Path>,
    #[cfg(feature = "ipfs_debug")]
    start: web_time::Instant,
}

impl<'a> IpfsIoReadState<'a> {
    #[cfg(feature = "ipfs_debug")]
    fn send(&self, length: usize, status: IpfsDebugStatus) {
        let duration = web_time::Instant::now() - self.start;
        self.sender
            .send(IpfsDebug {
                path: self.path.to_path_buf(),
                status,
                duration,
                length,
            })
            .report();
    }

    fn send_success(&self, length: usize) {
        IPFS_SUCCESS.fetch_add(1, Ordering::Relaxed);
        #[cfg(feature = "ipfs_debug")]
        self.send(length, IpfsDebugStatus::Success);
    }

    fn send_cached(&self, length: usize) {
        IPFS_CACHED.fetch_add(1, Ordering::Relaxed);
        #[cfg(feature = "ipfs_debug")]
        self.send(length, IpfsDebugStatus::Cached);
    }

    fn send_non_ipfs(&self, length: usize) {
        IPFS_NON_IPFS.fetch_add(1, Ordering::Relaxed);
        #[cfg(feature = "ipfs_debug")]
        self.send(length, IpfsDebugStatus::NonIpfs);
    }

    fn send_failure<T, E>(&self, error: Result<T, E>) -> Result<T, E> {
        if error.is_err() {
            IPFS_FAILED.fetch_add(1, Ordering::Relaxed);
            #[cfg(feature = "ipfs_debug")]
            self.send(0, IpfsDebugStatus::Failure);
        }
        error
    }
}

struct DeferredDropper(&'static AtomicU32);

impl DeferredDropper {
    fn new(atomic: &'static AtomicU32) -> Self {
        atomic.fetch_add(1, Ordering::SeqCst);
        Self(atomic)
    }
}

impl Drop for DeferredDropper {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Decodes a dev server's `b64-<base64(`{projectRoot}{sep}{key}-{machineId}`)>` content hash for
/// collection key `key` into its `(projectRoot, machineId)` parts. None for any hash not in that
/// form — a native or deployed scene's entries are plain CIDs.
fn b64_parts(key: &str, hash: &str) -> Option<(String, String)> {
    use base64::{prelude::BASE64_STANDARD, Engine};
    let b64 = hash.strip_prefix("b64-")?;
    let decoded = String::from_utf8(BASE64_STANDARD.decode(b64).ok()?).ok()?;
    let (project_root, machine_id) = b64_split_at_key(&decoded, key)?;
    Some((project_root.to_owned(), machine_id.to_owned()))
}

/// Splits a dev server's b64 hash payload — plain `"{projectRoot}{sep}{key}-{machineId}"` or
/// content-versioned `"{projectRoot}{sep}{key}\0{mtime}-{machineId}"` (sdk-commands embeds the
/// file's mtime after a NUL byte so the id changes when the file does; paths can't contain NUL,
/// so the forms are unambiguous) — at its `/{key}` marker into (projectRoot, machineId), both in
/// their original case and separators. The marker is matched case-insensitively (collection keys
/// are lowercased while the encoded path keeps its casing) and separator-insensitively (a Windows
/// dev server encodes backslash paths); both normalizations are byte-for-byte over the ASCII they
/// rewrite, so an index found in the normalized copy still slices `decoded` itself.
fn b64_split_at_key<'a>(decoded: &'a str, key: &str) -> Option<(&'a str, &'a str)> {
    let normalized = decoded.replace('\\', "/").to_lowercase();
    if let Some(idx) = normalized.rfind(&format!("/{key}\u{0}")) {
        // mtime is digits only, so the first '-' after the NUL starts the machineId
        let (_mtime, machine_id) = decoded[idx + key.len() + 2..].split_once('-')?;
        return Some((&decoded[..idx], machine_id));
    }
    let marker = format!("/{key}-");
    let idx = normalized.rfind(&marker)?;
    Some((&decoded[..idx], &decoded[idx + marker.len()..]))
}

/// Follows the max downloads setting
fn apply_max_downloads(config: Option<Res<common::structs::AppConfig>>, ipfs: Res<IpfsResource>) {
    if let Some(config) = config.filter(|config| config.is_changed()) {
        ipfs.set_concurrent_remote_count(config.max_concurrent_remotes);
    }
}

/// The disk path a `file://` url names. `IpfsPath::to_url` serialises urls, so a space or `#` in a
/// path arrives escaped and is decoded here.
#[cfg(not(target_arch = "wasm32"))]
fn file_url_path(remote: &str) -> Option<PathBuf> {
    // a host would become a network share on Windows, which the reader would connect to before
    // checking the registered roots
    url::Url::parse(remote)
        .ok()
        .filter(|url| url.scheme() == "file" && url.host().is_none())?
        .to_file_path()
        .ok()
}

#[cfg(test)]
mod tests {
    use super::{
        b64_split_at_key, ContentMap, EndpointConfig, IpfsContext, IpfsModifier, ServerAbout,
    };

    #[cfg(not(target_arch = "wasm32"))]
    fn read_request_headers(stream: &std::net::TcpStream) {
        use std::io::{BufRead, BufReader};
        stream
            .set_read_timeout(Some(std::time::Duration::from_secs(5)))
            .unwrap();
        assert!(BufReader::new(stream)
            .lines()
            .any(|line| line.unwrap().is_empty()));
    }

    #[cfg(not(target_arch = "wasm32"))]
    const A_SCENE_LIST: &str =
        r#"[{"id":"bafyscene","pointers":["1,2"],"timestamp":1,"base":"1,2"}]"#;

    /// A content server on loopback answering `requests` requests, the `n`th (from 0) with
    /// `respond(n, its If-None-Match)`, a raw HTTP response. Returns its content url and the
    /// `If-None-Match` of each request.
    #[cfg(not(target_arch = "wasm32"))]
    fn scene_list_server(
        requests: usize,
        respond: fn(usize, Option<&str>) -> String,
    ) -> (String, std::thread::JoinHandle<Vec<Option<String>>>) {
        use std::io::{BufRead, BufReader, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let mut asked = Vec::new();
            for n in 0..requests {
                let (mut stream, _) = listener.accept().unwrap();
                let headers: Vec<String> = BufReader::new(&stream)
                    .lines()
                    .map(|line| line.unwrap())
                    .take_while(|line| !line.is_empty())
                    .collect();
                let if_none_match = headers.iter().find_map(|h| {
                    h.to_ascii_lowercase()
                        .strip_prefix("if-none-match: ")
                        .map(str::to_owned)
                });
                stream
                    .write_all(respond(n, if_none_match.as_deref()).as_bytes())
                    .unwrap();
                asked.push(if_none_match);
            }
            asked
        });
        // a long path: the cache names the entry by a digest, never by the url
        let content = format!("http://{address}/{}/content", "a".repeat(300));
        (content, server)
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn ok_with_tag(body: &str) -> String {
        format!(
            "HTTP/1.1 200 OK\r\nETag: \"v1\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    }

    #[cfg(not(target_arch = "wasm32"))]
    const NOT_MODIFIED: &str =
        "HTTP/1.1 304 Not Modified\r\nETag: \"v1\"\r\nConnection: close\r\n\r\n";

    #[cfg(not(target_arch = "wasm32"))]
    fn realm_change_test_app() -> (bevy::prelude::App, bevy::prelude::Entity) {
        use super::*;
        use bevy::asset::io::memory::{Dir, MemoryAssetReader};

        let mut app = App::new();
        app.add_plugins(MinimalPlugins)
            .add_event::<ChangeRealmEvent>()
            .add_event::<PrintConsoleLine>()
            .add_event::<LoadingEvent>()
            .init_resource::<CurrentRealm>()
            .init_resource::<PreviewMode>()
            .init_resource::<WorldCommsSecret>()
            .insert_resource(RealmInitialLocation::None)
            .insert_resource(RealmFallback::new(Duration::ZERO, Duration::ZERO))
            .init_resource::<Arrivals>()
            .insert_resource(IpfsResource {
                inner: Arc::new(IpfsIo {
                    realm_answer_limit: Duration::from_secs(1),
                    ..IpfsIo::new(
                        false,
                        Box::new(MemoryAssetReader {
                            root: Dir::default(),
                        }),
                        None,
                        Default::default(),
                        1,
                        #[cfg(feature = "ipfs_debug")]
                        tokio::sync::mpsc::unbounded_channel().0,
                    )
                }),
            })
            .add_systems(Update, realm_change_systems());
        let player = app
            .world_mut()
            .spawn((PrimaryUser::default(), Transform::default()))
            .id();
        (app, player)
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn realm_progress_preserves_whether_the_player_was_held_at_request() {
        use super::*;

        let (realm, server) = scene_list_server(4, |i, _| {
            if i.is_multiple_of(2) {
                ok_with_tag(r#"{"configurations":{"map":{"sizes":[]}}}"#)
            } else {
                "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    .to_owned()
            }
        });
        let (mut app, player) = realm_change_test_app();
        app.insert_resource(WorldHold);

        for held in [true, false] {
            let (response, mut result) = RpcResultSender::channel();
            app.world_mut().send_event(ChangeRealmEvent {
                new_realm: realm.clone(),
                content_server_override: None,
                response,
                report: false,
            });
            let start = std::time::Instant::now();
            let mut events = Vec::new();
            while !matches!(events.last(), Some(LoadingEvent::RealmResolved { .. })) {
                app.update();
                events.extend(
                    app.world_mut()
                        .resource_mut::<Events<LoadingEvent>>()
                        .drain(),
                );
                assert!(start.elapsed() < std::time::Duration::from_secs(10));
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            result
                .poll_once()
                .expect("realm reply channel")
                .expect("realm replied")
                .expect("realm accepted");
            assert!(matches!(
                events.as_slice(),
                [LoadingEvent::RealmRequested { id, origin: Some(origin), held: at_request },
                 LoadingEvent::RealmResolved { id: resolved, result: RealmLoadResult::Applied }]
                    if id == resolved && origin.player == player && *at_request == held
            ));
            assert!(!app.world().contains_resource::<WorldHold>());
        }
        server.join().unwrap();
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn a_bounded_run_refuses_every_realm_change_that_reaches_the_handler() {
        use super::*;

        // a change sent straight to the handler, past the scene API's and the teleport's own checks
        let (mut app, _) = realm_change_test_app();
        app.insert_resource(PlayerBounds::new(vec![IVec2::ZERO]));
        *app.world_mut().resource_mut::<RealmInitialLocation>() = RealmInitialLocation::Parcel {
            parcel: IVec2::new(5, 5),
            spawn_point: None,
        };
        let (response, mut result) = RpcResultSender::channel();
        app.world_mut().send_event(ChangeRealmEvent {
            new_realm: "https://realm.example".to_owned(),
            content_server_override: None,
            response,
            report: false,
        });
        app.update();
        assert_eq!(
            result.poll_once().expect("realm reply channel"),
            Some(Err(PlayerBounds::HELD.to_owned()))
        );
        // the landing asked for is not kept, and the realm never changed
        assert_eq!(
            *app.world().resource::<RealmInitialLocation>(),
            RealmInitialLocation::None
        );
        assert!(app
            .world_mut()
            .resource_mut::<Events<LoadingEvent>>()
            .drain()
            .all(|event| !matches!(event, LoadingEvent::RealmRequested { .. })));
    }

    /// Sends a change to `realm` and runs the app until it is answered and resolved.
    #[cfg(not(target_arch = "wasm32"))]
    fn change_realm_and_wait(app: &mut bevy::prelude::App, realm: &str) -> Result<(), String> {
        use super::*;

        let (response, mut result) = RpcResultSender::channel();
        app.world_mut().send_event(ChangeRealmEvent {
            new_realm: realm.to_owned(),
            content_server_override: None,
            response,
            report: false,
        });
        let start = std::time::Instant::now();
        let mut resolved = false;
        let mut reply = None;
        while !(resolved && reply.is_some()) {
            app.update();
            resolved |= app
                .world_mut()
                .resource_mut::<Events<LoadingEvent>>()
                .drain()
                .any(|event| matches!(event, LoadingEvent::RealmResolved { .. }));
            if reply.is_none() {
                reply = result.poll_once().expect("realm reply channel");
            }
            assert!(start.elapsed() < std::time::Duration::from_secs(10));
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        reply.unwrap()
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn a_held_launchs_content_server_goes_to_its_realm_once_a_change_there_lands() {
        use super::*;

        const ABOUT: &str = r#"{"configurations":{"map":{"sizes":[]}},"content":{"healthy":true,"publicUrl":"https://realm.example/content/"}}"#;
        const NOT_FOUND: &str =
            "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
        const UNAVAILABLE: &str =
            "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
        // a landed change asks for the realm's about, then its scenes; a failed one stops at the
        // about. The held realm: a change that fails, one that lands, and one after it.
        let (realm, server) = scene_list_server(5, |i, _| match i {
            0 => UNAVAILABLE.to_owned(),
            1 | 3 => ok_with_tag(ABOUT),
            _ => NOT_FOUND.to_owned(),
        });
        let (elsewhere, elsewhere_server) = scene_list_server(2, |i, _| match i {
            0 => ok_with_tag(ABOUT),
            _ => NOT_FOUND.to_owned(),
        });
        let held = HeldRealmContentServer {
            realm: realm.clone(),
            content_server: "http://127.0.0.1:5000".to_owned(),
        };
        let content_url = |app: &App| app.world().resource::<CurrentRealm>().public_url.clone();

        let (mut app, _) = realm_change_test_app();
        app.insert_resource(held.clone());
        // another realm does not take it
        change_realm_and_wait(&mut app, &elsewhere).expect("the other realm");
        assert_eq!(content_url(&app), "https://realm.example/content");
        assert_eq!(
            app.world().get_resource::<HeldRealmContentServer>(),
            Some(&held)
        );
        // a change to the held realm that fails leaves it for the next one
        change_realm_and_wait(&mut app, &realm).expect_err("the held realm answers 503");
        assert_eq!(
            app.world().get_resource::<HeldRealmContentServer>(),
            Some(&held)
        );
        // the one that lands takes it
        change_realm_and_wait(&mut app, &realm).expect("the held realm");
        assert_eq!(content_url(&app), "http://127.0.0.1:5000/content");
        assert!(!app.world().contains_resource::<HeldRealmContentServer>());
        // and a later change there is a realm change like any other
        change_realm_and_wait(&mut app, &realm).expect("the held realm again");
        assert_eq!(content_url(&app), "https://realm.example/content");
        server.join().unwrap();
        elsewhere_server.join().unwrap();
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn policy_refusals_do_not_report_loading_failures() {
        use super::*;
        use common::platform_ban::{PlatformBanInfo, PlatformBanSource};

        let (realm, server) = scene_list_server(1, |_, _| {
            "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_owned()
        });
        let (mut app, _) = realm_change_test_app();
        let mut ban = PlatformBanStatus::new();
        ban.apply_platform_ban(
            Some(PlatformBanInfo::from_refusal("fixture ban")),
            PlatformBanSource::SceneAdmissionRefusal,
            0.0,
        );
        app.insert_resource(ban);

        for banned in [true, false] {
            if !banned {
                app.world_mut().remove_resource::<PlatformBanStatus>();
            }
            app.insert_resource(RealmInitialLocation::Parcel {
                parcel: IVec2::ONE,
                spawn_point: None,
            });
            let (response, mut result) = RpcResultSender::channel();
            app.world_mut().send_event(ChangeRealmEvent {
                new_realm: realm.clone(),
                content_server_override: None,
                response,
                report: false,
            });
            let start = std::time::Instant::now();
            let mut reply = None;
            let mut events = Vec::new();
            loop {
                app.update();
                if reply.is_none() {
                    reply = result.poll_once().expect("realm reply channel closed");
                }
                events.extend(
                    app.world_mut()
                        .resource_mut::<Events<LoadingEvent>>()
                        .drain()
                        .filter_map(|event| match event {
                            LoadingEvent::RealmResolved { result, .. } => Some(result),
                            _ => None,
                        }),
                );
                if reply.is_some()
                    && *app.world().resource::<RealmInitialLocation>() == RealmInitialLocation::None
                {
                    break;
                }
                assert!(start.elapsed() < std::time::Duration::from_secs(10));
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            let error = reply.unwrap().unwrap_err();
            if banned {
                assert_eq!(error, REALM_CHANGE_BANNED);
                assert_eq!(events, [RealmLoadResult::Refused]);
            } else {
                assert!(error.contains("503"), "{error}");
                assert_eq!(events, [RealmLoadResult::Failed]);
            }
        }
        server.join().unwrap();
    }

    /// A server that answers each connection, by its number and request line, with what
    /// `respond` gives, and leaves it without an answer for as long as the test runs when that is
    /// nothing.
    #[cfg(not(target_arch = "wasm32"))]
    fn silent_realm(respond: fn(usize, &str) -> Option<String>) -> String {
        use std::io::{BufRead, BufReader, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            let mut silent = Vec::new();
            for (n, stream) in listener.incoming().enumerate() {
                let mut stream = stream.unwrap();
                let lines = BufReader::new(&stream)
                    .lines()
                    .map(|line| line.unwrap())
                    .take_while(|line| !line.is_empty())
                    .collect::<Vec<_>>();
                match respond(n, lines.first().map_or("", String::as_str)) {
                    Some(answer) => stream.write_all(answer.as_bytes()).unwrap(),
                    None => silent.push(stream),
                }
            }
        });
        format!("http://{address}")
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn a_realm_that_never_answers_ends_the_change_where_the_player_is() {
        use super::*;

        const ABOUT: &str = r#"{"configurations":{"map":{"sizes":[]}}}"#;
        let (home, home_server) = scene_list_server(2, |i, _| match i {
            0 => ok_with_tag(ABOUT),
            _ => "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_owned(),
        });
        let (mut app, _) = realm_change_test_app();
        change_realm_and_wait(&mut app, &home).expect("the realm the player is in");
        home_server.join().unwrap();

        // an about that never comes: the change fails before the HUD's two-minute limit, and the
        // player stays in the realm they are in
        let silent = silent_realm(|_, _| None);
        change_realm_and_wait(&mut app, &silent).expect_err("no about");
        assert_eq!(
            app.world().resource::<CurrentRealm>().about_url,
            format!("{home}/about")
        );

        // an about that comes, with a scene list that never does: the realm is entered
        let slow_list = silent_realm(|n, _| (n == 0).then(|| ok_with_tag(ABOUT)));
        change_realm_and_wait(&mut app, &slow_list).expect("about answered");
        assert_eq!(
            app.world().resource::<CurrentRealm>().about_url,
            format!("{slow_list}/about")
        );
    }

    /// Runs the app until the current realm is `realm`'s, returning the console lines printed.
    #[cfg(not(target_arch = "wasm32"))]
    fn run_until_in(app: &mut bevy::prelude::App, realm: &str, frames: usize) -> Vec<String> {
        use super::*;

        let about = format!("{realm}/about");
        let mut lines = Vec::new();
        let start = std::time::Instant::now();
        for _ in 0..frames {
            app.update();
            lines.extend(
                app.world_mut()
                    .resource_mut::<Events<PrintConsoleLine>>()
                    .drain()
                    .map(|line| line.line),
            );
            if app.world().resource::<CurrentRealm>().about_url == about {
                break;
            }
            assert!(start.elapsed() < std::time::Duration::from_secs(10));
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        lines
    }

    /// A realm that answers its about, then a 404 for its scene list, `changes` times.
    #[cfg(not(target_arch = "wasm32"))]
    fn plain_realm(changes: usize) -> (String, std::thread::JoinHandle<Vec<Option<String>>>) {
        const ABOUT: &str = r#"{"configurations":{"map":{"sizes":[]}}}"#;
        fn answer(i: usize, _: Option<&str>) -> String {
            if i.is_multiple_of(2) {
                ok_with_tag(ABOUT)
            } else {
                "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    .to_owned()
            }
        }
        scene_list_server(changes * 2, answer)
    }

    /// The scene loader reports `failures` failed requests in a row for the landing parcel.
    fn fail_landing(app: &mut bevy::prelude::App, failures: std::ops::RangeInclusive<usize>) {
        use super::*;

        let mut fallback = app.world_mut().resource_mut::<RealmFallback>();
        for in_a_row in failures {
            fallback.landing_request_failed(in_a_row);
        }
    }

    /// The player, in the world, changes to `realm`: the change takes them out of the world.
    fn leave_for(app: &mut bevy::prelude::App, player: bevy::prelude::Entity, realm: &str) {
        use super::*;

        app.world_mut()
            .entity_mut(player)
            .insert(OutOfWorld::default());
        change_realm_and_wait(app, realm).expect(realm);
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn a_landing_whose_scenes_cannot_be_fetched_returns_to_the_previous_realm_and_parcel() {
        use super::*;

        // home: entered, then returned to
        let (home, home_server) = plain_realm(2);
        let (away, away_server) = plain_realm(1);
        let (mut app, player) = realm_change_test_app();
        change_realm_and_wait(&mut app, &home).expect("home");

        let parcel = IVec2::new(3, -4);
        app.world_mut()
            .entity_mut(player)
            .insert(Transform::from_xyz(
                3.0 * 16.0 + 8.0,
                0.0,
                -(-4.0 * 16.0 + 8.0),
            ));
        app.update();
        leave_for(&mut app, player, &away);

        // fewer failed scene requests than the attempts: the landing goes on
        fail_landing(&mut app, 1..=REALM_LANDING_ATTEMPTS - 1);
        let lines = run_until_in(&mut app, &home, 20);
        assert_eq!(
            app.world().resource::<CurrentRealm>().about_url,
            format!("{away}/about")
        );
        assert!(lines.is_empty(), "{lines:?}");

        // one more: back to the realm and parcel the player was in, and the player is told
        fail_landing(&mut app, REALM_LANDING_ATTEMPTS..=REALM_LANDING_ATTEMPTS);
        let mut lines = run_until_in(&mut app, &home, usize::MAX);
        lines.extend(run_until_in(&mut app, "", 5));
        assert_eq!(
            app.world().resource::<CurrentRealm>().about_url,
            format!("{home}/about")
        );
        assert_eq!(
            *app.world().resource::<RealmInitialLocation>(),
            RealmInitialLocation::Parcel {
                parcel,
                spawn_point: None
            }
        );
        assert_eq!(
            lines,
            [
                format!("🔴 Teleport was not fully successful to {away} world!"),
                format!("Realm set to `{home}`"),
            ]
        );

        // the way back is no change to return from: its own failures leave the player there
        fail_landing(&mut app, 1..=REALM_LANDING_ATTEMPTS);
        let lines = run_until_in(&mut app, &away, 20);
        assert_eq!(
            app.world().resource::<CurrentRealm>().about_url,
            format!("{home}/about")
        );
        assert!(lines.is_empty(), "{lines:?}");
        home_server.join().unwrap();
        away_server.join().unwrap();
    }

    // A change asked for during a landing goes back to where the player was last in the world,
    // not to the realm they were landing in.
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn a_change_asked_for_while_landing_goes_back_where_the_player_was_in_the_world() {
        use super::*;

        let (home, home_server) = plain_realm(2);
        let (away, away_server) = plain_realm(1);
        let (further, further_server) = plain_realm(1);
        let (mut app, player) = realm_change_test_app();
        change_realm_and_wait(&mut app, &home).expect("home");
        app.update();
        leave_for(&mut app, player, &away);
        // still landing in `away`
        change_realm_and_wait(&mut app, &further).expect("further");
        fail_landing(&mut app, 1..=REALM_LANDING_ATTEMPTS);
        let mut lines = run_until_in(&mut app, &home, usize::MAX);
        lines.extend(run_until_in(&mut app, "", 5));
        assert_eq!(
            lines,
            [
                format!("🔴 Teleport was not fully successful to {further} world!"),
                format!("Realm set to `{home}`"),
            ]
        );
        home_server.join().unwrap();
        away_server.join().unwrap();
        further_server.join().unwrap();
    }

    /// A landing in `away` with the way back to `home`.
    fn landing(landed_at: web_time::Instant) -> super::RealmLanding {
        use super::*;

        RealmLanding {
            failed_realm: "away".to_owned(),
            back: Place {
                realm: SetRealm {
                    realm: "home".to_owned(),
                    content_server_override: None,
                    secret: None,
                },
                set_count: 1,
                parcel: IVec2::ZERO,
            },
            landed_at,
            arrivals: 0,
            failures: 0,
            last_failure: None,
            in_a_row: 0,
            due: false,
        }
    }

    fn landing_is_due(fallback: &super::RealmFallback) -> bool {
        fallback.landing.as_ref().is_some_and(|landing| landing.due)
    }

    #[test]
    fn failures_end_a_landing_only_in_a_row_spaced_and_after_its_wait() {
        use super::*;

        let failing = |fallback: &mut RealmFallback, failures: std::ops::RangeInclusive<usize>| {
            for in_a_row in failures {
                fallback.landing_request_failed(in_a_row);
            }
        };

        // too soon after the landing
        let mut waiting = RealmFallback::new(Duration::from_secs(3600), Duration::ZERO);
        waiting.landing = Some(landing(Instant::now()));
        failing(&mut waiting, 1..=REALM_LANDING_ATTEMPTS);
        assert!(!landing_is_due(&waiting));

        // failures answered within the spacing of the last one counted, as from memory
        let mut remembered = RealmFallback::new(Duration::ZERO, Duration::from_secs(3600));
        remembered.landing = Some(landing(Instant::now()));
        failing(&mut remembered, 1..=REALM_LANDING_ATTEMPTS * 3);
        assert!(!landing_is_due(&remembered));

        // an answer between the failures starts the count again
        let mut answered = RealmFallback::new(Duration::ZERO, Duration::ZERO);
        answered.landing = Some(landing(Instant::now()));
        failing(&mut answered, 1..=REALM_LANDING_ATTEMPTS - 1);
        failing(&mut answered, 1..=REALM_LANDING_ATTEMPTS - 1);
        assert!(!landing_is_due(&answered));
        failing(
            &mut answered,
            REALM_LANDING_ATTEMPTS..=REALM_LANDING_ATTEMPTS,
        );
        assert!(landing_is_due(&answered));

        // while another change is under way, the landing waits for it
        let mut changing = RealmFallback::new(Duration::ZERO, Duration::ZERO);
        changing.landing = Some(landing(Instant::now()));
        changing.changing = true;
        failing(&mut changing, 1..=REALM_LANDING_ATTEMPTS);
        assert!(!landing_is_due(&changing));
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn a_landing_that_ended_keeps_the_realm_whatever_fails_after() {
        use super::*;

        let (home, home_server) = plain_realm(1);
        let (away, away_server) = plain_realm(1);
        let (mut app, player) = realm_change_test_app();
        change_realm_and_wait(&mut app, &home).expect("home");
        app.update();
        leave_for(&mut app, player, &away);
        // landed
        app.world_mut().entity_mut(player).remove::<OutOfWorld>();
        app.world_mut().resource_mut::<Arrivals>().0 += 1;
        app.update();

        fail_landing(&mut app, 1..=REALM_LANDING_ATTEMPTS);
        let lines = run_until_in(&mut app, &home, 20);
        assert_eq!(
            app.world().resource::<CurrentRealm>().about_url,
            format!("{away}/about")
        );
        assert!(lines.is_empty(), "{lines:?}");
        home_server.join().unwrap();
        away_server.join().unwrap();
    }

    // A world whose content server never answers fails the request for its scenes within the
    // realm's answer limit, while none of them is known.
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn a_world_whose_content_never_answers_fails_its_first_request_in_time() {
        let started = super::Instant::now();
        let answer = first_world_request(silent_realm(|_, _| None), 2, SHORT);
        assert!(answer.read.is_empty() && answer.unread);
        assert!(started.elapsed() < super::Duration::from_secs(5));
    }

    // A world with more scenes than request slots whose content server never answers says so
    // after its first batch of definitions, as wide as the slots, and asks for no more.
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn a_world_with_many_scenes_that_never_answers_fails_after_one_batch() {
        static ASKED: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let started = super::Instant::now();
        let content = silent_realm(|_, _| {
            ASKED.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            None
        });
        assert!(first_world_request(content, 40, SHORT).unread);
        assert!(started.elapsed() < super::Duration::from_secs(5));
        std::thread::sleep(super::Duration::from_millis(200));
        assert_eq!(ASKED.load(std::sync::atomic::Ordering::SeqCst), 4);
    }

    // A world whose definitions fail for different reasons, one gone and one that may come back,
    // has one still unread, so its scenes are not all known.
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn a_world_whose_definitions_fail_for_mixed_reasons_fails_its_first_request() {
        let content = silent_realm(|_, line| {
            let status = if line.contains("bafyscene0") {
                "404 Not Found"
            } else {
                "503 Service Unavailable"
            };
            Some(format!(
                "HTTP/1.1 {status}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
            ))
        });
        let answer = first_world_request(content, 2, super::Duration::from_secs(10));
        assert!(answer.read.is_empty() && answer.unread);
    }

    // A world one of whose definitions keeps failing answers with the others, and says one is
    // unread.
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn a_world_with_one_definition_that_keeps_failing_answers_with_the_others() {
        let content = silent_realm(|_, line| {
            if line.contains("bafyscene1") {
                return Some(
                    "HTTP/1.1 500 Internal Server Error\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
                        .to_owned(),
                );
            }
            Some(scene_definition_answer())
        });
        let answer = first_world_request(content, 3, super::Duration::from_secs(10));
        assert_eq!(answer.read.len(), 2);
        assert!(answer.unread);
    }

    // A world whose first scenes fail with statuses, the content server answering, reads the
    // scenes after them.
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn a_world_whose_first_definitions_fail_reads_the_ones_after_them() {
        let content = silent_realm(|_, line| {
            if line.contains("bafyscene16 ") {
                return Some(scene_definition_answer());
            }
            Some(
                "HTTP/1.1 500 Internal Server Error\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
                    .to_owned(),
            )
        });
        let answer = first_world_request(content, 17, super::Duration::from_secs(10));
        assert_eq!(answer.read.len(), 1);
        assert!(answer.unread);
    }

    /// A scene definition, as a content server answers it.
    #[cfg(not(target_arch = "wasm32"))]
    fn scene_definition_answer() -> String {
        let body = r#"{"type":"scene","pointers":["0,0"],"content":[],"metadata":{"main":"index.js","scene":{"base":"0,0","parcels":["0,0"]}}}"#;
        format!(
            "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
            body.len()
        )
    }

    // A definition that answers a gateway error once is asked again, so every scene of a world is
    // read on its first request.
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn a_world_definition_that_fails_once_is_read_on_its_first_request() {
        static FAILED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
        let content = silent_realm(|_, line| {
            if line.contains("bafyscene1")
                && !FAILED.swap(true, std::sync::atomic::Ordering::SeqCst)
            {
                return Some(
                    "HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
                        .to_owned(),
                );
            }
            Some(scene_definition_answer())
        });
        let answer = first_world_request(content, 2, super::Duration::from_secs(10));
        assert_eq!(answer.read.len(), 2);
        assert!(!answer.unread);
        assert!(FAILED.load(std::sync::atomic::Ordering::SeqCst));
    }

    /// The header wait of a read whose content server never answers.
    #[cfg(not(target_arch = "wasm32"))]
    const SHORT: super::Duration = super::Duration::from_millis(500);

    /// The answer to a request for `scenes` scenes of a world on `content` while none of its
    /// scenes is placed, with four request slots, each waiting `answer_limit` for its headers.
    #[cfg(not(target_arch = "wasm32"))]
    fn first_world_request(
        content: String,
        scenes: usize,
        answer_limit: super::Duration,
    ) -> super::SceneDefinitions {
        use super::*;
        use common::util::TaskExt;

        bevy::tasks::IoTaskPool::get_or_init(bevy::tasks::TaskPool::new);
        let ipfs = Arc::new(IpfsIo {
            realm_answer_limit: answer_limit,
            ..IpfsIo::new(
                false,
                Box::new(bevy::asset::io::memory::MemoryAssetReader {
                    root: Default::default(),
                }),
                None,
                Default::default(),
                4,
                #[cfg(feature = "ipfs_debug")]
                tokio::sync::mpsc::unbounded_channel().0,
            )
        });
        // the loader asks once the realm is set
        ipfs.realm_config_sender.send_replace(Some(RealmConfig {
            about_url: String::new(),
            address: String::new(),
            about: Default::default(),
            connected: true,
            secret: None,
            spawn_parcel: None,
            asked_as: String::new(),
            content_server_override: None,
        }));
        let paths = (0..scenes)
            .map(|n| {
                let urn =
                    format!("urn:decentraland:entity:bafyscene{n}?=&baseUrl={content}/contents/");
                IpfsPath::new_from_urn::<EntityDefinition>(&urn).unwrap()
            })
            .collect();
        let started = Instant::now();
        let mut task = ipfs.scene_definitions(paths, false);
        loop {
            if let Some(answer) = task.complete() {
                return answer;
            }
            assert!(started.elapsed() < Duration::from_secs(10), "no answer");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// An `IpfsIo` caching under a fresh folder, and that folder.
    #[cfg(not(target_arch = "wasm32"))]
    fn ipfs_with_cache(name: &str) -> (std::sync::Arc<super::IpfsIo>, std::path::PathBuf) {
        bevy::tasks::IoTaskPool::get_or_init(bevy::tasks::TaskPool::new);
        let cache = std::env::temp_dir().join(format!("{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&cache);
        std::fs::create_dir_all(&cache).unwrap();
        let ipfs = std::sync::Arc::new(super::IpfsIo::new(
            false,
            Box::new(super::FileAssetReader::new("assets")),
            Some(cache.clone()),
            Default::default(),
            1,
            #[cfg(feature = "ipfs_debug")]
            tokio::sync::mpsc::unbounded_channel().0,
        ));
        (ipfs, cache)
    }

    // The active scene list is kept with its tag, in a file at the top of the cache folder (where
    // the cache trim counts it): asked again, the server names it unchanged (`304`, no body) and
    // the kept list is the answer.
    #[cfg(not(target_arch = "wasm32"))]
    #[tokio::test]
    async fn an_unchanged_active_scene_list_is_revalidated_from_the_kept_copy() {
        let (content, server) = scene_list_server(2, |_, if_none_match| match if_none_match {
            Some("\"v1\"") => NOT_MODIFIED.to_owned(),
            _ => ok_with_tag(A_SCENE_LIST),
        });
        let (ipfs, cache) = ipfs_with_cache("active-scenes-kept");

        for from_kept_copy in [false, true] {
            let list = ipfs.active_scenes(Some(&content)).await.unwrap();
            assert_eq!(list.from_kept_copy, from_kept_copy);
            let scenes = list.scenes;
            assert_eq!(scenes.len(), 1);
            assert_eq!(scenes[0].id, "bafyscene");
            assert_eq!(scenes[0].pointers, ["1,2"]);
            assert_eq!(scenes[0].base.as_deref(), Some("1,2"));
        }
        assert_eq!(server.join().unwrap(), [None, Some("\"v1\"".to_owned())]);
        let kept: Vec<_> = std::fs::read_dir(&cache)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(
            kept,
            [std::ffi::OsString::from(super::active_scenes_cache_key(
                &format!("{content}/entities/active/scenes")
            ))]
        );
        let _ = std::fs::remove_dir_all(&cache);
    }

    // A list that does not parse is an error and is not kept: the next request asks for the list
    // afresh.
    #[cfg(not(target_arch = "wasm32"))]
    #[tokio::test]
    async fn an_active_scene_list_that_does_not_parse_is_not_kept() {
        let (content, server) = scene_list_server(2, |n, _| match n {
            0 => ok_with_tag("not a list"),
            _ => ok_with_tag(A_SCENE_LIST),
        });
        let (ipfs, cache) = ipfs_with_cache("active-scenes-unparsed");

        assert!(ipfs.active_scenes(Some(&content)).await.is_err());
        assert_eq!(
            ipfs.active_scenes(Some(&content))
                .await
                .unwrap()
                .scenes
                .len(),
            1
        );
        assert_eq!(server.join().unwrap(), [None, None]);
        let _ = std::fs::remove_dir_all(&cache);
    }

    // A kept list that no longer parses, revalidated as unchanged, is an error and is dropped: the
    // next request asks for the list afresh.
    #[cfg(not(target_arch = "wasm32"))]
    #[tokio::test]
    async fn a_kept_active_scene_list_that_no_longer_parses_is_dropped() {
        let (content, server) = scene_list_server(2, |_, if_none_match| match if_none_match {
            Some("\"v1\"") => NOT_MODIFIED.to_owned(),
            _ => ok_with_tag(A_SCENE_LIST),
        });
        let (ipfs, cache) = ipfs_with_cache("active-scenes-spoilt");
        let key = super::active_scenes_cache_key(&format!("{content}/entities/active/scenes"));
        std::fs::write(cache.join(&key), b"\"v1\"\nnot a list").unwrap();

        assert!(ipfs.active_scenes(Some(&content)).await.is_err());
        assert!(!cache.join(&key).exists());
        assert_eq!(
            ipfs.active_scenes(Some(&content))
                .await
                .unwrap()
                .scenes
                .len(),
            1
        );
        assert_eq!(server.join().unwrap(), [Some("\"v1\"".to_owned()), None]);
        let _ = std::fs::remove_dir_all(&cache);
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[tokio::test]
    async fn content_retry_stops_after_four_attempts() {
        use std::io::Write;
        use std::sync::Arc;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for _ in 0..4 {
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
                let (mut stream, _) = loop {
                    match listener.accept() {
                        Ok(pair) => break pair,
                        Err(e)
                            if e.kind() == std::io::ErrorKind::WouldBlock
                                && std::time::Instant::now() < deadline =>
                        {
                            std::thread::sleep(std::time::Duration::from_millis(5))
                        }
                        Err(e) => panic!("server accept: {e}"),
                    }
                };
                stream.set_nonblocking(false).unwrap();
                read_request_headers(&stream);
                stream.write_all(b"HTTP/1.1 503 Service Unavailable\r\nRetry-After: 0\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
            }
            let deadline = std::time::Instant::now() + std::time::Duration::from_millis(500);
            while std::time::Instant::now() < deadline {
                match listener.accept() {
                    Ok(_) => panic!("unexpected fifth attempt"),
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(std::time::Duration::from_millis(5))
                    }
                    Err(e) => panic!("server accept: {e}"),
                }
            }
        });
        let ipfs = Arc::new(super::IpfsIo::new(
            false,
            Box::new(super::FileAssetReader::new("assets")),
            None,
            Default::default(),
            1,
            #[cfg(feature = "ipfs_debug")]
            tokio::sync::mpsc::unbounded_channel().0,
        ));
        assert!(ipfs
            .download(
                1,
                "first".into(),
                format!("http://{address}/first"),
                None,
                None,
                super::FetchPolicy::CONTENT,
            )
            .await
            .is_err());
        server.join().unwrap();
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[tokio::test]
    async fn engine_request_keeps_its_slot_until_the_body_finishes() {
        use std::io::Write;
        use std::sync::{mpsc, Arc};
        use std::time::Duration;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let (started, ready) = mpsc::channel();
        let (resume, resumed) = mpsc::channel();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            read_request_headers(&stream);
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1\r\nConnection: close\r\n\r\n")
                .unwrap();
            started.send(()).unwrap();
            resumed.recv_timeout(Duration::from_secs(5)).unwrap();
            stream.write_all(b"x").unwrap();
        });
        let ipfs = Arc::new(super::IpfsIo::new(
            false,
            Box::new(super::FileAssetReader::new("assets")),
            None,
            Default::default(),
            1,
            #[cfg(feature = "ipfs_debug")]
            tokio::sync::mpsc::unbounded_channel().0,
        ));
        let client = ipfs.client();
        let request = client.get(format!("http://{address}/")).build().unwrap();
        let io = ipfs.clone();
        let task = tokio::spawn(async move {
            io.fetch_request(
                request,
                client,
                Duration::from_secs(5),
                Duration::from_secs(5),
                None,
            )
            .await
        });
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            match ready.try_recv() {
                Ok(()) => break,
                Err(mpsc::TryRecvError::Disconnected) => panic!("server exited before headers"),
                Err(mpsc::TryRecvError::Empty) if std::time::Instant::now() < deadline => {
                    async_std::task::sleep(Duration::from_millis(5)).await
                }
                Err(mpsc::TryRecvError::Empty) => panic!("server did not send headers"),
            }
        }
        assert!(ipfs.request_slots.try_acquire().is_none());
        resume.send(()).unwrap();
        let result = task.await.unwrap();
        assert!(matches!(result, Ok(response) if response.body == b"x"));
        assert!(ipfs.request_slots.try_acquire().is_some());
        server.join().unwrap();
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[tokio::test]
    async fn unsigned_content_fetch_retries_503_and_reports_terminal_404() {
        use std::io::Write;
        use std::sync::Arc;
        use std::time::Duration;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for response in [
                "HTTP/1.1 503 Service Unavailable\r\nRetry-After: 0\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                "HTTP/1.1 200 OK\r\nContent-Length: 1\r\nConnection: close\r\n\r\nx",
                "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            ] {
                let deadline = std::time::Instant::now() + Duration::from_secs(5);
                let (mut stream, _) = loop {
                    match listener.accept() {
                        Ok(pair) => break pair,
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock && std::time::Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
                        Err(e) => panic!("server accept: {e}"),
                    }
                };
                stream.set_nonblocking(false).unwrap();
                read_request_headers(&stream);
                stream.write_all(response.as_bytes()).unwrap();
            }
        });
        let ipfs = Arc::new(super::IpfsIo::new(
            false,
            Box::new(super::FileAssetReader::new("assets")),
            None,
            Default::default(),
            1,
            #[cfg(feature = "ipfs_debug")]
            tokio::sync::mpsc::unbounded_channel().0,
        ));
        let client = ipfs.client();
        let make_request = || client.get(format!("http://{address}/")).build().unwrap();
        let first = ipfs
            .fetch_request(
                make_request(),
                client.clone(),
                Duration::from_secs(5),
                Duration::from_secs(5),
                None,
            )
            .await;
        assert!(matches!(first, Ok(response) if response.body == b"x"));
        let missing = ipfs
            .fetch_request(
                make_request(),
                client,
                Duration::from_secs(5),
                Duration::from_secs(5),
                None,
            )
            .await;
        assert!(
            matches!(missing, Err(platform::FetchError::Status(status, _)) if status.as_u16() == 404)
        );
        server.join().unwrap();
    }

    #[test]
    fn readiness_poll_respects_retry_after_and_remaining_deadline() {
        use reqwest::{
            header::{HeaderMap, RETRY_AFTER},
            StatusCode,
        };
        use std::time::Duration;

        let mut headers = HeaderMap::new();
        let mut retries = 0;
        let mut poll = |status, headers: &HeaderMap, seconds| {
            super::readiness_retry_delay(
                status,
                headers,
                Duration::from_secs(seconds),
                &mut retries,
            )
        };
        let cadence = Some(Duration::from_millis(150));
        for status in [
            StatusCode::TOO_MANY_REQUESTS,
            StatusCode::SERVICE_UNAVAILABLE,
        ] {
            headers.clear();
            assert_eq!(poll(status, &headers, 3), cadence);
            headers.insert(RETRY_AFTER, "invalid".parse().unwrap());
            assert_eq!(poll(status, &headers, 3), cadence);
            headers.insert(RETRY_AFTER, "61".parse().unwrap());
            assert_eq!(poll(status, &headers, 90), None);
            headers.insert(RETRY_AFTER, "18446744073709551616".parse().unwrap());
            assert_eq!(poll(status, &headers, 90), None);
        }

        let status = StatusCode::SERVICE_UNAVAILABLE;
        headers.insert(RETRY_AFTER, "2".parse().unwrap());
        assert_eq!(poll(status, &headers, 2), None);
        for _ in 0..3 {
            assert_eq!(poll(status, &headers, 3), Some(Duration::from_secs(2)));
        }
        assert_eq!(poll(status, &headers, 3), None);
        headers.clear();
        assert_eq!(poll(status, &headers, 3), cadence);
        assert_eq!(poll(StatusCode::NOT_FOUND, &headers, 3), cadence);
        assert_eq!(poll(status, &headers, 0), None);
    }

    #[test]
    fn contents_base_url_is_the_urn_prefix_else_the_realms_contents_endpoint() {
        let mut context = IpfsContext {
            about: Some(ServerAbout {
                content: Some(EndpointConfig {
                    healthy: true,
                    public_url: "https://peer-ap1.decentraland.org/content".to_owned(),
                }),
                ..Default::default()
            }),
            ..Default::default()
        };
        // a pointer-loaded scene has no modifier
        assert_eq!(
            context.contents_base_url("bafypointer").as_deref(),
            Some("https://peer-ap1.decentraland.org/content/contents/")
        );
        // a urn-loaded scene's modifier is already the full contents prefix
        context.modifiers.insert(
            "bafyworld".to_owned(),
            IpfsModifier {
                base_url: Some(
                    "https://worlds-content-server.decentraland.org/contents/".to_owned(),
                ),
            },
        );
        assert_eq!(
            context.contents_base_url("bafyworld").as_deref(),
            Some("https://worlds-content-server.decentraland.org/contents/")
        );
    }

    #[test]
    fn trim_public_urls_drops_the_abouts_trailing_slash() {
        let mut about = ServerAbout {
            content: Some(EndpointConfig {
                healthy: true,
                public_url: "https://peer-ap1.decentraland.org/content/".to_owned(),
            }),
            lambdas: Some(EndpointConfig {
                healthy: true,
                public_url: "https://peer-ap1.decentraland.org/lambdas/".to_owned(),
            }),
            ..Default::default()
        };
        about.trim_public_urls();
        assert_eq!(
            about.content_url(),
            Some("https://peer-ap1.decentraland.org/content")
        );
        assert_eq!(
            about.lambdas.unwrap().public_url,
            "https://peer-ap1.decentraland.org/lambdas"
        );
    }

    #[test]
    fn splits_unix_path() {
        let decoded = "/Users/bob/scene/models/Tree.glb-my-mac";
        let split = b64_split_at_key(decoded, "models/tree.glb");
        assert_eq!(split, Some(("/Users/bob/scene", "my-mac")));
    }

    #[test]
    fn splits_windows_path() {
        let decoded = r"C:\Users\bob\scene\models\Tree.glb-my-pc";
        let split = b64_split_at_key(decoded, "models/tree.glb");
        assert_eq!(split, Some((r"C:\Users\bob\scene", "my-pc")));
    }

    #[test]
    fn no_split_for_other_key() {
        assert_eq!(
            b64_split_at_key(r"C:\Users\bob\scene\models\Tree.glb-pc", "scene.json"),
            None
        );
    }

    #[test]
    fn splits_content_versioned_path() {
        let decoded = "/Users/bob/scene/models/Tree.glb\u{0}1786032377138-my-mac";
        let split = b64_split_at_key(decoded, "models/tree.glb");
        assert_eq!(split, Some(("/Users/bob/scene", "my-mac")));
    }

    #[test]
    fn splits_content_versioned_windows_path() {
        let decoded = "C:\\Users\\bob\\scene\\models\\Tree.glb\u{0}1786032377138-my-pc";
        let split = b64_split_at_key(decoded, "models/tree.glb");
        assert_eq!(split, Some((r"C:\Users\bob\scene", "my-pc")));
    }

    #[test]
    fn content_map_keys_match_the_access_side() {
        let map = ContentMap::from_content([
            ("c:/Textures/X.png".to_owned(), "hash_drive".to_owned()),
            ("/a/Y.png".to_owned(), "hash_root".to_owned()),
            (r"b\Z.png".to_owned(), "hash_bs".to_owned()),
        ]);

        // the drive/root forms resolved before the access side started forcing srcs relative;
        // normalizing the keys the same way keeps them referenceable, under either spelling
        for (src, expected) in [
            ("c:/Textures/X.png", "hash_drive"),
            ("Textures/X.png", "hash_drive"),
            ("/a/Y.png", "hash_root"),
            ("a/y.png", "hash_root"),
            (r"b\Z.png", "hash_bs"),
            ("b/z.png", "hash_bs"),
        ] {
            assert_eq!(map.hash(src).as_deref(), Some(expected), "{src}");
        }
    }

    /// A content map of `file://` urls, as `item_render` registers an item's local files.
    #[cfg(not(target_arch = "wasm32"))]
    fn local_item(files: &[(&str, &std::path::Path)]) -> IpfsContext {
        let mut context = IpfsContext::default();
        super::IpfsIo::insert_collection(
            &mut context,
            "item".to_owned(),
            ContentMap::from_content(files.iter().map(|(key, path)| {
                let url = url::Url::from_file_path(path).unwrap();
                ((*key).to_owned(), url.to_string())
            })),
            Some(IpfsModifier {
                base_url: Some(String::new()),
            }),
            None,
        );
        context
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn target(context: &IpfsContext, file: &str) -> anyhow::Result<String> {
        use crate::ipfs_path::{IpfsPath, IpfsType};
        IpfsPath::new(IpfsType::new_content_file(
            "item".to_owned(),
            file.to_owned(),
        ))
        .to_url(context)
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn a_local_file_url_reads_back_the_path_it_names() {
        let dir = std::env::temp_dir().join("an item #2? 100%");
        let path = dir.join("My Shirt #1.glb");
        let context = local_item(&[("male/shirt.glb", path.as_path())]);
        let remote = target(&context, "male/shirt.glb").unwrap();
        assert_eq!(super::file_url_path(&remote), Some(path));
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn a_file_url_that_names_a_host_is_no_local_path() {
        assert_eq!(super::file_url_path("file://evil.example/share/x"), None);
        assert_eq!(super::file_url_path("file://10.0.0.1/share/x"), None);
        // built from a real path: Windows accepts a local file url only with a drive letter
        let path = std::env::temp_dir().join("x");
        let local = url::Url::from_file_path(&path).unwrap().to_string();
        assert_eq!(super::file_url_path(&local), Some(path.clone()));
        let named = local.replacen("file:///", "file://localhost/", 1);
        assert_eq!(super::file_url_path(&named), Some(path));
    }

    // a glTF names its buffers and images by uri: one the item's map lacks must not be fetched as
    // itself, from the network or from another item's folder
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn a_pinned_local_item_resolves_only_the_files_it_maps() {
        let path = std::env::temp_dir().join("item").join("a.glb");
        let mut context = local_item(&[("male/a.glb", path.as_path())]);
        context.require_content_map = true;
        assert!(target(&context, "male/a.glb").is_ok());
        for uri in [
            "https://example.com/probe.bin",
            "file:///etc/passwd",
            "file:///tmp/other-item/a.png",
        ] {
            assert!(target(&context, uri).is_err(), "{uri} resolved");
        }
    }
}
