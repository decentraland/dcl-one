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
#[derive(Component, Default, Deref)]
pub struct ParticipantIndex {
    #[deref]
    by_identity: HashMap<String, Entity>,
    /// Total admitted participant entities (hosted plus pending deferred spawns).
    /// Exceeds `by_identity.len()` whenever two entities share a lowercased identity,
    /// and exceeds `HostingParticipants::len()` while a spawn command is still deferred.
    admitted: usize,
}

impl ParticipantIndex {
    pub fn key(identity: &str) -> String {
        identity.to_lowercase()
    }

    pub(crate) fn admit(&mut self, key: String, entity: Entity) {
        self.by_identity.insert(key, entity);
        self.admitted += 1;
    }

    pub(crate) fn remove_entity(&mut self, key: &str, entity: Entity) {
        if self.by_identity.get(key) == Some(&entity) {
            self.by_identity.remove(key);
        }
        self.admitted = self.admitted.saturating_sub(1);
    }

    /// True when `by_identity` is in exact 1:1 correspondence with a room's hosted participants:
    /// no duplicate lowercased identities and no pending deferred spawns.
    pub(crate) fn is_exact_for(&self, hosted_len: usize) -> bool {
        self.by_identity.len() == self.admitted && self.admitted == hosted_len
    }

    pub(crate) fn get_identity(&self, identity: &str) -> Option<Entity> {
        if identity.is_ascii() && !identity.bytes().any(|b| b.is_ascii_uppercase()) {
            self.by_identity.get(identity).copied()
        } else {
            self.by_identity.get(&Self::key(identity)).copied()
        }
    }

    fn address_key(address: Address) -> [u8; 42] {
        let mut buf = [0u8; 42];
        buf[0] = b'0';
        buf[1] = b'x';
        alloy_core::hex::encode_to_slice(address.as_slice(), &mut buf[2..])
            .expect("20-byte address encodes to 40 hex bytes");
        buf
    }

    /// Looks up the `0x`-prefixed lowercase address key without allocating.
    pub fn get_by_prefixed_address(&self, address: Address) -> Option<Entity> {
        let buf = Self::address_key(address);
        let key = std::str::from_utf8(&buf).expect("ascii hex");
        self.by_identity.get(key).copied()
    }

    pub(crate) fn entities_by_address(&self, address: Address) -> [Option<Entity>; 2] {
        let buf = Self::address_key(address);
        let key = std::str::from_utf8(&buf).expect("ascii hex");
        [
            self.by_identity.get(key).copied(),
            self.by_identity.get(&key[2..]).copied(),
        ]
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
        self.find_by_address_with(hosting, participants, address, |item| {
            get_participant(item).identity().as_str().as_h160() == Some(address)
        })
    }

    fn find_by_address_with<'w, 's, D, F>(
        &self,
        hosting: Option<&HostingParticipants>,
        participants: &'w Query<'w, 's, D, F>,
        address: Address,
        matches_address: impl Fn(&D::Item<'w>) -> bool,
    ) -> Option<D::Item<'w>>
    where
        D: ReadOnlyQueryData,
        F: QueryFilter,
    {
        if hosting.is_none_or(|h| self.is_exact_for(h.collection().len())) {
            if let [Some(entity), None] | [None, Some(entity)] = self.entities_by_address(address) {
                if let Some(found) = participants
                    .get(entity)
                    .ok()
                    .filter(|item| matches_address(item))
                {
                    return Some(found);
                }
            }
        }
        hosting.and_then(|hosting| {
            participants
                .iter_many(hosting.collection())
                .find(|item| matches_address(item))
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

        index.admit(ParticipantIndex::key(&format!("{addr_prefixed:#X}")), e1);
        index.admit(ParticipantIndex::key(&format!("{addr_bare:x}")), e2);
        index.admit(ParticipantIndex::key("Stream:Bot-1"), e3);

        let e4 = Entity::from_raw(4);
        index.admit(ParticipantIndex::key(&format!("{addr_prefixed:x}")), e4);

        assert_eq!(index.get_by_prefixed_address(addr_prefixed), Some(e1));
        assert_eq!(index.get_by_prefixed_address(addr_bare), None);
        assert_eq!(
            index.entities_by_address(addr_prefixed),
            [Some(e1), Some(e4)]
        );
        assert_eq!(index.entities_by_address(addr_bare), [None, Some(e2)]);
        assert_eq!(index.entities_by_address(Address::ZERO), [None, None]);
        assert_eq!(index.get_identity("stream:bot-1"), Some(e3));
        assert_eq!(index.get_identity("STREAM:BOT-1"), Some(e3));
        assert_eq!(index.get_identity("missing"), None);
        assert!(index.is_exact_for(4));
        assert!(!index.is_exact_for(3));
    }

    #[test]
    fn participant_index_is_exact_for_detects_deferred_spawns_and_duplicate_keys() {
        let mut index = ParticipantIndex::default();
        let e1 = Entity::from_raw(1);
        let e2 = Entity::from_raw(2);
        let e3 = Entity::from_raw(3);

        // First entity admitted and flushed into hosted.
        index.admit(ParticipantIndex::key("0xabc"), e1);
        assert!(!index.is_exact_for(0), "pending spawn before flush");
        assert!(index.is_exact_for(1), "exact once flushed");

        // Same-identity reconnect admitted before flush: by_identity.len() stays 1
        // and hosted.len() is still 1, yet is_exact_for(1) must be false.
        index.admit(ParticipantIndex::key("0xabc"), e2);
        assert!(!index.is_exact_for(1), "deferred same-key reconnect");
        assert!(!index.is_exact_for(2), "flushed same-key reconnect overlap");

        // Different-identity admit while overlap exists: by_identity.len() == 2 == hosted.len(),
        // yet admitted == 3 so is_exact_for(2) stays false.
        index.admit(ParticipantIndex::key("0xdef"), e3);
        assert!(
            !index.is_exact_for(2),
            "cross-key deferred admit during overlap"
        );

        // After old e1 is removed and e3 flushes, index is exact again for {e2, e3}.
        index.remove_entity(&ParticipantIndex::key("0xabc"), e1);
        assert!(index.is_exact_for(2));

        // If the newer e2 leaves while an older overlap entity remains, by_identity.len() drops
        // below admitted so is_exact_for stays false.
        let e4 = Entity::from_raw(4);
        index.admit(ParticipantIndex::key("0xabc"), e4);
        index.remove_entity(&ParticipantIndex::key("0xabc"), e4);
        assert!(!index.is_exact_for(2));
    }

    #[test]
    fn find_by_address_preserves_hosting_order_when_bare_and_prefixed_coexist() {
        use bevy::ecs::system::RunSystemOnce;

        #[derive(Component)]
        struct FakeIdentity(String);

        let addr = Address::repeat_byte(0xab);
        let bare = format!("{addr:x}");
        let prefixed = format!("{addr:#x}");

        let mut world = World::new();
        let room = world.spawn(ParticipantIndex::default()).id();
        // Bare hex joins first, then 0x-prefixed joins second.
        let e_bare = world
            .spawn((FakeIdentity(bare.clone()), HostedBy(room)))
            .id();
        let e_prefixed = world
            .spawn((FakeIdentity(prefixed.clone()), HostedBy(room)))
            .id();
        {
            let mut idx = world.get_mut::<ParticipantIndex>(room).unwrap();
            idx.admit(ParticipantIndex::key(&bare), e_bare);
            idx.admit(ParticipantIndex::key(&prefixed), e_prefixed);
        }

        let found = world
            .run_system_once(
                move |rooms: Query<(&ParticipantIndex, Option<&HostingParticipants>)>,
                      members: Query<(Entity, &FakeIdentity)>| {
                    let (idx, hosting) = rooms.get(room).unwrap();
                    idx.find_by_address_with(hosting, &members, addr, |(_, id)| {
                        id.0.as_str().as_h160() == Some(addr)
                    })
                    .map(|(entity, _)| entity)
                },
            )
            .unwrap();
        assert_eq!(
            found,
            Some(e_bare),
            "older bare-hex participant in hosting order must win over newer 0x-prefixed entry"
        );
    }
}
