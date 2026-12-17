//! A stream's kira sound: the decoder thread hands over the sound data and a sender for its
//! handle; the main thread, which owns kira's audio manager, plays the sound and sends the handle
//! back, so the thread applies the volume and stops it ([`super::stream_processor::AudioOutput`]).

use std::sync::Mutex;

use bevy::prelude::*;
use bevy_kira_audio::audio_output::AudioOutput;
use common::{structs::AudioDecoderError, sync::MutexExt};
use kira::{
    manager::{AudioManager, backend::Backend},
    sound::streaming::StreamingSoundData,
    tween::Tween,
};
use tokio::sync::mpsc::error::TryRecvError;

use super::AudioHandle;

/// Sounds queued by decoder threads since [`start_media_sounds_system`] last took them.
static NEW_SOUNDS: Mutex<Vec<PendingSound>> = Mutex::new(Vec::new());

/// A stream's sound, waiting for its data; dropped once the sound plays or its thread is gone.
pub(super) struct PendingSound {
    pub(super) sound_data: tokio::sync::mpsc::Receiver<StreamingSoundData<AudioDecoderError>>,
    /// The thread's end of the handle; closed once the thread is gone.
    pub(super) handle_sender: tokio::sync::oneshot::Sender<AudioHandle>,
}

/// Queues `sound` for [`start_media_sounds_system`].
pub(super) fn queue_sound(sound: PendingSound) {
    NEW_SOUNDS.lock_ignore_poison().push(sound);
}

/// The queued sounds still waiting for their data.
#[derive(Resource, Default)]
pub(super) struct PendingSounds(Vec<PendingSound>);

/// Plays each queued sound whose data arrived. Without kira's audio output (an app without
/// audio) sounds never start, and are dropped with their thread.
pub(super) fn start_media_sounds_system(
    mut pending: ResMut<PendingSounds>,
    audio_output: Option<NonSendMut<AudioOutput>>,
) {
    pending.0.append(&mut NEW_SOUNDS.lock_ignore_poison());
    match audio_output.and_then(|output| output.into_inner().manager.as_mut()) {
        Some(manager) => start_ready_sounds(&mut pending.0, manager),
        None => pending.0.retain(|sound| !sound.handle_sender.is_closed()),
    }
}

/// Plays the sounds whose data arrived and hands each handle to its thread, which drives the
/// sound from then on; a handle whose thread is gone is stopped at once. Drops the sounds whose
/// thread ended before sending data.
fn start_ready_sounds<B: Backend>(pending: &mut Vec<PendingSound>, manager: &mut AudioManager<B>) {
    let mut waiting = Vec::with_capacity(pending.len());
    for mut sound in pending.drain(..) {
        match sound.sound_data.try_recv() {
            Ok(sound_data) => match manager.play(sound_data) {
                Ok(handle) => {
                    if let Err(mut orphan) = sound.handle_sender.send(handle) {
                        orphan.stop(Tween::default());
                    }
                }
                Err(error) => warn!("media sound not started: {error}"),
            },
            Err(TryRecvError::Empty) => waiting.push(sound),
            Err(TryRecvError::Disconnected) => {
                debug!("media sound data closed before it arrived");
            }
        }
    }
    *pending = waiting;
}

#[cfg(test)]
mod tests {
    use kira::manager::{AudioManagerSettings, backend::mock::MockBackend};

    use super::*;

    /// One silent frame, then the end of the stream.
    struct OneFrame(bool);

    impl kira::sound::streaming::Decoder for OneFrame {
        type Error = AudioDecoderError;

        fn sample_rate(&self) -> u32 {
            1
        }

        fn num_frames(&self) -> usize {
            1
        }

        fn decode(&mut self) -> Result<Vec<kira::Frame>, Self::Error> {
            if std::mem::replace(&mut self.0, true) {
                Err(AudioDecoderError::StreamClosed)
            } else {
                Ok(vec![kira::Frame::ZERO])
            }
        }

        fn seek(&mut self, _index: usize) -> Result<usize, Self::Error> {
            Ok(0)
        }
    }

    struct Thread {
        sound_data: tokio::sync::mpsc::Sender<StreamingSoundData<AudioDecoderError>>,
        handle: tokio::sync::oneshot::Receiver<AudioHandle>,
    }

    fn pending_sound() -> (PendingSound, Thread) {
        let (sound_sender, sound_receiver) = tokio::sync::mpsc::channel(1);
        let (handle_sender, handle_receiver) = tokio::sync::oneshot::channel();
        (
            PendingSound {
                sound_data: sound_receiver,
                handle_sender,
            },
            Thread {
                sound_data: sound_sender,
                handle: handle_receiver,
            },
        )
    }

    fn manager() -> AudioManager<MockBackend> {
        AudioManager::new(AudioManagerSettings::default()).unwrap()
    }

    fn send_data(thread: &Thread) {
        thread
            .sound_data
            .try_send(StreamingSoundData::from_decoder(OneFrame(false)))
            .unwrap();
    }

    #[test]
    fn a_sound_whose_data_arrived_plays_and_its_thread_gets_the_handle() {
        let mut manager = manager();
        let (sound, mut thread) = pending_sound();
        let mut pending = vec![sound];
        send_data(&thread);

        start_ready_sounds(&mut pending, &mut manager);

        assert!(pending.is_empty());
        assert_eq!(manager.num_sounds(), 1);
        assert!(thread.handle.try_recv().is_ok());
    }

    #[test]
    fn a_sound_waits_until_its_data_arrives() {
        let mut manager = manager();
        let (sound, mut thread) = pending_sound();
        let mut pending = vec![sound];

        start_ready_sounds(&mut pending, &mut manager);
        assert_eq!(pending.len(), 1);
        assert_eq!(manager.num_sounds(), 0);

        send_data(&thread);
        start_ready_sounds(&mut pending, &mut manager);
        assert!(pending.is_empty());
        assert!(thread.handle.try_recv().is_ok());
    }

    #[test]
    fn a_sound_whose_thread_ended_before_its_data_is_dropped() {
        let mut manager = manager();
        let (sound, thread) = pending_sound();
        let mut pending = vec![sound];
        drop(thread);

        start_ready_sounds(&mut pending, &mut manager);

        assert!(pending.is_empty());
        assert_eq!(manager.num_sounds(), 0);
    }

    #[test]
    fn a_sound_whose_thread_left_after_its_data_is_not_handed_over() {
        let mut manager = manager();
        let (sound, thread) = pending_sound();
        let mut pending = vec![sound];
        send_data(&thread);
        let Thread { handle, .. } = thread;
        drop(handle);

        start_ready_sounds(&mut pending, &mut manager);

        // played, then stopped: the stop takes effect when the renderer next processes
        assert!(pending.is_empty());
        assert_eq!(manager.num_sounds(), 1);
    }
}
