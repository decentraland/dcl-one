//! A crash report the host can post once the engine no longer can: the engine keeps what an
//! Explorer Error batch needs in a static snapshot, and [`crash_batch`] builds the request from
//! it. On the web the page thread holds a wasm instance on the shared memory, so `src/web.rs`
//! exposes it to boot.js's crash watchdog there. The trapped engine worker may hold any lock, so
//! the snapshot is only ever `try_lock`ed on that path.

use common::sync::MutexExt;
use std::sync::Mutex;

use bevy::prelude::*;
use chrono::Utc;
use common::{
    feature_flags::{FeatureFlags, FlagsSource},
    structs::AppConfig,
};

use system_bridge::settings::Settings;

use crate::{
    data_definition::{
        build_segment_event_batch_item, SegmentEvent, SegmentEventCommonExplorerFields,
        SegmentEventExplorerError,
    },
    segment_system::{batch_body, SegmentConfig, SEGMENT_BATCH_URL},
    settings_snapshot::snapshot,
};

struct Snapshot {
    user_id: String,
    write_key: String,
    /// the terms are accepted: nothing goes out otherwise, a crash included
    consent: bool,
    common: SegmentEventCommonExplorerFields,
    /// The session's flags and the launch option's overrides (`common::feature_flags`), so the
    /// session can be run again with them; None until the read settles
    feature_flags: Option<(String, String)>,
    /// The settings that differ from their defaults, as `Settings Snapshot` reports them
    settings: serde_json::Map<String, serde_json::Value>,
}

static SNAPSHOT: Mutex<Option<Snapshot>> = Mutex::new(None);

pub fn refresh_crash_snapshot(
    config: Res<SegmentConfig>,
    app_config: Res<AppConfig>,
    flags: Res<FeatureFlags>,
    settings: Res<Settings>,
) {
    if !config.is_changed()
        && !app_config.is_changed()
        && !flags.is_changed()
        && !settings.is_changed()
    {
        return;
    }
    *SNAPSHOT.lock_ignore_poison() = Some(Snapshot {
        user_id: config.user_id().to_owned(),
        write_key: config.write_key().to_owned(),
        consent: app_config.terms_accepted(),
        common: config.common().clone(),
        feature_flags: (flags.source() != FlagsSource::Pending)
            .then(|| (flags.report(), flags.overrides_report())),
        settings: snapshot(&settings),
    });
}

/// What the page knows of a crash that running out of memory explains, as boot.js's crash watchdog
/// words it.
pub struct MemoryCrash {
    /// `engine`, `page`, `graphics_device`, `graphics_host`, or `graphics` when the driver did not
    /// say which of the last two
    pub domain: String,
    /// `confirmed` when the error that stopped the engine tells of it, `suspected` when memory was
    /// only refused some time before
    pub confidence: String,
    /// From the refusal to the stop.
    pub refused_ms_before: u32,
}

/// The Segment request for an Explorer Error, `(url, body)`, with the common fields as the engine
/// last knew them. None before the terms are accepted, or while the engine holds the snapshot.
pub fn crash_batch(
    message: &str,
    source: &str,
    memory: Option<MemoryCrash>,
) -> Option<(String, String)> {
    let guard = SNAPSHOT.try_lock_ignore_poison()?;
    let snapshot = guard.as_ref().filter(|s| s.consent)?;
    let item = build_segment_event_batch_item(
        snapshot.user_id.clone(),
        &snapshot.common,
        &SegmentEvent::ExplorerError(SegmentEventExplorerError {
            error_type: "Crash".to_owned(),
            error_message: common::scrub::credentials(&format!("[{source}] {message}"))
                .into_owned(),
            error_stack: String::new(),
        }),
        Utc::now(),
        uuid::Uuid::new_v4().to_string(),
    )
    .ok()?;
    let mut item = serde_json::to_value(&item).ok()?;
    if let Some(properties) = item
        .get_mut("properties")
        .and_then(serde_json::Value::as_object_mut)
    {
        if let Some((flags, overridden)) = &snapshot.feature_flags {
            properties.insert("feature_flags".to_owned(), flags.clone().into());
            properties.insert(
                "feature_flags_override".to_owned(),
                overridden.clone().into(),
            );
        }
        properties.insert(
            "settings_changed".to_owned(),
            snapshot.settings.clone().into(),
        );
        if let Some(memory) = memory {
            properties.insert("memory_domain".to_owned(), memory.domain.into());
            properties.insert("memory_confidence".to_owned(), memory.confidence.into());
            properties.insert(
                "memory_refused_ms_before".to_owned(),
                memory.refused_ms_before.into(),
            );
        }
    }
    let item = item.to_string();
    Some((
        SEGMENT_BATCH_URL.to_owned(),
        batch_body(&snapshot.write_key, &[item]),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    // One static for the whole test binary: this is the only test that touches it.
    #[test]
    fn crash_batch_needs_consent_and_carries_the_snapshot() {
        let common = SegmentEventCommonExplorerFields::new("s".into(), "1.0".into(), None, "dev");
        let set = |consent, feature_flags, settings| {
            *SNAPSHOT.lock_ignore_poison() = Some(Snapshot {
                user_id: "u".into(),
                write_key: "k".into(),
                consent,
                common: common.clone(),
                feature_flags,
                settings,
            })
        };
        assert!(crash_batch("panicked at x", "panic", None).is_none());
        set(false, None, Default::default());
        assert!(crash_batch("panicked at x", "panic", None).is_none());
        set(true, None, Default::default());
        let (url, body) = crash_batch("panicked at x", "panic", None).unwrap();
        assert_eq!(url, SEGMENT_BATCH_URL);
        let body: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(body["writeKey"], "k");
        let item = &body["batch"][0];
        assert_eq!(item["event"], "Explorer Error");
        assert_eq!(item["userId"], "u");
        assert_eq!(item["properties"]["session_id"], "s");
        assert_eq!(item["properties"]["error_type"], "Crash");
        assert_eq!(item["properties"]["error_message"], "[panic] panicked at x");
        let (_, scrubbed) = crash_batch(
            "panicked at src/lib.rs:1:2: wss://example.test/?access_token=PANICSECRET\n\nthen (error): https://example.test/?access_token=PAGESECRET",
            "panic",
            None,
        )
        .unwrap();
        assert!(scrubbed.contains("[panic] panicked at src/lib.rs:1:2"));
        assert!(scrubbed.contains("then (error)"));
        assert!(!scrubbed.contains("PANICSECRET"));
        assert!(!scrubbed.contains("PAGESECRET"));
        assert!(item["timestamp"].is_string());
        assert!(item["properties"].get("feature_flags").is_none());
        assert_eq!(
            item["properties"]["settings_changed"],
            serde_json::json!({})
        );

        let settings = serde_json::json!({ "Fog": "Off" })
            .as_object()
            .unwrap()
            .clone();
        set(
            true,
            Some(("-*,bevy-test".into(), "bevy-test".into())),
            settings,
        );
        let (_, body) = crash_batch("panicked at x", "panic", None).unwrap();
        let body: serde_json::Value = serde_json::from_str(&body).unwrap();
        let properties = &body["batch"][0]["properties"];
        assert_eq!(properties["feature_flags"], "-*,bevy-test");
        assert_eq!(properties["feature_flags_override"], "bevy-test");
        assert_eq!(
            properties["settings_changed"],
            serde_json::json!({ "Fog": "Off" })
        );
        assert_eq!(properties["session_id"], "s");
        assert!(properties.get("memory_domain").is_none());

        let memory = MemoryCrash {
            domain: "graphics_host".into(),
            confidence: "suspected".into(),
            refused_ms_before: 600_000,
        };
        let (_, body) = crash_batch("the device was lost", "gpu", Some(memory)).unwrap();
        let body: serde_json::Value = serde_json::from_str(&body).unwrap();
        let properties = &body["batch"][0]["properties"];
        assert_eq!(properties["memory_domain"], "graphics_host");
        assert_eq!(properties["memory_confidence"], "suspected");
        assert_eq!(properties["memory_refused_ms_before"], 600_000);
    }
}
