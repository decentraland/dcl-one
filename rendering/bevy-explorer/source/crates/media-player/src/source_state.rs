//! One media source's playback and reopen state as a pure machine: [`update`] takes a
//! [`MediaSourceMsg`] (a fact that already happened) and returns the [`MediaSourceCmd`] to carry
//! out; [`view`] derives the source's reported state. Neither reads a clock or touches the element.

use std::time::Duration;

use dcl_component::proto_components::sdk::components::VideoState;

use crate::{
    MediaId, MediaRetryStatus,
    retry::{MediaRetry, RetryStep},
};

/// A fact about the source.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum MediaSourceMsg {
    ScenePlayRequested,
    ScenePauseRequested,
    SceneSeekRequested {
        position_seconds: f64,
    },
    SceneLoopingChanged {
        looping: bool,
    },
    SceneVolumeChanged {
        volume: f32,
    },
    /// `None` once the player is not spatial any more.
    ScenePanningChanged {
        panning: Option<f32>,
    },
    ElementObserved {
        observation: ElementObservation,
        snapshot: ElementSnapshot,
    },
    /// The timer of the reopen scheduled after failure `failure_count` fired.
    ReopenTimerFired {
        failure_count: u32,
    },
}

/// What the media element reported.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ElementObservation {
    /// `canplay`
    BecamePlayable,
    /// `playing`
    StartedPlaying,
    /// `waiting`
    Stalled,
    /// `seeking`
    StartedSeeking,
    /// `pause`, not at the end
    Paused,
    /// `timeupdate`
    PositionAdvanced,
    /// `ended`
    ReachedEnd,
    /// `error`
    Failed(MediaFailureKind),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaFailureKind {
    Aborted,
    Network,
    Decode,
    SourceNotSupported,
    Unspecified,
    LiveStreamEnded,
}

impl MediaFailureKind {
    /// The kind from a `MediaError.code`.
    pub fn from_media_error_code(code: Option<u16>) -> Self {
        match code {
            Some(1) => Self::Aborted,
            Some(2) => Self::Network,
            Some(3) => Self::Decode,
            Some(4) => Self::SourceNotSupported,
            _ => Self::Unspecified,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Aborted => "aborted",
            Self::Network => "network error",
            Self::Decode => "decode error",
            Self::SourceNotSupported => "source not supported",
            Self::Unspecified => "media error",
            Self::LiveStreamEnded => "live stream ended",
        }
    }
}

/// The element, and the page's reopen schedule, when it reported.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ElementSnapshot {
    pub position_seconds: f64,
    /// Infinite for a live stream; NaN before metadata.
    pub duration_seconds: f64,
    /// The wait before a first reopen; later ones double from it.
    pub first_reopen_delay: Duration,
}

/// An intent for the page to carry out on the element `media_id`.
#[derive(Debug, Clone, PartialEq)]
pub enum MediaSourceCmd {
    None,
    /// Carried out in order.
    Multi(Vec<MediaSourceCmd>),
    AttachSource {
        media_id: MediaId,
        with_cors: bool,
    },
    DetachSource {
        media_id: MediaId,
    },
    StartPlayback {
        media_id: MediaId,
    },
    PausePlayback {
        media_id: MediaId,
    },
    SeekTo {
        media_id: MediaId,
        position_seconds: f64,
    },
    SetLooping {
        media_id: MediaId,
        looping: bool,
    },
    SetVolume {
        media_id: MediaId,
        volume: f32,
    },
    /// Only for a source loaded with CORS: the page's audio context plays any other as silence,
    /// and an element it took over never plays on its own again. `None` plays its sound as it is.
    SetPanning {
        media_id: MediaId,
        panning: Option<f32>,
    },
    ClearScreen {
        media_id: MediaId,
    },
    /// A [`MediaSourceMsg::ReopenTimerFired`] with `failure_count`, due after `delay`.
    ScheduleReopen {
        media_id: MediaId,
        delay: Duration,
        failure_count: u32,
    },
}

impl MediaSourceCmd {
    fn batch(commands: Vec<MediaSourceCmd>) -> Self {
        let mut commands: Vec<_> = commands
            .into_iter()
            .filter(|command| *command != MediaSourceCmd::None)
            .collect();
        match commands.len() {
            0 => Self::None,
            1 => commands.remove(0),
            _ => Self::Multi(commands),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScenePlaybackIntent {
    Play,
    Pause,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaReopenPolicy {
    Reopen,
    /// No url to reopen: a placeholder or an adopted element.
    Never,
}

/// Whether the source's sound can be panned, which takes a CORS load.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SoundRoute {
    /// Loaded without CORS, so that a server that sends no CORS headers is heard too.
    Direct,
    /// Loaded with CORS for its panning, which its server may refuse: not known yet.
    Requested,
    /// Loaded with CORS.
    Pannable,
    /// The CORS load failed: loaded without it and not panned, until a reopen tries CORS again.
    Refused,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaStreamKind {
    OnDemand,
    /// Once the element reported an infinite duration; never reverts.
    Live,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReopenTimer {
    Pending,
    Elapsed,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum MediaSourcePhase {
    /// The source is attached and cannot play yet; the element's states are not reported.
    Opening {
        resume_position_seconds: Option<f64>,
    },
    Open {
        element_state: VideoState,
        last_position_seconds: f64,
    },
    /// Detached; reopened once the timer elapsed and the scene wants play.
    Failed {
        reopen_delay: Duration,
        reopen_timer: ReopenTimer,
        resume_position_seconds: Option<f64>,
    },
    GaveUp,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MediaSourceState {
    media_id: MediaId,
    phase: MediaSourcePhase,
    scene_playback_intent: ScenePlaybackIntent,
    reopen_policy: MediaReopenPolicy,
    stream_kind: MediaStreamKind,
    sound_route: SoundRoute,
    /// The scene's last panning; `None` while the player is not spatial.
    panning: Option<f32>,
    retry: MediaRetry,
    failure_count: u32,
    last_failure: Option<MediaFailureKind>,
    duration_seconds: f64,
}

/// The source's reported state.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MediaSourceView {
    pub video_state: VideoState,
    pub duration_seconds: f64,
    pub retry_status: MediaRetryStatus,
}

impl MediaSourceState {
    pub fn media_id(&self) -> MediaId {
        self.media_id
    }

    /// The scene wants play and the element can take a `play()`.
    pub fn wants_element_playback(&self) -> bool {
        self.scene_playback_intent == ScenePlaybackIntent::Play
            && matches!(
                self.phase,
                MediaSourcePhase::Opening { .. } | MediaSourcePhase::Open { .. }
            )
    }
}

/// A source with a url attaches it and waits until it can play; one without (a placeholder, an
/// adopted element) is open as it is and never reopens.
pub fn init(
    media_id: MediaId,
    reopen_policy: MediaReopenPolicy,
    sound_route: SoundRoute,
) -> (MediaSourceState, MediaSourceCmd) {
    let (phase, cmd) = match reopen_policy {
        MediaReopenPolicy::Reopen => (
            MediaSourcePhase::Opening {
                resume_position_seconds: None,
            },
            attach_source(media_id, sound_route),
        ),
        MediaReopenPolicy::Never => (
            MediaSourcePhase::Open {
                element_state: VideoState::VsLoading,
                last_position_seconds: 0.0,
            },
            MediaSourceCmd::None,
        ),
    };
    let state = MediaSourceState {
        media_id,
        phase,
        scene_playback_intent: ScenePlaybackIntent::Pause,
        reopen_policy,
        stream_kind: MediaStreamKind::OnDemand,
        sound_route,
        panning: None,
        retry: MediaRetry::default(),
        failure_count: 0,
        last_failure: None,
        duration_seconds: f64::NAN,
    };
    (state, cmd)
}

pub fn update(state: &mut MediaSourceState, msg: MediaSourceMsg) -> MediaSourceCmd {
    let media_id = state.media_id;
    match msg {
        MediaSourceMsg::ScenePlayRequested => {
            state.scene_playback_intent = ScenePlaybackIntent::Play;
            match state.phase {
                MediaSourcePhase::Open { .. } if awaits_cors(state) => {
                    state.sound_route = SoundRoute::Requested;
                    load_again(state)
                }
                // a `play()` before `canplay` is how some browsers start buffering
                MediaSourcePhase::Opening { .. } | MediaSourcePhase::Open { .. } => {
                    MediaSourceCmd::StartPlayback { media_id }
                }
                MediaSourcePhase::Failed {
                    reopen_timer: ReopenTimer::Elapsed,
                    resume_position_seconds,
                    ..
                } => reopen(state, resume_position_seconds),
                _ => MediaSourceCmd::None,
            }
        }
        MediaSourceMsg::ScenePauseRequested => {
            state.scene_playback_intent = ScenePlaybackIntent::Pause;
            match state.phase {
                MediaSourcePhase::Opening { .. } | MediaSourcePhase::Open { .. } => {
                    MediaSourceCmd::PausePlayback { media_id }
                }
                _ => MediaSourceCmd::None,
            }
        }
        MediaSourceMsg::SceneSeekRequested { position_seconds } => {
            let on_demand = state.stream_kind == MediaStreamKind::OnDemand;
            match &mut state.phase {
                MediaSourcePhase::Open { .. } => MediaSourceCmd::SeekTo {
                    media_id,
                    position_seconds,
                },
                MediaSourcePhase::Opening {
                    resume_position_seconds,
                }
                | MediaSourcePhase::Failed {
                    resume_position_seconds,
                    ..
                } if on_demand => {
                    *resume_position_seconds = Some(position_seconds);
                    MediaSourceCmd::None
                }
                _ => MediaSourceCmd::None,
            }
        }
        MediaSourceMsg::SceneLoopingChanged { looping } => {
            MediaSourceCmd::SetLooping { media_id, looping }
        }
        // the page throws on a level that is not finite
        MediaSourceMsg::SceneVolumeChanged { volume } if volume.is_finite() => {
            MediaSourceCmd::SetVolume { media_id, volume }
        }
        MediaSourceMsg::SceneVolumeChanged { .. } => MediaSourceCmd::None,
        MediaSourceMsg::ScenePanningChanged {
            panning: Some(panning),
        } if !panning.is_finite() => MediaSourceCmd::None,
        MediaSourceMsg::ScenePanningChanged { panning } => {
            state.panning = panning;
            match (state.sound_route, state.phase) {
                // nothing is loaded into it from a url, so nothing can be loaded again
                _ if state.reopen_policy == MediaReopenPolicy::Never => MediaSourceCmd::None,
                // a stream that plays nothing keeps the state it reports: its next play loads it
                (SoundRoute::Direct, MediaSourcePhase::Open { .. })
                    if state.scene_playback_intent == ScenePlaybackIntent::Pause =>
                {
                    MediaSourceCmd::None
                }
                (SoundRoute::Direct, _) if panning.is_some() => {
                    state.sound_route = SoundRoute::Requested;
                    load_again(state)
                }
                // the element keeps its last panning while it loads again, so turning it off
                // does not wait for the source to open
                (SoundRoute::Pannable, phase)
                    if panning.is_none() || matches!(phase, MediaSourcePhase::Open { .. }) =>
                {
                    MediaSourceCmd::SetPanning { media_id, panning }
                }
                // applied once the source can play, unless the server refuses
                _ => MediaSourceCmd::None,
            }
        }
        MediaSourceMsg::ElementObserved {
            observation,
            snapshot,
        } => element_observed(state, observation, snapshot),
        MediaSourceMsg::ReopenTimerFired { failure_count } => match state.phase {
            MediaSourcePhase::Failed {
                resume_position_seconds,
                ..
            } if failure_count == state.failure_count => {
                if state.scene_playback_intent == ScenePlaybackIntent::Play {
                    reopen(state, resume_position_seconds)
                } else {
                    if let MediaSourcePhase::Failed { reopen_timer, .. } = &mut state.phase {
                        *reopen_timer = ReopenTimer::Elapsed;
                    }
                    MediaSourceCmd::None
                }
            }
            _ => MediaSourceCmd::None,
        },
    }
}

fn element_observed(
    state: &mut MediaSourceState,
    observation: ElementObservation,
    snapshot: ElementSnapshot,
) -> MediaSourceCmd {
    let media_id = state.media_id;
    if matches!(
        state.phase,
        MediaSourcePhase::Failed { .. } | MediaSourcePhase::GaveUp
    ) {
        return MediaSourceCmd::None;
    }
    // NaN: no metadata yet
    if !snapshot.duration_seconds.is_nan() {
        state.duration_seconds = snapshot.duration_seconds;
    }
    if snapshot.duration_seconds == f64::INFINITY {
        state.stream_kind = MediaStreamKind::Live;
    }
    let live = state.stream_kind == MediaStreamKind::Live;
    let reopens = state.reopen_policy == MediaReopenPolicy::Reopen;
    match (observation, state.phase) {
        // most likely a server without CORS headers; if it is anything else, the load without
        // CORS fails too and is counted
        (ElementObservation::Failed(_), MediaSourcePhase::Opening { .. })
            if state.sound_route == SoundRoute::Requested =>
        {
            state.sound_route = SoundRoute::Refused;
            load_again(state)
        }
        (ElementObservation::Failed(kind), _) if reopens => fail(state, kind, snapshot),
        // a source without a url reports its failure as the element's state
        (ElementObservation::Failed(kind), _) => {
            state.failure_count += 1;
            state.last_failure = Some(kind);
            set_element_state(state, VideoState::VsError);
            MediaSourceCmd::None
        }
        // an end at an infinite duration is a live drop; a finite one ends normally
        (ElementObservation::ReachedEnd, _)
            if snapshot.duration_seconds == f64::INFINITY && reopens =>
        {
            fail(state, MediaFailureKind::LiveStreamEnded, snapshot)
        }
        (
            ElementObservation::BecamePlayable,
            MediaSourcePhase::Opening {
                resume_position_seconds,
            },
        ) => {
            // a live source starts at its live edge
            let resume_position_seconds = resume_position_seconds.filter(|_| !live);
            state.phase = MediaSourcePhase::Open {
                element_state: VideoState::VsReady,
                last_position_seconds: resume_position_seconds.unwrap_or(snapshot.position_seconds),
            };
            let seek = match resume_position_seconds {
                Some(position_seconds) => MediaSourceCmd::SeekTo {
                    media_id,
                    position_seconds,
                },
                None => MediaSourceCmd::None,
            };
            if state.sound_route == SoundRoute::Requested {
                state.sound_route = SoundRoute::Pannable;
            }
            let pan = match (state.sound_route, state.panning) {
                (SoundRoute::Pannable, panning @ Some(_)) => {
                    MediaSourceCmd::SetPanning { media_id, panning }
                }
                _ => MediaSourceCmd::None,
            };
            let play = match state.scene_playback_intent {
                ScenePlaybackIntent::Play => MediaSourceCmd::StartPlayback { media_id },
                ScenePlaybackIntent::Pause => MediaSourceCmd::None,
            };
            MediaSourceCmd::batch(vec![seek, pan, play])
        }
        (_, MediaSourcePhase::Opening { .. }) => MediaSourceCmd::None,
        (
            ElementObservation::PositionAdvanced,
            MediaSourcePhase::Open {
                last_position_seconds,
                ..
            },
        ) => {
            let step = snapshot.position_seconds - last_position_seconds;
            if let MediaSourcePhase::Open {
                last_position_seconds,
                ..
            } = &mut state.phase
            {
                *last_position_seconds = snapshot.position_seconds;
            }
            // a backward step (a seek or a loop) or a jump of 1 s or more is no playback
            if (0.0..1.0).contains(&step) {
                state.retry.played(Duration::from_secs_f64(step));
            }
            MediaSourceCmd::None
        }
        (ElementObservation::ReachedEnd, MediaSourcePhase::Open { .. }) => {
            set_element_state(state, VideoState::VsNone);
            // an end clears the intent to play
            state.scene_playback_intent = ScenePlaybackIntent::Pause;
            MediaSourceCmd::ClearScreen { media_id }
        }
        (observation, _) => {
            let element_state = match observation {
                ElementObservation::BecamePlayable => VideoState::VsReady,
                ElementObservation::StartedPlaying => VideoState::VsPlaying,
                ElementObservation::Stalled => VideoState::VsBuffering,
                ElementObservation::StartedSeeking => VideoState::VsSeeking,
                ElementObservation::Paused => VideoState::VsPaused,
                // the arms above handle these
                ElementObservation::PositionAdvanced
                | ElementObservation::ReachedEnd
                | ElementObservation::Failed(_) => return MediaSourceCmd::None,
            };
            set_element_state(state, element_state);
            MediaSourceCmd::None
        }
    }
}

fn set_element_state(state: &mut MediaSourceState, new_state: VideoState) {
    if let MediaSourcePhase::Open { element_state, .. } = &mut state.phase {
        *element_state = new_state;
    }
}

/// Whether the source is panned since a time it played nothing, which left the load with CORS for
/// later.
fn awaits_cors(state: &MediaSourceState) -> bool {
    state.sound_route == SoundRoute::Direct
        && state.panning.is_some()
        && state.reopen_policy == MediaReopenPolicy::Reopen
}

/// Opens the source as its route needs.
fn attach_source(media_id: MediaId, sound_route: SoundRoute) -> MediaSourceCmd {
    MediaSourceCmd::AttachSource {
        media_id,
        with_cors: match sound_route {
            SoundRoute::Requested | SoundRoute::Pannable => true,
            SoundRoute::Direct | SoundRoute::Refused => false,
        },
    }
}

/// Loads the source again as its route needs, from where it was unless it is live. A failed one
/// takes the change at its next reopen.
fn load_again(state: &mut MediaSourceState) -> MediaSourceCmd {
    let media_id = state.media_id;
    let resume_position_seconds = match state.phase {
        MediaSourcePhase::Opening {
            resume_position_seconds,
        } => resume_position_seconds,
        MediaSourcePhase::Open {
            element_state,
            last_position_seconds,
        } => (state.stream_kind == MediaStreamKind::OnDemand
            // one that has ended plays from its start
            && element_state != VideoState::VsNone
            && last_position_seconds > 0.0)
            .then_some(last_position_seconds),
        MediaSourcePhase::Failed { .. } | MediaSourcePhase::GaveUp => {
            return MediaSourceCmd::None;
        }
    };
    state.phase = MediaSourcePhase::Opening {
        resume_position_seconds,
    };
    let play = match state.scene_playback_intent {
        ScenePlaybackIntent::Play => MediaSourceCmd::StartPlayback { media_id },
        ScenePlaybackIntent::Pause => MediaSourceCmd::None,
    };
    MediaSourceCmd::batch(vec![attach_source(media_id, state.sound_route), play])
}

/// Counts the failure, then detaches the source until its reopen, or gives up.
fn fail(
    state: &mut MediaSourceState,
    kind: MediaFailureKind,
    snapshot: ElementSnapshot,
) -> MediaSourceCmd {
    let media_id = state.media_id;
    state.failure_count += 1;
    state.last_failure = Some(kind);
    let pending_resume = match state.phase {
        MediaSourcePhase::Opening {
            resume_position_seconds,
        } => resume_position_seconds,
        _ => None,
    };
    let resume_position_seconds = match state.stream_kind {
        MediaStreamKind::Live => None,
        MediaStreamKind::OnDemand => pending_resume
            .or((snapshot.position_seconds > 0.0).then_some(snapshot.position_seconds)),
    };
    match state.retry.fail(snapshot.first_reopen_delay) {
        RetryStep::Reopen { delay } => {
            state.phase = MediaSourcePhase::Failed {
                reopen_delay: delay,
                reopen_timer: ReopenTimer::Pending,
                resume_position_seconds,
            };
            MediaSourceCmd::Multi(vec![
                MediaSourceCmd::DetachSource { media_id },
                MediaSourceCmd::ScheduleReopen {
                    media_id,
                    delay,
                    failure_count: state.failure_count,
                },
            ])
        }
        RetryStep::GiveUp => {
            state.phase = MediaSourcePhase::GaveUp;
            MediaSourceCmd::Multi(vec![
                // stops the buffered media before the screen is cleared
                MediaSourceCmd::PausePlayback { media_id },
                MediaSourceCmd::DetachSource { media_id },
                MediaSourceCmd::ClearScreen { media_id },
            ])
        }
    }
}

/// Attaches the source again and plays it: a failed source reopens only while the scene plays it.
fn reopen(state: &mut MediaSourceState, resume_position_seconds: Option<f64>) -> MediaSourceCmd {
    let media_id = state.media_id;
    // a refused load with CORS may have failed for a passing reason, so it is tried again while the
    // sound is panned. A source loaded with CORS keeps it: the page's audio context may own its
    // element, and plays a load without CORS as silence
    if state.sound_route != SoundRoute::Pannable {
        state.sound_route = match state.panning {
            Some(_) => SoundRoute::Requested,
            None => SoundRoute::Direct,
        };
    }
    state.phase = MediaSourcePhase::Opening {
        resume_position_seconds,
    };
    MediaSourceCmd::Multi(vec![
        attach_source(media_id, state.sound_route),
        MediaSourceCmd::StartPlayback { media_id },
    ])
}

pub fn view(state: &MediaSourceState) -> MediaSourceView {
    let wants_play = state.scene_playback_intent == ScenePlaybackIntent::Play;
    let (video_state, next_delay) = match state.phase {
        MediaSourcePhase::Opening { .. } => (VideoState::VsLoading, None),
        MediaSourcePhase::Open { element_state, .. } => (element_state, None),
        MediaSourcePhase::Failed { reopen_delay, .. } if wants_play => {
            (VideoState::VsLoading, Some(reopen_delay))
        }
        MediaSourcePhase::Failed { .. } | MediaSourcePhase::GaveUp => (VideoState::VsError, None),
    };
    MediaSourceView {
        video_state,
        duration_seconds: state.duration_seconds,
        retry_status: MediaRetryStatus {
            attempt: state.retry.attempts(),
            failures: state.failure_count,
            next_delay,
            gave_up: state.phase == MediaSourcePhase::GaveUp,
            last_error: state.last_failure.map(MediaFailureKind::label),
            // while it opens, the source itself may be what fails
            panning_refused: state.sound_route == SoundRoute::Refused
                && state.panning.is_some()
                && matches!(state.phase, MediaSourcePhase::Open { .. }),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::retry::{HEALTHY_PLAYBACK, MAX_REOPENS};

    const ID: MediaId = 7;
    const FIRST: Duration = Duration::from_secs(2);

    fn snapshot(position_seconds: f64) -> ElementSnapshot {
        ElementSnapshot {
            position_seconds,
            duration_seconds: 60.0,
            first_reopen_delay: FIRST,
        }
    }

    fn live_snapshot() -> ElementSnapshot {
        ElementSnapshot {
            position_seconds: 3.0,
            duration_seconds: f64::INFINITY,
            first_reopen_delay: FIRST,
        }
    }

    fn observed(observation: ElementObservation, snapshot: ElementSnapshot) -> MediaSourceMsg {
        MediaSourceMsg::ElementObserved {
            observation,
            snapshot,
        }
    }

    fn failed(position_seconds: f64) -> MediaSourceMsg {
        observed(
            ElementObservation::Failed(MediaFailureKind::Network),
            snapshot(position_seconds),
        )
    }

    fn schedule(delay_seconds: u64, failure_count: u32) -> MediaSourceCmd {
        MediaSourceCmd::Multi(vec![
            MediaSourceCmd::DetachSource { media_id: ID },
            MediaSourceCmd::ScheduleReopen {
                media_id: ID,
                delay: Duration::from_secs(delay_seconds),
                failure_count,
            },
        ])
    }

    fn attach(with_cors: bool) -> MediaSourceCmd {
        MediaSourceCmd::AttachSource {
            media_id: ID,
            with_cors,
        }
    }

    fn reopened(with_cors: bool) -> MediaSourceCmd {
        MediaSourceCmd::Multi(vec![
            attach(with_cors),
            MediaSourceCmd::StartPlayback { media_id: ID },
        ])
    }

    fn video_state(state: &MediaSourceState) -> VideoState {
        view(state).video_state
    }

    /// A url source the scene plays, open.
    fn playing() -> MediaSourceState {
        let (mut state, _) = init(ID, MediaReopenPolicy::Reopen, SoundRoute::Direct);
        update(&mut state, MediaSourceMsg::ScenePlayRequested);
        update(
            &mut state,
            observed(ElementObservation::BecamePlayable, snapshot(0.0)),
        );
        update(
            &mut state,
            observed(ElementObservation::StartedPlaying, snapshot(0.0)),
        );
        state
    }

    fn play_for(state: &mut MediaSourceState, from_seconds: f64, duration: Duration) {
        let mut position = from_seconds;
        let end = from_seconds + duration.as_secs_f64();
        while position < end - 1e-9 {
            position = (position + 0.25).min(end);
            update(
                state,
                observed(ElementObservation::PositionAdvanced, snapshot(position)),
            );
        }
    }

    #[test]
    fn init_attaches_a_url_source_and_reports_loading() {
        let (state, cmd) = init(ID, MediaReopenPolicy::Reopen, SoundRoute::Direct);
        assert_eq!(state.media_id(), ID);
        assert_eq!(cmd, attach(false));
        assert_eq!(video_state(&state), VideoState::VsLoading);
    }

    #[test]
    fn play_while_opening_starts_playback_and_element_states_wait_for_playable() {
        let (mut state, _) = init(ID, MediaReopenPolicy::Reopen, SoundRoute::Direct);
        assert_eq!(
            update(&mut state, MediaSourceMsg::ScenePlayRequested),
            MediaSourceCmd::StartPlayback { media_id: ID }
        );
        update(
            &mut state,
            observed(ElementObservation::Stalled, snapshot(0.0)),
        );
        assert_eq!(video_state(&state), VideoState::VsLoading);
        let cmd = update(
            &mut state,
            observed(ElementObservation::BecamePlayable, snapshot(0.0)),
        );
        assert_eq!(cmd, MediaSourceCmd::StartPlayback { media_id: ID });
        assert_eq!(video_state(&state), VideoState::VsReady);
        update(
            &mut state,
            observed(ElementObservation::StartedPlaying, snapshot(0.0)),
        );
        assert_eq!(video_state(&state), VideoState::VsPlaying);
    }

    #[test]
    fn healthy_playback_restarts_the_count_and_jumps_do_not_count() {
        let mut state = playing();
        update(&mut state, failed(0.0));
        update(
            &mut state,
            MediaSourceMsg::ReopenTimerFired { failure_count: 1 },
        );
        update(
            &mut state,
            observed(ElementObservation::BecamePlayable, snapshot(0.0)),
        );
        assert_eq!(view(&state).retry_status.attempt, 1);
        // a seek forward is no playback
        update(
            &mut state,
            observed(ElementObservation::PositionAdvanced, snapshot(30.0)),
        );
        assert_eq!(view(&state).retry_status.attempt, 1);
        play_for(
            &mut state,
            30.0,
            HEALTHY_PLAYBACK - Duration::from_millis(250),
        );
        assert_eq!(view(&state).retry_status.attempt, 1);
        play_for(&mut state, 34.75, Duration::from_millis(250));
        assert_eq!(view(&state).retry_status.attempt, 0);
        assert_eq!(view(&state).retry_status.failures, 1);
    }

    #[test]
    fn a_failure_while_playing_detaches_and_reopens_when_the_timer_fires() {
        let mut state = playing();
        assert_eq!(update(&mut state, failed(0.0)), schedule(2, 1));
        let shown = view(&state);
        assert_eq!(shown.video_state, VideoState::VsLoading);
        assert_eq!(shown.retry_status.next_delay, Some(Duration::from_secs(2)));
        assert_eq!(shown.retry_status.last_error, Some("network error"));
        assert_eq!(
            update(
                &mut state,
                MediaSourceMsg::ReopenTimerFired { failure_count: 1 }
            ),
            reopened(false)
        );
        assert_eq!(video_state(&state), VideoState::VsLoading);
        assert_eq!(view(&state).retry_status.next_delay, None);
    }

    #[test]
    fn a_stale_timer_is_ignored() {
        let mut state = playing();
        update(&mut state, failed(0.0));
        update(
            &mut state,
            MediaSourceMsg::ReopenTimerFired { failure_count: 1 },
        );
        update(&mut state, failed(0.0));
        assert_eq!(
            update(
                &mut state,
                MediaSourceMsg::ReopenTimerFired { failure_count: 1 }
            ),
            MediaSourceCmd::None
        );
        assert_eq!(
            update(
                &mut state,
                MediaSourceMsg::ReopenTimerFired { failure_count: 2 }
            ),
            reopened(false)
        );
    }

    #[test]
    fn a_failure_while_paused_reports_error_and_waits_for_play() {
        let mut state = playing();
        update(&mut state, MediaSourceMsg::ScenePauseRequested);
        update(&mut state, failed(0.0));
        assert_eq!(video_state(&state), VideoState::VsError);
        assert_eq!(view(&state).retry_status.next_delay, None);
        // the timer elapses while paused: nothing reopens
        assert_eq!(
            update(
                &mut state,
                MediaSourceMsg::ReopenTimerFired { failure_count: 1 }
            ),
            MediaSourceCmd::None
        );
        assert_eq!(
            update(&mut state, MediaSourceMsg::ScenePlayRequested),
            reopened(false)
        );
        assert_eq!(video_state(&state), VideoState::VsLoading);
    }

    #[test]
    fn play_before_the_delay_passed_reopens_when_the_timer_fires() {
        let mut state = playing();
        update(&mut state, failed(0.0));
        update(&mut state, MediaSourceMsg::ScenePauseRequested);
        assert_eq!(video_state(&state), VideoState::VsError);
        assert_eq!(
            update(&mut state, MediaSourceMsg::ScenePlayRequested),
            MediaSourceCmd::None
        );
        assert_eq!(video_state(&state), VideoState::VsLoading);
        assert_eq!(
            update(
                &mut state,
                MediaSourceMsg::ReopenTimerFired { failure_count: 1 }
            ),
            reopened(false)
        );
    }

    #[test]
    fn a_pause_while_reopening_keeps_loading() {
        let mut state = playing();
        update(&mut state, failed(0.0));
        update(
            &mut state,
            MediaSourceMsg::ReopenTimerFired { failure_count: 1 },
        );
        assert_eq!(
            update(&mut state, MediaSourceMsg::ScenePauseRequested),
            MediaSourceCmd::PausePlayback { media_id: ID }
        );
        assert_eq!(video_state(&state), VideoState::VsLoading);
        assert_eq!(
            update(
                &mut state,
                observed(ElementObservation::BecamePlayable, snapshot(0.0))
            ),
            MediaSourceCmd::None
        );
        assert_eq!(video_state(&state), VideoState::VsReady);
        assert_eq!(view(&state).retry_status.attempt, 1);
    }

    #[test]
    fn delays_double_then_the_sixth_failure_gives_up() {
        let mut state = playing();
        for (index, delay) in [2, 4, 8, 16, 32].into_iter().enumerate() {
            let failure_count = index as u32 + 1;
            assert_eq!(
                update(&mut state, failed(0.0)),
                schedule(delay, failure_count)
            );
            update(
                &mut state,
                MediaSourceMsg::ReopenTimerFired { failure_count },
            );
        }
        assert_eq!(
            update(&mut state, failed(0.0)),
            MediaSourceCmd::Multi(vec![
                MediaSourceCmd::PausePlayback { media_id: ID },
                MediaSourceCmd::DetachSource { media_id: ID },
                MediaSourceCmd::ClearScreen { media_id: ID },
            ])
        );
        let shown = view(&state);
        assert_eq!(shown.video_state, VideoState::VsError);
        assert!(shown.retry_status.gave_up);
        assert_eq!(shown.retry_status.attempt, MAX_REOPENS);
        assert_eq!(shown.retry_status.failures, MAX_REOPENS + 1);
    }

    #[test]
    fn giving_up_is_final() {
        let mut state = playing();
        for failure_count in 1..=MAX_REOPENS + 1 {
            update(&mut state, failed(0.0));
            update(
                &mut state,
                MediaSourceMsg::ReopenTimerFired { failure_count },
            );
        }
        let before = state;
        for msg in [
            MediaSourceMsg::ScenePlayRequested,
            MediaSourceMsg::ScenePauseRequested,
            MediaSourceMsg::SceneSeekRequested {
                position_seconds: 4.0,
            },
            observed(ElementObservation::BecamePlayable, snapshot(0.0)),
            failed(0.0),
            MediaSourceMsg::ReopenTimerFired {
                failure_count: MAX_REOPENS + 1,
            },
        ] {
            assert_eq!(update(&mut state, msg), MediaSourceCmd::None);
        }
        assert_eq!(view(&state).video_state, VideoState::VsError);
        assert_eq!(view(&state), view(&before));
    }

    #[test]
    fn a_live_end_is_a_failure_and_an_on_demand_end_reports_none_and_clears_the_screen() {
        let mut live = playing();
        update(
            &mut live,
            observed(ElementObservation::PositionAdvanced, live_snapshot()),
        );
        let cmd = update(
            &mut live,
            observed(ElementObservation::ReachedEnd, live_snapshot()),
        );
        assert_eq!(cmd, schedule(2, 1));
        assert_eq!(
            view(&live).retry_status.last_error,
            Some("live stream ended")
        );

        let mut on_demand = playing();
        assert_eq!(
            update(
                &mut on_demand,
                observed(ElementObservation::ReachedEnd, snapshot(60.0))
            ),
            MediaSourceCmd::ClearScreen { media_id: ID }
        );
        assert_eq!(video_state(&on_demand), VideoState::VsNone);
        assert!(!on_demand.wants_element_playback());
        assert_eq!(
            update(&mut on_demand, MediaSourceMsg::ScenePlayRequested),
            MediaSourceCmd::StartPlayback { media_id: ID }
        );
    }

    #[test]
    fn an_on_demand_reopen_resumes_where_it_failed_or_was_seeked() {
        let mut state = playing();
        update(&mut state, failed(12.0));
        update(
            &mut state,
            MediaSourceMsg::ReopenTimerFired { failure_count: 1 },
        );
        assert_eq!(
            update(
                &mut state,
                observed(ElementObservation::BecamePlayable, snapshot(0.0))
            ),
            MediaSourceCmd::Multi(vec![
                MediaSourceCmd::SeekTo {
                    media_id: ID,
                    position_seconds: 12.0
                },
                MediaSourceCmd::StartPlayback { media_id: ID },
            ])
        );

        let mut seeked = playing();
        update(&mut seeked, failed(12.0));
        update(
            &mut seeked,
            MediaSourceMsg::SceneSeekRequested {
                position_seconds: 40.0,
            },
        );
        update(
            &mut seeked,
            MediaSourceMsg::ReopenTimerFired { failure_count: 1 },
        );
        let cmd = update(
            &mut seeked,
            observed(ElementObservation::BecamePlayable, snapshot(0.0)),
        );
        assert!(matches!(
            cmd,
            MediaSourceCmd::Multi(ref cmds) if cmds[0] == MediaSourceCmd::SeekTo { media_id: ID, position_seconds: 40.0 }
        ));
    }

    #[test]
    fn a_live_reopen_resumes_at_the_live_edge() {
        let mut state = playing();
        update(
            &mut state,
            observed(ElementObservation::PositionAdvanced, live_snapshot()),
        );
        update(
            &mut state,
            observed(
                ElementObservation::Failed(MediaFailureKind::Network),
                live_snapshot(),
            ),
        );
        update(
            &mut state,
            MediaSourceMsg::SceneSeekRequested {
                position_seconds: 9.0,
            },
        );
        update(
            &mut state,
            MediaSourceMsg::ReopenTimerFired { failure_count: 1 },
        );
        assert_eq!(
            update(
                &mut state,
                observed(ElementObservation::BecamePlayable, live_snapshot())
            ),
            MediaSourceCmd::StartPlayback { media_id: ID }
        );
    }

    #[test]
    fn a_source_without_a_url_reports_a_failure_as_its_state() {
        let (mut state, cmd) = init(ID, MediaReopenPolicy::Never, SoundRoute::Direct);
        assert_eq!(cmd, MediaSourceCmd::None);
        update(
            &mut state,
            observed(ElementObservation::StartedPlaying, snapshot(0.0)),
        );
        assert_eq!(video_state(&state), VideoState::VsPlaying);
        assert_eq!(update(&mut state, failed(0.0)), MediaSourceCmd::None);
        let shown = view(&state);
        assert_eq!(shown.video_state, VideoState::VsError);
        assert!(!shown.retry_status.gave_up);
        assert_eq!(shown.retry_status.failures, 1);
        update(
            &mut state,
            observed(ElementObservation::StartedPlaying, snapshot(0.0)),
        );
        assert_eq!(video_state(&state), VideoState::VsPlaying);
    }

    #[test]
    fn a_live_source_without_a_url_ends_and_clears_the_screen() {
        let (mut state, _) = init(ID, MediaReopenPolicy::Never, SoundRoute::Direct);
        update(
            &mut state,
            observed(ElementObservation::StartedPlaying, live_snapshot()),
        );
        assert_eq!(
            update(
                &mut state,
                observed(ElementObservation::ReachedEnd, live_snapshot())
            ),
            MediaSourceCmd::ClearScreen { media_id: ID }
        );
        let shown = view(&state);
        assert_eq!(shown.video_state, VideoState::VsNone);
        assert_eq!(shown.retry_status.failures, 0);
        assert_eq!(shown.duration_seconds, f64::INFINITY);
    }

    #[test]
    fn a_live_first_open_ignores_a_seek_and_starts_at_the_live_edge() {
        let (mut state, _) = init(ID, MediaReopenPolicy::Reopen, SoundRoute::Direct);
        update(&mut state, MediaSourceMsg::ScenePlayRequested);
        update(
            &mut state,
            MediaSourceMsg::SceneSeekRequested {
                position_seconds: 0.0,
            },
        );
        assert_eq!(
            update(
                &mut state,
                observed(ElementObservation::BecamePlayable, live_snapshot())
            ),
            MediaSourceCmd::StartPlayback { media_id: ID }
        );
    }

    #[test]
    fn a_once_live_source_that_ends_with_a_finite_duration_ends_normally() {
        let mut state = playing();
        update(
            &mut state,
            observed(ElementObservation::PositionAdvanced, live_snapshot()),
        );
        assert_eq!(
            update(
                &mut state,
                observed(ElementObservation::ReachedEnd, snapshot(60.0))
            ),
            MediaSourceCmd::ClearScreen { media_id: ID }
        );
        assert_eq!(video_state(&state), VideoState::VsNone);
        assert_eq!(view(&state).retry_status.failures, 0);
    }

    #[test]
    fn an_on_demand_seek_while_opening_applies_once_playable() {
        let (mut state, _) = init(ID, MediaReopenPolicy::Reopen, SoundRoute::Direct);
        update(
            &mut state,
            MediaSourceMsg::SceneSeekRequested {
                position_seconds: 7.0,
            },
        );
        assert_eq!(
            update(
                &mut state,
                observed(ElementObservation::BecamePlayable, snapshot(0.0))
            ),
            MediaSourceCmd::SeekTo {
                media_id: ID,
                position_seconds: 7.0
            }
        );
    }

    #[test]
    fn a_failure_while_opening_keeps_the_pending_resume_position() {
        let mut state = playing();
        update(&mut state, failed(12.0));
        update(
            &mut state,
            MediaSourceMsg::ReopenTimerFired { failure_count: 1 },
        );
        // the reopen fails before it can play, at position 0
        update(&mut state, failed(0.0));
        update(
            &mut state,
            MediaSourceMsg::ReopenTimerFired { failure_count: 2 },
        );
        let cmd = update(
            &mut state,
            observed(ElementObservation::BecamePlayable, snapshot(0.0)),
        );
        assert!(matches!(
            cmd,
            MediaSourceCmd::Multi(ref cmds) if cmds[0] == MediaSourceCmd::SeekTo { media_id: ID, position_seconds: 12.0 }
        ));
    }

    #[test]
    fn an_open_source_reports_the_element_seeking_and_paused() {
        let mut state = playing();
        update(
            &mut state,
            observed(ElementObservation::StartedSeeking, snapshot(4.0)),
        );
        assert_eq!(video_state(&state), VideoState::VsSeeking);
        update(
            &mut state,
            observed(ElementObservation::Paused, snapshot(4.0)),
        );
        assert_eq!(video_state(&state), VideoState::VsPaused);
    }

    #[test]
    fn a_media_error_code_maps_to_its_failure_kind() {
        let kinds: Vec<_> = [Some(1), Some(2), Some(3), Some(4), Some(9), None]
            .into_iter()
            .map(MediaFailureKind::from_media_error_code)
            .collect();
        assert_eq!(
            kinds,
            [
                MediaFailureKind::Aborted,
                MediaFailureKind::Network,
                MediaFailureKind::Decode,
                MediaFailureKind::SourceNotSupported,
                MediaFailureKind::Unspecified,
                MediaFailureKind::Unspecified,
            ]
        );
    }

    #[test]
    fn element_msgs_while_failed_are_ignored() {
        let mut state = playing();
        update(&mut state, failed(0.0));
        let before = state;
        for observation in [
            ElementObservation::BecamePlayable,
            ElementObservation::StartedPlaying,
            ElementObservation::Failed(MediaFailureKind::Decode),
        ] {
            assert_eq!(
                update(&mut state, observed(observation, snapshot(0.0))),
                MediaSourceCmd::None
            );
        }
        assert_eq!(state, before);
    }

    #[test]
    fn looping_and_volume_pass_through() {
        let mut state = playing();
        assert_eq!(
            update(
                &mut state,
                MediaSourceMsg::SceneLoopingChanged { looping: true }
            ),
            MediaSourceCmd::SetLooping {
                media_id: ID,
                looping: true
            }
        );
        assert_eq!(
            update(
                &mut state,
                MediaSourceMsg::SceneVolumeChanged { volume: 0.5 }
            ),
            MediaSourceCmd::SetVolume {
                media_id: ID,
                volume: 0.5
            }
        );
    }

    /// The page's element and audio nodes throw on a level that is not finite, which would end the
    /// task that serves every scene's media.
    #[test]
    fn a_level_that_is_not_finite_never_reaches_the_page() {
        let (mut state, _) = init(ID, MediaReopenPolicy::Reopen, SoundRoute::Pannable);
        update(
            &mut state,
            observed(ElementObservation::BecamePlayable, snapshot(0.0)),
        );
        for level in [f32::NAN, f32::INFINITY] {
            let volume = MediaSourceMsg::SceneVolumeChanged { volume: level };
            assert_eq!(update(&mut state, volume), MediaSourceCmd::None);
            assert_eq!(update(&mut state, pan(level)), MediaSourceCmd::None);
        }
    }

    /// A stream that plays nothing is loaded again when the scene next plays it: until then its
    /// reported state stays the one the scene left it in.
    #[test]
    fn a_paused_source_is_loaded_with_cors_when_it_next_plays() {
        let mut state = playing();
        play_for(&mut state, 0.0, Duration::from_secs(12));
        update(&mut state, MediaSourceMsg::ScenePauseRequested);
        update(
            &mut state,
            observed(ElementObservation::Paused, snapshot(12.0)),
        );
        assert_eq!(update(&mut state, pan(0.2)), MediaSourceCmd::None);
        assert_eq!(update(&mut state, pan(0.3)), MediaSourceCmd::None);
        assert_eq!(video_state(&state), VideoState::VsPaused);
        assert_eq!(
            update(&mut state, MediaSourceMsg::ScenePlayRequested),
            MediaSourceCmd::Multi(vec![attach(true), play()])
        );
        assert_eq!(
            update(
                &mut state,
                observed(ElementObservation::BecamePlayable, snapshot(0.0))
            ),
            MediaSourceCmd::Multi(vec![
                MediaSourceCmd::SeekTo {
                    media_id: ID,
                    position_seconds: 12.0
                },
                panned(0.3),
                play(),
            ])
        );
    }

    /// One that has ended is loaded again when it is played again, from its start.
    #[test]
    fn an_ended_source_is_loaded_with_cors_when_it_is_played_again() {
        let mut state = playing();
        play_for(&mut state, 0.0, Duration::from_secs(60));
        update(
            &mut state,
            observed(ElementObservation::ReachedEnd, snapshot(60.0)),
        );
        assert_eq!(update(&mut state, pan(0.2)), MediaSourceCmd::None);
        assert_eq!(video_state(&state), VideoState::VsNone);
        assert_eq!(
            update(&mut state, MediaSourceMsg::ScenePlayRequested),
            MediaSourceCmd::Multi(vec![attach(true), play()])
        );
        assert_eq!(
            update(
                &mut state,
                observed(ElementObservation::BecamePlayable, snapshot(0.0))
            ),
            MediaSourceCmd::Multi(vec![panned(0.2), play()])
        );
    }

    /// One that fails before it plays again takes CORS at its reopen.
    #[test]
    fn a_paused_source_that_fails_is_loaded_with_cors_at_its_reopen() {
        let mut state = playing();
        update(&mut state, MediaSourceMsg::ScenePauseRequested);
        update(&mut state, pan(0.2));
        assert_eq!(
            update(&mut state, failed(0.0)),
            MediaSourceCmd::Multi(vec![
                MediaSourceCmd::DetachSource { media_id: ID },
                MediaSourceCmd::ScheduleReopen {
                    media_id: ID,
                    delay: FIRST,
                    failure_count: 1,
                },
            ])
        );
        update(
            &mut state,
            MediaSourceMsg::ReopenTimerFired { failure_count: 1 },
        );
        assert_eq!(
            update(&mut state, MediaSourceMsg::ScenePlayRequested),
            reopened(true)
        );
    }

    fn pan(panning: f32) -> MediaSourceMsg {
        MediaSourceMsg::ScenePanningChanged {
            panning: Some(panning),
        }
    }

    const UNPAN: MediaSourceMsg = MediaSourceMsg::ScenePanningChanged { panning: None };

    fn panned(panning: f32) -> MediaSourceCmd {
        MediaSourceCmd::SetPanning {
            media_id: ID,
            panning: Some(panning),
        }
    }

    fn play() -> MediaSourceCmd {
        MediaSourceCmd::StartPlayback { media_id: ID }
    }

    /// An audio stream loads without CORS; its first panning loads it again with it, from where
    /// it was, and the sound is routed only once that load can play.
    #[test]
    fn the_first_panning_loads_a_direct_source_again_with_cors() {
        let mut state = playing();
        play_for(&mut state, 0.0, Duration::from_secs(12));
        assert_eq!(
            update(&mut state, pan(0.2)),
            MediaSourceCmd::Multi(vec![attach(true), play()])
        );
        assert_eq!(video_state(&state), VideoState::VsLoading);
        // a change while it loads waits for it
        assert_eq!(update(&mut state, pan(0.3)), MediaSourceCmd::None);
        assert_eq!(
            update(
                &mut state,
                observed(ElementObservation::BecamePlayable, snapshot(0.0))
            ),
            MediaSourceCmd::Multi(vec![
                MediaSourceCmd::SeekTo {
                    media_id: ID,
                    position_seconds: 12.0
                },
                panned(0.3),
                play(),
            ])
        );
        assert_eq!(update(&mut state, pan(0.4)), panned(0.4));
        assert_eq!(view(&state).retry_status, MediaRetryStatus::default());
    }

    /// A source panned before it opened, as a scene's first write of a spatial stream is, and
    /// paused stays paused.
    #[test]
    fn a_paused_source_panned_while_opening_does_not_start() {
        let (mut state, _) = init(ID, MediaReopenPolicy::Reopen, SoundRoute::Direct);
        assert_eq!(update(&mut state, pan(1.0)), attach(true));
        assert_eq!(
            update(
                &mut state,
                observed(ElementObservation::BecamePlayable, snapshot(0.0))
            ),
            panned(1.0)
        );
    }

    /// A live source has no position to go back to.
    #[test]
    fn a_live_source_loaded_again_starts_at_its_live_edge() {
        let mut state = playing();
        update(
            &mut state,
            observed(ElementObservation::PositionAdvanced, live_snapshot()),
        );
        update(&mut state, pan(0.2));
        assert_eq!(
            update(
                &mut state,
                observed(ElementObservation::BecamePlayable, live_snapshot())
            ),
            MediaSourceCmd::Multi(vec![panned(0.2), play()])
        );
    }

    /// A video loads with CORS from the start: panning it takes no reload.
    #[test]
    fn a_source_loaded_with_cors_is_panned_as_it_plays() {
        let (mut state, cmd) = init(ID, MediaReopenPolicy::Reopen, SoundRoute::Pannable);
        assert_eq!(cmd, attach(true));
        update(&mut state, MediaSourceMsg::ScenePlayRequested);
        assert_eq!(update(&mut state, pan(0.2)), MediaSourceCmd::None);
        assert_eq!(
            update(
                &mut state,
                observed(ElementObservation::BecamePlayable, snapshot(0.0))
            ),
            MediaSourceCmd::Multi(vec![panned(0.2), play()])
        );
        assert_eq!(update(&mut state, pan(0.3)), panned(0.3));
    }

    /// A stream that is spatial from its start opens once, with CORS, and still plays when its
    /// server refuses.
    #[test]
    fn a_source_spatial_from_its_start_opens_once_with_cors() {
        let open = || {
            let (mut state, cmd) = init(ID, MediaReopenPolicy::Reopen, SoundRoute::Requested);
            assert_eq!(cmd, attach(true));
            assert_eq!(update(&mut state, pan(0.2)), MediaSourceCmd::None);
            state
        };
        assert_eq!(
            update(
                &mut open(),
                observed(ElementObservation::BecamePlayable, snapshot(0.0))
            ),
            panned(0.2)
        );
        assert_eq!(update(&mut open(), failed(0.0)), attach(false));
    }

    /// A server without CORS headers is heard unpanned, and its refusal counts as no failure.
    #[test]
    fn a_source_refused_with_cors_plays_without_panning() {
        let mut state = playing();
        update(&mut state, pan(0.2));
        assert_eq!(
            update(&mut state, failed(0.0)),
            MediaSourceCmd::Multi(vec![attach(false), play()])
        );
        // not known yet: the server may be down
        assert!(!view(&state).retry_status.panning_refused);
        assert_eq!(
            update(
                &mut state,
                observed(ElementObservation::BecamePlayable, snapshot(0.0))
            ),
            play()
        );
        assert_eq!(update(&mut state, pan(0.3)), MediaSourceCmd::None);
        let status = view(&state).retry_status;
        assert!(status.panning_refused);
        assert_eq!(status.failures, 0);
        // nothing is refused to a player that is not spatial any more
        update(&mut state, UNPAN);
        assert!(!view(&state).retry_status.panning_refused);
    }

    /// The load with CORS can fail for a passing reason, so a source that played without it is
    /// tried with it again when it reopens.
    #[test]
    fn a_source_refused_once_tries_cors_again_at_a_later_reopen() {
        let mut state = playing();
        update(&mut state, pan(0.2));
        update(&mut state, failed(0.0));
        update(
            &mut state,
            observed(ElementObservation::BecamePlayable, snapshot(0.0)),
        );
        assert_eq!(
            update(&mut state, failed(3.0)),
            MediaSourceCmd::Multi(vec![
                MediaSourceCmd::DetachSource { media_id: ID },
                MediaSourceCmd::ScheduleReopen {
                    media_id: ID,
                    delay: FIRST,
                    failure_count: 1,
                },
            ])
        );
        assert_eq!(
            update(
                &mut state,
                MediaSourceMsg::ReopenTimerFired { failure_count: 1 }
            ),
            reopened(true)
        );
        assert_eq!(
            update(
                &mut state,
                observed(ElementObservation::BecamePlayable, snapshot(0.0))
            ),
            MediaSourceCmd::Multi(vec![
                MediaSourceCmd::SeekTo {
                    media_id: ID,
                    position_seconds: 3.0
                },
                panned(0.2),
                play(),
            ])
        );
        assert!(!view(&state).retry_status.panning_refused);
    }

    /// When the source is down, the load without CORS fails too: that failure is counted, and the
    /// reopen tries CORS again.
    #[test]
    fn an_unreachable_source_tries_cors_again_at_its_reopen() {
        let mut state = playing();
        update(&mut state, pan(0.2));
        update(&mut state, failed(0.0));
        assert_eq!(
            update(&mut state, failed(0.0)),
            MediaSourceCmd::Multi(vec![
                MediaSourceCmd::DetachSource { media_id: ID },
                MediaSourceCmd::ScheduleReopen {
                    media_id: ID,
                    delay: FIRST,
                    failure_count: 1,
                },
            ])
        );
        assert_eq!(
            update(
                &mut state,
                MediaSourceMsg::ReopenTimerFired { failure_count: 1 }
            ),
            reopened(true)
        );
        assert_eq!(
            update(
                &mut state,
                observed(ElementObservation::BecamePlayable, snapshot(0.0))
            ),
            MediaSourceCmd::Multi(vec![panned(0.2), play()])
        );
        assert!(!view(&state).retry_status.panning_refused);
    }

    /// A source waiting for its reopen takes its first panning there.
    #[test]
    fn a_failed_source_is_loaded_with_cors_at_its_reopen() {
        let mut state = playing();
        update(&mut state, failed(0.0));
        assert_eq!(update(&mut state, pan(0.2)), MediaSourceCmd::None);
        assert_eq!(
            update(
                &mut state,
                MediaSourceMsg::ReopenTimerFired { failure_count: 1 }
            ),
            reopened(true)
        );
    }

    /// A stream made spatial while it was paused, and not spatial again before it plays, needs no
    /// load with CORS.
    #[test]
    fn a_paused_source_no_longer_panned_plays_without_a_reload() {
        let mut state = playing();
        update(&mut state, MediaSourceMsg::ScenePauseRequested);
        assert_eq!(update(&mut state, pan(0.2)), MediaSourceCmd::None);
        assert_eq!(update(&mut state, UNPAN), MediaSourceCmd::None);
        assert_eq!(
            update(&mut state, MediaSourceMsg::ScenePlayRequested),
            play()
        );
        // nor when it fails and reopens
        update(&mut state, failed(3.0));
        assert_eq!(
            update(
                &mut state,
                MediaSourceMsg::ReopenTimerFired { failure_count: 1 }
            ),
            reopened(false)
        );
    }

    /// A source without CORS and no longer panned reopens without trying it, whether the panning
    /// ended before the failure or during the wait.
    #[test]
    fn a_source_no_longer_panned_reopens_without_cors() {
        let refused = [pan(0.2), failed(0.0)];
        for before_reopen in [
            [&refused[..], &[UNPAN, failed(0.0)]].concat(),
            [&refused[..], &[failed(0.0), UNPAN]].concat(),
            // never loaded with CORS: panned only during the wait
            vec![failed(0.0), pan(0.2), UNPAN],
        ] {
            let mut state = playing();
            for msg in &before_reopen {
                update(&mut state, *msg);
            }
            assert_eq!(
                update(
                    &mut state,
                    MediaSourceMsg::ReopenTimerFired { failure_count: 1 }
                ),
                reopened(false),
                "{before_reopen:?}"
            );
        }
    }

    /// The element keeps its panning across a reload, so turning it off reaches it in any phase.
    #[test]
    fn a_source_no_longer_panned_is_told_at_once() {
        let unpanned = MediaSourceCmd::SetPanning {
            media_id: ID,
            panning: None,
        };
        let (mut state, _) = init(ID, MediaReopenPolicy::Reopen, SoundRoute::Pannable);
        update(&mut state, pan(0.2));
        assert_eq!(update(&mut state, UNPAN), unpanned);
        update(&mut state, pan(0.2));
        update(
            &mut state,
            observed(ElementObservation::BecamePlayable, snapshot(0.0)),
        );
        assert_eq!(update(&mut state, UNPAN), unpanned);
        update(&mut state, pan(0.2));
        update(&mut state, failed(0.0));
        assert_eq!(update(&mut state, UNPAN), unpanned);
    }

    #[test]
    fn a_source_without_a_url_is_never_loaded_again_for_panning() {
        for route in [SoundRoute::Direct, SoundRoute::Pannable] {
            let (mut state, _) = init(ID, MediaReopenPolicy::Never, route);
            assert_eq!(update(&mut state, pan(0.2)), MediaSourceCmd::None);
        }
    }
}
