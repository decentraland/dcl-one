use std::{
    collections::VecDeque,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use bevy::prelude::*;
use common::{structs::AudioDecoderError, util::ReportErr};
use ffmpeg_next::{
    Packet, decoder, ffi::AVSampleFormat, format::context::Input, media::Type, util::frame,
};
use kira::sound::streaming::StreamingSoundData;
use thiserror::Error;
use tokio::sync::mpsc::error::TryRecvError;

use crate::ffmpeg::stream_processor::FfmpegContext;

trait SampleFormatHelper {
    fn is_planar(&self) -> bool;
    fn bytes(&self) -> usize;
    fn to_f32(&self, data: &[u8]) -> f32;
}

impl SampleFormatHelper for AVSampleFormat {
    fn is_planar(&self) -> bool {
        match self {
            AVSampleFormat::AV_SAMPLE_FMT_NONE
            | AVSampleFormat::AV_SAMPLE_FMT_U8
            | AVSampleFormat::AV_SAMPLE_FMT_S16
            | AVSampleFormat::AV_SAMPLE_FMT_S32
            | AVSampleFormat::AV_SAMPLE_FMT_FLT
            | AVSampleFormat::AV_SAMPLE_FMT_DBL
            | AVSampleFormat::AV_SAMPLE_FMT_NB => false,
            AVSampleFormat::AV_SAMPLE_FMT_U8P
            | AVSampleFormat::AV_SAMPLE_FMT_S16P
            | AVSampleFormat::AV_SAMPLE_FMT_S32P
            | AVSampleFormat::AV_SAMPLE_FMT_FLTP
            | AVSampleFormat::AV_SAMPLE_FMT_DBLP
            | AVSampleFormat::AV_SAMPLE_FMT_S64
            | AVSampleFormat::AV_SAMPLE_FMT_S64P => true,
        }
    }

    fn bytes(&self) -> usize {
        match self {
            AVSampleFormat::AV_SAMPLE_FMT_NONE => panic!(),
            AVSampleFormat::AV_SAMPLE_FMT_U8 => 1,
            AVSampleFormat::AV_SAMPLE_FMT_S16 => 2,
            AVSampleFormat::AV_SAMPLE_FMT_S32 => 4,
            AVSampleFormat::AV_SAMPLE_FMT_FLT => 4,
            AVSampleFormat::AV_SAMPLE_FMT_DBL => 8,
            AVSampleFormat::AV_SAMPLE_FMT_U8P => 1,
            AVSampleFormat::AV_SAMPLE_FMT_S16P => 2,
            AVSampleFormat::AV_SAMPLE_FMT_S32P => 4,
            AVSampleFormat::AV_SAMPLE_FMT_FLTP => 4,
            AVSampleFormat::AV_SAMPLE_FMT_DBLP => 8,
            AVSampleFormat::AV_SAMPLE_FMT_S64 => 8,
            AVSampleFormat::AV_SAMPLE_FMT_S64P => 8,
            AVSampleFormat::AV_SAMPLE_FMT_NB => panic!(),
        }
    }

    // TODO lots of optimization potential. branch per read?!
    fn to_f32(&self, data: &[u8]) -> f32 {
        assert!(data.len() == self.bytes());

        match self {
            AVSampleFormat::AV_SAMPLE_FMT_U8 | AVSampleFormat::AV_SAMPLE_FMT_U8P => {
                (data[0] as f32 / 255.0 - 0.5) * 2.0
            }
            AVSampleFormat::AV_SAMPLE_FMT_S16 | AVSampleFormat::AV_SAMPLE_FMT_S16P => {
                i16::from_ne_bytes(data.try_into().unwrap()) as f32 / i16::MAX as f32
            }
            AVSampleFormat::AV_SAMPLE_FMT_S32 | AVSampleFormat::AV_SAMPLE_FMT_S32P => {
                i32::from_ne_bytes(data.try_into().unwrap()) as f32 / i32::MAX as f32
            }
            AVSampleFormat::AV_SAMPLE_FMT_FLT | AVSampleFormat::AV_SAMPLE_FMT_FLTP => {
                f32::from_ne_bytes(data.try_into().unwrap())
            }
            AVSampleFormat::AV_SAMPLE_FMT_DBL | AVSampleFormat::AV_SAMPLE_FMT_DBLP => {
                f64::from_ne_bytes(data.try_into().unwrap()) as f32
            }
            AVSampleFormat::AV_SAMPLE_FMT_S64 | AVSampleFormat::AV_SAMPLE_FMT_S64P => {
                i64::from_ne_bytes(data.try_into().unwrap()) as f32 / i64::MAX as f32
            }
            AVSampleFormat::AV_SAMPLE_FMT_NONE | AVSampleFormat::AV_SAMPLE_FMT_NB => panic!(),
        }
    }
}

pub struct FfmpegKiraBridge {
    sample_rate: u32,
    num_frames: usize,
    frame_time: f64,
    frame_size: usize,
    format: AVSampleFormat,
    channels: usize,
    data: tokio::sync::mpsc::Receiver<ffmpeg_next::frame::Audio>,
    step: usize,
    /// Whether the sound is mixed to one channel, which its output pans.
    mono: Arc<AtomicBool>,
}

impl FfmpegKiraBridge {
    /// kira pans by fading the farther channel out: what only that channel holds would be lost.
    fn mixed(&self, mut frames: Vec<kira::Frame>) -> Vec<kira::Frame> {
        if self.mono.load(Ordering::Relaxed) {
            for frame in &mut frames {
                *frame = frame.as_mono();
            }
        }
        frames
    }
}

impl kira::sound::streaming::Decoder for FfmpegKiraBridge {
    type Error = AudioDecoderError;

    fn sample_rate(&self) -> u32 {
        self.sample_rate
    }

    fn num_frames(&self) -> usize {
        if self.num_frames == 0 {
            u32::MAX as usize
        } else {
            self.num_frames * self.frame_size
        }
    }

    fn decode(&mut self) -> Result<Vec<kira::Frame>, Self::Error> {
        self.step += 1;
        let mut frames = Vec::default();
        let bytes_per_sample = self.format.bytes();
        let is_planar = self.format.is_planar();
        loop {
            match self.data.try_recv() {
                Ok(frame) => {
                    if is_planar && self.channels > 1 {
                        let d0 = frame.data(0);
                        let d1 = frame.data(1);
                        frames.extend(
                            d0.chunks_exact(bytes_per_sample)
                                .take(self.frame_size)
                                .zip(d1.chunks_exact(bytes_per_sample))
                                .map(|(l, r)| kira::Frame {
                                    left: self.format.to_f32(l),
                                    right: self.format.to_f32(r),
                                }),
                        );
                    } else if self.channels == 1 {
                        frames.extend(
                            frame
                                .data(0)
                                .chunks_exact(bytes_per_sample)
                                .take(self.frame_size)
                                .map(|c| {
                                    let val = self.format.to_f32(c);
                                    kira::Frame {
                                        left: val,
                                        right: val,
                                    }
                                }),
                        );
                    } else {
                        frames.extend(
                            frame
                                .data(0)
                                .chunks_exact(bytes_per_sample * self.channels)
                                .take(self.frame_size)
                                .map(|c| kira::Frame {
                                    left: self.format.to_f32(&c[0..bytes_per_sample]),
                                    right: self
                                        .format
                                        .to_f32(&c[bytes_per_sample..bytes_per_sample * 2]),
                                }),
                        );
                    }
                }
                Err(TryRecvError::Empty) => {
                    // we must sleep here to stop the decoder thread from running constantly, else
                    // it will keep polling until it's frame buffer is full. as we are streaming
                    // our audio in realtime that will never happen.
                    // alternative: we could block until we have enough data to fill the buffer.
                    // that is unconfigurable and is 16k frames, so at 44100 would be ~1/3 second...
                    // maybe worth trying, but it just sleeps for 1ms anyway. we can do better by sleeping
                    // until a new frame arrives (typically 50ms+).
                    if frames.is_empty() {
                        trace!(
                            "[{:?} waiting for frames [step {}], sleep {}s",
                            std::thread::current().id(),
                            self.step,
                            self.frame_time.max(0.1)
                        );
                        std::thread::sleep(Duration::from_secs_f64(self.frame_time.max(0.1)));
                    } else {
                        trace!("Collected {} frames.", frames.len());
                        return Ok(self.mixed(frames));
                    }
                }
                Err(TryRecvError::Disconnected) => {
                    if frames.is_empty() {
                        return Err(AudioDecoderError::StreamClosed);
                    } else {
                        return Ok(self.mixed(frames));
                    }
                }
            }
        }
    }

    fn seek(&mut self, seek: usize) -> Result<usize, Self::Error> {
        if self.step == 0 && seek == 0 {
            return Ok(0);
        }
        Err(AudioDecoderError::Other(format!(
            "Can't seek (step {}, requested {seek})",
            self.step
        )))
    }
}

#[derive(Debug, Error)]
pub enum AudioError {
    #[error("No Stream")]
    NoStream,
    #[error("Failed: {0}")]
    Failed(ffmpeg_next::Error),
}

pub struct AudioContext {
    stream_index: usize,
    decoder: decoder::Audio,

    rate: f64,

    buffer: VecDeque<frame::audio::Audio>,
    sink: tokio::sync::mpsc::Sender<ffmpeg_next::frame::Audio>,

    current_frame: usize,
    start_frame: usize,
    dead: bool,
}

impl AudioContext {
    pub fn init(
        input_context: &Input,
        channel: tokio::sync::mpsc::Sender<StreamingSoundData<AudioDecoderError>>,
        mono: Arc<AtomicBool>,
    ) -> Result<Self, AudioError> {
        let input_stream = input_context
            .streams()
            .best(Type::Audio)
            .ok_or(AudioError::NoStream)?;

        let stream_index = input_stream.index();

        let context_decoder =
            ffmpeg_next::codec::context::Context::from_parameters(input_stream.parameters())
                .map_err(AudioError::Failed)?;

        let decoder = context_decoder
            .decoder()
            .audio()
            .map_err(AudioError::Failed)?;
        debug!(
            "decoder says: bitrate: {}, frame_rate: {:?}, channels: {}, frame_size: {}, channels: {}",
            decoder.bit_rate(),
            decoder.frame_rate(),
            decoder.channels(),
            decoder.frame_size(),
            decoder.channels()
        );

        // the decoder's own rate and format, which its frames arrive in
        let p_raw_sample_rate = decoder.rate();
        let format: AVSampleFormat = decoder.format().into();

        let frame_rate = p_raw_sample_rate as f64 / decoder.frame_size() as f64;
        let length = (input_stream.frames() as f64) / frame_rate;
        let length = if length.is_nan() { 1e6 } else { length };
        debug!(
            "frame_rate: {}, frames: {}, length: {}, format: {format:?}",
            frame_rate,
            input_stream.frames(),
            length
        );

        let (sx, rx) = tokio::sync::mpsc::channel(10);

        let kira_decoder = FfmpegKiraBridge {
            sample_rate: p_raw_sample_rate,
            num_frames: input_stream.frames() as usize,
            frame_size: decoder.frame_size() as usize,
            frame_time: frame_rate.recip(),
            format,
            channels: decoder.channels() as usize,
            data: rx,
            step: 0,
            mono,
        };

        let sound_data = kira::sound::streaming::StreamingSoundData::from_decoder(kira_decoder);

        channel.blocking_send(sound_data).report();

        Ok(AudioContext {
            stream_index,
            decoder,
            buffer: VecDeque::default(),
            sink: sx,
            current_frame: 0,
            start_frame: 0,
            rate: frame_rate,
            dead: false,
        })
    }
}

impl FfmpegContext for AudioContext {
    fn is_live(&self) -> bool {
        !self.sink.is_closed()
    }

    fn stream_index(&self) -> Option<usize> {
        Some(self.stream_index)
    }

    fn receive_packet(&mut self, packet: Packet) -> Result<(), anyhow::Error> {
        self.decoder.send_packet(&packet).unwrap();
        let mut decoded = frame::Audio::empty();
        if let Ok(()) = self
            .decoder
            .receive_frame(&mut decoded)
            .inspect_err(|err| error!("{err}"))
        {
            self.buffer.push_back(decoded);
        }
        Ok(())
    }

    fn buffered_time(&self) -> f64 {
        self.buffer.len() as f64 / self.rate
    }

    fn send_frame(&mut self) {
        if !self.dead {
            trace!(
                "send audio frame {:?} [{} in buffer]",
                self.current_frame,
                self.buffer.len()
            );
            if let Err(e) = self.sink.blocking_send(self.buffer.pop_front().unwrap()) {
                error!("failed to send audio frame: {e}");
                self.dead = true;
            }
        } else {
            self.buffer.pop_front();
        }
        self.current_frame += 1;
    }

    fn set_start_frame(&mut self) {
        self.start_frame = self.current_frame;
    }

    fn reset_start_frame(&mut self) {}

    fn seconds_till_next_frame(&self) -> f64 {
        (self.current_frame - self.start_frame + 1) as f64 / self.rate
    }

    fn clear(&mut self) {
        self.buffer.clear();
        self.current_frame = 0;
        self.start_frame = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ffmpeg::stream_processor::AudioOutput;
    use ffmpeg_next::{ChannelLayout, format::Sample, format::sample::Type as SampleType};
    use kira::{
        Frame,
        manager::{
            AudioManager, AudioManagerSettings,
            backend::mock::{MockBackend, MockBackendSettings},
        },
    };
    use std::time::Instant;

    const RATE: u32 = 48_000;
    const FRAME_SIZE: usize = 480;

    /// A stereo frame, planar or interleaved, with one level on each channel.
    fn stereo_frame(layout: SampleType, left: f32, right: f32) -> frame::Audio {
        let mut frame = frame::Audio::new(Sample::F32(layout), FRAME_SIZE, ChannelLayout::STEREO);
        let mut write = |plane: usize, levels: &[f32]| {
            let bytes: Vec<u8> = levels
                .iter()
                .flat_map(|level| level.to_ne_bytes())
                .collect();
            for sample in frame.data_mut(plane).chunks_exact_mut(bytes.len()) {
                sample.copy_from_slice(&bytes);
            }
        };
        match layout {
            SampleType::Planar => {
                write(0, &[left]);
                write(1, &[right]);
            }
            SampleType::Packed => write(0, &[left, right]),
        }
        frame
    }

    /// What only one channel holds is heard with the player on either side, and a player that is
    /// not spatial, or no longer, keeps its two channels.
    #[test]
    fn a_panned_stereo_sound_loses_neither_channel() {
        let side = std::f32::consts::SQRT_2;
        for layout in [SampleType::Planar, SampleType::Packed] {
            for (left, right) in [(0.8, 0.0), (0.0, 0.8), (0.6, 0.2)] {
                let mut manager = AudioManager::<MockBackend>::new(AudioManagerSettings {
                    backend_settings: MockBackendSettings { sample_rate: RATE },
                    ..Default::default()
                })
                .unwrap();
                let (sender, handle) = tokio::sync::oneshot::channel();
                let mut output = AudioOutput::new(handle);
                let (frames, data) = tokio::sync::mpsc::channel(4);
                let sound = manager
                    .play(StreamingSoundData::from_decoder(FfmpegKiraBridge {
                        sample_rate: RATE,
                        num_frames: 0,
                        frame_time: 0.0,
                        frame_size: FRAME_SIZE,
                        format: Sample::F32(layout).into(),
                        channels: 2,
                        data,
                        step: 0,
                        mono: output.mono(),
                    }))
                    .unwrap();
                assert!(sender.send(sound).is_ok());
                output.poll();

                let mono = (left + right) / 2.0;
                for (panning, expected) in [
                    (None, Frame::new(left, right)),
                    (Some(1.0), Frame::new(0.0, mono * side)),
                    (Some(0.0), Frame::new(mono * side, 0.0)),
                    (Some(0.5), Frame::new(mono, mono)),
                    (None, Frame::new(left, right)),
                ] {
                    output.set_panning(panning);
                    let deadline = Instant::now() + Duration::from_secs(5);
                    loop {
                        // full: kira has yet to decode the ones before
                        let _ = frames.try_send(stereo_frame(layout, left, right));
                        manager.backend_mut().on_start_processing();
                        let heard = (0..FRAME_SIZE)
                            .map(|_| manager.backend_mut().process())
                            .last()
                            .unwrap();
                        if (heard.left - expected.left).abs() < 1e-3
                            && (heard.right - expected.right).abs() < 1e-3
                        {
                            break;
                        }
                        assert!(
                            Instant::now() < deadline,
                            "{layout:?} ({left}, {right}) panned {panning:?}: heard {heard:?}, \
                             expected {expected:?}"
                        );
                        std::thread::sleep(Duration::from_millis(1));
                    }
                }
            }
        }
    }
}
