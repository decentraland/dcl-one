use bevy::{
    platform::collections::{HashMap, HashSet},
    prelude::*,
    render::view::RenderLayers,
};
use bevy_kira_audio::{AudioControl, AudioInstance, AudioTween};
use common::{
    structs::{AudioEmitter, AudioSettings, OneShotAudio, PrimaryUser, SystemAudio},
    util::VolumePanning,
};
use ipfs::IpfsAssetServer;
use scene_runner::{ContainingScene, SceneEntity};

use crate::audio_source::{replaces_play, Playing, RetryEmitter};

pub struct AudioSourcePluginImpl;

impl Plugin for AudioSourcePluginImpl {
    fn build(&self, app: &mut App) {
        app.add_systems(
            PostUpdate,
            (
                // a play this queues starts this frame, so a replaced play leaves no gap
                manage_audio_sources.before(bevy_kira_audio::AudioSystemSet::PlayTypedChannels),
                despawn_finished_one_shots,
                play_system_audio,
            )
                .chain()
                .after(TransformSystem::TransformPropagate),
        );
    }
}

fn manage_audio_sources(
    mut commands: Commands,
    query: Query<
        (
            Entity,
            Ref<AudioEmitter>,
            Option<&GlobalTransform>,
            Option<&SceneEntity>,
            Option<&RenderLayers>,
            Option<&RetryEmitter>,
        ),
        // a queued play is revisited until kira has made its instance
        Or<(Changed<AudioEmitter>, With<Playing>, With<RetryEmitter>)>,
    >,
    mut instances: Local<
        HashMap<Entity, (AssetId<bevy_kira_audio::AudioSource>, Handle<AudioInstance>)>,
    >,
    audio: Res<bevy_kira_audio::Audio>,
    mut instance_assets: ResMut<Assets<AudioInstance>>,
    containing_scene: ContainingScene,
    player: Query<Entity, With<PrimaryUser>>,
    settings: Res<AudioSettings>,
    pan: VolumePanning,
) {
    let current_scenes = player
        .single()
        .ok()
        .map(|p| containing_scene.get(p))
        .unwrap_or_default();

    let mut prev_instances = std::mem::take(&mut *instances);

    for (ent, emitter, maybe_gt, maybe_scene_ent, maybe_layers, maybe_retry) in query.iter() {
        commands.entity(ent).try_remove::<RetryEmitter>();

        if !emitter.playing {
            if let Some((_, h_instance)) = prev_instances.remove(&ent) {
                if let Some(mut instance) = instance_assets.remove(h_instance.id()) {
                    instance.stop(AudioTween::default());
                }
            }

            commands.entity(ent).try_remove::<Playing>();
            continue;
        }

        // Only a write that asks for a play starts one. A write that continues the play it found
        // (a fade, a pitch change) changes that play and never plays the clip again once it ended.
        let keeps_play = !emitter.is_changed() || emitter.continues;

        let existing = match prev_instances.remove(&ent) {
            Some((id, h_instance)) => {
                if id == emitter.handle.id() {
                    match instance_assets.get_mut(h_instance.id()) {
                        // a play still waiting for its clip to load, or for kira to run it (no
                        // output device), has no instance yet: it is kept, so it never plays twice,
                        // and starts from the time of the write that queued it. It is not sounding.
                        None => {
                            commands
                                .entity(ent)
                                .try_insert(RetryEmitter)
                                .try_remove::<Playing>();
                            instances.insert(ent, (id, h_instance));
                            continue;
                        }
                        // a seek replaces the play rather than seeking it: a seek that reaches a
                        // play in its last audio block is dropped, as the play ends there
                        Some(instance) if replaces_play(&emitter) => {
                            instance.stop(AudioTween::default());
                            instance_assets.remove(h_instance.id());
                            None
                        }
                        // reuse existing only if still playing
                        Some(instance)
                            if matches!(
                                instance.state(),
                                bevy_kira_audio::PlaybackState::Playing { .. }
                            ) =>
                        {
                            if maybe_retry.is_some() {
                                // the queued play has its instance: it is sounding
                                commands.entity(ent).try_insert(Playing);
                            }
                            instances.insert(ent, (id, h_instance));
                            Some(instance)
                        }
                        // the queued play started and ended between two frames: it played once,
                        // so it is sounding for this frame and ends on the next, not queued again.
                        // A scene write in this frame that asks for a play is still played, as it
                        // is for any ended play
                        Some(_) if maybe_retry.is_some() && keeps_play => {
                            instance_assets.remove(h_instance.id());
                            commands.entity(ent).try_insert(Playing);
                            continue;
                        }
                        Some(_) => {
                            instance_assets.remove(h_instance.id());
                            None
                        }
                    }
                } else {
                    if let Some(mut instance) = instance_assets.remove(h_instance.id()) {
                        instance.stop(AudioTween::default());
                    }
                    // the play of another clip stops here, and the new clip's is queued below:
                    // it may still be loading, so it is not sounding until kira has its instance
                    commands.entity(ent).try_remove::<Playing>();
                    None
                }
            }
            None => None,
        };

        // no play is left, and this write asks for none: the play has ended
        if existing.is_none() && keeps_play && maybe_retry.is_none() {
            commands.entity(ent).try_remove::<Playing>();
            continue;
        }

        let in_player_scene = maybe_scene_ent.is_some_and(|se| current_scenes.contains(&se.root));
        let source_volume = emitter.source_volume(&settings, in_player_scene);

        let (emitter_volume, panning) =
            pan.emitter_volume_and_panning(&emitter, maybe_gt, maybe_layers);

        match existing {
            None => {
                // kira makes the instance when it runs the play, later this frame or once the
                // clip loads; until then the play is queued. A play of the same clip that this
                // replaces keeps `Playing`, as kira starts the new one this frame.
                commands.entity(ent).try_insert(RetryEmitter);
                let mut new_instance = audio.play(emitter.handle.clone());

                new_instance
                    .with_volume((source_volume * emitter_volume) as f64)
                    .with_panning(panning as f64)
                    .with_playback_rate(emitter.playback_speed as f64);

                if emitter.r#loop {
                    new_instance.looped();
                }

                if let Some(time) = emitter.seek_time {
                    new_instance.start_from(time as f64);
                }

                instances.insert(ent, (emitter.handle.id(), new_instance.handle()));
            }
            Some(instance) => {
                // a queued play keeps the pitch and `loop` of the write that queued it, so a write
                // that changed either while it waited reaches it here, with its instance
                if emitter.is_changed() || maybe_retry.is_some() {
                    instance
                        .set_playback_rate(emitter.playback_speed as f64, AudioTween::default());
                    instance.set_loop(emitter.r#loop);
                }

                instance.set_volume(
                    (source_volume * emitter_volume) as f64,
                    AudioTween::default(),
                );
                instance.set_panning(panning as f64, AudioTween::default());
            }
        };
    }

    for (_, (_, h_instance)) in prev_instances.drain() {
        if let Some(mut instance) = instance_assets.remove(h_instance.id()) {
            instance.stop(AudioTween::default());
        }
    }
}

// manage_audio_sources removes `Playing` once an instance stops, so one-shot emitters
// without it (and not waiting on a retry) are done
fn despawn_finished_one_shots(
    mut commands: Commands,
    finished: Query<Entity, (With<OneShotAudio>, Without<RetryEmitter>, Without<Playing>)>,
) {
    for ent in finished.iter() {
        commands.entity(ent).despawn();
    }
}

fn play_system_audio(
    mut events: EventReader<SystemAudio>,
    audio: Res<bevy_kira_audio::Audio>,
    ipfas: IpfsAssetServer,
    audio_instances: Res<Assets<AudioInstance>>,
    settings: Res<AudioSettings>,
    mut playing: Local<HashSet<Handle<AudioInstance>>>,
) {
    for event in events.read() {
        let h_clip = ipfas.asset_server().load(&event.path);
        let volume = settings.system() * event.volume;
        let h_instance = audio
            .play(h_clip)
            .with_volume(bevy_kira_audio::prelude::Volume::Amplitude(volume as f64))
            .handle();
        playing.insert(h_instance);
        debug!("play system audio {}", event.path);
    }

    playing.retain(|h_instance| {
        let retain = audio_instances
            .get(h_instance)
            .is_some_and(|instance| instance.state().position().is_some());
        if !retain {
            debug!("drop system audio");
        }
        retain
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use common::structs::PrimaryCameraRes;
    use scene_runner::initialize_scene::{LiveScenes, PortableScenes, ScenePointers};

    /// The backend's system alone, with no audio device: kira runs no play.
    fn backend() -> App {
        let mut app = App::new();
        app.init_resource::<Assets<AudioInstance>>()
            .init_resource::<bevy_kira_audio::Audio>()
            .init_resource::<AudioSettings>()
            .init_resource::<ScenePointers>()
            .init_resource::<LiveScenes>()
            .init_resource::<PortableScenes>()
            .insert_resource(PrimaryCameraRes(Entity::PLACEHOLDER))
            .add_systems(Update, manage_audio_sources);
        app
    }

    /// A write that continues a play (a fade) finds no play left: the clip ended. It asks for no
    /// play, so none is queued; a write that asks for one queues it.
    #[test]
    fn a_write_that_continues_an_ended_play_does_not_play_the_clip_again() {
        let mut app = backend();
        let fade = AudioEmitter {
            playing: true,
            global: true,
            continues: true,
            ..Default::default()
        };
        let emitter = app.world_mut().spawn((fade, Playing)).id();
        app.update();
        let state = app.world().entity(emitter);
        assert!(!state.contains::<RetryEmitter>(), "the fade queued a play");
        assert!(!state.contains::<Playing>(), "the ended play still sounds");

        app.world_mut().entity_mut(emitter).insert(AudioEmitter {
            playing: true,
            global: true,
            ..Default::default()
        });
        app.update();
        assert!(app.world().entity(emitter).contains::<RetryEmitter>());
    }

    /// A play kira has not run (its clip loading, or no output device) is queued, never
    /// `Playing`, however many frames it waits.
    #[test]
    fn a_play_kira_has_not_run_is_queued_not_playing() {
        let mut app = backend();
        let emitter = app
            .world_mut()
            .spawn(AudioEmitter {
                playing: true,
                global: true,
                ..Default::default()
            })
            .id();
        for frame in 0..3 {
            app.update();
            let emitter = app.world().entity(emitter);
            assert!(
                emitter.contains::<RetryEmitter>(),
                "frame {frame}: not queued"
            );
            assert!(!emitter.contains::<Playing>(), "frame {frame}: playing");
        }
    }

    #[test]
    fn despawns_only_finished_one_shot_emitters() {
        let mut app = App::new();
        app.add_systems(Update, despawn_finished_one_shots);

        let playing = app
            .world_mut()
            .spawn((AudioEmitter::default(), OneShotAudio, Playing))
            .id();
        let retrying = app
            .world_mut()
            .spawn((AudioEmitter::default(), OneShotAudio, Playing, RetryEmitter))
            .id();
        let finished = app
            .world_mut()
            .spawn((AudioEmitter::default(), OneShotAudio))
            .id();
        let persistent = app.world_mut().spawn(AudioEmitter::default()).id();

        app.update();

        assert!(app.world().get_entity(playing).is_ok());
        assert!(app.world().get_entity(retrying).is_ok());
        assert!(app.world().get_entity(finished).is_err());
        assert!(app.world().get_entity(persistent).is_ok());

        // once the instance stops, manage_audio_sources drops the marker
        app.world_mut().entity_mut(playing).remove::<Playing>();
        app.update();

        assert!(app.world().get_entity(playing).is_err());
    }
}
