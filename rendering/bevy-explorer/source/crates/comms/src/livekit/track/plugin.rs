use bevy::{
    ecs::{error::debug, relationship::Relationship, system::entity_command},
    prelude::*,
    render::render_resource::Extent3d,
};
#[cfg(target_arch = "wasm32")]
use common::structs::AudioSettings;
use common::{debug_panic, util::AsH160};
use dcl_component::proto_components::sdk::components::VideoState;
use livestream_manager::{
    ActiveAudioTransmitter, ActiveTransmitter, ActiveVideoCast, AudioTransmitterKind,
    AudioTransmitterVolume, AutomaticVideoShown, SelectedVideoTransmitter,
    TransmissionImageResized, TransmitterKind, VideoTrackSource,
};
#[cfg(target_arch = "wasm32")]
use media::VideoData;
#[cfg(not(target_arch = "wasm32"))]
use {
    bevy::ecs::world::OnDespawn,
    kira::sound::streaming::StreamingSoundData,
    livekit::{
        track::{RemoteTrack, TrackKind, TrackSource},
        webrtc::video_frame::VideoBuffer,
    },
    tokio::sync::{mpsc, oneshot},
};

#[cfg(not(target_arch = "wasm32"))]
use crate::livekit::{
    kira_bridge::kira_thread,
    livekit_bridge::{livekit_video_thread, AudioPumpCancel, AudioTrackKiraBridge, I420BufferExt},
    track::{AudioStreamingHandle, LivekitTrackTask, OpenAudioSender, VideoFrameReceiver},
    LivekitAudioManager,
};
#[cfg(target_arch = "wasm32")]
use crate::livekit::{
    track::{HtmlMediaEntity, SelectedHtmlMediaEntity, StartVideoOutputs},
    web::{RemoteTrack, TrackKind, TrackSource},
};
#[cfg(not(target_arch = "wasm32"))]
use crate::voice_chat::VoiceRoom;
#[cfg(target_arch = "wasm32")]
use crate::voice_chat::VoiceRoomTrack;
use crate::{
    global_crdt::{PlayerMessage, PlayerUpdate},
    livekit::{
        participant::{ActiveSpeaker, HostedBy, LivekitParticipant, ParticipantIndex},
        plugin::{PlayerUpdateTask, PlayerUpdateTasksMut},
        track::{
            Audio, Camera, LivekitTrack, Microphone, PublishedBy, Publishing, ScreenshareAudio,
            ScreenshareVideo, SubscribeToAudioTrack, SubscribeToTrack, Subscribed, Subscribing,
            TrackPublished, TrackSubscribed, TrackUnpublished, TrackUnsubscribed,
            UnsubscribeToTrack, Unsubscribed, Unsubscribing, Video,
        },
        LivekitRuntimeRes,
    },
};

pub struct LivekitTrackPlugin;

impl Plugin for LivekitTrackPlugin {
    fn build(&self, app: &mut App) {
        app.add_observer(track_published);
        app.add_observer(track_unpublished);
        app.add_observer(track_subscribed);
        app.add_observer(track_unsubscribed);
        app.add_observer(subscribe_to_audio_track);
        app.add_observer(subscribe_to_track);
        app.add_observer(unsubscribe_to_track);

        #[cfg(not(target_arch = "wasm32"))]
        app.add_systems(Update, subscribed_audio_track_with_open_sender);
        // a headless app has no LivekitAudioManager (see LivekitPlugin)
        #[cfg(not(target_arch = "wasm32"))]
        if app
            .world()
            .get_resource::<common::structs::NoRenderApp>()
            .is_none()
        {
            app.add_observer(audio_track_is_now_subscribed);
        }
        #[cfg(not(target_arch = "wasm32"))]
        app.add_observer(audio_track_unpublished);
        #[cfg(not(target_arch = "wasm32"))]
        app.add_observer(audio_track_unsubscribed);
        app.add_observer(video_track_is_now_subscribed);
        app.add_observer(video_track_is_now_unsubscribed);
        #[cfg(target_arch = "wasm32")]
        app.add_observer(start_video_outputs);
        app.add_observer(video_output_demanded::<SelectedVideoTransmitter>);
        app.add_observer(selected_transmitter_removed);
        app.add_observer(video_output_demanded::<AutomaticVideoShown>);
        app.add_observer(automatic_video_hidden);

        app.add_observer(active_transmitter_added);
        app.add_observer(active_transmitter_removed);

        #[cfg(not(target_arch = "wasm32"))]
        app.add_systems(Update, copy_frame);
        // a headless app shows no video
        #[cfg(target_arch = "wasm32")]
        if app
            .world()
            .get_resource::<common::structs::NoRenderApp>()
            .is_none()
        {
            app.add_systems(Update, queue_frame_copy);
        }

        app.add_observer(on_active_audio_transmitter_add);
        app.add_observer(on_active_audio_transmitter_remove);

        app.add_systems(Update, update_track_volume);
    }
}

/// Resolves a track entity published by `participant_sid` in `room` through the room's
/// `ParticipantIndex` and that participant's `Publishing` relationship.
fn find_published_track_by_sid<P, T>(
    room: Entity,
    participant_sid: &str,
    rooms: &Query<&ParticipantIndex>,
    participants: &Query<(&P, Option<&Publishing>)>,
    tracks: &Query<(Entity, &T)>,
    matches_participant: impl Fn(&P) -> bool,
    matches_track: impl Fn(&T) -> bool,
) -> Option<(Entity, Entity)>
where
    P: Component,
    T: Component,
{
    let index = rooms.get(room).ok()?;
    let participant_entity = index.get_by_sid(participant_sid)?;
    let (participant, publishing) = participants.get(participant_entity).ok()?;
    if !matches_participant(participant) {
        return None;
    }
    let publishing = publishing?;
    let track_entity = tracks
        .iter_many(publishing.collection())
        .find_map(|(entity, track)| matches_track(track).then_some(entity))?;
    Some((participant_entity, track_entity))
}

fn track_published(
    trigger: Trigger<TrackPublished>,
    mut commands: Commands,
    rooms: Query<&ParticipantIndex>,
    participants: Query<(&LivekitParticipant, Has<ActiveSpeaker>)>,
    scene_rooms: Query<&crate::SceneRoom>,
    transport_senders: crate::global_crdt::TransportSenders,
    mut player_update_tasks: PlayerUpdateTasksMut,
    livekit_runtime: LivekitRuntimeRes,
) {
    let TrackPublished {
        room,
        participant,
        track,
    } = trigger.event();

    let participant_sid = participant.sid();
    let Some((participant_entity, has_active_speaker)) = rooms
        .get(*room)
        .ok()
        .and_then(|index| index.get_by_sid(participant_sid.as_str()))
        .and_then(|entity| {
            participants
                .get(entity)
                .ok()
                .filter(|(livekit_participant, _)| livekit_participant.sid() == participant_sid)
                .map(|(_, has_active_speaker)| (entity, has_active_speaker))
        })
    else {
        debug_panic!("No participant entity with sid {}.", participant_sid);
    };

    let room_entity = *room;

    let identity = participant.identity();
    let identity_str = identity.as_str();

    debug!(
        "{} ({}) published {:?} ({:?}) track {}.",
        participant.sid(),
        identity,
        track.kind(),
        track.source(),
        track.sid(),
    );
    let mut entity_cmd = commands.spawn((
        LivekitTrack {
            track: track.clone(),
        },
        PublishedBy(participant_entity),
        Unsubscribed,
    ));
    match track.kind() {
        TrackKind::Audio => {
            entity_cmd.try_insert(Audio);
        }
        TrackKind::Video => {
            entity_cmd.try_insert(Video);
            if let Ok(scene_room) = scene_rooms.get(room_entity) {
                entity_cmd.try_insert(VideoTrackSource {
                    scene_hash: scene_room.0.to_string(),
                    identity: identity_str.to_owned(),
                    track_sid: track.sid().to_string(),
                });
            }
        }
    }
    match track.source() {
        TrackSource::Microphone => {
            entity_cmd.try_insert(Microphone);
            if identity_str.starts_with("presentation-bot:") || identity_str.starts_with("stream:")
            {
                entity_cmd.insert(AudioTransmitterKind::Cast);
            } else if identity_str.ends_with("-streamer") {
                entity_cmd.insert(AudioTransmitterKind::Stream);
            }
        }
        TrackSource::Camera => {
            entity_cmd.try_insert(Camera);
            if identity_str.starts_with("stream:") {
                entity_cmd.try_insert(TransmitterKind::VideoCast);
                if has_active_speaker {
                    entity_cmd.try_insert(ActiveVideoCast);
                }
            } else if identity_str.ends_with("-streamer") {
                entity_cmd.try_insert(TransmitterKind::Stream);
            }
        }
        TrackSource::ScreenshareAudio => {
            entity_cmd.try_insert(ScreenshareAudio);
            if identity_str.starts_with("presentation-bot:") || identity_str.starts_with("stream:")
            {
                entity_cmd.insert(AudioTransmitterKind::Cast);
            } else if identity_str.ends_with("-streamer") {
                entity_cmd.insert(AudioTransmitterKind::Stream);
            }
        }
        TrackSource::Screenshare => {
            entity_cmd.try_insert(ScreenshareVideo);
            if identity_str.starts_with("presentation-bot:") {
                entity_cmd.try_insert(TransmitterKind::Presentation);
            } else {
                entity_cmd.try_insert(TransmitterKind::Screenshare);
            }
        }
        source => warn!("Track {} had {:?} source.", track.sid(), source),
    }

    let maybe_address = identity_str.as_h160();
    if track.kind() == TrackKind::Audio && maybe_address.is_some() {
        #[expect(
            clippy::unnecessary_unwrap,
            reason = "No let chains in current version."
        )]
        let address = maybe_address.unwrap();

        let Some(sender) = transport_senders.get(room_entity) else {
            return;
        };
        #[cfg(target_arch = "wasm32")]
        if track.source() == TrackSource::Microphone {
            entity_cmd.try_insert(ProximityMicrophone::default());
        }
        let task = livekit_runtime.spawn(async move {
            sender
                .send(
                    PlayerUpdate {
                        transport_id: room_entity,
                        message: PlayerMessage::AudioStreamAvailable {
                            transport: room_entity,
                        },
                        address,
                    }
                    .into(),
                )
                .await
        });
        player_update_tasks.push(PlayerUpdateTask {
            runtime: (*livekit_runtime).clone(),
            task,
        });
    }
}

fn track_unpublished(
    trigger: Trigger<TrackUnpublished>,
    mut commands: Commands,
    rooms: Query<&ParticipantIndex>,
    participants: Query<(&LivekitParticipant, Option<&Publishing>)>,
    tracks: Query<(Entity, &LivekitTrack)>,
    transport_senders: crate::global_crdt::TransportSenders,
    mut player_update_tasks: PlayerUpdateTasksMut,
    livekit_runtime: LivekitRuntimeRes,
) {
    let TrackUnpublished {
        room,
        participant,
        track,
    } = trigger.event();

    let participant_sid = participant.sid();
    let track_sid = track.sid();
    let Some((_, entity)) = find_published_track_by_sid(
        *room,
        participant_sid.as_str(),
        &rooms,
        &participants,
        &tracks,
        |livekit_participant| livekit_participant.sid() == participant_sid,
        |livekit_track| livekit_track.sid() == track_sid,
    ) else {
        debug_panic!(
            "No track entity with sid {} published by {}.",
            track_sid,
            participant_sid
        );
    };
    let room_entity = *room;

    debug!(
        "{} ({}) unpublished {:?} track {}.",
        participant.sid(),
        participant.identity(),
        track.kind(),
        track.sid(),
    );
    commands.entity(entity).despawn();

    let maybe_address = participant.identity().as_str().as_h160();
    if maybe_address.is_some() && track.kind() == TrackKind::Audio {
        #[expect(
            clippy::unnecessary_unwrap,
            reason = "No let chains in current version."
        )]
        let address = maybe_address.unwrap();

        let Some(sender) = transport_senders.get(room_entity) else {
            return;
        };
        let task = livekit_runtime.spawn(async move {
            sender
                .send(
                    PlayerUpdate {
                        transport_id: room_entity,
                        message: PlayerMessage::AudioStreamUnavailable {
                            transport: room_entity,
                        },
                        address,
                    }
                    .into(),
                )
                .await
        });

        player_update_tasks.push(PlayerUpdateTask {
            runtime: (*livekit_runtime).clone(),
            task,
        });
    }
}

fn track_subscribed(
    trigger: Trigger<TrackSubscribed>,
    mut commands: Commands,
    rooms: Query<&ParticipantIndex>,
    participants: Query<(&LivekitParticipant, Option<&Publishing>)>,
    tracks: Query<(Entity, &LivekitTrack)>,
) {
    let TrackSubscribed {
        room,
        participant,
        track,
    } = trigger.event();

    let participant_sid = participant.sid();
    let track_sid = track.sid();
    let Some((_, entity)) = find_published_track_by_sid(
        *room,
        participant_sid.as_str(),
        &rooms,
        &participants,
        &tracks,
        |livekit_participant| livekit_participant.sid() == participant_sid,
        |subscribing| subscribing.sid() == track_sid,
    ) else {
        debug_panic!("No subscribing track with sid {}.", track_sid);
    };

    debug!("Subscribed to track {}.", track_sid);
    // the page's snapshot now carries the subscribed RemoteTrack
    #[cfg(target_arch = "wasm32")]
    commands.entity(entity).try_insert(LivekitTrack {
        track: track.clone(),
    });
    commands.entity(entity).try_insert(Subscribed);
}

fn track_unsubscribed(
    trigger: Trigger<TrackUnsubscribed>,
    mut commands: Commands,
    rooms: Query<&ParticipantIndex>,
    participants: Query<(&LivekitParticipant, Option<&Publishing>)>,
    tracks: Query<(Entity, &LivekitTrack)>,
) {
    let TrackUnsubscribed {
        room,
        participant,
        track,
    } = trigger.event();

    let participant_sid = participant.sid();
    let track_sid = track.sid();
    let Some((_, entity)) = find_published_track_by_sid(
        *room,
        participant_sid.as_str(),
        &rooms,
        &participants,
        &tracks,
        |livekit_participant| livekit_participant.sid() == participant_sid,
        |unsubscribing| unsubscribing.sid() == track_sid,
    ) else {
        debug_panic!("No unsubscribing track with sid {}.", track_sid);
    };

    debug!("Unsubscribed to track {}.", track_sid);
    #[cfg(target_arch = "wasm32")]
    commands.entity(entity).try_insert(LivekitTrack {
        track: track.clone(),
    });
    commands.entity(entity).try_insert(Unsubscribed);
}

fn subscribe_to_audio_track(
    mut trigger: Trigger<SubscribeToAudioTrack>,
    mut commands: Commands,
    tracks: Query<(&LivekitTrack, &PublishedBy), With<Audio>>,
    participants: Query<&HostedBy>,
    data_only_rooms: Query<(), With<crate::private_chat::PrivateChatRoom>>,
    livekit_runtime: LivekitRuntimeRes,
) {
    let entity = trigger.target();
    let SubscribeToAudioTrack {
        #[cfg(not(target_arch = "wasm32"))]
        sender,
    } = trigger.event_mut();

    if entity == Entity::PLACEHOLDER {
        error!(
            "SubscribeToAudioTrack is an entity event. Call it with 'Commands::trigger_targets'."
        );
        return;
    }
    let Ok((track, publisher)) = tracks.get(entity) else {
        error!(
            "Can't subscribe to audio track {} because it is not a track.",
            entity
        );
        return;
    };
    if participants
        .get(publisher.get())
        .is_ok_and(|room| data_only_rooms.contains(room.get()))
    {
        return;
    }

    debug!("Subscribing to audio track {}", track.sid());
    let track = track.clone();
    #[cfg(not(target_arch = "wasm32"))]
    let snatcher_sender = {
        let (mut snatcher_sender, _) = oneshot::channel();
        std::mem::swap(&mut snatcher_sender, sender);
        snatcher_sender
    };

    let task = livekit_runtime.spawn(async move {
        track.set_subscribed(true);
    });
    commands.entity(entity).try_insert((
        Subscribing { task },
        #[cfg(not(target_arch = "wasm32"))]
        OpenAudioSender {
            sender: snatcher_sender,
        },
    ));
}

fn subscribe_to_track(
    trigger: Trigger<SubscribeToTrack>,
    mut commands: Commands,
    tracks: Query<(&LivekitTrack, &PublishedBy, AnyOf<(&Audio, &Video)>)>,
    participants: Query<&HostedBy>,
    data_only_rooms: Query<(), With<crate::private_chat::PrivateChatRoom>>,
    livekit_runtime: LivekitRuntimeRes,
) {
    let entity = trigger.target();

    if entity == Entity::PLACEHOLDER {
        error!("SubscribeToTrack is an entity event. Call it with 'Commands::trigger_targets'.");
        return;
    }
    let Ok((track, publisher, audio_or_video)) = tracks.get(entity) else {
        error!("Can't subscribe to {} because it is not a track.", entity);
        return;
    };
    if participants
        .get(publisher.get())
        .is_ok_and(|room| data_only_rooms.contains(room.get()))
    {
        return;
    }

    let track = track.clone();

    let kind = match audio_or_video {
        (Some(_), None) => "audio",
        (None, Some(_)) => "video",
        _ => panic!("Track must have either Audio or Video."),
    };

    debug!("Subscribing to {kind} track {}", track.sid());
    let task = livekit_runtime.spawn(async move {
        track.set_subscribed(true);
    });
    commands.entity(entity).try_insert(Subscribing { task });
}

fn unsubscribe_to_track(
    trigger: Trigger<UnsubscribeToTrack>,
    mut commands: Commands,
    tracks: Query<&LivekitTrack>,
    livekit_runtime: LivekitRuntimeRes,
) {
    let entity = trigger.target();

    if entity == Entity::PLACEHOLDER {
        error!("UnsubscribeToTrack is an entity event. Call it with 'Commands::trigger_targets'.");
        return;
    }
    let Ok(track) = tracks.get(entity) else {
        error!("Can't unsubscribe to {} because it is not a track. This may happen when changing scenes.", entity);
        return;
    };

    let track = track.clone();

    debug!("Unsubscribing to track {}", track.sid());
    let task = livekit_runtime.spawn(async move {
        track.set_subscribed(false);
    });
    commands.entity(entity).try_insert(Unsubscribing { task });
}

#[cfg(not(target_arch = "wasm32"))]
fn subscribed_audio_track_with_open_sender(
    mut commands: Commands,
    mut tracks: Populated<
        (Entity, &LivekitTrack, &mut OpenAudioSender),
        (With<Audio>, With<Subscribed>),
    >,
    livekit_runtime: LivekitRuntimeRes,
) {
    for (entity, track, mut sender) in tracks.iter_mut() {
        let runtime = livekit_runtime.clone();
        let publication = track.track.clone();

        let Some(RemoteTrack::Audio(audio)) = track.track() else {
            debug_panic!("A subscribed audio track did not have a audio RemoteTrack.");
        };

        let (mut snatcher_sender, _) = oneshot::channel();
        std::mem::swap(&mut snatcher_sender, &mut sender.sender);

        let handle = runtime.spawn(kira_thread(audio, publication, snatcher_sender));
        commands
            .entity(entity)
            .try_insert(LivekitTrackTask(handle))
            .remove::<OpenAudioSender>();
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn audio_track_is_now_subscribed(
    trigger: Trigger<OnAdd, Subscribed>,
    mut commands: Commands,
    tracks: Query<
        (
            &LivekitTrack,
            Has<Audio>,
            Has<AudioStreamingHandle>,
            Has<OpenAudioSender>,
            Option<&AudioTransmitterVolume>,
        ),
        With<Subscribed>,
    >,
    published_by: Query<&PublishedBy>,
    participants: Query<&HostedBy>,
    voice_rooms: Query<(), With<VoiceRoom>>,
    mut livekit_audio_manager: ResMut<LivekitAudioManager>,
) {
    let entity = trigger.target();
    let Ok((track, is_audio, has_audio_streaming_sound, has_open_audio_sender, multiplier)) =
        tracks.get(entity)
    else {
        debug_panic!("Subscribed track did not have LivekitTrack.");
    };
    if !is_audio {
        trace!("Subscribed track was not an audio track.");
        return;
    }
    if has_audio_streaming_sound {
        // Creation of [`AudioStreamingSound`] only needs to be done once
        // for a track
        return;
    }
    if has_open_audio_sender {
        // Spatial audio track
        return;
    }

    let Some(RemoteTrack::Audio(audio)) = track.track() else {
        debug_panic!("A subscribed audio track did not have a audio RemoteTrack.");
    };

    let (decoder, cancel) = AudioTrackKiraBridge::new(audio, 48_000);

    // a call's voices follow the voice chat volume, casts and streams the streaming volume
    let in_voice_room = published_by
        .get(entity)
        .ok()
        .and_then(|published_by| participants.get(published_by.get()).ok())
        .is_some_and(|hosted_by| voice_rooms.contains(hosted_by.get()));
    let destination: kira::OutputDestination = if in_voice_room {
        (&livekit_audio_manager.voice_track).into()
    } else {
        (&livekit_audio_manager.streaming_track).into()
    };
    let sound = StreamingSoundData::from_decoder(decoder)
        .output_destination(destination)
        .volume(super::transmitter_volume(multiplier.map(|volume| **volume)) as f64);
    let Ok(handle) = livekit_audio_manager.play(sound) else {
        error!("Failed to play track audio in LivekitAudioManager.");
        return;
    };

    commands
        .entity(entity)
        .try_insert((AudioStreamingHandle { handle }, cancel));
}

#[cfg(not(target_arch = "wasm32"))]
fn audio_track_unsubscribed(
    trigger: Trigger<OnRemove, Subscribed>,
    mut commands: Commands,
    mut tracks: Query<(
        Option<&mut AudioStreamingHandle>,
        Option<&mut AudioPumpCancel>,
    )>,
) {
    let entity = trigger.target();
    let Ok((maybe_handle, maybe_cancel)) = tracks.get_mut(entity) else {
        return;
    };
    if let Some(mut handle) = maybe_handle {
        handle.stop(Default::default());
        commands.entity(entity).try_remove::<AudioStreamingHandle>();
    }
    if let Some(mut cancel) = maybe_cancel {
        cancel.cancel();
        commands.entity(entity).try_remove::<AudioPumpCancel>();
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn audio_track_unpublished(
    trigger: Trigger<OnDespawn, Audio>,
    mut tracks: Query<
        (
            &LivekitTrack,
            Option<&mut AudioStreamingHandle>,
            Option<&mut AudioPumpCancel>,
        ),
        With<Audio>,
    >,
) {
    let entity = trigger.target();
    let Ok((livekit_track, maybe_audio_streaming_handle, maybe_cancel)) = tracks.get_mut(entity)
    else {
        debug_panic!("Audio track did not have LivekitTrack.");
    };

    if let Some(mut audio_streaming_sound) = maybe_audio_streaming_handle {
        debug!("Stopping audio track {}.", livekit_track.sid());
        audio_streaming_sound.stop(Default::default());
    } else {
        trace!(
            "Audio track {} did not have AudioStreamingHandle.",
            livekit_track.sid()
        );
    }

    if let Some(mut cancel) = maybe_cancel {
        cancel.cancel();
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn video_track_is_now_subscribed(
    trigger: Trigger<OnAdd, Subscribed>,
    mut commands: Commands,
    tracks: Query<(&LivekitTrack, Has<Video>), With<Subscribed>>,
    livekit_runtime: LivekitRuntimeRes,
) {
    let entity = trigger.target();
    let Ok((track, is_video)) = tracks.get(entity) else {
        debug_panic!("Subscribed track did not have LivekitTrack.");
    };
    if !is_video {
        trace!("Subscribed track was not a video track.");
        return;
    }

    let runtime = livekit_runtime.clone();
    let publication = track.track.clone();

    let Some(RemoteTrack::Video(video)) = track.track() else {
        debug_panic!("A subscribed video track did not have a video RemoteTrack.");
    };

    let (sender, receiver) = mpsc::channel(60);
    let handle = runtime.spawn(livekit_video_thread(video, publication, sender));
    commands.entity(entity).try_insert((
        LivekitTrackTask(handle),
        VideoFrameReceiver {
            receiver,
            last_received: 0.,
        },
    ));
}

#[cfg(target_arch = "wasm32")]
fn video_track_is_now_subscribed(trigger: Trigger<OnAdd, Subscribed>, mut commands: Commands) {
    commands.entity(trigger.target()).trigger(StartVideoOutputs);
}

#[cfg(target_arch = "wasm32")]
fn start_video_outputs(
    trigger: Trigger<StartVideoOutputs>,
    mut commands: Commands,
    tracks: Query<
        (
            &LivekitTrack,
            Option<&ActiveTransmitter>,
            Has<AutomaticVideoShown>,
            Option<&SelectedVideoTransmitter>,
            Has<HtmlMediaEntity>,
            Has<SelectedHtmlMediaEntity>,
        ),
        (With<Subscribed>, With<Video>),
    >,
) {
    let entity = trigger.target();
    let Ok((track, automatic, shown, selected, has_automatic, has_selected)) = tracks.get(entity)
    else {
        return;
    };
    let Some(RemoteTrack::Video(video)) = track.track() else {
        return;
    };
    let adopt = |output: &ActiveTransmitter| {
        let (command_sender, command_receiver) = tokio::sync::mpsc::unbounded_channel();
        let (video_sender, video_receiver) = tokio::sync::mpsc::channel(10);
        let media_id = media::adopt_video(
            command_receiver,
            video_sender,
            output.state.clone(),
            &output.image,
        );
        video.attach(media_id);
        HtmlMediaEntity {
            _commands: command_sender,
            video: video_receiver,
            image: output.image.clone(),
        }
    };
    if let Some(output) = automatic.filter(|_| shown && !has_automatic) {
        commands.entity(entity).try_insert(adopt(output));
    }
    if let Some(output) = selected.filter(|_| !has_selected) {
        commands
            .entity(entity)
            .try_insert(SelectedHtmlMediaEntity(adopt(&output.0)));
    }
}

fn video_track_is_now_unsubscribed(
    trigger: Trigger<OnRemove, Subscribed>,
    mut commands: Commands,
    video_tracks: Query<(), With<Video>>,
) {
    if !video_tracks.contains(trigger.target()) {
        return;
    }
    #[cfg(target_arch = "wasm32")]
    commands
        .entity(trigger.target())
        .try_remove::<(HtmlMediaEntity, SelectedHtmlMediaEntity)>();
    #[cfg(not(target_arch = "wasm32"))]
    commands
        .entity(trigger.target())
        .try_remove::<(VideoFrameReceiver, LivekitTrackTask)>();
}

#[cfg(target_arch = "wasm32")]
fn queue_frame_copy(
    mut automatic: Query<&mut HtmlMediaEntity, (With<Video>, With<Subscribed>)>,
    mut selected: Query<&mut SelectedHtmlMediaEntity, (With<Video>, With<Subscribed>)>,
    mut images: ResMut<Assets<Image>>,
    mut resized: EventWriter<TransmissionImageResized>,
) {
    let mut update = |output: &mut HtmlMediaEntity| {
        while let Ok(data) = output.video.try_recv() {
            let VideoData::Info(info) = data else {
                continue;
            };
            let Some(image) = images.get_mut(output.image.id()) else {
                continue;
            };
            image.data = None;
            image.texture_descriptor.size = Extent3d {
                width: info.width,
                height: info.height,
                depth_or_array_layers: 1,
            };
            resized.write(TransmissionImageResized);
        }
    };
    for mut output in &mut automatic {
        update(&mut output);
    }
    for mut output in &mut selected {
        update(&mut output.0);
    }
}

fn video_output_demanded<T: Component>(
    trigger: Trigger<OnAdd, T>,
    mut commands: Commands,
    tracks: Query<Has<Subscribed>>,
) {
    if tracks.get(trigger.target()).unwrap_or(false) {
        #[cfg(target_arch = "wasm32")]
        commands.entity(trigger.target()).trigger(StartVideoOutputs);
    } else {
        commands.entity(trigger.target()).trigger(SubscribeToTrack);
    }
}

fn selected_transmitter_removed(
    trigger: Trigger<OnRemove, SelectedVideoTransmitter>,
    mut commands: Commands,
    tracks: Query<Has<AutomaticVideoShown>>,
) {
    #[cfg(target_arch = "wasm32")]
    commands
        .entity(trigger.target())
        .try_remove::<SelectedHtmlMediaEntity>();
    if !tracks.get(trigger.target()).unwrap_or(false) {
        commands.entity(trigger.target()).queue_handled(
            entity_command::trigger(UnsubscribeToTrack),
            bevy::ecs::error::debug,
        );
    }
}

fn active_transmitter_added(
    trigger: Trigger<OnAdd, ActiveTransmitter>,
    active_transmitters: Query<&ActiveTransmitter>,
) {
    let entity = trigger.target();
    let Ok(active_transmitter) = active_transmitters.get(entity) else {
        unreachable!("Infallible query.");
    };
    active_transmitter.send_if_modified(VideoState::VsLoading);
}

fn active_transmitter_removed(
    trigger: Trigger<OnRemove, ActiveTransmitter>,
    active_transmitters: Query<&ActiveTransmitter>,
) {
    let entity = trigger.target();
    let Ok(active_transmitter) = active_transmitters.get(entity) else {
        unreachable!("Infallible query.");
    };
    active_transmitter.send_if_modified(VideoState::VsLoading);
}

fn automatic_video_hidden(
    trigger: Trigger<OnRemove, AutomaticVideoShown>,
    mut commands: Commands,
    tracks: Query<Has<SelectedVideoTransmitter>>,
) {
    let entity = trigger.target();
    #[cfg(target_arch = "wasm32")]
    commands.entity(entity).try_remove::<HtmlMediaEntity>();
    if !tracks.get(entity).unwrap_or(false) {
        commands.entity(entity).queue_handled(
            entity_command::trigger(UnsubscribeToTrack),
            bevy::ecs::error::debug,
        );
    }
}

#[cfg(not(target_arch = "wasm32"))]
const BUFFER_THRESHOLD: f64 = 1.;
#[cfg(not(target_arch = "wasm32"))]
fn copy_frame(
    mut commands: Commands,
    mut tracks: Query<(
        Entity,
        Option<&ActiveTransmitter>,
        Has<AutomaticVideoShown>,
        Option<&SelectedVideoTransmitter>,
        &mut VideoFrameReceiver,
    )>,
    mut images: ResMut<Assets<Image>>,
    time: Res<Time<Real>>,
) {
    for (entity, automatic, shown, selected, mut receiver) in &mut tracks {
        let outputs = [automatic.filter(|_| shown), selected.map(|s| &s.0)];
        if outputs.iter().all(Option::is_none) {
            continue;
        }
        let mut frame = None;
        loop {
            match receiver.receiver.try_recv() {
                Ok(new_frame) => {
                    frame = Some(new_frame);
                    receiver.last_received = time.elapsed_secs_f64();
                }
                Err(mpsc::error::TryRecvError::Empty) => {
                    if time.elapsed_secs_f64() > receiver.last_received + BUFFER_THRESHOLD {
                        for output in outputs.into_iter().flatten() {
                            output.send_if_modified(VideoState::VsBuffering);
                        }
                        receiver.last_received = time.elapsed_secs_f64();
                    }
                    break;
                }
                Err(mpsc::error::TryRecvError::Disconnected) => {
                    for output in outputs.into_iter().flatten() {
                        output.send_if_modified(VideoState::VsError);
                    }
                    commands.entity(entity).try_remove::<VideoFrameReceiver>();
                    break;
                }
            }
        }
        if let Some(frame) = frame {
            for output in outputs.into_iter().flatten() {
                let Some(image) = images.get_mut(output.image.id()) else {
                    continue;
                };
                output.send_if_modified(VideoState::VsPlaying);
                if image.width() != frame.width() || image.height() != frame.height() {
                    image.resize(Extent3d {
                        width: frame.width(),
                        height: frame.height(),
                        depth_or_array_layers: 1,
                    });
                    commands.send_event(TransmissionImageResized);
                }
                if let Some(data) = &mut image.data {
                    image.transfer_priority =
                        bevy::asset::RenderAssetTransferPriority::Priority(-2);
                    frame.rgba_data_into_slice(data.as_mut_slice());
                } else {
                    image.data = Some(frame.rgba_data());
                }
            }
        }
    }
}

fn on_active_audio_transmitter_add(
    trigger: Trigger<OnAdd, ActiveAudioTransmitter>,
    mut commands: Commands,
    tracks: Query<(), (With<LivekitTrack>, With<Audio>)>,
) {
    let entity = trigger.target();
    if !tracks.contains(entity) {
        debug!("ActiveAudioTransmitter added to something that is not an LivekitTrack.");
        return;
    }

    commands.entity(entity).trigger(SubscribeToTrack);
}

fn on_active_audio_transmitter_remove(
    trigger: Trigger<OnRemove, ActiveAudioTransmitter>,
    mut commands: Commands,
    tracks: Query<(), (With<LivekitTrack>, With<Audio>)>,
) {
    let entity = trigger.target();
    if !tracks.contains(entity) {
        return;
    }

    commands
        .entity(entity)
        .queue_handled(entity_command::trigger(UnsubscribeToTrack), debug);
}

#[cfg(not(target_arch = "wasm32"))]
fn update_track_volume(
    tracks: Populated<(
        &mut AudioStreamingHandle,
        Option<&AudioTransmitterVolume>,
        Has<Subscribed>,
    )>,
) {
    use kira::tween::Tween;
    for (mut audio_streaming_handle, multiplier, subscribed) in tracks.into_inner() {
        let volume = if subscribed {
            super::transmitter_volume(multiplier.map(|volume| **volume))
        } else {
            0.0
        };
        audio_streaming_handle
            .handle
            .set_volume(volume as f64, Tween::default());
    }
}

/// Marks a remote microphone track that participates in spatial proximity panning on web and
/// stores the last `(pan, volume)` pushed across the worker-to-page bridge for its current
/// subscription. Reset automatically by `Subscribed::on_insert` and dropped when the track
/// entity despawns.
#[cfg(any(target_arch = "wasm32", test))]
#[derive(Component, Default)]
pub(in crate::livekit) struct ProximityMicrophone {
    last_sent: Option<(f32, f32)>,
}

#[cfg(any(target_arch = "wasm32", test))]
impl ProximityMicrophone {
    const EPSILON: f32 = 1e-4;

    fn approx_eq(a: f32, b: f32) -> bool {
        if a.is_nan() && b.is_nan() {
            return true;
        }
        if a.is_finite() && b.is_finite() {
            (a - b).abs() <= Self::EPSILON
        } else {
            a.to_bits() == b.to_bits()
        }
    }

    pub(in crate::livekit) fn should_send(&mut self, pan: f32, volume: f32) -> bool {
        if let Some((prev_pan, prev_volume)) = self.last_sent {
            let mute_transition = (prev_volume == 0.0) != (volume == 0.0);
            if !mute_transition
                && Self::approx_eq(prev_pan, pan)
                && Self::approx_eq(prev_volume, volume)
            {
                return false;
            }
        }
        self.last_sent = Some((pan, volume));
        true
    }

    pub(in crate::livekit) fn reset(&mut self) {
        self.last_sent = None;
    }
}

#[cfg(target_arch = "wasm32")]
fn update_track_volume(
    tracks: Populated<
        (
            &LivekitTrack,
            Option<&AudioTransmitterVolume>,
            Has<ProximityMicrophone>,
            Has<VoiceRoomTrack>,
        ),
        (With<Audio>, With<Subscribed>),
    >,
    audio_settings: Res<AudioSettings>,
) {
    for (livekit_track, multiplier, proximity_microphone, voice_room) in tracks.into_inner() {
        let Some(volume) = streaming_track_volume(
            proximity_microphone,
            voice_room,
            multiplier.map(|volume| **volume),
            audio_settings.streaming(),
        ) else {
            continue;
        };
        let Some(RemoteTrack::Audio(audio)) = livekit_track.track() else {
            debug_panic!("A subscribed audio track did not have an audio RemoteTrack.");
        };
        audio.set_volume(volume);
    }
}

#[cfg(any(target_arch = "wasm32", test))]
fn streaming_track_volume(
    proximity_microphone: bool,
    voice_room: bool,
    multiplier: Option<f32>,
    streaming_volume: f32,
) -> Option<f32> {
    // Nearby and call microphone gains are owned by their respective panning systems.
    if proximity_microphone || voice_room {
        return None;
    }
    Some(super::finite_gain(
        super::transmitter_volume(multiplier) * streaming_volume,
    ))
}

#[cfg(test)]
mod browser_volume_tests {
    use super::*;

    #[test]
    fn proximity_microphone_gain_is_never_written_by_the_streaming_volume_system() {
        assert_eq!(streaming_track_volume(true, false, None, 0.5), None);
        assert_eq!(streaming_track_volume(true, false, Some(0.25), 0.5), None);
        assert_eq!(
            streaming_track_volume(false, false, Some(0.25), 0.5),
            Some(0.125)
        );
    }

    #[test]
    fn streaming_volume_is_finite_and_within_unit_range() {
        assert_eq!(
            streaming_track_volume(false, false, Some(4.0), 0.5),
            Some(0.5)
        );
        assert_eq!(
            streaming_track_volume(false, false, Some(-1.0), 0.5),
            Some(0.0)
        );
        assert_eq!(
            streaming_track_volume(false, false, Some(f32::NAN), 0.5),
            Some(0.0)
        );
        assert_eq!(
            streaming_track_volume(false, false, Some(f32::INFINITY), 0.5),
            Some(0.0)
        );
        assert_eq!(
            streaming_track_volume(false, false, None, f32::NAN),
            Some(0.0)
        );
        assert_eq!(streaming_track_volume(false, false, None, 2.0), Some(1.0));
    }

    #[test]
    fn call_microphone_gain_is_never_written_by_the_streaming_volume_system() {
        assert_eq!(streaming_track_volume(false, true, None, 0.5), None);
        assert_eq!(streaming_track_volume(false, true, Some(0.25), 0.0), None);
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod selected_video_tests {
    use std::{
        pin::Pin,
        sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        },
        task::{Context, Poll},
        time::{Duration, Instant},
    };

    use common::structs::AudioDecoderError;
    use futures_lite::Stream;
    use kira::sound::streaming::Decoder;
    use livekit::webrtc::prelude::AudioFrame;

    use super::*;

    struct PendingLiveAudioStream {
        dropped: Arc<AtomicBool>,
    }

    impl Stream for PendingLiveAudioStream {
        type Item = AudioFrame<'static>;

        fn poll_next(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
            Poll::Pending
        }
    }

    impl Drop for PendingLiveAudioStream {
        fn drop(&mut self) {
            self.dropped.store(true, Ordering::SeqCst);
        }
    }

    #[test]
    fn repeated_subscription_keeps_frames_until_actual_unsubscribe() {
        let mut app = App::new();
        app.add_observer(video_track_is_now_unsubscribed);
        let (_sender, receiver) = mpsc::channel(1);
        let track = app
            .world_mut()
            .spawn((
                Video,
                Subscribed,
                VideoFrameReceiver {
                    receiver,
                    last_received: 0.,
                },
            ))
            .id();
        app.world_mut().entity_mut(track).insert(Subscribed);
        assert!(app.world().get::<VideoFrameReceiver>(track).is_some());
        app.world_mut().entity_mut(track).remove::<Subscribed>();
        assert!(app.world().get::<VideoFrameReceiver>(track).is_none());
    }

    #[test]
    fn unsubscribing_audio_track_cancels_pump_and_wakes_decoder_on_live_silent_source() {
        let mut app = App::new();
        app.add_observer(audio_track_unsubscribed);

        let dropped = Arc::new(AtomicBool::new(false));
        let (mut bridge, cancel) = AudioTrackKiraBridge::from_stream(
            PendingLiveAudioStream {
                dropped: dropped.clone(),
            },
            48_000,
            4,
            Duration::from_millis(100),
            || false,
            "track-unsub-live-silent".into(),
        );

        let track = app.world_mut().spawn((Audio, Subscribed, cancel)).id();

        // Simulate Kira's decoder thread owning `bridge` while blocked inside `blocking_recv()`.
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let decode_handle = std::thread::spawn(move || {
            started_tx.send(()).unwrap();
            let result = bridge.decode();
            let _ = done_tx.send(result);
        });
        started_rx.recv().unwrap();
        std::thread::sleep(Duration::from_millis(10));

        // Follow the exact `track_unsubscribed` transition: inserting `Unsubscribed` removes
        // `Subscribed` via its component hook and invokes `audio_track_unsubscribed`.
        app.world_mut().entity_mut(track).insert(Unsubscribed);
        app.world_mut().flush();

        assert!(app.world().get::<Subscribed>(track).is_none());
        assert!(app.world().get::<Unsubscribed>(track).is_some());
        assert!(app.world().get::<AudioPumpCancel>(track).is_none());

        let result = done_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("decoder stayed blocked in blocking_recv after track unsubscribe");
        assert!(matches!(result, Err(AudioDecoderError::StreamClosed)));
        decode_handle.join().unwrap();

        let deadline = Instant::now() + Duration::from_secs(2);
        while !dropped.load(Ordering::SeqCst) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(1));
        }
        assert!(dropped.load(Ordering::SeqCst));
    }

    #[test]
    fn despawning_audio_track_cancels_pump_and_wakes_decoder_on_live_silent_source() {
        let mut world = World::new();

        let dropped = Arc::new(AtomicBool::new(false));
        let (mut bridge, cancel) = AudioTrackKiraBridge::from_stream(
            PendingLiveAudioStream {
                dropped: dropped.clone(),
            },
            48_000,
            4,
            Duration::from_millis(100),
            || false,
            "track-despawn-live-silent".into(),
        );

        let track = world.spawn((Audio, Subscribed, cancel)).id();

        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let decode_handle = std::thread::spawn(move || {
            started_tx.send(()).unwrap();
            let result = bridge.decode();
            let _ = done_tx.send(result);
        });
        started_rx.recv().unwrap();
        std::thread::sleep(Duration::from_millis(10));

        world.entity_mut(track).despawn();

        let result = done_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("decoder stayed blocked in blocking_recv after track despawn");
        assert!(matches!(result, Err(AudioDecoderError::StreamClosed)));
        decode_handle.join().unwrap();

        let deadline = Instant::now() + Duration::from_secs(2);
        while !dropped.load(Ordering::SeqCst) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(1));
        }
        assert!(dropped.load(Ordering::SeqCst));
    }
}

#[cfg(test)]
mod owner_lookup_tests {
    use bevy::ecs::system::RunSystemOnce;

    use super::*;

    #[derive(Component)]
    struct StubParticipant(&'static str);

    #[derive(Component)]
    struct StubTrack(&'static str);

    #[test]
    fn published_track_lookup_routes_through_room_participant_index_and_publishing() {
        let mut world = World::new();
        let room_a = world.spawn(ParticipantIndex::default()).id();
        let room_b = world.spawn(ParticipantIndex::default()).id();

        let old_peer = world.spawn(StubParticipant("PA_old")).id();
        let new_peer = world.spawn(StubParticipant("PA_new")).id();
        let other_room_peer = world.spawn(StubParticipant("PA_other")).id();

        world
            .get_mut::<ParticipantIndex>(room_a)
            .unwrap()
            .insert_member("0xabc", "PA_old".to_owned(), old_peer);
        world
            .get_mut::<ParticipantIndex>(room_a)
            .unwrap()
            .insert_member("0xabc", "PA_new".to_owned(), new_peer);
        world
            .get_mut::<ParticipantIndex>(room_b)
            .unwrap()
            .insert_member("0xabc", "PA_other".to_owned(), other_room_peer);

        let old_track = world.spawn((StubTrack("TR_1"), PublishedBy(old_peer))).id();
        let new_track = world.spawn((StubTrack("TR_2"), PublishedBy(new_peer))).id();
        let other_track = world
            .spawn((StubTrack("TR_1"), PublishedBy(other_room_peer)))
            .id();

        let lookup = |world: &mut World,
                      room: Entity,
                      participant_sid: &'static str,
                      track_sid: &'static str| {
            world
                .run_system_once(
                    move |rooms: Query<&ParticipantIndex>,
                          participants: Query<(&StubParticipant, Option<&Publishing>)>,
                          tracks: Query<(Entity, &StubTrack)>| {
                        find_published_track_by_sid(
                            room,
                            participant_sid,
                            &rooms,
                            &participants,
                            &tracks,
                            |p| p.0 == participant_sid,
                            |t| t.0 == track_sid,
                        )
                    },
                )
                .unwrap()
        };

        // Finds each track through its owning room and publishing participant.
        assert_eq!(
            lookup(&mut world, room_a, "PA_old", "TR_1"),
            Some((old_peer, old_track))
        );
        assert_eq!(
            lookup(&mut world, room_a, "PA_new", "TR_2"),
            Some((new_peer, new_track))
        );
        assert_eq!(
            lookup(&mut world, room_b, "PA_other", "TR_1"),
            Some((other_room_peer, other_track))
        );

        // Wrong publisher or wrong room never resolves another participant's track.
        assert_eq!(lookup(&mut world, room_a, "PA_new", "TR_1"), None);
        assert_eq!(lookup(&mut world, room_b, "PA_old", "TR_1"), None);
    }

    #[test]
    fn proximity_microphone_pan_state_resets_automatically_on_subscription() {
        let mut world = World::new();
        let track_a = world
            .spawn((ProximityMicrophone::default(), Subscribed))
            .id();
        let track_b = world
            .spawn((ProximityMicrophone::default(), Subscribed))
            .id();

        // Initial send always fires for each track independently.
        assert!(world
            .get_mut::<ProximityMicrophone>(track_a)
            .unwrap()
            .should_send(0.5, 0.8));
        assert!(world
            .get_mut::<ProximityMicrophone>(track_b)
            .unwrap()
            .should_send(0.5, 0.4));

        // Steady-state identical or sub-epsilon values are suppressed.
        assert!(!world
            .get_mut::<ProximityMicrophone>(track_a)
            .unwrap()
            .should_send(0.5, 0.8));
        assert!(!world
            .get_mut::<ProximityMicrophone>(track_a)
            .unwrap()
            .should_send(0.50005, 0.80005));

        // Meaningful pan or volume changes and exact mute/unmute transitions send.
        assert!(world
            .get_mut::<ProximityMicrophone>(track_a)
            .unwrap()
            .should_send(0.6, 0.8));
        assert!(world
            .get_mut::<ProximityMicrophone>(track_a)
            .unwrap()
            .should_send(0.6, 0.00005));
        assert!(world
            .get_mut::<ProximityMicrophone>(track_a)
            .unwrap()
            .should_send(0.6, 0.0));
        assert!(!world
            .get_mut::<ProximityMicrophone>(track_a)
            .unwrap()
            .should_send(0.6, 0.0));
        assert!(world
            .get_mut::<ProximityMicrophone>(track_a)
            .unwrap()
            .should_send(0.6, 0.00005));

        // Re-inserting `Subscribed` resets `ProximityMicrophone` via its component hook with no
        // external cache resource or parallel observer.
        world.entity_mut(track_a).insert(Subscribed);
        assert!(world
            .get_mut::<ProximityMicrophone>(track_a)
            .unwrap()
            .should_send(0.6, 0.00005));
        assert!(!world
            .get_mut::<ProximityMicrophone>(track_b)
            .unwrap()
            .should_send(0.5, 0.4));
    }
}
