//! What the self replica's recording reads of a remote avatar's playback, and the one setting it
//! changes: the delay mode its ghost plays in.

use bevy::prelude::Component;

use super::RemoteTimeline;
use crate::remote_timeline::delay::{DelayController, DelayMode, NeedPrior, Tier};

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

impl RemoteTimeline {
    pub(crate) fn probe(&self) -> PlaybackProbe {
        PlaybackProbe {
            mode: self.delay.mode(),
            target_delay: self.delay.target_delay(),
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

    /// A new avatar's playback, in the delay mode `mode` names, else in the default one, from
    /// its session's `prior`.
    pub(super) fn in_mode(mode: Option<&DelayModeOverride>, prior: Option<NeedPrior>) -> Self {
        match mode {
            Some(DelayModeOverride(mode)) => {
                let mut timeline = Self::new(None);
                timeline.delay = DelayController::new(*mode, timeline.cadence.tier(), prior);
                timeline
            }
            None => Self::new(prior),
        }
    }
}

/// The delay mode a remote avatar plays in from its first state, when not the default: the self
/// replica's ghost carries it from its spawn.
#[derive(Component, Debug, Clone, Copy, PartialEq)]
pub(crate) struct DelayModeOverride(pub(crate) DelayMode);

/// The Pulse clock's offset that every remote avatar on the Pulse connection plays by, for tests
/// that check what leaves it alone.
#[cfg(test)]
pub(crate) fn shared_pulse_theta(world: &bevy::prelude::World) -> Option<f64> {
    world.get_resource::<super::PulseClock>()?.floor.theta()
}
