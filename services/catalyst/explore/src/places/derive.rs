//! The place catalogue derived from this node's own scene deployments (the
//! old `place-catalog-sync`, `PLACES_DERIVE_FROM_CONTENT`), a job over
//! `content.deployments` that composes with the places mirror:
//!
//! - [`DeriveScope::All`] (`PLACES_DERIVE_FROM_CONTENT` without
//!   `PLACES_MIRROR_UPSTREAM`, the old production mode): every active scene
//!   becomes a place row, `raw.source = "content"`. A place takes its id
//!   from the deployment that creates it and keeps it while each
//!   redeployment is the same place ([`assign_ids`]).
//! - [`DeriveScope::Local`] (every other node): only the scenes this node
//!   accepted itself (`content.local_entities`, not tombstoned), so a local
//!   deploy appears among the places whether or not the upstream catalogue
//!   is mirrored beside it. These rows are `origin = 'local'`, which the
//!   places mirror's retire and sweep spare (the document keeps the older
//!   marker, `raw.local = true`, by which the mirror reclassifies a row an
//!   older binary derived).
//!
//! Either scope also lists the worlds this node publishes itself in
//! `explore.place_world_local` (`raw.source = "worlds"`, keyed by the world's
//! name), from `worlds.worlds` and its local `worlds.world_scenes`; the
//! mirrored row of such a world goes, and the places mirror skips it.
//!
//! Source: `content.deployments` (active, `entity_type = 'scene'`) with
//! `content.content_files` (the navmap thumbnail) and `content.local_entities`.
//! Committed world edits queue targeted refreshes. A full reconciliation runs
//! every `PLACES_DERIVE_INTERVAL_SECS`; a pass stamps
//! `fetched_at` on every row it derives and prunes the derived rows it did not
//! stamp (a scene undeployed, overwritten or unpublished). Rebuild: the same
//! pass (every derived row is recomputed from its deployment; the operator's
//! keys in `raw` and the moderation overlay survive). A derived row never
//! overwrites a mirrored one on an id collision: the upstream is the
//! authority for the rows it lists.
//!
//! Every derived row records the entity it was derived from in
//! `raw.entity_id`, which tells a pass a new place, a redeployment and an
//! unchanged one apart; with `PLACES_INGESTION_WEBHOOK` set, those changes,
//! the places a deployment overwrote and the ingestion errors are queued as
//! notices in the transaction that writes them
//! ([`super::ingestion_notices`]).

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use anyhow::Result;
use chrono::{DateTime, NaiveDateTime, Utc};
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool, Row};

use super::ingestion_notices::{Change, Kind, Notices, PassNotices, Problem, Pruned, SceneError};
use super::query::{EXCLUDE_FROM_RANKING_SQL, raw_float8_sql};
use crate::jobs::{Jobs, PeriodicCfg};

pub const JOB_NAME: &str = "places-derive";
pub const PAGE: i64 = 1000;
/// deployments.id is a plain `integer` sequence, so the walk starts below every
/// row it can hold.
pub const BEFORE_FIRST_SCENE: i32 = i32::MIN;
pub const DEFAULT_INTERVAL: Duration = Duration::from_secs(300);
const WORLD_UPDATE_INTERVAL: Duration = Duration::from_secs(2);
const WORLD_UPDATE_MAX_RETRY: Duration = Duration::from_secs(30);
const WORLD_UPDATE_BATCH: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeriveScope {
    /// Every active scene deployment (the old derive mode).
    All,
    /// The scenes this node accepted itself.
    Local,
}

impl DeriveScope {
    /// The old rule: the node derives its whole catalogue from its content
    /// when asked to and when no upstream catalogue is mirrored; otherwise it
    /// derives its own scenes only.
    pub fn resolve(derive_from_content: bool, places_mirrored: bool) -> Self {
        if derive_from_content && !places_mirrored {
            Self::All
        } else {
            Self::Local
        }
    }
}

pub struct DerivedPlace {
    pub id: String,
    pub base_position: String,
    pub title: Option<String>,
    pub description: Option<String>,
    pub creator_address: Option<String>,
    pub content_rating: Option<String>,
    pub deployed_at: Option<NaiveDateTime>,
    pub raw: Value,
    /// A scene this node accepted itself (`explore.place.origin = 'local'`).
    pub local: bool,
}

fn scene_json(metadata: &Value) -> &Value {
    metadata.get("v").unwrap_or(metadata)
}

/// A scene's base parcel: the one it declares, else its first pointer. `None`
/// for metadata that is not a scene.
fn scene_base(metadata: &Value, pointers: &[String]) -> Option<String> {
    let scene = scene_json(metadata).get("scene")?;
    non_empty(scene.get("base").and_then(Value::as_str)).or_else(|| pointers.first().cloned())
}

fn non_empty(s: Option<&str>) -> Option<String> {
    s.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn str_array(v: Option<&Value>) -> Vec<String> {
    v.and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// Creator categories follow the upstream active catalogue: at most three,
/// deduplicated in tag order. Editorial categories are operator authority, and
/// `poi` comes from the points-of-interest list ([`super::poi`]).
fn creator_categories(tags: &[String]) -> Vec<String> {
    let mut categories = Vec::new();
    for tag in tags {
        if tag != "poi"
            && tag != "featured"
            && super::handlers::category_i18n_en(tag).is_some()
            && !categories.contains(tag)
        {
            categories.push(tag.clone());
            if categories.len() == 3 {
                break;
            }
        }
    }
    categories
}

pub fn derive(
    deployer_address: &str,
    pointers: &[String],
    deployed_at: Option<NaiveDateTime>,
    metadata: &Value,
    thumbnail_hash: Option<&str>,
    content_public_url: &str,
    local: bool,
) -> Option<DerivedPlace> {
    let m = scene_json(metadata);
    let scene = m.get("scene")?;
    let base = scene_base(metadata, pointers)?;
    let display = m.get("display");
    let title = non_empty(display.and_then(|d| d.get("title")).and_then(Value::as_str));
    let description = non_empty(
        display
            .and_then(|d| d.get("description"))
            .and_then(Value::as_str),
    );
    let contact = m.get("contact");
    let contact_name = non_empty(contact.and_then(|c| c.get("name")).and_then(Value::as_str));
    let contact_email = non_empty(contact.and_then(|c| c.get("email")).and_then(Value::as_str));
    let content_rating = non_empty(
        m.get("policy")
            .and_then(|p| p.get("contentRating"))
            .and_then(Value::as_str),
    );
    let mut positions = str_array(scene.get("parcels"));
    if positions.is_empty() {
        positions.push(base.clone());
    }
    let tags = str_array(m.get("tags"));
    let image = thumbnail_hash.map(|h| {
        format!(
            "{}/contents/{}",
            content_public_url.trim_end_matches('/'),
            h
        )
    });
    // Curation identity comes from the signed deployment, never scene-authored metadata.
    let creator_address = non_empty(Some(deployer_address)).map(|s| s.to_lowercase());
    let owner = creator_address.clone();
    let categories = creator_categories(&tags);
    // A placeholder: the pass gives the row its place id (`assign_ids`).
    let id = super::parcel_place_id(&base);
    let at = deployed_at.map(|d| DateTime::<Utc>::from_naive_utc_and_offset(d, Utc));
    let mut raw = json!({
        "id": id,
        "title": title,
        "description": description,
        "owner": owner,
        "metadata_owner": non_empty(m.get("owner").and_then(Value::as_str)),
        "metadata_creator": non_empty(m.get("creator").and_then(Value::as_str)),
        "creator_address": creator_address,
        "sdk": non_empty(m.get("runtimeVersion").and_then(Value::as_str)),
        "positions": positions,
        "base_position": base,
        "contact_name": contact_name,
        "contact_email": contact_email,
        "image": image,
        "tags": tags,
        "categories": categories,
        "disabled": false,
        "world": false,
        "deployed_at": at,
        "created_at": at,
        "updated_at": at,
        "source": "content",
    });
    if local {
        raw["local"] = json!(true);
    }
    Some(DerivedPlace {
        id,
        base_position: base,
        title,
        description,
        creator_address,
        content_rating,
        deployed_at,
        raw,
        local,
    })
}

/// Keyset, never OFFSET: an undeployment sets deleter_deployment mid-scan and
/// shifts every later OFFSET window back a row, so a still-served scene goes
/// unvisited and the prune then deletes it on its stale fetched_at. `$3`
/// false walks every active scene, true only the local ones; a tombstoned
/// local scene (unpublished) is never derived.
pub const SELECT_SCENES: &str = r#"
    SELECT
        d.id,
        d.entity_id,
        d.deployer_address,
        d.entity_pointers,
        d.entity_timestamp AS deployed_at,
        d.local_timestamp,
        (d.entity_metadata::jsonb) AS meta,
        (le.entity_id IS NOT NULL) AS local,
        (SELECT cf.content_hash FROM content.content_files cf
          WHERE cf.deployment = d.id
            AND cf.key = (d.entity_metadata::jsonb)->'v'->'display'->>'navmapThumbnail'
          LIMIT 1) AS thumbnail_hash,
        (SELECT cf.content_hash FROM content.content_files cf
          WHERE cf.deployment = d.id AND cf.key = 'scene.json'
          LIMIT 1) AS scene_json_hash
    FROM content.deployments d
    LEFT JOIN content.local_entities le ON le.entity_id = d.entity_id
    WHERE d.entity_type = 'scene' AND d.deleter_deployment IS NULL AND d.id > $2
      AND (le.entity_id IS NOT NULL OR NOT $3)
      AND le.tombstoned_at IS NULL
    ORDER BY d.id
    LIMIT $1
"#;

/// Every raw key an operator writes outside this rebuild has to be named in the
/// preservation object: the pass rebuilds `raw` wholesale from the deployment,
/// so a key it does not carry forward is erased by the next pass. The
/// moderation overlay (`place_moderation`) decides `disabled`, `highlighted`
/// and `content_rating` of a new row; an existing row keeps its own, and its
/// `poi` and `featured` categories ([`super::poi`] keeps `poi`). A row the
/// places mirror wrote is left to the mirror. Each written row answers
/// whether it was inserted and the entity it held before (`prev`, read in the
/// statement's snapshot).
const UPSERT: &str = r#"
    WITH prev AS (
        SELECT id, raw->>'entity_id' AS entity_id FROM explore.place WHERE id = ANY($1::text[])
    )
    INSERT INTO explore.place
        (id, base_position, title, description, creator_address, content_rating,
         categories, likes, dislikes, favorites, deployed_at, disabled, highlighted,
         raw, fetched_at, origin)
    SELECT u.id, u.base_position, u.title, u.description, u.creator_address,
           -- a scene's policy.contentRating may spell pending PR; the stored
           -- code is RP (places::moderation)
           COALESCE(m.content_rating, CASE WHEN u.content_rating = 'PR' THEN 'RP' ELSE u.content_rating END),
           ARRAY(SELECT jsonb_array_elements_text(u.raw->'categories')), 0, 0, 0,
           u.deployed_at, COALESCE(m.disabled, false), COALESCE(m.highlighted, false),
           u.raw || COALESCE(r.overlay, '{}'::jsonb)
               -- a new row disabled by an operator carries the disable's instant and reason
               || CASE WHEN m.disabled IS TRUE THEN jsonb_build_object(
                           'disabled_at', to_char(m.disabled_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                           'disabled_reason', m.reason)
                       ELSE '{}'::jsonb END,
           timezone('UTC', now()), u.origin
    FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[],
                $7::timestamp[], $8::jsonb[], $9::text[])
         AS u(id, base_position, title, description, creator_address, content_rating,
              deployed_at, raw, origin)
    LEFT JOIN explore.place_moderation m ON m.place_id = u.id
    LEFT JOIN explore.place_ranking r ON r.place_id = u.id
    ON CONFLICT (id) DO UPDATE SET
        base_position   = EXCLUDED.base_position,
        title           = EXCLUDED.title,
        description     = EXCLUDED.description,
        creator_address = EXCLUDED.creator_address,
        categories = CASE WHEN cardinality(EXCLUDED.categories) = 0 THEN explore.place.categories ELSE
            ARRAY(SELECT c FROM unnest(EXCLUDED.categories || explore.place.categories) WITH ORDINALITY AS tags(c, position)
                  WHERE c IN ('poi', 'featured') OR c = ANY(EXCLUDED.categories)
                  GROUP BY c ORDER BY min(position)) END,
        deployed_at     = EXCLUDED.deployed_at,
        raw = EXCLUDED.raw || jsonb_strip_nulls(jsonb_build_object(
            'ranking',              explore.place.raw->'ranking',
            'exclude_from_ranking', explore.place.raw->'exclude_from_ranking',
            'highlighted_image',    explore.place.raw->'highlighted_image',
            'like_score',           explore.place.raw->'like_score',
            'like_rate',            explore.place.raw->'like_rate',
            'created_at',           explore.place.raw->'created_at',
            'disabled_at',          explore.place.raw->'disabled_at',
            'disabled_reason',      explore.place.raw->'disabled_reason'
        )),
        fetched_at = timezone('UTC', now()),
        origin     = EXCLUDED.origin
    WHERE explore.place.raw->>'source' = 'content'
    RETURNING id, (xmax = 0) AS inserted,
              (SELECT prev.entity_id FROM prev WHERE prev.id = explore.place.id) AS previous_entity_id
"#;

/// Overlap candidates for every fresh row of a page at once: `$1` the fresh ids, `$2`
/// each one's positions as a jsonb array.
pub(crate) fn overlapping_places_sql() -> &'static str {
    static SQL: LazyLock<String> = LazyLock::new(|| {
        let ranking = raw_float8_sql("ranking");
        format!(
            r#"
    SELECT f.id AS fresh_id, p.id, p.highlighted, p.creator_address,
           {ranking} AS ranking,
           {EXCLUDE_FROM_RANKING_SQL} AS exclude_from_ranking,
           raw->>'highlighted_image' AS highlighted_image
    FROM unnest($1::text[], $2::jsonb[]) AS f(id, positions)
    JOIN explore.place p
      ON p.id <> f.id AND p.disabled IS FALSE AND p.world IS FALSE
     AND p.raw->'positions' ?| ARRAY(SELECT jsonb_array_elements_text(f.positions))
"#
        )
    });
    &SQL
}

const INHERIT_CURATION: &str = r#"
    UPDATE explore.place
    SET highlighted = u.highlighted,
        raw = raw || jsonb_build_object(
            'ranking',              u.ranking,
            'highlighted_image',    u.highlighted_image,
            'exclude_from_ranking', u.exclude_from_ranking
        )
    FROM unnest($1::text[], $2::boolean[], $3::float8[], $4::text[], $5::boolean[])
         AS u(id, highlighted, ranking, highlighted_image, exclude_from_ranking)
    WHERE explore.place.id = u.id
"#;

/// The derived rows a pass did not stamp: `$1` the pass start.
const PRUNE: &str =
    "DELETE FROM explore.place WHERE raw->>'source' = 'content' AND fetched_at < $1";

/// [`PRUNE`] answering the pruned places, for the overwrite notice.
const PRUNE_RETURNING: &str = "DELETE FROM explore.place WHERE raw->>'source' = 'content' AND fetched_at < $1 \
     RETURNING id, base_position, title, raw->'positions' AS positions";

/// One `explore.place_world_local` row per unblocked world this node publishes
/// itself (no mirror source and a local scene, `worlds::core::store::deploy_scene`;
/// a blocked world is hidden as the worlds listing hides it), keyed
/// by the lowercase name as upstream keys its worlds: the world row's settings
/// with its newest local scene's base parcel, contact and deploy time. `$1` the
/// content public URL the thumbnail is served under. The moderation and ranking
/// overlays apply as in the places mirror; a row this pass did not write is
/// left alone. `raw.entity_id` is that newest scene's entity; `prev` holds
/// each row's entity before the statement.
const UPSERT_LOCAL_WORLDS: &str = r#"
    WITH prev AS (
        SELECT id, raw->>'entity_id' AS entity_id FROM explore.place_world_local
    )
    INSERT INTO explore.place_world_local AS l
        (id, base_position, title, description, creator_address, content_rating,
         categories, deployed_at, disabled, highlighted, raw, fetched_at, world_name, world)
    SELECT u.id, u.base_position, u.title, u.description, u.owner,
           COALESCE(m.content_rating, u.content_rating), u.categories, u.deployed_at,
           COALESCE(m.disabled, false), COALESCE(m.highlighted, false),
           u.raw || COALESCE(r.overlay, '{}'::jsonb)
               -- an operator's disable carries its instant and reason (places::moderation)
               || CASE WHEN m.disabled IS TRUE THEN jsonb_build_object(
                           'disabled_at', to_char(m.disabled_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                           'disabled_reason', m.reason)
                       ELSE '{}'::jsonb END,
           timezone('UTC', now()), u.world_name, true
    FROM (
        SELECT w.name AS id, w.description, w.owner, w.content_rating,
               COALESCE(w.categories, '{}') AS categories, s.created_at AS deployed_at,
               COALESCE(NULLIF(btrim(s.meta->'scene'->>'base'), ''), s.parcels[1], '0,0') AS base_position,
               COALESCE(w.title, NULLIF(btrim(s.meta->'display'->>'title'), '')) AS title,
               CASE WHEN lower(btrim(s.meta->'worldConfiguration'->>'name')) = w.name
                    THEN btrim(s.meta->'worldConfiguration'->>'name') ELSE w.name END AS world_name,
               jsonb_build_object(
                   'title', COALESCE(w.title, NULLIF(btrim(s.meta->'display'->>'title'), '')),
                   'description', w.description,
                   'image', CASE WHEN COALESCE(w.thumbnail_hash, s.thumbnail_hash) IS NOT NULL
                                 THEN rtrim($1, '/') || '/contents/' || COALESCE(w.thumbnail_hash, s.thumbnail_hash) END,
                   'owner', w.owner,
                   'content_rating', w.content_rating,
                   'categories', to_jsonb(COALESCE(w.categories, '{}')),
                   'show_in_places', w.show_in_places,
                   'single_player', w.single_player,
                   'skybox_time', w.skybox_time,
                   'is_private', w.access_type <> 'unrestricted',
                   'settings_version', w.settings_version,
                   'contact_name', NULLIF(btrim(s.meta->'contact'->>'name'), ''),
                   'contact_email', NULLIF(btrim(s.meta->'contact'->>'email'), ''),
                   'sdk', NULLIF(btrim(s.meta->>'runtimeVersion'), ''),
                   'base_position', COALESCE(NULLIF(btrim(s.meta->'scene'->>'base'), ''), s.parcels[1], '0,0'),
                   'disabled', false,
                   'world', true,
                   'deployed_at', to_char(s.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                   'created_at', to_char(w.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                   'updated_at', to_char(GREATEST(w.updated_at, s.created_at), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                   'source', 'worlds',
                   'local', true,
                   'entity_id', s.entity_id
               ) AS raw
        FROM worlds.worlds w
        CROSS JOIN LATERAL (
            SELECT ws.entity_id, ws.entity->'metadata' AS meta, ws.parcels, ws.created_at,
                   (SELECT file->>'hash' FROM jsonb_array_elements(ws.entity->'content') file
                    WHERE file->>'file' = ws.entity->'metadata'->'display'->>'navmapThumbnail'
                    LIMIT 1) AS thumbnail_hash
            FROM worlds.world_scenes ws
            WHERE ws.world_name = w.name AND ws.mirror_source IS NULL
            ORDER BY ws.created_at DESC, ws.entity_id
            LIMIT 1
        ) s
        WHERE w.mirror_source IS NULL AND w.blocked_since IS NULL
          /* affected worlds */
    ) u
    LEFT JOIN explore.place_moderation m ON m.place_id = u.id
    LEFT JOIN explore.place_ranking r ON r.place_id = u.id
    ON CONFLICT (id) DO UPDATE SET
        base_position   = EXCLUDED.base_position,
        title           = EXCLUDED.title,
        description     = EXCLUDED.description,
        creator_address = EXCLUDED.creator_address,
        content_rating  = EXCLUDED.content_rating,
        categories      = EXCLUDED.categories,
        deployed_at     = EXCLUDED.deployed_at,
        disabled        = EXCLUDED.disabled,
        highlighted     = EXCLUDED.highlighted,
        raw             = EXCLUDED.raw,
        fetched_at      = EXCLUDED.fetched_at,
        world_name      = EXCLUDED.world_name
    WHERE l.raw->>'source' = 'worlds'
    RETURNING l.id, (l.xmax = 0) AS inserted,
              (SELECT p.entity_id FROM prev p WHERE p.id = l.id) AS previous_entity_id,
              l.raw->>'entity_id' AS entity_id, l.base_position, l.world_name, l.title,
              l.description, l.raw->>'image' AS image
"#;

/// Upserts the local worlds (`affected` only, or all), queues the notices of
/// the changed ones in the same transaction, and answers the written ids.
async fn upsert_local_worlds(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    content_public_url: &str,
    affected: Option<&[String]>,
    pass: Option<&mut PassNotices<'_>>,
) -> sqlx::Result<Vec<String>> {
    let rows = match affected {
        Some(worlds) => {
            sqlx::query(sqlx::AssertSqlSafe(
                UPSERT_LOCAL_WORLDS
                    .replace("/* affected worlds */", "AND w.name = ANY($2::text[])"),
            ))
            .bind(content_public_url)
            .bind(worlds)
            .fetch_all(&mut **tx)
            .await?
        }
        None => {
            sqlx::query(UPSERT_LOCAL_WORLDS)
                .bind(content_public_url)
                .fetch_all(&mut **tx)
                .await?
        }
    };
    let mut ids = Vec::with_capacity(rows.len());
    let mut changes = Vec::new();
    for row in rows {
        let id: String = row.try_get("id")?;
        let entity_id: Option<String> = row.try_get("entity_id")?;
        let previous: Option<String> = row.try_get("previous_entity_id")?;
        if let Some(entity_id) = entity_id
            && let Some(kind) = Kind::of(row.try_get("inserted")?, previous.as_deref(), &entity_id)
        {
            changes.push(Change {
                kind,
                id: id.clone(),
                entity_id,
                base_position: row.try_get("base_position")?,
                world_name: Some(
                    row.try_get::<Option<String>, _>("world_name")?
                        .unwrap_or_else(|| id.clone()),
                ),
                title: row.try_get("title")?,
                description: row.try_get("description")?,
                image: row.try_get("image")?,
                positions: Vec::new(),
            });
        }
        ids.push(id);
    }
    if let Some(pass) = pass {
        pass.changes(tx, changes).await?;
    }
    Ok(ids)
}

/// The mirror skips published worlds already listed locally or blocked here
/// (`mirror::UPSERT`). Remove any mirror rows predating those conditions.
/// `$1` scopes the deletion to a targeted refresh.
const DISPLACE_MIRRORED_WORLDS: &str = r#"
    DELETE FROM explore.place p USING (
        SELECT l.id AS name FROM explore.place_world_local l
        WHERE l.raw->>'source' = 'worlds'
          AND ($1::text[] IS NULL OR l.id = ANY($1))
        UNION ALL
        SELECT w.name FROM worlds.worlds w
        WHERE w.mirror_source IS NULL AND w.blocked_since IS NOT NULL
          AND ($1::text[] IS NULL OR w.name = ANY($1))
          AND EXISTS (SELECT 1 FROM worlds.world_scenes ws
                      WHERE ws.world_name = w.name AND ws.mirror_source IS NULL)
    ) local
    WHERE p.world IS TRUE AND (p.id = local.name OR lower(p.world_name) = local.name)
"#;

/// The local world rows a pass did not stamp (every local scene unpublished,
/// the world blocked, or mirrored again): `$1` the pass start.
const PRUNE_LOCAL_WORLDS: &str =
    "DELETE FROM explore.place_world_local WHERE raw->>'source' = 'worlds' AND fetched_at < $1";

/// Coalesce edits in the same transaction as the Worlds write. The conflict
/// must lock the pending row through commit so it cannot be drained while
/// this edit is still invisible. Keep its queue position across edits.
pub async fn mark_world_dirty(conn: &mut PgConnection, world_name: &str) -> sqlx::Result<()> {
    sqlx::query(
        "INSERT INTO explore.world_place_updates AS pending (world_name) VALUES ($1)
         ON CONFLICT (world_name) DO UPDATE SET queued_at = pending.queued_at",
    )
    .bind(world_name)
    .execute(conn)
    .await?;
    Ok(())
}

/// Serialize the local projection and world mirror upserts. The transaction
/// lock also orders writes already sent to PostgreSQL around a lease loss.
pub(super) async fn lock_world_projection(conn: &mut PgConnection) -> sqlx::Result<()> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext('explore.world_place_projection'), 0)")
        .execute(conn)
        .await?;
    Ok(())
}

async fn refresh_queued_worlds(
    pool: &PgPool,
    content_public_url: &str,
    notices: Option<&Notices>,
) -> sqlx::Result<usize> {
    let mut tx = pool.begin().await?;
    let worlds: Vec<String> = sqlx::query_scalar(
        "DELETE FROM explore.world_place_updates WHERE world_name IN (
             SELECT world_name FROM explore.world_place_updates
             ORDER BY queued_at, world_name LIMIT $1 FOR UPDATE SKIP LOCKED
         ) RETURNING world_name",
    )
    .bind(crate::casts::len_i64(WORLD_UPDATE_BATCH))
    .fetch_all(&mut *tx)
    .await?;
    if !worlds.is_empty() {
        lock_world_projection(&mut tx).await?;
        let mut pass = notices.map(|cfg| PassNotices::new(cfg, Utc::now().naive_utc()));
        let refreshed =
            upsert_local_worlds(&mut tx, content_public_url, Some(&worlds), pass.as_mut()).await?;
        sqlx::query(DISPLACE_MIRRORED_WORLDS)
            .bind(&worlds)
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "DELETE FROM explore.place_world_local
             WHERE raw->>'source' = 'worlds' AND id = ANY($1) AND id <> ALL($2)",
        )
        .bind(&worlds)
        .bind(&refreshed)
        .execute(&mut *tx)
        .await?;
        if let Some(pass) = pass {
            pass.finish(&mut tx).await?;
        }
    }
    tx.commit().await?;
    Ok(worlds.len())
}

#[derive(Debug, Clone, PartialEq)]
pub struct Curation {
    pub highlighted: bool,
    pub ranking: Option<f64>,
    pub exclude_from_ranking: bool,
    pub highlighted_image: Option<String>,
}

#[derive(Debug, Clone)]
pub struct CurationCandidate {
    pub creator_address: Option<String>,
    pub curation: Curation,
}

/// A fresh place inherits the curation of the one curated place its parcels
/// overlap when the same creator deployed both (a redeploy under a new base
/// parcel keeps its highlight); two curated predecessors, or none, inherit
/// nothing.
pub fn inherited_curation(
    candidates: &[CurationCandidate],
    creator: Option<&str>,
) -> Option<Curation> {
    let creator = creator.filter(|c| !c.is_empty())?;
    let mut curated = candidates.iter().filter(|c| {
        (c.curation.highlighted
            || c.curation.exclude_from_ranking
            || c.curation.ranking.unwrap_or(0.0) > 0.0)
            && c.creator_address.as_deref() == Some(creator)
    });
    let predecessor = curated.next()?;
    if curated.next().is_some() {
        return None;
    }
    Some(predecessor.curation.clone())
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct PassSummary {
    pub derived: usize,
    pub pruned: u64,
}

/// One pass: walk the scenes of `scope` by id, upsert each page, prune the
/// derived rows not stamped; then the local worlds, in one transaction.
pub async fn run_once(
    pool: &PgPool,
    scope: DeriveScope,
    content_public_url: &str,
) -> Result<PassSummary> {
    run_once_with_storage(pool, scope, content_public_url, None, None).await
}

/// A stored scene.json, as read.
enum SceneFile {
    Read(Value),
    /// Withheld or missing: it may become readable without a redeployment.
    Unavailable,
    /// Over the read limit, not JSON, or not a JSON object.
    Invalid,
}

/// The stored, hash-addressed scene.json supplies creator/runtimeVersion.
/// Limit each read to 2 MiB; missing, withheld or malformed metadata keeps
/// the catalogue available without turning a storage fault into an empty pass.
async fn scene_file(
    storage: &crate::storage::Storage,
    entity: &str,
    hash: &str,
) -> Result<SceneFile> {
    const MAX_SCENE_JSON_BYTES: u64 = 2 * 1024 * 1024;
    if storage.denylist().contains_authoritative(entity).await? {
        return Ok(SceneFile::Unavailable);
    }
    let Some(mut file) = storage.open(hash).await? else {
        return Ok(SceneFile::Unavailable);
    };
    if file.size > MAX_SCENE_JSON_BYTES {
        tracing::warn!(
            entity,
            hash,
            size = file.size,
            "place scene.json exceeds metadata read limit"
        );
        return Ok(SceneFile::Invalid);
    }
    let last = file.size.saturating_sub(1);
    let bytes = file.read_range(0, last).await?;
    match serde_json::from_slice::<Value>(&bytes) {
        Ok(value) if value.is_object() => Ok(SceneFile::Read(value)),
        Ok(_) => Ok(SceneFile::Invalid),
        Err(error) => {
            tracing::debug!(entity, hash, %error, "place scene.json is not JSON metadata");
            Ok(SceneFile::Invalid)
        }
    }
}

fn apply_scene_file(place: &mut DerivedPlace, scene: &Value, metadata: &Value) {
    place.raw["metadata_creator"] = json!(
        non_empty(scene.get("creator").and_then(Value::as_str))
            .or_else(|| non_empty(scene_json(metadata).get("creator").and_then(Value::as_str)))
    );
    place.raw["sdk"] = json!(
        non_empty(scene.get("runtimeVersion").and_then(Value::as_str)).or_else(|| non_empty(
            scene_json(metadata)
                .get("runtimeVersion")
                .and_then(Value::as_str)
        ))
    );
}

/// The longest chain of replaced scenes a pass follows back for one place.
/// A chain this long is cut at its last element, which then seeds the id.
const MAX_LINEAGE: usize = 64;

/// Every content-derived row: its id, the entity it is bound to
/// (`raw.entity_id`), its base parcel, its footprint and when a pass last
/// wrote it. Oldest deployment first, so the newest wins a shared key.
const DERIVED_ROWS: &str = "SELECT id, raw->>'entity_id', base_position, \
            ARRAY(SELECT jsonb_array_elements_text( \
                CASE WHEN jsonb_typeof(raw->'positions') = 'array' THEN raw->'positions' ELSE '[]'::jsonb END)), \
            fetched_at \
     FROM explore.place WHERE raw->>'source' = 'content' \
     ORDER BY deployed_at ASC NULLS FIRST, id";

/// A footprint as a map key: its parcels, sorted.
fn footprint_key(parcels: &[String]) -> String {
    let mut parcels: Vec<&str> = parcels.iter().map(String::as_str).collect();
    parcels.sort_unstable();
    parcels.dedup();
    parcels.join(";")
}

/// The content-derived rows as a pass found them, read once: a lookup by
/// entity for each page would filter the whole catalogue a page at a time.
#[derive(Default)]
struct DerivedRows {
    /// Entity to the id of the row bound to it.
    bound: HashMap<String, String>,
    /// The rows that name no entity, keyed by their base parcel, with the
    /// time a pass last wrote each.
    unbound: HashMap<String, NaiveDateTime>,
    /// Base parcel to the bound row on it, as (id, entity).
    by_base: HashMap<String, (String, String)>,
    /// Footprint ([`footprint_key`]) to the bound row with it, as (id, entity).
    by_footprint: HashMap<String, (String, String)>,
}

impl DerivedRows {
    async fn load(pool: &PgPool) -> Result<Self> {
        let mut rows = Self::default();
        type Row = (
            String,
            Option<String>,
            Option<String>,
            Vec<String>,
            NaiveDateTime,
        );
        for (id, entity, base, positions, written) in sqlx::query_as::<_, Row>(DERIVED_ROWS)
            .fetch_all(pool)
            .await?
        {
            match entity {
                Some(entity) => {
                    if let Some(base) = base {
                        rows.by_base.insert(base, (id.clone(), entity.clone()));
                    }
                    if !positions.is_empty() {
                        rows.by_footprint
                            .insert(footprint_key(&positions), (id.clone(), entity.clone()));
                    }
                    rows.bound.insert(entity, id);
                }
                None => {
                    rows.unbound.insert(id, written);
                }
            }
        }
        Ok(rows)
    }

    /// The bound row a scene with no recorded predecessor may continue, as
    /// (id, entity): the one on its base parcel, else the one with its exact
    /// footprint.
    fn continued_by(&self, scene: &Scene) -> Option<&(String, String)> {
        self.by_base
            .get(&scene.base)
            .or_else(|| self.by_footprint.get(&footprint_key(&scene.pointers)))
    }
}

/// Of these entities, those content still accounts for: active, or replaced
/// by a deployment it holds. The others are gone, or their replacement is.
const ACCOUNTED_SCENES: &str = "SELECT d.entity_id FROM content.deployments d \
     WHERE d.entity_id = ANY($1) \
       AND (d.deleter_deployment IS NULL \
            OR EXISTS (SELECT 1 FROM content.deployments n WHERE n.id = d.deleter_deployment))";

/// The scenes each of these deployments replaced: content records the
/// replacing deployment on every scene it overwrote. `unpublished` marks a
/// scene this node unpublished: it ended its place, so nothing continues it.
/// Newest first in content's own order (timestamp, then lowercase entity id),
/// never by `id`, which is the order this node stored them in.
const REPLACED_SCENES: &str = "SELECT d.deleter_deployment AS successor, d.id, d.entity_id, \
            d.entity_pointers, (d.entity_metadata::jsonb) AS meta, d.local_timestamp, \
            (le.tombstoned_at IS NOT NULL) AS unpublished \
     FROM content.deployments d \
     LEFT JOIN content.local_entities le ON le.entity_id = d.entity_id \
     WHERE d.entity_type = 'scene' AND d.deleter_deployment = ANY($1) \
     ORDER BY d.entity_timestamp DESC, lower(d.entity_id) DESC, d.entity_id DESC";

/// A scene deployment as the identity rule sees it.
#[derive(Clone)]
struct Scene {
    deployment: i32,
    entity: String,
    base: String,
    pointers: Vec<String>,
    /// When this node stored the deployment (`local_timestamp`).
    received: Option<NaiveDateTime>,
}

fn same_footprint(a: &[String], b: &[String]) -> bool {
    let (a, b): (HashSet<&str>, HashSet<&str>) = (
        a.iter().map(String::as_str).collect(),
        b.iter().map(String::as_str).collect(),
    );
    a == b
}

/// Places' rule for "the same place" (`decentraland/places`,
/// `CheckScenes/utils.ts` `findSamePlace`): of the scenes a deployment
/// replaced, those on its base parcel, else those with its exact footprint.
/// Places compares against its one enabled place there; content can hold
/// several replaced scenes, so all are returned.
fn same_place<'a>(scene: &Scene, replaced: &'a [Scene]) -> Vec<&'a Scene> {
    let on_base: Vec<&Scene> = replaced
        .iter()
        .filter(|old| old.base == scene.base)
        .collect();
    if !on_base.is_empty() {
        return on_base;
    }
    replaced
        .iter()
        .filter(|old| same_footprint(&old.pointers, &scene.pointers))
        .collect()
}

/// The place id of each scene of a page, in order.
///
/// A scene keeps the id of the row already bound to its entity. A scene new to
/// the catalogue takes the id of the place it continues: it is followed back
/// through the scenes it replaced while each step is the same place
/// ([`same_place`]), and inherits the first row found on the way. A chain that
/// ends with no row is a new place, whose id is derived from the deployment
/// that started it ([`super::deployment_place_id`]), as Places derives it.
/// Content may no longer hold the scene a place continued from (the history
/// prune): a chain that ends with no same-place predecessor on record
/// continues the row on its base parcel or footprint whose entity content no
/// longer accounts for.
/// Content records the nearest successor on a replaced scene, whatever order
/// deployments arrive in: one that arrives late with an older timestamp takes
/// the recorded predecessor of the scene standing on its parcels. When the two
/// are not the same place, the standing scene, if it has no row yet, starts a
/// new place here, while Places, which saw them in arrival order, keeps it.
///
/// `claimed` maps each id this pass has given out to the entity holding it.
/// A pass reads its pages one after another, so a scene can be replaced after
/// its page was written: the replacing scene, read on a later page, follows
/// its chain to the id the replaced one holds and takes it over, since the
/// place is its own now. Any other second claimant of an id gets the id of
/// its own deployment instead.
async fn assign_ids(
    pool: &PgPool,
    rows: &DerivedRows,
    scenes: &[Scene],
    claimed: &mut HashMap<String, String>,
) -> Result<Vec<String>> {
    let mut ids: Vec<Option<String>> = vec![None; scenes.len()];
    let mut at: Vec<Scene> = scenes.to_vec();
    // The replaced scenes each chain went through.
    let mut walked: Vec<HashSet<String>> = vec![HashSet::new(); scenes.len()];
    for depth in 0..=MAX_LINEAGE {
        let open: Vec<usize> = (0..scenes.len()).filter(|&i| ids[i].is_none()).collect();
        if open.is_empty() {
            break;
        }
        for &i in &open {
            let parcel_id = super::parcel_place_id(&at[i].base);
            if let Some(id) = rows.bound.get(&at[i].entity) {
                ids[i] = Some(id.clone());
            } else if let Some(written) = rows.unbound.get(&parcel_id)
                && at[i].received.is_some_and(|received| received <= *written)
            {
                // The row was last written while this scene stood on the
                // parcel, so it is this scene's.
                ids[i] = Some(parcel_id);
            }
        }
        let open: Vec<usize> = open.into_iter().filter(|&i| ids[i].is_none()).collect();
        if open.is_empty() {
            break;
        }
        // Per replacing deployment: the scenes that can continue as a place.
        let mut replaced: HashMap<i32, Vec<Scene>> = HashMap::new();
        for row in sqlx::query(REPLACED_SCENES)
            .bind(open.iter().map(|&i| at[i].deployment).collect::<Vec<_>>())
            .fetch_all(pool)
            .await?
        {
            let successor: i32 = row.try_get("successor")?;
            if row.try_get("unpublished")? {
                continue;
            }
            let pointers: Vec<String> = row.try_get("entity_pointers").unwrap_or_default();
            let meta: Value = row.try_get("meta").unwrap_or(Value::Null);
            let Some(base) = scene_base(&meta, &pointers) else {
                continue;
            };
            replaced.entry(successor).or_default().push(Scene {
                deployment: row.try_get("id")?,
                entity: row.try_get("entity_id")?,
                base,
                pointers,
                received: row.try_get("local_timestamp").unwrap_or(None),
            });
        }
        // Of several replaced scenes that are the same place, the one a row is
        // bound to is the place; otherwise the newest in content's order, so
        // the choice among them does not depend on rows. Content records the
        // nearest successor and same-place scenes overlap, so it seldom holds
        // several.
        let steps: Vec<(usize, Option<Scene>)> = open
            .iter()
            .map(|&i| {
                let olds = replaced
                    .get(&at[i].deployment)
                    .map(|olds| same_place(&at[i], olds))
                    .unwrap_or_default();
                let old = olds
                    .iter()
                    .find(|old| rows.bound.contains_key(&old.entity))
                    .or(olds.first());
                (i, old.map(|old| (*old).clone()))
            })
            .collect();
        // A scene content holds no same-place predecessor of starts a place,
        // or the history prune removed the one it replaced (it keeps a local
        // scene, so other replaced scenes can still be on record). In the
        // second case the row it continues is still there, bound to an entity
        // content no longer accounts for.
        let orphans: Vec<String> = steps
            .iter()
            .filter(|(_, earlier)| earlier.is_none())
            .filter_map(|(i, _)| rows.continued_by(&at[*i]))
            .map(|(_, entity)| entity.clone())
            .collect();
        let accounted: HashSet<String> = if orphans.is_empty() {
            HashSet::new()
        } else {
            sqlx::query_scalar::<_, String>(ACCOUNTED_SCENES)
                .bind(orphans)
                .fetch_all(pool)
                .await?
                .into_iter()
                .collect()
        };
        for (i, earlier) in steps {
            let own = || super::deployment_place_id(&at[i].entity).to_string();
            ids[i] = match earlier {
                Some(old) if depth < MAX_LINEAGE => {
                    walked[i].insert(old.entity.clone());
                    at[i] = old;
                    None
                }
                Some(_) => {
                    tracing::warn!(entity = %scenes[i].entity, "place lineage cut at its length bound");
                    Some(own())
                }
                None => Some(
                    rows.continued_by(&at[i])
                        .filter(|(_, entity)| !accounted.contains(entity))
                        .map(|(id, _)| id.clone())
                        .unwrap_or_else(own),
                ),
            };
        }
    }
    Ok(ids
        .into_iter()
        .zip(scenes)
        .zip(walked)
        .map(|((id, scene), walked)| {
            let own = || super::deployment_place_id(&scene.entity).to_string();
            let id = id.unwrap_or_else(own);
            let id = match claimed.get(&id) {
                Some(holder) if *holder != scene.entity && !walked.contains(holder) => own(),
                _ => id,
            };
            claimed.insert(id.clone(), scene.entity.clone());
            id
        })
        .collect())
}

fn record_poi_candidate(tagged: &mut Option<Vec<String>>, id: &str) {
    if let Some(ids) = tagged {
        if ids.len() < 4096 {
            ids.push(id.to_owned());
        } else {
            *tagged = None;
        }
    }
}

type FullPass = Result<(PassSummary, Result<super::poi::SyncSummary>)>;

fn needs_poi_repair(previous: Option<&FullPass>) -> bool {
    !matches!(previous, Some(Ok((_, Ok(_)))))
}

/// One full pass as the job runs it: the derive pass, then the
/// points-of-interest list applied ([`super::poi::sync`]), since a newly
/// derived row carries no `poi` until then. The sync's outcome is returned
/// beside the pass: its failure leaves the pass's result standing.
async fn run_full_pass(
    pool: &PgPool,
    scope: DeriveScope,
    content_public_url: &str,
    storage: Option<&crate::storage::Storage>,
    notices: Option<&Notices>,
    full_repair: bool,
) -> FullPass {
    let mut tagged = (!full_repair).then(Vec::new);
    let pass = derive_catalogue(
        pool,
        scope,
        content_public_url,
        storage,
        notices,
        &mut tagged,
    )
    .await?;
    Ok((
        pass,
        super::poi::sync_after_derive(pool, tagged.as_deref()).await,
    ))
}

async fn run_once_with_storage(
    pool: &PgPool,
    scope: DeriveScope,
    content_public_url: &str,
    storage: Option<&crate::storage::Storage>,
    notices: Option<&Notices>,
) -> Result<PassSummary> {
    derive_catalogue(pool, scope, content_public_url, storage, notices, &mut None).await
}

async fn derive_catalogue(
    pool: &PgPool,
    scope: DeriveScope,
    content_public_url: &str,
    storage: Option<&crate::storage::Storage>,
    notices: Option<&Notices>,
    tagged: &mut Option<Vec<String>>,
) -> Result<PassSummary> {
    run_pass(
        pool,
        scope,
        content_public_url,
        storage,
        notices,
        PAGE,
        tagged,
    )
    .await
}

/// One pass over the scenes, `page_size` at a time.
async fn run_pass(
    pool: &PgPool,
    scope: DeriveScope,
    content_public_url: &str,
    storage: Option<&crate::storage::Storage>,
    notices: Option<&Notices>,
    page_size: i64,
    tagged: &mut Option<Vec<String>>,
) -> Result<PassSummary> {
    let started: NaiveDateTime = sqlx::query_scalar("SELECT timezone('UTC', clock_timestamp())")
        .fetch_one(pool)
        .await?;
    let mut pass = notices.map(|cfg| PassNotices::new(cfg, started));
    let mut last_id = BEFORE_FIRST_SCENE;
    let mut derived = 0usize;
    let mut claimed: HashMap<String, String> = HashMap::new();
    let existing = DerivedRows::load(pool).await?;
    loop {
        let rows = sqlx::query(SELECT_SCENES)
            .bind(page_size)
            .bind(last_id)
            .bind(scope == DeriveScope::Local)
            .fetch_all(pool)
            .await?;
        let fetched = crate::casts::len_i64(rows.len());
        let mut candidates = Vec::with_capacity(rows.len());
        let mut scenes = Vec::with_capacity(rows.len());
        for row in &rows {
            last_id = row.try_get("id")?;
            let deployer: String = row.try_get("deployer_address").unwrap_or_default();
            let pointers: Vec<String> = row.try_get("entity_pointers").unwrap_or_default();
            let deployed_at: Option<NaiveDateTime> = row.try_get("deployed_at").unwrap_or(None);
            let meta: Value = row.try_get("meta").unwrap_or(Value::Null);
            let local: bool = row.try_get("local").unwrap_or(false);
            let thumb: Option<String> = row.try_get("thumbnail_hash").unwrap_or(None);
            if let Some(place) = derive(
                &deployer,
                &pointers,
                deployed_at,
                &meta,
                thumb.as_deref(),
                content_public_url,
                local,
            ) {
                scenes.push(Scene {
                    deployment: last_id,
                    entity: row.try_get("entity_id")?,
                    base: place.base_position.clone(),
                    pointers: pointers.clone(),
                    received: row.try_get("local_timestamp").unwrap_or(None),
                });
                candidates.push((
                    place,
                    row.try_get::<String, _>("entity_id")?,
                    row.try_get::<Option<String>, _>("scene_json_hash")?,
                    meta,
                    deployed_at,
                ));
            } else if let Some(pass) = pass.as_mut() {
                let entity: String = row.try_get("entity_id")?;
                pass.scene_failed(SceneError {
                    problem: Problem::Rejected,
                    id: entity.clone(),
                    entity_id: entity,
                    base_position: pointers.first().cloned(),
                    deployed_at,
                });
            }
        }
        for ((place, ..), id) in candidates
            .iter_mut()
            .zip(assign_ids(pool, &existing, &scenes, &mut claimed).await?)
        {
            place.raw["id"] = json!(id);
            place.id = id;
        }
        // One primary-key lookup per bounded page. Immutable scene blobs are re-read only
        // when their deployment or hash changes; a failed read is retried next pass.
        let ids: Vec<&str> = candidates
            .iter()
            .map(|(place, ..)| place.id.as_str())
            .collect();
        // The upsert preserves POI, even when the scene moves. Include previously
        // tagged rows in removal checks, including scenes retained after I/O errors.
        let previous: Vec<(String, Value, bool)> = sqlx::query_as(
            "SELECT id, raw, ('poi' = ANY(categories)) IS TRUE FROM explore.place WHERE id = ANY($1) AND raw->>'source' = 'content'",
        )
        .bind(&ids)
        .fetch_all(pool)
        .await?;
        let mut cached = HashMap::with_capacity(previous.len());
        for (id, raw, has_poi) in previous {
            if has_poi {
                record_poi_candidate(tagged, &id);
            }
            cached.insert(id, raw);
        }
        let mut page = Vec::with_capacity(candidates.len());
        let mut failed = Vec::new();
        for (mut place, entity, hash, meta, deployed_at) in candidates {
            place.raw["entity_id"] = json!(entity);
            if let (Some(storage), Some(hash)) = (storage, hash) {
                let previous = cached.get(&place.id).filter(|raw| {
                    raw["scene_metadata_entity"].as_str() == Some(entity.as_str())
                        && raw["scene_metadata_hash"].as_str() == Some(hash.as_str())
                });
                if let Some(previous) = previous {
                    for key in ["sdk", "metadata_creator"] {
                        place.raw[key] = previous[key].clone();
                    }
                } else {
                    let file = scene_file(storage, &entity, &hash).await;
                    if let Some(pass) = pass.as_mut() {
                        let problem = match &file {
                            Ok(SceneFile::Invalid) => Some(Problem::Invalid),
                            Err(_) => Some(Problem::Unreadable),
                            Ok(_) => None,
                        };
                        if let Some(problem) = problem {
                            pass.scene_failed(SceneError {
                                problem,
                                entity_id: entity.clone(),
                                id: place.id.clone(),
                                base_position: Some(place.base_position.clone()),
                                deployed_at,
                            });
                        }
                    }
                    match file {
                        Ok(SceneFile::Read(scene)) => apply_scene_file(&mut place, &scene, &meta),
                        Ok(SceneFile::Unavailable | SceneFile::Invalid) => {
                            // Missing or withheld blobs may become readable without redeployment.
                            page.push(place);
                            derived += 1;
                            continue;
                        }
                        Err(error) => {
                            tracing::warn!(%entity, %hash, %error, "skipping place with unreadable scene metadata");
                            failed.push(place.id);
                            continue;
                        }
                    }
                }
                place.raw["scene_metadata_entity"] = json!(entity);
                place.raw["scene_metadata_hash"] = json!(hash);
            }
            page.push(place);
            derived += 1;
        }
        // Preserve the last usable catalogue row on transient I/O failures; pruning still
        // removes deployments absent from this pass, and failed rows remain due next pass.
        if !failed.is_empty() {
            sqlx::query("UPDATE explore.place SET fetched_at = timezone('UTC', clock_timestamp()) WHERE id = ANY($1) AND raw->>'source' = 'content'")
                .bind(&failed).execute(pool).await?;
        }
        upsert_page(pool, page, pass.as_mut()).await?;
        if fetched < page_size {
            break;
        }
    }
    let mut pruned = match pass.as_mut() {
        None => sqlx::query(PRUNE)
            .bind(started)
            .execute(pool)
            .await?
            .rows_affected(),
        Some(pass) => {
            let mut tx = pool.begin().await?;
            let rows: Vec<Pruned> = sqlx::query_as(PRUNE_RETURNING)
                .bind(started)
                .fetch_all(&mut *tx)
                .await?;
            let n = u64::try_from(rows.len()).unwrap_or(u64::MAX);
            pass.pruned(&mut tx, rows).await?;
            tx.commit().await?;
            n
        }
    };
    let mut tx = pool.begin().await?;
    lock_world_projection(&mut tx).await?;
    derived += upsert_local_worlds(&mut tx, content_public_url, None, pass.as_mut())
        .await?
        .len();
    sqlx::query(DISPLACE_MIRRORED_WORLDS)
        .bind(None::<Vec<String>>)
        .execute(&mut *tx)
        .await?;
    pruned += sqlx::query(PRUNE_LOCAL_WORLDS)
        .bind(started)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    if let Some(pass) = pass {
        pass.finish(&mut tx).await?;
    }
    tx.commit().await?;
    Ok(PassSummary { derived, pruned })
}

fn positions_of(p: &DerivedPlace) -> Vec<String> {
    p.raw["positions"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// One transaction per page: a multi-row upsert, one overlap query for the fresh rows,
/// and one batched curation update. Later duplicates of an id win, as they did row by row.
pub(super) async fn upsert_page(
    pool: &PgPool,
    page: Vec<DerivedPlace>,
    pass: Option<&mut PassNotices<'_>>,
) -> Result<()> {
    let mut slot_of: HashMap<&str, usize> = HashMap::new();
    let mut order: Vec<usize> = Vec::with_capacity(page.len());
    for (i, p) in page.iter().enumerate() {
        match slot_of.get(p.id.as_str()) {
            Some(&slot) => order[slot] = i,
            None => {
                slot_of.insert(p.id.as_str(), order.len());
                order.push(i);
            }
        }
    }
    let rows: Vec<&DerivedPlace> = order.iter().map(|&i| &page[i]).collect();
    if rows.is_empty() {
        return Ok(());
    }
    let mut tx = pool.begin().await?;
    let written: HashMap<String, (bool, Option<String>)> = sqlx::query(UPSERT)
        .bind(rows.iter().map(|p| p.id.clone()).collect::<Vec<_>>())
        .bind(
            rows.iter()
                .map(|p| p.base_position.clone())
                .collect::<Vec<_>>(),
        )
        .bind(rows.iter().map(|p| p.title.clone()).collect::<Vec<_>>())
        .bind(
            rows.iter()
                .map(|p| p.description.clone())
                .collect::<Vec<_>>(),
        )
        .bind(
            rows.iter()
                .map(|p| p.creator_address.clone())
                .collect::<Vec<_>>(),
        )
        .bind(
            rows.iter()
                .map(|p| p.content_rating.clone())
                .collect::<Vec<_>>(),
        )
        .bind(rows.iter().map(|p| p.deployed_at).collect::<Vec<_>>())
        .bind(rows.iter().map(|p| p.raw.clone()).collect::<Vec<_>>())
        .bind(
            rows.iter()
                .map(|p| if p.local { "local" } else { "upstream" })
                .collect::<Vec<_>>(),
        )
        .fetch_all(&mut *tx)
        .await?
        .into_iter()
        .map(|r| {
            (
                r.try_get::<String, _>("id").unwrap_or_default(),
                (
                    r.try_get::<bool, _>("inserted").unwrap_or(false),
                    r.try_get::<Option<String>, _>("previous_entity_id")
                        .unwrap_or(None),
                ),
            )
        })
        .collect();
    if let Some(pass) = pass {
        let changes = rows
            .iter()
            .filter_map(|p| {
                let (inserted, previous) = written.get(&p.id)?;
                let entity_id = p.raw["entity_id"].as_str()?;
                Some(Change {
                    kind: Kind::of(*inserted, previous.as_deref(), entity_id)?,
                    id: p.id.clone(),
                    entity_id: entity_id.to_string(),
                    base_position: p.base_position.clone(),
                    world_name: None,
                    title: p.title.clone(),
                    description: p.description.clone(),
                    image: p.raw["image"].as_str().map(str::to_string),
                    positions: positions_of(p),
                })
            })
            .collect();
        pass.changes(&mut tx, changes).await?;
    }
    let inserted: HashMap<&str, bool> = written
        .iter()
        .map(|(id, (inserted, _))| (id.as_str(), *inserted))
        .collect();
    let fresh: Vec<(&DerivedPlace, Vec<String>)> = rows
        .iter()
        .filter(|p| inserted.get(p.id.as_str()).copied().unwrap_or(false))
        .map(|p| (*p, positions_of(p)))
        .filter(|(_, positions)| !positions.is_empty())
        .collect();
    if fresh.is_empty() {
        tx.commit().await?;
        return Ok(());
    }
    let mut candidates: HashMap<String, Vec<(String, CurationCandidate)>> = HashMap::new();
    let found = sqlx::query(sqlx::AssertSqlSafe(overlapping_places_sql()))
        .bind(fresh.iter().map(|(p, _)| p.id.clone()).collect::<Vec<_>>())
        .bind(
            fresh
                .iter()
                .map(|(_, positions)| Value::from(positions.clone()))
                .collect::<Vec<Value>>(),
        )
        .fetch_all(&mut *tx)
        .await?;
    for r in found {
        let fresh_id: String = r.try_get("fresh_id").unwrap_or_default();
        let id: String = r.try_get("id").unwrap_or_default();
        candidates.entry(fresh_id).or_default().push((
            id,
            CurationCandidate {
                creator_address: r.try_get("creator_address").unwrap_or(None),
                curation: Curation {
                    highlighted: r.try_get("highlighted").unwrap_or(false),
                    ranking: r.try_get("ranking").unwrap_or(None),
                    exclude_from_ranking: r.try_get("exclude_from_ranking").unwrap_or(false),
                    highlighted_image: r.try_get("highlighted_image").unwrap_or(None),
                },
            },
        ));
    }
    // Fresh rows earlier in the page that just inherited count as curated for later ones,
    // exactly as when each row was committed before the next was examined.
    let mut inherited: Vec<(String, Curation)> = Vec::new();
    for (p, _) in &fresh {
        let mine: Vec<CurationCandidate> = candidates
            .remove(&p.id)
            .unwrap_or_default()
            .into_iter()
            .map(|(id, mut c)| {
                if let Some((_, cur)) = inherited.iter().find(|(i, _)| *i == id) {
                    c.curation = cur.clone();
                }
                c
            })
            .collect();
        if let Some(curation) = inherited_curation(&mine, p.creator_address.as_deref()) {
            inherited.push((p.id.clone(), curation));
        }
    }
    if !inherited.is_empty() {
        sqlx::query(INHERIT_CURATION)
            .bind(
                inherited
                    .iter()
                    .map(|(id, _)| id.clone())
                    .collect::<Vec<_>>(),
            )
            .bind(
                inherited
                    .iter()
                    .map(|(_, c)| c.highlighted)
                    .collect::<Vec<_>>(),
            )
            .bind(inherited.iter().map(|(_, c)| c.ranking).collect::<Vec<_>>())
            .bind(
                inherited
                    .iter()
                    .map(|(_, c)| c.highlighted_image.clone())
                    .collect::<Vec<_>>(),
            )
            .bind(
                inherited
                    .iter()
                    .map(|(_, c)| c.exclude_from_ranking)
                    .collect::<Vec<_>>(),
            )
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(())
}

/// Registers the periodic derive job (`places-derive`).
pub fn spawn_job(
    jobs: &Jobs,
    pool: PgPool,
    scope: DeriveScope,
    interval: Duration,
    content_public_url: String,
    storage: Option<Arc<crate::storage::Storage>>,
    notices: Option<Notices>,
) {
    tracing::info!(scope = ?scope, interval_secs = interval.as_secs(), "place catalogue: deriving from content deployments");
    let full_pass = jobs
        .periodic_cfg(PeriodicCfg::every(interval).with_error_backoff(Duration::from_secs(3600)));
    jobs.spawn_leased(JOB_NAME, move |ctx| {
        let (pool, url, storage, notices) = (
            pool.clone(),
            content_public_url.clone(),
            storage.clone(),
            notices.clone(),
        );
        let full_pass = full_pass.clone();
        async move {
            let next_full = tokio::time::sleep(full_pass.first_delay(JOB_NAME));
            let next_update = tokio::time::sleep(WORLD_UPDATE_INTERVAL);
            tokio::pin!(next_full, next_update);
            let mut failures: u32 = 0;
            let mut update_delay = WORLD_UPDATE_INTERVAL;
            let mut full_poi_repair = needs_poi_repair(None);
            loop {
                tokio::select! {
                    biased;
                    _ = ctx.cancel.cancelled() => return Ok(()),
                    _ = &mut next_full => {
                        let result = run_full_pass(&pool, scope, &url, storage.as_deref(), notices.as_ref(), full_poi_repair).await;
                        full_poi_repair = needs_poi_repair(Some(&result));
                        let wait = match result {
                            Ok((out, poi)) => {
                                failures = 0;
                                let poi = match poi {
                                    Ok(poi) => format!(", poi category {} added, {} removed", poi.added, poi.removed),
                                    Err(error) => {
                                        tracing::warn!(%error, "poi category sync after the place derive failed");
                                        ctx.error(format!("poi category sync: {error}"));
                                        String::new()
                                    }
                                };
                                ctx.progress(format!("{} places derived, {} pruned{poi}", out.derived, out.pruned));
                                full_pass.interval
                            }
                            Err(error) => {
                                failures = failures.saturating_add(1);
                                tracing::warn!(%error, "place catalogue reconciliation failed");
                                ctx.error(error.to_string());
                                if notices.is_some()
                                    && let Err(error) = super::ingestion_notices::pass_failed(
                                        &pool,
                                        failures,
                                        Utc::now().naive_utc(),
                                    )
                                    .await
                                {
                                    tracing::warn!(%error, "place ingestion failure notice not queued");
                                }
                                full_pass.wait_after_failure(failures)
                            }
                        };
                        ctx.pass_done();
                        next_full.as_mut().reset(tokio::time::Instant::now() + wait);
                    }
                    _ = &mut next_update => {
                        let wait = match refresh_queued_worlds(&pool, &url, notices.as_ref()).await {
                            Ok(worlds) => {
                                update_delay = WORLD_UPDATE_INTERVAL;
                                if worlds > 0 {
                                    ctx.progress(format!("{worlds} world listings refreshed"));
                                }
                                if worlds == WORLD_UPDATE_BATCH {
                                    Duration::ZERO
                                } else {
                                    WORLD_UPDATE_INTERVAL
                                }
                            }
                            Err(error) => {
                                update_delay = (update_delay * 2).min(WORLD_UPDATE_MAX_RETRY);
                                tracing::warn!(%error, retry_in_secs = update_delay.as_secs(), "queued world place refresh failed");
                                ctx.error(error.to_string());
                                update_delay
                            }
                        };
                        next_update.as_mut().reset(tokio::time::Instant::now() + wait);
                    }
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn poi_repair_follows_failed_passes_and_overflow_discards_the_candidates() {
        assert!(needs_poi_repair(None));
        assert!(needs_poi_repair(Some(&Err(anyhow::anyhow!("derive")))));
        assert!(needs_poi_repair(Some(&Ok((
            PassSummary::default(),
            Err(anyhow::anyhow!("poi"))
        )))));
        assert!(!needs_poi_repair(Some(&Ok((
            PassSummary::default(),
            Ok(super::super::poi::SyncSummary {
                added: 0,
                removed: 0
            })
        )))));
        let mut ids = Some(Vec::new());
        for _ in 0..4096 {
            record_poi_candidate(&mut ids, "place");
        }
        assert_eq!(ids.as_ref().unwrap().len(), 4096);
        record_poi_candidate(&mut ids, "one more");
        assert!(ids.is_none());
    }

    fn wrapped() -> Value {
        json!({ "v": {
            "scene": { "base": "135,2", "parcels": ["135,2", "135,3"] },
            "display": { "title": "My Scene", "description": "hello", "navmapThumbnail": "t.png" },
            "contact": { "name": "author", "email": "a@b.c" },
            "policy": { "contentRating": "E" },
            "tags": ["game", "art"]
        }})
    }

    #[test]
    fn derives_from_v_wrapped_scene() {
        let p = derive(
            "0xABC",
            &["135,2".to_string()],
            None,
            &wrapped(),
            Some("hash123"),
            "/content",
            false,
        )
        .expect("derives");
        assert_eq!(p.base_position, "135,2");
        assert_eq!(p.title.as_deref(), Some("My Scene"));
        assert_eq!(p.creator_address.as_deref(), Some("0xabc"));
        assert_eq!(p.content_rating.as_deref(), Some("E"));
        assert_eq!(p.raw["image"], "/content/contents/hash123");
        assert_eq!(p.raw["positions"], json!(["135,2", "135,3"]));
        assert_eq!(p.raw["source"], "content");
        assert_eq!(p.raw["world"], false);
        assert!(p.raw.get("local").is_none());
        let local = derive("0xABC", &[], None, &wrapped(), None, "/content", true).unwrap();
        assert_eq!(local.raw["local"], true);
    }

    #[test]
    fn scene_file_metadata_cannot_replace_the_signed_deployer_identity() {
        let mut metadata = wrapped();
        metadata["v"]["owner"] = json!("0xLAND");
        metadata["v"]["runtimeVersion"] = json!("6");
        metadata["v"]["tags"] =
            json!(["poi", "game", "game", "art", "social", "music", "featured"]);
        let mut place = derive("0xDEPLOYER", &[], None, &metadata, None, "/content", true).unwrap();
        apply_scene_file(
            &mut place,
            &json!({ "creator": "0xAUTHOR", "runtimeVersion": "7.1" }),
            &metadata,
        );
        assert_eq!(place.creator_address.as_deref(), Some("0xdeployer"));
        assert_eq!(place.raw["owner"], "0xdeployer");
        assert_eq!(place.raw["metadata_owner"], "0xLAND");
        assert_eq!(place.raw["metadata_creator"], "0xAUTHOR");
        assert_eq!(place.raw["sdk"], "7.1");
        assert_eq!(place.raw["categories"], json!(["game", "art", "social"]));
        apply_scene_file(&mut place, &json!({}), &metadata);
        assert_eq!(place.creator_address.as_deref(), Some("0xdeployer"));
        assert_eq!(place.raw["sdk"], "6");
        assert_eq!(place.raw["metadata_creator"], Value::Null);
        // A scene.json without a creator falls back to the entity metadata's.
        metadata["v"]["creator"] = json!("0xMETA");
        apply_scene_file(&mut place, &json!({ "creator": "" }), &metadata);
        assert_eq!(place.raw["metadata_creator"], "0xMETA");
        assert_eq!(place.creator_address.as_deref(), Some("0xdeployer"));
    }

    #[tokio::test]
    async fn creator_filters_match_the_deployer_or_the_scene_json_creator() {
        use axum::body::{Body, to_bytes};
        use tower::ServiceExt;
        let Some(pool) = crate::db::scratch::pool(2).await else {
            return;
        };
        let deployer = "0x00000000000000000000000000000000000d0001";
        let author = "0x00000000000000000000000000000000000C0001";
        // A mirrored place whose legacy owner and creator differ: the mirror
        // stores the owner in the column (mirror.rs `MirrorRow`).
        let owner = "0x00000000000000000000000000000000000b0001";
        let legacy_creator = "0x00000000000000000000000000000000000B0002";
        let stranger = "0x00000000000000000000000000000000000e0001";
        let mut meta = wrapped();
        meta["v"]["scene"]["base"] = json!("-149,77");
        meta["v"]["scene"]["parcels"] = json!(["-149,77"]);
        let mut derived = derive(deployer, &[], None, &meta, None, "/content", false).unwrap();
        apply_scene_file(&mut derived, &json!({ "creator": author }), &meta);
        let derived_id = derived.id.clone();
        upsert_page(&pool, vec![derived], None).await.unwrap();
        // A mirrored row carries no `metadata_creator`; its column (the owner)
        // and its document's `creator_address` match.
        let mirrored_id = uuid::Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO explore.place (id, base_position, title, creator_address, raw) \
             VALUES ($1, '-149,78', 'Mirrored', $2, $3)",
        )
        .bind(&mirrored_id)
        .bind(owner)
        .bind(json!({
            "owner": owner,
            "creator_address": legacy_creator,
            "positions": ["-149,78"],
        }))
        .execute(&pool)
        .await
        .unwrap();
        let state = Arc::new(crate::ExploreState::new(
            pool.clone(),
            crate::Settings::for_tests(),
            None,
        ));
        let listed = |path: &'static str, creator: String| {
            let state = state.clone();
            async move {
                let sep = if path.contains('?') { '&' } else { '?' };
                let uri = format!("{path}{sep}creator_address={creator}");
                let response = crate::router(state)
                    .oneshot(axum::http::Request::get(&uri).body(Body::empty()).unwrap())
                    .await
                    .unwrap();
                assert_eq!(response.status(), axum::http::StatusCode::OK, "{uri}");
                let body: Value = serde_json::from_slice(
                    &to_bytes(response.into_body(), 1024 * 1024).await.unwrap(),
                )
                .unwrap();
                let rows = match &body["data"] {
                    Value::Array(rows) => rows.clone(),
                    Value::Object(rows) => rows.values().cloned().collect(),
                    other => panic!("{uri}: {other}"),
                };
                // Each row with the `creator_address` it serves (where a tip
                // goes), which the filter never widens.
                let mut ids: Vec<(String, String)> = rows
                    .iter()
                    .map(|r| {
                        (
                            r["id"].as_str().unwrap_or_default().to_string(),
                            r["creator_address"]
                                .as_str()
                                .unwrap_or_default()
                                .to_string(),
                        )
                    })
                    .collect();
                ids.sort();
                ids
            }
        };
        for path in ["/api/places", "/api/map/places", "/api/destinations"] {
            for creator in [
                deployer.to_uppercase().replace("0X", "0x"),
                author.to_string(),
                author.to_lowercase(),
            ] {
                assert_eq!(
                    listed(path, creator.clone()).await,
                    vec![(derived_id.clone(), deployer.to_string())],
                    "{path} {creator}"
                );
            }
            for creator in [
                owner.to_string(),
                owner.to_uppercase().replace("0X", "0x"),
                legacy_creator.to_string(),
                legacy_creator.to_lowercase(),
            ] {
                assert_eq!(
                    listed(path, creator.clone()).await,
                    vec![(mirrored_id.clone(), owner.to_string())],
                    "{path} {creator}"
                );
            }
            assert!(
                listed(path, stranger.to_string()).await.is_empty(),
                "{path}"
            );
        }
        // `only_served_creator` answers a wallet only the rows that serve it
        // as `creator_address`: not the creator a scene.json names, nor a
        // mirrored document's own creator.
        let served = "/api/places?only_served_creator=true";
        assert_eq!(
            listed(served, deployer.to_uppercase().replace("0X", "0x")).await,
            vec![(derived_id.clone(), deployer.to_string())]
        );
        assert_eq!(
            listed(served, owner.to_string()).await,
            vec![(mirrored_id.clone(), owner.to_string())]
        );
        for creator in [author, legacy_creator, stranger] {
            assert!(
                listed(served, creator.to_string()).await.is_empty(),
                "{creator}"
            );
        }
        // Any other value of the flag leaves the filter as it is.
        assert_eq!(
            listed("/api/places?only_served_creator=1", author.to_string()).await,
            vec![(derived_id, deployer.to_string())]
        );
    }

    #[tokio::test]
    async fn creator_categories_survive_rebuild_and_preserve_editorial_categories() {
        let Some(pool) = crate::db::scratch::pool(2).await else {
            return;
        };
        let token = uuid::Uuid::new_v4().simple().to_string();
        let mut meta = wrapped();
        let base = format!(
            "{},{}",
            u16::from_str_radix(&token[..4], 16).unwrap(),
            u16::from_str_radix(&token[4..8], 16).unwrap()
        );
        meta["v"]["scene"]["base"] = json!(base);
        meta["v"]["scene"]["parcels"] = json!([base]);
        let place = derive("0xauthor", &[], None, &meta, None, "/content", true).unwrap();
        let id = place.id.clone();
        upsert_page(&pool, vec![place], None).await.unwrap();
        sqlx::query("UPDATE explore.place SET categories = array_append(categories, 'featured') WHERE id = $1").bind(&id).execute(&pool).await.unwrap();
        meta["v"]["tags"] = json!(["music"]);
        upsert_page(
            &pool,
            vec![derive("0xauthor", &[], None, &meta, None, "/content", true).unwrap()],
            None,
        )
        .await
        .unwrap();
        let categories: Vec<String> =
            sqlx::query_scalar("SELECT categories FROM explore.place WHERE id = $1")
                .bind(&id)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(categories, vec!["music", "featured"]);
        meta["v"]["tags"] = json!(["unknown", "poi"]);
        upsert_page(
            &pool,
            vec![derive("0xauthor", &[], None, &meta, None, "/content", true).unwrap()],
            None,
        )
        .await
        .unwrap();
        let unchanged: Vec<String> =
            sqlx::query_scalar("SELECT categories FROM explore.place WHERE id = $1")
                .bind(&id)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(unchanged, categories);
    }

    #[tokio::test]
    async fn an_operators_highlight_image_survives_rederivation() {
        let Some(pool) = crate::db::scratch::pool(2).await else {
            return;
        };
        let token = uuid::Uuid::new_v4().simple().to_string();
        let mut meta = wrapped();
        let base = format!(
            "{},{}",
            u16::from_str_radix(&token[..4], 16).unwrap(),
            u16::from_str_radix(&token[4..8], 16).unwrap()
        );
        meta["v"]["scene"]["base"] = json!(base);
        meta["v"]["scene"]["parcels"] = json!([base]);
        let derived = || derive("0xauthor", &[], None, &meta, None, "/content", true).unwrap();
        let id = derived().id.clone();
        upsert_page(&pool, vec![derived()], None).await.unwrap();
        let image = |pool: PgPool, id: String| async move {
            sqlx::query_scalar::<_, Option<String>>(
                "SELECT raw->>'highlighted_image' FROM explore.place WHERE id = $1",
            )
            .bind(id)
            .fetch_one(&pool)
            .await
            .unwrap()
        };
        let decide = |value: Option<&'static str>| {
            let (pool, id) = (pool.clone(), id.clone());
            async move {
                super::super::moderation::apply_with(
                    &pool,
                    super::super::moderation::Target::Place(&id),
                    &super::super::moderation::Decision::Highlighted(true),
                    "0xoperator",
                    super::super::moderation::Context {
                        highlighted_image: Some(value),
                        ..Default::default()
                    },
                )
                .await
                .unwrap()
                .unwrap()
            }
        };
        assert!(decide(Some("/images/places/banner.jpg")).await.written);
        upsert_page(&pool, vec![derived()], None).await.unwrap();
        assert_eq!(
            image(pool.clone(), id.clone()).await.as_deref(),
            Some("/images/places/banner.jpg"),
            "a pass rebuilds raw and keeps the operator's image"
        );
        decide(None).await;
        upsert_page(&pool, vec![derived()], None).await.unwrap();
        assert_eq!(
            image(pool.clone(), id.clone()).await,
            None,
            "a clear holds too"
        );
    }

    #[test]
    fn the_deployment_time_fills_both_timestamps_upstream_keeps_not_null() {
        let at = DateTime::parse_from_rfc3339("2026-03-01T10:00:00Z")
            .expect("parse")
            .naive_utc();
        let p = derive("0x1", &[], Some(at), &wrapped(), None, "/content", false).expect("derives");
        let wire = json!(DateTime::<Utc>::from_naive_utc_and_offset(at, Utc));
        assert_eq!(p.raw["deployed_at"], wire);
        assert_eq!(p.raw["created_at"], wire);
        assert_eq!(p.raw["updated_at"], wire);
    }

    #[test]
    fn id_is_stable_for_base_position() {
        let a = derive("0x1", &[], None, &wrapped(), None, "/content", false).unwrap();
        let b = derive("0x2", &[], None, &wrapped(), None, "/content", false).unwrap();
        assert_eq!(a.id, b.id);
        assert_eq!(a.id, super::super::parcel_place_id("135,2"));
    }

    #[test]
    fn no_scene_yields_none() {
        assert!(derive("0x1", &[], None, &json!({"v": {}}), None, "/content", false).is_none());
    }

    #[test]
    fn falls_back_to_pointer_when_base_missing() {
        let meta = json!({ "v": { "scene": { "parcels": [] } } });
        let p = derive(
            "0x1",
            &["10,10".to_string()],
            None,
            &meta,
            None,
            "/content",
            false,
        )
        .unwrap();
        assert_eq!(p.base_position, "10,10");
        assert_eq!(p.raw["positions"], json!(["10,10"]));
    }

    #[test]
    fn the_scope_follows_the_old_mode_and_the_mirror() {
        assert_eq!(DeriveScope::resolve(true, false), DeriveScope::All);
        assert_eq!(DeriveScope::resolve(true, true), DeriveScope::Local);
        assert_eq!(DeriveScope::resolve(false, false), DeriveScope::Local);
        assert_eq!(DeriveScope::resolve(false, true), DeriveScope::Local);
    }

    const CREATOR: &str = "0x4f7fe261619141ffa63fefee35bba886581292f4";

    fn banner() -> Curation {
        Curation {
            highlighted: true,
            ranking: Some(1900.0),
            exclude_from_ranking: false,
            highlighted_image: Some("/images/places/banner.jpg".to_string()),
        }
    }

    fn candidate(creator: &str, curation: Curation) -> CurationCandidate {
        CurationCandidate {
            creator_address: Some(creator.to_string()),
            curation,
        }
    }

    #[test]
    fn carries_curation_from_a_predecessor_by_the_same_creator() {
        assert_eq!(
            inherited_curation(&[candidate(CREATOR, banner())], Some(CREATOR)),
            Some(banner())
        );
    }

    #[test]
    fn a_ranked_but_unhighlighted_predecessor_counts_as_curated() {
        let ranked = Curation {
            highlighted: false,
            ranking: Some(12.0),
            exclude_from_ranking: false,
            highlighted_image: None,
        };
        assert_eq!(
            inherited_curation(&[candidate(CREATOR, ranked.clone())], Some(CREATOR)),
            Some(ranked)
        );
    }

    #[test]
    fn an_excluded_but_unranked_predecessor_counts_as_curated() {
        let excluded = Curation {
            highlighted: false,
            ranking: Some(0.0),
            exclude_from_ranking: true,
            highlighted_image: None,
        };
        assert_eq!(
            inherited_curation(&[candidate(CREATOR, excluded.clone())], Some(CREATOR)),
            Some(excluded)
        );
    }

    #[test]
    fn a_predecessor_by_another_creator_inherits_nothing() {
        assert_eq!(
            inherited_curation(
                &[candidate(CREATOR, banner())],
                Some("0x0000000000000000000000000000000000000001")
            ),
            None
        );
    }

    #[test]
    fn more_than_one_curated_predecessor_bails_out() {
        assert_eq!(
            inherited_curation(
                &[candidate(CREATOR, banner()), candidate(CREATOR, banner())],
                Some(CREATOR)
            ),
            None
        );
    }

    #[test]
    fn uncurated_neighbours_do_not_count_towards_the_bail_out() {
        let plain = Curation {
            highlighted: false,
            ranking: Some(0.0),
            exclude_from_ranking: false,
            highlighted_image: None,
        };
        assert_eq!(
            inherited_curation(
                &[candidate(CREATOR, banner()), candidate(CREATOR, plain)],
                Some(CREATOR)
            ),
            Some(banner())
        );
    }

    #[test]
    fn a_deployment_without_a_known_creator_inherits_nothing() {
        assert_eq!(
            inherited_curation(&[candidate(CREATOR, banner())], None),
            None
        );
        assert_eq!(
            inherited_curation(&[candidate(CREATOR, banner())], Some("")),
            None
        );
    }

    /// The id of the place deployment `entity` created.
    fn born(entity: &str) -> String {
        super::super::deployment_place_id(entity).to_string()
    }

    async fn scene(
        pool: &PgPool,
        entity_id: &str,
        base: &str,
        parcels: &[&str],
        deleter: Option<i32>,
    ) -> i32 {
        let meta = json!({ "v": { "scene": { "base": base, "parcels": parcels }, "display": { "title": format!("scene {entity_id}") } } });
        sqlx::query_scalar(
            "INSERT INTO content.deployments (deployer_address, version, entity_type, entity_id, entity_metadata,
                 entity_timestamp, entity_pointers, local_timestamp, auth_chain, deleter_deployment)
             VALUES ('0xAbC', 'v3', 'scene', $1, $2::json, timezone('UTC', now()), $3, timezone('UTC', now()), '[]', $4)
             RETURNING id",
        )
        .bind(entity_id)
        .bind(meta.to_string())
        .bind(parcels.iter().map(|p| p.to_string()).collect::<Vec<_>>())
        .bind(deleter)
        .fetch_one(pool)
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn scene_metadata_cache_avoids_reads_and_isolates_storage_faults() {
        // Its own database (`catalyst_test_lib_<pid>_scene_cache_*`): a test that
        // panics or is killed before the drop below leaves it to the next
        // test process's sweep.
        let Some(db) = crate::db::scratch::OwnedDatabase::new(
            "scene_cache",
            crate::db::scratch::Schema::Full,
            2,
        )
        .await
        else {
            return;
        };
        let pool = db.pool.clone();
        let token = uuid::Uuid::new_v4().simple().to_string();
        let root = std::env::temp_dir().join(format!("scene-cache-{token}"));
        let storage = crate::storage::Storage::from_config(&root).await.unwrap();
        let first = scene(&pool, "first", "1,1", &["1,1"], None).await;
        let second = scene(&pool, "second", "2,2", &["2,2"], None).await;
        let bytes = bytes::Bytes::from_static(br#"{"runtimeVersion":"7","creator":"0xforged"}"#);
        let hash = crate::auth::hash_bytes(&bytes);
        storage.store(&hash, bytes).await.unwrap();
        for deployment in [first, second] {
            sqlx::query("INSERT INTO content.content_files (deployment, content_hash, key) VALUES ($1, $2, 'scene.json')")
                .bind(deployment).bind(&hash).execute(&pool).await.unwrap();
        }
        run_once_with_storage(&pool, DeriveScope::All, "/content", Some(&storage), None)
            .await
            .unwrap();
        let path = storage.file_path(&hash).await.unwrap().unwrap();
        tokio::fs::remove_file(&path).await.unwrap();
        tokio::fs::create_dir(&path).await.unwrap();
        assert!(scene_file(&storage, "first", &hash).await.is_err());
        // Both unchanged deployments use the cached immutable blob despite an I/O fault.
        assert_eq!(
            run_once_with_storage(&pool, DeriveScope::All, "/content", Some(&storage), None)
                .await
                .unwrap()
                .derived,
            2
        );
        let redeployed = scene(&pool, "first-redeploy", "1,1", &["1,1"], None).await;
        sqlx::query("UPDATE content.deployments SET deleter_deployment = $2 WHERE id = $1")
            .bind(first)
            .bind(redeployed)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("UPDATE content.content_files SET deployment = $2 WHERE deployment = $1")
            .bind(first)
            .bind(redeployed)
            .execute(&pool)
            .await
            .unwrap();
        let fresh = bytes::Bytes::from_static(br#"{"runtimeVersion":"8"}"#);
        let fresh_hash = crate::auth::hash_bytes(&fresh);
        storage.store(&fresh_hash, fresh).await.unwrap();
        sqlx::query("UPDATE content.content_files SET content_hash = $1 WHERE deployment = $2")
            .bind(&fresh_hash)
            .bind(second)
            .execute(&pool)
            .await
            .unwrap();
        // One changed deployment faults; the other still refreshes and pruning retains the old usable row.
        assert_eq!(
            run_once_with_storage(&pool, DeriveScope::All, "/content", Some(&storage), None)
                .await
                .unwrap()
                .derived,
            1
        );
        let rows: Vec<(String, String, String)> = sqlx::query_as("SELECT base_position, raw->>'sdk', creator_address FROM explore.place ORDER BY base_position")
            .fetch_all(&pool).await.unwrap();
        assert_eq!(
            rows,
            vec![
                ("1,1".into(), "7".into(), "0xabc".into()),
                ("2,2".into(), "8".into(), "0xabc".into())
            ]
        );
        tokio::fs::remove_dir(&path).await.unwrap();
        storage
            .store(
                &hash,
                bytes::Bytes::from_static(br#"{"runtimeVersion":"7"}"#),
            )
            .await
            .unwrap();
        assert_eq!(
            run_once_with_storage(&pool, DeriveScope::All, "/content", Some(&storage), None)
                .await
                .unwrap()
                .derived,
            2
        );
        tokio::fs::remove_dir_all(root).await.unwrap();
        db.drop().await;
    }

    /// A full pass gives a newly derived scene on a listed parcel `poi`, and
    /// a failing sync still reports the pass and keeps its rows.
    #[tokio::test]
    async fn a_full_pass_applies_the_poi_list_and_survives_its_failure() {
        // Its own database (`catalyst_test_lib_<pid>_derive_poi_*`): a test that
        // panics or is killed before the drop below leaves it to the next
        // test process's sweep.
        let Some(db) = crate::db::scratch::OwnedDatabase::new(
            "derive_poi",
            crate::db::scratch::Schema::Full,
            2,
        )
        .await
        else {
            return;
        };
        let pool = db.pool.clone();
        let categories = |base: &str| {
            let (pool, base) = (pool.clone(), base.to_string());
            async move {
                sqlx::query_scalar::<_, Vec<String>>(
                    "SELECT categories FROM explore.place WHERE base_position = $1",
                )
                .bind(base)
                .fetch_one(&pool)
                .await
                .unwrap()
            }
        };
        scene(&pool, "bafypoilisted", "70,70", &["70,70", "70,71"], None).await;
        scene(&pool, "bafypoiother", "72,72", &["72,72"], None).await;
        crate::api::lists::replace(&pool, crate::api::lists::POIS, &["70,71".to_string()])
            .await
            .unwrap();

        let (pass, poi) = run_full_pass(&pool, DeriveScope::All, "/content", None, None, true)
            .await
            .unwrap();
        assert_eq!(pass.derived, 2);
        assert_eq!(
            poi.unwrap(),
            super::super::poi::SyncSummary {
                added: 1,
                removed: 0
            }
        );
        assert_eq!(categories("70,70").await, ["poi"]);
        assert!(categories("72,72").await.is_empty());

        // A regular pass reads the latest operator overlay and checks existing tags.
        crate::api::lists::set_local(&pool, crate::api::lists::POIS, "70,71", false)
            .await
            .unwrap();
        crate::api::lists::set_local(&pool, crate::api::lists::POIS, "72,72", true)
            .await
            .unwrap();
        let (_, poi) = run_full_pass(&pool, DeriveScope::All, "/content", None, None, false)
            .await
            .unwrap();
        assert_eq!(
            poi.unwrap(),
            super::super::poi::SyncSummary {
                added: 1,
                removed: 1
            }
        );
        assert!(categories("70,70").await.is_empty());
        assert_eq!(categories("72,72").await, ["poi"]);
        for p in ["70,71", "72,72"] {
            crate::api::lists::clear_local(&pool, crate::api::lists::POIS, p)
                .await
                .unwrap();
        }
        let (_, poi) = run_full_pass(&pool, DeriveScope::All, "/content", None, None, false)
            .await
            .unwrap();
        assert_eq!(
            poi.unwrap(),
            super::super::poi::SyncSummary {
                added: 1,
                removed: 1
            }
        );

        // The sync cannot read the list: the pass still succeeds and derives
        // the new scene, whose listed parcel gets no `poi`; the failure comes
        // back beside it.
        scene(&pool, "bafypoilate", "74,74", &["74,74"], None).await;
        crate::api::lists::replace(
            &pool,
            crate::api::lists::POIS,
            &["70,71".to_string(), "74,74".to_string()],
        )
        .await
        .unwrap();
        sqlx::query("DROP TABLE explore_api.lists_local")
            .execute(&pool)
            .await
            .unwrap();
        let (pass, poi) = run_full_pass(&pool, DeriveScope::All, "/content", None, None, true)
            .await
            .unwrap();
        assert_eq!(pass.derived, 3);
        assert!(poi.is_err());
        assert!(categories("74,74").await.is_empty());
        assert_eq!(categories("70,70").await, ["poi"]);
        db.drop().await;
    }

    /// The local scope derives this node's own scenes (not a synced one, not
    /// a tombstoned one), a mirrored row at the same id is left alone, the
    /// places mirror's retire keeps the local rows, and an unpublish prunes
    /// the place on the next pass.
    #[tokio::test]
    async fn local_scenes_become_places_beside_the_mirror_and_leave_when_unpublished() {
        // Its own database (`catalyst_test_lib_<pid>_derive_*`): a test that
        // panics or is killed before the drop below leaves it to the next
        // test process's sweep.
        let Some(db) =
            crate::db::scratch::OwnedDatabase::new("derive", crate::db::scratch::Schema::Full, 2)
                .await
        else {
            return;
        };
        let pool = db.pool.clone();
        let t = uuid::Uuid::new_v4().simple().to_string();
        let (x, y) = (
            i64::from_str_radix(&t[..4], 16).unwrap() % 150,
            i64::from_str_radix(&t[4..8], 16).unwrap() % 150,
        );
        let (local_base, synced_base, gone_base) = (
            format!("{x},{y}"),
            format!("{x},{}", -y - 1),
            format!("{},{y}", -x - 1),
        );
        let (local_id, synced_id, gone_id) = (
            format!("bafylocal{t}"),
            format!("bafysynced{t}"),
            format!("bafygone{t}"),
        );
        scene(&pool, &local_id, &local_base, &[&local_base], None).await;
        scene(&pool, &synced_id, &synced_base, &[&synced_base], None).await;
        scene(&pool, &gone_id, &gone_base, &[&gone_base], None).await;
        for id in [&local_id, &gone_id] {
            sqlx::query(
                "INSERT INTO content.local_entities (entity_id, signer) VALUES ($1, '0xabc')",
            )
            .bind(id)
            .execute(&pool)
            .await
            .unwrap();
        }
        let row = |id: String| {
            let pool = pool.clone();
            async move {
                sqlx::query_as::<_, (String, String)>(
                    "SELECT raw->>'source', origin FROM explore.place WHERE id = $1",
                )
                .bind(id)
                .fetch_optional(&pool)
                .await
                .unwrap()
            }
        };

        let out = run_once(&pool, DeriveScope::Local, "https://node.example/content")
            .await
            .unwrap();
        assert_eq!(
            out,
            PassSummary {
                derived: 2,
                pruned: 0
            }
        );
        assert_eq!(
            row(born(&local_id)).await,
            Some(("content".into(), "local".into()))
        );
        assert_eq!(
            row(born(&gone_id)).await,
            Some(("content".into(), "local".into()))
        );
        assert_eq!(
            row(born(&synced_id)).await,
            None,
            "a synced scene is the mirror's or nobody's in the local scope"
        );

        // a binary from before `origin` derived one too: the default made it
        // 'upstream', and its raw.local is what the mirror goes by
        let legacy = format!("legacy-derived-{t}");
        sqlx::query(
            "INSERT INTO explore.place (id, base_position, raw, fetched_at) \
             VALUES ($1, '-150,-150', '{\"source\": \"content\", \"local\": true}', \
                     timezone('UTC', now()) - interval '1 day')",
        )
        .bind(&legacy)
        .execute(&pool)
        .await
        .unwrap();
        assert_eq!(
            row(legacy.clone()).await,
            Some(("content".into(), "upstream".into()))
        );

        // the places mirror's retire keeps the local rows, and so does its
        // sweep however stale the row is (a stalled derive job)
        super::super::mirror::retire_derived(&pool, None)
            .await
            .unwrap();
        assert!(row(born(&local_id)).await.is_some());
        assert_eq!(
            row(legacy.clone()).await,
            Some(("content".into(), "local".into())),
            "reclassified, not retired"
        );
        sqlx::query(
            "UPDATE explore.place SET fetched_at = fetched_at - interval '1 day' WHERE id = $1",
        )
        .bind(born(&local_id))
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("UPDATE explore.place SET origin = 'upstream' WHERE id = $1")
            .bind(&legacy)
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(
            super::super::mirror::sweep_removed(
                &pool,
                super::super::mirror::Leg::Places,
                Utc::now() - chrono::Duration::hours(1)
            )
            .await
            .unwrap(),
            super::super::mirror::SweepOutcome::Swept(0)
        );
        assert!(row(born(&local_id)).await.is_some());
        assert_eq!(
            row(legacy.clone()).await,
            Some(("content".into(), "local".into())),
            "reclassified, not swept"
        );

        // unpublished: the next pass prunes it
        sqlx::query("UPDATE content.local_entities SET tombstoned_at = timezone('UTC', now()) WHERE entity_id = $1").bind(&gone_id).execute(&pool).await.unwrap();
        run_once(&pool, DeriveScope::Local, "https://node.example/content")
            .await
            .unwrap();
        assert_eq!(row(born(&gone_id)).await, None);
        assert!(row(born(&local_id)).await.is_some());

        // the whole-catalogue scope derives the synced scene too
        run_once(&pool, DeriveScope::All, "https://node.example/content")
            .await
            .unwrap();
        assert_eq!(
            row(born(&synced_id)).await,
            Some(("content".into(), "upstream".into()))
        );

        // a mirrored row at a derived id is the mirror's
        sqlx::query("UPDATE explore.place SET raw = raw || '{\"source\": \"mirror\"}'::jsonb, title = 'upstream', origin = 'upstream' WHERE id = $1").bind(born(&local_id)).execute(&pool).await.unwrap();
        run_once(&pool, DeriveScope::Local, "https://node.example/content")
            .await
            .unwrap();
        let title: String = sqlx::query_scalar("SELECT title FROM explore.place WHERE id = $1")
            .bind(born(&local_id))
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(title, "upstream");

        let _ = (&synced_id, &local_id);
        db.drop().await;
    }

    async fn world(pool: &PgPool, name: &str, mirror: Option<&str>, access: &str) {
        sqlx::query(
            "INSERT INTO worlds.worlds (name, owner, title, description, content_rating, categories,
                 show_in_places, thumbnail_hash, access_type, access_secret_hash, mirror_source)
             VALUES ($1, '0x00000000000000000000000000000000000000aa', 'Title ' || $1, 'about it',
                     'T', '{game}', true, 'bafythumb', $2,
                     CASE WHEN $2 = 'shared-secret' THEN 'hash' END, $3)",
        )
        .bind(name)
        .bind(access)
        .bind(mirror)
        .execute(pool)
        .await
        .unwrap();
        let entity = json!({ "metadata": {
            "scene": { "base": "1,1", "parcels": ["1,1", "1,2"] },
            "contact": { "name": "builder" },
            "worldConfiguration": { "name": name.to_uppercase() },
        }});
        sqlx::query(
            "INSERT INTO worlds.world_scenes (world_name, entity_id, deployment_auth_chain, entity,
                 deployer, parcels, size, mirror_source)
             VALUES ($1, 'bafy' || $1, '[]', $2, '0xaa', '{\"1,1\",\"1,2\"}', 1, $3)",
        )
        .bind(name)
        .bind(entity)
        .bind(mirror)
        .execute(pool)
        .await
        .unwrap();
    }

    /// A world this node publishes is a catalogue row of the local leg, keyed by
    /// its name as upstream keys worlds, and the only row of that world: the
    /// mirrored one goes and the places mirror does not bring it back. A world
    /// only mirrored is never derived; blocking the world prunes the row until
    /// it is unblocked, as the worlds listing hides it; unpublishing the last
    /// local scene prunes the row and the mirror lists the world again.
    #[tokio::test]
    async fn local_worlds_reach_the_catalogue_once_and_leave_when_blocked_or_unpublished() {
        // Its own database (`catalyst_test_lib_<pid>_derive_worlds_*`): a test that
        // panics or is killed before the drop below leaves it to the next
        // test process's sweep.
        let Some(db) = crate::db::scratch::OwnedDatabase::new(
            "derive_worlds",
            crate::db::scratch::Schema::Full,
            2,
        )
        .await
        else {
            return;
        };
        let pool = db.pool.clone();

        let upstream = |id: &str| json!({ "id": id, "world_name": id, "title": "upstream" });
        for id in ["local.dcl.eth", "mirrored.dcl.eth"] {
            super::super::mirror::upsert_world(&pool, &upstream(id))
                .await
                .unwrap();
        }
        world(&pool, "local.dcl.eth", None, "unrestricted").await;
        world(&pool, "secret.dcl.eth", None, "shared-secret").await;
        world(
            &pool,
            "mirrored.dcl.eth",
            Some("https://worlds.example"),
            "unrestricted",
        )
        .await;
        let listed = |world: &str| {
            let pool = pool.clone();
            let world = world.to_string();
            async move {
                sqlx::query_as::<_, (String, Option<String>, Option<String>)>(
                    "SELECT id, raw->>'source', title FROM explore.place_indexed
                     WHERE world IS TRUE AND lower(world_name) = $1 ORDER BY id",
                )
                .bind(world)
                .fetch_all(&pool)
                .await
                .unwrap()
            }
        };
        let local = |title: &str| {
            vec![(
                "local.dcl.eth".to_string(),
                Some("worlds".to_string()),
                Some(title.to_string()),
            )]
        };
        let mirrored = |id: &str| vec![(id.to_string(), None, Some("upstream".to_string()))];

        let blocked_alias = json!({
            "id": "separate-world-id",
            "world_name": "Blocked.DCL.ETH",
            "title": "upstream",
        });
        super::super::mirror::upsert_world(&pool, &blocked_alias)
            .await
            .unwrap();
        world(&pool, "blocked.dcl.eth", None, "unrestricted").await;
        let mut edit = pool.begin().await.unwrap();
        sqlx::query(
            "UPDATE worlds.worlds SET blocked_since = timezone('UTC', now())
             WHERE name = 'blocked.dcl.eth'",
        )
        .execute(&mut *edit)
        .await
        .unwrap();
        mark_world_dirty(&mut edit, "blocked.dcl.eth")
            .await
            .unwrap();
        edit.commit().await.unwrap();
        assert_eq!(
            listed("blocked.dcl.eth").await,
            mirrored("separate-world-id")
        );
        assert_eq!(
            refresh_queued_worlds(&pool, "https://node.example/content", None)
                .await
                .unwrap(),
            1
        );
        assert!(listed("blocked.dcl.eth").await.is_empty());
        super::super::mirror::upsert_world(&pool, &blocked_alias)
            .await
            .unwrap();
        assert!(listed("blocked.dcl.eth").await.is_empty());

        run_once(&pool, DeriveScope::Local, "https://node.example/content/")
            .await
            .unwrap();
        assert_eq!(listed("local.dcl.eth").await, local("Title local.dcl.eth"));
        assert_eq!(
            listed("mirrored.dcl.eth").await,
            mirrored("mirrored.dcl.eth")
        );
        let (world_name, owner, image, private, base): (String, String, String, bool, String) =
            sqlx::query_as(
                "SELECT world_name, creator_address, raw->>'image', (raw->>'is_private')::boolean,
                        base_position
                 FROM explore.place_world_local WHERE id = 'local.dcl.eth'",
            )
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(
            (
                world_name.as_str(),
                owner.as_str(),
                image.as_str(),
                private,
                base.as_str()
            ),
            (
                "LOCAL.DCL.ETH",
                "0x00000000000000000000000000000000000000aa",
                "https://node.example/content/contents/bafythumb",
                false,
                "1,1"
            )
        );
        let private: bool = sqlx::query_scalar(
            "SELECT (raw->>'is_private')::boolean FROM explore.place_world_local WHERE id = 'secret.dcl.eth'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(private, "an access-restricted world is private");

        // the places mirror's next pass leaves the local world alone
        super::super::mirror::upsert_world(&pool, &upstream("local.dcl.eth"))
            .await
            .unwrap();
        assert_eq!(listed("local.dcl.eth").await, local("Title local.dcl.eth"));

        let url = "https://node.example/content";
        let mut edit = pool.begin().await.unwrap();
        mark_world_dirty(&mut edit, "local.dcl.eth").await.unwrap();
        assert_eq!(refresh_queued_worlds(&pool, url, None).await.unwrap(), 0);
        edit.rollback().await.unwrap();
        assert_eq!(refresh_queued_worlds(&pool, url, None).await.unwrap(), 0);

        let mut pending = pool.begin().await.unwrap();
        mark_world_dirty(&mut pending, "local.dcl.eth")
            .await
            .unwrap();
        pending.commit().await.unwrap();
        let mut edit = pool.begin().await.unwrap();
        sqlx::query(
            "UPDATE worlds.worlds SET title = 'Renamed', categories = '{art}',
                 show_in_places = false, access_type = 'allow-list',
                 spawn_coordinates = '1,2', settings_version = settings_version + 1
             WHERE name = 'local.dcl.eth'",
        )
        .execute(&mut *edit)
        .await
        .unwrap();
        mark_world_dirty(&mut edit, "local.dcl.eth").await.unwrap();
        assert_eq!(refresh_queued_worlds(&pool, url, None).await.unwrap(), 0);
        assert_eq!(listed("local.dcl.eth").await, local("Title local.dcl.eth"));
        edit.commit().await.unwrap();

        sqlx::query("UPDATE worlds.worlds SET title = 'Idle' WHERE name = 'secret.dcl.eth'")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(refresh_queued_worlds(&pool, url, None).await.unwrap(), 1);
        assert_eq!(listed("local.dcl.eth").await, local("Renamed"));
        assert_eq!(
            listed("secret.dcl.eth").await[0].2.as_deref(),
            Some("Title secret.dcl.eth")
        );
        let settings = sqlx::query_as::<_, (Vec<String>, bool, bool, i32)>(
            "SELECT categories, (raw->>'show_in_places')::boolean, (raw->>'is_private')::boolean,
                    settings_version_num
             FROM explore.place_world_local WHERE id = 'local.dcl.eth'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(settings, (vec!["art".into()], false, true, 1));

        // a blocked world leaves the catalogue until it is unblocked, and the
        // places mirror's passes meanwhile do not list upstream's copy of it
        for (blocked, expected) in [
            ("timezone('UTC', now())", vec![]),
            ("NULL", local("Renamed")),
        ] {
            let mut edit = pool.begin().await.unwrap();
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "UPDATE worlds.worlds SET blocked_since = {blocked} WHERE name = 'local.dcl.eth'"
            )))
            .execute(&mut *edit)
            .await
            .unwrap();
            mark_world_dirty(&mut edit, "local.dcl.eth").await.unwrap();
            edit.commit().await.unwrap();
            assert_eq!(refresh_queued_worlds(&pool, url, None).await.unwrap(), 1);
            super::super::mirror::upsert_world(&pool, &upstream("local.dcl.eth"))
                .await
                .unwrap();
            assert_eq!(
                listed("local.dcl.eth").await,
                expected,
                "blocked_since {blocked}"
            );
        }

        // the last local scene unpublished: pruned, and the mirror lists it again
        let mut edit = pool.begin().await.unwrap();
        sqlx::query("DELETE FROM worlds.world_scenes WHERE world_name = 'local.dcl.eth'")
            .execute(&mut *edit)
            .await
            .unwrap();
        mark_world_dirty(&mut edit, "local.dcl.eth").await.unwrap();
        edit.commit().await.unwrap();
        assert_eq!(refresh_queued_worlds(&pool, url, None).await.unwrap(), 1);
        assert_eq!(listed("local.dcl.eth").await, vec![]);
        super::super::mirror::upsert_world(&pool, &upstream("local.dcl.eth"))
            .await
            .unwrap();
        assert_eq!(listed("local.dcl.eth").await, mirrored("local.dcl.eth"));

        db.drop().await;
    }

    fn notices() -> Notices {
        Notices {
            places_base_url: "https://decentraland.org/places".into(),
            content_public_url: "https://peer.example.invalid/content".into(),
        }
    }

    /// The ingestion notices queued so far, by kind, in queue order.
    async fn queued(pool: &PgPool) -> Vec<(String, String)> {
        sqlx::query_as(
            "SELECT kind, subject FROM explore.moderation_hooks WHERE channel = 'places_ingestion' ORDER BY created_at, id",
        )
        .fetch_all(pool)
        .await
        .unwrap()
    }

    async fn pass(pool: &PgPool, notices: Option<&Notices>) -> PassSummary {
        run_once_with_storage(pool, DeriveScope::All, "/content", None, notices)
            .await
            .unwrap()
    }

    /// `old` is replaced by `new` on the content server.
    async fn supersede(pool: &PgPool, old: i32, new: Option<i32>) {
        sqlx::query("UPDATE content.deployments SET deleter_deployment = $2 WHERE id = $1")
            .bind(old)
            .bind(new.unwrap_or(old))
            .execute(pool)
            .await
            .unwrap();
    }

    /// The Genesis rows, as (id, base parcel, entity), by base parcel.
    async fn places(pool: &PgPool) -> Vec<(String, String, String)> {
        sqlx::query_as(
            "SELECT id, base_position, raw->>'entity_id' FROM explore.place \
             WHERE raw->>'source' = 'content' ORDER BY base_position",
        )
        .fetch_all(pool)
        .await
        .unwrap()
    }

    /// Sets the entity timestamp of `entity` to `seconds` before now, so
    /// timestamps agree with the successors a test records.
    async fn stamp(pool: &PgPool, entity: &str, seconds: f64) {
        sqlx::query(
            "UPDATE content.deployments \
             SET entity_timestamp = timezone('UTC', now()) - make_interval(secs => $2) \
             WHERE entity_id = $1",
        )
        .bind(entity)
        .bind(seconds)
        .execute(pool)
        .await
        .unwrap();
    }

    /// Deletes the derived rows as the places mirror does when it takes the
    /// catalogue over (`mirror::retire_derived`), then derives them again,
    /// with one scene per page when `paged`. The Genesis rows it ends with.
    async fn rederived(pool: &PgPool, paged: bool) -> Vec<(String, String, String)> {
        super::super::mirror::retire_derived(pool, None)
            .await
            .unwrap();
        assert_eq!(places(pool).await, []);
        if paged {
            paged_pass(pool).await;
        } else {
            pass(pool, None).await;
        }
        places(pool).await
    }

    /// A place takes its id from the deployment that creates it and keeps it
    /// while each redeployment is the same place: the same base parcel, or the
    /// same footprint under a moved base. Anything else is a new place.
    #[tokio::test]
    async fn a_place_keeps_its_id_while_redeployments_are_the_same_place() {
        let Some(db) =
            crate::db::scratch::OwnedDatabase::new("lineage", crate::db::scratch::Schema::Full, 2)
                .await
        else {
            return;
        };
        let pool = db.pool.clone();
        let row = |id: &str, base: &str, entity: &str| (id.to_string(), base.into(), entity.into());

        let first = scene(&pool, "bafyone", "1,1", &["1,1", "1,2"], None).await;
        pass(&pool, None).await;
        assert_eq!(
            places(&pool).await,
            [row(&born("bafyone"), "1,1", "bafyone")]
        );

        // The same base under another footprint.
        let second = scene(&pool, "bafytwo", "1,1", &["1,1"], None).await;
        supersede(&pool, first, Some(second)).await;
        pass(&pool, None).await;
        assert_eq!(
            places(&pool).await,
            [row(&born("bafyone"), "1,1", "bafytwo")]
        );

        // A moved base over the same footprint, twice between two passes: the
        // pass follows both replacements back to the row.
        let third = scene(&pool, "bafythree", "1,1", &["1,1", "1,2"], None).await;
        supersede(&pool, second, Some(third)).await;
        let fourth = scene(&pool, "bafyfour", "1,2", &["1,1", "1,2"], None).await;
        supersede(&pool, third, Some(fourth)).await;
        pass(&pool, None).await;
        assert_eq!(
            places(&pool).await,
            [row(&born("bafyone"), "1,2", "bafyfour")]
        );

        // Another base and another footprint: a new place, and the old row goes.
        let fifth = scene(&pool, "bafyfive", "1,1", &["1,1", "1,2", "1,3"], None).await;
        supersede(&pool, fourth, Some(fifth)).await;
        pass(&pool, None).await;
        assert_eq!(
            places(&pool).await,
            [row(&born("bafyfive"), "1,1", "bafyfive")]
        );
        db.drop().await;
    }

    /// Content can record two replaced scenes on one base for one successor:
    /// the place is the one a row is bound to, whichever is newer. With no
    /// rows, after a wipe, it is the newer one.
    #[tokio::test]
    async fn the_replaced_scene_with_a_row_is_the_place() {
        let Some(db) =
            crate::db::scratch::OwnedDatabase::new("lineage2", crate::db::scratch::Schema::Full, 2)
                .await
        else {
            return;
        };
        let pool = db.pool.clone();
        let bound = scene(&pool, "bafybound", "3,3", &["3,3"], None).await;
        pass(&pool, None).await;
        let late = scene(&pool, "bafylate", "3,3", &["3,3"], None).await;
        let next = scene(&pool, "bafynext", "3,3", &["3,3"], None).await;
        supersede(&pool, bound, Some(next)).await;
        supersede(&pool, late, Some(next)).await;
        pass(&pool, None).await;
        assert_eq!(
            places(&pool).await,
            [(born("bafybound"), "3,3".into(), "bafynext".into())]
        );
        assert_eq!(
            rederived(&pool, false).await,
            [(born("bafylate"), "3,3".into(), "bafynext".into())]
        );
        db.drop().await;
    }

    /// Of several replaced scenes of one place with no row, the newest in
    /// content's order is the place (timestamp, then entity id), whatever
    /// order this node stored them in.
    #[tokio::test]
    async fn without_a_row_the_newest_replaced_scene_in_content_order_is_the_place() {
        let Some(db) =
            crate::db::scratch::OwnedDatabase::new("lineage7", crate::db::scratch::Schema::Full, 2)
                .await
        else {
            return;
        };
        let pool = db.pool.clone();
        // On each base, two replaced scenes with one timestamp, stored in
        // opposite orders.
        for (base, first, second, next) in [
            ("3,3", "bafyzz", "bafyaa", "bafynext"),
            ("4,4", "bafyab", "bafyzy", "bafyafter"),
        ] {
            let first = scene(&pool, first, base, &[base], None).await;
            let second = scene(&pool, second, base, &[base], None).await;
            sqlx::query(
                "UPDATE content.deployments SET entity_timestamp = timezone('UTC', now()) - interval '1 minute' \
                 WHERE id = ANY($1)",
            )
            .bind([first, second])
            .execute(&pool)
            .await
            .unwrap();
            let next = scene(&pool, next, base, &[base], None).await;
            supersede(&pool, first, Some(next)).await;
            supersede(&pool, second, Some(next)).await;
        }
        let expected = [
            (born("bafyzz"), "3,3".into(), "bafynext".into()),
            (born("bafyzy"), "4,4".into(), "bafyafter".into()),
        ];
        pass(&pool, None).await;
        assert_eq!(places(&pool).await, expected);
        assert_eq!(rederived(&pool, true).await, expected);
        db.drop().await;
    }

    /// A scene this node unpublished ended its place: a later scene on the
    /// same parcels is a new place and does not get the retired id back.
    #[tokio::test]
    async fn a_scene_after_an_unpublished_one_is_a_new_place() {
        let Some(db) =
            crate::db::scratch::OwnedDatabase::new("lineage3", crate::db::scratch::Schema::Full, 2)
                .await
        else {
            return;
        };
        let pool = db.pool.clone();
        let gone = scene(&pool, "bafygone", "4,4", &["4,4"], None).await;
        sqlx::query(
            "INSERT INTO content.local_entities (entity_id, signer) VALUES ('bafygone', '0xabc')",
        )
        .execute(&pool)
        .await
        .unwrap();
        pass(&pool, None).await;
        assert_eq!(places(&pool).await.len(), 1);
        sqlx::query("UPDATE content.local_entities SET tombstoned_at = timezone('UTC', now()) WHERE entity_id = 'bafygone'")
            .execute(&pool)
            .await
            .unwrap();
        pass(&pool, None).await;
        assert!(places(&pool).await.is_empty());
        let back = scene(&pool, "bafyback", "4,4", &["4,4"], None).await;
        supersede(&pool, gone, Some(back)).await;
        pass(&pool, None).await;
        assert_eq!(
            places(&pool).await,
            [(born("bafyback"), "4,4".into(), "bafyback".into())]
        );
        db.drop().await;
    }

    /// Places lists the place a local scene created under the same id: one
    /// row, the upstream's, in either arrival order, and no notice for it.
    #[tokio::test]
    async fn a_mirrored_row_with_the_derived_id_is_the_only_row() {
        let Some(db) =
            crate::db::scratch::OwnedDatabase::new("lineage4", crate::db::scratch::Schema::Full, 2)
                .await
        else {
            return;
        };
        let pool = db.pool.clone();
        let cfg = notices();
        let rows = |pool: PgPool| async move {
            sqlx::query_as::<_, (String, Option<String>, String)>(
                "SELECT id, raw->>'source', origin FROM explore.place ORDER BY id",
            )
            .fetch_all(&pool)
            .await
            .unwrap()
        };
        let mirrored = |entity: &str, base: &str| {
            super::super::mirror::extract_place(&json!({
                "id": born(entity), "title": "Upstream", "base_position": base,
                "positions": [base], "world": false
            }))
            .unwrap()
        };
        for (entity, base, derive_first) in [("bafyfirst", "5,5", true), ("bafythen", "6,6", false)]
        {
            scene(&pool, entity, base, &[base], None).await;
            if derive_first {
                pass(&pool, Some(&cfg)).await;
            }
            super::super::mirror::upsert_rows(&pool, &[mirrored(entity, base)])
                .await
                .unwrap();
            let queued_before = queued(&pool).await.len();
            pass(&pool, Some(&cfg)).await;
            pass(&pool, Some(&cfg)).await;
            assert_eq!(queued(&pool).await.len(), queued_before);
            let held: Vec<_> = rows(pool.clone())
                .await
                .into_iter()
                .filter(|(id, ..)| *id == born(entity))
                .collect();
            assert_eq!(held, [(born(entity), None, "upstream".to_string())]);
        }
        assert_eq!(rows(pool.clone()).await.len(), 2);
        db.drop().await;
    }

    /// The history prune removed the scene a row is bound to before a pass
    /// saw its redeployment: the place on that base parcel, or with that
    /// footprint under a moved base, keeps its id. A row whose scene content
    /// still accounts for is not taken over.
    #[tokio::test]
    async fn a_place_keeps_its_id_when_content_dropped_the_replaced_scene() {
        let Some(db) =
            crate::db::scratch::OwnedDatabase::new("lineage5", crate::db::scratch::Schema::Full, 2)
                .await
        else {
            return;
        };
        let pool = db.pool.clone();
        let prune = |entity: &'static str| {
            let pool = pool.clone();
            async move {
                sqlx::query("DELETE FROM content.deployments WHERE entity_id = $1")
                    .bind(entity)
                    .execute(&pool)
                    .await
                    .unwrap();
            }
        };
        let a = scene(&pool, "bafya", "7,7", &["7,7", "7,8"], None).await;
        pass(&pool, None).await;

        let b = scene(&pool, "bafyb", "7,7", &["7,7"], None).await;
        supersede(&pool, a, Some(b)).await;
        prune("bafya").await;
        pass(&pool, None).await;
        assert_eq!(
            places(&pool).await,
            [(born("bafya"), "7,7".into(), "bafyb".into())]
        );

        // A moved base over the same footprint, its predecessor pruned too.
        let c = scene(&pool, "bafyc", "7,7", &["7,7", "7,8"], None).await;
        supersede(&pool, b, Some(c)).await;
        pass(&pool, None).await;
        let d = scene(&pool, "bafyd", "7,8", &["7,7", "7,8"], None).await;
        supersede(&pool, c, Some(d)).await;
        prune("bafyc").await;
        pass(&pool, None).await;
        assert_eq!(
            places(&pool).await,
            [(born("bafya"), "7,8".into(), "bafyd".into())]
        );

        // Two redeployments between passes, both on record: another place took
        // the parcels, then a third came back to the first row's base.
        let e = scene(&pool, "bafye", "7,7", &["7,7"], None).await;
        supersede(&pool, d, Some(e)).await;
        pass(&pool, None).await;
        assert_eq!(places(&pool).await.len(), 1, "{:?}", places(&pool).await);
        let f = scene(&pool, "bafyf", "7,9", &["7,7", "7,9"], None).await;
        supersede(&pool, e, Some(f)).await;
        let g = scene(&pool, "bafyg", "7,7", &["7,7"], None).await;
        supersede(&pool, f, Some(g)).await;
        pass(&pool, None).await;
        assert_eq!(
            places(&pool).await,
            [(born("bafyg"), "7,7".into(), "bafyg".into())]
        );

        // The row's scene is on record as replaced by a place elsewhere; a
        // scene arriving on its emptied base parcel replaced nothing and is
        // a new place, not that row's.
        let h = scene(&pool, "bafyh", "9,9", &["9,9", "9,8"], None).await;
        pass(&pool, None).await;
        let i = scene(&pool, "bafyi", "9,8", &["9,8", "9,7"], None).await;
        supersede(&pool, h, Some(i)).await;
        scene(&pool, "bafyj", "9,9", &["9,9"], None).await;
        pass(&pool, None).await;
        assert_eq!(
            places(&pool).await,
            [
                (born("bafyg"), "7,7".into(), "bafyg".into()),
                (born("bafyi"), "9,8".into(), "bafyi".into()),
                (born("bafyj"), "9,9".into(), "bafyj".into()),
            ]
        );
        db.drop().await;
    }

    /// The history prune keeps a local scene, so a redeployment can find one
    /// replaced scene on record, a different place, while the scene of its own
    /// place is gone: it still keeps its place's id.
    #[tokio::test]
    async fn a_place_keeps_its_id_when_only_an_unrelated_replaced_scene_is_left() {
        let Some(db) =
            crate::db::scratch::OwnedDatabase::new("lineage6", crate::db::scratch::Schema::Full, 2)
                .await
        else {
            return;
        };
        let pool = db.pool.clone();
        let a = scene(&pool, "bafya", "11,11", &["11,11"], None).await;
        let c = scene(&pool, "bafyc", "11,12", &["11,12", "11,13"], None).await;
        sqlx::query(
            "INSERT INTO content.local_entities (entity_id, signer) VALUES ('bafyc', '0xabc')",
        )
        .execute(&pool)
        .await
        .unwrap();
        pass(&pool, None).await;
        assert_eq!(
            places(&pool).await,
            [
                (born("bafya"), "11,11".into(), "bafya".into()),
                (born("bafyc"), "11,12".into(), "bafyc".into()),
            ]
        );

        // The peer's scene replaces both, and the prune removes the peer's
        // replaced scene before a pass runs.
        let b = scene(&pool, "bafyb", "11,11", &["11,11", "11,12"], None).await;
        supersede(&pool, a, Some(b)).await;
        supersede(&pool, c, Some(b)).await;
        sqlx::query("DELETE FROM content.deployments WHERE entity_id = 'bafya'")
            .execute(&pool)
            .await
            .unwrap();
        pass(&pool, None).await;
        assert_eq!(
            places(&pool).await,
            [(born("bafya"), "11,11".into(), "bafyb".into())]
        );
        // With no row to continue, the oldest scene of the place content
        // holds is where it starts.
        assert_eq!(
            rederived(&pool, false).await,
            [(born("bafyb"), "11,11".into(), "bafyb".into())]
        );
        db.drop().await;
    }

    /// A row keyed by its base parcel is the place of the scene that stood
    /// there when it was last written, not of a later scene that took the
    /// parcel back after a different place had it.
    #[tokio::test]
    async fn a_base_parcel_row_is_not_handed_to_a_later_different_place() {
        let Some(db) = crate::db::scratch::OwnedDatabase::new(
            "parcelid2",
            crate::db::scratch::Schema::Full,
            2,
        )
        .await
        else {
            return;
        };
        let pool = db.pool.clone();
        let parcel_id = super::super::parcel_place_id("1,1");
        let e = scene(&pool, "bafye", "1,1", &["1,1"], None).await;
        pass(&pool, None).await;
        sqlx::query("UPDATE explore.place SET id = $1, raw = raw - 'entity_id' || jsonb_build_object('id', $1) WHERE id = $2")
            .bind(&parcel_id)
            .bind(born("bafye"))
            .execute(&pool)
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;
        let f = scene(&pool, "bafyf", "0,1", &["0,1", "1,1"], None).await;
        supersede(&pool, e, Some(f)).await;
        let g = scene(&pool, "bafyg", "1,1", &["1,1"], None).await;
        supersede(&pool, f, Some(g)).await;
        pass(&pool, None).await;
        assert_eq!(
            places(&pool).await,
            [(born("bafyg"), "1,1".into(), "bafyg".into())]
        );
        db.drop().await;
    }

    /// A row keyed by its base parcel that names no entity keeps that id,
    /// and so does the place through its next redeployment.
    #[tokio::test]
    async fn a_row_keyed_by_its_base_parcel_keeps_that_id() {
        let Some(db) =
            crate::db::scratch::OwnedDatabase::new("parcelid", crate::db::scratch::Schema::Full, 2)
                .await
        else {
            return;
        };
        let pool = db.pool.clone();
        let parcel_id = super::super::parcel_place_id("2,2");
        let first = scene(&pool, "bafyearly", "2,2", &["2,2"], None).await;
        pass(&pool, None).await;
        sqlx::query("UPDATE explore.place SET id = $1, raw = raw - 'entity_id' || jsonb_build_object('id', $1) WHERE id = $2")
            .bind(&parcel_id)
            .bind(born("bafyearly"))
            .execute(&pool)
            .await
            .unwrap();

        pass(&pool, None).await;
        assert_eq!(
            places(&pool).await,
            [(parcel_id.clone(), "2,2".into(), "bafyearly".into())]
        );

        let second = scene(&pool, "bafylater", "2,2", &["2,2", "2,3"], None).await;
        supersede(&pool, first, Some(second)).await;
        pass(&pool, None).await;
        assert_eq!(
            places(&pool).await,
            [(parcel_id, "2,2".into(), "bafylater".into())]
        );
        db.drop().await;
    }

    /// `old` is redeployed as `entity` while a pass is under way: right after
    /// the pass writes the row of `written` (an entity), or at its first write
    /// when `written` is `None`. The new deployment keeps the base parcel and
    /// footprint.
    async fn redeploy_during_the_pass(
        pool: &PgPool,
        written: Option<&str>,
        old: i32,
        entity: &str,
    ) {
        redeploy_during_the_pass_onto(pool, written, old, entity, None).await;
    }

    /// [`redeploy_during_the_pass`], onto `(base, parcels)` when given.
    async fn redeploy_during_the_pass_onto(
        pool: &PgPool,
        written: Option<&str>,
        old: i32,
        entity: &str,
        onto: Option<(&str, &[&str])>,
    ) {
        let (metadata, pointers) = match onto {
            None => ("entity_metadata".to_string(), "entity_pointers".to_string()),
            Some((base, parcels)) => (
                format!(
                    "'{}'::json",
                    json!({ "v": { "scene": { "base": base, "parcels": parcels }, "display": { "title": format!("scene {entity}") } } })
                ),
                format!(
                    "ARRAY[{}]",
                    parcels
                        .iter()
                        .map(|p| format!("'{p}'"))
                        .collect::<Vec<_>>()
                        .join(",")
                ),
            ),
        };
        let armed: NaiveDateTime = sqlx::query_scalar("SELECT timezone('UTC', clock_timestamp())")
            .fetch_one(pool)
            .await
            .unwrap();
        let written = written.map_or("NULL".to_string(), |written| format!("'{written}'"));
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "CREATE OR REPLACE FUNCTION explore.test_redeploy() RETURNS trigger LANGUAGE plpgsql AS $$ \
             DECLARE new_id integer; \
             BEGIN \
                 IF EXISTS (SELECT 1 FROM content.deployments WHERE entity_id = '{entity}') THEN \
                     RETURN NULL; \
                 END IF; \
                 IF {written}::text IS NULL OR EXISTS (SELECT 1 FROM explore.place \
                      WHERE raw->>'entity_id' = {written} AND fetched_at >= '{armed}'::timestamp) THEN \
                     INSERT INTO content.deployments (deployer_address, version, entity_type, entity_id, \
                            entity_metadata, entity_timestamp, entity_pointers, local_timestamp, auth_chain) \
                     SELECT deployer_address, version, entity_type, '{entity}', {metadata}, \
                            timezone('UTC', clock_timestamp()), {pointers}, \
                            timezone('UTC', clock_timestamp()), auth_chain \
                       FROM content.deployments WHERE id = {old} \
                     RETURNING id INTO new_id; \
                     UPDATE content.deployments SET deleter_deployment = new_id WHERE id = {old}; \
                 END IF; \
                 RETURN NULL; \
             END $$"
        )))
        .execute(pool)
        .await
        .unwrap();
        sqlx::query("DROP TRIGGER IF EXISTS test_redeploy ON explore.place")
            .execute(pool)
            .await
            .unwrap();
        sqlx::query(
            "CREATE TRIGGER test_redeploy AFTER INSERT OR UPDATE ON explore.place \
             FOR EACH STATEMENT EXECUTE FUNCTION explore.test_redeploy()",
        )
        .execute(pool)
        .await
        .unwrap();
    }

    /// A pass of one scene per page.
    async fn paged_pass(pool: &PgPool) {
        run_pass(pool, DeriveScope::All, "/content", None, None, 1, &mut None)
            .await
            .unwrap();
    }

    /// The deployment that replaced `old`, by entity.
    async fn replaced_by(pool: &PgPool, old: i32) -> Option<String> {
        sqlx::query_scalar(
            "SELECT n.entity_id FROM content.deployments d \
             JOIN content.deployments n ON n.id = d.deleter_deployment WHERE d.id = $1",
        )
        .bind(old)
        .fetch_optional(pool)
        .await
        .unwrap()
    }

    /// A scene is redeployed after the running pass wrote its page: the new
    /// scene, read on a later page, takes over the row the replaced one just
    /// claimed, and the next pass keeps it. Giving the new scene an id of its
    /// own instead would drop the place's row at the next pass.
    #[tokio::test]
    async fn a_scene_redeployed_after_its_page_was_written_passes_its_id_on() {
        let Some(db) =
            crate::db::scratch::OwnedDatabase::new("midpass", crate::db::scratch::Schema::Full, 2)
                .await
        else {
            return;
        };
        let pool = db.pool.clone();
        let row = |id: &str, base: &str, entity: &str| (id.to_string(), base.into(), entity.into());

        // A row bound to its scene.
        let first = scene(&pool, "bafyone", "1,1", &["1,1"], None).await;
        // A row keyed by its base parcel that names no entity.
        let early = scene(&pool, "bafyearly", "2,2", &["2,2"], None).await;
        pass(&pool, None).await;
        let parcel_id = super::super::parcel_place_id("2,2");
        sqlx::query("UPDATE explore.place SET id = $1, raw = raw - 'entity_id' || jsonb_build_object('id', $1) WHERE id = $2")
            .bind(&parcel_id)
            .bind(born("bafyearly"))
            .execute(&pool)
            .await
            .unwrap();

        redeploy_during_the_pass(&pool, Some("bafyone"), first, "bafytwo").await;
        paged_pass(&pool).await;
        assert_eq!(replaced_by(&pool, first).await.as_deref(), Some("bafytwo"));
        let expected = [
            row(&born("bafyone"), "1,1", "bafytwo"),
            row(&parcel_id, "2,2", "bafyearly"),
        ];
        assert_eq!(places(&pool).await, expected);

        redeploy_during_the_pass(&pool, Some("bafyearly"), early, "bafylater").await;
        paged_pass(&pool).await;
        assert_eq!(
            replaced_by(&pool, early).await.as_deref(),
            Some("bafylater")
        );
        let expected = [
            row(&born("bafyone"), "1,1", "bafytwo"),
            row(&parcel_id, "2,2", "bafylater"),
        ];
        assert_eq!(places(&pool).await, expected);

        // A place created and redeployed within one pass.
        let third = scene(&pool, "bafythree", "3,3", &["3,3"], None).await;
        redeploy_during_the_pass(&pool, Some("bafythree"), third, "bafyfour").await;
        paged_pass(&pool).await;
        assert_eq!(replaced_by(&pool, third).await.as_deref(), Some("bafyfour"));
        let expected = [
            row(&born("bafyone"), "1,1", "bafytwo"),
            row(&parcel_id, "2,2", "bafylater"),
            row(&born("bafythree"), "3,3", "bafyfour"),
        ];
        assert_eq!(places(&pool).await, expected);

        sqlx::query("DROP TRIGGER test_redeploy ON explore.place")
            .execute(&pool)
            .await
            .unwrap();
        pass(&pool, None).await;
        assert_eq!(places(&pool).await, expected);
        db.drop().await;
    }

    /// A scene is redeployed while a pass is under way and before the pass
    /// reaches it. The pass no longer finds the replaced scene, so it has to
    /// read the new one, which continues the row: a pass bounded to the
    /// deployments present at its start would write neither, and its prune
    /// would drop the place's row.
    #[tokio::test]
    async fn a_scene_redeployed_before_its_page_was_read_passes_its_id_on() {
        let Some(db) =
            crate::db::scratch::OwnedDatabase::new("midpass2", crate::db::scratch::Schema::Full, 2)
                .await
        else {
            return;
        };
        let pool = db.pool.clone();
        let row = |id: &str, base: &str, entity: &str| (id.to_string(), base.into(), entity.into());

        scene(&pool, "bafyzero", "0,0", &["0,0"], None).await;
        let first = scene(&pool, "bafyone", "1,1", &["1,1"], None).await;
        pass(&pool, None).await;
        let parcel_id = super::super::parcel_place_id("1,1");
        sqlx::query("UPDATE explore.place SET id = $1, raw = raw - 'entity_id' || jsonb_build_object('id', $1) WHERE id = $2")
            .bind(&parcel_id)
            .bind(born("bafyone"))
            .execute(&pool)
            .await
            .unwrap();

        redeploy_during_the_pass(&pool, None, first, "bafytwo").await;
        paged_pass(&pool).await;
        assert_eq!(replaced_by(&pool, first).await.as_deref(), Some("bafytwo"));
        assert_eq!(
            places(&pool).await,
            [
                row(&born("bafyzero"), "0,0", "bafyzero"),
                row(&parcel_id, "1,1", "bafytwo"),
            ]
        );
        db.drop().await;
    }

    /// Two scenes of one pass whose chains end at one row, neither the same
    /// place as the other: the first keeps the row and the second is a place
    /// of its own. The prune removed the row's scene, which `bafyx` replaced
    /// on its base parcel; `bafyp` lands while the pass runs with the row's
    /// footprint under another base and replaces `bafyx`.
    #[tokio::test]
    async fn two_unrelated_scenes_never_share_a_row() {
        let Some(db) =
            crate::db::scratch::OwnedDatabase::new("claimed", crate::db::scratch::Schema::Full, 2)
                .await
        else {
            return;
        };
        let pool = db.pool.clone();
        let row = |id: &str, base: &str, entity: &str| (id.to_string(), base.into(), entity.into());
        let gone = scene(&pool, "bafygone", "5,5", &["5,5", "5,6"], None).await;
        pass(&pool, None).await;
        let x = scene(&pool, "bafyx", "5,5", &["5,5"], None).await;
        supersede(&pool, gone, Some(x)).await;
        sqlx::query("DELETE FROM content.deployments WHERE entity_id = 'bafygone'")
            .execute(&pool)
            .await
            .unwrap();
        redeploy_during_the_pass_onto(
            &pool,
            Some("bafyx"),
            x,
            "bafyp",
            Some(("5,6", &["5,5", "5,6"])),
        )
        .await;
        paged_pass(&pool).await;
        assert_eq!(replaced_by(&pool, x).await.as_deref(), Some("bafyp"));
        assert_eq!(
            places(&pool).await,
            [
                row(&born("bafygone"), "5,5", "bafyx"),
                row(&born("bafyp"), "5,6", "bafyp"),
            ]
        );
        sqlx::query("DROP TRIGGER test_redeploy ON explore.place")
            .execute(&pool)
            .await
            .unwrap();
        pass(&pool, None).await;
        assert_eq!(places(&pool).await, [row(&born("bafyp"), "5,6", "bafyp")]);
        db.drop().await;
    }

    /// A place split in two keeps its id on the half that replaced it on its
    /// base parcel; the other half, which replaced nothing, is a new place.
    /// When the other half lands first, it is the one that replaced the
    /// place, and neither half is the same place.
    #[tokio::test]
    async fn a_split_place_keeps_its_id_on_its_base_parcel() {
        let Some(db) =
            crate::db::scratch::OwnedDatabase::new("split", crate::db::scratch::Schema::Full, 2)
                .await
        else {
            return;
        };
        let pool = db.pool.clone();
        let row = |id: &str, base: &str, entity: &str| (id.to_string(), base.into(), entity.into());
        let a = scene(&pool, "bafya", "1,1", &["1,1", "1,2"], None).await;
        let b = scene(&pool, "bafyb", "2,1", &["2,1", "2,2"], None).await;
        pass(&pool, None).await;

        // The base half first, then the other.
        let x = scene(&pool, "bafyx", "1,1", &["1,1"], None).await;
        supersede(&pool, a, Some(x)).await;
        pass(&pool, None).await;
        scene(&pool, "bafyy", "1,2", &["1,2"], None).await;
        // The other half first, then the base half.
        let w = scene(&pool, "bafyw", "2,2", &["2,2"], None).await;
        supersede(&pool, b, Some(w)).await;
        scene(&pool, "bafyv", "2,1", &["2,1"], None).await;
        pass(&pool, None).await;
        let expected = [
            row(&born("bafya"), "1,1", "bafyx"),
            row(&born("bafyy"), "1,2", "bafyy"),
            row(&born("bafyv"), "2,1", "bafyv"),
            row(&born("bafyw"), "2,2", "bafyw"),
        ];
        assert_eq!(places(&pool).await, expected);
        assert_eq!(rederived(&pool, false).await, expected);
        db.drop().await;
    }

    /// Two places merged by one scene based on the second's base parcel: the
    /// merged place keeps the second's id, and the first's row goes.
    #[tokio::test]
    async fn a_merged_place_keeps_the_id_of_the_place_on_its_base_parcel() {
        let Some(db) =
            crate::db::scratch::OwnedDatabase::new("merge", crate::db::scratch::Schema::Full, 2)
                .await
        else {
            return;
        };
        let pool = db.pool.clone();
        let first = scene(&pool, "bafyfirst", "3,1", &["3,1"], None).await;
        let second = scene(&pool, "bafysecond", "3,2", &["3,2"], None).await;
        pass(&pool, None).await;
        let merged = scene(&pool, "bafymerged", "3,2", &["3,1", "3,2"], None).await;
        supersede(&pool, first, Some(merged)).await;
        supersede(&pool, second, Some(merged)).await;
        pass(&pool, None).await;
        let expected = [(born("bafysecond"), "3,2".into(), "bafymerged".into())];
        assert_eq!(places(&pool).await, expected);
        assert_eq!(rederived(&pool, false).await, expected);
        db.drop().await;
    }

    /// A deployment that arrives late, older than the scene standing on its
    /// parcels and not the same place as it, takes that scene's recorded
    /// predecessor. A standing scene that has a row keeps it; one that has no
    /// row yet is a new place (Places keeps the place). With no rows, after a
    /// wipe, both are new places. One older than a place's first scene and on
    /// its base parcel becomes that scene's predecessor: the row keeps its id,
    /// and after a wipe the place is the late one's.
    #[tokio::test]
    async fn a_late_older_deployment_changes_a_chain_a_row_keeps_its_id_through() {
        let Some(db) =
            crate::db::scratch::OwnedDatabase::new("late", crate::db::scratch::Schema::Full, 2)
                .await
        else {
            return;
        };
        let pool = db.pool.clone();
        let row = |id: &str, base: &str, entity: &str| (id.to_string(), base.into(), entity.into());
        // Content's record once the late deployment lands: `old` is replaced
        // by the late one, and the late one by the standing scene.
        async fn late(
            pool: &PgPool,
            old: i32,
            (entity, base, parcels): (&str, &str, &[&str]),
            standing: i32,
        ) {
            let late = scene(pool, entity, base, parcels, Some(standing)).await;
            stamp(pool, entity, 20.0).await;
            supersede(pool, old, Some(late)).await;
        }
        let a = scene(&pool, "bafya", "6,1", &["6,1"], None).await;
        let b = scene(&pool, "bafyb", "8,1", &["8,1"], None).await;
        let c = scene(&pool, "bafyc", "10,1", &["10,1"], None).await;
        for entity in ["bafya", "bafyb", "bafyc"] {
            stamp(&pool, entity, 30.0).await;
        }
        pass(&pool, None).await;
        // Older than the place's first scene, on its base parcel.
        scene(&pool, "bafye", "10,1", &["10,1"], Some(c)).await;
        stamp(&pool, "bafye", 40.0).await;

        // A pass sees the standing scene before the late deployment lands.
        let s = scene(&pool, "bafys", "6,1", &["6,1"], None).await;
        stamp(&pool, "bafys", 10.0).await;
        supersede(&pool, a, Some(s)).await;
        pass(&pool, None).await;
        late(&pool, a, ("bafyl", "6,2", &["6,1", "6,2"]), s).await;
        // The late deployment lands before a pass sees the standing scene.
        let t = scene(&pool, "bafyt", "8,1", &["8,1"], None).await;
        stamp(&pool, "bafyt", 10.0).await;
        supersede(&pool, b, Some(t)).await;
        late(&pool, b, ("bafym", "8,2", &["8,1", "8,2"]), t).await;
        pass(&pool, None).await;
        assert_eq!(
            places(&pool).await,
            [
                row(&born("bafyc"), "10,1", "bafyc"),
                row(&born("bafya"), "6,1", "bafys"),
                row(&born("bafyt"), "8,1", "bafyt"),
            ]
        );
        assert_eq!(
            rederived(&pool, false).await,
            [
                row(&born("bafye"), "10,1", "bafyc"),
                row(&born("bafys"), "6,1", "bafys"),
                row(&born("bafyt"), "8,1", "bafyt"),
            ]
        );
        db.drop().await;
    }

    /// Ids depend on content alone when none of the cases `DATABASE.md`
    /// "Genesis place ids" lists holds (a pruned history, a chain past
    /// [`MAX_LINEAGE`], a late older deployment, a bound row that loses a tie
    /// in content order, a row that names no entity): a catalogue wiped and
    /// derived again, in one page or many, has the ids the passes gave it one
    /// redeployment at a time.
    #[tokio::test]
    async fn a_wiped_catalogue_is_derived_again_with_the_same_ids() {
        let Some(db) =
            crate::db::scratch::OwnedDatabase::new("rederive", crate::db::scratch::Schema::Full, 2)
                .await
        else {
            return;
        };
        let pool = db.pool.clone();
        let row = |id: &str, base: &str, entity: &str| (id.to_string(), base.into(), entity.into());
        let a = scene(&pool, "bafya", "1,1", &["1,1"], None).await;
        let p = scene(&pool, "bafyp", "3,1", &["3,1"], None).await;
        let q = scene(&pool, "bafyq", "3,2", &["3,2"], None).await;
        let n = scene(&pool, "bafyn", "5,5", &["5,5"], None).await;
        let d = scene(&pool, "bafyd", "7,7", &["7,7"], None).await;
        pass(&pool, None).await;
        // The same base under a larger footprint, then a moved base over it.
        let b = scene(&pool, "bafyb", "1,1", &["1,1", "1,2"], None).await;
        supersede(&pool, a, Some(b)).await;
        pass(&pool, None).await;
        let c = scene(&pool, "bafyc", "1,2", &["1,1", "1,2"], None).await;
        supersede(&pool, b, Some(c)).await;
        pass(&pool, None).await;
        // A split: the base half keeps the place, the other half is new.
        let x = scene(&pool, "bafyx", "1,2", &["1,2"], None).await;
        supersede(&pool, c, Some(x)).await;
        scene(&pool, "bafyy", "1,1", &["1,1"], None).await;
        pass(&pool, None).await;
        // A merge onto the second place's base parcel.
        let m = scene(&pool, "bafym", "3,2", &["3,1", "3,2"], None).await;
        supersede(&pool, p, Some(m)).await;
        supersede(&pool, q, Some(m)).await;
        pass(&pool, None).await;
        // Another place on the parcels.
        let o = scene(&pool, "bafyo", "5,6", &["5,5", "5,6"], None).await;
        supersede(&pool, n, Some(o)).await;
        pass(&pool, None).await;
        // Two redeployments between passes.
        let e = scene(&pool, "bafye", "7,7", &["7,7", "7,8"], None).await;
        supersede(&pool, d, Some(e)).await;
        let f = scene(&pool, "bafyf", "7,8", &["7,7", "7,8"], None).await;
        supersede(&pool, e, Some(f)).await;
        pass(&pool, None).await;
        let expected = [
            row(&born("bafyy"), "1,1", "bafyy"),
            row(&born("bafya"), "1,2", "bafyx"),
            row(&born("bafyq"), "3,2", "bafym"),
            row(&born("bafyo"), "5,6", "bafyo"),
            row(&born("bafyd"), "7,8", "bafyf"),
        ];
        assert_eq!(places(&pool).await, expected);
        assert_eq!(rederived(&pool, false).await, expected);
        assert_eq!(rederived(&pool, true).await, expected);
        db.drop().await;
    }

    /// A chain of replaced scenes is followed for [`MAX_LINEAGE`] steps: a
    /// longer one is cut there, and the scene it stops at seeds the id.
    #[tokio::test]
    async fn a_lineage_is_cut_at_its_length_bound() {
        let Some(db) = crate::db::scratch::OwnedDatabase::new(
            "longchain",
            crate::db::scratch::Schema::Full,
            2,
        )
        .await
        else {
            return;
        };
        let pool = db.pool.clone();
        let last = MAX_LINEAGE + 5;
        let mut previous = None;
        for n in 0..=last {
            let deployment = scene(&pool, &format!("bafychain{n}"), "4,4", &["4,4"], None).await;
            if let Some(previous) = previous {
                supersede(&pool, previous, Some(deployment)).await;
            }
            previous = Some(deployment);
        }
        for _ in 0..2 {
            pass(&pool, None).await;
            assert_eq!(
                places(&pool).await,
                [(
                    born(&format!("bafychain{}", last - MAX_LINEAGE)),
                    "4,4".into(),
                    format!("bafychain{last}")
                )]
            );
        }
        db.drop().await;
    }

    #[tokio::test]
    async fn without_the_webhook_a_pass_queues_nothing_and_still_stamps_the_entity() {
        let Some(db) = crate::db::scratch::OwnedDatabase::new(
            "notices_off",
            crate::db::scratch::Schema::Full,
            2,
        )
        .await
        else {
            return;
        };
        let pool = db.pool.clone();
        let first = scene(&pool, "bafyfirst", "1,1", &["1,1"], None).await;
        pass(&pool, None).await;
        let second = scene(&pool, "bafysecond", "1,1", &["1,1"], None).await;
        supersede(&pool, first, Some(second)).await;
        pass(&pool, None).await;
        assert!(queued(&pool).await.is_empty());
        let entity: String =
            sqlx::query_scalar("SELECT raw->>'entity_id' FROM explore.place WHERE id = $1")
                .bind(born("bafyfirst"))
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(entity, "bafysecond");
        db.drop().await;
    }

    /// New, unchanged, redeployed, overwritten and undeployed scenes; a row
    /// derived before the entity key existed and a mirrored row stay silent.
    #[tokio::test]
    async fn each_state_change_queues_one_notice_and_a_repeated_pass_none() {
        let Some(db) =
            crate::db::scratch::OwnedDatabase::new("notices", crate::db::scratch::Schema::Full, 2)
                .await
        else {
            return;
        };
        let pool = db.pool.clone();
        let cfg = notices();
        let place = |base: &str| super::super::parcel_place_id(base);
        // A row an older binary derived (no `entity_id`) and a mirrored row.
        let old = scene(&pool, "bafyold", "5,5", &["5,5"], None).await;
        pass(&pool, None).await;
        sqlx::query("UPDATE explore.place SET id = $1, raw = raw - 'entity_id' || jsonb_build_object('id', $1) WHERE id = $2")
            .bind(place("5,5"))
            .bind(born("bafyold"))
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO explore.place (id, title, base_position, raw) VALUES ('mirrored', 'Mirrored', '9,9', '{\"source\":\"upstream\"}')")
            .execute(&pool)
            .await
            .unwrap();

        let a = scene(&pool, "bafya", "1,1", &["1,1"], None).await;
        pass(&pool, Some(&cfg)).await;
        assert_eq!(
            queued(&pool).await,
            vec![("new".into(), born("bafya"))],
            "the new scene notifies; the pre-upgrade row takes its entity silently"
        );
        pass(&pool, Some(&cfg)).await;
        assert_eq!(
            queued(&pool).await.len(),
            1,
            "an unchanged pass queues nothing"
        );

        let a2 = scene(&pool, "bafya2", "1,1", &["1,1"], None).await;
        supersede(&pool, a, Some(a2)).await;
        pass(&pool, Some(&cfg)).await;
        pass(&pool, Some(&cfg)).await;
        assert_eq!(
            queued(&pool).await[1..],
            [("updated".to_string(), born("bafya"))],
            "a redeployment notifies once"
        );

        // A deployment on 6,6 and 5,5 overwrites the old scene based on 5,5.
        let b = scene(&pool, "bafyb", "6,6", &["6,6", "5,5"], None).await;
        supersede(&pool, old, Some(b)).await;
        pass(&pool, Some(&cfg)).await;
        assert_eq!(
            queued(&pool).await[2..],
            [
                ("new".to_string(), born("bafyb")),
                ("overwritten".to_string(), place("5,5")),
            ]
        );
        let overwritten: Value = sqlx::query_scalar(
            "SELECT payload FROM explore.moderation_hooks WHERE kind = 'overwritten'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(
            overwritten["blocks"][0]["text"]["text"],
            ":x: 1 place overwritten in: 5,5"
        );

        // An undeployment prunes the place without a notice.
        supersede(&pool, a2, None).await;
        let out = pass(&pool, Some(&cfg)).await;
        assert_eq!(out.pruned, 1);
        assert_eq!(queued(&pool).await.len(), 4);
        db.drop().await;
    }

    #[tokio::test]
    async fn a_burst_posts_the_budget_and_a_summary_and_a_first_lone_deploy_posts_itself() {
        let Some(db) = crate::db::scratch::OwnedDatabase::new(
            "notices_burst",
            crate::db::scratch::Schema::Full,
            2,
        )
        .await
        else {
            return;
        };
        let pool = db.pool.clone();
        let cfg = notices();
        let budget = super::super::ingestion_notices::PASS_BUDGET;
        let kinds = |pool: PgPool| async move {
            queued(&pool)
                .await
                .into_iter()
                .map(|(kind, _)| kind)
                .collect::<Vec<_>>()
        };
        // An empty catalogue (a fresh Local node) and one deployment: its own
        // notice.
        scene(&pool, "bafylone", "0,0", &["0,0"], None).await;
        pass(&pool, Some(&cfg)).await;
        assert_eq!(kinds(pool.clone()).await, vec!["new"]);
        sqlx::query("DELETE FROM explore.moderation_hooks")
            .execute(&pool)
            .await
            .unwrap();

        // More than the budget at once (a fresh node's first pass has no
        // special case): the budget one by one, the rest summarized.
        for i in 0..budget + 3 {
            scene(
                &pool,
                &format!("bafyboot{i}"),
                &format!("1,{i}"),
                &[&format!("1,{i}")],
                None,
            )
            .await;
        }
        pass(&pool, Some(&cfg)).await;
        let after = kinds(pool.clone()).await;
        assert_eq!(after.iter().filter(|k| *k == "new").count(), budget);
        assert_eq!(after.iter().filter(|k| *k == "summary").count(), 1);
        let summary: Value = sqlx::query_scalar(
            "SELECT payload FROM explore.moderation_hooks WHERE kind = 'summary'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(
            summary["blocks"][0]["text"]["text"],
            ":package: Place catalogue pass: 3 more new and 0 more updated places and worlds"
        );
        pass(&pool, Some(&cfg)).await;
        assert_eq!(
            kinds(pool.clone()).await.len(),
            after.len(),
            "the summarized places are not posted later"
        );
        db.drop().await;
    }

    /// A scene deployment `hours_ago` with the given metadata.
    async fn raw_scene(
        pool: &PgPool,
        entity_id: &str,
        meta: Value,
        pointers: &[&str],
        hours_ago: i32,
    ) -> i32 {
        sqlx::query_scalar(
            "INSERT INTO content.deployments (deployer_address, version, entity_type, entity_id, entity_metadata,
                 entity_timestamp, entity_pointers, local_timestamp, auth_chain)
             VALUES ('0xAbC', 'v3', 'scene', $1, $2::json, timezone('UTC', now()) - $4 * interval '1 hour', $3,
                     timezone('UTC', now()), '[]')
             RETURNING id",
        )
        .bind(entity_id)
        .bind(meta.to_string())
        .bind(pointers.iter().map(|p| p.to_string()).collect::<Vec<_>>())
        .bind(hours_ago)
        .fetch_one(pool)
        .await
        .unwrap()
    }

    /// A recent scene with an invalid scene.json or no scene metadata
    /// notifies once; the same problems on an older deployment stay silent.
    #[tokio::test]
    async fn an_invalid_or_rejected_recent_scene_notifies_once() {
        let Some(db) = crate::db::scratch::OwnedDatabase::new(
            "notices_invalid",
            crate::db::scratch::Schema::Full,
            2,
        )
        .await
        else {
            return;
        };
        let pool = db.pool.clone();
        let cfg = notices();
        let token = uuid::Uuid::new_v4().simple().to_string();
        let root = std::env::temp_dir().join(format!("notice-invalid-{token}"));
        let storage = crate::storage::Storage::from_config(&root).await.unwrap();
        let not_an_object = bytes::Bytes::from_static(b"[1, 2]");
        let hash = crate::auth::hash_bytes(&not_an_object);
        storage.store(&hash, not_an_object).await.unwrap();
        let scene_meta =
            |base: &str| json!({ "v": { "scene": { "base": base, "parcels": [base] } } });
        let no_scene = json!({ "v": { "display": { "title": "no scene" } } });
        for (entity, meta, hours_ago) in [
            ("bafyinvalid", scene_meta("7,7"), 1),
            ("bafyoldinvalid", scene_meta("8,8"), 48),
        ] {
            let id = raw_scene(&pool, entity, meta, &[], hours_ago).await;
            sqlx::query("INSERT INTO content.content_files (deployment, content_hash, key) VALUES ($1, $2, 'scene.json')")
                .bind(id).bind(&hash).execute(&pool).await.unwrap();
        }
        raw_scene(&pool, "bafyrejected", no_scene.clone(), &[], 1).await;
        raw_scene(&pool, "bafyoldrejected", no_scene, &[], 48).await;
        for _ in 0..2 {
            run_once_with_storage(
                &pool,
                DeriveScope::All,
                "/content",
                Some(&storage),
                Some(&cfg),
            )
            .await
            .unwrap();
        }
        let errors: Vec<(String, String)> = sqlx::query_as(
            "SELECT subject, dedupe_key FROM explore.moderation_hooks WHERE kind = 'error' ORDER BY dedupe_key",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(
            errors,
            vec![
                (born("bafyinvalid"), "invalid:bafyinvalid".to_string()),
                (
                    "bafyrejected".to_string(),
                    "rejected:bafyrejected".to_string()
                ),
            ]
        );
        // The invalid scene redeployed within the hour is another entity on
        // the same place: its error is not reported again.
        let again = raw_scene(&pool, "bafyinvalidagain", scene_meta("7,7"), &[], 0).await;
        sqlx::query("INSERT INTO content.content_files (deployment, content_hash, key) VALUES ($1, $2, 'scene.json')")
            .bind(again).bind(&hash).execute(&pool).await.unwrap();
        sqlx::query("UPDATE content.deployments SET deleter_deployment = $1 WHERE entity_id = 'bafyinvalid'")
            .bind(again)
            .execute(&pool)
            .await
            .unwrap();
        run_once_with_storage(
            &pool,
            DeriveScope::All,
            "/content",
            Some(&storage),
            Some(&cfg),
        )
        .await
        .unwrap();
        let invalid: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM explore.moderation_hooks WHERE kind = 'error' AND dedupe_key LIKE 'invalid:%'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(invalid, 1);
        tokio::fs::remove_dir_all(root).await.unwrap();
        db.drop().await;
    }

    #[tokio::test]
    async fn an_unreadable_scene_notifies_once_across_passes() {
        let Some(db) = crate::db::scratch::OwnedDatabase::new(
            "notices_error",
            crate::db::scratch::Schema::Full,
            2,
        )
        .await
        else {
            return;
        };
        let pool = db.pool.clone();
        let cfg = notices();
        let token = uuid::Uuid::new_v4().simple().to_string();
        let root = std::env::temp_dir().join(format!("notice-error-{token}"));
        let storage = crate::storage::Storage::from_config(&root).await.unwrap();
        scene(&pool, "bafyfine", "3,3", &["3,3"], None).await;
        pass(&pool, Some(&cfg)).await;
        let broken = scene(&pool, "bafybroken", "4,4", &["4,4"], None).await;
        let bytes = bytes::Bytes::from_static(br#"{"runtimeVersion":"7"}"#);
        let hash = crate::auth::hash_bytes(&bytes);
        storage.store(&hash, bytes).await.unwrap();
        sqlx::query("INSERT INTO content.content_files (deployment, content_hash, key) VALUES ($1, $2, 'scene.json')")
            .bind(broken).bind(&hash).execute(&pool).await.unwrap();
        let path = storage.file_path(&hash).await.unwrap().unwrap();
        tokio::fs::remove_file(&path).await.unwrap();
        tokio::fs::create_dir(&path).await.unwrap();
        for _ in 0..2 {
            run_once_with_storage(
                &pool,
                DeriveScope::All,
                "/content",
                Some(&storage),
                Some(&cfg),
            )
            .await
            .unwrap();
        }
        assert_eq!(
            queued(&pool).await,
            vec![
                ("new".into(), born("bafyfine")),
                ("error".into(), born("bafybroken"))
            ]
        );
        tokio::fs::remove_dir_all(root).await.unwrap();
        db.drop().await;
    }

    #[tokio::test]
    async fn a_local_world_notifies_when_listed_and_when_redeployed() {
        let Some(db) = crate::db::scratch::OwnedDatabase::new(
            "notices_world",
            crate::db::scratch::Schema::Full,
            2,
        )
        .await
        else {
            return;
        };
        let pool = db.pool.clone();
        let cfg = notices();
        let url = "https://node.example.invalid/content";
        world(&pool, "fun.dcl.eth", None, "unrestricted").await;
        let mut edit = pool.begin().await.unwrap();
        mark_world_dirty(&mut edit, "fun.dcl.eth").await.unwrap();
        edit.commit().await.unwrap();
        assert_eq!(
            refresh_queued_worlds(&pool, url, Some(&cfg)).await.unwrap(),
            1
        );
        run_once_with_storage(&pool, DeriveScope::Local, url, None, Some(&cfg))
            .await
            .unwrap();
        assert_eq!(
            queued(&pool).await,
            vec![("new".into(), "fun.dcl.eth".into())]
        );
        sqlx::query("UPDATE worlds.world_scenes SET entity_id = 'bafyredeployed', created_at = created_at + interval '1 second' WHERE world_name = 'fun.dcl.eth'")
            .execute(&pool)
            .await
            .unwrap();
        run_once_with_storage(&pool, DeriveScope::Local, url, None, Some(&cfg))
            .await
            .unwrap();
        run_once_with_storage(&pool, DeriveScope::Local, url, None, Some(&cfg))
            .await
            .unwrap();
        assert_eq!(
            queued(&pool).await,
            vec![
                ("new".into(), "fun.dcl.eth".into()),
                ("updated".into(), "fun.dcl.eth".into())
            ]
        );
        let new: Value =
            sqlx::query_scalar("SELECT payload FROM explore.moderation_hooks WHERE kind = 'new'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(
            new["blocks"][0]["text"]["text"],
            ":tada: New world added: <https://decentraland.org/whats-on?world=FUN.DCL.ETH|FUN.DCL.ETH>"
        );
        db.drop().await;
    }
}
