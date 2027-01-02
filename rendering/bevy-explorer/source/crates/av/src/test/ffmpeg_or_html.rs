use bevy::{
    diagnostic::FrameCountPlugin, platform::collections::HashSet, prelude::*,
    state::app::StatesPlugin, time::TimePlugin,
};
use common::structs::{AudioSettings, PrimaryCameraRes};
use dcl_component::{
    proto_components::sdk::components::{PbAudioStream, PbVideoPlayer},
    SceneEntityId,
};
use dcl_types::SceneId;
use ipfs::IpfsIoPlugin;
use livestream_manager::{
    plugin::LivestreamManagerPlugin, ActiveReceiver, ReceiverImage, LIVEKIT_CURRENT_STREAM,
};
use scene_runner::{
    renderer_context::RendererSceneContext, update_world::material::VideoTextureOutput,
    ContainerEntity, SceneRunnerPlugin,
};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};
#[cfg(target_arch = "wasm32")]
use wasm_bindgen_test::*;

use crate::{
    plugin::AVPlayerCorePlugin, AVPlayer, AVSinks, AudioStream, InScene, ShouldBePlaying, Stream,
    VideoPlayer,
};

#[cfg(target_arch = "wasm32")]
wasm_bindgen_test_configure!(run_in_browser);

fn stalled_media_url() -> String {
    #[cfg(not(target_arch = "wasm32"))]
    {
        // One listening socket that never accepts keeps FFmpeg stalled on connect without
        // hitting the network; std::net::TcpListener's backlog (128) is far above what this
        // test binary opens.
        static SERVER: std::sync::OnceLock<std::net::TcpListener> = std::sync::OnceLock::new();
        let server = SERVER.get_or_init(|| std::net::TcpListener::bind("127.0.0.1:0").unwrap());
        format!("http://{}/video.mp4", server.local_addr().unwrap())
    }
    #[cfg(target_arch = "wasm32")]
    "https://example.com/video.mp4".to_owned()
}

macro_rules! test_component {
    ($app:expr, $entity:expr, $component:ty, $expected:expr) => {
        assert_eq!(
            $app.world().entity($entity).contains::<$component>(),
            $expected
        );
    };
}

fn test_components<T: AVPlayer>(
    app: &mut App,
    entity: Entity,
    component: bool,
    source: bool,
    config: bool,
    position: bool,
    stream: bool,
    in_scene: bool,
    should_be_playing: bool,
    active_receiver: bool,
    receiver_image: bool,
    video_texture_output: bool,
    media: bool,
) {
    test_component!(app, entity, T, component);
    test_component!(app, entity, T::Source, source);
    test_component!(app, entity, T::Config, config);
    test_component!(app, entity, T::Position, position);
    test_component!(app, entity, Stream, stream);
    test_component!(app, entity, InScene, in_scene);
    test_component!(app, entity, ShouldBePlaying<T>, should_be_playing);
    test_component!(app, entity, ActiveReceiver, active_receiver);
    test_component!(app, entity, ReceiverImage, receiver_image);
    test_component!(app, entity, VideoTextureOutput, video_texture_output);
    test_component!(app, entity, AVSinks<T>, media);
}

/// Counts releases of the entity's current sinks, and so of their player: the sinks replaced or
/// removed. Dropping a player closes its backend.
fn watch_release<T: AVPlayer>(app: &mut App, entity: Entity) -> Arc<AtomicUsize> {
    const WATCHED: f64 = -1.0;
    app.world_mut()
        .get_mut::<AVSinks<T>>(entity)
        .unwrap()
        .sent_event = WATCHED;
    let released = Arc::new(AtomicUsize::new(0));
    let count = released.clone();
    app.world_mut().entity_mut(entity).observe(
        move |trigger: Trigger<OnReplace, AVSinks<T>>, sinks: Query<&AVSinks<T>>| {
            if sinks
                .get(trigger.target())
                .is_ok_and(|sinks| sinks.sent_event == WATCHED)
            {
                count.fetch_add(1, Ordering::Relaxed);
            }
        },
    );
    released
}

fn assert_released_once(released: Arc<AtomicUsize>) {
    assert_eq!(released.load(Ordering::Relaxed), 1);
}

fn min_test_app() -> App {
    test_logging::init();
    let mut app = App::new();

    app.add_plugins((
        IpfsIoPlugin {
            preview: false,
            starting_realm: None,
            content_server_override: None,
            num_slots: 1,
        },
        AssetPlugin::default(),
        StatesPlugin,
        FrameCountPlugin,
        TimePlugin,
    ));

    app.init_asset::<Image>();
    app.init_asset::<Shader>();
    app.init_asset::<Mesh>();

    app.add_plugins((
        SceneRunnerPlugin,
        LivestreamManagerPlugin,
        AVPlayerCorePlugin,
        bevy_console::ConsolePlugin,
    ));

    app.insert_resource(PrimaryCameraRes(Entity::PLACEHOLDER));
    app.init_resource::<AudioSettings>();

    app.finish();

    app.world_mut().run_schedule(Startup);

    app
}

#[test]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test)]
fn test_insert_audio_stream() {
    let mut app = min_test_app();

    let renderer_context = app
        .world_mut()
        .spawn(RendererSceneContext::new(
            SceneId::DUMMY,
            "hash".to_owned(),
            "storage_root".to_owned(),
            false,
            0,
            "title".to_owned(),
            IVec2::splat(0),
            HashSet::from_iter([IVec2::splat(0)]),
            vec![],
            Default::default(),
            vec![],
            Entity::PLACEHOLDER,
            0.,
            false,
            "sdk_version",
            false,
            false,
        ))
        .id();

    let audio_stream = app
        .world_mut()
        .spawn((
            AudioStream(PbAudioStream {
                url: stalled_media_url(),
                ..Default::default()
            }),
            ContainerEntity {
                container: renderer_context,
                root: renderer_context,
                container_id: SceneEntityId::new(0, 0),
            },
        ))
        .id();

    test_components::<AudioStream>(
        &mut app,
        audio_stream,
        true,
        true,
        true,
        true,
        false,
        false,
        false,
        false,
        false,
        false,
        true,
    );
    let released = watch_release::<AudioStream>(&mut app, audio_stream);
    app.world_mut()
        .entity_mut(audio_stream)
        .insert(AudioStream(PbAudioStream::default()));
    assert_released_once(released);
}

#[test]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test)]
fn test_insert_empty_audio_stream() {
    let mut app = min_test_app();

    let renderer_context = app
        .world_mut()
        .spawn(RendererSceneContext::new(
            SceneId::DUMMY,
            "hash".to_owned(),
            "storage_root".to_owned(),
            false,
            0,
            "title".to_owned(),
            IVec2::splat(0),
            HashSet::from_iter([IVec2::splat(0)]),
            vec![],
            Default::default(),
            vec![],
            Entity::PLACEHOLDER,
            0.,
            false,
            "sdk_version",
            false,
            false,
        ))
        .id();

    let audio_stream = app
        .world_mut()
        .spawn((
            AudioStream(PbAudioStream {
                url: "".to_owned(),
                ..Default::default()
            }),
            ContainerEntity {
                container: renderer_context,
                root: renderer_context,
                container_id: SceneEntityId::new(0, 0),
            },
        ))
        .id();

    test_components::<AudioStream>(
        &mut app,
        audio_stream,
        true,
        true,
        true,
        true,
        false,
        false,
        false,
        false,
        false,
        false,
        true,
    );
}

#[test]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test)]
fn livekit_audio_stream_is_not_a_livestream_receiver() {
    let mut app = min_test_app();

    let renderer_context = app
        .world_mut()
        .spawn(RendererSceneContext::new(
            SceneId::DUMMY,
            "hash".to_owned(),
            "storage_root".to_owned(),
            false,
            0,
            "title".to_owned(),
            IVec2::splat(0),
            HashSet::from_iter([IVec2::splat(0)]),
            vec![],
            Default::default(),
            vec![],
            Entity::PLACEHOLDER,
            0.,
            false,
            "sdk_version",
            false,
            false,
        ))
        .id();

    let audio_stream = app
        .world_mut()
        .spawn((
            AudioStream(PbAudioStream {
                url: LIVEKIT_CURRENT_STREAM.to_owned(),
                ..Default::default()
            }),
            ContainerEntity {
                container: renderer_context,
                root: renderer_context,
                container_id: SceneEntityId::new(0, 0),
            },
        ))
        .id();

    test_components::<AudioStream>(
        &mut app,
        audio_stream,
        true,
        true,
        true,
        true,
        false,
        false,
        false,
        false,
        false,
        false,
        true,
    );
    #[cfg(all(feature = "media-player", not(target_arch = "wasm32")))]
    {
        use dcl_component::proto_components::sdk::components::VideoState;
        let mut state = app
            .world_mut()
            .get_mut::<AVSinks<AudioStream>>(audio_stream)
            .unwrap()
            .player
            .state_mut()
            .clone();
        tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap()
            .block_on(async {
                tokio::time::timeout(
                    std::time::Duration::from_secs(5),
                    state.wait_for(|state| *state == VideoState::VsError),
                )
                .await
                .expect("unsupported LiveKit audio URL must fail promptly")
                .expect("the worker must publish its error state");
            });
    }
    app.world_mut().entity_mut(audio_stream).despawn();
}

#[test]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test)]
fn test_insert_video_player() {
    let mut app = min_test_app();

    let renderer_context = app
        .world_mut()
        .spawn(RendererSceneContext::new(
            SceneId::DUMMY,
            "hash".to_owned(),
            "storage_root".to_owned(),
            false,
            0,
            "title".to_owned(),
            IVec2::splat(0),
            HashSet::from_iter([IVec2::splat(0)]),
            vec![],
            Default::default(),
            vec![],
            Entity::PLACEHOLDER,
            0.,
            false,
            "sdk_version",
            false,
            false,
        ))
        .id();

    let video_player = app
        .world_mut()
        .spawn((
            VideoPlayer(PbVideoPlayer {
                src: stalled_media_url(),
                ..Default::default()
            }),
            ContainerEntity {
                container: renderer_context,
                root: renderer_context,
                container_id: SceneEntityId::new(0, 0),
            },
        ))
        .id();

    test_components::<VideoPlayer>(
        &mut app,
        video_player,
        true,
        true,
        true,
        true,
        false,
        false,
        false,
        false,
        false,
        true,
        true,
    );
}

#[test]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test)]
fn test_insert_empty_video_player() {
    let mut app = min_test_app();

    let renderer_context = app
        .world_mut()
        .spawn(RendererSceneContext::new(
            SceneId::DUMMY,
            "hash".to_owned(),
            "storage_root".to_owned(),
            false,
            0,
            "title".to_owned(),
            IVec2::splat(0),
            HashSet::from_iter([IVec2::splat(0)]),
            vec![],
            Default::default(),
            vec![],
            Entity::PLACEHOLDER,
            0.,
            false,
            "sdk_version",
            false,
            false,
        ))
        .id();

    let video_player = app
        .world_mut()
        .spawn((
            VideoPlayer(PbVideoPlayer {
                src: "".to_owned(),
                ..Default::default()
            }),
            ContainerEntity {
                container: renderer_context,
                root: renderer_context,
                container_id: SceneEntityId::new(0, 0),
            },
        ))
        .id();

    test_components::<VideoPlayer>(
        &mut app,
        video_player,
        true,
        true,
        true,
        true,
        false,
        false,
        false,
        false,
        false,
        true,
        true,
    );
}

#[test]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test)]
fn test_insert_livekit_video_player() {
    let mut app = min_test_app();

    let renderer_context = app
        .world_mut()
        .spawn(RendererSceneContext::new(
            SceneId::DUMMY,
            "hash".to_owned(),
            "storage_root".to_owned(),
            false,
            0,
            "title".to_owned(),
            IVec2::splat(0),
            HashSet::from_iter([IVec2::splat(0)]),
            vec![],
            Default::default(),
            vec![],
            Entity::PLACEHOLDER,
            0.,
            false,
            "sdk_version",
            false,
            false,
        ))
        .id();

    let video_player = app
        .world_mut()
        .spawn((
            VideoPlayer(PbVideoPlayer {
                src: LIVEKIT_CURRENT_STREAM.to_owned(),
                ..Default::default()
            }),
            ContainerEntity {
                container: renderer_context,
                root: renderer_context,
                container_id: SceneEntityId::new(0, 0),
            },
        ))
        .id();

    test_components::<VideoPlayer>(
        &mut app,
        video_player,
        true,
        true,
        true,
        true,
        true,
        false,
        false,
        false,
        false,
        false,
        false,
    );
}

#[test]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test)]
fn test_removing_video_player() {
    let mut app = min_test_app();

    let renderer_context = app
        .world_mut()
        .spawn(RendererSceneContext::new(
            SceneId::DUMMY,
            "hash".to_owned(),
            "storage_root".to_owned(),
            false,
            0,
            "title".to_owned(),
            IVec2::splat(0),
            HashSet::from_iter([IVec2::splat(0)]),
            vec![],
            Default::default(),
            vec![],
            Entity::PLACEHOLDER,
            0.,
            false,
            "sdk_version",
            false,
            false,
        ))
        .id();

    let video_player = app
        .world_mut()
        .spawn((
            VideoPlayer(PbVideoPlayer {
                src: stalled_media_url(),
                ..Default::default()
            }),
            ContainerEntity {
                container: renderer_context,
                root: renderer_context,
                container_id: SceneEntityId::new(0, 0),
            },
        ))
        .id();

    test_components::<VideoPlayer>(
        &mut app,
        video_player,
        true,
        true,
        true,
        true,
        false,
        false,
        false,
        false,
        false,
        true,
        true,
    );

    app.world_mut()
        .entity_mut(video_player)
        .remove::<VideoPlayer>();

    test_components::<VideoPlayer>(
        &mut app,
        video_player,
        false,
        false,
        false,
        false,
        false,
        false,
        false,
        false,
        false,
        false,
        false,
    );
}

#[test]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test)]
fn test_removing_livekit_video_player() {
    let mut app = min_test_app();

    let renderer_context = app
        .world_mut()
        .spawn(RendererSceneContext::new(
            SceneId::DUMMY,
            "hash".to_owned(),
            "storage_root".to_owned(),
            false,
            0,
            "title".to_owned(),
            IVec2::splat(0),
            HashSet::from_iter([IVec2::splat(0)]),
            vec![],
            Default::default(),
            vec![],
            Entity::PLACEHOLDER,
            0.,
            false,
            "sdk_version",
            false,
            false,
        ))
        .id();

    let video_player = app
        .world_mut()
        .spawn((
            VideoPlayer(PbVideoPlayer {
                src: LIVEKIT_CURRENT_STREAM.to_owned(),
                ..Default::default()
            }),
            ContainerEntity {
                container: renderer_context,
                root: renderer_context,
                container_id: SceneEntityId::new(0, 0),
            },
        ))
        .id();

    test_components::<VideoPlayer>(
        &mut app,
        video_player,
        true,
        true,
        true,
        true,
        true,
        false,
        false,
        false,
        false,
        false,
        false,
    );

    app.world_mut()
        .entity_mut(video_player)
        .remove::<VideoPlayer>();

    test_components::<VideoPlayer>(
        &mut app,
        video_player,
        false,
        false,
        false,
        false,
        false,
        false,
        false,
        false,
        false,
        false,
        false,
    );
}

#[test]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test)]
fn test_livekit_video_player_without_should_be_playing_should_not_be_receiver() {
    let mut app = min_test_app();

    let renderer_context = app
        .world_mut()
        .spawn(RendererSceneContext::new(
            SceneId::DUMMY,
            "hash".to_owned(),
            "storage_root".to_owned(),
            false,
            0,
            "title".to_owned(),
            IVec2::splat(0),
            HashSet::from_iter([IVec2::splat(0)]),
            vec![],
            Default::default(),
            vec![],
            Entity::PLACEHOLDER,
            0.,
            false,
            "sdk_version",
            false,
            false,
        ))
        .id();

    let video_player = app
        .world_mut()
        .spawn((
            VideoPlayer(PbVideoPlayer {
                src: LIVEKIT_CURRENT_STREAM.to_owned(),
                ..Default::default()
            }),
            ContainerEntity {
                container: renderer_context,
                root: renderer_context,
                container_id: SceneEntityId::new(0, 0),
            },
        ))
        .id();

    test_components::<VideoPlayer>(
        &mut app,
        video_player,
        true,
        true,
        true,
        true,
        true,
        false,
        false,
        false,
        false,
        false,
        false,
    );

    app.world_mut().entity_mut(video_player).insert(InScene);

    test_components::<VideoPlayer>(
        &mut app,
        video_player,
        true,
        true,
        true,
        true,
        true,
        true,
        false,
        false,
        false,
        false,
        false,
    );

    app.world_mut()
        .entity_mut(video_player)
        .insert(ShouldBePlaying::<VideoPlayer>::default());

    test_components::<VideoPlayer>(
        &mut app,
        video_player,
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        false,
    );

    app.world_mut()
        .entity_mut(video_player)
        .remove::<ShouldBePlaying<VideoPlayer>>();

    test_components::<VideoPlayer>(
        &mut app,
        video_player,
        true,
        true,
        true,
        true,
        true,
        true,
        false,
        false,
        false,
        false,
        false,
    );

    app.world_mut().entity_mut(video_player).remove::<InScene>();

    test_components::<VideoPlayer>(
        &mut app,
        video_player,
        true,
        true,
        true,
        true,
        true,
        false,
        false,
        false,
        false,
        false,
        false,
    );
}

#[test]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test)]
fn test_source_change() {
    let mut app = min_test_app();

    let renderer_context = app
        .world_mut()
        .spawn(RendererSceneContext::new(
            SceneId::DUMMY,
            "hash".to_owned(),
            "storage_root".to_owned(),
            false,
            0,
            "title".to_owned(),
            IVec2::splat(0),
            HashSet::from_iter([IVec2::splat(0)]),
            vec![],
            Default::default(),
            vec![],
            Entity::PLACEHOLDER,
            0.,
            false,
            "sdk_version",
            false,
            false,
        ))
        .id();

    let video_player = app
        .world_mut()
        .spawn((
            VideoPlayer(PbVideoPlayer {
                src: "".to_owned(),
                ..Default::default()
            }),
            ContainerEntity {
                container: renderer_context,
                root: renderer_context,
                container_id: SceneEntityId::new(0, 0),
            },
            InScene,
            ShouldBePlaying::<VideoPlayer>::default(),
        ))
        .id();

    test_components::<VideoPlayer>(
        &mut app,
        video_player,
        true,
        true,
        true,
        true,
        false,
        true,
        true,
        false,
        false,
        true,
        true,
    );

    let noop_handle = app
        .world()
        .entity(video_player)
        .get::<VideoTextureOutput>()
        .unwrap()
        .0
        .clone();

    let released = watch_release::<VideoPlayer>(&mut app, video_player);
    app.world_mut()
        .entity_mut(video_player)
        .insert(VideoPlayer(PbVideoPlayer {
            src: stalled_media_url(),
            ..Default::default()
        }));
    assert_released_once(released);

    test_components::<VideoPlayer>(
        &mut app,
        video_player,
        true,
        true,
        true,
        true,
        false,
        true,
        true,
        false,
        false,
        true,
        true,
    );

    let video_handle = app
        .world()
        .entity(video_player)
        .get::<VideoTextureOutput>()
        .unwrap()
        .0
        .clone();
    assert_eq!(noop_handle, video_handle);

    app.world_mut()
        .entity_mut(video_player)
        .insert(VideoPlayer(PbVideoPlayer {
            src: LIVEKIT_CURRENT_STREAM.to_owned(),
            ..Default::default()
        }));

    test_components::<VideoPlayer>(
        &mut app,
        video_player,
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        false,
    );

    let stream_handle = app
        .world()
        .entity(video_player)
        .get::<VideoTextureOutput>()
        .unwrap()
        .0
        .clone();
    assert_ne!(video_handle, stream_handle);

    app.world_mut()
        .entity_mut(video_player)
        .insert(VideoPlayer(PbVideoPlayer {
            src: stalled_media_url(),
            ..Default::default()
        }));

    test_components::<VideoPlayer>(
        &mut app,
        video_player,
        true,
        true,
        true,
        true,
        false,
        true,
        true,
        false,
        false,
        true,
        true,
    );

    let video_handle = app
        .world()
        .entity(video_player)
        .get::<VideoTextureOutput>()
        .unwrap()
        .0
        .clone();
    assert_ne!(stream_handle, video_handle);

    app.world_mut()
        .entity_mut(video_player)
        .insert(VideoPlayer(PbVideoPlayer {
            src: stalled_media_url(),
            ..Default::default()
        }));

    test_components::<VideoPlayer>(
        &mut app,
        video_player,
        true,
        true,
        true,
        true,
        false,
        true,
        true,
        false,
        false,
        true,
        true,
    );

    let repeat_video_handle = app
        .world()
        .entity(video_player)
        .get::<VideoTextureOutput>()
        .unwrap()
        .0
        .clone();
    assert_eq!(video_handle, repeat_video_handle);
}

fn spawn_playing_video_player(app: &mut App, src: &str) -> Entity {
    let renderer_context = app
        .world_mut()
        .spawn(RendererSceneContext::new(
            SceneId::DUMMY,
            "hash".to_owned(),
            "storage_root".to_owned(),
            false,
            0,
            "title".to_owned(),
            IVec2::splat(0),
            HashSet::from_iter([IVec2::splat(0)]),
            vec![],
            Default::default(),
            vec![],
            Entity::PLACEHOLDER,
            0.,
            false,
            "sdk_version",
            false,
            false,
        ))
        .id();

    app.world_mut()
        .spawn((
            VideoPlayer(PbVideoPlayer {
                src: src.to_owned(),
                ..Default::default()
            }),
            ContainerEntity {
                container: renderer_context,
                root: renderer_context,
                container_id: SceneEntityId::new(0, 0),
            },
            InScene,
            ShouldBePlaying::<VideoPlayer>::default(),
        ))
        .id()
}

fn video_texture_output(app: &App, video_player: Entity) -> Handle<Image> {
    app.world()
        .entity(video_player)
        .get::<VideoTextureOutput>()
        .unwrap()
        .0
        .clone()
}

fn is_black(app: &App, image: &Handle<Image>) -> bool {
    let data = app
        .world()
        .resource::<Assets<Image>>()
        .get(image)
        .unwrap()
        .data
        .as_ref()
        .unwrap();
    data.as_chunks::<4>()
        .0
        .iter()
        .all(|pixel| *pixel == [0, 0, 0, 255])
}

#[test]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test)]
fn test_clearing_a_video_source_shows_black() {
    let mut app = min_test_app();
    let video_player = spawn_playing_video_player(&mut app, &stalled_media_url());
    let video_handle = video_texture_output(&app, video_player);

    app.world_mut()
        .entity_mut(video_player)
        .insert(VideoPlayer(PbVideoPlayer {
            src: "".to_owned(),
            ..Default::default()
        }));

    let cleared_handle = video_texture_output(&app, video_player);
    assert_ne!(video_handle, cleared_handle);
    assert!(is_black(&app, &cleared_handle));
}

#[test]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test)]
fn test_clearing_a_stream_source_shows_black() {
    let mut app = min_test_app();
    let video_player = spawn_playing_video_player(&mut app, LIVEKIT_CURRENT_STREAM);
    let stream_handle = video_texture_output(&app, video_player);

    app.world_mut()
        .entity_mut(video_player)
        .insert(VideoPlayer(PbVideoPlayer {
            src: "".to_owned(),
            ..Default::default()
        }));

    test_component!(app, video_player, ReceiverImage, false);
    let cleared_handle = video_texture_output(&app, video_player);
    assert_ne!(stream_handle, cleared_handle);
    assert!(is_black(&app, &cleared_handle));
}

#[test]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test)]
fn test_despawn_av_player() {
    let mut app = min_test_app();

    let renderer_context = app
        .world_mut()
        .spawn(RendererSceneContext::new(
            SceneId::DUMMY,
            "hash".to_owned(),
            "storage_root".to_owned(),
            false,
            0,
            "title".to_owned(),
            IVec2::splat(0),
            HashSet::from_iter([IVec2::splat(0)]),
            vec![],
            Default::default(),
            vec![],
            Entity::PLACEHOLDER,
            0.,
            false,
            "sdk_version",
            false,
            false,
        ))
        .id();

    let video_player = app
        .world_mut()
        .spawn((
            VideoPlayer(PbVideoPlayer {
                src: stalled_media_url(),
                ..Default::default()
            }),
            ContainerEntity {
                container: renderer_context,
                root: renderer_context,
                container_id: SceneEntityId::new(0, 0),
            },
            InScene,
            ShouldBePlaying::<VideoPlayer>::default(),
        ))
        .id();

    app.world_mut().entity_mut(video_player).despawn();
}

#[test]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test)]
fn selected_cast_track_is_a_stream_without_a_url_decoder() {
    let mut app = min_test_app();
    let screen = spawn_playing_video_player(&mut app, "livekit-video://speaker/TR_camera");
    assert!(app.world().entity(screen).contains::<Stream>());
    assert!(!app
        .world()
        .entity(screen)
        .contains::<AVSinks<VideoPlayer>>());
}

#[test]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test)]
fn selected_cast_source_switches_back_to_automatic_and_clears() {
    use livestream_manager::SelectedVideoReceiver;
    let mut app = min_test_app();
    let screen = spawn_playing_video_player(&mut app, "livekit-video://stream:camera/TR_camera");
    assert_eq!(
        app.world()
            .get::<SelectedVideoReceiver>(screen)
            .unwrap()
            .0
            .identity,
        "stream:camera"
    );
    for src in ["livekit-video://speaker/TR_screen", LIVEKIT_CURRENT_STREAM] {
        app.world_mut()
            .entity_mut(screen)
            .insert(VideoPlayer(PbVideoPlayer {
                src: src.to_owned(),
                ..Default::default()
            }));
        assert!(app.world().get::<Stream>(screen).is_some());
        assert!(app.world().get::<ActiveReceiver>(screen).is_some());
        assert!(!app
            .world()
            .entity(screen)
            .contains::<AVSinks<VideoPlayer>>());
        assert_eq!(
            app.world().get::<SelectedVideoReceiver>(screen).is_none(),
            src == LIVEKIT_CURRENT_STREAM
        );
    }
    app.world_mut()
        .entity_mut(screen)
        .insert(VideoPlayer(PbVideoPlayer::default()));
    assert!(app.world().get::<Stream>(screen).is_none());
    assert!(app.world().get::<SelectedVideoReceiver>(screen).is_none());
    assert!(app.world().get::<ReceiverImage>(screen).is_none());
    assert!(is_black(&app, &video_texture_output(&app, screen)));
}

#[test]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test)]
fn a_capture_leaves_the_players_untouched_until_it_ends() {
    use bevy::ecs::system::RunSystemOnce;
    use scene_runner::automatic_testing::SnapshotInProgress;

    let mut app = min_test_app();
    let ipfs = app.world().resource::<ipfs::IpfsResource>().clone();
    let sinks = crate::video_stream::noop_sinks::<VideoPlayer>(
        app.world().resource::<media_player::MediaPlayerSpawner>(),
        &ipfs,
        media_player::MediaPlayerOutput::AudioAndVideo {
            image: Handle::default(),
        },
    );
    let screen = app
        .world_mut()
        .spawn((sinks, VideoTextureOutput(Handle::default())))
        .id();
    // draining a player's frames marks its sinks changed
    let drained = |app: &mut App| {
        let ticks = |app: &App| {
            app.world()
                .entity(screen)
                .get_change_ticks::<AVSinks<VideoPlayer>>()
                .unwrap()
                .changed
        };
        let before = ticks(app);
        app.world_mut()
            .run_system_once(crate::video_player::play_videos)
            .unwrap();
        ticks(app) != before
    };

    app.insert_resource(SnapshotInProgress(true));
    assert!(!drained(&mut app));
    app.insert_resource(SnapshotInProgress(false));
    assert!(drained(&mut app));
}

#[cfg(all(feature = "media-player", not(target_arch = "wasm32")))]
pub(super) fn test_stalled_source_shutdown() {
    use std::{
        io::Read,
        net::TcpListener,
        time::{Duration, Instant},
    };

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let mut app = min_test_app();
    let ipfs = app.world().resource::<ipfs::IpfsResource>().clone();
    let sinks = crate::video_stream::av_sinks::<VideoPlayer>(
        app.world().resource::<media_player::MediaPlayerSpawner>(),
        &ipfs,
        format!("http://{}/stalled.mp4", listener.local_addr().unwrap()),
        "hash".to_owned(),
        media_player::MediaPlayerOutput::AudioAndVideo {
            image: Handle::default(),
        },
        true,
        false,
    );
    app.world_mut().spawn(sinks);
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut connection = loop {
        match listener.accept() {
            Ok((connection, _)) => {
                connection.set_nonblocking(false).unwrap();
                break connection;
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                assert!(
                    Instant::now() < deadline,
                    "FFmpeg never opened the local source"
                );
                std::thread::park_timeout(Duration::from_millis(10));
            }
            Err(error) => panic!("{error}"),
        }
    };
    connection
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut request = [0; 4];
    connection.read_exact(&mut request).unwrap();
    assert_eq!(&request, b"GET ");
    drop(app);
    assert!(media_player::MediaPlayer::join_all_threads(
        Duration::from_secs(10)
    ));
}

/// A url serving one second of silence, as mono 16-bit 8 kHz wav.
#[cfg(not(target_arch = "wasm32"))]
fn silent_wav_url() -> String {
    use std::io::{Read, Write};

    const SAMPLE_BYTES: u32 = 16_000;
    let mut wav = Vec::new();
    wav.extend(b"RIFF");
    wav.extend((36 + SAMPLE_BYTES).to_le_bytes());
    wav.extend(b"WAVEfmt ");
    wav.extend(16u32.to_le_bytes());
    // pcm, one channel
    wav.extend([1, 0, 1, 0]);
    wav.extend(8_000u32.to_le_bytes());
    wav.extend(16_000u32.to_le_bytes());
    // bytes per frame, bits per sample
    wav.extend([2, 0, 16, 0]);
    wav.extend(b"data");
    wav.extend(SAMPLE_BYTES.to_le_bytes());
    wav.resize(wav.len() + SAMPLE_BYTES as usize, 0);

    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/silence.wav", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        let (mut connection, _) = listener.accept().unwrap();
        let mut request = Vec::new();
        let mut byte = [0];
        while !request.ends_with(b"\r\n\r\n") {
            connection.read_exact(&mut byte).unwrap();
            request.push(byte[0]);
        }
        let head = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: audio/wav\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            wav.len()
        );
        connection.write_all(head.as_bytes()).unwrap();
        // the player may leave before it read everything
        let _ = connection.write_all(&wav);
    });
    url
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn an_opened_source_is_reported_once_with_its_scene() {
    use bevy::ecs::system::RunSystemOnce;
    use common::runtime_analytics::{MediaSourceType, RuntimeAnalytics};
    use std::time::{Duration, Instant};

    let mut app = min_test_app();
    let root = app
        .world_mut()
        .spawn(RendererSceneContext::new(
            SceneId::DUMMY,
            "hash".to_owned(),
            "storage_root".to_owned(),
            false,
            0,
            "title".to_owned(),
            IVec2::ZERO,
            HashSet::default(),
            vec![],
            Default::default(),
            vec![],
            Entity::PLACEHOLDER,
            0.,
            false,
            "sdk_version",
            false,
            false,
        ))
        .id();
    // the empty stream takes the config and position commands; the source then opens one player
    let stream = app
        .world_mut()
        .spawn((
            ContainerEntity {
                container: root,
                root,
                container_id: SceneEntityId::ROOT,
            },
            AudioStream::from(PbAudioStream::default()),
        ))
        .id();
    app.world_mut().flush();
    app.world_mut()
        .entity_mut(stream)
        .insert(crate::AudioStreamSource(silent_wav_url()));
    app.world_mut().flush();
    assert!(app
        .world()
        .entity(stream)
        .contains::<AVSinks<AudioStream>>());

    let publish = |app: &mut App| {
        app.world_mut()
            .run_system_once(crate::video_player::publish_av_player_state::<AudioStream>)
            .unwrap();
        app.world_mut()
            .resource_mut::<Events<RuntimeAnalytics>>()
            .drain()
            .collect::<Vec<_>>()
    };
    let deadline = Instant::now() + Duration::from_secs(10);
    let opened = loop {
        let events = publish(&mut app);
        if !events.is_empty() {
            break events;
        }
        assert!(Instant::now() < deadline, "the source never opened");
        std::thread::park_timeout(Duration::from_millis(10));
    };
    assert_eq!(
        opened,
        [RuntimeAnalytics::MediaStreamOpened {
            scene: root,
            video: false,
            source_type: MediaSourceType::Http,
        }]
    );
    assert!(publish(&mut app).is_empty());
}

/// An https video opens and its decoder starts: the source reaches `VsReady`.
#[cfg(all(feature = "media-player", not(target_arch = "wasm32")))]
pub(super) fn test_https_source_opens() {
    use dcl_component::proto_components::sdk::components::VideoState;

    let app = min_test_app();
    let ipfs = app.world().resource::<ipfs::IpfsResource>().clone();
    let players = app.world().resource::<media_player::MediaPlayerSpawner>();
    let mut player = players.spawn(
        &ipfs,
        media_player::MediaPlayerSource::Scene {
            path: "https://vz-7c61c1b5-d59.b-cdn.net/ccea595a-b910-4de6-b160-092819db021d/play_480p.mp4"
                .to_owned(),
            content_hash: "hash".to_owned(),
        },
        media_player::MediaPlayerOutput::AudioAndVideo {
            image: Handle::default(),
        },
    );
    let mut state = player.state_mut().clone();
    let reached = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap()
        .block_on(async {
            tokio::time::timeout(
                std::time::Duration::from_secs(30),
                state.wait_for(|state| matches!(state, VideoState::VsReady | VideoState::VsError)),
            )
            .await
            .expect("the source must open or fail within 30 s")
            .map(|state| *state)
        });
    assert_eq!(reached.ok(), Some(VideoState::VsReady));
}
