#![allow(
    clippy::cast_sign_loss,
    clippy::cast_possible_truncation,
    clippy::cast_possible_wrap,
    reason = "test fixtures use small literal values"
)]
use super::*;

use crate::protocol::pulse::decentraland::common::Vector3;
use crate::protocol::pulse::decentraland::pulse::{
    ParcelRect, SceneListenerAoi, SceneListenerHandshakeRequest,
};
use crate::pulse::cluster::feed::RecordingClusterFeed;
use crate::pulse::snapshot::PeerSnapshot;

const A: &str = "0x00000000000000000000000000000000000000a1";
const B: &str = "0x00000000000000000000000000000000000000b2";

/// An authenticated player that has published `position` in `realm` on `parcel`.
fn placed(
    srv: &mut PulseServer,
    peer: u32,
    wallet: &str,
    realm: Option<&str>,
    parcel: (i32, i32),
    position: (f32, f32),
) {
    authed(srv, peer, wallet);
    srv.board.publish(
        peer,
        PeerSnapshot {
            parcel: srv.encoder.encode(parcel.0, parcel.1),
            global_position: Vector3 {
                x: position.0,
                y: 0.0,
                z: position.1,
            },
            realm: realm.map(Arc::from),
            ..Default::default()
        },
    );
}

fn wallets(members: &[crate::protocol::bus::statistics::Member]) -> Vec<&str> {
    let mut wallets: Vec<&str> = members.iter().map(|m| m.wallet.as_str()).collect();
    wallets.sort_unstable();
    wallets
}

#[test]
fn a_member_is_the_lower_cased_wallet_with_its_realm_position_and_parcel() {
    let mut srv = PulseServer::new();
    placed(
        &mut srv,
        1,
        &A.to_uppercase().replace("0X", "0x"),
        Some("genesis"),
        (3, -4),
        (50.5, -60.25),
    );
    let members = srv.member_records(1_234);
    assert_eq!(members.len(), 1);
    let member = &members[0];
    assert_eq!(member.wallet, A, "lower-cased");
    assert_eq!(member.realm.as_deref(), Some("genesis"));
    assert_eq!(member.position, [50.5, 0.0, -60.25]);
    assert_eq!(member.parcel, Some((3, -4)));
    assert_eq!(member.updated_ms, 1_234);
}

#[test]
fn a_session_with_no_realm_or_no_snapshot_is_present_without_them() {
    let mut srv = PulseServer::new();
    placed(&mut srv, 1, A, None, (1, 1), (17.0, 17.0));
    // Authenticated and active, nothing published yet.
    authed(&mut srv, 2, B);
    let mut members = srv.member_records(5);
    members.sort_by(|a, b| a.wallet.cmp(&b.wallet));
    assert_eq!(wallets(&members), [A, B]);
    assert_eq!(members[0].realm, None, "no realm stated");
    assert_eq!(
        members[0].parcel,
        Some((1, 1)),
        "still placed on its parcel"
    );
    assert_eq!(members[1].realm, None);
    assert_eq!(members[1].parcel, None, "unplaced");
    assert_eq!(members[1].position, [0.0; 3]);
}

#[test]
fn a_parcel_outside_pulses_grid_is_no_parcel_but_the_wallet_is_still_online() {
    let mut srv = PulseServer::new();
    placed(&mut srv, 1, A, Some("r"), (0, 0), (1.0, 1.0));
    srv.board.publish(
        1,
        PeerSnapshot {
            parcel: srv.encoder.max_index_exclusive(),
            realm: Some("r".into()),
            ..Default::default()
        },
    );
    let members = srv.member_records(1);
    assert_eq!(members.len(), 1);
    assert_eq!(members[0].parcel, None);
    assert_eq!(members[0].realm.as_deref(), Some("r"));
}

#[test]
fn a_duplicate_session_of_one_wallet_leaves_one_member() {
    let mut srv = PulseServer::new();
    placed(&mut srv, 1, A, Some("old"), (0, 0), (1.0, 1.0));
    // The replacement binds the wallet before the evicted session is cleaned up.
    placed(&mut srv, 2, A, Some("new"), (5, 5), (81.0, 81.0));
    let members = srv.member_records(1);
    assert_eq!(members.len(), 1, "{members:?}");
    assert_eq!(members[0].realm.as_deref(), Some("new"));
    assert_eq!(members[0].parcel, Some((5, 5)));
    srv.remove_peer_state(1);
    assert_eq!(
        srv.member_records(2).len(),
        1,
        "the eviction changes nothing"
    );
}

#[test]
fn a_departed_session_is_no_longer_a_member() {
    let mut srv = PulseServer::new();
    placed(&mut srv, 1, A, Some("r"), (0, 0), (1.0, 1.0));
    placed(&mut srv, 2, B, Some("r"), (0, 0), (1.0, 1.0));
    srv.remove_peer_state(1);
    assert_eq!(wallets(&srv.member_records(1)), [B]);
}

fn listener_handshake(base: &[u8]) -> Vec<u8> {
    let auth_chain = match ClientMessage::decode(base).unwrap().message {
        Some(client_message::Message::Handshake(h)) => h.auth_chain,
        _ => panic!("base must be a player handshake"),
    };
    client_msg(client_message::Message::SceneListenerHandshake(
        SceneListenerHandshakeRequest {
            auth_chain,
            aoi: vec![SceneListenerAoi {
                realm: "realm".into(),
                parcel_rects: vec![ParcelRect {
                    min_x: 0,
                    min_z: 0,
                    max_x: 1,
                    max_z: 1,
                }],
            }],
            protocol_features: 0,
            grant: None,
        },
    ))
}

#[tokio::test]
async fn scene_listeners_and_the_authoritative_host_are_never_members() {
    let (base, host, now_ms) = signed_handshake_request().await;
    for authoritative in [false, true] {
        let mut srv = PulseServer::new();
        if authoritative {
            srv.authoritative_listener_wallets.insert(host.clone());
        } else {
            srv.scene_listener_wallets = Some([host.clone()].into());
        }
        placed(&mut srv, 2, A, Some("realm"), (0, 0), (1.0, 1.0));
        srv.peers
            .insert(1, PeerState::new(PeerConnectionState::PendingAuth, 0));
        // The real admission path: a signed listener handshake, applied.
        let action = srv.dispatch(1, channel::RELIABLE, &listener_handshake(&base), now_ms, 0);
        assert!(matches!(action, Action::AuthenticatedListener { .. }));
        let host_socket = Host::bind(HostConfig {
            bind: "127.0.0.1:0".parse().unwrap(),
            max_peers: 4,
            channel_limit: 3,
        })
        .await
        .unwrap();
        srv.apply(&mut Transports::enet_only(host_socket, 4), 1, action, 0)
            .await
            .unwrap();
        assert!(srv.peers[&1].is_listener());
        assert_eq!(
            srv.identity.wallet_by_peer(1),
            Some(host.as_str()),
            "the listener is a known wallet"
        );
        assert_eq!(srv.board.active_peers(), [2], "a listener is never active");
        assert_eq!(
            wallets(&srv.member_records(1)),
            [A],
            "authoritative: {authoritative}"
        );
    }
}

#[test]
fn a_listener_made_active_anyway_is_still_no_member() {
    let mut srv = PulseServer::new();
    placed(&mut srv, 1, A, Some("r"), (0, 0), (1.0, 1.0));
    let mut state = PeerState::new(PeerConnectionState::Authenticated, 0);
    state.wallet_id = Some(B.into());
    state.scene_listener = Some(Arc::new(crate::pulse::interest::SceneListenerState::new(
        Default::default(),
        Default::default(),
    )));
    srv.peers.insert(2, state);
    srv.identity.set(2, B.into());
    srv.board.set_active(2);
    assert_eq!(wallets(&srv.member_records(1)), [A]);
}

#[test]
fn the_member_pass_hands_the_members_to_the_population_publisher_and_to_nothing_else() {
    let mut srv = PulseServer::new();
    placed(&mut srv, 1, A, Some("r"), (0, 0), (1.0, 1.0));
    srv.run_member_pass(10);
    let feed = Arc::new(RecordingClusterFeed::default());
    srv.population = Some(feed.clone());
    assert!(feed.member_passes().is_empty());
    srv.run_member_pass(11);
    srv.run_member_pass(12);
    let passes = feed.member_passes();
    assert_eq!(passes.len(), 2, "one hand-off per pass");
    assert_eq!(passes[0].0, 11);
    assert_eq!(wallets(&passes[0].1), [A]);
    assert_eq!(passes[1].1[0].updated_ms, 12);
}

#[test]
fn a_record_the_readers_would_refuse_is_never_published() {
    let mut srv = PulseServer::new();
    placed(&mut srv, 1, A, Some("genesis"), (0, 0), (1.0, 1.0));
    placed(&mut srv, 2, B, Some(""), (0, 0), (1.0, 1.0));
    placed(
        &mut srv,
        3,
        "0x00000000000000000000000000000000000000c3",
        Some("genesis"),
        (0, 0),
        (f32::NAN, 1.0),
    );
    let members = srv.member_records(1);
    assert_eq!(
        wallets(&members),
        [A],
        "empty realm and NaN position dropped"
    );
    assert!(
        members
            .iter()
            .all(crate::protocol::bus::statistics::Member::valid)
    );
}
