//! Moves each avatar's flight past its newest state
//! ([`Flight`](crate::remote_timeline::flight::Flight)) through the scenes' colliders.
//!
//! A flight is swept a leg at a time, [`LEG_SECS`] ahead of where it is drawn: the capsule is
//! moved along the leg's chord as the local player's is ([`slide_avatar`]). A leg that meets
//! nothing is drawn on the arc, and one that meets something along the way the capsule took. So a
//! flight costs some ten sweeps a second and not one a frame, and one that waits for its turn
//! has the rest of its leg to wait in.

use bevy::{ecs::entity::EntityHashMap, math::DVec3, platform::collections::HashSet, prelude::*};
use common::dynamics::MAX_GROUND_INCLINE;
use scene_runner::update_world::mesh_collider::{slide_avatar, ColliderId, SceneColliderData};

use super::{ParcelScenes, RemoteTimeline};
use crate::remote_timeline::flight::FLIGHT_HALTED_SECS;

/// How far ahead of the playhead a leg is swept, seconds. An arc leaves its chord by an eighth of
/// its acceleration times the square of this at most, and away from where it accelerates to:
/// 11 cm at 40 m/s².
const LEG_SECS: f64 = 0.15;
/// The next leg is swept from this long before the end of the one drawn, seconds, so a crowd has
/// a few frames to take turns in.
const LEG_LEAD_SECS: f64 = 0.5 * LEG_SECS;
/// The sweeps the flights make in a second at most, over every avatar, and the most in one frame,
/// however long: some twenty flights at once are swept in time from 30 frames a second up.
const SWEEPS_PER_SEC: f64 = 300.0;
const SWEEPS_PER_FRAME: usize = 10;
/// How far the capsule is tried along the flight's pull, m, to see whether what it met holds it.
const HOLD_PROBE: f32 = 0.01;
/// Closer than this to its arc, m, a flight is on it.
const ON_THE_ARC: f32 = 0.001;

/// One avatar's flight as it was swept.
#[derive(Default)]
pub(super) struct FlightSweep {
    /// Where the flight starts and how far it goes: one that starts and goes the same is the same
    /// flight, whatever else of the path changed.
    from: Vec3,
    whole: Vec3,
    /// How long it had flown when it was last drawn, seconds.
    seen: f64,
    /// The colliders the capsule starts in, by scene, while it has not left them.
    started_in: EntityHashMap<HashSet<ColliderId>>,
    leg: Leg,
}

/// The newest stretch swept, in seconds past the newest state and metres from it.
#[derive(Clone, Copy, Default)]
struct Leg {
    since: f64,
    until: f64,
    start: Vec3,
    end: Vec3,
    /// How far off its arc the flight is from this leg on.
    off: Vec3,
    /// Nothing was in the way: the leg is drawn on the arc.
    clear: bool,
    end_of_flight: Option<Stop>,
}

/// What a flight ended against.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Stop {
    /// It carries the avatar, as the ground does.
    Ground,
    Obstacle,
}

impl Leg {
    /// Where the avatar is drawn `ahead` seconds on, `arc` being where the flight alone is then.
    fn at(&self, ahead: f64, arc: Vec3) -> Vec3 {
        if self.until <= self.since {
            return arc;
        }
        if self.clear && ahead <= self.until {
            return arc + self.off;
        }
        let share = ((ahead - self.since) / (self.until - self.since)).clamp(0.0, 1.0);
        self.start.lerp(self.end, share as f32)
    }

    /// Whether the next leg is to be swept.
    fn ends(&self, ahead: f64) -> bool {
        self.end_of_flight.is_none()
            && self.until < FLIGHT_HALTED_SECS
            && ahead >= self.until - LEG_LEAD_SECS
    }
}

/// Moves each flight through the colliders: where it is drawn, whether it is held there and
/// whether the avatar stands there. The flights that have flown furthest since their last leg
/// began go first; one whose turn does not come by the end of its leg waits there. Only before
/// its first leg is swept, for a few frames in a crowd, is a flight drawn with nothing in its way.
///
/// A flight ends before it goes on over a scene whose colliders are not here
/// ([`ParcelScenes::solid_at`]).
pub(super) fn sweep_remote_flights(
    mut timelines: Query<(Entity, &mut RemoteTimeline)>,
    mut scenes: Query<(Entity, &mut SceneColliderData)>,
    parcels: ParcelScenes,
    real: Res<Time<Real>>,
) {
    let mut waiting = Vec::new();
    for (avatar, timeline) in timelines.iter_mut() {
        let timeline = timeline.into_inner();
        timeline.held = false;
        timeline.landed = false;
        let Some(run_on) = timeline
            .run_on()
            .filter(|run_on| run_on.acceleration.is_some())
        else {
            continue;
        };
        let (ahead, sweep) = (run_on.ahead, &mut timeline.flight);
        if (sweep.from, sweep.whole) != (run_on.from, run_on.whole) || ahead < sweep.seen {
            *sweep = FlightSweep {
                from: run_on.from,
                whole: run_on.whole,
                ..default()
            };
        }
        sweep.seen = ahead;
        timeline.blocked = sweep.leg.at(ahead, run_on.so_far) - run_on.so_far;
        if ahead >= sweep.leg.until {
            timeline.held = sweep.leg.end_of_flight.is_some();
            timeline.landed = sweep.leg.end_of_flight == Some(Stop::Ground);
        }
        if sweep.leg.ends(ahead) {
            waiting.push((run_on.so_far.distance(sweep.leg.start), avatar));
        }
    }
    waiting.sort_by(|a, b| b.0.total_cmp(&a.0));

    let sweeps = (SWEEPS_PER_SEC * real.delta_secs_f64()).ceil() as usize;
    let mut sweeps = sweeps.clamp(1, SWEEPS_PER_FRAME);
    for (_, avatar) in waiting {
        if sweeps == 0 {
            break;
        }
        let Ok((_, timeline)) = timelines.get_mut(avatar) else {
            continue;
        };
        let timeline = timeline.into_inner();
        let Some(run_on) = timeline.run_on() else {
            continue;
        };
        let Some(acceleration) = run_on.acceleration else {
            continue;
        };
        let until = run_on.ahead + LEG_SECS;
        let Some(arc_until) = timeline.sampler.flown(&timeline.buffer, until) else {
            continue;
        };
        let pull = timeline.accelerations.pull();
        let sweep = &mut timeline.flight;
        let origin = run_on.from.as_dvec3();
        let first = sweep.leg.until == 0.0;
        if first {
            sweep.started_in = scenes
                .iter_mut()
                .filter(|(_, colliders)| colliders.reaches_avatar(origin))
                .map(|(scene, mut colliders)| (scene, colliders.avatar_overlaps(origin)))
                .filter(|(_, overlapped)| !overlapped.is_empty())
                .collect();
        }
        // The first leg starts where the flight does, whenever its turn came.
        let (since, start) = if first {
            (0.0, Vec3::ZERO)
        } else {
            (run_on.ahead, run_on.so_far + timeline.blocked)
        };
        let off = sweep.leg.off;
        let by = arc_until + off - start;
        if !parcels.solid_at(run_on.from + start + by) {
            sweep.leg = Leg {
                since: run_on.ahead,
                until,
                start,
                end: if first { start } else { sweep.leg.end },
                off,
                clear: false,
                end_of_flight: Some(Stop::Obstacle),
            };
            continue;
        }
        let swept = fly(
            &mut scenes,
            origin + start.as_dvec3(),
            by,
            (acceleration, pull),
            &mut sweep.started_in,
        );
        sweeps = sweeps.saturating_sub(swept.sweeps);
        let end = start + swept.moved;
        let arc_since = if first { Vec3::ZERO } else { run_on.so_far };
        sweep.leg = Leg {
            since,
            until,
            start,
            end,
            off: if swept.met { end - arc_until } else { off },
            clear: !swept.met && (arc_since + off).distance(start) < ON_THE_ARC,
            end_of_flight: swept.stop,
        };
        timeline.blocked = sweep.leg.at(run_on.ahead, run_on.so_far) - run_on.so_far;
    }
}

/// How far a capsule got along a leg.
struct Swept {
    moved: Vec3,
    met: bool,
    stop: Option<Stop>,
    sweeps: usize,
}

/// Moves the capsule of a flight at `acceleration` by `by` from `from`.
///
/// What it meets turns the move, as it turns the local player's. A flight ends against a collider
/// that keeps it from going where it is pulled: that is the ground of a jump, whichever way the
/// scene pulls, and a wall is not. `pull` is what this avatar's states showed so far on average;
/// with it known what the player steers now does not make a wall the ground. Without, the
/// flight's own acceleration stands for it. An even flight ends at the first collider it meets,
/// which is the ground when it holds against the pull.
///
/// `started_in` are the colliders the flight started in. They are not in its way until it has
/// left them, but can hold it: a position off the wire can be inside the floor the avatar was
/// about to land on.
fn fly(
    scenes: &mut Query<(Entity, &mut SceneColliderData)>,
    from: DVec3,
    by: Vec3,
    (acceleration, pull): (Vec3, Option<Vec3>),
    started_in: &mut EntityHashMap<HashSet<ColliderId>>,
) -> Swept {
    started_in.retain(|scene, ids| {
        let Ok((_, mut colliders)) = scenes.get_mut(*scene) else {
            return false;
        };
        let overlapped = colliders.avatar_overlaps(from);
        ids.retain(|id| overlapped.contains(id));
        !ids.is_empty()
    });
    let left_out = &*started_in;
    let (end, _, turns) = slide_avatar(scenes, from, by.as_dvec3(), 1.0, |scene| {
        left_out.get(&scene).into_iter().flatten().collect()
    });
    let mut moved = (end - from).as_vec3();
    // The world's floor stops an avatar where no collider does, as it stops the local player.
    let world_floor = -from.y as f32;
    let on_world_floor = by.y < 0.0 && moved.y <= world_floor;
    if on_world_floor {
        moved.y = world_floor;
    }
    let met = turns > 1 || on_world_floor;
    let even = acceleration == Vec3::ZERO;
    let mut swept = Swept {
        moved,
        met,
        stop: (even && met).then_some(Stop::Obstacle),
        sweeps: 1,
    };
    let along = pull
        .filter(|pull| even || pull.dot(acceleration) > 0.0)
        .unwrap_or(acceleration)
        .normalize_or_zero();
    let may_hold = met || (!even && !started_in.is_empty());
    if !may_hold || along == Vec3::ZERO || (!even && by.dot(along) < 0.0) {
        return swept;
    }
    let probe = along * HOLD_PROBE;
    let at = from + moved.as_dvec3();
    let (_, left, _) = slide_avatar(scenes, at, probe.as_dvec3(), 1.0, |_| HashSet::new());
    swept.sweeps = 2;
    let mut left = left.as_vec3();
    if on_world_floor {
        left.y = left.y.max(0.0);
    }
    // What a surface as steep as the steepest ground leaves of a move straight onto it.
    let steepest = MAX_GROUND_INCLINE.sin().powi(2);
    if left.dot(along) <= steepest * HOLD_PROBE {
        swept.stop = Some(Stop::Ground);
    }
    swept
}
