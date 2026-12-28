use bevy::prelude::*;
use common::util::ReportErr;
use ipfs::IpfsResource;
use media_player::{AVCommand, MediaPlayerOutput, MediaPlayerSource, MediaPlayerSpawner};

use crate::{AVPlayer, AVSinks};

/// Opens `source` (a content file of the entity `hash`, or an http(s) url) on the media player,
/// keeping its video in `image`.
pub fn av_sinks<T: AVPlayer>(
    players: &MediaPlayerSpawner,
    ipfs: IpfsResource,
    source: String,
    hash: String,
    image: Option<Handle<Image>>,
    playing: bool,
    repeat: bool,
) -> AVSinks<T> {
    let player = players.spawn(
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
pub fn noop_sinks<T: AVPlayer>(
    players: &MediaPlayerSpawner,
    ipfs: &IpfsResource,
    image: Option<Handle<Image>>,
) -> AVSinks<T> {
    AVSinks::new(players.spawn(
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
