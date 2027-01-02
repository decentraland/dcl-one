//! An entity's rows go once nothing uses it: the content context's and the variant layer's
//! (`IpfsIo::release_idle_entities`).

use super::*;
use crate::{EntityHoldCounts, EntityRows, IpfsModifier, ENTITY_RELEASE_GRACE};
use web_time::Instant;

/// The longest a step that waits on the local server may take.
const LIMIT: Duration = Duration::from_secs(20);

/// Blocking calls (`entity_rows`, `add_collection`) run outside the runtime, as a system calls
/// them; the reads run on it.
fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
        .unwrap()
}

/// An io whose variants come from `base`, with a connected realm (a read waits for one).
async fn io_with_variants(label: &str, base: &str) -> (Arc<IpfsIo>, PathBuf) {
    let (io, dir) = io_with_cache(label);
    io.realm_config_sender.send_replace(Some(RealmConfig {
        about_url: String::new(),
        address: String::new(),
        about: ServerAbout::default(),
        connected: true,
        secret: None,
        spawn_parcel: None,
    }));
    io.set_bevy_variants_base(Some(base), "test");
    let _ = io.bevy_variants.config.bc.set(true);
    (io, dir)
}

fn texture_path(entity: &str) -> PathBuf {
    PathBuf::from(&IpfsPath::new(IpfsType::new_content_file(
        entity.to_owned(),
        "tex.png".to_owned(),
    )))
}

/// Registers `entity` as an owner does: held first, then its collection with its own content
/// server, then its kind and manifest. The manifest offers `variant_cid` for its `tex.png`.
async fn register(
    io: &Arc<IpfsIo>,
    base: &str,
    entity: &str,
    kind: VariantEntityKind,
    variant_cid: &str,
) {
    io.hold_entity(entity);
    io.add_collection_async(
        entity.to_owned(),
        ContentMap::new_single("tex.png".to_owned(), ORIGINAL_CID.to_owned()),
        Some(IpfsModifier {
            base_url: Some(format!("{base}/contents/")),
        }),
        Some("{}".to_owned()),
    )
    .await;
    // the content server is loopback here, which `request_bevy_variants` asks no manifest for:
    // the manifest is put in place as loaded, and the request then only records the kind
    let manifest = format!(
        r#"{{"v": 3, "lanes": {{"texture": "t2"}}, "files": {{"{ORIGINAL_CID}": ["{}"]}}}}"#,
        served_path(variant_cid)
    );
    let (sender, state) = watch::channel(ManifestState::Loaded(Arc::new(
        parse_manifest(manifest.as_bytes()).unwrap(),
    )));
    drop(sender);
    io.bevy_variants.manifests.lock_ignore_poison().insert(
        entity.to_owned(),
        RequestedManifest {
            state,
            requested_at: Instant::now(),
        },
    );
    io.request_bevy_variants(entity, kind);
}

/// Every table's rows when `count` registered entities have each read their texture from its
/// variant.
fn rows_of(count: usize, holds: EntityHoldCounts) -> EntityRows {
    EntityRows {
        entities: count,
        modifiers: count,
        manifests: count,
        entity_kinds: count,
        counted_loads: count,
        served: count,
        holds,
    }
}

fn in_use(in_use: usize) -> EntityHoldCounts {
    EntityHoldCounts {
        in_use,
        ..Default::default()
    }
}

const ENTITIES: [(&str, VariantEntityKind); 6] = [
    ("bafyscene0", VariantEntityKind::Scene),
    ("bafyscene1", VariantEntityKind::Scene),
    ("bafywearable0", VariantEntityKind::Wearable),
    ("bafywearable1", VariantEntityKind::Wearable),
    ("bafyemote0", VariantEntityKind::Emote),
    ("bafyemote1", VariantEntityKind::Emote),
];

/// Scenes, wearables and emotes that were registered, read and then released leave no row in
/// any table, a grace after their owners went.
#[test]
fn released_entities_leave_no_rows() {
    let runtime = runtime();
    let (ktx2, cid) = bc7_variant();
    let (io, dir, base) = runtime.block_on(async {
        let (base, _log) = serve(vec![(format!("/{}", served_path(&cid)), ktx2.clone())]).await;
        let (io, dir) = io_with_variants("release-all", &base).await;
        (io, dir, base)
    });
    assert_eq!(io.entity_rows(), EntityRows::default());

    runtime.block_on(async {
        for (entity, kind) in ENTITIES {
            register(&io, &base, entity, kind, &cid).await;
            assert_eq!(read_all(&io, &texture_path(entity)).await, ktx2);
        }
    });
    assert_eq!(
        io.entity_rows(),
        rows_of(ENTITIES.len(), in_use(ENTITIES.len()))
    );
    let counted = io.bevy_variants.load_counts();
    assert_eq!(counted.map(|(_, counts)| counts), [counts(2, 2); 3]);

    let released_at = Instant::now();
    for (entity, _) in ENTITIES {
        io.release_entity(entity);
    }
    // within the grace nothing goes
    assert_eq!(io.release_idle_entities(released_at), 0);
    assert_eq!(io.entity_rows().entities, ENTITIES.len());

    let after_grace = Instant::now() + ENTITY_RELEASE_GRACE;
    assert_eq!(io.release_idle_entities(after_grace), ENTITIES.len());
    assert_eq!(
        io.entity_rows(),
        EntityRows {
            holds: EntityHoldCounts {
                released: ENTITIES.len() as u64,
                ..Default::default()
            },
            ..Default::default()
        }
    );
    // the session's counts keep what the released entities read
    assert_eq!(io.bevy_variants.load_counts(), counted);
    assert_eq!(io.release_idle_entities(after_grace), 0);
    std::fs::remove_dir_all(dir).unwrap();
}

/// A hash two owners hold (a live scene and its stand-in, a wearable two tables resolve) keeps
/// its rows until the second one goes.
#[test]
fn an_entity_with_an_owner_left_keeps_its_rows() {
    let runtime = runtime();
    let (ktx2, cid) = bc7_variant();
    let (io, dir) = runtime.block_on(async {
        let (base, _log) = serve(vec![(format!("/{}", served_path(&cid)), ktx2.clone())]).await;
        let (io, dir) = io_with_variants("release-two-owners", &base).await;
        register(&io, &base, "bafyscene", VariantEntityKind::Scene, &cid).await;
        // the second owner finds the entity registered and only holds it
        io.hold_entity("bafyscene");
        assert_eq!(read_all(&io, &texture_path("bafyscene")).await, ktx2);
        (io, dir)
    });

    io.release_entity("bafyscene");
    let after_grace = Instant::now() + ENTITY_RELEASE_GRACE;
    assert_eq!(io.release_idle_entities(after_grace), 0);
    assert_eq!(io.entity_rows(), rows_of(1, in_use(1)));
    assert!(io.content_url("tex.png", "bafyscene").is_some());

    io.release_entity("bafyscene");
    let after_grace = Instant::now() + ENTITY_RELEASE_GRACE;
    assert_eq!(io.release_idle_entities(after_grace), 1);
    assert_eq!(io.entity_rows().entities, 0);
    assert_eq!(io.content_url("tex.png", "bafyscene"), None);
    std::fs::remove_dir_all(dir).unwrap();
}

/// An owner that comes back after the release registers the entity again, and its files then
/// resolve and read as before.
#[test]
fn an_entity_registered_again_after_its_release_reads_its_files() {
    let runtime = runtime();
    let (ktx2, cid) = bc7_variant();
    let variant_route = format!("/{}", served_path(&cid));
    let (io, dir, base, log) = runtime.block_on(async {
        let (base, log) = serve(vec![(variant_route.clone(), ktx2.clone())]).await;
        let (io, dir) = io_with_variants("release-reload", &base).await;
        register(&io, &base, "bafyscene", VariantEntityKind::Scene, &cid).await;
        assert_eq!(read_all(&io, &texture_path("bafyscene")).await, ktx2);
        (io, dir, base, log)
    });
    let url = io.content_url("tex.png", "bafyscene");
    assert_eq!(url, Some(format!("{base}/contents/{ORIGINAL_CID}")));

    io.release_entity("bafyscene");
    assert_eq!(
        io.release_idle_entities(Instant::now() + ENTITY_RELEASE_GRACE),
        1
    );
    assert_eq!(io.content_url("tex.png", "bafyscene"), None);
    assert!(!io.served_bevy_variant(&texture_path("bafyscene")));
    // a read with no owner back fails: nothing resolves the file
    runtime.block_on(async {
        assert!(io.read(&texture_path("bafyscene")).await.is_err());
    });

    runtime.block_on(async {
        register(&io, &base, "bafyscene", VariantEntityKind::Scene, &cid).await;
        assert_eq!(read_all(&io, &texture_path("bafyscene")).await, ktx2);
    });
    assert_eq!(io.content_url("tex.png", "bafyscene"), url);
    assert!(io.served_bevy_variant(&texture_path("bafyscene")));
    assert_eq!(io.entity_rows(), {
        let mut rows = rows_of(1, in_use(1));
        rows.holds.released = 1;
        rows
    });
    // the variant's bytes were kept in the cache: the second registration reads them there
    assert_eq!(requests_for(&log, &variant_route), 1);
    // the file counts again for the entity's second registration
    assert_eq!(io.bevy_variants.load_counts()[0].1, counts(2, 2));
    std::fs::remove_dir_all(dir).unwrap();
}

/// A read that began while the entity was held keeps its rows until it ends, whenever the owner
/// goes: the file still resolves when the read reaches that step.
#[test]
fn a_read_under_way_keeps_its_entity() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let runtime = runtime();
    let (io, dir, listener) = runtime.block_on(async {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        // no variants: the read downloads the original
        let (io, dir) = io_with_cache("release-read");
        io.realm_config_sender.send_replace(Some(RealmConfig {
            about_url: String::new(),
            address: String::new(),
            about: ServerAbout::default(),
            connected: true,
            secret: None,
            spawn_parcel: None,
        }));
        io.hold_entity("bafyscene");
        io.add_collection_async(
            "bafyscene".to_owned(),
            ContentMap::new_single("tex.png".to_owned(), ORIGINAL_CID.to_owned()),
            Some(IpfsModifier {
                base_url: Some(format!("{base}/contents/")),
            }),
            None,
        )
        .await;
        (io, dir, listener)
    });

    let reader = io.clone();
    let read = runtime.spawn(async move { read_all(&reader, &texture_path("bafyscene")).await });
    // the read is at the content server, which has not answered
    let mut socket = runtime.block_on(async {
        let (mut socket, _) = tokio::time::timeout(LIMIT, listener.accept())
            .await
            .expect("the read asks the content server")
            .unwrap();
        let mut request = [0; 1024];
        let _ = socket.read(&mut request).await.unwrap();
        socket
    });

    io.release_entity("bafyscene");
    let after_grace = Instant::now() + ENTITY_RELEASE_GRACE;
    assert_eq!(io.release_idle_entities(after_grace), 0);
    assert_eq!(
        io.entity_rows().holds,
        EntityHoldCounts {
            in_use: 1,
            ..Default::default()
        }
    );
    assert!(io.content_url("tex.png", "bafyscene").is_some());

    let bytes = runtime.block_on(async {
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\nConnection: close\r\n\r\npng")
            .await
            .unwrap();
        tokio::time::timeout(LIMIT, read)
            .await
            .expect("the read ends once the server answers")
            .unwrap()
    });
    assert_eq!(bytes, b"png");
    // idle from the end of the read
    assert_eq!(io.release_idle_entities(after_grace), 0);
    assert_eq!(
        io.release_idle_entities(Instant::now() + ENTITY_RELEASE_GRACE),
        1
    );
    assert_eq!(io.entity_rows().entities, 0);
    std::fs::remove_dir_all(dir).unwrap();
}

/// A collection registered while nobody held its entity is its host's for the session (an
/// unpublished item a page supplies): it stays whoever holds and releases the entity later.
#[test]
fn an_entity_registered_with_no_owner_keeps_its_rows() {
    let (io, dir) = io_with_cache("release-unheld");
    io.add_collection(
        "bafyinline".to_owned(),
        ContentMap::new_single("tex.png".to_owned(), ORIGINAL_CID.to_owned()),
        Some(IpfsModifier {
            base_url: Some("https://content.example/contents/".to_owned()),
        }),
        None,
    );
    // a smart wearable entry that loads its scene from the item, then goes
    io.hold_entity("bafyinline");
    io.release_entity("bafyinline");
    assert_eq!(
        io.release_idle_entities(Instant::now() + ENTITY_RELEASE_GRACE * 2),
        0
    );
    let rows = io.entity_rows();
    assert_eq!((rows.entities, rows.modifiers), (1, 1));
    assert_eq!(rows.holds, EntityHoldCounts::default());
    assert!(io.content_url("tex.png", "bafyinline").is_some());
    std::fs::remove_dir_all(dir).unwrap();
}
