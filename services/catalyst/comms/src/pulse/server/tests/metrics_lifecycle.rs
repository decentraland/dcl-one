//! Disconnect reasons and per-transport connection counts, read from a recorder the test owns.

use super::*;
use crate::pulse::metrics::register_all_series;
use crate::pulse::transport::multi::testing;
use dcl_metrics::PrometheusHandle;

const IP: &str = "192.0.2.1";

/// A recorder local to this thread for the life of the guard, which a test holds across awaits
/// (the test runtime is single-threaded).
fn recorder() -> (PrometheusHandle, impl Drop) {
    // Leaked so the guard can outlive this function; a test process is short-lived.
    let recorder = Box::leak(Box::new(
        crate::metrics::prometheus_builder()
            .unwrap()
            .build_recorder(),
    ));
    let handle = recorder.handle();
    let guard = dcl_metrics::set_default_local_recorder(recorder);
    register_all_series();
    (handle, guard)
}

async fn enet_transports(capacity: u32) -> Transports {
    let host = Host::bind(HostConfig {
        bind: "127.0.0.1:0".parse().unwrap(),
        max_peers: 4,
        channel_limit: 8,
    })
    .await
    .unwrap();
    Transports::enet_only(host, capacity)
}

fn disconnects(rendered: &str, reason: DisconnectReason) -> String {
    let series = format!("pulse_disconnects_total{{reason=\"{}\"}}", reason.label());
    rendered
        .lines()
        .find(|line| line.starts_with(&series))
        .unwrap_or_else(|| panic!("{series} missing in `{rendered}`"))
        .to_string()
}

/// Asserts that `reason` counted `expected` and every other reason counted none.
fn assert_only(rendered: &str, reason: DisconnectReason, expected: u32) {
    for other in DisconnectReason::ALL {
        let want = if other == reason { expected } else { 0 };
        let line = disconnects(rendered, other);
        assert!(
            line.ends_with(&format!(" {want}")),
            "{} should read {want}: `{line}`",
            other.label()
        );
    }
}

#[tokio::test]
async fn a_refused_connect_counts_its_reason() {
    let (handle, _guard) = recorder();
    let mut transports = enet_transports(4).await;
    let mut server = PulseServer::new();
    server.ip_limiter_options.enabled = true;
    server.ip_limiter_options.max_concurrency = 1;

    server
        .on_connect(&mut transports, 1, Some(IP.into()), None, 0)
        .await
        .unwrap();
    server
        .on_connect(&mut transports, 2, Some(IP.into()), None, 0)
        .await
        .unwrap();
    server.flush_metrics(&transports);

    assert_only(
        &handle.render(),
        DisconnectReason::IpConnectionLimitExceeded,
        1,
    );
}

#[tokio::test]
async fn a_rate_limit_disconnect_counts_once() {
    let (handle, _guard) = recorder();
    let mut transports = enet_transports(4).await;
    let mut server = PulseServer::new();
    server
        .on_connect(&mut transports, 1, Some(IP.into()), None, 0)
        .await
        .unwrap();
    authed(&mut server, 1, "0xabc");
    server.gameplay_limiter = GameplayRateLimiter::new(1, 1, 1, 1);

    let input = client_msg(client_message::Message::Input(PlayerStateInput {
        state: Some(valid_state(0)),
    }));
    assert_eq!(server.dispatch(1, 0, &input, 0, 1000), Action::Applied);
    let action = server.dispatch(1, 0, &input, 0, 1000);
    assert_eq!(
        action,
        Action::Reject {
            reply: None,
            reason: DisconnectReason::InputRateExceeded
        }
    );
    // The same refusal applied twice, as when a second packet is queued behind the first.
    server
        .apply(&mut transports, 1, action.clone(), 0)
        .await
        .unwrap();
    server.apply(&mut transports, 1, action, 0).await.unwrap();
    server.flush_metrics(&transports);

    assert_only(&handle.render(), DisconnectReason::InputRateExceeded, 1);
}

#[tokio::test]
async fn a_disconnect_is_counted_once_per_connection() {
    let (handle, _guard) = recorder();
    let mut transports = enet_transports(4).await;
    let mut server = PulseServer::new();
    server
        .on_connect(&mut transports, 1, Some(IP.into()), None, 0)
        .await
        .unwrap();

    // Spend the corruption budget, then keep delivering the events already queued behind the
    // disconnect: more corrupt frames and an oversized one.
    for _ in 0..20 {
        server
            .on_corrupt_frame(&mut transports, 1, 1000)
            .await
            .unwrap();
    }
    server.on_oversized_frame(&mut transports, 1).await.unwrap();
    server
        .on_corrupt_frame(&mut transports, 1, 1000)
        .await
        .unwrap();
    server.flush_metrics(&transports);
    assert_only(&handle.render(), DisconnectReason::PacketCorrupted, 1);

    // Once the transport reports the slot free, a new connection on it counts for itself.
    server.on_disconnect(&mut transports, 1).await.unwrap();
    server
        .on_connect(&mut transports, 1, Some(IP.into()), None, 0)
        .await
        .unwrap();
    server.on_oversized_frame(&mut transports, 1).await.unwrap();
    assert_only(&handle.render(), DisconnectReason::PacketCorrupted, 2);
}

#[test]
fn open_and_closed_connections_are_counted_per_transport() {
    let (handle, _guard) = recorder();
    let listening = testing::listen(1);
    let runtime = tokio::runtime::Runtime::new().unwrap();
    runtime.block_on(async move {
        let (mut transports, connected) = testing::connect(listening, 1).await;
        let wt_peer = connected[0].0;
        let mut server = PulseServer::new();

        server
            .on_connect(&mut transports, 0, Some(IP.into()), None, 0)
            .await
            .unwrap();
        server
            .on_connect(&mut transports, wt_peer, None, None, 0)
            .await
            .unwrap();
        server.on_disconnect(&mut transports, 0).await.unwrap();
        server.flush_metrics(&transports);

        let rendered = handle.render();
        for series in [
            "pulse_connections_opened_total{transport=\"enet\"} 1",
            "pulse_connections_opened_total{transport=\"webtransport\"} 1",
            "pulse_connections_closed_total{transport=\"enet\"} 1",
            "pulse_connections_closed_total{transport=\"webtransport\"} 0",
            "pulse_connections{transport=\"enet\"} 0",
            "pulse_connections{transport=\"webtransport\"} 1",
        ] {
            assert!(
                rendered.contains(series),
                "{series} missing in `{rendered}`"
            );
        }
    });
}
