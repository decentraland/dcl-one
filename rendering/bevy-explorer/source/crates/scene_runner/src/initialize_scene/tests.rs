use bevy::ecs::system::RunSystemOnce;
use common::{runtime_analytics::LoadingEvent, structs::ServerConfiguration};
use comms::SetCurrentScene;

use super::*;

#[test]
fn listed_scenes_stop_at_the_last_needed_pointer() {
    let placed = |hash: &str| PointerResult::Exists {
        hash: hash.to_owned(),
        urn: None,
    };
    let pointers = [
        PointerResult::Nothing,
        placed("b"),
        placed("a"),
        placed("c"),
    ];
    let mut remaining = pointers.iter();
    let urns = ["a", "b", "a"].map(|id| format!("urn:decentraland:entity:{id}"));
    let (paths, lookup) = missing_scene_urns(&urns, &mut remaining);
    assert!(paths.is_empty());
    assert!(lookup.is_empty());
    assert_eq!(remaining.as_slice(), &pointers[3..]);
}

#[test]
fn a_missing_scene_leaves_later_matches_and_request_order_intact() {
    let urns = [
        "bad",
        "urn:decentraland:entity:a",
        "urn:decentraland:entity:b",
        "urn:decentraland:entity:c",
        "urn:decentraland:entity:a?=&baseUrl=https://example.org/",
    ]
    .map(str::to_owned);
    let placed = PointerResult::Exists {
        hash: "b".to_owned(),
        urn: None,
    };
    let (paths, lookup) = missing_scene_urns(&urns, std::iter::once(&placed));
    assert_eq!(
        paths
            .iter()
            .map(|path| path.context_free_hash().unwrap().unwrap())
            .collect::<Vec<_>>(),
        ["a", "c", "a"]
    );
    assert_eq!(lookup.len(), 2);
    assert_eq!(lookup["a"], urns[4]);
    assert_eq!(lookup["c"], urns[3]);
}

/// The load distances of an app without stand-ins, with the ring radius the app's own wiring
/// gives them (`SceneLoadDistance::set_ring`): the live keep ring, or none for a negative load.
fn load_distance(load: f32, unload: f32) -> SceneLoadDistance {
    let mut distance = SceneLoadDistance {
        load,
        unload,
        load_imposter: 0.0,
        ring: 0.0,
        stand_ins: false,
    };
    distance.set_ring(&AppConfig::default());
    distance
}

fn lifecycle_world() -> World {
    let mut world = World::new();
    setup_lifecycle(&mut world);
    world
}

fn setup_lifecycle(world: &mut World) {
    world.init_resource::<PortableScenes>();
    world.init_resource::<LiveScenes>();
    world.init_resource::<RequiredScenes>();
    world.init_resource::<SceneLoadRetry>();
    world.init_resource::<Events<LoadSceneEvent>>();
    world.init_resource::<Events<RuntimeAnalytics>>();
    world.init_resource::<CurrentImposterScene>();
    world.init_resource::<PreviewMode>();
    world.init_resource::<CurrentSceneLoading>();
    world.init_resource::<CurrentRealm>();
    world.init_resource::<SceneList>();
    world.init_resource::<comms::SceneAdmission>();
    world.init_resource::<wallet::Wallet>();
    world.init_resource::<Time>();
    world.init_resource::<AppConfig>();
    world.insert_resource(load_distance(20.0, 10.0));

    let mut pointers = ScenePointers::default();
    for (parcel, hash) in [(IVec2::ZERO, "current"), (IVec2::X, "neighbour")] {
        pointers.insert(
            parcel,
            PointerResult::Exists {
                hash: hash.to_owned(),
                urn: None,
            },
        );
    }
    world.insert_resource(pointers);

    // stand in the middle of parcel (0,0)
    world.spawn((
        PrimaryUser::default(),
        GlobalTransform::from_translation(Vec3::new(8.0, 0.0, -8.0)),
    ));
}

fn spawned_hashes(world: &World) -> Vec<String> {
    // `Events::update` never runs here, so this holds every event written so far
    world
        .resource::<Events<LoadSceneEvent>>()
        .iter_current_update_events()
        .map(|ev| match &ev.location {
            SceneIpfsLocation::Hash(hash) => hash.clone(),
            SceneIpfsLocation::Urn(urn) => urn.clone(),
            SceneIpfsLocation::ContentFile { hash, file } => format!("{hash}/{file}"),
        })
        .collect()
}

fn spawn_current_scene(world: &mut World, state: SceneLoading) -> Entity {
    let current = world.spawn((SceneHash("current".to_owned()), state)).id();
    world
        .resource_mut::<LiveScenes>()
        .scenes
        .insert("current".to_owned(), current);
    current
}

#[test]
fn scene_unload_shrinks_only_large_empty_tables_and_archetypes() {
    #[derive(Component)]
    struct Item;

    // Reuse the world so each new scene can regrow the same table and archetype.
    let mut world = lifecycle_world();
    let current = spawn_current_scene(&mut world, SceneLoading::SceneSpawned);
    for (count, keep_one) in [(256, false), (257, false), (512, false), (512, true)] {
        let root = world
            .spawn((SceneHash("departed".to_owned()), SceneLoading::SceneSpawned))
            .id();
        world
            .resource_mut::<LiveScenes>()
            .scenes
            .insert("departed".to_owned(), root);
        let first = world.spawn((Item, ChildOf(root))).id();
        for _ in 1..count {
            world.spawn((Item, ChildOf(root)));
        }
        let survivor = keep_one.then(|| world.spawn((Item, ChildOf(current))).id());
        let archetype = world.entity(first).archetype().id();
        let table = world.archetypes()[archetype].table_id();
        let capacities = |world: &World| {
            (
                world.storages().tables[table].capacity(),
                world.archetypes()[archetype].capacity(),
            )
        };
        let before = capacities(&world);
        if count == 256 {
            assert!(before.0 < 512 && before.1 < 512);
        }

        world.run_system_once(process_scene_lifecycle).unwrap();

        assert!(world.get_entity(first).is_err());
        if let Some(entity) = survivor {
            assert_eq!(world.get::<ChildOf>(entity).unwrap().parent(), current);
        }
        let after = capacities(&world);
        for (old, new) in [(before.0, after.0), (before.1, after.1)] {
            if old >= 512 && !keep_one {
                assert_eq!(new, 0);
            } else {
                assert_eq!(new, old);
            }
        }
    }
}

#[test]
fn failed_current_scene_does_not_defer_other_scenes() {
    let mut world = lifecycle_world();
    let current = spawn_current_scene(&mut world, SceneLoading::Failed);

    world.run_system_once(process_scene_lifecycle).unwrap();

    assert!(
        !world.resource::<CurrentSceneLoading>().0,
        "a failed current scene must not count as loading"
    );
    // the failed entity is kept and tracked, so it isn't respawned
    assert!(world.get_entity(current).is_ok());
    assert_eq!(
        world.resource::<LiveScenes>().scenes.get("current"),
        Some(&current)
    );
    // and the neighbouring scene is no longer deferred behind it
    assert_eq!(spawned_hashes(&world), vec!["neighbour".to_owned()]);
}

// A landing in the scene waits on this (`handle_out_of_world`, restricted_actions).
#[test]
fn a_listed_scene_without_state_is_spawned_again() {
    for entity_gone in [false, true] {
        let mut world = lifecycle_world();
        let stale = spawn_current_scene(&mut world, SceneLoading::SceneSpawned);
        world.entity_mut(stale).remove::<SceneLoading>();
        if entity_gone {
            world.despawn(stale);
        }

        world.run_system_once(process_scene_lifecycle).unwrap();

        let current = world.resource::<LiveScenes>().scenes["current"];
        assert_ne!(current, stale, "entity gone: {entity_gone}");
        assert!(world.entity(current).contains::<SceneLoading>());
        assert_eq!(spawned_hashes(&world), vec!["current".to_owned()]);
    }
}

fn spawn_live_neighbour(world: &mut World) -> Entity {
    // the neighbour (parcel 1,0: x from 16 to 32) is live
    let neighbour = world
        .spawn((
            SceneHash("neighbour".to_owned()),
            SceneLoading::SceneSpawned,
        ))
        .id();
    world
        .resource_mut::<LiveScenes>()
        .scenes
        .insert("neighbour".to_owned(), neighbour);
    neighbour
}

fn move_player(world: &mut World, x: f32) {
    let mut users = world.query_filtered::<&mut GlobalTransform, With<PrimaryUser>>();
    *users.single_mut(world).unwrap() = GlobalTransform::from_translation(Vec3::new(x, 0.0, -8.0));
}

#[test]
fn live_scene_is_kept_through_the_unload_margin() {
    let mut world = lifecycle_world();
    // distances wider than the keep ring, so the margin alone decides
    world.insert_resource(load_distance(40.0, 20.0));
    let neighbour = spawn_live_neighbour(&mut world);

    // parcel (-2,0), ring 3: 46 m from its nearest edge, past the 40 m load distance, inside
    // the 20 m margin
    move_player(&mut world, -30.0);
    world.run_system_once(process_scene_lifecycle).unwrap();
    assert!(
        world.get_entity(neighbour).is_ok(),
        "a live scene inside the unload margin is kept"
    );
    assert!(world
        .resource::<LiveScenes>()
        .scenes
        .contains_key("neighbour"));

    // parcel (-4,0), ring 5: 66 m, past the margin
    move_player(&mut world, -50.0);
    world.run_system_once(process_scene_lifecycle).unwrap();
    assert!(world.get_entity(neighbour).is_err());
    assert!(!world
        .resource::<LiveScenes>()
        .scenes
        .contains_key("neighbour"));
}

#[test]
fn ring_one_goes_live_at_a_zero_load_distance() {
    let mut world = lifecycle_world();
    world.insert_resource(load_distance(0.0, 0.0));
    spawn_current_scene(&mut world, SceneLoading::Failed);

    world.run_system_once(process_scene_lifecycle).unwrap();

    assert_eq!(spawned_hashes(&world), vec!["neighbour".to_owned()]);
}

/// A negative load distance (a headless worker that takes its scenes from a control channel)
/// loads nothing by position: the ring stays off.
#[test]
fn the_ring_is_off_when_loading_by_position_is() {
    let mut world = lifecycle_world();
    world.insert_resource(load_distance(-1.0, 0.0));
    spawn_current_scene(&mut world, SceneLoading::Failed);

    world.run_system_once(process_scene_lifecycle).unwrap();

    assert!(spawned_hashes(&world).is_empty());
}

#[test]
fn ring_parcels_is_the_square_around_the_center() {
    let center = IVec2::new(3, -2);
    assert_eq!(
        crate::ring_parcels(center, 0).collect::<Vec<_>>(),
        vec![center]
    );
    let ring_one = crate::ring_parcels(center, 1).collect::<Vec<_>>();
    assert_eq!(ring_one.len(), 9);
    assert!(ring_one.contains(&(center + IVec2::new(-1, 1))));
    assert_eq!(crate::ring_parcels(center, -1).count(), 0);
}

#[test]
fn live_scene_is_kept_to_ring_two_at_a_zero_load_distance() {
    let mut world = lifecycle_world();
    world.insert_resource(load_distance(0.0, 0.0));
    let neighbour = spawn_live_neighbour(&mut world);

    // parcel (-1,0): the neighbour is in ring 2
    move_player(&mut world, -8.0);
    world.run_system_once(process_scene_lifecycle).unwrap();
    assert!(world.get_entity(neighbour).is_ok());

    // parcel (-2,0): ring 3
    move_player(&mut world, -24.0);
    world.run_system_once(process_scene_lifecycle).unwrap();
    assert!(world.get_entity(neighbour).is_err());
    assert!(!world
        .resource::<LiveScenes>()
        .scenes
        .contains_key("neighbour"));
}

fn zero_load_distance(world: &mut World, live_scene_ring: u16) {
    world.insert_resource(load_distance(0.0, 0.0));
    world.resource_mut::<AppConfig>().live_scene_ring = live_scene_ring;
}

#[test]
fn live_ring_zero_runs_only_the_players_own_scene() {
    let mut world = lifecycle_world();
    zero_load_distance(&mut world, 0);
    spawn_current_scene(&mut world, SceneLoading::Failed);

    world.run_system_once(process_scene_lifecycle).unwrap();

    // the neighbour, in ring 1, stays out
    assert!(spawned_hashes(&world).is_empty());
}

#[test]
fn a_wider_live_ring_goes_live_and_keeps_one_ring_further() {
    let mut world = lifecycle_world();
    zero_load_distance(&mut world, 2);

    // parcel (-1,0), on no scene: the neighbour is in ring 2
    move_player(&mut world, -8.0);
    world.run_system_once(process_scene_lifecycle).unwrap();
    assert!(spawned_hashes(&world).contains(&"neighbour".to_owned()));

    let mut world = lifecycle_world();
    zero_load_distance(&mut world, 2);
    let neighbour = spawn_live_neighbour(&mut world);

    // parcel (-2,0): ring 3, the keep ring
    move_player(&mut world, -24.0);
    world.run_system_once(process_scene_lifecycle).unwrap();
    assert!(world.get_entity(neighbour).is_ok());

    // parcel (-3,0): ring 4
    move_player(&mut world, -40.0);
    world.run_system_once(process_scene_lifecycle).unwrap();
    assert!(world.get_entity(neighbour).is_err());
}

#[test]
fn an_out_of_range_live_ring_is_clamped() {
    let mut world = lifecycle_world();
    // past the setting's 0 to 4 range, as a hand-edited config could hold
    zero_load_distance(&mut world, u16::MAX);
    let neighbour = spawn_live_neighbour(&mut world);

    // parcel (-4,0): ring 5, the keep ring of ring 4
    move_player(&mut world, -56.0);
    world.run_system_once(process_scene_lifecycle).unwrap();
    assert!(world.get_entity(neighbour).is_ok());

    // parcel (-5,0): ring 6
    move_player(&mut world, -72.0);
    world.run_system_once(process_scene_lifecycle).unwrap();
    assert!(world.get_entity(neighbour).is_err());
}

/// Nine scenes in a row east of the player, who stands on a parcel with no scene of its own, all
/// inside the load distance; the first wave is spawned.
fn first_wave_world() -> World {
    let mut world = lifecycle_world();
    world.insert_resource(load_distance(200.0, 0.0));
    let mut pointers = ScenePointers::default();
    for k in 1..=9 {
        pointers.insert(
            IVec2::new(k, 0),
            PointerResult::Exists {
                hash: format!("s{k}"),
                urn: None,
            },
        );
    }
    world.insert_resource(pointers);

    world.run_system_once(process_scene_lifecycle).unwrap();
    let first_wave: Vec<_> = (1..=SCENES_PER_WAVE).map(|k| format!("s{k}")).collect();
    assert_eq!(spawned_hashes(&world), first_wave);
    world
}

/// The scenes spawned after the first wave, in no particular order: they spawn in one frame.
fn later_hashes(world: &World) -> HashSet<String> {
    spawned_hashes(world)
        .into_iter()
        .skip(SCENES_PER_WAVE)
        .collect()
}

fn hashes(range: std::ops::RangeInclusive<i32>) -> HashSet<String> {
    range.map(|k| format!("s{k}")).collect()
}

#[test]
fn scenes_in_range_spawn_in_waves_nearest_first() {
    let mut world = first_wave_world();

    // the wave is full while they load
    world.run_system_once(process_scene_lifecycle).unwrap();
    assert_eq!(spawned_hashes(&world).len(), SCENES_PER_WAVE);

    // once they are done (a failed load is as done as it gets) the rest come in
    let loading: Vec<Entity> = world
        .resource::<LiveScenes>()
        .scenes
        .values()
        .copied()
        .collect();
    for entity in loading {
        world.entity_mut(entity).insert(SceneLoading::Failed);
    }
    world.run_system_once(process_scene_lifecycle).unwrap();
    assert_eq!(later_hashes(&world), hashes(7..=9));
}

#[test]
fn a_ready_scene_frees_one_slot_for_the_nearest_waiting() {
    let mut world = first_wave_world();

    // the first scene passes its first frames
    let entity = world.resource::<LiveScenes>().scenes["s1"];
    let mut context = RendererSceneContext::new(
        SceneId(entity),
        "s1".to_owned(),
        String::new(),
        false,
        0,
        "s1".to_owned(),
        IVec2::new(1, 0),
        [IVec2::new(1, 0)].into_iter().collect(),
        Vec::new(),
        SceneBounds::default(),
        Vec::new(),
        entity,
        0.0,
        false,
        "",
        false,
        false,
    );
    context.tick_number = 7;
    world.entity_mut(entity).insert(context);

    world.run_system_once(process_scene_lifecycle).unwrap();
    assert_eq!(later_hashes(&world), hashes(7..=7));
}

#[test]
fn a_stalled_wave_stops_holding_its_slots() {
    let mut world = first_wave_world();

    world
        .resource_mut::<Time>()
        .advance_by(WAVE_SLOT_TIMEOUT + Duration::from_secs(1));
    world.run_system_once(process_scene_lifecycle).unwrap();
    assert_eq!(later_hashes(&world), hashes(7..=9));
}

#[test]
fn loading_current_scene_defers_other_scenes() {
    let mut world = lifecycle_world();
    spawn_current_scene(&mut world, SceneLoading::SceneEntity);

    world.run_system_once(process_scene_lifecycle).unwrap();

    assert!(world.resource::<CurrentSceneLoading>().0);
    assert!(spawned_hashes(&world).is_empty());
    // the deferred neighbour is still one the lifecycle loads around the player
    let required = world.resource::<RequiredScenes>();
    assert_eq!(required.around, Some(IVec2::ZERO));
    assert!(required.hashes.contains("neighbour"));
}

#[test]
fn a_smart_wearable_loads_from_its_content_file_while_the_current_scene_loads() {
    let mut world = lifecycle_world();
    spawn_current_scene(&mut world, SceneLoading::SceneEntity);
    let location = SceneIpfsLocation::ContentFile {
        hash: "wearable".to_owned(),
        file: "male.smart_wearable".to_owned(),
    };
    world.resource_mut::<PortableScenes>().insert(
        "wearable-sw-male".to_owned(),
        PortableSource {
            pid: "urn:decentraland:matic:collections-v2:0xabc:0".to_owned(),
            parent_scene: None,
            ens: None,
            super_user: false,
            kind: PortableKind::SmartWearable {
                name: "wearable".to_owned(),
                location: location.clone(),
            },
            realm_name: None,
        },
    );

    world.run_system_once(process_scene_lifecycle).unwrap();

    // the current scene still defers its neighbour, but not the wearable
    assert!(world.resource::<CurrentSceneLoading>().0);
    let events = world.resource::<Events<LoadSceneEvent>>();
    let locations = events
        .iter_current_update_events()
        .map(|ev| &ev.location)
        .collect::<Vec<_>>();
    assert_eq!(locations, [&location]);
    assert!(world
        .resource::<LiveScenes>()
        .scenes
        .contains_key("wearable-sw-male"));
}

#[test]
fn scene_ban_unloads_only_the_matching_scene_until_admitted() {
    let mut world = lifecycle_world();
    let mut wallet = wallet::Wallet::default();
    wallet.finalize_as_guest_with_seed([1; 32]);
    let address = wallet.address().unwrap();
    world.insert_resource(wallet);
    world.insert_resource(CurrentRealm::default());
    let current = spawn_current_scene(&mut world, SceneLoading::SceneEntity);
    world.insert_resource(
        comms::SceneAdmission::from_refusal(
            403,
            Some("User is banned from this scene"),
            false,
            "current",
        )
        .for_session("", address),
    );

    world.run_system_once(process_scene_lifecycle).unwrap();
    assert!(world.get_entity(current).is_err());
    assert!(!world.resource::<CurrentSceneLoading>().0);
    assert_eq!(spawned_hashes(&world), vec!["neighbour"]);
    // the banned scene is not one the lifecycle loads
    let required = &world.resource::<RequiredScenes>().hashes;
    assert!(!required.contains("current"));
    assert!(required.contains("neighbour"));

    world.run_system_once(process_scene_lifecycle).unwrap();
    assert!(!world
        .resource::<LiveScenes>()
        .scenes
        .contains_key("current"));

    for x in [24.0, 8.0, 24.0, 8.0] {
        move_player(&mut world, x);
        world.run_system_once(process_scene_lifecycle).unwrap();
        assert!(!world
            .resource::<LiveScenes>()
            .scenes
            .contains_key("current"));
        assert!(!spawned_hashes(&world).iter().any(|hash| hash == "current"));
    }

    world.insert_resource(comms::SceneAdmission::allowed("current"));
    world.run_system_once(process_scene_lifecycle).unwrap();
    assert!(world
        .resource::<LiveScenes>()
        .scenes
        .contains_key("current"));
}

#[test]
fn returning_from_another_scene_targets_the_unloaded_banned_parcel() {
    let mut app = App::new();
    setup_lifecycle(app.world_mut());
    let mut wallet = wallet::Wallet::default();
    wallet.finalize_as_guest_with_seed([1; 32]);
    let address = wallet.address().unwrap();
    app.insert_resource(wallet)
        .insert_resource(
            comms::SceneAdmission::from_refusal(
                403,
                Some("User is banned from this scene"),
                false,
                "current",
            )
            .for_session("", address),
        )
        .add_event::<SetCurrentScene>()
        .add_systems(Update, crate::update_scene_room);
    app.world_mut()
        .resource_mut::<CurrentRealm>()
        .config
        .realm_name = Some("realm".into());
    let entity = spawn_live_neighbour(app.world_mut());
    app.world_mut()
        .entity_mut(entity)
        .insert(RendererSceneContext::new(
            SceneId(entity),
            "neighbour".into(),
            String::new(),
            false,
            0,
            "Neighbour".into(),
            IVec2::X,
            [IVec2::X].into_iter().collect(),
            Vec::new(),
            SceneBounds::default(),
            Vec::new(),
            entity,
            0.0,
            false,
            "",
            false,
            false,
        ));
    for (x, expected) in [
        (24.0, "neighbour"),
        (8.0, "current"),
        (24.0, "neighbour"),
        (8.0, "current"),
    ] {
        move_player(app.world_mut(), x);
        app.update();
        let events = app.world().resource::<Events<SetCurrentScene>>();
        let mut reader = events.get_cursor();
        assert_eq!(reader.read(events).last().unwrap().scene_id, expected);
        assert!(!app
            .world()
            .resource::<LiveScenes>()
            .scenes
            .contains_key("current"));
    }
}

#[test]
fn empty_definition_is_kept_without_deferring_and_despawned_out_of_range() {
    use std::path::Path;

    use bevy::asset::io::{
        memory::{Dir, MemoryAssetReader},
        AssetSourceBuilder,
    };
    use ipfs::{EntityDefinitionLoader, IpfsIo, IpfsResource};

    // an active-entities response with nothing at the pointer
    let dir = Dir::default();
    dir.insert_asset_text(Path::new("empty.entity_definition"), "[]");

    let mut app = App::new();
    app.register_asset_source(
        "mem",
        AssetSourceBuilder::default()
            .with_reader(move || Box::new(MemoryAssetReader { root: dir.clone() })),
    );
    app.add_plugins((MinimalPlugins, AssetPlugin::default()))
        .init_asset::<EntityDefinition>()
        .init_asset_loader::<EntityDefinitionLoader>()
        .insert_resource(IpfsResource {
            inner: std::sync::Arc::new(IpfsIo::new(
                false,
                Box::new(MemoryAssetReader {
                    root: Dir::default(),
                }),
                None,
                Default::default(),
                1,
                tokio::sync::mpsc::unbounded_channel().0,
            )),
        })
        .add_systems(Update, (load_scene_json, process_scene_lifecycle).chain());
    setup_lifecycle(app.world_mut());

    let h_definition = app
        .world()
        .resource::<AssetServer>()
        .load::<EntityDefinition>("mem://empty.entity_definition");
    let current = app
        .world_mut()
        .spawn((
            SceneHash("current".to_owned()),
            SceneLoading::SceneEntity,
            SceneEntityDefinitionHandle(h_definition),
        ))
        .id();
    app.world_mut()
        .resource_mut::<LiveScenes>()
        .scenes
        .insert("current".to_owned(), current);

    let mut failed = false;
    for _ in 0..1000 {
        app.update();
        if matches!(
            app.world().get::<SceneLoading>(current),
            Some(SceneLoading::Failed)
        ) {
            failed = true;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    assert!(failed, "empty definition should mark the scene as failed");

    // the next lifecycle pass sees the failed load as terminal
    app.update();
    assert!(!app.world().resource::<CurrentSceneLoading>().0);
    assert_eq!(
        app.world().resource::<LiveScenes>().scenes.get("current"),
        Some(&current)
    );
    assert!(app.world().get_entity(current).is_ok());
    // the current scene is never respawned, and no longer defers its neighbour
    assert_eq!(spawned_hashes(app.world()), vec!["neighbour".to_owned()]);

    // leave the range
    let mut users = app
        .world_mut()
        .query_filtered::<&mut GlobalTransform, With<PrimaryUser>>();
    *users.single_mut(app.world_mut()).unwrap() =
        GlobalTransform::from_translation(Vec3::new(1000.0, 0.0, -1000.0));
    app.update();

    assert!(app.world().get_entity(current).is_err());
    assert!(!app
        .world()
        .resource::<LiveScenes>()
        .scenes
        .contains_key("current"));
}

#[test]
fn a_scene_load_retry_waits_longer_each_time_up_to_a_bound() {
    let waits: Vec<u64> = (1..=6)
        .map(|failures| scene_load_retry_delay(failures).as_secs())
        .collect();
    assert_eq!(waits, [10, 20, 40, 60, 60, 60]);
    // never sooner than the downloader answers the same failure from memory
    assert_eq!(scene_load_retry_delay(1), ipfs::DOWNLOAD_RETRY_AFTER);
    assert_eq!(
        scene_load_retry_delay(u32::MAX),
        ::platform::http::MAX_RETRY_AFTER
    );
}

fn advance(world: &mut World, by: Duration) {
    world.resource_mut::<Time>().advance_by(by);
}

#[test]
fn a_load_that_may_pass_is_spawned_again_after_its_wait_while_in_range() {
    let mut world = lifecycle_world();
    let failed = spawn_current_scene(&mut world, SceneLoading::Failed);
    let first_spawned = web_time::Instant::now() - Duration::from_secs(30);
    world.entity_mut(failed).insert((
        SceneLoadMayPass,
        crate::load_timing::SpawnedAt(first_spawned),
    ));

    // its wait starts: nothing is spawned again yet
    world.run_system_once(process_scene_lifecycle).unwrap();
    assert_eq!(spawned_hashes(&world), vec!["neighbour".to_owned()]);
    advance(&mut world, Duration::from_secs(9));
    world.run_system_once(process_scene_lifecycle).unwrap();
    assert!(world.get_entity(failed).is_ok());
    assert_eq!(spawned_hashes(&world).len(), 1);

    // once the wait is over the failed scene goes and a new one loads in its place
    advance(&mut world, Duration::from_secs(1));
    world.run_system_once(process_scene_lifecycle).unwrap();
    assert!(world.get_entity(failed).is_err());
    assert_eq!(
        spawned_hashes(&world),
        vec!["neighbour".to_owned(), "current".to_owned()]
    );
    let again = world.resource::<LiveScenes>().scenes["current"];
    assert_ne!(again, failed);
    // it takes over the failure count; its load time counts from its own spawn
    assert_eq!(world.get::<SceneLoadRetried>(again).map(|r| r.0), Some(1));
    assert!(world
        .get::<crate::load_timing::SpawnedAt>(again)
        .is_some_and(|spawned| spawned.0 > first_spawned));

    // it fails again in a way that may pass: the next wait is twice as long
    world
        .entity_mut(again)
        .insert((SceneLoading::Failed, SceneLoadMayPass));
    world.run_system_once(process_scene_lifecycle).unwrap();
    advance(&mut world, Duration::from_secs(19));
    world.run_system_once(process_scene_lifecycle).unwrap();
    assert!(world.get_entity(again).is_ok());
    advance(&mut world, Duration::from_secs(1));
    world.run_system_once(process_scene_lifecycle).unwrap();
    assert!(world.get_entity(again).is_err());
    assert_eq!(spawned_hashes(&world).len(), 3);
    let third = world.resource::<LiveScenes>().scenes["current"];
    assert_eq!(world.get::<SceneLoadRetried>(third).map(|r| r.0), Some(2));

    // a scene that leaves the keep range goes with its count: back in range, it starts afresh
    move_player(&mut world, 1000.0);
    world.run_system_once(process_scene_lifecycle).unwrap();
    assert!(world.get_entity(third).is_err());
    move_player(&mut world, 8.0);
    world.run_system_once(process_scene_lifecycle).unwrap();
    let fresh = world.resource::<LiveScenes>().scenes["current"];
    assert!(!world.entity(fresh).contains::<SceneLoadRetried>());
}

#[test]
fn a_definitive_load_failure_is_not_loaded_again_while_in_range() {
    let mut world = lifecycle_world();
    let failed = spawn_current_scene(&mut world, SceneLoading::Failed);

    for _ in 0..10 {
        world.run_system_once(process_scene_lifecycle).unwrap();
        advance(&mut world, Duration::from_secs(60));
    }

    assert!(world.get_entity(failed).is_ok());
    assert_eq!(spawned_hashes(&world), vec!["neighbour".to_owned()]);
}

/// Marks the entity `failed` of `scene` as failed in a way that may pass and runs a lifecycle
/// pass, which starts its wait; then, once the wait is over, a pass that loads it again. Returns
/// the new entity.
fn fail_and_reload(world: &mut World, failed: Entity, scene: &str) -> Entity {
    world
        .entity_mut(failed)
        .insert((SceneLoading::Failed, SceneLoadMayPass));
    world.run_system_once(process_scene_lifecycle).unwrap();
    advance(world, scene_load_retry_delay(1));
    world.run_system_once(process_scene_lifecycle).unwrap();
    assert!(world.get_entity(failed).is_err());
    let again = world.resource::<LiveScenes>().scenes[scene];
    assert_ne!(again, failed);
    again
}

#[test]
fn a_current_scene_loading_again_holds_back_no_other_scene() {
    let mut world = lifecycle_world();
    let failed = spawn_current_scene(&mut world, SceneLoading::SceneSpawned);
    let again = fail_and_reload(&mut world, failed, "current");
    assert!(matches!(
        world.get::<SceneLoading>(again),
        Some(SceneLoading::SceneSpawned)
    ));

    // a scene that comes into range while the current scene loads again spawns at once
    world.resource_mut::<ScenePointers>().insert(
        IVec2::NEG_X,
        PointerResult::Exists {
            hash: "later".to_owned(),
            urn: None,
        },
    );
    world.run_system_once(process_scene_lifecycle).unwrap();
    assert!(!world.resource::<CurrentSceneLoading>().0);
    assert!(spawned_hashes(&world).contains(&"later".to_owned()));
}

#[test]
fn a_reload_waits_for_the_scene_to_be_required() {
    let mut world = lifecycle_world();
    // distances wider than the keep ring, so the margin alone decides
    world.insert_resource(load_distance(40.0, 20.0));
    // the player's own scene holds nothing back
    spawn_current_scene(&mut world, SceneLoading::Failed);
    let neighbour = spawn_live_neighbour(&mut world);
    world
        .entity_mut(neighbour)
        .insert((SceneLoading::Failed, SceneLoadMayPass));

    // parcel (-2,0): the neighbour is in the unload margin, kept but not required
    move_player(&mut world, -30.0);
    world.run_system_once(process_scene_lifecycle).unwrap();
    advance(&mut world, Duration::from_secs(30));
    world.run_system_once(process_scene_lifecycle).unwrap();
    assert!(
        world.get_entity(neighbour).is_ok(),
        "not required: no reload"
    );
    assert!(!spawned_hashes(&world).contains(&"neighbour".to_owned()));

    // required again, past its wait: loaded again at once
    move_player(&mut world, 8.0);
    world.run_system_once(process_scene_lifecycle).unwrap();
    assert!(world.get_entity(neighbour).is_err());
    assert!(spawned_hashes(&world).contains(&"neighbour".to_owned()));
    let again = world.resource::<LiveScenes>().scenes["neighbour"];
    assert_eq!(world.get::<SceneLoadRetried>(again).map(|r| r.0), Some(1));
}

#[test]
fn a_due_reload_that_cannot_spawn_keeps_the_failed_scene_until_a_pass_spawns_it() {
    let mut world = lifecycle_world();
    // the player's own scene holds nothing back
    spawn_current_scene(&mut world, SceneLoading::Failed);
    let neighbour = spawn_live_neighbour(&mut world);
    world
        .entity_mut(neighbour)
        .insert((SceneLoading::Failed, SceneLoadMayPass));
    world.run_system_once(process_scene_lifecycle).unwrap();
    advance(&mut world, scene_load_retry_delay(1));

    // due, but no new scene spawns this pass: the failed one stays, settled, where it was
    world.resource_mut::<LiveScenes>().block_new_scenes = true;
    world.run_system_once(process_scene_lifecycle).unwrap();
    assert!(world.get_entity(neighbour).is_ok());
    assert_eq!(
        world.resource::<LiveScenes>().scenes.get("neighbour"),
        Some(&neighbour)
    );
    assert!(spawned_hashes(&world).is_empty());

    // the next pass that may spawn replaces it
    world.resource_mut::<LiveScenes>().block_new_scenes = false;
    world.run_system_once(process_scene_lifecycle).unwrap();
    assert!(world.get_entity(neighbour).is_err());
    let again = world.resource::<LiveScenes>().scenes["neighbour"];
    assert_eq!(world.get::<SceneLoadRetried>(again).map(|r| r.0), Some(1));
}

#[test]
fn a_reload_command_spawns_a_fresh_scene_during_a_wait_or_after_a_final_failure() {
    let mut world = lifecycle_world();
    let failed = spawn_current_scene(&mut world, SceneLoading::Failed);
    world.entity_mut(failed).insert(SceneLoadMayPass);
    world.run_system_once(process_scene_lifecycle).unwrap();

    // `/reload` during the wait (`reload_hash` takes the scene off the live list)
    world.resource_mut::<LiveScenes>().scenes.remove("current");
    world.run_system_once(process_scene_lifecycle).unwrap();
    assert!(world.get_entity(failed).is_err());
    let reloaded = world.resource::<LiveScenes>().scenes["current"];
    assert!(!world.entity(reloaded).contains::<SceneLoadRetried>());

    // a retry that fails for good, then `/reload`: a fresh scene again
    world
        .entity_mut(reloaded)
        .insert((SceneLoading::Failed, SceneLoadRetried(1)));
    world.run_system_once(process_scene_lifecycle).unwrap();
    world.resource_mut::<LiveScenes>().scenes.remove("current");
    world.run_system_once(process_scene_lifecycle).unwrap();
    let fresh = world.resource::<LiveScenes>().scenes["current"];
    assert_ne!(fresh, reloaded);
    assert!(!world.entity(fresh).contains::<SceneLoadRetried>());
    // as a first load, it holds back its neighbour
    assert!(world.resource::<CurrentSceneLoading>().0);
}

/// A failed scene `hash` whose failure may pass, listed as live.
fn spawn_failed_may_pass(world: &mut World, hash: &str) -> Entity {
    let entity = world
        .spawn((
            SceneHash(hash.to_owned()),
            SceneLoading::Failed,
            SceneLoadMayPass,
        ))
        .id();
    world
        .resource_mut::<LiveScenes>()
        .scenes
        .insert(hash.to_owned(), entity);
    entity
}

#[test]
fn a_failed_portable_loads_again_while_listed_and_not_once_dropped() {
    let mut world = lifecycle_world();
    spawn_current_scene(&mut world, SceneLoading::Failed);
    world.resource_mut::<PortableScenes>().insert(
        "portable".to_owned(),
        PortableSource::new("portable".to_owned(), None, None, false),
    );
    let portable = spawn_failed_may_pass(&mut world, "portable");

    // still listed (a request answered before its main js failed): loaded again like any scene
    let again = fail_and_reload(&mut world, portable, "portable");
    assert_eq!(world.get::<SceneLoadRetried>(again).map(|r| r.0), Some(1));

    // failed before its answer: `restricted_actions` answers the request with the failure and
    // drops it from the list within frames, long before its wait is over
    world
        .entity_mut(again)
        .insert((SceneLoading::Failed, SceneLoadMayPass));
    world.run_system_once(process_scene_lifecycle).unwrap();
    world.resource_mut::<PortableScenes>().remove("portable");
    advance(&mut world, Duration::from_secs(60));
    world.run_system_once(process_scene_lifecycle).unwrap();
    assert!(world.get_entity(again).is_err());
    assert!(!world
        .resource::<LiveScenes>()
        .scenes
        .contains_key("portable"));
    let spawned = spawned_hashes(&world);
    assert_eq!(spawned.iter().filter(|hash| *hash == "portable").count(), 1);
}

#[test]
fn a_startup_scene_loading_again_does_not_hold_the_world() {
    let mut world = lifecycle_world();
    spawn_current_scene(&mut world, SceneLoading::Failed);
    world.resource_mut::<PortableScenes>().insert(
        "boot".to_owned(),
        PortableSource::new("boot".to_owned(), None, None, false),
    );
    world.insert_resource(common::structs::StartupScenes {
        scenes: vec![common::structs::StartupScene {
            source: "boot".to_owned(),
            super_user: false,
            preview: false,
            hot_reload: None,
            hash: Some("boot".to_owned()),
            failed: false,
            flagged: false,
        }],
    });
    let boot = spawn_failed_may_pass(&mut world, "boot");
    // its wait starts while nothing new may spawn, so the world has not come in yet
    world.resource_mut::<LiveScenes>().block_new_scenes = true;
    world.run_system_once(process_scene_lifecycle).unwrap();
    world.resource_mut::<LiveScenes>().block_new_scenes = false;
    advance(&mut world, scene_load_retry_delay(1));

    // the pass that loads it again spawns the world beside it
    world.run_system_once(process_scene_lifecycle).unwrap();
    assert!(world.get_entity(boot).is_err());
    assert!(spawned_hashes(&world).contains(&"neighbour".to_owned()));

    // and while it loads, a scene coming into range spawns at once
    world.resource_mut::<ScenePointers>().insert(
        IVec2::NEG_X,
        PointerResult::Exists {
            hash: "later".to_owned(),
            urn: None,
        },
    );
    world.run_system_once(process_scene_lifecycle).unwrap();
    assert!(spawned_hashes(&world).contains(&"later".to_owned()));
}

#[test]
fn a_scene_loading_again_yields_its_wave_slot_only_within_its_ring() {
    let mut world = first_wave_world();
    // the nearest scene fails in a way that may pass, the rest of the wave still loads: one slot.
    // another scene of its ring comes into range meanwhile
    let s1 = world.resource::<LiveScenes>().scenes["s1"];
    world
        .entity_mut(s1)
        .insert((SceneLoading::Failed, SceneLoadMayPass));
    world.resource_mut::<LiveScenes>().block_new_scenes = true;
    world.run_system_once(process_scene_lifecycle).unwrap();
    world.resource_mut::<ScenePointers>().insert(
        IVec2::new(0, 1),
        PointerResult::Exists {
            hash: "ring1".to_owned(),
            urn: None,
        },
    );
    world.resource_mut::<LiveScenes>().block_new_scenes = false;
    advance(&mut world, scene_load_retry_delay(1));

    // s1, due, waits for the scene of its ring loading for the first time
    world.run_system_once(process_scene_lifecycle).unwrap();
    assert_eq!(later_hashes(&world), HashSet::from(["ring1".to_owned()]));
    assert_eq!(world.resource::<LiveScenes>().scenes["s1"], s1);

    // and comes before the scenes of farther rings
    let ring1 = world.resource::<LiveScenes>().scenes["ring1"];
    world.entity_mut(ring1).insert(SceneLoading::Failed);
    world.run_system_once(process_scene_lifecycle).unwrap();
    assert_eq!(
        later_hashes(&world),
        HashSet::from(["ring1".to_owned(), "s1".to_owned()])
    );
    assert_ne!(world.resource::<LiveScenes>().scenes["s1"], s1);
}

#[test]
fn without_retry_a_load_that_may_pass_is_not_loaded_again() {
    let mut world = lifecycle_world();
    world.insert_resource(SceneLoadRetry::off());
    let failed = spawn_current_scene(&mut world, SceneLoading::Failed);
    world.entity_mut(failed).insert(SceneLoadMayPass);

    for _ in 0..10 {
        world.run_system_once(process_scene_lifecycle).unwrap();
        advance(&mut world, Duration::from_secs(60));
    }

    assert!(world.get_entity(failed).is_ok());
    assert_eq!(spawned_hashes(&world), vec!["neighbour".to_owned()]);
}

/// The default asset source of a scene load test: the files of a memory directory, with the next
/// reads of the current scene's entity definition failing as a download does, each saying whether
/// it may pass.
struct FlakyReader {
    files: bevy::asset::io::memory::MemoryAssetReader,
    failures: std::sync::Arc<std::sync::Mutex<VecDeque<bool>>>,
    definition_reads: std::sync::Arc<std::sync::atomic::AtomicUsize>,
}

impl bevy::asset::io::AssetReader for FlakyReader {
    async fn read<'a>(
        &'a self,
        path: &'a std::path::Path,
    ) -> Result<impl Reader + 'a, bevy::asset::io::AssetReaderError> {
        if path.ends_with("current.entity_definition") {
            self.definition_reads
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if let Some(may_pass) = self.failures.lock().unwrap().pop_front() {
                return Err(ipfs::DownloadFailed::reader_error(
                    format!("{} failed", path.display()),
                    may_pass,
                ));
            }
        }
        self.files.read(path).await
    }

    async fn read_meta<'a>(
        &'a self,
        path: &'a std::path::Path,
    ) -> Result<impl Reader + 'a, bevy::asset::io::AssetReaderError> {
        self.files.read_meta(path).await
    }

    async fn read_directory<'a>(
        &'a self,
        path: &'a std::path::Path,
    ) -> Result<Box<bevy::asset::io::PathStream>, bevy::asset::io::AssetReaderError> {
        self.files.read_directory(path).await
    }

    async fn is_directory<'a>(
        &'a self,
        path: &'a std::path::Path,
    ) -> Result<bool, bevy::asset::io::AssetReaderError> {
        self.files.is_directory(path).await
    }
}

/// An app that spawns and loads the scenes around the player from `FlakyReader`, whose next reads
/// of the current scene's entity definition fail as `failures` say. With it, how many times that
/// definition was read.
fn flaky_load_app(failures: &[bool]) -> (App, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
    use bevy::{
        asset::io::{
            memory::{Dir, MemoryAssetReader},
            AssetSourceBuilder, AssetSourceId,
        },
        time::TimeUpdateStrategy,
    };
    use ipfs::{EntityDefinitionLoader, IpfsIo, IpfsResource};

    let dir = Dir::default();
    dir.insert_asset_text(
        std::path::Path::new("$ipfs/$entity/current.entity_definition"),
        r#"{"id":"current","pointers":["0,0"],"content":[],"metadata":{}}"#,
    );
    let failures = std::sync::Arc::new(std::sync::Mutex::new(
        failures.iter().copied().collect::<VecDeque<_>>(),
    ));
    let definition_reads = std::sync::Arc::<std::sync::atomic::AtomicUsize>::default();
    let reads = definition_reads.clone();

    let mut app = App::new();
    app.register_asset_source(
        AssetSourceId::Default,
        AssetSourceBuilder::default().with_reader(move || {
            Box::new(FlakyReader {
                files: MemoryAssetReader { root: dir.clone() },
                failures: failures.clone(),
                definition_reads: reads.clone(),
            })
        }),
    );
    app.add_plugins((MinimalPlugins, AssetPlugin::default()))
        .init_asset::<EntityDefinition>()
        .init_asset_loader::<EntityDefinitionLoader>()
        .insert_resource(IpfsResource {
            inner: std::sync::Arc::new(IpfsIo::new(
                false,
                Box::new(MemoryAssetReader {
                    root: Dir::default(),
                }),
                None,
                Default::default(),
                1,
                tokio::sync::mpsc::unbounded_channel().0,
            )),
        })
        // a quarter of a second of the app's clock a frame: the first wait is 40 frames
        .insert_resource(TimeUpdateStrategy::ManualDuration(Duration::from_millis(
            250,
        )))
        .add_systems(
            Update,
            (load_scene_entity, load_scene_json, process_scene_lifecycle).chain(),
        );
    setup_lifecycle(app.world_mut());
    (app, definition_reads)
}

/// The load state of the scene the player stands in.
fn current_load_state(app: &App) -> Option<&SceneLoading> {
    let entity = app.world().resource::<LiveScenes>().scenes.get("current")?;
    app.world().get::<SceneLoading>(*entity)
}

#[test]
fn a_scene_whose_definition_download_failed_in_a_way_that_may_pass_loads_on_a_retry() {
    let (mut app, definition_reads) = flaky_load_app(&[true]);

    // the first download fails, then the scene is loaded again and its definition read
    run_until(&mut app, |app| {
        matches!(current_load_state(app), Some(SceneLoading::Failed))
    });
    run_until(&mut app, |app| {
        matches!(current_load_state(app), Some(SceneLoading::MainCrdt { .. }))
    });
    assert_eq!(
        definition_reads.load(std::sync::atomic::Ordering::SeqCst),
        2
    );
}

#[test]
fn a_scene_whose_definition_download_failed_definitively_is_not_loaded_again() {
    let (mut app, definition_reads) = flaky_load_app(&[false]);

    run_until(&mut app, |app| {
        matches!(current_load_state(app), Some(SceneLoading::Failed))
    });
    let failed = app.world().resource::<LiveScenes>().scenes["current"];
    // two and a half minutes of the app's clock: past several waits. A reload would spawn a new
    // entity in its frame, before any read
    for _ in 0..600 {
        app.update();
        assert_eq!(
            app.world().resource::<LiveScenes>().scenes.get("current"),
            Some(&failed)
        );
    }
    assert!(matches!(
        current_load_state(&app),
        Some(SceneLoading::Failed)
    ));
    assert_eq!(
        definition_reads.load(std::sync::atomic::Ordering::SeqCst),
        1
    );
}

/// An app that loads the scenes [`load_scene`] asks for up to their entity file. The file of the
/// hash `name` gives the scene the id `id`.
fn entity_load_app(entities: &[(&str, &str)]) -> App {
    use bevy::asset::io::{
        memory::{Dir, MemoryAssetReader},
        AssetSourceBuilder, AssetSourceId,
    };
    use ipfs::{EntityDefinitionLoader, IpfsIo, IpfsResource};

    let dir = Dir::default();
    for (name, id) in entities {
        dir.insert_asset_text(
            &std::path::PathBuf::from(format!("$ipfs/$entity/{name}.entity_definition")),
            &format!(r#"{{"id":"{id}","pointers":["0,0"],"content":[],"metadata":{{}}}}"#),
        );
    }

    let mut app = App::new();
    app.register_asset_source(
        AssetSourceId::Default,
        AssetSourceBuilder::default()
            .with_reader(move || Box::new(MemoryAssetReader { root: dir.clone() })),
    );
    app.add_plugins((MinimalPlugins, AssetPlugin::default()))
        .init_asset::<EntityDefinition>()
        .init_asset_loader::<EntityDefinitionLoader>()
        .add_event::<LoadSceneEvent>()
        .insert_resource(IpfsResource {
            inner: std::sync::Arc::new(IpfsIo::new(
                false,
                Box::new(MemoryAssetReader {
                    root: Dir::default(),
                }),
                None,
                Default::default(),
                1,
                tokio::sync::mpsc::unbounded_channel().0,
            )),
        })
        .add_systems(Update, (load_scene_entity, load_scene_json).chain());
    app
}

/// Load the scene whose entity file is the hash `name`, until the file is taken or refused;
/// returns whether it was taken.
fn load_scene(app: &mut App, name: &str, super_user: bool) -> bool {
    let scene = app.world_mut().spawn_empty().id();
    app.world_mut().send_event(LoadSceneEvent {
        entity: Some(scene),
        location: SceneIpfsLocation::Hash(name.to_owned()),
        super_user,
    });
    let state = |app: &App| match app.world().get::<SceneLoading>(scene) {
        Some(SceneLoading::MainCrdt { .. }) => Some(true),
        Some(SceneLoading::Failed) => Some(false),
        _ => None,
    };
    run_until(app, |app| state(app).is_some());
    state(app) == Some(true)
}

fn local_network_urls_allowed(app: &App, id: &str) -> bool {
    app.world()
        .resource::<ipfs::IpfsResource>()
        .local_network_urls_allowed(id)
}

#[test]
fn a_system_scene_may_name_local_network_urls_and_an_ordinary_scene_may_not() {
    let mut app = entity_load_app(&[("system", "system-id"), ("ordinary", "ordinary-id")]);

    assert!(load_scene(&mut app, "system", true));
    assert!(load_scene(&mut app, "ordinary", false));

    assert!(local_network_urls_allowed(&app, "system-id"));
    assert!(!local_network_urls_allowed(&app, "ordinary-id"));
}

#[test]
fn an_ordinary_scene_whose_entity_file_names_a_system_scene_id_is_not_loaded() {
    let mut app = entity_load_app(&[("system", "system-id"), ("ordinary", "system-id")]);

    assert!(load_scene(&mut app, "system", true));
    assert!(!load_scene(&mut app, "ordinary", false));
    // the system scene keeps its files and its allowance, and loads again
    assert!(local_network_urls_allowed(&app, "system-id"));
    assert!(load_scene(&mut app, "system", true));
    assert!(local_network_urls_allowed(&app, "system-id"));
}

#[test]
fn a_system_scene_under_an_id_an_ordinary_scene_used_names_no_local_network_urls() {
    let mut app = entity_load_app(&[("system", "shared-id"), ("ordinary", "shared-id")]);

    assert!(load_scene(&mut app, "ordinary", false));
    assert!(load_scene(&mut app, "system", true));
    assert!(!local_network_urls_allowed(&app, "shared-id"));
}

/// an L of three parcels and one parcel apart from it: two connected regions
const SPLIT_SCENE: [IVec2; 4] = [IVec2::ZERO, IVec2::X, IVec2::Y, IVec2::splat(5)];

/// the height limit over each parcel of a scene with these parcels, in a realm whose `about`
/// carries this configuration
fn heights_over(parcels: &[IVec2], config: &ServerConfiguration) -> Vec<f32> {
    let realm = CurrentRealm {
        config: config.clone(),
        ..Default::default()
    };
    let regions = scene_bound_regions(&parcels.iter().copied().collect(), &realm);
    parcels
        .iter()
        .map(|parcel| {
            let over = regions
                .iter()
                .filter(|r| {
                    parcel.cmpge(r.parcel_min()).all() && parcel.cmple(r.parcel_max()).all()
                })
                .collect::<Vec<_>>();
            assert_eq!(over.len(), 1, "{parcel} is in one region");
            over[0].height
        })
        .collect()
}

#[test]
fn a_world_scene_is_bounded_at_the_fixed_height() {
    let world = ServerConfiguration {
        scenes_urn: Some(vec!["urn:decentraland:entity:world-scene".to_owned()]),
        ..Default::default()
    };

    assert_eq!(heights_over(&[IVec2::ZERO], &world), [FIXED_SCENE_HEIGHT]);
    assert_eq!(heights_over(&SPLIT_SCENE, &world), [FIXED_SCENE_HEIGHT; 4]);
}

#[test]
fn a_preview_scene_is_bounded_at_the_fixed_height() {
    // a preview lists the project's parcels, whether or not it lists its scene
    for preview in [
        ServerConfiguration {
            scenes_urn: Some(Vec::new()),
            local_scene_parcels: Some(vec!["0,0".to_owned()]),
            ..Default::default()
        },
        ServerConfiguration {
            scenes_urn: Some(vec!["urn:decentraland:entity:preview-scene".to_owned()]),
            local_scene_parcels: Some(vec!["0,0".to_owned()]),
            ..Default::default()
        },
    ] {
        assert_eq!(heights_over(&[IVec2::ZERO], &preview), [FIXED_SCENE_HEIGHT]);
        assert_eq!(
            heights_over(&SPLIT_SCENE, &preview),
            [FIXED_SCENE_HEIGHT; 4]
        );
    }
}

#[test]
fn a_city_scene_is_bounded_by_the_parcel_count_of_each_region() {
    // a city realm lists neither its scenes nor a project's parcels: no list, or an empty one
    for city in [
        ServerConfiguration::default(),
        ServerConfiguration {
            scenes_urn: Some(Vec::new()),
            ..Default::default()
        },
        ServerConfiguration {
            scenes_urn: Some(Vec::new()),
            local_scene_parcels: Some(Vec::new()),
            ..Default::default()
        },
    ] {
        // log2(parcels + 1) * 20
        assert_eq!(heights_over(&[IVec2::ZERO], &city), [20.0]);
        assert_eq!(heights_over(&SPLIT_SCENE, &city), [40.0, 40.0, 40.0, 20.0]);
    }
}

/// What the player parcel report said: the parcel before, the parcel, the scene there and whether
/// the player was in world.
#[derive(Resource, Default)]
struct ReportedParcels(Vec<(Option<IVec2>, IVec2, Option<Option<String>>, bool)>);

/// An app running the player parcel report as the plugin does.
fn parcel_report_app() -> App {
    let mut app = App::new();
    app.init_resource::<ScenePointers>()
        .init_resource::<ReportedParcels>()
        .add_event::<PlayerParcelChanged>()
        .add_systems(
            PostUpdate,
            (
                player_parcel_report(),
                |mut changes: EventReader<PlayerParcelChanged>,
                 mut reported: ResMut<ReportedParcels>| {
                    for change in changes.read() {
                        reported.0.push((
                            change.old,
                            change.parcel,
                            change.scene.clone(),
                            change.in_world,
                        ));
                    }
                },
            )
                .chain(),
        );
    app
}

// A new parcel reports the one before; a change of the scene listed at the parcel the player
// stands on (a new realm at the same parcel), or entering the world, reports the parcel again.
// A player placed this frame is reported at the new parcel, with whether it is in world.
#[test]
fn the_player_parcel_reports_moves_scene_changes_and_entering_the_world() {
    let mut app = parcel_report_app();
    // behind the loading screen; its global transform is stale and never read
    let player = app
        .world_mut()
        .spawn((
            PrimaryUser::default(),
            Transform::from_xyz(8.0, 0.0, -8.0),
            GlobalTransform::from_xyz(-100.0, 0.0, 100.0),
            OutOfWorld::default(),
        ))
        .id();
    app.update();
    app.update();
    {
        let mut pointers = app.world_mut().resource_mut::<ScenePointers>();
        pointers.set_realm(IVec2::ZERO, IVec2::X);
        pointers.set_all_scenes_known();
    }
    app.update();
    // placed at the spawn point on the next parcel and let in
    app.world_mut()
        .get_mut::<Transform>(player)
        .unwrap()
        .translation = Vec3::new(24.0, 0.0, -8.0);
    app.world_mut().entity_mut(player).remove::<OutOfWorld>();
    app.update();
    app.world_mut()
        .entity_mut(player)
        .insert(OutOfWorld::default());
    app.update();

    assert_eq!(
        app.world().resource::<ReportedParcels>().0,
        [
            (None, IVec2::ZERO, None, false),
            (Some(IVec2::ZERO), IVec2::ZERO, Some(None), false),
            (Some(IVec2::ZERO), IVec2::X, Some(None), true),
            (Some(IVec2::X), IVec2::X, Some(None), false),
        ]
    );
}

// A teleport moves the player at once and defers its `OutOfWorld`. The frame it is made, the
// player is reported at the target out of world, never in world there.
#[test]
fn the_player_parcel_of_a_teleport_is_reported_out_of_world() {
    #[derive(Resource)]
    struct Teleport;
    fn teleport(
        mut commands: Commands,
        mut player: Single<(Entity, &mut Transform), With<PrimaryUser>>,
    ) {
        player.1.translation = Vec3::new(24.0, 0.0, -8.0);
        commands.entity(player.0).insert(OutOfWorld::default());
        commands.remove_resource::<Teleport>();
    }
    let mut app = parcel_report_app();
    app.add_systems(Update, teleport.run_if(resource_exists::<Teleport>));
    app.world_mut()
        .spawn((PrimaryUser::default(), Transform::from_xyz(8.0, 0.0, -8.0)));
    app.update();
    app.insert_resource(Teleport);
    app.update();
    app.update();

    assert_eq!(
        app.world().resource::<ReportedParcels>().0,
        [
            (None, IVec2::ZERO, None, true),
            (Some(IVec2::ZERO), IVec2::X, None, false),
        ]
    );
}

/// An app running the realm lifecycle as the plugin does. Its player stands in the world on
/// parcel 0,0, and `target` is where the next realm change lands them.
fn realm_app(target: RealmInitialLocation) -> (App, Entity) {
    use bevy::asset::io::memory::{Dir, MemoryAssetReader};
    use ipfs::{IpfsIo, IpfsResource};

    let mut app = App::new();
    app.add_plugins((MinimalPlugins, AssetPlugin::default()))
        .insert_resource(IpfsResource {
            inner: std::sync::Arc::new(IpfsIo::new(
                false,
                Box::new(MemoryAssetReader {
                    root: Dir::default(),
                }),
                None,
                Default::default(),
                1,
                tokio::sync::mpsc::unbounded_channel().0,
            )),
        })
        .init_resource::<CurrentRealm>()
        .insert_resource(target)
        .add_systems(PostUpdate, realm_lifecycle_systems());
    setup_lifecycle(app.world_mut());
    let player = app
        .world_mut()
        .query_filtered::<Entity, With<PrimaryUser>>()
        .single(app.world())
        .unwrap();
    (app, player)
}

/// A live realm: one that lists `scenes` (a world), or none of them (a city).
fn live_realm(scenes: &[&str], spawn_parcel: Option<IVec2>) -> CurrentRealm {
    CurrentRealm {
        about_url: "https://realm.example/about".to_owned(),
        address: "https://realm.example".to_owned(),
        config: ServerConfiguration {
            scenes_urn: Some(scenes.iter().map(|urn| (*urn).to_owned()).collect()),
            ..Default::default()
        },
        spawn_parcel,
        ..Default::default()
    }
}

/// The realm becomes `realm`, and the lifecycle runs once on the change.
fn change_realm_to(app: &mut App, realm: CurrentRealm) {
    *app.world_mut().resource_mut::<CurrentRealm>() = realm;
    app.update();
}

/// Runs the app until `done`, for work that ends on another thread.
fn run_until(app: &mut App, mut done: impl FnMut(&App) -> bool) {
    for _ in 0..5000 {
        if done(app) {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
        app.update();
    }
    panic!("the app never got there");
}

/// The spawn point the player's landing names: `None` in the world, `Some(None)` on a landing
/// that names none.
fn landing_spawn_point(app: &App, player: Entity) -> Option<Option<String>> {
    app.world()
        .entity(player)
        .get::<OutOfWorld>()
        .map(|out_of_world| out_of_world.spawn_point().cloned())
}

/// Where a landing put the player; `None` when none has moved them.
fn landing_position(app: &App, player: Entity) -> Option<Vec3> {
    app.world()
        .entity(player)
        .get::<Transform>()
        .map(|transform| transform.translation)
}

fn landing_target(app: &App) -> &RealmInitialLocation {
    app.world().resource::<RealmInitialLocation>()
}

fn door() -> Option<String> {
    Some("door".to_owned())
}

#[test]
fn a_realm_change_naming_a_parcel_lands_on_it_with_its_spawn_point() {
    let (mut app, player) = realm_app(RealmInitialLocation::Parcel {
        parcel: IVec2::new(3, 4),
        spawn_point: door(),
    });

    change_realm_to(&mut app, live_realm(&[], None));

    assert_eq!(landing_spawn_point(&app, player), Some(door()));
    // the middle of parcel 3,4
    assert_eq!(
        landing_position(&app, player),
        Some(Vec3::new(56.0, 0.0, -72.0))
    );
    assert_eq!(*landing_target(&app), RealmInitialLocation::None);
}

#[test]
fn a_realm_change_to_a_city_lands_on_its_spawn_point_where_the_player_stands() {
    let (mut app, player) = realm_app(RealmInitialLocation::Base {
        spawn_point: door(),
    });

    change_realm_to(&mut app, live_realm(&[], None));

    assert_eq!(landing_spawn_point(&app, player), Some(door()));
    assert_eq!(
        landing_position(&app, player),
        Some(Vec3::new(8.0, 0.0, -8.0))
    );
    assert_eq!(*landing_target(&app), RealmInitialLocation::None);
}

#[test]
fn a_bake_keeps_the_requested_focus_far_from_a_world_spawn() {
    let (mut app, player) = realm_app(RealmInitialLocation::None);
    let location = IVec2::splat(48);
    let focus = Vec3::new(768.0, 0.0, -768.0);
    app.world_mut()
        .entity_mut(player)
        .insert(Transform::from_translation(focus));
    app.world_mut()
        .resource_mut::<ScenePointers>()
        .set_bake_clip(IVec2::splat(32), IVec2::splat(63));
    change_realm_to(
        &mut app,
        live_realm(&["urn:decentraland:entity:lobby"], Some(IVec2::ZERO)),
    );
    assert_eq!(landing_position(&app, player), Some(focus));
    let mut pointers = app.world_mut().resource_mut::<ScenePointers>();
    pointers.insert(
        location,
        PointerResult::Exists {
            hash: "lobby".into(),
            urn: None,
        },
    );
    pointers.set_all_scenes_known();
    assert!(pointers
        .crc(IVec2::splat(32), 5)
        .is_some_and(|key| key != 0));
}

#[test]
fn a_realm_change_to_a_world_lands_on_its_spawn_parcel_with_the_spawn_point() {
    let (mut app, player) = realm_app(RealmInitialLocation::Base {
        spawn_point: door(),
    });

    change_realm_to(
        &mut app,
        live_realm(&["urn:decentraland:entity:lobby"], Some(IVec2::new(5, 6))),
    );

    assert_eq!(landing_spawn_point(&app, player), Some(door()));
    // the middle of parcel 5,6
    assert_eq!(
        landing_position(&app, player),
        Some(Vec3::new(88.0, 0.0, -104.0))
    );
    assert_eq!(*landing_target(&app), RealmInitialLocation::None);
}

/// A directory of the system's temporary one, removed with this.
struct ScratchDir(std::path::PathBuf);

impl Drop for ScratchDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

// A world without a spawn parcel lands on its first scene, which is known only once read. The
// spawn point waits on the target meanwhile, and a landing that was under way before the realm
// change does not lend its own to the new realm.
#[test]
fn a_realm_change_to_a_world_without_a_spawn_parcel_names_the_spawn_point_once_its_scene_resolves()
{
    use ipfs::{EndpointConfig, IpfsResource, ServerAbout};

    // the world's one scene, on parcel 7,8, in a directory the content reads are allowed
    let dir = std::env::temp_dir().join(format!("realm-landing-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let dir = ScratchDir(dir.canonicalize().unwrap());
    let scene = serde_json::json!({
        "pointers": ["7,8"],
        "content": [],
        "metadata": { "main": "index.js", "scene": { "base": "7,8", "parcels": ["7,8"] } },
    });
    std::fs::write(dir.0.join("lobby"), scene.to_string()).unwrap();
    let path = dir.0.to_string_lossy().replace('\\', "/");
    let path = path.trim_start_matches("//?/").trim_start_matches('/');
    let urn = format!("urn:decentraland:entity:lobby?=&baseUrl=file:///{path}/");

    let (mut app, player) = realm_app(RealmInitialLocation::Base {
        spawn_point: door(),
    });
    let ipfs = app.world().resource::<IpfsResource>().clone();
    ipfs.add_allowed_file_root(dir.0.clone());
    ipfs.set_realm_about(ServerAbout {
        content: Some(EndpointConfig {
            healthy: true,
            public_url: "https://realm.example/content".to_owned(),
        }),
        ..Default::default()
    });
    app.world_mut()
        .entity_mut(player)
        .insert(OutOfWorld::at_spawn_point(Some("roof".to_owned())));

    change_realm_to(&mut app, live_realm(&[&urn], None));

    assert_eq!(landing_spawn_point(&app, player), Some(None));
    assert_eq!(
        *landing_target(&app),
        RealmInitialLocation::Base {
            spawn_point: door()
        }
    );

    run_until(&mut app, |app| {
        *landing_target(app) == RealmInitialLocation::None
    });

    assert_eq!(landing_spawn_point(&app, player), Some(door()));
    // the middle of parcel 7,8
    assert_eq!(
        landing_position(&app, player),
        Some(Vec3::new(120.0, 0.0, -136.0))
    );
}

// A teleport inside the realm made while a realm change is on its way gives up that change's
// landing for its own (`RealmInitialLocation::None`, and `OutOfWorld` with the name it asked
// for). The realm change still lands, and the landing goes on in the new realm.
#[test]
fn a_landing_under_way_keeps_its_spawn_point_through_a_realm_change_without_a_target() {
    let (mut app, player) = realm_app(RealmInitialLocation::None);
    // the middle of parcel 1,2
    let asked = Vec3::new(24.0, 0.0, -40.0);
    app.world_mut().entity_mut(player).insert((
        Transform::from_translation(asked),
        OutOfWorld::at_spawn_point(Some("roof".to_owned())),
    ));

    change_realm_to(
        &mut app,
        live_realm(&["urn:decentraland:entity:lobby"], Some(IVec2::new(5, 6))),
    );

    assert_eq!(
        landing_spawn_point(&app, player),
        Some(Some("roof".to_owned()))
    );
    assert_eq!(landing_position(&app, player), Some(asked));
}

#[test]
fn a_realm_change_without_a_target_puts_a_player_in_the_world_out_of_it() {
    let (mut app, player) = realm_app(RealmInitialLocation::None);

    change_realm_to(&mut app, live_realm(&[], None));

    assert_eq!(landing_spawn_point(&app, player), Some(None));
    assert_eq!(landing_position(&app, player), None);
}

/// `realm_app` with realm changes asked for through `ipfs::change_realm`, and its player in the
/// world of a realm that answered.
fn realm_app_taking_changes() -> (App, Entity) {
    use bevy_console::PrintConsoleLine;
    use ipfs::{world_access::WorldCommsSecret, ChangeRealmEvent, IpfsResource, ServerAbout};

    let (mut app, player) = realm_app(RealmInitialLocation::None);
    app.add_event::<LoadingEvent>()
        .add_event::<ChangeRealmEvent>()
        .add_event::<PrintConsoleLine>()
        .init_resource::<WorldCommsSecret>()
        .add_systems(Update, ipfs::change_realm);
    app.world()
        .resource::<IpfsResource>()
        .set_realm_about(ServerAbout::default());
    run_until(&mut app, |app| {
        !app.world().resource::<CurrentRealm>().about_url.is_empty()
    });
    app.world_mut().entity_mut(player).remove::<OutOfWorld>();
    (app, player)
}

/// A teleport to parcel 3,4 of `realm`, on the spawn point `door`, as `teleport_player` asks for
/// it. Returns where the realm change answers.
fn teleport_to_realm(
    app: &mut App,
    realm: String,
) -> common::rpc::RpcResultReceiver<Result<(), String>> {
    let target = RealmInitialLocation::Parcel {
        parcel: IVec2::new(3, 4),
        spawn_point: door(),
    };
    let (response, answer) = common::rpc::RpcResultSender::channel();
    app.world_mut().send_event(ipfs::ChangeRealmEvent::Request {
        target,
        new_realm: realm,
        content_server_override: None,
        response,
        report: false,
    });
    answer
}

// A realm change that fails keeps the player in the realm they are in, and gives up the landing
// it was to make: the next realm change does not land on its parcel or its spawn point.
#[test]
fn a_realm_change_that_fails_leaves_no_landing_for_the_next_one() {
    let (mut app, player) = realm_app_taking_changes();

    // a realm that does not answer: nothing listens on this port
    let closed = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap();
    let mut answer = teleport_to_realm(&mut app, format!("http://{closed}"));
    run_until(&mut app, |_| matches!(answer.try_recv(), Ok(Err(_))));
    assert_eq!(*landing_target(&app), RealmInitialLocation::None);
    assert_eq!(landing_spawn_point(&app, player), None);
    assert_eq!(landing_position(&app, player), None);

    change_realm_to(&mut app, live_realm(&[], None));

    assert_eq!(landing_spawn_point(&app, player), Some(None));
    assert_eq!(landing_position(&app, player), None);
}

// A scene preview refuses every realm change, and gives up the landing as a change that failed
// does.
#[test]
fn a_realm_change_refused_in_a_preview_leaves_no_landing_for_the_next_one() {
    let (mut app, player) = realm_app_taking_changes();
    app.world_mut().resource_mut::<PreviewMode>().is_preview = true;

    let mut answer = teleport_to_realm(&mut app, "mana.dcl.eth".to_owned());
    app.update();

    assert!(matches!(answer.try_recv(), Ok(Err(_))));
    assert_eq!(*landing_target(&app), RealmInitialLocation::None);
    assert_eq!(landing_spawn_point(&app, player), None);

    change_realm_to(&mut app, live_realm(&[], None));

    assert_eq!(landing_spawn_point(&app, player), Some(None));
    assert_eq!(landing_position(&app, player), None);
}

#[test]
fn an_unresolved_parcel_is_unknown_until_its_pointer_resolves() {
    let mut pointers = ScenePointers::default();
    pointers.set_realm(IVec2::splat(-10), IVec2::splat(10));

    assert_eq!(pointers.occupancy(IVec2::new(0, 0)), Occupancy::Unknown);
    pointers.insert(IVec2::new(0, 0), PointerResult::Nothing);
    assert_eq!(pointers.occupancy(IVec2::new(0, 0)), Occupancy::Empty);
    // outside the realm
    assert_eq!(pointers.occupancy(IVec2::new(20, 0)), Occupancy::Empty);
}

/// Holds a stub content server's scene list back until opened.
#[derive(Clone, Default)]
struct ListGate(std::sync::Arc<(std::sync::Mutex<bool>, std::sync::Condvar)>);

impl ListGate {
    fn open() -> Self {
        let gate = Self::default();
        gate.release();
        gate
    }

    fn release(&self) {
        *self.0 .0.lock().unwrap() = true;
        self.0 .1.notify_all();
    }

    fn wait(&self) {
        let open = self.0 .0.lock().unwrap();
        drop(self.0 .1.wait_while(open, |open| !*open).unwrap());
    }
}

/// The requests a stub content server has seen: the request line and the body.
type Seen = std::sync::Arc<std::sync::Mutex<Vec<(String, String)>>>;

/// A content server on loopback answering `GET <content>/entities/active/scenes` with `scenes`
/// once `gate` opens (`Err` names the status of a refusal: a 404 from a content server without
/// the route, a 503 from one that may miss scenes) and `POST
/// <content>/entities/active` with `entities` once `entities_gate` opens, each connection on its
/// own thread. Returns its content URL and the requests it has seen.
fn stub_content_server(
    scenes: Result<serde_json::Value, &'static str>,
    entities: serde_json::Value,
    gate: ListGate,
    entities_gate: ListGate,
) -> (String, Seen) {
    use std::io::{BufRead, BufReader, Read, Write};

    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/content", listener.local_addr().unwrap());
    let seen = Seen::default();
    let log = seen.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { return };
            let (scenes, entities, gate, entities_gate, log) = (
                scenes.clone(),
                entities.clone(),
                gate.clone(),
                entities_gate.clone(),
                log.clone(),
            );
            std::thread::spawn(move || {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut request_line = String::new();
                if reader.read_line(&mut request_line).is_err() {
                    return;
                }
                let mut length = 0;
                loop {
                    let mut header = String::new();
                    if reader.read_line(&mut header).is_err() || header.trim().is_empty() {
                        break;
                    }
                    if let Some((name, value)) = header.split_once(':') {
                        if name.eq_ignore_ascii_case("content-length") {
                            length = value.trim().parse().unwrap_or(0);
                        }
                    }
                }
                let mut request_body = vec![0; length];
                let _ = reader.read_exact(&mut request_body);
                let request_line = request_line.trim().to_owned();
                log.lock().unwrap().push((
                    request_line.clone(),
                    String::from_utf8_lossy(&request_body).into_owned(),
                ));
                let (status, body) =
                    if request_line.starts_with("GET /content/entities/active/scenes ") {
                        gate.wait();
                        match &scenes {
                            Ok(scenes) => ("200 OK", scenes.to_string()),
                            Err(status) => (*status, "Refused".to_owned()),
                        }
                    } else if request_line.starts_with("POST /content/entities/active ") {
                        entities_gate.wait();
                        ("200 OK", entities.to_string())
                    } else {
                        ("404 Not Found", "Not found".to_owned())
                    };
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
            });
        }
    });
    (url, seen)
}

/// The pointers of every `POST <content>/entities/active` a stub content server has seen.
fn pointer_requests(seen: &Seen) -> Vec<serde_json::Value> {
    seen.lock()
        .unwrap()
        .iter()
        .filter(|(line, _)| line.starts_with("POST /content/entities/active "))
        .map(|(_, body)| {
            serde_json::from_str::<serde_json::Value>(body).unwrap()["pointers"].clone()
        })
        .collect()
}

fn asked_for_the_list(seen: &Seen) -> bool {
    seen.lock()
        .unwrap()
        .iter()
        .any(|(line, _)| line.starts_with("GET /content/entities/active/scenes "))
}

/// A city of 61x61 parcels whose content server is `content`.
fn city_realm_app(content: String) -> App {
    let (mut app, _) = realm_app(RealmInitialLocation::None);
    enter_city(&mut app, content, "https://realm.example");
    app
}

/// The realm becomes the city at `address`, whose content server is `content`.
fn enter_city(app: &mut App, content: String, address: &str) {
    use ipfs::{EndpointConfig, IpfsResource, ServerAbout};

    app.world()
        .resource::<IpfsResource>()
        .clone()
        .set_realm_about(ServerAbout {
            content: Some(EndpointConfig {
                healthy: true,
                public_url: content,
            }),
            ..Default::default()
        });
    change_realm_to(
        app,
        CurrentRealm {
            about_url: format!("{address}/about"),
            address: address.to_owned(),
            config: ServerConfiguration {
                map: Some(common::structs::MapData {
                    sizes: vec![common::structs::Region {
                        left: 0,
                        right: 60,
                        top: 60,
                        bottom: 0,
                    }],
                    ..Default::default()
                }),
                ..Default::default()
            },
            ..Default::default()
        },
    );
}

fn pointer(app: &App, parcel: IVec2) -> Option<PointerResult> {
    app.world().resource::<ScenePointers>().get(parcel).cloned()
}

fn the_scene() -> PointerResult {
    PointerResult::Exists {
        hash: "bafyscene".to_owned(),
        urn: None,
    }
}

/// The scene on parcels 0,0 and 0,1 (base 0,0) as `POST /entities/active` answers it.
fn the_scene_entity() -> serde_json::Value {
    serde_json::json!([{
        "id": "bafyscene",
        "type": "scene",
        "pointers": ["0,0", "0,1"],
        "content": [],
        "metadata": { "main": "index.js", "scene": { "base": "0,0", "parcels": ["0,0", "0,1"] } },
    }])
}

/// The realm's scene list: the scene the player stands in and one far from them.
fn the_scene_list() -> serde_json::Value {
    serde_json::json!([
        { "id": "bafyscene", "pointers": ["0,0", "0,1"], "timestamp": 1, "base": "0,0" },
        { "id": "bafyfar", "pointers": ["50,50"], "timestamp": 2, "base": null },
    ])
}

// A realm whose content server lists its active scenes places every one of them, wherever it is,
// with its base, and every parcel none covers is empty: none is left to resolve by range.
#[test]
fn a_city_listing_its_active_scenes_places_them_all_at_once() {
    let far = IVec2::new(50, 50);
    let (content, seen) = stub_content_server(
        Ok(the_scene_list()),
        the_scene_entity(),
        ListGate::open(),
        ListGate::open(),
    );
    let mut app = city_realm_app(content);

    run_until(&mut app, |app| pointer(app, far).is_some());

    assert_eq!(
        pointer(&app, far),
        Some(PointerResult::Exists {
            hash: "bafyfar".to_owned(),
            urn: None,
        })
    );
    assert_eq!(pointer(&app, IVec2::new(0, 1)), Some(the_scene()));
    assert_eq!(
        pointer(&app, IVec2::new(40, 40)),
        Some(PointerResult::Nothing)
    );
    let pointers = app.world().resource::<ScenePointers>();
    assert_eq!(pointers.base("bafyscene"), Some(IVec2::ZERO));
    assert_eq!(pointers.base("bafyfar"), None);
    assert!(asked_for_the_list(&seen));
    // at most the player's own parcel was asked for on its own
    for pointers in pointer_requests(&seen) {
        assert_eq!(pointers, serde_json::json!(["0,0"]));
    }
}

// Until the list answers, the parcel the player starts or lands in resolves on its own, so their
// scene loads without waiting for the whole realm; the rest waits for the list.
#[test]
fn a_city_awaiting_its_scene_list_resolves_the_players_parcel_first() {
    let gate = ListGate::default();
    let (content, seen) = stub_content_server(
        Ok(the_scene_list()),
        the_scene_entity(),
        gate.clone(),
        ListGate::open(),
    );
    let mut app = city_realm_app(content);

    run_until(&mut app, |app| pointer(app, IVec2::ZERO).is_some());

    assert_eq!(pointer(&app, IVec2::ZERO), Some(the_scene()));
    // in load range, but not the player's parcel
    assert_eq!(pointer(&app, IVec2::X), None);
    assert_eq!(pointer_requests(&seen), [serde_json::json!(["0,0"])]);

    gate.release();
    run_until(&mut app, |app| pointer(app, IVec2::new(50, 50)).is_some());
    assert_eq!(pointer(&app, IVec2::X), Some(PointerResult::Nothing));
    assert_eq!(pointer_requests(&seen).len(), 1);
}

// A content server without the list (no route, a node that may miss scenes, or an empty list)
// resolves parcels around the player as before, and leaves the rest unknown.
#[test]
fn a_city_without_the_active_scene_list_resolves_parcels_by_range() {
    for scenes in [
        Err("404 Not Found"),
        Err("503 Service Unavailable"),
        Ok(serde_json::json!([])),
    ] {
        let case = format!("{scenes:?}");
        let (content, seen) = stub_content_server(
            scenes,
            the_scene_entity(),
            ListGate::open(),
            ListGate::open(),
        );
        let mut app = city_realm_app(content);

        // a parcel in load range beyond the player's own: the range resolves once the list is refused
        run_until(&mut app, |app| pointer(app, IVec2::X).is_some());

        assert_eq!(
            pointer(&app, IVec2::X),
            Some(PointerResult::Nothing),
            "{case}"
        );
        assert_eq!(pointer(&app, IVec2::new(0, 1)), Some(the_scene()), "{case}");
        assert_eq!(
            app.world().resource::<ScenePointers>().base("bafyscene"),
            Some(IVec2::ZERO),
            "{case}"
        );
        assert_eq!(pointer(&app, IVec2::new(50, 50)), None, "{case}");
        assert!(asked_for_the_list(&seen), "{case}");
    }
}

// A wider radius with the player standing still (a ring setting raised, with no imposters reaching
// further) lists the parcels again: the new outer parcels resolve without a parcel change.
#[test]
fn a_wider_radius_resolves_the_new_parcels_with_the_player_standing_still() {
    let (content, _) = stub_content_server(
        Err("404 Not Found"),
        the_scene_entity(),
        ListGate::open(),
        ListGate::open(),
    );
    let mut app = city_realm_app(content);
    run_until(&mut app, |app| pointer(app, IVec2::X).is_some());
    // past the fixture's radius (the live keep ring, about 68 m): 10 parcels is 160 m
    let outer = IVec2::new(10, 0);
    for _ in 0..20 {
        std::thread::sleep(std::time::Duration::from_millis(1));
        app.update();
    }
    assert_eq!(pointer(&app, outer), None);

    app.world_mut().resource_mut::<SceneLoadDistance>().ring = 250.0;
    run_until(&mut app, |app| pointer(app, outer).is_some());
    assert_eq!(pointer(&app, outer), Some(PointerResult::Nothing));
}

/// Puts the player at the centre of `parcel`.
fn move_player_to(app: &mut App, parcel: IVec2) {
    let player = app
        .world_mut()
        .query_filtered::<Entity, With<PrimaryUser>>()
        .single(app.world())
        .unwrap();
    app.world_mut()
        .entity_mut(player)
        .insert(GlobalTransform::from_translation(Vec3::new(
            (parcel.x as f32 + 0.5) * 16.0,
            0.0,
            (parcel.y as f32 + 0.5) * -16.0,
        )));
}

// A realm change while the list is pending drops it: the new realm's list is asked for and placed,
// and the old one never lands in the new realm.
#[test]
fn a_realm_change_while_the_scene_list_is_pending_drops_it() {
    let far = IVec2::new(50, 50);
    let old_gate = ListGate::default();
    let (old_content, _) = stub_content_server(
        Ok(the_scene_list()),
        the_scene_entity(),
        old_gate.clone(),
        ListGate::open(),
    );
    let mut app = city_realm_app(old_content);
    run_until(&mut app, |app| pointer(app, IVec2::ZERO).is_some());

    let (new_content, seen) = stub_content_server(
        Ok(serde_json::json!([
            { "id": "bafyother", "pointers": ["50,50"], "timestamp": 3, "base": "50,50" },
        ])),
        the_scene_entity(),
        ListGate::open(),
        ListGate::open(),
    );
    enter_city(&mut app, new_content, "https://other.example");
    old_gate.release();
    run_until(&mut app, |app| pointer(app, far).is_some());

    assert_eq!(
        pointer(&app, far),
        Some(PointerResult::Exists {
            hash: "bafyother".to_owned(),
            urn: None,
        })
    );
    assert!(asked_for_the_list(&seen));
}

// The list landing while the player's own parcel is still being resolved places every scene; the
// parcel's own answer, when it comes, is applied over it (here a newer deployment of the scene),
// and nothing more is asked for.
#[test]
fn the_scene_list_landing_while_the_players_parcel_is_resolving_keeps_both_answers() {
    let far = IVec2::new(50, 50);
    let entities_gate = ListGate::default();
    let mut newer = the_scene_entity();
    newer[0]["id"] = "bafynewer".into();
    let (content, seen) = stub_content_server(
        Ok(the_scene_list()),
        newer,
        ListGate::open(),
        entities_gate.clone(),
    );
    let mut app = city_realm_app(content);

    run_until(&mut app, |app| pointer(app, far).is_some());
    assert_eq!(pointer(&app, IVec2::ZERO), Some(the_scene()));

    entities_gate.release();
    let newer = PointerResult::Exists {
        hash: "bafynewer".to_owned(),
        urn: None,
    };
    run_until(&mut app, |app| {
        pointer(app, IVec2::ZERO) == Some(newer.clone())
    });
    assert_eq!(pointer(&app, IVec2::new(0, 1)), Some(newer));
    assert_eq!(pointer(&app, IVec2::X), Some(PointerResult::Nothing));
    assert_eq!(
        pointer(&app, far),
        Some(PointerResult::Exists {
            hash: "bafyfar".to_owned(),
            urn: None,
        })
    );
    assert_eq!(pointer_requests(&seen), [serde_json::json!(["0,0"])]);
}

// The list failing while the player's own parcel is still being resolved resolves the range once
// that answer is in.
#[test]
fn the_scene_list_failing_while_the_players_parcel_is_resolving_falls_back_to_the_range() {
    let entities_gate = ListGate::default();
    let (content, seen) = stub_content_server(
        Err("503 Service Unavailable"),
        the_scene_entity(),
        ListGate::open(),
        entities_gate.clone(),
    );
    let mut app = city_realm_app(content);
    run_until(&mut app, |_| asked_for_the_list(&seen));
    for _ in 0..20 {
        std::thread::sleep(std::time::Duration::from_millis(1));
        app.update();
    }
    assert_eq!(pointer(&app, IVec2::ZERO), None);

    entities_gate.release();
    run_until(&mut app, |app| pointer(app, IVec2::X).is_some());
    assert_eq!(pointer(&app, IVec2::X), Some(PointerResult::Nothing));
    assert_eq!(pointer(&app, IVec2::new(0, 1)), Some(the_scene()));
}

// A player who moves while the list is pending has their new parcel resolved on its own too, and
// nothing around it; the list then places the rest.
#[test]
fn a_player_moving_while_the_scene_list_is_pending_resolves_their_new_parcel() {
    let far = IVec2::new(50, 50);
    let moved_to = IVec2::new(30, 30);
    let gate = ListGate::default();
    let (content, seen) = stub_content_server(
        Ok(the_scene_list()),
        the_scene_entity(),
        gate.clone(),
        ListGate::open(),
    );
    let mut app = city_realm_app(content);
    run_until(&mut app, |app| pointer(app, IVec2::ZERO).is_some());

    move_player_to(&mut app, moved_to);
    run_until(&mut app, |app| pointer(app, moved_to).is_some());
    assert_eq!(pointer(&app, moved_to), Some(PointerResult::Nothing));
    assert_eq!(pointer(&app, moved_to + IVec2::X), None);
    assert_eq!(
        pointer_requests(&seen),
        [serde_json::json!(["0,0"]), serde_json::json!(["30,30"])]
    );

    gate.release();
    run_until(&mut app, |app| pointer(app, far).is_some());
    assert_eq!(
        pointer(&app, moved_to + IVec2::X),
        Some(PointerResult::Nothing)
    );
    assert_eq!(pointer_requests(&seen).len(), 2);
}

// A run that loads nothing by distance (an orchestrated server: its scenes come from its
// orchestrator) never asks for the list; the player's own parcel still resolves.
#[test]
fn a_run_loading_nothing_by_distance_does_not_ask_for_the_scene_list() {
    let (content, seen) = stub_content_server(
        Ok(the_scene_list()),
        the_scene_entity(),
        ListGate::open(),
        ListGate::open(),
    );
    let (mut app, _) = realm_app(RealmInitialLocation::None);
    app.insert_resource(load_distance(-1.0, 0.0));
    enter_city(&mut app, content, "https://realm.example");

    run_until(&mut app, |app| pointer(app, IVec2::ZERO).is_some());
    for _ in 0..20 {
        std::thread::sleep(std::time::Duration::from_millis(1));
        app.update();
    }
    assert!(!asked_for_the_list(&seen));
    assert!(matches!(
        *app.world().resource::<SceneList>(),
        SceneList::NotAsked("nothing loads by distance")
    ));
    assert_eq!(pointer(&app, IVec2::X), None);
}

// The list can be a few seconds old: a parcel resolved on its own before it lands keeps that
// answer (here a newer deployment of the scene), and the list places the rest.
#[test]
fn the_scene_list_does_not_overwrite_a_parcel_resolved_before_it() {
    let far = IVec2::new(50, 50);
    let gate = ListGate::default();
    let mut newer = the_scene_entity();
    newer[0]["id"] = "bafynewer".into();
    let (content, _) =
        stub_content_server(Ok(the_scene_list()), newer, gate.clone(), ListGate::open());
    let mut app = city_realm_app(content);
    let newer = PointerResult::Exists {
        hash: "bafynewer".to_owned(),
        urn: None,
    };
    run_until(&mut app, |app| pointer(app, IVec2::ZERO).is_some());
    assert_eq!(pointer(&app, IVec2::ZERO), Some(newer.clone()));

    gate.release();
    run_until(&mut app, |app| pointer(app, far).is_some());
    assert_eq!(pointer(&app, IVec2::ZERO), Some(newer.clone()));
    assert_eq!(pointer(&app, IVec2::new(0, 1)), Some(newer));
    assert_eq!(pointer(&app, IVec2::X), Some(PointerResult::Nothing));
}

#[test]
fn a_system_scene_keeps_its_storage_by_realm_and_other_scenes_keep_theirs() {
    let source = |pid: &str, super_user: bool, realm: Option<&str>| PortableSource {
        realm_name: realm.map(str::to_owned),
        ..PortableSource::new(pid.to_owned(), None, None, super_user)
    };
    let root = |source: &PortableSource| storage_root(Some(source), || unreachable!());

    let bridge = root(&source("urn:one", true, Some("BevyExplorerUI")));
    assert_eq!(bridge, "system-scene.BevyExplorerUI");
    assert_eq!(
        bridge,
        root(&source("urn:two", true, Some("BevyExplorerUI")))
    );
    assert_eq!(
        root(&source("urn:one", true, Some("tortilla.dcl.eth"))),
        "system-scene.tortilla.dcl.eth"
    );
    assert_eq!(
        root(&source("urn:one", true, Some("ui/next"))),
        "system-scene.ui%2Fnext"
    );
    assert_eq!(root(&source("urn:one", true, None)), "urn:one");
    assert_eq!(root(&source("urn:one", true, Some(""))), "urn:one");
    assert_eq!(
        root(&source("urn:one", false, Some("BevyExplorerUI"))),
        "urn:one"
    );
    assert_eq!(
        storage_root(None, || "https://realm/about:1:2".to_owned()),
        "https://realm/about:1:2"
    );
}

fn pointers_with(scenes: &[(&str, &[(i32, i32)])]) -> ScenePointers {
    let mut pointers = ScenePointers::default();
    pointers.set_realm(IVec2::ZERO, IVec2::splat(7));
    for (hash, parcels) in scenes {
        for &(x, y) in *parcels {
            pointers.insert(
                IVec2::new(x, y),
                PointerResult::Exists {
                    hash: (*hash).to_owned(),
                    urn: None,
                },
            );
        }
    }
    pointers.set_all_scenes_known();
    pointers
}

/// Parcels which sit at the same slots, in another order, at different levels: a key that is
/// linear in its children gives both the same weight, and the scene cancels out of the tile.
#[test]
fn redeploying_a_scene_changes_every_tile_over_it() {
    for parcels in [
        &[(1, 0), (2, 0)][..],
        &[(1, 1), (2, 1), (1, 2), (2, 2)],
        &[(0, 1), (0, 2)],
    ] {
        let mut old = pointers_with(&[("old", parcels)]);
        let mut new = pointers_with(&[("new", parcels)]);
        for level in 0..=3 {
            let (x, y) = parcels[0];
            let parcel = IVec2::new(x, y);
            let key = old.crc(parcel, level).unwrap();
            assert_ne!(key, 0, "{parcels:?} at level {level}");
            assert_ne!(
                Some(key),
                new.crc(parcel, level),
                "{parcels:?} at level {level}"
            );
        }
    }
}

#[test]
fn a_late_parcel_answer_changes_cached_imposter_keys() {
    let mut pointers = pointers_with(&[("old", &[(1, 2)])]);
    let parcel = IVec2::new(1, 2);
    for hash in [Some("updated"), None, Some("new")] {
        let before = pointers.crc(parcel, 3).unwrap();
        pointers.insert(
            parcel,
            hash.map_or(PointerResult::Nothing, |hash| PointerResult::Exists {
                hash: hash.to_owned(),
                urn: None,
            }),
        );
        assert_ne!(pointers.crc(parcel, 3), Some(before));
        assert_eq!(pointers.crc(parcel, 0), Some(hash.map_or(0, scene_key)));
    }
}

#[test]
fn expanding_the_realm_moves_cached_tile_origins() {
    let mut pointers = pointers_with(&[("old", &[(0, 0)])]);
    let old = pointers.crc(IVec2::ZERO, 1);
    let parcel = IVec2::new(-2, 0);
    pointers.insert(
        parcel,
        PointerResult::Exists {
            hash: "new".to_owned(),
            urn: None,
        },
    );
    assert_ne!(pointers.crc(parcel, 1), old);
    assert_eq!(pointers.crc(IVec2::ZERO, 1), old);
}

#[test]
fn swapping_two_scenes_changes_the_tile() {
    let mut a = pointers_with(&[("one", &[(1, 0)]), ("two", &[(2, 0)])]);
    let mut b = pointers_with(&[("two", &[(1, 0)]), ("one", &[(2, 0)])]);
    assert_ne!(a.crc(IVec2::ZERO, 2), b.crc(IVec2::ZERO, 2));
}

#[test]
fn a_tile_without_scenes_has_key_0() {
    let mut pointers = pointers_with(&[("scene", &[(0, 0)])]);
    for level in 0..=2 {
        assert_eq!(pointers.crc(IVec2::splat(4), level), Some(0));
    }
    assert_ne!(pointers.crc(IVec2::ZERO, 3), Some(0));
}

/// A realm with nothing inside the bake clip is told from one that has not loaded.
#[test]
fn a_bake_clip_outside_the_realm_is_empty_once_that_is_known() {
    let clip = (IVec2::splat(32), IVec2::splat(63));
    let unbounded = (IVec2::MAX, IVec2::MIN);
    let mut pointers = ScenePointers::default();
    pointers.set_bake_clip(clip.0, clip.1);
    assert!(!pointers.bake_clip_is_empty(), "no realm yet");

    pointers.set_realm(IVec2::ZERO, IVec2::splat(2));
    assert!(pointers.bake_clip_is_empty(), "outside the realm's map");
    assert_eq!(pointers.crc(clip.0, 5), Some(0));

    pointers.set_realm(IVec2::ZERO, IVec2::splat(40));
    assert!(!pointers.bake_clip_is_empty(), "partly inside it");

    // a world whose about has no map is bounded by its scenes
    pointers.set_realm(unbounded.0, unbounded.1);
    let scene = PointerResult::Exists {
        hash: "scene".to_owned(),
        urn: None,
    };
    pointers.insert(IVec2::ZERO, scene);
    assert!(
        !pointers.bake_clip_is_empty(),
        "its scenes are still placed"
    );
    pointers.set_all_scenes_known();
    assert!(pointers.bake_clip_is_empty(), "none of them is in the clip");
    assert!(pointers.bake_is_resolved());
    assert_eq!(pointers.scene_parcels("scene").count(), 0);
    pointers.set_realm(clip.0, clip.1);
    assert!(!pointers.bake_is_resolved(), "new realm still loading");
    for parcel in [clip.0, clip.1, IVec2::ZERO] {
        pointers.insert(
            parcel,
            PointerResult::Exists {
                hash: "scene".to_owned(),
                urn: None,
            },
        );
    }
    let parcels = pointers.scene_parcels("scene").collect::<HashSet<_>>();
    assert_eq!(parcels, HashSet::from_iter([clip.0, clip.1]));
}
