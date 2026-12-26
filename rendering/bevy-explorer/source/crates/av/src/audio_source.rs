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

/// Where an emitter's clip is, as the asset server holds it now. It is asked each time the clip
/// is looked at and kept nowhere: the engine loads a failed clip again under the same handle (its
/// original after a variant that does not decode, or a fresh download after a bad cache entry),
/// without touching the emitter. `None` for a source with no emitter yet, or a handle the server
/// does not know.
pub(crate) fn clip_load(
    asset_server: &AssetServer,
    emitter: Option<&AudioEmitter>,
) -> Option<LoadState> {
    asset_server.get_load_state(emitter?.handle.id())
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
    loaded: bool,
    asked_to_play: bool,
    playing: bool,
    queued: bool,
) -> bool {
    !playing && !queued && (url_empty || (loaded && !asked_to_play))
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

/// What a backend is playing for a scene's clip, which the scene's components do not carry:
/// where the play is and how loud the engine plays it. A backend writes it while the play has
/// started ([`Playing`]: kira's instance, the page's graph) and removes it with the play, and
/// `/media_state` reads it. Only a scene's emitters get one: it changes every frame, and nothing
/// reads it for an avatar's sounds, an emote's or the UI's.
#[derive(Component, Debug, Clone, Copy, PartialEq)]
pub(crate) struct EmitterPlayback {
    /// Seconds into the clip.
    pub(crate) position: f64,
    /// The gain sent to the backend, before panning: the clip's volume and its bus's slider
    /// ([`AudioEmitter::source_volume`], zero while the player is outside the clip's scene) times
    /// the distance falloff of a clip that is not `global`.
    pub(crate) gain: f32,
}

impl EmitterPlayback {
    /// Records this frame's play: in place once the emitter has a record, so a play costs one
    /// command, when it starts.
    pub(crate) fn record(
        self,
        commands: &mut Commands,
        entity: Entity,
        existing: Option<Mut<EmitterPlayback>>,
    ) {
        match existing {
            Some(mut existing) => {
                existing.set_if_neq(self);
            }
            None => {
                commands.entity(entity).try_insert(self);
            }
        }
    }

    /// Drops the record of an emitter whose play is over or has not started.
    pub(crate) fn forget(
        commands: &mut Commands,
        entity: Entity,
        existing: Option<Mut<EmitterPlayback>>,
    ) {
        if existing.is_some() {
            commands.entity(entity).try_remove::<EmitterPlayback>();
        }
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
        app.add_observer(crate::audio_events::forget_removed_audio_source);
        app.add_systems(
            Update,
            (
                map_scene_audio_sources,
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

/// Whether a write keeps the play the previous write of its clip asked for, rather than asking
/// for one: both ask to play, and this one neither seeks nor turns `loop` on. A scene that fades
/// a clip or changes its pitch sends such writes. They never start a play, so the clip's end
/// stays its end: only a write that asks to play again (`playing` set after it was cleared, a
/// seek, `loop` turned on, another clip) plays a clip that has ended.
fn continues_play(previous: Option<&AudioEmitter>, next: &AudioEmitter) -> bool {
    next.playing
        && !next.seek
        && previous.is_some_and(|previous| previous.playing && !turns_loop_on(previous, next))
}

/// Whether a write turns `loop` on for the play the previous write asked for. It asks that play
/// to go on past its end, so it is the scene's request to play: a play that is sounding loops
/// from then on, and one that has just ended, which the scene could not have read, starts again
/// and loops.
fn turns_loop_on(previous: &AudioEmitter, next: &AudioEmitter) -> bool {
    next.r#loop && !previous.r#loop
}

/// Where the web backend's clock for a play stands: the seconds of the clip behind it. A play
/// that loops keeps its clock within the pass it is in, so a play whose `loop` is then turned
/// off ends with that pass, as the page plays it.
#[cfg(any(feature = "html", test))]
pub(crate) fn clip_clock(elapsed: f64, duration: f64, looping: bool) -> f64 {
    if looping && duration > 0.0 {
        elapsed.rem_euclid(duration)
    } else {
        elapsed
    }
}

/// The web backend's clock for a play after one more frame. The page plays in real time, also
/// through a frame the engine was long over and while its tab was hidden, so the frame's real
/// length counts in full: the engine's own time holds a frame to a quarter of a second, and a
/// clock counted in it would fall behind the sound by the rest.
#[cfg(any(feature = "html", test))]
pub(crate) fn advance_clip_clock(
    clock: f64,
    frame: &Time<Real>,
    playback_speed: f32,
    duration: f64,
    looping: bool,
) -> f64 {
    clip_clock(
        clock + frame.delta_secs_f64() * playback_speed as f64,
        duration,
        looping,
    )
}

/// The playback a scene's AudioSource asks for: every value of its emitter but the clip, the bus
/// and the distance curve.
fn playback(source: &PbAudioSource) -> AudioEmitter {
    AudioEmitter {
        playing: source.playing(),
        playback_speed: source.pitch.unwrap_or(1.0),
        r#loop: source.r#loop(),
        volume: crate::scene_volume(source.volume),
        global: source.global(),
        seek_time: source.current_time.filter(|time| *time < 1e6),
        ..Default::default()
    }
}

/// Whether a scene's write asks to play again the clip that `ended`: it names that clip, asks to
/// play, and against the play that ended it asks to seek ([`asks_to_seek`]) or turns `loop` on
/// ([`turns_loop_on`]). The SDK's `playSound` is such a write: it sends the component again with
/// its `currentTime`. A write that only changes the volume, with or without the same
/// `currentTime`, is not.
pub(crate) fn replays(ended: &PbAudioSource, written: &PbAudioSource) -> bool {
    let ended_play = AudioEmitter {
        playing: true,
        ..playback(ended)
    };
    let asked = playback(written);
    written.audio_clip_url == ended.audio_clip_url
        && written.playing()
        && (asks_to_seek(Some(&ended_play), &asked) || turns_loop_on(&ended_play, &asked))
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

        let mut emitter = AudioEmitter {
            handle,
            ty: if system_scene {
                AudioType::System
            } else {
                AudioType::Scene
            },
            rolloff: Rolloff::Quadratic,
            ..playback(&audio_source.0)
        };
        let ignored_time = audio_source
            .0
            .current_time
            .filter(|_| emitter.seek_time.is_none());
        if let Some(time) = ignored_time {
            warn!(
                "ignoring ridiculous time offset {} for audio clip `{}`",
                time, audio_source.0.audio_clip_url
            );
        }
        emitter.seek = asks_to_seek(same_clip.as_deref(), &emitter);
        // an AudioSource added again after its removal finds no emitter (its removal took it), so
        // it asks for its play
        emitter.continues = continues_play(same_clip.as_deref(), &emitter);

        debug!("emitter: {emitter:?}");

        commands.entity(ent).try_insert(emitter);
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use bevy::prelude::{Real, Time};
    use common::structs::AudioEmitter;

    use super::{
        advance_clip_clock, asks_to_seek, clip_clock, clip_rests, continues_play, replays,
        PbAudioSource,
    };

    #[test]
    fn a_clip_rests_only_when_loaded_and_not_asked_to_play() {
        // (url_empty, loaded, asked_to_play, playing, queued)
        assert!(clip_rests(false, true, false, false, false));
        assert!(clip_rests(true, false, false, false, false));
        assert!(clip_rests(true, false, true, false, false));
        // asked to play: its play is about to start, or its end is about to be written back
        assert!(!clip_rests(false, true, true, false, false));
        assert!(!clip_rests(false, true, false, true, false));
        assert!(!clip_rests(false, true, false, false, true));
        assert!(!clip_rests(true, false, true, false, true));
        // loading or failed: the asset server may yet change what the clip reads
        assert!(!clip_rests(false, false, false, false, false));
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

    #[test]
    fn a_write_continues_a_play_when_both_ask_to_play_and_it_does_not_seek() {
        let asked = sent(Some(0.0));
        let fade = AudioEmitter {
            volume: 0.5,
            ..sent(Some(0.0))
        };
        assert!(continues_play(Some(&asked), &fade));
        assert!(continues_play(Some(&sent(None)), &sent(None)));
        // a first write, or the first of another clip
        assert!(!continues_play(None, &fade));
        // the play was stopped, or its end was written back
        let stopped = AudioEmitter {
            playing: false,
            ..sent(Some(0.0))
        };
        assert!(!continues_play(Some(&stopped), &fade));
        assert!(!continues_play(Some(&asked), &stopped));
        // a seek asks for the play again
        let seek = AudioEmitter {
            seek: true,
            ..sent(Some(0.0))
        };
        assert!(!continues_play(Some(&asked), &seek));
    }

    #[test]
    fn a_write_that_turns_loop_on_asks_for_the_play() {
        let once = sent(Some(0.0));
        let looping = AudioEmitter {
            r#loop: true,
            ..sent(Some(0.0))
        };
        // the play is asked to go on past its end: the clip plays again if it has just ended
        assert!(!continues_play(Some(&once), &looping));
        // a play that already loops, and one whose `loop` is turned off, are continued
        let quieter = AudioEmitter {
            r#loop: true,
            volume: 0.5,
            ..sent(Some(0.0))
        };
        assert!(continues_play(Some(&looping), &quieter));
        assert!(continues_play(Some(&looping), &once));
    }

    /// The web backend's clock after `seconds` of a clip of `duration`, a tenth at a time.
    fn clock_after(start: f64, seconds: f64, duration: f64, looping: bool) -> f64 {
        let steps = (seconds * 10.0).round() as usize;
        (0..steps).fold(start, |clock, _| clip_clock(clock + 0.1, duration, looping))
    }

    #[test]
    fn a_looping_play_keeps_its_clock_within_the_pass() {
        // 8 s into a looping 3 s clip: 2 s into its third pass
        let looped = clock_after(0.0, 8.0, 3.0, true);
        assert!((looped - 2.0).abs() < 1e-6, "{looped}");
        // `loop` is turned off there: the play has the rest of the pass left, a second of it
        assert!(looped < 3.0, "the play is cut off at once");
        assert!(clock_after(looped, 0.9, 3.0, false) < 3.0);
        assert!(clock_after(looped, 1.1, 3.0, false) >= 3.0);
        // a play that does not loop runs past its clip's end, which is how its end is seen
        assert!(clock_after(0.0, 3.1, 3.0, false) >= 3.0);
        // a looping play started past the clip's end is within a pass too
        assert!((clip_clock(7.0, 3.0, true) - 1.0).abs() < 1e-9);
    }

    /// One frame of the engine as real time counts it, `seconds` long.
    fn frame_of(seconds: f64) -> Time<Real> {
        let mut frame = Time::<Real>::default();
        frame.update_with_duration(Duration::ZERO);
        frame.update_with_duration(Duration::from_secs_f64(seconds));
        frame
    }

    #[test]
    fn a_long_frame_counts_in_full_on_the_web_clock() {
        // the tab was hidden for 12 s, which the engine sees as one frame: a clip of 8 s that
        // was 2 s in has played out on the page, so its clock is past the end
        let away = frame_of(12.0);
        assert!(advance_clip_clock(2.0, &away, 1.0, 8.0, false) >= 8.0);
        // a looping clip of 3 s that was 1 s in is 1 s into a later pass, with 2 s of it left
        // when `loop` is then turned off
        let looped = advance_clip_clock(1.0, &away, 1.0, 3.0, true);
        assert!((looped - 1.0).abs() < 1e-6, "{looped}");
        // the pitch scales the frame as it scales the sound
        let slowed = advance_clip_clock(2.0, &away, 0.5, 30.0, false);
        assert!((slowed - 8.0).abs() < 1e-6, "{slowed}");
        // an ordinary frame
        let frame = frame_of(0.016);
        let next = advance_clip_clock(2.0, &frame, 1.0, 8.0, false);
        assert!((next - 2.016).abs() < 1e-6, "{next}");
    }

    #[test]
    fn only_a_write_that_seeks_or_turns_loop_on_replays_the_clip_that_ended() {
        // the ended clip, as the engine holds it after writing its end back
        let ended = PbAudioSource {
            audio_clip_url: "sounds/a.ogg".to_owned(),
            playing: Some(false),
            volume: Some(0.5),
            current_time: Some(0.0),
            ..Default::default()
        };
        // the component the scene sent for the play, sent again: `playSound`
        let again = PbAudioSource {
            playing: Some(true),
            ..ended.clone()
        };
        assert!(replays(&ended, &again));
        let from_one = PbAudioSource {
            current_time: Some(1.0),
            volume: Some(0.2),
            ..again.clone()
        };
        assert!(replays(&ended, &from_one));
        // a fade carries the same `currentTime` with another volume
        let fade = PbAudioSource {
            volume: Some(0.2),
            ..again.clone()
        };
        assert!(!replays(&ended, &fade));
        // without a `currentTime` nothing asks to seek
        let no_time = PbAudioSource {
            current_time: None,
            ..ended.clone()
        };
        let no_time_again = PbAudioSource {
            playing: Some(true),
            ..no_time.clone()
        };
        assert!(!replays(&no_time, &no_time_again));
        // `loop` turned on asks the ended play to go on
        let looping = PbAudioSource {
            r#loop: Some(true),
            ..no_time_again.clone()
        };
        assert!(replays(&no_time, &looping));
        // a play that looped does not end, but a write that keeps its `loop` asks for nothing
        let looped = PbAudioSource {
            r#loop: Some(true),
            ..no_time.clone()
        };
        assert!(!replays(&looped, &looping));
        // a write that does not ask to play, and one of another clip
        assert!(!replays(&ended, &ended));
        let other = PbAudioSource {
            audio_clip_url: "sounds/b.ogg".to_owned(),
            ..again.clone()
        };
        assert!(!replays(&ended, &other));
    }
}

#[cfg(test)]
mod playback_tests {
    use bevy::prelude::*;

    use super::{EmitterPlayback, Playing};

    /// What the backend reads of each started play this frame: `None` once it is over.
    #[derive(Resource)]
    struct Sounding(Option<EmitterPlayback>);

    fn backend_frame(
        mut commands: Commands,
        sounding: Res<Sounding>,
        mut emitters: Query<(Entity, Option<&mut EmitterPlayback>), With<Playing>>,
    ) {
        for (entity, existing) in emitters.iter_mut() {
            match sounding.0 {
                Some(playback) => playback.record(&mut commands, entity, existing),
                None => EmitterPlayback::forget(&mut commands, entity, existing),
            }
        }
    }

    #[test]
    fn a_play_is_recorded_each_frame_and_forgotten_when_it_is_over() {
        let mut app = App::new();
        app.insert_resource(Sounding(None))
            .add_systems(Update, backend_frame);
        let emitter = app.world_mut().spawn(Playing).id();
        let frame = |app: &mut App, sounding: Option<EmitterPlayback>| {
            app.insert_resource(Sounding(sounding));
            app.update();
            app.world().get::<EmitterPlayback>(emitter).copied()
        };

        // no play yet: nothing to forget
        assert_eq!(frame(&mut app, None), None);
        let start = EmitterPlayback {
            position: 0.0,
            gain: 0.5,
        };
        assert_eq!(frame(&mut app, Some(start)), Some(start));
        let later = EmitterPlayback {
            position: 0.25,
            gain: 0.4,
        };
        assert_eq!(frame(&mut app, Some(later)), Some(later));
        assert_eq!(frame(&mut app, None), None);
    }
}
