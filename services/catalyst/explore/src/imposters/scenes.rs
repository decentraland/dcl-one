//! Which scenes a listed realm has, so a missed archive queues a bake only
//! when its key is the one those scenes give its tile. The renderer finds
//! the same thing out, but only once it runs: a key nobody can derive from
//! the realm (made up, or of scenes since replaced) must not cost a render
//! nor keep the tile from its real key.
//!
//! A realm's scenes are read as the Explorer reads them
//! (`scene_runner::initialize_scene`):
//! - a realm that lists scenes in its about document (`scenesUrn`, a World)
//!   has those, or the ones of its `GET /scenes` when that counts another
//!   number (a World's about names only its newest), each on the parcels of
//!   its own scene.json;
//! - else its content server lists every active scene at once
//!   (`GET /entities/active/scenes`);
//! - else, from a content server without that route, the scenes on a tile's
//!   parcels are asked for (`POST /entities/active`), inside the realm's map.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use dcl_imposter_tiles::{parent_key, scene_key};
use futures::{StreamExt as _, TryStreamExt as _};
use reqwest::{StatusCode, header};
use serde::Deserialize;

use super::key::{ImposterKey, TileKey};

/// How long a realm's scenes are taken as read.
const MAX_AGE: Duration = Duration::from_secs(60);
/// A key the scenes don't give is checked against scenes at most this old: a
/// scene deployed since gives a tile a new key.
const MISMATCH_AGE: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
/// The largest document read from a realm or its content server.
const BODY_CAP: usize = 32 << 20;
/// Pointers asked for at once; content servers refuse more than about 1,000.
const POINTERS_PER_REQUEST: usize = 500;
const REQUESTS_IN_FLIGHT: usize = 4;
/// Scenes of one World read at most.
const MAX_LISTED_SCENES: usize = 2_000;
/// Tiles of a realm read by parcel whose keys are held.
const MAX_TILES_HELD: usize = 1_024;

type Parcel = (i32, i32);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct About {
    content: Option<Content>,
    configurations: Option<Configurations>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Content {
    public_url: String,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Configurations {
    scenes_urn: Option<Vec<String>>,
    city_loader_content_server: Option<String>,
    map: Option<Map>,
}

#[derive(Deserialize)]
struct Map {
    sizes: Vec<Region>,
}

#[derive(Deserialize)]
struct Region {
    left: i32,
    right: i32,
    top: i32,
    bottom: i32,
}

/// An entry of `GET /entities/active/scenes`.
#[derive(Deserialize)]
struct ActiveScene {
    id: String,
    pointers: Vec<String>,
}

/// `GET /scenes` of a World.
#[derive(Deserialize)]
struct WorldScenes {
    scenes: Vec<WorldScene>,
    total: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorldScene {
    entity_id: String,
}

/// An entry of `POST /entities/active`, and an entity's own file, which does
/// not carry its id. The Explorer reads none without `pointers` and `content`.
#[derive(Deserialize)]
struct Entity {
    id: Option<String>,
    #[serde(rename = "pointers")]
    _pointers: Vec<String>,
    #[serde(rename = "content")]
    _content: Vec<ContentFile>,
    metadata: Option<serde_json::Value>,
}

#[derive(Deserialize)]
struct ContentFile {
    #[serde(rename = "file")]
    _file: String,
    #[serde(rename = "hash")]
    _hash: String,
}

/// What the Explorer requires of a scene.json (`common::structs::SceneMeta`).
#[derive(Deserialize)]
struct SceneMeta {
    #[serde(rename = "main")]
    _main: String,
    scene: SceneParcels,
    // Even optional fields can make the Explorer reject the whole scene.
    // Keep the typed ones in sync with SceneMeta, leaving raw JSON fields alone.
    #[serde(rename = "owner")]
    _owner: Option<String>,
    #[serde(rename = "display")]
    _display: Option<SceneDisplay>,
    #[serde(rename = "runtimeVersion")]
    _runtime_version: Option<String>,
    #[serde(rename = "spawnPoints")]
    _spawn_points: Option<Vec<SpawnPoint>>,
    #[serde(rename = "skyboxConfig")]
    _skybox_config: Option<SkyboxConfig>,
    #[serde(rename = "authoritativeMultiplayer")]
    _authoritative_multiplayer: Option<bool>,
}

#[derive(Deserialize)]
struct SceneDisplay {
    #[serde(rename = "title")]
    _title: Option<String>,
}

#[derive(Deserialize)]
struct SpawnPoint {
    #[serde(rename = "name")]
    _name: Option<String>,
    #[serde(default, rename = "default")]
    _default: bool,
    #[serde(rename = "position")]
    _position: SpawnPosition,
}

// All three axes are required, but the Explorer lets each have any JSON value.
#[derive(Deserialize)]
struct SpawnPosition {
    #[serde(rename = "x")]
    _x: serde::de::IgnoredAny,
    #[serde(rename = "y")]
    _y: serde::de::IgnoredAny,
    #[serde(rename = "z")]
    _z: serde::de::IgnoredAny,
}

#[derive(Deserialize)]
struct SkyboxConfig {
    #[serde(rename = "fixedTime")]
    _fixed_time: Option<f32>,
}

#[derive(Deserialize)]
struct SceneParcels {
    #[serde(rename = "base")]
    _base: String,
    parcels: Vec<String>,
}

impl Entity {
    /// The parcels its scene.json names; none when it has no readable one,
    /// which the Explorer places nowhere either.
    fn parcels(&self) -> Vec<Parcel> {
        self.metadata
            .as_ref()
            .and_then(|metadata| SceneMeta::deserialize(metadata).ok())
            .into_iter()
            .flat_map(|meta| meta.scene.parcels)
            .filter_map(|parcel| parse_parcel(&parcel))
            .collect()
    }
}

/// A realm's scenes, as far as they are read.
enum Scenes {
    /// All of them: the key of each parcel with a scene. `listing` is what
    /// the content server's list is asked for again with.
    All {
        keys: HashMap<Parcel, u128>,
        listing: Option<(String, header::HeaderValue)>,
    },
    /// None yet: each tile's are asked of `server`. `tiles` are those read.
    ByTile {
        server: String,
        map: Option<(Parcel, Parcel)>,
        tiles: HashMap<TileKey, u128>,
    },
}

#[derive(Default)]
struct Cache {
    held: Option<Held>,
    failed_at: Option<Instant>,
}

struct Held {
    read_at: Instant,
    scenes: Scenes,
}

/// The scenes of the realms whose misses may queue a bake, by the address
/// the bake loads: at most one entry for each address of the realm table.
pub(crate) struct RealmScenes {
    http: reqwest::Client,
    realms: parking_lot::Mutex<HashMap<String, Arc<tokio::sync::Mutex<Cache>>>>,
    /// [`MISMATCH_AGE`]; tests shorten it.
    mismatch_age: Duration,
    #[cfg(test)]
    pub(super) any_key: std::sync::atomic::AtomicBool,
}

impl RealmScenes {
    pub(crate) fn new() -> Self {
        Self {
            http: dcl_http::http_client(
                "imposters-scenes",
                &dcl_http::HttpClientCfg::default()
                    .with_total_timeout(REQUEST_TIMEOUT)
                    .following_redirects(10),
            ),
            realms: Default::default(),
            mismatch_age: MISMATCH_AGE,
            #[cfg(test)]
            any_key: Default::default(),
        }
    }

    /// One that takes every key as the realm's until `any_key` is cleared, for
    /// tests of what follows the check.
    #[cfg(test)]
    pub(super) fn taking_any_key() -> Self {
        Self {
            any_key: true.into(),
            ..Self::new()
        }
    }

    /// Whether the scenes of the realm at `address` give `archive`'s tile its
    /// key now. One caller reads a realm at a time, the others wait for it.
    pub(crate) async fn give(&self, address: &str, archive: &ImposterKey) -> Result<bool> {
        #[cfg(test)]
        if self.any_key.load(std::sync::atomic::Ordering::Relaxed) {
            return Ok(true);
        }
        let slot = self
            .realms
            .lock()
            .entry(address.to_string())
            .or_default()
            .clone();
        let mut cache = slot.lock().await;
        if cache
            .failed_at
            .is_some_and(|at| at.elapsed() < MISMATCH_AGE)
        {
            return Ok(false);
        }
        // A refresh can span many requests. Bound the whole read, then
        // suppress repeated attempts during a short outage.
        let result = tokio::time::timeout(MAX_AGE, self.check(address, archive, &mut cache.held))
            .await
            .context("realm scene refresh timed out")
            .and_then(|result| result);
        cache.failed_at = result.is_err().then(Instant::now);
        result
    }

    async fn check(
        &self,
        address: &str,
        archive: &ImposterKey,
        held: &mut Option<Held>,
    ) -> Result<bool> {
        for max_age in [MAX_AGE, self.mismatch_age] {
            if held
                .as_ref()
                .is_none_or(|held| held.read_at.elapsed() >= max_age)
            {
                let scenes = self.read(address, held.take()).await?;
                *held = Some(Held {
                    read_at: Instant::now(),
                    scenes,
                });
            }
            if let Some(held) = held.as_mut()
                && self.key_of(&mut held.scenes, archive.tile).await? == archive.key
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    async fn key_of(&self, scenes: &mut Scenes, tile: TileKey) -> Result<u128> {
        match scenes {
            Scenes::All { keys, .. } => Ok(tile_key(keys, tile)),
            Scenes::ByTile { server, map, tiles } => {
                if let Some(key) = tiles.get(&tile) {
                    return Ok(*key);
                }
                let key = tile_key(&self.scenes_on(server, *map, tile).await?, tile);
                if tiles.len() >= MAX_TILES_HELD {
                    tiles.clear();
                }
                tiles.insert(tile, key);
                Ok(key)
            }
        }
    }

    /// The scenes of the realm at `address`; `held` is what was read before.
    async fn read(&self, address: &str, held: Option<Held>) -> Result<Scenes> {
        let about: About = self.json(self.http.get(format!("{address}/about"))).await?;
        let config = about.configurations.unwrap_or_default();
        let content = about
            .content
            .map(|content| content.public_url.trim_end_matches('/').to_string());
        if let Some(urns) = config.scenes_urn.filter(|urns| !urns.is_empty()) {
            let urns = self.world_scenes(address, urns).await?;
            return self.listed(&urns, content.as_deref()).await;
        }
        let server = config
            .city_loader_content_server
            .or(content)
            .context("the realm names no content server")?;
        if let Some(all) = self.active_scenes(&server, held).await? {
            return Ok(all);
        }
        let map = config.map.and_then(|map| {
            let sizes = map.sizes.iter();
            let min = (
                sizes.clone().map(|size| size.left).min()?,
                sizes.clone().map(|size| size.bottom).min()?,
            );
            let max = (
                sizes.clone().map(|size| size.right).max()?,
                sizes.map(|size| size.top).max()?,
            );
            Some((min, max))
        });
        Ok(Scenes::ByTile {
            server,
            map,
            tiles: HashMap::new(),
        })
    }

    /// Every active scene of `server`, or `None` when it does not list them:
    /// it has no such route, or answers an empty list, which the Explorer
    /// takes as none too.
    async fn active_scenes(&self, server: &str, held: Option<Held>) -> Result<Option<Scenes>> {
        let url = format!("{server}/entities/active/scenes");
        let mut request = self.http.get(&url);
        let held = held.and_then(|held| match held.scenes {
            Scenes::All {
                keys,
                listing: Some((of, etag)),
            } if of == url => Some((keys, etag)),
            _ => None,
        });
        if let Some((_, etag)) = &held {
            request = request.header(header::IF_NONE_MATCH, etag);
        }
        let response = request
            .send()
            .await
            .with_context(|| format!("asking {url}"))?;
        if let Some((keys, etag)) = held
            && response.status() == StatusCode::NOT_MODIFIED
        {
            return Ok(Some(Scenes::All {
                keys,
                listing: Some((url, etag)),
            }));
        }
        if matches!(
            response.status(),
            StatusCode::NOT_FOUND
                | StatusCode::METHOD_NOT_ALLOWED
                | StatusCode::SERVICE_UNAVAILABLE
        ) {
            return Ok(None);
        }
        let response = response
            .error_for_status()
            .with_context(|| format!("asking {url}"))?;
        let etag = response.headers().get(header::ETAG).cloned();
        let body = crate::http::read_body_capped(response, BODY_CAP)
            .await
            .with_context(|| format!("reading {url}"))?;
        let scenes: Vec<ActiveScene> =
            serde_json::from_slice(&body).with_context(|| format!("parsing {url}"))?;
        if scenes.is_empty() {
            return Ok(None);
        }
        let mut keys = HashMap::new();
        for scene in &scenes {
            let key = scene_key(&scene.id);
            keys.extend(
                scene
                    .pointers
                    .iter()
                    .filter_map(|pointer| Some((parse_parcel(pointer)?, key))),
            );
        }
        Ok(Some(Scenes::All {
            keys,
            listing: etag.map(|etag| (url, etag)),
        }))
    }

    /// The scenes of the World at `address`, whose about document lists
    /// `urns`: the Explorer's `update_scene_urns`. Those of its `GET /scenes`,
    /// on the first urn's server, when that counts another number; else, and
    /// from a World without that route, `urns`.
    async fn world_scenes(&self, address: &str, urns: Vec<String>) -> Result<Vec<String>> {
        let request = self.http.get(format!("{address}/scenes"));
        let found = match self.json::<WorldScenes>(request).await {
            Ok(found) => found,
            Err(e) if refused(&e) => {
                tracing::debug!(%address, error = %format!("{e:#}"), "no scene list, its about document's is used");
                return Ok(urns);
            }
            Err(e) => return Err(e),
        };
        if found.total == 0 || found.total == urns.len() {
            return Ok(urns);
        }
        let Some((_, base)) = urns.first().and_then(|urn| parse_scene_urn(urn)) else {
            return Ok(urns);
        };
        let query = base.map_or_else(String::new, |base| format!("?=&baseUrl={base}"));
        Ok(found
            .scenes
            .iter()
            .map(|scene| format!("urn:decentraland:entity:{}{query}", scene.entity_id))
            .collect())
    }

    /// The scenes `urns` name, each read from where its urn says, or from the
    /// realm's content server. One that names no entity, or whose entity is
    /// refused or can't be parsed, is none of the realm's, as for the
    /// Explorer; a server that doesn't answer leaves the realm unread. Of two
    /// on one parcel the later has it.
    async fn listed(&self, urns: &[String], content: Option<&str>) -> Result<Scenes> {
        anyhow::ensure!(
            urns.len() <= MAX_LISTED_SCENES,
            "the realm lists {} scenes",
            urns.len()
        );
        let scenes: Vec<Option<(u128, Vec<Parcel>)>> = futures::stream::iter(urns.to_vec())
            .map(|urn| async move {
                let Some((id, base)) = parse_scene_urn(&urn) else {
                    tracing::debug!(%urn, "listed scene skipped, it names no entity");
                    return Ok(None);
                };
                let base = match (base, content) {
                    (Some(base), _) => base,
                    (None, Some(content)) => format!("{content}/contents/"),
                    (None, None) => anyhow::bail!("{urn:?} names no server, nor does the realm"),
                };
                match self
                    .json::<Entity>(self.http.get(format!("{base}{id}")))
                    .await
                {
                    Ok(entity) => anyhow::Ok(Some((scene_key(&id), entity.parcels()))),
                    Err(e) if refused(&e) => {
                        tracing::debug!(%urn, error = %format!("{e:#}"), "listed scene skipped");
                        Ok(None)
                    }
                    Err(e) => Err(e),
                }
            })
            .buffered(REQUESTS_IN_FLIGHT)
            .try_collect()
            .await?;
        Ok(Scenes::All {
            keys: scenes
                .into_iter()
                .flatten()
                .flat_map(|(key, parcels)| parcels.into_iter().map(move |parcel| (parcel, key)))
                .collect(),
            listing: None,
        })
    }

    /// The keys of the scenes on `tile`'s parcels inside `map`, asked of
    /// `server`.
    async fn scenes_on(
        &self,
        server: &str,
        map: Option<(Parcel, Parcel)>,
        tile: TileKey,
    ) -> Result<HashMap<Parcel, u128>> {
        let Some((min, max)) = map else {
            return Ok(HashMap::new());
        };
        let last = (1 << tile.level) - 1;
        let pointers: Vec<String> = (tile.x.max(min.0)..=(tile.x + last).min(max.0))
            .flat_map(|x| {
                (tile.y.max(min.1)..=(tile.y + last).min(max.1)).map(move |y| format!("{x},{y}"))
            })
            .collect();
        let asked: HashSet<Parcel> = pointers.iter().filter_map(|p| parse_parcel(p)).collect();
        let url = format!("{server}/entities/active");
        let requests: Vec<_> = pointers
            .chunks(POINTERS_PER_REQUEST)
            .map(|pointers| {
                let body = serde_json::json!({ "pointers": pointers });
                self.http.post(&url).json(&body)
            })
            .collect();
        let found: Vec<Vec<Entity>> = futures::stream::iter(requests)
            .map(|request| self.json(request))
            .buffer_unordered(REQUESTS_IN_FLIGHT)
            .try_collect()
            .await?;
        Ok(found
            .iter()
            .flatten()
            .filter_map(|entity| Some((scene_key(entity.id.as_deref()?), entity.parcels())))
            .flat_map(|(key, parcels)| parcels.into_iter().map(move |parcel| (parcel, key)))
            .filter(|(parcel, _)| asked.contains(parcel))
            .collect())
    }

    async fn json<T: serde::de::DeserializeOwned>(
        &self,
        request: reqwest::RequestBuilder,
    ) -> Result<T> {
        let response = request.send().await?.error_for_status()?;
        let url = response.url().clone();
        let body = crate::http::read_body_capped(response, BODY_CAP)
            .await
            .with_context(|| format!("reading {url}"))?;
        serde_json::from_slice(&body).with_context(|| format!("parsing {url}"))
    }
}

/// Whether a read failed for good: the server refuses it, or what it answers
/// is not what was asked for. Asking too often or too slowly may pass.
fn refused(error: &anyhow::Error) -> bool {
    error.is::<serde_json::Error>()
        || error
            .downcast_ref::<reqwest::Error>()
            .and_then(reqwest::Error::status)
            .is_some_and(|status| {
                status.is_client_error()
                    && status != StatusCode::REQUEST_TIMEOUT
                    && status != StatusCode::TOO_MANY_REQUESTS
            })
}

/// The key `scenes` (the key of each parcel with one) give `tile`.
fn tile_key(scenes: &HashMap<Parcel, u128>, tile: TileKey) -> u128 {
    if tile.level == 0 {
        return scenes.get(&(tile.x, tile.y)).copied().unwrap_or(0);
    }
    let level = tile.level - 1;
    parent_key(tile.level.into(), tile.x, tile.y, |x, y| {
        Some(tile_key(scenes, TileKey { level, x, y }))
    })
    .unwrap_or(0)
}

fn parse_parcel(pointer: &str) -> Option<Parcel> {
    let (x, y) = pointer.split_once(',')?;
    Some((x.parse().ok()?, y.parse().ok()?))
}

/// The entity id and `baseUrl` of `urn:decentraland:entity:<id>?=&baseUrl=<url>`.
fn parse_scene_urn(urn: &str) -> Option<(String, Option<String>)> {
    let entity = urn.strip_prefix("urn:decentraland:entity:")?;
    let (id, query) = entity.split_once('?').unwrap_or((entity, ""));
    let base = query
        .split('&')
        .find_map(|pair| pair.strip_prefix("baseUrl="))
        .filter(|base| !base.is_empty())
        .map(str::to_string);
    let plain = !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_alphanumeric());
    plain.then(|| (id.to_string(), base))
}

#[cfg(test)]
pub(crate) mod tests;
