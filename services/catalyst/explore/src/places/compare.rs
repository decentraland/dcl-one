//! What a whole-catalogue derive pass would change, measured before the
//! places mirror is turned off (`catalyst explore compare-places`): the
//! Genesis places [`super::derive`] builds from every active scene
//! deployment, computed in memory, against the mirrored Genesis rows of
//! `explore.place` (`world IS FALSE`, `raw.source` not `content`).
//!
//! Nothing here writes. The derive pass stamps the rows it derives and then
//! deletes every content row it did not stamp, without a volume limit, so the
//! comparison shares only its pure half ([`derive::derive`], the scene walk
//! [`derive::SELECT_SCENES`]) and reads through one
//! `REPEATABLE READ, READ ONLY` transaction (`snapshot`): the scenes and the
//! places come from one instant, and a statement that writes fails with
//! SQLSTATE 25006. The body holds that transaction's connection and never the
//! pool, which every writer of the catalogue takes.
//!
//! The derived side is the pass's own value for a new row, with what the
//! upsert does in SQL applied here (`PR` reads `RP`). Two things the pass
//! adds are left out: the stored `scene.json`, which the job reads for `sdk`
//! and the scene's creator (the deployment's metadata answers both here), and
//! the moderation and ranking overlays, which are keyed by place id and so do
//! not follow a place to its derived id.
//!
//! A derived place is matched to the mirrored row on its base parcel (an
//! enabled row first, then the newest deployment, then the smallest id), and
//! the places left over to a mirrored row that shares a parcel, one to one,
//! reported apart. Fields are compared as stored, after removing differences
//! of representation only: an empty text is no text, wallets compare in
//! lowercase, instants to the millisecond, an image by the content hash
//! after `/contents/` (each catalogue names its own content server),
//! positions as a set (the pass's overlap check and the map read them
//! without order; the pairs that cover the same parcels in another stored
//! order are counted apart, `order_only`), categories as a set without `poi`
//! and `featured` (neither comes from the pass). The rules by which the legacy service (the old places service the
//! mirror copies) builds a field are not applied to the derived side: those
//! differences are the evidence. They are counted instead, as the differing
//! rows whose mirrored value is what the legacy rule gives for the same scene
//! (`following_legacy_rule`).

use std::collections::{BTreeMap, HashMap, HashSet};

use anyhow::Result;
use chrono::{NaiveDateTime, SecondsFormat};
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool, Postgres, Row, Transaction};

use super::derive::{self, DerivedPlace};

pub const DEFAULT_SAMPLES: usize = 5;
pub const MAX_SAMPLES: usize = 100;
/// A sampled text is cut to this many characters and a list to
/// [`SAMPLE_ITEMS`]: a scene can cover hundreds of parcels.
const SAMPLE_CHARS: usize = 200;
const SAMPLE_ITEMS: usize = 20;

/// The mirrored Genesis places, by the keys the comparison reads: the whole
/// `raw` of some twenty thousand rows stays in the database.
const SELECT_MIRRORED: &str = r#"
    SELECT id, base_position, title, description, content_rating, categories,
           deployed_at, disabled,
           raw->'positions'       AS positions,
           raw->>'owner'          AS owner,
           raw->>'creator_address' AS creator_address,
           raw->>'contact_name'   AS contact_name,
           raw->>'image'          AS image,
           raw->>'sdk'            AS sdk
    FROM explore.place
    WHERE world IS FALSE AND raw->>'source' IS DISTINCT FROM 'content'
    ORDER BY id
"#;

const POSITIONS: &str = "positions";
const IMAGE: &str = "image";

/// Reported beside the image's `following_legacy_rule`: that count is not an
/// equality with a value built here.
const IMAGE_RULE_NOTE: &str = "a scene with no navmap thumbnail derives no image, and the legacy service stores a generated map image for it; that image's URL is not rebuilt here, so a pair follows the rule when the derived image is none and the mirrored one is not a content file";

struct Field {
    name: &'static str,
    /// Why every row may differ, for a difference known before the run.
    expected: Option<&'static str>,
    /// Whether [`legacy_values`] answers the field, or for the image
    /// [`follows_legacy_image`].
    legacy_rule: bool,
}

/// The compared fields, in the order [`derived_values`], [`legacy_values`]
/// and [`mirrored_values`] answer them.
const FIELDS: [Field; 13] = [
    Field {
        name: "title",
        expected: None,
        legacy_rule: true,
    },
    Field {
        name: "description",
        expected: None,
        legacy_rule: true,
    },
    Field {
        name: POSITIONS,
        expected: None,
        legacy_rule: true,
    },
    Field {
        name: "base_position",
        expected: None,
        legacy_rule: true,
    },
    Field {
        name: "owner",
        expected: Some(
            "a derived place stores the signed deployer; the legacy service stores the scene metadata's owner",
        ),
        legacy_rule: true,
    },
    Field {
        name: "creator_address",
        expected: Some(
            "a derived place stores the signed deployer; the legacy service stores the creator the scene names",
        ),
        legacy_rule: true,
    },
    Field {
        name: "contact_name",
        expected: None,
        legacy_rule: true,
    },
    Field {
        name: "content_rating",
        expected: None,
        legacy_rule: true,
    },
    Field {
        name: "categories",
        expected: None,
        legacy_rule: false,
    },
    Field {
        name: IMAGE,
        expected: None,
        legacy_rule: true,
    },
    Field {
        name: "sdk",
        expected: None,
        legacy_rule: false,
    },
    Field {
        name: "deployed_at",
        expected: None,
        legacy_rule: false,
    },
    Field {
        name: "disabled",
        expected: None,
        legacy_rule: false,
    },
];

/// What differs by construction and is not compared row by row.
const NOT_COMPARED: [(&str, &str); 5] = [
    (
        "id",
        "a derived place is keyed by its base parcel; a mirrored row carries the legacy service's id",
    ),
    (
        "likes, dislikes, favorites, like_rate, like_score, user_visits",
        "counters and rates the legacy service aggregates; a derived place starts from this node's own",
    ),
    (
        "highlighted, highlighted_image, ranking, exclude_from_ranking, the poi and featured categories",
        "curation, decided outside the scene deployment",
    ),
    (
        "created_at, updated_at",
        "a derived place takes both from the deployment",
    ),
    (
        "world",
        "only Genesis rows are read; a world is listed from this node's worlds, not from the scene walk",
    ),
];

#[derive(Debug, Default, Serialize, PartialEq, Eq)]
pub struct Totals {
    /// Active scene deployments read.
    pub scenes: u64,
    /// Of those, the deployments no place is derived from (no scene block or
    /// no base parcel).
    pub scenes_without_a_place: u64,
    /// Places the pass would hold: one per base parcel.
    pub derived: u64,
    pub mirrored: u64,
    /// Matched on the base parcel.
    pub matched: u64,
    pub matched_by_overlap: u64,
    pub only_derived: u64,
    pub only_mirrored: u64,
    /// Of `only_mirrored`, the rows the mirror holds disabled.
    pub only_mirrored_disabled: u64,
}

#[derive(Debug, Serialize)]
pub struct Sample {
    pub base_position: String,
    pub entity_id: String,
    pub mirrored_id: String,
    pub derived: Value,
    pub mirrored: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub following_legacy_rule: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct FieldReport {
    pub expected_to_differ: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<&'static str>,
    /// Matched rows whose two values differ.
    pub differing: u64,
    /// Of `differing`, the rows whose mirrored value is the one the legacy
    /// rule gives for the same scene; absent for a field with no such rule.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub following_legacy_rule: Option<u64>,
    /// How `following_legacy_rule` is decided, where it is not an equality
    /// with the legacy rule's value.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub legacy_rule_note: Option<&'static str>,
    /// Positions only. Matched rows that cover the same parcels and store
    /// them differently (another order, or a parcel repeated): none of them
    /// is in `differing`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub order_only: Option<u64>,
    /// The rows no legacy rule accounts for come first.
    pub samples: Vec<Sample>,
}

#[derive(Debug, Serialize)]
pub struct OverlapSample {
    pub base_position: String,
    pub entity_id: String,
    pub mirrored_id: String,
    pub mirrored_base_position: String,
    pub shared_parcels: u64,
}

#[derive(Debug, Serialize)]
pub struct Overlap {
    pub count: u64,
    pub fields: BTreeMap<&'static str, FieldReport>,
    pub samples: Vec<OverlapSample>,
}

#[derive(Debug, Serialize)]
pub struct Unmatched {
    pub base_position: String,
    pub id: String,
    /// The deployment, on the derived side.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entity_id: Option<String>,
    pub title: Value,
    /// On the mirrored side.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disabled: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct NotCompared {
    pub fields: &'static str,
    pub reason: &'static str,
}

#[derive(Debug, Serialize)]
pub struct Report {
    pub totals: Totals,
    /// Per field, over the places matched on their base parcel.
    pub fields: BTreeMap<&'static str, FieldReport>,
    /// The places matched only by a shared parcel, compared apart.
    pub matched_by_overlap: Overlap,
    pub only_derived: Vec<Unmatched>,
    pub only_mirrored: Vec<Unmatched>,
    pub not_compared: Vec<NotCompared>,
}

/// One place of the would-be pass.
struct Derived {
    place: DerivedPlace,
    entity_id: String,
    thumbnail_hash: Option<String>,
    /// The legacy service's value of each field for this scene, where it has
    /// a rule ([`legacy_values`]).
    legacy: Vec<Option<Value>>,
}

struct Mirrored {
    id: String,
    base_position: String,
    title: Option<String>,
    description: Option<String>,
    content_rating: Option<String>,
    categories: Vec<String>,
    deployed_at: Option<NaiveDateTime>,
    disabled: bool,
    positions: Vec<String>,
    owner: Option<String>,
    creator_address: Option<String>,
    contact_name: Option<String>,
    image: Option<String>,
    sdk: Option<String>,
}

/// The only handle the comparison reads through: a statement that writes
/// fails in it (SQLSTATE 25006), and every read sees one instant.
async fn snapshot(pool: &PgPool) -> sqlx::Result<Transaction<'static, Postgres>> {
    let mut tx = pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        .execute(&mut *tx)
        .await?;
    Ok(tx)
}

/// Compares the whole-catalogue derive pass with the mirrored Genesis places,
/// whatever scope the node's job runs with, and keeps `samples` rows of each
/// difference. Writes nothing.
pub async fn run(pool: &PgPool, samples: usize) -> Result<Report> {
    let mut tx = snapshot(pool).await?;
    let report = compare(&mut tx, samples.min(MAX_SAMPLES)).await;
    finish(tx, report).await
}

/// Ends the snapshot. A failed comparison is the error returned: what failed
/// it (a lost connection) can fail the rollback too, and the transaction is
/// read-only, so dropping it unfinished rolls it back.
async fn finish(tx: Transaction<'static, Postgres>, report: Result<Report>) -> Result<Report> {
    let report = report?;
    tx.rollback().await?;
    Ok(report)
}

async fn compare(conn: &mut PgConnection, samples: usize) -> Result<Report> {
    let mut totals = Totals::default();
    let derived = derived_places(conn, &mut totals).await?;
    let mirrored = mirrored_places(conn).await?;
    totals.derived = count(derived.len());
    totals.mirrored = count(mirrored.len());

    // The base parcel names at most one derived place; of several mirrored
    // rows on one, the listed one is the enabled, newest.
    let mut by_base: HashMap<&str, usize> = HashMap::new();
    for (i, row) in mirrored.iter().enumerate() {
        by_base
            .entry(row.base_position.as_str())
            .and_modify(|held| {
                if preferred(row, &mirrored[*held]) {
                    *held = i;
                }
            })
            .or_insert(i);
    }
    let mut taken = vec![false; mirrored.len()];
    let mut pairs = Vec::new();
    let mut left = Vec::new();
    for (d, place) in derived.iter().enumerate() {
        match by_base.get(place.place.base_position.as_str()) {
            Some(&m) => {
                taken[m] = true;
                pairs.push((d, m));
            }
            None => left.push(d),
        }
    }

    // What is left on each side, by a shared parcel: the row sharing the
    // most, then as above.
    let mut by_parcel: HashMap<&str, Vec<usize>> = HashMap::new();
    for (i, row) in mirrored.iter().enumerate() {
        if taken[i] {
            continue;
        }
        let parcels: HashSet<&str> = row
            .positions
            .iter()
            .map(String::as_str)
            .chain([row.base_position.as_str()])
            .collect();
        for parcel in parcels {
            by_parcel.entry(parcel).or_default().push(i);
        }
    }
    let mut overlaps = Vec::new();
    let mut only_derived = Vec::new();
    for d in left {
        let mut shared: HashMap<usize, u64> = HashMap::new();
        let parcels: HashSet<String> = positions_of(&derived[d].place).into_iter().collect();
        for parcel in &parcels {
            for &m in by_parcel.get(parcel.as_str()).into_iter().flatten() {
                if !taken[m] {
                    *shared.entry(m).or_default() += 1;
                }
            }
        }
        let best = shared.into_iter().reduce(|best, other| {
            let wins = other.1 > best.1
                || (other.1 == best.1 && preferred(&mirrored[other.0], &mirrored[best.0]));
            if wins { other } else { best }
        });
        match best {
            Some((m, n)) => {
                taken[m] = true;
                overlaps.push((d, m, n));
            }
            None => only_derived.push(d),
        }
    }
    let only_mirrored: Vec<&Mirrored> = mirrored
        .iter()
        .zip(&taken)
        .filter(|(_, taken)| !**taken)
        .map(|(row, _)| row)
        .collect();

    totals.matched = count(pairs.len());
    totals.matched_by_overlap = count(overlaps.len());
    totals.only_derived = count(only_derived.len());
    totals.only_mirrored = count(only_mirrored.len());
    totals.only_mirrored_disabled = count(only_mirrored.iter().filter(|r| r.disabled).count());

    let overlap_pairs: Vec<(usize, usize)> = overlaps.iter().map(|&(d, m, _)| (d, m)).collect();
    Ok(Report {
        totals,
        fields: field_reports(&derived, &mirrored, &pairs, samples),
        matched_by_overlap: Overlap {
            count: count(overlaps.len()),
            fields: field_reports(&derived, &mirrored, &overlap_pairs, samples),
            samples: overlaps
                .iter()
                .take(samples)
                .map(|&(d, m, shared)| OverlapSample {
                    base_position: derived[d].place.base_position.clone(),
                    entity_id: derived[d].entity_id.clone(),
                    mirrored_id: mirrored[m].id.clone(),
                    mirrored_base_position: mirrored[m].base_position.clone(),
                    shared_parcels: shared,
                })
                .collect(),
        },
        only_derived: only_derived
            .iter()
            .take(samples)
            .map(|&d| Unmatched {
                base_position: derived[d].place.base_position.clone(),
                id: derived[d].place.id.clone(),
                entity_id: Some(derived[d].entity_id.clone()),
                title: clip(&json!(derived[d].place.title)),
                disabled: None,
            })
            .collect(),
        only_mirrored: only_mirrored
            .iter()
            .take(samples)
            .map(|row| Unmatched {
                base_position: row.base_position.clone(),
                id: row.id.clone(),
                entity_id: None,
                title: clip(&text(row.title.as_deref())),
                disabled: Some(row.disabled),
            })
            .collect(),
        not_compared: NOT_COMPARED
            .iter()
            .map(|&(fields, reason)| NotCompared { fields, reason })
            .collect(),
    })
}

/// Whether `a` is the row a base parcel answers before `b`: the enabled one,
/// then the newest deployment, then the smallest id.
fn preferred(a: &Mirrored, b: &Mirrored) -> bool {
    (!a.disabled, a.deployed_at, std::cmp::Reverse(&a.id))
        > (!b.disabled, b.deployed_at, std::cmp::Reverse(&b.id))
}

fn count(n: usize) -> u64 {
    u64::try_from(n).unwrap_or(u64::MAX)
}

/// The scene walk of [`DeriveScope::All`](derive::DeriveScope::All), decoded
/// as the pass decodes it, into the places it would hold: a later deployment
/// on a base parcel replaces an earlier one, as its upsert does. Ordered by
/// base parcel, so a report's samples are the same from run to run.
async fn derived_places(conn: &mut PgConnection, totals: &mut Totals) -> Result<Vec<Derived>> {
    let mut places: HashMap<String, Derived> = HashMap::new();
    let mut last_id = derive::BEFORE_FIRST_SCENE;
    loop {
        let rows = sqlx::query(derive::SELECT_SCENES)
            .bind(derive::PAGE)
            .bind(last_id)
            .bind(false)
            .fetch_all(&mut *conn)
            .await?;
        let fetched = crate::casts::len_i64(rows.len());
        for row in &rows {
            last_id = row.try_get("id")?;
            totals.scenes += 1;
            let deployer: String = row.try_get("deployer_address").unwrap_or_default();
            let pointers: Vec<String> = row.try_get("entity_pointers").unwrap_or_default();
            let deployed_at: Option<NaiveDateTime> = row.try_get("deployed_at").unwrap_or(None);
            let meta: Value = row.try_get("meta").unwrap_or(Value::Null);
            let local: bool = row.try_get("local").unwrap_or(false);
            let thumbnail_hash: Option<String> = row.try_get("thumbnail_hash").unwrap_or(None);
            // The image is compared by its hash, so the content URL is left empty.
            let Some(place) = derive::derive(
                &deployer,
                &pointers,
                deployed_at,
                &meta,
                thumbnail_hash.as_deref(),
                "",
                local,
            ) else {
                totals.scenes_without_a_place += 1;
                continue;
            };
            let legacy = legacy_values(&meta, &pointers, &place);
            places.insert(
                place.id.clone(),
                Derived {
                    place,
                    entity_id: row.try_get("entity_id")?,
                    thumbnail_hash,
                    legacy,
                },
            );
        }
        if fetched < derive::PAGE {
            break;
        }
    }
    let mut places: Vec<Derived> = places.into_values().collect();
    places.sort_by(|a, b| a.place.base_position.cmp(&b.place.base_position));
    Ok(places)
}

async fn mirrored_places(conn: &mut PgConnection) -> Result<Vec<Mirrored>> {
    sqlx::query(SELECT_MIRRORED)
        .fetch_all(&mut *conn)
        .await?
        .iter()
        .map(|row| {
            Ok(Mirrored {
                id: row.try_get("id")?,
                base_position: row.try_get("base_position")?,
                title: row.try_get("title")?,
                description: row.try_get("description")?,
                content_rating: row.try_get("content_rating")?,
                categories: row.try_get("categories")?,
                deployed_at: row.try_get("deployed_at")?,
                disabled: row.try_get("disabled")?,
                positions: strings(row.try_get::<Option<Value>, _>("positions")?.as_ref()),
                owner: row.try_get("owner")?,
                creator_address: row.try_get("creator_address")?,
                contact_name: row.try_get("contact_name")?,
                image: row.try_get("image")?,
                sdk: row.try_get("sdk")?,
            })
        })
        .collect()
}

fn strings(v: Option<&Value>) -> Vec<String> {
    v.and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn positions_of(place: &DerivedPlace) -> Vec<String> {
    strings(place.raw.get("positions"))
}

/// A text as compared: an empty one is none.
fn text(s: Option<&str>) -> Value {
    match s {
        Some(s) if !s.is_empty() => json!(s),
        _ => Value::Null,
    }
}

fn wallet(s: Option<&str>) -> Value {
    text(s.map(str::to_lowercase).as_deref())
}

fn instant(at: Option<NaiveDateTime>) -> Value {
    json!(at.map(|at| at.and_utc().to_rfc3339_opts(SecondsFormat::Millis, true)))
}

/// The creator's categories as a set: `poi` and `featured` are applied to a
/// derived row after the pass and by an operator.
fn categories(list: &[String]) -> Value {
    let mut list: Vec<&str> = list
        .iter()
        .map(String::as_str)
        .filter(|c| !matches!(*c, "poi" | "featured"))
        .collect();
    list.sort_unstable();
    list.dedup();
    json!(list)
}

/// The parcels a place covers, as a set: the pass's overlap check and the
/// map read them without order.
fn parcels(list: &[String]) -> Value {
    let mut list: Vec<&str> = list.iter().map(String::as_str).collect();
    list.sort_unstable();
    list.dedup();
    json!(list)
}

/// The content hash an image URL ends in, when it names a content file.
fn content_hash(url: &str) -> Option<&str> {
    url.rsplit_once("/contents/")
        .map(|(_, hash)| hash)
        .filter(|hash| !hash.is_empty())
}

/// The content hash an image URL ends in; any other image is itself.
fn image(url: Option<&str>) -> Value {
    let url = url.filter(|u| !u.is_empty());
    match url.and_then(content_hash) {
        Some(hash) => json!(hash),
        None => json!(url),
    }
}

/// Whether a differing image is the legacy service's for the same scene
/// ([`IMAGE_RULE_NOTE`]): the scene has no thumbnail and the mirrored image is
/// not a content file, which would be a thumbnail the scene no longer has.
fn follows_legacy_image(d: &Derived, m: &Mirrored) -> bool {
    d.thumbnail_hash.is_none()
        && m.image
            .as_deref()
            .is_some_and(|url| !url.is_empty() && content_hash(url).is_none())
}

fn derived_values(d: &Derived) -> Vec<Value> {
    let p = &d.place;
    let raw = |key: &str| p.raw.get(key).and_then(Value::as_str);
    vec![
        text(p.title.as_deref()),
        text(p.description.as_deref()),
        parcels(&positions_of(p)),
        json!(p.base_position),
        wallet(raw("owner")),
        wallet(p.creator_address.as_deref()),
        text(raw("contact_name")),
        // as the upsert stores the pending rating
        text(
            p.content_rating
                .as_deref()
                .map(|r| if r == "PR" { "RP" } else { r }),
        ),
        categories(&strings(p.raw.get("categories"))),
        text(d.thumbnail_hash.as_deref()),
        text(raw("sdk")),
        instant(p.deployed_at),
        json!(false),
    ]
}

fn mirrored_values(m: &Mirrored) -> Vec<Value> {
    vec![
        text(m.title.as_deref()),
        text(m.description.as_deref()),
        parcels(&m.positions),
        json!(m.base_position),
        wallet(m.owner.as_deref()),
        wallet(m.creator_address.as_deref()),
        text(m.contact_name.as_deref()),
        text(m.content_rating.as_deref()),
        categories(&m.categories),
        image(m.image.as_deref()),
        text(m.sdk.as_deref()),
        instant(m.deployed_at),
        json!(m.disabled),
    ]
}

/// The first `units` UTF-16 code units of `s`, as the legacy service's
/// `slice` cuts a title, never inside a character.
fn utf16_prefix(s: &str, units: usize) -> &str {
    let mut used = 0;
    for (at, c) in s.char_indices() {
        used += c.len_utf16();
        if used > units {
            return &s[..at];
        }
    }
    s
}

/// What the legacy service stores for the same scene, per field of
/// [`FIELDS`], where it follows a rule this module can evaluate: the title cut
/// to 50 characters or `Untitled`, the description with its markup stripped,
/// the deployment's pointers sorted (compared as the set they are), the base
/// parcel the scene names or else the first sorted pointer, the metadata's owner, the scene's creator, the
/// contact name unless it is the template's `author-name`, and the scene's
/// rating in the stored codes (`E` reads `T`, `M` reads `A`, anything else
/// unknown is pending). The image's rule reads the mirrored row
/// ([`follows_legacy_image`]) and has no value here.
fn legacy_values(meta: &Value, pointers: &[String], place: &DerivedPlace) -> Vec<Option<Value>> {
    let m = meta.get("v").unwrap_or(meta);
    // a JavaScript `||`: an empty or absent string is none
    fn truthy(v: Option<&Value>) -> Option<&str> {
        v.and_then(Value::as_str).filter(|s| !s.is_empty())
    }
    let display = m.get("display");
    let title = truthy(display.and_then(|d| d.get("title")));
    let description = truthy(display.and_then(|d| d.get("description")));
    let mut positions = pointers.to_vec();
    positions.sort_unstable();
    let base = truthy(m.get("scene").and_then(|s| s.get("base")))
        .map(str::to_string)
        .or_else(|| positions.first().cloned());
    let contact_name = truthy(m.get("contact").and_then(|c| c.get("name")))
        .filter(|name| name.trim() != "author-name");
    let rating = match truthy(m.get("policy").and_then(|p| p.get("contentRating"))) {
        Some("E") => "T",
        Some("M") => "A",
        Some(code @ ("T" | "A" | "R")) => code,
        _ => "RP",
    };
    vec![
        Some(json!(title.map_or("Untitled", |t| utf16_prefix(t, 50)))),
        Some(text(
            description
                .map(crate::sanitize::sanitize_markup_description)
                .as_deref(),
        )),
        Some(parcels(&positions)),
        Some(json!(base)),
        Some(wallet(truthy(m.get("owner")))),
        Some(wallet(
            place.raw.get("metadata_creator").and_then(Value::as_str),
        )),
        Some(text(contact_name)),
        Some(json!(rating)),
        None,
        None,
        None,
        None,
        None,
    ]
}

/// A sampled value, cut to a size a terminal and a ticket can carry.
fn clip(v: &Value) -> Value {
    match v {
        Value::String(s) if s.chars().count() > SAMPLE_CHARS => {
            let mut cut: String = s.chars().take(SAMPLE_CHARS).collect();
            cut.push('…');
            json!(cut)
        }
        Value::Array(items) if items.len() > SAMPLE_ITEMS => {
            let mut cut: Vec<Value> = items.iter().take(SAMPLE_ITEMS).map(clip).collect();
            cut.push(json!(format!("… {} more", items.len() - SAMPLE_ITEMS)));
            Value::Array(cut)
        }
        Value::Array(items) => Value::Array(items.iter().map(clip).collect()),
        other => other.clone(),
    }
}

fn field_reports(
    derived: &[Derived],
    mirrored: &[Mirrored],
    pairs: &[(usize, usize)],
    samples: usize,
) -> BTreeMap<&'static str, FieldReport> {
    struct Tally {
        differing: u64,
        following: u64,
        order_only: u64,
        unexplained: Vec<Sample>,
        explained: Vec<Sample>,
    }
    let mut tallies: Vec<Tally> = FIELDS
        .iter()
        .map(|_| Tally {
            differing: 0,
            following: 0,
            order_only: 0,
            unexplained: Vec::new(),
            explained: Vec::new(),
        })
        .collect();
    for &(d, m) in pairs {
        let (d, m) = (&derived[d], &mirrored[m]);
        let ours = derived_values(d);
        let theirs = mirrored_values(m);
        for (i, (field, tally)) in FIELDS.iter().zip(&mut tallies).enumerate() {
            let follows = if field.name == IMAGE {
                Some(follows_legacy_image(d, m))
            } else {
                d.legacy[i].as_ref().map(|legacy| *legacy == theirs[i])
            };
            if ours[i] == theirs[i] {
                if field.name == POSITIONS && positions_of(&d.place) != m.positions {
                    tally.order_only += 1;
                }
                continue;
            }
            tally.differing += 1;
            let follows_rule = follows.unwrap_or(false);
            tally.following += u64::from(follows_rule);
            let kept = if follows_rule {
                &mut tally.explained
            } else {
                &mut tally.unexplained
            };
            if kept.len() < samples {
                kept.push(Sample {
                    base_position: d.place.base_position.clone(),
                    entity_id: d.entity_id.clone(),
                    mirrored_id: m.id.clone(),
                    derived: clip(&ours[i]),
                    mirrored: clip(&theirs[i]),
                    following_legacy_rule: follows,
                });
            }
        }
    }
    FIELDS
        .iter()
        .zip(tallies)
        .map(|(field, mut tally)| {
            tally.unexplained.append(&mut tally.explained);
            tally.unexplained.truncate(samples);
            (
                field.name,
                FieldReport {
                    expected_to_differ: field.expected.is_some(),
                    reason: field.expected,
                    differing: tally.differing,
                    following_legacy_rule: field.legacy_rule.then_some(tally.following),
                    legacy_rule_note: (field.name == IMAGE).then_some(IMAGE_RULE_NOTE),
                    order_only: (field.name == POSITIONS).then_some(tally.order_only),
                    samples: tally.unexplained,
                },
            )
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::places::mirror;

    const DEPLOYER: &str = "0xAbCdEf0000000000000000000000000000000001";
    const AT: &str = "2026-03-01T10:00:00.000Z";

    fn metadata(parcels: &[&str], title: &str) -> Value {
        json!({ "v": {
            "scene": { "base": parcels[0], "parcels": parcels },
            "display": { "title": title },
            "policy": { "contentRating": "T" },
            "runtimeVersion": "7",
            "tags": ["art"],
        } })
    }

    /// An active scene deployment on `pointers`, signed by [`DEPLOYER`] at [`AT`].
    async fn scene(pool: &PgPool, entity_id: &str, pointers: &[&str], meta: &Value) -> i32 {
        sqlx::query_scalar(
            "INSERT INTO content.deployments (deployer_address, version, entity_type, entity_id, entity_metadata,
                 entity_timestamp, entity_pointers, local_timestamp, auth_chain)
             VALUES ($1, 'v3', 'scene', $2, $3::json, '2026-03-01 10:00:00', $4, timezone('UTC', now()), '[]')
             RETURNING id",
        )
        .bind(DEPLOYER)
        .bind(entity_id)
        .bind(meta.to_string())
        .bind(pointers.iter().map(|p| p.to_string()).collect::<Vec<_>>())
        .fetch_one(pool)
        .await
        .unwrap()
    }

    /// The upstream document of a place that agrees with [`metadata`]'s scene
    /// on every compared field.
    fn upstream(id: &str, positions: &[&str], title: &str) -> Value {
        json!({
            "id": id,
            "title": title,
            "description": null,
            "base_position": positions[0],
            "positions": positions,
            "owner": DEPLOYER,
            "creator_address": DEPLOYER.to_lowercase(),
            "content_rating": "T",
            "categories": ["art", "poi"],
            "sdk": "7",
            "likes": 12,
            "deployed_at": AT,
            "disabled": false,
            "world": false,
        })
    }

    async fn mirror_rows(pool: &PgPool, documents: &[Value]) {
        let rows: Vec<mirror::MirrorRow> = documents
            .iter()
            .map(|d| mirror::extract_place(d).unwrap())
            .collect();
        mirror::upsert_rows(pool, &rows).await.unwrap();
    }

    /// Every column of every catalogue row, `fetched_at` among them: the
    /// derive pass stamps it before it prunes.
    async fn catalogue(pool: &PgPool) -> (i64, Option<String>) {
        sqlx::query_as(
            "SELECT count(*), md5(string_agg(p::text, E'\\n' ORDER BY p.id)) FROM explore.place p",
        )
        .fetch_one(pool)
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn a_run_reports_the_differences_and_leaves_the_catalogue_as_it_was() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let long_title = "A title of sixty characters, ten more than upstream keeps ok";
        assert_eq!(long_title.chars().count(), 60);

        // an exact match, thumbnail included; of two deployments on a base
        // parcel the later one is the place
        scene(
            &pool,
            "bafyearlier",
            &["10,10"],
            &metadata(&["10,10"], "Earlier plaza"),
        )
        .await;
        let mut exact = metadata(&["10,10", "10,11"], "Plaza");
        exact["v"]["display"]["navmapThumbnail"] = json!("thumb.png");
        let exact_deployment = scene(&pool, "bafyexact", &["10,10", "10,11"], &exact).await;
        sqlx::query(
            "INSERT INTO content.content_files (deployment, content_hash, key) VALUES ($1, 'bafkreithumbexample', 'thumb.png')",
        )
        .bind(exact_deployment)
        .execute(&pool)
        .await
        .unwrap();
        let mut exact_row = upstream("mirrored-10,10", &["10,10", "10,11"], "Plaza");
        exact_row["image"] = json!("https://peer.example/content/contents/bafkreithumbexample");

        // two titles: one upstream cut to 50 characters, one it never held
        scene(
            &pool,
            "bafylong",
            &["20,20"],
            &metadata(&["20,20"], long_title),
        )
        .await;
        let mut renamed = metadata(&["21,20"], "New name");
        renamed["v"]["owner"] = json!("0x00000000000000000000000000000000000000AA");
        scene(&pool, "bafyrenamed", &["21,20"], &renamed).await;
        let mut renamed_row = upstream("mirrored-21,20", &["21,20"], "Old name");
        renamed_row["owner"] = json!("0x00000000000000000000000000000000000000aa");

        // two positions: one upstream stores in another order, which covers
        // the same parcels, and one it lists a parcel short
        scene(&pool, "bafyorder", &["50,51", "50,50"], &{
            let mut m = metadata(&["50,51", "50,50"], "Order");
            m["v"]["scene"]["base"] = json!("50,50");
            m
        })
        .await;
        scene(
            &pool,
            "bafygrown",
            &["60,60", "60,61"],
            &metadata(&["60,60", "60,61"], "Grown"),
        )
        .await;

        // three images: no thumbnail against upstream's generated map image,
        // a thumbnail upstream holds another file for, and no thumbnail
        // against a content file upstream still holds
        scene(&pool, "bafybare", &["90,90"], &metadata(&["90,90"], "Bare")).await;
        let mut bare_row = upstream("mirrored-90,90", &["90,90"], "Bare");
        bare_row["image"] = json!("https://map.example/parcels/90/90/map.png");
        let mut rethumbed = metadata(&["91,90"], "Rethumbed");
        rethumbed["v"]["display"]["navmapThumbnail"] = json!("thumb.png");
        let rethumbed_deployment = scene(&pool, "bafyrethumbed", &["91,90"], &rethumbed).await;
        sqlx::query(
            "INSERT INTO content.content_files (deployment, content_hash, key) VALUES ($1, 'bafkreinewexample', 'thumb.png')",
        )
        .bind(rethumbed_deployment)
        .execute(&pool)
        .await
        .unwrap();
        let mut rethumbed_row = upstream("mirrored-91,90", &["91,90"], "Rethumbed");
        rethumbed_row["image"] = json!("https://peer.example/content/contents/bafkreioldexample");
        scene(
            &pool,
            "bafyunthumbed",
            &["92,90"],
            &metadata(&["92,90"], "Unthumbed"),
        )
        .await;
        let mut unthumbed_row = upstream("mirrored-92,90", &["92,90"], "Unthumbed");
        unthumbed_row["image"] = json!("https://peer.example/content/contents/bafkreigoneexample");

        // only derived: the row this node already derived from it is no mirrored row
        scene(
            &pool,
            "bafyalone",
            &["40,40"],
            &metadata(&["40,40"], "Alone"),
        )
        .await;
        sqlx::query(
            "INSERT INTO explore.place (id, base_position, title, raw, origin) VALUES ($1, '40,40', 'Alone', $2, 'local')",
        )
        .bind(crate::places::parcel_place_id("40,40"))
        .bind(json!({ "source": "content", "local": true, "positions": ["40,40"] }))
        .execute(&pool)
        .await
        .unwrap();

        // matched by a shared parcel alone
        scene(
            &pool,
            "bafymoved",
            &["70,70", "70,71"],
            &metadata(&["70,70", "70,71"], "Moved"),
        )
        .await;

        // a deployment that names no scene derives nothing
        scene(
            &pool,
            "bafybroken",
            &["80,80"],
            &json!({ "v": { "display": { "title": "Broken" } } }),
        )
        .await;

        let mut disabled = upstream("mirrored-31,30", &["31,30"], "Gone");
        disabled["disabled"] = json!(true);
        // disabled rows on a matched base parcel, newer and on either side of
        // the enabled row's id: the enabled one is still the match
        let stale = |id: &str| {
            let mut row = upstream(id, &["20,20"], "Replaced");
            row["disabled"] = json!(true);
            row["deployed_at"] = json!("2026-04-01T10:00:00.000Z");
            row
        };
        mirror_rows(
            &pool,
            &[
                exact_row,
                upstream("mirrored-20,20", &["20,20"], &long_title[..50]),
                renamed_row,
                upstream("mirrored-50,50", &["50,50", "50,51"], "Order"),
                upstream("mirrored-60,60", &["60,60"], "Grown"),
                upstream("mirrored-70,71", &["70,71", "70,72"], "Moved"),
                bare_row,
                rethumbed_row,
                unthumbed_row,
                // only mirrored, one of them disabled
                upstream("mirrored-30,30", &["30,30"], "Upstream only"),
                disabled,
                stale("archived-20,20"),
                stale("retired-20,20"),
            ],
        )
        .await;
        // a world on a compared parcel is not a Genesis place
        sqlx::query("INSERT INTO explore.place (id, base_position, title, raw) VALUES ('a-world', '10,10', 'World', $1)")
            .bind(json!({ "world": true, "world_name": "example.dcl.eth", "positions": ["10,10"] }))
            .execute(&pool)
            .await
            .unwrap();

        let before = catalogue(&pool).await;
        assert_eq!(before.0, 15);
        let report = serde_json::to_value(run(&pool, 5).await.unwrap()).unwrap();
        assert_eq!(catalogue(&pool).await, before);

        assert_eq!(
            report["totals"],
            json!({
                "scenes": 12,
                "scenes_without_a_place": 1,
                "derived": 10,
                "mirrored": 13,
                "matched": 8,
                "matched_by_overlap": 1,
                "only_derived": 1,
                "only_mirrored": 4,
                "only_mirrored_disabled": 3,
            })
        );

        // the difference no legacy rule accounts for is sampled first
        let title = &report["fields"]["title"];
        assert_eq!(title["expected_to_differ"], false);
        assert_eq!(
            (&title["differing"], &title["following_legacy_rule"]),
            (&json!(2), &json!(1))
        );
        assert_eq!(
            title["samples"],
            json!([
                {
                    "base_position": "21,20", "entity_id": "bafyrenamed", "mirrored_id": "mirrored-21,20",
                    "derived": "New name", "mirrored": "Old name", "following_legacy_rule": false,
                },
                {
                    "base_position": "20,20", "entity_id": "bafylong", "mirrored_id": "mirrored-20,20",
                    "derived": long_title, "mirrored": &long_title[..50], "following_legacy_rule": true,
                },
            ])
        );
        let positions = &report["fields"]["positions"];
        // the same parcels in another order are no difference of coverage
        assert_eq!(
            (
                &positions["differing"],
                &positions["following_legacy_rule"],
                &positions["order_only"]
            ),
            (&json!(1), &json!(0), &json!(1))
        );
        assert_eq!(
            positions["samples"],
            json!([{
                "base_position": "60,60", "entity_id": "bafygrown", "mirrored_id": "mirrored-60,60",
                "derived": ["60,60", "60,61"], "mirrored": ["60,60"], "following_legacy_rule": false,
            }])
        );
        // upstream's map image for a scene with no thumbnail follows its
        // rule; a content file the scene does not name does not
        let image = &report["fields"]["image"];
        assert_eq!(image["expected_to_differ"], false);
        assert_eq!(image["legacy_rule_note"], IMAGE_RULE_NOTE);
        assert_eq!(
            (&image["differing"], &image["following_legacy_rule"]),
            (&json!(3), &json!(1))
        );
        assert_eq!(
            image["samples"],
            json!([
                {
                    "base_position": "91,90", "entity_id": "bafyrethumbed", "mirrored_id": "mirrored-91,90",
                    "derived": "bafkreinewexample", "mirrored": "bafkreioldexample", "following_legacy_rule": false,
                },
                {
                    "base_position": "92,90", "entity_id": "bafyunthumbed", "mirrored_id": "mirrored-92,90",
                    "derived": null, "mirrored": "bafkreigoneexample", "following_legacy_rule": false,
                },
                {
                    "base_position": "90,90", "entity_id": "bafybare", "mirrored_id": "mirrored-90,90",
                    "derived": null, "mirrored": "https://map.example/parcels/90/90/map.png",
                    "following_legacy_rule": true,
                },
            ])
        );
        // the signed deployer against the owner the scene names: known beforehand
        let owner = &report["fields"]["owner"];
        assert_eq!(owner["expected_to_differ"], true);
        assert!(owner["reason"].is_string());
        assert_eq!(
            (&owner["differing"], &owner["following_legacy_rule"]),
            (&json!(1), &json!(1))
        );
        assert_eq!(owner["samples"][0]["derived"], DEPLOYER.to_lowercase());
        assert_eq!(
            owner["samples"][0]["mirrored"],
            "0x00000000000000000000000000000000000000aa"
        );
        // every other field agrees: the hash of the image, the instant, the
        // categories without the editorial ones
        for (name, field) in report["fields"].as_object().unwrap() {
            if !matches!(name.as_str(), "title" | "positions" | "owner" | "image") {
                assert_eq!(field["differing"], 0, "{name}: {field}");
                assert_eq!(field["samples"], json!([]), "{name}");
            }
            // only the positions count an order, only the image explains its rule
            assert_eq!(
                field.get("order_only").is_some(),
                name == POSITIONS,
                "{name}"
            );
            assert_eq!(
                field.get("legacy_rule_note").is_some(),
                name == IMAGE,
                "{name}"
            );
        }
        assert_eq!(report["fields"].as_object().unwrap().len(), FIELDS.len());
        assert!(
            report["fields"]["sdk"]
                .get("following_legacy_rule")
                .is_none()
        );

        let overlap = &report["matched_by_overlap"];
        assert_eq!(overlap["count"], 1);
        assert_eq!(
            overlap["samples"],
            json!([{
                "base_position": "70,70", "entity_id": "bafymoved", "mirrored_id": "mirrored-70,71",
                "mirrored_base_position": "70,71", "shared_parcels": 1,
            }])
        );
        assert_eq!(overlap["fields"]["base_position"]["differing"], 1);
        assert_eq!(overlap["fields"]["positions"]["differing"], 1);
        assert_eq!(overlap["fields"]["positions"]["order_only"], 0);
        assert_eq!(overlap["fields"]["title"]["differing"], 0);

        assert_eq!(
            report["only_derived"],
            json!([{
                "base_position": "40,40", "id": crate::places::parcel_place_id("40,40"),
                "entity_id": "bafyalone", "title": "Alone",
            }])
        );
        assert_eq!(
            report["only_mirrored"],
            json!([
                { "base_position": "20,20", "id": "archived-20,20", "title": "Replaced", "disabled": true },
                { "base_position": "30,30", "id": "mirrored-30,30", "title": "Upstream only", "disabled": false },
                { "base_position": "31,30", "id": "mirrored-31,30", "title": "Gone", "disabled": true },
                { "base_position": "20,20", "id": "retired-20,20", "title": "Replaced", "disabled": true },
            ])
        );
        assert!(
            report["not_compared"]
                .as_array()
                .unwrap()
                .iter()
                .any(|n| n["fields"].as_str().unwrap().contains("like_score"))
        );

        // the sample size bounds every list
        let one = serde_json::to_value(run(&pool, 1).await.unwrap()).unwrap();
        assert_eq!(one["totals"], report["totals"]);
        assert_eq!(one["fields"]["title"]["differing"], 2);
        assert_eq!(
            one["fields"]["title"]["samples"].as_array().unwrap().len(),
            1
        );
        assert_eq!(
            one["fields"]["title"]["samples"][0]["base_position"],
            "21,20"
        );
        assert_eq!(one["only_mirrored"].as_array().unwrap().len(), 1);
        assert_eq!(catalogue(&pool).await, before);
    }

    #[tokio::test]
    async fn a_write_through_the_comparisons_transaction_is_refused() {
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
            return;
        };
        mirror_rows(&pool, &[upstream("mirrored-1,1", &["1,1"], "Kept")]).await;
        let before = catalogue(&pool).await;
        for write in [
            "UPDATE explore.place SET fetched_at = timezone('UTC', now())",
            "DELETE FROM explore.place",
            "INSERT INTO explore.place (id, base_position, raw) VALUES ('added', '2,2', '{}')",
        ] {
            let mut tx = snapshot(&pool).await.unwrap();
            let refused = sqlx::query(write).execute(&mut *tx).await.unwrap_err();
            assert_eq!(
                refused
                    .as_database_error()
                    .and_then(|e| e.code())
                    .as_deref(),
                Some("25006"),
                "{write}: {refused}"
            );
        }
        assert_eq!(catalogue(&pool).await, before);
    }

    #[tokio::test]
    async fn a_failed_comparison_is_the_error_a_failing_rollback_does_not_replace() {
        let Some(pool) = crate::db::scratch::pool(2).await else {
            return;
        };
        let mut tx = snapshot(&pool).await.unwrap();
        let backend: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        // the connection is lost under the comparison: its rollback fails too
        let ended: bool = sqlx::query_scalar("SELECT pg_terminate_backend($1)")
            .bind(backend)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert!(ended);
        let failed = finish(tx, Err(anyhow::anyhow!("the comparison's own failure")))
            .await
            .unwrap_err();
        assert_eq!(failed.to_string(), "the comparison's own failure");

        // a comparison that succeeded still reports a rollback that failed
        let mut tx = snapshot(&pool).await.unwrap();
        let backend: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        sqlx::query("SELECT pg_terminate_backend($1)")
            .bind(backend)
            .execute(&pool)
            .await
            .unwrap();
        let report = compare_nothing();
        assert!(finish(tx, Ok(report)).await.is_err());
    }

    fn compare_nothing() -> Report {
        Report {
            totals: Totals::default(),
            fields: BTreeMap::new(),
            matched_by_overlap: Overlap {
                count: 0,
                fields: BTreeMap::new(),
                samples: Vec::new(),
            },
            only_derived: Vec::new(),
            only_mirrored: Vec::new(),
            not_compared: Vec::new(),
        }
    }

    #[test]
    fn a_differing_image_follows_the_legacy_rule_only_without_a_thumbnail() {
        let derived = |thumbnail_hash: Option<&str>| Derived {
            place: derive::derive(
                DEPLOYER,
                &["1,1".to_string()],
                None,
                &json!({ "scene": { "base": "1,1" } }),
                thumbnail_hash,
                "",
                false,
            )
            .unwrap(),
            entity_id: "bafyexample".to_string(),
            thumbnail_hash: thumbnail_hash.map(str::to_string),
            legacy: Vec::new(),
        };
        let mirrored = |image: Option<&str>| Mirrored {
            id: "mirrored-1,1".to_string(),
            base_position: "1,1".to_string(),
            title: None,
            description: None,
            content_rating: None,
            categories: Vec::new(),
            deployed_at: None,
            disabled: false,
            positions: Vec::new(),
            owner: None,
            creator_address: None,
            contact_name: None,
            image: image.map(str::to_string),
            sdk: None,
        };
        let map = Some("https://map.example/parcels/1/1/map.png");
        let file = Some("https://peer.example/content/contents/bafkreiexample");
        assert!(follows_legacy_image(&derived(None), &mirrored(map)));
        assert!(!follows_legacy_image(&derived(None), &mirrored(file)));
        assert!(!follows_legacy_image(&derived(None), &mirrored(Some(""))));
        assert!(!follows_legacy_image(&derived(None), &mirrored(None)));
        assert!(!follows_legacy_image(
            &derived(Some("bafkreiexample")),
            &mirrored(map)
        ));
    }

    #[test]
    fn positions_compare_as_the_set_of_parcels() {
        let list = |parcels: &[&str]| parcels.iter().map(|p| p.to_string()).collect::<Vec<_>>();
        assert_eq!(
            parcels(&list(&["2,1", "1,1", "2,1"])),
            json!(["1,1", "2,1"])
        );
        assert_eq!(
            parcels(&list(&["2,1", "1,1"])),
            parcels(&list(&["1,1", "2,1"]))
        );
        assert_ne!(parcels(&list(&["1,1"])), parcels(&list(&["1,1", "2,1"])));
    }

    #[test]
    fn the_legacy_rules_are_evaluated_on_the_scene() {
        let place = |meta: &Value, pointers: &[String]| {
            derive::derive(DEPLOYER, pointers, None, meta, None, "", false).unwrap()
        };
        let pointers = vec!["2,1".to_string(), "1,1".to_string()];
        let meta = json!({
            "scene": { "parcels": ["2,1", "1,1"] },
            "display": { "description": "<b>Bold</b> text" },
            "contact": { "name": " author-name " },
            "policy": { "contentRating": "E" },
            "owner": "0x00000000000000000000000000000000000000BB",
            "creator": "0x00000000000000000000000000000000000000CC",
        });
        let legacy = legacy_values(&meta, &pointers, &place(&meta, &pointers));
        let named: HashMap<&str, Option<Value>> =
            FIELDS.iter().map(|f| f.name).zip(legacy).collect();
        assert_eq!(named["title"], Some(json!("Untitled")));
        assert_eq!(named["description"], Some(json!("Bold text")));
        assert_eq!(named["positions"], Some(json!(["1,1", "2,1"])));
        assert_eq!(named["base_position"], Some(json!("1,1")));
        assert_eq!(
            named["owner"],
            Some(json!("0x00000000000000000000000000000000000000bb"))
        );
        assert_eq!(
            named["creator_address"],
            Some(json!("0x00000000000000000000000000000000000000cc"))
        );
        assert_eq!(named["contact_name"], Some(Value::Null));
        assert_eq!(named["content_rating"], Some(json!("T")));
        // the image's rule reads the mirrored row and has no value
        for field in &FIELDS {
            assert_eq!(
                field.legacy_rule,
                named[field.name].is_some() || field.name == IMAGE,
                "{}",
                field.name
            );
        }

        let rating = |code: Value| {
            let meta = json!({ "scene": { "base": "1,1" }, "policy": { "contentRating": code } });
            legacy_values(&meta, &pointers, &place(&meta, &pointers))[7].clone()
        };
        assert_eq!(rating(json!("M")), Some(json!("A")));
        assert_eq!(rating(json!("R")), Some(json!("R")));
        assert_eq!(rating(json!("PR")), Some(json!("RP")));
        assert_eq!(rating(Value::Null), Some(json!("RP")));
    }

    #[test]
    fn a_title_is_cut_in_utf16_units_and_never_inside_a_character() {
        assert_eq!(utf16_prefix("short", 50), "short");
        assert_eq!(utf16_prefix(&"a".repeat(51), 50), "a".repeat(50));
        // each of these is two units: 25 fit, and an odd limit leaves the last whole one out
        let wide = "\u{1F3A8}".repeat(30);
        assert_eq!(utf16_prefix(&wide, 50), "\u{1F3A8}".repeat(25));
        assert_eq!(utf16_prefix(&wide, 49), "\u{1F3A8}".repeat(24));
    }

    #[test]
    fn a_sample_is_cut_by_characters_and_a_list_by_items() {
        let long = "\u{00E9}".repeat(SAMPLE_CHARS + 5);
        let cut = clip(&json!(long));
        assert_eq!(cut.as_str().unwrap().chars().count(), SAMPLE_CHARS + 1);
        assert!(cut.as_str().unwrap().ends_with('…'));
        assert_eq!(clip(&json!("short")), json!("short"));
        let parcels: Vec<String> = (0..SAMPLE_ITEMS + 3).map(|i| format!("{i},0")).collect();
        let cut = clip(&json!(parcels));
        assert_eq!(cut.as_array().unwrap().len(), SAMPLE_ITEMS + 1);
        assert_eq!(cut[SAMPLE_ITEMS], "… 3 more");
        assert_eq!(clip(&Value::Null), Value::Null);
    }

    #[test]
    fn an_image_compares_by_its_content_hash() {
        assert_eq!(
            image(Some("https://peer.example/content/contents/bafkreiexample")),
            json!("bafkreiexample")
        );
        assert_eq!(
            image(Some("https://map.example/parcels/1/1/map.png")),
            json!("https://map.example/parcels/1/1/map.png")
        );
        assert_eq!(image(Some("")), Value::Null);
        assert_eq!(image(None), Value::Null);
    }
}
