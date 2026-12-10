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
}

pub fn start() {
    EPOCH.get_or_init(Instant::now);
    *RECORDS.lock().unwrap() = Records {
        trace: Vec::with_capacity(LIMIT),
        dropped: 0,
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
    if records.trace.len() == LIMIT {
        records.dropped += 1;
        return;
    }
    records.trace.push(Marker {
        stamp_ms,
        stage,
        frame,
        tick,
        point,
        detail,
    });
}

pub fn stop() -> String {
    ENABLED.store(false, Ordering::Release);
    serde_json::to_string(&*RECORDS.lock().unwrap()).unwrap()
}
