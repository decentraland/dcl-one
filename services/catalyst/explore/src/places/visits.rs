//! Local visit counts derive from the current place mapping and archived
//! presence observations. Exercise the SQL projection and the HTTP sort here.

#[cfg(test)]
mod tests {
    use chrono::{NaiveDateTime, Utc};
    use serde_json::json;
    use sqlx::PgPool;

    const WINDOW_DAYS: i64 = 30;

    fn at(day: u32) -> NaiveDateTime {
        Utc::now().date_naive().and_hms_opt(0, 0, 0).unwrap()
            - chrono::Duration::days(i64::from(30 - day))
    }

    async fn place(pool: &PgPool, id: &str, base: &str, positions: &[&str], world: bool) {
        place_at(pool, id, base, positions, world, at(1)).await;
    }

    async fn place_at(
        pool: &PgPool,
        id: &str,
        base: &str,
        positions: &[&str],
        world: bool,
        deployed_at: NaiveDateTime,
    ) {
        let raw = json!({
            "positions": positions,
            "world": world,
            "world_name": world.then_some(format!("{id}.dcl.eth")),
        });
        sqlx::query(
            "INSERT INTO explore.place (id, base_position, title, raw, deployed_at) \
             VALUES ($1, $2, $1, $3, $4)",
        )
        .bind(id)
        .bind(base)
        .bind(raw)
        .bind(deployed_at)
        .execute(pool)
        .await
        .unwrap();
    }

    /// One collector pass at `taken_at`: `(pointer, wallets)` per scene.
    /// Answers the snapshot id, which grows with every pass written.
    async fn pass(pool: &PgPool, taken_at: NaiveDateTime, scenes: &[(&str, &[&str])]) -> i64 {
        let id: i64 = sqlx::query_scalar(
            "INSERT INTO presence.snapshots (taken_at) VALUES ($1) RETURNING id",
        )
        .bind(taken_at)
        .fetch_one(pool)
        .await
        .unwrap();
        for (realm, (pointer, wallets)) in scenes.iter().enumerate() {
            sqlx::query(
                "INSERT INTO presence.scene_occupancy \
                    (snapshot_id, taken_at, pointer, realm, addresses, count) \
                 VALUES ($1, $2, $3, $4, $5, $6)",
            )
            .bind(id)
            .bind(taken_at)
            .bind(pointer)
            .bind(format!("realm-{realm}"))
            .bind(json!(wallets))
            .bind(i32::try_from(wallets.len()).unwrap())
            .execute(pool)
            .await
            .unwrap();
        }
        id
    }

    async fn visits(pool: &PgPool, now: NaiveDateTime) -> Vec<(String, i32)> {
        sqlx::query_as("WITH counts AS MATERIALIZED (SELECT id, explore.local_visits(id,$1) AS n FROM explore.place) SELECT id,n FROM counts WHERE n>0 ORDER BY id").bind(now)
            .fetch_all(pool)
            .await
            .unwrap()
    }

    async fn served(pool: &PgPool, id: &str) -> i32 {
        sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "SELECT {} FROM explore.place_indexed {} WHERE id = $1",
            super::super::rows::USER_VISITS_SQL,
            super::super::rows::VISITS_JOIN
        )))
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap()
    }

    /// Distinct wallets per place over the window: a wallet seen in many
    /// passes, under two pointers of one place or in two realms counts once;
    /// a pass older than 30 days counts nothing; a pointer that is not a
    /// base position counts for the place whose positions hold it; a world
    /// or a disabled place takes no Genesis visitors.
    #[tokio::test]
    async fn the_rollup_counts_distinct_wallets_per_place_in_the_window() {
        let Some(db) = crate::db::scratch::OwnedDatabase::new(
            "place_visits",
            crate::db::scratch::Schema::Full,
            2,
        )
        .await
        else {
            return;
        };
        let pool = db.pool.clone();
        place(&pool, "plaza", "0,0", &["0,0", "0,1", "1,0"], false).await;
        place(&pool, "tower", "5,5", &["5,5"], false).await;
        place(&pool, "quiet", "9,9", &["9,9"], false).await;
        place(&pool, "world-at-origin", "0,0", &["0,0"], true).await;
        place(&pool, "gone", "7,7", &["7,7"], false).await;
        sqlx::query("UPDATE explore.place SET disabled = true WHERE id = 'gone'")
            .execute(&pool)
            .await
            .unwrap();

        let now = Utc::now().naive_utc() + chrono::Duration::minutes(2);
        // Older than the window: never counted.
        pass(
            &pool,
            now - chrono::Duration::days(31),
            &[("5,5", &["0xold"])],
        )
        .await;
        pass(
            &pool,
            at(10),
            &[("0,0", &["0xa", "0xb"]), ("5,5", &["0xa"])],
        )
        .await;
        // 0xa again at the base, and in another realm; 0xc at a non-base parcel.
        pass(
            &pool,
            at(20),
            &[
                ("0,0", &["0xa"]),
                ("0,0", &["0xa"]),
                ("1,0", &["0xc", "0xa"]),
            ],
        )
        .await;
        pass(&pool, at(29), &[("7,7", &["0xd"]), ("8,8", &["0xe"])]).await;

        assert_eq!(
            visits(&pool, at(30)).await,
            vec![("plaza".to_string(), 3), ("tower".to_string(), 1)]
        );
        assert_eq!(served(&pool, "world-at-origin").await, 0);

        // Ten days later the 10th's pass leaves the window: the tower drops out.
        assert_eq!(
            visits(&pool, at(30) + chrono::Duration::days(11)).await,
            vec![("plaza".to_string(), 2)]
        );
        db.drop().await;
    }

    /// The window is `taken_at` in `(now - 30 days, now]`, whatever the
    /// snapshot ids say. A pass older than the window, or exactly at its
    /// start, counts nothing even when its id lies between the ids of two
    /// passes of the window; the passes one microsecond after the start and
    /// exactly at `now` count.
    #[tokio::test]
    async fn the_window_follows_taken_at_inside_its_id_range() {
        let Some(db) = crate::db::scratch::OwnedDatabase::new(
            "place_visits_window",
            crate::db::scratch::Schema::Full,
            2,
        )
        .await
        else {
            return;
        };
        let pool = db.pool.clone();
        place(&pool, "plaza", "0,0", &["0,0"], false).await;
        place(&pool, "after-start", "1,1", &["1,1"], false).await;
        place(&pool, "old", "2,2", &["2,2"], false).await;
        place(&pool, "at-start", "3,3", &["3,3"], false).await;
        place(&pool, "at-now", "4,4", &["4,4"], false).await;

        let now = Utc::now().naive_utc() + chrono::Duration::minutes(2);
        let start = now - chrono::Duration::days(WINDOW_DAYS);
        // The ids follow the order written: the two passes outside the
        // window sit between the window's first and last ids.
        let first = pass(
            &pool,
            start + chrono::Duration::microseconds(1),
            &[("0,0", &["0xfirst"]), ("1,1", &["0xfirst"])],
        )
        .await;
        let old = pass(
            &pool,
            now - chrono::Duration::days(WINDOW_DAYS + 1),
            &[("0,0", &["0xold"]), ("2,2", &["0xold"])],
        )
        .await;
        let at_start = pass(
            &pool,
            start,
            &[("0,0", &["0xstart"]), ("3,3", &["0xstart"])],
        )
        .await;
        let last = pass(&pool, now, &[("0,0", &["0xnow"]), ("4,4", &["0xnow"])]).await;
        assert!(first < old && old < at_start && at_start < last);

        assert_eq!(
            visits(&pool, now).await,
            vec![
                ("after-start".to_string(), 1),
                ("at-now".to_string(), 1),
                ("plaza".to_string(), 2),
            ]
        );
        db.drop().await;
    }

    #[tokio::test]
    async fn late_samples_and_clock_skew_preserve_a_valid_visit() {
        let Some(db) = crate::db::scratch::OwnedDatabase::new(
            "place_visits_skew",
            crate::db::scratch::Schema::Full,
            2,
        )
        .await
        else {
            return;
        };
        let pool = &db.pool;
        place(pool, "plaza", "0,0", &["0,0"], false).await;
        let now = Utc::now().naive_utc();
        pass(
            pool,
            now - chrono::Duration::hours(1),
            &[("0,0", &["a", "b"])],
        )
        .await;
        pass(
            pool,
            now + chrono::Duration::days(365),
            &[("0,0", &["a", "corrupt"])],
        )
        .await;
        assert_eq!(
            sqlx::query_scalar::<_, i64>(
                "SELECT count(*) FROM presence.scene_visitor WHERE taken_at > timezone('UTC',now())"
            )
            .fetch_one(pool)
            .await
            .unwrap(),
            0
        );
        pass(pool, now - chrono::Duration::days(10), &[("0,0", &["a"])]).await;
        assert_eq!(
            visits(pool, now + chrono::Duration::days(29)).await,
            vec![("plaza".to_string(), 2)]
        );
        pass(
            pool,
            now + chrono::Duration::minutes(2),
            &[("0,0", &["a", "c"])],
        )
        .await;
        assert_eq!(served(pool, "plaza").await, 2);
        assert_eq!(visits(pool, now).await, vec![("plaza".to_string(), 2)]);
        assert_eq!(
            visits(pool, now + chrono::Duration::hours(2)).await,
            vec![("plaza".to_string(), 3)]
        );
        db.drop().await;
    }

    /// The served `user_visits` and its order read the mirrored figure when
    /// the row has one, this node's count otherwise, else 0: a mirrored place
    /// this node saw a few times keeps the network's figure.
    #[tokio::test]
    async fn served_visits_prefer_the_mirror_and_fill_derived_rows_locally() {
        let Some(db) = crate::db::scratch::OwnedDatabase::new(
            "place_visits_served",
            crate::db::scratch::Schema::Full,
            2,
        )
        .await
        else {
            return;
        };
        let pool = db.pool.clone();
        for (id, base, mirrored) in [
            ("seen", "1,1", Some(500)),
            ("mirrored", "2,2", Some(40)),
            ("derived", "4,4", None),
            ("unknown", "3,3", None),
        ] {
            let mut raw = json!({ "positions": [base] });
            if let Some(n) = mirrored {
                raw["user_visits"] = json!(n);
            }
            sqlx::query(
                "INSERT INTO explore.place (id, base_position, title, raw) VALUES ($1, $2, $1, $3)",
            )
            .bind(id)
            .bind(base)
            .bind(raw)
            .execute(&pool)
            .await
            .unwrap();
        }

        pass(
            &pool,
            at(29),
            &[("1,1", &["0xa", "0xb", "0xc"]), ("4,4", &["0xa", "0xd"])],
        )
        .await;

        assert_eq!(served(&pool, "seen").await, 500);
        assert_eq!(served(&pool, "mirrored").await, 40);
        assert_eq!(served(&pool, "derived").await, 2);
        assert_eq!(served(&pool, "unknown").await, 0);

        // The list path `POST /api/places?order_by=user_visits` takes.
        let places = super::super::PlacesComponent::new(pool.clone(), "/content", None);
        let (rows, total) = places
            .list_page(&super::super::rows::PlaceListFilters {
                limit: 100,
                order_by: super::super::rows::PlaceOrderBy::UserVisits,
                order_desc: true,
                ids: vec![
                    "seen".into(),
                    "mirrored".into(),
                    "derived".into(),
                    "unknown".into(),
                ],
                places_table: true,
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(total, 4);
        assert_eq!(
            rows.iter()
                .map(|r| (r.id.as_str(), r.user_visits))
                .collect::<Vec<_>>(),
            vec![
                ("seen", 500),
                ("mirrored", 40),
                ("derived", 2),
                ("unknown", 0)
            ]
        );
        db.drop().await;
    }

    /// Which place a pointer counts for: a base-position match beats a
    /// positions-only match even when the latter is newer; among equal
    /// matches (two enabled places on one base, or two places whose
    /// positions hold the pointer) the newest `deployed_at` wins, then the
    /// smallest id.
    #[tokio::test]
    async fn each_pointer_counts_for_one_place() {
        let Some(db) = crate::db::scratch::OwnedDatabase::new(
            "place_visits_mapping",
            crate::db::scratch::Schema::Full,
            2,
        )
        .await
        else {
            return;
        };
        let pool = db.pool.clone();
        // "0,0": the base of `based`, and held by the newer `holder`.
        place_at(&pool, "based", "0,0", &["0,0"], false, at(1)).await;
        place_at(&pool, "holder", "9,9", &["9,9", "0,0"], false, at(5)).await;
        // "2,2": the base of two enabled places; the newer one counts.
        place_at(&pool, "shared-old", "2,2", &["2,2"], false, at(1)).await;
        place_at(&pool, "shared-new", "2,2", &["2,2"], false, at(3)).await;
        // "5,5": nobody's base, held by two places deployed together; the
        // smaller id counts.
        place_at(&pool, "tie-b", "6,6", &["6,6", "5,5"], false, at(2)).await;
        place_at(&pool, "tie-a", "7,7", &["7,7", "5,5"], false, at(2)).await;

        pass(
            &pool,
            at(29),
            &[
                ("0,0", &["0xa"]),
                ("2,2", &["0xa", "0xb"]),
                ("5,5", &["0xa", "0xb", "0xc"]),
            ],
        )
        .await;

        assert_eq!(
            visits(&pool, at(30)).await,
            vec![
                ("based".to_string(), 1),
                ("shared-new".to_string(), 2),
                ("tie-a".to_string(), 3),
            ]
        );
        db.drop().await;
    }

    #[tokio::test]
    async fn concurrent_parcels_share_a_total_and_a_remap_moves_only_its_wallets() {
        let Some(db) = crate::db::scratch::OwnedDatabase::new(
            "place_visits_concurrent",
            crate::db::scratch::Schema::Full,
            2,
        )
        .await
        else {
            return;
        };
        let pool = &db.pool;
        place(pool, "plaza", "0,0", &["0,0", "0,1"], false).await;
        let now = at(29);
        tokio::join!(
            pass(pool, now, &[("0,0", &["a", "b"])]),
            pass(pool, now, &[("0,1", &["b", "c"])]),
        );
        assert_eq!(served(pool, "plaza").await, 3);
        place(pool, "tower", "0,1", &["0,1"], false).await;
        assert_eq!(served(pool, "plaza").await, 2);
        assert_eq!(served(pool, "tower").await, 2);
        // Both the single-pointer shortcut and the estate path must match
        // an exact read at the timestamp used by the trigger.
        let totals: Vec<(i32, i32)> = sqlx::query_as(
            "SELECT visitors, explore.local_visits(place_id, valid_from)
             FROM explore.place_visit_totals ORDER BY place_id",
        )
        .fetch_all(pool)
        .await
        .unwrap();
        assert_eq!(totals, vec![(2, 2), (2, 2)]);
        sqlx::query("DELETE FROM explore.place WHERE id = 'tower'")
            .execute(pool)
            .await
            .unwrap();
        assert_eq!(served(pool, "plaza").await, 3);
        db.drop().await;
    }

    #[tokio::test]
    async fn expiry_changes_ranking_before_pagination_even_without_a_new_sample() {
        let Some(db) = crate::db::scratch::OwnedDatabase::new(
            "place_visits_deadline",
            crate::db::scratch::Schema::Full,
            2,
        )
        .await
        else {
            return;
        };
        let pool = &db.pool;
        place(pool, "plaza", "0,0", &["0,0"], false).await;
        place(pool, "tower", "0,1", &["0,1"], false).await;
        pass(pool, at(29), &[("0,0", &["a", "b"]), ("0,1", &["c"])]).await;
        assert_eq!(served(pool, "plaza").await, 2);
        // Advance the projection and its deadline together without waiting 30 days.
        sqlx::raw_sql(
            "UPDATE presence.scene_visitor SET taken_at = taken_at - interval '30 days' WHERE pointer = '0,0';
             UPDATE explore.place_visit_totals SET valid_until = valid_until - interval '30 days' WHERE place_id = 'plaza';",
        )
        .execute(pool)
        .await
        .unwrap();
        assert_eq!(served(pool, "plaza").await, 0);
        let places = super::super::PlacesComponent::new(pool.clone(), "/content", None);
        let (rows, _) = places
            .list_page(&super::super::rows::PlaceListFilters {
                limit: 1,
                order_by: super::super::rows::PlaceOrderBy::UserVisits,
                order_desc: true,
                ids: vec!["plaza".into(), "tower".into()],
                places_table: true,
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(rows[0].id, "tower");
        pass(pool, at(30), &[]).await;
        let remaining: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM explore.place_visit_totals WHERE place_id = 'plaza'",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        assert_eq!(remaining, 0);
        db.drop().await;
    }

    #[tokio::test]
    async fn snapshot_cleanup_is_bounded_and_retries_locked_wallets() {
        let Some(db) = crate::db::scratch::OwnedDatabase::new(
            "visits_prune",
            crate::db::scratch::Schema::Full,
            2,
        )
        .await
        else {
            return;
        };
        let pool = &db.pool;
        let id = pass(pool, at(30), &[]).await;
        sqlx::query("INSERT INTO presence.scene_visitor(pointer, wallet, taken_at, snapshot_id)
            SELECT '0,0', n::text, timezone('UTC',now()) - interval '31 days' + n * interval '1 second', $1
            FROM generate_series(1,4098) n").bind(id).execute(pool).await.unwrap();
        let mut holder = pool.begin().await.unwrap();
        sqlx::query("SELECT 1 FROM presence.scene_visitor WHERE wallet='1' FOR UPDATE")
            .execute(&mut *holder)
            .await
            .unwrap();
        pass(pool, at(30), &[]).await;
        let left = || {
            sqlx::query_scalar::<_, String>(
                "SELECT wallet FROM presence.scene_visitor ORDER BY wallet",
            )
            .fetch_all(pool)
        };
        assert_eq!(left().await.unwrap(), ["1", "4098"]);
        holder.rollback().await.unwrap();
        pass(pool, at(30), &[]).await;
        assert!(left().await.unwrap().is_empty());
        db.drop().await;
    }

    /// Disabling a place takes effect immediately even with no new sample.
    #[tokio::test]
    async fn a_place_disabled_after_counting_loses_its_row() {
        let Some(db) = crate::db::scratch::OwnedDatabase::new(
            "place_visits_disabled",
            crate::db::scratch::Schema::Full,
            2,
        )
        .await
        else {
            return;
        };
        let pool = db.pool.clone();
        place(&pool, "plaza", "0,0", &["0,0"], false).await;
        place(&pool, "tower", "5,5", &["5,5"], false).await;
        pass(&pool, at(20), &[("0,0", &["0xa"]), ("5,5", &["0xb"])]).await;

        assert_eq!(
            visits(&pool, at(30)).await,
            vec![("plaza".to_string(), 1), ("tower".to_string(), 1)]
        );
        assert_eq!(served(&pool, "plaza").await, 1);

        sqlx::query("UPDATE explore.place SET disabled = true WHERE id = 'plaza'")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(visits(&pool, at(30)).await, vec![("tower".to_string(), 1)]);
        assert_eq!(served(&pool, "plaza").await, 0);
        place(&pool, "replacement", "0,0", &["0,0"], false).await;
        assert_eq!(served(&pool, "replacement").await, 1);
        sqlx::query("DELETE FROM presence.snapshots")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(served(&pool, "replacement").await, 0);
        db.drop().await;
    }
}
