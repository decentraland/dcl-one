//! How often a received packet flushes the transports.

use super::*;
use crate::protocol::pulse::decentraland::pulse::HandshakeRequest;
use crate::pulse::transport::host::HOST_FLUSH_CALLS;

#[tokio::test]
async fn only_a_packet_with_something_to_send_flushes() {
    let (mut server, mut transports, _client, peer) = envelope_rig().await;
    let handshake = client_msg(client_message::Message::Handshake(
        HandshakeRequest::default(),
    ));
    server.peers.get_mut(&peer).unwrap().handshake_fingerprint =
        Some(Sha256::digest(&handshake).into());

    for (packet, flushes) in [
        (input_at(1), 0),
        (
            client_msg(client_message::Message::Resync(Default::default())),
            0,
        ),
        (vec![0xff], 0),
        // Answered again without another admission.
        (handshake, 1),
    ] {
        HOST_FLUSH_CALLS.set(0);
        server
            .receive(&mut transports, peer, channel::RELIABLE, &packet, 0, 1)
            .await
            .unwrap();
        assert_eq!(HOST_FLUSH_CALLS.get(), flushes, "{packet:?}");
    }
    assert!(
        server.board.try_read(peer).is_some(),
        "the input was applied"
    );
}
