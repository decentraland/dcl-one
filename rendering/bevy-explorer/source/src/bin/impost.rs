//! Windowless imposter baker: bakes the imposter tiles around a parcel that the local cache and the
//! imposter store do not have, and exits once none is missing. Tiles land in the engine's cache, as
//! a client's own do, and with `--zip-output` also as the archives an imposter store serves.
//!
//! The Catalyst's bake queue runs it for one tile at a time
//! (`services/catalyst/explore/src/imposters/bake.rs`), with `--expect-key` naming the key a
//! client asked for: when the realm's scenes there give another, it exits with
//! [`STALE_KEY_EXIT`] before anything is kept. A tile that holds a scene that failed says so in its
//! spec.
//!
//! Built without the default features, so without the multiplayer transports, beside the scene
//! host it runs scenes in:
//!
//! ```text
//! cargo build --no-default-features --features impost --bin impost
//! cargo build -p dcl_deno_ipc
//! ```

use std::{path::PathBuf, str::FromStr};

use bevy::prelude::*;
use clap::Parser;
use common::{
    base_domain::{set_services, Service},
    structs::{
        AppConfig, AppError, CurrentRealm, GraphicsSettings, IVec2Arg, Landing, OutOfWorld,
        PrimaryUser, SceneImposterBake, SceneLoadDistance, UNCAPPED_FPS,
    },
};
use dcl_deno_ipc::init_capture_runtime;
use imposters::{
    bake_scene::ImposterBakeList,
    imposter_spec::{
        complete_archive, zip_path, Archive, BAKE_VERSION, MAX_LEVEL, REALM_UNAVAILABLE_EXIT,
        STALE_KEY_EXIT,
    },
    render::{RetryImposter, SceneImposter},
    DclImposterPlugin,
};
use scene_runner::initialize_scene::{ScenePointers, PARCEL_SIZE};
use webgpu_build::{
    headless::setup_runtime_entities,
    offline_app::{deny_scene_requests, offline_app_with_comms},
};

#[derive(Parser)]
struct Args {
    /// The realm whose scenes are baked.
    #[arg(long)]
    server: String,
    /// The catalyst root content is read from; the realm's own by default.
    #[arg(long)]
    content_server: Option<String>,
    /// The parcel the bake is centred on.
    #[arg(long, default_value = "0,0", allow_hyphen_values = true, value_parser = parse_parcel)]
    location: IVec2,
    /// Bake only within this many parcels of the location, taking everything past it as empty;
    /// the whole realm by default. Only a tile that lies wholly inside gets the key clients ask
    /// for.
    #[arg(long)]
    range: Option<u16>,
    /// The largest tile level, of 2^level parcels a side.
    #[arg(long, default_value_t = MAX_LEVEL, value_parser = clap::value_parser!(u8).range(..=i64::from(MAX_LEVEL)))]
    levels: u8,
    /// How many scenes may run at once.
    #[arg(long)]
    threads: Option<usize>,
    /// Bake what the local cache lacks without asking the imposter store for it.
    #[arg(long)]
    no_download: bool,
    /// The imposter store to download tiles from; the default store by default.
    #[arg(long, value_name = "url")]
    imposter_source: Option<String>,
    /// `VERSION/LEVEL/X,Y=KEY`, as in the tile's store path (the key in hex): the archive a
    /// store asked for. The bake is clipped to that tile (in place of `--range`'s square), so no
    /// tile around it is asked for under a key its clipped scenes would give. Exits with
    /// [`STALE_KEY_EXIT`] when this build writes another version or the realm's scenes give the
    /// tile another key.
    #[arg(long, value_name = "VERSION/LEVEL/X,Y=KEY", allow_hyphen_values = true)]
    expect_key: Option<ExpectedKey>,
    /// Also write the baked tiles here as a store's archives.
    #[arg(long)]
    zip_output: Option<PathBuf>,
}

/// The services a bake must never reach: comms, accounts and the chain, and the feature flags,
/// which would change what is baked from one day to the next. What is left serves the realm and
/// its content. Nothing here is expected to call them; these addresses answer nobody if it does.
const DISABLED_SERVICES: [(Service, &str); 11] = [
    (Service::CommsGatekeeper, "http://127.0.0.1:9"),
    (Service::PreviewGatekeeper, "http://127.0.0.1:9"),
    (Service::AuthApi, "http://127.0.0.1:9"),
    (Service::AuthPage, "http://127.0.0.1:9"),
    (Service::Storage, "http://127.0.0.1:9"),
    (Service::Credits, "http://127.0.0.1:9"),
    (Service::SocialApi, "http://127.0.0.1:9"),
    (Service::FeatureFlags, "http://127.0.0.1:9"),
    (Service::EthereumRpc, "ws://127.0.0.1:9"),
    (Service::SocialRpc, "ws://127.0.0.1:9"),
    (Service::PulseServer, "127.0.0.1:9"),
];

#[derive(Resource, Clone, Debug, PartialEq)]
struct ExpectedKey(Archive);

impl ExpectedKey {
    fn level(&self) -> usize {
        self.0.level.into()
    }

    fn parcel(&self) -> IVec2 {
        IVec2::new(self.0.x, self.0.y)
    }
}

impl FromStr for ExpectedKey {
    type Err = String;

    fn from_str(arg: &str) -> Result<Self, Self::Err> {
        Archive::from_expect_arg(arg)
            .map(Self)
            .ok_or_else(|| format!("{arg:?} names no tile as VERSION/LEVEL/X,Y=KEY"))
    }
}

fn parse_parcel(parcel: &str) -> Result<IVec2, String> {
    parcel
        .parse::<IVec2Arg>()
        .map(|parcel| parcel.0)
        .map_err(|e| e.to_string())
}

fn bake_distances(levels: u8, range: Option<u16>) -> Vec<f32> {
    // Both tile selection and per-parcel scene resolution use a radius.
    // Reach the corners of the square that set_bake_clip limits them to.
    let radius = range.map_or(f32::MAX, |r| {
        Vec2::splat(f32::from(r) * PARCEL_SIZE).length()
    });
    std::iter::repeat_n(0.0, usize::from(levels))
        .chain([radius])
        .collect()
}

fn main() -> AppExit {
    let args = Args::parse();

    if let Some(expected) = &args.expect_key {
        if expected.0.version != BAKE_VERSION {
            eprintln!(
                "impost: v{} archives were asked for; this build writes v{BAKE_VERSION}",
                expected.0.version
            );
            return AppExit::from_code(STALE_KEY_EXIT);
        }
    }
    if let Some(expected) = args
        .expect_key
        .as_ref()
        .filter(|e| e.level() > usize::from(args.levels))
    {
        eprintln!(
            "impost: a level {} tile was asked for, above --levels {}",
            expected.level(),
            args.levels
        );
        return AppExit::error();
    }
    if let Some(source) = &args.imposter_source {
        imposters::imposter_spec::set_source(source);
    }

    if let Err(error) = set_services(DISABLED_SERVICES) {
        eprintln!("impost: {error}");
        return AppExit::error();
    }
    // As the satellite capture does: a confined host that compiles the interpreter before any
    // scene starts, so a runtime that cannot run scenes fails the bake, not each scene.
    if let Err(error) = init_capture_runtime() {
        eprintln!("impost: failed to start the scene runtime: {error:#}");
        return AppExit::error();
    }

    let mut config = AppConfig {
        home_location: Some(args.location),
        graphics: GraphicsSettings {
            vsync: false,
            log_fps: false,
            fps_target: UNCAPPED_FPS,
            ..default()
        },
        // scenes load only to be baked, never by position
        scene_load_distance: -1.0,
        scene_unload_extra_distance: 0.0,
        scene_imposter_bake: SceneImposterBake::FullSpeed,
        // one ring of the largest tiles; the smaller ones are baked as their ingredients
        scene_imposter_distances: bake_distances(
            args.levels,
            args.range.filter(|_| args.expect_key.is_none()),
        ),
        ..default()
    };
    if let Some(threads) = args.threads {
        config.scene_threads = threads;
    }
    deny_scene_requests(&mut config);
    let imposter_range = config.imposter_range();

    let mut app = offline_app_with_comms(
        config,
        &args.server,
        args.content_server,
        comms::LocalSceneCommsPlugin,
    );
    // A World must not move the player away from the camera at --location.
    // Only deployed scene files can contribute to a reproducible bake.
    app.insert_resource(ipfs::RealmInitialLocation::None);
    app.world()
        .resource::<ipfs::IpfsResource>()
        .require_scene_content_map();
    // the scene runtime's systems need the collectibles, and those the audio assets; tweens place
    // what a scene moves with them, as the client's own bakes do; image processing decodes the
    // models and textures the loaders can't
    app.add_plugins((
        bevy_kira_audio::AudioPlugin,
        collectibles::CollectiblesPlugin,
        tween::TweenPlugin,
        image_processing::ImageProcessingPlugin,
    ));
    app.world_mut()
        .resource_mut::<SceneLoadDistance>()
        .load_imposter = imposter_range;
    let expected_archive =
        args.expect_key
            .as_ref()
            .zip(args.zip_output.as_ref())
            .map(|(expected, output)| {
                let path = zip_path(
                    Some(output.as_path()),
                    expected.parcel(),
                    expected.level(),
                    Some(expected.0.key),
                );
                (path, expected.clone())
            });
    app.insert_resource(DclImposterPlugin {
        zip_output: args.zip_output,
        download: !args.no_download,
        asked: (args.expect_key.as_ref()).map(|expected| (expected.parcel(), expected.level())),
    });
    app.insert_resource(ExpectedArchive(expected_archive));
    if let Some(expected) = &args.expect_key {
        let last = expected.parcel() + IVec2::splat((1 << expected.level()) - 1);
        app.world_mut()
            .resource_mut::<ScenePointers>()
            .set_bake_clip(expected.parcel(), last);
    } else if let Some(range) = args.range {
        let range = IVec2::splat(range.into());
        app.world_mut()
            .resource_mut::<ScenePointers>()
            .set_bake_clip(args.location - range, args.location + range);
    }
    app.add_systems(
        Startup,
        (setup_runtime_entities, hold_bake_position)
            .chain()
            .in_set(common::sets::SetupSets::Init),
    )
    .add_systems(PreUpdate, exit_when_done);
    if let Some(expected) = args.expect_key {
        app.insert_resource(expected)
            .add_systems(PreUpdate, exit_when_stale.before(exit_when_done));
    }
    app.run()
}

/// A scene can choose its own spawn even when the World has no spawn.
/// Start the fake player with a landing that keeps it at the camera.
fn hold_bake_position(
    mut commands: Commands,
    player: Single<(Entity, &Transform), With<PrimaryUser>>,
) {
    let (entity, transform) = player.into_inner();
    commands.entity(entity).try_insert(OutOfWorld {
        landing: Landing::Stay(transform.translation),
    });
}

/// With `--expect-key` and `--zip-output`: the archive the run is for, written once it is baked.
#[derive(Resource)]
struct ExpectedArchive(Option<(PathBuf, ExpectedKey)>);

/// Whether the realm has enough scene information to compute tile keys.
fn resolved(realm: &CurrentRealm, pointers: &ScenePointers) -> bool {
    realm.connected && !realm.address.is_empty() && pointers.bake_is_resolved()
}

/// A late parcel answer can replace a listed scene while the baker runs.
/// Stop waiting for the old archive as soon as its key changes.
fn exit_when_stale(
    expected: Res<ExpectedKey>,
    realm: Res<CurrentRealm>,
    mut pointers: ResMut<ScenePointers>,
    mut checked: Local<Option<u64>>,
    mut exit: EventWriter<AppExit>,
) {
    let generation = pointers.generation();
    if *checked == Some(generation) || !resolved(&realm, &pointers) {
        return;
    }
    *checked = Some(generation);
    let found = pointers.crc(expected.parcel(), expected.level());
    if found != Some(expected.0.key) {
        warn!(
            "tile {}/{} has key {} in the realm, not {:032x}",
            expected.level(),
            expected.parcel(),
            found.map_or("none".to_owned(), |key| format!("{key:032x}")),
            expected.0.key
        );
        exit.write(AppExit::from_code(STALE_KEY_EXIT));
    }
}

#[derive(Default)]
struct Downloads {
    remaining: usize,
    wait: scene_runner::capture_assets::AssetWait,
}

impl Downloads {
    fn stalled(&mut self, remaining: usize) -> bool {
        if remaining < self.remaining {
            self.wait = default();
        }
        self.remaining = remaining;
        self.wait.is_over()
    }
}

/// Exit once no tile is missing, or on an error that stops the realm loading.
fn exit_when_done(
    missing: Query<&SceneImposter, (Without<RetryImposter>, Without<Children>)>,
    retrying: Query<&SceneImposter, With<RetryImposter>>,
    mut downloads: Local<Downloads>,
    realm: Res<CurrentRealm>,
    mut pointers: ResMut<ScenePointers>,
    expected: Res<ExpectedArchive>,
    baking: Res<ImposterBakeList>,
    mut done_frames: Local<u32>,
    mut errors: EventReader<AppError>,
    mut exit: EventWriter<AppExit>,
) {
    if let Some(AppError::NetworkFailure(error)) = errors.read().next() {
        error!("could not read the realm's scenes: {error}");
        exit.write(AppExit::from_code(REALM_UNAVAILABLE_EXIT));
        return;
    }

    // The first failed realm read publishes its address disconnected.
    // Before that read finishes the address is empty.
    if !realm.address.is_empty() && !realm.connected {
        error!("could not load the bake realm");
        exit.write(AppExit::from_code(REALM_UNAVAILABLE_EXIT));
        return;
    }

    // A run asked for one archive is done once it is written and nothing is being baked; until
    // then the bake goes on, however the tiles look meanwhile. In a manual run a tile without
    // scenes is ready with nothing to draw, so it never gains children.
    let waiting = match &expected.0 {
        Some((path, key)) => !baking.is_empty() || !complete_archive(path, key.parcel(), key.0.key),
        None => {
            !resolved(&realm, &pointers)
                || !baking.is_empty()
                || missing
                    .iter()
                    .any(|tile| pointers.crc(tile.parcel, tile.level) != Some(0))
        }
    };
    // A substitute mesh can be visible while the requested tile is downloading.
    // Count only the nonempty tiles and renew the deadline on progress.
    let remaining = if !waiting && expected.0.is_none() {
        retrying
            .iter()
            .filter(|tile| pointers.crc(tile.parcel, tile.level) != Some(0))
            .count()
    } else {
        0
    };
    if remaining != 0 {
        *done_frames = 0;
        if downloads.stalled(remaining) {
            error!("timed out waiting for imposter downloads");
            exit.write(AppExit::error());
        }
        return;
    }
    *downloads = default();
    if waiting {
        *done_frames = 0;
        return;
    }

    // tiles are spawned some frames after the pointers they are chosen by
    *done_frames += 1;
    if *done_frames == 10 {
        info!("all done!");
        exit.write(AppExit::Success);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn expected_key() -> ExpectedKey {
        ExpectedKey(Archive::new(BAKE_VERSION, 0, 0, 0, 1).unwrap())
    }

    #[test]
    fn an_interrupted_archive_does_not_finish_a_repeated_bake() {
        let path = std::env::temp_dir().join(format!("unfinished-{}.zip", std::process::id()));
        let mut zip = zip::ZipWriter::new(std::fs::File::create_new(&path).unwrap());
        zip.start_file("0,0-floor.boimp", zip::write::SimpleFileOptions::default())
            .unwrap();
        drop(zip.finish().unwrap());

        let mut app = App::new();
        app.add_event::<AppExit>()
            .add_event::<AppError>()
            .init_resource::<ScenePointers>()
            .insert_resource(CurrentRealm {
                address: "test".into(),
                connected: true,
                ..default()
            })
            .insert_resource(ExpectedArchive(Some((path.clone(), expected_key()))))
            .init_resource::<ImposterBakeList>()
            .add_systems(Update, exit_when_done);
        for _ in 0..10 {
            app.update();
        }
        std::fs::remove_file(path).unwrap();
        assert_eq!(app.should_exit(), None);
    }

    #[test]
    fn manual_range_resolves_every_parcel_in_the_square_without_a_scene_list() {
        use scene_runner::initialize_scene::parcels_in_range;
        let focus = GlobalTransform::from_translation(Vec3::new(8.0, 0.0, -8.0));
        for levels in [0, 1, MAX_LEVEL] {
            let config = AppConfig {
                scene_imposter_distances: bake_distances(levels, Some(10)),
                ..default()
            };
            let edge = IVec2::splat(10);
            let parcels = parcels_in_range(&focus, config.imposter_range(), -edge, edge);
            assert_eq!(parcels.len(), 21 * 21);
        }
    }

    #[test]
    fn a_finished_download_renews_the_deadline() {
        use scene_runner::capture_assets::{AssetWait, SCENE_ASSET_TIMEOUT};
        let expired =
            || AssetWait::since(bevy::platform::time::Instant::now() - SCENE_ASSET_TIMEOUT);
        let mut downloads = Downloads {
            remaining: 2,
            wait: expired(),
        };
        assert!(downloads.stalled(2));
        assert!(!downloads.stalled(1));
        downloads.wait = expired();
        assert!(downloads.stalled(1));
    }

    #[test]
    fn a_content_outage_does_not_charge_the_tile() {
        let mut app = App::new();
        app.add_event::<AppExit>()
            .add_event::<AppError>()
            .init_resource::<ScenePointers>()
            .insert_resource(CurrentRealm {
                address: "test".into(),
                connected: true,
                ..default()
            })
            .insert_resource(ExpectedArchive(Some((
                "pending.zip".into(),
                expected_key(),
            ))))
            .init_resource::<ImposterBakeList>()
            .add_systems(Update, exit_when_done);
        app.world_mut()
            .send_event(AppError::NetworkFailure(anyhow::anyhow!(
                "content unavailable"
            )));
        app.update();
        assert_eq!(
            app.should_exit(),
            Some(AppExit::from_code(REALM_UNAVAILABLE_EXIT))
        );
    }

    #[test]
    fn an_unclipped_world_with_no_placed_scenes_finishes_resolving() {
        let realm = CurrentRealm {
            address: "test".into(),
            connected: true,
            ..default()
        };
        let mut pointers = ScenePointers::default();
        assert!(!resolved(&realm, &pointers));
        pointers.set_all_scenes_known();
        assert!(resolved(&realm, &pointers));
    }

    #[test]
    fn a_failed_realm_ends_the_bake_after_boot() {
        let mut app = App::new();
        app.add_event::<AppExit>()
            .add_event::<AppError>()
            .init_resource::<ScenePointers>()
            .init_resource::<CurrentRealm>()
            .insert_resource(ExpectedArchive(Some((
                "pending.zip".into(),
                expected_key(),
            ))))
            .init_resource::<ImposterBakeList>()
            .add_systems(Update, exit_when_done);
        app.update();
        assert_eq!(app.should_exit(), None);
        app.world_mut().resource_mut::<CurrentRealm>().address = "unreachable".into();
        app.update();
        assert_eq!(
            app.should_exit(),
            Some(AppExit::from_code(REALM_UNAVAILABLE_EXIT))
        );
    }

    #[test]
    fn manual_bake_does_not_finish_while_the_spec_downloads() {
        let mut pointers = ScenePointers::default();
        pointers.set_realm(IVec2::ZERO, IVec2::ZERO);
        pointers.insert(
            IVec2::ZERO,
            scene_runner::initialize_scene::PointerResult::Exists {
                hash: "only".into(),
                urn: None,
            },
        );
        let mut app = App::new();
        app.add_event::<AppExit>()
            .add_event::<AppError>()
            .insert_resource(pointers)
            .insert_resource(CurrentRealm {
                address: "test".into(),
                connected: true,
                ..default()
            })
            .insert_resource(ExpectedArchive(None))
            .init_resource::<ImposterBakeList>()
            .add_systems(Update, exit_when_done);
        let tile = SceneImposter {
            parcel: IVec2::ZERO,
            level: 0,
            as_ingredient: false,
        };
        let tile = app.world_mut().spawn((tile, tile.retry())).id();
        for _ in 0..12 {
            app.update();
            assert_eq!(app.should_exit(), None);
        }
        // A larger mip can supply a temporary mesh before our own tile arrives.
        app.world_mut()
            .entity_mut(tile)
            .with_child(Transform::default());
        for _ in 0..12 {
            app.update();
            assert_eq!(app.should_exit(), None);
        }
        app.world_mut().entity_mut(tile).remove::<RetryImposter>();
        for _ in 0..10 {
            app.update();
        }
        assert_eq!(app.should_exit(), Some(AppExit::Success));
    }

    #[test]
    fn the_baker_holds_the_position_created_for_its_camera() {
        let mut app = App::new();
        let location = Vec3::new(264.0, 0.0, -264.0);
        let player = app
            .world_mut()
            .spawn((
                PrimaryUser::default(),
                Transform::from_translation(location),
            ))
            .id();
        app.add_systems(Startup, hold_bake_position);
        app.update();
        assert_eq!(
            app.world().get::<OutOfWorld>(player).unwrap().landing,
            Landing::Stay(location)
        );
    }

    #[test]
    fn only_supported_bake_levels_are_accepted() {
        let parse = |level| Args::try_parse_from(["impost", "--server", "test", "--levels", level]);
        assert!(parse("0").is_ok());
        assert!(parse("5").is_ok());
        assert!(parse("6").is_err());
        assert!(parse("7").is_err());
    }

    #[test]
    fn expect_key_names_a_tile_and_its_key() {
        assert_eq!(
            "v1/3/-16,104=ffffffffffffffffffffffffffffffff".parse::<ExpectedKey>(),
            Ok(ExpectedKey(
                Archive::new(1, 3, -16, 104, u128::MAX).unwrap()
            ))
        );
    }

    #[test]
    fn a_late_parcel_answer_can_make_a_running_bake_stale() {
        use scene_runner::initialize_scene::PointerResult;

        let mut pointers = ScenePointers::default();
        let tile = IVec2::ZERO;
        pointers.set_realm(tile, tile);
        pointers.set_all_scenes_known();
        let scene = |hash: &str| PointerResult::Exists {
            hash: hash.to_owned(),
            urn: None,
        };
        pointers.insert(tile, scene("listed"));
        let key = pointers.crc(tile, 0).unwrap();
        let mut app = App::new();
        app.insert_resource(CurrentRealm {
            address: "https://realm.test".to_owned(),
            connected: true,
            ..default()
        })
        .insert_resource(pointers)
        .insert_resource(ExpectedKey(
            Archive::new(BAKE_VERSION, 0, 0, 0, key).unwrap(),
        ))
        .add_systems(Update, exit_when_stale);
        app.update();
        assert_eq!(app.should_exit(), None);

        app.world_mut()
            .resource_mut::<ScenePointers>()
            .insert(tile, scene("redeployed"));
        app.update();
        assert_eq!(app.should_exit(), Some(AppExit::from_code(STALE_KEY_EXIT)));
    }

    /// A tile outside the realm ends the run as stale; before the realm loads nothing does.
    #[test]
    fn a_tile_outside_the_realm_is_stale() {
        let mut app = App::new();
        app.add_event::<AppExit>()
            .init_resource::<ScenePointers>()
            .init_resource::<CurrentRealm>()
            .insert_resource(
                "v1/5/32,32=00000000000000000000000000000001"
                    .parse::<ExpectedKey>()
                    .unwrap(),
            )
            .add_systems(Update, exit_when_stale);
        app.world_mut()
            .resource_mut::<ScenePointers>()
            .set_bake_clip(IVec2::splat(32), IVec2::splat(63));
        app.update();
        assert_eq!(app.should_exit(), None);

        app.world_mut().insert_resource(CurrentRealm {
            address: "https://realm.test".to_owned(),
            connected: true,
            ..default()
        });
        app.update();
        assert_eq!(app.should_exit(), None, "its bounds are not known yet");

        app.world_mut()
            .resource_mut::<ScenePointers>()
            .set_realm(IVec2::ZERO, IVec2::splat(2));
        app.update();
        assert_eq!(app.should_exit(), Some(AppExit::from_code(STALE_KEY_EXIT)));
    }

    #[test]
    fn expect_key_refuses_a_malformed_argument() {
        for arg in [
            "v1/3/-16,104",
            "3/-16,104=00000000000000000000000000000001",
            "v1/x/0,0=00000000000000000000000000000001",
            "v1/3/0,0=1",
            "v1/3/0,0=0000000000000000000000000000000A",
            "v1/3/0,0=000000000000000000000000000000001",
            "v1/3/0=00000000000000000000000000000001",
            "v1/3/-16,100=00000000000000000000000000000001",
            "v1/31/0,0=00000000000000000000000000000001",
            "v1/64/0,0=00000000000000000000000000000001",
            "v1/3/0,0=00000000000000000000000000000000",
        ] {
            assert!(arg.parse::<ExpectedKey>().is_err(), "{arg}");
        }
    }
}
