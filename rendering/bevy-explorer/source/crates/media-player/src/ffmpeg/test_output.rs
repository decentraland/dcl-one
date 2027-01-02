//! What a stream's audio output sounds like, mixed by kira without a device.

use std::time::{Duration, Instant};

use common::structs::AudioDecoderError;
use kira::{
    Frame,
    manager::{
        AudioManager, AudioManagerSettings,
        backend::mock::{MockBackend, MockBackendSettings},
    },
    sound::streaming::{Decoder, StreamingSoundData},
};

use crate::ffmpeg::{AudioHandle, stream_processor::AudioOutput};

pub const SAMPLE_RATE: u32 = 48_000;
/// The samples mixed between two looks at the level.
pub const BLOCK: usize = 480;

pub struct HeardOutput {
    manager: AudioManager<MockBackend>,
    handle: Option<tokio::sync::oneshot::Sender<AudioHandle>>,
    pub output: AudioOutput,
}

impl HeardOutput {
    pub fn new() -> Self {
        let (sender, handle) = tokio::sync::oneshot::channel();
        Self {
            manager: AudioManager::new(AudioManagerSettings {
                backend_settings: MockBackendSettings {
                    sample_rate: SAMPLE_RATE,
                },
                ..Default::default()
            })
            .unwrap(),
            handle: Some(sender),
            output: AudioOutput::new(handle),
        }
    }

    /// Plays `decoder`'s sound and hands it to the output, as the main thread does ([`super::sound`]).
    pub fn play(&mut self, decoder: impl Decoder<Error = AudioDecoderError> + 'static) {
        let sound = self
            .manager
            .play(StreamingSoundData::from_decoder(decoder))
            .unwrap();
        assert!(self.handle.take().unwrap().send(sound).is_ok());
        self.output.poll();
    }

    /// Plays on until `expected` is heard: kira decodes on a thread of its own. `feed` runs before
    /// each block.
    pub fn hear(&mut self, expected: Frame, case: &str, mut feed: impl FnMut()) {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            feed();
            let mixer = self.manager.backend_mut();
            mixer.on_start_processing();
            let heard = (0..BLOCK).map(|_| mixer.process()).last().unwrap();
            if (heard.left - expected.left).abs() < 1e-3
                && (heard.right - expected.right).abs() < 1e-3
            {
                return;
            }
            assert!(
                Instant::now() < deadline,
                "{case}: heard {heard:?}, expected {expected:?}"
            );
            std::thread::sleep(Duration::from_millis(1));
        }
    }
}
