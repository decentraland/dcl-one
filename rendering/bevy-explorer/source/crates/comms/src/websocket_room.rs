use anyhow::{anyhow, bail};
use bevy::{
    prelude::*,
    tasks::{IoTaskPool, Task},
};
use bimap::BiMap;
use futures_util::{pin_mut, select, FutureExt};
use http::HeaderValue;
use platform::IntoClientRequest;
use prost::Message;
use tokio::sync::mpsc::{Receiver, UnboundedSender};

use common::util::{dcl_assert, AsH160, TaskExt};
use dcl_component::proto_components::kernel::comms::{
    rfc4,
    rfc5::{
        ws_packet, WsChallengeRequired, WsIdentification, WsPacket, WsPeerUpdate, WsSignedChallenge,
    },
};
use wallet::Wallet;

use crate::{
    global_crdt::{NetworkUpdate, PlayerMessage},
    profile::CurrentUserProfile,
    room_connection::{
        AdmissionError, ConnectionHealth, CredentialRequest, FailureKind, NeedsAdapter,
        RoomRecovery,
    },
    Transport, TransportType,
};

use super::{
    global_crdt::{GlobalCrdtState, PlayerUpdate},
    NetworkMessage,
};

pub struct WebsocketRoomPlugin;

impl Plugin for WebsocketRoomPlugin {
    fn build(&self, app: &mut App) {
        app.add_systems(
            Update,
            (connect_websocket, reconnect_websocket, start_ws_room),
        );
        app.add_event::<StartWsRoom>();
    }
}

#[derive(Event)]
pub struct StartWsRoom {
    pub entity: Entity,
    pub address: String,
    /// crdt context this room's transport feeds
    pub context: Entity,
}

#[derive(Component)]
#[require(RoomRecovery)]
pub struct WebsocketRoomTransport {
    pub address: String,
    pub receiver: Option<Receiver<NetworkMessage>>,
}

#[derive(Component)]
pub struct WebSocketConnection(Task<(Receiver<NetworkMessage>, anyhow::Error)>);

pub fn start_ws_room(
    mut commands: Commands,
    mut room_events: EventReader<StartWsRoom>,
    current_profile: Res<CurrentUserProfile>,
) {
    // one per room: a preview's realm room and its scene room can start in the same frame
    for ev in room_events.read() {
        info!("starting ws-room protocol");
        let (sender, receiver) = tokio::sync::mpsc::channel(1000);

        // Never announce an edit still deploying.
        if let Some(current_profile) = current_profile.peer_profile() {
            let response = rfc4::Packet {
                message: Some(rfc4::packet::Message::ProfileVersion(
                    rfc4::AnnounceProfileVersion {
                        profile_version: current_profile.version,
                    },
                )),
                protocol_version: 100,
            };
            let _ = sender.try_send(NetworkMessage::reliable(&response));
        }

        let Ok(mut entity) = commands.get_entity(ev.entity) else {
            continue;
        };
        entity.try_remove::<WebSocketConnection>();
        entity.try_insert((
            Transport {
                transport_type: TransportType::WebsocketRoom,
                sender,
                control: None,
                context: ev.context,
            },
            WebsocketRoomTransport {
                address: ev.address.to_owned(),
                receiver: Some(receiver),
            },
        ));
    }
}

fn connect_websocket(
    mut commands: Commands,
    mut new_websockets: Query<
        (
            Entity,
            &mut WebsocketRoomTransport,
            &Transport,
            &RoomRecovery,
        ),
        (Without<WebSocketConnection>, Without<NeedsAdapter>),
    >,
    wallet: Res<Wallet>,
    contexts: Query<&GlobalCrdtState>,
    time: Res<Time>,
) {
    for (transport_id, mut new_transport, transport, recovery) in new_websockets.iter_mut() {
        if !recovery.can_retry(time.elapsed_secs_f64()) {
            continue;
        }
        let Ok(player_state) = contexts.get(transport.context) else {
            continue;
        };
        let remote_address = new_transport.address.to_owned();
        let wallet = wallet.clone();
        let Some(receiver) = new_transport.receiver.take() else {
            continue;
        };
        let sender = player_state.get_sender();
        let health = ConnectionHealth::default();
        let task = IoTaskPool::get().spawn(websocket_room_handler(
            transport_id,
            remote_address,
            wallet,
            receiver,
            sender,
            health.clone(),
        ));
        commands
            .entity(transport_id)
            .try_insert((WebSocketConnection(task), health));
    }
}

fn reconnect_websocket(
    mut commands: Commands,
    mut websockets: Query<(
        Entity,
        &mut WebsocketRoomTransport,
        &mut WebSocketConnection,
        &mut RoomRecovery,
        &ConnectionHealth,
        Has<CredentialRequest>,
    )>,
    time: Res<Time>,
) {
    for (entity, mut transport, mut connection, mut recovery, health, refreshable) in
        &mut websockets
    {
        if health.is_connected() && recovery.failure == Some(FailureKind::Transient) {
            recovery.failure = None;
        }
        if let Some((receiver, error)) = connection.0.complete() {
            let error = error
                .downcast_ref::<AdmissionError>()
                .cloned()
                .unwrap_or(AdmissionError::new(FailureKind::Transient));
            commands.entity(entity).try_remove::<WebSocketConnection>();
            if refreshable && !error.terminal() {
                // The fresh address brings its own channel (`start_ws_room`): with this one
                // handed back, a dial could start on it and outlive the refresh.
                commands.entity(entity).try_insert(NeedsAdapter);
            } else {
                transport.receiver = Some(receiver);
            }
            warn!(?entity, kind = ?error.kind, "websocket room disconnected");
            recovery.fail(time.elapsed_secs_f64(), error);
        }
    }
}

async fn websocket_room_handler(
    transport_id: Entity,
    remote_address: String,
    wallet: Wallet,
    mut receiver: Receiver<NetworkMessage>,
    sender: UnboundedSender<NetworkUpdate>,
    health: ConnectionHealth,
) -> (Receiver<NetworkMessage>, anyhow::Error) {
    let _health_lifetime = health.reset_on_drop();
    let res = websocket_room_handler_inner(
        transport_id,
        remote_address,
        wallet,
        &mut receiver,
        sender,
        &health,
    )
    .await;
    (receiver, res.err().unwrap_or(anyhow!("connection closed")))
}

async fn websocket_room_handler_inner(
    transport_id: Entity,
    remote_address: String,
    wallet: Wallet,
    receiver: &mut Receiver<NetworkMessage>,
    sender: UnboundedSender<NetworkUpdate>,
    health: &ConnectionHealth,
) -> Result<(), anyhow::Error> {
    debug!("connecting websocket room");

    let remote_address = if remote_address.starts_with("ws:") || remote_address.starts_with("wss:")
    {
        remote_address
    } else {
        format!("wss://{remote_address}")
    };

    crate::adapter::validate_url(&remote_address)?;
    let mut request = remote_address.into_client_request()?;
    request
        .headers_mut()
        .append("Sec-WebSocket-Protocol", HeaderValue::from_static("rfc5"));

    let mut stream = platform::websocket(request).await?;
    debug!("<< stream connected");

    // send peer identification
    let ident = WsPacket {
        message: Some(ws_packet::Message::PeerIdentification(WsIdentification {
            address: format!(
                "{:#x}",
                wallet.address().ok_or(anyhow!("wallet not connected"))?
            ),
        })),
    };
    stream.send(ident.encode_to_vec().into()).await?;
    debug!(">> ident sent: {ident:?}");

    // challenge / welcome
    let from_alias;
    let mut foreign_aliases;
    loop {
        let Some(response) = stream.next().await else {
            bail!("stream closed unexpectedly awaiting challenge")
        };
        let response = response?;
        let response = WsPacket::decode(response.into_data().as_slice())?;
        let Some(message) = response.message else {
            bail!("received empty packet")
        };

        match message {
            ws_packet::Message::WelcomeMessage(welcome) => {
                health.connected();
                debug!("websocket welcome received");
                from_alias = welcome.alias;
                foreign_aliases = BiMap::from_iter(welcome.peer_identities.into_iter().flat_map(
                    |(alias, address)| {
                        if let Some(h160) = address.as_h160() {
                            Some((alias, h160))
                        } else {
                            warn!("failed to parse hash: {}", address);
                            None
                        }
                    },
                ));
                break;
            }
            ws_packet::Message::ChallengeMessage(WsChallengeRequired {
                challenge_to_sign, ..
            }) => {
                // send challenge response
                debug!("websocket challenge received");

                if !challenge_to_sign.starts_with("dcl-") {
                    error!("invalid challenge to sign");
                    return Err(anyhow!("invalid challenge to sign"));
                }

                // sign challenge
                let chain = wallet.sign_message(challenge_to_sign).await?;
                let auth_chain_json = serde_json::to_string(&chain)?;
                debug!("websocket auth chain created");

                // send response
                let message = WsPacket {
                    message: Some(ws_packet::Message::SignedChallengeForServer(
                        WsSignedChallenge { auth_chain_json },
                    )),
                };
                let message = message.encode_to_vec();
                stream.send(message.into()).await?;
                debug!(">> auth chain sent");
            }
            _ => bail!("unexpected message during handshake: {message:?}"),
        }
    }
    dcl_assert!(from_alias != u32::MAX);

    // Register everyone the welcome listed. Membership is otherwise implied by a `PlayerUpdate`
    // arriving, so a peer who joined before us and then says nothing would go unrecorded.
    // collected first: the `BiMap` iterator isn't `Send`, so it can't be held across the await
    let joined: Vec<_> = foreign_aliases.right_values().copied().collect();
    for address in joined {
        sender
            .send(
                PlayerUpdate {
                    transport_id,
                    message: PlayerMessage::Joined,
                    address,
                }
                .into(),
            )
            .map_err(|_| anyhow!("Send error"))?;
    }

    let (mut write, mut read) = stream.split();

    // wrap and transmit outbound messages
    let f_write = async move {
        while let Some(next) = receiver.recv().await {
            let Some(body) = next.message.to_rfc4() else {
                continue;
            };
            let packet = WsPacket {
                message: Some(ws_packet::Message::PeerUpdateMessage(WsPeerUpdate {
                    from_alias,
                    body,
                    unreliable: next.unreliable,
                    recipients: next.recipient.identities(),
                })),
            };
            let mut buf = Vec::default();
            packet.encode(&mut buf)?;
            write.send(buf.into()).await?;
        }

        Ok::<(), anyhow::Error>(())
    }
    .fuse();

    // unwrap and forward inbound messages
    let f_read = async move {
        while let Some(next) = read.next().await {
            let next = next?;
            let next = WsPacket::decode(next.into_data().as_slice())?;
            let Some(message) = next.message else {
                bail!("received empty packet")
            };

            match message {
                ws_packet::Message::ChallengeMessage(_)
                | ws_packet::Message::PeerIdentification(_)
                | ws_packet::Message::SignedChallengeForServer(_)
                | ws_packet::Message::WelcomeMessage(_) => {
                    warn!("unexpected bau message: {message:?}");
                    continue;
                }
                ws_packet::Message::PeerJoinMessage(peer) => {
                    debug!("peer joined: {} -> {}", peer.alias, peer.address);
                    if let Some(h160) = peer.address.as_h160() {
                        foreign_aliases.insert(peer.alias, h160);
                        // presence, without waiting for them to send anything
                        sender
                            .send(
                                PlayerUpdate {
                                    transport_id,
                                    message: PlayerMessage::Joined,
                                    address: h160,
                                }
                                .into(),
                            )
                            .map_err(|_| anyhow!("Send error"))?;
                    } else {
                        warn!("failed to parse hash: {}", peer.address);
                    }
                }
                ws_packet::Message::PeerLeaveMessage(peer) => {
                    debug!(
                        "peer left: {} -> {:?}",
                        peer.alias,
                        foreign_aliases.get_by_left(&peer.alias)
                    );
                    if let Some((_, address)) = foreign_aliases.remove_by_left(&peer.alias) {
                        sender
                            .send(NetworkUpdate::PlayerLeft {
                                transport_id,
                                address,
                            })
                            .map_err(|_| anyhow!("Send error"))?;
                    }
                }
                ws_packet::Message::PeerUpdateMessage(update) => {
                    let packet = match rfc4::Packet::decode(update.body.as_slice()) {
                        Ok(packet) => packet,
                        Err(e) => {
                            warn!("unable to parse packet body: {e}");
                            continue;
                        }
                    };
                    let Some(message) = packet.message else {
                        warn!("received empty packet body");
                        continue;
                    };

                    let Some(address) = foreign_aliases.get_by_left(&update.from_alias).cloned()
                    else {
                        debug!("received packet for unknown alias {}", update.from_alias);
                        continue;
                    };

                    debug!(
                        "[tid: {:?}] received message {:?} from {:?}",
                        transport_id, message, address
                    );
                    sender
                        .send(
                            PlayerUpdate {
                                transport_id,
                                message: PlayerMessage::PlayerData(message),
                                address,
                            }
                            .into(),
                        )
                        .map_err(|_| anyhow!("Send error"))?;
                }
                ws_packet::Message::PeerKicked(_) => {
                    return Err(AdmissionError::new(FailureKind::Denied).into());
                }
            }
        }

        Ok(())
    }
    .fuse();

    // until either stream is broken
    pin_mut!(f_read, f_write);
    select! {
        read_res = f_read => read_res,
        write_res = f_write => write_res,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_room_asked_for_in_a_frame_starts() {
        let mut app = App::new();
        app.init_resource::<CurrentUserProfile>()
            .add_event::<StartWsRoom>()
            .add_systems(Update, start_ws_room);
        let context = app.world_mut().spawn_empty().id();
        let rooms = [(); 2].map(|()| app.world_mut().spawn_empty().id());
        for (entity, address) in rooms.into_iter().zip(["realm", "scene"]) {
            app.world_mut().send_event(StartWsRoom {
                entity,
                address: format!("wss://rooms.example/{address}"),
                context,
            });
        }
        app.update();
        for (entity, address) in rooms.into_iter().zip(["realm", "scene"]) {
            assert!(app.world().get::<Transport>(entity).is_some(), "{address}");
            assert_eq!(
                app.world()
                    .get::<WebsocketRoomTransport>(entity)
                    .unwrap()
                    .address,
                format!("wss://rooms.example/{address}")
            );
        }
    }

    /// A room that asks for a fresh address gets a fresh channel with it. Handed its old one
    /// back, it could dial on that and keep the dial after the refresh replaced the channel.
    #[test]
    fn a_dropped_room_keeps_its_channel_only_when_it_redials_the_same_address() {
        for refreshable in [false, true] {
            let mut app = App::new();
            app.init_resource::<Time>()
                .add_systems(Update, reconnect_websocket);
            let (_sender, receiver) = tokio::sync::mpsc::channel(1);
            let task = IoTaskPool::get_or_init(bevy::tasks::TaskPool::new)
                .spawn(async move { (receiver, anyhow::anyhow!("socket closed")) });
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            while !task.is_finished() && std::time::Instant::now() < deadline {
                std::thread::yield_now();
            }
            let mut room = app.world_mut().spawn((
                WebsocketRoomTransport {
                    address: "wss://rooms.example/scene".into(),
                    receiver: None,
                },
                WebSocketConnection(task),
                ConnectionHealth::default(),
                RoomRecovery::default(),
            ));
            if refreshable {
                room.insert(CredentialRequest {
                    method: "POST",
                    url: "https://rooms.example/adapter".into(),
                    metadata: "{}".into(),
                });
            }
            let room = room.id();
            app.update();

            assert!(app.world().get::<WebSocketConnection>(room).is_none());
            assert_eq!(app.world().get::<NeedsAdapter>(room).is_some(), refreshable);
            assert_eq!(
                app.world()
                    .get::<WebsocketRoomTransport>(room)
                    .unwrap()
                    .receiver
                    .is_some(),
                !refreshable,
                "refreshable: {refreshable}"
            );
        }
    }

    #[test]
    fn direct_websocket_reconnect_preserves_backoff_until_stable() {
        let mut app = App::new();
        app.init_resource::<Time>()
            .add_systems(Update, reconnect_websocket)
            .add_systems(
                PostUpdate,
                crate::room_connection::observe_stable_connections,
            );
        let health = ConnectionHealth::default();
        health.connected();
        let mut recovery = RoomRecovery::default();
        recovery.fail(0.0, AdmissionError::new(FailureKind::Transient));
        let task = IoTaskPool::get_or_init(bevy::tasks::TaskPool::new)
            .spawn(futures_lite::future::pending());
        let room = app
            .world_mut()
            .spawn((
                WebsocketRoomTransport {
                    address: "wss://rooms.example/direct".into(),
                    receiver: None,
                },
                WebSocketConnection(task),
                health,
                recovery,
            ))
            .id();
        app.update();
        assert_eq!(app.world().get::<RoomRecovery>(room).unwrap().failure, None);
        app.world_mut()
            .resource_mut::<Time>()
            .advance_by(std::time::Duration::from_secs(10));
        app.update();
        {
            let mut recovery = app.world_mut().get_mut::<RoomRecovery>(room).unwrap();
            recovery.fail(10.0, AdmissionError::new(FailureKind::Transient));
            assert_eq!(recovery.retry.due, 12.0);
        }
        app.update();
        app.world_mut()
            .resource_mut::<Time>()
            .advance_by(std::time::Duration::from_secs(30));
        app.update();
        let mut recovery = app.world_mut().get_mut::<RoomRecovery>(room).unwrap();
        recovery.fail(40.0, AdmissionError::new(FailureKind::Transient));
        assert_eq!(recovery.retry.due, 41.0);
    }
}
