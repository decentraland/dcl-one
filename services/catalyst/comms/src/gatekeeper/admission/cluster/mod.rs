//! The island half of comms: Pulse's cluster feed (`peer.*.cluster_change`)
//! and the `/ws` connector's session announcements turned into LiveKit island
//! credentials. Pulse (`comms::pulse`, its own process) derives the clusters
//! and publishes one change per peer on the NATS broker; archipelago's sockets
//! (`comms::archipelago`, in this process) hand the island to the explorer; in
//! between, this module gates the wallet on the platform ban store, evicts a
//! displaced session, mints the island token and delivers the assignment to
//! the connector's sockets by call (`subscriber`, through `sockets`). The
//! connector announces each session the same way, by call
//! ([`CommsState::announce_session`](crate::gatekeeper::CommsState::announce_session)),
//! and the subscriber asks Pulse for its current cluster
//! (`peer.*.cluster_lookup`). With a configured audience, Gatekeeper acquires a
//! positively selected realm binding (`fence`, over `social.archipelago_v4_*`):
//! the token carries the exact fence and the assignment is committed to the row
//! an independently registered signaling socket can read. `/island-refresh` (`gatekeeper::admission::island_refresh`)
//! re-mints the fenced credential of the current row.
//!
//! `serve` starts it in the primary only, the one process that holds the
//! connector's sockets, so it takes the feed on one unqueued subscription. It
//! runs over the gatekeeper's NATS link (`gatekeeper::bus`); without
//! `NATS_URL` it subscribes to nothing. With
//! `ARCHIPELAGO_CONTROL_V4_AUDIENCE` set a broker is required (protected sockets
//! would otherwise never receive an island), and `serve` refuses to start
//! without `NATS_URL`.

pub mod fence;
pub mod gateway;
pub mod generation;
pub mod metrics;
pub mod peer_state;
pub mod safety;
pub mod sockets;
pub mod subscriber;

use std::{sync::Arc, time::Duration};

use sqlx::PgPool;

/// Short on purpose: the client uses the string within a second of receiving it, and the
/// self-hosted takeover quarantine must wait out this lifetime plus LiveKit's verifier leeway.
pub const DEFAULT_ISLAND_TOKEN_TTL_SECONDS: u64 = 60;
/// Keeps the maximum same-room quarantine at 122 seconds, within the wallet-work deadline.
pub const MAX_ISLAND_TOKEN_TTL_SECONDS: u64 = 60;
pub const DEFAULT_TAKEOVER_RETRY_DELAY_MS: u64 = 100;
/// Long enough for a mint and the lookups around it to finish, short enough that one request with
/// no timeout of its own cannot hold shutdown open.
pub const DEFAULT_DRAIN_TIMEOUT_MS: u64 = 5_000;
/// Soft deadline for one reconnect recovery; committed cleanup still runs to settlement.
const DEFAULT_RECOVERY_DEADLINE_MS: u64 = 10_000;

#[derive(Debug, Clone)]
pub struct ClusterConfig {
    /// `NATS_URL`; `None` leaves the whole feed inert: nothing connects and nothing subscribes.
    pub nats_url: Option<String>,
    /// `CLUSTER_TAKEOVER_RETRY_DELAY_MS`: base delay between displaced-session removal attempts;
    /// 0 is a real value (retry with no sleep).
    pub takeover_retry_delay_ms: u64,
    /// `CLUSTER_ISLAND_TOKEN_TTL_SECONDS`, capped at [`MAX_ISLAND_TOKEN_TTL_SECONDS`].
    pub island_token_ttl_seconds: u64,
    /// `CLUSTER_SELF_HOSTED_TOKEN_QUARANTINE`: wait out old island JWTs when a same-room owner is
    /// replaced. Disable only with LiveKit Cloud's cutoff-based token revocation.
    pub self_hosted_token_quarantine: bool,
    /// `CLUSTER_DRAIN_TIMEOUT_MS`: graceful shutdown budget; 0 cancels immediately.
    pub drain_timeout_ms: u64,
    /// `CLUSTER_BROKER_GRACE_MS`: tolerated readiness loss before a connector handoff.
    pub broker_grace_ms: u64,
    pub peer_state_max: usize,
    pub peer_state_ttl_ms: u64,
    /// `ARCHIPELAGO_CONTROL_V4_AUDIENCE`: the realm-lane fence's audience (the old
    /// `COMMS_CONTROL_V4_AUDIENCE`, one value now that comms and archipelago share a process).
    pub control_v4_audience: Option<String>,
    /// Soft recovery deadline in milliseconds. Defaults to 10 seconds.
    pub recovery_deadline_ms: u64,
}

impl Default for ClusterConfig {
    fn default() -> Self {
        Self {
            nats_url: None,
            takeover_retry_delay_ms: DEFAULT_TAKEOVER_RETRY_DELAY_MS,
            island_token_ttl_seconds: DEFAULT_ISLAND_TOKEN_TTL_SECONDS,
            self_hosted_token_quarantine: true,
            drain_timeout_ms: DEFAULT_DRAIN_TIMEOUT_MS,
            broker_grace_ms: 10_000,
            peer_state_max: peer_state::DEFAULT_PEER_STATE_MAX,
            peer_state_ttl_ms: peer_state::DEFAULT_PEER_STATE_TTL_MS,
            control_v4_audience: None,
            recovery_deadline_ms: DEFAULT_RECOVERY_DEADLINE_MS,
        }
    }
}

impl ClusterConfig {
    /// Sizing knobs whose zero would disable what they size fall back to the default; the token
    /// lifetime is capped.
    pub fn normalized(mut self) -> Self {
        let d = Self::default();
        if self.island_token_ttl_seconds == 0 {
            self.island_token_ttl_seconds = d.island_token_ttl_seconds;
        }
        self.island_token_ttl_seconds = self
            .island_token_ttl_seconds
            .min(MAX_ISLAND_TOKEN_TTL_SECONDS);
        if self.peer_state_max == 0 {
            self.peer_state_max = d.peer_state_max;
        }
        if self.peer_state_ttl_ms == 0 {
            self.peer_state_ttl_ms = d.peer_state_ttl_ms;
        }
        if self.recovery_deadline_ms == 0 {
            self.recovery_deadline_ms = d.recovery_deadline_ms;
        }
        self.nats_url = self
            .nats_url
            .map(|u| u.trim().to_string())
            .filter(|u| !u.is_empty());
        self.control_v4_audience = self
            .control_v4_audience
            .map(|a| a.trim().to_string())
            .filter(|a| !a.is_empty());
        self
    }

    /// A v4 audience (protected mode) needs a broker: without one the v4 sockets would never
    /// receive an island and nothing would say why.
    pub fn validate(&self) -> anyhow::Result<()> {
        if self.control_v4_audience.is_some() && self.nats_url.is_none() {
            anyhow::bail!("ARCHIPELAGO_CONTROL_V4_AUDIENCE requires NATS_URL");
        }
        Ok(())
    }
}

/// The subscriber and the realm-lane fence of one process.
pub struct ClusterRuntime {
    pub subscriber: Arc<subscriber::ClusterSubscriber>,
    pub fence: Option<Arc<fence::PgAssignmentFence>>,
}

/// The realm-lane fence of a (normalized) config: `None` without a v4 audience.
pub fn fence_for(
    pool: PgPool,
    config: &ClusterConfig,
) -> anyhow::Result<Option<Arc<fence::PgAssignmentFence>>> {
    config.validate()?;
    match config.control_v4_audience.clone() {
        Some(audience) => Ok(Some(Arc::new(
            fence::PgAssignmentFence::with_limit(pool, audience, config.peer_state_max)
                .map_err(|e| anyhow::anyhow!("ARCHIPELAGO_CONTROL_V4_AUDIENCE: {e}"))?,
        ))),
        None => Ok(None),
    }
}

/// The connector's side of a leased role: what the process that takes the lease opens and what
/// it closes when it loses it.
#[async_trait::async_trait]
pub trait ConnectorTerm: Send + Sync + 'static {
    /// The local HTTP listener has bound and has not begun draining.
    fn listener_ready(&self) -> bool;

    /// Wait for the previous term's sockets. Return true only if this term
    /// opened. Cancellation before admission leaves the fence unpublished.
    async fn open(
        self: Arc<Self>,
        fence: crate::jobs::Fence,
        cancel: &tokio_util::sync::CancellationToken,
    ) -> bool;
    /// Refuse upgrades and close this term's sockets.
    async fn close(self: Arc<Self>);
}

#[derive(Clone, Copy)]
struct BrokerTiming {
    grace: Duration,
    stable: Duration,
    sample: Duration,
}

impl BrokerTiming {
    fn new(grace_ms: u64) -> Self {
        // Registering the island feed invalidates readiness. Allow a full
        // broker round trip plus one sample before considering a handoff.
        let grace = Duration::from_millis(grace_ms.clamp(3_000, 300_000));
        let stable = grace / 2;
        Self {
            grace,
            stable,
            sample: (stable / 4).min(Duration::from_millis(500)),
        }
    }

    // A ready sample pauses a handoff. Only stable recovery clears the
    // original outage, so brief reconnects cannot hold the lease forever.
    async fn sustained_loss(self, ready: impl Fn() -> bool) {
        let mut loss = None;
        let mut recovery = None;
        loop {
            let now = tokio::time::Instant::now();
            if ready() {
                if recovery.get_or_insert(now).elapsed() >= self.stable {
                    loss = None;
                }
            } else {
                recovery = None;
                if loss.get_or_insert(now).elapsed() >= self.grace {
                    return;
                }
            }
            tokio::time::sleep(self.sample).await;
        }
    }

    async fn wait_for_recovery(self, ready: impl Fn() -> bool) {
        let mut since = None;
        loop {
            if !ready() {
                since = None;
            } else if since
                .get_or_insert_with(tokio::time::Instant::now)
                .elapsed()
                >= self.stable
            {
                return;
            }
            tokio::time::sleep(self.sample).await;
        }
    }
}

/// The subscriber's upkeep until `cancel`.
async fn upkeep(
    subscriber: &Arc<subscriber::ClusterSubscriber>,
    cancel: &tokio_util::sync::CancellationToken,
) {
    let discovery = subscriber.recover_selection_views();
    tokio::pin!(discovery);
    loop {
        tokio::select! {
            _=cancel.cancelled()=>break,
            _ = &mut discovery => break,
            _=tokio::time::sleep(std::time::Duration::from_secs(1))=>{},
            _=subscriber.maintenance_capacity_changed()=>{},
        }
        tokio::select! {
            _ = cancel.cancelled() => break,
            _ = subscriber.replay_due() => {},
        }
    }
}

impl ClusterRuntime {
    /// The subscriber over `bus` and `gateway` (the ban store and the LiveKit API it mints and
    /// checks rooms through).
    pub(crate) fn with_gateway(
        bus: Arc<dyn crate::gatekeeper::bus::NatsBus>,
        gateway: Arc<dyn subscriber::ClusterGateway>,
        config: ClusterConfig,
        fence: Option<Arc<fence::PgAssignmentFence>>,
    ) -> Self {
        let peers = Arc::new(peer_state::ClusterPeerState::new(
            config.peer_state_max,
            config.peer_state_ttl_ms,
        ));
        let subscriber = subscriber::ClusterSubscriber::new_with_assignment_fence(
            bus,
            gateway,
            peers,
            config,
            fence.clone().map(|f| f as Arc<dyn fence::AssignmentFence>),
        );
        Self { subscriber, fence }
    }

    /// Starts the subscriber and a job that drains it when `serve` shuts down. Attach the
    /// connector's sockets first ([`subscriber::ClusterSubscriber::attach_sockets`]).
    pub fn start(&self, jobs: &crate::jobs::Jobs) {
        self.subscriber.start();
        let subscriber = self.subscriber.clone();
        jobs.spawn("comms-cluster-subscriber", move |ctx| async move {
            upkeep(&subscriber, &ctx.cancel).await;
            subscriber.stop().await;
            Ok(())
        });
    }

    /// Runs the subscriber and the connector's `term` while this process holds the lease
    /// `name`. Stand by without claiming a generation while the local broker is unavailable.
    /// On sustained loss, close sockets and stop the subscriber before yielding the lease.
    pub fn start_leased(
        &self,
        jobs: &crate::jobs::Jobs,
        name: &'static str,
        rollout_cohort: Option<String>,
        term: Arc<dyn ConnectorTerm>,
    ) -> tokio_util::sync::CancellationToken {
        let candidate = self.subscriber.clone();
        let (requires_broker, timing) = candidate.connect_candidate();
        let requires_listener = rollout_cohort.is_some();
        let listener = term.clone();
        let wait = move |yielded: bool| {
            let mut recover = requires_broker && (yielded || !candidate.is_ready());
            if !recover && (!requires_listener || listener.listener_ready()) {
                return None;
            }
            let candidate = candidate.clone();
            let listener = listener.clone();
            Some(async move {
                loop {
                    if recover {
                        timing.wait_for_recovery(|| candidate.is_ready()).await;
                    }
                    if !requires_listener || listener.listener_ready() {
                        return;
                    }
                    tokio::time::sleep(timing.sample / 10).await;
                    recover = requires_broker && !candidate.is_ready();
                }
            })
        };
        let subscriber = self.subscriber.clone();
        let realms = self.fence.clone();
        jobs.spawn_leased_fallback_when(name, rollout_cohort.clone(), wait, move |ctx| {
            let subscriber = subscriber.clone();
            let term = term.clone();
            let rollout_cohort = rollout_cohort.clone();
            let realms = realms.clone();
            async move {
                let Some(lease) = ctx.lease() else {
                    anyhow::bail!("connector requires a fenced lease");
                };
                // Either dependency could have gone away during the SQL attempt.
                if ctx.cancel.is_cancelled()
                    || (requires_broker && !subscriber.is_ready())
                    || (requires_listener && !term.listener_ready())
                {
                    return Ok(());
                }
                subscriber.start();
                let mut opened = false;
                let cancelled = tokio::select! {
                    biased;
                    _ = ctx.cancel.cancelled() => true,
                    _ = timing.sustained_loss(|| subscriber.is_ready()), if requires_broker => {
                        tracing::warn!("yielding connector lease after sustained NATS readiness loss");
                        false
                    }
                    _ = async {
                        // Registering the island feed invalidates the previous broker
                        // round trip. Wait for the new subscription before admission.
                        while requires_broker && !subscriber.is_ready() {
                            tokio::time::sleep(timing.sample / 10).await;
                        }
                        opened = term.clone().open(lease.fence().clone(), &ctx.cancel).await;
                        if !opened {
                            return;
                        }
                        tracing::info!("connector role held: admitting sockets");
                        upkeep(&subscriber, &ctx.cancel).await;
                        ctx.cancel.cancelled().await;
                    } => ctx.cancel.is_cancelled(),
                };
                if opened {
                    term.close().await;
                }
                subscriber.stop().await;
                // Before the lease goes, so the next holder finds these rows free.
                if let Some(realms) = &realms
                    && !lease.lost().is_cancelled()
                    && let Ok(released) = realms.release_owned(lease.fence()).await
                {
                    tracing::info!(released, "realm rows released for the next connector");
                }
                // Only a planned drain of an open term should influence the next
                // election. A lost lease also cancels the job's token.
                if opened && cancelled
                    && let Some(cohort) = rollout_cohort.as_deref()
                    && !lease.lost().is_cancelled()
                {
                    lease.announce_handoff(cohort).await;
                }
                tracing::info!("connector role released: sockets closed");
                Ok(())
            }
        })
    }
}

#[cfg(test)]
mod broker_handoff_tests {
    use super::*;
    use std::cell::Cell;
    use tokio::time::timeout;

    #[test]
    fn minimum_grace_covers_the_subscription_deadline_and_a_sample() {
        let timing = BrokerTiming::new(0);
        assert_eq!(timing.grace, Duration::from_secs(3));
        assert!(timing.grace > crate::protocol::bus::REQUEST_DEADLINE + timing.sample);
    }

    #[tokio::test(start_paused = true)]
    async fn stable_recovery_resets_the_outage() {
        let timing = BrokerTiming::new(3_000);
        let ready = Cell::new(false);
        let lost = timing.sustained_loss(|| ready.get());
        tokio::pin!(lost);
        assert!(timeout(timing.grace / 2, &mut lost).await.is_err());
        ready.set(true);
        assert!(timeout(timing.grace, &mut lost).await.is_err());
        ready.set(false);
        assert!(timeout(timing.grace / 2, &mut lost).await.is_err());
        timeout(timing.grace, lost).await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn a_brief_reconnect_cannot_keep_the_lease_through_a_flapping_link() {
        for (grace_ms, down_ms, up_ms) in [
            (10_000, 9_000, 1_000),
            (10_000, 8_000, 2_500),
            (60_000, 50_000, 3_000),
        ] {
            let timing = BrokerTiming::new(grace_ms);
            assert_eq!(timing.stable, timing.grace / 2);
            assert_eq!(timing.sample, Duration::from_millis(500));
            let ready = Cell::new(false);
            let lost = timing.sustained_loss(|| ready.get());
            tokio::pin!(lost);
            let down = Duration::from_millis(down_ms);
            let up = Duration::from_millis(up_ms);
            assert!(timeout(down, &mut lost).await.is_err());
            ready.set(true);
            assert!(timeout(up, &mut lost).await.is_err());
            ready.set(false);
            let remaining = timing.grace.saturating_sub(down + up);
            timeout(remaining + 2 * timing.sample, lost).await.unwrap();
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_yielder_needs_consecutive_ready_samples_to_contend_again() {
        let timing = BrokerTiming::new(10_000);
        let ready = Cell::new(true);
        let recovered = timing.wait_for_recovery(|| ready.get());
        tokio::pin!(recovered);
        assert!(timeout(timing.stable / 2, &mut recovered).await.is_err());
        ready.set(false);
        assert!(timeout(timing.stable, &mut recovered).await.is_err());
        ready.set(true);
        assert!(timeout(timing.stable / 2, &mut recovered).await.is_err());
        timeout(timing.stable, recovered).await.unwrap();
    }
}

#[cfg(test)]
mod config_tests {
    use super::*;

    #[test]
    fn the_legacy_mode_keeps_the_inert_defaults() {
        ClusterConfig::default().validate().unwrap();
    }

    #[test]
    fn a_v4_audience_requires_a_broker() {
        let mut config = ClusterConfig {
            control_v4_audience: Some("catalyst.test".into()),
            ..ClusterConfig::default()
        };
        assert_eq!(
            config.validate().unwrap_err().to_string(),
            "ARCHIPELAGO_CONTROL_V4_AUDIENCE requires NATS_URL"
        );
        config.nats_url = Some("nats://127.0.0.1:4222".into());
        config.validate().unwrap();
    }

    #[test]
    fn zero_sizes_fall_back_and_the_token_lifetime_is_capped() {
        let config = ClusterConfig {
            island_token_ttl_seconds: 600,
            peer_state_max: 0,
            nats_url: Some(" ".into()),
            recovery_deadline_ms: 0,
            ..ClusterConfig::default()
        }
        .normalized();
        assert_eq!(
            config.island_token_ttl_seconds,
            MAX_ISLAND_TOKEN_TTL_SECONDS
        );
        assert_eq!(config.peer_state_max, peer_state::DEFAULT_PEER_STATE_MAX);
        assert_eq!(config.recovery_deadline_ms, 10_000);
        assert_eq!(config.nats_url, None);
    }

    #[test]
    fn production_recovery_deadline_is_ten_seconds() {
        assert_eq!(ClusterConfig::default().recovery_deadline_ms, 10_000);
    }
}
