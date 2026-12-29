use super::*;
use crate::audio_source::{clip_load, AudioSource, LastPropagatedAudioState, Playing};
use bevy::asset::LoadState;
use bevy_console::ConsoleCommand;
use common::structs::PrimaryUser;
use console::{AddDebugSection, DebugSection, DoAddConsoleCommand};
use scene_runner::{renderer_context::RendererSceneContext, ContainingScene, SceneEntity};
use serde_json::{json, Value};

pub(super) struct MediaDebugPanelPlugin;

impl Plugin for MediaDebugPanelPlugin {
    fn build(&self, app: &mut App) {
        #[cfg(feature = "media-player")]
        app.add_console_command::<MediaRetryDelay, _>(media_retry_delay);
        app.add_console_command::<MediaState, _>(media_state)
            .add_debug_section(DebugSection {
                title: "Media player",
                query: "/media_state",
                fields: &[
                    ("Playback backend", "backend"),
                    ("Loaded video players", "video"),
                    ("Loaded audio streams", "audio"),
                    ("Loaded audio clips", "clipCount"),
                    ("Current scene", "scene"),
                    ("Current parcel video players", "parcelVideo"),
                    ("Current parcel audio streams", "parcelAudio"),
                    ("Current parcel HTTP media", "parcelExternal"),
                    ("Players", "players"),
                    ("Audio clips", "clips"),
                ],
                actions: &[],
                inputs: &[],
            });
    }
}

/// Set the wait before a failed media source's first reopen; later waits double from it. Only
/// web sources reopen.
#[cfg(feature = "media-player")]
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/media_retry_delay")]
struct MediaRetryDelay {
    /// Milliseconds; without it, the current wait is reported.
    milliseconds: Option<u64>,
}

#[cfg(feature = "media-player")]
fn media_retry_delay(mut cmd: ConsoleCommand<MediaRetryDelay>) {
    let Some(Ok(MediaRetryDelay { milliseconds })) = cmd.take() else {
        return;
    };
    let schedule = match milliseconds {
        Some(milliseconds) => media_player::set_media_first_reopen_delay(
            std::time::Duration::from_millis(milliseconds),
        ),
        None => media_player::media_reopen_schedule(),
    };
    match schedule {
        Some(schedule) => cmd.reply_ok(
            json!({"firstDelayMs": schedule.first_delay.as_millis() as u64, "maxReopens": schedule.max_reopens})
                .to_string(),
        ),
        None => cmd.reply_failed(format!(
            "{} does not reopen failed sources",
            media_player::MEDIA_PLAYER_BACKEND_NAME
        )),
    }
}

/// Inspect scene media players and their requested and scheduled playback states.
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/media_state")]
struct MediaState;

fn media_state(
    mut cmd: ConsoleCommand<MediaState>,
    video: Query<(
        Entity,
        &VideoPlayer,
        &SceneEntity,
        Has<InScene>,
        Has<ShouldBePlaying<VideoPlayer>>,
        Has<EngineVideo>,
        Has<Stream>,
    )>,
    audio: Query<(
        Entity,
        &AudioStream,
        &SceneEntity,
        Has<InScene>,
        Has<ShouldBePlaying<AudioStream>>,
    )>,
    clips: Query<(
        &AudioSource,
        &SceneEntity,
        Option<&common::structs::AudioEmitter>,
        Has<Playing>,
        Option<&LastPropagatedAudioState>,
    )>,
    asset_server: Res<AssetServer>,
    scenes: Query<&RendererSceneContext>,
    player: Query<Entity, With<PrimaryUser>>,
    containing: ContainingScene,
    receivers: Query<&livestream_manager::ReceiverImage>,
    #[cfg(feature = "media-player")] images: Res<Assets<Image>>,
    #[cfg(feature = "media-player")] video_sinks: Query<&AVSinks<VideoPlayer>>,
    #[cfg(feature = "media-player")] audio_sinks: Query<&AVSinks<AudioStream>>,
) {
    let Some(Ok(_)) = cmd.take() else { return };
    let mut rows = Vec::new();
    let parcel = player.single().ok().and_then(|e| containing.get_parcel(e));
    let scene = parcel.and_then(|e| scenes.get(e).ok()).map(|s| &s.title);
    let is_external =
        |source: &str| source.starts_with("https://") || source.starts_with("http://");
    let mut parcel_video = 0;
    let mut parcel_audio = 0;
    let mut parcel_external = 0;
    let row = |kind: &str,
               entity: &SceneEntity,
               here: bool,
               scheduled: bool,
               config: &dyn AVPlayerConfig| {
        json!({"type":kind, "entity":entity.id.to_string(), "scene":scenes.get(entity.root).ok().map(|ctx| &ctx.title),
               "inScene":here, "requested":config.playing(), "scheduled":scheduled, "volume":config.volume(), "loop":config.r#loop(), "rate":config.playback_rate()})
    };
    for (_ent, player, entity, here, scheduled, engine, live) in &video {
        if Some(entity.root) == parcel && !engine {
            parcel_video += 1;
            parcel_external += usize::from(is_external(player.url()));
        }
        let kind = if engine { "engine video" } else { "video" };
        let mut item = row(kind, entity, here, scheduled, &player.config());
        item["source"] = json!(source_label(player.url()));
        #[cfg(feature = "media-player")]
        add_sink(&mut item, video_sinks.get(_ent).ok(), &images);
        // a LiveKit stream is never spatial, whatever its fields say
        item["spatial"] = spatial_row(player.rolloff().filter(|_| !live));
        if let Ok(receiver) = receivers.get(_ent) {
            item["lastPlaybackState"] = json!(receiver.state.borrow().as_str_name());
            #[cfg(feature = "media-player")]
            {
                item["textureSize"] = json!(images
                    .get(&receiver.image)
                    .map(|image| [image.width(), image.height()]));
            }
        }
        rows.push(item);
    }
    for (_ent, player, entity, here, scheduled) in &audio {
        if Some(entity.root) == parcel {
            parcel_audio += 1;
            parcel_external += usize::from(is_external(player.url()));
        }
        let mut item = row("audio", entity, here, scheduled, &player.config());
        item["source"] = json!(source_label(player.url()));
        #[cfg(feature = "media-player")]
        add_sink(&mut item, audio_sinks.get(_ent).ok(), &images);
        item["spatial"] = spatial_row(player.rolloff());
        rows.push(item);
    }
    // AudioSource clips: what the scene asked, where the clip is and the last state it was told
    let clip_rows = clips
        .iter()
        .map(|(source, entity, emitter, playing, last)| {
            let load_state =
                emitter.map(|emitter| load_state_name(clip_load(&asset_server, Some(emitter))));
            json!({"entity":entity.id.to_string(), "scene":scenes.get(entity.root).ok().map(|ctx| &ctx.title),
                   "clip":source_label(&source.0.audio_clip_url), "requested":source.0.playing(),
                   "playing":playing, "loop":source.0.r#loop(), "loadState":load_state,
                   "lastEvent":last.map(|last| last.0.as_str_name())})
        })
        .collect::<Vec<_>>();
    #[cfg(feature = "media-player")]
    let backend = media_player::MEDIA_PLAYER_BACKEND_NAME;
    #[cfg(not(feature = "media-player"))]
    let backend = "No playback backend";
    cmd.reply_ok(json!({"backend":backend, "scene":scene, "video":video.iter().len(), "audio":audio.iter().len(), "clipCount":clip_rows.len(), "parcelVideo":parcel_video, "parcelAudio":parcel_audio, "parcelExternal":parcel_external, "players":rows, "clips":clip_rows,
        "unavailable":{"scene":"No loaded scene at the player's parcel."}}).to_string());
}

/// The distances a spatial player fades between; null when it is heard the same everywhere.
fn spatial_row(rolloff: Option<Rolloff>) -> Value {
    match rolloff {
        Some(Rolloff::Linear {
            min_distance,
            max_distance,
        }) => json!({"minDistance":min_distance, "maxDistance":max_distance}),
        _ => Value::Null,
    }
}

/// How `/media_state` names where a clip is: the asset server's state for it, with a clip the
/// server has not started on, or does not know, read as loading.
fn load_state_name(load: Option<LoadState>) -> &'static str {
    match load {
        Some(LoadState::Loaded) => "Loaded",
        Some(LoadState::Failed(_)) => "Failed",
        Some(LoadState::NotLoaded | LoadState::Loading) | None => "Loading",
    }
}

// Stream paths and queries can contain credentials. A remote origin or a local content key
// identifies the source without exposing playback credentials in the panel or console logs.
fn source_label(source: &str) -> String {
    let source = source.trim();
    if livestream_manager::is_livekit_video(source) {
        return String::from("livekit-video stream");
    }
    if source.starts_with("//") {
        return String::from("remote media");
    }
    match reqwest::Url::parse(source) {
        Ok(url) if matches!(url.scheme(), "http" | "https") => url.origin().ascii_serialization(),
        Ok(url) => format!("{} stream", url.scheme()),
        Err(_) => {
            let path = source.split(['?', '#']).next().unwrap_or_default();
            if path.starts_with(['/', '\\']) || path.contains([':', '@', '\\']) {
                return String::from("unrecognized media source");
            }
            path.chars().take(128).collect()
        }
    }
}

/// `frameRate` and `textureSize`: the texture counts once the source reported its size, whether
/// or not it reported a frame rate.
#[cfg(feature = "media-player")]
fn video_size_fields(
    info: Option<&media_player::VideoInfo>,
    image: Option<&Image>,
) -> (Option<f64>, Option<[u32; 2]>) {
    let frame_rate = info
        .map(|i| i.rate)
        .filter(|hz| hz.is_finite() && *hz > 0.0);
    let texture_size = image
        .filter(|_| info.is_some())
        .map(|image| [image.width(), image.height()]);
    (frame_rate, texture_size)
}

#[cfg(feature = "media-player")]
fn add_sink<T: AVPlayer>(row: &mut Value, sinks: Option<&AVSinks<T>>, images: &Assets<Image>) {
    let player = sinks.map(|s| &s.player);
    let info = player.and_then(|p| p.video_info());
    row["hasSink"] = json!(sinks.is_some());
    row["lastPlaybackState"] = json!(sinks.map(|s| s.sent_state.as_str_name()));
    row["appliedVolume"] = json!(sinks.and_then(|s| s.sent_volume));
    row["appliedPanning"] = json!(sinks.and_then(|s| s.sent_panning));
    let image = player
        .filter(|_| T::HAS_VIDEO)
        .and_then(|p| p.video_image())
        .and_then(|image| images.get(image));
    let (frame_rate, texture_size) = video_size_fields(info, image);
    row["frameRate"] = json!(frame_rate);
    row["textureSize"] = json!(texture_size);
    let video = player.filter(|p| p.video_image().is_some());
    row["timeSeconds"] = json!(video.and_then(|p| p.current_time_seconds()));
    row["durationSeconds"] = json!(video.and_then(|p| p.video_info()).map(|i| i.length));
    let retry = player.and_then(|p| p.reopen_status());
    row["retryAttempt"] = json!(retry.map(|r| r.attempt));
    row["retryFailures"] = json!(retry.map(|r| r.failures));
    row["retryDelaySeconds"] = json!(retry
        .and_then(|r| r.next_delay)
        .map(|delay| delay.as_secs_f64()));
    row["retryGaveUp"] = json!(retry.map(|r| r.gave_up));
    row["lastError"] = json!(retry.and_then(|r| r.last_error));
    row["panningRefused"] = json!(retry.map(|r| r.panning_refused));
}

#[cfg(all(test, feature = "media-player", not(target_arch = "wasm32")))]
mod tests {
    use super::*;

    #[test]
    fn source_labels_keep_stream_credentials_private_even_for_invalid_urls() {
        for source in [
            "https://private@bad host/path",
            "  //private@host/path",
            r"\\private@host\path",
            "https://user:private@example.com/path?key=private",
        ] {
            assert!(!source_label(source).contains("private"));
        }
        assert_eq!(source_label("videos/intro.mp4"), "videos/intro.mp4");
        assert_eq!(
            source_label("livekit-video://stream:private/TR_private"),
            "livekit-video stream"
        );
    }

    #[test]
    fn a_video_without_a_reported_frame_rate_can_still_have_a_texture() {
        let image = Image::default();
        // HTML media provides dimensions but no frame rate.
        let info = media_player::VideoInfo {
            width: 16,
            height: 16,
            rate: 0.0,
            length: 1.0,
        };
        let (frame_rate, texture_size) = video_size_fields(Some(&info), Some(&image));
        assert_eq!(frame_rate, None);
        assert_eq!(texture_size, Some([image.width(), image.height()]));
        assert_eq!(video_size_fields(None, Some(&image)), (None, None));
    }
}
