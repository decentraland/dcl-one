use super::{
    NatsBus, NatsHandler, NatsSubscription, PublishOutcome, RequestError, SubscriptionRegistry,
    invoke,
};
use futures::StreamExt;
use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;
use tokio::sync::{Notify, mpsc, oneshot};
use tokio::task::JoinHandle;
use tokio::time::{Instant, timeout, timeout_at};

const RECONNECT_DELAY: Duration = Duration::from_millis(250);
const PROBE_INTERVAL: Duration = Duration::from_secs(5);
/// The message set's lookup deadline also bounds local publish submission.
const BROKER_DEADLINE: Duration = crate::protocol::bus::REQUEST_DEADLINE;
pub const OUTBOUND_CAPACITY: usize = 128;
/// The message set's payload ceiling, applied to subject and payload together.
pub const MAX_PUBLISH_BYTES: usize = crate::protocol::bus::MAX_PAYLOAD_BYTES;
pub const MAX_PENDING_REQUESTS: usize = 128;
const PENDING: u8 = 0;
const SUBMITTING: u8 = 1;
const CANCELLED: u8 = 2;

struct Registration {
    subject: String,
    queue: Option<String>,
    handler: NatsHandler,
    live: Option<JoinHandle<()>>,
    restoration: Option<Restoration>,
}

struct Restoration {
    signal: Arc<Notify>,
    last_fence: Option<(Weak<Link>, u64)>,
}

impl Restoration {
    fn fenced(&mut self, link: &Arc<Link>, connects: u64) {
        if let Some((previous, count)) = &self.last_fence {
            if previous.as_ptr() == Arc::as_ptr(link) && *count == connects {
                return;
            }
            self.signal.notify_one();
        }
        self.last_fence = Some((Arc::downgrade(link), connects));
    }
}

struct Link {
    client: OnceLock<async_nats::Client>,
    revision: AtomicU64,
    ready_revision: AtomicU64,
    broken: AtomicBool,
    changed: Notify,
}

impl Default for Link {
    fn default() -> Self {
        Self {
            client: OnceLock::new(),
            revision: AtomicU64::new(1),
            ready_revision: AtomicU64::new(0),
            broken: AtomicBool::new(false),
            changed: Notify::new(),
        }
    }
}

impl Link {
    fn invalidate(&self) {
        self.revision.fetch_add(1, Ordering::SeqCst);
        self.changed.notify_one();
    }

    fn break_link(&self) {
        self.broken.store(true, Ordering::SeqCst);
        self.invalidate();
    }

    fn connected(&self) -> bool {
        !self.broken.load(Ordering::SeqCst)
            && self.client.get().is_some_and(|client| {
                client.connection_state() == async_nats::connection::State::Connected
            })
    }

    fn ready(&self) -> bool {
        self.ready_revision.load(Ordering::SeqCst) == self.revision.load(Ordering::SeqCst)
            && self.connected()
    }
}

struct Publish {
    subject: Box<str>,
    payload: Box<[u8]>,
    link: Weak<Link>,
    revision: u64,
    deadline: Instant,
    result: oneshot::Sender<PublishOutcome>,
    phase: Arc<AtomicU8>,
}

struct Request {
    subject: Box<str>,
    payload: Box<[u8]>,
    link: Weak<Link>,
    revision: u64,
    deadline: Instant,
    result: oneshot::Sender<Result<Vec<u8>, RequestError>>,
}

enum Outbound {
    Publish(Publish),
    Request(Request),
}

impl Outbound {
    fn disconnected(self) {
        match self {
            Self::Publish(publish) => {
                let _ = publish.result.send(PublishOutcome::NoConnection);
            }
            Self::Request(request) => {
                let _ = request.result.send(Err(RequestError::NoConnection));
            }
        }
    }
}

struct PendingRequest {
    revision: u64,
    deadline: Instant,
    result: oneshot::Sender<Result<Vec<u8>, RequestError>>,
}

/// One deadline shared by this link's bounded set of reply slots.
#[derive(Default)]
struct Pending {
    slots: HashMap<String, PendingRequest>,
    next: Option<Instant>,
}

impl Pending {
    fn insert(&mut self, subject: String, request: PendingRequest) {
        self.next = Some(
            self.next
                .map_or(request.deadline, |at| at.min(request.deadline)),
        );
        self.slots.insert(subject, request);
    }

    fn remove(&mut self, subject: &str) -> Option<PendingRequest> {
        let request = self.slots.remove(subject)?;
        if self.next == Some(request.deadline) {
            self.next = self.slots.values().map(|r| r.deadline).min();
        }
        Some(request)
    }

    /// Expire before restoring a lost link. An unrelated reply or publish
    /// can cancel this wait and the next iteration uses the updated deadline.
    async fn wait_for_expiry(&mut self, link: &Link) -> bool {
        let changed = tokio::select! {
            _ = link.changed.notified() => true,
            _ = async {
                match self.next {
                    Some(at) => tokio::time::sleep_until(at).await,
                    None => std::future::pending().await,
                }
            } => false,
        };
        self.expire(link);
        changed
    }

    fn expire(&mut self, link: &Link) {
        let revision = link.revision.load(Ordering::SeqCst);
        self.expire_at(Instant::now(), link.ready().then_some(revision));
    }

    fn expire_at(&mut self, now: Instant, revision: Option<u64>) {
        self.next = None;
        for (_, request) in self.slots.extract_if(|_, request| {
            if Some(request.revision) != revision
                || request.result.is_closed()
                || now >= request.deadline
            {
                return true;
            }
            self.next = Some(
                self.next
                    .map_or(request.deadline, |at| at.min(request.deadline)),
            );
            false
        }) {
            let reason = if Some(request.revision) != revision {
                RequestError::NoConnection
            } else {
                RequestError::TimedOut
            };
            let _ = request.result.send(Err(reason));
        }
    }
}

struct Requests {
    inbox: String,
    replies: async_nats::Subscriber,
    sequence: u64,
    pending: Pending,
}

impl Requests {
    async fn new(client: &async_nats::Client) -> Result<Self, ()> {
        let inbox = client.new_inbox();
        let replies = client
            .subscribe(format!("{inbox}.*"))
            .await
            .map_err(|_| ())?;
        Ok(Self {
            inbox,
            replies,
            sequence: 0,
            pending: Pending::default(),
        })
    }

    async fn submit(&mut self, client: &async_nats::Client, link: &Arc<Link>, request: Request) {
        self.pending.expire(link);
        if request.result.is_closed() {
            return;
        }
        let rejected = if !link.ready()
            || request.revision != link.revision.load(Ordering::SeqCst)
            || !request
                .link
                .upgrade()
                .is_some_and(|owner| Arc::ptr_eq(&owner, link))
        {
            Some(RequestError::NoConnection)
        } else if Instant::now() >= request.deadline {
            Some(RequestError::TimedOut)
        } else if self.pending.slots.len() >= MAX_PENDING_REQUESTS {
            Some(RequestError::Overloaded)
        } else {
            None
        };
        if let Some(error) = rejected {
            let _ = request.result.send(Err(error));
            return;
        }
        let Some(sequence) = self.sequence.checked_add(1) else {
            link.break_link();
            let _ = request.result.send(Err(RequestError::NoConnection));
            return;
        };
        self.sequence = sequence;
        let reply = format!("{}.{}", self.inbox, sequence);
        let submitted = timeout_at(
            request.deadline,
            client.publish_with_reply(
                request.subject.into_string(),
                reply.clone(),
                request.payload.into_vec().into(),
            ),
        )
        .await;
        match submitted {
            Ok(Ok(())) => {
                self.pending.insert(
                    reply,
                    PendingRequest {
                        revision: request.revision,
                        deadline: request.deadline,
                        result: request.result,
                    },
                );
            }
            Ok(Err(_)) => {
                let _ = request.result.send(Err(RequestError::Invalid));
            }
            Err(_) => {
                let _ = request.result.send(Err(RequestError::TimedOut));
            }
        }
    }

    fn receive(&mut self, link: &Link, reply: async_nats::Message) {
        let Some(request) = self.pending.remove(reply.subject.as_str()) else {
            return;
        };
        let result = if !link.ready() || request.revision != link.revision.load(Ordering::SeqCst) {
            Err(RequestError::NoConnection)
        } else if Instant::now() >= request.deadline {
            Err(RequestError::TimedOut)
        } else if reply.status == Some(async_nats::StatusCode::NO_RESPONDERS) {
            Err(RequestError::NoResponders)
        } else if reply.status.is_some() || reply.payload.len() > MAX_PUBLISH_BYTES {
            Err(RequestError::Invalid)
        } else {
            Ok(reply.payload.to_vec())
        };
        let _ = request.result.send(result);
    }
}

struct Shared {
    url: Option<String>,
    name: String,
    link: Mutex<Option<Arc<Link>>>,
    registrations: Mutex<HashMap<u64, Registration>>,
    next_id: AtomicU64,
    changed: Notify,
    tx: mpsc::Sender<Outbound>,
    rx: Mutex<Option<mpsc::Receiver<Outbound>>>,
}

impl Shared {
    fn link(&self) -> Option<Arc<Link>> {
        self.link.lock().clone()
    }

    fn invalidate(&self) {
        if let Some(link) = self.link() {
            link.invalidate();
        }
        self.changed.notify_one();
    }
}

impl SubscriptionRegistry for Shared {
    fn cancel(&self, id: u64) {
        let registration = self.registrations.lock().remove(&id);
        if let Some(registration) = registration {
            self.invalidate();
            if let Some(task) = registration.live {
                task.abort();
            }
        }
    }
}

/// Bounded, incarnation-scoped core-NATS exchanges. Only the supervisor activates subscriptions
/// and publishes, so registration races cannot create duplicate delivery loops.
pub struct BrokerBus {
    shared: Arc<Shared>,
    task: Mutex<Option<JoinHandle<()>>>,
}

impl BrokerBus {
    pub fn new(url: Option<String>, name: impl Into<String>) -> Self {
        let (tx, rx) = mpsc::channel(OUTBOUND_CAPACITY);
        Self {
            shared: Arc::new(Shared {
                url: url.map(|u| u.trim().to_string()).filter(|u| !u.is_empty()),
                name: name.into(),
                link: Mutex::new(None),
                registrations: Mutex::new(HashMap::new()),
                next_id: AtomicU64::new(0),
                changed: Notify::new(),
                tx,
                rx: Mutex::new(Some(rx)),
            }),
            task: Mutex::new(None),
        }
    }

    fn register(
        &self,
        subject: &str,
        queue: Option<&str>,
        handler: NatsHandler,
        restored: Option<Arc<Notify>>,
    ) -> NatsSubscription {
        let id = self.shared.next_id.fetch_add(1, Ordering::Relaxed);
        self.shared.registrations.lock().insert(
            id,
            Registration {
                subject: subject.into(),
                queue: queue.map(str::to_string),
                handler,
                live: None,
                restoration: restored.map(|signal| Restoration {
                    signal,
                    last_fence: None,
                }),
            },
        );
        self.shared.invalidate();
        NatsSubscription {
            registry: Arc::downgrade(&self.shared) as Weak<dyn SubscriptionRegistry>,
            id,
        }
    }

    async fn exchange(&self, subject: &str, payload: Vec<u8>) -> Result<Vec<u8>, RequestError> {
        let Some(link) = self.shared.link().filter(|link| link.ready()) else {
            return Err(RequestError::NoConnection);
        };
        if subject.len().saturating_add(payload.len()) > MAX_PUBLISH_BYTES {
            return Err(RequestError::Invalid);
        }
        let (result, receive) = oneshot::channel();
        let deadline = Instant::now() + BROKER_DEADLINE;
        let revision = link.revision.load(Ordering::SeqCst);
        self.shared
            .tx
            .try_send(Outbound::Request(Request {
                subject: subject.into(),
                payload: payload.into_boxed_slice(),
                link: Arc::downgrade(&link),
                revision,
                deadline,
                result,
            }))
            .map_err(|_| RequestError::Overloaded)?;
        let owner = Arc::downgrade(&link);
        drop(link);
        let result = timeout_at(deadline, receive)
            .await
            .map_err(|_| RequestError::TimedOut)?
            .unwrap_or(Err(RequestError::NoConnection));
        if !owner
            .upgrade()
            .is_some_and(|link| link.ready() && link.revision.load(Ordering::SeqCst) == revision)
        {
            return Err(RequestError::NoConnection);
        }
        result
    }
}

impl Drop for BrokerBus {
    fn drop(&mut self) {
        if let Some(link) = self.shared.link() {
            link.break_link();
        }
        if let Some(task) = self.task.lock().take() {
            task.abort();
        }
    }
}

#[async_trait::async_trait]
impl NatsBus for BrokerBus {
    fn is_enabled(&self) -> bool {
        self.shared.url.is_some()
    }

    fn is_connected(&self) -> bool {
        self.shared.link().is_some_and(|link| link.connected())
    }

    fn is_ready(&self) -> bool {
        !self.is_enabled() || self.shared.link().is_some_and(|link| link.ready())
    }

    fn connect(&self) {
        if !self.is_enabled() {
            return;
        }
        let mut task = self.task.lock();
        if let Some(rx) = self.shared.rx.lock().take() {
            *task = Some(crate::shared::task::spawn(supervise(
                self.shared.clone(),
                rx,
            )));
        }
    }

    fn subscribe(
        &self,
        subject: &str,
        queue: Option<&str>,
        handler: NatsHandler,
    ) -> NatsSubscription {
        self.register(subject, queue, handler, None)
    }

    fn subscribe_with_restore(
        &self,
        subject: &str,
        queue: Option<&str>,
        handler: NatsHandler,
        restored: Arc<Notify>,
    ) -> NatsSubscription {
        self.register(subject, queue, handler, Some(restored))
    }

    async fn publish(&self, subject: &str, payload: Vec<u8>) -> PublishOutcome {
        let Some(link) = self.shared.link().filter(|link| link.ready()) else {
            return PublishOutcome::NoConnection;
        };
        if subject.len().saturating_add(payload.len()) > MAX_PUBLISH_BYTES {
            return PublishOutcome::Failed;
        }
        let (result, receive) = oneshot::channel();
        let deadline = Instant::now() + BROKER_DEADLINE;
        let phase = Arc::new(AtomicU8::new(PENDING));
        let publish = Publish {
            subject: subject.into(),
            payload: payload.into_boxed_slice(),
            link: Arc::downgrade(&link),
            revision: link.revision.load(Ordering::SeqCst),
            deadline,
            result,
            phase: phase.clone(),
        };
        if self.shared.tx.try_send(Outbound::Publish(publish)).is_err() {
            return PublishOutcome::Failed;
        }
        let current = Arc::downgrade(&link);
        drop(link);
        match timeout_at(deadline, receive).await {
            Ok(Ok(outcome)) => outcome,
            _ => {
                if phase
                    .compare_exchange(PENDING, CANCELLED, Ordering::SeqCst, Ordering::SeqCst)
                    .is_ok()
                {
                    return PublishOutcome::Failed;
                }
                if let Some(link) = current.upgrade() {
                    link.break_link();
                }
                PublishOutcome::Unconfirmed
            }
        }
    }

    async fn flush(&self) -> bool {
        let Some(link) = self.shared.link().filter(|link| link.ready()) else {
            return false;
        };
        let revision = link.revision.load(Ordering::SeqCst);
        let Some(client) = link.client.get() else {
            return false;
        };
        matches!(timeout(BROKER_DEADLINE, client.flush()).await, Ok(Ok(())))
            && link.ready()
            && link.revision.load(Ordering::SeqCst) == revision
    }

    async fn request(&self, subject: &str, payload: Vec<u8>) -> Result<Vec<u8>, RequestError> {
        self.exchange(subject, payload).await
    }
}

struct LinkLifetime(Arc<Shared>, Arc<Link>);

impl Drop for LinkLifetime {
    fn drop(&mut self) {
        self.1.break_link();
        self.0.link.lock().take();
        for registration in self.0.registrations.lock().values_mut() {
            if let Some(task) = registration.live.take() {
                task.abort();
            }
        }
        super::metrics::nats_connected(false);
    }
}

struct Fence {
    inbox: String,
    replies: async_nats::Subscriber,
    sequence: u64,
}

impl Fence {
    async fn new(client: &async_nats::Client) -> Result<Self, ()> {
        let inbox = client.new_inbox();
        let replies = client.subscribe(inbox.clone()).await.map_err(|_| ())?;
        Ok(Self {
            inbox,
            replies,
            sequence: 0,
        })
    }

    async fn confirm(&mut self, client: &async_nats::Client) -> Result<(), ()> {
        self.sequence = self.sequence.checked_add(1).ok_or(())?;
        let expected = self.sequence.to_be_bytes();
        client
            .publish(self.inbox.clone(), expected.to_vec().into())
            .await
            .map_err(|_| ())?;
        while let Some(reply) = self.replies.next().await {
            if reply.payload.as_ref() == expected {
                return Ok(());
            }
        }
        Err(())
    }
}

fn options(shared: &Shared, link: &Arc<Link>) -> async_nats::ConnectOptions {
    let link = Arc::downgrade(link);
    async_nats::ConnectOptions::new()
        .name(shared.name.clone())
        .client_capacity(OUTBOUND_CAPACITY)
        .subscription_capacity(1024)
        .event_callback(move |event| {
            let link = link.clone();
            async move {
                if let Some(link) = link.upgrade() {
                    match event {
                        async_nats::Event::Connected | async_nats::Event::Disconnected => {
                            link.invalidate()
                        }
                        async_nats::Event::Closed
                        | async_nats::Event::SlowConsumer(_)
                        | async_nats::Event::ServerError(_)
                        | async_nats::Event::ClientError(_) => link.break_link(),
                        _ => {}
                    }
                }
            }
        })
}

async fn supervise(shared: Arc<Shared>, mut rx: mpsc::Receiver<Outbound>) {
    // connect() spawns this only for an enabled bus.
    let Some(url) = shared.url.clone() else {
        tracing::error!("NATS link supervisor started without a URL");
        return;
    };
    let mut delay = RECONNECT_DELAY;
    loop {
        let link = Arc::new(Link::default());
        *shared.link.lock() = Some(link.clone());
        let lifetime = LinkLifetime(shared.clone(), link.clone());
        match options(&shared, &link).connect(&url).await {
            Ok(client) => {
                let _ = link.client.set(client);
                tracing::info!("NATS link socket connected; awaiting broker round trip");
                let connected = Instant::now();
                run(&shared, &link, &mut rx).await;
                // A socket the broker accepts and drops at once is a failure
                // for the backoff: the delay resets after a link that held.
                if connected.elapsed() >= PROBE_INTERVAL {
                    delay = RECONNECT_DELAY;
                }
                tracing::warn!("NATS link broker exchange ended; rebuilding");
            }
            Err(_) => tracing::warn!("NATS link broker connect failed"),
        }
        drop(lifetime);
        drop(link);
        fail_queued(&mut rx);
        tokio::time::sleep(delay.mul_f64(0.5 + rand::random::<f64>() * 0.5)).await;
        delay = delay.saturating_mul(2).min(Duration::from_secs(5));
    }
}

/// Answers every command queued while the link was down: it was built for that link.
fn fail_queued(rx: &mut mpsc::Receiver<Outbound>) {
    while let Ok(outbound) = rx.try_recv() {
        outbound.disconnected();
    }
}

async fn activate(shared: &Shared, link: &Arc<Link>) -> Result<(), ()> {
    let registrations: Vec<_> = shared
        .registrations
        .lock()
        .iter()
        .filter(|(_, registration)| registration.live.is_none())
        .map(|(id, registration)| {
            (
                *id,
                registration.subject.clone(),
                registration.queue.clone(),
                registration.handler.clone(),
            )
        })
        .collect();
    let client = link.client.get().ok_or(())?;
    for (id, subject, queue, handler) in registrations {
        let mut subscriber = match queue {
            Some(queue) => client.queue_subscribe(subject, queue).await,
            None => client.subscribe(subject).await,
        }
        .map_err(|_| ())?;
        let current_link = Arc::downgrade(link);
        let live = crate::shared::task::spawn(async move {
            while let Some(message) = subscriber.next().await {
                invoke(&handler, message.subject.as_str(), &message.payload);
            }
            if let Some(link) = current_link.upgrade() {
                link.break_link();
            }
        });
        match shared.registrations.lock().get_mut(&id) {
            Some(registration) => registration.live = Some(live),
            None => live.abort(),
        }
    }
    Ok(())
}

async fn restore(shared: &Shared, link: &Arc<Link>, fence: &mut Fence) -> Result<(), ()> {
    if !link.connected() {
        super::metrics::nats_connected(false);
        return Ok(());
    }
    let revision = link.revision.load(Ordering::SeqCst);
    let client = link.client.get().ok_or(())?;
    let stats = client.statistics();
    let connects = stats.connects.load(Ordering::Relaxed);
    timeout(BROKER_DEADLINE, async {
        activate(shared, link).await?;
        fence.confirm(client).await
    })
    .await
    .map_err(|_| ())??;
    let mut registrations = shared.registrations.lock();
    let registrations_live = registrations.values().all(|registration| {
        registration
            .live
            .as_ref()
            .is_some_and(|task| !task.is_finished())
    });
    if registrations_live {
        link.ready_revision.store(revision, Ordering::SeqCst);
        // The supervisor can replace a client, and the SDK can reconnect within one client.
        // A registration change or a periodic probe on the same connection only renews readiness.
        if link.ready() && stats.connects.load(Ordering::Relaxed) == connects {
            for restoration in registrations
                .values_mut()
                .filter_map(|r| r.restoration.as_mut())
            {
                restoration.fenced(link, connects);
            }
        }
    }
    drop(registrations);
    super::metrics::nats_connected(link.ready());
    Ok(())
}

async fn run(shared: &Shared, link: &Arc<Link>, rx: &mut mpsc::Receiver<Outbound>) {
    let Some(client) = link.client.get() else {
        tracing::error!("NATS link ran without a connected client");
        return;
    };
    let Ok(Ok(mut fence)) = timeout(BROKER_DEADLINE, Fence::new(client)).await else {
        return;
    };
    let Ok(Ok(mut requests)) = timeout(BROKER_DEADLINE, Requests::new(client)).await else {
        return;
    };
    let mut probe = tokio::time::interval(PROBE_INTERVAL);
    probe.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        if link.broken.load(Ordering::SeqCst) {
            return;
        }
        tokio::select! {
            changed = requests.pending.wait_for_expiry(link) => {
                if changed && (link.broken.load(Ordering::SeqCst) || restore(shared, link, &mut fence).await.is_err()) {
                    return;
                }
            }
            reply = requests.replies.next() => {
                let Some(reply) = reply else { return };
                requests.receive(link, reply);
            }
            _ = probe.tick() => {
                if restore(shared, link, &mut fence).await.is_err() { return; }
            }
            _ = shared.changed.notified() => {
                if restore(shared, link, &mut fence).await.is_err() { return; }
            }
            outbound = rx.recv() => {
                let Some(outbound) = outbound else { return };
                let publish = match outbound {
                    Outbound::Request(request) => {
                        requests.submit(client, link, request).await;
                        continue;
                    }
                    Outbound::Publish(publish) => publish,
                };
                if publish.result.is_closed() { continue; }
                if !link.ready() || publish.revision != link.revision.load(Ordering::SeqCst)
                    || !publish.link.upgrade().is_some_and(|owner| Arc::ptr_eq(&owner, link)) {
                    let _ = publish.result.send(PublishOutcome::NoConnection);
                    continue;
                }
                if Instant::now() >= publish.deadline {
                    let _ = publish.result.send(PublishOutcome::Failed);
                    continue;
                }
                if publish.phase.compare_exchange(PENDING, SUBMITTING, Ordering::SeqCst, Ordering::SeqCst).is_err() {
                    let _ = publish.result.send(PublishOutcome::Failed);
                    continue;
                }
                let outcome = timeout_at(publish.deadline, async {
                    client.publish(publish.subject.into_string(), publish.payload.into_vec().into())
                        .await.map_err(|_| PublishOutcome::Failed)?;
                    if link.ready() && publish.revision == link.revision.load(Ordering::SeqCst) {
                        Ok(PublishOutcome::Submitted)
                    } else {
                        Err(PublishOutcome::Unconfirmed)
                    }
                }).await.unwrap_or(Err(PublishOutcome::Unconfirmed)).unwrap_or_else(|outcome| outcome);
                let _ = publish.result.send(outcome);
                if outcome == PublishOutcome::Unconfirmed { return; }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_expiry_follows_the_earliest_live_reply_slot() {
        let now = Instant::now();
        let mut pending = Pending::default();
        let mut request = |name: &str, deadline| {
            let (result, receiver) = oneshot::channel();
            pending.insert(
                name.into(),
                PendingRequest {
                    revision: 1,
                    deadline,
                    result,
                },
            );
            receiver
        };
        let mut late = request("late", now + BROKER_DEADLINE);
        let mut early = request("early", now);
        drop(request("cancelled", now + BROKER_DEADLINE));
        assert_eq!(pending.next, Some(now));
        pending.expire_at(now, Some(1));
        assert_eq!(early.try_recv().unwrap(), Err(RequestError::TimedOut));
        assert_eq!(pending.slots.len(), 1);
        assert_eq!(pending.next, Some(now + BROKER_DEADLINE));
        pending.expire_at(now, Some(2));
        assert_eq!(late.try_recv().unwrap(), Err(RequestError::NoConnection));
        assert_eq!(pending.next, None);
        assert!(pending.remove("late").is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn invalidation_wakes_requests_before_their_deadline_and_deadlines_wake_without_a_probe()
    {
        let mut pending = Pending::default();
        let link = Link::default();
        let now = Instant::now();
        let (result, receiver) = oneshot::channel();
        pending.insert(
            "pending".into(),
            PendingRequest {
                revision: 1,
                deadline: now + BROKER_DEADLINE,
                result,
            },
        );
        link.invalidate();
        assert!(pending.wait_for_expiry(&link).await);
        assert_eq!(receiver.await.unwrap(), Err(RequestError::NoConnection));
        assert_eq!(Instant::now(), now);
        let (result, _receiver) = oneshot::channel();
        pending.insert(
            "next".into(),
            PendingRequest {
                revision: 2,
                deadline: now + BROKER_DEADLINE,
                result,
            },
        );
        assert!(!pending.wait_for_expiry(&link).await);
        assert_eq!(Instant::now(), now + BROKER_DEADLINE);
        assert!(pending.slots.is_empty());
    }

    #[tokio::test]
    #[ignore = "requires BUS_PUBLISH_TEST_URL pointing to an isolated test-owned broker"]
    async fn publish_submits_without_a_per_message_broker_fence() {
        let url = std::env::var("BUS_PUBLISH_TEST_URL").expect("test-owned broker URL");
        let observer = async_nats::connect(url.clone()).await.unwrap();
        let mut fences = observer.subscribe("_INBOX.>").await.unwrap();
        let mut positions = observer.subscribe("test.position").await.unwrap();
        observer.flush().await.unwrap();
        let bus = BrokerBus::new(Some(url), "publish-without-fence-test");
        bus.connect();
        timeout(Duration::from_secs(12), async {
            while !bus.is_ready() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("ready");
        // Startup/readiness exchanges are independent of publication.
        while timeout(Duration::from_millis(50), fences.next())
            .await
            .is_ok()
        {}
        for sequence in 0_u8..32 {
            assert_eq!(
                bus.publish("test.position", vec![sequence]).await,
                PublishOutcome::Submitted
            );
            let message = timeout(Duration::from_secs(2), positions.next())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(message.payload.as_ref(), &[sequence]);
        }
        assert!(
            timeout(Duration::from_millis(100), fences.next())
                .await
                .is_err(),
            "ordinary publications must not generate private-inbox confirmation traffic"
        );
        // The periodic transport fence remains: it does not acknowledge these publications.
        assert!(
            timeout(Duration::from_secs(6), fences.next())
                .await
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn a_late_probe_cannot_overwrite_newer_link_invalidation() {
        let link = Link::default();
        let probed = link.revision.load(Ordering::SeqCst);
        link.invalidate();
        link.ready_revision.store(probed, Ordering::SeqCst);
        assert_ne!(
            link.ready_revision.load(Ordering::SeqCst),
            link.revision.load(Ordering::SeqCst)
        );
        assert!(!link.ready());
    }

    #[tokio::test]
    async fn registrations_are_owned_by_the_supervisor_and_cancelled_before_activation() {
        let bus = Arc::new(BrokerBus::new(Some("nats://127.0.0.1:1".into()), "test"));
        let mut racers = Vec::new();
        for _ in 0..8 {
            let bus = bus.clone();
            racers.push(tokio::spawn(async move {
                bus.subscribe("peer.*.cluster_change", Some("mint"), Arc::new(|_, _| {}))
            }));
        }
        let mut subscriptions = Vec::new();
        for racer in racers {
            subscriptions.push(racer.await.unwrap());
        }
        let registrations = bus.shared.registrations.lock();
        assert_eq!(registrations.len(), 8);
        assert!(
            registrations
                .values()
                .all(|registration| registration.live.is_none())
        );
        drop(registrations);
        drop(subscriptions);
        assert!(bus.shared.registrations.lock().is_empty());
    }
}

#[cfg(test)]
mod publish_load;
