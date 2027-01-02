//! Real row/advisory barriers hold requests at their mutation boundary.
use super::super::write_support::{acquire_membership, membership_lock};
use super::*;

// Both barrier fixtures create/drop triggers on community_bans. PostgreSQL's
// table-level DDL locks would otherwise mix their unrelated blocking chains.
static BAN_TRIGGERS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn blocked_by(pool: &PgPool, blocker: i32) -> i32 {
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            let waiting: Option<i32> = sqlx::query_scalar(
                "SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) LIMIT 1",
            )
            .bind(blocker)
            .fetch_optional(pool)
            .await
            .unwrap();
            if let Some(pid) = waiting {
                return pid;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the real request must reach the PostgreSQL barrier")
}

#[tokio::test]
async fn role_and_kick_writes_recheck_a_concurrent_owner_promotion() {
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let (owner, target) = (wallet(), wallet());
    for role_update in [false, true] {
        let id = rig.community(&owner, false).await;
        rig.member(id, &target, "member").await;
        let mut promotion = rig.pool.begin().await.unwrap();
        let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *promotion)
            .await
            .unwrap();
        // The actual ownership transaction locks the community then updates
        // both membership rows. Authorization still sees the committed owner.
        sqlx::query("UPDATE social.communities SET owner_address=$2 WHERE id=$1")
            .bind(id)
            .bind(&target.address)
            .execute(&mut *promotion)
            .await
            .unwrap();
        sqlx::query("UPDATE social.community_members SET role='moderator' WHERE community_id=$1 AND member_address=$2")
            .bind(id).bind(&owner.address).execute(&mut *promotion).await.unwrap();
        sqlx::query("UPDATE social.community_members SET role='owner' WHERE community_id=$1 AND member_address=$2")
            .bind(id).bind(&target.address).execute(&mut *promotion).await.unwrap();
        let path = format!("/v1/communities/{id}/members/{}", target.address);
        let case = if role_update {
            Case::new("patch", path).json(&json!({"role":"moderator"}))
        } else {
            Case::new("delete", path)
        }
        .signed(&owner)
        .await;
        let app = rig.app.clone();
        let write = tokio::spawn(async move { hit(&app, case).await });
        blocked_by(&rig.pool, pid).await;
        promotion.commit().await.unwrap();
        let (status, body) = tokio::time::timeout(std::time::Duration::from_secs(10), write)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            status,
            if role_update {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::NO_CONTENT
            },
            "{body}"
        );
        assert_eq!(rig.role_of(id, &target).await.as_deref(), Some("owner"));
        let stored_owner: Address =
            sqlx::query_scalar("SELECT owner_address FROM social.communities WHERE id=$1")
                .bind(id)
                .fetch_one(&rig.pool)
                .await
                .unwrap();
        assert_eq!(stored_owner, target.address);
        assert_eq!(rig.role_of(id, &owner).await.as_deref(), Some("moderator"));
    }
    rig.finish();
}

// The trigger pauses only this community's INSERT, after the independent kick
// and unlike statements have already committed. It does not alter application SQL.
async fn ban_barrier(pool: &PgPool, id: CommunityId, key: i64, fail: bool) -> (String, String) {
    let suffix = Uuid::new_v4().simple().to_string();
    let function = format!("social.ban_barrier_{suffix}");
    let trigger = format!("ban_barrier_{suffix}");
    let tail = if fail {
        "RAISE EXCEPTION 'ban barrier fault';"
    } else {
        "RETURN NEW;"
    };
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "CREATE FUNCTION {function}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock({key}); {tail} END $$; CREATE TRIGGER {trigger} BEFORE INSERT ON social.community_bans FOR EACH ROW WHEN (NEW.community_id='{id}'::uuid) EXECUTE FUNCTION {function}()"
    ))).execute(pool).await.unwrap();
    (function, trigger)
}
async fn remove_barrier(pool: &PgPool, function: &str, trigger: &str) {
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "DROP TRIGGER {trigger} ON social.community_bans; DROP FUNCTION {function}()"
    )))
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn ban_serializes_join_and_both_request_acceptance_paths_across_its_commits() {
    let _triggers = BAN_TRIGGERS.lock().await;
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let (owner, member) = (wallet(), wallet());
    for mode in ["join", "accept", "opposite", "bulk"] {
        let id = rig.community(&owner, mode != "join").await;
        rig.member(id, &member, "member").await;
        let request = rig
            .request(
                id,
                &member,
                if mode == "bulk" {
                    "request_to_join"
                } else {
                    "invite"
                },
            )
            .await;
        let innocent = wallet();
        if mode == "bulk" {
            rig.request(id, &innocent, "request_to_join").await;
        }
        let key = (Uuid::new_v4().as_u128() as i64) & i64::MAX;
        let (function, trigger) = ban_barrier(&rig.pool, id, key, false).await;
        let mut barrier = rig.pool.begin().await.unwrap();
        let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *barrier)
            .await
            .unwrap();
        sqlx::query("SELECT pg_advisory_xact_lock($1)")
            .bind(key)
            .execute(&mut *barrier)
            .await
            .unwrap();
        let case = Case::new(
            "post",
            format!("/v1/communities/{id}/members/{}/bans", member.address),
        )
        .signed(&owner)
        .await;
        let app = rig.app.clone();
        let ban = tokio::spawn(async move { hit(&app, case).await });
        let ban_pid = blocked_by(&rig.pool, pid).await;
        assert_eq!(
            rig.role_of(id, &member).await,
            None,
            "kick commits before the ban insertion"
        );
        let banned: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM social.community_bans WHERE community_id=$1 AND active)",
        )
        .bind(id)
        .fetch_one(&rig.pool)
        .await
        .unwrap();
        assert!(!banned, "ban INSERT has not committed at the barrier");
        let case = match mode {
            "join" => Case::new("post", format!("/v1/communities/{id}/members")),
            "accept" => Case::new("patch", format!("/v1/communities/{id}/requests/{request}"))
                .json(&json!({"intention":"accepted"})),
            "bulk" => Case::new("put", format!("/v1/communities/{id}")).body(
                b"privacy=public".to_vec(),
                "application/x-www-form-urlencoded",
            ),
            _ => Case::new("post", format!("/v1/communities/{id}/requests"))
                .json(&json!({"type":"request_to_join","targetedAddress":member.address.as_str()})),
        }
        .signed(if mode == "bulk" { &owner } else { &member })
        .await;
        let app = rig.app.clone();
        let join = tokio::spawn(async move { hit(&app, case).await });
        blocked_by(&rig.pool, ban_pid).await;
        barrier.commit().await.unwrap();
        let (status, body) = tokio::time::timeout(std::time::Duration::from_secs(10), ban)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
        let (status, body) = tokio::time::timeout(std::time::Duration::from_secs(10), join)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            status,
            if mode == "bulk" {
                StatusCode::OK
            } else {
                StatusCode::UNAUTHORIZED
            },
            "{mode}: {body}"
        );
        if mode == "bulk" {
            assert_eq!(
                rig.role_of(id, &innocent).await.as_deref(),
                Some("member"),
                "bulk acceptance still admits eligible other wallets"
            );
            assert_eq!(body["data"]["privacy"], "public");
        }
        assert_eq!(rig.role_of(id, &member).await, None);
        let requests:i64=sqlx::query_scalar("SELECT count(*) FROM social.community_requests WHERE community_id=$1 AND member_address=$2").bind(id).bind(&member.address).fetch_one(&rig.pool).await.unwrap();
        assert_eq!(requests, 0);
        remove_barrier(&rig.pool, &function, &trigger).await;
    }
    rig.finish();
}

#[tokio::test]
async fn a_change_to_public_stores_the_new_members_with_it_and_tells_them_without_its_request() {
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let (owner, asker) = (wallet(), wallet());
    let id = rig.community(&owner, true).await;
    rig.request(id, &asker, "request_to_join").await;
    let edit = async || {
        Case::new("put", format!("/v1/communities/{id}"))
            .body(
                b"privacy=public".to_vec(),
                "application/x-www-form-urlencoded",
            )
            .signed(&owner)
            .await
    };
    let stored = async || {
        sqlx::query_as::<_, (bool, i64)>(
            "SELECT private, (SELECT count(*) FROM social.community_requests WHERE community_id = $1) \
             FROM social.communities WHERE id = $1",
        )
        .bind(id)
        .fetch_one(&rig.pool)
        .await
        .unwrap()
    };
    // runs before this community gets a member
    let gate = format!("social.gate_{}", Uuid::new_v4().simple());
    let set_gate = async |step: &str| {
        sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
            "CREATE OR REPLACE FUNCTION {gate}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN {step} RETURN NEW; END $$"
        )))
        .execute(&rig.pool)
        .await
        .unwrap();
    };
    set_gate("RAISE EXCEPTION 'refused';").await;
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "CREATE TRIGGER new_member_gate BEFORE INSERT ON social.community_members FOR EACH ROW \
         WHEN (NEW.community_id='{id}'::uuid) EXECUTE FUNCTION {gate}()"
    )))
    .execute(&rig.pool)
    .await
    .unwrap();

    let (status, _) = hit(&rig.app, edit().await).await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(stored().await, (true, 1), "the owner can repeat the edit");

    let key = (Uuid::new_v4().as_u128() as i64) & i64::MAX;
    set_gate(&format!("PERFORM pg_advisory_xact_lock({key});")).await;
    let mut barrier = rig.pool.begin().await.unwrap();
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *barrier)
        .await
        .unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock($1)")
        .bind(key)
        .execute(&mut *barrier)
        .await
        .unwrap();
    let (app, case) = (rig.app.clone(), edit().await);
    let request = tokio::spawn(async move { hit(&app, case).await });
    blocked_by(&rig.pool, pid).await;
    assert_eq!(
        stored().await,
        (true, 1),
        "neither is stored before the other"
    );
    request.abort();
    assert!(request.await.unwrap_err().is_cancelled());
    barrier.commit().await.unwrap();
    let told = told(&rig, id, &asker).await;
    assert_eq!(told, ["community_request_to_join_accepted"]);
    assert_eq!(stored().await, (false, 0));
    assert_eq!(rig.role_of(id, &asker).await.as_deref(), Some("member"));
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "DROP TRIGGER new_member_gate ON social.community_members; DROP FUNCTION {gate}()"
    )))
    .execute(&rig.pool)
    .await
    .unwrap();
    rig.finish();
}

/// The kinds of the wallet's notifications, once there is one.
async fn told(rig: &Rig, id: CommunityId, w: &Wallet) -> Vec<String> {
    let told = async {
        loop {
            let kinds: Vec<String> = sqlx::query_scalar(
                "SELECT type FROM social.notifications WHERE address = $1 AND metadata->>'communityId' = $2",
            )
            .bind(&w.address)
            .bind(id.to_string())
            .fetch_all(&rig.pool)
            .await
            .unwrap();
            if !kinds.is_empty() {
                break kinds;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    };
    tokio::time::timeout(std::time::Duration::from_secs(10), told)
        .await
        .expect("the wallet is told")
}

/// The signed change to public goes on when its request ends during the commit.
#[tokio::test]
async fn a_signed_change_to_public_tells_the_new_members_without_its_request() {
    use crate::fed::{domains, test_support::sign};
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let (owner, asker) = (wallet(), wallet());
    let id = rig.community(&owner, true).await;
    rig.request(id, &asker, "request_to_join").await;
    // the commit that stores the new member waits for this key
    let gate = format!("commit_gate_{}", Uuid::new_v4().simple());
    let key = (Uuid::new_v4().as_u128() as i64) & i64::MAX;
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "CREATE FUNCTION social.{gate}() RETURNS trigger LANGUAGE plpgsql AS \
           $$ BEGIN PERFORM pg_advisory_xact_lock({key}); RETURN NULL; END $$; \
         CREATE CONSTRAINT TRIGGER {gate} AFTER INSERT ON social.community_members \
           DEFERRABLE INITIALLY DEFERRED FOR EACH ROW \
           WHEN (NEW.community_id='{id}'::uuid) EXECUTE FUNCTION social.{gate}()"
    )))
    .execute(&rig.pool)
    .await
    .unwrap();
    let mut barrier = rig.pool.begin().await.unwrap();
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *barrier)
        .await
        .unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock($1)")
        .bind(key)
        .execute(&mut *barrier)
        .await
        .unwrap();
    let update = crate::communities::fed::CommunityUpdate {
        community_id: id.as_uuid().simple().to_string(),
        name: None,
        description: None,
        private: Some(false),
        unlisted: None,
    };
    let now = chrono::Utc::now().timestamp();
    let update = sign(&owner.signer, domains::communities(), update, now);
    let case = Case::new("put", format!("/v1/communities/{id}"))
        .json(&serde_json::to_value(&update).unwrap())
        .signed(&owner)
        .await;
    let app = rig.app.clone();
    let request = tokio::spawn(async move { hit(&app, case).await });
    blocked_by(&rig.pool, pid).await;
    request.abort();
    assert!(request.await.unwrap_err().is_cancelled());
    barrier.commit().await.unwrap();
    assert!(
        crate::shared::test_wait::until(async || rig.role_of(id, &asker).await.is_some()).await,
        "the commit was under way"
    );
    assert_eq!(
        told(&rig, id, &asker).await,
        ["community_request_to_join_accepted"]
    );
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "DROP TRIGGER {gate} ON social.community_members; DROP FUNCTION social.{gate}()"
    )))
    .execute(&rig.pool)
    .await
    .unwrap();
    rig.finish();
}

/// An edit that sends the privacy it read changes none: the community that
/// became private meanwhile stays private, with its requests, until it is
/// made public again.
#[tokio::test]
async fn an_edit_that_repeats_public_leaves_a_change_to_private_made_meanwhile() {
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let (owner, moderator) = (wallet(), wallet());
    for by in [&owner, &moderator] {
        let asker = wallet();
        let id = rig.community(&owner, false).await;
        rig.member(id, &moderator, "moderator").await;
        let edit = async |by: &Wallet, body: &str| {
            Case::new("put", format!("/v1/communities/{id}"))
                .body(
                    body.as_bytes().to_vec(),
                    "application/x-www-form-urlencoded",
                )
                .signed(by)
                .await
        };
        let stored = async || {
            sqlx::query_as::<_, (bool, String, i64)>(
                "SELECT private, description, (SELECT count(*) FROM social.community_requests WHERE community_id = $1) \
                 FROM social.communities WHERE id = $1",
            )
            .bind(id)
            .fetch_one(&rig.pool)
            .await
            .unwrap()
        };
        let mut meanwhile = rig.pool.begin().await.unwrap();
        let pid: i32 = sqlx::query_scalar(
            "UPDATE social.communities SET private = TRUE WHERE id = $1 RETURNING pg_backend_pid()",
        )
        .bind(id)
        .fetch_one(&mut *meanwhile)
        .await
        .unwrap();
        sqlx::query("INSERT INTO social.community_requests (id, community_id, member_address, type) VALUES ($1, $2, $3, 'request_to_join')")
            .bind(Uuid::new_v4())
            .bind(id)
            .bind(&asker.address)
            .execute(&mut *meanwhile)
            .await
            .unwrap();
        let (app, case) = (
            rig.app.clone(),
            edit(by, "privacy=public&description=new").await,
        );
        let editing = tokio::spawn(async move { hit(&app, case).await });
        // it has read "public" and waits to store the description
        blocked_by(&rig.pool, pid).await;
        meanwhile.commit().await.unwrap();
        let (status, body) = editing.await.unwrap();
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["data"]["privacy"], "private", "{body}");
        assert_eq!(stored().await, (true, "new".to_string(), 1));
        assert_eq!(rig.role_of(id, &asker).await, None);

        let (status, body) = hit(&rig.app, edit(&owner, "privacy=public").await).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(stored().await, (false, "new".to_string(), 0));
        assert_eq!(rig.role_of(id, &asker).await.as_deref(), Some("member"));
    }
    rig.finish();
}

/// The same for the name, the visibility and the description it read.
#[tokio::test]
async fn an_edit_that_repeats_what_it_read_leaves_what_was_stored_meanwhile() {
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let (owner, moderator) = (wallet(), wallet());
    let id = rig.community(&owner, false).await;
    rig.member(id, &moderator, "moderator").await;
    type Shown = (String, String, bool, bool);
    let shown = async || -> Shown {
        sqlx::query_as(
            "SELECT name, description, unlisted, private FROM social.communities WHERE id = $1",
        )
        .bind(id)
        .fetch_one(&rig.pool)
        .await
        .unwrap()
    };
    let (name, description, _, _) = shown().await;
    let edit = async |body: String| {
        Case::new("put", format!("/v1/communities/{id}"))
            .body(body.into_bytes(), "application/x-www-form-urlencoded")
            .signed(&moderator)
            .await
    };
    // Each form repeats all but one value.
    for (body, kept) in [
        (
            format!("name={name}&description=new&visibility=all"),
            ("Renamed", "new"),
        ),
        (
            format!("name={name}&description={description}&visibility=all"),
            ("Renamed", "meanwhile"),
        ),
    ] {
        sqlx::query(
            "UPDATE social.communities SET name = $2, description = $3, unlisted = FALSE WHERE id = $1",
        )
        .bind(id)
        .bind(&name)
        .bind(&description)
        .execute(&rig.pool)
        .await
        .unwrap();
        let mut meanwhile = rig.pool.begin().await.unwrap();
        let pid: i32 = sqlx::query_scalar(
            "UPDATE social.communities SET name = 'Renamed', description = 'meanwhile', \
             unlisted = TRUE WHERE id = $1 RETURNING pg_backend_pid()",
        )
        .bind(id)
        .fetch_one(&mut *meanwhile)
        .await
        .unwrap();
        let (app, case) = (rig.app.clone(), edit(body).await);
        let editing = tokio::spawn(async move { hit(&app, case).await });
        // it has read the values before the change and waits to store its own
        blocked_by(&rig.pool, pid).await;
        meanwhile.commit().await.unwrap();
        let (status, body) = editing.await.unwrap();
        assert_eq!(status, StatusCode::OK, "{body}");
        let (name, description) = kept;
        assert_eq!(
            shown().await,
            (name.to_string(), description.to_string(), true, false)
        );
    }
    rig.finish();
}

const SUSPENDED: &str = "suspended = TRUE, suspended_at = now(), suspended_by = 'op'";

/// What reaches the community between the stages of a change to public stays:
/// after a later edit, a suspension or a deletion nobody is accepted or told.
#[tokio::test]
async fn a_change_to_public_yields_to_a_later_edit_and_to_a_closed_community() {
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let updates = crate::rpc::pubsub::PubSub::new();
    rig.state.set_updates(updates.clone());
    let owner = wallet();
    for (meanwhile, answer) in [
        ("", StatusCode::CONFLICT),
        (SUSPENDED, StatusCode::NOT_FOUND),
        ("active = FALSE", StatusCode::NOT_FOUND),
    ] {
        let asker = wallet();
        let mut heard = updates.subscribe(asker.address.as_str());
        let id = rig.community(&owner, true).await;
        rig.request(id, &asker, "request_to_join").await;
        sqlx::query("INSERT INTO social.community_places (place_id, community_id, added_by) VALUES ('p', $1, $2)")
            .bind(id)
            .bind(&owner.address)
            .execute(&rig.pool)
            .await
            .unwrap();
        // the edit stops at this place: its first stage is stored, its last is not
        let mut barrier = rig.pool.begin().await.unwrap();
        let pid: i32 = sqlx::query_scalar(
            "SELECT pg_backend_pid() FROM social.community_places WHERE community_id = $1 FOR UPDATE",
        )
        .bind(id)
        .fetch_one(&mut *barrier)
        .await
        .unwrap();
        let edit = async |body: &str| {
            Case::new("put", format!("/v1/communities/{id}"))
                .body(
                    body.as_bytes().to_vec(),
                    "application/x-www-form-urlencoded",
                )
                .signed(&owner)
                .await
        };
        let (app, case) = (
            rig.app.clone(),
            edit("privacy=public&placeIds=%5B%5D").await,
        );
        let change = tokio::spawn(async move { hit(&app, case).await });
        blocked_by(&rig.pool, pid).await;
        if meanwhile.is_empty() {
            let (status, body) = hit(&rig.app, edit("privacy=private").await).await;
            assert_eq!(status, StatusCode::OK, "{body}");
        } else {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "UPDATE social.communities SET {meanwhile} WHERE id = $1"
            )))
            .bind(id)
            .execute(&rig.pool)
            .await
            .unwrap();
        }
        barrier.rollback().await.unwrap();
        let (status, body) = tokio::time::timeout(crate::shared::test_wait::HANG_GUARD, change)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(status, answer, "{meanwhile}: {body}");
        let stored: (bool, i64) = sqlx::query_as(
            "SELECT private, (SELECT count(*) FROM social.community_requests WHERE community_id = $1) \
             FROM social.communities WHERE id = $1",
        )
        .bind(id)
        .fetch_one(&rig.pool)
        .await
        .unwrap();
        assert_eq!(stored, (true, 1), "{meanwhile}");
        assert_eq!(rig.role_of(id, &asker).await, None, "{meanwhile}");
        assert!(heard.try_recv().is_err(), "{meanwhile}");
        if meanwhile.is_empty() {
            let (status, body) = hit(&rig.app, edit("privacy=public").await).await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(rig.role_of(id, &asker).await.as_deref(), Some("member"));
        }
    }
    rig.finish();
}

/// A request to join that waits while its community becomes public, or
/// closes, gets the answer of one that comes after.
#[tokio::test]
async fn a_request_to_join_reads_its_community_again_after_a_wait() {
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let (owner, asker) = (wallet(), wallet());
    for (meanwhile, kind, answer) in [
        (
            "private = FALSE",
            "request_to_join",
            StatusCode::BAD_REQUEST,
        ),
        ("private = FALSE", "invite", StatusCode::OK),
        (SUSPENDED, "request_to_join", StatusCode::NOT_FOUND),
        ("active = FALSE", "invite", StatusCode::NOT_FOUND),
    ] {
        let id = rig.community(&owner, true).await;
        let mut held = acquire_membership(&rig.pool, id).await.unwrap();
        let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *held)
            .await
            .unwrap();
        let by = if kind == "invite" { &owner } else { &asker };
        let case = Case::new("post", format!("/v1/communities/{id}/requests"))
            .json(&json!({"type": kind, "targetedAddress": asker.address.as_str()}))
            .signed(by)
            .await;
        let app = rig.app.clone();
        let asking = tokio::spawn(super::super::write_support::TEST_MEMBERSHIP_LIMITS.scope(
            (
                crate::shared::test_wait::HANG_GUARD,
                "SET LOCAL lock_timeout = '30s'",
            ),
            async move { hit(&app, case).await },
        ));
        blocked_by(&rig.pool, pid).await;
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE social.communities SET {meanwhile} WHERE id = $1"
        )))
        .bind(id)
        .execute(&mut *held)
        .await
        .unwrap();
        held.release_now().await.unwrap();
        let (status, body) = tokio::time::timeout(crate::shared::test_wait::HANG_GUARD, asking)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(status, answer, "{meanwhile} {kind}: {body}");
        if status == StatusCode::BAD_REQUEST {
            assert_eq!(
                body["message"],
                "Public communities do not accept requests to join"
            );
        }
        let kept: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM social.community_requests WHERE community_id = $1",
        )
        .bind(id)
        .fetch_one(&rig.pool)
        .await
        .unwrap();
        assert_eq!(
            kept,
            i64::from(status == StatusCode::OK),
            "{meanwhile} {kind}"
        );
    }
    rig.finish();
}

/// So does one whose asker became a member meanwhile.
#[tokio::test]
async fn a_request_is_not_stored_for_who_joined_while_it_waited() {
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let (owner, asker) = (wallet(), wallet());
    for kind in ["request_to_join", "invite"] {
        let id = rig.community(&owner, true).await;
        let mut held = acquire_membership(&rig.pool, id).await.unwrap();
        let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *held)
            .await
            .unwrap();
        let by = if kind == "invite" { &owner } else { &asker };
        let case = Case::new("post", format!("/v1/communities/{id}/requests"))
            .json(&json!({"type": kind, "targetedAddress": asker.address.as_str()}))
            .signed(by)
            .await;
        let app = rig.app.clone();
        let asking = tokio::spawn(super::super::write_support::TEST_MEMBERSHIP_LIMITS.scope(
            (
                crate::shared::test_wait::HANG_GUARD,
                "SET LOCAL lock_timeout = '30s'",
            ),
            async move { hit(&app, case).await },
        ));
        blocked_by(&rig.pool, pid).await;
        rig.member(id, &asker, "member").await;
        held.release_now().await.unwrap();
        let (status, body) = tokio::time::timeout(crate::shared::test_wait::HANG_GUARD, asking)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(status, StatusCode::BAD_REQUEST, "{kind}: {body}");
        let message = body["message"].as_str().unwrap();
        assert!(message.contains("already a member"), "{kind}: {body}");
        let stored: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM social.community_requests WHERE community_id = $1",
        )
        .bind(id)
        .fetch_one(&rig.pool)
        .await
        .unwrap();
        assert_eq!(stored, 0, "{kind}");
    }
    rig.finish();
}

#[tokio::test]
async fn interrupted_and_failed_bans_release_the_native_session_lock_and_keep_committed_kicks() {
    let _triggers = BAN_TRIGGERS.lock().await;
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let (owner, member) = (wallet(), wallet());
    for cancel in [false, true] {
        let id = rig.community(&owner, false).await;
        rig.member(id, &member, "member").await;
        let key = (Uuid::new_v4().as_u128() as i64) & i64::MAX;
        let (function, trigger) = ban_barrier(&rig.pool, id, key, !cancel).await;
        let mut barrier = rig.pool.begin().await.unwrap();
        let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *barrier)
            .await
            .unwrap();
        sqlx::query("SELECT pg_advisory_xact_lock($1)")
            .bind(key)
            .execute(&mut *barrier)
            .await
            .unwrap();
        let case = Case::new(
            "post",
            format!("/v1/communities/{id}/members/{}/bans", member.address),
        )
        .signed(&owner)
        .await;
        let app = rig.app.clone();
        let ban = tokio::spawn(async move { hit(&app, case).await });
        blocked_by(&rig.pool, pid).await;
        assert_eq!(rig.role_of(id, &member).await, None);
        if cancel {
            ban.abort();
        }
        barrier.commit().await.unwrap();
        if cancel {
            assert!(ban.await.unwrap_err().is_cancelled());
        } else {
            assert_eq!(ban.await.unwrap().0, StatusCode::INTERNAL_SERVER_ERROR);
        }
        let connection = rig.pool.acquire().await.unwrap();
        let guard = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            membership_lock(id).acquire(connection),
        )
        .await
        .expect("request cancellation and SQL errors must release the session lock")
        .unwrap();
        drop(guard);
        assert_eq!(
            rig.role_of(id, &member).await,
            None,
            "the already committed kick is never rolled back"
        );
        let banned: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM social.community_bans WHERE community_id=$1 AND active)",
        )
        .bind(id)
        .fetch_one(&rig.pool)
        .await
        .unwrap();
        assert_eq!(banned, cancel, "a ban outlives its request, not its error");
        remove_barrier(&rig.pool, &function, &trigger).await;
    }
    rig.finish();
}

#[tokio::test]
async fn ownership_transfer_and_ban_share_the_guard_before_owner_authorization() {
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let (owner, target) = (wallet(), wallet());
    let id = rig.community(&owner, false).await;
    rig.member(id, &target, "member").await;
    rig.profile(&target, "Named target", true).await;
    rig.name_owner(&target, "Named target");
    // Stop the transfer after it owns the membership guard. Its 750 ms
    // acquisition timeout then excludes the time needed to queue the ban.
    let mut barrier = rig.pool.begin().await.unwrap();
    let pid: i32 = sqlx::query_scalar(
        "SELECT pg_backend_pid() FROM social.communities WHERE id=$1 FOR UPDATE",
    )
    .bind(id)
    .fetch_one(&mut *barrier)
    .await
    .unwrap();
    let case = Case::new(
        "patch",
        format!("/v1/communities/{id}/members/{}", target.address),
    )
    .json(&json!({"role":"owner"}))
    .signed(&owner)
    .await;
    let app = rig.app.clone();
    let transfer = tokio::spawn(async move { hit(&app, case).await });
    let transfer_pid = blocked_by(&rig.pool, pid).await;
    let case = Case::new(
        "post",
        format!("/v1/communities/{id}/members/{}/bans", target.address),
    )
    .signed(&owner)
    .await;
    let app = rig.app.clone();
    // Only this ban waits for the test to observe its blocker and release the row.
    let ban = tokio::spawn(super::super::write_support::TEST_MEMBERSHIP_LIMITS.scope(
        (
            crate::shared::test_wait::HANG_GUARD,
            "SET LOCAL lock_timeout = '30s'",
        ),
        async move { hit(&app, case).await },
    ));
    blocked_by(&rig.pool, transfer_pid).await;
    barrier.rollback().await.unwrap();
    let (status, body) = tokio::time::timeout(std::time::Duration::from_secs(10), transfer)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
    let (status, body) = tokio::time::timeout(std::time::Duration::from_secs(10), ban)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        status,
        StatusCode::UNAUTHORIZED,
        "BAN rechecks the promoted owner under its guard: {body}"
    );
    assert_eq!(rig.role_of(id, &target).await.as_deref(), Some("owner"));
    assert_eq!(rig.role_of(id, &owner).await.as_deref(), Some("moderator"));
    let bans: i64 =
        sqlx::query_scalar("SELECT count(*) FROM social.community_bans WHERE community_id=$1")
            .bind(id)
            .fetch_one(&rig.pool)
            .await
            .unwrap();
    assert_eq!(bans, 0);
    rig.finish();
}

#[tokio::test]
async fn cancelling_successful_join_at_unlock_keeps_the_reused_backend_unlocked() {
    use std::sync::atomic::{AtomicU8, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let (owner, member) = (wallet(), wallet());
    let id = rig.community(&owner, false).await;
    let options = (*rig.pool.connect_options()).clone();
    let endpoint = (options.get_host().to_owned(), options.get_port());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let unlock = Arc::new(AtomicU8::new(0));
    let resume = Arc::new(tokio::sync::Notify::new());
    let (seen_tx, seen_rx) = tokio::sync::oneshot::channel();
    let gate = unlock.clone();
    let release = resume.clone();
    // Relay actual PostgreSQL traffic unchanged, withholding only the first
    // unlock response. A prepared unlock has not executed at this boundary;
    // the native guard's queued simple query has already executed.
    let proxy = tokio::spawn(async move {
        let (client, _) = listener.accept().await?;
        let server = tokio::net::TcpStream::connect(endpoint).await?;
        let (mut client_read, mut client_write) = client.into_split();
        let (mut server_read, mut server_write) = server.into_split();
        let frontend = async move {
            let length = client_read.read_u32().await?;
            let mut startup = vec![0; length as usize - 4];
            client_read.read_exact(&mut startup).await?;
            server_write.write_u32(length).await?;
            server_write.write_all(&startup).await?;
            while let Ok(kind) = client_read.read_u8().await {
                let length = client_read.read_u32().await?;
                let mut body = vec![0; length as usize - 4];
                client_read.read_exact(&mut body).await?;
                if body
                    .windows(b"pg_advisory_unlock".len())
                    .any(|part| part == b"pg_advisory_unlock")
                {
                    gate.compare_exchange(0, kind, Ordering::SeqCst, Ordering::SeqCst)
                        .ok();
                }
                server_write.write_u8(kind).await?;
                server_write.write_u32(length).await?;
                server_write.write_all(&body).await?;
            }
            Ok::<(), std::io::Error>(())
        };
        let backend = async move {
            let mut buffer = vec![0; 8192];
            let mut seen = Some(seen_tx);
            loop {
                let length = server_read.read(&mut buffer).await?;
                if length == 0 {
                    return Ok::<(), std::io::Error>(());
                }
                let kind = unlock.load(Ordering::SeqCst);
                if kind != 0
                    && let Some(seen) = seen.take()
                {
                    seen.send(kind).ok();
                    release.notified().await;
                }
                client_write.write_all(&buffer[..length]).await?;
            }
        };
        tokio::try_join!(frontend, backend)
    });
    let writers = sqlx::postgres::PgPoolOptions::new()
        .max_connections(1)
        .connect_with(
            options
                .host("127.0.0.1")
                .port(address.port())
                .ssl_mode(sqlx::postgres::PgSslMode::Disable),
        )
        .await
        .unwrap();
    let before: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&writers)
        .await
        .unwrap();
    let state = Arc::new(State::new(
        writers.clone(),
        rig.state.storage.clone(),
        Settings::for_tests(),
        None,
        &crate::http::Outbound::for_tests(),
        State::explore_for_tests(&rig.pool),
    ));
    let updates = crate::rpc::pubsub::PubSub::new();
    let _owner_stream = updates.subscribe(owner.address.as_str());
    state.set_updates(updates);
    let app = router(state);
    let case = Case::new("post", format!("/v1/communities/{id}/members"))
        .signed(&member)
        .await;
    let request = tokio::spawn(async move { hit(&app, case).await });
    let kind = tokio::time::timeout(std::time::Duration::from_secs(10), seen_rx)
        .await
        .expect("successful join must reach its native unlock")
        .unwrap();
    request.abort();
    assert!(request.await.unwrap_err().is_cancelled());
    resume.notify_one();
    let after: i32 = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        sqlx::query_scalar("SELECT pg_backend_pid()").fetch_one(&writers),
    )
    .await
    .expect("the same native pooled connection must remain reusable")
    .unwrap();
    let available = match membership_lock(id)
        .try_acquire(rig.pool.acquire().await.unwrap())
        .await
        .unwrap()
    {
        sqlx::Either::Left(guard) => {
            drop(guard);
            true
        }
        sqlx::Either::Right(_) => false,
    };
    assert_eq!(rig.role_of(id, &member).await.as_deref(), Some("member"));
    writers.close().await;
    proxy.abort();
    rig.finish();
    assert_eq!(before, after, "reconnection must not hide a leaked lock");
    assert!(available, "cancellation must not leak a live session lock");
    assert_eq!(kind, b'Q', "native Drop queues a simple unlock query");
}

#[tokio::test]
async fn cancelling_blocked_native_acquisition_reuses_the_same_backend_without_a_lock() {
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let id = CommunityId::new();
    let mut holder = membership_lock(id)
        .acquire(rig.pool.acquire().await.unwrap())
        .await
        .unwrap();
    let holder_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *holder)
        .await
        .unwrap();
    let writers = sqlx::postgres::PgPoolOptions::new()
        .max_connections(1)
        .connect_with((*rig.pool.connect_options()).clone())
        .await
        .unwrap();
    let before: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&writers)
        .await
        .unwrap();
    let waiting_pool = writers.clone();
    let waiter = tokio::spawn(async move {
        let guard = membership_lock(id)
            .acquire(waiting_pool.acquire().await.unwrap())
            .await
            .unwrap();
        drop(guard);
    });
    assert_eq!(blocked_by(&rig.pool, holder_pid).await, before);
    waiter.abort();
    assert!(waiter.await.unwrap_err().is_cancelled());
    drop(holder);
    let after: i32 = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        sqlx::query_scalar("SELECT pg_backend_pid()").fetch_one(&writers),
    )
    .await
    .expect("cancelled acquisition must return its native connection")
    .unwrap();
    assert_eq!(before, after, "reconnection must not hide a leaked lock");
    let probe = membership_lock(id)
        .try_acquire(rig.pool.acquire().await.unwrap())
        .await
        .unwrap();
    assert!(
        matches!(probe, sqlx::Either::Left(_)),
        "an independent backend must acquire the cancelled waiter's lock"
    );
    drop(probe);
    writers.close().await;
    rig.finish();
}

#[tokio::test]
async fn blocked_membership_requests_release_the_shared_pool_with_one_or_two_connections() {
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let owner = wallet();
    for capacity in [1, 2] {
        let id = rig.community(&owner, false).await;
        let mut holder = membership_lock(id)
            .acquire(rig.pool.acquire().await.unwrap())
            .await
            .unwrap();
        let holder_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *holder)
            .await
            .unwrap();
        let application = format!("membership-waiters-{}", Uuid::new_v4());
        let writers = sqlx::postgres::PgPoolOptions::new()
            .max_connections(capacity)
            .connect_with(
                (*rig.pool.connect_options())
                    .clone()
                    .application_name(&application),
            )
            .await
            .unwrap();
        let state = Arc::new(State::new(
            writers.clone(),
            rig.state.storage.clone(),
            Settings::for_tests(),
            None,
            &crate::http::Outbound::for_tests(),
            State::explore_for_tests(&rig.pool),
        ));
        let app = router(state);
        let mut requests = Vec::new();
        for _ in 0..capacity {
            let member = wallet();
            let case = Case::new("post", format!("/v1/communities/{id}/members"))
                .signed(&member)
                .await;
            let app = app.clone();
            requests.push(tokio::spawn(async move { hit(&app, case).await }));
        }
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                let waiting: i64 = sqlx::query_scalar(
                    "SELECT count(*) FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock'",
                )
                .bind(&application)
                .fetch_one(&rig.pool)
                .await
                .unwrap();
                if waiting == i64::from(capacity) {
                    return;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("every real request must occupy a pool slot waiting for membership");
        // Keep the holder locked throughout: a cancelled/timed-out acquire must
        // not leave SQLx's pool-return ping waiting behind that lock forever.
        let reusable = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            sqlx::query_scalar::<_, i32>("SELECT 1").fetch_one(&writers),
        )
        .await;
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                let waiting: i64 = sqlx::query_scalar(
                    "SELECT count(*) FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock'",
                )
                .bind(&application)
                .fetch_one(&rig.pool)
                .await
                .unwrap();
                if waiting == 0 {
                    return;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("server waiters must also end while the holder remains locked");
        drop(holder);
        assert_eq!(
            reusable
                .expect("membership waiters must bound their use of the shared pool")
                .unwrap(),
            1,
            "capacity {capacity}, holder backend {holder_pid}"
        );
        for request in requests {
            let (status, body) = request.await.unwrap();
            assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR, "{body}");
            assert!(body["message"].is_string(), "{body}");
            assert_eq!(body.as_object().unwrap().len(), 1, "{body}");
        }
        writers.close().await;
    }
    rig.finish();
}

#[tokio::test]
async fn cancelled_membership_acquisition_frees_the_pool_and_ends_the_server_wait() {
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let id = CommunityId::new();
    let mut holder = membership_lock(id)
        .acquire(rig.pool.acquire().await.unwrap())
        .await
        .unwrap();
    let holder_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *holder)
        .await
        .unwrap();
    let writers = sqlx::postgres::PgPoolOptions::new()
        .max_connections(1)
        .connect_with((*rig.pool.connect_options()).clone())
        .await
        .unwrap();
    let before: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&writers)
        .await
        .unwrap();
    let pool = writers.clone();
    let request = tokio::spawn(async move {
        let guard = acquire_membership(&pool, id).await.unwrap();
        drop(guard);
    });
    assert_eq!(blocked_by(&rig.pool, holder_pid).await, before);
    request.abort();
    assert!(request.await.unwrap_err().is_cancelled());
    let after: i32 = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        sqlx::query_scalar("SELECT pg_backend_pid()").fetch_one(&writers),
    )
    .await
    .expect("a cancelled acquiring connection must not monopolize the pool")
    .unwrap();
    assert_ne!(
        before, after,
        "only incomplete acquisition closes its backend"
    );
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            let exists: bool =
                sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1)")
                    .bind(before)
                    .fetch_one(&rig.pool)
                    .await
                    .unwrap();
            if !exists {
                return;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("SET LOCAL lock_timeout must end the disconnected backend with holder still locked");
    // No acquisition transaction or its timeout can reach a replacement backend.
    let (timeout, in_transaction): (String, bool) = sqlx::query_as(
        "SELECT current_setting('lock_timeout'), txid_current_if_assigned() IS NOT NULL",
    )
    .fetch_one(&writers)
    .await
    .unwrap();
    assert_eq!(timeout, "0");
    assert!(!in_transaction);
    drop(holder);
    let probe = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        membership_lock(id).acquire(rig.pool.acquire().await.unwrap()),
    )
    .await
    .expect("independent acquisition must succeed after the holder's queued unlock")
    .unwrap();
    drop(probe);
    writers.close().await;
    rig.finish();
}

#[tokio::test]
async fn successful_membership_acquisition_restores_autocommit_and_the_original_timeout() {
    use sqlx::Connection as _;

    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let (owner, member, rolled_back) = (wallet(), wallet(), wallet());
    let id = rig.community(&owner, false).await;
    let writers = sqlx::postgres::PgPoolOptions::new()
        .max_connections(1)
        .connect_with((*rig.pool.connect_options()).clone())
        .await
        .unwrap();
    sqlx::query("SET lock_timeout = '5s'")
        .execute(&writers)
        .await
        .unwrap();
    let (before, timeout): (i32, String) =
        sqlx::query_as("SELECT pg_backend_pid(), current_setting('lock_timeout')")
            .fetch_one(&writers)
            .await
            .unwrap();
    let mut guard = acquire_membership(&writers, id).await.unwrap();
    let restored: String = sqlx::query_scalar("SHOW lock_timeout")
        .fetch_one(&mut *guard)
        .await
        .unwrap();
    assert_eq!(restored, timeout);
    sqlx::query("INSERT INTO social.community_members (community_id,member_address,role) VALUES ($1,$2,'member')")
        .bind(id).bind(&member.address).execute(&mut *guard).await.unwrap();
    assert_eq!(
        rig.role_of(id, &member).await.as_deref(),
        Some("member"),
        "source autocommit writes must be visible while the session guard remains held"
    );
    let mut tx = guard.begin().await.unwrap();
    sqlx::query("INSERT INTO social.community_members (community_id,member_address,role) VALUES ($1,$2,'member')")
        .bind(id).bind(&rolled_back.address).execute(&mut *tx).await.unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(rig.role_of(id, &rolled_back).await, None);
    drop(guard);
    let after: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&writers)
        .await
        .unwrap();
    assert_eq!(
        before, after,
        "completed acquisitions retain the same pooled backend"
    );
    writers.close().await;
    rig.finish();
}

#[tokio::test]
async fn membership_acquisition_budget_also_bounds_pool_checkout() {
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let writers = sqlx::postgres::PgPoolOptions::new()
        .max_connections(1)
        .connect_with((*rig.pool.connect_options()).clone())
        .await
        .unwrap();
    let connection = writers.acquire().await.unwrap();
    let result = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        acquire_membership(&writers, CommunityId::new()),
    )
    .await
    .expect("the acquisition budget must include checkout from a full pool");
    assert!(matches!(result, Err(sqlx::Error::PoolTimedOut)));
    drop(connection);
    writers.close().await;
    rig.finish();
}

#[tokio::test]
async fn interrupted_acquisition_commit_closes_its_backend_before_any_membership_write() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let owner = wallet();
    for outcome in ["cancel", "timeout", "error"] {
        let member = wallet();
        let id = rig.community(&owner, false).await;
        let options = (*rig.pool.connect_options()).clone();
        let endpoint = (options.get_host().to_owned(), options.get_port());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let resume = Arc::new(tokio::sync::Notify::new());
        let release = resume.clone();
        let (seen_tx, seen_rx) = tokio::sync::oneshot::channel();
        // Read complete protocol frames so the barrier is the acquisition's
        // COMMIT completion, after the native lock succeeded. The server has
        // committed, but the client still owns an armed acquisition guard.
        // The error case replaces only COMMIT's SQL with SELECT 1/0, causing a
        // real PostgreSQL error at that same await without changing the app.
        let proxy = tokio::spawn(async move {
            let mut sessions = tokio::task::JoinSet::new();
            let (client, _) = listener.accept().await?;
            let server = tokio::net::TcpStream::connect(endpoint.clone()).await?;
            sessions.spawn(async move {
                let (mut client_read, mut client_write) = client.into_split();
                let (mut server_read, mut server_write) = server.into_split();
                let frontend = async move {
                    let length = client_read.read_u32().await?;
                    let mut startup = vec![0; length as usize - 4];
                    client_read.read_exact(&mut startup).await?;
                    server_write.write_u32(length).await?;
                    server_write.write_all(&startup).await?;
                    while let Ok(kind) = client_read.read_u8().await {
                        let length = client_read.read_u32().await?;
                        let mut body = vec![0; length as usize - 4];
                        client_read.read_exact(&mut body).await?;
                        if outcome == "error" && kind == b'P' {
                            let start = body.iter().position(|byte| *byte == 0).unwrap() + 1;
                            let end =
                                start + body[start..].iter().position(|byte| *byte == 0).unwrap();
                            if &body[start..end] == b"COMMIT" {
                                body.splice(start..end, b"SELECT 1/0".iter().copied());
                            }
                        }
                        server_write.write_u8(kind).await?;
                        server_write.write_u32(body.len() as u32 + 4).await?;
                        server_write.write_all(&body).await?;
                    }
                    Ok::<(), std::io::Error>(())
                };
                let backend = async move {
                    let mut seen = Some(seen_tx);
                    while let Ok(kind) = server_read.read_u8().await {
                        let length = server_read.read_u32().await?;
                        let mut body = vec![0; length as usize - 4];
                        server_read.read_exact(&mut body).await?;
                        let boundary = if outcome == "error" {
                            kind == b'E'
                        } else {
                            kind == b'C' && body == b"COMMIT\0"
                        };
                        if boundary && let Some(seen) = seen.take() {
                            seen.send(()).ok();
                            release.notified().await;
                        }
                        client_write.write_u8(kind).await?;
                        client_write.write_u32(length).await?;
                        client_write.write_all(&body).await?;
                    }
                    Ok::<(), std::io::Error>(())
                };
                tokio::try_join!(frontend, backend)
            });
            // The failed acquisition must close its first session. Permit the
            // maxpool1 pool to connect a replacement through this same relay.
            let (mut client, _) = listener.accept().await?;
            let mut server = tokio::net::TcpStream::connect(endpoint).await?;
            tokio::io::copy_bidirectional(&mut client, &mut server).await?;
            sessions.abort_all();
            Ok::<(), std::io::Error>(())
        });
        let writers = sqlx::postgres::PgPoolOptions::new()
            .max_connections(1)
            .connect_with(
                options
                    .host("127.0.0.1")
                    .port(address.port())
                    .ssl_mode(sqlx::postgres::PgSslMode::Disable),
            )
            .await
            .unwrap();
        let (before, original_timeout): (i32, String) =
            sqlx::query_as("SELECT pg_backend_pid(), current_setting('lock_timeout')")
                .fetch_one(&writers)
                .await
                .unwrap();
        let state = Arc::new(State::new(
            writers.clone(),
            rig.state.storage.clone(),
            Settings::for_tests(),
            None,
            &crate::http::Outbound::for_tests(),
            State::explore_for_tests(&rig.pool),
        ));
        let app = router(state);
        let case = Case::new("post", format!("/v1/communities/{id}/members"))
            .signed(&member)
            .await;
        // The checks below run inside the budget, so only the case about its end has a short one.
        let budget = if outcome == "timeout" {
            std::time::Duration::from_secs(3)
        } else {
            crate::shared::test_wait::HANG_GUARD
        };
        let request = tokio::spawn(
            super::super::write_support::TEST_MEMBERSHIP_LIMITS
                .scope((budget, "SET LOCAL lock_timeout = '30s'"), async move {
                    hit(&app, case).await
                }),
        );
        tokio::time::timeout(crate::shared::test_wait::HANG_GUARD, seen_rx)
            .await
            .expect("the request must reach acquisition COMMIT with its lock already held")
            .unwrap();
        let held: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM pg_locks WHERE pid=$1 AND locktype='advisory' AND granted)",
        )
        .bind(before)
        .fetch_one(&rig.pool)
        .await
        .unwrap();
        assert!(
            held,
            "{outcome}: acquisition COMMIT must still own the native lock"
        );
        assert_eq!(rig.role_of(id, &member).await, None);
        if outcome == "cancel" {
            request.abort();
            assert!(request.await.unwrap_err().is_cancelled());
        } else {
            if outcome == "error" {
                resume.notify_one();
            }
            let (status, body) =
                tokio::time::timeout(crate::shared::test_wait::HANG_GUARD, request)
                    .await
                    .expect("acquisition COMMIT must fail")
                    .unwrap();
            assert_eq!(
                status,
                StatusCode::INTERNAL_SERVER_ERROR,
                "{outcome}: {body}"
            );
            assert_eq!(body.as_object().unwrap().len(), 1, "{body}");
            assert_eq!(
                body["message"],
                if outcome == "error" {
                    "division by zero"
                } else {
                    "pool timed out while waiting for an open connection"
                },
                "{outcome}: {body}"
            );
        }
        // For cancellation and timeout, COMMIT's completion remains withheld
        // while the armed owner closes. Releasing the relay cannot mask a leak.
        let closed = crate::shared::test_wait::until(async || {
            sqlx::query_scalar("SELECT NOT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1)")
                .bind(before)
                .fetch_one(&rig.pool)
                .await
                .unwrap()
        })
        .await;
        assert!(
            closed,
            "{outcome}: an unconfirmed acquisition COMMIT must close its armed backend"
        );
        let probe = super::super::write_support::TEST_MEMBERSHIP_LIMITS
            .scope(
                (
                    crate::shared::test_wait::HANG_GUARD,
                    "SET LOCAL lock_timeout = '30s'",
                ),
                acquire_membership(&rig.pool, id),
            )
            .await
            .expect("an independent same-key caller must obtain the released native lock");
        drop(probe);
        let (after, restored_timeout): (i32, String) = tokio::time::timeout(
            crate::shared::test_wait::HANG_GUARD,
            sqlx::query_as("SELECT pg_backend_pid(), current_setting('lock_timeout')")
                .fetch_one(&writers),
        )
        .await
        .expect("maxpool1 must replace the armed backend and remain healthy")
        .unwrap();
        assert_ne!(
            before, after,
            "{outcome}: a pooled return must not hide failed cleanup"
        );
        assert_eq!(restored_timeout, original_timeout, "{outcome}");
        let clean: bool =
            sqlx::query_scalar("SELECT xact_start IS NULL FROM pg_stat_activity WHERE pid=$1")
                .bind(after)
                .fetch_one(&rig.pool)
                .await
                .unwrap();
        assert!(
            clean,
            "{outcome}: no acquisition transaction may reach the replacement"
        );
        assert_eq!(
            rig.role_of(id, &member).await,
            None,
            "{outcome}: protected writes must not run"
        );
        resume.notify_one();
        writers.close().await;
        proxy.abort();
    }
    rig.finish();
}
