use super::*;
use crate::self_preview::test_ipfs as ipfs;

const API: &str = "https://builder-api.example.test";
const COLLECTION: &str = "0f5e3c8a-1b2c-4d5e-8f90-a1b2c3d4e5f6";
const ITEM: &str = "11111111-2222-4333-8444-555555555555";
// a token of the real shape (the builder's compact-lowercase vector)
const TOKEN: &str = "AQBbfjwan0JNjrahDC0-T1pra0nSAAJYGefjdufCE7fn5-Rsxwpd0Iba_yr38uMDyG3Kx9ceM4cnvqrMeRPSuvUqdXrfk3pbHeieMBxXDj0WtlIS2MAlwf3yhZesPdYnKJQ3Qa-HPCdtKrpmHN9odmYfqLsxz1m1Al0I3wkK6mNf-Xxup-68u9LCLD-eFApIAprsqVPC-fCHhIbRNYJfN_z6mS0ZrrmMa59OZcAcGDIwMjctMDItMTRUMDg6MDA6MDAuMDAwWg";

fn session() -> SelfPreview {
    SelfPreview {
        active: true,
        builder_collections: vec![COLLECTION.to_owned()],
        ..Default::default()
    }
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

fn collection(items: Vec<PreviewItem>) -> PreviewCollection {
    PreviewCollection {
        collection_id: COLLECTION.to_owned(),
        items,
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
        registered: Vec::new(),
        state,
        generation: 0,
        busy: false,
    }
}

fn check(collection: &PreviewCollection) -> Result<(), String> {
    validate(collection, &session())
}

#[test]
fn a_collection_outside_the_launch_list_or_session_is_refused() {
    assert!(check(&collection(vec![item()])).is_ok());
    let mut other = collection(vec![]);
    other.collection_id = ITEM.to_owned();
    assert!(check(&other).is_err());
    assert!(validate(&collection(vec![]), &SelfPreview::default()).is_err());
    let inactive = SelfPreview {
        active: false,
        ..session()
    };
    assert!(validate(&collection(vec![]), &inactive).is_err());
}

#[test]
fn items_out_of_bounds_are_refused() {
    let refused = |change: &dyn Fn(&mut PreviewItem)| {
        let mut bad = item();
        change(&mut bad);
        check(&collection(vec![bad])).is_err()
    };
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
    let many = (0..=MAX_ITEMS).map(|_| item()).collect();
    assert!(check(&collection(many)).is_err());
}

#[test]
fn a_full_collection_of_ordinary_items_is_accepted() {
    let ordinary = |_| PreviewItem {
        metadata: format!("{{\"name\":\"{}\"}}", "x".repeat(2 * 1024)),
        ..item()
    };
    let items = (0..MAX_ITEMS).map(ordinary).collect();
    assert_eq!(check(&collection(items)), Ok(()));
}

#[test]
fn the_document_names_the_draft_urn() {
    let urn = item_urn(ITEM);
    let doc: Value =
        serde_json::from_slice(&entity_document(&item(), &item_hash(ITEM), &urn).unwrap()).unwrap();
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
    for api in UPSTREAM_BUILDERS {
        assert!(signs_for(api), "{api}");
    }
    assert!(signs_for("http://127.0.0.1:5222/builder-api"));
    assert!(signs_for("http://localhost:8000"));
    for api in [
        API,
        "https://builder-api.decentraland.org.example.test",
        "https://node.example.test/builder-api",
        "not a url",
    ] {
        assert!(!signs_for(api), "{api}");
    }
}

#[test]
fn the_pre_check_status_decides_the_outcome() {
    let upstream = UPSTREAM_BUILDERS[0];
    assert_eq!(precheck_outcome(200, API), Ok(false));
    assert_eq!(
        precheck_outcome(401, API),
        Err(PreviewFailureReason::NoAccess)
    );
    assert_eq!(
        precheck_outcome(403, API),
        Err(PreviewFailureReason::NoAccess)
    );
    assert_eq!(
        precheck_outcome(404, API),
        Err(PreviewFailureReason::NotFound)
    );
    assert_eq!(
        precheck_outcome(405, API),
        Err(PreviewFailureReason::Unavailable)
    );
    assert_eq!(
        precheck_outcome(503, API),
        Err(PreviewFailureReason::Unavailable)
    );
    assert_eq!(
        precheck_outcome(404, upstream),
        Ok(true),
        "files read unsigned"
    );
    assert_eq!(precheck_outcome(405, upstream), Ok(true));
    assert_eq!(
        precheck_outcome(403, upstream),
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
    assert_eq!(
        after_probe(Probe::Invalid, false),
        ProbeAction::Fail(PreviewFailureReason::Clock),
        "an invalid grant is never signed again"
    );
    assert_eq!(after_probe(Probe::Other, false), ProbeAction::Nothing);
}

const EMOTE: &str = "22222222-3333-4444-8555-666666666666";

fn emote() -> PreviewItem {
    PreviewItem {
        kind: PreviewItemKind::Emote,
        id: EMOTE.to_owned(),
        ..item()
    }
}

#[test]
fn registration_puts_the_files_under_the_prefix_and_renewal_moves_them() {
    let ipfs = ipfs();
    let mut drafts = Drafts {
        ipfs: &ipfs,
        wearables: &mut Collectibles::default(),
        emotes: &mut Collectibles::default(),
    };
    let mut registered = entry(granted(), CollectionState::Registered, None);
    registered.items = vec![item(), emote()];
    apply_items(&mut registered, API, &mut drafts);
    assert_eq!(registered.count(PreviewItemKind::Wearable), 1);
    assert_eq!(registered.count(PreviewItemKind::Emote), 1);
    assert!(ipfs.is_private_url(&format!("{}bafkreimodel", granted())));

    let renewed = granted().replace("AQBb", "AQBc");
    move_to(&mut registered, &ipfs, renewed.clone());
    assert_eq!(registered.base_url, renewed);
    assert_eq!(
        ipfs.rebase(&granted(), "x"),
        0,
        "nothing is left on the old grant"
    );
    assert_eq!(ipfs.rebase(&renewed, &granted()), 2);
}

#[test]
fn a_draft_missing_from_a_new_list_is_unregistered() {
    let ipfs = ipfs();
    let mut drafts = Drafts {
        ipfs: &ipfs,
        wearables: &mut Collectibles::default(),
        emotes: &mut Collectibles::default(),
    };
    let mut registered = entry(granted(), CollectionState::Registered, None);
    registered.items = vec![item(), emote()];
    apply_items(&mut registered, API, &mut drafts);
    registered.items = vec![item()];
    apply_items(&mut registered, API, &mut drafts);
    assert_eq!(
        registered.registered,
        [(PreviewItemKind::Wearable, ITEM.to_owned())]
    );
    assert_eq!(ipfs.rebase(&granted(), &granted()), 1, "its files are gone");

    // the same item as its other kind, and metadata that no longer reads
    registered.items = vec![PreviewItem {
        kind: PreviewItemKind::Emote,
        ..item()
    }];
    apply_items(&mut registered, API, &mut drafts);
    assert_eq!(
        registered.registered,
        [(PreviewItemKind::Emote, ITEM.to_owned())]
    );
    assert_eq!(ipfs.rebase(&granted(), &granted()), 1);
    registered.items[0].metadata = "[]".to_owned();
    apply_items(&mut registered, API, &mut drafts);
    assert!(registered.registered.is_empty());
    assert_eq!(ipfs.rebase(&granted(), &granted()), 0);
}

#[test]
fn an_account_change_drops_every_grant_and_draft() {
    let ipfs = ipfs();
    let mut drafts = Drafts {
        ipfs: &ipfs,
        wearables: &mut Collectibles::default(),
        emotes: &mut Collectibles::default(),
    };
    let mut state = PreviewCollections {
        account: Some(Address::repeat_byte(1)),
        ..Default::default()
    };
    state.collections.push(entry(
        granted(),
        CollectionState::Registered,
        Some(grant(0)),
    ));
    apply_items(&mut state.collections[0], API, &mut drafts);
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
    assert_eq!(ipfs.rebase(&granted(), "x"), 0);
    assert_eq!(ipfs.rebase(&dead, "x"), 0, "no draft is registered");
}

/// A grant that expires `left` seconds from now and is not due for renewal.
fn grant(left: i64) -> GrantTimes {
    GrantTimes {
        expires: local_seconds() as i64 + left,
        renew_from: f64::MAX,
        after_expiry: false,
    }
}

fn app(collection: Registered) -> App {
    IoTaskPool::get_or_init(Default::default);
    let mut app = App::new();
    app.add_event::<SystemApi>()
        .insert_resource(session())
        .insert_resource(ipfs())
        .init_resource::<Wallet>()
        .init_resource::<Collectibles<Wearable>>()
        .init_resource::<Collectibles<Emote>>()
        .init_resource::<EventSenders>()
        .init_resource::<PreviewCollections>()
        .add_systems(Update, (set_preview_collection, drive_grants).chain());
    app.world_mut()
        .run_system_cached_with(
            |collection: In<Registered>,
             ipfs: Res<IpfsResource>,
             mut wearables: ResMut<Collectibles<Wearable>>,
             mut emotes: ResMut<Collectibles<Emote>>,
             mut state: ResMut<PreviewCollections>| {
                let mut drafts = Drafts {
                    ipfs: &ipfs,
                    wearables: &mut wearables,
                    emotes: &mut emotes,
                };
                let mut collection = collection.0;
                apply_items(&mut collection, API, &mut drafts);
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
        collection(vec![item(), second]),
        sender,
    ));
    app.update();
    assert_eq!(
        receiver.poll_once().unwrap().unwrap(),
        Ok(PreviewCollectionResult::Registered)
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
    registered.registered = vec![
        (PreviewItemKind::Wearable, ITEM.to_owned()),
        (PreviewItemKind::Wearable, COLLECTION.to_owned()),
        (PreviewItemKind::Emote, EMOTE.to_owned()),
    ];
    state.collections.push(registered);
    let mut session = session();
    session.builder_collections.push(ITEM.to_owned());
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

    state.collections[0].state = CollectionState::Failed(PreviewFailureReason::WalletUnsupported);
    diagnostics(&state, &session, &mut out);
    assert_eq!(out["collections"][0][1], "failed:wallet-unsupported");
}

#[test]
fn a_thumbnail_is_a_small_png_data_url() {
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
    let url = thumbnail_data_url(&png(16)).unwrap();
    assert!(url.starts_with("data:image/png;base64,"), "{url}");
    let large = thumbnail_data_url(&png(1024)).unwrap();
    use base64::Engine;
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(large.trim_start_matches("data:image/png;base64,"))
        .unwrap();
    let image = image::load_from_memory(&decoded).unwrap();
    assert_eq!((image.width(), image.height()), (256, 256));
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
