//! A server for one client, to stop answering when a test says so.

use std::{
    future::Future,
    net::{TcpListener, TcpStream},
    time::Duration,
};

use dcl_component::proto_components::kernel::comms::rfc4;
use http::HeaderValue;
use tokio::sync::mpsc::Receiver;
use tungstenite::{
    handshake::server::{Request, Response},
    WebSocket,
};
use wallet::Wallet;

use super::Liveness;
use crate::{
    room_connection::{AdmissionError, FailureKind},
    NetworkMessage,
};

pub(crate) const FAST: Liveness = Liveness {
    handshake: Duration::from_secs(2),
    ping_interval: Duration::from_millis(100),
    answer: Duration::from_secs(1),
};
/// Several times `FAST.answer`.
pub(crate) const A_WHILE: Duration = Duration::from_secs(3);
/// For what must happen: far more than it takes.
pub(crate) const PLENTY: Duration = Duration::from_secs(20);

/// A server that hands its one client to `serve`. The socket closes when `serve` returns.
pub(crate) fn server(serve: impl FnOnce(TcpStream) + Send + 'static) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = format!("ws://{}", listener.local_addr().unwrap());
    std::thread::spawn(move || serve(listener.accept().unwrap().0));
    address
}

#[allow(clippy::result_large_err)] // tungstenite's callback fixes the error type
pub(crate) fn upgrade(stream: TcpStream, protocol: &'static str) -> WebSocket<TcpStream> {
    tungstenite::accept_hdr(stream, |_: &Request, mut response: Response| {
        response
            .headers_mut()
            .insert("Sec-WebSocket-Protocol", HeaderValue::from_static(protocol));
        Ok(response)
    })
    .unwrap()
}

/// Reads until the client has sent `count` pings, and answers each.
pub(crate) fn answer_pings(socket: &mut WebSocket<TcpStream>, count: u32) {
    let mut pings = 0;
    while pings < count {
        pings += u32::from(socket.read().unwrap().is_ping());
        socket.flush().unwrap();
    }
}

pub(crate) fn wallet() -> Wallet {
    let root = wallet::local_guest::new_root_key();
    let now = chrono::Utc::now().timestamp_millis();
    let (ephemeral, delegates) = wallet::local_guest::sign_identity(&root, now).unwrap();
    let mut wallet = Wallet::default();
    wallet.finalize(root.address(), ephemeral, delegates, false);
    wallet
}

/// What a client sends: its position, all along.
pub(crate) fn positions() -> Receiver<NetworkMessage> {
    let (positions, receiver) = tokio::sync::mpsc::channel(1);
    std::thread::spawn(move || {
        let position = rfc4::Packet {
            message: Some(rfc4::packet::Message::Position(rfc4::Position::default())),
            protocol_version: 100,
        };
        while positions
            .blocking_send(NetworkMessage::unreliable(&position))
            .is_ok()
        {
            std::thread::sleep(Duration::from_millis(20));
        }
    });
    receiver
}

/// Why `client` ended, if it did within `limit`.
pub(crate) fn ended<T>(
    client: impl Future<Output = (T, anyhow::Error)>,
    limit: Duration,
) -> Option<anyhow::Error> {
    let ended = bevy::tasks::block_on(platform::http::within(limit, client));
    ended.map(|(_, error)| error)
}

/// The client gave up on a silent server, and may come back.
pub(crate) fn assert_gave_up(error: Option<anyhow::Error>) {
    let error = error.expect("the client keeps a dead socket");
    let error = error.downcast_ref::<AdmissionError>().unwrap();
    assert_eq!(error.kind, FailureKind::Transient);
}
