use bevy::prelude::*;
use common::util::ReportErr;
use ipfs::IpfsResource;
use media_player::{AVCommand, MediaPlayer, MediaPlayerOutput, MediaPlayerSource};

use crate::{AVPlayer, AVSinks};

/// Opens `source` (a content file of the entity `hash`, or an http(s) url) on the media player,
/// keeping its video in `image`.
pub fn av_sinks<T: AVPlayer>(
    ipfs: IpfsResource,
    source: String,
    hash: String,
    image: Option<Handle<Image>>,
    playing: bool,
    repeat: bool,
) -> AVSinks<T> {
    let player = MediaPlayer::spawn(
        &ipfs,
        MediaPlayerSource::Scene {
            path: source,
            content_hash: hash,
        },
        player_output::<T>(image),
    );
    if playing {
        player.send(AVCommand::Play).report();
    }
    player.send(AVCommand::Repeat(repeat)).report();
    AVSinks::new(player)
}

/// Sinks that never play: an empty source.
pub fn noop_sinks<T: AVPlayer>(ipfs: &IpfsResource, image: Option<Handle<Image>>) -> AVSinks<T> {
    AVSinks::new(MediaPlayer::spawn(
        ipfs,
        MediaPlayerSource::Placeholder,
        player_output::<T>(image),
    ))
}

fn player_output<T: AVPlayer>(image: Option<Handle<Image>>) -> MediaPlayerOutput {
    match image.filter(|_| T::HAS_VIDEO) {
        Some(image) => MediaPlayerOutput::AudioAndVideo { image },
        None => MediaPlayerOutput::AudioOnly,
    }
}

/// Sinks whose player a test drives through the returned probe.
#[cfg(test)]
pub(crate) fn probe_sinks<T: AVPlayer>(
    image: Option<Handle<Image>>,
) -> (AVSinks<T>, media_player::MediaPlayerProbe) {
    let (player, probe) = media_player::MediaPlayerProbe::player(player_output::<T>(image));
    (AVSinks::new(player), probe)
}
