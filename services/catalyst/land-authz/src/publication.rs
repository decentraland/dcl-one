//! Decision shared by the LAND reader and the standalone Anneal proof.

pub fn may_read(
    registries_match: bool,
    fresh: bool,
    caught_up: bool,
    events_past_fold: bool,
) -> bool {
    registries_match && fresh && (caught_up || !events_past_fold)
}
