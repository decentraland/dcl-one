//! A World link waits on main for the login that will enter it.

use bevy::{ecs::event::EventCursor, prelude::*};
use bevy_console::PrintConsoleLine;
use common::{
    platform_ban::REALM_CHANGE_BANNED,
    rpc::{RpcResultReceiver, RpcResultSender},
    structs::{CurrentRealm, WorldHold},
};
use wallet::Wallet;

use crate::{change_realm, world_access::SUPERSEDED, ChangeRealmEvent, RealmInitialLocation};

#[derive(Resource)]
struct BootWorldRealm {
    realm: String,
    parcel: Option<IVec2>,
    reply: Option<RpcResultReceiver<Result<(), String>>>,
}

/// The welcome or consent screen sends its own travel. A refusal of that link must
/// still let the player into main. Other lobby choices keep their usual behaviour.
#[derive(Resource)]
pub struct HeldWorldLink(pub(super) String);

/// Called after the client installs its launch holds. The lobby, welcome and consent screens
/// already request a change when the player chooses to enter.
pub fn hold_boot_world(app: &mut App, realm: String, parcel: Option<IVec2>) {
    if app.world().contains_resource::<WorldHold>() {
        app.insert_resource(HeldWorldLink(realm));
        return;
    }
    app.insert_resource(WorldHold)
        .insert_resource(BootWorldRealm {
            realm,
            parcel,
            reply: None,
        })
        .add_systems(
            PostUpdate,
            enter_boot_world
                .before(change_realm)
                .run_if(resource_exists::<BootWorldRealm>),
        );
}

fn enter_boot_world(
    mut commands: Commands,
    mut boot: ResMut<BootWorldRealm>,
    mut changes: ResMut<Events<ChangeRealmEvent>>,
    mut seen: Local<EventCursor<ChangeRealmEvent>>,
    mut target: ResMut<RealmInitialLocation>,
    wallet: Option<Res<Wallet>>,
    current: Res<CurrentRealm>,
    mut print: EventWriter<PrintConsoleLine>,
) {
    // A request from the player takes precedence even if it arrives with our reply.
    if let Some(other) = seen.read(&changes).last() {
        commands.insert_resource(HeldWorldLink(other.new_realm.clone()));
        commands.remove_resource::<BootWorldRealm>();
        return;
    }
    if let Some(reply) = &mut boot.reply {
        let result = match reply.poll_once() {
            Ok(None) => return,
            Ok(Some(result)) => result,
            Err(()) => Err("realm change cancelled".to_owned()),
        };
        match result {
            // No other request was issued. The login changed, so keep the destination for
            // the next login. It may already be here, even with the same wallet address.
            Err(reason) if reason == SUPERSEDED => boot.reply = None,
            // Successful changes release the hold themselves. A platform ban keeps it.
            Err(reason) if reason != REALM_CHANGE_BANNED => {
                commands.remove_resource::<WorldHold>();
                commands.remove_resource::<BootWorldRealm>();
                print.write(PrintConsoleLine::new(format!(
                    "Failed to set realm `{}`: {reason}",
                    boot.realm
                )));
                return;
            }
            _ => {
                commands.remove_resource::<BootWorldRealm>();
                return;
            }
        }
    }
    // Wait for the initial load so it cannot overwrite a later, admitted destination.
    if current.about_url.is_empty() || wallet.as_deref().and_then(Wallet::address).is_none() {
        return;
    }
    *target = match boot.parcel {
        Some(parcel) => RealmInitialLocation::Parcel {
            parcel,
            spawn_point: None,
        },
        None => RealmInitialLocation::BASE,
    };
    let (response, reply) = RpcResultSender::channel();
    boot.reply = Some(reply);
    changes.send(ChangeRealmEvent {
        new_realm: boot.realm.clone(),
        content_server_override: None,
        response,
        report: false,
    });
    seen.clear(&changes);
}

#[cfg(test)]
mod tests {
    use super::*;

    const WORLD: &str = "boot.dcl.eth";
    const PARCEL: IVec2 = IVec2::new(-8, 12);

    fn app() -> App {
        let mut app = App::new();
        app.add_event::<ChangeRealmEvent>()
            .add_event::<PrintConsoleLine>()
            .init_resource::<CurrentRealm>()
            .insert_resource(RealmInitialLocation::None);
        hold_boot_world(&mut app, WORLD.to_owned(), Some(PARCEL));
        app
    }

    fn login(app: &mut App, seed: u8) {
        let mut wallet = Wallet::default();
        wallet.finalize_as_guest_with_seed([seed; 32]);
        app.insert_resource(wallet);
    }

    fn resolve_main(app: &mut App) {
        app.world_mut().resource_mut::<CurrentRealm>().about_url =
            "https://example.org/main/about".to_owned();
    }

    fn tick(app: &mut App) -> Vec<ChangeRealmEvent> {
        app.update();
        app.world_mut()
            .resource_mut::<Events<ChangeRealmEvent>>()
            .drain()
            .collect()
    }

    fn request(app: &mut App) -> ChangeRealmEvent {
        let mut changes = tick(app);
        assert_eq!(changes.len(), 1);
        let change = changes.pop().unwrap();
        assert_eq!(change.new_realm, WORLD);
        assert!(!change.report);
        assert_eq!(
            *app.world().resource::<RealmInitialLocation>(),
            RealmInitialLocation::Parcel {
                parcel: PARCEL,
                spawn_point: None
            }
        );
        change
    }

    fn messages(app: &mut App) -> Vec<String> {
        app.world_mut()
            .resource_mut::<Events<PrintConsoleLine>>()
            .drain()
            .map(|line| line.line)
            .collect()
    }

    #[test]
    fn waits_for_main_and_an_address_then_sends_one_change() {
        let mut app = app();
        login(&mut app, 7);
        assert!(tick(&mut app).is_empty());
        resolve_main(&mut app);
        app.world_mut().remove_resource::<Wallet>();
        assert!(tick(&mut app).is_empty());
        app.insert_resource(Wallet::default());
        assert!(tick(&mut app).is_empty());
        login(&mut app, 7);
        let change = request(&mut app);
        assert!(tick(&mut app).is_empty());
        change.response.send(Ok(()));
        assert!(tick(&mut app).is_empty());
        assert!(!app.world().contains_resource::<BootWorldRealm>());
        assert!(messages(&mut app).is_empty());
    }

    #[test]
    fn cancelled_prompt_releases_main_and_reports_the_reason_once() {
        let mut app = app();
        resolve_main(&mut app);
        login(&mut app, 7);
        request(&mut app)
            .response
            .send(Err("password cancelled".to_owned()));
        assert!(tick(&mut app).is_empty());
        assert!(!app.world().contains_resource::<WorldHold>());
        assert_eq!(
            messages(&mut app),
            ["Failed to set realm `boot.dcl.eth`: password cancelled"]
        );
        assert!(tick(&mut app).is_empty());
        assert!(messages(&mut app).is_empty());
    }

    #[test]
    fn login_cancellation_retries_silently_after_sign_in_or_an_immediate_switch() {
        for sign_out in [false, true] {
            let mut app = app();
            resolve_main(&mut app);
            login(&mut app, 7);
            request(&mut app).response.send(Err(SUPERSEDED.to_owned()));
            app.insert_resource(RealmInitialLocation::None);
            if sign_out {
                app.insert_resource(Wallet::default());
                assert!(tick(&mut app).is_empty());
                assert!(messages(&mut app).is_empty());
            }
            login(&mut app, if sign_out { 7 } else { 8 });
            let _retry = request(&mut app);
            assert!(app.world().contains_resource::<WorldHold>());
            assert!(messages(&mut app).is_empty());
            assert!(tick(&mut app).is_empty());
        }
    }

    #[test]
    fn player_travel_wins_before_login_and_alongside_a_cancelled_request() {
        for started in [false, true] {
            let mut app = app();
            resolve_main(&mut app);
            if started {
                login(&mut app, 7);
                request(&mut app).response.send(Err(SUPERSEDED.to_owned()));
            }
            let (response, _) = RpcResultSender::channel();
            app.world_mut().send_event(ChangeRealmEvent {
                new_realm: "elsewhere".to_owned(),
                content_server_override: None,
                response,
                report: false,
            });
            assert_eq!(tick(&mut app).len(), 1);
            login(&mut app, 8);
            assert!(tick(&mut app).is_empty());
            assert!(!app.world().contains_resource::<BootWorldRealm>());
            assert!(messages(&mut app).is_empty());
        }
    }

    #[test]
    fn does_not_take_over_an_existing_hold_or_release_a_platform_ban() {
        let mut lobby = App::new();
        lobby.insert_resource(WorldHold);
        hold_boot_world(&mut lobby, WORLD.to_owned(), None);
        assert!(!lobby.world().contains_resource::<BootWorldRealm>());

        let mut app = app();
        resolve_main(&mut app);
        login(&mut app, 7);
        request(&mut app)
            .response
            .send(Err(REALM_CHANGE_BANNED.to_owned()));
        assert!(tick(&mut app).is_empty());
        assert!(app.world().contains_resource::<WorldHold>());
        assert!(!app.world().contains_resource::<BootWorldRealm>());
    }
}
