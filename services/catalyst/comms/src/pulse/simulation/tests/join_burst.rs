//! What one observer is sent at once in the most crowded realm the player limit allows.

use super::*;
use crate::pulse::hardening::RESYNC_BURST;
use crate::pulse::server::{DEFAULT_MAX_PEERS, FEATURE_SCENE_ANIMATION};
use crate::pulse::snapshot::{EmoteInput, SceneContentTable};
use crate::pulse::transport::host::{MAX_PEER_QUEUED_BYTES, PACKET_OVERHEAD};
use crate::pulse::transport::webtransport::framing::STREAM_HEADER_SIZE;
use crate::pulse::transport::webtransport::host::MAX_SESSION_QUEUED_BYTES;
use crate::pulse::transport::webtransport::quic::{
    DATAGRAM_SEND_BUFFER, QUEUED_DATAGRAM_OVERHEAD, QUEUED_FRAME_OVERHEAD,
};

/// Everyone else, when one player joins the last free place.
const CROWD: u32 = DEFAULT_MAX_PEERS as u32 - 1;
const REALM: &str = "a-world-with-a-rather-long-name.dcl.eth";

const _: () = assert!(RESYNC_BURST >= CROWD);

/// A state with every field set, playing the clip registered under index 1.
fn full_state() -> PlayerState {
    PlayerState {
        parcel_index: 0,
        position_x: spec::POSITION_X.encode(8.0),
        position_y: spec::POSITION_Y.encode(50.0),
        position_z: spec::POSITION_Z.encode(8.0),
        velocity_x: spec::VELOCITY_X.encode(7.0),
        velocity_y: spec::VELOCITY_Y.encode(-7.0),
        velocity_z: spec::VELOCITY_Z.encode(7.0),
        rotation_y: spec::ROTATION_Y.encode(300.0),
        movement_blend: spec::MOVEMENT_BLEND.encode(2.0),
        slide_blend: spec::SLIDE_BLEND.encode(1.0),
        state_flags: 0xff,
        glide_state: 1,
        jump_count: 2,
        head_yaw: Some(spec::HEAD_YAW.encode(170.0)),
        head_pitch: Some(spec::HEAD_PITCH.encode(80.0)),
        scene_animation: Some(SceneAnimation {
            clip: Some(1),
            speed: Some(spec::SCENE_ANIMATION_SPEED.max_code()),
            transition_seconds: Some(spec::SCENE_ANIMATION_TRANSITION.max_code()),
            flags: Some(1),
            tilt_pitch: Some(spec::SCENE_ANIMATION_TILT.max_code()),
            tilt_roll: Some(spec::SCENE_ANIMATION_TILT.max_code()),
            ..Default::default()
        }),
        ..Default::default()
    }
}

/// The player limit filled, everyone in one parcel. Player 0 has just joined and has been sent
/// nothing yet.
fn largest_crowd() -> World {
    let mut w = World::sized(DEFAULT_MAX_PEERS);
    let mut files = SceneContentTable::default();
    for id in 1..=CROWD {
        w.board.set_active(id);
        w.identity.set(id, format!("0x{id:040x}"));
        w.profiles.set(id, 1_000);
        // Each plays a clip and an emote of its own, named as long as real ones.
        let file = files.intern(&format!("bafkrei{id:052}"), &format!("bafybei{id:052}"));
        assert!(w.board.scene_content_mut(id).register(1, file));
        let emote = EmoteInput {
            emote_id: format!("urn:decentraland:matic:collections-v2:0x{id:040x}:12:{id:078}"),
            duration_ms: Some(5_000),
            start_tick: None,
            mask: Some(1),
        };
        for (emote, realm) in [(None, Some(REALM)), (Some(emote), None)] {
            PeerSnapshotPublisher {
                board: &mut w.board,
                grids: &mut w.grid,
                encoder: &w.encoder,
            }
            .publish_from_player_state(id, 1_000_000_000, &full_state(), emote, realm);
        }
    }
    w.connect(0, "0xobserver");
    w.peers.get_mut(&0).unwrap().features = FEATURE_SCENE_ANIMATION;
    w.teleport(0, 0, v3(8.0, 8.0), REALM);
    w
}

#[test]
fn joining_the_largest_crowd_takes_less_than_half_a_queue() {
    let mut w = largest_crowd();
    let burst = tick(&mut PeerSimulation::new(&[50, 100, 200], false), &mut w, 4);

    // A key, a join and an emote for each.
    assert_eq!(burst.len(), 3 * CROWD as usize);
    assert!(burst.iter().all(|m| m.mode == PacketMode::Reliable));
    let payload: usize = burst.iter().map(|m| m.message.encoded_len()).sum();
    let web = STREAM_HEADER_SIZE + QUEUED_FRAME_OVERHEAD;
    for (overhead, limit) in [
        (web, MAX_SESSION_QUEUED_BYTES),
        (PACKET_OVERHEAD, MAX_PEER_QUEUED_BYTES),
    ] {
        let queued = payload + burst.len() * overhead;
        assert!(queued < limit / 2, "{queued} of {limit}");
    }
}

/// [`full_state`] with every field a delta carries changed, to values as long as they get.
fn moved_state() -> PlayerState {
    PlayerState {
        position_x: spec::POSITION_X.encode(15.0),
        position_y: spec::POSITION_Y.encode(150.0),
        position_z: spec::POSITION_Z.encode(15.0),
        velocity_x: spec::VELOCITY_X.encode(-50.0),
        velocity_y: spec::VELOCITY_Y.encode(-50.0),
        velocity_z: spec::VELOCITY_Z.encode(-50.0),
        rotation_y: spec::ROTATION_Y.encode(200.0),
        movement_blend: spec::MOVEMENT_BLEND.encode(3.0),
        slide_blend: spec::SLIDE_BLEND.encode(0.5),
        state_flags: 0x7fff,
        glide_state: 2,
        jump_count: 100_000,
        head_yaw: Some(spec::HEAD_YAW.encode(350.0)),
        head_pitch: Some(spec::HEAD_PITCH.encode(350.0)),
        point_at_x: Some(spec::POINT_AT_X.max_code()),
        point_at_y: Some(spec::POINT_AT_Y.max_code()),
        point_at_z: Some(spec::POINT_AT_Z.max_code()),
        ..full_state()
    }
}

#[test]
fn a_tick_in_which_everyone_moves_fits_the_datagram_buffer() {
    let mut w = largest_crowd();
    let mut simulation = PeerSimulation::new(&[50, 100, 200], false);
    tick(&mut simulation, &mut w, 4);
    for id in 1..=CROWD {
        w.publish_state_at(id, 1_000_000_050, moved_state());
    }

    let sent = tick(&mut simulation, &mut w, 8);

    let mut positions = 0;
    let mut queued = 0;
    for out in sent {
        if out.mode != PacketMode::UnreliableSequenced {
            continue;
        }
        let Some(server_message::Message::PlayerStateDelta(mut delta)) =
            out.message.message.clone()
        else {
            panic!("not one datagram for each player: {:?}", out.message);
        };
        // As long as they get, and a parcel crossed.
        delta.baseline_seq = u32::MAX;
        delta.new_seq = u32::MAX;
        delta.server_tick = u32::MAX;
        delta.parcel_index = Some(w.encoder.max_index_exclusive());
        positions += 1;
        let message = ServerMessage {
            message: Some(server_message::Message::PlayerStateDelta(delta)),
        };
        queued += message.encoded_len() + QUEUED_DATAGRAM_OVERHEAD;
    }
    assert_eq!(positions, CROWD);
    assert!(
        queued <= DATAGRAM_SEND_BUFFER,
        "{queued} of {DATAGRAM_SEND_BUFFER}"
    );
}
