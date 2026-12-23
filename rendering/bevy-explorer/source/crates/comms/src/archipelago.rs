use std::{future::Future, time::Duration};

use anyhow::{anyhow, bail};
use bevy::{
    platform::{collections::HashMap, time::Instant},
    prelude::*,
    tasks::{IoTaskPool, Task},
};
use futures_util::{pin_mut, select, FutureExt};
use http::HeaderValue;
use platform::IntoClientRequest;
use prost::Message;
use serde_json::json;
use tokio::sync::mpsc::{Receiver, Sender};

use common::{
    rpc::{RpcCall, RpcCallEvent, RpcEventSender},
    structs::{CurrentRealm, WorldHold},
    util::{TaskCompat, TaskExt},
};
use ipfs::IpfsAssetServer;
use wallet::Wallet;

use crate::{
    adapter::{parse_adapter, AdapterKind},
    global_crdt::GlobalCrdtState,
    pulse::reconnect::random_jitter,
    room_connection::{
        AdmissionError, ConnectionHealth, CredentialRequest, FailureKind, NeedsAdapter,
        RoomRecovery, RoomSuspended,
    },
    AdapterManager, Transport, TransportType,
};

use super::NetworkMessage;

use dcl_component::{
    proto_components::{
        common::Position,
        kernel::comms::{
            rfc4,
            v3::{
                client_packet, server_packet, ChallengeRequestMessage, ChallengeResponseMessage,
                ClientPacket, ControlError, ControlErrorCode, Heartbeat, KickedReason,
                ServerPacket, SignedChallengeMessage,
            },
        },
    },
    DclReader,
};

pub struct ArchipelagoPlugin;

impl Plugin for ArchipelagoPlugin {
    fn build(&self, app: &mut App) {
        app.add_systems(
            Update,
            (
                reconnect_websocket,
                reread_adapter,
                refresh_island.run_if(not(resource_exists::<WorldHold>)),
                start_archipelago,
                connect_websocket,
                manage_islands.run_if(not(resource_exists::<WorldHold>)),
                collect_realm_subscribers,
                settle_island.run_if(not(resource_exists::<WorldHold>)),
            )
                .chain(),
        );

        app.add_event::<StartArchipelago>();
        app.init_resource::<IslandChannel>();
        app.init_resource::<RealmSubscribers>();
    }
}

#[derive(Event)]
pub struct StartArchipelago {
    pub entity: Entity,
    pub address: String,
}

pub struct StartIsland {
    owner: Entity,
    generation: u64,
    connect_str: String,
    name: String,
}

#[derive(Resource)]
pub struct IslandChannel {
    sender: tokio::sync::mpsc::Sender<StartIsland>,
    receiver: tokio::sync::mpsc::Receiver<StartIsland>,
}

impl Default for IslandChannel {
    fn default() -> Self {
        let (sender, receiver) = tokio::sync::mpsc::channel(100);
        Self { sender, receiver }
    }
}

#[derive(Component)]
#[require(RoomRecovery, IslandAssignment, ConnectionHealth)]
pub struct ArchipelagoTransport {
    pub address: String,
    pub receiver: Option<Receiver<NetworkMessage>>,
    generation: u64,
    /// Set when a re-read of the realm's `/about` replaced `address`, until a socket
    /// authenticates.
    address_replaced: bool,
}

/// When a server that says nothing counts as gone: its machine or the network can vanish without
/// closing the socket.
struct Liveness {
    /// For the upgrade and each step after it. The connector gives this client 10 s to ask for its
    /// challenge and 60 s to sign it.
    handshake: Duration,
    ping_interval: Duration,
    /// Longer than two intervals, so that one lost or late pong doesn't end a working socket.
    silence: Duration,
}

const LIVENESS: Liveness = Liveness {
    handshake: Duration::from_secs(60),
    ping_interval: Duration::from_secs(15),
    silence: Duration::from_secs(40),
};

/// `next`, given up on after `limit`.
async fn heard_within<T>(
    limit: Option<Duration>,
    next: impl Future<Output = T>,
) -> Result<T, AdmissionError> {
    let Some(limit) = limit else {
        return Ok(next.await);
    };
    platform::http::within(limit, next)
        .await
        .ok_or(AdmissionError::new(FailureKind::Transient))
}

#[derive(Component)]
pub struct ArchipelagoConnection {
    task: Task<(Receiver<NetworkMessage>, anyhow::Error)>,
    authenticated: bool,
}

pub fn start_archipelago(
    mut commands: Commands,
    mut archi_events: EventReader<StartArchipelago>,
    contexts: Query<Entity, With<GlobalCrdtState>>,
    existing: Query<&ArchipelagoTransport>,
    entities: Query<Entity>,
) {
    if let Some(ev) = archi_events
        .read()
        .filter(|event| entities.contains(event.entity))
        .last()
    {
        // archipelago is realm comms, primary-player driven: client-only (headless sets
        // DisableRealmComms), so the single shared context is its feed. Checked after
        // draining events so a failed lookup can't leave the reader cursor behind.
        let Ok(context) = contexts.single() else {
            return;
        };
        info!("starting archipelago protocol");
        let (sender, receiver) = tokio::sync::mpsc::channel(1000);

        let Ok(mut entity) = commands.get_entity(ev.entity) else {
            return;
        };
        entity.try_remove::<ArchipelagoConnection>();
        entity.try_insert((
            Transport {
                transport_type: TransportType::Archipelago,
                sender,
                control: None,
                context,
            },
            ArchipelagoTransport {
                address: ev.address.to_owned(),
                receiver: Some(receiver),
                generation: existing
                    .get(ev.entity)
                    .map_or(0, |transport| transport.generation.wrapping_add(1)),
                address_replaced: false,
            },
            ConnectionHealth::default(),
        ));
    }
}

#[derive(Component, Default)]
struct IslandAssignment {
    active: Option<Entity>,
    pending: Option<Entity>,
    // Credential refresh replaces the island entity, but must retain its retry budget.
    retries: HashMap<String, crate::recovery::RetryState>,
}

#[derive(Resource, Default)]
struct RealmSubscribers(Vec<RpcEventSender>);

fn collect_realm_subscribers(
    mut events: EventReader<RpcCallEvent>,
    mut subscribers: ResMut<RealmSubscribers>,
) {
    subscribers.0.retain(|sender| !sender.is_closed());
    for event in events.read() {
        if let RpcCall::SubscribeRealmChanged { sender } = &event.call {
            subscribers.0.push(sender.clone());
        }
    }
}

#[derive(Component)]
pub(crate) struct IslandOwner(pub Entity);

#[derive(Component)]
pub(crate) struct RefreshIsland;

#[derive(Component)]
struct IslandName(String);

#[derive(Component)]
struct IslandGeneration(u64);

fn island_connected(
    island: Entity,
    health: &Query<&ConnectionHealth>,
    #[cfg(feature = "livekit")] connected: &Query<(), With<crate::livekit::room::Connected>>,
) -> bool {
    #[cfg(feature = "livekit")]
    if connected.contains(island) {
        return true;
    }
    health.get(island).is_ok_and(ConnectionHealth::is_connected)
}

fn manage_islands(
    mut commands: Commands,
    mut manager: AdapterManager,
    mut channel: ResMut<IslandChannel>,
    mut owners: Query<(&ArchipelagoTransport, &mut IslandAssignment)>,
    contexts: Query<Entity, With<GlobalCrdtState>>,
    islands: Query<(&IslandName, &IslandOwner)>,
    health: Query<&ConnectionHealth>,
    #[cfg(feature = "livekit")] connected: Query<(), With<crate::livekit::room::Connected>>,
    #[cfg(feature = "livekit")] connecting: Query<
        (),
        Or<(
            With<crate::livekit::room::Connecting>,
            With<crate::livekit::room::Reconnecting>,
        )>,
    >,
) {
    let mut latest = None;
    while let Ok(island) = channel.receiver.try_recv() {
        if owners
            .get(island.owner)
            .is_ok_and(|(transport, _)| island.generation == transport.generation)
        {
            latest = Some(island);
        }
    }
    let Some(island) = latest else {
        return;
    };
    let Ok((_, mut assignment)) = owners.get_mut(island.owner) else {
        return;
    };
    let Ok(context) = contexts.single() else {
        return;
    };
    if let Some(active) = assignment.active {
        if islands
            .get(active)
            .is_ok_and(|(name, owner)| name.0 == island.name && owner.0 == island.owner)
            && (island_connected(
                active,
                &health,
                #[cfg(feature = "livekit")]
                &connected,
            ) || {
                #[cfg(feature = "livekit")]
                {
                    connecting.contains(active)
                }
                #[cfg(not(feature = "livekit"))]
                {
                    false
                }
            })
        {
            if let Some(pending) = assignment
                .pending
                .take()
                .filter(|pending| *pending != active)
            {
                if let Ok(mut entity) = commands.get_entity(pending) {
                    entity.try_despawn();
                }
            }
            return;
        }
    }
    if let Some(pending) = assignment.pending {
        let same = islands
            .get(pending)
            .is_ok_and(|(name, owner)| name.0 == island.name && owner.0 == island.owner);
        let busy = island_connected(
            pending,
            &health,
            #[cfg(feature = "livekit")]
            &connected,
        ) || {
            #[cfg(feature = "livekit")]
            {
                connecting.contains(pending)
            }
            #[cfg(not(feature = "livekit"))]
            {
                false
            }
        };
        if same && busy {
            // This fresh assignment confirms the in-flight candidate without dialing a duplicate.
            commands
                .entity(pending)
                .try_insert(IslandGeneration(island.generation));
            return;
        }
    }
    if let Some(entity) = manager.connect(&island.connect_str, context) {
        if let Some(pending) = assignment.pending.replace(entity) {
            if Some(pending) != assignment.active {
                if let Ok(mut old) = commands.get_entity(pending) {
                    old.try_despawn();
                }
            }
        }
        commands.entity(entity).try_insert((
            RoomRecovery {
                retry: assignment
                    .retries
                    .get(&island.name)
                    .cloned()
                    .unwrap_or_default(),
                failure: None,
            },
            IslandOwner(island.owner),
            IslandGeneration(island.generation),
            IslandName(island.name),
            common::util::DespawnWith(island.owner),
        ));
    }
}

fn settle_island(
    mut commands: Commands,
    mut owners: Query<(Entity, &ArchipelagoTransport, &mut IslandAssignment)>,
    health: Query<&ConnectionHealth>,
    #[cfg(feature = "livekit")] connected: Query<(), With<crate::livekit::room::Connected>>,
    islands: Query<(
        &IslandName,
        &IslandOwner,
        &IslandGeneration,
        Option<&RoomRecovery>,
    )>,
    current_realm: Res<CurrentRealm>,
    mut senders: ResMut<RealmSubscribers>,
) {
    for (owner, transport, mut assignment) in &mut owners {
        if let Some(active) = assignment.active {
            match islands.get(active) {
                Err(_) => assignment.active = None,
                Ok((name, _, _, Some(recovery)))
                    if recovery.failure.is_none() && recovery.retry.attempts == 0 =>
                {
                    assignment.retries.remove(&name.0);
                }
                _ => {}
            }
        }
        let Some(pending) = assignment.pending else {
            continue;
        };
        let Ok((name, pending_owner, generation, _)) = islands.get(pending) else {
            assignment.pending = None;
            continue;
        };
        if pending_owner.0 != owner || generation.0 != transport.generation {
            assignment.pending = None;
            if pending_owner.0 == owner && Some(pending) != assignment.active {
                commands.entity(pending).try_despawn();
            }
            continue;
        }
        if !island_connected(
            pending,
            &health,
            #[cfg(feature = "livekit")]
            &connected,
        ) {
            continue;
        }
        if let Some(old) = assignment
            .active
            .replace(pending)
            .filter(|old| *old != pending)
        {
            if let Ok(mut entity) = commands.get_entity(old) {
                entity.try_despawn();
            }
        }
        assignment.pending = None;
        assignment.retries.retain(|island, _| island == &name.0);
        let server = current_realm
            .config
            .realm_name
            .as_deref()
            .unwrap_or_default();
        let message = json!({"serverName": server, "room": name.0, "displayName": format!("{server}-{}", name.0), "domain": current_realm.address}).to_string();
        senders.0.retain(|sender| {
            let _ = sender.send(message.clone());
            !sender.is_closed()
        });
    }
}

fn refresh_island(
    mut commands: Commands,
    mut owners: Query<
        (
            Entity,
            &mut ArchipelagoTransport,
            &ConnectionHealth,
            Has<CredentialRequest>,
            &mut IslandAssignment,
        ),
        With<RefreshIsland>,
    >,
    mut starts: EventWriter<StartArchipelago>,
    islands: Query<(&IslandName, &RoomRecovery)>,
) {
    for (entity, mut transport, health, refreshable, mut assignment) in &mut owners {
        for island in [assignment.active, assignment.pending]
            .into_iter()
            .flatten()
        {
            if let Ok((name, recovery)) = islands.get(island) {
                if recovery.failure == Some(FailureKind::Transient) {
                    assignment
                        .retries
                        .insert(name.0.clone(), recovery.retry.clone());
                }
            }
        }
        health.disconnected();
        transport.generation = transport.generation.wrapping_add(1);
        commands
            .entity(entity)
            .try_remove::<(RefreshIsland, ArchipelagoConnection)>();
        if refreshable {
            commands.entity(entity).try_insert(NeedsAdapter);
        } else {
            starts.write(StartArchipelago {
                entity,
                address: transport.address.clone(),
            });
        }
    }
}

fn connect_websocket(
    mut commands: Commands,
    mut new_websockets: Query<
        (Entity, &mut ArchipelagoTransport, &RoomRecovery),
        (
            Without<ArchipelagoConnection>,
            Without<NeedsAdapter>,
            Without<RereadAdapter>,
            Without<RoomSuspended>,
        ),
    >,
    wallet: Res<Wallet>,
    island_channel: Res<IslandChannel>,
    time: Res<Time>,
) {
    if wallet.address().is_none() {
        return;
    }
    for (transport_id, mut new_transport, recovery) in new_websockets.iter_mut() {
        if !recovery.can_retry(time.elapsed_secs_f64()) {
            continue;
        }
        let Some(receiver) = new_transport.receiver.take() else {
            continue;
        };
        new_transport.generation = new_transport.generation.wrapping_add(1);
        let remote_address = new_transport.address.to_owned();
        let wallet = wallet.clone();
        let sender = island_channel.sender.clone();
        let health = ConnectionHealth::default();
        let task = IoTaskPool::get().spawn(archipelago_handler(
            transport_id,
            new_transport.generation,
            remote_address,
            wallet,
            receiver,
            sender,
            health.clone(),
            LIVENESS,
        ));
        commands.entity(transport_id).try_insert((
            ArchipelagoConnection {
                task,
                authenticated: false,
            },
            health,
        ));
    }
}

fn reconnect_websocket(
    mut commands: Commands,
    mut websockets: Query<(
        Entity,
        &mut ArchipelagoTransport,
        &mut ArchipelagoConnection,
        &mut RoomRecovery,
        &ConnectionHealth,
        Has<CredentialRequest>,
    )>,
    time: Res<Time>,
) {
    for (entity, mut transport, mut connection, mut recovery, health, refreshable) in
        &mut websockets
    {
        if recovery.failure == Some(FailureKind::IdentityConflict) {
            // Ended while open, for another device of this wallet (Pulse's `DuplicateSession`):
            // dropping the task closes the socket, and the conflict keeps it from dialing again.
            health.disconnected();
            transport.generation = transport.generation.wrapping_add(1);
            commands
                .entity(entity)
                .try_remove::<ArchipelagoConnection>();
            continue;
        }
        if health.is_connected() && !connection.authenticated {
            connection.authenticated = true;
            transport.address_replaced = false;
            recovery.failure = None;
        }
        if let Some((receiver, error)) = connection.task.complete() {
            health.disconnected();
            transport.generation = transport.generation.wrapping_add(1);
            transport.receiver = Some(receiver);
            // Not signed, and dialed again later: the address this socket has may be out of
            // date, or the realm's configuration may be corrected.
            let another_host = error.is::<ChallengeNamesAnotherHost>();
            let error = if another_host {
                let mut error = AdmissionError::new(FailureKind::Transient);
                error.retry_after = Some(CHALLENGE_HOST_RETRY_SECS);
                error
            } else {
                error
                    .downcast_ref::<AdmissionError>()
                    .cloned()
                    .unwrap_or(AdmissionError::new(FailureKind::Transient))
            };
            commands
                .entity(entity)
                .try_remove::<ArchipelagoConnection>();
            if refreshable && !error.terminal() {
                // The login endpoint is asked again, and names the socket to dial.
                commands.entity(entity).try_insert(NeedsAdapter);
            } else if another_host {
                commands.entity(entity).try_insert(RereadAdapter::default());
            }
            warn!(?entity, kind = ?error.kind, "archipelago disconnected");
            let now = time.elapsed_secs_f64();
            // The wait after a challenge for another host is this client's own choice.
            let told = error.retry_after.is_some() && !another_host;
            recovery.fail(now, error);
            if !told {
                // A server that ends takes every client's socket with it: spread their return.
                recovery.retry.scale_wait(now, random_jitter());
            }
        }
    }
}

/// Seconds before a socket whose challenge named another host is dialed again, give or take the
/// retry jitter.
const CHALLENGE_HOST_RETRY_SECS: f64 = 30.0;

/// On a realm socket whose challenge named another host: the realm's `/about` is read again
/// before the next dial, in case it now advertises another archipelago socket. A realm that now
/// selects another kind of adapter is not followed: this socket keeps being dialed every
/// [`CHALLENGE_HOST_RETRY_SECS`] until the realm is entered again.
#[derive(Component, Default)]
struct RereadAdapter(Option<Task<Option<String>>>);

fn reread_adapter(
    mut commands: Commands,
    mut owners: Query<(
        Entity,
        &mut ArchipelagoTransport,
        &mut RereadAdapter,
        &mut RoomRecovery,
    )>,
    realm: Res<CurrentRealm>,
    ipfs: IpfsAssetServer,
    time: Res<Time>,
) {
    for (entity, mut transport, mut reread, mut recovery) in &mut owners {
        let Some(task) = reread.0.as_mut() else {
            reread.0 = Some(
                IoTaskPool::get().spawn_compat(advertised_archipelago_socket(
                    realm.about_url.clone(),
                    ipfs.ipfs().client(),
                )),
            );
            continue;
        };
        let Some(advertised) = task.complete() else {
            continue;
        };
        commands.entity(entity).try_remove::<RereadAdapter>();
        if let Some(address) = advertised.filter(|address| *address != transport.address) {
            transport.address = address;
            // Only the first address to differ since a socket last authenticated is dialed at
            // once: a realm whose advertised socket keeps changing is dialed no more often
            // than one that keeps the same one.
            if std::mem::replace(&mut transport.address_replaced, true) {
                info!("the realm advertises another archipelago socket, dialing it after the wait");
            } else {
                info!("the realm advertises another archipelago socket, dialing it");
                recovery.retry.due = time.elapsed_secs_f64();
            }
        }
    }
}

/// The archipelago socket the realm at `about_url` advertises now, if it advertises one.
async fn advertised_archipelago_socket(
    about_url: String,
    client: reqwest::Client,
) -> Option<String> {
    let url = crate::adapter::validate_url(&about_url).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    let request = client.get(url).timeout(std::time::Duration::from_secs(10));
    let response = platform::TracedJsonResponse::send(request).await.ok()?;
    if !response.status().is_success() {
        return None;
    }
    archipelago_socket(&response.json::<ipfs::ServerAbout>().await.ok()?)
}

/// The socket address of the adapter a realm's `about` selects, when that adapter is an
/// archipelago one.
fn archipelago_socket(about: &ipfs::ServerAbout) -> Option<String> {
    match parse_adapter(about.comms.as_ref()?.selected_adapter()?) {
        Ok((AdapterKind::Archipelago, address)) => Some(address),
        _ => None,
    }
}

async fn archipelago_handler(
    transport_id: Entity,
    generation: u64,
    remote_address: String,
    wallet: Wallet,
    mut receiver: Receiver<NetworkMessage>,
    sender: Sender<StartIsland>,
    health: ConnectionHealth,
    liveness: Liveness,
) -> (Receiver<NetworkMessage>, anyhow::Error) {
    let _health_lifetime = health.reset_on_drop();
    let res = archipelago_handler_inner(
        transport_id,
        generation,
        remote_address,
        wallet,
        &mut receiver,
        sender,
        &health,
        &liveness,
    )
    .await;
    (receiver, res.err().unwrap_or(anyhow!("connection closed")))
}

/// Keeps the wait a server asks for when it refuses the socket, a minute at most. A browser never shows a page that answer.
fn refused_upgrade(error: anyhow::Error) -> anyhow::Error {
    let Some(headers) = platform::refusal_headers(&error) else {
        return error;
    };
    let mut refusal = AdmissionError::new(FailureKind::Transient);
    refusal.retry_after = headers
        .get(http::header::RETRY_AFTER)
        .and_then(|value| value.to_str().ok())
        .and_then(platform::http::capped_retry_after)
        .map(|wait| wait.as_secs_f64());
    refusal.into()
}

async fn archipelago_handler_inner(
    transport_id: Entity,
    generation: u64,
    remote_address: String,
    wallet: Wallet,
    receiver: &mut Receiver<NetworkMessage>,
    sender: Sender<StartIsland>,
    health: &ConnectionHealth,
    liveness: &Liveness,
) -> Result<(), anyhow::Error> {
    debug!("connecting archipelago");

    let remote_address = if remote_address.starts_with("ws:") || remote_address.starts_with("wss:")
    {
        remote_address
    } else {
        format!("wss://{remote_address}")
    };

    let url = crate::adapter::validate_url(&remote_address)
        .map_err(|_| AdmissionError::new(FailureKind::Invalid))?;
    if !matches!(url.scheme(), "ws" | "wss") {
        return Err(AdmissionError::new(FailureKind::Invalid).into());
    }
    let mut request = remote_address
        .into_client_request()
        .map_err(|_| AdmissionError::new(FailureKind::Invalid))?;
    request.headers_mut().append(
        "Sec-WebSocket-Protocol",
        HeaderValue::from_static("archipelago"),
    );

    let mut stream = heard_within(Some(liveness.handshake), platform::websocket(request))
        .await?
        .map_err(refused_upgrade)?;
    debug!("<< stream connected");

    // send peer identification
    let ident = ClientPacket {
        request_sequence: 0,
        message: Some(client_packet::Message::ChallengeRequest(
            ChallengeRequestMessage {
                address: format!(
                    "{:#x}",
                    wallet.address().ok_or(anyhow!("wallet not connected"))?
                ),
            },
        )),
    };
    stream.send(ident.encode_to_vec().into()).await?;
    debug!("archipelago challenge request sent");

    // challenge / welcome
    loop {
        // One limit for the step, whatever pings come meanwhile.
        let response = heard_within(Some(liveness.handshake), async {
            loop {
                match stream.next().await {
                    Some(Ok(ping)) if ping.is_ping() => {}
                    response => break response,
                }
            }
        });
        let Some(response) = response.await? else {
            bail!("stream closed unexpectedly awaiting challenge")
        };
        let response = ServerPacket::decode(response?.into_data().as_slice())?;
        let Some(message) = response.message else {
            bail!("received empty packet")
        };

        match handshake_reply(message, &wallet, &url).await? {
            Some(reply) => {
                stream.send(reply.encode_to_vec().into()).await?;
                debug!(">> auth chain sent");
            }
            None => {
                debug!("archipelago welcome received");
                health.connected();
                break;
            }
        }
    }

    let (mut write, mut read) = stream.split();

    // wrap and transmit outbound heartbeat, and ping between them
    let f_write = async move {
        let mut next_ping = Instant::now();
        loop {
            let until_ping = next_ping.saturating_duration_since(Instant::now());
            if until_ping.is_zero() {
                write.ping().await?;
                next_ping = Instant::now() + liveness.ping_interval;
                continue;
            }
            let Some(next) = platform::http::within(until_ping, receiver.recv()).await else {
                continue;
            };
            let Some(next) = next else {
                break;
            };
            let Some(bytes) = next.message.to_rfc4() else {
                continue;
            };
            let Ok(rfc4::Packet {
                message: Some(rfc4::packet::Message::Position(pos)),
                ..
            }) = DclReader::new(&bytes).read()
            else {
                // skip non-position messages
                continue;
            };

            let packet = ClientPacket {
                request_sequence: 0,
                message: Some(client_packet::Message::Heartbeat(Heartbeat {
                    sample_sequence: None,
                    position: Some(Position {
                        x: pos.position_x,
                        y: pos.position_y,
                        z: pos.position_z,
                    }),
                    desired_room: None,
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
        // Unset until a pong comes: a browser shows none, and a server may answer none.
        let mut silence = None;
        while let Some(next) = heard_within(silence, read.next()).await? {
            let next = next?;
            if next.is_pong() {
                silence = Some(liveness.silence);
            }
            // a ping has been answered by the socket itself
            if next.is_ping() || next.is_pong() {
                continue;
            }
            let next = ServerPacket::decode(next.into_data().as_slice())?;
            let Some(message) = next.message else {
                bail!("received empty packet")
            };

            match message {
                server_packet::Message::ChallengeResponse(_)
                | server_packet::Message::Welcome(_) => {
                    warn!("unexpected archipelago handshake packet after welcome");
                    continue;
                }
                server_packet::Message::IslandChanged(change) => {
                    sender
                        .send(StartIsland {
                            owner: transport_id,
                            generation,
                            connect_str: change.conn_str,
                            name: change.island_id,
                        })
                        .await?;
                }
                server_packet::Message::Kicked(kicked) => {
                    return Err(kick_error(kicked.reason).into());
                }
                server_packet::Message::LeftIsland(_)
                | server_packet::Message::JoinIsland(_)
                | server_packet::Message::Ack(_) => {}
                server_packet::Message::Error(error) => {
                    warn!(
                        code = error.code,
                        retry = error.retry,
                        "archipelago control error"
                    );
                    return Err(control_error(&error).into());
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

/// Whether a challenge that names no host is still signed. Servers from before the
/// host-naming challenge, third-party realms among them, issue only that kind; turn this off
/// once they are no longer supported.
const SIGN_HOSTLESS_CHALLENGES: bool = true;

/// What a socket does with the challenge it is asked to sign.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ChallengeCheck {
    Sign,
    /// Well formed for this protocol, but names a host other than the one this socket dialed.
    AnotherHost,
    Refuse,
}

/// A challenge that names a host other than the one the socket dialed. It is not signed; the
/// socket is dialed again later.
#[derive(Debug)]
struct ChallengeNamesAnotherHost;

impl std::fmt::Display for ChallengeNamesAnotherHost {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("challenge names another host")
    }
}
impl std::error::Error for ChallengeNamesAnotherHost {}

/// Checks the challenge the socket at `socket` asks this wallet to sign for a `protocol`
/// handshake (`archipelago`, `ws-room`). A challenge of the form
/// `dcl-<protocol>:<host>:<nonce>` names its issuer and must name this socket's host (with
/// the port when it is not the scheme's default); `dcl-<nonce>` names none and follows
/// [`SIGN_HOSTLESS_CHALLENGES`]. `socket` comes from [`crate::adapter::validate_url`], so it
/// has a host and no credentials.
fn check_challenge(challenge: &str, protocol: &str, socket: &reqwest::Url) -> ChallengeCheck {
    let sign = |sign: bool| {
        if sign {
            ChallengeCheck::Sign
        } else {
            ChallengeCheck::Refuse
        }
    };
    let Some(rest) = challenge.strip_prefix("dcl-") else {
        return ChallengeCheck::Refuse;
    };
    let Some((named_protocol, rest)) = rest.split_once(':') else {
        return sign(SIGN_HOSTLESS_CHALLENGES);
    };
    let Some((named_host, nonce)) = rest.rsplit_once(':') else {
        return ChallengeCheck::Refuse;
    };
    if named_protocol != protocol || nonce.is_empty() || named_host.is_empty() {
        ChallengeCheck::Refuse
    } else if named_host.eq_ignore_ascii_case(socket.authority()) {
        ChallengeCheck::Sign
    } else {
        ChallengeCheck::AnotherHost
    }
}

/// Whether [`check_challenge`] lets the socket at `socket` sign `challenge`.
pub(crate) fn may_sign_challenge(challenge: &str, protocol: &str, socket: &reqwest::Url) -> bool {
    check_challenge(challenge, protocol, socket) == ChallengeCheck::Sign
}

/// The signed reply to a handshake packet, or `None` once the server welcomes this peer.
async fn handshake_reply(
    message: server_packet::Message,
    wallet: &Wallet,
    socket: &reqwest::Url,
) -> Result<Option<ClientPacket>, anyhow::Error> {
    match message {
        server_packet::Message::Welcome(_) => Ok(None),
        server_packet::Message::ChallengeResponse(ChallengeResponseMessage {
            challenge_to_sign,
            already_connected,
            ..
        }) => {
            // Set for any open socket of this wallet. Sign-in replaces, and tells with
            // Kicked(KrNewSession), only this device's own stale socket (same session key); the
            // socket of another device stays open and hears nothing more, so Pulse's
            // DuplicateSession is what ends that device's island.
            if already_connected {
                debug!("archipelago reports an existing session for this wallet");
            }
            debug!("archipelago challenge received");
            match check_challenge(&challenge_to_sign, "archipelago", socket) {
                ChallengeCheck::Sign => {}
                ChallengeCheck::AnotherHost => {
                    warn!(
                        dialed = socket.authority(),
                        "archipelago challenge names another host, not signed"
                    );
                    return Err(ChallengeNamesAnotherHost.into());
                }
                ChallengeCheck::Refuse => {
                    return Err(AdmissionError::new(FailureKind::Invalid).into());
                }
            }
            let chain = wallet.sign_message(challenge_to_sign).await?;
            let auth_chain_json = serde_json::to_string(&chain)?;
            debug!("archipelago auth chain created");
            Ok(Some(ClientPacket {
                request_sequence: 0,
                message: Some(client_packet::Message::SignedChallenge(
                    SignedChallengeMessage { auth_chain_json },
                )),
            }))
        }
        server_packet::Message::Kicked(kicked) => Err(kick_error(kicked.reason).into()),
        server_packet::Message::Error(error) => Err(control_error(&error).into()),
        _ => bail!("unexpected archipelago handshake packet"),
    }
}

fn kick_error(reason: i32) -> AdmissionError {
    AdmissionError::new(if reason == KickedReason::KrNewSession as i32 {
        FailureKind::IdentityConflict
    } else {
        FailureKind::Transient
    })
}

fn control_error(error: &ControlError) -> AdmissionError {
    AdmissionError::new(match error.code {
        code if code == ControlErrorCode::AuthFailed as i32 => FailureKind::Denied,
        code if [
            ControlErrorCode::InvalidFrame,
            ControlErrorCode::ProtocolViolation,
            ControlErrorCode::InvalidLane,
        ]
        .iter()
        .any(|kind| code == *kind as i32) =>
        {
            FailureKind::Invalid
        }
        _ => FailureKind::Transient,
    })
}

#[cfg(test)]
mod liveness_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        room_connection::finished_task, signed_login::StartSignedLogin, websocket_room::StartWsRoom,
    };

    fn island_app() -> App {
        let mut app = App::new();
        app.add_plugins(ArchipelagoPlugin)
            .add_systems(
                PostUpdate,
                crate::room_connection::observe_stable_connections,
            )
            .init_resource::<CurrentRealm>()
            .init_resource::<Wallet>()
            .init_resource::<Time>()
            .add_event::<StartWsRoom>()
            .add_event::<StartSignedLogin>()
            .add_event::<RpcCallEvent>();
        #[cfg(feature = "livekit")]
        app.add_event::<crate::livekit::StartLivekit>();
        // What `reread_adapter` reads `/about` with.
        IoTaskPool::get_or_init(bevy::tasks::TaskPool::default);
        app.add_plugins(bevy::asset::AssetPlugin::default())
            .insert_resource(ipfs::IpfsResource {
                inner: std::sync::Arc::new(ipfs::IpfsIo::new(
                    false,
                    Box::new(bevy::asset::io::memory::MemoryAssetReader {
                        root: Default::default(),
                    }),
                    None,
                    Default::default(),
                    1,
                    tokio::sync::mpsc::unbounded_channel().0,
                )),
            });
        app.world_mut().spawn(GlobalCrdtState::new(None));
        app
    }

    fn owner(world: &mut World, generation: u64) -> Entity {
        world
            .spawn(ArchipelagoTransport {
                address: "wss://example.org/ws".to_owned(),
                receiver: None,
                generation,
                address_replaced: false,
            })
            .id()
    }

    fn island(
        world: &mut World,
        owner: Entity,
        generation: u64,
        name: &str,
        connected: bool,
    ) -> Entity {
        let health = ConnectionHealth::default();
        if connected {
            health.connected();
        }
        world
            .spawn((
                IslandOwner(owner),
                IslandGeneration(generation),
                IslandName(name.to_owned()),
                health,
            ))
            .id()
    }

    fn assign(app: &App, owner: Entity, generation: u64, name: &str) {
        assert!(app
            .world()
            .resource::<IslandChannel>()
            .sender
            .try_send(StartIsland {
                owner,
                generation,
                connect_str: "ws-room:wss://example.org/room".to_owned(),
                name: name.to_owned(),
            })
            .is_ok());
    }

    #[cfg(feature = "livekit")]
    #[test]
    fn repeated_assignment_keeps_an_existing_sdk_attempt() {
        for active in [false, true] {
            let mut app = island_app();
            let owner = owner(app.world_mut(), 7);
            let room = island(app.world_mut(), owner, 7, "same", false);
            app.world_mut().entity_mut(room).insert((
                crate::livekit::LivekitTransport {
                    address: "wss://example.org?access_token=test".into(),
                },
                crate::livekit::room::Connecting,
            ));
            let mut assignment = app.world_mut().get_mut::<IslandAssignment>(owner).unwrap();
            if active {
                assignment.active = Some(room);
            } else {
                assignment.pending = Some(room);
            }
            assign(&app, owner, 7, "same");
            app.update();
            let assignment = app.world().get::<IslandAssignment>(owner).unwrap();
            assert_eq!(
                if active {
                    assignment.active
                } else {
                    assignment.pending
                },
                Some(room)
            );
            assert!(app.world().resource::<Events<StartWsRoom>>().is_empty());
        }
    }

    #[test]
    fn brief_island_promotion_preserves_its_retry_history() {
        let mut app = island_app();
        let owner = owner(app.world_mut(), 7);
        let room = island(app.world_mut(), owner, 7, "same", true);
        let mut retry = crate::recovery::RetryState::default();
        retry.failed(0.0, None);
        retry.failed(1.0, None);
        app.world_mut().entity_mut(room).insert(RoomRecovery {
            retry: retry.clone(),
            failure: None,
        });
        let mut assignment = app.world_mut().get_mut::<IslandAssignment>(owner).unwrap();
        assignment.pending = Some(room);
        assignment.retries.insert("same".into(), retry.clone());
        assignment.retries.insert("previous".into(), retry);
        app.update();
        let assignment = app.world().get::<IslandAssignment>(owner).unwrap();
        assert_eq!(assignment.active, Some(room));
        assert!(!assignment.retries.contains_key("previous"));
        let mut retry = assignment
            .retries
            .get("same")
            .expect("brief success retains backoff")
            .clone();
        retry.failed(3.0, None);
        assert_eq!(retry.due, 7.0);
        app.world_mut()
            .resource_mut::<Time>()
            .advance_by(std::time::Duration::from_secs(30));
        app.update();
        app.update();
        assert!(app
            .world()
            .get::<IslandAssignment>(owner)
            .unwrap()
            .retries
            .is_empty());
        let mut recovery = app.world_mut().get_mut::<RoomRecovery>(room).unwrap();
        recovery.fail(30.0, AdmissionError::new(FailureKind::Transient));
        assert_eq!(recovery.retry.due, 31.0);
    }

    #[test]
    fn clients_of_a_server_that_ended_return_at_times_of_their_own() {
        /// The waits of twenty clients whose fifth failure in a row is `error`.
        fn waits(error: AdmissionError) -> Vec<f64> {
            let mut app = App::new();
            app.init_resource::<Time>()
                .add_systems(Update, reconnect_websocket);
            for _ in 0..20 {
                let (_, receiver) = tokio::sync::mpsc::channel(1);
                let ended = (receiver, error.clone().into());
                let mut recovery = RoomRecovery::default();
                for _ in 0..4 {
                    recovery.fail(0.0, AdmissionError::new(FailureKind::Transient));
                }
                app.world_mut().spawn((
                    ArchipelagoTransport {
                        address: String::new(),
                        receiver: None,
                        generation: 0,
                        address_replaced: false,
                    },
                    ArchipelagoConnection {
                        task: IoTaskPool::get_or_init(Default::default).spawn(async { ended }),
                        authenticated: false,
                    },
                    recovery,
                ));
            }
            let world = app.world_mut();
            let mut open = world.query_filtered::<(), With<ArchipelagoConnection>>();
            while open.iter(app.world()).next().is_some() {
                std::thread::sleep(Duration::from_millis(1));
                app.update();
            }
            let mut recoveries = app.world_mut().query::<&RoomRecovery>();
            recoveries
                .iter(app.world())
                .map(|recovery| recovery.retry.due)
                .collect()
        }

        let mut error = AdmissionError::new(FailureKind::Transient);
        let spread = waits(error.clone());
        assert!(spread.iter().all(|wait| (4.0..=6.0).contains(wait)));
        assert!(spread.iter().any(|wait| wait != &spread[0]), "{spread:?}");

        error.retry_after = Some(30.0);
        assert_eq!(waits(error), [30.0; 20], "a time the server gave is kept");
    }

    #[test]
    fn failed_island_retry_budget_survives_assignment_refresh() {
        let mut app = island_app();
        let owner = owner(app.world_mut(), 7);
        let failed = island(app.world_mut(), owner, 7, "same", false);
        let mut recovery = RoomRecovery::default();
        recovery.fail(0.0, AdmissionError::new(FailureKind::Transient));
        recovery.fail(1.0, AdmissionError::new(FailureKind::Transient));
        app.world_mut().entity_mut(failed).insert(recovery);
        app.world_mut()
            .get_mut::<IslandAssignment>(owner)
            .unwrap()
            .pending = Some(failed);
        app.world_mut().entity_mut(owner).insert(RefreshIsland);
        app.update();
        let generation = app
            .world()
            .get::<ArchipelagoTransport>(owner)
            .unwrap()
            .generation;
        assign(&app, owner, generation, "same");
        app.update();
        let replacement = app
            .world()
            .get::<IslandAssignment>(owner)
            .unwrap()
            .pending
            .unwrap();
        let mut recovery = app
            .world_mut()
            .get_mut::<RoomRecovery>(replacement)
            .unwrap();
        assert_eq!(recovery.retry.attempts, 2);
        recovery.fail(3.0, AdmissionError::new(FailureKind::Transient));
        assert_eq!(recovery.retry.due, 7.0);
    }

    #[test]
    fn subscriptions_registered_during_hold_survive_until_handoff() {
        let mut app = island_app();
        app.insert_resource(WorldHold);
        let (sender, mut receiver) = RpcEventSender::channel();
        app.world_mut()
            .send_event(RpcCallEvent::engine(RpcCall::SubscribeRealmChanged {
                sender,
            }));
        for _ in 0..4 {
            app.update();
        }
        app.world_mut().remove_resource::<WorldHold>();
        let owner = owner(app.world_mut(), 7);
        let room = island(app.world_mut(), owner, 7, "arrived", true);
        app.world_mut()
            .get_mut::<IslandAssignment>(owner)
            .unwrap()
            .pending = Some(room);
        app.update();
        assert!(receiver.try_recv().unwrap().contains("arrived"));
    }

    #[test]
    fn stale_last_events_cannot_hide_a_current_assignment() {
        let mut app = island_app();
        let owner = owner(app.world_mut(), 7);
        let departed = app.world_mut().spawn_empty().id();
        app.world_mut().despawn(departed);
        assign(&app, owner, 7, "current");
        assign(&app, owner, 6, "old-generation");
        assign(&app, departed, 7, "departed-owner");

        app.update();

        let pending = app
            .world()
            .get::<IslandAssignment>(owner)
            .unwrap()
            .pending
            .unwrap();
        assert_eq!(app.world().get::<IslandName>(pending).unwrap().0, "current");
        assert!(app.world().resource::<IslandChannel>().receiver.is_empty());
    }

    #[test]
    fn handoff_keeps_the_active_island_until_the_replacement_is_connected() {
        let mut app = island_app();
        let owner = owner(app.world_mut(), 7);
        let active = island(app.world_mut(), owner, 7, "active", true);
        app.world_mut()
            .get_mut::<IslandAssignment>(owner)
            .unwrap()
            .active = Some(active);
        assign(&app, owner, 7, "next");

        app.update();

        let assignment = app.world().get::<IslandAssignment>(owner).unwrap();
        let pending = assignment.pending.unwrap();
        assert_eq!(assignment.active, Some(active));
        assert!(app.world().get_entity(active).is_ok());
        let health = ConnectionHealth::default();
        health.connected();
        app.world_mut().entity_mut(pending).insert(health);

        app.update();

        let assignment = app.world().get::<IslandAssignment>(owner).unwrap();
        assert_eq!(assignment.active, Some(pending));
        assert_eq!(assignment.pending, None);
        assert!(app.world().get_entity(active).is_err());
    }

    #[test]
    fn a_repeat_healthy_active_assignment_cancels_the_obsolete_handoff() {
        let mut app = island_app();
        let owner = owner(app.world_mut(), 7);
        let active = island(app.world_mut(), owner, 7, "active", true);
        let obsolete = island(app.world_mut(), owner, 7, "obsolete", false);
        app.world_mut().entity_mut(owner).insert(IslandAssignment {
            active: Some(active),
            pending: Some(obsolete),
            ..Default::default()
        });
        assign(&app, owner, 7, "active");

        app.update();

        let assignment = app.world().get::<IslandAssignment>(owner).unwrap();
        assert_eq!(assignment.active, Some(active));
        assert_eq!(assignment.pending, None);
        assert!(app.world().get_entity(active).is_ok());
        assert!(app.world().get_entity(obsolete).is_err());
        assert!(app.world().resource::<Events<StartWsRoom>>().is_empty());
    }

    #[test]
    fn disappeared_or_stale_pending_islands_never_replace_the_active_island() {
        for disappeared in [false, true] {
            let mut app = island_app();
            let owner = owner(app.world_mut(), 8);
            let active = island(app.world_mut(), owner, 7, "active", true);
            let pending = island(app.world_mut(), owner, 7, "stale", true);
            app.world_mut().entity_mut(owner).insert(IslandAssignment {
                active: Some(active),
                pending: Some(pending),
                ..Default::default()
            });
            if disappeared {
                app.world_mut().despawn(pending);
            }

            app.update();

            let assignment = app.world().get::<IslandAssignment>(owner).unwrap();
            assert_eq!(assignment.active, Some(active));
            assert_eq!(assignment.pending, None);
            assert!(app.world().get_entity(pending).is_err());
        }
    }

    #[test]
    fn world_hold_defers_assignments_and_ready_handoffs() {
        let mut app = island_app();
        let owner = owner(app.world_mut(), 7);
        let active = island(app.world_mut(), owner, 7, "active", true);
        let pending = island(app.world_mut(), owner, 7, "pending", true);
        app.world_mut().entity_mut(owner).insert(IslandAssignment {
            active: Some(active),
            pending: Some(pending),
            ..Default::default()
        });
        app.insert_resource(WorldHold);
        assign(&app, owner, 7, "latest");

        app.update();

        let assignment = app.world().get::<IslandAssignment>(owner).unwrap();
        assert_eq!(assignment.active, Some(active));
        assert_eq!(assignment.pending, Some(pending));
        app.world_mut().remove_resource::<WorldHold>();
        app.update();
        let assignment = app.world().get::<IslandAssignment>(owner).unwrap();
        assert_eq!(assignment.active, Some(active));
        assert_ne!(assignment.pending, Some(pending));
        assert_eq!(
            app.world()
                .get::<IslandName>(assignment.pending.unwrap())
                .unwrap()
                .0,
            "latest"
        );
        assert!(app.world().get_entity(pending).is_err());
    }

    #[test]
    fn world_hold_defers_credential_refresh_and_preserves_socket_health() {
        let mut app = island_app();
        let owner = owner(app.world_mut(), 7);
        app.world()
            .get::<ConnectionHealth>(owner)
            .unwrap()
            .connected();
        app.world_mut().entity_mut(owner).insert(RefreshIsland);
        app.insert_resource(WorldHold);

        app.update();

        assert!(app.world().get::<RefreshIsland>(owner).is_some());
        assert!(app
            .world()
            .get::<ConnectionHealth>(owner)
            .unwrap()
            .is_connected());
        assert_eq!(
            app.world()
                .get::<ArchipelagoTransport>(owner)
                .unwrap()
                .generation,
            7
        );
        app.world_mut().remove_resource::<WorldHold>();
        app.update();
        assert!(app.world().get::<RefreshIsland>(owner).is_none());
        assert!(!app
            .world()
            .get::<ConnectionHealth>(owner)
            .unwrap()
            .is_connected());
        assert!(
            app.world()
                .get::<ArchipelagoTransport>(owner)
                .unwrap()
                .generation
                > 7
        );
    }

    #[test]
    fn a_stale_start_event_does_not_hide_a_live_owner_start() {
        let mut app = App::new();
        app.add_event::<StartArchipelago>()
            .add_systems(Update, start_archipelago);
        app.world_mut().spawn(GlobalCrdtState::new(None));
        let current = app.world_mut().spawn_empty().id();
        let departed = app.world_mut().spawn_empty().id();
        app.world_mut().despawn(departed);
        for entity in [current, departed] {
            app.world_mut()
                .resource_mut::<Events<StartArchipelago>>()
                .send(StartArchipelago {
                    entity,
                    address: "wss://example.org/ws".to_owned(),
                });
        }

        app.update();

        assert!(app.world().get::<ArchipelagoTransport>(current).is_some());
        assert!(!app
            .world()
            .get::<ConnectionHealth>(current)
            .unwrap()
            .is_connected());
    }

    #[test]
    fn an_existing_session_for_the_wallet_still_signs_the_challenge() {
        use dcl_component::proto_components::kernel::comms::v3::KickedMessage;
        let mut wallet = Wallet::default();
        wallet.finalize_as_guest_with_seed([7; 32]);
        let socket = reqwest::Url::parse("wss://realm.example/ws").unwrap();
        let reply =
            |message| futures_lite::future::block_on(handshake_reply(message, &wallet, &socket));

        let signed = reply(server_packet::Message::ChallengeResponse(
            ChallengeResponseMessage {
                challenge_to_sign: "dcl-challenge".to_owned(),
                already_connected: true,
            },
        ))
        .unwrap();
        let Some(ClientPacket {
            message: Some(client_packet::Message::SignedChallenge(signed)),
            ..
        }) = signed
        else {
            panic!("expected a signed challenge, got {signed:?}");
        };
        assert!(signed.auth_chain_json.contains("dcl-challenge"));

        // the server's replacement notice remains the identity conflict
        let kicked = reply(server_packet::Message::Kicked(KickedMessage {
            reason: KickedReason::KrNewSession as i32,
        }))
        .unwrap_err();
        assert_eq!(
            kicked.downcast_ref::<AdmissionError>().unwrap().kind,
            FailureKind::IdentityConflict
        );
    }

    #[test]
    fn a_challenge_naming_another_host_is_not_signed() {
        let mut wallet = Wallet::default();
        wallet.finalize_as_guest_with_seed([7; 32]);
        let socket = reqwest::Url::parse("wss://realm.example/ws").unwrap();
        let reply = |challenge: &str| {
            futures_lite::future::block_on(handshake_reply(
                server_packet::Message::ChallengeResponse(ChallengeResponseMessage {
                    challenge_to_sign: challenge.to_owned(),
                    already_connected: false,
                }),
                &wallet,
                &socket,
            ))
        };

        let own = "dcl-archipelago:realm.example:00ff";
        let Some(ClientPacket {
            message: Some(client_packet::Message::SignedChallenge(signed)),
            ..
        }) = reply(own).unwrap()
        else {
            panic!("expected a signed challenge");
        };
        assert!(signed.auth_chain_json.contains(own));

        // Another host: not signed, and told apart so the socket is dialed again later.
        for another in [
            "dcl-archipelago:other.example:00ff",
            "dcl-archipelago:realm.example:8443:00ff",
        ] {
            let error = reply(another).unwrap_err();
            assert!(error.is::<ChallengeNamesAnotherHost>(), "{another}");
        }

        for refused in [
            "dcl-ws-room:realm.example:00ff",
            "dcl-archipelago::00ff",
            "dcl-archipelago:realm.example:",
            "dcl-realm.example:00ff",
            "challenge",
        ] {
            let error = reply(refused).unwrap_err();
            assert_eq!(
                error.downcast_ref::<AdmissionError>().unwrap().kind,
                FailureKind::Invalid,
                "{refused}"
            );
        }
    }

    #[test]
    fn challenge_hosts_compare_as_the_socket_was_dialed() {
        let url = |address: &str| reqwest::Url::parse(address).unwrap();
        for (challenge, protocol, socket, signs) in [
            (
                "dcl-archipelago:realm.example:ab",
                "archipelago",
                "wss://realm.example/ws",
                true,
            ),
            (
                "dcl-archipelago:realm.example:ab",
                "archipelago",
                "wss://Realm.Example:443/ws",
                true,
            ),
            (
                "dcl-archipelago:127.0.0.1:5000:ab",
                "archipelago",
                "ws://127.0.0.1:5000/ws",
                true,
            ),
            (
                "dcl-archipelago:[::1]:5000:ab",
                "archipelago",
                "ws://[::1]:5000/ws",
                true,
            ),
            (
                "dcl-ws-room:realm.example:ab",
                "ws-room",
                "wss://realm.example/rooms/a",
                true,
            ),
            (
                "dcl-archipelago:127.0.0.1:ab",
                "archipelago",
                "ws://127.0.0.1:5000/ws",
                false,
            ),
            (
                "dcl-archipelago:realm.example:ab",
                "ws-room",
                "wss://realm.example/ws",
                false,
            ),
            (
                "dcl-archipelago:realm.example.evil.example:ab",
                "archipelago",
                "wss://realm.example/ws",
                false,
            ),
            // Older servers name no host.
            (
                "dcl-0.k3j2h1",
                "archipelago",
                "wss://realm.example/ws",
                SIGN_HOSTLESS_CHALLENGES,
            ),
            (
                "dcl-00ff",
                "ws-room",
                "wss://realm.example/ws",
                SIGN_HOSTLESS_CHALLENGES,
            ),
        ] {
            assert_eq!(
                may_sign_challenge(challenge, protocol, &url(socket)),
                signs,
                "{challenge} at {socket}"
            );
        }
    }

    fn ended(app: &mut App, owner: Entity, error: anyhow::Error) {
        let (_sender, receiver) = tokio::sync::mpsc::channel(1);
        app.world_mut()
            .entity_mut(owner)
            .insert(ArchipelagoConnection {
                task: finished_task((receiver, error)),
                authenticated: false,
            });
    }

    /// A `RereadAdapter` whose read of `/about` has finished with `advertised`.
    fn reread(advertised: Option<&str>) -> RereadAdapter {
        RereadAdapter(Some(finished_task(advertised.map(str::to_owned))))
    }

    /// The earliest and the latest time a wait of [`CHALLENGE_HOST_RETRY_SECS`] from 0 can end.
    const CHALLENGE_HOST_RETRY_RANGE: (f64, f64) = (
        CHALLENGE_HOST_RETRY_SECS * (1.0 - crate::pulse::reconnect::JITTER),
        CHALLENGE_HOST_RETRY_SECS * (1.0 + crate::pulse::reconnect::JITTER),
    );

    /// A challenge for another host ends the attempt, not the realm's island: `/about` is read
    /// again and the socket is dialed after a pause. A challenge that is not one stays a final
    /// refusal.
    #[test]
    fn a_challenge_for_another_host_is_retried_after_a_pause() {
        let mut app = island_app();
        let another = owner(app.world_mut(), 7);
        let invalid = owner(app.world_mut(), 7);
        ended(&mut app, another, ChallengeNamesAnotherHost.into());
        ended(
            &mut app,
            invalid,
            AdmissionError::new(FailureKind::Invalid).into(),
        );

        app.update();

        let recovery = app.world().get::<RoomRecovery>(another).unwrap();
        assert_eq!(recovery.failure, Some(FailureKind::Transient));
        assert!(!recovery.can_retry(CHALLENGE_HOST_RETRY_RANGE.0 - 0.1));
        assert!(recovery.can_retry(CHALLENGE_HOST_RETRY_RANGE.1 + 0.1));
        let reread = app.world().get::<RereadAdapter>(another);
        assert!(reread.is_some_and(|reread| reread.0.is_some()));
        assert!(app.world().get::<ArchipelagoConnection>(another).is_none());
        assert!(app
            .world()
            .get::<ArchipelagoTransport>(another)
            .unwrap()
            .receiver
            .is_some());

        let recovery = app.world().get::<RoomRecovery>(invalid).unwrap();
        assert_eq!(recovery.failure, Some(FailureKind::Invalid));
        assert!(!recovery.can_retry(1000.0));
        assert!(app.world().get::<RereadAdapter>(invalid).is_none());
    }

    /// After a challenge for another host, the socket the realm advertises now is the one dialed.
    #[test]
    fn the_socket_the_realm_now_advertises_replaces_the_dialed_one() {
        let waiting = || {
            let mut recovery = RoomRecovery::default();
            let mut error = AdmissionError::new(FailureKind::Transient);
            error.retry_after = Some(CHALLENGE_HOST_RETRY_SECS);
            recovery.fail(0.0, error);
            recovery
        };
        let mut app = island_app();
        let moved = owner(app.world_mut(), 7);
        let same = owner(app.world_mut(), 7);
        let unknown = owner(app.world_mut(), 7);
        for (entity, advertised) in [
            (moved, Some("wss://other.example/ws")),
            (same, Some("wss://example.org/ws")),
            (unknown, None),
        ] {
            app.world_mut()
                .entity_mut(entity)
                .insert((waiting(), reread(advertised)));
        }

        app.update();

        for (entity, address, due) in [
            (moved, "wss://other.example/ws", 0.0),
            (same, "wss://example.org/ws", CHALLENGE_HOST_RETRY_SECS),
            (unknown, "wss://example.org/ws", CHALLENGE_HOST_RETRY_SECS),
        ] {
            let transport = app.world().get::<ArchipelagoTransport>(entity).unwrap();
            assert_eq!(transport.address, address);
            assert_eq!(
                app.world().get::<RoomRecovery>(entity).unwrap().retry.due,
                due
            );
            assert!(app.world().get::<RereadAdapter>(entity).is_none());
        }
    }

    /// A realm whose advertised socket changes with every read is dialed at once only the first
    /// time: each later change waits like an unchanged address does, until a socket
    /// authenticates.
    #[test]
    fn a_second_changed_address_in_a_row_waits_before_it_is_dialed() {
        let mut app = island_app();
        let owner = owner(app.world_mut(), 7);
        let due = |app: &App| app.world().get::<RoomRecovery>(owner).unwrap().retry.due;
        let address = |app: &App| {
            let transport = app.world().get::<ArchipelagoTransport>(owner).unwrap();
            transport.address.clone()
        };

        ended(&mut app, owner, ChallengeNamesAnotherHost.into());
        app.update();
        assert!(due(&app) >= CHALLENGE_HOST_RETRY_RANGE.0);
        app.world_mut()
            .entity_mut(owner)
            .insert(reread(Some("wss://first.example/ws")));
        app.update();
        assert_eq!(address(&app), "wss://first.example/ws");
        assert_eq!(
            due(&app),
            0.0,
            "the first changed address is dialed at once"
        );

        ended(&mut app, owner, ChallengeNamesAnotherHost.into());
        app.update();
        let wait = due(&app);
        assert!(wait >= CHALLENGE_HOST_RETRY_RANGE.0);
        app.world_mut()
            .entity_mut(owner)
            .insert(reread(Some("wss://second.example/ws")));
        app.update();
        assert_eq!(address(&app), "wss://second.example/ws");
        assert_eq!(due(&app), wait, "the second one waits");
        assert!(app.world().get::<RereadAdapter>(owner).is_none());
    }

    /// A realm whose host moves under a connected client: the socket closes, the old address
    /// answers with a challenge for the new host, and the new address is dialed at once
    /// although an attempt has already failed since the last stable connection.
    #[test]
    fn a_changed_address_after_an_ordinary_disconnect_is_dialed_at_once() {
        let mut app = island_app();
        let owner = owner(app.world_mut(), 7);
        let due = |app: &App| app.world().get::<RoomRecovery>(owner).unwrap().retry.due;

        ended(
            &mut app,
            owner,
            AdmissionError::new(FailureKind::Transient).into(),
        );
        app.update();
        assert!(app.world().get::<RereadAdapter>(owner).is_none());
        ended(&mut app, owner, ChallengeNamesAnotherHost.into());
        app.update();
        let recovery = app.world().get::<RoomRecovery>(owner).unwrap();
        assert_eq!(recovery.retry.attempts, 2);
        assert!(due(&app) >= CHALLENGE_HOST_RETRY_RANGE.0);

        app.world_mut()
            .entity_mut(owner)
            .insert(reread(Some("wss://moved.example/ws")));
        app.update();
        let transport = app.world().get::<ArchipelagoTransport>(owner).unwrap();
        assert_eq!(transport.address, "wss://moved.example/ws");
        assert_eq!(due(&app), 0.0);
    }

    /// Once a socket authenticates, the next changed address is again dialed at once.
    #[test]
    fn an_authenticated_socket_lets_the_next_changed_address_be_dialed_at_once() {
        let mut app = island_app();
        let owner = owner(app.world_mut(), 7);
        let due = |app: &App| app.world().get::<RoomRecovery>(owner).unwrap().retry.due;
        let moves_to = |app: &mut App, address: &str| {
            ended(app, owner, ChallengeNamesAnotherHost.into());
            app.update();
            app.world_mut()
                .entity_mut(owner)
                .insert(reread(Some(address)));
            app.update();
        };

        moves_to(&mut app, "wss://first.example/ws");
        assert_eq!(due(&app), 0.0);

        // A socket that authenticates, then ends.
        let (_sender, receiver) = tokio::sync::mpsc::channel(1);
        let health = ConnectionHealth::default();
        health.connected();
        app.world_mut().entity_mut(owner).insert((
            ArchipelagoConnection {
                task: finished_task((receiver, AdmissionError::new(FailureKind::Transient).into())),
                authenticated: false,
            },
            health,
        ));
        app.update();

        moves_to(&mut app, "wss://second.example/ws");
        assert_eq!(due(&app), 0.0);
        moves_to(&mut app, "wss://third.example/ws");
        assert!(due(&app) >= CHALLENGE_HOST_RETRY_RANGE.0);
    }

    #[test]
    fn the_advertised_archipelago_socket_is_the_one_the_realm_selects() {
        for (adapter, fixed_adapter, socket) in [
            (
                Some("archipelago:archipelago:wss://realm.example/ws"),
                None,
                Some("wss://realm.example/ws"),
            ),
            (
                Some("v3:archipelago:realm.example/ws"),
                Some("offline:offline"),
                Some("wss://realm.example/ws"),
            ),
            (
                None,
                Some("fixed-adapter:archipelago:wss://realm.example/ws"),
                Some("wss://realm.example/ws"),
            ),
            (Some("signed-login:https://realm.example/login"), None, None),
            (Some("archipelago:ws://realm.example/ws"), None, None),
            (None, Some("offline:offline"), None),
            (None, None, None),
        ] {
            // As a realm's `/about` carries them.
            let about = serde_json::from_value::<ipfs::ServerAbout>(json!({
                "comms": {
                    "healthy": true,
                    "protocol": "v3",
                    "adapter": adapter,
                    "fixedAdapter": fixed_adapter,
                },
            }))
            .unwrap();
            assert_eq!(
                archipelago_socket(&about).as_deref(),
                socket,
                "{adapter:?} {fixed_adapter:?}"
            );
        }
        let no_comms = serde_json::from_value::<ipfs::ServerAbout>(json!({})).unwrap();
        assert_eq!(archipelago_socket(&no_comms), None);
    }

    /// Pulse's `DuplicateSession` puts the open socket in identity conflict: it closes, and is not
    /// dialed again.
    #[test]
    fn an_identity_conflict_closes_the_open_socket_for_good() {
        let mut app = island_app();
        let mut wallet = Wallet::default();
        wallet.finalize_as_guest_with_seed([7; 32]);
        app.insert_resource(wallet);
        let owner = owner(app.world_mut(), 7);
        let (_sender, receiver) = tokio::sync::mpsc::channel(1);
        app.world_mut()
            .get_mut::<ArchipelagoTransport>(owner)
            .unwrap()
            .receiver = Some(receiver);
        let task = IoTaskPool::get_or_init(bevy::tasks::TaskPool::default)
            .spawn(futures_lite::future::pending());
        app.world_mut()
            .entity_mut(owner)
            .insert(ArchipelagoConnection {
                task,
                authenticated: true,
            });
        let health = app.world().get::<ConnectionHealth>(owner).unwrap().clone();
        health.connected();
        app.world_mut()
            .get_mut::<RoomRecovery>(owner)
            .unwrap()
            .failure = Some(FailureKind::IdentityConflict);

        app.update();
        app.update();

        assert!(app.world().get::<ArchipelagoConnection>(owner).is_none());
        assert!(!health.is_connected());
        assert_eq!(
            app.world().get::<RoomRecovery>(owner).unwrap().failure,
            Some(FailureKind::IdentityConflict)
        );
    }

    #[test]
    fn protocol_denial_and_identity_conflict_are_distinct_terminal_failures() {
        let conflict = kick_error(KickedReason::KrNewSession as i32);
        assert_eq!(conflict.kind, FailureKind::IdentityConflict);
        assert!(conflict.terminal());

        let denied = control_error(&ControlError {
            code: ControlErrorCode::AuthFailed as i32,
            retry: 0,
            public_detail: Some("private server response".to_owned()),
        });
        assert_eq!(denied.kind, FailureKind::Denied);
        assert!(denied.terminal());
        assert!(!denied.to_string().contains("private server response"));

        let unavailable = control_error(&ControlError {
            code: ControlErrorCode::AuthorityUnavailable as i32,
            retry: 0,
            public_detail: None,
        });
        assert_eq!(unavailable.kind, FailureKind::Transient);
        assert!(!unavailable.terminal());
    }
}
