//! The commands the engine sends the page's web audio host (`audio_host_wasm`). Kept apart from
//! the web-only code so their gains are tested natively.

use bevy::prelude::AssetId;
use common::util::channel_gains;

pub type InstanceId = u32;

/// Engine → page.
#[derive(Debug)]
pub enum AudioCommand {
    /// Decoded mono samples for a sound the engine may start later.
    LoadBuffer {
        id: AssetId<bevy_kira_audio::AudioSource>,
        sample_rate: f32,
        frames: Vec<f32>,
    },
    DropBuffer {
        id: AssetId<bevy_kira_audio::AudioSource>,
    },
    /// Plays a loaded sound with each output channel at its gain from the first sample.
    Start {
        instance: InstanceId,
        buffer: AssetId<bevy_kira_audio::AudioSource>,
        offset: Option<f32>,
        left: f32,
        right: f32,
    },
    /// Per-frame gain of each output channel (`common::util::channel_gains`).
    Set {
        instance: InstanceId,
        left: f32,
        right: f32,
    },
    SetPlayback {
        instance: InstanceId,
        looping: bool,
        rate: f32,
    },
    Stop {
        instance: InstanceId,
    },
}

impl AudioCommand {
    /// Starts `buffer` at the gains [`AudioCommand::set`] gives the same volume and panning. A
    /// page gain node starts at 1 and the frame's `Set` can reach the page a render quantum after
    /// the sound has begun, so a sound started without them opens at full volume.
    pub fn start(
        instance: InstanceId,
        buffer: AssetId<bevy_kira_audio::AudioSource>,
        offset: Option<f32>,
        volume: f32,
        panning: f32,
    ) -> Self {
        let (left, right) = channel_gains(volume, panning);
        Self::Start {
            instance,
            buffer,
            offset,
            left,
            right,
        }
    }

    pub fn set(instance: InstanceId, volume: f32, panning: f32) -> Self {
        let (left, right) = channel_gains(volume, panning);
        Self::Set {
            instance,
            left,
            right,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A distant step starts at its frame's gains, not at the page gain node's 1.
    #[test]
    fn a_sound_starts_at_the_gains_its_frame_sets() {
        for volume in [1.0, 0.4, 0.03, 0.0] {
            for panning in [0.0, 0.25, 0.5, 1.0] {
                let start = AudioCommand::start(0, AssetId::default(), None, volume, panning);
                let set = AudioCommand::set(0, volume, panning);
                let (
                    AudioCommand::Start { left, right, .. },
                    AudioCommand::Set {
                        left: set_left,
                        right: set_right,
                        ..
                    },
                ) = (start, set)
                else {
                    unreachable!("`start` builds a Start and `set` a Set");
                };
                assert_eq!(
                    (left, right),
                    (set_left, set_right),
                    "volume {volume}, panning {panning}"
                );
            }
        }
    }
}
