use std::{
    io::{Cursor, Read},
    path::{Path, PathBuf},
    str::FromStr,
    sync::{Arc, OnceLock},
};

use bevy::{
    asset::AsyncReadExt,
    platform::{collections::HashMap, hash::FixedHasher},
    prelude::*,
};
use common::structs::IVec2Arg;
use ipfs::{ipfs_path::IpfsPath, IpfsIo};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use zip::ZipArchive;

#[cfg(not(target_arch = "wasm32"))]
use async_fs as platform_fs;
#[cfg(target_arch = "wasm32")]
use web_fs as platform_fs;

#[derive(Debug, Serialize, Deserialize, Component, Clone, Copy, PartialEq)]
pub struct ImposterSpec {
    pub scale: f32,
    pub region_min: Vec3,
    pub region_max: Vec3,
    /// World-space distance the baked texture holds content past the
    /// parcel-clamped region (the level-0 `bound_tolerance`, carried up the mip
    /// chain as `max(children)`). Used to size the camera when this imposter
    /// is baked as an ingredient.
    /// Defaults to 0 for specs written before this field existed.
    #[serde(default)]
    pub overhang: f32,
}

#[derive(Debug, Serialize, Deserialize, Default, Clone)]
pub struct BakedScene {
    #[serde(serialize_with = "imposter_serialize")]
    #[serde(deserialize_with = "imposter_deserialize")]
    pub imposters: HashMap<IVec2, ImposterSpec>,
    pub crc: u32,
}

fn imposter_serialize<S>(val: &HashMap<IVec2, ImposterSpec>, s: S) -> Result<S::Ok, S::Error>
where
    S: Serializer,
{
    let string_map: HashMap<_, _, FixedHasher> = HashMap::from_iter(
        val.iter()
            .map(|(key, val)| (format!("{},{}", key.x, key.y), val)),
    );
    s.collect_map(string_map)
}

fn imposter_deserialize<'de, D>(d: D) -> Result<HashMap<IVec2, ImposterSpec>, D::Error>
where
    D: Deserializer<'de>,
{
    let string_map = HashMap::<String, ImposterSpec>::deserialize(d)?;
    string_map
        .into_iter()
        .map(|(key, value)| match IVec2Arg::from_str(&key) {
            Ok(parcel) => Ok((parcel.0, value)),
            Err(e) => Err(<D::Error as serde::de::Error>::custom(format!(
                "parcel key {key:?}: {e}"
            ))),
        })
        .collect()
}

impl BakedScene {}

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

pub(crate) fn zip_path(
    cache_path: Option<&Path>,
    id: &str,
    parcel: IVec2,
    level: usize,
    crc: Option<u32>,
) -> PathBuf {
    let mut path = file_root(cache_path, false, id, level);
    path.push(format!("{},{}.{}.zip", parcel.x, parcel.y, crc.unwrap()));
    path
}

pub(crate) fn write_imposter(
    cache_path: Option<&Path>,
    id: &str,
    parcel: IVec2,
    level: usize,
    baked_scene: &BakedScene,
) {
    let path = spec_path(cache_path, id, parcel, level);
    let _ = std::fs::create_dir_all(path.parent().unwrap());
    #[cfg(not(target_arch = "wasm32"))]
    let write = |spec: Vec<u8>| bevy::tasks::block_on(ipfs::publish_cache_file(&path, &spec));
    // refused: nothing is baked in the browser
    #[cfg(target_arch = "wasm32")]
    let write = |spec: Vec<u8>| std::fs::write(&path, spec);
    if let Err(e) = serde_json::to_vec(baked_scene)
        .map_err(Into::into)
        .and_then(write)
    {
        warn!("failed to write imposter spec: {e}");
    }
}

pub async fn load_imposter(
    ipfs: Arc<IpfsIo>,
    id: String,
    parcel: IVec2,
    level: usize,
    required_crc: Option<u32>,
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
/// beneath it (`/imposters/realms/{realm}/{level}/{x},{y}.{crc}.zip`) is fixed, so a custom
/// store serves every realm exactly like the default one does. Startup only.
pub fn set_source(url: &str) {
    let _ = IMPOSTER_URL_BASE.set(url.trim_end_matches('/').to_owned());
}

fn remote_zip_url(base: &str, id: &str, parcel: IVec2, level: usize, crc: Option<u32>) -> String {
    let zip_file = zip_path(None, id, parcel, level, crc)
        .to_string_lossy()
        .into_owned()
        .replace("\\", "/")
        // double url encode
        .replace("%", "%25");
    format!("{base}/{zip_file}")
}

pub async fn load_imposter_remote(
    ipfs: &IpfsIo,
    id: &str,
    parcel: IVec2,
    level: usize,
    crc: Option<u32>,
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
            let name = file
                .enclosed_name()
                .ok_or(anyhow::anyhow!("bad filename in zip?"))?;
            let mut data = Vec::default();
            file.read_to_end(&mut data)?;
            (root.join(name), data)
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
    required_crc: Option<u32>,
) -> Option<BakedScene> {
    let path = spec_path(ipfs.cache_path(), id, parcel, level);
    if let Ok(mut file) = platform_fs::File::open(&path).await {
        let mut buf = Vec::default();
        if file.read_to_end(&mut buf).await.is_ok() {
            match serde_json::from_slice::<BakedScene>(&buf) {
                Ok(baked_scene) => {
                    if required_crc.is_none_or(|crc| crc == baked_scene.crc) {
                        return Some(baked_scene);
                    } else {
                        debug!(
                            "mismatched hash for {path:?} (expected {}, found {})",
                            required_crc.unwrap(),
                            baked_scene.crc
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
    fn default_base_builds_the_store_url() {
        assert_eq!(
            remote_zip_url(
                DEFAULT_IMPOSTER_URL_BASE,
                "https://realm-provider.decentraland.org/main",
                IVec2::new(-29, 55),
                3,
                Some(12345)
            ),
            "https://bevy-imposters.dclregenesislabs.xyz/imposters/realms/https%253A%252F%252Frealm-provider.decentraland.org%252Fmain/3/-29,55.12345.zip"
        );
    }

    #[test]
    fn custom_base_keeps_the_realm_keyed_path() {
        assert_eq!(
            remote_zip_url(
                "https://imposters.example.test",
                "https://my-realm.example.test",
                IVec2::new(1, -2),
                0,
                Some(7)
            ),
            "https://imposters.example.test/imposters/realms/https%253A%252F%252Fmy-realm.example.test/0/1,-2.7.zip"
        );
    }

    const TILE: IVec2 = IVec2::new(4, 6);
    const OLD: &[u8] = &[1; 65536];
    const NEW: &[u8] = &[2; 65536];

    /// A baked scene whose spec takes well over 8 KiB.
    fn baked_scene(crc: u32) -> BakedScene {
        let spec = ImposterSpec {
            scale: 1.0,
            region_min: Vec3::ZERO,
            region_max: Vec3::ONE,
            overhang: 0.0,
        };
        BakedScene {
            imposters: (0..256).map(|x| (IVec2::new(x, 0), spec)).collect(),
            crc,
        }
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
        fn crc(&self) -> Option<u32> {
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
        write_imposter(Some(&tile.cache), "realm", TILE, 1, &baked_scene(2));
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
            write_imposter(Some(cache.as_ref()), "realm", TILE, 1, &baked_scene(2));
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
        write_imposter(Some(&tile.cache), "realm", TILE, 1, &baked_scene(2));
        drop(holder);
        assert_eq!(tile.crc(), Some(1));
        let (texture, floor, spec) = (tile.texture.clone(), tile.floor.clone(), tile.spec.clone());
        tile.assert_holds_only(&[&texture, &floor, &spec]);
    }
}
