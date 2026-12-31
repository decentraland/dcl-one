//! Authoring metadata from local profile and discovery projections, the
//! enrichment upstream did from the Land tiles and Places APIs
//! (`createEvent.ts:204-227`, `updateEvent.ts:339-390`): `user_name` from
//! the creator's profile this node holds, `estate_id`/`estate_name`/
//! `scene_name` and `place_id` from `explore.place_indexed` (the scene's
//! title stands for the tile name upstream read from Land), the generated
//! poster and the generated jump-in link. Missing lookups retain stored facts
//! at the same location; a move clears stale location facts; organizer
//! posters and explicit clears survive refreshes.

use serde_json::{Map, Value, json};
use sqlx::PgConnection;

use crate::shared::errors::ApiError;
use crate::storage::Denylist;

const LEGACY_JUMP_BASE: &str = "https://decentraland.org/jump";
pub(super) const JUMP_URL_SOURCE: &str = "_jump_url_source";
/// gatsby `Land` (`utils/api/Land`): `LAND_URL` default, the parcel and
/// estate map images upstream stored as the default poster
/// (`createEvent.ts:215-219`).
pub(super) const LAND_URL: &str = "https://api.decentraland.org/v1";

fn text<'a>(raw: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    raw.get(key)
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty())
}

/// `eventTargetUrl` (`Event/utils.ts:65-76`): `JUMP_IN_SITE_URL/events`
/// with `position=x,y` and, when the event names a server, `realm=server`
/// (URLSearchParams encoding). Fixtures `events.create.minimal_success`,
/// `.world_success`.
pub(super) fn jump_in_url(base: &str, server: Option<&str>, x: i64, y: i64) -> String {
    let base = base.trim().trim_end_matches('/');
    // Persisted event targets must pass the same public HTTP(S) link policy
    // as an organizer-provided link.
    let base = if crate::sanitize::is_safe_link_target(base)
        && url::Url::parse(base).is_ok_and(|url| {
            url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none()
        }) {
        base
    } else {
        LEGACY_JUMP_BASE
    };
    let mut url = format!(
        "{base}/events?position={}",
        urlencoding::encode(&format!("{x},{y}"))
    );
    if let Some(server) = server.filter(|s| !s.is_empty()) {
        url.push_str("&realm=");
        url.push_str(&urlencoding::encode(server));
    }
    url
}

fn target(base: &str, raw: &Map<String, Value>) -> String {
    jump_in_url(
        base,
        text(raw, "server"),
        raw.get("x").and_then(Value::as_i64).unwrap_or(0),
        raw.get("y").and_then(Value::as_i64).unwrap_or(0),
    )
}

/// The jump-in links this node generated before it took upstream's: only
/// the exact old target of the previous document counts as generated.
fn legacy_targets(previous: &Map<String, Value>) -> Vec<String> {
    let x = previous.get("x").and_then(Value::as_i64).unwrap_or(0);
    let y = previous.get("y").and_then(Value::as_i64).unwrap_or(0);
    let mut legacy = vec![format!("https://decentraland.org/play/?position={x}%2C{y}")];
    if previous.get("world").and_then(Value::as_bool) == Some(true)
        && let Some(server) = text(previous, "server")
    {
        legacy.push(format!(
            "https://decentraland.org/play/?realm={}",
            urlencoding::encode(server)
        ));
        legacy.push(format!("https://decentraland.org/play/?realm={server}"));
    }
    legacy
}

pub(super) fn set_jump_url_source(raw: &mut Map<String, Value>, generated: bool) {
    let source = if generated { "generated" } else { "explicit" };
    raw.insert(JUMP_URL_SOURCE.into(), json!(source));
}

/// Use stored provenance, or an exact match for a known legacy-generated URL.
pub(super) fn is_generated_target(event: &Map<String, Value>, value: &str) -> bool {
    match text(event, JUMP_URL_SOURCE) {
        Some(source) => source == "generated",
        None => {
            value == target(LEGACY_JUMP_BASE, event)
                || legacy_targets(event).iter().any(|old| old == value)
        }
    }
}

/// The generated target follows a change in coordinates or realm. An
/// accepted edit to the URL takes precedence over any previous source marker.
pub(super) fn refresh_target(
    base: &str,
    raw: &mut Map<String, Value>,
    previous: &Map<String, Value>,
) {
    match text(raw, "url") {
        None => {
            raw.insert("url".into(), json!(target(base, raw)));
            set_jump_url_source(raw, true);
        }
        Some(value) if text(previous, "url") != Some(value) => set_jump_url_source(raw, false),
        Some(value) if is_generated_target(previous, value) => {
            let next = target(base, raw);
            if next != target(base, previous) {
                raw.insert("url".into(), json!(next));
                set_jump_url_source(raw, true);
            }
        }
        Some(_) => {}
    }
}

fn location_changed(raw: &Map<String, Value>, previous: &Map<String, Value>) -> bool {
    ["place_id", "world", "server", "x", "y"]
        .iter()
        .any(|key| raw.get(*key) != previous.get(*key))
}

/// World events use the bundled default or the custom events site's poster.
/// A land event uses its estate or parcel map image.
pub(super) fn default_image(raw: &Map<String, Value>, events_base_url: &str) -> String {
    if raw.get("world").and_then(Value::as_bool) == Some(true) {
        let base = events_base_url.trim_end_matches('/');
        // Parse the configured base so the host and scheme-default ports are normalized.
        // Stored artwork uses exact matching to avoid reclassifying explicit posters.
        let legacy = url::Url::parse(base).is_ok_and(|url| {
            matches!(url.scheme(), "http" | "https")
                && url.port().is_none()
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none()
                && matches!(
                    (url.host_str(), url.path()),
                    (Some("events.decentraland.org"), "/") | (Some("decentraland.org"), "/events")
                )
        });
        return if legacy {
            crate::node_assets::DEFAULT_EVENT_IMAGE.into()
        } else {
            format!("{base}/images/event-default.jpg")
        };
    }
    match text(raw, "estate_id") {
        Some(estate_id) => format!("{LAND_URL}/estates/{estate_id}/map.png"),
        None => format!(
            "{LAND_URL}/parcels/{}/{}/map.png",
            raw.get("x").and_then(Value::as_i64).unwrap_or(0),
            raw.get("y").and_then(Value::as_i64).unwrap_or(0)
        ),
    }
}

fn refresh_poster(raw: &mut Map<String, Value>, creating: bool, events_base_url: &str) {
    // Provenance is local authoring metadata in the existing document, never
    // inferred from a poster URL that an organizer may have chosen explicitly.
    let generated = text(raw, "_image_source") == Some("generated")
        || (creating && text(raw, "image").is_none());
    if !generated {
        return;
    }
    raw.insert("image".into(), json!(default_image(raw, events_base_url)));
    raw.insert("_image_source".into(), json!("generated"));
}

pub(super) async fn enrich(
    conn: &mut PgConnection,
    raw: &mut Map<String, Value>,
    previous: Option<&Map<String, Value>>,
    events_base_url: &str,
    places: Option<&crate::places::PlacesComponent>,
    denylist: Option<&Denylist>,
) -> Result<(), ApiError> {
    if let Some(user) = text(raw, "user").map(str::to_lowercase) {
        // The deployers store a profile's metadata under `v`; the bare
        // shape is the older rows'.
        let profile: Option<(String, Option<String>)> = sqlx::query_as(
            "SELECT d.entity_id, coalesce(d.entity_metadata::jsonb->'v', d.entity_metadata::jsonb)->'avatars'->0->>'name' \
             FROM content.active_pointers p JOIN content.deployments d ON d.entity_id=p.entity_id \
             WHERE p.pointer=$1 AND d.entity_type='profile'",
        )
        .bind(user)
        .fetch_optional(&mut *conn)
        .await?;
        if let Some((entity, Some(name))) = profile
            && !name.is_empty()
            && !denylist.is_some_and(|list| list.contains(&entity))
        {
            raw.insert("user_name".into(), json!(name));
        }
    }
    let moved = previous.is_some_and(|previous| location_changed(raw, previous));
    if moved {
        for key in ["scene_name", "estate_id", "estate_name"] {
            raw.insert(key.into(), Value::Null);
        }
    }
    let place: Option<Value> = if let Some(place_id) = text(raw, "place_id") {
        sqlx::query_scalar(
            "SELECT raw FROM explore.place_indexed WHERE id=$1 OR (world IS TRUE AND lower(world_name)=lower($1)) \
             ORDER BY (id=$1) DESC LIMIT 1",
        ).bind(place_id).fetch_optional(&mut *conn).await?
    } else {
        None
    };
    if let Some(place) = &place {
        for (source, key) in [
            ("title", "scene_name"),
            ("estate_id", "estate_id"),
            ("estate_name", "estate_name"),
        ] {
            if let Some(value) = place.get(source).filter(|value| !value.is_null()) {
                raw.insert(key.into(), value.clone());
            }
        }
    }
    if raw.get("world").and_then(Value::as_bool) != Some(true)
        && let Some(places) = places
        && let (Some(x), Some(y)) = (
            raw.get("x")
                .and_then(Value::as_i64)
                .and_then(|v| i32::try_from(v).ok()),
            raw.get("y")
                .and_then(Value::as_i64)
                .and_then(|v| i32::try_from(v).ok()),
        )
        && let Some(membership) = places.estate_at(conn, x, y).await?
    {
        // A fresh native answer supersedes a stale catalogue estate. A name
        // may only accompany the same known identity; no name is inferred.
        let old_id = raw.get("estate_id").and_then(Value::as_str);
        if old_id != membership.estate_id.as_deref() {
            raw.insert("estate_name".into(), Value::Null);
        }
        raw.insert("estate_id".into(), json!(membership.estate_id));
    }
    // A transient catalogue miss must not change an already generated poster
    // on an unrelated edit. A create or a move regenerates it for the new
    // location (the estate image once the estate is known).
    if previous.is_none() || moved || place.is_some() {
        refresh_poster(raw, previous.is_none(), events_base_url);
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const EVENTS: &str = "https://events.decentraland.org";

    #[tokio::test]
    async fn a_denied_profile_gives_an_event_no_creator_name() {
        let Some(pool) = crate::db::scratch::pool(1).await else {
            return;
        };
        let user = format!("0x{:040x}", uuid::Uuid::new_v4().as_u128());
        let entity = format!("bafkrei{}", uuid::Uuid::new_v4().simple());
        let mut tx = pool.begin().await.unwrap();
        sqlx::query(
            "INSERT INTO content.deployments (deployer_address, version, entity_type, entity_id, entity_metadata, \
               entity_timestamp, entity_pointers, local_timestamp, auth_chain) \
             VALUES ($1, 'v3', 'profile', $2, $3, now(), ARRAY[$1], now(), '[]'::json)",
        )
        .bind(&user)
        .bind(&entity)
        .bind(json!({ "v": { "avatars": [{ "name": "Hatter" }] } }))
        .execute(&mut *tx)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO content.active_pointers (pointer, entity_id, entity_type) VALUES ($1, $2, 'profile')",
        )
        .bind(&user)
        .bind(&entity)
        .execute(&mut *tx)
        .await
        .unwrap();
        let (operator, remote) = (Denylist::default(), Denylist::default());
        operator.operator_insert(&entity);
        remote.set_remote("remote", [entity]);
        for (denylist, name) in [
            (Denylist::default(), Some("Hatter")),
            (operator, None),
            (remote, None),
        ] {
            let mut raw = Map::from_iter([("user".to_owned(), json!(user))]);
            enrich(&mut tx, &mut raw, None, EVENTS, None, Some(&denylist))
                .await
                .unwrap();
            assert_eq!(text(&raw, "user_name"), name);
        }
        tx.rollback().await.unwrap();
    }

    #[tokio::test]
    async fn native_estate_membership_replaces_stale_scene_facts_but_worlds_stay_unknown() {
        let Some(pool) = crate::db::scratch::pool(2).await else {
            return;
        };
        let mut settings = crate::land_authz::Settings::for_tests();
        settings.network = "ethereum-sepolia".into();
        settings.land_registry = format!("0x{:040x}", uuid::Uuid::new_v4().as_u128());
        settings.estate_registry = format!("0x{:040x}", uuid::Uuid::new_v4().as_u128());
        let places =
            crate::places::PlacesComponent::new(pool.clone(), "https://content.example", None);
        places.set_land_authz(std::sync::Arc::new(crate::land_authz::LandAuthzState::new(
            pool.clone(),
            crate::http::Outbound::for_tests(),
            settings.clone(),
        )));
        let mut tx = pool.begin().await.unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let token = uuid::Uuid::new_v4().as_u128().to_string();
        sqlx::query("INSERT INTO explore.place(id,base_position,raw) VALUES($1,'7,8',$2)")
            .bind(&id)
            .bind(json!({"estate_id":"old","estate_name":"Old estate"}))
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("INSERT INTO land_authz.index_cursor(network,land_registry,estate_registry,last_block,folded_block,folded_at,full_replay_started) VALUES($1,$2,$3,1,1,timezone('UTC',now()),true)")
            .bind(&settings.network).bind(&settings.land_registry).bind(&settings.estate_registry).execute(&mut *tx).await.unwrap();
        sqlx::query("INSERT INTO land_authz.token_right(token_address,token_id,x,y,updated_block,updated_log) VALUES($1,$2::numeric,7,8,1,0)")
            .bind(&settings.land_registry).bind(&token).execute(&mut *tx).await.unwrap();
        sqlx::query("INSERT INTO land_authz.estate_land(land_token_id,estate_token_id,updated_block,updated_log) VALUES($1::numeric,500,1,0)")
            .bind(&token).execute(&mut *tx).await.unwrap();
        let mut raw = json!({"place_id":id,"x":7,"y":8,"user":"0xabc"})
            .as_object()
            .unwrap()
            .clone();
        enrich(&mut tx, &mut raw, None, EVENTS, Some(&places), None)
            .await
            .unwrap();
        assert_eq!(raw["estate_id"], "500");
        assert_eq!(raw["estate_name"], Value::Null);
        sqlx::query(r#"UPDATE explore.place SET raw=raw || '{"estate_id":"500","estate_name":"Known estate"}' WHERE id=$1"#)
            .bind(&id).execute(&mut *tx).await.unwrap();
        enrich(&mut tx, &mut raw, None, EVENTS, Some(&places), None)
            .await
            .unwrap();
        assert_eq!(
            raw["estate_name"], "Known estate",
            "matching native identity preserves its known name"
        );
        sqlx::query(r#"UPDATE explore.place SET raw=raw || '{"estate_id":"old","estate_name":"Old estate"}' WHERE id=$1"#)
            .bind(&id).execute(&mut *tx).await.unwrap();
        sqlx::query("DELETE FROM land_authz.estate_land WHERE land_token_id=$1::numeric")
            .bind(&token)
            .execute(&mut *tx)
            .await
            .unwrap();
        enrich(&mut tx, &mut raw, None, EVENTS, Some(&places), None)
            .await
            .unwrap();
        assert_eq!(
            raw["estate_id"],
            Value::Null,
            "published non-membership removes stale metadata"
        );
        sqlx::query("UPDATE land_authz.index_cursor SET folded_at=timezone('UTC',now())-interval '31 minutes' WHERE network=$1").bind(&settings.network).execute(&mut *tx).await.unwrap();
        enrich(&mut tx, &mut raw, None, EVENTS, Some(&places), None)
            .await
            .unwrap();
        assert_eq!(
            raw["estate_id"], "old",
            "unready authority retains known catalogue metadata"
        );
        sqlx::query(
            "UPDATE land_authz.index_cursor SET folded_at=timezone('UTC',now()) WHERE network=$1",
        )
        .bind(&settings.network)
        .execute(&mut *tx)
        .await
        .unwrap();
        sqlx::query("INSERT INTO land_authz.estate_land(land_token_id,estate_token_id,updated_block,updated_log) VALUES($1::numeric,500,1,0)")
            .bind(&token).execute(&mut *tx).await.unwrap();
        raw.insert("world".into(), json!(true));
        raw.remove("place_id");
        raw.insert("estate_id".into(), json!("unchanged-world-fact"));
        let previous = raw.clone();
        enrich(
            &mut tx,
            &mut raw,
            Some(&previous),
            EVENTS,
            Some(&places),
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            raw["estate_id"], "unchanged-world-fact",
            "world enrichment never consults a fresh parcel index at the same coordinates"
        );
        tx.rollback().await.unwrap();
    }

    #[tokio::test]
    async fn missing_sources_preserve_stored_facts_until_the_location_changes() {
        let Some(pool) = crate::db::scratch::pool(1).await else {
            return;
        };
        let mut conn = pool.acquire().await.unwrap();
        let mut raw=json!({"user":"missing-profile","place_id":"missing-place","user_name":"Stored creator","scene_name":"Stored scene","estate_id":"stored-estate","estate_name":"Stored estate","x":1,"y":2,"image":"/poster/kept.webp"}).as_object().unwrap().clone();
        let previous = raw.clone();
        enrich(&mut conn, &mut raw, Some(&previous), EVENTS, None, None)
            .await
            .unwrap();
        for key in [
            "user_name",
            "scene_name",
            "estate_id",
            "estate_name",
            "image",
        ] {
            assert_eq!(raw[key], previous[key]);
        }
        let previous = raw.clone();
        raw.insert("x".into(), json!(5));
        raw.insert("place_id".into(), Value::Null);
        enrich(&mut conn, &mut raw, Some(&previous), EVENTS, None, None)
            .await
            .unwrap();
        assert_eq!(raw["user_name"], "Stored creator");
        for key in ["scene_name", "estate_id", "estate_name"] {
            assert!(raw[key].is_null(), "{key} belongs to the old location");
        }
        assert_eq!(raw["image"], "/poster/kept.webp");
        // Empty keys have no source; they must not replace stored facts.
        raw.insert("user".into(), json!(""));
        let previous = raw.clone();
        enrich(&mut conn, &mut raw, Some(&previous), EVENTS, None, None)
            .await
            .unwrap();
        assert_eq!(raw["user_name"], "Stored creator");
        raw.insert(
            "image".into(),
            json!("https://cdn.example.org/last-known-scene.png"),
        );
        raw.insert("_image_source".into(), json!("generated"));
        let previous = raw.clone();
        enrich(&mut conn, &mut raw, Some(&previous), EVENTS, None, None)
            .await
            .unwrap();
        assert_eq!(
            raw["image"], "https://cdn.example.org/last-known-scene.png",
            "same-location source miss retains a generated poster"
        );
        let previous = raw.clone();
        raw.insert("x".into(), json!(8));
        enrich(&mut conn, &mut raw, Some(&previous), EVENTS, None, None)
            .await
            .unwrap();
        assert_eq!(
            raw["image"], "https://api.decentraland.org/v1/parcels/8/2/map.png",
            "a move regenerates the parcel map poster (createEvent.ts:215-219)"
        );
    }

    #[test]
    fn authored_targets_use_the_configured_base_and_legacy_local_targets_refresh() {
        const BASE: &str = "https://node.example.org/gateway/jump/";
        assert_eq!(
            jump_in_url(BASE, None, 0, 0),
            "https://node.example.org/gateway/jump/events?position=0%2C0"
        );
        assert_eq!(
            jump_in_url(BASE, Some("myworld.dcl.eth"), 0, 0),
            "https://node.example.org/gateway/jump/events?position=0%2C0&realm=myworld.dcl.eth"
        );
        let body: super::super::moderation::CreateEvent=serde_json::from_value(json!({"name":"World","start_at":"2099-06-01T18:00:00Z","duration":3600000,"world":true,"server":"hello.dcl.eth&position=1,2","x":0,"y":0})).unwrap();
        let now = chrono::Utc::now();
        let doc = super::super::moderation::build_create_raw(
            &body,
            "creator",
            "2099-06-01T18:00:00Z".parse().unwrap(),
            None,
            true,
            now,
            BASE,
        )
        .unwrap();
        assert_eq!(
            doc["url"],
            "https://node.example.org/gateway/jump/events?position=0%2C0&realm=hello.dcl.eth%26position%3D1%2C2"
        );
        for url in [
            "https://decentraland.org/jump/events?position=0%2C0&realm=hello.dcl.eth%26position%3D1%2C2",
            "https://decentraland.org/play/?realm=hello.dcl.eth%26position%3D1%2C2",
            "https://decentraland.org/play/?realm=hello.dcl.eth&position=1,2",
        ] {
            let mut previous = doc.as_object().unwrap().clone();
            previous.insert("url".into(), json!(url));
            let mut edited = previous.clone();
            edited.insert("name".into(), json!("Renamed world"));
            refresh_target(BASE, &mut edited, &previous);
            assert_eq!(edited["url"], url);
            edited.insert("server".into(), json!("new.dcl.eth&position=3,4"));
            refresh_target(BASE, &mut edited, &previous);
            assert_eq!(
                edited["url"],
                "https://node.example.org/gateway/jump/events?position=0%2C0&realm=new.dcl.eth%26position%3D3%2C4"
            );
        }
    }

    #[test]
    fn generated_targets_follow_location_but_external_targets_survive() {
        let mut raw = json!({"url":"https://decentraland.org/play/?position=1%2C2","x":4,"y":-5})
            .as_object()
            .unwrap()
            .clone();
        let previous = json!({"url":raw["url"],"x":1,"y":2})
            .as_object()
            .unwrap()
            .clone();
        refresh_target(LEGACY_JUMP_BASE, &mut raw, &previous);
        assert_eq!(
            raw["url"],
            "https://decentraland.org/jump/events?position=4%2C-5"
        );
        let previous = raw.clone();
        raw.insert("world".into(), json!(true));
        raw.insert("server".into(), json!("hello.dcl.eth&position=1,2"));
        refresh_target(LEGACY_JUMP_BASE, &mut raw, &previous);
        assert_eq!(
            raw["url"],
            "https://decentraland.org/jump/events?position=4%2C-5&realm=hello.dcl.eth%26position%3D1%2C2"
        );
        raw.insert("url".into(), json!("https://example.org/event"));
        refresh_target(LEGACY_JUMP_BASE, &mut raw, &previous);
        assert_eq!(raw["url"], "https://example.org/event");
        raw.insert(
            "url".into(),
            json!("https://decentraland.org/play/?realm=custom.dcl.eth&position=1,2"),
        );
        refresh_target(LEGACY_JUMP_BASE, &mut raw, &previous);
        assert_eq!(
            raw["url"], "https://decentraland.org/play/?realm=custom.dcl.eth&position=1,2",
            "a play link that was never this node's generated target is custom"
        );
    }

    #[test]
    fn external_targets_and_operator_replacements_are_preserved() {
        const BASE: &str = "https://node.example.org/jump";
        for url in [
            "https://decentraland.org/jump/worlds?position=0%2C0",
            "https://decentraland.org/jump/events?position=0%2C0&other=custom",
            "https://decentraland.org/jump-lookalike/events?position=0%2C0",
            "https://node.example.org.example.net/jump/events?position=0%2C0",
            "https://node.example.org/jump/events?position=0%2C0",
        ] {
            let before = Map::from_iter([("url".into(), json!(url))]);
            let mut edited = before.clone();
            edited.insert("x".into(), json!(2));
            refresh_target(BASE, &mut edited, &before);
            assert_eq!(edited["url"], url);
        }
        let before = Map::from_iter([("url".into(), json!("https://organizer.example.org/"))]);
        let replacement = jump_in_url(BASE, None, 0, 0);
        let mut edited =
            Map::from_iter([("url".into(), json!(replacement)), ("x".into(), json!(2))]);
        refresh_target(BASE, &mut edited, &before);
        assert_eq!(edited["url"], replacement);
    }

    #[test]
    fn persisted_event_urls_require_a_public_destination() {
        for base in [
            "",
            "/jump",
            "http://127.0.0.1:1234/jump",
            "https://node.example.org/jump?q=1",
            "https://test-user@node.example.org/jump",
        ] {
            assert_eq!(
                jump_in_url(base, None, 0, 0),
                "https://decentraland.org/jump/events?position=0%2C0"
            );
        }
    }

    /// `createEvent.ts:209-224`: the land map or the events site's default.
    #[test]
    fn default_posters_follow_the_location() {
        let land = json!({"x":10,"y":-3}).as_object().unwrap().clone();
        assert_eq!(
            default_image(&land, EVENTS),
            "https://api.decentraland.org/v1/parcels/10/-3/map.png"
        );
        let estate = json!({"x":10,"y":-3,"estate_id":"42"})
            .as_object()
            .unwrap()
            .clone();
        assert_eq!(
            default_image(&estate, EVENTS),
            "https://api.decentraland.org/v1/estates/42/map.png"
        );
        let world = json!({"x":0,"y":0,"world":true,"server":"w.dcl.eth"})
            .as_object()
            .unwrap()
            .clone();
        for base in [
            EVENTS,
            "http://events.decentraland.org",
            "https://Events.Decentraland.org",
            "http://events.decentraland.org:80",
            "https://events.decentraland.org:443",
            "https://decentraland.org/events",
            "https://decentraland.org/events/",
        ] {
            assert_eq!(
                default_image(&world, base),
                crate::node_assets::DEFAULT_EVENT_IMAGE
            );
        }
        assert_eq!(
            default_image(&world, "https://events.example.org/"),
            "https://events.example.org/images/event-default.jpg"
        );
        for base in [
            "https://decentraland.org/Events",
            "https://events.decentraland.org.",
            "https://events.decentraland.org:444",
        ] {
            assert_eq!(
                default_image(&world, base),
                format!("{base}/images/event-default.jpg")
            );
        }
    }

    #[tokio::test]
    async fn a_relative_default_remains_origin_independent_when_catalogue_metadata_is_missing() {
        let Some(pool) = crate::db::scratch::pool(2).await else {
            return;
        };
        let mut raw = json!({"image":super::super::posters::DEFAULT_EVENT_IMAGE,"_image_source":"generated","x":1,"y":2}).as_object().unwrap().clone();
        let previous = raw.clone();
        enrich(
            &mut pool.acquire().await.unwrap(),
            &mut raw,
            Some(&previous),
            EVENTS,
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!(raw["image"], super::super::posters::DEFAULT_EVENT_IMAGE);
    }
}
