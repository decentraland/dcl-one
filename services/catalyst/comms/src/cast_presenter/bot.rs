//! The LiveKit side of a presentation: a `cast-bot` process per session
//! (`services/catalyst/cast-bot`), which owns the session's only LiveKit
//! connection and publishes the slide track. The node never links
//! libwebrtc. The process speaks JSON lines, the way upstream drives its
//! `cast-sidecar` (`docs/architecture.md`, "Sidecar IPC"): commands on stdin,
//! events on stdout, logs on stderr.
//!
//! - `{"type":"init","url","token"}` is the first line, so the token is never
//!   on argv or in the environment. The bot connects and answers
//!   `{"type":"ready","roomSid","roomMetadata","participantCount"}`, or
//!   `{"type":"error","code","message"}` and exits: `connect-failed` when
//!   LiveKit refused the token, `connect-unavailable` when it could not be
//!   reached or did not answer.
//! - Later commands carry an `id` and get one `{"type":"ack","id"}` or
//!   `{"type":"error","id","code","message"}`: `publishVideo {width,height}`
//!   (a SCREENSHARE track named `presentation`, VP8, 6 Mbps, 30 fps, no
//!   simulcast, as upstream's rtc-node publisher), `frame {width,height,rgba}`
//!   (base64 RGBA; the bot repeats the last frame every 500 ms),
//!   `publishData {data}` (base64 bytes, reliable), `updateMetadata
//!   {metadata}` and `shutdown`. A command without an answer in 10 s fails.
//! - `mediaBegin`, `mediaChunk {data}` (base64), `mediaPlay` start a clip.
//!   `mediaPause`, `mediaResume`, `mediaStop` control that clip. `mediaEnded`
//!   carries the play command id and success flag so stale events can be ignored.
//! - Events: `dataReceived {identity, payload}` (base64 packet; only from
//!   the room metadata's presenters and carrying `presentation:`, so scene
//!   traffic never crosses), `roomMetadata {metadata}`, `participantCount
//!   {count}` (the audience: remote participants but presentation bots and
//!   the RTMP ingress) and `disconnected {reason}`, after which the bot exits.
//!
//! One reader takes the bot's stdout and never waits on the session: replies
//! complete their commands at once, the room's metadata and participant
//! count are kept as the latest value ([`RoomState`]), and data packets queue
//! up to [`DATA_QUEUE`]; a packet that finds the queue full is dropped and
//! counted. The session sees the bot gone when the queue closes.

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{Mutex, mpsc, oneshot, watch};

use super::render::Frame;

const COMMAND_TIMEOUT: Duration = Duration::from_secs(10);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(25);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);
const EXIT_WAIT: Duration = Duration::from_secs(3);
/// Data packets queued for a session; more are dropped.
pub const DATA_QUEUE: usize = 256;

/// A data packet and its sender's identity (original case).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoomData {
    pub identity: String,
    pub payload: Vec<u8>,
}

/// The room as the bot last reported it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RoomState {
    pub sid: String,
    pub metadata: String,
    /// The room's audience: no presentation bot, no RTMP ingress.
    pub participants: usize,
    pub media_ended: Option<(u64, bool)>,
    /// Record transitions at the producer. A watch receiver may miss a brief
    /// visit between two empty-room notifications.
    pub empty_since: Option<tokio::time::Instant>,
}

impl RoomState {
    pub(super) fn set_participants(&mut self, count: usize) {
        self.participants = count;
        if count == 0 {
            self.empty_since
                .get_or_insert_with(tokio::time::Instant::now);
        } else {
            self.empty_since = None;
        }
    }
}

/// A failed connect: the bot refused the token, or it did not start or answer.
#[derive(Debug, Clone, thiserror::Error, PartialEq, Eq)]
pub enum ConnectError {
    /// LiveKit refused the connection (the bot's `connect-failed`).
    #[error("LiveKit connect failed: {0}")]
    Refused(String),
    /// The bot did not start, exited or did not answer in time.
    #[error("cast-bot unavailable: {0}")]
    Unavailable(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClipControl {
    Pause,
    Resume,
    Stop,
}

/// A connected bot.
#[async_trait::async_trait]
pub trait BotLink: Send + Sync {
    async fn publish_video(&self, width: u32, height: u32) -> anyhow::Result<()>;
    async fn push_frame(&self, frame: &Frame) -> anyhow::Result<()>;
    async fn publish_data(&self, packet: Vec<u8>) -> anyhow::Result<()>;
    async fn update_metadata(&self, metadata: String) -> anyhow::Result<()>;
    async fn play_clip(&self, bytes: bytes::Bytes) -> anyhow::Result<u64>;
    async fn control_clip(&self, action: ClipControl) -> anyhow::Result<()>;
    /// Disconnects and releases the bot; never fails.
    async fn shutdown(&self);
}

/// A connected bot, the room's data packets (closed when the bot is gone)
/// and the room's state (as of connect, then each change).
pub struct Connected {
    pub link: Arc<dyn BotLink>,
    pub data: mpsc::Receiver<RoomData>,
    pub room: watch::Receiver<RoomState>,
}

/// The gatekeeper's side of the presenter: the room service calls for a bot
/// that ended without leaving (it holds the LiveKit key), whether a bot's
/// Cast credential is still the room's active one, and whether anybody
/// watches it through the Cast link.
#[async_trait::async_trait]
pub trait Rooms: Send + Sync {
    fn room_service(&self) -> crate::shared::livekit::RoomServiceClient<'_>;
    /// Whether the bot `identity` of `room` holds the room's active Cast
    /// credential: a bot of a revoked or rotated one does not.
    async fn holds_credential(&self, room: &str, identity: &str) -> anyhow::Result<bool>;
    async fn is_presenter(&self, room: &str, sid: &str, identity: &str) -> anyhow::Result<bool>;
    /// Whether somebody watches the bot `identity` through its Cast link: those viewers
    /// are in a room of their own, so the bot does not count them.
    async fn has_link_viewers(&self, identity: &str) -> anyhow::Result<bool>;
}

#[async_trait::async_trait]
impl Rooms for crate::gatekeeper::CommsState {
    fn room_service(&self) -> crate::shared::livekit::RoomServiceClient<'_> {
        Self::room_service(self)
    }
    async fn is_presenter(&self, room: &str, sid: &str, identity: &str) -> anyhow::Result<bool> {
        Ok(crate::gatekeeper::room_metadata::is_presenter(&self.pool, room, sid, identity).await?)
    }
    async fn holds_credential(&self, room: &str, identity: &str) -> anyhow::Result<bool> {
        Ok(
            crate::gatekeeper::streaming::publisher_credential_current(&self.pool, room, identity)
                .await?,
        )
    }
    async fn has_link_viewers(&self, identity: &str) -> anyhow::Result<bool> {
        Ok(crate::gatekeeper::streaming::has_link_viewers(self, identity).await?)
    }
}

/// Starts bots.
#[async_trait::async_trait]
pub trait BotLauncher: Send + Sync {
    async fn connect(&self, url: &str, token: &str) -> Result<Connected, ConnectError>;
}

/// Starts `cast-bot` processes from a binary path.
pub struct ProcessLauncher {
    pub binary: PathBuf,
}

type Pending = Arc<parking_lot::Mutex<HashMap<u64, oneshot::Sender<Result<(), String>>>>>;

/// Reclaim the acknowledgement slot even when a session drops its upload.
struct PendingAck<'a>(&'a Pending, u64);

impl Drop for PendingAck<'_> {
    fn drop(&mut self) {
        self.0.lock().remove(&self.1);
    }
}

struct ProcessLink {
    stdin: Arc<Mutex<Option<ChildStdin>>>,
    child: Mutex<Option<Child>>,
    pending: Pending,
    next_id: AtomicU64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Line {
    #[serde(rename = "type")]
    kind: String,
    id: Option<u64>,
    code: Option<String>,
    message: Option<String>,
    identity: Option<String>,
    payload: Option<String>,
    metadata: Option<String>,
    room_metadata: Option<String>,
    room_sid: Option<String>,
    participant_count: Option<usize>,
    count: Option<usize>,
    reason: Option<String>,
    ok: Option<bool>,
}

/// Reserve the pipe in command order, then let the writer own this one
/// complete line. A stalled upload future cannot hold the mutex while the
/// session awaits get-state or mediaStop. Cancelling the caller never starts
/// another chunk and never leaves an incomplete line in front of the stop.
async fn write_line<W>(stdin: &Arc<Mutex<Option<W>>>, line: Vec<u8>) -> anyhow::Result<()>
where
    W: tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let deadline = tokio::time::Instant::now() + COMMAND_TIMEOUT;
    let mut guard = tokio::time::timeout_at(deadline, stdin.clone().lock_owned()).await?;
    crate::shared::task::spawn_with(async move {
        let pipe = guard
            .as_mut()
            .ok_or_else(|| anyhow::anyhow!("bot stdin closed"))?;
        let write = async {
            pipe.write_all(&line).await?;
            pipe.flush().await
        };
        let written = tokio::time::timeout_at(deadline, write).await;
        if !matches!(written, Ok(Ok(()))) {
            // Never prefix another command with a partial line after failure.
            guard.take();
        }
        written??;
        Ok(())
    })
    .await?
}

fn json_line(value: &Value) -> anyhow::Result<Vec<u8>> {
    let mut line = serde_json::to_vec(value)?;
    line.push(b'\n');
    Ok(line)
}

/// A `frame` command line: ~11 MB for 1920x1080, built off the runtime.
fn frame_line(id: u64, frame: &Frame) -> Vec<u8> {
    let rgba = frame.rgba.as_slice();
    let mut line = format!(
        r#"{{"type":"frame","id":{id},"width":{},"height":{},"rgba":""#,
        frame.width, frame.height
    )
    .into_bytes();
    // Base64 needs no JSON escaping; encoded in place, with no second copy.
    let start = line.len();
    line.resize(start + rgba.len().div_ceil(3) * 4, 0);
    let written = BASE64
        .encode_slice(rgba, &mut line[start..])
        .expect("sized for the encoding");
    line.truncate(start + written);
    line.extend_from_slice(b"\"}\n");
    line
}

impl ProcessLink {
    fn next_id(&self) -> u64 {
        self.next_id.fetch_add(1, Ordering::Relaxed)
    }

    /// Writes command `id`'s line and waits for its answer.
    async fn request(&self, id: u64, line: Vec<u8>) -> anyhow::Result<()> {
        let (tx, rx) = oneshot::channel();
        self.pending.lock().insert(id, tx);
        let _ack = PendingAck(&self.pending, id);
        write_line(&self.stdin, line).await?;
        match tokio::time::timeout(COMMAND_TIMEOUT, rx).await {
            Ok(Ok(Ok(()))) => Ok(()),
            Ok(Ok(Err(why))) => Err(anyhow::anyhow!(why)),
            Ok(Err(_)) => Err(anyhow::anyhow!("bot exited")),
            Err(_) => Err(anyhow::anyhow!("bot did not answer in time")),
        }
    }

    async fn command(&self, mut command: Value) -> anyhow::Result<()> {
        let id = self.next_id();
        command["id"] = json!(id);
        self.request(id, json_line(&command)?).await
    }
}

#[async_trait::async_trait]
impl BotLink for ProcessLink {
    async fn publish_video(&self, width: u32, height: u32) -> anyhow::Result<()> {
        self.command(json!({"type": "publishVideo", "width": width, "height": height}))
            .await
    }

    async fn push_frame(&self, frame: &Frame) -> anyhow::Result<()> {
        let id = self.next_id();
        let frame = frame.clone();
        let line = tokio::task::spawn_blocking(move || frame_line(id, &frame)).await?;
        self.request(id, line).await
    }

    async fn publish_data(&self, packet: Vec<u8>) -> anyhow::Result<()> {
        self.command(json!({"type": "publishData", "data": BASE64.encode(packet)}))
            .await
    }

    async fn update_metadata(&self, metadata: String) -> anyhow::Result<()> {
        self.command(json!({"type": "updateMetadata", "metadata": metadata}))
            .await
    }

    async fn play_clip(&self, bytes: bytes::Bytes) -> anyhow::Result<u64> {
        // Bound the entire upload, in addition to each pipe write and ack.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
        self.command(json!({"type":"mediaBegin"})).await?;
        for chunk in bytes.chunks(256 * 1024) {
            anyhow::ensure!(
                tokio::time::Instant::now() < deadline,
                "media upload timed out"
            );
            self.command(json!({"type":"mediaChunk", "data":BASE64.encode(chunk)}))
                .await?;
        }
        let id = self.next_id();
        self.request(id, json_line(&json!({"type":"mediaPlay","id":id}))?)
            .await?;
        Ok(id)
    }
    async fn control_clip(&self, action: ClipControl) -> anyhow::Result<()> {
        let kind = match action {
            ClipControl::Pause => "mediaPause",
            ClipControl::Resume => "mediaResume",
            ClipControl::Stop => "mediaStop",
        };
        self.command(json!({"type":kind})).await
    }

    async fn shutdown(&self) {
        let _ =
            tokio::time::timeout(SHUTDOWN_TIMEOUT, self.command(json!({"type": "shutdown"}))).await;
        self.stdin.lock().await.take();
        if let Some(mut child) = self.child.lock().await.take()
            && tokio::time::timeout(EXIT_WAIT, child.wait()).await.is_err()
        {
            let _ = child.kill().await;
        }
    }
}

/// Reads the bot's stdout until it closes; never waits on the session.
fn spawn_reader(
    stdout: tokio::process::ChildStdout,
    pending: Pending,
    ready_tx: oneshot::Sender<Result<(), ConnectError>>,
    data_tx: mpsc::Sender<RoomData>,
    room_tx: watch::Sender<RoomState>,
) {
    crate::shared::task::spawn(async move {
        let mut ready_tx = Some(ready_tx);
        let mut dropped: u64 = 0;
        // A frame line is ~11 MB, but the bot only sends small lines.
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(text)) = lines.next_line().await {
            let Ok(line) = serde_json::from_str::<Line>(&text) else {
                tracing::warn!(target: "cast_bot", "unreadable bot line");
                continue;
            };
            match (line.kind.as_str(), line.id) {
                ("ready", _) => {
                    let Some(sid) = line
                        .room_sid
                        .filter(|sid| !sid.is_empty() && sid.len() <= 128)
                    else {
                        if let Some(tx) = ready_tx.take() {
                            let _ = tx.send(Err(ConnectError::Unavailable(
                                "bot omitted room SID".to_owned(),
                            )));
                        }
                        break;
                    };
                    let mut room = RoomState {
                        sid,
                        metadata: line.room_metadata.unwrap_or_default(),
                        ..Default::default()
                    };
                    room.set_participants(line.participant_count.unwrap_or(0));
                    room_tx.send_replace(room);
                    if let Some(tx) = ready_tx.take() {
                        let _ = tx.send(Ok(()));
                    }
                }
                ("mediaEnded", Some(id)) => {
                    room_tx.send_modify(|room| {
                        room.media_ended = Some((id, line.ok.unwrap_or(false)))
                    });
                }
                ("ack", Some(id)) => {
                    if let Some(tx) = pending.lock().remove(&id) {
                        let _ = tx.send(Ok(()));
                    }
                }
                ("error", Some(id)) => {
                    if let Some(tx) = pending.lock().remove(&id) {
                        let _ = tx.send(Err(line.message.unwrap_or_default()));
                    }
                }
                ("error", None) => {
                    let why = line.message.unwrap_or_default();
                    match ready_tx.take() {
                        Some(tx) if line.code.as_deref() == Some("connect-failed") => {
                            let _ = tx.send(Err(ConnectError::Refused(why)));
                        }
                        Some(tx) => {
                            let _ = tx.send(Err(ConnectError::Unavailable(why)));
                        }
                        None => tracing::warn!(target: "cast_bot", "bot failed: {why}"),
                    }
                }
                ("dataReceived", _) => {
                    let Some(payload) = line.payload.and_then(|p| BASE64.decode(p).ok()) else {
                        continue;
                    };
                    let data = RoomData {
                        identity: line.identity.unwrap_or_else(|| "unknown".into()),
                        payload,
                    };
                    if let Err(mpsc::error::TrySendError::Full(_)) = data_tx.try_send(data) {
                        dropped += 1;
                        if dropped.is_power_of_two() {
                            tracing::warn!(target: "cast_bot", dropped, "session busy, data packets dropped");
                        }
                    }
                }
                ("roomMetadata", _) => {
                    let metadata = line.metadata.unwrap_or_default();
                    room_tx.send_modify(|room| room.metadata = metadata);
                }
                ("participantCount", _) => {
                    let count = line.count.unwrap_or(0);
                    room_tx.send_modify(|room| room.set_participants(count));
                }
                ("disconnected", _) => {
                    let reason = line.reason.unwrap_or_default();
                    tracing::warn!(target: "cast_bot", %reason, "bot disconnected from LiveKit");
                }
                _ => {}
            }
        }
        if let Some(tx) = ready_tx.take() {
            let _ = tx.send(Err(ConnectError::Unavailable(
                "bot exited before connecting".into(),
            )));
        }
        // Fail what is still waiting; dropping the senders tells the session.
        pending.lock().clear();
    });
}

#[async_trait::async_trait]
impl BotLauncher for ProcessLauncher {
    async fn connect(&self, url: &str, token: &str) -> Result<Connected, ConnectError> {
        let mut child = Command::new(&self.binary)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| ConnectError::Unavailable(format!("cannot start the bot: {e}")))?;
        let stdin = Arc::new(Mutex::new(child.stdin.take()));
        let stdout = child.stdout.take().expect("piped stdout");
        if let Some(stderr) = child.stderr.take() {
            crate::shared::task::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    tracing::debug!(target: "cast_bot", "{line}");
                }
            });
        }
        let pending: Pending = Default::default();
        let (data_tx, data) = mpsc::channel(DATA_QUEUE);
        let (room_tx, room) = watch::channel(RoomState::default());
        let (ready_tx, ready_rx) = oneshot::channel();
        spawn_reader(stdout, pending.clone(), ready_tx, data_tx, room_tx);
        let link = ProcessLink {
            stdin,
            child: Mutex::new(Some(child)),
            pending,
            next_id: AtomicU64::new(1),
        };
        let ready = async {
            let init = json_line(&json!({"type": "init", "url": url, "token": token}))
                .map_err(|e| ConnectError::Unavailable(e.to_string()))?;
            write_line(&link.stdin, init)
                .await
                .map_err(|e| ConnectError::Unavailable(e.to_string()))?;
            match tokio::time::timeout(CONNECT_TIMEOUT, ready_rx).await {
                Ok(Ok(result)) => result,
                Ok(Err(_)) => Err(ConnectError::Unavailable(
                    "bot exited before connecting".into(),
                )),
                Err(_) => Err(ConnectError::Unavailable(
                    "LiveKit connect timed out".into(),
                )),
            }
        }
        .await;
        match ready {
            Ok(()) => Ok(Connected {
                link: Arc::new(link),
                data,
                room,
            }),
            Err(why) => {
                link.shutdown().await;
                Err(why)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn an_unpolled_upload_cannot_block_the_following_stop() {
        use tokio::io::AsyncReadExt;

        let (pipe, mut reader) = tokio::io::duplex(1);
        let stdin = Arc::new(Mutex::new(Some(pipe)));
        let mut upload = Box::pin(write_line(&stdin, b"chunk\n".to_vec()));
        assert!(futures::poll!(&mut upload).is_pending());
        // The session is handling another command and cannot poll the upload.
        let mut output = [0; 11];
        let (stop, received) = tokio::time::timeout(Duration::from_secs(2), async {
            tokio::join!(
                write_line(&stdin, b"stop\n".to_vec()),
                reader.read_exact(&mut output)
            )
        })
        .await
        .expect("writer failed to make progress");
        stop.unwrap();
        received.unwrap();
        drop(upload);
        assert_eq!(&output, b"chunk\nstop\n");
    }

    #[test]
    fn a_frame_line_is_the_json_command() {
        let frame = Frame {
            rgba: Arc::new(vec![1, 2, 3, 4, 5, 6, 7, 8]),
            width: 2,
            height: 1,
        };
        let line = frame_line(7, &frame);
        assert_eq!(line.last(), Some(&b'\n'));
        let value: Value = serde_json::from_slice(&line).unwrap();
        assert_eq!(
            value,
            json!({"type": "frame", "id": 7, "width": 2, "height": 1,
                   "rgba": BASE64.encode([1, 2, 3, 4, 5, 6, 7, 8])})
        );
    }
}
