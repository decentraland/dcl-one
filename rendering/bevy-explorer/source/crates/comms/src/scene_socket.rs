//! The scene socket: authoritative-scene traffic over a WebSocket to the relay the
//! multiplayer-server hosts, in place of the LiveKit scene room.
//!
//! One implementation, two roles. A client proves its wallet with a signed challenge, sends
//! what is queued on the transport to the scene's server and receives only from it. A server
//! (the headless engine, which dials the relay on loopback with the token its orchestrator
//! minted) receives each frame tagged with the sender's address and addresses its own frames to
//! one peer or to all.

use std::{
    collections::HashSet,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};

use anyhow::{anyhow, bail};
use bevy::{
    prelude::*,
    tasks::{IoTaskPool, Task},
};
use common::{structs::server_mode, util::TaskExt};
use dcl_component::proto_components::kernel::comms::rfc4;
use futures_util::{pin_mut, select, FutureExt};
use platform::IntoClientRequest;
use prost::Message;
use tokio::sync::mpsc::{Receiver, Sender};
use wallet::Wallet;

use crate::{
    global_crdt::{GlobalCrdtState, NetworkUpdate, NonPlayerUpdate, PlayerMessage, PlayerUpdate},
    Address, NetworkMessage, NetworkMessageRecipient, Transport, TransportType,
};

/// The identity scenes know the server by, on every transport.
const SERVER_IDENTITY: &str = "authoritative-server";

const CLIENT_DATA: u8 = 0x01;
const SERVER_DATA: u8 = 0x02;
const FROM_PEER: u8 = 0x10;
const PEER_JOINED: u8 = 0x11;
const PEER_LEFT: u8 = 0x12;
const TO_PEERS: u8 = 0x13;

const ADDRESS_BYTES: usize = 20;
const QUEUE: usize = 1000;
const RETRY_MIN_SECS: f64 = 0.5;
const RETRY_MAX_SECS: f64 = 5.0;

pub struct SceneSocketPlugin;

impl Plugin for SceneSocketPlugin {
    fn build(&self, app: &mut App) {
        app.add_systems(Update, drive_scene_socket);
    }
}

/// On a scene socket while the relay has welcomed it.
#[derive(Component)]
pub struct Open;

#[derive(Component)]
pub struct SceneSocketTransport {
    address: String,
    receiver: Option<Receiver<NetworkMessage>>,
    welcomed: Arc<AtomicBool>,
    retry_at: f64,
    failures: u32,
}

struct Closed {
    receiver: Receiver<NetworkMessage>,
    error: anyhow::Error,
}

#[derive(Component)]
struct SceneSocketConnection(Task<Closed>);

/// Makes `entity` a scene socket to `address`, feeding `context`.
pub(crate) fn start(commands: &mut Commands, entity: Entity, address: String, context: Entity) {
    let (sender, receiver) = tokio::sync::mpsc::channel(QUEUE);
    commands.entity(entity).try_insert((
        Transport {
            transport_type: TransportType::SceneSocket,
            sender,
            control: None,
            context,
        },
        SceneSocketTransport {
            address,
            receiver: Some(receiver),
            welcomed: default(),
            retry_at: 0.0,
            failures: 0,
        },
    ));
}

fn drive_scene_socket(
    mut commands: Commands,
    mut sockets: Query<(
        Entity,
        &mut SceneSocketTransport,
        Option<&mut SceneSocketConnection>,
        &Transport,
        Has<Open>,
    )>,
    wallet: Res<Wallet>,
    contexts: Query<&GlobalCrdtState>,
    time: Res<Time<Real>>,
) {
    let now = time.elapsed_secs_f64();
    for (entity, mut socket, connection, transport, open) in sockets.iter_mut() {
        if let Some(mut connection) = connection {
            let Some(closed) = connection.0.complete() else {
                if !open && socket.welcomed.load(Ordering::Relaxed) {
                    info!("scene socket connected");
                    commands.entity(entity).try_insert(Open);
                }
                continue;
            };
            let welcomed = socket.welcomed.swap(false, Ordering::Relaxed);
            socket.failures = if welcomed { 0 } else { socket.failures + 1 };
            let delay =
                (RETRY_MIN_SECS * f64::from(1u32 << socket.failures.min(4))).min(RETRY_MAX_SECS);
            // quiet while a scene is simply not served there: one line, then debug
            if welcomed || socket.failures == 1 {
                warn!("scene socket closed: {}; retrying", closed.error);
            } else {
                debug!("scene socket closed: {}; retrying", closed.error);
            }
            socket.receiver = Some(closed.receiver);
            socket.retry_at = now + delay;
            commands
                .entity(entity)
                .try_remove::<(SceneSocketConnection, Open)>();
            continue;
        }

        let Some(queued) = socket.receiver.as_mut() else {
            continue;
        };
        // nothing waits for a reconnect: scenes resend what they need, and avatar state goes stale
        while queued.try_recv().is_ok() {}
        if now < socket.retry_at {
            continue;
        }
        let Ok(context) = contexts.get(transport.context) else {
            continue;
        };
        let task = IoTaskPool::get().spawn(run(
            entity,
            socket.address.clone(),
            wallet.clone(),
            socket.receiver.take().unwrap(),
            context.get_sender(),
            socket.welcomed.clone(),
        ));
        commands
            .entity(entity)
            .try_insert(SceneSocketConnection(task));
    }
}

async fn run(
    transport_id: Entity,
    address: String,
    wallet: Wallet,
    mut receiver: Receiver<NetworkMessage>,
    sender: Sender<NetworkUpdate>,
    welcomed: Arc<AtomicBool>,
) -> Closed {
    let mut peers = HashSet::new();
    let result = connection(
        transport_id,
        address,
        wallet,
        &mut receiver,
        &sender,
        &welcomed,
        &mut peers,
    )
    .await;
    // the relay tells a server who is present; without it nobody is
    for address in peers {
        let _ = sender
            .send(NetworkUpdate::PlayerLeft {
                transport_id,
                address,
            })
            .await;
    }
    Closed {
        receiver,
        error: result.err().unwrap_or_else(|| anyhow!("connection closed")),
    }
}

async fn connection(
    transport_id: Entity,
    address: String,
    wallet: Wallet,
    receiver: &mut Receiver<NetworkMessage>,
    sender: &Sender<NetworkUpdate>,
    welcomed: &AtomicBool,
    peers: &mut HashSet<Address>,
) -> Result<(), anyhow::Error> {
    let serving = server_mode();
    let mut stream = platform::websocket_low_latency(address.into_client_request()?).await?;

    loop {
        let Some(message) = stream.next().await else {
            bail!("closed during handshake")
        };
        let message = message?;
        if !message.is_text() {
            // a close frame: the scene is not served there, or the proof was rejected
            bail!("refused during handshake")
        }
        let message: serde_json::Value = serde_json::from_str(&message.into_text()?)?;
        match message["type"].as_str() {
            Some("welcome") => break,
            Some("challenge") if !serving => {
                let challenge = message["challenge"].as_str().unwrap_or_default();
                // only ever a fresh relay nonce: never sign a payload that could mean something
                if !challenge.starts_with("dcl-") {
                    bail!("invalid challenge to sign");
                }
                let chain = wallet.sign_message(challenge.to_owned()).await?;
                let auth = serde_json::json!({ "type": "auth", "authChain": chain });
                stream.send(auth.to_string().into()).await?;
            }
            other => bail!("unexpected handshake message: {other:?}"),
        }
    }
    welcomed.store(true, Ordering::Relaxed);

    let (mut write, mut read) = stream.split();

    let f_write = async move {
        while let Some(message) = receiver.recv().await {
            if let Some(frame) = outbound_frame(&message, serving) {
                write.send(frame.into()).await?;
            }
        }
        Ok::<(), anyhow::Error>(())
    }
    .fuse();

    let f_read = async move {
        while let Some(frame) = read.next().await {
            let frame = frame?;
            if !frame.is_binary() {
                continue;
            }
            let frame = frame.into_data();
            let update = if serving {
                server_update(transport_id, &frame, peers)
            } else {
                client_update(transport_id, &frame)
            };
            if let Some(update) = update {
                sender
                    .send(update)
                    .await
                    .map_err(|_| anyhow!("context closed"))?;
            }
        }
        Ok(())
    }
    .fuse();

    pin_mut!(f_read, f_write);
    select! {
        result = f_read => result,
        result = f_write => result,
    }
}

fn outbound_frame(message: &NetworkMessage, serving: bool) -> Option<Vec<u8>> {
    let body = message.message.to_rfc4()?;
    if !serving {
        // a client has one counterpart here, whatever the message was addressed to
        return Some([&[CLIENT_DATA][..], &body[..]].concat());
    }
    match message.recipient {
        NetworkMessageRecipient::All => Some([&[TO_PEERS, 0][..], &body[..]].concat()),
        NetworkMessageRecipient::Peer(address) => {
            Some([&[TO_PEERS, 1][..], address.as_slice(), &body[..]].concat())
        }
        NetworkMessageRecipient::AuthServer | NetworkMessageRecipient::MessageRouter => None,
    }
}

fn packet(body: &[u8]) -> Option<rfc4::packet::Message> {
    match rfc4::Packet::decode(body) {
        Ok(packet) => packet.message,
        Err(e) => {
            warn!("scene socket: undecodable packet: {e}");
            None
        }
    }
}

fn client_update(transport_id: Entity, frame: &[u8]) -> Option<NetworkUpdate> {
    let (&SERVER_DATA, body) = frame.split_first()? else {
        return None;
    };
    Some(NetworkUpdate::NonPlayer(NonPlayerUpdate {
        transport_id,
        address: SERVER_IDENTITY.to_owned(),
        message: packet(body)?,
    }))
}

fn server_update(
    transport_id: Entity,
    frame: &[u8],
    peers: &mut HashSet<Address>,
) -> Option<NetworkUpdate> {
    let (&kind, rest) = frame.split_first()?;
    if rest.len() < ADDRESS_BYTES {
        return None;
    }
    let (address, body) = rest.split_at(ADDRESS_BYTES);
    let address = Address::from_slice(address);
    match kind {
        FROM_PEER => Some(
            PlayerUpdate {
                transport_id,
                message: PlayerMessage::PlayerData(packet(body)?),
                address,
            }
            .into(),
        ),
        PEER_JOINED => {
            peers.insert(address);
            Some(
                PlayerUpdate {
                    transport_id,
                    message: PlayerMessage::Joined,
                    address,
                }
                .into(),
            )
        }
        PEER_LEFT => {
            peers.remove(&address);
            Some(NetworkUpdate::PlayerLeft {
                transport_id,
                address,
            })
        }
        _ => None,
    }
}
