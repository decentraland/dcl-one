use std::future::pending;

use super::{test_server::PLENTY, *};

#[test]
fn a_stuck_send_counts_from_when_a_ping_is_due() {
    let watch = Watch::new(Liveness {
        ping_interval: PLENTY,
        ..LIVENESS
    });
    let next_ping = Instant::now() + Duration::from_millis(50);
    let stuck = watch.sending(next_ping, pending::<()>());
    let sent = bevy::tasks::block_on(platform::http::within(Duration::from_secs(1), stuck));
    assert!(sent.is_none());
    assert!(watch.unanswered.lock_ignore_poison().is_some());
}
