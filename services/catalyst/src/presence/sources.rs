//! What one archive pass reads: the population view, once.
//!
//! Peers, scene occupancy and world membership all come from one retained
//! [`Population`] state, so a pass never mixes two moments of the view even
//! while the content lookup for the hot scenes awaits. Islands come from the
//! snapshot the same statistics reader holds, read right after the view. The reader
//! updates the view first, so the islands can be one update older than the view.
use std::sync::Arc;

use async_trait::async_trait;

use super::model::{HotScene, Island, Peer};
use crate::comms::population::{Population, Realm, State, classify};
use crate::comms::stats;

/// The busiest scenes one pass keeps, as the `/hot-scenes` route does.
const HOT_SCENE_LIMIT: usize = 100;

/// One pass's reading of the view.
#[derive(Debug, Clone, Default)]
pub struct Observation {
    /// The Genesis realm name the view classifies by: the label of the
    /// snapshot's `scene_occupancy.realm`, so label and classification cannot differ.
    pub realm: String,
    /// The Genesis members, with their parcel and last position.
    pub peers: Vec<Peer>,
    pub islands: Vec<Island>,
    /// The busiest scenes: Genesis parcels grouped by the scene deployed on them.
    pub hot_scenes: Vec<HotScene>,
    /// `(base-parcel pointer, scene name, wallets)` per hot scene: the wallets
    /// standing on any parcel of the scene.
    pub occupancy: Vec<(String, Option<String>, Vec<String>)>,
    /// `(world, wallets)` per World with at least one member.
    pub worlds: Vec<(String, Vec<String>)>,
}

#[async_trait]
pub trait Sources: Send + Sync {
    /// One consistent reading, or `None` while the view is
    /// [`State::Unavailable`]: nothing is known then, and the pass records
    /// nothing rather than a quiet realm.
    async fn observe(&self) -> anyhow::Result<Option<Observation>>;
}

/// [`Sources`] over the in-process statistics reader and its population view.
pub struct ModuleSources {
    pub statistics: Arc<stats::Reader>,
    pub content: Arc<dyn stats::content::Source>,
    pub content_url: String,
}

impl ModuleSources {
    pub fn new(
        statistics: Arc<stats::Reader>,
        content: Arc<dyn stats::content::Source>,
        content_url: String,
    ) -> Arc<Self> {
        Arc::new(Self {
            statistics,
            content,
            content_url,
        })
    }
}

#[async_trait]
impl Sources for ModuleSources {
    async fn observe(&self) -> anyhow::Result<Option<Observation>> {
        observe(&self.statistics, self.content.as_ref(), &self.content_url).await
    }
}

/// Acquire the view and the island snapshot once, before content I/O; every
/// projection uses these same retained states.
pub async fn observe(
    reader: &stats::Reader,
    content: &dyn stats::content::Source,
    url: &str,
) -> anyhow::Result<Option<Observation>> {
    let population = reader.population().read();
    if population.state() == State::Unavailable {
        return Ok(None);
    }
    let snapshot = reader.snapshot();
    let mut tiles: Vec<(String, usize)> = population
        .parcel_counts(&Realm::Genesis)
        .into_iter()
        .map(|((x, y), count)| (format!("{x},{y}"), count))
        .collect();
    tiles.sort_unstable();
    let documents = stats::content::tile_documents(content, &tiles)
        .await
        .map_err(|_| anyhow::anyhow!("archive active content query failed"))?;
    let projected = stats::content::project_scenes(&documents, &tiles, url)
        .map_err(|_| anyhow::anyhow!("archive hot scene projection failed"))?;
    // The scene's users are the wallets on its distinct parcels: a parcel a
    // malformed scene lists twice holds its users once. (The projection's own
    // total, which the `/hot-scenes` route serves, counts a repeated parcel twice,
    // so the archive ranks and cuts on this count, not on that one.)
    let mut ranked: Vec<_> = projected
        .into_iter()
        .map(|scene| {
            let parcels: Vec<(i32, i32)> = scene
                .parcels
                .iter()
                .filter_map(|parcel| Some((integer(*parcel.first()?)?, integer(*parcel.get(1)?)?)))
                .collect();
            let wallets = population.wallets_in(&Realm::Genesis, &parcels);
            (scene, wallets)
        })
        .collect();
    ranked.sort_by_key(|(_, wallets)| std::cmp::Reverse(wallets.len()));
    ranked.truncate(HOT_SCENE_LIMIT);
    let mut hot_scenes = Vec::with_capacity(ranked.len());
    let mut occupancy = Vec::with_capacity(ranked.len());
    for (scene, wallets) in ranked {
        let users_in_scene = wallets.len();
        let hot_scene = HotScene {
            scene_id: scene
                .id
                .and_then(crate::content::OrderedJson::as_str)
                .ok_or_else(|| anyhow::anyhow!("archive scene id is not a string"))?
                .to_owned(),
            name: scene
                .name
                .and_then(crate::content::OrderedJson::as_str)
                .map(str::to_owned),
            base_x: scene.base_coords.first().copied().and_then(integer),
            base_y: scene.base_coords.get(1).copied().and_then(integer),
            users_count: Some(i32::try_from(users_in_scene)?),
            parcel_count: i32::try_from(scene.parcels.len())?,
            creator: scene
                .creator
                .and_then(crate::content::OrderedJson::as_str)
                .map(str::to_owned),
            description: scene
                .description
                .and_then(crate::content::OrderedJson::as_str)
                .map(str::to_owned),
        };
        if let Some(pointer) = super::model::hot_scene_pointer(&hot_scene) {
            occupancy.push((pointer, hot_scene.name.clone(), wallets));
        }
        hot_scenes.push(hot_scene);
    }
    let listed = stats::render::genesis_peers(population.members(), population.genesis_realm());
    let roster = stats::render::Roster {
        islands: stats::render::islands_of_listed(&snapshot.islands, &listed),
        peers: listed,
    };
    Ok(Some(Observation {
        realm: population.genesis_realm().to_string(),
        peers: peers(&population),
        // The islands that hold a placed Genesis member, the rule `/islands` applies. The
        // roster is read from the same population state as `peers` and only the topology
        // from the snapshot; `/islands` reads both from one retained snapshot, so the two can
        // differ briefly around an update.
        islands: stats::render::public_islands(&roster)
            .into_iter()
            .map(|island| {
                Ok(Island {
                    island_id: island.id,
                    peer_count: i32::try_from(island.peers.len())?,
                    max_peers: Some(i32::try_from(island.max_peers)?),
                    center_x: island.center[0].is_finite().then_some(island.center[0]),
                    center_y: island.center[1].is_finite().then_some(island.center[1]),
                    center_z: island.center[2].is_finite().then_some(island.center[2]),
                    radius: island.radius.is_finite().then_some(island.radius),
                })
            })
            .collect::<anyhow::Result<Vec<_>>>()?,
        hot_scenes,
        occupancy,
        worlds: worlds(&population),
    }))
}

#[allow(
    clippy::cast_possible_truncation,
    reason = "range-checked against i32 just before the cast"
)]
fn integer(value: f64) -> Option<i32> {
    (value.is_finite() && value >= f64::from(i32::MIN) && value <= f64::from(i32::MAX))
        .then_some(value as i32)
}

/// The members standing in the Genesis realm, by wallet.
fn peers(population: &Population) -> Vec<Peer> {
    let genesis = population.genesis_realm();
    let mut peers: Vec<Peer> = population
        .members()
        .filter(|member| {
            member.realm.as_deref().and_then(|r| classify(r, genesis)) == Some(Realm::Genesis)
        })
        .map(|member| Peer {
            address: member.wallet.to_string(),
            parcel_x: member.parcel.map(|p| p.0),
            parcel_y: member.parcel.map(|p| p.1),
            position_x: member.position[0].is_finite().then_some(member.position[0]),
            position_y: member.position[1].is_finite().then_some(member.position[1]),
            position_z: member.position[2].is_finite().then_some(member.position[2]),
            last_ping: Some(member.updated_ms),
        })
        .collect();
    peers.sort_unstable_by(|a, b| a.address.cmp(&b.address));
    peers
}

/// The members of each World, by World name then wallet.
fn worlds(population: &Population) -> Vec<(String, Vec<String>)> {
    let genesis = population.genesis_realm();
    let mut by_world: std::collections::BTreeMap<String, Vec<String>> = Default::default();
    for member in population.members() {
        if let Some(Realm::World(name)) = member.realm.as_deref().and_then(|r| classify(r, genesis))
        {
            by_world
                .entry(name)
                .or_default()
                .push(member.wallet.to_string());
        }
    }
    by_world
        .into_iter()
        .map(|(name, mut wallets)| {
            wallets.sort_unstable();
            (name, wallets)
        })
        .collect()
}
