use super::*;
use crate::self_preview::test_ipfs as ipfs;
use bevy::ecs::system::SystemState;
use system_bridge::SelfPreviewOptions;

const API: &str = "https://builder-api.example.test";
const COLLECTION: &str = "0f5e3c8a-1b2c-4d5e-8f90-a1b2c3d4e5f6";
const ITEM: &str = "11111111-2222-4333-8444-555555555555";
// a token of the real shape (the builder's compact-lowercase vector)
const TOKEN: &str = "AQBbfjwan0JNjrahDC0-T1pra0nSAAJYGefjdufCE7fn5-Rsxwpd0Iba_yr38uMDyG3Kx9ceM4cnvqrMeRPSuvUqdXrfk3pbHeieMBxXDj0WtlIS2MAlwf3yhZesPdYnKJQ3Qa-HPCdtKrpmHN9odmYfqLsxz1m1Al0I3wkK6mNf-Xxup-68u9LCLD-eFApIAprsqVPC-fCHhIbRNYJfN_z6mS0ZrrmMa59OZcAcGDIwMjctMDItMTRUMDg6MDA6MDAuMDAwWg";

fn session() -> SelfPreview {
    SelfPreview(SelfPreviewOptions {
        active: true,
        builder_collections: vec![COLLECTION.to_owned()],
        ..Default::default()
    })
}

fn item() -> PreviewItem {
    PreviewItem {
        kind: PreviewItemKind::Wearable,
        id: ITEM.to_owned(),
        metadata: r#"{"id":"x","name":"Hat","thumbnail":"thumbnail.png"}"#.to_owned(),
        contents: vec![
            ("model.glb".to_owned(), "bafkreimodel".to_owned()),
            ("thumbnail.png".to_owned(), "bafkreithumb".to_owned()),
        ],
    }
}

/// An item of its own id.
fn numbered(n: usize) -> PreviewItem {
    PreviewItem {
        id: format!("11111111-2222-4333-8444-{n:012}"),
        ..item()
    }
}

fn collection(items: Vec<PreviewItem>) -> PreviewCollection {
    PreviewCollection {
        collection_id: COLLECTION.to_owned(),
        items,
        failed: None,
        uploaded: None,
    }
}

fn granted() -> String {
    format!("{API}/v1/storage/preview/{TOKEN}/contents/")
}

fn entry(base_url: String, state: CollectionState, grant: Option<GrantTimes>) -> Registered {
    Registered {
        id: COLLECTION.to_owned(),
        base_url,
        grant,
        items: vec![item()],
        old_base: None,
        denied: false,
        registered: Vec::new(),
        updates: 0,
        state,
        generation: 0,
        busy: false,
        recover_retry: None,
    }
}

fn check(collection: &PreviewCollection) -> Result<Vec<PreviewItem>, String> {
    validate(collection, &session())
}

#[test]
fn a_collection_outside_the_launch_list_or_session_is_refused() {
    assert!(check(&collection(vec![item()])).is_ok());
    let mut other = collection(vec![]);
    other.collection_id = ITEM.to_owned();
    assert!(check(&other).is_err());
    assert!(validate(&collection(vec![]), &SelfPreview::default()).is_err());
    let mut inactive = session();
    inactive.0.active = false;
    assert!(validate(&collection(vec![]), &inactive).is_err());
}

#[test]
fn items_out_of_bounds_are_left_out() {
    let refused = |change: &dyn Fn(&mut PreviewItem)| {
        let mut bad = item();
        change(&mut bad);
        check(&collection(vec![bad, item()])).unwrap() == [item()]
    };
    assert!(refused(&|i| i.contents.clear()));
    assert!(refused(&|i| i.id = "not-a-uuid".to_owned()));
    assert!(refused(
        &|i| i.id = "AAAAAAAA-2222-4333-8444-555555555555".to_owned()
    ));
    assert!(refused(
        &|i| i.contents = vec![("a".into(), "bafk/../x".into())]
    ));
    assert!(refused(
        &|i| i.contents = vec![("a".into(), "bafk?x".into())]
    ));
    assert!(refused(
        &|i| i.contents = vec![(String::new(), "bafk".into())]
    ));
    assert!(refused(&|i| {
        i.contents = (0..=MAX_FILES)
            .map(|n| (format!("f{n}"), "h".into()))
            .collect()
    }));
    assert!(refused(
        &|i| i.metadata = "x".repeat(MAX_ITEM_METADATA_BYTES + 1)
    ));
    assert!(refused(
        &|i| i.contents = vec![("é".repeat(257), "bafk".into())]
    ));
    let many = (0..=MAX_ITEMS).map(numbered).collect();
    assert_eq!(check(&collection(many)).unwrap().len(), MAX_ITEMS);
    assert_eq!(check(&collection(vec![item(), item()])).unwrap(), [item()]);
}

#[test]
fn a_full_collection_of_ordinary_items_is_accepted() {
    let ordinary = |n| PreviewItem {
        metadata: format!("{{\"name\":\"{}\"}}", "x".repeat(2 * 1024)),
        ..numbered(n)
    };
    let items = (0..MAX_ITEMS).map(ordinary).collect();
    assert_eq!(check(&collection(items)).unwrap().len(), MAX_ITEMS);
}

#[test]
fn the_document_names_the_draft_urn() {
    let urn = builder_preview_urn(ITEM);
    let doc: Value =
        serde_json::from_slice(&entity_document(&item(), &draft_hash(ITEM), &urn).unwrap())
            .unwrap();
    assert_eq!(doc["metadata"]["id"], urn.as_str());
    assert_eq!(doc["metadata"]["name"], "Hat");
    assert_eq!(doc["pointers"][0], urn.as_str());
    assert_eq!(doc["content"][0]["hash"], "bafkreimodel");
    assert!(entity_document(
        &PreviewItem {
            metadata: "[]".into(),
            ..item()
        },
        "h",
        &urn
    )
    .is_err());
}

#[test]
fn only_decentralands_builders_and_loopback_get_a_grant_on_the_desktop() {
    assert!(signs_for("https://builder-api.decentraland.org", None));
    assert!(signs_for("http://127.0.0.1:5222/builder-api", None));
    assert!(signs_for("http://localhost:8000", None));
    for api in [
        API,
        "https://builder-api.decentraland.org.example.test",
        "https://builder-api.decentraland.today",
        // another deployment's builder: a grant works on every node
        "https://builder-api.decentraland.zone",
        "https://node.example.test/builder-api",
        "not a url",
    ] {
        assert!(!signs_for(api, None), "{api}");
    }
}

#[test]
fn on_the_web_only_the_pages_own_builder_route_gets_a_grant() {
    let page = Some("https://node.example.test");
    assert!(signs_for("https://node.example.test/builder-api", page));
    assert!(signs_for("https://builder-api.decentraland.org", page));
    assert!(signs_for(
        "http://127.0.0.1:5222/builder-api",
        Some("http://127.0.0.1:5222")
    ));
    for api in [
        "https://node.example.test",
        "https://node.example.test/builder-api/other",
        "https://node.example.test/user-content/builder-api",
        "http://node.example.test/builder-api",
        "http://127.0.0.1:5222/builder-api",
    ] {
        assert!(!signs_for(api, page), "{api}");
    }
    assert!(!signs_for(
        "https://node.example.test/builder-api",
        Some("null")
    ));
}

#[test]
fn the_pre_check_status_decides_the_outcome() {
    let upstream = "https://builder-api.decentraland.org";
    assert_eq!(precheck_outcome(200, API, None), Ok(false));
    assert_eq!(
        precheck_outcome(401, API, None),
        Err(PreviewFailureReason::NoAccess)
    );
    assert_eq!(
        precheck_outcome(403, API, None),
        Err(PreviewFailureReason::NoAccess)
    );
    assert_eq!(
        precheck_outcome(404, API, None),
        Err(PreviewFailureReason::NotFound)
    );
    assert_eq!(
        precheck_outcome(405, API, None),
        Err(PreviewFailureReason::Unavailable)
    );
    assert_eq!(
        precheck_outcome(503, API, None),
        Err(PreviewFailureReason::Unavailable)
    );
    assert_eq!(
        precheck_outcome(404, upstream, None),
        Ok(true),
        "files read unsigned"
    );
    assert_eq!(precheck_outcome(405, upstream, None), Ok(true));
    assert_eq!(
        precheck_outcome(403, upstream, None),
        Err(PreviewFailureReason::NoAccess)
    );
    assert_eq!(
        precheck_outcome(401, API, Some(-90)),
        Err(PreviewFailureReason::Clock),
        "a signature stamped outside the builder's window"
    );
    assert_eq!(
        precheck_outcome(401, API, Some(30)),
        Err(PreviewFailureReason::NoAccess)
    );
    assert_eq!(
        precheck_outcome(403, API, Some(-90)),
        Err(PreviewFailureReason::NoAccess)
    );
}

#[test]
fn issued_follows_the_builders_clock() {
    let date = "Fri, 15 Jan 2027 08:00:00 GMT";
    let server = 1_800_000_000;
    let ahead = clock_offset(date, (server - 120) as f64).unwrap();
    assert_eq!(ahead, 120);
    assert_eq!(clock_offset(date, (server + 30) as f64), Some(-30));
    assert_eq!(clock_offset("yesterday", 0.0), None);
    // a builder moves a grant's window an hour at most
    assert_eq!(
        clock_offset(date, (server - 86_400) as f64),
        Some(MAX_CLOCK_OFFSET)
    );
    let local = (server - 120) as f64 + 0.4;
    assert_eq!(
        grant_window(local, Some(ahead)),
        (server - ISSUED_BACK, server - ISSUED_BACK + 600)
    );
    assert_eq!(
        grant_window(local, None),
        (server - 120 - ISSUED_BACK, server - 120 - ISSUED_BACK + 600),
        "no readable Date: the local clock"
    );
}

#[test]
fn a_grant_is_renewed_before_it_expires() {
    let grant = GrantTimes {
        expires: 1_000,
        renew_from: (1_000 - RENEW_BEFORE) as f64,
        after_expiry: false,
    };
    assert!(!renewal_due(grant, (1_000 - RENEW_BEFORE - 1) as f64));
    assert!(renewal_due(grant, (1_000 - RENEW_BEFORE) as f64));
    assert!(
        renewal_due(grant, 5_000.0),
        "a throttled tab's first frame back"
    );
}

#[test]
fn a_refused_read_is_told_apart_by_its_body() {
    let body = |message: &str| {
        json!({ "ok": false, "error": "Unauthenticated", "data": { "message": message } })
            .to_string()
            .into_bytes()
    };
    assert_eq!(probe_reason(&body("Expired grant")), Probe::Expired);
    assert_eq!(probe_reason(&body("Invalid grant")), Probe::Invalid);
    assert_eq!(probe_reason(&body("Something else")), Probe::Other);
    assert_eq!(probe_reason(b"<html>"), Probe::Other);

    assert_eq!(after_probe(Probe::Expired, false), ProbeAction::Recover);
    assert_eq!(
        after_probe(Probe::Expired, true),
        ProbeAction::Fail(PreviewFailureReason::Clock),
        "a grant signed after an expiry that should still hold: signing again would not help"
    );
    // after a clock correction, or with a format the node can't read: signed once again
    assert_eq!(after_probe(Probe::Invalid, false), ProbeAction::Recover);
    assert_eq!(
        after_probe(Probe::Invalid, true),
        ProbeAction::Fail(PreviewFailureReason::Unavailable)
    );
    assert_eq!(after_probe(Probe::Other, false), ProbeAction::Nothing);
    // the refusal stays unexplained, so the collection recovers later
    assert_eq!(
        after_probe(Probe::NoAnswer, false),
        ProbeAction::RecoverLater
    );
}

const EMOTE: &str = "22222222-3333-4444-8555-666666666666";

fn emote() -> PreviewItem {
    PreviewItem {
        kind: PreviewItemKind::Emote,
        id: EMOTE.to_owned(),
        ..item()
    }
}

fn drafts_world() -> World {
    let mut world = World::new();
    world.insert_resource(ipfs());
    world.init_resource::<Collectibles<Wearable>>();
    world.init_resource::<Collectibles<Emote>>();
    world.init_resource::<Events<CollectibleReplaced<Wearable>>>();
    world.init_resource::<Events<CollectibleReplaced<Emote>>>();
    world
}

#[test]
fn registration_puts_the_files_under_the_prefix_and_renewal_moves_them() {
    let mut world = drafts_world();
    let mut system = SystemState::<Drafts>::new(&mut world);
    let mut drafts = system.get_mut(&mut world);
    let mut registered = entry(granted(), CollectionState::Registered, None);
    registered.items = vec![item(), emote()];
    apply_items(&mut registered, API, &mut drafts, |_| false, &[]);
    assert_eq!(registered.count(PreviewItemKind::Wearable), 1);
    assert_eq!(registered.count(PreviewItemKind::Emote), 1);
    assert!(drafts
        .ipfs
        .is_private_url(&format!("{}bafkreimodel", granted())));

    let renewed = granted().replace("AQBb", "AQBc");
    move_to(&mut registered, &drafts.ipfs, renewed.clone());
    assert_eq!(registered.base_url, renewed);
    assert_eq!(
        drafts.ipfs.rebase(&granted(), "x"),
        0,
        "nothing is left on the old grant"
    );
    assert_eq!(drafts.ipfs.rebase(&renewed, &granted()), 2);
}

#[test]
fn an_item_dropped_from_one_collection_keeps_the_urn_another_now_registers() {
    let mut world = drafts_world();
    let mut system = SystemState::<Drafts>::new(&mut world);
    let mut drafts = system.get_mut(&mut world);
    let mut from = entry(granted(), CollectionState::Registered, None);
    apply_items(&mut from, API, &mut drafts, |_| false, &[]);
    let mut to = entry(granted(), CollectionState::Registered, None);
    to.id = "33333333-3333-4444-8555-666666666666".to_owned();
    apply_items(&mut to, API, &mut drafts, |_| false, &[]);
    from.items.clear();
    apply_items(&mut from, API, &mut drafts, |_| false, &[]);
    let urn =
        collectibles::urn::CollectibleUrn::<Wearable>::new(&builder_preview_urn(ITEM)).unwrap();
    assert_eq!(
        drafts.wearables.inline_hash(&urn),
        to.registered
            .iter()
            .find(|h| h.id == ITEM)
            .map(|h| h.hash.as_str())
    );
}

#[test]
fn an_unchanged_item_is_not_registered_again() {
    let mut world = drafts_world();
    let mut system = SystemState::<Drafts>::new(&mut world);
    let mut drafts = system.get_mut(&mut world);
    let mut registered = entry(granted(), CollectionState::Registered, None);
    registered.items = vec![item()];
    apply_items(&mut registered, API, &mut drafts, |_| false, &[]);
    // moved where no registration points: registering again would bring it back
    assert_eq!(drafts.ipfs.rebase(&granted(), "moved"), 1);
    apply_items(&mut registered, API, &mut drafts, |_| false, &[]);
    assert_eq!(drafts.ipfs.rebase(&granted(), &granted()), 0);
    registered.items[0].metadata = r#"{"name":"Cap"}"#.to_owned();
    apply_items(&mut registered, API, &mut drafts, |_| false, &[]);
    assert_eq!(drafts.ipfs.rebase(&granted(), &granted()), 1, "the edit");
    assert_eq!(
        drafts.ipfs.rebase("moved", "moved"),
        1,
        "the version before it is kept"
    );
    // told at the first registration and at the edit, not for the unchanged list
    assert_eq!(
        world
            .resource::<Events<CollectibleReplaced<Wearable>>>()
            .len(),
        2
    );
}

#[test]
fn the_answer_names_only_the_items_that_registered() {
    let mut world = drafts_world();
    let mut system = SystemState::<Drafts>::new(&mut world);
    let mut drafts = system.get_mut(&mut world);
    let mut registered = entry(granted(), CollectionState::Registered, None);
    let unreadable = PreviewItem {
        metadata: "[]".to_owned(),
        ..emote()
    };
    registered.items = vec![item(), unreadable];
    apply_items(&mut registered, API, &mut drafts, |_| false, &[]);
    let PreviewCollectionResult::Registered { urns, smart, .. } =
        registered.registered_answer(Vec::new())
    else {
        panic!("not registered");
    };
    assert_eq!(
        urns.into_iter().collect::<Vec<_>>(),
        [(ITEM.to_owned(), builder_preview_urn(ITEM))]
    );
    assert!(smart.is_empty());
}

#[test]
fn the_answer_names_the_wearables_that_carry_a_scene() {
    let mut world = drafts_world();
    let mut system = SystemState::<Drafts>::new(&mut world);
    let mut drafts = system.get_mut(&mut world);
    let mut registered = entry(granted(), CollectionState::Registered, None);
    let mut smart = numbered(2);
    smart
        .contents
        .push(("Male/Scene.json".to_owned(), "bafkreiscene".to_owned()));
    let emote_with_scene = PreviewItem {
        id: numbered(3).id,
        contents: smart.contents.clone(),
        ..emote()
    };
    registered.items = vec![item(), smart.clone(), emote_with_scene];
    apply_items(&mut registered, API, &mut drafts, |_| false, &[]);
    // kept unchanged on a repeat
    apply_items(&mut registered, API, &mut drafts, |_| false, &[]);
    let PreviewCollectionResult::Registered {
        urns, smart: named, ..
    } = registered.registered_answer(Vec::new())
    else {
        panic!("not registered");
    };
    assert_eq!(urns.len(), 3);
    assert_eq!(named, [smart.id]);
}

fn kinds(entry: &Registered) -> Vec<(PreviewItemKind, &str)> {
    entry
        .registered
        .iter()
        .map(|h| (h.kind, h.id.as_str()))
        .collect()
}

#[test]
fn a_draft_missing_from_a_new_list_is_unregistered() {
    let mut world = drafts_world();
    let mut system = SystemState::<Drafts>::new(&mut world);
    let mut drafts = system.get_mut(&mut world);
    let mut registered = entry(granted(), CollectionState::Registered, None);
    registered.items = vec![item(), emote()];
    apply_items(&mut registered, API, &mut drafts, |_| false, &[]);
    registered.items = vec![item()];
    apply_items(&mut registered, API, &mut drafts, |_| false, &[]);
    assert_eq!(kinds(&registered), [(PreviewItemKind::Wearable, ITEM)]);
    assert_eq!(
        drafts.ipfs.rebase(&granted(), &granted()),
        1,
        "its files are gone"
    );

    // the same item as its other kind, and metadata that no longer reads
    registered.items = vec![PreviewItem {
        kind: PreviewItemKind::Emote,
        ..item()
    }];
    apply_items(&mut registered, API, &mut drafts, |_| false, &[]);
    assert_eq!(kinds(&registered), [(PreviewItemKind::Emote, ITEM)]);
    assert_eq!(drafts.ipfs.rebase(&granted(), &granted()), 1);
    registered.items[0].metadata = "[]".to_owned();
    apply_items(&mut registered, API, &mut drafts, |_| false, &[]);
    assert!(registered.registered.is_empty());
    assert_eq!(drafts.ipfs.rebase(&granted(), &granted()), 0);
}

#[test]
fn an_account_change_drops_every_grant_and_draft() {
    let mut world = drafts_world();
    let mut system = SystemState::<Drafts>::new(&mut world);
    let mut drafts = system.get_mut(&mut world);
    let mut state = PreviewCollections {
        account: Some(Address::repeat_byte(1)),
        ..Default::default()
    };
    state.collections.push(entry(
        granted(),
        CollectionState::Registered,
        Some(grant(0)),
    ));
    apply_items(&mut state.collections[0], API, &mut drafts, |_| false, &[]);
    state.follow_account(Some(Address::repeat_byte(1)), &mut drafts);
    assert_eq!(
        state.collections[0].generation, 0,
        "the same account keeps it"
    );

    state.follow_account(Some(Address::repeat_byte(2)), &mut drafts);
    let dropped = &state.collections[0];
    assert_eq!(dropped.state, CollectionState::Stale);
    assert_eq!(dropped.grant, None);
    assert_eq!(
        dropped.generation, 1,
        "a task of the old account is dropped"
    );
    assert!(dropped.items.is_empty() && dropped.registered.is_empty());
    let dead = dropped.base_url.clone();
    assert!(!dead.contains(TOKEN));
    assert_eq!(drafts.ipfs.rebase(&granted(), "x"), 0);
    assert_eq!(drafts.ipfs.rebase(&dead, "x"), 0, "no draft is registered");
}

/// A grant that expires `left` seconds from now and is not due for renewal.
fn grant(left: i64) -> GrantTimes {
    GrantTimes {
        expires: local_seconds() as i64 + left,
        renew_from: f64::MAX,
        after_expiry: false,
    }
}

/// The urns of the wearables reported as replaced.
#[derive(Resource, Default)]
struct Told(Vec<String>);

fn app(collection: Registered) -> App {
    IoTaskPool::get_or_init(Default::default);
    let mut app = App::new();
    app.add_event::<SystemApi>()
        .insert_resource(session())
        .insert_resource(ipfs())
        .init_resource::<Wallet>()
        .init_resource::<Collectibles<Wearable>>()
        .init_resource::<Collectibles<Emote>>()
        .add_event::<CollectibleReplaced<Wearable>>()
        .add_event::<CollectibleReplaced<Emote>>()
        .init_resource::<EventSenders>()
        .init_resource::<PreviewCollections>()
        .init_resource::<Told>()
        .add_systems(
            Update,
            (
                set_preview_collection,
                drive_grants,
                |mut events: EventReader<CollectibleReplaced<Wearable>>, mut told: ResMut<Told>| {
                    told.0.extend(events.read().map(|e| e.urn.to_string()));
                },
            )
                .chain(),
        );
    app.world_mut()
        .run_system_cached_with(
            |collection: In<Registered>,
             mut drafts: Drafts,
             mut state: ResMut<PreviewCollections>| {
                let mut collection = collection.0;
                apply_items(&mut collection, API, &mut drafts, |_| false, &[]);
                state.collections.push(collection);
            },
            collection,
        )
        .unwrap();
    app
}

fn state(app: &mut App) -> Mut<'_, PreviewCollections> {
    app.world_mut().resource_mut::<PreviewCollections>()
}

/// Puts a finished grant task of the current generation in flight.
fn answered(app: &mut App, purpose: Purpose, result: Result<Granted, PreviewFailureReason>) {
    let mut state = state(app);
    let account = state.account;
    let entry = &mut state.collections[0];
    entry.busy = true;
    let (id, generation) = (entry.id.clone(), entry.generation);
    state.tasks.push(GrantTask {
        id,
        generation,
        account,
        purpose,
        task: IoTaskPool::get().spawn(async { result }),
    });
}

/// Runs frames until no task is left.
fn settle(app: &mut App) {
    for _ in 0..500 {
        app.update();
        let state = state(app);
        if state.tasks.is_empty() && state.probes.is_empty() {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
    panic!("a task never finished");
}

fn another_grant() -> Granted {
    Granted {
        base_url: granted().replace("AQBb", "AQBc"),
        grant: Some(grant(600)),
        clock_offset: None,
    }
}

#[test]
fn a_failed_early_renewal_keeps_the_grant_until_it_expires() {
    let mut app = app(entry(
        granted(),
        CollectionState::Registered,
        Some(grant(170)),
    ));
    let unavailable = || Err(PreviewFailureReason::Unavailable);
    answered(&mut app, Purpose::Renew, unavailable());
    settle(&mut app);
    let now = local_seconds();
    let kept = &state(&mut app).collections[0];
    assert_eq!(kept.state, CollectionState::Registered);
    assert_eq!(kept.base_url, granted());
    assert_eq!(kept.registered.len(), 1);
    let next = kept.grant.unwrap().renew_from - now;
    assert!((RENEW_RETRY - 5.0..=RENEW_RETRY).contains(&next), "{next}");

    state(&mut app).collections[0].grant = Some(grant(-1));
    answered(&mut app, Purpose::Renew, unavailable());
    settle(&mut app);
    let failed = &state(&mut app).collections[0];
    assert_eq!(
        failed.state,
        CollectionState::Failed(PreviewFailureReason::Unavailable)
    );
    assert_ne!(failed.base_url, granted());
}

#[test]
fn a_recovery_that_fails_on_a_transient_error_is_tried_again_before_the_collection_fails() {
    let mut transient = app(entry(
        granted(),
        CollectionState::Registered,
        Some(grant(-1)),
    ));
    for tries in 1..RECOVER_TRIES {
        answered(
            &mut transient,
            Purpose::Recover,
            Err(PreviewFailureReason::Unavailable),
        );
        settle(&mut transient);
        let kept = &state(&mut transient).collections[0];
        assert_eq!(kept.state, CollectionState::Registered);
        assert_eq!(kept.base_url, granted());
        assert_eq!(kept.recover_retry.map(|(_, t)| t), Some(tries));
        assert!(state(&mut transient).tasks.is_empty(), "the next try waits");
        state(&mut transient).collections[0].denied = true;
        transient.update();
        assert!(
            state(&mut transient).probes.is_empty(),
            "a refused read waits for the retry"
        );
        assert!(state(&mut transient).collections[0].denied);
        state(&mut transient).collections[0].denied = false;
        state(&mut transient).collections[0].recover_retry = Some((Instant::now(), tries));
        transient.update();
        assert!(
            matches!(state(&mut transient).tasks.as_slice(), [t] if matches!(t.purpose, Purpose::Recover)),
            "a due retry recovers again"
        );
        state(&mut transient).tasks.clear();
        state(&mut transient).collections[0].busy = false;
    }
    answered(
        &mut transient,
        Purpose::Recover,
        Err(PreviewFailureReason::Unavailable),
    );
    settle(&mut transient);
    assert_eq!(
        state(&mut transient).collections[0].state,
        CollectionState::Failed(PreviewFailureReason::Unavailable)
    );

    let mut refused = app(entry(
        granted(),
        CollectionState::Registered,
        Some(grant(-1)),
    ));
    answered(
        &mut refused,
        Purpose::Recover,
        Err(PreviewFailureReason::NoAccess),
    );
    settle(&mut refused);
    assert_eq!(
        state(&mut refused).collections[0].state,
        CollectionState::Failed(PreviewFailureReason::NoAccess)
    );
}

/// Answers every request with a 401, on a thread of its own.
fn refusing_server() -> String {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            let _ = stream.read(&mut [0; 4096]);
            let _ = stream.write_all(
                b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            );
        }
    });
    format!("http://{address}/v1/storage/")
}

/// Reads the draft's model until the server has refused it.
fn read_refused(app: &App) {
    let ipfs = app.world().resource::<IpfsResource>().inner.clone();
    let hash = app.world().resource::<PreviewCollections>().collections[0].registered[0]
        .hash()
        .to_owned();
    let path = std::path::PathBuf::from(&IpfsPath::new(IpfsType::new_content_file(
        hash,
        "model.glb".to_owned(),
    )));
    let mut read =
        IoTaskPool::get().spawn_compat(async move { ipfs.read(&path).await.map(|_| ()) });
    for _ in 0..500 {
        if let Some(read) = read.complete() {
            read.expect_err("the server refuses every read");
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    panic!("the read never finished");
}

#[test]
fn a_read_refused_around_a_renewal_is_asked_for_again_under_the_new_grant() {
    for refused_after_the_move in [false, true] {
        let prefix = refusing_server();
        let mut app = app(entry(
            format!("{prefix}preview/AQBb/contents/"),
            CollectionState::Registered,
            Some(grant(170)),
        ));
        let ipfs = app.world().resource::<IpfsResource>();
        ipfs.add_private_prefix(&prefix, &format!("{prefix}contents/"));
        ipfs.set_realm_about(Default::default());
        app.update();
        app.world_mut().resource_mut::<Told>().0.clear();

        read_refused(&app);
        answered(&mut app, Purpose::Renew, Ok(another_grant()));
        if refused_after_the_move {
            while !state(&mut app).tasks[0].task.is_finished() {
                std::thread::yield_now();
            }
        } else {
            let mut state = state(&mut app);
            let finished = std::mem::replace(
                &mut state.tasks[0].task,
                IoTaskPool::get().spawn(std::future::pending()),
            );
            app.update();
            let mut state = self::state(&mut app);
            assert!(state.collections[0].denied, "kept for after the renewal");
            assert!(state.probes.is_empty());
            state.tasks[0].task = finished;
        }
        settle(&mut app);
        assert_eq!(
            app.world().resource::<Told>().0,
            [builder_preview_urn(ITEM)],
            "{refused_after_the_move}"
        );
        let entry = &state(&mut app).collections[0];
        assert_eq!(entry.base_url, another_grant().base_url);
        assert!(!entry.denied);
    }
}

#[test]
fn recovery_tells_who_wears_a_draft_and_a_plain_renewal_does_not() {
    for (purpose, told) in [
        (Purpose::Recover, vec![builder_preview_urn(ITEM)]),
        (Purpose::Renew, vec![]),
    ] {
        let mut app = app(entry(
            granted(),
            CollectionState::Registered,
            Some(grant(600)),
        ));
        app.update();
        app.world_mut().resource_mut::<Told>().0.clear();
        answered(&mut app, purpose, Ok(another_grant()));
        settle(&mut app);
        assert_eq!(app.world().resource::<Told>().0, told);
    }
}

#[test]
fn collections_without_a_grant_share_no_base() {
    let mut world = drafts_world();
    let mut system = SystemState::<Drafts>::new(&mut world);
    let mut drafts = system.get_mut(&mut world);
    let ipfs = (*drafts.ipfs).clone();
    let other = "1f5e3c8a-1b2c-4d5e-8f90-a1b2c3d4e5f6";
    let mut state = PreviewCollections::default();
    for id in [COLLECTION, other] {
        let mut entry = entry(
            format!("{API}/v1/storage/preview/AQBb{id}/contents/"),
            CollectionState::Registered,
            Some(grant(600)),
        );
        entry.id = id.to_owned();
        ipfs.add_collection(
            id.to_owned(),
            ContentMap(Default::default()),
            Some(ipfs::IpfsModifier {
                base_url: Some(entry.base_url.clone()),
            }),
            None,
        );
        state.collections.push(entry);
    }
    for at in 0..2 {
        state.fail(
            at,
            PreviewFailureReason::Clock,
            &mut drafts,
            &mut EventSenders::default(),
        );
    }
    assert_ne!(state.collections[0].base_url, state.collections[1].base_url);
    move_to(&mut state.collections[0], &ipfs, granted());
    assert_eq!(ipfs.rebase(&granted(), "x"), 1, "only its own files moved");
}

#[test]
fn failing_a_collection_read_without_a_grant_leaves_the_others_files_in_place() {
    let mut world = drafts_world();
    let mut system = SystemState::<Drafts>::new(&mut world);
    let mut drafts = system.get_mut(&mut world);
    let ipfs = (*drafts.ipfs).clone();
    let unsigned = builder_unsigned_base(API);
    let other = "1f5e3c8a-1b2c-4d5e-8f90-a1b2c3d4e5f6";
    let mut state = PreviewCollections::default();
    for id in [COLLECTION, other] {
        let mut entry = entry(unsigned.clone(), CollectionState::Unsigned, None);
        entry.id = id.to_owned();
        ipfs.add_collection(
            id.to_owned(),
            ContentMap(Default::default()),
            Some(ipfs::IpfsModifier {
                base_url: Some(unsigned.clone()),
            }),
            None,
        );
        state.collections.push(entry);
    }
    state.fail(
        0,
        PreviewFailureReason::Unavailable,
        &mut drafts,
        &mut EventSenders::default(),
    );
    assert_eq!(state.collections[1].state, CollectionState::Unsigned);
    assert_eq!(
        ipfs.rebase(&unsigned, "x"),
        2,
        "nothing moved off the shared base"
    );
}

#[test]
fn an_account_switch_during_a_renewal_registers_nothing() {
    let mut app = app(entry(
        granted(),
        CollectionState::Registered,
        Some(grant(170)),
    ));
    answered(&mut app, Purpose::Renew, Ok(another_grant()));
    // the wallet signs for nobody: the account the renewal was asked by is gone
    let mut previous = state(&mut app);
    previous.account = Some(Address::repeat_byte(1));
    previous.tasks[0].account = Some(Address::repeat_byte(1));
    settle(&mut app);
    let entry = &state(&mut app).collections[0];
    assert_eq!(entry.state, CollectionState::Stale);
    assert_eq!(entry.grant, None);
    assert!(entry.registered.is_empty() && entry.items.is_empty());
    let dead = entry.base_url.clone();
    let ipfs = app.world().resource::<IpfsResource>();
    for base in [granted(), another_grant().base_url, dead] {
        assert_eq!(ipfs.rebase(&base, "x"), 0, "{base}");
    }
}

#[test]
fn a_read_refused_as_expired_again_fails_instead_of_signing_again() {
    let mut app = app(entry(
        granted(),
        CollectionState::Registered,
        Some(grant(600)),
    ));
    answered(&mut app, Purpose::Recover, Ok(another_grant()));
    settle(&mut app);
    assert!(state(&mut app).collections[0].grant.unwrap().after_expiry);

    let mut refused = state(&mut app);
    let generation = refused.collections[0].generation;
    refused.probes.push(ProbeTask {
        id: COLLECTION.to_owned(),
        generation,
        task: IoTaskPool::get().spawn(async { Probe::Expired }),
    });
    settle(&mut app);
    let state = state(&mut app);
    assert_eq!(
        state.collections[0].state,
        CollectionState::Failed(PreviewFailureReason::Clock)
    );
    assert!(state.tasks.is_empty(), "nothing signs again");
}

#[test]
fn the_builder_base_is_spelled_as_a_request_spells_it() {
    assert_eq!(
        normalised("HTTPS://Builder-API.Example.test:443/"),
        "https://builder-api.example.test"
    );
    assert_eq!(
        normalised("http://127.0.0.1:5222/builder-api/"),
        "http://127.0.0.1:5222/builder-api"
    );
}

#[test]
fn a_repeat_while_the_grant_holds_signs_nothing() {
    let mut app = app(entry(
        granted(),
        CollectionState::Registered,
        Some(grant(600)),
    ));
    let mut second = item();
    second.id = "33333333-3333-4444-8555-666666666666".to_owned();
    let (sender, mut receiver) = RpcResultSender::channel();
    app.world_mut().send_event(SystemApi::SetPreviewCollection(
        collection(vec![item(), second.clone()]),
        sender,
    ));
    app.update();
    assert_eq!(
        receiver.poll_once().unwrap().unwrap(),
        Ok(PreviewCollectionResult::Registered {
            urns: [ITEM, &second.id]
                .map(|id| (id.to_owned(), builder_preview_urn(id)))
                .into(),
            smart: Vec::new(),
            dropped: Vec::new(),
        })
    );
    let state = app.world().resource::<PreviewCollections>();
    assert!(state.tasks.is_empty());
    assert_eq!(state.collections[0].items.len(), 2);
    assert_eq!(registered_items(state), [2, 0]);
    assert_eq!(state.collections[0].base_url, granted());
}

#[test]
fn diagnostics_hold_no_grant() {
    let mut state = PreviewCollections {
        clock_offset: Some(0),
        ..Default::default()
    };
    let mut registered = entry(
        granted(),
        CollectionState::Registered,
        Some(GrantTimes {
            expires: local_seconds() as i64 + 61,
            renew_from: f64::MAX,
            after_expiry: false,
        }),
    );
    registered.registered = [
        (PreviewItemKind::Wearable, ITEM),
        (PreviewItemKind::Wearable, COLLECTION),
        (PreviewItemKind::Emote, EMOTE),
    ]
    .map(|(kind, id)| Held {
        kind,
        id: id.to_owned(),
        print: 0,
        hash: draft_hash(id),
        retired: None,
        failed: false,
        missing_tries: 0,
        missing_skips: 0,
        smart: false,
    })
    .into();
    registered.updates = 2;
    state.collections.push(registered);
    let mut session = session();
    session.0.builder_collections.push(ITEM.to_owned());
    let mut out = serde_json::Map::new();
    diagnostics(&state, &session, &mut out);
    let text = Value::Object(out.clone()).to_string();
    assert!(!text.contains(TOKEN), "{text}");
    assert!(!text.contains("/v1/storage/"), "{text}");
    assert_eq!(
        out["collections"],
        json!([[COLLECTION, "registered", 3], [ITEM, "waiting", 0]])
    );
    let left = out["grantSecondsLeft"][COLLECTION].as_f64().unwrap();
    assert!((59.0..=61.0).contains(&left), "{left}");
    assert_eq!(out["clockOffset"], 0);
    assert_eq!(out["draftUpdates"], 2);

    state.collections[0].state = CollectionState::Failed(PreviewFailureReason::WalletUnsupported);
    diagnostics(&state, &session, &mut out);
    assert_eq!(out["collections"][0][1], "failed:wallet-unsupported");
}

#[test]
fn a_thumbnail_is_a_small_image_data_url() {
    let png = |size: u32| {
        let mut bytes = Vec::new();
        image::DynamicImage::new_rgba8(size, size)
            .write_to(
                &mut std::io::Cursor::new(&mut bytes),
                image::ImageFormat::Png,
            )
            .unwrap();
        bytes
    };
    use base64::Engine;
    let url = thumbnail_data_url(&png(16)).unwrap();
    let small = base64::engine::general_purpose::STANDARD
        .decode(url.strip_prefix("data:image/png;base64,").unwrap())
        .unwrap();
    assert_eq!(small, png(16), "a small picture is sent as it is");
    let mut padded = png(16);
    padded.resize(MAX_PASS_THROUGH_BYTES + 1, 0);
    assert!(
        thumbnail_data_url(&padded).is_none_or(|url| url.len() < MAX_PASS_THROUGH_BYTES),
        "a padded one is not"
    );
    let large = thumbnail_data_url(&png(1024)).unwrap();
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(large.trim_start_matches("data:image/png;base64,"))
        .unwrap();
    let image = image::load_from_memory(&decoded).unwrap();
    assert_eq!((image.width(), image.height()), (256, 256));
    let mut wide = Vec::new();
    image::DynamicImage::new_luma8(MAX_THUMBNAIL_SIDE + 1, 1)
        .write_to(
            &mut std::io::Cursor::new(&mut wide),
            image::ImageFormat::Png,
        )
        .unwrap();
    assert_eq!(thumbnail_data_url(&wide), None);
    assert_eq!(thumbnail_data_url(b"not an image"), None);
    assert_eq!(thumbnail_data_url(&vec![0; MAX_THUMBNAIL_BYTES + 1]), None);
    assert_eq!(thumbnail_file(&item()).as_deref(), Some("thumbnail.png"));
    let mut missing = item();
    missing.contents.pop();
    assert_eq!(
        thumbnail_file(&missing),
        None,
        "a file the item does not hold"
    );
}

fn told(world: &World) -> usize {
    world
        .resource::<Events<CollectibleReplaced<Wearable>>>()
        .len()
}

/// Applies `entry`'s items in `world`; returns how many wearable changes were told so far.
fn apply(
    world: &mut World,
    system: &mut SystemState<Drafts>,
    entry: &mut Registered,
    reread: bool,
) -> usize {
    let mut drafts = system.get_mut(world);
    apply_items(entry, API, &mut drafts, |_| reread, &[]);
    told(world)
}

fn edited(model: &str) -> PreviewItem {
    let mut edited = item();
    edited.contents[0].1 = model.to_owned();
    edited
}

#[test]
fn an_edited_item_moves_to_a_new_hash_and_keeps_the_previous_one_for_one_edit() {
    let mut world = drafts_world();
    let mut system = SystemState::<Drafts>::new(&mut world);
    let mut entry = entry(granted(), CollectionState::Registered, None);
    let ipfs = world.resource::<IpfsResource>().clone();
    assert_eq!(apply(&mut world, &mut system, &mut entry, false), 1);
    let first = entry.registered[0].hash().to_owned();
    assert!(!first.ends_with(&format!("{:x}", fingerprint(&item()))));
    assert_eq!(
        apply(&mut world, &mut system, &mut entry, false),
        1,
        "an unchanged item is neither registered nor told"
    );
    assert_eq!(entry.registered[0].hash(), first);

    entry.items = vec![edited("bafkreimodel2")];
    assert_eq!(apply(&mut world, &mut system, &mut entry, false), 2);
    let second = entry.registered[0].hash().to_owned();
    assert_ne!(second, first);
    assert_eq!(entry.registered[0].retired.as_ref(), Some(&first));
    assert_eq!(ipfs.rebase(&granted(), &granted()), 2);

    entry.items = vec![edited("bafkreimodel3")];
    assert_eq!(apply(&mut world, &mut system, &mut entry, false), 3);
    assert_eq!(entry.registered[0].retired.as_ref(), Some(&second));
    assert_eq!(
        ipfs.rebase(&granted(), &granted()),
        2,
        "the first version is gone"
    );
    assert_eq!(entry.updates, 2);
    let current = entry.registered[0].hash().to_owned();
    assert_eq!(
        thumbnail_source(
            &PreviewCollections {
                collections: vec![entry],
                ..Default::default()
            },
            ITEM
        ),
        Some((current, "thumbnail.png".to_owned())),
        "the picture is read from the current version"
    );
}

#[test]
fn a_recovery_registers_under_a_new_hash_and_a_renewal_moves_every_version() {
    let mut world = drafts_world();
    let mut system = SystemState::<Drafts>::new(&mut world);
    let mut entry = entry(granted(), CollectionState::Registered, None);
    let ipfs = world.resource::<IpfsResource>().clone();
    apply(&mut world, &mut system, &mut entry, false);
    entry.items = vec![edited("bafkreimodel2")];
    apply(&mut world, &mut system, &mut entry, false);
    let before = entry.registered[0].hash().to_owned();
    assert_eq!(apply(&mut world, &mut system, &mut entry, true), 3);
    let hash = entry.registered[0].hash().to_owned();
    assert_ne!(hash, before, "the same content is read under new paths");
    assert_eq!(entry.registered[0].retired.as_ref(), Some(&before));
    assert_eq!(entry.updates, 1, "a recovery is no update");

    let renewed = granted().replace("AQBb", "AQBc");
    move_to(&mut entry, &ipfs, renewed.clone());
    assert_eq!(ipfs.rebase(&renewed, &renewed), 2, "live and retired");
    assert_eq!(
        entry.registered[0].hash(),
        hash,
        "a renewal changes no hash"
    );
}

#[test]
fn a_dropped_item_takes_both_versions_with_it() {
    let mut world = drafts_world();
    let mut system = SystemState::<Drafts>::new(&mut world);
    let mut entry = entry(granted(), CollectionState::Registered, None);
    let ipfs = world.resource::<IpfsResource>().clone();
    apply(&mut world, &mut system, &mut entry, false);
    entry.items = vec![edited("bafkreimodel2")];
    apply(&mut world, &mut system, &mut entry, false);
    entry.items.clear();
    let mut drafts = system.get_mut(&mut world);
    assert_eq!(
        apply_items(&mut entry, API, &mut drafts, |_| false, &[]),
        [builder_preview_urn(ITEM)]
    );
    assert_eq!(told(&world), 3);
    assert!(entry.registered.is_empty());
    assert_eq!(ipfs.rebase(&granted(), &granted()), 0);
    assert_eq!(entry.updates, 2);
}

#[test]
fn lost_access_takes_the_drafts_off_and_an_outage_keeps_them() {
    for (reason, kept) in [
        (PreviewFailureReason::Unavailable, true),
        (PreviewFailureReason::Clock, true),
        (PreviewFailureReason::NoAccess, false),
        (PreviewFailureReason::NotFound, false),
    ] {
        let mut world = drafts_world();
        let mut system = SystemState::<Drafts>::new(&mut world);
        let mut state = PreviewCollections::default();
        state
            .collections
            .push(entry(granted(), CollectionState::Registered, None));
        apply(&mut world, &mut system, &mut state.collections[0], false);
        let mut drafts = system.get_mut(&mut world);
        state.fail(0, reason, &mut drafts, &mut EventSenders::default());
        assert_eq!(
            !state.collections[0].registered.is_empty(),
            kept,
            "{reason:?}"
        );
        assert_eq!(told(&world), if kept { 1 } else { 2 }, "{reason:?}");
    }
}

#[test]
fn an_edit_back_to_the_version_before_reads_under_a_new_hash() {
    let mut world = drafts_world();
    let mut system = SystemState::<Drafts>::new(&mut world);
    let mut entry = entry(granted(), CollectionState::Registered, None);
    let ipfs = world.resource::<IpfsResource>().clone();
    apply(&mut world, &mut system, &mut entry, false);
    let first = entry.registered[0].hash().to_owned();
    entry.items = vec![edited("bafkreimodel2")];
    apply(&mut world, &mut system, &mut entry, false);
    let second = entry.registered[0].hash().to_owned();
    entry.items = vec![item()];
    apply(&mut world, &mut system, &mut entry, false);
    assert!(![first.as_str(), second.as_str()].contains(&entry.registered[0].hash()));
    assert_eq!(entry.registered[0].retired.as_ref(), Some(&second));
    assert_eq!(
        ipfs.rebase(&granted(), &granted()),
        2,
        "the current and the previous registration are held"
    );
}

#[test]
fn an_item_moved_to_another_previewed_collection_stays_registered() {
    let mut world = drafts_world();
    let mut system = SystemState::<Drafts>::new(&mut world);
    let mut from = entry(granted(), CollectionState::Registered, None);
    let ipfs = world.resource::<IpfsResource>().clone();
    apply(&mut world, &mut system, &mut from, false);
    let elsewhere = from.registered.clone();
    from.items.clear();
    let mut drafts = system.get_mut(&mut world);
    assert!(apply_items(&mut from, API, &mut drafts, |_| false, &elsewhere).is_empty());
    assert!(from.registered.is_empty());
    assert_eq!(from.updates, 1);
    assert_eq!(
        ipfs.rebase(&granted(), &granted()),
        1,
        "the other collection's copy is kept"
    );
}

/// the collection an item moved to registered it again: the one it left releases its own files
#[test]
fn an_item_moved_and_registered_again_elsewhere_releases_the_files_it_left() {
    let mut world = drafts_world();
    let mut system = SystemState::<Drafts>::new(&mut world);
    let mut from = entry(granted(), CollectionState::Registered, None);
    let mut to = entry(granted(), CollectionState::Registered, None);
    to.id = "22222222-2222-4222-8222-222222222222".to_owned();
    let ipfs = world.resource::<IpfsResource>().clone();
    apply(&mut world, &mut system, &mut from, false);
    apply(&mut world, &mut system, &mut to, false);
    assert_eq!(ipfs.rebase(&granted(), &granted()), 2);
    from.items.clear();
    let mut drafts = system.get_mut(&mut world);
    assert!(apply_items(&mut from, API, &mut drafts, |_| false, &to.registered).is_empty());
    assert_eq!(
        ipfs.rebase(&granted(), &granted()),
        1,
        "only the registration the urn reads is kept"
    );
}

#[test]
fn a_failed_listing_fails_the_collection_and_takes_its_drafts_out() {
    let mut app = app(entry(
        granted(),
        CollectionState::Registered,
        Some(grant(600)),
    ));
    let (stream, mut events) = RpcStreamSender::channel();
    app.world_mut()
        .resource_mut::<EventSenders>()
        .0
        .push(stream);
    let (sender, mut receiver) = RpcResultSender::channel();
    let mut listing = collection(Vec::new());
    listing.failed = Some(PreviewFailureReason::NoAccess);
    app.world_mut()
        .send_event(SystemApi::SetPreviewCollection(listing, sender));
    app.update();
    assert_eq!(
        receiver.poll_once().unwrap().unwrap(),
        Ok(PreviewCollectionResult::Failed {
            reason: PreviewFailureReason::NoAccess
        })
    );
    let state = state(&mut app);
    assert_eq!(
        state.collections[0].state,
        CollectionState::Failed(PreviewFailureReason::NoAccess)
    );
    assert!(state.collections[0].grant.is_none());
    assert_eq!(registered_items(&state), [0, 0]);
    let event = events.try_recv().unwrap();
    assert_eq!(event.dropped, [builder_preview_urn(ITEM)]);
}

#[test]
fn a_repeat_reads_again_only_the_items_it_names() {
    let mut world = drafts_world();
    let mut system = SystemState::<Drafts>::new(&mut world);
    let mut entry = entry(granted(), CollectionState::Registered, None);
    let mut other = item();
    other.id = "33333333-3333-4444-8555-666666666666".to_owned();
    entry.items = vec![item(), other];
    apply(&mut world, &mut system, &mut entry, false);
    let before = told(&world);
    let mut drafts = system.get_mut(&mut world);
    apply_items(&mut entry, API, &mut drafts, |i| i.id == ITEM, &[]);
    assert_eq!(told(&world), before + 1);
}

#[test]
fn a_repeat_registers_an_unchanged_draft_again_only_after_one_of_its_files_was_missing() {
    let mut app = app(entry(
        granted(),
        CollectionState::Registered,
        Some(grant(600)),
    ));
    let hash = |app: &mut App| state(app).collections[0].registered[0].hash().to_owned();
    let repeat = |app: &mut App| {
        let (sender, _) = RpcResultSender::channel();
        app.world_mut().send_event(SystemApi::SetPreviewCollection(
            collection(vec![item()]),
            sender,
        ));
        app.update();
    };
    app.update();
    app.world_mut().resource_mut::<Told>().0.clear();
    let first = hash(&mut app);
    repeat(&mut app);
    assert_eq!(
        hash(&mut app),
        first,
        "a running smart wearable keeps its scene"
    );
    assert!(
        app.world().resource::<Told>().0.is_empty(),
        "nothing restarts"
    );

    // a 404 under another base, or of a file the item doesn't name, is not its own
    mark_missing(
        &mut state(&mut app).collections,
        &format!("{API}/v1/storage/preview/other/contents/bafkreimodel"),
    );
    mark_missing(
        &mut state(&mut app).collections,
        &format!("{}bafkreiother", granted()),
    );
    repeat(&mut app);
    assert_eq!(hash(&mut app), first);

    mark_missing(
        &mut state(&mut app).collections,
        &format!("{}bafkreimodel", granted()),
    );
    repeat(&mut app);
    assert_ne!(hash(&mut app), first);
    assert_eq!(
        app.world().resource::<Told>().0,
        [builder_preview_urn(ITEM)]
    );
}

#[test]
fn a_file_that_stays_missing_registers_an_unchanged_draft_again_only_a_few_times() {
    let mut app = app(entry(
        granted(),
        CollectionState::Registered,
        Some(grant(600)),
    ));
    let hash = |app: &mut App| state(app).collections[0].registered[0].hash().to_owned();
    let repeat = |app: &mut App, item: PreviewItem| {
        let (sender, _) = RpcResultSender::channel();
        app.world_mut().send_event(SystemApi::SetPreviewCollection(
            collection(vec![item]),
            sender,
        ));
        app.update();
    };
    let missing = |app: &mut App| {
        mark_missing(
            &mut state(app).collections,
            &format!("{}bafkreimodel", granted()),
        )
    };
    app.update();
    for _ in 0..MISSING_TRIES {
        let before = hash(&mut app);
        missing(&mut app);
        repeat(&mut app, item());
        assert_ne!(hash(&mut app), before, "registered again");
    }
    let before = hash(&mut app);
    missing(&mut app);
    repeat(&mut app, item());
    assert_eq!(hash(&mut app), before, "the wearer is left alone");
    // a late upload is still found, on a later repeat
    repeat(&mut app, item());
    assert_ne!(hash(&mut app), before, "registered again two repeats later");
    let before = hash(&mut app);
    missing(&mut app);
    for _ in 0..3 {
        repeat(&mut app, item());
        assert_eq!(hash(&mut app), before, "then four repeats apart");
    }
    repeat(&mut app, item());
    assert_ne!(hash(&mut app), before);
    // an upload that ended is tried at once
    let before = hash(&mut app);
    missing(&mut app);
    let (sender, _) = RpcResultSender::channel();
    let mut uploaded = collection(vec![item()]);
    uploaded.uploaded = Some(true);
    app.world_mut()
        .send_event(SystemApi::SetPreviewCollection(uploaded, sender));
    app.update();
    assert_ne!(hash(&mut app), before, "an upload resets the tries");

    // an edit is a new version, with its own tries
    let mut edited = item();
    edited.metadata = edited.metadata.replace("Hat", "Edited");
    repeat(&mut app, edited.clone());
    let before = hash(&mut app);
    missing(&mut app);
    repeat(&mut app, edited);
    assert_ne!(hash(&mut app), before);
}

#[test]
fn a_failed_collection_does_not_keep_an_item_held_for_another() {
    let held = |id: &str| Held {
        kind: PreviewItemKind::Wearable,
        id: id.to_owned(),
        print: 0,
        hash: draft_hash(id),
        retired: None,
        failed: false,
        missing_tries: 0,
        missing_skips: 0,
        smart: false,
    };
    let mut failed = entry(
        String::new(),
        CollectionState::Failed(PreviewFailureReason::Unavailable),
        None,
    );
    failed.registered = vec![held(ITEM)];
    let mut live = entry(String::new(), CollectionState::Registered, None);
    live.registered = vec![held(EMOTE)];
    let current = entry(String::new(), CollectionState::Registered, None);
    let collections = [failed, live, current];
    let ids: Vec<_> = held_elsewhere(&collections, 2)
        .into_iter()
        .map(|h| h.id)
        .collect();
    assert_eq!(ids, vec![EMOTE.to_owned()]);
}
