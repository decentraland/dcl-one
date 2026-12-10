use std::f32::consts::TAU;

use alloy_core::primitives::Address;
use bevy::{image::ImageLoaderSettings, prelude::*};
use bevy_dui::{DuiEntities, DuiEntityCommandsExt, DuiProps};
use common::{
    rpc::RpcStreamSender,
    structs::{CurrentRealm, PrimaryUser, WorldHold, ZOrder},
    util::TryPushChildrenEx,
};
use scene_runner::{
    renderer_context::{
        RendererSceneContext, SCENE_NOT_RESPONDING_DISPLAY_AFTER, SCENE_NOT_RESPONDING_TIMEOUT,
    },
    update_world::gltf_container::GltfLoadingCount,
    ContainingScene, OutOfWorld,
};
use system_bridge::{NativeUi, SceneLoadingUi, SystemApi};
use ui_core::ui_actions::{Click, EventDefaultExt};
use wallet::Wallet;

use crate::change_realm::ChangeRealmDialog;

/// Extracts scene loading info: (title, pending_assets_count)
fn get_scene_loading_info(
    player: Entity,
    now: f64,
    containing_scene: &ContainingScene,
    scenes: &Query<(&RendererSceneContext, Option<&GltfLoadingCount>)>,
) -> (String, Option<u32>) {
    let scene = containing_scene
        .get_parcel_oow(player)
        .and_then(|scene| scenes.get(scene).ok());

    let mut title = scene
        .map(|(context, _)| context.title.clone())
        .unwrap_or_else(|| "Scene".to_owned());

    let pending_assets = scene.and_then(|(_, gltf_count)| gltf_count.map(|c| c.0 as u32));

    // Assets are loaded (nothing pending) but a tick has been in-flight for a while: the scene
    // script is stalling. Surface a countdown to the not-responding timeout, after which
    // handle_out_of_world lets the player into the world.
    if let Some((context, _)) = scene {
        let in_flight_for = (now - context.last_sent) as f32;
        if pending_assets.unwrap_or(0) == 0
            && context.in_flight()
            && in_flight_for >= SCENE_NOT_RESPONDING_DISPLAY_AFTER.as_secs_f32()
        {
            let remaining = (SCENE_NOT_RESPONDING_TIMEOUT.as_secs_f32() - in_flight_for).max(0.0);
            title = format!(
                "{title} (not responding... timeout in {} seconds)",
                remaining.ceil() as u32
            );
        }
    }

    (title, pending_assets)
}

/// Latest `SceneLoadingUi` snapshot computed from engine state. Both the `GetSceneLoadingUiStream`
/// RPC (consumed by `bridge-scene`) and direct web page telemetry (`src/web.rs`) read this resource
/// so they always report the exact same transitions.
#[derive(Resource, Default, Clone, Debug, PartialEq)]
pub struct CurrentSceneLoadingUi(pub Option<SceneLoadingUi>);

/// Whether the local player is ready (`wallet.address().is_some()` with a live `PrimaryUser`),
/// storing the active address so logout resets and in-place account switches are distinguishable.
#[derive(Resource, Default, Clone, Debug, PartialEq, Eq)]
pub struct CurrentPlayerReady(pub Option<Address>);

pub struct OowUiPlugin;

impl Plugin for OowUiPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<CurrentSceneLoadingUi>();
        app.init_resource::<CurrentPlayerReady>();
        if app.world().resource::<NativeUi>().loading_scene {
            app.add_systems(
                Update,
                update_loading_scene_dialog.run_if(not(resource_exists::<WorldHold>)),
            );
        } else {
            app.add_systems(
                Update,
                update_loading_backdrop.run_if(not(resource_exists::<WorldHold>)),
            );
        }
        app.add_systems(Update, animate_logo_pulse).add_systems(
            PostUpdate,
            (
                update_scene_loading_ui,
                update_player_ready,
                pipe_scene_loading_ui_stream,
            )
                .chain()
                .in_set(common::sets::PostUpdateSets::LoadingUi),
        );
    }
}

fn update_loading_scene_dialog(
    mut commands: Commands,
    time: Res<Time>,
    wallet: Res<Wallet>,
    oow: Query<&OutOfWorld>,
    mut last_count: Local<usize>,
    mut dialog: Local<Option<Entity>>,
    dui: Res<bevy_dui::DuiRegistry>,
    player: Query<Entity, With<PrimaryUser>>,
    containing_scene: ContainingScene,
    scenes: Query<(&RendererSceneContext, Option<&GltfLoadingCount>)>,
    template: Query<&DuiEntities>,
    mut text: Query<&mut Text>,
) {
    if wallet.address().is_none() || oow.is_empty() {
        if let Some(ent) = dialog.take() {
            commands.entity(ent).despawn();
        }
        *last_count = 0;
        return;
    }

    let Ok(player) = player.single() else {
        return;
    };

    let (title_text, pending_assets) =
        get_scene_loading_info(player, time.elapsed_secs_f64(), &containing_scene, &scenes);
    let state_text = pending_assets
        .map(|count| format!("{} assets", count))
        .unwrap_or_else(|| "assets".to_owned());

    match dialog.as_ref() {
        Some(ent) => {
            let Ok(components) = template.get(*ent) else {
                warn!("no components?!");
                return;
            };
            if let Some(mut title) = components
                .get_named("title")
                .and_then(|c| text.get_mut(c).ok())
            {
                title.0 = title_text;
            }
            if let Some(mut state) = components
                .get_named("load-state")
                .and_then(|c| text.get_mut(c).ok())
            {
                state.0 = state_text;
            }
        }
        None => {
            let ent = commands
                .spawn(ZOrder::SceneLoadingDialog.default())
                .apply_template(
                    &dui,
                    "out-of-world",
                    DuiProps::new()
                        .with_prop("title", title_text)
                        .with_prop("load-state", state_text)
                        .with_prop("cancel", ChangeRealmDialog::send_default_on::<Click>()),
                )
                .unwrap()
                .root;
            *dialog = Some(ent);
        }
    }
}

#[derive(Component)]
struct LogoPulse;

fn animate_logo_pulse(mut logos: Query<&mut ImageNode, With<LogoPulse>>, time: Res<Time>) {
    for mut img in logos.iter_mut() {
        // ping-pong opacity 0.5..1.0 over 1 second
        let alpha = (0.75 + 0.25 * (time.elapsed_secs_f64() * TAU as f64).sin()) as f32;
        img.color = img.color.with_alpha(alpha);
    }
}

fn update_loading_backdrop(
    mut commands: Commands,
    oow: Query<&OutOfWorld>,
    mut dialog: Local<Option<Entity>>,
    asset_server: Res<AssetServer>,
) {
    match (oow.is_empty(), dialog.is_some()) {
        (true, true) => {
            // in world, dialog is showing, remove it
            commands.entity(dialog.take().unwrap()).despawn();
        }
        (false, false) => {
            // not in world, dialog is not showing, show it
            let ent = commands
                .spawn((
                    Node {
                        position_type: PositionType::Absolute,
                        width: Val::Percent(100.0),
                        height: Val::Percent(100.0),
                        ..Default::default()
                    },
                    BackgroundColor(Color::srgb(0.45, 0.15, 0.55)),
                    ZOrder::OutOfWorldBackdrop.default(),
                ))
                .try_with_children(|parent| {
                    // gradient background
                    parent.spawn((
                        Node {
                            position_type: PositionType::Absolute,
                            width: Val::Percent(100.0),
                            height: Val::Percent(100.0),
                            ..Default::default()
                        },
                        ImageNode::new(
                            asset_server.load_with_settings::<Image, ImageLoaderSettings>(
                                "embedded://images/gradient-background.png",
                                |s| {
                                    s.transfer_priority =
                                        bevy::asset::RenderAssetTransferPriority::Immediate;
                                },
                            ),
                        ),
                    ));
                    // centered logo
                    parent
                        .spawn((Node {
                            position_type: PositionType::Absolute,
                            width: Val::Percent(100.0),
                            height: Val::Percent(100.0),
                            justify_content: JustifyContent::Center,
                            align_items: AlignItems::Center,
                            ..Default::default()
                        },))
                        .with_child((
                            Node {
                                width: Val::Vh(10.0),
                                height: Val::Vh(10.0),
                                ..Default::default()
                            },
                            ImageNode::new(
                                asset_server.load_with_settings::<Image, ImageLoaderSettings>(
                                    "embedded://images/logo.png",
                                    |s| {
                                        s.transfer_priority =
                                            bevy::asset::RenderAssetTransferPriority::Immediate;
                                    },
                                ),
                            ),
                            LogoPulse,
                        ));
                })
                .id();
            *dialog = Some(ent);
        }
        _ => (),
    }
}

fn update_scene_loading_ui(
    time: Res<Time>,
    wallet: Res<Wallet>,
    oow: Query<&OutOfWorld>,
    player: Query<Entity, With<PrimaryUser>>,
    containing_scene: ContainingScene,
    scenes: Query<(&RendererSceneContext, Option<&GltfLoadingCount>)>,
    current_realm: Res<CurrentRealm>,
    world_hold: Option<Res<WorldHold>>,
    mut state: ResMut<CurrentSceneLoadingUi>,
) {
    // held for a lobby, the player waits out-of-world but nothing is loading
    let visible = wallet.address().is_some() && !oow.is_empty() && world_hold.is_none();

    let current_state = if let (true, Ok(player)) = (visible, player.single()) {
        let (title, pending_assets) =
            get_scene_loading_info(player, time.elapsed_secs_f64(), &containing_scene, &scenes);
        SceneLoadingUi {
            visible: true,
            realm_connected: current_realm.connected,
            title,
            pending_assets,
        }
    } else {
        SceneLoadingUi {
            visible: false,
            realm_connected: current_realm.connected,
            title: String::new(),
            pending_assets: None,
        }
    };

    state.set_if_neq(CurrentSceneLoadingUi(Some(current_state)));
}

fn update_player_ready(
    wallet: Res<Wallet>,
    player: Query<Entity, With<PrimaryUser>>,
    mut ready: ResMut<CurrentPlayerReady>,
) {
    let current = (!player.is_empty()).then(|| wallet.address()).flatten();
    ready.set_if_neq(CurrentPlayerReady(current));
}

fn pipe_scene_loading_ui_stream(
    mut requests: EventReader<SystemApi>,
    state: Res<CurrentSceneLoadingUi>,
    world_hold: Option<Res<WorldHold>>,
    mut was_held: Local<bool>,
    mut senders: Local<Vec<RpcStreamSender<SceneLoadingUi>>>,
    mut last_state: Local<Option<SceneLoadingUi>>,
) {
    let held = world_hold.is_some();
    if *was_held && !held {
        *last_state = None;
    }
    *was_held = held;
    let mut new_senders = Vec::new();
    for ev in requests.read() {
        if let SystemApi::GetSceneLoadingUiStream(sender) = ev {
            new_senders.push(sender.clone());
        }
    }

    // Remove closed senders
    senders.retain(|s| !s.is_closed());

    let Some(current_state) = state.0.as_ref() else {
        senders.extend(new_senders);
        return;
    };

    if senders.is_empty() && new_senders.is_empty() {
        *last_state = None;
        return;
    }

    if last_state.as_ref() != Some(current_state) {
        senders.extend(new_senders);
        for sender in senders.iter() {
            let _ = sender.send(current_state.clone());
        }
        *last_state = Some(current_state.clone());
    } else {
        for sender in new_senders {
            let _ = sender.send(current_state.clone());
            senders.push(sender);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use common::rpc::RpcStreamSender;
    use dcl_types::SceneId;
    use scene_material::SceneBounds;
    use scene_runner::initialize_scene::{
        LiveScenes, PointerResult, PortableScenes, ScenePointers,
    };

    fn oow_app() -> App {
        let mut app = App::new();
        app.init_resource::<Time>()
            .init_resource::<Wallet>()
            .init_resource::<CurrentRealm>()
            .init_resource::<ScenePointers>()
            .init_resource::<LiveScenes>()
            .init_resource::<PortableScenes>()
            .init_resource::<CurrentSceneLoadingUi>()
            .init_resource::<CurrentPlayerReady>()
            .add_event::<SystemApi>()
            .add_systems(
                Update,
                (
                    (update_scene_loading_ui, pipe_scene_loading_ui_stream).chain(),
                    update_player_ready,
                ),
            );
        app
    }

    fn spawn_player(app: &mut App, out_of_world: bool) -> Entity {
        let mut ent = app.world_mut().spawn((
            PrimaryUser::default(),
            GlobalTransform::from_translation(Vec3::new(8.0, 0.0, -8.0)),
        ));
        if out_of_world {
            ent.insert(OutOfWorld::default());
        }
        ent.id()
    }

    fn spawn_scene(app: &mut App, title: &str, pending_assets: Option<usize>) -> Entity {
        let root = app.world_mut().spawn_empty().id();
        let ctx = RendererSceneContext::new(
            SceneId(root),
            "scene-hash".to_owned(),
            String::new(),
            false,
            0,
            title.to_owned(),
            IVec2::ZERO,
            [IVec2::ZERO].into_iter().collect(),
            Vec::new(),
            SceneBounds::default(),
            Vec::new(),
            root,
            0.0,
            false,
            "",
            false,
            false,
        );
        app.world_mut().entity_mut(root).insert(ctx);
        if let Some(count) = pending_assets {
            app.world_mut()
                .entity_mut(root)
                .insert(GltfLoadingCount(count));
        }
        app.world_mut().resource_mut::<ScenePointers>().insert(
            IVec2::ZERO,
            PointerResult::Exists {
                hash: "scene-hash".to_owned(),
                urn: None,
            },
        );
        app.world_mut()
            .resource_mut::<LiveScenes>()
            .scenes
            .insert("scene-hash".to_owned(), root);
        root
    }

    #[test]
    fn scene_loading_resource_and_stream_stay_in_sync_across_lifecycle() {
        let mut app = oow_app();
        let player = spawn_player(&mut app, true);
        spawn_scene(&mut app, "Genesis Plaza", Some(4));
        app.world_mut().resource_mut::<CurrentRealm>().connected = true;

        // Subscribe to the stream (as bridge-scene does).
        let (tx, mut rx) = RpcStreamSender::channel();
        app.world_mut()
            .send_event(SystemApi::GetSceneLoadingUiStream(tx));

        // Before login: visible is false.
        app.update();
        let expected_before = SceneLoadingUi {
            visible: false,
            realm_connected: true,
            title: String::new(),
            pending_assets: None,
        };
        assert_eq!(
            app.world().resource::<CurrentSceneLoadingUi>().0,
            Some(expected_before.clone())
        );
        assert_eq!(rx.try_recv().ok(), Some(expected_before));

        // Login while held in Lobby (WorldHold): still not visible.
        app.world_mut().insert_resource(WorldHold);
        app.world_mut()
            .resource_mut::<Wallet>()
            .finalize_as_guest_with_seed([1; 32]);
        app.update();
        assert_eq!(
            app.world().resource::<CurrentSceneLoadingUi>().0,
            Some(SceneLoadingUi {
                visible: false,
                realm_connected: true,
                title: String::new(),
                pending_assets: None,
            })
        );
        assert!(rx.try_recv().is_err(), "unchanged state must not re-send");

        // Release WorldHold: visible flips true with title + pending assets.
        app.world_mut().remove_resource::<WorldHold>();
        app.update();
        let expected_loading = SceneLoadingUi {
            visible: true,
            realm_connected: true,
            title: "Genesis Plaza".to_owned(),
            pending_assets: Some(4),
        };
        assert_eq!(
            app.world().resource::<CurrentSceneLoadingUi>().0,
            Some(expected_loading.clone())
        );
        assert_eq!(rx.try_recv().ok(), Some(expected_loading.clone()));

        // A late stream subscriber immediately receives the current snapshot even with no change.
        let (tx2, mut rx2) = RpcStreamSender::channel();
        app.world_mut()
            .send_event(SystemApi::GetSceneLoadingUiStream(tx2));
        app.update();
        assert_eq!(rx2.try_recv().ok(), Some(expected_loading));
        assert!(rx.try_recv().is_err());

        // OutOfWorld removed: visible flips false for both resource and subscribers.
        app.world_mut().entity_mut(player).remove::<OutOfWorld>();
        app.update();
        let expected_done = SceneLoadingUi {
            visible: false,
            realm_connected: true,
            title: String::new(),
            pending_assets: None,
        };
        assert_eq!(
            app.world().resource::<CurrentSceneLoadingUi>().0,
            Some(expected_done.clone())
        );
        assert_eq!(rx.try_recv().ok(), Some(expected_done.clone()));
        assert_eq!(rx2.try_recv().ok(), Some(expected_done));
    }

    #[test]
    fn player_ready_tracks_login_logout_and_account_switch() {
        let mut app = oow_app();

        // No PrimaryUser yet, even if wallet exists -> not ready.
        app.world_mut()
            .resource_mut::<Wallet>()
            .finalize_as_guest_with_seed([1; 32]);
        let addr_a = app.world().resource::<Wallet>().address().unwrap();
        app.update();
        assert_eq!(app.world().resource::<CurrentPlayerReady>().0, None);

        // Spawn PrimaryUser -> ready with addr_a.
        spawn_player(&mut app, true);
        app.update();
        assert_eq!(app.world().resource::<CurrentPlayerReady>().0, Some(addr_a));

        // Logout -> resets to None.
        app.world_mut().resource_mut::<Wallet>().disconnect();
        app.update();
        assert_eq!(app.world().resource::<CurrentPlayerReady>().0, None);

        // Re-login with a second account -> ready with addr_b.
        app.world_mut()
            .resource_mut::<Wallet>()
            .finalize_as_guest_with_seed([2; 32]);
        let addr_b = app.world().resource::<Wallet>().address().unwrap();
        assert_ne!(addr_a, addr_b);
        app.update();
        assert_eq!(app.world().resource::<CurrentPlayerReady>().0, Some(addr_b));
    }
}
