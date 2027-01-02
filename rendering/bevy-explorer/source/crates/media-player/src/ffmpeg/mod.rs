mod audio_context;
pub(crate) mod sound;
mod stream_processor;
#[cfg(test)]
mod test_output;
mod util;
mod video_context;

use std::path::Path;

use bevy::{
    app::{App, PostUpdate},
    ecs::schedule::IntoScheduleConfigs,
    log::{debug, info, warn},
};
use common::{structs::AudioDecoderError, sync::MutexExt};
use dcl_component::proto_components::sdk::components::VideoState;
use ffmpeg_next::format::input_with_interrupt;
use ipfs::{IpfsIo, IpfsResource};
use kira::sound::streaming::StreamingSoundData;
use tokio::sync::mpsc::{UnboundedSender, WeakUnboundedSender};

use crate::{
    AVCommand, MediaPlayerSpawner, VideoData,
    ffmpeg::{
        audio_context::{AudioContext, AudioError},
        sound::{PendingSound, PendingSounds, sounds_are_pending, start_media_sounds_system},
        stream_processor::{AudioOutput, process_streams},
        util::InputWrapper,
        video_context::{VideoContext, VideoError},
    },
};

/// The kira sound playing a stream's audio.
type AudioHandle = <StreamingSoundData<AudioDecoderError> as kira::sound::SoundData>::Handle;

/// Initializes FFmpeg, and starts the app's streams' kira sounds on the main thread, which owns
/// kira's audio manager.
pub(crate) fn build_ffmpeg_plugin(app: &mut App) {
    init_ffmpeg_once();
    let (sounds, pending) = PendingSounds::new();
    app.insert_resource(MediaPlayerSpawner { sounds })
        .insert_resource(pending)
        .add_systems(
            PostUpdate,
            start_media_sounds_system.run_if(sounds_are_pending),
        );
}

/// Initializes FFmpeg, on the first call only.
fn init_ffmpeg_once() {
    static INIT: std::sync::Once = std::sync::Once::new();
    INIT.call_once(|| {
        ffmpeg_next::init().unwrap();
        ffmpeg_next::log::set_level(ffmpeg_next::log::Level::Error);
    });
}

/// Every av thread not yet seen finished, for [`join_av_threads`].
static AV_THREADS: std::sync::Mutex<Vec<std::thread::JoinHandle<()>>> =
    std::sync::Mutex::new(Vec::new());

/// Decodes `path` (a content file of the entity `hash`, or an http(s) url) on a new thread,
/// driven by `commands` and reporting frames on `frames` and its state on `state_sender`. Its
/// audio is queued on `sounds` and plays in kira, at the volume and
/// panning `AVCommand::Volume` and `AVCommand::Panning` set.
pub(crate) fn spawn_av_thread(
    ipfs: IpfsResource,
    commands: tokio::sync::mpsc::UnboundedReceiver<AVCommand>,
    disposed: WeakUnboundedSender<AVCommand>,
    frames: Option<tokio::sync::mpsc::Sender<VideoData>>,
    state_sender: tokio::sync::watch::Sender<VideoState>,
    path: String,
    hash: String,
    sounds: &UnboundedSender<PendingSound>,
) {
    let (audio_sender, audio_receiver) = tokio::sync::mpsc::channel(10);
    let (handle_sender, handle_receiver) = tokio::sync::oneshot::channel();
    if sounds
        .send(PendingSound {
            sound_data: audio_receiver,
            handle_sender,
            player: disposed.clone(),
        })
        .is_err()
    {
        debug!("the app is gone: {path} plays without sound");
    }
    let thread = std::thread::spawn(move || {
        info!(
            "spawned av thread {:?}, path {path}",
            std::thread::current().id()
        );
        let _span = bevy::log::tracing::info_span!("av-thread").entered();
        if let Err(e) = ffmpeg_worker(
            &ipfs,
            commands,
            disposed,
            frames,
            audio_sender,
            state_sender.clone(),
            handle_receiver,
            path,
            hash,
        ) {
            state_sender.send_replace(VideoState::VsError);
            warn!("av error: {e}");
        } else {
            debug!("av closed");
        }
    });
    let mut threads = AV_THREADS.lock_ignore_poison();
    threads.retain(|thread| !thread.is_finished());
    threads.push(thread);
}

/// Waits up to `timeout` for every av thread spawned so far, returning whether all finished.
/// A thread whose player is gone leaves promptly: ffmpeg's open and reads are interrupted
/// once the command sender is dropped.
pub(crate) fn join_av_threads(timeout: std::time::Duration) -> bool {
    let mut threads = std::mem::take(&mut *AV_THREADS.lock_ignore_poison());
    let deadline = std::time::Instant::now() + timeout;
    loop {
        // `is_finished` only says the thread's body returned; join it so its teardown is over too
        let (done, pending): (Vec<_>, Vec<_>) =
            threads.into_iter().partition(|thread| thread.is_finished());
        for thread in done {
            let _ = thread.join();
        }
        threads = pending;
        if threads.is_empty() {
            return true;
        }
        if std::time::Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
}

/// Polled by ffmpeg while it opens and reads. True once every command sender is gone, so a
/// disposed player's thread leaves a blocking network open instead of outliving the player.
fn interrupted(disposed: &WeakUnboundedSender<AVCommand>) -> impl FnMut() -> bool {
    let disposed = disposed.clone();
    move || disposed.strong_count() == 0
}

/// Opens `path` for reading; `None` when the player was disposed before the open finished.
/// An interrupted probe can still come back `Ok` with partial stream info, so the sender count
/// is checked again after the open rather than trusting the result alone.
fn open(
    path: &str,
    disposed: &WeakUnboundedSender<AVCommand>,
) -> Result<Option<ffmpeg_next::format::context::Input>, ffmpeg_next::Error> {
    match input_with_interrupt(&path, interrupted(disposed)) {
        Ok(input) if disposed.strong_count() > 0 => Ok(Some(input)),
        Ok(_) | Err(ffmpeg_next::Error::Exit) => Ok(None),
        Err(e) => Err(e),
    }
}

fn ffmpeg_worker(
    ipfas: &IpfsIo,
    commands: tokio::sync::mpsc::UnboundedReceiver<AVCommand>,
    disposed: WeakUnboundedSender<AVCommand>,
    video: Option<tokio::sync::mpsc::Sender<VideoData>>,
    audio: tokio::sync::mpsc::Sender<StreamingSoundData<AudioDecoderError>>,
    state_sender: tokio::sync::watch::Sender<VideoState>,
    audio_handle: tokio::sync::oneshot::Receiver<AudioHandle>,
    mut path: String,
    hash: String,
) -> Result<(), anyhow::Error> {
    state_sender.send_replace(VideoState::VsLoading);

    debug!("av thread spawned for {path} ...");
    // `None` when the player was disposed first: the blocking fetch cannot be interrupted, so
    // it is not started for a player nobody is waiting on
    let download = |url: &str| -> Result<Option<String>, anyhow::Error> {
        if disposed.strong_count() == 0 {
            return Ok(None);
        }
        let local_folder = ipfas.cache_path().unwrap().join("video_downloads");
        let local_path = local_folder.join(Path::new(urlencoding::encode(url).as_ref()));

        if std::fs::File::open(&local_path).is_err() {
            // A blocking download on the decoder thread; the shared builder makes async clients.
            #[allow(clippy::disallowed_methods)]
            let resp = reqwest::blocking::get(url)?;
            let data = resp.bytes()?;
            std::fs::create_dir_all(&local_folder)?;
            std::fs::write(&local_path, data)?;
        }
        Ok(Some(local_path.to_string_lossy().to_string()))
    };

    // source might be a content map file or a url
    let mut from_content_map = false;
    if let Some(content_url) = ipfas.content_url(&path, &hash) {
        // check if it changed as content_url will return Some(path) when not found and path is url-compliant.
        // if it is a raw url we don't want to download initially as some servers reject http get requests on videos.
        if content_url != path {
            // for content paths we download
            debug!(
                "content map file {} -> {}, downloading ...",
                path, content_url
            );
            let Some(downloaded) = download(&content_url)? else {
                return Ok(());
            };
            path = downloaded;
            from_content_map = true;
        }
    };

    // Anything we didn't just download into our own cache is still the scene's raw string, and
    // ffmpeg will take far more than an http url: a bare local path, or one of its own protocols
    // (`concat:`, `subfile:`, `rtsp:`, `tcp:`, ...). Restrict it to http(s) before handing it over.
    // A literal prefix test rather than a url parse, so ffmpeg can't read the scheme differently.
    if !from_content_map {
        let lower = path.to_ascii_lowercase();
        if !(lower.starts_with("http://") || lower.starts_with("https://")) {
            anyhow::bail!(
                "av source must be an entity content file or an http(s) url, got `{path}`"
            );
        }
    }

    let Some(mut input_context) = open(&path, &disposed)? else {
        return Ok(());
    };

    // try and get a video context
    let video_context: Option<VideoContext> = if let Some(video) = video {
        match VideoContext::init(&input_context, video.clone()) {
            Ok(vc) => Some(vc),
            Err(VideoError::BadPixelFormat) => {
                // try to workaround ffmpeg remote streaming issue by downloading the file
                debug!("failed to determine pixel format - downloading ...");
                let Some(path) = download(&path)? else {
                    return Ok(());
                };
                let Some(reopened) = open(&path, &disposed)? else {
                    return Ok(());
                };
                input_context = reopened;
                Some(VideoContext::init(&input_context, video).map_err(|e| anyhow::anyhow!(e))?)
            }
            Err(VideoError::NoStream) => None,
            Err(VideoError::Failed(ffmpeg_err)) => Err(ffmpeg_err)?,
            Err(VideoError::ChannelClosed) => return Ok(()),
        }
    } else {
        None
    };

    // try and get an audio context
    let audio_output = AudioOutput::new(audio_handle);
    let audio_context: Option<AudioContext> =
        match AudioContext::init(&input_context, audio, audio_output.mono()) {
            Ok(ac) => Some(ac),
            Err(AudioError::NoStream) => None,
            Err(AudioError::Failed(ffmpeg_err)) => Err(ffmpeg_err)?,
        };

    if video_context.is_none() && audio_context.is_none() {
        debug!("No data for video from path {path}.");
    }

    let input_context = InputWrapper::new(input_context, path);

    match (video_context, audio_context) {
        (None, None) => Ok(()),
        (None, Some(mut ac)) => {
            debug!("Processing stream with audio only");
            process_streams(
                input_context,
                &mut [&mut ac],
                commands,
                audio_output,
                state_sender,
            )
        }
        (Some(mut vc), None) => {
            debug!("Processing stream with video only");
            process_streams(
                input_context,
                &mut [&mut vc],
                commands,
                audio_output,
                state_sender,
            )
        }
        (Some(mut vc), Some(mut ac)) => {
            debug!("Processing stream");
            process_streams(
                input_context,
                &mut [&mut vc, &mut ac],
                commands,
                audio_output,
                state_sender,
            )
        }
    }
}
