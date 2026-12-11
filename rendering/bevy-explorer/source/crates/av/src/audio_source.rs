use std::path::PathBuf;

use bevy::{prelude::*, render::view::RenderLayers};
use common::{
    sets::{SceneSets, SetupSets},
    structs::{
        AudioEmitter, AudioType, PrimaryCameraRes, Rolloff, SystemAudio,
        PRIMARY_AVATAR_LIGHT_LAYER_INDEX,
    },
    util::AudioReceiver,
};
use dcl_component::{proto_components::sdk::components::PbAudioSource, SceneComponentId};
use dcl_types::interface::ComponentPosition;
use ipfs::{
    ipfs_path::{IpfsPath, IpfsType},
    IpfsAssetServer,
};
use scene_runner::{
    initialize_scene::SuperUserScene, renderer_context::RendererSceneContext,
    update_world::AddCrdtInterfaceExt, SceneEntity,
};

#[derive(Component, Debug)]
pub struct AudioSource(PbAudioSource);

impl From<PbAudioSource> for AudioSource {
    fn from(value: PbAudioSource) -> Self {
        Self(value)
    }
}

pub struct AudioSourcePlugin;

impl Plugin for AudioSourcePlugin {
    fn build(&self, app: &mut App) {
        // Custom `.audio` loader for scene-content clips fetched by content hash
        // (no on-wire extension). Format is detected from the byte stream.
        app.register_asset_loader(crate::audio_loader::AudioAssetLoader);
        app.add_event::<SystemAudio>();
        app.add_crdt_lww_component::<PbAudioSource, AudioSource>(
            SceneComponentId::AUDIO_SOURCE,
            ComponentPosition::EntityOnly,
        );
        app.add_systems(Update, map_scene_audio_sources.in_set(SceneSets::PostLoop));
        app.add_systems(Startup, setup_audio.in_set(SetupSets::Main));
    }

    fn finish(&self, app: &mut App) {
        if !app.is_plugin_added::<bevy_kira_audio::AudioPlugin>() {
            error!("bevy_kira_audio is missing, there will be no sounds.");
        }
    }
}

/// A scene re-sends `current_time` with every change of the component (volume, loop, pitch):
/// a playing instance seeks only to a value it has not already applied. Sending the component
/// again unchanged (`replay`) is the scene's request to play from `current_time` again.
pub(crate) fn seek_target(
    requested: Option<f32>,
    applied: Option<f32>,
    replay: bool,
) -> Option<f32> {
    requested.filter(|time| replay || applied != Some(*time))
}

fn same_playback(a: &AudioEmitter, b: &AudioEmitter) -> bool {
    a.playing == b.playing
        && a.playback_speed == b.playback_speed
        && a.r#loop == b.r#loop
        && a.volume == b.volume
        && a.global == b.global
        && a.seek_time == b.seek_time
}

fn setup_audio(mut commands: Commands, camera: Res<PrimaryCameraRes>) {
    commands.entity(camera.0).try_insert(AudioReceiver {
        layers: RenderLayers::default().with(PRIMARY_AVATAR_LIGHT_LAYER_INDEX),
    });
}

fn map_scene_audio_sources(
    mut commands: Commands,
    mut query: Query<
        (
            Entity,
            &SceneEntity,
            &AudioSource,
            Option<&mut AudioEmitter>,
        ),
        Changed<AudioSource>,
    >,
    ipfas: IpfsAssetServer,
    scenes: Query<(&RendererSceneContext, Has<SuperUserScene>)>,
) {
    for (ent, scene_ent, audio_source, maybe_emitter) in query.iter_mut() {
        let Ok((scene, system_scene)) = scenes.get(scene_ent.root) else {
            warn!("failed to load audio source scene");
            continue;
        };
        let ipfs_path = PathBuf::from(&IpfsPath::new(IpfsType::new_content_file(
            scene.hash.to_string(),
            audio_source.0.audio_clip_url.to_owned(),
        )));

        let mut same_clip = maybe_emitter.filter(|existing| {
            existing
                .handle
                .path()
                .is_some_and(|p| p.path() == ipfs_path)
        });
        let handle = match same_clip.as_mut() {
            Some(existing) => std::mem::take(&mut existing.handle),
            None => ipfas.asset_server().load(ipfs_path),
        };

        let seek_time = audio_source.0.current_time.and_then(|time| {
            if time < 1e6 {
                Some(time)
            } else {
                warn!(
                    "ignoring ridiculous time offset {} for audio clip `{}`",
                    time, audio_source.0.audio_clip_url
                );
                None
            }
        });

        let mut emitter = AudioEmitter {
            handle,
            playing: audio_source.0.playing(),
            playback_speed: audio_source.0.pitch.unwrap_or(1.0),
            r#loop: audio_source.0.r#loop(),
            volume: crate::scene_volume(audio_source.0.volume),
            global: audio_source.0.global(),
            seek_time,
            replay: false,
            ty: if system_scene {
                AudioType::System
            } else {
                AudioType::Scene
            },
            rolloff: Rolloff::Quadratic,
        };
        emitter.replay = same_clip.is_some_and(|previous| same_playback(&previous, &emitter));

        debug!("emitter: {emitter:?}");

        commands.entity(ent).try_insert(emitter);
    }
}

#[cfg(test)]
mod tests {
    use common::structs::AudioEmitter;

    use super::{same_playback, seek_target};

    #[test]
    fn a_resent_current_time_is_not_a_seek() {
        assert_eq!(seek_target(Some(0.0), Some(0.0), false), None);
        assert_eq!(seek_target(Some(2.5), Some(2.5), false), None);
    }

    #[test]
    fn a_new_current_time_is_a_seek() {
        assert_eq!(seek_target(Some(5.0), Some(0.0), false), Some(5.0));
        assert_eq!(seek_target(Some(0.0), None, false), Some(0.0));
    }

    #[test]
    fn a_cleared_current_time_is_not_a_seek() {
        assert_eq!(seek_target(None, Some(5.0), false), None);
        assert_eq!(seek_target(None, None, false), None);
    }

    #[test]
    fn a_replayed_current_time_is_a_seek() {
        assert_eq!(seek_target(Some(0.0), Some(0.0), true), Some(0.0));
        assert_eq!(seek_target(Some(2.5), Some(2.5), true), Some(2.5));
    }

    #[test]
    fn a_replay_with_no_current_time_is_not_a_seek() {
        assert_eq!(seek_target(None, Some(5.0), true), None);
        assert_eq!(seek_target(None, None, true), None);
    }

    #[test]
    fn the_same_component_sent_again_is_the_same_playback() {
        let emitter = || AudioEmitter {
            seek_time: Some(0.0),
            ..Default::default()
        };
        assert!(same_playback(&emitter(), &emitter()));
    }

    #[test]
    fn a_changed_property_is_another_playback() {
        let sent = AudioEmitter {
            seek_time: Some(0.0),
            ..Default::default()
        };
        for changed in [
            AudioEmitter {
                volume: 0.5,
                ..Default::default()
            },
            AudioEmitter {
                playback_speed: 1.1,
                ..Default::default()
            },
            AudioEmitter {
                r#loop: true,
                ..Default::default()
            },
            AudioEmitter {
                global: true,
                ..Default::default()
            },
            AudioEmitter {
                playing: false,
                ..Default::default()
            },
        ] {
            let changed = AudioEmitter {
                seek_time: Some(0.0),
                ..changed
            };
            assert!(!same_playback(&sent, &changed));
        }
        let moved = AudioEmitter {
            seek_time: Some(1.0),
            ..Default::default()
        };
        assert!(!same_playback(&sent, &moved));
    }
}
