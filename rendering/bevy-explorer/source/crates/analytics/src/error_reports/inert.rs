//! The web build reports nothing to Sentry.

use super::{Player, SceneTags, Settings};

pub struct Guard;

impl Guard {
    pub fn finish(self) {}
}

pub fn init(_: Settings) -> Option<Guard> {
    None
}

pub fn set_consent(_: bool) {}

pub fn set_player(_: Player) {}

pub fn set_scene(_: Option<SceneTags>) {}
