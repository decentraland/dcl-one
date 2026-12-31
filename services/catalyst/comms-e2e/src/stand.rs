//! A private stack inside this process: a real Pulse server on ENet and WebTransport, and an empty
//! realm for the clients that need no scene. It has no content database, gatekeeper, archipelago
//! connector or LiveKit service.

use std::net::{Ipv4Addr, SocketAddr};

use anyhow::{Context, Result, ensure};
use axum::extract::State;
use axum::routing::{get, post};
use axum::{Json, Router};
use catalyst_comms::pulse::PulseServer;
use catalyst_comms::pulse::hardening::DisconnectReason;
use catalyst_comms::pulse::server::{ENET_CAPACITY, ENET_CAPACITY_U32, WT_CAPACITY};
use catalyst_comms::pulse::transport::webtransport::{WtConfig, WtHost};
use catalyst_comms::pulse::transport::{Host, HostConfig, Transports};
use chrono::{Datelike, Utc};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;

use crate::stack::{Stack, WebTransportTarget};

/// The realm the stand describes.
pub const REALM: &str = "comms-e2e-private-replication";
/// Pulse's simulation tick, as deployed.
const TICK_MS: u64 = 50;
/// How long the certificate is good for. A browser accepts one it is told the hash of only when it
/// is valid for at most 14 days.
const CERTIFICATE_DAYS: i64 = 10;

/// The running stack; dropping it ends it.
pub struct Stand {
    /// The empty realm: `/about`, and a content server and lambdas with nothing in them.
    pub api: SocketAddr,
    pub enet: SocketAddr,
    pub webtransport: SocketAddr,
    /// SHA-256 of the WebTransport certificate, hex.
    pub certificate_hash: String,
    tasks: [JoinHandle<()>; 2],
}

impl Drop for Stand {
    fn drop(&mut self) {
        self.tasks.iter().for_each(JoinHandle::abort);
    }
}

impl Stand {
    /// Starts the stack on free loopback ports, with a certificate made for it.
    pub async fn start() -> Result<Self> {
        Self::with_server(PulseServer::new()).await
    }

    pub async fn with_server(server: PulseServer) -> Result<Self> {
        let loopback = SocketAddr::from((Ipv4Addr::LOCALHOST, 0));
        let listener = TcpListener::bind(loopback)
            .await
            .context("binding the realm's API")?;
        let api = listener.local_addr()?;
        let certificate = Certificate::new()?;
        let certificate_hash = certificate.hash;
        // the QUIC host runs a runtime of its own, which cannot start inside this one
        let (host, events) = tokio::task::spawn_blocking(move || {
            WtHost::start(WtConfig {
                bind_addr: loopback,
                cert_pem: certificate.pem,
                key_pem: certificate.key_pem,
                slot_base: ENET_CAPACITY_U32,
                slot_capacity: WT_CAPACITY,
                max_datagram_bytes: 1200,
                max_message_bytes: 4096,
                service_timeout_ms: 1,
                server_full_reason: DisconnectReason::ServerFull.code(),
            })
        })
        .await?
        .context("binding Pulse over WebTransport")?;
        let webtransport = host.local_addr();
        let enet = Host::bind(HostConfig {
            bind: loopback,
            max_peers: ENET_CAPACITY,
            channel_limit: 8,
        })
        .await
        .context("binding Pulse over ENet")?;
        let enet_address = enet.local_addr()?;
        let transports = Transports::with_webtransport(enet, ENET_CAPACITY_U32, host, events);
        let pulse = tokio::spawn(async move {
            let _ = server.serve(transports, TICK_MS).await;
        });
        let realm = tokio::spawn(async move {
            let _ = axum::serve(listener, realm(api)).await;
        });
        Ok(Self {
            api,
            enet: enet_address,
            webtransport,
            certificate_hash,
            tasks: [pulse, realm],
        })
    }

    /// Fails once either server has ended: nothing measured after that means anything.
    pub fn ensure_running(&self) -> Result<()> {
        ensure!(
            !self.tasks.iter().any(JoinHandle::is_finished),
            "the private stack ended"
        );
        Ok(())
    }

    /// The stack as the bots and the headless explorer take it.
    pub fn stack(&self) -> Result<Stack> {
        let mut stack = Stack::pulse_only(self.enet);
        stack.api = Some(format!("http://{}", self.api).parse()?);
        stack.pulse_webtransport = Some(WebTransportTarget {
            url: format!("https://{}/", self.webtransport).parse()?,
            certificate_hash: Some(self.certificate_hash.clone()),
        });
        Ok(stack)
    }
}

struct Certificate {
    pem: String,
    key_pem: String,
    hash: String,
}

impl Certificate {
    fn new() -> Result<Self> {
        let day = |offset: i64| {
            let date = (Utc::now() + chrono::Duration::days(offset)).date_naive();
            Ok::<_, anyhow::Error>(rcgen::date_time_ymd(
                date.year(),
                u8::try_from(date.month())?,
                u8::try_from(date.day())?,
            ))
        };
        let names = ["localhost", "127.0.0.1"].map(str::to_owned);
        let mut params = rcgen::CertificateParams::new(names)?;
        // from yesterday's midnight, so a clock a little behind does not matter
        params.not_before = day(-1)?;
        params.not_after = day(CERTIFICATE_DAYS)?;
        let key = rcgen::KeyPair::generate()?;
        let certificate = params.self_signed(&key)?;
        Ok(Self {
            pem: certificate.pem(),
            key_pem: key.serialize_pem(),
            hash: hex::encode(Sha256::digest(certificate.der().as_ref())),
        })
    }
}

async fn about(State(api): State<SocketAddr>) -> Json<Value> {
    Json(json!({
        "healthy": true,
        "acceptingUsers": true,
        "content": { "healthy": true, "publicUrl": format!("http://{api}/content") },
        "lambdas": { "healthy": true, "publicUrl": format!("http://{api}/lambdas") },
        "configurations": {
            "realmName": REALM,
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
    Json(json!({ "healthy": true, "realm": REALM }))
}

fn realm(api: SocketAddr) -> Router {
    Router::new()
        .route("/", get(status))
        .route("/status", get(status))
        .route("/about", get(about))
        .route("/content/entities/active", post(empty_list))
        .route("/content/entities/active/scenes", get(empty_list))
        .route("/scenes", get(empty_scenes))
        .route("/lambdas/profiles/{*path}", get(empty_list))
        .with_state(api)
}
