//! Takeovers left by a Pulse that a newer one replaced, over real PostgreSQL.
use super::*;
use crate::gatekeeper::admission::cluster::safety::{SafetyStore, Settlement};

const OLD_ROOM: &str = "island-old";

struct Deployment {
    pool: sqlx::PgPool,
    admin: sqlx::PgPool,
    name: String,
    wallet: String,
}

impl Deployment {
    const AUDIENCE: &'static str = "replaced-pulse";

    async fn new() -> Self {
        let (pool, admin, name) = liveness_isolated_pool().await;
        Self {
            pool,
            admin,
            name,
            wallet: format!("0x00000000{}", uuid::Uuid::new_v4().simple()),
        }
    }

    /// Registers a Pulse, replacing the one before it.
    async fn start_pulse(&self) -> String {
        let source = uuid::Uuid::new_v4().to_string();
        sqlx::query("INSERT INTO social.pulse_authority_generation(deployment_audience,epoch,source_incarnation) VALUES ($1,1,$2::uuid) ON CONFLICT(deployment_audience) DO UPDATE SET epoch=social.pulse_authority_generation.epoch+1,source_incarnation=EXCLUDED.source_incarnation")
            .bind(Self::AUDIENCE)
            .bind(&source)
            .execute(&self.pool)
            .await
            .unwrap();
        source
    }

    fn connector(&self, self_hosted_token_quarantine: bool) -> (SafetyStore, Harness) {
        let store = SafetyStore::new(self.pool.clone());
        let config = ClusterConfig {
            self_hosted_token_quarantine,
            control_v4_audience: Some(Self::AUDIENCE.into()),
            ..config()
        };
        (store.clone(), harness_with_store(config, None, Some(store)))
    }

    fn assign(&self, h: &Harness, source: &str, cluster: &str, takeovers: Vec<PendingTakeover>) {
        h.snapshot(&self.wallet, cluster, SESSION_B);
        let mut assignments = h.source.lock();
        let assignment = assignments.get_mut(&self.wallet).unwrap();
        assignment.source_incarnation = source.into();
        assignment.pending_takeovers = takeovers;
    }

    async fn prepare(&self, store: &SafetyStore, wallet: &str, source: &str) {
        store
            .prepare_takeover(wallet, source, SESSION_B, &retained_operation())
            .await
            .unwrap();
    }

    /// One scheduling second, with every earlier claim expired.
    async fn tick(&self, h: &Harness) {
        sqlx::query("UPDATE social.island_takeover_receipts SET next_attempt_at=timestamp '1970-01-01',claim_id=NULL,claim_until=NULL")
            .execute(&self.pool)
            .await
            .unwrap();
        *h.subscriber.selected_reconcile_at.lock() = tokio::time::Instant::now();
        h.subscriber.replay_due().await;
        h.subscriber.settle().await;
    }

    async fn pass_stored_floor(&self) -> Vec<uuid::Uuid> {
        sqlx::query_scalar("UPDATE social.island_cleanup_dispatches SET quarantine_until=timestamp '1970-01-01' WHERE state='quarantine' RETURNING dispatch_id")
            .fetch_all(&self.pool)
            .await
            .unwrap()
    }

    async fn pass_quarantine(&self, store: &SafetyStore) {
        for dispatch in self.pass_stored_floor().await {
            store.elapse_quarantine_for_test(dispatch, 122);
        }
    }

    /// The process that sent the wallet's last removal can no longer settle it.
    async fn outlast_the_sender(&self, wallet: &str) {
        sqlx::query("UPDATE social.island_cleanup_dispatches SET created_at=timezone('UTC',now())-interval '31 seconds' WHERE wallet=$1 AND state='dispatched'")
            .bind(wallet)
            .execute(&self.pool)
            .await
            .unwrap();
    }

    async fn states(&self, wallet: &str) -> Vec<String> {
        sqlx::query_scalar("SELECT state FROM social.island_cleanup_dispatches WHERE wallet=$1 ORDER BY fence_generation")
            .bind(wallet)
            .fetch_all(&self.pool)
            .await
            .unwrap()
    }

    async fn retired_by(&self, wallet: &str) -> Option<String> {
        sqlx::query_scalar(
            "SELECT retired_by_source FROM social.island_takeover_receipts WHERE wallet=$1",
        )
        .bind(wallet)
        .fetch_one(&self.pool)
        .await
        .unwrap()
    }

    async fn close(self) {
        liveness_drop_pool(&self.pool, &self.admin, &self.name).await;
    }
}

/// The player holds one credential, for the new Pulse's room.
fn assert_admitted(h: &Harness, room: &str) {
    let minted = h.gateway.minted();
    assert_eq!(minted.len(), 1, "{minted:?}");
    assert_eq!(minted[0].session.as_deref(), Some(SESSION_B));
    assert_eq!(minted[0].room, room);
    assert_eq!(h.delivered().len(), 1);
}

#[tokio::test]
async fn a_pulse_restart_mid_quarantine_gives_the_player_nearby_chat_again() {
    let d = Deployment::new().await;
    let old = d.start_pulse().await;
    let (store, h) = d.connector(true);
    d.assign(&h, &old, "old", vec![retained_operation()]);
    h.connect(&d.wallet, SESSION_B).await;
    assert_eq!(d.states(&d.wallet).await, ["quarantine"]);

    let new = d.start_pulse().await;
    d.assign(&h, &new, "new", vec![]);
    h.connect(&d.wallet, SESSION_B).await;
    d.tick(&h).await;
    assert_eq!(h.gateway.removals().len(), 1, "the quarantine still runs");
    assert!(h.gateway.minted().is_empty());

    d.pass_quarantine(&store).await;
    // The old Pulse's room emptied and closed when its players moved.
    h.gateway
        .remove_errors
        .lock()
        .push_back(GatewayError::RoomMissing);
    d.tick(&h).await;
    assert_admitted(&h, "island-new");
    assert_eq!(h.gateway.room_creations.load(Ordering::SeqCst), 1);
    assert_eq!(d.retired_by(&d.wallet).await, Some(new));

    d.tick(&h).await;
    let removals = h.gateway.removals();
    assert_eq!(removals.len(), 3);
    assert!(removals.iter().all(|removal| removal.room == OLD_ROOM));
    d.close().await;
}

/// The wait is a stored state, not a task in the wallet's lane: a newer takeover of the same room
/// is taken up while the first one waits, and only its session is admitted.
#[tokio::test]
async fn a_newer_takeover_mid_quarantine_admits_only_the_newest_session() {
    let d = Deployment::new().await;
    let pulse = d.start_pulse().await;
    let (store, h) = d.connector(true);
    d.assign(&h, &pulse, "old", vec![retained_operation()]);
    h.connect(&d.wallet, SESSION_B).await;
    assert_eq!(d.states(&d.wallet).await, ["quarantine"]);

    h.snapshot(&d.wallet, "old", SESSION_C);
    {
        let mut assignments = h.source.lock();
        let assignment = assignments.get_mut(&d.wallet).unwrap();
        assignment.source_incarnation = pulse;
        assignment.pending_takeovers.push(PendingTakeover {
            takeover_id: "newer-operation".into(),
            displaced_session: SESSION_B.into(),
            ..retained_operation()
        });
    }
    let mut newer = change("old", SESSION_C);
    newer.displaced_session = SESSION_B.into();
    newer.displaced_cluster_id = "old".into();
    h.bus.inject(
        &format!("peer.{}.cluster_change", d.wallet),
        &newer.encode_to_vec(),
    );
    h.subscriber.settle().await;
    assert_eq!(h.gateway.removals().len(), 1, "the quarantine still runs");
    assert!(h.gateway.minted().is_empty());

    // One wait for each takeover.
    for _ in 0..2 {
        assert!(h.gateway.minted().is_empty());
        d.pass_quarantine(&store).await;
        d.tick(&h).await;
    }
    let minted = h.gateway.minted();
    assert_eq!(minted.len(), 1, "{minted:?}");
    assert_eq!(minted[0].session.as_deref(), Some(SESSION_C));
    assert_eq!(minted[0].room, OLD_ROOM);
    assert_eq!(h.delivered().len(), 1);
    assert_eq!(h.gateway.removals().len(), 4);
    d.close().await;
}

#[tokio::test]
async fn a_connector_handoff_mid_quarantine_restarts_the_wait_and_finishes() {
    let d = Deployment::new().await;
    let old = d.start_pulse().await;
    let (first_store, first) = d.connector(true);
    d.prepare(&first_store, &d.wallet, &old).await;
    let new = d.start_pulse().await;
    d.tick(&first).await;
    assert_eq!(d.states(&d.wallet).await, ["quarantine"]);

    let (store, second) = d.connector(true);
    d.assign(&second, &new, "new", vec![]);
    // The deposed connector's own wait ends, but its lease check refuses the removal.
    first.gateway.deposed.store(true, Ordering::SeqCst);
    d.pass_quarantine(&first_store).await;
    d.tick(&first).await;
    // The new connector has not yet watched a full wait of its own.
    d.tick(&second).await;
    assert_eq!(first.gateway.removals().len(), 1);
    assert!(second.gateway.removals().is_empty());
    assert_eq!(d.states(&d.wallet).await, ["quarantine"]);

    d.pass_quarantine(&store).await;
    d.tick(&second).await;
    assert_eq!(second.gateway.removals().len(), 1);
    assert_admitted(&second, "island-new");
    assert_eq!(d.states(&d.wallet).await, ["superseded", "confirmed"]);
    d.close().await;
}

#[tokio::test]
async fn a_livekit_that_refused_connections_is_asked_again_once_it_is_back() {
    for replaced in [false, true] {
        let d = Deployment::new().await;
        let old = d.start_pulse().await;
        let (store, h) = d.connector(false);
        let current = if replaced {
            d.prepare(&store, &d.wallet, &old).await;
            let new = d.start_pulse().await;
            d.assign(&h, &new, "new", vec![]);
            new
        } else {
            d.assign(&h, &old, "new", vec![retained_operation()]);
            old
        };
        let stopped = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = stopped.local_addr().unwrap();
        drop(stopped);
        let mut livekit = crate::gatekeeper::moderation::test_support::state(
            Default::default(),
            Default::default(),
        );
        livekit.livekit.api_url = format!("http://{address}");
        *h.gateway.livekit.lock() = Some(Arc::new(livekit));
        let attempt = || async {
            if replaced {
                d.tick(&h).await;
            } else {
                h.connect(&d.wallet, SESSION_B).await;
            }
        };
        attempt().await;
        assert_eq!(d.states(&d.wallet).await, ["rejected"], "{replaced}");
        assert!(h.gateway.minted().is_empty());

        let listener = tokio::net::TcpListener::bind(address).await.unwrap();
        let app = axum::Router::new().fallback(axum::routing::post(|| async {
            axum::Json(serde_json::json!({}))
        }));
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        attempt().await;
        assert_admitted(&h, "island-new");
        assert_eq!(d.states(&d.wallet).await, ["rejected", "confirmed"]);
        assert_eq!(
            d.retired_by(&d.wallet).await,
            replaced.then_some(current),
            "only a replaced Pulse's receipt is retired without its acknowledgment"
        );
        server.abort();
        d.close().await;
    }
}

#[tokio::test]
async fn every_unfinished_state_finishes_and_an_unknown_removal_waits_until_it_is_uncertain() {
    let d = Deployment::new().await;
    let old = d.start_pulse().await;
    let (store, h) = d.connector(true);
    let modes = [
        "prepared",
        "rejected",
        "quarantine",
        "settled_late",
        "confirmed",
        "unknown",
    ];
    let wallet = |mode: &str| format!("{mode}-{}", d.wallet);
    for mode in modes {
        let wallet = wallet(mode);
        d.prepare(&store, &wallet, &old).await;
        if mode == "prepared" {
            continue;
        }
        let dispatch = store
            .begin_takeover(&wallet, &old, &retained_operation(), 0)
            .await
            .unwrap()
            .unwrap();
        let settlement = match mode {
            "rejected" => Settlement::Rejected,
            "quarantine" => Settlement::Quarantine(122),
            "settled_late" => Settlement::SettledLate,
            "confirmed" => Settlement::Confirmed,
            _ => continue,
        };
        assert!(
            store
                .settle(dispatch.dispatch_id, settlement)
                .await
                .unwrap()
        );
    }
    let new = d.start_pulse().await;
    // These wallets hold no socket: nothing but the receipt can finish them.
    d.tick(&h).await;
    d.pass_quarantine(&store).await;
    d.tick(&h).await;
    for mode in modes {
        let wallet = wallet(mode);
        let removals = h
            .gateway
            .removals()
            .iter()
            .filter(|removal| removal.identity == wallet)
            .count();
        let expected = match mode {
            "confirmed" | "unknown" => 0,
            "quarantine" => 1,
            _ => 2,
        };
        assert_eq!(removals, expected, "{mode}");
        let open = store.snapshot(&wallet).await.is_ok();
        assert_eq!(open, mode != "unknown", "{mode}");
        assert_eq!(
            d.retired_by(&wallet).await,
            open.then(|| new.clone()),
            "{mode}"
        );
    }
    let unknown = wallet("unknown");
    assert_eq!(d.states(&unknown).await, ["dispatched"]);
    d.outlast_the_sender(&unknown).await;
    d.tick(&h).await;
    assert_eq!(d.states(&unknown).await, ["superseded", "quarantine"]);
    assert!(store.snapshot(&unknown).await.is_err());
    d.pass_quarantine(&store).await;
    d.tick(&h).await;
    assert!(store.snapshot(&unknown).await.is_ok());
    assert_eq!(d.retired_by(&unknown).await, Some(new));
    d.close().await;
}

#[tokio::test]
async fn a_late_removal_never_reaches_the_new_session() {
    let d = Deployment::new().await;
    let old = d.start_pulse().await;
    let (store, h) = d.connector(true);
    d.assign(&h, &old, "old", vec![retained_operation()]);
    let release = Arc::new(Notify::new());
    *h.gateway.remove_pause.lock() = Some(release.clone());
    h.subscriber.announce_connect(&d.wallet, SESSION_B);
    h.gateway.remove_entered.notified().await;

    let new = d.start_pulse().await;
    d.assign(&h, &new, "new", vec![]);
    assert!(
        store.snapshot(&d.wallet).await.is_err(),
        "no credential exists while a removal is on its way"
    );
    *h.gateway.remove_pause.lock() = None;
    release.notify_one();
    h.subscriber.settle().await;
    h.connect(&d.wallet, SESSION_B).await;
    assert!(h.gateway.minted().is_empty());

    d.pass_quarantine(&store).await;
    d.tick(&h).await;
    assert_admitted(&h, "island-new");
    for _ in 0..2 {
        d.tick(&h).await;
    }
    let removals = h.gateway.removals();
    assert_eq!(removals.len(), 2, "nothing is removed after the credential");
    assert!(removals.iter().all(|removal| removal.room == OLD_ROOM));
    d.close().await;
}

#[tokio::test]
async fn an_unknown_final_removal_of_a_replaced_pulse_is_sent_again() {
    let d = Deployment::new().await;
    let old = d.start_pulse().await;
    let (store, h) = d.connector(true);
    d.prepare(&store, &d.wallet, &old).await;
    let new = d.start_pulse().await;
    d.tick(&h).await;
    d.pass_quarantine(&store).await;
    h.gateway
        .remove_errors
        .lock()
        .push_back(GatewayError::Unknown);
    d.tick(&h).await;
    assert!(store.snapshot(&d.wallet).await.is_err());

    d.outlast_the_sender(&d.wallet).await;
    d.tick(&h).await;
    assert_eq!(h.gateway.removals().len(), 3);
    assert_eq!(d.retired_by(&d.wallet).await, Some(new));
    assert!(store.snapshot(&d.wallet).await.is_ok());
    d.close().await;
}

#[tokio::test]
async fn an_answer_that_comes_after_the_resend_changes_nothing() {
    let d = Deployment::new().await;
    let old = d.start_pulse().await;
    let (store, h) = d.connector(true);
    d.prepare(&store, &d.wallet, &old).await;
    let first = store
        .begin_takeover(&d.wallet, &old, &retained_operation(), 0)
        .await
        .unwrap()
        .unwrap();
    d.outlast_the_sender(&d.wallet).await;
    let new = d.start_pulse().await;
    d.tick(&h).await;
    d.pass_quarantine(&store).await;
    d.tick(&h).await;
    let floor = store.snapshot(&d.wallet).await.unwrap().token_floor;
    assert!(
        floor > first.cutoff,
        "new credentials outlive the old cutoff"
    );

    assert!(
        !store
            .settle(first.dispatch_id, Settlement::Confirmed)
            .await
            .unwrap()
    );
    assert_eq!(store.snapshot(&d.wallet).await.unwrap().token_floor, floor);
    d.assign(&h, &new, "new", vec![]);
    h.connect(&d.wallet, SESSION_B).await;
    assert_admitted(&h, "island-new");
    let removals = h.gateway.removals();
    assert!(removals.iter().all(|removal| removal.room == OLD_ROOM));
    d.close().await;
}

#[tokio::test]
async fn an_unknown_removal_of_the_current_pulse_or_a_ban_never_repeats() {
    let d = Deployment::new().await;
    let old = d.start_pulse().await;
    let (store, h) = d.connector(true);
    let banned = format!("banned-{}", d.wallet);
    let mut lease = store.lock(&banned).await.unwrap();
    store
        .insert_dispatch(
            &mut lease,
            &banned,
            OLD_ROOM,
            &banned,
            0,
            None,
            "island_enforcement",
            None,
            None,
            Some(("platform", "root", "target", uuid::Uuid::new_v4())),
        )
        .await
        .unwrap()
        .unwrap();
    lease.commit().await.unwrap();
    d.start_pulse().await;
    let current = d.start_pulse().await;
    assert_ne!(old, current);
    d.assign(&h, &current, "old", vec![retained_operation()]);
    h.gateway
        .remove_errors
        .lock()
        .push_back(GatewayError::Unknown);
    h.connect(&d.wallet, SESSION_B).await;
    for wallet in [&banned, &d.wallet] {
        d.outlast_the_sender(wallet).await;
    }
    for _ in 0..2 {
        d.tick(&h).await;
        h.connect(&d.wallet, SESSION_B).await;
    }
    assert_eq!(h.gateway.removals().len(), 1);
    for wallet in [&banned, &d.wallet] {
        assert_eq!(d.states(wallet).await, ["dispatched"]);
        assert!(store.snapshot(wallet).await.is_err());
    }
    assert!(h.gateway.minted().is_empty());
    d.close().await;
}

#[tokio::test]
async fn two_owners_of_one_takeover_send_each_removal_once() {
    let d = Deployment::new().await;
    let old = d.start_pulse().await;
    let (stores, owners): (Vec<_>, Vec<_>) = (0..2).map(|_| d.connector(true)).unzip();
    d.prepare(&stores[0], &d.wallet, &old).await;
    d.start_pulse().await;
    let claim = async |store: &SafetyStore| {
        sqlx::query("UPDATE social.island_takeover_receipts SET next_attempt_at=timestamp '1970-01-01',claim_id=NULL,claim_until=NULL")
            .execute(&d.pool)
            .await
            .unwrap();
        store
            .due_superseded_takeovers(Deployment::AUDIENCE, 16)
            .await
            .unwrap()
            .pop()
            .unwrap()
    };
    for (round, states) in [&["quarantine"][..], &["superseded", "confirmed"][..]]
        .into_iter()
        .enumerate()
    {
        for store in &stores {
            d.pass_quarantine(store).await;
        }
        // Both claim before either starts: a claim skips a receipt whose removal is under way.
        let claims = [claim(&stores[0]).await, claim(&stores[1]).await];
        for (due, owner) in claims.into_iter().zip(&owners) {
            *owner.gateway.remove_pause.lock() = Some(Arc::new(Notify::new()));
            owner
                .subscriber
                .finish_superseded(Deployment::AUDIENCE.into(), due);
        }
        // Whichever owner committed its dispatch is held in the removal; the other gives up.
        tokio::select! {
            () = owners[0].gateway.remove_entered.notified() => owners[1].subscriber.settle().await,
            () = owners[1].gateway.remove_entered.notified() => owners[0].subscriber.settle().await,
        }
        for owner in &owners {
            if let Some(pause) = owner.gateway.remove_pause.lock().take() {
                pause.notify_one();
            }
            owner.subscriber.settle().await;
        }
        let sent: usize = owners.iter().map(|o| o.gateway.removals().len()).sum();
        assert_eq!(sent, round + 1);
        assert_eq!(d.states(&d.wallet).await, states);
    }
    d.close().await;
}

#[tokio::test]
async fn only_a_source_no_pulse_registers_counts_as_replaced() {
    let d = Deployment::new().await;
    let (store, h) = d.connector(true);
    let source = uuid::Uuid::new_v4().to_string();
    d.prepare(&store, &d.wallet, &source).await;
    let register = async |audience: &str, source: &str| {
        sqlx::query("INSERT INTO social.pulse_authority_generation(deployment_audience,epoch,source_incarnation) VALUES ($1,1,$2::uuid) ON CONFLICT(deployment_audience) DO UPDATE SET source_incarnation=EXCLUDED.source_incarnation")
            .bind(audience)
            .bind(source)
            .execute(&d.pool)
            .await
            .unwrap();
    };
    let due = DueTakeover {
        wallet: d.wallet.clone(),
        source: source.clone(),
        successor: SESSION_B.into(),
        operation: retained_operation(),
    };
    for step in [
        "no generation",
        "own generation",
        "another audience",
        "replaced",
    ] {
        match step {
            "own generation" => register(Deployment::AUDIENCE, &source).await,
            "another audience" => {
                register("other", &source).await;
                d.start_pulse().await;
            }
            "replaced" => register("other", &uuid::Uuid::new_v4().to_string()).await,
            _ => {}
        }
        let replaced = step == "replaced";
        let expire = "UPDATE social.island_takeover_receipts SET next_attempt_at=timestamp '1970-01-01',claim_id=NULL,claim_until=NULL";
        sqlx::query(expire).execute(&d.pool).await.unwrap();
        let claimed = store
            .due_superseded_takeovers(Deployment::AUDIENCE, 16)
            .await
            .unwrap();
        assert_eq!(claimed.len(), usize::from(replaced), "{step}");
        sqlx::query(expire).execute(&d.pool).await.unwrap();
        let claimed = store
            .due_takeovers(Some(Deployment::AUDIENCE))
            .await
            .unwrap();
        assert_eq!(claimed.len(), usize::from(!replaced), "{step}");
        let begun = store
            .begin_superseded_takeover(h.gateway.as_ref(), Deployment::AUDIENCE, &due)
            .await;
        assert_eq!(begun.is_ok(), replaced, "{step}");
        let retired = store
            .retire_superseded(Deployment::AUDIENCE, &d.wallet, &source)
            .await;
        assert_eq!(retired.is_ok(), replaced, "{step}");
    }
    assert_eq!(d.states(&d.wallet).await, ["dispatched"]);
    assert_eq!(d.retired_by(&d.wallet).await, None);
    d.close().await;
}
