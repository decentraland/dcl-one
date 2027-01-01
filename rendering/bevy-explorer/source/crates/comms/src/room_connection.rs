use bevy::{
    ecs::query::QueryData,
    prelude::*,
    tasks::{IoTaskPool, Task},
};
use common::util::{TaskCompat, TaskExt};
use ipfs::IpfsAssetServer;
use serde::{Deserialize, Serialize};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use wallet::{sign_service_request, Wallet};

use crate::{
    access_status::{AccessScope, AccessStatus},
    adapter::{parse_adapter, validate_url, AdapterKind},
    recovery::RetryState,
    AdapterManager,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FailureKind {
    Transient,
    Denied,
    Invalid,
    IdentityConflict,
    CredentialsRequired,
}

#[derive(Clone, Debug)]
pub struct AdmissionError {
    pub kind: FailureKind,
    pub retry_after: Option<f64>,
    status: Option<u16>,
    message: Option<String>,
}

impl std::fmt::Display for AdmissionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "room admission {:?}", self.kind)
    }
}
impl std::error::Error for AdmissionError {}

impl AdmissionError {
    pub fn new(kind: FailureKind) -> Self {
        Self {
            kind,
            retry_after: None,
            status: None,
            message: None,
        }
    }
    pub fn status(status: u16, retry_after: Option<f64>) -> Self {
        Self {
            kind: if matches!(status, 401 | 403) {
                FailureKind::Denied
            } else {
                FailureKind::Transient
            },
            retry_after,
            status: Some(status),
            message: None,
        }
    }
    pub fn terminal(&self) -> bool {
        self.kind != FailureKind::Transient
    }
}

#[derive(Component, Default, Clone, Debug)]
pub struct RoomRecovery {
    pub retry: RetryState,
    pub failure: Option<FailureKind>,
}

impl RoomRecovery {
    pub fn fail(&mut self, now: f64, error: AdmissionError) {
        self.failure = Some(error.kind);
        self.retry.failed(now, error.retry_after);
    }
    pub fn can_retry(&self, now: f64) -> bool {
        self.failure
            .is_none_or(|kind| kind == FailureKind::Transient)
            && self.retry.ready(now)
    }
    pub fn reset(&mut self) {
        self.failure = None;
        self.retry.reset();
    }
}

/// A scene room refused for a ban. The room stays denied, but asks for admission again every
/// [`BAN_RECHECK_SECS`]: an unban reaches only the players inside the room, and the platform
/// ban poll never admits the room again.
#[derive(Component)]
pub struct BanRecheck;

pub const BAN_RECHECK_SECS: f64 = 15.0;

/// Request metadata is owned by the same entity as the connection it authorizes.
#[derive(Component, Clone)]
#[require(RoomRecovery)]
pub struct CredentialRequest {
    pub method: &'static str,
    pub url: String,
    pub metadata: String,
}

#[derive(Component)]
pub struct NeedsAdapter;

#[derive(Component)]
pub struct RoomContext(pub Entity);

/// Realm lifetime, including handshakes which have not produced a transport yet.
#[derive(Component)]
pub struct RealmRoom;

#[derive(Component)]
#[component(on_remove = Self::on_remove)]
pub struct RoomAccessScope(pub AccessScope);

impl RoomAccessScope {
    fn on_remove(
        mut world: bevy::ecs::world::DeferredWorld,
        context: bevy::ecs::component::HookContext,
    ) {
        let scope = world
            .get::<Self>(context.entity)
            .map(|scope| scope.0.clone());
        if let (Some(scope), Some(mut status)) = (scope, world.get_resource_mut::<AccessStatus>()) {
            status.remove_scope(&scope);
        }
    }
}

#[derive(Component)]
pub struct RealmAdapter;

#[derive(Component)]
#[component(on_remove = Self::on_remove)]
pub struct RoomSuspended;

impl RoomSuspended {
    fn on_remove(
        mut world: bevy::ecs::world::DeferredWorld,
        context: bevy::ecs::component::HookContext,
    ) {
        // A producer can enqueue after the last paused Update; discard before resuming.
        #[cfg(feature = "livekit")]
        if let Some(mut messages) =
            world.get_mut::<crate::livekit::LivekitNetworkMessage>(context.entity)
        {
            while messages.try_recv().is_ok() {}
        }
        #[cfg(not(feature = "livekit"))]
        let _ = (&mut world, context);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RoomState {
    Connecting,
    Connected,
    Reconnecting,
    Disconnected,
    Failed,
    Paused,
    Denied,
    Invalid,
    IdentityConflict,
    CredentialsRequired,
}

impl RoomState {
    pub fn name(self) -> &'static str {
        match self {
            Self::Connecting => "connecting",
            Self::Connected => "connected",
            Self::Reconnecting => "reconnecting",
            Self::Disconnected => "disconnected",
            Self::Failed => "failed",
            Self::Paused => "paused",
            Self::Denied => "denied",
            Self::Invalid => "invalid",
            Self::IdentityConflict => "identity_conflict",
            Self::CredentialsRequired => "credentials_required",
        }
    }
}

/// Whether a room's transport is connected: a socket room says so with its health, a LiveKit
/// room with its marker.
#[derive(QueryData)]
pub struct RoomLink {
    socket: Option<&'static ConnectionHealth>,
    #[cfg(feature = "livekit")]
    livekit: Has<crate::livekit::room::Connected>,
}

impl RoomLinkItem<'_> {
    pub fn is_connected(&self) -> bool {
        let connected = self.socket.is_some_and(ConnectionHealth::is_connected);
        #[cfg(feature = "livekit")]
        let connected = connected || self.livekit;
        connected
    }
}

/// The same lifecycle reading for socket and LiveKit rooms, including admission failures.
#[derive(QueryData)]
pub struct RoomStatus {
    pub recovery: &'static RoomRecovery,
    pub suspended: Has<RoomSuspended>,
    pub link: RoomLink,
    #[cfg(feature = "livekit")]
    pub connecting: Has<crate::livekit::room::Connecting>,
    #[cfg(feature = "livekit")]
    pub reconnecting: Has<crate::livekit::room::Reconnecting>,
    #[cfg(feature = "livekit")]
    pub disconnected: Has<crate::livekit::room::Disconnected>,
}

impl RoomStatusItem<'_> {
    pub fn state(&self) -> RoomState {
        if self.suspended {
            return RoomState::Paused;
        }
        match self.recovery.failure {
            Some(FailureKind::Denied) => return RoomState::Denied,
            Some(FailureKind::Invalid) => return RoomState::Invalid,
            Some(FailureKind::IdentityConflict) => return RoomState::IdentityConflict,
            Some(FailureKind::CredentialsRequired) => return RoomState::CredentialsRequired,
            _ => {}
        }
        if self.link.is_connected() {
            return RoomState::Connected;
        }
        #[cfg(feature = "livekit")]
        {
            if self.reconnecting {
                return RoomState::Reconnecting;
            }
            if self.disconnected {
                return RoomState::Disconnected;
            }
        }
        if self.recovery.failure.is_some() {
            RoomState::Failed
        } else if self.recovery.retry.attempts > 0 {
            RoomState::Reconnecting
        } else {
            RoomState::Connecting
        }
    }
}

/// Authenticated socket health shared with its async driver and the connectivity watchdog.
#[derive(Component, Clone, Default)]
pub struct ConnectionHealth(Arc<AtomicBool>);

impl ConnectionHealth {
    pub fn is_connected(&self) -> bool {
        self.0.load(Ordering::Acquire)
    }
    pub fn connected(&self) {
        self.0.store(true, Ordering::Release);
    }
    pub fn disconnected(&self) {
        self.0.store(false, Ordering::Release);
    }
    pub fn reset_on_drop(&self) -> ConnectionHealthGuard {
        ConnectionHealthGuard(self.clone())
    }
}

/// Cancelling a socket future clears health just like an ordinary socket close.
pub struct ConnectionHealthGuard(ConnectionHealth);

impl Drop for ConnectionHealthGuard {
    fn drop(&mut self) {
        self.0.disconnected();
    }
}

#[derive(Component)]
pub(crate) struct CredentialTask {
    task: Task<Result<String, AdmissionError>>,
    identity: alloy_core::primitives::Address,
}

#[derive(Component)]
struct PublishedDenial;

pub struct RoomConnectionPlugin;

impl Plugin for RoomConnectionPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<AccessStatus>().add_systems(
            Update,
            (
                sync_access_identity,
                apply_access_changes,
                crate::scene_bans::apply_scene_bans,
                request_credentials,
                finish_credentials,
                publish_access,
            )
                .chain(),
        );
        app.add_systems(PostUpdate, observe_stable_connections);
    }
}

pub(crate) fn observe_stable_connections(
    mut rooms: Query<(&mut RoomRecovery, RoomLink, Has<RoomSuspended>)>,
    time: Res<Time>,
) {
    for (mut recovery, link, suspended) in &mut rooms {
        let healthy = link.is_connected() && !suspended && recovery.failure.is_none();
        recovery
            .retry
            .observe_connection(healthy, time.elapsed_secs_f64());
    }
}

fn sync_access_identity(wallet: Res<Wallet>, mut status: ResMut<AccessStatus>) {
    if wallet.is_changed() {
        status.set_identity(wallet.address());
    }
}

fn publish_access(
    mut commands: Commands,
    rooms: Query<(Entity, &RoomAccessScope, &RoomRecovery), Changed<RoomRecovery>>,
    mut status: ResMut<AccessStatus>,
) {
    for (entity, scope, recovery) in &rooms {
        if recovery.failure == Some(FailureKind::Denied) {
            status.set_denied(scope.0.clone());
            commands.entity(entity).try_insert(PublishedDenial);
        } else if recovery.failure.is_none() {
            status.remove_scope(&scope.0);
            commands.entity(entity).try_remove::<PublishedDenial>();
        }
    }
}

fn apply_access_changes(
    mut commands: Commands,
    status: Res<AccessStatus>,
    mut rooms: Query<(Entity, &RoomAccessScope, &mut RoomRecovery), With<PublishedDenial>>,
) {
    if !status.is_changed() {
        return;
    }
    for (entity, scope, mut recovery) in &mut rooms {
        if recovery.failure == Some(FailureKind::Denied) && !status.is_denied(&scope.0) {
            recovery.reset();
            commands.entity(entity).try_remove::<PublishedDenial>();
        }
    }
}

#[derive(Deserialize)]
struct AdapterResponse {
    #[serde(default)]
    adapter: Option<String>,
    #[serde(default, rename = "fixedAdapter")]
    fixed_adapter: Option<String>,
}

async fn request_adapter(
    request: CredentialRequest,
    wallet: Wallet,
    client: reqwest::Client,
) -> Result<String, AdmissionError> {
    let invalid = || AdmissionError::new(FailureKind::Invalid);
    let transient = |_| AdmissionError::new(FailureKind::Transient);
    let url = validate_url(&request.url).map_err(|_| invalid())?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(invalid());
    }
    let headers = sign_service_request(request.method, &request.url, &wallet, request.metadata)
        .await
        .map_err(transient)?;
    let mut builder = client
        .request(request.method.parse().map_err(|_| invalid())?, url)
        .timeout(std::time::Duration::from_secs(10))
        .header("Content-Type", "application/json");
    for (key, value) in headers {
        builder = builder.header(key, value);
    }
    let response = platform::TracedJsonResponse::send(builder)
        .await
        .map_err(|_| AdmissionError::new(FailureKind::Transient))?;
    if !response.status().is_success() {
        let retry_after = response
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse().ok());
        let mut error = AdmissionError::status(response.status().as_u16(), retry_after);
        error.message = response
            .json::<serde_json::Value>()
            .await
            .ok()
            .and_then(|body| body.get("error")?.as_str().map(str::to_owned));
        return Err(error);
    }
    let response = response
        .json::<AdapterResponse>()
        .await
        .map_err(|_| invalid())?;
    response
        .adapter
        .filter(|value| !value.is_empty())
        .or(response.fixed_adapter)
        .ok_or_else(invalid)
}

fn request_credentials(
    mut commands: Commands,
    requests: Query<
        (Entity, &CredentialRequest, &RoomRecovery, Has<BanRecheck>),
        (
            With<NeedsAdapter>,
            Without<CredentialTask>,
            Without<RoomSuspended>,
        ),
    >,
    wallet: Res<Wallet>,
    ipfs: IpfsAssetServer,
    time: Res<Time>,
) {
    let Some(identity) = wallet.address() else {
        return;
    };
    let now = time.elapsed_secs_f64();
    for (entity, request, recovery, ban_recheck) in &requests {
        if recovery.can_retry(now) || (ban_recheck && recovery.retry.ready(now)) {
            commands.entity(entity).try_insert(CredentialTask {
                identity,
                task: IoTaskPool::get().spawn_compat(request_adapter(
                    request.clone(),
                    wallet.snapshot(),
                    ipfs.ipfs().client(),
                )),
            });
        }
    }
}

/// Whether an answer names the other kind of room than the one the entity already runs. The
/// two kinds keep different components on it, so such an answer starts on a fresh entity.
fn answer_changes_transport(kind: AdapterKind, current: Option<&crate::Transport>) -> bool {
    use crate::TransportType;
    current.is_some_and(|transport| {
        !matches!(
            (kind, &transport.transport_type),
            (AdapterKind::Livekit, TransportType::Livekit)
                | (AdapterKind::Websocket, TransportType::WebsocketRoom)
        )
    })
}

/// Whether a credential answer may name a room of this kind. A realm's answer names any room
/// but another sign-in. Every other room is LiveKit, except the scene room of a local preview,
/// which the preview's own server may carry on a ws-room.
fn credential_names_allowed_room(kind: AdapterKind, realm: bool, preview_scene: bool) -> bool {
    match kind {
        AdapterKind::SignedLogin => false,
        AdapterKind::Livekit => true,
        AdapterKind::Websocket => realm || preview_scene,
        AdapterKind::Archipelago | AdapterKind::Offline => realm,
    }
}

pub(crate) fn finish_credentials(
    mut commands: Commands,
    mut manager: AdapterManager,
    mut requests: Query<(
        Entity,
        &mut CredentialTask,
        &mut RoomRecovery,
        Option<&RoomContext>,
        Option<&crate::SceneRoomTarget>,
        Has<RealmAdapter>,
        Has<RoomSuspended>,
        Has<BanRecheck>,
        Option<&CredentialRequest>,
        Option<&crate::Transport>,
    )>,
    time: Res<Time>,
    wallet: Res<Wallet>,
    mut admission: ResMut<crate::SceneAdmission>,
) {
    for (
        entity,
        mut task,
        mut recovery,
        context,
        scene,
        realm,
        suspended,
        rechecking,
        request,
        transport,
    ) in &mut requests
    {
        // An identity conflict (another device took the session over) outlasts a refresh that
        // was already asked for.
        if suspended
            || wallet.address() != Some(task.identity)
            || recovery.failure == Some(FailureKind::IdentityConflict)
        {
            commands.entity(entity).try_remove::<CredentialTask>();
            continue;
        }
        let Some(result) = task.task.complete() else {
            continue;
        };
        commands.entity(entity).try_remove::<CredentialTask>();
        match result.and_then(|adapter| {
            let (kind, _) =
                parse_adapter(&adapter).map_err(|_| AdmissionError::new(FailureKind::Invalid))?;
            let preview_scene = !common::structs::server_mode()
                && scene.is_some_and(|scene| {
                    common::structs::names_local_file_paths(&scene.scene.scene_id)
                });
            if !credential_names_allowed_room(kind, realm, preview_scene) {
                return Err(AdmissionError::new(FailureKind::Invalid));
            }
            Ok((kind, adapter))
        }) {
            Ok((kind, adapter)) => {
                // Only a local preview's scene room is answered with either kind.
                let entity = match (scene, context, request) {
                    (Some(scene), Some(context), Some(request))
                        if answer_changes_transport(kind, transport) =>
                    {
                        commands.entity(entity).try_despawn();
                        commands
                            .spawn(crate::scene_room_parts(
                                scene.clone(),
                                context.0,
                                request.clone(),
                            ))
                            .id()
                    }
                    _ => entity,
                };
                if let Some(scene) = scene {
                    admission.observe(
                        crate::SceneAdmission::allowed(&scene.scene.scene_id)
                            .for_session(&scene.scene.realm_about_url, task.identity),
                    );
                    commands.entity(entity).try_remove::<(
                        crate::scene_bans::MetadataSceneBan,
                        crate::SceneRoomModeration,
                    )>();
                }
                commands.entity(entity).try_remove::<BanRecheck>();
                // Admission alone does not establish a stable transport connection.
                recovery.failure = None;
                commands.entity(entity).try_remove::<NeedsAdapter>();
                manager.connect_existing(&adapter, context.map(|context| context.0), entity);
            }
            Err(error) if rechecking && error.kind != FailureKind::Denied => {
                // Only a refusal says anything about the ban.
                warn!(?entity, kind = ?error.kind, "ban recheck got no answer");
                recovery.retry.failed(
                    time.elapsed_secs_f64(),
                    Some(error.retry_after.unwrap_or_default().max(BAN_RECHECK_SECS)),
                );
            }
            Err(mut error) => {
                let mut banned = false;
                if let Some(scene) = scene {
                    let next = error
                        .status
                        .map_or_else(crate::SceneAdmission::unknown, |status| {
                            crate::SceneAdmission::from_refusal(
                                status,
                                error.message.as_deref(),
                                scene.is_world,
                                &scene.scene.scene_id,
                            )
                        })
                        .for_session(&scene.scene.realm_about_url, task.identity);
                    let was_banned = admission.is_refused();
                    banned = next.is_refused() || was_banned;
                    if !was_banned || next.view() != crate::AdmissionView::Unknown {
                        admission.observe(next);
                    }
                }
                warn!(?entity, kind = ?error.kind, "room admission failed");
                if banned {
                    error.retry_after =
                        Some(error.retry_after.unwrap_or_default().max(BAN_RECHECK_SECS));
                    commands.entity(entity).try_insert(BanRecheck);
                } else {
                    commands.entity(entity).try_remove::<BanRecheck>();
                }
                recovery.fail(time.elapsed_secs_f64(), error);
            }
        }
    }
}

#[cfg(test)]
#[allow(clippy::disallowed_methods)]
mod tests {
    use super::*;

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn gatekeeper_http_refusal_retains_ban_evidence_and_retry_after() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(std::time::Duration::from_secs(5)))
                .unwrap();
            let mut request = Vec::new();
            let mut chunk = [0; 1024];
            while !request.windows(4).any(|bytes| bytes == b"\r\n\r\n") {
                let count = socket.read(&mut chunk).unwrap();
                assert!(count > 0);
                request.extend_from_slice(&chunk[..count]);
            }
            assert!(request.starts_with(b"POST /adapter HTTP/1.1\r\n"));
            let body = r#"{"error":"User is banned from this scene"}"#;
            write!(socket, "HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nRetry-After: 30\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        });
        let mut wallet = Wallet::default();
        wallet.finalize_as_guest_with_seed([7; 32]);
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let error = runtime
            .block_on(request_adapter(
                CredentialRequest {
                    method: "POST",
                    url: format!("http://{address}/adapter"),
                    metadata: "{}".into(),
                },
                wallet,
                reqwest::Client::new(),
            ))
            .unwrap_err();
        server.join().unwrap();
        assert_eq!(error.kind, FailureKind::Denied);
        assert_eq!(error.status, Some(403));
        assert_eq!(
            error.message.as_deref(),
            Some("User is banned from this scene")
        );
        assert_eq!(error.retry_after, Some(30.0));
    }

    #[test]
    fn only_continuous_healthy_rooms_reset_their_retry_budget() {
        let mut app = App::new();
        app.init_resource::<Time>()
            .add_systems(PostUpdate, observe_stable_connections);
        let health = ConnectionHealth::default();
        health.connected();
        let mut recovery = RoomRecovery::default();
        recovery.fail(0.0, AdmissionError::new(FailureKind::Transient));
        recovery.failure = None;
        let room = app.world_mut().spawn((recovery, health.clone())).id();
        app.update();
        app.world_mut()
            .resource_mut::<Time>()
            .advance_by(std::time::Duration::from_secs(29));
        app.update();
        assert_eq!(
            app.world()
                .get::<RoomRecovery>(room)
                .unwrap()
                .retry
                .attempts,
            1
        );
        health.disconnected();
        app.update();
        health.connected();
        app.update();
        app.world_mut()
            .resource_mut::<Time>()
            .advance_by(std::time::Duration::from_secs(29));
        app.update();
        assert_eq!(
            app.world()
                .get::<RoomRecovery>(room)
                .unwrap()
                .retry
                .attempts,
            1
        );
        app.world_mut()
            .resource_mut::<Time>()
            .advance_by(std::time::Duration::from_secs(1));
        app.update();
        assert_eq!(
            app.world()
                .get::<RoomRecovery>(room)
                .unwrap()
                .retry
                .attempts,
            0
        );
    }

    #[test]
    fn connection_health_never_resets_denied_or_suspended_rooms() {
        let mut app = App::new();
        app.init_resource::<Time>()
            .add_systems(PostUpdate, observe_stable_connections);
        let health = ConnectionHealth::default();
        health.connected();
        let mut denied = RoomRecovery::default();
        denied.fail(0.0, AdmissionError::new(FailureKind::Denied));
        let room = app.world_mut().spawn((denied, health.clone())).id();
        let mut suspended = RoomRecovery::default();
        suspended.fail(0.0, AdmissionError::new(FailureKind::Transient));
        suspended.failure = None;
        let paused = app
            .world_mut()
            .spawn((suspended, health, RoomSuspended))
            .id();
        app.update();
        app.world_mut()
            .resource_mut::<Time>()
            .advance_by(std::time::Duration::from_secs(31));
        app.update();
        let denied = app.world().get::<RoomRecovery>(room).unwrap();
        assert_eq!(denied.failure, Some(FailureKind::Denied));
        assert!(!denied.can_retry(100.0));
        assert_eq!(denied.retry.attempts, 1);
        assert_eq!(
            app.world()
                .get::<RoomRecovery>(paused)
                .unwrap()
                .retry
                .attempts,
            1
        );
    }

    #[test]
    fn cancelled_socket_lifetime_cannot_leave_healthy_state_behind() {
        let health = ConnectionHealth::default();
        let lifetime = health.reset_on_drop();
        health.connected();
        assert!(health.is_connected());
        drop(lifetime);
        assert!(!health.is_connected());
    }

    #[cfg(feature = "livekit")]
    fn completion_app() -> App {
        let mut app = App::new();
        let mut wallet = Wallet::default();
        wallet.finalize_as_guest_with_seed([7; 32]);
        app.insert_resource(wallet)
            .init_resource::<Time>()
            .init_resource::<AccessStatus>()
            .init_resource::<crate::SceneAdmission>()
            .add_event::<crate::websocket_room::StartWsRoom>()
            .add_event::<crate::signed_login::StartSignedLogin>()
            .add_event::<crate::archipelago::StartArchipelago>()
            .add_systems(Update, (finish_credentials, publish_access).chain());
        #[cfg(feature = "livekit")]
        app.add_event::<crate::livekit::StartLivekit>();
        app
    }

    #[cfg(feature = "livekit")]
    fn completed(app: &App, result: Result<String, AdmissionError>) -> CredentialTask {
        let task = IoTaskPool::get_or_init(bevy::tasks::TaskPool::new).spawn(async move { result });
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while !task.is_finished() && std::time::Instant::now() < deadline {
            std::thread::yield_now();
        }
        assert!(task.is_finished());
        CredentialTask {
            task,
            identity: app.world().resource::<Wallet>().address().unwrap(),
        }
    }

    #[cfg(feature = "livekit")]
    #[test]
    fn failed_mint_then_success_keeps_the_entity_and_resets_only_after_connection() {
        let mut app = completion_app();
        let task = completed(&app, Err(AdmissionError::status(503, Some(15.0))));
        let entity = app
            .world_mut()
            .spawn((RoomRecovery::default(), NeedsAdapter, task))
            .id();
        app.update();
        let recovery = app.world().get::<RoomRecovery>(entity).unwrap();
        assert_eq!(recovery.failure, Some(FailureKind::Transient));
        assert_eq!(recovery.retry.due, 15.0);
        assert!(app.world().get::<NeedsAdapter>(entity).is_some());
        let task = completed(
            &app,
            Ok("livekit:wss://rooms.example/?access_token=fresh".to_owned()),
        );
        app.world_mut().entity_mut(entity).insert(task);
        app.update();
        assert!(app.world().get::<NeedsAdapter>(entity).is_none());
        let recovery = app.world().get::<RoomRecovery>(entity).unwrap();
        assert_eq!(recovery.failure, None);
        assert_eq!(recovery.retry.attempts, 1);
        let events = app
            .world()
            .resource::<Events<crate::livekit::StartLivekit>>();
        let event = events.iter_current_update_events().next().unwrap();
        assert_eq!(event.entity, entity);
        assert_eq!(event.context, None);
    }

    #[cfg(feature = "livekit")]
    #[test]
    fn scene_credential_results_share_recovery_and_moderation_evidence() {
        for (status, message, world, scope) in [
            (
                403,
                "Access denied, platform-banned user",
                false,
                Some(crate::BanScope::Platform),
            ),
            (
                403,
                "User is banned from this scene",
                false,
                Some(crate::BanScope::Scene),
            ),
            (
                401,
                "You are banned from world example",
                true,
                Some(crate::BanScope::World),
            ),
            (401, "You are banned from world example", false, None),
            (403, "Forbidden", false, None),
            (503, "Access denied, platform-banned user", false, None),
        ] {
            let mut app = completion_app();
            let mut error = AdmissionError::status(status, Some(15.0));
            error.message = Some(message.to_owned());
            let task = completed(&app, Err(error));
            let entity = app
                .world_mut()
                .spawn((
                    RoomRecovery::default(),
                    NeedsAdapter,
                    task,
                    crate::SceneRoomTarget {
                        scene: crate::SetCurrentScene {
                            realm_name: "realm".into(),
                            realm_about_url: String::new(),
                            scene_id: "scene".into(),
                            authoritative_multiplayer: false,
                        },
                        is_world: world,
                        realm_served: false,
                    },
                    RoomAccessScope(AccessScope::Scene("scene".into())),
                ))
                .id();
            app.update();
            let admission = app.world().resource::<crate::SceneAdmission>();
            match scope {
                Some(scope) => assert!(
                    matches!(admission.view(), crate::AdmissionView::Refused { scope: actual, scene_id: "scene", .. } if actual == scope)
                ),
                None => assert_eq!(admission.view(), crate::AdmissionView::Unknown),
            }
            let recovery = app.world().get::<RoomRecovery>(entity).unwrap();
            assert_eq!(
                recovery.failure,
                Some(if status == 503 {
                    FailureKind::Transient
                } else {
                    FailureKind::Denied
                })
            );
            assert_eq!(
                app.world()
                    .resource::<AccessStatus>()
                    .is_denied(&AccessScope::Scene("scene".into())),
                status != 503
            );
            if status != 503 {
                assert!(!recovery.can_retry(100.0));
            }
            assert_eq!(
                app.world().get::<BanRecheck>(entity).is_some(),
                scope.is_some()
            );

            if scope.is_some() {
                for error in [
                    AdmissionError::status(503, None),
                    AdmissionError::new(FailureKind::Transient),
                    AdmissionError::new(FailureKind::Invalid),
                ] {
                    let before = app.world().resource::<crate::SceneAdmission>().clone();
                    let task = completed(&app, Err(error));
                    app.world_mut().entity_mut(entity).insert(task);
                    app.update();
                    assert_eq!(*app.world().resource::<crate::SceneAdmission>(), before);
                    assert!(app.world().get::<BanRecheck>(entity).is_some());
                    let recovery = app.world().get::<RoomRecovery>(entity).unwrap();
                    assert_eq!(recovery.failure, Some(FailureKind::Denied));
                    let now = app.world().resource::<Time>().elapsed_secs_f64();
                    assert!(!recovery.retry.ready(now + BAN_RECHECK_SECS - 0.1));
                    assert!(recovery.retry.ready(now + BAN_RECHECK_SECS));
                    assert!(app
                        .world()
                        .resource::<AccessStatus>()
                        .is_denied(&AccessScope::Scene("scene".into())));
                }
            }

            let task = completed(
                &app,
                Ok("livekit:wss://rooms.example/?access_token=fresh".into()),
            );
            app.world_mut().entity_mut(entity).insert(task);
            app.update();
            assert_eq!(
                app.world().resource::<crate::SceneAdmission>().view(),
                crate::AdmissionView::Allowed { scene_id: "scene" }
            );
            assert!(app.world().get::<BanRecheck>(entity).is_none());
            assert!(!app
                .world()
                .resource::<AccessStatus>()
                .is_denied(&AccessScope::Scene("scene".into())));
        }
    }

    #[cfg(feature = "livekit")]
    #[test]
    fn scene_metadata_ban_cancels_older_admission_without_postponing_rechecks() {
        for previous in ["none", "recheck", "earlier_ban"] {
            let mut app = completion_app();
            app.init_resource::<common::structs::CurrentRealm>()
                .init_resource::<common::structs::PreviewMode>()
                .add_systems(
                    Update,
                    crate::scene_bans::apply_scene_bans.before(finish_credentials),
                );
            let address = app.world().resource::<Wallet>().address().unwrap();
            let room = app
                .world_mut()
                .spawn((
                    CredentialRequest {
                        method: "POST",
                        url: "https://rooms.example/adapter".into(),
                        metadata: "{}".into(),
                    },
                    NeedsAdapter,
                    crate::SceneRoomModeration::default(),
                    crate::SceneRoomTarget {
                        scene: crate::SetCurrentScene {
                            realm_name: "realm".into(),
                            realm_about_url: String::new(),
                            scene_id: "scene".into(),
                            authoritative_multiplayer: false,
                        },
                        is_world: false,
                        realm_served: false,
                    },
                ))
                .id();
            if previous != "none" {
                app.world_mut().entity_mut(room).insert(BanRecheck);
            }
            if previous == "earlier_ban" {
                app.world_mut()
                    .get_mut::<crate::SceneRoomModeration>(room)
                    .unwrap()
                    .banned_addresses
                    .insert(address);
                app.update();
                app.world_mut()
                    .get_mut::<crate::SceneRoomModeration>(room)
                    .unwrap()
                    .banned_addresses
                    .clear();
                app.update();
            }
            let task = completed(
                &app,
                Ok("livekit:wss://rooms.example/?access_token=old".into()),
            );
            app.world_mut().entity_mut(room).insert(task);
            app.world_mut()
                .get_mut::<crate::SceneRoomModeration>(room)
                .unwrap()
                .banned_addresses
                .insert(address);
            app.update();
            assert!(app.world().get::<CredentialTask>(room).is_none());
            assert_eq!(
                app.world()
                    .resource::<crate::SceneAdmission>()
                    .banned_scene("", address),
                Some("scene")
            );
            assert!(app
                .world()
                .resource::<Events<crate::livekit::StartLivekit>>()
                .is_empty());
            let due = app.world().get::<RoomRecovery>(room).unwrap().retry.due;
            app.world_mut()
                .resource_mut::<Time>()
                .advance_by(std::time::Duration::from_secs(2));
            app.world_mut()
                .get_mut::<crate::SceneRoomModeration>(room)
                .unwrap()
                .scene_admins
                .insert(address);
            app.update();
            assert_eq!(
                app.world().get::<RoomRecovery>(room).unwrap().retry.due,
                due
            );

            let task = completed(
                &app,
                Ok("livekit:wss://rooms.example/?access_token=fresh".into()),
            );
            app.world_mut().entity_mut(room).insert(task);
            app.update();
            assert_eq!(
                app.world()
                    .resource::<crate::SceneAdmission>()
                    .banned_scene("", address),
                None
            );
            let mut metadata = crate::SceneRoomModeration::default();
            metadata.banned_addresses.insert(address);
            let task = completed(
                &app,
                Ok("livekit:wss://rooms.example/?access_token=before-next-ban".into()),
            );
            app.world_mut().entity_mut(room).insert((metadata, task));
            app.update();
            assert_eq!(
                app.world()
                    .resource::<crate::SceneAdmission>()
                    .banned_scene("", address),
                Some("scene")
            );
            assert_eq!(
                app.world()
                    .resource::<Events<crate::livekit::StartLivekit>>()
                    .len(),
                1
            );
        }
    }

    #[cfg(feature = "livekit")]
    #[test]
    fn scene_ban_survives_failed_rechecks_until_fresh_admission() {
        let mut app = completion_app();
        let address = app.world().resource::<Wallet>().address().unwrap();
        let mut error = AdmissionError::status(403, None);
        error.message = Some("User is banned from this scene".into());
        let task = completed(&app, Err(error));
        let room = app
            .world_mut()
            .spawn((
                RoomRecovery::default(),
                NeedsAdapter,
                task,
                crate::SceneRoomTarget {
                    scene: crate::SetCurrentScene {
                        realm_name: "realm".into(),
                        realm_about_url: "https://realm/about".into(),
                        scene_id: "scene".into(),
                        authoritative_multiplayer: false,
                    },
                    is_world: false,
                    realm_served: false,
                },
                RoomAccessScope(AccessScope::Scene("scene".into())),
                crate::SceneRoomModeration::default(),
            ))
            .id();
        app.update();
        assert!(app.world().get::<BanRecheck>(room).is_some());
        assert!(app.world().get::<RoomRecovery>(room).unwrap().retry.due >= BAN_RECHECK_SECS);
        for error in [
            AdmissionError::status(503, None),
            AdmissionError::status(503, Some(45.0)),
            AdmissionError::status(403, None),
        ] {
            let delay = error.retry_after.unwrap_or_default().max(BAN_RECHECK_SECS);
            let task = completed(&app, Err(error));
            app.world_mut().entity_mut(room).insert(task);
            app.update();
            assert_eq!(
                app.world()
                    .resource::<crate::SceneAdmission>()
                    .banned_scene("https://realm/about", address),
                Some("scene")
            );
            assert!(app
                .world()
                .resource::<AccessStatus>()
                .is_denied(&AccessScope::Scene("scene".into())));
            let now = app.world().resource::<Time>().elapsed_secs_f64();
            assert!(app.world().get::<RoomRecovery>(room).unwrap().retry.due >= now + delay);
        }
        let task = completed(
            &app,
            Ok("livekit:wss://rooms.example/?access_token=fresh".into()),
        );
        app.world_mut().entity_mut(room).insert(task);
        app.update();
        assert!(app.world().get::<BanRecheck>(room).is_none());
        assert!(app
            .world()
            .get::<crate::SceneRoomModeration>(room)
            .is_none());
        assert_eq!(
            app.world()
                .resource::<crate::SceneAdmission>()
                .banned_scene("https://realm/about", address),
            None
        );
        assert!(!app
            .world()
            .resource::<AccessStatus>()
            .is_denied(&AccessScope::Scene("scene".into())));
    }

    #[cfg(feature = "livekit")]
    #[test]
    fn scene_metadata_unban_and_reban_cancel_an_older_request_in_one_flush() {
        let mut app = completion_app();
        app.init_resource::<common::structs::CurrentRealm>()
            .init_resource::<common::structs::PreviewMode>()
            .add_systems(
                Update,
                crate::scene_bans::apply_scene_bans.before(finish_credentials),
            );
        let address = app.world().resource::<Wallet>().address().unwrap();
        let mut metadata = crate::SceneRoomModeration::default();
        metadata.banned_addresses.insert(address);
        let room = app
            .world_mut()
            .spawn((
                CredentialRequest {
                    method: "POST",
                    url: "https://rooms.example/adapter".into(),
                    metadata: "{}".into(),
                },
                NeedsAdapter,
                metadata,
                crate::SceneRoomTarget {
                    scene: crate::SetCurrentScene {
                        realm_name: "realm".into(),
                        realm_about_url: String::new(),
                        scene_id: "scene".into(),
                        authoritative_multiplayer: false,
                    },
                    is_world: false,
                    realm_served: false,
                },
            ))
            .id();
        app.update();
        app.world_mut()
            .get_mut::<RoomRecovery>(room)
            .unwrap()
            .retry
            .due = 45.0;
        let task = completed(
            &app,
            Ok("livekit:wss://rooms.example/?access_token=before-reban".into()),
        );
        app.world_mut().entity_mut(room).insert(task);
        crate::livekit::apply_scene_room_metadata(
            &mut app.world_mut().commands(),
            room,
            r#"{"bannedAddresses":[],"sceneAdmins":[]}"#,
        );
        crate::livekit::apply_scene_room_metadata(
            &mut app.world_mut().commands(),
            room,
            &serde_json::json!({"bannedAddresses":[address.to_string()],"sceneAdmins":[]})
                .to_string(),
        );
        app.update();
        assert_eq!(
            app.world()
                .resource::<crate::SceneAdmission>()
                .banned_scene("", address),
            Some("scene")
        );
        assert!(app
            .world()
            .resource::<Events<crate::livekit::StartLivekit>>()
            .is_empty());
        assert!(app.world().get::<RoomRecovery>(room).unwrap().retry.due >= 45.0);
    }

    #[cfg(feature = "livekit")]
    #[test]
    fn unrelated_and_cancelled_credentials_cannot_publish_scene_admission() {
        for cancellation in ["other_room", "paused", "identity", "despawned"] {
            let mut app = completion_app();
            app.insert_resource(crate::SceneAdmission::allowed("current"));
            let mut error = AdmissionError::status(403, None);
            error.message = Some("Access denied, platform-banned user".into());
            let task = completed(&app, Err(error));
            let entity = app
                .world_mut()
                .spawn((RoomRecovery::default(), NeedsAdapter, task))
                .id();
            if cancellation != "other_room" {
                app.world_mut()
                    .entity_mut(entity)
                    .insert(crate::SceneRoomTarget {
                        scene: crate::SetCurrentScene {
                            realm_name: "realm".into(),
                            realm_about_url: String::new(),
                            scene_id: "old".into(),
                            authoritative_multiplayer: false,
                        },
                        is_world: false,
                        realm_served: false,
                    });
            }
            match cancellation {
                "paused" => {
                    app.world_mut().entity_mut(entity).insert(RoomSuspended);
                }
                "identity" => {
                    app.world_mut()
                        .resource_mut::<Wallet>()
                        .finalize_as_guest_with_seed([9; 32]);
                }
                "despawned" => {
                    app.world_mut().despawn(entity);
                }
                _ => {}
            }
            app.update();
            assert_eq!(
                app.world().resource::<crate::SceneAdmission>().view(),
                crate::AdmissionView::Allowed {
                    scene_id: "current"
                },
                "{cancellation}"
            );
        }
    }

    #[cfg(feature = "livekit")]
    #[test]
    fn changing_scene_keeps_refusals_and_retry_deadlines_until_that_scene_is_admitted() {
        let mut app = completion_app();
        app.init_resource::<common::structs::AppConfig>()
            .init_resource::<common::structs::CurrentRealm>()
            .init_resource::<common::structs::PreviewMode>()
            .init_resource::<ipfs::world_access::WorldCommsSecret>()
            .init_resource::<crate::SceneRoomConnection>()
            .init_resource::<crate::SceneRoomAdapterOverride>()
            .init_resource::<crate::DisableSceneRoomGatekeeper>()
            .add_event::<crate::SetCurrentScene>()
            .add_systems(Update, crate::connect_scene_room.before(finish_credentials));
        app.world_mut()
            .spawn(crate::global_crdt::GlobalCrdtState::new(None));
        let address = app.world().resource::<Wallet>().address().unwrap();
        let select = |app: &mut App, scene: &str| {
            app.world_mut().send_event(crate::SetCurrentScene {
                realm_name: "realm".into(),
                realm_about_url: String::new(),
                scene_id: scene.into(),
                authoritative_multiplayer: false,
            });
            app.update();
            app.world_mut()
                .query_filtered::<Entity, With<crate::SceneRoomTarget>>()
                .single(app.world())
                .unwrap()
        };
        let a = select(&mut app, "a");
        let mut refusal = AdmissionError::status(403, Some(45.0));
        refusal.message = Some("User is banned from this scene".into());
        let task = completed(&app, Err(refusal));
        app.world_mut().entity_mut(a).insert(task);
        app.update();
        let due = app.world().get::<RoomRecovery>(a).unwrap().retry.due;

        let b = select(&mut app, "b");
        assert!(app.world().get_entity(a).is_err());
        let task = completed(
            &app,
            Ok("livekit:wss://rooms.example?access_token=test".into()),
        );
        app.world_mut().entity_mut(b).insert(task);
        app.update();
        assert!(app
            .world()
            .resource::<crate::SceneAdmission>()
            .is_scene_banned("", address, "a"));
        assert_eq!(
            app.world().resource::<crate::SceneAdmission>().view(),
            crate::AdmissionView::Allowed { scene_id: "b" }
        );

        // A same-wallet signer refresh must cancel old work without forgetting scene bans.
        app.world_mut()
            .resource_mut::<Wallet>()
            .finalize_as_guest_with_seed([7; 32]);
        app.update();
        assert!(app
            .world()
            .resource::<crate::SceneAdmission>()
            .is_scene_banned("", address, "a"));
        let a = select(&mut app, "a");
        assert!(app.world().get::<BanRecheck>(a).is_some());
        let recovery = app.world().get::<RoomRecovery>(a).unwrap();
        assert_eq!(recovery.failure, Some(FailureKind::Denied));
        assert_eq!(recovery.retry.due, due);
        assert!(!recovery.retry.ready(44.9));
        assert_eq!(
            app.world()
                .resource::<crate::SceneAdmission>()
                .banned_scene("", address),
            Some("a")
        );

        let task = completed(
            &app,
            Ok("livekit:wss://rooms.example?access_token=test".into()),
        );
        app.world_mut().entity_mut(a).insert(task);
        app.update();
        assert!(!app
            .world()
            .resource::<crate::SceneAdmission>()
            .is_scene_banned("", address, "a"));
        assert!(app.world().get::<BanRecheck>(a).is_none());
    }

    #[cfg(feature = "livekit")]
    #[test]
    fn replacing_scene_ownership_clears_admission_before_old_results_finish() {
        for replacement in [
            "wallet",
            "same_wallet",
            "owner_gone",
            "realm",
            "scene",
            "leave",
        ] {
            let mut app = completion_app();
            app.init_resource::<common::structs::AppConfig>()
                .init_resource::<common::structs::CurrentRealm>()
                .init_resource::<common::structs::PreviewMode>()
                .init_resource::<ipfs::world_access::WorldCommsSecret>()
                .init_resource::<crate::SceneRoomConnection>()
                .init_resource::<crate::SceneRoomAdapterOverride>()
                .init_resource::<crate::DisableSceneRoomGatekeeper>()
                .add_event::<crate::SetCurrentScene>()
                .add_systems(Update, crate::connect_scene_room.before(finish_credentials));
            app.world_mut()
                .spawn(crate::global_crdt::GlobalCrdtState::new(None));
            app.world_mut().send_event(crate::SetCurrentScene {
                realm_name: "realm".into(),
                realm_about_url: String::new(),
                scene_id: "old".into(),
                authoritative_multiplayer: false,
            });
            app.update();
            let old = app
                .world_mut()
                .query_filtered::<Entity, With<crate::SceneRoomTarget>>()
                .single(app.world())
                .unwrap();
            let mut error = AdmissionError::status(403, None);
            error.message = Some("Access denied, platform-banned user".into());
            let task = completed(&app, Err(error));
            app.world_mut().entity_mut(old).insert(task);
            app.insert_resource(crate::SceneAdmission::from_refusal(
                403,
                Some("Access denied, platform-banned user"),
                false,
                "old",
            ));
            match replacement {
                "owner_gone" => {
                    app.world_mut().despawn(old);
                    app.world_mut()
                        .resource_mut::<Wallet>()
                        .finalize_as_guest_with_seed([9; 32]);
                }
                "wallet" => app
                    .world_mut()
                    .resource_mut::<Wallet>()
                    .finalize_as_guest_with_seed([9; 32]),
                "same_wallet" => app
                    .world_mut()
                    .resource_mut::<Wallet>()
                    .finalize_as_guest_with_seed([7; 32]),
                "realm" => {
                    app.world_mut()
                        .resource_mut::<common::structs::CurrentRealm>()
                        .about_url = "https://new.example/about".into()
                }
                _ => {
                    app.world_mut().send_event(crate::SetCurrentScene {
                        realm_name: "realm".into(),
                        realm_about_url: String::new(),
                        scene_id: if replacement == "leave" { "" } else { "new" }.into(),
                        authoritative_multiplayer: false,
                    });
                }
            }
            app.update();
            assert!(app.world().get_entity(old).is_err(), "{replacement}");
            assert_eq!(
                app.world().resource::<crate::SceneAdmission>().view(),
                crate::AdmissionView::Unknown,
                "{replacement}"
            );
            assert!(app
                .world()
                .resource::<Events<crate::livekit::StartLivekit>>()
                .is_empty());
        }
    }

    #[test]
    fn a_ws_room_is_a_realm_room_or_a_local_previews_scene_room() {
        use AdapterKind::*;
        for (kind, realm, preview_scene, allowed) in [
            (Livekit, false, false, true),
            (Websocket, true, false, true),
            (Websocket, false, true, true),
            (Websocket, false, false, false),
            (Archipelago, true, false, true),
            (Archipelago, false, true, false),
            (Offline, false, true, false),
            (SignedLogin, true, true, false),
        ] {
            assert_eq!(
                credential_names_allowed_room(kind, realm, preview_scene),
                allowed,
                "{kind:?} realm={realm} preview_scene={preview_scene}"
            );
        }
    }

    #[cfg(feature = "livekit")]
    #[test]
    fn a_ws_room_scene_credential_starts_a_room_only_for_a_local_preview_scene() {
        for (scene_id, allowed) in [("b64-L3Byb2plY3QtaG9zdA==", true), ("bafyscene", false)] {
            let mut app = completion_app();
            let context = app.world_mut().spawn_empty().id();
            let task = completed(
                &app,
                Ok("ws-room:ws://127.0.0.1:8000/mini-comms/scene".to_owned()),
            );
            let entity = app
                .world_mut()
                .spawn((
                    RoomContext(context),
                    RoomRecovery::default(),
                    NeedsAdapter,
                    task,
                    crate::SceneRoomTarget {
                        scene: crate::SetCurrentScene {
                            realm_name: "realm".into(),
                            realm_about_url: String::new(),
                            scene_id: scene_id.into(),
                            authoritative_multiplayer: false,
                        },
                        is_world: false,
                        realm_served: false,
                    },
                ))
                .id();
            app.update();

            let started: Vec<_> = app
                .world()
                .resource::<Events<crate::websocket_room::StartWsRoom>>()
                .iter_current_update_events()
                .map(|event| (event.entity, event.context))
                .collect();
            let recovery = app.world().get::<RoomRecovery>(entity).unwrap();
            if allowed {
                assert_eq!(started, [(entity, context)], "{scene_id}");
                assert_eq!(recovery.failure, None);
                assert!(app.world().get::<NeedsAdapter>(entity).is_none());
            } else {
                assert!(started.is_empty(), "{scene_id}");
                assert_eq!(recovery.failure, Some(FailureKind::Invalid));
                assert!(app.world().get::<NeedsAdapter>(entity).is_some());
            }
        }
    }

    /// A refresh that names the other kind of room starts it on a fresh entity: on the old one
    /// the first kind's components would keep asking for credentials, or redial its address.
    #[cfg(feature = "livekit")]
    #[test]
    fn a_scene_room_answered_with_the_other_kind_starts_on_a_fresh_entity() {
        use crate::TransportType;
        const WS: &str = "ws-room:ws://127.0.0.1:8000/mini-comms/scene";
        const LIVEKIT: &str = "livekit:wss://rooms.example?access_token=test";
        for (running, answer, replaced) in [
            (TransportType::Livekit, WS, true),
            (TransportType::WebsocketRoom, LIVEKIT, true),
            (TransportType::Livekit, LIVEKIT, false),
            (TransportType::WebsocketRoom, WS, false),
        ] {
            let mut app = completion_app();
            let context = app.world_mut().spawn_empty().id();
            let task = completed(&app, Ok(answer.to_owned()));
            let (sender, _receiver) = tokio::sync::mpsc::channel(1);
            let old = app
                .world_mut()
                .spawn((
                    crate::scene_room_parts(
                        crate::SceneRoomTarget {
                            scene: crate::SetCurrentScene {
                                realm_name: "realm".into(),
                                realm_about_url: String::new(),
                                scene_id: "b64-L3Byb2plY3QtaG9zdA==".into(),
                                authoritative_multiplayer: true,
                            },
                            is_world: false,
                            realm_served: true,
                        },
                        context,
                        CredentialRequest {
                            method: "POST",
                            url: "http://127.0.0.1:8000/get-scene-adapter".into(),
                            metadata: "{}".into(),
                        },
                    ),
                    crate::Transport {
                        transport_type: running,
                        sender,
                        control: None,
                        context,
                    },
                    NeedsAdapter,
                    task,
                ))
                .id();
            app.update();

            let world = app.world();
            let mut started: Vec<Entity> = world
                .resource::<Events<crate::websocket_room::StartWsRoom>>()
                .iter_current_update_events()
                .map(|event| event.entity)
                .collect();
            started.extend(
                world
                    .resource::<Events<crate::livekit::StartLivekit>>()
                    .iter_current_update_events()
                    .map(|event| event.entity),
            );
            let [room] = started[..] else {
                panic!("{answer}: one room starts, got {started:?}");
            };
            assert_eq!(room != old, replaced, "{answer}");
            assert_eq!(world.get_entity(old).is_err(), replaced, "{answer}");
            // the room it starts on is still the scene's room, and can ask again
            assert!(
                world
                    .get::<crate::SceneRoomTarget>(room)
                    .unwrap()
                    .realm_served
            );
            assert_eq!(
                world.get::<crate::SceneRoom>(room).unwrap().0,
                "b64-L3Byb2plY3QtaG9zdA=="
            );
            assert_eq!(world.get::<RoomContext>(room).unwrap().0, context);
            assert_eq!(
                world.get::<CredentialRequest>(room).unwrap().url,
                "http://127.0.0.1:8000/get-scene-adapter"
            );
            assert!(world.get::<NeedsAdapter>(room).is_none());
            // nothing of the kind it replaced came along
            assert_eq!(world.get::<crate::Transport>(room).is_none(), replaced);
        }
    }

    /// A local preview's scene asks the preview's own endpoint only when it runs with a server:
    /// any other scene keeps the room the hosted gatekeeper names.
    #[cfg(feature = "livekit")]
    #[test]
    fn only_a_preview_scene_with_a_server_asks_the_previews_own_endpoint() {
        const ABOUT: &str = "http://127.0.0.1:8000/about";
        const OWN: &str = "http://127.0.0.1:8000/get-scene-adapter";
        let mut realm = common::structs::CurrentRealm {
            about_url: ABOUT.to_owned(),
            comms: Some(common::structs::CommsConfig {
                healthy: true,
                protocol: "v3".to_owned(),
                fixed_adapter: None,
                adapter: None,
                gatekeeper_url: Some(OWN.to_owned()),
            }),
            ..Default::default()
        };
        realm.config.local_scene_parcels = Some(vec!["0,0".to_owned()]);
        let mut app = completion_app();
        app.init_resource::<common::structs::AppConfig>()
            .insert_resource(realm)
            .init_resource::<common::structs::PreviewMode>()
            .init_resource::<ipfs::world_access::WorldCommsSecret>()
            .init_resource::<crate::SceneRoomConnection>()
            .init_resource::<crate::SceneRoomAdapterOverride>()
            .init_resource::<crate::DisableSceneRoomGatekeeper>()
            .add_event::<crate::SetCurrentScene>()
            .add_systems(Update, crate::connect_scene_room.before(finish_credentials));
        app.world_mut()
            .spawn(crate::global_crdt::GlobalCrdtState::new(None));
        let mut asked = |scene_id: &str, authoritative_multiplayer: bool| {
            app.world_mut().send_event(crate::SetCurrentScene {
                realm_name: "LocalPreview".into(),
                realm_about_url: ABOUT.into(),
                scene_id: scene_id.into(),
                authoritative_multiplayer,
            });
            app.update();
            let (request, target) = app
                .world_mut()
                .query::<(&CredentialRequest, &crate::SceneRoomTarget)>()
                .single(app.world())
                .unwrap();
            let metadata: serde_json::Value = serde_json::from_str(&request.metadata).unwrap();
            (
                request.url.clone(),
                metadata.get("origin").cloned(),
                target.realm_served,
            )
        };
        const PREVIEW: &str = "b64-L3Byb2plY3QtaG9zdA==";

        let (url, origin, realm_served) = asked(PREVIEW, false);
        assert_eq!(url, crate::preview_gatekeeper_url());
        assert_eq!((origin, realm_served), (None, false));

        // the scene turns its server on: the room is asked for again, at the preview
        let (url, origin, realm_served) = asked(PREVIEW, true);
        assert_eq!(url, OWN);
        assert_eq!(origin, Some(serde_json::json!("http://127.0.0.1:8000")));
        assert!(realm_served);

        // a deployed scene's flag moves nothing
        let (url, origin, realm_served) = asked("bafyscene", true);
        assert_eq!(url, crate::gatekeeper_url());
        assert_eq!((origin, realm_served), (None, false));
    }

    #[cfg(feature = "livekit")]
    #[test]
    fn signed_login_result_cannot_start_another_signed_login() {
        let mut app = completion_app();
        let context = app.world_mut().spawn_empty().id();
        let task = completed(
            &app,
            Ok("signed-login:https://rooms.example/login".to_owned()),
        );
        let entity = app
            .world_mut()
            .spawn((
                RealmAdapter,
                RoomContext(context),
                RoomRecovery::default(),
                NeedsAdapter,
                task,
            ))
            .id();
        app.update();

        let recovery = app.world().get::<RoomRecovery>(entity).unwrap();
        assert_eq!(recovery.failure, Some(FailureKind::Invalid));
        assert!(!recovery.can_retry(60.0));
        assert!(app
            .world()
            .resource::<Events<crate::signed_login::StartSignedLogin>>()
            .is_empty());
    }

    #[cfg(feature = "livekit")]
    #[test]
    fn paused_old_identity_and_despawned_completions_cannot_create_rooms() {
        for cancellation in ["paused", "identity", "despawned"] {
            let mut app = completion_app();
            let task = completed(
                &app,
                Ok("livekit:wss://rooms.example/?access_token=old".to_owned()),
            );
            let entity = app
                .world_mut()
                .spawn((RoomRecovery::default(), NeedsAdapter, task))
                .id();
            match cancellation {
                "paused" => {
                    app.world_mut().entity_mut(entity).insert(RoomSuspended);
                }
                "identity" => {
                    app.world_mut()
                        .resource_mut::<Wallet>()
                        .finalize_as_guest_with_seed([9; 32]);
                }
                _ => {
                    app.world_mut().despawn(entity);
                }
            }
            app.update();
            assert!(
                app.world()
                    .resource::<Events<crate::livekit::StartLivekit>>()
                    .is_empty(),
                "{cancellation}"
            );
            assert!(app.world().get::<CredentialTask>(entity).is_none());
        }
    }

    #[test]
    fn denial_and_explicit_access_change_affect_only_the_named_room() {
        let mut app = App::new();
        app.init_resource::<AccessStatus>()
            .add_systems(Update, (apply_access_changes, publish_access).chain());
        let scene_scope = AccessScope::Scene("scene".into());
        let chat_scope = AccessScope::PrivateChat;
        let denial = RoomRecovery {
            failure: Some(FailureKind::Denied),
            ..Default::default()
        };
        let scene = app
            .world_mut()
            .spawn((RoomAccessScope(scene_scope.clone()), denial.clone()))
            .id();
        let chat = app
            .world_mut()
            .spawn((RoomAccessScope(chat_scope.clone()), denial))
            .id();
        app.update();
        assert!(app
            .world()
            .resource::<AccessStatus>()
            .is_denied(&scene_scope));
        app.world_mut()
            .resource_mut::<AccessStatus>()
            .remove_scope(&scene_scope);
        app.update();
        assert_eq!(
            app.world().get::<RoomRecovery>(scene).unwrap().failure,
            None
        );
        assert_eq!(
            app.world().get::<RoomRecovery>(chat).unwrap().failure,
            Some(FailureKind::Denied)
        );
        app.world_mut().despawn(chat);
        assert!(!app
            .world()
            .resource::<AccessStatus>()
            .is_denied(&chat_scope));
    }

    #[test]
    fn denial_is_terminal_but_server_errors_retry() {
        assert!(AdmissionError::status(401, None).terminal());
        assert!(AdmissionError::status(403, None).terminal());
        assert!(!AdmissionError::status(503, Some(15.0)).terminal());
        assert_eq!(
            AdmissionError::status(429, Some(15.0)).retry_after,
            Some(15.0)
        );
    }

    #[test]
    fn a_failure_changes_only_its_room_and_respects_retry_after() {
        let mut failed = RoomRecovery::default();
        let healthy = RoomRecovery::default();
        failed.fail(10.0, AdmissionError::status(503, Some(15.0)));
        assert!(!failed.retry.ready(24.0));
        assert!(failed.retry.ready(25.0));
        assert_eq!(healthy.failure, None);
        failed.fail(25.0, AdmissionError::status(403, None));
        assert_eq!(failed.failure, Some(FailureKind::Denied));
        assert!(!failed.can_retry(1000.0));
        failed.reset();
        assert!(failed.can_retry(1000.0));
    }
}
