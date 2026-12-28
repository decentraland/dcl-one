//! Presentation sessions in memory
//! (`src/logic/presentation-manager/component.ts`): create (connect first,
//! then render and publish), the data-channel commands, the state broadcast,
//! stop, and the idle deadline (a session with no audience for
//! 5 minutes stops; other bots and the RTMP ingress are no audience).
//! The presentation manager checks every minute. Here the deadline runs
//! from the empty-room event, so a brief visit resets the full grace period.
//! Viewers of the Cast link are an audience too: they are in a room of their
//! own, which is read once a minute while the scene room is empty.
//!
//! The bot token is checked here before anything else: signed by this
//! node's LiveKit key, unexpired, a `presentation-bot:` identity in the room
//! its grant names, allowed to publish a screen share
//! ([`LiveKitTarget::check_bot_token`]). Any other token, a player's scene
//! token included, is refused before a slot is taken or a bot started.
//!
//! Every bot this node runs holds a slot of `MAX_CONCURRENT_PRESENTATIONS`:
//! a session, a creation in progress, or the JSON path's credential check
//! and download. A room runs one presentation (upstream keeps both): a new
//! bot token of the room's active Cast credential takes the slot of the
//! room's session, which stops at once. Until its bot has shut down, that
//! session still counts against the limit as retiring: the new bot connects
//! while the replaced one shuts down, so a handover runs one bot beyond the
//! limit, and repeated shares are refused (429) until the replaced bots are
//! gone. A token of a revoked or rotated credential replaces nothing: on a
//! full node it is refused (429), otherwise its creation fails (401) when the
//! room has a presentation as it is admitted. The new bot publishes its track
//! only once every session of the room that left before has announced its
//! stop (`stopping`), whichever request replaced or stopped it. Two creations of one
//! room in flight together both run; the one admitted last stops the other,
//! after checking its credential again. A session sends nothing once its stop
//! has begun ([`Session::ended`]), so a session replaced while it is created
//! never names itself after its successor. LiveKit gives a second bot of a token the
//! place of the first, so a token that holds a slot answers 409 until its
//! presentation stops, and stops nothing.
//! A creation runs in its own task, so a client that goes away mid-request
//! leaves either a running session or nothing. Multipart uploads being read
//! hold an upload permit, as many as there are slots.
//!
//! A bot that ends without leaving (its process killed) says nothing, and
//! LiveKit keeps its participant and last slide for about 20 s: the node
//! sends `presentation:stopped` in its place and removes the participant.
//!
//! Each render or extraction runs in a supervised child. A request waits
//! up to [`RENDER_WAIT`] for one of [`RENDER_PROCESSES`] slots. A full
//! pool rejects creation with 503 or leaves the current slide unchanged.
//! Dropping the request or reaching [`RENDER_TIMEOUT`] terminates the child.
//! Its permit is returned only after the supervisor reaps it.
//! A navigation worker lost before a valid reply ends the presentation,
//! so queued retries cannot keep hitting the same resource limit.
//!
//! Client composition, with a public URL only: each render also gives the
//! slide's PNG, the session keeps the last [`SLIDE_PICTURES`], and the state
//! names the current one. A state names a slide only when its picture is
//! kept; without one it has no composition field.

mod duration;

use futures::future::{BoxFuture, pending};
use parking_lot::Mutex;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc, watch};

use super::bot::{BotLauncher, BotLink, ClipControl, ConnectError, RoomData, RoomState};
use super::render::{Frame, Picture};
use super::wire::{
    self, Command, Composition, DEFAULT_OVERLAY, FileType, Navigate, Overlay, PresentationInfo,
    PresentationState, Slide, SlideVideo, VideoState,
};
use super::worker::{self, Reply, Request};

pub const IDLE_TIMEOUT: Duration = Duration::from_secs(5 * 60);
/// How often a presentation whose scene room is empty looks for Cast link viewers.
pub(super) const LINK_CHECK: Duration = Duration::from_secs(60);
const OVERLAY_BROADCAST_INTERVAL: Duration = Duration::from_millis(250);
/// Time allowed for one worker, including input, output and exit.
pub const RENDER_TIMEOUT: Duration = Duration::from_secs(30);
/// How long a request waits for one of the [`RENDER_PROCESSES`].
pub const RENDER_WAIT: Duration = Duration::from_secs(10);
/// Concurrent local rendering processes per presenter.
pub const RENDER_PROCESSES: usize = 4;
/// The slide pictures a session keeps (upstream's `SLIDE_IMAGE_CACHE_SIZE`).
pub const SLIDE_PICTURES: usize = 8;
/// `MAX_CONCURRENT_PRESENTATIONS` when unset.
pub const DEFAULT_MAX_CONCURRENT: usize = 10;
/// The identity prefix of the gatekeeper's presentation-bot tokens
/// (`presentation-bot:<room>:<access id>:<uuid>`).
pub const BOT_IDENTITY_PREFIX: &str = "presentation-bot:";
/// The track source the bot publishes, as LiveKit names it in a grant.
const SCREEN_SHARE_SOURCE: &str = "screen_share";

/// Why a presentation was not created.
#[derive(Debug, thiserror::Error)]
pub enum CreateError {
    /// 429.
    #[error("Maximum concurrent presentations reached ({0})")]
    MaxConcurrent(usize),
    /// 409: the token's bot holds a slot already.
    #[error("This token already has a presentation")]
    TokenInUse,
    /// 422: a slide failed to render.
    #[error("{0}")]
    SlideRender(String),
    /// The container was recognized but it is not a readable presentation.
    #[error("Invalid or unsupported PPTX. Export an unencrypted .pptx and try again.")]
    InvalidPptx,
    /// 500: the LiveKit connect failed (upstream does not tell a refused
    /// token from any other failure on this path), the PDF did not load,
    /// or publishing failed.
    #[error("{0}")]
    Internal(String),
    /// 401: the token is not a presentation-bot token of this node's
    /// LiveKit, or (the JSON path's credential check) LiveKit refused it.
    #[error("{0}")]
    InvalidCredentials(String),
    /// 503, the credential check only: the bot did not start or LiveKit did
    /// not answer.
    #[error("{0}")]
    Unavailable(String),
    /// 503: no render slot came free within [`RENDER_WAIT`].
    #[error("No render slot available")]
    Busy,
}

/// The node's own LiveKit: the only server a presentation joins, and the
/// key its bot tokens must be signed with.
#[derive(Clone, PartialEq, Eq)]
pub struct LiveKitTarget {
    /// The client-facing signaling URL (`LIVEKIT_WS_URL`, else `LIVEKIT_HOST`),
    /// the one the gatekeeper's presentation-bot token answer names: a
    /// request's `livekitUrl` must be it.
    pub client_url: String,
    /// The URL the bot dials: the node's own route to LiveKit (`LIVEKIT_API_HOST`,
    /// else `LIVEKIT_HOST`), never the request's.
    pub connect_url: String,
    /// The key the gatekeeper mints bot tokens with.
    pub api_key: String,
    pub api_secret: String,
}

impl std::fmt::Debug for LiveKitTarget {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LiveKitTarget")
            .field("client_url", &self.client_url)
            .field("connect_url", &self.connect_url)
            .field("api_key", &self.api_key)
            .field("api_secret", &"<set>")
            .finish()
    }
}

/// Where a bot token puts its bot: the room and the participant identity.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Seat {
    pub room: String,
    pub identity: String,
}

impl LiveKitTarget {
    /// From the gatekeeper's LiveKit; `None` without one.
    pub fn from_livekit(livekit: &crate::shared::livekit::LiveKit) -> Option<Self> {
        if livekit.client_url.is_empty() {
            return None;
        }
        let connect_url = if livekit.api_url.is_empty() {
            livekit.client_url.clone()
        } else {
            crate::shared::livekit::client_ws_url(&livekit.api_url)
        };
        Some(Self {
            client_url: livekit.client_url.clone(),
            connect_url,
            api_key: livekit.api_key.clone(),
            api_secret: livekit.api_secret.clone(),
        })
    }

    /// The seat of `token` when it is a presentation-bot token of this
    /// LiveKit at `now` (unix seconds), or why it is not: signed with its key
    /// and valid then (as LiveKit checks it), a `presentation-bot:<room>:`
    /// identity whose room is the one its grant joins, and allowed to
    /// publish a screen share.
    pub fn check_bot_token(&self, token: &str, now: u64) -> Result<Seat, &'static str> {
        let claims = crate::shared::livekit::verify_access_token(
            &self.api_key,
            &self.api_secret,
            token,
            now,
        )
        .ok_or("not a valid token of this node's LiveKit")?;
        let video = claims
            .get("video")
            .and_then(serde_json::Value::as_object)
            .ok_or("no video grant")?;
        let room = video
            .get("room")
            .and_then(serde_json::Value::as_str)
            .filter(|room| !room.is_empty())
            .ok_or("no room in the grant")?;
        let identity = claims
            .get("sub")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default();
        let in_room = identity
            .strip_prefix(BOT_IDENTITY_PREFIX)
            .and_then(|rest| rest.strip_prefix(room))
            .is_some_and(|rest| rest.starts_with(':'));
        if !in_room {
            return Err("not a presentation-bot identity of the granted room");
        }
        let flag = |name: &str| video.get(name).and_then(serde_json::Value::as_bool);
        if flag("roomJoin") != Some(true) {
            return Err("the grant does not join the room");
        }
        // LiveKit reads an absent `canPublish` as allowed, and an absent or
        // empty `canPublishSources` as every source.
        let sources = video
            .get("canPublishSources")
            .and_then(serde_json::Value::as_array);
        let screen_share = sources.is_none_or(|sources| {
            sources.is_empty()
                || sources
                    .iter()
                    .any(|source| source.as_str() == Some(SCREEN_SHARE_SOURCE))
        });
        if flag("canPublish") == Some(false) || !screen_share {
            return Err("the grant cannot publish a screen share");
        }
        Ok(Seat {
            room: room.to_string(),
            identity: identity.to_string(),
        })
    }

    /// Whether `livekit_url` names this node's LiveKit (trailing `/` aside).
    pub fn is_own(&self, livekit_url: &str) -> bool {
        let canonical = |raw: &str| {
            url::Url::parse(raw)
                .ok()
                .map(|u| u.as_str().trim_end_matches('/').to_string())
        };
        canonical(livekit_url).is_some_and(|url| Some(url) == canonical(&self.client_url))
    }
}

/// An embedded track is identified by the play command it acknowledges.
/// Only the matching completion may reset this state.
#[derive(Default, Clone)]
struct Playback {
    state: VideoState,
    index: Option<usize>,
    clip: Option<u64>,
    client: Option<wire::ClientVideo>,
    elapsed_ms: i64,
    anchor_ms: i64,
    error: Option<wire::VideoError>,
}

struct SessionState {
    current_slide: usize,
    slide_videos: Vec<SlideVideo>,
    overlay: Overlay,
    last_frame: Frame,
    /// The scene id of the last presenter command; packets the bot sends carry it.
    scene_id: String,
    /// The last slides shown as pictures, the current one last; empty with
    /// client composition off.
    pictures: VecDeque<Picture>,
    /// Whose camera clients draw: the request's `presenterIdentity`, then
    /// the last presenter to claim it.
    presenter_identity: Option<String>,
}

struct Session {
    id: String,
    file_name: String,
    file_type: FileType,
    slide_count: usize,
    /// Where clients fetch slide pictures; `None` is client composition off.
    public_url: Option<String>,
    doc: bytes::Bytes,
    renders: Arc<RenderPool>,
    bot: Arc<dyn BotLink>,
    /// Where the bot is.
    seat: Seat,
    room_sid: String,
    authority: Option<Arc<dyn super::bot::Rooms>>,
    state: tokio::sync::Mutex<SessionState>,
    playback: Mutex<Playback>,
    /// The room's metadata and participant count, as the bot reports them.
    room: watch::Receiver<RoomState>,
    /// An initially empty room gets the full grace period once ready.
    started: tokio::time::Instant,
    /// Set by the stop before it announces `presentation:stopped`; a state
    /// is published under this lock only while it is unset, so none follows
    /// the stop.
    ended: tokio::sync::Mutex<bool>,
    /// `true` once its `presentation:stopped` went out (or its bot was evicted).
    announced: watch::Sender<bool>,
}

/// The sessions of this node.
pub struct Presenter {
    pub(super) durations: duration::Durations,
    launcher: Arc<dyn BotLauncher>,
    livekit: LiveKitTarget,
    /// `CAST_PRESENTER_PUBLIC_URL`: this router as clients reach it.
    public_url: Option<String>,
    /// `None` is unlimited (`MAX_CONCURRENT_PRESENTATIONS=0`).
    max_concurrent: Option<usize>,
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    /// Slots held by creations and credential checks.
    in_flight: AtomicUsize,
    /// Slots held by replaced sessions whose bots are still shutting down.
    retiring: AtomicUsize,
    /// By room, the sessions out of the map whose `presentation:stopped` has
    /// not gone out yet: a new presentation of the room publishes its track
    /// and its state only after them.
    stopping: Mutex<HashMap<String, Vec<watch::Receiver<bool>>>>,
    /// The bot identities that hold a slot: a session, a creation or a
    /// credential check.
    seats: Mutex<HashSet<String>>,
    /// The gatekeeper's room service, set by `serve`: it evicts a bot that
    /// ended without leaving.
    room_service: OnceLock<Arc<dyn super::bot::Rooms>>,
    /// Multipart uploads being read; `None` when unlimited.
    uploads: Option<Arc<Semaphore>>,
    renders: Arc<RenderPool>,
}

/// A bot's slot of the concurrency limit, released on drop unless a session
/// took it.
pub struct Slot {
    presenter: Arc<Presenter>,
    held: bool,
    seat: Seat,
}

impl Slot {
    /// The session takes the slot: in the map and out of `in_flight` at once.
    /// The room's other sessions, admitted while it was created, leave the
    /// map with it as retiring; the caller stops them.
    fn admit(mut self, session: Arc<Session>) -> Vec<Arc<Session>> {
        let presenter = self.presenter.clone();
        let mut sessions = presenter.sessions.lock();
        let replaced = presenter.take_room(&mut sessions, &self.seat.room);
        sessions.insert(session.id.clone(), session);
        presenter.in_flight.fetch_sub(1, Ordering::SeqCst);
        self.held = false;
        replaced
    }
}

/// A replaced session's retiring slot, released on drop: after its bot shut
/// down, or when its stop is cancelled.
struct Retiring(Arc<Presenter>);

impl Drop for Retiring {
    fn drop(&mut self) {
        self.0.retiring.fetch_sub(1, Ordering::SeqCst);
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        if self.held {
            self.presenter.in_flight.fetch_sub(1, Ordering::SeqCst);
            release_seat(&self.presenter.seats, &self.seat.identity);
        }
    }
}

/// Frees a stopped session's token when dropped: after its bot shut down.
struct SeatRelease<'a> {
    seats: &'a Mutex<HashSet<String>>,
    identity: &'a str,
}

impl Drop for SeatRelease<'_> {
    fn drop(&mut self) {
        release_seat(self.seats, self.identity);
    }
}

fn release_seat(seats: &Mutex<HashSet<String>>, identity: &str) {
    let mut seats = seats.lock();
    seats.remove(identity);
    tracing::info!(occupied_seats = seats.len(), "Cast presenter occupancy");
}

/// Why a render did not give a slide.
pub(super) enum RenderError {
    Failed(String),
    /// A started worker was lost, for example to the OS CPU limit.
    WorkerLost,
    /// The render held a slot for [`RENDER_TIMEOUT`] without a result.
    TimedOut,
    /// No slot came free within [`RENDER_WAIT`]; nothing ran.
    Busy,
}

impl RenderError {
    fn message(self, index: usize) -> String {
        match self {
            RenderError::Failed(message) => message,
            RenderError::WorkerLost => format!("Renderer lost while loading slide {index}"),
            RenderError::TimedOut => format!(
                "Failed to render slide {index}: no result in {}s",
                RENDER_TIMEOUT.as_secs()
            ),
            RenderError::Busy => "No render slot available".to_string(),
        }
    }
}

/// Every started renderer owns one slot through process exit.
struct RenderPool {
    slots: Arc<Semaphore>,
    #[cfg(test)]
    next_child: Mutex<Option<worker::TestChild>>,
}

impl RenderPool {
    async fn run(&self, file: &bytes::Bytes, request: Request) -> Result<Reply, RenderError> {
        let permit = tokio::time::timeout(RENDER_WAIT, self.slots.clone().acquire_owned())
            .await
            .map_err(|_| RenderError::Busy)?
            .expect("never closed");
        #[cfg(test)]
        {
            let child = self.next_child.lock().take();
            if let Some(child) = child {
                return worker::test_run(permit, RENDER_TIMEOUT, child, request, file.clone())
                    .await;
            }
        }
        worker::run(permit, RENDER_TIMEOUT, request, file.clone()).await
    }
}

impl Presenter {
    /// `max_concurrent` as configured: 0 is unlimited.
    pub fn new(
        launcher: Arc<dyn BotLauncher>,
        livekit: LiveKitTarget,
        max_concurrent: usize,
        public_url: Option<String>,
    ) -> Arc<Self> {
        let max_concurrent = (max_concurrent > 0).then_some(max_concurrent);
        tracing::info!(occupied_seats = 0, "Cast presenter occupancy");
        Arc::new(Self {
            durations: duration::Durations::default(),
            launcher,
            livekit,
            public_url,
            max_concurrent,
            sessions: Mutex::new(HashMap::new()),
            in_flight: AtomicUsize::new(0),
            retiring: AtomicUsize::new(0),
            stopping: Mutex::default(),
            seats: Mutex::default(),
            room_service: OnceLock::new(),
            uploads: max_concurrent.map(|max| Arc::new(Semaphore::new(max))),
            renders: Arc::new(RenderPool {
                slots: Arc::new(Semaphore::new(RENDER_PROCESSES)),
                #[cfg(test)]
                next_child: Mutex::default(),
            }),
        })
    }

    #[cfg(test)]
    pub(super) fn next_child(&self, child: worker::TestChild) {
        *self.renders.next_child.lock() = Some(child);
    }

    #[cfg(test)]
    pub(super) async fn with_locked_state(&self, id: &str, action: impl Future<Output = ()>) {
        let session = self.sessions.lock().get(id).cloned().expect("live session");
        let _guard = session.state.lock().await;
        action.await;
    }

    /// Every render slot, held until the permit drops.
    #[cfg(test)]
    pub(super) async fn hold_render_slots(&self) -> OwnedSemaphorePermit {
        self.renders
            .slots
            .clone()
            .acquire_many_owned(u32::try_from(RENDER_PROCESSES).unwrap())
            .await
            .expect("never closed")
    }

    pub fn livekit(&self) -> &LiveKitTarget {
        &self.livekit
    }

    pub fn set_room_service(&self, rooms: Arc<dyn super::bot::Rooms>) {
        let _ = self.room_service.set(rooms);
    }

    /// For a bot that ended without leaving: `last` goes to its room, then
    /// its participant is removed (no error when it left by itself).
    async fn evict(&self, seat: &Seat, last: Option<&[u8]>) {
        let Some(rooms) = self.room_service.get() else {
            return;
        };
        let rooms = rooms.room_service();
        if let Some(packet) = last
            && let Err(e) = rooms.send_data(&seat.room, packet).await
        {
            tracing::warn!(room = %seat.room, "stop broadcast by the node failed: {e}");
        }
        if let Err(e) = rooms.remove_participant(&seat.room, &seat.identity).await {
            tracing::warn!(room = %seat.room, "bot not removed from its room: {e}");
        }
    }

    pub fn active_sessions(&self) -> usize {
        self.sessions.lock().len()
    }

    /// Whether any bot holds a seat, one starting or shutting down included.
    pub fn occupied(&self) -> bool {
        !self.seats.lock().is_empty()
    }

    /// Whether every slot is taken now (a hint: [`Self::create`] decides).
    pub fn at_capacity(&self) -> bool {
        let sessions = self.sessions.lock();
        self.full(sessions.len())
    }

    /// The 429.
    pub fn capacity_error(&self) -> CreateError {
        CreateError::MaxConcurrent(self.max_concurrent.unwrap_or(0))
    }

    /// Whether `sessions`, the creations and the retiring sessions take every slot.
    fn full(&self, sessions: usize) -> bool {
        self.max_concurrent.is_some_and(|max| {
            sessions + self.in_flight.load(Ordering::SeqCst) + self.retiring.load(Ordering::SeqCst)
                >= max
        })
    }

    /// The sessions of `room`, out of the map and counted as retiring until
    /// [`Self::retire`] has stopped them.
    fn take_room(
        &self,
        sessions: &mut HashMap<String, Arc<Session>>,
        room: &str,
    ) -> Vec<Arc<Session>> {
        let ids: Vec<String> = sessions
            .values()
            .filter(|session| session.seat.room == room)
            .map(|session| session.id.clone())
            .collect();
        let taken: Vec<_> = ids.iter().filter_map(|id| sessions.remove(id)).collect();
        self.retiring.fetch_add(taken.len(), Ordering::SeqCst);
        for session in &taken {
            self.stopping_now(session);
        }
        taken
    }

    /// `session`, just out of the map, stops: later presentations of its room
    /// wait for its `presentation:stopped`. Called under the sessions lock.
    fn stopping_now(&self, session: &Session) {
        let mut stopping = self.stopping.lock();
        let room = stopping.entry(session.seat.room.clone()).or_default();
        room.push(session.announced.subscribe());
    }

    /// Waits until every session of `room` that has left the map so far has
    /// announced its stop, whichever request replaced or stopped it.
    async fn earlier_stops(&self, room: &str) {
        let pending = self.stopping.lock().get(room).cloned().unwrap_or_default();
        for mut stop in pending {
            // A stop whose task ended without announcing (cancelled) is done.
            let _ = stop.wait_for(|announced| *announced).await;
        }
    }

    /// Forgets the announced stops of `room`.
    fn prune_stops(&self, room: &str) {
        let mut stopping = self.stopping.lock();
        if let Some(pending) = stopping.get_mut(room) {
            pending.retain(|stop| !*stop.borrow() && stop.has_changed().is_ok());
            if pending.is_empty() {
                stopping.remove(room);
            }
        }
    }

    fn has_room_sessions(&self, room: &str) -> bool {
        let sessions = self.sessions.lock();
        sessions.values().any(|session| session.seat.room == room)
    }

    /// Whether the bot of `seat` holds its room's active Cast credential, as
    /// the gatekeeper says; no when it cannot say.
    async fn holds_credential(&self, seat: &Seat) -> bool {
        let Some(rooms) = self.room_service.get() else {
            return false;
        };
        match rooms.holds_credential(&seat.room, &seat.identity).await {
            Ok(holds) => holds,
            Err(e) => {
                tracing::warn!(room = %seat.room, "Cast credential not checked: {e}");
                false
            }
        }
    }

    /// Whether somebody watches the bot of `seat` through its Cast link; `None` when the
    /// gatekeeper cannot say.
    async fn has_link_viewers(&self, seat: &Seat) -> Option<bool> {
        let Some(rooms) = self.room_service.get() else {
            return Some(false);
        };
        rooms
            .has_link_viewers(&seat.identity)
            .await
            .inspect_err(
                |e| tracing::warn!(room = %seat.room, "Cast link viewers not checked: {e}"),
            )
            .ok()
    }

    /// A permit to read a multipart upload, or 429 when as many uploads as
    /// there are slots are being read. Unlimited when the slots are.
    pub fn upload_permit(&self) -> Result<Option<OwnedSemaphorePermit>, CreateError> {
        match &self.uploads {
            None => Ok(None),
            Some(uploads) => uploads
                .clone()
                .try_acquire_owned()
                .map(Some)
                .map_err(|_| self.capacity_error()),
        }
    }

    /// The seat of `token`; 401 unless it is a presentation-bot token of this
    /// node's LiveKit ([`LiveKitTarget::check_bot_token`]).
    pub fn verify_token(&self, token: &str) -> Result<Seat, CreateError> {
        let now =
            crate::shared::livekit::unix_now().map_err(|e| CreateError::Internal(e.to_string()))?;
        self.livekit
            .check_bot_token(token, now)
            .map_err(|why| CreateError::InvalidCredentials(why.to_string()))
    }

    /// The slot of the bot `token` names: 401 for a token that is no bot
    /// token, 429 when every slot is taken, 409 when that bot holds one.
    /// When the bot holds its room's active Cast credential, the room's
    /// running session gives up its slot: it stops, whether or not the new
    /// one starts. A bot of a revoked credential replaces nothing.
    pub async fn reserve(self: &Arc<Self>, token: &str) -> Result<Slot, CreateError> {
        let seat = self.verify_token(token)?;
        let replaces = self.has_room_sessions(&seat.room) && self.holds_credential(&seat).await;
        let replaced = {
            let mut sessions = self.sessions.lock();
            let in_room = sessions
                .values()
                .filter(|session| replaces && session.seat.room == seat.room)
                .count();
            if self.full(sessions.len() - in_room) {
                return Err(self.capacity_error());
            }
            {
                // Emit counts under the seat lock so concurrent changes stay ordered.
                let mut seats = self.seats.lock();
                if !seats.insert(seat.identity.clone()) {
                    return Err(CreateError::TokenInUse);
                }
                tracing::info!(occupied_seats = seats.len(), "Cast presenter occupancy");
            }
            self.in_flight.fetch_add(1, Ordering::SeqCst);
            if replaces {
                self.take_room(&mut sessions, &seat.room)
            } else {
                Vec::new()
            }
        };
        self.retire(replaced);
        Ok(Slot {
            presenter: self.clone(),
            held: true,
            seat,
        })
    }

    /// Stops sessions [`Self::take_room`] took, each in its own task: a new
    /// presentation of their room replaced them.
    fn retire(self: &Arc<Self>, replaced: Vec<Arc<Session>>) {
        for session in replaced {
            tracing::info!(presentation = %session.id, room = %session.seat.room, "replaced by a new presentation of its room");
            let retiring = Retiring(self.clone());
            crate::shared::task::spawn(async move {
                retiring.0.finish_stop(&session).await;
                drop(retiring);
            });
        }
    }

    /// The JSON path's pre-flight, under the caller's slot: the token
    /// checked here, then a connect and disconnect, so a token LiveKit
    /// refuses costs no download.
    pub async fn validate_credentials(&self, _slot: &Slot, token: &str) -> Result<(), CreateError> {
        self.verify_token(token)?;
        match self
            .launcher
            .connect(&self.livekit.connect_url, token)
            .await
        {
            Ok(connected) => {
                connected.link.shutdown().await;
                Ok(())
            }
            Err(ConnectError::Refused(why)) => Err(CreateError::InvalidCredentials(why)),
            Err(ConnectError::Unavailable(why)) => Err(CreateError::Unavailable(why)),
        }
    }

    /// Creates a session from a PDF: the token, the concurrency limit, the
    /// LiveKit connect, the first slide published, the first state
    /// broadcast. The work runs in its own task: dropping this future does
    /// not stop it.
    pub async fn create(
        self: &Arc<Self>,
        file: Vec<u8>,
        livekit_token: &str,
        file_name: &str,
        presenter_identity: Option<String>,
    ) -> Result<PresentationInfo, CreateError> {
        let slot = self.reserve(livekit_token).await?;
        self.create_reserved(slot, file, livekit_token, file_name, presenter_identity)
            .await
    }

    /// [`Self::create`] in a slot the caller holds, with the slot's token.
    pub async fn create_reserved(
        self: &Arc<Self>,
        slot: Slot,
        file: Vec<u8>,
        livekit_token: &str,
        file_name: &str,
        presenter_identity: Option<String>,
    ) -> Result<PresentationInfo, CreateError> {
        if self.verify_token(livekit_token)? != slot.seat {
            return Err(CreateError::Internal("not the slot's token".into()));
        }
        let presenter = self.clone();
        let (token, file_name) = (livekit_token.to_string(), file_name.to_string());
        crate::shared::task::spawn_with(async move {
            presenter
                .create_in(slot, file, &token, &file_name, presenter_identity)
                .await
        })
        .await
        .map_err(|e| CreateError::Internal(e.to_string()))?
    }

    async fn create_in(
        self: Arc<Self>,
        slot: Slot,
        file: Vec<u8>,
        livekit_token: &str,
        file_name: &str,
        presenter_identity: Option<String>,
    ) -> Result<PresentationInfo, CreateError> {
        let id = uuid::Uuid::new_v4().to_string();
        let connected = self
            .launcher
            .connect(&self.livekit.connect_url, livekit_token)
            .await
            .map_err(|e| CreateError::Internal(e.to_string()))?;
        let bot = connected.link.clone();
        // The room's stopping presentations end first, so clients see them
        // end before this one's track appears.
        self.earlier_stops(&slot.seat.room).await;
        let started = self.start(&id, &slot.seat, connected.room, file, file_name, &bot);
        let session = match started.await {
            Ok(session) => session,
            Err(e) => {
                bot.shutdown().await;
                self.evict(&slot.seat, None).await;
                return Err(e);
            }
        };
        session.state.lock().await.presenter_identity = presenter_identity;
        // A session of the room admitted meanwhile is replaced only by a bot
        // whose credential is still the room's active one.
        if self.has_room_sessions(&slot.seat.room) && !self.holds_credential(&slot.seat).await {
            bot.shutdown().await;
            self.evict(&slot.seat, None).await;
            return Err(CreateError::InvalidCredentials(
                "the Cast credential is no longer active".into(),
            ));
        }
        let room = slot.seat.room.clone();
        let replaced = slot.admit(session.clone());
        self.retire(replaced);
        self.earlier_stops(&room).await;
        tracing::info!(presentation = %id, slides = session.slide_count, "presentation created");
        session.broadcast_state().await;
        // Replaced by a newer presentation of its room while it waited: its
        // stop owns the bot, and it sent no state.
        if self.is_live(&id) {
            crate::shared::task::spawn(self.clone().run(session.clone(), connected.data));
        }
        Ok(PresentationInfo {
            id,
            file_name: session.file_name.clone(),
            slide_count: session.slide_count,
            current_slide: 0,
            file_type: session.file_type,
        })
    }

    async fn start(
        &self,
        id: &str,
        seat: &Seat,
        room: watch::Receiver<RoomState>,
        file: Vec<u8>,
        file_name: &str,
        bot: &Arc<dyn BotLink>,
    ) -> Result<Arc<Session>, CreateError> {
        bot.update_metadata(wire::bot_metadata(id, None))
            .await
            .map_err(|e| CreateError::Internal(e.to_string()))?;
        let file_type = if file.starts_with(b"PK\x03\x04") {
            FileType::Pptx
        } else {
            FileType::Pdf
        };
        let doc = bytes::Bytes::from(file);
        let slide = self
            .renders
            .run(
                &doc,
                Request::Slide {
                    index: 0,
                    picture: self.public_url.is_some(),
                },
            )
            .await
            .map_err(|error| match error {
                RenderError::Busy => CreateError::Busy,
                other => CreateError::Internal(other.message(0)),
            })?;
        if matches!(slide, Reply::Unrenderable) {
            return Err(CreateError::SlideRender(
                "Unable to render the presentation".into(),
            ));
        }
        let Reply::Slide(worker::Slide {
            count: slide_count,
            frame,
            videos: slide_videos,
            picture,
        }) = slide
        else {
            return Err(match file_type {
                FileType::Pdf => CreateError::Internal("Invalid PDF".into()),
                FileType::Pptx => CreateError::InvalidPptx,
            });
        };
        bot.publish_video(frame.width, frame.height)
            .await
            .map_err(|e| CreateError::Internal(e.to_string()))?;
        bot.push_frame(&frame)
            .await
            .map_err(|e| CreateError::Internal(e.to_string()))?;
        let room_sid = room.borrow().sid.clone();
        Ok(Arc::new(Session {
            id: id.to_string(),
            file_name: super::files::presentation_name(file_name),
            file_type,
            playback: Mutex::default(),
            slide_count,
            public_url: self.public_url.clone(),
            doc,
            renders: self.renders.clone(),
            bot: bot.clone(),
            seat: seat.clone(),
            room_sid,
            authority: self.room_service.get().cloned(),
            state: tokio::sync::Mutex::new(SessionState {
                current_slide: 0,
                slide_videos,
                overlay: DEFAULT_OVERLAY,
                last_frame: frame,
                scene_id: String::new(),
                pictures: picture.into_iter().collect(),
                presenter_identity: None,
            }),
            room,
            started: tokio::time::Instant::now(),
            ended: tokio::sync::Mutex::new(false),
            announced: watch::Sender::new(false),
        }))
    }

    /// Poll expiry alongside commands, including while rendering or sending.
    /// Keep both futures alive until any stop in progress finishes.
    async fn run(self: Arc<Self>, session: Arc<Session>, data: mpsc::Receiver<RoomData>) {
        tokio::join!(
            self.commands(&session, data),
            self.expire_when_idle(&session)
        );
    }

    /// Stops the presentation after [`IDLE_TIMEOUT`] with nobody in the scene room and nobody
    /// watching through the Cast link. It waits as long again for a check that gets no answer.
    async fn expire_when_idle(&self, session: &Session) {
        let mut room = session.room.clone();
        let mut stopped = session.announced.subscribe();
        let (mut watched, mut checked) = (session.started, session.started);
        loop {
            let empty = room.borrow_and_update().empty_since;
            let due = empty.map(|since| since.max(watched) + IDLE_TIMEOUT);
            let next = due.map(|due| {
                let check = checked + LINK_CHECK;
                if due > checked { due.min(check) } else { check }
            });
            tokio::select! {
                _ = async { let _ = stopped.wait_for(|done| *done).await; } => return,
                changed = room.changed() => {
                    if changed.is_err() { return; }
                }
                _ = tokio::time::sleep_until(next.unwrap_or_else(tokio::time::Instant::now)), if next.is_some() => {
                    let viewers = self.has_link_viewers(&session.seat).await;
                    checked = tokio::time::Instant::now();
                    let grace = match viewers {
                        Some(true) => {
                            // They may leave just before the next check.
                            watched = checked + LINK_CHECK;
                            continue;
                        }
                        Some(false) => Duration::ZERO,
                        None => IDLE_TIMEOUT,
                    };
                    if due.is_some_and(|due| due + grace <= checked) && room.borrow().empty_since == empty {
                        tracing::info!(presentation = %session.id, "idle with no participants, stopping");
                        self.stop(&session.id).await;
                        return;
                    }
                }
            }
        }
    }

    /// One session's room, handled one packet at a time; a room change is
    /// read before the packets that follow it.
    async fn commands(&self, session: &Session, mut data: mpsc::Receiver<RoomData>) {
        let mut room = session.room.clone();
        // During a render only a verified stop may jump the queue.
        // Replay other commands in order, with the same cap as the inbox.
        let mut queued = VecDeque::new();
        // Keep just one upload in this loop. Dropping it cancels future chunks
        // and prevents late acknowledgements from changing the next slide.
        let mut upload: BoxFuture<'_, anyhow::Result<u64>> = Box::pin(pending());
        let mut stopped = session.announced.subscribe();
        // The session loop owns the only end timer. Dropping the future
        // cancels both an in-flight lookup and a scheduled completion.
        let mut client_end: BoxFuture<'_, ()> = Box::pin(pending());
        let mut overlay_due: Option<tokio::time::Instant> = None;
        while !*stopped.borrow() {
            let packet = tokio::select! {
                biased;
                _ = async { let _ = stopped.wait_for(|done| *done).await; } => break,
                changed = room.changed() => {
                    if changed.is_err() {
                        tracing::warn!(presentation = %session.id, "bot gone");
                        self.stop(&session.id).await;
                        break;
                    }
                    let state = room.borrow_and_update().clone();
                    if state.sid != session.room_sid {
                        self.stop(&session.id).await;
                        break;
                    }
                    if let Some((id, ok)) = state.media_ended {
                        session.clip_ended(id, ok).await;
                    }
                    continue;
                }
                _ = tokio::time::sleep_until(overlay_due.unwrap_or_else(tokio::time::Instant::now)),
                    if overlay_due.is_some() =>
                {
                    overlay_due = None;
                    if !self.is_live(&session.id) {
                        break;
                    }
                    session.broadcast_state().await;
                    continue;
                }
                result = &mut upload => {
                    upload = Box::pin(pending());
                    if !self.is_live(&session.id) {
                        break;
                    }
                    session.upload_finished(result).await;
                    continue;
                }
                () = &mut client_end => {
                    client_end = Box::pin(pending());
                    session.clear_video().await;
                    session.broadcast_state().await;
                    continue;
                }
                packet = async {
                    match queued.pop_front() {
                        Some(packet) => Some(packet),
                        None => data.recv().await,
                    }
                } => packet,
            };
            let Some(RoomData { identity, payload }) = packet else {
                tracing::warn!(presentation = %session.id, "bot gone");
                self.stop(&session.id).await;
                break;
            };
            if !self.is_live(&session.id) {
                break;
            }
            let Some((command, scene)) = session.authorize(&identity, &payload).await else {
                continue;
            };
            session.remember_scene(scene).await;
            match command {
                Command::Stop => {
                    self.stop(&session.id).await;
                    break;
                }
                // Upstream ignores a claim with client composition off.
                Command::Claim if session.public_url.is_some() => {
                    session.state.lock().await.presenter_identity = Some(identity);
                    session.broadcast_state().await;
                }
                Command::Overlay(patch) => {
                    patch.apply(&mut session.state.lock().await.overlay);
                    overlay_due.get_or_insert_with(|| {
                        tokio::time::Instant::now() + OVERLAY_BROADCAST_INTERVAL
                    });
                }
                other => {
                    let was_playing = session.playback.lock().state == VideoState::Playing;
                    let rendering = matches!(other, Command::Navigate(_) | Command::VideoPlay(_));
                    let work = session.handle(other, &mut upload);
                    let keep = if rendering {
                        session.interruptible(work, &mut data, &mut queued).await
                    } else {
                        work.await
                    };
                    if !keep {
                        self.stop(&session.id).await;
                        break;
                    }
                    let video = session.playback.lock();
                    if video.state != VideoState::Loading {
                        upload = Box::pin(pending());
                    }
                    if video.state != VideoState::Playing {
                        client_end = Box::pin(pending());
                    } else if !was_playing && let Some(client) = &video.client {
                        let elapsed = video.elapsed_ms.saturating_add(
                            chrono::Utc::now()
                                .timestamp_millis()
                                .saturating_sub(video.anchor_ms)
                                .max(0),
                        );
                        let position = Duration::from_millis(elapsed.unsigned_abs());
                        client_end = Box::pin(self.durations.wait(client.clone(), position));
                    }
                }
            }
        }
    }

    /// The range proxy binds each stream to the presentation that granted
    /// access. A second room playing the same video cannot extend that grant.
    pub(super) fn drive_session(&self, id: &str) -> Option<String> {
        self.sessions
            .lock()
            .values()
            .find(|session| session.allows_drive(id))
            .map(|session| session.id.clone())
    }

    pub(super) fn drive_session_active(&self, session: &str, id: &str) -> bool {
        self.sessions
            .lock()
            .get(session)
            .is_some_and(|session| session.allows_drive(id))
    }

    #[cfg(test)]
    pub(super) fn is_drive_file_playing(&self, id: &str) -> bool {
        self.drive_session(id).is_some()
    }

    fn is_live(&self, id: &str) -> bool {
        self.sessions.lock().contains_key(id)
    }

    /// The PNG of a slide a live session keeps, by its hash.
    pub async fn slide_picture(&self, id: &str, hash: &str) -> Option<bytes::Bytes> {
        let session = self.sessions.lock().get(id).cloned()?;
        let state = session.state.lock().await;
        let (_, png) = state.pictures.iter().find(|(kept, _)| kept == hash)?;
        Some(png.clone())
    }

    /// Stops a session: removed first, then `presentation:stopped`, then the
    /// bot disconnects. Stopping a stopped session does nothing. A bot that
    /// cannot send `presentation:stopped` is evicted. Its token stays taken
    /// (409) until the bot has shut down, and is free once this returns: a
    /// retry with the same token gets a bot this cleanup no longer touches,
    /// as the eviction removes the participant by that token's identity.
    pub async fn stop(&self, id: &str) {
        let session = {
            let mut sessions = self.sessions.lock();
            let Some(session) = sessions.remove(id) else {
                return;
            };
            self.stopping_now(&session);
            session
        };
        self.finish_stop(&session).await;
    }

    /// [`Self::stop`] for a session already out of the map, which
    /// [`Self::stopping_now`] registered.
    async fn finish_stop(&self, session: &Session) {
        let id = &session.id;
        // Released on drop, so a cancelled stop never keeps the token.
        let _seat = SeatRelease {
            seats: &self.seats,
            identity: &session.seat.identity,
        };
        {
            let mut ended = session.ended.lock().await;
            *ended = true;
            let scene_id = session.state.lock().await.scene_id.clone();
            let packet = wire::encode_packet(&wire::stopped_message(id), &scene_id);
            if let Err(e) = session.bot.publish_data(packet.clone()).await {
                tracing::warn!(presentation = %id, "stop broadcast failed: {e}");
                self.evict(&session.seat, Some(&packet)).await;
            }
        }
        session.announced.send_replace(true);
        self.prune_stops(&session.seat.room);
        session.bot.shutdown().await;
        tracing::info!(presentation = %id, "presentation stopped");
    }
}

// A paused browser has one minute to finish buffering. Its playback clock
// is anchored to the instant of the pause.
fn drive_active(state: VideoState, anchor_ms: i64, now_ms: i64) -> bool {
    match state {
        VideoState::Playing => true,
        VideoState::Paused => (0..60_000).contains(&now_ms.saturating_sub(anchor_ms)),
        _ => false,
    }
}

#[test]
fn drive_buffering_expires_after_a_minute_paused() {
    assert!(drive_active(VideoState::Paused, 1000, 60999));
    assert!(!drive_active(VideoState::Paused, 1000, 61000));
    assert!(drive_active(VideoState::Playing, 1000, 61000));
    assert!(!drive_active(VideoState::Idle, 1000, 1000));
}

impl Session {
    fn allows_drive(&self, id: &str) -> bool {
        let video = self.playback.lock();
        let active = drive_active(
            video.state,
            video.anchor_ms,
            chrono::Utc::now().timestamp_millis(),
        );
        active
            && video
                .client
                .as_ref()
                .and_then(|client| client.drive_id.as_deref())
                == Some(id)
    }

    fn snapshot(&self, state: &SessionState) -> PresentationState {
        let video = self.playback.lock();
        let timed = video.client.is_some();
        PresentationState {
            id: self.id.clone(),
            file_name: self.file_name.clone(),
            slide_count: self.slide_count,
            current_slide: state.current_slide,
            file_type: self.file_type,
            slide_videos: state.slide_videos.clone(),
            video_state: video.state,
            playing_video_index: video.index,
            video_position_ms: timed.then_some(video.elapsed_ms),
            video_position_at: timed.then_some(video.anchor_ms),
            video_error_code: video.error.map(|e| e.code),
            video_error_reason: video.error.map(|e| e.message),
            overlay: state.overlay,
            composition: self.public_url.as_ref().zip(state.pictures.back()).map(
                |(base, (hash, _))| Composition {
                    slide: Slide {
                        url: format!("{base}/presentations/{}/slides/{hash}.png", self.id),
                        width: state.last_frame.width,
                        height: state.last_frame.height,
                    },
                    presenter_identity: state.presenter_identity.clone(),
                },
            ),
        }
    }

    /// `presentation:state` to the room, then the same state in the bot's metadata.
    /// Nothing once the session's stop has begun.
    async fn broadcast_state(&self) {
        let ended = self.ended.lock().await;
        if *ended {
            return;
        }
        let (snapshot, scene_id) = {
            let state = self.state.lock().await;
            (self.snapshot(&state), state.scene_id.clone())
        };
        let packet = wire::encode_packet(&wire::state_message(&snapshot), &scene_id);
        if let Err(e) = self.bot.publish_data(packet).await {
            tracing::warn!(presentation = %self.id, "state broadcast failed: {e}");
        }
        let metadata = wire::bot_metadata(&self.id, Some(&snapshot));
        if let Err(e) = self.bot.update_metadata(metadata).await {
            tracing::warn!(presentation = %self.id, "metadata update failed: {e}");
        }
        drop(ended);
    }

    /// Check authority without waiting on locks held or awaited by a suspended command.
    async fn authorize(&self, identity: &str, payload: &[u8]) -> Option<(Command, Option<String>)> {
        let incoming = wire::decode_packet(payload)?;
        let kind = incoming.message.get("type").and_then(|t| t.as_str())?;
        let command = wire::parse_command(&incoming.message)?;
        let authority = self.authority.as_ref()?;
        let allowed = tokio::time::timeout(
            Duration::from_secs(3),
            authority.is_presenter(&self.seat.room, &self.room_sid, identity),
        )
        .await;
        if !matches!(allowed, Ok(Ok(true))) {
            tracing::debug!(presentation = %self.id, identity, kind, "presenter SQL authority refused command");
            return None;
        }
        Some((command, incoming.scene_id))
    }

    async fn remember_scene(&self, scene: Option<String>) {
        if let Some(scene_id) = scene {
            self.state.lock().await.scene_id = scene_id;
        }
    }

    /// A verified stop, replacement or loss of this room cancels even a
    /// render blocked on admission. Dropping `work` tells its supervisor to
    /// kill and reap the child. Other packets wait for normal authorization.
    async fn interruptible(
        &self,
        work: impl Future<Output = bool>,
        data: &mut mpsc::Receiver<RoomData>,
        queued: &mut VecDeque<RoomData>,
    ) -> bool {
        let mut stopped = self.announced.subscribe();
        let mut lifecycle = self.room.clone();
        let stop_scene = {
            tokio::pin!(work);
            loop {
                let packet = tokio::select! {
                    biased;
                    _ = stopped.wait_for(|done| *done) => return false,
                    _ = lifecycle.wait_for(|state| state.sid != self.room_sid) => return false,
                    keep = &mut work => return keep,
                    packet = data.recv(), if queued.len() < data.max_capacity() => packet,
                };
                let Some(packet) = packet else { return false };
                let command = wire::decode_packet(&packet.payload)
                    .and_then(|p| wire::parse_command(&p.message));
                if !matches!(command, Some(Command::Stop)) {
                    queued.push_back(packet);
                    continue;
                }
                if let Some((Command::Stop, scene)) =
                    self.authorize(&packet.identity, &packet.payload).await
                {
                    break scene;
                }
            }
        };
        // The suspended future may be first in the state mutex's FIFO.
        // Drop it before trying to acquire that mutex for the stop.
        self.remember_scene(stop_scene).await;
        false
    }

    /// Handles a command; `false` when a slide timed out or lost its worker.
    /// A slide change with no render slot free is dropped: the
    /// session stays on its slide and broadcasts that state.
    async fn handle<'a>(
        &'a self,
        command: Command,
        upload: &mut BoxFuture<'a, anyhow::Result<u64>>,
    ) -> bool {
        match command {
            Command::GetState => self.broadcast_state().await,
            Command::Navigate(navigate) => match self.navigate(navigate).await {
                Ok(()) => {}
                Err(RenderError::TimedOut) => {
                    tracing::error!(presentation = %self.id, "a slide did not render in time, stopping");
                    return false;
                }
                Err(RenderError::WorkerLost) => {
                    tracing::error!(presentation = %self.id, "slide renderer lost, stopping");
                    return false;
                }
                Err(RenderError::Failed(e)) => {
                    tracing::warn!(presentation = %self.id, "navigate failed: {e}");
                }
                Err(RenderError::Busy) => {
                    tracing::warn!(presentation = %self.id, "navigate dropped: no render slot free");
                }
            },
            Command::VideoPlay(index) => self.play(index, upload).await,
            Command::VideoPause => self.pause().await,
            Command::VideoStop => {
                if self.clear_video().await {
                    self.broadcast_state().await;
                }
            }
            // Handled by the session loop.
            Command::Stop | Command::Overlay(_) | Command::Claim => {}
        }
        true
    }

    async fn clear_video(&self) -> bool {
        let previous = std::mem::take(&mut *self.playback.lock());
        if previous.clip.is_some() || previous.state == VideoState::Loading {
            let _ = self.bot.control_clip(ClipControl::Stop).await;
        }
        previous.state != VideoState::Idle
    }

    async fn playback_error(&self, index: Option<u64>, error: wire::VideoError) {
        *self.playback.lock() = Playback {
            state: VideoState::Error,
            error: Some(error),
            ..Default::default()
        };
        let ended = self.ended.lock().await;
        if !*ended {
            let scene = self.state.lock().await.scene_id.clone();
            let packet = wire::encode_packet(&wire::video_error_message(index, error), &scene);
            let _ = self.bot.publish_data(packet).await;
        }
        drop(ended);
        self.broadcast_state().await;
    }

    async fn clip_ended(&self, id: u64, ok: bool) {
        let video = self.playback.lock().clone();
        if video.clip != Some(id) {
            return;
        }
        if ok {
            *self.playback.lock() = Playback::default();
            self.broadcast_state().await;
        } else {
            self.playback_error(
                video.index.and_then(|i| u64::try_from(i).ok()),
                wire::PLAYBACK_FAILED,
            )
            .await;
        }
    }

    async fn upload_finished(&self, result: anyhow::Result<u64>) {
        let mut video = self.playback.lock().clone();
        if video.state != VideoState::Loading {
            return;
        }
        let Ok(id) = result else {
            self.clear_video().await;
            return self
                .playback_error(
                    video.index.and_then(|i| u64::try_from(i).ok()),
                    wire::PLAYBACK_FAILED,
                )
                .await;
        };
        video.clip = Some(id);
        video.state = VideoState::Playing;
        video.anchor_ms = chrono::Utc::now().timestamp_millis();
        *self.playback.lock() = video;
        // A very short clip can finish before its play acknowledgement.
        let ended = self.room.borrow().media_ended;
        if let Some((ended_id, ok)) = ended
            && ended_id == id
        {
            self.clip_ended(id, ok).await;
        } else {
            self.broadcast_state().await;
        }
    }

    async fn play<'a>(
        &'a self,
        index: Option<u64>,
        upload: &mut BoxFuture<'a, anyhow::Result<u64>>,
    ) {
        let previous = self.playback.lock().clone();
        let selected = index.and_then(|i| usize::try_from(i).ok());
        let url = {
            let state = self.state.lock().await;
            selected
                .and_then(|i| state.slide_videos.get(i))
                .map(|v| v.url.clone())
        };
        let Some(url) = url else {
            return;
        };
        if matches!(previous.state, VideoState::Playing | VideoState::Loading) {
            // A second selection cannot interrupt the first implicitly. Answer
            // with the active index so the controller can restore its controls.
            if previous.index != selected {
                self.broadcast_state().await;
            }
            return;
        }
        let mut next = if previous.state == VideoState::Paused && previous.index == selected {
            if previous.clip.is_some() && self.bot.control_clip(ClipControl::Resume).await.is_err()
            {
                self.clear_video().await;
                return self.playback_error(index, wire::PLAYBACK_FAILED).await;
            }
            previous
        } else {
            self.clear_video().await;
            let mut video = Playback {
                index: selected,
                client: wire::client_video(&url),
                ..Default::default()
            };
            if video.client.is_none() {
                let bytes = match self
                    .renders
                    .run(&self.doc, Request::Clip(url.clone()))
                    .await
                {
                    Ok(Reply::Clip(bytes)) => bytes,
                    Ok(Reply::Unrenderable) => {
                        return self.playback_error(index, wire::UNSUPPORTED_VIDEO).await;
                    }
                    _ => return self.playback_error(index, wire::PLAYBACK_FAILED).await,
                };
                video.state = VideoState::Loading;
                *self.playback.lock() = video;
                self.broadcast_state().await;
                *upload = self.bot.play_clip(bytes);
                return;
            }
            video
        };
        next.state = VideoState::Playing;
        next.anchor_ms = chrono::Utc::now().timestamp_millis();
        *self.playback.lock() = next;
        self.broadcast_state().await;
    }

    async fn pause(&self) {
        let mut video = self.playback.lock().clone();
        if video.state != VideoState::Playing {
            return;
        }
        if video.clip.is_some() && self.bot.control_clip(ClipControl::Pause).await.is_err() {
            self.clear_video().await;
            return self
                .playback_error(
                    video.index.and_then(|i| u64::try_from(i).ok()),
                    wire::PLAYBACK_FAILED,
                )
                .await;
        }
        video.state = VideoState::Paused;
        let now = chrono::Utc::now().timestamp_millis();
        video.elapsed_ms = video
            .elapsed_ms
            .saturating_add(now.saturating_sub(video.anchor_ms).max(0));
        video.anchor_ms = now;
        *self.playback.lock() = video;
        self.broadcast_state().await;
    }

    async fn navigate(&self, navigate: Navigate) -> Result<(), RenderError> {
        let current = self.state.lock().await.current_slide;
        let last = self.slide_count - 1;
        let target = match navigate {
            Navigate::Next => (current + 1).min(last),
            Navigate::Prev => current.saturating_sub(1),
            Navigate::Goto(Some(index)) if index < crate::casts::usize_f64(self.slide_count) => {
                slide_index(index)
            }
            Navigate::Goto(index) => {
                return Err(RenderError::Failed(format!(
                    "Invalid slide index: {}",
                    index.map_or("undefined".to_string(), crate::shared::js::number_to_string)
                )));
            }
        };
        if target == current {
            return Ok(());
        }
        let rendered = self
            .renders
            .run(
                &self.doc,
                Request::Slide {
                    index: target,
                    picture: self.public_url.is_some(),
                },
            )
            .await
            .and_then(|reply| match reply {
                Reply::Slide(slide) if slide.count == self.slide_count => Ok(slide),
                _ => Err(RenderError::Failed("Invalid presentation".into())),
            });
        let ended = self.ended.lock().await;
        if *ended {
            return Ok(());
        }
        match rendered {
            Ok(worker::Slide {
                frame,
                videos,
                picture,
                ..
            }) => {
                self.clear_video().await;
                if let Err(e) = self.bot.push_frame(&frame).await {
                    tracing::warn!(presentation = %self.id, "frame push failed: {e}");
                }
                {
                    let mut state = self.state.lock().await;
                    state.current_slide = target;
                    state.slide_videos = videos;
                    state.last_frame = frame;
                    if let Some(picture) = picture {
                        state.pictures.retain(|(hash, _)| *hash != picture.0);
                        state.pictures.push_back(picture);
                        if state.pictures.len() > SLIDE_PICTURES {
                            state.pictures.pop_front();
                        }
                    }
                }
                drop(ended);
                tracing::info!(presentation = %self.id, slide = target, "navigated");
                self.broadcast_state().await;
                Ok(())
            }
            Err(e @ (RenderError::TimedOut | RenderError::WorkerLost)) => Err(e),
            Err(e) => {
                let last_frame = self.state.lock().await.last_frame.clone();
                let _ = self.bot.push_frame(&last_frame).await;
                drop(ended);
                self.broadcast_state().await;
                Err(e)
            }
        }
    }
}

/// A requested slide below the count as its index: a fraction truncates and a
/// negative one is slide 0, as float-to-int `as` does.
#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "the caller bounds the index below the slide count; `as` saturates negatives to 0"
)]
fn slide_index(index: f64) -> usize {
    index as usize
}
