//! A DCL NAME world publish whose NAME source cannot answer: the names index
//! not current (it cannot establish a holder now) is a retryable 503 naming
//! `nft-index`, still refused, for the owner and a scoped grantee alike; an
//! ambiguous label (two holders, which waiting does not resolve) and any
//! other undetermined answer keep the route's fail-closed 403.

use crate::chain_index::names::{Answer, NameAuthority, NamesError, OwnedName, Purpose};

use super::*;

/// A NAME source whose every answer is `error`.
struct Unanswered(fn(String) -> NamesError);

impl Unanswered {
    fn error<T>(&self) -> Result<T, NamesError> {
        Err((self.0)("the names index cannot answer now".to_string()))
    }
}

#[async_trait::async_trait]
impl NameAuthority for Unanswered {
    async fn owned_names(
        &self,
        _: &str,
        _: Purpose,
    ) -> Result<Answer<Arc<Vec<OwnedName>>>, NamesError> {
        self.error()
    }

    async fn name_owner(&self, _: &str, _: Purpose) -> Result<Answer<Option<String>>, NamesError> {
        self.error()
    }

    async fn name_owners(
        &self,
        _: &[String],
        _: Purpose,
    ) -> Result<Answer<std::collections::HashMap<String, Option<String>>>, NamesError> {
        // Leave one poll for an overlapping pass to subscribe to the lookup.
        tokio::task::yield_now().await;
        self.error()
    }

    async fn still_current(
        &self,
        _: &crate::chain_index::names::Observation,
        _: Purpose,
    ) -> Result<bool, NamesError> {
        Ok(true)
    }

    fn observes(&self) -> bool {
        true
    }
}

#[tokio::test]
async fn a_publish_the_names_index_cannot_answer_now_is_a_retryable_503() {
    for (error, status) in [
        (NamesError::NotEstablished as fn(String) -> NamesError, 503),
        (NamesError::Transient as fn(String) -> NamesError, 503),
        (NamesError::Ambiguous as fn(String) -> NamesError, 403),
        (NamesError::Failed as fn(String) -> NamesError, 403),
    ] {
        let Some(pool) = crate::db::scratch::pool(2).await else {
            return;
        };
        let f = fixture_with_names(
            pool,
            PersonalWorldsPolicy::disabled(),
            None,
            test_settings(),
            "",
            Some(Arc::new(Unanswered(error))),
        )
        .await;
        let (world, wallet, grantee) = (world_name(), Wallet::random(), Wallet::random());
        grant_parcels(&f.pool, &world, &grantee.address, &["0,0"]).await;
        for signer in [&wallet, &grantee] {
            let d = deployment(signer, &world, "Unanswered", "0,0", &["0,0"]).await;
            let body = post_entity(&f.app, &d, status).await;
            if status == 503 {
                assert_eq!(body["source"], "nft-index", "{body}");
                assert_eq!(body["configure"], "MARKETPLACE_NFT_INDEX_ENABLED", "{body}");
                // A transient fault's own text stays in the log.
                let expected = if error("x".into()) == NamesError::Transient("x".into()) {
                    "the ethereum nft index could not be read just now: NAME ownership cannot be established; retry shortly"
                } else {
                    "the names index cannot answer now"
                };
                assert_eq!(body["message"], expected, "{body}");
            } else {
                assert_eq!(
                    body["message"],
                    "Not authorized: could not verify deployment permissions (deploy denied)",
                    "{body}"
                );
            }
        }
        assert!(deployed_entity_ids(&f.pool, &world).await.is_empty());
    }
}

/// Records `owner` as the owner `world`'s grants are issued under.
async fn store_owner(pool: &PgPool, world: &WorldName, owner: &Address) {
    sqlx::query("INSERT INTO worlds.worlds (name, owner) VALUES ($1, $2)")
        .bind(world.key())
        .bind(owner)
        .execute(pool)
        .await
        .unwrap();
}

/// The two parcel routes cannot say whose grants they list while the holder
/// is unknown.
#[tokio::test]
async fn the_parcel_routes_are_a_503_while_the_holder_is_unknown() {
    let Some(pool) = crate::db::scratch::pool(2).await else {
        return;
    };
    let f = fixture_with_names(
        pool,
        PersonalWorldsPolicy::disabled(),
        None,
        test_settings(),
        "",
        Some(Arc::new(Unanswered(NamesError::NotEstablished))),
    )
    .await;
    let (world, owner, grantee) = (world_name(), Wallet::random(), Wallet::random());
    store_owner(&f.pool, &world, &owner.address).await;
    grant_parcels(&f.pool, &world, &grantee.address, &["0,0"]).await;
    let route = format!("/world/{}/permissions/deployment", world.display());
    let of_address = format!("{route}/address/{}/parcels", grantee.address.as_str());
    expect(&f.app, Case::new("get", of_address), 503).await;
    let of_parcels =
        Case::new("post", format!("{route}/parcels")).json(&json!({ "parcels": ["0,0"] }));
    expect(&f.app, of_parcels, 503).await;
}

/// The names `GET /wallet/contribute` lists for `grantee`.
async fn contributes(f: &Fixture, grantee: &Wallet) -> std::collections::BTreeSet<String> {
    let case = Case::new("get", "/wallet/contribute").signed(grantee).await;
    let body = expect(&f.app, case, 200).await;
    let domains = body["domains"].as_array().unwrap();
    assert_eq!(body["count"], domains.len());
    let names = domains.iter().map(|d| d["name"].as_str().unwrap().into());
    names.collect()
}

fn keys<const N: usize>(worlds: [&WorldName; N]) -> std::collections::BTreeSet<String> {
    worlds.map(|world| world.key().to_string()).into()
}

/// The wallet's list grants nothing, so a NAME source that does not answer
/// takes no world out of it.
#[tokio::test]
async fn the_wallets_list_keeps_its_worlds_while_the_names_cannot_be_read() {
    for error in [
        NamesError::NotEstablished as fn(String) -> NamesError,
        NamesError::Transient,
        NamesError::Ambiguous,
        NamesError::Failed,
    ] {
        let Some(pool) = crate::db::scratch::pool(2).await else {
            return;
        };
        let f = fixture_with_names(
            pool,
            PersonalWorldsPolicy::disabled(),
            None,
            test_settings(),
            "",
            Some(Arc::new(Unanswered(error))),
        )
        .await;
        let (world, owner, grantee) = (world_name(), Wallet::random(), Wallet::random());
        store_owner(&f.pool, &world, &owner.address).await;
        grant_parcels(&f.pool, &world, &grantee.address, &["0,0"]).await;
        assert_eq!(contributes(&f, &grantee).await, keys([&world]));
    }
}

/// A NAME source that answers many labels at once, leaves out those it has no
/// holder entry for (an ambiguous label) and keeps what it was asked.
#[derive(Default)]
struct Batched {
    holders: std::collections::HashMap<String, Option<String>>,
    asked: std::sync::Mutex<Vec<(std::collections::BTreeSet<String>, Purpose)>>,
}

#[async_trait::async_trait]
impl NameAuthority for Batched {
    async fn owned_names(
        &self,
        _: &str,
        _: Purpose,
    ) -> Result<Answer<Arc<Vec<OwnedName>>>, NamesError> {
        Err(NamesError::Failed("asked for an owner's names".into()))
    }

    async fn name_owner(&self, _: &str, _: Purpose) -> Result<Answer<Option<String>>, NamesError> {
        Err(NamesError::Failed("asked for one label".into()))
    }

    async fn name_owners(
        &self,
        labels: &[String],
        purpose: Purpose,
    ) -> Result<Answer<std::collections::HashMap<String, Option<String>>>, NamesError> {
        let asked = (labels.iter().cloned().collect(), purpose);
        self.asked.lock().unwrap().push(asked);
        let mut value = self.holders.clone();
        value.retain(|label, _| labels.contains(label));
        Ok(Answer {
            value,
            observation: None,
        })
    }

    async fn still_current(
        &self,
        _: &crate::chain_index::names::Observation,
        _: Purpose,
    ) -> Result<bool, NamesError> {
        Ok(true)
    }

    fn observes(&self) -> bool {
        true
    }
}

/// The wallet's list leaves out a world only when it knows that another
/// wallet holds the name: an ambiguous label, a name nobody holds, an ENS name
/// whose read failed and a world without a stored owner stay. The DCL NAMEs
/// are one display read.
#[tokio::test]
async fn the_wallets_list_decides_each_world_on_its_own() {
    let Some(pool) = crate::db::scratch::pool(2).await else {
        return;
    };
    let (owner, buyer, grantee) = (Wallet::random(), Wallet::random(), Wallet::random());
    let [held, moved, ambiguous, unheld, unowned] = std::array::from_fn(|_| world_name());
    let (ens_held, ens_moved) = (ens_world_name(), ens_world_name());
    let label = |world: &WorldName| world.label().to_string();
    let source = Arc::new(Batched {
        holders: [
            (label(&held), Some(owner.address.to_string())),
            (label(&moved), Some(buyer.address.to_string())),
            (label(&unheld), None),
        ]
        .into(),
        ..Default::default()
    });
    let (resolver, ens) = crate::ens::test_support::resolver().await;
    ens.register(ens_held.key(), &owner.address);
    ens.register(ens_moved.key(), &buyer.address);
    let f = fixture_with_names(
        pool,
        PersonalWorldsPolicy::disabled(),
        Some((resolver, 1024)),
        test_settings(),
        "",
        Some(source.clone()),
    )
    .await;
    let owned = [&held, &moved, &ambiguous, &unheld, &ens_held, &ens_moved];
    for world in owned {
        store_owner(&f.pool, world, &owner.address).await;
    }
    for world in owned.into_iter().chain([&unowned]) {
        grant_parcels(&f.pool, world, &grantee.address, &[]).await;
    }

    ens.set_down(true);
    assert_eq!(
        contributes(&f, &grantee).await,
        keys([&held, &ambiguous, &unheld, &unowned, &ens_held, &ens_moved])
    );
    let labels = [&held, &moved, &ambiguous, &unheld].map(label).into();
    assert_eq!(*source.asked.lock().unwrap(), [(labels, Purpose::Display)]);

    ens.set_down(false);
    assert_eq!(
        contributes(&f, &grantee).await,
        keys([&held, &ambiguous, &unheld, &unowned, &ens_held])
    );
}

/// A NAME source whose first owner answer is `holder` and every later one
/// `error`: the holder the permission check reads, then a lookup that
/// changes.
struct Turning {
    holder: String,
    error: fn(String) -> NamesError,
    calls: std::sync::atomic::AtomicUsize,
}

impl Turning {
    fn owner(&self) -> Result<Answer<Option<String>>, NamesError> {
        if self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
            return Ok(Answer {
                value: Some(self.holder.clone()),
                observation: None,
            });
        }
        Err((self.error)(
            "the names index answers differently now".to_string(),
        ))
    }
}

#[async_trait::async_trait]
impl NameAuthority for Turning {
    async fn owned_names(
        &self,
        _: &str,
        _: Purpose,
    ) -> Result<Answer<Arc<Vec<OwnedName>>>, NamesError> {
        Ok(Answer {
            value: Arc::default(),
            observation: None,
        })
    }

    async fn name_owner(&self, _: &str, _: Purpose) -> Result<Answer<Option<String>>, NamesError> {
        self.owner()
    }

    async fn name_owners(
        &self,
        _: &[String],
        _: Purpose,
    ) -> Result<Answer<std::collections::HashMap<String, Option<String>>>, NamesError> {
        Err((self.error)(
            "the names index answers differently now".to_string(),
        ))
    }

    async fn still_current(
        &self,
        _: &crate::chain_index::names::Observation,
        _: Purpose,
    ) -> Result<bool, NamesError> {
        Ok(true)
    }

    fn observes(&self) -> bool {
        true
    }
}

/// A scoped grantee's publish reads the world's owner twice: the permission
/// check, then the owner the write records. When the first read names the
/// holder and the second cannot, the second is answered as the permission
/// check answers it (the names index not current is its 503, an ambiguous
/// label or a failed read the 403), and the world is left as it was.
#[tokio::test]
async fn a_grantee_whose_owner_lookup_changes_is_refused_as_the_check_is() {
    for (error, status) in [
        (NamesError::NotEstablished as fn(String) -> NamesError, 503),
        (NamesError::Transient as fn(String) -> NamesError, 503),
        (NamesError::Ambiguous as fn(String) -> NamesError, 403),
        (NamesError::Failed as fn(String) -> NamesError, 403),
    ] {
        let Some(pool) = crate::db::scratch::pool(2).await else {
            return;
        };
        let holder = Wallet::random();
        let f = fixture_with_names(
            pool,
            PersonalWorldsPolicy::disabled(),
            None,
            test_settings(),
            "",
            Some(Arc::new(Turning {
                holder: holder.address.as_str().to_string(),
                error,
                calls: Default::default(),
            })),
        )
        .await;
        let (world, grantee) = (world_name(), Wallet::random());
        grant_parcels(&f.pool, &world, &grantee.address, &["0,0"]).await;
        let before = stored_owner(&f.pool, &world).await;
        let d = deployment(&grantee, &world, "Turning", "0,0", &["0,0"]).await;
        let body = post_entity(&f.app, &d, status).await;
        if status == 503 {
            assert_eq!(body["source"], "nft-index", "{body}");
            assert_eq!(body["configure"], "MARKETPLACE_NFT_INDEX_ENABLED", "{body}");
        } else {
            assert_eq!(
                body["message"],
                "Not authorized: could not verify deployment permissions (deploy denied)",
                "{body}"
            );
        }
        assert!(deployed_entity_ids(&f.pool, &world).await.is_empty());
        assert_eq!(stored_owner(&f.pool, &world).await, before);
    }
}

#[tokio::test]
async fn owner_reconcile_shares_errors_and_records_unresolved_names() {
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let f = fixture_with_names(
        pool,
        PersonalWorldsPolicy::disabled(),
        None,
        test_settings(),
        "",
        Some(Arc::new(Unanswered(NamesError::Transient))),
    )
    .await;
    let world = world_name();
    let candidates = [(world.clone(), None)];
    let mut leader = Box::pin(crate::core::owners::resolve(&f.state, &candidates));
    assert!(futures::poll!(&mut leader).is_pending());
    let mut follower = Box::pin(crate::core::owners::resolve(&f.state, &candidates));
    assert!(futures::poll!(&mut follower).is_pending());
    assert_eq!(
        f.state.owner_lookups.lock().values().next().unwrap().len(),
        1
    );
    let answer = leader.await;
    assert!(answer[world.key()].is_err());
    assert_eq!(follower.await[world.key()], answer[world.key()]);
    assert!(f.state.owner_lookups.lock().is_empty());

    sqlx::query("INSERT INTO worlds.worlds(name) VALUES($1)")
        .bind(world.key())
        .execute(&f.pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO worlds.world_scenes (world_name,entity_id,deployment_auth_chain,entity,deployer,parcels,size)
                 VALUES($1,$1,'[]','{}','deployer',ARRAY['0,0'],1)")
        .bind(world.key()).execute(&f.pool).await.unwrap();
    let report = crate::core::owners::reconcile_owners(&f.state)
        .await
        .unwrap();
    assert_eq!(
        (report.dcl.checked, report.updated, report.dcl.unresolved),
        (1, 0, 1)
    );
    assert!(
        report.check_outcome().is_err(),
        "a pass no authority answered is repeated"
    );
}
