//! A World link waits on main for the login that will enter it.

use bevy::{ecs::event::EventCursor, prelude::*};
use common::{
    platform_ban::{PlatformBanStatus, REALM_CHANGE_BANNED},
    rpc::{RpcResultReceiver, RpcResultSender},
    structs::{CurrentRealm, WorldHold},
};
use wallet::Wallet;

use crate::{change_realm, world_access::SUPERSEDED, ChangeRealmEvent, RealmInitialLocation};

#[derive(Resource)]
pub struct BootWorldRealm {
    realm: String,
    parcel: Option<IVec2>,
    reply: Option<RpcResultReceiver<Result<(), String>>>,
}

/// A link keeps the loading screen up until the final travel succeeds or is refused.
/// The lobby starts on main without this marker and keeps its hold on refusal.
#[derive(Resource)]
pub struct HeldWorldLink;

/// A direct link has no HUD travel request to answer. Keep its final refusal
/// until the system scene has subscribed to chat, even on a cold launch.
#[derive(Resource)]
pub struct BootWorldRefusal(pub String);

pub struct BootWorldPlugin {
    pub realm: String,
    pub parcel: Option<IVec2>,
}

impl Plugin for BootWorldPlugin {
    fn build(&self, app: &mut App) {
        app.insert_resource(HeldWorldLink).add_systems(
            PostUpdate,
            enter_boot_world
                .before(change_realm)
                .run_if(resource_exists::<BootWorldRealm>),
        );
    }

    fn finish(&self, app: &mut App) {
        // All launch plugins have built. Welcome and consent request their
        // own change when the player enters, even if installed after us.
        if !app.world().contains_resource::<WorldHold>() {
            app.insert_resource(WorldHold)
                .insert_resource(BootWorldRealm {
                    realm: self.realm.clone(),
                    parcel: self.parcel,
                    reply: None,
                });
        }
    }
}

fn enter_boot_world(
    mut commands: Commands,
    mut boot: ResMut<BootWorldRealm>,
    mut changes: ResMut<Events<ChangeRealmEvent>>,
    mut seen: Local<EventCursor<ChangeRealmEvent>>,
    mut target: ResMut<RealmInitialLocation>,
    wallet: Option<Res<Wallet>>,
    ban: Option<Res<PlatformBanStatus>>,
    current: Res<CurrentRealm>,
) {
    // A request from the player takes precedence even if it arrives with our reply.
    if seen.read(&changes).next().is_some() {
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
            Err(reason) if reason == SUPERSEDED || reason == REALM_CHANGE_BANNED => {
                boot.reply = None
            }
            Err(reason) => {
                commands.remove_resource::<BootWorldRealm>();
                commands.insert_resource(BootWorldRefusal(format!(
                    "Failed to set realm `{}`: {reason}",
                    boot.realm
                )));
                return;
            }
            Ok(()) => {
                commands.remove_resource::<BootWorldRealm>();
                return;
            }
        }
    }
    // Wait for the initial load so it cannot overwrite a later, admitted destination.
    if current.about_url.is_empty()
        || wallet.as_deref().and_then(Wallet::address).is_none()
        || ban.is_some_and(|status| status.ban().is_some())
    {
        return;
    }
    *target = RealmInitialLocation::new(boot.parcel, None);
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
            .init_resource::<CurrentRealm>()
            .insert_resource(RealmInitialLocation::None);
        app.add_plugins(BootWorldPlugin {
            realm: WORLD.to_owned(),
            parcel: Some(PARCEL),
        });
        app.finish();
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
            .remove_resource::<BootWorldRefusal>()
            .into_iter()
            .map(|refusal| refusal.0)
            .collect()
    }

    #[test]
    fn a_later_welcome_hold_leaves_entry_to_the_host() {
        let mut app = App::new();
        app.add_plugins(BootWorldPlugin {
            realm: WORLD.to_owned(),
            parcel: None,
        });
        app.insert_resource(WorldHold);
        app.finish();
        assert!(app.world().contains_resource::<HeldWorldLink>());
        assert!(!app.world().contains_resource::<BootWorldRealm>());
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
    fn cancellation_reports_once_and_leaves_release_to_change_realm() {
        let mut app = app();
        resolve_main(&mut app);
        login(&mut app, 7);
        request(&mut app)
            .response
            .send(Err("password cancelled".to_owned()));
        assert!(tick(&mut app).is_empty());
        assert!(app.world().contains_resource::<WorldHold>());
        assert!(app.world().contains_resource::<HeldWorldLink>());
        // A cold bridge may take more than the lifetime of a console event.
        for _ in 0..4 {
            assert!(tick(&mut app).is_empty());
        }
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
    fn retries_only_after_the_platform_ban_is_lifted() {
        use common::platform_ban::{PlatformBanInfo, PlatformBanSource};
        let mut app = app();
        resolve_main(&mut app);
        login(&mut app, 7);
        request(&mut app)
            .response
            .send(Err(REALM_CHANGE_BANNED.to_owned()));
        let mut ban = PlatformBanStatus::new();
        ban.apply_platform_ban(
            Some(PlatformBanInfo::from_refusal("fixture ban")),
            PlatformBanSource::SceneAdmissionRefusal,
            0.0,
        );
        app.insert_resource(ban);
        assert!(tick(&mut app).is_empty());
        assert!(app.world().contains_resource::<WorldHold>());
        assert!(messages(&mut app).is_empty());
        app.world_mut()
            .resource_mut::<PlatformBanStatus>()
            .apply_platform_ban(None, PlatformBanSource::SceneAdmissionRefusal, 1.0);
        let _retry = request(&mut app);
    }
}
