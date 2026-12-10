use bevy::platform::time::Instant;
use serde::Serialize;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex, OnceLock,
};

const LIMIT: usize = 131_072;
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

pub fn stamp() -> f64 {
    EPOCH.get_or_init(Instant::now).elapsed().as_secs_f64() * 1000.0
}

pub fn mark(stage: &'static str, frame: u32, tick: u32, point: [f32; 3]) {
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
    });
}

pub fn stop() -> String {
    ENABLED.store(false, Ordering::Release);
    serde_json::to_string(&*RECORDS.lock().unwrap()).unwrap()
}
