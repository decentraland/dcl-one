//! Windowless imposter baker: bakes the imposter tiles around a parcel that the local cache and the
//! imposter store do not have, and exits once none is missing. Tiles land in the engine's cache, as
//! a client's own do, and with `--zip-output` also as the archives an imposter store serves.
//!
//! The Catalyst's bake queue runs it for one tile at a time
//! (`services/catalyst/explore/src/imposters/bake.rs`), with `--expect-key` naming the key a
//! client asked for: when the realm's scenes there give another, it exits with
//! [`STALE_KEY_EXIT`] before anything is kept, and `--degraded` naming the archives a scene that
//! failed is baked into.
//!
//! Built without the default features, so without the multiplayer transports, beside the scene
//! host it runs scenes in:
//!
//! ```text
//! cargo build --no-default-features --features impost --bin impost
//! cargo build -p dcl_deno_ipc
//! ```

use std::{path::PathBuf, str::FromStr};

use bevy::platform::collections::HashSet;

use bevy::prelude::*;
use clap::Parser;
use common::{
    base_domain::{set_services, Service},
    structs::{
        AppConfig, AppError, CurrentRealm, GraphicsSettings, IVec2Arg, SceneImposterBake,
        SceneLoadDistance, UNCAPPED_FPS,
    },
};
use dcl_deno_ipc::init_capture_runtime;
use imposters::{
    bake_scene::{DegradedImposters, ImposterBakeList},
    imposter_spec::{parse_key, zip_path, STORE_VERSION},
    render::{RetryImposter, SceneImposter},
    DclImposterPlugin,
};
use scene_runner::initialize_scene::ScenePointers;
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
    #[arg(long, default_value_t = 5)]
    levels: usize,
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
    /// A file of archive names (`VERSION/LEVEL/X,Y.KEY.zip`, one a line) that hold a scene that
    /// failed: read when it exists, and added to as this bake makes one from a failed scene or a
    /// listed archive, each before the archive is complete.
    #[arg(long, value_name = "file")]
    degraded: Option<PathBuf>,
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

/// The exit code of a run whose `--expect-key` this build or the realm's scenes no longer give.
const STALE_KEY_EXIT: u8 = 3;

#[derive(Resource, Clone, Debug, PartialEq)]
struct ExpectedKey {
    version: String,
    level: usize,
    parcel: IVec2,
    key: u128,
}

impl FromStr for ExpectedKey {
    type Err = String;

    fn from_str(arg: &str) -> Result<Self, Self::Err> {
        let malformed = || format!("{arg:?} is not VERSION/LEVEL/X,Y=KEY");
        let (tile, key) = arg.split_once('=').ok_or_else(malformed)?;
        let (version, tile) = tile.split_once('/').ok_or_else(malformed)?;
        let (level, parcel) = tile.split_once('/').ok_or_else(malformed)?;
        let expected = Self {
            version: version.to_owned(),
            level: level.parse().map_err(|_| malformed())?,
            parcel: parse_parcel(parcel)?,
            key: parse_key(key).ok_or_else(malformed)?,
        };
        // such a tile is never baked, and the run would wait for it
        let side = u32::try_from(expected.level)
            .ok()
            .and_then(|level| 1i32.checked_shl(level))
            .filter(|side| *side > 0)
            .ok_or_else(malformed)?;
        if expected.parcel.rem_euclid(IVec2::splat(side)) != IVec2::ZERO {
            return Err(format!("{arg:?}: no level {level} tile starts there"));
        }
        if expected.key == 0 {
            return Err(format!("{arg:?}: key 0 is a tile without scenes"));
        }
        Ok(expected)
    }
}

/// The archives of this build's version named in a `--degraded` file; those of other versions
/// are left out.
fn read_degraded(text: &str) -> Result<HashSet<(usize, IVec2, u128)>, String> {
    let mut archives = HashSet::default();
    for line in text.lines().map(str::trim).filter(|line| !line.is_empty()) {
        let malformed = || format!("{line:?} is not VERSION/LEVEL/X,Y.KEY.zip");
        let mut parts = line.splitn(3, '/');
        let (Some(version), Some(level), Some(file)) = (parts.next(), parts.next(), parts.next())
        else {
            return Err(malformed());
        };
        let (parcel, key) = file
            .strip_suffix(".zip")
            .and_then(|stem| stem.split_once('.'))
            .ok_or_else(malformed)?;
        let archive = (
            level.parse().map_err(|_| malformed())?,
            parse_parcel(parcel)?,
            parse_key(key).ok_or_else(malformed)?,
        );
        if version == STORE_VERSION {
            archives.insert(archive);
        }
    }
    Ok(archives)
}

fn parse_parcel(parcel: &str) -> Result<IVec2, String> {
    parcel
        .parse::<IVec2Arg>()
        .map(|parcel| parcel.0)
        .map_err(|e| e.to_string())
}

fn main() -> AppExit {
    let args = Args::parse();

    if let Some(expected) = &args.expect_key {
        if expected.version != imposters::imposter_spec::STORE_VERSION {
            eprintln!(
                "impost: {} archives were asked for; this build writes {}",
                expected.version,
                imposters::imposter_spec::STORE_VERSION
            );
            return AppExit::from_code(STALE_KEY_EXIT);
        }
    }
    if let Some(expected) = args.expect_key.as_ref().filter(|e| e.level > args.levels) {
        eprintln!(
            "impost: a level {} tile was asked for, above --levels {}",
            expected.level, args.levels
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
    let degraded = match args.degraded.as_deref().filter(|path| path.exists()) {
        None => HashSet::default(),
        Some(path) => match std::fs::read_to_string(path)
            .map_err(|e| e.to_string())
            .and_then(|text| read_degraded(&text))
        {
            Ok(archives) => archives,
            Err(error) => {
                eprintln!("impost: {}: {error}", path.display());
                return AppExit::error();
            }
        },
    };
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
        scene_imposter_distances: std::iter::repeat_n(0.0, args.levels)
            .chain([args.range.map_or(f32::MAX, |range| f32::from(range) * 16.0)])
            .collect(),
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
    // the scene runtime's systems need the collectibles, and those the audio assets; tweens place
    // what a scene moves with them, as the client's own bakes do
    app.add_plugins((
        bevy_kira_audio::AudioPlugin,
        collectibles::CollectiblesPlugin,
        tween::TweenPlugin,
    ));
    app.world_mut()
        .resource_mut::<SceneLoadDistance>()
        .load_imposter = imposter_range;
    let expected_archive =
        args.expect_key
            .as_ref()
            .zip(args.zip_output.as_ref())
            .map(|(expected, output)| {
                zip_path(
                    Some(output.as_path()),
                    expected.parcel,
                    expected.level,
                    Some(expected.key),
                )
            });
    app.insert_resource(DclImposterPlugin {
        zip_output: args.zip_output,
        download: !args.no_download,
    });
    app.insert_resource(DegradedImposters::new(degraded, args.degraded))
        .insert_resource(ExpectedArchive(expected_archive));
    if let Some(expected) = &args.expect_key {
        let last = expected.parcel + IVec2::splat((1 << expected.level) - 1);
        app.world_mut()
            .resource_mut::<ScenePointers>()
            .set_bake_clip(expected.parcel, last);
    } else if let Some(range) = args.range {
        let range = IVec2::splat(range.into());
        app.world_mut()
            .resource_mut::<ScenePointers>()
            .set_bake_clip(args.location - range, args.location + range);
    }
    app.add_systems(
        Startup,
        setup_runtime_entities.in_set(common::sets::SetupSets::Init),
    )
    .add_systems(PreUpdate, exit_when_done);
    if let Some(expected) = args.expect_key {
        app.insert_resource(expected)
            .add_systems(PreUpdate, exit_when_stale.before(exit_when_done));
    }
    app.run()
}

/// With `--expect-key` and `--zip-output`: the archive the run is for, written once it is baked.
#[derive(Resource)]
struct ExpectedArchive(Option<PathBuf>);

/// Whether every scene of the realm is known, so the keys are final.
fn resolved(realm: &CurrentRealm, pointers: &ScenePointers) -> bool {
    !realm.address.is_empty()
        && (pointers.bake_clip_is_empty()
            || pointers.min().cmple(pointers.max()).all() && pointers.is_full())
}

/// Exit with [`STALE_KEY_EXIT`] once the keys are final, if the expected tile has another.
fn exit_when_stale(
    expected: Res<ExpectedKey>,
    realm: Res<CurrentRealm>,
    mut pointers: ResMut<ScenePointers>,
    mut checked: Local<bool>,
    mut exit: EventWriter<AppExit>,
) {
    if *checked || !resolved(&realm, &pointers) {
        return;
    }
    *checked = true;
    let found = pointers.crc(expected.parcel, expected.level);
    if found != Some(expected.key) {
        warn!(
            "tile {}/{} has key {} in the realm, not {:032x}",
            expected.level,
            expected.parcel,
            found.map_or("none".to_owned(), |key| format!("{key:032x}")),
            expected.key
        );
        exit.write(AppExit::from_code(STALE_KEY_EXIT));
    }
}

/// Exit once no tile is missing, or on an error that stops the realm loading.
fn exit_when_done(
    missing: Query<&SceneImposter, (Without<RetryImposter>, Without<Children>)>,
    realm: Res<CurrentRealm>,
    mut pointers: ResMut<ScenePointers>,
    expected: Res<ExpectedArchive>,
    baking: Res<ImposterBakeList>,
    mut done_frames: Local<u32>,
    mut errors: EventReader<AppError>,
    mut exit: EventWriter<AppExit>,
) {
    let mut failed = false;
    for error in errors.read() {
        error!("fatal error: {error:?}");
        failed = true;
    }
    if failed {
        exit.write(AppExit::error());
        return;
    }

    // A run asked for one archive is done once it is written and nothing is being baked; until
    // then the bake goes on, however the tiles look meanwhile. Otherwise: a tile without scenes is
    // ready with nothing to draw, so it never gains children, and a tile being baked
    // (`RetryImposter`) is not missing, so its bake is waited for.
    let waiting = match &expected.0 {
        Some(archive) => !baking.is_empty() || !archive.is_file(),
        None => {
            !resolved(&realm, &pointers)
                || !baking.is_empty()
                || missing
                    .iter()
                    .any(|tile| pointers.crc(tile.parcel, tile.level) != Some(0))
        }
    };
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

    #[test]
    fn expect_key_names_a_tile_and_its_key() {
        assert_eq!(
            "v1/3/-16,104=ffffffffffffffffffffffffffffffff".parse::<ExpectedKey>(),
            Ok(ExpectedKey {
                version: "v1".to_owned(),
                level: 3,
                parcel: IVec2::new(-16, 104),
                key: u128::MAX,
            })
        );
    }

    #[test]
    fn each_degraded_mark_is_added_to_the_list_at_once() {
        let list = std::env::temp_dir().join(format!("impost-degraded-{}", std::process::id()));
        let seed = "v1/0/-8,112.00000000000000000000000000000001.zip\n";
        std::fs::write(&list, seed).unwrap();
        let seeded = (0, IVec2::new(-8, 112), 1);
        let marked = (3, IVec2::new(-16, 104), u128::MAX);
        let mut degraded = DegradedImposters::new(HashSet::from_iter([seeded]), Some(list.clone()));
        degraded.mark(seeded.0, seeded.1, seeded.2).unwrap();
        assert_eq!(
            std::fs::read_to_string(&list).unwrap(),
            seed,
            "listed already"
        );
        degraded.mark(marked.0, marked.1, marked.2).unwrap();
        degraded.mark(marked.0, marked.1, marked.2).unwrap();
        let text = std::fs::read_to_string(&list).unwrap();
        std::fs::remove_file(&list).unwrap();
        assert_eq!(
            text,
            format!("{seed}v1/3/-16,104.ffffffffffffffffffffffffffffffff.zip\n")
        );
        assert_eq!(
            read_degraded(&text),
            Ok(HashSet::from_iter([seeded, marked]))
        );
    }

    #[test]
    fn a_mark_that_cannot_be_listed_is_an_error_each_time() {
        let mut degraded = DegradedImposters::new(HashSet::default(), Some(std::env::temp_dir()));
        for _ in 0..2 {
            assert!(degraded.mark(0, IVec2::ZERO, 1).is_err());
        }
    }

    #[test]
    fn a_degraded_list_skips_other_versions_and_refuses_malformed_lines() {
        assert_eq!(
            read_degraded("v9/0/0,0.00000000000000000000000000000001.zip\n\n"),
            Ok(HashSet::default())
        );
        for line in [
            "v1/0/0,0.00000000000000000000000000000001",
            "v1/0/0,0.zip",
            "v1/0/0,0.1.zip",
            "v1/x/0,0.00000000000000000000000000000001.zip",
            "v1/0/0.00000000000000000000000000000001.zip",
            "v1/0,0.00000000000000000000000000000001.zip",
        ] {
            assert!(read_degraded(line).is_err(), "{line}");
        }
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

        app.world_mut().resource_mut::<CurrentRealm>().address = "https://realm.test".to_owned();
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
