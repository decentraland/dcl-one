//! `PBAudioEvent` for scene AudioSources: the state of each clip goes to the scene as a
//! grow-only append whenever it changes, and a clip that plays to its end writes
//! `playing = false` back into the scene's `PBAudioSource`, so the scene can tell a clip it asked
//! for from one that is sounding, and play it again by sending `playing = true`.

use bevy::prelude::*;
use common::structs::MonotonicTimestamp;
use dcl_component::{
    proto_components::sdk::components::{common::MediaState, PbAudioEvent, PbAudioSource},
    CrdtType, SceneComponentId, SceneEntityId,
};
use dcl_types::crdt::lww::CrdtLWWState;
use scene_runner::{
    renderer_context::RendererSceneContext,
    update_world::{settle_stale_lww_write, CrdtStateComponent},
    ContainerEntity,
};

use crate::{
    audio_source::{
        clip_rests, ActiveClip, AudioSource, ClipLoad, LastPropagatedAudioState, Playing,
        ReportedFinish, RetryEmitter,
    },
    plugin::push_audio_event,
};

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
///
/// Only the sources written this frame and the clips that are not at rest ([`ActiveClip`]) are
/// looked at.
#[expect(clippy::type_complexity)]
pub(crate) fn report_audio_source_events(
    mut commands: Commands,
    mut sources: Query<
        (
            Entity,
            &ContainerEntity,
            &mut AudioSource,
            Option<&ClipLoad>,
            Has<Playing>,
            Has<RetryEmitter>,
            &mut LastPropagatedAudioState,
            Has<ActiveClip>,
        ),
        Or<(Changed<AudioSource>, With<ActiveClip>)>,
    >,
    mut scenes: Query<&mut RendererSceneContext>,
    timestamp: Res<MonotonicTimestamp<PbAudioEvent>>,
) {
    for (ent, container, mut source, maybe_load, playing, queued, mut last, active) in
        sources.iter_mut()
    {
        let url_empty = source.0.audio_clip_url.is_empty();
        let load = maybe_load.copied();
        let state = audio_source_state(url_empty, load, playing, queued, last.0);
        if state != last.0 {
            if let Ok(mut context) = scenes.get_mut(container.root) {
                let finished = !source.is_changed() && is_natural_finish(last.0, state, &source.0);
                last.0 = state;
                push_audio_event(&mut context, container, &timestamp, state as i32);
                if finished {
                    debug!(
                        "audio clip `{}` finished: writing playing=false back",
                        source.0.audio_clip_url
                    );
                    let written = PbAudioSource {
                        playing: Some(false),
                        ..source.0.clone()
                    };
                    let told = context.update_crdt(
                        SceneComponentId::AUDIO_SOURCE,
                        CrdtType::LWW_ENT,
                        container.container_id,
                        &written,
                    );
                    // the engine's copy follows what was written, without a change event
                    source.bypass_change_detection().0 = written;
                    commands.entity(ent).try_insert(ReportedFinish(told));
                }
            }
        }

        let rests = clip_rests(url_empty, load, source.0.playing(), playing, queued);
        if rests && active {
            commands.entity(ent).try_remove::<ActiveClip>();
        } else if !rests && !active {
            commands.entity(ent).try_insert(ActiveClip);
        }
    }
}

/// A clip can end while its scene's tick is running. That tick's write was made before the scene
/// could read `playing = false`, still says the clip is playing, and would play it again. Such a
/// write of the clip that ended keeps its other changes with `playing` cleared; one that names
/// another clip is the scene's new request and is kept whole. Either way the scene is sent the
/// result, which its next tick starts from, so the scene and the engine hold the same
/// AudioSource. A removal is sent again, as the end the scene has yet to read would give it the
/// AudioSource back.
pub(crate) fn settle_stale_audio_source_writes(
    mut commands: Commands,
    mut scenes: Query<(
        &mut RendererSceneContext,
        &mut CrdtStateComponent<CrdtLWWState, PbAudioSource>,
    )>,
    mut finished: Query<(&mut ReportedFinish, &AudioSource)>,
) {
    for (mut context, mut writes) in scenes.iter_mut() {
        let told: Vec<(SceneEntityId, Entity)> = writes
            .last_write
            .keys()
            .filter_map(|id| {
                let ent = context.bevy_entity(*id)?;
                finished.contains(ent).then_some((*id, ent))
            })
            .collect();
        for (id, ent) in told {
            let Ok((mut finish, source)) = finished.get_mut(ent) else {
                continue;
            };
            let Some(write) = writes.last_write.get_mut(&id) else {
                continue;
            };
            if write.timestamp > finish.0 {
                // made after the scene read the end: playing the clip again is its choice
                commands.entity(ent).try_remove::<ReportedFinish>();
                continue;
            }
            let ended_clip = source.0.audio_clip_url.as_str();
            let mut same_clip = false;
            let settled = settle_stale_lww_write(
                &mut context,
                write,
                SceneComponentId::AUDIO_SOURCE,
                CrdtType::LWW_ENT,
                id,
                |written: &mut PbAudioSource| {
                    same_clip = written.audio_clip_url == ended_clip;
                    if same_clip {
                        written.playing = Some(false);
                    }
                },
            );
            match settled {
                // the scene has yet to read this one too
                Some(timestamp) if same_clip => finish.0 = timestamp,
                // another clip, whose end is not the one that was told
                Some(_) => {
                    commands.entity(ent).try_remove::<ReportedFinish>();
                }
                // a removal: the scene was sent it again
                None if !write.is_some => {
                    commands.entity(ent).try_remove::<ReportedFinish>();
                }
                None => {}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bevy::platform::collections::HashSet;
    use dcl_component::{DclReader, DclWriter, FromDclReader, SceneCrdtTimestamp};
    use dcl_types::{interface::CrdtStore, SceneId};
    use scene_runner::{update_world::process_crdt_lww_updates, DeletedSceneEntities};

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
    /// the spawn is not a scene write in the frames the tests look at. The clip is looked at in
    /// the next frame whether or not it is at rest. A scene's writes are settled and applied
    /// before the report, as in the engine's frame.
    fn harness(source: PbAudioSource, previous: MediaState, playing: bool) -> Harness {
        let mut app = App::new();
        app.init_resource::<MonotonicTimestamp<PbAudioEvent>>()
            .add_systems(
                Update,
                (
                    settle_stale_audio_source_writes,
                    process_crdt_lww_updates::<PbAudioSource, AudioSource>,
                    report_audio_source_events,
                )
                    .chain(),
            );
        let scene = app
            .world_mut()
            .spawn((scene_context(), DeletedSceneEntities::default()))
            .id();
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
        app.world_mut()
            .get_mut::<RendererSceneContext>(scene)
            .unwrap()
            .associate_bevy_entity(entity_id(), clip);
        let mut h = Harness { app, scene, clip };
        h.update();
        h.take();
        // the first frame may have reported the clip: put it back on `previous`
        h.app
            .world_mut()
            .entity_mut(clip)
            .insert((LastPropagatedAudioState(previous), ActiveClip));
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

        /// A scene write of the AudioSource, as a write from outside the scene loop.
        fn scene_sets(&mut self, source: PbAudioSource) {
            self.app
                .world_mut()
                .entity_mut(self.clip)
                .insert(AudioSource(source));
        }

        fn is_active(&self) -> bool {
            self.app.world().entity(self.clip).contains::<ActiveClip>()
        }

        fn has_reported_finish(&self) -> bool {
            self.app
                .world()
                .entity(self.clip)
                .contains::<ReportedFinish>()
        }

        /// The timestamp of the AudioSource in the scene's store.
        fn stored_timestamp(&self) -> u32 {
            self.app
                .world()
                .get::<RendererSceneContext>(self.scene)
                .unwrap()
                .crdt_store
                .lww
                .get(&SceneComponentId::AUDIO_SOURCE)
                .and_then(|state| state.last_write.get(&entity_id()))
                .map_or(0, |entry| entry.timestamp.0)
        }

        /// A scene's reply as `receive_scene_updates` takes it: the write's timestamp reaches
        /// the scene's store, and the write is applied in the next frame.
        fn scene_writes_at(&mut self, timestamp: u32, source: Option<&PbAudioSource>) {
            let bytes = source.map(|source| {
                let mut bytes = Vec::new();
                DclWriter::new(&mut bytes).write(source);
                bytes
            });
            let mut store = CrdtStore::default();
            store.try_update(
                SceneComponentId::AUDIO_SOURCE,
                CrdtType::LWW_ENT,
                entity_id(),
                SceneCrdtTimestamp(timestamp),
                bytes.as_deref().map(DclReader::new).as_mut(),
            );
            self.app
                .world_mut()
                .get_mut::<RendererSceneContext>(self.scene)
                .unwrap()
                .crdt_store
                .sync_lww_timestamps_from(&store);
            let updates = store.lww.remove(&SceneComponentId::AUDIO_SOURCE).unwrap();
            self.app
                .world_mut()
                .entity_mut(self.scene)
                .insert(CrdtStateComponent::<_, PbAudioSource>::new(updates));
        }

        /// A write by a scene that has read everything the engine wrote for it.
        fn scene_writes(&mut self, source: Option<&PbAudioSource>) {
            let timestamp = self.stored_timestamp() + 1;
            self.scene_writes_at(timestamp, source);
        }

        /// A write by a scene whose tick started before the engine's last write to it.
        fn scene_writes_stale(&mut self, source: Option<&PbAudioSource>) {
            let timestamp = self.stored_timestamp();
            self.scene_writes_at(timestamp, source);
        }

        /// What the scene has yet to be sent for its AudioSource: the timestamp, and the
        /// component or `None` for a removal.
        fn pending_write(&self) -> Option<(u32, Option<PbAudioSource>)> {
            let context = self
                .app
                .world()
                .get::<RendererSceneContext>(self.scene)
                .unwrap();
            let state = context
                .crdt_store
                .lww
                .get(&SceneComponentId::AUDIO_SOURCE)?;
            if !state.updates.contains(&entity_id()) {
                return None;
            }
            let entry = state.last_write.get(&entity_id())?;
            Some((
                entry.timestamp.0,
                entry
                    .is_some
                    .then(|| PbAudioSource::from_reader(&mut DclReader::new(&entry.data)).unwrap()),
            ))
        }

        /// Plays the clip to its end and returns the timestamp of the `playing = false` the
        /// scene is sent.
        fn play_to_the_end(&mut self) -> u32 {
            self.set_playing(false);
            self.update();
            let (timestamp, written) = self.pending_write().expect("the end was not written");
            assert_eq!(written.unwrap().playing, Some(false));
            assert!(self.has_reported_finish());
            self.take();
            timestamp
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
                .filter(|entry| entry.is_some)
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
        // the scene plays it again
        h.scene_sets(source(true, false));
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
        h.scene_sets(again);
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

    #[test]
    fn a_repaired_clip_leaves_ms_error() {
        let mut h = harness(source(true, false), MediaState::MsLoading, false);
        h.app
            .world_mut()
            .entity_mut(h.clip)
            .insert(ClipLoad::Failed);
        h.update();
        let (events, _) = h.take();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].state, MediaState::MsError as i32);
        assert!(h.is_active(), "a failed clip is still looked at");

        // the engine loads the clip again under the same handle, and its queued play starts
        h.app
            .world_mut()
            .entity_mut(h.clip)
            .insert((ClipLoad::Loaded, RetryEmitter));
        h.update();
        let (events, _) = h.take();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].state, MediaState::MsLoading as i32);

        h.app
            .world_mut()
            .entity_mut(h.clip)
            .remove::<RetryEmitter>();
        h.set_playing(true);
        h.update();
        let (events, _) = h.take();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].state, MediaState::MsPlaying as i32);

        h.set_playing(false);
        h.update();
        let (events, written) = h.take();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].state, MediaState::MsReady as i32);
        assert_eq!(written.unwrap().playing, Some(false));
    }

    #[test]
    fn a_clip_at_rest_is_looked_at_again_only_when_its_scene_writes() {
        let mut h = harness(source(false, false), MediaState::MsReady, false);
        h.update();
        assert!(!h.is_active(), "a loaded clip not asked to play is at rest");

        // nothing reads the clip while it rests, whatever its markers say
        h.set_playing(true);
        h.update();
        let (events, _) = h.take();
        assert!(
            events.is_empty(),
            "a clip at rest was looked at: {events:?}"
        );

        h.scene_sets(source(true, false));
        h.update();
        let (events, _) = h.take();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].state, MediaState::MsPlaying as i32);
        assert!(h.is_active());
    }

    #[test]
    fn a_clip_asked_to_play_is_looked_at_until_its_end_is_written_back() {
        let mut h = harness(source(true, false), MediaState::MsReady, false);
        // its play has not started: nothing to report, and it is not at rest
        h.update();
        let (events, _) = h.take();
        assert!(events.is_empty());
        assert!(h.is_active());

        h.set_playing(true);
        h.update();
        let (events, _) = h.take();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].state, MediaState::MsPlaying as i32);
        assert!(h.is_active());

        h.set_playing(false);
        h.update();
        let (events, written) = h.take();
        assert_eq!(events.len(), 1);
        assert_eq!(written.unwrap().playing, Some(false));
        assert!(!h.is_active(), "the ended clip is at rest");
    }

    #[test]
    fn a_write_made_before_the_scene_read_the_end_does_not_play_the_clip_again() {
        let mut h = harness(source(true, false), MediaState::MsPlaying, true);
        let told = h.play_to_the_end();

        // the scene's tick was running when the clip ended: it fades the clip and still holds
        // it as playing
        let mut fading = source(true, false);
        fading.volume = Some(0.25);
        h.scene_writes_stale(Some(&fading));
        h.update();
        assert_eq!(
            h.engine_source().playing,
            Some(false),
            "the clip plays again"
        );
        assert_eq!(
            h.engine_source().volume,
            Some(0.25),
            "the write's other change must apply"
        );

        // the scene's next tick starts from the settled AudioSource, which passes its own write
        let (timestamp, sent) = h.pending_write().expect("the scene is sent the result");
        assert!(timestamp > told);
        assert_eq!(
            sent,
            Some(PbAudioSource {
                playing: Some(false),
                ..fading
            })
        );
        let (events, _) = h.take();
        assert!(events.is_empty(), "no second end: {events:?}");
        assert!(h.has_reported_finish());

        // a write made after reading the end plays the clip again
        h.scene_writes(Some(&source(true, false)));
        h.update();
        assert_eq!(h.engine_source().playing, Some(true));
        assert!(h.pending_write().is_none(), "a fresh write is not answered");
        assert!(!h.has_reported_finish());
    }

    #[test]
    fn a_stale_write_that_names_another_clip_is_kept_and_sent_to_the_scene() {
        let mut h = harness(source(true, false), MediaState::MsPlaying, true);
        let told = h.play_to_the_end();

        let mut other = source(true, false);
        other.audio_clip_url = "sounds/b.ogg".to_owned();
        h.scene_writes_stale(Some(&other));
        h.update();
        assert_eq!(
            h.engine_source(),
            other,
            "the new clip is the scene's request"
        );

        // both writes carry one timestamp: the scene is sent its own, so it holds what plays
        let (timestamp, sent) = h.pending_write().expect("the scene is sent its write");
        assert!(timestamp > told);
        assert_eq!(sent, Some(other));
        assert!(!h.has_reported_finish());
    }

    #[test]
    fn a_removal_made_before_the_scene_read_the_end_is_sent_again() {
        let mut h = harness(source(true, false), MediaState::MsPlaying, true);
        let told = h.play_to_the_end();

        h.scene_writes_stale(None);
        h.update();
        let (timestamp, sent) = h.pending_write().expect("the removal is sent again");
        assert!(timestamp > told);
        assert!(
            sent.is_none(),
            "the end would give the scene its AudioSource back"
        );
        assert!(h.app.world().get::<AudioSource>(h.clip).is_none());
        assert!(!h.has_reported_finish());
    }

    #[test]
    fn a_removal_made_after_the_scene_read_the_end_is_not_answered() {
        let mut h = harness(source(true, false), MediaState::MsPlaying, true);
        h.play_to_the_end();

        h.scene_writes(None);
        h.update();
        assert!(h.pending_write().is_none());
        assert!(h.app.world().get::<AudioSource>(h.clip).is_none());
        assert!(!h.has_reported_finish());
    }
}
