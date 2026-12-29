//! Two connector candidates on one database and one lease: what the next holder can mint, and
//! when, after the last one stops.
use std::time::Duration;

use catalyst::comms::gatekeeper::CONNECTOR_ROLE_JOB;
use catalyst::comms::gatekeeper::admission::cluster::ConnectorTerm;
use catalyst::comms::gatekeeper::admission::cluster::fence::{AssignmentFence, FenceError};
use catalyst::jobs::{Fence, Jobs, LeaseSettings, Leases};
use tokio_util::sync::CancellationToken;

use super::super::lost_commit::LostCommitProxy;
use super::*;

struct OpenTerm;

#[async_trait]
impl ConnectorTerm for OpenTerm {
    fn listener_ready(&self) -> bool {
        true
    }
    async fn open(self: Arc<Self>, _: Fence, _: &CancellationToken) -> bool {
        true
    }
    async fn close(self: Arc<Self>) {}
}

fn settings() -> LeaseSettings {
    LeaseSettings::from_millis(uuid::Uuid::new_v4().to_string(), 3_000, 3_000).unwrap()
}

struct Candidate {
    jobs: Jobs,
    role: CancellationToken,
}

impl Candidate {
    fn start(harness: &RetirementHarness, pool: &sqlx::PgPool, settings: &LeaseSettings) -> Self {
        let jobs = Jobs::with_leases(pool.clone(), settings.clone());
        let role =
            harness
                .runtime
                .start_leased(&jobs, CONNECTOR_ROLE_JOB, None, Arc::new(OpenTerm));
        Self { jobs, role }
    }

    async fn holds_role(&self) {
        tokio::time::timeout(Duration::from_secs(10), async {
            while !self
                .jobs
                .leases()
                .unwrap()
                .held()
                .iter()
                .any(|name| name == CONNECTOR_ROLE_JOB)
            {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the candidate takes the connector lease");
    }
}

async fn island(pool: &sqlx::PgPool, wallet: &str) -> Option<String> {
    sqlx::query_scalar::<_, Option<String>>("SELECT assignment_json->>'islandId' FROM social.archipelago_v4_assignments WHERE deployment_audience=$1 AND owner_address=$2 AND lane_key='realm'")
        .bind(AUDIENCE).bind(wallet).fetch_optional(pool).await.unwrap().flatten()
}

async fn fresh(pool: &sqlx::PgPool, wallet: &str) -> bool {
    sqlx::query_scalar("SELECT updated_at>=timezone('UTC',clock_timestamp())-interval '90 seconds' FROM social.archipelago_v4_assignments WHERE deployment_audience=$1 AND owner_address=$2 AND lane_key='realm'")
        .bind(AUDIENCE).bind(wallet).fetch_one(pool).await.unwrap()
}

/// Waits for the committed credential of a selection, well inside the 90-second row lease.
async fn minted(pool: &sqlx::PgPool, selected: &PeerClusterSnapshot) {
    let room = format!("island-{}", selected.cluster_id);
    tokio::time::timeout(Duration::from_secs(10), async {
        while island(pool, &selected.wallet).await.as_deref() != Some(room.as_str()) {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("a credential for the selected island");
}

#[tokio::test]
async fn a_changed_island_is_minted_right_after_a_clean_handoff() {
    let fixture = Fixture::new()
        .await
        .expect("required disposable PostgreSQL");
    let pool = &fixture.pool;
    let settings = settings();
    let mut first = RetirementHarness::new_unstarted(pool.clone(), 8);
    let second = first.peer(pool.clone(), 8);
    let holder = Candidate::start(&first, pool, &settings);
    holder.holds_role().await;
    let selected = first.select(WALLET, SESSION, true);
    first.hint(&selected).await;
    minted(pool, &selected).await;
    let before = periodic_native_owner_row(&fixture).await.unwrap();
    // The outgoing owner still has a commit to make when it is told to stop.
    let late = first.fence.lock_selected(&selected).await.unwrap();

    let successor = Candidate::start(&second, pool, &settings);
    holder.role.cancel();
    successor.holds_role().await;
    let changed = first.select(WALLET, SESSION, true);
    first.hint(&changed).await;
    minted(pool, &changed).await;

    let after = periodic_native_owner_row(&fixture).await.unwrap();
    assert_eq!(after.0, changed.session);
    assert!(
        after.1 > before.1 && after.3 > before.3,
        "a new owner epoch"
    );
    assert_eq!(
        second.gateway.fences.lock().unwrap().len(),
        1,
        "the successor mints once"
    );
    let document = super::super::assignment(pool, "island-late", None).await;
    assert_eq!(late.commit(document).await, Err(FenceError::Conflict));
    assert_eq!(periodic_native_owner_row(&fixture).await.unwrap(), after);
    holder.jobs.shutdown(Duration::from_secs(5)).await;
    successor.jobs.shutdown(Duration::from_secs(5)).await;
    fixture.finish().await;
}

#[tokio::test]
async fn an_owner_that_lost_its_lease_leaves_its_rows_to_lapse() {
    let fixture = Fixture::new()
        .await
        .expect("required disposable PostgreSQL");
    let pool = &fixture.pool;
    let mut harness = RetirementHarness::new_unstarted(pool.clone(), 8);
    let holder = Candidate::start(&harness, pool, &settings());
    holder.holds_role().await;
    let selected = harness.select(WALLET, SESSION, true);
    harness.hint(&selected).await;
    minted(pool, &selected).await;
    let row = periodic_native_owner_row(&fixture).await;

    let leases = holder.jobs.leases().unwrap();
    let backend = leases.backend_pid().await.unwrap();
    sqlx::query("SELECT pg_terminate_backend($1)")
        .bind(backend)
        .execute(pool)
        .await
        .unwrap();
    leases.keepalive_once().await;
    holder.role.cancel();
    holder.jobs.shutdown(Duration::from_secs(5)).await;
    assert_eq!(periodic_native_owner_row(&fixture).await, row);
    fixture.finish().await;
}

#[tokio::test]
async fn a_release_frees_only_the_settled_rows_this_lease_still_owns() {
    let fixture = Fixture::new()
        .await
        .expect("required disposable PostgreSQL");
    let pool = &fixture.pool;
    let leases = Arc::new(Leases::new(pool.clone(), settings()));
    let role = leases
        .try_acquire(CONNECTOR_ROLE_JOB)
        .await
        .unwrap()
        .unwrap();
    let proxy = LostCommitProxy::start(pool).await;
    let owner = super::super::PgAssignmentFence::unfenced_test(proxy.pool.clone(), AUDIENCE.into())
        .unwrap();
    let wallet = |n: u8| format!("0x{:040x}", 0xf0 + u16::from(n));
    let selected = |n: u8| PeerClusterSnapshot {
        wallet: wallet(n),
        session: SESSION.into(),
        cluster_id: "selected".into(),
        realm: "main".into(),
        source_incarnation: "handoff".into(),
        assignment_version: 1,
        pass: 1,
        selected_origin: 1,
        selected_identity: Some(1),
        assignment_state: 1,
        token_not_before: Some(0),
        pending_takeovers: vec![],
    };
    let [settled, kept, taken, busy, unresolved, foreign] = [1, 2, 3, 4, 5, 6];
    for n in [settled, kept, taken, busy] {
        owner.lock_selected(&selected(n)).await.unwrap();
    }
    proxy.lose_next_commit();
    assert!(owner.lock_selected(&selected(unresolved)).await.is_err());
    assert_eq!(owner.unresolved_mutations(), 1);
    seed_realm(pool, &wallet(foreign), SESSION, 1, 1, 1, None).await;
    assert!(
        owner
            .lock_selected(&selected(foreign))
            .await
            .unwrap()
            .read_only()
    );
    sqlx::query("UPDATE social.archipelago_v4_assignments SET owner_epoch=nextval('social.archipelago_v4_connection_epoch'),fencing_token=fencing_token+1 WHERE deployment_audience=$1 AND owner_address=$2")
        .bind(AUDIENCE).bind(wallet(taken)).execute(pool).await.unwrap();
    let mut other = pool.begin().await.unwrap();
    sqlx::query(
        "SELECT 1 FROM social.archipelago_v4_assignments WHERE owner_address=$1 FOR UPDATE",
    )
    .bind(wallet(busy))
    .execute(&mut *other)
    .await
    .unwrap();

    assert_eq!(owner.release_owned(role.fence()).await, Ok(2));
    other.rollback().await.unwrap();
    for n in [settled, kept] {
        assert!(!fresh(pool, &wallet(n)).await, "wallet {n} is free");
    }
    for n in [taken, busy, unresolved, foreign] {
        assert!(fresh(pool, &wallet(n)).await, "wallet {n} keeps its lease");
    }

    // A successor takes a freed wallet, even for a new session; the old owner cannot.
    let successor = fixture.fence().await;
    let mut renewed = selected(settled);
    renewed.session = STALE_SESSION.into();
    assert!(!successor.lock_selected(&renewed).await.unwrap().read_only());
    assert!(matches!(
        owner.lock_selected(&selected(settled)).await,
        Err(FenceError::Conflict)
    ));
    // The same process can also win the role again before anyone else does.
    let again = owner.lock_selected(&selected(kept)).await.unwrap();
    assert!(!again.read_only());
    drop(again);

    // A newer generation holds the role: the stale one can free nothing.
    let stale = role.fence().clone();
    role.release().await;
    let role = leases
        .try_acquire(CONNECTOR_ROLE_JOB)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(owner.release_owned(&stale).await, Err(FenceError::Conflict));
    assert!(fresh(pool, &wallet(kept)).await);

    // A stalled database costs the stop a bounded wait and frees nothing.
    let mut stalled = pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM ops.job_lease_fence FOR UPDATE")
        .execute(&mut *stalled)
        .await
        .unwrap();
    assert_eq!(
        owner.release_owned(role.fence()).await,
        Err(FenceError::Unavailable)
    );
    stalled.rollback().await.unwrap();
    assert!(fresh(pool, &wallet(kept)).await);

    role.release().await;
    proxy.pool.close().await;
    drop(proxy);
    fixture.finish().await;
}
