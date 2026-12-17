//! Capacity signals of the connected peers: the round-trip time of their transport connection by
//! transport and region.

use std::time::Duration;

use dcl_metrics::{Descriptor, Histogram, Unit, histogram};

use super::labels::Transport;
use crate::pulse::geo::Continent;

const PEER_RTT: &str = "pulse_peer_rtt_seconds";

/// How often each connected peer's round-trip time is sampled.
pub const RTT_SAMPLE_INTERVAL: Duration = Duration::from_secs(5);

/// Upper bounds of the peer round-trip histogram, in seconds.
pub(crate) const PEER_RTT_BUCKETS: [f64; 10] =
    [0.015, 0.03, 0.05, 0.075, 0.1, 0.15, 0.2, 0.3, 0.5, 1.0];

pub const FAMILIES: &[Descriptor] = &[Descriptor::histogram(
    PEER_RTT,
    "Round-trip time of a connected peer's transport connection, by transport and the region \
     (continent) of its address. One sample per connected peer every 5 seconds, pending and \
     admitted peers alike: ENet's smoothed round-trip time, or the WebTransport connection's \
     smoothed round-trip time as last refreshed. The region reads unknown when no region data \
     is configured.",
    Some(Unit::Seconds),
    &["transport", "region"],
    &PEER_RTT_BUCKETS,
)];

/// Makes every transport and region pair render at zero from process start.
pub fn register_series() {
    drop(RttHandles::new());
}

/// The round-trip histogram of every transport and region pair, looked up once per sampling pass
/// so recording a sample is a call on a handle.
pub struct RttHandles {
    histograms: [[Histogram; Continent::ALL.len()]; Transport::ALL.len()],
}

impl RttHandles {
    pub fn new() -> Self {
        Self {
            histograms: Transport::ALL.map(|transport| {
                Continent::ALL.map(|region| {
                    histogram!(
                        PEER_RTT,
                        "transport" => transport.label(),
                        "region" => region.label()
                    )
                })
            }),
        }
    }

    /// Records one peer's round-trip time.
    pub fn record(&self, transport: Transport, region: Continent, rtt: Duration) {
        self.histograms[transport.index()][region.index()].record(rtt.as_secs_f64());
    }
}

impl Default for RttHandles {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pulse::metrics::render_recorded;

    #[test]
    fn a_sample_lands_in_the_buckets_of_its_pair() {
        let rendered = render_recorded(|| {
            RttHandles::new().record(
                Transport::WebTransport,
                Continent::Eu,
                Duration::from_millis(40),
            );
        });

        let line = |suffix: &str, extra: &str, value: u32| {
            format!(
                "{PEER_RTT}_{suffix}{{transport=\"webtransport\",region=\"eu\"{extra}}} {value}"
            )
        };
        let has = |expected: String| rendered.lines().any(|line| line == expected);
        assert!(has(line("count", "", 1)), "{rendered}");
        assert!(has(line("bucket", ",le=\"0.05\"", 1)), "{rendered}");
        assert!(has(line("bucket", ",le=\"0.03\"", 0)), "{rendered}");
    }
}
