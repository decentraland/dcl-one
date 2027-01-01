use crate::archipelago::control_v4::V4Owner;
use crate::archipelago::state::AppState;
use crate::protocol::bus::control_position::ControlPosition;
use std::sync::atomic::{AtomicU64, Ordering};

static SEQUENCE: AtomicU64 = AtomicU64::new(0);

pub(super) fn publish(
    state: &AppState,
    owner: &V4Owner,
    realm: &str,
    position: Option<[f32; 3]>,
) -> bool {
    publish_numbered(state, owner, realm, position, &SEQUENCE)
}

/// [`publish`], numbering the record from `sequence`: the next value after the one it holds.
fn publish_numbered(
    state: &AppState,
    owner: &V4Owner,
    realm: &str,
    position: Option<[f32; 3]>,
    sequence: &AtomicU64,
) -> bool {
    let close = position.is_none();
    let Some(permit) =
        state
            .registry
            .control_position_permit(&owner.address, &owner.session, owner.epoch, close)
    else {
        return false;
    };
    let Ok(previous) = sequence.try_update(Ordering::Relaxed, Ordering::Relaxed, |value| {
        value.checked_add(1)
    }) else {
        return false;
    };
    let record = ControlPosition {
        audience: state
            .gatekeeper
            .cluster
            .control_v4_audience
            .clone()
            .unwrap_or_default(),
        wallet: owner.address.clone(),
        session: owner.session.clone(),
        epoch: owner.epoch,
        sequence: previous + 1,
        realm: realm.to_owned(),
        position,
    };
    crate::archipelago::feed::ControlPositionAnnouncement::new(record, permit)
        .is_some_and(|announcement| state.outbox.publish_control_position(announcement))
}

#[derive(Default)]
pub(crate) struct LegacyProducer {
    published: std::collections::HashMap<String, PublishedCandidate>,
    cursor: usize,
    /// The address the outbox accepted last. The next tick starts after it, so a full queue does
    /// not leave out the same wallets each time.
    last_queued: String,
}
struct PublishedCandidate {
    link: crate::archipelago::registry::PeerLink,
    epoch: u64,
    sequence: u64,
    updated: Option<tokio::time::Instant>,
}
impl LegacyProducer {
    pub(crate) async fn publish_current(&mut self, state: &AppState) {
        if state.restart.is_cancelled() {
            return;
        }
        let Some(audience) = state.gatekeeper.cluster.control_v4_audience.as_ref() else {
            return;
        };
        let mut candidates = state.registry.legacy_candidates();
        candidates.sort_by(|a, b| a.address.cmp(&b.address));
        self.published.retain(|address, old| {
            // The read above dropped the epoch of every wallet it left out, and
            // so did an earlier one if the sample expired during an allocation.
            if state.registry.legacy_candidate_is_current(
                address,
                &old.link.session,
                old.link.id,
                old.epoch,
            ) {
                return true;
            }
            if let Some(sequence) = old.sequence.checked_add(1) {
                let record = crate::protocol::bus::control_position::LegacyRoomIntent {
                    audience: audience.clone(),
                    wallet: address.clone(),
                    session: old.link.session.clone(),
                    candidate_epoch: old.epoch,
                    sequence,
                    realm: String::new(),
                    position: None,
                };
                if let Some(announcement) =
                    crate::archipelago::feed::ControlPositionAnnouncement::legacy(
                        record,
                        old.link.id,
                    )
                {
                    state.outbox.publish_control_position(announcement);
                }
            }
            false
        });
        let mut allocated = false;
        // One bounded batch belongs to the feed job; no allocation spawns a task.
        // Lost nextval responses consume ordering metadata, never room authority.
        let missing: Vec<_> = candidates
            .iter()
            .filter(|candidate| !self.published.contains_key(&candidate.address))
            .collect();
        if state.outbox.is_linked() && !missing.is_empty() {
            allocated = true;
            use futures::StreamExt;
            self.cursor %= missing.len();
            let count = missing.len().min(
                crate::gatekeeper::admission::cluster::subscriber::wallet_queue::MAX_RUNNING_WORK,
            );
            let mut allocations = futures::stream::FuturesUnordered::new();
            for offset in 0..count {
                let candidate = (*missing[(self.cursor + offset) % missing.len()]).clone();
                let authority = state.control_v4.clone();
                allocations.push(async move {
                    let epoch = tokio::time::timeout(
                        super::AUTHORITY_OPERATION_TIMEOUT,
                        authority.next_connection_epoch(),
                    )
                    .await;
                    (candidate, epoch)
                });
            }
            self.cursor = (self.cursor + count) % missing.len();
            while let Some((candidate, result)) = allocations.next().await {
                if let Ok(Ok(epoch)) = result
                    && !state.restart.is_cancelled()
                    && state.registry.bind_legacy_candidate(&candidate, epoch)
                {
                    self.published.insert(
                        candidate.address.clone(),
                        PublishedCandidate {
                            link: candidate.link.clone(),
                            epoch,
                            sequence: 0,
                            updated: None,
                        },
                    );
                }
            }
        }
        drop(missing);
        // Allocation may have awaited while a newer heartbeat replaced the retained sample.
        if allocated {
            candidates = state.registry.legacy_candidates();
            candidates.sort_by(|a, b| a.address.cmp(&b.address));
        }
        let start = candidates.partition_point(|c| c.address <= self.last_queued);
        candidates.rotate_left(start);
        for candidate in candidates {
            let Some(current) = self.published.get_mut(&candidate.address) else {
                continue;
            };
            if current.link.id != candidate.link.id
                || current.updated == Some(candidate.updated)
                || !state.registry.legacy_candidate_is_current(
                    &candidate.address,
                    &candidate.link.session,
                    candidate.link.id,
                    current.epoch,
                )
            {
                continue;
            }
            let Some(sequence) = current.sequence.checked_add(1) else {
                continue;
            };
            current.sequence = sequence;
            let record = crate::protocol::bus::control_position::LegacyRoomIntent {
                audience: audience.clone(),
                wallet: candidate.address.clone(),
                session: candidate.link.session,
                candidate_epoch: current.epoch,
                sequence,
                realm: candidate.realm,
                position: Some(candidate.position),
            };
            if let Some(announcement) =
                crate::archipelago::feed::ControlPositionAnnouncement::legacy(
                    record,
                    current.link.id,
                )
                && state.outbox.publish_control_position(announcement)
            {
                current.updated = Some(candidate.updated);
                self.last_queued = candidate.address;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::archipelago::AppState;
    use crate::archipelago::config::Settings;
    use crate::archipelago::feed::OUTBOUND_CAPACITY;
    use crate::archipelago::test_support::gatekeeper;
    use crate::gatekeeper::bus::InProcessBus;
    use crate::protocol::bus::control_position::SUBJECT;
    use std::sync::Arc;
    use std::time::Duration;

    async fn state_over(bus: Arc<InProcessBus>) -> AppState {
        let mut shared = gatekeeper();
        let comms = Arc::get_mut(&mut shared).expect("unshared test gatekeeper");
        comms.cluster.control_v4_audience = Some("realm-a".into());
        comms.bus = bus;
        crate::archipelago::build_state(
            Settings::for_tests(),
            shared,
            std::sync::Arc::new(crate::interfaces::test_support::RecordedLogins::default()),
            &crate::jobs::Jobs::new(),
        )
        .await
        .unwrap()
    }

    /// Every wallet has a new heartbeat on every tick, and the queue has no room for all of them.
    #[tokio::test]
    async fn wallets_the_queue_had_no_room_for_go_first_on_the_next_tick() {
        const WALLETS: usize = OUTBOUND_CAPACITY + 100;
        const SESSION: &str = "0x000000000000000000000000000000000000000b";
        let state = state_over(Arc::new(InProcessBus::new())).await;
        let peers: Vec<_> = (0..WALLETS)
            .map(|number| {
                let address = format!("0x{number:040x}");
                let (link, events, _) = state.registry.on_peer_connected(&address, SESSION);
                (address, link, events)
            })
            .collect();
        let heartbeats = || {
            for (address, link, _) in &peers {
                assert!(
                    state
                        .registry
                        .offer_legacy_position(address, link, "main", [1.0; 3])
                );
            }
        };
        heartbeats();
        let mut producer = LegacyProducer::default();
        for candidate in state.registry.legacy_candidates() {
            assert!(state.registry.bind_legacy_candidate(&candidate, 1));
            producer.published.insert(
                candidate.address,
                PublishedCandidate {
                    link: candidate.link,
                    epoch: 1,
                    sequence: 0,
                    updated: None,
                },
            );
        }

        for waiting in [100, 0] {
            heartbeats();
            producer.publish_current(&state).await;
            let never_queued = producer.published.values().filter(|c| c.updated.is_none());
            assert_eq!(never_queued.count(), waiting);
            tokio::time::timeout(Duration::from_secs(3), async {
                while state.outbox.queued() > 0 {
                    tokio::time::sleep(Duration::from_millis(1)).await;
                }
            })
            .await
            .expect("the queue never drained");
        }
    }

    /// A fenced heartbeat reaches Pulse over the gatekeeper's link, as one record whose bytes are
    /// the ones the connector's own client published.
    #[tokio::test]
    async fn control_positions_publish_on_the_gatekeeper_link() {
        let bus = Arc::new(InProcessBus::new());
        let state = state_over(bus.clone()).await;
        let owner = V4Owner {
            address: "0x000000000000000000000000000000000000000a".into(),
            session: "0x000000000000000000000000000000000000000b".into(),
            epoch: 7,
        };
        let (_link, _events) = state.registry.on_v4_peer_connected_with_realm_epoch(
            &owner.address,
            &owner.session,
            "connection-7",
            true,
            owner.epoch,
        );
        let sequence = AtomicU64::new(41);
        assert!(publish_numbered(
            &state,
            &owner,
            "main",
            Some([1.0, 2.0, 3.0]),
            &sequence
        ));

        let published = || {
            bus.published()
                .into_iter()
                .filter(|(subject, _)| subject == SUBJECT)
                .map(|(_, payload)| payload)
                .collect::<Vec<_>>()
        };
        tokio::time::timeout(Duration::from_secs(3), async {
            while published().is_empty() {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        })
        .await
        .expect("the position never reached the link");
        let published = published();
        assert_eq!(published.len(), 1);
        let expected = ControlPosition {
            audience: "realm-a".into(),
            wallet: owner.address.clone(),
            session: owner.session.clone(),
            epoch: 7,
            sequence: 42,
            realm: "main".into(),
            position: Some([1.0, 2.0, 3.0]),
        };
        assert_eq!(published[0], expected.encode().unwrap());
        assert_eq!(sequence.load(Ordering::Relaxed), 42);
        assert_eq!(state.outbox.dropped(), 0);
    }

    /// The sample expires between the two reads of one tick, and the wallet
    /// sends again before the next one: that tick must let the old epoch go.
    #[tokio::test(start_paused = true)]
    async fn a_wallet_whose_epoch_was_forgotten_is_not_kept_as_published() {
        const WALLET: &str = "0x000000000000000000000000000000000000000a";
        const SESSION: &str = "0x000000000000000000000000000000000000000b";
        let mut shared = gatekeeper();
        let comms = Arc::get_mut(&mut shared).expect("unshared test gatekeeper");
        comms.cluster.control_v4_audience = Some("realm-a".into());
        comms.bus = Arc::new(InProcessBus::new());
        // Its database is unreachable: only the test binds an epoch.
        let state = crate::archipelago::build_state(
            Settings::for_tests(),
            shared,
            Arc::new(crate::interfaces::test_support::RecordedLogins::default()),
            &crate::jobs::Jobs::new(),
        )
        .await
        .unwrap();
        let (link, _events, _) = state.registry.on_peer_connected(WALLET, SESSION);
        let heartbeat = || {
            state
                .registry
                .offer_legacy_position(WALLET, &link, "main", [1.0; 3])
        };
        assert!(heartbeat());
        let candidate = state.registry.legacy_candidates().pop().unwrap();
        assert!(state.registry.bind_legacy_candidate(&candidate, 7));
        let mut producer = LegacyProducer::default();
        producer.published.insert(
            WALLET.into(),
            PublishedCandidate {
                link: candidate.link,
                epoch: 7,
                sequence: 0,
                updated: None,
            },
        );
        producer.publish_current(&state).await;
        assert!(producer.published[WALLET].updated.is_some());

        tokio::time::advance(Duration::from_secs(10)).await;
        assert!(state.registry.legacy_candidates().is_empty());
        assert!(heartbeat());
        producer.publish_current(&state).await;
        assert!(!producer.published.contains_key(WALLET));
    }
}
