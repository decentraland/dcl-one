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
    rpc::RpcResultSender,
    runtime_analytics::{LoadingEvent, RealmLoadResult},
    structs::{CurrentRealm, PreviewMode, WorldHold, WorldPasswordPrompter},
};
use ipfs::{
    change_realm,
    world_access::{WorldCommsSecret, SUPERSEDED},
    ChangeRealmEvent, IpfsIo, IpfsResource, RealmInitialLocation, ServerAbout,
};
use wallet::Wallet;

const TIMEOUT: Duration = Duration::from_secs(10);

#[test]
fn only_the_login_admitted_to_a_world_can_finish_loading_it() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    set_services([(Service::WorldsServer, base.as_str())]).unwrap();
    let (paused, loading) = mpsc::channel();
    let (resume, gate) = mpsc::channel();
    let cases = [
        (true, Some(Wallet::disconnect as fn(&mut Wallet))),
        (false, Some(Wallet::finalize_as_guest)),
        (true, None),
    ];
    let server = std::thread::spawn(move || {
        for _ in cases {
            for (path, body) in [
                (
                    "/permissions",
                    r#"{"permissions":{"access":{"type":"shared-secret"}}}"#,
                ),
                ("/comms", "{}"),
                ("/about", r#"{"configurations":{"map":{"sizes":[]}}}"#),
                ("/scenes", r#"{"total":0,"scenes":[]}"#),
            ] {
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
                if path == "/scenes" {
                    paused.send(()).unwrap();
                    gate.recv_timeout(TIMEOUT).unwrap();
                }
                // A cancelled load can close its connection before the response.
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        }
    });

    for (held, change) in cases {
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
            .add_systems(Update, change_realm);
        if held {
            app.insert_resource(WorldHold);
        }
        app.update();
        app.world()
            .resource::<IpfsResource>()
            .set_realm_about(ServerAbout::default());
        app.update();
        let previous = app.world().resource::<CurrentRealm>().about_url.clone();
        let (response, mut reply) = RpcResultSender::channel();
        app.world_mut().send_event(ChangeRealmEvent {
            new_realm: "fixture.dcl.eth".to_owned(),
            content_server_override: None,
            response,
            report: false,
        });
        let start = Instant::now();
        let mut resumed = false;
        loop {
            app.update();
            if let Ok(prompt) = prompts.try_recv() {
                prompt.answer.send(Some("fixture".to_owned())).unwrap();
            }
            if loading.try_recv().is_ok() {
                // The destination answered /about, but its scene list is still pending.
                let ipfs = app.world().resource::<IpfsResource>();
                assert_eq!(ipfs.about_url().as_ref(), Some(&previous));
                assert!(async_std::task::block_on(ipfs.get_realm_info()).1.is_some());
                if let Some(change) = change {
                    change(&mut app.world_mut().resource_mut::<Wallet>());
                }
                resume.send(()).unwrap();
                resumed = true;
            }
            if let Some(result) = reply.poll_once().unwrap() {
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
                if change.is_some() {
                    assert_eq!(result, Err(SUPERSEDED.to_owned()));
                    assert!(matches!(outcome, RealmLoadResult::Refused));
                    assert_eq!(current, &previous);
                    assert!(secret.is_none());
                    assert_eq!(world.contains_resource::<WorldHold>(), held);
                } else {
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
