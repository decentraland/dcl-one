//! Scene reward programs: the admin rules over a program, the calendar, and
//! a grant paid, answered again and refused against the scratch database
//! (`CATALYST_TEST_DATABASE_URL`; without it the database test skips).

use chrono::{DateTime, NaiveDate, Utc};
use serde_json::{Map, Value, json};

use super::scene_rewards::*;
use crate::shared::authoritative_delegation::DelegationScope;

const DEPLOYER: &str = "0x00000000000000000000000000000000000000d1";
const OTHER: &str = "0x00000000000000000000000000000000000000d2";

fn object(value: Value) -> Map<String, Value> {
    value.as_object().unwrap().clone()
}

fn world_program() -> Program {
    let mut program = parse_new_program(
        &object(json!({
            "studioId": "0b5f1b1e-6a59-4c4f-9a3e-2f5d3c1b7e01",
            "name": "Daily quest",
            "world": "Quest.dcl.eth",
            "parcel": "0,-01",
            "deployers": [DEPLOYER.to_uppercase().replace("0X", "0x")],
            "creditsPerReward": 5,
            "ceilingCredits": 100,
        })),
        "0xadmin",
    )
    .unwrap();
    program.id = "p".into();
    program
}

fn genesis_program() -> Program {
    let mut program = world_program();
    program.world = GENESIS.into();
    program.requires_name = true;
    program
}

fn at(rfc3339: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(rfc3339)
        .unwrap()
        .with_timezone(&Utc)
}

#[test]
fn a_new_program_is_paused_canonical_and_refuses_unknown_fields() {
    let program = world_program();
    assert_eq!(program.world, "quest.dcl.eth");
    assert_eq!(program.base_parcel, "0,-1");
    assert_eq!(program.deployers, vec![DEPLOYER.to_string()]);
    assert_eq!(program.usd_cents_per_reward, 50);
    assert_eq!(program.ceiling_cents, 1000);
    assert_eq!((program.status.as_str(), program.revision), ("paused", 1));
    assert!(!program.requires_name);

    let body = |extra: Value| {
        let mut b = object(json!({
            "studioId": "0b5f1b1e-6a59-4c4f-9a3e-2f5d3c1b7e01", "name": "x", "world": "main",
            "parcel": "1,1", "creditsPerReward": 1, "ceilingCredits": 1,
        }));
        b.extend(object(extra));
        parse_new_program(&b, "0xadmin")
    };
    assert!(
        body(json!({})).unwrap().requires_name,
        "Genesis City requires a NAME by default"
    );
    for bad in [
        json!({ "status": "active" }),
        json!({ "world": "plain.eth" }),
        json!({ "ceilingCredits": 0 }),
        json!({ "creditsPerReward": 1001 }),
        json!({ "deployers": ["0x0000000000000000000000000000000000000000"] }),
        json!({ "calendar": { "start": "2026-12-01", "days": 24, "door": 1 } }),
    ] {
        assert!(
            matches!(body(bad.clone()), Err(ProgramError::Invalid(_))),
            "{bad}"
        );
    }
}

#[test]
fn an_update_bumps_the_revision_and_a_new_pin_pauses_and_clears_the_approval() {
    let mut program = genesis_program();
    program.denylist = vec![OTHER.into()];
    apply_approval(
        &mut program,
        &object(json!({
            "expectedRevision": 1, "parcel": "0,-1", "deployers": [DEPLOYER], "parcels": ["0,-1", "0,-2"],
            "denylist": [OTHER], "requiresName": true, "validatorProfile": VALIDATOR_PROFILE,
        })),
        "0xadmin",
        1,
    )
    .unwrap();
    assert!(program.approval_describes());
    assert_eq!(
        program.approval.as_ref().unwrap().parcels,
        vec!["0,-2", "0,-1"]
    );
    apply_status(
        &mut program,
        &object(json!({ "status": "active", "expectedRevision": 2 })),
    )
    .unwrap();
    assert_eq!((program.status.as_str(), program.revision), ("active", 3));

    // The same deployers in another case and a new name keep both.
    apply_update(
        &mut program,
        &object(json!({ "expectedRevision": 3, "name": "Renamed", "deployers": [DEPLOYER.to_uppercase().replace("0X", "0x")] })),
    )
    .unwrap();
    assert_eq!((program.status.as_str(), program.revision), ("active", 4));
    assert!(program.approval_describes());

    assert_eq!(
        apply_update(
            &mut program,
            &object(json!({ "expectedRevision": 3, "name": "Stale" }))
        ),
        Err(ProgramError::RevisionConflict(4))
    );
    apply_update(
        &mut program,
        &object(json!({ "expectedRevision": 4, "deployers": [DEPLOYER, OTHER] })),
    )
    .unwrap();
    assert_eq!(program.status, "paused");
    assert!(program.approval.is_none());
    assert_eq!(
        apply_status(
            &mut program,
            &object(json!({ "status": "active", "expectedRevision": 5 }))
        ),
        Err(ProgramError::GenesisApprovalRequired)
    );
    assert!(matches!(
        apply_update(
            &mut program,
            &object(json!({ "expectedRevision": 5, "status": "active" }))
        ),
        Err(ProgramError::Invalid(_))
    ));
}

#[test]
fn activation_needs_a_deployer_and_approval_needs_the_program_as_it_stands() {
    let mut program = world_program();
    program.deployers.clear();
    assert_eq!(
        apply_status(
            &mut program,
            &object(json!({ "status": "active", "expectedRevision": 1 }))
        ),
        Err(ProgramError::DeployersRequired)
    );
    let mut genesis = genesis_program();
    let approval = |deployers: Value| {
        object(json!({
            "expectedRevision": 1, "parcel": "0,-1", "deployers": deployers, "parcels": ["0,-1"],
            "denylist": [], "requiresName": true, "validatorProfile": VALIDATOR_PROFILE,
        }))
    };
    assert!(matches!(
        apply_approval(&mut genesis, &approval(json!([OTHER])), "a", 1),
        Err(ProgramError::Invalid(_))
    ));
    assert!(matches!(
        apply_approval(&mut program, &approval(json!([])), "a", 1),
        Err(ProgramError::Invalid(_))
    ));
    let mut body = approval(json!([DEPLOYER]));
    body.insert("sceneId".into(), json!("bafk"));
    assert!(matches!(
        apply_approval(&mut genesis, &body, "a", 1),
        Err(ProgramError::Invalid(_))
    ));
}

#[test]
fn a_calendar_door_is_payable_from_its_midnight_until_the_next_plus_grace() {
    let calendar = Calendar {
        start: NaiveDate::from_ymd_opt(2026, 12, 1).unwrap(),
        days: 24,
        grace_seconds: 900,
    };
    let door = NaiveDate::from_ymd_opt(2026, 12, 5);
    assert_eq!(
        calendar_door(&calendar, "2026-12-05", at("2026-12-05T00:00:00Z")),
        door
    );
    assert_eq!(
        calendar_door(&calendar, "2026-12-05", at("2026-12-06T00:14:59Z")),
        door
    );
    assert_eq!(
        calendar_door(&calendar, "2026-12-05", at("2026-12-06T00:15:00Z")),
        None
    );
    assert_eq!(
        calendar_door(&calendar, "2026-12-05", at("2026-12-04T23:59:59Z")),
        None
    );
    assert_eq!(
        calendar_door(&calendar, "2026-12-25", at("2026-12-25T10:00:00Z")),
        None
    );
    assert_eq!(
        calendar_door(&calendar, "2026-12-5", at("2026-12-05T10:00:00Z")),
        None
    );
}

#[test]
fn the_wallet_digest_ignores_order_case_and_repeats() {
    let a = wallet_set_digest(&[DEPLOYER.into(), OTHER.into()]);
    let b = wallet_set_digest(&[
        OTHER.to_uppercase().replace("0X", "0x"),
        DEPLOYER.into(),
        DEPLOYER.into(),
    ]);
    assert_eq!(a, b);
    assert_eq!(GrantRefusal::NotAuthorized.status(), 403);
    assert_eq!(GrantRefusal::BudgetExhausted.code(), "BUDGET_EXHAUSTED");
}

/// A world program pays once per outcome and player, answers a retry with
/// the same receipt, stops at the ceiling, and refuses a replaced scene.
#[tokio::test]
async fn a_world_grant_is_paid_once_and_bounded_by_the_ceiling() {
    let Some(pool) = crate::db::scratch::pool(8).await else {
        return;
    };
    let mut state = super::tests::grant_state(pool.clone(), Some(10_000));
    let root = crate::auth::wallet::Wallet::random().unwrap();
    let settings = &mut std::sync::Arc::get_mut(&mut state).unwrap().settings;
    settings.scene_rewards_enabled = true;
    settings.scene_rewards_trusted_roots = vec![root.address()];
    let credits = &state.credits;
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let world = format!("q{}.dcl.eth", &suffix[..12]);
    let studio: String = sqlx::query_scalar(
        "INSERT INTO credits.studios (name, created_by) VALUES ($1, 'test') RETURNING id::text",
    )
    .bind(format!("scene-rewards-{suffix}"))
    .fetch_one(&pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO credits.studio_budget_entries (studio_id, usd_cents, kind, created_by) VALUES ($1::uuid, 1000, 'deposit', 'test')")
        .bind(&studio)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO worlds.worlds (name) VALUES ($1)")
        .bind(&world)
        .execute(&pool)
        .await
        .unwrap();
    let deploy = |entity: &'static str, deployer: &'static str| {
        let (pool, world) = (pool.clone(), world.clone());
        async move {
            sqlx::query("DELETE FROM worlds.world_scenes WHERE world_name = $1")
                .bind(&world)
                .execute(&pool)
                .await
                .unwrap();
            sqlx::query(
                "INSERT INTO worlds.world_scenes (world_name, entity_id, deployment_auth_chain, entity, deployer, parcels, size) \
                 VALUES ($1, $2, '[]', $3, $4, ARRAY['0,0','0,1'], 1)",
            )
            .bind(&world)
            .bind(entity)
            .bind(json!({ "metadata": { "scene": { "base": "0,0", "parcels": ["0,0", "0,1"] } } }))
            .bind(deployer)
            .execute(&pool)
            .await
            .unwrap();
        }
    };
    deploy("bafkscene1", DEPLOYER).await;

    let mut program = parse_new_program(
        &object(json!({
            "studioId": studio, "name": "Quest", "world": world, "parcel": "0,0", "deployers": [DEPLOYER],
            "creditsPerReward": 4, "ceilingCredits": 8,
        })),
        "0xadmin",
    )
    .unwrap();
    program = credits.create_scene_reward_program(&program).await.unwrap();
    let id = program.id.clone();
    let ask = |scene: &str, outcome: &str, recipient: &str| GrantAsk {
        program_id: id.clone(),
        claim: DelegationScope {
            world: world.clone(),
            scene_id: scene.into(),
            parcel: "0,0".into(),
        },
        recipient: recipient.into(),
        outcome_id: outcome.into(),
        recipient_connected: true,
    };
    let now = Utc::now();
    let grant = |a: GrantAsk, enabled: bool| async move {
        match credits.prepare_scene_reward(a, enabled, now).await? {
            Prepare::Answered(paid) => Ok(paid),
            Prepare::Ready(prepared) => credits.pay_scene_reward(&prepared).await,
        }
    };
    let player = "0x00000000000000000000000000000000000000a1";

    assert_eq!(
        grant(ask("bafkscene1", "o1", player), true).await,
        Err(GrantRefusal::ProgramPaused)
    );
    credits
        .change_scene_reward_program(&id, "0xadmin", |p| {
            apply_status(
                p,
                &object(json!({ "status": "active", "expectedRevision": 1 })),
            )
        })
        .await
        .unwrap();
    assert_eq!(
        grant(ask("bafkscene1", "o1", player), false).await,
        Err(GrantRefusal::NotAvailable)
    );
    assert_eq!(
        grant(ask("bafkother", "o1", player), true).await,
        Err(GrantRefusal::NotAvailable)
    );
    let mut moved = ask("bafkscene1", "o1", player);
    moved.claim.parcel = "0,1".into();
    assert_eq!(grant(moved, true).await, Err(GrantRefusal::NotAuthorized));
    assert_eq!(
        grant(ask("bafkscene1", "o1", DEPLOYER), true).await,
        Err(GrantRefusal::RecipientNotEligible)
    );

    // Exercise the actual HTTP authentication and grant path with a freshly
    // minted authoritative claim and the exact request body hash.
    let app = super::tests::app(state.clone()).nest("/shop-api", super::shop_router(state.clone()));
    let body = json!({ "recipient": player, "outcomeId": "o1", "recipientConnected": true });
    let scope = ask("bafkscene1", "o1", player).claim;
    let path = format!("/credits/scene-rewards/programs/{id}/grants");
    let headers = delegated_grant_headers(&root, &scope, &path, &body);
    let mut changed = body.clone();
    changed["recipient"] = json!("0x00000000000000000000000000000000000000a9");
    let (status, _, response) =
        crate::outfits::testkit::send(&app, "POST", &path, headers.clone(), Some(changed)).await;
    assert_eq!(status, axum::http::StatusCode::FORBIDDEN, "{response}");
    let (status, _, response) =
        crate::outfits::testkit::send(&app, "POST", &path, headers, Some(body.clone())).await;
    assert_eq!(status, axum::http::StatusCode::CREATED, "{response}");
    let paid = Paid {
        replayed: response["replayed"].as_bool().unwrap(),
        receipt_id: response["receiptId"].as_str().unwrap().into(),
        usd_cents: response["usdCents"].as_i64().unwrap(),
    };
    let alias = format!("/shop-api/scene-rewards/programs/{id}/grants");
    let headers = delegated_grant_headers(&root, &scope, &alias, &body);
    let (status, _, response) =
        crate::outfits::testkit::send(&app, "POST", &alias, headers, Some(body)).await;
    assert_eq!(status, axum::http::StatusCode::OK, "{response}");
    assert_eq!(response["receiptId"], paid.receipt_id);
    assert_eq!(response["replayed"], true);
    assert!(!paid.replayed);
    assert_eq!(paid.usd_cents, 40);
    let again = grant(ask("bafkscene1", "o1", player), false).await.unwrap();
    assert_eq!(
        (again.replayed, again.receipt_id.as_str()),
        (true, paid.receipt_id.as_str())
    );
    assert_eq!(
        grant(ask("bafkscene1", "o2", player), true).await,
        Err(GrantRefusal::PlayerCapReached)
    );

    // A redeploy by a named deployer answers the receipt; one by another wallet is refused.
    deploy("bafkscene2", DEPLOYER).await;
    assert_eq!(
        grant(ask("bafkscene2", "o1", player), true)
            .await
            .unwrap()
            .receipt_id,
        paid.receipt_id
    );
    let second = "0x00000000000000000000000000000000000000a2";
    assert!(
        !grant(ask("bafkscene2", "o1", second), true)
            .await
            .unwrap()
            .replayed
    );
    let third = "0x00000000000000000000000000000000000000a3";
    assert_eq!(
        grant(ask("bafkscene2", "o1", third), true).await,
        Err(GrantRefusal::BudgetExhausted)
    );
    deploy("bafkscene3", OTHER).await;
    assert_eq!(
        grant(ask("bafkscene3", "o1", third), true).await,
        Err(GrantRefusal::NotAuthorized)
    );

    let program = credits.scene_reward_program(&id).await.unwrap().unwrap();
    assert_eq!(program.issued_cents, 80);
    let balance: i64 = sqlx::query_scalar("SELECT sum(usd_cents)::bigint FROM credits.studio_budget_entries WHERE studio_id = $1::uuid")
        .bind(&studio)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(balance, 920);
    let (receipts, total) = credits.scene_reward_receipts(&id, 50, 0).await.unwrap();
    assert_eq!(total, 2);
    assert_eq!(receipts[1]["paidAt"]["sceneId"], "bafkscene1");
}

/// Both writes use this test's database, including the deliberately failing
/// audit trigger. A missing audit record must never leave a changed program.
#[tokio::test]
async fn program_writes_and_their_audit_records_commit_together() {
    let Some(db) = crate::market::tests::support::OwnDb::create("scene_reward_audit").await else {
        return;
    };
    let pool = &db.pool;
    let credits = super::store::Credits::new(pool.clone());
    let mut program = world_program();
    sqlx::query("INSERT INTO credits.studios (id, name, created_by) VALUES ($1::uuid, 'audit-test', 'setup')")
        .bind(&program.studio_id).execute(pool).await.unwrap();
    program = credits.create_scene_reward_program(&program).await.unwrap();
    credits
        .change_scene_reward_program(&program.id, "token:operator", |p| {
            apply_status(
                p,
                &object(json!({ "status": "active", "expectedRevision": 1 })),
            )
        })
        .await
        .unwrap();
    let records: Vec<(String, String)> = sqlx::query_as(
        "SELECT actor, action FROM ops.admin_audit WHERE domain = 'credits' AND target = $1 ORDER BY id"
    ).bind(&program.id).fetch_all(pool).await.unwrap();
    assert_eq!(
        records,
        vec![
            ("0xadmin".into(), "scene_reward.program.create".into()),
            (
                "token:operator".into(),
                "scene_reward.program.change".into()
            ),
        ]
    );
    sqlx::raw_sql(
        "CREATE FUNCTION public.refuse_scene_audit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'audit unavailable'; END $$;
        CREATE TRIGGER refuse_scene_audit BEFORE INSERT ON ops.admin_audit
        FOR EACH ROW EXECUTE FUNCTION public.refuse_scene_audit();",
    )
    .execute(pool)
    .await
    .unwrap();
    assert!(
        credits
            .change_scene_reward_program(&program.id, "token:operator", |p| {
                apply_status(
                    p,
                    &object(json!({ "status": "paused", "expectedRevision": 2 })),
                )
            })
            .await
            .is_err()
    );
    let unchanged = credits
        .scene_reward_program(&program.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(unchanged.status, "active");
    assert_eq!(unchanged.revision, 2);
    program.name = "must-not-exist".into();
    assert!(credits.create_scene_reward_program(&program).await.is_err());
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM credits.scene_reward_programs WHERE name = 'must-not-exist'",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(count, 0);
    db.drop().await;
}

fn delegated_grant_headers(
    root: &crate::auth::wallet::Wallet,
    scope: &DelegationScope,
    path: &str,
    body: &Value,
) -> axum::http::HeaderMap {
    use crate::shared::authoritative_delegation::mint_credits_envelope;
    use crate::shared::signed_fetch::{
        AUTH_CHAIN_HEADER_PREFIX, AUTH_METADATA_HEADER, AUTH_TIMESTAMP_HEADER, build_payload_v6,
    };
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use sha2::{Digest as _, Sha256};
    let encoded = mint_credits_envelope(
        root,
        scope,
        "wire-test",
        std::time::Duration::from_secs(900),
        Utc::now(),
    )
    .unwrap();
    let envelope: Value = serde_json::from_slice(&STANDARD.decode(encoded).unwrap()).unwrap();
    let ephemeral = crate::auth::wallet::Wallet::from_hex(
        envelope["ephemeral"]["privateKey"].as_str().unwrap(),
    )
    .unwrap();
    let timestamp = Utc::now().timestamp_millis().to_string();
    let metadata = json!({
        "hashPayload": hex::encode(Sha256::digest(body.to_string().as_bytes())),
        "signer": "dcl:authoritative-server",
        "isGuest": false,
        "realmName": scope.world,
        "sceneId": scope.scene_id,
        "parcel": scope.parcel,
    })
    .to_string();
    let payload = build_payload_v6("post", path, &timestamp, &metadata);
    let chain = [
        crate::auth::AuthLink {
            link_type: crate::auth::AuthLinkType::SIGNER,
            payload: ephemeral.address(),
            signature: None,
        },
        crate::auth::AuthLink {
            link_type: crate::auth::AuthLinkType::EcdsaSignedEntity,
            signature: Some(ephemeral.sign_message(payload.as_bytes()).unwrap()),
            payload,
        },
    ];
    let mut headers = axum::http::HeaderMap::new();
    headers.insert(AUTH_TIMESTAMP_HEADER, timestamp.parse().unwrap());
    headers.insert(AUTH_METADATA_HEADER, metadata.parse().unwrap());
    headers.insert(
        "x-authoritative-scope",
        STANDARD
            .encode(envelope["scope"].to_string())
            .parse()
            .unwrap(),
    );
    for (index, link) in chain.iter().enumerate() {
        headers.insert(
            format!("{AUTH_CHAIN_HEADER_PREFIX}{index}")
                .parse::<axum::http::HeaderName>()
                .unwrap(),
            serde_json::to_string(link).unwrap().parse().unwrap(),
        );
    }
    headers
}
