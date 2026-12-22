use std::path::PathBuf;

use bevy::{asset::LoadState, prelude::*, render::view::RenderLayers};
use common::{
    sets::{SceneLoopSets, SceneSets, SetupSets},
    structs::{
        AudioEmitter, AudioType, PrimaryCameraRes, Rolloff, SystemAudio,
        PRIMARY_AVATAR_LIGHT_LAYER_INDEX,
    },
    util::AudioReceiver,
};
use dcl_component::{
    proto_components::sdk::components::{common::MediaState, PbAudioSource},
    SceneComponentId, SceneCrdtTimestamp,
};
use dcl_types::interface::ComponentPosition;
use ipfs::{
    ipfs_path::{IpfsPath, IpfsType},
    IpfsAssetServer,
};
use scene_runner::{
    initialize_scene::SuperUserScene,
    renderer_context::RendererSceneContext,
    update_world::{process_crdt_lww_updates, AddCrdtInterfaceExt},
    SceneEntity, SceneLoopSchedule,
};

#[derive(Component, Debug)]
#[require(LastPropagatedAudioState)]
pub struct AudioSource(pub(crate) PbAudioSource);

/// The emitter's play has started: kira has an instance for it natively, the page a graph on the
/// web. A play the backend has asked for but that has not started yet is a [`RetryEmitter`].
#[derive(Component)]
pub struct Playing;

/// The emitter's play is queued: its clip, kira's instance or the page's buffer is not ready yet.
#[derive(Component)]
pub struct RetryEmitter;

/// Where the emitter's clip asset is, as the asset server last reported it.
#[derive(Component, Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ClipLoad {
    Loading,
    Loaded,
    Failed,
}

/// The clip's state can change without a write from its scene: its clip is loading or failed,
/// or its play is asked for, queued or sounding. Only these clips are looked at every frame; a
/// clip at rest waits for its scene's next write.
#[derive(Component)]
pub(crate) struct ActiveClip;

/// Whether only a write from its scene can change the clip's state: no play is asked for, queued
/// or sounding, and the clip is loaded or the source names none. A failed clip is not at rest,
/// as the engine may load it again.
pub(crate) fn clip_rests(
    url_empty: bool,
    load: Option<ClipLoad>,
    asked_to_play: bool,
    playing: bool,
    queued: bool,
) -> bool {
    !playing && !queued && (url_empty || (load == Some(ClipLoad::Loaded) && !asked_to_play))
}

/// The timestamp of the `playing = false` the scene was sent when its clip ended. A scene write
/// that does not pass it was made before the scene read that end.
#[derive(Component)]
pub(crate) struct ReportedFinish(pub(crate) SceneCrdtTimestamp);

/// The last `PBAudioEvent` state the scene was told about for this AudioSource, `MS_NONE` until
/// the first.
#[derive(Component, Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct LastPropagatedAudioState(pub(crate) MediaState);

impl Default for LastPropagatedAudioState {
    fn default() -> Self {
        Self(MediaState::MsNone)
    }
}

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
        // On a scene's reply before it is applied, in the pass that receives it, so the scene's
        // next tick starts from what this settles.
        app.world_mut()
            .resource_mut::<SceneLoopSchedule>()
            .add_systems(
                crate::audio_events::settle_stale_audio_source_writes
                    .in_set(SceneLoopSets::UpdateWorld)
                    .before(process_crdt_lww_updates::<PbAudioSource, AudioSource>),
            );
        app.add_systems(
            Update,
            (
                map_scene_audio_sources,
                track_clip_load,
                crate::audio_events::report_audio_source_events,
            )
                .chain()
                .in_set(SceneSets::PostLoop),
        );
        app.add_systems(Startup, setup_audio.in_set(SetupSets::Main));
    }

    fn finish(&self, app: &mut App) {
        if !app.is_plugin_added::<bevy_kira_audio::AudioPlugin>() {
            error!("bevy_kira_audio is missing, there will be no sounds.");
        }
    }
}

/// A scene re-sends `current_time` with every change of the component (volume, loop, pitch), so
/// only a value that differs from the previous write's is a seek. Sending the component again
/// unchanged is the scene's request to play from `current_time` again.
fn asks_to_seek(previous: Option<&AudioEmitter>, next: &AudioEmitter) -> bool {
    next.seek_time.is_some()
        && previous.is_some_and(|previous| {
            previous.seek_time != next.seek_time || same_playback(previous, next)
        })
}

/// Whether this write of `emitter` replaces the play of its clip with a new one from `seek_time`,
/// rather than keeping it.
pub(crate) fn replaces_play(emitter: &Ref<AudioEmitter>) -> bool {
    emitter.is_changed() && emitter.seek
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
            seek: false,
            ty: if system_scene {
                AudioType::System
            } else {
                AudioType::Scene
            },
            rolloff: Rolloff::Quadratic,
        };
        emitter.seek = asks_to_seek(same_clip.as_deref(), &emitter);

        debug!("emitter: {emitter:?}");

        commands.entity(ent).try_insert(emitter);
    }
}

/// Whether the asset server is asked again where an emitter's clip is. A loaded clip stays loaded
/// until the emitter changes. A failed one is asked about every frame: the engine loads a failed
/// clip again under the same handle (its original after a variant that does not decode, or a
/// fresh download after a bad cache entry), without touching the emitter.
fn reads_clip_load(load: Option<ClipLoad>, emitter_changed: bool) -> bool {
    emitter_changed || load != Some(ClipLoad::Loaded)
}

/// Mirrors the asset server's view of a clip into [`ClipLoad`], writing only on a change, for
/// the emitters written this frame and the clips that are not at rest.
fn track_clip_load(
    mut commands: Commands,
    emitters: Query<
        (Entity, Ref<AudioEmitter>, Option<&ClipLoad>),
        (
            With<AudioSource>,
            Or<(Changed<AudioEmitter>, With<ActiveClip>)>,
        ),
    >,
    asset_server: Res<AssetServer>,
) {
    for (ent, emitter, maybe_load) in emitters.iter() {
        if !reads_clip_load(maybe_load.copied(), emitter.is_changed()) {
            continue;
        }
        let load = match asset_server.get_load_state(emitter.handle.id()) {
            Some(LoadState::Loaded) => ClipLoad::Loaded,
            Some(LoadState::Failed(_)) => ClipLoad::Failed,
            Some(LoadState::NotLoaded | LoadState::Loading) | None => ClipLoad::Loading,
        };
        if maybe_load != Some(&load) {
            commands.entity(ent).try_insert(load);
        }
    }
}

#[cfg(test)]
mod tests {
    use common::structs::AudioEmitter;

    use super::{asks_to_seek, clip_rests, reads_clip_load, ClipLoad};

    #[test]
    fn a_failed_clip_is_asked_about_again_and_a_loaded_one_is_not() {
        assert!(reads_clip_load(None, false));
        assert!(reads_clip_load(Some(ClipLoad::Loading), false));
        assert!(reads_clip_load(Some(ClipLoad::Failed), false));
        assert!(!reads_clip_load(Some(ClipLoad::Loaded), false));
        // a changed emitter may name another clip
        assert!(reads_clip_load(Some(ClipLoad::Loaded), true));
    }

    #[test]
    fn a_clip_rests_only_when_loaded_and_not_asked_to_play() {
        use ClipLoad::*;
        // (url_empty, load, asked_to_play, playing, queued)
        assert!(clip_rests(false, Some(Loaded), false, false, false));
        assert!(clip_rests(true, None, false, false, false));
        assert!(clip_rests(true, Some(Failed), true, false, false));
        // asked to play: its play is about to start, or its end is about to be written back
        assert!(!clip_rests(false, Some(Loaded), true, false, false));
        assert!(!clip_rests(false, Some(Loaded), false, true, false));
        assert!(!clip_rests(false, Some(Loaded), false, false, true));
        assert!(!clip_rests(true, None, true, false, true));
        assert!(!clip_rests(false, None, false, false, false));
        assert!(!clip_rests(false, Some(Loading), false, false, false));
        assert!(!clip_rests(false, Some(Failed), false, false, false));
    }

    fn sent(seek_time: Option<f32>) -> AudioEmitter {
        AudioEmitter {
            seek_time,
            ..Default::default()
        }
    }

    #[test]
    fn a_changed_property_with_the_same_current_time_is_not_a_seek() {
        let previous = sent(Some(0.0));
        for changed in [
            AudioEmitter {
                volume: 0.5,
                ..sent(Some(0.0))
            },
            AudioEmitter {
                playback_speed: 1.1,
                ..sent(Some(0.0))
            },
            AudioEmitter {
                r#loop: true,
                ..sent(Some(0.0))
            },
            AudioEmitter {
                global: true,
                ..sent(Some(0.0))
            },
            AudioEmitter {
                playing: false,
                ..sent(Some(0.0))
            },
        ] {
            assert!(!asks_to_seek(Some(&previous), &changed));
        }
    }

    #[test]
    fn a_new_current_time_is_a_seek() {
        assert!(asks_to_seek(Some(&sent(Some(0.0))), &sent(Some(5.0))));
        let louder = AudioEmitter {
            volume: 0.5,
            ..sent(Some(5.0))
        };
        assert!(asks_to_seek(Some(&sent(Some(0.0))), &louder));
    }

    #[test]
    fn a_current_time_set_again_after_it_was_cleared_is_a_seek() {
        assert!(asks_to_seek(Some(&sent(None)), &sent(Some(0.0))));
    }

    #[test]
    fn a_cleared_current_time_is_not_a_seek() {
        assert!(!asks_to_seek(Some(&sent(Some(5.0))), &sent(None)));
    }

    #[test]
    fn the_same_component_sent_again_is_a_seek() {
        assert!(asks_to_seek(Some(&sent(Some(0.0))), &sent(Some(0.0))));
        assert!(asks_to_seek(Some(&sent(Some(2.5))), &sent(Some(2.5))));
    }

    #[test]
    fn the_same_component_sent_again_with_no_current_time_is_not_a_seek() {
        assert!(!asks_to_seek(Some(&sent(None)), &sent(None)));
    }

    #[test]
    fn a_first_write_or_a_new_clip_is_not_a_seek() {
        assert!(!asks_to_seek(None, &sent(Some(0.0))));
    }
}
