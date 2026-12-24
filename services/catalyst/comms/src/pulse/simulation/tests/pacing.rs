//! What waits for a later tick while an observer's queue is long.

use super::*;

const LIMIT: usize = 128 * 1024 * 1024;

fn joined(out: &[OutgoingMessage]) -> Vec<u32> {
    out.iter()
        .filter_map(|m| match &m.message.message {
            Some(server_message::Message::PlayerJoined(joined)) => {
                joined.state.as_ref().map(|state| state.subject_id)
            }
            _ => None,
        })
        .collect()
}

#[test]
fn an_observer_is_told_of_new_players_once_its_queue_is_shorter() {
    let mut w = World::new();
    for id in 0..4 {
        w.connect(id, &format!("0x{id:040x}"));
        w.teleport(id, 0, v3(8.0, 8.0), "realm-a");
    }
    let mut sim = PeerSimulation::new(&[50, 100, 200], false);
    sim.join_budget = JoinBudget::new(LIMIT, 0);
    w.peers.get_mut(&0).unwrap().queued_bytes = 2 * 1024 * 1024;
    let out = tick(&mut sim, &mut w, 4);
    assert!(out.iter().all(|m| m.target != 0));
    assert_eq!(joined(&out).len(), 9, "the others see everyone");

    w.peers.get_mut(&0).unwrap().queued_bytes = 0;
    let mut seen = joined(&tick(&mut sim, &mut w, 8));
    seen.sort_unstable();
    assert_eq!(seen, [1, 2, 3]);
}

#[test]
fn the_nearest_new_players_come_into_view_first() {
    let mut w = World::new();
    w.connect(0, "0xobserver");
    w.teleport(0, 20, v3(8.0, 8.0), "realm-a");
    // Each a parcel nearer than the one before.
    for (id, parcel) in (1..=6).zip(14..) {
        w.connect(id, &format!("0x{id:040x}"));
        w.teleport(id, parcel, v3(8.0, 8.0), "realm-a");
    }
    let mut sim = PeerSimulation::new(&[50, 100, 200], false);
    // Room for one new player a tick.
    w.peers.retain(|id, _| *id == 0);
    let mut order = vec![];
    for t in 1..=6 {
        sim.join_budget = JoinBudget::new(1, 1);
        order.extend(joined(&tick(&mut sim, &mut w, 4 * t)));
    }
    assert_eq!(order.len(), 6);
    let tiers: Vec<u8> = order
        .iter()
        .map(|id| sim.observer_views[&0][id].last_sent_tier.value())
        .collect();
    assert!(tiers.is_sorted(), "{order:?} are in tiers {tiers:?}");
    assert!(tiers[0] < tiers[5]);
}
