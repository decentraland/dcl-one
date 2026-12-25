//! What waits for a later tick while an observer's queue is long or its link is slow.

use super::*;
use crate::pulse::snapshot::EmoteInput;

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

fn deltas(out: &[OutgoingMessage]) -> Vec<(u32, u32)> {
    out.iter()
        .filter_map(|m| match &m.message.message {
            Some(server_message::Message::PlayerStateDelta(delta)) => {
                Some((delta.baseline_seq, delta.new_seq))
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
    let mut sim = PeerSimulation::new(&[50, 100, 200], false);
    // A larger crowd that has just left keeps its place among the observer's views.
    for id in 7..=15 {
        w.connect(id, &format!("0x{id:040x}"));
        w.teleport(id, 20, v3(8.0, 8.0), "realm-a");
    }
    tick(&mut sim, &mut w, 1);
    for id in 7..=15 {
        w.teleport(id, 20, v3(8.0, 8.0), "realm-b");
    }
    // Each a parcel nearer than the one before.
    for (id, parcel) in (1..=6).zip(14..) {
        w.connect(id, &format!("0x{id:040x}"));
        w.teleport(id, parcel, v3(8.0, 8.0), "realm-a");
    }
    // Room for one new player a tick.
    w.peers.retain(|id, _| *id == 0);
    let mut order = vec![];
    for t in 1..=6 {
        sim.join_budget = JoinBudget::new(1, 1);
        order.extend(joined(&tick(&mut sim, &mut w, 4 * t)));
    }
    assert_eq!(order.len(), 6);
    assert!(sim.observer_views[&0].len() > 6);
    let tiers: Vec<u8> = order
        .iter()
        .map(|id| sim.observer_views[&0][id].last_sent_tier.value())
        .collect();
    assert!(tiers.is_sorted(), "{order:?} are in tiers {tiers:?}");
    assert!(tiers[0] < tiers[5]);
}

#[test]
fn players_in_view_keep_moving_while_new_ones_come_in_over_several_ticks() {
    const FAR: i32 = 14;
    const MIDDLE: i32 = 18;
    const NEAR: i32 = 20;
    let mut w = World::new();
    let place = |w: &mut World, id: u32, parcel: i32| {
        w.connect(id, &format!("0x{id:040x}"));
        w.teleport(id, parcel, v3(8.0, 8.0), "realm-a");
    };
    for (id, parcel) in [(0, NEAR), (1, FAR), (2, NEAR), (3, MIDDLE)] {
        place(&mut w, id, parcel);
    }
    w.peers.retain(|id, _| *id == 0);
    let mut sim = PeerSimulation::new(&[50, 100, 200], false);
    assert_eq!(joined(&tick(&mut sim, &mut w, 4)).len(), 3);

    // Three come new, and somebody else takes the place of player 3.
    for (id, parcel) in [(4, FAR), (5, MIDDLE), (6, NEAR)] {
        place(&mut w, id, parcel);
    }
    w.identity.set(3, "0xsomebody-else".into());
    w.peers.retain(|id, _| *id == 0);
    let mut order = vec![];
    for t in 2..=6 {
        for (id, parcel_index) in [(1, FAR), (2, NEAR)] {
            let state = PlayerState {
                parcel_index,
                ..state_at(t as f32)
            };
            w.publish_state(id, state);
        }
        // Room for one new player a tick.
        sim.join_budget = JoinBudget::new(1, 1);
        let out = tick(&mut sim, &mut w, 4 * t);

        let mut moved = deltas(&out);
        moved.retain(|&(_, seq)| [1, 2].map(|id| w.board.last_seq(id)).contains(&seq));
        assert_eq!(moved.len(), 2, "tick {t}: {out:?}");
        assert_eq!(left_for(&out, 0, 3), t == 2, "tick {t}");
        order.push(joined(&out));
    }
    order[1..3].sort_unstable();
    assert_eq!(order, [vec![6], vec![3], vec![5], vec![4], vec![]]);
}

#[test]
fn a_link_that_is_behind_gets_events_at_once_and_one_newer_position_later() {
    let mut w = World::new();
    w.connect(0, "0xobserver");
    w.connect(1, "0xsubject");
    w.teleport(0, 0, v3(8.0, 8.0), "realm-a");
    w.teleport(1, 0, v3(9.0, 8.0), "realm-a");
    let mut sim = PeerSimulation::new(&[50, 100, 200], false);
    w.peers.retain(|id, _| *id == 0);
    tick(&mut sim, &mut w, 1);
    let told = w.board.last_seq(1);

    w.peers.get_mut(&0).unwrap().link_behind = true;
    for t in 2..30 {
        w.publish_state(1, state_at(t as f32 / 4.0));
        let out = tick(&mut sim, &mut w, t);
        assert!(out.is_empty(), "{out:?}");
    }
    w.peers.get_mut(&0).unwrap().link_behind = false;
    let out = tick(&mut sim, &mut w, 30);
    assert_eq!(deltas(&out), [(told, w.board.last_seq(1))]);

    w.peers.get_mut(&0).unwrap().link_behind = true;
    let emote = EmoteInput {
        emote_id: "wave".into(),
        duration_ms: Some(5_000),
        start_tick: None,
        mask: None,
    };
    PeerSnapshotPublisher {
        board: &mut w.board,
        grids: &mut w.grid,
        encoder: &w.encoder,
    }
    .publish_from_player_state(1, 20, &state_at(8.0), Some(emote), None);
    let out = tick(&mut sim, &mut w, 31);
    assert!(matches!(
        out.as_slice(),
        [only] if matches!(&only.message.message, Some(server_message::Message::EmoteStarted(_)))
    ));
    let known = w.board.last_seq(1);
    for t in 32..36 {
        w.publish_state(1, state_at(t as f32 / 4.0));
        let out = tick(&mut sim, &mut w, t);
        assert!(out.is_empty(), "an event is sent once: {out:?}");
    }

    w.teleport(1, 0, v3(12.0, 8.0), "realm-a");
    let out = tick(&mut sim, &mut w, 36);
    assert!(
        out.iter().any(|m| matches!(
            &m.message.message,
            Some(server_message::Message::Teleported(_))
        )),
        "{out:?}"
    );
    for t in 37..41 {
        w.publish_state(1, state_at(t as f32 / 4.0));
        let out = tick(&mut sim, &mut w, t);
        assert!(out.is_empty(), "an event is sent once: {out:?}");
    }

    w.peers.get_mut(&0).unwrap().request_resync(1, known);
    let out = tick(&mut sim, &mut w, 41);
    assert!(
        matches!(
            out.as_slice(),
            [only] if matches!(&only.message.message, Some(server_message::Message::PlayerStateFull(_)))
        ),
        "a resync is answered: {out:?}"
    );
}

#[test]
fn a_link_that_is_behind_every_other_tick_gets_positions_of_every_tier() {
    let subjects = [(1, 19), (2, 18), (3, 14)];
    // The far tiers are due on even ticks; a free odd tick makes up for the one before it.
    for (held, expected) in [(0, [20, 19, 9]), (1, [20, 20, 10])] {
        let mut w = World::new();
        w.connect(0, "0xobserver");
        w.teleport(0, 20, v3(8.0, 8.0), "realm-a");
        for (id, parcel) in subjects {
            w.connect(id, &format!("0x{id:040x}"));
            w.teleport(id, parcel, v3(8.0, 8.0), "realm-a");
        }
        w.peers.retain(|id, _| *id == 0);
        let mut sim = PeerSimulation::new(&[50, 100, 200], false);
        tick(&mut sim, &mut w, 4);
        let tiers = subjects.map(|(id, _)| sim.observer_views[&0][&id].last_sent_tier.value());
        assert_eq!(tiers, [0, 1, 2]);

        let mut sent = [0; 3];
        for t in 5..45 {
            for (id, parcel) in subjects {
                let state = PlayerState {
                    parcel_index: parcel,
                    ..state_at(6.0 + t as f32 / 16.0)
                };
                w.publish_state(id, state);
            }
            w.peers.get_mut(&0).unwrap().link_behind = t % 2 == held;
            for out in tick(&mut sim, &mut w, t) {
                if let Some(server_message::Message::PlayerStateDelta(delta)) = &out.message.message
                {
                    sent[delta.subject_id as usize - 1] += 1;
                }
            }
        }
        assert_eq!(sent, expected, "held when the tick is {held} modulo 2");
    }
}
