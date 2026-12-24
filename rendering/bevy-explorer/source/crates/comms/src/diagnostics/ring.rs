//! The bounded stores behind the diagnostics stream.

use std::collections::VecDeque;

use alloy_core::primitives::Address;

use super::event::{DiagnosticEvent, EventKind, EventPage, EventQuery, Tier};

/// Lifecycle events kept in the black box.
pub(crate) const BLACK_BOX_CAPACITY: usize = 512;
/// Events kept in the main ring.
pub(crate) const MAIN_CAPACITY: usize = 20_000;
const DEFAULT_LIMIT: usize = 500;
const MAX_LIMIT: usize = 5_000;

/// The black box holds only lifecycle events and is always on; the main ring
/// holds everything recorded while detail is on, plus lifecycle events.
#[derive(Default)]
pub(crate) struct Rings {
    black_box: VecDeque<DiagnosticEvent>,
    main: VecDeque<DiagnosticEvent>,
    next_seq: u64,
}

fn push_bounded(ring: &mut VecDeque<DiagnosticEvent>, event: DiagnosticEvent, capacity: usize) {
    if ring.len() >= capacity {
        ring.pop_front();
    }
    ring.push_back(event);
}

fn above(ring: &VecDeque<DiagnosticEvent>, since: u64) -> Vec<&DiagnosticEvent> {
    let start = ring.partition_point(|e| e.seq <= since);
    ring.range(start..).collect()
}

impl Rings {
    /// Records an event and returns its seq, or `None` when it is a detail
    /// event and detail is off (it then takes no seq). The caller supplies the clocks.
    pub(crate) fn push(
        &mut self,
        at_ms: u64,
        unix_ms: u64,
        wallet: Option<Address>,
        kind: EventKind,
        detail_on: bool,
    ) -> Option<u64> {
        let tier = kind.tier();
        if tier == Tier::Detail && !detail_on {
            return None;
        }
        self.next_seq += 1;
        let event = DiagnosticEvent {
            seq: self.next_seq,
            at_ms,
            unix_ms,
            tier,
            layer: kind.layer(),
            wallet,
            kind,
        };
        if tier == Tier::Lifecycle {
            push_bounded(&mut self.black_box, event.clone(), BLACK_BOX_CAPACITY);
            if detail_on {
                push_bounded(&mut self.main, event, MAIN_CAPACITY);
            }
        } else {
            push_bounded(&mut self.main, event, MAIN_CAPACITY);
        }
        Some(self.next_seq)
    }

    /// Leaves a gap of `lost` seqs for events that could not be recorded, so a read across it is
    /// truncated.
    pub(crate) fn skip(&mut self, lost: u64) {
        self.next_seq += lost;
    }

    /// Reads both rings merged, each event once, oldest first.
    pub(crate) fn read(&self, query: &EventQuery) -> EventPage {
        let limit = match query.limit {
            0 => DEFAULT_LIMIT,
            n => n.min(MAX_LIMIT),
        };
        let mut merged = above(&self.black_box, query.since);
        merged.extend(above(&self.main, query.since));
        merged.sort_by_key(|e| e.seq);
        merged.dedup_by_key(|e| e.seq);

        // Seqs go only to kept and lost events, so with none evicted or lost the ones above
        // `since` are contiguous: fewer than that means the history is partial.
        let expected = self.next_seq.saturating_sub(query.since);
        let truncated = (merged.len() as u64) < expected;

        // One past the limit tells whether more match.
        let mut events: Vec<DiagnosticEvent> = merged
            .into_iter()
            .filter(|e| query.wallet.is_none_or(|w| e.wallet == Some(w)))
            .filter(|e| query.layer.is_none_or(|l| e.layer == l))
            .take(limit + 1)
            .cloned()
            .collect();
        let more = events.len() > limit;
        events.truncate(limit);
        EventPage {
            latest_seq: self.next_seq,
            truncated,
            more,
            events,
        }
    }

    /// The newest seq given out, 0 when none has been.
    pub(crate) fn latest_seq(&self) -> u64 {
        self.next_seq
    }

    /// The number of events held: (black box, main).
    pub(crate) fn len(&self) -> (usize, usize) {
        (self.black_box.len(), self.main.len())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diagnostics::Layer;

    fn lifecycle() -> EventKind {
        EventKind::PulseHandshakeTimedOut
    }

    fn detail() -> EventKind {
        EventKind::PeerLeft { subject_id: 1 }
    }

    fn wallet(n: u8) -> Address {
        Address::with_last_byte(n)
    }

    #[test]
    fn a_lifecycle_event_is_kept_while_off() {
        let mut rings = Rings::default();
        assert_eq!(rings.push(0, 0, None, lifecycle(), false), Some(1));
        assert_eq!(rings.len(), (1, 0));
    }

    #[test]
    fn a_detail_event_is_dropped_while_off_and_takes_no_seq() {
        let mut rings = Rings::default();
        assert_eq!(rings.push(0, 0, None, detail(), false), None);
        assert_eq!(rings.push(0, 0, None, lifecycle(), false), Some(1));
    }

    #[test]
    fn while_on_lifecycle_goes_to_both_rings_and_detail_to_main() {
        let mut rings = Rings::default();
        rings.push(0, 0, None, lifecycle(), true);
        rings.push(0, 0, None, detail(), true);
        assert_eq!(rings.len(), (1, 2));
    }

    #[test]
    fn the_black_box_keeps_its_newest_512() {
        let mut rings = Rings::default();
        for _ in 0..600 {
            rings.push(0, 0, None, lifecycle(), false);
        }
        assert_eq!(rings.len().0, 512);
        let page = rings.read(&EventQuery::default());
        assert_eq!(page.events[0].seq, 89);
    }

    #[test]
    fn the_main_ring_keeps_its_newest_20000() {
        let mut rings = Rings::default();
        for _ in 0..20_005 {
            rings.push(0, 0, None, detail(), true);
        }
        assert_eq!(rings.len().1, 20_000);
    }

    #[test]
    fn a_read_merges_both_rings_once_each_in_seq_order() {
        let mut rings = Rings::default();
        rings.push(0, 0, None, lifecycle(), false);
        rings.push(0, 0, None, detail(), true);
        rings.push(0, 0, None, lifecycle(), true);
        let page = rings.read(&EventQuery::default());
        let seqs: Vec<u64> = page.events.iter().map(|e| e.seq).collect();
        assert_eq!(seqs, vec![1, 2, 3]);
        assert_eq!(page.latest_seq, 3);
    }

    #[test]
    fn a_read_filters_by_wallet_and_layer_and_pages_by_since() {
        let mut rings = Rings::default();
        rings.push(0, 0, Some(wallet(1)), detail(), true); // 1
        rings.push(0, 0, Some(wallet(2)), detail(), true); // 2
        rings.push(0, 0, Some(wallet(1)), detail(), true); // 3
        rings.push(
            0,
            0,
            Some(wallet(1)),
            EventKind::Mark { note: "x".into() },
            true,
        ); // 4

        let first = rings.read(&EventQuery {
            wallet: Some(wallet(1)),
            limit: 1,
            ..Default::default()
        });
        assert_eq!(first.events.len(), 1);
        assert_eq!(first.events[0].seq, 1);
        let next = rings.read(&EventQuery {
            since: first.events[0].seq,
            wallet: Some(wallet(1)),
            limit: 1,
            ..Default::default()
        });
        assert_eq!(next.events[0].seq, 3);

        let diag = rings.read(&EventQuery {
            layer: Some(Layer::Diagnostics),
            ..Default::default()
        });
        assert_eq!(diag.events.len(), 1);
        assert_eq!(diag.events[0].seq, 4);
    }

    /// A read returns the oldest matching events first, so a page that stops at its limit says so;
    /// the reader pages on from the seq of the last event it received.
    #[test]
    fn a_page_cut_at_its_limit_says_more_events_match() {
        let mut rings = Rings::default();
        rings.push(0, 0, Some(wallet(1)), detail(), true); // 1
        rings.push(0, 0, Some(wallet(2)), detail(), true); // 2
        rings.push(0, 0, Some(wallet(1)), detail(), true); // 3
        rings.push(0, 0, Some(wallet(1)), detail(), true); // 4

        let first = rings.read(&EventQuery {
            wallet: Some(wallet(1)),
            limit: 2,
            ..Default::default()
        });
        let seqs: Vec<u64> = first.events.iter().map(|e| e.seq).collect();
        assert_eq!(seqs, vec![1, 3]);
        assert!(first.more);
        assert_eq!(serde_json::to_value(&first).unwrap()["more"], true);

        let next = rings.read(&EventQuery {
            since: 3,
            wallet: Some(wallet(1)),
            limit: 2,
            ..Default::default()
        });
        let seqs: Vec<u64> = next.events.iter().map(|e| e.seq).collect();
        assert_eq!(seqs, vec![4]);
        assert!(!next.more);
    }

    #[test]
    fn a_read_from_before_the_oldest_kept_event_is_marked_truncated() {
        let mut rings = Rings::default();
        for _ in 0..600 {
            rings.push(0, 0, None, lifecycle(), false);
        }
        let all = rings.read(&EventQuery::default());
        assert!(all.truncated);
        let from_88 = rings.read(&EventQuery {
            since: 88,
            ..Default::default()
        });
        assert!(!from_88.truncated);
        let from_end = rings.read(&EventQuery {
            since: 600,
            ..Default::default()
        });
        assert!(from_end.events.is_empty());
        assert!(!from_end.truncated);
    }

    #[test]
    fn a_read_across_detail_evicted_behind_an_old_lifecycle_event_is_marked_truncated() {
        let mut rings = Rings::default();
        rings.push(0, 0, None, lifecycle(), false); // 1
        for _ in 0..20_005 {
            rings.push(0, 0, None, detail(), true); // 2..=20_006
        }
        let from_start = rings.read(&EventQuery::default());
        assert!(from_start.truncated);
        let from_6 = rings.read(&EventQuery {
            since: 6,
            ..Default::default()
        });
        assert!(!from_6.truncated);
    }

    #[test]
    fn an_event_serializes_flat_with_a_lowercase_wallet() {
        let mut rings = Rings::default();
        rings.push(
            5,
            7,
            Some(wallet(1)),
            EventKind::PeerLeft { subject_id: 3 },
            true,
        );
        let page = rings.read(&EventQuery::default());
        let json = serde_json::to_value(&page.events[0]).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "seq": 1,
                "atMs": 5,
                "unixMs": 7,
                "tier": "detail",
                "layer": "pulse",
                "wallet": "0x0000000000000000000000000000000000000001",
                "kind": "peerLeft",
                "subjectId": 3,
            })
        );
        let no_wallet = DiagnosticEvent {
            wallet: None,
            ..page.events[0].clone()
        };
        let json = serde_json::to_value(&no_wallet).unwrap();
        assert!(json.get("wallet").is_none());
    }
}
