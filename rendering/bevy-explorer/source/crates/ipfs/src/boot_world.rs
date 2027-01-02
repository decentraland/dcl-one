//! A World link waits on main for the login that will enter it.

use bevy::{ecs::event::EventCursor, prelude::*};
use common::{
    platform_ban::PlatformBanStatus,
    rpc::{RpcResultReceiver, RpcResultSender},
    structs::{CurrentRealm, WorldHold},
};
use wallet::Wallet;

use crate::{change_realm, ChangeRealmEvent, RealmInitialLocation};

#[derive(Resource)]
pub struct BootWorldRealm {
    realm: String,
    target: RealmInitialLocation,
    reply: Option<RpcResultReceiver<Result<(), String>>>,
}

impl BootWorldRealm {
    /// Only change_realm knows whether this request was invalidated. A refusal
    /// message from a server must never cause an automatic retry.
    pub(super) fn retry(&mut self) {
        self.reply = None;
    }
}

/// A link keeps the loading screen up until the final travel succeeds or is refused.
/// The lobby starts on main without this marker and keeps its hold on refusal.
#[derive(Resource)]
pub enum HeldWorldLink {
    Direct,
    /// Welcome or consent owns retries of this destination.
    Host(String),
    /// A player replaced the link and the replacement was refused by a ban.
    ReleaseAfterBan,
}

/// A link can be refused before chat subscribes on a cold launch.
#[derive(Resource)]
pub struct BootWorldRefusal(pub String);

pub struct BootWorldPlugin {
    pub realm: String,
    pub parcel: Option<IVec2>,
}

impl Plugin for BootWorldPlugin {
    fn build(&self, app: &mut App) {
        app.add_systems(
            PostUpdate,
            enter_boot_world
                .before(change_realm)
                .run_if(resource_exists::<BootWorldRealm>),
        );
    }

    fn finish(&self, app: &mut App) {
        // All launch plugins have built. Welcome and consent request their
        // own change when the player enters, even if installed after us.
        if app.world().contains_resource::<WorldHold>() {
            // A position link held for terms can use the provider's /main too.
            // The realm and parcel alone cannot distinguish it from the lobby.
            app.insert_resource(HeldWorldLink::Host(crate::map_realm_name(&self.realm)));
        } else {
            app.insert_resource(HeldWorldLink::Direct)
                .insert_resource(WorldHold)
                .insert_resource(BootWorldRealm {
                    realm: self.realm.clone(),
                    target: RealmInitialLocation::new(self.parcel, None),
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
    wallet: Option<Res<Wallet>>,
    ban: Option<Res<PlatformBanStatus>>,
    current: Res<CurrentRealm>,
) {
    // A request from the player takes precedence even if it arrives with our reply.
    for event in seen.read(&changes) {
        match event {
            ChangeRealmEvent::Request { .. } => {
                commands.remove_resource::<BootWorldRealm>();
                return;
            }
            ChangeRealmEvent::KeepLocalLanding => boot.target = RealmInitialLocation::None,
        }
    }
    if let Some(reply) = &mut boot.reply {
        let result = match reply.poll_once() {
            Ok(None) => return,
            Ok(Some(result)) => result,
            Err(()) => Err("realm change cancelled".to_owned()),
        };
        match result {
            Err(reason) => {
                commands.remove_resource::<BootWorldRealm>();
                // System chat makes URLs clickable. Never echo the link's query or fragment.
                let name = crate::world_access::world_name(&crate::map_realm_name(&boot.realm));
                commands.insert_resource(BootWorldRefusal(format!(
                    "Failed to set realm `{}`: {reason}",
                    name.as_deref().unwrap_or("this World")
                )));
                return;
            }
            Ok(()) => {
                commands.remove_resource::<BootWorldRealm>();
                return;
            }
        }
    }
    // Give a refused boot link a starting realm to return to. A player's own
    // request above can still go ahead while that realm is loading.
    if current.about_url.is_empty()
        || wallet.as_deref().and_then(Wallet::address).is_none()
        || ban.is_some_and(|status| status.ban().is_some())
    {
        return;
    }
    let (response, reply) = RpcResultSender::channel();
    boot.reply = Some(reply);
    changes.send(ChangeRealmEvent::Request {
        target: boot.target.clone(),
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
    use crate::world_access::SUPERSEDED;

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

    fn request(app: &mut App) -> RpcResultSender<Result<(), String>> {
        let mut changes = tick(app);
        assert_eq!(changes.len(), 1);
        let ChangeRealmEvent::Request {
            new_realm,
            response,
            report,
            target,
            ..
        } = changes.pop().unwrap()
        else {
            panic!("expected a World entry")
        };
        assert_eq!(new_realm, WORLD);
        assert!(!report);
        assert_eq!(target, RealmInitialLocation::new(Some(PARCEL), None));
        assert_eq!(
            *app.world().resource::<RealmInitialLocation>(),
            RealmInitialLocation::None
        );
        response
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
        change.send(Ok(()));
        assert!(tick(&mut app).is_empty());
        assert!(!app.world().contains_resource::<BootWorldRealm>());
        assert!(messages(&mut app).is_empty());
    }

    #[test]
    fn cancellation_reports_once_and_leaves_release_to_change_realm() {
        let mut app = app();
        resolve_main(&mut app);
        login(&mut app, 7);
        request(&mut app).send(Err("password cancelled".to_owned()));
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
    fn a_refusal_does_not_echo_a_link_into_system_chat() {
        let mut app = app();
        let realm = crate::map_realm_name(WORLD);
        app.world_mut().resource_mut::<BootWorldRealm>().realm =
            format!("{realm}/about?notice=https://example.org#untrusted");
        resolve_main(&mut app);
        login(&mut app, 7);
        let ChangeRealmEvent::Request { response, .. } = tick(&mut app).pop().unwrap() else {
            panic!("expected a World entry")
        };
        response.send(Err("refused".to_owned()));
        assert!(tick(&mut app).is_empty());
        assert_eq!(
            messages(&mut app),
            ["Failed to set realm `boot.dcl.eth`: refused"]
        );
    }

    #[test]
    fn refusal_text_alone_cannot_cause_a_retry() {
        let mut app = app();
        resolve_main(&mut app);
        login(&mut app, 7);
        request(&mut app).send(Err(SUPERSEDED.to_owned()));
        assert!(tick(&mut app).is_empty());
        assert!(!app.world().contains_resource::<BootWorldRealm>());
        assert_eq!(messages(&mut app).len(), 1);
    }

    #[test]
    fn a_local_landing_clears_only_the_link_parcel_even_on_retry() {
        let mut app = app();
        resolve_main(&mut app);
        login(&mut app, 7);
        let reply = request(&mut app);
        app.world_mut()
            .send_event(ChangeRealmEvent::KeepLocalLanding);
        reply.send(Err(SUPERSEDED.to_owned()));
        app.world_mut().resource_mut::<BootWorldRealm>().retry();
        let changes = tick(&mut app);
        assert!(matches!(
            &changes[..],
            [ChangeRealmEvent::KeepLocalLanding, ChangeRealmEvent::Request {
                new_realm, target: RealmInitialLocation::None, ..
            }] if new_realm == WORLD
        ));
        assert!(messages(&mut app).is_empty());
    }

    #[test]
    fn player_travel_wins_before_login_and_alongside_a_cancelled_request() {
        for started in [false, true] {
            let mut app = app();
            resolve_main(&mut app);
            if started {
                login(&mut app, 7);
                request(&mut app).send(Err(SUPERSEDED.to_owned()));
            }
            let (response, _) = RpcResultSender::channel();
            app.world_mut().send_event(ChangeRealmEvent::Request {
                target: RealmInitialLocation::BASE,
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
        let _pending = request(&mut app);
        app.world_mut().resource_mut::<BootWorldRealm>().retry();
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
