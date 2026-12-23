//! The room's socket when its server pings, or stops answering without closing it.

use std::{net::TcpStream, sync::mpsc, time::Duration};

use dcl_component::proto_components::kernel::comms::rfc5::{WsPeerJoin, WsWelcome};
use tungstenite::WebSocket;

use super::*;
use crate::liveness::test_server::{
    answer_pings, assert_gave_up, ended, positions, server, upgrade, wallet, A_WHILE, FAST, PLENTY,
};

fn send(socket: &mut WebSocket<TcpStream>, message: ws_packet::Message) {
    let packet = WsPacket {
        message: Some(message),
    };
    socket.send(packet.encode_to_vec().into()).unwrap();
}

/// Pings with and without a payload.
fn ping(socket: &mut WebSocket<TcpStream>) {
    for payload in [Vec::new(), b"ping".to_vec()] {
        socket.send(tungstenite::Message::Ping(payload)).unwrap();
    }
}

fn admit(stream: TcpStream) -> WebSocket<TcpStream> {
    let mut socket = upgrade(stream, "rfc5");
    socket.read().unwrap();
    ping(&mut socket);
    send(
        &mut socket,
        ws_packet::Message::ChallengeMessage(WsChallengeRequired {
            challenge_to_sign: "dcl-test".to_owned(),
            already_connected: false,
        }),
    );
    while !socket.read().unwrap().is_binary() {}
    send(
        &mut socket,
        ws_packet::Message::WelcomeMessage(WsWelcome {
            alias: 1,
            peer_identities: Default::default(),
        }),
    );
    socket
}

/// More than the buffers of a socket hold, so that sending it needs a server that reads.
fn flood() -> Receiver<NetworkMessage> {
    let (sender, receiver) = tokio::sync::mpsc::channel(1);
    std::thread::spawn(move || {
        let scene = rfc4::Packet {
            message: Some(rfc4::packet::Message::Scene(rfc4::Scene {
                data: vec![0; 8 << 20],
                ..Default::default()
            })),
            protocol_version: 100,
        };
        while sender
            .blocking_send(NetworkMessage::reliable(&scene))
            .is_ok()
        {}
    });
    receiver
}

/// Runs the client: why it ended, if it did within `limit`, and how many peers joined.
fn connect(address: String, limit: Duration) -> (Option<anyhow::Error>, usize) {
    connect_sending(positions(), address, FAST, limit)
}

fn connect_sending(
    messages: Receiver<NetworkMessage>,
    address: String,
    liveness: Liveness,
    limit: Duration,
) -> (Option<anyhow::Error>, usize) {
    let (sender, mut updates) = tokio::sync::mpsc::unbounded_channel();
    let client = websocket_room_handler(
        Entity::PLACEHOLDER,
        address,
        wallet(),
        messages,
        sender,
        ConnectionHealth::default(),
        liveness,
    );
    let ended = ended(client, limit);
    (
        ended,
        std::iter::from_fn(|| updates.try_recv().ok()).count(),
    )
}

#[test]
fn pings_from_the_server_keep_the_room() {
    let address = server(|stream| {
        let mut socket = admit(stream);
        ping(&mut socket);
        send(
            &mut socket,
            ws_packet::Message::PeerJoinMessage(WsPeerJoin {
                alias: 2,
                address: format!("0x{}", "02".repeat(20)),
            }),
        );
        std::thread::sleep(PLENTY);
    });
    let (ended, joined) = connect(address, A_WHILE);
    assert!(ended.is_none(), "{ended:?}");
    assert_eq!(joined, 1);
}

#[test]
fn a_server_that_vanishes_is_given_up() {
    let address = server(|stream| {
        let mut socket = admit(stream);
        answer_pings(&mut socket, 2);
        std::thread::sleep(PLENTY * 2);
    });
    assert_gave_up(connect(address, PLENTY).0);
}

#[test]
fn a_server_that_vanishes_during_a_send_is_given_up() {
    // at once, or after some frames while the send already waits
    for frames in [0, 5] {
        let address = server(move |stream| {
            let mut socket = admit(stream);
            answer_pings(&mut socket, 2);
            for _ in 0..frames {
                std::thread::sleep(FAST.ping_interval);
                ping(&mut socket);
            }
            std::thread::sleep(PLENTY * 2);
        });
        assert_gave_up(connect_sending(flood(), address, FAST, PLENTY).0);
    }
}

#[test]
fn a_server_slow_to_read_gets_its_time_for_the_ping_after() {
    let liveness = Liveness {
        answer: Duration::from_secs(5),
        ..FAST
    };
    let address = server(|stream| {
        let mut socket = admit(stream);
        answer_pings(&mut socket, 2);
        std::thread::sleep(Duration::from_secs(4));
        while !socket.read().unwrap().is_ping() {}
        // too late for a ping due when the send got stuck
        std::thread::sleep(Duration::from_secs(3));
        answer_pings(&mut socket, u32::MAX);
    });
    let ended = connect_sending(flood(), address, liveness, Duration::from_secs(10)).0;
    assert!(ended.is_none(), "{ended:?}");
}

#[test]
fn a_server_that_only_answers_pings_is_kept() {
    let (sender, pings) = mpsc::channel();
    let address = server(move |stream| {
        let mut socket = admit(stream);
        loop {
            answer_pings(&mut socket, 1);
            sender.send(()).unwrap();
        }
    });
    let ended = connect(address, A_WHILE).0;
    assert!(ended.is_none(), "{ended:?}");
    assert!(pings.try_iter().count() > 3);
}

#[test]
fn a_server_that_answers_no_pings_is_kept() {
    let address = server(|stream| {
        let _socket = admit(stream);
        std::thread::sleep(PLENTY);
    });
    let ended = connect(address, A_WHILE).0;
    assert!(ended.is_none(), "{ended:?}");
}

#[test]
fn a_server_silent_in_the_handshake_is_given_up() {
    for upgraded in [false, true] {
        let address = server(move |stream| {
            let _socket = if upgraded {
                Ok(upgrade(stream, "rfc5"))
            } else {
                Err(stream)
            };
            std::thread::sleep(PLENTY * 2);
        });
        assert_gave_up(connect(address, PLENTY).0);
    }
}
