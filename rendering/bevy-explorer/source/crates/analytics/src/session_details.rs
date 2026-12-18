//! What a report says about the session: the crash snapshot (`crate::crash`) and a bug report
//! (`crate::bug_report`) carry the same.

use common::feature_flags::{FeatureFlags, FlagsSource};
use serde_json::{Map, Value};
use system_bridge::settings::Settings;

use crate::{
    data_definition::SegmentEventCommonExplorerFields, segment_system::SegmentConfig,
    settings_snapshot::snapshot,
};

#[derive(Clone)]
pub(crate) struct SessionDetails {
    pub common: SegmentEventCommonExplorerFields,
    /// None until the flags read settles.
    pub feature_flags: Option<FlagsReport>,
    /// The settings that differ from their defaults, as `Settings Snapshot` reports them.
    pub settings_changed: Map<String, Value>,
}

/// The session's flags and the launch option's overrides (`common::feature_flags`), so the session
/// can be run again with them.
#[derive(Clone)]
pub(crate) struct FlagsReport {
    pub flags: String,
    pub overrides: String,
}

impl SessionDetails {
    pub fn new(config: &SegmentConfig, flags: &FeatureFlags, settings: &Settings) -> Self {
        Self {
            common: config.common().clone(),
            feature_flags: (flags.source() != FlagsSource::Pending).then(|| FlagsReport {
                flags: flags.report(),
                overrides: flags.overrides_report(),
            }),
            settings_changed: snapshot(settings),
        }
    }
}
