//! A seeded model of one network path, for replaying the movement and animation of another player
//! under chosen network conditions: delay, jitter, rare long delays, loss in bursts, reordering,
//! duplicates, a bottleneck with a queue, stalls, and the timing the end host itself gives its sends ([`HostPath`]). It knows nothing of
//! Bevy or of what it carries, and draws from a seeded generator ([`SeededDraws`]), so the same
//! seed gives the same deliveries on every run and platform. The replication rig's tests replay
//! scripted players through it, and the self replica (`crate::self_replica`) sends this client's
//! own player through it.
//!
//! A [`Link`] is one direction of one connection, and each send names the delivery of its channel:
//! Pulse inputs and deltas go unreliable and sequenced, Pulse joins, full states, emotes and
//! resyncs go reliable and ordered, and LiveKit data goes unreliable. The channels of a link share
//! its path: one chain of losses, one generator of delays and one stall, so a burst that loses a
//! delta also holds back the reliable send beside it. The loss chain steps once a transmission, in
//! time order. A reliable channel loses nothing: a lost send is sent again after a retransmission
//! timeout that doubles on each retry, and what follows it on that channel waits for it, as ENet's
//! reliable channel does. A retry is a transmission of its own when its timeout runs out, so it
//! meets the chain as the transmissions made meanwhile left it, not still inside the burst that
//! lost the first try. Over WebTransport ([`LinkSpec::webtransport`]) the transport's own probes
//! after a lost transmission are transmissions too, and step the chain as they go, and a lost
//! reliable send goes again once they are acknowledged. A browser's also sends again what a
//! bottleneck only delays ([`browser_probes`]).
//!
//! It models each channel's delivery rather than running ENet's own wire, as the Pulse transport's
//! seeded tests in `comms` do: a model is fast enough to replay many runs in a unit test, and it
//! delivers the same in every build.
//!
//! Times are milliseconds on the caller's clock, as `f64`.

use std::collections::VecDeque;

use common::seeded_draws::SeededDraws;

use browser_probes::BrowserProbes;

mod browser_probes;

/// How far a non-reordering jitter's draws may fall from the mean, in standard deviations.
pub(crate) const TRUNCATION_STD: f64 = 3.0;

/// How each send's delay varies around [`LinkSpec::one_way_ms`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Jitter {
    /// Off by up to [`LinkSpec::jitter_ms`] either way, drawn uniformly and independently: a send
    /// can overtake the one before it.
    #[default]
    Uniform,
    /// Off by up to [`LinkSpec::jitter_ms`] either way, drawn uniformly, and no send arrives
    /// before the one sent before it on the link, as a queue in the path delays them. Only
    /// [`LinkSpec::reorder`] reorders.
    Fifo,
    /// RFC 8868's non-reordering bounded delay variation: off by a Gaussian of standard deviation
    /// [`LinkSpec::jitter_ms`], cut at three of them, and no send arrives before the one sent
    /// before it on the link. A send held back holds back the ones behind it, which then arrive
    /// together. Only [`LinkSpec::reorder`] reorders.
    #[serde(rename = "nr")]
    NonReordering,
}

impl Jitter {
    /// Whether the jitter alone leaves the sends in the order they were made.
    pub fn keeps_order(self) -> bool {
        self != Jitter::Uniform
    }
}

/// The narrowest hop of a path: it passes the sends one after another at its rate, and a send that
/// would wait in its queue longer than the queue holds is dropped.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Bottleneck {
    /// Kilobits a second.
    pub rate_kbps: f64,
    /// The longest a send waits for the ones ahead of it.
    pub queue_ms: f64,
}

/// What the wire adds to each send's payload, bytes: the IPv4 and UDP headers (28) and a QUIC
/// short header, datagram frame and authentication tag (26). The size of a sender's
/// input counts the header its client puts ahead of it; the reliable messages on the other links,
/// none of which has a bottleneck in the shared cases, are weighed without theirs.
pub const WIRE_OVERHEAD_BYTES: usize = 54;

/// Rare long delays on top of the jitter, as a congested or wireless hop adds them: this share of
/// sends takes an extra delay drawn from an exponential distribution of this mean, cut at the
/// maximum. Under a jitter that keeps the order the sends behind a delayed one wait for it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Tail {
    /// The share of sends delayed, in `[0, 1]`.
    pub share: f64,
    pub mean_ms: f64,
    pub max_ms: f64,
}

/// The conditions of one direction of a path.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LinkSpec {
    /// The delay every send takes, before jitter.
    pub one_way_ms: f64,
    /// A delay ahead of the stretch the rest of the spec impairs: a send reaches it this long
    /// after it is made, so a stall ([`Self::stall`]) holds a send only once it has come this
    /// far and releases it after [`Self::one_way_ms`] alone. The production path between a
    /// deployed server and the observer's own network, which a stall of that network comes
    /// after. Without a stall it adds to the delay as [`Self::one_way_ms`] does.
    pub path_ms: f64,
    /// A delay past the stretch the rest of the spec impairs: the production path between the
    /// sender's own network and a deployed server, which a send crosses after that network and
    /// any stall of it.
    pub onward_ms: f64,
    /// How far each send's delay varies: the bound either way under [`Jitter::Uniform`] and
    /// [`Jitter::Fifo`], the standard deviation under [`Jitter::NonReordering`].
    pub jitter_ms: f64,
    pub jitter_shape: Jitter,
    pub tail: Option<Tail>,
    /// The share of sends lost, in `[0, 1)`.
    pub loss: f64,
    /// The mean number of sends a loss lasts. `1` or less loses each send on its own; more loses
    /// them in runs of that mean length (a two-state Gilbert-Elliott chain), at the same share.
    pub burst_len: f64,
    /// The share of sends held back by an extra [`Self::reorder_delay_ms`], so that later sends
    /// overtake them.
    pub reorder: f64,
    /// How long a reordered send is held back; `None` for [`Self::reorder_delay_ms`]'s default.
    pub reorder_ms: Option<f64>,
    /// The share of the sends the path does not lose that it carries twice, each copy with a delay
    /// of its own. The transport hands the first copy to arrive over and drops the other, as ENet
    /// and QUIC do, so a duplicate shows only when it overtakes the original.
    pub duplicate: f64,
    pub bottleneck: Option<Bottleneck>,
    /// The path is blocked for a while: sends made then, and sends on their way that would arrive
    /// then, wait in it and leave at its end, one behind the other ([`STALL_DRAIN_MS`]).
    pub stall: Option<Stall>,
    /// The end host's own timing under the network: when a send leaves it for the path.
    pub host: Option<HostPath>,
    /// The connection is WebTransport, as the live clients' Pulse connection is: when no other
    /// transmission follows a lost one within [`Self::probe_timeout_ms`], QUIC sends a pair of
    /// probes then, which carry nothing the channels deliver but take two steps of the loss chain,
    /// so a burst spends itself on them. Without it the chain steps only on the channels' sends.
    pub webtransport: bool,
}

/// When a path is blocked: from [`Self::at_ms`] for [`Self::ms`], and again every
/// [`Self::every_ms`] as a mobile link's handovers or a Wi-Fi scan's power-save spikes come. With
/// a spread, a seeded draw places the first stall and each repeat, so the same seed stalls at the
/// same times; without one they fall at set times.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Stall {
    /// When the first stall starts, milliseconds; with [`Self::start_spread_ms`], the earliest it
    /// can.
    pub at_ms: f64,
    /// How long each stall lasts.
    pub ms: f64,
    /// The time from one stall's start to the next one's; `None` stalls once, as does a period no
    /// longer than the stall.
    pub every_ms: Option<f64>,
    /// The first stall starts at a uniform draw up to this long after [`Self::at_ms`].
    pub start_spread_ms: f64,
    /// Each repeat starts up to this long earlier or later than [`Self::every_ms`] after the one
    /// before, drawn uniformly, and never sooner than [`STALL_MIN_GAP_MS`] after that one ends, as
    /// the live tools' relay places them.
    pub spread_ms: f64,
    /// The seed of the draws that place the stalls. The links of one connection share it, so
    /// they stall together.
    pub seed: u64,
}

/// The shortest time between the end of one stall and the start of the next when a spread places
/// them.
pub const STALL_MIN_GAP_MS: f64 = 100.0;

/// How far apart the sends a stall held leave it. A path passes what it held at its rate and not
/// in an instant, and the server, which reads whole milliseconds, takes such a burst in over more
/// than one: the live tools' relay lets the 28 to 30 inputs of a 3 s stall out over 0.7 to 2.3 ms,
/// 1.4 ms in the mean of 15.
pub const STALL_DRAIN_MS: f64 = 0.05;

impl Stall {
    /// The path blocked once, from `at_ms` to `end_ms`.
    pub const fn once(at_ms: f64, end_ms: f64) -> Self {
        Self {
            at_ms,
            ms: end_ms - at_ms,
            every_ms: None,
            start_spread_ms: 0.0,
            spread_ms: 0.0,
            seed: 0,
        }
    }

    /// The path blocked from `at_ms` to `end_ms`, and again every `every_ms` from then.
    pub const fn every(at_ms: f64, end_ms: f64, every_ms: f64) -> Self {
        Self {
            every_ms: Some(every_ms),
            ..Self::once(at_ms, end_ms)
        }
    }

    /// The stall moved `by_ms` later.
    pub fn shifted(self, by_ms: f64) -> Self {
        Self {
            at_ms: self.at_ms + by_ms,
            ..self
        }
    }

    /// Whether it comes back.
    fn repeats(&self) -> bool {
        self.every_ms.is_some_and(|every| every > self.ms)
    }
}

/// When an end host lets a send go, under the network: a browser client hands a datagram to its
/// network stack some milliseconds after the frame that made it, and a server sends a tick's
/// messages when its timer wakes. Each delay is a seeded draw of its own stream, and the host keeps
/// its sends in order. Measured on the live two-client rig with no impairment, where a relay beside
/// each client logs every datagram (see the constants).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct HostPath {
    /// A Gaussian of this standard deviation, cut at [`TRUNCATION_STD`] of them, on a floor of as
    /// many, so that no draw is negative: this part of the delay averages
    /// `TRUNCATION_STD × jitter_ms`.
    pub jitter_ms: f64,
    /// Rare longer holds on top, as a network's [`Tail`].
    pub tail: Option<Tail>,
    /// The host sends only when its timer wakes, this often: each send waits a uniform draw up to
    /// one period.
    pub timer_ms: f64,
    /// Its QUIC is Chrome's: at a bottleneck it sends reliable data again before the
    /// acknowledgement the queue holds up ([`browser_probes`]).
    pub browser_probes: bool,
}

impl HostPath {
    /// A browser client's send path for its Pulse inputs. On the live rig the inputs reach the
    /// relay with a spread against the frames that made them of 1.1 ms below and 1.3 ms above the
    /// median at the quartiles, 2.7 below and 4.5 above at the 5th and 95th percentiles, and 14.5
    /// above at the 99th (4255 inputs of steady movement in five headed sessions of three
    /// builds): a Gaussian of σ 1.6 ms, with 11 % of the sends held a further 6 ms on average,
    /// matches each of those within 0.3 ms.
    pub const BROWSER: HostPath = HostPath {
        jitter_ms: 1.6,
        tail: Some(Tail {
            share: 0.11,
            mean_ms: 6.0,
            max_ms: 40.0,
        }),
        timer_ms: 0.0,
        browser_probes: true,
    };
    /// A local Pulse server on the default Windows system timer of 15.625 ms, as the live rig ran
    /// before it raised the server's timer resolution: its 50 ms ticks come 46.9 or 62.5 ms apart, and 86 % of the messages to the observer reach its relay spread evenly
    /// over one timer period around the 50 ms grid (11013 in the same sessions; the rest, the
    /// transport's acknowledgements, fall anywhere). Each send here draws its wait on its own,
    /// which keeps that spread but not the ticks' pattern of intervals.
    pub const SERVER_TIMER: HostPath = HostPath {
        jitter_ms: 0.0,
        tail: None,
        timer_ms: 15.625,
        browser_probes: false,
    };
}

impl LinkSpec {
    /// A path that delivers everything after `one_way_ms`.
    pub const fn delay(one_way_ms: f64) -> Self {
        Self {
            one_way_ms,
            path_ms: 0.0,
            onward_ms: 0.0,
            jitter_ms: 0.0,
            jitter_shape: Jitter::Uniform,
            tail: None,
            loss: 0.0,
            burst_len: 1.0,
            reorder: 0.0,
            reorder_ms: None,
            duplicate: 0.0,
            bottleneck: None,
            stall: None,
            host: None,
            webtransport: false,
        }
    }

    /// The delay every send takes before jitter, the path to the server included
    /// ([`Self::server_path_ms`]).
    pub fn delay_ms(&self) -> f64 {
        self.server_path_ms() + self.one_way_ms
    }

    /// The path to a deployed server on this hop, whichever side of the impaired stretch it lies
    /// on ([`Self::path_ms`], [`Self::onward_ms`]).
    pub fn server_path_ms(&self) -> f64 {
        self.path_ms + self.onward_ms
    }

    /// How long a reordered send is held back beyond its delay: [`Self::reorder_ms`], or by
    /// default the jitter, and no less than 20 ms.
    pub fn reorder_delay_ms(&self) -> f64 {
        self.reorder_ms.unwrap_or(self.jitter_ms.max(20.0))
    }

    /// How long a reliable channel waits before sending a lost send again the first time: the
    /// round trip plus four times its spread, as ENet estimates it, and no less than 30 ms. Over
    /// WebTransport ([`Self::webtransport`]) QUIC sends it again once it learns of the loss: its
    /// probes go at the probe timeout ([`Self::probe_timeout_ms`]), cross this hop and are
    /// acknowledged over a clean way back, so the probe timeout and the round trip. On the live rig
    /// a lost full state goes again 91 ms after it at the median under a 30 ms hop. Each further
    /// retry waits twice as long as the one before, as ENet's and QUIC's backoffs do.
    pub fn retransmit_timeout_ms(&self) -> f64 {
        if self.webtransport {
            return self.probe_timeout_ms() + self.round_trip_ms();
        }
        (2.0 * self.delay_ms() + 4.0 * self.jitter_ms).max(30.0)
    }

    /// How long a WebTransport connection waits after a lost transmission before it probes
    /// ([`Self::webtransport`]): the round trip and QUIC's 25 ms acknowledgement delay. The live
    /// tools' relay impairs one way of a connection and leaves the other clean, so the round trip
    /// is this one hop. On the live rig the server's probes follow a lost datagram by 59 to 60 ms
    /// at the median under a 30 ms hop.
    pub fn probe_timeout_ms(&self) -> f64 {
        self.round_trip_ms() + PROBE_ACK_DELAY_MS
    }

    /// A WebTransport connection's round trip: this hop once, as the way back is clean, and the
    /// path to the server ([`Self::server_path_ms`]) there and back.
    fn round_trip_ms(&self) -> f64 {
        self.one_way_ms + 2.0 * self.server_path_ms()
    }
}

/// QUIC's default maximum acknowledgement delay, which its probe timeout waits on top of the
/// round trip.
const PROBE_ACK_DELAY_MS: f64 = 25.0;

/// How many probes a WebTransport connection sends when its probe timeout runs out.
const PROBES: u64 = 2;

/// How a channel delivers. A link carries at most one channel of each kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Delivery {
    /// Each send arrives once or not at all, in whatever order the path leaves them.
    Unreliable,
    /// As [`Self::Unreliable`], and a send older than one already delivered is dropped.
    UnreliableSequenced,
    /// Every send arrives, in the order sent.
    ReliableOrdered,
}

/// What a link did with its sends.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct LinkStats {
    pub sent: u64,
    /// Sends the path lost and that never arrived (unreliable channels only), those its queue
    /// dropped among them.
    pub lost: u64,
    /// Transmissions the queue of the path's bottleneck dropped ([`LinkSpec::bottleneck`]).
    pub queue_dropped: u64,
    /// Transmissions the path carried twice ([`LinkSpec::duplicate`]).
    pub duplicated: u64,
    /// Lost transmissions a reliable channel sent again.
    pub retransmits: u64,
    /// Sends handed over by [`Link::deliver`].
    pub delivered: u64,
    /// Sends the sequenced channel dropped because a newer one arrived first.
    pub dropped_stale: u64,
    /// Probes a WebTransport link sent: after a lost transmission ([`LinkSpec::webtransport`]), or
    /// a browser's into a bottleneck ([`HostPath::browser_probes`]).
    pub probes: u64,
    /// The browser's probes among them that sent reliable data again.
    pub repeats: u64,
}

struct InFlight<T> {
    arrival_ms: f64,
    index: u64,
    delivery: Delivery,
    payload: T,
}

/// A reliable send the path has not yet got through, or one waiting for an earlier one to.
struct Reliable<T> {
    index: u64,
    payload: T,
    /// When its next transmission goes, and the timeout after that one; `None` once one got
    /// through.
    next_attempt: Option<(f64, f64)>,
    /// When the transmission that got through arrives, before it waits for the sends ahead.
    arrival_ms: f64,
}

/// One direction of one connection, with its channels.
pub struct Link<T> {
    spec: LinkSpec,
    draws: SeededDraws,
    /// Whether the Gilbert-Elliott chain is in its losing state.
    losing: bool,
    /// When a WebTransport link probes after its last transmission, which it lost; `None` once
    /// another transmission or the probes went.
    probe_at: Option<f64>,
    next_index: u64,
    /// The arrival of the last reliable send, which every later one waits for.
    last_reliable_arrival_ms: f64,
    /// Reliable sends, in order, from the oldest one not yet through.
    reliable: VecDeque<Reliable<T>>,
    /// The newest send the sequenced channel delivered.
    newest_sequenced: Option<u64>,
    /// The latest arrival so far, which no later send may come before under a jitter that keeps
    /// the order ([`Jitter::keeps_order`]).
    clump_floor_ms: f64,
    /// When the path's bottleneck has passed what it took so far ([`LinkSpec::bottleneck`]).
    busy_until_ms: f64,
    /// How many bytes a payload takes, for the bottleneck.
    size: fn(&T) -> usize,
    /// The host's draws ([`HostPath`]), a stream apart from the path's, so a host leaves the
    /// path's own draws as they were.
    host_draws: SeededDraws,
    /// When the host let the last send go, which no later send may go before.
    host_floor_ms: f64,
    /// The probe timer of a browser that sends into a bottleneck, from its first send there.
    browser_probes: Option<BrowserProbes>,
    /// The stalls a spread placed so far, in order, the stall they were placed for and the draws
    /// that place the next ([`Self::stall_end`]).
    stalls: Vec<(f64, f64)>,
    stalls_of: Option<Stall>,
    stall_draws: SeededDraws,
    /// The end of the stall that last held a send, when it lets the next one go, and the draws of
    /// where in a millisecond it lets the first go.
    draining: Option<(f64, f64)>,
    drain_draws: SeededDraws,
    in_flight: Vec<InFlight<T>>,
    stats: LinkStats,
}

/// The mix of a link's host stream ([`SeededDraws::mixed`]).
const HOST_STREAM: u64 = 0x2545_F491_4F6C_DD1D;
/// The mix of the stream that places a stall with a spread.
const STALL_STREAM: u64 = 0x9FB2_1C65_1E98_DF25;
/// The mix of the stream that places the end of a stall within its millisecond.
const DRAIN_STREAM: u64 = 0x5851_F42D_4C95_7F2D;

/// A standard normal draw of `draws` cut at [`TRUNCATION_STD`]: a draw past it is drawn again.
pub(crate) fn truncated_gaussian(draws: &mut SeededDraws) -> f64 {
    loop {
        // Box-Muller; `1 - draw` is in (0, 1], so its logarithm is finite
        let radius = (-2.0 * (1.0 - draws.draw()).ln()).sqrt();
        let z = radius * (std::f64::consts::TAU * draws.draw()).cos();
        if z.abs() <= TRUNCATION_STD {
            return z;
        }
    }
}

/// The extra delay `tail` gives one send, from `draws`: none for most.
fn tail_delay(tail: Option<Tail>, draws: &mut SeededDraws) -> f64 {
    let Some(tail) = tail.filter(|tail| tail.share > 0.0) else {
        return 0.0;
    };
    if draws.draw() < tail.share {
        let extra = -tail.mean_ms * (1.0 - draws.draw()).ln();
        extra.clamp(0.0, tail.max_ms.max(0.0))
    } else {
        0.0
    }
}

impl<T> Link<T> {
    pub fn new(spec: LinkSpec, seed: u64) -> Self {
        Self {
            spec,
            draws: SeededDraws::new(seed),
            losing: false,
            probe_at: None,
            next_index: 0,
            last_reliable_arrival_ms: f64::NEG_INFINITY,
            reliable: VecDeque::new(),
            newest_sequenced: None,
            clump_floor_ms: f64::NEG_INFINITY,
            busy_until_ms: f64::NEG_INFINITY,
            size: |_| 0,
            host_draws: SeededDraws::mixed(seed, HOST_STREAM),
            host_floor_ms: f64::NEG_INFINITY,
            browser_probes: None,
            stalls: Vec::new(),
            stalls_of: None,
            stall_draws: SeededDraws::mixed(0, STALL_STREAM),
            draining: None,
            drain_draws: SeededDraws::mixed(seed, DRAIN_STREAM),
            in_flight: Vec::new(),
            stats: LinkStats::default(),
        }
    }

    /// The link with its payloads measured by `size`, bytes, which a bottleneck passes at its rate
    /// with [`WIRE_OVERHEAD_BYTES`] on top; without it a payload takes none.
    pub fn sized(self, size: fn(&T) -> usize) -> Self {
        Self { size, ..self }
    }

    /// Change the conditions from the next transmission on. Sends already on their way keep the
    /// arrival they were given.
    pub fn set_spec(&mut self, spec: LinkSpec) {
        self.spec = spec;
        // one of the two timers runs
        if self.browser_probes() {
            self.probe_at = None;
        } else {
            self.browser_probes = None;
        }
    }

    pub fn stats(&self) -> LinkStats {
        self.stats
    }

    /// Sends still in the path.
    #[cfg(test)]
    pub fn in_flight(&self) -> usize {
        self.in_flight.len() + self.reliable.len()
    }

    /// The stalls of the path that start before `until_ms`, as (start, end), from a millisecond
    /// scan.
    #[cfg(test)]
    pub fn stalls_before(&mut self, until_ms: f64) -> Vec<(f64, f64)> {
        let mut stalls = Vec::new();
        let mut t = 0.0;
        while t < until_ms {
            match self.stall_end(t) {
                Some(end) => {
                    stalls.push((t, end));
                    t = end;
                }
                None => t += 1.0,
            }
        }
        stalls
    }

    /// A uniform draw in `[0, 1)`.
    fn draw(&mut self) -> f64 {
        self.draws.draw()
    }

    /// Whether the path loses the transmission made at `at_ms`. Over WebTransport the probes due
    /// before it go first, and a lost one sets the next, unless the browser's own timer runs
    /// ([`BrowserProbes`]).
    fn lose(&mut self, at_ms: f64) -> bool {
        if !self.spec.webtransport || self.browser_probes() {
            return self.step();
        }
        self.probe(at_ms);
        let lost = self.step();
        if lost {
            self.probe_at = Some(at_ms + self.spec.probe_timeout_ms());
        }
        lost
    }

    /// The probes due before a transmission at `at_ms`: those of a lost transmission that no
    /// other followed within the probe timeout. A transmission sooner leaves none due.
    fn probe(&mut self, at_ms: f64) {
        if self
            .probe_at
            .take()
            .is_some_and(|probe_at| probe_at <= at_ms)
        {
            for _ in 0..PROBES {
                self.step();
            }
            self.stats.probes += PROBES;
        }
    }

    /// One step of the loss chain: whether it loses that transmission.
    fn step(&mut self) -> bool {
        let loss = self.spec.loss.clamp(0.0, 0.999);
        if loss <= 0.0 {
            return false;
        }
        if self.spec.burst_len <= 1.0 {
            return self.draw() < loss;
        }
        // Leave the losing state after a mean of `burst_len` sends; enter it at the rate that keeps
        // the long-run share at `loss`.
        let leave = 1.0 / self.spec.burst_len;
        let enter = loss * leave / (1.0 - loss);
        let roll = self.draw();
        self.losing = if self.losing {
            roll >= leave
        } else {
            roll < enter
        };
        self.losing
    }

    /// When the host lets a transmission made at `made_ms` go ([`HostPath`]): at once without
    /// one.
    fn depart(&mut self, made_ms: f64) -> f64 {
        let Some(host) = self.spec.host else {
            return made_ms;
        };
        let draws = &mut self.host_draws;
        let mut hold = 0.0;
        if host.jitter_ms > 0.0 {
            hold += (TRUNCATION_STD + truncated_gaussian(draws)) * host.jitter_ms;
        }
        hold += tail_delay(host.tail, draws);
        if host.timer_ms > 0.0 {
            hold += draws.draw() * host.timer_ms;
        }
        let departure = (made_ms + hold).max(self.host_floor_ms);
        self.host_floor_ms = departure;
        departure
    }

    /// When a transmission of `bytes` made at `made_ms` that the path does not lose arrives, or
    /// `None` when the queue of its bottleneck drops it. Transmissions come in time order. The
    /// bottleneck and a stall take it from when it has crossed the path ahead
    /// ([`LinkSpec::path_ms`]). A send carried twice arrives with its first copy.
    fn arrival(&mut self, made_ms: f64, bytes: usize) -> Option<f64> {
        let departure = self.depart(made_ms);
        self.send_browser_probes(departure);
        let sent_ms = departure + self.spec.path_ms;
        let first = self.carry(sent_ms, bytes)? + self.spec.onward_ms;
        if self.spec.duplicate > 0.0 && self.draw() < self.spec.duplicate {
            self.stats.duplicated += 1;
            // a copy the queue has no room for leaves the first
            return Some(
                self.carry(sent_ms, bytes)
                    .map_or(first, |copy| first.min(copy + self.spec.onward_ms)),
            );
        }
        Some(first)
    }

    /// When the bottleneck has passed a send of `bytes` that reaches it at `sent_ms`, or `None`
    /// when it would wait longer than the queue holds; at once without a bottleneck.
    fn queue(&mut self, sent_ms: f64, bytes: usize) -> Option<f64> {
        let Some(bottleneck) = self.spec.bottleneck else {
            return Some(sent_ms);
        };
        let start = self.busy_until_ms.max(sent_ms);
        if start - sent_ms > bottleneck.queue_ms {
            self.stats.queue_dropped += 1;
            return None;
        }
        // a kilobit a second is a bit a millisecond
        let bits = ((bytes + WIRE_OVERHEAD_BYTES) * 8) as f64;
        self.busy_until_ms = start + bits / bottleneck.rate_kbps;
        Some(self.busy_until_ms)
    }

    /// Whether a browser sends into a bottleneck here, which its probes take a share of.
    fn browser_probes(&self) -> bool {
        self.spec.webtransport
            && self.spec.bottleneck.is_some()
            && self.spec.host.is_some_and(|host| host.browser_probes)
    }

    /// Tells the browser's probe timer of a transmission that left the host at `sent_ms`.
    /// `reliable`: the bytes of its data, when a probe may send them again.
    fn note_sent(&mut self, sent_ms: f64, arrival_ms: Option<f64>, reliable: Option<usize>) {
        if !self.browser_probes() {
            return;
        }
        let back_ms = self.spec.server_path_ms();
        let round_trip_ms = self.spec.round_trip_ms();
        self.browser_probes
            .get_or_insert_with(|| BrowserProbes::new(round_trip_ms))
            .sent(sent_ms, arrival_ms.map(|at| at + back_ms), reliable);
    }

    /// Sends the browser's probes due by `now_ms`. A copy takes its share of the bottleneck and
    /// nothing else: the send it repeats is ahead of it.
    fn send_browser_probes(&mut self, now_ms: f64) {
        while let Some(probe) = self
            .browser_probes
            .as_mut()
            .and_then(|probes| probes.due(now_ms))
        {
            let arrival = if self.step() {
                None
            } else {
                self.carry(
                    probe.at_ms + self.spec.path_ms,
                    probe.reliable.unwrap_or_default(),
                )
                .map(|at| at + self.spec.onward_ms)
            };
            self.stats.probes += 1;
            self.stats.repeats += u64::from(probe.reliable.is_some());
            self.note_sent(probe.at_ms, arrival, probe.reliable);
        }
    }

    /// When one copy of a send that reaches the hop at `sent_ms` arrives, unless the queue drops
    /// it. A stall releases it the hop's own delay before it arrives.
    fn carry(&mut self, sent_ms: f64, bytes: usize) -> Option<f64> {
        let sent_ms = self.queue(sent_ms, bytes)?;
        let jitter = match self.spec.jitter_shape {
            Jitter::Uniform | Jitter::Fifo => (self.draw() * 2.0 - 1.0) * self.spec.jitter_ms,
            Jitter::NonReordering => truncated_gaussian(&mut self.draws) * self.spec.jitter_ms,
        };
        // A draw below a zero delay is held at zero, which lengthens the mean once the jitter
        // reaches that far (`/net_impair` refuses a non-reordering jitter past a third of the
        // delay for it).
        let mut delay = (self.spec.one_way_ms + jitter).max(0.0);
        delay += tail_delay(self.spec.tail, &mut self.draws);
        let reordered = self.spec.reorder > 0.0 && self.draw() < self.spec.reorder;
        if reordered {
            delay += self.spec.reorder_delay_ms();
        }
        let arrival = match self
            .stall_end(sent_ms)
            .or_else(|| self.stall_end(sent_ms + delay))
        {
            Some(end) => self.drain(end) + delay,
            None => self.behind_drain(sent_ms) + delay,
        };
        // A reordered send is overtaken: the sends behind it wait neither for it nor, on its
        // account, for each other.
        if self.spec.jitter_shape.keeps_order() && !reordered {
            let arrival = arrival.max(self.clump_floor_ms);
            self.clump_floor_ms = arrival;
            Some(arrival)
        } else {
            Some(arrival)
        }
    }

    /// When the stall that ends at `end_ms` lets the next send it holds go.
    fn drain(&mut self, end_ms: f64) -> f64 {
        let at = match self.draining {
            Some((end, next)) if end == end_ms => next,
            _ => end_ms + self.drain_draws.draw(),
        };
        self.draining = Some((end_ms, at + STALL_DRAIN_MS));
        at
    }

    /// When a send that reaches the open path at `sent_ms` leaves it: behind what the last stall
    /// still lets out.
    fn behind_drain(&mut self, sent_ms: f64) -> f64 {
        match self.draining {
            Some((end, next)) if (end..next).contains(&sent_ms) => self.drain(end),
            _ => sent_ms,
        }
    }

    /// The end of the stall that blocks the path at `at_ms`, if one does.
    fn stall_end(&mut self, at_ms: f64) -> Option<f64> {
        let stall = self.spec.stall?;
        if stall.spread_ms <= 0.0 && stall.start_spread_ms <= 0.0 {
            // set times: the repeat that `at_ms` falls in, if any
            let shift = match stall.every_ms {
                Some(every) if stall.repeats() && at_ms >= stall.at_ms => {
                    ((at_ms - stall.at_ms) / every).floor() * every
                }
                _ => 0.0,
            };
            let (start, end) = (stall.at_ms + shift, stall.at_ms + stall.ms + shift);
            return (start..end).contains(&at_ms).then_some(end);
        }
        self.place_stalls(stall, at_ms);
        let after = self.stalls.partition_point(|(start, _)| *start <= at_ms);
        let (_, end) = *self.stalls.get(after.checked_sub(1)?)?;
        (at_ms < end).then_some(end)
    }

    /// Place the stalls of `stall` until one starts past `at_ms`, or the only one: the first a
    /// draw into its start spread, each repeat a draw off its period after the one before. A
    /// stall of other times starts over.
    fn place_stalls(&mut self, stall: Stall, at_ms: f64) {
        if self.stalls_of != Some(stall) {
            self.stalls.clear();
            self.stalls_of = Some(stall);
            self.stall_draws = SeededDraws::mixed(stall.seed, STALL_STREAM);
            let start = stall.at_ms + self.stall_draws.draw() * stall.start_spread_ms;
            self.stalls.push((start, start + stall.ms));
        }
        if !stall.repeats() {
            return;
        }
        let every = stall.every_ms.unwrap_or_default();
        while let Some(&(start, _)) = self.stalls.last().filter(|(start, _)| *start <= at_ms) {
            let gap = (every + (self.stall_draws.draw() * 2.0 - 1.0) * stall.spread_ms)
                .max(stall.ms + STALL_MIN_GAP_MS);
            self.stalls.push((start + gap, start + gap + stall.ms));
        }
    }

    /// Make every reliable transmission and browser's probe due by `now_ms`, earliest first, and
    /// hand the reliable sends that got through, and every one before them, to the path.
    fn advance(&mut self, now_ms: f64) {
        loop {
            // the earliest due transmission; on a tie, the older send's
            let due = self
                .reliable
                .iter()
                .enumerate()
                .filter_map(|(i, sent)| sent.next_attempt.map(|attempt| (i, attempt)))
                .filter(|(_, (at, _))| *at <= now_ms)
                .min_by(|a, b| a.1 .0.total_cmp(&b.1 .0));
            self.send_browser_probes(due.map_or(now_ms, |(_, (at, _))| at));
            let Some((i, (at, timeout))) = due else {
                break;
            };
            let bytes = (self.size)(&self.reliable[i].payload);
            let arrival = if self.lose(at) {
                None
            } else {
                self.arrival(at, bytes)
            };
            // one the path lost goes again at its own timeout
            self.note_sent(self.host_floor_ms.max(at), arrival, arrival.map(|_| bytes));
            let sent = &mut self.reliable[i];
            match arrival {
                Some(arrival_ms) => {
                    sent.next_attempt = None;
                    sent.arrival_ms = arrival_ms;
                }
                None => {
                    self.stats.retransmits += 1;
                    sent.next_attempt = Some((at + timeout, timeout * 2.0));
                }
            }
        }
        while self
            .reliable
            .front()
            .is_some_and(|sent| sent.next_attempt.is_none())
        {
            let sent = self.reliable.pop_front().expect("a front send");
            let arrival_ms = sent.arrival_ms.max(self.last_reliable_arrival_ms);
            self.last_reliable_arrival_ms = arrival_ms;
            self.in_flight.push(InFlight {
                arrival_ms,
                index: sent.index,
                delivery: Delivery::ReliableOrdered,
                payload: sent.payload,
            });
        }
    }

    /// Put `payload` in the path at `now_ms`, on the channel that delivers as `delivery`. Sends
    /// come in time order.
    pub fn send(&mut self, now_ms: f64, delivery: Delivery, payload: T) {
        // the probes and retries due by now go first
        self.advance(now_ms);
        self.stats.sent += 1;
        let index = self.next_index;
        self.next_index += 1;
        match delivery {
            Delivery::Unreliable | Delivery::UnreliableSequenced => {
                let bytes = (self.size)(&payload);
                let arrival = if self.lose(now_ms) {
                    None
                } else {
                    self.arrival(now_ms, bytes)
                };
                self.note_sent(self.host_floor_ms.max(now_ms), arrival, None);
                let Some(arrival_ms) = arrival else {
                    self.stats.lost += 1;
                    return;
                };
                self.in_flight.push(InFlight {
                    arrival_ms,
                    index,
                    delivery,
                    payload,
                });
            }
            Delivery::ReliableOrdered => {
                self.reliable.push_back(Reliable {
                    index,
                    payload,
                    next_attempt: Some((now_ms, self.spec.retransmit_timeout_ms())),
                    arrival_ms: f64::NAN,
                });
                self.advance(now_ms);
            }
        }
    }

    /// An unreliable send at `now_ms` that the path loses whatever its draws: counted as sent and
    /// lost, and taking its place in the channel's order as a lost send does. It draws nothing
    /// itself; over WebTransport it is a lost transmission the probes follow.
    pub fn send_lost(&mut self, now_ms: f64) {
        self.advance(now_ms);
        self.stats.sent += 1;
        self.stats.lost += 1;
        self.next_index += 1;
        if self.browser_probes() {
            self.note_sent(self.host_floor_ms.max(now_ms), None, None);
        } else if self.spec.webtransport {
            self.probe(now_ms);
            self.probe_at = Some(now_ms + self.spec.probe_timeout_ms());
        }
    }

    /// Everything that has arrived by `now_ms`, with its arrival time, in arrival order.
    pub fn deliver(&mut self, now_ms: f64) -> Vec<(f64, T)> {
        self.advance(now_ms);
        let mut due = Vec::new();
        let mut remaining = Vec::with_capacity(self.in_flight.len());
        for sent in self.in_flight.drain(..) {
            if sent.arrival_ms <= now_ms {
                due.push(sent);
            } else {
                remaining.push(sent);
            }
        }
        self.in_flight = remaining;
        due.sort_by(|a, b| {
            a.arrival_ms
                .total_cmp(&b.arrival_ms)
                .then(a.index.cmp(&b.index))
        });
        let mut delivered = Vec::with_capacity(due.len());
        for sent in due {
            if sent.delivery == Delivery::UnreliableSequenced {
                if self
                    .newest_sequenced
                    .is_some_and(|newest| sent.index < newest)
                {
                    self.stats.dropped_stale += 1;
                    continue;
                }
                self.newest_sequenced = Some(sent.index.max(self.newest_sequenced.unwrap_or(0)));
            }
            self.stats.delivered += 1;
            delivered.push((sent.arrival_ms, sent.payload));
        }
        delivered
    }
}

/// The network between the source player and the observer. Each path is two hops, the source's
/// connection and the observer's, and `pulse` and `livekit` set each hop of their own path.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Net {
    pub name: &'static str,
    pub pulse: LinkSpec,
    pub livekit: LinkSpec,
    /// Only the observer's hop stalls: everything sent to it while it stalls, in milliseconds of
    /// the run, and everything on its way that would arrive then, leaves at the stall's end, one
    /// behind the other (see [`LinkSpec::stall`]).
    pub observer_stall: Option<Stall>,
    /// Not the network's but the sender's: a client that renders only this many frames a second,
    /// each frame drawn between the two, sends only on those frames ([`SenderFrames`]). `None`
    /// sends on every frame.
    pub sender_fps: Option<(f64, f64)>,
    /// The sender's own Pulse hop, up to the server, when it differs from the observer's:
    /// `pulse` sets the observer's hop then. `None` sets both from `pulse`. The case spec sets it
    /// for the replication rig's cells and for the self replica's conditions alike.
    pub sender_pulse: Option<LinkSpec>,
    /// The way up from the observer to the server, which its resync requests take, when the
    /// network impairs only the way down to it, as the live tools' relay does: then neither the
    /// observer's stall nor `pulse` touches the requests. `None` sends them up a hop of `pulse`'s
    /// conditions that stalls with the observer.
    pub observer_up: Option<LinkSpec>,
}

impl Net {
    pub const fn both(name: &'static str, spec: LinkSpec) -> Self {
        Self {
            name,
            pulse: spec,
            livekit: spec,
            observer_stall: None,
            sender_fps: None,
            sender_pulse: None,
            observer_up: None,
        }
    }

    /// The sender's Pulse hop, up to the server.
    pub fn sender_hop(&self) -> LinkSpec {
        self.sender_pulse.unwrap_or(self.pulse)
    }

    /// The network with the live rig's sending browser under its Pulse hops, or without it: the
    /// browser's send path on the sender's ([`HostPath::BROWSER`]) and the WebTransport connection
    /// of the live clients on both ([`LinkSpec::webtransport`]). On the live rig the relay impairs
    /// only the way down to the observer, so with the hosts on the observer's resync requests go up
    /// a clean hop ([`Self::observer_up`]) unless the network sets one; off leaves that hop as it
    /// is. LiveKit's hops and the server's timer ([`Self::with_server_timer`]) are left as they
    /// are.
    pub fn with_hosts(self, on: bool) -> Net {
        let up = LinkSpec {
            host: on.then_some(HostPath::BROWSER),
            webtransport: on,
            ..self.sender_hop()
        };
        let pulse = LinkSpec {
            webtransport: on,
            ..self.pulse
        };
        let live_up = on.then_some(LinkSpec::delay(0.0));
        Net {
            pulse,
            sender_pulse: (up != pulse).then_some(up),
            observer_up: self.observer_up.or(live_up),
            ..self
        }
    }

    /// The network with the coarse timer of a local Pulse server under the observer's Pulse hop
    /// ([`HostPath::SERVER_TIMER`]), or without it. Only recordings of a server on the default
    /// Windows timer carry it; the sender's and LiveKit's hops are left as they are.
    pub fn with_server_timer(self, on: bool) -> Net {
        let up = self.sender_hop();
        let pulse = LinkSpec {
            host: on.then_some(HostPath::SERVER_TIMER),
            ..self.pulse
        };
        Net {
            pulse,
            sender_pulse: (up != pulse).then_some(up),
            ..self
        }
    }

    /// Whether the conditions are clean enough for the stricter thresholds.
    #[cfg(test)]
    pub fn clean(&self) -> bool {
        let quiet = |spec: &LinkSpec| spec.jitter_ms <= 10.0 && spec.loss == 0.0;
        quiet(&self.pulse)
            && quiet(&self.sender_hop())
            && quiet(&self.livekit)
            && self.observer_stall.is_none()
            && self.sender_fps.is_none()
    }

    /// The mean time the Pulse path takes over both hops, seconds.
    #[cfg(test)]
    pub fn pulse_delay(&self) -> f64 {
        (self.sender_hop().delay_ms() + self.pulse.delay_ms()) / 1000.0
    }

    /// No delay, jitter or loss on either path.
    pub const CLEAN: Net = Net::both("clean", LinkSpec::delay(0.0));
    /// N0: a clean path, 5 ms each hop.
    pub const N0: Net = Net::both("N0 clean", LinkSpec::delay(5.0));
    /// N1: 40 ± 10 ms each hop.
    pub const N1: Net = Net::both(
        "N1 40±10 ms",
        LinkSpec {
            jitter_ms: 10.0,
            ..LinkSpec::delay(40.0)
        },
    );
    /// N2, poor Wi-Fi: 80 ± 40 ms each hop, some reordering, 2 % lost in bursts.
    pub const N2: Net = Net::both(
        "N2 80±40 ms, reorder, 2% burst loss",
        LinkSpec {
            jitter_ms: 40.0,
            loss: 0.02,
            burst_len: 3.0,
            reorder: 0.05,
            ..LinkSpec::delay(80.0)
        },
    );
    /// N3: 30 ms each hop, 10 % of unreliable sends lost.
    pub const N3: Net = Net::both(
        "N3 30 ms, 10% loss",
        LinkSpec {
            loss: 0.1,
            ..LinkSpec::delay(30.0)
        },
    );
    /// N4: N1 with the observer's hop stalled for 500 ms mid-run.
    pub const N4: Net = Net {
        observer_stall: Some(Stall::once(2000.0, 2500.0)),
        ..Net::both(
            "N4 500 ms stall",
            LinkSpec {
                jitter_ms: 10.0,
                ..LinkSpec::delay(40.0)
            },
        )
    };
    /// N5: N1 with LiveKit 150 ms slower than Pulse over both hops.
    pub const N5_LIVEKIT_LATE: Net = Net {
        name: "N5 LiveKit +150 ms",
        pulse: LinkSpec {
            jitter_ms: 10.0,
            ..LinkSpec::delay(40.0)
        },
        livekit: LinkSpec {
            jitter_ms: 10.0,
            ..LinkSpec::delay(115.0)
        },
        observer_stall: None,
        sender_fps: None,
        sender_pulse: None,
        observer_up: None,
    };
    /// N5: N1 with Pulse 150 ms slower than LiveKit over both hops.
    pub const N5_PULSE_LATE: Net = Net {
        name: "N5 Pulse +150 ms",
        pulse: LinkSpec {
            jitter_ms: 10.0,
            ..LinkSpec::delay(115.0)
        },
        livekit: LinkSpec {
            jitter_ms: 10.0,
            ..LinkSpec::delay(40.0)
        },
        observer_stall: None,
        sender_fps: None,
        sender_pulse: None,
        observer_up: None,
    };
    /// N6: 150 ± 30 ms each hop.
    pub const N6: Net = Net::both(
        "N6 150±30 ms",
        LinkSpec {
            jitter_ms: 30.0,
            ..LinkSpec::delay(150.0)
        },
    );

    /// N7, bufferbloat: a queue that fills and drains, 250 ± 150 ms each hop (a non-reordering
    /// jitter of σ 50 ms, cut at 3σ), and one send in ten held a further 200 ms on average, up to
    /// a second.
    pub const N7: Net = Net::both("N7 bufferbloat 250±150 ms, delay tail", BUFFERBLOAT);
    /// N8, congested Wi-Fi: 60 ± 20 ms each hop and a fifth of the unreliable sends lost, in bursts
    /// of four on average (15 to 25 % over a few seconds).
    pub const N8: Net = Net::both("N8 congested Wi-Fi, 20% loss in bursts", CONGESTED_WIFI);
    /// N9, a mobile handover: N1's good link with the observer's hop out for 2 s every 10 s, from
    /// 2 s in; what it holds leaves at the end of each outage, one behind the other.
    pub const N9: Net = Net {
        observer_stall: Some(Stall::every(2000.0, 4000.0, 10_000.0)),
        ..Net::both(
            "N9 mobile handover, 2 s out every 10 s",
            LinkSpec {
                jitter_ms: 10.0,
                ..LinkSpec::delay(40.0)
            },
        )
    };
    /// N10, everything bad at once: N7's queue, N8's losses, N9's outages and a weak sender.
    pub const N10: Net = Net {
        name: "N10 bufferbloat, burst loss, handovers, weak sender",
        observer_stall: Self::N9.observer_stall,
        sender_fps: WEAK_SENDER_FPS,
        ..Net::both(
            "",
            LinkSpec {
                loss: CONGESTED_WIFI.loss,
                burst_len: CONGESTED_WIFI.burst_len,
                ..BUFFERBLOAT
            },
        )
    };
    /// A weak sender: N1's network, from a client that renders 10 to 20 frames a second and so
    /// sends no more often than that.
    pub const WEAK_SENDER: Net = Net {
        sender_fps: WEAK_SENDER_FPS,
        ..Net::both(
            "weak sender 10-20 fps, N1 network",
            LinkSpec {
                jitter_ms: 10.0,
                ..LinkSpec::delay(40.0)
            },
        )
    };
}

/// N7's queue on each hop.
const BUFFERBLOAT: LinkSpec = LinkSpec {
    jitter_ms: 50.0,
    jitter_shape: Jitter::NonReordering,
    tail: Some(Tail {
        share: 0.1,
        mean_ms: 200.0,
        max_ms: 1000.0,
    }),
    ..LinkSpec::delay(250.0)
};

/// N8's hop.
const CONGESTED_WIFI: LinkSpec = LinkSpec {
    jitter_ms: 20.0,
    loss: 0.2,
    burst_len: 4.0,
    ..LinkSpec::delay(60.0)
};

/// The frame rates of a weak sender: 10 to 20 frames a second.
const WEAK_SENDER_FPS: Option<(f64, f64)> = Some((10.0, 20.0));

/// When a sender gets to send: every frame of its client, or for a weak sender
/// ([`Net::sender_fps`]) only on the frames it renders, each one a frame time drawn between its
/// rates after the one before. Seeded, so the same seed sends on the same frames.
pub struct SenderFrames {
    fps: Option<(f64, f64)>,
    /// When the sender renders its next frame, milliseconds.
    next_ms: f64,
    draws: SeededDraws,
}

impl SenderFrames {
    pub fn new(fps: Option<(f64, f64)>, seed: u64) -> Self {
        Self {
            fps,
            next_ms: f64::NEG_INFINITY,
            // a stream of its own, apart from the links' of the same seed
            draws: SeededDraws::mixed(seed, 0xD1B5_4A32_D192_ED03),
        }
    }

    /// Whether the sender renders a frame by `now_ms` that it has not sent on yet: then it sends
    /// what it has now. Times come in order.
    pub fn frame(&mut self, now_ms: f64) -> bool {
        let Some((low, high)) = self.fps else {
            return true;
        };
        if now_ms < self.next_ms {
            return false;
        }
        let draw = self.draws.draw();
        let fps = low + (high - low) * draw;
        self.next_ms = now_ms + 1000.0 / fps;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Send one numbered payload every `every_ms` until `until_ms` on the channel that delivers
    /// as `delivery`, then deliver everything.
    fn run(
        link: &mut Link<u32>,
        delivery: Delivery,
        every_ms: f64,
        until_ms: f64,
    ) -> Vec<(f64, u32)> {
        let mut t = 0.0;
        let mut n = 0;
        while t < until_ms {
            link.send(t, delivery, n);
            n += 1;
            t += every_ms;
        }
        link.deliver(f64::INFINITY)
    }

    #[test]
    fn a_clean_path_delivers_everything_after_the_delay_in_order() {
        let mut link = Link::new(LinkSpec::delay(40.0), 1);
        let delivered = run(&mut link, Delivery::Unreliable, 10.0, 1000.0);
        assert_eq!(delivered.len(), 100);
        for (i, (at, n)) in delivered.iter().enumerate() {
            assert_eq!(*n, i as u32);
            assert_eq!(*at, i as f64 * 10.0 + 40.0);
        }
    }

    #[test]
    fn nothing_arrives_before_its_time() {
        let mut link = Link::new(LinkSpec::delay(40.0), 1);
        link.send(0.0, Delivery::Unreliable, 7);
        assert!(link.deliver(39.9).is_empty());
        assert_eq!(link.deliver(40.0), vec![(40.0, 7)]);
        assert_eq!(link.in_flight(), 0);
    }

    #[test]
    fn jitter_stays_inside_its_bounds() {
        let spec = LinkSpec {
            jitter_ms: 15.0,
            ..LinkSpec::delay(50.0)
        };
        let mut link = Link::new(spec, 3);
        for i in 0..1000 {
            link.send(i as f64, Delivery::Unreliable, i);
        }
        let delivered = link.deliver(f64::INFINITY);
        assert_eq!(delivered.len(), 1000);
        let delays: Vec<f64> = delivered.iter().map(|(at, n)| at - *n as f64).collect();
        assert!(delays.iter().all(|d| (35.0..=65.0).contains(d)));
        let mean = delays.iter().sum::<f64>() / delays.len() as f64;
        assert!((mean - 50.0).abs() < 1.5, "mean delay {mean}");
    }

    #[test]
    fn losses_keep_their_share_and_come_in_runs_of_the_burst_length() {
        for burst_len in [1.0, 4.0] {
            let spec = LinkSpec {
                loss: 0.1,
                burst_len,
                ..LinkSpec::delay(10.0)
            };
            let mut link = Link::new(spec, 11);
            let delivered = run(&mut link, Delivery::Unreliable, 1.0, 100_000.0);
            let mut got = vec![false; 100_000];
            for (_, n) in &delivered {
                got[*n as usize] = true;
            }
            let lost = got.iter().filter(|g| !**g).count();
            let share = lost as f64 / got.len() as f64;
            assert!(
                (share - 0.1).abs() < 0.01,
                "burst {burst_len}: share {share}"
            );
            let runs = got.windows(2).filter(|w| w[0] && !w[1]).count().max(1);
            let mean_run = lost as f64 / runs as f64;
            let expected = burst_len.max(1.0 / 0.9);
            assert!(
                (mean_run - expected).abs() < 0.25 * expected,
                "burst {burst_len}: mean run {mean_run}"
            );
            assert_eq!(link.stats().lost as usize, lost);
        }
    }

    #[test]
    fn a_sequenced_channel_drops_what_a_newer_send_overtook() {
        let spec = LinkSpec {
            reorder: 0.3,
            ..LinkSpec::delay(30.0)
        };
        let mut link = Link::new(spec, 5);
        let delivered = run(&mut link, Delivery::UnreliableSequenced, 10.0, 2000.0);
        let order: Vec<u32> = delivered.iter().map(|(_, n)| *n).collect();
        assert!(order.windows(2).all(|w| w[0] < w[1]), "{order:?}");
        let stats = link.stats();
        assert!(stats.dropped_stale > 0);
        assert_eq!(stats.delivered + stats.dropped_stale, stats.sent);

        let mut plain = Link::new(spec, 5);
        let order: Vec<u32> = run(&mut plain, Delivery::Unreliable, 10.0, 2000.0)
            .iter()
            .map(|(_, n)| *n)
            .collect();
        assert!(order.windows(2).any(|w| w[0] > w[1]));
    }

    #[test]
    fn a_reliable_channel_loses_nothing_and_a_retransmit_holds_back_what_follows() {
        let spec = LinkSpec {
            loss: 0.2,
            jitter_ms: 10.0,
            ..LinkSpec::delay(40.0)
        };
        let mut link = Link::new(spec, 9);
        let delivered = run(&mut link, Delivery::ReliableOrdered, 10.0, 5000.0);
        assert_eq!(delivered.len(), 500);
        let order: Vec<u32> = delivered.iter().map(|(_, n)| *n).collect();
        assert!(order.windows(2).all(|w| w[0] < w[1]));
        let stats = link.stats();
        assert!(stats.retransmits > 50);
        let late = delivered
            .iter()
            .filter(|(at, n)| at - *n as f64 * 10.0 > 50.0)
            .count();
        // a retransmit delays its own send and, head of line, the sends behind it
        assert!(late > stats.retransmits as usize, "{late} late sends");
        let timeout = spec.retransmit_timeout_ms();
        assert_eq!(timeout, 120.0);
    }

    #[test]
    fn a_stall_holds_its_sends_and_lets_them_out_one_behind_the_other() {
        let spec = LinkSpec {
            stall: Some(Stall::once(100.0, 600.0)),
            ..LinkSpec::delay(20.0)
        };
        let mut link = Link::new(spec, 2);
        let delivered = run(&mut link, Delivery::Unreliable, 50.0, 1000.0);
        // the first leaves within a millisecond of the end
        let first = delivered[2].0;
        assert!((620.0..621.0).contains(&first), "{first}");
        for (at, n) in delivered {
            let sent = n as f64 * 50.0;
            let expected = if (100.0..600.0).contains(&sent) {
                first + (n - 2) as f64 * STALL_DRAIN_MS
            } else {
                sent + 20.0
            };
            // the send made at the end waits behind them
            let late = if sent == 600.0 { 2.0 } else { 1e-6 };
            assert!(
                (at - expected).abs() < late,
                "send {n}: {at}, not {expected}"
            );
        }
    }

    /// a send on its way when the stall starts, due to arrive inside it, waits with the rest
    #[test]
    fn a_stall_also_holds_what_is_on_its_way() {
        let spec = LinkSpec {
            stall: Some(Stall::once(100.0, 600.0)),
            ..LinkSpec::delay(20.0)
        };
        let mut link = Link::new(spec, 2);
        for (sent, n) in [(70.0, 0), (85.0, 1), (590.0, 2), (600.0, 3)] {
            link.send(sent, Delivery::Unreliable, n);
        }
        let delivered = link.deliver(f64::INFINITY);
        assert_eq!(delivered[0], (90.0, 0));
        assert!(delivered.iter().map(|(_, n)| *n).eq(0..4), "{delivered:?}");
        assert!(
            delivered[1..]
                .iter()
                .all(|(at, _)| (620.0..621.2).contains(at)),
            "{delivered:?}"
        );
    }

    /// a path ahead of a stall delays a stream but leaves the hole the stall makes in it as it
    /// is: a send reaches the stall the path's delay after it is made and leaves it the hop's own
    /// delay before it arrives. Ten sends a second across a 300 ms stall on a 20 ms hop behind a
    /// 64 ms path arrive with the gaps they have without the path, at most the stall, the hop and
    /// a send interval, whatever the stream's phase against the stall; stacked into the hop's
    /// delay, the path holds every send the stall releases for its whole delay again
    #[test]
    fn a_path_ahead_of_a_stall_leaves_its_hole_as_it_is() {
        let gaps = |path_ms: f64, one_way_ms: f64| {
            let (mut shortest, mut longest) = (f64::INFINITY, 0.0_f64);
            for phase in 0..100 {
                let start = 1000.0 + f64::from(phase);
                let spec = LinkSpec {
                    path_ms,
                    stall: Some(Stall::once(start, start + 300.0)),
                    ..LinkSpec::delay(one_way_ms)
                };
                let delivered = run(&mut Link::new(spec, 1), Delivery::Unreliable, 100.0, 3000.0);
                assert_eq!(delivered.len(), 30);
                let gap = delivered
                    .windows(2)
                    .map(|pair| pair[1].0 - pair[0].0)
                    .fold(0.0, f64::max);
                shortest = shortest.min(gap);
                longest = longest.max(gap);
            }
            (shortest, longest)
        };
        // the stall lets its first send go within a millisecond of its end
        let near = |got: (f64, f64), shortest: f64, longest: f64| {
            let over = [got.0 - shortest, got.1 - longest];
            assert!(
                over.iter().all(|over| (-1e-6..1.0).contains(over)),
                "{got:?}"
            );
        };
        near(gaps(0.0, 20.0), 321.0, 420.0);
        near(gaps(64.0, 20.0), 321.0, 420.0);
        near(gaps(0.0, 84.0), 385.0, 484.0);
        // without a stall the path adds to the delay as the hop's own does
        let spec = LinkSpec {
            path_ms: 64.0,
            ..LinkSpec::delay(20.0)
        };
        let delivered = run(&mut Link::new(spec, 1), Delivery::Unreliable, 100.0, 1000.0);
        let plain = run(
            &mut Link::new(LinkSpec::delay(84.0), 1),
            Delivery::Unreliable,
            100.0,
            1000.0,
        );
        assert_eq!(delivered, plain);
        assert_eq!(spec.retransmit_timeout_ms(), 168.0);
    }

    #[test]
    fn the_same_seed_gives_the_same_deliveries() {
        let spec = LinkSpec {
            jitter_ms: 20.0,
            loss: 0.05,
            burst_len: 3.0,
            reorder: 0.1,
            ..LinkSpec::delay(60.0)
        };
        let deliveries = |seed| {
            run(
                &mut Link::new(spec, seed),
                Delivery::Unreliable,
                7.0,
                3000.0,
            )
        };
        assert_eq!(deliveries(42), deliveries(42));
        assert_ne!(deliveries(42), deliveries(43));
    }

    /// the channels of one link share its losses: a reliable send right beside a lost unreliable
    /// one is mostly lost too, and sent again
    #[test]
    fn a_burst_hits_every_channel_of_its_link() {
        let spec = LinkSpec {
            loss: 0.1,
            burst_len: 5.0,
            ..LinkSpec::delay(40.0)
        };
        let mut link = Link::new(spec, 13);
        let sends = 10_000u32;
        for i in 0..sends {
            let t = f64::from(i) * 50.0;
            link.send(t, Delivery::UnreliableSequenced, 2 * i);
            link.send(t, Delivery::ReliableOrdered, 2 * i + 1);
        }
        let mut got = vec![false; sends as usize];
        let mut resent = vec![false; sends as usize];
        for (at, n) in link.deliver(f64::INFINITY) {
            let i = (n / 2) as usize;
            if n % 2 == 0 {
                got[i] = true;
            } else {
                resent[i] = at > i as f64 * 50.0 + 40.0;
            }
        }
        let lost: Vec<usize> = (0..got.len()).filter(|i| !got[*i]).collect();
        let share = lost.iter().filter(|i| resent[**i]).count() as f64 / lost.len() as f64;
        // the chain stays losing for a mean of five transmissions
        assert!(
            share > 0.6,
            "{share} of the reliable sends beside a loss went again"
        );
    }

    /// a retry goes when its timeout runs out, after the transmissions made meanwhile, so it is
    /// lost about as often as any send is once the chain has moved on (the chain's stationary
    /// share and what is left of the burst), not as often as the next send inside a burst is
    /// (`1 - 1 / burst_len`)
    #[test]
    fn a_retry_meets_the_chain_as_its_timeout_left_it() {
        let burst_len = 3.0;
        let loss = 0.1;
        let spec = LinkSpec {
            loss,
            burst_len,
            ..LinkSpec::delay(100.0)
        };
        let mut link = Link::new(spec, 17);
        // a reliable send every second, beside an unreliable one every 25 ms: the first retry,
        // 200 ms on, is the eighth transmission after the try it repeats
        let (every, reliable_every) = (25.0, 40);
        let sends = 10_000;
        let mut delayed = 0u64;
        for i in 0..sends * reliable_every {
            let t = f64::from(i) * every;
            link.send(t, Delivery::Unreliable, None);
            if i % reliable_every == 0 {
                link.send(t, Delivery::ReliableOrdered, Some(t));
            }
            if i % reliable_every == reliable_every - 1 {
                delayed += link
                    .deliver(t)
                    .into_iter()
                    .filter(|(at, sent)| sent.is_some_and(|sent| *at > sent + 100.0))
                    .count() as u64;
            }
        }
        delayed += link
            .deliver(f64::INFINITY)
            .into_iter()
            .filter(|(at, sent)| sent.is_some_and(|sent| *at > sent + 100.0))
            .count() as u64;
        // each delayed send lost its first try; every retransmission past those lost a retry
        let retransmits = link.stats().retransmits;
        let retry_loss = (retransmits - delayed) as f64 / retransmits as f64;
        // eight steps from the losing state: the stationary share plus what the burst has left
        let leave = 1.0 / burst_len;
        let enter = loss * leave / (1.0 - loss);
        let expected = loss + (1.0 - loss) * (1.0 - leave - enter).powi(8);
        assert!(delayed > 500, "{delayed} sends lost their first try");
        assert!(
            (retry_loss - expected).abs() < 0.05,
            "retries lost {retry_loss}, the chain's {expected}, inside a burst {}",
            1.0 - 1.0 / burst_len
        );
    }

    /// Deliver one numbered send every `every_ms`, `sends` of them, on an unreliable channel, and
    /// give each send's delay, in the order sent; `None` for a lost one.
    fn delays(spec: LinkSpec, seed: u64, every_ms: f64, sends: u32) -> Vec<Option<f64>> {
        let mut link = Link::new(spec, seed);
        for n in 0..sends {
            link.send(f64::from(n) * every_ms, Delivery::Unreliable, n);
        }
        let mut delays = vec![None; sends as usize];
        for (at, n) in link.deliver(f64::INFINITY) {
            delays[n as usize] = Some(at - f64::from(n) * every_ms);
        }
        delays
    }

    fn non_reordering(one_way_ms: f64, jitter_ms: f64) -> LinkSpec {
        LinkSpec {
            jitter_ms,
            jitter_shape: Jitter::NonReordering,
            ..LinkSpec::delay(one_way_ms)
        }
    }

    /// sends far enough apart that none waits for another: the delay is a Gaussian around the
    /// one-way delay with the jitter as its deviation, cut at three deviations
    #[test]
    fn non_reordering_jitter_is_a_truncated_gaussian() {
        let sigma = 10.0;
        let delays: Vec<f64> = delays(non_reordering(100.0, sigma), 21, 1000.0, 20_000)
            .into_iter()
            .map(|d| d.unwrap() - 100.0)
            .collect();
        let n = delays.len() as f64;
        let mean = delays.iter().sum::<f64>() / n;
        let deviation = (delays.iter().map(|d| (d - mean).powi(2)).sum::<f64>() / n).sqrt();
        assert!(mean.abs() < 0.3, "mean {mean}");
        // a normal cut at three deviations keeps 98.7% of its own
        assert!(
            (deviation - 0.987 * sigma).abs() < 0.2,
            "deviation {deviation}"
        );
        assert!(delays.iter().all(|d| d.abs() <= 3.0 * sigma));
        let past_one = delays.iter().filter(|d| d.abs() > sigma).count() as f64 / n;
        assert!(
            (past_one - 0.315).abs() < 0.015,
            "past one deviation {past_one}"
        );
    }

    /// sends closer together than the jitter: none overtakes the one before it, and a late one
    /// holds back the ones behind it, which arrive together with it
    #[test]
    fn non_reordering_jitter_keeps_the_order_and_clumps() {
        let mut link = Link::new(non_reordering(50.0, 10.0), 4);
        for n in 0..5000u32 {
            link.send(f64::from(n) * 5.0, Delivery::Unreliable, n);
        }
        let delivered = link.deliver(f64::INFINITY);
        assert_eq!(delivered.len(), 5000);
        assert!(delivered.windows(2).all(|w| w[0].1 < w[1].1));
        let clumped = delivered.windows(2).filter(|w| w[0].0 == w[1].0).count();
        assert!(clumped > 500, "{clumped} sends arrived with the one before");

        // the same spread drawn independently reorders
        let uniform = LinkSpec {
            jitter_shape: Jitter::Uniform,
            ..non_reordering(50.0, 17.0)
        };
        let mut link = Link::new(uniform, 4);
        for n in 0..5000u32 {
            link.send(f64::from(n) * 5.0, Delivery::Unreliable, n);
        }
        let delivered = link.deliver(f64::INFINITY);
        assert!(delivered.windows(2).any(|w| w[0].1 > w[1].1));
    }

    /// the same bounded uniform delay in two shapes: `fifo` never lets a send overtake the one
    /// before it, `uniform` does, and both stay inside the bounds
    #[test]
    fn a_fifo_jitter_keeps_the_order_a_uniform_one_does_not() {
        let deliver = |jitter_shape| {
            let spec = LinkSpec {
                jitter_ms: 30.0,
                jitter_shape,
                ..LinkSpec::delay(150.0)
            };
            let mut link = Link::new(spec, 4);
            for n in 0..5000u32 {
                link.send(f64::from(n) * 25.0, Delivery::Unreliable, n);
            }
            let delivered = link.deliver(f64::INFINITY);
            assert_eq!(delivered.len(), 5000);
            assert!(delivered
                .iter()
                .all(|(at, n)| { (120.0..=180.0).contains(&(at - f64::from(*n) * 25.0)) }));
            let overtaken = delivered.windows(2).filter(|w| w[0].1 > w[1].1).count();
            let mean = delivered
                .iter()
                .map(|(at, n)| at - f64::from(*n) * 25.0)
                .sum::<f64>()
                / 5000.0;
            (overtaken, mean)
        };
        let (overtaken, mean) = deliver(Jitter::Uniform);
        assert!(overtaken > 500, "{overtaken}");
        assert!((mean - 150.0).abs() < 1.5, "{mean}");
        let (overtaken, mean) = deliver(Jitter::Fifo);
        assert_eq!(overtaken, 0);
        // the sends that wait for the one ahead arrive later than their own draw
        assert!((151.0..165.0).contains(&mean), "{mean}");
    }

    /// a send carried twice is handed over once, with its first copy: so a duplicate brings a
    /// share of the sends in sooner under a jitter that reorders, and changes nothing else
    #[test]
    fn a_duplicated_send_arrives_once_with_its_first_copy() {
        let spec = LinkSpec {
            jitter_ms: 30.0,
            duplicate: 0.5,
            ..LinkSpec::delay(100.0)
        };
        for delivery in [Delivery::Unreliable, Delivery::ReliableOrdered] {
            let mut link = Link::new(spec, 5);
            let delivered = run(&mut link, delivery, 200.0, 2_000_000.0);
            assert_eq!(delivered.len(), 10_000);
            assert!(delivered.iter().zip(0..).all(|((_, n), i)| *n == i));
            let stats = link.stats();
            assert_eq!((stats.sent, stats.delivered), (10_000, 10_000));
            let share = stats.duplicated as f64 / 10_000.0;
            assert!((share - 0.5).abs() < 0.02, "{share}");
            // the lesser of two uniform draws within ±30 ms averages 10 ms under their middle
            let mean = delivered
                .iter()
                .map(|(at, n)| at - f64::from(*n) * 200.0)
                .sum::<f64>()
                / 10_000.0;
            assert!((mean - 95.0).abs() < 1.0, "{mean}");
        }
    }

    /// a bottleneck passes the sends one after another at its rate; past what its queue holds it
    /// drops them, for good on an unreliable channel, and a reliable one sends them again
    #[test]
    fn a_bottleneck_queues_at_its_rate_and_drops_past_its_queue() {
        // 100 bytes with the overhead at 80 kbit/s take 10 ms
        let spec = LinkSpec {
            bottleneck: Some(Bottleneck {
                rate_kbps: 80.0,
                queue_ms: 50.0,
            }),
            ..LinkSpec::delay(20.0)
        };
        let link = || Link::new(spec, 1).sized(|_| 100 - WIRE_OVERHEAD_BYTES);
        // slower than the rate: the time on the wire alone
        let mut slow = link();
        for (at, n) in run(&mut slow, Delivery::Unreliable, 100.0, 2000.0) {
            assert_eq!(at, f64::from(n) * 100.0 + 30.0);
        }
        // ten at once: each waits for the ones ahead, up to the 50 ms the queue holds
        let mut burst = link();
        for n in 0..10 {
            burst.send(0.0, Delivery::Unreliable, n);
        }
        let delivered = burst.deliver(f64::INFINITY);
        let want: Vec<(f64, u32)> = (0..6).map(|n| (f64::from(n) * 10.0 + 30.0, n)).collect();
        assert_eq!(delivered, want);
        assert_eq!((burst.stats().lost, burst.stats().queue_dropped), (4, 4));
        let mut reliable = link();
        for n in 0..10 {
            reliable.send(0.0, Delivery::ReliableOrdered, n);
        }
        let delivered = reliable.deliver(f64::INFINITY);
        assert!(delivered.iter().map(|(_, n)| *n).eq(0..10));
        assert_eq!(reliable.stats().lost, 0);
        assert!(reliable.stats().retransmits >= 4);
    }

    /// Chrome's probe timer over a bottleneck, on the packets a live sender's Chrome sent as its
    /// player set off on `rate-up`: its net-log has the first registration sent again 199 ms
    /// after it went, and the relay's queue dropped the two inputs behind the copy. Without the
    /// copy the queue has room for the first of them.
    #[test]
    fn a_browser_sends_again_what_a_bottleneck_holds_up() {
        // when each went, seconds into the case, the size of its datagram and whether it was
        // reliable
        const SENT: [(f64, usize, bool); 14] = [
            (0.806, 36, true),
            (0.858, 65, false),
            (1.858, 65, false),
            (2.866, 65, false),
            (3.016, 61, false),
            (3.032, 160, true),
            (3.032, 72, false),
            (3.134, 67, false),
            (3.249, 160, true),
            (3.249, 70, false),
            (3.333, 160, true),
            (3.333, 72, false),
            (3.432, 65, false),
            (3.55, 65, false),
        ];
        let run = |browser_probes: bool| {
            let spec = LinkSpec {
                bottleneck: Some(Bottleneck {
                    rate_kbps: 12.0,
                    queue_ms: 300.0,
                }),
                host: Some(HostPath {
                    jitter_ms: 0.0,
                    tail: None,
                    timer_ms: 0.0,
                    browser_probes,
                }),
                webtransport: true,
                ..LinkSpec::delay(30.0)
            };
            // the datagram and its 28 bytes of headers, less what the link adds
            let mut link =
                Link::new(spec, 1).sized(|n: &usize| SENT[*n].1 + 28 - WIRE_OVERHEAD_BYTES);
            for (n, (at, _, reliable)) in SENT.into_iter().enumerate() {
                let delivery = if reliable {
                    Delivery::ReliableOrdered
                } else {
                    Delivery::UnreliableSequenced
                };
                link.send(at * 1000.0, delivery, n);
            }
            // the live sender went on from here, and its next inputs put the timer off
            let repeats = link.stats().repeats;
            let arrived: Vec<usize> = link.deliver(5000.0).iter().map(|(_, n)| *n).collect();
            let dropped: Vec<f64> = (0..SENT.len())
                .filter(|n| !arrived.contains(n))
                .map(|n| SENT[n].0)
                .collect();
            (repeats, dropped)
        };
        assert_eq!(run(true), (1, vec![3.249, 3.333]));
        assert_eq!(run(false), (0, vec![3.333]));
    }

    /// A browser's uplink of `rate-up`, whose payloads are their own sizes, with `loss` on it.
    fn narrow_browser(loss: f64, seed: u64) -> Link<usize> {
        let spec = LinkSpec {
            bottleneck: Some(Bottleneck {
                rate_kbps: 12.0,
                queue_ms: 300.0,
            }),
            host: Some(HostPath::BROWSER),
            webtransport: true,
            loss,
            ..LinkSpec::delay(30.0)
        };
        Link::new(spec, seed).sized(|n| *n)
    }

    /// A packet lost on its way into a bottleneck is probed by the browser's timer alone: by the
    /// time its first probe went, the link's own timer would have sent two more.
    #[test]
    fn a_loss_before_a_bottleneck_is_probed_by_one_timer() {
        let mut link = narrow_browser(0.0, 1);
        link.send(0.0, Delivery::UnreliableSequenced, 40);
        link.deliver(1000.0);
        // the narrow link holds even the first packet past the timeout
        let before = link.stats().probes;
        link.send_lost(1000.0);
        let mut now = 1000.0;
        while link.stats().probes == before {
            now += 1.0;
            assert!(now < 1500.0, "never probed");
            link.deliver(now);
        }
        link.send(now, Delivery::UnreliableSequenced, 40);
        assert_eq!(link.stats().probes, before + 1, "at {now} ms");
    }

    /// Probes and retries go in the order they are due, so a link does the same whether it is read
    /// every millisecond or only when something is sent.
    #[test]
    fn a_browsers_probes_and_retries_go_in_time_order() {
        let run = |seed: u64, polled: bool| {
            let mut link = narrow_browser(0.05, seed);
            let mut draws = SeededDraws::new(seed);
            let (mut now, mut arrived) = (0.0, Vec::new());
            for n in 0..200 {
                let next = now + 20.0 + (draws.draw() * 200.0).floor();
                while polled && now + 1.0 < next {
                    now += 1.0;
                    arrived.extend(link.deliver(now));
                }
                now = next;
                let (delivery, bytes) = if draws.draw() < 0.3 {
                    (Delivery::ReliableOrdered, 1000 + n)
                } else {
                    (Delivery::Unreliable, 40)
                };
                link.send(now, delivery, bytes / 8);
            }
            arrived.extend(link.deliver(now + 60_000.0));
            (arrived, link.stats())
        };
        let mut both = 0;
        for seed in 1..=50 {
            let (polled, sent) = (run(seed, true), run(seed, false));
            assert_eq!(polled, sent, "seed {seed}");
            both += u64::from(sent.1.repeats > 0 && sent.1.retransmits > 0);
        }
        assert!(both > 25, "{both} seeds with probes and retries");
    }

    /// the tail delays its share of sends by an exponential of its mean, cut at its maximum
    #[test]
    fn a_tail_delays_its_share_exponentially() {
        let tail = Tail {
            share: 0.05,
            mean_ms: 80.0,
            max_ms: 10_000.0,
        };
        let spec = LinkSpec {
            tail: Some(tail),
            ..LinkSpec::delay(20.0)
        };
        let extra: Vec<f64> = delays(spec, 8, 20_000.0, 40_000)
            .into_iter()
            .map(|d| d.unwrap() - 20.0)
            .filter(|d| *d > 0.0)
            .collect();
        let share = extra.len() as f64 / 40_000.0;
        assert!((share - 0.05).abs() < 0.005, "share {share}");
        let mean = extra.iter().sum::<f64>() / extra.len() as f64;
        assert!((mean - 80.0).abs() < 6.0, "mean {mean}");
        // memoryless: past the mean, e⁻¹ of them
        let past_mean = extra.iter().filter(|d| **d > 80.0).count() as f64 / extra.len() as f64;
        assert!((past_mean - (-1.0f64).exp()).abs() < 0.04, "{past_mean}");

        let capped = LinkSpec {
            tail: Some(Tail {
                max_ms: 50.0,
                ..tail
            }),
            ..spec
        };
        let delays = delays(capped, 8, 20_000.0, 10_000);
        assert!(delays.iter().all(|d| d.unwrap() <= 70.0));
        assert!(delays.iter().any(|d| d.unwrap() == 70.0));
    }

    /// on a non-reordering link the sends behind a tail-delayed one wait for it
    #[test]
    fn a_tail_holds_back_the_sends_behind_it() {
        let spec = LinkSpec {
            tail: Some(Tail {
                share: 0.01,
                mean_ms: 200.0,
                max_ms: 1000.0,
            }),
            ..non_reordering(40.0, 0.0)
        };
        let delays = delays(spec, 3, 10.0, 20_000);
        let late = delays.iter().filter(|d| d.unwrap() > 40.0).count();
        // each tail delay of about 200 ms holds back about 20 sends behind it
        assert!(late > 20_000 / 100 * 5, "{late} late sends");
        let mut link = Link::new(spec, 3);
        for n in 0..20_000u32 {
            link.send(f64::from(n) * 10.0, Delivery::Unreliable, n);
        }
        let delivered = link.deliver(f64::INFINITY);
        assert!(delivered.windows(2).all(|w| w[0].1 < w[1].1));
    }

    /// on a non-reordering link only the reorder share is overtaken, by the sends behind it
    #[test]
    fn reordering_is_its_own_rare_share() {
        let spec = LinkSpec {
            reorder: 0.01,
            reorder_ms: Some(150.0),
            ..non_reordering(40.0, 5.0)
        };
        let mut link = Link::new(spec, 6);
        let sends = 20_000u32;
        for n in 0..sends {
            link.send(f64::from(n) * 50.0, Delivery::Unreliable, n);
        }
        let order: Vec<u32> = link
            .deliver(f64::INFINITY)
            .into_iter()
            .map(|(_, n)| n)
            .collect();
        // a send overtaken by the next ones comes after a later one
        let overtaken = order.windows(2).filter(|w| w[0] > w[1]).count() as f64 / f64::from(sends);
        assert!((overtaken - 0.01).abs() < 0.003, "{overtaken}");

        let mut link = Link::new(
            LinkSpec {
                reorder: 0.0,
                ..spec
            },
            6,
        );
        for n in 0..sends {
            link.send(f64::from(n) * 50.0, Delivery::Unreliable, n);
        }
        let delivered = link.deliver(f64::INFINITY);
        assert!(delivered.windows(2).all(|w| w[0].1 < w[1].1));
    }

    /// a new spec applies from the next send on; a send on its way keeps its arrival
    #[test]
    fn a_new_spec_applies_from_the_next_send() {
        let mut link = Link::new(LinkSpec::delay(10.0), 1);
        link.send(0.0, Delivery::Unreliable, 0);
        link.set_spec(LinkSpec::delay(100.0));
        link.send(1.0, Delivery::Unreliable, 1);
        assert_eq!(link.deliver(f64::INFINITY), vec![(10.0, 0), (101.0, 1)]);
    }

    /// a repeating stall holds what is sent inside each of its repeats and releases it at that
    /// repeat's end, and leaves the sends between them alone
    #[test]
    fn a_repeating_stall_holds_each_repeat_apart() {
        let spec = LinkSpec {
            stall: Some(Stall::every(100.0, 300.0, 1000.0)),
            ..LinkSpec::delay(20.0)
        };
        let mut link = Link::new(spec, 2);
        let delivered = run(&mut link, Delivery::Unreliable, 50.0, 3000.0);
        assert_eq!(delivered.len(), 60);
        for (at, n) in delivered {
            let sent = n as f64 * 50.0;
            let phase = sent % 1000.0;
            let (expected, late) = match phase {
                // held, or made at the end, behind what the stall still lets out
                100.0..=300.0 => (sent - phase + 320.0, 1.3),
                _ => (sent + 20.0, 1e-6),
            };
            assert!((-1e-6..late).contains(&(at - expected)), "send {n}: {at}");
        }
    }

    /// the weak sender's presets hold the network they name: N10 has N7's queue, N8's losses and
    /// N9's outages, from a weak sender
    #[test]
    fn the_worst_network_combines_the_bad_ones() {
        assert_eq!(Net::N10.pulse.one_way_ms, Net::N7.pulse.one_way_ms);
        assert_eq!(Net::N10.pulse.tail, Net::N7.pulse.tail);
        assert_eq!(Net::N10.pulse.loss, Net::N8.pulse.loss);
        assert_eq!(Net::N10.observer_stall, Net::N9.observer_stall);
        assert_eq!(Net::N10.sender_fps, Net::WEAK_SENDER.sender_fps);
        for net in [Net::N7, Net::N8, Net::N9, Net::N10, Net::WEAK_SENDER] {
            assert!(!net.clean(), "{}", net.name);
            // a non-reordering jitter within a third of its delay
            for spec in [net.pulse, net.livekit] {
                assert!(
                    spec.jitter_shape == Jitter::Uniform
                        || TRUNCATION_STD * spec.jitter_ms <= spec.one_way_ms,
                    "{}",
                    net.name
                );
            }
        }
    }

    /// every frame sends but a weak sender's, which sends on frames 50 to 100 ms apart, the same
    /// ones for the same seed
    #[test]
    fn a_weak_sender_sends_on_its_own_frames() {
        let mut every = SenderFrames::new(None, 1);
        assert!((0..100).all(|i| every.frame(f64::from(i) * 16.0)));
        let sent = |seed| {
            let mut weak = SenderFrames::new(Net::WEAK_SENDER.sender_fps, seed);
            (0..600)
                .map(|i| f64::from(i) * 1000.0 / 60.0)
                .filter(|t| weak.frame(*t))
                .collect::<Vec<f64>>()
        };
        let frames = sent(3);
        assert_eq!(frames, sent(3));
        // 10 s at 10 to 20 frames a second
        assert!((100..=200).contains(&frames.len()), "{}", frames.len());
        let gaps: Vec<f64> = frames.windows(2).map(|w| w[1] - w[0]).collect();
        // a gap is the frame time drawn, rounded up to the source's next frame
        assert!(
            gaps.iter().all(|gap| (49.0..=117.0).contains(gap)),
            "{gaps:?}"
        );
    }

    /// A stall of random times as the live tools' relay places it: the first at a seeded point of
    /// its first period, each repeat a seeded draw off its period after the one before.
    const WIFI_SPIKE: Stall = Stall {
        at_ms: 0.0,
        ms: 300.0,
        every_ms: Some(8000.0),
        start_spread_ms: 8000.0,
        spread_ms: 4000.0,
        seed: 7,
    };

    fn stalls_of(stall: Stall, link_seed: u64, until_ms: f64) -> Vec<(f64, f64)> {
        Link::<u32>::new(
            LinkSpec {
                stall: Some(stall),
                ..LinkSpec::delay(20.0)
            },
            link_seed,
        )
        .stalls_before(until_ms)
    }

    /// a stall of random times falls where its seed places it, the same for every link of that
    /// seed whatever the link's own, and elsewhere for another seed; the first inside its first
    /// period, each repeat its period apart up to its spread either way, each as long as asked
    #[test]
    fn a_stall_of_random_times_is_placed_by_its_seed() {
        let stalls = stalls_of(WIFI_SPIKE, 1, 600_000.0);
        assert_eq!(stalls, stalls_of(WIFI_SPIKE, 2, 600_000.0));
        let other = stalls_of(
            Stall {
                seed: 8,
                ..WIFI_SPIKE
            },
            1,
            600_000.0,
        );
        assert_ne!(stalls[0], other[0]);
        // the scan finds each start within a millisecond after it
        assert!(stalls[0].0 < 8001.0, "{stalls:?}");
        for &(start, end) in &stalls {
            assert!((end - start - 300.0).abs() < 1.0, "{start} {end}");
        }
        let gaps: Vec<f64> = stalls.windows(2).map(|w| w[1].0 - w[0].0).collect();
        assert!(
            gaps.iter().all(|gap| (3999.0..=12_001.0).contains(gap)),
            "{gaps:?}"
        );
        // spread both ways, about once a period: 75 in ten minutes
        assert!(gaps.iter().any(|gap| *gap < 6000.0), "{gaps:?}");
        assert!(gaps.iter().any(|gap| *gap > 10_000.0), "{gaps:?}");
        assert!((65..=85).contains(&stalls.len()), "{}", stalls.len());
        // the first stall's point is spread over its period across seeds
        let firsts: Vec<f64> = (0..40)
            .map(|seed| stalls_of(Stall { seed, ..WIFI_SPIKE }, 1, 9000.0)[0].0)
            .collect();
        assert!(firsts.iter().any(|at| *at < 2000.0), "{firsts:?}");
        assert!(firsts.iter().any(|at| *at > 6000.0), "{firsts:?}");
    }

    /// a spread never brings a repeat within the shortest gap of the stall before, and the stall
    /// moved later starts over from its own draws
    #[test]
    fn a_spread_keeps_its_stalls_apart() {
        let tight = Stall {
            ms: 1500.0,
            every_ms: Some(2000.0),
            spread_ms: 2000.0,
            ..WIFI_SPIKE
        };
        let stalls = stalls_of(tight, 1, 120_000.0);
        for pair in stalls.windows(2) {
            assert!(pair[1].0 - pair[0].1 >= STALL_MIN_GAP_MS - 1.0, "{pair:?}");
        }
        let later = stalls_of(tight.shifted(10_000.0), 1, 130_000.0);
        assert!((later[0].0 - stalls[0].0 - 10_000.0).abs() < 1.0);
    }

    /// The percentile of `values` as the rig takes it: the value at `n · p / 100` in order.
    fn percentile(values: &[f64], p: f64) -> f64 {
        let mut sorted = values.to_vec();
        sorted.sort_by(f64::total_cmp);
        sorted[((sorted.len() as f64 * p / 100.0) as usize).min(sorted.len() - 1)]
    }

    /// `values` less their median.
    fn centred(values: &[f64]) -> Vec<f64> {
        let median = percentile(values, 50.0);
        values.iter().map(|v| v - median).collect()
    }

    /// Each pair of percentile and live value is met within the larger of `floor_ms` and
    /// `share` of the value.
    fn assert_quantiles(
        what: &str,
        values: &[f64],
        live: &[(f64, f64)],
        floor_ms: f64,
        share: f64,
    ) {
        for &(p, expected) in live {
            let got = percentile(values, p);
            let tolerance = floor_ms.max(share * expected.abs());
            assert!(
                (got - expected).abs() <= tolerance,
                "{what} P{p}: {got:.2} ms, live {expected} ± {tolerance:.2}"
            );
        }
    }

    /// The live rig's clean path, its client inputs: the time each input of steady movement
    /// reached the sender's relay less the frame that made it, less their median, ms, at these
    /// percentiles (4255 inputs, five headed sessions of three builds).
    const LIVE_SEND_PATH: [(f64, f64); 7] = [
        (5.0, -2.70),
        (10.0, -2.07),
        (25.0, -1.09),
        (75.0, 1.33),
        (90.0, 2.84),
        (95.0, 4.54),
        (99.0, 14.5),
    ];
    /// The same inputs' arrivals at the relay, each one's interval to the one before less the
    /// interval between the frames that made them, ms.
    const LIVE_INTER_ARRIVAL: [(f64, f64); 6] = [
        (5.0, -5.46),
        (10.0, -3.55),
        (25.0, -1.69),
        (75.0, 1.71),
        (90.0, 3.50),
        (95.0, 5.41),
    ];
    /// The server's messages to the observer reaching its relay against the 50 ms tick grid, less
    /// their median, ms, within one timer period of it (86 % of 11013 bursts; the rest, the
    /// transport's own acknowledgements, fall anywhere).
    const LIVE_TICK_DEPARTURE: [(f64, f64); 4] =
        [(5.0, -7.10), (25.0, -3.85), (75.0, 4.31), (95.0, 7.10)];

    /// Sends every `every_ms` for `count` sends through a clean path under `host`, and their
    /// arrivals less their sends and the delay, and the intervals between arrivals less
    /// `every_ms`.
    fn host_delays(host: HostPath, every_ms: f64, count: u32) -> (Vec<f64>, Vec<f64>) {
        let mut link = Link::new(
            LinkSpec {
                host: Some(host),
                ..LinkSpec::delay(20.0)
            },
            11,
        );
        let arrivals = run(
            &mut link,
            Delivery::UnreliableSequenced,
            every_ms,
            every_ms * f64::from(count),
        );
        assert_eq!(arrivals.len(), count as usize, "the host loses nothing");
        assert!(
            arrivals.windows(2).all(|w| w[0].1 < w[1].1),
            "the host keeps the order"
        );
        let delays: Vec<f64> = arrivals
            .iter()
            .map(|(at, n)| at - f64::from(*n) * every_ms - 20.0)
            .collect();
        let intervals: Vec<f64> = arrivals
            .windows(2)
            .map(|w| w[1].0 - w[0].0 - every_ms)
            .collect();
        (delays, intervals)
    }

    /// a browser's send path spreads its inputs against their frames, and their arrivals against
    /// one another, as the live rig's clean path does; never before the frame, and on top of the
    /// network's own delay
    #[test]
    fn a_browsers_send_path_spreads_its_inputs_as_the_live_rigs() {
        let (delays, intervals) = host_delays(HostPath::BROWSER, 100.0, 6000);
        assert!(
            delays.iter().all(|d| *d >= 0.0),
            "no input leaves before its frame"
        );
        let mean = delays.iter().sum::<f64>() / delays.len() as f64;
        assert!((4.5..7.0).contains(&mean), "{mean}");
        assert_quantiles("send path", &centred(&delays), &LIVE_SEND_PATH, 0.5, 0.15);
        assert_quantiles("inter-arrival", &intervals, &LIVE_INTER_ARRIVAL, 0.5, 0.15);
    }

    /// the server's timer sends each tick's messages up to one period late, spread evenly over
    /// it, as the live rig's server does
    #[test]
    fn a_servers_timer_spreads_its_ticks_as_the_live_rigs() {
        let (delays, _) = host_delays(HostPath::SERVER_TIMER, 50.0, 6000);
        assert!(
            delays.iter().all(|d| (0.0..15.625).contains(d)),
            "within one period"
        );
        assert_quantiles(
            "tick departure",
            &centred(&delays),
            &LIVE_TICK_DEPARTURE,
            0.6,
            0.0,
        );
    }

    /// a host draws from a stream of its own: the network's draws, and so its losses and
    /// jitter, are those of the same seed without the host
    #[test]
    fn a_host_leaves_the_networks_draws_as_they_were() {
        let spec = LinkSpec {
            jitter_ms: 10.0,
            loss: 0.1,
            ..LinkSpec::delay(40.0)
        };
        let plain = run(
            &mut Link::new(spec, 5),
            Delivery::Unreliable,
            100.0,
            10_000.0,
        );
        let hosted = run(
            &mut Link::new(
                LinkSpec {
                    host: Some(HostPath::SERVER_TIMER),
                    ..spec
                },
                5,
            ),
            Delivery::Unreliable,
            100.0,
            10_000.0,
        );
        let mut sent: Vec<u32> = plain.iter().map(|(_, n)| *n).collect();
        let mut sent_hosted: Vec<u32> = hosted.iter().map(|(_, n)| *n).collect();
        sent.sort_unstable();
        sent_hosted.sort_unstable();
        assert_eq!(sent, sent_hosted, "the same sends lost");
        assert_ne!(plain, hosted);
    }

    /// The share of `spec`'s sends lost, one every 100 ms for 10⁵ sends from seed 9, the mean
    /// run of the losses in sends, and the probes the link sent.
    fn losses_every_100_ms(spec: LinkSpec) -> (f64, f64, u64) {
        let mut link = Link::new(spec, 9);
        let delivered = run(&mut link, Delivery::Unreliable, 100.0, 10_000_000.0);
        let mut got = vec![false; link.stats().sent as usize];
        for (_, n) in delivered {
            got[n as usize] = true;
        }
        let lost = got.iter().filter(|got| !**got).count() as f64;
        let runs = got.split(|got| *got).filter(|run| !run.is_empty()).count() as f64;
        (lost / got.len() as f64, lost / runs, link.stats().probes)
    }

    /// Over WebTransport a lost send that no other follows within the probe timeout is followed
    /// by a pair of probes, two steps of the loss chain: a burst of 5 % in runs of 3 on a 30 ms
    /// hop then loses fewer of the sends a tenth of a second apart, in shorter runs, as the live
    /// rig's relay saw of the Pulse messages under that burst (2.89 % in runs of 1.59 and 2.97 %
    /// in runs of 1.62). Under a 100 ms hop the timeout outlasts the gap to the next send, and
    /// nothing probes.
    #[test]
    fn a_webtransport_link_spends_a_burst_on_its_probes() {
        let burst = LinkSpec {
            loss: 0.05,
            burst_len: 3.0,
            ..LinkSpec::delay(30.0)
        };
        let (share, run, probes) = losses_every_100_ms(burst);
        assert!((0.045..0.055).contains(&share), "{share}");
        assert!((2.7..3.3).contains(&run), "{run}");
        assert_eq!(probes, 0);
        let (share, run, probes) = losses_every_100_ms(LinkSpec {
            webtransport: true,
            ..burst
        });
        assert!((0.025..0.035).contains(&share), "{share}");
        assert!((1.4..1.9).contains(&run), "{run}");
        assert!(probes > 0);
        let mobile = LinkSpec {
            loss: 0.04,
            burst_len: 2.0,
            webtransport: true,
            ..LinkSpec::delay(100.0)
        };
        let (share, run, probes) = losses_every_100_ms(mobile);
        assert_eq!(probes, 0);
        assert!((0.036..0.044).contains(&share), "{share}");
        assert!((1.8..2.2).contains(&run), "{run}");
    }

    /// Over WebTransport a lost reliable send goes again once the probes after it are
    /// acknowledged: under N3's 30 ms hop near the 91 ms after the first try at which a lost full
    /// state goes again on the live rig (the median). ENet's timeout alone would send it again at
    /// 60 ms. The probes go first on a hop without delay too, where both are due at once.
    #[test]
    fn a_lost_reliable_send_over_webtransport_waits_for_the_probes() {
        let n3 = Net::N3.with_hosts(true).pulse;
        assert!(n3.webtransport);
        assert!((50.0..70.0).contains(&n3.probe_timeout_ms()));
        let no_delay = LinkSpec {
            one_way_ms: 0.0,
            ..n3
        };
        // the path to a deployed server is crossed both ways, twice
        let deployed = LinkSpec {
            path_ms: 64.0,
            ..n3
        };
        for (spec, live) in [
            (n3, 80.0..100.0),
            (no_delay, 25.0..26.0),
            (deployed, 336.0..356.0),
        ] {
            let mut retried = 0;
            for seed in 0..400 {
                let mut link = Link::new(spec, seed);
                link.send(0.0, Delivery::ReliableOrdered, ());
                let arrived = link.deliver(10_000.0);
                if link.stats().retransmits != 1 {
                    continue;
                }
                retried += 1;
                let resent = arrived[0].0 - spec.delay_ms();
                assert!(
                    live.contains(&resent),
                    "seed {seed}: sent again at {resent} ms"
                );
                assert!(link.stats().probes > 0, "seed {seed}");
            }
            assert!(retried >= 10, "{retried}");
        }
    }
}
