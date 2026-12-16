//! `builder.items.sent_files` of a standard collection's items: which saves
//! record the files an item held before an unsent change, and which requests
//! send that change to review.

use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use super::review_flow::{
    CURATOR_KEY, STRANGER_KEY, flow_node, newest, post, reject_as_curator, rejected_by_validator,
    set_flags,
};
use super::support::{
    FakeCommittee, OWNER_KEY, address, backend_pid, blocked_by, call, contents_of, saved_item,
    unique, upload,
};
use super::validator::{
    Node, advance, claim, collection_curation, contract_of, copy_holds, draft, publish, published,
    resave, result_of, verdict,
};

fn hash(name: &str) -> String {
    dcl_auth::hash_bytes_v1(name.as_bytes())
}

/// The owner saves `item` naming each `(file, content)`.
async fn save(node: &Node, collection: Uuid, item: Uuid, files: &[(&str, &str)]) {
    let contents: serde_json::Map<String, Value> = files
        .iter()
        .map(|(file, content)| (file.to_string(), hash(content).into()))
        .collect();
    saved_item(
        &node.state.items,
        &address(OWNER_KEY),
        &json!({ "id": item, "name": "Hat", "collection_id": collection, "rarity": "common", "contents": contents }),
    )
    .await;
}

/// The stored set, sorted; `None` while the item has no unsent file change.
pub(super) async fn sent_files(pool: &PgPool, item: Uuid) -> Option<Vec<String>> {
    let files: Option<Vec<String>> =
        sqlx::query_scalar("SELECT sent_files FROM builder.items WHERE id = $1")
            .bind(item)
            .fetch_one(pool)
            .await
            .unwrap();
    files.map(|mut files| {
        files.sort();
        files
    })
}

fn set(contents: &[&str]) -> Option<Vec<String>> {
    let mut hashes: Vec<String> = contents.iter().map(|c| hash(c)).collect();
    hashes.sort();
    Some(hashes)
}

/// A new newest curation, after the last one.
async fn curated(node: &Node, collection: Uuid, status: &str) {
    advance(chrono::Duration::seconds(1));
    collection_curation(&node.pool, collection, status).await;
}

/// An approved collection whose one item changed a file nobody sent.
async fn changed(node: &Node, name: &str) -> (Uuid, Uuid) {
    let (id, items) = published(node, name, 1).await;
    curated(node, id, "approved").await;
    resave(node, id, items[0], 0, &unique("unsent")).await;
    assert!(sent_files(&node.pool, items[0]).await.is_some(), "{name}");
    (id, items[0])
}

/// Ends the open automated reviews, so a submission opens its own and a
/// claim takes the next one.
async fn settle_validations(pool: &PgPool) {
    sqlx::query(
        "UPDATE builder.validation_requests SET settled_at = created_at, outcome = 'superseded' \
         WHERE settled_at IS NULL",
    )
    .execute(pool)
    .await
    .unwrap();
}

async fn patch(node: &Node, key: &str, id: Uuid, status: &str) -> (u16, Value) {
    call(
        &node.app,
        Some(key),
        "PATCH",
        &format!("/v1/collections/{id}/curation"),
        Some(json!({ "curation": { "status": status } })),
    )
    .await
}

#[tokio::test]
async fn the_first_unsent_change_keeps_the_files_it_replaced_until_the_next_send() {
    let Some(node) = flow_node().await else {
        return;
    };
    let (id, items) = draft(&node, "Settled", 1).await;
    let item = items[0];
    save(&node, id, item, &[("model.glb", "a"), ("texture.png", "t")]).await;
    assert_eq!(sent_files(&node.pool, item).await, None, "a draft");
    assert_eq!(publish(&node, id, 1).await.0, 200);
    assert_eq!(sent_files(&node.pool, item).await, None, "published");
    save(&node, id, item, &[("model.glb", "b"), ("texture.png", "t")]).await;
    assert_eq!(
        sent_files(&node.pool, item).await,
        None,
        "its first review is open"
    );

    for settled in ["approved", "rejected"] {
        curated(&node, id, settled).await;
        save(
            &node,
            id,
            item,
            &[("renamed.glb", "b"), ("texture.png", "t")],
        )
        .await;
        assert_eq!(sent_files(&node.pool, item).await, None, "the same files");
        save(&node, id, item, &[("model.glb", "c"), ("texture.png", "t")]).await;
        assert_eq!(
            sent_files(&node.pool, item).await,
            set(&["b", "t"]),
            "{settled}"
        );
        save(&node, id, item, &[("model.glb", "d")]).await;
        assert_eq!(
            sent_files(&node.pool, item).await,
            set(&["b", "t"]),
            "a second unsent change adds nothing"
        );
        save(&node, id, item, &[("model.glb", "b"), ("texture.png", "t")]).await;
        assert_eq!(
            sent_files(&node.pool, item).await,
            set(&["b", "t"]),
            "undone: every file it names is in the set"
        );
        curated(&node, id, "pending").await;
        save(&node, id, item, &[("model.glb", "e"), ("texture.png", "t")]).await;
        assert_eq!(
            sent_files(&node.pool, item).await,
            None,
            "a save under an open review is part of it"
        );
        save(&node, id, item, &[("model.glb", "b"), ("texture.png", "t")]).await;
    }
}

#[tokio::test]
async fn a_collection_approved_on_chain_with_no_curation_is_settled() {
    let Some(node) = flow_node().await else {
        return;
    };
    let (id, items) = published(&node, "Chain approved", 1).await;
    copy_holds(&node.pool, &contract_of(&node.pool, id).await, &[]).await;
    save(&node, id, items[0], &[("model.glb", "a")]).await;
    let first = sent_files(&node.pool, items[0]).await;
    assert_eq!(
        first.as_ref().map(Vec::len),
        Some(3),
        "the model, the thumbnail and the video it was published with"
    );
    sqlx::query("UPDATE shop.collections SET is_approved = false")
        .execute(&node.pool)
        .await
        .unwrap();
    save(&node, id, items[0], &[("model.glb", "b")]).await;
    assert_eq!(sent_files(&node.pool, items[0]).await, None);
}

#[tokio::test]
async fn the_kept_video_is_one_of_the_files_an_unsent_change_keeps() {
    let Some(node) = flow_node().await else {
        return;
    };
    let (id, items) = published(&node, "Smart", 1).await;
    let item = items[0];
    save(&node, id, item, &[("game.js", "js"), ("video.mp4", "v2")]).await;
    sqlx::query("UPDATE builder.items SET video = $2, video_named_by = $3 WHERE id = $1")
        .bind(item)
        .bind(hash("v1"))
        .bind(address(OWNER_KEY))
        .execute(&node.pool)
        .await
        .unwrap();
    curated(&node, id, "approved").await;
    save(&node, id, item, &[("game.js", "js"), ("video.mp4", "v3")]).await;
    assert_eq!(sent_files(&node.pool, item).await, set(&["js", "v1", "v2"]));
}

#[tokio::test]
async fn every_request_of_a_role_holder_that_opens_a_review_sends_the_change() {
    let Some(node) = flow_node().await else {
        return;
    };
    for (flow, from) in [
        (true, "approved"),
        (true, "rejected"),
        (false, "approved"),
        (false, "rejected"),
    ] {
        set_flags(&node.pool, json!(flow)).await;
        let (id, item) = changed(&node, &format!("{from} {flow}")).await;
        settle_validations(&node.pool).await;
        curated(&node, id, from).await;
        let (status, body) = post(&node, OWNER_KEY, id, "curation", json!({})).await;
        assert_eq!(status, 200, "{from}, flow {flow}: {body}");
        assert_eq!(
            sent_files(&node.pool, item).await,
            None,
            "{from}, flow {flow}"
        );
    }

    set_flags(&node.pool, json!(true)).await;
    let (id, item) = changed(&node, "Appealed").await;
    curated(&node, id, "rejected").await;
    let (status, body) = post(
        &node,
        OWNER_KEY,
        id,
        "curation/appeal",
        json!({ "note": "please" }),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(sent_files(&node.pool, item).await, None, "an appeal");

    settle_validations(&node.pool).await;
    let (id, items) = rejected_by_validator(&node, "Retried", 2).await;
    resave(&node, id, items[1], 1, &unique("retried")).await;
    assert!(sent_files(&node.pool, items[1]).await.is_some());
    assert_eq!(sent_files(&node.pool, items[0]).await, None);
    advance(chrono::Duration::milliseconds(1));
    let (status, body) = post(&node, OWNER_KEY, id, "validations", json!({})).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(sent_files(&node.pool, items[1]).await, None, "a retry");
}

#[tokio::test]
async fn a_role_holder_on_the_committee_sends_by_its_role() {
    let Some(node) = flow_node().await else {
        return;
    };
    let app = FakeCommittee::with(&[&address(OWNER_KEY)]).published(&node.pool, node.app.clone());
    let node = Node { app, ..node };
    let (id, item) = changed(&node, "Both").await;
    curated(&node, id, "rejected").await;
    let (status, body) = patch(&node, OWNER_KEY, id, "approved").await;
    assert_eq!(status, 200, "{body}");
    assert!(
        sent_files(&node.pool, item).await.is_some(),
        "an approval sends nothing"
    );
    let (status, body) = patch(&node, OWNER_KEY, id, "pending").await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(sent_files(&node.pool, item).await, None);

    let (id, item) = changed(&node, "Assigned").await;
    let (status, body) = post(
        &node,
        OWNER_KEY,
        id,
        "curation",
        json!({ "curation": { "assignee": address(OWNER_KEY) } }),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(sent_files(&node.pool, item).await, None);
}

#[tokio::test]
async fn the_committee_and_the_validator_send_nothing() {
    let Some(node) = flow_node().await else {
        return;
    };
    let (id, item) = changed(&node, "Reopened").await;
    let held = sent_files(&node.pool, item).await;
    let (status, body) = post(&node, CURATOR_KEY, id, "curation", json!({})).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(newest(&node.pool, id).await.0, "pending");
    assert_eq!(sent_files(&node.pool, item).await, held, "a curator's POST");
    for status in ["rejected", "pending", "approved"] {
        let (answered, body) = patch(&node, CURATOR_KEY, id, status).await;
        assert_eq!(answered, 200, "{body}");
        assert_eq!(sent_files(&node.pool, item).await, held, "{status}");
    }
    patch(&node, CURATOR_KEY, id, "pending").await;
    resave(&node, id, item, 0, &unique("under the curator's review")).await;
    assert_eq!(
        sent_files(&node.pool, item).await,
        None,
        "the owner's next save joins the review the curator opened"
    );

    settle_validations(&node.pool).await;
    let (id, items) = rejected_by_validator(&node, "Validated", 1).await;
    let item = items[0];
    resave(&node, id, item, 0, &unique("unsent")).await;
    let held = sent_files(&node.pool, item).await;
    assert!(held.is_some());
    advance(chrono::Duration::milliseconds(1));
    let (status, _) = post(&node, OWNER_KEY, id, "validations", json!({})).await;
    assert_eq!(status, 200);
    let (_, claimed) = claim(&node).await;
    sqlx::query(
        "UPDATE builder.collection_curations SET status = 'rejected', reviewed_by = 'validator' \
         WHERE collection_id = $1",
    )
    .bind(id)
    .execute(&node.pool)
    .await
    .unwrap();
    sqlx::query("UPDATE builder.items SET sent_files = $2 WHERE id = $1")
        .bind(item)
        .bind(&held)
        .execute(&node.pool)
        .await
        .unwrap();
    assert_eq!(
        verdict(&node, id, &result_of(&claimed, "passed")).await.0,
        204
    );
    assert_eq!(newest(&node.pool, id).await.0, "pending");
    assert_eq!(sent_files(&node.pool, item).await, held, "a reopening pass");
}

#[tokio::test]
async fn a_submission_answered_without_a_new_review_sends_nothing() {
    let Some(node) = flow_node().await else {
        return;
    };
    let (id, items) = published(&node, "Answered", 1).await;
    let (_, claimed) = claim(&node).await;
    assert_eq!(
        verdict(&node, id, &result_of(&claimed, "rejected")).await.0,
        204
    );
    let held = vec![hash("before")];
    sqlx::query("UPDATE builder.items SET sent_files = $2 WHERE id = $1")
        .bind(items[0])
        .bind(&held)
        .execute(&node.pool)
        .await
        .unwrap();
    let (status, body) = post(&node, OWNER_KEY, id, "curation", json!({})).await;
    assert_eq!((status, &body["data"]["status"]), (200, &json!("rejected")));
    assert_eq!(sent_files(&node.pool, items[0]).await, Some(held));
}

#[tokio::test]
async fn a_save_waiting_for_a_submission_joins_the_review_it_opened() {
    let Some(node) = flow_node().await else {
        return;
    };
    let (id, items) = published(&node, "Racing", 1).await;
    curated(&node, id, "pending").await;
    reject_as_curator(&node, id).await;
    settle_validations(&node.pool).await;
    let mut holder = node.pool.begin().await.unwrap();
    let holding = backend_pid(&mut holder).await;
    sqlx::query("SELECT 1 FROM builder.collections WHERE id = $1 FOR UPDATE")
        .bind(id)
        .execute(&mut *holder)
        .await
        .unwrap();
    let body = unique("raced");
    let (sent, ()) = tokio::join!(post(&node, OWNER_KEY, id, "curation", json!({})), async {
        assert!(blocked_by(&node.state.items.pool().clone(), holding, 1).await);
        let saving = resave(&node, id, items[0], 0, &body);
        let release = async {
            assert!(blocked_by(&node.state.items.pool().clone(), holding, 2).await);
            holder.commit().await.unwrap();
        };
        tokio::join!(saving, release);
    });
    assert_eq!(sent.0, 200, "{}", sent.1);
    assert_eq!(newest(&node.pool, id).await.0, "pending");
    assert_eq!(sent_files(&node.pool, items[0]).await, None);
}

/// The owner's item naming each `(file, content)`, with the bytes uploaded
/// and `thumbnail.png` as its thumbnail.
async fn filled(node: &Node, collection: Uuid, item: Uuid, name: &str, files: &[(&str, &str)]) {
    let bytes: Vec<(&str, &[u8])> = files.iter().map(|(f, c)| (*f, c.as_bytes())).collect();
    let owner = address(OWNER_KEY);
    saved_item(
        &node.state.items,
        &owner,
        &json!({ "id": item, "name": name, "collection_id": collection, "rarity": "common",
                 "thumbnail": "thumbnail.png", "contents": contents_of(&bytes) }),
    )
    .await;
    let bodies: Vec<&[u8]> = bytes.iter().map(|(_, b)| *b).collect();
    upload(&node.state.items, &owner, item, &bodies)
        .await
        .unwrap();
}

/// What `key` gets for the file holding `content`.
async fn file_status(node: &Node, key: Option<&str>, content: &str) -> u16 {
    let path = format!("/v1/storage/contents/{}", hash(content));
    call(&node.app, key, "GET", &path, None).await.0
}

async fn kept_video(node: &Node, item: Uuid) -> Option<String> {
    sqlx::query_scalar("SELECT video FROM builder.items WHERE id = $1")
        .bind(item)
        .fetch_one(&node.pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn an_approval_pins_a_video_only_once_it_was_sent() {
    let Some(node) = flow_node().await else {
        return;
    };
    let smart = |video| {
        [
            ("model.glb", "m"),
            ("thumbnail.png", "t"),
            ("game.js", "js"),
            ("video.mp4", video),
        ]
    };
    let (id, items) = draft(&node, "Pinned", 1).await;
    let item = items[0];
    filled(&node, id, item, "Hat", &smart("v1")).await;
    assert_eq!(publish(&node, id, 1).await.0, 200);
    curated(&node, id, "pending").await;
    assert_eq!(patch(&node, CURATOR_KEY, id, "approved").await.0, 200);
    assert_eq!(kept_video(&node, item).await, Some(hash("v1")));

    filled(&node, id, item, "Hat", &smart("v2")).await;
    assert_eq!(file_status(&node, None, "v2").await, 404);
    advance(chrono::Duration::seconds(1));
    let (status, body) = post(&node, CURATOR_KEY, id, "curation", json!({})).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(patch(&node, CURATOR_KEY, id, "approved").await.0, 200);
    assert_eq!(kept_video(&node, item).await, Some(hash("v1")), "not sent");
    assert_eq!(file_status(&node, None, "v1").await, 200);
    assert_eq!(file_status(&node, None, "v2").await, 404);

    advance(chrono::Duration::seconds(1));
    let (status, body) = post(&node, OWNER_KEY, id, "curation", json!({})).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(file_status(&node, None, "v2").await, 200, "under review");
    assert_eq!(patch(&node, CURATOR_KEY, id, "approved").await.0, 200);
    assert_eq!(kept_video(&node, item).await, Some(hash("v2")), "sent");
}

#[tokio::test]
async fn an_unsent_change_hides_its_files_and_nothing_else() {
    let Some(node) = flow_node().await else {
        return;
    };
    let files = |model, texture, thumbnail| {
        [
            ("model.glb", model),
            ("texture.png", texture),
            ("thumbnail.png", thumbnail),
        ]
    };
    let (id, items) = draft(&node, "Hidden", 1).await;
    let item = items[0];
    filled(&node, id, item, "Hat", &files("m1", "x1", "t1")).await;
    assert_eq!(publish(&node, id, 1).await.0, 200);
    curated(&node, id, "approved").await;
    let chain_item: String =
        sqlx::query_scalar("SELECT blockchain_item_id FROM builder.items WHERE id = $1")
            .bind(item)
            .fetch_one(&node.pool)
            .await
            .unwrap();
    let contents_path = format!(
        "/v1/items/{}/{chain_item}/contents",
        contract_of(&node.pool, id).await
    );
    let owner = address(OWNER_KEY);
    let held = |pool| {
        let owner = owner.clone();
        async move {
            crate::access::unpublished(pool, &owner)
                .await
                .unwrap()
                .files
        }
    };
    let before = held(&node.pool).await;

    // What each step leaves flagged, and which files it keeps private.
    for (what, saved, flagged, private) in [
        (
            "the thumbnail alone",
            files("m1", "x1", "t2"),
            false,
            vec![],
        ),
        ("the model", files("m2", "x1", "t2"), true, vec!["m2"]),
        ("undone", files("m1", "x1", "t2"), false, vec![]),
        ("again", files("m2", "x2", "t2"), true, vec!["m2", "x2"]),
    ] {
        filled(&node, id, item, "Cap", &saved).await;
        for key in [OWNER_KEY, CURATOR_KEY, STRANGER_KEY] {
            let (status, body) = call(
                &node.app,
                Some(key),
                "GET",
                &format!("/v1/items/{item}"),
                None,
            )
            .await;
            assert_eq!(status, 200, "{what}: {body}");
            assert_eq!(body["data"]["name"], "Cap", "{what}");
            assert_eq!(
                body["data"].get("has_unsent_files"),
                flagged.then_some(&json!(true)),
                "{what}"
            );
        }
        let (_, contents) = call(&node.app, None, "GET", &contents_path, None).await;
        for (file, content) in saved {
            let hidden = private.contains(&content);
            let expected = if hidden { 404 } else { 200 };
            for key in [None, Some(CURATOR_KEY), Some(STRANGER_KEY)] {
                assert_eq!(
                    file_status(&node, key, content).await,
                    expected,
                    "{what}: {content}"
                );
            }
            assert_eq!(file_status(&node, Some(OWNER_KEY), content).await, 200);
            assert_eq!(
                contents["data"].get(file),
                (!hidden).then_some(&json!(hash(content))),
                "{what}: {contents}"
            );
        }
    }
    assert_eq!(
        held(&node.pool).await - before,
        2,
        "the unsent files count as drafts do"
    );

    settle_validations(&node.pool).await;
    advance(chrono::Duration::seconds(1));
    assert_eq!(
        post(&node, OWNER_KEY, id, "curation", json!({})).await.0,
        200
    );
    assert_eq!(file_status(&node, None, "m2").await, 200, "sent");
    let (_, body) = call(
        &node.app,
        Some(CURATOR_KEY),
        "GET",
        &format!("/v1/items/{item}"),
        None,
    )
    .await;
    assert_eq!(body["data"].get("has_unsent_files"), None);
}
