//! When a sending browser's QUIC sends again what the path only delays.
//!
//! Chrome arms its first probe at the later of two times: the probe timeout after the oldest
//! packet in flight, and one and a half round trips after the newest (QUICHE's
//! `QuicSentPacketManager::GetRetransmissionTime`). It learns the round trip from the
//! acknowledgements, so the first burst into a bottleneck waits longer than a timeout learnt while
//! the path stood empty, and Chrome sends the oldest reliable data in flight once more, or a ping
//! if there is none. The bottleneck carries that copy too, and the sends behind it wait for it or
//! find the queue full.
//!
//! A packet counts as lost by the packets acknowledged past it alone. QUIC's time rule, 9/8 of a
//! round trip after it was sent, is left out, so a lone lost packet draws more probes than Chrome's.

use super::PROBE_ACK_DELAY_MS;

/// What the two hosts add to the round trip. On the live rig an acknowledgement came 1.7, 2.7 and
/// 3.7 ms later than the relay's delay, its bottleneck and the acknowledgement delay explain at the
/// 10th, 50th and 90th percentiles (929 packets of three sessions that found the bottleneck empty).
const HOSTS_MS: f64 = 2.7;
/// A packet this many behind the newest acknowledged one is lost.
const PACKET_THRESHOLD: u64 = 3;

struct InFlight {
    number: u64,
    sent_ms: f64,
    /// When an acknowledgement sent as it arrives reaches the sender; `None` if the path lost it.
    answer_ms: Option<f64>,
    /// The payload bytes of the reliable data it carries, which a probe sends again.
    reliable: Option<usize>,
}

/// A probe the timer sent.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) struct Probe {
    pub at_ms: f64,
    /// The payload bytes of the reliable data it repeats; `None` for a ping.
    pub reliable: Option<usize>,
}

/// The probe timer of one connection's sender. The peer acknowledges every second packet at once
/// and a single one after [`PROBE_ACK_DELAY_MS`].
pub(super) struct BrowserProbes {
    smoothed_ms: f64,
    deviation_ms: f64,
    least_ms: f64,
    in_flight: Vec<InFlight>,
    /// The packet that arrived and waits for a second one or the acknowledgement delay, and when
    /// an acknowledgement sent as it arrived would have come.
    waits: Option<(u64, f64)>,
    next_number: u64,
    last_sent_ms: f64,
    /// Probes since the last acknowledgement.
    unanswered: i32,
}

enum Event {
    Arrival(u64),
    Acknowledgement,
    Probe,
}

impl BrowserProbes {
    /// The sender of a connection that has been quiet on a path of this round trip.
    pub fn new(round_trip_ms: f64) -> Self {
        Self {
            smoothed_ms: round_trip_ms + HOSTS_MS,
            deviation_ms: 0.0,
            least_ms: round_trip_ms + HOSTS_MS,
            in_flight: Vec::new(),
            waits: None,
            next_number: 0,
            last_sent_ms: f64::NEG_INFINITY,
            unanswered: 0,
        }
    }

    /// A packet went at `sent_ms`, no earlier than the one before. `answer_ms`: when the path alone
    /// would bring back an acknowledgement sent as it arrives; `None` if the path lost it.
    pub fn sent(&mut self, sent_ms: f64, answer_ms: Option<f64>, reliable: Option<usize>) {
        self.in_flight.push(InFlight {
            number: self.next_number,
            sent_ms,
            answer_ms: answer_ms.map(|at_ms| at_ms + HOSTS_MS),
            reliable,
        });
        self.next_number += 1;
        self.last_sent_ms = sent_ms;
    }

    /// The next probe due by `now_ms`, which the caller sends and reports to [`Self::sent`].
    pub fn due(&mut self, now_ms: f64) -> Option<Probe> {
        while let Some((at_ms, event)) = self.next().filter(|(at_ms, _)| *at_ms <= now_ms) {
            match event {
                Event::Arrival(number) if self.waits.is_none() => {
                    self.waits = Some((number, at_ms));
                }
                Event::Arrival(_) => self.acknowledge(at_ms, 0.0),
                Event::Acknowledgement => self.acknowledge(at_ms, PROBE_ACK_DELAY_MS),
                Event::Probe => {
                    self.unanswered += 1;
                    let reliable = self
                        .in_flight
                        .iter_mut()
                        .find_map(|sent| sent.reliable.take());
                    return Some(Probe { at_ms, reliable });
                }
            }
        }
        None
    }

    fn next(&self) -> Option<(f64, Event)> {
        let waits = self.waits.map(|(number, _)| number);
        let arrival = self
            .in_flight
            .iter()
            .filter(|sent| Some(sent.number) != waits)
            .filter_map(|sent| Some((sent.answer_ms?, Event::Arrival(sent.number))));
        let acknowledgement = self
            .waits
            .map(|(_, at_ms)| (at_ms + PROBE_ACK_DELAY_MS, Event::Acknowledgement));
        let probe = self
            .in_flight
            .first()
            .map(|oldest| (self.probe_at(oldest.sent_ms), Event::Probe));
        arrival
            .chain(acknowledgement)
            .chain(probe)
            .min_by(|(a, _), (b, _)| a.total_cmp(b))
    }

    fn probe_at(&self, oldest_ms: f64) -> f64 {
        let timeout = self.smoothed_ms + (2.0 * self.deviation_ms).max(1.0) + PROBE_ACK_DELAY_MS;
        if self.unanswered == 0 {
            (oldest_ms + timeout).max(self.last_sent_ms + 1.5 * self.smoothed_ms)
        } else {
            self.last_sent_ms + timeout * 2f64.powi(self.unanswered)
        }
    }

    /// Everything that arrived is acknowledged at `at_ms`, the newest of it after `delay_ms`.
    fn acknowledge(&mut self, at_ms: f64, delay_ms: f64) {
        let arrived = |sent: &InFlight| sent.answer_ms.is_some_and(|answer| answer <= at_ms);
        self.waits = None;
        self.unanswered = 0;
        let Some(newest) = self.in_flight.iter().rev().find(|sent| arrived(sent)) else {
            return;
        };
        let (number, round_trip) = (newest.number, at_ms - newest.sent_ms);
        self.least_ms = self.least_ms.min(round_trip);
        // a delay that would make the path faster than it has ever been is not taken off
        let sample = if round_trip - delay_ms >= self.least_ms {
            round_trip - delay_ms
        } else {
            round_trip
        };
        self.deviation_ms += ((self.smoothed_ms - sample).abs() - self.deviation_ms) / 4.0;
        self.smoothed_ms += (sample - self.smoothed_ms) / 8.0;
        self.in_flight
            .retain(|sent| !arrived(sent) && sent.number + PACKET_THRESHOLD > number);
    }
}
