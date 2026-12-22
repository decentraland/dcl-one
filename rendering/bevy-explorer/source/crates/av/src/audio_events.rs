//! `PBAudioEvent` for scene AudioSources: the state of each clip goes to the scene as a
//! grow-only append whenever it changes, and a clip that plays to its end writes
//! `playing = false` back into the scene's `PBAudioSource`, so the scene can tell a clip it asked
//! for from one that is sounding, and play it again by sending `playing = true`.

use bevy::prelude::*;
use common::structs::MonotonicTimestamp;
use dcl_component::{
    proto_components::sdk::components::{common::MediaState, PbAudioEvent, PbAudioSource},
    CrdtType, SceneComponentId,
};
use scene_runner::{renderer_context::RendererSceneContext, ContainerEntity};

use crate::audio_source::{AudioSource, ClipLoad, LastPropagatedAudioState, Playing, RetryEmitter};

/// The state a clip reports: nothing to play, the clip loading, a load failure, or playing
/// versus ready. A stopped or finished clip is `Ready`: clips have no paused or finished state.
///
/// `playing` is a started play ([`Playing`]: kira's instance, the page's graph). A `queued` play
/// ([`RetryEmitter`]: kira has no instance yet, or the page no buffer) is not playing: it reads
/// `Loading` until it starts, or stays `Ready` when a ready clip is played again, so a replay
/// goes from `Ready` straight to `Playing`.
pub(crate) fn audio_source_state(
    url_empty: bool,
    load: Option<ClipLoad>,
    playing: bool,
    queued: bool,
    last: MediaState,
) -> MediaState {
    if url_empty {
        return MediaState::MsNone;
    }
    match load {
        None | Some(ClipLoad::Loading) => MediaState::MsLoading,
        Some(ClipLoad::Failed) => MediaState::MsError,
        Some(ClipLoad::Loaded) if playing => MediaState::MsPlaying,
        Some(ClipLoad::Loaded) if queued && last != MediaState::MsReady => MediaState::MsLoading,
        Some(ClipLoad::Loaded) => MediaState::MsReady,
    }
}

/// A clip played to its end: it was playing, it is ready again, `playing` is still set and it
/// does not loop. A source with `playing` cleared (the scene stopped it) or looping is not a
/// finish.
pub(crate) fn is_natural_finish(
    previous: MediaState,
    state: MediaState,
    source: &PbAudioSource,
) -> bool {
    previous == MediaState::MsPlaying
        && state == MediaState::MsReady
        && source.playing()
        && !source.r#loop()
}

/// Appends an `AudioEvent` for every AudioSource whose state changed since the last one, and
/// writes the finish of a non-looping clip back as `playing = false`. A scene that wrote the
/// AudioSource this frame keeps its write: the backend plays it again, so it is no finish.
#[expect(clippy::type_complexity)]
pub(crate) fn report_audio_source_events(
    mut sources: Query<(
        &ContainerEntity,
        &mut AudioSource,
        Option<&ClipLoad>,
        Has<Playing>,
        Has<RetryEmitter>,
        &mut LastPropagatedAudioState,
    )>,
    mut scenes: Query<&mut RendererSceneContext>,
    timestamp: Res<MonotonicTimestamp<PbAudioEvent>>,
) {
    for (container, mut source, maybe_load, playing, queued, mut last) in sources.iter_mut() {
        let state = audio_source_state(
            source.0.audio_clip_url.is_empty(),
            maybe_load.copied(),
            playing,
            queued,
            last.0,
        );
        if state == last.0 {
            continue;
        }
        let Ok(mut context) = scenes.get_mut(container.root) else {
            continue;
        };
        let finished = !source.is_changed() && is_natural_finish(last.0, state, &source.0);
        last.0 = state;
        // the protocol's monotonic counter, shared with the AudioStream events
        let event = PbAudioEvent {
            state: state as i32,
            timestamp: timestamp.next_timestamp(),
        };
        context.update_crdt(
            SceneComponentId::AUDIO_EVENT,
            CrdtType::GO_ANY,
            container.container_id,
            &event,
        );
        if finished {
            debug!(
                "audio clip `{}` finished: writing playing=false back",
                source.0.audio_clip_url
            );
            let written = PbAudioSource {
                playing: Some(false),
                ..source.0.clone()
            };
            context.update_crdt(
                SceneComponentId::AUDIO_SOURCE,
                CrdtType::LWW_ENT,
                container.container_id,
                &written,
            );
            // the engine's copy follows what was written, without a change event
            source.bypass_change_detection().0 = written;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bevy::platform::collections::HashSet;
    use dcl_component::{DclReader, FromDclReader, SceneEntityId};
    use dcl_types::SceneId;

    #[test]
    fn clip_states_follow_the_clip_and_its_play() {
        use ClipLoad::*;
        use MediaState::*;
        let state = |url_empty, load, playing, queued, last| {
            audio_source_state(url_empty, load, playing, queued, last)
        };
        assert_eq!(state(true, Some(Loaded), true, false, MsPlaying), MsNone);
        assert_eq!(state(false, None, false, true, MsNone), MsLoading);
        assert_eq!(state(false, Some(Loading), true, false, MsNone), MsLoading);
        assert_eq!(state(false, Some(Failed), false, true, MsLoading), MsError);
        assert_eq!(
            state(false, Some(Loaded), true, false, MsLoading),
            MsPlaying
        );
        assert_eq!(state(false, Some(Loaded), false, false, MsPlaying), MsReady);
    }

    #[test]
    fn a_queued_play_is_not_playing() {
        use ClipLoad::*;
        use MediaState::*;
        // loaded, but kira has no instance or the page no buffer yet
        assert_eq!(
            audio_source_state(false, Some(Loaded), false, true, MsLoading),
            MsLoading
        );
        assert_eq!(
            audio_source_state(false, Some(Loaded), false, true, MsNone),
            MsLoading
        );
        // a ready clip played again stays ready until its play starts
        assert_eq!(
            audio_source_state(false, Some(Loaded), false, true, MsReady),
            MsReady
        );
        // a play that replaces a sounding one keeps playing
        assert_eq!(
            audio_source_state(false, Some(Loaded), true, true, MsPlaying),
            MsPlaying
        );
    }

    fn source(playing: bool, looping: bool) -> PbAudioSource {
        PbAudioSource {
            playing: Some(playing),
            volume: Some(0.5),
            r#loop: Some(looping),
            pitch: Some(1.25),
            audio_clip_url: "sounds/clip.ogg".to_owned(),
            current_time: None,
            global: Some(true),
        }
    }

    #[test]
    fn a_finish_is_only_playing_to_ready_of_a_non_looping_source_still_asked_to_play() {
        use MediaState::*;
        assert!(is_natural_finish(MsPlaying, MsReady, &source(true, false)));
        assert!(!is_natural_finish(
            MsPlaying,
            MsReady,
            &source(false, false)
        ));
        assert!(!is_natural_finish(MsPlaying, MsReady, &source(true, true)));
        assert!(!is_natural_finish(MsReady, MsPlaying, &source(true, false)));
        assert!(!is_natural_finish(MsPlaying, MsError, &source(true, false)));
        assert!(!is_natural_finish(MsLoading, MsReady, &source(true, false)));
    }

    fn scene_context() -> RendererSceneContext {
        RendererSceneContext::new(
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
        )
    }

    fn entity_id() -> SceneEntityId {
        SceneEntityId::new(512, 0)
    }

    struct Harness {
        app: App,
        scene: Entity,
        clip: Entity,
    }

    /// A loaded clip whose scene was last told `previous`, playing or not, after a first frame:
    /// the spawn is not a scene write in the frames the tests look at.
    fn harness(source: PbAudioSource, previous: MediaState, playing: bool) -> Harness {
        let mut app = App::new();
        app.init_resource::<MonotonicTimestamp<PbAudioEvent>>()
            .add_systems(Update, report_audio_source_events);
        let scene = app.world_mut().spawn(scene_context()).id();
        let mut clip = app.world_mut().spawn((
            AudioSource(source),
            ContainerEntity {
                container: scene,
                root: scene,
                container_id: entity_id(),
            },
            ClipLoad::Loaded,
            LastPropagatedAudioState(previous),
        ));
        if playing {
            clip.insert(Playing);
        }
        let clip = clip.id();
        let mut h = Harness { app, scene, clip };
        h.update();
        h.take();
        // the first frame may have reported the clip: put it back on `previous`
        h.app
            .world_mut()
            .entity_mut(clip)
            .insert(LastPropagatedAudioState(previous));
        h
    }

    impl Harness {
        fn update(&mut self) {
            self.app.update();
        }

        fn set_playing(&mut self, playing: bool) {
            let mut clip = self.app.world_mut().entity_mut(self.clip);
            if playing {
                clip.insert(Playing);
            } else {
                clip.remove::<Playing>();
            }
        }

        /// The audio events appended since the last call, and the AudioSource written back, if any.
        fn take(&mut self) -> (Vec<PbAudioEvent>, Option<PbAudioSource>) {
            let mut context = self
                .app
                .world_mut()
                .get_mut::<RendererSceneContext>(self.scene)
                .unwrap();
            let updates = context.crdt_store.take_updates();
            let events = updates
                .go
                .get(&SceneComponentId::AUDIO_EVENT)
                .and_then(|state| state.0.get(&entity_id()))
                .map(|entries| {
                    entries
                        .iter()
                        .map(|entry| {
                            PbAudioEvent::from_reader(&mut DclReader::new(&entry.data)).unwrap()
                        })
                        .collect()
                })
                .unwrap_or_default();
            let written = updates
                .lww
                .get(&SceneComponentId::AUDIO_SOURCE)
                .and_then(|state| state.last_write.get(&entity_id()))
                .map(|entry| PbAudioSource::from_reader(&mut DclReader::new(&entry.data)).unwrap());
            (events, written)
        }

        fn last_state(&self) -> MediaState {
            self.app
                .world()
                .get::<LastPropagatedAudioState>(self.clip)
                .unwrap()
                .0
        }

        fn engine_source(&self) -> PbAudioSource {
            self.app
                .world()
                .get::<AudioSource>(self.clip)
                .unwrap()
                .0
                .clone()
        }
    }

    #[test]
    fn a_finished_clip_is_reported_ready_and_written_back_once() {
        let mut h = harness(source(true, false), MediaState::MsPlaying, true);
        h.set_playing(false);
        h.update();
        let (events, written) = h.take();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].state, MediaState::MsReady as i32);
        let written = written.expect("the AudioSource is written back");
        assert_eq!(written.playing, Some(false));
        assert_eq!(
            PbAudioSource {
                playing: Some(true),
                ..written.clone()
            },
            source(true, false),
            "every other field is kept"
        );
        assert_eq!(h.engine_source().playing, Some(false));
        assert_eq!(h.last_state(), MediaState::MsReady);

        h.update();
        let (events, written) = h.take();
        assert!(events.is_empty(), "no second event: {events:?}");
        assert!(written.is_none(), "no second write-back");
    }

    #[test]
    fn event_timestamps_count_up() {
        let mut h = harness(source(true, false), MediaState::MsPlaying, true);
        h.set_playing(false);
        h.update();
        let (first, _) = h.take();
        h.set_playing(true);
        h.update();
        let (second, _) = h.take();
        assert_eq!(second[0].state, MediaState::MsPlaying as i32);
        assert!(second[0].timestamp > first[0].timestamp);
    }

    #[test]
    fn a_scene_stop_is_an_event_without_a_write_back() {
        let mut h = harness(source(false, false), MediaState::MsPlaying, true);
        h.set_playing(false);
        h.update();
        let (events, written) = h.take();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].state, MediaState::MsReady as i32);
        assert!(written.is_none());
    }

    #[test]
    fn a_scene_write_in_the_frame_of_the_end_is_kept() {
        let mut h = harness(source(true, false), MediaState::MsPlaying, true);
        h.set_playing(false);
        // the scene sends the clip again, playing, as it ends: the backend plays it again
        let mut again = source(true, false);
        again.volume = Some(0.75);
        h.app
            .world_mut()
            .entity_mut(h.clip)
            .insert(AudioSource(again));
        h.update();
        let (events, written) = h.take();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].state, MediaState::MsReady as i32);
        assert!(written.is_none(), "the scene's own write wins");
        assert_eq!(h.engine_source().playing, Some(true));
    }

    #[test]
    fn a_looping_clip_is_never_written_back() {
        let mut h = harness(source(true, true), MediaState::MsPlaying, true);
        h.set_playing(false);
        h.update();
        let (events, written) = h.take();
        assert_eq!(events.len(), 1);
        assert!(written.is_none());
    }

    #[test]
    fn an_unchanged_state_is_not_repeated() {
        let mut h = harness(source(true, false), MediaState::MsPlaying, true);
        h.update();
        let (events, written) = h.take();
        assert!(events.is_empty());
        assert!(written.is_none());
    }

    #[test]
    fn a_queued_play_reports_playing_only_once_it_starts() {
        let mut h = harness(source(true, false), MediaState::MsLoading, false);
        h.app.world_mut().entity_mut(h.clip).insert(RetryEmitter);
        h.update();
        let (events, _) = h.take();
        assert!(events.is_empty(), "still loading while queued: {events:?}");

        h.app
            .world_mut()
            .entity_mut(h.clip)
            .remove::<RetryEmitter>();
        h.set_playing(true);
        h.update();
        let (events, _) = h.take();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].state, MediaState::MsPlaying as i32);
    }

    #[test]
    fn a_failed_load_and_an_empty_url_are_reported() {
        let mut h = harness(source(true, false), MediaState::MsNone, false);
        h.app
            .world_mut()
            .entity_mut(h.clip)
            .insert(ClipLoad::Failed);
        h.update();
        let (events, _) = h.take();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].state, MediaState::MsError as i32);

        let mut empty = source(true, false);
        empty.audio_clip_url.clear();
        let mut h = harness(empty, MediaState::MsLoading, false);
        h.update();
        let (events, _) = h.take();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].state, MediaState::MsNone as i32);
    }
}
