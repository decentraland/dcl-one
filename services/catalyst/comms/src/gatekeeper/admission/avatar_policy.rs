//! World avatar admission for authenticated Pulse connections. The client sends the realm it
//! received, while Pulse supplies the wallet and session it verified during authentication.

use std::time::{Duration, Instant};

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use sqlx::PgPool;

use crate::Address;
use crate::access::{Access, WorldAdmission};
use crate::gatekeeper::SharedState;
use crate::interfaces::AvatarWorld;
use crate::metrics::declarations::AVATAR_ADMISSION_UNAVAILABLE;
use crate::world_identity::WorldName;

pub(crate) const PATH: &str = "/internal/pulse/avatar-admission/v1";
const MAX_LEASE_MS: i64 = 10_000;

static TIMEOUT: FailureStage = FailureStage::new("timeout");
static AVATAR_CATALOGUE: FailureStage = FailureStage::new("avatar_catalogue");
static ADMISSION_BAN: FailureStage = FailureStage::new("admission_ban");
static WORLD_ADMISSION: FailureStage = FailureStage::new("world_admission");
static CAN_ACCESS: FailureStage = FailureStage::new("can_access");
static PASSWORD_LEASE: FailureStage = FailureStage::new("password_lease");

/// Count every failure but warn at most once a minute per check during an outage.
struct FailureStage {
    label: &'static str,
    last_warning: Mutex<Option<Instant>>,
}

impl FailureStage {
    const fn new(label: &'static str) -> Self {
        Self {
            label,
            last_warning: Mutex::new(None),
        }
    }

    fn should_warn(&self, now: Instant) -> bool {
        let mut last = self.last_warning.lock();
        if last.is_some_and(|at| now.duration_since(at) < Duration::from_secs(60)) {
            return false;
        }
        *last = Some(now);
        true
    }

    fn unavailable(&self) -> StatusCode {
        AVATAR_ADMISSION_UNAVAILABLE
            .handle([self.label])
            .increment(1);
        if self.should_warn(Instant::now()) {
            tracing::warn!(stage = self.label, "Pulse avatar admission unavailable");
        }
        StatusCode::SERVICE_UNAVAILABLE
    }
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Request<'a> {
    pub realm: &'a str,
    pub wallet: &'a str,
    pub session: &'a str,
}

#[derive(Deserialize)]
pub(crate) struct IncomingRequest {
    realm: String,
    wallet: String,
    session: String,
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Lease {
    pub valid_for_ms: u64,
}

pub(crate) async fn authorize(
    State(state): State<SharedState>,
    headers: HeaderMap,
    Json(request): Json<IncomingRequest>,
) -> Result<Json<Lease>, StatusCode> {
    if !crate::auth::admin_bearer::matches(state.settings.moderator_token.as_deref(), &headers) {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let (Ok(wallet), Ok(session)) = (
        Address::parse(&request.wallet),
        Address::parse(&request.session),
    ) else {
        return Err(StatusCode::BAD_REQUEST);
    };
    if request.realm.trim().is_empty() || request.realm.len() > 1024 {
        return Err(StatusCode::BAD_REQUEST);
    }
    let verdict = tokio::time::timeout(
        Duration::from_millis(850),
        admission(&state, &request.realm, &wallet, &session),
    )
    .await
    .map_err(|_| TIMEOUT.unavailable())?;
    match verdict {
        Ok(lease) => Ok(Json(lease)),
        Err(StatusCode::FORBIDDEN) => Ok(Json(Lease { valid_for_ms: 0 })),
        Err(status) => Err(status),
    }
}

async fn admission(
    state: &SharedState,
    realm: &str,
    wallet: &Address,
    session: &Address,
) -> Result<Lease, StatusCode> {
    let world = match state
        .scenes
        .avatar_world(realm)
        .await
        .map_err(|_| AVATAR_CATALOGUE.unavailable())?
    {
        AvatarWorld::Ambiguous | AvatarWorld::OtherRealm => return Err(StatusCode::FORBIDDEN),
        AvatarWorld::World(world) => world,
    };
    let now = chrono::Utc::now().naive_utc();
    let ban = crate::gatekeeper::moderation::admission_ban(
        state.policy.as_ref(),
        state.bans.as_ref(),
        wallet,
        None,
        None,
        now,
    )
    .await
    .map_err(|_| ADMISSION_BAN.unavailable())?;
    if ban.is_some()
        || state.deny_list.is_denied(wallet.as_str()).await
        || !matches!(
            state
                .policy
                .world_admission(&world, now)
                .await
                .map_err(|_| WORLD_ADMISSION.unavailable())?,
            WorldAdmission::Open(_)
        )
    {
        return Err(StatusCode::FORBIDDEN);
    }
    let valid_for_ms = match state
        .policy
        .can_access(&world, wallet, None, None, None, now)
        .await
        .map_err(|_| CAN_ACCESS.unavailable())?
    {
        Access::Allowed(_) => Ok(MAX_LEASE_MS as u64),
        Access::InvalidSecret => password_lease(&state.pool, &world, wallet, session)
            .await
            .map_err(|_| PASSWORD_LEASE.unavailable())?
            .ok_or(StatusCode::FORBIDDEN),
        Access::NotAllowed | Access::Banned(_) => Err(StatusCode::FORBIDDEN),
    }?;
    Ok(Lease { valid_for_ms })
}

pub(super) async fn record_password_admission(
    pool: &PgPool,
    world: &WorldName,
    wallet: &Address,
    session: &str,
    started: chrono::NaiveDateTime,
    expires: chrono::DateTime<chrono::Utc>,
) -> Result<(), sqlx::Error> {
    sqlx::query("INSERT INTO social.pulse_world_password_admissions AS permit (world_name, wallet, session, authorized_at, expires_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (world_name,wallet,session) DO UPDATE SET authorized_at=EXCLUDED.authorized_at, expires_at=EXCLUDED.expires_at WHERE permit.authorized_at < EXCLUDED.authorized_at")
        .bind(world.key()).bind(wallet.as_str()).bind(session).bind(started).bind(expires)
        .execute(pool).await?;
    Ok(())
}

async fn password_lease(
    pool: &PgPool,
    world: &WorldName,
    wallet: &Address,
    session: &Address,
) -> Result<Option<u64>, sqlx::Error> {
    let ttl = sqlx::query_scalar::<_, i64>(
        "SELECT LEAST($4, floor(extract(epoch FROM (p.expires_at-clock_timestamp()))*1000)::bigint)
         FROM social.pulse_world_password_admissions p
         LEFT JOIN social.world_access_rechecks r USING (world_name)
         WHERE p.world_name=$1 AND p.wallet=$2 AND p.session=$3
           AND p.expires_at>clock_timestamp()
           AND (r.changed_at IS NULL OR p.authorized_at>r.changed_at)",
    )
    .bind(world.key())
    .bind(wallet.as_str())
    .bind(session.as_str())
    .bind(MAX_LEASE_MS)
    .fetch_optional(pool)
    .await?;
    Ok(ttl
        .and_then(|ms| u64::try_from(ms).ok())
        .filter(|ms| *ms > 0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{TimeDelta, Utc};

    #[tokio::test]
    async fn only_authenticated_catalogue_failures_count_as_unavailable() {
        use crate::gatekeeper::moderation::test_support::state;
        let mut comms = state(Default::default(), Default::default());
        comms.settings.moderator_token = Some("test".into());
        let shared = std::sync::Arc::new(comms);
        let request = || {
            Json(IncomingRequest {
                realm: "example.dcl.eth".into(),
                wallet: "0x1111111111111111111111111111111111111111".into(),
                session: "0x2222222222222222222222222222222222222222".into(),
            })
        };
        let recorder = dcl_metrics::PrometheusBuilder::new().build_recorder();
        let handle = recorder.handle();
        let _recording = dcl_metrics::set_default_local_recorder(&recorder);
        let mut headers = HeaderMap::new();
        assert!(matches!(
            authorize(State(shared.clone()), headers.clone(), request()).await,
            Err(StatusCode::UNAUTHORIZED)
        ));
        headers.insert("authorization", "Bearer test".parse().unwrap());
        // StubScenes uses the default unavailable avatar catalogue.
        assert!(matches!(
            authorize(State(shared), headers, request()).await,
            Err(StatusCode::SERVICE_UNAVAILABLE)
        ));
        assert!(
            handle.render().contains(
                r#"comms_avatar_admission_unavailable_total{stage="avatar_catalogue"} 1"#
            )
        );
    }

    #[test]
    fn failures_count_every_503_even_when_warnings_are_suppressed() {
        let recorder = dcl_metrics::PrometheusBuilder::new().build_recorder();
        let handle = recorder.handle();
        let stages = [
            (&TIMEOUT, "timeout"),
            (&AVATAR_CATALOGUE, "avatar_catalogue"),
            (&ADMISSION_BAN, "admission_ban"),
            (&WORLD_ADMISSION, "world_admission"),
            (&CAN_ACCESS, "can_access"),
            (&PASSWORD_LEASE, "password_lease"),
        ];
        dcl_metrics::with_local_recorder(&recorder, || {
            for (stage, _) in stages {
                for _ in 0..2 {
                    assert_eq!(stage.unavailable(), StatusCode::SERVICE_UNAVAILABLE);
                }
            }
        });
        let rendered = handle.render();
        for (_, label) in stages {
            assert!(
                rendered.contains(&format!(
                    r#"comms_avatar_admission_unavailable_total{{stage="{label}"}} 2"#
                )),
                "{rendered}"
            );
        }
    }

    #[test]
    fn warning_limit_is_independent_per_check_and_recovers() {
        let catalogue = FailureStage::new("avatar_catalogue");
        let timeout = FailureStage::new("timeout");
        let now = Instant::now();
        assert!(catalogue.should_warn(now));
        assert!(!catalogue.should_warn(now + Duration::from_secs(59)));
        assert!(timeout.should_warn(now));
        assert!(catalogue.should_warn(now + Duration::from_secs(60)));
    }

    #[tokio::test]
    async fn pulse_password_admission_is_bound_to_world_wallet_and_session_and_revoked_by_edits() {
        let Some(pool) = crate::db::scratch::pool(2).await else {
            return;
        };
        let world = WorldName::parse(&format!("pulse-{}.dcl.eth", uuid::Uuid::new_v4())).unwrap();
        let other_world = WorldName::parse("another.dcl.eth").unwrap();
        let wallet = Address::parse("0x1111111111111111111111111111111111111111").unwrap();
        let session = Address::parse("0x2222222222222222222222222222222222222222").unwrap();
        let stranger = Address::parse("0x3333333333333333333333333333333333333333").unwrap();
        sqlx::query("INSERT INTO worlds.worlds(name) VALUES($1)")
            .bind(world.key())
            .execute(&pool)
            .await
            .unwrap();
        let issued = Utc::now();
        record_password_admission(
            &pool,
            &world,
            &wallet,
            session.as_str(),
            issued.naive_utc(),
            issued + TimeDelta::hours(1),
        )
        .await
        .unwrap();
        assert_eq!(
            password_lease(&pool, &world, &wallet, &session)
                .await
                .unwrap(),
            Some(MAX_LEASE_MS as u64)
        );
        assert!(
            password_lease(&pool, &world, &wallet, &stranger)
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            password_lease(&pool, &world, &stranger, &session)
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            password_lease(&pool, &other_world, &wallet, &session)
                .await
                .unwrap()
                .is_none()
        );
        sqlx::query("INSERT INTO social.world_access_rechecks(world_name, changed_at) VALUES($1,$2) ON CONFLICT(world_name) DO UPDATE SET changed_at=EXCLUDED.changed_at")
            .bind(world.key()).bind(issued.naive_utc()).execute(&pool).await.unwrap();
        assert!(
            password_lease(&pool, &world, &wallet, &session)
                .await
                .unwrap()
                .is_none()
        );
    }
}
