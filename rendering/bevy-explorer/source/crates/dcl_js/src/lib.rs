#![forbid(unsafe_code)]

use std::{cell::RefCell, rc::Rc, sync::Arc};

use anyhow::anyhow;
use bevy::log::debug;
use common::structs::SceneJsFile;
use common::structs::{CameraFov, GlobalCrdtStateUpdate, TimeOfDay, SYSTEM_SCENE_STORAGE_PREFIX};
use common::util::AsH160;
use dcl_component::{
    proto_components::sdk::components::PbPlayerIdentityData, DclReader, FromDclReader,
    SceneComponentId, SceneEntityId,
};
use system_bridge::SystemApi;
use tokio::sync::{mpsc::UnboundedReceiver, Mutex};

use dcl_types::{
    interface::{crdt_context::CrdtContext, CrdtComponentInterfaces, CrdtStore, CrdtType},
    RendererResponse, RpcCalls, SceneElapsedTime, SceneLogLevel, SceneLogMessage,
    SceneResourceCounters, SceneResponseSender,
};

pub mod engine;
pub mod portables;
pub mod restricted_actions;
pub mod runtime;
pub mod user_identity;

pub mod adaption_layer_helper;
pub mod comms;
pub mod comms_api;
pub mod ethereum_controller;
pub mod events;
pub mod fetch;
#[cfg(not(target_arch = "wasm32"))]
pub mod fetch_transport;
pub mod guest_api;
/// The messages of the scene host's own services (`proto/`), which a guest's runtime calls and
/// a scene does not.
pub mod host_proto {
    include!(concat!(env!("OUT_DIR"), "/explorer.scene_host.rs"));
}
pub mod http;
pub mod intl;
pub mod local_storage;
pub mod player;
pub mod profile;
pub mod request_policy;
pub mod scene_credits;
pub mod scene_storage;
pub mod socket_policy;
#[cfg(not(target_arch = "wasm32"))]
pub mod socket_transport;
mod source_places;
pub use source_places::without_inline_source_map;
pub mod system_api;
pub mod testing;
pub mod web_socket;

// signal that the scene should exit. set cooperatively by the ops (renderer channel
// closed, contract-breach policy kills) or externally by the scene host (watchdog
// kill, heap cap) — external setters pair it with v8 terminate_execution since the
// scene may never run an op again. once set, the crdt ops go inert and the scene
// loop tears the runtime down.
#[derive(Clone, Default)]
pub struct KillFlag(pub std::sync::Arc<std::sync::atomic::AtomicBool>);

impl KillFlag {
    pub fn kill(&self) {
        self.0.store(true, std::sync::atomic::Ordering::SeqCst);
    }

    pub fn killed(&self) -> bool {
        self.0.load(std::sync::atomic::Ordering::SeqCst)
    }
}

pub struct RendererStore(pub CrdtStore);

// Sidecar holding only the components the scene→renderer filter drops (unrecognized / custom).
// The inspector snapshot includes these components as raw bytes. This store keeps its grow-only
// entries across scene ticks. The renderer never receives them.
#[derive(Default)]
pub struct FilteredCrdtStore(pub CrdtStore);

// Parallel CrdtContext tracking every scene entity — recognized *and* filtered (custom-only) — so
// the inspector can allocate fresh entity ids via `new_in_range` without colliding with entities
// the main entity_map never sees. Allocation only; its census is discarded.
pub struct AllocatorContext(pub CrdtContext);

pub struct SuperUserScene(pub tokio::sync::mpsc::UnboundedSender<SystemApi>);
impl std::ops::Deref for SuperUserScene {
    type Target = tokio::sync::mpsc::UnboundedSender<SystemApi>;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

// marker to notify that the scene/renderer interface functions were used
pub struct CommunicatedWithRenderer;

// Count of CRDT batches sent this tick, incremented by `crdt_send_to_renderer` and cleared
// at each tick boundary by the scene loop: a scene may send at most MAX_CRDT_SENDS_PER_TICK
// batches per tick (un-awaited send spam could otherwise fill the bounded response channel,
// and a scene that loops renderer comms without surfacing to the top-level loop escapes
// diagnostics and shutdown tracking). Exceeding the cap is a breach that shuts the scene down.
#[derive(Default)]
pub struct CrdtSendsThisTick(pub u32);

// Ingest total (SceneResourceCounters::crdt_bytes) at which the retained store could next
// reach its cap. Retained bytes grow at most 1:1 with ingest, so after a measurement finds
// `retained` bytes the store cannot breach until `cap - retained` more bytes arrive. Storing
// that projected point lets `crdt_send_to_renderer` skip the O(entries) walk in proportion to
// how far below the cap the scene sits.
pub struct CrdtStoreNextCheck(pub u64);

// Engine time covered by the dispatches that answered this tick, summed as the scene receives
// each `RendererResponse::Ok` (a tick may make several renderer round trips). It arrives inside
// `onUpdate`, after that tick's dt was passed, so it becomes the next tick's dt.
pub struct EngineTickDt(pub f64);

// Scenes aren't driven on a fixed timestep, so a slow frame (asset load, GC, a stalled renderer
// round-trip) yields a huge dt. Cap it so dt-scaled scene logic (timers, animations) is never
// handed a multi-second step.
pub const MAX_SCENE_DT: f64 = 1.0;

/// Tick boundary for the scene loop: takes the stashed engine dt (0 when no response arrived
/// last tick, e.g. the first tick), caps it, advances `SceneElapsedTime` by it so the scene's
/// elapsed time is exactly the sum of its dts, resets the per-tick send allowance, and returns
/// the dt to hand to `onUpdate`.
pub fn begin_tick(state: &mut impl State) -> f64 {
    let dt = state
        .try_take::<EngineTickDt>()
        .map_or(0.0, |dt| dt.0.clamp(0.0, MAX_SCENE_DT));
    state.borrow_mut::<SceneElapsedTime>().0 += dt;
    state.try_take::<CrdtSendsThisTick>();
    dt
}

/// Called once `onStart` returns. A runtime that makes renderer round trips in `onStart` (the
/// sdk6 adaption layer makes four) would otherwise hand their engine time to the first
/// `onUpdate`; it is startup handshake, not scene frames, so it is dropped and the first
/// `onUpdate` gets a dt of 0. (sdk7's `onStart` only receives the first dispatch, which is
/// already 0.) Time `onStart` spends after its last receive falls in the next dispatch interval,
/// like any slow frame.
pub fn end_start(state: &mut impl State) {
    state.try_take::<EngineTickDt>();
}

pub trait State {
    fn borrow<T: 'static>(&self) -> &T;
    fn try_borrow<T: 'static>(&self) -> Option<&T>;
    fn borrow_mut<T: 'static>(&mut self) -> &mut T;
    fn try_borrow_mut<T: 'static>(&mut self) -> Option<&mut T>;
    fn has<T: 'static>(&self) -> bool;
    fn put<T: 'static>(&mut self, value: T);
    fn take<T: 'static>(&mut self) -> T;
    fn try_take<T: 'static>(&mut self) -> Option<T>;
}

#[cfg(all(feature = "deno", not(target_arch = "wasm32")))]
use std::ops::{Deref, DerefMut};
#[cfg(all(feature = "deno", not(target_arch = "wasm32")))]
impl State for deno_core::OpState {
    fn borrow<T: 'static>(&self) -> &T {
        self.deref().borrow()
    }

    fn try_borrow<T: 'static>(&self) -> Option<&T> {
        self.deref().try_borrow()
    }

    fn borrow_mut<T: 'static>(&mut self) -> &mut T {
        self.deref_mut().borrow_mut()
    }

    fn try_borrow_mut<T: 'static>(&mut self) -> Option<&mut T> {
        self.deref_mut().try_borrow_mut()
    }

    fn has<T: 'static>(&self) -> bool {
        self.deref().has::<T>()
    }

    fn put<T: 'static>(&mut self, value: T) {
        self.deref_mut().put(value)
    }

    fn take<T: 'static>(&mut self) -> T {
        self.deref_mut().take()
    }

    fn try_take<T: 'static>(&mut self) -> Option<T> {
        self.deref_mut().try_take()
    }
}

pub fn init_state(
    state: &mut impl State,
    initial_crdt_store: CrdtStore,
    scene_context: CrdtContext,
    storage_root: String,
    scene_js: SceneJsFile,
    crdt_component_interfaces: CrdtComponentInterfaces,
    thread_sx: SceneResponseSender,
    thread_rx: UnboundedReceiver<RendererResponse>,
    global_update_receiver: tokio::sync::broadcast::Receiver<GlobalCrdtStateUpdate>,
    super_user: Option<tokio::sync::mpsc::UnboundedSender<SystemApi>>,
    scene_origin: bevy::prelude::Vec3,
    kill_flag: KillFlag,
) {
    // Allocator context: a parallel CrdtContext used solely for entity allocation. It's populated
    // with every entity (recognized + filtered) on the send path, but the scene's authored entities
    // load from main.crdt — the scene receives them as initial state and never re-sends them — so
    // seed those here, otherwise new_in_range would hand back ids that already exist.
    let mut allocator = AllocatorContext(CrdtContext::new(
        scene_context.scene_id,
        scene_context.hash.clone(),
        scene_context.title.clone(),
        scene_context.testing,
        scene_context.preview,
        scene_context.is_server,
    ));
    for lww in initial_crdt_store.lww.values() {
        for entity in lww.last_write.keys() {
            allocator.0.init(*entity);
        }
    }
    for go in initial_crdt_store.go.values() {
        for entity in go.0.keys() {
            allocator.0.init(*entity);
        }
    }
    // flush the seeded entities into the live table so new_in_range avoids them; the census's
    // `born` is exactly the unique set we just seeded.
    let census = allocator.0.take_census();
    debug!(
        "allocator seeded with {} authored entities from main.crdt",
        census.born.len()
    );
    state.put(scene_context);
    state.put(allocator);
    state.put(scene_js);
    state.put(StorageRoot(storage_root));
    state.put(crdt_component_interfaces);
    state.put(thread_sx);
    state.put(Arc::new(Mutex::new(thread_rx)));
    state.put(global_update_receiver);
    state.put(CrdtStore::default());
    state.put(RpcCalls::default());
    state.put(RendererStore(initial_crdt_store));
    state.put(FilteredCrdtStore::default());
    state.put(Vec::<SceneLogMessage>::default());
    state.put(SceneResourceCounters::default());
    state.put(SceneElapsedTime(0.0));
    state.put(TimeOfDay::default());
    state.put(CameraFov::default());
    state.put(dcl_component::SceneOrigin(scene_origin));
    state.put(kill_flag);
    if let Some(super_user) = super_user {
        state.put(SuperUserScene(super_user));
    }
}

pub const DEFAULT_SCENE_LOG_MAX_LINES: usize = 10_000;
pub const DEFAULT_SCENE_LOG_MAX_LINE_BYTES: usize = 8 * 1024;

pub fn resolve_log_budget(env: impl Fn(&str) -> Option<String>) -> (usize, usize) {
    let read = |key: &str, default: usize| {
        env(key)
            .and_then(|v| v.parse().ok())
            .filter(|v| *v > 0)
            .unwrap_or(default)
    };
    (
        read("DCL_SCENE_LOG_MAX_LINES", DEFAULT_SCENE_LOG_MAX_LINES),
        read(
            "DCL_SCENE_LOG_MAX_LINE_BYTES",
            DEFAULT_SCENE_LOG_MAX_LINE_BYTES,
        ),
    )
}

fn scene_log_budget() -> (usize, usize) {
    static BUDGET: std::sync::OnceLock<(usize, usize)> = std::sync::OnceLock::new();
    *BUDGET.get_or_init(|| resolve_log_budget(|k| std::env::var(k).ok()))
}

fn push_scene_log(state: &mut impl State, level: SceneLogLevel, message: String, timestamp: f64) {
    let (max_lines, max_line_bytes) = scene_log_budget();
    push_scene_log_bounded(state, level, message, timestamp, max_lines, max_line_bytes)
}

fn push_scene_log_bounded(
    state: &mut impl State,
    level: SceneLogLevel,
    mut message: String,
    timestamp: f64,
    max_lines: usize,
    max_line_bytes: usize,
) {
    let emitted = message.len() as u64;

    if message.len() > max_line_bytes {
        let mut cut = max_line_bytes;
        while cut > 0 && !message.is_char_boundary(cut) {
            cut -= 1;
        }
        message.truncate(cut);
        message.push_str("…[truncated]");
    }

    let counters = state.borrow_mut::<SceneResourceCounters>();
    counters.log_lines += 1;
    counters.log_bytes += emitted;

    if state.borrow::<Vec<SceneLogMessage>>().len() >= max_lines {
        state.borrow_mut::<SceneResourceCounters>().log_dropped += 1;
        return;
    }

    state
        .borrow_mut::<Vec<SceneLogMessage>>()
        .push(SceneLogMessage {
            timestamp,
            level,
            message,
        })
}

pub fn op_log(state: Rc<RefCell<impl State>>, message: String) {
    debug!("op_log {}", message);
    let time = state.borrow().borrow::<SceneElapsedTime>().0;
    let mut state = state.borrow_mut();
    push_scene_log(&mut *state, SceneLogLevel::Log, message, time)
}

pub fn op_error(state: Rc<RefCell<impl State>>, message: String) {
    debug!("op_error");
    let time = state.borrow().borrow::<SceneElapsedTime>().0;
    let mut state = state.borrow_mut();
    push_scene_log(&mut *state, SceneLogLevel::SceneError, message, time)
}

pub fn player_identity(state: &impl State) -> Result<PbPlayerIdentityData, anyhow::Error> {
    let renderer_store = state.borrow::<RendererStore>();
    let Some(player_identity) = renderer_store.0.get(
        SceneComponentId::PLAYER_IDENTITY_DATA,
        CrdtType::LWW_ANY,
        SceneEntityId::PLAYER,
    ) else {
        anyhow::bail!("no player identity!");
    };
    PbPlayerIdentityData::from_reader(&mut DclReader::new(player_identity))
        .map_err(|e| anyhow!(format!("{e:?}")))
}

/// The player address a scene's `localStorage` is partitioned by, in lowercase. An error on a
/// scene server, which has no player, and until the player's identity has reached the scene.
pub fn storage_address(state: &impl State) -> Result<String, anyhow::Error> {
    if state.borrow::<CrdtContext>().is_server {
        anyhow::bail!("localStorage is not available on a scene server");
    }
    player_identity(state)
        .ok()
        .and_then(|identity| identity.address.as_h160())
        .map(|address| format!("{address:#x}"))
        .ok_or_else(|| anyhow!("localStorage is not available until the player has signed in"))
}

/// What the scene's `localStorage` is kept under (`scene_runner::initialize_scene::storage_root`).
pub struct StorageRoot(pub String);

impl StorageRoot {
    /// The root as a folder's name. None unless it is a system scene's realm name.
    pub fn folder(&self) -> Option<&str> {
        let name = self.0.as_str();
        let safe_name =
            name.starts_with(SYSTEM_SCENE_STORAGE_PREFIX) && !name.contains(['/', '\\']);
        safe_name.then_some(name)
    }
}

#[cfg(test)]
pub(crate) mod test_state {
    use super::State;
    use std::any::{Any, TypeId};
    use std::collections::HashMap;

    #[derive(Default)]
    pub struct TestState(HashMap<TypeId, Box<dyn Any>>);

    impl State for TestState {
        fn borrow<T: 'static>(&self) -> &T {
            self.try_borrow().expect("absent")
        }
        fn try_borrow<T: 'static>(&self) -> Option<&T> {
            self.0
                .get(&TypeId::of::<T>())
                .map(|v| v.downcast_ref().unwrap())
        }
        fn borrow_mut<T: 'static>(&mut self) -> &mut T {
            self.try_borrow_mut().expect("absent")
        }
        fn try_borrow_mut<T: 'static>(&mut self) -> Option<&mut T> {
            self.0
                .get_mut(&TypeId::of::<T>())
                .map(|v| v.downcast_mut().unwrap())
        }
        fn has<T: 'static>(&self) -> bool {
            self.0.contains_key(&TypeId::of::<T>())
        }
        fn put<T: 'static>(&mut self, value: T) {
            self.0.insert(TypeId::of::<T>(), Box::new(value));
        }
        fn take<T: 'static>(&mut self) -> T {
            self.try_take().expect("absent")
        }
        fn try_take<T: 'static>(&mut self) -> Option<T> {
            self.0
                .remove(&TypeId::of::<T>())
                .map(|v| *v.downcast().unwrap())
        }
    }
}

#[cfg(test)]
mod storage_address_tests {
    use super::{test_state::TestState, *};
    use dcl_component::DclWriter;

    fn state(is_server: bool, address: Option<&str>) -> TestState {
        let mut s = TestState::default();
        s.put(CrdtContext::new(
            dcl_types::SceneId::DUMMY,
            Default::default(),
            Default::default(),
            false,
            false,
            is_server,
        ));
        let mut store = CrdtStore::default();
        if let Some(address) = address {
            let mut buf = Vec::new();
            DclWriter::new(&mut buf).write(&PbPlayerIdentityData {
                address: address.to_owned(),
                is_guest: false,
            });
            store.force_update(
                SceneComponentId::PLAYER_IDENTITY_DATA,
                CrdtType::LWW_ANY,
                SceneEntityId::PLAYER,
                Some(&mut DclReader::new(&buf)),
            );
        }
        s.put(RendererStore(store));
        s
    }

    #[test]
    fn scene_storage_needs_a_signed_in_player_and_is_never_on_a_server() {
        let address = "0xabcdef0000000000000000000000000000000001";
        assert_eq!(
            storage_address(&state(false, Some(address))).unwrap(),
            address
        );
        // however the profile spells it, a player has one partition
        assert_eq!(
            storage_address(&state(
                false,
                Some("0xAbCdEf0000000000000000000000000000000001")
            ))
            .unwrap(),
            address
        );
        assert!(storage_address(&state(false, None)).is_err());
        assert!(storage_address(&state(false, Some(""))).is_err());
        assert!(storage_address(&state(true, Some(address))).is_err());
    }

    #[test]
    fn only_a_system_scene_storage_root_names_a_folder() {
        let folder = |root: &str| StorageRoot(root.to_owned()).folder().map(str::to_owned);
        assert_eq!(
            folder("system-scene.BevyExplorerUI").as_deref(),
            Some("system-scene.BevyExplorerUI")
        );
        assert_eq!(
            folder("system-scene.a%2Fb").as_deref(),
            Some("system-scene.a%2Fb")
        );
        for root in [
            "",
            ".",
            "..",
            "urn:decentraland:entity:bafkreione?=&baseUrl=https://play.example/",
            "urn:decentraland:entity:bafkreione",
            "a\\b",
            "system-scene.a/b",
            "system-scene.a\\b",
        ] {
            assert_eq!(folder(root), None, "{root}");
        }
    }
}

#[cfg(test)]
mod begin_tick_tests {
    use super::{test_state::TestState, *};

    // Each tick consumes the stashed engine dt once (0 when nothing arrived), caps it, and
    // elapsed time is exactly the sum of the dts handed out.
    #[test]
    fn begin_tick_consumes_caps_and_accumulates_engine_dt() {
        let mut s = TestState::default();
        s.put(SceneElapsedTime(0.0));
        s.put(CrdtSendsThisTick(3));

        assert_eq!(begin_tick(&mut s), 0.0);
        assert!(!s.has::<CrdtSendsThisTick>());

        s.put(EngineTickDt(0.016));
        assert_eq!(begin_tick(&mut s), 0.016);
        assert_eq!(begin_tick(&mut s), 0.0, "a stashed dt is used once");

        s.put(EngineTickDt(5.0));
        assert_eq!(begin_tick(&mut s), MAX_SCENE_DT);

        assert_eq!(s.borrow::<SceneElapsedTime>().0, 0.016 + MAX_SCENE_DT);
    }

    // Round trips made in onStart (as the sdk6 adaption layer does) never reach the first
    // onUpdate's dt or the elapsed time.
    #[test]
    fn end_start_drops_handshake_dt() {
        let mut s = TestState::default();
        s.put(SceneElapsedTime(0.0));
        s.put(EngineTickDt(0.7));

        end_start(&mut s);

        assert_eq!(begin_tick(&mut s), 0.0);
        assert_eq!(s.borrow::<SceneElapsedTime>().0, 0.0);
    }
}

#[cfg(test)]
mod scene_log_budget_tests {
    use super::{test_state::TestState, *};
    use dcl_types::scene_response_channel;

    fn state() -> TestState {
        let mut s = TestState::default();
        s.put(Vec::<SceneLogMessage>::default());
        s.put(SceneResourceCounters::default());
        s
    }

    fn log(s: &mut TestState, msg: &str, max_lines: usize, max_bytes: usize) {
        push_scene_log_bounded(
            s,
            SceneLogLevel::Log,
            msg.to_owned(),
            0.0,
            max_lines,
            max_bytes,
        )
    }

    #[test]
    fn line_cap_sheds_and_is_counted() {
        let mut s = state();
        for _ in 0..10 {
            log(&mut s, "x", 4, 1024);
        }
        let stored = s.borrow::<Vec<SceneLogMessage>>().len();
        let c = s.borrow::<SceneResourceCounters>();
        assert_eq!(stored, 4, "buffer must stop at the cap");
        assert_eq!(c.log_lines, 10, "every emitted line is still counted");
        assert_eq!(c.log_dropped, 6, "shed lines are visible as dropped");
        assert_eq!(
            c.log_lines - c.log_dropped,
            stored as u64,
            "lines minus dropped must equal what reached the renderer"
        );
    }

    #[test]
    fn long_line_is_clamped_but_charged_in_full() {
        let mut s = state();
        let huge = "a".repeat(100_000);
        log(&mut s, &huge, 10, 1024);
        let stored = &s.borrow::<Vec<SceneLogMessage>>()[0].message;
        assert!(
            stored.len() < 1200,
            "stored line must be clamped, got {}",
            stored.len()
        );
        assert!(
            stored.ends_with("…[truncated]"),
            "clamping must be visible to the reader"
        );
        assert_eq!(
            s.borrow::<SceneResourceCounters>().log_bytes,
            100_000,
            "counters must charge what the scene emitted, not what survived"
        );
    }

    #[test]
    fn tick_cost_is_bounded_by_lines_times_line_bytes() {
        let mut s = state();
        let huge = "b".repeat(50_000);
        for _ in 0..50 {
            log(&mut s, &huge, 8, 256);
        }
        let held: usize = s
            .borrow::<Vec<SceneLogMessage>>()
            .iter()
            .map(|l| l.message.len())
            .sum();
        assert!(
            held <= 8 * (256 + "…[truncated]".len()),
            "one tick held {held} bytes, over the lines x line-bytes bound"
        );
    }

    #[test]
    fn clamp_never_splits_a_utf8_char() {
        let mut s = state();
        log(&mut s, &"é".repeat(100), 10, 15);
        let stored = &s.borrow::<Vec<SceneLogMessage>>()[0].message;
        assert!(stored.is_char_boundary(stored.len()));
        assert!(stored.starts_with('é'));
    }

    #[test]
    fn budget_resolution_defaults_and_rejects_zero() {
        let none = resolve_log_budget(|_| None);
        assert_eq!(
            none,
            (
                DEFAULT_SCENE_LOG_MAX_LINES,
                DEFAULT_SCENE_LOG_MAX_LINE_BYTES
            )
        );
        let zero = resolve_log_budget(|_| Some("0".into()));
        assert_eq!(zero, none, "zero must not disable the buffer entirely");
        let junk = resolve_log_budget(|_| Some("banana".into()));
        assert_eq!(junk, none);
        let set = resolve_log_budget(|k| match k {
            "DCL_SCENE_LOG_MAX_LINES" => Some("5".into()),
            "DCL_SCENE_LOG_MAX_LINE_BYTES" => Some("64".into()),
            _ => None,
        });
        assert_eq!(set, (5, 64));
    }

    // full op-state for driving `crdt_send_to_renderer`.
    fn crdt_state() -> TestState {
        use dcl_types::interface::crdt_context::CrdtContext;
        let ctx = || {
            CrdtContext::new(
                dcl_types::SceneId::DUMMY,
                Default::default(),
                Default::default(),
                false,
                false,
                false,
            )
        };
        let mut s = state();
        s.put(dcl_types::SceneElapsedTime(0.0));
        s.put(ctx());
        s.put(dcl_types::interface::CrdtStore::default());
        s.put(FilteredCrdtStore::default());
        s.put(RendererStore(dcl_types::interface::CrdtStore::default()));
        s.put(AllocatorContext(ctx()));
        s.put(dcl_types::interface::CrdtComponentInterfaces::default());
        s.put(dcl_types::RpcCalls::default());
        s.put(dcl_component::SceneOrigin(bevy::prelude::Vec3::ZERO));
        s.put(KillFlag::default());
        s
    }

    #[test]
    fn shared_crdt_send_does_not_schedule_platform_stats() {
        let (sx, mut rx) = scene_response_channel();
        let mut s = crdt_state();
        s.put(SceneResponseSender::new(dcl_types::SceneId::DUMMY, sx));
        s.put(dcl_types::SceneElapsedTime(10.0));
        let state = std::rc::Rc::new(std::cell::RefCell::new(s));

        super::engine::crdt_send_to_renderer(state.clone(), &[]);

        assert!(matches!(
            rx.try_recv(),
            Ok((_, dcl_types::SceneResponse::Ok(..)))
        ));
        assert!(
            rx.try_recv().is_err(),
            "only platform runtimes schedule stats"
        );
        assert_eq!(
            state.borrow().borrow::<SceneResourceCounters>().tick_count,
            1
        );
    }

    // A scene that subscribes but never calls a topic op still has its inbox moved into its
    // topic queues each tick, so the bounded inbox does not fill between consumes.
    #[test]
    fn each_tick_drains_the_topic_inbox() {
        let (sx, _rx) = scene_response_channel();
        let mut s = crdt_state();
        s.put(SceneResponseSender::new(dcl_types::SceneId::DUMMY, sx));
        let state = std::rc::Rc::new(std::cell::RefCell::new(s));
        futures_lite::future::block_on(super::comms_api::op_comms_subscribe_topic(
            state.clone(),
            Some("t".to_owned()),
        ))
        .unwrap();
        let inbox = std::mem::take(&mut **state.borrow_mut().borrow_mut::<dcl_types::RpcCalls>())
            .into_iter()
            .find_map(|call| match call {
                common::rpc::RpcCall::SubscribeSceneTopics { sender } => Some(sender),
                _ => None,
            })
            .expect("subscribe asks the engine for topic messages");
        let mut payload = 1u16.to_le_bytes().to_vec();
        payload.extend(b"thello");
        inbox
            .send(common::rpc::PeerMessage::new("0x1", payload))
            .unwrap();

        super::engine::crdt_send_to_renderer(state.clone(), &[]);

        let mut state = state.borrow_mut();
        assert_eq!(state.borrow::<SceneResourceCounters>().comms_msgs_in, 1);
        let queued = state
            .borrow_mut::<super::comms_api::SceneTopics>()
            .consume("t");
        assert_eq!(queued.len(), 1);
        assert_eq!(queued[0].data, "hello");
    }

    // An oversized batch is refused at ingress: the scene is reported as errored and flagged
    // for shutdown, and no Ok frame is built — so the offending scene dies without a giant
    // frame ever reaching the shared connection.
    #[test]
    fn oversized_crdt_batch_terminates_the_scene() {
        let (sx, mut rx) = scene_response_channel();
        let mut s = crdt_state();
        s.put(SceneResponseSender::new(dcl_types::SceneId::DUMMY, sx));
        let state = std::rc::Rc::new(std::cell::RefCell::new(s));

        let oversized = vec![0u8; super::engine::MAX_CRDT_BATCH_BYTES + 1];
        super::engine::crdt_send_to_renderer(state.clone(), &oversized);

        match rx.try_recv() {
            Ok((id, dcl_types::SceneResponse::Error(msg))) => {
                assert_eq!(id, dcl_types::SceneId::DUMMY);
                assert!(msg.contains("CRDT batch"), "unexpected message: {msg}");
            }
            other => panic!("expected Error, got {other:?}"),
        }
        assert!(
            state.borrow().borrow::<KillFlag>().killed(),
            "oversized batch must flag the scene for shutdown"
        );
        assert!(
            rx.try_recv().is_err(),
            "no Ok frame must be built for a rejected batch"
        );

        // the follow-up recv must not park on the renderer channel (the renderer marks the
        // scene broken and never responds): it returns an empty batch immediately — the test
        // state holds no renderer channel at all, so reaching for it would panic — letting
        // the tick unwind to the scene loop's kill-flag check.
        let batch = futures_lite::future::block_on(super::engine::op_crdt_recv_from_renderer(
            state.clone(),
        ));
        assert!(
            batch.is_empty(),
            "a shutting-down scene must receive an empty batch"
        );

        // and further sends are inert: a scene that ignores the unwind can neither grow the
        // store nor push frames at the broken scene.
        super::engine::crdt_send_to_renderer(state, &[]);
        assert!(
            rx.try_recv().is_err(),
            "a shutting-down scene must not emit further frames"
        );
    }

    // A tick may make several renderer round trips; each one's engine time adds to the next
    // tick's dt rather than replacing it.
    #[test]
    fn recv_sums_engine_dt_over_a_tick() {
        let (renderer_sx, renderer_rx) = tokio::sync::mpsc::unbounded_channel();
        let (_global_sx, global_rx) = tokio::sync::broadcast::channel::<GlobalCrdtStateUpdate>(1);
        let mut s = crdt_state();
        s.put(Arc::new(Mutex::new(renderer_rx)));
        s.put(global_rx);
        let state = std::rc::Rc::new(std::cell::RefCell::new(s));

        for dt in [0.016, 0.017] {
            renderer_sx
                .send(RendererResponse::Ok(
                    Default::default(),
                    dcl_types::SceneCensus {
                        born: Default::default(),
                        died: Default::default(),
                    },
                    dt,
                ))
                .unwrap();
            futures_lite::future::block_on(super::engine::op_crdt_recv_from_renderer(
                state.clone(),
            ));
        }

        assert_eq!(begin_tick(&mut *state.borrow_mut()), 0.016 + 0.017);
    }

    /// A scene that reads a small global channel, with what it has asked of the engine.
    struct GlobalReader {
        state: Rc<RefCell<TestState>>,
        global: tokio::sync::broadcast::Sender<GlobalCrdtStateUpdate>,
        renderer: tokio::sync::mpsc::UnboundedSender<RendererResponse>,
        responses: dcl_types::SceneResponseReceiver,
    }

    impl GlobalReader {
        fn new(channel: usize) -> Self {
            let (renderer, renderer_rx) = tokio::sync::mpsc::unbounded_channel();
            let (global, global_rx) = tokio::sync::broadcast::channel(channel);
            let (sx, responses) = scene_response_channel();
            let mut s = crdt_state();
            s.put(Arc::new(Mutex::new(renderer_rx)));
            s.put(global_rx);
            s.put(SceneResponseSender::new(dcl_types::SceneId::DUMMY, sx));
            Self {
                state: Rc::new(RefCell::new(s)),
                global,
                renderer,
                responses,
            }
        }

        fn send(&self, update: GlobalCrdtStateUpdate) {
            assert!(self.global.send(update).is_ok());
        }

        /// What the scene's script receives at `now`, and whether it asked for a snapshot.
        fn tick(&mut self, now: f64) -> (Vec<Vec<u8>>, bool) {
            let census = dcl_types::SceneCensus {
                born: Default::default(),
                died: Default::default(),
            };
            let reply = RendererResponse::Ok(Default::default(), census, 0.0);
            assert!(self.renderer.send(reply).is_ok());
            self.state
                .borrow_mut()
                .put(dcl_types::SceneElapsedTime(now));
            let received = futures_lite::future::block_on(
                super::engine::op_crdt_recv_from_renderer(self.state.clone()),
            );
            let asked = matches!(
                self.responses.try_recv(),
                Ok((_, dcl_types::SceneResponse::MissedGlobalUpdates))
            );
            (received, asked)
        }
    }

    fn player(id: u16, generation: u16) -> dcl_component::SceneEntityId {
        dcl_component::SceneEntityId { id, generation }
    }

    fn put(id: dcl_component::SceneEntityId, timestamp: u32) -> Vec<u8> {
        use dcl_component::{SceneComponentId, SceneCrdtTimestamp};
        let component = SceneComponentId::PLAYER_IDENTITY_DATA;
        dcl_types::crdt::put_component(&id, &component, &SceneCrdtTimestamp(timestamp), Some(&[7]))
    }

    fn update(data: Vec<u8>) -> GlobalCrdtStateUpdate {
        GlobalCrdtStateUpdate::Crdt(data, dcl_component::Localizer::None)
    }

    fn snapshot(messages: &[Vec<u8>]) -> GlobalCrdtStateUpdate {
        let message = |data: &Vec<u8>| common::structs::GlobalCrdtMessage {
            data: data.clone(),
            localizer: dcl_component::Localizer::None,
        };
        GlobalCrdtStateUpdate::Snapshot(messages.iter().map(message).collect())
    }

    fn gone(id: dcl_component::SceneEntityId) -> Vec<u8> {
        dcl_types::crdt::delete_entity(&id)
    }

    // A scene too slow to read that a player left would keep them forever, and take the one who
    // got the freed id as a second player of that id.
    #[test]
    fn a_scene_that_missed_updates_catches_up_from_a_snapshot() {
        let (stays, leaves, takes_over) = (player(32, 0), player(33, 0), player(33, 1));
        let (left_unseen, left) = (player(34, 0), player(35, 0));
        let mut scene = GlobalReader::new(4);
        for id in [stays, leaves, left] {
            scene.send(update(put(id, 1)));
        }
        assert!(!scene.tick(0.0).1, "nothing was missed");

        scene.send(update(gone(leaves)));
        scene.send(update(put(takes_over, 1)));
        scene.send(update(gone(left)));
        // as many as the channel holds: the three before them are dropped
        for timestamp in 2..=5 {
            scene.send(update(put(stays, timestamp)));
        }
        let (received, asked) = scene.tick(0.1);
        let moves: Vec<_> = (2..=5).map(|timestamp| put(stays, timestamp)).collect();
        assert_eq!(received, moves, "what was not dropped is not held back");
        assert!(asked, "the scene asks for what it missed");
        assert!(!scene.tick(0.2).1, "once, while it waits");

        let messages = [gone(left_unseen), gone(left)];
        let messages = messages
            .into_iter()
            .chain([put(stays, 5), put(takes_over, 1)]);
        scene.send(snapshot(&messages.collect::<Vec<_>>()));
        scene.send(update(put(stays, 6)));
        let (received, asked) = scene.tick(0.3);
        assert_eq!(
            received,
            [gone(left), gone(leaves), put(takes_over, 1), put(stays, 6)],
            "who left, then who has their id, nothing the scene had, then what follows"
        );
        assert!(!asked);
        assert!(!scene.tick(5.0).1, "the scene is up to date");
    }

    // The engine sends a context's channel again from an earlier point when a scene joins it.
    #[test]
    fn a_snapshot_read_again_changes_nothing_that_came_after_it() {
        let (stays, leaves, joins) = (player(32, 0), player(33, 0), player(34, 0));
        let mut scene = GlobalReader::new(8);
        let sent = || snapshot(&[put(stays, 1), put(leaves, 1)]);
        scene.send(GlobalCrdtStateUpdate::Missed);
        scene.send(sent());
        scene.send(update(put(stays, 2)));
        scene.send(update(gone(leaves)));
        scene.send(update(put(joins, 1)));
        assert_eq!(scene.tick(0.0).0.len(), 5);

        scene.send(GlobalCrdtStateUpdate::Missed);
        scene.send(sent());
        assert!(scene.tick(0.1).0.is_empty());
    }

    // The channel holds fewer updates than come between two ticks of a slow scene in a crowd, so
    // it drops every snapshot: the scene still gets where the players are, and who took an id.
    #[test]
    fn a_scene_that_never_reads_a_snapshot_still_gets_the_updates() {
        let (stays, leaves, takes_over) = (player(32, 0), player(33, 0), player(33, 1));
        let mut scene = GlobalReader::new(2);
        scene.send(update(put(stays, 1)));
        scene.send(update(put(leaves, 1)));
        scene.tick(0.0);

        for tick in 1..=3u32 {
            scene.send(snapshot(&[put(stays, tick), put(takes_over, tick)]));
            scene.send(update(put(stays, tick * 10)));
            scene.send(update(put(takes_over, tick * 10)));
            let (received, asked) = scene.tick(f64::from(tick) * 1.5);
            let mut expected = vec![put(stays, tick * 10), put(takes_over, tick * 10)];
            if tick == 1 {
                expected.insert(1, gone(leaves));
            }
            assert_eq!(received, expected, "tick {tick}");
            assert!(asked, "tick {tick}: it still asks");
        }
    }

    // Every scene of a context is sent the snapshot that one of them asked for. It never holds
    // what an up-to-date scene lacks: here it does, to show that the scene does not look.
    #[test]
    fn an_up_to_date_scene_skips_a_snapshot_another_scene_asked_for() {
        let (stays, left, unknown) = (player(32, 0), player(33, 0), player(34, 0));
        let mut scene = GlobalReader::new(8);
        scene.send(update(put(stays, 1)));
        scene.send(update(put(left, 1)));
        scene.send(update(gone(left)));
        scene.tick(0.0);

        scene.send(snapshot(&[gone(left), put(stays, 1), put(unknown, 1)]));
        let (received, asked) = scene.tick(0.1);
        assert!(received.is_empty());
        assert!(!asked);
    }

    // A forwarder between the engine and the scene that lost updates says so in their place.
    #[test]
    fn a_scene_asks_again_for_a_snapshot_that_does_not_come() {
        let mut scene = GlobalReader::new(4);
        scene.send(GlobalCrdtStateUpdate::Missed);
        assert!(scene.tick(0.0).1);
        assert!(!scene.tick(0.9).1);
        // the most a tick adds to the scene's time, so a slow scene asks on each tick
        assert!(scene.tick(MAX_SCENE_DT).1);
    }

    // Positions are sent in world space and held in the scene's.
    #[test]
    fn a_snapshot_is_weighed_as_any_other_write_against_what_the_scene_holds() {
        use common::structs::GlobalCrdtMessage;
        use dcl_component::{
            transform_and_parent::DclTransformAndParent, Localizer, SceneComponentId,
            SceneCrdtTimestamp, SceneEntityId, ToDclWriter,
        };
        let mut scene = GlobalReader::new(4);
        let origin = dcl_component::SceneOrigin(bevy::prelude::Vec3::new(16.0, 0.0, 32.0));
        scene.state.borrow_mut().put(origin);
        let at = |x: f32| {
            let mut transform = DclTransformAndParent {
                parent: SceneEntityId::WORLD_ORIGIN,
                ..Default::default()
            };
            transform.translation.0[0] = x;
            let mut value = Vec::new();
            transform.to_writer(&mut dcl_component::DclWriter::new(&mut value));
            let (component, timestamp) = (SceneComponentId::TRANSFORM, SceneCrdtTimestamp(1));
            dcl_types::crdt::put_component(&player(32, 0), &component, &timestamp, Some(&value))
        };
        let localizer = Localizer::Transform;
        scene.send(GlobalCrdtStateUpdate::Crdt(at(20.0), localizer.clone()));
        let held = scene.tick(0.0).0;
        assert_eq!(held.len(), 1);
        assert_ne!(held[0], at(20.0), "moved to the scene's space");

        let mut snapshot = |x: f32| {
            let (data, localizer) = (at(x), localizer.clone());
            let message = GlobalCrdtMessage { data, localizer };
            scene.send(GlobalCrdtStateUpdate::Missed);
            scene.send(GlobalCrdtStateUpdate::Snapshot(vec![message]));
            scene.tick(0.1).0
        };
        assert!(snapshot(20.0).is_empty(), "the scene has it");
        // of two values with one timestamp the greater wins: 4.5 is over 4.0 in its bytes
        assert_eq!(snapshot(20.5).len(), 1);
        assert!(snapshot(20.0).is_empty(), "the lesser of the two");
    }

    // Emotes come with the engine's reply to a tick, not with the global updates.
    #[test]
    fn a_player_known_only_by_an_emote_is_removed_by_a_snapshot() {
        use dcl_component::{DclReader, SceneComponentId};
        let (left, here) = (player(32, 0), player(33, 0));
        let mut scene = GlobalReader::new(4);
        for id in [left, here] {
            let mut state = scene.state.borrow_mut();
            let appended = &mut state.borrow_mut::<RendererStore>().0.go;
            let emotes = appended
                .entry(SceneComponentId::AVATAR_EMOTE_COMMAND)
                .or_default();
            emotes.append(id, &mut DclReader::new(&[1]));
        }
        scene.send(GlobalCrdtStateUpdate::Missed);
        scene.send(snapshot(&[gone(left), put(here, 1)]));
        assert_eq!(scene.tick(0.0).0, [gone(left), put(here, 1)]);
    }

    // Engine-initiated deletes reach the stores only via the census (the scene never sends a
    // DeleteEntity message for them) — the sidecar must be reaped there too, so custom
    // components aren't retained for dead entities.
    #[test]
    fn census_deaths_reap_the_filtered_store() {
        use dcl_component::{DclReader, SceneComponentId, SceneCrdtTimestamp, SceneEntityId};
        use dcl_types::interface::{crdt_context::CrdtContext, CrdtType};

        let (sx, _rx) = scene_response_channel();
        let mut s = crdt_state();
        s.put(SceneResponseSender::new(dcl_types::SceneId::DUMMY, sx));

        let entity = SceneEntityId {
            id: 600,
            generation: 0,
        };
        s.borrow_mut::<FilteredCrdtStore>().0.try_update(
            SceneComponentId(9999),
            CrdtType::LWW_ANY,
            entity,
            SceneCrdtTimestamp(1),
            Some(&mut DclReader::new(&[0u8; 16])),
        );
        // mimic an engine-initiated delete: killed directly in the context, no DeleteEntity
        // stream message
        {
            let ctx = s.borrow_mut::<CrdtContext>();
            ctx.init(entity);
            ctx.take_census();
            ctx.kill(entity);
        }
        let state = std::rc::Rc::new(std::cell::RefCell::new(s));

        super::engine::crdt_send_to_renderer(state.clone(), &[]);

        assert_eq!(
            state
                .borrow()
                .borrow::<FilteredCrdtStore>()
                .0
                .retained_data_bytes(),
            0,
            "dead entities' custom components must not be retained"
        );
    }

    // Scene-initiated deletes reach the renderer mirror only via the scene's census (the
    // engine->scene census that `update_from` reaps holds engine-initiated deaths only), so
    // renderer-written values for them must be reaped there.
    #[test]
    fn scene_deletes_reap_the_renderer_store() {
        use dcl_component::{DclReader, SceneComponentId, SceneCrdtTimestamp, SceneEntityId};
        use dcl_types::interface::{crdt_context::CrdtContext, CrdtType};

        let (sx, _rx) = scene_response_channel();
        let mut s = crdt_state();
        s.put(SceneResponseSender::new(dcl_types::SceneId::DUMMY, sx));

        let dead = SceneEntityId {
            id: 600,
            generation: 0,
        };
        let live = SceneEntityId {
            id: 601,
            generation: 0,
        };
        for entity in [dead, live] {
            s.borrow_mut::<RendererStore>().0.try_update(
                SceneComponentId::POINTER_RESULT,
                CrdtType::LWW_ENT,
                entity,
                SceneCrdtTimestamp(1),
                Some(&mut DclReader::new(&[0u8; 16])),
            );
            let ctx = s.borrow_mut::<CrdtContext>();
            ctx.init(entity);
            ctx.take_census();
        }
        let state = std::rc::Rc::new(std::cell::RefCell::new(s));

        super::engine::crdt_send_to_renderer(state.clone(), &dcl_types::crdt::delete_entity(&dead));

        assert_eq!(
            state
                .borrow()
                .borrow::<RendererStore>()
                .0
                .retained_data_bytes(),
            16,
            "only the live entity's renderer-written value must be retained"
        );
    }

    // A scene may send at most MAX_CRDT_SENDS_PER_TICK CRDT batches per tick — the sdk6
    // adaption layer legitimately pumps that many paired round-trips inside onStart — but
    // one more with no intervening tick boundary is a contract breach that terminates the
    // scene: un-awaited send spam must not stack frames onto the bounded response channel,
    // and in-loop comms that never surface to the scene loop escape diagnostics.
    #[test]
    fn sends_over_the_per_tick_cap_terminate_the_scene() {
        let (sx, mut rx) = scene_response_channel();
        let mut s = crdt_state();
        s.put(SceneResponseSender::new(dcl_types::SceneId::DUMMY, sx));
        let state = std::rc::Rc::new(std::cell::RefCell::new(s));

        for _ in 0..super::engine::MAX_CRDT_SENDS_PER_TICK {
            super::engine::crdt_send_to_renderer(state.clone(), &[]);
            assert!(matches!(
                rx.try_recv(),
                Ok((_, dcl_types::SceneResponse::Ok(..)))
            ));
        }
        assert!(!state.borrow().borrow::<KillFlag>().killed());

        super::engine::crdt_send_to_renderer(state.clone(), &[]);
        match rx.try_recv() {
            Ok((id, dcl_types::SceneResponse::Error(msg))) => {
                assert_eq!(id, dcl_types::SceneId::DUMMY);
                assert!(msg.contains("CRDT batches"), "unexpected message: {msg}");
            }
            other => panic!("expected Error, got {other:?}"),
        }
        assert!(
            state.borrow().borrow::<KillFlag>().killed(),
            "sends over the per-tick cap must flag the scene for shutdown"
        );
    }

    // The scene loop clears the allowance at each tick boundary, so one send per tick flows.
    #[test]
    fn one_send_per_tick_boundary_is_fine() {
        let (sx, mut rx) = scene_response_channel();
        let mut s = crdt_state();
        s.put(SceneResponseSender::new(dcl_types::SceneId::DUMMY, sx));
        let state = std::rc::Rc::new(std::cell::RefCell::new(s));

        for _ in 0..3 {
            super::engine::crdt_send_to_renderer(state.clone(), &[]);
            assert!(matches!(
                rx.try_recv(),
                Ok((_, dcl_types::SceneResponse::Ok(..)))
            ));
            // what the scene loop does at each tick boundary
            state.borrow_mut().try_take::<CrdtSendsThisTick>();
        }
        assert!(!state.borrow().borrow::<KillFlag>().killed());
    }

    // A normal batch flows through untouched: an Ok frame is produced and the scene is not
    // flagged for shutdown.
    #[test]
    fn normal_crdt_batch_is_forwarded_and_scene_survives() {
        let (sx, mut rx) = scene_response_channel();
        let mut s = crdt_state();
        s.put(SceneResponseSender::new(dcl_types::SceneId::DUMMY, sx));
        let state = std::rc::Rc::new(std::cell::RefCell::new(s));

        super::engine::crdt_send_to_renderer(state.clone(), &[]);

        match rx.try_recv() {
            Ok((id, dcl_types::SceneResponse::Ok(..))) => assert_eq!(id, dcl_types::SceneId::DUMMY),
            other => panic!("expected Ok, got {other:?}"),
        }
        assert!(
            !state.borrow().borrow::<KillFlag>().killed(),
            "a normal batch must not shut the scene down"
        );
    }
}
