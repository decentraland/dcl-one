//! The place catalogue derived from this node's own scene deployments (the
//! old `place-catalog-sync`, `PLACES_DERIVE_FROM_CONTENT`), a job over
//! `content.deployments`.
//!
//! - With [`DeriveScope::All`] (`PLACES_DERIVE_FROM_CONTENT`), every active scene
//!   becomes a place row, `raw.source = "content"`, keyed by the UUIDv5 of
//!   its base parcel so a scene keeps one id across redeployments.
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
//! every `PLACES_DERIVE_INTERVAL_SECS`, and sooner when an operator asks
//! ([`super::derive_control`]). A complete walk prunes missing scenes by
//! `fetched_at`, sparing skipped IDs, and missing local worlds by the set of
//! projected IDs. Operator rebuilds recompute both projections and rewrite
//! every scene. Unchanged local worlds retain their last write time. The
//! operator's keys in `raw` and the moderation overlay survive. On an ID
//! collision a mirrored place takes precedence over a derived one.
//!
//! Every derived row records the entity it was derived from in
//! `raw.entity_id`, which tells a pass a new place, a redeployment and an
//! unchanged one apart; with `PLACES_INGESTION_WEBHOOK` set, those changes,
//! the places a deployment overwrote and the ingestion errors are queued as
//! notices in the transaction that writes them
//! ([`super::ingestion_notices`]).

use std::collections::HashMap;
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use anyhow::{Context as _, Result};
use chrono::{DateTime, NaiveDateTime, Utc};
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool, Row};
use tokio::time::Instant;

use super::derive_control::{self, POLL_INTERVAL, RebuildIntent};
use super::ingestion_notices::{
    Change, Kind, Notices, PassNotices, Problem, Pruned, SceneError, commit_with_notices,
};
use super::query::{EXCLUDE_FROM_RANKING_SQL, raw_float8_sql};
use crate::jobs::{Jobs, PeriodicCfg};

pub const JOB_NAME: &str = "places-derive";
pub const PAGE: i64 = 1000;
/// deployments.id is a plain `integer` sequence, so the walk starts below every
/// row it can hold.
pub const BEFORE_FIRST_SCENE: i32 = i32::MIN;
pub const DEFAULT_INTERVAL: Duration = Duration::from_secs(300);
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
    /// The imported places on its parcels that it does not continue
    /// ([`continue_imported`]).
    replaces: Vec<String>,
}

fn scene_json(metadata: &Value) -> &Value {
    metadata.get("v").unwrap_or(metadata)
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

/// The longest title and description, in characters, a listing keeps.
/// [`UPSERT_LOCAL_WORLDS`] cuts at the same lengths.
pub(super) const MAX_TITLE_CHARS: usize = 512;
pub(super) const MAX_DESCRIPTION_CHARS: usize = 4096;

fn cut(text: String, max: usize) -> String {
    text.chars().take(max).collect()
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
    // The pointers are where the entity is deployed; the metadata is the
    // scene's own text. A stored row is not re-validated, so the declared base
    // counts only as one of the pointers, and an entity on none is no place.
    let base = non_empty(scene.get("base").and_then(Value::as_str))
        .filter(|base| pointers.contains(base))
        .or_else(|| pointers.first().cloned())?;
    let display = m.get("display");
    let title = non_empty(display.and_then(|d| d.get("title")).and_then(Value::as_str))
        .map(|title| cut(title, MAX_TITLE_CHARS));
    let description = non_empty(
        display
            .and_then(|d| d.get("description"))
            .and_then(Value::as_str),
    )
    .map(|description| cut(description, MAX_DESCRIPTION_CHARS));
    let contact = m.get("contact");
    let contact_name = non_empty(contact.and_then(|c| c.get("name")).and_then(Value::as_str));
    let contact_email = non_empty(contact.and_then(|c| c.get("email")).and_then(Value::as_str));
    let content_rating = non_empty(
        m.get("policy")
            .and_then(|p| p.get("contentRating"))
            .and_then(Value::as_str),
    );
    // The declared parcels keep their order when they are exactly the pointers.
    let mut positions = str_array(scene.get("parcels"));
    if positions.len() != pointers.len() || positions.iter().any(|p| !pointers.contains(p)) {
        positions = pointers.to_vec();
    }
    let tags = str_array(m.get("tags"));
    let image = thumbnail_hash.map(|h| {
        format!(
            "{}/contents/{}",
            content_public_url.trim_end_matches('/'),
            h
        )
    });
    // Two identities. `metadata_owner` and `metadata_creator` are what the scene names,
    // unauthenticated text; `deployer`, from the signed deployment, is the only one that
    // inherits curation or is recorded with a removal. `serve_identities` writes the
    // served `owner` and `creator_address` from them.
    let deployer = non_empty(Some(deployer_address)).map(|s| s.to_lowercase());
    let owner = non_empty(m.get("owner").and_then(Value::as_str));
    let creator = non_empty(m.get("creator").and_then(Value::as_str));
    let categories = creator_categories(&tags);
    let id = super::parcel_place_id(&base);
    let at = deployed_at.map(|d| DateTime::<Utc>::from_naive_utc_and_offset(d, Utc));
    let mut raw = json!({
        "id": id,
        "title": title,
        "description": description,
        "metadata_owner": owner,
        "metadata_creator": creator,
        "deployer": deployer,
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
    let mut place = DerivedPlace {
        id,
        base_position: base,
        title,
        description,
        creator_address: None,
        content_rating,
        deployed_at,
        raw,
        local,
        replaces: Vec::new(),
    };
    serve_identities(&mut place);
    Some(place)
}

/// [`derive`] on a row of [`SELECT_SCENES`], with the scene's metadata.
fn derive_row(
    row: &sqlx::postgres::PgRow,
    content_public_url: &str,
) -> (Option<DerivedPlace>, Value) {
    let deployer: String = row.try_get("deployer_address").unwrap_or_default();
    let pointers: Vec<String> = row.try_get("entity_pointers").unwrap_or_default();
    let meta: Value = row.try_get("meta").unwrap_or(Value::Null);
    let thumb: Option<String> = row.try_get("thumbnail_hash").unwrap_or(None);
    let place = derive(
        &deployer,
        &pointers,
        row.try_get("deployed_at").unwrap_or(None),
        &meta,
        thumb.as_deref(),
        content_public_url,
        row.try_get("local").unwrap_or(false),
    );
    (place, meta)
}

/// The longest owner or creator, in bytes, a scene may name. Both reach btree
/// indexes (`place_owner_idx`, `place_creator_idx`, `place_raw_creator_idx`,
/// `place_metadata_creator_idx`) whose entries cannot exceed about 2.7 KB, and
/// one row over it fails its whole page and with it the pass. An address is 42
/// bytes and a name far shorter than this; 256 leaves room for `LOWER` growing
/// a multibyte value.
const MAX_NAMED_IDENTITY: usize = 256;

/// The served `owner` and `creator_address` (column and document) of a derived
/// place: the one its scene names (`raw.metadata_owner`, `raw.metadata_creator`),
/// else the address that signed its deployment (`raw.deployer`). Every path
/// that sets what a scene names calls this, so a cached pass serves the same.
/// A name longer than [`MAX_NAMED_IDENTITY`] counts as none and is not kept.
fn serve_identities(place: &mut DerivedPlace) {
    for named in ["metadata_owner", "metadata_creator"] {
        if place.raw[named]
            .as_str()
            .is_some_and(|s| s.len() > MAX_NAMED_IDENTITY)
        {
            place.raw[named] = Value::Null;
        }
    }
    let served = |named: &str| {
        place.raw[named]
            .as_str()
            .or_else(|| place.raw["deployer"].as_str())
            .map(str::to_string)
    };
    let (owner, creator) = (served("metadata_owner"), served("metadata_creator"));
    place.raw["owner"] = json!(owner);
    place.raw["creator_address"] = json!(creator);
    place.creator_address = creator;
}

// Both the compact wake probe and the metadata walk must agree on
// eligibility, including local tombstones.
macro_rules! active_scenes {
    ($local:literal) => {
        concat!(
            " FROM content.deployments d
              LEFT JOIN content.local_entities le ON le.entity_id = d.entity_id
              WHERE d.entity_type = 'scene' AND d.deleter_deployment IS NULL
                AND le.tombstoned_at IS NULL
                AND (le.entity_id IS NOT NULL OR NOT ",
            $local,
            ")"
        )
    };
}

mod changes;

/// Keyset, never OFFSET: an undeployment sets deleter_deployment mid-scan and
/// shifts every later OFFSET window back a row, so a still-served scene goes
/// unvisited and the prune then deletes it on its stale fetched_at. `$3`
/// false walks every active scene, true only the local ones; a tombstoned
/// local scene (unpublished) is never derived.
macro_rules! scene_page {
    ($key:literal) => {
        concat!(
            r#"
    SELECT
        d.id,
        d.entity_id,
        d.deployer_address,
        d.entity_pointers,
        d.entity_timestamp AS deployed_at,
        (d.entity_metadata::jsonb) AS meta,
        (le.entity_id IS NOT NULL) AS local,
        (SELECT cf.content_hash FROM content.content_files cf
          WHERE cf.deployment = d.id
            AND cf.key = (d.entity_metadata::jsonb)->'v'->'display'->>'navmapThumbnail'
          LIMIT 1) AS thumbnail_hash,
        (SELECT cf.content_hash FROM content.content_files cf
          WHERE cf.deployment = d.id AND cf.key = 'scene.json'
          LIMIT 1) AS scene_json_hash"#,
            active_scenes!("$3"),
            " AND ",
            $key,
            r#"
    ORDER BY d.id
    LIMIT $1
"#
        )
    };
}

pub const SELECT_SCENES: &str = scene_page!("d.id > $2");
const CHANGED_SCENES: &str = scene_page!("d.id = ANY($2::integer[])");

/// The places on the parcels of a page of scenes published here, best match
/// first and one row a parcel: `$1` the base parcels, `$2` the footprints as
/// jsonb arrays, `$3` the deploy times. Each answers whether a pass wrote it,
/// and whether it is the scene's own, as Places decides it: the one on its base
/// parcel, else the one with its exact footprint. A replaced or undeployed
/// place has ended; one disabled for another reason goes on, disabled.
const STANDING: &str = "
    SELECT f.at - 1, p.id, p.base_position, p.raw->>'source' = 'content',
           p.base_position = f.base
               OR (p.raw->'positions' @> f.positions AND p.raw->'positions' <@ f.positions),
           p.disabled
    FROM unnest($1::text[], $2::jsonb[], $3::timestamp[]) WITH ORDINALITY AS f(base, positions, deployed_at, at)
    CROSS JOIN LATERAL jsonb_array_elements(f.positions) AS parcel(at)
    JOIN explore.place p ON p.raw->'positions' @> jsonb_build_array(parcel.at)
    WHERE p.world IS FALSE AND p.origin = 'local'
      AND (p.raw->>'source' = 'content'
           OR (p.raw->>'source' = 'places' AND COALESCE(p.deployed_at <= f.deployed_at, true)
               AND (p.disabled IS FALSE
                    OR COALESCE(p.raw->>'disabled_reason', '') NOT IN ('overwritten', 'undeployment'))))
    ORDER BY f.at, p.raw->>'source' = 'content' DESC, p.base_position = f.base DESC,
             p.disabled, p.deployed_at DESC NULLS LAST, p.id";

/// A row of [`STANDING`]: the scene's index, the place and its base parcel,
/// whether a pass wrote it, whether it is the scene's own, and whether it is
/// disabled.
type Standing = (i64, String, Option<String>, bool, Option<bool>, bool);

/// Gives a scene published here the id of the imported place it continues, so
/// its links, favorites and votes stay with it. A scene that already has a
/// place of its base parcel keeps that one. The imported places on its parcels
/// that it does not continue are the ones it replaces.
async fn continue_imported(
    conn: &mut PgConnection,
    page: &mut [(Option<DerivedPlace>, Value)],
) -> sqlx::Result<()> {
    let mut local: Vec<&mut DerivedPlace> = page
        .iter_mut()
        .filter_map(|(place, _)| place.as_mut())
        .filter(|place| place.local)
        .collect();
    if local.is_empty() {
        return Ok(());
    }
    let rows: Vec<Standing> = sqlx::query_as(STANDING)
        .bind(
            local
                .iter()
                .map(|p| p.base_position.clone())
                .collect::<Vec<_>>(),
        )
        .bind(
            local
                .iter()
                .map(|p| p.raw["positions"].clone())
                .collect::<Vec<_>>(),
        )
        .bind(local.iter().map(|p| p.deployed_at).collect::<Vec<_>>())
        .fetch_all(conn)
        .await?;
    let mut continued = std::collections::HashSet::new();
    for (at, id, base, derived, same, disabled) in rows {
        let Some(place) = usize::try_from(at).ok().and_then(|at| local.get_mut(at)) else {
            continue;
        };
        // A row under the parcel id of another base is another place.
        let other = derived
            && id != place.id
            && base.is_some_and(|base| super::parcel_place_id(&base) == id);
        if same == Some(true) && !other && continued.insert(at) {
            place.raw["id"] = json!(id);
            place.id = id;
        } else if !derived && !disabled && id != place.id {
            place.replaces.push(id);
        }
    }
    Ok(())
}

/// Ends the imported places `$1` once every scene of the pass has its place:
/// one that a scene continued is no longer an import's. `replaced_here` tells
/// the next import that Places does not know of it.
const RETIRE_REPLACED: &str = r#"
    UPDATE explore.place p
    SET disabled = true,
        raw = p.raw || jsonb_build_object(
            'disabled', true, 'disabled_reason', 'overwritten', 'replaced_here', true,
            'disabled_at', to_char(timezone('UTC', now()), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
    WHERE p.id = ANY($1::text[]) AND p.raw->>'source' = 'places' AND p.disabled IS FALSE
    RETURNING p.id, p.base_position, p.title, p.raw->'positions' AS positions
"#;

/// How long ago a scene may have replaced an import and still be news to who
/// is told of a removal.
const NEWS: chrono::TimeDelta = chrono::TimeDelta::days(1);

/// Keeps the removals that this transaction queued for the places `$1` from
/// telling anybody. Their cleanup runs as for any other.
const WITHOUT_NOTICE: &str = "
    UPDATE explore.place_removal_pending SET notify = false
    WHERE place_id = ANY($1::text[]) AND cleaned_at IS NULL
      AND xmin = pg_current_xact_id()::xid";

/// `news` are the ones of `replaced` whose people are told.
async fn retire(
    conn: &mut PgConnection,
    replaced: &[String],
    news: &[String],
) -> sqlx::Result<Vec<Pruned>> {
    if replaced.is_empty() {
        return Ok(Vec::new());
    }
    let ended: Vec<Pruned> = sqlx::query_as(RETIRE_REPLACED)
        .bind(replaced)
        .fetch_all(&mut *conn)
        .await?;
    let old: Vec<&str> = ended
        .iter()
        .map(|place| place.id.as_str())
        .filter(|id| !news.iter().any(|new| new == id))
        .collect();
    if !old.is_empty() {
        sqlx::query(WITHOUT_NOTICE).bind(old).execute(conn).await?;
    }
    Ok(ended)
}

/// Every raw key an operator writes outside this rebuild has to be named in the
/// preservation object: the pass rebuilds `raw` wholesale from the deployment,
/// so a key it does not carry forward is erased by the next pass. The
/// moderation overlay (`place_moderation`) decides `disabled`, `highlighted`
/// and `content_rating` of a new row; an existing row keeps its own, and its
/// `poi` and `featured` categories ([`super::poi`] keeps `poi`). A row the
/// places mirror wrote is left to the mirror, and one of the import is taken
/// over by the scene that continues it ([`continue_imported`]), marked
/// `continued` from then on. A place that had ended is listed again unless the
/// overlay disables it. Each written row answers whether it was inserted,
/// whether its scene is newly listed (an import's row, or one that had ended)
/// and the entity it held before (`prev`, read in the statement's snapshot).
const UPSERT: &str = r#"
    WITH prev AS (
        SELECT id, raw->>'entity_id' AS entity_id,
               raw->>'source' = 'places'
                   OR COALESCE(raw->>'disabled_reason', '') = 'undeployment' AS unlisted
        FROM explore.place WHERE id = ANY($1::text[])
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
        disabled = CASE WHEN explore.place.raw->>'disabled_reason' = 'undeployment'
                        THEN EXCLUDED.disabled ELSE explore.place.disabled END,
        raw = EXCLUDED.raw || jsonb_strip_nulls(jsonb_build_object(
            'ranking',              explore.place.raw->'ranking',
            'exclude_from_ranking', explore.place.raw->'exclude_from_ranking',
            'highlighted_image',    explore.place.raw->'highlighted_image',
            'like_score',           explore.place.raw->'like_score',
            'like_rate',            explore.place.raw->'like_rate',
            'created_at',           explore.place.raw->'created_at',
            'continued', CASE WHEN explore.place.raw->>'source' = 'places'
                              THEN 'true'::jsonb ELSE explore.place.raw->'continued' END
        ) || CASE WHEN explore.place.raw->>'disabled_reason' = 'undeployment' THEN '{}'::jsonb
             ELSE jsonb_build_object(
                'disabled_at',     explore.place.raw->'disabled_at',
                'disabled_reason', explore.place.raw->'disabled_reason') END),
        fetched_at = timezone('UTC', now()),
        origin     = EXCLUDED.origin
    WHERE explore.place.raw->>'source' = 'content'
       OR (explore.place.raw->>'source' = 'places' AND explore.place.origin = 'local'
           AND EXCLUDED.origin = 'local')
    RETURNING id, (xmax = 0) AS inserted,
              COALESCE((SELECT prev.unlisted FROM prev WHERE prev.id = explore.place.id), true) AS listed,
              (SELECT prev.entity_id FROM prev WHERE prev.id = explore.place.id) AS previous_entity_id
"#;

/// Overlap candidates for every fresh row of a page at once: `$1` the fresh ids, `$2`
/// each one's positions as a jsonb array.
pub(crate) fn overlapping_places_sql() -> &'static str {
    static SQL: LazyLock<String> = LazyLock::new(|| {
        let ranking = raw_float8_sql("ranking");
        format!(
            r#"
    SELECT f.id AS fresh_id, p.id, p.highlighted,
           -- A row no derive pass stamped with its deployer keeps the column.
           CASE WHEN p.raw ? 'deployer' THEN p.raw->>'deployer' ELSE p.creator_address END AS deployer,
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

/// Both walks and wakes can retire only content rows older than the pass.
/// A complete walk excludes skipped IDs across all pages. A wake restricts
/// it to places that have lost their last deployment.
macro_rules! prune {
    ($selection:literal) => {
        concat!(
            "SELECT id, base_position, title, raw->'positions' AS positions, raw ? 'continued' AS continued
             FROM explore.place p
             WHERE raw->>'source' = 'content' AND fetched_at < $1
               AND NOT (disabled AND raw ? 'continued') AND ",
            $selection,
            " FOR UPDATE"
        )
    };
}

const PRUNE: &str =
    prune!("NOT EXISTS (SELECT 1 FROM unnest($2::text[]) kept(id) WHERE kept.id = p.id)");
const PRUNE_DEPARTED: &str = prune!("p.id = ANY($2::text[])");

#[derive(sqlx::FromRow)]
struct Departed {
    #[sqlx(flatten)]
    place: Pruned,
    continued: bool,
}

/// Takes the places that `selection` ([`PRUNE`], [`PRUNE_DEPARTED`]) finds off
/// the catalogue. A row that continued an imported place is the only record of
/// that, so it stays, disabled, for the next scene there.
async fn prune(
    conn: &mut PgConnection,
    selection: &'static str,
    started: NaiveDateTime,
    ids: &[String],
) -> sqlx::Result<Vec<Pruned>> {
    let gone: Vec<Departed> = sqlx::query_as(selection)
        .bind(started)
        .bind(ids)
        .fetch_all(&mut *conn)
        .await?;
    let (ended, deleted): (Vec<_>, Vec<_>) = gone.into_iter().partition(|p| p.continued);
    for (rows, sql) in [
        (&deleted, "DELETE FROM explore.place WHERE id = ANY($1)"),
        (
            &ended,
            r#"UPDATE explore.place
               SET disabled = true,
                   raw = raw || jsonb_build_object(
                       'disabled', true, 'disabled_reason', 'undeployment',
                       'disabled_at', to_char(timezone('UTC', now()), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
               WHERE id = ANY($1)"#,
        ),
    ] {
        if !rows.is_empty() {
            let ids: Vec<&str> = rows.iter().map(|p| p.place.id.as_str()).collect();
            sqlx::query(sql).bind(ids).execute(&mut *conn).await?;
        }
    }
    Ok(ended.into_iter().chain(deleted).map(|p| p.place).collect())
}

/// The projection already needs the stored document for scene metadata.
/// Skip only exact matches on the deployment-owned keys. Overlay fields
/// are preserved by the upsert. An old document with extra fields gets
/// rewritten once to strip them. Bound the keep list even on imports.
const MAX_KEPT: usize = 65_536;

#[derive(sqlx::FromRow)]
struct StoredScene {
    id: String,
    raw: Value,
    categories: Vec<String>,
    deployed_at: Option<NaiveDateTime>,
    consistent: bool,
}

impl StoredScene {
    fn matches(&self, place: &DerivedPlace) -> bool {
        if !self.consistent
            || self.deployed_at != place.deployed_at
            || !same_scene(&self.raw, &place.raw)
        {
            return false;
        }
        // UPSERT keeps the entire previous list if the creator named no
        // categories. Otherwise, only editorial tags may follow that prefix.
        let Some(tags) = place.raw["categories"].as_array() else {
            return false;
        };
        if tags.is_empty() {
            return true;
        }
        let Some(editorial) = self.categories.get(tags.len()..) else {
            return false;
        };
        tags.iter()
            .zip(&self.categories)
            .all(|(tag, stored)| tag == stored)
            && editorial.len() <= 2
            && editorial
                .iter()
                .all(|tag| matches!(tag.as_str(), "poi" | "featured"))
            && (editorial.len() < 2 || editorial[0] != editorial[1])
    }
}

fn same_scene(previous: &Value, current: &Value) -> bool {
    const RETAINED: [&str; 9] = [
        "ranking",
        "exclude_from_ranking",
        "highlighted_image",
        "like_score",
        "like_rate",
        "created_at",
        "disabled_at",
        "disabled_reason",
        "continued",
    ];
    let (Some(old), Some(new)) = (previous.as_object(), current.as_object()) else {
        return false;
    };
    new.iter().all(|(key, value)| {
        old.get(key) == Some(value)
            || (key == "created_at" && old.get(key).is_some_and(|v| !v.is_null()))
    }) && old
        .keys()
        .all(|key| new.contains_key(key) || RETAINED.contains(&key.as_str()))
}

/// One `explore.place_world_local` row per unblocked world this node publishes
/// itself (no mirror source and a local scene, `worlds::core::store::deploy_scene`;
/// a blocked world is hidden as the worlds listing hides it), keyed
/// by the lowercase name as upstream keys its worlds: the world row's settings
/// with its newest local scene's base parcel, contact and deploy time. `$1` the
/// content public URL the thumbnail is served under. The moderation and ranking
/// overlays apply as in the places mirror. The projected ids include unchanged
/// worlds for pruning. Only writes return notice data, with the previous entity
/// read from the same statement snapshot.
const UPSERT_LOCAL_WORLDS: &str = r#"
    WITH projected AS (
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
        SELECT w.name AS id, t.description, w.owner, w.content_rating,
               COALESCE(w.categories, '{}') AS categories, s.created_at AS deployed_at,
               COALESCE(NULLIF(btrim(s.meta->'scene'->>'base'), ''), s.parcels[1], '0,0') AS base_position,
               t.title,
               CASE WHEN lower(btrim(s.meta->'worldConfiguration'->>'name')) = w.name
                    THEN btrim(s.meta->'worldConfiguration'->>'name') ELSE w.name END AS world_name,
               jsonb_build_object(
                   'title', t.title,
                   'description', t.description,
                   'image', CASE WHEN COALESCE(w.thumbnail_hash, thumb.hash) IS NOT NULL
                                 THEN rtrim($1, '/') || '/contents/' || COALESCE(w.thumbnail_hash, thumb.hash) END,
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
                   ws.entity, CASE WHEN w.thumbnail_hash IS NULL
                       THEN ws.entity->'metadata'->'display'->>'navmapThumbnail' END AS thumbnail_path
            FROM worlds.world_scenes ws
            WHERE ws.world_name = w.name AND ws.mirror_source IS NULL
            ORDER BY ws.created_at DESC, ws.entity_id
            LIMIT 1
        ) s
        CROSS JOIN LATERAL (
            SELECT left(COALESCE(w.title, NULLIF(btrim(s.meta->'display'->>'title'), '')), 512) AS title,
                   left(w.description, 4096) AS description
        ) t
        -- Read the thumbnail path from the selected metadata once per scene.
        LEFT JOIN LATERAL (
            SELECT file->>'hash' AS hash
            FROM jsonb_array_elements(s.entity->'content') file
            WHERE s.thumbnail_path IS NOT NULL
              AND file->>'file' = s.thumbnail_path
            LIMIT 1
        ) thumb ON true
        WHERE w.mirror_source IS NULL AND w.blocked_since IS NULL
          /* affected worlds */
    ) u
    LEFT JOIN explore.place_moderation m ON m.place_id = u.id
    LEFT JOIN explore.place_ranking r ON r.place_id = u.id
    ), written AS (
    INSERT INTO explore.place_world_local AS l
        (id, base_position, title, description, creator_address, content_rating,
         categories, deployed_at, disabled, highlighted, raw, fetched_at, world_name, world)
    SELECT * FROM projected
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
      AND (l.base_position, l.title, l.description, l.creator_address, l.content_rating,
           l.categories, l.deployed_at, l.disabled, l.highlighted, l.raw, l.world_name)
          IS DISTINCT FROM
          (EXCLUDED.base_position, EXCLUDED.title, EXCLUDED.description, EXCLUDED.creator_address,
           EXCLUDED.content_rating, EXCLUDED.categories, EXCLUDED.deployed_at, EXCLUDED.disabled,
           EXCLUDED.highlighted, EXCLUDED.raw, EXCLUDED.world_name)
    RETURNING l.id, (l.xmax = 0) AS inserted, l.raw->>'entity_id' AS entity_id,
              l.base_position, l.world_name, l.title, l.description, l.raw->>'image' AS image
    )
    SELECT p.id, w.inserted, old.raw->>'entity_id' AS previous_entity_id,
           w.entity_id, w.base_position, w.world_name, w.title, w.description, w.image
    FROM projected p
    LEFT JOIN written w ON w.id = p.id
    LEFT JOIN explore.place_world_local old ON old.id = w.id
"#;

/// Upserts the local worlds (`affected` only, or all), queues the notices of
/// the changed ones in the same transaction, and returns every projected id.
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

/// Keep the ids from the same snapshot as the projection, including unchanged rows.
/// The ids are non-null strings. A hashed subplan avoids scanning the array for
/// each row when a prepared plan underestimates the number of worlds.
const PRUNE_LOCAL_WORLDS: &str = "
    DELETE FROM explore.place_world_local WHERE raw->>'source' = 'worlds'
    AND id NOT IN (SELECT unnest($1::text[]))";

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
    // SKIP LOCKED applies only to the queue claim. Limit each lock wait in
    // this transaction, including table, projection and later row locks.
    // A timeout rolls back the marks so the next attempt can retry them.
    let mut tx = changes::begin(pool).await?;
    let worlds: Vec<String> = sqlx::query_scalar(
        "DELETE FROM explore.world_place_updates WHERE world_name IN (
             SELECT world_name FROM explore.world_place_updates
             ORDER BY queued_at, world_name LIMIT $1 FOR UPDATE SKIP LOCKED
         ) RETURNING world_name",
    )
    .bind(crate::casts::len_i64(WORLD_UPDATE_BATCH))
    .fetch_all(&mut *tx)
    .await?;
    let mut pass = notices.map(|cfg| PassNotices::new(cfg, Utc::now().naive_utc()));
    if !worlds.is_empty() {
        lock_world_projection(&mut tx).await?;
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
        if let Some(pass) = pass.as_mut() {
            pass.finish(&mut tx).await?;
        }
    }
    commit_with_notices(pool, tx, pass.as_mut()).await?;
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
    pub deployer: Option<String>,
    pub curation: Curation,
}

/// A fresh place inherits the curation of the one curated place its parcels
/// overlap when the same address deployed both (a redeploy under a new base
/// parcel keeps its highlight); two curated predecessors, or none, inherit
/// nothing. The address is the signed deployer (`raw.deployer`), never the
/// creator a scene names: any deployer can name any wallet.
pub fn inherited_curation(
    candidates: &[CurationCandidate],
    deployer: Option<&str>,
) -> Option<Curation> {
    let deployer = deployer.filter(|d| !d.is_empty())?;
    let mut curated = candidates.iter().filter(|c| {
        (c.curation.highlighted
            || c.curation.exclude_from_ranking
            || c.curation.ranking.unwrap_or(0.0) > 0.0)
            && c.deployer.as_deref() == Some(deployer)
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
    serve_identities(place);
    place.raw["sdk"] = json!(
        non_empty(scene.get("runtimeVersion").and_then(Value::as_str)).or_else(|| non_empty(
            scene_json(metadata)
                .get("runtimeVersion")
                .and_then(Value::as_str)
        ))
    );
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

// A busy writer defers POI sync while the catalogue pass still completes.
type Published = (PassSummary, Result<Option<super::poi::SyncSummary>>);
type FullPass = Result<Published>;

// Only a scene wake can defer publication. A full walk must complete before
// the job acknowledges a rebuild or advances its reconciliation deadline.
fn require_pass<T>(pass: Option<T>) -> Result<T> {
    pass.context("full catalogue walk deferred unexpectedly")
}

fn needs_poi_repair(previous: Option<&FullPass>) -> bool {
    !matches!(previous, Some(Ok((_, Ok(Some(_))))))
}

/// A successful unrestricted check covers the next day. A first failed
/// derive must leave time for a repair even on a short-lived owner.
fn update_repair_deadline(
    next: &tokio::sync::watch::Sender<tokio::time::Instant>,
    unrestricted: bool,
    failures: u32,
    result: &FullPass,
) -> bool {
    let needs_repair = needs_poi_repair(Some(result));
    if matches!(result, Ok((_, Ok(None)))) {
        // The active repair may have read the list before this pass committed.
        next.send_replace(tokio::time::Instant::now() + super::poi::BUSY_RETRY);
    } else if unrestricted && !needs_repair {
        next.send_replace(tokio::time::Instant::now() + super::poi::INTERVAL);
    } else if unrestricted && failures == 0 && result.is_err() {
        next.send_replace(tokio::time::Instant::now());
    }
    needs_repair
}

#[cfg(test)]
async fn run_full_pass(
    pool: &PgPool,
    scope: DeriveScope,
    content_public_url: &str,
    storage: Option<&crate::storage::Storage>,
    notices: Option<&Notices>,
    full_repair: bool,
    poi_writer: &tokio::sync::Mutex<()>,
) -> FullPass {
    reconcile(
        pool,
        scope,
        content_public_url,
        storage,
        notices,
        Repair::full(full_repair),
        poi_writer,
    )
    .await
    .and_then(require_pass)
}

struct Repair<'a> {
    poi: bool,
    rewrite: bool,
    index: Option<&'a mut Option<changes::Index>>,
    delta: Option<changes::Changes>,
    fence: Option<&'a crate::jobs::Fence>,
}

impl Repair<'_> {
    fn full(poi: bool) -> Self {
        Self {
            poi,
            rewrite: true,
            index: None,
            delta: None,
            fence: None,
        }
    }
}

/// Publish a full walk or a scene change, then apply POI categories.
/// The catalogue result stands if the POI writer is busy or fails.
async fn reconcile(
    pool: &PgPool,
    scope: DeriveScope,
    content_public_url: &str,
    storage: Option<&crate::storage::Storage>,
    notices: Option<&Notices>,
    repair: Repair<'_>,
    poi_writer: &tokio::sync::Mutex<()>,
) -> Result<Option<Published>> {
    let mut tagged = (!repair.poi).then(Vec::new);
    let Some(pass) = derive_catalogue(
        pool,
        scope,
        content_public_url,
        storage,
        notices,
        &mut tagged,
        repair,
    )
    .await?
    else {
        return Ok(None);
    };
    let Ok(_writer) = poi_writer.try_lock() else {
        return Ok(Some((pass, Ok(None))));
    };
    Ok(Some((
        pass,
        super::poi::sync_after_derive(pool, tagged.as_deref())
            .await
            .map(Some),
    )))
}

async fn run_once_with_storage(
    pool: &PgPool,
    scope: DeriveScope,
    content_public_url: &str,
    storage: Option<&crate::storage::Storage>,
    notices: Option<&Notices>,
) -> Result<PassSummary> {
    derive_catalogue(
        pool,
        scope,
        content_public_url,
        storage,
        notices,
        &mut None,
        Repair::full(true),
    )
    .await
    .and_then(require_pass)
}

/// A deferred wake returns `Ok(None)` with no catalogue or notice writes.
async fn derive_catalogue(
    pool: &PgPool,
    scope: DeriveScope,
    content_public_url: &str,
    storage: Option<&crate::storage::Storage>,
    notices: Option<&Notices>,
    tagged: &mut Option<Vec<String>>,
    mut repair: Repair<'_>,
) -> Result<Option<PassSummary>> {
    let mut kept = Vec::new();
    let mut scanned = changes::Index::default();
    let started: NaiveDateTime = sqlx::query_scalar("SELECT timezone('UTC', clock_timestamp())")
        .fetch_one(pool)
        .await?;
    let mut pass = notices.map(|cfg| PassNotices::new(cfg, started));
    let mut last_id = BEFORE_FIRST_SCENE;
    let mut derived = 0usize;
    // The imports that the pass ends. The ones on the parcels of a scene that
    // could not be read wait for the pass that lists that scene.
    let mut replaced = Vec::new();
    let mut news = Vec::new();
    loop {
        // Bound lock waits on both wake reads, releasing the transaction
        // before storage I/O. Full walks keep their ordinary pooled reads.
        let mut read = if repair.delta.is_some() {
            Some(changes::begin(pool).await?)
        } else {
            None
        };
        let query = match &repair.delta {
            Some(delta) => sqlx::query(CHANGED_SCENES).bind(PAGE).bind(&delta.added),
            None => sqlx::query(SELECT_SCENES).bind(PAGE).bind(last_id),
        }
        .bind(scope == DeriveScope::Local);
        let rows = match &mut read {
            Some(tx) => query.fetch_all(&mut **tx).await?,
            None => query.fetch_all(pool).await?,
        };
        let fetched = crate::casts::len_i64(rows.len());
        let mut places: Vec<_> = rows
            .iter()
            .map(|row| derive_row(row, content_public_url))
            .collect();
        match &mut read {
            Some(tx) => continue_imported(tx, &mut places).await?,
            None => continue_imported(&mut *pool.acquire().await?, &mut places).await?,
        }
        let mut candidates = Vec::with_capacity(rows.len());
        for (row, (place, meta)) in rows.iter().zip(places) {
            last_id = row.try_get("id")?;
            let pointers: Vec<String> = row.try_get("entity_pointers").unwrap_or_default();
            let deployed_at: Option<NaiveDateTime> = row.try_get("deployed_at").unwrap_or(None);
            if let Some(place) = place {
                if let Some(delta) = &mut repair.delta {
                    delta.next.record(last_id, Some(&place.id));
                } else if repair.index.is_some() {
                    scanned.record(last_id, Some(&place.id));
                }
                candidates.push((
                    last_id,
                    place,
                    row.try_get::<String, _>("entity_id")?,
                    row.try_get::<Option<String>, _>("scene_json_hash")?,
                    meta,
                    deployed_at,
                ));
            } else {
                // A *new* rejection on a wake still defers to the full
                // walk before we can prune a predecessor.
                if repair.delta.is_none() && repair.index.is_some() {
                    scanned.record(last_id, None);
                }
                let Some(pass) = pass.as_mut() else { continue };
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
        // One primary-key lookup per bounded page. Immutable scene blobs are re-read only
        // when their deployment or hash changes; a failed read is retried next pass.
        let ids: Vec<&str> = candidates
            .iter()
            .map(|(_, place, ..)| place.id.as_str())
            .collect();
        // UPSERT retains non-null curation keys, but a missing or null
        // value can be filled by a durable overlay. Inherited curation
        // can leave those holes on an otherwise unchanged deployment.
        let previous = sqlx::query_as::<_, StoredScene>(
            "SELECT p.id, p.raw, p.categories, p.deployed_at,
                (p.base_position IS NOT DISTINCT FROM p.raw->>'base_position'
                 AND p.title IS NOT DISTINCT FROM p.raw->>'title'
                 AND p.description IS NOT DISTINCT FROM p.raw->>'description'
                 AND p.creator_address IS NOT DISTINCT FROM p.raw->>'creator_address'
                 AND p.origin = CASE WHEN p.raw->>'local'='true' THEN 'local' ELSE 'upstream' END
                 AND (r.place_id IS NULL OR NOT EXISTS (
                    SELECT 1 FROM jsonb_each(r.overlay) AS entry
                    WHERE p.raw->>entry.key IS NULL AND p.raw->entry.key IS DISTINCT FROM entry.value
                 ))
                 AND (m.disabled IS NOT TRUE OR (
                    p.raw ? 'disabled_at' AND (m.disabled_at IS NULL OR p.raw->>'disabled_at' IS NOT NULL)
                    AND p.raw ? 'disabled_reason' AND (m.reason IS NULL OR p.raw->>'disabled_reason' IS NOT NULL)
                 ))) AS consistent
             FROM explore.place p
             LEFT JOIN explore.place_ranking r ON r.place_id = p.id
             LEFT JOIN explore.place_moderation m ON m.place_id = p.id
             WHERE p.id = ANY($1) AND p.raw->>'source' = 'content'",
        )
        .bind(&ids);
        let previous = match read {
            Some(mut tx) => {
                let rows = previous.fetch_all(&mut *tx).await?;
                tx.commit().await?;
                rows
            }
            None => previous.fetch_all(pool).await?,
        };
        let mut cached = HashMap::with_capacity(previous.len());
        for stored in previous {
            if stored.categories.iter().any(|category| category == "poi") {
                record_poi_candidate(tagged, &stored.id);
            }
            cached.insert(stored.id.clone(), stored);
        }
        let mut page = Vec::with_capacity(candidates.len());
        let mut failed = Vec::new();
        for (deployment, mut place, entity, hash, meta, deployed_at) in candidates {
            place.raw["entity_id"] = json!(entity);
            replaced.extend_from_slice(&place.replaces);
            if place.deployed_at > Some(started - NEWS) {
                news.extend_from_slice(&place.replaces);
            }
            if let (Some(storage), Some(hash)) = (storage, hash) {
                let previous = cached
                    .get(&place.id)
                    .map(|stored| &stored.raw)
                    .filter(|raw| {
                        raw["scene_metadata_entity"].as_str() == Some(entity.as_str())
                            && raw["scene_metadata_hash"].as_str() == Some(hash.as_str())
                    });
                if let Some(previous) = previous {
                    for key in ["sdk", "metadata_creator"] {
                        place.raw[key] = previous[key].clone();
                    }
                    serve_identities(&mut place);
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
                            failed.push(place.id.clone());
                            place.replaces.push(place.id);
                            scanned.unread(deployment, place.replaces);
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
        if let Some(delta) = repair.delta.take() {
            // One bounded transaction for the entire change. Never run the
            // whole-catalogue prune or acknowledge a rebuild on a wake.
            let Some(remove) = delta.removals().filter(|_| failed.is_empty()) else {
                tracing::debug!(
                    failed_reads = failed.len(),
                    "scene changes need a complete reconciliation"
                );
                return Ok(None);
            };
            let mut tx = changes::begin(pool).await?;
            write_page(&mut tx, page, pass.as_mut()).await?;
            let mut deleted = prune(&mut tx, PRUNE_DEPARTED, started, &remove).await?;
            delta.next.spare_unread(&mut replaced);
            deleted.extend(retire(&mut tx, &replaced, &news).await?);
            let pruned = deleted.len();
            if let Some(pass) = pass.as_mut() {
                pass.pruned(&mut tx, deleted).await?;
                pass.finish(&mut tx).await?;
            }
            if !delta.current(&mut tx).await? {
                tx.rollback().await?;
                tracing::debug!("active scenes changed during refresh, waiting for reconciliation");
                return Ok(None);
            }
            crate::jobs::check_fence(repair.fence, &mut tx).await?;
            commit_with_notices(pool, tx, pass.as_mut()).await?;
            if let Some(index) = repair.index {
                *index = Some(delta.next);
            }
            return Ok(Some(PassSummary {
                derived,
                pruned: pruned as u64,
            }));
        }
        if !repair.rewrite && kept.len() < MAX_KEPT {
            // Last duplicate in a page wins. Never skip its write if an
            // earlier occurrence of the same ID could change the winner.
            let mut once = std::collections::HashSet::new();
            let unique = page.iter().all(|place| once.insert(&place.id));
            if unique {
                page.retain(|place| {
                    if kept.len() < MAX_KEPT
                        && cached
                            .get(&place.id)
                            .is_some_and(|previous| previous.matches(place))
                    {
                        kept.push(place.id.clone());
                        false
                    } else {
                        true
                    }
                });
            }
        }
        if !page.is_empty() || !failed.is_empty() {
            let mut tx = pool.begin().await?;
            if !failed.is_empty() {
                sqlx::query(
                    "UPDATE explore.place SET fetched_at = timezone('UTC', clock_timestamp())
                    WHERE id = ANY($1) AND raw->>'source' = 'content'",
                )
                .bind(&failed)
                .execute(&mut *tx)
                .await?;
            }
            write_page(&mut tx, page, pass.as_mut()).await?;
            crate::jobs::check_fence(repair.fence, &mut tx).await?;
            commit_with_notices(pool, tx, pass.as_mut()).await?;
        }
        if fetched < PAGE {
            break;
        }
    }
    scanned.spare_unread(&mut replaced);
    let mut tx = pool.begin().await?;
    let mut ended = retire(&mut tx, &replaced, &news).await?;
    ended.extend(prune(&mut tx, PRUNE, started, &kept).await?);
    let mut pruned = u64::try_from(ended.len()).unwrap_or(u64::MAX);
    if let Some(pass) = pass.as_mut() {
        pass.pruned(&mut tx, ended).await?;
    }
    crate::jobs::check_fence(repair.fence, &mut tx).await?;
    commit_with_notices(pool, tx, pass.as_mut()).await?;
    let mut tx = pool.begin().await?;
    lock_world_projection(&mut tx).await?;
    let projected = upsert_local_worlds(&mut tx, content_public_url, None, pass.as_mut()).await?;
    derived += projected.len();
    sqlx::query(DISPLACE_MIRRORED_WORLDS)
        .bind(None::<Vec<String>>)
        .execute(&mut *tx)
        .await?;
    pruned += sqlx::query(PRUNE_LOCAL_WORLDS)
        .bind(&projected)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    if let Some(pass) = pass.as_mut() {
        pass.finish(&mut tx).await?;
    }
    crate::jobs::check_fence(repair.fence, &mut tx).await?;
    commit_with_notices(pool, tx, pass.as_mut()).await?;
    if let Some(index) = repair.index {
        *index = scanned.valid().then_some(scanned);
    }
    Ok(Some(PassSummary { derived, pruned }))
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

#[cfg(test)]
pub(super) async fn upsert_page(
    pool: &PgPool,
    page: Vec<DerivedPlace>,
    mut pass: Option<&mut PassNotices<'_>>,
) -> Result<()> {
    if page.is_empty() {
        return Ok(());
    }
    let mut tx = pool.begin().await?;
    write_page(&mut tx, page, pass.as_deref_mut()).await?;
    commit_with_notices(pool, tx, pass).await?;
    Ok(())
}

/// A multi-row upsert, one overlap query for the fresh rows and a batched
/// curation update. The last occurrence of a duplicate ID wins.
async fn write_page(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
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
    let written: HashMap<String, (bool, bool, Option<String>)> = sqlx::query(UPSERT)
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
        .fetch_all(&mut **tx)
        .await?
        .into_iter()
        .map(|r| {
            (
                r.try_get::<String, _>("id").unwrap_or_default(),
                (
                    r.try_get::<bool, _>("inserted").unwrap_or(false),
                    r.try_get::<bool, _>("listed").unwrap_or(false),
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
                let (_, listed, previous) = written.get(&p.id)?;
                let entity_id = p.raw["entity_id"].as_str()?;
                Some(Change {
                    kind: Kind::of(*listed, previous.as_deref(), entity_id)?,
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
        pass.changes(tx, changes).await?;
    }
    let inserted: HashMap<&str, bool> = written
        .iter()
        .map(|(id, (inserted, ..))| (id.as_str(), *inserted))
        .collect();
    let fresh: Vec<(&DerivedPlace, Vec<String>)> = rows
        .iter()
        .filter(|p| inserted.get(p.id.as_str()).copied().unwrap_or(false))
        .map(|p| (*p, positions_of(p)))
        .filter(|(_, positions)| !positions.is_empty())
        .collect();
    if fresh.is_empty() {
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
        .fetch_all(&mut **tx)
        .await?;
    for r in found {
        let fresh_id: String = r.try_get("fresh_id").unwrap_or_default();
        let id: String = r.try_get("id").unwrap_or_default();
        candidates.entry(fresh_id).or_default().push((
            id,
            CurationCandidate {
                deployer: r.try_get("deployer").unwrap_or(None),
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
        if let Some(curation) = inherited_curation(&mine, p.raw["deployer"].as_str()) {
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
            .execute(&mut **tx)
            .await?;
    }
    Ok(())
}

/// Poll the daily deadline independently of catalogue I/O in the same job.
/// An update sent while a repair runs replaces the delay that repair returns.
async fn repair_schedule<F, Fut>(
    mut updates: tokio::sync::watch::Receiver<tokio::time::Instant>,
    cancel: &tokio_util::sync::CancellationToken,
    mut repair: F,
) where
    F: FnMut() -> Fut,
    Fut: Future<Output = Duration>,
{
    let mut deadline = *updates.borrow_and_update();
    loop {
        tokio::select! {
            biased;
            _ = cancel.cancelled() => return,
            changed = updates.changed() => {
                if changed.is_err() { return; }
                deadline = *updates.borrow_and_update();
            }
            _ = tokio::time::sleep_until(deadline) => {
                tracing::debug!(late_ms = %deadline.elapsed().as_millis(), "daily POI repair due");
                let Some(wait) = cancel.run_until_cancelled(repair()).await else { return; };
                deadline = tokio::time::Instant::now() + wait;
            }
        }
    }
}

struct PollSchedule {
    next_update: Instant,
    next_request: Instant,
    update_delay: Duration,
    // None while the control row is unreadable. A successful standalone
    // read starts the cooldown, even after a long outage.
    combine_after: Option<Instant>,
}

#[derive(Default)]
struct PollResult {
    refreshed: Option<sqlx::Result<usize>>,
    request: Option<sqlx::Result<RebuildIntent>>,
}

impl PollSchedule {
    fn new() -> Self {
        let now = Instant::now();
        Self {
            next_update: now + POLL_INTERVAL,
            next_request: now + POLL_INTERVAL,
            update_delay: POLL_INTERVAL,
            combine_after: Some(now),
        }
    }

    fn can_combine(&self, at: Instant) -> bool {
        self.update_delay == POLL_INTERVAL && self.combine_after.is_some_and(|until| until <= at)
    }

    fn refreshed(&mut self, worlds: usize, finished: Instant) {
        self.update_delay = POLL_INTERVAL;
        self.next_update = if worlds == WORLD_UPDATE_BATCH {
            finished
        } else if self.next_request > finished && self.can_combine(self.next_request) {
            // Keep the request deadline set by the read, even when refreshing
            // the batch took time. Only bring a world check forward.
            (finished + POLL_INTERVAL).min(self.next_request)
        } else {
            finished + POLL_INTERVAL
        };
    }

    async fn poll(&mut self, pool: &PgPool, url: &str, notices: Option<&Notices>) -> PollResult {
        let now = Instant::now();
        let mut result = PollResult::default();
        if self.next_update <= now && self.next_request <= now && self.can_combine(now) {
            match derive_control::read_with_queue(pool).await {
                Ok(poll) => {
                    let checked = Instant::now();
                    self.next_request = checked + POLL_INTERVAL;
                    result.request = Some(Ok(poll.intent));
                    if !poll.queued {
                        self.refreshed(0, checked);
                        return result;
                    }
                }
                // The queue cannot cause a missing singleton. The refresh
                // still runs, but another control read would be redundant.
                Err(error @ sqlx::Error::RowNotFound) => result.request = Some(Err(error)),
                Err(error) => {
                    // Either table may be unavailable. Check each separately
                    // and let those paths report their own failures.
                    self.combine_after = Some(Instant::now() + WORLD_UPDATE_MAX_RETRY);
                    tracing::debug!(%error, "polling world updates and place rebuild requests separately");
                }
            }
        }

        if self.next_update <= now {
            let refreshed = refresh_queued_worlds(pool, url, notices).await;
            let finished = Instant::now();
            match refreshed {
                Ok(worlds) => self.refreshed(worlds, finished),
                Err(_) => {
                    self.update_delay = (self.update_delay * 2).min(WORLD_UPDATE_MAX_RETRY);
                    self.next_update = finished + self.update_delay;
                }
            }
            result.refreshed = Some(refreshed);
        }
        if self.next_request <= now {
            let request = match result.request {
                Some(missing) => missing,
                None => derive_control::read(pool).await,
            };
            let checked = Instant::now();
            self.next_request = checked + POLL_INTERVAL;
            if request.is_ok() {
                self.combine_after
                    .get_or_insert(checked + WORLD_UPDATE_MAX_RETRY);
            } else {
                self.combine_after = None;
            }
            result.request = Some(request);
        }
        result
    }
}

// A committed scene update stands even when the separate POI pass fails.
fn poi_progress(
    ctx: &crate::jobs::JobContext,
    result: Result<Option<super::poi::SyncSummary>>,
) -> String {
    match result {
        Ok(Some(poi)) => format!(
            ", poi category {} added, {} removed",
            poi.added, poi.removed
        ),
        Ok(None) => ", poi sync deferred until the writer is available".to_owned(),
        Err(error) => {
            tracing::warn!(%error, "poi category sync after the place derive failed");
            ctx.error(format!("poi category sync: {error}"));
            ", poi sync failed".to_owned()
        }
    }
}

// A normal deferral leaves the POI schedule alone. Keep a pending repair
// even when a subsequent wake succeeds. A database error can leave the
// commit outcome uncertain, so retain the conservative repair on failure.
fn finish_wake(
    wakes: &mut changes::Wakes,
    next: &tokio::sync::watch::Sender<Instant>,
    full_poi_repair: &mut bool,
    change: Result<Option<Published>>,
) -> Result<Option<Published>> {
    let Some(change) = change.transpose() else {
        wakes.index = None;
        return Ok(None);
    };
    *full_poi_repair |= update_repair_deadline(next, false, 0, &change);
    change.map(Some)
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
    jobs.register_nested_lease(JOB_NAME, super::poi::JOB_NAME);
    let leases = jobs.leases().cloned();
    let scenes = jobs.lazy_signal(crate::shared::notifications::wake::SCENE);
    jobs.spawn_leased(JOB_NAME, move |ctx| {
        let scenes = scenes.clone();
        let leases = leases.clone();
        let (pool, url, storage, notices) = (
            pool.clone(),
            content_public_url.clone(),
            storage.clone(),
            notices.clone(),
        );
        let full_pass = full_pass.clone();
        async move {
            let poi_writer = tokio::sync::Mutex::new(());
            let (next_repair, updates) = tokio::sync::watch::channel(tokio::time::Instant::now() + super::poi::INTERVAL);
            let repairs = repair_schedule(updates, &ctx.cancel, || async {
                match super::poi::daily_repair(&pool, leases.as_ref(), &poi_writer).await {
                    Ok(Some(out)) => {
                        tracing::info!(added = out.added, removed = out.removed, "daily poi repair completed");
                        super::poi::INTERVAL
                    }
                    Ok(None) => super::poi::BUSY_RETRY,
                    Err(error) => {
                        tracing::warn!(%error, "daily poi repair failed");
                        super::poi::ERROR_RETRY
                    }
                }
            });
            let derive = async {
                let next_full = tokio::time::sleep(full_pass.first_delay(JOB_NAME));
                tokio::pin!(next_full);
                let mut polls = PollSchedule::new();
                let mut requests = derive_control::Requests::new(full_pass.interval);
                let mut failures: u32 = 0;
                let mut wakes = changes::Wakes::default();
                let mut first_walk = true;
                let mut full_poi_repair = needs_poi_repair(None);
                loop {
                    tokio::select! {
                        biased;
                        _ = ctx.cancel.cancelled() => return Ok(()),
                        _ = &mut next_full => {
                            let requested = requests.begin(&pool).await;
                            wakes.index = None;
                            let repair = Repair {
                                poi: full_poi_repair,
                                rewrite: requested.is_some() || first_walk,
                                index: Some(&mut wakes.index),
                                delta: None,
                                fence: ctx.fence(),
                            };
                            let result = reconcile(&pool, scope, &url, storage.as_deref(), notices.as_ref(), repair, &poi_writer).await.and_then(require_pass);
                            full_poi_repair = update_repair_deadline(&next_repair, full_poi_repair, failures, &result);
                            let wait = match result {
                                Ok((out, poi)) => {
                                    failures = 0;
                                    requests.finish(&pool, &ctx, requested).await;
                                    first_walk = false;
                                    let poi = poi_progress(&ctx, poi);
                                    ctx.progress(format!("{} places derived, {} pruned{poi}", out.derived, out.pruned));
                                    full_pass.interval
                                }
                                Err(error) => {
                                    failures = failures.saturating_add(1);
                                    requests.failed();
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
                        previous = wakes.wait(&scenes) => {
                            // A hint never moves the scheduled walk or completes a rebuild.
                            let probe = previous.changes(&pool, scope).await;
                            let result: Result<_> = async {
                                let Some(delta) = probe? else { return Ok(None) };
                                let repair = Repair {
                                    poi: false,
                                    rewrite: false,
                                    index: Some(&mut wakes.index),
                                    delta: Some(delta),
                                    fence: ctx.fence(),
                                };
                                let change = reconcile(&pool, scope, &url, storage.as_deref(), notices.as_ref(), repair, &poi_writer).await;
                                finish_wake(&mut wakes, &next_repair, &mut full_poi_repair, change)
                            }.await;
                            wakes.probed(result.is_ok());
                            match result {
                                Ok(Some((out, poi))) => {
                                    let poi = poi_progress(&ctx, poi);
                                    ctx.progress(format!("{} changed scenes derived, {} pruned{poi}", out.derived, out.pruned));
                                }
                                Ok(None) => {}
                                Err(error) => {
                                    tracing::warn!(%error, "scene update deferred to reconciliation");
                                    ctx.error(format!("scene update deferred to reconciliation: {error}"));
                                }
                            }
                        }
                        _ = tokio::time::sleep_until(polls.next_update.min(polls.next_request)) => {
                            let result = polls.poll(&pool, &url, notices.as_ref()).await;
                            match result.refreshed {
                                Some(Ok(worlds)) if worlds > 0 => {
                                    ctx.progress(format!("{worlds} world listings refreshed"));
                                }
                                Some(Err(error)) => {
                                    tracing::warn!(%error, retry_in_secs = polls.update_delay.as_secs(), "queued world place refresh failed");
                                    ctx.error(error.to_string());
                                }
                                _ => {}
                            }
                            // A due world batch runs before a request can bring
                            // the full pass forward, including on a shared read.
                            if let Some(request) = result.request
                                && let Some(at) = requests.due(request, &ctx)
                                && at < next_full.deadline()
                            {
                                next_full.as_mut().reset(at);
                            }
                        }
                    }
                }
            };
            let (outcome, ()) = tokio::join!(derive, repairs);
            outcome
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    // Exercise each deadline without pausing the database driver's clock.
    impl PollSchedule {
        fn updates_due(&mut self) {
            self.next_update = Instant::now();
        }

        fn request_in(&mut self, delay: Duration) {
            self.next_request = Instant::now() + delay;
        }

        fn finish_cooldown(&mut self) {
            assert!(
                self.combine_after
                    .is_some_and(|until| until > Instant::now())
            );
            self.combine_after = Some(Instant::now());
        }
    }

    async fn poll_both(schedule: &mut PollSchedule, pool: &PgPool) -> PollResult {
        schedule.updates_due();
        schedule.request_in(Duration::ZERO);
        schedule.poll(pool, "/content", None).await
    }

    #[test]
    fn empty_and_partial_refreshes_align_without_delaying_a_request() {
        for worlds in [0, 1] {
            let mut schedule = PollSchedule::new();
            let request_at = schedule.next_request;
            schedule.refreshed(worlds, request_at - POLL_INTERVAL / 2);
            assert_eq!(schedule.next_update, request_at);
            assert_eq!(schedule.next_request, request_at);

            // A request that fell due during the refresh stays due. It must
            // not trigger another immediate refresh of a drained queue.
            for finished in [request_at, request_at + POLL_INTERVAL] {
                schedule.refreshed(worlds, finished);
                assert_eq!(schedule.next_update, finished + POLL_INTERVAL);
                assert_eq!(schedule.next_request, request_at);
            }
        }
    }

    #[tokio::test]
    async fn quiet_poll_skips_delete_and_a_later_commit_drains_in_pages() {
        let Some(db) = crate::db::scratch::OwnedDatabase::new(
            "derive_poll",
            crate::db::scratch::Schema::Full,
            3,
        )
        .await
        else {
            return;
        };
        let pool = &db.pool;
        let asked = derive_control::request(&mut pool.acquire().await.unwrap())
            .await
            .unwrap();
        let mut schedule = PollSchedule::new();
        assert_eq!(schedule.next_update, schedule.next_request);

        // This session's uncommitted mark is invisible. SHARE lets the worker
        // read but would block even a DELETE that returned no rows.
        let mut edit = pool.begin().await.unwrap();
        mark_world_dirty(&mut edit, "late.dcl.eth").await.unwrap();
        sqlx::query("LOCK TABLE explore.world_place_updates IN SHARE MODE")
            .execute(&mut *edit)
            .await
            .unwrap();
        let quiet = tokio::time::timeout(Duration::from_secs(5), poll_both(&mut schedule, pool))
            .await
            .expect("an empty queue needs no DELETE");
        assert!(quiet.refreshed.is_none());
        assert_eq!(quiet.request.unwrap().unwrap(), asked);
        assert_eq!(schedule.next_update, schedule.next_request);
        edit.commit().await.unwrap();

        // A visible mark held by another edit is still work. The regular
        // transaction skips its lock and leaves it for a later poll.
        let mut edit = pool.begin().await.unwrap();
        mark_world_dirty(&mut edit, "late.dcl.eth").await.unwrap();
        let locked = poll_both(&mut schedule, pool).await;
        assert_eq!(locked.refreshed.unwrap().unwrap(), 0);
        edit.rollback().await.unwrap();

        sqlx::query(
            "INSERT INTO explore.world_place_updates (world_name)
             SELECT i || '.dcl.eth' FROM generate_series(1, 99) i",
        )
        .execute(pool)
        .await
        .unwrap();
        let first = poll_both(&mut schedule, pool).await;
        assert_eq!(first.refreshed.unwrap().unwrap(), 64);
        assert_eq!(first.request.unwrap().unwrap(), asked);
        assert!(schedule.next_update <= Instant::now());
        let second = schedule.poll(pool, "/content", None).await;
        assert_eq!(second.refreshed.unwrap().unwrap(), 36);
        assert!(schedule.next_update > Instant::now());
        assert_eq!(derive_control::queued_worlds(pool).await.unwrap(), 0);
        assert_eq!(derive_control::read(pool).await.unwrap(), asked);
        db.drop().await;
    }

    #[tokio::test]
    async fn queue_and_projection_lock_waits_leave_requests_visible_and_marks_retryable() {
        let Some(db) = crate::db::scratch::OwnedDatabase::new(
            "derive_poll_locks",
            crate::db::scratch::Schema::Full,
            3,
        )
        .await
        else {
            return;
        };
        let pool = &db.pool;
        let asked = derive_control::request(&mut pool.acquire().await.unwrap())
            .await
            .unwrap();
        for projection in [false, true] {
            mark_world_dirty(&mut pool.acquire().await.unwrap(), "queued.dcl.eth")
                .await
                .unwrap();
            let mut held = pool.begin().await.unwrap();
            if projection {
                lock_world_projection(&mut held).await.unwrap();
            } else {
                sqlx::query("LOCK TABLE explore.world_place_updates IN ACCESS EXCLUSIVE MODE")
                    .execute(&mut *held)
                    .await
                    .unwrap();
            }
            let mut schedule = PollSchedule::new();
            let result =
                tokio::time::timeout(Duration::from_secs(8), poll_both(&mut schedule, pool))
                    .await
                    .expect("the pending request is visible before the lock is released");
            let error = result.refreshed.unwrap().unwrap_err();
            assert_eq!(
                error.as_database_error().unwrap().code().as_deref(),
                Some("55P03")
            );
            assert_eq!(result.request.unwrap().unwrap(), asked);
            assert_eq!(schedule.update_delay, 2 * POLL_INTERVAL);
            held.rollback().await.unwrap();
            // The error can arrive before the refresh's transaction lets go of the mark.
            sqlx::query("SELECT 1 FROM explore.world_place_updates FOR UPDATE")
                .execute(pool)
                .await
                .unwrap();
            assert_eq!(derive_control::queued_worlds(pool).await.unwrap(), 1);
            let retry = poll_both(&mut schedule, pool).await;
            assert_eq!(retry.refreshed.unwrap().unwrap(), 1);
            assert_eq!(retry.request.unwrap().unwrap(), asked);
            assert_eq!(derive_control::queued_worlds(pool).await.unwrap(), 0);
        }
        db.drop().await;
    }

    #[tokio::test]
    async fn blocked_control_read_falls_back_to_a_world_refresh_and_stays_separate() {
        let Some(db) = crate::db::scratch::OwnedDatabase::new(
            "derive_poll_lock",
            crate::db::scratch::Schema::Full,
            3,
        )
        .await
        else {
            return;
        };
        let pool = &db.pool;
        mark_world_dirty(&mut pool.acquire().await.unwrap(), "queued.dcl.eth")
            .await
            .unwrap();
        let mut held = pool.begin().await.unwrap();
        sqlx::query("LOCK TABLE explore.place_derive_control IN ACCESS EXCLUSIVE MODE")
            .execute(&mut *held)
            .await
            .unwrap();
        let mut schedule = PollSchedule::new();
        let fallback = tokio::time::timeout(Duration::from_secs(8), poll_both(&mut schedule, pool))
            .await
            .expect("both control reads are bounded");
        assert_eq!(fallback.refreshed.unwrap().unwrap(), 1);
        assert!(fallback.request.unwrap().is_err());
        assert!(!schedule.can_combine(Instant::now() + 2 * WORLD_UPDATE_MAX_RETRY));
        held.commit().await.unwrap();

        let separate = poll_both(&mut schedule, pool).await;
        assert_eq!(separate.refreshed.unwrap().unwrap(), 0);
        assert!(separate.request.unwrap().is_ok());
        let request_at = schedule.next_request;
        schedule.refreshed(0, request_at - POLL_INTERVAL / 2);
        assert!(schedule.next_update > request_at);
        schedule.finish_cooldown();
        assert!(poll_both(&mut schedule, pool).await.refreshed.is_none());
        db.drop().await;
    }

    #[tokio::test]
    async fn a_missing_control_row_allows_a_backlog_to_drain_and_keeps_polls_separate() {
        let Some(db) = crate::db::scratch::OwnedDatabase::new(
            "derive_poll_missing",
            crate::db::scratch::Schema::Full,
            3,
        )
        .await
        else {
            return;
        };
        let pool = &db.pool;
        sqlx::query("DELETE FROM explore.place_derive_control")
            .execute(pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO explore.world_place_updates (world_name)
             SELECT i || '.dcl.eth' FROM generate_series(1, 100) i",
        )
        .execute(pool)
        .await
        .unwrap();

        let mut schedule = PollSchedule::new();
        let first = poll_both(&mut schedule, pool).await;
        assert!(matches!(first.request, Some(Err(sqlx::Error::RowNotFound))));
        assert_eq!(first.refreshed.unwrap().unwrap(), 64);
        assert!(schedule.next_update <= Instant::now());
        let second = schedule.poll(pool, "/content", None).await;
        assert_eq!(second.refreshed.unwrap().unwrap(), 36);
        assert_eq!(derive_control::queued_worlds(pool).await.unwrap(), 0);

        let offline = poll_both(&mut schedule, pool).await;
        assert!(matches!(
            offline.request,
            Some(Err(sqlx::Error::RowNotFound))
        ));
        assert_eq!(offline.refreshed.unwrap().unwrap(), 0);
        assert!(!schedule.can_combine(Instant::now() + 2 * WORLD_UPDATE_MAX_RETRY));

        sqlx::query("INSERT INTO explore.place_derive_control DEFAULT VALUES")
            .execute(pool)
            .await
            .unwrap();
        let recovered = poll_both(&mut schedule, pool).await;
        assert!(recovered.request.unwrap().is_ok());
        assert_eq!(recovered.refreshed.unwrap().unwrap(), 0);
        assert!(schedule.can_combine(Instant::now() + WORLD_UPDATE_MAX_RETRY));
        db.drop().await;
    }

    #[tokio::test]
    async fn queue_failures_back_off_independently_and_recover_without_delaying_a_check() {
        let Some(db) = crate::db::scratch::OwnedDatabase::new(
            "derive_poll_retry",
            crate::db::scratch::Schema::Full,
            3,
        )
        .await
        else {
            return;
        };
        let pool = &db.pool;
        let asked = derive_control::request(&mut pool.acquire().await.unwrap())
            .await
            .unwrap();
        sqlx::query("ALTER TABLE explore.world_place_updates RENAME TO updates_away")
            .execute(pool)
            .await
            .unwrap();
        let mut schedule = PollSchedule::new();
        let fallback = poll_both(&mut schedule, pool).await;
        assert!(fallback.refreshed.unwrap().is_err());
        assert_eq!(fallback.request.unwrap().unwrap(), asked);
        assert_eq!(schedule.update_delay, Duration::from_secs(4));
        let retry = schedule.next_update;
        schedule.request_in(Duration::ZERO);
        let request_only = schedule.poll(pool, "/content", None).await;
        assert!(request_only.refreshed.is_none());
        assert_eq!(request_only.request.unwrap().unwrap(), asked);
        assert_eq!(schedule.next_update, retry);

        schedule.request_in(Duration::from_secs(60));
        for secs in [8, 16, 30, 30] {
            schedule.updates_due();
            let update_only = schedule.poll(pool, "/content", None).await;
            assert!(update_only.refreshed.unwrap().is_err());
            assert!(update_only.request.is_none());
            assert_eq!(schedule.update_delay, Duration::from_secs(secs));
        }
        sqlx::query("ALTER TABLE explore.updates_away RENAME TO world_place_updates")
            .execute(pool)
            .await
            .unwrap();
        schedule.updates_due();
        let request_at = schedule.next_request;
        let recovered = schedule.poll(pool, "/content", None).await;
        assert_eq!(recovered.refreshed.unwrap().unwrap(), 0);
        assert!(recovered.request.is_none());
        assert_eq!(schedule.update_delay, POLL_INTERVAL);
        assert!(schedule.next_update <= request_at);
        assert_eq!(schedule.next_request, request_at);
        db.drop().await;
    }

    #[tokio::test(start_paused = true)]
    async fn a_deferred_derive_during_repair_overrides_the_successful_repair_deadline() {
        use super::super::poi;
        use tokio::time::{Instant, advance};

        let cancel = tokio_util::sync::CancellationToken::new();
        let start = Instant::now();
        let (next, updates) = tokio::sync::watch::channel(start + Duration::from_secs(2));
        let started = tokio::sync::Notify::new();
        let finish = tokio::sync::Notify::new();
        let repair = repair_schedule(updates, &cancel, || async {
            started.notify_one();
            finish.notified().await;
            poi::INTERVAL
        });
        let catalogue = async {
            started.notified().await;
            assert_eq!(start.elapsed(), Duration::from_secs(2));
            // The running repair may have read the list before derivation
            // committed. Its success must not postpone the requested retry.
            let deferred = Ok((PassSummary::default(), Ok(None)));
            let retry = Instant::now() + poi::BUSY_RETRY;
            assert!(update_repair_deadline(&next, false, 0, &deferred));
            advance(Duration::from_secs(5)).await;
            finish.notify_one();
            started.notified().await;
            assert_eq!(Instant::now(), retry);
            cancel.cancel();
        };
        tokio::time::timeout(2 * poi::BUSY_RETRY, async {
            tokio::join!(catalogue, repair)
        })
        .await
        .expect("the repair ignored the earlier deadline from derivation");
    }

    #[tokio::test(start_paused = true)]
    async fn daily_repair_deadline_follows_unrestricted_passes_only() {
        use super::super::poi;
        use tokio::time::{Instant, advance};
        let (next, _) = tokio::sync::watch::channel(Instant::now() + poi::INTERVAL);
        let failed = Err(anyhow::anyhow!("derive"));
        let success = Ok((
            PassSummary::default(),
            Ok(Some(poi::SyncSummary::default())),
        ));
        advance(Duration::from_secs(30)).await;
        assert!(update_repair_deadline(&next, true, 0, &failed));
        assert_eq!(*next.borrow(), Instant::now());
        next.send_replace(Instant::now() + poi::BUSY_RETRY);
        let retry = *next.borrow();
        advance(Duration::from_secs(10)).await;
        assert!(update_repair_deadline(&next, true, 1, &failed));
        assert_eq!(*next.borrow(), retry);
        assert!(!update_repair_deadline(&next, true, 2, &success));
        let tomorrow = Instant::now() + poi::INTERVAL;
        assert_eq!(*next.borrow(), tomorrow);
        advance(poi::ERROR_RETRY).await;
        assert!(!update_repair_deadline(&next, false, 0, &success));
        assert_eq!(*next.borrow(), tomorrow);
    }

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
            Ok(Some(super::super::poi::SyncSummary::default()))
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

    /// The pointers of a deployment whose metadata this is.
    fn parcels_of(metadata: &Value) -> Vec<String> {
        str_array(metadata["v"]["scene"].get("parcels"))
    }

    #[test]
    fn derives_from_v_wrapped_scene() {
        let p = derive(
            "0xABC",
            &parcels_of(&wrapped()),
            None,
            &wrapped(),
            Some("hash123"),
            "/content",
            false,
        )
        .expect("derives");
        assert_eq!(p.base_position, "135,2");
        assert_eq!(p.title.as_deref(), Some("My Scene"));
        // The scene names neither a creator nor an owner: the signer is served.
        assert_eq!(p.creator_address.as_deref(), Some("0xabc"));
        assert_eq!(p.raw["creator_address"], "0xabc");
        assert_eq!(p.raw["owner"], "0xabc");
        assert_eq!(p.raw["deployer"], "0xabc");
        assert_eq!(p.content_rating.as_deref(), Some("E"));
        assert_eq!(p.raw["image"], "/content/contents/hash123");
        assert_eq!(p.raw["positions"], json!(["135,2", "135,3"]));
        assert_eq!(p.raw["source"], "content");
        assert_eq!(p.raw["world"], false);
        assert!(p.raw.get("local").is_none());
        let local = derive(
            "0xABC",
            &parcels_of(&wrapped()),
            None,
            &wrapped(),
            None,
            "/content",
            true,
        )
        .unwrap();
        assert_eq!(local.raw["local"], true);
    }

    #[test]
    fn scene_metadata_names_the_served_identity_and_the_signed_deployer_stays_apart() {
        let mut metadata = wrapped();
        metadata["v"]["owner"] = json!("0xLAND");
        metadata["v"]["runtimeVersion"] = json!("6");
        metadata["v"]["tags"] =
            json!(["poi", "game", "game", "art", "social", "music", "featured"]);
        let mut place = derive(
            "0xDEPLOYER",
            &parcels_of(&metadata),
            None,
            &metadata,
            None,
            "/content",
            true,
        )
        .unwrap();
        // The entity metadata names no creator: the signed deployer is served,
        // and `metadata_creator` still says the scene named none.
        assert_eq!(place.creator_address.as_deref(), Some("0xdeployer"));
        assert_eq!(place.raw["creator_address"], "0xdeployer");
        assert_eq!(place.raw["metadata_creator"], Value::Null);
        apply_scene_file(
            &mut place,
            &json!({ "creator": "0xAUTHOR", "runtimeVersion": "7.1" }),
            &metadata,
        );
        // Served: the owner and the creator the scene names, as written, before the deployer.
        assert_eq!(place.creator_address.as_deref(), Some("0xAUTHOR"));
        assert_eq!(place.raw["creator_address"], "0xAUTHOR");
        assert_eq!(place.raw["owner"], "0xLAND");
        // Authority: the signed deployer, in a key no scene metadata writes.
        assert_eq!(place.raw["deployer"], "0xdeployer");
        assert_eq!(place.raw["metadata_owner"], "0xLAND");
        assert_eq!(place.raw["metadata_creator"], "0xAUTHOR");
        assert_eq!(place.raw["sdk"], "7.1");
        assert_eq!(place.raw["categories"], json!(["game", "art", "social"]));
        // Neither the scene.json nor the entity metadata names a creator: the
        // signed deployer is served again, and the owner the scene names stays.
        apply_scene_file(&mut place, &json!({}), &metadata);
        assert_eq!(place.creator_address.as_deref(), Some("0xdeployer"));
        assert_eq!(place.raw["creator_address"], "0xdeployer");
        assert_eq!(place.raw["owner"], "0xLAND");
        assert_eq!(place.raw["sdk"], "6");
        assert_eq!(place.raw["metadata_creator"], Value::Null);
        // A scene.json without a creator falls back to the entity metadata's.
        metadata["v"]["creator"] = json!("0xMETA");
        apply_scene_file(&mut place, &json!({ "creator": "" }), &metadata);
        assert_eq!(place.raw["metadata_creator"], "0xMETA");
        assert_eq!(place.creator_address.as_deref(), Some("0xMETA"));
        assert_eq!(place.raw["creator_address"], "0xMETA");
        // The scene.json's creator wins over the entity metadata's.
        apply_scene_file(&mut place, &json!({ "creator": "0xAUTHOR" }), &metadata);
        assert_eq!(place.creator_address.as_deref(), Some("0xAUTHOR"));
        // Without a stored scene.json the entity metadata's creator is served.
        let unread = derive(
            "0xDEPLOYER",
            &parcels_of(&metadata),
            None,
            &metadata,
            None,
            "/content",
            true,
        )
        .unwrap();
        assert_eq!(unread.creator_address.as_deref(), Some("0xMETA"));
        assert_eq!(unread.raw["creator_address"], "0xMETA");
        for place in [&place, &unread] {
            assert_eq!(place.raw["owner"], "0xLAND");
            assert_eq!(place.raw["deployer"], "0xdeployer");
        }
    }

    #[test]
    fn a_scene_that_names_no_owner_serves_the_signed_deployer() {
        let mut blank = wrapped();
        blank["v"]["owner"] = json!("  ");
        blank["v"]["creator"] = json!("");
        for metadata in [wrapped(), blank] {
            let place = derive(
                "0xDEPLOYER",
                &parcels_of(&metadata),
                None,
                &metadata,
                None,
                "/content",
                false,
            )
            .unwrap();
            assert_eq!(place.raw["owner"], "0xdeployer");
            assert_eq!(place.raw["creator_address"], "0xdeployer");
            assert_eq!(place.creator_address.as_deref(), Some("0xdeployer"));
            // What the scene names is kept apart: it names none.
            assert_eq!(place.raw["metadata_owner"], Value::Null);
            assert_eq!(place.raw["metadata_creator"], Value::Null);
            assert_eq!(place.raw["deployer"], "0xdeployer");
            // A deployment without a deployer has nobody to serve.
            let unsigned = derive(
                " ",
                &parcels_of(&metadata),
                None,
                &metadata,
                None,
                "/content",
                false,
            )
            .unwrap();
            assert_eq!(unsigned.raw["owner"], Value::Null);
            assert_eq!(unsigned.raw["creator_address"], Value::Null);
            assert_eq!(unsigned.creator_address, None);
        }
    }

    #[test]
    fn an_overlong_named_owner_or_creator_counts_as_none() {
        let longest = "a".repeat(MAX_NAMED_IDENTITY);
        let over = "b".repeat(MAX_NAMED_IDENTITY + 1);
        let mut metadata = wrapped();
        metadata["v"]["owner"] = json!(over);
        metadata["v"]["creator"] = json!(longest);
        let mut place = derive(
            "0xDEPLOYER",
            &parcels_of(&metadata),
            None,
            &metadata,
            None,
            "/content",
            false,
        )
        .unwrap();
        // Served: the signed deployer instead of the overlong owner, which is not kept.
        assert_eq!(place.raw["owner"], "0xdeployer");
        assert_eq!(place.raw["metadata_owner"], Value::Null);
        assert_eq!(place.creator_address.as_deref(), Some(longest.as_str()));
        assert_eq!(place.raw["metadata_creator"], longest.as_str());
        // A scene.json's overlong creator, and one read back from a cached row.
        apply_scene_file(&mut place, &json!({ "creator": over }), &metadata);
        assert_eq!(place.creator_address.as_deref(), Some("0xdeployer"));
        assert_eq!(place.raw["creator_address"], "0xdeployer");
        assert_eq!(place.raw["metadata_creator"], Value::Null);
        place.raw["metadata_creator"] = json!(over);
        serve_identities(&mut place);
        assert_eq!(place.creator_address.as_deref(), Some("0xdeployer"));
        assert_eq!(place.raw["metadata_creator"], Value::Null);
    }

    #[tokio::test]
    async fn a_scene_naming_an_overlong_owner_and_creator_does_not_halt_the_pass() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let deployment = scene(&pool, "bafyoverlong", "11,11", &["11,11"], None).await;
        scene(&pool, "bafyneighbour", "12,12", &["12,12"], None).await;
        // Random hex does not compress below the btree entry limit.
        let overlong: String = (0..250)
            .map(|_| uuid::Uuid::new_v4().simple().to_string())
            .collect();
        sqlx::query(
            "UPDATE content.deployments SET entity_metadata = jsonb_set(jsonb_set( \
             entity_metadata::jsonb, '{v,owner}', to_jsonb($2::text)), '{v,creator}', to_jsonb($2::text))::json \
             WHERE id = $1",
        )
        .bind(deployment)
        .bind(&overlong)
        .execute(&pool)
        .await
        .unwrap();
        let summary = run_once_with_storage(&pool, DeriveScope::All, "/content", None, None)
            .await
            .unwrap();
        assert_eq!(summary.derived, 2);
        let rows: Vec<(String, Option<String>, Value)> = sqlx::query_as(
            "SELECT base_position, creator_address, raw FROM explore.place \
             WHERE base_position IN ('11,11', '12,12') ORDER BY base_position",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(rows.len(), 2);
        for (base, creator, raw) in rows {
            assert_eq!(creator.as_deref(), Some("0xabc"), "{base}");
            assert_eq!(raw["owner"], "0xabc", "{base}");
            assert_eq!(raw["metadata_owner"], Value::Null, "{base}");
            assert_eq!(raw["metadata_creator"], Value::Null, "{base}");
        }
    }

    #[tokio::test]
    async fn long_titles_and_descriptions_are_cut_alike_in_the_column_and_the_document() {
        let Some(db) = crate::db::scratch::OwnedDatabase::new(
            "listing_text",
            crate::db::scratch::Schema::Full,
            2,
        )
        .await
        else {
            return;
        };
        let pool = &db.pool;
        let title = "é".repeat(MAX_TITLE_CHARS + 1);
        let description = "é".repeat(MAX_DESCRIPTION_CHARS + 1);
        let deployment = scene(pool, "long", "1,1", &["1,1"], None).await;
        scene(pool, "short", "2,2", &["2,2"], None).await;
        world(pool, "long.dcl.eth", None, "unrestricted").await;
        world(pool, "short.dcl.eth", None, "unrestricted").await;
        sqlx::query(
            "UPDATE content.deployments SET entity_metadata = jsonb_set(entity_metadata::jsonb,
                 '{v,display}', jsonb_build_object('title', $2::text, 'description', $3::text))::json
             WHERE id = $1",
        )
        .bind(deployment)
        .bind(&title)
        .bind(&description)
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "WITH w AS (UPDATE worlds.worlds SET title = NULL, description = $2
                        WHERE name = 'long.dcl.eth')
             UPDATE worlds.world_scenes SET entity = jsonb_set(entity, '{metadata,display}',
                 jsonb_build_object('title', $1::text))
             WHERE world_name = 'long.dcl.eth'",
        )
        .bind(&title)
        .bind(&description)
        .execute(pool)
        .await
        .unwrap();
        let mut index = None;
        assert_eq!(walk(pool, &mut index, None, true).await.unwrap().derived, 4);
        let rows = || {
            sqlx::query_as::<_, (String, String, String, Value)>(
                "SELECT xmin::text, title, description, raw FROM explore.place WHERE base_position = '1,1'
                 UNION ALL
                 SELECT xmin::text, title, description, raw FROM explore.place_world_local
                 WHERE id = 'long.dcl.eth'",
            )
            .fetch_all(pool)
        };
        let first = rows().await.unwrap();
        assert_eq!(first.len(), 2);
        for (_, title, description, raw) in &first {
            assert_eq!(title.chars().count(), MAX_TITLE_CHARS);
            assert_eq!(description.chars().count(), MAX_DESCRIPTION_CHARS);
            assert_eq!(raw["title"], title.as_str());
            assert_eq!(raw["description"], description.as_str());
        }

        // The cut text is what the next passes compare: they write nothing.
        walk(pool, &mut index, None, false).await.unwrap();
        let mut edit = pool.begin().await.unwrap();
        mark_world_dirty(&mut edit, "long.dcl.eth").await.unwrap();
        mark_world_dirty(&mut edit, "short.dcl.eth").await.unwrap();
        edit.commit().await.unwrap();
        assert_eq!(
            refresh_queued_worlds(pool, "/content", None).await.unwrap(),
            2
        );
        assert_eq!(rows().await.unwrap(), first);
        db.drop().await;
    }

    #[tokio::test]
    async fn creator_filters_match_the_creator_a_scene_names_else_its_signed_deployer() {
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
        let mut derived = derive(
            deployer,
            &parcels_of(&meta),
            None,
            &meta,
            None,
            "/content",
            false,
        )
        .unwrap();
        apply_scene_file(&mut derived, &json!({ "creator": author }), &meta);
        let derived_id = derived.id.clone();
        // A second scene names no creator: its own deployer is served.
        let lone_deployer = "0x00000000000000000000000000000000000D0002";
        meta["v"]["scene"]["base"] = json!("-149,79");
        meta["v"]["scene"]["parcels"] = json!(["-149,79"]);
        let mut unnamed = derive(
            lone_deployer,
            &parcels_of(&meta),
            None,
            &meta,
            None,
            "/content",
            false,
        )
        .unwrap();
        apply_scene_file(&mut unnamed, &json!({}), &meta);
        let unnamed_id = unnamed.id.clone();
        upsert_page(&pool, vec![derived, unnamed], None)
            .await
            .unwrap();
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
            // A derived row serves the creator its scene.json names, as written.
            for creator in [author.to_string(), author.to_lowercase()] {
                assert_eq!(
                    listed(path, creator.clone()).await,
                    vec![(derived_id.clone(), author.to_string())],
                    "{path} {creator}"
                );
            }
            // The deployer of a scene that names a creator is not its creator.
            for creator in [
                deployer.to_string(),
                deployer.to_uppercase().replace("0X", "0x"),
            ] {
                assert!(
                    listed(path, creator.clone()).await.is_empty(),
                    "{path} {creator}"
                );
            }
            // The deployer of a scene that names none is, lowercased.
            for creator in [lone_deployer.to_string(), lone_deployer.to_lowercase()] {
                assert_eq!(
                    listed(path, creator.clone()).await,
                    vec![(unnamed_id.clone(), lone_deployer.to_lowercase())],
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
        // as `creator_address`: a derived row under the creator its scene.json
        // names, else under its deployer; a mirrored row under its column, not
        // its document's creator.
        let served = "/api/places?only_served_creator=true";
        assert_eq!(
            listed(served, author.to_lowercase()).await,
            vec![(derived_id.clone(), author.to_string())]
        );
        assert_eq!(
            listed(served, owner.to_string()).await,
            vec![(mirrored_id.clone(), owner.to_string())]
        );
        assert_eq!(
            listed(served, lone_deployer.to_string()).await,
            vec![(unnamed_id, lone_deployer.to_lowercase())]
        );
        for creator in [deployer, legacy_creator, stranger] {
            assert!(
                listed(served, creator.to_string()).await.is_empty(),
                "{creator}"
            );
        }
        // Any other value of the flag leaves the filter as it is.
        assert_eq!(
            listed(
                "/api/places?only_served_creator=1",
                legacy_creator.to_string()
            )
            .await,
            vec![(mirrored_id, owner.to_string())]
        );
    }

    /// Parcels of a column no other test uses: `parcel(i)` is the i-th of it.
    fn own_parcels() -> impl Fn(u32) -> String {
        let token = uuid::Uuid::new_v4().simple().to_string();
        let x = u32::from_str_radix(&token[..4], 16).unwrap();
        let y = u32::from_str_radix(&token[4..8], 16).unwrap();
        move |i| format!("{x},{}", y + i)
    }

    /// A derived place whose scene.json was read: `owner` and `creator` are
    /// what the scene names.
    fn derived_place(
        deployer: &str,
        owner: Option<&str>,
        creator: Option<&str>,
        base: &str,
        parcels: &[String],
    ) -> DerivedPlace {
        let mut meta = wrapped();
        meta["v"]["scene"]["base"] = json!(base);
        meta["v"]["scene"]["parcels"] = json!(parcels);
        meta["v"]["owner"] = json!(owner);
        let mut place = derive(
            deployer,
            &parcels_of(&meta),
            None,
            &meta,
            None,
            "/content",
            false,
        )
        .unwrap();
        apply_scene_file(&mut place, &json!({ "creator": creator }), &meta);
        place
    }

    async fn get(pool: &PgPool, uri: &str) -> Value {
        use axum::body::{Body, to_bytes};
        use tower::ServiceExt;
        let state = Arc::new(crate::ExploreState::new(
            pool.clone(),
            crate::Settings::for_tests(),
            None,
        ));
        let response = crate::router(state)
            .oneshot(axum::http::Request::get(uri).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), axum::http::StatusCode::OK, "{uri}");
        serde_json::from_slice(&to_bytes(response.into_body(), 1024 * 1024).await.unwrap()).unwrap()
    }

    #[tokio::test]
    async fn a_derived_place_serves_the_owner_its_scene_names_else_its_signed_deployer() {
        let Some(pool) = crate::db::scratch::pool(2).await else {
            return;
        };
        let parcel = own_parcels();
        // Mixed case, as a scene may write them.
        let wallet = |prefix: &str| format!("0x{prefix}{:0>38}", uuid::Uuid::new_v4().simple());
        let (deployer, owner, creator) = (wallet("DD"), wallet("AA"), wallet("CC"));
        let place =
            |owner, creator, i| derived_place(&deployer, owner, creator, &parcel(i), &[parcel(i)]);
        let named = place(Some(owner.as_str()), Some(creator.as_str()), 0);
        // Without `metadata.owner` the served owner is the signed deployer,
        // whatever creator the scene names.
        let unowned = place(None, Some(creator.as_str()), 1);
        let anonymous = place(None, None, 2);
        let ids = [named.id.clone(), unowned.id.clone(), anonymous.id.clone()];
        upsert_page(&pool, vec![named, unowned, anonymous], None)
            .await
            .unwrap();
        let mut served = Vec::new();
        for id in &ids {
            let body = get(&pool, &format!("/api/places/{id}")).await;
            served.push((
                body["data"]["owner"].clone(),
                body["data"]["creator_address"].clone(),
            ));
        }
        assert_eq!(
            served,
            vec![
                (json!(owner.to_lowercase()), json!(creator)),
                (json!(deployer.to_lowercase()), json!(creator)),
                (
                    json!(deployer.to_lowercase()),
                    json!(deployer.to_lowercase())
                ),
            ]
        );
        // The `owner` filter reads the same value: a named owner hides the deployer.
        for (wallet, rows) in [(&owner, 1), (&creator, 0), (&deployer, 2)] {
            let body = get(&pool, &format!("/api/places?owner={wallet}")).await;
            assert_eq!(
                body["data"].as_array().map(Vec::len),
                Some(rows),
                "{wallet}"
            );
        }
    }

    #[tokio::test]
    async fn curation_follows_the_signed_deployer_whatever_creator_a_scene_names() {
        let Some(pool) = crate::db::scratch::pool(2).await else {
            return;
        };
        let parcel = own_parcels();
        let studio = "0x00000000000000000000000000000000000d0101";
        let squatter = "0x00000000000000000000000000000000000d0102";
        let author = "0x00000000000000000000000000000000000c0101";
        let other = "0x00000000000000000000000000000000000c0102";
        let place = |deployer, creator, base: u32, parcels: &[u32]| {
            let parcels: Vec<String> = parcels.iter().map(|i| parcel(*i)).collect();
            derived_place(deployer, None, Some(creator), &parcel(base), &parcels)
        };
        let curation = |id: String| {
            let pool = pool.clone();
            async move {
                sqlx::query_as::<_, (bool, Option<String>)>(
                    "SELECT highlighted, raw->>'ranking' FROM explore.place WHERE id = $1",
                )
                .bind(id)
                .fetch_one(&pool)
                .await
                .unwrap()
            }
        };
        let predecessor = place(studio, author, 0, &[0, 1, 2]);
        let predecessor_id = predecessor.id.clone();
        upsert_page(&pool, vec![predecessor], None).await.unwrap();
        sqlx::query("UPDATE explore.place SET highlighted = true, raw = raw || '{\"ranking\": 1900}' WHERE id = $1")
            .bind(predecessor_id).execute(&pool).await.unwrap();
        // Another deployer over one of its parcels, naming the same creator: nothing.
        let claimed = place(squatter, author, 1, &[1]);
        let claimed_id = claimed.id.clone();
        upsert_page(&pool, vec![claimed], None).await.unwrap();
        assert_eq!(curation(claimed_id).await, (false, None));
        // The same deployer under a new base, naming another creator: its curation.
        let moved = place(studio, other, 2, &[2]);
        let moved_id = moved.id.clone();
        upsert_page(&pool, vec![moved], None).await.unwrap();
        assert_eq!(curation(moved_id).await, (true, Some("1900".into())));
        // A predecessor no derive pass stamped with a deployer (a mirrored
        // row) is matched on its column.
        let mirrored_id = uuid::Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO explore.place (id, base_position, title, creator_address, highlighted, raw) \
             VALUES ($1, $2, 'Mirrored', $3, true, $4)",
        )
        .bind(&mirrored_id)
        .bind(parcel(10))
        .bind(studio)
        .bind(json!({ "owner": studio, "positions": [parcel(10), parcel(11)], "ranking": 7 }))
        .execute(&pool)
        .await
        .unwrap();
        let heir = place(studio, other, 11, &[11]);
        let heir_id = heir.id.clone();
        upsert_page(&pool, vec![heir], None).await.unwrap();
        assert_eq!(curation(heir_id).await, (true, Some("7".into())));
    }

    #[tokio::test]
    async fn a_removal_records_the_signed_deployer_of_a_derived_place_and_the_owner_of_any_other() {
        let Some(pool) = crate::db::scratch::pool(2).await else {
            return;
        };
        let parcel = own_parcels();
        let deployer = "0x00000000000000000000000000000000000d0201";
        let claimed_owner = "0x00000000000000000000000000000000000a0201";
        let claimed_creator = "0x00000000000000000000000000000000000c0201";
        let mirrored_owner = "0x00000000000000000000000000000000000b0201";
        let derived = derived_place(
            deployer,
            Some(claimed_owner),
            Some(claimed_creator),
            &parcel(0),
            &[parcel(0)],
        );
        // A deployment without a deployer records none: the owner its scene
        // names is never taken in its place.
        let unsigned = derived_place(
            "",
            Some(claimed_owner),
            Some(claimed_creator),
            &parcel(1),
            &[parcel(1)],
        );
        assert_eq!(unsigned.raw["deployer"], Value::Null);
        let (derived_id, unsigned_id) = (derived.id.clone(), unsigned.id.clone());
        upsert_page(&pool, vec![derived, unsigned], None)
            .await
            .unwrap();
        // A mirrored row, and a derived row written before `raw.deployer`
        // existed (its `raw.owner` is its deployer): both keep `raw.owner`.
        let mirrored_id = uuid::Uuid::new_v4().to_string();
        let older_id = uuid::Uuid::new_v4().to_string();
        for (id, i, raw) in [
            (
                &mirrored_id,
                2,
                json!({ "owner": mirrored_owner, "creator_address": claimed_creator }),
            ),
            (
                &older_id,
                3,
                json!({ "source": "content", "owner": deployer, "creator_address": deployer,
                        "metadata_owner": claimed_owner }),
            ),
        ] {
            sqlx::query(
                "INSERT INTO explore.place (id, base_position, title, creator_address, raw) \
                 VALUES ($1, $2, 'Place', $3, $4)",
            )
            .bind(id)
            .bind(parcel(i))
            .bind(raw["owner"].as_str())
            .bind(raw)
            .execute(&pool)
            .await
            .unwrap();
        }
        let ids = vec![
            derived_id.clone(),
            unsigned_id.clone(),
            mirrored_id.clone(),
            older_id.clone(),
        ];
        sqlx::query("UPDATE explore.place SET disabled = true WHERE id = ANY($1)")
            .bind(&ids)
            .execute(&pool)
            .await
            .unwrap();
        let mut recorded: Vec<(String, Option<String>)> = sqlx::query_as(
            "SELECT place_id, owner_address FROM explore.place_removal_pending WHERE place_id = ANY($1)",
        )
        .bind(&ids)
        .fetch_all(&pool)
        .await
        .unwrap();
        recorded.sort();
        let mut expected = vec![
            (derived_id, Some(deployer.to_string())),
            (unsigned_id, None),
            (mirrored_id, Some(mirrored_owner.to_string())),
            (older_id, Some(deployer.to_string())),
        ];
        expected.sort();
        assert_eq!(recorded, expected);
    }

    #[tokio::test]
    async fn the_destinations_feed_lists_a_derived_place_with_an_owner_or_a_named_contact() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let deployer = "0x00000000000000000000000000000000000d0301";
        // None of these parcels is a road (`explore.road_positions`).
        let place = |deployer: &str,
                     base: &str,
                     title: &str,
                     owner: Option<&str>,
                     contact: Option<&str>| {
            let mut meta = wrapped();
            meta["v"]["scene"]["base"] = json!(base);
            meta["v"]["scene"]["parcels"] = json!([base]);
            meta["v"]["display"]["title"] = json!(title);
            meta["v"]["owner"] = json!(owner);
            meta["v"]["contact"] = json!({ "name": contact });
            derive(
                deployer,
                &parcels_of(&meta),
                None,
                &meta,
                Some("hash123"),
                "/content",
                false,
            )
            .unwrap()
        };
        upsert_page(
            &pool,
            vec![
                place(
                    deployer,
                    "135,3",
                    "Owned",
                    Some("0x00000000000000000000000000000000000a0301"),
                    None,
                ),
                place(
                    deployer,
                    "135,4",
                    "Signed by a studio",
                    None,
                    Some("Harbor Studio"),
                ),
                // The scene names nobody, and the template's contact name is no
                // contact: the signed deployer is the owner behind these two.
                place(deployer, "135,5", "Nameless", None, None),
                place(deployer, "135,6", "Template contact", None, Some("sdk")),
                // A deployment without a deployer has no owner to fall back on.
                place("", "135,7", "Unsigned", None, Some("sdk")),
                place("", "135,8", "Unsigned studio", None, Some("Harbor Studio")),
            ],
            None,
        )
        .await
        .unwrap();
        let body = get(&pool, "/api/destinations?limit=100").await;
        let mut titles: Vec<&str> = body["data"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|p| p["title"].as_str())
            .collect();
        titles.sort_unstable();
        assert_eq!(
            titles,
            vec![
                "Nameless",
                "Owned",
                "Signed by a studio",
                "Template contact",
                "Unsigned studio"
            ]
        );
        let body = get(&pool, "/api/destinations?positions=135,5").await;
        assert_eq!(body["data"][0]["owner"], deployer);
        // A lookup is not gated: a place nobody stands behind is still found by its parcel.
        let body = get(&pool, "/api/destinations?positions=135,7").await;
        assert_eq!(body["data"][0]["title"], "Unsigned");
        assert_eq!(body["data"][0]["owner"], Value::Null);
    }

    #[tokio::test]
    async fn a_pass_rewrites_a_row_derived_before_the_deployer_was_recorded() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let token = uuid::Uuid::new_v4().simple().to_string();
        let root = std::env::temp_dir().join(format!("deployer-rewrite-{token}"));
        let storage = crate::storage::Storage::from_config(&root).await.unwrap();
        let deployment = scene(&pool, "bafyolder", "7,7", &["7,7"], None).await;
        // The scene.json is never stored: the row's cached reading of it is used.
        sqlx::query("INSERT INTO content.content_files (deployment, content_hash, key) VALUES ($1, 'bafyscenejson', 'scene.json')")
            .bind(deployment).execute(&pool).await.unwrap();
        sqlx::query(
            "INSERT INTO explore.place (id, base_position, title, creator_address, raw) \
             VALUES ($1, '7,7', 'scene bafyolder', '0xabc', $2)",
        )
        .bind(super::super::parcel_place_id("7,7"))
        .bind(json!({
            "source": "content", "owner": "0xabc", "creator_address": "0xabc",
            "metadata_owner": null, "metadata_creator": "0xAuthor", "sdk": "7",
            "positions": ["7,7"], "entity_id": "bafyolder",
            "scene_metadata_entity": "bafyolder", "scene_metadata_hash": "bafyscenejson",
        }))
        .execute(&pool)
        .await
        .unwrap();
        let summary =
            run_once_with_storage(&pool, DeriveScope::All, "/content", Some(&storage), None)
                .await
                .unwrap();
        assert_eq!((summary.derived, summary.pruned), (1, 0));
        let (creator, raw): (Option<String>, Value) = sqlx::query_as(
            "SELECT creator_address, raw FROM explore.place WHERE base_position = '7,7'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(creator.as_deref(), Some("0xAuthor"));
        assert_eq!(raw["creator_address"], "0xAuthor");
        // The scene names no owner: the signed deployer stays the served owner.
        assert_eq!(raw["owner"], "0xabc");
        assert_eq!(raw["metadata_owner"], Value::Null);
        assert_eq!(raw["deployer"], "0xabc");
        assert_eq!(raw["sdk"], "7");
        tokio::fs::remove_dir_all(root).await.unwrap();
    }

    #[tokio::test]
    async fn a_cached_pass_still_serves_the_signed_deployer_of_a_scene_that_names_no_creator() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let token = uuid::Uuid::new_v4().simple().to_string();
        let root = std::env::temp_dir().join(format!("deployer-cached-{token}"));
        let storage = crate::storage::Storage::from_config(&root).await.unwrap();
        // Neither the entity metadata nor the scene.json names a creator or an owner.
        let deployment = scene(&pool, "bafyunnamed", "9,9", &["9,9"], None).await;
        let bytes = bytes::Bytes::from_static(br#"{"runtimeVersion":"7"}"#);
        let hash = crate::auth::hash_bytes(&bytes);
        storage.store(&hash, bytes).await.unwrap();
        sqlx::query("INSERT INTO content.content_files (deployment, content_hash, key) VALUES ($1, $2, 'scene.json')")
            .bind(deployment).bind(&hash).execute(&pool).await.unwrap();
        for cached in [false, true] {
            if cached {
                // The blob no longer reads: only the row's cached reading of it
                // lets this pass derive the place.
                let path = storage.file_path(&hash).await.unwrap().unwrap();
                tokio::fs::remove_file(&path).await.unwrap();
                tokio::fs::create_dir(&path).await.unwrap();
                assert!(scene_file(&storage, "bafyunnamed", &hash).await.is_err());
            }
            let summary =
                run_once_with_storage(&pool, DeriveScope::All, "/content", Some(&storage), None)
                    .await
                    .unwrap();
            assert_eq!(summary.derived, 1, "cached: {cached}");
            let (creator, raw): (Option<String>, Value) = sqlx::query_as(
                "SELECT creator_address, raw FROM explore.place WHERE base_position = '9,9'",
            )
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(creator.as_deref(), Some("0xabc"), "cached: {cached}");
            assert_eq!(raw["creator_address"], "0xabc", "cached: {cached}");
            assert_eq!(raw["owner"], "0xabc", "cached: {cached}");
            assert_eq!(raw["deployer"], "0xabc", "cached: {cached}");
            // What the scene names stays apart from the fallback: it names none.
            assert_eq!(raw["metadata_creator"], Value::Null, "cached: {cached}");
            assert_eq!(raw["metadata_owner"], Value::Null, "cached: {cached}");
            assert_eq!(raw["sdk"], "7", "cached: {cached}");
        }
        tokio::fs::remove_dir_all(root).await.unwrap();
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
        let place = derive(
            "0xauthor",
            &parcels_of(&meta),
            None,
            &meta,
            None,
            "/content",
            true,
        )
        .unwrap();
        let id = place.id.clone();
        upsert_page(&pool, vec![place], None).await.unwrap();
        sqlx::query("UPDATE explore.place SET categories = array_append(categories, 'featured') WHERE id = $1").bind(&id).execute(&pool).await.unwrap();
        meta["v"]["tags"] = json!(["music"]);
        upsert_page(
            &pool,
            vec![
                derive(
                    "0xauthor",
                    &parcels_of(&meta),
                    None,
                    &meta,
                    None,
                    "/content",
                    true,
                )
                .unwrap(),
            ],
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
            vec![
                derive(
                    "0xauthor",
                    &parcels_of(&meta),
                    None,
                    &meta,
                    None,
                    "/content",
                    true,
                )
                .unwrap(),
            ],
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
        let derived = || {
            derive(
                "0xauthor",
                &parcels_of(&meta),
                None,
                &meta,
                None,
                "/content",
                true,
            )
            .unwrap()
        };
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
        let p = derive(
            "0x1",
            &parcels_of(&wrapped()),
            Some(at),
            &wrapped(),
            None,
            "/content",
            false,
        )
        .expect("derives");
        let wire = json!(DateTime::<Utc>::from_naive_utc_and_offset(at, Utc));
        assert_eq!(p.raw["deployed_at"], wire);
        assert_eq!(p.raw["created_at"], wire);
        assert_eq!(p.raw["updated_at"], wire);
    }

    #[test]
    fn id_is_stable_for_base_position() {
        let a = derive(
            "0x1",
            &parcels_of(&wrapped()),
            None,
            &wrapped(),
            None,
            "/content",
            false,
        )
        .unwrap();
        let b = derive(
            "0x2",
            &parcels_of(&wrapped()),
            None,
            &wrapped(),
            None,
            "/content",
            false,
        )
        .unwrap();
        assert_eq!(a.id, b.id);
        assert_eq!(a.id, super::super::parcel_place_id("135,2"));
    }

    #[test]
    fn no_scene_yields_none() {
        assert!(derive("0x1", &[], None, &json!({"v": {}}), None, "/content", false).is_none());
    }

    #[test]
    fn the_entity_pointers_decide_where_a_place_stands() {
        let ptrs = |list: &[&str]| list.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let scene = |base: &str, parcels: Value| json!({ "v": { "scene": { "base": base, "parcels": parcels } } });
        let place = |pointers: &[&str], meta: &Value| {
            derive("0x1", &ptrs(pointers), None, meta, None, "/content", false)
        };

        // Metadata naming parcels the entity is not deployed to is not followed.
        let elsewhere = place(&["10,10"], &scene("0,0", json!(["0,0", "0,1"]))).unwrap();
        assert_eq!(elsewhere.base_position, "10,10");
        assert_eq!(elsewhere.id, super::super::parcel_place_id("10,10"));
        assert_eq!(elsewhere.raw["base_position"], "10,10");
        assert_eq!(elsewhere.raw["positions"], json!(["10,10"]));

        // A wider or narrower parcel list gives way to the pointers; a base
        // among them is kept.
        let wider = place(&["5,5", "5,6"], &scene("5,6", json!(["5,5", "5,6", "5,7"]))).unwrap();
        assert_eq!(wider.base_position, "5,6");
        assert_eq!(wider.raw["positions"], json!(["5,5", "5,6"]));
        let narrower = place(&["5,5", "5,6"], &scene("5,6", json!(["5,6"]))).unwrap();
        assert_eq!(narrower.raw["positions"], json!(["5,5", "5,6"]));

        // Metadata that names exactly the pointers keeps its own order.
        let same = place(&["5,5", "5,6"], &scene("5,6", json!(["5,6", "5,5"]))).unwrap();
        assert_eq!(same.base_position, "5,6");
        assert_eq!(same.raw["positions"], json!(["5,6", "5,5"]));

        // An entity on no pointer stands nowhere.
        assert!(place(&[], &scene("0,0", json!(["0,0"]))).is_none());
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

    fn candidate(deployer: &str, curation: Curation) -> CurationCandidate {
        CurationCandidate {
            deployer: Some(deployer.to_string()),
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

    async fn scene(
        pool: &PgPool,
        entity_id: &str,
        base: &str,
        parcels: &[&str],
        deleter: Option<i32>,
    ) -> i32 {
        let meta = json!({ "v": { "scene": { "base": base, "parcels": parcels }, "display": { "title": format!("scene {entity_id}") } } });
        if deleter.is_none() {
            sqlx::query(
                "INSERT INTO content.active_pointers (pointer, entity_id, entity_type)
                 SELECT unnest($1::text[]), $2, 'scene'
                 ON CONFLICT (pointer) DO UPDATE SET entity_id = EXCLUDED.entity_id",
            )
            .bind(parcels.iter().map(|p| p.to_string()).collect::<Vec<_>>())
            .bind(entity_id)
            .execute(pool)
            .await
            .unwrap();
        }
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

    /// A scene that replaces every deployment on its parcels, an unpublished
    /// one included, like the deploy function.
    async fn overwrite(pool: &PgPool, entity_id: &str, base: &str, parcels: &[&str]) -> i32 {
        let id = scene(pool, entity_id, base, parcels, None).await;
        sqlx::query(
            "WITH replaced AS (
                UPDATE content.deployments old SET deleter_deployment = new.id
                FROM content.deployments new
                WHERE new.id = $1 AND old.id <> new.id AND old.deleter_deployment IS NULL
                  AND old.entity_pointers && new.entity_pointers
                RETURNING old.entity_id)
             DELETE FROM content.active_pointers WHERE entity_id IN (SELECT entity_id FROM replaced)",
        )
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
        id
    }

    async fn unpublish(pool: &PgPool, entity_id: &str) {
        sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
            "INSERT INTO content.local_entities (entity_id, signer, tombstoned_at)
             VALUES ('{entity_id}', '0xabc', timezone('UTC', now()))
             ON CONFLICT (entity_id) DO UPDATE SET tombstoned_at = EXCLUDED.tombstoned_at;
             DELETE FROM content.active_pointers WHERE entity_id = '{entity_id}'"
        )))
        .execute(pool)
        .await
        .unwrap();
    }

    async fn removals(pool: &PgPool) -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM explore.place_removal_pending")
            .fetch_one(pool)
            .await
            .unwrap()
    }

    async fn walk(
        pool: &PgPool,
        index: &mut Option<changes::Index>,
        delta: Option<changes::Changes>,
        rewrite: bool,
    ) -> Result<PassSummary> {
        derive_catalogue(
            pool,
            DeriveScope::All,
            "/content",
            None,
            None,
            &mut None,
            Repair {
                rewrite,
                poi: true,
                index: Some(index),
                delta,
                fence: None,
            },
        )
        .await
        .and_then(require_pass)
    }

    async fn delta(pool: &PgPool, index: &Option<changes::Index>) -> changes::Changes {
        index
            .as_ref()
            .unwrap()
            .changes(pool, DeriveScope::All)
            .await
            .unwrap()
            .unwrap()
    }

    async fn assert_deferred_wake(
        pool: &PgPool,
        delta: changes::Changes,
        storage: Option<&crate::storage::Storage>,
    ) {
        let mut wakes = changes::Wakes::default();
        wakes.index = Some(changes::Index::default());
        let cfg = notices();
        let change = reconcile(
            pool,
            DeriveScope::All,
            "/content",
            storage,
            Some(&cfg),
            Repair {
                poi: false,
                rewrite: false,
                index: Some(&mut wakes.index),
                delta: Some(delta),
                fence: None,
            },
            &tokio::sync::Mutex::new(()),
        )
        .await;
        let (next, updates) = tokio::sync::watch::channel(Instant::now());
        let mut repair = false;
        let outcome = finish_wake(&mut wakes, &next, &mut repair, change).unwrap();
        assert!(outcome.is_none());
        assert!(wakes.index.is_none());
        assert!(!repair);
        assert!(!updates.has_changed().unwrap());
    }

    #[tokio::test]
    async fn scene_wake_lock_timeouts_surface_as_database_errors_before_publication() {
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        let mut index = Some(changes::Index::default());
        scene(&pool, "blocked", "1,1", &["1,1"], None).await;
        for lock in [
            "LOCK TABLE content.content_files IN ACCESS EXCLUSIVE MODE",
            // Readers can proceed. The first upsert must time out.
            "LOCK TABLE explore.place IN SHARE MODE",
        ] {
            let changes = delta(&pool, &index).await;
            let mut held = pool.begin().await.unwrap();
            sqlx::query(lock).execute(&mut *held).await.unwrap();
            let error = tokio::time::timeout(
                Duration::from_secs(8),
                walk(&pool, &mut index, Some(changes), false),
            )
            .await
            .expect("the wake must stop waiting for the lock")
            .unwrap_err();
            assert_eq!(
                error
                    .downcast_ref::<sqlx::Error>()
                    .unwrap()
                    .as_database_error()
                    .unwrap()
                    .code()
                    .as_deref(),
                Some("55P03")
            );
            held.rollback().await.unwrap();
            assert_eq!(
                sqlx::query_scalar::<_, i64>("SELECT count(*) FROM explore.place")
                    .fetch_one(&pool)
                    .await
                    .unwrap(),
                0
            );
        }
        let changes = delta(&pool, &index).await;
        let summary = walk(&pool, &mut index, Some(changes), false).await.unwrap();
        assert_eq!(summary.derived, 1);
    }

    #[test]
    fn stored_categories_match_only_the_creator_prefix_and_unique_editorial_suffix() {
        let mut scene = derive(
            "0xabc",
            &parcels_of(&wrapped()),
            None,
            &wrapped(),
            None,
            "/content",
            false,
        )
        .unwrap();
        scene.raw["categories"] = json!(["art", "music"]);
        let mut stored = StoredScene {
            id: scene.id.clone(),
            raw: scene.raw.clone(),
            categories: vec![],
            deployed_at: None,
            consistent: true,
        };
        for (categories, matches) in [
            ("art music", true),
            ("art music poi featured", true),
            ("art music featured poi", true),
            ("art music poi poi", false),
            ("art music other", false),
            ("music art", false),
            ("art", false),
        ] {
            stored.categories = categories.split_whitespace().map(String::from).collect();
            assert_eq!(stored.matches(&scene), matches, "{categories}");
        }
        scene.raw["categories"] = json!([]);
        stored.raw = scene.raw.clone();
        assert!(stored.matches(&scene));
    }

    #[tokio::test]
    async fn a_skipping_walk_repairs_missing_curation_once_and_preserves_non_null_values() {
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        scene(&pool, "curated", "1,1", &["1,1"], None).await;
        let mut index = None;
        walk(&pool, &mut index, None, true).await.unwrap();
        // A predecessor can supply a null rank or image during inheritance.
        sqlx::query(
            r#"UPDATE explore.place SET disabled = true,
            raw = raw || '{"ranking":null,"highlighted_image":null,"exclude_from_ranking":true}'"#,
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(r#"INSERT INTO explore.place_ranking(place_id, overlay, set_by)
            SELECT id, '{"ranking":4,"highlighted_image":"banner","exclude_from_ranking":false}', 'operator'
            FROM explore.place"#).execute(&pool).await.unwrap();
        sqlx::query(
            "INSERT INTO explore.place_moderation(place_id, disabled, disabled_at, reason, set_by)
            SELECT id, true, '2026-01-01', 'hidden', 'operator' FROM explore.place",
        )
        .execute(&pool)
        .await
        .unwrap();
        walk(&pool, &mut index, None, false).await.unwrap();
        let (raw, version): (Value, String) =
            sqlx::query_as("SELECT raw, ctid::text FROM explore.place")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(raw["ranking"], 4);
        assert_eq!(raw["highlighted_image"], "banner");
        assert_eq!(raw["exclude_from_ranking"], true);
        assert_eq!(raw["disabled_at"], "2026-01-01T00:00:00.000Z");
        assert_eq!(raw["disabled_reason"], "hidden");
        let status = crate::catalogue_counts(&pool)
            .await
            .unwrap()
            .places_fetched_at;
        assert!(status.is_some());
        walk(&pool, &mut index, None, false).await.unwrap();
        assert_eq!(
            crate::catalogue_counts(&pool)
                .await
                .unwrap()
                .places_fetched_at,
            status
        );
        assert_eq!(
            sqlx::query_scalar::<_, String>("SELECT ctid::text FROM explore.place")
                .fetch_one(&pool)
                .await
                .unwrap(),
            version
        );
    }

    #[tokio::test]
    async fn a_local_wake_uses_scene_storage_and_fences_rows_notices_and_full_prunes() {
        let Some(pool) = crate::db::scratch::isolated_pool(5).await else {
            return;
        };
        let leases = Arc::new(crate::jobs::Leases::new(pool.clone(), Default::default()));
        let lease = leases.try_acquire(JOB_NAME).await.unwrap().unwrap();
        let root = std::env::temp_dir().join(format!("scene-wake-{}", uuid::Uuid::new_v4()));
        let storage = crate::storage::Storage::from_config(&root).await.unwrap();
        let bytes = bytes::Bytes::from_static(br#"{"runtimeVersion":"7"}"#);
        let hash = crate::auth::hash_bytes(&bytes);
        storage.store(&hash, bytes).await.unwrap();
        let mut index = Some(changes::Index::default());
        let scope = DeriveScope::Local;
        let cfg = notices();
        scene(&pool, "remote", "2,2", &["2,2"], None).await;
        let local = scene(&pool, "local", "1,1", &["1,1"], None).await;
        sqlx::query(
            "INSERT INTO content.local_entities(entity_id, signer) VALUES ('local','0xabc')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO content.content_files(deployment, content_hash, key) VALUES ($1, $2, 'scene.json')")
            .bind(local).bind(&hash).execute(&pool).await.unwrap();
        let delta = index
            .as_ref()
            .unwrap()
            .changes(&pool, scope)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(delta.added, [local]);
        let writer = tokio::sync::Mutex::new(());
        let busy = writer.lock().await;
        let result = reconcile(
            &pool,
            scope,
            "/content",
            Some(&storage),
            Some(&cfg),
            Repair {
                poi: false,
                rewrite: false,
                index: Some(&mut index),
                delta: Some(delta),
                fence: Some(lease.fence()),
            },
            &writer,
        )
        .await;
        drop(busy);
        assert!(matches!(result, Ok(Some((_, Ok(None))))));
        let id = super::super::parcel_place_id("1,1");
        assert_eq!(queued(&pool).await, [("new".into(), id)]);
        let row = || {
            sqlx::query_as::<_, (String, String, String)>(
                "SELECT origin, raw->>'sdk', ctid::text FROM explore.place",
            )
            .fetch_one(&pool)
        };
        let (origin, sdk, version) = row().await.unwrap();
        assert_eq!((origin.as_str(), sdk.as_str()), ("local", "7"));
        reconcile(
            &pool,
            scope,
            "/content",
            Some(&storage),
            Some(&cfg),
            Repair {
                poi: true,
                rewrite: false,
                index: Some(&mut index),
                delta: None,
                fence: Some(lease.fence()),
            },
            &writer,
        )
        .await
        .unwrap()
        .unwrap()
        .1
        .unwrap();
        assert_eq!(row().await.unwrap().2, version);

        sqlx::query("UPDATE ops.job_lease_fence SET generation = generation + 1 WHERE name = $1")
            .bind(JOB_NAME)
            .execute(&pool)
            .await
            .unwrap();
        supersede(&pool, local, None).await;
        let next = scene(&pool, "next", "3,3", &["3,3"], None).await;
        sqlx::query(
            "INSERT INTO content.local_entities(entity_id, signer) VALUES ('next','0xabc')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let delta = index
            .as_ref()
            .unwrap()
            .changes(&pool, scope)
            .await
            .unwrap()
            .unwrap();
        for (delta, retire) in [(Some(delta), false), (None, true), (None, false)] {
            let error = derive_catalogue(
                &pool,
                scope,
                "/content",
                Some(&storage),
                Some(&cfg),
                &mut None,
                Repair {
                    poi: false,
                    rewrite: false,
                    index: Some(&mut index),
                    delta,
                    fence: Some(lease.fence()),
                },
            )
            .await
            .unwrap_err();
            assert!(error.is::<crate::jobs::FenceError>(), "{error}");
            assert_eq!(queued(&pool).await.len(), 1);
            assert_eq!(row().await.unwrap().2, version);
            // On the final walk there is no page write before the prune.
            if retire {
                supersede(&pool, next, None).await;
            }
        }
        lease.release().await;
        tokio::fs::remove_dir_all(root).await.unwrap();
    }

    #[tokio::test]
    async fn a_scene_wake_commits_before_a_poi_error_and_reports_it_without_a_full_walk() {
        let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
            return;
        };
        let jobs = Jobs::new()
            .with_wake_pool(pool.clone())
            .with_first_pass_now(true);
        // Finish the listener's initial catch-up before subscribing the job.
        let ready = jobs.lazy_signal("test-places-ready");
        tokio::time::timeout(Duration::from_secs(10), ready.notified())
            .await
            .unwrap();
        spawn_job(
            &jobs,
            pool.clone(),
            DeriveScope::All,
            Duration::from_secs(3600),
            "/content".into(),
            None,
            None,
        );
        let report = || {
            jobs.report()
                .into_iter()
                .find(|job| job.name == JOB_NAME)
                .unwrap()
        };
        tokio::time::timeout(Duration::from_secs(20), async {
            while report().passes == 0 {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            assert!(report().last_error.is_none());
            sqlx::query("ALTER TABLE explore_api.lists_local RENAME TO unavailable_lists")
                .execute(&pool)
                .await
                .unwrap();
            scene(&pool, "hint", "3,3", &["3,3"], None).await;
            crate::jobs::notify(&pool, crate::shared::notifications::wake::SCENE).await;
            while report().last_error.is_none() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        let outcome = report();
        assert_eq!(outcome.passes, 1);
        assert!(
            outcome
                .last_error
                .unwrap()
                .starts_with("poi category sync:")
        );
        assert_eq!(
            sqlx::query_scalar::<_, String>("SELECT raw->>'entity_id' FROM explore.place")
                .fetch_one(&pool)
                .await
                .unwrap(),
            "hint"
        );
        assert!(jobs.shutdown(Duration::from_secs(5)).await.is_empty());
    }

    #[tokio::test]
    async fn scene_changes_keep_unrelated_rows_and_recheck_the_source() {
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        // Existing invalid metadata must not suppress future updates.
        let rejected = scene(&pool, "rejected", "0,0", &["0,0"], None).await;
        sqlx::query("UPDATE content.deployments SET entity_metadata='{}' WHERE id=$1")
            .bind(rejected)
            .execute(&pool)
            .await
            .unwrap();
        let original = scene(&pool, "first", "1,1", &["1,1"], None).await;
        scene(&pool, "untouched", "2,2", &["2,2"], None).await;
        let mut index = None;
        walk(&pool, &mut index, None, true).await.unwrap();
        let kept = || {
            sqlx::query_scalar::<_, String>(
                "SELECT ctid::text FROM explore.place WHERE base_position='2,2'",
            )
            .fetch_one(&pool)
        };
        let stamp = kept().await.unwrap();
        let count =
            || sqlx::query_scalar::<_, i64>("SELECT count(*) FROM explore.place").fetch_one(&pool);
        assert!(
            index
                .as_ref()
                .unwrap()
                .changes(&pool, DeriveScope::All)
                .await
                .unwrap()
                .is_none()
        );
        let next = scene(&pool, "replacement", "1,1", &["1,1"], None).await;
        sqlx::query("UPDATE content.deployments SET deleter_deployment=$1 WHERE id=$2")
            .bind(next)
            .bind(original)
            .execute(&pool)
            .await
            .unwrap();
        let changes = delta(&pool, &index).await;
        assert_eq!(changes.added, [next]);
        let out = walk(&pool, &mut index, Some(changes), false).await.unwrap();
        assert_eq!((out.derived, out.pruned), (1, 0));
        assert_eq!(count().await.unwrap(), 2);
        assert_eq!(kept().await.unwrap(), stamp);
        // A removal alone: the scene that took the base never derives.
        let taken = scene(&pool, "taken", "4,4", &["4,4", "1,1"], None).await;
        sqlx::query("UPDATE content.deployments SET deleter_deployment=$1 WHERE id=ANY($2)")
            .bind(taken)
            .bind([next, taken])
            .execute(&pool)
            .await
            .unwrap();
        let changes = delta(&pool, &index).await;
        scene(&pool, "race", "3,3", &["3,3", "1,1"], None).await;
        assert_deferred_wake(&pool, changes, None).await;
        assert!(queued(&pool).await.is_empty());
        assert_eq!(count().await.unwrap(), 2);
        let changes = delta(&pool, &index).await;
        let out = walk(&pool, &mut index, Some(changes), false).await.unwrap();
        assert_eq!((out.derived, out.pruned), (1, 1));
        assert_eq!(count().await.unwrap(), 2);
        let published: Vec<String> =
            sqlx::query_scalar("SELECT raw->>'entity_id' FROM explore.place ORDER BY id")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert!(published.contains(&"race".to_string()));
        assert_eq!(kept().await.unwrap(), stamp);
        walk(&pool, &mut index, None, true).await.unwrap();
        assert_ne!(kept().await.unwrap(), stamp);
        let rebuilt: Vec<String> =
            sqlx::query_scalar("SELECT raw->>'entity_id' FROM explore.place ORDER BY id")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(rebuilt, published);
    }

    /// Removing the place would queue the cleanup that ends the scene's
    /// admins and bans before a quick redeploy.
    #[tokio::test]
    async fn a_wake_leaves_an_unpublished_scene_to_the_walk() {
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        scene(&pool, "gone", "1,1", &["1,1"], None).await;
        scene(&pool, "kept", "2,2", &["2,2"], None).await;
        let mut index = None;
        walk(&pool, &mut index, None, false).await.unwrap();
        unpublish(&pool, "gone").await;
        let probe = index.as_ref().unwrap().changes(&pool, DeriveScope::All);
        assert!(probe.await.unwrap().is_none());
        // Another scene published in the same wake does not remove it either.
        let added = scene(&pool, "added", "3,3", &["3,3"], None).await;
        let changes = delta(&pool, &index).await;
        assert_eq!(changes.added, [added]);
        let out = walk(&pool, &mut index, Some(changes), false).await.unwrap();
        assert_eq!((out.derived, out.pruned), (1, 0));
        assert_eq!(removals(&pool).await, 0);
        let out = walk(&pool, &mut index, None, false).await.unwrap();
        assert_eq!(out.pruned, 1);
        assert_eq!(removals(&pool).await, 1);
    }

    #[tokio::test]
    async fn a_wake_removes_an_unpublished_place_once_its_base_is_taken() {
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        scene(&pool, "gone", "1,1", &["1,1"], None).await;
        let mut index = None;
        walk(&pool, &mut index, None, false).await.unwrap();
        unpublish(&pool, "gone").await;
        scene(&pool, "unrelated", "3,3", &["3,3"], None).await;
        let changes = delta(&pool, &index).await;
        walk(&pool, &mut index, Some(changes), false).await.unwrap();
        // The index still knows the place after an unrelated wake.
        overwrite(&pool, "taker", "1,2", &["1,2", "1,1"]).await;
        let changes = delta(&pool, &index).await;
        let out = walk(&pool, &mut index, Some(changes), false).await.unwrap();
        assert_eq!((out.derived, out.pruned), (1, 1));
        assert_eq!(removals(&pool).await, 1);
    }

    #[tokio::test]
    async fn a_replaced_place_with_an_empty_base_waits_for_the_walk() {
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        scene(&pool, "split", "1,1", &["1,1", "1,2"], None).await;
        scene(&pool, "first", "5,5", &["5,5"], None).await;
        let mut index = None;
        walk(&pool, &mut index, None, false).await.unwrap();
        let waits = async |index: &Option<changes::Index>| {
            let probe = index.as_ref().unwrap().changes(&pool, DeriveScope::All);
            assert!(probe.await.unwrap().is_none());
        };
        // Replaced on its other parcel only.
        overwrite(&pool, "part", "1,2", &["1,2"]).await;
        waits(&index).await;
        // The owner fills the base again before the walk.
        scene(&pool, "rest", "1,1", &["1,1"], None).await;
        let changes = delta(&pool, &index).await;
        let out = walk(&pool, &mut index, Some(changes), false).await.unwrap();
        assert_eq!((out.derived, out.pruned), (2, 0));
        // Replaced at the same base by a scene unpublished before the probe.
        overwrite(&pool, "second", "5,5", &["5,5"]).await;
        unpublish(&pool, "second").await;
        waits(&index).await;
        assert_eq!(removals(&pool).await, 0);
        let out = walk(&pool, &mut index, None, false).await.unwrap();
        assert_eq!(out.pruned, 1);
        assert_eq!(removals(&pool).await, 1);
    }

    #[tokio::test]
    async fn a_redeploy_after_an_unpublish_keeps_the_place() {
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        scene(&pool, "first", "1,1", &["1,1"], None).await;
        let mut index = None;
        walk(&pool, &mut index, None, false).await.unwrap();
        unpublish(&pool, "first").await;
        let probe = index.as_ref().unwrap().changes(&pool, DeriveScope::All);
        assert!(probe.await.unwrap().is_none());
        let second = overwrite(&pool, "second", "1,1", &["1,1"]).await;
        let changes = delta(&pool, &index).await;
        assert_eq!(changes.added, [second]);
        let out = walk(&pool, &mut index, Some(changes), false).await.unwrap();
        assert_eq!((out.derived, out.pruned), (1, 0));
        let out = walk(&pool, &mut index, None, false).await.unwrap();
        assert_eq!(out.pruned, 0);
        let state: (i64, i64, String) = sqlx::query_as(
            "SELECT (SELECT count(*) FROM explore.place_removal_pending), count(*), max(raw->>'entity_id')
             FROM explore.place",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(state, (0, 1, "second".into()));
    }

    #[tokio::test]
    async fn reconciliation_retains_unchanged_pages_and_prunes_only_absent_scenes() {
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        sqlx::query("INSERT INTO content.deployments (deployer_address,version,entity_type,entity_id,
             entity_metadata,entity_timestamp,entity_pointers,local_timestamp,auth_chain)
             SELECT 'address','v3','scene','id'||i,json_build_object('scene', json_build_object('base',i||',1')),
                    now(),ARRAY[i||',1'],now(),'[]' FROM generate_series(1,1002) i")
            .execute(&pool).await.unwrap();
        let mut index = None;
        walk(&pool, &mut index, None, true).await.unwrap();
        sqlx::query("UPDATE explore.place SET highlighted=true,raw=raw||'{\"ranking\":42}'::jsonb WHERE base_position='2,1'")
            .execute(&pool).await.unwrap();
        sqlx::query("UPDATE content.deployments SET deleter_deployment=id WHERE entity_id='id1'")
            .execute(&pool)
            .await
            .unwrap();
        let since: NaiveDateTime = sqlx::query_scalar("SELECT timezone('UTC',clock_timestamp())")
            .fetch_one(&pool)
            .await
            .unwrap();
        let summary = walk(&pool, &mut index, None, false).await.unwrap();
        assert_eq!(summary.pruned, 1);
        let rows:(i64,i64,i64)=sqlx::query_as("SELECT count(*),count(*) FILTER(WHERE fetched_at >= $1),count(*) FILTER(WHERE highlighted AND raw->>'ranking'='42') FROM explore.place")
            .bind(since).fetch_one(&pool).await.unwrap();
        assert_eq!(rows, (1001, 0, 1));
        // Even with a current document, the searchable columns may need repair.
        sqlx::query(
            "UPDATE explore.place SET title='stale', origin='local' WHERE base_position='2,1'",
        )
        .execute(&pool)
        .await
        .unwrap();
        walk(&pool, &mut index, None, false).await.unwrap();
        let repaired: bool = sqlx::query_scalar(
            "SELECT title IS NULL AND origin='upstream' AND highlighted AND raw->>'ranking'='42'
             FROM explore.place WHERE base_position='2,1'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(repaired);
        // A second live deployment for the same base requires the ordered
        // reconciliation to choose the winner.
        scene(&pool, "duplicate", "2,1", &["2,1"], None).await;
        let changes = delta(&pool, &index).await;
        assert_deferred_wake(&pool, changes, None).await;
        assert!(queued(&pool).await.is_empty());
        walk(&pool, &mut index, None, false).await.unwrap();
        assert!(index.is_none());
        let winner: String = sqlx::query_scalar(
            "SELECT raw->>'entity_id' FROM explore.place WHERE base_position='2,1'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(winner, "duplicate");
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
        // The cached reading still names the served creator; the deployer stays apart.
        let cached: Vec<(Option<String>, Option<String>, Option<String>)> = sqlx::query_as(
            "SELECT creator_address, raw->>'creator_address', raw->>'deployer' FROM explore.place",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(
            cached,
            vec![
                (
                    Some("0xforged".into()),
                    Some("0xforged".into()),
                    Some("0xabc".into())
                );
                2
            ]
        );
        sqlx::query("UPDATE content.deployments SET entity_id = 'first-redeploy' WHERE id = $1")
            .bind(first)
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
        let rows: Vec<(String, String, Option<String>, String)> = sqlx::query_as("SELECT base_position, raw->>'sdk', creator_address, raw->>'deployer' FROM explore.place ORDER BY base_position")
            .fetch_all(&pool).await.unwrap();
        // The faulted row keeps the creator it served; the refreshed scene.json
        // names none, so its signed deployer is served.
        assert_eq!(
            rows,
            vec![
                (
                    "1,1".into(),
                    "7".into(),
                    Some("0xforged".into()),
                    "0xabc".into()
                ),
                (
                    "2,2".into(),
                    "8".into(),
                    Some("0xabc".into()),
                    "0xabc".into()
                )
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

    #[tokio::test]
    async fn busy_poi_writer_defers_sync_until_an_unrestricted_pass() {
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        let writer = tokio::sync::Mutex::new(());
        let guard = writer.lock().await;
        let result = tokio::time::timeout(
            Duration::from_secs(10),
            run_full_pass(
                &pool,
                DeriveScope::All,
                "/content",
                None,
                None,
                false,
                &writer,
            ),
        )
        .await
        .expect("catalogue waited for the daily POI writer");
        assert!(matches!(result, Ok((_, Ok(None)))));
        let start = tokio::time::Instant::now();
        let (next, _) = tokio::sync::watch::channel(start + super::super::poi::INTERVAL);
        let unrestricted = update_repair_deadline(&next, false, 0, &result);
        assert!(unrestricted);
        assert!(*next.borrow() >= start + super::super::poi::BUSY_RETRY);
        assert!(*next.borrow() <= tokio::time::Instant::now() + super::super::poi::BUSY_RETRY);
        drop(guard);
        let result = run_full_pass(
            &pool,
            DeriveScope::All,
            "/content",
            None,
            None,
            unrestricted,
            &writer,
        )
        .await;
        assert!(!update_repair_deadline(&next, unrestricted, 0, &result));
        assert!(*next.borrow() >= start + super::super::poi::INTERVAL);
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
            let (pool, id) = (pool.clone(), super::super::parcel_place_id(base));
            async move {
                sqlx::query_scalar::<_, Vec<String>>(
                    "SELECT categories FROM explore.place WHERE id = $1",
                )
                .bind(id)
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

        let (pass, poi) = run_full_pass(
            &pool,
            DeriveScope::All,
            "/content",
            None,
            None,
            true,
            &tokio::sync::Mutex::new(()),
        )
        .await
        .unwrap();
        assert_eq!(pass.derived, 2);
        assert_eq!(
            poi.unwrap().unwrap(),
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
        let (_, poi) = run_full_pass(
            &pool,
            DeriveScope::All,
            "/content",
            None,
            None,
            false,
            &tokio::sync::Mutex::new(()),
        )
        .await
        .unwrap();
        assert_eq!(
            poi.unwrap().unwrap(),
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
        let (_, poi) = run_full_pass(
            &pool,
            DeriveScope::All,
            "/content",
            None,
            None,
            false,
            &tokio::sync::Mutex::new(()),
        )
        .await
        .unwrap();
        assert_eq!(
            poi.unwrap().unwrap(),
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
        let (pass, poi) = run_full_pass(
            &pool,
            DeriveScope::All,
            "/content",
            None,
            None,
            true,
            &tokio::sync::Mutex::new(()),
        )
        .await
        .unwrap();
        assert_eq!(pass.derived, 3);
        assert!(poi.is_err());
        assert!(categories("74,74").await.is_empty());
        assert_eq!(categories("70,70").await, ["poi"]);
        db.drop().await;
    }

    /// A scene this node accepted itself, by the row id of its deployment.
    async fn publish_here(pool: &PgPool, entity: &str, base: &str, parcels: &[&str]) -> i32 {
        let id = scene(pool, entity, base, parcels, None).await;
        sqlx::query("INSERT INTO content.local_entities (entity_id, signer) VALUES ($1, '0xabc')")
            .bind(entity)
            .execute(pool)
            .await
            .unwrap();
        id
    }

    async fn imported(
        pool: &PgPool,
        id: &str,
        base: &str,
        parcels: &[&str],
        disabled: Option<&str>,
    ) {
        sqlx::query(
            "INSERT INTO explore.place (id, base_position, title, deployed_at, disabled, highlighted, raw, fetched_at, origin)
             VALUES ($1, $2, 'old', now() - interval '1 year', $3 IS NOT NULL, true,
                     jsonb_strip_nulls(jsonb_build_object('source', 'places', 'local', true, 'title', 'old',
                         'positions', $4::text[], 'disabled_reason', $3)), now(), 'local')",
        )
        .bind(id)
        .bind(base)
        .bind(disabled)
        .bind(parcels.iter().map(|p| p.to_string()).collect::<Vec<_>>())
        .execute(pool)
        .await
        .unwrap();
    }

    /// Every place by id, with its title, and why it is not listed.
    async fn listing(pool: &PgPool) -> Vec<(String, String, Option<String>)> {
        sqlx::query_as(
            "SELECT id, title, CASE WHEN disabled THEN raw->>'disabled_reason' END
             FROM explore.place ORDER BY id COLLATE \"C\"",
        )
        .fetch_all(pool)
        .await
        .unwrap()
    }

    fn listed(rows: &[(&str, &str, Option<&str>)]) -> Vec<(String, String, Option<String>)> {
        let mut rows: Vec<_> = rows
            .iter()
            .map(|(id, title, why)| (id.to_string(), title.to_string(), why.map(str::to_owned)))
            .collect();
        rows.sort();
        rows
    }

    /// The row of a continued place is the only record of it, so it outlives its
    /// scene: published again, the scene has the same id, under what an operator
    /// decided before or meanwhile.
    #[tokio::test]
    async fn a_continued_place_keeps_its_id_and_moderation_past_an_unpublish() {
        let Some(db) = crate::db::scratch::OwnedDatabase::new(
            "continued",
            crate::db::scratch::Schema::Full,
            2,
        )
        .await
        else {
            return;
        };
        let pool = db.pool.clone();
        let cfg = notices();
        let run = async || {
            run_once_with_storage(&pool, DeriveScope::Local, "/content", None, Some(&cfg))
                .await
                .unwrap()
        };
        let own = super::super::parcel_place_id("7,1");
        let sites = ["1,1", "3,1", "5,1", "7,1"];
        for (id, base) in ["hidden", "shown", "hidden-later"].iter().zip(sites) {
            imported(&pool, id, base, &[base], None).await;
        }
        for (n, base) in sites.iter().enumerate() {
            publish_here(&pool, &format!("first-{n}"), base, &[base]).await;
        }
        run().await;
        let first = listed(&[
            ("hidden", "scene first-0", None),
            ("shown", "scene first-1", None),
            ("hidden-later", "scene first-2", None),
            (&own, "scene first-3", None),
        ]);
        assert_eq!(listing(&pool).await, first);
        let mut told = queued(&pool).await;
        told.sort();
        let new = |id: &str| ("new".to_owned(), id.to_owned());
        let mut expected = vec![new("hidden"), new("shown"), new("hidden-later"), new(&own)];
        expected.sort();
        assert_eq!(told, expected, "a continued import is a new listing");

        let moderate = async |id: &str| {
            sqlx::query(
                "INSERT INTO explore.place_moderation (place_id, disabled, reason, set_by)
                 VALUES ($1, true, 'moderation', 'operator')",
            )
            .bind(id)
            .execute(&pool)
            .await
            .unwrap();
        };
        moderate("hidden").await;
        sqlx::query(
            "UPDATE explore.place SET disabled = true,
                 raw = raw || '{\"disabled_reason\": \"moderation\"}' WHERE id = 'hidden'",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("UPDATE content.local_entities SET tombstoned_at = now()")
            .execute(&pool)
            .await
            .unwrap();
        for pruned in [3, 0] {
            assert_eq!(run().await.pruned, pruned);
            assert_eq!(
                listing(&pool).await,
                listed(&[
                    ("hidden", "scene first-0", Some("moderation")),
                    ("shown", "scene first-1", Some("undeployment")),
                    ("hidden-later", "scene first-2", Some("undeployment")),
                ])
            );
        }

        moderate("hidden-later").await;
        sqlx::query("DELETE FROM explore.moderation_hooks")
            .execute(&pool)
            .await
            .unwrap();
        for (n, base) in sites.iter().enumerate() {
            publish_here(&pool, &format!("again-{n}"), base, &[base]).await;
        }
        for _ in 0..2 {
            run().await;
            assert_eq!(
                listing(&pool).await,
                listed(&[
                    ("hidden", "scene again-0", Some("moderation")),
                    ("shown", "scene again-1", None),
                    ("hidden-later", "scene again-2", Some("moderation")),
                    (&own, "scene again-3", None),
                ])
            );
        }
        let mut told = queued(&pool).await;
        told.sort();
        let mut expected = vec![
            ("updated".to_owned(), "hidden".to_owned()),
            new("shown"),
            new("hidden-later"),
            new(&own),
        ];
        expected.sort();
        assert_eq!(told, expected);
        db.drop().await;
    }

    /// A scene that could not be read holds the imports on its parcels, past
    /// the wakes too: each stays as it is until a pass lists that scene, or the
    /// scene is gone.
    #[tokio::test]
    async fn an_unread_scene_holds_the_imports_on_its_parcels() {
        let Some(db) =
            crate::db::scratch::OwnedDatabase::new("unread", crate::db::scratch::Schema::Full, 2)
                .await
        else {
            return;
        };
        let pool = db.pool.clone();
        let root = std::env::temp_dir().join(format!("unread-{}", uuid::Uuid::new_v4()));
        let storage = crate::storage::Storage::from_config(&root).await.unwrap();
        let bytes = bytes::Bytes::from_static(br#"{"runtimeVersion":"7"}"#);
        let hash = crate::auth::hash_bytes(&bytes);
        storage.store(&hash, bytes.clone()).await.unwrap();
        imported(&pool, "continued", "1,1", &["1,1", "1,2", "1,3"], None).await;
        let heir = publish_here(&pool, "heir", "1,1", &["1,1"]).await;
        publish_here(&pool, "beside", "1,2", &["1,2"]).await;
        imported(&pool, "replaced", "3,1", &["3,1", "3,2"], None).await;
        let other = publish_here(&pool, "other", "3,2", &["3,2"]).await;
        imported(&pool, "freed", "5,1", &["5,1", "5,2"], None).await;
        let gone = publish_here(&pool, "gone", "5,1", &["5,1"]).await;
        for unread in [heir, other, gone] {
            sqlx::query("INSERT INTO content.content_files (deployment, content_hash, key) VALUES ($1, $2, 'scene.json')")
                .bind(unread).bind(&hash).execute(&pool).await.unwrap();
        }
        let mut index = None::<changes::Index>;
        let mut run = async |wake: bool| {
            let scope = DeriveScope::Local;
            let delta = match &index {
                Some(index) if wake => index.changes(&pool, scope).await.unwrap(),
                _ => None,
            };
            assert_eq!(delta.is_some(), wake);
            let repair = Repair {
                poi: false,
                rewrite: false,
                index: Some(&mut index),
                delta,
                fence: None,
            };
            derive_catalogue(
                &pool,
                scope,
                "/content",
                Some(&storage),
                None,
                &mut None,
                repair,
            )
            .await
            .unwrap()
            .expect("the pass published")
        };
        let path = storage.file_path(&hash).await.unwrap().unwrap();
        tokio::fs::remove_file(&path).await.unwrap();
        tokio::fs::create_dir(&path).await.unwrap();
        let of_parcel = super::super::parcel_place_id;
        let (beside, listed_other) = (of_parcel("1,2"), of_parcel("3,2"));
        let (late, taker) = (of_parcel("1,3"), of_parcel("5,2"));
        for _ in 0..2 {
            run(false).await;
            assert_eq!(
                listing(&pool).await,
                listed(&[
                    ("continued", "old", None),
                    (&beside, "scene beside", None),
                    ("replaced", "old", None),
                    ("freed", "old", None),
                ])
            );
        }
        publish_here(&pool, "late", "1,3", &["1,3"]).await;
        run(true).await;
        unpublish(&pool, "gone").await;
        publish_here(&pool, "taker", "5,2", &["5,2"]).await;
        run(true).await;
        assert_eq!(
            listing(&pool).await,
            listed(&[
                ("continued", "old", None),
                (&beside, "scene beside", None),
                (&late, "scene late", None),
                ("replaced", "old", None),
                ("freed", "old", Some("overwritten")),
                (&taker, "scene taker", None),
            ])
        );
        tokio::fs::remove_dir(&path).await.unwrap();
        storage.store(&hash, bytes).await.unwrap();
        run(false).await;
        assert_eq!(
            listing(&pool).await,
            listed(&[
                ("continued", "scene heir", None),
                (&beside, "scene beside", None),
                (&late, "scene late", None),
                ("replaced", "old", Some("overwritten")),
                (&listed_other, "scene other", None),
                ("freed", "old", Some("overwritten")),
                (&taker, "scene taker", None),
            ])
        );
        tokio::fs::remove_dir_all(root).await.unwrap();
        db.drop().await;
    }

    /// A wake continues, replaces and ends places as a full walk does.
    #[tokio::test]
    async fn a_wake_continues_and_ends_imported_places() {
        let Some(db) =
            crate::db::scratch::OwnedDatabase::new("woken", crate::db::scratch::Schema::Full, 3)
                .await
        else {
            return;
        };
        let pool = db.pool.clone();
        let mut index = Some(changes::Index::default());
        let mut wake = async || {
            let scope = DeriveScope::Local;
            let found = index.as_ref().unwrap().changes(&pool, scope).await;
            let repair = Repair {
                poi: false,
                rewrite: false,
                index: Some(&mut index),
                delta: Some(found.unwrap().unwrap()),
                fence: None,
            };
            derive_catalogue(&pool, scope, "/content", None, None, &mut None, repair)
                .await
                .unwrap()
                .expect("the wake published")
        };
        imported(&pool, "continued", "1,1", &["1,1", "1,2"], None).await;
        imported(&pool, "replaced", "3,1", &["3,1", "3,2"], None).await;
        let heir = publish_here(&pool, "heir", "1,1", &["1,1", "1,2"]).await;
        publish_here(&pool, "other", "3,2", &["3,2"]).await;
        wake().await;
        let of_parcel = super::super::parcel_place_id;
        let (other, next) = (of_parcel("3,2"), of_parcel("1,2"));
        assert_eq!(
            listing(&pool).await,
            listed(&[
                ("continued", "scene heir", None),
                ("replaced", "old", Some("overwritten")),
                (&other, "scene other", None),
            ])
        );
        let follower = publish_here(&pool, "next", "1,2", &["1,2"]).await;
        supersede(&pool, heir, Some(follower)).await;
        wake().await;
        assert_eq!(
            listing(&pool).await,
            listed(&[
                ("continued", "scene heir", Some("undeployment")),
                ("replaced", "old", Some("overwritten")),
                (&other, "scene other", None),
                (&next, "scene next", None),
            ])
        );
        db.drop().await;
    }

    /// A scene published here continues the imported place on its base parcel,
    /// else the one with its footprint; any other imported place on its parcels
    /// ends. The places keep their ids, votes and moderation.
    #[tokio::test]
    async fn a_scene_published_here_continues_the_imported_place() {
        let Some(db) =
            crate::db::scratch::OwnedDatabase::new("adopt", crate::db::scratch::Schema::Full, 2)
                .await
        else {
            return;
        };
        let pool = db.pool.clone();
        let publish = async |entity: &str, base: &str, parcels: &[&str]| {
            publish_here(&pool, entity, base, parcels).await;
        };
        let import = async |id: &str, base: &str, parcels: &[&str], disabled: Option<&str>| {
            imported(&pool, id, base, parcels, disabled).await;
        };
        import("same-base", "1,1", &["1,1", "1,2"], None).await;
        publish("scene-a", "1,1", &["1,1"]).await;
        import("same-footprint", "3,1", &["3,1", "3,2"], None).await;
        publish("scene-b", "3,2", &["3,2", "3,1"]).await;
        import("replaced", "5,1", &["5,1", "5,2"], None).await;
        publish("scene-c", "5,2", &["5,2"]).await;
        import("moderated", "7,1", &["7,1"], Some("moderation")).await;
        publish("scene-d", "7,1", &["7,1"]).await;
        import("ended", "9,1", &["9,1"], Some("overwritten")).await;
        publish("scene-e", "9,1", &["9,1"]).await;
        import("opted-out", "15,1", &["15,1"], Some("opt_out")).await;
        publish("scene-g", "15,1", &["15,1"]).await;
        // One place becomes two scenes; the one with its base continues it.
        import("split", "17,1", &["17,1", "17,2"], None).await;
        publish("scene-h", "17,2", &["17,2"]).await;
        publish("scene-i", "17,1", &["17,1"]).await;
        import("untouched", "11,1", &["11,1"], None).await;
        import("newer", "13,1", &["13,1"], None).await;
        sqlx::query(
            "UPDATE explore.place SET deployed_at = now() + interval '1 day' WHERE id = 'newer'",
        )
        .execute(&pool)
        .await
        .unwrap();
        publish("scene-f", "13,1", &["13,1"]).await;
        // A scene that got a place of its base parcel before keeps it.
        import("twin", "19,1", &["19,1"], None).await;
        publish("scene-j", "19,1", &["19,1"]).await;
        sqlx::query(
            "UPDATE content.deployments SET entity_timestamp = now() - interval '2 days' WHERE entity_id = 'scene-j'",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO explore.place (id, base_position, raw, fetched_at, origin)
             VALUES ($1, '19,1', '{\"source\": \"content\", \"local\": true, \"positions\": [\"19,1\"]}',
                     timezone('UTC', now()) - interval '1 day', 'local')",
        )
        .bind(super::super::parcel_place_id("19,1"))
        .execute(&pool)
        .await
        .unwrap();

        let of_parcel = |base: &str| super::super::parcel_place_id(base);
        let mut expected = vec![
            ("same-base".to_owned(), "scene scene-a", false, true),
            ("same-footprint".to_owned(), "scene scene-b", false, true),
            ("replaced".to_owned(), "old", true, true),
            (of_parcel("5,2"), "scene scene-c", false, false),
            ("moderated".to_owned(), "scene scene-d", true, true),
            ("ended".to_owned(), "old", true, true),
            (of_parcel("9,1"), "scene scene-e", false, false),
            ("untouched".to_owned(), "old", false, true),
            ("newer".to_owned(), "old", false, true),
            (of_parcel("13,1"), "scene scene-f", false, false),
            ("opted-out".to_owned(), "scene scene-g", true, true),
            (of_parcel("17,2"), "scene scene-h", false, false),
            ("split".to_owned(), "scene scene-i", false, true),
            ("twin".to_owned(), "old", true, true),
            (of_parcel("19,1"), "scene scene-j", false, false),
        ];
        expected.sort();
        for pass in 0..3 {
            run_once(&pool, DeriveScope::Local, "https://node.example/content")
                .await
                .unwrap();
            let rows: Vec<(String, String, bool, bool)> = sqlx::query_as(
                "SELECT id, title, disabled, highlighted FROM explore.place ORDER BY id COLLATE \"C\"",
            )
            .fetch_all(&pool)
            .await
            .unwrap();
            let rows: Vec<_> = rows
                .iter()
                .map(|(id, title, disabled, highlighted)| {
                    (id.clone(), title.as_str(), *disabled, *highlighted)
                })
                .collect();
            assert_eq!(rows, expected, "pass {pass}");
        }
        let served: Vec<(String, String, Option<String>)> = sqlx::query_as(
            "SELECT raw->>'id', raw->>'source', raw->>'disabled_reason' FROM explore.place
             WHERE id = ANY($1) ORDER BY id",
        )
        .bind(["moderated", "opted-out", "same-footprint"].as_slice())
        .fetch_all(&pool)
        .await
        .unwrap();
        let row = |id: &str, reason: Option<&str>| {
            (
                id.to_owned(),
                "content".to_owned(),
                reason.map(str::to_owned),
            )
        };
        assert_eq!(
            served,
            [
                row("moderated", Some("moderation")),
                row("opted-out", Some("opt_out")),
                row("same-footprint", None),
            ]
        );
        let ended: Vec<String> = sqlx::query_scalar(
            "SELECT id FROM explore.place WHERE raw->>'disabled_reason' = 'overwritten' ORDER BY id",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(ended, ["ended", "replaced", "twin"]);
        // Both are cleaned up; only the replacement of today is told.
        let told: Vec<(String, bool)> = sqlx::query_as(
            "SELECT place_id, notify FROM explore.place_removal_pending
             WHERE place_id = ANY($1) ORDER BY place_id",
        )
        .bind(["replaced", "twin"].as_slice())
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(told, [("replaced".into(), true), ("twin".into(), false)]);

        // A redeployment keeps the id, and an unpublished scene leaves nothing listed
        // (its row stays, disabled).
        sqlx::query("DELETE FROM content.deployments WHERE entity_id = 'scene-a'")
            .execute(&pool)
            .await
            .unwrap();
        publish("scene-a2", "1,1", &["1,1", "1,2"]).await;
        sqlx::query(
            "UPDATE content.local_entities SET tombstoned_at = now() WHERE entity_id = 'scene-b'",
        )
        .execute(&pool)
        .await
        .unwrap();
        run_once(&pool, DeriveScope::Local, "https://node.example/content")
            .await
            .unwrap();
        let left: Vec<(String, String)> = sqlx::query_as(
            "SELECT id, title FROM explore.place
             WHERE raw->'positions' ?| ARRAY['1,1', '3,1', '3,2'] AND NOT disabled ORDER BY id",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(left, [("same-base".into(), "scene scene-a2".into())]);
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
        let place = |base: &str| super::super::parcel_place_id(base);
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
            row(place(&local_base)).await,
            Some(("content".into(), "local".into()))
        );
        assert_eq!(
            row(place(&gone_base)).await,
            Some(("content".into(), "local".into()))
        );
        assert_eq!(
            row(place(&synced_base)).await,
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
        assert!(row(place(&local_base)).await.is_some());
        assert_eq!(
            row(legacy.clone()).await,
            Some(("content".into(), "local".into())),
            "reclassified, not retired"
        );
        sqlx::query(
            "UPDATE explore.place SET fetched_at = fetched_at - interval '1 day' WHERE id = $1",
        )
        .bind(place(&local_base))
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
        assert!(row(place(&local_base)).await.is_some());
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
        assert_eq!(row(place(&gone_base)).await, None);
        assert!(row(place(&local_base)).await.is_some());

        // the whole-catalogue scope derives the synced scene too
        run_once(&pool, DeriveScope::All, "https://node.example/content")
            .await
            .unwrap();
        assert_eq!(
            row(place(&synced_base)).await,
            Some(("content".into(), "upstream".into()))
        );

        // a mirrored row at a derived id is the mirror's
        sqlx::query("UPDATE explore.place SET raw = raw || '{\"source\": \"mirror\"}'::jsonb, title = 'upstream', origin = 'upstream' WHERE id = $1").bind(place(&local_base)).execute(&pool).await.unwrap();
        run_once(&pool, DeriveScope::Local, "https://node.example/content")
            .await
            .unwrap();
        let title: String = sqlx::query_scalar("SELECT title FROM explore.place WHERE id = $1")
            .bind(place(&local_base))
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

    #[tokio::test]
    async fn scene_wakes_defer_world_pruning_and_rebuilds_spare_unchanged_worlds() {
        let Some(db) = crate::db::scratch::OwnedDatabase::new(
            "world_scene_wake",
            crate::db::scratch::Schema::Full,
            2,
        )
        .await
        else {
            return;
        };
        let pool = &db.pool;
        world(pool, "keep.dcl.eth", None, "unrestricted").await;
        world(pool, "drop.dcl.eth", None, "unrestricted").await;
        scene(pool, "scene1", "1,1", &["1,1"], None).await;
        let mut index = None;
        let first = walk(pool, &mut index, None, true).await.unwrap();
        assert_eq!((first.derived, first.pruned), (3, 0));
        let versions = || {
            sqlx::query_as::<_, (String, String)>(
                "SELECT w.xmin::text, p.xmin::text
                 FROM explore.place_world_local w CROSS JOIN explore.place p
                 WHERE w.id = 'keep.dcl.eth' AND p.base_position = '1,1'",
            )
            .fetch_one(pool)
        };
        let original = versions().await.unwrap();

        sqlx::query("DELETE FROM worlds.world_scenes WHERE world_name = 'drop.dcl.eth'")
            .execute(pool)
            .await
            .unwrap();
        scene(pool, "scene2", "2,2", &["2,2"], None).await;
        let changes = delta(pool, &index).await;
        let wake = walk(pool, &mut index, Some(changes), false).await.unwrap();
        assert_eq!((wake.derived, wake.pruned), (1, 0));
        let full = walk(pool, &mut index, None, false).await.unwrap();
        assert_eq!((full.derived, full.pruned), (3, 1));
        assert_eq!(versions().await.unwrap(), original);

        walk(pool, &mut index, None, true).await.unwrap();
        let rebuilt = versions().await.unwrap();
        assert_eq!(rebuilt.0, original.0);
        assert_ne!(rebuilt.1, original.1);
        db.drop().await;
    }

    #[tokio::test]
    async fn unchanged_worlds_survive_full_and_queued_refreshes_without_a_rewrite() {
        let Some(db) = crate::db::scratch::OwnedDatabase::new(
            "world_noop",
            crate::db::scratch::Schema::Full,
            2,
        )
        .await
        else {
            return;
        };
        let pool = &db.pool;
        let url = "https://node.example/content";
        let name = "keep.dcl.eth";
        world(pool, name, None, "unrestricted").await;
        world(pool, "drop.dcl.eth", None, "unrestricted").await;
        sqlx::query(
            r#"UPDATE worlds.world_scenes SET entity =
            jsonb_set(entity, '{metadata,display}', '{"navmapThumbnail":"map.png"}')
            || '{"content":[{"file":"other","hash":"other"},{"file":"map.png","hash":"map"}]}'"#,
        )
        .execute(pool)
        .await
        .unwrap();
        sqlx::query("UPDATE worlds.worlds SET thumbnail_hash = NULL WHERE name = $1")
            .bind(name)
            .execute(pool)
            .await
            .unwrap();
        let run = || run_once(pool, DeriveScope::Local, url);
        assert_eq!(run().await.unwrap().derived, 2);
        let images: Vec<String> =
            sqlx::query_scalar("SELECT raw->>'image' FROM explore.place_world_local ORDER BY id")
                .fetch_all(pool)
                .await
                .unwrap();
        assert_eq!(
            images,
            [
                format!("{url}/contents/bafythumb"),
                format!("{url}/contents/map")
            ]
        );

        let version = || {
            sqlx::query_scalar::<_, String>(
                "SELECT xmin::text FROM explore.place_world_local WHERE id = $1",
            )
            .bind(name)
            .fetch_one(pool)
        };
        let original = version().await.unwrap();
        sqlx::query("DELETE FROM worlds.world_scenes WHERE world_name = 'drop.dcl.eth'")
            .execute(pool)
            .await
            .unwrap();
        let summary = run().await.unwrap();
        assert_eq!((summary.derived, summary.pruned), (1, 1));
        assert_eq!(version().await.unwrap(), original);

        let mut edit = pool.begin().await.unwrap();
        mark_world_dirty(&mut edit, name).await.unwrap();
        edit.commit().await.unwrap();
        assert_eq!(refresh_queued_worlds(pool, url, None).await.unwrap(), 1);
        assert_eq!(version().await.unwrap(), original);

        sqlx::query("DELETE FROM worlds.world_scenes")
            .execute(pool)
            .await
            .unwrap();
        let summary = run().await.unwrap();
        assert_eq!((summary.derived, summary.pruned), (0, 1));
        db.drop().await;
    }

    /// Rows store absolute images, so a node that changes domain rewrites them
    /// although neither the scene nor the World was deployed again.
    #[tokio::test]
    async fn a_pass_under_a_new_public_url_moves_the_images_of_unchanged_deployments() {
        let Some(db) = crate::db::scratch::OwnedDatabase::new(
            "image_domain",
            crate::db::scratch::Schema::Full,
            2,
        )
        .await
        else {
            return;
        };
        let pool = &db.pool;
        let id = scene(pool, "thumbnailed", "1,1", &["1,1"], None).await;
        sqlx::query(
            r#"UPDATE content.deployments SET entity_metadata = jsonb_set(entity_metadata::jsonb,
                '{v,display,navmapThumbnail}', '"thumb.png"')::json WHERE id = $1"#,
        )
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO content.content_files (deployment, key, content_hash)
             VALUES ($1, 'thumb.png', 'scenethumb')",
        )
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
        world(pool, "world.dcl.eth", None, "unrestricted").await;
        for url in ["https://old.example/content", "https://new.example/content"] {
            run_once(pool, DeriveScope::All, url).await.unwrap();
            let images: Vec<String> = sqlx::query_scalar(
                "SELECT image_url FROM explore.place UNION ALL
                 SELECT image_url FROM explore.place_world_local ORDER BY 1",
            )
            .fetch_all(pool)
            .await
            .unwrap();
            assert_eq!(
                images,
                [
                    format!("{url}/contents/bafythumb"),
                    format!("{url}/contents/scenethumb")
                ]
            );
        }
        db.drop().await;
    }

    /// The moderation flag is a projected column outside raw. An unchanged
    /// entity must not hide a change to that column or trigger a redeploy notice.
    #[tokio::test]
    async fn a_world_highlight_alone_is_written_once_by_either_refresh() {
        let Some(db) = crate::db::scratch::OwnedDatabase::new(
            "world_highlight",
            crate::db::scratch::Schema::Full,
            2,
        )
        .await
        else {
            return;
        };
        let pool = &db.pool;
        let name = "highlight.dcl.eth";
        world(pool, name, None, "unrestricted").await;
        let cfg = notices();
        let read = || {
            sqlx::query_as::<_, (bool, String, Value)>(
                "SELECT highlighted, xmin::text, raw FROM explore.place_world_local WHERE id = $1",
            )
            .bind(name)
            .fetch_one(pool)
        };
        pass(pool, Some(&cfg)).await;
        let (highlighted, original, raw) = read().await.unwrap();
        assert!(!highlighted);
        sqlx::query(
            "INSERT INTO explore.place_moderation (place_id, highlighted, set_by)
             VALUES ($1, true, '0x00000000000000000000000000000000000000aa')",
        )
        .bind(name)
        .execute(pool)
        .await
        .unwrap();
        mark_world_dirty(&mut pool.acquire().await.unwrap(), name)
            .await
            .unwrap();
        assert_eq!(
            refresh_queued_worlds(pool, "/content", Some(&cfg))
                .await
                .unwrap(),
            1
        );
        let (highlighted, edited, same) = read().await.unwrap();
        assert!(highlighted);
        assert_ne!(edited, original);
        assert_eq!(same, raw);
        pass(pool, Some(&cfg)).await;
        assert_eq!(read().await.unwrap().1, edited);

        sqlx::query("DELETE FROM explore.place_moderation WHERE place_id = $1")
            .bind(name)
            .execute(pool)
            .await
            .unwrap();
        pass(pool, Some(&cfg)).await;
        let (highlighted, cleared, same) = read().await.unwrap();
        assert!(!highlighted);
        assert_ne!(cleared, edited);
        assert_eq!(same, raw);
        assert_eq!(queued(pool).await, vec![("new".into(), name.into())]);
        db.drop().await;
    }

    /// A queued deployment must wait from the moment the full pass collects
    /// its projected ids until the stale-row delete has finished using them.
    #[tokio::test]
    async fn a_world_deployed_during_pruning_survives_the_queued_retry() {
        let Some(db) = crate::db::scratch::OwnedDatabase::new(
            "world_prune",
            crate::db::scratch::Schema::Full,
            4,
        )
        .await
        else {
            return;
        };
        let pool = &db.pool;
        world(pool, "old.dcl.eth", None, "unrestricted").await;
        let edited = "edited.dcl.eth";
        world(pool, edited, None, "unrestricted").await;
        pass(pool, None).await;
        sqlx::query("DELETE FROM worlds.world_scenes WHERE world_name = 'old.dcl.eth'")
            .execute(pool)
            .await
            .unwrap();
        sqlx::query("UPDATE worlds.worlds SET title = 'Renamed' WHERE name = $1")
            .bind(edited)
            .execute(pool)
            .await
            .unwrap();

        let hold_row = async |name: &str| {
            let mut tx = pool.begin().await.unwrap();
            let pid: i32 = sqlx::query_scalar(
                "SELECT pg_backend_pid() FROM explore.place_world_local WHERE id = $1 FOR UPDATE",
            )
            .bind(name)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
            (tx, pid)
        };
        let (upsert, upsert_pid) = hold_row(edited).await;
        let (prune, prune_pid) = hold_row("old.dcl.eth").await;
        let full = tokio::spawn({
            let pool = pool.clone();
            async move { pass(&pool, None).await }
        });
        let blocked_by = async |pid: i32| {
            crate::shared::test_wait::until(async || {
                sqlx::query_scalar::<_, bool>(
                    "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)))",
                )
                .bind(pid)
                .fetch_one(pool)
                .await
                .unwrap()
            }).await
        };

        // The current upsert's snapshot cannot see this deployment. If it
        // could refresh before the prune, its projected row would be lost.
        assert!(blocked_by(upsert_pid).await, "upsert did not block");
        let new = "new.dcl.eth";
        world(pool, new, None, "unrestricted").await;
        mark_world_dirty(&mut pool.acquire().await.unwrap(), new)
            .await
            .unwrap();
        let expect_timeout = async || {
            let error = refresh_queued_worlds(pool, "/content", None)
                .await
                .unwrap_err();
            assert_eq!(
                error.as_database_error().unwrap().code().as_deref(),
                Some("55P03")
            );
            // The error can arrive before the refused transaction lets go of the mark.
            sqlx::query(
                "SELECT 1 FROM explore.world_place_updates WHERE world_name = $1 FOR UPDATE",
            )
            .bind(new)
            .execute(pool)
            .await
            .unwrap();
        };
        expect_timeout().await;
        upsert.rollback().await.unwrap();
        assert!(blocked_by(prune_pid).await, "prune did not block");
        expect_timeout().await;
        prune.rollback().await.unwrap();
        assert_eq!(full.await.unwrap().pruned, 1);
        assert_eq!(
            refresh_queued_worlds(pool, "/content", None).await.unwrap(),
            1
        );
        let ids: Vec<String> =
            sqlx::query_scalar("SELECT id FROM explore.place_world_local ORDER BY id")
                .fetch_all(pool)
                .await
                .unwrap();
        assert_eq!(ids, [edited, new]);
        db.drop().await;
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
                .bind(super::super::parcel_place_id("1,1"))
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
        sqlx::query("UPDATE explore.place SET raw = raw - 'entity_id' WHERE id = $1")
            .bind(place("5,5"))
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO explore.place (id, title, base_position, raw) VALUES ('mirrored', 'Mirrored', '9,9', '{\"source\":\"upstream\"}')")
            .execute(&pool)
            .await
            .unwrap();

        let mut listener = sqlx::postgres::PgListener::connect_with(&pool)
            .await
            .unwrap();
        listener.listen("catalyst_jobs").await.unwrap();
        let a = scene(&pool, "bafya", "1,1", &["1,1"], None).await;
        pass(&pool, Some(&cfg)).await;
        assert_eq!(
            queued(&pool).await,
            vec![("new".into(), place("1,1"))],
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
            [("updated".to_string(), place("1,1"))],
            "a redeployment notifies once"
        );

        // A deployment on 6,6 and 5,5 overwrites the old scene based on 5,5.
        let b = scene(&pool, "bafyb", "6,6", &["6,6", "5,5"], None).await;
        supersede(&pool, old, Some(b)).await;
        pass(&pool, Some(&cfg)).await;
        assert_eq!(
            queued(&pool).await[2..],
            [
                ("new".to_string(), place("6,6")),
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
        // One new page, one update, and a replacement whose new page and
        // prune commit separately. Unchanged passes and empty prunes stay quiet.
        sqlx::query("SELECT pg_notify('catalyst_jobs', 'done')")
            .execute(&pool)
            .await
            .unwrap();
        for expected in [crate::shared::notifications::wake::MODERATION; 4]
            .into_iter()
            .chain(["done"])
        {
            let msg = tokio::time::timeout(Duration::from_secs(5), listener.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(msg.payload(), expected);
        }
        drop(listener);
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
        for (entity, base, hours_ago) in [("bafyinvalid", "7,7", 1), ("bafyoldinvalid", "8,8", 48)]
        {
            let id = raw_scene(&pool, entity, scene_meta(base), &[base], hours_ago).await;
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
                (
                    super::super::parcel_place_id("7,7"),
                    "invalid:bafyinvalid".to_string()
                ),
                (
                    "bafyrejected".to_string(),
                    "rejected:bafyrejected".to_string()
                ),
            ]
        );
        // The invalid scene redeployed within the hour is another entity on
        // the same place: its error is not reported again.
        let again = raw_scene(&pool, "bafyinvalidagain", scene_meta("7,7"), &["7,7"], 0).await;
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
        let mut index = None;
        walk(&pool, &mut index, None, false).await.unwrap();
        let broken = scene(&pool, "bafybroken", "4,4", &["4,4"], None).await;
        let bytes = bytes::Bytes::from_static(br#"{"runtimeVersion":"7"}"#);
        let hash = crate::auth::hash_bytes(&bytes);
        storage.store(&hash, bytes).await.unwrap();
        sqlx::query("INSERT INTO content.content_files (deployment, content_hash, key) VALUES ($1, $2, 'scene.json')")
            .bind(broken).bind(&hash).execute(&pool).await.unwrap();
        let path = storage.file_path(&hash).await.unwrap().unwrap();
        tokio::fs::remove_file(&path).await.unwrap();
        tokio::fs::create_dir(&path).await.unwrap();
        assert_deferred_wake(&pool, delta(&pool, &index).await, Some(&storage)).await;
        assert_eq!(queued(&pool).await.len(), 1);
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
        let place = super::super::parcel_place_id;
        assert_eq!(
            queued(&pool).await,
            vec![("new".into(), place("3,3")), ("error".into(), place("4,4"))]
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
