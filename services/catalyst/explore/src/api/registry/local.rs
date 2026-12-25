//! The Registry's reads answered from this node's own rows, when no metadata
//! source is set: the entities from the content and Worlds catalogues, their
//! bundles from the stored manifests (`ops.asset_bundle_manifests`) and the
//! pending conversions from `ops.abgen_conversion`. The shapes are the
//! Registry's (`decentraland/asset-bundle-registry@0815cc5`).
//!
//! A platform is complete when its manifest is stored, which happens only
//! once every file it lists is published here. An entity is served when mac
//! and windows both are. Until then the newest complete deployment it
//! replaced is served in its place, as `fallback`; the holding rule keeps
//! that one's bundles meanwhile (`ab_cdn::held_sql`). The Worlds catalogue
//! keeps no replaced scene, so a world's has no fallback.

use std::collections::{HashMap, HashSet};

use serde::Serialize;
use serde_json::value::RawValue;
use sqlx::PgPool;

/// The platforms the Registry tracks, in the order its rows use.
const PLATFORMS: [&str; 2] = ["mac", "windows"];
/// The LOD levels the producer writes for a scene.
const LOD_LEVELS: [u8; 3] = [0, 1, 2];

/// The deployed types the converter takes.
macro_rules! converted_types {
    () => {
        "('scene', 'wearable', 'emote')"
    };
}

/// Both manifests of the entity id expression `$id` are stored.
macro_rules! complete_sql {
    ($id:literal) => {
        concat!(
            "(SELECT count(*) = 2 FROM ops.asset_bundle_manifests m \
              WHERE m.retired_at IS NULL \
                AND m.key IN ('manifest/' || ",
            $id,
            " || '_mac.json', 'manifest/' || ",
            $id,
            " || '_windows.json'))"
        )
    };
}

/// A `content.deployments` row `d` as an [`EntityRow`].
macro_rules! entity_columns {
    () => {
        "d.entity_id AS id, d.entity_type AS kind, \
         (date_part('epoch', d.entity_timestamp) * 1000)::bigint::text AS timestamp, \
         d.deployer_address AS deployer, d.entity_pointers AS pointers, \
         COALESCE((SELECT json_agg(json_build_object('file', f.key, 'hash', f.content_hash) \
                                   ORDER BY f.key COLLATE \"en_US.utf8\") \
                   FROM content.content_files f WHERE f.deployment = d.id), '[]'::json)::text \
           AS content, \
         (d.entity_metadata -> 'v')::text AS metadata"
    };
}

#[derive(sqlx::FromRow)]
struct EntityRow {
    id: String,
    kind: String,
    timestamp: String,
    deployer: String,
    pointers: Vec<String>,
    content: String,
    metadata: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Pending,
    Complete,
    Failed,
    Fallback,
}

/// One value per platform, `webgl` included: the Registry no longer tracks it
/// and still answers its default.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Platforms<T> {
    pub mac: T,
    pub webgl: T,
    pub windows: T,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Bundles {
    pub assets: Platforms<State>,
    pub lods: Platforms<State>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Version {
    pub version: String,
    #[serde(rename = "buildDate")]
    pub build_date: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Versions {
    pub assets: Platforms<Version>,
}

/// An `/entities/active` item.
#[derive(Debug, Serialize)]
pub struct Entity {
    pub id: String,
    #[serde(rename = "type")]
    kind: String,
    timestamp: String,
    deployer: String,
    pub pointers: Vec<String>,
    content: Box<RawValue>,
    metadata: Option<Box<RawValue>>,
    pub status: State,
    pub bundles: Bundles,
    pub versions: Versions,
}

/// An `/entities/versions` item.
#[derive(Debug, Serialize)]
pub struct EntityVersions {
    pointers: Vec<String>,
    versions: Versions,
    bundles: Bundles,
    status: State,
}

impl From<Entity> for EntityVersions {
    fn from(entity: Entity) -> Self {
        Self {
            pointers: entity.pointers,
            versions: entity.versions,
            bundles: entity.bundles,
            status: entity.status,
        }
    }
}

/// The two platforms of an `/entities/status` answer.
#[derive(Debug, Serialize)]
struct Tracked {
    mac: State,
    windows: State,
}

/// An `/entities/status` item.
#[derive(Debug, Serialize)]
pub struct EntityStatus {
    #[serde(rename = "entityId")]
    entity_id: String,
    catalyst: State,
    complete: bool,
    #[serde(rename = "assetBundles")]
    asset_bundles: Tracked,
    lods: Tracked,
}

/// The `/queues/status` answer.
#[derive(Debug, Serialize)]
pub struct Queues {
    #[serde(rename = "windowsPendingJobs")]
    windows: Vec<String>,
    #[serde(rename = "macPendingJobs")]
    mac: Vec<String>,
    #[serde(rename = "webglPendingJobs")]
    webgl: [String; 0],
}

/// What the node stores of one entity's conversion.
struct Stored {
    bundles: Bundles,
    versions: Versions,
}

impl Stored {
    fn complete(&self) -> bool {
        self.bundles.assets.mac == State::Complete && self.bundles.assets.windows == State::Complete
    }
}

/// The stored state of each of `ids`.
async fn stored(pool: &PgPool, ids: &[String]) -> sqlx::Result<HashMap<String, Stored>> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let keys: Vec<String> = ids
        .iter()
        .flat_map(|id| PLATFORMS.map(|platform| format!("manifest/{id}_{platform}.json")))
        .collect();
    let lods: Vec<String> = ids
        .iter()
        .flat_map(|id| {
            PLATFORMS.into_iter().flat_map(move |platform| {
                LOD_LEVELS.map(|n| format!("LOD/{n}/{id}_{n}_{platform}"))
            })
        })
        .collect();
    let (manifests, lods, failed) = tokio::try_join!(
        // Only a manifest that parsed as a success is stored.
        sqlx::query_as::<_, (String, Option<String>, Option<String>)>(
            "SELECT m.key, b.j ->> 'version', b.j ->> 'date' FROM ops.asset_bundle_manifests m \
             CROSS JOIN LATERAL (SELECT convert_from(m.body, 'UTF8')::json AS j) b \
             WHERE m.key = ANY($1) AND m.retired_at IS NULL",
        )
        .bind(&keys)
        .fetch_all(pool),
        sqlx::query_scalar::<_, String>(
            "SELECT key FROM ops.file_publications \
             WHERE namespace = $1 AND key = ANY($2) AND sha256 IS NOT NULL",
        )
        .bind(crate::publication::ASSET_BUNDLES)
        .bind(&lods)
        .fetch_all(pool),
        sqlx::query_scalar::<_, String>(
            "SELECT entity_id FROM ops.abgen_conversion \
             WHERE entity_id = ANY($1) AND status = 'failed'",
        )
        .bind(ids)
        .fetch_all(pool),
    )?;
    let manifests: HashMap<String, Version> = manifests
        .into_iter()
        .map(|(key, version, date)| {
            let version = Version {
                version: version.unwrap_or_default(),
                build_date: date.unwrap_or_default(),
            };
            (key, version)
        })
        .collect();
    let lods: HashSet<String> = lods.into_iter().collect();
    let failed: HashSet<String> = failed.into_iter().collect();
    Ok(ids
        .iter()
        .map(|id| {
            let version = |platform: &str| manifests.get(&format!("manifest/{id}_{platform}.json"));
            let assets = |platform: &str| match version(platform) {
                Some(_) => State::Complete,
                None if failed.contains(id) => State::Failed,
                None => State::Pending,
            };
            let lod = |platform: &str| {
                let all = LOD_LEVELS
                    .iter()
                    .all(|n| lods.contains(&format!("LOD/{n}/{id}_{n}_{platform}")));
                if all { State::Complete } else { State::Pending }
            };
            let stored = Stored {
                bundles: Bundles {
                    assets: platforms(assets, State::Pending),
                    lods: platforms(lod, State::Pending),
                },
                versions: Versions {
                    assets: platforms(
                        |platform: &str| version(platform).cloned().unwrap_or_default(),
                        Version::default(),
                    ),
                },
            };
            (id.clone(), stored)
        })
        .collect())
}

fn platforms<T>(of: impl Fn(&str) -> T, webgl: T) -> Platforms<T> {
    Platforms {
        mac: of("mac"),
        windows: of("windows"),
        webgl,
    }
}

/// The live entities at `pointers`: the content catalogue's, or with `world`
/// that world's scenes.
async fn live(
    pool: &PgPool,
    pointers: &[String],
    world: Option<&str>,
) -> sqlx::Result<Vec<EntityRow>> {
    let Some(world) = world else {
        return sqlx::query_as(concat!(
            "WITH keys AS ( \
               SELECT entity_id, min(pointer COLLATE \"C\") AS first_pointer \
               FROM content.active_pointers WHERE pointer = ANY($1) GROUP BY entity_id) \
             SELECT ",
            entity_columns!(),
            " FROM keys JOIN content.deployments d ON d.entity_id = keys.entity_id \
             WHERE d.deleter_deployment IS NULL AND d.entity_type IN ",
            converted_types!(),
            " ORDER BY keys.first_pointer"
        ))
        .bind(pointers)
        .fetch_all(pool)
        .await;
    };
    sqlx::query_as(
        "SELECT s.entity_id AS id, COALESCE(s.entity ->> 'type', 'scene') AS kind, \
                COALESCE(s.entity ->> 'timestamp', '0') AS timestamp, s.deployer, \
                s.parcels AS pointers, COALESCE(s.entity -> 'content', '[]'::jsonb)::text AS content, \
                (s.entity -> 'metadata')::text AS metadata \
         FROM worlds.world_scenes s JOIN worlds.worlds w ON w.name = s.world_name \
         WHERE s.world_name = $2 AND w.blocked_since IS NULL AND s.parcels && $1 \
         ORDER BY s.created_at DESC, s.entity_id",
    )
    .bind(pointers)
    .bind(world)
    .fetch_all(pool)
    .await
}

/// The complete deployments that stand in for the live `pending` ones at
/// `pointers`: for each, the first complete ones back along the deployments
/// it replaced, unless a newer complete live entity took one of their pointers.
async fn fallbacks(
    pool: &PgPool,
    pending: &[String],
    pointers: &[String],
) -> sqlx::Result<Vec<EntityRow>> {
    if pending.is_empty() {
        return Ok(Vec::new());
    }
    sqlx::query_as(concat!(
        "WITH RECURSIVE past AS ( \
           SELECT id, entity_id, false AS complete, 0 AS depth FROM content.deployments \
           WHERE entity_id = ANY($1) AND deleter_deployment IS NULL \
           UNION ALL \
           SELECT p.id, p.entity_id, ",
        complete_sql!("p.entity_id"),
        ", past.depth + 1 FROM past \
           JOIN content.deployments p ON p.deleter_deployment = past.id \
           WHERE NOT past.complete AND past.depth < 16) \
         SELECT ",
        entity_columns!(),
        " FROM content.deployments d \
         WHERE d.id IN (SELECT id FROM past WHERE complete) \
           AND d.entity_pointers && $2 \
           AND NOT EXISTS (SELECT 1 FROM content.active_pointers a \
                           JOIN content.deployments n ON n.entity_id = a.entity_id \
                           WHERE a.pointer = ANY(d.entity_pointers) \
                             AND n.deleter_deployment IS NULL AND ",
        complete_sql!("n.entity_id"),
        ") ORDER BY d.entity_timestamp DESC, d.entity_id DESC"
    ))
    .bind(pending)
    .bind(pointers)
    .fetch_all(pool)
    .await
}

/// The entities whose bundles a client can load at `pointers`, one per set of
/// pointers: the live one when it is complete, else what it replaced.
pub async fn active(
    pool: &PgPool,
    pointers: &[String],
    world: Option<&str>,
) -> anyhow::Result<Vec<Entity>> {
    let pointers: Vec<String> = pointers.iter().map(|p| p.to_lowercase()).collect();
    let world = world.map(str::to_lowercase);
    let live = live(pool, &pointers, world.as_deref()).await?;
    let ids: Vec<String> = live.iter().map(|row| row.id.clone()).collect();
    let mut bundles = stored(pool, &ids).await?;
    let mut rows: Vec<(EntityRow, State)> = Vec::new();
    let mut pending = Vec::new();
    for row in live {
        if bundles.get(&row.id).is_some_and(Stored::complete) {
            rows.push((row, State::Complete));
        } else {
            pending.push(row.id);
        }
    }
    if world.is_none() {
        let past = fallbacks(pool, &pending, &pointers).await?;
        let ids: Vec<String> = past.iter().map(|row| row.id.clone()).collect();
        bundles.extend(stored(pool, &ids).await?);
        rows.extend(past.into_iter().map(|row| (row, State::Fallback)));
    }
    let mut seen = HashSet::new();
    let mut entities = Vec::with_capacity(rows.len());
    for (row, status) in rows {
        // A manifest retired between the two reads leaves nothing to load.
        let Some(stored) = bundles.remove(&row.id).filter(Stored::complete) else {
            continue;
        };
        if !seen.insert(row.pointers.clone()) {
            continue;
        }
        entities.push(Entity {
            id: row.id,
            kind: row.kind,
            timestamp: row.timestamp,
            deployer: row.deployer,
            pointers: row.pointers,
            content: RawValue::from_string(row.content)?,
            metadata: row.metadata.map(RawValue::from_string).transpose()?,
            status,
            bundles: stored.bundles,
            versions: stored.versions,
        });
    }
    Ok(entities)
}

async fn statuses(pool: &PgPool, ids: Vec<String>) -> sqlx::Result<Vec<EntityStatus>> {
    let mut stored = stored(pool, &ids).await?;
    Ok(ids
        .into_iter()
        .filter_map(|id| {
            let state = stored.remove(&id)?;
            let tracked = |of: &Platforms<State>| Tracked {
                mac: of.mac,
                windows: of.windows,
            };
            Some(EntityStatus {
                catalyst: State::Complete,
                complete: state.complete(),
                asset_bundles: tracked(&state.bundles.assets),
                lods: tracked(&state.bundles.lods),
                entity_id: id,
            })
        })
        .collect())
}

/// The status of an entity by its id, a replaced one included, else of the
/// newest entity at that pointer.
pub async fn status(
    pool: &PgPool,
    id_or_pointer: &str,
    world: Option<&str>,
) -> sqlx::Result<Option<EntityStatus>> {
    let mut id: Option<String> = sqlx::query_scalar(concat!(
        "SELECT entity_id FROM content.deployments WHERE entity_id = $1 AND entity_type IN ",
        converted_types!(),
        " UNION ALL SELECT entity_id FROM worlds.world_scenes WHERE entity_id = $1 LIMIT 1"
    ))
    .bind(id_or_pointer)
    .fetch_optional(pool)
    .await?;
    if id.is_none() {
        let pointer = [id_or_pointer.to_lowercase()];
        let world = world.map(str::to_lowercase);
        id = live(pool, &pointer, world.as_deref())
            .await?
            .into_iter()
            .next()
            .map(|row| row.id);
    }
    Ok(statuses(pool, id.into_iter().collect()).await?.pop())
}

/// The statuses of what `owner` (a lowercased address) deployed: the live
/// entities, then the replaced ones, newest first.
pub async fn statuses_of(pool: &PgPool, owner: &str) -> sqlx::Result<Vec<EntityStatus>> {
    let ids: Vec<String> = sqlx::query_scalar(concat!(
        "SELECT entity_id FROM ( \
           SELECT entity_id, deleter_deployment IS NOT NULL AS replaced, entity_timestamp AS at \
           FROM content.deployments \
           WHERE lower(deployer_address) = $1 AND entity_type IN ",
        converted_types!(),
        " UNION ALL \
           SELECT entity_id, false, max(created_at) FROM worlds.world_scenes \
           WHERE lower(deployer) = $1 GROUP BY entity_id) owned \
         GROUP BY entity_id ORDER BY bool_and(replaced), max(at) DESC, entity_id"
    ))
    .bind(owner)
    .fetch_all(pool)
    .await?;
    statuses(pool, ids).await
}

/// The conversions not finished yet. One conversion makes both platforms.
pub async fn queues(pool: &PgPool) -> sqlx::Result<Queues> {
    let pending: Vec<String> = sqlx::query_scalar(
        "SELECT entity_id FROM ops.abgen_conversion \
         WHERE status IN ('queued', 'sending', 'sent') ORDER BY queued_at, entity_id",
    )
    .fetch_all(pool)
    .await?;
    Ok(Queues {
        windows: pending.clone(),
        mac: pending,
        webgl: [],
    })
}

#[cfg(test)]
mod tests {
    use axum::http::StatusCode;
    use serde_json::{Value, json};
    use sqlx::PgPool;

    use crate::api::tests::{ScratchDb, node_on_pool_state, scratch_database};
    use crate::api::{Settings, Sources};

    async fn run(pool: &PgPool, sql: &str) {
        sqlx::raw_sql(sqlx::AssertSqlSafe(sql.to_string()))
            .execute(pool)
            .await
            .unwrap();
    }

    /// A deployment at `pointers`, live unless `replaced_by` names another.
    async fn deploy(
        pool: &PgPool,
        id: i32,
        entity: &str,
        pointers: &[&str],
        replaced_by: Option<i32>,
    ) {
        sqlx::query(
            "INSERT INTO content.deployments \
               (id, deployer_address, version, entity_type, entity_id, entity_metadata, \
                entity_timestamp, entity_pointers, local_timestamp, auth_chain, deleter_deployment) \
             VALUES ($1, $5, 'v3', 'scene', $2, '{\"v\":{\"z\":1,\"a\":2}}', \
                     to_timestamp(1700000000.123 + $1) AT TIME ZONE 'UTC', $3, now(), '[]', $4)",
        )
        .bind(id)
        .bind(entity)
        .bind(pointers)
        .bind(replaced_by)
        .bind(crate::shared::signed_fetch::test_support::address())
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO content.content_files (deployment, content_hash, key) \
             VALUES ($1, 'bafkfile', 'scene.json')",
        )
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
        if replaced_by.is_none() {
            sqlx::query(
                "INSERT INTO content.active_pointers (pointer, entity_id) \
                 SELECT p, $1 FROM unnest($2::text[]) p",
            )
            .bind(entity)
            .bind(pointers)
            .execute(pool)
            .await
            .unwrap();
        }
    }

    async fn convert(pool: &PgPool, entity: &str, platforms: &[&str]) {
        sqlx::query(
            "INSERT INTO ops.asset_bundle_manifests (key, entity_id, body, sha256, generation) \
             SELECT 'manifest/' || $1 || '_' || p || '.json', $1, b, sha256(b), 1 \
             FROM unnest($2::text[]) p, \
                  convert_to('{\"version\":\"v49\",\"date\":\"' || p || '-date\"}', 'UTF8') b",
        )
        .bind(entity)
        .bind(platforms)
        .execute(pool)
        .await
        .unwrap();
    }

    async fn node() -> Option<(axum::Router, ScratchDb)> {
        let db = scratch_database().await?;
        let mut sources = Sources::defaults();
        sources.registry = String::new();
        let state = node_on_pool_state(Settings::for_tests(sources), db.pool.clone()).await;
        Some((super::super::routes(state), db))
    }

    async fn call(
        app: &axum::Router,
        path: &str,
        body: Option<Value>,
        headers: axum::http::HeaderMap,
    ) -> (StatusCode, String) {
        use tower::ServiceExt;
        let mut request = axum::http::Request::builder()
            .method(if body.is_some() { "POST" } else { "GET" })
            .uri(path)
            .body(body.map_or_else(axum::body::Body::empty, |b| b.to_string().into()))
            .unwrap();
        *request.headers_mut() = headers;
        let response = app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, String::from_utf8(bytes.to_vec()).unwrap())
    }

    /// The ids and statuses `/entities/active` answers for `pointers`.
    async fn served(app: &axum::Router, query: &str, pointers: &[&str]) -> Vec<(String, String)> {
        let (status, body) = call(
            app,
            &format!("/entities/active{query}"),
            Some(json!({"pointers": pointers})),
            Default::default(),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let entities: Vec<Value> = serde_json::from_str(&body).unwrap();
        let text = |v: &Value| v.as_str().unwrap().to_string();
        entities
            .iter()
            .map(|e| (text(&e["id"]), text(&e["status"])))
            .collect()
    }

    fn is(id: &str, status: &str) -> (String, String) {
        (id.into(), status.into())
    }

    /// The bodies are the Registry's, in its key order.
    #[tokio::test]
    async fn a_converted_entity_answers_in_the_registrys_shape() {
        let Some((app, db)) = node().await else {
            return;
        };
        deploy(&db.pool, 1, "bafkone", &["0,0", "0,1"], None).await;
        convert(&db.pool, "bafkone", &["mac", "windows"]).await;
        let deployer = crate::shared::signed_fetch::test_support::address();
        let state = concat!(
            r#""bundles":{"assets":{"mac":"complete","webgl":"pending","windows":"complete"},"#,
            r#""lods":{"mac":"pending","webgl":"pending","windows":"pending"}}"#
        );
        let versions = concat!(
            r#""versions":{"assets":{"mac":{"version":"v49","buildDate":"mac-date"},"#,
            r#""webgl":{"version":"","buildDate":""},"#,
            r#""windows":{"version":"v49","buildDate":"windows-date"}}}"#
        );
        let body = json!({"pointers": ["0,1", "0,0"]});
        let (_, active) = call(
            &app,
            "/entities/active",
            Some(body.clone()),
            Default::default(),
        )
        .await;
        assert_eq!(
            active,
            format!(
                r#"[{{"id":"bafkone","type":"scene","timestamp":"1700000001123","deployer":"{deployer}","pointers":["0,0","0,1"],"content":[{{"file" : "scene.json", "hash" : "bafkfile"}}],"metadata":{{"z":1,"a":2}},"status":"complete",{state},{versions}}}]"#
            )
        );
        let (_, answer) = call(&app, "/entities/versions", Some(body), Default::default()).await;
        assert_eq!(
            answer,
            format!(r#"[{{"pointers":["0,0","0,1"],{versions},{state},"status":"complete"}}]"#)
        );
        let (status, _) = call(
            &app,
            "/entities/active",
            Some(json!({"pointers": [1]})),
            Default::default(),
        )
        .await;
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
        run(
            &db.pool,
            "INSERT INTO ops.file_publications (namespace, key, sha256, size, generation) \
             SELECT 'asset-bundles', format('LOD/%s/bafkone_%s_mac', n, n), sha256('x'), 1, 1 \
             FROM generate_series(0, 2) n",
        )
        .await;
        let (_, body) = call(&app, "/entities/status/0,1", None, Default::default()).await;
        assert_eq!(
            body,
            r#"{"entityId":"bafkone","catalyst":"complete","complete":true,"assetBundles":{"mac":"complete","windows":"complete"},"lods":{"mac":"complete","windows":"pending"}}"#
        );
        db.teardown().await;
    }

    /// Until both platforms are converted the newest complete deployment an
    /// entity replaced is served, however many unconverted ones came between,
    /// unless a converted entity took one of its pointers.
    #[tokio::test]
    async fn a_pending_entity_leaves_what_it_replaced_served() {
        let Some((app, db)) = node().await else {
            return;
        };
        let pool = &db.pool;
        deploy(pool, 5, "bafknew", &["0,0"], None).await;
        deploy(pool, 4, "bafkskipped", &["0,0"], Some(5)).await;
        deploy(pool, 3, "bafkold", &["0,0", "0,1"], Some(4)).await;
        deploy(pool, 2, "bafkolder", &["0,0"], Some(3)).await;
        convert(pool, "bafkold", &["mac", "windows"]).await;
        convert(pool, "bafkolder", &["mac", "windows"]).await;
        convert(pool, "bafknew", &["mac"]).await;
        assert_eq!(
            served(&app, "", &["0,0"]).await,
            [is("bafkold", "fallback")]
        );

        deploy(pool, 6, "bafkside", &["0,1"], None).await;
        assert_eq!(
            served(&app, "", &["0,0", "0,1"]).await,
            [is("bafkold", "fallback")]
        );
        convert(pool, "bafkside", &["mac", "windows"]).await;
        assert_eq!(
            served(&app, "", &["0,0", "0,1"]).await,
            [is("bafkside", "complete")]
        );
        convert(pool, "bafknew", &["windows"]).await;
        assert_eq!(
            served(&app, "", &["0,0", "0,1"]).await,
            [is("bafknew", "complete"), is("bafkside", "complete")]
        );
        let sources = Sources {
            registry: String::new(),
            ..Sources::defaults()
        };
        let state = node_on_pool_state(Settings::for_tests(sources), pool.clone()).await;
        assert!(state.content.denylist.operator_insert("bafknew"));
        let denying = super::super::routes(state);
        assert_eq!(
            served(&denying, "", &["0,0", "0,1"]).await,
            [is("bafkside", "complete")]
        );
        db.teardown().await;
    }

    /// A world's scenes are only served under its name, without case, and not
    /// while it is blocked.
    #[tokio::test]
    async fn a_worlds_scenes_need_its_name() {
        let Some((app, db)) = node().await else {
            return;
        };
        let pool = &db.pool;
        run(
            pool,
            "INSERT INTO worlds.worlds (name) VALUES ('open.dcl.eth'), ('other.dcl.eth'); \
             INSERT INTO worlds.world_scenes \
               (world_name, entity_id, deployment_auth_chain, entity, deployer, parcels, size) \
             SELECT name, 'bafk' || split_part(name, '.', 1), '[]', \
                    '{\"type\":\"scene\",\"timestamp\":7,\"content\":[],\"metadata\":{\"m\":1}}', \
                    '0xaa', ARRAY['0,0'], 1 FROM worlds.worlds",
        )
        .await;
        for entity in ["bafkopen", "bafkother"] {
            convert(pool, entity, &["mac", "windows"]).await;
        }
        assert!(served(&app, "", &["0,0"]).await.is_empty());
        let named = "?world_name=Open.dcl.eth";
        assert_eq!(
            served(&app, named, &["0,0"]).await,
            [is("bafkopen", "complete")]
        );
        let (_, body) = call(
            &app,
            &format!("/entities/active{named}"),
            Some(json!({"pointers": ["0,0"]})),
            Default::default(),
        )
        .await;
        let entity = &serde_json::from_str::<Value>(&body).unwrap()[0];
        assert_eq!(
            (&entity["timestamp"], &entity["metadata"], &entity["type"]),
            (&json!("7"), &json!({"m": 1}), &json!("scene"))
        );
        run(
            pool,
            "UPDATE worlds.worlds SET blocked_since = now() WHERE name = 'open.dcl.eth'",
        )
        .await;
        assert!(served(&app, named, &["0,0"]).await.is_empty());
        db.teardown().await;
    }

    /// A signed read lists what the signer deployed, the replaced ones last;
    /// a conversion that failed or waits says so.
    #[tokio::test]
    async fn conversion_states_reach_the_status_reads() {
        use crate::shared::signed_fetch::test_support::signed_headers;
        let Some((app, db)) = node().await else {
            return;
        };
        let pool = &db.pool;
        deploy(pool, 1, "bafkgone", &["0,0"], Some(2)).await;
        deploy(pool, 2, "bafkfailed", &["0,0"], None).await;
        deploy(pool, 3, "bafkqueued", &["1,0"], None).await;
        run(
            pool,
            "INSERT INTO ops.abgen_conversion (entity_id, kind, status) \
             VALUES ('bafkfailed', 'content', 'failed'), ('bafkqueued', 'content', 'queued'), \
                    ('bafkgone', 'content', 'converted')",
        )
        .await;
        let (_, body) = call(&app, "/queues/status", None, Default::default()).await;
        assert_eq!(
            body,
            r#"{"windowsPendingJobs":["bafkqueued"],"macPendingJobs":["bafkqueued"],"webglPendingJobs":[]}"#
        );
        let headers = signed_headers("get", "/entities/status", "{}", true).await;
        let (status, body) = call(&app, "/entities/status", None, headers).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let answer: Vec<Value> = serde_json::from_str(&body).unwrap();
        let states: Vec<_> = answer
            .iter()
            .map(|e| (e["entityId"].clone(), e["assetBundles"]["mac"].clone()))
            .collect();
        assert_eq!(
            states,
            [
                (json!("bafkqueued"), json!("pending")),
                (json!("bafkfailed"), json!("failed")),
                (json!("bafkgone"), json!("pending")),
            ]
        );
        let (status, _) = call(&app, "/entities/status/bafkgone", None, Default::default()).await;
        assert_eq!(status, StatusCode::OK);
        let (status, _) = call(&app, "/entities/status/9,9", None, Default::default()).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        db.teardown().await;
    }
}
