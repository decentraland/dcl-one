//! Shop reads the shared `dapps` publication. Before the first successful override read every flag
//! stays off. A failed refresh keeps the last local overrides and the remote document for at most
//! ten refresh periods (at least ten minutes) from its upstream success. After that, or when the
//! remote source is disabled, only the overrides count.

use std::{collections::HashMap, sync::Arc, time::Duration};

use anyhow::Context as _;
use parking_lot::RwLock;
use serde_json::Value;
#[cfg(any(test, feature = "test-support"))]
use serde_json::json;
use tokio::time::Instant;

use super::MarketplaceState;
use crate::shared::feature_flags;

/// The application the Shop's flags are read under: a key `shop-x` is `dapps-shop-x` in the file.
pub const APP: &str = "dapps";

/// The Marketplace inside the Shop (apps/sites/src/features/shop/market/access.tsx): resales, bids, LAND, NAME resale, listing an
/// owned token, favorites lists. Off, this node refuses them: a resale or a rental is not quoted, an NFT order or
/// a bid is not accepted, a list is not written, a LAND rental is not listed, and the federation log takes no bid
/// or order. The refusal holds on every mount of these routes, `/marketplace-api` included: scoping it to the
/// Shop's paths would leave the same writes open one path over.
pub const MARKETPLACE_FEATURES: &str = "shop-marketplace-features";

/// Credits and MANA paying one line together (the Shop's Credits + MANA split): a Credits part (`creditsCents`) of one
/// line of one unit, the rest pulled from the buyer's MANA in the same `useCredits`. Off, this node takes no Credits
/// part on either credits authorize route, a replayed operation included, and its quotes mark no offer `splittable`.
/// A whole price, and every credit already issued (its status, settlement, expiry and cancellation), are untouched.
pub const CREDITS_MANA_SPLIT: &str = "shop-credits-mana-split";

/// The outfit authoring allowlist (`shop::outfits`): the variant payload of `dapps-shop-outfit-creators`, the flag
/// the Shop's pages read to show the studio.
pub const OUTFIT_CREATORS: &str = "shop-outfit-creators";

/// Buying Credits by card (Stripe), on or off for everyone. Off, this node starts and reopens no card payment:
/// `POST /packs/{sku}/intent` and `POST /credits/checkout` refuse at every mount (403 `CARD_PURCHASES_PAUSED`), as
/// does `POST /credits/orders/{id}/resume` for a session still payable (a paid or ended order answers what it is),
/// and the credits read tells the pages (`cardPurchases`) so they hide the purchase. A variant's payload is not read.
/// The Stripe webhook is never gated: a payment already made is credited, refunded or disputed whatever the flag
/// says.
pub const CREDITS_CARD: &str = "shop-credits-card";

/// Whether a card purchase of Credits may start now ([`CREDITS_CARD`]), as the credits read answers it
/// (`cardPurchases`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "kebab-case")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export, export_to = "credits/"))]
pub enum CardAccess {
    /// The flag is on.
    Open,
    /// The flag is off, unset, or not held.
    Paused,
}

/// How many refresh periods a failed read keeps the last answer for.
pub const STALE_AFTER_REFRESHES: u32 = 10;
const STALE_AT_LEAST: Duration = Duration::from_secs(600);

/// The publisher owns all URLs. Each consumer can independently disable remote flags.
#[derive(Clone, Copy, Debug)]
pub struct Source {
    pub enabled: bool,
    pub refresh: Duration,
}

impl Default for Source {
    fn default() -> Self {
        Self {
            enabled: false,
            refresh: Duration::from_secs(60),
        }
    }
}

/// A replica reading an unchanged row must never extend its remaining lifetime.
/// Check elapsed time at use as well, in case the local reader stops.
pub(crate) struct TimedDocument {
    document: Value,
    observed: Instant,
    valid_for: Duration,
}

impl TimedDocument {
    pub(crate) fn new(
        publication: feature_flags::Published,
        observed: Instant,
        max_age: Duration,
    ) -> Option<Self> {
        Some(Self {
            document: publication.document,
            observed,
            valid_for: max_age.checked_sub(publication.age)?,
        })
    }

    pub(crate) fn current(&self) -> Option<&Value> {
        (self.observed.elapsed() <= self.valid_for).then_some(&self.document)
    }

    #[cfg(any(test, feature = "test-support"))]
    pub(crate) fn for_tests(document: Value) -> Self {
        Self {
            document,
            observed: Instant::now(),
            valid_for: Duration::MAX,
        }
    }
}

#[derive(Default)]
struct Held {
    stamped: bool,
    fetched: Option<TimedDocument>,
    overrides: Option<HashMap<String, bool>>,
}

impl Held {
    fn enabled_variant(&self, feature: &str) -> Option<&Value> {
        let key = format!("{APP}-{feature}");
        let doc = self
            .fetched
            .as_ref()
            .and_then(TimedDocument::current)
            .unwrap_or(&Value::Null);
        let enabled = self
            .overrides
            .as_ref()?
            .get(&key)
            .copied()
            .unwrap_or_else(|| doc["flags"][&key].as_bool() == Some(true));
        enabled.then(|| &doc["variants"][&key])
    }
}

pub struct DappsFlags {
    held: RwLock<Held>,
    reload: tokio::sync::Mutex<()>,
}

impl DappsFlags {
    pub(super) fn new() -> Self {
        // Test fixtures exercise bids, lists and resales until a test turns them off.
        #[cfg(any(test, feature = "test-support"))]
        let held = Held {
            stamped: false,
            fetched: Some(TimedDocument::for_tests(document(true))),
            overrides: Some(HashMap::new()),
        };
        #[cfg(not(any(test, feature = "test-support")))]
        let held = Held::default();
        Self {
            held: RwLock::new(held),
            reload: tokio::sync::Mutex::new(()),
        }
    }

    fn enabled(&self, feature: &str) -> bool {
        self.held.read().enabled_variant(feature).is_some()
    }

    /// An enabled flag's variant object, `Null` when the document carries none.
    pub fn variant(&self, feature: &str) -> Option<Value> {
        self.held.read().enabled_variant(feature).cloned()
    }

    /// [`Self::variant`]'s payload value, `Null` when it has none.
    pub fn variant_value(&self, feature: &str) -> Option<Value> {
        Some(self.variant(feature)?["payload"]["value"].clone())
    }

    /// Whether this node takes a Credits part (see [`CREDITS_MANA_SPLIT`]).
    pub fn credits_mana_split(&self) -> bool {
        self.enabled(CREDITS_MANA_SPLIT)
    }

    /// Whether a card purchase of Credits may start (see [`CREDITS_CARD`]).
    pub fn card_purchases(&self) -> CardAccess {
        if self.enabled(CREDITS_CARD) {
            CardAccess::Open
        } else {
            CardAccess::Paused
        }
    }
}

#[cfg(any(test, feature = "test-support"))]
impl DappsFlags {
    /// Flags as a node holds them after reading `flags` (`dapps-` keys): for a test of a service that reads them.
    pub fn for_tests(flags: &[(&str, bool)]) -> Arc<Self> {
        let held = Self::new();
        held.set_document(document(false));
        for (feature, on) in flags {
            held.set_for_tests(feature, *on);
        }
        Arc::new(held)
    }

    fn set_document(&self, doc: Value) {
        *self.held.write() = Held {
            stamped: false,
            fetched: Some(TimedDocument::for_tests(doc)),
            overrides: Some(HashMap::new()),
        };
    }

    /// Turns one `dapps` flag (`shop-x`) on or off, keeping the rest of the document.
    pub fn set_for_tests(&self, feature: &str, on: bool) {
        let mut held = self.held.write();
        let doc = &mut held
            .fetched
            .get_or_insert_with(|| TimedDocument::for_tests(document(false)))
            .document;
        doc["flags"][format!("{APP}-{feature}")] = json!(on);
    }

    pub fn set_variant_for_tests(&self, feature: &str, value: Value) {
        self.set_variant_object_for_tests(
            feature,
            true,
            json!({ "enabled": true, "payload": { "value": value } }),
        );
    }

    /// Sets a flag and its whole variant object, as the service answers them.
    pub fn set_variant_object_for_tests(&self, feature: &str, on: bool, variant: Value) {
        let mut held = self.held.write();
        let doc = &mut held
            .fetched
            .get_or_insert_with(|| TimedDocument::for_tests(document(false)))
            .document;
        let key = format!("{APP}-{feature}");
        doc["flags"][&key] = json!(on);
        doc["variants"][&key] = variant;
    }
}

/// The refusal's message, the same on every route that answers it.
pub(crate) fn refusal() -> String {
    format!("the Marketplace's features are off on this node ({APP}-{MARKETPLACE_FEATURES})")
}

#[cfg(any(test, feature = "test-support"))]
fn document(marketplace: bool) -> Value {
    let flags = if marketplace {
        json!({ format!("{APP}-{MARKETPLACE_FEATURES}"): true })
    } else {
        json!({})
    };
    json!({ "flags": flags, "variants": {} })
}

impl MarketplaceState {
    pub fn with_feature_flags(mut self, source: Source) -> Self {
        self.flags_source = source;
        self
    }

    /// Whether this node offers the Marketplace's features (see [`MARKETPLACE_FEATURES`]).
    pub fn marketplace_features(&self) -> bool {
        self.dapps_flags.enabled(MARKETPLACE_FEATURES)
    }

    /// Whether this node takes a Credits part (see [`CREDITS_MANA_SPLIT`]).
    pub fn credits_mana_split(&self) -> bool {
        self.dapps_flags.credits_mana_split()
    }

    /// The flags as this node enforces them, for a service that reads them beside the market (the credits routes).
    pub fn dapps_flags(&self) -> Arc<DappsFlags> {
        self.dapps_flags.clone()
    }

    /// A `dapps` variant's payload value while its flag is on (`@dcl/features-component` `getFeatureVariant`);
    /// `None` while the flag is off, unset, or the document is not held (see the module doc).
    pub fn dapps_variant(&self, feature: &str) -> Option<String> {
        self.dapps_flags
            .variant_value(feature)?
            .as_str()
            .map(str::to_string)
    }

    /// Refuses one of the Marketplace's calls while its rollout is off: a 403 that names the flag.
    pub(crate) fn require_marketplace(&self) -> Result<(), super::wire::ApiError> {
        if self.marketplace_features() {
            return Ok(());
        }
        Err(super::wire::ApiError::http(403, refusal()))
    }

    /// A DB error keeps the last successful read under the original deadline.
    /// A failed upstream attempt still has a last good document when one exists.
    pub async fn refresh_feature_flags(&self) -> anyhow::Result<()> {
        let _reload = self.dapps_flags.reload.lock().await;
        let observed = Instant::now();
        let publication = if self.flags_source.enabled {
            feature_flags::published(&self.pool, APP).await
        } else {
            Ok(None)
        };
        let overrides = feature_flags::local_overrides(&self.pool, APP).await;
        let mut held = self.dapps_flags.held.write();
        if let Ok(values) = &overrides {
            held.overrides = Some(values.iter().cloned().collect());
        }
        let max_age = self
            .flags_source
            .refresh
            .saturating_mul(STALE_AFTER_REFRESHES)
            .max(STALE_AT_LEAST);
        match publication.context("reading the shared dapps feature flags")? {
            Some(doc) => {
                held.fetched = TimedDocument::new(doc, observed, max_age);
                held.stamped = held.fetched.is_some();
            }
            None if !self.flags_source.enabled || !held.stamped => {
                held.fetched = None;
                held.stamped = false;
            }
            // A legacy writer can replace the database row during rollout.
            // Keep only our last canonical bytes, with the original deadline.
            None => {}
        }
        overrides
            .map(drop)
            .context("reading the dapps feature flag overrides")
    }
}

#[cfg(any(test, feature = "test-support"))]
impl MarketplaceState {
    pub fn set_marketplace_features(&self, on: bool) {
        self.dapps_flags.set_document(document(on));
    }

    pub fn set_dapps_document(&self, doc: Value) {
        self.dapps_flags.set_document(doc);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_variant_payload_reads_as_before_and_the_whole_variant_is_exposed() {
        let flags = DappsFlags::for_tests(&[]);
        assert_eq!(flags.variant("x"), None);
        flags.set_variant_object_for_tests(
            "x",
            true,
            json!({ "enabled": false, "payload": { "value": "a" } }),
        );
        assert_eq!(
            flags.variant_value("x"),
            Some(json!("a")),
            "the payload reader ignores the variant's own switch, as before"
        );
        assert_eq!(flags.variant("x").unwrap()["enabled"], false);
        flags.set_variant_object_for_tests("x", true, Value::Null);
        assert_eq!(flags.variant("x"), Some(Value::Null));
        assert_eq!(flags.variant_value("x"), Some(Value::Null));
        flags.set_variant_object_for_tests("x", false, json!({ "payload": { "value": "a" } }));
        assert_eq!(flags.variant_value("x"), None);
    }

    #[test]
    fn the_marketplace_key_is_the_one_the_pages_read() {
        // library/shop/discovery/lib/rolloutFlags.ts: REMOTE_FLAG.marketplaceFeatures, read as `dapps-` + key.
        assert_eq!(
            format!("{APP}-{MARKETPLACE_FEATURES}"),
            "dapps-shop-marketplace-features"
        );
    }

    #[test]
    fn the_card_key_reads_off_until_it_says_true_and_ignores_a_variant() {
        // REMOTE_FLAG has no card key: the pages read the node's answer (`cardPurchases`), never the file.
        assert_eq!(format!("{APP}-{CREDITS_CARD}"), "dapps-shop-credits-card");
        assert_eq!(DappsFlags::new().card_purchases(), CardAccess::Paused);
        let flags = DappsFlags::for_tests(&[]);
        assert_eq!(flags.card_purchases(), CardAccess::Paused);
        flags.set_document(json!({ "flags": { "dapps-shop-credits-card": "true" } }));
        assert_eq!(
            flags.card_purchases(),
            CardAccess::Paused,
            "only `true` turns it on"
        );
        flags.set_for_tests(CREDITS_CARD, true);
        assert_eq!(flags.card_purchases(), CardAccess::Open);
        // On or off for everyone: a payload, a wallet included, changes nothing.
        let payload = |value: Value| json!({ "enabled": true, "payload": { "type": "string", "value": value } });
        let wallet = "0x00000000000000000000000000000000000000aa";
        for any in [
            Value::Null,
            json!(""),
            json!(wallet),
            json!([wallet]),
            json!(1),
        ] {
            flags.set_variant_object_for_tests(CREDITS_CARD, true, payload(any.clone()));
            assert_eq!(flags.card_purchases(), CardAccess::Open, "{any}");
        }
        flags.set_variant_object_for_tests(CREDITS_CARD, false, payload(json!(wallet)));
        assert_eq!(
            flags.card_purchases(),
            CardAccess::Paused,
            "a variant without the flag"
        );
        flags.set_for_tests(CREDITS_CARD, false);
        assert_eq!(flags.card_purchases(), CardAccess::Paused, "off again");
        assert_eq!(
            serde_json::to_value([CardAccess::Open, CardAccess::Paused]).unwrap(),
            json!(["open", "paused"])
        );
    }

    #[test]
    fn the_split_key_is_the_one_the_pages_read_and_reads_off_until_it_says_true() {
        // library/shop discovery/lib/rolloutFlags.ts: REMOTE_FLAG.creditsManaSplit, read as `dapps-` + key.
        assert_eq!(
            format!("{APP}-{CREDITS_MANA_SPLIT}"),
            "dapps-shop-credits-mana-split"
        );
        // A node starts with it off, the Marketplace's test default notwithstanding; absent and not `true` read off.
        assert!(!DappsFlags::new().credits_mana_split());
        let flags = DappsFlags::for_tests(&[]);
        assert!(!flags.credits_mana_split());
        flags.set_document(json!({ "flags": { "dapps-shop-credits-mana-split": "true" } }));
        assert!(!flags.credits_mana_split(), "only `true` turns it on");
        flags.set_for_tests(CREDITS_MANA_SPLIT, true);
        assert!(flags.credits_mana_split());
    }

    #[tokio::test(start_paused = true)]
    async fn expiry_keeps_overrides_and_drops_remote_variants_even_if_the_reader_stops() {
        let flags = DappsFlags::new();
        let outfits = format!("{APP}-{OUTFIT_CREATORS}");
        let mut doc = document(true);
        doc["variants"][&outfits] = json!({"payload":{"value":"allowed"}});
        let publication = feature_flags::Published {
            document: doc,
            age: Duration::from_secs(599),
            healthy: false,
        };
        *flags.held.write() = Held {
            stamped: false,
            fetched: TimedDocument::new(publication, Instant::now(), STALE_AT_LEAST),
            overrides: Some(HashMap::from([(outfits, true)])),
        };
        assert!(flags.enabled(MARKETPLACE_FEATURES));
        assert_eq!(flags.variant_value(OUTFIT_CREATORS), Some(json!("allowed")));
        tokio::time::advance(Duration::from_secs(2)).await;
        assert!(!flags.enabled(MARKETPLACE_FEATURES));
        assert_eq!(flags.variant(OUTFIT_CREATORS), Some(Value::Null));
    }

    #[tokio::test]
    async fn a_held_document_cannot_open_the_market_before_the_first_override_read() {
        let unreachable = sqlx::postgres::PgPoolOptions::new()
            .acquire_timeout(Duration::from_millis(200))
            .connect_lazy("postgres://postgres@127.0.0.1:1/postgres")
            .unwrap();
        let state = MarketplaceState::new(
            unreachable,
            crate::http::Outbound::for_tests(),
            super::super::Settings::for_tests(),
        )
        .with_feature_flags(Source {
            enabled: true,
            ..Source::default()
        });
        state.dapps_flags.held.write().overrides = None;
        assert!(state.refresh_feature_flags().await.is_err());
        assert!(state.dapps_flags.held.read().fetched.is_some());
        assert!(!state.marketplace_features());
    }

    #[tokio::test]
    async fn shared_publications_honor_shop_grace_and_override_precedence_on_another_replica() {
        let Some(db) = crate::test_db::OwnDatabase::create("shared_shop_flags").await else {
            return;
        };
        let state = MarketplaceState::new(
            db.another_pool(1).await,
            crate::http::Outbound::for_tests(),
            super::super::Settings::for_tests(),
        )
        .with_feature_flags(Source {
            enabled: true,
            refresh: Duration::from_secs(120),
        });
        sqlx::query(
            "INSERT INTO explore_api.feature_flags (app, document, fetched_at)
            VALUES ('dapps', $1, timezone('UTC', now()) - interval '15 minutes')",
        )
        .bind(document(true))
        .execute(&db.pool)
        .await
        .unwrap();
        state.refresh_feature_flags().await.unwrap();
        assert!(
            !state.marketplace_features(),
            "an unmarked legacy row cannot open features"
        );
        sqlx::query(
            "UPDATE explore_api.feature_flags SET published_at=fetched_at, failed=true
            WHERE app='dapps'",
        )
        .execute(&db.pool)
        .await
        .unwrap();
        state.refresh_feature_flags().await.unwrap();
        assert!(
            state.marketplace_features(),
            "the last success is within ten refresh periods"
        );
        let deadline = {
            let held = state.dapps_flags.held.read();
            let doc = held.fetched.as_ref().unwrap();
            doc.observed + doc.valid_for
        };
        sqlx::query("UPDATE explore_api.feature_flags SET document=$1, fetched_at=timezone('UTC',now()) WHERE app='dapps'")
            .bind(document(false)).execute(&db.pool).await.unwrap();
        state.refresh_feature_flags().await.unwrap();
        assert!(
            state.marketplace_features(),
            "a legacy write cannot replace held flags"
        );
        {
            let held = state.dapps_flags.held.read();
            let doc = held.fetched.as_ref().unwrap();
            assert_eq!(doc.observed + doc.valid_for, deadline);
        }
        let key = format!("{APP}-{MARKETPLACE_FEATURES}");
        feature_flags::set_local_flag(&db.pool, APP, &key, false)
            .await
            .unwrap();
        state.refresh_feature_flags().await.unwrap();
        assert!(
            !state.marketplace_features(),
            "a local refusal takes precedence"
        );
        feature_flags::clear_local_flag(&db.pool, APP, &key)
            .await
            .unwrap();
        sqlx::query(
            "UPDATE explore_api.feature_flags SET
            fetched_at=timezone('UTC', now()) - interval '21 minutes',
            published_at=timezone('UTC', now()) - interval '21 minutes' WHERE app='dapps'",
        )
        .execute(&db.pool)
        .await
        .unwrap();
        state.refresh_feature_flags().await.unwrap();
        assert!(
            !state.marketplace_features(),
            "rereading an old publication does not renew it"
        );
        feature_flags::set_local_flag(&db.pool, APP, &key, true)
            .await
            .unwrap();
        state.refresh_feature_flags().await.unwrap();
        assert!(
            state.marketplace_features(),
            "local overrides survive stale data"
        );
        state.pool.close().await;
        assert!(state.refresh_feature_flags().await.is_err());
        assert!(
            state.marketplace_features(),
            "local overrides survive read failures"
        );
        db.drop().await;
    }

    #[test]
    fn a_document_names_the_marketplace_only_when_it_is_on() {
        let on = feature_flags::Snapshot::from_document(document(true), false);
        let off = feature_flags::Snapshot::from_document(document(false), false);
        assert!(on.enabled(APP, MARKETPLACE_FEATURES));
        assert!(!off.enabled(APP, MARKETPLACE_FEATURES));
    }
}
