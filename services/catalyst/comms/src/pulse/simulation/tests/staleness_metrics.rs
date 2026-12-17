//! Deltas sent by tier and the staleness of steady-state deltas, read from a recorder the test
//! owns.

use super::*;
use crate::pulse::metrics::traffic::record_delivery;

/// A tick at the simulated clock `now_ms`, recorded: the deltas and staleness it produced.
fn tick_at(sim: &mut PeerSimulation, w: &mut World, tick_counter: u32, now_ms: u32) {
    sim.simulate_tick(
        &mut w.peers,
        TickBoards::new(&w.board, &w.identity, &w.profiles),
        &w.grid,
        &w.aoi,
        tick_counter,
        now_ms,
    );
    sim.outbox.clear();
}

fn record(sim: &mut PeerSimulation) {
    let delivery = sim.take_delivery_metrics();
    record_delivery(&delivery);
    sim.recycle_delivery_metrics(delivery);
}

/// Runs `f` against a recorder local to this thread and renders what it recorded, with every
/// series registered first.
fn rendered_after(f: impl FnOnce()) -> String {
    let recorder = crate::metrics::prometheus_builder()
        .expect("bucket override accepted")
        .build_recorder();
    let handle = recorder.handle();
    dcl_metrics::with_local_recorder(&recorder, || {
        crate::pulse::metrics::register_all_series();
        f();
    });
    handle.render()
}

fn reading(rendered: &str, series: &str) -> f64 {
    let prefix = format!("{series} ");
    rendered
        .lines()
        .find_map(|line| line.strip_prefix(&prefix))
        .unwrap_or_else(|| panic!("{series} missing in:\n{rendered}"))
        .trim()
        .parse()
        .unwrap()
}

fn staleness(rendered: &str, tier: &str, suffix: &str, le: Option<&str>) -> f64 {
    let series = match le {
        Some(le) => format!("pulse_delta_staleness_seconds_bucket{{tier=\"{tier}\",le=\"{le}\"}}"),
        None => format!("pulse_delta_staleness_seconds_{suffix}{{tier=\"{tier}\"}}"),
    };
    reading(rendered, &series)
}

fn deltas(rendered: &str, tier: &str) -> f64 {
    reading(
        rendered,
        &format!("pulse_deltas_sent_total{{tier=\"{tier}\"}}"),
    )
}

/// An observer and a subject next to each other, past the tick that introduces the subject.
fn joined_pair(resync_with_delta: bool) -> (PeerSimulation, World) {
    let mut w = World::new();
    w.connect(0, "0xobserver");
    w.connect(1, "0xsubject");
    w.teleport(0, 0, v3(8.0, 8.0), "realm-a");
    w.teleport(1, 0, v3(9.0, 8.0), "realm-a");
    let mut sim = PeerSimulation::new(&[50, 100, 200], resync_with_delta);
    tick_at(&mut sim, &mut w, 1, 10);
    // The introduction is not a delta: forget it.
    let _ = sim.take_delivery_metrics();
    (sim, w)
}

#[test]
fn steady_deltas_record_staleness_by_tier() {
    let (mut sim, mut w) = joined_pair(false);
    let rendered = rendered_after(|| {
        // The input is published at tick 20 and delivered at 36.
        w.input(1, 0, v3(10.0, 8.0));
        tick_at(&mut sim, &mut w, 2, 36);
        record(&mut sim);
    });

    assert_eq!(deltas(&rendered, "0"), 1.0);
    assert_eq!(staleness(&rendered, "0", "count", None), 1.0);
    assert_eq!(staleness(&rendered, "0", "sum", None), 0.016);
    assert_eq!(staleness(&rendered, "0", "", Some("0.008")), 0.0);
    assert_eq!(staleness(&rendered, "0", "", Some("0.016")), 1.0);
    for tier in ["1", "2"] {
        assert_eq!(deltas(&rendered, tier), 0.0);
        assert_eq!(staleness(&rendered, tier, "count", None), 0.0);
    }
}

#[test]
fn resync_deltas_record_no_staleness() {
    let (mut sim, mut w) = joined_pair(true);
    for i in 0..3 {
        w.input(1, 0, v3(10.0 + i as f32, 8.0));
    }
    w.peers.get_mut(&0).unwrap().request_resync(1, 1);
    let rendered = rendered_after(|| {
        tick_at(&mut sim, &mut w, 2, 36);
        record(&mut sim);
    });

    assert_eq!(deltas(&rendered, "0"), 1.0, "the resync delta is a delta");
    assert_eq!(staleness(&rendered, "0", "count", None), 0.0);
}

#[test]
fn a_target_newer_than_now_records_zero_staleness() {
    let (mut sim, mut w) = joined_pair(false);
    let rendered = rendered_after(|| {
        // Published at tick 20 but delivered at 5: the wrapped difference is about 49 days.
        w.input(1, 0, v3(10.0, 8.0));
        tick_at(&mut sim, &mut w, 2, 5);
        record(&mut sim);
    });

    assert_eq!(staleness(&rendered, "0", "count", None), 1.0);
    assert_eq!(staleness(&rendered, "0", "sum", None), 0.0);
    assert_eq!(staleness(&rendered, "0", "", Some("0.001")), 1.0);
}

#[test]
fn deltas_are_counted_by_tier_alone_and_batched() {
    let mut w = World::new();
    w.connect(0, "0xbatching");
    w.connect(1, "0xlegacy");
    w.connect(2, "0xsubject");
    w.peers.get_mut(&0).unwrap().features = crate::pulse::server::FEATURE_DELTA_BATCH;
    for id in 0..3 {
        w.teleport(id, 0, v3(8.0 + id as f32, 8.0), "realm-a");
    }
    let mut sim = PeerSimulation::new(&[50, 100, 200], false);
    tick_at(&mut sim, &mut w, 1, 10);
    let _ = sim.take_delivery_metrics();
    // Both observers see the subject and each other, so each gets two deltas.
    w.input(0, 0, v3(8.5, 8.0));
    w.input(1, 0, v3(9.5, 8.0));
    w.input(2, 0, v3(10.5, 8.0));

    let rendered = rendered_after(|| {
        tick_at(&mut sim, &mut w, 2, 36);
        record(&mut sim);
    });

    assert_eq!(
        deltas(&rendered, "0"),
        6.0,
        "three observers each see two others, batched or alone"
    );
}

#[test]
fn the_buffers_are_reused_across_takes() {
    let (mut sim, mut w) = joined_pair(false);
    w.input(1, 0, v3(10.0, 8.0));
    tick_at(&mut sim, &mut w, 2, 36);
    let first = sim.take_delivery_metrics();
    assert_eq!(first.staleness_ms[0].len(), 1);
    sim.recycle_delivery_metrics(first);
    let after_one = sim.take_delivery_metrics();
    sim.recycle_delivery_metrics(after_one);
    // The buffer that held the sample is now the one filled again.
    w.input(1, 0, v3(11.0, 8.0));
    tick_at(&mut sim, &mut w, 3, 52);
    let again = sim.take_delivery_metrics();
    assert_eq!(again.staleness_ms[0].len(), 1);
    assert!(again.staleness_ms[0].capacity() >= 1);
}
