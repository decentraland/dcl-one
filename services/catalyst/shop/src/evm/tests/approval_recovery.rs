//! Replacement replicas recover durable evidence without a second submission.
use super::super::handlers::transactions::recover_approvals;
use super::*;
use crate::jobs::Jobs;
use std::sync::atomic::{AtomicBool, Ordering};

async fn due(pool: &PgPool) {
    sqlx::query("UPDATE explore_api.auth_relay_recovery SET next_attempt = timezone('UTC', now()) - interval '1 minute'")
        .execute(pool).await.unwrap();
}

async fn due_unnamed(pool: &PgPool) {
    sqlx::query("UPDATE economy.relay_recovery SET next_attempt=timezone('UTC',now())")
        .execute(pool)
        .await
        .unwrap();
}

pub(super) async fn recover(state: &SharedState) {
    let jobs = Jobs::new();
    super::super::spawn_jobs(state, &jobs);
    jobs.start_notification_dispatcher();
    tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            let report = jobs
                .delivery_reports()
                .into_iter()
                .find(|r| r.name == "approval-settlement-recovery")
                .unwrap();
            if report.passes > 0 {
                assert!(report.last_error.is_none(), "{:?}", report.last_error);
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert!(jobs.shutdown(Duration::from_secs(2)).await.is_empty());
}

async fn unnamed_checkpoint(pool: &PgPool, age_hours: i32, due_in_hours: i32) {
    sqlx::query(
        "WITH reservation AS (
            INSERT INTO economy.transactions
                (session_id,user_address,chain_id,contract_address,created_at)
            VALUES ('session','buyer',137,'contract',timezone('UTC',now()) - make_interval(hours => $1))
            RETURNING id
        ) INSERT INTO economy.relay_recovery (transaction_id,next_attempt,accepted_hash)
          SELECT id,timezone('UTC',now()) + make_interval(hours => $2),'0x' || repeat('a',64)
          FROM reservation",
    )
    .bind(age_hours)
    .bind(due_in_hours)
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn expired_unnamed_evidence_leaves_the_due_queue_without_settling() {
    let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
        return;
    };
    unnamed_checkpoint(&pool, 25, 0).await;
    recover(&state(pool.clone(), Settings::for_tests())).await;
    let parked: bool = sqlx::query_scalar(
        "SELECT next_attempt='infinity'::timestamp AND attempts=0 AND tx_hash IS NULL
         FROM economy.relay_recovery r JOIN economy.transactions t ON t.id=r.transaction_id
         WHERE t.session_id='session'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(parked);
}

async fn recovery_context(jobs: &Jobs) -> crate::jobs::JobContext {
    let (tx, rx) = tokio::sync::oneshot::channel();
    jobs.spawn("recovery-test", |ctx| async move {
        let _ = tx.send(ctx);
        Ok(())
    });
    rx.await.unwrap()
}

#[tokio::test]
async fn a_full_page_of_parked_lookups_keeps_the_fast_poll_for_live_work() {
    use crate::shared::auth_relays::recovery::LIMIT;

    let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
        return;
    };
    // The first page includes a settled reservation with a null session
    // and expired ones. Only the last reservation is eligible to settle.
    let limit = i64::try_from(LIMIT).unwrap();
    sqlx::query(
        "WITH reservations AS (
            INSERT INTO economy.transactions
                (session_id,tx_hash,user_address,chain_id,contract_address,created_at)
            SELECT CASE WHEN i > 0 THEN i::text END,
                   CASE WHEN i = 0 THEN '0x' || repeat('b',64) END,
                   CASE WHEN i = $1 THEN 'live' ELSE 'old' END,137,'contract',
                   timezone('UTC',now()) - CASE WHEN i = $1 THEN interval '1 minute'
                                               ELSE interval '25 hours' END
            FROM generate_series(0::bigint,$1) i
            RETURNING id,created_at
        ) INSERT INTO economy.relay_recovery (transaction_id,next_attempt,accepted_hash)
          SELECT id,created_at,'0x' || repeat('a',64) FROM reservations",
    )
    .bind(limit)
    .execute(&pool)
    .await
    .unwrap();

    let jobs = Jobs::new();
    let ctx = recovery_context(&jobs).await;
    let catch_up = AtomicBool::new(false);
    let service = state(pool.clone(), Settings::for_tests());
    assert_eq!(
        recover_approvals(&service, &ctx, &catch_up).await.unwrap(),
        Duration::from_secs(1)
    );
    assert!(confirmed_hash(&pool, "live").await.is_none());
    assert_eq!(
        recover_approvals(&service, &ctx, &catch_up).await.unwrap(),
        Duration::from_secs(15)
    );
    assert_eq!(
        confirmed_hash(&pool, "live").await,
        Some(format!("0x{}", "a".repeat(64)))
    );
    assert!(jobs.shutdown(Duration::from_secs(2)).await.is_empty());
}

async fn future_named_checkpoint(pool: &PgPool) {
    let id = seed_auth_request(
        pool,
        VICTIM,
        COLLECTION,
        FS,
        "pending",
        chrono::TimeDelta::minutes(5),
    )
    .await;
    sqlx::query(
        "WITH claim AS (
            INSERT INTO explore_api.auth_request_relays
                (request_id,call_hash,reviewed_call,verified_as,token,state,claimed_at,in_flight_until)
            VALUES ($1,'call','review','verified','named','in_flight',
                    timezone('UTC',now()),timezone('UTC',now())+interval '5 minutes')
            RETURNING request_id, in_flight_until
         ) INSERT INTO explore_api.auth_relay_recovery(request_id,next_attempt,accepted_hash)
           SELECT request_id,in_flight_until,'0x'||repeat('c',64) FROM claim",
    )
    .bind(id)
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn a_claim_rechecks_later_queues_that_became_due_after_the_poll() {
    for (named, unnamed) in [(true, true), (true, false), (false, true)] {
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        if named {
            future_named_checkpoint(&pool).await;
            due(&pool).await;
        }
        if unnamed {
            // With a named claim, the unnamed checkpoint starts outside the poll.
            unnamed_checkpoint(&pool, 23, i32::from(named)).await;
        }
        // Make later work due as the first claim commits, without racing a timer.
        sqlx::raw_sql(
            "INSERT INTO economy.relay_requests(chain_id,signed_call,expires_at,retry)
             VALUES (137,'0x'||repeat('b',64),timezone('UTC',now()) + interval '1 hour',false);
             CREATE FUNCTION economy.advance_deadlines() RETURNS trigger LANGUAGE plpgsql AS $$
             BEGIN
                IF TG_TABLE_SCHEMA = 'explore_api' THEN
                    UPDATE economy.relay_recovery SET next_attempt=timezone('UTC',now());
                END IF;
                UPDATE economy.relay_requests SET expires_at=timezone('UTC',now());
                RETURN NULL;
             END $$;
             CREATE TRIGGER advance AFTER UPDATE OF attempts ON explore_api.auth_relay_recovery
                FOR EACH ROW EXECUTE FUNCTION economy.advance_deadlines();
             CREATE TRIGGER advance AFTER UPDATE OF attempts ON economy.relay_recovery
                FOR EACH ROW EXECUTE FUNCTION economy.advance_deadlines();",
        )
        .execute(&pool)
        .await
        .unwrap();
        recover(&state(pool.clone(), Settings::for_tests())).await;
        if unnamed {
            assert_eq!(
                confirmed_hash(&pool, "buyer").await,
                Some(format!("0x{}", "a".repeat(64)))
            );
        }
        let remaining: i64 = sqlx::query_scalar("SELECT count(*) FROM economy.relay_requests")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(remaining, 0, "named={named}, unnamed={unnamed}");
    }
}

#[tokio::test]
async fn a_sparse_named_claim_rechecks_empty_queues_with_one_read() {
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    future_named_checkpoint(&pool).await;
    due(&pool).await;
    let registry = dcl_metrics::Registry::new(&[super::super::metrics::FAMILIES]).unwrap();
    let recorder = registry
        .build_recorder(dcl_metrics::PrometheusBuilder::new())
        .unwrap();
    let _local = dcl_metrics::set_default_local_recorder(&recorder);
    let jobs = Jobs::new();
    let ctx = recovery_context(&jobs).await;
    let service = state(pool, Settings::for_tests());
    let next = recover_approvals(&service, &ctx, &AtomicBool::new(false))
        .await
        .unwrap();
    assert_eq!(next, Duration::from_secs(15));
    let scrape = recorder.handle().render();
    for query in ["probe", "named", "remaining"] {
        assert!(
            scrape.contains(&format!(
                r#"catalyst_relay_recovery_checks_total{{query="{query}"}} 1"#
            )),
            "{scrape}"
        );
    }
    assert!(!scrape.contains(r#"query="unnamed""#), "{scrape}");
    assert!(!scrape.contains(r#"query="sweep""#), "{scrape}");
    assert!(
        scrape.contains(r#"catalyst_relay_recovery_claim_age_seconds_count{queue="named"} 1"#),
        "{scrape}"
    );
    assert!(jobs.shutdown(Duration::from_secs(2)).await.is_empty());
}

#[tokio::test]
async fn relay_poll_skips_idle_queues_but_checks_all_after_a_full_sweep() {
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    future_named_checkpoint(&pool).await;
    unnamed_checkpoint(&pool, 0, 1).await;
    // Statement triggers also record a claim or sweep that finds no rows.
    sqlx::raw_sql(
        "CREATE TABLE economy.operations (queue text);
         CREATE FUNCTION economy.track_queue() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN INSERT INTO economy.operations VALUES (TG_TABLE_NAME); RETURN NULL; END $$;
         CREATE TRIGGER track BEFORE UPDATE ON explore_api.auth_relay_recovery
            FOR EACH STATEMENT EXECUTE FUNCTION economy.track_queue();
         CREATE TRIGGER track BEFORE UPDATE ON economy.relay_recovery
            FOR EACH STATEMENT EXECUTE FUNCTION economy.track_queue();
         CREATE TRIGGER track BEFORE DELETE ON economy.relay_requests
            FOR EACH STATEMENT EXECUTE FUNCTION economy.track_queue();
         INSERT INTO economy.relay_requests(chain_id,signed_call,expires_at,retry)
         VALUES (137,'0x'||repeat('a',64),timezone('UTC', now()) + interval '1 hour',false);",
    )
    .execute(&pool)
    .await
    .unwrap();
    let jobs = Jobs::new();
    let ctx = recovery_context(&jobs).await;
    let catch_up = AtomicBool::new(false);
    let service = state(pool.clone(), Settings::for_tests());
    let poll = || recover_approvals(&service, &ctx, &catch_up);
    let operations = || async {
        let mut rows =
            sqlx::query_scalar::<_, String>("DELETE FROM economy.operations RETURNING queue")
                .fetch_all(&pool)
                .await
                .unwrap();
        rows.sort();
        rows
    };
    assert_eq!(poll().await.unwrap(), Duration::from_secs(15));
    assert!(operations().await.is_empty());

    sqlx::query(
        "INSERT INTO economy.relay_requests(chain_id,signed_call,expires_at,retry)
         SELECT 137,'0x'||repeat('b',64),timezone('UTC', now()),false FROM generate_series(1,257)",
    )
    .execute(&pool)
    .await
    .unwrap();
    assert_eq!(poll().await.unwrap(), Duration::from_secs(1));
    assert_eq!(operations().await, ["relay_requests"]);
    assert_eq!(poll().await.unwrap(), Duration::from_secs(15));
    assert_eq!(
        operations().await,
        ["auth_relay_recovery", "relay_recovery", "relay_requests"]
    );
    assert_eq!(poll().await.unwrap(), Duration::from_secs(15));
    assert!(operations().await.is_empty());
    let remaining: i64 = sqlx::query_scalar("SELECT count(*) FROM economy.relay_requests")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(remaining, 1);
    ctx.cancel.cancel();
    assert!(poll().await.is_err());
    assert!(operations().await.is_empty());
    assert!(jobs.shutdown(Duration::from_secs(2)).await.is_empty());
}

#[tokio::test]
async fn a_blocked_sweep_table_cannot_hold_up_earlier_claims() {
    // The lock holder leaves only one checkout available for the worker.
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    unnamed_checkpoint(&pool, 25, 0).await;
    let mut blocker = pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE economy.relay_requests IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *blocker)
        .await
        .unwrap();
    let jobs = Jobs::new();
    let ctx = recovery_context(&jobs).await;
    let service = state(pool.clone(), Settings::for_tests());
    let catch_up = AtomicBool::new(false);
    let (poll, ()) = tokio::join!(recover_approvals(&service, &ctx, &catch_up), async {
        tokio::time::timeout(Duration::from_secs(5), async {
            while !sqlx::query_scalar::<_, bool>(
                "SELECT next_attempt='infinity'::timestamp FROM economy.relay_recovery",
            )
            .fetch_one(&mut *blocker)
            .await
            .unwrap()
            {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("fallback must park expired rows before the sweep can run");
        blocker.rollback().await.unwrap();
    });
    assert_eq!(poll.unwrap(), Duration::from_secs(15));
    assert!(jobs.shutdown(Duration::from_secs(2)).await.is_empty());
}

#[tokio::test]
async fn a_failed_queue_poll_still_recovers_before_reporting_the_broken_sweep() {
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    unnamed_checkpoint(&pool, 0, 0).await;
    sqlx::query("ALTER TABLE economy.relay_requests RENAME COLUMN expires_at TO missing")
        .execute(&pool)
        .await
        .unwrap();
    let jobs = Jobs::new();
    let ctx = recovery_context(&jobs).await;
    let service = state(pool.clone(), Settings::for_tests());
    assert!(
        recover_approvals(&service, &ctx, &AtomicBool::new(false))
            .await
            .is_err()
    );
    assert_eq!(
        confirmed_hash(&pool, "buyer").await,
        Some(format!("0x{}", "a".repeat(64)))
    );
    assert!(jobs.shutdown(Duration::from_secs(2)).await.is_empty());
}

async fn untouched_due_row(pool: &PgPool, id: &str) {
    let untouched: bool = sqlx::query_scalar(
        "SELECT attempts=0 AND next_attempt <= timezone('UTC',now())
         FROM explore_api.auth_relay_recovery WHERE request_id=$1",
    )
    .bind(id)
    .fetch_one(pool)
    .await
    .unwrap();
    assert!(untouched, "an incapable worker delayed the recovery");
}

async fn approval(pool: &PgPool) -> (String, String, String) {
    seed_collection(pool, COLLECTION).await;
    let key = PrivateKeySigner::random();
    let user = format!("{:#x}", key.address());
    let id = seed_auth_request(
        pool,
        &user,
        COLLECTION,
        FS,
        "pending",
        chrono::TimeDelta::minutes(5),
    )
    .await;
    (user, id, signed_split_calldata(&key, FS))
}

#[tokio::test]
async fn incompatible_rows_do_not_fill_the_page_before_an_accepted_hash() {
    use crate::shared::auth_relays::recovery::{ClaimRef, Evidence, LIMIT, take_due};
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let mut ids = vec![];
    for _ in 0..=LIMIT {
        let id = seed_auth_request(
            &pool,
            VICTIM,
            COLLECTION,
            FS,
            "pending",
            chrono::TimeDelta::minutes(5),
        )
        .await;
        sqlx::query("INSERT INTO explore_api.auth_request_relays (request_id,call_hash,reviewed_call,verified_as,token,state,claimed_at,in_flight_until)
          VALUES ($1,'call','review','verified','session','in_flight',timezone('UTC',now()),timezone('UTC',now())+interval '5 minutes')")
            .bind(&id).execute(&pool).await.unwrap();
        let claim = ClaimRef {
            pool: &pool,
            request_id: &id,
            token: "session",
        };
        if ids.len() == LIMIT {
            claim
                .save(Evidence::Accepted(&format!("0x{:064x}", 1)))
                .await
                .unwrap();
        } else {
            claim
                .save(Evidence::Oz {
                    provider: &[2; 32],
                    id: "external",
                })
                .await
                .unwrap();
        }
        ids.push(id);
    }
    sqlx::query(
        "UPDATE explore_api.auth_relay_recovery SET next_attempt=timezone('UTC',now()) -
        CASE WHEN accepted_hash IS NULL THEN interval '2 minutes' ELSE interval '1 minute' END",
    )
    .execute(&pool)
    .await
    .unwrap();
    let page = take_due(&pool, Default::default()).await.unwrap();
    assert_eq!(page.len(), 1);
    assert_eq!(page[0].request_id, ids.pop().unwrap());
    for id in ids {
        untouched_due_row(&pool, &id).await;
    }
}

#[tokio::test]
async fn unnamed_relay_survives_loss_after_broadcast_without_resending() {
    let Some(pool) = crate::db::scratch::isolated_pool(6).await else {
        return;
    };
    let (user, _, call) = approval(&pool).await;
    let gate = Arc::new(BroadcastGate::default());
    let (chain, raws) = spawn_fake_chain_with_gate(Default::default(), Some(gate.clone())).await;
    let signer = PrivateKeySigner::random();
    let app = router(state(
        pool.clone(),
        Settings {
            polygon_rpc_url: Some(chain.clone()),
            meta_tx_broadcast_enabled: true,
            relayer_private_key: Some(hex::encode(signer.to_bytes())),
            ..Settings::for_tests()
        },
    ));
    let post = tokio::spawn({
        let user = user.clone();
        async move { post_transaction(&app, &user, COLLECTION, &call).await }
    });
    // The fake RPC holds the answer. No response carrying a hash has arrived.
    tokio::time::timeout(Duration::from_secs(8), gate.sent.notified())
        .await
        .unwrap();
    let hash = format!(
        "{:#x}",
        alloy_primitives::keccak256(&raws.lock().unwrap()[0])
    );
    let saved: String = sqlx::query_scalar(
        "SELECT signed_hash FROM economy.relay_recovery WHERE accepted_hash IS NULL",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(saved, hash);
    post.abort();
    assert!(post.await.unwrap_err().is_cancelled());
    gate.release.notify_one();

    let replacement = state(
        pool.clone(),
        Settings {
            polygon_rpc_url: Some(chain),
            ..Settings::for_tests()
        },
    );
    for lookup in [
        Value::Null,
        json!({"hash":hash,"from":VICTIM,"nonce":"0x5"}),
    ] {
        *gate.lookup.lock().unwrap() = lookup;
        due_unnamed(&pool).await;
        recover(&replacement).await;
        assert!(confirmed_hash(&pool, &user).await.is_none());
    }
    *gate.lookup.lock().unwrap() =
        json!({"hash":hash,"from":format!("{:#x}",signer.address()),"nonce":"0x5"});
    // A second claim can supersede the first while the RPC reply is in flight.
    // Also simulate a change to the lookup key without changing the attempt.
    // Neither stale read may consume the reservation.
    for invalidate in [
        "UPDATE economy.relay_recovery SET attempts=attempts+1",
        "UPDATE economy.relay_recovery SET signed_hash='0x' || repeat('a',64)",
    ] {
        due_unnamed(&pool).await;
        gate.pause_lookup.store(true, Ordering::SeqCst);
        tokio::join!(recover(&replacement), async {
            tokio::time::timeout(Duration::from_secs(8), gate.lookup_read.notified())
                .await
                .unwrap();
            let changed = sqlx::query(invalidate).execute(&pool).await.unwrap();
            assert_eq!(changed.rows_affected(), 1);
            gate.release_lookup.notify_one();
        });
        assert!(confirmed_hash(&pool, &user).await.is_none());
    }
    // Restore the correct lookup key for a fresh direct provider read.
    sqlx::query("UPDATE economy.relay_recovery SET signed_hash=$1")
        .bind(&hash)
        .execute(&pool)
        .await
        .unwrap();
    due_unnamed(&pool).await;
    recover(&replacement).await;
    assert_eq!(confirmed_hash(&pool, &user).await.as_ref(), Some(&hash));
    assert_eq!(row_count(&pool, &user).await, 1);
    assert_eq!(raws.lock().unwrap().len(), 1);
    let remaining: i64 = sqlx::query_scalar("SELECT count(*) FROM economy.relay_recovery")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(remaining, 0);
}

#[tokio::test]
async fn replacement_requires_positive_evidence_for_a_direct_send() {
    let Some(pool) = crate::db::scratch::isolated_pool(6).await else {
        return;
    };
    let (user, id, call) = approval(&pool).await;
    let gate = Arc::new(BroadcastGate::default());
    let (chain, raws) = spawn_fake_chain_with_gate(Default::default(), Some(gate.clone())).await;
    let signer = PrivateKeySigner::random();
    let app = router(state(
        pool.clone(),
        Settings {
            polygon_rpc_url: Some(chain.clone()),
            meta_tx_broadcast_enabled: true,
            relayer_private_key: Some(hex::encode(signer.to_bytes())),
            ..Settings::for_tests()
        },
    ));
    let post = tokio::spawn({
        let (user, id, call) = (user.clone(), id.clone(), call.clone());
        async move { post_for_request(&app, &user, COLLECTION, &call, &id).await }
    });
    // The fake RPC holds the answer. No response carrying a hash has arrived.
    tokio::time::timeout(Duration::from_secs(8), gate.sent.notified())
        .await
        .unwrap();
    let hash = format!(
        "{:#x}",
        alloy_primitives::keccak256(&raws.lock().unwrap()[0])
    );
    let saved: String = sqlx::query_scalar("SELECT signed_hash FROM explore_api.auth_relay_recovery WHERE request_id = $1 AND accepted_hash IS NULL")
        .bind(&id).fetch_one(&pool).await.unwrap();
    assert_eq!(saved, hash);
    post.abort();
    assert!(post.await.unwrap_err().is_cancelled());
    gate.release.notify_one();

    due(&pool).await;
    recover(&state(pool.clone(), Settings::for_tests())).await;
    untouched_due_row(&pool, &id).await;
    recover(&state(
        pool.clone(),
        Settings {
            polygon_rpc_url: Some(chain.clone()),
            collections_chain_id: 80_002,
            ..Settings::for_tests()
        },
    ))
    .await;
    untouched_due_row(&pool, &id).await;

    // The correct worker can claim the original page without waiting a minute.
    // The replacement needs read access only. Missing or mismatched RPC
    // evidence can never turn a signed candidate into an app result.
    let replacement = state(
        pool.clone(),
        Settings {
            polygon_rpc_url: Some(chain),
            ..Settings::for_tests()
        },
    );
    let app = router(replacement.clone());
    for reply in [
        Value::Null,
        json!({"hash":hash, "from":VICTIM, "nonce":"0x5"}),
    ] {
        *gate.lookup.lock().unwrap() = reply;
        recover(&replacement).await;
        due(&pool).await;
        assert!(confirmed_hash(&pool, &user).await.is_none());
        assert_eq!(
            post_for_request(&app, &user, COLLECTION, &call, &id)
                .await
                .0,
            409
        );
    }
    *gate.lookup.lock().unwrap() =
        json!({"hash":hash, "from":format!("{:#x}", signer.address()), "nonce":"0x5"});
    due(&pool).await;
    tokio::join!(recover(&replacement), recover(&replacement));
    assert_eq!(confirmed_hash(&pool, &user).await.as_ref(), Some(&hash));
    let (status, body) = post_for_request(&app, &user, COLLECTION, &call, &id).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["deduplicated"], true);
    assert_eq!(body["txHash"], hash);
    assert_eq!(raws.lock().unwrap().len(), 1);
    assert_eq!(row_count(&pool, &user).await, 1);
    let result: String = sqlx::query_scalar(
        "SELECT outcome->>'result' FROM explore_api.auth_requests WHERE request_id = $1",
    )
    .bind(&id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(result, hash);
    assert!(
        crate::shared::auth_relays::recovery::take_due(&pool, Default::default())
            .await
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn replacement_finishes_a_forwarded_result_after_the_post_disappears() {
    forwarded_recovery(true).await;
}

#[tokio::test]
async fn unnamed_forwarded_result_survives_a_lost_caller() {
    forwarded_recovery(false).await;
}

async fn forwarded_recovery(named: bool) {
    let Some(pool) = crate::db::scratch::isolated_pool(6).await else {
        return;
    };
    let (user, id, call) = approval(&pool).await;
    let (upstream, forwards) = spawn_counting_upstream(
        r#"{"ok":true,"txHash":"0x00000000000000000000000000000000000000000000000000000000000000ab"}"#,
    ).await;
    let (chain, _) = spawn_fake_chain().await;
    let app = router(state(
        pool.clone(),
        Settings {
            transactions_upstream_url: Some(upstream),
            polygon_rpc_url: Some(chain),
            ..Settings::for_tests()
        },
    ));
    let mut blocker = pool.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(87654)")
        .execute(&mut *blocker)
        .await
        .unwrap();
    sqlx::raw_sql("CREATE FUNCTION economy.pause_quota() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            PERFORM pg_advisory_xact_lock(87654);
            RAISE EXCEPTION 'injected quota settlement failure';
        END $$;
        CREATE TRIGGER pause_quota BEFORE UPDATE OF tx_hash ON economy.transactions FOR EACH ROW EXECUTE FUNCTION economy.pause_quota()")
        .execute(&pool).await.unwrap();
    let first = tokio::spawn({
        let (id, user) = (id.clone(), user.clone());
        async move {
            if !named {
                return send(
                    &app,
                    "POST",
                    "/v1/transactions",
                    Some(tx_body(&user, COLLECTION, &call)),
                    &[],
                )
                .await;
            }
            send(
                &app,
                "POST",
                "/v1/transactions",
                Some(tx_body(&user, COLLECTION, &call)),
                &[
                    ("authorization", "Bearer loki-local-secret"),
                    (crate::shared::auth_relays::HEADER, &id),
                ],
            )
            .await
        }
    });
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            // Wait until the server is running the settlement UPDATE.
            // Observing the checkpoint alone can race with statement dispatch.
            let waiting: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT FROM pg_locks
                 WHERE locktype='advisory' AND NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid)))",
            )
            .fetch_one(&mut *blocker)
            .await
            .unwrap();
            if waiting {
                break;
            }
            assert!(!first.is_finished());
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    first.abort();
    assert!(first.await.unwrap_err().is_cancelled());
    blocker.rollback().await.unwrap();
    // Dropping the trigger waits for the aborted caller's SQL statement to
    // finish. Its exception prevents an orphaned autocommit from succeeding.
    sqlx::query("DROP TRIGGER pause_quota ON economy.transactions")
        .execute(&pool)
        .await
        .unwrap();
    assert!(confirmed_hash(&pool, &user).await.is_none());
    if named {
        let pending: String = sqlx::query_scalar(
            "SELECT accepted_hash FROM explore_api.auth_relay_recovery WHERE request_id=$1",
        )
        .bind(&id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(pending, format!("0x{:064x}", 0xab));
        due(&pool).await;
    } else {
        let pending: String =
            sqlx::query_scalar("SELECT accepted_hash FROM economy.relay_recovery")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(pending, format!("0x{:064x}", 0xab));
        due_unnamed(&pool).await;
    }
    recover(&state(pool.clone(), Settings::for_tests())).await;
    assert_eq!(
        confirmed_hash(&pool, &user).await,
        Some(format!("0x{:064x}", 0xab))
    );
    assert_eq!(forwards.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn unnamed_direct_submission_requires_a_durable_checkpoint() {
    let Some(pool) = crate::db::scratch::isolated_pool(6).await else {
        return;
    };
    let (user, _, call) = approval(&pool).await;
    let (chain, raws) = spawn_fake_chain().await;
    let app = router(state(
        pool.clone(),
        Settings {
            polygon_rpc_url: Some(chain),
            meta_tx_broadcast_enabled: true,
            relayer_private_key: Some(hex::encode(PrivateKeySigner::random().to_bytes())),
            ..Settings::for_tests()
        },
    ));
    sqlx::raw_sql(
        "CREATE FUNCTION explore_api.reject_checkpoint() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'checkpoint unavailable'; END $$;
        CREATE TRIGGER reject_checkpoint BEFORE INSERT ON economy.relay_recovery
            FOR EACH ROW EXECUTE FUNCTION explore_api.reject_checkpoint()",
    )
    .execute(&pool)
    .await
    .unwrap();
    let (status, body) = post_transaction(&app, &user, COLLECTION, &call).await;
    assert_ne!(status, 200, "{body}");
    assert_eq!(body["not_sent"], true, "{body}");
    assert!(raws.lock().unwrap().is_empty());
    assert_eq!(row_count(&pool, &user).await, 0);
}

#[tokio::test]
async fn direct_submission_requires_a_durable_checkpoint() {
    let Some(pool) = crate::db::scratch::isolated_pool(6).await else {
        return;
    };
    let (user, id, call) = approval(&pool).await;
    let (chain, raws) = spawn_fake_chain().await;
    let app = router(state(
        pool.clone(),
        Settings {
            polygon_rpc_url: Some(chain),
            meta_tx_broadcast_enabled: true,
            relayer_private_key: Some(hex::encode(PrivateKeySigner::random().to_bytes())),
            ..Settings::for_tests()
        },
    ));
    sqlx::raw_sql(
        "CREATE FUNCTION explore_api.reject_checkpoint() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'checkpoint unavailable'; END $$;
        CREATE TRIGGER reject_checkpoint BEFORE INSERT ON explore_api.auth_relay_recovery
            FOR EACH ROW EXECUTE FUNCTION explore_api.reject_checkpoint()",
    )
    .execute(&pool)
    .await
    .unwrap();
    let (status, body) = post_for_request(&app, &user, COLLECTION, &call, &id).await;
    assert_ne!(status, 200, "{body}");
    assert_eq!(body["not_sent"], true, "{body}");
    assert!(raws.lock().unwrap().is_empty());
    assert!(relay_claim_row(&pool, &id).await.is_none());
    assert_eq!(row_count(&pool, &user).await, 0);
}

#[tokio::test]
async fn hosted_lookup_uses_the_original_provider_and_submission_id_only() {
    hosted_provider_recovery(true).await;
}

#[tokio::test]
async fn unnamed_hosted_lookup_requires_the_original_provider_and_submission_id() {
    hosted_provider_recovery(false).await;
}

async fn hosted_provider_recovery(named: bool) {
    use std::sync::atomic::AtomicUsize;
    let Some(pool) = crate::db::scratch::isolated_pool(6).await else {
        return;
    };
    let (user, id, call) = approval(&pool).await;
    let gate = Arc::new(BroadcastGate::default());
    let pending = gate.clone();
    let sends = Arc::new(AtomicUsize::new(0));
    let count = sends.clone();
    let rpc = empty_relayer_list(axum::Router::new())
        .route(
            "/api/v1/relayers/{relayer_id}/transactions",
            post(move || {
                count.fetch_add(1, Ordering::SeqCst);
                async {
                    Json(json!({"success":true,"data":{"id":"original-1","status":"pending"}}))
                }
            }),
        )
        .route(
            "/api/v1/relayers/{relayer_id}/transactions/original-1",
            axum::routing::get(move || {
                let pending = pending.clone();
                async move {
                    let reply = pending.lookup.lock().unwrap().clone();
                    if reply.is_null() {
                        pending.sent.notify_one();
                        pending.release.notified().await;
                    }
                    Json(reply)
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, rpc).await.unwrap() });
    let (chain, _) = spawn_fake_chain().await;
    let settings = Settings {
        polygon_rpc_url: Some(chain),
        oz_relayer_url: Some(url),
        oz_relayer_id: Some("test-relayer".into()),
        oz_relayer_api_key: Some("test-only".into()),
        oz_sleep_between_checks: Duration::from_secs(5),
        ..Settings::for_tests()
    };
    let app = router(state(pool.clone(), settings.clone()));
    let first = tokio::spawn({
        let user = user.clone();
        let id = id.clone();
        async move {
            if named {
                post_for_request(&app, &user, COLLECTION, &call, &id).await
            } else {
                post_transaction(&app, &user, COLLECTION, &call).await
            }
        }
    });
    tokio::time::timeout(Duration::from_secs(8), gate.sent.notified())
        .await
        .unwrap();
    first.abort();
    assert!(first.await.unwrap_err().is_cancelled());
    gate.release.notify_one();

    let mark_due = async || {
        if named {
            due(&pool).await;
        } else {
            due_unnamed(&pool).await;
        }
    };
    let check_untouched = async || {
        if named {
            untouched_due_row(&pool, &id).await;
        } else {
            let pending: bool = sqlx::query_scalar(
                "SELECT attempts=0 AND next_attempt <= timezone('UTC',now())
                 FROM economy.relay_recovery WHERE oz_id='original-1'",
            )
            .fetch_one(&pool)
            .await
            .unwrap();
            assert!(
                pending,
                "the unmatched worker must leave the unnamed lookup due"
            );
        }
    };
    let hash = format!("0x{:064x}", 0xbeef);
    let reply =
        |id: &str| json!({"success":true,"data":{"id":id,"hash":hash,"status":"submitted"}});
    *gate.lookup.lock().unwrap() = reply("original-1");
    mark_due().await;
    recover(&state(
        pool.clone(),
        Settings {
            oz_relayer_id: Some("another".into()),
            ..settings.clone()
        },
    ))
    .await;
    assert!(confirmed_hash(&pool, &user).await.is_none());
    check_untouched().await;
    recover(&state(pool.clone(), Settings::for_tests())).await;
    check_untouched().await;
    let replacement = state(pool.clone(), settings);
    *gate.lookup.lock().unwrap() = reply("unrelated");
    recover(&replacement).await;
    assert!(confirmed_hash(&pool, &user).await.is_none());
    *gate.lookup.lock().unwrap() = reply("original-1");
    mark_due().await;
    recover(&replacement).await;
    assert_eq!(confirmed_hash(&pool, &user).await, Some(hash));
    assert_eq!(sends.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn a_cancelled_hosted_id_cannot_be_recovered_as_a_replacement() {
    hosted_timeout(false).await;
}

#[tokio::test]
async fn a_failed_checkpoint_revocation_prevents_provider_cancellation() {
    hosted_timeout(true).await;
}

async fn hosted_timeout(fail_retirement: bool) {
    use std::sync::atomic::AtomicBool;
    let Some(pool) = crate::db::scratch::isolated_pool(6).await else {
        return;
    };
    let (user, id, call) = approval(&pool).await;
    if fail_retirement {
        // Sequence advancement survives rollback and proves the DELETE ran.
        sqlx::raw_sql(
            "CREATE SEQUENCE explore_api.retirement_attempt;
             CREATE FUNCTION explore_api.fail_retirement() RETURNS trigger LANGUAGE plpgsql AS $$
             BEGIN
                 PERFORM nextval('explore_api.retirement_attempt');
                 RAISE EXCEPTION 'checkpoint unavailable';
             END $$;
             CREATE TRIGGER fail_retirement BEFORE DELETE ON explore_api.auth_relay_recovery
             FOR EACH ROW EXECUTE FUNCTION explore_api.fail_retirement();",
        )
        .execute(&pool)
        .await
        .unwrap();
    }
    let cancelled = Arc::new(AtomicBool::new(false));
    let read = cancelled.clone();
    let delete = cancelled.clone();
    let check = pool.clone();
    let rpc = empty_relayer_list(axum::Router::new())
        .route("/api/v1/relayers/{relayer_id}/transactions", post(|| async {
            Json(json!({"success":true,"data":{"id":"pending-1","status":"pending"}}))
        }))
        .route("/api/v1/relayers/{relayer_id}/transactions/pending-1", axum::routing::get(move || {
            let replaced = read.load(Ordering::SeqCst);
            async move {
                let status = if replaced {"confirmed"} else {"pending"};
                Json(json!({"success":true,"data":{"id":"pending-1","status":status,"hash":format!("0x{:064x}", 0xbeef)}}))
            }
        }).delete(move || {
            let check=check.clone();
            let delete=delete.clone();
            async move {
                let pending: bool=sqlx::query_scalar("SELECT EXISTS(SELECT FROM explore_api.auth_relay_recovery)").fetch_one(&check).await.unwrap();
                delete.store(true,Ordering::SeqCst);
                assert!(!pending);
                axum::http::StatusCode::OK
            }
        }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, rpc).await.unwrap() });
    let (chain, _) = spawn_fake_chain().await;
    let service = state(
        pool.clone(),
        Settings {
            polygon_rpc_url: Some(chain),
            oz_relayer_url: Some(url),
            oz_relayer_id: Some("test-relayer".into()),
            oz_relayer_api_key: Some("test-only".into()),
            oz_sleep_between_checks: Duration::from_millis(100),
            oz_max_status_checks: 1,
            ..Settings::for_tests()
        },
    );
    let app = router(service.clone());
    assert_ne!(
        post_for_request(&app, &user, COLLECTION, &call, &id)
            .await
            .0,
        200
    );
    if fail_retirement {
        let (attempted, retained): (bool, bool) = sqlx::query_as(
            "SELECT is_called, EXISTS (SELECT 1 FROM explore_api.auth_relay_recovery
             WHERE request_id=$1 AND oz_id='pending-1') FROM explore_api.retirement_attempt",
        )
        .bind(&id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(attempted && retained);
        assert!(!cancelled.load(Ordering::SeqCst));
        assert!(confirmed_hash(&pool, &user).await.is_none());
        return;
    }
    assert!(cancelled.load(Ordering::SeqCst));
    due(&pool).await;
    recover(&service).await;
    assert!(confirmed_hash(&pool, &user).await.is_none());
    assert_eq!(relay_claim_row(&pool, &id).await.unwrap().0, "unknown");
}

#[tokio::test]
async fn only_matching_evidence_can_replace_a_checkpoint_and_retention_bounds_retries() {
    use crate::shared::auth_relays::recovery::{ClaimRef, Evidence, take_due};
    let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
        return;
    };
    let (_, id, _) = approval(&pool).await;
    sqlx::query("INSERT INTO explore_api.auth_request_relays (request_id,call_hash,reviewed_call,verified_as,token,state,claimed_at,in_flight_until) VALUES ($1,'call','review','verified','session','in_flight',timezone('UTC',now()),timezone('UTC',now())+interval '5 minutes')")
        .bind(&id).execute(&pool).await.unwrap();
    let claim = ClaimRef {
        pool: &pool,
        request_id: &id,
        token: "session",
    };
    let hash = format!("0x{:064x}", 1);
    claim
        .save(Evidence::Direct {
            hash: &hash,
            signer: &format!("0x{:040x}", 2),
            chain_id: 137,
            nonce: 1,
        })
        .await
        .unwrap();
    assert!(
        claim
            .save(Evidence::Accepted(&format!("0x{:064x}", 3)))
            .await
            .is_err()
    );
    claim.save(Evidence::Accepted(&hash)).await.unwrap();
    due(&pool).await;
    let page = take_due(&pool, Default::default()).await.unwrap();
    assert_eq!(page[0].accepted_hash.as_ref(), Some(&hash));
    assert!(page[0].signed_hash.is_none());
    // Missing quota evidence retires the lookup without fabricating success.
    due(&pool).await;
    recover(&state(pool.clone(), Settings::for_tests())).await;
    due(&pool).await;
    assert!(
        take_due(&pool, Default::default())
            .await
            .unwrap()
            .is_empty()
    );
    assert_ne!(relay_claim_row(&pool, &id).await.unwrap().0, "sent");
    claim
        .save(Evidence::Oz {
            provider: &[1; 32],
            id: "provider-id",
        })
        .await
        .unwrap();
    due(&pool).await;
    assert!(
        take_due(&pool, Default::default())
            .await
            .unwrap()
            .is_empty()
    );
    let pending = take_due(
        &pool,
        crate::shared::auth_relays::recovery::Providers {
            hosted: Some([1; 32]),
            direct_chain: None,
        },
    )
    .await
    .unwrap()
    .pop()
    .unwrap();
    claim.save(Evidence::Accepted(&hash)).await.unwrap();
    let mut locked = crate::shared::auth_relays::begin_settlement(&pool, &id, "session")
        .await
        .unwrap();
    assert!(!pending.current(&mut locked).await.unwrap());
    drop(locked);
    sqlx::query("UPDATE explore_api.auth_requests SET expiration=timezone('UTC',now())-interval '2 hours' WHERE request_id=$1").bind(&id).execute(&pool).await.unwrap();
    sqlx::query("UPDATE explore_api.auth_request_relays SET in_flight_until=timezone('UTC',now())-interval '2 hours' WHERE request_id=$1").bind(&id).execute(&pool).await.unwrap();
    due(&pool).await;
    assert!(
        take_due(&pool, Default::default())
            .await
            .unwrap()
            .is_empty()
    );
}
