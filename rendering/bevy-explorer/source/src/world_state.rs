//! Whether the player is in the world, judged one way for everything that asks: `/world_state`
//! (end-to-end tests, in the client and in the headless client) and the benchmark autopilot
//! (src/autopilot.rs).

use bevy::prelude::*;
use bevy_console::ConsoleCommand;
use common::structs::{
    Arrivals, CurrentRealm, NoRenderApp, OutOfWorld, PreviewMode, PrimaryUser, WorldHold,
};
use console::{AddDebugSection, DebugInput, DebugInputKind, DebugSection, DoAddConsoleCommand};
use input_manager::InputPriorities;
use ipfs::IpfsResource;
use wallet::Wallet;

/// `/world_state` and the [`Arrivals`] counter it and the autopilot read. It needs no window, HUD
/// or input, so the client and the headless client add it alike (the autopilot expects it in the
/// client). The scene runner counts the arrivals
/// ([`ArrivalsPlugin`](scene_runner::load_timing::ArrivalsPlugin)).
pub struct WorldStatePlugin;

impl Plugin for WorldStatePlugin {
    fn build(&self, app: &mut App) {
        let mut inputs = Vec::new();
        if !app.world().contains_resource::<NoRenderApp>() {
            inputs.push(DebugInput {
                label: "Teleport to parcel (x y)",
                field: "",
                command: "/teleport {value}",
                kind: DebugInputKind::Text,
            });
        }
        if !app
            .world()
            .get_resource::<PreviewMode>()
            .is_some_and(|p| p.is_preview)
        {
            inputs.push(DebugInput {
                label: "Change realm",
                field: "",
                command: "/changerealm {value}",
                kind: DebugInputKind::Text,
            });
        }
        app.register_required_components::<PrimaryUser, LastFrame>()
            .add_systems(Last, record_last_frame)
            .add_console_command::<WorldStateCommand, _>(world_state_cmd)
            .add_debug_section(DebugSection {
                title: "World",
                inputs: &inputs,
                query: "/world_state",
                fields: &[
                    ("Realm", "realmOrigin"),
                    ("Realm name", "realmName"),
                    ("Content server", "contentOrigin"),
                    ("Lambdas server", "lambdasOrigin"),
                    ("Realm connected", "realmConnected"),
                    ("In world", "inWorld"),
                    ("Position (X / Y / Z)", "position"),
                    ("Arrivals", "arrivals"),
                ],
                actions: &[],
            });
    }
}

/// What the player's being in the world is judged from.
pub struct WorldState {
    pub signed_in: bool,
    pub world_held: bool,
    pub realm_connected: bool,
    /// `None` while there is no player entity
    pub out_of_world: Option<bool>,
}

impl WorldState {
    /// Signed in, no world hold, the realm connected and the player not out of world. It has no
    /// history: the autopilot also needs [`Arrivals`] above zero, to tell arriving from never
    /// leaving, and a driver of `/world_state` reads the count for the same reason.
    pub fn in_world(&self) -> bool {
        self.signed_in
            && !self.world_held
            && self.realm_connected
            && self.out_of_world == Some(false)
    }
}

/// The real time of the last whole frame, seconds, and where it left the player; none before the
/// player's first frame ends. A command runs before or after the player moves in its frame, so the
/// two are read together at the frame's end.
#[derive(Component, Default)]
struct LastFrame(Option<(f64, Vec3)>);

fn record_last_frame(real: Res<Time<Real>>, mut player: Query<(&Transform, &mut LastFrame)>) {
    for (player, mut last) in &mut player {
        last.0 = Some((real.elapsed_secs_f64(), player.translation));
    }
}

// Realm-advertised endpoints can contain credentials in userinfo, paths or signed queries.
fn http_origin(value: &str) -> Option<String> {
    let url = url::Url::parse(value).ok()?;
    matches!(url.scheme(), "http" | "https").then(|| url.origin().ascii_serialization())
}

// --- /world_state ---

/// Report, as JSON, whether the player is in world as the benchmark autopilot judges it: signed
/// in, no world hold, the realm connected and the player not out of world. `arrivals` counts the
/// player's returns to the world: read it before a teleport or realm change and wait for it to grow.
/// `keyboardClaimed` is whether a text field (the HUD's or the engine's) holds the keyboard, so keys
/// are typed and resolve no action: a key sent while it is true never reaches a binding.
/// `lastFrame` is where the last whole frame left the player (`position`) and that frame's real
/// time, seconds since the engine started (`secs`): commands sent close together can be answered
/// out of order, and it tells their order
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/world_state")]
struct WorldStateCommand;

fn world_state_cmd(
    mut input: ConsoleCommand<WorldStateCommand>,
    ipfs: Option<Res<IpfsResource>>,
    arrivals: Res<Arrivals>,
    wallet: Res<Wallet>,
    world_hold: Option<Res<WorldHold>>,
    realm: Res<CurrentRealm>,
    priorities: Option<Res<InputPriorities>>,
    player: Query<(&Transform, &LastFrame, Has<OutOfWorld>), With<PrimaryUser>>,
) {
    if let Some(Ok(_)) = input.take() {
        let player = player.single().ok();
        let address = wallet.address();
        let state = WorldState {
            signed_in: address.is_some(),
            world_held: world_hold.is_some(),
            realm_connected: realm.connected,
            out_of_world: player.map(|(.., out)| out),
        };
        input.reply_ok(
            serde_json::json!({
                "inWorld": state.in_world(),
                "arrivals": arrivals.0,
                "signedIn": state.signed_in,
                "address": address.map(|a| format!("{a:#x}")),
                "guest": address.is_some() && wallet.is_guest_account(),
                "realm": realm.address,
                "realmConnected": state.realm_connected,
                "realmName": realm.config.realm_name,
                "realmOrigin": http_origin(&realm.address),
                "contentOrigin": ipfs.as_ref().and_then(|io| io.contents_endpoint()).as_deref().and_then(http_origin),
                "lambdasOrigin": ipfs.as_ref().and_then(|io| io.lambda_endpoint()).as_deref().and_then(http_origin),
                "worldHeld": state.world_held,
                "outOfWorld": state.out_of_world,
                // none where the app takes no input (the headless client)
                "keyboardClaimed": priorities.map(|p| p.keyboard_claimed()),
                // the same axes as /player_position
                "position": player.map(|(t, ..)| [t.translation.x, t.translation.y, -t.translation.z]),
                "lastFrame": player.and_then(|(_, last, _)| last.0).map(|(secs, at)| {
                    serde_json::json!({ "secs": secs, "position": [at.x, at.y, -at.z] })
                }),
            })
            .to_string(),
        );
    }
}

#[cfg(test)]
mod tests {
    use common::sync::MutexExt;
    use std::sync::{Arc, Mutex};

    use bevy_console::{ConsoleCommandEntered, ConsoleResponder};
    use console::ConsolePlugin;
    use scene_runner::load_timing::ArrivalsPlugin;

    use super::*;

    #[test]
    fn in_world_needs_every_condition() {
        let state = WorldState {
            signed_in: true,
            world_held: false,
            realm_connected: true,
            out_of_world: Some(false),
        };
        assert!(state.in_world());
        assert!(!WorldState {
            signed_in: false,
            ..state
        }
        .in_world());
        assert!(!WorldState {
            world_held: true,
            ..state
        }
        .in_world());
        assert!(!WorldState {
            realm_connected: false,
            ..state
        }
        .in_world());
        assert!(!WorldState {
            out_of_world: Some(true),
            ..state
        }
        .in_world());
        assert!(!WorldState {
            out_of_world: None,
            ..state
        }
        .in_world());
    }

    /// Sends `/world_state` and runs the frame that answers it.
    fn ask(app: &mut App) -> serde_json::Value {
        let answer = Arc::new(Mutex::new(None));
        let responder: ConsoleResponder = {
            let answer = answer.clone();
            Arc::new(move |result| *answer.lock_ignore_poison() = Some(result))
        };
        app.world_mut().send_event(ConsoleCommandEntered {
            command_name: "/world_state".to_owned(),
            args: Vec::new(),
            responder: Some(responder),
        });
        app.update();
        let reply = answer.lock_ignore_poison().take().expect("no reply");
        serde_json::from_str(&reply.unwrap()).unwrap()
    }

    /// The time and the position come from one frame, whether the player moves before the command
    /// or after it.
    #[test]
    fn world_state_pairs_the_last_frames_time_with_its_position() {
        fn step(mut player: Single<&mut Transform, With<PrimaryUser>>) {
            player.translation.x += 1.0;
        }
        for moves_first in [true, false] {
            let mut app = App::new();
            app.add_plugins((
                bevy::time::TimePlugin,
                ConsolePlugin {
                    add_bevy_console: false,
                },
                WorldStatePlugin,
                ArrivalsPlugin,
            ))
            .insert_resource(bevy::time::TimeUpdateStrategy::ManualDuration(
                std::time::Duration::from_millis(16),
            ))
            .init_resource::<Wallet>()
            .init_resource::<CurrentRealm>();
            if moves_first {
                app.add_systems(PreUpdate, step);
            } else {
                app.add_systems(PostUpdate, step);
            }
            app.world_mut()
                .spawn((PrimaryUser::default(), Transform::from_xyz(0.0, 0.0, -24.0)));
            app.update();
            app.update();
            let secs = app.world().resource::<Time<Real>>().elapsed_secs_f64();
            assert!(secs > 0.0);

            let state = ask(&mut app);
            assert_eq!(
                state["lastFrame"],
                serde_json::json!({ "secs": secs, "position": [2.0, 0.0, 24.0] }),
                "moves first: {moves_first}"
            );
            assert_eq!(ask(&mut app)["lastFrame"]["position"][0], 3.0);
        }
    }

    #[test]
    fn world_state_reports_no_last_frame_for_a_player_who_replaced_another() {
        let mut app = App::new();
        app.add_plugins((
            bevy::time::TimePlugin,
            ConsolePlugin {
                add_bevy_console: false,
            },
            WorldStatePlugin,
            ArrivalsPlugin,
        ))
        .init_resource::<Wallet>()
        .init_resource::<CurrentRealm>();
        let first = app
            .world_mut()
            .spawn((PrimaryUser::default(), Transform::from_xyz(8.0, 0.0, 0.0)))
            .id();
        app.update();
        assert_eq!(ask(&mut app)["lastFrame"]["position"][0], 8.0);

        app.world_mut().despawn(first);
        app.world_mut()
            .spawn((PrimaryUser::default(), Transform::from_xyz(1.0, 0.0, 0.0)));
        assert_eq!(ask(&mut app)["lastFrame"], serde_json::Value::Null);
        assert_eq!(ask(&mut app)["lastFrame"]["position"][0], 1.0);
    }

    /// The command in the app the headless client has: the console without bevy_console's UI, and
    /// no window, HUD or input.
    #[test]
    fn world_state_answers_without_a_window() {
        let mut app = App::new();
        app.add_plugins((
            bevy::time::TimePlugin,
            ConsolePlugin {
                add_bevy_console: false,
            },
            WorldStatePlugin,
            ArrivalsPlugin,
        ))
        .init_resource::<Wallet>()
        .init_resource::<CurrentRealm>();
        app.world_mut().spawn((
            PrimaryUser::default(),
            Transform::from_xyz(8.0, 0.0, -24.0),
            OutOfWorld::default(),
        ));
        // Startup registers the command with the console
        app.update();

        let state = ask(&mut app);
        assert_eq!(state["inWorld"], false);
        assert_eq!(state["signedIn"], false);
        assert_eq!(state["outOfWorld"], true);
        assert_eq!(state["arrivals"], 0);
        assert_eq!(state["position"], serde_json::json!([8.0, 0.0, 24.0]));
        // no input in this app
        assert_eq!(state["keyboardClaimed"], serde_json::Value::Null);
    }

    /// `keyboardClaimed` follows the keyboard's reservation by a text field, not a panel's.
    #[test]
    fn world_state_reports_a_text_field_holding_the_keyboard() {
        use input_manager::{InputPriority, InputType};

        let mut app = App::new();
        app.add_plugins((
            bevy::time::TimePlugin,
            ConsolePlugin {
                add_bevy_console: false,
            },
            WorldStatePlugin,
            ArrivalsPlugin,
        ))
        .init_resource::<Wallet>()
        .init_resource::<CurrentRealm>()
        .init_resource::<InputPriorities>();
        app.update();

        assert_eq!(ask(&mut app)["keyboardClaimed"], false);
        // a HUD panel takes the world's input, not the keyboard
        app.world_mut()
            .resource_mut::<InputPriorities>()
            .reserve(InputType::All, InputPriority::Ui);
        assert_eq!(ask(&mut app)["keyboardClaimed"], false);
        // a HUD text field takes the keyboard
        app.world_mut()
            .resource_mut::<InputPriorities>()
            .reserve(InputType::Keyboard, InputPriority::UiText);
        assert_eq!(ask(&mut app)["keyboardClaimed"], true);
        app.world_mut()
            .resource_mut::<InputPriorities>()
            .release(InputType::Keyboard, InputPriority::UiText);
        assert_eq!(ask(&mut app)["keyboardClaimed"], false);
    }

    #[test]
    fn only_the_players_return_to_the_world_is_an_arrival() {
        let mut app = App::new();
        app.add_plugins(ArrivalsPlugin);
        let player = app
            .world_mut()
            .spawn((PrimaryUser::default(), OutOfWorld::default()))
            .id();
        let other = app.world_mut().spawn(OutOfWorld::default()).id();
        app.update();

        app.world_mut().entity_mut(other).remove::<OutOfWorld>();
        app.update();
        assert_eq!(app.world().resource::<Arrivals>().0, 0);

        // out of world and back between two frames: only the removal is left
        app.world_mut().entity_mut(player).remove::<OutOfWorld>();
        app.world_mut()
            .entity_mut(player)
            .insert(OutOfWorld::default());
        app.world_mut().entity_mut(player).remove::<OutOfWorld>();
        app.update();
        assert_eq!(app.world().resource::<Arrivals>().0, 2);
    }
}
