//! A private, empty realm with a real Pulse ENet server for the live replication benchmarks.
//! The HTTP service describes the realm and serves empty scene lists. It has no content database,
//! gatekeeper, archipelago connector or LiveKit service.

use std::net::SocketAddr;

use anyhow::{Context, Result, ensure};
use axum::extract::State;
use axum::routing::{get, post};
use axum::{Json, Router};
use catalyst_comms::pulse::PulseServer;
use catalyst_comms::pulse::server::{ENET_CAPACITY, ENET_CAPACITY_U32};
use catalyst_comms::pulse::transport::{Host, HostConfig, Transports};
use clap::Parser;
use serde_json::{Value, json};
use tokio::net::TcpListener;

#[derive(Parser)]
#[command(about = "An empty private realm and a real Pulse ENet server for replication benchmarks")]
struct Arguments {
    /// The API's actual loopback address, behind the explorer's API fault link.
    #[arg(long, default_value = "127.0.0.1:5210")]
    api: SocketAddr,
    /// The Pulse server's actual loopback address, behind the explorers' UDP fault links.
    #[arg(long, default_value = "127.0.0.1:5217")]
    pulse: SocketAddr,
    /// The public API front in the comms-e2e stack file. Advertised to clients in /about.
    #[arg(long, default_value = "127.0.0.1:6210")]
    api_front: SocketAddr,
}

impl Arguments {
    fn validate(&self) -> Result<()> {
        ensure!(self.api.ip().is_loopback(), "--api must bind loopback");
        ensure!(self.pulse.ip().is_loopback(), "--pulse must bind loopback");
        ensure!(
            !self.api_front.ip().is_unspecified()
                && !self.api_front.ip().is_multicast()
                && self.api_front.port() != 0,
            "--api-front must name a reachable, nonzero relay address"
        );
        Ok(())
    }
}

async fn about(State(front): State<SocketAddr>) -> Json<Value> {
    Json(json!({
        "healthy": true,
        "acceptingUsers": true,
        "content": { "healthy": true, "publicUrl": format!("http://{front}/content") },
        "lambdas": { "healthy": true, "publicUrl": format!("http://{front}/lambdas") },
        "configurations": {
            "realmName": "comms-e2e-private-replication",
            "networkId": 1,
            "scenesUrn": [],
            "globalScenesUrn": [],
            "map": {
                "minimapEnabled": false,
                "sizes": [{ "left": -150, "right": 150, "top": 150, "bottom": -150 }]
            }
        },
        "comms": { "healthy": true, "protocol": "v3", "fixedAdapter": "offline:offline" }
    }))
}

async fn empty_list() -> Json<Value> {
    Json(json!([]))
}

async fn empty_scenes() -> Json<Value> {
    Json(json!({ "scenes": [], "total": 0 }))
}

async fn status() -> Json<Value> {
    Json(json!({ "healthy": true, "realm": "comms-e2e-private-replication" }))
}

fn api(front: SocketAddr) -> Router {
    Router::new()
        .route("/", get(status))
        .route("/status", get(status))
        .route("/about", get(about))
        .route("/content/entities/active", post(empty_list))
        .route("/content/entities/active/scenes", get(empty_list))
        .route("/scenes", get(empty_scenes))
        .route("/lambdas/profiles/{*path}", get(empty_list))
        .with_state(front)
}

#[tokio::main]
#[allow(
    clippy::print_stdout,
    reason = "the fixture reports bound addresses on the terminal"
)]
async fn main() -> Result<()> {
    let args = Arguments::parse();
    args.validate()?;
    let listener = TcpListener::bind(args.api)
        .await
        .context("binding the API")?;
    let enet = Host::bind(HostConfig {
        bind: args.pulse,
        max_peers: ENET_CAPACITY,
        channel_limit: 8,
    })
    .await
    .context("binding Pulse ENet")?;
    println!("Private realm API: http://{}", listener.local_addr()?);
    println!("Pulse ENet: {}", enet.local_addr()?);
    println!("Advertised API front: http://{}", args.api_front);
    let transports = Transports::enet_only(enet, ENET_CAPACITY_U32);
    tokio::select! {
        result = async { axum::serve(listener, api(args.api_front)).await } => result.context("serving the private API"),
        result = PulseServer::new().serve(transports, 50) => result.context("serving Pulse ENet"),
        result = tokio::signal::ctrl_c() => result.context("waiting for shutdown"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bind_addresses_must_stay_on_loopback() -> Result<()> {
        let mut args = Arguments::try_parse_from(["replication_stack"])?;
        args.validate()?;
        args.api = "0.0.0.0:5210".parse()?;
        assert!(args.validate().is_err());
        args.api = "127.0.0.1:5210".parse()?;
        args.pulse = "0.0.0.0:5217".parse()?;
        assert!(args.validate().is_err());
        Ok(())
    }

    #[tokio::test]
    async fn about_advertises_the_front_and_no_scenes_or_room_adapter() -> Result<()> {
        let front = "127.0.0.1:6210".parse()?;
        let Json(about) = about(State(front)).await;
        assert_eq!(
            about["content"]["publicUrl"],
            "http://127.0.0.1:6210/content"
        );
        assert_eq!(
            about["lambdas"]["publicUrl"],
            "http://127.0.0.1:6210/lambdas"
        );
        assert_eq!(about["comms"]["fixedAdapter"], "offline:offline");
        assert_eq!(about["configurations"]["scenesUrn"], json!([]));
        let Json(scenes) = empty_scenes().await;
        assert_eq!(scenes, json!({ "scenes": [], "total": 0 }));
        Ok(())
    }
}
