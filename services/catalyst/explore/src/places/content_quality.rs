//! The destinations feed's content gate: a place with no thumbnail, a
//! placeholder or test title, no named creator, or a Genesis City road parcel
//! is left out of the generic feed unless it is highlighted.
//! `explore.feed_content_ok_<hash>` (schema_functions.rs) decides on the row
//! alone, so the feed's indexes hold its answer; the road parcels are a table
//! of their own, which the statement reads.

use super::rows::PlaceListFilters;
use crate::schema_functions::FEED_CONTENT_OK;

pub(super) const MAP_FALLBACK_IMAGE_PATH: &str = "/map.png";

pub(super) const WORLD_DEFAULT_THUMBNAIL_HASH: &str =
    "bafkreidj26s7aenyxfthfdibnqonzqm5ptc4iamml744gmcyuokewkr76y";

pub(super) const UNWANTED_THUMBNAIL_HASHES: [&str; 2] = [
    "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
    "QmdfTbBqBPQ7VNxZEYEj14VmRuZBkqFbiwReogJgS1zR1n",
];

pub const PLACEHOLDER_TITLES: [&str; 8] = [
    "untitled",
    "interactive-text",
    "interactive text",
    "scene",
    "new scene",
    "sdk7 scene template",
    "empty scene",
    "empty",
];

pub const TEST_WORD_TITLE_REGEX: &str =
    "(^|[^A-Za-z0-9])[Tt][Ee][Ss][Tt]([^A-Za-z0-9]|$)|(^|[A-Za-z0-9])Test([A-Z]|[^A-Za-z0-9]|$)";

pub const PLACEHOLDER_TITLE_SUFFIX_REGEX: &str = "\\s*[0-9]+\\s*$";

pub(super) const TEMPLATE_CONTACT_NAME: &str = "sdk";

pub(super) fn placeholder_image_patterns() -> Vec<String> {
    let mut patterns = vec![format!("%{MAP_FALLBACK_IMAGE_PATH}%")];
    patterns.push(format!("%{WORLD_DEFAULT_THUMBNAIL_HASH}%"));
    patterns.extend(UNWANTED_THUMBNAIL_HASHES.iter().map(|h| format!("%{h}%")));
    patterns
}

pub(super) const ROAD_POSITIONS_TABLE: &str = "explore.road_positions";

const TAG_RE: &str =
    "</?[a-zA-Z\\\\][^<>]*>|<#([0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})>";

/// `title` with the bracket escapes the client decodes turned into brackets.
fn decoded_sql(expr: &str) -> String {
    format!(
        "REGEXP_REPLACE(REGEXP_REPLACE({expr}, '\\\\u003[cC]|\\\\U0000003[cC]', '<', 'g'), \
         '\\\\u003[eE]|\\\\U0000003[eE]', '>', 'g')"
    )
}

/// The title as `sanitize::strip_all_markup` serves it, for the checks that
/// decide on it: escapes decoded and tags dropped in each of the same number
/// of passes, brackets dropped when tags remain, and the same fallback for
/// text that was only tags (empty) or that the client shows literally (its
/// words). Whitespace is left as is; the checks trim it.
pub(super) fn plain_title_sql() -> &'static str {
    static SQL: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
        let mut passes = "title".to_string();
        for _ in 0..crate::sanitize::MAX_SANITIZE_PASSES {
            passes = format!(
                "REGEXP_REPLACE({}, '{TAG_RE}', '', 'g')",
                decoded_sql(&passes)
            );
        }
        let settled = format!(
            "CASE WHEN {d} ~ '{TAG_RE}' THEN REGEXP_REPLACE({d}, '[<>\\\\]', '', 'g') ELSE {passes} END",
            d = decoded_sql(&passes)
        );
        let known = crate::sanitize::RICH_TEXT_TAG_NAMES.join("|");
        let literal = format!("<(?!/?(?:{known})[ =/>])/?[a-z][^<>]*>");
        // Whitespace collapses as the served name collapses around a tag.
        format!(
            "REGEXP_REPLACE((CASE WHEN strpos(title, '<') = 0 AND strpos(title, '\\') = 0 THEN title \
             ELSE (SELECT CASE WHEN p = title OR p ~ '[[:alnum:]]' THEN p \
               WHEN title ~ '[[:alnum:]]' AND {d} ~* '{literal}' \
                 THEN REGEXP_REPLACE(REGEXP_REPLACE({d}, '[<>]', ' ', 'g'), '\\\\', '', 'g') \
               ELSE '' END FROM (SELECT {settled} AS p) plain) END), '\\s+', ' ', 'g')",
            d = decoded_sql("title"),
        )
    });
    &SQL
}

/// A text constant as a SQL literal.
fn literal(text: &str) -> String {
    format!("'{}'", text.replace('\'', "''"))
}

fn literals<S: AsRef<str>>(texts: &[S]) -> String {
    let list: Vec<String> = texts.iter().map(|t| literal(t.as_ref())).collect();
    format!("ARRAY[{}]", list.join(", "))
}

/// The parameters, attributes and body of `explore.feed_content_ok_<hash>`:
/// the checks that read the row alone, from the constants above. PL/pgSQL
/// computes the title once and stops at the first check that fails; a SQL
/// body took five times as long. The cost is what a row measured: the check
/// runs after a list's other filters where no index holds its answer.
pub(crate) fn feed_content_ok_tail() -> String {
    format!(
        r"(title text, raw jsonb, world boolean) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE COST 300 AS $$
DECLARE
    image text := raw->>'image';
    contact text := TRIM(COALESCE(raw->>'contact_name', ''));
    shown text;
BEGIN
    IF TRIM(COALESCE(image, '')) = '' OR image LIKE ANY ({images}) THEN
        RETURN false;
    END IF;
    IF TRIM(COALESCE(raw->>'owner', '')) = ''
       AND (world IS NOT TRUE OR TRIM(COALESCE(raw->>'creator_address', '')) = '')
       AND (contact = '' OR LOWER(contact) = {template_contact}) THEN
        RETURN false;
    END IF;
    -- A title without markup needs no more than its whitespace collapsed.
    IF strpos(title, '<') = 0 AND strpos(title, '\') = 0 THEN
        shown := REGEXP_REPLACE(title, '\s+', ' ', 'g');
    ELSE
        shown := {plain};
    END IF;
    RETURN TRIM(COALESCE(shown, '')) <> ''
       AND shown !~ {test_word}
       AND LOWER(TRIM(REGEXP_REPLACE(shown, {suffix}, ''))) <> ALL ({titles});
END $$;",
        images = literals(&placeholder_image_patterns()),
        template_contact = literal(TEMPLATE_CONTACT_NAME),
        plain = plain_title_sql(),
        test_word = literal(TEST_WORD_TITLE_REGEX),
        suffix = literal(PLACEHOLDER_TITLE_SUFFIX_REGEX),
        titles = literals(&PLACEHOLDER_TITLES),
    )
}

/// The row's own part of the gate as the feed's indexes spell it
/// (`schemas/10_explore.sql`): PostgreSQL reads a page from them only while
/// the statement repeats their condition.
pub(crate) fn feed_content_clause() -> String {
    format!(
        "(highlighted IS TRUE OR {}(title, raw, world))",
        FEED_CONTENT_OK.name
    )
}

/// The gate's clauses, joined by `AND`; `None` when no row of the list needs a
/// check: the request asks for none, or it names Worlds or parcels and so
/// lists that kind alone, unchecked. They bind nothing.
pub(super) fn build_content_quality_condition(
    f: &PlaceListFilters,
    road_positions: bool,
) -> Option<String> {
    let content = feed_content_clause();
    let content = match (f.require_content_places, f.require_content_worlds) {
        (false, false) => return None,
        (true, false) if f.only_worlds => return None,
        (false, true) if f.only_places => return None,
        (true, true) => content,
        (true, false) => format!("(world IS TRUE OR {content})"),
        (false, true) => format!("(world IS FALSE OR {content})"),
    };
    if !(road_positions && f.require_content_places) {
        return Some(content);
    }
    Some(format!(
        "{content} AND (highlighted IS TRUE OR world IS TRUE OR NOT EXISTS \
         (SELECT 1 FROM {ROAD_POSITIONS_TABLE} rp WHERE rp.position = base_position))"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use regex::Regex;

    fn names_a_test_scene(title: &str) -> bool {
        Regex::new(TEST_WORD_TITLE_REGEX).unwrap().is_match(title)
    }

    fn is_placeholder_title(title: &str) -> bool {
        let stripped = Regex::new(PLACEHOLDER_TITLE_SUFFIX_REGEX)
            .unwrap()
            .replace(title, "");
        let stripped = stripped.trim().to_lowercase();
        PLACEHOLDER_TITLES.contains(&stripped.as_str())
    }

    #[test]
    fn test_word_regex_catches_test_as_a_word_of_its_own_but_keeps_containing_words() {
        for title in [
            "Test Plaza",
            "streaming_test",
            "test-scene",
            "TEST",
            "test",
            "My test",
            "conTest",
            "TheTestScene",
            "ABTestScene1",
            "TestScene",
            "A Test",
        ] {
            assert!(names_a_test_scene(title), "{title:?} must be caught");
        }
        for title in [
            "contest",
            "Contest",
            "Contest Arena",
            "Latest",
            "Latest News",
            "protest",
            "testament",
            "Testing Grounds",
            "Marble Observatory",
            "Amber Hollow",
            "abtestscene1",
        ] {
            assert!(!names_a_test_scene(title), "{title:?} must survive");
        }
    }

    #[test]
    fn placeholder_titles_are_caught_with_their_trailing_counter_and_real_names_survive() {
        for title in [
            "Untitled",
            "Untitled ",
            "Untitled 3",
            "New Scene 6",
            "Scene 5",
            "Scene",
            "scene",
            "SDK7 Scene Template",
            "Empty",
            "empty scene 12",
            "interactive-text",
            "Interactive Text",
        ] {
            assert!(is_placeholder_title(title), "{title:?} must be caught");
        }
        for title in [
            "The Land 5",
            "Level 3",
            "Scene of the Crime",
            "Scenery",
            "Amber Hollow",
            "Angzaar User Shop #38",
        ] {
            assert!(!is_placeholder_title(title), "{title:?} must survive");
        }
    }

    #[test]
    fn image_patterns_cover_the_map_render_and_every_placeholder_hash() {
        let patterns = placeholder_image_patterns();
        assert_eq!(patterns.len(), 4);
        assert_eq!(patterns[0], "%/map.png%");
        assert_eq!(patterns[1], format!("%{WORLD_DEFAULT_THUMBNAIL_HASH}%"));
        for hash in UNWANTED_THUMBNAIL_HASHES {
            assert!(patterns.contains(&format!("%{hash}%")));
        }
    }

    fn feed(places: bool, worlds: bool) -> PlaceListFilters {
        PlaceListFilters {
            destinations_mode: true,
            require_content_places: places,
            require_content_worlds: worlds,
            ..Default::default()
        }
    }

    /// The gate's SQL reads a title as the sanitizer serves it.
    #[tokio::test]
    async fn the_gate_reads_titles_as_the_sanitizer_serves_them() {
        let Some(pool) = crate::db::scratch::pool(1).await else {
            return;
        };
        for title in [
            "Plain title",
            "<b>Untitled</b>",
            "<<b>b>Untitled",
            "<Untitled>",
            "<<Best Party>>",
            "<size=1> </size>",
            "<size=300><b>",
            "<#ff0000>Red <link=\"x\">Garden</link>",
            "I <3 it",
            "issue <#12 b>",
            "Club <VIP> Night",
            "\\u003Cb\\u003EUntitled",
            "\\u<b>003Csize=300\\u<b>003EBig",
            "<<<<<<<<b>b>b>b>b>b>b>b>Untitled",
            "a \\u0041 b",
            "<\\u0073ize=300>BIG",
            "</\\u006Cink><b>x",
            "<<b>foo>",
            "<br/>",
            "<3 :)",
            "\\ <> /",
            "new <b> scene",
            "<Untitled\\x>",
            "<<<<<<<b>b>b>b>b>b>b>\\u003\\u003<CC",
        ] {
            let got: String = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
                "SELECT {} FROM (SELECT $1::text AS title) t",
                plain_title_sql()
            )))
            .bind(title)
            .fetch_one(&pool)
            .await
            .unwrap();
            let words = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ");
            assert_eq!(
                words(&got),
                words(&crate::sanitize::strip_all_markup(title)),
                "{title:?}"
            );
        }
    }

    const ROAD_CLAUSE: &str = "(highlighted IS TRUE OR world IS TRUE OR NOT EXISTS (SELECT 1 FROM explore.road_positions rp WHERE rp.position = base_position))";

    #[test]
    fn both_branches_share_one_gate_with_curation_first() {
        let row = feed_content_clause();
        assert!(
            row.starts_with("(highlighted IS TRUE OR explore.feed_content_ok_"),
            "{row}"
        );
        assert!(build_content_quality_condition(&feed(false, false), true).is_none());
        assert_eq!(
            build_content_quality_condition(&feed(true, true), true).unwrap(),
            format!("{row} AND {ROAD_CLAUSE}")
        );
        assert_eq!(
            build_content_quality_condition(&feed(true, true), false).unwrap(),
            row
        );
    }

    #[test]
    fn one_sided_gates_let_the_other_branch_through() {
        let row = feed_content_clause();
        assert_eq!(
            build_content_quality_condition(&feed(true, false), true).unwrap(),
            format!("(world IS TRUE OR {row}) AND {ROAD_CLAUSE}")
        );
        assert_eq!(
            build_content_quality_condition(&feed(false, true), true).unwrap(),
            format!("(world IS FALSE OR {row})")
        );
    }

    async fn content_ok(
        pool: &sqlx::PgPool,
        title: Option<&str>,
        raw: &serde_json::Value,
        world: Option<bool>,
    ) -> bool {
        sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "SELECT {}($1, $2, $3)",
            FEED_CONTENT_OK.name
        )))
        .bind(title)
        .bind(raw)
        .bind(world)
        .fetch_one(pool)
        .await
        .unwrap()
    }

    /// The function answers true or false, never NULL, for every document a
    /// catalogue row can hold.
    #[tokio::test]
    async fn the_function_asks_for_a_picture_a_title_and_a_creator() {
        use serde_json::json;
        let Some(pool) = crate::db::scratch::pool(1).await else {
            return;
        };
        let good = json!({"image": "https://cdn.example/a.png", "owner": "0xaa"});
        let with = |key: &str, value: serde_json::Value| {
            let mut raw = good.clone();
            raw[key] = value;
            raw
        };
        let without_owner = |extra: serde_json::Value| {
            let mut raw = json!({"image": "https://cdn.example/a.png"});
            for (key, value) in extra.as_object().unwrap() {
                raw[key] = value.clone();
            }
            raw
        };
        let place = Some(false);
        let world = Some(true);
        let mut cases = vec![
            (Some("Amber Hollow"), good.clone(), place, true),
            (Some("Amber Hollow"), good.clone(), None, true),
            // The picture.
            (Some("Amber Hollow"), json!({"owner": "0xaa"}), place, false),
            (
                Some("Amber Hollow"),
                with("image", json!(null)),
                place,
                false,
            ),
            (
                Some("Amber Hollow"),
                with("image", json!("  ")),
                place,
                false,
            ),
            // Another JSON type reads as its text.
            (Some("Amber Hollow"), with("image", json!(7)), place, true),
            // The creator.
            (
                Some("Amber Hollow"),
                with("owner", json!(" ")),
                place,
                false,
            ),
            (
                Some("Amber Hollow"),
                without_owner(json!({"creator_address": "0xaa"})),
                place,
                false,
            ),
            (
                Some("Amber Hollow"),
                without_owner(json!({"creator_address": "0xaa"})),
                None,
                false,
            ),
            (
                Some("Amber Hollow"),
                without_owner(json!({"creator_address": "0xaa"})),
                world,
                true,
            ),
            (
                Some("Amber Hollow"),
                without_owner(json!({"contact_name": "Ada"})),
                place,
                true,
            ),
            (
                Some("Amber Hollow"),
                without_owner(json!({"contact_name": " SDK "})),
                place,
                false,
            ),
            (Some("Amber Hollow"), without_owner(json!({})), world, false),
            // A document that is no object holds nothing.
            (Some("Amber Hollow"), json!([]), place, false),
            (Some("Amber Hollow"), json!("text"), world, false),
            // The title.
            (None, good.clone(), place, false),
            (Some(""), good.clone(), place, false),
            (Some("\t \n"), good.clone(), place, false),
            (Some("Untitled 3"), good.clone(), place, false),
            (Some("sdk7   scene\ttemplate"), good.clone(), place, false),
            (Some("My test"), good.clone(), place, false),
            (Some("Contest Arena"), good.clone(), place, true),
            (Some("<b>Untitled</b>"), good.clone(), place, false),
            (Some("<b>Amber</b> Hollow"), good.clone(), place, true),
            (Some("<b></b>"), good.clone(), place, false),
        ];
        for pattern in placeholder_image_patterns() {
            let image = format!("https://cdn.example/{}", pattern.trim_matches('%'));
            cases.push((
                Some("Amber Hollow"),
                with("image", json!(image)),
                place,
                false,
            ));
        }
        for title in PLACEHOLDER_TITLES {
            cases.push((Some(title), good.clone(), world, false));
        }
        for (title, raw, world, expected) in cases {
            assert_eq!(
                content_ok(&pool, title, &raw, world).await,
                expected,
                "{title:?} {raw} world {world:?}"
            );
        }
        // Markup or not, the function decides on the title the node serves.
        for title in [
            "<<b>b>Untitled",
            "<<Best Party>>",
            "I <3 it",
            "\\u003Cb\\u003EUntitled",
            "a \\u0041 b",
            "te<b></b>st",
            "<Untitled\\x>",
            "Sce<i>ne</i> 4",
        ] {
            let served = crate::sanitize::strip_all_markup(title);
            assert_eq!(
                content_ok(&pool, Some(title), &good, place).await,
                content_ok(&pool, Some(&served), &good, place).await,
                "{title:?} is served as {served:?}"
            );
        }
    }

    /// PostgreSQL reads a list from a partial or an expression index only
    /// while the statement repeats its text.
    #[test]
    fn the_schema_s_indexes_repeat_the_statement() {
        use super::super::query::{SDK7_CLAUSE, SHOW_IN_PLACES_CLAUSE};
        let schema = include_str!(concat!(env!("DCL_ONE_ROOT"), "/schemas/10_explore.sql"));
        let schema = schema.split_whitespace().collect::<Vec<_>>().join(" ");
        let sdk7 = SDK7_CLAUSE.strip_suffix(" IS TRUE").unwrap();
        let listed = format!(
            "disabled IS FALSE AND {SHOW_IN_PLACES_CLAUSE} AND {}",
            feed_content_clause()
        );
        for index in [
            format!("CREATE INDEX place_feed_idx ON explore.place (({sdk7})) WHERE {listed};"),
            format!("CREATE INDEX place_sdk7_idx ON explore.place (({sdk7}));"),
            format!(
                "CREATE INDEX place_world_local_feed_idx ON explore.place_world_local (({sdk7})) WHERE {listed};"
            ),
        ] {
            assert!(schema.contains(&index), "schemas/10_explore.sql: {index}");
        }
    }

    const FEED_INDEXES: &str =
        "explore.place_feed_idx, explore.place_sdk7_idx, explore.place_world_local_feed_idx";

    fn page(sdk: Option<&str>) -> PlaceListFilters {
        PlaceListFilters {
            limit: 48,
            order_desc: true,
            sdk: sdk.map(String::from),
            ..feed(true, true)
        }
    }

    async fn insert_place(pool: &sqlx::PgPool, id: &str, title: &str, raw: serde_json::Value) {
        let base = raw["positions"][0].as_str().unwrap_or("0,0").to_string();
        sqlx::query(
            "INSERT INTO explore.place (id, base_position, title, disabled, highlighted, raw) \
             VALUES ($1, $2, $3, $4, $5, $6)",
        )
        .bind(id)
        .bind(base)
        .bind(title)
        .bind(raw["disabled"] == true)
        .bind(raw["highlighted"] == true)
        .bind(raw)
        .execute(pool)
        .await
        .unwrap();
    }

    /// Every branch of the gate through `list_page`, in its order, first from
    /// the indexes, then on a database whose migration has not built them yet.
    #[tokio::test]
    async fn the_feed_lists_the_same_places_with_and_without_its_indexes() {
        use serde_json::json;
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let road: String =
            sqlx::query_scalar("SELECT position FROM explore.road_positions ORDER BY 1 LIMIT 1")
                .fetch_one(&pool)
                .await
                .unwrap();
        let doc = |extra: serde_json::Value| {
            let mut raw = json!({"image": "https://cdn.example/a.png", "owner": "0xaa", "positions": ["-140,142"]});
            for (key, value) in extra.as_object().unwrap() {
                raw[key] = value.clone();
            }
            raw
        };
        let world = |name: &str, extra: serde_json::Value| {
            let mut raw = doc(extra);
            raw["world"] = json!(true);
            raw["world_name"] = json!(name);
            raw
        };
        // Each row scores above the ones before it.
        let mut score = std::collections::HashMap::new();
        for (id, title, mut raw) in [
            ("plain", "Amber Hollow", doc(json!({}))),
            ("sdk6", "Cobalt Spire", doc(json!({"sdk": "6.1"}))),
            ("sdk7", "Silver Terrace", doc(json!({"sdk": "7.2.0"}))),
            ("sdk70", "Quiet Orchard", doc(json!({"sdk": "70"}))),
            (
                "untitled",
                "Untitled 2",
                doc(json!({"sdk": "7", "positions": ["-141,142"]})),
            ),
            (
                "untitled-star",
                "Untitled",
                doc(json!({"sdk": "7", "highlighted": true})),
            ),
            (
                "road",
                "Long Road",
                doc(json!({"sdk": "7", "positions": [road]})),
            ),
            (
                "road-star",
                "Long Road",
                doc(json!({"sdk": "7", "positions": [road], "highlighted": true})),
            ),
            (
                "closed",
                "Amber Hollow",
                doc(json!({"sdk": "7", "disabled": true, "highlighted": true})),
            ),
            (
                "world.dcl.eth",
                "Harbour",
                world("World.dcl.eth", json!({"sdk": "7", "positions": [road]})),
            ),
            (
                "quiet.dcl.eth",
                "Harbour",
                world(
                    "quiet.dcl.eth",
                    json!({"sdk": "7", "show_in_places": false}),
                ),
            ),
            (
                "empty.dcl.eth",
                "Empty",
                world("empty.dcl.eth", json!({"sdk": "7"})),
            ),
            (
                "scene-of-a-world",
                "Harbour",
                world("world.dcl.eth", json!({"sdk": "7"})),
            ),
        ] {
            score.insert(id, score.len() + 1);
            raw["like_score"] = json!(score[id]);
            insert_place(&pool, id, title, raw).await;
        }
        for (name, title) in [("local.dcl.eth", "Meadow"), ("bare.dcl.eth", "New Scene 4")] {
            score.insert(name, score.len() + 1);
            sqlx::query(
                "INSERT INTO explore.place_world_local (id, world_name, world, base_position, title, raw) \
                 VALUES ($1, $1, true, '0,0', $2, $3)",
            )
            .bind(name)
            .bind(title)
            .bind(doc(json!({"sdk": "7.1", "like_score": score[name]})))
            .execute(&pool)
            .await
            .unwrap();
        }
        let one_kind = |worlds: bool| PlaceListFilters {
            only_worlds: worlds,
            only_places: !worlds,
            ..page(None)
        };
        let named = PlaceListFilters {
            partial_names: vec!["E.dcl".into(), "y.dcl".into()],
            ..feed(true, false)
        };
        let on_parcel = PlaceListFilters {
            positions: vec!["-141,142".into()],
            ..feed(false, true)
        };
        let lists = [
            (
                page(None),
                vec![
                    "local.dcl.eth",
                    "plain",
                    "road-star",
                    "sdk6",
                    "sdk7",
                    "sdk70",
                    "untitled-star",
                    "world.dcl.eth",
                ],
            ),
            (
                page(Some("7")),
                vec![
                    "local.dcl.eth",
                    "road-star",
                    "sdk7",
                    "untitled-star",
                    "world.dcl.eth",
                ],
            ),
            (page(Some("6")), vec!["plain", "sdk6"]),
            (one_kind(true), vec!["local.dcl.eth", "world.dcl.eth"]),
            (
                one_kind(false),
                vec![
                    "plain",
                    "road-star",
                    "sdk6",
                    "sdk7",
                    "sdk70",
                    "untitled-star",
                ],
            ),
            // A request that names Worlds or parcels reads them unchecked.
            (
                PlaceListFilters {
                    limit: 48,
                    only_worlds: true,
                    ..named
                },
                vec!["bare.dcl.eth", "empty.dcl.eth"],
            ),
            (
                PlaceListFilters {
                    limit: 48,
                    only_places: true,
                    ..on_parcel
                },
                vec!["untitled"],
            ),
        ];
        let places = super::super::PlacesComponent::new(pool.clone(), "https://cdn.example", None);
        for built in [true, false] {
            if !built {
                sqlx::query(sqlx::AssertSqlSafe(format!("DROP INDEX {FEED_INDEXES}")))
                    .execute(&pool)
                    .await
                    .unwrap();
            }
            for (filters, expected) in &lists {
                let (rows, total) = places.list_page(filters).await.unwrap();
                let ids: Vec<&str> = rows.iter().map(|row| row.id.as_str()).collect();
                let mut expected = expected.clone();
                // Highlighted places come before any score.
                expected.sort_by_key(|id| (id.ends_with("-star"), score[id]));
                if filters.order_desc {
                    expected.reverse();
                }
                assert_eq!(ids, expected, "indexes built: {built}, {filters:?}");
                assert_eq!(usize::try_from(total).unwrap(), expected.len());
                assert_eq!(places.count_list(filters).await.unwrap(), total);
            }
        }
    }

    /// A page of the feed reads `place_feed_idx`, not the whole table,
    /// whether PostgreSQL plans for the values or once for all.
    #[tokio::test]
    async fn a_feed_page_reads_its_index_under_custom_and_generic_plans() {
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
            return;
        };
        sqlx::raw_sql(
            "INSERT INTO explore.place (id, base_position, title, raw)
             SELECT 'place-' || g, g || ',900', CASE WHEN g % 3 = 0 THEN 'Untitled' ELSE 'Harbour ' || md5(g::text) END,
                    jsonb_build_object('image', 'https://cdn.example/a.png', 'owner', '0xaa',
                                       'sdk', CASE WHEN g % 2 = 0 THEN '7.1' ELSE '6' END,
                                       'description', repeat(md5(g::text), 40))
             FROM generate_series(1, 4000) g;
             ANALYZE explore.place;",
        )
        .execute(&pool)
        .await
        .unwrap();
        let newest = PlaceListFilters {
            order_by: super::super::rows::PlaceOrderBy::CreatedAt,
            offset: 480,
            ..page(None)
        };
        let refused = PlaceListFilters {
            refused_worlds: std::sync::Arc::new(vec!["refused.dcl.eth".into()]),
            ..page(None)
        };
        for filters in [page(None), page(Some("7")), newest, refused] {
            let (sql, binds, live) =
                super::super::list_sql_from(&filters, true, super::super::ListSource::catalogue());
            assert_eq!(binds.len(), usize::from(!filters.refused_worlds.is_empty()));
            assert!(live.is_empty(), "{live:?}");
            let mut explain = sqlx::query(sqlx::AssertSqlSafe(format!("EXPLAIN {sql}")));
            for bind in &binds {
                explain = super::super::query::bind_param(explain, bind);
            }
            let custom: Vec<String> = explain
                .bind(filters.limit)
                .bind(filters.offset)
                .fetch_all(&pool)
                .await
                .unwrap()
                .iter()
                .map(|row| sqlx::Row::get(row, 0))
                .collect();
            let generic: Vec<String> =
                sqlx::raw_sql(sqlx::AssertSqlSafe(format!("EXPLAIN (GENERIC_PLAN) {sql}")))
                    .fetch_all(&pool)
                    .await
                    .unwrap()
                    .iter()
                    .map(|row| sqlx::Row::get(row, 0))
                    .collect();
            for plan in [custom, generic] {
                let text = plan.join("\n");
                assert!(text.contains(" place_feed_idx "), "{text}");
                assert!(!text.contains("Seq Scan on place "), "{text}");
            }
        }
    }

    /// The Genesis places of a list are counted from an index alone, also
    /// while the name of a World is refused.
    #[tokio::test]
    async fn places_are_counted_from_an_index_while_a_world_is_refused() {
        let Some(pool) = crate::db::scratch::pool(1).await else {
            return;
        };
        sqlx::raw_sql("SET enable_seqscan = off; SET enable_bitmapscan = off")
            .execute(&pool)
            .await
            .unwrap();
        let filters = PlaceListFilters {
            only_places: true,
            refused_worlds: std::sync::Arc::new(vec!["refused.dcl.eth".into()]),
            ..Default::default()
        };
        let (clause, binds) = super::super::query::build_where_from(&filters, true, 1, false);
        assert_eq!(binds.len(), 1);
        let sql =
            format!("EXPLAIN (GENERIC_PLAN) SELECT count(*) FROM explore.place WHERE {clause}");
        let plan: Vec<String> = sqlx::raw_sql(sqlx::AssertSqlSafe(sql))
            .fetch_all(&pool)
            .await
            .unwrap()
            .iter()
            .map(|row| sqlx::Row::get(row, 0))
            .collect();
        let text = plan.join("\n");
        assert!(text.contains("Index Only Scan"), "{text}");
    }

    /// `id`, `world_name` and `base_position` have no bound together, only
    /// each its own index entry's. No index of the feed holds one, so a row
    /// whose three texts exceed an entry is still written.
    #[tokio::test]
    async fn a_place_with_long_names_is_written_and_listed() {
        use serde_json::json;
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
            return;
        };
        // Text PostgreSQL cannot compress into an entry.
        let long = |salt: &str| {
            use base64::Engine;
            use sha2::Digest;
            let bytes: Vec<u8> = (0..36)
                .flat_map(|n| sha2::Sha256::digest(format!("{salt}{n}")))
                .collect();
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
        };
        let (id, base) = (long("id").to_lowercase(), long("base"));
        let raw = json!({
            "image": "https://cdn.example/a.png", "owner": "0xaa", "sdk": "7",
            "world": true, "world_name": id.to_uppercase(), "positions": [base],
        });
        assert!(id.len() + id.len() + base.len() > 4000);
        insert_place(&pool, &id, "Harbour", raw).await;
        let places = super::super::PlacesComponent::new(pool.clone(), "https://cdn.example", None);
        let (rows, total) = places.list_page(&page(Some("7"))).await.unwrap();
        assert_eq!((rows[0].id.as_str(), total), (id.as_str(), 1));
    }
}
