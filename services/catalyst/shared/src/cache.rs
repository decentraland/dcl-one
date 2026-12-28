//! A bounded TTL memo with single-flight fetches: concurrent misses on one key
//! elect a leader and park the rest on a [`Notify`]; the leader always wakes
//! them, including when its task is cancelled mid-fetch (`LeaderGuard`), so a
//! dropped caller can never strand the others. A waiter subscribes to that
//! wake under the slot's lock, so it cannot miss it; it also parks with a
//! short re-check bound, as a backstop.
//!
//! Only a value is kept. A failed fetch is its caller's alone, and its
//! waiters fetch again one after another; the `_shared` forms
//! ([`TtlMap::get_or_fetch_shared`]) hand it to every waiter of that fetch
//! instead. A shared failure carries the first read-scope cut its fetch met,
//! through the two read-scope calls this module makes:
//! [`read_scope::cut_during`] (around the leader's fetch) and
//! [`read_scope::count_shared_cut`] (each waiter's).
//!
//! A map keyed by what callers ask for also takes a bound in bytes
//! ([`TtlMap::max_bytes`]): its entries are weighed as they are stored, and
//! the expired and then the oldest make room for a new one.
//!
//! [`TtlCache`] is the simpler keyed memo behind a std mutex (no
//! single-flight), recomputed at most once per TTL.
//!
//! [`Coalesce`] is single-flight with no memo: callers that ask while a read
//! is in flight share its output, and nothing outlives the read.

use std::any::Any;
use std::collections::{HashSet, VecDeque};
use std::future::Future;
use std::hash::Hash;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use catalyst_db::read_scope::{self, SharedCut};
use dashmap::DashMap;
use dashmap::mapref::entry::Entry as MapEntry;
use serde_json::Value;
use tokio::sync::{Notify, watch};
use tokio::time::Instant;

struct Entry<V> {
    at: Instant,
    /// The entry's [`Stored::seq`] under a byte bound.
    seq: u64,
    value: V,
}

struct Slot<V> {
    cached: Option<Entry<V>>,
    flight: Option<Arc<InFlight<V>>>,
}

impl<V> Slot<V> {
    fn empty() -> Self {
        Self {
            cached: None,
            flight: None,
        }
    }
}

/// One leader's fetch of a key: its waiters park on `notify`, each
/// subscribed under the slot's lock ([`Decision::Wait`]).
struct InFlight<V> {
    notify: Arc<Notify>,
    /// A value too large for the map to keep, set before the flight leaves
    /// its slot: its waiters take it here.
    unkept: OnceLock<V>,
    /// A sharing leader's failure, set before the flight leaves its slot: a
    /// waiter that has seen its flight gone (under the slot's lock) and then
    /// reads this finds it.
    failure: OnceLock<Failure>,
}

impl<V> InFlight<V> {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            notify: Arc::new(Notify::new()),
            unkept: OnceLock::new(),
            failure: OnceLock::new(),
        })
    }
}

struct Failure {
    /// The leader's `E`; each waiter clones its own.
    error: Box<dyn Any + Send + Sync>,
    /// The first cut the leader's fetch met ([`read_scope::cut_during`]),
    /// if any: a cut its request met before or beside the fetch is not it.
    cut: Option<SharedCut>,
}

/// How a call treats a failed fetch it leads or waits on: shared with every
/// waiter of the flight, or (`None`) kept to the caller that fetched.
struct Sharing<E> {
    boxed: fn(&E) -> Box<dyn Any + Send + Sync>,
    cloned: fn(&(dyn Any + Send + Sync)) -> Option<E>,
}

impl<E: Clone + Send + Sync + 'static> Sharing<E> {
    fn new() -> Self {
        Self {
            boxed: |error| Box::new(error.clone()),
            cloned: |error| error.downcast_ref::<E>().cloned(),
        }
    }
}

enum Decision<V> {
    Hit(V),
    /// Wait on the slot's flight, with the wake it was subscribed to under
    /// the slot's lock: a leader clears the slot under that lock and only
    /// then wakes its waiters, so a waiter that decided to wait before the
    /// clear cannot miss the wake, however late it parks.
    Wait(Arc<InFlight<V>>, tokio::sync::futures::OwnedNotified),
    Lead(Arc<InFlight<V>>),
    /// The flight this caller waited on is no longer the slot's.
    Ended(Arc<InFlight<V>>),
    /// No value and no flight, and this caller cannot lead (it holds nothing).
    Start,
}

const WAIT_RECHECK: Duration = Duration::from_millis(250);

/// The most heap a store frees on its own thread (about 0.2 ms).
const FREED_HERE: usize = 1 << 20;

/// Drops `dropped`, which holds `bytes`: many are not freed on a request's thread.
fn free<T: Send + 'static>(bytes: usize, dropped: T) {
    if bytes > FREED_HERE
        && let Ok(runtime) = tokio::runtime::Handle::try_current()
    {
        runtime.spawn_blocking(move || drop(dropped));
    }
}

/// A map's bound in bytes ([`TtlMap::max_bytes`]).
struct ByteBound<K, V> {
    max: usize,
    weigh: fn(&K, &V) -> usize,
    keeps_expired: bool,
    held: parking_lot::Mutex<Held<K>>,
}

/// What a map under a byte bound holds, oldest first: every entry lives as
/// long as the others, so the first stored is the first to expire. Its lock is
/// taken before a slot's, never after, and held while an entry goes into its
/// slot, so that every entry has its record here.
struct Held<K> {
    bytes: usize,
    /// The next record's `seq`; those of `stored` follow each other.
    next: u64,
    stored: VecDeque<Stored<K>>,
}

/// One stored entry, counted until its turn: by its own size once the entry
/// was replaced (it has no key then), in full when the entry count evicted it.
struct Stored<K> {
    key: Option<K>,
    seq: u64,
    at: Instant,
    bytes: usize,
}

impl<K> Held<K> {
    /// Takes a replaced entry out of the sum, and gives the bytes it held.
    fn release(&mut self, seq: u64) -> usize {
        let front = self.stored.front().map_or(0, |oldest| oldest.seq);
        let record = seq
            .checked_sub(front)
            .and_then(|at| self.stored.get_mut(usize::try_from(at).ok()?));
        let Some(record) = record else { return 0 };
        record.key = None;
        let freed = record.bytes - size_of::<Stored<K>>();
        record.bytes -= freed;
        self.bytes -= freed;
        freed
    }
}

/// An estimate of the heap a JSON tree holds, not the length of its text: the
/// buffers of its strings and arrays, and the B-tree nodes of its objects,
/// which have room for 11 members and hold about 6 once there are several.
pub fn json_bytes(value: &Value) -> usize {
    const NODE: usize = 11 * (size_of::<String>() + size_of::<Value>()) + 2 * size_of::<usize>();
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) => 0,
        Value::String(text) => text.capacity(),
        Value::Array(items) => {
            items.capacity() * size_of::<Value>() + items.iter().map(json_bytes).sum::<usize>()
        }
        Value::Object(members) => {
            let nodes = match members.len() {
                0 => 0,
                1..=11 => 1,
                many => many.div_ceil(6),
            };
            let held = members
                .iter()
                .map(|(name, value)| name.capacity() + json_bytes(value));
            nodes * NODE + held.sum::<usize>()
        }
    }
}

pub struct TtlMap<K, V>
where
    K: Eq + Hash + Clone + Send + Sync + 'static,
    V: Clone + Send + Sync + 'static,
{
    map: DashMap<K, Slot<V>>,
    ttl: Duration,
    max_entries: Option<usize>,
    max_bytes: Option<ByteBound<K, V>>,
    #[cfg(test)]
    eviction_passes: std::sync::atomic::AtomicUsize,
    /// Holds a waiter where it decides again after a wake, before it reads
    /// the slot: where a failure read first would race the leader.
    #[cfg(test)]
    pause: std::sync::Mutex<Option<Arc<tokio::sync::Semaphore>>>,
    #[cfg(test)]
    paused: Notify,
    /// Holds a waiter between deciding to wait and parking: where a wake that
    /// lands before the waiter subscribes would be missed.
    #[cfg(test)]
    wait_pause: std::sync::Mutex<Option<Arc<tokio::sync::Semaphore>>>,
    #[cfg(test)]
    wait_paused: Notify,
}

struct LeaderGuard<'a, K, V>
where
    K: Eq + Hash + Clone + Send + Sync + 'static,
    V: Clone + Send + Sync + 'static,
{
    cache: &'a TtlMap<K, V>,
    key: K,
    flight: Arc<InFlight<V>>,
    finished: bool,
}

impl<K, V> Drop for LeaderGuard<'_, K, V>
where
    K: Eq + Hash + Clone + Send + Sync + 'static,
    V: Clone + Send + Sync + 'static,
{
    fn drop(&mut self) {
        if self.finished {
            return;
        }
        if let Some(mut slot) = self.cache.map.get_mut(&self.key)
            && slot
                .flight
                .as_ref()
                .is_some_and(|f| Arc::ptr_eq(f, &self.flight))
        {
            slot.flight = None;
        }
        self.flight.notify.notify_waiters();
        self.cache
            .file(self.cache.held(&mut None), &self.key, None, None);
        self.cache.make_room(0);
    }
}

impl<K, V> TtlMap<K, V>
where
    K: Eq + Hash + Clone + Send + Sync + 'static,
    V: Clone + Send + Sync + 'static,
{
    pub fn new(ttl: Duration) -> Self {
        Self {
            map: DashMap::new(),
            ttl,
            max_entries: None,
            max_bytes: None,
            #[cfg(test)]
            eviction_passes: Default::default(),
            #[cfg(test)]
            pause: Default::default(),
            #[cfg(test)]
            paused: Notify::new(),
            #[cfg(test)]
            wait_pause: Default::default(),
            #[cfg(test)]
            wait_paused: Notify::new(),
        }
    }

    pub fn bounded(ttl: Duration, max_entries: usize) -> Self {
        Self {
            max_entries: Some(max_entries),
            ..Self::new(ttl)
        }
    }

    /// Also bounds the heap the entries hold to `max` bytes. `weigh` gives an
    /// entry's, with its key counted twice (the map and its queue each keep
    /// one); the map adds its own structs. Storing an entry drops the expired
    /// ones, then the oldest while the sum is over `max`, taken from the front
    /// of the queue with no scan. A value over `max` by itself answers every
    /// caller that waited on it and is not kept. An expired entry is not there
    /// for [`Self::get_stale`] or [`Self::get_within`] (but see
    /// [`Self::keep_expired`]), and a fetch that ends without a value leaves
    /// nothing behind.
    #[must_use]
    pub fn max_bytes(self, max: usize, weigh: fn(&K, &V) -> usize) -> Self {
        Self {
            max_bytes: Some(ByteBound {
                max,
                weigh,
                keeps_expired: false,
                held: parking_lot::Mutex::new(Held {
                    bytes: 0,
                    next: 0,
                    stored: VecDeque::new(),
                }),
            }),
            ..self
        }
    }

    /// Under [`Self::max_bytes`], keeps an expired entry for
    /// [`Self::get_stale`] until its room is needed.
    #[must_use]
    pub fn keep_expired(mut self) -> Self {
        if let Some(bound) = &mut self.max_bytes {
            bound.keeps_expired = true;
        }
        self
    }

    /// The bytes counted against [`Self::max_bytes`].
    #[cfg(any(test, feature = "test-support"))]
    pub fn bytes(&self) -> usize {
        self.max_bytes
            .as_ref()
            .map_or(0, |bound| bound.held.lock().bytes)
    }

    pub fn len(&self) -> usize {
        self.map.len()
    }

    pub fn is_empty(&self) -> bool {
        self.map.is_empty()
    }

    pub fn clear(&self) {
        let Some(bound) = &self.max_bytes else {
            self.map.clear();
            return;
        };
        // Held over both, so an entry stored meanwhile is counted after.
        let mut held = bound.held.lock();
        let mut values = Vec::with_capacity(self.map.len());
        self.map.retain(|_, slot| {
            values.push(slot.cached.take());
            false
        });
        let bytes = std::mem::take(&mut held.bytes);
        let stored = std::mem::take(&mut held.stored);
        drop(held);
        free(bytes, (values, stored));
    }

    /// Drops `key`'s entry, as an eviction would (an expiry keeps the value for
    /// [`TtlMap::get_stale`]), without moving any clock. For tests only: dropping a slot whose
    /// fetch is in flight would drop its waiters' wake-up too.
    #[cfg(any(test, feature = "test-support"))]
    pub fn remove(&self, key: &K) {
        self.map.remove(key);
    }

    pub fn get_fresh(&self, key: &K) -> Option<V> {
        let slot = self.map.get(key)?;
        let entry = slot.cached.as_ref()?;
        (entry.at.elapsed() < self.ttl).then(|| entry.value.clone())
    }

    /// The last value stored under `key`, however old: a failed refresh
    /// keeps it, so a caller can serve it stale.
    pub fn get_stale(&self, key: &K) -> Option<V> {
        let slot = self.map.get(key)?;
        slot.cached.as_ref().map(|entry| entry.value.clone())
    }

    pub fn insert(&self, key: K, value: V) {
        if !self.map.contains_key(&key) {
            self.make_room(1);
        }
        let (mut entry, stored) = self.entry(&key, value);
        let held = self.held(&mut entry);
        let old = std::mem::replace(
            &mut self
                .map
                .entry(key.clone())
                .or_insert_with(Slot::empty)
                .cached,
            entry,
        );
        self.file(held, &key, old, stored);
    }

    /// Under a byte bound, its lock, with `entry` numbered as the next record.
    fn held(&self, entry: &mut Option<Entry<V>>) -> Option<parking_lot::MutexGuard<'_, Held<K>>> {
        let held = self.max_bytes.as_ref()?.held.lock();
        if let Some(entry) = entry {
            entry.seq = held.next;
        }
        Some(held)
    }

    /// `value` as an entry of `key`, and under a byte bound its record, weighed
    /// before any lock is taken; neither when it is over the bound by itself.
    /// [`Self::held`] and [`Self::file`] number them.
    fn entry(&self, key: &K, value: V) -> (Option<Entry<V>>, Option<Stored<K>>) {
        let at = Instant::now();
        let Some(bound) = &self.max_bytes else {
            return (Some(Entry { at, seq: 0, value }), None);
        };
        let structs = size_of::<(K, Slot<V>)>() + size_of::<Stored<K>>();
        let bytes = (bound.weigh)(key, &value) + structs;
        if bytes > bound.max {
            return (None, None);
        }
        let stored = Stored {
            key: Some(key.clone()),
            seq: 0,
            at,
            bytes,
        };
        (Some(Entry { at, seq: 0, value }), Some(stored))
    }

    /// Under a byte bound, counts the entry just stored under `key` in place of
    /// the `old` one and drops the expired, then the oldest while over the
    /// bound; a key left with no value and no fetch goes too. A key being
    /// fetched again loses its old value and keeps its fetch. `held` is
    /// [`Self::held`], locked since before the entry went into its slot.
    fn file(
        &self,
        held: Option<parking_lot::MutexGuard<'_, Held<K>>>,
        key: &K,
        old: Option<Entry<V>>,
        stored: Option<Stored<K>>,
    ) {
        let (Some(bound), Some(mut held)) = (&self.max_bytes, held) else {
            return;
        };
        // Freed once the lock is released.
        let mut dropped = Vec::new();
        let mut freed = old.as_ref().map_or(0, |old| held.release(old.seq));
        let empty = |slot: &Slot<V>| slot.cached.is_none() && slot.flight.is_none();
        match stored {
            Some(mut stored) => {
                stored.seq = held.next;
                held.next += 1;
                held.bytes += stored.bytes;
                held.stored.push_back(stored);
            }
            None => {
                self.map.remove_if(key, |_, slot| empty(slot));
            }
        }
        while let Some(oldest) = held.stored.pop_front() {
            let kept = bound.keeps_expired || oldest.at.elapsed() < self.ttl;
            if held.bytes <= bound.max && kept && oldest.key.is_some() {
                held.stored.push_front(oldest);
                break;
            }
            held.bytes -= oldest.bytes;
            let Some(key) = &oldest.key else { continue };
            let mut value = None;
            let key = self.map.remove_if_mut(key, |_, slot| {
                if slot.cached.as_ref().is_some_and(|e| e.seq == oldest.seq) {
                    value = slot.cached.take();
                    freed += oldest.bytes;
                }
                empty(slot)
            });
            dropped.push((value, key, oldest));
        }
        drop(held);
        // After a quiet time that can be the whole map.
        free(freed, (old, dropped));
    }

    /// Makes room for `incoming` new keys in a bounded map: once full, expired
    /// entries go, then the oldest down to ~90% of `max_entries` in one pass,
    /// so a full map pays one scan per tenth of its size. In-flight fetches
    /// stay, and concurrent inserts are not serialized: the bound is soft by
    /// at most the in-flight and racing keys.
    fn make_room(&self, incoming: usize) {
        let Some(max) = self.max_entries else { return };
        if self.map.len() + incoming <= max {
            return;
        }
        #[cfg(test)]
        self.eviction_passes
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let ttl = self.ttl;
        self.map.retain(|_, slot| {
            slot.flight.is_some() || slot.cached.as_ref().is_some_and(|e| e.at.elapsed() < ttl)
        });
        let low_water = max.saturating_sub(max / 10 + 1);
        let len = self.map.len() + incoming;
        if len <= max {
            return;
        }
        let excess = len.saturating_sub(low_water.max(incoming)).max(1);
        let mut ages: Vec<(Option<Instant>, K)> = self
            .map
            .iter()
            .filter(|slot| slot.flight.is_none())
            .map(|slot| (slot.cached.as_ref().map(|e| e.at), slot.key().clone()))
            .collect();
        if ages.len() > excess {
            ages.select_nth_unstable_by_key(excess - 1, |(at, _)| *at);
            ages.truncate(excess);
        }
        for (_, key) in ages {
            self.map.remove_if(&key, |_, slot| slot.flight.is_none());
        }
    }

    /// The cached value, expired or not, while it is younger than `max_age`:
    /// a stale-on-error read for a caller that may answer an old value when
    /// its fetch fails. A failed fetch leaves the expired entry in place.
    pub fn get_within(&self, key: &K, max_age: Duration) -> Option<V> {
        let slot = self.map.get(key)?;
        let entry = slot.cached.as_ref()?;
        (entry.at.elapsed() < max_age).then(|| entry.value.clone())
    }

    /// Ages `key`'s entry by `by`, as if it had been stored that much earlier.
    #[cfg(any(test, feature = "test-support"))]
    pub fn backdate(&self, key: &K, by: Duration) {
        if let Some(mut slot) = self.map.get_mut(key)
            && let Some(entry) = slot.cached.as_mut()
        {
            entry.at = entry
                .at
                .checked_sub(by)
                .expect("a backdate within the clock");
        }
    }

    /// A failure is not shared: the callers waiting on this fetch fetch
    /// again, one after another. Use [`Self::get_or_fetch_shared`] when an
    /// `Err` is a failed read of the key rather than the caller's own answer.
    pub async fn get_or_fetch<F, Fut, E>(&self, key: K, fetch: F) -> Result<V, E>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<V, E>>,
    {
        self.fetch_if(key, |_| true, fetch, None).await
    }

    /// Coalesces misses by key, accepting a memo only while its owner considers
    /// it current. The predicate runs under the slot lock and must not reenter
    /// this map. Rejected values remain available for outage fallback.
    /// A failure is not shared ([`Self::get_or_fetch_shared_if`] shares it).
    pub async fn get_or_fetch_if<F, Fut, E>(
        &self,
        key: K,
        current: impl Fn(&V) -> bool,
        fetch: F,
    ) -> Result<V, E>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<V, E>>,
    {
        self.fetch_if(key, current, fetch, None).await
    }

    /// [`Self::get_or_fetch`] whose failure every caller that waited on the
    /// fetch receives (a clone), instead of fetching again one after another;
    /// each answers within its leader's fetch. A caller that arrives after
    /// the fetch ended fetches anew: a failure is never kept. When the fetch
    /// met a cut of the leader's read scope, each waiter's scope counts that
    /// cut ([`catalyst_db::read_scope::count_shared_cut`]).
    pub async fn get_or_fetch_shared<F, Fut, E>(&self, key: K, fetch: F) -> Result<V, E>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<V, E>>,
        E: Clone + Send + Sync + 'static,
    {
        self.fetch_if(key, |_| true, fetch, Some(Sharing::new()))
            .await
    }

    /// [`Self::get_or_fetch_if`] that shares a failure as
    /// [`Self::get_or_fetch_shared`] does.
    pub async fn get_or_fetch_shared_if<F, Fut, E>(
        &self,
        key: K,
        current: impl Fn(&V) -> bool,
        fetch: F,
    ) -> Result<V, E>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<V, E>>,
        E: Clone + Send + Sync + 'static,
    {
        self.fetch_if(key, current, fetch, Some(Sharing::new()))
            .await
    }

    /// [`Self::get_or_fetch_shared`] for a fetch that needs what the caller
    /// holds in `held` (a pooled connection, say), which only the fetching
    /// caller keeps: a hit leaves it with the caller, the leader's fetch
    /// borrows it and the caller keeps it, and a caller that waits on
    /// another's fetch drops it first (`held` becomes `None`), so no waiter
    /// holds one. A waiter receives the `Err` of the fetch it waited on.
    /// `Ok(None)`: the fetch it waited on ended with no outcome (its caller
    /// went away), and with `held` gone this caller must start again (open
    /// what it holds anew and call again). There is no unshared form.
    pub async fn get_or_fetch_holding_shared<G, F, E>(
        &self,
        key: K,
        held: &mut Option<G>,
        fetch: F,
    ) -> Result<Option<V>, E>
    where
        F: AsyncFnOnce(&mut G) -> Result<V, E>,
        E: Clone + Send + Sync + 'static,
    {
        self.fetch_holding(key, held, fetch, Sharing::new()).await
    }

    async fn fetch_if<F, Fut, E>(
        &self,
        key: K,
        current: impl Fn(&V) -> bool,
        fetch: F,
        sharing: Option<Sharing<E>>,
    ) -> Result<V, E>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<V, E>>,
    {
        let mut fetch = Some(fetch);
        let mut joined: Option<Arc<InFlight<V>>> = None;
        loop {
            #[cfg(test)]
            if joined.is_some() {
                self.pause_point().await;
            }
            match self.decide(&key, &current, joined.as_ref(), true) {
                Decision::Hit(value) => return Ok(value),
                Decision::Ended(flight) => {
                    joined = None;
                    if let Some(error) = Self::failure_of(&flight, sharing.as_ref()) {
                        return Err(error);
                    }
                }
                Decision::Wait(flight, woken) => {
                    self.park(woken).await;
                    joined = Some(flight);
                }
                Decision::Lead(flight) => {
                    let mut guard = LeaderGuard {
                        cache: self,
                        key: key.clone(),
                        flight: flight.clone(),
                        finished: false,
                    };

                    // This leader's own slot is in flight, so it survives.
                    self.make_room(0);

                    let fetch = fetch.take().expect("a leader fetches once");
                    let (result, cut) = Self::lead(sharing.as_ref(), fetch()).await;
                    self.finish(&key, &flight, &result, sharing.as_ref(), cut);
                    guard.finished = true;
                    flight.notify.notify_waiters();
                    return result;
                }
                Decision::Start => unreachable!("a caller that holds nothing may lead"),
            }
        }
    }

    async fn fetch_holding<G, F, E>(
        &self,
        key: K,
        held: &mut Option<G>,
        fetch: F,
        sharing: Sharing<E>,
    ) -> Result<Option<V>, E>
    where
        F: AsyncFnOnce(&mut G) -> Result<V, E>,
    {
        let sharing = Some(&sharing);
        let mut joined: Option<Arc<InFlight<V>>> = None;
        loop {
            #[cfg(test)]
            if joined.is_some() {
                self.pause_point().await;
            }
            match self.decide(&key, |_| true, joined.as_ref(), held.is_some()) {
                Decision::Hit(value) => return Ok(Some(value)),
                Decision::Ended(flight) => {
                    joined = None;
                    if let Some(error) = Self::failure_of(&flight, sharing) {
                        return Err(error);
                    }
                }
                Decision::Wait(flight, woken) => {
                    *held = None;
                    self.park(woken).await;
                    joined = Some(flight);
                }
                Decision::Start => return Ok(None),
                Decision::Lead(flight) => {
                    let mut guard = LeaderGuard {
                        cache: self,
                        key: key.clone(),
                        flight: flight.clone(),
                        finished: false,
                    };
                    self.make_room(0);
                    let held = held.as_mut().expect("a leader holds");
                    let (result, cut) = Self::lead(sharing, fetch(held)).await;
                    self.finish(&key, &flight, &result, sharing, cut);
                    guard.finished = true;
                    flight.notify.notify_waiters();
                    return result.map(Some);
                }
            }
        }
    }

    /// What a caller does next, decided under the slot's lock: a fresh value
    /// `current` accepts; else, for a caller that `joined` a flight that is
    /// no longer the slot's, [`Decision::Ended`]; else wait on the slot's
    /// flight, or lead one (`can_lead`), or start again.
    ///
    /// A waiter reads its flight's failure only after this has seen the
    /// flight leave the slot, and a sharing leader sets the failure before it
    /// clears the slot, so the failure is never missed. Read the other way
    /// round, a leader that fails between the two reads would leave its waiter
    /// leading a fetch of its own: the serial retry again.
    fn decide(
        &self,
        key: &K,
        current: impl Fn(&V) -> bool,
        joined: Option<&Arc<InFlight<V>>>,
        can_lead: bool,
    ) -> Decision<V> {
        let ended = |joined: &Arc<InFlight<V>>| match joined.unkept.get() {
            Some(value) if current(value) => Decision::Hit(value.clone()),
            _ => Decision::Ended(joined.clone()),
        };
        let mut entry = match self.map.entry(key.clone()) {
            MapEntry::Occupied(slot) => slot.into_ref(),
            // Only a leader leaves a slot behind.
            MapEntry::Vacant(slot) => match joined {
                Some(joined) => return ended(joined),
                None if !can_lead => return Decision::Start,
                None => slot.insert(Slot::empty()),
            },
        };
        if let Some(cached) = entry.cached.as_ref()
            && cached.at.elapsed() < self.ttl
            && current(&cached.value)
        {
            return Decision::Hit(cached.value.clone());
        }
        if let Some(joined) = joined
            && !entry
                .flight
                .as_ref()
                .is_some_and(|f| Arc::ptr_eq(f, joined))
        {
            return ended(joined);
        }
        if let Some(flight) = entry.flight.as_ref() {
            Decision::Wait(flight.clone(), flight.notify.clone().notified_owned())
        } else if can_lead {
            let flight = InFlight::new();
            entry.flight = Some(flight.clone());
            Decision::Lead(flight)
        } else {
            Decision::Start
        }
    }

    /// The failure a waiter takes from the flight it waited on, once that
    /// flight is no longer the slot's: the leader's, when both share it.
    /// The cut that fetch met is then counted for the waiter's own read
    /// scope.
    fn failure_of<E>(flight: &InFlight<V>, sharing: Option<&Sharing<E>>) -> Option<E> {
        let sharing = sharing?;
        let failure = flight.failure.get()?;
        let error = (sharing.cloned)(&*failure.error);
        // One key fetched with two error types: the waiter fetches again.
        debug_assert!(error.is_some(), "a flight's failure of another type");
        if error.is_some()
            && let Some(cut) = &failure.cut
        {
            read_scope::count_shared_cut(cut);
        }
        error
    }

    /// A leader's fetch, run for a sharing leader in
    /// [`read_scope::cut_during`], so that its failure carries the first cut
    /// the fetch met; an unsharing leader's runs as it is.
    async fn lead<E>(
        sharing: Option<&Sharing<E>>,
        fetch: impl Future<Output = Result<V, E>>,
    ) -> (Result<V, E>, Option<SharedCut>) {
        match sharing {
            Some(_) => read_scope::cut_during(fetch).await,
            None => (fetch.await, None),
        }
    }

    /// Files a leader's result ([`Self::settle`]). A sharing leader's failure
    /// is set on its flight first, with the cut its fetch met, if any.
    fn finish<E>(
        &self,
        key: &K,
        flight: &Arc<InFlight<V>>,
        result: &Result<V, E>,
        sharing: Option<&Sharing<E>>,
        cut: Option<SharedCut>,
    ) {
        if let (Some(sharing), Err(error)) = (sharing, result) {
            let _ = flight.failure.set(Failure {
                error: (sharing.boxed)(error),
                cut,
            });
        }
        self.settle(key, flight, result);
    }

    /// Files a leader's result: a value is cached, unless it is over the byte
    /// bound by itself, and either way the slot is no longer in flight.
    fn settle<E>(&self, key: &K, flight: &Arc<InFlight<V>>, result: &Result<V, E>) {
        let (mut entry, stored) = match result {
            Ok(value) => self.entry(key, value.clone()),
            Err(_) => (None, None),
        };
        if let (Ok(value), None) = (result, &entry) {
            let _ = flight.unkept.set(value.clone());
        }
        let held = self.held(&mut entry);
        let (old, stored) = match self.map.get_mut(key) {
            Some(mut slot) if slot.flight.as_ref().is_some_and(|f| Arc::ptr_eq(f, flight)) => {
                slot.flight = None;
                let old = result
                    .is_ok()
                    .then(|| std::mem::replace(&mut slot.cached, entry));
                (old.flatten(), stored)
            }
            // clear() may have removed this flight and installed a successor.
            _ => (None, None),
        };
        self.file(held, key, old, stored);
        self.make_room(0);
    }

    /// Waits for the wake a waiter subscribed to in [`Self::decide`], at most
    /// [`WAIT_RECHECK`] before it decides again.
    async fn park(&self, woken: tokio::sync::futures::OwnedNotified) {
        #[cfg(test)]
        Self::pause_at(&self.wait_pause, &self.wait_paused).await;
        let _ = tokio::time::timeout(WAIT_RECHECK, woken).await;
    }

    #[cfg(test)]
    async fn pause_point(&self) {
        Self::pause_at(&self.pause, &self.paused).await;
    }

    #[cfg(test)]
    async fn pause_at(
        pause: &std::sync::Mutex<Option<Arc<tokio::sync::Semaphore>>>,
        paused: &Notify,
    ) {
        let pause = pause.lock().unwrap().clone();
        if let Some(pause) = pause {
            paused.notify_one();
            let _ = pause.acquire().await;
        }
    }
}

/// Single-flight with no memo. A caller that asks for a key while a read of
/// it is in flight may take that read's output; once the output is out the
/// key is free again, so a caller arriving after starts a read of its own
/// (an answer is never served past the read that produced it). A joined
/// output was read for another caller, which may have observed a state this
/// one must not be answered from, so a joiner validates it
/// ([`Coalesce::run_accepting`], or the caller itself with
/// [`Coalesce::run_many`]) and reads again when it does not hold. The caller
/// that starts a read runs it inline, so it may borrow what that caller
/// holds. A read whose caller is cancelled ends without output, and the
/// callers that joined it get its keys back to read again, never a value
/// nobody read.
pub struct Coalesce<K, O>
where
    K: Eq + Hash + Clone,
    O: Clone,
{
    flights: DashMap<K, (u64, watch::Receiver<Option<O>>)>,
    next: AtomicU64,
    reads: AtomicU64,
    joins: AtomicU64,
    #[cfg(any(test, feature = "test-support"))]
    changed: Notify,
}

/// The flights a caller joined: each one's output channel and the caller's
/// keys it reads.
type Joined<K, O> = Vec<(u64, watch::Receiver<Option<O>>, Vec<K>)>;

/// What [`Coalesce::run_many`] answers a caller.
pub struct Many<K, O> {
    /// The output of this caller's own read, when some key was not in flight.
    pub own: Option<O>,
    /// Each joined read's output, with this caller's keys it read: the
    /// caller validates it before serving it.
    pub joined: Vec<(O, Vec<K>)>,
    /// This caller's keys whose joined read ended without output.
    pub orphaned: Vec<K>,
}

/// The read a caller leads: its keys leave the map when it ends, published
/// or cancelled (only while they still name this flight), and its joiners
/// then see its output or, without one, the channel closed.
struct Flight<'a, K, O>
where
    K: Eq + Hash + Clone,
    O: Clone,
{
    flights: &'a DashMap<K, (u64, watch::Receiver<Option<O>>)>,
    id: u64,
    keys: Vec<K>,
    output: watch::Sender<Option<O>>,
}

impl<K, O> Flight<'_, K, O>
where
    K: Eq + Hash + Clone,
    O: Clone,
{
    fn publish(&self, output: &O) {
        self.output.send_replace(Some(output.clone()));
    }
}

impl<K, O> Drop for Flight<'_, K, O>
where
    K: Eq + Hash + Clone,
    O: Clone,
{
    fn drop(&mut self) {
        for key in &self.keys {
            self.flights.remove_if(key, |_, (id, _)| *id == self.id);
        }
    }
}

impl<K, O> Default for Coalesce<K, O>
where
    K: Eq + Hash + Clone,
    O: Clone,
{
    fn default() -> Self {
        Self {
            flights: DashMap::new(),
            next: AtomicU64::new(0),
            reads: AtomicU64::new(0),
            joins: AtomicU64::new(0),
            #[cfg(any(test, feature = "test-support"))]
            changed: Notify::new(),
        }
    }
}

impl<K, O> Coalesce<K, O>
where
    K: Eq + Hash + Clone,
    O: Clone,
{
    pub fn new() -> Self {
        Self::default()
    }

    fn bump(&self, counter: &AtomicU64) {
        counter.fetch_add(1, Ordering::SeqCst);
        #[cfg(any(test, feature = "test-support"))]
        self.changed.notify_waiters();
    }

    /// Joins the flights `keys` are in and claims the others for one read of
    /// this caller's (`None` when every key is in flight).
    fn claim(&self, keys: &[K]) -> (Option<Flight<'_, K, O>>, Joined<K, O>) {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (output, receiver) = watch::channel(None);
        let mut led = Vec::new();
        let mut joined: Joined<K, O> = Vec::new();
        let mut seen = HashSet::new();
        for key in keys {
            if !seen.insert(key) {
                continue;
            }
            match self.flights.entry(key.clone()) {
                // A read that published is over, though its caller has not
                // released its keys yet: this caller reads anew.
                MapEntry::Occupied(mut done) if done.get().1.borrow().is_some() => {
                    done.insert((id, receiver.clone()));
                    led.push(key.clone());
                }
                MapEntry::Occupied(flight) => {
                    let (other, channel) = flight.get();
                    match joined.iter_mut().find(|(id, _, _)| id == other) {
                        Some((_, _, keys)) => keys.push(key.clone()),
                        None => {
                            joined.push((*other, channel.clone(), vec![key.clone()]));
                            self.bump(&self.joins);
                        }
                    }
                }
                MapEntry::Vacant(free) => {
                    free.insert((id, receiver.clone()));
                    led.push(key.clone());
                }
            }
        }
        if !led.is_empty() {
            self.bump(&self.reads);
        }
        let flight = (!led.is_empty()).then(|| Flight {
            flights: &self.flights,
            id,
            keys: led,
            output,
        });
        (flight, joined)
    }

    /// The output of `key`'s flight, joined or read here with `read`, for a
    /// caller that may be answered from any read in flight. The one
    /// exception to validating a joined output: a joiner's answer may
    /// predate its arrival by the one read already in flight, and a joined
    /// failure is passed through as it is. Use [`Coalesce::run_accepting`]
    /// when either is not acceptable.
    pub async fn run<F, Fut>(&self, key: K, read: F) -> O
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = O>,
    {
        self.run_accepting(key, read, |_| async { true }).await
    }

    /// The output of `key`'s flight: this caller's own read with `read`, or
    /// a joined read's output that `accept` takes. A joined output `accept`
    /// refuses, and a joined read that ended without output, are followed by
    /// one read of this caller's own, not shared: a caller waits on at most
    /// one joined read, so callers that all refuse (a source failing for
    /// everyone) read side by side instead of one after another. This
    /// caller's own read is always its answer.
    pub async fn run_accepting<F, Fut, A, AFut>(&self, key: K, read: F, mut accept: A) -> O
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = O>,
        A: FnMut(O) -> AFut,
        AFut: Future<Output = bool>,
    {
        let (flight, joined) = self.claim(std::slice::from_ref(&key));
        if let Some(flight) = flight {
            let output = read().await;
            flight.publish(&output);
            return output;
        }
        for (_, mut channel, _) in joined {
            let output = match channel.wait_for(Option::is_some).await {
                Ok(output) => (*output).clone().expect("waited for an output"),
                Err(_) => continue,
            };
            if accept(output.clone()).await {
                return output;
            }
        }
        self.bump(&self.reads);
        read().await
    }

    /// The outputs for many keys: the keys in flight join those flights, and
    /// `read` reads the rest in one flight (called only when some key is not
    /// in flight). The caller serves its own read's output and validates
    /// each joined one per key ([`Many`]).
    pub async fn run_many<F, Fut>(&self, keys: &[K], read: F) -> Many<K, O>
    where
        F: FnOnce(Vec<K>) -> Fut,
        Fut: Future<Output = O>,
    {
        let (flight, joined) = self.claim(keys);
        let mut many = Many {
            own: None,
            joined: Vec::with_capacity(joined.len()),
            orphaned: Vec::new(),
        };
        if let Some(flight) = flight {
            let output = read(flight.keys.clone()).await;
            flight.publish(&output);
            many.own = Some(output);
        }
        for (_, mut channel, keys) in joined {
            let output = match channel.wait_for(Option::is_some).await {
                Ok(output) => (*output).clone().expect("waited for an output"),
                Err(_) => {
                    many.orphaned.extend(keys);
                    continue;
                }
            };
            many.joined.push((output, keys));
        }
        many
    }

    /// The keys in flight now.
    pub fn in_flight(&self) -> usize {
        self.flights.len()
    }

    /// How many reads were started: shared ones (each joined by any number
    /// of callers) and the unshared one a caller makes after refusing a
    /// joined output.
    pub fn reads_started(&self) -> u64 {
        self.reads.load(Ordering::SeqCst)
    }

    /// How many times a caller joined a read in flight.
    pub fn joins(&self) -> u64 {
        self.joins.load(Ordering::SeqCst)
    }

    /// Resolves once `done` holds; tests wait on a join with it rather than
    /// sleeping. A state that never comes fails the test at
    /// [`HANG_GUARD`](crate::test_wait::HANG_GUARD) instead of hanging it.
    #[cfg(any(test, feature = "test-support"))]
    pub async fn until(&self, done: impl Fn(&Self) -> bool) {
        let reached = async {
            loop {
                let changed = self.changed.notified();
                if done(self) {
                    return;
                }
                changed.await;
            }
        };
        tokio::time::timeout(crate::test_wait::HANG_GUARD, reached)
            .await
            .expect("the coalescer did not reach the awaited state in time");
    }
}

/// A keyed TTL memo behind a mutex: the category counts, the parcel aliases and
/// the moderator set are recomputed at most once per TTL.
pub struct Cached<T> {
    pub value: T,
    pub expires_at: std::time::Instant,
}

pub type TtlCache<T> = std::sync::Mutex<std::collections::HashMap<String, Cached<T>>>;

// The memo holds plain values, so a poisoned one is still consistent.
fn lock_cache<T>(
    cache: &TtlCache<T>,
) -> std::sync::MutexGuard<'_, std::collections::HashMap<String, Cached<T>>> {
    cache
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

pub fn cache_get<T: Clone>(cache: &TtlCache<T>, key: &str) -> Option<T> {
    let cache = lock_cache(cache);
    cache
        .get(key)
        .filter(|c| c.expires_at > std::time::Instant::now())
        .map(|c| c.value.clone())
}

pub fn cache_remove<T>(cache: &TtlCache<T>, key: &str) {
    lock_cache(cache).remove(key);
}

pub fn cache_put<T>(cache: &TtlCache<T>, key: String, value: T, ttl: Duration) {
    let mut cache = lock_cache(cache);
    let now = std::time::Instant::now();
    cache.retain(|_, c| c.expires_at > now);
    cache.insert(
        key,
        Cached {
            value,
            expires_at: now + ttl,
        },
    );
}

/// Scalar expressions for the shared recovery query. Use the same missing-row
/// convention as the individual projection reader below.
pub const CONTENT_DENYLIST_REVISION: &str =
    "COALESCE((SELECT revision FROM meta.projection_revisions WHERE name='content-denylist'),0)";
pub const CONTENT_REMOTE_DENYLIST_REVISION: &str = "COALESCE((SELECT revision FROM meta.projection_revisions WHERE name='content-denylist-remote'),0)";
pub const SATELLITE_REVISION: &str =
    "COALESCE((SELECT revision FROM meta.projection_revisions WHERE name='satellite'),0)";
pub const EXPLORER_DENYLIST_REVISION: &str =
    "COALESCE((SELECT revision FROM meta.projection_revisions WHERE name='explorer-denylist'),0)";

/// The last committed change to a served projection. A missing row is the
/// initial generation, including existing data when the trigger was installed.
pub async fn projection_revision(pool: &sqlx::PgPool, name: &str) -> sqlx::Result<i64> {
    sqlx::query_scalar(
        "SELECT COALESCE((SELECT revision FROM meta.projection_revisions WHERE name=$1),0)",
    )
    .bind(name)
    .fetch_one(pool)
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn clear_fences_old_completion_and_cancellation_from_a_successor() {
        for cancel in [false, true] {
            let cache = Arc::new(TtlMap::bounded(Duration::from_secs(60), 2));
            let (started_tx, started_rx) = tokio::sync::oneshot::channel();
            let (release_tx, release_rx) = tokio::sync::oneshot::channel();
            let old = {
                let cache = cache.clone();
                tokio::spawn(async move {
                    cache
                        .get_or_fetch("key", || async {
                            started_tx.send(()).unwrap();
                            release_rx.await.unwrap();
                            Ok::<_, ()>(1)
                        })
                        .await
                })
            };
            started_rx.await.unwrap();
            cache.clear();
            let (started_tx, started_rx) = tokio::sync::oneshot::channel();
            let (new_tx, new_rx) = tokio::sync::oneshot::channel();
            let new = {
                let cache = cache.clone();
                tokio::spawn(async move {
                    cache
                        .get_or_fetch("key", || async {
                            started_tx.send(()).unwrap();
                            new_rx.await.unwrap();
                            Ok::<_, ()>(2)
                        })
                        .await
                })
            };
            started_rx.await.unwrap();
            if cancel {
                old.abort();
            } else {
                release_tx.send(()).unwrap();
            }
            let _ = old.await;
            assert!(
                cache.map.get("key").unwrap().flight.is_some(),
                "old leader must not clear successor notification"
            );
            assert!(cache.get_fresh(&"key").is_none());
            new_tx.send(()).unwrap();
            assert_eq!(new.await.unwrap().unwrap(), 2);
            assert_eq!(cache.get_fresh(&"key"), Some(2));
        }
    }

    #[tokio::test]
    async fn completed_and_cancelled_bursts_restore_the_retention_bound() {
        for cancel in [false, true] {
            let cache = Arc::new(TtlMap::bounded(Duration::from_secs(60), 4));
            let started = Arc::new(tokio::sync::Barrier::new(33));
            let release = Arc::new(tokio::sync::Barrier::new(33));
            let mut tasks = Vec::new();
            for key in 0..32 {
                let (cache, started, release) = (cache.clone(), started.clone(), release.clone());
                tasks.push(tokio::spawn(async move {
                    cache
                        .get_or_fetch(key, || async {
                            started.wait().await;
                            release.wait().await;
                            Ok::<_, ()>(key)
                        })
                        .await
                }));
            }
            started.wait().await;
            assert_eq!(cache.len(), 32, "active flights survive eviction");
            if cancel {
                for task in &tasks {
                    task.abort();
                }
            } else {
                release.wait().await;
            }
            for task in tasks {
                let _ = task.await;
            }
            assert!(
                cache.len() <= 4,
                "completed and empty slots cannot outlive the bound"
            );
        }
    }

    #[tokio::test]
    async fn rejected_revision_refills_without_discarding_error_fallback() {
        let cache = TtlMap::bounded(Duration::from_secs(60), 2);
        cache.insert("key", (0, "old"));
        assert!(
            cache
                .get_or_fetch_if("key", |v| v.0 == 1, || async { Err::<(i32, &str), _>(()) })
                .await
                .is_err()
        );
        assert_eq!(cache.get_stale(&"key"), Some((0, "old")));
        assert_eq!(
            cache
                .get_or_fetch_if("key", |v| v.0 == 1, || async { Ok::<_, ()>((1, "new")) })
                .await
                .unwrap(),
            (1, "new")
        );
    }

    /// A gate the reads in a test wait on, and how many reads started.
    #[derive(Default)]
    struct Gate {
        reads: AtomicUsize,
        open: Notify,
        opened: std::sync::atomic::AtomicBool,
    }

    impl Gate {
        async fn pass(&self) {
            self.reads.fetch_add(1, Ordering::SeqCst);
            while !self.opened.load(Ordering::SeqCst) {
                let _ = tokio::time::timeout(Duration::from_millis(5), self.open.notified()).await;
            }
        }

        fn open(&self) {
            self.opened.store(true, Ordering::SeqCst);
            self.open.notify_waiters();
        }

        fn reads(&self) -> usize {
            self.reads.load(Ordering::SeqCst)
        }
    }

    #[tokio::test]
    async fn concurrent_callers_share_one_read_and_nothing_is_kept() {
        let coalesce: Arc<Coalesce<&'static str, u32>> = Arc::new(Coalesce::new());
        let gate = Arc::new(Gate::default());
        let callers: Vec<_> = (0..8)
            .map(|_| {
                let (coalesce, gate) = (coalesce.clone(), gate.clone());
                tokio::spawn(async move {
                    coalesce
                        .run("k", || async {
                            gate.pass().await;
                            7
                        })
                        .await
                })
            })
            .collect();
        coalesce.until(|c| c.joins() >= 7).await;
        assert_eq!(coalesce.joins(), 7);
        assert_eq!(gate.reads(), 1, "one read in flight");
        gate.open();
        for caller in callers {
            assert_eq!(caller.await.unwrap(), 7);
        }
        assert_eq!(gate.reads(), 1, "every caller got the one read");
        assert_eq!(coalesce.reads_started(), 1);
        assert_eq!(coalesce.in_flight(), 0, "nothing is kept");
        assert_eq!(
            coalesce.run("k", || async { 8 }).await,
            8,
            "a later caller reads again"
        );
    }

    #[tokio::test]
    async fn a_cancelled_read_hands_its_key_back() {
        let coalesce: Arc<Coalesce<&'static str, u32>> = Arc::new(Coalesce::new());
        let gate = Arc::new(Gate::default());
        let leader = {
            let coalesce = coalesce.clone();
            tokio::spawn(async move { coalesce.run("k", std::future::pending::<u32>).await })
        };
        coalesce.until(|c| c.reads_started() >= 1).await;
        let joiner = {
            let (coalesce, gate) = (coalesce.clone(), gate.clone());
            tokio::spawn(async move {
                coalesce
                    .run("k", || async {
                        gate.pass().await;
                        9
                    })
                    .await
            })
        };
        coalesce.until(|c| c.joins() >= 1).await;
        assert_eq!(gate.reads(), 0, "the joiner waits on the leader's read");
        leader.abort();
        let _ = leader.await;
        gate.open();
        assert_eq!(joiner.await.unwrap(), 9, "the joiner read it itself");
        assert_eq!(gate.reads(), 1);
        assert_eq!(coalesce.in_flight(), 0);
    }

    /// A joiner that refuses the joined output reads again itself; the
    /// leader is answered its own read.
    #[tokio::test]
    async fn a_refused_joined_output_is_read_again() {
        let coalesce: Arc<Coalesce<&'static str, u32>> = Arc::new(Coalesce::new());
        let gate = Arc::new(Gate::default());
        let leader = {
            let (coalesce, gate) = (coalesce.clone(), gate.clone());
            tokio::spawn(async move {
                coalesce
                    .run("k", || async {
                        gate.pass().await;
                        1
                    })
                    .await
            })
        };
        coalesce.until(|c| c.reads_started() >= 1).await;
        let joiner = {
            let coalesce = coalesce.clone();
            tokio::spawn(async move {
                coalesce
                    .run_accepting("k", || async { 2 }, |seen| async move { seen != 1 })
                    .await
            })
        };
        coalesce.until(|c| c.joins() >= 1).await;
        gate.open();
        assert_eq!(leader.await.unwrap(), 1);
        assert_eq!(joiner.await.unwrap(), 2, "the refused 1 was read again");
        assert_eq!(coalesce.reads_started(), 2);
        assert_eq!(coalesce.in_flight(), 0);
    }

    /// Callers that all refuse a failing read wait on one joined read at
    /// most, then read side by side: four callers of a source that fails
    /// every 100 ms read for 200 ms, not 400 ms.
    #[tokio::test(start_paused = true)]
    async fn refusing_callers_read_side_by_side() {
        let coalesce: Arc<Coalesce<&'static str, Option<u32>>> = Arc::new(Coalesce::new());
        let reads = Arc::new(AtomicUsize::new(0));
        let started = tokio::time::Instant::now();
        let callers: Vec<_> = (0..4)
            .map(|_| {
                let (coalesce, reads) = (coalesce.clone(), reads.clone());
                tokio::spawn(async move {
                    coalesce
                        .run_accepting(
                            "k",
                            || async {
                                reads.fetch_add(1, Ordering::SeqCst);
                                tokio::time::sleep(Duration::from_millis(100)).await;
                                None
                            },
                            |output| async move { output.is_some() },
                        )
                        .await
                })
            })
            .collect();
        for caller in callers {
            assert_eq!(caller.await.unwrap(), None);
        }
        assert_eq!(reads.load(Ordering::SeqCst), 4);
        assert_eq!(coalesce.reads_started(), 4);
        assert!(
            started.elapsed() < Duration::from_millis(250),
            "{:?}",
            started.elapsed()
        );
        assert_eq!(coalesce.in_flight(), 0);
    }

    #[tokio::test]
    async fn overlapping_sets_read_each_key_once() {
        let coalesce: Arc<Coalesce<u32, Vec<u32>>> = Arc::new(Coalesce::new());
        let gate = Arc::new(Gate::default());
        let asked = Arc::new(std::sync::Mutex::new(Vec::new()));
        let call = |keys: Vec<u32>| {
            let (coalesce, gate, asked) = (coalesce.clone(), gate.clone(), asked.clone());
            tokio::spawn(async move {
                coalesce
                    .run_many(&keys, |led| async move {
                        asked.lock().unwrap().push(led.clone());
                        gate.pass().await;
                        led
                    })
                    .await
            })
        };
        let first = call(vec![1, 2, 2]);
        coalesce.until(|c| c.reads_started() >= 1).await;
        let second = call(vec![2, 3]);
        coalesce.until(|c| c.joins() >= 1).await;
        gate.open();
        let first = first.await.unwrap();
        assert_eq!(first.own, Some(vec![1, 2]));
        assert!(first.joined.is_empty() && first.orphaned.is_empty());
        let second = second.await.unwrap();
        assert_eq!(second.own, Some(vec![3]), "its own read");
        assert_eq!(
            second.joined,
            vec![(vec![1, 2], vec![2])],
            "the joined read, with the key it read"
        );
        assert!(second.orphaned.is_empty());
        assert_eq!(*asked.lock().unwrap(), vec![vec![1, 2], vec![3]]);
        assert_eq!(coalesce.in_flight(), 0);
    }

    #[tokio::test]
    async fn a_set_joined_to_a_cancelled_read_gets_its_keys_back() {
        let coalesce: Arc<Coalesce<u32, Vec<u32>>> = Arc::new(Coalesce::new());
        let leader = {
            let coalesce = coalesce.clone();
            tokio::spawn(async move {
                coalesce
                    .run_many(&[1, 2], |_| std::future::pending::<Vec<u32>>())
                    .await
            })
        };
        coalesce.until(|c| c.reads_started() >= 1).await;
        let joiner = {
            let coalesce = coalesce.clone();
            tokio::spawn(async move { coalesce.run_many(&[2, 3], |led| async move { led }).await })
        };
        coalesce.until(|c| c.joins() >= 1).await;
        leader.abort();
        let _ = leader.await;
        let joiner = joiner.await.unwrap();
        assert_eq!((joiner.own, joiner.orphaned), (Some(vec![3]), vec![2]));
        assert!(joiner.joined.is_empty());
        assert_eq!(coalesce.in_flight(), 0);
    }

    #[tokio::test]
    async fn fresh_hits_skip_the_fetch_and_clear_forces_one() {
        let map: TtlMap<String, u32> = TtlMap::bounded(Duration::from_secs(5), 10);
        let calls = AtomicUsize::new(0);
        let fetch = || async {
            calls.fetch_add(1, Ordering::SeqCst);
            Ok::<_, ()>(7)
        };
        assert_eq!(map.get_or_fetch("k".into(), fetch).await, Ok(7));
        assert_eq!(map.get_or_fetch("k".into(), fetch).await, Ok(7));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        map.clear();
        assert_eq!(map.get_or_fetch("k".into(), fetch).await, Ok(7));
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn a_failed_refresh_keeps_the_stale_value() {
        let map: TtlMap<String, u32> = TtlMap::new(Duration::ZERO);
        assert_eq!(map.get_stale(&"k".into()), None);
        map.insert("k".into(), 3);
        assert_eq!(
            map.get_fresh(&"k".into()),
            None,
            "a zero TTL is never fresh"
        );
        let failed = map
            .get_or_fetch("k".into(), || async { Err::<u32, &str>("boom") })
            .await;
        assert_eq!(failed, Err("boom"));
        assert_eq!(map.get_stale(&"k".into()), Some(3));
    }

    #[tokio::test]
    async fn a_failed_fetch_is_not_cached() {
        let map: TtlMap<String, u32> = TtlMap::new(Duration::from_secs(5));
        let failed = map
            .get_or_fetch("k".into(), || async { Err::<u32, &str>("boom") })
            .await;
        assert_eq!(failed, Err("boom"));
        assert_eq!(
            map.get_or_fetch("k".into(), || async { Ok::<_, &str>(1) })
                .await,
            Ok(1)
        );
    }

    #[tokio::test(start_paused = true)]
    async fn entries_expire_after_the_ttl() {
        let map: TtlMap<&'static str, u32> = TtlMap::new(Duration::from_millis(20));
        map.insert("k", 1);
        tokio::time::advance(Duration::from_millis(19)).await;
        assert_eq!(map.get_fresh(&"k"), Some(1));
        tokio::time::advance(Duration::from_millis(1)).await;
        assert_eq!(map.get_fresh(&"k"), None);
    }

    #[tokio::test]
    async fn concurrent_misses_share_one_fetch() {
        let map: TtlMap<&'static str, u32> = TtlMap::new(Duration::from_secs(5));
        let calls = AtomicUsize::new(0);
        let release = Notify::new();
        let fetch = || async {
            calls.fetch_add(1, Ordering::SeqCst);
            release.notified().await;
            Ok::<_, ()>(3)
        };
        let mut misses = std::pin::pin!(futures::future::join_all(
            (0..8).map(|_| map.get_or_fetch("k", fetch))
        ));
        assert!(
            futures::poll!(&mut misses).is_pending(),
            "the leader's fetch holds every miss"
        );
        release.notify_one();
        assert_eq!(misses.await, vec![Ok(3); 8]);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn insert_on_a_full_bounded_map_evicts_the_oldest() {
        let map: TtlMap<u32, u32> = TtlMap::bounded(Duration::from_secs(60), 3);
        for k in 0..3 {
            map.insert(k, k);
            tokio::time::advance(Duration::from_millis(1)).await;
        }
        map.insert(1, 10);
        assert_eq!(map.len(), 3, "replacing a key needs no room");
        map.insert(3, 3);
        assert!(map.len() <= 3, "{}", map.len());
        assert_eq!(map.get_fresh(&0), None, "the oldest entry is evicted");
        assert_eq!(map.get_fresh(&1), Some(10));
        assert_eq!(map.get_fresh(&3), Some(3));
    }

    #[tokio::test(start_paused = true)]
    async fn insert_on_a_full_bounded_map_drops_expired_entries_first() {
        let map: TtlMap<u32, u32> = TtlMap::bounded(Duration::from_secs(1), 3);
        map.insert(0, 0);
        map.insert(1, 1);
        tokio::time::advance(Duration::from_secs(2)).await;
        map.insert(2, 2);
        map.insert(3, 3);
        assert_eq!(map.len(), 2, "both expired entries are swept");
        assert_eq!(map.get_fresh(&2), Some(2));
        assert_eq!(map.get_fresh(&3), Some(3));
    }

    #[tokio::test]
    async fn an_unbounded_map_keeps_every_insert() {
        let map: TtlMap<u32, u32> = TtlMap::new(Duration::from_secs(60));
        for k in 0..100 {
            map.insert(k, k);
        }
        assert_eq!(map.len(), 100);
    }

    #[tokio::test(start_paused = true)]
    async fn a_map_of_one_keeps_only_the_newest_entry() {
        let map: TtlMap<u32, u32> = TtlMap::bounded(Duration::from_secs(60), 1);
        for k in 0..5 {
            map.insert(k, k);
            tokio::time::advance(Duration::from_millis(1)).await;
            assert_eq!(map.len(), 1);
            assert_eq!(map.get_fresh(&k), Some(k));
        }
        assert_eq!(
            map.get_or_fetch(9, || async { Ok::<_, ()>(9) }).await,
            Ok(9)
        );
        assert_eq!(map.len(), 1);
        assert_eq!(map.get_fresh(&9), Some(9));
    }

    #[tokio::test]
    async fn a_full_map_evicts_in_batches_not_per_insert() {
        let map: TtlMap<u32, u32> = TtlMap::bounded(Duration::from_secs(60), 100);
        for k in 0..1_000 {
            map.insert(k, k);
        }
        assert!(map.len() <= 100, "{}", map.len());
        let passes = map.eviction_passes.load(Ordering::Relaxed);
        assert!(
            passes <= 1_000 / 10 + 1,
            "one scan per tenth of the map, not per insert: {passes}"
        );
        assert_eq!(map.get_fresh(&999), Some(999), "the newest entry stays");
    }

    #[tokio::test]
    async fn an_in_flight_fetch_survives_eviction_and_lands() {
        let map: TtlMap<u32, u32> = TtlMap::bounded(Duration::from_secs(60), 10);
        let release = Notify::new();
        let fetch = || async {
            release.notified().await;
            Ok::<_, ()>(42)
        };
        let mut pending = std::pin::pin!(map.get_or_fetch(1_000, fetch));
        assert!(futures::poll!(&mut pending).is_pending());
        for k in 0..100 {
            map.insert(k, k);
        }
        assert!(map.len() <= 11, "{}", map.len());
        release.notify_one();
        assert_eq!(pending.await, Ok(42));
        assert_eq!(map.get_fresh(&1_000), Some(42));
    }

    #[tokio::test]
    async fn a_leader_on_a_full_map_evicts_instead_of_clearing() {
        let map: TtlMap<u32, u32> = TtlMap::bounded(Duration::from_secs(60), 10);
        for k in 0..10 {
            map.insert(k, k);
        }
        assert_eq!(
            map.get_or_fetch(99, || async { Ok::<_, ()>(99) }).await,
            Ok(99)
        );
        assert!(map.len() <= 10, "{}", map.len());
        assert_eq!(map.get_fresh(&9), Some(9), "recent entries are kept");
    }

    /// Room for 10 values of 1,000 bytes and what the map adds to each.
    fn ten_kilobytes(ttl: Duration) -> TtlMap<u32, String> {
        TtlMap::bounded(ttl, 1_000).max_bytes(11_800, |_, value| value.capacity())
    }

    #[tokio::test(start_paused = true)]
    async fn a_byte_bound_holds_by_dropping_the_oldest_with_no_scan() {
        let map = ten_kilobytes(Duration::from_secs(60));
        for k in 0..500 {
            map.insert(k, "x".repeat(1_000));
            assert!(map.bytes() <= 11_800, "{}", map.bytes());
            tokio::time::advance(Duration::from_millis(1)).await;
        }
        assert_eq!(map.len(), 10);
        assert_eq!(map.get_fresh(&489), None);
        for k in 490..500 {
            assert!(map.get_fresh(&k).is_some(), "{k}");
        }
        assert_eq!(map.eviction_passes.load(Ordering::Relaxed), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn a_key_stored_again_takes_no_room_from_the_others() {
        let map = ten_kilobytes(Duration::from_secs(60));
        for k in 0..6 {
            map.insert(k, "x".repeat(1_000));
        }
        let full = map.bytes();
        for _ in 0..20 {
            map.insert(5, "x".repeat(1_000));
            map.insert(4, "x".repeat(500));
        }
        let records = 40 * size_of::<Stored<u32>>();
        assert_eq!((map.len(), map.bytes()), (6, full - 500 + records));

        // A fetch replaces an expired value the same way.
        let map = ten_kilobytes(Duration::from_secs(1)).keep_expired();
        for k in 0..8 {
            map.insert(k, "x".repeat(1_000));
        }
        tokio::time::advance(Duration::from_secs(2)).await;
        for k in (0..8).rev() {
            let again = map.get_or_fetch(k, || async { Ok::<_, ()>("x".repeat(1_000)) });
            again.await.unwrap();
        }
        assert!((0..8).all(|k| map.get_fresh(&k).is_some()));
        assert_eq!(map.bytes(), 8 * (full / 6), "the replaced records are gone");
    }

    #[tokio::test(start_paused = true)]
    async fn a_store_under_a_byte_bound_drops_the_expired() {
        let map = ten_kilobytes(Duration::from_secs(1));
        map.insert(0, "old".into());
        tokio::time::advance(Duration::from_millis(600)).await;
        map.insert(1, "newer".into());
        tokio::time::advance(Duration::from_millis(600)).await;
        let one = map.bytes() / 2;
        let stored = map.get_or_fetch(2, || async { Ok::<_, ()>("new".to_owned()) });
        stored.await.unwrap();
        assert_eq!((map.len(), map.get_stale(&0)), (2, None));
        assert!(map.get_fresh(&1).is_some() && map.get_fresh(&2).is_some());
        assert!(map.bytes().abs_diff(2 * one) < 10, "{}", map.bytes());

        // Asked to, a map keeps the expired until it needs their room.
        let keeping = ten_kilobytes(Duration::from_secs(1)).keep_expired();
        keeping.insert(0, "x".repeat(1_000));
        tokio::time::advance(Duration::from_secs(2)).await;
        let failed = keeping.get_or_fetch(1, || async { Err::<String, _>("down") });
        assert_eq!(failed.await, Err("down"));
        assert_eq!((keeping.len(), keeping.get_fresh(&0)), (1, None));
        assert!(keeping.get_stale(&0).is_some());
        for k in 1..=10 {
            keeping.insert(k, "x".repeat(1_000));
        }
        assert_eq!((keeping.len(), keeping.get_stale(&0)), (10, None));

        // The other maps keep an expired value for `get_stale`.
        let kept: TtlMap<u32, u32> = TtlMap::bounded(Duration::from_secs(1), 10);
        kept.insert(0, 0);
        tokio::time::advance(Duration::from_secs(2)).await;
        kept.insert(1, 1);
        assert_eq!((kept.len(), kept.get_stale(&0)), (2, Some(0)));
    }

    #[tokio::test]
    async fn a_value_over_the_byte_bound_answers_its_waiters_and_is_not_kept() {
        let map = ten_kilobytes(Duration::from_secs(60));
        let (calls, release) = (AtomicUsize::new(0), Notify::new());
        let fetch = || async {
            calls.fetch_add(1, Ordering::SeqCst);
            release.notified().await;
            Ok::<_, ()>("x".repeat(20_000))
        };
        let mut held: Vec<Option<()>> = vec![Some(()); 4];
        let plain = futures::future::join_all((0..4).map(|_| map.get_or_fetch(1, fetch)));
        let holding = futures::future::join_all(
            held.iter_mut()
                .map(|held| map.get_or_fetch_holding_shared(1, held, async |()| fetch().await)),
        );
        let mut all = std::pin::pin!(futures::future::join(plain, holding));
        assert!(futures::poll!(&mut all).is_pending());
        release.notify_one();
        let (plain, holding) = tokio::time::timeout(Duration::from_secs(5), all)
            .await
            .expect("one fetch answers every caller");
        assert!(plain.iter().all(|v| v.as_ref().unwrap().len() == 20_000));
        assert!(
            holding
                .iter()
                .all(|v| v.as_ref().unwrap().as_ref().unwrap().len() == 20_000)
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!((map.len(), map.bytes()), (0, 0));

        map.insert(1, "small".into());
        map.insert(1, "x".repeat(20_000));
        assert_eq!(map.get_fresh(&1), None, "nor is the value it replaces");
    }

    #[tokio::test]
    async fn a_fetch_without_a_value_leaves_nothing_under_a_byte_bound() {
        let map = Arc::new(ten_kilobytes(Duration::from_secs(60)));
        let failures = (0..4).map(|_| {
            map.get_or_fetch_shared(1, || async {
                tokio::task::yield_now().await;
                Err::<String, _>("down")
            })
        });
        let answers = futures::future::join_all(failures).await;
        assert_eq!(answers, vec![Err("down"); 4]);
        assert!(map.is_empty());

        let mut cancelled = Box::pin(map.get_or_fetch(2, std::future::pending::<Result<_, ()>>));
        assert!(futures::poll!(&mut cancelled).is_pending());
        assert_eq!(map.len(), 1);
        drop(cancelled);
        assert!(map.is_empty());
    }

    #[tokio::test]
    async fn clearing_a_map_resets_its_bytes() {
        let map = ten_kilobytes(Duration::from_secs(60));
        for k in 0..10 {
            map.insert(k, "x".repeat(1_000));
        }
        map.clear();
        assert_eq!((map.len(), map.bytes()), (0, 0));
        for k in 0..10 {
            map.insert(k, "x".repeat(1_000));
        }
        assert_eq!(map.len(), 10);
    }

    #[tokio::test(start_paused = true)]
    async fn an_entry_dropped_while_it_is_fetched_again_keeps_the_fetch() {
        let map = ten_kilobytes(Duration::from_secs(1));
        map.insert(1, "old".into());
        tokio::time::advance(Duration::from_secs(2)).await;
        let release = Notify::new();
        let fetch = || async {
            release.notified().await;
            Ok::<_, ()>("new".to_owned())
        };
        let mut leader = std::pin::pin!(map.get_or_fetch(1, fetch));
        assert!(futures::poll!(&mut leader).is_pending());
        map.insert(2, "other".into());
        assert_eq!(map.get_stale(&1), None);
        let mut waiter = std::pin::pin!(map.get_or_fetch(1, || async { Err::<String, _>(()) }));
        assert!(futures::poll!(&mut waiter).is_pending());
        release.notify_one();
        assert_eq!(leader.await.as_deref(), Ok("new"));
        assert_eq!(waiter.await.as_deref(), Ok("new"));
    }

    #[tokio::test]
    async fn much_is_freed_on_another_thread() {
        struct Freed(std::sync::mpsc::Sender<std::thread::ThreadId>);
        impl Drop for Freed {
            fn drop(&mut self) {
                let _ = self.0.send(std::thread::current().id());
            }
        }
        for (bytes, elsewhere) in [(FREED_HERE, false), (FREED_HERE + 1, true)] {
            let map: TtlMap<u32, (usize, Arc<Freed>)> = TtlMap::new(Duration::from_secs(60))
                .max_bytes(2 * FREED_HERE, |_, (bytes, _)| *bytes);
            let (freed, on) = std::sync::mpsc::channel();
            // What the map adds to each entry makes up the difference.
            let structs = {
                map.insert(0, (0, Arc::new(Freed(std::sync::mpsc::channel().0))));
                let structs = map.bytes();
                map.clear();
                structs
            };
            map.insert(1, (bytes - structs, Arc::new(Freed(freed))));
            let other = Arc::new(Freed(std::sync::mpsc::channel().0));
            map.insert(2, (2 * FREED_HERE - structs, other));
            let on = on.recv_timeout(Duration::from_secs(5)).unwrap();
            assert_eq!(on != std::thread::current().id(), elsewhere, "{bytes}");

            let (freed, on) = std::sync::mpsc::channel();
            map.clear();
            map.insert(1, (bytes - structs, Arc::new(Freed(freed))));
            map.clear();
            assert_eq!((map.len(), map.bytes()), (0, 0));
            let on = on.recv_timeout(Duration::from_secs(5)).unwrap();
            assert_eq!(on != std::thread::current().id(), elsewhere, "{bytes}");
        }
    }

    #[test]
    fn a_json_weight_counts_nodes_arrays_and_strings() {
        let rows = |n: usize| {
            let row = serde_json::json!({ "id": 1 });
            Value::Array(vec![row; n])
        };
        // Each row's object holds a whole node.
        assert!(json_bytes(&rows(100)) > 100 * 11 * size_of::<Value>());
        let twice = json_bytes(&rows(200));
        assert!(twice.abs_diff(2 * json_bytes(&rows(100))) < 100);
        assert_eq!(
            json_bytes(&serde_json::json!([null, 1, true, {}])),
            4 * size_of::<Value>()
        );
        assert_eq!(json_bytes(&Value::String("x".repeat(500))), 500);
    }

    /// A caller that waits on another's fetch drops what it holds first and
    /// gets the leader's value; the leader keeps what it holds.
    #[tokio::test]
    async fn a_waiter_drops_what_it_holds_before_waiting() {
        let map: Arc<TtlMap<&'static str, u32>> = Arc::new(TtlMap::new(Duration::from_secs(60)));
        let connection = Arc::new(());
        let release = Arc::new(tokio::sync::Notify::new());
        let leader = {
            let (map, release) = (map.clone(), release.clone());
            let mut held = Some(connection.clone());
            tokio::spawn(async move {
                let value = map
                    .get_or_fetch_holding_shared("page", &mut held, async |_: &mut Arc<()>| {
                        release.notified().await;
                        Ok::<u32, ()>(7)
                    })
                    .await;
                (value, held.is_some())
            })
        };
        tokio::time::sleep(Duration::from_millis(50)).await;
        let waiter = {
            let map = map.clone();
            let mut held = Some(connection.clone());
            tokio::spawn(async move {
                let value = map
                    .get_or_fetch_holding_shared("page", &mut held, async |_: &mut Arc<()>| {
                        Ok::<u32, ()>(0)
                    })
                    .await;
                (value, held.is_some())
            })
        };
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(
            Arc::strong_count(&connection),
            2,
            "only the leader still holds a clone"
        );
        release.notify_one();
        assert_eq!(leader.await.unwrap(), (Ok(Some(7)), true));
        assert_eq!(waiter.await.unwrap(), (Ok(Some(7)), false));
        // A hit leaves what the caller holds with it.
        let mut held = Some(connection.clone());
        let hit = map
            .get_or_fetch_holding_shared("page", &mut held, async |_: &mut Arc<()>| {
                Ok::<u32, ()>(0)
            })
            .await;
        assert_eq!((hit, held.is_some()), (Ok(Some(7)), true));
    }

    /// A caller of `map` sharing failures, fetching through `gate` an `Err`.
    fn failing_caller(
        map: &Arc<TtlMap<&'static str, u32>>,
        gate: &Arc<Gate>,
        error: &'static str,
    ) -> tokio::task::JoinHandle<Result<u32, &'static str>> {
        let (map, gate) = (map.clone(), gate.clone());
        tokio::spawn(async move {
            map.get_or_fetch_shared("k", || async move {
                gate.pass().await;
                Err(error)
            })
            .await
        })
    }

    /// A caller of `map` sharing failures whose own fetch (if it led one)
    /// answers `Ok(2)`.
    fn waiting_caller(
        map: &Arc<TtlMap<&'static str, u32>>,
    ) -> tokio::task::JoinHandle<Result<u32, &'static str>> {
        let map = map.clone();
        tokio::spawn(async move {
            map.get_or_fetch_shared("k", || async { Ok::<_, &'static str>(2) })
                .await
        })
    }

    /// Stops waiters where they decide again after a wake; returns what
    /// lets them go.
    fn pause_waiters(map: &TtlMap<&'static str, u32>) -> Arc<tokio::sync::Semaphore> {
        let pause = Arc::new(tokio::sync::Semaphore::new(0));
        *map.pause.lock().unwrap() = Some(pause.clone());
        pause
    }

    fn release_waiters(map: &TtlMap<&'static str, u32>, pause: &tokio::sync::Semaphore) {
        *map.pause.lock().unwrap() = None;
        pause.close();
    }

    #[tokio::test(start_paused = true)]
    async fn a_shared_failure_reaches_every_waiter_of_its_flight() {
        let map = Arc::new(TtlMap::new(Duration::from_secs(60)));
        let gate = Arc::new(Gate::default());
        let callers: Vec<_> = (0..9)
            .map(|_| failing_caller(&map, &gate, "down"))
            .collect();
        tokio::time::sleep(Duration::from_millis(1)).await;
        assert_eq!(gate.reads(), 1, "one fetch in flight");
        let opened = Instant::now();
        gate.open();
        for caller in callers {
            assert_eq!(caller.await.unwrap(), Err("down"));
        }
        assert_eq!(gate.reads(), 1, "no waiter fetched again");
        assert!(opened.elapsed() <= WAIT_RECHECK, "{:?}", opened.elapsed());
    }

    #[tokio::test(start_paused = true)]
    async fn the_unshared_forms_keep_failures_private() {
        let map: Arc<TtlMap<&'static str, u32>> = Arc::new(TtlMap::new(Duration::from_secs(60)));
        let gate = Arc::new(Gate::default());
        let callers: Vec<_> = (0..9)
            .map(|_| {
                let (map, gate) = (map.clone(), gate.clone());
                tokio::spawn(async move {
                    map.get_or_fetch("k", || async move {
                        gate.pass().await;
                        Err::<u32, &str>("down")
                    })
                    .await
                })
            })
            .collect();
        tokio::time::sleep(Duration::from_millis(1)).await;
        gate.open();
        for caller in callers {
            assert_eq!(caller.await.unwrap(), Err("down"));
        }
        assert_eq!(
            gate.reads(),
            9,
            "each waiter fetched again, one after another"
        );

        // A sharing caller that waits on an unsharing leader fetches again.
        let gate = Arc::new(Gate::default());
        let leader = {
            let (map, gate) = (map.clone(), gate.clone());
            tokio::spawn(async move {
                map.get_or_fetch("k", || async move {
                    gate.pass().await;
                    Err::<u32, &str>("down")
                })
                .await
            })
        };
        tokio::time::sleep(Duration::from_millis(1)).await;
        let waiter = waiting_caller(&map);
        tokio::time::sleep(Duration::from_millis(1)).await;
        gate.open();
        assert_eq!(leader.await.unwrap(), Err("down"));
        assert_eq!(waiter.await.unwrap(), Ok(2));
    }

    #[tokio::test]
    async fn a_caller_after_a_failed_flight_fetches_anew() {
        let map: TtlMap<&'static str, u32> = TtlMap::new(Duration::from_secs(60));
        let runs = AtomicUsize::new(0);
        let fetch = || async {
            runs.fetch_add(1, Ordering::SeqCst);
            Err::<u32, &str>("down")
        };
        assert_eq!(map.get_or_fetch_shared("k", fetch).await, Err("down"));
        assert_eq!(map.get_or_fetch_shared("k", fetch).await, Err("down"));
        assert_eq!(runs.load(Ordering::SeqCst), 2, "a failure is not kept");
        assert_eq!(
            map.get_or_fetch_shared("k", || async { Ok::<_, &str>(1) })
                .await,
            Ok(1)
        );
    }

    /// The order a waiter reads in: it is held where it decides again after
    /// a wake, before it reads the slot, while its leader fails, sets the
    /// failure, clears the slot and wakes it. It takes the failure; it does
    /// not lead a fetch of its own.
    #[tokio::test(start_paused = true)]
    async fn a_waiter_that_wakes_as_its_leader_fails_takes_the_failure() {
        let map = Arc::new(TtlMap::new(Duration::from_secs(60)));
        let gate = Arc::new(Gate::default());
        let leader = failing_caller(&map, &gate, "down");
        tokio::time::sleep(Duration::from_millis(1)).await;
        let pause = pause_waiters(&map);
        let waiter = waiting_caller(&map);
        map.paused.notified().await;
        gate.open();
        assert_eq!(leader.await.unwrap(), Err("down"));
        release_waiters(&map, &pause);
        assert_eq!(waiter.await.unwrap(), Err("down"));
        assert_eq!(gate.reads(), 1);
    }

    /// Flight 1 fails and, before its waiter decides again, a new caller
    /// installs flight 2 (never opened): the waiter answers flight 1's
    /// failure without waiting on flight 2.
    #[tokio::test(start_paused = true)]
    async fn a_waiter_takes_its_own_flights_failure() {
        let map = Arc::new(TtlMap::new(Duration::from_secs(60)));
        let first = Arc::new(Gate::default());
        let leader = failing_caller(&map, &first, "first");
        tokio::time::sleep(Duration::from_millis(1)).await;
        let pause = pause_waiters(&map);
        let waiter = waiting_caller(&map);
        map.paused.notified().await;
        first.open();
        assert_eq!(leader.await.unwrap(), Err("first"));
        let second = Arc::new(Gate::default());
        let successor = failing_caller(&map, &second, "second");
        tokio::time::sleep(Duration::from_millis(1)).await;
        assert_eq!(second.reads(), 1, "flight 2 is in the slot");
        release_waiters(&map, &pause);
        let answer = tokio::time::timeout(Duration::from_secs(5), waiter).await;
        assert_eq!(
            answer.expect("answered by its own flight").unwrap(),
            Err("first")
        );
        successor.abort();
    }

    /// A waiter held between deciding to wait and parking, while its leader
    /// fails, clears the slot and wakes its waiters, still takes that wake at
    /// once: it subscribed under the slot's lock. Subscribed as it parked, it
    /// would miss it and sleep the whole [`WAIT_RECHECK`] first. Paused time
    /// makes the two exactly 0 and 250 ms.
    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_waiter_held_before_it_parks_takes_its_leaders_wake() {
        for holding in [false, true] {
            let map: Arc<TtlMap<&'static str, u32>> =
                Arc::new(TtlMap::new(Duration::from_secs(60)));
            let gate = Arc::new(Gate::default());
            let leader = {
                let (map, gate) = (map.clone(), gate.clone());
                let fetch = move || async move {
                    gate.pass().await;
                    Err::<u32, &str>("down")
                };
                tokio::spawn(async move {
                    if holding {
                        map.get_or_fetch_holding_shared("k", &mut Some(()), async |_: &mut ()| {
                            fetch().await
                        })
                        .await
                    } else {
                        map.get_or_fetch_shared("k", fetch).await.map(Some)
                    }
                })
            };
            tokio::time::sleep(Duration::from_millis(1)).await;
            let pause = Arc::new(tokio::sync::Semaphore::new(0));
            *map.wait_pause.lock().unwrap() = Some(pause.clone());
            let waiter = {
                let map = map.clone();
                tokio::spawn(async move {
                    if holding {
                        map.get_or_fetch_holding_shared("k", &mut Some(()), async |_: &mut ()| {
                            Ok::<u32, &str>(1)
                        })
                        .await
                    } else {
                        map.get_or_fetch_shared("k", || async { Ok::<u32, &str>(1) })
                            .await
                            .map(Some)
                    }
                })
            };
            map.wait_paused.notified().await;
            gate.open();
            assert_eq!(leader.await.unwrap(), Err("down"));
            *map.wait_pause.lock().unwrap() = None;
            pause.close();
            let parked = Instant::now();
            assert_eq!(waiter.await.unwrap(), Err("down"), "holding={holding}");
            assert_eq!(
                parked.elapsed(),
                Duration::ZERO,
                "woken by its leader, not by the recheck (holding={holding})"
            );
            assert_eq!(gate.reads(), 1);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_cancelled_shared_leader_hands_the_key_on() {
        let map = Arc::new(TtlMap::new(Duration::from_secs(60)));
        let gate = Arc::new(Gate::default());
        let leader = failing_caller(&map, &gate, "down");
        tokio::time::sleep(Duration::from_millis(1)).await;
        let runs = Arc::new(AtomicUsize::new(0));
        let waiters: Vec<_> = (0..3)
            .map(|_| {
                let (map, runs) = (map.clone(), runs.clone());
                tokio::spawn(async move {
                    map.get_or_fetch_shared("k", || async move {
                        runs.fetch_add(1, Ordering::SeqCst);
                        tokio::time::sleep(Duration::from_millis(10)).await;
                        Ok::<_, &str>(7)
                    })
                    .await
                })
            })
            .collect();
        tokio::time::sleep(Duration::from_millis(1)).await;
        leader.abort();
        assert!(leader.await.unwrap_err().is_cancelled());
        for waiter in waiters {
            assert_eq!(waiter.await.unwrap(), Ok(7));
        }
        assert_eq!(
            runs.load(Ordering::SeqCst),
            1,
            "one waiter led the next fetch"
        );
        assert_eq!(gate.reads(), 1);
    }

    /// A holding caller sharing failures, its own fetch answering `Ok(1)`:
    /// its answer and whether it still holds.
    fn holding_caller(
        map: &Arc<TtlMap<&'static str, u32>>,
    ) -> tokio::task::JoinHandle<(Result<Option<u32>, &'static str>, bool)> {
        let map = map.clone();
        tokio::spawn(async move {
            let mut held = Some(());
            let value = map
                .get_or_fetch_holding_shared("page", &mut held, async |_: &mut ()| {
                    Ok::<u32, &str>(1)
                })
                .await;
            (value, held.is_some())
        })
    }

    #[tokio::test(start_paused = true)]
    async fn a_shared_holding_failure_reaches_its_waiters() {
        for cancel in [false, true] {
            let map: Arc<TtlMap<&'static str, u32>> =
                Arc::new(TtlMap::new(Duration::from_secs(60)));
            let release = Arc::new(Notify::new());
            let leader = {
                let (map, release) = (map.clone(), release.clone());
                tokio::spawn(async move {
                    map.get_or_fetch_holding_shared("page", &mut Some(()), async |_: &mut ()| {
                        release.notified().await;
                        Err::<u32, &str>("down")
                    })
                    .await
                })
            };
            tokio::time::sleep(Duration::from_millis(1)).await;
            let waiters: Vec<_> = (0..3).map(|_| holding_caller(&map)).collect();
            tokio::time::sleep(Duration::from_millis(1)).await;
            if cancel {
                leader.abort();
                let _ = leader.await;
            } else {
                release.notify_one();
                assert_eq!(leader.await.unwrap(), Err("down"));
            }
            for waiter in waiters {
                let expected = if cancel { Ok(None) } else { Err("down") };
                assert_eq!(waiter.await.unwrap(), (expected, false), "cancel={cancel}");
            }
        }
    }

    /// A leader whose read scope was cut when its fetch failed hands the cut
    /// to its waiters' scopes, each counted once as `shared`; a failure
    /// without a cut leaves them uncut.
    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_cut_reaches_the_waiters_scopes() {
        use catalyst_db::read_scope::ReadScope;
        let recorder = dcl_metrics::Registry::new(&[read_scope::FAMILIES])
            .unwrap()
            .builder(dcl_metrics::PrometheusBuilder::new())
            .unwrap()
            .build_recorder();
        let metrics = recorder.handle();
        let _recording = dcl_metrics::set_default_local_recorder(&recorder);
        for cut in [true, false] {
            let map: Arc<TtlMap<&'static str, u32>> =
                Arc::new(TtlMap::new(Duration::from_secs(60)));
            let gate = Arc::new(Gate::default());
            let route = if cut {
                "/test/lead"
            } else {
                "/test/lead-uncut"
            };
            let leader = {
                let (map, gate) = (map.clone(), gate.clone());
                tokio::spawn(read_scope::scope(
                    ReadScope::new(route, "req-lead", None),
                    async move {
                        map.get_or_fetch_shared("rate", || async move {
                            gate.pass().await;
                            if cut {
                                read_scope::count_cut();
                            }
                            Err::<u32, &str>("down")
                        })
                        .await
                    },
                ))
            };
            tokio::time::sleep(Duration::from_millis(1)).await;
            let waiters: Vec<_> = (0..3)
                .map(|i| {
                    let map = map.clone();
                    let scope = ReadScope::new("/test/wait", format!("req-{i}"), None);
                    let task = tokio::spawn(read_scope::scope(scope.clone(), async move {
                        map.get_or_fetch_shared("rate", || async { Ok::<_, &str>(1) })
                            .await
                    }));
                    (scope, task)
                })
                .collect();
            tokio::time::sleep(Duration::from_millis(1)).await;
            gate.open();
            assert_eq!(leader.await.unwrap(), Err("down"));
            for (scope, task) in waiters {
                assert_eq!(task.await.unwrap(), Err("down"));
                assert_eq!(scope.cut(), cut, "cut={cut}");
            }
        }
        let rendered = metrics.render();
        let mut lines: Vec<_> = rendered
            .lines()
            .filter(|l| l.starts_with("dcl_read_"))
            .collect();
        lines.sort_unstable();
        assert_eq!(
            lines,
            [
                r#"dcl_read_requests_total{route="/test/lead"} 1"#,
                r#"dcl_read_requests_total{route="/test/lead-uncut"} 1"#,
                r#"dcl_read_requests_total{route="/test/wait"} 6"#,
                r#"dcl_read_statements_cancelled_total{route="/test/lead",statement="unnamed",reason="statement_bound"} 1"#,
                r#"dcl_read_statements_cancelled_total{route="/test/wait",statement="unnamed",reason="shared"} 3"#,
            ],
            "{rendered}"
        );
    }

    /// Records the read-scope counters on this thread into `$metrics` (a
    /// handle to render) while the enclosing block runs.
    macro_rules! record_cuts {
        ($metrics:ident) => {
            let recorder = dcl_metrics::Registry::new(&[read_scope::FAMILIES])
                .unwrap()
                .builder(dcl_metrics::PrometheusBuilder::new())
                .unwrap()
                .build_recorder();
            let $metrics = recorder.handle();
            let _recording = dcl_metrics::set_default_local_recorder(&recorder);
        };
    }

    /// The cut counter's lines in `rendered`, sorted.
    fn cut_lines(rendered: &str) -> Vec<String> {
        let mut lines: Vec<String> = rendered
            .lines()
            .filter(|l| l.starts_with("dcl_read_statements_cancelled_total"))
            .map(String::from)
            .collect();
        lines.sort_unstable();
        lines
    }

    /// A request on `route`, named `id`, running `body` in its read scope.
    fn request<F>(
        route: &'static str,
        id: &'static str,
        body: F,
    ) -> tokio::task::JoinHandle<F::Output>
    where
        F: Future + Send + 'static,
        F::Output: Send + 'static,
    {
        let scope = read_scope::ReadScope::new(route, id, None);
        tokio::spawn(read_scope::scope(scope, body))
    }

    /// Once `leader` leads `map`'s shared fetch of `rate` (held at `gate`),
    /// a waiter request (`/test/wait`) waits on it and the gate opens: the
    /// leader's answer, the waiter's, and whether the waiter was cut.
    async fn wait_on_the_leader(
        map: &Arc<TtlMap<&'static str, u32>>,
        gate: &Gate,
        leader: tokio::task::JoinHandle<Result<u32, &'static str>>,
    ) -> (Result<u32, &'static str>, Result<u32, &'static str>, bool) {
        tokio::time::sleep(Duration::from_millis(1)).await;
        let scope = read_scope::ReadScope::new("/test/wait", "req-wait", None);
        let waiter = {
            let map = map.clone();
            tokio::spawn(read_scope::scope(scope.clone(), async move {
                map.get_or_fetch_shared("rate", || async { Ok::<_, &str>(1) })
                    .await
            }))
        };
        tokio::time::sleep(Duration::from_millis(1)).await;
        assert_eq!(gate.reads(), 1, "the waiter waits on the leader's fetch");
        gate.open();
        let leader = leader.await.unwrap();
        (leader, waiter.await.unwrap(), scope.cut())
    }

    /// T1: the leader's request was cut before its fetch (a read it absorbed,
    /// say), and the fetch then fails for another reason. The waiter takes
    /// that failure uncut: the cut was not its read's.
    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_cut_met_before_the_read_is_not_handed_to_its_waiters() {
        record_cuts!(metrics);
        let map = Arc::new(TtlMap::new(Duration::from_secs(60)));
        let gate = Arc::new(Gate::default());
        let leader = {
            let (map, gate) = (map.clone(), gate.clone());
            request("/test/lead", "req-lead", async move {
                read_scope::count_cut_as("test.before");
                map.get_or_fetch_shared("rate", || async move {
                    gate.pass().await;
                    Err::<u32, &str>("upstream 502")
                })
                .await
            })
        };
        let answers = wait_on_the_leader(&map, &gate, leader).await;
        assert_eq!(answers, (Err("upstream 502"), Err("upstream 502"), false));
        assert_eq!(
            cut_lines(&metrics.render()),
            [
                r#"dcl_read_statements_cancelled_total{route="/test/lead",statement="test.before",reason="statement_bound"} 1"#
            ]
        );
    }

    /// T2: the leader's request was counted for a cut under one statement,
    /// and its fetch is then cut under another. The waiter is counted
    /// `shared` under the fetch's statement, not the request's first.
    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_read_cut_after_its_request_was_hands_on_its_own_cut() {
        record_cuts!(metrics);
        let map = Arc::new(TtlMap::new(Duration::from_secs(60)));
        let gate = Arc::new(Gate::default());
        let leader = {
            let (map, gate) = (map.clone(), gate.clone());
            request("/test/lead", "req-lead", async move {
                read_scope::count_cut_as("test.before");
                map.get_or_fetch_shared("rate", || async move {
                    gate.pass().await;
                    read_scope::count_cut_as("test.read");
                    Err::<u32, &str>("cut")
                })
                .await
            })
        };
        let answers = wait_on_the_leader(&map, &gate, leader).await;
        assert_eq!(answers, (Err("cut"), Err("cut"), true));
        assert_eq!(
            cut_lines(&metrics.render()),
            [
                r#"dcl_read_statements_cancelled_total{route="/test/lead",statement="test.before",reason="statement_bound"} 1"#,
                r#"dcl_read_statements_cancelled_total{route="/test/wait",statement="test.read",reason="shared"} 1"#,
            ]
        );
    }

    /// T3: a sibling future of the leader's request (a `join!`) is cut while
    /// the fetch is in flight, and the fetch fails for another reason. The
    /// waiter takes the failure uncut.
    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_siblings_cut_while_the_read_runs_is_not_handed_on() {
        record_cuts!(metrics);
        let map = Arc::new(TtlMap::new(Duration::from_secs(60)));
        let gate = Arc::new(Gate::default());
        let leader = {
            let (map, gate) = (map.clone(), gate.clone());
            request("/test/lead", "req-lead", async move {
                // The fetch is polled first, so it is in flight (at the
                // gate) when the sibling is cut.
                let (answer, ()) = tokio::join!(
                    map.get_or_fetch_shared("rate", || async move {
                        gate.pass().await;
                        Err::<u32, &str>("upstream 502")
                    }),
                    async { read_scope::count_cut_as("test.sibling") },
                );
                answer
            })
        };
        let answers = wait_on_the_leader(&map, &gate, leader).await;
        assert_eq!(answers, (Err("upstream 502"), Err("upstream 502"), false));
        assert_eq!(
            cut_lines(&metrics.render()),
            [
                r#"dcl_read_statements_cancelled_total{route="/test/lead",statement="test.sibling",reason="statement_bound"} 1"#
            ]
        );
    }

    /// T4: the leader's fetch reads another shared key, which fails after a
    /// cut, and fails with it: whether the leader led that inner read itself
    /// or waited on another request's, the outer read's waiter is counted
    /// `shared` under the inner read's statement.
    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_nested_reads_cut_reaches_the_outer_reads_waiters() {
        for inner_led_by_another in [false, true] {
            record_cuts!(metrics);
            let map = Arc::new(TtlMap::new(Duration::from_secs(60)));
            let inner_gate = Arc::new(Gate::default());
            let inner_read = {
                let gate = inner_gate.clone();
                move || async move {
                    gate.pass().await;
                    read_scope::count_cut_as("test.inner");
                    Err::<u32, &str>("cut")
                }
            };
            let other = inner_led_by_another.then(|| {
                let (map, inner_read) = (map.clone(), inner_read.clone());
                request("/test/other", "req-other", async move {
                    map.get_or_fetch_shared("inner", inner_read).await
                })
            });
            tokio::time::sleep(Duration::from_millis(1)).await;
            let gate = Arc::new(Gate::default());
            let leader = {
                let (map, inner, gate) = (map.clone(), map.clone(), gate.clone());
                request("/test/lead", "req-lead", async move {
                    map.get_or_fetch_shared("rate", || async move {
                        gate.pass().await;
                        inner.get_or_fetch_shared("inner", inner_read).await
                    })
                    .await
                })
            };
            // The inner read ends once the leader's fetch has reached it:
            // as its leader, or as a waiter on the other request's.
            let opener = tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(5)).await;
                inner_gate.open();
            });
            let answers = wait_on_the_leader(&map, &gate, leader).await;
            opener.await.unwrap();
            assert_eq!(
                answers,
                (Err("cut"), Err("cut"), true),
                "{inner_led_by_another}"
            );
            let lead = if let Some(other) = other {
                assert_eq!(other.await.unwrap(), Err("cut"));
                [
                    r#"dcl_read_statements_cancelled_total{route="/test/lead",statement="test.inner",reason="shared"} 1"#,
                    r#"dcl_read_statements_cancelled_total{route="/test/other",statement="test.inner",reason="statement_bound"} 1"#,
                ]
                .to_vec()
            } else {
                [r#"dcl_read_statements_cancelled_total{route="/test/lead",statement="test.inner",reason="statement_bound"} 1"#].to_vec()
            };
            let mut expected = lead;
            expected.push(
                r#"dcl_read_statements_cancelled_total{route="/test/wait",statement="test.inner",reason="shared"} 1"#,
            );
            assert_eq!(
                cut_lines(&metrics.render()),
                expected,
                "{inner_led_by_another}"
            );
        }
    }

    /// T5: the leader's fetch is cut in a task it spawned on the read path
    /// ([`read_scope::spawn`]): the waiter is counted `shared` under it.
    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_cut_in_a_task_the_read_spawned_is_handed_on() {
        record_cuts!(metrics);
        let map = Arc::new(TtlMap::new(Duration::from_secs(60)));
        let gate = Arc::new(Gate::default());
        let leader = {
            let (map, gate) = (map.clone(), gate.clone());
            request("/test/lead", "req-lead", async move {
                map.get_or_fetch_shared("rate", || async move {
                    gate.pass().await;
                    read_scope::spawn(async { read_scope::count_cut_as("test.spawned") })
                        .await
                        .unwrap();
                    Err::<u32, &str>("cut")
                })
                .await
            })
        };
        let answers = wait_on_the_leader(&map, &gate, leader).await;
        assert_eq!(answers, (Err("cut"), Err("cut"), true));
        assert_eq!(
            cut_lines(&metrics.render()),
            [
                r#"dcl_read_statements_cancelled_total{route="/test/lead",statement="test.spawned",reason="statement_bound"} 1"#,
                r#"dcl_read_statements_cancelled_total{route="/test/wait",statement="test.spawned",reason="shared"} 1"#,
            ]
        );
    }

    /// T6, the other boundary from T1: the fetch meets a cut, absorbs it (it
    /// goes on with a shorter answer) and then fails for another reason.
    /// That cut was the read's, so its waiter is counted `shared` under it
    /// and answers as the leader does, whose own request was cut too.
    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_cut_the_read_absorbed_is_still_handed_on() {
        record_cuts!(metrics);
        let map = Arc::new(TtlMap::new(Duration::from_secs(60)));
        let gate = Arc::new(Gate::default());
        let leader = {
            let (map, gate) = (map.clone(), gate.clone());
            request("/test/lead", "req-lead", async move {
                map.get_or_fetch_shared("rate", || async move {
                    gate.pass().await;
                    read_scope::count_cut_as("test.absorbed");
                    let shorter: Vec<u32> = Vec::new();
                    assert!(shorter.is_empty(), "the cut is absorbed");
                    Err::<u32, &str>("upstream 502")
                })
                .await
            })
        };
        let answers = wait_on_the_leader(&map, &gate, leader).await;
        assert_eq!(answers, (Err("upstream 502"), Err("upstream 502"), true));
        assert_eq!(
            cut_lines(&metrics.render()),
            [
                r#"dcl_read_statements_cancelled_total{route="/test/lead",statement="test.absorbed",reason="statement_bound"} 1"#,
                r#"dcl_read_statements_cancelled_total{route="/test/wait",statement="test.absorbed",reason="shared"} 1"#,
            ]
        );
    }

    /// A fetch led outside any read scope (a job warming the memo) records no
    /// cut, so it hands none to its waiters.
    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_read_led_outside_a_read_scope_hands_on_no_cut() {
        record_cuts!(metrics);
        let map = Arc::new(TtlMap::new(Duration::from_secs(60)));
        let gate = Arc::new(Gate::default());
        let leader = {
            let (map, gate) = (map.clone(), gate.clone());
            tokio::spawn(async move {
                map.get_or_fetch_shared("rate", || async move {
                    gate.pass().await;
                    read_scope::count_cut_as("test.unscoped");
                    Err::<u32, &str>("cut")
                })
                .await
            })
        };
        let answers = wait_on_the_leader(&map, &gate, leader).await;
        assert_eq!(answers, (Err("cut"), Err("cut"), false));
        assert!(cut_lines(&metrics.render()).is_empty());
    }
}
