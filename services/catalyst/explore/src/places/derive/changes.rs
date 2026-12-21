//! A hint for the current lease only. The active deployment set in PostgreSQL
//! owns membership. Compare compact integer keys on scene wakes, then fetch
//! full metadata only for additions. Any ambiguity waits for reconciliation.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use sqlx::{PgConnection, PgPool};

use super::{DeriveScope, MAX_KEPT};

const MAX_DELTA: usize = 128;

// Same eligibility as SELECT_SCENES. Deployment payloads are immutable.
// Repairs to a file, metadata or local authority under an existing ID
// are still picked up on the normal reconciliation deadline.
const ACTIVE: &str = "SELECT d.id FROM content.deployments d
    LEFT JOIN content.local_entities le ON le.entity_id=d.entity_id
    WHERE d.entity_type='scene' AND d.deleter_deployment IS NULL
      AND (le.entity_id IS NOT NULL OR NOT $1)
      AND le.tombstoned_at IS NULL
    ORDER BY d.id LIMIT $2";

#[derive(Default)]
pub(super) struct Index {
    // A rejected scene has a deployment ID but no projected place.
    // Remember it after reconciliation so it cannot block unrelated wakes.
    places: HashMap<i32, Option<Arc<str>>>,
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
        let mut tx = pool.begin().await?;
        let active = active(&mut tx, scope).await?;
        tx.commit().await?;
        if active.len() > MAX_KEPT {
            return Ok(None);
        }
        let added: Vec<_> = active
            .iter()
            .copied()
            .filter(|id| !self.places.contains_key(id))
            .collect();
        let removed = self.places.len() - (active.len() - added.len());
        if added.len() + removed > MAX_DELTA || (added.is_empty() && removed == 0) {
            return Ok(None);
        }
        // Share unchanged names until publication. A failed transaction
        // leaves the old index intact.
        let mut next = Index::default();
        let mut obsolete = Vec::with_capacity(removed);
        for (id, place) in &self.places {
            if active.binary_search(id).is_err() {
                if let Some(place) = place {
                    obsolete.push(place.to_string());
                }
            } else {
                next.places.insert(*id, place.clone());
            }
        }
        Ok(Some(Changes {
            added,
            obsolete,
            active,
            next,
            scope,
        }))
    }
}

pub(super) struct Changes {
    pub added: Vec<i32>,
    obsolete: Vec<String>,
    active: Vec<i32>,
    pub next: Index,
    scope: DeriveScope,
}

impl Changes {
    pub fn removals(&self) -> Option<Vec<String>> {
        if !self.next.valid() || self.next.places.len() != self.active.len() {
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
                .filter(|id| !retained.contains(id.as_str()))
                .cloned()
                .collect(),
        )
    }

    pub async fn current(&self, conn: &mut PgConnection) -> sqlx::Result<bool> {
        Ok(active(conn, self.scope).await? == self.active)
    }
}

async fn active(conn: &mut PgConnection, scope: DeriveScope) -> sqlx::Result<Vec<i32>> {
    // An optional wake must not occupy the worker indefinitely. Callers
    // always use a transaction, including the pre-commit recheck.
    sqlx::query("SET LOCAL statement_timeout='2s'")
        .execute(&mut *conn)
        .await?;
    sqlx::query_scalar(ACTIVE)
        .bind(scope == DeriveScope::Local)
        .bind(crate::casts::len_i64(MAX_KEPT + 1))
        .fetch_all(conn)
        .await
}
