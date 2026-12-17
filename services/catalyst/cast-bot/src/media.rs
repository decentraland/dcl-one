//! Embedded media only. The node uploads one clip in chunks. The decoder
//! receives an anonymous regular file as fd 0 so a MOV can seek to its
//! trailer. No URL, path, credentials or environment from the deck reach it.
use std::io::Seek;
use std::process::Stdio;

use anyhow::{Context, Result, ensure};
use livekit::options::{TrackPublishOptions, VideoCodec, VideoEncoding};
use livekit::prelude::*;
use livekit::webrtc::audio_frame::AudioFrame;
use livekit::webrtc::audio_source::native::NativeAudioSource;
use livekit::webrtc::audio_source::{AudioSourceOptions, RtcAudioSource};
use livekit::webrtc::prelude::{VideoFrame, VideoRotation};
use livekit::webrtc::video_source::native::NativeVideoSource;
use livekit::webrtc::video_source::{RtcVideoSource, VideoResolution};
use serde_json::json;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, Command};
use tokio::sync::watch;
use tokio::time::{Duration, Instant, timeout};

use super::{Out, Video, capture, now_us, to_i420};

const MAX_CLIP: u64 = 100 * 1024 * 1024;
const WIDTH: u32 = 640;
const HEIGHT: u32 = 360;
const MAX_RUNTIME: Duration = Duration::from_secs(2 * 60 * 60);
const STALL: Duration = Duration::from_secs(15);

#[derive(Clone)]
struct Tracks {
    video: NativeVideoSource,
    track: LocalVideoTrack,
    audio: NativeAudioSource,
}

impl Tracks {
    async fn publish(room: &Room) -> Result<Self> {
        let video = NativeVideoSource::new(
            VideoResolution {
                width: WIDTH,
                height: HEIGHT,
            },
            true,
        );
        let audio = NativeAudioSource::new(AudioSourceOptions::default(), 48_000, 1, 100);
        let local = room.local_participant();
        let track = LocalVideoTrack::create_video_track(
            "presentation-video",
            RtcVideoSource::Native(video.clone()),
        );
        let published = local
            .publish_track(
                LocalTrack::Video(track.clone()),
                TrackPublishOptions {
                    source: TrackSource::Screenshare,
                    video_codec: VideoCodec::VP8,
                    video_encoding: Some(VideoEncoding {
                        max_bitrate: 1_500_000,
                        max_framerate: 25.0,
                    }),
                    stream: "presentation-video".into(),
                    simulcast: false,
                    ..Default::default()
                },
            )
            .await?;
        let audio_track = LocalAudioTrack::create_audio_track(
            "presentation-audio",
            RtcAudioSource::Native(audio.clone()),
        );
        if let Err(error) = local
            .publish_track(
                LocalTrack::Audio(audio_track),
                TrackPublishOptions {
                    source: TrackSource::ScreenshareAudio,
                    stream: "presentation-video".into(),
                    ..Default::default()
                },
            )
            .await
        {
            let _ = local.unpublish_track(&published.sid()).await;
            return Err(error.into());
        }
        Ok(Self {
            video,
            audio,
            track,
        })
    }
}

fn input(name: &str, file: std::fs::File) -> Command {
    let path = std::env::var_os(if name == "ffmpeg" {
        "CAST_FFMPEG_BIN"
    } else {
        "CAST_FFPROBE_BIN"
    })
    .unwrap_or_else(|| name.into());
    let mut cmd = Command::new(path);
    cmd.kill_on_drop(true)
        .env_clear()
        .stdin(file)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .args([
            "-v",
            "quiet",
            "-max_alloc",
            "33554432",
            "-protocol_whitelist",
            "fd",
            "-format_whitelist",
            "mov,matroska,avi,asf,gif",
            "-probesize",
            "8388608",
            "-analyzeduration",
            "5000000",
        ]);
    cmd
}

async fn decoder(mut file: std::fs::File) -> Result<Child> {
    file.rewind()?;
    let check = input("ffprobe", file.try_clone()?)
        .args([
            "-select_streams",
            "a:0",
            "-show_entries",
            "stream=index",
            "-of",
            "csv=p=0",
            "-fd",
            "0",
            "-i",
            "fd:",
        ])
        .output()
        .await?;
    ensure!(check.status.success(), "unsupported media");
    file.rewind()?;
    let mut cmd = input("ffmpeg", file);
    let fit = format!(
        "fps=25,scale={WIDTH}:{HEIGHT}:force_original_aspect_ratio=decrease,pad={WIDTH}:{HEIGHT}:(ow-iw)/2:(oh-ih)/2"
    );
    cmd.args([
        "-nostdin",
        "-threads",
        "1",
        "-filter_threads",
        "1",
        "-max_pixels",
        "16777216",
        "-fd",
        "0",
        "-i",
        "fd:",
        "-map",
        "0:v:0",
        "-vf",
        &fit,
        "-threads",
        "1",
        "-pix_fmt",
        "rgba",
        "-f",
        "rawvideo",
        "pipe:1",
    ]);
    // No log messages at quiet level. The second pipe carries only raw PCM.
    if !check.stdout.is_empty() {
        cmd.stderr(Stdio::piped()).args([
            "-map", "0:a:0", "-ac", "1", "-ar", "48000", "-f", "s16le", "pipe:2",
        ]);
    }
    Ok(cmd.spawn()?)
}

async fn packet(reader: &mut (impl AsyncRead + Unpin), bytes: &mut [u8]) -> Result<bool> {
    if reader.read(&mut bytes[..1]).await? == 0 {
        return Ok(false);
    }
    reader.read_exact(&mut bytes[1..]).await?;
    Ok(true)
}

/// The two streams need not have equal durations. One idle pipe does not
/// mean the decoder stalled while the other still produces frames.
async fn watchdog(
    mut paused: watch::Receiver<bool>,
    progress: &tokio::sync::Notify,
    stall: Duration,
) -> Result<()> {
    loop {
        let running = !*paused.borrow_and_update();
        tokio::select! {
            biased;
            change=paused.changed()=>change?,
            _=progress.notified()=>{},
            _=tokio::time::sleep(stall), if running=>anyhow::bail!("media decoder stalled"),
        }
    }
}

/// Backpressure on both pipes stops ffmpeg during a pause. Re-anchor on
/// resume rather than emitting a burst of overdue frames.
async fn pace(paused: &mut watch::Receiver<bool>, due: &mut Instant, step: Duration) -> Result<()> {
    if *paused.borrow() {
        paused.wait_for(|v| !*v).await?;
        *due = Instant::now();
    }
    tokio::time::sleep_until(*due).await;
    *due = (*due + step).max(Instant::now());
    Ok(())
}

/// A watcher joining mid-clip can latch onto either screen share. Mute
/// the dedicated one and restore the first on EOF, failure, stop or abort.
struct Mirror {
    slides: Video,
    track: LocalVideoTrack,
}

impl Drop for Mirror {
    fn drop(&mut self) {
        self.slides
            .pictures
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clip = None;
        capture(&self.slides);
        self.track.mute();
    }
}

async fn stream(
    mut child: Child,
    slides: Video,
    tracks: Tracks,
    mut paused: watch::Receiver<bool>,
) -> Result<()> {
    let mirror = Mirror {
        slides,
        track: tracks.track,
    };
    mirror.track.unmute();
    let mut frames = child.stdout.take().context("missing video pipe")?;
    let audio = child.stderr.take();
    let mut audio_pause = paused.clone();
    let progress = tokio::sync::Notify::new();
    let watch = watchdog(paused.clone(), &progress, STALL);
    let video = async {
        let mut rgba = vec![0; (WIDTH * HEIGHT * 4) as usize];
        let mut due = Instant::now();
        let mut started = false;
        while packet(&mut frames, &mut rgba).await? {
            pace(&mut paused, &mut due, Duration::from_millis(40)).await?;
            let frame = VideoFrame {
                rotation: VideoRotation::VideoRotation0,
                timestamp_us: now_us(),
                frame_metadata: None,
                buffer: to_i420(&rgba, WIDTH, HEIGHT)?,
            };
            tracks.video.capture_frame(&frame);
            mirror
                .slides
                .pictures
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .clip = Some(frame);
            capture(&mirror.slides);
            progress.notify_one();
            started = true;
        }
        ensure!(started, "no video frames");
        Ok::<_, anyhow::Error>(())
    };
    let sound = async {
        if let Some(mut pcm) = audio {
            let mut chunk = [0; 960];
            let mut due = Instant::now();
            loop {
                match packet(&mut pcm, &mut chunk).await {
                    Ok(true) => {}
                    Ok(false) => break,
                    // The last partial 10 ms of PCM can be discarded.
                    Err(e)
                        if e.downcast_ref::<std::io::Error>()
                            .is_some_and(|e| e.kind() == std::io::ErrorKind::UnexpectedEof) =>
                    {
                        break;
                    }
                    Err(e) => return Err(e),
                }
                pace(&mut audio_pause, &mut due, Duration::from_millis(10)).await?;
                let samples: Vec<_> = chunk
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .copied()
                    .map(i16::from_le_bytes)
                    .collect();
                tracks
                    .audio
                    .capture_frame(&AudioFrame {
                        data: samples.into(),
                        sample_rate: 48_000,
                        num_channels: 1,
                        samples_per_channel: 480,
                    })
                    .await?;
                progress.notify_one();
            }
        }
        Ok(())
    };
    tokio::select! {
        result=async {tokio::try_join!(video,sound)}=>{result?;}
        stopped=watch=>return stopped,
    }
    ensure!(
        timeout(STALL, child.wait()).await??.success(),
        "media decode failed"
    );
    Ok(())
}

#[derive(Default)]
pub(super) struct Media {
    tracks: Option<Tracks>,
    upload: Option<(tokio::fs::File, u64)>,
    runner: Option<tokio::task::JoinHandle<()>>,
    paused: Option<watch::Sender<bool>>,
}

impl Media {
    pub async fn stop(&mut self) {
        if let Some(task) = self.runner.take() {
            task.abort();
            let _ = task.await;
        }
        self.paused = None;
        self.upload = None;
        if let Some(tracks) = &self.tracks {
            tracks.audio.clear_buffer();
        }
    }

    pub async fn begin(&mut self) -> Result<()> {
        self.stop().await;
        self.upload = Some((tokio::fs::File::from_std(tempfile::tempfile()?), 0));
        Ok(())
    }

    pub async fn append(&mut self, bytes: &[u8]) -> Result<()> {
        let (file, size) = self.upload.as_mut().context("no clip")?;
        *size = size.saturating_add(bytes.len() as u64);
        ensure!(*size <= MAX_CLIP, "clip too large");
        file.write_all(bytes).await?;
        Ok(())
    }

    pub async fn play(&mut self, room: &Room, slides: Video, out: Out, id: u64) -> Result<()> {
        let (mut file, size) = self.upload.take().context("no clip")?;
        ensure!((1..=MAX_CLIP).contains(&size), "invalid clip size");
        file.flush().await?;
        let file = file.into_std().await;
        let child = timeout(Duration::from_secs(4), decoder(file)).await??;
        let tracks = match &self.tracks {
            Some(tracks) => tracks.clone(),
            None => self.tracks.insert(Tracks::publish(room).await?).clone(),
        };
        let (tx, rx) = watch::channel(false);
        self.paused = Some(tx);
        self.runner = Some(tokio::spawn(async move {
            let ok = matches!(
                timeout(MAX_RUNTIME, stream(child, slides, tracks, rx)).await,
                Ok(Ok(()))
            );
            out.send(json!({"type":"mediaEnded","id":id,"ok":ok})).await;
        }));
        Ok(())
    }

    pub fn pause(&self, paused: bool) -> Result<()> {
        self.paused
            .as_ref()
            .context("no clip playing")?
            .send(paused)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn pause_suspends_the_shared_decoder_watchdog() {
        let (tx, rx) = watch::channel(true);
        let progress = tokio::sync::Notify::new();
        let stall = Duration::from_millis(100);
        let watcher = watchdog(rx, &progress, stall);
        tokio::pin!(watcher);
        assert!(timeout(2 * stall, &mut watcher).await.is_err());
        tx.send(false).unwrap();
        // A frame from either track extends the deadline.
        for _ in 0..4 {
            assert!(timeout(stall / 2, &mut watcher).await.is_err());
            progress.notify_one();
        }
        assert!(timeout(3 * stall, &mut watcher).await.unwrap().is_err());
    }
}
