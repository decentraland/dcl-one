//! Moves each avatar's flight past its newest state
//! ([`Flight`](crate::remote_timeline::flight::Flight)) through the scenes' colliders.
//!
//! A flight is swept a leg at a time, [`LEG_SECS`] ahead of where it is drawn: the capsule is
//! moved along the leg's chord as the local player's is ([`slide_avatar`]). A leg that meets
//! nothing is drawn on the arc, and one that meets something along the way the capsule took. So a
//! flight costs some ten sweeps a second and not one a frame, and one that waits for its turn
//! has the rest of its leg to wait in.

use bevy::{ecs::entity::EntityHashMap, math::DVec3, platform::collections::HashSet, prelude::*};
use common::{dynamics::MAX_GROUND_INCLINE, token_bucket::TokenBucket};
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
/// The sweeps the flights make in a second at most, over every avatar, and the most at once: some
/// twenty flights together are swept in time from 30 frames a second up.
const SWEEPS_PER_SEC: f64 = 300.0;
const SWEEPS_AT_ONCE: f64 = 10.0;
/// How often the capsule of a flight is moved out of the colliders it starts in: once for each
/// surface a corner has.
const PUSH_OUTS: usize = 3;
/// How far the capsule is tried along the flight's pull, m, to see whether what it met holds it.
const HOLD_PROBE: f32 = 0.01;
/// Closer than this to its arc, m, a flight is on it.
const ON_THE_ARC: f32 = 0.001;

/// The sweeps left to the flights of every avatar.
pub(super) struct SweepBudget(TokenBucket);

impl Default for SweepBudget {
    fn default() -> Self {
        Self(TokenBucket::new(SWEEPS_PER_SEC, SWEEPS_AT_ONCE))
    }
}

/// One avatar's flight as it was swept.
#[derive(Default)]
pub(super) struct FlightSweep {
    /// Where the flight starts and how far it goes: one that starts and goes the same is the same
    /// flight, whatever else of the path changed.
    from: Vec3,
    whole: Vec3,
    /// How long it had flown when it was last drawn, seconds.
    seen: f64,
    /// The colliders the capsule starts so deep in that nothing tells the way out, by scene,
    /// while it has not left them.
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
/// whether the avatar stands there. The flights not swept yet go first, and then the ones whose
/// last leg began the longest ago; one whose turn does not come by the end of its leg waits there.
/// Only before its first leg is swept, for a few frames in a crowd, is a flight drawn with nothing
/// in its way.
///
/// A flight ends before it goes on over a scene whose colliders are not here
/// ([`ParcelScenes::solid_at`]).
pub(super) fn sweep_remote_flights(
    mut timelines: Query<(Entity, &mut RemoteTimeline)>,
    mut scenes: Query<(Entity, &mut SceneColliderData)>,
    parcels: ParcelScenes,
    mut budget: Local<SweepBudget>,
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
            let swept = sweep.leg.until > 0.0;
            let since = if swept {
                ahead - sweep.leg.since
            } else {
                f64::INFINITY
            };
            waiting.push((since, avatar));
        }
    }
    waiting.sort_by(|a, b| b.0.total_cmp(&a.0));

    let now = real.elapsed_secs_f64();
    for (_, avatar) in waiting {
        if !budget.0.has_token(now) {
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
        let pull = timeline.accelerations.pull();
        let (ahead, so_far) = (run_on.ahead, run_on.so_far);
        let drawn = so_far + timeline.blocked;
        let sweep = &mut timeline.flight;
        let origin = run_on.from.as_dvec3();
        let first = sweep.leg.until == 0.0;
        let behind = !first && ahead > sweep.leg.until;
        // The first leg starts where the flight does, whenever its turn came. A position off the
        // wire can be a little inside the floor or a wall: the capsule goes from beside it, and is
        // drawn from where it was, so as not to jump out.
        let (mut since, mut start, mut off, mut drawn_from) = if first {
            let out = out_of_colliders(&mut scenes, origin);
            let from = origin + out.as_dvec3();
            sweep.started_in = scenes
                .iter_mut()
                .filter(|(_, colliders)| colliders.reaches_avatar(from))
                .map(|(scene, mut colliders)| (scene, colliders.avatar_overlaps(from)))
                .filter(|(_, overlapped)| !overlapped.is_empty())
                .collect();
            (0.0, out, out, Vec3::ZERO)
        } else if behind {
            let leg = sweep.leg;
            (leg.until, leg.end, leg.off, leg.end)
        } else {
            (ahead, drawn, sweep.leg.off, drawn)
        };
        // One leg, or as many as bring a flight that is behind up to the playhead: a state that
        // came late starts it far back, and one chord over all that time would leave the arc.
        loop {
            let until = since + LEG_SECS;
            let flown = |ahead| timeline.sampler.flown(&timeline.buffer, ahead);
            let (Some(arc_since), Some(arc_until)) = (flown(since), flown(until)) else {
                break;
            };
            let by = arc_until + off - start;
            if !parcels.solid_at(run_on.from + start + by) {
                // one that waited for its first leg was drawn on the arc
                let waited = first && since == 0.0 && ahead < LEG_SECS;
                let start = if waited { so_far } else { drawn_from };
                let midway = !first && since == ahead;
                sweep.leg = Leg {
                    since,
                    until,
                    start,
                    end: if midway { sweep.leg.end } else { start },
                    off,
                    clear: false,
                    end_of_flight: Some(Stop::Obstacle),
                };
                break;
            }
            let swept = fly(
                &mut scenes,
                origin + start.as_dvec3(),
                by,
                (acceleration, pull),
                &mut sweep.started_in,
            );
            for _ in 0..swept.sweeps {
                budget.0.try_spend(now);
            }
            let end = start + swept.moved;
            if swept.met {
                off = end - arc_until;
            }
            sweep.leg = Leg {
                since,
                until,
                start: drawn_from,
                end,
                off,
                clear: !swept.met && (arc_since + off).distance(drawn_from) < ON_THE_ARC,
                end_of_flight: swept.stop,
            };
            let caught_up = until > ahead || until >= FLIGHT_HALTED_SECS;
            if caught_up || swept.stop.is_some() || !budget.0.has_token(now) {
                break;
            }
            (since, start, drawn_from) = (until, end, end);
        }
        // One that waited at the end of its leg goes on from there, not in one frame. After several
        // legs the straight way to where they got to cuts their corners: with something in it, as
        // after a long frame past the edge of a wall, the last leg is drawn as it was swept.
        if behind && (sweep.leg.until > ahead || sweep.leg.end_of_flight.is_some()) {
            let leg = sweep.leg;
            let one_leg = leg.start.distance(drawn) < ON_THE_ARC;
            let straight = one_leg || {
                let way = fly(
                    &mut scenes,
                    origin + drawn.as_dvec3(),
                    leg.end - drawn,
                    (acceleration, pull),
                    &mut sweep.started_in,
                );
                for _ in 0..way.sweeps {
                    budget.0.try_spend(now);
                }
                (drawn + way.moved).distance(leg.end) < HOLD_PROBE
            };
            if straight {
                sweep.leg = Leg {
                    since: ahead,
                    until: ahead + LEG_SECS,
                    start: drawn,
                    clear: false,
                    ..leg
                };
            }
        }
        timeline.blocked = sweep.leg.at(ahead, so_far) - so_far;
    }
}

/// How far the capsule at `from` is to move to be beside the colliders it is in. One across its
/// centre line does not say which way is out and is left.
fn out_of_colliders(scenes: &mut Query<(Entity, &mut SceneColliderData)>, from: DVec3) -> Vec3 {
    let mut at = from;
    for _ in 0..PUSH_OUTS {
        let mut out = DVec3::ZERO;
        for (_, mut colliders) in scenes.iter_mut() {
            if !colliders.reaches_avatar(at) {
                continue;
            }
            let (least, greatest) = colliders.avatar_constraints(at);
            for push in [least, greatest] {
                out += DVec3::select(push.is_finite_mask(), push, DVec3::ZERO);
            }
        }
        if out == DVec3::ZERO {
            break;
        }
        at += out;
    }
    (at - from).as_vec3()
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
/// `started_in` are the colliders the flight started deep in ([`out_of_colliders`]). They are not
/// in its way until it has left them, but can hold it.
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
    let along = pull.unwrap_or(acceleration).normalize_or_zero();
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
