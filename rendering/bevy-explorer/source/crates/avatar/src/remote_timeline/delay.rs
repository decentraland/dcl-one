use std::collections::VecDeque;

use super::Sample;

/// Width of a need histogram bucket, seconds.
const BUCKET_SECS: f64 = 0.005;
/// The buckets cover 0..1 s; a longer need lands in the last one.
const BUCKETS: usize = 200;
/// Weight older needs keep each time a new one arrives: a memory of about 50 pairs, five
/// seconds at 10 Hz.
const FORGET: f64 = 0.98;
const MIN_DELAY_SECS: f64 = 0.060;
const MAX_DELAY_SECS: f64 = 0.600;
/// Pairs measured before the histogram replaces the tier's cold-start delay.
const COLD_START_PAIRS: u32 = 10;
/// Fast attack: this many underruns among the last [`ATTACK_WINDOW`] measured pairs raise the
/// delay at once to cover the worst of them, without waiting for the histogram's memory. A
/// single underrun does not: the extrapolation and the playhead's catch-up absorb it.
const ATTACK_WINDOW: usize = 20;
const ATTACK_UNDERRUNS: usize = 2;
const ATTACK_MARGIN_SECS: f64 = 0.010;
/// A delta arriving this soon after the previous one came out of the same stall: the server
/// never sends a subject's deltas closer than its 50 ms tick. Its pair is not measured, so a
/// stall counts as one late pair, not as several.
const BURST_GAP_SECS: f64 = 0.010;
/// Playback rate bounds. Slowing down is allowed more than speeding up: a delay has to grow
/// quickly to stop underruns and can shrink slowly. Ten percent is below what the eye reads as
/// a tempo change in a walk cycle.
const RATE_MIN: f64 = 0.90;
const RATE_MAX: f64 = 1.06;
/// Rate change per second of playhead error.
const DILATION_GAIN_PER_SEC: f64 = 1.0;
/// Playhead errors below this play at rate 1.
const DILATION_DEAD_ZONE_SECS: f64 = 0.005;
/// A playhead error past this jumps the playhead to its goal instead of dilating: at the
/// slowest rate a 250 ms error takes 2.5 s to work off. A starting value of the order other
/// snapshot-interpolation clocks use (Netcode for GameObjects 0.2 s, lightyear 10 ticks);
/// to be calibrated on the replication bench.
const HARD_RESET_SECS: f64 = 0.250;

/// What the target delay trades. Both measure the same need; they differ in how much of it they
/// cover and how much they leave to extrapolation.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum DelayMode {
    /// The 60th percentile of the need, about 130 ms on tier 0 at 10 Hz. Lower latency; the
    /// rest of the segments end in a short extrapolation (up to 100 ms), so sharp turns and
    /// stops lose their shape and are corrected afterwards.
    #[default]
    Responsive,
    /// The 95th percentile plus 10 ms, about 160 ms on tier 0 at 10 Hz. Nearly every segment
    /// is interpolated between two received states, so turns and stops keep their shape, for
    /// about 30 ms more latency.
    Smooth,
}

impl DelayMode {
    fn quantile(self) -> f64 {
        match self {
            DelayMode::Responsive => 0.60,
            DelayMode::Smooth => 0.95,
        }
    }

    fn margin(self) -> f64 {
        match self {
            DelayMode::Responsive => 0.0,
            DelayMode::Smooth => 0.010,
        }
    }

    /// How late a segment's end may be before it counts as an underrun: the extrapolation the
    /// mode accepts by design.
    fn overrun_allowance(self) -> f64 {
        match self {
            DelayMode::Responsive => 0.100,
            DelayMode::Smooth => 0.0,
        }
    }
}

/// The server's interest tier for this avatar, by the observer's distance: it sends the
/// avatar's deltas on a 50, 100 or 200 ms tick.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Tier {
    Near,
    Mid,
    Far,
}

impl Tier {
    /// Longest server-time gap between two deltas that is still the regular stream. A longer
    /// pair is a pause or a loss, not a measure of the network.
    pub(crate) fn interval_cap(self) -> f64 {
        match self {
            Tier::Near | Tier::Mid => 0.25,
            Tier::Far => 0.45,
        }
    }

    /// Delay before enough pairs are measured: the 100 ms send interval, the tier's tick and
    /// 20 ms of jitter.
    fn cold_start_delay(self) -> f64 {
        match self {
            Tier::Near => 0.17,
            Tier::Mid => 0.22,
            Tier::Far => 0.42,
        }
    }
}

/// Decaying histogram of needs, in the manner of WebRTC NetEQ's delay histogram: each new need
/// scales the old weights by [`FORGET`], so the quantile tracks the last few seconds.
struct NeedHistogram {
    weights: [f64; BUCKETS],
    total: f64,
}

impl NeedHistogram {
    fn new() -> Self {
        Self {
            weights: [0.0; BUCKETS],
            total: 0.0,
        }
    }

    fn insert(&mut self, need: f64) {
        for weight in &mut self.weights {
            *weight *= FORGET;
        }
        let bucket = ((need / BUCKET_SECS).max(0.0) as usize).min(BUCKETS - 1);
        self.weights[bucket] += 1.0 - FORGET;
        self.total = self.total * FORGET + (1.0 - FORGET);
    }

    /// Interpolated within the bucket, so the result is not stepped by the bucket width.
    fn quantile(&self, q: f64) -> f64 {
        let wanted = q * self.total;
        let mut below = 0.0;
        for (bucket, &weight) in self.weights.iter().enumerate() {
            if weight > 0.0 && below + weight >= wanted {
                return (bucket as f64 + (wanted - below) / weight) * BUCKET_SECS;
            }
            below += weight;
        }
        BUCKETS as f64 * BUCKET_SECS
    }
}

/// The newest regular delta, the start of the next pair.
#[derive(Clone, Copy)]
struct Anchor {
    s: f64,
    r: f64,
    clock_epoch: u32,
}

/// One frame's advance of the playhead.
#[derive(Clone, Copy, Debug)]
pub(crate) struct PlayheadStep {
    /// Server time to sample the avatar at.
    pub(crate) t_play: f64,
    /// Server seconds played per real second this frame.
    pub(crate) rate: f64,
    /// The playhead jumped to its goal: the first frame, or an error past [`HARD_RESET_SECS`].
    /// The pose jumps with it unless the sampler smooths it.
    pub(crate) hard_reset: bool,
}

/// One remote avatar's playback delay and playhead.
///
/// The need of a pair of consecutive regular deltas `i, i+1` is `r_{i+1} − θ̂ − s_i`: how long
/// after the segment's start, on the server's clock, its end arrived. Playing at `D ≥ need`
/// interpolates it without running out. A single measure covers the send interval, the wait
/// for the tier's tick and the downlink jitter, none of which is Gaussian, so the target is a
/// quantile of the measured needs rather than an interval plus a multiple of a deviation.
pub(crate) struct DelayController {
    mode: DelayMode,
    tier: Tier,
    histogram: NeedHistogram,
    pairs: u32,
    previous: Option<Anchor>,
    /// `(need, underrun)` of the last [`ATTACK_WINDOW`] measured pairs.
    recent: VecDeque<(f64, bool)>,
    /// Delay raised by the fast attack, 0 when none. Decays toward the quantile with the
    /// histogram's memory.
    attack: f64,
    target: f64,
    playhead: Option<f64>,
}

impl DelayController {
    pub(crate) fn new(mode: DelayMode, tier: Tier) -> Self {
        Self {
            mode,
            tier,
            histogram: NeedHistogram::new(),
            pairs: 0,
            previous: None,
            recent: VecDeque::with_capacity(ATTACK_WINDOW + 1),
            attack: 0.0,
            target: tier.cold_start_delay(),
            playhead: None,
        }
    }

    pub(crate) fn set_tier(&mut self, tier: Tier) {
        self.tier = tier;
        self.retarget();
    }

    /// Target delay behind the server clock, seconds.
    pub(crate) fn target_delay(&self) -> f64 {
        self.target
    }

    /// Takes in one of this avatar's samples; `theta` is the session's [`ClockFloor`] after
    /// that sample. Only regular deltas are measured; other kinds pass without effect.
    ///
    /// [`ClockFloor`]: super::clock::ClockFloor
    pub(crate) fn observe(&mut self, sample: &Sample, theta: f64) {
        if !sample.feeds_statistics() {
            return;
        }
        let anchor = Anchor {
            s: sample.s,
            r: sample.r,
            clock_epoch: sample.clock_epoch,
        };
        let Some(previous) = self
            .previous
            .filter(|p| p.clock_epoch == sample.clock_epoch)
        else {
            self.previous = Some(anchor);
            return;
        };
        if sample.s <= previous.s {
            return;
        }
        self.previous = Some(anchor);
        let gap = sample.s - previous.s;
        if gap > self.tier.interval_cap() || sample.r - previous.r < BURST_GAP_SECS {
            return;
        }
        self.measure(sample.r - theta - previous.s);
    }

    fn measure(&mut self, need: f64) {
        let underrun = need > self.target + self.mode.overrun_allowance();
        self.histogram.insert(need);
        self.pairs = self.pairs.saturating_add(1);
        self.recent.push_back((need, underrun));
        if self.recent.len() > ATTACK_WINDOW {
            self.recent.pop_front();
        }

        let quantile = self.quantile_delay();
        self.attack = if self.attack > quantile {
            quantile + (self.attack - quantile) * FORGET
        } else {
            0.0
        };
        let underruns = self.recent.iter().filter(|(_, underrun)| *underrun);
        if underruns.clone().count() >= ATTACK_UNDERRUNS {
            let worst = underruns.map(|&(need, _)| need).fold(0.0, f64::max);
            let covering = worst + ATTACK_MARGIN_SECS - self.mode.overrun_allowance();
            self.attack = self.attack.max(covering);
        }
        self.retarget();
    }

    fn quantile_delay(&self) -> f64 {
        self.histogram.quantile(self.mode.quantile()) + self.mode.margin()
    }

    fn retarget(&mut self) {
        let measured = if self.pairs < COLD_START_PAIRS {
            self.tier.cold_start_delay()
        } else {
            self.quantile_delay()
        };
        self.target = measured
            .max(self.attack)
            .clamp(MIN_DELAY_SECS, MAX_DELAY_SECS);
    }

    /// Moves the playhead by a frame of `dt_real` real seconds toward its goal,
    /// `now_real − theta − target`, all in seconds.
    pub(crate) fn advance(&mut self, now_real: f64, theta: f64, dt_real: f64) -> PlayheadStep {
        let goal = now_real - theta - self.target;
        let step = match self.playhead {
            Some(t_play) if (goal - (t_play + dt_real)).abs() <= HARD_RESET_SECS => {
                let rate = dilation_rate(goal - (t_play + dt_real));
                PlayheadStep {
                    t_play: t_play + dt_real * rate,
                    rate,
                    hard_reset: false,
                }
            }
            _ => PlayheadStep {
                t_play: goal,
                rate: 1.0,
                hard_reset: true,
            },
        };
        self.playhead = Some(step.t_play);
        step
    }
}

/// Playback rate for a playhead `error` seconds behind its goal (negative: ahead).
fn dilation_rate(error: f64) -> f64 {
    if error.abs() < DILATION_DEAD_ZONE_SECS {
        return 1.0;
    }
    1.0 + (error * DILATION_GAIN_PER_SEC).clamp(RATE_MIN - 1.0, RATE_MAX - 1.0)
}

#[cfg(test)]
mod tests {
    use rand::{rngs::StdRng, Rng, SeedableRng};

    use super::*;
    use crate::remote_timeline::{Pose, SampleKind};

    /// The session's clock floor, held fixed: these tests are about the delay alone.
    const THETA: f64 = 7.0;
    const TICK: f64 = 0.050;

    fn delta(s: f64, r: f64) -> Sample {
        Sample {
            s,
            r,
            kind: SampleKind::Delta,
            clock_epoch: 0,
            pose: Pose::default(),
        }
    }

    /// A tier-0 stream: one delta every 100 ms of server time, delivered after a wait for the
    /// 50 ms tick, U[0, 50] ms, above the floor.
    struct Stream {
        rng: StdRng,
        s: f64,
    }

    impl Stream {
        fn new(seed: u64) -> Self {
            Self {
                rng: StdRng::seed_from_u64(seed),
                s: 0.0,
            }
        }

        /// The next delta, `extra` seconds later than its tick wait.
        fn next_late(&mut self, extra: f64) -> Sample {
            self.s += 0.1;
            let wait = self.rng.gen_range(0.0..TICK);
            delta(self.s, self.s + THETA + wait + extra)
        }

        fn next(&mut self) -> Sample {
            self.next_late(0.0)
        }

        /// Feeds `seconds` of the regular stream and returns the targets after each sample.
        fn run(&mut self, delay: &mut DelayController, seconds: f64) -> Vec<f64> {
            (0..(seconds * 10.0).round() as usize)
                .map(|_| {
                    delay.observe(&self.next(), THETA);
                    delay.target_delay()
                })
                .collect()
        }
    }

    fn mean(values: &[f64]) -> f64 {
        values.iter().sum::<f64>() / values.len() as f64
    }

    #[test]
    fn histogram_q95_of_a_uniform_mix_is_within_5ms_of_the_analytic_value() {
        // 100 ms + U[0, 50] + U[0, 17] ms. The sum of the two uniforms, a, b, has the tail
        // P(X > x) = (a + b − x)² / 2ab above a, so its 95th percentile is
        // a + b − √(0.1 ab).
        let (a, b): (f64, f64) = (0.050, 0.017);
        let analytic = 0.1 + a + b - (0.1 * a * b).sqrt();
        let mut rng = StdRng::seed_from_u64(4);
        let mut histogram = NeedHistogram::new();
        let mut estimates = Vec::new();
        for i in 0..5000 {
            histogram.insert(0.1 + rng.gen_range(0.0..a) + rng.gen_range(0.0..b));
            if i >= 200 {
                estimates.push(histogram.quantile(0.95));
            }
        }
        let estimate = mean(&estimates);
        assert!(
            (estimate - analytic).abs() < 0.005,
            "Q95 {estimate}, analytic {analytic}"
        );
    }

    #[test]
    fn responsive_is_the_default_and_the_modes_settle_on_their_delays() {
        assert_eq!(DelayMode::default(), DelayMode::Responsive);
        // Need = 100 ms + U[0, 50] ms: Q60 is 130 ms, Q95 + 10 ms is 157.5 ms.
        for (mode, expected) in [(DelayMode::Responsive, 0.130), (DelayMode::Smooth, 0.1575)] {
            let mut delay = DelayController::new(mode, Tier::Near);
            let targets = Stream::new(5).run(&mut delay, 60.0);
            let settled = &targets[100..];
            let average = mean(settled);
            assert!(
                (average - expected).abs() < 0.005,
                "{mode:?}: mean delay {average}, expected {expected}"
            );
            let spread = settled
                .iter()
                .map(|target| (target - expected).abs())
                .fold(0.0, f64::max);
            assert!(spread < 0.015, "{mode:?}: delay strays {spread} s");
        }
    }

    #[test]
    fn a_single_500ms_stall_moves_the_delay_by_at_most_10ms() {
        for mode in [DelayMode::Responsive, DelayMode::Smooth] {
            let mut stream = Stream::new(6);
            let mut delay = DelayController::new(mode, Tier::Near);
            stream.run(&mut delay, 30.0);
            let before = delay.target_delay();
            // Five deltas held by the network, released together 500 ms late.
            let release = stream.s + 0.1 + THETA + 0.5;
            for i in 0..5 {
                stream.s += 0.1;
                delay.observe(&delta(stream.s, release + i as f64 * 0.001), THETA);
                assert!(
                    (delay.target_delay() - before).abs() <= 0.010,
                    "{mode:?}: {before} → {} in the stall",
                    delay.target_delay()
                );
            }
            for target in stream.run(&mut delay, 10.0) {
                assert!(
                    (target - before).abs() <= 0.010,
                    "{mode:?}: {before} → {target} after the stall"
                );
            }
        }
    }

    /// A delta `extra` seconds late, then the next one queued 15 ms behind it. Returns the
    /// late pair's need.
    fn late_pair(stream: &mut Stream, delay: &mut DelayController, extra: f64) -> f64 {
        stream.s += 0.1;
        let late = delta(stream.s, stream.s + THETA + extra);
        delay.observe(&late, THETA);
        stream.s += 0.1;
        delay.observe(&delta(stream.s, late.r + 0.015), THETA);
        0.1 + extra
    }

    #[test]
    fn two_underruns_in_20_pairs_raise_the_delay_on_the_second() {
        // Late enough to underrun each mode, including the responsive extrapolation allowance;
        // the delta queued behind stays within it.
        for (mode, extra) in [(DelayMode::Smooth, 0.12), (DelayMode::Responsive, 0.18)] {
            let mut stream = Stream::new(7);
            let mut delay = DelayController::new(mode, Tier::Near);
            stream.run(&mut delay, 30.0);
            let before = delay.target_delay();

            late_pair(&mut stream, &mut delay, extra);
            stream.run(&mut delay, 0.5);
            assert!(
                delay.target_delay() - before < 0.010,
                "{mode:?}: one underrun moved {before} to {}",
                delay.target_delay()
            );

            stream.s += 0.1;
            let late = delta(stream.s, stream.s + THETA + extra);
            delay.observe(&late, THETA);
            let covering = 0.1 + extra + ATTACK_MARGIN_SECS - mode.overrun_allowance();
            assert!(
                delay.target_delay() >= covering - 1e-9,
                "{mode:?}: delay {} after the second underrun, needs {covering}",
                delay.target_delay()
            );
        }
    }

    #[test]
    fn a_raised_delay_holds_then_decays_slowly() {
        let mut stream = Stream::new(8);
        let mut delay = DelayController::new(DelayMode::Smooth, Tier::Near);
        stream.run(&mut delay, 30.0);
        let baseline = delay.target_delay();
        late_pair(&mut stream, &mut delay, 0.2);
        late_pair(&mut stream, &mut delay, 0.2);
        let raised = delay.target_delay();
        assert!(raised > baseline + 0.1, "raised {raised} from {baseline}");

        let targets = stream.run(&mut delay, 20.0);
        assert!(
            targets[9] > raised - 0.005,
            "dropped within 1 s: {}",
            targets[9]
        );
        let mid = targets[60];
        assert!(
            mid < raised - 0.02 && mid > baseline + 0.02,
            "6 s later {mid}, between {baseline} and {raised}"
        );
        let last = *targets.last().unwrap();
        assert!(
            (last - baseline).abs() < 0.010,
            "20 s later {last}, baseline {baseline}"
        );
    }

    #[test]
    fn the_tier_sets_the_cold_start_and_which_pairs_are_measured() {
        let mut delay = DelayController::new(DelayMode::Smooth, Tier::Near);
        assert_eq!(delay.target_delay(), 0.17);
        delay.set_tier(Tier::Mid);
        assert_eq!(delay.target_delay(), 0.22);
        delay.set_tier(Tier::Far);
        assert_eq!(delay.target_delay(), 0.42);

        // A far avatar's deltas 400 ms apart are its regular stream; for a near one they are
        // pauses, and the cold start stays.
        for (tier, measured) in [(Tier::Near, false), (Tier::Far, true)] {
            let mut delay = DelayController::new(DelayMode::Smooth, tier);
            for i in 1..=30 {
                let s = i as f64 * 0.4;
                delay.observe(&delta(s, s + THETA + 0.1), THETA);
            }
            let target = delay.target_delay();
            assert_eq!(
                target != tier.cold_start_delay(),
                measured,
                "{tier:?}: {target}"
            );
        }
    }

    #[test]
    fn only_regular_deltas_are_measured() {
        let mut plain = DelayController::new(DelayMode::Smooth, Tier::Near);
        let mut mixed = DelayController::new(DelayMode::Smooth, Tier::Near);
        let mut stream = Stream::new(9);
        for i in 0..300 {
            let sample = stream.next();
            plain.observe(&sample, THETA);
            mixed.observe(&sample, THETA);
            if i % 50 == 25 {
                for kind in [
                    SampleKind::ResyncReply,
                    SampleKind::Full,
                    SampleKind::Teleport,
                    SampleKind::Join,
                    SampleKind::Replay,
                ] {
                    // Newer than the last delta and very late: it would underrun if measured.
                    let other = Sample {
                        s: sample.s + 0.05,
                        r: sample.r + 0.6,
                        kind,
                        clock_epoch: 0,
                        pose: Pose::default(),
                    };
                    mixed.observe(&other, THETA);
                }
            }
            assert_eq!(plain.target_delay(), mixed.target_delay(), "sample {i}");
        }
    }

    #[test]
    fn the_rate_stays_within_its_bounds() {
        assert_eq!(dilation_rate(0.2), RATE_MAX);
        assert_eq!(dilation_rate(-0.2), RATE_MIN);
        assert_eq!(dilation_rate(0.003), 1.0);
        assert!((dilation_rate(0.03) - 1.03).abs() < 1e-12);

        let mut rng = StdRng::seed_from_u64(11);
        let mut delay = DelayController::new(DelayMode::Smooth, Tier::Near);
        let mut theta = THETA;
        let mut now = 0.0;
        let (mut lowest, mut highest) = (f64::MAX, f64::MIN);
        delay.advance(now, theta, 0.0);
        for frame in 0..20_000 {
            let dt = rng.gen_range(1.0 / 144.0..1.0 / 20.0);
            now += dt;
            if frame % 300 == 0 {
                // The floor steps, short of a hard reset.
                theta += rng.gen_range(-0.2..0.2);
            }
            let step = delay.advance(now, theta, dt);
            assert!(!step.hard_reset, "frame {frame}");
            assert!(
                (RATE_MIN..=RATE_MAX).contains(&step.rate),
                "rate {}",
                step.rate
            );
            lowest = lowest.min(step.rate);
            highest = highest.max(step.rate);
        }
        assert_eq!((lowest, highest), (RATE_MIN, RATE_MAX));
    }

    #[test]
    fn the_playhead_dilates_to_a_new_goal() {
        let mut delay = DelayController::new(DelayMode::Smooth, Tier::Near);
        let dt = 1.0 / 60.0;
        let mut now = 100.0;
        delay.advance(now, THETA, dt);
        let mut previous = f64::MIN;
        // The goal moves 50 ms later, as a delay shrinking by 50 ms would move it.
        let theta = THETA - 0.05;
        for frame in 0..180 {
            now += dt;
            let step = delay.advance(now, theta, dt);
            assert!(
                step.t_play > previous,
                "frame {frame}: the playhead went back"
            );
            assert!(step.rate >= 1.0, "frame {frame}: rate {}", step.rate);
            previous = step.t_play;
        }
        let error = now - theta - delay.target_delay() - previous;
        assert!(
            error.abs() < DILATION_DEAD_ZONE_SECS,
            "error {error} after 3 s"
        );
    }

    #[test]
    fn a_playhead_error_past_250ms_resets_and_below_dilates() {
        let dt = 1.0 / 60.0;
        for (shift, reset) in [(0.24, false), (0.26, true), (-0.24, false), (-0.26, true)] {
            let mut delay = DelayController::new(DelayMode::Smooth, Tier::Near);
            assert!(
                delay.advance(100.0, THETA, dt).hard_reset,
                "the first frame starts at the goal"
            );
            // The goal moves by `shift` on top of the frame.
            let theta = THETA - shift;
            let step = delay.advance(100.0 + dt, theta, dt);
            assert_eq!(step.hard_reset, reset, "shift {shift}");
            if reset {
                let goal = 100.0 + dt - theta - delay.target_delay();
                assert_eq!(step.t_play, goal, "shift {shift}");
            } else {
                assert_eq!(step.rate, if shift > 0.0 { RATE_MAX } else { RATE_MIN });
            }
        }
    }
}
