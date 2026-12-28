//! The one decision that a performance issue happened, read from the performance sample: one
//! sampled frame of a second or more (a freeze), or a completed sample
//! ([`PerformanceSnapshot`], 15 s of sampled time) whose mean frame rate is under 15 FPS. Each
//! issue is sent as a [`PerformanceIssueDetected`] event, which the HUD's stream offers the player
//! to report. A freeze simulated by `/simulate_freeze` is sent the same way but logged at info
//! level, outside `perf`: it is not a measurement.
//!
//! - Only frames the sample counts ([`PerformancePopulatingSample::frame_sampled`]) are read: the
//!   loading screen, a window without focus, a hidden web tab, a suspend and the first frame after
//!   any of them never read as an issue.
//! - The warn line under the target `perf` carries the frame-time breakdown, at most one per
//!   sample, whatever the offer did.
//! - One offer per episode: after an issue the detector offers nothing until a sample completes at
//!   15 FPS or more.
//! - A low frame rate is offered only once Auto Graphics is not working
//!   ([`AutoGraphicsWorking`]: off, stopped or finished), since it may yet fix it. A slow sample
//!   held back for it leaves the episode open, so the next slow sample after it finishes is
//!   offered. The wait ends at the [`AUTO_GRAPHICS_WAIT_SAMPLES`]th slow sample of the episode,
//!   offered whatever Auto Graphics is doing: frames over its stall limit discard its readings,
//!   so under 4 FPS it may never finish. Freezes are not held: lowering graphics does not fix them.
//! - A frame decides in order: a healthy completed sample re-arms, then a freeze, then a slow
//!   sample. A long frame that completes a sample is read as the freeze it is, not as the low
//!   mean frame rate it causes.

use bevy::prelude::*;
use bevy_console::ConsoleCommand;
use common::{
    perf::{AutoGraphicsWorking, FrameTimeBreakdown, PerformanceSnapshot},
    rpc::RpcStreamSender,
};
use system_bridge::{PerformanceIssue, SystemApi};

use super::{frame_inputs::FrameInputs, populating_sample::PerformancePopulatingSample};

const PERFORMANCE_ISSUE_LOG_TARGET: &str = "perf";
const FREEZE_FRAME_SECONDS: f64 = 1.0;
const LOW_FRAME_RATE_FPS: f32 = 15.0;
/// The slow sample of an episode that is offered even while Auto Graphics is working: 150 s of
/// sampled time, long enough for a new Auto Graphics run to descend its whole ladder (a 30 s
/// warm-up, a 30 s reading, then 7 rungs of a 1 s settle and a 10 s reading: 137 s).
const AUTO_GRAPHICS_WAIT_SAMPLES: u32 = 10;
/// The frame `/simulate_freeze` feeds in place of the next sampled frame.
const SIMULATED_FREEZE_SECONDS: f32 = 2.5;

/// An issue the detector decided on this frame.
#[derive(Event, Clone, Copy, Debug)]
pub(crate) struct PerformanceIssueDetected(pub PerformanceIssue);

/// The episode latch and the sample's log mark. Written by [`detect_performance_issue_system`]
/// and `/simulate_freeze` only.
#[derive(Resource, Debug, Default)]
pub(crate) struct PerformanceIssueDetector {
    /// An issue was offered and no sample at 15 FPS or more has completed since.
    latched: bool,
    /// Slow samples of this episode held back while Auto Graphics was working; 0 once an issue is
    /// offered or a sample at 15 FPS or more completes.
    held_samples: u32,
    /// The sample under way already has its `perf` warn line.
    logged_this_sample: bool,
    simulated_freeze_pending: bool,
    last_issue: Option<PerformanceIssue>,
}

/// What a completed sample says about the frame rate: its mean, its length and its p99 frame time.
#[derive(Clone, Copy, Debug, PartialEq)]
struct CompletedSample {
    mean_fps: f32,
    duration_seconds: f64,
    p99_ms: f32,
}

impl From<&PerformanceSnapshot> for CompletedSample {
    fn from(snapshot: &PerformanceSnapshot) -> Self {
        Self {
            mean_fps: snapshot.cpu_frame_times.mean_fps(),
            duration_seconds: snapshot.snapshot_duration_seconds,
            p99_ms: snapshot.cpu_frame_times.p99_ms,
        }
    }
}

/// A `perf` warn line, or the info line of a simulated freeze.
#[derive(Clone, Copy, Debug, PartialEq)]
enum IssueLog {
    Freeze { seconds: f32 },
    LowFrameRate(CompletedSample),
    SimulatedFreeze,
}

/// What one frame decided: the issue to offer and the line to log, each optional.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct FrameVerdict {
    offer: Option<PerformanceIssue>,
    log: Option<IssueLog>,
}

impl PerformanceIssueDetector {
    /// Advances by one frame: `completed_sample` is the sample this frame completed, if any, and
    /// `auto_graphics_working` whether Auto Graphics may still lower graphics. A simulated freeze
    /// is always offered, whatever the latch, and leaves the latch as it is.
    fn advance(
        &mut self,
        frame_sampled: bool,
        frame_delta_seconds: f64,
        completed_sample: Option<CompletedSample>,
        auto_graphics_working: bool,
    ) -> FrameVerdict {
        if !frame_sampled {
            return FrameVerdict::default();
        }
        if std::mem::take(&mut self.simulated_freeze_pending) {
            let issue = PerformanceIssue::Freeze {
                seconds: SIMULATED_FREEZE_SECONDS,
            };
            self.last_issue = Some(issue);
            return FrameVerdict {
                offer: Some(issue),
                log: Some(IssueLog::SimulatedFreeze),
            };
        }
        let mut verdict = FrameVerdict::default();
        // the frame that completes a sample belongs to it: a healthy one re-arms before the frame
        // is read
        if completed_sample.is_some_and(|sample| sample.mean_fps >= LOW_FRAME_RATE_FPS) {
            self.latched = false;
            self.held_samples = 0;
        }
        // a long frame drags its sample's mean down: it is the freeze, not a low frame rate
        if frame_delta_seconds >= FREEZE_FRAME_SECONDS {
            let seconds = frame_delta_seconds as f32;
            verdict.offer = self.offer_once(PerformanceIssue::Freeze { seconds });
            verdict.log = self.log_once(IssueLog::Freeze { seconds });
        }
        if let Some(sample) = completed_sample.filter(|sample| sample.mean_fps < LOW_FRAME_RATE_FPS)
        {
            verdict.log = verdict
                .log
                .or_else(|| self.log_once(IssueLog::LowFrameRate(sample)));
            if verdict.offer.is_none() && !self.latched {
                if auto_graphics_working && self.held_samples + 1 < AUTO_GRAPHICS_WAIT_SAMPLES {
                    // Auto Graphics may yet fix it: the episode stays open
                    self.held_samples += 1;
                } else {
                    verdict.offer = self.offer_once(PerformanceIssue::LowFrameRate {
                        fps: sample.mean_fps,
                    });
                }
            }
        }
        if completed_sample.is_some() {
            self.logged_this_sample = false;
        }
        verdict
    }

    /// The measured issue, unless the episode already offered one.
    fn offer_once(&mut self, issue: PerformanceIssue) -> Option<PerformanceIssue> {
        if std::mem::replace(&mut self.latched, true) {
            return None;
        }
        self.held_samples = 0;
        self.last_issue = Some(issue);
        Some(issue)
    }

    /// The line, unless the sample already has one.
    fn log_once(&mut self, log: IssueLog) -> Option<IssueLog> {
        (!std::mem::replace(&mut self.logged_this_sample, true)).then_some(log)
    }

    /// The state for the Performance debug section: the latch (or the slow samples held back for
    /// Auto Graphics), a pending simulated freeze and the last issue offered.
    pub(crate) fn debug_summary(&self) -> String {
        let last = match self.last_issue {
            None => "none".to_owned(),
            Some(PerformanceIssue::Freeze { seconds }) => format!("freeze {seconds:.1} s"),
            Some(PerformanceIssue::LowFrameRate { fps }) => format!("low frame rate {fps:.1} FPS"),
        };
        let episode = if self.latched {
            "latched".to_owned()
        } else if self.held_samples > 0 {
            format!(
                "held {}/{AUTO_GRAPHICS_WAIT_SAMPLES} for Auto Graphics",
                self.held_samples
            )
        } else {
            "armed".to_owned()
        };
        format!(
            "{episode}{} / {last}",
            if self.simulated_freeze_pending {
                ", simulated freeze pending"
            } else {
                ""
            },
        )
    }
}

/// Advances the detector with the frame and the sample it completed; sends each offered issue and
/// writes each log line, a simulated freeze's at info level outside the target `perf`. Runs after
/// the sample advanced, in its chain.
pub(crate) fn detect_performance_issue_system(
    sample: Res<PerformancePopulatingSample>,
    inputs: Res<FrameInputs>,
    breakdown: Res<FrameTimeBreakdown>,
    auto_graphics: Res<AutoGraphicsWorking>,
    mut snapshots: EventReader<PerformanceSnapshot>,
    mut detector: ResMut<PerformanceIssueDetector>,
    mut issues: EventWriter<PerformanceIssueDetected>,
) {
    let completed_sample = snapshots.read().last().map(CompletedSample::from);
    let verdict = detector.advance(
        sample.frame_sampled(),
        inputs.frame_delta_seconds,
        completed_sample,
        auto_graphics.0,
    );
    if let Some(issue) = verdict.offer {
        issues.write(PerformanceIssueDetected(issue));
    }
    match verdict.log {
        None => {}
        // not a measurement: kept out of the `perf` warnings a run is judged by
        Some(IssueLog::SimulatedFreeze) => {
            info!(
                "a simulated {SIMULATED_FREEZE_SECONDS:.1} s freeze was sent for the report offer"
            )
        }
        Some(IssueLog::Freeze { seconds }) => warn!(
            target: PERFORMANCE_ISSUE_LOG_TARGET,
            "a frame took {:.0} ms; {}",
            seconds * 1000.0,
            describe_frame_time_breakdown(&breakdown),
        ),
        Some(IssueLog::LowFrameRate(sample)) => warn!(
            target: PERFORMANCE_ISSUE_LOG_TARGET,
            "mean frame rate {:.1} FPS over {:.0} s of sampled time (p99 {:.0} ms); {}",
            sample.mean_fps,
            sample.duration_seconds,
            sample.p99_ms,
            describe_frame_time_breakdown(&breakdown),
        ),
    }
}

/// Sends each detected issue to every `GetPerformanceIssueStream` subscriber (the HUD's bridge
/// scene).
pub(crate) fn publish_performance_issue_system(
    mut requests: EventReader<SystemApi>,
    mut issues: EventReader<PerformanceIssueDetected>,
    mut senders: Local<Vec<RpcStreamSender<PerformanceIssue>>>,
) {
    senders.extend(requests.read().filter_map(|ev| match ev {
        SystemApi::GetPerformanceIssueStream(sender) => Some(sender.clone()),
        _ => None,
    }));
    senders.retain(|sender| !sender.is_closed());
    for PerformanceIssueDetected(issue) in issues.read() {
        for sender in senders.iter() {
            let _ = sender.send(*issue);
        }
    }
}

fn describe_frame_time_breakdown(breakdown: &FrameTimeBreakdown) -> String {
    let optional = |value: Option<f32>| value.map_or("n/a".to_owned(), |ms| format!("{ms:.1}"));
    format!(
        "breakdown ms: main world {:.1}, scene loop {:.1}, sleep {:.1}, render CPU {:.1}, present wait {}, GPU {}; bottleneck {}",
        breakdown.main_world_schedules_ms,
        breakdown.scene_runtime_loop_ms,
        breakdown.frame_limiter_sleep_ms,
        breakdown.render_world_cpu_ms,
        optional(breakdown.swapchain_present_wait_ms),
        optional(breakdown.gpu_frame_time_ms),
        breakdown
            .bottleneck
            .map_or("unknown".to_owned(), |bottleneck| format!("{bottleneck:?}")),
    )
}

/// Feed a 2.5 s frame to the performance issue detector in place of the next sampled frame.
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/simulate_freeze")]
pub(super) struct SimulateFreezeCommand;

pub(super) fn simulate_freeze(
    mut input: ConsoleCommand<SimulateFreezeCommand>,
    mut detector: ResMut<PerformanceIssueDetector>,
) {
    if input.take().is_none_or(|parsed| parsed.is_err()) {
        return;
    }
    detector.simulated_freeze_pending = true;
    input.reply_ok("the next sampled frame reads as a 2.5 s freeze");
}

#[cfg(test)]
mod tests {
    use super::*;

    const FAST_FRAME: f64 = 1.0 / 60.0;

    fn sample(mean_fps: f32) -> Option<CompletedSample> {
        Some(CompletedSample {
            mean_fps,
            duration_seconds: 15.0,
            p99_ms: 120.0,
        })
    }

    fn offered(verdict: FrameVerdict) -> Option<PerformanceIssue> {
        verdict.offer
    }

    #[test]
    fn a_frame_of_a_second_is_a_freeze() {
        let mut detector = PerformanceIssueDetector::default();
        assert_eq!(offered(detector.advance(true, 0.999, None, false)), None);
        assert_eq!(
            detector.advance(true, 1.0, None, false),
            FrameVerdict {
                offer: Some(PerformanceIssue::Freeze { seconds: 1.0 }),
                log: Some(IssueLog::Freeze { seconds: 1.0 }),
            }
        );
    }

    #[test]
    fn an_unsampled_frame_is_never_an_issue() {
        let mut detector = PerformanceIssueDetector::default();
        assert_eq!(
            detector.advance(false, 5.0, None, false),
            FrameVerdict::default()
        );
    }

    #[test]
    fn a_sample_under_15_fps_is_a_low_frame_rate_and_its_line_carries_p99() {
        let mut detector = PerformanceIssueDetector::default();
        assert_eq!(
            detector.advance(true, FAST_FRAME, sample(9.0), false),
            FrameVerdict {
                offer: Some(PerformanceIssue::LowFrameRate { fps: 9.0 }),
                log: Some(IssueLog::LowFrameRate(sample(9.0).unwrap())),
            }
        );
    }

    #[test]
    fn a_sample_at_15_fps_is_no_issue() {
        let mut detector = PerformanceIssueDetector::default();
        assert_eq!(
            detector.advance(true, FAST_FRAME, sample(15.0), false),
            FrameVerdict::default()
        );
    }

    #[test]
    fn an_episode_offers_once_until_a_healthy_sample_and_logs_every_slow_sample() {
        let mut detector = PerformanceIssueDetector::default();
        assert!(offered(detector.advance(true, FAST_FRAME, sample(9.0), false)).is_some());
        let again = detector.advance(true, FAST_FRAME, sample(9.0), false);
        assert_eq!(again.offer, None);
        assert!(again.log.is_some());
        let freeze = detector.advance(true, 2.0, None, false);
        assert_eq!(freeze.offer, None);
        assert_eq!(freeze.log, Some(IssueLog::Freeze { seconds: 2.0 }));
        assert_eq!(
            detector.advance(true, FAST_FRAME, sample(30.0), false),
            FrameVerdict::default()
        );
        assert!(offered(detector.advance(true, FAST_FRAME, sample(9.0), false)).is_some());
    }

    #[test]
    fn a_sample_has_at_most_one_line() {
        let mut detector = PerformanceIssueDetector::default();
        assert!(detector.advance(true, 2.0, None, false).log.is_some());
        assert_eq!(detector.advance(true, 3.0, None, false).log, None);
        // the slow sample those freezes belong to completes: its line was the first freeze's
        assert_eq!(
            detector.advance(true, FAST_FRAME, sample(9.0), false).log,
            None
        );
        assert!(detector.advance(true, 2.0, None, false).log.is_some());
    }

    #[test]
    fn a_freeze_that_completes_a_healthy_sample_is_offered() {
        let mut detector = PerformanceIssueDetector {
            latched: true,
            ..Default::default()
        };
        assert_eq!(
            offered(detector.advance(true, 2.0, sample(40.0), false)),
            Some(PerformanceIssue::Freeze { seconds: 2.0 })
        );
    }

    #[test]
    fn a_simulated_freeze_waits_for_a_sampled_frame_and_ignores_the_latch() {
        let mut detector = PerformanceIssueDetector::default();
        assert!(offered(detector.advance(true, FAST_FRAME, sample(9.0), false)).is_some());
        detector.simulated_freeze_pending = true;
        assert_eq!(
            detector.advance(false, FAST_FRAME, None, false),
            FrameVerdict::default()
        );
        assert_eq!(
            detector.advance(true, FAST_FRAME, None, false),
            FrameVerdict {
                offer: Some(PerformanceIssue::Freeze { seconds: 2.5 }),
                log: Some(IssueLog::SimulatedFreeze),
            }
        );
        assert_eq!(
            detector.advance(true, FAST_FRAME, None, false),
            FrameVerdict::default()
        );
    }

    #[test]
    fn a_measured_freeze_after_a_simulated_one_is_measured() {
        let mut detector = PerformanceIssueDetector {
            simulated_freeze_pending: true,
            ..Default::default()
        };
        assert_eq!(
            detector.advance(true, FAST_FRAME, None, false).log,
            Some(IssueLog::SimulatedFreeze)
        );
        assert_eq!(
            detector.advance(true, 2.0, None, false),
            FrameVerdict {
                offer: Some(PerformanceIssue::Freeze { seconds: 2.0 }),
                log: Some(IssueLog::Freeze { seconds: 2.0 }),
            }
        );
    }

    #[test]
    fn a_slow_sample_while_auto_graphics_works_is_held_and_leaves_the_episode_open() {
        let mut detector = PerformanceIssueDetector::default();
        let held = detector.advance(true, FAST_FRAME, sample(9.0), true);
        assert_eq!(
            held,
            FrameVerdict {
                offer: None,
                log: Some(IssueLog::LowFrameRate(sample(9.0).unwrap())),
            }
        );
        assert!(!detector.latched);
        assert_eq!(detector.held_samples, 1);
        // Auto Graphics finished without fixing it: the next slow sample is offered
        assert_eq!(
            offered(detector.advance(true, FAST_FRAME, sample(9.0), false)),
            Some(PerformanceIssue::LowFrameRate { fps: 9.0 })
        );
        assert!(detector.latched);
        assert_eq!(detector.held_samples, 0);
    }

    #[test]
    fn a_healthy_sample_while_held_ends_the_wait() {
        let mut detector = PerformanceIssueDetector::default();
        assert_eq!(
            offered(detector.advance(true, FAST_FRAME, sample(9.0), true)),
            None
        );
        assert_eq!(
            detector.advance(true, FAST_FRAME, sample(40.0), true),
            FrameVerdict::default()
        );
        assert_eq!(detector.held_samples, 0);
        assert!(!detector.latched);
    }

    #[test]
    fn the_wait_for_auto_graphics_ends_at_the_tenth_slow_sample() {
        let mut detector = PerformanceIssueDetector::default();
        for held in 1..AUTO_GRAPHICS_WAIT_SAMPLES {
            let verdict = detector.advance(true, FAST_FRAME, sample(3.0), true);
            assert_eq!(verdict.offer, None, "slow sample {held} is held");
            assert!(verdict.log.is_some(), "slow sample {held} has its line");
        }
        assert_eq!(
            offered(detector.advance(true, FAST_FRAME, sample(3.0), true)),
            Some(PerformanceIssue::LowFrameRate { fps: 3.0 })
        );
        assert_eq!(
            offered(detector.advance(true, FAST_FRAME, sample(3.0), true)),
            None
        );
    }

    #[test]
    fn a_freeze_is_offered_while_auto_graphics_works() {
        let mut detector = PerformanceIssueDetector::default();
        assert_eq!(
            offered(detector.advance(true, 2.0, None, true)),
            Some(PerformanceIssue::Freeze { seconds: 2.0 })
        );
    }

    #[test]
    fn a_long_frame_that_completes_a_slow_sample_is_the_freeze() {
        // 1 s at 60 FPS, then a 20 s frame: the sample's mean is 2.9 FPS
        let mut detector = PerformanceIssueDetector::default();
        assert_eq!(
            detector.advance(true, 20.0, sample(2.9), false),
            FrameVerdict {
                offer: Some(PerformanceIssue::Freeze { seconds: 20.0 }),
                log: Some(IssueLog::Freeze { seconds: 20.0 }),
            }
        );
        assert!(detector.latched);
    }
}
