//! Private, read-only decisions for Sites' opt-in external catalogue. The
//! configured Polygon publication and local moderation remain authoritative.
//! No item, active deployment or blob has to have been imported here.

use std::collections::HashSet;
use std::time::Duration;

use axum::{Json, extract::State, http::StatusCode};
use serde::{Deserialize, Serialize};

use super::{MarketplaceState, SharedState, catalogue, chain_walk::ChainNet};
use crate::content::{denylist, entity};
use crate::db::read_scope;

pub(super) const PATH: &str = "/internal/shop/catalog-preview-policy";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Item {
    urn: String,
    entity_id: String,
    hashes: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Request {
    items: Vec<Item>,
}

#[derive(Serialize)]
pub(super) struct Reply {
    allowed: Vec<bool>,
}

// Only the fixed mannequin used by Sites can bypass collection approval.
// Its body and clothing still pass the same content checks.
fn mannequin(pointer: &str) -> bool {
    matches!(
        pointer.strip_prefix("urn:decentraland:off-chain:base-avatars:"),
        Some(
            "basemale"
                | "basefemale"
                | "casual_hair_01"
                | "standard_hair"
                | "green_hoodie"
                | "f_sweater"
                | "brown_pants"
                | "f_jeans"
                | "sneakers"
                | "bun_shoes"
                | "eyebrows_00"
                | "f_eyebrows_00"
                | "mouth_00"
                | "f_mouth_00"
                | "eyes_00"
                | "f_eyes_00"
        )
    )
}

fn collection(pointer: &str) -> Option<&str> {
    let (address, id) = pointer
        .strip_prefix("urn:decentraland:matic:collections-v2:")?
        .split_once(':')?;
    (address.len() == 42
        && address
            .strip_prefix("0x")?
            .bytes()
            .all(|b| b.is_ascii_hexdigit())
        && id.len() <= 78
        && (id == "0" || !id.starts_with('0'))
        && id.bytes().all(|b| b.is_ascii_digit())
        && !id.is_empty()
        && alloy_primitives::U256::from_str_radix(id, 10).is_ok())
    .then_some(address)
}

fn cid(value: &str) -> bool {
    entity::is_ipfs_v1(value)
        || (entity::is_ipfs_v2(value)
            && value.starts_with("baf")
            && value
                .bytes()
                .all(|b| b.is_ascii_lowercase() || (b'2'..=b'7').contains(&b)))
}

pub(super) async fn policy(
    State(state): State<SharedState>,
    Json(mut request): Json<Request>,
) -> Result<Json<Reply>, StatusCode> {
    if request.items.is_empty()
        || request.items.len() > 48
        || request
            .items
            .iter()
            .any(|i| i.hashes.len() > 64 || i.urn.len() > 512)
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    for item in &mut request.items {
        item.urn.make_ascii_lowercase();
    }
    // As on Storage's byte routes, include waiting for a pool slot in the
    // five-second limit. The server statement bound survives cancellation.
    let allowed = tokio::time::timeout(Duration::from_secs(5), decisions(&state, &request.items))
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
        .map_err(|err| {
            tracing::warn!(error = ?err, "catalogue preview policy unavailable");
            StatusCode::SERVICE_UNAVAILABLE
        })?;
    Ok(Json(Reply { allowed }))
}

async fn decisions(state: &MarketplaceState, items: &[Item]) -> anyhow::Result<Vec<bool>> {
    let pointers: Vec<_> = items.iter().map(|i| i.urn.as_str()).collect();
    let contracts: Vec<_> = pointers.iter().filter_map(|p| collection(p)).collect();
    let ids: Vec<_> = items
        .iter()
        .flat_map(|i| std::iter::once(&i.entity_id).chain(&i.hashes))
        .map(String::as_str)
        .collect();

    let mut tx = state.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await?;
    // The pool applies the Shop read scope. Tighten it for moderation before
    // the first catalogue query, without extending a shorter request bound.
    let bound = read_scope::statement_bound().min(Duration::from_secs(2));
    catalogue::limit_statement_to(&mut tx, tokio::time::Instant::now() + bound).await?;
    let mut approved = HashSet::new();
    if !contracts.is_empty() {
        anyhow::ensure!(
            state.settings.catalogue_chain(ChainNet::Matic) == Some(137),
            "Polygon mainnet required"
        );
        catalogue::require_collections_on(&mut tx, state, ChainNet::Matic, chrono::Utc::now())
            .await
            .map_err(|_| anyhow::anyhow!("unpublished Polygon catalogue"))?;
        approved.extend(
            sqlx::query_scalar::<_, String>(
                "SELECT contract_address FROM shop.collections
              WHERE network = 'matic' AND chain_id = 137 AND is_approved
                AND contract_address = ANY($1)",
            )
            .bind(&contracts)
            .fetch_all(&mut *tx)
            .await?,
        );
    }

    // Return the matching IDs, since a single denial must not hide other
    // entries in the batch. See DATABASE.md, "Replica display projections
    // and blob authority", for the shared Storage predicates.
    // As in Denylist::denies_pointer, only the operator denies pointers.
    // Remote sources deny exact entity and file IDs, even before reload.
    let blocked: HashSet<String> = read_scope::named(
        "catalog_preview.moderation",
        sqlx::query_scalar(
            "SELECT id FROM content.denylist WHERE id = ANY($1)
         UNION ALL SELECT lower(id) FROM content.denylist WHERE lower(id) = ANY($2)
         UNION ALL SELECT id FROM content.denylist_remote WHERE id = ANY($1)
         UNION ALL SELECT hash FROM camera_reel.withheld_blobs WHERE hash = ANY($1)
         UNION ALL SELECT entity_id FROM content.local_entities
             WHERE tombstoned_at IS NOT NULL AND entity_id = ANY($1)",
        )
        .bind(&ids)
        .bind(&pointers)
        .fetch_all(&mut *tx),
    )
    .await?
    .into_iter()
    .collect();
    tx.commit().await?;
    Ok(items
        .iter()
        .map(|item| {
            (mannequin(&item.urn) || collection(&item.urn).is_some_and(|c| approved.contains(c)))
                && !blocked.contains(&item.urn)
                && cid(&item.entity_id)
                && !blocked.contains(&item.entity_id)
                && !item.hashes.is_empty()
                && item.hashes.iter().all(|h| cid(h) && !blocked.contains(h))
                && denylist::refusal_of(
                    &item.entity_id,
                    item.hashes.iter().map(String::as_str),
                    std::slice::from_ref(&item.urn),
                    &state.denylist,
                )
                .is_none()
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use axum::{body::Body, http::Request as HttpRequest};
    use serde_json::{Value, json};
    use std::sync::Arc;
    use tower::ServiceExt;

    use super::*;
    use crate::market::{
        Settings, graph::Network, mirrors::collections, router, tests::support::OwnDb,
    };

    const CONTRACT: &str = "0xabbc000000000000000000000000000000000001";
    const OTHER: &str = "0xabbc000000000000000000000000000000000002";

    fn fixture(urn: &str) -> Value {
        json!({"urn":urn,"entityId":format!("baf{}", "a".repeat(56)), "hashes":[format!("baf{}", "b".repeat(56))]})
    }

    async fn post(state: &SharedState, items: Vec<Value>) -> (StatusCode, Value) {
        let response = router(state.clone())
            .oneshot(
                HttpRequest::post("/internal/shop/catalog-preview-policy")
                    .header("content-type", "application/json")
                    .body(Body::from(json!({"items": items}).to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = response.status();
        let body = axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap();
        (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
    }

    async fn publish(pool: &sqlx::PgPool, rows: &[Value]) {
        collections::upsert(pool, Network::Matic, 137, false, rows)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO shop.mirror_state (mirror, network, source_url, last_complete_pass_at)
            VALUES ('collections', 'matic', 'test', timezone('UTC', now()))",
        )
        .execute(pool)
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn bounds_and_outage_fail_closed() {
        let state = crate::market::tests::support::state_without_db();
        let mut body = fixture("urn:decentraland:off-chain:base-avatars:BaseMale");
        assert_eq!(
            post(&state, vec![body.clone(); 49]).await.0,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            post(&state, vec![body.clone()]).await.0,
            StatusCode::SERVICE_UNAVAILABLE
        );
        body["hashes"] = json!(vec!["x"; 65]);
        assert_eq!(post(&state, vec![body]).await.0, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn a_blocked_moderation_read_fails_closed_and_recovers() {
        let Some(db) = OwnDb::create("preview_timeout").await else {
            return;
        };
        let state = Arc::new(MarketplaceState::new(
            db.pool.clone(),
            crate::http::Outbound::for_tests(),
            Settings::for_tests(),
        ));
        let body = fixture("urn:decentraland:off-chain:base-avatars:BaseMale");
        let mut lock = db.pool.begin().await.unwrap();
        sqlx::query("LOCK TABLE camera_reel.withheld_blobs IN ACCESS EXCLUSIVE MODE")
            .execute(&mut *lock)
            .await
            .unwrap();
        let response =
            tokio::time::timeout(Duration::from_secs(4), post(&state, vec![body.clone()]))
                .await
                .expect("the database should cancel before the five-second client timeout");
        assert_eq!(response.0, StatusCode::SERVICE_UNAVAILABLE);
        lock.rollback().await.unwrap();
        assert_eq!(post(&state, vec![body]).await.1, json!({"allowed":[true]}));
        db.drop().await;
    }

    #[tokio::test]
    async fn remote_entries_deny_exact_ids_but_only_operators_deny_pointers() {
        let Some(db) = OwnDb::create("preview_remote").await else {
            return;
        };
        let state = Arc::new(MarketplaceState::new(
            db.pool.clone(),
            crate::http::Outbound::for_tests(),
            Settings::for_tests(),
        ));
        let urn = "urn:decentraland:off-chain:base-avatars:BaseMale";
        let item = fixture(urn);
        let source = "https://moderation.example/denylist";
        let pointer = urn.to_ascii_lowercase();
        denylist::store_remote(&db.pool, source, std::slice::from_ref(&pointer), None)
            .await
            .unwrap();
        assert_eq!(
            post(&state, vec![item.clone()]).await.1,
            json!({"allowed":[true]})
        );
        state.denylist.set_remote(source, [pointer]);
        assert_eq!(
            post(&state, vec![item.clone()]).await.1,
            json!({"allowed":[true]})
        );
        denylist::add(&db.pool, urn, "test").await.unwrap();
        assert_eq!(
            post(&state, vec![item.clone()]).await.1,
            json!({"allowed":[false]})
        );
        denylist::remove(&db.pool, urn).await.unwrap();

        // Another replica updates the durable list while this one still
        // holds the original pointer-shaped entry.
        for id in [&item["entityId"], &item["hashes"][0]] {
            denylist::store_remote(&db.pool, source, &[id.as_str().unwrap().to_owned()], None)
                .await
                .unwrap();
            assert_eq!(
                post(&state, vec![item.clone()]).await.1,
                json!({"allowed":[false]})
            );
        }
        denylist::store_remote(&db.pool, source, &[], None)
            .await
            .unwrap();
        assert_eq!(post(&state, vec![item]).await.1, json!({"allowed":[true]}));
        db.drop().await;
    }

    #[tokio::test]
    async fn approved_collection_without_assets_still_applies_local_moderation() {
        let Some(db) = OwnDb::create("preview_policy").await else {
            return;
        };
        let state = Arc::new(MarketplaceState::new(
            db.pool.clone(),
            crate::http::Outbound::for_tests(),
            Settings::for_tests(),
        ));
        let urn = format!("urn:decentraland:matic:collections-v2:{CONTRACT}:0");
        let item = fixture(&urn);
        let body = fixture("urn:decentraland:off-chain:base-avatars:BaseFemale");
        assert_eq!(
            post(&state, vec![item.clone()]).await.0,
            StatusCode::SERVICE_UNAVAILABLE
        );
        assert_eq!(
            post(&state, vec![body.clone()]).await.1,
            json!({"allowed":[true]})
        );
        publish(
            &db.pool,
            &[
                collections::fixture(CONTRACT, "Approved", CONTRACT, true),
                collections::fixture(OTHER, "Unapproved", OTHER, false),
            ],
        )
        .await;

        // The same Polygon approval must never authorize a testnet reader.
        let testnet = Arc::new(MarketplaceState::new(
            db.pool.clone(),
            crate::http::Outbound::for_tests(),
            Settings {
                eth_network: "sepolia".to_owned(),
                ..Settings::for_tests()
            },
        ));
        assert_eq!(
            post(&testnet, vec![item.clone()]).await.0,
            StatusCode::SERVICE_UNAVAILABLE
        );

        let batch = vec![
            item.clone(),
            fixture(&urn.replace(CONTRACT, OTHER)),
            body.clone(),
            fixture(&urn.replace("abbc", "abcd")),
            fixture(&format!("{urn}:extra")),
            fixture("urn:decentraland:off-chain:base-avatars:BaseFemale2"),
            fixture(&urn.replace("matic", "ethereum")),
        ];
        assert_eq!(
            post(&state, batch).await,
            (
                StatusCode::OK,
                json!({"allowed":[true,false,true,false,false,false,false]})
            )
        );

        // Durable edits have to take effect before this process's next reload.
        for id in [
            urn.to_ascii_uppercase(),
            item["entityId"].as_str().unwrap().to_owned(),
            item["hashes"][0].as_str().unwrap().to_owned(),
        ] {
            denylist::add(&db.pool, &id, "test").await.unwrap();
            assert_eq!(
                post(&state, vec![item.clone()]).await.1,
                json!({"allowed":[false]})
            );
            denylist::remove(&db.pool, &id).await.unwrap();
        }
        state
            .denylist
            .set_remote("test", [item["hashes"][0].as_str().unwrap().to_owned()]);
        assert_eq!(
            post(&state, vec![item.clone(), body.clone()]).await.1,
            json!({"allowed":[false,false]})
        );
        state.denylist.set_remote("test", Vec::<String>::new());
        assert_eq!(
            post(&state, vec![item.clone()]).await.1,
            json!({"allowed":[true]})
        );
        // A warm preview must see a revoked approval immediately.
        sqlx::query("UPDATE shop.collections SET is_approved = false WHERE contract_address = $1")
            .bind(CONTRACT)
            .execute(&db.pool)
            .await
            .unwrap();
        assert_eq!(
            post(&state, vec![item.clone(), body.clone()]).await.1,
            json!({"allowed":[false,true]})
        );
        sqlx::query("INSERT INTO content.local_entities (entity_id, signer, tombstoned_at) VALUES ($1, 'test', timezone('UTC', now()))")
            .bind(item["entityId"].as_str().unwrap()).execute(&db.pool).await.unwrap();
        assert_eq!(
            post(&state, vec![item, body]).await.1,
            json!({"allowed":[false,false]})
        );
        db.drop().await;
    }
}
