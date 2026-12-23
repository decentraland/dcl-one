//! The self-preview session for the HUD: the launch lists are checked once at launch
//! ([`from_launch`]), `GetSelfPreview` answers them, and `--force-open-backpack` opens the Backpack
//! once the player first stands in the world with nothing over it. Builder collections register
//! through [`builder`].

mod builder;

use bevy::{asset::UntypedAssetLoadFailedEvent, prelude::*};
use bevy_console::ConsoleCommand;
use builder::PreviewCollections;
use collectibles::{
    emotes::EmoteUrn,
    wearables::{Wearable, WearableUrn},
    Collectibles,
};
use common::{self_preview::SelfPreview, sets::SceneSets};
use comms::profile::{outfits::OutfitsState, CurrentUserProfile};
use console::{AddDebugSection, DebugSection, DoAddConsoleCommand};
use input_manager::SystemActionStreams;
use ipfs::IpfsResource;
use scene_runner::{
    initialize_scene::{LiveScenes, PortableScenes, SceneLoadRetry},
    HudFocus, HudFullscreen,
};
use serde_json::json;
use system_bridge::SystemApi;
use wallet::Wallet;

use crate::{
    explorer_ui::{track_explorer_ui, ExplorerUiState},
    smart_wearables::SmartWearables,
};

pub(crate) struct SelfPreviewPlugin;

impl Plugin for SelfPreviewPlugin {
    fn build(&self, app: &mut App) {
        // the offline renderers run without comms' profile plugin, which the session gates
        app.init_resource::<SelfPreview>()
            .init_resource::<OutfitsState>()
            .init_resource::<PreviewCollections>()
            .init_resource::<builder::EventSenders>()
            .add_console_command::<SelfPreviewStateCommand, _>(self_preview_state)
            .add_console_command::<SelfPreviewCommand, _>(self_preview_command)
            .add_debug_section(DebugSection {
                title: "Self preview",
                query: "/self_preview_state",
                fields: &[
                    ("Session active", "active"),
                    ("Builder collections", "builderCollections"),
                    ("Registered collections (id / state / items)", "collections"),
                    ("Grant seconds left (per collection)", "grantSecondsLeft"),
                    ("Builder clock offset (seconds)", "clockOffset"),
                    ("File host", "fileHost"),
                    ("Registered items (wearables / emotes)", "registeredItems"),
                    ("Draft updates applied", "draftUpdates"),
                    ("Private reads (ok / denied)", "privateReads"),
                    ("Preview wearable URNs", "wearables"),
                    ("Preview emote URNs", "emotes"),
                    ("Skipped launch values", "skipped"),
                    (
                        "Backpack opened at landing (asked / sent)",
                        "forceOpenBackpack",
                    ),
                    ("Profile edits kept local", "localEdits"),
                    ("Outfit saves refused", "refusedOutfits"),
                ],
                actions: &[("Sign grants again now", "/self_preview renew")],
                inputs: &[],
            })
            .add_systems(
                Update,
                (
                    answer_self_preview,
                    // only on a HUD report: until the first one, the resources' defaults read as
                    // a world shown with nothing over it
                    force_open_backpack
                        .run_if(
                            resource_exists::<ForceOpenBackpack>
                                .and(resource_changed::<HudFullscreen>),
                        )
                        .in_set(SceneSets::RestrictedActions)
                        .after(track_explorer_ui),
                    // a headless server shows no collectibles, so it registers no draft and signs nothing
                    (
                        builder::note_failed_scenes
                            .run_if(
                                resource_exists::<SmartWearables>
                                    .and(resource_exists::<SceneLoadRetry>)
                                    .and(resource_exists::<LiveScenes>)
                                    .and(resource_exists::<PortableScenes>),
                            )
                            .before(builder::set_preview_collection),
                        builder::note_failed_reads
                            .run_if(resource_exists::<Events<UntypedAssetLoadFailedEvent>>)
                            .before(builder::set_preview_collection),
                        builder::set_preview_collection,
                        builder::drive_grants,
                        builder::answer_thumbnails,
                    )
                        .in_set(SceneSets::RestrictedActions)
                        .run_if(resource_exists::<Collectibles<Wearable>>),
                ),
            );
    }
}

/// `--force-open-backpack`: inserted at launch, spent on the first landing.
#[derive(Resource, Default)]
pub struct ForceOpenBackpack {
    sent: bool,
}

/// The session from the launch options, with a warning for each value left out. Both lists take any
/// item URN: the form does not tell a wearable from an emote.
pub fn from_launch(
    collections: Option<&str>,
    wearables: Option<&str>,
    emotes: Option<&str>,
) -> (SelfPreview, Vec<String>) {
    common::self_preview::parse(
        collections,
        wearables,
        emotes,
        &|urn| {
            safe_urn(urn)
                .then(|| WearableUrn::new_quiet(urn).ok())
                .flatten()
                .map(|u| u.as_str().to_owned())
        },
        &|urn| {
            safe_urn(urn)
                .then(|| EmoteUrn::new_quiet(urn).ok())
                .flatten()
                .map(|u| u.as_str().to_owned())
        },
    )
}

/// A `urn:` value whose segments hold only URN-safe characters, so it can reach a catalyst query
/// as given. The collection parsers take any other value as an id of an unknown source.
fn safe_urn(value: &str) -> bool {
    let Some((scheme, rest)) = value.split_once(':') else {
        return false;
    };
    scheme.eq_ignore_ascii_case("urn")
        && rest.split(':').all(|segment| {
            !segment.is_empty()
                && segment
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        })
}

fn answer_self_preview(mut events: EventReader<SystemApi>, preview: Res<SelfPreview>) {
    for event in events.read() {
        if let SystemApi::GetSelfPreview(sender) = event {
            let mut options = preview.0.clone();
            options.builder_trusted = !options.builder_collections.is_empty()
                && builder::signs_for(&builder::builder_api(), platform::page_origin().as_deref());
            sender.send(options);
        }
    }
}

fn force_open_backpack(
    mut force: ResMut<ForceOpenBackpack>,
    mut explorer_ui: ResMut<ExplorerUiState>,
    streams: Res<SystemActionStreams>,
    fullscreen: Res<HudFullscreen>,
    focus: Res<HudFocus>,
    time: Res<Time>,
) {
    if !force.sent && !fullscreen.0 && !focus.0 {
        force.sent = explorer_ui.open_backpack(&streams, time.elapsed_secs());
    }
}

/// The session's self-preview state, as JSON. No URL or token is in it.
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/self_preview_state")]
struct SelfPreviewStateCommand;

fn self_preview_state(
    mut input: ConsoleCommand<SelfPreviewStateCommand>,
    preview: Res<SelfPreview>,
    collections: Res<PreviewCollections>,
    ipfs: Res<IpfsResource>,
    force: Option<Res<ForceOpenBackpack>>,
    profile: Res<CurrentUserProfile>,
    outfits: Res<OutfitsState>,
) {
    let Some(Ok(_)) = input.take() else {
        return;
    };
    let reads = ipfs.private_reads();
    let mut reply = json!({
        "active": preview.active,
        "builderCollections": preview.builder_collections.len(),
        "wearables": preview.wearables.as_ref().map_or(0, Vec::len),
        "emotes": preview.emotes.as_ref().map_or(0, Vec::len),
        "skipped": preview.skipped.len(),
        "registeredItems": builder::registered_items(&collections),
        "privateReads": [reads.ok, reads.denied],
        "forceOpenBackpack": [force.is_some(), force.as_deref().is_some_and(|f| f.sent)],
        "localEdits": profile.local_edits,
        "refusedOutfits": outfits.refused,
    });
    builder::diagnostics(
        &collections,
        &preview,
        reply.as_object_mut().expect("an object"),
    );
    input.reply_ok(reply.to_string());
}

/// Self-preview actions for testers: `renew` signs every granted collection's read grant again
/// now.
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/self_preview")]
struct SelfPreviewCommand {
    #[command(subcommand)]
    action: SelfPreviewAction,
}

#[derive(clap::Subcommand)]
enum SelfPreviewAction {
    Renew,
}

fn self_preview_command(
    mut input: ConsoleCommand<SelfPreviewCommand>,
    mut collections: ResMut<PreviewCollections>,
    wallet: Res<Wallet>,
    ipfs: Res<IpfsResource>,
) {
    let Some(Ok(command)) = input.take() else {
        return;
    };
    match command.action {
        SelfPreviewAction::Renew => {
            let renewing = builder::renew_now(&mut collections, &wallet, &ipfs);
            if renewing == 0 {
                input.reply_failed("no registered collection has a read grant");
                return;
            }
            input.reply_ok(json!({ "renewing": renewing }).to_string());
        }
    }
}

/// An ipfs layer with no server behind it.
#[cfg(test)]
pub(crate) fn test_ipfs() -> IpfsResource {
    use bevy::asset::io::memory::{Dir, MemoryAssetReader};
    IpfsResource {
        inner: std::sync::Arc::new(ipfs::IpfsIo::new(
            false,
            Box::new(MemoryAssetReader {
                root: Dir::default(),
            }),
            None,
            Default::default(),
            1,
            tokio::sync::mpsc::unbounded_channel().0,
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use common::rpc::RpcResultSender;
    use system_bridge::SelfPreviewOptions;

    fn answer(preview: SelfPreview) -> SelfPreviewOptions {
        let mut app = App::new();
        app.add_event::<SystemApi>()
            .insert_resource(preview)
            .add_systems(Update, answer_self_preview);
        let (sender, mut receiver) = RpcResultSender::channel();
        app.world_mut()
            .send_event(SystemApi::GetSelfPreview(sender));
        app.update();
        receiver.poll_once().unwrap().unwrap()
    }

    #[test]
    fn the_answer_says_whether_the_builder_may_get_signed_requests() {
        let (preview, _) = from_launch(Some("0f5e3c8a-1b2c-4d5e-8f90-a1b2c3d4e5f6"), None, None);
        // Decentraland's own builder, with no page
        assert!(answer(preview).builder_trusted);
        assert!(!answer(SelfPreview::default()).builder_trusted);
    }

    #[test]
    fn launch_urns_are_checked_once_and_normalised() {
        let (preview, warnings) = from_launch(
            Some("bad-collection"),
            Some("urn:decentraland:matic:collections-v2:0xABC:0,builder-item-uuid"),
            Some("urn:decentraland:off-chain:base-emotes:wave,urn:decentraland:nowhere"),
        );
        assert_eq!(warnings.len(), 3);
        let options = answer(preview);
        assert!(options.active);
        assert_eq!(
            options.wearables.unwrap(),
            ["urn:decentraland:matic:collections-v2:0xabc:0"]
        );
        assert_eq!(
            options.emotes.unwrap(),
            ["urn:decentraland:off-chain:base-emotes:wave"]
        );
        assert_eq!(
            options.skipped,
            [
                "bad-collection",
                "builder-item-uuid",
                "urn:decentraland:nowhere"
            ]
        );
    }

    #[test]
    fn a_session_of_invalid_urns_alone_is_answered_active() {
        let (preview, _) = from_launch(None, Some("x,urn:decentraland:nowhere"), None);
        let options = answer(preview);
        assert!(
            options.active,
            "the session saves nothing, so the HUD must say so"
        );
        assert_eq!(options.wearables, Some(vec![]));
        assert_eq!(options.skipped.len(), 2);
    }

    #[test]
    fn a_value_that_is_not_a_safe_urn_is_skipped() {
        let (preview, warnings) = from_launch(
            None,
            Some("urn:decentraland:off-chain:base-avatars:eyebrows_00&x=1,urn:decentraland:matic:collections-v2:0xabc:0#frag"),
            Some("garbage,urn,urn:decentraland:off-chain:base-emotes:wave"),
        );
        assert_eq!(preview.wearables, Some(vec![]));
        assert_eq!(
            preview.emotes.as_deref().unwrap(),
            ["urn:decentraland:off-chain:base-emotes:wave"]
        );
        assert_eq!(preview.skipped.len(), 4);
        assert_eq!(warnings.len(), 4);
        assert!(preview.skipped.contains(&"garbage".to_owned()));
        assert!(preview.skipped.contains(&"urn".to_owned()));
    }

    #[test]
    fn get_self_preview_answers_inactive_outside_a_session() {
        let options = answer(SelfPreview::default());
        assert_eq!(options, SelfPreviewOptions::default());
        assert!(!options.active);
    }
}
