//! How another player's movement and locomotion animation reach this client, replayed on a virtual
//! clock: a scripted source player ([`source`]), the client's own sender ([`sender`]), the
//! network between the two clients ([`Loopback`]: the network paths of [`crate::link_sim`], a
//! model of the Pulse server's ticks and the Pulse decoder, which the self replica runs too), then
//! a [`Receiver`] that turns what arrives into the remote avatar's pose and clip, frame by frame
//! ([`rig`]). [`metrics`] compares the observer's recording with the source's, and
//! [`perception`] measures what an observer notices of the path. [`dump`] writes a cell's runs in
//! the self replica's recording format, for the analyzers that read the other test layers, and
//! [`spec_run`] plays the shared case spec's cases as the live tools do, into the same format.
//!
//! [`Loopback`]: crate::self_replica::loopback::Loopback
//!
//! [`Receiver`] is the seam: what arrives in, one rendered frame out, with the playback's account
//! of the frame when it has one. Each Pulse state arrives with its receipt: why the decoder handed
//! it on (a join, a full state, a resync's reply, a delta), its clock epoch and its arrival on the
//! rig's clock, which the receiver reads on its own real clock. The network model, the rig and the
//! metrics know nothing of how a receiver works, so any receiver is measured the same way;
//! [`current`] puts the client's own receive path behind it.
//!
//! A cell is one scenario under one set of network conditions. The tests in `cells` hold each cell
//! to the thresholds it should meet; a cell lists the measures the current receiver misses, each
//! with its recorded value, so every cell runs, and a new miss, a fixed one or a listed one grown
//! worse fails it.
//! The tests in `gait` hold the clip to the speed the avatar is drawn at.
//! The tests in `bad_network` hold the very bad networks (N7 to N10 and a weak sender) to how
//! gracefully the avatar degrades instead: no frame jump, a bounded catch-up, no hang in the air.
//!
//! The clip player is a stand-in ([`Crossfade`]): it hands the pose from clip to clip linearly
//! over each selection's transition, as the avatar's animation transitions do, without loading any
//! clip.

mod bad_network;
mod cells;
mod current;
mod dump;
mod gait;
mod metrics;
mod perception;
mod rig;
mod sender;
mod silence;
mod source;
mod spec_run;

use std::collections::BTreeMap;

use bevy::math::Vec3;
use collectibles::EmoteUrn;

use crate::animate::{URN_DOUBLE_JUMP, URN_GLIDE, URN_IDLE, URN_JUMP, URN_RUN, URN_WALK};
use crate::{foreign_dynamics::PlaybackProbe, link_sim::Net, self_replica::loopback::Arrival};

/// The clip an avatar shows, as both sides name it. Jog and run are one clip: the velocity
/// fallback has one clip for both.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Clip {
    Idle,
    Walk,
    Run,
    /// A jump's take-off, its fall and its landing: the velocity fallback plays one clip for all.
    Air,
    DoubleJump,
    Glide,
    /// A selection that names none of the clips above: never what the source plays.
    Other,
}

/// How long the hash of a scene or of its file is: a CIDv1 in base32.
const CONTENT_HASH_CHARS: usize = 59;

/// The name of the scene's run clip, which the rig shows as [`Clip::Run`], its clip of the jog.
const RUN: &str = "Run";

/// The hash the rig's scene or its file of this name goes by: the name, padded to the length of a
/// real one, so that a registration takes a bottleneck as long as a live client's.
pub(crate) fn content_hash(name: &str) -> String {
    format!("{name:_<CONTENT_HASH_CHARS$}")
}

impl Clip {
    const ALL: [Clip; 7] = [
        Clip::Idle,
        Clip::Walk,
        Clip::Run,
        Clip::Air,
        Clip::DoubleJump,
        Clip::Glide,
        Clip::Other,
    ];

    /// The name the source's scene gives the clip, whose hash ([`content_hash`]) rides the
    /// animation packet.
    pub fn scene_name(self) -> &'static str {
        match self {
            Clip::Idle => "Idle",
            Clip::Walk => "Walk",
            Clip::Run => "Jog",
            Clip::Air => "Air",
            Clip::DoubleJump => "DoubleJump",
            Clip::Glide => "Glide",
            Clip::Other => "",
        }
    }

    /// The clip whose scene file has this hash ([`content_hash`]).
    fn of_content_hash(hash: &str) -> Option<Self> {
        if hash.eq_ignore_ascii_case(&content_hash(RUN)) {
            return Some(Clip::Run);
        }
        Self::ALL
            .into_iter()
            .filter(|clip| *clip != Clip::Other)
            .find(|clip| content_hash(clip.scene_name()).eq_ignore_ascii_case(hash))
    }

    /// The clip an observer's selection plays, from its urn: one of the engine's own clips that
    /// `animate` picks, or a scene clip, whose urn ends `{scene}-{content}-{loop}`.
    pub fn of_urn(urn: &EmoteUrn) -> Option<Self> {
        let engine = [
            (&*URN_IDLE, Clip::Idle),
            (&*URN_WALK, Clip::Walk),
            (&*URN_RUN, Clip::Run),
            (&*URN_JUMP, Clip::Air),
            (&*URN_DOUBLE_JUMP, Clip::DoubleJump),
            (&*URN_GLIDE, Clip::Glide),
        ];
        match engine.into_iter().find(|(engine, _)| *engine == urn) {
            Some((_, clip)) => Some(clip),
            None => urn
                .as_str()
                .rsplit(':')
                .next()?
                .split('-')
                .nth(1)
                .and_then(Clip::of_content_hash),
        }
    }
}

/// One frame of the remote avatar as the observer renders it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RemotePose {
    /// Engine space, metres.
    pub pos: Vec3,
    /// Radians about up, zero facing north (`-z`).
    pub yaw: f32,
    /// The clip the avatar plays and the transition it takes into it ([`Clip::Other`] when the
    /// selection names none of the source's clips); `None` while it has no selection.
    pub anim: Option<(Clip, f32)>,
    /// The speed the clip plays at, as a multiple of its own; zero while it has no selection.
    pub clip_speed: f32,
    /// The playback's account of the frame: its playhead (server seconds), its delay and whether
    /// it jumped or ran past what arrived. `None` from a receiver without a playhead.
    pub playback: Option<PlaybackProbe>,
    /// The two received states the pose is drawn between. `None` past the newest state, across a
    /// snap, and from a receiver without a path of states.
    pub pair: Option<DrawnPair>,
}

/// The pair of received states a frame's pose is drawn between, and how the receive path classes
/// it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct DrawnPair {
    /// The two states' times, seconds: the server's from a receiver, the source's on the rig's
    /// clock in a [`rig::Sample`].
    pub from: f64,
    pub to: f64,
    /// How the edges the receiver plays draw the pair; `None` for edges the rig does not class.
    pub drawn: Option<Drawn>,
    /// The change between the two sent velocities, m/s; not a number when one has none.
    pub step: f32,
    /// What a stepped pair's two pieces leave of its travel, spread over it, m/s; zero for the
    /// others.
    pub left: f32,
}

/// How the receive path draws a pair of received states, whichever edges it plays.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Drawn {
    /// One cubic through both sent velocities.
    Cubic,
    /// One cubic with an end slope clamped.
    Clamped,
    /// The first sent velocity, then a step to the second.
    Stepped,
    /// A straight line.
    Line,
}

/// A receive path for one remote player: what arrives in, one rendered frame out. Times are
/// seconds on the rig's clock.
pub trait Receiver {
    /// Hand over what arrived at `at`. Everything that arrives by a frame is handed over, in
    /// arrival order, before that frame.
    fn receive(&mut self, at: f64, arrival: Arrival);
    /// Render the frame at `now`. `None` while the avatar is not placed yet.
    fn frame(&mut self, now: f64) -> Option<RemotePose>;
    /// The silence probes the receiver raised in the frame just rendered
    /// ([`comms::pulse::plugin::SilenceProbe`]).
    fn probes(&mut self) -> Vec<comms::pulse::plugin::SilenceProbe> {
        Vec::new()
    }
}

/// The clip player stand-in: each clip's share of the pose. Playing a clip hands the pose to it
/// linearly over the transition, from the share it already had; the others give up theirs in
/// proportion. Shares always sum to one.
#[derive(Debug, Clone, Default)]
pub struct Crossfade {
    /// The shares when the running transition started.
    from: BTreeMap<Clip, f32>,
    target: Option<Clip>,
    duration: f32,
    elapsed: f32,
}

impl Crossfade {
    /// Start handing the pose to `clip` over `seconds`. Playing the clip already targeted keeps
    /// its transition.
    pub fn play(&mut self, clip: Clip, seconds: f32) {
        if self.target == Some(clip) {
            return;
        }
        self.from = self.weights();
        self.target = Some(clip);
        self.duration = seconds.max(0.0);
        self.elapsed = 0.0;
    }

    pub fn advance(&mut self, seconds: f32) {
        self.elapsed += seconds;
    }

    fn progress(&self) -> f32 {
        if self.duration <= 0.0 {
            1.0
        } else {
            (self.elapsed / self.duration).min(1.0)
        }
    }

    pub fn weights(&self) -> BTreeMap<Clip, f32> {
        let Some(target) = self.target else {
            return BTreeMap::new();
        };
        let p = self.progress();
        let mut weights: BTreeMap<Clip, f32> = self
            .from
            .iter()
            .filter(|(clip, _)| **clip != target)
            .map(|(clip, w)| (*clip, w * (1.0 - p)))
            .filter(|(_, w)| *w > 0.0)
            .collect();
        let start = self.from.get(&target).copied().unwrap_or(0.0);
        let start = if self.from.is_empty() { 1.0 } else { start };
        weights.insert(target, start + (1.0 - start) * p);
        weights
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_crossfade_hands_the_pose_over_linearly() {
        let mut fade = Crossfade::default();
        fade.play(Clip::Idle, 0.2);
        assert_eq!(fade.weights()[&Clip::Idle], 1.0);
        fade.advance(1.0);
        fade.play(Clip::Run, 0.4);
        fade.advance(0.1);
        let w = fade.weights();
        assert!((w[&Clip::Idle] - 0.75).abs() < 1e-6 && (w[&Clip::Run] - 0.25).abs() < 1e-6);
        // back to idle mid-way resumes from its share
        fade.play(Clip::Idle, 0.4);
        fade.advance(0.2);
        let w = fade.weights();
        assert!((w[&Clip::Idle] - 0.875).abs() < 1e-6, "{w:?}");
        assert!((w.values().sum::<f32>() - 1.0).abs() < 1e-6);
        fade.advance(1.0);
        assert_eq!(fade.weights().len(), 1);
    }

    #[test]
    fn urns_name_their_clips() {
        let of = |urn: &str| Clip::of_urn(&EmoteUrn::new(urn).unwrap());
        assert_eq!(of("idle_male"), Some(Clip::Idle));
        assert_eq!(of("run"), Some(Clip::Run));
        for file in ["Jog", RUN] {
            let urn = format!(
                "urn:decentraland:off-chain:scene-emote:{}-{}-false",
                content_hash("movement"),
                content_hash(file)
            );
            assert_eq!(of(&urn), Some(Clip::Run), "{file}");
        }
        assert_eq!(of("wave"), None);
    }
}
