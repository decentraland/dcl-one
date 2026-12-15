//! Paired comparison of posed and timestamp-only animation changes.

use super::{
    current::CurrentReceiver,
    metrics::{measure_clip_onsets, quantile, ClipOnset, ClipOnsets},
    rig::{run_animation_experiment, Frames, SOURCE_WALLET},
    source::Scenario,
    Net,
};
use crate::self_replica::{
    loopback::DeltaBytes,
    server::{AnimationEncoding, SweepTier},
};

#[derive(Default)]
struct Trial {
    onsets: Vec<ClipOnset>,
    missed: usize,
    extra: usize,
    delta_bytes: Vec<DeltaBytes>,
}

impl Trial {
    fn from_run(onsets: ClipOnsets, delta_bytes: Vec<DeltaBytes>) -> Self {
        Self {
            onsets: onsets.samples,
            missed: onsets.missed,
            extra: onsets.extra,
            delta_bytes,
        }
    }

    fn merge(&mut self, other: Self) {
        self.missed += other.missed;
        self.extra += other.extra;
        self.onsets.extend(other.onsets);
        self.delta_bytes.extend(other.delta_bytes);
    }

    fn report(&self, sweep_ms: u32, network: &str, arm: &str, paired: usize) {
        let tail = |measure: fn(&ClipOnset) -> f32, q| {
            quantile(&mut self.onsets.iter().map(measure).collect::<Vec<_>>(), q)
        };
        let wire = |filter: fn(&DeltaBytes) -> bool| {
            let mut bytes: Vec<_> = self
                .delta_bytes
                .iter()
                .filter(|delta| filter(delta))
                .map(|delta| delta.bytes as f32)
                .collect();
            let count = bytes.len();
            let mean = bytes.iter().sum::<f32>() / count as f32;
            (count, mean, quantile(&mut bytes, 0.95))
        };
        let (deltas, mean_bytes, p95_bytes) = wire(|_| true);
        let (anim_deltas, mean_anim_bytes, p95_anim_bytes) = wire(|delta| delta.carries_animation);
        println!(
            "{sweep_ms},{network},{arm},{},{},{},{:.2},{:.2},{:.2},{:.2},{:.2},{:.2},{:.2},{deltas},{mean_bytes:.2},{p95_bytes:.0},{anim_deltas},{mean_anim_bytes:.2},{p95_anim_bytes:.0},{paired}",
            self.onsets.len(),
            self.missed,
            self.extra,
            tail(|onset| onset.position_cm, 0.95),
            tail(|onset| onset.yaw_deg, 0.95),
            tail(|onset| onset.position_at_clip_cm, 0.95),
            tail(|onset| onset.yaw_at_clip_deg, 0.95),
            tail(|onset| onset.timing_ms, 0.50),
            tail(|onset| onset.timing_ms.abs(), 0.95),
            tail(|onset| onset.timing_ms.abs(), 1.0),
        );
    }
}

#[derive(Default)]
struct Comparison {
    posed: Trial,
    timestamp: Trial,
    timing_shift_ms: Vec<f32>,
}

impl Comparison {
    fn pair(&mut self, scenario: &Scenario, net: &Net, seed: u64, tier: SweepTier) {
        let run = |encoding| {
            let mut receiver = CurrentReceiver::new(SOURCE_WALLET)
                .with_pulse_clips()
                .measure_scene_clips();
            if encoding == AnimationEncoding::TimestampOnly {
                receiver.queue_changes_without_poses();
            }
            let (recording, bytes) = run_animation_experiment(
                scenario,
                net,
                Frames::at(60.0),
                seed,
                &mut receiver,
                tier,
                encoding,
            );
            assert!(!recording.observer.is_empty(), "observer never joined");
            Trial::from_run(measure_clip_onsets(&recording), bytes)
        };
        let posed = run(AnimationEncoding::Posed);
        let timestamp = run(AnimationEncoding::TimestampOnly);
        self.timing_shift_ms
            .extend(posed.onsets.iter().filter_map(|a| {
                let b = timestamp
                    .onsets
                    .iter()
                    .find(|b| a.source_change == b.source_change)?;
                Some((b.timing_ms - a.timing_ms).abs())
            }));
        self.posed.merge(posed);
        self.timestamp.merge(timestamp);
    }

    fn report(&self, sweep_ms: u32, network: &str) {
        let paired = self.timing_shift_ms.len();
        self.posed.report(sweep_ms, network, "posed", paired);
        self.timestamp
            .report(sweep_ms, network, "timestamp_only", paired);
    }
}

#[test]
#[ignore = "paired replication benchmark; run with --ignored --nocapture"]
fn pulse_animation_timing_ab() {
    let scenarios = [
        Scenario::jog_start_stop(true),
        Scenario::jump_running(true),
        Scenario::double_jump(),
        Scenario::glide(),
        Scenario::turn_into_jump(),
    ]
    .map(Scenario::over_pulse);
    let networks = [
        ("N0", Net::N0),
        ("N1", Net::N1),
        ("N2", Net::N2),
        ("N3", Net::N3),
    ];

    println!(
        "sweep_ms,network,arm,matched,missed,extra,path_pos_p95_cm,path_yaw_p95_deg,onset_pos_p95_cm,onset_yaw_p95_deg,timing_median_ms,timing_abs_p95_ms,timing_abs_max_ms,deltas,mean_unbatched_delta_bytes,p95_unbatched_delta_bytes,anim_deltas,mean_anim_bytes,p95_anim_bytes,paired"
    );
    for tier in [SweepTier::Near, SweepTier::Mid, SweepTier::Far] {
        let sweep_ms = (tier.interval_secs() * 1000.0).round() as u32;
        let mut total = Comparison::default();
        for (network, net) in &networks {
            let mut cell = Comparison::default();
            for scenario in &scenarios {
                for seed in 1..=5 {
                    cell.pair(scenario, net, seed, tier);
                }
            }
            cell.report(sweep_ms, network);
            total.posed.merge(cell.posed);
            total.timestamp.merge(cell.timestamp);
            total.timing_shift_ms.extend(cell.timing_shift_ms);
        }
        assert!(!total.timing_shift_ms.is_empty());
        let bytes = |trial: &Trial| {
            trial
                .delta_bytes
                .iter()
                .map(|delta| delta.bytes)
                .sum::<usize>()
        };
        assert!(
            bytes(&total.timestamp) < bytes(&total.posed),
            "no byte savings at {sweep_ms} ms"
        );
        total.report(sweep_ms, "all");
        println!(
            "paired_timing_shift,{sweep_ms},{},{:.2},{:.2}",
            total.timing_shift_ms.len(),
            quantile(&mut total.timing_shift_ms, 0.95),
            quantile(&mut total.timing_shift_ms, 1.0),
        );
    }
}
