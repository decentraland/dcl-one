use super::*;
use common::{partition::PartitionData, structs::SceneUpdateLimit};

const BEHIND_FAR: PartitionData = PartitionData {
    sqr_distance: 6400.0,
    parcel_distance: 5,
    is_behind: true,
};
const FRONT_FAR: PartitionData = PartitionData {
    sqr_distance: 6400.0,
    parcel_distance: 5,
    is_behind: false,
};

#[test]
fn a_front_scene_ages_as_before() {
    assert_eq!(scene_tick_key(FRONT_FAR, false, 0.5), FloatOrd(12800.0));
}

#[test]
fn a_behind_scene_counts_as_four_times_farther() {
    assert_eq!(
        scene_tick_key(BEHIND_FAR, false, 0.5),
        FloatOrd(12800.0 * BEHIND_SCENE_TICK_PENALTY)
    );
}

#[test]
fn a_behind_scene_still_rises_with_age() {
    assert!(scene_tick_key(BEHIND_FAR, false, 2.0) < scene_tick_key(BEHIND_FAR, false, 0.5));
}

#[test]
fn the_players_scene_is_always_first() {
    assert_eq!(scene_tick_key(BEHIND_FAR, true, 0.016), FloatOrd(0.0));
}

fn at(distance: f32, is_behind: bool) -> PartitionData {
    PartitionData {
        sqr_distance: distance * distance,
        parcel_distance: (distance / 16.0) as u16,
        is_behind,
    }
}

/// The 60 fps frames from a scene's tick to its next under `level`.
fn frames_between_ticks(level: SceneUpdateLimit, distance: f32, is_behind: bool) -> u32 {
    (1..)
        .find(|frame| {
            let age = f64::from(*frame) / 60.0;
            !tick_held(at(distance, is_behind), false, age, max_tick_key(level))
        })
        .unwrap()
}

#[test]
fn off_holds_nothing_at_any_distance_or_age() {
    for distance in [0.0, 16.0, 100.0, 5000.0] {
        for age in [0.0001, 1.0 / 60.0, 0.4, 10.0] {
            for is_behind in [false, true] {
                let limit = max_tick_key(SceneUpdateLimit::Off);
                assert!(!tick_held(at(distance, is_behind), false, age, limit));
            }
        }
    }
}

#[test]
fn each_level_holds_a_scene_by_its_distance_and_facing() {
    // distance, then the frames between ticks in front and behind on Normal, and on High
    for (distance, normal, high) in [
        (0.0, (2, 2), (3, 3)),
        (15.9, (2, 2), (3, 3)),
        (20.0, (3, 10), (4, 16)),
        (22.6, (3, 12), (5, 20)),
        (32.0, (6, 24), (10, 30)),
        (48.0, (14, 30), (23, 30)),
        (80.0, (30, 30), (30, 30)),
    ] {
        for (level, expected) in [
            (SceneUpdateLimit::Normal, normal),
            (SceneUpdateLimit::High, high),
        ] {
            let frames = (
                frames_between_ticks(level, distance, false),
                frames_between_ticks(level, distance, true),
            );
            assert_eq!(frames, expected, "{level:?} at {distance} m");
        }
    }
}

/// A frame a tenth shorter or longer than 60 fps gives the nearest scenes the same frame count.
#[test]
fn frame_jitter_does_not_change_the_rate_of_the_nearest_scenes() {
    for (level, frames) in [(SceneUpdateLimit::Normal, 2), (SceneUpdateLimit::High, 3)] {
        let limit = max_tick_key(level);
        for frame in [0.9 / 60.0, 1.1 / 60.0] {
            let age = |frames: u32| f64::from(frames) * frame;
            assert!(tick_held(at(0.0, false), false, age(frames - 1), limit));
            assert!(!tick_held(at(0.0, false), false, age(frames), limit));
        }
    }
}

#[test]
fn no_scene_is_held_past_half_a_second() {
    let limit = max_tick_key(SceneUpdateLimit::High);
    assert!(tick_held(at(200.0, true), false, 0.49, limit));
    assert!(!tick_held(at(200.0, true), false, 0.5, limit));
}

#[test]
fn a_released_scene_ranks_behind_one_that_waited_longer() {
    let limit = max_tick_key(SceneUpdateLimit::Normal);
    let scene = at(20.0, false);
    let (released, waited) = (3.0 / 60.0, 6.0 / 60.0);
    assert!(!tick_held(scene, false, released, limit));
    assert!(scene_tick_key(scene, false, released) > scene_tick_key(scene, false, waited));
}
