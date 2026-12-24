//! DAPPS decisions from the shared flags mirror. Source: social-service-ea
//! b6b2cef, adapters/feature-flags.ts and @dcl/features-component 1.0.2.
use std::collections::{HashMap, HashSet};

pub const AI_COMPLIANCE: &str = "communities_ai_compliance";
pub const DEV_AI_COMPLIANCE: &str = "dev_communities_ai_compliance";
pub const GLOBAL_MODERATORS: &str = "communities_global_moderators";
pub const REFERRAL_REGISTRATION_DISABLED: &str = "referral_registration_disabled";
/// The explorer flag whose `wallets` variant names the official wallets.
pub const OFFICIAL_WALLETS: &str = "explorer-alfa-official-wallets";
/// The official wallets in an explorer flags document, lowercased: while the flag is on, its
/// variant named `wallets` with a `csv` payload, of which only the first line counts (as the
/// Explorer clients read it). Anything else names none.
pub fn official_wallets_in(doc: &serde_json::Value) -> HashSet<String> {
    if doc["flags"][OFFICIAL_WALLETS].as_bool() != Some(true) {
        return HashSet::new();
    }
    let variant = &doc["variants"][OFFICIAL_WALLETS];
    let payload = &variant["payload"];
    let csv = payload["type"]
        .as_str()
        .is_some_and(|t| t.eq_ignore_ascii_case("csv"));
    let (Some("wallets"), true, Some(value)) =
        (variant["name"].as_str(), csv, payload["value"].as_str())
    else {
        return HashSet::new();
    };
    let first = value
        .split('\n')
        .next()
        .unwrap_or("")
        .trim_end_matches('\r');
    first
        .split(',')
        .filter(|a| !a.is_empty())
        .map(str::to_lowercase)
        .collect()
}

#[derive(Clone, Debug, Default)]
pub struct Settings {
    pub base_url: String,
    /// The SDK treats a nonempty override as enabled only for literal `1`.
    pub overrides: HashMap<String, String>,
}

impl super::State {
    /// The wallets whose posts carry the official mark (`official_wallets_in`); none before
    /// explore's flags are attached.
    pub fn official_wallets(&self) -> HashSet<String> {
        self.explorer_flags
            .get()
            .map(|flags| official_wallets_in(&flags.document()))
            .unwrap_or_default()
    }

    pub fn feature_enabled(&self, feature: &str) -> bool {
        if let Some(value) = self
            .settings
            .features
            .overrides
            .get(feature)
            .filter(|v| !v.is_empty())
        {
            return value == "1";
        }
        self.flags.enabled("dapps", feature)
    }

    /// This process's snapshot from the stored document and this node's
    /// overrides, and the refresh gauge. A
    /// failed read keeps the held snapshot.
    pub async fn load_flags(&self) -> sqlx::Result<()> {
        if !self.flags_configured() {
            // Shop and Credits can populate dapps even if Social never opted in.
            // Preserve explicit local switches without importing remote variants.
            let doc = crate::shared::feature_flags::with_local_overrides(
                &self.pool,
                "dapps",
                serde_json::json!({"flags": {}, "variants": {}}),
            )
            .await?;
            self.flags.replace_sourced(doc, false);
            return Ok(());
        }
        if let Some(at) =
            crate::explore::api::feature_flags::reload_observed(&self.flags, &self.pool, "dapps")
                .await?
        {
            dcl_metrics::gauge!("social_dapps_flags_last_refresh_timestamp_seconds").set(at);
        }
        Ok(())
    }

    /// Social opts into the shared remote publication only through `FF_URL`.
    pub fn flags_configured(&self) -> bool {
        !self.settings.features.base_url.trim().is_empty()
    }
}

#[cfg(test)]
mod official_wallet_tests {
    use super::*;
    use serde_json::json;

    fn doc(on: bool, name: &str, kind: &str, value: &str) -> serde_json::Value {
        json!({
            "flags": { OFFICIAL_WALLETS: on },
            "variants": { OFFICIAL_WALLETS: { "name": name, "payload": { "type": kind, "value": value } } }
        })
    }

    #[test]
    fn reads_the_first_csv_line_lowercased_while_the_flag_is_on() {
        let wallets = official_wallets_in(&doc(true, "wallets", "CSV", "0xAA,,0xbb\r\n0xcc"));
        assert_eq!(
            wallets,
            HashSet::from(["0xaa".to_string(), "0xbb".to_string()])
        );
    }

    #[test]
    fn names_none_when_off_or_malformed() {
        assert!(official_wallets_in(&doc(false, "wallets", "csv", "0xaa")).is_empty());
        assert!(official_wallets_in(&doc(true, "other", "csv", "0xaa")).is_empty());
        assert!(official_wallets_in(&doc(true, "wallets", "json", "0xaa")).is_empty());
        assert!(official_wallets_in(&json!({ "flags": {}, "variants": {} })).is_empty());
    }

    #[test]
    fn the_bundled_explorer_document_names_official_wallets() {
        let bundled = crate::explore::api::feature_flags::embedded_document();
        assert!(!official_wallets_in(&bundled).is_empty());
    }
}
