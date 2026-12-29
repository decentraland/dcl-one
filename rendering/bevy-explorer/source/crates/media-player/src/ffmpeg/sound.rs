//! A stream's kira sound: the decoder thread hands over the sound data and a sender for its
//! handle; the main thread, which owns kira's audio manager, plays the sound and sends the handle
//! back, so the thread applies the volume and panning and stops it ([`super::stream_processor::AudioOutput`]).

use bevy::prelude::*;
use bevy_kira_audio::audio_output::AudioOutput;
use common::structs::AudioDecoderError;
use kira::{
    manager::{AudioManager, backend::Backend},
    sound::streaming::StreamingSoundData,
    tween::Tween,
};
use tokio::sync::mpsc::{
    UnboundedReceiver, UnboundedSender, WeakUnboundedSender, error::TryRecvError,
};

use super::AudioHandle;
use crate::AVCommand;

/// A stream's sound, waiting for its data. Dropping it closes the stream's audio, so the thread
/// never blocks on frames nothing plays.
pub(crate) struct PendingSound {
    pub(super) sound_data: tokio::sync::mpsc::Receiver<StreamingSoundData<AudioDecoderError>>,
    /// The thread's end of the handle; closed once the thread is gone.
    pub(super) handle_sender: tokio::sync::oneshot::Sender<AudioHandle>,
    /// The player's end of the commands; no strong sender is left once the player is dropped.
    pub(super) player: WeakUnboundedSender<AVCommand>,
}

/// The app's sounds that have not started.
#[derive(Resource)]
pub(super) struct PendingSounds {
    queued: UnboundedReceiver<PendingSound>,
    waiting: Vec<PendingSound>,
}

impl PendingSounds {
    /// No sounds yet, and the sender that queues them.
    pub(super) fn new() -> (UnboundedSender<PendingSound>, Self) {
        let (sender, queued) = tokio::sync::mpsc::unbounded_channel();
        (
            sender,
            Self {
                queued,
                waiting: Vec::new(),
            },
        )
    }
}

pub(super) fn sounds_are_pending(pending: Res<PendingSounds>) -> bool {
    !pending.queued.is_empty() || !pending.waiting.is_empty()
}

/// Plays each sound whose data arrived. Without kira's audio manager (no audio plugin, or no
/// audio device) the sounds are dropped.
pub(super) fn start_media_sounds_system(
    mut pending: ResMut<PendingSounds>,
    audio_output: Option<NonSendMut<AudioOutput>>,
) {
    let PendingSounds { queued, waiting } = &mut *pending;
    while let Ok(sound) = queued.try_recv() {
        waiting.push(sound);
    }
    match audio_output.and_then(|output| output.into_inner().manager.as_mut()) {
        Some(manager) => start_ready_sounds(waiting, manager),
        None => {
            warn_once!("no audio output: media plays without sound");
            waiting.clear();
        }
    }
}

/// Plays the sounds whose data arrived and hands each handle to its thread, which drives the
/// sound from then on; a handle whose thread is gone is stopped at once. Drops the sounds whose
/// player is gone and those whose thread ended before sending data.
fn start_ready_sounds<B: Backend>(pending: &mut Vec<PendingSound>, manager: &mut AudioManager<B>) {
    let mut waiting = Vec::with_capacity(pending.len());
    for mut sound in pending.drain(..) {
        if sound.player.strong_count() == 0 {
            continue;
        }
        match sound.sound_data.try_recv() {
            // `play` starts the sound's own decode thread before it finds no room, and nothing ends
            // that thread: refuse first, so dropping the data closes the frame channel
            Ok(_) if manager.num_sounds() >= manager.sound_capacity() => {
                warn!("media sound not started: kira's sound limit is reached");
            }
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
        player: UnboundedSender<AVCommand>,
    }

    fn pending_sound() -> (PendingSound, Thread) {
        let (sound_sender, sound_receiver) = tokio::sync::mpsc::channel(1);
        let (handle_sender, handle_receiver) = tokio::sync::oneshot::channel();
        let (player, _) = tokio::sync::mpsc::unbounded_channel();
        (
            PendingSound {
                sound_data: sound_receiver,
                handle_sender,
                player: player.downgrade(),
            },
            Thread {
                sound_data: sound_sender,
                handle: handle_receiver,
                player,
            },
        )
    }

    /// A sound that owns the receiving end of its thread's frame channel.
    struct FrameQueue(tokio::sync::mpsc::Receiver<()>);

    impl kira::sound::streaming::Decoder for FrameQueue {
        type Error = AudioDecoderError;

        fn sample_rate(&self) -> u32 {
            1
        }

        fn num_frames(&self) -> usize {
            2
        }

        fn decode(&mut self) -> Result<Vec<kira::Frame>, Self::Error> {
            match self.0.try_recv() {
                Ok(()) => Ok(vec![kira::Frame::ZERO]),
                Err(_) => Err(AudioDecoderError::StreamClosed),
            }
        }

        fn seek(&mut self, _index: usize) -> Result<usize, Self::Error> {
            Ok(0)
        }
    }

    /// An app without audio output.
    fn silent_app() -> App {
        let mut app = App::new();
        app.add_plugins(crate::MediaPlayerPlugin);
        app
    }

    /// A sound whose data arrived and whose frame channel is already full.
    fn full_sound() -> (PendingSound, Thread, tokio::sync::mpsc::Sender<()>) {
        let (sound, thread) = pending_sound();
        let (frames, receiver) = tokio::sync::mpsc::channel(1);
        frames.try_send(()).unwrap();
        thread
            .sound_data
            .try_send(StreamingSoundData::from_decoder(FrameQueue(receiver)))
            .unwrap();
        (sound, thread, frames)
    }

    /// Queues a [`full_sound`] on `app`.
    fn queue_full_sound(app: &App) -> (Thread, tokio::sync::mpsc::Sender<()>) {
        let (sound, thread, frames) = full_sound();
        app.world()
            .resource::<crate::MediaPlayerSpawner>()
            .sounds
            .send(sound)
            .unwrap();
        (thread, frames)
    }

    #[test]
    fn without_an_audio_output_a_full_frame_channel_closes() {
        let mut app = silent_app();
        let (_thread, frames) = queue_full_sound(&app);

        app.update();

        assert!(frames.is_closed());
    }

    #[test]
    fn an_apps_sounds_are_its_own_and_end_with_it() {
        let app = silent_app();
        let mut other = silent_app();
        let (_thread, frames) = queue_full_sound(&app);

        other.update();
        assert!(!frames.is_closed());

        drop(app);
        assert!(frames.is_closed());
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
    fn a_sound_beyond_the_managers_capacity_closes_its_full_frame_channel() {
        let mut settings = AudioManagerSettings::<MockBackend>::default();
        settings.capacities.sound_capacity = 1;
        let mut manager = AudioManager::new(settings).unwrap();
        let (first, first_thread) = pending_sound();
        send_data(&first_thread);
        let (second, _second_thread, frames) = full_sound();
        let mut pending = vec![first, second];

        start_ready_sounds(&mut pending, &mut manager);

        assert!(pending.is_empty());
        assert_eq!(manager.num_sounds(), 1);
        assert!(frames.is_closed());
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
        drop(thread.sound_data);

        start_ready_sounds(&mut pending, &mut manager);

        assert!(pending.is_empty());
        assert_eq!(manager.num_sounds(), 0);
    }

    #[test]
    fn a_sound_whose_player_is_gone_is_not_played() {
        let mut manager = manager();
        let (sound, thread) = pending_sound();
        let mut pending = vec![sound];
        send_data(&thread);
        drop(thread.player);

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
