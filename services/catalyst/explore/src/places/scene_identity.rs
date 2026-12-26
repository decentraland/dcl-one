//! The stable identity of a world scene (`explore.world_scene_place`), its
//! shared place UUID used by discovery and storage, kept by
//! Places' overlap rule (`decentraland/places` at
//! `ba6674f6f13c2715be3e480d4b01b6979cde79fc`,
//! `src/entities/CheckScenes/task/resolveWorldDeployment.ts`, the source of the
//! place id the old world-storage keyed rows on): a scene now standing on a
//! footprint that overlaps exactly one active identity of its world keeps it,
//! and the identity takes the new footprint (a moved base included); one
//! overlapping none or several gets a new identity, and every overlapped one
//! is deactivated. A new identity is derived from the deployment that creates
//! it ([`super::world_deployment_place_id`]), the value Places derives too;
//! the identities minted before that rule are random and stay as they are.
//! The disable and the content rating an operator decided last for the retired
//! identities of a parcel carry over to the identity that takes the parcel: a
//! new one, or a kept one whose footprint gains it.
//! Every `worlds.world_scenes` write calls [`assign`] for the scenes it wrote
//! and [`retire_orphans`] after its deletes, in its own transaction under the
//! world row; storage rows are never deleted here.

use sqlx::PgConnection;
use uuid::Uuid;

/// Shared read binding: an active place refers to precisely one live
/// deployment in the same world. Catalogue freshness and discovery use this
/// same relation rather than guessing locality from the world alone.
pub const BOUND_WORLD_SCENE_FROM: &str = "FROM explore.world_scene_place p \
    JOIN worlds.world_scenes s ON p.active AND s.world_name = p.world_name AND s.entity_id = p.entity_id \
    JOIN worlds.worlds w ON w.name = p.world_name";

/// Whether catalogue id `column` names a world-scene identity, in any UUID
/// spelling (`urn:uuid:`, any case); such a scene shadows that row.
pub fn is_scene_id_sql(column: &str) -> String {
    format!(
        "EXISTS (SELECT 1 FROM explore.world_scene_place scene WHERE scene.identity = CASE WHEN pg_input_is_valid(regexp_replace({column}, '^urn:uuid:', '', 'i'), 'uuid') THEN regexp_replace({column}, '^urn:uuid:', '', 'i')::uuid END)"
    )
}

pub const LOCAL_WORLD_SCENE: &str = "(s.mirror_source IS NULL AND w.mirror_source IS NULL)";

/// Locks the active identities of `worlds` in identity order, the order the
/// ranking writes take, so a reconcile and a ranking replace cannot deadlock.
async fn lock_worlds(conn: &mut PgConnection, worlds: &[String]) -> Result<(), sqlx::Error> {
    sqlx::query(
        "SELECT 1 FROM explore.world_scene_place WHERE world_name = ANY($1) AND active ORDER BY identity FOR UPDATE",
    )
    .bind(worlds)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Applies the overlap rule to a scene of `world` now standing on `parcels`
/// and returns its identity; `None` for an empty footprint (no scope).
pub async fn assign(
    conn: &mut PgConnection,
    world: &str,
    entity_id: &str,
    parcels: &[String],
) -> Result<Option<Uuid>, sqlx::Error> {
    if parcels.is_empty() {
        return Ok(None);
    }
    lock_worlds(conn, std::slice::from_ref(&world.to_string())).await?;
    // A world can hold tens of thousands of active parcels, and this runs
    // under the locks taken above, so its parcels are probed against this
    // footprint as a hash semi-join. `FOR UPDATE` cannot take `DISTINCT`,
    // hence `identity IN (…)`, bounded to the world's active rows on both
    // sides so that a generic plan cannot read other worlds.
    let overlapped: Vec<Uuid> = sqlx::query_scalar(
        "SELECT identity FROM explore.world_scene_place WHERE world_name = $1 AND active AND identity IN ( \
           SELECT p.identity FROM explore.world_scene_place p CROSS JOIN LATERAL unnest(p.parcels) AS x(parcel) \
           WHERE p.world_name = $1 AND p.active AND x.parcel IN (SELECT unnest($2::text[]))) \
         ORDER BY identity FOR UPDATE",
    )
    .bind(world)
    .bind(parcels)
    .fetch_all(&mut *conn)
    .await?;
    if let [kept] = overlapped[..] {
        let gained: Option<Vec<String>> = sqlx::query_scalar(
            "UPDATE explore.world_scene_place p SET parcels = $2::text[], entity_id = $3, updated_at = timezone('UTC', now()) \
             FROM explore.world_scene_place was WHERE p.identity = $1 AND was.identity = $1 \
               AND (p.parcels IS DISTINCT FROM $2::text[] OR p.entity_id IS DISTINCT FROM $3) \
             RETURNING ARRAY(SELECT unnest($2::text[]) EXCEPT SELECT unnest(was.parcels))",
        )
        .bind(kept)
        .bind(parcels)
        .bind(entity_id)
        .fetch_optional(&mut *conn)
        .await?;
        if let Some(gained) = gained.filter(|gained| !gained.is_empty()) {
            carry_moderation(conn, world, kept, &gained).await?;
        }
        return Ok(Some(kept));
    }
    sqlx::query(
        "UPDATE explore.world_scene_place SET active = false, entity_id = NULL, updated_at = timezone('UTC', now()) \
         WHERE identity = ANY($1)",
    )
    .bind(&overlapped)
    .execute(&mut *conn)
    .await?;
    // A new identity is the one Places derives for the same deployment. An
    // identity already on record under that id was created by this entity in
    // this world earlier: it moved to other parcels and is still active, or it
    // was retired. Neither is bound to this deployment (a retired identity
    // never is again), so the scene gets a random one, as Places does for a
    // world place whose derived id is taken.
    let derived = super::world_deployment_place_id(world, entity_id);
    let taken: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM explore.world_scene_place WHERE identity = $1)",
    )
    .bind(derived)
    .fetch_one(&mut *conn)
    .await?;
    let minted = if taken { Uuid::new_v4() } else { derived };
    sqlx::query(
        "INSERT INTO explore.world_scene_place (world_name, identity, parcels, entity_id) VALUES ($1, $2, $3::text[], $4)",
    )
    .bind(world)
    .bind(minted)
    .bind(parcels)
    .bind(entity_id)
    .execute(&mut *conn)
    .await?;
    carry_moderation(conn, world, minted, parcels).await?;
    Ok(Some(minted))
}

/// Taken before a deployment reads the decisions to carry, and by a decision on
/// a scene whose World has no row to lock: they run one after the other. Kept
/// until the transaction ends. The retired scenes are not locked instead: a
/// ranking run locks them and the active ones in one order.
pub(super) async fn lock_carry(conn: &mut PgConnection, world: &str) -> Result<(), sqlx::Error> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('explore.carry:' || $1, 0))")
        .bind(world)
        .execute(conn)
        .await?;
    Ok(())
}

/// Copies onto `identity` the disable and the content rating an operator
/// decided last for the retired scenes that held `parcels` (all of a new
/// identity's, only the gained ones of a kept one's), each on its own: of the
/// last decision per parcel, whoever held it last, the newest, and a disable
/// before an enable. `updated_at` is of the whole row, so each counts from its
/// own time: a disable or an enable from `disabled_at`, and a rating, with its
/// author, from its log row, the newest one with the rating in force that the
/// scene took. `identity` keeps both times for the next carry.
/// Without its own time a decision counts from `updated_at`, or from the
/// scene's retirement when that is earlier. A log row that does not say whether
/// it was taken counts when it is no later than the overlay row.
/// A rating older than the operator's rating of the whole world, timed the
/// same way, does not carry over: a scene without one shows the world's.
/// `set_by` and `updated_at` go together: the rating's when it is newer than
/// the row the disable or enable comes from, else that row's. A field already
/// decided for `identity` stays, however old, and so does its row's pair when
/// it is newer.
/// `$3` is unnested: as an `ANY` array a generic plan would compare every parcel
/// with every parcel.
async fn carry_moderation(
    conn: &mut PgConnection,
    world: &str,
    identity: Uuid,
    parcels: &[String],
) -> Result<(), sqlx::Error> {
    lock_carry(conn, world).await?;
    sqlx::query(
        "WITH own AS (SELECT disabled, content_rating FROM explore.place_moderation WHERE place_id = $1), \
         held AS ( \
           SELECT x.parcel, p.updated_at AS retired_at, LEAST(m.updated_at, p.updated_at) AS decided_at, m.* \
           FROM explore.world_scene_place p CROSS JOIN LATERAL unnest(p.parcels) AS x(parcel) \
           JOIN explore.place_moderation m ON m.place_id = p.identity::text \
           WHERE p.world_name = $2 AND NOT p.active AND x.parcel IN (SELECT unnest($3::text[]))), \
         disable AS ( \
           SELECT * FROM (SELECT DISTINCT ON (parcel) * FROM held WHERE disabled IS NOT NULL \
                          ORDER BY parcel, COALESCE(disabled_at, decided_at) DESC, retired_at DESC, disabled DESC) last \
           WHERE (SELECT disabled FROM own) IS NULL \
           ORDER BY disabled DESC, COALESCE(disabled_at, decided_at) DESC LIMIT 1), \
         world AS ( \
           SELECT COALESCE(l.created_at, m.updated_at) AS rated_at FROM explore.place_moderation m \
           LEFT JOIN LATERAL (SELECT created_at FROM explore.place_content_ratings \
                              WHERE entity_id = m.place_id AND update_rating = m.content_rating AND (taken OR (taken IS NULL AND created_at <= m.updated_at)) \
                              ORDER BY created_at DESC LIMIT 1) l ON true \
           WHERE m.place_id = $2 AND m.content_rating IS NOT NULL), \
         rating AS ( \
           SELECT h.content_rating, COALESCE(l.moderator, h.set_by) AS rated_by, COALESCE(l.created_at, h.decided_at) AS rated_at, \
                  l.entity_type, l.original_rating, l.comment \
           FROM held h \
           LEFT JOIN LATERAL (SELECT * FROM explore.place_content_ratings \
                              WHERE entity_id = h.place_id AND update_rating = h.content_rating AND (taken OR (taken IS NULL AND created_at <= h.updated_at)) \
                              ORDER BY created_at DESC LIMIT 1) l ON true \
           WHERE h.content_rating IS NOT NULL AND (SELECT content_rating FROM own) IS NULL \
             AND NOT EXISTS (SELECT 1 FROM world WHERE rated_at > COALESCE(l.created_at, h.decided_at)) \
           ORDER BY rated_at DESC, h.retired_at DESC LIMIT 1), \
         logged AS ( \
           INSERT INTO explore.place_content_ratings (id, entity_id, entity_type, original_rating, update_rating, moderator, comment, created_at, taken) \
           SELECT gen_random_uuid(), $1, entity_type, original_rating, content_rating, rated_by, comment, rated_at, true \
           FROM rating WHERE entity_type IS NOT NULL) \
         INSERT INTO explore.place_moderation AS m (place_id, disabled, content_rating, reason, set_by, updated_at, disabled_at) \
         SELECT $1, d.disabled, r.content_rating, d.reason, \
                CASE WHEN r.rated_at > GREATEST(d.decided_at, d.disabled_at) THEN r.rated_by ELSE COALESCE(d.set_by, r.rated_by) END, \
                GREATEST(d.decided_at, d.disabled_at, r.rated_at), COALESCE(d.disabled_at, d.decided_at) \
         FROM disable d FULL JOIN rating r ON true \
         ON CONFLICT (place_id) DO UPDATE SET \
           disabled = COALESCE(m.disabled, EXCLUDED.disabled), \
           content_rating = COALESCE(m.content_rating, EXCLUDED.content_rating), \
           reason = CASE WHEN m.disabled IS NULL THEN EXCLUDED.reason ELSE m.reason END, \
           disabled_at = CASE WHEN m.disabled IS NULL THEN EXCLUDED.disabled_at ELSE m.disabled_at END, \
           set_by = CASE WHEN EXCLUDED.updated_at > m.updated_at THEN EXCLUDED.set_by ELSE m.set_by END, \
           updated_at = GREATEST(m.updated_at, EXCLUDED.updated_at)",
    )
    .bind(identity.to_string())
    .bind(world)
    .bind(parcels)
    .execute(conn)
    .await?;
    Ok(())
}

/// Deactivates the active identities of `worlds` no scene stands on any more
/// (an undeploy, an unlist, a retired mirrored scene).
pub async fn retire_orphans(
    conn: &mut PgConnection,
    worlds: &[String],
) -> Result<u64, sqlx::Error> {
    if worlds.is_empty() {
        return Ok(0);
    }
    lock_worlds(conn, worlds).await?;
    Ok(sqlx::query(
        "UPDATE explore.world_scene_place i SET active = false, entity_id = NULL, updated_at = timezone('UTC', now()) \
         WHERE i.world_name = ANY($1) AND i.active AND NOT EXISTS ( \
           SELECT 1 FROM worlds.world_scenes s WHERE s.world_name = i.world_name AND s.entity_id = i.entity_id)",
    )
    .bind(worlds)
    .execute(conn)
    .await?
    .rows_affected())
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::PgPool;

    /// Between a decision, timed by this process, and a retirement, timed by the
    /// database: the clocks of the two can be some milliseconds apart.
    const CLOCKS: std::time::Duration = std::time::Duration::from_millis(50);

    /// A footprint overlaps an identity of its world when they share any
    /// parcel, wherever it sits in either array and however often it repeats;
    /// another world's identity and a retired one never count.
    #[tokio::test]
    async fn assign_overlaps_an_active_identity_of_its_world_on_any_shared_parcel() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let world = "overlap.dcl.eth";
        let seed = |world: &'static str, parcels: &'static [&'static str], active: bool| {
            let pool = pool.clone();
            async move {
                let identity = Uuid::new_v4();
                sqlx::query(
                    "INSERT INTO explore.world_scene_place (world_name, identity, parcels, entity_id, active) \
                     VALUES ($1, $2, $3, $4, $5)",
                )
                .bind(world)
                .bind(identity)
                .bind(parcels.iter().map(|p| p.to_string()).collect::<Vec<_>>())
                .bind(active.then(|| format!("seed-{identity}")))
                .bind(active)
                .execute(&pool)
                .await
                .unwrap();
                identity
            }
        };
        // Shares only its last parcel with the first footprint below.
        let a = seed(world, &["0,0", "0,1", "0,2", "0,9"], true).await;
        let b = seed(world, &["5,5", "5,6"], true).await;
        let elsewhere = seed("other.dcl.eth", &["0,9", "9,9", "7,7"], true).await;
        let retired = seed(world, &["0,9", "9,9", "7,7"], false).await;
        let active = |identity: Uuid| {
            let pool = pool.clone();
            async move {
                sqlx::query_scalar::<_, bool>(
                    "SELECT active FROM explore.world_scene_place WHERE identity = $1",
                )
                .bind(identity)
                .fetch_one(&pool)
                .await
                .unwrap()
            }
        };
        let footprint =
            |parcels: &[&str]| parcels.iter().map(|p| p.to_string()).collect::<Vec<_>>();

        // One overlapped (`a`, on its last parcel, named twice here): it is kept.
        let mut tx = pool.begin().await.unwrap();
        let kept = assign(&mut tx, world, "e1", &footprint(&["9,9", "0,9", "0,9"]))
            .await
            .unwrap();
        tx.commit().await.unwrap();
        assert_eq!(kept, Some(a));

        // Two overlapped (`a` now on 9,9 and `b` on 5,6): a new identity, both retired.
        let mut tx = pool.begin().await.unwrap();
        let minted = assign(&mut tx, world, "e2", &footprint(&["5,6", "9,9"]))
            .await
            .unwrap()
            .unwrap();
        tx.commit().await.unwrap();
        assert!(minted != a && minted != b);
        assert_eq!((active(a).await, active(b).await), (false, false));

        // None of its world overlapped: a new identity.
        let mut tx = pool.begin().await.unwrap();
        let fresh = assign(&mut tx, world, "e3", &footprint(&["7,7"]))
            .await
            .unwrap()
            .unwrap();
        tx.commit().await.unwrap();
        assert!(![a, b, minted, elsewhere, retired].contains(&fresh));
        assert_eq!(
            (
                active(elsewhere).await,
                active(retired).await,
                active(minted).await
            ),
            (true, false, true)
        );
    }

    /// An operator's disable and rating of a scene hold for the identity its
    /// parcels get after an undeploy, through any number of them, until the
    /// operator decides otherwise for the newer one. A scene on other parcels
    /// or of another world takes neither.
    #[tokio::test]
    async fn a_scene_deployed_again_keeps_the_operators_decision() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let world = "again.dcl.eth";
        sqlx::query("INSERT INTO worlds.worlds (name) VALUES ($1), ('other.dcl.eth')")
            .bind(world)
            .execute(&pool)
            .await
            .unwrap();
        let deploy = async |world: &str, entity: &str, parcels: &[&str]| {
            let parcels: Vec<String> = parcels.iter().map(|p| p.to_string()).collect();
            let mut tx = pool.begin().await.unwrap();
            let id = assign(&mut tx, world, entity, &parcels).await.unwrap();
            tx.commit().await.unwrap();
            id.unwrap()
        };
        // No deployment row stands behind these identities, so each is an orphan.
        let undeploy = async || {
            let mut tx = pool.begin().await.unwrap();
            retire_orphans(&mut tx, &[world.to_string()]).await.unwrap();
            tx.commit().await.unwrap();
        };
        let decide = async |id: Uuid, disabled: bool, rating: Option<&str>| {
            sqlx::query(
                "INSERT INTO explore.place_moderation (place_id, disabled, content_rating, highlighted, reason, set_by, disabled_at) \
                 VALUES ($1, $2, $3, true, 'moderation', 'operator', timezone('UTC', now())) \
                 ON CONFLICT (place_id) DO UPDATE SET disabled = EXCLUDED.disabled, content_rating = COALESCE(EXCLUDED.content_rating, explore.place_moderation.content_rating), disabled_at = EXCLUDED.disabled_at",
            )
            .bind(id.to_string())
            .bind(disabled)
            .bind(rating)
            .execute(&pool)
            .await
            .unwrap();
        };
        type Decision = (
            Option<bool>,
            Option<String>,
            Option<bool>,
            Option<String>,
            String,
            bool,
        );
        let decided = async |id: Uuid| -> Option<Decision> {
            sqlx::query_as(
                "SELECT disabled, content_rating, highlighted, reason, set_by, disabled_at IS NOT NULL \
                 FROM explore.place_moderation WHERE place_id = $1",
            )
            .bind(id.to_string())
            .fetch_optional(&pool)
            .await
            .unwrap()
        };
        let carried = |disabled, rating: Option<&str>| {
            Some((
                Some(disabled),
                rating.map(str::to_owned),
                None,
                Some("moderation".to_owned()),
                "operator".to_owned(),
                true,
            ))
        };

        let first = deploy(world, "e1", &["0,0", "0,1"]).await;
        decide(first, true, Some("R")).await;
        undeploy().await;
        let again = deploy(world, "e1", &["0,1", "0,2"]).await;
        assert_ne!(again, first);
        assert_eq!(decided(again).await, carried(true, Some("R")));
        undeploy().await;
        let third = deploy(world, "e2", &["0,2"]).await;
        assert_eq!(decided(third).await, carried(true, Some("R")));

        let away = deploy(world, "e3", &["9,9"]).await;
        assert_eq!(decided(away).await, None);
        assert_eq!(
            decided(deploy("other.dcl.eth", "e1", &["0,2"]).await).await,
            None
        );

        // One scene over a disabled and an undecided one is disabled.
        let merged = deploy(world, "e4", &["0,2", "9,9"]).await;
        assert!(merged != third && merged != away);
        assert_eq!(decided(merged).await, carried(true, Some("R")));

        // Enabled again, it stays so.
        decide(merged, false, None).await;
        undeploy().await;
        let enabled = deploy(world, "e5", &["0,2", "9,9"]).await;
        assert_eq!(decided(enabled).await, carried(false, Some("R")));
    }

    /// The disable and the rating of a new identity come each from the last
    /// decision on it: per parcel the last one made, whoever held the parcel
    /// after; over several parcels the newest, and a disable before an enable.
    #[tokio::test]
    async fn a_new_identity_takes_the_disable_and_the_rating_each_on_its_own() {
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
            return;
        };
        type Fields = (Option<bool>, Option<&'static str>);
        type Scenes = [(&'static str, Fields)];
        // The retired scenes in the order they were retired and decided, each
        // on one parcel; `(None, None)` is one without a decision.
        let cases: [(&str, &Scenes, Fields); 6] = [
            (
                "an enabled scene and a newer rated one",
                &[("0,0", (Some(false), None)), ("0,1", (None, Some("R")))],
                (Some(false), Some("R")),
            ),
            (
                "a disabled scene and a rated one",
                &[
                    ("0,0", (Some(false), Some("T"))),
                    ("0,1", (Some(true), None)),
                ],
                (Some(true), Some("T")),
            ),
            (
                "a disabled rated scene and a newer rated one",
                &[
                    ("0,0", (Some(true), Some("R"))),
                    ("0,1", (Some(false), Some("E"))),
                ],
                (Some(true), Some("E")),
            ),
            (
                "a later holder that was only rated",
                &[("0,0", (Some(true), None)), ("0,0", (None, Some("E")))],
                (Some(true), Some("E")),
            ),
            (
                "a later holder without a decision",
                &[("0,0", (Some(true), Some("R"))), ("0,0", (None, None))],
                (Some(true), Some("R")),
            ),
            (
                "a later holder that was enabled",
                &[
                    ("0,0", (Some(true), Some("R"))),
                    ("0,0", (Some(false), Some("T"))),
                ],
                (Some(false), Some("T")),
            ),
        ];
        let mut carried = Vec::new();
        for (n, (_, retired, _)) in cases.iter().enumerate() {
            let world = format!("merge{n}.dcl.eth");
            for (minute, (parcel, (disabled, rating))) in (0i32..).zip(*retired) {
                let identity = Uuid::new_v4();
                sqlx::query(
                    "INSERT INTO explore.world_scene_place (world_name, identity, parcels, active, updated_at) \
                     VALUES ($1, $2, ARRAY[$3], false, timestamp '2026-01-01' + make_interval(mins => $4))",
                )
                .bind(&world)
                .bind(identity)
                .bind(parcel)
                .bind(minute)
                .execute(&pool)
                .await
                .unwrap();
                sqlx::query(
                    "INSERT INTO explore.place_moderation (place_id, disabled, content_rating, set_by, updated_at) \
                     SELECT $1, $2, $3, 'operator', timestamp '2026-01-01' + make_interval(mins => $4) \
                     WHERE $2 IS NOT NULL OR $3 IS NOT NULL",
                )
                .bind(identity.to_string())
                .bind(disabled)
                .bind(rating)
                .bind(minute)
                .execute(&pool)
                .await
                .unwrap();
            }
            let mut conn = pool.acquire().await.unwrap();
            let footprint = ["0,0".to_owned(), "0,1".to_owned()];
            let minted = assign(&mut conn, &world, "e", &footprint)
                .await
                .unwrap()
                .unwrap();
            let fields: (Option<bool>, Option<String>) = sqlx::query_as(
                "SELECT disabled, content_rating FROM explore.place_moderation WHERE place_id = $1",
            )
            .bind(minted.to_string())
            .fetch_one(&mut *conn)
            .await
            .unwrap();
            carried.push(fields);
        }
        let wrong: Vec<_> = cases
            .iter()
            .zip(&carried)
            .filter(|((_, _, (disabled, rating)), got)| {
                (*disabled, *rating) != (got.0, got.1.as_deref())
            })
            .map(|((case, _, expected), got)| (case, expected, got))
            .collect();
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    /// Of two merged scenes the rating and the disable decided last count, at
    /// their own times: a later decision on another field moves neither, nor
    /// does deploying the scenes again before. The row names the author and the
    /// time of one decision.
    #[tokio::test]
    async fn a_later_decision_on_another_field_does_not_make_a_rating_newer() {
        use super::super::moderation::{Context, Decision, Target, apply_with};
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
            return;
        };
        let rate = |code: &str| Decision::Rating(code.to_owned());
        let disable = |reason: &str| Decision::Disabled {
            disabled: true,
            reason: Some(reason.to_owned()),
        };
        let enable = Decision::Disabled {
            disabled: false,
            reason: None,
        };
        // Each case: the decisions in order, on the first or the second scene,
        // then the carried disable, reason and rating, and the decision whose
        // author and time the row has.
        type Carried = (Option<bool>, Option<&'static str>, Option<&'static str>);
        type Case = (&'static str, Vec<(usize, Decision)>, Carried, usize);
        let cases: [Case; 7] = [
            (
                "a scene disabled after the other one was rated",
                vec![(0, rate("E")), (1, rate("R")), (0, disable("moderation"))],
                (Some(true), Some("moderation"), Some("R")),
                2,
            ),
            (
                "an enabled scene and a newer rated one",
                vec![(0, enable.clone()), (1, rate("R"))],
                (Some(false), None, Some("R")),
                1,
            ),
            (
                "a rating that a disabled scene did not take",
                vec![
                    (0, rate("E")),
                    (0, disable("moderation")),
                    (1, rate("T")),
                    (0, rate("R")),
                ],
                (Some(true), Some("moderation"), Some("T")),
                2,
            ),
            (
                "a rating sent again that a disabled scene did not take",
                vec![
                    (0, rate("T")),
                    (0, disable("moderation")),
                    (1, rate("R")),
                    (0, rate("T")),
                ],
                (Some(true), Some("moderation"), Some("R")),
                2,
            ),
            (
                "the same, disabled again for another reason",
                vec![
                    (0, rate("T")),
                    (0, disable("moderation")),
                    (1, rate("R")),
                    (0, rate("T")),
                    (0, disable("opt_out")),
                ],
                (Some(true), Some("opt_out"), Some("R")),
                4,
            ),
            (
                "the same, then enabled",
                vec![
                    (0, rate("T")),
                    (0, disable("moderation")),
                    (1, rate("R")),
                    (0, rate("T")),
                    (0, enable.clone()),
                ],
                (Some(false), None, Some("R")),
                4,
            ),
            (
                "a scene rated after the other one was disabled",
                vec![
                    (0, disable("opt_out")),
                    (1, disable("moderation")),
                    (0, rate("E")),
                ],
                (Some(true), Some("moderation"), Some("E")),
                2,
            ),
        ];
        let mut wrong = Vec::new();
        let runs = (0..3).flat_map(|again| cases.iter().map(move |case| (again, case)));
        for (n, (again, (case, decisions, expected, named))) in runs.enumerate() {
            let world = format!("times{n}.dcl.eth");
            let mut conn = pool.acquire().await.unwrap();
            let mut scenes = Vec::new();
            for parcel in ["0,0", "0,1"] {
                let id = assign(&mut conn, &world, parcel, &[parcel.to_owned()]).await;
                scenes.push(id.unwrap().unwrap().to_string());
            }
            drop(conn);
            let mut times = Vec::new();
            for (step, (scene, decision)) in decisions.iter().enumerate() {
                // Decisions are kept to the millisecond.
                tokio::time::sleep(std::time::Duration::from_millis(2)).await;
                let target = Target::Place(&scenes[*scene]);
                let author = format!("operator-{step}");
                let applied = apply_with(&pool, target, decision, &author, Context::default());
                times.push(applied.await.unwrap().unwrap().at.naive_utc());
            }
            tokio::time::sleep(CLOCKS).await;
            let mut conn = pool.acquire().await.unwrap();
            for round in 0..again {
                let undeployed = retire_orphans(&mut conn, std::slice::from_ref(&world)).await;
                assert_eq!(undeployed.unwrap(), 2);
                for parcel in ["0,0", "0,1"] {
                    let entity = format!("{parcel}-{round}");
                    let id = assign(&mut conn, &world, &entity, &[parcel.to_owned()]).await;
                    id.unwrap().unwrap();
                }
            }
            let footprint = ["0,0".to_owned(), "0,1".to_owned()];
            let minted = assign(&mut conn, &world, "merged", &footprint).await;
            type Row = (
                Option<bool>,
                Option<String>,
                Option<String>,
                String,
                chrono::NaiveDateTime,
            );
            let row: Row = sqlx::query_as(
                "SELECT disabled, reason, content_rating, set_by, updated_at \
                 FROM explore.place_moderation WHERE place_id = $1",
            )
            .bind(minted.unwrap().unwrap().to_string())
            .fetch_one(&mut *conn)
            .await
            .unwrap();
            let step = times.iter().position(|at| *at == row.4);
            let got = (row.0, row.1.as_deref(), row.2.as_deref());
            if got != *expected || row.3 != format!("operator-{named}") || step != Some(*named) {
                wrong.push(format!(
                    "{case}, deployed again {again} times: expected {expected:?} of decision {named}, got {got:?} by {} at decision {step:?}",
                    row.3
                ));
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    /// While no scene stands on a parcel, a decision on the older of its two
    /// retired scenes is the last one there and carries over, and one on
    /// another field of it does not lift the later scene's disable.
    #[tokio::test]
    async fn a_decision_on_the_older_of_two_retired_scenes_carries_over() {
        use super::super::moderation::{Context, Decision, Target, apply_with};
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
            return;
        };
        let rate = |code: &str| Decision::Rating(code.to_owned());
        let disabled = |disabled: bool| Decision::Disabled {
            disabled,
            reason: disabled.then(|| "moderation".to_owned()),
        };
        // Each case: the decisions on the older scene, on the later one, then on
        // one of them once both are retired, and what the next scene takes.
        type Last = (usize, Decision);
        type Case = (
            &'static str,
            [Option<Decision>; 2],
            Last,
            (Option<bool>, Option<&'static str>),
        );
        let cases: [Case; 7] = [
            (
                "the older one rated again",
                [Some(rate("T")), None],
                (0, rate("R")),
                (None, Some("R")),
            ),
            (
                "the later one rated again",
                [Some(rate("T")), None],
                (1, rate("R")),
                (None, Some("R")),
            ),
            (
                "the older one disabled, the later one enabled before",
                [None, Some(disabled(false))],
                (0, disabled(true)),
                (Some(true), None),
            ),
            (
                "the older one enabled",
                [Some(disabled(true)), None],
                (0, disabled(false)),
                (Some(false), None),
            ),
            (
                "the older one enabled, the later one disabled before",
                [None, Some(disabled(true))],
                (0, disabled(false)),
                (Some(false), None),
            ),
            (
                "the older, enabled one rated, the later one disabled before",
                [Some(disabled(false)), Some(disabled(true))],
                (0, rate("E")),
                (Some(true), Some("E")),
            ),
            (
                "the older, enabled one highlighted, the later one disabled before",
                [Some(disabled(false)), Some(disabled(true))],
                (0, Decision::Highlighted(true)),
                (Some(true), None),
            ),
        ];
        let mut wrong = Vec::new();
        for (n, (case, before, last, expected)) in cases.iter().enumerate() {
            let world = format!("older{n}.dcl.eth");
            let parcels = ["0,0".to_owned()];
            let decide = async |scene: &str, decision: &Decision| {
                tokio::time::sleep(CLOCKS).await;
                apply_with(
                    &pool,
                    Target::Place(scene),
                    decision,
                    "operator",
                    Context::default(),
                )
                .await
                .unwrap()
                .unwrap();
                tokio::time::sleep(CLOCKS).await;
            };
            let deploy = async |entity: &str| {
                let mut conn = pool.acquire().await.unwrap();
                let id = assign(&mut conn, &world, entity, &parcels).await;
                id.unwrap().unwrap().to_string()
            };
            let mut scenes = Vec::new();
            for (entity, decision) in ["e1", "e2"].iter().zip(before) {
                let scene = deploy(entity).await;
                if let Some(decision) = decision {
                    decide(&scene, decision).await;
                }
                let mut conn = pool.acquire().await.unwrap();
                let undeployed = retire_orphans(&mut conn, std::slice::from_ref(&world)).await;
                assert_eq!(undeployed.unwrap(), 1);
                scenes.push(scene);
            }
            decide(&scenes[last.0], &last.1).await;
            let next = deploy("e3").await;
            let got: (Option<bool>, Option<String>, bool) = sqlx::query_as(
                "SELECT disabled, content_rating, updated_at >= COALESCE(disabled_at, updated_at) \
                 FROM explore.place_moderation WHERE place_id = $1",
            )
            .bind(&next)
            .fetch_one(&pool)
            .await
            .unwrap();
            if (got.0, got.1.as_deref()) != *expected || !got.2 {
                wrong.push(format!("{case}: expected {expected:?}, got {got:?}"));
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    /// Of a retired scene's rating and one of the whole world the newer holds,
    /// for a kept scene that gains the parcel and for a new one. A highlight of
    /// the world does not make its rating newer, nor does one sent again that
    /// the disabled world did not take, and a disable carries anyway.
    #[tokio::test]
    async fn a_newer_rating_of_the_whole_world_is_not_hidden() {
        use super::super::moderation::{Context, Decision, Target, apply_with};
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
            return;
        };
        let mut wrong = Vec::new();
        for (n, (world_last, kept)) in [(true, true), (true, false), (false, true), (false, false)]
            .into_iter()
            .enumerate()
        {
            let world = format!("rated{n}.dcl.eth");
            sqlx::query(
                "INSERT INTO explore.place (id, base_position, raw) VALUES ($1, '0,0', $2)",
            )
            .bind(&world)
            .bind(serde_json::json!({"world": true, "world_name": world}))
            .execute(&pool)
            .await
            .unwrap();
            let decide = async |target: Target<'_>, decision: Decision| {
                // Decisions are kept to the millisecond.
                tokio::time::sleep(std::time::Duration::from_millis(2)).await;
                let ctx = Context::default();
                let done = apply_with(&pool, target, &decision, "operator", ctx).await;
                assert!(done.unwrap().unwrap().written, "{decision:?}");
            };
            let deploy = async |entity: &str, parcels: &[&str]| {
                let parcels: Vec<String> = parcels.iter().map(|&p| p.to_owned()).collect();
                let mut conn = pool.acquire().await.unwrap();
                let id = assign(&mut conn, &world, entity, &parcels).await;
                id.unwrap().unwrap().to_string()
            };
            let retired = deploy("e1", &["0,0"]).await;
            let rate = |code: &str| Decision::Rating(code.to_owned());
            let disable = Decision::Disabled {
                disabled: true,
                reason: Some("moderation".to_owned()),
            };
            if world_last {
                decide(Target::Place(&retired), rate("T")).await;
                decide(Target::World(&world), rate("R")).await;
            } else {
                decide(Target::World(&world), rate("R")).await;
                decide(Target::Place(&retired), rate("T")).await;
                decide(Target::World(&world), disable.clone()).await;
                let (place, again) = (Target::Place(&world), rate("R"));
                let refused = apply_with(&pool, place, &again, "operator", Context::default());
                assert!(!refused.await.unwrap().unwrap().written);
                decide(Target::World(&world), Decision::Highlighted(true)).await;
            }
            decide(Target::Place(&retired), disable).await;
            let mut conn = pool.acquire().await.unwrap();
            let undeployed = retire_orphans(&mut conn, std::slice::from_ref(&world)).await;
            assert_eq!(undeployed.unwrap(), 1);
            drop(conn);
            let scene = if kept {
                let scene = deploy("e2", &["0,1"]).await;
                assert_eq!(deploy("e3", &["0,1", "0,0"]).await, scene);
                scene
            } else {
                deploy("e2", &["0,0"]).await
            };
            let got: (Option<bool>, Option<String>) = sqlx::query_as(
                "SELECT disabled, content_rating FROM explore.place_moderation WHERE place_id = $1",
            )
            .bind(&scene)
            .fetch_one(&pool)
            .await
            .unwrap();
            let expected = (Some(true), (!world_last).then(|| "T".to_owned()));
            if got != expected {
                wrong.push(format!(
                    "world rated last {world_last}, kept scene {kept}: got {got:?}"
                ));
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    /// A new identity whose id an operator already decided on, as a row of the
    /// catalogue, keeps those decisions and takes only the other fields. The
    /// log gets the rating it took, with its time, author and comment.
    #[tokio::test]
    async fn a_new_identity_keeps_what_was_decided_for_its_id_before() {
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
            return;
        };
        let mut conn = pool.acquire().await.unwrap();
        // The retired scene was rated at minute 1 and disabled at minute 3.
        // Each case: what the new id has (disable, highlight, rating) and the
        // minute of it, then its row, and how many log rows it gets.
        type Own = (Option<bool>, Option<bool>, Option<&'static str>, i32);
        type Row = (
            Option<bool>,
            Option<bool>,
            Option<String>,
            Option<String>,
            Option<i32>,
            String,
            i32,
        );
        let row = |disabled, highlighted, rating: &str, at: Option<i32>, by: &str, minute| -> Row {
            let reason = at.map(|_| "moderation".to_owned());
            let (rating, by) = (Some(rating.to_owned()), by.to_owned());
            (Some(disabled), highlighted, rating, reason, at, by, minute)
        };
        let lit = Some(true);
        let cases: [(&str, Own, Row, i64); 5] = [
            (
                "highlighted before the disable",
                (None, lit, None, 2),
                row(true, lit, "R", Some(3), "operator", 3),
                1,
            ),
            (
                "highlighted after the disable",
                (None, lit, None, 4),
                row(true, lit, "R", Some(3), "early", 4),
                1,
            ),
            (
                "rated",
                (None, None, Some("E"), 2),
                row(true, None, "E", Some(3), "operator", 3),
                0,
            ),
            (
                "enabled",
                (Some(false), None, None, 2),
                row(false, None, "R", None, "early", 2),
                1,
            ),
            (
                "enabled and rated",
                (Some(false), None, Some("E"), 2),
                row(false, None, "E", None, "early", 2),
                0,
            ),
        ];
        let mut wrong = Vec::new();
        for (n, (case, own, expected, logged)) in cases.iter().enumerate() {
            let world = format!("early{n}.dcl.eth");
            let parcels = ["0,0".to_owned()];
            let retired = assign(&mut conn, &world, "e1", &parcels).await;
            let retired = retired.unwrap().unwrap().to_string();
            sqlx::query(
                "WITH rated AS (INSERT INTO explore.place_content_ratings (id, entity_id, entity_type, original_rating, update_rating, moderator, comment, created_at) \
                   VALUES (gen_random_uuid(), $1, 'place', 'T', 'R', 'rater', 'reviewed', timestamp '2026-01-01 00:01')) \
                 INSERT INTO explore.place_moderation (place_id, disabled, content_rating, reason, set_by, updated_at, disabled_at) \
                 VALUES ($1, true, 'R', 'moderation', 'operator', timestamp '2026-01-01 00:03', timestamp '2026-01-01 00:03')",
            )
            .bind(&retired)
            .execute(&mut *conn)
            .await
            .unwrap();
            retire_orphans(&mut conn, std::slice::from_ref(&world))
                .await
                .unwrap();
            let id = super::super::world_deployment_place_id(&world, "e2");
            sqlx::query(
                "INSERT INTO explore.place_moderation (place_id, disabled, highlighted, content_rating, set_by, updated_at) \
                 VALUES ($1, $2, $3, $4, 'early', timestamp '2026-01-01' + make_interval(mins => $5))",
            )
            .bind(id.to_string())
            .bind(own.0)
            .bind(own.1)
            .bind(own.2)
            .bind(own.3)
            .execute(&mut *conn)
            .await
            .unwrap();
            let minted = assign(&mut conn, &world, "e2", &parcels).await.unwrap();
            assert_eq!(minted, Some(id));
            let got: Row = sqlx::query_as(
                "SELECT disabled, highlighted, content_rating, reason, extract(minute FROM disabled_at)::int, set_by, extract(minute FROM updated_at)::int \
                 FROM explore.place_moderation WHERE place_id = $1",
            )
            .bind(id.to_string())
            .fetch_one(&mut *conn)
            .await
            .unwrap();
            let log: (i64, i64) = sqlx::query_as(
                "SELECT count(*), count(*) FILTER (WHERE (entity_type, original_rating, update_rating, moderator, comment, created_at) \
                   = ('place', 'T', 'R', 'rater', 'reviewed', timestamp '2026-01-01 00:01')) \
                 FROM explore.place_content_ratings WHERE entity_id = $1",
            )
            .bind(id.to_string())
            .fetch_one(&mut *conn)
            .await
            .unwrap();
            if got != *expected || log != (*logged, *logged) {
                wrong.push(format!(
                    "{case}: expected {expected:?} and {logged} logged, got {got:?} and {log:?}"
                ));
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    /// An enable counts from the time it was decided, not from that of a later
    /// highlight or of a rating carried with it: a disable decided in between
    /// wins. One stored without its time counts from the scene's retirement.
    #[tokio::test]
    async fn a_carried_enable_is_no_newer_than_it_was() {
        use super::super::moderation::{Decision, Target, apply};
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let highlight = async |id: Uuid| {
            let (id, highlight) = (id.to_string(), Decision::Highlighted(true));
            let applied = apply(&pool, Target::Place(&id), &highlight, "operator").await;
            assert!(applied.unwrap().is_some());
        };
        let (retired, standing, rated) = ("highlighted once retired", "highlighted", "rated");
        let mut wrong = Vec::new();
        for timed in [true, false] {
            for later in [retired, standing, rated] {
                let world = format!("{}-{timed}.dcl.eth", later.replace(' ', "-"));
                let first = stand(&pool, &world, "e1", &["0,0", "0,1"]).await;
                decide(&pool, first, Some(false), None).await;
                sqlx::query("UPDATE explore.place_moderation SET disabled_at = NULL WHERE place_id = $1 AND NOT $2")
                    .bind(first.to_string())
                    .bind(timed)
                    .execute(&pool)
                    .await
                    .unwrap();
                undeploy(&pool, &world).await;
                tokio::time::sleep(CLOCKS).await;
                let second = stand(&pool, &world, "e2", &["0,0"]).await;
                decide(&pool, second, Some(true), None).await;
                undeploy(&pool, &world).await;
                if later == retired {
                    highlight(first).await;
                }
                let mut footprint = vec!["0,1"];
                if later == rated {
                    footprint.push("0,2");
                    let other = stand(&pool, &world, "e3", &["0,2"]).await;
                    decide(&pool, other, None, Some("R")).await;
                    undeploy(&pool, &world).await;
                }

                let third = stand(&pool, &world, "e4", &footprint).await;
                let rating = (later == rated).then(|| "R".to_owned());
                let enabled = Some((Some(false), None, rating.clone()));
                assert_eq!(decided(&pool, third).await, enabled);
                footprint.push("0,0");
                assert_eq!(stand(&pool, &world, "e5", &footprint).await, third);
                if later == standing {
                    highlight(third).await;
                }
                undeploy(&pool, &world).await;
                let next = stand(&pool, &world, "e6", &["0,0"]).await;
                let got = decided(&pool, next).await;
                if got != Some((Some(true), Some("moderation".to_owned()), rating)) {
                    wrong.push(format!("{later}, with its time {timed}: {got:?}"));
                }
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    /// A rating counts from its own time also when the row holds an earlier one,
    /// as after a decision by a replica whose clock is behind.
    #[tokio::test]
    async fn a_rating_is_no_older_than_it_was() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let world = "clocks.dcl.eth";
        let older = stand(&pool, world, "e1", &["0,1"]).await;
        decide(&pool, older, None, Some("T")).await;
        undeploy(&pool, world).await;
        tokio::time::sleep(CLOCKS).await;
        let newer = stand(&pool, world, "e2", &["0,0"]).await;
        decide(&pool, newer, None, Some("R")).await;
        sqlx::query("UPDATE explore.place_moderation SET updated_at = updated_at - interval '1 hour' WHERE place_id = $1")
            .bind(newer.to_string())
            .execute(&pool)
            .await
            .unwrap();
        undeploy(&pool, world).await;
        let next = stand(&pool, world, "e3", &["0,0", "0,1"]).await;
        let rated = Some((None, None, Some("R".to_owned())));
        assert_eq!(decided(&pool, next).await, rated);
    }

    /// Retires every scene of `world`, as an undeploy does.
    async fn undeploy(pool: &PgPool, world: &str) {
        let mut conn = pool.acquire().await.unwrap();
        let retired = retire_orphans(&mut conn, &[world.to_owned()]).await;
        assert_eq!(retired.unwrap(), 1);
    }

    async fn stand(pool: &PgPool, world: &str, entity: &str, parcels: &[&str]) -> Uuid {
        let parcels: Vec<String> = parcels.iter().map(|p| p.to_string()).collect();
        let mut conn = pool.acquire().await.unwrap();
        let id = assign(&mut conn, world, entity, &parcels).await;
        id.unwrap().unwrap()
    }

    async fn retire(pool: &PgPool, id: Uuid) {
        sqlx::query("UPDATE explore.world_scene_place SET active = false, entity_id = NULL WHERE identity = $1")
            .bind(id)
            .execute(pool)
            .await
            .unwrap();
    }

    /// `disabled` (`moderation`, or enabled) or a rating, on `id`.
    async fn decide(pool: &PgPool, id: Uuid, disabled: Option<bool>, rating: Option<&str>) {
        use super::super::moderation::{Decision, Target, apply};
        // Decisions are kept to the millisecond.
        tokio::time::sleep(std::time::Duration::from_millis(2)).await;
        let id = id.to_string();
        let disable = disabled.map(|disabled| Decision::Disabled {
            disabled,
            reason: disabled.then(|| "moderation".to_owned()),
        });
        let rate = rating.map(|code| Decision::Rating(code.to_owned()));
        for decision in rate.iter().chain(&disable) {
            let applied = apply(pool, Target::Place(&id), decision, "operator").await;
            assert_eq!(applied.unwrap().as_deref(), Some(id.as_str()));
        }
    }

    type Decided = (Option<bool>, Option<String>, Option<String>);

    /// The disable, its reason and the rating of `id`.
    async fn decided(pool: &PgPool, id: Uuid) -> Option<Decided> {
        sqlx::query_as(
            "SELECT disabled, reason, content_rating FROM explore.place_moderation WHERE place_id = $1",
        )
        .bind(id.to_string())
        .fetch_optional(pool)
        .await
        .unwrap()
    }

    fn fields(disabled: bool, rating: &str) -> Option<Decided> {
        let reason = disabled.then(|| "moderation".to_owned());
        Some((Some(disabled), reason, Some(rating.to_owned())))
    }

    /// A scene that keeps its identity and gains a parcel takes the disable and
    /// the rating decided last for the retired scene there, as a new identity
    /// does. Once an operator enables it, further deployments leave it so.
    #[tokio::test]
    async fn a_scene_that_gains_a_parcel_takes_the_decisions_made_for_it() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let world = "grows.dcl.eth";
        let kept = stand(&pool, world, "e1", &["0,0"]).await;
        let retired = stand(&pool, world, "e2", &["0,1"]).await;
        let elsewhere = stand(&pool, "other.dcl.eth", "e1", &["0,0"]).await;
        decide(&pool, retired, Some(true), Some("R")).await;
        retire(&pool, retired).await;

        assert_eq!(stand(&pool, world, "e3", &["0,0", "5,5"]).await, kept);
        assert_eq!(decided(&pool, kept).await, None, "no parcel of theirs");
        let grown = stand(&pool, "other.dcl.eth", "e2", &["0,0", "0,1"]).await;
        assert_eq!((grown, decided(&pool, grown).await), (elsewhere, None));

        assert_eq!(stand(&pool, world, "e4", &["0,0", "0,1"]).await, kept);
        assert_eq!(decided(&pool, kept).await, fields(true, "R"));
        let logged: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM explore.place_content_ratings k JOIN explore.place_content_ratings r \
               USING (update_rating, moderator, created_at) WHERE k.entity_id = $1 AND r.entity_id = $2",
        )
        .bind(kept.to_string())
        .bind(retired.to_string())
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(logged, 1, "the rating keeps its time and author");

        decide(&pool, kept, Some(false), None).await;
        for (entity, parcels) in [
            ("e5", &["0,0", "0,1"][..]),
            ("e6", &["0,0"]),
            ("e7", &["0,0", "0,1"]),
        ] {
            assert_eq!(stand(&pool, world, entity, parcels).await, kept);
            assert_eq!(decided(&pool, kept).await, fields(false, "R"), "{entity}");
        }
    }

    /// A deployment that keeps an identity takes decisions only for the parcels
    /// it adds: none for those the scene stood on before, nor for those a
    /// retired scene had left.
    #[tokio::test]
    async fn a_kept_scene_takes_no_decision_for_parcels_it_does_not_gain() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let world = "stands.dcl.eth";
        let retired = stand(&pool, world, "e1", &["0,1"]).await;
        retire(&pool, retired).await;
        let kept = stand(&pool, world, "e2", &["0,0", "0,1"]).await;
        // Decided for the retired scene when the kept one stood there already.
        sqlx::query("INSERT INTO explore.place_moderation (place_id, disabled, set_by) VALUES ($1, true, 'operator')")
            .bind(retired.to_string())
            .execute(&pool)
            .await
            .unwrap();
        let moved = stand(&pool, world, "e3", &["1,1"]).await;
        for (entity, parcels) in [("e4", &["1,1", "1,2"][..]), ("e5", &["1,2"])] {
            assert_eq!(stand(&pool, world, entity, parcels).await, moved);
        }
        decide(&pool, moved, Some(true), None).await;
        retire(&pool, moved).await;

        for (entity, parcels) in [
            ("e6", &["0,0", "0,1"][..]),
            ("e7", &["0,0", "0,1", "1,1"]),
            ("e7", &["0,1", "1,1"]),
        ] {
            assert_eq!(stand(&pool, world, entity, parcels).await, kept);
            assert_eq!(decided(&pool, kept).await, None, "{entity} {parcels:?}");
        }
        let gained = ["0,1", "1,1", "1,2"];
        assert_eq!(stand(&pool, world, "e8", &gained).await, kept);
        let disabled = Some((Some(true), Some("moderation".to_owned()), None));
        assert_eq!(decided(&pool, kept).await, disabled);
    }

    /// What an operator decided for the kept scene stays, whether it is older or
    /// newer than the decision for the parcels it gains; the other field is
    /// filled. The next scene on the gained parcel takes the newer one, also
    /// when the kept scene was highlighted in between.
    #[tokio::test]
    async fn a_scene_that_gains_a_parcel_keeps_its_own_decisions() {
        use super::super::moderation::{Decision, Target, apply};
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        type Own = (Option<bool>, Option<&'static str>);
        let cases: [(&str, Own, Option<Decided>); 2] = [
            ("enabled", (Some(false), None), fields(false, "R")),
            ("rated", (None, Some("E")), fields(true, "E")),
        ];
        for (case, (disabled, rating), expected) in &cases {
            for older in [true, false] {
                let world = format!("{case}-{older}.dcl.eth");
                let kept = stand(&pool, &world, "e1", &["0,0"]).await;
                let retired = stand(&pool, &world, "e2", &["0,1"]).await;
                if older {
                    decide(&pool, kept, *disabled, *rating).await;
                }
                decide(&pool, retired, Some(true), Some("R")).await;
                retire(&pool, retired).await;
                if !older {
                    decide(&pool, kept, *disabled, *rating).await;
                }
                assert_eq!(stand(&pool, &world, "e3", &["0,0", "0,1"]).await, kept);
                assert_eq!(decided(&pool, kept).await, *expected, "{world}");

                let (id, highlight) = (kept.to_string(), Decision::Highlighted(true));
                let applied = apply(&pool, Target::Place(&id), &highlight, "operator").await;
                assert!(applied.unwrap().is_some());
                undeploy(&pool, &world).await;
                let next = stand(&pool, &world, "e4", &["0,1"]).await;
                let last = if older {
                    fields(true, "R")
                } else {
                    expected.clone()
                };
                assert_eq!(decided(&pool, next).await, last, "after {world}");
            }
        }
    }
}
