use super::*;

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
        wearables: 0,
        emotes: 0,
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
        signed_at: 0.0,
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
        "a grant signed after an expiry and refused as expired at once: signing again would not help"
    );
    assert_eq!(
        after_probe(Probe::Invalid, false),
        ProbeAction::Fail(PreviewFailureReason::Clock),
        "an invalid grant is never signed again"
    );
    assert_eq!(after_probe(Probe::Other, false), ProbeAction::Nothing);
}

fn ipfs() -> IpfsResource {
    use bevy::asset::io::memory::{Dir, MemoryAssetReader};
    IpfsResource {
        inner: std::sync::Arc::new(ipfs::IpfsIo::new(
            false,
            Box::new(MemoryAssetReader {
                root: Dir::default(),
            }),
            None,
            Default::default(),
            1,
            tokio::sync::mpsc::unbounded_channel().0,
        )),
    }
}

#[test]
fn registration_puts_the_files_under_the_prefix_and_renewal_moves_them() {
    let ipfs = ipfs();
    let (mut wearables, mut emotes) = (Collectibles::default(), Collectibles::default());
    let mut emote = item();
    emote.kind = PreviewItemKind::Emote;
    emote.id = "22222222-3333-4444-8555-666666666666".to_owned();
    let mut registered = entry(granted(), CollectionState::Registered, None);
    registered.items = vec![item(), emote];
    apply_items(&mut registered, API, &ipfs, &mut wearables, &mut emotes);
    assert_eq!([registered.wearables, registered.emotes], [1, 1]);
    assert_eq!(
        ipfs.display_url(&format!("{}bafkreimodel", granted())),
        format!("{API}/v1/storage/…/bafkreimodel"),
        "the prefix is private"
    );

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
fn an_account_change_drops_every_grant() {
    let ipfs = ipfs();
    let (mut wearables, mut emotes) = (Collectibles::default(), Collectibles::default());
    let grant = GrantTimes {
        expires: 1,
        signed_at: 0.0,
        after_expiry: false,
    };
    let mut state = PreviewCollections {
        account: Some(Address::repeat_byte(1)),
        ..Default::default()
    };
    state
        .collections
        .push(entry(granted(), CollectionState::Registered, Some(grant)));
    apply_items(
        &mut state.collections[0],
        API,
        &ipfs,
        &mut wearables,
        &mut emotes,
    );
    state.follow_account(Some(Address::repeat_byte(1)), &ipfs);
    assert_eq!(
        state.collections[0].generation, 0,
        "the same account keeps it"
    );

    state.follow_account(Some(Address::repeat_byte(2)), &ipfs);
    let dropped = &state.collections[0];
    assert_eq!(dropped.state, CollectionState::Stale);
    assert_eq!(dropped.grant, None);
    assert_eq!(
        dropped.generation, 1,
        "a task of the old account is dropped"
    );
    assert!(!dropped.base_url.contains(TOKEN));
    assert_eq!(
        ipfs.rebase(&granted(), "x"),
        0,
        "no read uses the old token"
    );
    assert_eq!(registered_items(&state), [0, 0]);
}

#[test]
fn a_repeat_while_the_grant_holds_signs_nothing() {
    let mut app = App::new();
    app.add_event::<SystemApi>()
        .insert_resource(session())
        .insert_resource(ipfs())
        .init_resource::<Wallet>()
        .init_resource::<Collectibles<Wearable>>()
        .init_resource::<Collectibles<Emote>>()
        .init_resource::<PreviewCollections>()
        .add_systems(Update, set_preview_collection);
    let grant = GrantTimes {
        expires: i64::MAX / 2,
        signed_at: 0.0,
        after_expiry: false,
    };
    app.world_mut()
        .resource_mut::<PreviewCollections>()
        .collections
        .push(entry(granted(), CollectionState::Registered, Some(grant)));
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
    assert_eq!(state.collections[0].wearables, 2);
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
            signed_at: 0.0,
            after_expiry: false,
        }),
    );
    registered.wearables = 2;
    registered.emotes = 1;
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
