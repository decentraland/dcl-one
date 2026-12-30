#![cfg(not(target_arch = "wasm32"))]

// The Worlds service override is process-wide. Keep this fixture in its own test binary.
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    sync::{mpsc, Arc},
    time::{Duration, Instant},
};

use bevy::{asset::io::memory::MemoryAssetReader, prelude::*};
use bevy_console::PrintConsoleLine;
use common::{
    base_domain::{set_services, Service},
    platform_ban::{PlatformBanInfo, PlatformBanSource, PlatformBanStatus, REALM_CHANGE_BANNED},
    rpc::RpcResultSender,
    runtime_analytics::{LoadingEvent, RealmLoadResult},
    structs::{CurrentRealm, PreviewMode, WorldHold, WorldPasswordPrompter},
};
use ipfs::{
    change_realm,
    world_access::{WorldCommsSecret, SUPERSEDED},
    BootWorldPlugin, BootWorldRealm, BootWorldRefusal, ChangeRealmEvent, HeldWorldLink, IpfsIo,
    IpfsResource, RealmInitialLocation, ServerAbout,
};
use wallet::Wallet;

const TIMEOUT: Duration = Duration::from_secs(10);

#[test]
fn only_the_login_admitted_to_a_world_can_finish_loading_it() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let provider = format!("{base}/world/fixture.dcl.eth");
    set_services([
        (Service::WorldsServer, base.as_str()),
        (Service::RealmProvider, provider.as_str()),
    ])
    .unwrap();
    let (paused, loading) = mpsc::channel();
    let (resume, gate) = mpsc::channel();
    let (delay, delayed) = mpsc::channel();
    #[derive(Clone, Copy)]
    enum DuringLoad {
        SignOut,
        SwitchAccount,
        PlatformBan,
        LatePermissions,
        SwitchAndTravel,
        ReplacementSwitch,
        WelcomeSwitch,
        WelcomeBan,
        WelcomeCancel,
        BootSwitch,
        BootSignOut,
    }
    use DuringLoad::*;
    let cases = [
        WelcomeCancel,
        SignOut,
        SwitchAccount,
        PlatformBan,
        LatePermissions,
        SwitchAndTravel,
        ReplacementSwitch,
        WelcomeSwitch,
        WelcomeBan,
        BootSwitch,
        BootSignOut,
    ];
    let server = std::thread::spawn(move || {
        for change in cases {
            let mut responses = vec![
                (
                    "/permissions",
                    r#"{"permissions":{"access":{"type":"shared-secret"}}}"#,
                ),
                ("/comms", "{}"),
                ("/about", r#"{"configurations":{"map":{"sizes":[]}}}"#),
                ("/scenes", r#"{"total":0,"scenes":[]}"#),
            ];
            if matches!(change, WelcomeCancel) {
                responses.truncate(1); // only /permissions before the password is cancelled
            }
            if matches!(change, LatePermissions) {
                responses.insert(0, ("/world/old.dcl.eth/permissions", responses[0].1));
            }
            if matches!(change, SwitchAndTravel) {
                responses.extend([
                    ("/next/about", r#"{"configurations":{"map":{"sizes":[]}}}"#),
                    ("/next/scenes", r#"{"total":0,"scenes":[]}"#),
                ]);
            }
            if matches!(change, BootSwitch | BootSignOut) {
                // The new login must pass admission and load its own copy of the scene list.
                responses.extend_from_within(..);
            }
            let mut paused_once = false;
            for (path, body) in responses {
                let (mut stream, _) = listener.accept().unwrap();
                stream.set_read_timeout(Some(TIMEOUT)).unwrap();
                let mut request = BufReader::new(&stream);
                let mut lines = request.by_ref().lines().map(Result::unwrap);
                let line = lines.next().unwrap();
                assert!(
                    line.split_whitespace().nth(1).unwrap().ends_with(path),
                    "{line}"
                );
                let mut length = 0;
                for header in lines.take_while(|line| !line.is_empty()) {
                    if let Some(size) = header.to_ascii_lowercase().strip_prefix("content-length:")
                    {
                        length = size.trim().parse().unwrap();
                    }
                }
                request.read_exact(&mut vec![0; length]).unwrap();
                if path == "/scenes" && !paused_once {
                    paused_once = true;
                    paused.send(()).unwrap();
                    gate.recv_timeout(TIMEOUT).unwrap();
                }
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                // Keep accepting requests while the first login's lookup is paused.
                if path == "/world/old.dcl.eth/permissions" {
                    delay.send((stream, response)).unwrap();
                } else {
                    // A cancelled load can close its connection before the response.
                    let _ = stream.write_all(response.as_bytes());
                }
            }
        }
    });

    for change in cases {
        // Switching without a hold exercises the realm system directly. The login UI
        // normally locks changes of account once the player has entered.
        let held = !matches!(change, SwitchAccount);
        let (prompter, mut prompts) = tokio::sync::mpsc::unbounded_channel();
        let mut wallet = Wallet::default();
        wallet.finalize_as_guest();
        let mut app = App::new();
        app.add_plugins(MinimalPlugins)
            .add_event::<ChangeRealmEvent>()
            .add_event::<PrintConsoleLine>()
            .add_event::<LoadingEvent>()
            .init_resource::<CurrentRealm>()
            .init_resource::<PreviewMode>()
            .init_resource::<WorldCommsSecret>()
            .insert_resource(wallet)
            .insert_resource(WorldPasswordPrompter(prompter))
            .insert_resource(RealmInitialLocation::None)
            .insert_resource(IpfsResource {
                inner: Arc::new(IpfsIo::new(
                    false,
                    Box::new(MemoryAssetReader {
                        root: Default::default(),
                    }),
                    None,
                    Default::default(),
                    1,
                    #[cfg(feature = "ipfs_debug")]
                    tokio::sync::mpsc::unbounded_channel().0,
                )),
            })
            .add_systems(PostUpdate, change_realm);
        let direct = matches!(change, BootSwitch | BootSignOut);
        let welcome = matches!(change, WelcomeSwitch | WelcomeBan | WelcomeCancel);
        if welcome {
            app.insert_resource(WorldHold);
        }
        // A ?position=0,0 link held for terms uses the provider's /main, even
        // when the provider itself points inside a password-protected World.
        let (destination, parcel, target) = if matches!(change, WelcomeCancel) {
            (
                common::structs::default_home_realm(),
                IVec2::ZERO,
                RealmInitialLocation::new(Some(IVec2::ZERO), None),
            )
        } else {
            (
                "fixture.dcl.eth".to_owned(),
                IVec2::new(4, -2),
                RealmInitialLocation::Base {
                    spawn_point: Some("first".to_owned()),
                },
            )
        };
        if direct || welcome || matches!(change, ReplacementSwitch) {
            app.add_plugins(BootWorldPlugin {
                realm: if direct || welcome {
                    destination.clone()
                } else {
                    "other.dcl.eth".to_owned()
                },
                parcel: Some(parcel),
            });
            app.finish();
        } else if held {
            app.insert_resource(WorldHold);
        }
        app.update();
        app.world()
            .resource::<IpfsResource>()
            .set_realm_about(ServerAbout::default());
        app.update();
        let previous = app.world().resource::<CurrentRealm>().about_url.clone();
        let mut late = None;
        if matches!(change, LatePermissions) {
            let (response, mut first) = RpcResultSender::channel();
            app.world_mut().send_event(ChangeRealmEvent::Request {
                target: RealmInitialLocation::None,
                new_realm: "old.dcl.eth".to_owned(),
                content_server_override: None,
                response,
                report: false,
            });
            app.update();
            late = Some(delayed.recv_timeout(TIMEOUT).unwrap());
            app.world_mut().resource_mut::<Wallet>().disconnect();
            app.update();
            assert_eq!(first.poll_once().unwrap(), Some(Err(SUPERSEDED.to_owned())));
            // Consume A's refusal separately from B's eventual arrival.
            assert!(app
                .world_mut()
                .resource_mut::<Events<LoadingEvent>>()
                .drain()
                .any(|event| matches!(
                    event,
                    LoadingEvent::RealmResolved {
                        result: RealmLoadResult::Refused,
                        ..
                    }
                )));
            app.world_mut().resource_mut::<Wallet>().finalize_as_guest();
        }
        let (response, mut reply) = RpcResultSender::channel();
        if !direct {
            app.world_mut().send_event(ChangeRealmEvent::Request {
                target,
                new_realm: destination,
                content_server_override: None,
                response,
                report: false,
            });
        }
        let mut prompts_seen = 0;
        let start = Instant::now();
        let mut resumed = false;
        loop {
            app.update();
            if let Ok(prompt) = prompts.try_recv() {
                prompts_seen += 1;
                assert_eq!(prompt.world, "fixture.dcl.eth");
                if let Some((mut stream, response)) = late.take() {
                    // B has the prompt. Let A's permission response arrive before B answers.
                    let _ = stream.write_all(response.as_bytes());
                    app.update();
                }
                let answer = (!matches!(change, WelcomeCancel)).then(|| "fixture".to_owned());
                prompt.answer.send(answer).unwrap();
            }
            if loading.try_recv().is_ok() {
                // The destination answered /about, but its scene list is still pending.
                let ipfs = app.world().resource::<IpfsResource>();
                assert_eq!(ipfs.about_url().as_ref(), Some(&previous));
                assert!(async_std::task::block_on(ipfs.get_realm_info()).1.is_some());
                match change {
                    SignOut => app.world_mut().resource_mut::<Wallet>().disconnect(),
                    SwitchAccount | ReplacementSwitch | WelcomeSwitch => {
                        app.world_mut().resource_mut::<Wallet>().finalize_as_guest()
                    }
                    PlatformBan | WelcomeBan => {
                        let mut ban = PlatformBanStatus::new();
                        ban.apply_platform_ban(
                            Some(PlatformBanInfo::from_refusal("fixture ban")),
                            PlatformBanSource::SceneAdmissionRefusal,
                            0.0,
                        );
                        app.insert_resource(ban);
                    }
                    BootSwitch | BootSignOut => {
                        let first = app.world().resource::<Wallet>().address().unwrap();
                        if matches!(change, BootSignOut) {
                            app.world_mut().resource_mut::<Wallet>().disconnect();
                            for _ in 0..3 {
                                app.update();
                                assert!(app.world().contains_resource::<WorldHold>());
                                assert!(!app.world().contains_resource::<BootWorldRefusal>());
                            }
                        }
                        app.world_mut().resource_mut::<Wallet>().finalize_as_guest();
                        assert_ne!(app.world().resource::<Wallet>().address(), Some(first));
                        app.update();
                        assert!(app.world().contains_resource::<HeldWorldLink>());
                        assert_eq!(app.world().resource::<CurrentRealm>().about_url, previous);
                        assert!(app.world().resource::<WorldCommsSecret>().0.is_none());
                    }
                    SwitchAndTravel => {
                        // The first load stays paused until the engine sees the account
                        // switch and the next travel request in the same frame.
                        app.world_mut().resource_mut::<Wallet>().finalize_as_guest();
                        let target = RealmInitialLocation::Parcel {
                            parcel: IVec2::new(3, 4),
                            spawn_point: Some("door".to_owned()),
                        };
                        let (response, mut next) = RpcResultSender::channel();
                        app.world_mut().send_event(ChangeRealmEvent::Request {
                            target: target.clone(),
                            new_realm: format!("{base}/next"),
                            content_server_override: None,
                            response,
                            report: false,
                        });
                        app.update();
                        resume.send(()).unwrap();
                        assert_eq!(reply.poll_once().unwrap(), Some(Err(SUPERSEDED.to_owned())));
                        assert_eq!(app.world().resource::<CurrentRealm>().about_url, previous);
                        assert!(app.world().contains_resource::<WorldHold>());
                        assert!(app.world().resource::<WorldCommsSecret>().0.is_none());
                        assert_eq!(
                            *app.world().resource::<RealmInitialLocation>(),
                            RealmInitialLocation::None
                        );
                        loop {
                            if let Some(result) = next.poll_once().unwrap() {
                                result.expect("the new login's request should succeed");
                                break;
                            }
                            assert!(start.elapsed() < TIMEOUT);
                            std::thread::sleep(Duration::from_millis(1));
                            app.update();
                        }
                        assert_eq!(
                            app.world().resource::<CurrentRealm>().about_url,
                            format!("{base}/next/about")
                        );
                        assert_eq!(*app.world().resource::<RealmInitialLocation>(), target);
                        assert!(!app.world().contains_resource::<WorldHold>());
                        break;
                    }
                    WelcomeCancel => panic!("cancelled entry must not load the scene list"),
                    LatePermissions => {}
                }
                resume.send(()).unwrap();
                resumed = true;
            }
            if direct {
                let world = app.world();
                assert!(!world.contains_resource::<BootWorldRefusal>());
                if !world.contains_resource::<BootWorldRealm>() {
                    assert!(resumed);
                    assert_eq!(prompts_seen, 2);
                    assert!(!world.contains_resource::<WorldHold>());
                    assert!(!world.contains_resource::<HeldWorldLink>());
                    assert!(world.resource::<WorldCommsSecret>().0.is_some());
                    assert!(world
                        .resource::<CurrentRealm>()
                        .about_url
                        .ends_with("/world/fixture.dcl.eth/about"));
                    assert_eq!(
                        *world.resource::<RealmInitialLocation>(),
                        RealmInitialLocation::new(Some(parcel), None)
                    );
                    break;
                }
            } else if let Some(result) = reply.poll_once().unwrap() {
                if matches!(change, WelcomeCancel) {
                    assert_eq!(prompts_seen, 1);
                    assert_eq!(
                        result,
                        Err("this world needs a password to enter".to_owned())
                    );
                    let world = app.world();
                    assert_eq!(world.resource::<CurrentRealm>().about_url, previous);
                    assert!(world.resource::<WorldCommsSecret>().0.is_none());
                    assert!(!world.contains_resource::<WorldHold>());
                    assert!(!world.contains_resource::<HeldWorldLink>());
                    break;
                }
                assert!(resumed);
                let outcome = app
                    .world_mut()
                    .resource_mut::<Events<LoadingEvent>>()
                    .drain()
                    .find_map(|event| match event {
                        LoadingEvent::RealmResolved { result, .. } => Some(result),
                        _ => None,
                    })
                    .unwrap();
                let world = app.world();
                let current = &world.resource::<CurrentRealm>().about_url;
                let secret = &world.resource::<WorldCommsSecret>().0;
                assert_eq!(
                    world.resource::<IpfsResource>().about_url().as_ref(),
                    Some(current)
                );
                if !matches!(change, LatePermissions) {
                    let reason = if matches!(change, PlatformBan | WelcomeBan) {
                        REALM_CHANGE_BANNED
                    } else {
                        SUPERSEDED
                    };
                    assert_eq!(result, Err(reason.to_owned()));
                    assert!(matches!(outcome, RealmLoadResult::Refused));
                    assert_eq!(current, &previous);
                    assert!(secret.is_none());
                    if matches!(change, ReplacementSwitch) {
                        assert!(!world.contains_resource::<WorldHold>());
                        assert!(!world.contains_resource::<HeldWorldLink>());
                        assert!(!world.contains_resource::<BootWorldRealm>());
                        assert!(!world.contains_resource::<BootWorldRefusal>());
                    } else {
                        assert_eq!(world.contains_resource::<WorldHold>(), held);
                    }
                    if welcome {
                        if matches!(change, WelcomeBan) {
                            app.world_mut()
                                .resource_mut::<PlatformBanStatus>()
                                .apply_platform_ban(
                                    None,
                                    PlatformBanSource::SceneAdmissionRefusal,
                                    1.0,
                                );
                        }
                        app.update();
                        assert!(app.world().contains_resource::<WorldHold>());
                        assert!(app.world().contains_resource::<HeldWorldLink>());
                        assert!(!app.world().contains_resource::<BootWorldRealm>());
                        assert!(!app.world().contains_resource::<ipfs::InFlightRealmChange>());
                    }
                } else {
                    assert_eq!(prompts_seen, 1);
                    assert_eq!(result, Ok(()));
                    assert!(matches!(outcome, RealmLoadResult::Applied));
                    assert!(current.ends_with("/world/fixture.dcl.eth/about"));
                    assert!(secret.is_some());
                    assert!(!world.contains_resource::<WorldHold>());
                }
                break;
            }
            assert!(start.elapsed() < TIMEOUT);
            std::thread::sleep(Duration::from_millis(5));
        }
    }
    server.join().unwrap();
}
