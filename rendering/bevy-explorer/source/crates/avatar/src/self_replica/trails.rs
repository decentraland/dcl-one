//! Two trails drawn while `/self_replica trails on`, to compare by eye the path another player sees
//! with the path the player took: where the ghost was drawn (yellow) and where the player's own
//! avatar was (cyan), each sampled every frame over the same last seconds, at body height. They
//! are drawn over everything, at a width of their own ([`TrailGizmos`]), apart from the ghost's
//! trajectory under `gizmos`.

use std::collections::VecDeque;

use bevy::{color::palettes::css, prelude::*};
use common::structs::PrimaryUser;

use super::{SelfReplica, SelfReplicaGhost};
use crate::foreign_dynamics::RemoteTimeline;

/// How high over the avatar's root, which stands at its feet, the trails are drawn: about the
/// middle of the body, metres.
pub(super) const BODY_CENTRE_M: f32 = 0.9;
pub(super) const DEFAULT_WIDTH_PX: f32 = 4.0;
const MIN_WIDTH_PX: f32 = 1.0;
const MAX_WIDTH_PX: f32 = 32.0;
const DEFAULT_SECS: f64 = 3.0;
const MIN_SECS: f64 = 0.1;
const MAX_SECS: f64 = 30.0;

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

/// A step longer than this between two frames is a teleport or a snap, not a path: the trail
/// starts over there rather than draw a line across it, metres.
const JUMP_M: f32 = 5.0;

/// How wide and how long the trails are, kept from one run to the next.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) struct TrailStyle {
    /// Pixels on screen, at any distance.
    pub(super) width_px: f32,
    /// How long each trail is, real seconds.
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

/// A trail width, as `trail-width` takes it: pixels within [`MIN_WIDTH_PX`] and [`MAX_WIDTH_PX`].
pub(super) fn width_px(value: &str) -> Result<f32, String> {
    let px: f32 = value
        .parse()
        .map_err(|_| format!("trail-width `{value}`: give pixels"))?;
    if !(MIN_WIDTH_PX..=MAX_WIDTH_PX).contains(&px) {
        return Err(format!(
            "trail-width {px} is not within {MIN_WIDTH_PX} to {MAX_WIDTH_PX} px"
        ));
    }
    Ok(px)
}

/// A trail length, as `trail-secs` takes it: seconds within [`MIN_SECS`] and [`MAX_SECS`].
pub(super) fn secs(value: &str) -> Result<f64, String> {
    let secs: f64 = value
        .parse()
        .map_err(|_| format!("trail-secs `{value}`: give seconds"))?;
    if !(MIN_SECS..=MAX_SECS).contains(&secs) {
        return Err(format!(
            "trail-secs {secs} is not within {MIN_SECS} to {MAX_SECS} s"
        ));
    }
    Ok(secs)
}

/// Where an avatar was, each with the real time it was there at, oldest first, at body height.
#[derive(Debug, Default)]
pub(super) struct Trail(VecDeque<(f64, Vec3)>);

impl Trail {
    /// Take in the avatar's root at `now` (real seconds) and forget what is older than `secs`, or
    /// all of it past a jump ([`JUMP_M`]).
    pub(super) fn sample(&mut self, now: f64, root: Vec3, secs: f64) {
        let at = root + Vec3::Y * BODY_CENTRE_M;
        if self
            .0
            .back()
            .is_some_and(|(_, last)| last.distance(at) > JUMP_M)
        {
            self.0.clear();
        }
        self.0.push_back((now, at));
        while self.0.front().is_some_and(|(at, _)| *at < now - secs) {
            self.0.pop_front();
        }
    }

    pub(super) fn points(&self) -> impl Iterator<Item = Vec3> + '_ {
        self.0.iter().map(|(_, at)| *at)
    }

    pub(super) fn clear(&mut self) {
        self.0.clear();
    }
}

/// The two trails of a run.
#[derive(Debug, Default)]
pub(super) struct Trails {
    /// Where the ghost was drawn, from the first state that reached it.
    pub(super) ghost: Trail,
    /// Where the player's own avatar was.
    pub(super) own: Trail,
}

impl Trails {
    pub(super) fn clear(&mut self) {
        self.ghost.clear();
        self.own.clear();
    }
}

/// Sample both trails while they are on, after the frame's poses are placed.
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
        run.trails.own.sample(now, transform.translation(), secs);
    }
    // drawn once a state reached it
    if let Ok((transform, timeline)) = ghosts.get(run.ghost) {
        if timeline.probe().t_play.is_some() {
            run.trails.ghost.sample(now, transform.translation(), secs);
        }
    }
}

/// Whether the trails are drawn: only then are they styled and drawn.
pub(super) fn drawn(replica: Res<SelfReplica>) -> bool {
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
    gizmos.linestrip(run.trails.own.points(), css::AQUA);
    gizmos.linestrip(run.trails.ghost.points(), css::YELLOW);
}

#[cfg(test)]
mod tests {
    use super::*;

    /// a trail keeps the last `secs` of roots, at body height, oldest first; a shorter length
    /// takes effect with the next sample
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

        // a teleport: the trail starts over where it lands
        trail.sample(4.5, Vec3::X * 40.0, 0.5);
        let kept: Vec<f32> = trail.points().map(|at| at.x).collect();
        assert_eq!(kept, vec![40.0]);
        trail.clear();
        assert!(trail.points().next().is_none());
    }

    /// the trails start 4 px wide and 3 s long; a width or a length out of its range, or not a
    /// number, is refused
    #[test]
    fn the_style_defaults_and_its_ranges() {
        assert_eq!(
            TrailStyle::default(),
            TrailStyle {
                width_px: 4.0,
                secs: 3.0
            }
        );
        assert_eq!(width_px("8"), Ok(8.0));
        assert_eq!(width_px("1"), Ok(1.0));
        assert_eq!(width_px("32"), Ok(32.0));
        for refused in ["0.5", "33", "-4", "NaN", "inf", "wide"] {
            assert!(width_px(refused).is_err(), "{refused}");
        }
        assert_eq!(secs("10"), Ok(10.0));
        assert_eq!(secs("0.1"), Ok(0.1));
        for refused in ["0", "0.05", "31", "NaN", "long"] {
            assert!(secs(refused).is_err(), "{refused}");
        }
        let config = gizmo_config(6.0);
        assert_eq!(config.line.width, 6.0);
        assert_eq!(config.depth_bias, -1.0);
    }
}
