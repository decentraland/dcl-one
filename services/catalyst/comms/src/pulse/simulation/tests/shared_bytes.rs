//! What each peer is sent, byte for byte and in order, and how often a message is encoded.

use super::*;
use crate::pulse::server::{
    FEATURE_DELTA_BATCH, FEATURE_DELTA_BATCH_BASELINE, FEATURE_DELTA_BATCH_DICTIONARY,
};
use sha2::{Digest, Sha256};

#[test]
fn one_delta_for_many_peers_is_encoded_once() {
    let mut w = World::new();
    for id in 0..10 {
        w.connect(id, &format!("0x{id}"));
        w.teleport(id, 0, v3(8.0, 8.0), "realm-a");
    }
    let mut sim = PeerSimulation::new(&[50, 100, 200], false);
    tick(&mut sim, &mut w, 1);
    w.input(0, 0, v3(9.0, 8.0));

    let out = tick(&mut sim, &mut w, 2);
    assert_eq!(out.len(), 9);
    let bytes: Vec<_> = out.iter().map(|m| m.message.bytes()).collect();
    for sent in &bytes {
        assert_eq!(sent.as_ptr(), bytes[0].as_ptr(), "encoded once more");
        assert_eq!(sent[..], out[0].message.encode_to_vec());
    }
}

const CROWD: u32 = 6;

/// The realm of a peer and what its client understands. A crowd that takes each delta alone, and
/// a pair for each batch format: a peer that sees one other gets its messages in a fixed order.
fn client(id: u32) -> (String, u32) {
    let pair = id.saturating_sub(CROWD) / 2;
    match pair {
        _ if id < CROWD => ("crowd".into(), 0),
        0 => ("pair-0".into(), FEATURE_DELTA_BATCH),
        1 => ("pair-1".into(), FEATURE_DELTA_BATCH_BASELINE),
        _ => ("pair-2".into(), FEATURE_DELTA_BATCH_DICTIONARY),
    }
}

fn subject(sent: &OutgoingMessage) -> u32 {
    use server_message::Message;
    match sent.message.message.as_ref().unwrap() {
        Message::PlayerStateDelta(m) => m.subject_id,
        Message::PlayerStateFull(m) => m.subject_id,
        Message::PlayerJoined(m) => m.state.as_ref().unwrap().subject_id,
        Message::PlayerLeft(m) => m.subject_id,
        Message::Teleported(m) => m.subject_id,
        other => panic!("not for the crowd: {other:?}"),
    }
}

/// Peers walk, jump to another parcel, ask for resyncs, change realm and come back.
#[test]
fn every_peer_gets_the_same_bytes_in_the_same_order() {
    const PEERS: u32 = CROWD + 6;
    let mut w = World::new();
    for id in 0..PEERS {
        let (realm, features) = client(id);
        w.connect(id, &format!("0x{id}"));
        w.teleport(id, (id % 5).cast_signed(), v3(8.0, 8.0), &realm);
        w.peers.get_mut(&id).unwrap().features = features;
    }
    let mut sim = PeerSimulation::new(&[50, 100, 200], true);
    let mut digest = Sha256::new();
    let mut messages = 0;
    for at in 1..=60 {
        for id in 0..PEERS {
            let parcel = (id % 5).cast_signed();
            match (at + id) % 15 {
                3 => w.teleport(id, parcel, v3(4.0, 4.0), &client(id).0),
                7 => {
                    let subject = if id < CROWD { (id + 1) % CROWD } else { id ^ 1 };
                    let known = w.board.last_seq(subject).saturating_sub(id % 4);
                    let peer = w.peers.get_mut(&id).unwrap();
                    peer.request_resync(subject, known);
                }
                // Stands still.
                9 | 10 => {}
                _ => w.input(id, parcel, v3(((at * 3 + id) % 160) as f32 / 10.0, 8.0)),
            }
        }
        match at {
            30 => w.teleport(5, 0, v3(8.0, 8.0), "elsewhere"),
            40 => w.teleport(5, 0, v3(8.0, 8.0), "crowd"),
            _ => {}
        }
        // Peers are visited in no fixed order, and so are the players around each.
        let mut out = tick(&mut sim, &mut w, at);
        out.sort_by_key(|sent| {
            let crowd = sent.target < CROWD;
            (sent.target, crowd.then(|| subject(sent)))
        });
        for sent in out {
            messages += 1;
            let bytes = sent.message.bytes();
            digest.update([sent.mode as u8]);
            digest.update(sent.target.to_le_bytes());
            digest.update(bytes.len().to_le_bytes());
            digest.update(bytes);
        }
    }
    // A change that means to alter what is sent updates this reference.
    assert_eq!(
        (messages, hex::encode(digest.finalize()).as_str()),
        (
            1288,
            "3e7cc16a846dd049229d8882f4bd65ee1415dc475dec5c954a2fb4aadbec13c9"
        ),
        "what peers are sent changed"
    );
}
