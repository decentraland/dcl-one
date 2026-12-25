//! The private stack of a replication run and the server of its web builds.
#![allow(clippy::unwrap_used, reason = "test support")]

mod support;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use catalyst_comms_e2e::engine::{Ctx, Transport, expect_or};
use catalyst_comms_e2e::pulse::PulseBot;
use catalyst_comms_e2e::site::Site;
use catalyst_comms_e2e::stand::{REALM, Stand};

const SOON: Duration = Duration::from_secs(5);

/// Two bots meet on the stand. Over WebTransport the client accepts the server only by the
/// certificate hash the stand gives out.
#[tokio::test(flavor = "multi_thread")]
async fn both_transports_admit_players_who_see_each_other() {
    let stand = Stand::start().await.unwrap();
    let stack = Arc::new(stand.stack().unwrap());
    for transport in [Transport::Enet, Transport::WebTransport] {
        let ctx = Ctx::new_on(
            stack.clone(),
            &format!("stand-{}-{transport:?}", std::process::id()),
            "stand",
            0,
            1,
            std::env::temp_dir().join("comms-e2e-tests"),
            transport,
        );
        let realm = ctx.realm("track");
        let (alice_id, bob_id) = (ctx.identity(0), ctx.identity(1));
        let alice = PulseBot::enter(&ctx, "alice", &alice_id).await.unwrap();
        alice.teleport(&realm, [8.0, 0.0, 8.0]).unwrap();
        let bob = PulseBot::enter(&ctx, "bob", &bob_id).await.unwrap();
        bob.teleport(&realm, [10.0, 0.0, 9.0]).unwrap();
        expect_or(&ctx, "alice sees bob", SOON, || {
            alice.alive()?;
            alice
                .view()
                .of(&bob_id.address())
                .map(|_| ())
                .ok_or_else(|| "nobody".to_owned())
        })
        .await
        .unwrap();
    }
    stand.ensure_running().unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn another_certificate_hash_is_refused() {
    let stand = Stand::start().await.unwrap();
    let mut stack = stand.stack().unwrap();
    let target = stack.pulse_webtransport.as_mut().unwrap();
    target.certificate_hash = Some("00".repeat(32));
    let ctx = support::ctx_on_stack(Arc::new(stack), Transport::WebTransport, "wrong-hash");
    let entered = PulseBot::enter(&ctx, "alice", &ctx.identity(0)).await;
    assert!(entered.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn every_stand_has_ports_and_a_certificate_of_its_own() {
    let (one, other) = (Stand::start().await.unwrap(), Stand::start().await.unwrap());
    assert_ne!(one.enet, other.enet);
    assert_ne!(one.certificate_hash, other.certificate_hash);
    let about: serde_json::Value = reqwest::get(format!("http://{}/about", one.api))
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(about["configurations"]["realmName"], REALM);
    assert_eq!(
        about["content"]["publicUrl"],
        format!("http://{}/content", one.api)
    );
}

fn build(name: &str, info: Option<&str>) -> PathBuf {
    let directory = std::env::temp_dir().join(format!("site-{name}-{}", std::process::id()));
    std::fs::create_dir_all(&directory).unwrap();
    std::fs::write(directory.join("index.html"), "<!doctype html>").unwrap();
    std::fs::write(directory.join("engine.wasm"), b"\0asm").unwrap();
    if let Some(info) = info {
        std::fs::write(directory.join("build-info.json"), info).unwrap();
    }
    directory
}

#[tokio::test]
async fn a_web_build_is_served_isolated() {
    let directory = build("isolated", Some(r#"{"revision":"1a2b3c4d+overlay"}"#));
    let site = Site::serve(&directory, Some("1a2b3c4d")).await.unwrap();
    assert_eq!(site.revision, "1a2b3c4d+overlay");
    for (path, kind) in [("", "text/html"), ("engine.wasm", "application/wasm")] {
        let answer = reqwest::get(format!("http://{}/{path}", site.address))
            .await
            .unwrap();
        assert!(answer.status().is_success(), "{path}");
        let header = |name: &str| answer.headers()[name].to_str().unwrap().to_owned();
        assert_eq!(header("content-type"), kind);
        assert_eq!(header("cross-origin-opener-policy"), "same-origin");
        assert_eq!(header("cross-origin-embedder-policy"), "credentialless");
        assert_eq!(header("cross-origin-resource-policy"), "cross-origin");
        assert_eq!(header("cache-control"), "no-store");
    }
    std::fs::remove_dir_all(&directory).unwrap();
}

#[tokio::test]
async fn a_directory_that_is_not_the_expected_build_is_refused() {
    let refused = async |directory: &PathBuf, expected| {
        let error = Site::serve(directory, expected).await.err().unwrap();
        format!("{error:#}")
    };
    let other = build("other", Some(r#"{"revision":"1a2b3c4d"}"#));
    let error = refused(&other, Some("ffff")).await;
    assert!(error.contains("is 1a2b3c4d, not ffff"), "{error}");
    let silent = build("silent", None);
    let error = refused(&silent, None).await;
    assert!(error.contains("no build-info.json"), "{error}");
    let empty = std::env::temp_dir().join(format!("site-empty-{}", std::process::id()));
    std::fs::create_dir_all(&empty).unwrap();
    let error = refused(&empty, None).await;
    assert!(error.contains("no index.html"), "{error}");
    for directory in [other, silent, empty] {
        std::fs::remove_dir_all(directory).unwrap();
    }
}
