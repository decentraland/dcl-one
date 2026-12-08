//! Hands error reports (Sentry) the terms, the wallet and the local-scene flag as they change.

use bevy::prelude::*;
use common::structs::AppConfig;

use crate::{error_reports, segment_system::SegmentConfig};

pub fn refresh_error_context(config: Res<SegmentConfig>, app_config: Res<AppConfig>) {
    if app_config.is_changed() {
        error_reports::set_consent(app_config.terms_accepted());
    }
    if config.is_changed() {
        let common = config.common();
        error_reports::set_player(error_reports::Player {
            wallet: common.dcl_eth_address.clone(),
            local_scene: common.is_local_scene,
        });
    }
}
