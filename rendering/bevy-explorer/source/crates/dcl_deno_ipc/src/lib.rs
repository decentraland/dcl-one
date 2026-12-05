#![forbid(unsafe_code)]

use anyhow::anyhow;
use bevy::log::{debug, error, warn};
use common::structs::SceneJsFile;
use common::sync::RwLockExt;
use common::{
    rpc::{rmp_encode, IpcMessage, ResponseContext, ENGINE_IPC_CONTEXT},
    structs::GlobalCrdtStateUpdate,
};
use dcl_types::{
    interface::{crdt_context::CrdtContext, CrdtComponentInterfaces, CrdtStore},
    RendererResponse, SceneId, SceneResponse, SceneResponseSender, TaggedSceneResponseSender,
};
use interprocess::local_socket::{
    tokio::{RecvHalf, SendHalf},
    traits::tokio::{Listener, Stream as _},
    GenericFilePath, ListenerOptions, ToFsName,
};
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use std::{
    cell::RefCell,
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        RwLock,
    },
};
use system_bridge::SystemApi;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

#[derive(Serialize, Deserialize)]
pub struct NewSceneInfo {
    pub initial_crdt_store: CrdtStore,
    pub scene_context: CrdtContext,
    /// id of the crdt context (player-presence view) this scene subscribes to — routes
    /// `GlobalUpdate` messages to exactly the scenes of that context in the sidecar
    pub presence_context: u64,
    pub scene_js: String,
    pub crdt_component_interfaces: CrdtComponentInterfaces,
    pub storage_root: String,
    pub inspect: bool,
    pub is_super: bool,
    pub scene_origin: bevy::prelude::Vec3,
}

#[derive(Serialize, Deserialize)]
pub enum EngineToScene {
    NewScene(u64, Box<NewSceneInfo>),
    SceneUpdate(u64, RendererResponse),
    KillScene(u64),
    GlobalUpdate(u64, GlobalCrdtStateUpdate),
    IpcMessage(u64, IpcMessage),
}

#[derive(Serialize, Deserialize)]
pub enum SceneToEngine {
    SceneResponse(SceneId, SceneResponse),
    SystemApi(SystemApi),
    IpcMessage(u64, IpcMessage),
}

thread_local! {
    static RENDERER_SENDER: RefCell<Option<TaggedSceneResponseSender>> = const { RefCell::new(None) };
    static SYSTEM_API_SENDER: RefCell<Option<tokio::sync::mpsc::UnboundedSender<SystemApi>>> = const { RefCell::new(None) };
}

pub struct NewSceneCommand {
    id: u64,
    info: NewSceneInfo,
    renderer_channel: tokio::sync::mpsc::UnboundedReceiver<RendererResponse>,
    global_channel: tokio::sync::broadcast::Receiver<GlobalCrdtStateUpdate>,
    response_channel: SceneResponseSender,
    system_api_sender: Option<tokio::sync::mpsc::UnboundedSender<SystemApi>>,
}

pub static NEW_SCENE_SENDER: Lazy<
    RwLock<Option<tokio::sync::mpsc::UnboundedSender<NewSceneCommand>>>,
> = Lazy::new(Default::default);

/// Opt-in for the orchestrated headless server ONLY: when set, a runtime whose IPC
/// loops end (the JS sidecar was lost) hard-exits the process so the supervisor can
/// restart the whole engine — otherwise a half-dead engine looks healthy forever and
/// the parent's engine-down recovery never fires. Left false for the desktop client
/// and for tests, which build a fresh runtime per app and must not kill the process.
pub static EXIT_ON_SIDECAR_LOSS: AtomicBool = AtomicBool::new(false);

// A fresh runtime is created for each test app. A 16-bit random suffix can
// collide with a previous runtime that is still shutting down in this process.
// The random starting point also separates endpoints after a PID is reused.
static NEXT_IPC_ID: Lazy<AtomicU64> = Lazy::new(|| AtomicU64::new(fastrand::u64(..)));

fn ipc_socket_name() -> String {
    let process_id = std::process::id();
    let id = NEXT_IPC_ID.fetch_add(1, Ordering::Relaxed);
    if cfg!(windows) {
        format!(r"\\.\pipe\dcl_ipc_{process_id:x}_{id:x}")
    } else {
        // Keep the basename short enough for macOS's Unix socket path limit.
        std::env::temp_dir()
            .join(format!("dcl_ipc_{process_id:x}_{id:x}.sock"))
            .to_string_lossy()
            .into_owned()
    }
}

pub fn init_runtime() -> anyhow::Result<()> {
    let (init_sx, init_rx) = tokio::sync::oneshot::channel::<anyhow::Result<()>>();

    std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();

        let name_str = ipc_socket_name();
        let name = name_str.clone().to_fs_name::<GenericFilePath>().unwrap();

        let listener = rt.block_on(async { ListenerOptions::new().name(name).create_tokio() });
        let listener = match listener {
            Ok(l) => l,
            Err(e) => {
                error!("failed to create listener: {e}");
                let _ = init_sx.send(Err(anyhow!(e)));
                return;
            }
        };

        let mut target = std::env::current_exe().unwrap();
        target.pop();

        // pop an extra folder when running tests
        if target.file_name().and_then(|s| s.to_str()) == Some("deps") {
            target.pop();
        }

        let mut target = target.join("dcl_deno_ipc");
        if cfg!(windows) {
            target.set_extension("exe");
        }

        let mut command = Command::new(&target);
        command
            .arg(name_str)
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit());
        // A console-subsystem child spawned by the GUI-subsystem app has no console to
        // inherit, so windows pops a visible one; suppress it. The inherited handles
        // still carry output to the parent's console when it has one (console builds).
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = command
            .spawn()
            .unwrap_or_else(|_| panic!("failed to spawn deno binary at {target:?}"));

        let stream = match rt.block_on(async { listener.accept().await }) {
            Ok(stream) => stream,
            Err(e) => {
                error!("runtime initialization failed: {e}");
                let _ = init_sx.send(Err(e.into()));
                child.wait().unwrap();
                return;
            }
        };

        let (ipc_inbound, ipc_outbound) = stream.split();

        let (new_scene_sx, new_scene_rx) = tokio::sync::mpsc::unbounded_channel();
        let (router_sx, router_rx) = tokio::sync::mpsc::unbounded_channel();

        *NEW_SCENE_SENDER.write_ignore_poison() = Some(new_scene_sx);
        ENGINE_IPC_CONTEXT.set(Some(ResponseContext {
            ipc_channel_registry: Default::default(),
            ipc_router: router_sx,
            max_channels: None,
            parent_token: None,
        }));

        let f_out = rt.spawn(renderer_ipc_out(ipc_outbound, new_scene_rx, router_rx));
        let f_in = rt.spawn(renderer_ipc_in(ipc_inbound));

        let _ = init_sx.send(Ok(()));

        let _ = rt.block_on(async move { tokio::join!(f_out, f_in) });
        let _ = child.wait();

        // Orchestrated headless server only (EXIT_ON_SIDECAR_LOSS): the IPC loops ended,
        // so the JS sidecar is gone and the engine can run no scene code. Nothing here
        // can respawn it, and the parent's engine-down recovery never fires for a still-
        // running process — so exit hard and let the supervisor restart the whole engine.
        // Desktop/tests leave the flag false and end quietly (tests build a fresh runtime
        // per app, where this is a normal shutdown, not a crash).
        if EXIT_ON_SIDECAR_LOSS.load(Ordering::SeqCst) {
            error!("dcl_deno_ipc runtime terminated (JS sidecar lost); exiting process");
            std::process::exit(1);
        }
    });

    init_rx.blocking_recv()?
}

pub async fn renderer_ipc_out(
    stream: SendHalf,
    mut new_scene: tokio::sync::mpsc::UnboundedReceiver<NewSceneCommand>,
    mut ipc_router: tokio::sync::mpsc::UnboundedReceiver<(u64, IpcMessage)>,
) {
    let mut stream = FrameWriter::new(stream);
    let (renderer_sx, mut renderer_rx) = tokio::sync::mpsc::unbounded_channel();

    // one receiver per live presence context, drained into the pipe as tagged
    // `GlobalUpdate`s so the sidecar can fan each stream to exactly the scenes of that
    // context. On every new scene the context's receiver is swapped for the incoming one
    // (created at the scene's snapshot time), replaying updates since the snapshot after
    // the `NewScene` message — the new scene misses nothing, and old scenes idempotently
    // re-apply a few duplicated crdt messages. The previous receiver's backlog is
    // flushed before the swap so old scenes stay continuous. A closed receiver (context
    // despawned) is dropped; a re-added scene room is a fresh context entity / fresh id.
    let mut global_receivers: std::collections::HashMap<
        u64,
        tokio::sync::broadcast::Receiver<GlobalCrdtStateUpdate>,
    > = Default::default();

    loop {
        tokio::select! {
            new_scene = new_scene.recv() => {
                let Some(NewSceneCommand{id,info,mut renderer_channel, global_channel, response_channel, system_api_sender }) = new_scene else {
                    warn!("renderer_ipc_out exit on new scene closed");
                    return;
                };

                RENDERER_SENDER.set(Some(response_channel.channel().clone()));

                if let Some(system_api_sender) = system_api_sender {
                    SYSTEM_API_SENDER.set(Some(system_api_sender));
                }

                let presence_context = info.presence_context;
                if let Some(mut old_rx) = global_receivers.remove(&presence_context) {
                    loop {
                        match old_rx.try_recv() {
                            Ok(data) => {
                                write_msg(&mut stream, &EngineToScene::GlobalUpdate(presence_context, data)).await;
                            }
                            Err(tokio::sync::broadcast::error::TryRecvError::Lagged(count)) => {
                                error!("global crdt state lagged, dropping {count} messages");
                            }
                            Err(_) => break,
                        }
                    }
                }
                global_receivers.insert(presence_context, global_channel);

                // spawn connector
                let renderer_sender = renderer_sx.clone();
                tokio::spawn(async move {
                    while let Some(renderer_response) = renderer_channel.recv().await {
                        let _ = renderer_sender.send(EngineToScene::SceneUpdate(id, renderer_response));
                    }
                    let _ = renderer_sender.send(EngineToScene::KillScene(id));
                });

                write_msg(&mut stream, &EngineToScene::NewScene(id, Box::new(info))).await;
            }
            renderer_update = renderer_rx.recv() => {
                let Some(engine_to_scene) = renderer_update else {
                    warn!("renderer_ipc_out exit on inbound closed");
                    return;
                };
                write_msg(&mut stream, &engine_to_scene).await;
            }
            (presence_context, received) = next_global_update(&mut global_receivers) => {
                match received {
                    Ok(data) => {
                        write_msg(&mut stream, &EngineToScene::GlobalUpdate(presence_context, data)).await;
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(count)) => {
                        error!("global crdt state lagged, dropping {count} messages");
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                        global_receivers.remove(&presence_context);
                    }
                }
            }
            ipc = ipc_router.recv() => {
                let Some(ipc) = ipc else {
                    warn!("renderer_ipc_out exit on router closed");
                    return;
                };
                debug!("ipc {} -> {}", ipc.0, !matches!(ipc.1, IpcMessage::Closed));
                // the scene host doesn't echo our close back, so release the entry here
                if matches!(ipc.1, IpcMessage::Closed) {
                    ENGINE_IPC_CONTEXT.with_borrow_mut(|ctx| {
                        ctx.as_mut().unwrap().ipc_channel_registry.remove(&ipc.0)
                    });
                }
                write_msg(&mut stream, &EngineToScene::IpcMessage(ipc.0, ipc.1)).await;
            }
        }
    }
}

// the next update from any live context's receiver; pends forever while none exist.
// `broadcast::Receiver::recv` is cancel-safe, so re-building the futures each select
// iteration loses nothing.
async fn next_global_update(
    receivers: &mut std::collections::HashMap<
        u64,
        tokio::sync::broadcast::Receiver<GlobalCrdtStateUpdate>,
    >,
) -> (
    u64,
    Result<GlobalCrdtStateUpdate, tokio::sync::broadcast::error::RecvError>,
) {
    if receivers.is_empty() {
        return std::future::pending().await;
    }
    let recvs = receivers
        .iter_mut()
        .map(|(context, rx)| {
            let context = *context;
            Box::pin(async move { (context, rx.recv().await) })
        })
        .collect::<Vec<_>>();
    futures_util::future::select_all(recvs).await.0
}

pub async fn renderer_ipc_in(stream: RecvHalf) {
    let mut frames = FrameReader::new(stream);
    loop {
        let buffer = match frames.next().await {
            Ok(Some(buffer)) => buffer,
            Ok(None) => break,
            Err(e) => {
                warn!("renderer_ipc_in exit on truncated message: {e}");
                break;
            }
        };
        let msg: SceneToEngine = match rmp_serde::from_slice(buffer) {
            Ok(msg) => msg,
            Err(e) => {
                error!("renderer_ipc_in exit on undecodable message: {e}");
                break;
            }
        };

        match msg {
            SceneToEngine::SceneResponse(id, scene_response) => RENDERER_SENDER.with(|sender| {
                let mut sender = sender.borrow_mut();
                let sender = sender.as_mut().unwrap();
                // HEADLESS-ONLY: EXIT_ON_SIDECAR_LOSS marks the orchestrated headless server,
                // where every scene shares one engine. There, a panic in this IPC task ends
                // the loop and trips the process exit above — killing the whole engine and
                // every co-tenant scene. So shed the response instead of panicking: a scene
                // that outruns the bevy-side drain only stalls itself. Desktop and tests
                // (flag unset) keep the original panic-on-failure behavior unchanged.
                if EXIT_ON_SIDECAR_LOSS.load(Ordering::SeqCst) {
                    if let Err(e) = sender.try_send((id, scene_response)) {
                        warn!("dropping scene response: renderer channel unavailable ({e})");
                    }
                } else {
                    sender.try_send((id, scene_response)).unwrap();
                }
            }),
            SceneToEngine::IpcMessage(id, ipc_message) => {
                let IpcMessage::Closed = ipc_message else {
                    warn!("ignoring unexpected ipc data message for channel {id}");
                    continue;
                };

                ENGINE_IPC_CONTEXT.with(|ctx| {
                    let mut ctx = ctx.borrow_mut();
                    let ctx = ctx.as_mut().unwrap();

                    if let Some(token) = ctx.ipc_channel_registry.remove(&id) {
                        token.cancel();
                    }
                })
            }
            SceneToEngine::SystemApi(system_command) => {
                SYSTEM_API_SENDER.with(|sender| {
                    let mut sender = sender.borrow_mut();
                    let sender = sender.as_mut().unwrap();

                    let _ = sender.send(system_command);
                });
            }
        }
    }
}

pub fn spawn_scene(
    initial_crdt_store: CrdtStore,
    scene_context: CrdtContext,
    presence_context: u64,
    scene_js: SceneJsFile,
    crdt_component_interfaces: CrdtComponentInterfaces,
    renderer_sender: SceneResponseSender,
    global_update_receiver: tokio::sync::broadcast::Receiver<GlobalCrdtStateUpdate>,
    storage_root: String,
    inspect: bool,
    super_user: Option<tokio::sync::mpsc::UnboundedSender<SystemApi>>,
    scene_origin: bevy::prelude::Vec3,
    // the web relay wakes on the engine's send; the native scene host needs no flag for it
    _wake: dcl_types::SceneWake,
) -> (
    tokio::sync::mpsc::UnboundedSender<RendererResponse>,
    Option<tokio::sync::oneshot::Sender<()>>,
) {
    let is_super = super_user.is_some();
    let id = scene_context.scene_id;

    let (main_sx, thread_rx) = tokio::sync::mpsc::unbounded_channel::<RendererResponse>();

    let ipc_out = NEW_SCENE_SENDER.read_ignore_poison();
    let Some(ipc_out) = ipc_out.as_ref() else {
        error!("scene {id:?} not started: ipc runtime is not initialized");
        return (main_sx, None);
    };

    if let Err(e) = ipc_out.send(NewSceneCommand {
        id: id.0.to_bits(),
        info: NewSceneInfo {
            initial_crdt_store,
            scene_context,
            presence_context,
            scene_js: scene_js.0.to_string(),
            crdt_component_interfaces,
            storage_root,
            inspect,
            is_super,
            scene_origin,
        },
        renderer_channel: thread_rx,
        global_channel: global_update_receiver,
        response_channel: renderer_sender,
        system_api_sender: super_user,
    }) {
        error!("scene {id:?} not started: ipc channel closed ({e})");
    }

    (main_sx, None)
}

/// One message of the bridge is an 8-byte little-endian length and a msgpack body. A message is
/// built in one kept buffer and written at once, and the reader buffers the stream and keeps its
/// decode buffer; with `DCL_IPC_BUFFERED_FRAMES=0` each message is two writes and is read without a
/// stream buffer into a new one. The bytes are the same, so the two ends need not agree.
fn buffered_frames() -> bool {
    static BUFFERED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *BUFFERED.get_or_init(|| std::env::var("DCL_IPC_BUFFERED_FRAMES").map_or(true, |v| v != "0"))
}

const FRAME_HEADER_BYTES: usize = 8;
const READ_BUFFER_BYTES: usize = 32 * 1024;
/// A kept buffer that one large message grew past this is released.
const KEPT_BUFFER_BYTES: usize = 1024 * 1024;

pub struct FrameWriter<W> {
    stream: W,
    buffered: bool,
    frame: Vec<u8>,
}

impl<W: AsyncWrite + Unpin> FrameWriter<W> {
    pub fn new(stream: W) -> Self {
        Self::with_buffering(stream, buffered_frames())
    }

    pub fn with_buffering(stream: W, buffered: bool) -> Self {
        Self {
            stream,
            buffered,
            frame: Vec::new(),
        }
    }

    pub async fn write<T: Serialize>(&mut self, value: &T) -> std::io::Result<()> {
        if !self.buffered {
            let bytes = rmp_encode(value).map_err(std::io::Error::other)?;
            self.stream
                .write_all(&(bytes.len() as u64).to_le_bytes())
                .await?;
            return self.stream.write_all(&bytes).await;
        }
        self.frame.clear();
        self.frame.resize(FRAME_HEADER_BYTES, 0);
        // as `rmp_encode`: positional, or named for the values that need it
        if rmp_serde::encode::write(&mut self.frame, value).is_err() {
            self.frame.truncate(FRAME_HEADER_BYTES);
            rmp_serde::encode::write_named(&mut self.frame, value)
                .map_err(std::io::Error::other)?;
        }
        let len = (self.frame.len() - FRAME_HEADER_BYTES) as u64;
        self.frame[..FRAME_HEADER_BYTES].copy_from_slice(&len.to_le_bytes());
        let result = self.stream.write_all(&self.frame).await;
        if self.frame.capacity() > KEPT_BUFFER_BYTES {
            self.frame = Vec::new();
        }
        result
    }
}

enum FrameSource<R> {
    Direct(R),
    Buffered(tokio::io::BufReader<R>),
}

pub struct FrameReader<R> {
    stream: FrameSource<R>,
    frame: Vec<u8>,
}

impl<R: AsyncRead + Unpin> FrameReader<R> {
    pub fn new(stream: R) -> Self {
        Self::with_buffering(stream, buffered_frames())
    }

    pub fn with_buffering(stream: R, buffered: bool) -> Self {
        Self {
            stream: if buffered {
                FrameSource::Buffered(tokio::io::BufReader::with_capacity(
                    READ_BUFFER_BYTES,
                    stream,
                ))
            } else {
                FrameSource::Direct(stream)
            },
            frame: Vec::new(),
        }
    }

    /// The next message's body; `None` once the stream ends between messages, an error when it
    /// ends inside one.
    pub async fn next(&mut self) -> std::io::Result<Option<&[u8]>> {
        let mut header = [0u8; FRAME_HEADER_BYTES];
        let read = match &mut self.stream {
            FrameSource::Direct(stream) => stream.read_exact(&mut header).await,
            FrameSource::Buffered(stream) => stream.read_exact(&mut header).await,
        };
        if read.is_err() {
            return Ok(None);
        }
        let len = u64::from_le_bytes(header) as usize;
        match &mut self.stream {
            FrameSource::Direct(stream) => {
                self.frame = vec![0u8; len];
                stream.read_exact(&mut self.frame).await?;
            }
            FrameSource::Buffered(stream) => {
                if self.frame.capacity() > KEPT_BUFFER_BYTES.max(len) {
                    self.frame = Vec::new();
                }
                self.frame.resize(len, 0);
                stream.read_exact(&mut self.frame).await?;
            }
        }
        Ok(Some(&self.frame))
    }
}

pub async fn write_msg<W: AsyncWrite + Unpin, T: Serialize>(
    stream: &mut FrameWriter<W>,
    value: &T,
) {
    stream.write(value).await.unwrap();
}

#[cfg(test)]
mod endpoint_tests {
    use super::ipc_socket_name;
    use std::collections::HashSet;

    #[test]
    fn concurrent_runtimes_have_distinct_endpoints() {
        let names = std::thread::scope(|scope| {
            let workers: Vec<_> = (0..16)
                .map(|_| scope.spawn(|| (0..128).map(|_| ipc_socket_name()).collect::<Vec<_>>()))
                .collect();
            workers
                .into_iter()
                .flat_map(|worker| worker.join().unwrap())
                .collect::<HashSet<_>>()
        });
        assert_eq!(names.len(), 16 * 128);
    }
}

#[cfg(test)]
mod frame_tests {
    use super::{FrameReader, FrameWriter, KEPT_BUFFER_BYTES};

    fn run<F: std::future::Future>(future: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
            .block_on(future)
    }

    fn messages() -> Vec<(u64, Vec<u8>)> {
        vec![
            (1, Vec::new()),
            (2, vec![7; 3]),
            (3, (0..=255).cycle().take(100_000).collect()),
            (4, vec![1]),
        ]
    }

    async fn wire(buffered: bool) -> Vec<u8> {
        let mut writer = FrameWriter::with_buffering(Vec::new(), buffered);
        for message in messages() {
            writer.write(&message).await.unwrap();
        }
        writer.stream
    }

    async fn read_all(bytes: &[u8], buffered: bool) -> std::io::Result<Vec<(u64, Vec<u8>)>> {
        let mut reader = FrameReader::with_buffering(bytes, buffered);
        let mut read = Vec::new();
        while let Some(frame) = reader.next().await? {
            read.push(rmp_serde::from_slice(frame).unwrap());
        }
        Ok(read)
    }

    #[test]
    fn buffered_and_unbuffered_writers_put_the_same_bytes_on_the_wire() {
        let (buffered, unbuffered) = run(async { (wire(true).await, wire(false).await) });
        assert_eq!(buffered, unbuffered);
        let first_len = u64::from_le_bytes(buffered[..8].try_into().unwrap());
        assert_eq!(
            first_len as usize,
            rmp_serde::to_vec(&messages()[0]).unwrap().len()
        );
    }

    #[test]
    fn each_reader_reads_what_each_writer_wrote() {
        run(async {
            for written_buffered in [true, false] {
                let bytes = wire(written_buffered).await;
                for read_buffered in [true, false] {
                    assert_eq!(read_all(&bytes, read_buffered).await.unwrap(), messages());
                }
            }
        });
    }

    #[test]
    fn a_stream_that_ends_inside_a_message_is_an_error() {
        run(async {
            let bytes = wire(true).await;
            for buffered in [true, false] {
                // inside the last body
                assert!(read_all(&bytes[..bytes.len() - 1], buffered).await.is_err());
                // inside a length: the stream is taken as ended
                let third = 8 + rmp_serde::to_vec(&messages()[0]).unwrap().len();
                assert_eq!(
                    read_all(&bytes[..third + 4], buffered).await.unwrap(),
                    messages()[..1]
                );
            }
        });
    }

    #[test]
    fn a_large_message_does_not_stay_in_the_kept_buffers() {
        run(async {
            let large = (9u64, vec![5u8; 2 * KEPT_BUFFER_BYTES]);
            let mut writer = FrameWriter::with_buffering(Vec::new(), true);
            writer.write(&large).await.unwrap();
            assert_eq!(writer.frame.capacity(), 0);
            writer.write(&(1u64, vec![1u8])).await.unwrap();
            let bytes = std::mem::take(&mut writer.stream);
            let mut reader = FrameReader::with_buffering(bytes.as_slice(), true);
            assert_eq!(
                reader.next().await.unwrap().unwrap().len() > KEPT_BUFFER_BYTES,
                true
            );
            reader.next().await.unwrap().unwrap();
            assert!(reader.frame.capacity() <= KEPT_BUFFER_BYTES);
        });
    }

    #[test]
    fn a_value_that_needs_field_names_is_written_named() {
        #[derive(serde::Serialize, serde::Deserialize, PartialEq, Debug)]
        struct Flat {
            a: u8,
            #[serde(flatten)]
            rest: std::collections::BTreeMap<String, u8>,
        }
        let value = Flat {
            a: 1,
            rest: [("b".to_owned(), 2)].into(),
        };
        run(async {
            let mut buffered = FrameWriter::with_buffering(Vec::new(), true);
            buffered.write(&value).await.unwrap();
            let mut unbuffered = FrameWriter::with_buffering(Vec::new(), false);
            unbuffered.write(&value).await.unwrap();
            assert_eq!(buffered.stream, unbuffered.stream);
            let mut reader = FrameReader::with_buffering(buffered.stream.as_slice(), true);
            let read: Flat = rmp_serde::from_slice(reader.next().await.unwrap().unwrap()).unwrap();
            assert_eq!(read, value);
        });
    }
}
