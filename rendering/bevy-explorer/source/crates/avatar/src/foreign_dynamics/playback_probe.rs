//! What the self replica reads of a remote avatar's playback, and the settings it changes on its
//! ghost alone ([`PlaybackTuning`]).

use bevy::prelude::*;

use super::{new_sampler, RemoteTimeline};
use crate::remote_timeline::{
    buffer::Point,
    curve::{evaluate, EdgeMode, PoseSampler, YawMode},
    delay::{DelayController, DelayMode, NeedPrior, Pacing, Tier},
};

/// One frame of a remote avatar's playback, as [`RemoteTimeline::probe`] reads it after the
/// playback systems ran.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct PlaybackProbe {
    pub(crate) mode: DelayMode,
    /// The target delay behind the newest state's server time, seconds.
    pub(crate) target_delay: f64,
    /// This frame's playhead, server seconds; `None` before the first state.
    pub(crate) t_play: Option<f64>,
    /// Server seconds played per real second this frame.
    pub(crate) rate: Option<f64>,
    /// The playhead jumped to its goal this frame instead of dilating.
    pub(crate) hard_reset: bool,
    /// The pose ran past the newest received state.
    pub(crate) extrapolating: Option<bool>,
    /// The correction still hidden under the drawn pose, metres.
    pub(crate) correction: Option<f32>,
    /// Points of the path kept.
    pub(crate) buffered: usize,
    /// The avatar plays at the far tier's cadence.
    pub(crate) far_tier: bool,
    /// The newest received state's server time, seconds.
    pub(crate) newest_server_secs: Option<f64>,
}

/// The points of the path around a remote avatar's playhead, and the corrections its pose
/// snapped, as the self replica's debug panel shows them.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct PlaybackView {
    /// The newest point at or before the playhead: the state the pose comes from.
    pub(crate) past: Option<Point>,
    /// The point after it: the state the pose goes to. `None` past the newest point.
    pub(crate) next: Option<Point>,
    /// Corrections the pose snapped rather than settled, since the avatar's playback started.
    pub(crate) snaps: u64,
}

impl RemoteTimeline {
    pub(crate) fn probe(&self) -> PlaybackProbe {
        PlaybackProbe {
            mode: self.delay.mode(),
            target_delay: self.target_delay(),
            t_play: self.step.map(|step| step.t_play),
            rate: self.step.map(|step| step.rate),
            hard_reset: self.step.is_some_and(|step| step.hard_reset),
            extrapolating: self.pose.map(|pose| pose.extrapolating),
            correction: self.pose.map(|pose| pose.offset.length()),
            buffered: self.buffer.points().len(),
            far_tier: self.cadence.tier() == Tier::Far,
            newest_server_secs: self.newest.map(|newest| newest.sample.server_secs),
        }
    }

    pub(crate) fn view(&self) -> PlaybackView {
        let points = self.buffer.points();
        let (past, next) = match self.step {
            Some(step) => {
                let after = points.partition_point(|point| point.s <= step.t_play);
                (
                    after.checked_sub(1).map(|i| points[i]),
                    points.get(after).copied(),
                )
            }
            None => (None, None),
        };
        PlaybackView {
            past,
            next,
            snaps: self.sampler.snaps(),
        }
    }

    /// The points of the path kept, oldest first: what the self replica's trajectory draws.
    pub(crate) fn points(&self) -> &[Point] {
        self.buffer.points()
    }

    /// The correction still hidden under this frame's drawn pose, metres: the pose is the path's
    /// position plus it. `None` before the first pose.
    pub(crate) fn correction_offset(&self) -> Option<Vec3> {
        self.pose.map(|pose| pose.offset)
    }

    /// Where the path through the kept points is at server time `t`, before any correction, as
    /// this avatar's playback draws it: its segments as tuned, and held at the newest point past
    /// it when it does not extrapolate. `None` while nothing is kept.
    pub(crate) fn path_at(&self, t: f64) -> Option<Vec3> {
        let tuning = self.tuning.unwrap_or_default();
        let edge = tuning.edge();
        let points = self.buffer.points();
        let t = match points.last() {
            Some(last) if !tuning.extrapolation => t.min(last.s),
            _ => t,
        };
        evaluate(
            points,
            t,
            edge,
            YawMode::default(),
            self.buffer.floor_behind(),
        )
        .map(|pose| pose.position)
    }

    /// A new avatar's playback, tuned as `tuning` says, else as shipped, from its session's
    /// `prior`.
    pub(super) fn tuned(tuning: Option<&PlaybackTuning>, prior: Option<NeedPrior>) -> Self {
        let Some(tuning) = tuning else {
            return Self::new(prior);
        };
        let mut timeline = Self::new(None);
        timeline.delay = DelayController::new(tuning.delay_mode, timeline.cadence.tier(), prior);
        timeline.tune(*tuning);
        timeline
    }

    /// Plays as `tuning` says from this frame on, without starting over.
    pub(super) fn tune(&mut self, tuning: PlaybackTuning) {
        if self.delay.mode() != tuning.delay_mode {
            self.delay.set_mode(tuning.delay_mode);
        }
        let pacing = if tuning.old_pacing {
            Pacing::Frame
        } else {
            Pacing::Segment
        };
        if self.delay.pacing() != pacing {
            self.delay.set_pacing(pacing);
        }
        tune_sampler(&mut self.sampler, &tuning);
        self.tuning = Some(tuning);
    }

    /// A new sampler, tuned as this avatar's playback is.
    pub(super) fn fresh_sampler(&self) -> PoseSampler {
        let mut sampler = new_sampler();
        if let Some(tuning) = &self.tuning {
            tune_sampler(&mut sampler, tuning);
        }
        sampler
    }
}

fn tune_sampler(sampler: &mut PoseSampler, tuning: &PlaybackTuning) {
    sampler.tune(tuning.edge(), tuning.spring, tuning.extrapolation);
}

/// How the self replica's ghost plays, where it plays otherwise than every remote avatar: only the
/// ghost carries it, so a real remote avatar's playback is as shipped. The default is the shipped
/// playback; the ghost takes a change from the next frame on.
#[derive(Component, Debug, Clone, Copy, PartialEq)]
pub(crate) struct PlaybackTuning {
    pub(crate) delay_mode: DelayMode,
    /// A delay held fixed, seconds, instead of the measured one.
    pub(crate) fixed_delay: Option<f64>,
    /// The playhead dilates toward its goal; without, it plays at rate 1 and reaches a moved goal
    /// only by a jump.
    pub(crate) dilation: bool,
    /// Corrections settle on a spring; without, each one snaps.
    pub(crate) spring: bool,
    /// The pose runs past the newest state; without, it holds there.
    pub(crate) extrapolation: bool,
    /// Segments are straight lines between the states instead of curves through their velocities.
    pub(crate) linear: bool,
    /// The curves start each segment on its sent velocity and step it at an edge
    /// ([`EdgeMode::OneSidedHermite`]) instead of sharing one slope at each state.
    pub(crate) old_edges: bool,
    /// The playhead's rate follows its error every frame and the delay it aims at falls at once
    /// ([`Pacing::Frame`]) instead of holding a rate from one received point to the next, 1 within
    /// 30 ms of the goal, under a delay that falls slowly.
    pub(crate) old_pacing: bool,
}

impl PlaybackTuning {
    /// How the segments are drawn.
    fn edge(&self) -> EdgeMode {
        if self.linear {
            EdgeMode::Straight
        } else if self.old_edges {
            EdgeMode::OneSidedHermite
        } else {
            EdgeMode::default()
        }
    }
}

impl Default for PlaybackTuning {
    fn default() -> Self {
        Self {
            delay_mode: DelayMode::default(),
            fixed_delay: None,
            dilation: true,
            spring: true,
            extrapolation: true,
            linear: false,
            old_edges: false,
            old_pacing: false,
        }
    }
}

/// Retunes the ghost's playback when its tuning changes.
pub(super) fn retune_playback(
    mut timelines: Query<(&PlaybackTuning, &mut RemoteTimeline), Changed<PlaybackTuning>>,
) {
    for (tuning, mut timeline) in &mut timelines {
        timeline.tune(*tuning);
    }
}

/// The Pulse clock's offset that every remote avatar on the Pulse connection plays by, for tests
/// that check what leaves it alone.
#[cfg(test)]
pub(crate) fn shared_pulse_theta(world: &bevy::prelude::World) -> Option<f64> {
    world.get_resource::<super::PulseClock>()?.floor.theta()
}
