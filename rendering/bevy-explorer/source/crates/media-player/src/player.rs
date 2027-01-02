//! [`MediaPlayer`]: one media source, played by the target's backend (FFmpeg on a decoder
//! thread natively, a page media element on the web). The player plays its own audio and keeps
//! its video frames in the image it was given.

use std::time::Duration;

use bevy::{asset::RenderAssetTransferPriority, prelude::*, render::render_resource::Extent3d};
use dcl_component::proto_components::sdk::components::VideoState;
use ipfs::IpfsResource;
use tokio::sync::{mpsc, watch};

use crate::{AVCommand, VideoData, VideoInfo};

/// What a player opens.
pub enum MediaPlayerSource {
    /// `path` is a content file of the entity `content_hash`, or an http(s) url.
    Scene { path: String, content_hash: String },
    /// A source that never plays.
    Placeholder,
}

/// What a player outputs besides its audio.
pub enum MediaPlayerOutput {
    /// A `spatial` stream is loaded on the web with CORS, which its panning takes. One that is
    /// panned later is loaded again for it.
    AudioOnly { spatial: bool },
    /// Frames are kept in `image`.
    AudioAndVideo { image: Handle<Image> },
}

impl MediaPlayerOutput {
    fn into_image(self) -> Option<Handle<Image>> {
        match self {
            MediaPlayerOutput::AudioOnly { .. } => None,
            MediaPlayerOutput::AudioAndVideo { image } => Some(image),
        }
    }
}

/// Whether [`MediaPlayer::update_image`] follows the source's size.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaImageSizing {
    FollowSource,
    /// Another source sizes the image: leave its size alone.
    KeepCurrentSize,
}

/// What one [`MediaPlayer::update_image`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MediaImageUpdate {
    /// The image took a new size; what samples it must rebind.
    pub image_resized: bool,
    /// A frame reached the image.
    pub frame_arrived: bool,
}

/// The backend is gone: the command was not delivered.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MediaPlayerClosed;

impl std::fmt::Display for MediaPlayerClosed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("media player closed")
    }
}

impl std::error::Error for MediaPlayerClosed {}

/// A source's reopen state and whether it can be panned. Only web sources reopen or need CORS.
#[derive(Debug, Default, Clone, Copy, PartialEq)]
pub struct MediaRetryStatus {
    /// Reopens since the source last played for 5 s.
    pub attempt: u32,
    /// Failures counted since the source was created.
    pub failures: u32,
    /// The wait before the scheduled reopen, while one is scheduled.
    pub next_delay: Option<Duration>,
    pub gave_up: bool,
    /// The last failure's kind.
    pub last_error: Option<&'static str>,
    /// The last load with CORS failed and the one without it plays, so the sound is unpanned
    /// until a reopen tries CORS again.
    pub panning_refused: bool,
}

/// The reopen schedule of failing sources.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MediaReopenSchedule {
    /// The wait before the first reopen; each later one doubles it.
    pub first_delay: Duration,
    pub max_reopens: u32,
}

/// The backend this build plays media with.
pub const MEDIA_PLAYER_BACKEND_NAME: &str = if cfg!(target_arch = "wasm32") {
    "HTML media"
} else {
    "FFmpeg"
};

/// The reopen schedule, where the backend reopens failed sources.
pub fn media_reopen_schedule() -> Option<MediaReopenSchedule> {
    #[cfg(target_arch = "wasm32")]
    {
        Some(MediaReopenSchedule {
            first_delay: crate::retry::first_reopen_delay(),
            max_reopens: crate::retry::MAX_REOPENS,
        })
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        None
    }
}

/// Sets the wait before the first reopen of every source failing from now on, and returns the new
/// schedule; `None` where the backend does not reopen failed sources.
pub fn set_media_first_reopen_delay(delay: Duration) -> Option<MediaReopenSchedule> {
    #[cfg(target_arch = "wasm32")]
    crate::retry::set_first_reopen_delay(delay);
    #[cfg(not(target_arch = "wasm32"))]
    let _ = delay;
    media_reopen_schedule()
}

/// How a source's size reaches its image.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ImageResize {
    /// A scene source: at least 16×16, uploaded at once.
    SceneSource,
    /// An adopted page element: its exact size.
    #[cfg(target_arch = "wasm32")]
    ExactSize,
}

/// Opens this app's [`MediaPlayer`]s. [`crate::MediaPlayerPlugin`] inserts it.
#[derive(Resource)]
#[non_exhaustive]
pub struct MediaPlayerSpawner {
    /// Where the decoder threads' sounds wait for the main thread to start them.
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) sounds: mpsc::UnboundedSender<crate::ffmpeg::sound::PendingSound>,
}

impl MediaPlayerSpawner {
    /// Opens `source` on the target's backend; it starts paused, in `VsLoading`.
    pub fn spawn(
        &self,
        ipfs: &IpfsResource,
        source: MediaPlayerSource,
        output: MediaPlayerOutput,
    ) -> MediaPlayer {
        #[cfg(target_arch = "wasm32")]
        let spatial = matches!(output, MediaPlayerOutput::AudioOnly { spatial: true });
        let (mut player, frame_sender, state_sender) =
            MediaPlayer::unopened(output.into_image(), ImageResize::SceneSource);

        #[cfg(not(target_arch = "wasm32"))]
        if let MediaPlayerSource::Scene { path, content_hash } = source {
            // a placeholder has no thread: its state stays `VsLoading`
            let (command_sender, command_receiver) = mpsc::unbounded_channel();
            crate::ffmpeg::spawn_av_thread(
                ipfs.clone(),
                command_receiver,
                command_sender.downgrade(),
                player.image.is_some().then_some(frame_sender),
                state_sender,
                path,
                content_hash,
                &self.sounds,
            );
            player.commands = Some(command_sender);
        }

        #[cfg(target_arch = "wasm32")]
        {
            let url = match source {
                MediaPlayerSource::Scene { path, content_hash } => Some(
                    ipfs.content_url(&path, &content_hash)
                        .unwrap_or_else(|| path.clone()),
                ),
                MediaPlayerSource::Placeholder => None,
            };
            let (command_sender, command_receiver) = mpsc::unbounded_channel();
            player.reopen = Some(crate::html::spawn_av(
                command_receiver,
                frame_sender,
                state_sender,
                url,
                player.image.is_some(),
                spatial,
                player.image.as_ref(),
            ));
            player.commands = Some(command_sender);
        }

        player
    }
}

/// One media source. Dropping the player releases the source: the native decoder thread
/// leaves, the web element is dropped.
pub struct MediaPlayer {
    /// `None`: nothing listens (a native placeholder), and every command is accepted.
    commands: Option<mpsc::UnboundedSender<AVCommand>>,
    frames: mpsc::Receiver<VideoData>,
    state: watch::Receiver<VideoState>,
    image: Option<Handle<Image>>,
    resize: ImageResize,
    info: Option<VideoInfo>,
    current_time_seconds: Option<f64>,
    reopen: Option<watch::Receiver<MediaRetryStatus>>,
}

impl MediaPlayer {
    /// A player for a page `<video>` element the page registers under the returned id with
    /// [`crate::page::adopt_video_element`]; its frames are kept in `image` at their exact size.
    #[cfg(target_arch = "wasm32")]
    pub fn adopt(image: Handle<Image>) -> (MediaPlayer, crate::MediaId) {
        let (mut player, frame_sender, state_sender) =
            MediaPlayer::unopened(Some(image.clone()), ImageResize::ExactSize);
        let (command_sender, command_receiver) = mpsc::unbounded_channel();
        let id = crate::html::adopt_video(command_receiver, frame_sender, state_sender, &image);
        player.commands = Some(command_sender);
        (player, id)
    }

    /// A player no backend drives yet, and the ends a backend reports on.
    fn unopened(
        image: Option<Handle<Image>>,
        resize: ImageResize,
    ) -> (
        MediaPlayer,
        mpsc::Sender<VideoData>,
        watch::Sender<VideoState>,
    ) {
        let (frame_sender, frames) = mpsc::channel(10);
        let (state_sender, state) = watch::channel(VideoState::VsLoading);
        let player = MediaPlayer {
            commands: None,
            frames,
            state,
            image,
            resize,
            info: None,
            current_time_seconds: None,
            reopen: None,
        };
        (player, frame_sender, state_sender)
    }

    /// Sends `command` to the backend. To a gone backend [`AVCommand::Dispose`] is `Ok`, as it is
    /// already released, and so are the levels, which follow the user's steps: a backend ends by
    /// itself when its source fails.
    pub fn send(&self, command: AVCommand) -> Result<(), MediaPlayerClosed> {
        let Some(commands) = &self.commands else {
            return Ok(());
        };
        match commands.send(command) {
            Ok(())
            | Err(mpsc::error::SendError(
                AVCommand::Dispose | AVCommand::Volume(_) | AVCommand::Panning(_),
            )) => Ok(()),
            Err(_) => Err(MediaPlayerClosed),
        }
    }

    /// The source's playback state, to mark changes seen.
    pub fn state_mut(&mut self) -> &mut watch::Receiver<VideoState> {
        &mut self.state
    }

    /// The image the frames are kept in.
    pub fn video_image(&self) -> Option<&Handle<Image>> {
        self.image.as_ref()
    }

    /// The video's size, frame rate (0 where the backend does not report one) and length, once
    /// reported.
    pub fn video_info(&self) -> Option<&VideoInfo> {
        self.info.as_ref()
    }

    /// The time of the last frame that reached the image.
    pub fn current_time_seconds(&self) -> Option<f64> {
        self.current_time_seconds
    }

    /// The source's reopen state, where the backend reopens failed sources.
    pub fn reopen_status(&self) -> Option<MediaRetryStatus> {
        self.reopen.as_ref().map(|reopen| *reopen.borrow())
    }

    /// Takes what the backend reported since the last call: the video's size (applied to the
    /// image with [`MediaImageSizing::FollowSource`]) and the newest frame, kept in the image.
    pub fn update_image(
        &mut self,
        images: &mut Assets<Image>,
        sizing: MediaImageSizing,
    ) -> MediaImageUpdate {
        let mut update = MediaImageUpdate {
            image_resized: false,
            frame_arrived: false,
        };
        let mut newest_frame = None;
        while let Ok(data) = self.frames.try_recv() {
            match data {
                VideoData::Info(info) => {
                    if sizing == MediaImageSizing::FollowSource {
                        update.image_resized |= self.resize_image(images, &info);
                    }
                    self.info = Some(info);
                }
                VideoData::Frame(frame, time) => {
                    newest_frame = Some(frame);
                    self.current_time_seconds = Some(time);
                }
            }
        }
        let Some(frame) = newest_frame else {
            return update;
        };
        update.frame_arrived = true;
        // no pixels: the render world copied the frame into the gpu image itself
        if let Some(pixels) = frame.data()
            && let Some(image) = self.image.as_ref().and_then(|image| images.get_mut(image))
        {
            match &mut image.data {
                Some(data) => {
                    data.copy_from_slice(pixels);
                    image.transfer_priority = RenderAssetTransferPriority::Priority(-2);
                }
                None => image.data = Some(pixels.to_owned()),
            }
        }
        update
    }

    fn resize_image(&self, images: &mut Assets<Image>, info: &VideoInfo) -> bool {
        let Some(image) = self.image.as_ref().and_then(|image| images.get_mut(image)) else {
            return false;
        };
        let size = match self.resize {
            ImageResize::SceneSource => Extent3d {
                width: info.width.max(16),
                height: info.height.max(16),
                depth_or_array_layers: 1,
            },
            #[cfg(target_arch = "wasm32")]
            ImageResize::ExactSize => Extent3d {
                width: info.width,
                height: info.height,
                depth_or_array_layers: 1,
            },
        };
        if self.resize == ImageResize::SceneSource && image.texture_descriptor.size == size {
            return false;
        }
        image.data = None;
        image.texture_descriptor.size = size;
        if self.resize == ImageResize::SceneSource {
            image.transfer_priority = RenderAssetTransferPriority::Immediate;
        }
        true
    }

    /// Waits up to `timeout` for every native decoder thread spawned so far, returning whether
    /// all finished. A thread whose player is gone leaves promptly.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn join_all_threads(timeout: Duration) -> bool {
        crate::ffmpeg::join_av_threads(timeout)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use bevy::asset::io::memory::{Dir, MemoryAssetReader};
    use ipfs::IpfsIo;

    use super::*;

    /// A player no backend listens to.
    fn unheard() -> MediaPlayer {
        MediaPlayer::unopened(Some(Handle::default()), ImageResize::SceneSource).0
    }

    fn scene_player(image: Handle<Image>) -> (MediaPlayer, mpsc::Sender<VideoData>) {
        let (player, frames, _) = MediaPlayer::unopened(Some(image), ImageResize::SceneSource);
        (player, frames)
    }

    #[test]
    fn a_placeholder_accepts_every_command_and_stays_loading() {
        let mut app = App::new();
        app.add_plugins(crate::MediaPlayerPlugin);
        let ipfs = IpfsResource {
            inner: Arc::new(IpfsIo::new(
                false,
                Box::new(MemoryAssetReader {
                    root: Dir::default(),
                }),
                None,
                Default::default(),
                1,
                mpsc::unbounded_channel().0,
            )),
        };
        let player = app.world().resource::<MediaPlayerSpawner>().spawn(
            &ipfs,
            MediaPlayerSource::Placeholder,
            MediaPlayerOutput::AudioAndVideo {
                image: Handle::default(),
            },
        );
        for command in [
            AVCommand::Play,
            AVCommand::Pause,
            AVCommand::Repeat(true),
            AVCommand::Seek(2.0),
            AVCommand::Volume(0.5),
            AVCommand::Panning(Some(0.5)),
            AVCommand::Dispose,
        ] {
            assert_eq!(player.send(command), Ok(()));
        }
        assert_eq!(*player.state.borrow(), VideoState::VsLoading);
    }

    #[test]
    fn dropping_a_player_closes_its_backend() {
        let mut player = unheard();
        let (sender, mut receiver) = mpsc::unbounded_channel();
        player.commands = Some(sender);
        drop(player);
        assert!(matches!(
            receiver.try_recv(),
            Err(mpsc::error::TryRecvError::Disconnected)
        ));
    }

    #[test]
    fn a_gone_backend_refuses_commands_but_disposal_and_levels() {
        let mut player = unheard();
        let (sender, mut receiver) = mpsc::unbounded_channel();
        player.commands = Some(sender);
        assert_eq!(player.send(AVCommand::Play), Ok(()));
        assert!(matches!(receiver.try_recv().unwrap(), AVCommand::Play));
        drop(receiver);
        assert_eq!(player.send(AVCommand::Pause), Err(MediaPlayerClosed));
        for command in [
            AVCommand::Volume(0.5),
            AVCommand::Panning(Some(0.5)),
            AVCommand::Panning(None),
            AVCommand::Dispose,
        ] {
            assert_eq!(player.send(command), Ok(()));
        }
    }

    #[test]
    fn a_reported_size_resizes_a_scene_image_once_and_at_least_sixteen() {
        let mut images = Assets::<Image>::default();
        let image = images.add(Image::default());
        let (mut player, sender) = scene_player(image.clone());
        let info = || VideoInfo {
            width: 8,
            height: 32,
            rate: 30.0,
            length: 4.0,
        };

        sender.try_send(VideoData::Info(info())).unwrap();
        let update = player.update_image(&mut images, MediaImageSizing::FollowSource);
        assert!(update.image_resized);
        assert!(!update.frame_arrived);
        let size = images.get(&image).unwrap().texture_descriptor.size;
        assert_eq!((size.width, size.height), (16, 32));
        assert_eq!(player.video_info().map(|info| info.length), Some(4.0));

        sender.try_send(VideoData::Info(info())).unwrap();
        let update = player.update_image(&mut images, MediaImageSizing::FollowSource);
        assert!(!update.image_resized);
    }

    #[test]
    fn a_kept_size_records_the_info_but_leaves_the_image() {
        let mut images = Assets::<Image>::default();
        let image = images.add(Image::default());
        let before = images.get(&image).unwrap().texture_descriptor.size;
        let (mut player, sender) = scene_player(image.clone());
        sender
            .try_send(VideoData::Info(VideoInfo {
                width: 640,
                height: 360,
                rate: 0.0,
                length: 1.0,
            }))
            .unwrap();

        let update = player.update_image(&mut images, MediaImageSizing::KeepCurrentSize);

        assert!(!update.image_resized);
        assert_eq!(images.get(&image).unwrap().texture_descriptor.size, before);
        assert!(player.video_info().is_some());
    }
}
