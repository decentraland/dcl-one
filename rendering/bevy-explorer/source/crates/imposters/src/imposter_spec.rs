use std::{
    io::{Cursor, Read},
    path::{Path, PathBuf},
    str::FromStr,
    sync::{Arc, OnceLock},
};

use bevy::{asset::AsyncReadExt, platform::collections::HashMap, prelude::*};
use common::structs::IVec2Arg;
pub use dcl_imposter_tiles::{
    Archive, BAKE_VERSION, MAX_LEVEL, REALM_UNAVAILABLE_EXIT, STALE_KEY_EXIT,
};
use dcl_imposter_tiles::{Spec, SpecImposter};
use ipfs::{ipfs_path::IpfsPath, IpfsIo};
use platform::JoinRelativeExt;
use serde::{Deserialize, Serialize};
use zip::ZipArchive;

#[cfg(not(target_arch = "wasm32"))]
use async_fs as platform_fs;
#[cfg(target_arch = "wasm32")]
use web_fs as platform_fs;

#[derive(Debug, Component, Clone, Copy, PartialEq)]
pub struct ImposterSpec {
    pub scale: f32,
    pub region_min: Vec3,
    pub region_max: Vec3,
    /// World-space distance the baked texture holds content past the
    /// parcel-clamped region (the level-0 `bound_tolerance`, carried up the mip
    /// chain as `max(children)`). Used to size the camera when this imposter
    /// is baked as an ingredient.
    /// Defaults to 0 for specs written before this field existed.
    pub overhang: f32,
}

/// What a tile's [`Spec`] says.
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(try_from = "Spec", into = "Spec")]
pub struct BakedScene {
    /// The bake version that wrote it: the unpacked cache keeps one spec of a tile, so this tells
    /// one of an earlier version, with the same key, from this build's. 0 before it was written.
    pub(crate) version: u16,
    pub imposters: HashMap<IVec2, ImposterSpec>,
    /// The tile's key (`ScenePointers::crc`).
    pub crc: u128,
    /// A scene of the tile, or of one it was baked from, failed (it broke, never loaded or never
    /// got ready, one of its models or textures failed to load, or a camera was made to bake
    /// before all it sees could be drawn): what it had is baked.
    pub degraded: bool,
}

impl From<BakedScene> for Spec {
    fn from(scene: BakedScene) -> Self {
        Self {
            version: scene.version,
            imposters: scene
                .imposters
                .into_iter()
                .map(|(parcel, spec)| {
                    let imposter = SpecImposter {
                        scale: spec.scale,
                        region_min: spec.region_min.to_array(),
                        region_max: spec.region_max.to_array(),
                        overhang: spec.overhang,
                    };
                    (format!("{},{}", parcel.x, parcel.y), imposter)
                })
                .collect(),
            crc: scene.crc,
            degraded: scene.degraded,
        }
    }
}

impl TryFrom<Spec> for BakedScene {
    type Error = String;

    fn try_from(spec: Spec) -> Result<Self, String> {
        let imposters = spec
            .imposters
            .into_iter()
            .map(|(key, imposter)| {
                let parcel =
                    IVec2Arg::from_str(&key).map_err(|e| format!("parcel key {key:?}: {e}"))?;
                let spec = ImposterSpec {
                    scale: imposter.scale,
                    region_min: imposter.region_min.into(),
                    region_max: imposter.region_max.into(),
                    overhang: imposter.overhang,
                };
                Ok((parcel.0, spec))
            })
            .collect::<Result<_, String>>()?;
        Ok(Self {
            version: spec.version,
            imposters,
            crc: spec.crc,
            degraded: spec.degraded,
        })
    }
}

impl Default for BakedScene {
    fn default() -> Self {
        Self {
            version: BAKE_VERSION,
            imposters: Default::default(),
            crc: 0,
            degraded: false,
        }
    }
}

impl BakedScene {
    /// Whether this build draws it for `required_crc` (any key without one).
    fn is_current(&self, required_crc: Option<u128>) -> bool {
        self.version == BAKE_VERSION && required_crc.is_none_or(|crc| crc == self.crc)
    }
}

fn file_root(cache_path: Option<&Path>, as_ipfs_path: bool, id: &str, level: usize) -> PathBuf {
    let mut path = cache_path.map(ToOwned::to_owned).unwrap_or_default();
    path.push("imposters");
    path.push("realms");
    path.push(urlencoding::encode(id).into_owned());
    path.push(format!("{level}"));

    if cache_path.is_none() && as_ipfs_path {
        PathBuf::from(&IpfsPath::new_indexdb(path))
    } else {
        path
    }
}

pub(crate) fn spec_path(
    cache_path: Option<&Path>,
    id: &str,
    parcel: IVec2,
    level: usize,
) -> PathBuf {
    let mut path = file_root(cache_path, false, id, level);
    path.push(format!("{},{}-spec.json", parcel.x, parcel.y));
    path
}

pub(crate) fn texture_path(
    cache_path: Option<&Path>,
    id: &str,
    parcel: IVec2,
    level: usize,
) -> PathBuf {
    let mut path = file_root(cache_path, true, id, level);
    path.push(format!("{},{}.boimp", parcel.x, parcel.y));
    path
}

pub(crate) fn floor_path(
    cache_path: Option<&Path>,
    id: &str,
    parcel: IVec2,
    level: usize,
) -> PathBuf {
    let mut path = file_root(cache_path, true, id, level);
    path.push(format!("{},{}-floor.boimp", parcel.x, parcel.y));
    path
}

/// Where a store keeps a tile's archive. The key names the tile's scenes, so every realm with
/// those scenes there shares it; the unpacked cache has no key in its names and stays per realm.
pub fn zip_path(root: Option<&Path>, parcel: IVec2, level: usize, crc: Option<u128>) -> PathBuf {
    let mut path = root.map(ToOwned::to_owned).unwrap_or_default();
    path.push("imposters");
    path.push(
        Archive {
            version: BAKE_VERSION,
            level: level as u8,
            x: parcel.x,
            y: parcel.y,
            key: crc.unwrap(),
        }
        .path(),
    );
    path
}

/// A previous run can leave a ZIP with just a texture. The spec is written
/// last. Require the right spec and the textures it names before reusing it.
pub fn complete_archive(path: &Path, parcel: IVec2, key: u128) -> bool {
    let Some(mut zip) = std::fs::File::open(path)
        .ok()
        .and_then(|file| ZipArchive::new(file).ok())
    else {
        return false;
    };
    let name = format!("{},{}", parcel.x, parcel.y);
    let Some(scene) = zip
        .by_name(&format!("{name}-spec.json"))
        .ok()
        .and_then(|file| serde_json::from_reader::<_, BakedScene>(file).ok())
    else {
        return false;
    };
    scene.is_current(Some(key))
        && scene.imposters.keys().all(|tile| *tile == parcel)
        && (key == 0 || zip.by_name(&format!("{name}-floor.boimp")).is_ok())
        && (scene.imposters.is_empty() || zip.by_name(&format!("{name}.boimp")).is_ok())
}

/// The cameras report completion after their save callbacks return. Build
/// the archive once here, without a lock file or a partial ZIP per camera.
pub(crate) fn write_imposter(
    cache_path: Option<&Path>,
    id: &str,
    parcel: IVec2,
    level: usize,
    baked_scene: &BakedScene,
    zip_output: Option<&Path>,
) -> anyhow::Result<()> {
    let path = spec_path(cache_path, id, parcel, level);
    std::fs::create_dir_all(path.parent().unwrap())?;
    let spec = serde_json::to_vec(baked_scene)?;
    #[cfg(not(target_arch = "wasm32"))]
    bevy::tasks::block_on(ipfs::publish_cache_file(&path, &spec))?;
    // refused: nothing is baked in the browser
    #[cfg(target_arch = "wasm32")]
    std::fs::write(&path, spec)?;
    let Some(root) = zip_output else {
        return Ok(());
    };

    let output = zip_path(Some(root), parcel, level, Some(baked_scene.crc));
    std::fs::create_dir_all(output.parent().unwrap())?;
    let pending = output.with_extension(format!("{}.part", bevy::asset::uuid::Uuid::new_v4()));
    let file = std::fs::File::create_new(&pending)?;
    let write = || -> anyhow::Result<()> {
        let mut zip = zip::ZipWriter::new(file);
        let mut add = |path: PathBuf| -> anyhow::Result<()> {
            let mut source = std::fs::File::open(&path)?;
            zip.start_file(
                path.file_name().unwrap().to_string_lossy(),
                zip::write::SimpleFileOptions::default()
                    .compression_method(zip::CompressionMethod::Stored),
            )?;
            std::io::copy(&mut source, &mut zip)?;
            Ok(())
        };
        if baked_scene.imposters.contains_key(&parcel) {
            add(texture_path(cache_path, id, parcel, level))?;
        }
        if baked_scene.crc != 0 {
            add(floor_path(cache_path, id, parcel, level))?;
        }
        add(path)?;
        drop(zip.finish()?);
        std::fs::rename(&pending, &output)?;
        Ok(())
    };
    let result = write();
    if result.is_err() {
        let _ = std::fs::remove_file(pending);
    }
    result
}

pub async fn load_imposter(
    ipfs: Arc<IpfsIo>,
    id: String,
    parcel: IVec2,
    level: usize,
    required_crc: Option<u128>,
    download: bool,
) -> Option<BakedScene> {
    if required_crc.is_some_and(|crc| crc == 0) {
        // crc==0 means the area has no scenes, so resolve directly to an empty
        // spec instead of falling through to remote fetch (which would 404) or
        // PendingRemote (which would re-trigger the bake every frame).
        return Some(BakedScene::default());
    }

    // try locally
    if let Some(imposter) = load_imposter_local(&ipfs, &id, parcel, level, required_crc).await {
        return Some(imposter);
    }

    if download {
        if let Err(e) = load_imposter_remote(&ipfs, &id, parcel, level, required_crc).await {
            warn!("{e}");
            return None;
        }
        return load_imposter_local(&ipfs, &id, parcel, level, required_crc).await;
    }

    None
}

const DEFAULT_IMPOSTER_URL_BASE: &str = "https://bevy-imposters.dclregenesislabs.xyz";

static IMPOSTER_URL_BASE: OnceLock<String> = OnceLock::new();

/// Base url of the imposter store to fetch tiles from (`--imposter-source`). The store layout
/// beneath it (`/imposters/{version}/{level}/{x},{y}.{key in hex}.zip`) is fixed, so a custom
/// store serves every realm exactly like the default one does. Startup only.
pub fn set_source(url: &str) {
    let _ = IMPOSTER_URL_BASE.set(url.trim_end_matches('/').to_owned());
}

/// A tile's archive url. The archive is the same for every realm with those scenes; the realm
/// rides along so that a store which bakes what it misses knows where the scenes are.
fn remote_zip_url(
    base: &str,
    realm: &str,
    parcel: IVec2,
    level: usize,
    crc: Option<u128>,
) -> String {
    let zip_file = zip_path(None, parcel, level, crc)
        .to_string_lossy()
        .into_owned()
        .replace("\\", "/");
    format!("{base}/{zip_file}?realm={}", urlencoding::encode(realm))
}

pub async fn load_imposter_remote(
    ipfs: &IpfsIo,
    id: &str,
    parcel: IVec2,
    level: usize,
    crc: Option<u128>,
) -> Result<(), anyhow::Error> {
    let client = ipfs.client();
    let base = IMPOSTER_URL_BASE
        .get()
        .map(String::as_str)
        .unwrap_or(DEFAULT_IMPOSTER_URL_BASE);
    let zip_url = remote_zip_url(base, id, parcel, level, crc);
    debug!("zip_url {zip_url}");

    // Bulk imposter-zip download. No total request timeout: platform::fetch below
    // bounds the connect+headers phase and the body by an inactivity timeout, so a
    // slow-but-progressing download isn't killed.
    let request = client.get(&zip_url).build()?;
    let bytes = match ipfs
        .fetch_request(
            request,
            client,
            std::time::Duration::from_secs(30),
            std::time::Duration::from_secs(10),
            None,
        )
        .await
    {
        Ok(fetched) => fetched.body,
        // a missing imposter for this area is an expected 404
        Err(platform::FetchError::Status(status, _))
            if status == reqwest::StatusCode::NOT_FOUND =>
        {
            return Ok(())
        }
        Err(platform::FetchError::Status(status, _)) => {
            anyhow::bail!("imposter request returned {status}")
        }
        Err(platform::FetchError::Send(e)) => return Err(e),
        Err(platform::FetchError::Headers) => {
            anyhow::bail!("imposter request timed out awaiting headers")
        }
        Err(platform::FetchError::Stalled) => {
            anyhow::bail!("imposter download stalled (no data for 10s)")
        }
        Err(platform::FetchError::Body(e)) => return Err(anyhow::anyhow!(e)),
    };
    let zip = ZipArchive::new(Cursor::new(bytes))?;
    let root = file_root(ipfs.cache_path(), false, id, level);
    let spec = spec_path(ipfs.cache_path(), id, parcel, level);
    unpack(zip, &root, &spec).await
}

/// Puts a tile's archive into `root`. A readable `spec`, the tile's own, marks the tile as cached,
/// so the old one goes first and the new one comes last: an unpack that stops part-way leaves a
/// tile to fetch again, not a spec beside textures that are missing or of another bake.
async fn unpack<T: AsRef<[u8]>>(
    mut zip: ZipArchive<Cursor<T>>,
    root: &Path,
    spec: &Path,
) -> Result<(), anyhow::Error> {
    platform_fs::create_dir_all(root).await?;
    match platform_fs::remove_file(spec).await {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
        _ => (),
    }

    let mut indices: Vec<usize> = (0..zip.len()).collect();
    indices.sort_by_key(|&i| {
        zip.by_index_raw(i)
            .is_ok_and(|f| f.name().is_ok_and(|name| name.ends_with("-spec.json")))
    });
    for i in indices {
        let (path, data) = {
            let mut file = zip.by_index(i)?;
            let path = file
                .enclosed_name()
                .and_then(|name| root.join_relative(name))
                .ok_or(anyhow::anyhow!("bad filename in zip?"))?;
            let mut data = Vec::default();
            file.read_to_end(&mut data)?;
            (path, data)
        };
        #[cfg(not(target_arch = "wasm32"))]
        ipfs::publish_cache_file(&path, &data).await?;
        // the browser's store has no rename
        #[cfg(target_arch = "wasm32")]
        {
            use futures_lite::io::AsyncWriteExt;
            let mut file = platform_fs::File::create(&path).await?;
            file.write_all(&data).await?;
        }
    }

    Ok(())
}

pub async fn load_imposter_local(
    ipfs: &IpfsIo,
    id: &str,
    parcel: IVec2,
    level: usize,
    required_crc: Option<u128>,
) -> Option<BakedScene> {
    let path = spec_path(ipfs.cache_path(), id, parcel, level);
    if let Ok(mut file) = platform_fs::File::open(&path).await {
        let mut buf = Vec::default();
        if file.read_to_end(&mut buf).await.is_ok() {
            match serde_json::from_slice::<BakedScene>(&buf) {
                Ok(baked_scene) => {
                    if baked_scene.is_current(required_crc) {
                        return Some(baked_scene);
                    } else {
                        debug!(
                            "outdated {path:?} (expected v{BAKE_VERSION} of {required_crc:032x?}, found v{} of {:032x})",
                            baked_scene.version, baked_scene.crc
                        );
                    }
                }
                Err(e) => warn!("failed to deserialize {path:?}: {e}"),
            }
        };
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failed_archive_can_be_retried_without_a_lock_or_partial_output() {
        let root = std::env::temp_dir().join(bevy::asset::uuid::Uuid::new_v4().to_string());
        let cache = Some(root.as_path());
        let tile = IVec2::new(4, 6);
        let scene = BakedScene {
            crc: 7,
            ..default()
        };
        let path = zip_path(cache, tile, 1, Some(scene.crc));
        let dir = path.parent().unwrap();
        let write = || write_imposter(cache, "test", tile, 1, &scene, cache);

        // A failed camera left no floor. Do not publish just the spec.
        assert!(write().is_err());
        assert!(!path.exists());
        assert_eq!(std::fs::read_dir(dir).unwrap().count(), 0);

        let lock = path.with_extension("touch");
        std::fs::write(&lock, []).unwrap();
        let floor = floor_path(cache, "test", tile, 1);
        std::fs::write(&floor, b"floor").unwrap();
        write().unwrap();
        assert!(complete_archive(&path, tile, 7));
        assert!(!complete_archive(&path, tile, 8));
        assert!(!complete_archive(&path, IVec2::ZERO, 7));
        let zip = ZipArchive::new(std::fs::File::open(&path).unwrap()).unwrap();
        assert_eq!(zip.len(), 2);
        drop(zip);

        // A later failed replacement leaves the finished archive available.
        std::fs::remove_file(&floor).unwrap();
        assert!(write().is_err());
        assert!(complete_archive(&path, tile, 7));
        for file in [lock, path.clone(), spec_path(cache, "test", tile, 1)] {
            std::fs::remove_file(file).unwrap();
        }
        for branch in [dir, floor.parent().unwrap()] {
            for folder in branch.ancestors().take_while(|p| p.starts_with(&root)) {
                let _ = std::fs::remove_dir(folder);
            }
        }
    }

    #[test]
    fn default_base_builds_the_store_url() {
        assert_eq!(
            remote_zip_url(
                DEFAULT_IMPOSTER_URL_BASE,
                "https://realm-provider.decentraland.org/main/about",
                IVec2::new(-29, 55),
                3,
                Some(0x1234_5678_9abc_def0_0fed_cba9_8765_4321)
            ),
            "https://bevy-imposters.dclregenesislabs.xyz/imposters/v1/3/-29,55.\
             123456789abcdef00fedcba987654321.zip\
             ?realm=https%3A%2F%2Frealm-provider.decentraland.org%2Fmain%2Fabout"
        );
    }

    #[test]
    fn a_spec_keeps_a_whole_128_bit_key_and_its_degraded_mark() {
        for degraded in [false, true] {
            let spec = BakedScene {
                crc: u128::MAX,
                degraded,
                ..default()
            };
            let json = serde_json::to_string(&spec).unwrap();
            let read = serde_json::from_str::<BakedScene>(&json).unwrap();
            assert_eq!((read.crc, read.degraded), (u128::MAX, degraded));
        }
    }

    #[test]
    fn a_cached_spec_of_an_older_key_still_reads() {
        // and then mismatches the key asked for, so the tile is fetched or baked again
        let spec = serde_json::from_str::<BakedScene>(r#"{"imposters":{},"crc":4294967295}"#);
        let spec = spec.unwrap();
        assert_eq!(spec.crc, u128::from(u32::MAX));
        assert!(!spec.is_current(Some(spec.crc)), "nor is it this version's");
    }

    #[test]
    fn a_cached_spec_is_drawn_only_in_this_builds_version_and_for_its_key() {
        let written = serde_json::to_string(&BakedScene {
            crc: 7,
            ..default()
        })
        .unwrap();
        let mut spec = serde_json::from_str::<BakedScene>(&written).unwrap();
        assert!(spec.is_current(Some(7)) && spec.is_current(None));
        assert!(!spec.is_current(Some(8)));
        spec.version = BAKE_VERSION + 1;
        assert!(!spec.is_current(Some(7)) && !spec.is_current(None));
    }

    #[test]
    fn custom_base_keeps_the_store_layout() {
        assert_eq!(
            remote_zip_url(
                "https://imposters.example.test",
                "https://worlds.example.test/world/a.dcl.eth/about",
                IVec2::new(1, -2),
                0,
                Some(7)
            ),
            "https://imposters.example.test/imposters/v1/0/1,-2.00000000000000000000000000000007.zip\
             ?realm=https%3A%2F%2Fworlds.example.test%2Fworld%2Fa.dcl.eth%2Fabout"
        );
    }

    const TILE: IVec2 = IVec2::new(4, 6);
    const OLD: &[u8] = &[1; 65536];
    const NEW: &[u8] = &[2; 65536];

    /// A baked scene whose spec takes well over 8 KiB.
    fn baked_scene(crc: u128) -> BakedScene {
        let spec = ImposterSpec {
            scale: 1.0,
            region_min: Vec3::ZERO,
            region_max: Vec3::ONE,
            overhang: 0.0,
        };
        BakedScene {
            imposters: (0..256).map(|x| (IVec2::new(x, 0), spec)).collect(),
            crc,
            ..default()
        }
    }

    /// Writes the spec of the tile's newer bake, as a bake without an archive does.
    fn write_newer_spec(cache: &Path) -> anyhow::Result<()> {
        write_imposter(Some(cache), "realm", TILE, 1, &baked_scene(2), None)
    }

    /// The cached tile `TILE`, in a cache folder of its own: its texture, floor and spec.
    struct CachedTile {
        cache: PathBuf,
        texture: PathBuf,
        floor: PathBuf,
        spec: PathBuf,
    }

    impl CachedTile {
        fn new(label: &str) -> Self {
            let cache = std::env::temp_dir().join(format!(
                "imposter-spec-{label}-{}",
                bevy::asset::uuid::Uuid::new_v4()
            ));
            let tile = Self {
                texture: texture_path(Some(&cache), "realm", TILE, 1),
                floor: floor_path(Some(&cache), "realm", TILE, 1),
                spec: spec_path(Some(&cache), "realm", TILE, 1),
                cache,
            };
            std::fs::create_dir_all(tile.root()).unwrap();
            std::fs::write(&tile.texture, OLD).unwrap();
            std::fs::write(&tile.floor, OLD).unwrap();
            std::fs::write(&tile.spec, serde_json::to_vec(&baked_scene(1)).unwrap()).unwrap();
            tile
        }

        fn root(&self) -> &Path {
            self.spec.parent().unwrap()
        }

        /// The key of the spec a later run reads, if it can.
        fn crc(&self) -> Option<u128> {
            let spec = std::fs::read(&self.spec).ok()?;
            Some(serde_json::from_slice::<BakedScene>(&spec).unwrap().crc)
        }

        /// Unpacks an archive of the tile's newer bake, with the spec first in it.
        fn unpack_newer(&self) -> Result<(), anyhow::Error> {
            use std::io::Write;
            let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
            let spec = serde_json::to_vec(&baked_scene(2)).unwrap();
            for (path, data) in [
                (&self.spec, &*spec),
                (&self.texture, NEW),
                (&self.floor, NEW),
            ] {
                let name = path.file_name().unwrap().to_str().unwrap();
                zip.start_file(name, zip::write::SimpleFileOptions::default())
                    .unwrap();
                zip.write_all(data).unwrap();
            }
            let zip = ZipArchive::new(zip.finish().unwrap()).unwrap();
            bevy::tasks::block_on(unpack(zip, self.root(), &self.spec))
        }

        /// Checks that the tile's folder holds these files alone and removes the cache.
        #[track_caller]
        fn assert_holds_only(self, files: &[&Path]) {
            for file in files {
                std::fs::remove_file(file).unwrap();
            }
            // each refuses a folder with anything left in it
            for folder in self.root().ancestors() {
                std::fs::remove_dir(folder).unwrap();
                if folder == self.cache {
                    break;
                }
            }
        }
    }

    #[test]
    fn unpacking_a_newer_bake_replaces_the_tile_under_a_reader_of_the_old_one() {
        let tile = CachedTile::new("unpack");
        let mut reader = std::fs::File::open(&tile.texture).unwrap();
        tile.unpack_newer().unwrap();
        let mut read = Vec::new();
        reader.read_to_end(&mut read).unwrap();
        assert!(read == OLD, "the reader's texture changed under it");
        drop(reader);
        assert!(std::fs::read(&tile.texture).unwrap() == NEW);
        assert!(std::fs::read(&tile.floor).unwrap() == NEW);
        assert_eq!(tile.crc(), Some(2));
        let (texture, floor, spec) = (tile.texture.clone(), tile.floor.clone(), tile.spec.clone());
        tile.assert_holds_only(&[&texture, &floor, &spec]);
    }

    /// A readable spec marks the tile as cached, so neither the archive's nor the one it replaces
    /// may be beside a mix of old and new textures.
    #[test]
    fn an_unpack_that_stops_part_way_leaves_no_spec() {
        let tile = CachedTile::new("stopped");
        // nothing can be put in place of a folder
        std::fs::remove_file(&tile.floor).unwrap();
        std::fs::create_dir(&tile.floor).unwrap();
        assert!(tile.unpack_newer().is_err());
        assert_eq!(tile.crc(), None);
        std::fs::remove_dir(&tile.floor).unwrap();
        let texture = tile.texture.clone();
        tile.assert_holds_only(&[&texture]);
    }

    #[test]
    fn writing_a_spec_replaces_the_old_one_under_its_reader() {
        let tile = CachedTile::new("spec");
        let old = std::fs::read(&tile.spec).unwrap();
        let mut reader = std::fs::File::open(&tile.spec).unwrap();
        write_newer_spec(&tile.cache).unwrap();
        let mut read = Vec::new();
        reader.read_to_end(&mut read).unwrap();
        assert!(read == old, "the reader's spec changed under it");
        drop(reader);
        assert_eq!(tile.crc(), Some(2));
        let (texture, floor, spec) = (tile.texture.clone(), tile.floor.clone(), tile.spec.clone());
        tile.assert_holds_only(&[&texture, &floor, &spec]);
    }

    /// The write stops part-way, as on a full disk: a file size limit cuts it off.
    #[cfg(unix)]
    #[test]
    fn writing_a_spec_that_runs_out_of_room_keeps_the_old_one() {
        const CHILD: &str = "DCL_IMPOSTERS_TEST_LIMITED_CACHE";
        if let Some(cache) = std::env::var_os(CHILD) {
            assert!(write_newer_spec(cache.as_ref()).is_err());
            return;
        }
        let tile = CachedTile::new("limited");
        // the limit holds for a whole process, so a child runs this test under it
        let child = std::process::Command::new("sh")
            .args(["-c", "trap '' XFSZ; ulimit -f 8; exec \"$0\" \"$@\""])
            .arg(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "imposter_spec::tests::writing_a_spec_that_runs_out_of_room_keeps_the_old_one",
            ])
            .env(CHILD, &tile.cache)
            .output()
            .unwrap();
        // a child whose test has another name runs none and succeeds
        let ran = String::from_utf8_lossy(&child.stdout).contains("1 passed");
        assert!(child.status.success() && ran, "{child:?}");
        assert_eq!(tile.crc(), Some(1));
        let (texture, floor, spec) = (tile.texture.clone(), tile.floor.clone(), tile.spec.clone());
        tile.assert_holds_only(&[&texture, &floor, &spec]);
    }

    /// Another program holds the spec locked and shares neither writes nor its replacement.
    #[cfg(windows)]
    #[test]
    fn writing_a_spec_that_another_program_blocks_keeps_the_old_one() {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_READ_WRITE: u32 = 1 | 2;

        let tile = CachedTile::new("blocked");
        let holder = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ_WRITE)
            .open(&tile.spec)
            .unwrap();
        holder.lock().unwrap();
        assert!(write_newer_spec(&tile.cache).is_err());
        drop(holder);
        assert_eq!(tile.crc(), Some(1));
        let (texture, floor, spec) = (tile.texture.clone(), tile.floor.clone(), tile.spec.clone());
        tile.assert_holds_only(&[&texture, &floor, &spec]);
    }
}
