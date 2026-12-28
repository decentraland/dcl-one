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

/// The stored set, sorted; `None` while the item has no unsent change.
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
        save(&node, id, item, &[("texture.png", "t"), ("model.glb", "b")]).await;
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
            "undone: the set stays, with every file it names"
        );
        curated(&node, id, "pending").await;
        save(&node, id, item, &[("model.glb", "x"), ("texture.png", "t")]).await;
        assert_eq!(
            sent_files(&node.pool, item).await,
            set(&["b", "t"]),
            "a save under a review someone else opened sends nothing"
        );
        let mut conn = node.pool.acquire().await.unwrap();
        crate::items::sent::collection_sent(&mut conn, id)
            .await
            .unwrap();
        drop(conn);
        save(&node, id, item, &[("model.glb", "e"), ("texture.png", "t")]).await;
        assert_eq!(
            sent_files(&node.pool, item).await,
            None,
            "a save under the review its creator asked for is part of it"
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
    assert_eq!(
        sent_files(&node.pool, items[0]).await,
        first,
        "a first review open again sends nothing"
    );
}

/// The unpublished uploads of the owner count a file nobody sent to review,
/// and no longer once it was sent.
#[tokio::test]
async fn an_unsent_file_counts_toward_its_uploaders_unpublished_uploads() {
    let Some(node) = flow_node().await else {
        return;
    };
    let files = |model| [("model.glb", model), ("thumbnail.png", "t")];
    let (id, items) = draft(&node, "Counted", 1).await;
    filled(&node, id, items[0], "Hat", &files("sent")).await;
    assert_eq!(publish(&node, id, 1).await.0, 200);
    curated(&node, id, "approved").await;
    let owner = address(OWNER_KEY);
    let count = async || {
        crate::access::unpublished(&node.pool, &owner)
            .await
            .unwrap()
            .files
    };
    let before = count().await;
    filled(&node, id, items[0], "Hat", &files("unsent")).await;
    assert_eq!(count().await, before + 1);
    settle_validations(&node.pool).await;
    advance(chrono::Duration::seconds(1));
    let (status, body) = post(&node, OWNER_KEY, id, "curation", json!({})).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(count().await, before);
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
        held,
        "the owner's next save keeps what they never sent"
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
async fn a_submission_answered_without_a_new_review_still_sends() {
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
    assert_eq!(sent_files(&node.pool, items[0]).await, None);
}

#[test]
fn data_saved_with_its_keys_in_another_order_is_unchanged() {
    let changed = |after: &str| {
        let before = r#"{"category":"hat","tags":["a"],"representations":[{"mainFile":"m","bodyShapes":["b"]}]}"#;
        crate::items::sent::data_changed(before, &serde_json::from_str(after).unwrap()).unwrap()
    };
    assert!(!changed(
        r#"{"representations":[{"bodyShapes":["b"],"mainFile":"m"}],"tags":["b"],"category":"hat"}"#
    ));
    assert!(changed(
        r#"{"category":"hat","tags":["a"],"representations":[{"mainFile":"n","bodyShapes":["b"]}]}"#
    ));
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
    // The rejection's Slack notice also waits for a held collection.
    node.state.notices.settled().await;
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

/// An item's fields as a test saves them.
fn hat(name: &str, description: &str, category: &str, tag: &str) -> Value {
    json!({
        "name": name, "description": description, "rarity": "common", "thumbnail": "thumbnail.png",
        "data": { "category": category, "tags": [tag] },
    })
}

/// The owner saves `item` as `fields` naming `files`, their bytes uploaded.
async fn write(node: &Node, collection: Uuid, item: Uuid, fields: &Value, files: &[(&str, &str)]) {
    let bytes: Vec<(&str, &[u8])> = files.iter().map(|(f, c)| (*f, c.as_bytes())).collect();
    let owner = address(OWNER_KEY);
    let mut body = fields.clone();
    body["id"] = json!(item);
    body["collection_id"] = json!(collection);
    body["contents"] = contents_of(&bytes);
    saved_item(&node.state.items, &owner, &body).await;
    let bodies: Vec<&[u8]> = bytes.iter().map(|(_, b)| *b).collect();
    upload(&node.state.items, &owner, item, &bodies)
        .await
        .unwrap();
}

async fn data(node: &Node, key: Option<&str>, path: &str) -> Value {
    let (status, body) = call(&node.app, key, "GET", path, None).await;
    assert_eq!(status, 200, "{path}: {body}");
    body["data"].clone()
}

/// The item as `key` reads it by itself and in its collection's items, and
/// the committee in every item.
async fn seen(node: &Node, key: &str, collection: Uuid, item: Uuid) -> Vec<Value> {
    let mut paths = vec![format!("/v1/collections/{collection}/items")];
    if key == CURATOR_KEY {
        paths.push("/v1/items".into());
    }
    let mut seen = vec![data(node, Some(key), &format!("/v1/items/{item}")).await];
    for path in paths {
        let items = data(node, Some(key), &path).await;
        let items = items.as_array().unwrap();
        seen.push(
            items
                .iter()
                .find(|i| i["id"] == json!(item))
                .unwrap()
                .clone(),
        );
    }
    seen
}

type Wears = [(&'static str, &'static str); 3];

fn wears(model: &'static str, texture: &'static str, thumbnail: &'static str) -> Wears {
    [
        ("model.glb", model),
        ("texture.png", texture),
        ("thumbnail.png", thumbnail),
    ]
}

const APPROVED_METRICS: &str =
    r#"{"triangles":7,"materials":1,"textures":1,"meshes":1,"bodies":1,"entities":1}"#;

/// A published collection whose one item the chain copy holds, saved as
/// `fields` naming `files`.
async fn on_chain(
    node: &Node,
    name: &str,
    fields: &Value,
    files: &[(&str, &str)],
) -> (Uuid, Uuid, String) {
    let (id, items) = draft(node, name, 1).await;
    write(node, id, items[0], fields, files).await;
    assert_eq!(publish(node, id, 1).await.0, 200);
    let contract = contract_of(&node.pool, id).await;
    copy_holds(&node.pool, &contract, &[(0, "approvedhash")]).await;
    let urn = format!("urn:decentraland:matic:collections-v2:{contract}:0");
    (id, items[0], urn)
}

#[tokio::test]
async fn who_cant_edit_an_item_reads_its_approved_version_whole_while_it_has_unsent_changes() {
    let Some(node) = flow_node().await else {
        return;
    };
    const MANAGER_KEY: &str = "0x9393939393939393939393939393939393939393939393939393939393939393";
    let approved = hat("Hat", "A hat", "hat", "old");
    let files = wears("m1", "x1", "t1");
    let (id, item, urn) = on_chain(&node, "Approved", &approved, &files).await;
    // The other reader holds the minter role, which edits nothing.
    sqlx::query("UPDATE shop.collections SET managers = ARRAY[$1], minters = ARRAY[$2]")
        .bind(address(MANAGER_KEY))
        .bind(address(STRANGER_KEY))
        .execute(&node.pool)
        .await
        .unwrap();
    curated(&node, id, "approved").await;
    let latest = data(&node, Some(OWNER_KEY), &format!("/v1/items/{item}")).await;
    let metrics: Value = serde_json::from_str(APPROVED_METRICS).unwrap();
    super::support::deployed(
        &node.state.items,
        &urn,
        json!({ "name": "Hat", "description": "A hat", "thumbnail": "thumbnail.png",
                "metrics": metrics, "data": latest["data"] }),
        &[
            ("model.glb", b"m1"),
            ("texture.png", b"x1"),
            ("thumbnail.png", b"t1"),
        ],
    )
    .await;
    let contents_path = format!("/v1/items/{}/0/contents", contract_of(&node.pool, id).await);

    for (what, saved, saved_files) in [
        ("the tags alone", hat("Hat", "A hat", "hat", "new"), files),
        (
            "the metrics, permissions and utility alone",
            {
                let mut fields = approved.clone();
                fields["metrics"] = json!({ "triangles": 9, "materials": 9, "textures": 9, "meshes": 9, "bodies": 9, "entities": 9 });
                fields["data"]["requiredPermissions"] = json!(["OPEN_EXTERNAL_LINK"]);
                fields["utility"] = json!("shines");
                fields
            },
            files,
        ),
    ] {
        write(&node, id, item, &saved, &saved_files).await;
        assert_eq!(sent_files(&node.pool, item).await, None, "{what}");
        for key in [OWNER_KEY, MANAGER_KEY, CURATOR_KEY, STRANGER_KEY] {
            for body in seen(&node, key, id, item).await {
                assert_eq!(body.get("unsent_changes"), None, "{what}");
                assert_eq!(body["data"]["tags"], saved["data"]["tags"], "{what}");
            }
        }
    }

    for (what, saved, saved_files) in [
        ("the name", hat("Secret", "A hat", "hat", "new"), files),
        ("the description", hat("Hat", "Secret", "hat", "new"), files),
        ("the data", hat("Hat", "A hat", "helmet", "new"), files),
        (
            "the thumbnail",
            hat("Hat", "A hat", "hat", "new"),
            wears("m1", "x1", "t2"),
        ),
        (
            "the model",
            hat("Hat", "A hat", "hat", "new"),
            wears("m2", "x1", "t1"),
        ),
        (
            "everything",
            hat("Secret", "Secret", "helmet", "new"),
            wears("m3", "x3", "t3"),
        ),
    ] {
        write(&node, id, item, &approved, &files).await;
        sqlx::query("UPDATE builder.items SET sent_files = NULL WHERE id = $1")
            .bind(item)
            .execute(&node.pool)
            .await
            .unwrap();
        write(&node, id, item, &saved, &saved_files).await;
        let bytes: Vec<(&str, &[u8])> = saved_files
            .iter()
            .map(|(f, c)| (*f, c.as_bytes()))
            .collect();
        for key in [OWNER_KEY, MANAGER_KEY] {
            for body in seen(&node, key, id, item).await {
                assert_eq!(body["unsent_changes"], "visible", "{what}");
                assert_eq!(body["approved_thumbnail"], json!(hash("t1")), "{what}");
                assert_eq!(body["name"], saved["name"], "{what}");
                assert_eq!(body["contents"], contents_of(&bytes), "{what}");
            }
        }
        for key in [CURATOR_KEY, STRANGER_KEY] {
            for body in seen(&node, key, id, item).await {
                assert_eq!(body["unsent_changes"], "approved", "{what}");
                assert_eq!(body.get("approved_thumbnail"), None, "{what}");
                assert_eq!(
                    [&body["name"], &body["description"], &body["thumbnail"]],
                    ["Hat", "A hat", "thumbnail.png"],
                    "{what}"
                );
                assert_eq!(
                    (
                        &body["data"]["category"],
                        &body["data"]["tags"],
                        &body["metrics"]
                    ),
                    (&json!("hat"), &json!(["new"]), &metrics),
                    "{what}: the tags are live"
                );
                assert_eq!(
                    body["data"]["representations"], latest["data"]["representations"],
                    "{what}"
                );
                assert_eq!(
                    body["contents"],
                    contents_of(&[
                        ("model.glb", b"m1"),
                        ("texture.png", b"x1"),
                        ("thumbnail.png", b"t1")
                    ]),
                    "{what}"
                );
                assert!(
                    [Value::Null, json!("approvedhash")].contains(&body["local_content_hash"]),
                    "{what}: {body}"
                );
                for hash in body["contents"].as_object().unwrap().values() {
                    let path = format!("/v1/storage/contents/{}", hash.as_str().unwrap());
                    assert_eq!(
                        call(&node.app, None, "GET", &path, None).await.0,
                        200,
                        "{what}"
                    );
                }
            }
        }
        let contents = data(&node, None, &contents_path).await;
        assert_eq!(contents["model.glb"], json!(hash("m1")), "{what}");
        assert_eq!(contents["thumbnail.png"], json!(hash("t1")), "{what}");
    }
    for (content, anyone) in [("m1", 200), ("m3", 404), ("x3", 404), ("t3", 404)] {
        for key in [None, Some(CURATOR_KEY), Some(STRANGER_KEY)] {
            assert_eq!(file_status(&node, key, content).await, anyone, "{content}");
        }
        for key in [OWNER_KEY, MANAGER_KEY] {
            assert_eq!(
                file_status(&node, Some(key), content).await,
                200,
                "{content}"
            );
        }
    }
    let found = async |key, name: &str| {
        let path = format!("/v1/collections/{id}/items?name={name}");
        data(&node, Some(key), &path)
            .await
            .as_array()
            .unwrap()
            .len()
    };
    assert_eq!(
        (
            found(OWNER_KEY, "secret").await,
            found(OWNER_KEY, "hat").await
        ),
        (1, 0)
    );
    for key in [CURATOR_KEY, STRANGER_KEY] {
        assert_eq!(
            (found(key, "secret").await, found(key, "hat").await),
            (0, 1),
            "a search finds what it shows"
        );
    }

    settle_validations(&node.pool).await;
    advance(chrono::Duration::seconds(1));
    assert_eq!(
        post(&node, CURATOR_KEY, id, "curation", json!({})).await.0,
        200
    );
    for body in seen(&node, CURATOR_KEY, id, item).await {
        assert_eq!(
            body["unsent_changes"], "approved",
            "a review the curator opened"
        );
    }
    reject_as_curator(&node, id).await;
    advance(chrono::Duration::seconds(1));
    assert_eq!(
        post(&node, OWNER_KEY, id, "curation", json!({})).await.0,
        200
    );
    for key in [OWNER_KEY, CURATOR_KEY, STRANGER_KEY] {
        for body in seen(&node, key, id, item).await {
            assert_eq!(body.get("unsent_changes"), None, "sent");
            assert_eq!(body["name"], "Secret");
        }
    }
    assert_eq!(file_status(&node, None, "m3").await, 200, "sent");
}

#[tokio::test]
async fn an_item_never_approved_shows_its_name_alone_while_it_has_unsent_changes() {
    let Some(node) = flow_node().await else {
        return;
    };
    let files = wears("m1", "x1", "t1");
    let (id, item, _) = on_chain(&node, "Never", &hat("Hat", "A hat", "hat", "old"), &files).await;
    sqlx::query("UPDATE shop.collections SET is_approved = false")
        .execute(&node.pool)
        .await
        .unwrap();
    curated(&node, id, "rejected").await;
    for key in [CURATOR_KEY, STRANGER_KEY] {
        for body in seen(&node, key, id, item).await {
            assert_eq!(
                (&body["description"], body.get("unsent_changes")),
                (&json!("A hat"), None),
                "rejected as sent"
            );
        }
    }
    write(
        &node,
        id,
        item,
        &hat("Cap", "Secret", "helmet", "new"),
        &files,
    )
    .await;
    assert_eq!(
        seen(&node, OWNER_KEY, id, item).await[0]["description"],
        "Secret"
    );
    for key in [CURATOR_KEY, STRANGER_KEY] {
        for body in seen(&node, key, id, item).await {
            assert_eq!(body["unsent_changes"], "withheld");
            assert_eq!(body["name"], "Cap");
            assert_eq!(
                body["data"],
                json!({ "tags": ["new"], "representations": [] })
            );
            assert_eq!(body["contents"], json!({}));
            assert_eq!(body["rarity"], "common", "the chain's");
            for hidden in [
                "description",
                "thumbnail",
                "metrics",
                "video",
                "utility",
                "mappings",
            ] {
                assert_eq!(body[hidden], Value::Null, "{hidden}");
            }
            assert!(body.get("local_content_hash").is_none_or(Value::is_null));
        }
    }
    let path = format!("/v1/items/{}/0/contents", contract_of(&node.pool, id).await);
    assert_eq!(data(&node, None, &path).await, json!({}));
}

#[tokio::test]
async fn a_claim_leaves_out_an_item_changed_again_since_its_review() {
    let Some(node) = flow_node().await else {
        return;
    };
    let (id, items) = published(&node, "Claimed", 2).await;
    curated(&node, id, "rejected").await;
    resave(&node, id, items[0], 0, &unique("unsent")).await;
    let (_, claimed) = claim(&node).await;
    let claimed: Vec<&Value> = claimed["data"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| &item["itemId"])
        .collect();
    assert_eq!(claimed, [&json!(items[1])]);
}
