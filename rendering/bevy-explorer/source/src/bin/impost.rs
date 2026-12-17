//! Windowless imposter baker: bakes the imposter tiles around a parcel that the local cache and the
//! imposter store do not have, and exits once none is missing. Tiles land in the engine's cache, as
//! a client's own do, and with `--zip-output` also as the archives an imposter store serves.
//!
//! The Catalyst's bake queue runs it for one tile at a time
//! (`services/catalyst/explore/src/imposters/bake.rs`), with `--expect-key` naming the key a
//! client asked for: when the realm's scenes there give another, it exits with
//! [`STALE_KEY_EXIT`] before anything is kept.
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
        AppConfig, AppError, CurrentRealm, GraphicsSettings, IVec2Arg, SceneImposterBake,
        SceneLoadDistance, UNCAPPED_FPS,
    },
};
use dcl_deno_ipc::init_runtime;
use imposters::{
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
    /// `LEVEL/X,Y=KEY`, the key in hex as in the tile's file name: the key the tile at that level
    /// and origin must have in the realm.
    /// Exits with [`STALE_KEY_EXIT`] when its scenes give another.
    #[arg(long, value_name = "LEVEL/X,Y=KEY", allow_hyphen_values = true)]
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

/// The exit code of a run whose `--expect-key` the realm's scenes no longer give.
const STALE_KEY_EXIT: u8 = 3;

#[derive(Resource, Clone, Copy, Debug, PartialEq)]
struct ExpectedKey {
    level: usize,
    parcel: IVec2,
    key: u128,
}

impl FromStr for ExpectedKey {
    type Err = String;

    fn from_str(arg: &str) -> Result<Self, Self::Err> {
        let malformed = || format!("{arg:?} is not LEVEL/X,Y=KEY");
        let (tile, key) = arg.split_once('=').ok_or_else(malformed)?;
        let (level, parcel) = tile.split_once('/').ok_or_else(malformed)?;
        Ok(Self {
            level: level.parse().map_err(|_| malformed())?,
            parcel: parse_parcel(parcel)?,
            key: u128::from_str_radix(key, 16).map_err(|_| malformed())?,
        })
    }
}

fn parse_parcel(parcel: &str) -> Result<IVec2, String> {
    parcel
        .parse::<IVec2Arg>()
        .map(|parcel| parcel.0)
        .map_err(|e| e.to_string())
}

fn main() -> AppExit {
    let args = Args::parse();

    if let Some(source) = &args.imposter_source {
        imposters::imposter_spec::set_source(source);
    }

    if let Err(error) = set_services(DISABLED_SERVICES) {
        eprintln!("impost: {error}");
        return AppExit::error();
    }
    if let Err(error) = init_runtime() {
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
    // the scene runtime's systems need the collectibles, and those the audio assets
    app.add_plugins((
        bevy_kira_audio::AudioPlugin,
        collectibles::CollectiblesPlugin,
    ));
    app.world_mut()
        .resource_mut::<SceneLoadDistance>()
        .load_imposter = imposter_range;
    app.insert_resource(DclImposterPlugin {
        zip_output: args.zip_output,
        download: !args.no_download,
    });
    if let Some(range) = args.range {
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

/// Whether every scene of the realm is known, so the keys are final.
fn resolved(realm: &CurrentRealm, pointers: &ScenePointers) -> bool {
    !realm.address.is_empty() && pointers.min().cmple(pointers.max()).all() && pointers.is_full()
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

    // a tile without scenes is ready with nothing to draw, so it never gains children
    if !resolved(&realm, &pointers)
        || missing
            .iter()
            .any(|tile| pointers.crc(tile.parcel, tile.level) != Some(0))
    {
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
            "3/-16,104=ffffffffffffffffffffffffffffffff".parse::<ExpectedKey>(),
            Ok(ExpectedKey {
                level: 3,
                parcel: IVec2::new(-16, 104),
                key: u128::MAX,
            })
        );
    }

    #[test]
    fn expect_key_refuses_a_malformed_argument() {
        for arg in [
            "3/-16,104",
            "-16,104=1",
            "x/0,0=1",
            "3/0,0=-1",
            "3/0,0=xyz",
            "3/0=1",
        ] {
            assert!(arg.parse::<ExpectedKey>().is_err(), "{arg}");
        }
    }
}
