//! The two rules every other profile read of the node applies: a profile on any of its content denylists
//! shows nothing of its own, and `hasClaimedName` holds only while the wallet holds the NAME.
use super::*;
use crate::chain_index::names::NamesError;

/// `[name, profilePictureUrl, hasClaimedName]` of `member` in the V1 member list.
async fn shown(rig: &Rig, id: CommunityId, viewer: &Wallet, member: &Wallet) -> Value {
    let (status, body) = hit(
        &rig.app,
        Case::new("get", format!("/v1/communities/{id}/members"))
            .signed(viewer)
            .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let row = body["data"]["results"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["memberAddress"] == member.address.as_str())
        .unwrap_or_else(|| panic!("listed: {body}"));
    json!([row["name"], row["profilePictureUrl"], row["hasClaimedName"]])
}

#[tokio::test]
async fn a_member_shows_no_withheld_profile_and_no_name_it_sold() {
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let (owner, holder, seller) = (wallet(), wallet(), wallet());
    let (denied, listed_elsewhere) = (wallet(), wallet());
    let id = rig.community(&owner, false).await;
    for (member, name) in [
        (&holder, "Holder"),
        (&seller, "Sold"),
        (&denied, "Denied"),
        (&listed_elsewhere, "Listed"),
    ] {
        rig.member(id, member, "member").await;
        rig.profile(member, name, true).await;
    }
    rig.names.clear();
    rig.name_owner(&holder, "Holder");
    rig.name_owner(&denied, "Denied");
    rig.name_owner(&listed_elsewhere, "Listed");
    let entity = async |of: &Wallet| -> String {
        sqlx::query_scalar("SELECT entity_id FROM content.active_pointers WHERE pointer = $1")
            .bind(&of.address)
            .fetch_one(&rig.pool)
            .await
            .unwrap()
    };
    // The operator's own list and one of `DENYLIST_URLS`.
    let denylist = rig.state.storage.denylist();
    denylist.operator_insert(&entity(&denied).await);
    denylist.set_remote("remote", [entity(&listed_elsewhere).await]);
    let withheld = |of: &Wallet| json!([of.address.as_str(), "", false]);

    // While the NAME source can't tell, the flag is as deployed, and that answer is not kept.
    rig.names.fail_with(Some(NamesError::NotEstablished));
    assert_eq!(
        shown(&rig, id, &owner, &seller).await,
        json!(["Sold", "bafkface", true])
    );
    assert_eq!(shown(&rig, id, &owner, &denied).await, withheld(&denied));

    rig.names.fail_with(None);
    rig.state.profiles.clear().await;
    for (member, expected) in [
        (&holder, json!(["Holder", "bafkface", true])),
        (&seller, json!(["Sold", "bafkface", false])),
        (&denied, withheld(&denied)),
        (&listed_elsewhere, withheld(&listed_elsewhere)),
    ] {
        assert_eq!(shown(&rig, id, &owner, member).await, expected);
    }

    // The mail settings read a wallet's profile too, and keep it where the lists look.
    let notifications = crate::notifications::State::new(
        rig.pool.clone(),
        crate::rpc::profiles::Profiles::from_registry(rig.state.profiles.registry()),
        Default::default(),
        crate::http::Outbound::for_tests(),
        None,
    );
    sqlx::query("DELETE FROM social.registry_profile_cache WHERE profile_key = $1")
        .bind(&denied.address)
        .execute(&rig.pool)
        .await
        .unwrap();
    let email = format!("{}@example.com", uuid::Uuid::new_v4().simple());
    notifications
        .store
        .set_email(&denied.address, None, &email, false, false)
        .await
        .unwrap();
    assert_eq!(shown(&rig, id, &owner, &denied).await, withheld(&denied));
}

#[tokio::test]
async fn one_page_asks_a_name_source_that_fails_or_hangs_and_the_next_does_not() {
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let (owner, member) = (wallet(), wallet());
    let id = rig.community(&owner, false).await;
    rig.member(id, &member, "member").await;
    rig.profile(&member, "Holder", true).await;
    for (round, failure) in [
        (1, Some(NamesError::Failed as fn(String) -> NamesError)),
        (2, None),
    ] {
        rig.names.fail_with(failure);
        rig.names.hang_after(0);
        rig.state.profiles.clear().await;
        for _ in 0..3 {
            assert_eq!(
                shown(&rig, id, &owner, &member).await,
                json!(["Holder", "bafkface", true])
            );
            assert_eq!(rig.names.asked(), round);
        }
    }
}

#[tokio::test]
async fn what_a_slow_name_source_told_in_time_is_kept() {
    let Some(rig) = Rig::new(Settings::for_tests()).await else {
        return;
    };
    let sellers: Vec<Wallet> = (0..20).map(|_| wallet()).collect();
    for seller in &sellers {
        rig.profile(seller, "Sold", true).await;
    }
    let sellers: Vec<String> = sellers.iter().map(|w| w.address.to_string()).collect();
    rig.names.clear();
    // Two groups of eight are told, the third one hangs.
    rig.names.hang_after(16);
    for _ in 0..2 {
        let shown = rig.state.profiles.try_get_profiles(&sellers).await.unwrap();
        let claimed = shown.values().filter(|p| p.has_claimed_name).count();
        assert_eq!((shown.len(), claimed), (20, 4));
    }
    let kept: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM social.registry_profile_cache WHERE profile_key = ANY($1)",
    )
    .bind(&sellers)
    .fetch_one(&rig.pool)
    .await
    .unwrap();
    assert_eq!(kept, 16);
}
