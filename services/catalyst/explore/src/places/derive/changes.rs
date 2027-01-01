//! A hint for the current lease only. The active deployment set in PostgreSQL
//! owns membership. Compare compact integer keys on scene wakes, then fetch
//! full metadata only for additions. Any ambiguity waits for reconciliation.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use sqlx::{PgConnection, PgPool};
use tokio::time::Instant;

use super::{DeriveScope, MAX_KEPT};

const MAX_DELTA: usize = 128;

// Corrections under an existing deployment ID are picked up on the
// regular reconciliation deadline.
const ACTIVE: &str = concat!(
    "SELECT d.id",
    active_scenes!("$1"),
    " ORDER BY d.id LIMIT $2"
);

/// The departed places whose base parcel no active scene holds, and whether
/// their scene was unpublished rather than replaced.
const VACANT: &str = "
    SELECT gone.id, d.id IS NOT NULL AND d.deleter_deployment IS NULL
    FROM unnest($1::int[], $2::text[]) AS gone(id, place)
    JOIN explore.place p ON p.id = gone.place
    LEFT JOIN content.deployments d ON d.id = gone.id
    WHERE NOT EXISTS (
        SELECT 1 FROM content.active_pointers a WHERE a.pointer = p.base_position
    )";

/// A pending scene hint can run only after the first complete walk.
/// Keep a single permit while requests coalesce, even during a refresh.
#[derive(Default)]
pub(super) struct Wakes {
    pub index: Option<Index>,
    check_after: Option<Instant>,
}

impl Wakes {
    pub async fn wait(&self, signal: &tokio::sync::Notify) -> &Index {
        let Some(index) = &self.index else {
            return std::future::pending().await;
        };
        if let Some(after) = self.check_after {
            tokio::time::sleep_until(after).await;
        }
        signal.notified().await;
        index
    }

    pub fn probed(&mut self, success: bool) {
        self.check_after = Some(Instant::now() + Duration::from_secs(30));
        if !success {
            self.index = None;
        }
    }
}

#[derive(Default)]
pub(super) struct Index {
    // A rejected scene has a deployment ID but no projected place.
    // Remember it after reconciliation so it cannot block unrelated wakes.
    places: HashMap<i32, Option<Arc<str>>>,
    /// The places on the parcels of each scene that could not be read.
    unread: HashMap<i32, Arc<[String]>>,
    ambiguous: bool,
}

impl Index {
    pub fn record(&mut self, deployment: i32, place: Option<&str>) {
        if self.places.len() >= MAX_KEPT {
            self.ambiguous = true;
        } else {
            self.places.insert(deployment, place.map(Arc::from));
        }
    }

    pub fn unread(&mut self, deployment: i32, places: Vec<String>) {
        self.unread.insert(deployment, places.into());
    }

    /// Takes out of `replaced` the places on the parcels of an unread scene,
    /// which may continue them once it is read.
    pub fn spare_unread(&self, replaced: &mut Vec<String>) {
        let held: HashSet<&String> = self.unread.values().flat_map(|ids| ids.iter()).collect();
        replaced.retain(|id| !held.contains(id));
    }

    pub fn valid(&self) -> bool {
        let mut seen = HashSet::with_capacity(self.places.len());
        !self.ambiguous && self.places.values().flatten().all(|id| seen.insert(id))
    }

    pub async fn changes(
        &self,
        pool: &PgPool,
        scope: DeriveScope,
    ) -> sqlx::Result<Option<Changes>> {
        // Only validated indexes survive a committed pass.
        let mut tx = begin(pool).await?;
        let active = active(&mut tx, scope).await?;
        let mut changes = self.diff(active, scope);
        let mut vacant: Vec<(i32, bool)> = Vec::new();
        if let Some(delta) = &changes
            && !delta.obsolete.is_empty()
        {
            let (ids, places): (Vec<i32>, Vec<String>) = delta.obsolete.iter().cloned().unzip();
            vacant = sqlx::query_as(VACANT)
                .bind(ids)
                .bind(places)
                .fetch_all(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        // Removing a place with an empty base ends its admins, bans and stream
        // keys, which a quick redeploy there must keep. The walk decides.
        if vacant.iter().any(|(_, unpublished)| !unpublished) {
            return Ok(None);
        }
        if let Some(delta) = &mut changes {
            for (id, _) in vacant {
                delta.hold(id);
            }
        }
        Ok(changes.filter(|delta| !delta.added.is_empty() || !delta.obsolete.is_empty()))
    }

    fn diff(&self, active: Vec<i32>, scope: DeriveScope) -> Option<Changes> {
        if active.len() > MAX_KEPT {
            return None;
        }
        let added: Vec<_> = active
            .iter()
            .copied()
            .filter(|id| !self.places.contains_key(id))
            .collect();
        let removed = self.places.len() - (active.len() - added.len());
        if added.len() + removed > MAX_DELTA || (added.is_empty() && removed == 0) {
            return None;
        }
        // Share unchanged names until publication. A failed transaction
        // leaves the old index intact.
        let mut next = Index::default();
        let mut obsolete = Vec::with_capacity(removed);
        for (id, place) in &self.places {
            if active.binary_search(id).is_err() {
                if let Some(place) = place {
                    obsolete.push((*id, place.to_string()));
                }
            } else {
                next.places.insert(*id, place.clone());
                if let Some(places) = self.unread.get(id) {
                    next.unread.insert(*id, places.clone());
                }
            }
        }
        Some(Changes {
            added,
            obsolete,
            held: 0,
            active,
            next,
            scope,
        })
    }
}

pub(super) struct Changes {
    pub added: Vec<i32>,
    obsolete: Vec<(i32, String)>,
    /// Unpublished places the next index keeps, for a later wake to remove.
    held: usize,
    active: Vec<i32>,
    pub next: Index,
    scope: DeriveScope,
}

impl Changes {
    fn hold(&mut self, id: i32) {
        if let Some(at) = self.obsolete.iter().position(|(gone, _)| *gone == id) {
            let (id, place) = self.obsolete.swap_remove(at);
            self.next.places.insert(id, Some(place.into()));
            self.held += 1;
        }
    }

    pub fn removals(&self) -> Option<Vec<String>> {
        if !self.next.valid() || self.next.places.len() != self.active.len() + self.held {
            return None;
        }
        let retained: HashSet<&str> = self
            .next
            .places
            .values()
            .flatten()
            .map(AsRef::as_ref)
            .collect();
        Some(
            self.obsolete
                .iter()
                .filter(|(_, place)| !retained.contains(place.as_str()))
                .map(|(_, place)| place.clone())
                .collect(),
        )
    }

    pub async fn current(&self, conn: &mut PgConnection) -> sqlx::Result<bool> {
        Ok(active(conn, self.scope).await? == self.active)
    }
}

/// Limit each lock wait from the start of the probe, reads and publication.
pub(super) async fn begin(
    pool: &PgPool,
) -> sqlx::Result<sqlx::Transaction<'static, sqlx::Postgres>> {
    pool.begin_with("BEGIN; SET LOCAL lock_timeout = '1s'")
        .await
}

async fn active(conn: &mut PgConnection, scope: DeriveScope) -> sqlx::Result<Vec<i32>> {
    // Bound the active-ID scan in both the probe and pre-commit recheck.
    sqlx::query("SET LOCAL statement_timeout='2s'")
        .execute(&mut *conn)
        .await?;
    // A cached generic plan can't see the limit and walks every deployment.
    sqlx::query_scalar(ACTIVE)
        .persistent(false)
        .bind(scope == DeriveScope::Local)
        .bind(crate::casts::len_i64(MAX_KEPT + 1))
        .fetch_all(conn)
        .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_walk_and_a_wake_accept_their_exact_limits() {
        let scope = DeriveScope::All;
        let mut index = Index::default();
        let ids = (0..i32::try_from(MAX_KEPT).unwrap()).collect::<Vec<_>>();
        for &id in &ids {
            index.record(id, None);
        }
        assert!(index.valid());
        let mut over = ids.clone();
        over.push(i32::MAX);
        assert!(index.diff(over, scope).is_none());
        index.record(i32::MAX, None);
        assert!(!index.valid());

        let mut index = Index::default();
        index.record(-1, Some("gone"));
        let changes = index.diff(ids[..MAX_DELTA - 1].to_vec(), scope).unwrap();
        assert_eq!(changes.added.len() + changes.obsolete.len(), MAX_DELTA);
        assert!(index.diff(ids[..MAX_DELTA].to_vec(), scope).is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn wakes_wait_for_a_walk_coalesce_and_stop_after_a_failed_probe() {
        use futures::FutureExt as _;
        let signal = tokio::sync::Notify::new();
        let mut wakes = Wakes::default();
        signal.notify_one();
        assert!(wakes.wait(&signal).now_or_never().is_none());
        wakes.index = Some(Index::default());
        wakes.wait(&signal).await;
        wakes.probed(true);
        let start = Instant::now();
        for _ in 0..3 {
            signal.notify_one();
        }
        wakes.wait(&signal).await;
        assert_eq!(start.elapsed(), Duration::from_secs(30));
        assert!(wakes.wait(&signal).now_or_never().is_none());
        wakes.probed(false);
        signal.notify_one();
        tokio::time::advance(Duration::from_secs(31)).await;
        assert!(wakes.wait(&signal).now_or_never().is_none());
        wakes.index = Some(Index::default());
        wakes.wait(&signal).await;
    }
}
