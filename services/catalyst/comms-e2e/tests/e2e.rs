//! Grouped integration tests for `comms-e2e` so a build links fewer test executables.

mod support;

#[path = "ban_guard.rs"]
mod ban_guard;
#[path = "connections_registry.rs"]
mod connections_registry;
#[path = "crowd_discovery.rs"]
mod crowd_discovery;
#[path = "crowd_scenarios.rs"]
mod crowd_scenarios;
#[path = "crowd_visit.rs"]
mod crowd_visit;
#[path = "doctor.rs"]
mod doctor;
#[path = "engine.rs"]
mod engine;
#[path = "explorer_actor.rs"]
mod explorer_actor;
#[path = "fault_link.rs"]
mod fault_link;
#[path = "gatekeeper_signing.rs"]
mod gatekeeper_signing;
#[path = "live_webtransport.rs"]
mod live_webtransport;
#[path = "livekit_live.rs"]
mod livekit_live;
#[path = "pulse_clock.rs"]
mod pulse_clock;
#[path = "pulse_in_process.rs"]
mod pulse_in_process;
#[path = "pulse_scenarios.rs"]
mod pulse_scenarios;
#[path = "realm_description.rs"]
mod realm_description;
#[path = "scenario_waits.rs"]
mod scenario_waits;
#[path = "statistics_oracle.rs"]
mod statistics_oracle;
#[path = "visit_profile_validation.rs"]
mod visit_profile_validation;
#[path = "visit_profiles.rs"]
mod visit_profiles;
