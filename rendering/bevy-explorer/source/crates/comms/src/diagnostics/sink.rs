//! The shared handle that records and reads diagnostics events.

use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};

use alloy_core::primitives::Address;
use bevy::prelude::Resource;
use common::sync::MutexExt;
use serde::Serialize;
use web_time::{Instant, SystemTime, UNIX_EPOCH};

use super::{
    event::{EventKind, EventPage, EventQuery, Tier},
    ring::Rings,
};

/// What `/multiplayer_diagnostics status` reports.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SinkStatus {
    /// Whether detail recording is on.
    pub enabled: bool,
    /// The seq of the newest event recorded (0 when none).
    pub latest_seq: u64,
    pub black_box_events: usize,
    pub main_events: usize,
}

struct Inner {
    detail: AtomicBool,
    rings: Mutex<Rings>,
    start: Instant,
}

/// Records and reads the diagnostics stream. Clones share one stream, so a
/// system or a thread can hold its own handle.
///
/// Lifecycle events are always recorded; detail events only while detail is
/// on, and recording one while it is off is a single atomic load.
#[derive(Resource, Clone)]
pub struct DiagnosticsSink {
    inner: Arc<Inner>,
}

impl Default for DiagnosticsSink {
    fn default() -> Self {
        Self {
            inner: Arc::new(Inner {
                detail: AtomicBool::new(false),
                rings: Mutex::new(Rings::default()),
                start: Instant::now(),
            }),
        }
    }
}

impl DiagnosticsSink {
    /// Whether detail events are being recorded.
    pub(crate) fn detail_enabled(&self) -> bool {
        self.inner.detail.load(Ordering::Relaxed)
    }

    /// Turns detail recording on or off, recording the change when the value changes.
    pub(crate) fn set_detail(&self, on: bool) {
        if self.inner.detail.swap(on, Ordering::Relaxed) != on {
            self.record(None, EventKind::DiagnosticsToggled { enabled: on });
        }
    }

    /// Records an event. A detail event while detail is off returns at once.
    pub fn record(&self, wallet: Option<Address>, kind: EventKind) {
        let detail_on = self.detail_enabled();
        if kind.tier() == Tier::Detail && !detail_on {
            return;
        }
        let at_ms = self.inner.start.elapsed().as_millis() as u64;
        let unix_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |since| since.as_millis() as u64);
        self.inner
            .rings
            .lock_ignore_poison()
            .push(at_ms, unix_ms, wallet, kind, detail_on);
    }

    /// Reads the kept events that match the query.
    pub(crate) fn read(&self, query: &EventQuery) -> EventPage {
        self.inner.rings.lock_ignore_poison().read(query)
    }

    /// The switch and the stores' fill.
    pub(crate) fn status(&self) -> SinkStatus {
        let rings = self.inner.rings.lock_ignore_poison();
        let (black_box_events, main_events) = rings.len();
        SinkStatus {
            enabled: self.detail_enabled(),
            latest_seq: rings.latest_seq(),
            black_box_events,
            main_events,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_detail_record_while_off_leaves_nothing() {
        let sink = DiagnosticsSink::default();
        sink.record(None, EventKind::PeerLeft { subject_id: 1 });
        assert_eq!(sink.status().latest_seq, 0);
    }

    #[test]
    fn turning_on_records_the_toggle_once() {
        let sink = DiagnosticsSink::default();
        sink.set_detail(true);
        sink.set_detail(true);
        assert!(sink.detail_enabled());
        let page = sink.read(&EventQuery::default());
        let toggles: Vec<_> = page
            .events
            .iter()
            .filter(|e| e.kind == EventKind::DiagnosticsToggled { enabled: true })
            .collect();
        assert_eq!(toggles.len(), 1);
        assert_eq!(page.events.len(), 1);
    }

    #[test]
    fn a_clone_records_into_the_same_rings_from_another_thread() {
        let sink = DiagnosticsSink::default();
        let clone = sink.clone();
        std::thread::spawn(move || clone.record(None, EventKind::PulseHandshakeTimedOut))
            .join()
            .unwrap();
        assert_eq!(sink.status().black_box_events, 1);
    }

    fn _sink_is_send_and_sync() {
        fn check<T: Send + Sync + 'static>() {}
        check::<DiagnosticsSink>();
    }
}
