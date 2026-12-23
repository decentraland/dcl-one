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

/// Runs the client: why it ended, if it did within `limit`, and how many peers joined.
fn connect(address: String, limit: Duration) -> (Option<anyhow::Error>, usize) {
    let (sender, mut updates) = tokio::sync::mpsc::unbounded_channel();
    let client = websocket_room_handler(
        Entity::PLACEHOLDER,
        address,
        wallet(),
        positions(),
        sender,
        ConnectionHealth::default(),
        FAST,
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
