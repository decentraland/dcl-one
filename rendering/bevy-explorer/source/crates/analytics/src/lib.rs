#![forbid(unsafe_code)]

mod badges;
mod bug_report;
mod commerce_wire;
pub mod crash;
pub mod data_definition;
pub mod feature_flags;
pub mod frame;
mod home_directory;
pub mod in_world;
pub mod loading;
pub mod metrics;
pub mod page_events;
pub mod primary_player_parcel_position;
mod reactions;
mod runtime;
pub mod segment_system;
pub mod sentry_dsn;
mod session_details;
mod settings_snapshot;
mod startup;

fn normalized_wire_name(name: &str) -> impl Iterator<Item = char> + '_ {
    name.chars()
        .filter(|c| !c.is_whitespace() && *c != '_' && *c != '-')
        .map(|c| c.to_ascii_lowercase())
}
