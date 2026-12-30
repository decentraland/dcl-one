//! One hosted scene: its runtime, its connected clients and the entity
//! range each was given. Closing a client closes its socket (the
//! `CancellationToken` the socket loop watches), so a kick, a revocation and
//! an admin reset all end the connection rather than muting it. The client's
//! index and entity range are released by its socket's own removal, once the
//! socket is read no more: no frame is ever handled under an index that has
//! since gone to another connection.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};

use dashmap::DashMap;
use parking_lot::Mutex;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::comms::world_identity::{SceneId, SceneNamespace};
use crate::policy::AccessGrant;
use crate::rooms::ActiveDeployment;
use crate::scene_state::SceneKey;
use crate::scene_state::runtime::SceneRuntime;

/// Connection ids are never reused, unlike entity-range indices.
static NEXT_CLIENT_ID: AtomicU64 = AtomicU64::new(1);

/// Sockets one address keeps on a scene: a second device, or a reconnect
/// whose earlier socket has not closed yet.
pub const MAX_CONNECTIONS_PER_ADDRESS: usize = 2;

pub struct Client {
    pub index: u32,
    /// This connection, as opposed to whichever holds `index` later.
    pub id: u64,
    /// Lowercase wallet address (the verified SIGNER).
    pub address: String,

    pub tx: mpsc::Sender<Vec<u8>>,

    /// The entity range this client was **actually given** at open time.
    ///
    /// Persisted rather than recomputed, because the scene can rewrite the
    /// transport config from `onUpdate` (`registerScene`). Recomputing at close
    /// time made a departing client's reclaim either leak its entities or wipe
    /// a live neighbour's; recomputing at message time made two live clients
    /// answer to the same window.
    pub start: u32,
    pub size: u32,

    /// Cancelled when the client is closed or removed: the socket loop ends
    /// and closes. The runtime holds it too and cancels it when it stops. The
    /// socket loop then removes the client, so its index is freed only after
    /// the socket stopped reading.
    pub cancel: CancellationToken,

    /// Set when a newer socket of its address took its place
    /// ([`MAX_CONNECTIONS_PER_ADDRESS`]): the socket closes with
    /// [`REPLACED`](crate::scene_state::ws::REPLACED).
    pub replaced: AtomicBool,

    /// How the permission core admitted this client (`None` for the local
    /// scene and Genesis scenes, which admit anyone not banned).
    pub grant: Option<AccessGrant>,
    /// The access revision checked before this exact connection was admitted.
    pub access_revision: Option<uuid::Uuid>,
}

/// A connected client as the sweep sees it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientInfo {
    pub index: u32,
    pub id: u64,
    pub address: String,
    pub grant: Option<AccessGrant>,
    /// The access revision checked before this exact connection was admitted.
    pub access_revision: Option<uuid::Uuid>,
}

/// What a hosted scene is, for admission and the redeploy sweep.
#[derive(Debug, Clone)]
pub struct SceneIdentity {
    pub key: SceneKey,
    /// The active deployment the scene was loaded from; `None` for the local
    /// development scene.
    pub deployment: Option<ActiveDeployment>,
}

impl SceneIdentity {
    pub fn local() -> Self {
        Self {
            key: SceneKey::Local,
            deployment: None,
        }
    }

    pub fn scene_id(&self) -> Option<&SceneId> {
        self.deployment.as_ref().map(|d| &d.scene_id)
    }

    pub fn namespace(&self) -> Option<&SceneNamespace> {
        self.deployment.as_ref().and_then(|d| d.namespace.as_ref())
    }
}

pub struct Scene {
    pub name: String,
    pub identity: SceneIdentity,
    pub runtime: Arc<dyn SceneRuntime>,
    clients: DashMap<u32, Arc<Client>>,
    /// Connections the host closed whose socket has not stopped yet, by
    /// connection id. Each still holds its index and its entity range.
    closing: DashMap<u64, Arc<Client>>,

    /// When the last client left (or the scene loaded with none). Held while
    /// `clients` changes, so the two never disagree.
    empty_since: Mutex<Option<std::time::Instant>>,

    renewal: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl Scene {
    pub fn new(name: impl Into<String>, runtime: Arc<dyn SceneRuntime>) -> Self {
        Self::new_with_renewal(name, runtime, None, SceneIdentity::local())
    }

    pub fn new_with_renewal(
        name: impl Into<String>,
        runtime: Arc<dyn SceneRuntime>,
        renewal: Option<tokio::task::JoinHandle<()>>,
        identity: SceneIdentity,
    ) -> Self {
        Self {
            name: name.into(),
            identity,
            runtime,
            clients: DashMap::new(),
            closing: DashMap::new(),
            empty_since: Mutex::new(Some(std::time::Instant::now())),
            renewal: Mutex::new(renewal),
        }
    }

    pub fn scene_hash(&self) -> String {
        self.runtime.scene_hash().to_string()
    }

    pub fn client_count(&self) -> usize {
        self.clients.len()
    }

    /// How long the scene has had no clients, `None` while any is connected.
    pub fn idle_for(&self) -> Option<std::time::Duration> {
        let since = self.empty_since.lock();
        if !self.clients.is_empty() {
            return None;
        }
        since.map(|since| since.elapsed())
    }

    /// Every connected client, in index order.
    pub fn clients(&self) -> Vec<ClientInfo> {
        let mut out: Vec<ClientInfo> = self
            .clients
            .iter()
            .map(|e| ClientInfo {
                index: *e.key(),
                id: e.value().id,
                address: e.value().address.clone(),
                grant: e.value().grant,
                access_revision: e.value().access_revision,
            })
            .collect();
        out.sort_by_key(|c| c.index);
        out
    }

    pub fn add_client(
        &self,
        address: String,
        tx: mpsc::Sender<Vec<u8>>,
    ) -> (Arc<Client>, crate::scene_state::runtime::InitState) {
        self.add_client_admitted(address, tx, None, None)
    }

    /// `grant` is what [`crate::scene_state::ws::admit`] answered.
    pub fn add_client_admitted(
        &self,
        address: String,
        tx: mpsc::Sender<Vec<u8>>,
        grant: Option<AccessGrant>,
        access_revision: Option<uuid::Uuid>,
    ) -> (Arc<Client>, crate::scene_state::runtime::InitState) {
        let index = self.runtime.allocate_client_index();
        let cancel = CancellationToken::new();
        let init = self
            .runtime
            .on_client_open(index, tx.clone(), cancel.clone());
        let client = Arc::new(Client {
            index,
            id: NEXT_CLIENT_ID.fetch_add(1, Ordering::Relaxed),
            address,
            tx,
            start: init.start,
            size: init.size,
            cancel,
            replaced: AtomicBool::new(false),
            grant,
            access_revision,
        });
        let mut since = self.empty_since.lock();
        self.clients.insert(index, Arc::clone(&client));
        *since = None;
        drop(since);
        (client, init)
    }

    /// Adds a socket's client. When that leaves `address` with more than
    /// [`MAX_CONNECTIONS_PER_ADDRESS`] connections here, its oldest ones are
    /// closed. Each keeps its entity range until its socket has stopped
    /// ([`Self::close_connection`]), so for that moment the address holds more
    /// ranges than connections. A newcomer that was given no range closes
    /// nobody: the socket refuses it and the address keeps the sockets it has.
    ///
    /// Callers hold the membership lock
    /// ([`SceneHostState::join`](crate::scene_state::SceneHostState::join)),
    /// so the joins of one address never interleave here.
    pub fn add_connection(
        &self,
        address: String,
        tx: mpsc::Sender<Vec<u8>>,
        grant: Option<AccessGrant>,
        access_revision: Option<uuid::Uuid>,
    ) -> (Arc<Client>, crate::scene_state::runtime::InitState) {
        let added = self.add_client_admitted(address, tx, grant, access_revision);
        if added.1.size > 0 {
            self.keep_newest(&added.0.address, MAX_CONNECTIONS_PER_ADDRESS);
        }
        added
    }

    /// Closes all but the `keep` newest connections `address` holds here.
    fn keep_newest(&self, address: &str, keep: usize) {
        let mut held: Vec<(u64, u32)> = self
            .clients
            .iter()
            .filter(|e| e.value().address.eq_ignore_ascii_case(address))
            .map(|e| (e.value().id, *e.key()))
            .collect();
        held.sort_unstable();
        let excess = held.len().saturating_sub(keep);
        for (id, index) in held.into_iter().take(excess) {
            self.close_matching(index, id, true);
        }
    }

    /// The connected client at `index`.
    #[cfg(test)]
    pub(crate) fn client(&self, index: u32) -> Option<Arc<Client>> {
        self.clients.get(&index).map(|c| Arc::clone(c.value()))
    }

    /// The range `index` was assigned at open time, if it is still connected.
    pub fn client_range(&self, index: u32) -> Option<(u32, u32)> {
        self.clients.get(&index).map(|c| (c.start, c.size))
    }

    pub fn broadcast(&self, frame: &[u8], except: u32) {
        for entry in self.clients.iter() {
            if *entry.key() == except {
                continue;
            }

            let _ = entry.value().tx.try_send(frame.to_vec());
        }
    }

    /// Removes whoever holds `index`, as that client's socket would.
    #[cfg(test)]
    pub fn remove_client(&self, index: u32) {
        self.remove_matching(index, None);
    }

    /// Asks connection `id` to close, if it still holds `index`: its token
    /// fires, it stops counting as a client and is sent nothing more. Its
    /// index and entity range stay taken until its socket has stopped and
    /// called [`Self::remove_connection`], so a frame that socket still
    /// delivers is never handled under an index given to another connection.
    /// A decision made across an await never closes a newer connection given
    /// the same index.
    pub fn close_connection(&self, index: u32, id: u64) -> bool {
        self.close_matching(index, id, false)
    }

    fn close_matching(&self, index: u32, id: u64, replaced: bool) -> bool {
        let mut since = self.empty_since.lock();
        let Some((_, client)) = self.clients.remove_if(&index, |_, c| c.id == id) else {
            return false;
        };
        self.closing.insert(id, Arc::clone(&client));
        if replaced {
            client.replaced.store(true, Ordering::SeqCst);
        }
        client.cancel.cancel();
        if self.clients.is_empty() {
            since.get_or_insert_with(std::time::Instant::now);
        }
        true
    }

    /// Removes connection `id`, connected or closing, and frees its index:
    /// what a socket's task calls once it reads the socket no more. A stale
    /// call never removes a newer connection given the same index.
    pub fn remove_connection(&self, index: u32, id: u64) -> bool {
        self.remove_matching(index, Some(id))
    }

    fn remove_matching(&self, index: u32, id: Option<u64>) -> bool {
        let mut since = self.empty_since.lock();
        let connected = self
            .clients
            .remove_if(&index, |_, c| id.is_none_or(|id| c.id == id))
            .map(|(_, client)| client);
        let closing = || Some(self.closing.remove(&id?)?.1);
        let Some(client) = connected.or_else(closing) else {
            return false;
        };
        client.cancel.cancel();
        if self.clients.is_empty() {
            since.get_or_insert_with(std::time::Instant::now);
        }
        drop(since);

        // Only the removal that took the client tells the runtime.
        for body in self.runtime.on_client_close(client.index) {
            let frame = crate::scene_state::runtime::frame_crdt(&body);
            self.broadcast(&frame, client.index);
        }
        true
    }

    /// Closes every connection; each is counted once.
    pub fn kick_all(&self) -> usize {
        let held: Vec<(u32, u64)> = self
            .clients
            .iter()
            .map(|e| (*e.key(), e.value().id))
            .collect();
        held.into_iter()
            .filter(|(index, id)| self.close_connection(*index, *id))
            .count()
    }

    /// Closes every connection `address` holds on this scene.
    pub fn kick_address(&self, address: &str) -> usize {
        let held: Vec<(u32, u64)> = self
            .clients
            .iter()
            .filter(|e| e.value().address.eq_ignore_ascii_case(address))
            .map(|e| (*e.key(), e.value().id))
            .collect();
        held.into_iter()
            .filter(|(index, id)| self.close_connection(*index, *id))
            .count()
    }

    pub fn snapshot(&self) -> Vec<u8> {
        self.runtime.snapshot()
    }
}

impl Drop for Scene {
    fn drop(&mut self) {
        if let Some(task) = self.renewal.lock().take() {
            task.abort();
        }
    }
}

pub struct SceneManager {
    scenes: Mutex<std::collections::HashMap<String, Arc<Scene>>>,
    connection_count: AtomicU32,
}

impl Default for SceneManager {
    fn default() -> Self {
        Self::new()
    }
}

impl SceneManager {
    pub fn new() -> Self {
        Self {
            scenes: Mutex::new(std::collections::HashMap::new()),
            connection_count: AtomicU32::new(0),
        }
    }

    pub fn get(&self, name: &str) -> Option<Arc<Scene>> {
        self.scenes.lock().get(name).cloned()
    }

    pub fn insert(&self, name: impl Into<String>, scene: Arc<Scene>) -> Option<Arc<Scene>> {
        self.scenes.lock().insert(name.into(), scene)
    }

    pub fn remove(&self, name: &str) -> Option<Arc<Scene>> {
        self.scenes.lock().remove(name)
    }

    pub fn len(&self) -> usize {
        self.scenes.lock().len()
    }

    pub fn is_empty(&self) -> bool {
        self.scenes.lock().is_empty()
    }

    /// Admitted clients only. An open socket may still be authenticating.
    pub(super) fn has_clients(&self) -> bool {
        self.scenes
            .lock()
            .values()
            .any(|scene| scene.empty_since.lock().is_none())
    }

    pub fn all(&self) -> Vec<Arc<Scene>> {
        self.scenes.lock().values().cloned().collect()
    }

    /// `<name>:<hash>` per hosted scene, in name order (the `/status` shape).
    pub fn loaded(&self) -> Vec<String> {
        let mut out: Vec<String> = self
            .scenes
            .lock()
            .iter()
            .map(|(name, scene)| format!("{name}:{}", scene.scene_hash()))
            .collect();
        out.sort();
        out
    }

    pub fn connections(&self) -> u32 {
        self.connection_count.load(Ordering::Relaxed)
    }

    pub fn on_ws_connected(&self) {
        self.connection_count.fetch_add(1, Ordering::Relaxed);
    }

    pub fn on_ws_closed(&self) {
        self.connection_count.fetch_sub(1, Ordering::Relaxed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scene_state::runtime::{RelayRuntime, ServerTransportConfig};

    #[test]
    fn add_client_assigns_increasing_indices() {
        let scene = Scene::new(
            "localScene",
            Arc::new(RelayRuntime::new("h", ServerTransportConfig::default())),
        );
        let (tx, _rx) = mpsc::channel(16);
        let (a, _ia) = scene.add_client("0x1".into(), tx.clone());
        let (b, _ib) = scene.add_client("0x2".into(), tx);
        assert_eq!(a.index, 0);
        assert_eq!(b.index, 1);
        assert_eq!(scene.client_count(), 2);
    }

    /// D3. The assigned range travels with the client, so nothing downstream
    /// has to re-derive it from a config the scene can move.
    #[test]
    fn client_carries_the_range_it_was_given() {
        let scene = Scene::new(
            "localScene",
            Arc::new(RelayRuntime::new("h", ServerTransportConfig::default())),
        );
        let (tx, _rx) = mpsc::channel(16);
        let (a, ia) = scene.add_client("0x1".into(), tx.clone());
        let (b, ib) = scene.add_client("0x2".into(), tx);

        assert_eq!((a.start, a.size), (ia.start, ia.size));
        assert_eq!((b.start, b.size), (ib.start, ib.size));
        assert_eq!(scene.client_range(a.index), Some((1024, 512)));
        assert_eq!(scene.client_range(b.index), Some((1536, 512)));
        assert_ne!((a.start, a.size), (b.start, b.size));
    }

    /// The refusal condition `ws::handle_socket` checks: a client for which no
    /// representable range is left is handed `EMPTY_RANGE`, whose `size` is 0. It
    /// can author nothing (`decode_client_batch` admits nothing,
    /// `Authority::Client` rejects everything), so the socket layer now closes
    /// rather than serving a connected-but-mute client -- and the slot must come
    /// straight back, or one refusal would burn it forever.
    #[test]
    fn a_client_with_no_representable_range_gets_an_empty_one_and_frees_its_slot() {
        use crate::scene_state::runtime::EMPTY_RANGE;

        let cfg = ServerTransportConfig {
            reserved_local_entities: 512,
            server_network_entities_limit: u32::MAX - 512,
            client_network_entities_limit: 512,
        };
        assert_eq!(cfg.max_client_slots(), 0);

        let scene = Scene::new("localScene", Arc::new(RelayRuntime::new("h", cfg)));
        let (tx, _rx) = mpsc::channel(16);
        let (client, init) = scene.add_client("0x1".into(), tx.clone());
        assert_eq!((init.start, init.size), EMPTY_RANGE);
        assert_eq!(init.size, 0, "this is what ws.rs refuses on");

        scene.remove_client(client.index);
        assert_eq!(scene.client_count(), 0);
        let (again, _) = scene.add_client("0x2".into(), tx);
        assert_eq!(again.index, client.index);
    }

    /// D4. `remove_client` must push the reclaim out to everyone still here.
    #[test]
    fn removing_a_client_broadcasts_the_reclaim() {
        use crate::scene_state::crdt::{CrdtMessage, decode_batch, encode_batch};

        let scene = Scene::new(
            "localScene",
            Arc::new(RelayRuntime::new("h", ServerTransportConfig::default())),
        );
        let (tx_a, _rx_a) = mpsc::channel(16);
        let (tx_b, mut rx_b) = mpsc::channel(16);
        let (a, _) = scene.add_client("0x1".into(), tx_a);
        let (_b, _) = scene.add_client("0x2".into(), tx_b);

        let body = encode_batch(&[CrdtMessage::Put {
            entity: 1100,
            component_id: 7,
            timestamp: 1,
            data: vec![1],
        }]);
        assert_eq!(
            scene.runtime.on_client_crdt(a.index, &body).unwrap().len(),
            1
        );

        scene.remove_client(a.index);

        let frame = rx_b
            .try_recv()
            .expect("the remaining client must be told the departed range is gone");
        assert_eq!(
            frame[0],
            crate::scene_state::protocol::MessageType::Crdt as u8
        );
        assert_eq!(
            decode_batch(&frame[1..]),
            vec![CrdtMessage::DeleteEntity { entity: 1100 }]
        );
    }

    /// A kick ends the connection: the client's token fires, and only the
    /// kicked address's sockets go.
    #[test]
    fn kicking_an_address_cancels_exactly_its_sockets() {
        let scene = Scene::new(
            "localScene",
            Arc::new(RelayRuntime::new("h", ServerTransportConfig::default())),
        );
        let (tx, _rx) = mpsc::channel(16);
        let (a, _) = scene.add_client(
            "0xAAAAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".into(),
            tx.clone(),
        );
        let (a2, _) = scene.add_client(
            "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".into(),
            tx.clone(),
        );
        let (b, _) = scene.add_client("0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".into(), tx);
        assert_eq!(
            scene.kick_address("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
            2
        );
        assert!(a.cancel.is_cancelled() && a2.cancel.is_cancelled());
        assert!(!b.cancel.is_cancelled());
        assert_eq!(
            scene.clients(),
            vec![ClientInfo {
                index: b.index,
                id: b.id,
                address: b.address.clone(),
                grant: None,
                access_revision: None,
            }]
        );
        assert_eq!(scene.kick_all(), 1);
        assert!(b.cancel.is_cancelled());
    }

    const A: &str = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const B: &str = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    fn relay_scene(config: ServerTransportConfig) -> Scene {
        Scene::new("localScene", Arc::new(RelayRuntime::new("h", config)))
    }

    /// What a socket's task does once its token fired.
    fn stop_socket(scene: &Scene, client: &Client) {
        assert!(client.cancel.is_cancelled());
        assert!(scene.remove_connection(client.index, client.id));
    }

    #[test]
    fn an_address_keeps_its_newest_connections_only() {
        let scene = relay_scene(ServerTransportConfig::default());
        let (tx, _rx) = mpsc::channel(16);
        let (other, _) = scene.add_connection(B.into(), tx.clone(), None, None);
        let (first, _) = scene.add_connection(A.into(), tx.clone(), None, None);
        let (second, _) =
            scene.add_connection(A.to_uppercase().replace('X', "x"), tx.clone(), None, None);
        assert!(!first.cancel.is_cancelled() && !second.cancel.is_cancelled());
        let (third, init) = scene.add_connection(A.into(), tx.clone(), None, None);
        assert!(first.cancel.is_cancelled(), "the oldest one is closed");
        assert!(first.replaced.load(Ordering::SeqCst));
        assert!(!second.cancel.is_cancelled() && !third.cancel.is_cancelled());
        assert!(!other.cancel.is_cancelled() && !third.replaced.load(Ordering::SeqCst));
        assert!(init.size > 0);
        assert_eq!(scene.client_count(), 1 + MAX_CONNECTIONS_PER_ADDRESS);
        stop_socket(&scene, &first);
        // However many sockets the address opens, it keeps the newest ones.
        let mut newest = vec![second, third];
        for _ in 0..ServerTransportConfig::default().max_client_slots() {
            let (client, init) = scene.add_connection(A.into(), tx.clone(), None, None);
            assert!(init.size > 0);
            stop_socket(&scene, &newest.remove(0));
            newest.push(client);
            assert_eq!(scene.client_count(), 1 + MAX_CONNECTIONS_PER_ADDRESS);
        }
        assert!(newest.iter().all(|c| !c.cancel.is_cancelled()));
        let (late, init) = scene.add_connection(
            "0xcccccccccccccccccccccccccccccccccccccccc".into(),
            tx,
            None,
            None,
        );
        assert!(init.size > 0 && !late.cancel.is_cancelled());
    }

    /// A closed connection's socket may still deliver a frame. Its index is
    /// not given out again before that socket has stopped, so the frame never
    /// lands in a range that is someone else's by then.
    #[test]
    fn a_closed_connection_keeps_its_index_until_its_socket_stops() {
        use crate::scene_state::crdt::{CrdtMessage, decode_batch, encode_batch};

        let scene = relay_scene(ServerTransportConfig::default());
        let (tx, _rx) = mpsc::channel(16);
        let (first, _) = scene.add_connection(A.into(), tx.clone(), None, None);
        scene.add_connection(A.into(), tx.clone(), None, None);
        scene.add_connection(A.into(), tx.clone(), None, None);
        assert!(first.cancel.is_cancelled(), "replaced by the third");
        assert_eq!(scene.client_range(first.index), None);

        let (newcomer, _) = scene.add_connection(B.into(), tx.clone(), None, None);
        assert_ne!(newcomer.index, first.index, "the index is still held");
        assert_ne!(newcomer.start, first.start);

        // The frame the closed socket had pending when its token fired.
        let pending = encode_batch(&[CrdtMessage::Put {
            entity: first.start + 1,
            component_id: 7,
            timestamp: 1,
            data: vec![1],
        }]);
        let _ = scene.runtime.on_client_crdt(first.index, &pending).unwrap();
        stop_socket(&scene, &first);
        assert!(
            decode_batch(&scene.snapshot())
                .iter()
                .all(|m| !matches!(m, CrdtMessage::Put { .. })),
            "what it wrote went with its range"
        );

        let (next, _) = scene.add_connection(B.into(), tx, None, None);
        assert_eq!(next.index, first.index, "free once the socket stopped");
        assert!(!scene.remove_connection(first.index, first.id));
        assert!(!next.cancel.is_cancelled());
    }

    /// A kick, like a replaced socket, leaves the index to the socket's own
    /// removal.
    #[test]
    fn a_kicked_connection_keeps_its_index_until_its_socket_stops() {
        let scene = relay_scene(ServerTransportConfig::default());
        let (tx, _rx) = mpsc::channel(16);
        let (kicked, _) = scene.add_client(A.into(), tx.clone());
        assert_eq!(scene.kick_address(A), 1);
        assert_eq!(scene.kick_address(A), 0, "counted once");
        assert_eq!(scene.client_count(), 0);
        assert!(scene.idle_for().is_some());
        let (newcomer, _) = scene.add_client(B.into(), tx.clone());
        assert_ne!(newcomer.index, kicked.index);
        stop_socket(&scene, &kicked);
        let (next, _) = scene.add_client(B.into(), tx);
        assert_eq!(next.index, kicked.index);
        assert_eq!(scene.client_count(), 2);
    }

    /// On a full scene a newcomer gets no range and the socket refuses it:
    /// the address keeps the connections it has.
    #[test]
    fn a_newcomer_without_a_range_closes_nobody() {
        let config = ServerTransportConfig {
            client_network_entities_limit: 21_504,
            ..ServerTransportConfig::default()
        };
        assert_eq!(config.max_client_slots(), 3);
        let scene = relay_scene(config);
        let (tx, _rx) = mpsc::channel(16);
        let (first, _) = scene.add_connection(A.into(), tx.clone(), None, None);
        let (second, _) = scene.add_connection(A.into(), tx.clone(), None, None);
        let (other, _) = scene.add_connection(B.into(), tx.clone(), None, None);

        let (refused, init) = scene.add_connection(A.into(), tx.clone(), None, None);
        assert_eq!(init.size, 0);
        assert!(!first.cancel.is_cancelled() && !second.cancel.is_cancelled());
        // What the socket does with a connection that has no range.
        assert!(scene.remove_connection(refused.index, refused.id));

        // Room made by someone leaving goes to the newcomer as usual.
        assert!(scene.remove_connection(other.index, other.id));
        let (third, init) = scene.add_connection(A.into(), tx, None, None);
        assert!(init.size > 0 && !third.cancel.is_cancelled());
        assert!(first.cancel.is_cancelled() && !second.cancel.is_cancelled());
    }

    #[test]
    fn a_stale_removal_never_kicks_the_client_now_at_that_index() {
        let scene = Scene::new(
            "localScene",
            Arc::new(RelayRuntime::new("h", ServerTransportConfig::default())),
        );
        let (tx, _rx) = mpsc::channel(16);
        let (old, _) = scene.add_client(
            "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".into(),
            tx.clone(),
        );
        scene.remove_client(old.index);
        // The same wallet reconnecting: only the connection id tells them apart.
        let (new, _) = scene.add_client("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".into(), tx);
        assert_eq!(new.index, old.index, "the index is reused");
        assert!(!scene.remove_connection(old.index, old.id));
        assert!(!new.cancel.is_cancelled());
        assert!(scene.remove_connection(new.index, new.id));
        assert!(new.cancel.is_cancelled());
    }
}
