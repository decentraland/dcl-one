//! Which content entities are in use, so that what is kept for one goes once nothing uses it:
//! its content map and metadata, its content server, its variant manifest and the record of its
//! reads (`IpfsIo::release_idle_entities`). An entity is in use while an owner holds its hash
//! (a scene root, its stand-in, a collectible table that resolves a urn to it) or a read under
//! its hash is under way. Once neither is left its rows stay for [`ENTITY_RELEASE_GRACE`], so a
//! load that an owner started and that reads its files later (a model's textures, asked for
//! when the model has been parsed) still resolves them, and an owner that comes back within it
//! finds the entity as it left it.
//!
//! An entity registered while nobody held it is its host's for the session (an unpublished item
//! a page supplies, which only the page can register again): it is kept whoever holds and
//! releases it later.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::Mutex,
};

use common::sync::MutexExt;
use web_time::{Duration, Instant};

/// How long an entity's rows stay after its last owner and its last read have gone. A load its
/// owner started reads its files within it: each read under the hash starts the wait again.
pub const ENTITY_RELEASE_GRACE: Duration = Duration::from_secs(30);

#[derive(Default)]
pub(crate) struct EntityHolds {
    state: Mutex<HoldState>,
}

#[derive(Default)]
struct HoldState {
    /// The entities in use, by hash. An entry goes when it has no owner and no read left.
    in_use: HashMap<String, InUse>,
    /// The entities nothing uses, and since when.
    idle: HashMap<String, Instant>,
    /// `idle` in the order entered. An entry whose time is not the entity's in `idle` is stale:
    /// the entity was used again since.
    idle_order: VecDeque<(Instant, String)>,
    /// The entities registered while nobody held them, which never become idle.
    kept: HashSet<String>,
    /// Entities whose rows have gone, this session.
    released: u64,
}

#[derive(Default)]
struct InUse {
    owners: usize,
    reads: usize,
}

/// How many entities are held, wait out the grace, and have been released this session.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct EntityHoldCounts {
    pub in_use: usize,
    pub idle: usize,
    pub released: u64,
}

/// A read under a tracked entity's hash; the entity is in use until it drops.
pub(crate) struct Reading<'a> {
    holds: &'a EntityHolds,
    hash: String,
}

impl Drop for Reading<'_> {
    fn drop(&mut self) {
        let mut state = self.holds.state.lock_ignore_poison();
        if let Some(in_use) = state.in_use.get_mut(&self.hash) {
            in_use.reads = in_use.reads.saturating_sub(1);
        }
        state.settle(&self.hash, Instant::now());
    }
}

impl EntityHolds {
    pub(crate) fn hold(&self, hash: &str) {
        let mut state = self.state.lock_ignore_poison();
        state.idle.remove(hash);
        state.in_use.entry(hash.to_owned()).or_default().owners += 1;
    }

    /// A collection is being registered under `hash`. With no owner or read of the entity, now
    /// or within the grace, it is kept for the session.
    pub(crate) fn registering(&self, hash: &str) {
        let mut state = self.state.lock_ignore_poison();
        if !state.in_use.contains_key(hash) && !state.idle.contains_key(hash) {
            state.kept.insert(hash.to_owned());
        }
    }

    /// An owner has gone. A hash that has no owner is left as it is.
    pub(crate) fn release(&self, hash: &str, now: Instant) {
        let mut state = self.state.lock_ignore_poison();
        if let Some(in_use) = state.in_use.get_mut(hash) {
            in_use.owners = in_use.owners.saturating_sub(1);
        }
        state.settle(hash, now);
    }

    /// A read under `hash` begins. None for an entity that is not tracked: nothing releases
    /// its rows, so the read has nothing to keep.
    pub(crate) fn reading(&self, hash: &str) -> Option<Reading<'_>> {
        let mut state = self.state.lock_ignore_poison();
        if state.idle.remove(hash).is_none() && !state.in_use.contains_key(hash) {
            return None;
        }
        state.in_use.entry(hash.to_owned()).or_default().reads += 1;
        Some(Reading {
            holds: self,
            hash: hash.to_owned(),
        })
    }

    /// Whether the entity idle for longest may have waited out the grace.
    pub(crate) fn has_expired(&self, now: Instant) -> bool {
        self.state
            .lock_ignore_poison()
            .idle_order
            .front()
            .is_some_and(|(since, _)| expired(*since, now))
    }

    /// Takes the entities that have been idle for the grace, which stop being tracked. `forget`
    /// sees them before another owner can hold one of them again.
    pub(crate) fn take_expired(
        &self,
        now: Instant,
        forget: impl FnOnce(&HashSet<String>),
    ) -> HashSet<String> {
        let mut state = self.state.lock_ignore_poison();
        let mut gone = HashSet::new();
        while state
            .idle_order
            .front()
            .is_some_and(|(since, _)| expired(*since, now))
        {
            let Some((since, hash)) = state.idle_order.pop_front() else {
                break;
            };
            if state.idle.get(&hash) == Some(&since) {
                state.idle.remove(&hash);
                gone.insert(hash);
            }
        }
        if !gone.is_empty() {
            state.released += gone.len() as u64;
            forget(&gone);
        }
        gone
    }

    pub(crate) fn counts(&self) -> EntityHoldCounts {
        let state = self.state.lock_ignore_poison();
        EntityHoldCounts {
            in_use: state.in_use.len(),
            idle: state.idle.len(),
            released: state.released,
        }
    }
}

impl HoldState {
    /// An entity left with no owner and no read is idle from `now`, unless it is kept.
    fn settle(&mut self, hash: &str, now: Instant) {
        if self
            .in_use
            .get(hash)
            .is_some_and(|in_use| in_use.owners == 0 && in_use.reads == 0)
        {
            self.in_use.remove(hash);
            if !self.kept.contains(hash) {
                self.idle.insert(hash.to_owned(), now);
                self.idle_order.push_back((now, hash.to_owned()));
            }
        }
    }
}

fn expired(since: Instant, now: Instant) -> bool {
    now.checked_duration_since(since)
        .is_some_and(|idle| idle >= ENTITY_RELEASE_GRACE)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn taken(holds: &EntityHolds, now: Instant) -> Vec<String> {
        let mut gone: Vec<String> = holds.take_expired(now, |_| {}).into_iter().collect();
        gone.sort();
        gone
    }

    #[test]
    fn an_entity_goes_a_grace_after_its_last_owner() {
        let holds = EntityHolds::default();
        let start = Instant::now();
        holds.hold("a");
        holds.hold("a");
        holds.release("a", start);
        // one owner is left
        assert!(taken(&holds, start + ENTITY_RELEASE_GRACE * 2).is_empty());

        holds.release("a", start);
        assert!(!holds.has_expired(start + ENTITY_RELEASE_GRACE / 2));
        assert!(taken(&holds, start + ENTITY_RELEASE_GRACE / 2).is_empty());
        assert!(holds.has_expired(start + ENTITY_RELEASE_GRACE));
        assert_eq!(taken(&holds, start + ENTITY_RELEASE_GRACE), ["a"]);
        assert_eq!(
            holds.counts(),
            EntityHoldCounts {
                in_use: 0,
                idle: 0,
                released: 1
            }
        );
    }

    #[test]
    fn an_owner_back_within_the_grace_keeps_the_entity() {
        let holds = EntityHolds::default();
        let start = Instant::now();
        holds.hold("a");
        holds.release("a", start);
        holds.hold("a");
        assert!(taken(&holds, start + ENTITY_RELEASE_GRACE).is_empty());

        // the grace counts from the later release
        let later = start + ENTITY_RELEASE_GRACE;
        holds.release("a", later);
        assert!(taken(&holds, later + ENTITY_RELEASE_GRACE / 2).is_empty());
        assert_eq!(taken(&holds, later + ENTITY_RELEASE_GRACE), ["a"]);
    }

    #[test]
    fn a_read_under_way_keeps_the_entity_and_restarts_the_grace() {
        let holds = EntityHolds::default();
        let start = Instant::now();
        holds.hold("a");
        let reading = holds.reading("a").expect("a held entity is tracked");
        holds.release("a", start);
        assert!(taken(&holds, start + ENTITY_RELEASE_GRACE * 2).is_empty());

        // the read ends now: the entity is idle from here, not from its owner's release
        drop(reading);
        assert!(taken(&holds, start + ENTITY_RELEASE_GRACE / 2).is_empty());
        assert_eq!(taken(&holds, Instant::now() + ENTITY_RELEASE_GRACE), ["a"]);
    }

    #[test]
    fn a_read_within_the_grace_keeps_the_entity() {
        let holds = EntityHolds::default();
        let start = Instant::now();
        holds.hold("a");
        holds.release("a", start);
        let reading = holds.reading("a").expect("an idle entity is tracked");
        assert!(taken(&holds, start + ENTITY_RELEASE_GRACE * 2).is_empty());
        drop(reading);
        assert_eq!(taken(&holds, Instant::now() + ENTITY_RELEASE_GRACE), ["a"]);
    }

    #[test]
    fn an_entity_nobody_held_is_not_tracked() {
        let holds = EntityHolds::default();
        assert!(holds.reading("a").is_none());
        holds.release("a", Instant::now());
        assert_eq!(holds.counts(), EntityHoldCounts::default());
    }

    #[test]
    fn an_entity_registered_with_no_owner_is_kept_whoever_holds_it_later() {
        let holds = EntityHolds::default();
        let start = Instant::now();
        holds.registering("inline");
        holds.hold("inline");
        holds.release("inline", start);
        assert!(taken(&holds, start + ENTITY_RELEASE_GRACE).is_empty());
        assert_eq!(holds.counts(), EntityHoldCounts::default());

        // registered by its owner, or again within the grace: not kept
        holds.hold("scene");
        holds.registering("scene");
        holds.release("scene", start);
        holds.registering("scene");
        assert_eq!(taken(&holds, start + ENTITY_RELEASE_GRACE), ["scene"]);
    }

    #[test]
    fn forgetting_sees_the_entities_taken() {
        let holds = EntityHolds::default();
        let start = Instant::now();
        for hash in ["a", "b", "c"] {
            holds.hold(hash);
        }
        holds.release("a", start);
        holds.release("b", start);
        let mut seen = Vec::new();
        holds.take_expired(start + ENTITY_RELEASE_GRACE, |gone| {
            seen = gone.iter().cloned().collect();
            seen.sort();
        });
        assert_eq!(seen, ["a", "b"]);
        assert_eq!(holds.counts().in_use, 1);
    }
}
