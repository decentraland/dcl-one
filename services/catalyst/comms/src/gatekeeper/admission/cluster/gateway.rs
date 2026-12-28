//! The production [`ClusterGateway`]: the platform ban store and the LiveKit server API of
//! the gatekeeper's state (`gatekeeper::CommsState`).

use async_trait::async_trait;

use crate::Address;
use crate::gatekeeper::SharedState;
use crate::gatekeeper::admission::cluster::fence::TokenFence;
use crate::gatekeeper::admission::cluster::subscriber::{
    ClusterGateway, GatewayError, IslandOccupant, OccupantError,
};
use crate::gatekeeper::livekit::Removal;

mod island;
pub use island::{LivekitCredentials, island_occupant, mint_island_connection_string};

pub struct StateGateway {
    state: SharedState,
    leased_connector: bool,
}

impl StateGateway {
    pub fn new(state: SharedState) -> Self {
        Self {
            state,
            leased_connector: false,
        }
    }

    pub(crate) fn leased(state: SharedState) -> Self {
        Self {
            state,
            leased_connector: true,
        }
    }

    async fn checked_lease(
        &self,
        admission: &super::fence::PulseAdmissionStamp,
        fence: Option<&TokenFence>,
        unowned: bool,
    ) -> Result<Option<super::safety::SafetyLease>, GatewayError> {
        if !self.state.verify_island_stamp(admission).await {
            return Err(GatewayError::Unknown);
        }
        let mut lease = self
            .state
            .island_safety
            .authorize_stamp(
                admission,
                self.state.cluster.control_v4_audience.as_deref(),
                fence,
                unowned,
            )
            .await?;
        // Only the leased subscriber is tied to connector ownership.
        // Independent refresh requests continue on every API replica.
        if self.leased_connector {
            self.check_connector(&mut lease.tx).await?;
        }
        Ok(Some(lease))
    }

    fn unavailable(error: impl std::fmt::Display) -> GatewayError {
        tracing::warn!(%error, "connector ownership check failed during island admission");
        dcl_metrics::ws::rejected("archipelago", "unavailable");
        GatewayError::Unknown
    }

    async fn check_connector(
        &self,
        connection: &mut sqlx::PgConnection,
    ) -> Result<(), GatewayError> {
        let fence = self
            .state
            .connector_term
            .get()
            .and_then(|term| term.lock().clone())
            .ok_or_else(|| Self::unavailable("no active connector term"))?;
        fence.check(connection).await.map_err(Self::unavailable)
    }

    // Check at dispatch. LiveKit cannot enforce a SQL generation and a takeover
    // may still race an in-flight request. Release the connection before the
    // network await so a stalled RPC cannot hold up the next generation.
    async fn check_recovery_room(&self) -> Result<(), GatewayError> {
        if self.leased_connector {
            tokio::time::timeout(std::time::Duration::from_millis(500), async {
                let mut connection = self.state.pool.acquire().await.map_err(Self::unavailable)?;
                self.check_connector(&mut connection).await
            })
            .await
            .map_err(Self::unavailable)??;
        }
        Ok(())
    }

    fn credentials(&self) -> LivekitCredentials<'_> {
        LivekitCredentials {
            api_key: &self.state.livekit.api_key,
            api_secret: &self.state.livekit.api_secret,
            ws_url: &self.state.livekit.client_url,
        }
    }
}

#[async_trait]
impl ClusterGateway for StateGateway {
    fn safety_store(&self) -> Option<super::safety::SafetyStore> {
        Some(self.state.island_safety.clone())
    }
    async fn check_removal_dispatch(
        &self,
        connection: &mut sqlx::PgConnection,
    ) -> Result<(), GatewayError> {
        if self.leased_connector {
            self.check_connector(connection).await?;
        }
        Ok(())
    }
    async fn ensure_recovery_room(&self, room: &str) -> Result<(), GatewayError> {
        self.check_recovery_room().await?;
        self.state
            .room_service()
            .ensure_cutoff_room(room)
            .await
            .map_err(|_| GatewayError::Unknown)
    }
    async fn is_denied(&self, wallet: &str) -> Result<bool, GatewayError> {
        let wallet = Address::parse(wallet).map_err(|e| GatewayError::new(e.to_string()))?;
        crate::gatekeeper::moderation::admission_ban(
            self.state.policy.as_ref(),
            self.state.bans.as_ref(),
            &wallet,
            None,
            None,
            chrono::Utc::now().naive_utc(),
        )
        .await
        .map(|ban| ban.is_some())
        .map_err(|e| GatewayError::new(e.to_string()))
    }

    async fn mint_connection_string(
        &self,
        _admission: &crate::gatekeeper::admission::cluster::fence::PulseAdmissionStamp,
        wallet: &str,
        session: Option<&str>,
        room: &str,
        ttl_seconds: u64,
        not_before_unix: Option<u64>,
    ) -> Result<String, GatewayError> {
        if ttl_seconds > super::MAX_ISLAND_TOKEN_TTL_SECONDS
            || _admission.wallet != wallet
            || Some(_admission.session.as_str()) != session
            || crate::rooms::island_room_name(&_admission.cluster_id) != room
            || not_before_unix != Some(_admission.credential_not_before)
        {
            return Err(GatewayError::Unknown);
        }
        let grant = self.state.generation_grant(_admission).await?;
        let lease = self.checked_lease(_admission, None, true).await?;
        if grant
            .as_ref()
            .is_some_and(|grant| !grant.consume(_admission))
        {
            return Err(GatewayError::Unknown);
        }
        let result = mint_island_connection_string(
            self.credentials(),
            wallet,
            session,
            room,
            ttl_seconds,
            not_before_unix,
        );
        if let Some(lease) = lease {
            lease.commit().await?;
        }
        result
    }

    async fn mint_fenced_connection_string(
        &self,
        _admission: &crate::gatekeeper::admission::cluster::fence::PulseAdmissionStamp,
        wallet: &str,
        room: &str,
        ttl_seconds: u64,
        fence: &TokenFence,
        not_before_unix: Option<u64>,
    ) -> Result<String, GatewayError> {
        if ttl_seconds > super::MAX_ISLAND_TOKEN_TTL_SECONDS
            || _admission.wallet != wallet
            || _admission.session != fence.owner_session
            || crate::rooms::island_room_name(&_admission.cluster_id) != room
            || not_before_unix != Some(_admission.credential_not_before)
        {
            return Err(GatewayError::Unknown);
        }
        let grant = self.state.generation_grant(_admission).await?;
        let lease = self.checked_lease(_admission, Some(fence), false).await?;
        if grant
            .as_ref()
            .is_some_and(|grant| !grant.consume(_admission))
        {
            return Err(GatewayError::Unknown);
        }
        let result = island::mint_fenced_island_connection_string(
            self.credentials(),
            wallet,
            room,
            ttl_seconds,
            fence,
            not_before_unix,
        );
        if let Some(lease) = lease {
            lease.commit().await?;
        }
        result
    }

    async fn remove_participant(
        &self,
        room: &str,
        identity: &str,
        revoke_tokens_minted_before: Option<i64>,
    ) -> Result<Removal, GatewayError> {
        // The dispatch transaction already checked ownership. Finish that exact
        // attempt even if the term has since closed, so its outcome can settle.
        self.state
            .island_removals()
            .remove_participant_with_cutoff(room, identity, revoke_tokens_minted_before)
            .await
            .map_err(|error| match error {
                crate::gatekeeper::livekit::RoomServiceError::RemovalRoomMissing => {
                    GatewayError::RoomMissing
                }
                crate::gatekeeper::livekit::RoomServiceError::RemovalRejected => {
                    GatewayError::DefiniteRejection
                }
                crate::gatekeeper::livekit::RoomServiceError::RemovalNotSent => {
                    GatewayError::NotSent
                }
                _ => GatewayError::Unknown,
            })
    }

    async fn holds_participant(&self, room: &str, identity: &str) -> Result<bool, GatewayError> {
        self.state
            .room_service()
            .holds_participant(room, identity)
            .await
            .map_err(|e| GatewayError::new(e.to_string()))
    }

    async fn island_occupant(
        &self,
        room: &str,
        wallet: &str,
    ) -> Result<IslandOccupant, OccupantError> {
        island_occupant(&self.state.room_service(), room, wallet).await
    }
}

#[cfg(test)]
mod moderation_boundary_tests {
    use super::*;
    use crate::gatekeeper::moderation::test_support::{StubBanStatus, state};
    use crate::interfaces::test_support::StubPolicy;
    use std::sync::Arc;
    #[tokio::test]
    async fn operator_block_denies_cluster_gateway_before_token_mint() {
        let gateway = StateGateway::new(Arc::new(state(
            StubPolicy {
                blocked: Ok(true),
                ..Default::default()
            },
            StubBanStatus(Err(crate::AuthorityNotEstablished::store_unavailable(
                "unexpected raw read",
                &sqlx::Error::PoolClosed,
            ))),
        )));
        assert!(
            gateway
                .is_denied("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
                .await
                .unwrap()
        );
    }
    #[tokio::test]
    async fn gateway_keeps_authority_fault_distinct_for_subscriber_failure_policy() {
        let gateway = StateGateway::new(Arc::new(state(
            StubPolicy {
                blocked: Err(crate::AuthorityNotEstablished::store_unavailable(
                    "worlds.blocked_wallets",
                    &sqlx::Error::PoolClosed,
                )),
                ..Default::default()
            },
            StubBanStatus::default(),
        )));
        assert!(
            gateway
                .is_denied("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
                .await
                .is_err()
        );
    }
}

#[cfg(test)]
mod connector_tests {
    use super::*;
    use crate::gatekeeper::CONNECTOR_ROLE_JOB;
    use crate::gatekeeper::admission::cluster::{fence::PulseAdmissionStamp, safety::SafetyStore};
    use crate::gatekeeper::bus::InProcessBus;
    use crate::gatekeeper::moderation::test_support::{StubBanStatus, state};
    use crate::interfaces::test_support::StubPolicy;
    use crate::jobs::{LeaseSettings, Leases};
    use crate::protocol::pulse::decentraland::pulse::PeerClusterSnapshot;
    use prost::Message;
    use std::sync::Arc;

    #[tokio::test]
    async fn deposed_connector_cannot_sign_before_local_cancellation() {
        let Some(pool) = crate::db::scratch::pool(4).await else {
            assert_ne!(
                std::env::var("GITHUB_ACTIONS").as_deref(),
                Ok("true"),
                "set CATALYST_TEST_DATABASE_URL"
            );
            return;
        };
        let settings =
            LeaseSettings::from_millis(uuid::Uuid::new_v4().to_string(), 3000, 3000).unwrap();
        let leases = Arc::new(Leases::new(pool.clone(), settings));
        let bus = Arc::new(InProcessBus::new());
        let mut state =
            state(StubPolicy::default(), StubBanStatus::default()).with_bus(bus.clone());
        state.pool = pool.clone();
        state.island_safety = SafetyStore::unfenced_test(pool);
        let state = Arc::new(state);
        let gateway = StateGateway::leased(state.clone());
        let term = state.connector_term.get_or_init(Default::default);
        let old = leases
            .try_acquire(CONNECTOR_ROLE_JOB)
            .await
            .unwrap()
            .unwrap();
        *term.lock() = Some(old.fence().clone());

        let snapshot = PeerClusterSnapshot {
            selected_origin: 1,
            selected_identity: Some(1),
            assignment_state: 1,
            wallet: format!("0x00000000{}", uuid::Uuid::new_v4().simple()),
            session: "0x1111111111111111111111111111111111111111".into(),
            cluster_id: "current".into(),
            realm: "realm".into(),
            source_incarnation: "source-a".into(),
            assignment_version: 1,
            pass: 1,
            token_not_before: Some(0),
            pending_takeovers: vec![],
        };
        let safety = state
            .island_safety
            .snapshot(&snapshot.wallet)
            .await
            .unwrap();
        let mut stamp = PulseAdmissionStamp::from_snapshot(&snapshot, safety.token_floor).unwrap();
        stamp.safety_generation = safety.generation;
        stamp.safety_token_floor = safety.token_floor;
        bus.respond_to_requests(Arc::new(move |_, _| Ok(snapshot.encode_to_vec())));
        let room = crate::rooms::island_room_name(&stamp.cluster_id);
        let mint = || {
            gateway.mint_connection_string(
                &stamp,
                &stamp.wallet,
                Some(&stamp.session),
                &room,
                60,
                Some(stamp.credential_not_before),
            )
        };
        mint().await.unwrap();
        gateway.check_recovery_room().await.unwrap();

        // Keep the old local term while another acquisition advances the SQL generation.
        old.release().await;
        let next = leases
            .try_acquire(CONNECTOR_ROLE_JOB)
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(mint().await, Err(GatewayError::Unknown)));
        assert!(gateway.check_recovery_room().await.is_err());
        *term.lock() = Some(next.fence().clone());
        mint().await.unwrap();
        next.release().await;
    }

    #[tokio::test]
    async fn handoff_fences_new_removals_but_finishes_committed_dispatch() {
        use crate::gatekeeper::admission::cluster::safety::Settlement;
        use crate::protocol::pulse::decentraland::pulse::PendingTakeover;

        let Some(pool) = crate::db::scratch::pool(4).await else {
            assert_ne!(
                std::env::var("GITHUB_ACTIONS").as_deref(),
                Ok("true"),
                "set CATALYST_TEST_DATABASE_URL"
            );
            return;
        };
        let settings =
            LeaseSettings::from_millis(uuid::Uuid::new_v4().to_string(), 3000, 3000).unwrap();
        let leases = Arc::new(Leases::new(pool.clone(), settings));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut state = state(StubPolicy::default(), StubBanStatus::default());
        state.livekit.api_url = format!("http://{}", listener.local_addr().unwrap());
        state.pool = pool.clone();
        state.island_safety = SafetyStore::unfenced_test(pool);
        let app = axum::Router::new().route(
            "/twirp/livekit.RoomService/RemoveParticipant",
            axum::routing::post(|| async { axum::Json(serde_json::json!({})) }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let state = Arc::new(state);
        let gateway = StateGateway::leased(state.clone());
        let term = state.connector_term.get_or_init(Default::default);
        let old = leases
            .try_acquire(CONNECTOR_ROLE_JOB)
            .await
            .unwrap()
            .unwrap();
        *term.lock() = Some(old.fence().clone());
        old.release().await;
        let next = leases
            .try_acquire(CONNECTOR_ROLE_JOB)
            .await
            .unwrap()
            .unwrap();

        let wallet = uuid::Uuid::new_v4().to_string();
        let operation = PendingTakeover {
            takeover_id: "one".into(),
            displaced_session: "old-session".into(),
            displaced_cluster_id: "old-room".into(),
            displaced_realm: "realm".into(),
        };
        let store = &state.island_safety;
        store
            .prepare_takeover(&wallet, "source", "successor", &operation)
            .await
            .unwrap();
        let begin =
            || store.begin_takeover_through(Some(&gateway), &wallet, "source", &operation, 0);
        assert!(begin().await.is_err());
        *term.lock() = None;
        assert!(begin().await.is_err());
        *term.lock() = Some(next.fence().clone());
        let dispatch = begin().await.unwrap().unwrap();
        assert!(
            dispatch.fresh,
            "a rejected owner must leave no dispatched row"
        );

        *term.lock() = None;
        next.release().await;
        let room = crate::rooms::island_room_name(&operation.displaced_cluster_id);
        let cutoff = crate::protocol::bus::cluster::cutoff_seconds(dispatch.cutoff);
        assert!(matches!(
            gateway
                .remove_participant(&room, &wallet, Some(cutoff))
                .await,
            Ok(Removal::Removed)
        ));
        assert!(
            store
                .settle(dispatch.dispatch_id, Settlement::Confirmed)
                .await
                .unwrap()
        );
        server.abort();
    }

    #[tokio::test]
    async fn recovery_room_bounds_pool_wait() {
        let Some(pool) = crate::db::scratch::pool(1).await else {
            assert_ne!(
                std::env::var("GITHUB_ACTIONS").as_deref(),
                Ok("true"),
                "set CATALYST_TEST_DATABASE_URL"
            );
            return;
        };
        let _busy = pool.acquire().await.unwrap();
        let mut state = state(StubPolicy::default(), StubBanStatus::default());
        state.pool = pool;
        let gateway = StateGateway::leased(Arc::new(state));
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            gateway.ensure_recovery_room("room"),
        )
        .await
        .expect("recovery must not wait for the pool acquire timeout");
        assert!(matches!(result, Err(GatewayError::Unknown)));
    }
}
