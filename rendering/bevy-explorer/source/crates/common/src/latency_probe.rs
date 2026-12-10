use bevy::platform::time::Instant;
use serde::Serialize;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex, OnceLock,
};

const LIMIT: usize = 131_072;
static READY_STOP_ENABLED: AtomicBool = AtomicBool::new(true);

pub fn ready_stop_enabled() -> bool {
    READY_STOP_ENABLED.load(Ordering::Acquire)
}

pub fn set_ready_stop_enabled(enabled: bool) {
    READY_STOP_ENABLED.store(enabled, Ordering::Release);
}

static ENABLED: AtomicBool = AtomicBool::new(false);
static EPOCH: OnceLock<Instant> = OnceLock::new();
static RECORDS: Mutex<Records> = Mutex::new(Records {
    trace: Vec::new(),
    dropped: 0,
    web_epoch: [0.0, 0.0],
});

#[derive(Serialize)]
struct Marker {
    stamp_ms: f64,
    stage: &'static str,
    frame: u32,
    tick: u32,
    point: [f32; 3],
    #[serde(skip_serializing_if = "Option::is_none")]
    detail: Option<serde_json::Value>,
}

#[derive(Serialize)]
struct Records {
    trace: Vec<Marker>,
    dropped: usize,
    #[serde(skip)]
    web_epoch: [f64; 2],
}

pub fn start(web_epoch: [f64; 2]) {
    EPOCH.get_or_init(Instant::now);
    *RECORDS.lock().unwrap() = Records {
        trace: Vec::with_capacity(LIMIT),
        dropped: 0,
        web_epoch,
    };
    ENABLED.store(true, Ordering::Release);
}

pub fn is_enabled() -> bool {
    ENABLED.load(Ordering::Acquire)
}

pub fn stamp() -> f64 {
    EPOCH.get_or_init(Instant::now).elapsed().as_secs_f64() * 1000.0
}

/// Express an already captured instant on the same axis as subsequent markers.
pub fn stamp_at(instant: Instant) -> f64 {
    let epoch = *EPOCH.get_or_init(Instant::now);
    match instant.checked_duration_since(epoch) {
        Some(elapsed) => elapsed.as_secs_f64() * 1000.0,
        None => -epoch.duration_since(instant).as_secs_f64() * 1000.0,
    }
}

pub fn mark(stage: &'static str, frame: u32, tick: u32, point: [f32; 3]) {
    insert_mark(stage, frame, tick, point, None);
}

pub fn mark_detail(
    stage: &'static str,
    frame: u32,
    tick: u32,
    point: [f32; 3],
    detail: serde_json::Value,
) {
    insert_mark(stage, frame, tick, point, Some(detail));
}

fn insert_mark(
    stage: &'static str,
    frame: u32,
    tick: u32,
    point: [f32; 3],
    detail: Option<serde_json::Value>,
) {
    if !ENABLED.load(Ordering::Acquire) {
        return;
    }
    let stamp_ms = stamp();
    let mut records = RECORDS.lock().unwrap();
    records.push(Marker {
        stamp_ms,
        stage,
        frame,
        tick,
        point,
        detail,
    });
}

/// Relay A has no wasm-bindgen browser glue. The sandbox passes only numbers from
/// its captured Web clock. The page measures the epoch against the trace clock.
pub fn mark_relay_publish(
    web_started: f64,
    web_ended: f64,
    root: u64,
    runtime: f64,
    timestamp: u32,
    point: [f32; 3],
    credits_after: u32,
) {
    if !is_enabled() || !web_started.is_finite() || web_ended < web_started {
        return;
    }
    let mut records = RECORDS.lock().unwrap();
    if !is_enabled() {
        return;
    }
    let [epoch_lo, epoch_hi] = records.web_epoch;
    let lower_ms = web_started - epoch_hi;
    let upper_ms = web_ended - epoch_lo;
    records.push(Marker {
        stamp_ms: upper_ms,
        stage: "ReadyStopPublish",
        frame: 0,
        tick: 0,
        point,
        detail: Some(serde_json::json!({
            "root": root.to_string(), "runtime": runtime, "timestamp": timestamp,
            "lower_ms": lower_ms, "upper_ms": upper_ms, "credits_after": credits_after,
            "clock_bridge_width_ms": epoch_hi - epoch_lo,
        })),
    });
}

impl Records {
    fn push(&mut self, marker: Marker) {
        if self.trace.len() == LIMIT {
            self.dropped += 1;
            return;
        }
        self.trace.push(marker);
    }
}

pub fn stop() -> String {
    ENABLED.store(false, Ordering::Release);
    serde_json::to_string(&*RECORDS.lock().unwrap()).unwrap()
}
