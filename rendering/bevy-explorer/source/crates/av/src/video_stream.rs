use bevy::prelude::*;
use common::util::ReportErr;
use dcl_component::proto_components::sdk::components::VideoState;
use ipfs::IpfsResource;
use media_player::{AVCommand, VideoData};

use crate::{AVPlayer, AVSinks};

pub struct VideoSink {
    pub source: String,
    pub video_receiver: tokio::sync::mpsc::Receiver<VideoData>,
    pub image: Handle<Image>,
    pub current_time: f64,
    pub length: Option<f64>,
    /// The image changed size and the materials on it must rebind.
    pub resized: bool,
}

impl VideoSink {
    fn new(
        source: String,
        video_receiver: tokio::sync::mpsc::Receiver<VideoData>,
        image: Handle<Image>,
    ) -> Self {
        Self {
            source,
            video_receiver,
            image,
            current_time: -1.0,
            length: None,
            resized: false,
        }
    }
}

/// Opens `source` on the platform's av backend, rendering video into `image`.
pub fn av_sinks<T: AVPlayer>(
    ipfs: IpfsResource,
    source: String,
    hash: String,
    image: Option<Handle<Image>>,
    playing: bool,
    repeat: bool,
) -> AVSinks<T> {
    let (command_sender, command_receiver) = tokio::sync::mpsc::unbounded_channel();
    let (video_sender, video_receiver) = tokio::sync::mpsc::channel(10);
    let (state_sender, state_receiver) = tokio::sync::watch::channel(VideoState::VsLoading);

    #[cfg(all(feature = "media-player", not(target_arch = "wasm32")))]
    media_player::spawn_av_thread(
        ipfs,
        command_receiver,
        command_sender.downgrade(),
        T::HAS_VIDEO.then_some(video_sender),
        state_sender,
        source.clone(),
        hash,
    );
    #[cfg(all(feature = "media-player", target_arch = "wasm32"))]
    let retry = {
        let url = ipfs
            .content_url(&source, &hash)
            .unwrap_or_else(|| source.clone());
        media_player::spawn_av(
            command_receiver,
            video_sender,
            state_sender,
            Some(url),
            T::HAS_VIDEO,
            image.as_ref(),
        )
    };

    if playing {
        command_sender.send(AVCommand::Play).report();
    }
    command_sender.send(AVCommand::Repeat(repeat)).report();

    AVSinks {
        video: image
            .filter(|_| T::HAS_VIDEO)
            .map(|image| VideoSink::new(source, video_receiver, image)),
        command_sender: Some(command_sender),
        rate: None,
        state: state_receiver,
        sent_event: 0.,
        sent_volume: None,
        sent_state: VideoState::VsNone,
        #[cfg(all(feature = "media-player", target_arch = "wasm32"))]
        retry,
        _phantom: Default::default(),
    }
}

/// Sinks that never play: an empty source.
pub fn noop_sinks<T: AVPlayer>(source: String, image: Option<Handle<Image>>) -> AVSinks<T> {
    #[cfg(all(feature = "media-player", target_arch = "wasm32"))]
    let (command_sender, command_receiver) = tokio::sync::mpsc::unbounded_channel();
    let (video_sender, video_receiver) = tokio::sync::mpsc::channel(10);
    let (state_sender, state_receiver) = tokio::sync::watch::channel(VideoState::VsLoading);

    #[cfg(all(feature = "media-player", not(target_arch = "wasm32")))]
    drop(video_sender);
    #[cfg(all(feature = "media-player", target_arch = "wasm32"))]
    let retry = media_player::spawn_av(
        command_receiver,
        video_sender,
        state_sender,
        None,
        T::HAS_VIDEO,
        image.as_ref(),
    );
    #[cfg(not(all(feature = "media-player", target_arch = "wasm32")))]
    drop(state_sender);

    AVSinks {
        video: image.map(|image| VideoSink::new(source, video_receiver, image)),
        #[cfg(all(feature = "media-player", not(target_arch = "wasm32")))]
        command_sender: None,
        #[cfg(all(feature = "media-player", target_arch = "wasm32"))]
        command_sender: Some(command_sender),
        rate: None,
        state: state_receiver,
        sent_event: 0.,
        sent_volume: None,
        sent_state: VideoState::VsNone,
        #[cfg(all(feature = "media-player", target_arch = "wasm32"))]
        retry,
        _phantom: Default::default(),
    }
}

#[cfg(all(test, feature = "media-player", not(target_arch = "wasm32")))]
mod tests {
    use super::*;
    use crate::VideoPlayer;

    #[test]
    fn an_empty_native_source_accepts_configuration_and_disposal() {
        let sinks = noop_sinks::<VideoPlayer>(String::new(), Some(Handle::default()));
        assert!(sinks.video.is_some());
        for command in [
            AVCommand::Play,
            AVCommand::Pause,
            AVCommand::Repeat(true),
            AVCommand::Seek(2.0),
            AVCommand::Volume(0.5),
            AVCommand::Dispose,
        ] {
            sinks.send_command(command).unwrap();
        }
    }

    #[test]
    fn a_closed_real_backend_still_reports_failed_commands() {
        let mut sinks = noop_sinks::<VideoPlayer>(String::new(), None);
        let (sender, mut receiver) = tokio::sync::mpsc::unbounded_channel();
        sinks.command_sender = Some(sender);
        sinks.send_command(AVCommand::Play).unwrap();
        assert!(matches!(receiver.try_recv().unwrap(), AVCommand::Play));
        drop(receiver);
        assert!(sinks.send_command(AVCommand::Pause).is_err());
        sinks.send_command(AVCommand::Dispose).unwrap();
    }
}
