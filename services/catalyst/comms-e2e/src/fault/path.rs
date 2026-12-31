//! One direction of a network path: delay, jitter, a delay tail, loss in bursts, reordering,
//! duplicates, repeating stalls, a bottleneck with a drop-tail queue, and a hold on command.
//!
//! [`Path`] reads no clock and does no I/O: the relay tells it the time, in milliseconds, so a
//! test runs an hour of traffic in a moment. The packets on their way wait in it. Every draw comes
//! from the direction's seed, so the same packets meet the same fates for the same seed.

use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};

use crate::casts::{u64_f64, usize_f64};
use crate::engine::Seeded;

/// How each packet's delay varies around [`LinkProfile::delay_ms`]. A delay never falls below
/// zero.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Jitter {
    /// Off by up to `jitter_ms` either way, uniformly: a packet may overtake the one before it.
    #[default]
    Uniform,
    /// As [`Self::Uniform`], and no packet overtakes another: one held back holds back those
    /// behind it.
    Fifo,
    /// A Gaussian of standard deviation `jitter_ms`, cut at three of them, and no packet
    /// overtakes another (RFC 8868's non-reordering bounded delay variation).
    Nr,
}

/// Rare long delays on top of the jitter: `pct` of the packets take a further exponential delay
/// of mean `mean_ms`, cut at `max_ms`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Tail {
    pub pct: f64,
    pub mean_ms: f64,
    pub max_ms: f64,
}

/// The path blocked for `ms`, then open again. What is on its way and would arrive meanwhile
/// arrives as the stall ends; what is sent meanwhile sets out then and takes its delay. Nothing is
/// lost, unlike under [`super::Fault::Stall`].
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Stall {
    pub ms: f64,
    /// When the first one starts, from the moment the profile is set; absent, at a drawn point of
    /// the first period.
    pub at_ms: Option<f64>,
    /// From one start to the next; absent, or no longer than the stall, it comes once.
    /// Repeats are scheduled for up to one day or 144,000 stalls per profile, whichever comes first.
    pub every_ms: Option<f64>,
    /// Each repeat starts up to this much earlier or later than a period after the one before,
    /// and no sooner than [`STALL_MIN_GAP_MS`] after that one ends.
    #[serde(default)]
    pub spread_ms: f64,
}

/// Bound the schedule built under the relay lock. A day at one stall every 600 ms fits;
/// smaller periods also need a count limit, since a profile can ask for sub-millisecond gaps.
const STALL_HORIZON_MS: f64 = 24.0 * 3_600_000.0;
const MAX_STALLS: usize = 144_000;

/// The shortest time between two stalls placed with a spread.
pub const STALL_MIN_GAP_MS: f64 = 100.0;

/// How far a [`Jitter::Nr`] draw may fall from the mean, in standard deviations.
const TRUNCATION: f64 = 3.0;

/// How long a reordered packet is held back when the profile does not say: its jitter, and no
/// less than this.
const REORDER_MIN_MS: f64 = 20.0;

/// What the IPv4 and UDP headers add to a payload, for the bottleneck.
const HEADER_BYTES: usize = 28;

/// The conditions of one direction. The fields are those of a hop in the shared case file, each
/// absent for none ([`crate::cases`]).
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct LinkProfile {
    /// The delay every packet takes, before jitter.
    pub delay_ms: f64,
    pub jitter_ms: f64,
    pub jitter: Jitter,
    /// The share of packets lost.
    pub loss_pct: f64,
    /// The mean number of packets a loss lasts (a two-state Gilbert-Elliott chain at the same
    /// share); absent or 1, each packet is lost on its own.
    pub burst: Option<f64>,
    /// The share of packets held back a further `reorder_ms`, so later ones overtake them.
    pub reorder_pct: f64,
    pub reorder_ms: Option<f64>,
    /// The share of the packets not lost that cross twice, each copy with a delay of its own.
    pub duplicate_pct: f64,
    pub tail: Option<Tail>,
    pub stall: Option<Stall>,
    /// A bottleneck ahead of the delay: the packets pass one after another at this rate, their
    /// IP and UDP headers counted.
    pub rate_kbps: Option<f64>,
    /// How long a packet may wait for the bottleneck; one that would wait longer is lost.
    pub queue_ms: Option<f64>,
}

impl LinkProfile {
    /// Refuses conditions that mean nothing or that the path would quietly change.
    pub fn validate(&self) -> Result<()> {
        let pct = |name: &str, value: f64| {
            ensure!(
                (0.0..100.0).contains(&value),
                "{name} {value} is not a percentage below 100"
            );
            Ok(())
        };
        let time = |name: &str, value: Option<f64>| {
            let value = value.unwrap_or_default();
            ensure!(
                value.is_finite() && value >= 0.0,
                "{name} {value} is not a time"
            );
            Ok(())
        };
        pct("loss_pct", self.loss_pct)?;
        pct("reorder_pct", self.reorder_pct)?;
        pct("duplicate_pct", self.duplicate_pct)?;
        time("delay_ms", Some(self.delay_ms))?;
        time("jitter_ms", Some(self.jitter_ms))?;
        time("reorder_ms", self.reorder_ms)?;
        time("queue_ms", self.queue_ms)?;
        ensure!(
            self.jitter != Jitter::Nr || TRUNCATION * self.jitter_ms <= self.delay_ms,
            "an `nr` jitter_ms {} is more than a third of delay_ms {}: its shape would be cut at \
             zero",
            self.jitter_ms,
            self.delay_ms
        );
        if let Some(burst) = self.burst {
            ensure!(
                burst.is_finite() && burst >= 1.0,
                "burst {burst} is not a mean length of 1 or more"
            );
            // the chain passes at least one packet between two bursts
            let most = 100.0 * burst / (1.0 + burst);
            ensure!(
                burst <= 1.0 || self.loss_pct <= most,
                "loss_pct {} is more than bursts of {burst} can lose, {most:.1}",
                self.loss_pct
            );
        }
        if let Some(tail) = self.tail {
            pct("tail pct", tail.pct)?;
            time("tail mean_ms", Some(tail.mean_ms))?;
            time("tail max_ms", Some(tail.max_ms))?;
        }
        if let Some(stall) = self.stall {
            ensure!(
                stall.ms.is_finite() && stall.ms > 0.0,
                "stall ms {} is not a length",
                stall.ms
            );
            time("stall at_ms", stall.at_ms)?;
            time("stall every_ms", stall.every_ms)?;
            time("stall spread_ms", Some(stall.spread_ms))?;
            ensure!(
                stall.at_ms.is_some() || stall.every_ms.is_some(),
                "a stall needs at_ms, every_ms or both: without them it has no time to start at"
            );
        }
        ensure!(
            self.rate_kbps.is_some() == self.queue_ms.is_some(),
            "rate_kbps and queue_ms come together"
        );
        if let Some(rate) = self.rate_kbps {
            ensure!(
                rate.is_finite() && rate > 0.0,
                "rate_kbps {rate} is not a rate"
            );
        }
        Ok(())
    }

    fn reorder_delay_ms(&self) -> f64 {
        self.reorder_ms
            .unwrap_or(self.jitter_ms.max(REORDER_MIN_MS))
    }
}

/// What a path did with a packet.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum Sent {
    Lost,
    /// Its first copy arrives then, unless a hold comes before it sets out.
    Arrives(f64),
}

/// A packet the path has taken: on its way, or waiting to set out.
struct Waiting<T> {
    index: u64,
    /// The profile it was sent under, as [`Path::begun`] counted it.
    begun: u64,
    /// When it sets out: as it leaves the bottleneck, or as the stall or hold it left it in ends.
    from_ms: f64,
    /// The delay it drew.
    delay_ms: f64,
    /// Of the packets sent under its profile, it overtakes none and none in order overtakes it.
    ordered: bool,
    /// Its arrival on its own, and once it has waited for those it may not overtake.
    alone_ms: f64,
    due_ms: f64,
    payload: T,
}

/// A block of the path on command, at its entrance: what has set out before it starts is past it.
struct Hold {
    from_ms: f64,
    to_ms: f64,
    /// The profile in force when it was set, as [`Path::begun`] counted it: it blocks the packets
    /// of that profile and of those before.
    begun: u64,
}

/// One direction's path and the packets on it.
pub(crate) struct Path<T> {
    seed: u64,
    /// Profiles begun so far: each draws streams of its own.
    begun: u64,
    profile: LinkProfile,
    began_ms: f64,
    draws: Seeded,
    /// The stalls' own stream, so the traffic does not move them.
    stall_draws: Seeded,
    /// The Gilbert-Elliott chain is in its losing state.
    losing: bool,
    /// The stalls placed so far, in order: start, end.
    stalls: Vec<(f64, f64)>,
    holds: Vec<Hold>,
    /// When the bottleneck is done with what it took.
    free_ms: f64,
    /// The latest arrival of an ordered packet of this profile.
    floor_ms: f64,
    next_index: u64,
    waiting: Vec<Waiting<T>>,
}

/// A uniform draw in `[0, 1)`.
fn unit(draws: &mut Seeded) -> f64 {
    u64_f64(draws.draw() >> 11) / u64_f64(1 << 53)
}

/// A standard normal draw; one past [`TRUNCATION`] is drawn again.
fn truncated_gaussian(draws: &mut Seeded) -> f64 {
    loop {
        // Box-Muller; `1 - unit` is in (0, 1], so its logarithm is finite
        let radius = (-2.0 * (1.0 - unit(draws)).ln()).sqrt();
        let z = radius * (std::f64::consts::TAU * unit(draws)).cos();
        if z.abs() <= TRUNCATION {
            return z;
        }
    }
}

impl<T: Clone> Path<T> {
    pub fn new(seed: u64) -> Self {
        Self {
            seed,
            begun: 0,
            profile: LinkProfile::default(),
            began_ms: 0.0,
            draws: Seeded::new(seed),
            stall_draws: Seeded::new(seed),
            losing: false,
            stalls: Vec::new(),
            holds: Vec::new(),
            free_ms: f64::NEG_INFINITY,
            floor_ms: f64::NEG_INFINITY,
            next_index: 0,
            waiting: Vec::new(),
        }
    }

    /// Puts `profile` in force from `now_ms`: its stalls count from now, and its draws depend on
    /// the seed and on how many profiles came before, not on the traffic so far. Packets on their
    /// way keep their arrival; a hold ends for those sent from now on, and they may overtake the
    /// earlier ones whatever the jitter.
    pub fn begin(&mut self, now_ms: f64, profile: LinkProfile) {
        let mut seeds = Seeded::new(self.seed.wrapping_add(self.begun));
        self.begun += 1;
        self.draws = Seeded::new(seeds.draw());
        self.stall_draws = Seeded::new(seeds.draw());
        self.profile = profile;
        self.began_ms = now_ms;
        self.losing = false;
        self.stalls.clear();
        // one that has not ended still blocks the earlier packets that have not set out
        self.holds.retain(|hold| hold.to_ms > now_ms);
        self.free_ms = f64::NEG_INFINITY;
        self.floor_ms = f64::NEG_INFINITY;
    }

    /// One packet with a payload of `bytes` enters the path. Packets come in time order.
    pub fn send(&mut self, now_ms: f64, bytes: usize, payload: T) -> Sent {
        if self.lose() {
            return Sent::Lost;
        }
        // Every draw comes before the queue decides, so its depth moves no later packet's draws.
        let first = self.delay();
        let copy = self.falls(self.profile.duplicate_pct).then(|| self.delay());
        let Some(mut due_ms) = self.carry(now_ms, bytes, first, payload.clone()) else {
            return Sent::Lost;
        };
        if let Some(copy) = copy
            && let Some(copy_ms) = self.carry(now_ms, bytes, copy, payload)
        {
            due_ms = due_ms.min(copy_ms);
        }
        Sent::Arrives(due_ms)
    }

    /// Draws one copy's delay, and whether it is held back for others to overtake.
    fn delay(&mut self) -> (f64, bool) {
        let profile = self.profile;
        let jitter = match profile.jitter {
            Jitter::Uniform | Jitter::Fifo => unit(&mut self.draws) * 2.0 - 1.0,
            Jitter::Nr => truncated_gaussian(&mut self.draws),
        } * profile.jitter_ms;
        let mut delay_ms = (profile.delay_ms + jitter).max(0.0);
        if let Some(tail) = profile.tail
            && self.falls(tail.pct)
        {
            let extra = -tail.mean_ms * (1.0 - unit(&mut self.draws)).ln();
            delay_ms += extra.min(tail.max_ms);
        }
        let reordered = self.falls(profile.reorder_pct);
        if reordered {
            delay_ms += profile.reorder_delay_ms();
        }
        (delay_ms, reordered)
    }

    /// Puts one copy on its way: when it arrives, or `None` if the queue has no room for it.
    fn carry(
        &mut self,
        now_ms: f64,
        bytes: usize,
        (delay_ms, reordered): (f64, bool),
        payload: T,
    ) -> Option<f64> {
        let mut left_ms = now_ms;
        if let Some(rate) = self.profile.rate_kbps {
            let start = self.free_ms.max(now_ms);
            if start - now_ms > self.profile.queue_ms.unwrap_or_default() {
                return None;
            }
            // kbit/s are bits per millisecond
            left_ms = start + usize_f64(bytes + HEADER_BYTES) * 8.0 / rate;
            self.free_ms = left_ms;
        }
        let from_ms = self.open_from(left_ms, self.begun, true);
        let alone_ms = self.open_from(from_ms + delay_ms, self.begun, false);
        // What is reordered is overtaken: those behind it do not wait for it.
        let ordered = self.profile.jitter != Jitter::Uniform && !reordered;
        let mut due_ms = alone_ms;
        if ordered {
            due_ms = due_ms.max(self.floor_ms);
            self.floor_ms = due_ms;
        }
        self.waiting.push(Waiting {
            index: self.next_index,
            begun: self.begun,
            from_ms,
            delay_ms,
            ordered,
            alone_ms,
            due_ms,
            payload,
        });
        self.next_index += 1;
        Some(due_ms)
    }

    /// Blocks the entrance of the path from `from_ms`, which has not passed yet, to `to_ms`: a
    /// packet that has not set out by then, sent meanwhile or still waiting for the bottleneck,
    /// sets out as it ends. Unlike a stall, which the path knows in advance, it lets the packets
    /// already on their way arrive when they are due, even meanwhile, as a relay that starts a
    /// hold on command does.
    pub fn hold(&mut self, from_ms: f64, to_ms: f64) {
        self.holds.push(Hold {
            from_ms,
            to_ms,
            begun: self.begun,
        });
        let window = from_ms..to_ms;
        // `waiting` is in the order sent, so the packets of one profile are together
        let mut floor_ms = f64::NEG_INFINITY;
        let mut begun = None;
        let mut waiting = std::mem::take(&mut self.waiting);
        for packet in &mut waiting {
            if begun.replace(packet.begun) != Some(packet.begun) {
                floor_ms = f64::NEG_INFINITY;
            }
            if window.contains(&packet.from_ms) {
                // it has not set out yet
                packet.from_ms = self.open_from(packet.from_ms, packet.begun, true);
                let arrives_ms =
                    self.open_from(packet.from_ms + packet.delay_ms, packet.begun, false);
                if arrives_ms > packet.alone_ms {
                    packet.alone_ms = arrives_ms;
                    packet.due_ms = arrives_ms;
                }
            }
            if packet.ordered {
                packet.due_ms = packet.due_ms.max(floor_ms);
                floor_ms = packet.due_ms;
            }
        }
        self.waiting = waiting;
        if begun == Some(self.begun) {
            self.floor_ms = self.floor_ms.max(floor_ms);
        }
    }

    /// When the next packet arrives.
    pub fn next_ms(&self) -> Option<f64> {
        self.waiting
            .iter()
            .map(|packet| packet.due_ms)
            .min_by(f64::total_cmp)
    }

    /// Takes what has arrived by `now_ms`, in the order it arrived.
    pub fn arrived(&mut self, now_ms: f64) -> Vec<(f64, T)> {
        let mut arrived: Vec<Waiting<T>> = self
            .waiting
            .extract_if(.., |packet| packet.due_ms <= now_ms)
            .collect();
        arrived.sort_by(|a, b| a.due_ms.total_cmp(&b.due_ms).then(a.index.cmp(&b.index)));
        arrived
            .into_iter()
            .map(|packet| (packet.due_ms, packet.payload))
            .collect()
    }

    /// Lets go of every packet on its way.
    pub fn clear(&mut self) {
        self.waiting.clear();
    }

    /// Whether a draw falls in a share of `pct`; no draw is made for none.
    fn falls(&mut self, pct: f64) -> bool {
        pct > 0.0 && unit(&mut self.draws) * 100.0 < pct
    }

    /// One step of the loss chain: whether it loses this packet.
    fn lose(&mut self) -> bool {
        let loss = (self.profile.loss_pct / 100.0).clamp(0.0, 0.999);
        let burst = self.profile.burst.unwrap_or(1.0);
        if burst <= 1.0 {
            return self.falls(loss * 100.0);
        }
        if loss <= 0.0 {
            return false;
        }
        // Leave the losing state after a mean of `burst` packets; enter it at the rate that keeps
        // the long-run share at `loss`.
        let leave = 1.0 / burst;
        let enter = loss * leave / (1.0 - loss);
        let roll = unit(&mut self.draws);
        self.losing = if self.losing {
            roll >= leave
        } else {
            roll < enter
        };
        self.losing
    }

    /// The first moment from `at_ms` on when nothing blocks the path for the packets of the
    /// profile `begun`: its entrance, which the holds also block, or its far end.
    fn open_from(&mut self, mut at_ms: f64, begun: u64, entrance: bool) -> f64 {
        while let Some(end_ms) = self.blocked_until(at_ms, begun, entrance) {
            at_ms = end_ms;
        }
        at_ms
    }

    /// The end of the stall, or at the entrance the hold, that blocks the path at `at_ms` for the
    /// packets of the profile `begun`, if one does.
    fn blocked_until(&mut self, at_ms: f64, begun: u64, entrance: bool) -> Option<f64> {
        // the stalls are those of the profile in force, not of an earlier packet's
        let stalls = begun == self.begun;
        if let Some(stall) = self.profile.stall.filter(|_| stalls) {
            self.place_stalls(stall, at_ms);
        }
        // the stalls are in order and apart, so only the last one begun can still last
        let stall = self
            .stalls
            .iter()
            .rev()
            .find(|(start, _)| stalls && *start <= at_ms);
        let holds = self
            .holds
            .iter()
            .filter(|hold| entrance && begun <= hold.begun)
            .map(|hold| (hold.from_ms, hold.to_ms));
        stall
            .copied()
            .into_iter()
            .chain(holds)
            .filter(|(start, end)| (*start..*end).contains(&at_ms))
            .map(|(_, end)| end)
            .max_by(f64::total_cmp)
    }

    /// Place stalls through `at_ms`, up to the schedule limit.
    fn place_stalls(&mut self, stall: Stall, at_ms: f64) {
        let every = stall.every_ms.filter(|every| *every > stall.ms);
        if self.stalls.is_empty() {
            let first = stall.at_ms.unwrap_or_else(|| {
                unit(&mut self.stall_draws) * stall.every_ms.unwrap_or_default()
            });
            let start = self.began_ms + first;
            self.stalls.push((start, start + stall.ms));
        }
        let Some(every) = every else {
            return;
        };
        for _ in self.stalls.len()..MAX_STALLS {
            let Some(&(start, _)) = self.stalls.last().filter(|(start, _)| *start <= at_ms) else {
                break;
            };
            let gap = if stall.spread_ms > 0.0 {
                let off = (unit(&mut self.stall_draws) * 2.0 - 1.0) * stall.spread_ms;
                (every + off).max(stall.ms + STALL_MIN_GAP_MS)
            } else {
                every
            };
            let next = start + gap;
            if next <= start || next >= self.began_ms + STALL_HORIZON_MS {
                break;
            }
            self.stalls.push((next, next + stall.ms));
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::*;

    /// 200 bytes on the wire.
    const BYTES: usize = 200 - HEADER_BYTES;

    /// `count` numbered packets, one every `every_ms`: what the path lost, and what arrived when.
    fn stream(
        profile: LinkProfile,
        seed: u64,
        count: usize,
        every_ms: f64,
    ) -> (Vec<usize>, Vec<(f64, usize)>) {
        profile.validate().unwrap();
        let mut path = Path::new(seed);
        path.begin(0.0, profile);
        let (mut lost, mut arrived) = (Vec::new(), Vec::new());
        for index in 0..count {
            let now_ms = usize_f64(index) * every_ms;
            arrived.extend(path.arrived(now_ms));
            if path.send(now_ms, BYTES, index) == Sent::Lost {
                lost.push(index);
            }
        }
        arrived.extend(path.arrived(f64::INFINITY));
        (lost, arrived)
    }

    fn order(arrived: &[(f64, usize)]) -> Vec<usize> {
        arrived.iter().map(|(_, index)| *index).collect()
    }

    fn overtakes(arrived: &[(f64, usize)]) -> bool {
        arrived.windows(2).any(|pair| pair[0].1 > pair[1].1)
    }

    fn jittered(jitter: Jitter) -> LinkProfile {
        LinkProfile {
            delay_ms: 100.0,
            jitter_ms: 30.0,
            jitter,
            ..LinkProfile::default()
        }
    }

    #[derive(Deserialize)]
    struct Conformance {
        packets: usize,
        every_ms: f64,
        wire_bytes: usize,
        profiles: Vec<Expected>,
        holds: Vec<HeldExpected>,
        blocks: Vec<Block>,
        refused: Vec<LinkProfile>,
    }

    /// Packets sent at `sent_ms` under `profiles`, and when each arrives.
    #[derive(Deserialize)]
    struct Block {
        name: String,
        profiles: Vec<ProfileFrom>,
        sent_ms: Vec<f64>,
        arrive_ms: Vec<f64>,
    }

    #[derive(Deserialize)]
    struct ProfileFrom {
        from_ms: f64,
        profile: LinkProfile,
    }

    #[derive(Deserialize)]
    struct HeldExpected {
        name: String,
        profile: LinkProfile,
        hold: HeldEvery,
        expected: BTreeMap<String, Bound>,
    }

    /// A hold of `ms`, first at `at_ms` and again every `every_ms`.
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct HeldEvery {
        at_ms: f64,
        ms: f64,
        every_ms: f64,
    }

    /// The span before a hold whose packets `link_conformance.json` follows.
    const BEFORE_HOLD_MS: f64 = 200.0;

    fn conformance() -> Conformance {
        serde_json::from_str(include_str!(concat!(
            env!("DCL_ONE_ROOT"),
            "/rendering/bevy-explorer/source/local-harness/replication/link_conformance.json"
        )))
        .unwrap()
    }

    /// Notes in `wrong` each bound of `expected` that `measured` misses.
    fn keeps(
        name: &str,
        expected: &BTreeMap<String, Bound>,
        measured: &BTreeMap<&'static str, f64>,
        wrong: &mut Vec<String>,
    ) {
        assert_eq!(expected.len(), measured.len(), "{name}");
        for (key, bound) in expected {
            let got = measured[key.as_str()];
            // the file rounds to two decimals
            if (got - bound.value).abs() > bound.tolerance + 0.005 {
                wrong.push(format!(
                    "{name}: {key} {got}, expected {} +/- {}",
                    bound.value, bound.tolerance
                ));
            }
        }
    }

    #[derive(Deserialize)]
    struct Expected {
        name: String,
        profile: LinkProfile,
        expected: BTreeMap<String, Bound>,
    }

    #[derive(Deserialize)]
    struct Bound {
        value: f64,
        tolerance: f64,
    }

    /// The statistics `link_conformance.json` defines.
    fn statistics(
        count: usize,
        every_ms: f64,
        lost: &[usize],
        arrived: &[(f64, usize)],
    ) -> BTreeMap<&'static str, f64> {
        let share = |part: usize, whole: usize| 100.0 * usize_f64(part) / usize_f64(whole);
        let runs = lost
            .iter()
            .enumerate()
            .filter(|(at, index)| *at == 0 || lost[at - 1] + 1 != **index)
            .count();
        let (mut seen, mut newest) = (vec![false; count], 0);
        let (mut copies, mut overtaken, mut delays) = (0, 0, Vec::new());
        for (at_ms, index) in arrived {
            if std::mem::replace(&mut seen[*index], true) {
                copies += 1;
                continue;
            }
            delays.push(at_ms - usize_f64(*index) * every_ms);
            overtaken += usize::from(*index < newest);
            newest = newest.max(*index);
        }
        delays.sort_by(f64::total_cmp);
        assert_eq!(delays.len() + lost.len(), count, "a packet went missing");
        BTreeMap::from([
            ("loss_pct", share(lost.len(), count)),
            ("mean_burst", usize_f64(lost.len()) / usize_f64(runs.max(1))),
            ("reordered_pct", share(overtaken, delays.len())),
            ("duplicated_pct", share(copies, delays.len())),
            ("p50_ms", delays[delays.len() / 2]),
            ("p95_ms", delays[delays.len() * 95 / 100]),
        ])
    }

    #[test]
    fn every_profile_keeps_the_shared_statistics() {
        let file = conformance();
        assert_eq!(file.wire_bytes, BYTES + HEADER_BYTES);
        assert!(file.profiles.len() >= 8);
        let mut wrong = Vec::new();
        for Expected {
            name,
            profile,
            expected,
        } in &file.profiles
        {
            let (lost, arrived) = stream(*profile, 7, file.packets, file.every_ms);
            let measured = statistics(file.packets, file.every_ms, &lost, &arrived);
            keeps(name, expected, &measured, &mut wrong);
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    /// When a hold starts and ends, in milliseconds.
    type Span = (f64, f64);

    /// A steady stream under the holds of `hold`, each told to the path as it starts: the holds,
    /// and what arrived when.
    fn held_stream(
        profile: LinkProfile,
        hold: &HeldEvery,
        count: usize,
        every_ms: f64,
    ) -> (Vec<Span>, Vec<(f64, usize)>) {
        profile.validate().unwrap();
        let mut path = Path::new(7);
        path.begin(0.0, profile);
        let (mut holds, mut arrived) = (Vec::new(), Vec::new());
        let mut next_ms = hold.at_ms;
        for index in 0..count {
            let now_ms = usize_f64(index) * every_ms;
            while next_ms <= now_ms {
                path.hold(next_ms, next_ms + hold.ms);
                holds.push((next_ms, next_ms + hold.ms));
                next_ms += hold.every_ms;
            }
            arrived.extend(path.arrived(now_ms));
            assert_ne!(path.send(now_ms, BYTES, index), Sent::Lost);
        }
        arrived.extend(path.arrived(f64::INFINITY));
        (holds, arrived)
    }

    /// The statistics `link_conformance.json` defines for a stream under holds.
    fn hold_statistics(
        count: usize,
        every_ms: f64,
        holds: &[Span],
        arrived: &[(f64, usize)],
    ) -> BTreeMap<&'static str, f64> {
        let mut delays = vec![None; count];
        let mut in_hold = 0;
        for (at_ms, index) in arrived {
            if delays[*index].is_none() {
                delays[*index] = Some(at_ms - usize_f64(*index) * every_ms);
                in_hold += holds
                    .iter()
                    .filter(|(from, to)| (*from..*to).contains(at_ms))
                    .count();
            }
        }
        let delays: Vec<f64> = delays.into_iter().map(Option::unwrap).collect();
        let sent: Vec<f64> = (0..count)
            .map(|index| usize_f64(index) * every_ms)
            .collect();
        let first_at = |ms: f64| sent.partition_point(|sent_ms| *sent_ms < ms);
        let (mut before, mut first_held) = (Vec::new(), 0.0);
        for (from, _) in holds {
            before.extend_from_slice(&delays[first_at(from - BEFORE_HOLD_MS)..first_at(*from)]);
            first_held += delays[first_at(*from)];
        }
        before.sort_by(f64::total_cmp);
        let mut all = delays;
        all.sort_by(f64::total_cmp);
        let holds = usize_f64(holds.len());
        BTreeMap::from([
            ("before_p50_ms", before[before.len() / 2]),
            ("before_max_ms", before[before.len() - 1]),
            ("in_hold", usize_f64(in_hold) / holds),
            ("first_held_ms", first_held / holds),
            ("p50_ms", all[all.len() / 2]),
            ("p95_ms", all[all.len() * 95 / 100]),
        ])
    }

    /// as the live relay does, a hold lets what is on its way arrive on time, and the first packet
    /// sent once it has started waits the rest of it
    #[test]
    fn every_hold_keeps_the_shared_statistics() {
        let file = conformance();
        assert!(file.holds.len() >= 2);
        let mut wrong = Vec::new();
        for HeldExpected {
            name,
            profile,
            hold,
            expected,
        } in &file.holds
        {
            let (holds, arrived) = held_stream(*profile, hold, file.packets, file.every_ms);
            let measured = hold_statistics(file.packets, file.every_ms, &holds, &arrived);
            keeps(name, expected, &measured, &mut wrong);
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    #[test]
    fn every_block_and_change_of_profile_delivers_as_the_shared_file_says() {
        let file = conformance();
        assert!(file.blocks.len() >= 9);
        let mut wrong = Vec::new();
        for block in &file.blocks {
            for jitter in [Jitter::Uniform, Jitter::Fifo, Jitter::Nr] {
                let mut path = Path::new(7);
                let mut later = block.profiles.iter().peekable();
                let mut arrived = Vec::new();
                for (index, sent_ms) in block.sent_ms.iter().enumerate() {
                    while let Some(next) = later.next_if(|next| next.from_ms <= *sent_ms) {
                        let profile = LinkProfile {
                            jitter,
                            ..next.profile
                        };
                        profile.validate().unwrap();
                        path.begin(next.from_ms, profile);
                    }
                    arrived.extend(path.arrived(*sent_ms));
                    assert_ne!(path.send(*sent_ms, BYTES, index), Sent::Lost);
                }
                assert!(later.next().is_none(), "{}", block.name);
                arrived.extend(path.arrived(f64::INFINITY));
                arrived.sort_by_key(|(_, index)| *index);
                let as_the_file = arrived.len() == block.arrive_ms.len()
                    && arrived
                        .iter()
                        .zip(&block.arrive_ms)
                        .all(|((at_ms, _), expected)| (at_ms - expected).abs() < 1e-6);
                if !as_the_file {
                    wrong.push(format!(
                        "{}, {jitter:?}: {arrived:?}, not {:?}",
                        block.name, block.arrive_ms
                    ));
                }
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    #[test]
    fn a_loss_its_bursts_cannot_reach_is_refused() {
        let refused = conformance().refused;
        assert!(!refused.is_empty());
        for profile in refused {
            let error = profile.validate().unwrap_err().to_string();
            assert!(error.contains("burst"), "{error}");
        }
    }

    #[test]
    fn uniform_jitter_reorders_and_the_others_keep_the_order_inside_their_bounds() {
        for (jitter, bound_ms) in [
            (Jitter::Uniform, 30.0),
            (Jitter::Fifo, 30.0),
            (Jitter::Nr, 90.0),
        ] {
            let (lost, arrived) = stream(jittered(jitter), 3, 2000, 10.0);
            assert!(lost.is_empty());
            assert_eq!(arrived.len(), 2000);
            assert_eq!(overtakes(&arrived), jitter == Jitter::Uniform, "{jitter:?}");
            for (at_ms, index) in &arrived {
                let delay = at_ms - usize_f64(*index) * 10.0;
                assert!((delay - 100.0).abs() <= bound_ms, "{jitter:?}: {delay} ms");
            }
        }
    }

    #[test]
    fn a_seed_fixes_the_fates_whatever_came_before_the_profile() {
        let profile = LinkProfile {
            loss_pct: 10.0,
            burst: Some(3.0),
            reorder_pct: 5.0,
            duplicate_pct: 5.0,
            ..jittered(Jitter::Uniform)
        };
        assert_eq!(
            stream(profile, 5, 1000, 10.0),
            stream(profile, 5, 1000, 10.0)
        );
        assert_ne!(
            stream(profile, 5, 1000, 10.0),
            stream(profile, 6, 1000, 10.0)
        );

        // the traffic under an earlier profile moves nothing of the next one
        let after = |earlier: usize| {
            let mut path = Path::new(5);
            path.begin(0.0, profile);
            for _ in 0..earlier {
                path.send(0.0, BYTES, 0);
            }
            path.clear();
            path.begin(1000.0, profile);
            (0..500)
                .map(|index| path.send(1000.0 + usize_f64(index) * 10.0, BYTES, index))
                .collect::<Vec<_>>()
        };
        assert_eq!(after(0), after(17));
    }

    #[test]
    fn a_long_delay_bounds_the_stall_schedule_even_for_tiny_periods() {
        for (period, expected) in [(2000.0, 43_200), (0.5, MAX_STALLS)] {
            let mut path = Path::new(7);
            let profile = LinkProfile {
                delay_ms: std::time::Duration::MAX.as_secs_f64() * 1000.0,
                stall: Some(Stall {
                    ms: period / 2.0,
                    at_ms: Some(0.0),
                    every_ms: Some(period),
                    spread_ms: 0.0,
                }),
                ..LinkProfile::default()
            };
            path.begin(0.0, profile);
            path.send(0.0, BYTES, ());
            assert_eq!(path.stalls.len(), expected);
        }
    }

    /// Ten days is long enough to show the bound and short enough to end without it. At one stall
    /// a second, a day is 86,400 stalls, short of `MAX_STALLS`, so the day alone stops them.
    #[test]
    fn a_ten_day_hold_places_no_stall_past_a_day() {
        let mut path = Path::new(7);
        path.begin(
            0.0,
            LinkProfile {
                stall: Some(Stall {
                    ms: 500.0,
                    at_ms: Some(0.0),
                    every_ms: Some(1000.0),
                    spread_ms: 0.0,
                }),
                ..LinkProfile::default()
            },
        );
        path.hold(0.0, 10.0 * 24.0 * 3_600_000.0);
        path.send(0.0, BYTES, ());
        let last = path.stalls.last().unwrap().0;
        assert!(last < STALL_HORIZON_MS, "a stall placed at {last} ms");
        assert!(path.stalls.len() <= MAX_STALLS, "{}", path.stalls.len());
    }

    #[test]
    fn a_stall_loses_nothing_and_lets_everything_go_together() {
        let profile = LinkProfile {
            delay_ms: 40.0,
            stall: Some(Stall {
                ms: 500.0,
                at_ms: Some(1000.0),
                every_ms: Some(2000.0),
                spread_ms: 0.0,
            }),
            ..LinkProfile::default()
        };
        let (lost, arrived) = stream(profile, 1, 400, 10.0);
        assert!(lost.is_empty());
        assert_eq!(order(&arrived), (0..400).collect::<Vec<_>>());
        for (start, end) in [(1000.0, 1500.0), (3000.0, 3500.0)] {
            let of = |sent: std::ops::Range<f64>| -> Vec<f64> {
                arrived
                    .iter()
                    .filter(|(_, index)| sent.contains(&(usize_f64(*index) * 10.0)))
                    .map(|(at_ms, _)| *at_ms)
                    .collect()
            };
            // those on their way arrive as it ends; those sent in it set out then
            assert_eq!(of(start - 40.0..start), vec![end; 4]);
            assert_eq!(of(start..end), vec![end + 40.0; 50]);
            assert!(
                !arrived
                    .iter()
                    .any(|(at_ms, _)| (start..end).contains(at_ms)),
                "something crossed a stall"
            );
        }
    }

    #[test]
    fn stalls_with_a_spread_start_in_the_first_period_and_keep_apart() {
        let profile = LinkProfile {
            stall: Some(Stall {
                ms: 300.0,
                at_ms: None,
                every_ms: Some(1000.0),
                spread_ms: 900.0,
            }),
            ..LinkProfile::default()
        };
        let stalls = |seed: u64| {
            let mut path = Path::new(seed);
            path.begin(500.0, profile);
            path.send(500_000.0, BYTES, ());
            path.stalls
        };
        let placed = stalls(1);
        assert!((500.0..1500.0).contains(&placed[0].0), "{:?}", placed[0]);
        let mut gaps: Vec<f64> = placed.windows(2).map(|p| p[1].0 - p[0].0).collect();
        gaps.sort_by(f64::total_cmp);
        assert!(gaps[0] >= 300.0 + STALL_MIN_GAP_MS - 1e-6, "{}", gaps[0]);
        assert!(gaps[gaps.len() - 1] <= 1900.0 + 1e-6);
        assert!(gaps[gaps.len() - 1] - gaps[0] > 1000.0);
        assert_eq!(placed, stalls(1));
        assert_ne!(placed, stalls(2));
    }

    /// as a relay that starts a hold on command: what has set out before it arrives on time
    #[test]
    fn a_hold_leaves_what_is_on_its_way_on_time() {
        for jitter in [Jitter::Uniform, Jitter::Fifo] {
            let mut path = Path::new(1);
            path.begin(
                0.0,
                LinkProfile {
                    delay_ms: 40.0,
                    jitter,
                    ..LinkProfile::default()
                },
            );
            path.send(0.0, BYTES, 0);
            path.send(30.0, BYTES, 1);
            path.hold(50.0, 550.0);
            assert_eq!(path.next_ms(), Some(40.0));
            assert_eq!(path.arrived(45.0), vec![(40.0, 0)]);
            // on its way as the hold starts, it arrives inside it
            assert_eq!(path.arrived(70.0), vec![(70.0, 1)], "{jitter:?}");
            path.send(300.0, BYTES, 2);
            path.send(549.0, BYTES, 3);
            path.send(551.0, BYTES, 4);
            assert!(path.arrived(589.0).is_empty(), "{jitter:?}");
            assert_eq!(
                path.arrived(1000.0),
                vec![(590.0, 2), (590.0, 3), (591.0, 4)],
                "{jitter:?}"
            );
        }
    }

    #[test]
    fn a_stall_shorter_than_the_delay_delays_no_packet_past_its_end() {
        for jitter in [Jitter::Uniform, Jitter::Fifo, Jitter::Nr] {
            let mut path = Path::new(1);
            path.begin(
                0.0,
                LinkProfile {
                    delay_ms: 150.0,
                    jitter,
                    stall: Some(Stall {
                        ms: 50.0,
                        at_ms: Some(1000.0),
                        every_ms: None,
                        spread_ms: 0.0,
                    }),
                    ..LinkProfile::default()
                },
            );
            path.send(890.0, BYTES, 0);
            path.send(910.0, BYTES, 1);
            path.send(1020.0, BYTES, 2);
            assert_eq!(
                path.arrived(2000.0),
                vec![(1050.0, 0), (1060.0, 1), (1200.0, 2)],
                "{jitter:?}"
            );
        }
    }

    #[test]
    fn a_hold_still_stops_the_packets_of_its_profile_after_the_next_one_begins() {
        for jitter in [Jitter::Uniform, Jitter::Fifo, Jitter::Nr] {
            // the later hold ends before the earlier one does, or after
            for (to_ms, arrives_ms) in [(300.0, 1100.0), (1200.0, 1300.0)] {
                let mut path = Path::new(1);
                // 200 bytes take 25 ms at 64 kbit/s
                path.begin(
                    0.0,
                    LinkProfile {
                        delay_ms: 100.0,
                        jitter,
                        rate_kbps: Some(64.0),
                        queue_ms: Some(1000.0),
                        ..LinkProfile::default()
                    },
                );
                for index in 0..4 {
                    path.send(0.0, BYTES, index);
                }
                // the last two have not left the bottleneck when it starts
                path.hold(60.0, 1000.0);
                path.begin(
                    70.0,
                    LinkProfile {
                        delay_ms: 10.0,
                        jitter,
                        ..LinkProfile::default()
                    },
                );
                path.send(80.0, BYTES, 4);
                path.hold(85.0, to_ms);
                path.send(100.0, BYTES, 5);
                let mut arrived = path.arrived(5000.0);
                arrived.sort_by_key(|(_, index)| *index);
                assert_eq!(
                    arrived,
                    vec![
                        (125.0, 0),
                        (150.0, 1),
                        (arrives_ms, 2),
                        (arrives_ms, 3),
                        (90.0, 4),
                        (to_ms + 10.0, 5)
                    ],
                    "{jitter:?}, to {to_ms}"
                );
            }
        }
    }

    #[test]
    fn a_packet_waits_out_every_block_it_meets() {
        for jitter in [Jitter::Uniform, Jitter::Fifo, Jitter::Nr] {
            let profile = LinkProfile {
                delay_ms: 250.0,
                jitter,
                ..LinkProfile::default()
            };
            // a hold it is let out into, and on its way a later hold it is past
            let mut path = Path::new(1);
            path.begin(0.0, profile);
            path.hold(0.0, 500.0);
            path.hold(450.0, 1500.0);
            path.hold(1600.0, 2000.0);
            path.send(100.0, BYTES, 0);
            assert_eq!(path.arrived(5000.0), vec![(1750.0, 0)], "{jitter:?}");
            // a stall of the profile it would arrive in
            let mut path = Path::new(1);
            path.begin(
                0.0,
                LinkProfile {
                    stall: Some(Stall {
                        ms: 900.0,
                        at_ms: Some(600.0),
                        every_ms: None,
                        spread_ms: 0.0,
                    }),
                    ..profile
                },
            );
            path.hold(0.0, 500.0);
            path.send(100.0, BYTES, 0);
            assert_eq!(path.arrived(5000.0), vec![(1500.0, 0)], "{jitter:?}");
        }
    }

    #[test]
    fn nothing_arrives_in_a_repeating_stall_whatever_the_delay() {
        // the path is open for 100 ms at a time, and some of these delays are longer
        for delay_ms in [50.0, 99.0, 150.0, 450.0, 650.0] {
            let profile = LinkProfile {
                delay_ms,
                stall: Some(Stall {
                    ms: 500.0,
                    at_ms: Some(0.0),
                    every_ms: Some(600.0),
                    spread_ms: 0.0,
                }),
                ..LinkProfile::default()
            };
            let (lost, arrived) = stream(profile, 1, 300, 10.0);
            assert!(lost.is_empty());
            assert_eq!(arrived.len(), 300, "delay {delay_ms}");
            for (at_ms, index) in arrived {
                assert!(
                    at_ms % 600.0 >= 500.0,
                    "packet {index} of delay {delay_ms} arrived at {at_ms}, in a stall"
                );
            }
        }
    }

    #[test]
    fn a_short_hold_does_not_cut_a_long_one() {
        for jitter in [Jitter::Uniform, Jitter::Fifo, Jitter::Nr] {
            let mut path = Path::new(1);
            path.begin(
                0.0,
                LinkProfile {
                    delay_ms: 10.0,
                    jitter,
                    rate_kbps: Some(64.0),
                    queue_ms: Some(100.0),
                    ..LinkProfile::default()
                },
            );
            path.hold(0.0, 1000.0);
            // it leaves the bottleneck at 25 ms, inside both
            path.send(0.0, BYTES, 0);
            path.hold(5.0, 100.0);
            assert_eq!(path.next_ms(), Some(1010.0), "{jitter:?}");
            // one that covers the end of the long one keeps it longer
            path.hold(900.0, 1200.0);
            assert_eq!(path.arrived(5000.0), vec![(1210.0, 0)], "{jitter:?}");
        }
    }

    #[test]
    fn a_new_profile_ends_a_hold_for_what_comes_later() {
        for jitter in [Jitter::Uniform, Jitter::Fifo, Jitter::Nr] {
            let profile = LinkProfile {
                jitter,
                ..LinkProfile::default()
            };
            let mut path = Path::new(1);
            path.begin(0.0, profile);
            path.hold(0.0, 1000.0);
            path.send(10.0, BYTES, 0);
            path.begin(20.0, profile);
            path.send(30.0, BYTES, 1);
            assert_eq!(path.arrived(30.0), vec![(30.0, 1)], "{jitter:?}");
            assert_eq!(path.arrived(1000.0), vec![(1000.0, 0)], "{jitter:?}");
        }
    }

    #[test]
    fn packets_of_a_slow_profile_do_not_delay_those_of_the_next() {
        for jitter in [Jitter::Uniform, Jitter::Fifo, Jitter::Nr] {
            let profile = |delay_ms| LinkProfile {
                delay_ms,
                jitter,
                ..LinkProfile::default()
            };
            let mut path = Path::new(1);
            path.begin(0.0, profile(1000.0));
            path.send(0.0, BYTES, 0);
            path.begin(20.0, profile(10.0));
            path.send(30.0, BYTES, 1);
            assert_eq!(path.next_ms(), Some(40.0), "{jitter:?}");
            // a hold keeps the order inside each profile, not between them
            path.hold(35.0, 100.0);
            path.send(50.0, BYTES, 2);
            path.send(120.0, BYTES, 3);
            assert_eq!(
                path.arrived(2000.0),
                vec![(40.0, 1), (110.0, 2), (130.0, 3), (1000.0, 0)],
                "{jitter:?}"
            );
        }
    }

    #[test]
    fn a_bottleneck_spaces_a_burst_and_drops_the_tail_of_its_queue() {
        // 200 bytes take 25 ms at 64 kbit/s, so the fifth of a burst waits 100 ms
        let mut path = Path::new(1);
        path.begin(
            0.0,
            LinkProfile {
                delay_ms: 10.0,
                rate_kbps: Some(64.0),
                queue_ms: Some(100.0),
                ..LinkProfile::default()
            },
        );
        let fates: Vec<Sent> = (0..7).map(|index| path.send(0.0, BYTES, index)).collect();
        assert_eq!(
            fates,
            vec![
                Sent::Arrives(35.0),
                Sent::Arrives(60.0),
                Sent::Arrives(85.0),
                Sent::Arrives(110.0),
                Sent::Arrives(135.0),
                Sent::Lost,
                Sent::Lost,
            ]
        );
        // once the queue has drained a packet waits only for itself
        assert_eq!(path.send(1000.0, BYTES, 7), Sent::Arrives(1035.0));
    }

    #[test]
    fn a_duplicate_takes_a_delay_and_a_place_in_the_queue_of_its_own() {
        let profile = LinkProfile {
            duplicate_pct: 20.0,
            ..jittered(Jitter::Uniform)
        };
        let (lost, arrived) = stream(profile, 2, 1000, 100.0);
        assert!(lost.is_empty());
        // 100 ms apart no packet reaches the next one, so the copies are neighbours
        let gaps: Vec<f64> = arrived
            .windows(2)
            .filter(|pair| pair[0].1 == pair[1].1)
            .map(|pair| pair[1].0 - pair[0].0)
            .collect();
        assert_eq!(arrived.len(), 1000 + gaps.len());
        assert!((150..250).contains(&gaps.len()), "{} of 1000", gaps.len());
        assert!(
            gaps.iter().any(|gap| *gap > 20.0),
            "the copies share a delay"
        );

        let queued = LinkProfile {
            duplicate_pct: 99.9,
            rate_kbps: Some(64.0),
            queue_ms: Some(100.0),
            ..LinkProfile::default()
        };
        let (_, arrived) = stream(queued, 2, 1, 1.0);
        assert_eq!(arrived, vec![(25.0, 0), (50.0, 0)]);
    }

    #[test]
    fn conditions_that_mean_nothing_are_refused() {
        let refused = |json: &str| {
            serde_json::from_str::<LinkProfile>(json)
                .unwrap()
                .validate()
                .unwrap_err()
                .to_string()
        };
        for (json, says) in [
            (r#"{"loss_pct": 100}"#, "loss_pct"),
            (r#"{"duplicate_pct": -1}"#, "duplicate_pct"),
            (r#"{"delay_ms": -1}"#, "delay_ms"),
            (r#"{"burst": 0.5}"#, "burst"),
            (r#"{"loss_pct": 90, "burst": 2}"#, "burst"),
            (r#"{"loss_pct": 60, "burst": 1.2}"#, "burst"),
            (r#"{"delay_ms": 20, "jitter_ms": 7, "jitter": "nr"}"#, "nr"),
            (r#"{"stall": {"ms": 100}}"#, "at_ms"),
            (r#"{"stall": {"ms": 0, "at_ms": 1}}"#, "stall ms"),
            (r#"{"rate_kbps": 64}"#, "queue_ms"),
            (r#"{"rate_kbps": 0, "queue_ms": 5}"#, "rate_kbps"),
            (
                r#"{"tail": {"pct": 100, "mean_ms": 1, "max_ms": 2}}"#,
                "tail",
            ),
        ] {
            let error = refused(json);
            assert!(error.contains(says), "{json}: {error}");
        }
        assert!(serde_json::from_str::<LinkProfile>(r#"{"los_pct": 1}"#).is_err());
    }

    #[test]
    fn the_heaviest_loss_a_burst_allows_is_the_loss_the_path_gives() {
        // at a burst of 2 the share is at most two thirds
        let profile = LinkProfile {
            loss_pct: 66.0,
            burst: Some(2.0),
            ..LinkProfile::default()
        };
        let (lost, _) = stream(profile, 1, 20_000, 1.0);
        let share = 100.0 * usize_f64(lost.len()) / 20_000.0;
        assert!((share - 66.0).abs() < 1.5, "lost {share} %");
    }
}
