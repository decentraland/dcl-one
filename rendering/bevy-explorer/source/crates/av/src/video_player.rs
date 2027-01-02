use bevy::{
    asset::RenderAssetTransferPriority,
    color::palettes::basic,
    prelude::*,
    render::{
        render_asset::RenderAssetUsages,
        render_resource::{Extent3d, TextureDimension, TextureFormat, TextureUsages},
        view::RenderLayers,
    },
};
use common::{
    debug_panic,
    runtime_analytics::{MediaSourceType, RuntimeAnalytics},
    sets::SceneSets,
    structs::{AudioSettings, MonotonicTimestamp, PrimaryUser},
    util::{ReportErr, VolumePanning},
};
use dcl_component::proto_components::sdk::components::{PbAudioEvent, PbVideoEvent, VideoState};
use ipfs::IpfsResource;
use livestream_manager::{
    ReceiverImage, ReceiverVolume, SelectedVideoReceiver, VideoTrackSource, LIVEKIT_CURRENT_STREAM,
};
use media::{AVCommand, VideoData, VideoInfo};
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
        // a positioned player is heard from where it and the listener are this frame
        app.add_systems(
            PostUpdate,
            (
                update_av_volume::<AudioStream>,
                update_av_volume::<VideoPlayer>,
            )
                .after(TransformSystem::TransformPropagate),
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
    av_players: Query<(
        &AudioStream,
        &<AudioStream as AVPlayer>::Source,
        &ContainerEntity,
    )>,
    scenes: Query<&RendererSceneContext>,
    ipfs: Res<IpfsResource>,
) {
    let entity = trigger.target();

    let (av_player, source, container_entity) = av_players
        .get(entity)
        .unwrap_or_else(|e| panic!("new_audio_stream_source query failed: {e}"));
    let Ok(context) = scenes.get(container_entity.root) else {
        debug_panic!(
            "{} has an invalid link to RendererSceneContext",
            disqualified::ShortName::of::<<AudioStream as AVPlayer>::Source>()
        );
    };

    let sinks = match &(**source) {
        "" => noop_sinks::<AudioStream>((**source).to_owned(), None),
        other => av_sinks::<AudioStream>(
            (*ipfs).clone(),
            other.to_owned(),
            context.hash.to_string(),
            None,
            true,
            false,
            av_player.rolloff().is_some(),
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
        "" => noop_sinks::<VideoPlayer>((**source).to_owned(), Some(image.clone())),
        other => av_sinks::<VideoPlayer>(
            (*ipfs).clone(),
            other.to_owned(),
            context.hash.to_string(),
            Some(image.clone()),
            true,
            false,
            // every video is loaded with CORS
            false,
        ),
    };
    #[cfg(feature = "html")]
    if *sinks.state.borrow() == VideoState::VsError {
        // Resolution failed synchronously. No page element will send a clear command.
        images.insert(image.id(), video_output_image(basic::BLACK));
    }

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

/// Where a player's volume and panning are decided: its config, the user's streaming setting, its
/// distance and direction while it is spatial, and silence while the user is outside its scene or an
/// isolated view hides it.
/// The backend applies them at its output.
fn update_av_volume<T: AVPlayer>(
    mut av_players: Query<(
        &SceneEntity,
        &T,
        &T::Config,
        Option<&GlobalTransform>,
        Option<&RenderLayers>,
        &mut AVSinks<T>,
    )>,
    containing_scene: ContainingScene,
    player: Query<Entity, With<PrimaryUser>>,
    audio_settings: Res<AudioSettings>,
    pan: VolumePanning,
) {
    let containing_scenes = player
        .single()
        .ok()
        .map(|player| containing_scene.get(player))
        .unwrap_or_default();

    for (scene, av_player, config, transform, layers, mut sinks) in av_players.iter_mut() {
        let rolloff = av_player.rolloff();
        let (volume, panning) = if containing_scenes.contains(&scene.root) {
            let (gain, panning) = pan.volume_and_panning(rolloff, transform, layers);
            (
                // the gains of several listeners add up
                config.volume() * audio_settings.streaming() * gain.min(1.0),
                panning,
            )
        } else {
            (0.0, 0.5)
        };
        // sent while the player is spatial, in the user's scene or not: panning a sound can cost
        // the backend a reload, which a player that is heard the same everywhere never needs. A
        // source that is still opening reloads at once, before the user walks in; one that is open
        // and paused, as outside the scene, reloads when it next plays
        let panning = rolloff.is_some().then_some(panning);
        if sinks.sent_panning != panning {
            sinks.sent_panning = panning;
            sinks.send_command(AVCommand::Panning(panning)).report();
        }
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

fn play_videos(
    mut images: ResMut<Assets<Image>>,
    mut q: Query<(&mut AVSinks<VideoPlayer>, &mut VideoTextureOutput)>,
    snapshot: Option<Res<SnapshotInProgress>>,
) {
    // A software-rendered capture can take several video frames to become ready.
    // Keep the requested frame until readback, then resume consuming the bounded queue.
    if snapshot.is_some_and(|snapshot| snapshot.0) {
        return;
    }

    for (mut video_player_sinks, mut output) in q.iter_mut() {
        let AVSinks {
            #[cfg(feature = "ffmpeg")]
                audio: _,
            video: Some(video),
            command_sender: _,
            rate: sink_rate,
            state: _,
            sent_event: _,
            sent_volume: _,
            sent_panning: _,
            sent_state: _,
            #[cfg(feature = "html")]
                retry: _,
            _phantom,
        } = video_player_sinks.as_mut()
        else {
            continue;
        };

        let mut last_frame_received = None;
        loop {
            match video.video_receiver.try_recv() {
                Ok(VideoData::Info(VideoInfo {
                    width,
                    height,
                    rate,
                    length,
                })) => {
                    debug!("resize");
                    let image = images.get_mut(&video.image).unwrap();
                    let target_extent = Extent3d {
                        width: width.max(16),
                        height: height.max(16),
                        depth_or_array_layers: 1,
                    };
                    if image.texture_descriptor.size != target_extent {
                        debug!("resize {target_extent:?}");
                        image.data = None;
                        image.texture_descriptor.size = target_extent;
                        image.transfer_priority = RenderAssetTransferPriority::Immediate;
                        video.resized = true;
                    }
                    video.length = Some(length);
                    *sink_rate = Some(rate);
                }
                Ok(VideoData::Frame(frame, time)) => {
                    last_frame_received = Some(frame);
                    video.current_time = time;
                }
                Err(_) => break,
            }
        }

        if let Some(frame) = last_frame_received {
            trace!("set frame on {:?}", video.image);

            // no pixels: the render world copied the frame into the gpu image itself
            if let Some(pixels) = frame.data() {
                let image = images.get_mut(&video.image).unwrap();

                match &mut image.data {
                    Some(data) => {
                        data.copy_from_slice(pixels);
                        image.transfer_priority = RenderAssetTransferPriority::Priority(-2);
                    }
                    None => {
                        image.data = Some(pixels.to_owned());
                    }
                }
            }
            if video.resized {
                video.resized = false;
                output.set_changed();
            }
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
            #[cfg(feature = "ffmpeg")]
                audio: _,
            video,
            command_sender: _,
            rate: _,
            state,
            sent_event,
            sent_volume: _,
            sent_panning: _,
            sent_state,
            #[cfg(feature = "html")]
                retry: _,
            _phantom,
        } = video_player_sinks.as_mut();

        let Ok(mut context) = scenes.get_mut(container.root) else {
            continue;
        };

        let new_state = *state.borrow_and_update();
        if let Some(source_type) = newly_opened_source(*sent_state, new_state, source) {
            opened.write(RuntimeAnalytics::MediaStreamOpened {
                scene: container.root,
                video: T::HAS_VIDEO,
                source_type,
            });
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
                video.as_mut(),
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
    use bevy::diagnostic::FrameCount;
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

    #[cfg(feature = "ffmpeg")]
    #[test]
    fn source_replacement_reports_the_scene_root_and_source_category() {
        fn scene(world: &mut World) -> Entity {
            let root = world.spawn_empty().id();
            world.entity_mut(root).insert(RendererSceneContext::new(
                dcl_types::SceneId(root),
                "media-test".to_owned(),
                String::new(),
                false,
                0,
                String::new(),
                IVec2::ZERO,
                default(),
                Vec::new(),
                default(),
                Vec::new(),
                root,
                0.,
                false,
                "",
                false,
                false,
            ));
            root
        }

        fn ready<T: AVPlayer>(world: &mut World, root: Entity, source: T::Source) -> Entity {
            let mut sinks = noop_sinks::<T>(String::new(), None);
            sinks.state = tokio::sync::watch::channel(VideoState::VsReady).1;
            world
                .spawn((
                    sinks,
                    source,
                    ContainerEntity {
                        container: root,
                        root,
                        container_id: SceneEntityId::ROOT,
                    },
                ))
                .id()
        }

        let mut app = App::new();
        app.init_resource::<Time>()
            .init_resource::<MonotonicTimestamp<PbAudioEvent>>()
            .init_resource::<MonotonicTimestamp<PbVideoEvent>>()
            .add_event::<RuntimeAnalytics>()
            .add_systems(
                Update,
                (
                    publish_av_player_state::<VideoPlayer>,
                    publish_av_player_state::<AudioStream>,
                ),
            );
        let root = scene(app.world_mut());
        let first = ready::<VideoPlayer>(
            app.world_mut(),
            root,
            crate::VideoPlayerSource("https://example.net/original".to_owned()),
        );
        ready::<VideoPlayer>(
            app.world_mut(),
            root,
            crate::VideoPlayerSource("https://example.net/another-first-open".to_owned()),
        );
        app.update();
        assert_eq!(
            app.world_mut()
                .resource_mut::<Events<RuntimeAnalytics>>()
                .drain()
                .collect::<Vec<_>>(),
            vec![
                RuntimeAnalytics::MediaStreamOpened {
                    scene: root,
                    video: true,
                    source_type: MediaSourceType::Https,
                };
                2
            ]
        );

        app.world_mut().despawn(first);
        for path in ["replacement", "another"] {
            ready::<VideoPlayer>(
                app.world_mut(),
                root,
                crate::VideoPlayerSource(format!("https://example.net/{path}")),
            );
        }
        ready::<AudioStream>(
            app.world_mut(),
            root,
            crate::AudioStreamSource("https://example.net/audio".to_owned()),
        );
        let second_scene = scene(app.world_mut());
        ready::<VideoPlayer>(
            app.world_mut(),
            second_scene,
            crate::VideoPlayerSource("https://example.net/video".to_owned()),
        );
        ready::<VideoPlayer>(
            app.world_mut(),
            root,
            crate::VideoPlayerSource("video.mp4".to_owned()),
        );
        app.update();
        let events: Vec<_> = app
            .world_mut()
            .resource_mut::<Events<RuntimeAnalytics>>()
            .drain()
            .collect();
        assert_eq!(events.len(), 5);
        for (scene, video, source_type) in [
            (root, true, MediaSourceType::Https),
            (root, false, MediaSourceType::Https),
            (second_scene, true, MediaSourceType::Https),
            (root, true, MediaSourceType::SceneContent),
        ] {
            assert!(events.contains(&RuntimeAnalytics::MediaStreamOpened {
                scene,
                video,
                source_type
            }));
        }
    }

    #[test]
    fn playback_config_preserves_the_frame_rate_from_video_metadata() {
        let mut app = App::new();
        app.add_observer(player_config_added::<VideoPlayer>);
        let mut sinks = noop_sinks::<VideoPlayer>(String::new(), Some(Handle::default()));
        sinks.rate = Some(24.0);
        let player = app.world_mut().spawn(sinks).id();
        app.world_mut()
            .entity_mut(player)
            .insert(crate::VideoPlayerConfig {
                playing: false,
                volume: 0.5,
                playback_rate: 2.0,
                r#loop: true,
            });
        assert_eq!(
            app.world()
                .get::<AVSinks<VideoPlayer>>(player)
                .unwrap()
                .rate,
            Some(24.0)
        );
    }

    #[test]
    fn holds_video_updates_until_snapshot_readback_finishes() {
        let mut app = App::new();
        app.init_resource::<Assets<Image>>()
            .init_resource::<FrameCount>()
            .add_systems(Update, play_videos);
        let image = app
            .world_mut()
            .resource_mut::<Assets<Image>>()
            .add(Image::new_fill(
                Extent3d {
                    width: 16,
                    height: 16,
                    depth_or_array_layers: 1,
                },
                TextureDimension::D2,
                &[0, 0, 0, 255],
                TextureFormat::Rgba8UnormSrgb,
                RenderAssetUsages::all(),
            ));
        let (sender, receiver) = tokio::sync::mpsc::channel(10);
        let (commands, _commands_rx) = tokio::sync::mpsc::unbounded_channel();
        let (_state_sender, state_receiver) = tokio::sync::watch::channel(VideoState::VsLoading);
        app.world_mut().spawn((
            AVSinks::<VideoPlayer> {
                #[cfg(feature = "ffmpeg")]
                audio: None,
                video: Some(crate::video_stream::VideoSink {
                    source: "fixture.mp4".to_owned(),
                    video_receiver: receiver,
                    image: image.clone(),
                    current_time: -1.0,
                    length: None,
                    resized: false,
                }),
                command_sender: Some(commands),
                rate: None,
                state: state_receiver,
                sent_event: 0.,
                sent_state: VideoState::VsLoading,
                sent_volume: None,
                sent_panning: None,
                #[cfg(feature = "html")]
                retry: tokio::sync::watch::channel(Default::default()).1,
                _phantom: Default::default(),
            },
            ContainerEntity {
                container: Entity::PLACEHOLDER,
                root: Entity::PLACEHOLDER,
                container_id: SceneEntityId::ROOT,
            },
            VideoTextureOutput(image.clone()),
        ));
        let queue_size = |width| {
            assert!(sender
                .try_send(VideoData::Info(VideoInfo {
                    width,
                    height: 16,
                    rate: 30.0,
                    length: 4.0,
                }))
                .is_ok());
        };
        let width = |app: &App| {
            app.world()
                .resource::<Assets<Image>>()
                .get(&image)
                .unwrap()
                .texture_descriptor
                .size
                .width
        };

        // Normal playback has no capture resource and consumes queued updates.
        queue_size(32);
        app.update();
        assert_eq!(width(&app), 32);

        app.insert_resource(SnapshotInProgress(true));
        queue_size(64);
        for _ in 0..4 {
            app.update();
            assert_eq!(width(&app), 32);
        }

        app.world_mut().resource_mut::<SnapshotInProgress>().0 = false;
        app.update();
        assert_eq!(width(&app), 64);
    }
}

#[cfg(test)]
mod spatial_tests {
    use super::*;
    use common::{
        structs::{IsolatedView, PrimaryCameraRes},
        util::AudioReceiver,
    };
    use dcl_component::{
        proto_components::sdk::components::{PbAudioStream, PbVideoPlayer},
        SceneEntityId,
    };
    use dcl_types::SceneId;
    use scene_runner::initialize_scene::{
        LiveScenes, PortableKind, PortableScenes, PortableSource, ScenePointers,
    };
    use tokio::sync::mpsc::UnboundedReceiver;

    /// The three spatial fields, as a scene writes them.
    #[derive(Clone, Copy, Default)]
    struct Spatial {
        spatial: Option<bool>,
        min: Option<f32>,
        max: Option<f32>,
    }

    trait SpatialPlayer: AVPlayer {
        fn at_half_volume(spatial: Spatial) -> Self;
    }

    impl SpatialPlayer for AudioStream {
        fn at_half_volume(spatial: Spatial) -> Self {
            PbAudioStream {
                url: "https://example.com/stream".to_owned(),
                volume: Some(0.5),
                spatial: spatial.spatial,
                spatial_min_distance: spatial.min,
                spatial_max_distance: spatial.max,
                ..Default::default()
            }
            .into()
        }
    }

    impl SpatialPlayer for VideoPlayer {
        fn at_half_volume(spatial: Spatial) -> Self {
            PbVideoPlayer {
                src: "https://example.com/video".to_owned(),
                volume: Some(0.5),
                spatial: spatial.spatial,
                spatial_min_distance: spatial.min,
                spatial_max_distance: spatial.max,
                ..Default::default()
            }
            .into()
        }
    }

    /// One player of the scene the user is in, with the listener at the origin facing -z, and the
    /// commands the player is sent.
    struct Setup {
        app: App,
        player: Entity,
        commands: UnboundedReceiver<AVCommand>,
    }

    impl Setup {
        fn new<T: SpatialPlayer>(spatial: Spatial, at: Vec3) -> Self {
            let mut app = App::new();
            app.init_resource::<AudioSettings>()
                .init_resource::<ScenePointers>()
                .add_systems(Update, update_av_volume::<T>);
            let world = app.world_mut();
            let scene = world.spawn_empty().id();
            let mut live = LiveScenes::default();
            live.scenes.insert("scene".to_owned(), scene);
            world.insert_resource(live);
            let mut portables = PortableScenes::default();
            portables.insert(
                "scene".to_owned(),
                PortableSource {
                    pid: "scene".to_owned(),
                    parent_scene: None,
                    ens: None,
                    super_user: false,
                    kind: PortableKind::Startup,
                    realm_name: None,
                },
            );
            world.insert_resource(portables);
            world.spawn((PrimaryUser::default(), GlobalTransform::IDENTITY));
            let camera = world
                .spawn((GlobalTransform::IDENTITY, AudioReceiver::default()))
                .id();
            world.insert_resource(PrimaryCameraRes(camera));

            let component = T::at_half_volume(spatial);
            let (sender, commands) = tokio::sync::mpsc::unbounded_channel();
            let mut sinks = noop_sinks::<T>(String::new(), None);
            sinks.command_sender = Some(sender);
            let player = world
                .spawn((
                    component.config(),
                    component,
                    sinks,
                    SceneEntity {
                        root: scene,
                        scene_id: SceneId(scene),
                        id: SceneEntityId::new(512, 0),
                    },
                    GlobalTransform::from_translation(at),
                ))
                .id();
            Self {
                app,
                player,
                commands,
            }
        }

        fn write<T: SpatialPlayer>(&mut self, spatial: Spatial) {
            self.app
                .world_mut()
                .entity_mut(self.player)
                .insert(T::at_half_volume(spatial));
        }

        fn move_to(&mut self, at: Vec3) {
            *self
                .app
                .world_mut()
                .get_mut::<GlobalTransform>(self.player)
                .unwrap() = GlobalTransform::from_translation(at);
        }

        /// The commands one frame sends.
        fn frame(&mut self) -> Vec<AVCommand> {
            self.app.update();
            std::iter::from_fn(|| self.commands.try_recv().ok()).collect()
        }

        /// The volume one frame sends.
        fn volume(&mut self) -> Option<f32> {
            self.frame().into_iter().find_map(|command| match command {
                AVCommand::Volume(volume) => Some(volume),
                _ => None,
            })
        }
    }

    fn assert_volume(sent: Option<f32>, expected: f32, case: &str) {
        assert!(
            sent.is_some_and(|sent| (sent - expected).abs() < 1e-5),
            "{case}: sent {sent:?}, expected {expected}"
        );
    }

    /// Full volume to the minimum distance, a straight line to silence at the maximum.
    fn fades_between_its_distances<T: SpatialPlayer>() {
        for (min, max, distance, gain) in [
            (Some(10.0), Some(30.0), 5.0, 1.0),
            (Some(10.0), Some(30.0), 10.0, 1.0),
            (Some(10.0), Some(30.0), 15.0, 0.75),
            (Some(10.0), Some(30.0), 25.0, 0.25),
            (Some(10.0), Some(30.0), 30.0, 0.0),
            (Some(10.0), Some(30.0), 45.0, 0.0),
            // unset distances are 0 and 60 m
            (None, None, 15.0, 0.75),
            (None, None, 60.0, 0.0),
        ] {
            let spatial = Spatial {
                spatial: Some(true),
                min,
                max,
            };
            let mut setup = Setup::new::<T>(spatial, Vec3::NEG_Z * distance);
            assert_volume(
                setup.volume(),
                0.5 * gain,
                &format!("{min:?} to {max:?} at {distance} m"),
            );
        }
    }

    #[test]
    fn a_spatial_audio_stream_fades_between_its_distances() {
        fades_between_its_distances::<AudioStream>();
    }

    #[test]
    fn a_spatial_video_fades_between_its_distances() {
        fades_between_its_distances::<VideoPlayer>();
    }

    /// Each field takes effect while the player plays, and so does its movement.
    fn follows_changes_while_it_plays<T: SpatialPlayer>() {
        let mut setup = Setup::new::<T>(Spatial::default(), Vec3::NEG_Z * 20.0);
        assert_volume(setup.volume(), 0.5, "not spatial");

        let mut spatial = Spatial {
            spatial: Some(true),
            ..Default::default()
        };
        setup.write::<T>(spatial);
        assert_volume(setup.volume(), 0.5 * 40.0 / 60.0, "spatial turned on");

        spatial.max = Some(40.0);
        setup.write::<T>(spatial);
        assert_volume(setup.volume(), 0.25, "maximum moved in");

        spatial.min = Some(20.0);
        setup.write::<T>(spatial);
        assert_volume(setup.volume(), 0.5, "minimum moved out");

        setup.move_to(Vec3::NEG_Z * 30.0);
        assert_volume(setup.volume(), 0.25, "moved away");

        spatial.spatial = Some(false);
        setup.write::<T>(spatial);
        assert_volume(setup.volume(), 0.5, "spatial turned off");
    }

    #[test]
    fn a_playing_audio_stream_follows_spatial_changes() {
        follows_changes_while_it_plays::<AudioStream>();
    }

    #[test]
    fn a_playing_video_follows_spatial_changes() {
        follows_changes_while_it_plays::<VideoPlayer>();
    }

    /// The panning follows the side the player is on, and one whose `spatial` is turned off is
    /// told to play its sound as it is.
    fn pans_to_its_side<T: SpatialPlayer>() {
        let mut spatial = Spatial {
            spatial: Some(true),
            ..Default::default()
        };
        let mut setup = Setup::new::<T>(spatial, Vec3::X * 15.0);
        let sent = |setup: &mut Setup| {
            setup.frame().into_iter().find_map(|command| match command {
                AVCommand::Panning(panning) => Some(panning),
                _ => None,
            })
        };
        let expect = |setup: &mut Setup, expected: f32, case: &str| {
            let sent = sent(setup).flatten();
            assert!(
                sent.is_some_and(|sent| (sent - expected).abs() < 1e-5),
                "{case}: sent {sent:?}, expected {expected}"
            );
        };
        expect(&mut setup, 1.0, "to the right");
        setup.move_to(Vec3::NEG_X * 15.0);
        expect(&mut setup, 0.0, "to the left");
        setup.move_to(Vec3::NEG_Z * 15.0);
        expect(&mut setup, 0.5, "ahead");
        setup.move_to(Vec3::X * 15.0);
        expect(&mut setup, 1.0, "to the right again");
        spatial.spatial = Some(false);
        setup.write::<T>(spatial);
        assert_eq!(sent(&mut setup), Some(None), "spatial turned off");
        setup.move_to(Vec3::NEG_X * 15.0);
        assert_eq!(sent(&mut setup), None, "moved while not spatial");
    }

    #[test]
    fn a_spatial_audio_stream_pans_to_its_side() {
        pans_to_its_side::<AudioStream>();
    }

    #[test]
    fn a_spatial_video_pans_to_its_side() {
        pans_to_its_side::<VideoPlayer>();
    }

    /// Outside the user's scene a spatial player is silent. The backend is told that it is spatial
    /// all the same, so that a source that is still opening reloads before the user walks in.
    #[test]
    fn a_spatial_player_is_silent_outside_its_scene() {
        let mut setup = Setup::new::<VideoPlayer>(
            Spatial {
                spatial: Some(true),
                ..Default::default()
            },
            Vec3::X * 15.0,
        );
        setup.app.insert_resource(PortableScenes::default());
        let sent = setup.frame();
        assert!(
            matches!(
                sent[..],
                [AVCommand::Panning(Some(0.5)), AVCommand::Volume(0.0)]
            ),
            "{sent:?}"
        );
    }

    #[test]
    fn a_player_out_of_an_isolated_view_is_silent() {
        let mut setup = Setup::new::<VideoPlayer>(Spatial::default(), Vec3::ZERO);
        let volume = setup.volume();
        assert!(volume.is_some_and(|volume| volume > 0.0));
        for (shown, expected) in [(true, Some(0.0)), (false, volume)] {
            setup
                .app
                .insert_resource(IsolatedView { shown, ..default() });
            assert_eq!(setup.volume(), expected, "isolated: {shown}");
        }
    }

    /// A scene's camera can listen beside the user's: a player near both is no louder than full.
    #[test]
    fn a_player_near_two_listeners_plays_at_full_volume() {
        let spatial = Spatial {
            spatial: Some(true),
            min: Some(10.0),
            ..Default::default()
        };
        let mut setup = Setup::new::<VideoPlayer>(spatial, Vec3::NEG_Z * 5.0);
        setup
            .app
            .world_mut()
            .spawn((GlobalTransform::IDENTITY, AudioReceiver::default()));
        assert_volume(setup.volume(), 0.5, "beside two listeners");
    }

    /// A player that never was spatial is sent its volume once, wherever it is.
    #[test]
    fn a_player_that_is_not_spatial_is_sent_its_volume_alone() {
        for spatial in [None, Some(false)] {
            let mut setup = Setup::new::<VideoPlayer>(
                Spatial {
                    spatial,
                    min: Some(1.0),
                    max: Some(2.0),
                },
                Vec3::X * 50.0,
            );
            let sent = setup.frame();
            assert!(
                matches!(sent[..], [AVCommand::Volume(0.5)]),
                "{spatial:?}: {sent:?}"
            );
            setup.move_to(Vec3::NEG_X * 5.0);
            assert!(setup.frame().is_empty(), "{spatial:?}");
        }
    }
}
