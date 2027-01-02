//! The engine's events in `decentraland/segment`'s queue, which its daemon sends: SQLite in the
//! config directory natively, the origin's private file system on the web. Either outlives a
//! crash or a quit, so what a run leaves unsent goes out on the next. The queue opens once the
//! terms are accepted; until then the events stay in [`SegmentMetricsEvents`].

use std::sync::Arc;

use bevy::{
    prelude::*,
    tasks::{IoTaskPool, Task},
};
use chrono::Utc;
use common::{
    structs::AppConfig,
    util::{JsThread, TaskCompat, TaskExt},
};
use segment::{
    queue::{
        event_queue::{AnalyticsEvent, AnalyticsEventQueue, EnqueError, PeekError, StoreError},
        event_send_daemon::{AnalyticsEventSendDaemon, SendFailure},
    },
    HttpClient, Message,
};
use tokio::sync::Mutex;

use crate::segment_system::{
    SegmentConfig, SegmentMetricTimer, SegmentMetricsEvents, MAX_EVENT_AGE, SEGMENT_HOST,
};

/// Batches the queue keeps; past this the oldest go. A batch holds at least one event, so this
/// keeps at least as many events as the engine held before the queue moved to `segment`.
const QUEUE_BATCHES: u32 = 2000;
#[cfg(not(target_arch = "wasm32"))]
const QUEUE_FILE: &str = "analytics-queue.sqlite3";
#[cfg(target_arch = "wasm32")]
const QUEUE_FILE: &str = "analytics-queue";
/// A send that has not answered by then has hung; the daemon sends it again.
#[cfg(not(target_arch = "wasm32"))]
const SEND_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

#[cfg(not(target_arch = "wasm32"))]
type StoreQueue = segment::queue::event_queue::CombinedAnalyticsEventQueue;
#[cfg(target_arch = "wasm32")]
type StoreQueue = WebQueue;

type SharedQueue = Arc<Mutex<HorizonQueue<StoreQueue>>>;

/// Where the queue's file lives: a path natively (`None` without a config directory), a name in
/// the origin's private file system on the web.
#[cfg(not(target_arch = "wasm32"))]
type QueueLocation = Option<std::path::PathBuf>;
#[cfg(target_arch = "wasm32")]
type QueueLocation = &'static str;

/// Where the open queue keeps its batches.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Storage {
    Disk,
    Memory,
}

/// The queue: opening, then open with its daemon running.
#[derive(Resource)]
pub(crate) struct SegmentQueue {
    location: QueueLocation,
    /// The Tracking API the daemon sends to.
    host: String,
    opening: Option<Task<Opened>>,
    open: Option<OpenQueue>,
    /// The hand-over of held events under way, with the write of the queue's file on the web.
    handing_over: Option<Task<()>>,
    /// The write of the drained queue's file.
    #[cfg(target_arch = "wasm32")]
    writing: Option<Task<()>>,
}

impl Default for SegmentQueue {
    fn default() -> Self {
        #[cfg(not(target_arch = "wasm32"))]
        let location =
            platform::project_directories().map(|dirs| dirs.config_dir().join(QUEUE_FILE));
        #[cfg(target_arch = "wasm32")]
        let location = QUEUE_FILE;
        Self::at(location, SEGMENT_HOST.to_owned())
    }
}

impl SegmentQueue {
    fn at(location: QueueLocation, host: String) -> Self {
        Self {
            location,
            host,
            opening: None,
            open: None,
            handing_over: None,
            #[cfg(target_arch = "wasm32")]
            writing: None,
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn location(&self) -> QueueLocation {
        self.location.clone()
    }

    #[cfg(target_arch = "wasm32")]
    fn location(&self) -> QueueLocation {
        self.location
    }

    /// Starts opening the queue, or takes the opened one and starts its daemon; `true` on the call
    /// that started it.
    fn poll_open(&mut self, write_key: &str) -> bool {
        if self.open.is_some() {
            return false;
        }
        let location = self.location();
        let opening = self
            .opening
            .get_or_insert_with(|| IoTaskPool::get().spawn_compat(open_queue(location)));
        let Some(opened) = opening.complete() else {
            return false;
        };
        self.opening = None;
        self.open = Some(start(opened, write_key, self.host.clone()));
        true
    }

    /// The debug panel's view: where the batches are kept and how many there are; the count is
    /// `null` while the queue is opening, closed or locked by a send.
    pub(crate) fn status(&self) -> serde_json::Value {
        let Some(open) = self.open.as_ref() else {
            let storage = if self.opening.is_some() {
                "opening"
            } else {
                "closed"
            };
            return serde_json::json!({ "storage": storage, "batches": null });
        };
        let storage = match open.storage {
            Storage::Disk => "disk",
            Storage::Memory => "memory",
        };
        let batches = open
            .queue
            .try_lock()
            .ok()
            .and_then(|queue| queue.count().ok());
        serde_json::json!({ "storage": storage, "batches": batches })
    }

    /// Writes the queue's file once the daemon has drained it, so a delivered batch is not read
    /// back by the next run.
    #[cfg(target_arch = "wasm32")]
    fn write_when_drained(&mut self) {
        if let Some(mut writing) = self.writing.take() {
            if writing.complete().is_none() {
                self.writing = Some(writing);
                return;
            }
        }
        let Some(open) = self.open.as_ref() else {
            return;
        };
        let Ok(queue) = open.queue.try_lock() else {
            return;
        };
        if !matches!(queue.count(), Ok(0)) {
            return;
        }
        let Some(snapshot) = queue.inner.snapshot() else {
            return;
        };
        drop(queue);
        self.writing = Some(IoTaskPool::get().spawn_compat(async move {
            if let Err(e) = snapshot.write().await {
                warn!("can't write the analytics queue: {e}");
            }
        }));
    }
}

struct Opened {
    queue: StoreQueue,
    storage: Storage,
    #[cfg(not(target_arch = "wasm32"))]
    runtime: tokio::runtime::Handle,
}

struct OpenQueue {
    queue: SharedQueue,
    storage: Storage,
    daemon: AnalyticsEventSendDaemon<HttpClient>,
}

/// Every frame once the terms are accepted: opens the queue, hands it the held events as soon as
/// it opens and then on every [`SegmentMetricTimer`] tick (on the web, then writes the queue's
/// file, and again once the daemon has drained it). On the web it runs on the engine worker,
/// whose event loop runs the daemon.
pub(crate) fn queue_segment_events(
    time: Res<Time>,
    mut timer: ResMut<SegmentMetricTimer>,
    mut metrics: ResMut<SegmentMetricsEvents>,
    mut queue: ResMut<SegmentQueue>,
    config: Res<SegmentConfig>,
    app_config: Res<AppConfig>,
    _js: JsThread,
) {
    let tick = timer.0.tick(time.delta()).just_finished();
    if !app_config.terms_accepted() {
        return;
    }
    let just_opened = queue.poll_open(config.write_key());
    if queue.open.is_none() {
        return;
    }
    #[cfg(target_arch = "wasm32")]
    queue.write_when_drained();
    if !tick && !just_opened {
        return;
    }
    if let Some(mut handing_over) = queue.handing_over.take() {
        if handing_over.complete().is_none() {
            queue.handing_over = Some(handing_over);
            return;
        }
    }
    let batches = metrics.take_batches(config.user_id(), config.write_key(), Utc::now());
    let shared = queue.open.as_ref().expect("checked above").queue.clone();
    queue.handing_over = Some(IoTaskPool::get().spawn_compat(async move {
        let mut queue = shared.lock().await;
        enque_all(&mut queue, batches);
        #[cfg(target_arch = "wasm32")]
        {
            let snapshot = queue.inner.snapshot();
            drop(queue);
            if let Some(snapshot) = snapshot {
                if let Err(e) = snapshot.write().await {
                    warn!("can't write the analytics queue: {e}");
                }
            }
        }
    }));
}

/// On exit, natively, once the terms are accepted: the queue finishes opening (without starting
/// a daemon when it was not open yet), the hand-over under way finishes and the events still held
/// are queued, so the next run sends them; then the daemon stops. The web has no last frame to
/// rely on.
pub(crate) fn flush_segment_queue_at_exit(
    mut exit: EventReader<AppExit>,
    #[cfg(not(target_arch = "wasm32"))] mut metrics: ResMut<SegmentMetricsEvents>,
    mut queue: ResMut<SegmentQueue>,
    #[cfg(not(target_arch = "wasm32"))] config: Res<SegmentConfig>,
    #[cfg(not(target_arch = "wasm32"))] app_config: Res<AppConfig>,
) {
    if exit.read().last().is_none() {
        return;
    }
    #[cfg(not(target_arch = "wasm32"))]
    if app_config.terms_accepted() {
        if let Some(handing_over) = queue.handing_over.take() {
            bevy::tasks::block_on(handing_over);
        }
        let batches = metrics.take_batches(config.user_id(), config.write_key(), Utc::now());
        match queue.open.as_ref() {
            Some(open) => enque_all(&mut open.queue.blocking_lock(), batches),
            None => {
                let location = queue.location();
                let opening = queue
                    .opening
                    .take()
                    .unwrap_or_else(|| IoTaskPool::get().spawn_compat(open_queue(location)));
                let opened = bevy::tasks::block_on(opening);
                enque_all(
                    &mut HorizonQueue {
                        inner: opened.queue,
                    },
                    batches,
                );
            }
        }
    }
    if let Some(open) = queue.open.as_mut() {
        open.daemon.stop();
    }
}

fn enque_all(queue: &mut HorizonQueue<StoreQueue>, batches: Vec<Message>) {
    for batch in batches {
        if let Err(e) = queue.enque(batch) {
            warn!("can't queue an analytics batch: {e}");
        }
    }
}

/// The queue in its file; in memory, with one warning, when the file can't be opened (another
/// instance holds it, the storage is unavailable).
async fn open_queue(location: QueueLocation) -> Opened {
    #[cfg(not(target_arch = "wasm32"))]
    {
        let (queue, storage) = open_store(location.as_deref());
        Opened {
            queue,
            storage,
            runtime: tokio::runtime::Handle::current(),
        }
    }
    #[cfg(target_arch = "wasm32")]
    {
        match segment::queue::opfs::OpfsAnalyticsEventQueue::open(location, QUEUE_BATCHES).await {
            Ok(queue) => Opened {
                queue: WebQueue::Opfs(queue),
                storage: Storage::Disk,
            },
            Err(e) => {
                warn!("analytics queue kept in memory: {e}");
                Opened {
                    queue: WebQueue::InMemory(
                        segment::queue::event_queue::InMemoryAnalyticsEventQueue::new(
                            QUEUE_BATCHES,
                        ),
                    ),
                    storage: Storage::Memory,
                }
            }
        }
    }
}

/// The SQLite queue at `path`, readable by the owner only. A file SQLite reports as damaged is
/// moved to `<path>.corrupt` (replacing an earlier one) and a new one is opened in its place.
#[cfg(not(target_arch = "wasm32"))]
fn open_store(path: Option<&std::path::Path>) -> (StoreQueue, Storage) {
    use segment::queue::event_queue::{
        CombinedAnalyticsEventQueue, CombinedAnalyticsEventQueueNewResult,
        InMemoryAnalyticsEventQueue,
    };
    let Some(path) = path else {
        warn!("analytics queue kept in memory: no config directory");
        return (
            CombinedAnalyticsEventQueue::InMemory(InMemoryAnalyticsEventQueue::new(QUEUE_BATCHES)),
            Storage::Memory,
        );
    };
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Err(e) = restrict_to_owner(path) {
        warn!("can't restrict the analytics queue to its owner: {e}");
    }
    let mut set_aside = false;
    loop {
        match CombinedAnalyticsEventQueue::new(path, Some(QUEUE_BATCHES)) {
            CombinedAnalyticsEventQueueNewResult::Persistent(queue) => {
                return (queue, Storage::Disk)
            }
            CombinedAnalyticsEventQueueNewResult::FallbackToInMemory(queue, e) => {
                let damaged = matches!(
                    e.sqlite_error_code(),
                    Some(rusqlite::ErrorCode::NotADatabase | rusqlite::ErrorCode::DatabaseCorrupt)
                );
                if damaged && !set_aside {
                    set_aside = true;
                    match set_aside_damaged(path) {
                        Ok(()) => {
                            warn!("analytics queue file damaged ({e}); moved aside, starting a new one");
                            continue;
                        }
                        Err(io) => warn!("can't move the damaged analytics queue aside: {io}"),
                    }
                }
                warn!("analytics queue kept in memory: {e}");
                return (queue, Storage::Memory);
            }
        }
    }
}

/// Creates the file with mode 0600 when absent, and sets 0600 when present; SQLite gives its
/// journals the database file's mode.
#[cfg(unix)]
fn restrict_to_owner(path: &std::path::Path) -> std::io::Result<()> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(path)?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
}

#[cfg(all(not(unix), not(target_arch = "wasm32")))]
fn restrict_to_owner(_path: &std::path::Path) -> std::io::Result<()> {
    Ok(())
}

/// Moves the database to `<path>.corrupt`, replacing an earlier one, and removes its journals.
#[cfg(not(target_arch = "wasm32"))]
fn set_aside_damaged(path: &std::path::Path) -> std::io::Result<()> {
    let with_suffix = |suffix: &str| {
        let mut name = path.as_os_str().to_owned();
        name.push(suffix);
        std::path::PathBuf::from(name)
    };
    let corrupt = with_suffix(".corrupt");
    let ignore_missing = |result: std::io::Result<()>| match result {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    };
    ignore_missing(std::fs::remove_file(&corrupt))?;
    std::fs::rename(path, &corrupt)?;
    for journal in ["-journal", "-wal", "-shm"] {
        ignore_missing(std::fs::remove_file(with_suffix(journal)))?;
    }
    restrict_to_owner(path)
}

/// The open queue with its daemon sending to `host`.
fn start(opened: Opened, write_key: &str, host: String) -> OpenQueue {
    let queue: SharedQueue = Arc::new(Mutex::new(HorizonQueue {
        inner: opened.queue,
    }));
    let mut daemon = AnalyticsEventSendDaemon::new(
        queue.clone(),
        None,
        write_key.to_owned(),
        HttpClient::new(http_client(), host),
    );
    let on_failure = |failure: SendFailure<'_>| match failure {
        SendFailure::WillRetry(e) => warn!("analytics batch not sent, retrying: {e}"),
        SendFailure::WillDrop(e) => warn!("analytics batch dropped: {e}"),
    };
    #[cfg(not(target_arch = "wasm32"))]
    daemon.start(opened.runtime, on_failure);
    #[cfg(target_arch = "wasm32")]
    daemon.start_local(on_failure);
    OpenQueue {
        queue,
        storage: opened.storage,
        daemon,
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn http_client() -> reqwest::Client {
    platform::http_client_builder()
        .timeout(SEND_TIMEOUT)
        .use_native_tls()
        .user_agent(common::util::USER_AGENT)
        .build()
        .unwrap()
}

#[cfg(target_arch = "wasm32")]
fn http_client() -> reqwest::Client {
    common::util::reqwest_client()
}

/// A queue whose events older than the warehouse reads ([`MAX_EVENT_AGE`]) are dropped before
/// they are sent: a batch loses those events, and a batch left with none is removed.
pub(crate) struct HorizonQueue<Q> {
    inner: Q,
}

impl<Q: AnalyticsEventQueue> AnalyticsEventQueue for HorizonQueue<Q> {
    fn enque(&mut self, msg: Message) -> Result<(), EnqueError> {
        self.inner.enque(msg)
    }

    fn peek(&mut self) -> Result<Option<AnalyticsEvent>, PeekError> {
        let oldest = (Utc::now() - MAX_EVENT_AGE).timestamp();
        loop {
            let Some(mut event) = self.inner.peek()? else {
                return Ok(None);
            };
            if keep_within_horizon(&mut event.message, oldest) {
                return Ok(Some(event));
            }
            self.inner.consume(event.id)?;
        }
    }

    fn consume(&mut self, id: u64) -> Result<(), StoreError> {
        self.inner.consume(id)
    }

    fn count(&self) -> Result<u64, StoreError> {
        self.inner.count()
    }
}

/// Removes from a batch the events stamped before `oldest` (Unix seconds); `false` when none is
/// left.
fn keep_within_horizon(message: &mut Message, oldest: i64) -> bool {
    let Message::Batch(batch) = message else {
        return true;
    };
    batch.batch.retain(|item| {
        let timestamp = match item {
            segment::message::BatchMessage::Track(track) => track.timestamp,
            segment::message::BatchMessage::Page(page) => page.timestamp,
            _ => None,
        };
        timestamp.is_none_or(|at| at.unix_timestamp() >= oldest)
    });
    !batch.batch.is_empty()
}

/// The web queue: in the origin's private file system, or in memory when that could not be read.
#[cfg(target_arch = "wasm32")]
enum WebQueue {
    Opfs(segment::queue::opfs::OpfsAnalyticsEventQueue),
    InMemory(segment::queue::event_queue::InMemoryAnalyticsEventQueue),
}

#[cfg(target_arch = "wasm32")]
impl WebQueue {
    fn snapshot(&self) -> Option<segment::queue::opfs::OpfsSnapshot> {
        match self {
            Self::Opfs(queue) => queue.snapshot(),
            Self::InMemory(_) => None,
        }
    }
}

#[cfg(target_arch = "wasm32")]
impl AnalyticsEventQueue for WebQueue {
    fn enque(&mut self, msg: Message) -> Result<(), EnqueError> {
        match self {
            Self::Opfs(queue) => queue.enque(msg),
            Self::InMemory(queue) => queue.enque(msg),
        }
    }

    fn peek(&mut self) -> Result<Option<AnalyticsEvent>, PeekError> {
        match self {
            Self::Opfs(queue) => queue.peek(),
            Self::InMemory(queue) => queue.peek(),
        }
    }

    fn consume(&mut self, id: u64) -> Result<(), StoreError> {
        match self {
            Self::Opfs(queue) => queue.consume(id),
            Self::InMemory(queue) => queue.consume(id),
        }
    }

    fn count(&self) -> Result<u64, StoreError> {
        match self {
            Self::Opfs(queue) => queue.count(),
            Self::InMemory(queue) => queue.count(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use segment::message::{Batch, BatchMessage};

    fn track(event: &str, at: chrono::DateTime<Utc>) -> BatchMessage {
        serde_json::from_value(serde_json::json!({
            "type": "track", "userId": "user", "event": event, "properties": {},
            "timestamp": at.to_rfc3339(),
        }))
        .unwrap()
    }

    // Before the terms are accepted the queue is not opened and the events stay held; once they
    // are, the held events go out in the order they were queued.
    #[test]
    fn nothing_reaches_the_queue_before_the_terms_are_accepted() {
        use crate::data_definition::{SegmentEvent, SegmentEventTimeSpentInWorld};
        let config = SegmentConfig::new("user".into(), "s".into(), "1.0".into(), None, false);
        let mut metrics = SegmentMetricsEvents::default();
        for spent in [1.0, 2.0] {
            metrics.add_event(
                SegmentEvent::TimeSpentInWorld(SegmentEventTimeSpentInWorld {
                    time_spent: spent,
                    realm_name: "main".into(),
                }),
                config.common(),
            );
        }
        let mut timer = Timer::new(std::time::Duration::from_secs(10), TimerMode::Repeating);
        timer.set_elapsed(timer.duration());
        let mut app = App::new();
        app.init_resource::<Time>()
            .init_resource::<AppConfig>()
            .insert_resource(SegmentQueue::at(None, NO_HOST.to_owned()))
            .insert_resource(SegmentMetricTimer(timer))
            .insert_resource(metrics)
            .insert_resource(config)
            .add_systems(Update, queue_segment_events);
        assert!(!app.world().resource::<AppConfig>().terms_accepted());
        app.update();
        let queue = app.world().resource::<SegmentQueue>();
        assert!(queue.opening.is_none() && queue.open.is_none());

        let batches = app
            .world_mut()
            .resource_mut::<SegmentMetricsEvents>()
            .take_batches("user", "key", Utc::now());
        let [Message::Batch(batch)] = &batches[..] else {
            panic!("one batch");
        };
        let spent: Vec<_> = batch
            .batch
            .iter()
            .map(|item| serde_json::to_value(item).unwrap()["properties"]["time_spent"].clone())
            .collect();
        assert_eq!(spent, [1.0, 2.0]);
    }

    /// A Tracking API nobody listens on: sends fail as network errors and stay queued.
    const NO_HOST: &str = "http://127.0.0.1:9";

    fn temp_queue_path(test: &str) -> std::path::PathBuf {
        std::env::temp_dir()
            .join(format!("dcl-analytics-{test}-{}", uuid::Uuid::new_v4()))
            .join(QUEUE_FILE)
    }

    fn held_events(config: &SegmentConfig, count: usize) -> SegmentMetricsEvents {
        use crate::data_definition::{SegmentEvent, SegmentEventTimeSpentInWorld};
        let mut metrics = SegmentMetricsEvents::default();
        for spent in 0..count {
            metrics.add_event(
                SegmentEvent::TimeSpentInWorld(SegmentEventTimeSpentInWorld {
                    time_spent: spent as f32,
                    realm_name: "main".into(),
                }),
                config.common(),
            );
        }
        metrics
    }

    /// An app with accepted terms, two held events, a 10 s timer that has not elapsed and the
    /// queue at `path`.
    fn consented_app(path: &std::path::Path) -> App {
        bevy::tasks::IoTaskPool::get_or_init(bevy::tasks::TaskPool::new);
        let config = SegmentConfig::new("user".into(), "s".into(), "1.0".into(), None, false);
        let metrics = held_events(&config, 2);
        let mut app = App::new();
        app.init_resource::<Time>()
            .insert_resource(AppConfig {
                accepted_terms: Some(common::structs::TERMS_VERSION),
                ..Default::default()
            })
            .insert_resource(SegmentQueue::at(Some(path.to_owned()), NO_HOST.to_owned()))
            .insert_resource(SegmentMetricTimer(Timer::new(
                std::time::Duration::from_secs(10),
                TimerMode::Repeating,
            )))
            .insert_resource(metrics)
            .insert_resource(config)
            .add_event::<AppExit>()
            .add_systems(Update, queue_segment_events)
            .add_systems(Last, flush_segment_queue_at_exit);
        app
    }

    fn batches_in_file(path: &std::path::Path) -> u64 {
        let (queue, storage) = open_store(Some(path));
        assert_eq!(storage, Storage::Disk);
        queue.count().unwrap()
    }

    // The held events reach the queue in the frames after it opens, without waiting for the
    // 10 s timer.
    #[test]
    fn the_held_events_are_handed_over_as_soon_as_the_queue_opens() {
        let path = temp_queue_path("open");
        let mut app = consented_app(&path);
        for _ in 0..500 {
            app.update();
            let queue = app.world().resource::<SegmentQueue>();
            if queue.open.is_some()
                && queue
                    .handing_over
                    .as_ref()
                    .is_some_and(bevy::tasks::Task::is_finished)
            {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert_eq!(app.world().resource::<Time>().elapsed_secs(), 0.0);
        assert!(app
            .world_mut()
            .resource_mut::<SegmentMetricsEvents>()
            .take_batches("user", "key", Utc::now())
            .is_empty());
        let queue = app.world().resource::<SegmentQueue>();
        let open = queue.open.as_ref().expect("the queue opened");
        assert_eq!(open.queue.blocking_lock().count().unwrap(), 1);
        drop(app);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    // A quit before the queue has opened finishes opening it and leaves the held events in the
    // file for the next run.
    #[test]
    fn a_quit_while_the_queue_opens_keeps_the_held_events() {
        let path = temp_queue_path("exit");
        let mut app = consented_app(&path);
        app.world_mut().send_event(AppExit::Success);
        app.update();
        assert!(app.world().resource::<SegmentQueue>().open.is_none());
        drop(app);
        assert_eq!(batches_in_file(&path), 1);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    // A file SQLite can't read as a database is moved aside and a new queue opens on disk.
    #[test]
    fn a_damaged_queue_file_is_set_aside_and_replaced() {
        let path = temp_queue_path("damaged");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let garbage = b"this is not a sqlite database at all, just some garbage bytes";
        std::fs::write(&path, garbage).unwrap();

        let (mut queue, storage) = open_store(Some(&path));
        assert_eq!(storage, Storage::Disk);
        queue.enque(Message::Batch(Default::default())).unwrap();
        drop(queue);

        assert_eq!(batches_in_file(&path), 1);
        let mut corrupt = path.as_os_str().to_owned();
        corrupt.push(".corrupt");
        assert_eq!(std::fs::read(corrupt).unwrap(), garbage);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    // The queue holds the wallet address and the auth chain: only its owner may read it.
    #[cfg(unix)]
    #[test]
    fn the_queue_file_is_readable_by_its_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let mode =
            |path: &std::path::Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        let path = temp_queue_path("mode");
        drop(open_store(Some(&path)));
        assert_eq!(mode(&path), 0o600);

        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        drop(open_store(Some(&path)));
        assert_eq!(mode(&path), 0o600);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    // The debug panel shows where the batches are kept and how many wait to be sent.
    #[test]
    fn the_status_shows_the_storage_and_the_batches_queued() {
        let mut queue = SegmentQueue::at(None, NO_HOST.to_owned());
        assert_eq!(
            queue.status(),
            serde_json::json!({ "storage": "closed", "batches": null })
        );

        let mut store = segment::queue::event_queue::InMemoryAnalyticsEventQueue::new(10);
        for _ in 0..3 {
            store.enque(Message::Batch(Default::default())).unwrap();
        }
        let shared: SharedQueue = Arc::new(Mutex::new(HorizonQueue {
            inner: StoreQueue::InMemory(store),
        }));
        queue.open = Some(OpenQueue {
            daemon: AnalyticsEventSendDaemon::new(
                shared.clone(),
                None,
                "key".to_owned(),
                HttpClient::new(http_client(), NO_HOST.to_owned()),
            ),
            queue: shared,
            storage: Storage::Memory,
        });
        assert_eq!(
            queue.status(),
            serde_json::json!({ "storage": "memory", "batches": 3 })
        );
    }

    // A queued batch loses the events older than the warehouse reads before it is sent, and a
    // batch with none left is removed.
    #[test]
    fn events_past_the_horizon_are_not_sent() {
        let now = Utc::now();
        let old = now - MAX_EVENT_AGE - chrono::Duration::minutes(1);
        let mut queue = HorizonQueue {
            inner: segment::queue::event_queue::InMemoryAnalyticsEventQueue::new(10),
        };
        let batch = |items| {
            Message::Batch(Batch {
                batch: items,
                ..Default::default()
            })
        };
        queue.enque(batch(vec![track("stale", old)])).unwrap();
        queue
            .enque(batch(vec![track("stale", old), track("fresh", now)]))
            .unwrap();

        let Some(AnalyticsEvent {
            id,
            message: Message::Batch(sent),
        }) = queue.peek().unwrap()
        else {
            panic!("a batch to send");
        };
        assert_eq!(sent.batch, vec![track("fresh", now)]);
        queue.consume(id).unwrap();
        assert!(queue.peek().unwrap().is_none());
    }
}
