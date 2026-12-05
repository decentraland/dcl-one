pub(crate) mod plugin;

use std::collections::HashMap;

use alloy_core::primitives::Address;
use bevy::{
    ecs::query::{QueryFilter, ReadOnlyQueryData},
    platform::sync::Arc,
    prelude::*,
};
use common::util::{AsH160, OneOrMany};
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

/// The entities admitted under one identity, in admission order. An entity is listed once.
type IdentityEntities = OneOrMany<Entity>;

/// A room's participant entities by LiveKit identity, lowercased. Multi-valued: every entity
/// admitted under an identity stays indexed until removed, and `get` returns the newest.
#[derive(Component, Default)]
pub struct ParticipantIndex {
    by_identity: HashMap<String, IdentityEntities>,
    /// The same entities by the address that `AsH160` reads from the raw identity.
    by_address: HashMap<Address, IdentityEntities>,
}

impl ParticipantIndex {
    fn key(identity: &str) -> String {
        identity.to_lowercase()
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.by_identity.is_empty()
    }

    pub(crate) fn contains_key(&self, identity: &str) -> bool {
        !self.entities_for_identity(identity).is_empty()
    }

    /// Returns the most recently admitted entity for `identity`.
    pub(crate) fn get(&self, identity: &str) -> Option<Entity> {
        self.entities_for_identity(identity).last().copied()
    }

    pub(crate) fn admit(&mut self, identity: &str, entity: Entity) {
        if let Some(address) = identity.as_h160() {
            Self::insert(&mut self.by_address, address, entity);
        }
        Self::insert(&mut self.by_identity, Self::key(identity), entity);
    }

    fn insert<K: Eq + std::hash::Hash>(
        map: &mut HashMap<K, IdentityEntities>,
        key: K,
        entity: Entity,
    ) {
        match map.entry(key) {
            std::collections::hash_map::Entry::Vacant(v) => {
                v.insert(IdentityEntities::One([entity]));
            }
            std::collections::hash_map::Entry::Occupied(mut o) => {
                o.get_mut().push_unique(entity);
            }
        }
    }

    pub(crate) fn remove_entity(&mut self, identity: &str, entity: Entity) {
        let remove_from = |by_identity: &mut HashMap<String, IdentityEntities>, key: &str| {
            if let Some(entities) = by_identity.get_mut(key) {
                if entities.remove(|&e| e == entity) {
                    by_identity.remove(key);
                }
            }
        };
        if identity.is_ascii() && !identity.bytes().any(|b| b.is_ascii_uppercase()) {
            remove_from(&mut self.by_identity, identity);
        } else {
            remove_from(&mut self.by_identity, &Self::key(identity));
        }
        if let Some(address) = identity.as_h160() {
            if let Some(entities) = self.by_address.get_mut(&address) {
                if entities.remove(|&e| e == entity) {
                    self.by_address.remove(&address);
                }
            }
        }
    }

    pub(crate) fn entities_for_identity(&self, identity: &str) -> &[Entity] {
        if identity.is_ascii() && !identity.bytes().any(|b| b.is_ascii_uppercase()) {
            self.by_identity
                .get(identity)
                .map_or(&[], IdentityEntities::as_slice)
        } else {
            self.by_identity
                .get(&Self::key(identity))
                .map_or(&[], IdentityEntities::as_slice)
        }
    }

    /// Looks up the most recently admitted entity under the `0x`-prefixed lowercase address key
    /// without allocating.
    pub fn get_by_prefixed_address(&self, address: Address) -> Option<Entity> {
        let mut buf = alloy_core::hex::Buffer::<20, true>::new();
        self.by_identity
            .get(buf.format(&address.0 .0))
            .and_then(|entities| entities.as_slice().last().copied())
    }

    /// Every entity whose raw identity `AsH160` reads as `address`, in admission order.
    fn entities_by_address(&self, address: Address) -> impl Iterator<Item = Entity> + '_ {
        self.by_address
            .get(&address)
            .map_or(&[][..], IdentityEntities::as_slice)
            .iter()
            .copied()
    }

    pub(crate) fn find_by_sid<'w, 's, D, F>(
        &self,
        participants: &'w Query<'w, 's, D, F>,
        identity: &str,
        sid: &ParticipantSid,
        get_participant: impl Fn(&D::Item<'w>) -> &'w LivekitParticipant,
    ) -> Option<D::Item<'w>>
    where
        D: ReadOnlyQueryData,
        F: QueryFilter,
    {
        self.entities_for_identity(identity)
            .iter()
            .copied()
            .find_map(|entity| {
                participants
                    .get(entity)
                    .ok()
                    .filter(|item| get_participant(item).sid() == *sid)
            })
    }

    pub(crate) fn find_by_address<'w, 's, D, F>(
        &self,
        participants: &'w Query<'w, 's, D, F>,
        address: Address,
    ) -> Option<D::Item<'w>>
    where
        D: ReadOnlyQueryData,
        F: QueryFilter,
    {
        self.all_by_address(participants, address).next()
    }

    /// The participants whose raw identity `AsH160` reads as `address`, in admission order.
    pub(crate) fn all_by_address<'a, 'w: 'a, 's, D, F>(
        &'a self,
        participants: &'w Query<'w, 's, D, F>,
        address: Address,
    ) -> impl Iterator<Item = D::Item<'w>> + 'a
    where
        D: ReadOnlyQueryData,
        F: QueryFilter,
    {
        self.entities_by_address(address)
            .filter_map(move |entity| participants.get(entity).ok())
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

        index.admit(&format!("{addr_prefixed:#X}"), e1);
        index.admit(&format!("{addr_bare:x}"), e2);
        index.admit("Stream:Bot-1", e3);

        let e4 = Entity::from_raw(4);
        index.admit(&format!("{addr_prefixed:x}"), e4);

        assert_eq!(index.get_by_prefixed_address(addr_prefixed), Some(e1));
        assert_eq!(index.get_by_prefixed_address(addr_bare), None);
        assert_eq!(
            index.entities_by_address(addr_prefixed).collect::<Vec<_>>(),
            vec![e1, e4]
        );
        assert_eq!(
            index.entities_by_address(addr_bare).collect::<Vec<_>>(),
            vec![e2]
        );
        assert_eq!(
            index.entities_by_address(Address::ZERO).collect::<Vec<_>>(),
            Vec::<Entity>::new()
        );
        assert_eq!(index.entities_for_identity("stream:bot-1"), &[e3]);
        assert_eq!(index.entities_for_identity("STREAM:BOT-1"), &[e3]);
        assert_eq!(index.entities_for_identity("missing"), &[]);
    }

    #[test]
    fn participant_index_retains_all_overlapping_entities_for_same_identity() {
        let mut index = ParticipantIndex::default();
        let e1 = Entity::from_raw(1);
        let e2 = Entity::from_raw(2);

        index.admit("0xabc", e1);
        assert_eq!(index.get("0xabc"), Some(e1));
        assert_eq!(index.get("0xABC"), Some(e1));
        assert_eq!(index.entities_for_identity("0xABC"), &[e1]);

        // Reconnect overlap: both entities stay indexed and get() returns the newest.
        index.admit("0xABC", e2);
        assert_eq!(index.get("0xabc"), Some(e2));
        assert_eq!(index.entities_for_identity("0xabc"), &[e1, e2]);

        // If the newer entity leaves first, the older entity remains indexed.
        index.remove_entity("0xABC", e2);
        assert_eq!(index.get("0xabc"), Some(e1));
        assert_eq!(index.entities_for_identity("0xabc"), &[e1]);

        // Removing the last entity empties the key.
        index.remove_entity("0xabc", e1);
        assert_eq!(index.get("0xabc"), None);
        assert!(!index.contains_key("0xabc"));
        assert!(index.is_empty());
    }

    #[test]
    fn entities_by_address_reads_the_identity_as_as_h160_does() {
        let addr = Address::repeat_byte(0xab);
        let identities = [
            format!("{addr:x}"),
            format!("{addr:#x}"),
            format!("0x{addr:#x}"),
        ];
        let entities = [1, 2, 3].map(Entity::from_raw);
        let mut index = ParticipantIndex::default();
        for (identity, entity) in identities.iter().zip(entities) {
            assert_eq!(identity.as_h160(), Some(addr));
            index.admit(identity, entity);
        }
        // `AsH160` rejects uppercase `0X` prefix, so it is indexed by identity only, not address.
        let upper_prefix = format!("0X{addr:x}");
        assert_eq!(upper_prefix.as_h160(), None);
        let e_upper = Entity::from_raw(5);
        index.admit(&upper_prefix, e_upper);
        index.admit("stream:bot-1", Entity::from_raw(4));

        assert_eq!(
            index.entities_by_address(addr).collect::<Vec<_>>(),
            entities
        );
        // the prefixed lookup reads only the `0x` identity key (including case-folded `0X`)
        assert_eq!(index.get_by_prefixed_address(addr), Some(e_upper));
        index.remove_entity(&upper_prefix, e_upper);
        assert_eq!(index.get_by_prefixed_address(addr), Some(entities[1]));

        // each identity form leaves the lookup on its own
        index.remove_entity(&identities[2], entities[2]);
        assert_eq!(
            index.entities_by_address(addr).collect::<Vec<_>>(),
            entities[..2]
        );
        index.remove_entity(&identities[1], entities[1]);
        assert_eq!(index.get_by_prefixed_address(addr), None);
        index.admit(&identities[2], entities[2]);
        assert_eq!(index.get_by_prefixed_address(addr), None);
        index.remove_entity(&identities[2], entities[2]);
        index.remove_entity(&identities[0], entities[0]);
        assert_eq!(index.entities_by_address(addr).count(), 0);
        assert!(!index.is_empty());
    }
}

#[cfg(test)]
mod bench;
