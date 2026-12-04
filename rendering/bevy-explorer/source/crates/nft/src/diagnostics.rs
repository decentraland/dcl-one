//! The NFT frames section of the runtime debug panel: what each NFT's `image_url` turned out
//! to hold, and the animation and video budgets.

use av::{EngineVideo, ShouldBePlaying, VideoPlayer, MAX_ENGINE_VIDEOS};
use bevy::prelude::*;
use bevy_console::ConsoleCommand;
use console::{AddDebugSection, DebugSection, DoAddConsoleCommand};
use serde_json::json;

use crate::{
    media::{AnimationBudget, ANIMATION_TOTAL_BUDGET},
    NftAnimation, NftAnimationShownStill, NftLoading, NftProbe, NftStill, NftVideo,
};

pub(crate) struct NftDiagnosticsPlugin;

impl Plugin for NftDiagnosticsPlugin {
    fn build(&self, app: &mut App) {
        app.add_console_command::<NftMediaState, _>(nft_media_state)
            .add_debug_section(DebugSection {
                title: "NFT frames",
                query: "/nft_media",
                fields: &[
                    ("Loading metadata", "loading"),
                    ("Asking the media type", "probing"),
                    ("Still images", "images"),
                    ("Animated GIFs and WebPs", "animated"),
                    (
                        "Animations shown still (past the total budget)",
                        "stillAnimations",
                    ),
                    ("Videos", "videos"),
                    ("Videos (playing / cap)", "videosPlaying"),
                    (
                        "Animation frame memory, MiB (held / budget)",
                        "animationMemoryMiB",
                    ),
                ],
                actions: &[],
                inputs: &[],
            });
    }
}

/// Count the scenes' NFT frames by what their media turned out to be.
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/nft_media")]
struct NftMediaState;

fn nft_media_state(
    mut cmd: ConsoleCommand<NftMediaState>,
    loading: Query<(), With<NftLoading>>,
    probing: Query<(), With<NftProbe>>,
    stills: Query<(), With<NftStill>>,
    animated: Query<(), With<NftAnimation>>,
    shown_still: Query<(), With<NftAnimationShownStill>>,
    videos: Query<Has<ShouldBePlaying<VideoPlayer>>, (With<NftVideo>, With<EngineVideo>)>,
    budget: Res<AnimationBudget>,
) {
    let Some(Ok(_)) = cmd.take() else { return };
    let playing = videos.iter().filter(|playing| *playing).count();
    let mib = |bytes: usize| (bytes as f64 / (1024.0 * 1024.0) * 10.0).round() / 10.0;
    cmd.reply_ok(
        json!({
            "loading": loading.iter().count(),
            "probing": probing.iter().count(),
            "images": stills.iter().count(),
            "animated": animated.iter().count(),
            "stillAnimations": shown_still.iter().count(),
            "videos": videos.iter().count(),
            "videosPlaying": [playing, MAX_ENGINE_VIDEOS],
            "animationMemoryMiB": [mib(budget.held()), mib(ANIMATION_TOTAL_BUDGET)],
        })
        .to_string(),
    );
}
