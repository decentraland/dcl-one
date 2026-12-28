use anyhow::bail;
use bevy::log::{debug, info, trace};
use common::util::watch_send_if_modified;
use dcl_component::proto_components::sdk::components::VideoState;
use ffmpeg_next::Packet;
use kira::tween::Tween;
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::mpsc::error::TryRecvError;

use crate::{
    AVCommand,
    ffmpeg::{
        AudioHandle,
        util::{BUFFER_TIME, PacketIter},
    },
};

/// The stream's audio output: the kira sound the engine spawns once the stream's sound data
/// reaches it, handed here so the backend applies `AVCommand::Volume` and `AVCommand::Panning`
/// itself.
pub struct AudioOutput {
    handle: tokio::sync::oneshot::Receiver<AudioHandle>,
    sound: Option<AudioHandle>,
    volume: f32,
    panning: f32,
    /// Tells the sound's decoder to mix it to one channel, while it is panned.
    mono: Arc<AtomicBool>,
}

impl AudioOutput {
    pub fn new(handle: tokio::sync::oneshot::Receiver<AudioHandle>) -> Self {
        Self {
            handle,
            sound: None,
            volume: 1.0,
            panning: 0.5,
            mono: Arc::default(),
        }
    }

    pub(super) fn mono(&self) -> Arc<AtomicBool> {
        self.mono.clone()
    }

    pub(super) fn poll(&mut self) {
        if self.sound.is_none()
            && let Ok(mut sound) = self.handle.try_recv()
        {
            sound.set_volume(self.volume as f64, Tween::default());
            sound.set_panning(self.panning as f64, Tween::default());
            self.sound = Some(sound);
        }
    }

    fn set_volume(&mut self, volume: f32) {
        self.volume = volume;
        if let Some(sound) = &mut self.sound {
            sound.set_volume(volume as f64, Tween::default());
        }
    }

    pub(super) fn set_panning(&mut self, panning: Option<f32>) {
        self.mono.store(panning.is_some(), Ordering::Relaxed);
        let panning = panning.unwrap_or(0.5);
        self.panning = panning;
        if let Some(sound) = &mut self.sound {
            sound.set_panning(panning as f64, Tween::default());
        }
    }
}

// R14 exception: kira's `stop` writes the command to a lock-free buffer its audio thread reads, a
// non-blocking signal.
impl Drop for AudioOutput {
    fn drop(&mut self) {
        if let Some(sound) = &mut self.sound {
            sound.stop(Tween::default());
        }
    }
}

pub trait FfmpegContext {
    fn is_live(&self) -> bool;
    fn stream_index(&self) -> Option<usize>;
    fn buffered_time(&self) -> f64;
    fn receive_packet(&mut self, packet: Packet) -> Result<(), anyhow::Error>;
    fn send_frame(&mut self);
    fn set_start_frame(&mut self);
    fn reset_start_frame(&mut self);
    fn seconds_till_next_frame(&self) -> f64;
    fn clear(&mut self);
}

// pumps packets through stream contexts keeping them in sync
pub fn process_streams(
    mut input_context: impl PacketIter,
    streams: &mut [&mut dyn FfmpegContext],
    mut commands: tokio::sync::mpsc::UnboundedReceiver<AVCommand>,
    mut audio: AudioOutput,
    state_sender: tokio::sync::watch::Sender<VideoState>,
) -> Result<(), anyhow::Error> {
    let mut start_instant: Option<Instant> = None;
    let mut repeat = false;
    // only repeat if the last pass produced data, else a dead or empty input spins on reset
    let mut read_since_reset = false;
    let mut init = false;

    let mut tick = 0;

    loop {
        trace!("Process stream");
        audio.poll();
        // check if all receivers were dropped
        if streams.iter().all(|ctx| !ctx.is_live()) {
            bail!("all streams disconnected without dispose command");
        }

        // ensure frame available
        if !input_context.is_eof() && streams.iter().any(|ctx| ctx.buffered_time() == 0.0) {
            trace!("Buffering stream");
            watch_send_if_modified(&state_sender, VideoState::VsBuffering);
            while !input_context.is_eof() && streams.iter().any(|ctx| ctx.buffered_time() == 0.0) {
                if let Some((stream_index, packet)) = input_context.blocking_next() {
                    read_since_reset = true;
                    for stream in streams.iter_mut() {
                        if Some(stream_index) == stream.stream_index() {
                            stream.receive_packet(packet)?;
                            break; // for
                        }
                    }
                }
            }
        }

        // state ready if required
        if !init {
            trace!("Init stream");
            watch_send_if_modified(&state_sender, VideoState::VsReady);
            init = true;
        }

        if input_context.is_eof() {
            trace!("End of stream");
            // eof
            if repeat && read_since_reset {
                // a disposed player's reads fail straight to eof; don't reload for it
                if streams.iter().all(|ctx| !ctx.is_live()) {
                    bail!("all streams disconnected without dispose command");
                }
                input_context.reset();
                read_since_reset = false;
                for stream in streams.iter_mut() {
                    stream.reset_start_frame();
                }
                continue;
            } else if streams.iter().all(|ctx| ctx.buffered_time() == 0.0)
                // once: each command to a finished source comes by here
                && start_instant.take().is_some()
            {
                info!("eof");
                for stream in streams.iter() {
                    info!("stream: {}", stream.buffered_time());
                }
                watch_send_if_modified(&state_sender, VideoState::VsPaused);
            }
        }

        let cmd = if start_instant.is_some() {
            commands.try_recv()
        } else {
            trace!("Blocking on command channel.");
            commands.blocking_recv().ok_or(TryRecvError::Disconnected)
        };

        match cmd {
            Ok(AVCommand::Play) => {
                trace!("Play command.");
                if start_instant.is_none() && !input_context.is_eof() {
                    start_instant = Some(Instant::now());
                    for stream in streams.iter_mut() {
                        stream.set_start_frame();
                    }
                }
            }
            Ok(AVCommand::Pause) => {
                trace!("Pause command.");
                start_instant = None;
            }
            Ok(AVCommand::Repeat(r)) => {
                trace!("Repeat command.");
                repeat = r;
            }
            Ok(AVCommand::Seek(time)) => {
                trace!("Seek command.");
                for stream in streams.iter_mut() {
                    stream.clear();
                }
                input_context.seek_to(time);
                watch_send_if_modified(&state_sender, VideoState::VsSeeking);
                continue;
            }
            Ok(AVCommand::Volume(volume)) => {
                trace!("Volume command.");
                audio.set_volume(volume);
                // the output's level does not wait for the next frame: a positioned player's can
                // change faster than frames are due. A stopped one sends none, and reports its
                // state below
                if start_instant.is_some() {
                    continue;
                }
            }
            Ok(AVCommand::Panning(panning)) => {
                trace!("Panning command.");
                audio.set_panning(panning);
                if start_instant.is_some() {
                    continue;
                }
            }
            Ok(AVCommand::Dispose) => {
                trace!("Dispose stream.");
                return Ok(());
            }
            Err(TryRecvError::Empty) => {
                trace!("Empty command channel.");
            }
            Err(TryRecvError::Disconnected) => {
                trace!("Command channel disconnected.");
                return Ok(());
            }
        }

        if start_instant.is_some() {
            watch_send_if_modified(&state_sender, VideoState::VsPlaying);
        } else {
            watch_send_if_modified(&state_sender, VideoState::VsPaused);
        }

        if let Some(play_instant) = start_instant {
            let (next_index, next_frame_time) = streams.iter().enumerate().fold(
                (None, f64::MAX),
                |(context_index, min), (ix, context)| {
                    let ctx_time = context.seconds_till_next_frame();
                    if ctx_time < min {
                        (Some(ix), ctx_time)
                    } else {
                        (context_index, min)
                    }
                },
            );
            let now = Instant::now();
            let next_frame_time = play_instant + Duration::from_secs_f64(next_frame_time);

            if tick % 25 == 0 {
                trace!(
                    "[{:?}] next frame time: {next_frame_time:?}/ now: {now:?}",
                    std::thread::current().id()
                );
            }
            tick += 1;
            let buffer_till_time = next_frame_time - Duration::from_millis(10);
            // preload frames
            while streams.iter().any(|ctx| ctx.buffered_time() < BUFFER_TIME)
                && Instant::now() < buffer_till_time
            {
                if let Some((stream_index, packet)) = input_context.try_next() {
                    read_since_reset = true;
                    for stream in streams.iter_mut() {
                        if Some(stream_index) == stream.stream_index() {
                            stream.receive_packet(packet)?;
                            break; // for
                        }
                    }
                }
            }

            #[expect(clippy::collapsible_if)]
            if let Some(sleep_time) = next_frame_time.checked_duration_since(Instant::now()) {
                std::thread::sleep(sleep_time);
            } else if let Some(lost_time) = Instant::now().checked_duration_since(next_frame_time) {
                if lost_time > Duration::from_secs(1) {
                    // we lost time - reset start frame and instant
                    debug!("reset on loss");
                    for stream in streams.iter_mut() {
                        stream.set_start_frame();
                    }
                    start_instant = Some(now);
                }
            }

            if let Some(index) = next_index {
                let context = streams.get_mut(index).unwrap();
                context.send_frame();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use common::structs::AudioDecoderError;
    use kira::{
        Frame,
        manager::{
            AudioManager, AudioManagerSettings,
            backend::mock::{MockBackend, MockBackendSettings},
        },
        sound::streaming::{Decoder, StreamingSoundData},
    };
    use std::{cell::Cell, rc::Rc};

    /// An input that never ends and has nothing to read.
    struct Idle;

    impl PacketIter for Idle {
        fn is_eof(&self) -> bool {
            false
        }
        fn try_next(&mut self) -> Option<(usize, Packet)> {
            None
        }
        fn blocking_next(&mut self) -> Option<(usize, Packet)> {
            None
        }
        fn reset(&mut self) {}
        fn seek_to(&mut self, _: f64) {}
    }

    /// A fully buffered stream whose next frame is always due; it counts the frames it sends.
    struct Buffered(Rc<Cell<u32>>);

    impl FfmpegContext for Buffered {
        fn is_live(&self) -> bool {
            true
        }
        fn stream_index(&self) -> Option<usize> {
            Some(0)
        }
        fn buffered_time(&self) -> f64 {
            BUFFER_TIME
        }
        fn receive_packet(&mut self, _: Packet) -> Result<(), anyhow::Error> {
            Ok(())
        }
        fn send_frame(&mut self) {
            self.0.set(self.0.get() + 1);
        }
        fn set_start_frame(&mut self) {}
        fn reset_start_frame(&mut self) {}
        fn seconds_till_next_frame(&self) -> f64 {
            0.0
        }
        fn clear(&mut self) {}
    }

    /// An input that always has a packet to read.
    struct Endless;

    impl PacketIter for Endless {
        fn is_eof(&self) -> bool {
            false
        }
        fn try_next(&mut self) -> Option<(usize, Packet)> {
            Some((0, Packet::empty()))
        }
        fn blocking_next(&mut self) -> Option<(usize, Packet)> {
            self.try_next()
        }
        fn reset(&mut self) {}
        fn seek_to(&mut self, _: f64) {}
    }

    /// A stream that a seek empties and its next packet fills again.
    #[derive(Default)]
    struct Refilled {
        filled: bool,
    }

    impl FfmpegContext for Refilled {
        fn is_live(&self) -> bool {
            true
        }
        fn stream_index(&self) -> Option<usize> {
            Some(0)
        }
        fn buffered_time(&self) -> f64 {
            if self.filled { BUFFER_TIME } else { 0.0 }
        }
        fn receive_packet(&mut self, _: Packet) -> Result<(), anyhow::Error> {
            self.filled = true;
            Ok(())
        }
        fn send_frame(&mut self) {}
        fn set_start_frame(&mut self) {}
        fn reset_start_frame(&mut self) {}
        fn seconds_till_next_frame(&self) -> f64 {
            0.0
        }
        fn clear(&mut self) {
            self.filled = false;
        }
    }

    /// An input of this many packets.
    struct Packets(usize);

    impl PacketIter for Packets {
        fn is_eof(&self) -> bool {
            self.0 == 0
        }
        fn try_next(&mut self) -> Option<(usize, Packet)> {
            self.0 = self.0.checked_sub(1)?;
            Some((0, Packet::empty()))
        }
        fn blocking_next(&mut self) -> Option<(usize, Packet)> {
            self.try_next()
        }
        fn reset(&mut self) {}
        fn seek_to(&mut self, _: f64) {}
    }

    /// A stream of one frame a packet, whose player goes away as the last frame is sent.
    struct LastFrames {
        buffered: bool,
        to_send: usize,
        player: Option<tokio::sync::mpsc::UnboundedSender<AVCommand>>,
    }

    impl FfmpegContext for LastFrames {
        fn is_live(&self) -> bool {
            true
        }
        fn stream_index(&self) -> Option<usize> {
            Some(0)
        }
        fn buffered_time(&self) -> f64 {
            if self.buffered { BUFFER_TIME } else { 0.0 }
        }
        fn receive_packet(&mut self, _: Packet) -> Result<(), anyhow::Error> {
            self.buffered = true;
            Ok(())
        }
        fn send_frame(&mut self) {
            self.buffered = false;
            self.to_send -= 1;
            if self.to_send == 0 {
                self.player = None;
            }
        }
        fn set_start_frame(&mut self) {}
        fn reset_start_frame(&mut self) {}
        fn seconds_till_next_frame(&self) -> f64 {
            0.0
        }
        fn clear(&mut self) {}
    }

    /// A long sound at full level on both channels.
    struct Tone;

    impl Decoder for Tone {
        type Error = AudioDecoderError;

        fn sample_rate(&self) -> u32 {
            48_000
        }
        fn num_frames(&self) -> usize {
            48_000 * 600
        }
        fn decode(&mut self) -> Result<Vec<Frame>, Self::Error> {
            Ok(vec![Frame::from_mono(1.0); 480])
        }
        fn seek(&mut self, index: usize) -> Result<usize, Self::Error> {
            Ok(index)
        }
    }

    /// The panning and volume reach what is heard, both those sent before the sound starts and
    /// those sent while it plays.
    #[test]
    fn levels_reach_the_output() {
        let mut manager = AudioManager::<MockBackend>::new(AudioManagerSettings {
            backend_settings: MockBackendSettings {
                sample_rate: 48_000,
            },
            ..Default::default()
        })
        .unwrap();
        let (sender, handle) = tokio::sync::oneshot::channel();
        let mut output = AudioOutput::new(handle);
        output.set_volume(0.5);
        output.set_panning(Some(1.0));
        let sound = manager
            .play(StreamingSoundData::from_decoder(Tone))
            .unwrap();
        assert!(sender.send(sound).is_ok());
        output.poll();

        // kira decodes on a thread of its own: play until the level is the expected one
        let mut hear = |left: f32, right: f32| {
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                manager.backend_mut().on_start_processing();
                let heard = (0..480).map(|_| manager.backend_mut().process()).last();
                let heard = heard.unwrap();
                if (heard.left - left).abs() < 1e-3 && (heard.right - right).abs() < 1e-3 {
                    return;
                }
                assert!(
                    Instant::now() < deadline,
                    "heard {heard:?}, expected {left} and {right}"
                );
                std::thread::sleep(Duration::from_millis(1));
            }
        };
        let side = std::f32::consts::SQRT_2;
        hear(0.0, 0.5 * side);
        output.set_panning(Some(0.0));
        hear(0.5 * side, 0.0);
        output.set_volume(0.25);
        output.set_panning(None);
        hear(0.25, 0.25);
    }

    /// A player loaded without playing is sent a seek and then its level, and nothing after: the
    /// level is what reports it paused once the seek has buffered.
    #[test]
    fn a_level_sent_after_a_seek_reports_a_stopped_player_paused() {
        for level in [AVCommand::Volume(0.5), AVCommand::Panning(Some(0.5))] {
            let case = format!("{level:?}");
            let (sender, commands) = tokio::sync::mpsc::unbounded_channel();
            for command in [
                AVCommand::Pause,
                AVCommand::Seek(0.0),
                level,
                AVCommand::Dispose,
            ] {
                sender.send(command).unwrap();
            }
            let (_handle, handle) = tokio::sync::oneshot::channel();
            let (state, reported) = tokio::sync::watch::channel(VideoState::VsLoading);
            process_streams(
                Endless,
                &mut [&mut Refilled::default()],
                commands,
                AudioOutput::new(handle),
                state,
            )
            .unwrap();
            assert_eq!(*reported.borrow(), VideoState::VsPaused, "{case}");
        }
    }

    /// A source that ends reports it without waiting for another command.
    #[test]
    fn a_finished_source_reports_itself_paused() {
        let (player, commands) = tokio::sync::mpsc::unbounded_channel();
        player.send(AVCommand::Play).unwrap();
        let mut frames = LastFrames {
            buffered: false,
            to_send: 2,
            player: Some(player),
        };
        let (_handle, handle) = tokio::sync::oneshot::channel();
        let (state, reported) = tokio::sync::watch::channel(VideoState::VsLoading);
        process_streams(
            Packets(2),
            &mut [&mut frames],
            commands,
            AudioOutput::new(handle),
            state,
        )
        .unwrap();
        assert_eq!(frames.to_send, 0);
        assert_eq!(*reported.borrow(), VideoState::VsPaused);
    }

    /// A positioned player's volume and panning can change on every rendered frame, faster than a
    /// source's frames are due: if each waited for a decoded frame, the level would fall ever
    /// further behind and a pause would wait for all of them.
    #[test]
    fn level_changes_do_not_wait_for_decoded_frames() {
        let (sender, commands) = tokio::sync::mpsc::unbounded_channel();
        sender.send(AVCommand::Play).unwrap();
        for step in 0..100 {
            let level = step as f32 / 100.0;
            sender.send(AVCommand::Volume(level)).unwrap();
            sender.send(AVCommand::Panning(Some(level))).unwrap();
        }
        sender.send(AVCommand::Dispose).unwrap();

        let frames = Rc::new(Cell::new(0));
        let (_handle, handle) = tokio::sync::oneshot::channel();
        let (state, _) = tokio::sync::watch::channel(VideoState::VsLoading);
        process_streams(
            Idle,
            &mut [&mut Buffered(frames.clone())],
            commands,
            AudioOutput::new(handle),
            state,
        )
        .unwrap();
        // the one sent with the play command itself
        assert_eq!(frames.get(), 1);
    }
}
