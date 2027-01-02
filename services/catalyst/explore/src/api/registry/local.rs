//! The Registry's reads answered from this node's own rows, when no metadata
//! source is set, and the status of an entity its source does not know: the entities from the content and Worlds catalogues, their
//! bundles from the stored manifests (`ops.asset_bundle_manifests`) and the
//! pending conversions from `ops.abgen_conversion`. The shapes are the
//! Registry's (`decentraland/asset-bundle-registry@0815cc5`).
//!
//! A platform is complete when its manifest is stored, which happens only
//! once every file it lists is published here. An entity is served when mac
//! and windows both are. Until then the newest complete deployment it
//! replaced is served in its place, as `fallback`; the holding rule keeps
//! that one's bundles meanwhile (`ab_cdn::held_sql`), and
//! `ab_cdn::store_active` stores what is missing. The Worlds catalogue keeps
//! no replaced scene, so a world's has no fallback; which of its scenes are
//! served is the worlds area's rule, the one of its manifest
//! (`WorldLayouts::scenes`).

use std::collections::{HashMap, HashSet};

use serde::Serialize;
use serde_json::value::RawValue;
use sqlx::{PgConnection, PgPool};

use crate::publication::manifests::both_stored_sql;

/// The platforms the Registry tracks, in the order its rows use.
const PLATFORMS: [&str; 2] = ["mac", "windows"];
/// A read is unauthenticated: one that takes this long is refused.
const STATEMENT_TIMEOUT: &str = "SET LOCAL statement_timeout = '5s'";
/// The LOD levels the producer writes for a scene.
const LOD_LEVELS: [u8; 3] = [0, 1, 2];

/// The deployed types the converter takes.
macro_rules! converted_types {
    () => {
        "('scene', 'wearable', 'emote')"
    };
}

/// This node unpublished the entity id expression `$id`.
macro_rules! unpublished_sql {
    ($id:literal) => {
        concat!(
            "EXISTS (SELECT 1 FROM content.local_entities le WHERE le.entity_id = ",
            $id,
            " AND le.tombstoned_at IS NOT NULL)"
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

/// The scenes of one world the Registry serves, as the worlds area names them.
pub struct WorldScenes {
    /// The name as the catalogue keys it, in lowercase.
    pub world: String,
    pub entities: Vec<String>,
}

/// One read's transaction: a single connection and snapshot, each statement
/// bounded by [`STATEMENT_TIMEOUT`].
async fn begin(pool: &PgPool) -> sqlx::Result<sqlx::Transaction<'static, sqlx::Postgres>> {
    let mut tx = pool
        .begin_with("BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .await?;
    sqlx::query(STATEMENT_TIMEOUT).execute(&mut *tx).await?;
    Ok(tx)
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
async fn stored(conn: &mut PgConnection, ids: &[String]) -> sqlx::Result<HashMap<String, Stored>> {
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
    // Only a manifest that parsed as a success is stored.
    let manifests: Vec<(String, Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT m.key, b.j ->> 'version', b.j ->> 'date' FROM ops.asset_bundle_manifests m \
         CROSS JOIN LATERAL (SELECT convert_from(m.body, 'UTF8')::json AS j) b \
         WHERE m.key = ANY($1) AND m.retired_at IS NULL",
    )
    .bind(&keys)
    .fetch_all(&mut *conn)
    .await?;
    let lods: Vec<String> = sqlx::query_scalar(
        "SELECT key FROM ops.file_publications \
         WHERE namespace = $1 AND key = ANY($2) AND sha256 IS NOT NULL",
    )
    .bind(crate::publication::ASSET_BUNDLES)
    .bind(&lods)
    .fetch_all(&mut *conn)
    .await?;
    let failed: Vec<String> = sqlx::query_scalar(
        "SELECT entity_id FROM ops.abgen_conversion \
         WHERE entity_id = ANY($1) AND status = 'failed'",
    )
    .bind(ids)
    .fetch_all(conn)
    .await?;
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

/// The live entities of the content catalogue at `pointers`.
async fn live(conn: &mut PgConnection, pointers: &[String]) -> sqlx::Result<Vec<EntityRow>> {
    sqlx::query_as(concat!(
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
    .fetch_all(conn)
    .await
}

/// The ones of a world's `scenes` at `pointers`. The parcels are compared
/// here: a world read names every parcel of a world, up to 90,601 of them,
/// and SQL array overlap compares each pair.
async fn world_live(
    conn: &mut PgConnection,
    pointers: &[String],
    scenes: &WorldScenes,
) -> sqlx::Result<Vec<EntityRow>> {
    let mut rows: Vec<EntityRow> = sqlx::query_as(
        "SELECT s.entity_id AS id, COALESCE(s.entity ->> 'type', 'scene') AS kind, \
                COALESCE(s.entity ->> 'timestamp', '0') AS timestamp, s.deployer, \
                s.parcels AS pointers, COALESCE(s.entity -> 'content', '[]'::jsonb)::text AS content, \
                (s.entity -> 'metadata')::text AS metadata \
         FROM worlds.world_scenes s \
         WHERE s.world_name = $1 AND s.entity_id = ANY($2) \
         ORDER BY s.created_at DESC, s.entity_id",
    )
    .bind(&scenes.world)
    .bind(&scenes.entities)
    .fetch_all(conn)
    .await?;
    let asked: HashSet<&str> = pointers.iter().map(String::as_str).collect();
    rows.retain(|row| row.pointers.iter().any(|p| asked.contains(p.as_str())));
    Ok(rows)
}

/// The complete deployments that stand in at `pointers` for live ones not
/// converted yet, newest first. Each is decided from its own row, so the
/// answer for a pointer does not depend on the others asked with it: the
/// deployments that replaced it, one after the other, lead to a live one
/// through none that is complete, and no newer deployment on any of its
/// pointers is complete. An unpublished deployment is not served, and ends
/// the walk: its parcels were left empty.
async fn fallbacks(conn: &mut PgConnection, pointers: &[String]) -> sqlx::Result<Vec<EntityRow>> {
    if pointers.is_empty() {
        return Ok(Vec::new());
    }
    sqlx::query_as(concat!(
        "WITH RECURSIVE past AS MATERIALIZED ( \
           SELECT o.id, o.deleter_deployment FROM content.deployments o \
           WHERE o.entity_pointers && $1 AND o.deleter_deployment IS NOT NULL \
             AND o.entity_type IN ",
        converted_types!(),
        " AND ",
        both_stored_sql!("o.entity_id"),
        " AND NOT ",
        unpublished_sql!("o.entity_id"),
        "), chain AS ( \
           SELECT past.id, past.deleter_deployment AS next, NULL::text AS entity_id, 0 AS depth \
           FROM past \
           UNION ALL \
           SELECT chain.id, n.deleter_deployment, n.entity_id, chain.depth + 1 \
           FROM chain JOIN content.deployments n ON n.id = chain.next \
           WHERE chain.depth < 16 AND NOT ",
        both_stored_sql!("n.entity_id"),
        " AND NOT ",
        unpublished_sql!("n.entity_id"),
        ") SELECT ",
        entity_columns!(),
        " FROM content.deployments d \
         WHERE d.id IN (SELECT chain.id FROM chain \
                        JOIN content.active_pointers a ON a.entity_id = chain.entity_id \
                        WHERE chain.next IS NULL) \
           AND NOT EXISTS (SELECT 1 FROM content.deployments n \
                           WHERE n.entity_pointers && d.entity_pointers \
                             AND (n.entity_timestamp, n.entity_id) > (d.entity_timestamp, d.entity_id) \
                             AND n.entity_type IN ",
        converted_types!(),
        " AND (",
        both_stored_sql!("n.entity_id"),
        " OR ",
        unpublished_sql!("n.entity_id"),
        ")) ORDER BY d.entity_timestamp DESC, d.entity_id DESC"
    ))
    .bind(pointers)
    .fetch_all(conn)
    .await
}

/// The entities whose bundles a client can load at `pointers`: the live ones
/// that are complete, then what the others replaced. With `world` they are
/// that world's scenes. The pointers are lowercased and each asked once.
pub async fn active(
    pool: &PgPool,
    pointers: Vec<String>,
    world: Option<&WorldScenes>,
) -> anyhow::Result<Vec<Entity>> {
    let mut tx = begin(pool).await?;
    let live = match world {
        Some(scenes) => world_live(&mut tx, &pointers, scenes).await?,
        None => live(&mut tx, &pointers).await?,
    };
    let ids: Vec<String> = live.iter().map(|row| row.id.clone()).collect();
    let mut bundles = stored(&mut tx, &ids).await?;
    let mut rows: Vec<(EntityRow, State)> = live
        .into_iter()
        .filter(|row| bundles.get(&row.id).is_some_and(Stored::complete))
        .map(|row| (row, State::Complete))
        .collect();
    if world.is_none() {
        let served: HashSet<&str> = rows
            .iter()
            .flat_map(|(row, _)| row.pointers.iter().map(String::as_str))
            .collect();
        let open: Vec<String> = pointers
            .into_iter()
            .filter(|p| !served.contains(p.as_str()))
            .collect();
        let past = fallbacks(&mut tx, &open).await?;
        let ids: Vec<String> = past.iter().map(|row| row.id.clone()).collect();
        bundles.extend(stored(&mut tx, &ids).await?);
        rows.extend(past.into_iter().map(|row| (row, State::Fallback)));
    }
    tx.commit().await?;
    rows.into_iter()
        .filter_map(|(row, status)| Some((bundles.remove(&row.id)?, row, status)))
        .map(|(stored, row, status)| {
            Ok(Entity {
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
            })
        })
        .collect()
}

async fn statuses(conn: &mut PgConnection, ids: Vec<String>) -> sqlx::Result<Vec<EntityStatus>> {
    let mut stored = stored(conn, &ids).await?;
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

/// When [`status`] reads an entity's bundles as complete.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CompleteWhen {
    /// Its manifests are stored here, which is when this node serves it.
    Stored,
    /// Its manifests are stored here or its conversion ended `converted`. With
    /// a metadata source no job stores what a failed publication left out, and
    /// `/ab-cdn` fetches it from the conversion results on request.
    Converted,
}

/// The status of an entity by its id, a replaced one included, else of the
/// newest entity at that pointer.
pub async fn status(
    pool: &PgPool,
    id_or_pointer: &str,
    world: Option<&WorldScenes>,
    complete_when: CompleteWhen,
) -> sqlx::Result<Option<EntityStatus>> {
    let mut tx = begin(pool).await?;
    let mut id: Option<String> = sqlx::query_scalar(concat!(
        "SELECT entity_id FROM content.deployments WHERE entity_id = $1 AND entity_type IN ",
        converted_types!(),
        " UNION ALL SELECT entity_id FROM worlds.world_scenes WHERE entity_id = $1 LIMIT 1"
    ))
    .bind(id_or_pointer)
    .fetch_optional(&mut *tx)
    .await?;
    if id.is_none() {
        let pointer = [id_or_pointer.to_lowercase()];
        let rows = match world {
            Some(scenes) => world_live(&mut tx, &pointer, scenes).await?,
            None => live(&mut tx, &pointer).await?,
        };
        id = rows.into_iter().next().map(|row| row.id);
    }
    let mut found = statuses(&mut tx, id.into_iter().collect()).await?.pop();
    if complete_when == CompleteWhen::Converted
        && let Some(status) = found.as_mut().filter(|status| !status.complete)
    {
        // One conversion makes both platforms.
        status.complete = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM ops.abgen_conversion \
                            WHERE entity_id = $1 AND status = 'converted')",
        )
        .bind(&status.entity_id)
        .fetch_one(&mut *tx)
        .await?;
        if status.complete {
            status.asset_bundles = Tracked {
                mac: State::Complete,
                windows: State::Complete,
            };
        }
    }
    tx.commit().await?;
    Ok(found)
}

/// The statuses of what `owner` (a lowercased address) deployed: the live
/// entities, then the replaced ones, newest first.
pub async fn statuses_of(pool: &PgPool, owner: &str) -> sqlx::Result<Vec<EntityStatus>> {
    let mut tx = begin(pool).await?;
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
    .fetch_all(&mut *tx)
    .await?;
    let found = statuses(&mut tx, ids).await?;
    tx.commit().await?;
    Ok(found)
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

    use crate::api::registry::{WorldLayout, WorldLayouts};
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

    /// Serves every scene of `open.dcl.eth` and no other world.
    struct OpenWorld(PgPool);

    impl WorldLayouts for OpenWorld {
        fn layout<'a>(
            &'a self,
            _world: &'a str,
            _denylist: &'a crate::content::Denylist,
        ) -> futures::future::BoxFuture<'a, anyhow::Result<Option<WorldLayout>>> {
            Box::pin(async { Ok(None) })
        }

        fn scenes<'a>(
            &'a self,
            world: &'a str,
        ) -> futures::future::BoxFuture<'a, anyhow::Result<Vec<String>>> {
            Box::pin(async move {
                if !world.eq_ignore_ascii_case("open.dcl.eth") {
                    return Ok(Vec::new());
                }
                Ok(sqlx::query_scalar(
                    "SELECT entity_id FROM worlds.world_scenes WHERE world_name = 'open.dcl.eth'",
                )
                .fetch_all(&self.0)
                .await?)
            })
        }
    }

    async fn node() -> Option<(axum::Router, ScratchDb)> {
        let db = scratch_database().await?;
        let mut sources = Sources::defaults();
        sources.registry = String::new();
        let state = node_on_pool_state(Settings::for_tests(sources), db.pool.clone()).await;
        assert!(state.attach_world_layouts(std::sync::Arc::new(OpenWorld(db.pool.clone()))));
        Some((super::super::routes(state), db))
    }

    /// [`node`] with a metadata source that answers `source` to every read.
    async fn node_with_source(db: &ScratchDb, source: (StatusCode, &'static str)) -> axum::Router {
        use std::future::IntoFuture;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut sources = Sources::defaults();
        sources.registry = format!("http://{}", listener.local_addr().unwrap());
        let origin = axum::Router::new().fallback(move || async move { source });
        tokio::spawn(axum::serve(listener, origin).into_future());
        let state = node_on_pool_state(Settings::for_tests(sources), db.pool.clone()).await;
        assert!(state.attach_world_layouts(std::sync::Arc::new(OpenWorld(db.pool.clone()))));
        super::super::routes(state)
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

    /// What stands in for a pending entity does not depend on which of its
    /// pointers are asked together.
    #[tokio::test]
    async fn a_fallback_is_the_same_however_the_pointers_are_grouped() {
        let Some((app, db)) = node().await else {
            return;
        };
        let pool = &db.pool;
        // The successor took one of the two parcels: the other has no live entity.
        deploy(pool, 1, "bafkwide", &["0,0", "0,1"], Some(2)).await;
        deploy(pool, 2, "bafknarrow", &["0,0"], None).await;
        convert(pool, "bafkwide", &["mac", "windows"]).await;
        for asked in [&["0,0"][..], &["0,1"], &["0,1", "0,0", "0,1"]] {
            assert_eq!(
                served(&app, "", asked).await,
                [is("bafkwide", "fallback")],
                "{asked:?}"
            );
        }

        // A newer complete deployment took `6,1` from the wide one.
        deploy(pool, 10, "bafkroot", &["6,0", "6,1"], Some(11)).await;
        deploy(pool, 11, "bafkunconverted", &["6,0"], Some(13)).await;
        deploy(pool, 12, "bafkright", &["6,1"], Some(13)).await;
        deploy(pool, 13, "bafkboth", &["6,0", "6,1"], None).await;
        convert(pool, "bafkroot", &["mac", "windows"]).await;
        convert(pool, "bafkright", &["mac", "windows"]).await;
        assert!(served(&app, "", &["6,0"]).await.is_empty());
        for asked in [&["6,1"][..], &["6,0", "6,1"]] {
            assert_eq!(
                served(&app, "", asked).await,
                [is("bafkright", "fallback")],
                "{asked:?}"
            );
        }
        db.teardown().await;
    }

    /// Unpublishing left the parcels empty: what was there does not come back
    /// while the next scene converts, neither the scene unpublished nor the
    /// one it had replaced.
    #[tokio::test]
    async fn an_unpublished_scene_is_no_fallback_and_ends_the_walk() {
        let Some((app, db)) = node().await else {
            return;
        };
        let pool = &db.pool;
        deploy(pool, 1, "bafkbefore", &["0,0", "0,1"], Some(2)).await;
        deploy(pool, 2, "bafkgone", &["0,0"], Some(3)).await;
        deploy(pool, 3, "bafknext", &["0,0"], None).await;
        convert(pool, "bafkbefore", &["mac", "windows"]).await;
        assert_eq!(
            served(&app, "", &["0,0"]).await,
            [is("bafkbefore", "fallback")]
        );
        run(
            pool,
            "INSERT INTO content.local_entities (entity_id, signer, tombstoned_at) \
             VALUES ('bafkgone', '0xaa', now())",
        )
        .await;
        assert!(served(&app, "", &["0,0", "0,1"]).await.is_empty());
        convert(pool, "bafkgone", &["mac", "windows"]).await;
        assert!(served(&app, "", &["0,0", "0,1"]).await.is_empty());
        db.teardown().await;
    }

    /// A world read names every parcel of its world, and a scene can have as
    /// many: the two are matched within the statement timeout. Malformed
    /// pointers match nothing, and a read of the content catalogue is capped.
    #[tokio::test]
    async fn the_largest_reads_are_bounded() {
        let Some((app, db)) = node().await else {
            return;
        };
        let pool = &db.pool;
        run(
            pool,
            "INSERT INTO worlds.worlds (name) VALUES ('open.dcl.eth'); \
             INSERT INTO worlds.world_scenes \
               (world_name, entity_id, deployment_auth_chain, entity, deployer, parcels, size) \
             SELECT 'open.dcl.eth', 'bafkhuge', '[]', '{}', '0xaa', \
                    array_agg(x || ',' || y), 1 \
             FROM generate_series(-150, 150) x, generate_series(-150, 150) y",
        )
        .await;
        convert(pool, "bafkhuge", &["mac", "windows"]).await;
        let all: Vec<String> = (-150..=150)
            .flat_map(|x| (-150..=150).map(move |y| format!("{x},{y}")))
            .collect();
        let all: Vec<&str> = all.iter().map(String::as_str).collect();
        let started = std::time::Instant::now();
        assert_eq!(
            served(&app, "?world_name=open.dcl.eth", &all).await,
            [is("bafkhuge", "complete")]
        );
        assert!(started.elapsed() < std::time::Duration::from_secs(10));
        for unknown in ["", "nowhere", "0,0\0"] {
            assert!(served(&app, "", &[unknown]).await.is_empty());
            let world = served(&app, "?world_name=open.dcl.eth", &[unknown]).await;
            assert!(world.is_empty(), "{unknown:?}");
        }
        let many = &all[..super::super::LOCAL_POINTERS + 1];
        let (status, _) = call(
            &app,
            "/entities/active",
            Some(json!({"pointers": many})),
            Default::default(),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(served(&app, "", &many[1..]).await.is_empty());
        db.teardown().await;
    }

    /// A world's scenes are only served under its name, without case, and only
    /// those the worlds area names.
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
        // Its manifest is empty here: a world without a layout, never cached.
        let request = axum::http::Request::get("/worlds/other.dcl.eth/manifest")
            .body(axum::body::Body::empty())
            .unwrap();
        let response = tower::ServiceExt::oneshot(app.clone(), request)
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["cache-control"], "no-store");
        let other = "?world_name=other.dcl.eth";
        assert!(served(&app, other, &["0,0"]).await.is_empty());
        let (status, body) = call(
            &app,
            &format!("/entities/status/0,0{named}"),
            None,
            Default::default(),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, _) = call(
            &app,
            &format!("/entities/status/0,0{other}"),
            None,
            Default::default(),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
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

    /// A world scene published here is unknown to the source: its `404` gives
    /// way to this node's rows, by id and by the world's pointer, through the
    /// whole conversion. What neither knows keeps the source's answer.
    #[tokio::test]
    async fn a_scene_the_source_does_not_know_answers_from_the_nodes_rows() {
        let Some(db) = scratch_database().await else {
            return;
        };
        let pool = &db.pool;
        let unknown = r#"{"ok":false,"message":"from the source"}"#;
        let app = node_with_source(&db, (StatusCode::NOT_FOUND, unknown)).await;
        run(
            pool,
            "INSERT INTO worlds.worlds (name) VALUES ('open.dcl.eth'); \
             INSERT INTO worlds.world_scenes \
               (world_name, entity_id, deployment_auth_chain, entity, deployer, parcels, size) \
             VALUES ('open.dcl.eth', 'bafkworld', '[]', '{}', '0xaa', ARRAY['0,0'], 1); \
             INSERT INTO ops.abgen_conversion (entity_id, kind, status) \
             VALUES ('bafkworld', 'world', 'queued')",
        )
        .await;
        let status = async |path: &str| {
            let path = format!("/entities/status/{path}");
            let (status, body) = call(&app, &path, None, Default::default()).await;
            assert_eq!(status, StatusCode::OK, "{path}: {body}");
            let body: Value = serde_json::from_str(&body).unwrap();
            assert_eq!(
                (&body["entityId"], &body["catalyst"]),
                (&json!("bafkworld"), &json!("complete"))
            );
            (body["complete"].clone(), body["assetBundles"].clone())
        };
        let both = |state: &str| json!({"mac": state, "windows": state});
        let paths = [
            "bafkworld",
            "bafkworld?world_name=open.dcl.eth",
            "0,0?world_name=open.dcl.eth",
        ];
        for (conversion, complete, bundles) in [
            ("queued", false, "pending"),
            ("failed", false, "failed"),
            // Its publication here failed: no manifest is stored.
            ("converted", true, "complete"),
        ] {
            sqlx::query("UPDATE ops.abgen_conversion SET status = $1")
                .bind(conversion)
                .execute(pool)
                .await
                .unwrap();
            for path in paths {
                assert_eq!(
                    status(path).await,
                    (json!(complete), both(bundles)),
                    "{conversion} {path}"
                );
            }
        }
        run(pool, "DELETE FROM ops.abgen_conversion").await;
        assert_eq!(status("bafkworld").await, (json!(false), both("pending")));
        convert(pool, "bafkworld", &["mac", "windows"]).await;
        assert_eq!(status("bafkworld").await, (json!(true), both("complete")));

        for path in ["bafkunknown", "0,0", "9,9?world_name=open.dcl.eth", "a%00"] {
            let path = format!("/entities/status/{path}");
            assert_eq!(
                call(&app, &path, None, Default::default()).await,
                (StatusCode::NOT_FOUND, unknown.to_string()),
                "{path}"
            );
        }
        pool.close().await;
        let (status, _) = call(&app, "/entities/status/bafkworld", None, Default::default()).await;
        assert_eq!(status, StatusCode::BAD_GATEWAY);
        db.teardown().await;
    }

    /// Only the source's `404` is replaced: an entity it knows, and a failure
    /// of its own, are passed on although this node holds the entity.
    #[tokio::test]
    async fn any_other_status_of_the_source_is_passed_on() {
        let Some(db) = scratch_database().await else {
            return;
        };
        deploy(&db.pool, 1, "bafkone", &["0,0"], None).await;
        convert(&db.pool, "bafkone", &["mac", "windows"]).await;
        for source in [
            (StatusCode::OK, r#"{"entityId":"bafkone","complete":false}"#),
            (StatusCode::SERVICE_UNAVAILABLE, "busy"),
        ] {
            let app = node_with_source(&db, source).await;
            assert_eq!(
                call(&app, "/entities/status/bafkone", None, Default::default()).await,
                (source.0, source.1.to_string())
            );
        }
        db.teardown().await;
    }
}
