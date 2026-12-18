//! A subject's own time on the wire: the server maps `PlayerStateInput.sample_ms` onto its clock
//! and every observer reads that time wherever the wire carries the time of one of the subject's
//! states. No protocol feature: an observer reads `server_tick` as it always has.
use super::*;

use crate::protocol::pulse::decentraland::pulse::EmoteStart;
use crate::pulse::simulation::OutgoingMessage;

const SENDER: u32 = 1;
/// An observer that set no protocol feature.
const PLAIN: u32 = 0;
/// An observer that reads the scene-driven animation.
const ANIMATED: u32 = 2;

fn input_at(x: f32, sample_ms: Option<u32>) -> Vec<u8> {
    let mut state = valid_state(0);
    state.set_position_x_f(x);
    client_msg(client_message::Message::Input(PlayerStateInput {
        state: Some(state),
        sample_ms,
    }))
}

fn emote_start(x: f32, duration_ms: u32) -> Vec<u8> {
    let mut state = valid_state(0);
    state.set_position_x_f(x);
    client_msg(client_message::Message::EmoteStart(EmoteStart {
        emote_id: "urn:decentraland:off-chain:base-emotes:wave".into(),
        duration_ms: Some(duration_ms),
        player_state: Some(state),
        mask: None,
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

/// The sender and both observers in one realm, already holding each other.
fn observed() -> PulseServer {
    let mut srv = PulseServer::with_config(4, 20, &[50], true);
    for peer in [PLAIN, SENDER, ANIMATED] {
        authed(&mut srv, peer, &format!("wallet-{peer}"));
        teleport_in(&mut srv, peer, 1000);
    }
    srv.peers.get_mut(&ANIMATED).unwrap().features = FEATURE_SCENE_ANIMATION;
    srv.simulate(1050);
    srv
}

/// The time of the sender's state `message` carries to `observer`, if it is one.
fn tick_to(out: &[OutgoingMessage], observer: u32) -> Vec<(&'static str, u32)> {
    out.iter()
        .filter(|m| m.target == observer)
        .filter_map(|m| match &m.message.message {
            Some(server_message::Message::PlayerStateDelta(d)) if d.subject_id == SENDER => {
                Some(("delta", d.server_tick))
            }
            Some(server_message::Message::PlayerStateFull(f)) if f.subject_id == SENDER => {
                Some(("full", f.server_tick))
            }
            Some(server_message::Message::Teleported(t)) if t.subject_id == SENDER => {
                Some(("teleport", t.server_tick))
            }
            Some(server_message::Message::EmoteStarted(e)) if e.subject_id == SENDER => {
                Some(("emote started", e.server_tick))
            }
            Some(server_message::Message::EmoteStopped(e)) if e.subject_id == SENDER => {
                Some(("emote stopped", e.server_tick))
            }
            _ => None,
        })
        .collect()
}

fn delta_tick(out: &[OutgoingMessage], observer: u32) -> Option<u32> {
    tick_to(out, observer)
        .into_iter()
        .find_map(|(kind, tick)| (kind == "delta").then_some(tick))
}

/// A slower input is drawn when its sender sampled it, for every observer: one that asked for
/// nothing reads it as one that reads the scene animation does.
#[test]
fn every_observer_reads_when_the_sender_sampled_the_state() {
    let mut srv = observed();

    // The first timed input fixes the clocks' offset: it is placed at its arrival.
    srv.dispatch(SENDER, 0, &input_at(8.0, Some(100)), 0, 1100);
    let out = srv.simulate(1150);
    assert_eq!(delta_tick(&out, PLAIN), Some(1100));
    assert_eq!(delta_tick(&out, ANIMATED), Some(1100));

    // Sampled 100 ms later, arrived 190 ms later: 90 ms slower than the first.
    srv.dispatch(SENDER, 0, &input_at(9.0, Some(200)), 0, 1290);
    let out = srv.simulate(1300);
    assert_eq!(delta_tick(&out, PLAIN), Some(1200));
    assert_eq!(delta_tick(&out, ANIMATED), Some(1200));
    // The server's own time of the state stays its arrival.
    assert_eq!(srv.board.try_read(SENDER).unwrap().server_tick, 1290);

    // Placed no more than the window before its arrival: 250 ms, not 600.
    srv.dispatch(SENDER, 0, &input_at(10.0, Some(300)), 0, 1900);
    let out = srv.simulate(1950);
    assert_eq!(delta_tick(&out, PLAIN), Some(1900 - 250));
}

/// A sender that sends no time keeps its arrival time.
#[test]
fn an_input_without_a_time_keeps_its_arrival() {
    let mut srv = observed();
    srv.dispatch(SENDER, 0, &input_at(8.0, None), 0, 1100);
    srv.simulate(1150);
    srv.dispatch(SENDER, 0, &input_at(9.0, None), 0, 1290);
    let out = srv.simulate(1300);
    assert_eq!(delta_tick(&out, PLAIN), Some(1290));
    assert_eq!(srv.board.try_read(SENDER).unwrap().sample_tick, 1290);
}

/// A joining observer is sent the subject's state at its own time too.
#[test]
fn a_joining_observer_reads_the_full_state_at_the_senders_time() {
    let mut srv = observed();
    srv.dispatch(SENDER, 0, &input_at(8.0, Some(100)), 0, 1100);
    srv.dispatch(SENDER, 0, &input_at(9.0, Some(200)), 0, 1260);
    srv.simulate(1300);

    let peer = 3;
    authed(&mut srv, peer, "wallet-3");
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
    assert_eq!(joined, Some(1200));
}

/// `sample_ms` is not part of the state: a repeat sampled later is no news, and it still times
/// the sender's clock.
#[test]
fn a_repeat_that_differs_only_in_its_time_changes_nothing() {
    let mut srv = observed();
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

/// A teleport starts the sender's clock afresh: the first input after it is placed at its
/// arrival, and no state goes before the teleport's.
#[test]
fn a_teleport_starts_the_senders_clock_afresh() {
    let mut srv = observed();
    srv.dispatch(SENDER, 0, &input_at(8.0, Some(100)), 0, 1100);
    srv.dispatch(SENDER, 0, &input_at(9.0, Some(200)), 0, 1300);
    assert_eq!(srv.board.try_read(SENDER).unwrap().sample_tick, 1200);
    teleport_in(&mut srv, SENDER, 1400);
    // The teleport went over the same uplink as the last input: placed as late as it was.
    assert_eq!(srv.board.try_read(SENDER).unwrap().sample_tick, 1300);
    let out = srv.simulate(1450);
    assert_eq!(tick_to(&out, PLAIN), [("teleport", 1300)]);
    // 200 ms slower than the first input before the teleport: a new clock, at its arrival.
    srv.dispatch(SENDER, 0, &input_at(8.0, Some(300)), 0, 1600);
    assert_eq!(srv.board.try_read(SENDER).unwrap().sample_tick, 1600);
}

/// Emote events carry a full state that observers put on the subject's timeline with its deltas,
/// so they read the same clock: an emote stamped at its arrival between deltas stamped when they
/// were sampled would put the next delta before it. The emote's own timer keeps arrival time.
#[test]
fn emote_events_and_deltas_share_the_subjects_clock() {
    let mut srv = observed();
    srv.dispatch(SENDER, 0, &input_at(8.0, Some(100)), 0, 1100);
    // 80 ms slower than the first.
    srv.dispatch(SENDER, 0, &input_at(9.0, Some(200)), 0, 1280);
    srv.simulate(1300);

    // An emote goes reliably and carries no time: placed as late as the last input came.
    srv.dispatch(SENDER, 0, &emote_start(9.0, 500), 0, 1310);
    let out = srv.simulate(1350);
    assert_eq!(tick_to(&out, PLAIN), [("emote started", 1230)]);
    assert_eq!(tick_to(&out, ANIMATED), [("emote started", 1230)]);

    // Sampled 100 ms after the last input, as slow: after the emote on the same clock.
    srv.dispatch(SENDER, 0, &input_at(10.0, Some(300)), 0, 1380);
    let out = srv.simulate(1400);
    assert_eq!(delta_tick(&out, PLAIN), Some(1300));

    // The emote ends 500 ms after it arrived, by the server's clock, not 500 ms after 1230.
    assert!(tick_to(&srv.simulate(1750), PLAIN).is_empty());
    let out = srv.simulate(1810);
    let stopped = tick_to(&out, PLAIN);
    assert_eq!(stopped, [("emote stopped", 1810 - 80)]);
}

/// An observer that comes into view while the emote plays is told the same start as one that
/// saw it begin, whatever the sender's latest input: one emote has one start.
#[test]
fn a_late_observer_is_told_the_same_emote_start() {
    let mut srv = observed();
    srv.dispatch(SENDER, 0, &input_at(8.0, Some(100)), 0, 1100);
    // 80 ms slower than the first.
    srv.dispatch(SENDER, 0, &input_at(9.0, Some(200)), 0, 1280);
    srv.dispatch(SENDER, 0, &emote_start(9.0, 5_000), 0, 1310);
    let out = srv.simulate(1350);
    assert_eq!(tick_to(&out, PLAIN), [("emote started", 1230)]);
    // The next input comes as fast as the first: no longer placed early.
    srv.dispatch(SENDER, 0, &input_at(10.0, Some(400)), 0, 1400);
    srv.simulate(1450);

    let peer = 3;
    authed(&mut srv, peer, "wallet-3");
    teleport_in(&mut srv, peer, 1460);
    let out = srv.simulate(1500);
    assert_eq!(tick_to(&out, peer), [("emote started", 1230)]);
}

/// A subject's states never go back in time, nor share a time: an observer that drops a state no
/// newer than the one it holds keeps each of them.
#[test]
fn a_subjects_states_never_go_back_nor_repeat_a_time() {
    let mut srv = observed();
    srv.dispatch(SENDER, 0, &input_at(8.0, Some(100)), 0, 1100);
    // 200 ms slower than the first, then sampled at the same moment and as slow: the window
    // places it before the first, so it goes just after.
    srv.dispatch(SENDER, 0, &input_at(9.0, Some(100)), 0, 1300);
    assert_eq!(srv.board.try_read(SENDER).unwrap().sample_tick, 1101);
    srv.dispatch(SENDER, 0, &input_at(10.0, Some(101)), 0, 1301);
    assert_eq!(srv.board.try_read(SENDER).unwrap().sample_tick, 1102);
}
