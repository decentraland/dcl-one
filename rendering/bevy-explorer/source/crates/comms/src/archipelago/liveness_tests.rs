//! The archipelago socket when its server stops answering without closing it.

use std::{
    future::Future,
    io::{Read, Write},
    net::TcpStream,
    sync::mpsc,
    time::Duration,
};

use tungstenite::{
    protocol::frame::{
        coding::{Data, OpCode},
        Frame, FrameSocket,
    },
    WebSocket,
};

use super::*;
use crate::liveness::test_server::{
    answer_pings, assert_gave_up, ended, positions, server, upgrade, wallet, A_WHILE, FAST, PLENTY,
};
use dcl_component::proto_components::kernel::comms::v3::{IslandChangedMessage, WelcomeMessage};

fn send(socket: &mut WebSocket<TcpStream>, message: server_packet::Message) {
    let packet = ServerPacket {
        request_sequence: 0,
        message: Some(message),
    };
    socket.send(packet.encode_to_vec().into()).unwrap();
}

fn admit(stream: TcpStream) -> WebSocket<TcpStream> {
    let mut socket = upgrade(stream, "archipelago");
    socket.read().unwrap();
    send(
        &mut socket,
        server_packet::Message::ChallengeResponse(ChallengeResponseMessage {
            challenge_to_sign: "dcl-test".to_owned(),
            already_connected: false,
        }),
    );
    socket.read().unwrap();
    send(
        &mut socket,
        server_packet::Message::Welcome(WelcomeMessage {
            peer_id: String::new(),
        }),
    );
    socket
}

/// Runs the client, sending its position all along: why it ended, if it did within `limit`, and
/// the island it was given.
fn connect(address: String, limit: Duration) -> (Option<anyhow::Error>, Option<StartIsland>) {
    connect_beside(address, limit, std::future::pending())
}

/// `connect`, with `beside` on the client's thread: the client stands still while it blocks.
fn connect_beside(
    address: String,
    limit: Duration,
    beside: impl Future<Output = ()>,
) -> (Option<anyhow::Error>, Option<StartIsland>) {
    let (islands, mut assigned) = tokio::sync::mpsc::channel(10);
    let client = archipelago_handler(
        Entity::PLACEHOLDER,
        0,
        address,
        wallet(),
        positions(),
        islands,
        ConnectionHealth::default(),
        FAST,
    );
    let client = async {
        pin_mut!(client, beside);
        match futures_util::future::select(client, beside).await {
            futures_util::future::Either::Left((ended, _)) => ended,
            futures_util::future::Either::Right((_, client)) => client.await,
        }
    };
    (ended(client, limit), assigned.try_recv().ok())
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
        while let Ok(frame) = socket.read() {
            if frame.is_ping() {
                sender.send(()).unwrap();
            }
            let _ = socket.flush();
        }
    });
    assert!(connect(address, A_WHILE).0.is_none());
    assert!(pings.try_iter().count() > 3);
}

/// Acknowledges the client's next request, as the connector does, if there is one before it leaves.
/// It sends no pong, which is all a page knows.
fn acknowledge(socket: &mut FrameSocket<TcpStream>) -> Option<()> {
    loop {
        let frame = socket.read(None).ok()??;
        if frame.header().opcode != OpCode::Data(Data::Binary) {
            continue;
        }
        let mask = frame.header().mask.unwrap();
        let sent = frame.payload().iter().zip(mask.iter().cycle());
        let sent: Vec<u8> = sent.map(|(byte, mask)| byte ^ mask).collect();
        let sent = ClientPacket::decode(sent.as_slice()).unwrap();
        if sent.request_sequence == 0 {
            continue;
        }
        assert!(sent.message.is_none());
        let reply = ServerPacket {
            request_sequence: sent.request_sequence,
            message: Some(server_packet::Message::Ack(Default::default())),
        };
        let reply = Frame::message(reply.encode_to_vec(), OpCode::Data(Data::Binary), true);
        return socket.send(reply).ok();
    }
}

#[test]
fn a_server_that_vanishes_is_given_up_where_no_pong_is_seen() {
    let address = server(|stream| {
        let _socket = admit(stream.try_clone().unwrap());
        let mut frames = FrameSocket::new(stream);
        for _ in 0..2 {
            acknowledge(&mut frames).unwrap();
        }
        std::thread::sleep(PLENTY * 2);
    });
    assert_gave_up(connect(address, PLENTY).0);
}

#[test]
fn a_server_that_only_acknowledges_is_kept() {
    let (sender, answered) = mpsc::channel();
    let address = server(move |stream| {
        let _socket = admit(stream.try_clone().unwrap());
        let mut frames = FrameSocket::new(stream);
        while acknowledge(&mut frames).is_some() {
            sender.send(()).unwrap();
        }
    });
    assert!(connect(address, A_WHILE).0.is_none());
    assert!(answered.try_iter().count() > 3);
}

#[test]
fn a_ping_the_client_slept_through_gets_its_time_again() {
    const SLEEP: Duration = Duration::from_secs(3);
    let (pinged, asleep) = tokio::sync::oneshot::channel();
    let address = server(move |stream| {
        let mut socket = admit(stream);
        let mut pings = 0;
        let mut pinged = Some(pinged);
        while let Ok(frame) = socket.read() {
            pings += u32::from(frame.is_ping());
            if pings == 2 {
                if let Some(pinged) = pinged.take() {
                    pinged.send(()).unwrap();
                    std::thread::sleep(SLEEP + FAST.answer / 2);
                }
            }
            let _ = socket.flush();
        }
    });
    let ended = connect_beside(address, SLEEP + A_WHILE, async {
        asleep.await.unwrap();
        std::thread::sleep(SLEEP);
    });
    assert!(ended.0.is_none(), "{:?}", ended.0);
}

#[test]
fn a_server_that_answers_no_pings_is_kept() {
    let address = server(|stream| {
        let _socket = admit(stream);
        std::thread::sleep(PLENTY);
    });
    assert!(connect(address, A_WHILE).0.is_none());
}

#[test]
fn a_ping_from_the_server_keeps_the_socket() {
    let address = server(|stream| {
        let mut socket = admit(stream);
        socket.send(tungstenite::Message::Ping(Vec::new())).unwrap();
        send(
            &mut socket,
            server_packet::Message::IslandChanged(IslandChangedMessage {
                island_id: "island".to_owned(),
                ..Default::default()
            }),
        );
        std::thread::sleep(PLENTY);
    });
    let (ended, island) = connect(address, A_WHILE);
    assert!(ended.is_none(), "{ended:?}");
    assert_eq!(island.unwrap().name, "island");
}

#[test]
fn a_refused_socket_keeps_the_wait_the_server_asks_for() {
    for (header, wait) in [
        ("Retry-After: 5\r\n", Some(5.0)),
        ("Retry-After: 86400\r\n", Some(60.0)),
        ("Retry-After: Thu, 01 Jan 1970 00:00:00 GMT\r\n", Some(0.0)),
        ("", None),
    ] {
        let address = server(move |mut stream| {
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                let mut byte = [0];
                stream.read_exact(&mut byte).unwrap();
                request.extend(byte);
            }
            write!(
                stream,
                "HTTP/1.1 503 Service Unavailable\r\n{header}Content-Length: 0\r\n\r\n"
            )
            .unwrap();
        });
        let error = connect(address, PLENTY).0.expect("a refusal ends the try");
        let error = error.downcast_ref::<AdmissionError>().unwrap();
        assert_eq!(error.kind, FailureKind::Transient);
        assert_eq!(error.retry_after, wait);
    }
}

#[test]
fn a_server_silent_in_the_handshake_is_given_up() {
    for upgraded in [false, true] {
        let address = server(move |stream| {
            let _socket = if upgraded {
                Ok(upgrade(stream, "archipelago"))
            } else {
                Err(stream)
            };
            std::thread::sleep(PLENTY * 2);
        });
        assert_gave_up(connect(address, PLENTY).0);
    }
}

#[test]
fn a_server_that_only_pings_in_the_handshake_is_given_up() {
    let address = server(|stream| {
        let mut socket = upgrade(stream, "archipelago");
        while socket.send(tungstenite::Message::Ping(Vec::new())).is_ok() {
            std::thread::sleep(Duration::from_millis(100));
        }
    });
    assert_gave_up(connect(address, PLENTY).0);
}
