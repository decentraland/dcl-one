//! Two trails drawn while `/self_replica trails on`, to compare by eye the path another player sees
//! with the path the player took: where the ghost was drawn (yellow) and where the player's own
//! avatar was (cyan), each sampled every frame over the same last seconds, at body height. They
//! are drawn over everything, at a width of their own ([`TrailGizmos`]), apart from the ghost's
//! trajectory under `gizmos`. A trail is cut where its avatar jumped rather than walked, and drawn
//! on from there: the player's where it was teleported, the ghost's where its pose snapped.

use std::{collections::VecDeque, ops::RangeInclusive};

use bevy::{color::palettes::css, prelude::*};
use common::structs::{OutOfWorld, PlayerTeleported, PrimaryUser};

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
/// The trails' length, seconds, as the command and the panel take it.
pub(super) const SECS: RangeInclusive<f64> = 0.1..=30.0;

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

/// A trail width, as `trail-width` takes it: pixels within [`WIDTH_PX`].
pub(super) fn width_px(value: &str) -> Result<f32, String> {
    number("trail-width", value, WIDTH_PX).map(|px| px as f32)
}

/// A trail length, as `trail-secs` takes it: seconds within [`SECS`].
pub(super) fn secs(value: &str) -> Result<f64, String> {
    number("trail-secs", value, SECS)
}

/// One place an avatar was, at body height.
#[derive(Debug, Clone, Copy)]
struct Sample {
    /// Real seconds.
    now: f64,
    at: Vec3,
    /// The avatar jumped here: the trail is cut before it.
    cut: bool,
}

/// Where an avatar was, each with the real time it was there at, oldest first, at body height.
#[derive(Debug, Default)]
pub(super) struct Trail(VecDeque<Sample>);

impl Trail {
    /// Take in the avatar's root at `now` (real seconds), cut from what came before if the avatar
    /// `jumped` there, and forget what is older than `secs`.
    pub(super) fn sample(&mut self, now: f64, root: Vec3, secs: f64, jumped: bool) {
        self.0.push_back(Sample {
            now,
            at: root + Vec3::Y * BODY_CENTRE_M,
            cut: jumped,
        });
        while self.0.front().is_some_and(|sample| sample.now < now - secs) {
            self.0.pop_front();
        }
    }

    #[cfg(test)]
    pub(super) fn points(&self) -> impl Iterator<Item = Vec3> + '_ {
        self.0.iter().map(|sample| sample.at)
    }

    /// The trail's pieces between its cuts, oldest first, each drawn as one line.
    pub(super) fn strips(&self) -> impl Iterator<Item = impl Iterator<Item = Vec3> + '_> + '_ {
        let mut starts: Vec<usize> = (0..self.0.len())
            .filter(|&i| i == 0 || self.0[i].cut)
            .collect();
        starts.push(self.0.len());
        (1..starts.len()).map(move |i| {
            self.0
                .range(starts[i - 1]..starts[i])
                .map(|sample| sample.at)
        })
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
    pub(super) player: Trail,
    /// The ghost's pose snaps as of its last sample: one more is a jump.
    ghost_snaps: Option<u64>,
}

impl Trails {
    pub(super) fn clear(&mut self) {
        self.ghost.clear();
        self.player.clear();
    }
}

/// Sample both trails while they are on, after the frame's poses are placed. The player's is cut
/// where it was teleported: from the frame a teleport takes it out of the world (`OutOfWorld`, set
/// in the frame it moves) until it is placed back, and where a move announces a teleport
/// (`PlayerTeleported`). The ghost's is cut where its pose snapped, as its playback counts snaps:
/// with the playback's springs off every correction snaps, so the ghost's trail is cut at each.
pub(super) fn sample_trails(
    mut replica: ResMut<SelfReplica>,
    ghosts: Query<(&GlobalTransform, &RemoteTimeline), With<SelfReplicaGhost>>,
    player: Query<(&GlobalTransform, Has<OutOfWorld>), With<PrimaryUser>>,
    mut teleports: EventReader<PlayerTeleported>,
    real: Res<Time<Real>>,
) {
    let teleported = teleports.read().count() > 0;
    let SelfReplica { run, view, .. } = &mut *replica;
    let Some(run) = run.as_mut() else {
        return;
    };
    if !view.trails {
        return;
    }
    let now = real.elapsed_secs_f64();
    let secs = view.trail.secs;
    if let Ok((transform, out_of_world)) = player.single() {
        run.trails.player.sample(
            now,
            transform.translation(),
            secs,
            teleported || out_of_world,
        );
    }
    // drawn once a state reached it
    if let Ok((transform, timeline)) = ghosts.get(run.ghost) {
        if timeline.probe().t_play.is_some() {
            let snaps = timeline.snaps();
            let snapped = run.trails.ghost_snaps.is_some_and(|last| last != snaps);
            run.trails.ghost_snaps = Some(snaps);
            run.trails
                .ghost
                .sample(now, transform.translation(), secs, snapped);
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
        for strip in trail.strips() {
            gizmos.linestrip(strip, colour);
        }
    }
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
            trail.sample(now, Vec3::X * now as f32, DEFAULT_SECS, false);
        }
        let kept: Vec<Vec3> = trail.points().collect();
        assert_eq!(kept.len(), 13, "{kept:?}");
        assert_eq!(kept[0], Vec3::new(1.0, BODY_CENTRE_M, 0.0));
        assert_eq!(*kept.last().unwrap(), Vec3::new(4.0, BODY_CENTRE_M, 0.0));

        trail.sample(4.25, Vec3::X * 4.25, 0.5, false);
        let kept: Vec<f32> = trail.points().map(|at| at.x).collect();
        assert_eq!(kept, vec![3.75, 4.0, 4.25]);
        trail.clear();
        assert!(trail.points().next().is_none());
    }

    /// a jump cuts the trail: the line goes on from where the avatar landed, not across the
    /// jump, and what came before stays until it is older than the trail's length
    #[test]
    fn a_jump_cuts_the_trail_into_strips() {
        let mut trail = Trail::default();
        let strips = |trail: &Trail| -> Vec<Vec<f32>> {
            trail
                .strips()
                .map(|strip| strip.map(|at| at.x).collect())
                .collect()
        };
        assert!(strips(&trail).is_empty());
        trail.sample(0.0, Vec3::ZERO, 1.0, false);
        trail.sample(0.25, Vec3::X, 1.0, false);
        trail.sample(0.5, Vec3::X * 3.0, 1.0, true);
        trail.sample(0.75, Vec3::X * 4.0, 1.0, false);
        assert_eq!(strips(&trail), vec![vec![0.0, 1.0], vec![3.0, 4.0]]);
        // a long step that is no jump is a line
        trail.sample(1.0, Vec3::X * 40.0, 1.0, false);
        assert_eq!(strips(&trail), vec![vec![0.0, 1.0], vec![3.0, 4.0, 40.0]]);
        // the piece before the cut grows old and goes
        trail.sample(1.5, Vec3::X * 41.0, 1.0, false);
        assert_eq!(strips(&trail), vec![vec![3.0, 4.0, 40.0, 41.0]]);
    }

    /// a width or a length out of its range, or not a number, is refused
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
        for refused in ["0", "0.05", "31", "NaN", "long"] {
            assert!(secs(refused).is_err(), "{refused}");
        }
    }
}
