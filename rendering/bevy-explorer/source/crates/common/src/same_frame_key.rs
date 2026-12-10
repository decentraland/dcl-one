//! Private diagnostic witness for the stock Web keyboard path.

use bevy::prelude::Resource;

#[derive(Clone, Copy, Debug)]
pub struct WebKeyEdge {
    pub source_seq: u32,
    pub held_after: bool,
    pub offset_lo_secs: f64,
    pub offset_hi_secs: f64,
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub enum WebKeyPhase {
    #[default]
    Current,
    AfterCutoff,
    Following,
}

#[derive(Default, Resource)]
pub struct WebKeyFrame {
    pub frame: u32,
    pub step_secs: f64,
    pub edge: Option<WebKeyEdge>,
    pub pulse_start: Option<WebKeyEdge>,
    pub phase: WebKeyPhase,
    pub reason: &'static str,
}
