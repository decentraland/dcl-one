//! The view's series, declared in `metrics::declarations` and documented in
//! `docs/comms/comms-crate.md`.
use super::{Population, State};
use crate::casts::usize_f64;
use crate::metrics::declarations as families;
use std::time::Duration;

pub(super) fn gap_opened() {
    families::POPULATION_GAPS.handle([]).increment(1);
}

pub(super) fn rebuild_seconds(elapsed: Duration) {
    families::POPULATION_REBUILD_SECONDS
        .handle([])
        .record(elapsed.as_secs_f64());
}

pub(super) fn publish(population: &Population) {
    let state = population.state();
    for candidate in [State::Fresh, State::Stale, State::Unavailable] {
        families::POPULATION_STATE
            .handle([candidate.as_str()])
            .set(if candidate == state { 1.0 } else { 0.0 });
    }
    if let Some(age) = population.received_age() {
        families::POPULATION_AGE_SECONDS
            .handle([])
            .set(age.as_secs_f64());
    }
    let index = &population.index;
    let other = population
        .total()
        .saturating_sub(index.genesis + index.world);
    for (class, count) in [
        ("genesis", index.genesis),
        ("world", index.world),
        ("other", other),
    ] {
        families::POPULATION_MEMBERS
            .handle([class])
            .set(usize_f64(count));
    }
}
