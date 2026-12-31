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
    for (member, expected) in [
        (&holder, json!(["Holder", "bafkface", true])),
        (&seller, json!(["Sold", "bafkface", false])),
        (&denied, withheld(&denied)),
        (&listed_elsewhere, withheld(&listed_elsewhere)),
    ] {
        assert_eq!(shown(&rig, id, &owner, member).await, expected);
    }
}
