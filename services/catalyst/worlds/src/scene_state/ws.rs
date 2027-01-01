//! `GET /ws/{scene}`: the client socket. Handshake, then one signed auth
//! frame within the deadline, then admission by the permission core, then
//! (for an unhosted scene that opts in) the load, then the `Init` frame (the
//! entity range and the state snapshot) and the CRDT relay until either side
//! closes or the host closes the client. A socket a newer one of its address
//! replaced closes with [`REPLACED`]; every other host close carries no code.

use std::sync::Arc;
use std::sync::atomic::Ordering;

use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{OriginalUri, Path, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use chrono::NaiveDateTime;
use futures::{SinkExt, StreamExt};
use tokio::sync::mpsc;

use crate::comms::interfaces::AccessPolicy;
use crate::policy::{Access, AccessGrant, Ban, WorldAdmission};
use crate::shared::identity::{Address, AuthorityNotEstablished};

use super::auth::{candidate_paths, verify_auth_frame};
use super::protocol::{MessageType, decode_message, encode_init_message, encode_message};
use super::scene::{Client, Scene, SceneIdentity};
use super::{SceneHostState, SceneKey, SharedState, loader};

/// The close a socket gets when a newer one of its address took its place
/// ([`MAX_CONNECTIONS_PER_ADDRESS`](super::scene::MAX_CONNECTIONS_PER_ADDRESS)).
/// A client that reconnects by itself should not after this close: the
/// socket that replaced it is its own address's.
pub const REPLACED: (u16, &str) = (3005, "Replaced by a newer connection");

/// How long a closed connection's close frame may take to be written.
const CLOSE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// Removes the connection when its socket's task ends, however it ends:
/// nothing else frees a closed connection's index.
struct Joined {
    scene: Arc<Scene>,
    client: Arc<Client>,
}

impl Drop for Joined {
    fn drop(&mut self) {
        self.scene
            .remove_connection(self.client.index, self.client.id);
    }
}

/// What the relay loop woke for.
enum Event {
    Queued(Option<Vec<u8>>),
    Incoming(Option<Result<Message, axum::Error>>),
}

/// Writes `message` unless the host closes the connection first (`None`).
async fn send_unless_closed<S>(
    sink: &mut S,
    client: &Client,
    message: Message,
) -> Option<Result<(), S::Error>>
where
    S: futures::Sink<Message> + Unpin,
{
    tokio::select! {
        biased;
        _ = client.cancel.cancelled() => None,
        sent = sink.send(message) => Some(sent),
    }
}

/// What a socket joins: a hosted scene, or one loaded once the client is admitted.
enum Target {
    Hosted(Arc<Scene>),
    Autoload(SceneIdentity),
}

impl Target {
    fn identity(&self) -> &SceneIdentity {
        match self {
            Self::Hosted(scene) => &scene.identity,
            Self::Autoload(identity) => identity,
        }
    }
}

/// Why a verified identity is not let into a scene.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AdmissionRefused {
    Banned(Ban),
    InvalidSecret,
    NotAllowed,
    /// The world is unknown, on the name deny list or blocked.
    WorldClosed,
    /// The policy could not answer (a store fault): refused, fail closed.
    Undetermined(String),
}

impl std::fmt::Display for AdmissionRefused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Banned(b) => write!(f, "banned ({b:?})"),
            Self::InvalidSecret => f.write_str("shared secret missing or invalid"),
            Self::NotAllowed => f.write_str("not allowed by the world's access setting"),
            Self::WorldClosed => f.write_str("the world is not open"),
            Self::Undetermined(why) => write!(f, "permission undetermined: {why}"),
        }
    }
}

fn undetermined(e: AuthorityNotEstablished) -> AdmissionRefused {
    AdmissionRefused::Undetermined(e.to_string())
}

/// May `address` be in `scene` at `now`? A world scene asks `Policy::readmit`
/// (bans, owner, the access setting; `secret` from the signed metadata), then
/// whether its world is open (`Policy::world_admission`, last: its quota block
/// may wait on the owner), a Genesis scene `Policy::is_banned`, the local
/// development scene nobody. `prior` is how the client was admitted before
/// (a re-check without the secret): a shared-secret world keeps a client it
/// admitted by secret until a ban or an access-type change refuses it, and
/// an authority fault leaves a client admitted as owner undetermined.
pub async fn admit(
    state: &SceneHostState,
    scene: &SceneIdentity,
    address: &Address,
    secret: Option<&str>,
    prior: Option<AccessGrant>,
    now: NaiveDateTime,
) -> Result<Option<AccessGrant>, AdmissionRefused> {
    let scene_id = scene.scene_id();
    match &scene.key {
        SceneKey::Local => Ok(None),
        SceneKey::World(world) => {
            let grant = match state
                .policy
                .readmit(world, address, secret, scene_id, None, prior, now)
                .await
                .map_err(undetermined)?
            {
                Access::Allowed(grant) => Some(grant),
                Access::Banned(ban) => return Err(AdmissionRefused::Banned(ban)),
                Access::InvalidSecret
                    if secret.is_none() && prior == Some(AccessGrant::SharedSecret) =>
                {
                    prior
                }
                Access::InvalidSecret => return Err(AdmissionRefused::InvalidSecret),
                Access::NotAllowed => return Err(AdmissionRefused::NotAllowed),
            };
            match state
                .policy
                .world_admission(world, now)
                .await
                .map_err(undetermined)?
            {
                WorldAdmission::Open(_) => Ok(grant),
                WorldAdmission::Unknown | WorldAdmission::Blocked => {
                    Err(AdmissionRefused::WorldClosed)
                }
            }
        }
        // A Genesis scene's bans are on its place, which a redeploy keeps.
        SceneKey::Genesis(_) | SceneKey::GenesisParcel(_) => match state
            .policy
            .is_banned(
                address,
                scene
                    .deployment
                    .as_ref()
                    .map(crate::comms::access::SceneBanKey::genesis)
                    .as_ref(),
                None,
                now,
            )
            .await
            .map_err(undetermined)?
        {
            Some(ban) => Err(AdmissionRefused::Banned(ban)),
            None => Ok(None),
        },
    }
}

/// The grant and the access revision observed on both sides of its policy read.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Admission {
    pub grant: Option<AccessGrant>,
    pub revision: Option<uuid::Uuid>,
}

pub(crate) async fn access_revision(
    state: &SceneHostState,
    scene: &SceneIdentity,
) -> Result<Option<uuid::Uuid>, AdmissionRefused> {
    let SceneKey::World(world) = &scene.key else {
        return Ok(None);
    };
    tokio::time::timeout(
        std::time::Duration::from_secs(1),
        sqlx::query_scalar("SELECT worlds.scene_host_access_revision($1)")
            .bind(world.key())
            .fetch_one(&state.pool),
    )
    .await
    .map_err(|_| AdmissionRefused::Undetermined("access revision timed out".into()))?
    .map_err(|e| AdmissionRefused::Undetermined(e.to_string()))
}

pub(crate) async fn admit_current(
    state: &SceneHostState,
    scene: &SceneIdentity,
    address: &Address,
    secret: Option<&str>,
    prior: Option<Admission>,
    now: NaiveDateTime,
) -> Result<Admission, AdmissionRefused> {
    let before = access_revision(state, scene).await?;
    let carried = prior.and_then(|prior| {
        prior
            .grant
            .filter(|grant| *grant != AccessGrant::SharedSecret || prior.revision == before)
    });
    let grant = admit(state, scene, address, secret, carried, now).await?;
    let after = access_revision(state, scene).await?;
    if before != after {
        return Err(AdmissionRefused::Undetermined(
            "access changed during admission".into(),
        ));
    }
    Ok(Admission {
        grant,
        revision: after,
    })
}

pub async fn ws_upgrade(
    ws: WebSocketUpgrade,
    Path(scene_name): Path<String>,
    OriginalUri(uri): OriginalUri,
    headers: axum::http::HeaderMap,
    State(state): State<SharedState>,
) -> axum::response::Response {
    let Ok(key) = SceneKey::parse(&scene_name) else {
        return not_loaded(&scene_name, None);
    };
    let key = state.canonical_key(&key).await;
    if key == SceneKey::Local && state.scenes.get(&key.room_key()).is_none() {
        state.wait_local_startup().await;
    }
    // Nothing is loaded before the client is admitted.
    let target = match state.scenes.get(&key.room_key()) {
        Some(scene) => Target::Hosted(scene),
        None if state.settings.autoload && key != SceneKey::Local => {
            if state.scenes.len() >= state.settings.max_scenes {
                dcl_metrics::ws::rejected("scene_state", "capacity");
                return (
                    StatusCode::SERVICE_UNAVAILABLE,
                    format!(
                        "{scene_name} is not currently loaded in the server: scene host is full"
                    ),
                )
                    .into_response();
            }
            match loader::resolve(&state, &key).await {
                Ok(Some(resolved)) if resolved.authoritative => Target::Autoload(SceneIdentity {
                    key: key.clone(),
                    deployment: Some(resolved.deployment),
                }),
                Ok(Some(_)) => {
                    return not_loaded(
                        &scene_name,
                        Some("the scene does not enable authoritativeMultiplayer"),
                    );
                }
                Ok(None) => return not_loaded(&scene_name, Some("no local active deployment")),
                Err(e) => {
                    tracing::info!(scene = %key, error = %e, "autoload refused");
                    return not_loaded(&scene_name, Some(&e.to_string()));
                }
            }
        }
        None => return not_loaded(&scene_name, None),
    };

    let route = format!("/ws/{scene_name}");
    let paths = candidate_paths(&headers, uri.path(), &route);
    let ws = ws
        .read_buffer_size(crate::shared::rpc::ws::READ_BUFFER_BYTES)
        .max_frame_size(state.settings.ws_max_frame_bytes)
        .max_message_size(state.settings.ws_max_frame_bytes);
    let caller_ip = crate::shared::client_ip::client_ip(&headers);
    let mgr = Arc::clone(&state);
    // The socket verifies its auth frame after the upgrade, in the task it
    // spawns: it keeps the request's client source for the EIP-1654 budget.
    crate::shared::eip1654_budget::on_upgrade(ws, move |socket| async move {
        mgr.scenes.on_ws_connected();
        handle_socket(&mgr, socket, target, paths, caller_ip).await;
        mgr.scenes.on_ws_closed();
    })
}

fn not_loaded(scene_name: &str, why: Option<&str>) -> axum::response::Response {
    dcl_metrics::ws::rejected("scene_state", "unavailable");
    let body = match why {
        Some(why) => format!("{scene_name} is not currently loaded in the server: {why}"),
        None => format!("{scene_name} is not currently loaded in the server"),
    };
    (StatusCode::NOT_FOUND, body).into_response()
}

async fn handle_socket(
    state: &SceneHostState,
    socket: WebSocket,
    target: Target,
    paths: Vec<String>,
    caller_ip: String,
) {
    let (mut sink, mut stream) = dcl_metrics::ws::Socket::new(socket, "scene_state").split();
    let identity = target.identity().clone();
    drop(target);
    let name = identity.key.room_key();

    let auth = tokio::time::timeout(state.settings.auth_timeout, async {
        while let Some(Ok(msg)) = stream.next().await {
            if let Message::Binary(bytes) = msg
                && let Some((MessageType::Auth, body)) = decode_message(&bytes)
            {
                let now = chrono::Utc::now().timestamp();
                crate::shared::eip1654_budget::debug_assert_scoped("the scene-state socket");
                return Some(verify_auth_frame(body, "GET", &paths, now, state.eip1654()).await);
            }
        }
        None
    })
    .await;

    let authed = match auth {
        Ok(Some(Ok(a))) => a,
        Ok(Some(Err(e))) => {
            tracing::debug!(scene = %name, error = %e, "ws auth failed");
            let _ = sink.close().await;
            return;
        }
        _ => {
            tracing::debug!(scene = %name, "ws auth missing or timed out");
            let _ = sink.close().await;
            return;
        }
    };

    let caller = if caller_ip.is_empty() {
        authed.signer.as_str()
    } else {
        &caller_ip
    };
    let now = chrono::Utc::now().naive_utc();
    // Resolve authority without a secret first. Store failures close below, and a
    // world that changes to shared-secret access cannot skip its attempt budget.
    let mut admission = admit_current(state, &identity, &authed.signer, None, None, now).await;
    if matches!(admission, Err(AdmissionRefused::InvalidSecret))
        || (matches!(admission, Err(AdmissionRefused::Undetermined(_)))
            && authed.presented_secret().is_some())
    {
        let SceneKey::World(world) = &identity.key else {
            let _ = sink.close().await;
            return;
        };
        let throttle = crate::comms::gatekeeper::admission::world_mint::SecretThrottle {
            pool: &state.pool,
            max_attempts: state.secret_max_attempts,
            world: world.key(),
            subject: caller,
        };
        let reservation = match throttle.reserve(now).await {
            Ok(Some(reservation)) => reservation,
            _ => {
                let _ = sink.close().await;
                return;
            }
        };
        admission = admit_current(
            state,
            &identity,
            &authed.signer,
            authed.presented_secret(),
            None,
            now,
        )
        .await;
        throttle
            .settle(
                matches!(admission, Err(AdmissionRefused::InvalidSecret)),
                reservation,
            )
            .await;
    }
    let admission = match admission {
        Ok(admission) => admission,
        Err(reason) => {
            tracing::info!(scene = %name, address = %authed.signer, %reason, "ws admission refused");
            let _ = sink.close().await;
            return;
        }
    };

    let (tx, mut rx) = mpsc::channel::<Vec<u8>>(state.settings.limits.client_outbound_max.max(1));
    let address = authed.signer.as_str().to_string();
    let joined = state
        .join(&identity, |scene| {
            // The local scene is a developer's own preview windows.
            if scene.identity.key == SceneKey::Local {
                scene.add_client_admitted(address, tx, admission.grant, admission.revision)
            } else {
                scene.add_connection(address, tx, admission.grant, admission.revision)
            }
        })
        .await;
    let (scene, (client, init)) = match joined {
        Ok(joined) => joined,
        Err(e) => {
            tracing::info!(scene = %name, error = %e, "join refused");
            let _ = sink.close().await;
            return;
        }
    };
    let joined = Joined { scene, client };
    let (scene, client) = (&joined.scene, &joined.client);
    let index = client.index;
    let meter = init.outbound_meter.clone();

    if init.size == 0 {
        tracing::error!(scene = %scene.name, index, address = %authed.signer, "no entity range available; refusing the connection");
        scene.remove_connection(index, client.id);
        let _ = sink.close().await;
        return;
    }

    let init_frame = encode_init_message(
        &init.crdt_state,
        init.start,
        init.size,
        init.reserved_local_entities,
    );
    // `None` (closed by the host before its first frame) goes on to the loop,
    // which closes it.
    if let Some(Err(_)) =
        send_unless_closed(&mut sink, client, Message::Binary(init_frame.into())).await
    {
        return;
    }
    tracing::info!(scene = %scene.name, index, address = %authed.signer, grant = ?admission.grant, "ws authenticated");

    // A host close is seen before anything else, and no write outlives it:
    // once the token fires this task handles no further frame.
    let host_closed = loop {
        let event = tokio::select! {
            biased;
            _ = client.cancel.cancelled() => break true,
            event = async {
                tokio::select! {
                    queued = rx.recv() => Event::Queued(queued),
                    incoming = stream.next() => Event::Incoming(incoming),
                }
            } => event,
        };
        let reply = match event {
            Event::Queued(None) => break false,
            Event::Queued(Some(frame)) => {
                let len = frame.len();
                let sent =
                    send_unless_closed(&mut sink, client, Message::Binary(frame.into())).await;
                if let Some(meter) = &meter {
                    let _ = meter.try_update(Ordering::SeqCst, Ordering::SeqCst, |n| {
                        Some(n.saturating_sub(len))
                    });
                }
                sent
            }
            Event::Incoming(Some(Ok(Message::Binary(bytes)))) => {
                if let Some((MessageType::Crdt, body)) = decode_message(&bytes) {
                    if body.is_empty() {
                        continue;
                    }
                    let Ok(outbound) = scene.runtime.on_client_crdt(index, body) else {
                        tracing::info!(scene = %scene.name, index, "client over its inbound byte budget; closing");
                        break false;
                    };
                    for out in outbound {
                        let frame = encode_message(MessageType::Crdt, &out);
                        scene.broadcast(&frame, index);
                    }
                }
                continue;
            }
            Event::Incoming(Some(Ok(Message::Ping(p)))) => {
                // A failed pong is left to the next read or write.
                send_unless_closed(&mut sink, client, Message::Pong(p))
                    .await
                    .map(|_| Ok(()))
            }
            Event::Incoming(Some(Ok(Message::Close(_))) | Some(Err(_)) | None) => break false,
            Event::Incoming(Some(Ok(_))) => continue,
        };
        match reply {
            None => break true,
            Some(Err(_)) => break false,
            Some(Ok(())) => {}
        }
    };

    let replaced = client.replaced.load(Ordering::SeqCst);
    tracing::debug!(scene = %scene.name, index, host_closed, replaced, "ws closed");
    // The socket is read no more: only now may its index go to someone else.
    drop(joined);
    if host_closed {
        let close = async {
            if replaced {
                let (code, reason) = REPLACED;
                let frame = CloseFrame {
                    code,
                    reason: reason.into(),
                };
                sink.send(Message::Close(Some(frame))).await
            } else {
                sink.close().await
            }
        };
        let _ = tokio::time::timeout(CLOSE_TIMEOUT, close).await;
    }
}
