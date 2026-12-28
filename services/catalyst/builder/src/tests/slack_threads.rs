//! The curators' Slack threads as a review meets them: a publication starts
//! a thread whose root carries the review's state as reactions, and a
//! verdict from the current claim is reported in it, each item with the
//! pictures the verdict names.

use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use super::validator::{
    Node, SLACK_CHANNEL_ID, claim, node, picture_png, published, result_of, upload_picture, verdict,
};

async fn threads(pool: &PgPool, collection: Uuid) -> Vec<(String, String, Vec<String>)> {
    sqlx::query_as(
        "SELECT channel_id, ts, reactions FROM builder.collection_slack_threads \
         WHERE collection_id = $1 ORDER BY created_at, id",
    )
    .bind(collection)
    .fetch_all(pool)
    .await
    .unwrap()
}

/// The chain copy holds the published collection `id`, not approved and
/// never reviewed, as a first publication leaves it.
async fn copy_lists(pool: &PgPool, id: Uuid) {
    sqlx::query(
        "INSERT INTO shop.collections (network, contract_address, chain_id, name, creator, owner, urn, \
           is_completed, is_approved, is_editable, created_at, updated_at, reviewed_at, mirrored_at) \
         SELECT 'matic', lower(contract_address), 137, name, eth_address, eth_address, 'urn:c', true, false, true, \
           1, 1, 1, timezone('UTC', now()) \
         FROM builder.collections WHERE id = $1",
    )
    .bind(id)
    .execute(pool)
    .await
    .unwrap();
}

/// Turns the review flow on beside the automated review, so verdicts change
/// the curation and the timeline.
async fn review_flow(node: &Node) {
    sqlx::query("DELETE FROM explore_api.feature_flags WHERE app = 'builder'")
        .execute(&node.pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO explore_api.feature_flags (app, document, fetched_at) VALUES ('builder', $1, timezone('UTC', now()))",
    )
    .bind(json!({
        "flags": { "builder-auto-curation": true, "builder-auto-curation-review-flow": true },
        "variants": {},
    }))
    .execute(&node.pool)
    .await
    .unwrap();
}

fn texts(calls: &[Value]) -> Vec<&str> {
    calls
        .iter()
        .map(|call| call["text"].as_str().unwrap_or_default())
        .collect()
}

#[tokio::test]
async fn a_review_is_one_thread_whose_root_shows_its_state_and_reports_the_verdict() {
    let Some(node) = node().await else {
        return;
    };
    review_flow(&node).await;
    let (id, items) = published(&node, "Threaded", 2).await;
    node.state.notices.settled().await;
    copy_lists(&node.pool, id).await;
    let slack = &node.slack;
    let posts = slack.calls("chat.postMessage");
    assert_eq!(posts.len(), 1, "{posts:?}");
    assert!(
        posts[0].get("thread_ts").is_none(),
        "the publication is the root"
    );
    let root = threads(&node.pool, id).await;
    assert_eq!(root.len(), 1);
    let (channel, ts, _) = &root[0];
    assert_eq!(channel, SLACK_CHANNEL_ID);
    assert_eq!(
        root[0].2,
        ["hourglass_flowing_sand"],
        "the automated review runs, so the collection waits for no curator yet"
    );
    assert_eq!(
        slack.calls("reactions.add"),
        [json!({ "channel": channel, "timestamp": ts, "name": "hourglass_flowing_sand" })]
    );

    let (_, claimed) = claim(&node).await;
    let data = claimed["data"].clone();
    let front = picture_png(256, 1);
    let hash = dcl_auth::hash_bytes_v1(&front);
    assert_eq!(
        upload_picture(
            &node,
            &data["validationId"],
            &data["claimId"],
            &json!(items[0]),
            &front
        )
        .await
        .0,
        200
    );
    let mut rejected = result_of(&claimed, "rejected");
    rejected["items"][0]["pictures"] = json!([{ "hash": hash, "view": "worn-male" }]);
    rejected["items"][1]["findings"]
        .as_array_mut()
        .unwrap()
        .push(json!({ "rule": "R-3", "check": "texture-size", "severity": "warning", "message": "<!channel> big *texture*", "bodyShape": "female" }));
    assert_eq!(verdict(&node, id, &rejected).await.0, 204);
    node.state.notices.settled().await;

    let posts = slack.calls("chat.postMessage");
    let replies = &posts[1..];
    assert!(
        replies.iter().all(|post| post["thread_ts"] == json!(ts)),
        "everything after the root replies in its thread: {replies:?}"
    );
    let replied = texts(replies);
    assert!(
        replied[0].starts_with(&format!(
            "*Collection {id}*\n*Verdict* ❌ Rejected — one or more items failed"
        )),
        "{}",
        replied[0]
    );
    assert!(
        replied[0].contains("• *Item 0* — ❌ Failed · 1 to fix"),
        "{}",
        replied[0]
    );
    assert!(
        replied[0].contains("• *Item 1* — ❌ Failed · 1 to fix, 1 to check"),
        "{}",
        replied[0]
    );
    let second = replied[1];
    assert!(
        second.starts_with("*Item 1*\n*❌ Failed* · 1 to fix, 1 to check"),
        "{second}"
    );
    assert!(
        second.contains("*To fix*\n❌ *count* · triangles\n• Too many triangles"),
        "{second}"
    );
    assert!(second.contains("*Worth a look*\n⚠️ *texture-size* · R-3\n• &lt;!channel&gt; big \u{200B}*\u{200B}texture\u{200B}*\u{200B} _(female only)_"), "{second}");

    let tickets = slack.calls("files.getUploadURLExternal");
    assert_eq!(tickets.len(), 1, "{tickets:?}");
    assert_eq!(tickets[0]["filename"], "worn-male.png");
    assert_eq!(tickets[0]["length"], front.len().to_string());
    assert_eq!(tickets[0]["alt_txt"], "Item 0 worn-male");
    assert_eq!(
        slack.uploads(),
        [(
            tickets_file(&slack.calls("files.completeUploadExternal")),
            front.len()
        )]
    );
    let completed = slack.calls("files.completeUploadExternal");
    assert_eq!(completed.len(), 1);
    assert_eq!(completed[0]["channel_id"], SLACK_CHANNEL_ID);
    assert_eq!(completed[0]["thread_ts"], json!(ts));
    let comment = completed[0]["initial_comment"].as_str().unwrap();
    assert!(
        comment.starts_with("*Item 0*\n*❌ Failed* · 1 to fix"),
        "{comment}"
    );

    assert_eq!(
        threads(&node.pool, id).await[0].2,
        ["red_circle"],
        "the validator's rejection is the automated review's reaction, not a curator's"
    );
    assert_eq!(
        slack.calls("reactions.remove"),
        [json!({ "channel": channel, "timestamp": ts, "name": "hourglass_flowing_sand" })]
    );

    let before = slack.calls("chat.postMessage").len();
    assert_eq!(verdict(&node, id, &rejected).await.0, 204);
    node.state.notices.settled().await;
    assert_eq!(
        slack.calls("chat.postMessage").len(),
        before,
        "a verdict from a claim that isn't current reports nothing"
    );
}

fn tickets_file(completed: &[Value]) -> String {
    completed[0]["files"][0]["id"].as_str().unwrap().to_string()
}

#[tokio::test]
async fn a_reply_whose_root_is_gone_starts_a_new_thread() {
    let Some(node) = node().await else {
        return;
    };
    review_flow(&node).await;
    let (id, _) = published(&node, "Rethreaded", 1).await;
    node.state.notices.settled().await;
    let first = threads(&node.pool, id).await;
    assert_eq!(first.len(), 1);
    sqlx::query(
        "INSERT INTO builder.collection_slack_threads (id, collection_id, channel_id, ts, reactions, created_at) \
         SELECT gen_random_uuid(), collection_id, channel_id, '1767000000.000001', '{white_check_mark}', \
           created_at - interval '1 day' FROM builder.collection_slack_threads WHERE collection_id = $1",
    )
    .bind(id)
    .execute(&node.pool)
    .await
    .unwrap();

    *node.slack.refuse_replies.lock().unwrap() = Some("thread_not_found");
    let (_, claimed) = claim(&node).await;
    assert_eq!(
        verdict(&node, id, &result_of(&claimed, "passed")).await.0,
        204
    );
    node.state.notices.settled().await;

    let now = threads(&node.pool, id).await;
    assert_eq!(
        now.len(),
        1,
        "the gone thread's row and the previous review's are dropped: {now:?}"
    );
    assert_ne!(now[0].1, first[0].1);
    assert_ne!(now[0].1, "1767000000.000001");
    let posts = node.slack.calls("chat.postMessage");
    let root = posts
        .iter()
        .find(|post| {
            post["thread_ts"].is_null() && post["text"].as_str().unwrap().contains(" Review of <")
        })
        .expect("a short root for the new thread");
    assert!(
        root["text"].as_str().unwrap().starts_with(
            "🎨 Review of <https://creators.example.org/collections/editor?collection="
        ),
        "{root}"
    );
    let last = posts.last().unwrap();
    assert_eq!(
        last["thread_ts"],
        json!(now[0].1),
        "the report goes to the new thread"
    );
}

#[tokio::test]
async fn a_request_superseded_at_its_claim_returns_the_collection_to_the_curators() {
    let Some(node) = node().await else {
        return;
    };
    review_flow(&node).await;
    let (id, items) = published(&node, "Superseded", 1).await;
    copy_lists(&node.pool, id).await;
    node.state.notices.sync(&node.state.guarded, id);
    node.state.notices.settled().await;
    assert_eq!(
        threads(&node.pool, id).await[0].2,
        ["hourglass_flowing_sand"]
    );

    sqlx::query("UPDATE builder.items SET sent_files = '{}' WHERE id = $1")
        .bind(items[0])
        .execute(&node.pool)
        .await
        .unwrap();
    assert_eq!(
        claim(&node).await.0,
        204,
        "its only item has unsent changes"
    );
    node.state.notices.settled().await;
    assert_eq!(
        threads(&node.pool, id).await[0].2,
        ["review-pls"],
        "nothing reviews the collection any more, so it waits for a curator"
    );
}

#[tokio::test]
async fn without_the_review_flow_a_verdict_is_not_reported() {
    let Some(node) = node().await else {
        return;
    };
    let (id, _) = published(&node, "Unreported", 1).await;
    node.state.notices.settled().await;
    assert_eq!(node.slack.calls("chat.postMessage").len(), 1, "the root");
    let (_, claimed) = claim(&node).await;
    assert_eq!(
        verdict(&node, id, &result_of(&claimed, "rejected")).await.0,
        204
    );
    node.state.notices.settled().await;
    let posts = node.slack.calls("chat.postMessage");
    assert_eq!(posts.len(), 1, "{posts:?}");
    assert!(node.slack.calls("files.getUploadURLExternal").is_empty());
    assert!(
        threads(&node.pool, id).await[0].2.is_empty(),
        "the copy doesn't list the collection yet, and no automated review is on the timeline"
    );
    copy_lists(&node.pool, id).await;
    node.state.notices.sync(&node.state.guarded, id);
    node.state.notices.settled().await;
    assert_eq!(
        threads(&node.pool, id).await[0].2,
        ["review-pls"],
        "without the review flow the verdict leaves the collection in the curators' queue"
    );
}

#[tokio::test]
async fn a_collection_the_automated_review_passed_waits_for_a_curator() {
    let Some(node) = node().await else {
        return;
    };
    review_flow(&node).await;
    let (id, _) = published(&node, "Passed", 1).await;
    node.state.notices.settled().await;
    copy_lists(&node.pool, id).await;
    node.state.notices.sync(&node.state.guarded, id);
    node.state.notices.settled().await;
    assert_eq!(
        threads(&node.pool, id).await[0].2,
        ["hourglass_flowing_sand"],
        "the automated review runs, so the collection is not in the curators' queue yet"
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM builder.collection_curations WHERE collection_id = $1"
        )
        .bind(id)
        .fetch_one(&node.pool)
        .await
        .unwrap(),
        0,
        "a first publication opens no curation"
    );

    let (_, claimed) = claim(&node).await;
    assert_eq!(
        verdict(&node, id, &result_of(&claimed, "passed")).await.0,
        204
    );
    node.state.notices.settled().await;
    assert_eq!(
        threads(&node.pool, id).await[0].2,
        ["review-pls", "large_green_circle"]
    );
}

async fn rows(pool: &PgPool, collection: Uuid) -> (i64, i64) {
    sqlx::query_as(
        "SELECT count(*) FILTER (WHERE ts IS NOT NULL), count(*) FILTER (WHERE ts IS NULL) \
         FROM builder.collection_slack_threads WHERE collection_id = $1",
    )
    .bind(collection)
    .fetch_one(pool)
    .await
    .unwrap()
}

fn roots(calls: &[Value]) -> Vec<&Value> {
    calls
        .iter()
        .filter(|call| call["thread_ts"].is_null())
        .collect()
}

#[tokio::test]
async fn two_replicas_starting_one_review_open_one_thread() {
    let Some(node) = node().await else {
        return;
    };
    let (id, _) = published(&node, "Raced", 1).await;
    node.state.notices.settled().await;
    let before = node.slack.calls("chat.postMessage").len();
    let held = node.slack.posting.write().await;
    let replica = || node.state.notices.bot(&node.state.guarded).unwrap();
    let (a, b) = (replica(), replica());
    let (first, second, met) = tokio::join!(
        a.notice(id, "first start", true),
        b.notice(id, "second start", true),
        async {
            // The later start's no-op update of the claim leaves its transaction in `xmax`.
            // The held post gives up after 10 s (`slack::TIMEOUT`) and frees the claim it has to find.
            let met = crate::shared::test_wait::until(async || {
                sqlx::query_scalar::<_, bool>(
                    "SELECT EXISTS (SELECT 1 FROM builder.collection_slack_threads \
                     WHERE collection_id = $1 AND ts IS NULL AND xmax <> 0)",
                )
                .bind(id)
                .fetch_one(&node.pool)
                .await
                .unwrap()
            })
            .await;
            drop(held);
            met
        }
    );
    first.unwrap();
    second.unwrap();
    assert!(met, "the later start finds the claim of the other");

    let posts = node.slack.calls("chat.postMessage")[before..].to_vec();
    let started = roots(&posts);
    assert_eq!(started.len(), 1, "one root: {posts:?}");
    let threads = threads(&node.pool, id).await;
    assert_eq!(threads.len(), 2, "the publication's and the race's");
    let ts = &threads[1].1;
    let replies: Vec<_> = posts
        .iter()
        .filter(|post| post["thread_ts"] == json!(ts))
        .collect();
    assert_eq!(replies.len(), 1, "the other start replies in it: {posts:?}");
    assert_ne!(started[0]["text"], replies[0]["text"]);
    assert_eq!(rows(&node.pool, id).await, (2, 0), "no claim is left");
}

#[tokio::test]
async fn a_stale_claim_is_taken_over() {
    let Some(node) = node().await else {
        return;
    };
    let (id, _) = published(&node, "Stale", 1).await;
    node.state.notices.settled().await;
    sqlx::query(
        "INSERT INTO builder.collection_slack_threads (id, collection_id, claimed_at) \
         VALUES ($1, $2, timezone('UTC', clock_timestamp()) - interval '2 minutes')",
    )
    .bind(Uuid::new_v4())
    .bind(id)
    .execute(&node.pool)
    .await
    .unwrap();
    let before = node.slack.calls("chat.postMessage").len();
    let bot = node.state.notices.bot(&node.state.guarded).unwrap();
    bot.notice(id, "after a crash", true).await.unwrap();
    let posts = node.slack.calls("chat.postMessage")[before..].to_vec();
    assert_eq!(roots(&posts).len(), 1, "{posts:?}");
    assert_eq!(rows(&node.pool, id).await, (2, 0));
}

#[tokio::test]
async fn a_refused_root_releases_its_claim() {
    let Some(node) = node().await else {
        return;
    };
    let (id, _) = published(&node, "Refused", 1).await;
    node.state.notices.settled().await;
    *node.slack.refuse_roots.lock().unwrap() = Some("channel_not_found");
    let bot = node.state.notices.bot(&node.state.guarded).unwrap();
    bot.notice(id, "refused", true).await.unwrap();
    assert_eq!(rows(&node.pool, id).await, (1, 0));

    bot.notice(id, "accepted", true).await.unwrap();
    assert_eq!(
        rows(&node.pool, id).await,
        (2, 0),
        "the next start claims again"
    );
}
