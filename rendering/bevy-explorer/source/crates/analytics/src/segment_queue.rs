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

/// Batches the queue keeps; past this the oldest go.
const QUEUE_BATCHES: u32 = 200;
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

/// The queue: opening, then open with its daemon running.
#[derive(Resource, Default)]
pub(crate) struct SegmentQueue {
    opening: Option<Task<Opened>>,
    open: Option<OpenQueue>,
    /// The hand-over of held events under way, with the write of the queue's file on the web.
    handing_over: Option<Task<()>>,
}

struct Opened {
    queue: StoreQueue,
    #[cfg(not(target_arch = "wasm32"))]
    runtime: tokio::runtime::Handle,
}

struct OpenQueue {
    queue: SharedQueue,
    daemon: AnalyticsEventSendDaemon<HttpClient>,
}

/// Every [`SegmentMetricTimer`] tick once the terms are accepted: opens the queue, then hands it
/// the held events (on the web, then writes the queue's file). On the web it runs on the engine
/// worker, whose event loop runs the daemon.
pub(crate) fn queue_segment_events(
    time: Res<Time>,
    mut timer: ResMut<SegmentMetricTimer>,
    mut metrics: ResMut<SegmentMetricsEvents>,
    mut queue: ResMut<SegmentQueue>,
    config: Res<SegmentConfig>,
    app_config: Res<AppConfig>,
    _js: JsThread,
) {
    if !timer.0.tick(time.delta()).just_finished() || !app_config.terms_accepted() {
        return;
    }
    if queue.open.is_none() {
        let opening = queue
            .opening
            .get_or_insert_with(|| IoTaskPool::get().spawn_compat(open_queue()));
        let Some(opened) = opening.complete() else {
            return;
        };
        queue.opening = None;
        queue.open = Some(start(opened, config.write_key()));
    }
    if let Some(mut handing_over) = queue.handing_over.take() {
        if handing_over.complete().is_none() {
            queue.handing_over = Some(handing_over);
            return;
        }
    }
    let batches = metrics.take_batches(config.user_id(), config.write_key(), Utc::now());
    let shared = queue.open.as_ref().expect("opened above").queue.clone();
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

/// On exit, natively: the hand-over under way finishes and the events still held are queued, so
/// the next run sends them; then the daemon stops. The web has no last frame to rely on.
pub(crate) fn flush_segment_queue_at_exit(
    mut exit: EventReader<AppExit>,
    #[cfg(not(target_arch = "wasm32"))] mut metrics: ResMut<SegmentMetricsEvents>,
    mut queue: ResMut<SegmentQueue>,
    #[cfg(not(target_arch = "wasm32"))] config: Res<SegmentConfig>,
) {
    if exit.read().last().is_none() {
        return;
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        if let Some(handing_over) = queue.handing_over.take() {
            bevy::tasks::block_on(handing_over);
        }
        if let Some(open) = queue.open.as_ref() {
            let batches = metrics.take_batches(config.user_id(), config.write_key(), Utc::now());
            enque_all(&mut open.queue.blocking_lock(), batches);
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
/// instance holds it, it is damaged, the storage is unavailable).
async fn open_queue() -> Opened {
    #[cfg(not(target_arch = "wasm32"))]
    {
        use segment::queue::event_queue::{
            CombinedAnalyticsEventQueue, CombinedAnalyticsEventQueueNewResult,
        };
        let path = platform::project_directories().map(|dirs| {
            let _ = std::fs::create_dir_all(dirs.config_dir());
            dirs.config_dir().join(QUEUE_FILE)
        });
        let queue = match path
            .map(|path| CombinedAnalyticsEventQueue::new(path, Some(QUEUE_BATCHES)))
        {
            Some(CombinedAnalyticsEventQueueNewResult::Persistent(queue)) => queue,
            Some(CombinedAnalyticsEventQueueNewResult::FallbackToInMemory(queue, e)) => {
                warn!("analytics queue kept in memory: {e}");
                queue
            }
            None => {
                warn!("analytics queue kept in memory: no config directory");
                CombinedAnalyticsEventQueue::InMemory(
                    segment::queue::event_queue::InMemoryAnalyticsEventQueue::new(QUEUE_BATCHES),
                )
            }
        };
        Opened {
            queue,
            runtime: tokio::runtime::Handle::current(),
        }
    }
    #[cfg(target_arch = "wasm32")]
    {
        let queue =
            match segment::queue::opfs::OpfsAnalyticsEventQueue::open(QUEUE_FILE, QUEUE_BATCHES)
                .await
            {
                Ok(queue) => WebQueue::Opfs(queue),
                Err(e) => {
                    warn!("analytics queue kept in memory: {e}");
                    WebQueue::InMemory(
                        segment::queue::event_queue::InMemoryAnalyticsEventQueue::new(
                            QUEUE_BATCHES,
                        ),
                    )
                }
            };
        Opened { queue }
    }
}

/// The open queue with its daemon sending to [`SEGMENT_HOST`].
fn start(opened: Opened, write_key: &str) -> OpenQueue {
    let queue: SharedQueue = Arc::new(Mutex::new(HorizonQueue {
        inner: opened.queue,
    }));
    let mut daemon = AnalyticsEventSendDaemon::new(
        queue.clone(),
        None,
        write_key.to_owned(),
        HttpClient::new(http_client(), SEGMENT_HOST.to_owned()),
    );
    let on_failure = |failure: SendFailure<'_>| match failure {
        SendFailure::WillRetry(e) => warn!("analytics batch not sent, retrying: {e}"),
        SendFailure::WillDrop(e) => warn!("analytics batch dropped: {e}"),
    };
    #[cfg(not(target_arch = "wasm32"))]
    daemon.start(opened.runtime, on_failure);
    #[cfg(target_arch = "wasm32")]
    daemon.start_local(on_failure);
    OpenQueue { queue, daemon }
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
            .init_resource::<SegmentQueue>()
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
