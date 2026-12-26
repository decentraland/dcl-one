//! Shared Credits pool, active packs, wallet claim status and the
//! audit writer every operator mutation of this module records through
//! (`ops.admin_audit`, domain `credits`).

use std::sync::Arc;
use std::time::Duration;

use serde_json::Value as JsonValue;
use sqlx::postgres::PgPool;

use super::errors::ApiError;
use super::packs::PackRow;
use crate::shared::cache::TtlMap;

/// Active packs change through the admin API only; public reads share one row set for this long.
pub const PACKS_CACHE_TTL: Duration = Duration::from_secs(60);

/// The request clock every statement binds (UTC, `timestamp without time zone`).
pub fn now() -> chrono::NaiveDateTime {
    chrono::Utc::now().naive_utc()
}

#[derive(Clone)]
pub struct Credits {
    pub pool: PgPool,
    pub(crate) packs: Arc<TtlMap<(), (u64, Vec<PackRow>)>>,
    pub(crate) packs_revision: Arc<crate::jobs::shared_cache::LazyRevision>,
    /// The chain of a configured CreditUsed index (`usage.rs`): the expiry
    /// sweep waits for the index to read past a pledge's expiry, and with
    /// none it releases no pledge.
    pub(crate) usage_chain: Option<i64>,
    /// Only a production App Store verifier can produce live Shop activity.
    pub(crate) apple_production: bool,
    /// The grant notification's link (`SHOP_BASE_URL`).
    pub(crate) shop_base_url: Arc<str>,
    /// Where the revenue events go (`events.rs`), attached by the node once
    /// it is built and shared by every clone; none leaves them unsent.
    pub(crate) revenue_events: Arc<std::sync::OnceLock<Arc<dyn super::events::RevenueEvents>>>,
    /// What scene rewards are judged on that other areas own
    /// (`scene_rewards.rs`), attached by the node and shared by every clone;
    /// none pays no new scene reward.
    pub(crate) scene_evidence:
        Arc<std::sync::OnceLock<Arc<dyn super::scene_rewards::SceneEvidence>>>,
}

/// One `ops.admin_audit` row: `action` is the verb under the `credits`
/// domain (`grant`, `revoke`, `refund`, `user.block`, `pack.create`, ...),
/// `actor` the authenticated identity (`token:CATALYRST_CREDITS_ADMIN_TOKEN`,
/// `stripe`, `system`), `target` the wallet or the row acted on, `detail` the
/// request as received (never a secret).
#[derive(Debug, Clone, Copy)]
pub(crate) struct AuditEntry<'a> {
    pub action: &'a str,
    pub actor: &'a str,
    pub target: Option<&'a str>,
    pub detail: &'a JsonValue,
}

pub const AUDIT_DOMAIN: &str = "credits";

pub const SYSTEM_ACTOR: &str = "system";

impl Credits {
    pub fn new(pool: PgPool) -> Self {
        Self {
            pool,
            packs: Arc::new(TtlMap::new(PACKS_CACHE_TTL)),
            packs_revision: Arc::default(),
            usage_chain: None,
            apple_production: false,
            shop_base_url: crate::subscriptions::DEFAULT_SHOP_BASE_URL.into(),
            revenue_events: Arc::default(),
            scene_evidence: Arc::default(),
        }
    }

    /// Judges scene rewards on `evidence`, for this `Credits` and every
    /// clone of it; the first attachment wins.
    pub fn attach_scene_evidence(
        &self,
        evidence: Arc<dyn super::scene_rewards::SceneEvidence>,
    ) -> bool {
        self.scene_evidence.set(evidence).is_ok()
    }

    /// Reports the revenue events (`events.rs`) to `events`, for this
    /// `Credits` and every clone of it, made before or after; the first
    /// attachment wins.
    pub fn attach_revenue_events(&self, events: Arc<dyn super::events::RevenueEvents>) -> bool {
        self.revenue_events.set(events).is_ok()
    }

    pub(crate) fn revenue_events(&self) -> Option<&dyn super::events::RevenueEvents> {
        self.revenue_events.get().map(|events| events.as_ref())
    }

    pub fn with_shop_base_url(mut self, url: &str) -> Self {
        self.shop_base_url = url.trim_end_matches('/').into();
        self
    }

    /// Bounds the authorization expiry sweep by the CreditUsed index of `chain_id`.
    pub fn with_usage_index(mut self, chain_id: i64) -> Self {
        self.usage_chain = Some(chain_id);
        self
    }

    /// The audit row of an operator or system mutation, in the caller's
    /// transaction, through the ONE writer (`shared::audit::record`);
    /// returns its id for the ledger's `admin_audit_id`. The money paths
    /// that must link the ledger row to the audit row in one statement
    /// (`wallet.rs`, `admin_store.rs`) inline the same INSERT as a CTE.
    pub(crate) async fn audit<'e, E>(executor: E, entry: AuditEntry<'_>) -> Result<i64, ApiError>
    where
        E: sqlx::PgExecutor<'e>,
    {
        let row = crate::shared::audit::Entry::new(entry.actor, AUDIT_DOMAIN, entry.action)
            .target(entry.target)
            .detail(entry.detail.clone());
        Ok(crate::shared::audit::record(executor, &row).await?)
    }

    /// Flags may precede the wallet row. Both checks use the same snapshot.
    pub(super) async fn claim_blocked_on<'e>(
        executor: impl sqlx::PgExecutor<'e>,
        address: &str,
    ) -> Result<bool, ApiError> {
        Ok(sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM credits.wallets WHERE address=$1 AND is_blocked_for_claiming) \
             OR EXISTS(SELECT 1 FROM credits.wallet_flags WHERE address=$1)",
        )
        .bind(address)
        .fetch_one(executor)
        .await?)
    }
}
