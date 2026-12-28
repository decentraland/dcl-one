//! Supervise one media-only relay per active audience. The subprocess receives
//! only two scoped tokens and expires after 15 seconds without a fresh check.
use super::{
    AccessToken, Address, ApiError, CommsState, Duration, Publisher, ResolvedRoom, RoomBans,
    SharedState, Uuid, VideoGrants, classify_publisher, is_scene_banned, now_ms,
    public_audience_scene, scene_ban_key, viewer_admitted, watcher_wallet,
};
use crate::gatekeeper::livekit::{LiveKit, ParticipantInfo};
use crate::jobs::Jobs;
use crate::metrics::declarations::{
    CAST_RELAY_EXITS, CAST_RELAY_PROBE_SATURATION, CAST_RELAY_SATURATION, CAST_RELAY_SPAWNS,
    CAST_RELAY_TRACK_FAILURES, CAST_RELAYS_ACTIVE,
};
use futures::{StreamExt, stream::FuturesUnordered};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    process::Stdio,
};
use tokio::{
    io::AsyncWriteExt,
    process::{Child, Command},
    sync::Semaphore,
    time::{MissedTickBehavior, interval, timeout},
};
use tokio_util::sync::CancellationToken;

#[path = "streaming_relay_lease.rs"]
mod lease;

pub(super) const PUBLISHER: &str = "stream:cast-relay";
const PERIOD: Duration = Duration::from_secs(5);
const STARTUP_CHECKS: usize = 8;
const BACKOFF: Duration = Duration::from_secs(30);

fn access_id(room: &str) -> Option<Uuid> {
    let raw = room.strip_prefix("cast-view:")?;
    let id = Uuid::parse_str(raw).ok()?;
    (id.to_string() == raw).then_some(id)
}

#[derive(sqlx::FromRow)]
struct Broadcast {
    id: Uuid,
    place_id: String,
    room_id: String,
    ingress_id: Option<String>,
}

async fn current(
    state: &CommsState,
    room: &str,
) -> Result<Option<(Broadcast, ResolvedRoom)>, ApiError> {
    let Some(id) = access_id(room) else {
        return Ok(None);
    };
    let row: Option<Broadcast> = sqlx::query_as(
        "SELECT id, place_id, room_id, ingress_id FROM social.scene_stream_access
         WHERE id = $1 AND active AND room_id IS NOT NULL
         AND COALESCE(expiration_time, created_at + interval '4 days') > timezone('UTC', now())",
    )
    .bind(id)
    .fetch_optional(&state.pool)
    .await?;
    let Some(row) = row else { return Ok(None) };
    let Some(scene) = public_audience_scene(state, &row.room_id).await? else {
        return Ok(None);
    };
    if scene.realm.world().is_some()
        && super::access_by_room(&state.pool, &row.room_id)
            .await?
            .is_none_or(|winner| winner.id != id)
    {
        return Ok(None);
    }
    Ok(Some((row, scene)))
}

pub(super) async fn audience_scene(
    state: &CommsState,
    room: &str,
) -> Result<Option<ResolvedRoom>, ApiError> {
    Ok(current(state, room).await?.map(|(_, scene)| scene))
}

fn grants(room: &str, publishing: bool) -> VideoGrants {
    VideoGrants {
        room_join: true,
        room: room.to_owned(),
        can_publish: publishing,
        can_subscribe: !publishing,
        can_publish_data: false,
        // Only the output updates its own liveness attribute.
        can_update_own_metadata: publishing,
        room_list: Some(false),
        can_publish_sources: None,
    }
}

fn startup_line(
    lk: &LiveKit,
    room: &str,
    row: &Broadcast,
    ingress: &str,
    launch: &str,
) -> std::io::Result<Vec<u8>> {
    let reader = AccessToken::new(
        &lk.api_key,
        &lk.api_secret,
        format!("cast-reader:{}", Uuid::new_v4()),
        grants(&row.room_id, false),
    )
    .to_hidden_jwt()
    .map_err(std::io::Error::other)?;
    let publisher = AccessToken::new(&lk.api_key, &lk.api_secret, PUBLISHER, grants(room, true))
        .with_attribute(lease::LAUNCH_ID, launch)
        .with_metadata(r#"{"role":"streamer","displayName":"Cast"}"#)
        .to_jwt()
        .map_err(std::io::Error::other)?;
    // Follow cast_presenter's server-side endpoint selection.
    let connect_url = if lk.api_url.is_empty() {
        lk.client_url.clone()
    } else {
        crate::gatekeeper::livekit::client_ws_url(&lk.api_url)
    };
    let mut line = serde_json::to_vec(&serde_json::json!({
        "URL": connect_url,
        "Reader": reader,
        "Publisher": publisher,
        "AccessID": row.id,
        "Place": row.place_id,
        "Source": row.room_id,
        "Ingress": ingress
    }))?;
    line.push(b'\n');
    Ok(line)
}

fn start(
    state: &CommsState,
    room: &str,
    row: &Broadcast,
    ingress: &str,
    binary: &str,
    launch: &str,
) -> std::io::Result<(Child, Vec<u8>)> {
    let line = startup_line(&state.livekit, room, row, ingress, launch)?;
    let child = Command::new(binary)
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    Ok((child, line))
}

enum Decision {
    Stop,
    Retire,
    Wait,
    Run(Broadcast, String, Box<Sweep>),
}

async fn admitted(
    state: &CommsState,
    scene: &ResolvedRoom,
    key: &crate::access::SceneBanKey,
    wallet: &Address,
) -> Result<bool, ApiError> {
    Ok(!is_scene_banned(state, key, wallet).await?
        && super::super::barred(state, wallet, None).await?.is_none()
        && viewer_admitted(state, scene, wallet, None).await?)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Viewer {
    Approved,
    Unverified,
    Removed,
    RemovalFailed,
}

const VIEWER_BATCH: usize = 8;

struct Sweep {
    scene: ResolvedRoom,
    key: crate::access::SceneBanKey,
    viewers: std::collections::hash_map::IntoIter<Option<Address>, Vec<String>>,
}

// Renewal only needs one verified viewer. Leave the rest of the snapshot for
// the room's independent sweep. Never count an unavailable lookup as approval.
async fn authorize<I: Iterator, F, Fut>(viewers: &mut I, verify: F) -> Result<(), Decision>
where
    F: Fn(I::Item) -> Fut,
    Fut: Future<Output = Viewer>,
{
    let mut unavailable = false;
    loop {
        let mut batch: FuturesUnordered<_> =
            viewers.by_ref().take(VIEWER_BATCH).map(&verify).collect();
        if batch.is_empty() {
            return Err(if unavailable {
                Decision::Wait
            } else {
                Decision::Stop
            });
        }
        let mut approved = false;
        while let Some(result) = batch.next().await {
            match result {
                Viewer::RemovalFailed => return Err(Decision::Stop),
                Viewer::Approved => approved = true,
                Viewer::Unverified => unavailable = true,
                Viewer::Removed => {}
            }
        }
        if approved {
            return Ok(());
        }
    }
}

async fn sweep(state: &CommsState, room: &str, pending: Sweep) -> bool {
    let Sweep {
        scene,
        key,
        viewers,
    } = pending;
    let mut checks = futures::stream::iter(viewers)
        .map(|p| verify(state, room, &scene, &key, p))
        .buffer_unordered(VIEWER_BATCH);
    while let Some(result) = checks.next().await {
        if result == Viewer::RemovalFailed {
            return false;
        }
    }
    true
}

// Every signed session for a wallet shares the same moderation decision.
fn sessions(participants: Vec<ParticipantInfo>) -> HashMap<Option<Address>, Vec<String>> {
    let mut groups = HashMap::<_, Vec<_>>::new();
    for p in participants {
        if p.identity != PUBLISHER {
            groups
                .entry(watcher_wallet(&p.identity, &p.attributes))
                .or_default()
                .push(p.identity);
        }
    }
    groups
}

async fn verify(
    state: &CommsState,
    room: &str,
    scene: &ResolvedRoom,
    key: &crate::access::SceneBanKey,
    (wallet, identities): (Option<Address>, Vec<String>),
) -> Viewer {
    if let Some(wallet) = wallet {
        match timeout(
            Duration::from_millis(1500),
            admitted(state, scene, key, &wallet),
        )
        .await
        {
            Ok(Ok(true)) => return Viewer::Approved,
            Ok(Ok(false)) => {}
            _ => {
                tracing::warn!(room, "Cast viewer policy lookup unavailable");
                return Viewer::Unverified;
            }
        }
    }
    let service = state.room_service();
    let cutoff = Some(now_ms() / 1000);
    let service = &service;
    let removed = remove_sessions(identities, |identity| async move {
        use crate::shared::livekit::RoomServiceError;
        let request = || service.remove_participant_with_cutoff(room, &identity, cutoff);
        match timeout(Duration::from_secs(1), request()).await {
            // A viewer already gone is Ok(Removal::Absent).
            Ok(Ok(_)) => true,
            Err(_)
            | Ok(Err(RoomServiceError::Request | RoomServiceError::Status(429 | 500..=599))) => {
                tokio::time::sleep(Duration::from_millis(100)).await;
                request().await.is_ok()
            }
            Ok(Err(_)) => false,
        }
    })
    .await;
    if !removed {
        tracing::warn!(room, "Cast viewer removal failed, stopping broadcast");
        return Viewer::RemovalFailed;
    }
    Viewer::Removed
}

// Start one concurrent batch per inventory so legacy sessions cannot extend
// the renewal deadline. The next inventory picks up unstarted sessions. Every
// started removal must succeed, including when another finishes immediately.
async fn remove_sessions<F: Future<Output = bool>>(
    identities: Vec<String>,
    remove: impl Fn(String) -> F,
) -> bool {
    let mut batch: FuturesUnordered<_> = identities
        .into_iter()
        .take(VIEWER_BATCH)
        .map(remove)
        .collect();
    timeout(Duration::from_secs(3), async {
        while let Some(removed) = batch.next().await {
            if !removed {
                return false;
            }
        }
        true
    })
    .await
    .unwrap_or(false)
}

fn fresh(p: &ParticipantInfo, now: i64, observed: &mut Option<(String, i64)>) -> bool {
    let first = observed.get_or_insert_with(|| (p.sid.clone(), now));
    if first.0 != p.sid {
        *first = (p.sid.clone(), now);
    }
    let last = p
        .attributes
        .get("relayHeartbeat")
        .and_then(|s| s.parse::<i64>().ok())
        .or_else(|| p.joined_at.and_then(|s| s.checked_mul(1000)))
        .unwrap_or(first.1);
    now.saturating_sub(last) < 15_000
}

async fn check(
    state: &CommsState,
    room: &str,
    running: bool,
    observed: &mut Option<(String, i64)>,
) -> Result<Decision, ApiError> {
    let service = state.room_service();
    let fault = |_| ApiError::internal("Cast relay room unavailable");
    let participants = service.list_participants(room).await.map_err(fault)?;
    if !running
        && let Some(p) = participants.iter().find(|p| p.identity == PUBLISHER)
        && fresh(p, now_ms(), observed)
    {
        return Ok(Decision::Wait);
    }
    let Some((row, scene)) = current(state, room).await? else {
        return Ok(Decision::Retire);
    };
    let RoomBans::Key(key) = scene_ban_key(state, &scene).await? else {
        return Ok(Decision::Retire);
    };
    let mut viewers = sessions(participants).into_iter();
    if let Err(refusal) = authorize(&mut viewers, |p| verify(state, room, &scene, &key, p)).await {
        return Ok(refusal);
    }
    // Both inventories must be current. Fetch them in parallel so their
    // latencies do not add up inside the renewal deadline.
    let ingress = async {
        match row.ingress_id.as_deref().filter(|s| !s.is_empty()) {
            Some(id) => state.ingress().broadcast_identity(id, &row.room_id).await,
            None => Ok(None),
        }
    };
    let (ingress, sources) =
        tokio::try_join!(ingress, service.strict_identities(&row.room_id)).map_err(fault)?;
    let ingress = ingress.unwrap_or_default();
    if !sources.iter().any(|id| {
        (!ingress.is_empty() && id == &ingress)
            || classify_publisher(id, &row.room_id) == Publisher::Tagged(row.id)
    }) {
        return Ok(Decision::Stop);
    }
    Ok(Decision::Run(
        row,
        ingress,
        Box::new(Sweep {
            scene,
            key,
            viewers,
        }),
    ))
}

#[cfg(test)]
pub(crate) async fn retires(state: &CommsState, room: &str) -> bool {
    matches!(
        check(state, room, true, &mut None).await,
        Ok(Decision::Retire)
    )
}

async fn send(child: &mut Child, line: &[u8]) -> bool {
    let Some(stdin) = child.stdin.as_mut() else {
        return false;
    };
    matches!(
        timeout(Duration::from_secs(1), stdin.write_all(line)).await,
        Ok(Ok(()))
    )
}

// Child diagnostics can include SDK output. Never forward arbitrary text or
// allow a long unterminated line to grow the supervisor's buffer.
async fn track_failures(
    stderr: impl tokio::io::AsyncRead + Unpin,
    mut record: impl FnMut(&'static str),
) -> std::io::Result<()> {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
    let mut reader = BufReader::new(stderr);
    let mut line = Vec::with_capacity(128);
    let mut oversized = false;
    loop {
        line.clear();
        if (&mut reader).take(128).read_until(b'\n', &mut line).await? == 0 {
            return Ok(());
        }
        if !line.ends_with(b"\n") {
            oversized = true;
            continue;
        }
        if oversized {
            oversized = false;
            continue;
        }
        match line.as_slice() {
            b"cast-relay: track subscription failed\n" => record("subscribe"),
            b"cast-relay: track creation failed\n" => record("create"),
            b"cast-relay: track publication failed\n" => record("publish"),
            b"cast-relay: track write failed\n" => record("write"),
            _ => {}
        }
    }
}

fn monitor_tracks(
    stderr: tokio::process::ChildStderr,
    room: String,
) -> tokio::task::JoinHandle<()> {
    crate::shared::task::spawn(async move {
        let mut next_warning = tokio::time::Instant::now();
        let result = track_failures(stderr, |operation| {
            CAST_RELAY_TRACK_FAILURES.handle([operation]).increment(1);
            let now = tokio::time::Instant::now();
            if now >= next_warning {
                tracing::warn!(room, operation, "Cast relay track failed");
                next_warning = now + BACKOFF;
            }
        })
        .await;
        if result.is_err() {
            tracing::warn!(room, "Cast relay diagnostics unavailable");
        }
    })
}

async fn backoff(cancel: &CancellationToken) {
    tokio::select! {
        _ = cancel.cancelled() => {}
        _ = tokio::time::sleep(BACKOFF) => {}
    }
}

struct Worker<'a> {
    diagnostics: Option<tokio::task::JoinHandle<()>>,
    child: Child,
    _slot: tokio::sync::SemaphorePermit<'a>,
    source: String,
    place: String,
    ingress: String,
}

impl Drop for Worker<'_> {
    fn drop(&mut self) {
        if let Some(task) = &self.diagnostics {
            task.abort();
        }
        CAST_RELAYS_ACTIVE.handle([]).decrement(1.0);
        CAST_RELAY_EXITS.handle([]).increment(1);
    }
}

async fn stop(child: &mut Child) {
    drop(child.stdin.take());
    if timeout(PERIOD, child.wait()).await.is_err() {
        let _ = child.kill().await;
    }
}

/// Each room owns its authorization clock. A slow check never blocks another
/// room, and no stale decision can extend the media process's watchdog.
async fn supervise(
    state: &CommsState,
    room: &str,
    binary: &str,
    slots: &Semaphore,
    cancel: &CancellationToken,
    startup: tokio::sync::SemaphorePermit<'_>,
    observed: &mut Option<(String, i64)>,
) {
    let mut worker: Option<Worker<'_>> = None;
    let mut startup = Some(startup);
    // Owned by this supervisor, so dropping the room cancels outstanding lookups.
    let mut sweeps = FuturesUnordered::new();
    let mut ticks = interval(PERIOD);
    ticks.set_missed_tick_behavior(MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            _ = cancel.cancelled() => break,
            Some(false) = sweeps.next(), if !sweeps.is_empty() => break,
            _ = ticks.tick() => {}
        }
        if let Some(active) = &mut worker {
            match active.child.try_wait() {
                Ok(None) => {}
                status => {
                    let reason = match &status {
                        Ok(Some(exit)) => match exit.code() {
                            Some(0) => "shutdown",
                            Some(2) => "invalid startup configuration",
                            Some(3) => "renewal expired",
                            Some(4) => "room disconnected",
                            Some(5) => "connection failed",
                            Some(9) => "shutdown timed out",
                            _ => "unexpected termination",
                        },
                        _ => "child status unavailable",
                    };
                    tracing::info!(room, ?status, reason, "Cast relay exited");
                    drop(worker.take());
                    if !matches!(status,Ok(Some(exit)) if exit.success()) {
                        drop(sweeps);
                        backoff(cancel).await;
                    }
                    return;
                }
            }
        }
        let decision = tokio::select! {
            _ = cancel.cancelled() => break,
            Some(false) = sweeps.next(), if !sweeps.is_empty() => break,
            result = timeout(PERIOD, check(state, room, worker.is_some(), observed)) => result,
        };
        match decision {
            Ok(Ok(Decision::Stop)) => break,
            Ok(Ok(Decision::Wait)) => {
                // Discovery retains first sighting without holding a startup permit.
                if worker.is_none() {
                    break;
                }
            }
            Ok(Ok(Decision::Retire)) => {
                if let Err(error) = state.room_service().delete_room(room).await {
                    tracing::warn!(room, %error, "Cast audience closure failed");
                }
                break;
            }
            Ok(Ok(Decision::Run(row, ingress, pending))) => {
                // Do not restart a slow sweep at the front of the audience each tick.
                if sweeps.is_empty() && pending.viewers.len() > 0 {
                    sweeps.push(sweep(state, room, *pending));
                }
                if let Some(active) = &mut worker {
                    if active.source != row.room_id
                        || active.place != row.place_id
                        || active.ingress != ingress
                        || !send(&mut active.child, b"renew\n").await
                    {
                        break;
                    }
                } else {
                    let Ok(permit) = slots.try_acquire() else {
                        break;
                    };
                    let lease = tokio::select! {
                        _ = cancel.cancelled() => break,
                        Some(false) = sweeps.next(), if !sweeps.is_empty() => break,
                        result = timeout(Duration::from_secs(2), lease::claim(state, room, observed)) => {
                            let Ok(Some(lease)) = result else { break };
                            lease
                        }
                    };
                    let launch = Uuid::new_v4().to_string();
                    let Ok((mut child, line)) = start(state, room, &row, &ingress, binary, &launch)
                    else {
                        tracing::error!(room, "Cast relay launch failed");
                        drop(lease);
                        drop(permit);
                        drop(startup.take());
                        drop(sweeps);
                        backoff(cancel).await;
                        break;
                    };
                    CAST_RELAY_SPAWNS.handle([]).increment(1);
                    tracing::info!(room, "Cast relay started");
                    CAST_RELAYS_ACTIVE.handle([]).increment(1.0);
                    let active = worker.insert(Worker {
                        diagnostics: child
                            .stderr
                            .take()
                            .map(|stderr| monitor_tracks(stderr, room.to_owned())),
                        child,
                        _slot: permit,
                        source: row.room_id,
                        place: row.place_id,
                        ingress,
                    });
                    let service = state.room_service();
                    let registered = send(&mut active.child, &line).await
                        && tokio::select! {
                            _ = cancel.cancelled() => false,
                            Some(false) = sweeps.next(), if !sweeps.is_empty() => false,
                            ready = lease::registered(&launch, || async {
                                service.get_participant(room, PUBLISHER).await.ok().flatten()
                            }) => ready,
                        };
                    if !registered {
                        // Stop a late child before another replica can claim the room.
                        tracing::warn!(room, "Cast publisher registration failed or cancelled");
                        if !matches!(
                            timeout(Duration::from_secs(2), active.child.kill()).await,
                            Ok(Ok(()))
                        ) {
                            tracing::warn!(room, "Cast child termination unconfirmed");
                        }
                        drop(worker.take());
                        drop(lease);
                        drop(startup.take());
                        drop(sweeps);
                        backoff(cancel).await;
                        return;
                    }
                    drop(lease);
                    drop(startup.take());
                }
            }
            _ => {
                tracing::warn!(room, "Cast check unavailable, withholding renewal");
                if worker.is_none() {
                    break;
                }
            }
        }
    }
    if let Some(mut active) = worker {
        stop(&mut active.child).await;
    }
}

#[derive(Default)]
struct ProbeSchedule {
    cursor: String,
    listed: Option<HashSet<String>>,
    pending: VecDeque<String>,
    rotate_next: bool,
}

// Reserve half of each scan for newly listed rooms. The
// rotating remainder keeps checking remote publishers even under churn.
// Separate startup permits keep probes from queuing in front of renewals.
fn candidates(
    mut rooms: Vec<String>,
    active: &HashSet<String>,
    observations: &mut HashMap<String, (String, i64)>,
    schedule: &mut ProbeSchedule,
    limit: usize,
) -> (Vec<String>, bool) {
    rooms.retain(|room| access_id(room).is_some());
    rooms.sort_unstable();
    rooms.dedup();
    observations.retain(|room, _| rooms.binary_search(room).is_ok());
    // The first inventory is the cold backlog. Queue arrivals since then in
    // discovery order, including those seen while all probes were busy.
    let listed: HashSet<_> = rooms.iter().cloned().collect();
    schedule
        .pending
        .retain(|room| listed.contains(room) && !active.contains(room));
    rooms.retain(|room| !active.contains(room));
    if let Some(previous) = schedule.listed.replace(listed) {
        schedule.pending.extend(
            rooms
                .iter()
                .filter(|room| !previous.contains(*room))
                .cloned(),
        );
    }
    let offset = rooms.partition_point(|room| room <= &schedule.cursor);
    rooms.rotate_left(offset);
    // With a single probe alternate between arrivals and normal rotation.
    let priority = if limit == 1 && !schedule.rotate_next {
        1
    } else {
        limit / 2
    };
    let count = priority.min(schedule.pending.len());
    let mut selected: Vec<_> = schedule.pending.drain(..count).collect();
    if limit > 0 {
        schedule.rotate_next = limit == 1 && count > 0;
    }
    rooms.retain(|room| !selected.contains(room));
    let deferred = rooms.len() > limit - selected.len();
    rooms.truncate(limit - selected.len());
    if let Some(last) = rooms.last() {
        schedule.cursor.clone_from(last);
    }
    // Normal rotation may also have picked up pending rooms.
    schedule.pending.retain(|room| !rooms.contains(room));
    selected.extend(rooms);
    (selected, deferred)
}

pub(crate) fn run_cast_relay(state: &SharedState, jobs: &Jobs) {
    if !state.livekit.configured {
        return;
    }
    let Some(binary) = state.settings.cast_relay_bin.clone() else {
        tracing::error!("CAST_RELAY_BIN missing, Cast playback unavailable");
        return;
    };
    CAST_RELAYS_ACTIVE.handle([]).set(0.0);
    CAST_RELAY_SPAWNS.handle([]).increment(0);
    CAST_RELAY_EXITS.handle([]).increment(0);
    CAST_RELAY_SATURATION.handle([]).increment(0);
    CAST_RELAY_PROBE_SATURATION.handle([]).increment(0);
    let state = state.clone();
    jobs.spawn("comms-cast-relay", move |ctx| async move {
        let slots = Semaphore::new(state.settings.cast_max_relays);
        let probes = Semaphore::new(STARTUP_CHECKS);
        let mut active = HashSet::new();
        let mut observations = HashMap::new();
        let mut schedule = ProbeSchedule::default();
        let mut checks = FuturesUnordered::new();
        let mut ticks = interval(PERIOD);
        ticks.set_missed_tick_behavior(MissedTickBehavior::Skip);
        let service = state.room_service();
        let cancel = &ctx.cancel;
        let supervise_room = |room: String, mut observed, startup| {
            let slots = &slots;
            let binary = &binary;
            let state = &state;
            async move {
                supervise(state, &room, binary, slots, cancel, startup, &mut observed).await;
                (room, observed)
            }
        };
        // Poll discovery and child supervisors independently, including during shutdown.
        let mut listing = FuturesUnordered::new();
        loop {
            tokio::select! {
                _ = cancel.cancelled() => break,
                _ = ticks.tick(), if listing.is_empty() => listing.push(service.list_rooms()),
                Some(result) = listing.next(), if !listing.is_empty() => {
                    match result {
                        Ok(rooms) => {
                            let full = slots.available_permits() == 0;
                            let limit = if full { 0 } else { probes.available_permits() };
                            let (selected, deferred) = candidates(rooms, &active, &mut observations, &mut schedule, limit);
                            if deferred {
                                if full {
                                    CAST_RELAY_SATURATION.handle([]).increment(1);
                                } else {
                                    CAST_RELAY_PROBE_SATURATION.handle([]).increment(1);
                                }
                            }
                            for room in selected {
                                let Ok(startup) = probes.try_acquire() else { break };
                                active.insert(room.clone());
                                let observed = observations.remove(&room);
                                checks.push(supervise_room(room, observed, startup));
                            }
                            let running = state.settings.cast_max_relays - slots.available_permits();
                            ctx.progress(format!("{running} active Cast relays"));
                        }
                        Err(_) => ctx.error("Cast audience discovery failed"),
                    }
                    ctx.pass_done();
                }
                Some((room,observed)) = checks.next(), if !checks.is_empty() => {
                    active.remove(&room);
                    if let Some(value) = observed {
                        observations.insert(room, value);
                    }
                }
            }
        }
        while checks.next().await.is_some() {}
        Ok(())
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn retry_delay_is_full_length_unless_cancelled() {
        let cancel = CancellationToken::new();
        let start = tokio::time::Instant::now();
        backoff(&cancel).await;
        assert_eq!(start.elapsed(), BACKOFF);
        let wait = backoff(&cancel);
        tokio::pin!(wait);
        assert!(timeout(PERIOD, &mut wait).await.is_err());
        cancel.cancel();
        wait.await;
        assert_eq!(start.elapsed(), BACKOFF + PERIOD);
    }

    #[tokio::test]
    async fn only_exact_track_diagnostics_are_counted() {
        let mut bytes = vec![0xff; 16_384];
        bytes.extend_from_slice(b"cast-relay: track write failed\n");
        bytes.extend_from_slice(b"cast-relay: track write failed secret\n");
        bytes.extend_from_slice(
            b"cast-relay: track subscription failed\ncast-relay: track creation failed\n",
        );
        bytes.extend_from_slice(
            b"cast-relay: track publication failed\ncast-relay: track write failed\n",
        );
        let mut seen = Vec::new();
        track_failures(bytes.as_slice(), |op| seen.push(op))
            .await
            .unwrap();
        assert_eq!(seen, ["subscribe", "create", "publish", "write"]);
    }

    #[test]
    fn startup_probes_rotate_without_reserving_slots_for_remote_publishers() {
        let rooms: Vec<_> = (1..=4)
            .map(|id| format!("cast-view:{}", Uuid::from_u128(id)))
            .collect();
        let active = HashSet::from([rooms[0].clone()]);
        let mut observed = HashMap::from([
            (rooms[1].clone(), ("remote".into(), 1)),
            ("gone".into(), ("old".into(), 0)),
        ]);
        let mut schedule = ProbeSchedule::default();
        assert_eq!(
            candidates(rooms.clone(), &active, &mut observed, &mut schedule, 2).0,
            rooms[1..3]
        );
        assert_eq!(observed.len(), 1);
        assert!(observed.contains_key(&rooms[1]));
        assert_eq!(
            candidates(rooms.clone(), &active, &mut observed, &mut schedule, 0),
            (vec![], true)
        );
        assert_eq!(
            candidates(rooms.clone(), &active, &mut observed, &mut schedule, 2).0,
            [rooms[3].clone(), rooms[1].clone()]
        );
    }

    #[tokio::test(start_paused = true)]
    async fn legacy_sessions_are_removed_one_concurrent_batch_per_inventory() {
        let mut sessions: HashSet<_> = (0..50).map(|i| i.to_string()).collect();
        while !sessions.is_empty() {
            let remaining = std::cell::RefCell::new(&mut sessions);
            let remaining = &remaining;
            let ids = remaining.borrow().iter().cloned().collect();
            let before = remaining.borrow().len();
            assert!(
                remove_sessions(ids, |id| async move {
                    tokio::time::sleep(Duration::from_millis(800)).await;
                    remaining.borrow_mut().remove(&id)
                })
                .await
            );
            assert_eq!(
                remaining.borrow().len(),
                before.saturating_sub(VIEWER_BATCH)
            );
        }
    }

    #[tokio::test(start_paused = true)]
    async fn successful_removal_cannot_mask_a_hung_or_failed_session() {
        let ids = || vec!["removed".to_owned(), "blocked".to_owned()];
        assert!(
            !remove_sessions(ids(), |id| async move {
                if id == "blocked" {
                    return std::future::pending().await;
                }
                true
            })
            .await
        );
        assert!(!remove_sessions(ids(), |id| std::future::ready(id == "removed")).await);
    }

    #[test]
    fn new_audiences_skip_the_remote_backlog_without_starving_rechecks() {
        let room = |id| format!("cast-view:{}", Uuid::from_u128(id));
        let active = HashSet::new();
        let mut observed = HashMap::new();
        let mut rooms: Vec<_> = (1..=100).map(room).collect();
        let mut schedule = ProbeSchedule::default();
        let (_, deferred) = candidates(rooms.clone(), &active, &mut observed, &mut schedule, 2);
        assert!(deferred);
        for id in 101..=105 {
            rooms.push(room(id));
            let (selected, deferred) =
                candidates(rooms.clone(), &active, &mut observed, &mut schedule, 2);
            assert!(deferred);
            assert_eq!(selected, [room(id), room(id - 98)]);
        }
    }

    #[test]
    fn deferred_arrivals_keep_priority_until_probed_or_gone() {
        let room = |id| format!("cast-view:{}", Uuid::from_u128(id));
        let mut schedule = ProbeSchedule::default();
        let mut scan = |extra: &[u128], limit| {
            let rooms = (1..=100).chain(extra.iter().copied()).map(room).collect();
            candidates(
                rooms,
                &HashSet::new(),
                &mut HashMap::new(),
                &mut schedule,
                limit,
            )
            .0
        };
        assert_eq!(scan(&[], 2), [room(1), room(2)]);
        assert_eq!(scan(&[101, 102, 103, 104], 2), [room(101), room(3)]);
        assert!(scan(&[102, 104, 105], 0).is_empty());
        assert_eq!(scan(&[102, 104, 105], 2), [room(102), room(4)]);
        assert_eq!(scan(&[102, 103, 104, 105], 2), [room(104), room(5)]);
        assert_eq!(scan(&[102, 103, 104, 105], 2), [room(105), room(6)]);
        assert_eq!(scan(&[102, 103, 104, 105], 2), [room(103), room(7)]);
        assert_eq!(scan(&[102, 103, 104, 105], 2), [room(8), room(9)]);
    }

    #[test]
    fn a_single_probe_alternates_arrivals_and_backlog() {
        let room = |id| format!("cast-view:{}", Uuid::from_u128(id));
        let mut schedule = ProbeSchedule::default();
        for (last, expected) in [
            (100, 1),
            (101, 101),
            (102, 2),
            (103, 102),
            (104, 3),
            (105, 103),
        ] {
            let rooms = (1..=last).map(room).collect();
            assert_eq!(
                candidates(
                    rooms,
                    &HashSet::new(),
                    &mut HashMap::new(),
                    &mut schedule,
                    1
                )
                .0,
                [room(expected)]
            );
        }
    }

    #[test]
    fn multiple_sessions_share_one_wallet_check() {
        let wallet = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let viewer = |id: &str| ParticipantInfo {
            identity: format!("watch:{id}"),
            sid: id.into(),
            metadata: None,
            attributes: [("dcl.castWatcher".into(), wallet.into())].into(),
            joined_at: None,
            can_update_metadata: Some(false),
        };
        let groups = sessions(vec![viewer("one"), viewer("two")]);
        assert_eq!(groups.len(), 1);
        assert_eq!(
            groups[&Some(Address::parse(wallet).unwrap())],
            ["watch:one", "watch:two"]
        );
    }

    #[tokio::test]
    async fn renewal_leaves_large_audiences_for_the_sweep() {
        let mut viewers = std::iter::repeat_n(Viewer::Approved, 5000);
        assert!(authorize(&mut viewers, std::future::ready).await.is_ok());
        assert_eq!(viewers.len(), 5000 - VIEWER_BATCH);
    }

    #[tokio::test]
    async fn failed_removal_stops_renewal_even_when_another_lookup_stalls() {
        let mut viewers = [Viewer::Unverified, Viewer::Approved, Viewer::RemovalFailed].into_iter();
        let decision = authorize(&mut viewers, |viewer| async move {
            if viewer == Viewer::Unverified {
                std::future::pending::<()>().await;
            }
            tokio::task::yield_now().await;
            viewer
        });
        assert!(matches!(
            timeout(Duration::from_secs(1), decision).await,
            Ok(Err(Decision::Stop))
        ));
    }

    #[tokio::test]
    async fn renewal_requires_approval_and_stops_on_failed_removal() {
        let check = |viewers: Vec<Viewer>| async move {
            authorize(&mut viewers.into_iter(), std::future::ready).await
        };
        assert!(matches!(
            check(vec![Viewer::Removed]).await,
            Err(Decision::Stop)
        ));
        assert!(matches!(
            check(vec![Viewer::Unverified]).await,
            Err(Decision::Wait)
        ));
        let mut mixed = vec![Viewer::Unverified; VIEWER_BATCH];
        mixed.push(Viewer::Approved);
        assert!(check(mixed).await.is_ok());
        assert!(matches!(
            check(vec![Viewer::RemovalFailed, Viewer::Approved]).await,
            Err(Decision::Stop)
        ));
    }

    #[test]
    fn audience_names_require_one_canonical_access_id() {
        let id = Uuid::new_v4();
        let room = format!("cast-view:{id}");
        assert_eq!(access_id(&room), Some(id));
        for other in [
            format!("{room}:extra"),
            format!("cast-view:{}", id.simple()),
            format!("scene:{id}"),
        ] {
            assert!(access_id(&other).is_none());
        }
    }

    #[test]
    fn startup_scopes_each_token_and_does_not_send_service_secrets() {
        let lk = LiveKit {
            api_key: "key".into(),
            api_secret: "private-service-secret".into(),
            client_url: "wss://livekit.invalid".into(),
            api_url: "http://admin.invalid".into(),
            configured: true,
        };
        let row = Broadcast {
            id: Uuid::new_v4(),
            place_id: "place".into(),
            room_id: "scene:main:entity".into(),
            ingress_id: Some("ingress".into()),
        };
        let room = format!("cast-view:{}", row.id);
        let line =
            String::from_utf8(startup_line(&lk, &room, &row, "obs", "launch").unwrap()).unwrap();
        assert!(line.ends_with('\n'));
        assert!(!line.contains(&lk.api_secret));
        assert!(!line.contains(&lk.api_url));
        let config: serde_json::Value = serde_json::from_str(&line).unwrap();
        assert_eq!(config["URL"], "ws://admin.invalid");
        assert_eq!(config["AccessID"], row.id.to_string());
        assert_eq!(config["Place"], row.place_id);
        assert_eq!(config["Source"], row.room_id);
        assert_eq!(config["Ingress"], "obs");
        let claims = |side: &str| {
            crate::gatekeeper::livekit::decode_jwt_payload(config[side].as_str().unwrap())
        };
        let reader = claims("Reader");
        assert_eq!(reader["video"]["hidden"], true);
        assert_eq!(reader["video"]["room"], row.room_id);
        let publisher = claims("Publisher");
        assert_eq!(publisher["sub"], PUBLISHER);
        assert_eq!(publisher["attributes"][lease::LAUNCH_ID], "launch");
        assert_eq!(publisher["video"]["room"], room);
        assert!(publisher["video"].get("hidden").is_none());
    }

    #[test]
    fn tokens_only_carry_one_direction_of_media() {
        for output in [false, true] {
            let grant = grants("room", output);
            assert_eq!(grant.can_publish, output);
            assert_eq!(grant.can_subscribe, !output);
            assert_eq!(grant.can_update_own_metadata, output);
            assert!(!grant.can_publish_data);
        }
    }

    #[test]
    fn heartbeat_takeover_is_bounded_and_resets_on_new_session() {
        let mut publisher = ParticipantInfo {
            identity: PUBLISHER.into(),
            sid: "one".into(),
            metadata: None,
            attributes: Default::default(),
            joined_at: None,
            can_update_metadata: Some(true),
        };
        let mut first = None;
        assert!(fresh(&publisher, 1, &mut first));
        assert!(!fresh(&publisher, 15001, &mut first));
        publisher.sid = "two".into();
        assert!(fresh(&publisher, 15001, &mut first));
        publisher
            .attributes
            .insert("relayHeartbeat".into(), "30000".into());
        assert!(fresh(&publisher, 44000, &mut first));
        assert!(!fresh(&publisher, 45000, &mut first));
    }
}
