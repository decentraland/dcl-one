//! Grouped integration tests for `db` so a build links fewer test executables.

#[path = "begin_cancelled_mid_round_trip.rs"]
mod begin_cancelled_mid_round_trip;
#[path = "display_cache_revisions.rs"]
mod display_cache_revisions;
#[path = "first_wear_outbox_upgrade.rs"]
mod first_wear_outbox_upgrade;
#[path = "imposter_bakes_upgrade.rs"]
mod imposter_bakes_upgrade;
#[path = "island_receipt_upgrade.rs"]
mod island_receipt_upgrade;
#[path = "rate_limit_buckets_unlogged.rs"]
mod rate_limit_buckets_unlogged;
#[path = "sales_admission_state.rs"]
mod sales_admission_state;
#[path = "shop_worker_progress_upgrade.rs"]
mod shop_worker_progress_upgrade;
