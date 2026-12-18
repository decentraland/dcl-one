//! A subject's own time on the wire: the server maps `PlayerStateInput.sample_ms` onto its clock
//! and an observer with the sender-time bit reads that time where the wire carries a state's time.
use super::*;

use crate::pulse::simulation::OutgoingMessage;

const SENDER: u32 = 1;
/// Reads the subject at its own time.
const TIMED: u32 = 0;
/// Reads it at arrival time, as every observer did before the bit.
const PLAIN: u32 = 2;

fn input_at(x: f32, sample_ms: Option<u32>) -> Vec<u8> {
    let mut state = valid_state(0);
    state.set_position_x_f(x);
    client_msg(client_message::Message::Input(PlayerStateInput {
        state: Some(state),
        sample_ms,
    }))
}

fn teleport_in(srv: &mut PulseServer, peer: u32, now: u32) {
    srv.dispatch(
        peer,
        0,
        &client_msg(client_message::Message::Teleport(teleport_request(
            0, "realm",
        ))),
        0,
        now,
    );
}

/// The sender and both observers in one realm, already holding each other, on a server offering
/// `features`.
fn observed(features: u32) -> PulseServer {
    let mut srv = PulseServer::with_config(4, 20, &[50], true);
    srv.features = features;
    for peer in [TIMED, SENDER, PLAIN] {
        authed(&mut srv, peer, &format!("wallet-{peer}"));
        teleport_in(&mut srv, peer, 1000);
    }
    srv.peers.get_mut(&TIMED).unwrap().features = FEATURE_SENDER_TIME;
    srv.simulate(1050);
    srv
}

/// The `server_tick` of the delta `observer` was sent for the sender.
fn delta_tick(out: &[OutgoingMessage], observer: u32) -> Option<u32> {
    out.iter().find_map(|m| match &m.message.message {
        Some(server_message::Message::PlayerStateDelta(d))
            if m.target == observer && d.subject_id == SENDER =>
        {
            Some(d.server_tick)
        }
        _ => None,
    })
}

#[test]
fn the_bit_is_off_unless_the_server_offers_it() {
    assert_eq!(FEATURE_SENDER_TIME, 1 << 6);
    assert_eq!(SERVER_FEATURES & FEATURE_SENDER_TIME, 0);
    assert_eq!(PulseServer::new().features, SERVER_FEATURES);
}

#[tokio::test]
async fn a_server_that_offers_the_bit_grants_it_and_states_it() {
    let mut srv = PulseServer::new();
    srv.features |= FEATURE_SENDER_TIME;
    srv.peers
        .insert(1, PeerState::new(PeerConnectionState::PendingAuth, 0));
    let (base, _wallet, now_ms) = signed_handshake_request().await;
    let mut msg = ClientMessage::decode(&base[..]).unwrap();
    if let Some(client_message::Message::Handshake(h)) = msg.message.as_mut() {
        h.protocol_features = FEATURE_SCENE_ANIMATION | FEATURE_SENDER_TIME;
    }
    match srv.dispatch(1, channel::RELIABLE, &msg.encode_to_vec(), now_ms, 0) {
        Action::Authenticated { features, .. } => {
            assert_eq!(features, FEATURE_SCENE_ANIMATION | FEATURE_SENDER_TIME)
        }
        other => panic!("expected Authenticated, got {other:?}"),
    }
}

/// A slower input is drawn when its sender sampled it for an observer with the bit, and when it
/// arrived for one without.
#[test]
fn an_observer_with_the_bit_reads_when_the_sender_sampled_the_state() {
    let mut srv = observed(SERVER_FEATURES | FEATURE_SENDER_TIME);

    // The first timed input fixes the clocks' offset: it is placed at its arrival.
    srv.dispatch(SENDER, 0, &input_at(8.0, Some(100)), 0, 1100);
    let out = srv.simulate(1150);
    assert_eq!(delta_tick(&out, TIMED), Some(1100));
    assert_eq!(delta_tick(&out, PLAIN), Some(1100));

    // Sampled 100 ms later, arrived 190 ms later: 90 ms slower than the first.
    srv.dispatch(SENDER, 0, &input_at(9.0, Some(200)), 0, 1290);
    let out = srv.simulate(1300);
    assert_eq!(delta_tick(&out, TIMED), Some(1200));
    assert_eq!(delta_tick(&out, PLAIN), Some(1290));
    assert_eq!(srv.board.try_read(SENDER).unwrap().server_tick, 1290);

    // A state no slower than the window allows: placed 250 ms before its arrival, not 600.
    srv.dispatch(SENDER, 0, &input_at(10.0, Some(300)), 0, 1900);
    let out = srv.simulate(1950);
    assert_eq!(delta_tick(&out, TIMED), Some(1900 - 250));
    assert_eq!(delta_tick(&out, PLAIN), Some(1900));
}

/// A joining observer with the bit is sent the subject's state at its own time too.
#[test]
fn a_joining_observer_with_the_bit_reads_the_full_state_at_the_senders_time() {
    let mut srv = observed(SERVER_FEATURES | FEATURE_SENDER_TIME);
    srv.dispatch(SENDER, 0, &input_at(8.0, Some(100)), 0, 1100);
    srv.dispatch(SENDER, 0, &input_at(9.0, Some(200)), 0, 1260);
    srv.simulate(1300);

    for (peer, features) in [(3, FEATURE_SENDER_TIME), (3, 0)] {
        srv.peers.remove(&peer);
        srv.board.clear_active(peer);
        authed(&mut srv, peer, "wallet-3");
        srv.peers.get_mut(&peer).unwrap().features = features;
        teleport_in(&mut srv, peer, 1310);
        let out = srv.simulate(1350);
        let joined = out.iter().find_map(|m| match &m.message.message {
            Some(server_message::Message::PlayerJoined(j))
                if m.target == peer && j.state.as_ref()?.subject_id == SENDER =>
            {
                j.state.as_ref().map(|s| s.server_tick)
            }
            _ => None,
        });
        let expected = if features == 0 { 1260 } else { 1200 };
        assert_eq!(joined, Some(expected), "features {features:#x}");
    }
}

/// `sample_ms` is not part of the state: a repeat sampled later is no news, and it still times
/// the sender's clock.
#[test]
fn a_repeat_that_differs_only_in_its_time_changes_nothing() {
    let mut srv = observed(SERVER_FEATURES | FEATURE_SENDER_TIME);
    srv.dispatch(SENDER, 0, &input_at(8.0, Some(100)), 0, 1150);
    let seq = srv.board.last_seq(SENDER);
    assert_eq!(
        srv.dispatch(SENDER, 0, &input_at(8.0, Some(200)), 0, 1200),
        Action::Ignore
    );
    assert_eq!(srv.board.last_seq(SENDER), seq);
    // The repeat came 50 ms faster than the first and is the fastest now: the next input, as
    // slow as the first, is placed 50 ms before its arrival.
    srv.dispatch(SENDER, 0, &input_at(9.0, Some(250)), 0, 1300);
    assert_eq!(srv.board.try_read(SENDER).unwrap().sample_tick, 1250);
}

/// A server that does not offer the bit reads no `sample_ms`: every state keeps its arrival, even
/// for an observer that holds the bit.
#[test]
fn a_server_without_the_bit_keeps_arrival_time() {
    let mut srv = observed(SERVER_FEATURES);
    srv.dispatch(SENDER, 0, &input_at(8.0, Some(100)), 0, 1100);
    srv.simulate(1150);
    srv.dispatch(SENDER, 0, &input_at(9.0, Some(200)), 0, 1290);
    let out = srv.simulate(1300);
    assert_eq!(delta_tick(&out, TIMED), Some(1290));
    assert_eq!(srv.board.try_read(SENDER).unwrap().sample_tick, 1290);
}

/// A teleport starts the sender's clock afresh: the first input after it is placed at its
/// arrival, and no state goes before the teleport's.
#[test]
fn a_teleport_starts_the_senders_clock_afresh() {
    let mut srv = observed(SERVER_FEATURES | FEATURE_SENDER_TIME);
    srv.dispatch(SENDER, 0, &input_at(8.0, Some(100)), 0, 1100);
    srv.dispatch(SENDER, 0, &input_at(9.0, Some(200)), 0, 1300);
    assert_eq!(srv.board.try_read(SENDER).unwrap().sample_tick, 1200);
    teleport_in(&mut srv, SENDER, 1400);
    assert_eq!(srv.board.try_read(SENDER).unwrap().sample_tick, 1300);
    // 200 ms slower than the first input before the teleport: a new clock, at its arrival.
    srv.dispatch(SENDER, 0, &input_at(8.0, Some(300)), 0, 1600);
    assert_eq!(srv.board.try_read(SENDER).unwrap().sample_tick, 1600);
}
