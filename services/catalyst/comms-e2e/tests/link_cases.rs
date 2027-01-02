//! The shared case file: what it may hold, and a bot over WebTransport playing one of its networks
//! through the fault link.
#![allow(clippy::unwrap_used, reason = "test support")]

mod support;

use std::path::Path;
use std::time::Duration;

use catalyst_comms_e2e::cases::{Cases, Hop, Layer, Simulated, Tier};
use catalyst_comms_e2e::casts::f32_from_i32;
use catalyst_comms_e2e::engine::{Transport, expect_or};
use catalyst_comms_e2e::fault::{Direction, Fault, FaultLink, Jitter};
use catalyst_comms_e2e::pulse::{ConnectOptions, PulseBot};
use serde_json::{Value, json};

const FILE: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/tests/fixtures/link_cases.json"
);
const SOON: Duration = Duration::from_secs(20);

fn cases() -> Cases {
    Cases::load(Path::new(FILE)).unwrap()
}

/// The file the explorer's layers read is one this tool reads too, with a script or the simulated
/// layers' own for every case.
#[test]
fn the_explorers_own_file_is_read() {
    let file = concat!(
        env!("DCL_ONE_ROOT"),
        "/rendering/bevy-explorer/source/local-harness/replication/cases.json"
    );
    let cases = Cases::load(Path::new(file)).unwrap();
    assert!(cases.case("clean").is_ok() && cases.case("n3").is_ok());
}

/// The fixture with `edit` applied, and why it is refused.
fn refusal(edit: impl FnOnce(&mut Value)) -> String {
    let mut file: Value = serde_json::from_str(&std::fs::read_to_string(FILE).unwrap()).unwrap();
    edit(&mut file);
    format!("{:#}", Cases::parse(&file.to_string()).unwrap_err())
}

#[test]
fn every_field_of_the_file_is_read() {
    let cases = cases();
    assert_eq!(cases.references["production"].path_ms, 64.0);
    assert_eq!(cases.references["local"].position, [20, 40]);
    assert_eq!(cases.after_hold_ms, 9000.0);
    assert_eq!(cases.tap_ms, 80.0);
    let settle = cases.settle.unwrap();
    assert_eq!((settle.ms, settle.window_ms), (8000.0, 30_000.0));

    let all = cases.case("every-field").unwrap();
    assert_eq!(all.tier, Tier::Far);
    assert_eq!(all.up.jitter, Jitter::Fifo);
    assert_eq!(all.up.duplicate_pct, 2.0);
    assert_eq!(all.up.rate_kbps, Some(64.0));
    assert_eq!(all.up.stall.unwrap().at_ms, Some(2000.0));
    assert_eq!(all.up.tail.unwrap().max_ms, 1000.0);
    assert!(all.real_realm);
    assert_eq!(all.late_replies_pct, Some(Simulated(23.0)));
    assert_eq!(all.start.unwrap().look_at, [356.0, 4.7, 668.0]);

    let mobile = cases.case("Mobile-4G-both").unwrap();
    assert_eq!(mobile.up.burst, Some(2.0));
    assert_eq!(mobile.layers.last(), Some(&Layer::OnRequest));
    let line = cases.scripts[&mobile.script][2].move_to.unwrap();
    assert_eq!((line.x, line.z, line.ms), (0.0, 24.0, 4000.0));

    let pause = cases.case("pause-1.0").unwrap();
    assert_eq!(pause.tier, Tier::Mid);
    let hold = pause.hold.unwrap();
    assert_eq!((hold.hop, hold.ms), (Hop::Up, 1000.0));
    assert_eq!(hold.hop.direction(), Direction::Uplink);
}

#[test]
fn an_unknown_case_is_named_with_those_there_are() {
    let error = cases().case("mobile-5g").unwrap_err().to_string();
    assert!(error.contains("no case `mobile-5g`"), "{error}");
    assert!(error.contains("mobile-4g-both, pause-1.0"), "{error}");
}

#[test]
fn a_file_that_asks_for_what_the_tool_cannot_play_is_refused() {
    let error = refusal(|file| file["cases"][0]["up"]["los_pct"] = json!(3));
    assert!(error.contains("los_pct"), "{error}");
    let error = refusal(|file| file["cases"][0]["late_replies"] = json!(3));
    assert!(error.contains("unknown field `late_replies`"), "{error}");
    let error = refusal(|file| file["cases"][0]["path"] = json!(3));
    assert!(error.contains("path"), "{error}");
    let error = refusal(|file| file["scripts"]["out-and-back"][0]["key"] = json!("KeyW"));
    assert!(error.contains("key"), "{error}");

    let error = refusal(|file| file["after_hold_ms"] = json!(-1));
    assert!(error.contains("after_hold_ms -1"), "{error}");
    let error = refusal(|file| file["tap_ms"] = json!(0));
    assert!(error.contains("tap_ms 0"), "{error}");
    let error = refusal(|file| drop(file.as_object_mut().unwrap().remove("tap_ms")));
    assert!(error.contains("missing field `tap_ms`"), "{error}");
    let error = refusal(|file| file["settle"]["ms"] = json!(30_000));
    assert!(error.contains("settle leaves out 30000 ms"), "{error}");
    let error = refusal(|file| file["settle"]["from_ms"] = json!(1));
    assert!(error.contains("from_ms"), "{error}");

    let error = refusal(|file| file["cases"][0]["up"]["loss_pct"] = json!(100));
    assert!(
        error.contains("case `mobile-4g-both`: up: loss_pct 100"),
        "{error}"
    );
    let error = refusal(|file| file["cases"][0]["script"] = json!("s63"));
    assert!(error.contains("no script `s63`"), "{error}");
    let error = refusal(|file| file["cases"][1]["script"] = json!("out-and-back"));
    assert!(
        error.contains("a hold its script has no step for"),
        "{error}"
    );
    let error = refusal(|file| file["cases"][1]["up"]["stall"] = json!({"ms": 5, "at_ms": 1}));
    assert!(error.contains("stalls already"), "{error}");
    let error = refusal(|file| file["cases"][1]["name"] = json!("Every-Field"));
    assert!(error.contains("two cases are named"), "{error}");
}

/// A walk of 12 s over QUIC on the `mobile-4g-both` network, against a Pulse server in this
/// process: the connection lives, and the observer ends up with the walker where it stopped.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_quic_bot_walks_through_the_mobile_4g_case() {
    let pulse = support::in_process_pulse_both().await;
    let ctx = pulse.ctx_on(Transport::WebTransport, "mobile-4g");
    let realm = ctx.realm("plaza");
    let upstream = format!(
        "127.0.0.1:{}",
        pulse.webtransport.url.port().expect("the URL names a port")
    );
    let link = FaultLink::udp(
        &ctx,
        "link",
        "127.0.0.1:0".parse().unwrap(),
        upstream.parse().unwrap(),
    )
    .await
    .unwrap();
    let cases = cases();
    let case = cases.case("mobile-4g-both").unwrap();
    link.set(Direction::Uplink, Fault::Path(case.up));
    link.set(Direction::Downlink, Fault::Path(case.down));

    let (walker_id, observer_id) = (ctx.identity(0), ctx.identity(1));
    let started = std::time::Instant::now();
    let through = ConnectOptions {
        via: Some(link.address()),
        ..ConnectOptions::default()
    };
    let walker = PulseBot::dial(&ctx, "walker", through).await.unwrap();
    walker.accepted(&ctx, &walker_id).await.unwrap();
    // the QUIC handshake and Pulse's each cross the path both ways
    let took = started.elapsed();
    assert!(took >= Duration::from_millis(300), "it took {took:?}");
    walker.teleport(&realm, [8.0, 0.0, 8.0]).unwrap();

    let observer = PulseBot::enter(&ctx, "observer", &observer_id)
        .await
        .unwrap();
    observer.teleport(&realm, [9.0, 0.0, 9.0]).unwrap();
    let sees = |bot: &PulseBot, wallet: String, x: f32| {
        bot.alive()?;
        let world = bot
            .view()
            .of(&wallet)
            .map(|subject| subject.world)
            .ok_or("not in view")?;
        ((world[0] - x).abs() < 0.2)
            .then_some(())
            .ok_or_else(|| format!("at {world:?}"))
    };
    expect_or(&ctx, "each sees the other", SOON, || {
        sees(&observer, walker_id.address(), 8.0)?;
        sees(&walker, observer_id.address(), 9.0)
    })
    .await
    .unwrap();

    for step in 1..=120 {
        let x = 8.0 + f32_from_i32(step) * 0.05;
        walker.move_to([x, 0.0, 8.0]).unwrap();
        observer.move_to([x + 1.0, 0.0, 9.0]).unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    // a last input may be lost, so the walkers repeat it as a client standing still does
    expect_or(&ctx, "each sees where the other stopped", SOON, || {
        walker
            .move_to([14.0, 0.0, 8.0])
            .map_err(|e| e.to_string())?;
        observer
            .move_to([15.0, 0.0, 9.0])
            .map_err(|e| e.to_string())?;
        sees(&observer, walker_id.address(), 14.0)?;
        sees(&walker, observer_id.address(), 15.0)
    })
    .await
    .unwrap();

    let counters = link.counters();
    assert_eq!(counters.flows, 1, "one connection throughout");
    assert!(counters.dropped > 0, "the case lost nothing: {counters:?}");
    assert!(counters.delayed > 200, "{counters:?}");
}
