pub(crate) mod plugin;

use std::collections::HashMap;

use alloy_core::primitives::Address;
use bevy::{
    ecs::query::{QueryFilter, ReadOnlyQueryData},
    platform::sync::Arc,
    prelude::*,
};
use common::util::AsH160;
#[cfg(not(target_arch = "wasm32"))]
use livekit::{
    id::{ParticipantIdentity, ParticipantSid},
    participant::{ConnectionQuality as LivekitConnectionQuality, Participant},
    prelude::{LocalParticipant, RemoteParticipant},
};

#[cfg(target_arch = "wasm32")]
use crate::livekit::web::{
    ConnectionQuality as LivekitConnectionQuality, LocalParticipant, Participant,
    ParticipantIdentity, ParticipantSid, RemoteParticipant,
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

/// A room's participant entities by LiveKit identity, lowercased. Maintained as participants
/// come and go, so handlers can find a participant without scanning the room.
#[derive(Component, Default, Deref, DerefMut)]
pub struct ParticipantIndex(HashMap<String, Entity>);

impl ParticipantIndex {
    pub fn key(identity: &str) -> String {
        identity.to_lowercase()
    }

    pub(crate) fn get_identity(&self, identity: &str) -> Option<Entity> {
        if identity.is_ascii() && !identity.bytes().any(|b| b.is_ascii_uppercase()) {
            self.0.get(identity).copied()
        } else {
            self.0.get(&Self::key(identity)).copied()
        }
    }

    pub fn get_by_address(&self, address: Address) -> Option<Entity> {
        let [prefixed, bare] = self.entities_by_address(address);
        prefixed.or(bare)
    }

    pub(crate) fn entities_by_address(&self, address: Address) -> [Option<Entity>; 2] {
        let mut buf = [0u8; 42];
        buf[0] = b'0';
        buf[1] = b'x';
        alloy_core::hex::encode_to_slice(address.as_slice(), &mut buf[2..])
            .expect("20-byte address encodes to 40 hex bytes");
        let key = std::str::from_utf8(&buf).expect("ascii hex");
        [self.0.get(key).copied(), self.0.get(&key[2..]).copied()]
    }

    pub(crate) fn find_by_sid<'w, 's, D, F>(
        &self,
        hosting: Option<&HostingParticipants>,
        participants: &'w Query<'w, 's, D, F>,
        identity: &str,
        sid: &ParticipantSid,
        get_participant: impl Fn(&D::Item<'w>) -> &'w LivekitParticipant,
    ) -> Option<D::Item<'w>>
    where
        D: ReadOnlyQueryData,
        F: QueryFilter,
    {
        self.get_identity(identity)
            .and_then(|entity| participants.get(entity).ok())
            .filter(|item| get_participant(item).sid() == *sid)
            .or_else(|| {
                hosting.and_then(|hosting| {
                    participants
                        .iter_many(hosting.collection())
                        .find(|item| get_participant(item).sid() == *sid)
                })
            })
    }

    pub(crate) fn find_by_address<'w, 's, D, F>(
        &self,
        hosting: Option<&HostingParticipants>,
        participants: &'w Query<'w, 's, D, F>,
        address: Address,
        get_participant: impl Fn(&D::Item<'w>) -> &'w LivekitParticipant,
    ) -> Option<D::Item<'w>>
    where
        D: ReadOnlyQueryData,
        F: QueryFilter,
    {
        self.get_by_address(address)
            .and_then(|entity| participants.get(entity).ok())
            .filter(|item| get_participant(item).identity().as_str().as_h160() == Some(address))
            .or_else(|| {
                hosting.and_then(|hosting| {
                    participants.iter_many(hosting.collection()).find(|item| {
                        get_participant(item).identity().as_str().as_h160() == Some(address)
                    })
                })
            })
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn participant_index_resolves_identity_and_address_variants() {
        let mut index = ParticipantIndex::default();
        let addr_prefixed = Address::repeat_byte(0xab);
        let addr_bare = Address::repeat_byte(0xcd);
        let e1 = Entity::from_raw(1);
        let e2 = Entity::from_raw(2);
        let e3 = Entity::from_raw(3);

        index.insert(ParticipantIndex::key(&format!("{addr_prefixed:#X}")), e1);
        index.insert(ParticipantIndex::key(&format!("{addr_bare:x}")), e2);
        index.insert(ParticipantIndex::key("Stream:Bot-1"), e3);

        let e4 = Entity::from_raw(4);
        index.insert(ParticipantIndex::key(&format!("{addr_prefixed:x}")), e4);

        assert_eq!(index.get_by_address(addr_prefixed), Some(e1));
        assert_eq!(
            index.entities_by_address(addr_prefixed),
            [Some(e1), Some(e4)]
        );
        assert_eq!(index.get_by_address(addr_bare), Some(e2));
        assert_eq!(index.entities_by_address(addr_bare), [None, Some(e2)]);
        assert_eq!(index.get_by_address(Address::ZERO), None);
        assert_eq!(index.get_identity("stream:bot-1"), Some(e3));
        assert_eq!(index.get_identity("STREAM:BOT-1"), Some(e3));
        assert_eq!(index.get_identity("missing"), None);
    }
}
