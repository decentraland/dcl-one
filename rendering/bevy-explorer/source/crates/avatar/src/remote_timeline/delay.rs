use std::collections::VecDeque;

use super::{buffer::SampleBuffer, clock::CLOCK_ROLLBACK_SECS, Sample};

/// Width of a need histogram bucket, seconds.
const BUCKET_SECS: f64 = 0.005;
/// The buckets cover 0..1 s; a longer need lands in the last one.
const BUCKETS: usize = 200;
/// Weight older needs keep each time a new one arrives, once the histogram holds enough of them:
/// a memory of about 50 pairs, five seconds at 10 Hz.
const FORGET: f64 = 0.98;
/// What the session's prior weighs in a new avatar's histogram, in pairs. The `n`th need taken
/// in keeps `1 − 1/(n + PRIOR_PAIRS)` of the older weights, up to [`FORGET`]: every pair measured
/// so far weighs the same, and the prior as much as this many of them, so the avatar's own pairs
/// outweigh it within a second of movement.
const PRIOR_PAIRS: f64 = 4.0;
const MIN_DELAY_SECS: f64 = 0.060;
const MAX_DELAY_SECS: f64 = 0.600;
/// Pairs an avatar without a prior measures before its histogram alone sets the delay. Until
/// then the delay is the larger of the cold start and the histogram's, so three noisy pairs do
/// not pull it down.
const COLD_START_PAIRS: u32 = 4;
/// Fast attack: this many underruns among the last [`ATTACK_WINDOW`] measured pairs raise the
/// delay at once to cover the worst of them, without waiting for the histogram's memory. A
/// single underrun does not: the extrapolation and the playhead's catch-up absorb it.
const ATTACK_WINDOW: usize = 20;
const ATTACK_UNDERRUNS: usize = 2;
const ATTACK_MARGIN_SECS: f64 = 0.010;
/// A segment end later than the target, past the mode's allowance, by less than this is not an
/// underrun: so short an extrapolation does not show. At the smooth quantile, on a tier-0 stream
/// with 10 ms of jitter, the need's own steady tail runs past the target about once in 140
/// pairs; counted, those fired the attack about every two minutes on a network that had not
/// changed. Past this tolerance it fires about once an hour.
const UNDERRUN_TOLERANCE_SECS: f64 = 0.010;
/// An underrun this far past the target is a stall rather than the need's own tail: past the
/// longest extrapolation the responsive mode accepts. In a young histogram a single one is held
/// back (see [`DelayController::measure`]).
const STALL_PAST_SECS: f64 = 0.100;
/// A delta arriving this soon after the previous one came out of the same stall: the server
/// never sends a subject's deltas closer than its 50 ms tick. Its pair is not measured, so a
/// stall counts as one late pair, not as several.
const BURST_GAP_SECS: f64 = 0.010;
/// A frame longer than this is a hitch of the receiver: whatever it decoded arrived at some
/// point during it, so its receive time says nothing of the network, and its pairs are not
/// measured.
const HITCH_FRAME_SECS: f64 = 0.100;
/// Playback rate bounds. Slowing down is allowed more than speeding up: a delay has to grow
/// quickly to stop underruns and can shrink slowly. Ten percent is below what the eye reads as
/// a tempo change in a walk cycle.
const RATE_MIN: f64 = 0.90;
const RATE_MAX: f64 = 1.06;
/// Rate change per second of playhead error: from 20 ms of error on the rate is at its bounds.
/// Held from one received point to the next (see [`Pacing::Segment`]), it works off 6 ms of a
/// 100 ms segment, so it does not carry the playhead past its goal within one.
const DILATION_GAIN_PER_SEC: f64 = 3.0;
/// A playhead within this of its goal plays at rate 1, in segment pacing: the jitter of the
/// delay, of the clock floor and of the fast attack's steps stays off the avatar's tempo, as
/// Unity Explorer plays every segment at its sender's pace while its queue holds.
const DILATION_BAND_SECS: f64 = 0.030;
/// In segment pacing, a playhead that dilates goes on until it is within this of its goal, so it
/// does not stop at the band's edge and start again a segment later; where the path is at rest,
/// an error past it jumps.
const DILATION_DEAD_ZONE_SECS: f64 = 0.015;
/// In segment pacing, the delay the playhead aims at falls at most this fast, seconds a second,
/// however fast the measured one falls: within the band, a falling delay leaves the tempo alone
/// for 1.5 s, and then works off 6 ms a segment. A rising delay applies at once, and at rest any
/// change does, as the jump there draws the same pose.
const TARGET_FALL_PER_SEC: f64 = 0.020;
/// In frame pacing, playhead errors below this play at rate 1.
const FRAME_DEAD_ZONE_SECS: f64 = 0.005;
/// A playhead this far behind its goal stops dilating, in motion: within the rate bounds a 250 ms
/// error takes over 4 s to work off speeding up, and the avatar would play off tempo for that
/// long. Past it the playhead catches up at [`RATE_CATCH_UP`] instead, or jumps forward to its
/// goal past [`CATCH_UP_BEHIND_SECS`]; without dilation (the self replica's ghost) and on a new
/// clock it jumps. A playhead ahead of its goal never jumps back in motion, however far: that
/// would replay the path the avatar has just walked, so it slows down at [`RATE_MIN`] instead.
/// Where the path is at rest any error past the dead zone jumps, either way: the jump draws the
/// same pose.
const HARD_RESET_SECS: f64 = 0.250;
/// Rate a playhead more than [`HARD_RESET_SECS`] behind its goal plays at, in motion, until it
/// reaches the goal (a goal moved on: the clock floor falling as late deliveries end, or the
/// delay falling). The avatar runs along the received path at most 1.7 times as fast as its
/// sender went, as Unity Explorer plays a backlog of queued states (`MaxSpeedUpTimeDivider`),
/// instead of jumping there and closing the jump as an offset.
const RATE_CATCH_UP: f64 = 1.7;
/// Longest catch-up at [`RATE_CATCH_UP`], real seconds. A playhead further behind than it works
/// off in this time, [`CATCH_UP_BEHIND_SECS`], jumps to its goal instead. 700 ms of backlog
/// covers the 500 ms stall the replication cells hold (N4) and the delay's own ceiling,
/// [`MAX_DELAY_SECS`]; a longer one is an outage, not a late burst, and a second of the avatar
/// running at 1.7 times its sender's pace already reads as another motion rather than a catch-up,
/// which a single jump disturbs less. A starting value, to calibrate on recorded stalls.
const CATCH_UP_MAX_SECS: f64 = 1.0;
/// How far behind its goal a playhead in motion may be and still catch up, seconds.
const CATCH_UP_BEHIND_SECS: f64 = CATCH_UP_MAX_SECS * (RATE_CATCH_UP - 1.0);

/// What the target delay trades. Both measure the same need; they differ in how much of it they
/// cover and how much they leave to extrapolation.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum DelayMode {
    /// The 60th percentile of the need, about 145 ms on tier 0 at 10 Hz with 10 ms of network
    /// jitter and a 60 Hz receiver. Lower latency; the rest of the segments end in a short
    /// extrapolation (up to 100 ms), so sharp turns and stops lose their shape and are
    /// corrected afterwards.
    Responsive,
    /// The 95th percentile plus 10 ms, about 180 ms in the same conditions. Nearly every
    /// segment is interpolated between two received states, so turns and stops keep their
    /// shape, for about 35 ms more latency. Remote avatars play the default; the self replica
    /// can play its ghost in either mode to compare them.
    #[default]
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

    /// How late past the target delay a segment's end may be before it counts as an underrun:
    /// the extrapolation the mode accepts by design.
    fn underrun_allowance(self) -> f64 {
        match self {
            DelayMode::Responsive => 0.100,
            DelayMode::Smooth => 0.0,
        }
    }
}

/// How the playhead changes its rate on the way to its goal.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum Pacing {
    /// The rate is decided as the playhead passes a received point and held to the next one, as
    /// Unity Explorer plays a segment at one pace: 1 within [`DILATION_BAND_SECS`] of the goal.
    /// The delay aimed at falls at most [`TARGET_FALL_PER_SEC`]. Every remote avatar plays it.
    #[default]
    Segment,
    /// The rate follows the playhead's error every frame past [`FRAME_DEAD_ZONE_SECS`], toward
    /// the measured delay as it moves. The self replica's ghost can play it to compare.
    Frame,
}

/// The rate a playhead in segment pacing holds until it passes a received point.
#[derive(Clone, Copy)]
struct Pace {
    rate: f64,
    /// The playhead's server time when the rate was decided.
    from: f64,
}

/// What the playhead reads of the avatar's received path.
pub(crate) trait PlayedPath {
    /// Whether the path holds still between the server times `a` and `b`, in either order: a
    /// playhead moved anywhere in that span draws the same pose.
    fn holds_still(&self, a: f64, b: f64) -> bool;

    /// Whether a received point lies after the server time `a`, up to `b`.
    fn has_point_in(&self, a: f64, b: f64) -> bool;
}

impl PlayedPath for SampleBuffer {
    fn holds_still(&self, a: f64, b: f64) -> bool {
        self.at_rest(a, b)
    }

    fn has_point_in(&self, a: f64, b: f64) -> bool {
        let points = self.points();
        let after = points.partition_point(|point| point.s <= a);
        points.get(after).is_some_and(|point| point.s <= b)
    }
}

/// The server's interest tier for this avatar, by the observer's distance: it sends the
/// avatar's deltas every 100, 100 or 200 ms, on a 50, 100 or 200 ms tick.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Tier {
    /// Playback tells the tiers apart by their cadence, which the near and middle tiers share, and
    /// plays both as the middle tier; only the tests drive the near tier.
    #[cfg(test)]
    Near,
    Mid,
    Far,
}

impl Tier {
    /// Longest server-time gap between two deltas that is still the regular stream. A longer
    /// pair is a pause or a loss, not a measure of the network.
    pub(crate) fn interval_cap(self) -> f64 {
        match self {
            #[cfg(test)]
            Tier::Near => 0.25,
            Tier::Mid => 0.25,
            Tier::Far => 0.45,
        }
    }

    /// Delay of an avatar with no prior before enough pairs are measured. In the smooth mode the
    /// send interval, the tier's tick and 20 ms of jitter, 100 + 50 + 20, 100 + 100 + 20 and
    /// 200 + 200 + 20 ms: about the mode's delay on each tier. In the responsive mode the
    /// responsive delay of the near tier, and of the far tier: from below, so the measured delay
    /// is reached by slowing the playhead down, which shows less than speeding it up.
    fn cold_start_delay(self, mode: DelayMode) -> f64 {
        match (mode, self) {
            #[cfg(test)]
            (DelayMode::Responsive, Tier::Near) => 0.15,
            (DelayMode::Responsive, Tier::Mid) => 0.15,
            (DelayMode::Responsive, Tier::Far) => 0.33,
            #[cfg(test)]
            (DelayMode::Smooth, Tier::Near) => 0.17,
            (DelayMode::Smooth, Tier::Mid) => 0.22,
            (DelayMode::Smooth, Tier::Far) => 0.42,
        }
    }
}

/// Decaying histogram of needs: each new need scales the old weights by a forget factor that
/// ramps up to [`FORGET`] (see [`PRIOR_PAIRS`]), so the quantile tracks the last few seconds.
#[derive(Clone)]
struct NeedHistogram {
    weights: [f64; BUCKETS],
    total: f64,
    /// Needs taken in, saturating.
    count: u32,
}

impl NeedHistogram {
    fn new() -> Self {
        Self {
            weights: [0.0; BUCKETS],
            total: 0.0,
            count: 0,
        }
    }

    /// What the `count`th need keeps of the older weights.
    fn forget(count: u32) -> f64 {
        FORGET.min(1.0 - 1.0 / (f64::from(count) + PRIOR_PAIRS))
    }

    /// The share of the total weight the next need taken in will hold: `1/(n + 4)` for the
    /// `n`th after a prior, `1/n` for the `n`th of an empty histogram.
    fn next_share(&self) -> f64 {
        let forget = Self::forget(self.count.saturating_add(1));
        (1.0 - forget) / (self.total * forget + 1.0 - forget)
    }

    fn insert(&mut self, need: f64) {
        self.count = self.count.saturating_add(1);
        let forget = Self::forget(self.count);
        for weight in &mut self.weights {
            *weight *= forget;
        }
        let bucket = ((need / BUCKET_SECS).max(0.0) as usize).min(BUCKETS - 1);
        self.weights[bucket] += 1.0 - forget;
        self.total = self.total * forget + (1.0 - forget);
    }

    /// Moves every need `buckets` buckets later (earlier when negative); needs moved past either
    /// end stay in the end bucket.
    fn shift(&mut self, buckets: i64) {
        if buckets == 0 {
            return;
        }
        let mut shifted = [0.0; BUCKETS];
        for (bucket, &weight) in self.weights.iter().enumerate() {
            let to = (bucket as i64 + buckets).clamp(0, BUCKETS as i64 - 1) as usize;
            shifted[to] += weight;
        }
        self.weights = shifted;
    }

    /// The same distribution with a total weight of one and no needs taken in: what a new
    /// avatar starts from, weighing [`PRIOR_PAIRS`] pairs.
    fn as_prior(&self) -> Self {
        let mut prior = self.clone();
        for weight in &mut prior.weights {
            *weight /= self.total;
        }
        prior.total = 1.0;
        prior.count = 0;
        prior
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

/// A new avatar's starting histogram: the needs its session measured at its cadence, against
/// the clock floor it plays on. See [`SessionNeeds`].
pub(crate) struct NeedPrior(NeedHistogram);

/// The needs every avatar of one session measured, one histogram for each cadence the playback
/// tells apart (the middle and far tiers). Most of a need is shared by every avatar a session
/// hears at one cadence: the send interval, the wait for the tier's tick and the downlink's
/// jitter. So a new avatar starts from the session's histogram instead of a fixed cold start.
/// What sets its own needs apart is left for its own pairs to correct: the near and middle tiers
/// share a histogram, though a near avatar waits for a 50 ms tick and a middle one for a 100 ms
/// tick, so its first delay can be up to that difference off.
///
/// A need is measured against the clock floor as it stood then. The floor of a fresh session
/// settles down over its first second, as faster deliveries arrive, and every need measured
/// before against the higher floor reads short by the difference. So each histogram keeps the
/// floor its needs are counted from, moves its needs when the floor moves, and hands a new
/// avatar needs counted from the floor it is about to play on.
///
/// One per Pulse clock epoch: a new epoch's floor counts from another offset.
#[derive(Default)]
pub(crate) struct SessionNeeds {
    mid: Option<SharedNeeds>,
    far: Option<SharedNeeds>,
}

struct SharedNeeds {
    histogram: NeedHistogram,
    /// The clock floor the needs are counted from, local minus server seconds.
    theta: f64,
}

impl SharedNeeds {
    /// Recounts the needs from the floor `theta`, by whole buckets: within half a bucket of it.
    fn rebase(&mut self, theta: f64) {
        let buckets = ((self.theta - theta) / BUCKET_SECS).round() as i64;
        self.histogram.shift(buckets);
        self.theta -= buckets as f64 * BUCKET_SECS;
    }
}

impl SessionNeeds {
    fn slot(&mut self, tier: Tier) -> &mut Option<SharedNeeds> {
        match tier {
            #[cfg(test)]
            Tier::Near => &mut self.mid,
            Tier::Mid => &mut self.mid,
            Tier::Far => &mut self.far,
        }
    }

    /// Takes in a need one avatar at `tier` measured against the floor `theta`.
    pub(crate) fn insert(&mut self, tier: Tier, need: f64, theta: f64) {
        let shared = self.slot(tier).get_or_insert_with(|| SharedNeeds {
            histogram: NeedHistogram::new(),
            theta,
        });
        shared.rebase(theta);
        shared.histogram.insert(need + theta - shared.theta);
    }

    /// The prior of a new avatar at `tier` that plays on the floor `theta`: `None` until the
    /// session measured as many pairs at that cadence as an avatar's own cold start takes.
    pub(crate) fn prior(&self, tier: Tier, theta: f64) -> Option<NeedPrior> {
        let shared = match tier {
            #[cfg(test)]
            Tier::Near => &self.mid,
            Tier::Mid => &self.mid,
            Tier::Far => &self.far,
        }
        .as_ref()
        .filter(|shared| shared.histogram.count >= COLD_START_PAIRS)?;
        let mut histogram = shared.histogram.as_prior();
        histogram.shift(((shared.theta - theta) / BUCKET_SECS).round() as i64);
        Some(NeedPrior(histogram))
    }
}

/// The newest regular delta, the start of the next pair.
#[derive(Clone, Copy)]
struct Anchor {
    server_secs: f64,
    received_secs: f64,
    clock_epoch: u32,
}

impl Anchor {
    /// Whether `sample` runs on the same server clock: the same epoch, and no rollback past
    /// what the clock floor takes for a server restart.
    fn same_clock(&self, sample: &Sample) -> bool {
        self.clock_epoch == sample.clock_epoch
            && sample.server_secs >= self.server_secs - CLOCK_ROLLBACK_SECS
    }
}

/// An underrun held back from a young histogram.
#[derive(Clone, Copy)]
struct Held {
    need: f64,
    /// How far past the target it came, seconds.
    past: f64,
}

/// How one of the recent pairs counts for the fast attack.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Late {
    No,
    Underrun,
    /// The underrun held back, not counted until a second one confirms it.
    Held,
}

/// One frame's advance of the playhead.
#[derive(Clone, Copy, Debug)]
pub(crate) struct PlayheadStep {
    /// Server time to sample the avatar at.
    pub(crate) t_play: f64,
    /// Server seconds played per real second this frame.
    pub(crate) rate: f64,
    /// The playhead jumped to its goal: the first frame, a playhead more than
    /// [`CATCH_UP_BEHIND_SECS`] behind its goal in motion ([`HARD_RESET_SECS`] without dilation,
    /// and either way on a new clock's first frame), or an error past the dead zone where the
    /// path is at rest. The pose jumps with it unless the sampler smooths it.
    pub(crate) hard_reset: bool,
}

/// One remote avatar's playback delay and playhead.
///
/// The need of a pair of consecutive regular deltas `i, i+1` is `received_{i+1} − θ̂ −
/// server_i`: how long after the segment's start, on the server's clock, its end arrived.
/// Playing at `D ≥ need` interpolates it without running out. A single measure covers the send
/// interval, the wait for the tier's tick and the downlink jitter, none of which is Gaussian,
/// so the target is a quantile of the measured needs rather than an interval plus a multiple
/// of a deviation.
pub(crate) struct DelayController {
    mode: DelayMode,
    tier: Tier,
    histogram: NeedHistogram,
    /// Pairs measured since the histogram started over.
    pairs: u32,
    /// The histogram started from its session's prior rather than empty.
    primed: bool,
    previous: Option<Anchor>,
    /// `(need, late)` of the last [`ATTACK_WINDOW`] measured pairs.
    recent: VecDeque<(f64, Late)>,
    /// An underrun the histogram has not taken in yet: it came while the histogram was so young
    /// that one need alone would set the mode's quantile. See [`DelayController::measure`].
    held: Option<Held>,
    /// Delay raised by the fast attack, 0 when none. Decays toward the quantile with the
    /// histogram's memory.
    attack: f64,
    target: f64,
    playhead: Option<f64>,
    /// A new clock came since the last frame: the playhead's server time and the goal's may be
    /// any distance apart, either way.
    new_clock: bool,
    /// The playhead runs at [`RATE_CATCH_UP`] until it reaches its goal.
    catching_up: bool,
    pacing: Pacing,
    /// The delay the playhead aims at, seconds: the target, falling at most
    /// [`TARGET_FALL_PER_SEC`] in segment pacing. `None` before the first frame.
    aimed: Option<f64>,
    /// The rate held to the next received point, in segment pacing; `None` until decided.
    pace: Option<Pace>,
}

impl DelayController {
    /// A new avatar's delay at `tier`: from its session's `prior` when the session has one,
    /// else from the tier's cold start.
    pub(crate) fn new(mode: DelayMode, tier: Tier, prior: Option<NeedPrior>) -> Self {
        let mut delay = Self {
            mode,
            tier,
            primed: prior.is_some(),
            histogram: prior.map_or_else(NeedHistogram::new, |NeedPrior(prior)| prior),
            pairs: 0,
            previous: None,
            recent: VecDeque::with_capacity(ATTACK_WINDOW + 1),
            held: None,
            attack: 0.0,
            target: 0.0,
            playhead: None,
            new_clock: false,
            catching_up: false,
            pacing: Pacing::default(),
            aimed: None,
            pace: None,
        };
        delay.retarget();
        delay
    }

    pub(crate) fn pacing(&self) -> Pacing {
        self.pacing
    }

    /// Paces the playhead as `pacing` says from the next frame on; the rate is decided anew.
    pub(crate) fn set_pacing(&mut self, pacing: Pacing) {
        self.pacing = pacing;
        self.pace = None;
    }

    /// The avatar now plays at the cadence of `tier`. Its needs at the old cadence describe the
    /// new one only in part, so once measured they become its prior, weighing [`PRIOR_PAIRS`]
    /// pairs: the delay does not step, and the new cadence's needs take it over as a new
    /// avatar's own pairs take over its session's. Until then the new tier's cold start applies.
    pub(crate) fn set_tier(&mut self, tier: Tier) {
        self.tier = tier;
        if self.primed || self.pairs >= COLD_START_PAIRS {
            self.histogram = self.histogram.as_prior();
            self.primed = true;
        }
        self.retarget();
    }

    pub(crate) fn mode(&self) -> DelayMode {
        self.mode
    }

    /// Plays in `mode` from now on: the needs measured stay, and the target moves to the new
    /// mode's quantile of them, which the playhead then reaches as it reaches any new target.
    pub(crate) fn set_mode(&mut self, mode: DelayMode) {
        self.mode = mode;
        self.retarget();
    }

    /// Target delay behind the server clock, seconds.
    pub(crate) fn target_delay(&self) -> f64 {
        self.target
    }

    /// Takes in one of this avatar's samples; `theta` is the offset of the [`ClockFloor`] of
    /// that sample's clock after it, and `frame_dt_real` the real length of the frame that decoded it. Only
    /// regular deltas are measured; other kinds pass without effect. A sample of a new server
    /// clock starts a new pair, by the same rule as the floor's. Returns the needs the histogram
    /// took in with it, oldest first, for the session's histogram: none, this pair's, or one
    /// held back before it (see [`DelayController::measure`]) and this pair's.
    ///
    /// [`ClockFloor`]: super::clock::ClockFloor
    pub(crate) fn observe(
        &mut self,
        sample: &Sample,
        theta: f64,
        frame_dt_real: f64,
    ) -> [Option<f64>; 2] {
        const NONE: [Option<f64>; 2] = [None, None];
        if !sample.feeds_statistics() {
            return NONE;
        }
        let anchor = Anchor {
            server_secs: sample.server_secs,
            received_secs: sample.received_secs,
            clock_epoch: sample.clock_epoch,
        };
        let Some(previous) = self.previous.filter(|p| p.same_clock(sample)) else {
            self.previous = Some(anchor);
            return NONE;
        };
        if sample.server_secs <= previous.server_secs {
            return NONE;
        }
        self.previous = Some(anchor);
        let gap = sample.server_secs - previous.server_secs;
        if gap > self.tier.interval_cap()
            || sample.received_secs - previous.received_secs < BURST_GAP_SECS
            || frame_dt_real > HITCH_FRAME_SECS
        {
            return NONE;
        }
        let need = sample.received_secs - theta - previous.server_secs;
        self.measure(need)
    }

    /// Takes in one pair's need; returns the needs the histogram took in, oldest first.
    ///
    /// While the histogram is young, one need weighs more than the share the mode's quantile
    /// leaves above it: a single stall would set the smooth delay on its own and hold it there for
    /// about a second, until enough pairs outweigh it. A delay raised after a stall does not
    /// cover the stall, which has passed, only the pairs after it. So an underrun of a stall's
    /// size that comes then is held back, and the fast attack does not count it, as it does not
    /// act on a single underrun either. A second underrun at least half as far past the target
    /// takes both in and counts both: a network that got worse raises the delay on its second
    /// underrun. A smaller one is taken in and counted like any other, even past a stall's size:
    /// only one underrun is held back at a time, and a second stall shows that the stream does
    /// stall. Without a second, the held one is taken in, uncounted, once a single need weighs too
    /// little to set the quantile.
    fn measure(&mut self, need: f64) -> [Option<f64>; 2] {
        let past = need - self.target;
        let underrun = past > self.mode.underrun_allowance() + UNDERRUN_TOLERANCE_SECS;
        let young = self.histogram.next_share() > 1.0 - self.mode.quantile();
        let mut late = if underrun { Late::Underrun } else { Late::No };
        let taken = match self.held.take() {
            Some(held) if underrun && past >= held.past / 2.0 => {
                self.settle_held(Late::Underrun);
                [Some(held.need), Some(need)]
            }
            Some(held) if !young => {
                self.settle_held(Late::No);
                [Some(held.need), Some(need)]
            }
            None if young && underrun && past > STALL_PAST_SECS => {
                self.held = Some(Held { need, past });
                late = Late::Held;
                [None, None]
            }
            held => {
                self.held = held;
                [None, Some(need)]
            }
        };
        for need in taken.into_iter().flatten() {
            self.histogram.insert(need);
            self.pairs = self.pairs.saturating_add(1);
        }
        self.recent.push_back((need, late));
        if self.recent.len() > ATTACK_WINDOW {
            self.recent.pop_front();
        }

        let quantile = self.quantile_delay();
        self.attack = if self.attack > quantile {
            quantile + (self.attack - quantile) * FORGET
        } else {
            0.0
        };
        let underruns = self
            .recent
            .iter()
            .filter(|(_, late)| *late == Late::Underrun);
        if underruns.clone().count() >= ATTACK_UNDERRUNS {
            let worst = underruns.map(|&(need, _)| need).fold(0.0, f64::max);
            let covering = worst + ATTACK_MARGIN_SECS - self.mode.underrun_allowance();
            self.attack = self.attack.max(covering);
        }
        self.retarget();
        taken
    }

    /// Settles the held underrun among the recent pairs as `late`: counted for the fast attack
    /// or not.
    fn settle_held(&mut self, late: Late) {
        if let Some(recent) = self.recent.iter_mut().find(|(_, l)| *l == Late::Held) {
            recent.1 = late;
        }
    }

    fn quantile_delay(&self) -> f64 {
        self.histogram.quantile(self.mode.quantile()) + self.mode.margin()
    }

    fn retarget(&mut self) {
        let cold_start = self.tier.cold_start_delay(self.mode);
        let measured = if self.primed || self.pairs >= COLD_START_PAIRS {
            self.quantile_delay()
        } else if self.pairs == 0 {
            cold_start
        } else {
            cold_start.max(self.quantile_delay())
        };
        self.target = measured
            .max(self.attack)
            .clamp(MIN_DELAY_SECS, MAX_DELAY_SECS);
    }

    /// A new clock: its server times need not follow the playhead's. On the next frame the
    /// playhead jumps to its goal past [`HARD_RESET_SECS`] either way, back too; a clock that
    /// runs on where the old one did keeps dilating.
    pub(crate) fn restart(&mut self) {
        self.new_clock = true;
        self.catching_up = false;
        self.pace = None;
    }

    /// Moves the playhead by a frame of `dt_real` real seconds toward its goal,
    /// `now_real − theta − delay`, all in seconds: the delay is the target, or in segment pacing
    /// the delay aimed at, which follows a falling target slowly. Where `path` holds still between
    /// the playhead and the target's goal the playhead jumps there at any error past the dead
    /// zone, as the pose drawn does not change. In motion it dilates, catches up at
    /// [`RATE_CATCH_UP`] from more than [`HARD_RESET_SECS`] behind, and only jumps forward, from
    /// more than [`CATCH_UP_BEHIND_SECS`] behind. Every jump lands on the target's goal.
    pub(crate) fn advance(
        &mut self,
        now_real: f64,
        theta: f64,
        dt_real: f64,
        path: &impl PlayedPath,
    ) -> PlayheadStep {
        self.advance_to(now_real, theta, dt_real, path, self.target, true)
    }

    /// [`Self::advance`] toward the goal of `target` rather than the measured one, and at rate 1
    /// throughout unless `dilate`: the playhead then reaches a moved goal only by jumps (more than
    /// [`HARD_RESET_SECS`] behind it, at rest, on a new clock), and never catches up.
    pub(crate) fn advance_to(
        &mut self,
        now_real: f64,
        theta: f64,
        dt_real: f64,
        path: &impl PlayedPath,
        target: f64,
        dilate: bool,
    ) -> PlayheadStep {
        let segment = self.pacing == Pacing::Segment;
        let aimed = match self.aimed {
            Some(aimed) if segment => target.max(aimed - TARGET_FALL_PER_SEC * dt_real),
            _ => target,
        };
        let goal = now_real - theta - aimed;
        let target_goal = now_real - theta - target;
        let new_clock = std::mem::take(&mut self.new_clock);
        let dead_zone = if segment {
            DILATION_DEAD_ZONE_SECS
        } else {
            FRAME_DEAD_ZONE_SECS
        };
        let jumps = self.playhead.is_none_or(|t_play| {
            let next = t_play + dt_real;
            let error = goal - next;
            let too_far = if new_clock {
                error.abs() > HARD_RESET_SECS
            } else if dilate {
                error > CATCH_UP_BEHIND_SECS
            } else {
                error > HARD_RESET_SECS
            };
            too_far
                || ((target_goal - next).abs() >= dead_zone && path.holds_still(next, target_goal))
        });
        let playhead = self.playhead;
        let step = match playhead {
            Some(t_play) if !jumps => {
                self.aimed = Some(aimed);
                let error = goal - (t_play + dt_real);
                let rate = if segment {
                    self.segment_rate(t_play, error, dilate, path)
                } else {
                    self.frame_rate(error, dilate)
                };
                let catch_up = dt_real * (rate - 1.0);
                if catch_up * error > 0.0 && catch_up.abs() > error.abs() {
                    // A frame longer than 1 / gain would carry the playhead past its goal, as
                    // would the last frame of a catch-up, or a rate held while the goal came
                    // toward the playhead.
                    self.catching_up = false;
                    if let Some(pace) = &mut self.pace {
                        pace.rate = 1.0;
                    }
                    PlayheadStep {
                        t_play: goal,
                        rate: 1.0 + error / dt_real,
                        hard_reset: false,
                    }
                } else {
                    PlayheadStep {
                        t_play: t_play + dt_real + catch_up,
                        rate,
                        hard_reset: false,
                    }
                }
            }
            _ => {
                self.aimed = Some(target);
                self.catching_up = false;
                self.pace = Some(Pace {
                    rate: 1.0,
                    from: target_goal,
                });
                PlayheadStep {
                    t_play: target_goal,
                    rate: 1.0,
                    hard_reset: true,
                }
            }
        };
        self.playhead = Some(step.t_play);
        step
    }

    /// Frame pacing's rate for a playhead `error` seconds behind its goal, decided every frame.
    fn frame_rate(&mut self, error: f64, dilate: bool) -> f64 {
        // Far behind in motion the playhead runs along the path until it reaches its goal.
        self.catching_up = dilate && error > 0.0 && (self.catching_up || error > HARD_RESET_SECS);
        if self.catching_up {
            RATE_CATCH_UP
        } else if dilate {
            dilation_rate(error)
        } else {
            1.0
        }
    }

    /// Segment pacing's rate for a playhead at `t_play`, `error` seconds behind its goal: the
    /// rate held since it passed its last point of `path`, decided anew by the error once it
    /// passes another. A catch-up stops early, where the goal came back to the playhead.
    fn segment_rate(
        &mut self,
        t_play: f64,
        error: f64,
        dilate: bool,
        path: &impl PlayedPath,
    ) -> f64 {
        let decide = self
            .pace
            .is_none_or(|pace| path.has_point_in(pace.from, t_play));
        let mut pace = self.pace.unwrap_or(Pace {
            rate: 1.0,
            from: t_play,
        });
        if self.catching_up && error <= 0.0 {
            self.catching_up = false;
            pace.rate = 1.0;
        }
        if decide {
            // Far behind in motion the playhead runs along the path until it reaches its goal.
            self.catching_up =
                dilate && error > 0.0 && (self.catching_up || error > HARD_RESET_SECS);
            let rate = if self.catching_up {
                RATE_CATCH_UP
            } else if dilate {
                segment_dilation_rate(error, pace.rate != 1.0)
            } else {
                1.0
            };
            pace = Pace { rate, from: t_play };
        }
        self.pace = Some(pace);
        pace.rate
    }
}

/// Frame pacing's rate for a playhead `error` seconds behind its goal (negative: ahead).
fn dilation_rate(error: f64) -> f64 {
    if error.abs() < FRAME_DEAD_ZONE_SECS {
        return 1.0;
    }
    1.0 + (error * DILATION_GAIN_PER_SEC).clamp(RATE_MIN - 1.0, RATE_MAX - 1.0)
}

/// Segment pacing's rate for a playhead `error` seconds behind its goal (negative: ahead), held
/// to the next point: 1 within [`DILATION_BAND_SECS`] of the goal, or once `dilating` within
/// [`DILATION_DEAD_ZONE_SECS`].
fn segment_dilation_rate(error: f64, dilating: bool) -> f64 {
    let band = if dilating {
        DILATION_DEAD_ZONE_SECS
    } else {
        DILATION_BAND_SECS
    };
    if error.abs() < band {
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
    /// The receiver's frame, 60 Hz.
    const FRAME: f64 = 1.0 / 60.0;

    fn delta(server_secs: f64, received_secs: f64) -> Sample {
        Sample {
            server_secs,
            received_secs,
            kind: SampleKind::Delta,
            clock_epoch: 0,
            pose: Pose::default(),
        }
    }

    fn gaussian(rng: &mut StdRng, sigma: f64) -> f64 {
        let u1: f64 = 1.0 - rng.gen::<f64>();
        let u2: f64 = rng.gen();
        sigma * (-2.0 * u1.ln()).sqrt() * (std::f64::consts::TAU * u2).cos()
    }

    /// How long a tier-0 delta takes above the clock floor: the wait for the 50 ms tick,
    /// U[0, 50] ms; network jitter, |N(0, 10)| ms, folded as no delivery beats the floor; and
    /// the wait for the receiver's next frame, U[0, 17] ms.
    fn transit(rng: &mut StdRng) -> f64 {
        rng.gen_range(0.0..TICK) + gaussian(rng, 0.010).abs() + rng.gen_range(0.0..FRAME)
    }

    /// A tier-0 stream: one delta every 100 ms of server time, each after its [`transit`].
    struct Stream {
        rng: StdRng,
        s: f64,
        /// Local minus server time.
        theta: f64,
    }

    impl Stream {
        fn new(seed: u64) -> Self {
            Self {
                rng: StdRng::seed_from_u64(seed),
                s: 0.0,
                theta: THETA,
            }
        }

        /// The next delta, `extra` seconds later than its transit.
        fn next_late(&mut self, extra: f64) -> Sample {
            self.s += 0.1;
            let transit = transit(&mut self.rng);
            delta(self.s, self.s + self.theta + transit + extra)
        }

        fn next(&mut self) -> Sample {
            self.next_late(0.0)
        }

        /// Feeds `seconds` of the stream, each delta `extra` seconds late, and returns the
        /// targets after each sample.
        fn run_late(&mut self, delay: &mut DelayController, seconds: f64, extra: f64) -> Vec<f64> {
            (0..(seconds * 10.0).round() as usize)
                .map(|_| {
                    delay.observe(&self.next_late(extra), self.theta, FRAME);
                    delay.target_delay()
                })
                .collect()
        }

        fn run(&mut self, delay: &mut DelayController, seconds: f64) -> Vec<f64> {
            self.run_late(delay, seconds, 0.0)
        }
    }

    /// A path for the playhead tests, in motion everywhere: with a received point every
    /// `spacing` seconds of server time, or with `None` one in every span a frame plays, so that
    /// segment pacing decides the rate every frame.
    struct InMotion {
        spacing: Option<f64>,
    }

    impl PlayedPath for InMotion {
        fn holds_still(&self, _: f64, _: f64) -> bool {
            false
        }

        fn has_point_in(&self, a: f64, b: f64) -> bool {
            self.spacing
                .is_none_or(|spacing| (b / spacing).floor() > (a / spacing).floor())
        }
    }

    const IN_MOTION: InMotion = InMotion { spacing: None };

    /// Regular deltas 100 ms apart from `s0`, each received `transit` seconds after its server
    /// time on top of [`THETA`]: pairs whose need is `0.1 + transit`.
    fn steady(delay: &mut DelayController, s0: f64, count: usize, transit: f64) {
        for k in 0..count {
            let s = s0 + 0.1 * k as f64;
            delay.observe(&delta(s, s + THETA + transit), THETA, FRAME);
        }
    }

    /// The session's needs: `count` of `need` seconds at `tier`, measured against [`THETA`].
    fn session_of(tier: Tier, need: f64, count: usize) -> SessionNeeds {
        let mut session = SessionNeeds::default();
        for _ in 0..count {
            session.insert(tier, need, THETA);
        }
        session
    }

    fn mean(values: &[f64]) -> f64 {
        values.iter().sum::<f64>() / values.len() as f64
    }

    /// The `q` quantile of the stream's need, 100 ms plus its [`transit`], from a large draw.
    fn need_quantile(q: f64) -> f64 {
        let mut rng = StdRng::seed_from_u64(99);
        let mut needs: Vec<f64> = (0..200_000).map(|_| 0.1 + transit(&mut rng)).collect();
        needs.sort_by(f64::total_cmp);
        needs[(q * needs.len() as f64) as usize]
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
    fn smooth_is_the_default_and_the_modes_settle_on_their_delays() {
        assert_eq!(DelayMode::default(), DelayMode::Smooth);
        for mode in [DelayMode::Responsive, DelayMode::Smooth] {
            let expected = need_quantile(mode.quantile()) + mode.margin();
            let mut stream = Stream::new(5);
            let mut delay = DelayController::new(mode, Tier::Near, None);
            stream.run(&mut delay, 10.0);
            // An hour of steady state. The attack is for a network that got worse; firing on
            // the need's own tail, it would hold the delay above its quantile for seconds.
            let (mut targets, mut fired) = (Vec::new(), 0);
            for _ in 0..36_000 {
                let attack = delay.attack;
                delay.observe(&stream.next(), THETA, FRAME);
                targets.push(delay.target_delay());
                fired += usize::from(delay.attack > attack);
            }
            let average = mean(&targets);
            let spread = (mean(
                &targets
                    .iter()
                    .map(|t| (t - average).powi(2))
                    .collect::<Vec<_>>(),
            ))
            .sqrt();
            let worst = targets
                .iter()
                .map(|target| (target - average).abs())
                .fold(0.0, f64::max);
            assert!(
                (average - expected).abs() < 0.005,
                "{mode:?}: mean delay {average}, expected {expected}"
            );
            assert!(spread < 0.005, "{mode:?}: delay deviates {spread} s");
            assert!(worst < 0.030, "{mode:?}: delay strays {worst} s");
            let most = if mode == DelayMode::Smooth { 2 } else { 0 };
            assert!(
                fired <= most,
                "{mode:?}: the attack fired {fired} times in an hour"
            );
        }
    }

    #[test]
    fn a_single_500ms_stall_moves_the_delay_by_at_most_10ms() {
        for mode in [DelayMode::Responsive, DelayMode::Smooth] {
            let mut stream = Stream::new(6);
            let mut delay = DelayController::new(mode, Tier::Near, None);
            stream.run(&mut delay, 30.0);
            let before = delay.target_delay();
            // Five deltas held by the network, released together 500 ms late.
            let release = stream.s + 0.1 + THETA + 0.5;
            for i in 0..5 {
                stream.s += 0.1;
                delay.observe(&delta(stream.s, release + i as f64 * 0.001), THETA, FRAME);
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

    /// A 500 ms stall whose held deltas a receiver decodes a frame apart: their pairs are
    /// measured, and the attack may move the delay to its ceiling at once. The playhead slows
    /// into the later goal instead of jumping back to it, so the avatar never replays its path.
    #[test]
    fn a_stall_that_raises_the_delay_never_moves_the_playhead_back() {
        for mode in [DelayMode::Responsive, DelayMode::Smooth] {
            let mut stream = Stream::new(6);
            let mut deltas: Vec<Sample> = (0..300).map(|_| stream.next()).collect();
            // The next five deltas held by the network and released 500 ms late, one a frame.
            let release = stream.s + 0.1 + THETA + 0.5;
            for i in 0..5 {
                stream.s += 0.1;
                deltas.push(delta(stream.s, release + i as f64 * FRAME));
            }
            deltas.extend((0..50).map(|_| stream.next()));
            // In arrival order, as a receiver decodes them.
            for k in 1..deltas.len() {
                deltas[k].received_secs = deltas[k].received_secs.max(deltas[k - 1].received_secs);
            }

            let mut delay = DelayController::new(mode, Tier::Near, None);
            let mut pending = deltas.iter().peekable();
            let mut now = THETA;
            let mut previous: Option<f64> = None;
            let mut highest = 0.0f64;
            while pending.peek().is_some() {
                now += FRAME;
                while let Some(sample) = pending.next_if(|d| d.received_secs <= now) {
                    delay.observe(sample, THETA, FRAME);
                }
                highest = highest.max(delay.target_delay());
                let step = delay.advance(now, THETA, FRAME, &IN_MOTION);
                if let Some(previous) = previous {
                    assert!(
                        step.t_play > previous,
                        "{mode:?} at {now}: the playhead went back from {previous} to {}",
                        step.t_play
                    );
                    assert!(!step.hard_reset, "{mode:?} at {now}: the playhead jumped");
                    assert!(
                        step.rate >= RATE_MIN,
                        "{mode:?} at {now}: rate {}",
                        step.rate
                    );
                }
                previous = Some(step.t_play);
            }
            assert!(
                highest > 0.5,
                "{mode:?}: the stall did not raise the delay ({highest})"
            );
        }
    }

    #[test]
    fn two_200ms_frames_of_the_receiver_do_not_raise_the_delay() {
        for mode in [DelayMode::Responsive, DelayMode::Smooth] {
            let mut stream = Stream::new(15);
            let mut delay = DelayController::new(mode, Tier::Near, None);
            stream.run(&mut delay, 30.0);
            let before = delay.target_delay();
            // Two frames of 200 ms a second apart: what arrived during each is decoded at its
            // end.
            let hitch = 0.2;
            let ends = [1.05, 2.05].map(|after| stream.s + THETA + after);
            for _ in 0..40 {
                let mut sample = stream.next();
                let mut dt = FRAME;
                if let Some(&end) = ends
                    .iter()
                    .find(|&&end| (end - hitch..end).contains(&sample.received_secs))
                {
                    sample.received_secs = end;
                    dt = hitch;
                }
                delay.observe(&sample, THETA, dt);
                assert!(
                    delay.target_delay() - before <= 0.010,
                    "{mode:?}: {before} → {} at {}",
                    delay.target_delay(),
                    sample.server_secs
                );
            }
        }
    }

    /// A delta `extra` seconds late, then the next one queued 15 ms behind it. Returns the
    /// late pair's need.
    fn late_pair(stream: &mut Stream, delay: &mut DelayController, extra: f64) -> f64 {
        stream.s += 0.1;
        let late = delta(stream.s, stream.s + THETA + extra);
        delay.observe(&late, THETA, FRAME);
        stream.s += 0.1;
        delay.observe(&delta(stream.s, late.received_secs + 0.015), THETA, FRAME);
        0.1 + extra
    }

    /// Five deltas held by the network for `hold` seconds and released together: one pair
    /// measured, of a need of `0.1 + hold`.
    fn stall(stream: &mut Stream, delay: &mut DelayController, hold: f64) -> [Option<f64>; 2] {
        let release = stream.s + 0.1 + THETA + hold;
        let mut taken = [None, None];
        for i in 0..5 {
            stream.s += 0.1;
            let sample = delta(stream.s, release + i as f64 * 0.001);
            let now = delay.observe(&sample, THETA, FRAME);
            if now != [None, None] {
                taken = now;
            }
        }
        taken
    }

    /// A stall within the first second of an avatar's stream: one need of its young histogram
    /// would weigh more than the 5 % the smooth quantile leaves above it, and hold the delay at
    /// the stall's for a second. It is held back until it weighs less, as a later one would.
    #[test]
    fn a_single_stall_in_the_first_second_does_not_raise_the_delay() {
        for mode in [DelayMode::Responsive, DelayMode::Smooth] {
            let mut stream = Stream::new(22);
            let mut delay = DelayController::new(mode, Tier::Mid, None);
            stream.run(&mut delay, 0.8);
            let mut targets = vec![delay.target_delay()];
            stall(&mut stream, &mut delay, 0.5);
            targets.push(delay.target_delay());
            targets.extend(stream.run(&mut delay, 3.0));
            let before = targets[0];
            for (i, target) in targets.iter().enumerate() {
                assert!(
                    *target < before.max(Tier::Mid.cold_start_delay(mode)) + 0.020,
                    "{mode:?}: {before} → {target} at {i}"
                );
            }
        }
    }

    /// A network slow from an avatar's first pair underruns its cold start on every pair: the
    /// second underrun takes both in and raises the delay to cover them.
    #[test]
    fn a_network_slow_from_the_first_pair_raises_the_delay_on_the_second() {
        let mut stream = Stream::new(23);
        let mut delay = DelayController::new(DelayMode::Smooth, Tier::Mid, None);
        stream.run_late(&mut delay, 0.1, 0.2);
        let mut worst: f64 = 0.0;
        for pair in 1..=2 {
            stream.s += 0.1;
            let sample = delta(stream.s, stream.s + THETA + transit(&mut stream.rng) + 0.2);
            worst = worst.max(sample.received_secs - THETA - (stream.s - 0.1));
            delay.observe(&sample, THETA, FRAME);
            if pair == 2 {
                assert!(
                    delay.target_delay() >= worst,
                    "delay {} after the second pair, needs {worst}",
                    delay.target_delay()
                );
            }
        }
    }

    /// An underrun short of a stall in the first second is the need's own tail or a slower
    /// network: it raises the young delay at once, as any need does.
    #[test]
    fn an_underrun_short_of_a_stall_raises_a_young_delay_at_once() {
        let mut stream = Stream::new(25);
        let mut delay = DelayController::new(DelayMode::Smooth, Tier::Mid, None);
        stream.run(&mut delay, 0.8);
        let need = delay.target_delay() + 0.06;
        stream.s += 0.1;
        let sample = delta(stream.s, stream.s - 0.1 + THETA + need);
        delay.observe(&sample, THETA, FRAME);
        assert!(
            delay.target_delay() >= need,
            "delay {} after a need of {need}",
            delay.target_delay()
        );
    }

    /// Two stalls within the first second: the second takes the first in with it, and the delay
    /// covers both.
    #[test]
    fn a_second_stall_in_the_first_second_raises_the_delay() {
        let mut stream = Stream::new(26);
        let mut delay = DelayController::new(DelayMode::Smooth, Tier::Mid, None);
        stream.run(&mut delay, 0.6);
        stall(&mut stream, &mut delay, 0.3);
        assert!(delay.target_delay() < 0.25, "{}", delay.target_delay());
        stream.run(&mut delay, 0.3);
        stall(&mut stream, &mut delay, 0.25);
        let first = 0.4;
        assert!(
            delay.target_delay() >= first + ATTACK_MARGIN_SECS - 0.002,
            "delay {} after the second stall, the first needs {first}",
            delay.target_delay()
        );
    }

    /// A stall held back and a second confirming it are both counted for the fast attack: the
    /// delay covers the first even once the histogram no longer does.
    #[test]
    fn a_confirmed_stall_counts_both_underruns_for_the_attack() {
        let prior = session_of(Tier::Mid, 0.15, 50).prior(Tier::Mid, THETA);
        let mut delay = DelayController::new(DelayMode::Smooth, Tier::Mid, prior);
        steady(&mut delay, 0.0, 3, 0.05);
        assert_eq!(
            delay.measure(0.5),
            [None, None],
            "the first stall is held back"
        );
        assert_eq!(delay.measure(0.4), [Some(0.5), Some(0.4)]);
        assert!(
            delay.attack >= 0.5 + ATTACK_MARGIN_SECS - 1e-9,
            "attack {} after the second stall",
            delay.attack
        );
    }

    /// A stall held back and never confirmed is taken in once one need no longer sets the
    /// quantile, and reaches the session then.
    #[test]
    fn a_held_stall_is_taken_in_once_the_histogram_is_no_longer_young() {
        let prior = session_of(Tier::Mid, 0.15, 50).prior(Tier::Mid, THETA);
        let mut delay = DelayController::new(DelayMode::Smooth, Tier::Mid, prior);
        assert_eq!(delay.measure(0.5), [None, None]);
        let released = (0..30).position(|_| delay.measure(0.15)[0] == Some(0.5));
        assert!(released.is_some(), "the held stall was never taken in");
        assert!(delay.held.is_none());
        assert!(
            delay.recent.iter().all(|&(_, late)| late == Late::No),
            "the released stall still counts as held or as an underrun"
        );
    }

    /// A need held back reaches the session only when the avatar's histogram takes it in: an
    /// avatar first heard just after another's early stall does not start at the stall's delay.
    #[test]
    fn an_early_stall_held_back_does_not_reach_a_newcomers_prior() {
        let mut stream = Stream::new(24);
        let mut session = SessionNeeds::default();
        let mut first = DelayController::new(DelayMode::Smooth, Tier::Mid, None);
        for _ in 0..8 {
            for need in first
                .observe(&stream.next(), THETA, FRAME)
                .into_iter()
                .flatten()
            {
                session.insert(Tier::Mid, need, THETA);
            }
        }
        let taken = stall(&mut stream, &mut first, 0.5);
        for need in taken.into_iter().flatten() {
            session.insert(Tier::Mid, need, THETA);
        }
        let prior = session.prior(Tier::Mid, THETA);
        let newcomer = DelayController::new(DelayMode::Smooth, Tier::Mid, prior);
        assert!(
            newcomer.target_delay() < 0.25,
            "the newcomer starts at {}",
            newcomer.target_delay()
        );
    }

    #[test]
    fn two_underruns_in_20_pairs_raise_the_delay_on_the_second() {
        // Late enough to underrun each mode, including the responsive extrapolation allowance;
        // the delta queued behind stays within it.
        for (mode, extra) in [(DelayMode::Smooth, 0.12), (DelayMode::Responsive, 0.18)] {
            let mut stream = Stream::new(7);
            let mut delay = DelayController::new(mode, Tier::Near, None);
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
            delay.observe(&late, THETA, FRAME);
            let covering = 0.1 + extra + ATTACK_MARGIN_SECS - mode.underrun_allowance();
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
        let mut delay = DelayController::new(DelayMode::Smooth, Tier::Near, None);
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
    fn a_server_restart_within_the_epoch_starts_new_pairs() {
        let mut stream = Stream::new(16);
        let mut delay = DelayController::new(DelayMode::Smooth, Tier::Near, None);
        stream.run(&mut delay, 90.0);
        let before = delay.target_delay();
        // The server restarts and counts from zero again; the floor reads the new offset.
        stream.theta += stream.s;
        stream.s = 0.0;
        // The route is 100 ms slower now: the delay has to follow it.
        let targets = stream.run_late(&mut delay, 10.0, 0.1);
        let after = *targets.last().unwrap();
        assert!(
            after > before + 0.08,
            "delay {after} after the restart, {before} before"
        );
    }

    #[test]
    fn the_tier_sets_the_cold_start_and_which_pairs_are_measured() {
        let mut delay = DelayController::new(DelayMode::Smooth, Tier::Near, None);
        assert_eq!(delay.target_delay(), 0.17);
        delay.set_tier(Tier::Mid);
        assert_eq!(delay.target_delay(), 0.22);
        delay.set_tier(Tier::Far);
        assert_eq!(delay.target_delay(), 0.42);

        // A far avatar's deltas 400 ms apart are its regular stream; for a near one they are
        // pauses, and the cold start stays.
        for (tier, measured) in [(Tier::Near, false), (Tier::Far, true)] {
            let mut delay = DelayController::new(DelayMode::Smooth, tier, None);
            for i in 1..=30 {
                let s = i as f64 * 0.4;
                delay.observe(&delta(s, s + THETA + 0.1), THETA, FRAME);
            }
            let target = delay.target_delay();
            assert_eq!(
                target != tier.cold_start_delay(DelayMode::Smooth),
                measured,
                "{tier:?}: {target}"
            );
        }
    }

    #[test]
    fn only_regular_deltas_are_measured() {
        let mut plain = DelayController::new(DelayMode::Smooth, Tier::Near, None);
        let mut mixed = DelayController::new(DelayMode::Smooth, Tier::Near, None);
        let mut stream = Stream::new(9);
        for i in 0..300 {
            let sample = stream.next();
            plain.observe(&sample, THETA, FRAME);
            mixed.observe(&sample, THETA, FRAME);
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
                        server_secs: sample.server_secs + 0.05,
                        received_secs: sample.received_secs + 0.6,
                        kind,
                        clock_epoch: 0,
                        pose: Pose::default(),
                    };
                    mixed.observe(&other, THETA, FRAME);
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
        assert!((dilation_rate(0.01) - 1.03).abs() < 1e-12);

        let mut rng = StdRng::seed_from_u64(11);
        let mut delay = DelayController::new(DelayMode::Smooth, Tier::Near, None);
        let mut theta = THETA;
        let mut now = 0.0;
        let (mut lowest, mut highest) = (f64::MAX, f64::MIN);
        delay.advance(now, theta, 0.0, &IN_MOTION);
        for frame in 0..20_000 {
            let dt = rng.gen_range(1.0 / 144.0..1.0 / 20.0);
            now += dt;
            if frame % 300 == 0 {
                // The floor steps, short of a hard reset.
                theta += rng.gen_range(-0.2..0.2);
            }
            let step = delay.advance(now, theta, dt, &IN_MOTION);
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

    /// A playhead within 30 ms of its goal plays at its sender's pace, rate 1, however long it
    /// stays there: the jitter of the delay and of the clock floor does not reach the tempo.
    #[test]
    fn a_playhead_within_30ms_of_its_goal_plays_at_rate_1() {
        for shift in [0.02, -0.02, 0.029, -0.029] {
            let mut delay = DelayController::new(DelayMode::Smooth, Tier::Near, None);
            let mut now = 100.0;
            delay.advance(now, THETA, FRAME, &IN_MOTION);
            let theta = THETA - shift;
            for frame in 0..120 {
                now += FRAME;
                let step = delay.advance(now, theta, FRAME, &IN_MOTION);
                assert!(!step.hard_reset, "shift {shift}, frame {frame}");
                assert_eq!(step.rate, 1.0, "shift {shift}, frame {frame}");
            }
        }
    }

    /// The rate is decided as the playhead passes a received point and held until it passes the
    /// next one: a segment plays at one pace, while the error it works off shrinks under it.
    #[test]
    fn the_rate_holds_from_one_point_to_the_next() {
        let path = InMotion { spacing: Some(0.1) };
        for shift in [0.06, -0.06] {
            let mut delay = DelayController::new(DelayMode::Smooth, Tier::Near, None);
            let mut now = 100.0;
            let mut previous = delay.advance(now, THETA, FRAME, &path);
            let mut start = previous.t_play;
            let theta = THETA - shift;
            let (mut changes, mut dilated) = (0, 0);
            for frame in 0..180 {
                now += FRAME;
                let step = delay.advance(now, theta, FRAME, &path);
                assert!(!step.hard_reset, "shift {shift}, frame {frame}");
                // This frame started at `previous.t_play`, the one before at `start`.
                if step.rate != previous.rate {
                    assert!(
                        path.has_point_in(start, previous.t_play),
                        "shift {shift}, frame {frame}: the rate went from {} to {} between \
                         two points",
                        previous.rate,
                        step.rate
                    );
                    changes += 1;
                }
                dilated += usize::from(step.rate != 1.0);
                start = previous.t_play;
                previous = step;
            }
            // From 60 ms to under 15 ms at 6 % or 10 % a segment: several segments, each at one
            // pace, then rate 1.
            assert!(changes >= 2, "shift {shift}: {changes} changes");
            assert!(dilated > 12, "shift {shift}: {dilated} frames dilated");
            assert_eq!(previous.rate, 1.0, "shift {shift}");
        }
    }

    /// The delay the playhead aims at falls at most 20 ms a second, however fast the target
    /// falls, and the playhead keeps within the band of its goal there; a rising target applies
    /// at once.
    #[test]
    fn the_delay_aimed_at_falls_at_most_20ms_a_second() {
        let mut delay = DelayController::new(DelayMode::Smooth, Tier::Near, None);
        let mut now = 100.0;
        delay.advance_to(now, THETA, FRAME, &IN_MOTION, 0.3, true);
        let mut previous = 0.3;
        for frame in 0..120 {
            now += FRAME;
            let step = delay.advance_to(now, THETA, FRAME, &IN_MOTION, 0.1, true);
            assert!(!step.hard_reset, "frame {frame}");
            let aimed = delay.aimed.unwrap();
            assert!(
                previous - aimed <= TARGET_FALL_PER_SEC * FRAME + 1e-12,
                "frame {frame}: the delay aimed at fell {} s",
                previous - aimed
            );
            let error = now - THETA - aimed - step.t_play;
            assert!(
                error.abs() < DILATION_BAND_SECS,
                "frame {frame}: error {error}"
            );
            previous = aimed;
        }
        assert!(
            previous > 0.25,
            "after 2 s the delay aimed at is {previous}"
        );
        delay.advance_to(now + FRAME, THETA, FRAME, &IN_MOTION, 0.4, true);
        assert_eq!(delay.aimed, Some(0.4));
    }

    /// A new avatar in a settled session starts within about 30 ms of its delay, and a goal
    /// that moves 40 ms, past the band, dilates the playhead into the dead zone within 0.7 s,
    /// either way, without stepping back and only toward the goal.
    #[test]
    fn the_playhead_dilates_to_a_new_goal_within_0_7s() {
        for shift in [0.04, -0.04] {
            let mut delay = DelayController::new(DelayMode::Smooth, Tier::Near, None);
            let dt = 1.0 / 60.0;
            let mut now = 100.0;
            delay.advance(now, THETA, dt, &IN_MOTION);
            let mut previous = f64::MIN;
            // The goal moves 40 ms later (earlier), as a delay 40 ms shorter (longer) moves it.
            let theta = THETA - shift;
            for frame in 0..42 {
                now += dt;
                let step = delay.advance(now, theta, dt, &IN_MOTION);
                assert!(
                    step.t_play > previous,
                    "shift {shift}, frame {frame}: the playhead went back"
                );
                assert!(
                    (step.rate - 1.0) * shift >= 0.0,
                    "shift {shift}, frame {frame}: rate {}",
                    step.rate
                );
                previous = step.t_play;
            }
            let error = now - theta - delay.target_delay() - previous;
            assert!(
                error.abs() < DILATION_DEAD_ZONE_SECS,
                "shift {shift}: error {error} after 0.7 s"
            );
        }
    }

    #[test]
    fn a_frame_longer_than_the_gain_stops_the_playhead_at_its_goal() {
        // A 2 s frame at a 40 ms error: the bounded rate alone would carry it 120 ms or more,
        // past the goal.
        for shift in [0.04, -0.04] {
            let mut delay = DelayController::new(DelayMode::Smooth, Tier::Near, None);
            delay.advance(100.0, THETA, FRAME, &IN_MOTION);
            let theta = THETA - shift;
            let step = delay.advance(102.0, theta, 2.0, &IN_MOTION);
            let goal = 102.0 - theta - delay.target_delay();
            assert!(!step.hard_reset, "shift {shift}");
            assert!(
                (step.t_play - goal).abs() < 1e-9,
                "shift {shift}: playhead {} past its goal {goal}",
                step.t_play
            );
            assert!(
                (step.rate - (1.0 + shift / 2.0)).abs() < 1e-9,
                "shift {shift}: rate {}",
                step.rate
            );
        }
    }

    /// A playhead more than 250 ms behind its goal catches up at 1.7, and jumps to the goal only
    /// from more than 700 ms behind; any other error dilates, and one ahead of the goal slows the
    /// playhead down however far it is.
    #[test]
    fn a_playhead_error_past_250ms_catches_up_past_700ms_resets_and_below_dilates() {
        let dt = 1.0 / 60.0;
        for (shift, reset, rate) in [
            (0.24, false, RATE_MAX),
            (0.26, false, RATE_CATCH_UP),
            (0.69, false, RATE_CATCH_UP),
            (0.71, true, 1.0),
            (-0.24, false, RATE_MIN),
            (-0.26, false, RATE_MIN),
            (-2.0, false, RATE_MIN),
        ] {
            let mut delay = DelayController::new(DelayMode::Smooth, Tier::Near, None);
            assert!(
                delay.advance(100.0, THETA, dt, &IN_MOTION).hard_reset,
                "the first frame starts at the goal"
            );
            // The goal moves by `shift` on top of the frame.
            let theta = THETA - shift;
            let step = delay.advance(100.0 + dt, theta, dt, &IN_MOTION);
            assert_eq!(step.hard_reset, reset, "shift {shift}");
            if reset {
                let goal = 100.0 + dt - theta - delay.target_delay();
                assert_eq!(step.t_play, goal, "shift {shift}");
            }
            assert_eq!(step.rate, rate, "shift {shift}");
        }
    }

    /// A playhead 400 ms behind its goal in motion, as when the goal moves on after a burst of
    /// late states, runs along the path at 1.7 until it reaches the goal, in 0.4 / 0.7 s, without
    /// a jump; then it plays at rate 1.
    #[test]
    fn a_playhead_far_behind_in_motion_runs_to_its_goal_at_1_7() {
        let dt = 1.0 / 60.0;
        let mut delay = DelayController::new(DelayMode::Smooth, Tier::Near, None);
        delay.advance(100.0, THETA, dt, &IN_MOTION);
        let theta = THETA - 0.4;
        let mut now = 100.0;
        let mut previous = f64::MIN;
        let mut frames = 0u32;
        loop {
            now += dt;
            frames += 1;
            let step = delay.advance(now, theta, dt, &IN_MOTION);
            assert!(!step.hard_reset, "frame {frames}: the playhead jumped");
            assert!(
                step.t_play > previous,
                "frame {frames}: the playhead went back"
            );
            previous = step.t_play;
            let goal = now - theta - delay.target_delay();
            if (step.t_play - goal).abs() < 1e-9 {
                break;
            }
            assert_eq!(step.rate, RATE_CATCH_UP, "frame {frames}");
            assert!(frames < 120, "the playhead did not reach its goal");
        }
        let secs = f64::from(frames) * dt;
        let expected = 0.4 / (RATE_CATCH_UP - 1.0);
        assert!(
            (secs - expected).abs() < 2.0 * dt,
            "{secs} s, not {expected} s"
        );
        let step = delay.advance(now + dt, theta, dt, &IN_MOTION);
        assert_eq!(step.rate, 1.0);
        assert!(!step.hard_reset);
    }

    /// On a new clock the goal may be anywhere: past 250 ms the playhead jumps to it once,
    /// back too; a clock that runs on where the old one did keeps dilating.
    #[test]
    fn a_new_clock_jumps_the_playhead_back_once() {
        let dt = 1.0 / 60.0;
        for (shift, reset) in [(-0.24, false), (-0.26, true), (-100.0, true), (0.26, true)] {
            let mut delay = DelayController::new(DelayMode::Smooth, Tier::Near, None);
            delay.advance(100.0, THETA, dt, &IN_MOTION);
            delay.restart();
            let theta = THETA - shift;
            let step = delay.advance(100.0 + dt, theta, dt, &IN_MOTION);
            assert_eq!(step.hard_reset, reset, "shift {shift}");
            // The frame after plays by the usual rule: no jump back.
            let step = delay.advance(100.0 + 2.0 * dt, theta + 1.0, dt, &IN_MOTION);
            assert!(!step.hard_reset, "shift {shift}: jumped back a second time");
        }
    }

    #[test]
    fn the_cold_start_of_the_responsive_mode_starts_below_its_delay() {
        for (tier, cold) in [(Tier::Near, 0.15), (Tier::Mid, 0.15), (Tier::Far, 0.33)] {
            let delay = DelayController::new(DelayMode::Responsive, tier, None);
            assert_eq!(delay.target_delay(), cold, "{tier:?}");
        }
        for (tier, cold) in [(Tier::Near, 0.17), (Tier::Mid, 0.22), (Tier::Far, 0.42)] {
            let delay = DelayController::new(DelayMode::Smooth, tier, None);
            assert_eq!(delay.target_delay(), cold, "{tier:?}");
        }
    }

    /// Without a prior the cold start is a floor for the first pairs: a slow network raises
    /// the delay from the first pair, a fast one lowers it from the fourth.
    #[test]
    fn the_cold_start_holds_as_a_floor_for_four_pairs() {
        let cold = Tier::Mid.cold_start_delay(DelayMode::Responsive);
        let mut fast = DelayController::new(DelayMode::Responsive, Tier::Mid, None);
        let mut slow = DelayController::new(DelayMode::Responsive, Tier::Mid, None);
        // The first delta only anchors the first pair.
        steady(&mut fast, 0.0, 1, 0.0);
        steady(&mut slow, 0.0, 1, 0.15);
        for pair in 1..=6 {
            let s = 0.1 * pair as f64;
            steady(&mut fast, s, 1, 0.0);
            steady(&mut slow, s, 1, 0.15);
            assert!(
                slow.target_delay() > 0.24,
                "pair {pair}: slow {}",
                slow.target_delay()
            );
            if pair < COLD_START_PAIRS {
                assert_eq!(fast.target_delay(), cold, "pair {pair}");
            } else {
                assert!(
                    (fast.target_delay() - 0.1).abs() < 0.01,
                    "pair {pair}: fast {}",
                    fast.target_delay()
                );
            }
        }
    }

    /// A new avatar in a settled session plays its first frame within 30 ms of its delay, on a
    /// network slower than either cold start: up to 120 ms of queueing past the tier-0 transit.
    #[test]
    fn a_new_avatar_starts_within_30ms_of_its_delay() {
        const QUEUEING: f64 = 0.12;
        for mode in [DelayMode::Responsive, DelayMode::Smooth] {
            let mut rng = StdRng::seed_from_u64(21);
            let mut stream = Stream::new(20);
            let mut session = SessionNeeds::default();
            let mut settled = DelayController::new(mode, Tier::Mid, None);
            for _ in 0..100 {
                let sample = stream.next_late(rng.gen_range(0.0..QUEUEING));
                for need in settled.observe(&sample, THETA, FRAME).into_iter().flatten() {
                    session.insert(Tier::Mid, need, THETA);
                }
            }
            let mut needs: Vec<f64> = (0..200_000)
                .map(|_| 0.1 + transit(&mut rng) + rng.gen_range(0.0..QUEUEING))
                .collect();
            needs.sort_by(f64::total_cmp);
            let delay = needs[(mode.quantile() * needs.len() as f64) as usize] + mode.margin();

            let prior = session.prior(Tier::Mid, THETA);
            let first = DelayController::new(mode, Tier::Mid, prior).target_delay();
            assert!(
                (first - delay).abs() <= 0.030,
                "{mode:?}: the newcomer starts at {first}, its delay is {delay}"
            );
            let cold = Tier::Mid.cold_start_delay(mode);
            assert!(
                (cold - delay).abs() > 0.030,
                "{mode:?}: the cold start {cold} is as close to {delay}"
            );
        }
    }

    /// The prior weighs as four of the avatar's own pairs, whatever their number: after `n`
    /// pairs it holds `4 / (n + 4)` of the histogram.
    #[test]
    fn the_prior_weighs_as_four_pairs_of_the_avatars_own() {
        let prior = session_of(Tier::Mid, 0.3, 100).prior(Tier::Mid, THETA);
        let mut delay = DelayController::new(DelayMode::Responsive, Tier::Mid, prior);
        assert!((delay.target_delay() - 0.3).abs() < 0.005);
        steady(&mut delay, 0.0, 1, 0.0);
        // The 60th percentile leaves the prior once the own pairs hold 60 % of the weight: 5/9
        // after the fifth, 7/11 after the seventh.
        for pair in 1..=8 {
            steady(&mut delay, 0.1 * pair as f64, 1, 0.0);
            let target = delay.target_delay();
            if pair <= 5 {
                assert!(target > 0.28, "pair {pair}: {target}");
            } else if pair >= 7 {
                assert!(target < 0.12, "pair {pair}: {target}");
            }
        }
    }

    /// The floor of a fresh session settles down over its first pairs; the needs measured
    /// against it before read short by as much. A new avatar's prior counts them from the floor
    /// it plays on.
    #[test]
    fn the_sessions_needs_follow_the_floor() {
        let mut session = SessionNeeds::default();
        // Every delta lands 150 ms after the settled floor; the floor starts 80 ms high and
        // settles over the first 15 pairs.
        for k in 0..20 {
            let theta = THETA + 0.08 * (1.0 - k as f64 / 15.0).max(0.0);
            session.insert(Tier::Mid, THETA + 0.15 - theta, theta);
        }
        let prior = session.prior(Tier::Mid, THETA);
        let delay = DelayController::new(DelayMode::Responsive, Tier::Mid, prior);
        assert!(
            (delay.target_delay() - 0.15).abs() < 0.007,
            "the prior's delay {}",
            delay.target_delay()
        );
    }

    /// A prior counts its needs from the floor the new avatar plays on: one 30 ms lower than
    /// the session's reads every need 30 ms longer, and one 30 ms higher 30 ms shorter.
    #[test]
    fn a_prior_counts_its_needs_from_the_floor_the_avatar_plays_on() {
        let session = session_of(Tier::Mid, 0.2, 50);
        for shift in [-0.03, 0.0, 0.03] {
            let prior = session.prior(Tier::Mid, THETA + shift);
            let delay = DelayController::new(DelayMode::Responsive, Tier::Mid, prior);
            let expected = 0.2 - shift;
            assert!(
                (delay.target_delay() - expected).abs() < 0.005,
                "floor {shift}: {}, expected {expected}",
                delay.target_delay()
            );
        }
    }

    #[test]
    fn a_session_lends_a_prior_once_it_measured_a_cold_starts_worth_of_pairs() {
        let short = COLD_START_PAIRS as usize - 1;
        let session = session_of(Tier::Mid, 0.2, short);
        assert!(session.prior(Tier::Mid, THETA).is_none());
        let session = session_of(Tier::Mid, 0.2, short + 1);
        assert!(session.prior(Tier::Mid, THETA).is_some());
        assert!(
            session.prior(Tier::Near, THETA).is_some(),
            "the near tier plays as the middle one"
        );
        assert!(
            session.prior(Tier::Far, THETA).is_none(),
            "the far tier has its own"
        );
    }

    /// Deltas at the cadence of `tier` from `s0` to `s1`, paired with their receive times: one
    /// every 100 ms on a 100 ms tick, or every 200 ms on a 200 ms tick for the far tier, each
    /// after the wait for its tick, 10 ms of network jitter and the receiver's frame.
    fn cadenced(rng: &mut StdRng, tier: Tier, s0: f64, s1: f64) -> Vec<Sample> {
        let interval = if tier == Tier::Far { 0.2 } else { 0.1 };
        let mut samples = Vec::new();
        let mut s = s0;
        while s < s1 {
            let transit = rng.gen_range(0.0..interval)
                + gaussian(rng, 0.010).abs()
                + rng.gen_range(0.0..FRAME);
            samples.push(delta(s, s + THETA + transit));
            s += interval;
        }
        samples
    }

    /// An avatar that moves to another cadence while it walks keeps its own needs as a prior:
    /// the delay does not step at the change, and moves to the new cadence's while the playhead
    /// dilates toward it, without a jump. A delay that falls, which the playhead works off
    /// speeding up, moves by under 50 ms a frame; one that rises does so by the fast attack on
    /// the new cadence's underruns, as on a network that got worse.
    #[test]
    fn a_cadence_change_in_motion_moves_the_delay_without_a_step() {
        for mode in [DelayMode::Responsive, DelayMode::Smooth] {
            for (from, to) in [(Tier::Far, Tier::Mid), (Tier::Mid, Tier::Far)] {
                let mut rng = StdRng::seed_from_u64(31);
                let mut samples = cadenced(&mut rng, from, 0.0, 20.0);
                samples.extend(cadenced(&mut rng, to, 20.0, 40.0));
                samples.sort_by(|a, b| a.received_secs.total_cmp(&b.received_secs));
                let mut settled = DelayController::new(mode, to, None);
                for sample in cadenced(&mut rng, to, 0.0, 20.0) {
                    settled.observe(&sample, THETA, FRAME);
                }
                let mut delay = DelayController::new(mode, from, None);
                let (mut next, mut now) = (0, THETA);
                let mut changed = false;
                let mut previous = None;
                let mut largest: f64 = 0.0;
                while now < THETA + 40.0 {
                    now += FRAME;
                    while samples.get(next).is_some_and(|s| s.received_secs <= now) {
                        if !changed && samples[next].server_secs >= 20.0 {
                            changed = true;
                            let before = delay.target_delay();
                            delay.set_tier(to);
                            let step = (delay.target_delay() - before).abs();
                            assert!(step < 0.005, "{mode:?} {from:?} → {to:?}: stepped {step}");
                        }
                        delay.observe(&samples[next], THETA, FRAME);
                        next += 1;
                    }
                    let step = delay.advance(now, THETA, FRAME, &IN_MOTION);
                    let target = delay.target_delay();
                    if let Some(previous) = previous.replace(target) {
                        assert!(
                            !step.hard_reset,
                            "{mode:?} {from:?} → {to:?}: the playhead jumped at {now}"
                        );
                        if changed {
                            largest = largest.max(previous - target);
                        }
                    }
                }
                assert!(
                    largest <= 0.050,
                    "{mode:?} {from:?} → {to:?}: the delay fell by {largest} in a frame"
                );
                let (end, expected) = (delay.target_delay(), settled.target_delay());
                assert!(
                    (end - expected).abs() < 0.030,
                    "{mode:?} {from:?} → {to:?}: {end} after the change, {expected} on {to:?}"
                );
            }
        }
    }

    /// A path at rest or in motion throughout that records the span it was asked about.
    struct Asked {
        resting: bool,
        asked: std::cell::Cell<Option<(f64, f64)>>,
    }

    impl PlayedPath for Asked {
        fn holds_still(&self, a: f64, b: f64) -> bool {
            self.asked.set(Some((a, b)));
            self.resting
        }

        fn has_point_in(&self, _: f64, _: f64) -> bool {
            true
        }
    }

    /// Where the path is at rest the playhead jumps to its goal at any error past the 15 ms dead
    /// zone, asked about the span it would jump; in motion the same error plays on.
    #[test]
    fn at_rest_the_playhead_jumps_to_its_goal() {
        let dt = 1.0 / 60.0;
        for (shift, resting, reset) in [
            (0.03, true, true),
            (-0.03, true, true),
            (0.01, true, false),
            (0.03, false, false),
        ] {
            let mut delay = DelayController::new(DelayMode::Smooth, Tier::Near, None);
            let first = delay.advance(100.0, THETA, dt, &IN_MOTION).t_play;
            let theta = THETA - shift;
            let goal = 100.0 + dt - theta - delay.target_delay();
            let path = Asked {
                resting,
                asked: std::cell::Cell::new(None),
            };
            let step = delay.advance(100.0 + dt, theta, dt, &path);
            assert_eq!(step.hard_reset, reset, "shift {shift}, at rest {resting}");
            if reset {
                assert_eq!(step.t_play, goal, "shift {shift}");
                assert_eq!(path.asked.get(), Some((first + dt, goal)));
            }
        }
    }

    /// At rest the delay aimed at drops to the target at once: the playhead jumps to the
    /// target's goal, which draws the same pose, rather than following a falling delay slowly.
    #[test]
    fn at_rest_the_playhead_jumps_to_the_targets_goal() {
        let mut delay = DelayController::new(DelayMode::Smooth, Tier::Near, None);
        delay.advance_to(100.0, THETA, FRAME, &IN_MOTION, 0.3, true);
        let path = Asked {
            resting: true,
            asked: std::cell::Cell::new(None),
        };
        let now = 100.0 + FRAME;
        let step = delay.advance_to(now, THETA, FRAME, &path, 0.2, true);
        assert!(step.hard_reset);
        assert_eq!(step.t_play, now - THETA - 0.2);
        assert_eq!(delay.aimed, Some(0.2));
    }
}
