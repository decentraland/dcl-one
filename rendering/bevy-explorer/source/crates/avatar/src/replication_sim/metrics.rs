//! How closely the observer's avatar follows the source's, from a [`Recording`] alone.
//!
//! The observer shows the source late, so the two are compared after a shift: the latency `L` is
//! the shift that best lines the observer's positions up with the source's while it moves (the
//! smallest median distance over shifts up to [`MAX_LATENCY`]). Every other measure compares the
//! observer at `t` with the source at `t - L`.

use std::collections::BTreeMap;

use bevy::math::Vec3;

use super::{
    rig::{Recording, Sample},
    Clip,
};

/// The longest latency searched, seconds.
const MAX_LATENCY: f64 = 1.5;
const LATENCY_STEP: f64 = 0.005;
/// The source moves for the latency search at this speed or more, m/s.
const MOVING: f32 = 0.5;
/// Observer frames this soon after the avatar is placed are left out, seconds.
const SETTLE: f64 = 0.25;
/// A clip change of the source leaves the frames this close to it out of the clip match, seconds.
const CHANGE_WINDOW: f64 = 0.1;
/// A clip change of the observer matches one of the source's to the same clip, past `L`, within
/// this; each change matches at most one, nearest pairs first.
const CHANGE_SEARCH: f64 = 1.0;
/// A frame's jump is a step larger than this, metres, or than three frames at the source's top
/// speed.
const JERK_STEP: f32 = 0.3;
/// A frame's lurch: the frame off the straight line between its neighbours, as of its own time,
/// by more than this, metres. It is a distance on screen, so the same pop counts at any frame
/// rate; at 60 frames a second it is the 15 m/s change of velocity from one frame to the next.
const JERK_DEVIATION: f32 = 0.125;
/// A frame's turn beyond this, degrees.
const JERK_TURN: f32 = 45.0;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Metrics {
    /// The observer's lag behind the source, ms.
    pub latency_ms: f64,
    /// `latency_ms` less the Pulse path's mean network delay over both hops, ms: the sender's
    /// spacing of its sends, the wait for the server's tick, and the receiver's own buffering and
    /// interpolation. `None` when the source never moves.
    pub latency_past_network_ms: Option<f64>,
    /// Distance between the observer and the shifted source, cm.
    pub pos_p50_cm: f32,
    pub pos_p95_cm: f32,
    pub pos_max_cm: f32,
    /// Difference of facing, degrees.
    pub yaw_p95_deg: f32,
    /// Difference of the highest point reached, cm.
    pub peak_cm: f32,
    /// Frames whose step, velocity change or turn no smooth motion makes.
    pub jerks: usize,
    /// Share of frames whose dominant clip is the shifted source's, away from its clip changes.
    pub clip_match: f32,
    /// Total variation distance between the two sides' clip weights.
    pub weights_p50: f32,
    pub weights_p95: f32,
    /// The largest gap between a clip change on the observer and the source's, past `L`, ms.
    pub anim_offset_ms: f64,
    /// Clip changes of the source the observer never made.
    pub missed_changes: usize,
    /// Clip changes of the observer that match none of the source's: a clip that flickers.
    pub extra_changes: usize,
}

/// The value at quantile `q` of `values`, nearest rank; zero for none.
fn quantile(values: &mut [f32], q: f32) -> f32 {
    if values.is_empty() {
        return 0.0;
    }
    values.sort_by(f32::total_cmp);
    let rank = ((q * values.len() as f32).ceil() as usize).clamp(1, values.len());
    values[rank - 1]
}

/// The source's position at `t`, between its frames.
fn source_pos(source: &[Sample], t: f64) -> Vec3 {
    let i = source.partition_point(|s| s.t <= t);
    match (i.checked_sub(1).map(|i| &source[i]), source.get(i)) {
        (Some(a), Some(b)) => a.pos.lerp(b.pos, ((t - a.t) / (b.t - a.t)) as f32),
        (Some(a), None) => a.pos,
        (None, Some(b)) => b.pos,
        (None, None) => Vec3::ZERO,
    }
}

/// The source's frame at `t`: the last at or before it.
fn source_at(source: &[Sample], t: f64) -> &Sample {
    let i = source.partition_point(|s| s.t <= t);
    &source[i.saturating_sub(1)]
}

fn source_speed(source: &[Sample], t: f64) -> f32 {
    let dt = 1.0 / 60.0;
    (source_pos(source, t + dt) - source_pos(source, t)).length() / dt as f32
}

/// Signed difference of two angles in radians, as degrees in `(-180, 180]`.
fn angle_deg(a: f32, b: f32) -> f32 {
    let d = (a - b).to_degrees().rem_euclid(360.0);
    if d > 180.0 {
        d - 360.0
    } else {
        d
    }
}

fn weights_distance(a: &BTreeMap<Clip, f32>, b: &BTreeMap<Clip, f32>) -> f32 {
    Clip::ALL
        .iter()
        .map(|clip| (a.get(clip).unwrap_or(&0.0) - b.get(clip).unwrap_or(&0.0)).abs())
        .sum::<f32>()
        / 2.0
}

/// When the dominant clip changes, and to which.
fn changes(samples: &[&Sample]) -> Vec<(f64, Clip)> {
    samples
        .windows(2)
        .filter_map(|w| {
            let now = w[1].dominant()?;
            (w[0].dominant() != Some(now)).then_some((w[1].t, now))
        })
        .collect()
}

pub fn measure(recording: &Recording) -> Metrics {
    let source = &recording.source;
    let Some(placed) = recording.observer.first().map(|s| s.t) else {
        panic!("the observer never placed the avatar");
    };
    let observer: Vec<&Sample> = recording
        .observer
        .iter()
        .filter(|s| s.t >= placed + SETTLE)
        .collect();

    // the latency: the shift that lines up the moving stretches best
    let mut best: Option<(f64, f32)> = None;
    for step in 0..=(MAX_LATENCY / LATENCY_STEP) as usize {
        let shift = step as f64 * LATENCY_STEP;
        let mut gaps: Vec<f32> = observer
            .iter()
            .filter(|o| source_speed(source, o.t - shift) >= MOVING)
            .map(|o| (o.pos - source_pos(source, o.t - shift)).length())
            .collect();
        if gaps.len() < 10 {
            continue;
        }
        let median = quantile(&mut gaps, 0.5);
        if best.is_none_or(|(_, b)| median < b) {
            best = Some((shift, median));
        }
    }
    let latency = best.map_or(recording.path_delay, |(shift, _)| shift);

    let mut pos = Vec::new();
    let mut yaw = Vec::new();
    let mut weights = Vec::new();
    let (mut matched, mut compared) = (0usize, 0usize);
    let source_changes = changes(&source.iter().collect::<Vec<_>>());
    for o in &observer {
        let s_t = o.t - latency;
        let s = source_at(source, s_t);
        pos.push((o.pos - source_pos(source, s_t)).length() * 100.0);
        yaw.push(angle_deg(o.yaw, s.yaw).abs());
        weights.push(weights_distance(&o.weights, &s.weights));
        let near_change = source_changes
            .iter()
            .any(|(t, _)| (t - s_t).abs() <= CHANGE_WINDOW);
        if !near_change {
            compared += 1;
            matched += usize::from(o.dominant() == s.dominant());
        }
    }

    // each clip change of the source, made by the observer: one to one, nearest pairs first
    let observer_changes = changes(&observer);
    let first = observer.first().map_or(f64::INFINITY, |o| o.t - latency);
    let source_changes: Vec<(f64, Clip)> = source_changes
        .into_iter()
        .filter(|(t, _)| *t > first)
        .collect();
    let mut pairs: Vec<(f64, usize, usize)> = source_changes
        .iter()
        .enumerate()
        .flat_map(|(i, (t, clip))| {
            observer_changes
                .iter()
                .enumerate()
                .filter(move |(_, (_, o_clip))| o_clip == clip)
                .map(move |(j, (o_t, _))| (o_t - t - latency, i, j))
        })
        .filter(|(gap, _, _)| gap.abs() <= CHANGE_SEARCH)
        .collect();
    pairs.sort_by(|a, b| a.0.abs().total_cmp(&b.0.abs()));
    let mut source_matched = vec![false; source_changes.len()];
    let mut observer_matched = vec![false; observer_changes.len()];
    let mut anim_offset_ms: f64 = 0.0;
    for (gap, i, j) in pairs {
        if source_matched[i] || observer_matched[j] {
            continue;
        }
        source_matched[i] = true;
        observer_matched[j] = true;
        if gap.abs() * 1000.0 > anim_offset_ms.abs() {
            anim_offset_ms = gap * 1000.0;
        }
    }
    let missed_changes = source_matched.iter().filter(|m| !**m).count();
    let extra_changes = observer_matched.iter().filter(|m| !**m).count();

    // frames no smooth motion makes
    let top_speed = source
        .windows(2)
        .map(|w| (w[1].pos - w[0].pos).length() / (w[1].t - w[0].t) as f32)
        .fold(0.0, f32::max);
    let mut jerks = 0;
    for (i, w) in observer.windows(2).enumerate() {
        let dt = (w[1].t - w[0].t) as f32;
        let step = w[1].pos - w[0].pos;
        let jumped = step.length() > JERK_STEP.max(3.0 * top_speed * dt);
        // the frame before this step, off the line from the one before it to this one
        let lurched = i.checked_sub(1).is_some_and(|before| {
            let before = observer[before];
            let along = ((w[0].t - before.t) / (w[1].t - before.t)) as f32;
            (w[0].pos - before.pos.lerp(w[1].pos, along)).length() > JERK_DEVIATION
        });
        let turned = angle_deg(w[1].yaw, w[0].yaw).abs() > JERK_TURN;
        jerks += usize::from(jumped || lurched || turned);
    }

    let observer_peak = observer
        .iter()
        .map(|s| s.pos.y)
        .fold(f32::NEG_INFINITY, f32::max);
    let source_peak = source
        .iter()
        .map(|s| s.pos.y)
        .fold(f32::NEG_INFINITY, f32::max);
    let peak_cm = (observer_peak - source_peak).abs() * 100.0;

    Metrics {
        latency_ms: latency * 1000.0,
        latency_past_network_ms: best.map(|(shift, _)| (shift - recording.path_delay) * 1000.0),
        pos_p50_cm: quantile(&mut pos, 0.5),
        pos_p95_cm: quantile(&mut pos, 0.95),
        pos_max_cm: quantile(&mut pos, 1.0),
        yaw_p95_deg: quantile(&mut yaw, 0.95),
        peak_cm,
        jerks,
        clip_match: if compared == 0 {
            1.0
        } else {
            matched as f32 / compared as f32
        },
        weights_p50: quantile(&mut weights, 0.5),
        weights_p95: quantile(&mut weights, 0.95),
        anim_offset_ms,
        missed_changes,
        extra_changes,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A straight run at 4 m/s from rest, with the clip switching to `Run` at 1 s.
    fn run_at(t: f64) -> Sample {
        let moving = (t - 0.5).max(0.0) as f32;
        let clip = if t < 1.0 { Clip::Idle } else { Clip::Run };
        Sample {
            t,
            pos: Vec3::new(0.0, 0.0, -4.0 * moving),
            yaw: 0.0,
            weights: BTreeMap::from([(clip, 1.0)]),
        }
    }

    fn samples(fps: f64, from: f64, until: f64, at: impl Fn(f64) -> Sample) -> Vec<Sample> {
        (0..)
            .map(|i| from + i as f64 / fps)
            .take_while(|t| *t <= until)
            .map(at)
            .collect()
    }

    /// an observer that shows the source exactly, 120 ms late, measures that and nothing else
    #[test]
    fn a_late_copy_measures_its_lag_and_no_error() {
        let recording = Recording {
            source: samples(60.0, 0.0, 3.5, run_at),
            observer: samples(144.0, 0.2, 3.5, |t| Sample {
                t,
                ..run_at(t - 0.12)
            }),
            path_delay: 0.02,
        };
        let m = measure(&recording);
        assert!((m.latency_ms - 120.0).abs() <= 5.0, "{m:?}");
        assert!(
            (m.latency_past_network_ms.unwrap() - 100.0).abs() <= 5.0,
            "{m:?}"
        );
        assert!(m.pos_p95_cm < 2.0, "{m:?}");
        assert_eq!(m.jerks, 0, "{m:?}");
        assert_eq!(m.missed_changes, 0, "{m:?}");
        assert_eq!(m.extra_changes, 0, "{m:?}");
        assert!(m.anim_offset_ms.abs() <= 10.0, "{m:?}");
        assert!(m.clip_match > 0.99, "{m:?}");
    }

    /// an observer that stops 0.5 m short and plays the clip late shows both
    #[test]
    fn a_short_and_late_copy_shows_its_gap_and_its_late_clip() {
        let recording = Recording {
            source: samples(60.0, 0.0, 3.5, run_at),
            observer: samples(60.0, 0.2, 3.5, |t| {
                let mut s = run_at(t - 0.1);
                s.t = t;
                s.pos.z = s.pos.z.max(-6.0);
                if t < 1.3 {
                    s.weights = BTreeMap::from([(Clip::Idle, 1.0)]);
                }
                s
            }),
            path_delay: 0.0,
        };
        let m = measure(&recording);
        assert!((m.latency_ms - 100.0).abs() <= 5.0, "{m:?}");
        assert!(m.pos_max_cm > 40.0, "{m:?}");
        assert!((m.anim_offset_ms - 200.0).abs() <= 20.0, "{m:?}");
    }

    /// a clip that flickers away and back counts both changes as extra: the source's one change to
    /// `Run` is already matched, so the observer's second change to it matches nothing
    #[test]
    fn a_flickering_clip_counts_its_extra_changes() {
        let recording = Recording {
            source: samples(60.0, 0.0, 3.5, run_at),
            observer: samples(60.0, 0.2, 3.5, |t| {
                let mut s = run_at(t - 0.1);
                s.t = t;
                if (2.0..2.1).contains(&t) {
                    s.weights = BTreeMap::from([(Clip::Walk, 1.0)]);
                }
                s
            }),
            path_delay: 0.0,
        };
        let m = measure(&recording);
        assert_eq!(m.missed_changes, 0, "{m:?}");
        assert_eq!(m.extra_changes, 2, "{m:?}");
        assert!(m.anim_offset_ms.abs() <= 20.0, "{m:?}");
    }
}
