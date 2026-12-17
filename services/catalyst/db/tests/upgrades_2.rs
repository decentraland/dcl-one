//! Grouped integration tests for `db` so a build links fewer test executables.

#[path = "blob_handoff_pins_fillfactor.rs"]
mod blob_handoff_pins_fillfactor;
#[path = "fleet_host_authority.rs"]
mod fleet_host_authority;
#[path = "nft_watch_missing.rs"]
mod nft_watch_missing;
#[path = "social_voice_release.rs"]
mod social_voice_release;
#[path = "social_voice_upgrade.rs"]
mod social_voice_upgrade;
#[path = "stripe_dispute_identity_upgrade.rs"]
mod stripe_dispute_identity_upgrade;
#[path = "trade_fold_queue_upgrade.rs"]
mod trade_fold_queue_upgrade;
#[path = "trades_count_upgrade.rs"]
mod trades_count_upgrade;
