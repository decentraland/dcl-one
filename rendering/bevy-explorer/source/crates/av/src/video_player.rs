use bevy::{
    asset::RenderAssetTransferPriority,
    color::palettes::basic,
    prelude::*,
    render::{
        render_asset::RenderAssetUsages,
        render_resource::{Extent3d, TextureDimension, TextureFormat, TextureUsages},
    },
};
use common::{
    debug_panic,
    runtime_analytics::{MediaSourceType, RuntimeAnalytics},
    sets::SceneSets,
    structs::{AudioSettings, MonotonicTimestamp, PrimaryUser},
    util::ReportErr,
};
use dcl_component::proto_components::sdk::components::{PbAudioEvent, PbVideoEvent, VideoState};
use ipfs::IpfsResource;
use livestream_manager::{
    ReceiverImage, ReceiverVolume, SelectedVideoReceiver, VideoTrackSource, LIVEKIT_CURRENT_STREAM,
};
use media_player::{AVCommand, MediaImageSizing, MediaPlayerPlugin, MediaPlayerSpawner};
use scene_runner::{
    automatic_testing::SnapshotInProgress,
    renderer_context::RendererSceneContext,
    update_world::material::{update_materials, VideoTextureOutput},
    ContainerEntity, ContainingScene, SceneEntity,
};

use crate::{
    plugin::push_state_to_crdt,
    video_stream::{av_sinks, noop_sinks},
    AVPlayer, AVPlayerConfig, AVSinks, AudioStream, EngineVideo, ShouldBePlaying, Stream,
    VideoPlayer,
};

pub struct VideoPlayerPlugin;

impl Plugin for VideoPlayerPlugin {
    fn build(&self, app: &mut App) {
        if !app.is_plugin_added::<MediaPlayerPlugin>() {
            app.add_plugins(MediaPlayerPlugin);
        }
        app.add_event::<RuntimeAnalytics>();
        app.add_systems(Update, play_videos.before(update_materials));
        app.add_systems(
            Update,
            (
                publish_av_player_state::<AudioStream>,
                publish_av_player_state::<VideoPlayer>,
                publish_stream_state,
            )
                .in_set(SceneSets::Input),
        );
        app.add_systems(
            Update,
            (
                update_av_volume::<AudioStream>,
                update_av_volume::<VideoPlayer>,
            ),
        );

        app.add_observer(new_audio_stream_source);
        app.add_observer(new_video_player_source);
        app.add_observer(player_source_replaced::<AudioStream>);
        app.add_observer(player_source_replaced::<VideoPlayer>);
        app.add_observer(player_config_added::<AudioStream>);
        app.add_observer(player_config_added::<VideoPlayer>);
        app.add_observer(player_position_added::<AudioStream>);
        app.add_observer(player_position_added::<VideoPlayer>);
        app.add_observer(av_sinks_on_remove::<AudioStream>);
        app.add_observer(av_sinks_on_remove::<VideoPlayer>);
        app.add_observer(av_player_should_be_playing_on_add::<AudioStream>);
        app.add_observer(av_player_should_be_playing_on_add::<VideoPlayer>);
        app.add_observer(av_player_should_be_playing_on_remove::<AudioStream>);
        app.add_observer(av_player_should_be_playing_on_remove::<VideoPlayer>);
    }
}

fn new_audio_stream_source(
    trigger: Trigger<OnInsert, <AudioStream as AVPlayer>::Source>,
    mut commands: Commands,
    av_players: Query<(&<AudioStream as AVPlayer>::Source, &ContainerEntity)>,
    scenes: Query<&RendererSceneContext>,
    ipfs: Res<IpfsResource>,
    players: Res<MediaPlayerSpawner>,
) {
    let entity = trigger.target();

    let (source, container_entity) = av_players
        .get(entity)
        .unwrap_or_else(|e| panic!("new_audio_stream_source query failed: {e}"));
    let Ok(context) = scenes.get(container_entity.root) else {
        debug_panic!(
            "{} has an invalid link to RendererSceneContext",
            disqualified::ShortName::of::<<AudioStream as AVPlayer>::Source>()
        );
    };

    let sinks = match &(**source) {
        "" => noop_sinks::<AudioStream>(&players, &ipfs, None),
        other => av_sinks::<AudioStream>(
            &players,
            (*ipfs).clone(),
            other.to_owned(),
            context.hash.to_string(),
            None,
            true,
            false,
        ),
    };

    debug!(
        "Creating new sinks for {} targeting \"{}\"",
        entity,
        &(**source)
    );
    commands.entity(entity).try_insert(sinks);
}

fn new_video_player_source(
    trigger: Trigger<OnInsert, <VideoPlayer as AVPlayer>::Source>,
    mut commands: Commands,
    av_players: Query<(
        &<VideoPlayer as AVPlayer>::Source,
        &ContainerEntity,
        Option<&VideoTextureOutput>,
        Has<Stream>,
    )>,
    scenes: Query<&RendererSceneContext>,
    mut images: ResMut<Assets<Image>>,
    ipfs: Res<IpfsResource>,
    players: Res<MediaPlayerSpawner>,
) {
    let entity = trigger.target();

    let (source, container_entity, mut maybe_video_texture_output, has_stream) = av_players
        .get(entity)
        .unwrap_or_else(|e| panic!("new_video_player_source query failed: {e}"));
    let Ok(context) = scenes.get(container_entity.root) else {
        debug_panic!(
            "{} has an invalid link to RendererSceneContext",
            disqualified::ShortName::of::<<VideoPlayer as AVPlayer>::Source>()
        );
    };

    // Refresh the receiver when its source changes, including between live tracks.
    if has_stream {
        commands.entity(entity).try_remove::<Stream>();
        maybe_video_texture_output = None;
    }
    commands
        .entity(entity)
        .try_remove::<SelectedVideoReceiver>();
    if let Some(track) = VideoTrackSource::from_url(&context.hash, source) {
        commands
            .entity(entity)
            .try_insert(SelectedVideoReceiver(track));
        commands.entity(entity).try_insert(Stream);
        return;
    }
    if &**source == LIVEKIT_CURRENT_STREAM {
        commands.entity(entity).try_insert(Stream);
        return;
    }

    let image = match (&(**source), maybe_video_texture_output) {
        // a cleared source shows black, never the last frame of what played before
        ("", _) => images.add(video_output_image(basic::BLACK)),
        (_, Some(texture)) => {
            debug!("Reusing VideoTextureOutput.");
            texture.0.clone()
        }
        (_, None) => images.add(video_output_image(basic::FUCHSIA)),
    };
    let sinks = match &(**source) {
        "" => noop_sinks::<VideoPlayer>(&players, &ipfs, Some(image.clone())),
        other => av_sinks::<VideoPlayer>(
            &players,
            (*ipfs).clone(),
            other.to_owned(),
            context.hash.to_string(),
            Some(image.clone()),
            true,
            false,
        ),
    };

    debug!(
        "Creating new sinks for {} targeting \"{}\"",
        entity,
        &(**source)
    );
    commands
        .entity(entity)
        .try_insert((VideoTextureOutput(image), sinks));
}

/// An 8x8 image of `color` that a player's frames are copied into.
fn video_output_image(color: Srgba) -> Image {
    let mut image = Image::new_fill(
        Extent3d {
            width: 8,
            height: 8,
            depth_or_array_layers: 1,
        },
        TextureDimension::D2,
        &color.to_u8_array(),
        TextureFormat::Rgba8UnormSrgb,
        RenderAssetUsages::all(),
    );
    image.texture_descriptor.usage =
        TextureUsages::COPY_DST | TextureUsages::TEXTURE_BINDING | TextureUsages::RENDER_ATTACHMENT;
    image.transfer_priority = RenderAssetTransferPriority::Immediate;
    image
}

fn player_source_replaced<T: AVPlayer>(
    trigger: Trigger<OnReplace, T::Source>,
    mut commands: Commands,
    av_players: Query<Option<&AVSinks<T>>, With<T::Source>>,
) {
    let entity = trigger.target();
    let maybe_sinks = av_players.get(entity).unwrap_or_else(|e| {
        panic!(
            "player_source_replaced::<{}> query failed: {e}",
            disqualified::ShortName::of::<T>()
        )
    });

    debug!(
        "{}'s {} was replaced.",
        entity,
        disqualified::ShortName::of::<T::Source>(),
    );
    commands.entity(entity).try_remove::<AVSinks<T>>();

    if let Some(sinks) = maybe_sinks {
        sinks.send_command(AVCommand::Dispose).report();
    }
}

fn player_config_added<T: AVPlayer>(
    trigger: Trigger<OnInsert, T::Config>,
    mut av_players: Query<(
        &T::Config,
        Option<&AVSinks<T>>,
        Has<ShouldBePlaying<T>>,
        Has<Stream>,
        Option<&mut ReceiverVolume>,
    )>,
) {
    let entity = trigger.target();
    let (config, maybe_sinks, has_should_be_playing, has_stream, maybe_receiver_volume) =
        av_players.get_mut(entity).unwrap_or_else(|e| {
            panic!(
                "player_config_added::<{}> query failed: {e}",
                disqualified::ShortName::of::<T>()
            )
        });
    let Some(sinks) = maybe_sinks else {
        if !has_stream {
            debug_panic!(
                "Non-stream {} did not have sinks.",
                disqualified::ShortName::of::<T::Source>()
            );
        }
        if let Some(mut receiver_volume) = maybe_receiver_volume {
            debug!("Updated volume of stream.");
            **receiver_volume = config.volume();
        }
        return;
    };

    if config.playing() && has_should_be_playing {
        sinks.send_command(AVCommand::Play).report();
    } else {
        sinks.send_command(AVCommand::Pause).report();
    }
    sinks
        .send_command(AVCommand::Repeat(config.r#loop()))
        .report();
}

/// Where a player's volume is decided: its config, the user's streaming setting, and silence
/// while the user is outside its scene. The backend applies it at its output.
fn update_av_volume<T: AVPlayer>(
    mut av_players: Query<(&SceneEntity, &T::Config, &mut AVSinks<T>)>,
    containing_scene: ContainingScene,
    player: Query<Entity, With<PrimaryUser>>,
    audio_settings: Res<AudioSettings>,
) {
    let containing_scenes = player
        .single()
        .ok()
        .map(|player| containing_scene.get(player))
        .unwrap_or_default();

    for (scene, config, mut sinks) in av_players.iter_mut() {
        let volume = if containing_scenes.contains(&scene.root) {
            config.volume() * audio_settings.streaming()
        } else {
            0.0
        };
        if sinks.sent_volume != Some(volume) {
            sinks.sent_volume = Some(volume);
            sinks.send_command(AVCommand::Volume(volume)).report();
        }
    }
}

fn player_position_added<T: AVPlayer>(
    trigger: Trigger<OnInsert, T::Position>,
    av_players: Query<(&T::Position, Option<&AVSinks<T>>, Has<Stream>)>,
) {
    let entity = trigger.target();
    let (position, maybe_sinks, has_stream) = av_players.get(entity).unwrap_or_else(|e| {
        panic!(
            "player_position_added::<{}> query failed: {e}",
            disqualified::ShortName::of::<T>()
        )
    });
    let Some(sinks) = maybe_sinks else {
        if !has_stream {
            debug_panic!(
                "Non-stream {} did not have sinks.",
                disqualified::ShortName::of::<T::Source>()
            );
        }
        return;
    };

    debug!(
        "Seeking {} to {}",
        disqualified::ShortName::of::<T::Source>(),
        (**position)
    );
    sinks
        .send_command(AVCommand::Seek((**position) as f64))
        .report();
}

fn av_sinks_on_remove<T: AVPlayer>(trigger: Trigger<OnRemove, AVSinks<T>>, mut commands: Commands) {
    let entity = trigger.target();
    commands.entity(entity).try_remove::<VideoTextureOutput>();
}

fn av_player_should_be_playing_on_add<T: AVPlayer>(
    trigger: Trigger<OnAdd, ShouldBePlaying<T>>,
    av_players: Query<&AVSinks<T>, With<T>>,
) {
    let entity = trigger.target();
    let Ok(sinks) = av_players.get(entity) else {
        return;
    };

    sinks.send_command(AVCommand::Play).report();
}

/// Sends [`AVCommand::Pause`] to [`AVPlayer`]
/// on removal of [`ShouldBePlaying`]
fn av_player_should_be_playing_on_remove<T: AVPlayer>(
    trigger: Trigger<OnRemove, ShouldBePlaying<T>>,
    av_players: Query<&AVSinks<T>, With<T>>,
) {
    let entity = trigger.target();
    let Ok(sinks) = av_players.get(entity) else {
        return;
    };

    sinks.send_command(AVCommand::Pause).report();
}

/// A software-rendered capture can take several video frames to become ready: while one is in
/// progress, the requested frame stays shown and the players' bounded queues hold the rest.
fn holds_media_frames(snapshot: Option<&SnapshotInProgress>) -> bool {
    snapshot.is_some_and(|snapshot| snapshot.0)
}

fn play_videos(
    mut images: ResMut<Assets<Image>>,
    mut q: Query<(&mut AVSinks<VideoPlayer>, &mut VideoTextureOutput)>,
    snapshot: Option<Res<SnapshotInProgress>>,
) {
    if holds_media_frames(snapshot.as_deref()) {
        return;
    }

    for (mut sinks, mut output) in q.iter_mut() {
        let sinks = sinks.as_mut();
        let update = sinks
            .player
            .update_image(&mut images, MediaImageSizing::FollowSource);
        sinks.rebind_pending |= update.image_resized;
        // the materials rebind once a frame of the new size is in the image
        if update.frame_arrived && sinks.rebind_pending {
            sinks.rebind_pending = false;
            output.set_changed();
        }
    }
}

const EVENT_REPORT_FREQUENCY: f64 = 1.0;

fn newly_opened_source(
    previous: VideoState,
    current: VideoState,
    source: &str,
) -> Option<MediaSourceType> {
    let open = |state| {
        matches!(
            state,
            VideoState::VsReady | VideoState::VsPlaying | VideoState::VsPaused
        )
    };
    if open(previous) || !open(current) || source.is_empty() {
        return None;
    }
    Some(match reqwest::Url::parse(source) {
        Ok(url) if url.scheme() == "https" => MediaSourceType::Https,
        Ok(url) if url.scheme() == "http" => MediaSourceType::Http,
        Ok(_) => MediaSourceType::Other,
        Err(_) if !source.contains(':') => MediaSourceType::SceneContent,
        Err(_) => MediaSourceType::Other,
    })
}

/// The analytics event for a player of `source` whose state moved from `previous` to `current`.
fn media_stream_opened<T: AVPlayer>(
    container: &ContainerEntity,
    previous: VideoState,
    current: VideoState,
    source: &T::Source,
) -> Option<RuntimeAnalytics> {
    let source_type = newly_opened_source(previous, current, source)?;
    Some(RuntimeAnalytics::MediaStreamOpened {
        scene: container.root,
        video: T::HAS_VIDEO,
        source_type,
    })
}

fn publish_av_player_state<T: AVPlayer>(
    mut q: Query<(
        &mut AVSinks<T>,
        &T::Source,
        &ContainerEntity,
        Has<EngineVideo>,
    )>,
    mut scenes: Query<&mut RendererSceneContext>,
    time: Res<Time>,
    audio_timestamp: Res<MonotonicTimestamp<PbAudioEvent>>,
    video_timestamp: Res<MonotonicTimestamp<PbVideoEvent>>,
    mut opened: EventWriter<RuntimeAnalytics>,
) {
    for (mut video_player_sinks, source, container, is_engine_video) in q.iter_mut() {
        let AVSinks {
            player,
            sent_event,
            sent_state,
            ..
        } = video_player_sinks.as_mut();

        let Ok(mut context) = scenes.get_mut(container.root) else {
            continue;
        };

        let new_state = *player.state_mut().borrow_and_update();
        if let Some(event) = media_stream_opened::<T>(container, *sent_state, new_state, source) {
            opened.write(event);
        }
        // a video's state goes out again every second with its clock; an audio stream has no
        // clock to report, so its state goes out only when it changes
        let periodic =
            T::HAS_VIDEO && time.elapsed_secs_f64() >= *sent_event + EVENT_REPORT_FREQUENCY;
        if &new_state != sent_state || periodic {
            *sent_event = time.elapsed_secs_f64();
            *sent_state = new_state;
            if is_engine_video {
                continue;
            }
            push_state_to_crdt::<T>(
                &mut context,
                container,
                &audio_timestamp,
                &video_timestamp,
                new_state,
                Some(&*player),
            );
        }
    }
}

fn publish_stream_state(
    mut q: Query<(&mut ReceiverImage, &ContainerEntity), With<VideoPlayer>>,
    mut scenes: Query<&mut RendererSceneContext>,
    time: Res<Time>,
    audio_timestamp: Res<MonotonicTimestamp<PbAudioEvent>>,
    video_timestamp: Res<MonotonicTimestamp<PbVideoEvent>>,
) {
    for (mut receiver_image, container) in q.iter_mut() {
        let ReceiverImage {
            image: _,
            state,
            sent_event,
            sent_state,
        } = receiver_image.as_mut();

        let Ok(mut context) = scenes.get_mut(container.root) else {
            continue;
        };

        let new_state = *state.borrow_and_update();
        if &new_state != sent_state
            || time.elapsed_secs_f64() >= *sent_event + EVENT_REPORT_FREQUENCY
        {
            *sent_event = time.elapsed_secs_f64();
            *sent_state = new_state;
            push_state_to_crdt::<VideoPlayer>(
                &mut context,
                container,
                &audio_timestamp,
                &video_timestamp,
                new_state,
                None,
            );
        }
    }
}

#[cfg(test)]
mod snapshot_tests {
    use super::*;
    use crate::UNREPORTED_STATE;
    use dcl_component::SceneEntityId;

    #[test]
    fn only_a_transition_into_an_open_state_reports_the_source_category() {
        let source = "https://user:secret@example.net/stream?token=secret";
        assert_eq!(
            newly_opened_source(VideoState::VsNone, VideoState::VsLoading, source),
            None
        );
        assert_eq!(
            newly_opened_source(VideoState::VsLoading, VideoState::VsError, source),
            None
        );
        assert_eq!(
            newly_opened_source(VideoState::VsLoading, VideoState::VsReady, source),
            Some(MediaSourceType::Https)
        );
        assert_eq!(
            newly_opened_source(VideoState::VsReady, VideoState::VsPlaying, source),
            None
        );
        assert_eq!(
            newly_opened_source(VideoState::VsNone, VideoState::VsPaused, "media.ogg"),
            Some(MediaSourceType::SceneContent)
        );
    }

    #[test]
    fn a_fresh_player_reports_its_open_with_the_scene_root_and_source_category() {
        let root = Entity::from_raw(7);
        let container = ContainerEntity {
            container: Entity::from_raw(8),
            root,
            container_id: SceneEntityId::ROOT,
        };
        let opened = |video, source_type| {
            Some(RuntimeAnalytics::MediaStreamOpened {
                scene: root,
                video,
                source_type,
            })
        };
        // A replaced source gets new sinks, which start unreported and so report again.
        assert_eq!(
            media_stream_opened::<VideoPlayer>(
                &container,
                UNREPORTED_STATE,
                VideoState::VsReady,
                &crate::VideoPlayerSource("https://example.net/replacement".to_owned()),
            ),
            opened(true, MediaSourceType::Https)
        );
        assert_eq!(
            media_stream_opened::<AudioStream>(
                &container,
                UNREPORTED_STATE,
                VideoState::VsPlaying,
                &crate::AudioStreamSource("https://example.net/audio".to_owned()),
            ),
            opened(false, MediaSourceType::Https)
        );
        assert_eq!(
            media_stream_opened::<VideoPlayer>(
                &container,
                UNREPORTED_STATE,
                VideoState::VsReady,
                &crate::VideoPlayerSource("video.mp4".to_owned()),
            ),
            opened(true, MediaSourceType::SceneContent)
        );
        assert_eq!(
            media_stream_opened::<VideoPlayer>(
                &container,
                VideoState::VsReady,
                VideoState::VsPlaying,
                &crate::VideoPlayerSource("https://example.net/original".to_owned()),
            ),
            None
        );
    }

    #[test]
    fn video_frames_stay_queued_only_while_a_snapshot_is_in_progress() {
        assert!(!holds_media_frames(None));
        assert!(holds_media_frames(Some(&SnapshotInProgress(true))));
        assert!(!holds_media_frames(Some(&SnapshotInProgress(false))));
    }
}
