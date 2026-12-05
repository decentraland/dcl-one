pub(crate) mod plugin;

use std::collections::HashMap;

use alloy_core::primitives::Address;
use bevy::{platform::sync::Arc, prelude::*};
use common::util::AsH160;
#[cfg(not(target_arch = "wasm32"))]
use livekit::{
    id::ParticipantIdentity,
    participant::{ConnectionQuality as LivekitConnectionQuality, Participant},
    prelude::{LocalParticipant, RemoteParticipant},
};

#[cfg(target_arch = "wasm32")]
use crate::livekit::web::{
    ConnectionQuality as LivekitConnectionQuality, LocalParticipant, Participant,
    ParticipantIdentity, RemoteParticipant,
};

#[derive(Clone, Component, Deref)]
pub struct LivekitParticipant {
    participant: Participant,
}

impl From<Participant> for LivekitParticipant {
    fn from(participant: Participant) -> Self {
        Self { participant }
    }
}

impl From<LocalParticipant> for LivekitParticipant {
    fn from(participant: LocalParticipant) -> Self {
        Self {
            participant: Participant::Local(participant),
        }
    }
}

impl From<RemoteParticipant> for LivekitParticipant {
    fn from(participant: RemoteParticipant) -> Self {
        Self {
            participant: Participant::Remote(participant),
        }
    }
}

/// Marks a participant as being local
#[derive(Component)]
pub struct Local;

#[derive(Component)]
#[relationship(relationship_target=HostingParticipants)]
pub struct HostedBy(Entity);

#[derive(Component)]
#[relationship_target(relationship=HostedBy, linked_spawn)]
pub struct HostingParticipants(Vec<Entity>);

/// A room's participant entities indexed by LiveKit identity (lowercased), participant SID,
/// and parsed wallet address (when the identity is one). Maintained by `LivekitParticipantPlugin`
/// as participants come and go, so room, track, and proximity handlers can find a participant
/// without scanning the room or maintaining parallel maps.
#[derive(Component, Default)]
pub struct ParticipantIndex {
    by_identity: HashMap<String, Entity>,
    by_sid: HashMap<String, Entity>,
    by_address: HashMap<Address, Vec<Entity>>,
}

impl std::ops::Deref for ParticipantIndex {
    type Target = HashMap<String, Entity>;

    fn deref(&self) -> &Self::Target {
        &self.by_identity
    }
}

impl ParticipantIndex {
    pub fn key(identity: &str) -> String {
        identity.to_lowercase()
    }

    pub fn get_by_sid(&self, sid: &str) -> Option<Entity> {
        self.by_sid.get(sid).copied()
    }

    pub fn entities_by_address(&self, address: Address) -> &[Entity] {
        self.by_address
            .get(&address)
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }

    pub(crate) fn insert_member(&mut self, identity: &str, sid: String, entity: Entity) {
        self.by_identity.insert(Self::key(identity), entity);
        self.by_sid.insert(sid, entity);
        if let Some(address) = identity.as_h160() {
            let entities = self.by_address.entry(address).or_default();
            if !entities.contains(&entity) {
                entities.push(entity);
            }
        }
    }

    pub(crate) fn remove_member(&mut self, identity: &str, sid: &str, entity: Entity) {
        let key = Self::key(identity);
        if self.by_identity.get(&key) == Some(&entity) {
            self.by_identity.remove(&key);
        }
        if self.by_sid.get(sid) == Some(&entity) {
            self.by_sid.remove(sid);
        }
        if let Some(address) = identity.as_h160() {
            if let Some(entities) = self.by_address.get_mut(&address) {
                entities.retain(|&existing| existing != entity);
                if entities.is_empty() {
                    self.by_address.remove(&address);
                }
            }
        }
    }
}

#[derive(Event)]
pub struct ParticipantConnected {
    pub participant: LivekitParticipant,
    pub room: Entity,
}

#[derive(Event)]
pub struct ParticipantDisconnected {
    pub participant: LivekitParticipant,
    pub room: Entity,
}

#[derive(Event)]
pub struct ParticipantConnectionQuality {
    participant: LivekitParticipant,
    room: Entity,
    connection_quality: ConnectionQuality,
}

impl ParticipantConnectionQuality {
    pub fn new<C: Into<ConnectionQuality>>(
        participant: LivekitParticipant,
        room: Entity,
        connection_quality: C,
    ) -> Self {
        Self {
            participant,
            room,
            connection_quality: connection_quality.into(),
        }
    }
}

#[derive(Event)]
pub struct ParticipantPayload {
    pub room: Entity,
    /// Sender identity as stamped on the packet by the server. There may be no participant
    /// entity for it yet: the first packets from a (re)joining participant arrive before the
    /// room has been told about it.
    pub identity: ParticipantIdentity,
    pub payload: Arc<Vec<u8>>,
    /// LiveKit data-packet topic, if the sender set one.
    pub topic: Option<String>,
}

#[derive(Event)]
pub struct ParticipantMetadataChanged {
    pub room: Entity,
    pub participant: LivekitParticipant,
    /// The metadata this change set. The participant handle reads the latest, which may already
    /// be a later change still queued.
    pub metadata: String,
}

#[derive(Component)]
pub struct ActiveSpeaker;

#[derive(Event)]
pub struct ActiveSpeakersChanged {
    pub speakers: Vec<Participant>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Component)]
pub enum ConnectionQuality {
    Excellent,
    Good,
    Poor,
    Lost,
}

impl From<LivekitConnectionQuality> for ConnectionQuality {
    fn from(value: LivekitConnectionQuality) -> Self {
        match value {
            LivekitConnectionQuality::Excellent => Self::Excellent,
            LivekitConnectionQuality::Good => Self::Good,
            LivekitConnectionQuality::Poor => Self::Poor,
            LivekitConnectionQuality::Lost => Self::Lost,
        }
    }
}
