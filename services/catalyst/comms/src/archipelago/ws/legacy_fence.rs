use super::*;
use crate::archipelago::control_v4::{AssignmentPayload, LaneKey, V4Error, V4Owner};
use crate::gatekeeper::admission::cluster::fence::{PulseAdmissionStamp, TokenFence};
use crate::protocol::archipelago::archipelago::IslandChangedMessage;
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::Notify;
use tokio::time::Instant;

const POLL_INTERVAL: Duration = Duration::from_secs(2);
/// How long one shared read answers for the settled sockets: the next one may be late.
const SHARED_READ_LIFE: Duration = Duration::from_secs(4);
const SHARED_READ_PAGE: usize = 1000;
/// Drawn after each complete check, so sockets that connected together check apart.
const CHECK_INTERVAL_MS: std::ops::RangeInclusive<u64> = 25_000..=35_000;

/// All a poll reads of an assignment row `a` and the registered Pulse of `$1`, as one text.
macro_rules! assignment_version {
    () => {
        "md5(concat_ws(' ', a.owner_epoch, a.assignment_revision, a.fencing_token, a.assignment_json,
             (SELECT source_incarnation FROM social.pulse_authority_generation WHERE deployment_audience=$1)))"
    };
}

const CHANGED: &str = concat!(
    "SELECT s.at - 1 FROM unnest($2::text[], $3::text[], $4::text[]) WITH ORDINALITY AS s(wallet, session, version, at)
     LEFT JOIN social.archipelago_v4_assignments a
       ON a.deployment_audience=$1 AND a.owner_address=s.wallet AND a.lane_key='realm' AND a.owner_session=s.session
      AND a.updated_at>=timezone('UTC',clock_timestamp())-interval '90 seconds'
     WHERE ",
    assignment_version!(),
    " IS DISTINCT FROM s.version"
);

/// The settled sockets of this process. One statement every [`POLL_INTERVAL`] asks which of
/// their rows changed, and only those sockets poll.
#[derive(Default)]
pub struct SettledSockets {
    held: parking_lot::Mutex<HashMap<u64, Settled>>,
    read_at: parking_lot::Mutex<Option<Instant>>,
}

struct Settled {
    wallet: String,
    session: String,
    version: String,
    changed: Arc<Notify>,
}

impl SettledSockets {
    pub fn start(state: &AppState, jobs: &crate::jobs::Jobs) {
        let Some(audience) = state.gatekeeper.cluster.control_v4_audience.clone() else {
            return;
        };
        let state = state.clone();
        let every = crate::jobs::PeriodicCfg::every(POLL_INTERVAL);
        jobs.spawn_periodic("archipelago-settled-sockets", every, move |_ctx| {
            let (state, audience) = (state.clone(), audience.clone());
            async move {
                let pool = &state.gatekeeper.pool;
                Ok(state.settled_sockets.read(pool, &audience).await?)
            }
        });
    }

    /// Lets go of the sockets whose row changed, is gone or is no longer renewed.
    async fn read(&self, pool: &sqlx::PgPool, audience: &str) -> sqlx::Result<()> {
        let started = Instant::now();
        let sockets: Vec<(u64, String, String, String)> = (self.held.lock().iter())
            .map(|(id, s)| (*id, s.wallet.clone(), s.session.clone(), s.version.clone()))
            .collect();
        for page in sockets.chunks(SHARED_READ_PAGE) {
            let changed: Vec<i64> = sqlx::query_scalar(CHANGED)
                .bind(audience)
                .bind(page.iter().map(|s| s.1.as_str()).collect::<Vec<_>>())
                .bind(page.iter().map(|s| s.2.as_str()).collect::<Vec<_>>())
                .bind(page.iter().map(|s| s.3.as_str()).collect::<Vec<_>>())
                .fetch_all(pool)
                .await?;
            let mut held = self.held.lock();
            for at in changed {
                let socket = usize::try_from(at).ok().and_then(|at| page.get(at));
                if let Some(socket) = socket.and_then(|(id, ..)| held.remove(id)) {
                    socket.changed.notify_one();
                }
            }
        }
        *self.read_at.lock() = Some(started);
        Ok(())
    }

    fn holds(&self, id: u64) -> bool {
        let read_at = *self.read_at.lock();
        read_at.is_some_and(|at| at.elapsed() < SHARED_READ_LIFE)
            && self.held.lock().contains_key(&id)
    }
}

pub(super) struct LegacyFence {
    timer: tokio::time::Interval,
    /// Fired when the shared read lets go of this socket.
    changed: Arc<Notify>,
    settled: Arc<SettledSockets>,
    id: u64,
    last_fence: Option<TokenFence>,
    /// The stamp that last passed the complete check, and when it needs another.
    checked: Option<(PulseAdmissionStamp, Instant)>,
}

impl Drop for LegacyFence {
    fn drop(&mut self) {
        self.settled.held.lock().remove(&self.id);
        crate::archipelago::metrics::LEGACY_FENCED_SOCKETS
            .handle([])
            .decrement(1.0);
    }
}

fn realm() -> LaneKey {
    LaneKey::parse("realm").expect("static realm lane")
}

fn next_check() -> Duration {
    Duration::from_millis(rand::random_range(CHECK_INTERVAL_MS))
}

impl LegacyFence {
    /// For the socket of the link `id`.
    pub fn new(settled: Arc<SettledSockets>, id: u64) -> Self {
        let mut timer = tokio::time::interval(POLL_INTERVAL);
        timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        crate::archipelago::metrics::LEGACY_FENCED_SOCKETS
            .handle([])
            .increment(1.0);
        Self {
            timer,
            changed: Arc::default(),
            settled,
            id,
            last_fence: None,
            checked: None,
        }
    }

    /// Waits for the next poll: [`POLL_INTERVAL`] after the last, or as soon as the shared
    /// read finds a change.
    pub async fn due(&mut self) {
        tokio::select! {
            _ = self.timer.tick() => {}
            () = self.changed.notified() => {}
        }
    }

    /// Call after each poll: an exhausted SQL deadline must leave a receive interval.
    pub fn polled(&mut self) {
        self.timer.reset();
    }

    /// Whether the shared read answers for this socket, whose last poll still counts.
    fn unchanged(&self, state: &AppState, link: &PeerLink, address: &str) -> bool {
        let (Some(fence), Some((stamp, due))) = (&self.last_fence, &self.checked) else {
            return false;
        };
        Instant::now() < *due
            && !link.needs_assignment()
            && self.settled.holds(self.id)
            && (state.registry)
                .bind_selected_realm(address, link, fence.clone(), stamp.clone())
                .is_some()
    }

    /// Whether this is the delivered assignment of the current Pulse, checked recently enough.
    fn is_settled(
        &self,
        state: &AppState,
        link: &PeerLink,
        token_fence: &TokenFence,
        stamp: &PulseAdmissionStamp,
        source: Option<&str>,
    ) -> bool {
        state.gatekeeper.generation_required()
            && source == Some(stamp.source_incarnation.as_str())
            && self.last_fence.as_ref() == Some(token_fence)
            && !link.needs_assignment()
            && self
                .checked
                .as_ref()
                .is_some_and(|(checked, due)| checked == stamp && Instant::now() < *due)
    }

    async fn check(&mut self, state: &AppState, stamp: &PulseAdmissionStamp) -> bool {
        // Cleared first: a check that fails or is cut off leaves the next poll to check again.
        self.checked = None;
        if !state.gatekeeper.verify_island_stamp(stamp).await {
            return false;
        }
        self.checked = Some((stamp.clone(), Instant::now() + next_check()));
        true
    }

    pub async fn poll(
        &mut self,
        state: &AppState,
        socket: &mut WebSocket,
        link: &PeerLink,
        address: &str,
        session: &str,
    ) -> bool {
        use sqlx::Row;
        let Some(audience) = state.gatekeeper.cluster.control_v4_audience.as_ref() else {
            return true;
        };
        if self.unchanged(state, link, address) {
            return true;
        }
        self.settled.held.lock().remove(&self.id);
        crate::archipelago::metrics::LEGACY_ASSIGNMENT_ATTEMPTS
            .handle([])
            .increment(1);
        let row = sqlx::query(concat!(
            "SELECT owner_epoch, assignment_revision, fencing_token, assignment_json,
              (SELECT source_incarnation::text FROM social.pulse_authority_generation
               WHERE deployment_audience=$1) AS current_source, ",
            assignment_version!(),
            " AS version
            FROM social.archipelago_v4_assignments a
            WHERE deployment_audience=$1 AND owner_address=$2 AND lane_key='realm'
              AND owner_session=$3 AND updated_at>=timezone('UTC',clock_timestamp())-interval '90 seconds'",
        ))
        .bind(audience)
        .bind(address)
        .bind(session)
        .fetch_optional(&state.gatekeeper.pool)
        .await;
        if row.is_ok() {
            crate::archipelago::metrics::LEGACY_ASSIGNMENT_READS
                .handle([])
                .increment(1);
        }
        let assignment = row.ok().flatten().and_then(|row| {
            let owner_epoch: i64 = row.try_get("owner_epoch").ok()?;
            let revision: i64 = row.try_get("assignment_revision").ok()?;
            let token: i64 = row.try_get("fencing_token").ok()?;
            if owner_epoch <= 0 || revision <= 0 || token <= 0 {
                return None;
            }
            let value: Option<serde_json::Value> = row.try_get("assignment_json").ok()?;
            let assignment = serde_json::from_value::<AssignmentPayload>(value?).ok()?;
            let fence = TokenFence {
                audience: audience.clone(),
                lane: "realm".into(),
                owner_session: session.into(),
                owner_epoch: crate::casts::non_negative(owner_epoch),
                assignment_revision: crate::casts::non_negative(revision),
                fencing_token: crate::casts::non_negative(token),
            };
            let source: Option<String> = row.try_get("current_source").ok().flatten();
            let version: String = row.try_get("version").ok()?;
            Some((assignment, fence, source, version))
        });
        let Some((assignment, token_fence, source, version)) = assignment else {
            state.registry.detach_selected_realm(link);
            self.last_fence = None;
            return true;
        };
        let Some(stamp) = assignment.pulse_admission.clone() else {
            state.registry.detach_selected_realm(link);
            return true;
        };
        let settled = self.is_settled(state, link, &token_fence, &stamp, source.as_deref());
        if !(settled || self.check(state, &stamp).await)
            || stamp.wallet != address
            || stamp.session != session
            || crate::rooms::island_room_name(&stamp.cluster_id) != assignment.island_id
        {
            state.registry.detach_selected_realm(link);
            return true;
        }
        let Some(permit) =
            state
                .registry
                .bind_selected_realm(address, link, token_fence.clone(), stamp.clone())
        else {
            state.registry.detach_selected_realm(link);
            return true;
        };
        if self.last_fence.as_ref() == Some(&token_fence) && !link.needs_assignment() {
            if self.is_settled(state, link, &token_fence, &stamp, source.as_deref()) {
                let socket = Settled {
                    wallet: address.into(),
                    session: session.into(),
                    version,
                    changed: self.changed.clone(),
                };
                self.settled.held.lock().insert(self.id, socket);
            }
            return true;
        }
        if !super::io::send_outgoing(
            socket,
            super::io::Outgoing::ConfiguredAssignment {
                message: axum::extract::ws::Message::Binary(
                    super::craft(server_packet::Message::IslandChanged(project(assignment))).into(),
                ),
                stamp,
                token_fence: token_fence.clone(),
                permit: Box::new(permit),
            },
            Some(link),
        )
        .await
        {
            return false;
        }
        self.last_fence = Some(token_fence);
        true
    }
}

fn project(assignment: AssignmentPayload) -> IslandChangedMessage {
    IslandChangedMessage {
        island_id: assignment.island_id,
        conn_str: assignment.connection_string,
        from_island_id: assignment.from_island_id,
        peers: assignment
            .peers
            .into_iter()
            .filter_map(|(address, value)| position_from_value(value).map(|p| (address, p)))
            .collect(),
        assignment_context: None,
    }
}

pub(super) async fn owns_realm(state: &AppState, owner: &V4Owner) -> Result<bool, V4Error> {
    match tokio::time::timeout(
        AUTHORITY_OPERATION_TIMEOUT,
        state.control_v4.snapshot(owner, &realm()),
    )
    .await
    .unwrap_or(Err(V4Error::AuthorityUnavailable))
    {
        Ok(_) => Ok(true),
        Err(V4Error::AuthorityConflict) => Ok(false),
        Err(error) => Err(error),
    }
}

#[allow(
    clippy::cast_possible_truncation,
    reason = "positions are metres across the map; f32 is the protocol type"
)]
pub(super) fn position_from_value(
    value: serde_json::Value,
) -> Option<crate::protocol::archipelago::Position> {
    if let Some(array) = value.as_array()
        && array.len() == 3
    {
        return Some(crate::protocol::archipelago::Position {
            x: array.first()?.as_f64()? as f32,
            y: array.get(1)?.as_f64()? as f32,
            z: array.get(2)?.as_f64()? as f32,
        });
    }
    Some(crate::protocol::archipelago::Position {
        x: value.get("x")?.as_f64()? as f32,
        y: value.get("y")?.as_f64()? as f32,
        z: value.get("z")?.as_f64()? as f32,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::archipelago::registry::SocketEvents;
    use crate::gatekeeper::admission::cluster::ClusterConfig;
    use crate::gatekeeper::bus::InProcessBus;
    use crate::interfaces::test_support::{RecordedLogins, StubDirectory, StubPolicy, StubScenes};
    use crate::protocol::pulse::decentraland::pulse::PeerClusterSnapshot;
    use parking_lot::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};

    const SESSION: &str = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    /// One registered socket whose assignment row, Pulse generation and Pulse answer are current.
    struct Fixture {
        state: AppState,
        pool: sqlx::PgPool,
        audience: String,
        wallet: String,
        link: PeerLink,
        socket: WebSocket,
        fence: LegacyFence,
        pulse: Arc<Mutex<PeerClusterSnapshot>>,
        requests: Arc<AtomicUsize>,
        jobs: crate::jobs::Jobs,
        _client: (tokio::io::DuplexStream, tokio::task::JoinHandle<()>),
    }

    impl Fixture {
        async fn new(generation_required: bool) -> Option<Self> {
            let Some(pool) = crate::db::scratch::pool(4).await else {
                assert_ne!(
                    std::env::var("GITHUB_ACTIONS").as_deref(),
                    Ok("true"),
                    "set CATALYST_TEST_DATABASE_URL"
                );
                return None;
            };
            let wallet = format!("0x00000000{}", uuid::Uuid::new_v4().simple());
            let audience = format!("legacy-fence-{}", uuid::Uuid::new_v4());
            let source = uuid::Uuid::new_v4().to_string();
            sqlx::query("INSERT INTO social.pulse_authority_generation(deployment_audience,epoch,source_incarnation) VALUES ($1,1,$2::uuid)")
                .bind(&audience).bind(&source).execute(&pool).await.unwrap();
            let snapshot = PeerClusterSnapshot {
                selected_origin: 1,
                selected_identity: Some(1),
                assignment_state: 1,
                wallet: wallet.clone(),
                session: SESSION.into(),
                cluster_id: "current".into(),
                realm: "realm".into(),
                source_incarnation: source,
                assignment_version: 1,
                token_not_before: Some(0),
                pass: 1,
                pending_takeovers: vec![],
            };
            let mut stamp = PulseAdmissionStamp::from_snapshot(&snapshot, 0).unwrap();
            stamp.safety_generation = 1;
            sqlx::query("INSERT INTO social.archipelago_v4_assignments(deployment_audience,owner_address,lane_key,authority_incarnation,assignment_revision,owner_session,owner_epoch,fencing_token,assignment_json) VALUES ($1,$2,'realm','fixture',3,$3,7,9,$4)")
                .bind(&audience).bind(&wallet).bind(SESSION)
                .bind(serde_json::json!({
                    "islandId": crate::rooms::island_room_name("current"),
                    "connectionString": "livekit:wss://example.invalid/fixture",
                    "pulseAdmission": stamp,
                }))
                .execute(&pool).await.unwrap();
            let bus = Arc::new(InProcessBus::new());
            let pulse = Arc::new(Mutex::new(snapshot));
            let requests = Arc::new(AtomicUsize::new(0));
            bus.respond_to_requests(Arc::new({
                let (pulse, requests) = (pulse.clone(), requests.clone());
                move |_, _| {
                    requests.fetch_add(1, SeqCst);
                    Ok(pulse.lock().encode_to_vec())
                }
            }));
            let gatekeeper = crate::gatekeeper::CommsState::new(
                pool.clone(),
                crate::http::Outbound::for_tests(),
                crate::gatekeeper::Settings::for_tests(),
                None,
                None,
                Arc::new(StubPolicy::default()),
                Arc::new(StubScenes::default()),
                Arc::new(crate::presence::Presence::new()),
                Arc::new(StubDirectory::default()),
            );
            let config = ClusterConfig {
                nats_url: Some("nats://fixture".into()),
                control_v4_audience: Some(audience.clone()),
                ..Default::default()
            };
            let gatekeeper = if generation_required {
                gatekeeper.with_cluster(config)
            } else {
                gatekeeper.with_cluster_for_test(config)
            }
            .unwrap()
            .with_bus(bus);
            let jobs = crate::jobs::Jobs::new();
            let state = crate::archipelago::build_state(
                crate::archipelago::Settings::for_tests(),
                Arc::new(gatekeeper),
                Arc::new(RecordedLogins::default()),
                &jobs,
            )
            .await
            .unwrap();
            let (transport, client, _, _, task) = raw_transport::tests::scripted_upgrade().await;
            let permit = state.sockets.clone().acquire_owned().await.unwrap();
            let mut socket = WebSocket::new(transport, state.clone(), permit, None);
            let (link, events, _): (PeerLink, SocketEvents, _) =
                state.registry.on_peer_connected(&wallet, SESSION);
            socket.attach_assignments(link.clone(), events, true);
            let fence = LegacyFence::new(state.settled_sockets.clone(), link.id);
            Some(Self {
                state,
                pool,
                audience,
                wallet,
                link,
                socket,
                fence,
                pulse,
                requests,
                jobs,
                _client: (client, task),
            })
        }

        async fn shared_read(&self) {
            let settled = &self.state.settled_sockets;
            settled.read(&self.pool, &self.audience).await.unwrap();
        }

        /// Runs the shared read and one poll, and counts its requests to Pulse.
        async fn poll(&mut self) -> usize {
            self.shared_read().await;
            self.poll_alone().await
        }

        async fn poll_alone(&mut self) -> usize {
            let before = self.requests.load(SeqCst);
            assert!(
                self.fence
                    .poll(
                        &self.state,
                        &mut self.socket,
                        &self.link,
                        &self.wallet,
                        SESSION,
                    )
                    .await
            );
            self.requests.load(SeqCst) - before
        }

        /// Runs one poll that delivers, with the writer's own check among its requests.
        async fn deliver(&mut self) -> usize {
            let before = self.requests.load(SeqCst);
            let delivered = self.delivered();
            self.poll().await;
            tokio::time::timeout(Duration::from_secs(5), async {
                while self.delivered() == delivered {
                    tokio::time::sleep(Duration::from_millis(1)).await;
                }
            })
            .await
            .expect("the assignment reaches the socket");
            self.requests.load(SeqCst) - before
        }

        fn delivered(&self) -> u64 {
            self.state.feed.socket_assignments_written_count()
        }

        /// Changes this wallet's assignment row, or its Pulse generation row, and nothing else.
        async fn update(&self, sql: &'static str) {
            let done = sqlx::query(sql)
                .bind(&self.audience)
                .execute(&self.pool)
                .await
                .unwrap();
            assert_eq!(done.rows_affected(), 1);
        }

        /// Whether the next short sweep announces this socket: it does so once it is detached.
        fn announced_again(&self) -> bool {
            let sweep = self.state.registry.reconciliation_snapshot(true);
            sweep.iter().any(|peer| peer.address == self.wallet)
        }

        async fn finish(self) {
            self.jobs.shutdown(Duration::from_secs(1)).await;
        }
    }

    async fn advance(seconds: u64) {
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(seconds)).await;
        tokio::time::resume();
    }

    #[tokio::test]
    async fn a_settled_socket_is_checked_again_only_when_its_interval_ends() {
        let Some(mut socket) = Fixture::new(true).await else {
            return;
        };
        assert_eq!(socket.deliver().await, 2, "the poll and the delivery check");
        for _ in 0..3 {
            assert_eq!(socket.poll().await, 0, "nothing changed");
        }
        advance(20).await;
        assert_eq!(socket.poll().await, 0, "the check still counts");
        advance(16).await;
        assert_eq!(socket.poll().await, 1, "the interval ended");
        assert_eq!(socket.poll().await, 0, "the new check counts");
        assert_eq!(socket.delivered(), 1);
        assert!(!socket.announced_again());
        socket.finish().await;
    }

    /// With no database to ask, only what the shared read found can keep the socket attached.
    #[tokio::test]
    async fn a_settled_socket_asks_nothing_while_the_shared_read_answers_for_it() {
        let Some(mut socket) = Fixture::new(true).await else {
            return;
        };
        socket.deliver().await;
        assert_eq!(socket.poll().await, 0);
        socket.shared_read().await;
        socket.jobs.shutdown(Duration::from_secs(1)).await;
        socket.pool.close().await;
        for _ in 0..3 {
            assert_eq!(socket.poll_alone().await, 0);
            assert!(!socket.announced_again());
        }
        // The shared read is late: the socket asks for itself again.
        advance(5).await;
        socket.poll_alone().await;
        assert!(socket.announced_again());
    }

    #[tokio::test]
    async fn a_change_wakes_the_socket_at_once_and_a_renewal_does_not() {
        let Some(mut socket) = Fixture::new(true).await else {
            return;
        };
        socket.deliver().await;
        socket.poll().await;
        socket.fence.due().await;
        socket.fence.polled();
        for (change, wakes) in [
            (
                "UPDATE social.archipelago_v4_assignments SET updated_at=updated_at+interval '1 second' WHERE deployment_audience=$1",
                false,
            ),
            (
                "UPDATE social.archipelago_v4_assignments SET updated_at='-infinity' WHERE deployment_audience=$1",
                true,
            ),
        ] {
            socket.update(change).await;
            socket.shared_read().await;
            let woken = tokio::time::timeout(Duration::from_millis(500), socket.fence.due()).await;
            assert_eq!(woken.is_ok(), wakes, "{change}");
        }
        socket.finish().await;
    }

    #[tokio::test]
    async fn a_replaced_or_missing_pulse_is_noticed_in_one_poll() {
        for change in [
            "UPDATE social.pulse_authority_generation SET epoch=epoch+1,source_incarnation=gen_random_uuid() WHERE deployment_audience=$1",
            "DELETE FROM social.pulse_authority_generation WHERE deployment_audience=$1",
        ] {
            let Some(mut socket) = Fixture::new(true).await else {
                return;
            };
            socket.deliver().await;
            assert!(!socket.announced_again());
            socket.update(change).await;
            socket.poll().await;
            assert!(socket.announced_again(), "{change}");
            socket.finish().await;
        }
    }

    #[tokio::test]
    async fn a_changed_assignment_is_checked_on_the_next_poll() {
        let Some(mut socket) = Fixture::new(true).await else {
            return;
        };
        socket.deliver().await;
        assert_eq!(socket.poll().await, 0);
        socket.update("UPDATE social.archipelago_v4_assignments SET assignment_revision=assignment_revision+1 WHERE deployment_audience=$1").await;
        assert_eq!(socket.deliver().await, 2, "the poll and the delivery check");
        assert_eq!(socket.poll().await, 0);
        // The same fence, with another stamp behind it.
        socket.pulse.lock().assignment_version = 2;
        socket.update("UPDATE social.archipelago_v4_assignments SET assignment_json=jsonb_set(assignment_json,'{pulseAdmission,assignmentVersion}','2') WHERE deployment_audience=$1").await;
        assert_eq!(socket.poll().await, 1);
        assert_eq!(socket.poll().await, 0);
        assert!(!socket.announced_again());
        socket.finish().await;
    }

    #[tokio::test]
    async fn a_socket_that_needs_its_assignment_is_checked_and_served() {
        let Some(mut socket) = Fixture::new(true).await else {
            return;
        };
        socket.deliver().await;
        assert_eq!(socket.poll().await, 0);
        socket.link.assignment_cleared();
        assert_eq!(socket.deliver().await, 2, "the poll and the delivery check");
        assert_eq!(socket.delivered(), 2);
        socket.finish().await;
    }

    #[tokio::test]
    async fn a_failed_check_detaches_the_socket_until_one_passes() {
        let Some(mut socket) = Fixture::new(true).await else {
            return;
        };
        socket.deliver().await;
        // Pulse moved the wallet and no hint arrived, so the row is unchanged.
        socket.pulse.lock().cluster_id = "next".into();
        assert_eq!(socket.poll().await, 0);
        assert!(!socket.announced_again());
        advance(36).await;
        for _ in 0..2 {
            assert_eq!(socket.poll().await, 1, "checked on every poll");
            assert!(socket.announced_again());
        }
        socket.pulse.lock().cluster_id = "current".into();
        assert_eq!(socket.deliver().await, 2);
        assert_eq!(socket.delivered(), 2);
        assert!(!socket.announced_again());
        socket.finish().await;
    }

    /// Each of these leaves the assignment and the Pulse row as they were.
    #[tokio::test]
    async fn a_ban_and_a_new_admission_fence_are_noticed_by_the_next_check() {
        for change in [
            "INSERT INTO social.user_bans(banned_address,banned_by,reason) VALUES ($1,'fixture','fixture')",
            "UPDATE social.island_admission_fences SET generation=generation+1 WHERE wallet=$1",
            "UPDATE social.island_admission_fences SET token_floor=token_floor+1 WHERE wallet=$1",
        ] {
            let Some(mut socket) = Fixture::new(true).await else {
                return;
            };
            socket.deliver().await;
            let done = sqlx::query(change)
                .bind(&socket.wallet)
                .execute(&socket.pool)
                .await
                .unwrap();
            assert_eq!(done.rows_affected(), 1, "{change}");
            socket.poll().await;
            assert!(!socket.announced_again(), "{change}");
            advance(36).await;
            socket.poll().await;
            assert!(socket.announced_again(), "{change}");
            socket.finish().await;
        }
    }

    #[tokio::test]
    async fn without_a_required_generation_every_poll_checks() {
        let Some(mut socket) = Fixture::new(false).await else {
            return;
        };
        assert_eq!(socket.deliver().await, 2);
        for _ in 0..2 {
            assert_eq!(socket.poll().await, 1);
        }
        socket.finish().await;
    }

    #[test]
    fn complete_checks_are_spread_between_25_and_35_seconds() {
        let draws: std::collections::HashSet<_> = (0..64).map(|_| next_check()).collect();
        assert!(draws.len() > 1);
        assert!(draws.iter().all(|next| (25..=35).contains(&next.as_secs())));
    }

    #[tokio::test(start_paused = true)]
    async fn legacy_polling_lives_only_as_long_as_the_fence() {
        let recorder = dcl_metrics::PrometheusBuilder::new().build_recorder();
        let _local = dcl_metrics::set_default_local_recorder(&recorder);
        let mut fence = LegacyFence::new(Default::default(), 1);
        assert!(
            recorder
                .handle()
                .render()
                .contains("dcl_connector_legacy_fenced_sockets 1")
        );
        fence.due().await;
        let completed = tokio::time::Instant::now();
        fence.polled();
        fence.due().await;
        assert!(completed.elapsed() >= POLL_INTERVAL);
        drop(fence);
        let rendered = recorder.handle().render();
        assert!(rendered.contains("dcl_connector_legacy_fenced_sockets 0"));
        assert!(!rendered.contains("dcl_connector_legacy_assignment_attempts_total"));
    }
}
