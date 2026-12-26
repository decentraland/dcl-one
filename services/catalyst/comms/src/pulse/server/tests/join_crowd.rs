//! Many players who join one crowd at once, as after a restart.

use super::*;
use crate::protocol::pulse::decentraland::pulse::ServerMessage;
use crate::shared::test_wait::HANG_GUARD;
use std::collections::HashSet;
use std::time::Instant;

type Client = rusty_enet::Host<std::net::UdpSocket>;

const PLAYERS: u32 = 24;
/// The last players take nothing they are sent.
const UNREAD: u32 = 2;
/// Half of what the joins of all of them take together.
const LIMIT: usize = 100_000;

/// A server with every player connected, admitted and standing in one parcel.
async fn crowd() -> (PulseServer, Transports, Vec<Client>) {
    let mut host = Host::bind(HostConfig {
        bind: "127.0.0.1:0".parse().unwrap(),
        max_peers: PLAYERS as usize,
        channel_limit: 3,
    })
    .await
    .unwrap();
    let mut server = PulseServer::new();
    let mut clients = vec![];
    let started = Instant::now();
    for id in 0..PLAYERS {
        let socket = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
        let mut client = Client::new(socket, rusty_enet::HostSettings::default()).unwrap();
        client.connect(host.local_addr().unwrap(), 3, 0).unwrap();
        while host.peer_rtt(id as u16).is_none() {
            assert!(started.elapsed() < HANG_GUARD, "ENet connect timed out");
            client.service().unwrap();
            host.service().await.unwrap();
        }
        clients.push(client);
        server
            .peers
            .insert(id, PeerState::new(PeerConnectionState::Authenticated, 0));
        server.identity.set(id, format!("0x{id:040x}"));
        server.board.set_active(id);
        let place = PlayerInitialState {
            state: Some(valid_state(0)),
            realm: "realm-a".into(),
            ..Default::default()
        };
        server.seed_initial_state(id, 0, &place);
    }
    let mut transports = Transports::enet_only(host, PLAYERS);
    transports.set_max_queued_bytes(LIMIT);
    (server, transports, clients)
}

#[tokio::test]
async fn a_crowd_that_joins_at_once_stays_and_sees_everyone() {
    let (mut server, mut transports, mut clients) = crowd().await;
    let mut seen = vec![HashSet::new(); (PLAYERS - UNREAD) as usize];
    let mut longest = 0;
    let started = Instant::now();
    let mut now = 0;
    while seen
        .iter()
        .any(|others| others.len() < PLAYERS as usize - 1)
    {
        assert!(started.elapsed() < HANG_GUARD, "not everyone is in view");
        now += 50;
        server.run_tick(&mut transports, now).await.unwrap();
        longest = longest.max(transports.queued_bytes());
        let ended = transports.take_enet_traffic().backlogged;
        assert_eq!(ended, 0, "players ended {now} ms after the crowd joined");
        for (client, seen) in clients.iter_mut().zip(&mut seen) {
            while let Some(event) = client.service().unwrap() {
                let rusty_enet::Event::Receive { packet, .. } = event else {
                    continue;
                };
                let message = ServerMessage::decode(packet.data()).unwrap().message;
                if let Some(server_message::Message::PlayerJoined(joined)) = message {
                    assert!(seen.insert(joined.user_id), "sent twice");
                }
            }
        }
        while transports.service().await.unwrap().is_some() {}
    }
    assert!(longest <= LIMIT, "{longest} of {LIMIT} queued");
}
