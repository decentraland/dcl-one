//! Two trails drawn while `/self_replica trails on`, to compare by eye the path another player sees
//! with the path the player took: where the ghost was drawn (yellow) and where the player's own
//! avatar was (cyan), each sampled every frame over the same last seconds, or over the whole run,
//! at body height. They are drawn over everything, at a width of their own ([`TrailGizmos`]),
//! apart from the ghost's trajectory under `gizmos`. Each is one unbroken line, a debug line: a
//! teleport, a snap or a correction shows as the step it is, never hidden by a cut.
//!
//! A trail keeps a point a frame, none while its avatar stands within [`MIN_STEP_M`] of the
//! newest, and at most [`MAX_POINTS`]: a full trail drops every other point and from then on keeps
//! every other frame, its newest point following the avatar between them. Each fill doubles the
//! stride again, so a trail kept over the whole run stays whole and evenly spaced, coarser the
//! longer the run, in bounded memory and drawing.

use std::{collections::VecDeque, ops::RangeInclusive};

use bevy::{color::palettes::css, prelude::*};
use common::structs::PrimaryUser;

use super::{SelfReplica, SelfReplicaGhost};
use crate::foreign_dynamics::{remote_playback::number, RemoteTimeline};

/// How high over the avatar's root, which stands at its feet, the trails are drawn, metres: about
/// the hips, the middle of the body, a little under half the collider
/// (`common::dynamics::PLAYER_COLLIDER_HEIGHT`), which reaches over the head.
pub(super) const BODY_CENTRE_M: f32 = 0.9;
pub(super) const DEFAULT_WIDTH_PX: f32 = 4.0;
/// The trails' width, pixels, as the command and the panel take it.
pub(super) const WIDTH_PX: RangeInclusive<f64> = 1.0..=32.0;
const DEFAULT_SECS: f64 = 3.0;
/// The trails' length, seconds, as the command and the panel take it: 0 keeps the whole run.
pub(super) const SECS: RangeInclusive<f64> = 0.0..=600.0;
/// The length that keeps the whole run, until `stop` or `trails off`.
const WHOLE_RUN: f64 = 0.0;
/// The most points a trail keeps: 16 384, a little under five minutes of frames at 60 a second
/// in motion before it is first thinned. Some 400 KB a trail, and as many points drawn a frame at
/// most. Ten minutes in motion at 60 frames a second keep a point every fourth frame.
const MAX_POINTS: usize = 16_384;
/// How far an avatar moves from the trail's newest point before the trail takes it in, metres: a
/// walk moves several centimetres a frame, and a standing avatar adds none.
const MIN_STEP_M: f32 = 0.01;

/// The trails' gizmos, whose line width is the trails' alone.
#[derive(Default, Reflect, GizmoConfigGroup)]
pub(super) struct TrailGizmos;

/// How the trails are drawn: drawn over everything, with round joints, at `width_px`.
pub(super) fn gizmo_config(width_px: f32) -> GizmoConfig {
    GizmoConfig {
        line: GizmoLineConfig {
            width: width_px,
            joints: GizmoLineJoint::Round(4),
            ..default()
        },
        depth_bias: -1.0,
        ..default()
    }
}

/// How wide and how long the trails are, kept from one run to the next.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) struct TrailStyle {
    /// Pixels on screen, at any distance.
    pub(super) width_px: f32,
    /// How long each trail is, real seconds; 0 keeps the whole run.
    pub(super) secs: f64,
}

impl Default for TrailStyle {
    fn default() -> Self {
        Self {
            width_px: DEFAULT_WIDTH_PX,
            secs: DEFAULT_SECS,
        }
    }
}

/// A trail width, as `trail-width` takes it: pixels within [`WIDTH_PX`].
pub(super) fn width_px(value: &str) -> Result<f32, String> {
    number("trail-width", value, WIDTH_PX).map(|px| px as f32)
}

/// A trail length, as `trail-secs` takes it: seconds within [`SECS`], or `all` for 0, the whole
/// run.
pub(super) fn secs(value: &str) -> Result<f64, String> {
    if value == "all" {
        return Ok(WHOLE_RUN);
    }
    number("trail-secs", value, SECS).map_err(|error| format!("{error}, or all: the whole run"))
}

/// One place an avatar was, at body height.
#[derive(Debug, Clone, Copy)]
struct Sample {
    /// Real seconds.
    now: f64,
    at: Vec3,
}

/// Where an avatar was, each with the real time it was there at, oldest first, at body height.
#[derive(Debug)]
pub(super) struct Trail {
    samples: VecDeque<Sample>,
    /// Every how many moves a point is kept: 1, doubled each time the trail fills.
    stride: u32,
    /// Moves the newest point followed since it was kept.
    followed: u32,
}

impl Default for Trail {
    fn default() -> Self {
        Self {
            samples: VecDeque::new(),
            stride: 1,
            followed: 0,
        }
    }
}

impl Trail {
    /// Take in the avatar's root at `now` (real seconds), and forget what is older than `secs`
    /// (none with 0, the whole run). Within [`MIN_STEP_M`] of the newest point the avatar stands:
    /// that point stays, as of `now`. A move is a new point once every `stride` moves, and moves
    /// the newest point in between; a trail full at [`MAX_POINTS`] first thins.
    pub(super) fn sample(&mut self, now: f64, root: Vec3, secs: f64) {
        let sample = Sample {
            now,
            at: root + Vec3::Y * BODY_CENTRE_M,
        };
        let len = self.samples.len();
        match self.samples.back_mut() {
            Some(newest) if newest.at.distance(sample.at) < MIN_STEP_M => newest.now = now,
            Some(newest) if len >= 2 && self.followed + 1 < self.stride => {
                *newest = sample;
                self.followed += 1;
            }
            _ => {
                if len == MAX_POINTS {
                    self.thin();
                }
                self.samples.push_back(sample);
                self.followed = 0;
            }
        }
        if secs != WHOLE_RUN {
            while self
                .samples
                .front()
                .is_some_and(|sample| sample.now < now - secs)
            {
                self.samples.pop_front();
            }
            // a shorter length, or a trail trimmed short: finer again
            if self.stride > 1 && self.samples.len() < MAX_POINTS / 4 {
                self.stride /= 2;
            }
        }
    }

    /// Drop every other point, the first and the newest kept, and keep every other move from
    /// now on: half the points, once per fill.
    fn thin(&mut self) {
        let newest = self.samples.len().saturating_sub(1);
        let mut i = 0_usize;
        self.samples.retain(|_| {
            let keep = i.is_multiple_of(2) || i == newest;
            i += 1;
            keep
        });
        self.stride *= 2;
    }

    /// The trail's points, oldest first, drawn as one line.
    pub(super) fn points(&self) -> impl Iterator<Item = Vec3> + '_ {
        self.samples.iter().map(|sample| sample.at)
    }

    pub(super) fn clear(&mut self) {
        *self = Self::default();
    }
}

/// The two trails of a run.
#[derive(Debug, Default)]
pub(super) struct Trails {
    /// Where the ghost was drawn, from the first state that reached it.
    pub(super) ghost: Trail,
    /// Where the player's own avatar was.
    pub(super) player: Trail,
}

impl Trails {
    pub(super) fn clear(&mut self) {
        self.ghost.clear();
        self.player.clear();
    }
}

/// Sample both trails while they are on, after the frame's poses are placed: the player's
/// wherever it is, through teleports, and the ghost's wherever it is drawn, through its snaps and
/// corrections.
pub(super) fn sample_trails(
    mut replica: ResMut<SelfReplica>,
    ghosts: Query<(&GlobalTransform, &RemoteTimeline), With<SelfReplicaGhost>>,
    player: Query<&GlobalTransform, With<PrimaryUser>>,
    real: Res<Time<Real>>,
) {
    let SelfReplica { run, view, .. } = &mut *replica;
    let Some(run) = run.as_mut() else {
        return;
    };
    if !view.trails {
        return;
    }
    let now = real.elapsed_secs_f64();
    let secs = view.trail.secs;
    if let Ok(transform) = player.single() {
        run.trails.player.sample(now, transform.translation(), secs);
    }
    // drawn once a state reached it
    if let Ok((transform, timeline)) = ghosts.get(run.ghost) {
        if timeline.probe().t_play.is_some() {
            run.trails.ghost.sample(now, transform.translation(), secs);
        }
    }
}

/// Whether the trails are on: only then are they styled and drawn.
pub(super) fn trails_on(replica: Res<SelfReplica>) -> bool {
    replica.view.trails
}

/// Give the trails' gizmos the width set, when it changed.
pub(super) fn style_trails(replica: Res<SelfReplica>, mut store: ResMut<GizmoConfigStore>) {
    let width = replica.view.trail.width_px;
    if store.config::<TrailGizmos>().0.line.width != width {
        store.config_mut::<TrailGizmos>().0.line.width = width;
    }
}

/// Draw both trails.
pub(super) fn draw_trails(mut gizmos: Gizmos<TrailGizmos>, replica: Res<SelfReplica>) {
    let Some(run) = replica.run.as_ref() else {
        return;
    };
    for (trail, colour) in [
        (&run.trails.player, css::AQUA),
        (&run.trails.ghost, css::YELLOW),
    ] {
        gizmos.linestrip(trail.points(), colour);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// a trail keeps the last `secs` of roots, at body height, oldest first; a shorter length
    /// takes effect with the next sample, and 0 keeps them all
    #[test]
    fn a_trail_keeps_its_seconds_at_body_height() {
        let mut trail = Trail::default();
        for i in 0..=16 {
            // quarter seconds, exact in binary
            let now = f64::from(i) * 0.25;
            trail.sample(now, Vec3::X * now as f32, DEFAULT_SECS);
        }
        let kept: Vec<Vec3> = trail.points().collect();
        assert_eq!(kept.len(), 13, "{kept:?}");
        assert_eq!(kept[0], Vec3::new(1.0, BODY_CENTRE_M, 0.0));
        assert_eq!(*kept.last().unwrap(), Vec3::new(4.0, BODY_CENTRE_M, 0.0));

        trail.sample(4.25, Vec3::X * 4.25, 0.5);
        let kept: Vec<f32> = trail.points().map(|at| at.x).collect();
        assert_eq!(kept, vec![3.75, 4.0, 4.25]);
        trail.clear();
        assert!(trail.points().next().is_none());

        // the whole run: an hour, nothing forgotten
        for i in 0..100 {
            trail.sample(f64::from(i) * 36.0, Vec3::X * i as f32, WHOLE_RUN);
        }
        assert_eq!(trail.points().count(), 100);
        assert_eq!(trail.points().next(), Some(Vec3::Y * BODY_CENTRE_M));
    }

    /// a jump, as a teleport or a snap makes, is a step of the one line: nothing is cut
    #[test]
    fn a_jump_stays_on_the_line() {
        let mut trail = Trail::default();
        trail.sample(0.0, Vec3::ZERO, 1.0);
        trail.sample(0.25, Vec3::X, 1.0);
        trail.sample(0.5, Vec3::X * 40.0, 1.0);
        trail.sample(0.75, Vec3::X * 41.0, 1.0);
        let xs: Vec<f32> = trail.points().map(|at| at.x).collect();
        assert_eq!(xs, vec![0.0, 1.0, 40.0, 41.0]);
    }

    /// an avatar standing adds no point, and its trail keeps the place it stands at while it
    /// stands, under a length too
    #[test]
    fn a_standing_avatar_adds_no_point() {
        let mut trail = Trail::default();
        trail.sample(0.0, Vec3::ZERO, WHOLE_RUN);
        trail.sample(0.1, Vec3::X, WHOLE_RUN);
        for i in 0..100 {
            trail.sample(0.2 + f64::from(i), Vec3::X * 1.001, WHOLE_RUN);
        }
        let xs: Vec<f32> = trail.points().map(|at| at.x).collect();
        assert_eq!(xs, vec![0.0, 1.0]);
        trail.sample(200.0, Vec3::X * 2.0, WHOLE_RUN);
        let xs: Vec<f32> = trail.points().map(|at| at.x).collect();
        assert_eq!(xs, vec![0.0, 1.0, 2.0]);
        trail.sample(201.0, Vec3::X * 3.0, WHOLE_RUN);
        let xs: Vec<f32> = trail.points().map(|at| at.x).collect();
        assert_eq!(xs, vec![0.0, 1.0, 2.0, 3.0]);
        for i in 0..100 {
            trail.sample(202.0 + f64::from(i), Vec3::X * 3.0, 1.0);
        }
        assert_eq!(trail.points().map(|at| at.x).collect::<Vec<_>>(), vec![3.0]);
    }

    /// a full trail drops every other point and keeps every other move from then on: the whole
    /// run stays within [`MAX_POINTS`], evenly spaced and its newest point where the avatar is; a
    /// trail trimmed short is fine again
    #[test]
    fn a_full_trail_keeps_the_whole_run_evenly() {
        let mut trail = Trail::default();
        let total = MAX_POINTS * 3;
        for i in 0..total {
            trail.sample(i as f64, Vec3::X * i as f32, WHOLE_RUN);
            assert!(trail.samples.len() <= MAX_POINTS);
        }
        assert_eq!(trail.stride, 4);
        let xs: Vec<f32> = trail.points().map(|at| at.x).collect();
        assert!(xs.len() > MAX_POINTS / 2, "{}", xs.len());
        assert_eq!(xs[0], 0.0);
        assert_eq!(*xs.last().unwrap(), (total - 1) as f32);
        let gaps: Vec<f32> = xs.windows(2).map(|w| w[1] - w[0]).collect();
        assert!(gaps.iter().all(|&gap| gap > 0.0 && gap <= 4.0), "{gaps:?}");

        // a length of a few seconds: a point a move again
        let now = total as f64;
        for i in 0..20 {
            let at = now + f64::from(i);
            trail.sample(at, Vec3::X * at as f32, 10.0);
        }
        assert_eq!(trail.stride, 1);
        let xs: Vec<f32> = trail.points().map(|at| at.x).collect();
        let newest = &xs[xs.len() - 8..];
        assert!(newest.windows(2).all(|w| w[1] - w[0] == 1.0), "{xs:?}");
        trail.clear();
        assert_eq!((trail.stride, trail.points().count()), (1, 0));
    }

    /// a width or a length out of its range, or not a number, is refused; `all` is 0, the whole
    /// run
    #[test]
    fn the_style_takes_its_ranges() {
        assert_eq!(width_px("8"), Ok(8.0));
        assert_eq!(width_px("1"), Ok(1.0));
        assert_eq!(width_px("32"), Ok(32.0));
        for refused in ["0.5", "33", "-4", "NaN", "inf", "wide"] {
            assert!(width_px(refused).is_err(), "{refused}");
        }
        assert_eq!(secs("10"), Ok(10.0));
        assert_eq!(secs("0.1"), Ok(0.1));
        assert_eq!(secs("600"), Ok(600.0));
        assert_eq!(secs("0"), Ok(WHOLE_RUN));
        assert_eq!(secs("all"), Ok(WHOLE_RUN));
        for refused in ["-1", "601", "NaN", "inf", "long"] {
            assert!(secs(refused).unwrap_err().contains("or all"), "{refused}");
        }
    }
}
