//! The conversion queue's reconcile, state changes and verification. The database tests run
//! on a database of their own (`db::scratch::isolated_pool`, skipped without
//! `CATALYST_TEST_DATABASE_URL`): the reconcile reads whole tables.

use sqlx::PgPool;

use super::*;

fn id(prefix: &str) -> String {
    format!("{prefix}{}", uuid::Uuid::new_v4().simple())
}

/// A deployment row of `entity_type`; `deleter` is the row that overwrote it.
async fn deployment(
    pool: &PgPool,
    entity_type: &str,
    entity_id: &str,
    deleter: Option<i32>,
) -> i32 {
    sqlx::query_scalar(
        "INSERT INTO content.deployments (deployer_address, version, entity_type, entity_id, \
         entity_timestamp, entity_pointers, local_timestamp, auth_chain, deleter_deployment) \
         VALUES ('0xabc', 'v3', $1, $2, timezone('UTC', now()), ARRAY[$2], \
                 timezone('UTC', now()), '[]'::json, $3) RETURNING id",
    )
    .bind(entity_type)
    .bind(entity_id)
    .bind(deleter)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// This node's provenance row for a deployment; `tombstoned` marks an unpublish.
async fn local(pool: &PgPool, entity_id: &str, tombstoned: bool) {
    sqlx::query(
        "INSERT INTO content.local_entities (entity_id, signer, tombstoned_at) \
         VALUES ($1, '0xabc', CASE WHEN $2 THEN timezone('UTC', now()) END)",
    )
    .bind(entity_id)
    .bind(tombstoned)
    .execute(pool)
    .await
    .unwrap();
}

async fn world_scene(pool: &PgPool, world: &str, entity_id: &str, mirror_source: Option<&str>) {
    sqlx::query(
        "INSERT INTO worlds.worlds (name, mirror_source) VALUES ($1, $2) ON CONFLICT DO NOTHING",
    )
    .bind(world)
    .bind(mirror_source)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO worlds.world_scenes (world_name, entity_id, deployment_auth_chain, entity, \
         deployer, parcels, size, mirror_source) \
         VALUES ($1, $2, '[]', '{}', 'owner', ARRAY['0,0'], 1, $3)",
    )
    .bind(world)
    .bind(entity_id)
    .bind(mirror_source)
    .execute(pool)
    .await
    .unwrap();
}

async fn queued(pool: &PgPool) -> Vec<(String, String, String)> {
    sqlx::query_as("SELECT entity_id, kind, status FROM ops.abgen_conversion ORDER BY entity_id")
        .fetch_all(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn the_reconcile_queues_only_active_local_entities_once() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let scene = id("bafyscene");
    deployment(&pool, "scene", &scene, None).await;
    local(&pool, &scene, false).await;
    // A wearable and an emote this node accepted are queued as a scene is.
    let wearable = id("bafywearable");
    deployment(&pool, "wearable", &wearable, None).await;
    local(&pool, &wearable, false).await;
    let emote = id("bafyemote");
    deployment(&pool, "emote", &emote, None).await;
    local(&pool, &emote, false).await;

    // Never queued: synced from a peer (no provenance row; a scene, a wearable
    // and an emote), a profile with a provenance row (a type the hand-off does
    // not convert, whatever records provenance), a local scene and a local
    // wearable a newer deployment overwrote, and a scene that was unpublished.
    deployment(&pool, "scene", &id("bafysynced"), None).await;
    deployment(&pool, "wearable", &id("bafysyncedwearable"), None).await;
    deployment(&pool, "emote", &id("bafysyncedemote"), None).await;
    let newer_wearable = deployment(&pool, "wearable", &id("bafynewerwearable"), None).await;
    let overwritten_wearable = id("bafyoverwrittenwearable");
    deployment(
        &pool,
        "wearable",
        &overwritten_wearable,
        Some(newer_wearable),
    )
    .await;
    local(&pool, &overwritten_wearable, false).await;
    let profile = id("bafyprofile");
    deployment(&pool, "profile", &profile, None).await;
    local(&pool, &profile, false).await;
    let newer = deployment(&pool, "scene", &id("bafynewer"), None).await;
    let overwritten = id("bafyoverwritten");
    deployment(&pool, "scene", &overwritten, Some(newer)).await;
    local(&pool, &overwritten, false).await;
    let unpublished = id("bafyunpublished");
    deployment(&pool, "scene", &unpublished, None).await;
    local(&pool, &unpublished, true).await;

    let world = id("local-") + ".dcl.eth";
    let world_entity = id("bafyworld");
    world_scene(&pool, &world, &world_entity, None).await;
    let mirrored_world = id("mirror-") + ".dcl.eth";
    world_scene(
        &pool,
        &mirrored_world,
        &id("bafymirrored"),
        Some("https://up.example"),
    )
    .await;

    let first = reconcile(&pool, 100).await.unwrap();
    assert_eq!(
        first,
        Reconciled {
            content: 3,
            worlds: 1
        }
    );
    let mut expected = vec![
        (scene, "content".to_string(), "queued".to_string()),
        (wearable, "content".to_string(), "queued".to_string()),
        (emote, "content".to_string(), "queued".to_string()),
        (world_entity, "world".to_string(), "queued".to_string()),
    ];
    expected.sort();
    assert_eq!(queued(&pool).await, expected);

    // A second pass inserts nothing, and an entity already sent or failed is
    // not queued again.
    assert_eq!(reconcile(&pool, 100).await.unwrap(), Reconciled::default());
    sqlx::query("UPDATE ops.abgen_conversion SET status = 'sent' WHERE kind = 'content'")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(reconcile(&pool, 100).await.unwrap(), Reconciled::default());
}

#[tokio::test]
async fn a_pass_queues_at_most_its_bound() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    for _ in 0..3 {
        let scene = id("bafybound");
        deployment(&pool, "scene", &scene, None).await;
        local(&pool, &scene, false).await;
    }
    assert_eq!(
        reconcile(&pool, 2).await.unwrap(),
        Reconciled {
            content: 2,
            worlds: 0
        }
    );
    assert_eq!(
        reconcile(&pool, 2).await.unwrap(),
        Reconciled {
            content: 1,
            worlds: 0
        }
    );
    assert_eq!(reconcile(&pool, 2).await.unwrap(), Reconciled::default());
}

fn worker(pool: &PgPool, origin: &str) -> Worker {
    worker_holding(pool, origin, "", Denylist::default())
}

/// A worker whose name deny list blocks `blocked_names` (comma-separated full
/// world names, as `BLOCKED_WORLD_NAMES`) and whose content denylist is `denylist`.
fn worker_holding(pool: &PgPool, origin: &str, blocked_names: &str, denylist: Denylist) -> Worker {
    let function =
        lambda::FunctionArn::parse("arn:aws:lambda:us-east-1:000000000000:function:example")
            .unwrap();
    let credentials = lambda::CredentialSource::Static(lambda::Credentials::new(
        "AKIDEXAMPLE".into(),
        "secret-example".into(),
        None,
    ));
    Worker {
        pool: pool.clone(),
        invoker: lambda::Invoker::new(function, credentials, origin.to_string()).unwrap(),
        cdn: cdn::Cdn::with_client(crate::http::Outbound::for_tests(), "http://127.0.0.1:1"),
        content_url: "https://node.example.org/content".into(),
        worlds_url: "https://node.example.org/worlds-content-server".into(),
        names: Arc::new(NameDenyList::new(blocked_names)),
        denylist: Arc::new(denylist),
        wake: Notify::new(),
        send_gap: Duration::ZERO,
        verify_gap: Duration::ZERO,
        pause: Mutex::new(Pause::default()),
    }
}

async fn row(pool: &PgPool, entity_id: &str) -> (String, i32, Option<String>) {
    sqlx::query_as(
        "SELECT status, attempts, last_error FROM ops.abgen_conversion WHERE entity_id = $1",
    )
    .bind(entity_id)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn queue(pool: &PgPool, entity_id: &str, kind: &str) {
    sqlx::query("INSERT INTO ops.abgen_conversion (entity_id, kind) VALUES ($1, $2)")
        .bind(entity_id)
        .bind(kind)
        .execute(pool)
        .await
        .unwrap();
}

/// A queued `content` row whose entity is an active local scene, as a send needs.
async fn queue_active(pool: &PgPool, entity_id: &str) {
    deployment(pool, "scene", entity_id, None).await;
    local(pool, entity_id, false).await;
    queue(pool, entity_id, "content").await;
}

#[tokio::test]
async fn a_row_is_claimed_once_retried_with_a_delay_then_ends() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let worker = worker(&pool, "http://127.0.0.1:1");
    let entity = id("bafyqueue");
    queue(&pool, &entity, "content").await;

    let claimed = worker.claim().await.unwrap().unwrap();
    assert_eq!(
        (claimed.entity_id.as_str(), claimed.attempts),
        (entity.as_str(), 1)
    );
    assert_eq!(row(&pool, &entity).await.0, "sending");
    assert!(
        worker.claim().await.unwrap().is_none(),
        "a claimed row is not claimed again within its lease"
    );

    // A refused configuration or a retryable failure gives the claim back due, its attempt
    // uncounted.
    worker.release(&claimed, "status 403").await.unwrap();
    assert_eq!(
        row(&pool, &entity).await,
        ("queued".into(), 0, Some("status 403".into()))
    );
    let claimed = worker.claim().await.unwrap().unwrap();
    assert_eq!(claimed.attempts, 1);

    // The attempts spent, any outcome that is finished ends the row.
    let last = Claimed {
        entity_id: entity.clone(),
        kind: "content".into(),
        attempts: MAX_ATTEMPTS,
        sends: 0,
    };
    sqlx::query(
        "UPDATE ops.abgen_conversion SET status = 'sending', attempts = $2 WHERE entity_id = $1",
    )
    .bind(&entity)
    .bind(MAX_ATTEMPTS)
    .execute(&pool)
    .await
    .unwrap();
    let state = worker
        .finish(&last, &Outcome::Failed("status 302".into()))
        .await
        .unwrap();
    assert_eq!(state, Some("failed"));
    assert_eq!(row(&pool, &entity).await.0, "failed");

    // 202 is sent.
    let sent = id("bafysent");
    queue(&pool, &sent, "world").await;
    let claimed = worker.claim().await.unwrap().unwrap();
    assert_eq!(claimed.kind, "world");
    assert_eq!(
        worker.finish(&claimed, &Outcome::Sent).await.unwrap(),
        Some("sent")
    );
    assert_eq!(row(&pool, &sent).await, ("sent".into(), 1, None));
}

#[tokio::test]
async fn an_expired_claim_is_claimed_again_and_a_stale_finish_writes_nothing() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let worker = worker(&pool, "http://127.0.0.1:1");
    let entity = id("bafyexpired");
    queue(&pool, &entity, "content").await;
    let first = worker.claim().await.unwrap().unwrap();
    assert_eq!(first.attempts, 1);

    // The lease ran out: the next claim takes the row and counts again.
    sqlx::query("UPDATE ops.abgen_conversion SET next_attempt_at = timezone('UTC', now()) - interval '1 second'")
        .execute(&pool)
        .await
        .unwrap();
    let second = worker.claim().await.unwrap().unwrap();
    assert_eq!(second.attempts, 2);

    // The first worker's late outcome is fenced out.
    assert_eq!(worker.finish(&first, &Outcome::Sent).await.unwrap(), None);
    assert_eq!(row(&pool, &entity).await, ("sending".into(), 2, None));
    assert_eq!(
        worker.finish(&second, &Outcome::Sent).await.unwrap(),
        Some("sent")
    );
}

#[tokio::test]
async fn a_202_ends_sent_and_resets_the_pause() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fake = lambda::fake::Fake::start(202).await;
    let worker = worker(&pool, &fake.origin);
    worker.pause.lock().delay = PAUSE_BASE;
    let entity = id("bafyok");
    queue_active(&pool, &entity).await;
    worker.send_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(row(&pool, &entity).await, ("sent".into(), 1, None));
    assert_eq!(fake.hits(), 1);
    assert!(worker.pause.lock().delay.is_zero());
}

#[tokio::test]
async fn a_403_leaves_the_row_queued_and_pauses_sending() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fake = lambda::fake::Fake::start(403).await;
    let worker = worker(&pool, &fake.origin);
    let (first, second) = (id("bafyblocked"), id("bafyblocked"));
    queue_active(&pool, &first).await;
    queue_active(&pool, &second).await;
    worker.send_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(fake.hits(), 1, "the pass ends at the first blocked send");
    for entity in [&first, &second] {
        let (status, attempts, error) = row(&pool, entity).await;
        assert_eq!((status.as_str(), attempts), ("queued", 0), "{entity}");
        if let Some(error) = error {
            assert_eq!(error, "status 403: AccessDeniedException");
            assert!(!error.contains(lambda::fake::BODY));
        }
    }
    assert_eq!(worker.pause.lock().delay, PAUSE_BASE);
    assert!(worker.pause.lock().until.is_some());

    // Paused: nothing is sent, and the next pause is twice as long.
    worker.send_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(fake.hits(), 1);
    worker.pause.lock().until = None;
    worker.send_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(fake.hits(), 2);
    assert_eq!(worker.pause.lock().delay, PAUSE_BASE * 2);
}

#[tokio::test]
async fn a_409_pauses_sending_and_fails_no_row() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fake = lambda::fake::Fake::start(409).await;
    let worker = worker(&pool, &fake.origin);
    let rows = [id("bafyconflict"), id("bafyconflict"), id("bafyconflict")];
    for entity in &rows {
        queue_active(&pool, entity).await;
    }
    worker.send_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(fake.hits(), 1, "the pass ends at the first refusal");
    for entity in &rows {
        let (status, attempts, _) = row(&pool, entity).await;
        assert_eq!((status.as_str(), attempts), ("queued", 0), "{entity}");
    }
    assert!(worker.pause.lock().until.is_some());
    worker.send_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(fake.hits(), 1, "paused");
}

#[tokio::test]
async fn a_retryable_answer_pauses_sending_and_counts_no_attempt() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fake = lambda::fake::Fake::start(500).await;
    let worker = worker(&pool, &fake.origin);
    let (first, second) = (id("bafyretry"), id("bafyretry"));
    queue_active(&pool, &first).await;
    queue_active(&pool, &second).await;

    // A 500, a 429 and a 408 each describe the function: the row stays queued with its attempt
    // uncounted, the pass ends, and the pause doubles.
    for (index, status) in [500u16, 429, 408].into_iter().enumerate() {
        fake.answer(status);
        worker.send_due(&CancellationToken::new()).await.unwrap();
        assert_eq!(fake.hits(), index + 1, "a retryable send ends the pass");
        for entity in [&first, &second] {
            let (state, attempts, error) = row(&pool, entity).await;
            assert_eq!((state.as_str(), attempts), ("queued", 0), "{entity}");
            // Only the claimed row gets this answer: the other keeps an earlier one.
            if let Some(error) = error {
                assert!(error.starts_with("status "), "{error}");
            }
        }
        assert_eq!(worker.pause.lock().delay, PAUSE_BASE * (1u32 << index));
        // Paused: nothing is sent until the pause ends.
        worker.send_due(&CancellationToken::new()).await.unwrap();
        assert_eq!(fake.hits(), index + 1, "paused");
        worker.pause.lock().until = None;
    }

    // An accepted send ends the back-off.
    fake.answer(202);
    worker.send_due(&CancellationToken::new()).await.unwrap();
    assert!(worker.pause.lock().delay.is_zero());
    let sent: i64 =
        sqlx::query_scalar("SELECT count(*) FROM ops.abgen_conversion WHERE status = 'sent'")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(sent, 2, "both rows are sent once the function answers");
}

#[tokio::test]
async fn a_lost_answer_counts_its_attempt_and_ends_the_row_at_the_bound_but_a_refusal_counts_none()
{
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    // The connection is made and then closed: the function may have queued the event.
    let hangup = lambda::fake::Fake::hang_up().await;
    let lossy = worker(&pool, &hangup);
    let lost = id("bafylost");
    queue_active(&pool, &lost).await;
    lossy.send_due(&CancellationToken::new()).await.unwrap();
    let (status, attempts, error) = row(&pool, &lost).await;
    assert_eq!((status.as_str(), attempts), ("queued", 1));
    assert!(error.is_some_and(|error| error.starts_with("POST to Lambda")));
    assert!(lossy.pause.lock().until.is_some(), "sending pauses");
    assert_eq!(lossy.pause.lock().delay, PAUSE_BASE);

    // Each later claim counts one more, until the bound ends the row without another send.
    for expected in 2..=MAX_ATTEMPTS {
        lossy.pause.lock().until = None;
        lossy.send_due(&CancellationToken::new()).await.unwrap();
        assert_eq!(row(&pool, &lost).await.1, expected);
        assert_eq!(row(&pool, &lost).await.0, "queued");
    }
    lossy.pause.lock().until = None;
    lossy.send_due(&CancellationToken::new()).await.unwrap();
    let (status, attempts, _) = row(&pool, &lost).await;
    assert_eq!((status.as_str(), attempts), ("failed", MAX_ATTEMPTS + 1));

    // A connection that cannot be made reached nothing: the attempt is given back.
    let refused_worker = worker(&pool, "http://127.0.0.1:1");
    let refused = id("bafyrefusedconnection");
    queue_active(&pool, &refused).await;
    refused_worker
        .send_due(&CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(row(&pool, &refused).await.0, "queued");
    assert_eq!(row(&pool, &refused).await.1, 0);
}

#[tokio::test]
async fn an_unexplained_status_fails_the_entity_without_its_body_and_spent_attempts_fail_unsent() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fake = lambda::fake::Fake::start(302).await;
    let worker = worker(&pool, &fake.origin);
    let refused = id("bafyrefused");
    queue_active(&pool, &refused).await;
    worker.send_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(
        row(&pool, &refused).await,
        (
            "failed".into(),
            1,
            Some("status 302: AccessDeniedException".into())
        )
    );
    assert_eq!(fake.hits(), 1);

    // A claim past the attempt bound ends the row without a send.
    let spent = id("bafyspent");
    queue_active(&pool, &spent).await;
    sqlx::query("UPDATE ops.abgen_conversion SET attempts = $2 WHERE entity_id = $1")
        .bind(&spent)
        .bind(MAX_ATTEMPTS)
        .execute(&pool)
        .await
        .unwrap();
    worker.send_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(row(&pool, &spent).await.0, "failed");
    assert_eq!(fake.hits(), 1, "no send for the spent row");
}

async fn set_status(pool: &PgPool, entity_id: &str, status: &str) {
    sqlx::query("UPDATE ops.abgen_conversion SET status = $2 WHERE entity_id = $1")
        .bind(entity_id)
        .bind(status)
        .execute(pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn the_sweep_deletes_only_terminal_rows_of_inactive_entities() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    // An overwritten Genesis scene and a tombstoned one: inactive.
    let newer = deployment(&pool, "scene", &id("bafynewer"), None).await;
    let overwritten = id("bafyoverwritten");
    deployment(&pool, "scene", &overwritten, Some(newer)).await;
    local(&pool, &overwritten, false).await;
    let unpublished = id("bafyunpublished");
    deployment(&pool, "scene", &unpublished, None).await;
    local(&pool, &unpublished, true).await;
    // An active Genesis scene.
    let active = id("bafyactive");
    deployment(&pool, "scene", &active, None).await;
    local(&pool, &active, false).await;
    // A removed world scene and one mirrored over.
    let removed = id("bafyremoved");
    let mirrored = id("bafymirrored");
    world_scene(
        &pool,
        &(id("mirror-") + ".dcl.eth"),
        &mirrored,
        Some("https://up.example"),
    )
    .await;
    // An inactive entity whose row is still open.
    let open = id("bafyopen");
    deployment(&pool, "scene", &open, Some(newer)).await;
    local(&pool, &open, false).await;

    for (entity, kind, status) in [
        (&overwritten, "content", "sent"),
        (&unpublished, "content", "failed"),
        (&active, "content", "sent"),
        (&removed, "world", "sent"),
        (&mirrored, "world", "sent"),
        (&open, "content", "queued"),
    ] {
        queue(&pool, entity, kind).await;
        set_status(&pool, entity, status).await;
    }

    assert_eq!(sweep(&pool, 100).await.unwrap(), 4);
    let mut expected = vec![
        (active.clone(), "content".to_string(), "sent".to_string()),
        (open, "content".to_string(), "queued".to_string()),
    ];
    expected.sort();
    assert_eq!(queued(&pool).await, expected);

    // The active scene keeps its row and is not queued again.
    assert_eq!(reconcile(&pool, 100).await.unwrap(), Reconciled::default());
    assert_eq!(sweep(&pool, 100).await.unwrap(), 0);
}

#[tokio::test]
async fn a_world_an_operator_blocked_is_not_queued_until_it_is_unblocked() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let blocked = id("blocked-") + ".dcl.eth";
    let blocked_entity = id("bafyblockedworld");
    world_scene(&pool, &blocked, &blocked_entity, None).await;
    let open = id("open-") + ".dcl.eth";
    let open_entity = id("bafyopenworld");
    world_scene(&pool, &open, &open_entity, None).await;
    sqlx::query("UPDATE worlds.worlds SET blocked_since = timezone('UTC', now()) WHERE name = $1")
        .bind(&blocked)
        .execute(&pool)
        .await
        .unwrap();

    assert_eq!(
        reconcile(&pool, 100).await.unwrap(),
        Reconciled {
            content: 0,
            worlds: 1
        }
    );
    assert_eq!(
        queued(&pool).await,
        vec![(open_entity, "world".to_string(), "queued".to_string())]
    );

    sqlx::query("UPDATE worlds.worlds SET blocked_since = NULL WHERE name = $1")
        .bind(&blocked)
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        reconcile(&pool, 100).await.unwrap(),
        Reconciled {
            content: 0,
            worlds: 1
        }
    );
    assert!(
        queued(&pool)
            .await
            .iter()
            .any(|(entity, _, _)| *entity == blocked_entity)
    );
}

#[tokio::test]
async fn a_world_scene_on_the_operators_denylist_table_is_not_queued() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let (denied, free) = (id("bafydeniedworld"), id("bafyfreeworld"));
    world_scene(&pool, &(id("denied-") + ".dcl.eth"), &denied, None).await;
    world_scene(&pool, &(id("free-") + ".dcl.eth"), &free, None).await;
    sqlx::query("INSERT INTO content.denylist (id, added_by) VALUES ($1, '0xabc')")
        .bind(&denied)
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        reconcile(&pool, 100).await.unwrap(),
        Reconciled {
            content: 0,
            worlds: 1
        }
    );
    assert_eq!(
        queued(&pool).await,
        vec![(free, "world".to_string(), "queued".to_string())]
    );
}

#[tokio::test]
async fn a_held_entity_is_skipped_without_an_invocation_and_does_not_count_as_failed() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fake = lambda::fake::Fake::start(202).await;
    let listed = id("listed-") + ".dcl.eth";
    let denylist = Denylist::default();
    let denied = id("bafydenied");
    denylist.set_operator([denied.clone()]);
    let worker = worker_holding(&pool, &fake.origin, &listed, denylist);

    let on_name_list = id("bafynamelisted");
    world_scene(&pool, &listed, &on_name_list, None).await;
    let operator_blocked = id("bafyoperatorblocked");
    let blocked_world = id("blocked-") + ".dcl.eth";
    world_scene(&pool, &blocked_world, &operator_blocked, None).await;
    sqlx::query("UPDATE worlds.worlds SET blocked_since = timezone('UTC', now()) WHERE name = $1")
        .bind(&blocked_world)
        .execute(&pool)
        .await
        .unwrap();
    let fine = id("bafyfine");
    world_scene(&pool, &(id("fine-") + ".dcl.eth"), &fine, None).await;
    for (entity, kind) in [
        (&on_name_list, "world"),
        (&operator_blocked, "world"),
        (&denied, "content"),
        (&fine, "world"),
    ] {
        queue(&pool, entity, kind).await;
    }

    worker.send_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(fake.hits(), 1, "only the entity that is not held is sent");
    assert_eq!(row(&pool, &fine).await, ("sent".into(), 1, None));
    for (entity, reason) in [
        (&on_name_list, "the world name is on the name deny list"),
        (&operator_blocked, "the world is blocked by an operator"),
        (&denied, "the entity is on the content denylist"),
    ] {
        assert_eq!(
            row(&pool, entity).await,
            ("skipped".into(), 0, Some(reason.into())),
            "{entity}"
        );
    }
    let failed: i64 =
        sqlx::query_scalar("SELECT count(*) FROM ops.abgen_conversion WHERE status = 'failed'")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(failed, 0);
    // A skipped row is not claimed again.
    worker.send_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(fake.hits(), 1);
}

#[tokio::test]
async fn an_entity_with_a_denied_pointer_is_skipped_and_the_operator_denylist_is_not_queued() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fake = lambda::fake::Fake::start(202).await;
    let denylist = Denylist::default();
    denylist.set_operator(["Denied-Pointer".to_string()]);
    let worker = worker_holding(&pool, &fake.origin, "", denylist);
    let pointed = id("bafypointed");
    queue_active(&pool, &pointed).await;
    sqlx::query("UPDATE content.deployments SET entity_pointers = ARRAY['denied-pointer'] WHERE entity_id = $1")
        .bind(&pointed)
        .execute(&pool)
        .await
        .unwrap();
    worker.send_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(fake.hits(), 0);
    assert_eq!(
        row(&pool, &pointed).await,
        (
            "skipped".into(),
            0,
            Some("a pointer of the entity is on the content denylist".into())
        )
    );

    // The reconcile leaves out an entity id or a pointer the operator's table lists.
    let by_id = id("bafydeniedid");
    let by_pointer = id("bafydeniedpointer");
    let free = id("bafyfreeentity");
    for entity in [&by_id, &by_pointer, &free] {
        deployment(&pool, "scene", entity, None).await;
        local(&pool, entity, false).await;
    }
    sqlx::query("UPDATE content.deployments SET entity_pointers = ARRAY['Listed-Pointer'] WHERE entity_id = $1")
        .bind(&by_pointer)
        .execute(&pool)
        .await
        .unwrap();
    for listed in [by_id.as_str(), "listed-pointer"] {
        sqlx::query("INSERT INTO content.denylist (id, added_by) VALUES ($1, '0xabc')")
            .bind(listed)
            .execute(&pool)
            .await
            .unwrap();
    }
    assert_eq!(
        reconcile(&pool, 100).await.unwrap(),
        Reconciled {
            content: 1,
            worlds: 0
        }
    );
    assert!(
        queued(&pool)
            .await
            .iter()
            .any(|(entity, _, _)| *entity == free)
    );
    assert!(
        !queued(&pool)
            .await
            .iter()
            .any(|(entity, _, _)| *entity == by_id || *entity == by_pointer)
    );
}

#[tokio::test]
async fn the_subscription_needs_a_second_connection_of_the_pool() {
    let Some(single) = crate::db::scratch::isolated_pool(1).await else {
        return;
    };
    assert!(!listens(&single));
    let Some(pair) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    assert!(listens(&pair));
}

fn start_config(args: &[&str]) -> Config {
    let mut argv = vec!["catalyst", "--database-url", "postgres:///catalyst"];
    argv.extend_from_slice(args);
    Config::parse_for_tests(&argv).unwrap()
}

#[tokio::test]
async fn the_hand_off_does_not_start_with_a_missing_or_bad_setting() {
    let pool = sqlx::postgres::PgPoolOptions::new()
        .connect_lazy("postgres:///catalyst")
        .unwrap();
    let jobs = crate::jobs::Jobs::new();
    let attempt = |args: &[&str]| {
        start(
            &start_config(args),
            &pool,
            &jobs,
            Arc::new(NameDenyList::new("")),
            Arc::new(Denylist::default()),
        )
    };
    let arn = "arn:aws:lambda:us-east-1:000000000000:function:example";
    // Off while the function is unset.
    assert!(attempt(&[]).is_ok());
    let error = attempt(&["--abgen-lambda-function", "not-an-arn"]).unwrap_err();
    assert!(
        error.to_string().contains("not a Lambda function ARN"),
        "{error}"
    );
    let error = attempt(&["--abgen-lambda-function", arn]).unwrap_err();
    assert!(error.to_string().contains("PUBLIC_URL"), "{error}");
    let error = attempt(&[
        "--abgen-lambda-function",
        arn,
        "--public-url",
        "https://node.example.org",
    ])
    .unwrap_err();
    assert!(error.to_string().contains("ABGEN_RESULT_CDN"), "{error}");
    let error = attempt(&[
        "--abgen-lambda-function",
        arn,
        "--public-url",
        "https://node.example.org",
        "--abgen-result-cdn",
        "http://localhost:1",
    ])
    .unwrap_err();
    assert!(error.to_string().contains("ABGEN_RESULT_CDN"), "{error}");
}

#[tokio::test]
async fn a_skipped_row_is_swept_after_its_window_and_queued_again() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let world = id("held-") + ".dcl.eth";
    let entity = id("bafyheld");
    world_scene(&pool, &world, &entity, None).await;
    queue(&pool, &entity, "world").await;
    set_status(&pool, &entity, "skipped").await;

    // Inside the window the row stays, so the entity is not queued again.
    assert_eq!(sweep(&pool, 100).await.unwrap(), 0);
    assert_eq!(reconcile(&pool, 100).await.unwrap(), Reconciled::default());

    sqlx::query(
        "UPDATE ops.abgen_conversion SET updated_at = timezone('UTC', now()) - interval '2 hours' \
         WHERE entity_id = $1",
    )
    .bind(&entity)
    .execute(&pool)
    .await
    .unwrap();
    assert_eq!(sweep(&pool, 100).await.unwrap(), 1);
    assert!(queued(&pool).await.is_empty());
    assert_eq!(
        reconcile(&pool, 100).await.unwrap(),
        Reconciled {
            content: 0,
            worlds: 1
        }
    );
    assert_eq!(row(&pool, &entity).await.0, "queued");
}

#[test]
fn only_a_notice_of_a_local_kind_wakes_the_job() {
    for wakes_it in [
        "scene:bafy",
        "wearable:bafy",
        "emote:bafy",
        "world:name.dcl.eth",
    ] {
        assert!(wakes(wakes_it), "{wakes_it}");
    }
    for ignored in ["profile:bafy", "store:bafy", "outfits:bafy", "bafy", ""] {
        assert!(!wakes(ignored), "{ignored}");
    }
}

#[test]
fn a_kept_answer_is_cut_on_a_character_boundary() {
    let long = "é".repeat(ERROR_TEXT_CAP);
    let cut = capped(&long);
    assert!(cut.len() <= ERROR_TEXT_CAP && long.starts_with(&cut));
}

/// `worker` reading the CDN at `origin`.
fn with_cdn(mut worker: Worker, origin: &str) -> Worker {
    worker.cdn = cdn::Cdn::with_client(crate::http::Outbound::for_tests(), origin);
    worker
}

/// A `sent` row that Lambda accepted `sends` times, the last `minutes` ago,
/// whose check is due.
async fn sent(pool: &PgPool, entity_id: &str, sends: i32, minutes: i64) {
    queue_active(pool, entity_id).await;
    sqlx::query(
        "UPDATE ops.abgen_conversion \
         SET status = 'sent', attempts = 1, sends = $2, \
             sent_at = timezone('UTC', now()) - make_interval(mins => $3::int), \
             next_attempt_at = timezone('UTC', now()) - interval '1 second' \
         WHERE entity_id = $1",
    )
    .bind(entity_id)
    .bind(sends)
    .bind(i32::try_from(minutes).unwrap())
    .execute(pool)
    .await
    .unwrap();
}

async fn verification(pool: &PgPool, entity_id: &str) -> (String, i32, i32, bool, Option<String>) {
    sqlx::query_as(
        "SELECT status, attempts, sends, next_attempt_at > timezone('UTC', now()), last_error \
         FROM ops.abgen_conversion WHERE entity_id = $1",
    )
    .bind(entity_id)
    .fetch_one(pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn a_202_waits_for_the_first_check_and_counts_the_send() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fake = lambda::fake::Fake::start(202).await;
    let cdn = cdn::fake::Fake::start().await;
    let worker = with_cdn(worker(&pool, &fake.origin), &cdn.origin);
    let entity = id("bafywait");
    queue_active(&pool, &entity).await;
    worker.send_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(
        verification(&pool, &entity).await,
        ("sent".into(), 1, 1, true, None)
    );
    // The check is not due yet: the CDN is not asked.
    worker.verify_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(cdn.hits(), 0);
}

#[tokio::test]
async fn a_result_on_the_cdn_ends_the_row_converted() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let cdn = cdn::fake::Fake::start().await;
    let worker = with_cdn(worker(&pool, "http://127.0.0.1:1"), &cdn.origin);
    let (done, tolerated, half) = (id("bafydone"), id("bafytolerated"), id("bafyhalf"));
    for entity in [&done, &tolerated, &half] {
        sent(&pool, entity, 1, 10).await;
    }
    cdn.publish(&done, "mac", 0);
    cdn.publish(&done, "windows", 0);
    // Some assets tolerated as failed still leave the bundles standing.
    cdn.publish(&tolerated, "mac", 12);
    cdn.publish(&tolerated, "windows", 0);
    // Only one platform is published: not finished.
    cdn.publish(&half, "windows", 0);

    worker.verify_due(&CancellationToken::new()).await.unwrap();
    for entity in [&done, &tolerated] {
        assert_eq!(
            verification(&pool, entity).await,
            ("converted".into(), 1, 1, false, None),
            "{entity}"
        );
    }
    let (status, _, _, later, _) = verification(&pool, &half).await;
    assert_eq!((status.as_str(), later), ("sent", true));
    // A converted row is not checked again.
    let hits = cdn.hits();
    worker.verify_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(cdn.hits(), hits);
}

#[tokio::test]
async fn no_result_inside_the_window_keeps_waiting_without_counting() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let cdn = cdn::fake::Fake::start().await;
    let worker = with_cdn(worker(&pool, "http://127.0.0.1:1"), &cdn.origin);
    let entity = id("bafyslow");
    sent(&pool, &entity, 1, 10).await;
    worker.verify_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(
        cdn.hits(),
        1,
        "one request while the first manifest is absent"
    );
    assert_eq!(
        verification(&pool, &entity).await,
        ("sent".into(), 1, 1, true, None)
    );
}

#[tokio::test]
async fn no_result_after_the_window_sends_again_until_the_sends_are_spent() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fake = lambda::fake::Fake::start(202).await;
    let cdn = cdn::fake::Fake::start().await;
    let worker = with_cdn(worker(&pool, &fake.origin), &cdn.origin);
    let entity = id("bafylost");
    sent(&pool, &entity, 1, 61).await;
    sqlx::query(
        "UPDATE ops.abgen_conversion SET created_at = timezone('UTC', now()) - interval '3 hours'",
    )
    .execute(&pool)
    .await
    .unwrap();

    // The window passed with the CDN answering "absent": queued for a second
    // send, its attempts started over.
    worker.verify_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(
        verification(&pool, &entity).await,
        (
            "queued".into(),
            0,
            1,
            false,
            Some("no result 60 minutes after send 1".into())
        )
    );
    let aged: bool = sqlx::query_scalar(
        "SELECT queued_at - created_at > interval '2 hours' FROM ops.abgen_conversion WHERE entity_id = $1",
    )
    .bind(&entity)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(aged, "a resend counts the open age from its own queueing");
    worker.send_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(fake.hits(), 1);
    let (status, attempts, sends, later, error) = verification(&pool, &entity).await;
    assert_eq!(
        (status.as_str(), attempts, sends, later, error),
        ("sent", 1, 2, true, None)
    );

    // The third send is the last: a window with no result ends the row failed.
    sqlx::query(
        "UPDATE ops.abgen_conversion \
         SET sends = $2, sent_at = timezone('UTC', now()) - interval '61 minutes', \
             next_attempt_at = timezone('UTC', now()) - interval '1 second' \
         WHERE entity_id = $1",
    )
    .bind(&entity)
    .bind(MAX_SENDS)
    .execute(&pool)
    .await
    .unwrap();
    worker.verify_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(
        verification(&pool, &entity).await,
        (
            "failed".into(),
            1,
            MAX_SENDS,
            false,
            Some("no result appeared after 3 sends".into())
        )
    );
    // The failed row is no longer sent or checked.
    worker.send_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(fake.hits(), 1);
}

#[tokio::test]
async fn a_failure_tombstone_is_not_a_result() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let cdn = cdn::fake::Fake::start().await;
    let worker = with_cdn(worker(&pool, "http://127.0.0.1:1"), &cdn.origin);
    let entity = id("bafytomb");
    sent(&pool, &entity, 1, 10).await;
    cdn.publish(&entity, "mac", 5);
    worker.verify_due(&CancellationToken::new()).await.unwrap();
    let (status, _, sends, later, _) = verification(&pool, &entity).await;
    assert_eq!((status.as_str(), sends, later), ("sent", 1, true));
}

/// An HTTP date `minutes` from now, as a `Last-Modified` header carries it.
fn http_date(minutes: i64) -> String {
    (chrono::Utc::now() + chrono::Duration::minutes(minutes))
        .format("%a, %d %b %Y %H:%M:%S GMT")
        .to_string()
}

async fn set_answered(pool: &PgPool, entity_id: &str, answered: i32) {
    sqlx::query("UPDATE ops.abgen_conversion SET answered = $2 WHERE entity_id = $1")
        .bind(entity_id)
        .bind(answered)
        .execute(pool)
        .await
        .unwrap();
}

async fn answered(pool: &PgPool, entity_id: &str) -> i32 {
    sqlx::query_scalar("SELECT answered FROM ops.abgen_conversion WHERE entity_id = $1")
        .bind(entity_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn a_late_failure_tombstone_is_final_only_when_every_earlier_send_was_answered() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let cdn = cdn::fake::Fake::start().await;
    let worker = with_cdn(worker(&pool, "http://127.0.0.1:1"), &cdn.origin);
    let (by_window, by_failure) = (id("bafybywindow"), id("bafybyfailure"));
    // Both are on their second send. The first send of `by_window` was ended by the window,
    // so the function may still run it and the tombstone may be its; the first send of
    // `by_failure` was answered by a failure manifest, so none is running.
    sent(&pool, &by_window, 2, 10).await;
    sent(&pool, &by_failure, 2, 10).await;
    set_answered(&pool, &by_failure, 1).await;
    for entity in [&by_window, &by_failure] {
        cdn.publish_modified(entity, "mac", 5, &http_date(-5));
    }

    worker.verify_due(&CancellationToken::new()).await.unwrap();
    let (status, _, sends, later, error) = verification(&pool, &by_window).await;
    assert_eq!(
        (status.as_str(), sends, later, error),
        ("sent", 2, true, None)
    );
    assert_eq!(answered(&pool, &by_window).await, 0);
    let (status, attempts, sends, _, error) = verification(&pool, &by_failure).await;
    assert_eq!((status.as_str(), attempts, sends), ("queued", 0, 2));
    assert_eq!(error.as_deref(), Some("the conversion failed after send 2"));
    assert_eq!(answered(&pool, &by_failure).await, 2);
}

#[tokio::test]
async fn a_failure_tombstone_newer_than_the_send_is_a_final_answer_for_it() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fake = lambda::fake::Fake::start(202).await;
    let cdn = cdn::fake::Fake::start().await;
    let worker = with_cdn(worker(&pool, &fake.origin), &cdn.origin);
    let (newer, older, headerless, last) = (
        id("bafynewer"),
        id("bafyolder"),
        id("bafyheaderless"),
        id("bafylast"),
    );
    for (entity, sends) in [
        (&newer, 1),
        (&older, 1),
        (&headerless, 1),
        (&last, MAX_SENDS),
    ] {
        sent(&pool, entity, sends, 10).await;
    }
    // Every earlier send of the last row was answered by a failure manifest too.
    set_answered(&pool, &last, MAX_SENDS - 1).await;
    // The send was 10 minutes ago: a tombstone from 5 minutes ago followed it.
    cdn.publish_modified(&newer, "mac", 5, &http_date(-5));
    cdn.publish_modified(&last, "mac", 5, &http_date(-5));
    // One from 20 minutes ago is the previous send's, and one with no date is unknown.
    cdn.publish_modified(&older, "mac", 5, &http_date(-20));
    cdn.publish(&headerless, "mac", 5);

    worker.verify_due(&CancellationToken::new()).await.unwrap();
    let (status, attempts, sends, later, error) = verification(&pool, &newer).await;
    assert_eq!(
        (status.as_str(), attempts, sends, later),
        ("queued", 0, 1, false)
    );
    assert_eq!(error.as_deref(), Some("the conversion failed after send 1"));
    let (status, _, sends, _, error) = verification(&pool, &last).await;
    assert_eq!((status.as_str(), sends), ("failed", MAX_SENDS));
    assert_eq!(
        error.as_deref(),
        Some("the conversion failed after 3 sends")
    );
    for entity in [&older, &headerless] {
        let (status, _, sends, later, error) = verification(&pool, entity).await;
        assert_eq!(
            (status.as_str(), sends, later, error),
            ("sent", 1, true, None),
            "{entity}"
        );
    }
    // The resend is due at once, without the verification window.
    worker.send_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(fake.hits(), 1);
    assert_eq!(verification(&pool, &newer).await.2, 2);
}

#[tokio::test]
async fn a_cdn_that_cannot_answer_counts_for_nothing_and_ends_the_pass() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let cdn = cdn::fake::Fake::start().await;
    cdn.fall_back_to(503);
    let worker = with_cdn(worker(&pool, "http://127.0.0.1:1"), &cdn.origin);
    let (first, second) = (id("bafyunsure"), id("bafyunsure"));
    // Past the window, yet a 5xx is no answer: the row is neither resent nor failed.
    sent(&pool, &first, MAX_SENDS, 90).await;
    sent(&pool, &second, MAX_SENDS, 90).await;
    worker.verify_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(cdn.hits(), 1, "an unreachable CDN costs one request a pass");
    let mut checked = 0;
    for entity in [&first, &second] {
        let (status, attempts, sends, later, error) = verification(&pool, entity).await;
        assert_eq!(
            (status.as_str(), attempts, sends, error),
            ("sent", 1, MAX_SENDS, None)
        );
        checked += i32::from(later);
    }
    assert_eq!(checked, 1, "the row asked about waits for its next check");

    // An unreadable manifest is no answer either.
    cdn.fall_back_to(404);
    cdn.answer(&first, "mac", 200, "not json");
    sqlx::query("UPDATE ops.abgen_conversion SET next_attempt_at = timezone('UTC', now())")
        .execute(&pool)
        .await
        .unwrap();
    worker.verify_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(verification(&pool, &first).await.0, "sent");
}

#[tokio::test]
async fn at_most_a_pass_of_rows_is_checked() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let cdn = cdn::fake::Fake::start().await;
    let worker = with_cdn(worker(&pool, "http://127.0.0.1:1"), &cdn.origin);
    for _ in 0..(VERIFY_PASS_LIMIT + 2) {
        sent(&pool, &id("bafypass"), 1, 10).await;
    }
    worker.verify_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(cdn.hits(), usize::try_from(VERIFY_PASS_LIMIT).unwrap());
}

#[tokio::test]
async fn exactly_the_awaiting_cap_holds_back_sends_and_one_fewer_does_not() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fake = lambda::fake::Fake::start(202).await;
    let worker = worker(&pool, &fake.origin);
    let mut awaiting = Vec::new();
    for _ in 0..MAX_AWAITING {
        let entity = id("bafycap");
        sent(&pool, &entity, 1, 10).await;
        awaiting.push(entity);
    }
    let waiting = id("bafywaiting");
    queue_active(&pool, &waiting).await;
    worker.send_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(
        fake.hits(),
        0,
        "{MAX_AWAITING} rows awaiting hold the send back"
    );
    assert_eq!(row(&pool, &waiting).await.0, "queued");

    set_status(&pool, &awaiting[0], "converted").await;
    worker.send_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(fake.hits(), 1, "one slot free sends");
    assert_eq!(row(&pool, &waiting).await.0, "sent");
}

#[tokio::test]
async fn an_owner_at_its_awaiting_cap_is_skipped_and_another_owners_row_is_sent() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fake = lambda::fake::Fake::start(202).await;
    let worker = worker(&pool, &fake.origin);
    let mut awaiting = Vec::new();
    for _ in 0..MAX_AWAITING_PER_OWNER {
        let entity = id("bafyowned");
        sent(&pool, &entity, 1, 10).await;
        awaiting.push(entity);
    }
    sqlx::query("UPDATE ops.abgen_conversion SET owner = 'busy.dcl.eth'")
        .execute(&pool)
        .await
        .unwrap();
    // The busy owner's row is the older, so it would be claimed first without the cap.
    let (busy, other) = (id("bafybusy"), id("bafyother"));
    queue_active(&pool, &busy).await;
    queue_active(&pool, &other).await;
    sqlx::query(
        "UPDATE ops.abgen_conversion SET owner = 'busy.dcl.eth', \
         next_attempt_at = timezone('UTC', now()) - interval '1 minute' WHERE entity_id = $1",
    )
    .bind(&busy)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("UPDATE ops.abgen_conversion SET owner = 'quiet.dcl.eth' WHERE entity_id = $1")
        .bind(&other)
        .execute(&pool)
        .await
        .unwrap();

    worker.send_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(fake.hits(), 1, "only the other owner's row is sent");
    assert_eq!(row(&pool, &other).await.0, "sent");
    assert_eq!(row(&pool, &busy).await, ("queued".into(), 0, None));

    // A slot freed for the owner lets its row go.
    set_status(&pool, &awaiting[0], "converted").await;
    worker.send_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(fake.hits(), 2);
    assert_eq!(row(&pool, &busy).await.0, "sent");
}

/// Wearables and emotes hold at most `MAX_AWAITING_ITEMS` of the awaiting slots, whoever their
/// owners: at that many a queued item waits and a scene and a world scene are still claimed.
#[tokio::test]
async fn items_at_their_awaiting_cap_hold_back_items_and_not_scenes() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fake = lambda::fake::Fake::start(202).await;
    let worker = worker(&pool, &fake.origin);
    let set_owner = async |entity: &str, owner: &str| {
        sqlx::query("UPDATE ops.abgen_conversion SET owner = $2 WHERE entity_id = $1")
            .bind(entity)
            .bind(owner)
            .execute(&pool)
            .await
            .unwrap();
    };
    let mut awaiting = Vec::new();
    for n in 0..MAX_AWAITING_ITEMS {
        let entity = id("bafyitem");
        sent(&pool, &entity, 1, 10).await;
        // One row an owner, so no owner is at its own cap.
        set_owner(&entity, &format!("0x{n:x}{ITEMS_OWNER_SUFFIX}")).await;
        awaiting.push(entity);
    }
    // The item is the older, so it would be claimed first without the cap.
    let (item, scene) = (id("bafynextitem"), id("bafyscene"));
    queue_active(&pool, &item).await;
    queue_active(&pool, &scene).await;
    set_owner(&item, &format!("0xfresh{ITEMS_OWNER_SUFFIX}")).await;
    set_owner(&scene, "0xfresh").await;
    let (world, world_entity) = (id("items-cap-") + ".dcl.eth", id("bafyworld"));
    world_scene(&pool, &world, &world_entity, None).await;
    queue(&pool, &world_entity, "world").await;
    set_owner(&world_entity, &world).await;
    sqlx::query(
        "UPDATE ops.abgen_conversion \
         SET next_attempt_at = timezone('UTC', now()) - interval '1 minute' WHERE entity_id = $1",
    )
    .bind(&item)
    .execute(&pool)
    .await
    .unwrap();

    worker.send_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(fake.hits(), 2, "the scene and the world scene are sent");
    assert_eq!(row(&pool, &scene).await.0, "sent");
    assert_eq!(row(&pool, &world_entity).await.0, "sent");
    assert_eq!(row(&pool, &item).await, ("queued".into(), 0, None));

    // An item slot freed lets the item go.
    set_status(&pool, &awaiting[0], "converted").await;
    worker.send_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(fake.hits(), 3);
    assert_eq!(row(&pool, &item).await.0, "sent");
}

/// A deployer's wearables and emotes count toward a per-owner cap of their own: with
/// `MAX_AWAITING_PER_OWNER` of its items awaiting, its next item waits, and its scene and
/// another deployer's item are sent.
#[tokio::test]
async fn a_deployers_items_at_their_cap_do_not_hold_back_its_scenes() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fake = lambda::fake::Fake::start(202).await;
    let worker = worker(&pool, &fake.origin);
    let items_owner = format!("0xabc{ITEMS_OWNER_SUFFIX}");
    let set_owner = async |entity: &str, owner: &str| {
        sqlx::query("UPDATE ops.abgen_conversion SET owner = $2 WHERE entity_id = $1")
            .bind(entity)
            .bind(owner)
            .execute(&pool)
            .await
            .unwrap();
    };
    for _ in 0..MAX_AWAITING_PER_OWNER {
        let entity = id("bafycollectionitem");
        sent(&pool, &entity, 1, 10).await;
        set_owner(&entity, &items_owner).await;
    }
    // The item is the older, so it would be claimed first without its owner's cap.
    let (item, scene) = (id("bafynextitem"), id("bafyscene"));
    queue_active(&pool, &item).await;
    queue_active(&pool, &scene).await;
    set_owner(&item, &items_owner).await;
    set_owner(&scene, "0xabc").await;
    let other_item = id("bafyotheritem");
    queue_active(&pool, &other_item).await;
    set_owner(&other_item, &format!("0xdef{ITEMS_OWNER_SUFFIX}")).await;
    sqlx::query(
        "UPDATE ops.abgen_conversion \
         SET next_attempt_at = timezone('UTC', now()) - interval '1 minute' WHERE entity_id = $1",
    )
    .bind(&item)
    .execute(&pool)
    .await
    .unwrap();

    worker.send_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(
        fake.hits(),
        2,
        "the deployer's scene and the other deployer's item are sent"
    );
    assert_eq!(row(&pool, &scene).await.0, "sent");
    assert_eq!(row(&pool, &other_item).await.0, "sent");
    assert_eq!(row(&pool, &item).await, ("queued".into(), 0, None));
}

#[tokio::test]
async fn the_reconcile_records_the_owner_of_each_entity() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let scene = id("bafyownedscene");
    deployment(&pool, "scene", &scene, None).await;
    local(&pool, &scene, false).await;
    sqlx::query(
        "UPDATE content.deployments SET deployer_address = '0xABCDEF' WHERE entity_id = $1",
    )
    .bind(&scene)
    .execute(&pool)
    .await
    .unwrap();
    // The same deployer's wearable has an owner of its own, so its cap is apart from the scene's.
    let wearable = id("bafyownedwearable");
    deployment(&pool, "wearable", &wearable, None).await;
    local(&pool, &wearable, false).await;
    sqlx::query(
        "UPDATE content.deployments SET deployer_address = '0xABCDEF' WHERE entity_id = $1",
    )
    .bind(&wearable)
    .execute(&pool)
    .await
    .unwrap();
    let world = id("owned-") + ".dcl.eth";
    let world_entity = id("bafyownedworld");
    world_scene(&pool, &world, &world_entity, None).await;
    reconcile(&pool, 100).await.unwrap();
    let owners: Vec<(String, Option<String>)> =
        sqlx::query_as("SELECT entity_id, owner FROM ops.abgen_conversion ORDER BY entity_id")
            .fetch_all(&pool)
            .await
            .unwrap();
    let mut expected = vec![
        (scene, Some("0xabcdef".to_string())),
        (wearable, Some("0xabcdef:items".to_string())),
        (world_entity, Some(world)),
    ];
    expected.sort();
    assert_eq!(owners, expected);
}

#[tokio::test]
async fn a_verification_read_before_a_resend_is_discarded() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let worker = worker(&pool, "http://127.0.0.1:1");
    let entity = id("bafyfence");
    sent(&pool, &entity, 1, 10).await;
    // A resend was accepted after the verification read the row with one send.
    sqlx::query("UPDATE ops.abgen_conversion SET sends = 2 WHERE entity_id = $1")
        .bind(&entity)
        .execute(&pool)
        .await
        .unwrap();
    assert!(
        !worker
            .settle(&entity, 1, "converted", now(), None, false)
            .await
            .unwrap()
    );
    assert_eq!(verification(&pool, &entity).await.0, "sent");
    assert!(
        worker
            .settle(&entity, 2, "converted", now(), None, false)
            .await
            .unwrap()
    );
}

#[tokio::test]
async fn a_send_outcome_is_fenced_by_the_sends_too() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let worker = worker(&pool, "http://127.0.0.1:1");
    let entity = id("bafyresend");
    queue_active(&pool, &entity).await;
    let first = worker.claim().await.unwrap().unwrap();
    // The same attempt number, a later send: a resend reuses claim numbers.
    sqlx::query("UPDATE ops.abgen_conversion SET sends = 1 WHERE entity_id = $1")
        .bind(&entity)
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(worker.finish(&first, &Outcome::Sent).await.unwrap(), None);
    assert!(!worker.skip(&first, "reason").await.unwrap());
    worker.release(&first, "reason").await.unwrap();
    assert_eq!(row(&pool, &entity).await, ("sending".into(), 1, None));
}

#[tokio::test]
async fn an_unreadable_result_waits_inside_the_limit_and_fails_past_it() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let cdn = cdn::fake::Fake::start().await;
    let worker = with_cdn(worker(&pool, "http://127.0.0.1:1"), &cdn.origin);
    let (inside, past) = (id("bafyinside"), id("bafypast"));
    sent(&pool, &inside, 1, 170).await;
    sent(&pool, &past, 1, 190).await;
    for entity in [&inside, &past] {
        cdn.answer(entity, "mac", 200, r#"{"version":"v1","files":[]}"#);
    }
    worker.verify_due(&CancellationToken::new()).await.unwrap();
    worker.verify_due(&CancellationToken::new()).await.unwrap();
    // The pass ends at an unknown, so the second row is read on the second pass at the latest.
    sqlx::query("UPDATE ops.abgen_conversion SET next_attempt_at = timezone('UTC', now()) - interval '1 second' WHERE status = 'sent'")
        .execute(&pool)
        .await
        .unwrap();
    worker.verify_due(&CancellationToken::new()).await.unwrap();
    let (status, _, sends, _, _) = verification(&pool, &inside).await;
    assert_eq!(
        (status.as_str(), sends),
        ("sent", 1),
        "an unknown inside the limit waits"
    );
    let (status, _, sends, _, error) = verification(&pool, &past).await;
    assert_eq!((status.as_str(), sends), ("failed", 1));
    assert_eq!(
        error.as_deref(),
        Some("the result could not be read 3 hours after send 1")
    );
}

#[tokio::test]
async fn a_resend_of_an_entity_no_longer_active_is_skipped_not_sent() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fake = lambda::fake::Fake::start(202).await;
    let worker = worker(&pool, &fake.origin);
    let newer = deployment(&pool, "scene", &id("bafynewer"), None).await;
    let overwritten = id("bafyoverwritten");
    deployment(&pool, "scene", &overwritten, Some(newer)).await;
    local(&pool, &overwritten, false).await;
    let unpublished = id("bafyunpublished");
    deployment(&pool, "scene", &unpublished, None).await;
    local(&pool, &unpublished, true).await;
    queue(&pool, &overwritten, "content").await;
    queue(&pool, &unpublished, "content").await;
    worker.send_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(fake.hits(), 0);
    for entity in [&overwritten, &unpublished] {
        assert_eq!(
            row(&pool, entity).await,
            (
                "skipped".into(),
                0,
                Some("the entity is no longer active".into())
            )
        );
    }
    // The skipped row blocks a new row, and once swept the reconcile does not queue it again.
    sqlx::query(
        "UPDATE ops.abgen_conversion SET updated_at = timezone('UTC', now()) - interval '2 hours'",
    )
    .execute(&pool)
    .await
    .unwrap();
    assert_eq!(sweep(&pool, 100).await.unwrap(), 2);
    assert_eq!(reconcile(&pool, 100).await.unwrap(), Reconciled::default());
    assert!(queued(&pool).await.is_empty());
}

/// A wearable and an emote this node accepted go the way a Genesis scene does: queued with the
/// deployer as owner, sent, verified on the CDN, and swept once a newer entity overwrote them.
#[tokio::test]
async fn a_local_wearable_and_emote_are_sent_verified_and_swept_once_overwritten() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fake = lambda::fake::Fake::start(202).await;
    let cdn = cdn::fake::Fake::start().await;
    let worker = with_cdn(worker(&pool, &fake.origin), &cdn.origin);
    let (wearable, emote) = (id("bafywearable"), id("bafyemote"));
    deployment(&pool, "wearable", &wearable, None).await;
    local(&pool, &wearable, false).await;
    deployment(&pool, "emote", &emote, None).await;
    local(&pool, &emote, false).await;
    assert_eq!(
        reconcile(&pool, 100).await.unwrap(),
        Reconciled {
            content: 2,
            worlds: 0
        }
    );
    let owners: Vec<Option<String>> =
        sqlx::query_scalar("SELECT owner FROM ops.abgen_conversion ORDER BY entity_id")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(owners, vec![Some("0xabc:items".to_string()); 2]);

    worker.send_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(fake.hits(), 2);
    for entity in [&wearable, &emote] {
        assert_eq!(row(&pool, entity).await.0, "sent", "{entity}");
    }

    // The wearable's result is published; the emote's is not.
    sqlx::query(
        "UPDATE ops.abgen_conversion \
         SET sent_at = timezone('UTC', now()) - interval '10 minutes', \
             next_attempt_at = timezone('UTC', now()) - interval '1 second'",
    )
    .execute(&pool)
    .await
    .unwrap();
    cdn.publish(&wearable, "mac", 0);
    cdn.publish(&wearable, "windows", 0);
    worker.verify_due(&CancellationToken::new()).await.unwrap();
    assert_eq!(row(&pool, &wearable).await.0, "converted");
    assert_eq!(row(&pool, &emote).await.0, "sent");

    // A newer emote from a peer overwrites the local one: its row is swept and the
    // newer one, which has no provenance, is not queued.
    let newer = deployment(&pool, "emote", &id("bafyneweremote"), None).await;
    sqlx::query("UPDATE content.deployments SET deleter_deployment = $2 WHERE entity_id = $1")
        .bind(&emote)
        .bind(newer)
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(sweep(&pool, 100).await.unwrap(), 1);
    assert_eq!(reconcile(&pool, 100).await.unwrap(), Reconciled::default());
    assert_eq!(
        queued(&pool).await,
        vec![(wearable, "content".to_string(), "converted".to_string())]
    );
}

#[tokio::test]
async fn the_sweep_deletes_a_converted_row_of_an_inactive_entity_only() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let active = id("bafyactiveconverted");
    deployment(&pool, "scene", &active, None).await;
    local(&pool, &active, false).await;
    let gone = id("bafygoneconverted");
    queue(&pool, &active, "content").await;
    queue(&pool, &gone, "content").await;
    set_status(&pool, &active, "converted").await;
    set_status(&pool, &gone, "converted").await;
    assert_eq!(sweep(&pool, 100).await.unwrap(), 1);
    assert_eq!(
        queued(&pool).await,
        vec![(active, "content".to_string(), "converted".to_string())]
    );
}

async fn status_document(
    pool: &PgPool,
    enabled: bool,
) -> (axum::http::StatusCode, String, serde_json::Value) {
    use tower::ServiceExt;
    let response = status_router_for(enabled, pool.clone())
        .oneshot(
            axum::http::Request::get(STATUS_PATH)
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let cache = response.headers()[axum::http::header::CACHE_CONTROL]
        .to_str()
        .unwrap()
        .to_string();
    let body = axum::body::to_bytes(response.into_body(), 1 << 16)
        .await
        .unwrap();
    (status, cache, serde_json::from_slice(&body).unwrap())
}

#[tokio::test]
async fn the_status_document_holds_only_counts() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let (open, waiting, failed, converted) = (id("bafyo"), id("bafyw"), id("bafyf"), id("bafyc"));
    for (entity, status) in [
        (&open, "queued"),
        (&waiting, "sent"),
        (&failed, "failed"),
        (&converted, "converted"),
    ] {
        queue(&pool, entity, "content").await;
        set_status(&pool, entity, status).await;
    }
    sqlx::query(
        "UPDATE ops.abgen_conversion SET queued_at = timezone('UTC', now()) - interval '2 minutes', \
         last_error = 'secret-example' WHERE entity_id = $1",
    )
    .bind(&open)
    .execute(&pool)
    .await
    .unwrap();

    let (status, cache, document) = status_document(&pool, true).await;
    assert_eq!(status, axum::http::StatusCode::OK);
    assert_eq!(cache, "public, max-age=10");
    let age = document["oldestOpenAgeSeconds"].as_i64().unwrap();
    assert!((120..180).contains(&age), "{age}");
    assert_eq!(
        document,
        serde_json::json!({
            "enabled": true,
            "open": 1,
            "oldestOpenAgeSeconds": age,
            "awaitingVerification": 1,
            "failed": 1,
        })
    );
    let text = document.to_string();
    assert!(!text.contains(&open) && !text.contains("secret-example"));

    // Off, the document is zeros and the table is not read.
    let (_, _, disabled) = status_document(&pool, false).await;
    assert_eq!(
        disabled,
        serde_json::json!({
            "enabled": false,
            "open": 0,
            "oldestOpenAgeSeconds": 0,
            "awaitingVerification": 0,
            "failed": 0,
        })
    );
}

#[tokio::test]
async fn a_manifest_without_an_exit_code_is_no_answer_and_the_address_is_checked() {
    let cdn = cdn::fake::Fake::start().await;
    let reader = cdn::Cdn::with_client(crate::http::Outbound::for_tests(), &cdn.origin);
    // The converter always writes `exitCode`; a body without it is not read as a result.
    cdn.answer(
        "bafynocode",
        "mac",
        200,
        r#"{"version":"v1","files":["dcl"]}"#,
    );
    assert!(matches!(
        reader.seen("bafynocode", now()).await,
        Seen::Unknown(_)
    ));
    cdn.publish("bafynocode", "mac", 0);
    cdn.publish("bafynocode", "windows", 0);
    assert_eq!(reader.seen("bafynocode", now()).await, Seen::Converted);

    for bad in [
        "",
        "ab-cdn.example.org",
        "ftp://cdn.example.org",
        "file:///etc",
        "http://localhost:9",
        "http://127.0.0.1/",
        "https://cdn/",
        "https://user:pass@cdn.example.org",
        "https://cdn.example.org/?a=1",
        "https://cdn.example.org/#part",
    ] {
        assert!(cdn::Cdn::new(bad).is_err(), "{bad}");
    }
    assert!(cdn::Cdn::new("https://cdn.example.org/").is_ok());
}

#[tokio::test]
async fn an_oversized_body_and_a_redirect_are_no_answer() {
    let cdn = cdn::fake::Fake::start().await;
    let reader = cdn::Cdn::with_client(crate::http::Outbound::for_tests(), &cdn.origin);
    cdn.answer("bafybig", "mac", 200, &"x".repeat((4 << 20) + 1));
    assert!(matches!(
        reader.seen("bafybig", now()).await,
        Seen::Unknown(_)
    ));
    cdn.answer("bafymoved", "mac", 302, "");
    assert!(matches!(
        reader.seen("bafymoved", now()).await,
        Seen::Unknown(_)
    ));
}

#[tokio::test]
async fn a_sent_row_without_a_send_time_ages_out_from_its_queueing() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let cdn = cdn::fake::Fake::start().await;
    cdn.fall_back_to(503);
    let worker = with_cdn(worker(&pool, "http://127.0.0.1:1"), &cdn.origin);
    let entity = id("bafynosendtime");
    queue_active(&pool, &entity).await;
    set_status(&pool, &entity, "sent").await;
    sqlx::query(
        "UPDATE ops.abgen_conversion SET sends = 1, \
         queued_at = timezone('UTC', now()) - interval '200 minutes', \
         next_attempt_at = timezone('UTC', now()) - interval '1 second' WHERE entity_id = $1",
    )
    .bind(&entity)
    .execute(&pool)
    .await
    .unwrap();
    worker.verify_due(&CancellationToken::new()).await.unwrap();
    // The send had one send left to spend, and the unreadable result still ends the row.
    let (status, _, sends, _, error) = verification(&pool, &entity).await;
    assert_eq!((status.as_str(), sends), ("failed", 1));
    assert_eq!(
        error.as_deref(),
        Some("the result could not be read 3 hours after send 1")
    );
}

#[tokio::test]
async fn a_status_query_that_fails_answers_503_without_caching() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    pool.close().await;
    let (status, cache, document) = status_document(&pool, true).await;
    assert_eq!(status, axum::http::StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(cache, "no-store");
    assert_eq!(document, serde_json::json!({ "error": "unavailable" }));
}

#[tokio::test]
async fn the_cdn_reader_asks_for_the_last_platform_first_and_for_both_when_it_is_there() {
    let cdn = cdn::fake::Fake::start().await;
    let reader = cdn::Cdn::with_client(
        crate::http::Outbound::for_tests(),
        &format!("{}/", cdn.origin),
    );
    assert_eq!(reader.seen("bafyreader", now()).await, Seen::Absent);
    assert_eq!(cdn.hits(), 1);
    cdn.publish("bafyreader", "mac", 0);
    assert_eq!(reader.seen("bafyreader", now()).await, Seen::Absent);
    cdn.publish("bafyreader", "windows", 0);
    assert_eq!(reader.seen("bafyreader", now()).await, Seen::Converted);
    cdn.fall_back_to(403);
    assert_eq!(reader.seen("bafyother", now()).await, Seen::Absent);
    cdn.fall_back_to(500);
    assert!(matches!(
        reader.seen("bafyother", now()).await,
        Seen::Unknown(_)
    ));
    assert!(matches!(
        reader.seen("../etc", now()).await,
        Seen::Unknown(_)
    ));
}
