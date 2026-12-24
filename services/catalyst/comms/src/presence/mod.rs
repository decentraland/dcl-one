//! Recoverable LiveKit room occupancy. Successful complete reads own membership
//! and source time; verified webhooks only invalidate admission authority.
//! Source bracketing describes an observation interval, not a transactional snapshot.

use crate::shared::routing::get;
use crate::shared::{cors, nul_guard};
use crate::worlds_envelope::ApiError;
use axum::extract::{Path, State};
use axum::{Json, Router};
use chrono::SecondsFormat;
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;
use tokio::time::Instant;
use uuid::Uuid;

mod recovery;
pub use recovery::RecoveryFailure;
#[cfg(test)]
mod population_tests;
#[cfg(test)]
mod recovery_tests;

pub(crate) const PUBLIC_TTL: Duration = Duration::from_secs(90);
pub(crate) const ADMISSION_TTL: Duration = Duration::from_secs(5);
const AUTHORITATIVE_SERVER_IDENTITY: &str = "authoritative-server";

/// The LiveKit World rooms and players [`Presence::comms_stats`] reads.
#[cfg(test)]
#[derive(Debug, Clone, Copy)]
pub struct CommsStats {
    pub rooms: i64,
    pub users: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("world presence observation is unavailable or stale")]
pub struct PresenceUnavailable;

#[derive(Debug, Clone, Hash, PartialEq, Eq)]
pub(crate) enum Scope {
    Lobby(String),
    Scenes(String),
    Room(String),
}
impl Scope {
    fn includes(&self, room: &RecoveredRoom) -> bool {
        match self {
            Self::Lobby(world) => room.is_world && room.realm == *world && room.scene.is_none(),
            Self::Scenes(world) => room.is_world && room.realm == *world && room.scene.is_some(),
            Self::Room(name) => room.name == *name,
        }
    }

    /// Whether a room name could hold participants this scope counts: the
    /// exact room, or a world room or upstream-format room name that names the
    /// scope's world. Any other room, refused or canonical, cannot hold them,
    /// since every room this node admits to a world is canonical.
    fn may_hold(&self, room: &str) -> bool {
        let world = match self {
            Self::Room(name) => return room == name,
            Self::Lobby(world) | Self::Scenes(world) => world.as_str(),
        };
        if let Some((owner, _)) = crate::rooms::decode_world_scene_room(room) {
            return owner.key() == world;
        }
        let room = room.to_lowercase();
        [
            crate::rooms::LEGACY_WORLD_SCENE_ROOM_PREFIX,
            crate::rooms::WORLD_ROOM_PREFIX,
            "scene-",
        ]
        .iter()
        .any(|prefix| {
            room.strip_prefix(prefix).is_some_and(|rest| {
                rest.strip_prefix(world)
                    .is_some_and(|tail| tail.is_empty() || tail.starts_with('-'))
            })
        })
    }
}

/// Complete reads and exact-room checks keep the global fence. Each World
/// checks one bucket, so a collision can only force an extra refresh. No
/// event name is retained, even if the room never appears in an inventory.
#[derive(Clone)]
struct UnseenRooms {
    all: u64,
    worlds: [u64; 256],
}

impl Default for UnseenRooms {
    fn default() -> Self {
        Self {
            all: 0,
            worlds: [0; 256],
        }
    }
}

impl UnseenRooms {
    fn bucket(world: &str) -> usize {
        use std::hash::{DefaultHasher, Hash, Hasher};
        let mut hasher = DefaultHasher::new();
        world.hash(&mut hasher);
        usize::from(hasher.finish().to_le_bytes()[0])
    }

    fn generation(&self, scope: Option<&Scope>) -> u64 {
        match scope {
            Some(Scope::Lobby(world) | Scope::Scenes(world)) => self.worlds[Self::bucket(world)],
            Some(Scope::Room(_)) | None => self.all,
        }
    }

    fn invalidate(&mut self, room: &str) {
        self.all = self.all.wrapping_add(1);
        let bucket = if let Some((world, _)) = crate::rooms::decode_world_scene_room(room) {
            Some(Self::bucket(world.key()))
        } else if let Some(raw) = room.strip_prefix(crate::rooms::WORLD_ROOM_PREFIX)
            // A hyphen can separate a legacy World and scene ID, even when
            // the whole suffix is also a valid lobby name.
            && !raw.contains('-')
            && let Ok(world) = crate::world_identity::WorldName::parse(raw)
            && raw == world.key()
        {
            Some(Self::bucket(raw))
        } else {
            None
        };
        if let Some(index) = bucket {
            self.worlds[index] = self.worlds[index].wrapping_add(1);
        } else {
            // Legacy and undecodable names may match more than one World.
            for generation in &mut self.worlds {
                *generation = generation.wrapping_add(1);
            }
        }
    }
}

#[derive(Clone)]
struct Observation {
    utc: chrono::DateTime<chrono::Utc>,
    mono: Instant,
}
impl Observation {
    fn now() -> Self {
        Self {
            utc: chrono::Utc::now(),
            mono: Instant::now(),
        }
    }
    fn fresh(&self, ttl: Duration) -> bool {
        self.mono.elapsed() < ttl
    }
}

#[derive(Clone)]
struct RecoveredRoom {
    name: String,
    sid: String,
    realm: String,
    is_world: bool,
    legacy: bool,
    scene: Option<String>,
    participants: Vec<crate::shared::livekit::OccupancyParticipant>,
    observed: Observation,
    generation: u64,
}
impl RecoveredRoom {
    fn decoded_bytes(&self) -> usize {
        self.name.len()
            + self.sid.len()
            + self.realm.len()
            + self.scene.as_ref().map_or(0, String::len)
            + self
                .participants
                .iter()
                .map(|p| p.identity.len() + p.sid.len() + p.world_admission_grant.map_or(0, |_| 16))
                .sum::<usize>()
    }

    fn count(&self) -> i64 {
        crate::casts::len_i64(
            self.participants
                .iter()
                .filter(|p| counts_as_player(&p.identity))
                .count(),
        )
    }
}
#[derive(Clone, Default)]
struct Complete {
    rooms: Vec<RecoveredRoom>,
    /// Start of room enumeration used to date admission evidence.
    started: Option<Instant>,
    /// Relevant rooms left out because this node refuses their names.
    refused: Vec<String>,
    observed: Option<Observation>,
    unseen: UnseenRooms,
}
impl Complete {
    fn uncertain_for(&self, scope: &Scope) -> bool {
        self.refused.iter().any(|room| scope.may_hold(room))
            || self
                .rooms
                .iter()
                .any(|room| room.legacy && scope.may_hold(&room.name))
    }
}
/// Both kinds of observation borrow identities from the immutable complete view.
pub(crate) struct AdmissionRoster {
    pub(crate) count: i64,
    view: Arc<Complete>,
    members: AdmissionMembers,
    started: Instant,
}

enum AdmissionMembers {
    Complete(Scope),
    Scoped(ScopedMembers),
}

#[derive(Default)]
struct ScopedMembers {
    /// Room index in the complete view and the participants still present.
    /// An empty mask includes every player in that room.
    reused: Vec<(usize, Box<[u8]>)>,
    /// Players seen only in the newer scoped read, grouped by room.
    added: Vec<AddedRoom>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct ObservedGrant {
    id: Uuid,
    joined_at_ms: i64,
}

impl ObservedGrant {
    fn from_participant(p: &crate::shared::livekit::OccupancyParticipant) -> Option<Self> {
        Some(Self {
            id: p.world_admission_grant.filter(|_| p.joined_at_ms > 0)?,
            joined_at_ms: p.joined_at_ms,
        })
    }
}

struct AddedRoom {
    name: String,
    players: Vec<(String, Option<ObservedGrant>)>,
}

impl ScopedMembers {
    fn from_rooms(view: &Complete, rooms: Vec<RecoveredRoom>) -> Self {
        let mut members = Self::default();
        if rooms.is_empty() {
            return members;
        }
        let indices: HashMap<_, _> = view
            .rooms
            .iter()
            .enumerate()
            .map(|(index, room)| (room.name.as_str(), index))
            .collect();
        for room in rooms {
            let mut players: HashMap<_, _> = room
                .participants
                .into_iter()
                .filter(|p| counts_as_player(&p.identity))
                .map(|p| {
                    let grant = ObservedGrant::from_participant(&p);
                    (p.identity, grant)
                })
                .collect();
            if let Some(&index) = indices.get(room.name.as_str()) {
                let previous = &view.rooms[index].participants;
                let mut reused = 0;
                let mut mask = vec![0_u8; previous.len().div_ceil(8)];
                for (i, p) in previous.iter().enumerate() {
                    if players.get(&p.identity) == Some(&ObservedGrant::from_participant(p)) {
                        players.remove(&p.identity);
                        mask[i / 8] |= 1 << (i % 8);
                        reused += 1;
                    }
                }
                if reused != 0 {
                    let all = previous
                        .iter()
                        .filter(|p| counts_as_player(&p.identity))
                        .count();
                    members.reused.push((
                        index,
                        if reused == all {
                            Box::default()
                        } else {
                            mask.into_boxed_slice()
                        },
                    ));
                }
            }
            if !players.is_empty() {
                members.added.push(AddedRoom {
                    name: room.name,
                    players: players.into_iter().collect(),
                });
            }
        }
        members
    }

    /// Decoded participant records and bytes held in addition to the complete inventory.
    fn retained(&self) -> (usize, usize) {
        let mut bytes = std::mem::size_of_val(self.reused.as_slice())
            + self
                .reused
                .iter()
                .map(|(_, mask)| mask.len())
                .sum::<usize>();
        let mut records = 0;
        for AddedRoom { name, players } in &self.added {
            records += players.len();
            bytes += name.len()
                + players
                    .iter()
                    .map(|(id, grant)| {
                        id.len() + grant.map_or(0, |_| std::mem::size_of::<ObservedGrant>())
                    })
                    .sum::<usize>();
        }
        (records, bytes)
    }
}

impl AdmissionRoster {
    pub(crate) fn fresh(&self) -> bool {
        self.age() < ADMISSION_TTL
    }

    pub(crate) fn age(&self) -> Duration {
        self.started.elapsed()
    }

    pub(crate) fn occupants(&self) -> impl Iterator<Item = (&str, &str)> {
        self.entries().map(|(room, identity, _)| (room, identity))
    }

    pub(crate) fn redemptions(&self) -> impl Iterator<Item = (&str, &str, Uuid, i64)> {
        self.entries().filter_map(|(room, identity, grant)| {
            grant.map(|g| (room, identity, g.id, g.joined_at_ms))
        })
    }

    fn entries(&self) -> impl Iterator<Item = (&str, &str, Option<ObservedGrant>)> {
        let (scope, reused, added) = match &self.members {
            AdmissionMembers::Complete(scope) => (Some(scope), &[][..], &[][..]),
            AdmissionMembers::Scoped(members) => {
                (None, members.reused.as_slice(), members.added.as_slice())
            }
        };
        let complete_rooms = scope.into_iter().flat_map(|scope| {
            self.view
                .rooms
                .iter()
                .filter(move |room| scope.includes(room))
                .map(|room| (room, &[][..]))
        });
        let shared_rooms = reused
            .iter()
            .map(|(index, mask)| (&self.view.rooms[*index], mask.as_ref()));
        complete_rooms
            .chain(shared_rooms)
            .flat_map(|(room, mask)| {
                room.participants
                    .iter()
                    .enumerate()
                    .filter(move |(index, p)| {
                        (mask.is_empty() || mask[*index / 8] & (1 << (*index % 8)) != 0)
                            && counts_as_player(&p.identity)
                    })
                    .map(move |(_, p)| {
                        (
                            room.name.as_str(),
                            p.identity.as_str(),
                            ObservedGrant::from_participant(p),
                        )
                    })
            })
            .chain(added.iter().flat_map(|AddedRoom { name, players }| {
                players
                    .iter()
                    .map(move |(id, grant)| (name.as_str(), id.as_str(), *grant))
            }))
    }
}

struct AdmissionSample {
    membership_records: usize,
    membership_bytes: usize,
    roster: Arc<AdmissionRoster>,
    unknown_generation: u64,
    generations: HashMap<String, u64>,
}
#[derive(Default)]
struct StateData {
    complete: Arc<Complete>,
    generations: HashMap<String, u64>,
    unseen: UnseenRooms,
    admission: HashMap<Scope, AdmissionSample>,
}

pub struct Presence {
    state: Mutex<StateData>,
    // Three background operations plus one reserved admission operation.
    reads: tokio::sync::Semaphore,
    background: tokio::sync::Semaphore,
    admission_flight: tokio::sync::Semaphore,
    waiters: tokio::sync::Semaphore,
    dirty: tokio::sync::Notify,
    // The population view: the one answer to who is in a World, for the public routes.
    population: std::sync::OnceLock<Arc<crate::population::View>>,
    // Listed rooms the last background read found no node answering for.
    unanswered: Mutex<Vec<crate::shared::livekit::OccupancyRoom>>,
}

impl Default for Presence {
    fn default() -> Self {
        Self {
            state: Mutex::new(StateData::default()),
            reads: tokio::sync::Semaphore::new(4),
            background: tokio::sync::Semaphore::new(3),
            admission_flight: tokio::sync::Semaphore::new(1),
            waiters: tokio::sync::Semaphore::new(64),
            dirty: tokio::sync::Notify::new(),
            population: std::sync::OnceLock::new(),
            unanswered: Mutex::new(Vec::new()),
        }
    }
}

pub(crate) fn counts_as_player(identity: &str) -> bool {
    identity != AUTHORITATIVE_SERVER_IDENTITY
}

impl Presence {
    pub fn new() -> Self {
        Self::default()
    }

    /// Known rooms retain independent generations.
    /// A name that can never classify as relevant (island, voice chat) is never
    /// counted, so its events leave every occupancy read valid.
    pub fn invalidate_room(&self, room: &str) {
        let mut state = self.state.lock();
        if let Some(generation) = state.generations.get_mut(room) {
            *generation = generation.wrapping_add(1);
        } else if crate::rooms::may_classify_relevant(room) {
            state.unseen.invalidate(room);
        } else {
            return;
        }
        drop(state);
        self.dirty.notify_one();
    }

    /// Gives the public World routes (`/live-data`, `/wallet/{w}/connected-world`) and
    /// the `/worlds/status` comms block the population view to read (once). Without one
    /// they answer as unavailable.
    pub fn attach_population(&self, population: Arc<crate::population::View>) -> bool {
        self.population.set(population).is_ok()
    }

    /// The current population, unless the view is missing, `Unavailable`, or holds only
    /// what Pulse published before its first member pass (`as_of() == 0`: no members were
    /// ever taken, so an empty view says nothing about who is online).
    fn population(&self) -> Result<Arc<crate::population::Population>, PresenceUnavailable> {
        let population = self.population.get().ok_or(PresenceUnavailable)?.read();
        if !population.is_known() {
            return Err(PresenceUnavailable);
        }
        Ok(population)
    }

    /// One verified join or leave, from this replica's webhook or another's. The event
    /// invalidates the room's occupancy read; it says nothing about who is online, which
    /// only the population view answers.
    pub fn apply_room_event(&self, event: &crate::protocol::bus::room_events::RoomEvent) {
        use crate::protocol::bus::room_events::RoomEventKind;
        if !matches!(
            RoomEventKind::try_from(event.kind),
            Ok(RoomEventKind::Joined | RoomEventKind::Left)
        ) {
            return;
        }
        self.invalidate_room(&event.room);
    }

    fn complete(&self) -> Arc<Complete> {
        self.state.lock().complete.clone()
    }
    pub fn last_updated(&self) -> String {
        self.complete()
            .observed
            .as_ref()
            .map(|o| o.utc)
            .unwrap_or(chrono::DateTime::UNIX_EPOCH)
            .to_rfc3339_opts(SecondsFormat::Millis, true)
    }
    fn visible(&self) -> Result<Arc<Complete>, PresenceUnavailable> {
        let complete = self.complete();
        if complete
            .observed
            .as_ref()
            .is_some_and(|o| o.fresh(PUBLIC_TTL))
        {
            Ok(complete)
        } else {
            Err(PresenceUnavailable)
        }
    }
    /// The World a wallet is in, from the population view: the wallet is a member (a
    /// live native Pulse session, matched without case) whose realm is a World.
    /// Cast, bots, the authoritative host and voice-only participants are not members.
    pub fn get_peer_world(&self, wallet: &str) -> Result<Option<String>, PresenceUnavailable> {
        Ok(self.population()?.world_of(&wallet.to_lowercase()))
    }
    /// Members per World from the population view, sorted by World name; only Worlds
    /// with a member appear.
    pub fn world_realm_counts(&self) -> Result<Vec<(String, i64)>, PresenceUnavailable> {
        Ok(self
            .population()?
            .world_counts()
            .into_iter()
            .map(|(world, members)| (world, crate::casts::len_i64(members)))
            .collect())
    }
    // Test inspection of the LiveKit room model that admission and the badge sweeper read.
    // No answer counts from it: online counts come from the population view.

    /// LiveKit lobby occupancy per World.
    #[cfg(any(test, feature = "test-support"))]
    pub fn livekit_lobby_counts(&self) -> Vec<(String, i64)> {
        self.visible()
            .map_or_else(|_| Vec::new(), |view| Self::counts_of(&view))
    }
    #[cfg(any(test, feature = "test-support"))]
    fn counts_of(complete: &Complete) -> Vec<(String, i64)> {
        let mut counts = HashMap::new();
        for room in &complete.rooms {
            if room.is_world && room.scene.is_none() && room.count() > 0 {
                *counts.entry(room.realm.clone()).or_insert(0) += room.count();
            }
        }
        let mut out: Vec<_> = counts.into_iter().collect();
        out.sort();
        out
    }
    /// LiveKit World rooms with a player, and their distinct players.
    #[cfg(test)]
    pub fn comms_stats(&self) -> CommsStats {
        let Ok(view) = self.visible() else {
            return CommsStats { rooms: 0, users: 0 };
        };
        let rooms = view.rooms.iter().filter(|r| r.is_world && !r.legacy);
        let mut identities = HashSet::new();
        for room in rooms.clone() {
            for p in &room.participants {
                if counts_as_player(&p.identity) {
                    identities.insert(p.identity.as_str());
                }
            }
        }
        CommsStats {
            rooms: crate::casts::len_i64(rooms.filter(|r| r.count() > 0).count()),
            users: crate::casts::len_i64(identities.len()),
        }
    }
    /// LiveKit lobby occupancy of one World.
    #[cfg(any(test, feature = "test-support"))]
    pub fn livekit_lobby_count(&self, world: &str) -> i64 {
        self.livekit_lobby_counts()
            .into_iter()
            .find(|(w, _)| w == &world.to_lowercase())
            .map_or(0, |(_, n)| n)
    }
    /// The lowercased player identities of the last complete observation in
    /// a world's rooms (`scene` `None`: any of its rooms) or in one Genesis
    /// scene's rooms, with the earliest instant one of those rooms was read:
    /// a wallet that joined a room after that instant may be missing.
    /// `None` when that observation is stale or a room this node refused
    /// could hold them: no answer, never an empty one.
    pub fn room_occupants(
        &self,
        realm: &str,
        scene: Option<&str>,
    ) -> Option<(chrono::DateTime<chrono::Utc>, HashSet<String>)> {
        let view = self.visible().ok()?;
        let realm = realm.to_lowercase();
        if scene.is_none() && view.uncertain_for(&Scope::Lobby(realm.clone())) {
            return None;
        }
        let rooms: Vec<_> = view
            .rooms
            .iter()
            .filter(|r| match scene {
                None => r.is_world && r.realm == realm,
                Some(scene) => !r.is_world && r.realm == realm && r.scene.as_deref() == Some(scene),
            })
            .collect();
        let read_at = rooms
            .iter()
            .map(|r| r.observed.utc)
            .min()
            .or(view.observed.as_ref().map(|o| o.utc))?;
        let wallets = rooms
            .iter()
            .flat_map(|r| &r.participants)
            .filter(|p| counts_as_player(&p.identity))
            .map(|p| p.identity.to_lowercase())
            .collect();
        Some((read_at, wallets))
    }
    /// Positive evidence of a specific session from a fresh, complete
    /// LiveKit roster. Webhook invalidation makes an older roster unusable.
    pub fn session_observed_at(
        &self,
        room: &str,
        participant_sid: &str,
        wallet: &str,
    ) -> Option<chrono::DateTime<chrono::Utc>> {
        let state = self.state.lock();
        let roster = state.complete.rooms.iter().find(|r| r.name == room)?;
        (roster.observed.fresh(PUBLIC_TTL)
            && state.complete.unseen.all == state.unseen.all
            && state.generations.get(room) == Some(&roster.generation)
            && roster
                .participants
                .iter()
                .any(|p| p.sid == participant_sid && p.identity.eq_ignore_ascii_case(wallet)))
        .then_some(roster.observed.utc)
    }

    #[cfg(test)]
    fn admission_count(&self, scope: &Scope) -> Option<i64> {
        self.cached_admission(scope).map(|roster| roster.count)
    }

    pub(crate) fn cached_admission(&self, scope: &Scope) -> Option<Arc<AdmissionRoster>> {
        let state = self.state.lock();
        let generation = state.unseen.generation(Some(scope));
        if let Some(sample) = state.admission.get(scope).filter(|sample| {
            sample.roster.fresh()
                && sample.unknown_generation == generation
                && sample
                    .generations
                    .iter()
                    .all(|(name, generation)| state.generations.get(name) == Some(generation))
        }) {
            return Some(sample.roster.clone());
        }
        let complete = &state.complete;
        let started = complete.started?;
        if complete.unseen.generation(Some(scope)) != generation
            || complete.uncertain_for(scope)
            || started.elapsed() >= ADMISSION_TTL
        {
            return None;
        }
        let selected: Vec<_> = complete
            .rooms
            .iter()
            .filter(|r| scope.includes(r))
            .collect();
        selected
            .iter()
            .all(|r| state.generations.get(&r.name) == Some(&r.generation))
            .then(|| {
                Arc::new(AdmissionRoster {
                    count: selected.iter().map(|room| room.count()).sum(),
                    view: complete.clone(),
                    members: AdmissionMembers::Complete(scope.clone()),
                    started,
                })
            })
    }

    // Compatibility fixtures for cross-crate route tests. Production webhooks
    // cannot call these helpers and never manufacture a successful source time.
    #[cfg(any(test, feature = "test-support"))]
    pub fn complete_empty_fixture(&self) {
        let mut state = self.state.lock();
        state.complete = Arc::new(Complete {
            rooms: vec![],
            started: Some(Instant::now()),
            refused: vec![],
            observed: Some(Observation::now()),
            unseen: state.unseen.clone(),
        });
        state.generations.clear();
        state.admission.clear();
    }

    #[cfg(any(test, feature = "test-support"))]
    pub fn peer_joined(&self, identity: &str, world: &str, room: &str, scene: bool) {
        if !counts_as_player(identity) {
            return;
        }
        let mut state = self.state.lock();
        let view = Arc::make_mut(&mut state.complete);
        let observed = Observation::now();
        let index = match view.rooms.iter().position(|r| r.name == room) {
            Some(index) => index,
            None => {
                view.rooms.push(RecoveredRoom {
                    name: room.into(),
                    sid: format!("fixture:{room}"),
                    realm: world.to_lowercase(),
                    is_world: true,
                    legacy: false,
                    scene: scene.then(|| "fixture-scene".into()),
                    participants: vec![],
                    observed: observed.clone(),
                    generation: 0,
                });
                view.rooms.len() - 1
            }
        };
        let members = &mut view.rooms[index].participants;
        if !members.iter().any(|p| p.identity == identity) {
            members.push(crate::shared::livekit::OccupancyParticipant {
                identity: identity.into(),
                sid: format!("fixture:{identity}"),
                joined_at_ms: 0,
                world_admission_grant: None,
            });
        }
        view.started = Some(observed.mono);
        view.observed = Some(observed);
        state.generations.entry(room.into()).or_insert(0);
    }
    #[cfg(test)]
    pub(crate) fn peer_joined_with_grant(
        &self,
        identity: &str,
        world: &str,
        room: &str,
        scene: bool,
        grant: Uuid,
        joined_at_ms: i64,
    ) {
        self.peer_joined(identity, world, room, scene);
        let mut state = self.state.lock();
        let player = Arc::make_mut(&mut state.complete)
            .rooms
            .iter_mut()
            .find(|r| r.name == room)
            .and_then(|r| r.participants.iter_mut().find(|p| p.identity == identity))
            .expect("the fixture joined the player to the room");
        player.world_admission_grant = Some(grant);
        player.joined_at_ms = joined_at_ms;
    }

    #[cfg(any(test, feature = "test-support"))]
    pub fn peer_left(&self, identity: &str, room: &str, _: bool) {
        let mut state = self.state.lock();
        for r in &mut Arc::make_mut(&mut state.complete).rooms {
            if r.name == room {
                r.participants.retain(|p| p.identity != identity);
            }
        }
    }
}

/// The two routes behind the worlds routes' NUL guard and CORS. `serve`
/// mounts them at the root and under `/worlds-content-server` (where worlds'
/// core routers served them) and wraps each mount in the worlds writes gate
/// (`WORLDS_WRITES_ENABLED`), as those routers were. Worlds' 30 s
/// `request_timeout` layer is not carried over on purpose: both handlers are
/// synchronous reads of the immutable recovered view, so they cannot time out.
pub fn router(presence: Arc<Presence>) -> Router {
    Router::new()
        .route("/wallet/{wallet}/connected-world", get(connected_world))
        .route("/live-data", get(live_data))
        .layer(axum::middleware::from_fn(nul_guard::nul_guard_middleware))
        .layer(axum::middleware::from_fn(cors::cors_middleware))
        .with_state(presence)
}

/// GET /wallet/{wallet}/connected-world
pub async fn connected_world(
    State(presence): State<Arc<Presence>>,
    Path(wallet): Path<String>,
) -> Result<Json<Value>, ApiError> {
    match presence.get_peer_world(&wallet).map_err(unavailable)? {
        Some(world) => Ok(Json(json!({ "wallet": wallet, "world": world }))),
        None => Err(ApiError::not_found(format!(
            "Wallet {wallet} is not connected to any world"
        ))),
    }
}

fn unavailable(_: PresenceUnavailable) -> ApiError {
    ApiError::service_unavailable("World presence is unavailable. Retry shortly.")
}

/// One world's instantaneous occupancy. `worldName` is camelCase on the wire
/// because this endpoint is wire-compatible with Decentraland's
/// worlds-content-server `/live-data`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export, export_to = "worlds/"))]
pub struct WorldOccupancy {
    pub world_name: String,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub users: i64,
}

/// Both fields are required and neither is defaulted: a fabricated
/// `totalUsers: 0` is indistinguishable from an empty world.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export, export_to = "worlds/"))]
pub struct LiveDataPayload {
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub total_users: i64,
    pub per_world: Vec<WorldOccupancy>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export, export_to = "worlds/"))]
pub struct LiveDataResponse {
    pub data: LiveDataPayload,
    /// RFC3339 with millisecond precision, matching the upstream server.
    pub last_updated: String,
}

/// GET /live-data
pub async fn live_data(
    State(presence): State<Arc<Presence>>,
) -> Result<Json<LiveDataResponse>, ApiError> {
    // Capture membership and source clock from the same immutable state.
    let population = presence.population().map_err(unavailable)?;
    let counts = population
        .world_counts()
        .into_iter()
        .map(|(world, members)| (world, crate::casts::len_i64(members)))
        .collect::<Vec<_>>();
    let last_updated = chrono::DateTime::from_timestamp_millis(population.as_of())
        .unwrap_or(chrono::DateTime::UNIX_EPOCH)
        .to_rfc3339_opts(SecondsFormat::Millis, true);
    let total: i64 = counts.iter().map(|(_, c)| c).sum();
    let per_world = counts
        .into_iter()
        .map(|(world_name, users)| WorldOccupancy { world_name, users })
        .collect();
    Ok(Json(LiveDataResponse {
        data: LiveDataPayload {
            total_users: total,
            per_world,
        },
        last_updated,
    }))
}

#[cfg(test)]
mod occupants_tests {
    use super::Presence;

    #[test]
    fn room_occupants_answer_a_world_from_the_complete_observation_only() {
        let presence = Presence::new();
        assert_eq!(
            presence.room_occupants("party.dcl.eth", None),
            None,
            "nothing observed yet"
        );
        presence.complete_empty_fixture();
        presence.peer_joined("0xAB", "party.dcl.eth", "world-party.dcl.eth", false);
        presence.peer_joined(
            "0xCD",
            "party.dcl.eth",
            "world-scene-room-party.dcl.eth-x",
            true,
        );
        presence.peer_joined(
            "authoritative-server",
            "party.dcl.eth",
            "world-party.dcl.eth",
            false,
        );
        presence.peer_joined("0xEF", "other.dcl.eth", "world-other.dcl.eth", false);
        let (_, wallets) = presence.room_occupants("Party.dcl.eth", None).unwrap();
        let mut wallets: Vec<_> = wallets.into_iter().collect();
        wallets.sort();
        assert_eq!(wallets, ["0xab", "0xcd"]);
        let (_, none) = presence
            .room_occupants("party.dcl.eth", Some("bafyscene"))
            .unwrap();
        assert!(none.is_empty(), "no Genesis scene room of that realm");
    }

    #[test]
    fn session_proof_requires_the_exact_participant_and_current_room_generation() {
        let presence = Presence::new();
        let room = "world-party.dcl.eth";
        presence.complete_empty_fixture();
        presence.peer_joined("0xAB", "party.dcl.eth", room, false);
        let (session, at) = {
            let mut state = presence.state.lock();
            let roster = &state.complete.rooms[0];
            let session = roster.participants[0].sid.clone();
            let at = roster.observed.utc;
            let generation = roster.generation;
            state.generations.insert(room.to_owned(), generation);
            (session, at)
        };
        assert_eq!(
            presence.session_observed_at(room, &session, "0xab"),
            Some(at)
        );
        assert_eq!(
            presence.session_observed_at(room, "wrong-session", "0xab"),
            None
        );
        assert_eq!(presence.session_observed_at(room, &session, "0xcd"), None);
        presence.invalidate_room(room);
        assert_eq!(presence.session_observed_at(room, &session, "0xab"), None);
    }

    #[test]
    fn room_occupants_are_observed_at_the_earliest_room_read() {
        let presence = Presence::new();
        presence.complete_empty_fixture();
        presence.peer_joined("0xAB", "party.dcl.eth", "world-party.dcl.eth", false);
        presence.peer_joined(
            "0xCD",
            "party.dcl.eth",
            "world-scene-room-party.dcl.eth-x",
            true,
        );
        let early = chrono::DateTime::from_timestamp_millis(1_800_000_000_000).unwrap();
        let late = early + chrono::Duration::seconds(30);
        {
            let mut state = presence.state.lock();
            let view = std::sync::Arc::make_mut(&mut state.complete);
            view.rooms[0].observed.utc = late;
            view.rooms[1].observed.utc = early;
        }
        let (at, _) = presence.room_occupants("party.dcl.eth", None).unwrap();
        assert_eq!(at, early);
    }
}
