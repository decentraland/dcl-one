use std::time::Duration;

use bevy::{
    prelude::*,
    tasks::{IoTaskPool, Task, TaskPool},
};
use common::{structs::AudioDecoderError, util::TaskCompat};
use futures_lite::{Stream, StreamExt};
use livekit::{
    prelude::RemoteTrackPublication,
    track::{RemoteAudioTrack, RemoteVideoTrack},
    webrtc::{
        audio_stream::native::NativeAudioStream,
        native::yuv_helper,
        prelude::{AudioFrame, I420Buffer, RtcTrackState, VideoBuffer},
        video_stream::native::NativeVideoStream,
    },
};
use tokio::sync::{mpsc, oneshot};

const AUDIO_BRIDGE_CHANNEL_CAPACITY: usize = 480;
const TRACK_STATE_POLL_INTERVAL: Duration = Duration::from_millis(100);

/// Independent cancellation handle for an [`AudioTrackKiraBridge`] pump task.
///
/// Attached to the subscribed track entity so unsubscribing or despawning immediately cancels
/// the pump task and drops the channel sender, waking any decoder thread blocked inside
/// `blocking_recv()` even while the underlying RTC track remains live and silent.
#[derive(Component)]
pub struct AudioPumpCancel {
    cancel: Option<oneshot::Sender<()>>,
}

impl AudioPumpCancel {
    pub fn cancel(&mut self) {
        if let Some(cancel) = self.cancel.take() {
            let _ = cancel.send(());
        }
    }
}

impl Drop for AudioPumpCancel {
    fn drop(&mut self) {
        self.cancel();
    }
}

pub struct AudioTrackKiraBridge {
    sample_rate: u32,
    // Drop receiver before the task handle so `sender.closed()` / `sender.reserve()` wakes
    // immediately and `_pump_task` cancels non-blockingly.
    receiver: mpsc::Receiver<AudioFrame<'static>>,
    _pump_task: Task<()>,
}

impl AudioTrackKiraBridge {
    pub fn new(audio_track: RemoteAudioTrack, sample_rate: u32) -> (Self, AudioPumpCancel) {
        let sid = audio_track.sid().to_string();
        let rtc_track = audio_track.rtc_track();
        let rtc_stream = NativeAudioStream::new(rtc_track.clone(), sample_rate as i32, 1);
        Self::from_stream(
            rtc_stream,
            sample_rate,
            AUDIO_BRIDGE_CHANNEL_CAPACITY,
            TRACK_STATE_POLL_INTERVAL,
            move || rtc_track.state() != RtcTrackState::Live,
            sid,
        )
    }

    pub(crate) fn from_stream<S, F>(
        rtc_stream: S,
        sample_rate: u32,
        capacity: usize,
        state_poll_interval: Duration,
        is_ended: F,
        track_id: String,
    ) -> (Self, AudioPumpCancel)
    where
        S: Stream<Item = AudioFrame<'static>> + Unpin + Send + 'static,
        F: Fn() -> bool + Send + 'static,
    {
        let (sender, receiver) = mpsc::channel(capacity);
        let (cancel_tx, cancel_rx) = oneshot::channel();
        let pump_task = IoTaskPool::get_or_init(TaskPool::new).spawn_compat(forward_audio_stream(
            rtc_stream,
            sender,
            cancel_rx,
            state_poll_interval,
            is_ended,
            track_id,
        ));

        (
            Self {
                sample_rate,
                receiver,
                _pump_task: pump_task,
            },
            AudioPumpCancel {
                cancel: Some(cancel_tx),
            },
        )
    }
}

async fn forward_audio_stream<S, F>(
    mut rtc_stream: S,
    sender: mpsc::Sender<AudioFrame<'static>>,
    mut cancel: oneshot::Receiver<()>,
    state_poll_interval: Duration,
    is_ended: F,
    track_id: String,
) where
    S: Stream<Item = AudioFrame<'static>> + Unpin,
    F: Fn() -> bool,
{
    debug!("Audio bridge task started for track {track_id}.");
    if is_ended() {
        debug!("Audio track {track_id} already ended; exiting task.");
        return;
    }
    let mut state_check = tokio::time::interval(state_poll_interval);
    state_check.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // Consume the immediate initial tick so subsequent ticks run on `state_poll_interval`.
    state_check.tick().await;

    loop {
        let frame = loop {
            tokio::select! {
                biased;
                _ = &mut cancel => {
                    debug!("Audio bridge cancelled for track {track_id}; exiting task.");
                    return;
                }
                _ = sender.closed() => {
                    debug!("Audio bridge receiver closed for track {track_id}; exiting task.");
                    return;
                }
                _ = state_check.tick() => {
                    if is_ended() {
                        debug!("Audio track {track_id} ended; exiting task.");
                        return;
                    }
                }
                maybe_frame = rtc_stream.next() => {
                    let Some(frame) = maybe_frame else {
                        debug!("Audio track stream ended for track {track_id}; exiting task.");
                        return;
                    };
                    break frame;
                }
            }
        };

        // Reserve bounded channel capacity while remaining cancel-safe across state ticks,
        // receiver closure, and explicit cancellation.
        let permit = loop {
            tokio::select! {
                biased;
                _ = &mut cancel => {
                    debug!("Audio bridge cancelled while backpressured for track {track_id}; exiting task.");
                    return;
                }
                _ = state_check.tick() => {
                    if is_ended() {
                        debug!("Audio track {track_id} ended while backpressured; exiting task.");
                        return;
                    }
                }
                permit = sender.reserve() => {
                    let Ok(permit) = permit else {
                        debug!("Audio bridge receiver closed for track {track_id}; exiting task.");
                        return;
                    };
                    break permit;
                }
            }
        };
        permit.send(frame);
    }
}

impl kira::sound::streaming::Decoder for AudioTrackKiraBridge {
    type Error = AudioDecoderError;

    fn sample_rate(&self) -> u32 {
        self.sample_rate
    }

    fn num_frames(&self) -> usize {
        u32::MAX as usize
    }

    fn decode(&mut self) -> Result<Vec<kira::Frame>, Self::Error> {
        // kira polls decode() in a tight loop until it gets the frames it wants, so
        // returning an empty set would busy-spin the decode thread; block until the
        // next realtime frame arrives instead
        let Some(mut frame) = self.receiver.blocking_recv() else {
            return Err(AudioDecoderError::StreamClosed);
        };

        let mut frames = Vec::default();

        loop {
            if frame.sample_rate != self.sample_rate {
                warn!(
                    "sample rate changed?! was {}, now {}",
                    self.sample_rate, frame.sample_rate
                );
            }

            if frame.num_channels != 1 {
                warn!("frame has {} channels", frame.num_channels);
            }

            let samples = (frame.samples_per_channel as usize).min(frame.data.len());
            for i in 0..samples {
                let sample = frame.data[i] as f32 / i16::MAX as f32;
                frames.push(kira::Frame::new(sample, sample));
            }

            frame = match self.receiver.try_recv() {
                Ok(frame) => frame,
                _ => return Ok(frames),
            };
        }
    }

    fn seek(&mut self, seek: usize) -> Result<usize, Self::Error> {
        if seek == 0 {
            return Ok(0);
        }
        Err(AudioDecoderError::Other(format!(
            "Can't seek (requested {seek})"
        )))
    }
}

pub trait I420BufferExt {
    fn rgba_data(&self) -> Vec<u8>;
    fn rgba_data_into_slice(&self, dst: &mut [u8]);
}

impl I420BufferExt for I420Buffer {
    fn rgba_data(&self) -> Vec<u8> {
        let width = self.width();
        let height = self.height();
        let mut dst = vec![0; (width * height * 4) as usize];
        self.rgba_data_into_slice(&mut dst);
        dst
    }

    fn rgba_data_into_slice(&self, dst: &mut [u8]) {
        let width = self.width();
        let height = self.height();
        let stride = width * 4;

        let (stride_y, stride_u, stride_v) = self.strides();
        let (data_y, data_u, data_v) = self.data();

        yuv_helper::i420_to_abgr(
            data_y,
            stride_y,
            data_u,
            stride_u,
            data_v,
            stride_v,
            dst,
            stride,
            width as i32,
            height as i32,
        );
    }
}

pub async fn livekit_video_thread(
    video: RemoteVideoTrack,
    publication: RemoteTrackPublication,
    sender: mpsc::Sender<I420Buffer>,
) {
    let mut stream = NativeVideoStream::new(video.rtc_track());

    while let Some(frame) = stream.next().await {
        let buffer = frame.buffer.to_i420();
        if let Err(err) = sender.send(buffer).await {
            error!("Livekit video thread failed to send frame buffer due to '{err}'.");
            break;
        }
    }

    warn!("video track {:?} ended, exiting task", publication.sid());
}

#[cfg(test)]
mod tests {
    use super::*;
    use kira::sound::streaming::Decoder;
    use std::{
        borrow::Cow,
        pin::Pin,
        sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        },
        task::{Context, Poll},
        time::{Duration, Instant},
    };
    use tokio::sync::Notify;

    struct TestAudioStream {
        rx: mpsc::UnboundedReceiver<AudioFrame<'static>>,
        dropped: Arc<AtomicBool>,
        drop_notify: Arc<Notify>,
    }

    impl Stream for TestAudioStream {
        type Item = AudioFrame<'static>;

        fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
            self.rx.poll_recv(cx)
        }
    }

    impl Drop for TestAudioStream {
        fn drop(&mut self) {
            self.dropped.store(true, Ordering::SeqCst);
            self.drop_notify.notify_waiters();
        }
    }

    fn test_stream() -> (
        mpsc::UnboundedSender<AudioFrame<'static>>,
        TestAudioStream,
        Arc<AtomicBool>,
        Arc<Notify>,
    ) {
        let (tx, rx) = mpsc::unbounded_channel();
        let dropped = Arc::new(AtomicBool::new(false));
        let drop_notify = Arc::new(Notify::new());
        (
            tx,
            TestAudioStream {
                rx,
                dropped: dropped.clone(),
                drop_notify: drop_notify.clone(),
            },
            dropped,
            drop_notify,
        )
    }

    fn mono_frame(sample_rate: u32, sample: i16) -> AudioFrame<'static> {
        AudioFrame {
            data: Cow::Owned(vec![sample]),
            sample_rate,
            num_channels: 1,
            samples_per_channel: 1,
        }
    }

    struct PendingAudioStream {
        dropped: Arc<AtomicBool>,
        drop_notify: Arc<Notify>,
    }

    impl Stream for PendingAudioStream {
        type Item = AudioFrame<'static>;

        fn poll_next(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
            Poll::Pending
        }
    }

    impl Drop for PendingAudioStream {
        fn drop(&mut self) {
            self.dropped.store(true, Ordering::SeqCst);
            self.drop_notify.notify_waiters();
        }
    }

    fn pending_stream() -> (PendingAudioStream, Arc<AtomicBool>, Arc<Notify>) {
        let dropped = Arc::new(AtomicBool::new(false));
        let drop_notify = Arc::new(Notify::new());
        (
            PendingAudioStream {
                dropped: dropped.clone(),
                drop_notify: drop_notify.clone(),
            },
            dropped,
            drop_notify,
        )
    }

    #[test]
    fn forwards_audio_frames_immediately_without_polling_delay() {
        let (tx, stream, dropped, _) = test_stream();
        let (mut bridge, _cancel) = AudioTrackKiraBridge::from_stream(
            stream,
            48_000,
            16,
            TRACK_STATE_POLL_INTERVAL,
            || false,
            "track-lat".into(),
        );

        // Wake a decoder blocked in `blocking_recv()` from another thread and measure forwarding latency.
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let decode_handle = std::thread::spawn(move || {
            started_tx.send(()).unwrap();
            let first = bridge.decode().unwrap();
            let first_at = Instant::now();
            let second = bridge.decode().unwrap();
            let second_at = Instant::now();
            (bridge, first, first_at, second, second_at)
        });

        started_rx.recv().unwrap();
        std::thread::sleep(Duration::from_millis(5));

        let send1_at = Instant::now();
        tx.send(mono_frame(48_000, 16_384)).unwrap();
        std::thread::sleep(Duration::from_millis(15));
        let send2_at = Instant::now();
        tx.send(mono_frame(48_000, -16_384)).unwrap();

        let (bridge, first, first_at, second, second_at) = decode_handle.join().unwrap();
        assert_eq!(first.len(), 1);
        assert!((first[0].left - 16_384.0 / i16::MAX as f32).abs() < 1e-5);
        assert_eq!(second.len(), 1);
        assert!((second[0].left - (-16_384.0 / i16::MAX as f32)).abs() < 1e-5);

        assert!(
            first_at.saturating_duration_since(send1_at) < Duration::from_millis(50),
            "first frame forwarding latency was too high: {:?}",
            first_at.saturating_duration_since(send1_at)
        );
        assert!(
            second_at.saturating_duration_since(send2_at) < Duration::from_millis(50),
            "second frame forwarding latency was too high: {:?}",
            second_at.saturating_duration_since(send2_at)
        );

        drop(bridge);
        let deadline = Instant::now() + Duration::from_secs(2);
        while !dropped.load(Ordering::SeqCst) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(1));
        }
        assert!(dropped.load(Ordering::SeqCst));
        drop(tx);
    }

    #[test]
    fn full_channel_applies_backpressure_and_resumes_without_dropping_frames() {
        let (tx, stream, dropped, _) = test_stream();
        let (mut bridge, _cancel) = AudioTrackKiraBridge::from_stream(
            stream,
            48_000,
            2,
            Duration::from_millis(10),
            || false,
            "track-full".into(),
        );

        // Send 5 frames into a 2-frame bounded channel before reading anything.
        let expected_samples = [1000_i16, 2000, 3000, 4000, 5000];
        for sample in expected_samples {
            tx.send(mono_frame(48_000, sample)).unwrap();
        }

        // Wait until the bounded channel fills to capacity and allow at least one state tick
        // while backpressured to confirm `sender.reserve()` preserves the waiting frame.
        let deadline = Instant::now() + Duration::from_secs(2);
        while bridge.receiver.len() < 2 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(1));
        }
        std::thread::sleep(Duration::from_millis(25));
        assert_eq!(bridge.receiver.len(), 2);
        assert!(
            !dropped.load(Ordering::SeqCst),
            "full channel must not kill the stream"
        );

        // Drain all 5 frames; backpressured frames must resume and arrive intact in order.
        let mut decoded = Vec::new();
        while decoded.len() < expected_samples.len() {
            decoded.extend(bridge.decode().unwrap());
        }
        assert_eq!(decoded.len(), expected_samples.len());
        for (frame, sample) in decoded.iter().zip(expected_samples) {
            let expected = sample as f32 / i16::MAX as f32;
            assert!(
                (frame.left - expected).abs() < 1e-5,
                "expected {expected}, got {}",
                frame.left
            );
        }

        // Subsequent frames after recovery continue forwarding promptly.
        tx.send(mono_frame(48_000, 12_345)).unwrap();
        let next = bridge.decode().unwrap();
        assert_eq!(next.len(), 1);
        assert!((next[0].left - 12_345.0 / i16::MAX as f32).abs() < 1e-5);
        drop(tx);
    }

    #[test]
    fn dropping_bridge_cancels_blocked_send_on_full_channel() {
        let (tx, stream, dropped, _) = test_stream();
        let (bridge, _cancel) = AudioTrackKiraBridge::from_stream(
            stream,
            48_000,
            1,
            TRACK_STATE_POLL_INTERVAL,
            || false,
            "track-full-drop".into(),
        );

        // Fill capacity (1) and enqueue a second frame so the pump blocks waiting for capacity.
        tx.send(mono_frame(48_000, 100)).unwrap();
        tx.send(mono_frame(48_000, 200)).unwrap();
        let deadline = Instant::now() + Duration::from_secs(2);
        while bridge.receiver.is_empty() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(1));
        }
        std::thread::sleep(Duration::from_millis(5));

        drop(bridge);

        let deadline = Instant::now() + Duration::from_secs(2);
        while !dropped.load(Ordering::SeqCst) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(1));
        }
        assert!(
            dropped.load(Ordering::SeqCst),
            "pump task leaked while blocked on full channel after bridge drop"
        );
        drop(tx);
    }

    #[test]
    fn dropping_bridge_releases_pump_task_even_on_permanently_pending_source() {
        let (stream, dropped, _) = pending_stream();
        let (bridge, _cancel) = AudioTrackKiraBridge::from_stream(
            stream,
            48_000,
            4,
            TRACK_STATE_POLL_INTERVAL,
            || false,
            "track-drop".into(),
        );

        drop(bridge);

        let deadline = Instant::now() + Duration::from_secs(2);
        while !dropped.load(Ordering::SeqCst) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(1));
        }
        assert!(
            dropped.load(Ordering::SeqCst),
            "pump task leaked after bridge was dropped on a permanently pending source"
        );
    }

    #[test]
    fn ended_track_predicate_unblocks_decoder_on_permanently_pending_source() {
        let ended = Arc::new(AtomicBool::new(false));
        let (stream, dropped, _) = pending_stream();
        let ended_flag = ended.clone();
        let (mut bridge, _cancel) = AudioTrackKiraBridge::from_stream(
            stream,
            48_000,
            4,
            Duration::from_millis(10),
            move || ended_flag.load(Ordering::SeqCst),
            "track-ended-pending".into(),
        );

        // Block the decoder in `blocking_recv()` while the source never yields or closes.
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let decode_handle = std::thread::spawn(move || {
            started_tx.send(()).unwrap();
            bridge.decode()
        });
        started_rx.recv().unwrap();
        std::thread::sleep(Duration::from_millis(10));

        // Transitioning track state to ended must exit the pump, drop the sender, and wake
        // the blocked decoder with `StreamClosed`.
        ended.store(true, Ordering::SeqCst);

        let result = decode_handle.join().unwrap();
        assert!(matches!(result, Err(AudioDecoderError::StreamClosed)));
        let deadline = Instant::now() + Duration::from_secs(2);
        while !dropped.load(Ordering::SeqCst) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(1));
        }
        assert!(dropped.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn explicit_cancellation_exits_forward_task_on_pending_source_and_full_queue() {
        // Case 1: permanently pending source, receiver still open.
        let (stream, dropped, drop_notify) = pending_stream();
        let (sender, mut receiver) = mpsc::channel(2);
        let (cancel_tx, cancel_rx) = oneshot::channel();
        let task = tokio::spawn(forward_audio_stream(
            stream,
            sender,
            cancel_rx,
            TRACK_STATE_POLL_INTERVAL,
            || false,
            "track-cancel-pending".into(),
        ));

        tokio::task::yield_now().await;
        drop(cancel_tx);

        tokio::time::timeout(Duration::from_secs(2), async {
            task.await.unwrap();
            if !dropped.load(Ordering::SeqCst) {
                drop_notify.notified().await;
            }
        })
        .await
        .expect("forward task did not exit after cancellation on pending source");
        assert!(dropped.load(Ordering::SeqCst));
        assert!(receiver.recv().await.is_none());

        // Case 2: blocked waiting for capacity on a full queue, receiver still open.
        let (tx, stream, dropped, drop_notify) = test_stream();
        let (sender, mut receiver) = mpsc::channel(1);
        let (cancel_tx, cancel_rx) = oneshot::channel();
        let task = tokio::spawn(forward_audio_stream(
            stream,
            sender,
            cancel_rx,
            TRACK_STATE_POLL_INTERVAL,
            || false,
            "track-cancel-full".into(),
        ));

        tx.send(mono_frame(48_000, 10)).unwrap();
        tx.send(mono_frame(48_000, 20)).unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while receiver.is_empty() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("channel did not fill");
        tokio::task::yield_now().await;
        drop(cancel_tx);

        tokio::time::timeout(Duration::from_secs(2), async {
            task.await.unwrap();
            if !dropped.load(Ordering::SeqCst) {
                drop_notify.notified().await;
            }
        })
        .await
        .expect("forward task did not exit after cancellation on full queue");
        assert!(dropped.load(Ordering::SeqCst));
        assert!(receiver.recv().await.is_some());
        assert!(receiver.recv().await.is_none());
        drop(tx);
    }

    #[tokio::test]
    async fn closing_receiver_exits_forward_task_without_waiting_for_next_frame() {
        let (stream, dropped, drop_notify) = pending_stream();
        let (sender, mut receiver) = mpsc::channel(4);
        let (_cancel_tx, cancel_rx) = oneshot::channel();
        let task = tokio::spawn(forward_audio_stream(
            stream,
            sender,
            cancel_rx,
            TRACK_STATE_POLL_INTERVAL,
            || false,
            "track-close".into(),
        ));

        tokio::task::yield_now().await;
        receiver.close();

        tokio::time::timeout(Duration::from_secs(2), async {
            task.await.unwrap();
            if !dropped.load(Ordering::SeqCst) {
                drop_notify.notified().await;
            }
        })
        .await
        .expect("forward task did not exit after receiver closed");
        assert!(dropped.load(Ordering::SeqCst));
    }

    #[test]
    fn ending_track_stream_wakes_decoder_with_stream_closed() {
        let (tx, stream, dropped, _) = test_stream();
        let (mut bridge, _cancel) = AudioTrackKiraBridge::from_stream(
            stream,
            48_000,
            4,
            TRACK_STATE_POLL_INTERVAL,
            || false,
            "track-end".into(),
        );

        let decode_handle = std::thread::spawn(move || bridge.decode());
        std::thread::sleep(Duration::from_millis(10));
        drop(tx);

        let result = decode_handle.join().unwrap();
        assert!(matches!(result, Err(AudioDecoderError::StreamClosed)));
        let deadline = Instant::now() + Duration::from_secs(2);
        while !dropped.load(Ordering::SeqCst) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(1));
        }
        assert!(dropped.load(Ordering::SeqCst));
    }

    #[test]
    fn pump_cancel_handle_unblocks_decoder_on_permanently_live_silent_source() {
        let (stream, dropped, _) = pending_stream();
        let (mut bridge, mut cancel) = AudioTrackKiraBridge::from_stream(
            stream,
            48_000,
            4,
            TRACK_STATE_POLL_INTERVAL,
            || false,
            "track-cancel-handle".into(),
        );

        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let decode_handle = std::thread::spawn(move || {
            started_tx.send(()).unwrap();
            let result = bridge.decode();
            let _ = done_tx.send(result);
        });
        started_rx.recv().unwrap();
        std::thread::sleep(Duration::from_millis(10));

        // Cancel independently of `bridge` while the RTC track stays live and silent.
        cancel.cancel();

        let result = done_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("decoder remained blocked in blocking_recv after pump cancellation");
        assert!(matches!(result, Err(AudioDecoderError::StreamClosed)));
        decode_handle.join().unwrap();

        let deadline = Instant::now() + Duration::from_secs(2);
        while !dropped.load(Ordering::SeqCst) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(1));
        }
        assert!(dropped.load(Ordering::SeqCst));
    }
}
