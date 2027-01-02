//! The Worlds area's word on whether a World is open. One whose name it refuses
//! (a banned name, or one the node's operator configured) answers there as one
//! this node does not hold, and nobody enters one its owner's storage quota
//! closes, so the lists, the search and the World's own pages leave both out.
//! Its rows stay: it returns once the Worlds area lets people in again.

use std::sync::{Arc, OnceLock};
use std::time::Duration;

use super::PlacesComponent;
use super::rows::PlaceRow;
use crate::shared::cache::TtlMap;
use crate::shared::errors::ApiError;

/// How long the refused Worlds are kept before they are asked for again.
pub(super) const REFUSED_WORLDS_TTL: Duration = Duration::from_secs(10);

/// How old an answer may be for a request that does not wait for the next one.
pub(super) const REFUSED_WORLDS_MAX_AGE: Duration = Duration::from_mins(1);

/// Every World whose row or scenes Places can show.
const HELD_WORLDS_SQL: &str = "SELECT lower(world_name) FROM explore.place_indexed \
     WHERE world IS TRUE AND world_name IS NOT NULL \
     UNION SELECT lower(name) FROM worlds.worlds";

/// The Worlds area's rule for the Worlds it lets nobody into. `serve` implements
/// it over the worlds core (`src/serve_adapters.rs`), as worlds sits above Explore.
pub trait WorldNames: Send + Sync {
    /// Those of `names` whose Worlds the Worlds area refuses.
    fn refused(
        &self,
        names: Vec<String>,
    ) -> futures::future::BoxFuture<'_, sqlx::Result<Vec<String>>>;
}

/// The attached rule and the Worlds it refused when last asked.
pub(super) struct RefusedWorlds {
    rule: OnceLock<Arc<dyn WorldNames>>,
    pub(super) known: TtlMap<(), Arc<Vec<String>>>,
    asking: Arc<tokio::sync::Mutex<()>>,
}

impl RefusedWorlds {
    pub(super) fn new() -> Arc<Self> {
        Arc::new(Self {
            rule: OnceLock::new(),
            known: TtlMap::bounded(REFUSED_WORLDS_TTL, 1),
            asking: Arc::default(),
        })
    }

    /// Requests that wait together share the answer, or the failure.
    async fn ask(&self, pool: &sqlx::PgPool) -> Result<Arc<Vec<String>>, Arc<sqlx::Error>> {
        let Some(rule) = self.rule.get() else {
            return Ok(Arc::default());
        };
        let read = || async {
            let held = sqlx::query_scalar(HELD_WORLDS_SQL).fetch_all(pool).await?;
            Ok(Arc::new(rule.refused(held).await?))
        };
        self.known.get_or_fetch_shared((), read).await
    }
}

impl PlacesComponent {
    /// Attaches the Worlds area's rule; without it no World is refused.
    pub fn set_world_names(&self, names: Arc<dyn WorldNames>) {
        let _ = self.refused.rule.set(names);
    }

    /// The names of the refused Worlds among those this node holds, lowercased. A
    /// request takes an answer of the last minute, and one at a time asks again
    /// beside it. The first one, and one after a quiet minute, waits; when its
    /// read fails, it takes the last answer.
    pub(super) async fn refused_worlds(&self) -> Result<Arc<Vec<String>>, ApiError> {
        let refused = &self.refused;
        let Some(known) = refused.known.get_within(&(), REFUSED_WORLDS_MAX_AGE) else {
            return refused.ask(&self.pool).await.or_else(|error| {
                tracing::warn!(%error, "the refused World names were not read");
                let last = refused.known.get_stale(&());
                last.ok_or_else(|| ApiError::internal(format!("refused World names: {error}")))
            });
        };
        if refused.known.get_fresh(&()).is_none()
            && let Ok(turn) = refused.asking.clone().try_lock_owned()
        {
            let (refused, pool) = (refused.clone(), self.pool.clone());
            tokio::spawn(async move {
                let _turn = turn;
                if let Err(error) = refused.ask(&pool).await {
                    tracing::warn!(%error, "the refused World names were not read again");
                }
            });
        }
        Ok(known)
    }

    /// `row`, unless it belongs to a World the Worlds area refuses.
    pub(super) async fn unless_refused(
        &self,
        row: Option<PlaceRow>,
    ) -> Result<Option<PlaceRow>, ApiError> {
        let Some(world) = row.as_ref().and_then(|row| row.world_name.as_deref()) else {
            return Ok(row);
        };
        let refused = self.refused_worlds().await?.contains(&world.to_lowercase());
        Ok(row.filter(|_| !refused))
    }
}
