//! A photo's bytes that other content uses too: what a delete and a rejection do to them.

use super::*;

const MODERATOR: &str = "moderator-secret";

/// One row that publishes the file `$1`, by the content that names it.
const PUBLISHED: &[(&str, &str)] = &[
    (
        "a deployed file",
        "WITH d AS (INSERT INTO content.deployments (deployer_address, version, entity_type, entity_id, \
             entity_timestamp, entity_pointers, local_timestamp, auth_chain) \
           VALUES ('0x1', 'v3', 'scene', 'entity-' || $1, now(), '{\"0,0\"}', now(), '[]') RETURNING id) \
         INSERT INTO content.content_files (deployment, content_hash, key) SELECT id, $1, 'a.png' FROM d",
    ),
    (
        "a Builder upload",
        "INSERT INTO builder.uploaded_contents (hash, size, uploaded_by) \
         VALUES ($1, 1, '0x1111111111111111111111111111111111111111')",
    ),
    (
        "a map region",
        "INSERT INTO explore.satellite_region (cx, cy, variant, blob_cid, byte_size, width, height, fetched_at, checked_at) \
         VALUES (0, 0, 'full', $1, 1, 1, 1, now(), now())",
    ),
    (
        "a poster",
        "INSERT INTO explore.poster (kind, file, blob_cid, content_type, byte_size, origin, fetched_at) \
         VALUES ('poster', $1 || '.png', $1, 'image/png', 1, 'local', now())",
    ),
    (
        "a World thumbnail",
        "INSERT INTO worlds.worlds (name, thumbnail_hash) VALUES ('thumbnail.dcl.eth', $1)",
    ),
    (
        "a mirrored World thumbnail",
        "INSERT INTO worlds.thumbnail_aliases (legacy_sha256, blob_cid) \
         VALUES (encode(sha256($1::bytea), 'hex'), $1)",
    ),
    (
        "a World file",
        "WITH w AS (INSERT INTO worlds.worlds (name) VALUES ('file.dcl.eth') RETURNING name) \
         INSERT INTO worlds.world_scenes (world_name, entity_id, deployment_auth_chain, entity, deployer, parcels, size) \
         SELECT name, 'scene', '[]', jsonb_build_object('content', jsonb_build_array(jsonb_build_object('file', 'a.png', 'hash', $1))), \
             '0x1', '{\"0,0\"}', 1 FROM w",
    ),
    (
        "a file of a replaced World scene",
        "WITH w AS (INSERT INTO worlds.worlds (name) VALUES ('replaced.dcl.eth') RETURNING name) \
         INSERT INTO worlds.retired_world_scenes (world_name, entity_id, entity, parcels) \
         SELECT name, 'scene', jsonb_build_object('content', jsonb_build_array(jsonb_build_object('file', 'a.png', 'hash', $1))), \
             '{\"0,0\"}' FROM w",
    ),
    (
        "a community picture",
        "WITH c AS (INSERT INTO social.communities (id, name, owner_address) VALUES (gen_random_uuid(), 'c', '0x1') RETURNING id) \
         INSERT INTO social.community_thumbnails (community_id, thumbnail_hash) SELECT id, $1 FROM c",
    ),
    (
        "a profile picture",
        "INSERT INTO social.profile_images (entity_id, kind, blob_cid, byte_size, source, stored_at) \
         VALUES ('profile', 'face', $1, 1, 'render', now())",
    ),
    (
        "an outfit picture",
        "INSERT INTO shop.outfit_thumbnails (hash, blob_cid, content_type, size, author_address, created_at) \
         VALUES (encode(sha256($1::bytea), 'hex'), $1, 'image/png', 1, '0x1111111111111111111111111111111111111111', 1)",
    ),
    (
        "a campaign image",
        "INSERT INTO shop.campaign_images (hash, blob_cid, content_type, size, added_by) \
         VALUES (encode(sha256($1::bytea), 'hex'), $1, 'image/png', 1, 'operator')",
    ),
];

/// One row that names the file `$1` without publishing it.
const NOT_PUBLISHED: &[(&str, &str)] = &[
    (
        "a download in progress",
        "INSERT INTO ops.blob_handoff_pins (namespace, cid, expires_at) \
         VALUES ('content', $1, timezone('UTC', now()) + interval '1 hour')",
    ),
    (
        "an unfinished World upload",
        "INSERT INTO worlds.pending_scenes (entity_id, world_name, parcels, entity, deployer, created_at) \
         VALUES ('pending', 'pending.dcl.eth', '{\"0,0\"}', \
             jsonb_build_object('content', jsonb_build_array(jsonb_build_object('file', 'a.png', 'hash', $1))), '0x1', now())",
    ),
    (
        "a World thumbnail a peer lists",
        "INSERT INTO worlds.federation_worlds (peer_id, world_name, thumbnail_hash, observed_at) \
         VALUES ('peer', 'listed.dcl.eth', $1, now())",
    ),
    (
        "an expired thumbnail alias",
        "INSERT INTO worlds.thumbnail_aliases (legacy_sha256, blob_cid, mirror_expires_at) \
         VALUES (encode(sha256($1::bytea), 'hex'), $1, now() - interval '1 day')",
    ),
];

async fn moderated() -> Option<Scratch> {
    let mut settings = Settings::new(API_URL);
    settings.writes_enabled = true;
    settings.admin_token = Some(MODERATOR.to_string());
    isolated_scratch(settings).await
}

/// A photo of `bytes`, by the upload route: its id.
async fn upload(app: &Router, owner: &Wallet, bytes: &[u8]) -> String {
    let path = format!("{PREFIX}/api/images");
    let (body, ct) = multipart(
        bytes,
        "image/png",
        &metadata_json(&owner.address, ""),
        Some(true),
    );
    let headers = signed_headers(owner, "post", &path, true).await;
    let (status, _, resp) = send(app.clone(), "POST", &path, headers, Some((body, &ct))).await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&resp));
    json_of(&resp)["image"]["id"].as_str().unwrap().to_string()
}

async fn delete(app: &Router, by: &Wallet, id: &str) -> StatusCode {
    let path = format!("{PREFIX}/api/images/{id}");
    let headers = signed_headers(by, "delete", &path, true).await;
    send(app.clone(), "DELETE", &path, headers, None).await.0
}

async fn reject(app: &Router, id: &str) -> StatusCode {
    send(
        app.clone(),
        "PATCH",
        &format!("{PREFIX}/admin/images/{id}/review"),
        vec![("authorization".into(), format!("Bearer {MODERATOR}"))],
        Some((
            br#"{"reviewStatus":"rejected"}"#.to_vec(),
            "application/json",
        )),
    )
    .await
    .0
}

impl Scratch {
    /// What the content route answers, and that the store agrees: every other route that serves
    /// a file by its row reads it there.
    async fn served(&self, app: &Router, hash: &str) -> StatusCode {
        let path = format!("/contents/{hash}");
        let status = send(app.clone(), "GET", &path, vec![], None).await.0;
        let stored = self.state.storage.retrieve(hash).await.unwrap();
        assert_eq!(status == StatusCode::OK, stored.is_some());
        status
    }

    async fn name(&self, sql: &'static str, hash: &str) {
        let pool = self.db().pool();
        sqlx::query(sql).bind(hash).execute(pool).await.unwrap();
    }
}

#[tokio::test]
async fn published_content_keeps_a_deleted_photos_file_but_not_a_rejected_ones() {
    let Some(s) = moderated().await else {
        return;
    };
    let app = node_around(&s).await;
    let owner = wallet();
    for (seed, (what, sql)) in (1..).zip(PUBLISHED) {
        let bytes = png(48, 48, seed);
        let hash = hash_bytes_v1(&bytes);
        let id = upload(&app, &owner, &bytes).await;
        let thumbnail = s.db().get_image(&id).await.unwrap().thumbnail_hash;
        s.name(sql, &hash).await;

        assert_eq!(delete(&app, &owner, &id).await, StatusCode::OK);
        assert_eq!(s.served(&app, &hash).await, StatusCode::OK, "{what}");
        assert_eq!(s.withheld(&hash).await, None, "{what}");
        let reel = format!("{PREFIX}/api/files/{hash}");
        let (status, ..) = send(app.clone(), "GET", &reel, vec![], None).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "no photo names it: {what}");
        assert_eq!(
            s.served(&app, &thumbnail).await,
            StatusCode::NOT_FOUND,
            "nothing publishes the photo's thumbnail: {what}"
        );

        let id = upload(&app, &owner, &bytes).await;
        assert_eq!(reject(&app, &id).await, StatusCode::OK);
        assert_eq!(s.served(&app, &hash).await, StatusCode::NOT_FOUND, "{what}");
        assert_eq!(delete(&app, &owner, &id).await, StatusCode::OK);
        assert_eq!(s.served(&app, &hash).await, StatusCode::NOT_FOUND, "{what}");
        assert_eq!(
            s.withheld(&hash).await.as_deref(),
            Some(WITHHELD_REJECTED),
            "{what}"
        );
    }
    s.done().await;
}

#[tokio::test]
async fn a_use_that_publishes_nothing_does_not_keep_a_deleted_photos_file() {
    let Some(s) = moderated().await else {
        return;
    };
    let app = node_around(&s).await;
    let owner = wallet();
    for (seed, (what, sql)) in (1..).zip(NOT_PUBLISHED) {
        let bytes = png(48, 48, seed);
        let hash = hash_bytes_v1(&bytes);
        let id = upload(&app, &owner, &bytes).await;
        s.name(sql, &hash).await;
        assert_eq!(s.served(&app, &hash).await, StatusCode::OK, "{what}");
        assert_eq!(delete(&app, &owner, &id).await, StatusCode::OK);
        assert_eq!(s.served(&app, &hash).await, StatusCode::NOT_FOUND, "{what}");
        assert_eq!(
            s.withheld(&hash).await.as_deref(),
            Some(WITHHELD_DELETED),
            "{what}"
        );
    }
    s.done().await;
}

#[tokio::test]
async fn a_rejection_does_not_wait_while_a_delete_reads_the_world_scenes() {
    let Some(s) = moderated().await else {
        return;
    };
    let app = node_around(&s).await;
    let (owner, other) = (wallet(), wallet());
    let bytes = png(48, 48, 1);
    let hash = hash_bytes_v1(&bytes);
    let deleted = upload(&app, &owner, &bytes).await;
    let rejected = upload(&app, &other, &bytes).await;

    let mut scenes = s.db().pool().begin().await.unwrap();
    sqlx::query("LOCK TABLE worlds.world_scenes IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *scenes)
        .await
        .unwrap();
    assert_eq!(
        at_once(delete(&app, &other, &deleted)).await,
        StatusCode::FORBIDDEN,
        "only the owner's delete reads the scenes"
    );
    let deleting = tokio::spawn({
        let app = app.clone();
        async move { delete(&app, &owner, &deleted).await }
    });
    until_waiting_for_scenes(s.db().pool()).await;
    assert_eq!(at_once(reject(&app, &rejected)).await, StatusCode::OK);
    assert_eq!(s.served(&app, &hash).await, StatusCode::NOT_FOUND);
    assert!(!deleting.is_finished());

    scenes.rollback().await.unwrap();
    assert_eq!(deleting.await.unwrap(), StatusCode::OK);
    assert_eq!(s.served(&app, &hash).await, StatusCode::NOT_FOUND);
    assert_eq!(s.withheld(&hash).await.as_deref(), Some(WITHHELD_REJECTED));
    s.done().await;
}

async fn at_once<T>(answer: impl Future<Output = T>) -> T {
    tokio::time::timeout(Duration::from_secs(10), answer)
        .await
        .expect("an answer that does not wait for the World scenes")
}

async fn until_waiting_for_scenes(pool: &sqlx::PgPool) {
    for _ in 0..500 {
        let waiting: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE NOT granted \
                AND relation = 'worlds.world_scenes'::regclass \
                AND database = (SELECT oid FROM pg_database WHERE datname = current_database()))",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if waiting {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("the delete never read the World scenes");
}
