//! `worlds-owner-reconcile`: the fleet job that rewrites `worlds.owner` from
//! the name authority (the upstream's 12-hourly update-owner job), so the
//! listings, wallet stats and limits that read the column follow a NAME
//! transfer. Admission never trusts the column while an authority is
//! configured; this keeps the copy current and re-decides the previous
//! holder's place in the world's live rooms. Only worlds with a local scene
//! are asked about, in batches and outside the admission memos. A name the
//! authority cannot answer for, or says nobody holds, keeps its stored owner.

use crate::comms::world_identity::WorldName;
use crate::shared::identity::Address;

use super::CoreState;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct ReconcileReport {
    pub updated: usize,
    pub ens: Lookups,
    pub dcl: Lookups,
}

/// The worlds asked about at one name authority.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Lookups {
    pub checked: usize,
    pub unresolved: usize,
}

impl ReconcileReport {
    /// A few unanswered names are normal. When most of an authority's go unanswered it is down.
    pub(super) fn check_outcome(&self) -> anyhow::Result<()> {
        anyhow::ensure!(
            [self.ens, self.dcl]
                .iter()
                .all(|names| names.unresolved * 2 <= names.checked),
            "world owners unresolved for {} of {} ENS and {} of {} DCL NAME worlds",
            self.ens.unresolved,
            self.ens.checked,
            self.dcl.unresolved,
            self.dcl.checked
        );
        Ok(())
    }
}

use crate::policy::ReconciledHolder;
type Key = (String, Option<Address>);
type Waiter = tokio::sync::oneshot::Sender<Option<ReconciledHolder>>;
type InFlightMap = std::collections::HashMap<Key, Vec<Waiter>>;
pub(super) type InFlight = parking_lot::Mutex<InFlightMap>;

/// A page only owns its new lookups. Release them before awaiting any
/// previous page. Dropping a cancelled owner wakes its followers to retry.
struct Batch<'a> {
    active: &'a InFlight,
    keys: Vec<Key>,
}

impl Drop for Batch<'_> {
    fn drop(&mut self) {
        let mut active = self.active.lock();
        for key in &self.keys {
            active.remove(key);
        }
    }
}

pub(super) type Candidate = (WorldName, Option<Address>);

/// The names of a page whose holder could not be read, for one log line: an authority that
/// is down fails every one.
#[derive(Default)]
pub(super) struct Unresolved {
    names: usize,
    first: Option<(String, String)>,
}

impl Unresolved {
    pub(super) fn add(&mut self, world: &str, error: String) {
        self.names += 1;
        self.first.get_or_insert_with(|| (world.to_owned(), error));
    }

    pub(super) fn warn(self, pass: &'static str) {
        if let Some((world, error)) = self.first {
            tracing::warn!(pass, unresolved = self.names, %world, %error, "world owners unresolved; stored owners used");
        }
    }
}

pub(super) async fn resolve(
    state: &CoreState,
    worlds: &[Candidate],
) -> std::collections::HashMap<String, ReconciledHolder> {
    // Only DCL NAME lookups overlap with the quota pass. Finish ENS
    // first so a slow RPC cannot hold a quota lookup behind its batch.
    let ens: Vec<_> = worlds
        .iter()
        .filter(|(w, _)| w.is_ens_world())
        .map(|(w, _)| w.clone())
        .collect();
    let ens_answers = state.policy.reconcile_owners(&ens).await;
    let mut batch = Batch {
        active: &state.owner_lookups,
        keys: Vec::new(),
    };
    let mut fresh = Vec::new();
    let mut waiting = Vec::new();
    {
        use std::collections::hash_map::Entry;
        let mut active = batch.active.lock();
        for (world, owner) in worlds.iter().filter(|(w, _)| !w.is_ens_world()) {
            let key = (world.key().to_owned(), owner.clone());
            match active.entry(key.clone()) {
                Entry::Vacant(slot) => {
                    slot.insert(Vec::new());
                    batch.keys.push(key);
                    fresh.push(world.clone());
                }
                Entry::Occupied(mut slot) => {
                    let (tx, rx) = tokio::sync::oneshot::channel();
                    slot.get_mut().push(tx);
                    waiting.push((world, rx));
                }
            }
        }
    }
    let mut answers = state.policy.reconcile_owners(&fresh).await;
    answers.extend(ens_answers);
    {
        let mut active = batch.active.lock();
        for key in batch.keys.drain(..) {
            for waiter in active.remove(&key).unwrap_or_default() {
                let _ = waiter.send(answers.get(&key.0).cloned());
            }
        }
    }
    let mut retry = Vec::new();
    for (world, rx) in waiting {
        match rx.await {
            Ok(Some(holder)) => {
                answers.insert(world.key().to_owned(), holder);
            }
            Ok(None) => {}
            Err(_) => retry.push(world.clone()),
        }
    }
    if !retry.is_empty() {
        answers.extend(state.policy.reconcile_owners(&retry).await);
    }
    answers
}

#[derive(Clone, Copy)]
pub(super) enum Inventory {
    All,
    Quota,
}

/// Advance by the raw key even when a name cannot be parsed. Each fetch
/// releases its checkout before the name authority or any revocation runs.
pub(super) async fn page(
    pool: &sqlx::PgPool,
    after: &mut String,
    inventory: Inventory,
) -> Result<Option<Vec<Candidate>>, sqlx::Error> {
    // A merge semi join needs the lower bound on both indexes. Without
    // it, every page can walk all earlier scene keys again.
    let rows: Vec<(String, Option<String>)> = sqlx::query_as(
        "SELECT w.name, w.owner FROM worlds.worlds w \
         WHERE w.name > $1 AND (NOT $2 OR w.mirror_source IS NULL) \
           AND EXISTS (SELECT FROM worlds.world_scenes s \
                       WHERE s.world_name = w.name AND s.world_name > $1 AND s.mirror_source IS NULL) \
         ORDER BY w.name LIMIT 256",
    )
    .bind(after.as_str())
    .bind(matches!(inventory, Inventory::Quota))
    .fetch_all(pool)
    .await?;
    let Some(last) = rows.last() else {
        return Ok(None);
    };
    after.clone_from(&last.0);
    Ok(Some(
        rows.into_iter()
            .filter_map(|(name, owner)| {
                let world = WorldName::parse(&name).ok()?;
                Some((world, owner.and_then(|o| Address::parse(&o).ok())))
            })
            .collect(),
    ))
}

/// One pass over worlds with a local scene. Inserts behind the cursor
/// are seen on the next pass.
pub async fn reconcile_owners(state: &CoreState) -> Result<ReconcileReport, sqlx::Error> {
    let mut report = ReconcileReport::default();
    let mut after = String::new();
    while let Some(worlds) = page(&state.pool, &mut after, Inventory::All).await? {
        reconcile_page(state, worlds, &mut report).await?;
    }
    Ok(report)
}

async fn reconcile_page(
    state: &CoreState,
    worlds: Vec<Candidate>,
    report: &mut ReconcileReport,
) -> Result<(), sqlx::Error> {
    let mut holders = resolve(state, &worlds).await;
    let mut unresolved = Unresolved::default();
    for (world, stored) in worlds {
        let Some(holder) = holders.remove(world.key()) else {
            continue;
        };
        let names = if world.is_ens_world() {
            &mut report.ens
        } else {
            &mut report.dcl
        };
        names.checked += 1;
        let holder = match holder {
            Ok(Some(holder)) => holder,
            Ok(None) => continue,
            Err(error) => {
                unresolved.add(world.key(), error);
                names.unresolved += 1;
                continue;
            }
        };
        if stored.as_ref() == Some(&holder) {
            continue;
        }
        // Compare-and-set: a publish that changed the owner since the read wins.
        let mut tx = state.pool.begin().await?;
        let changed = sqlx::query(
            "UPDATE worlds.worlds SET owner = $2 \
             WHERE name = $1 AND owner IS DISTINCT FROM $2 AND owner IS NOT DISTINCT FROM $3",
        )
        .bind(world.key())
        .bind(&holder)
        .bind(stored.as_ref())
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if changed > 0 {
            crate::explore::places::derive::mark_world_dirty(&mut tx, world.key()).await?;
        }
        tx.commit().await?;
        if changed == 0 {
            continue;
        }
        report.updated += 1;
        tracing::info!(%world, previous = ?stored, owner = %holder, "world owner reconciled");
        state.policy.note_owner(&world, Some(&holder));
        if let Some(previous) = stored {
            state.revoke_unless_admitted(&world, &previous).await;
        }
    }
    unresolved.warn("owner reconcile");
    Ok(())
}
