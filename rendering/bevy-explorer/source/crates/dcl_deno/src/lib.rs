pub mod js;

use common::sync::MutexExt;
use std::{
    panic::{self, AssertUnwindSafe},
    sync::Mutex,
};

use bevy::{log::error, platform::collections::HashMap};
use common::structs::GlobalCrdtStateUpdate;
use deno_core::v8::IsolateHandle;
use once_cell::sync::Lazy;
use system_bridge::SystemApi;
use tokio::sync::mpsc::UnboundedSender;

use common::structs::SceneJsFile;

use dcl_js::KillFlag;
use dcl_types::{
    interface::{crdt_context::CrdtContext, CrdtComponentInterfaces, CrdtStore},
    RendererResponse, SceneId, SceneResponseSender,
};

use crate::js::scene_thread;

pub(crate) static VM_HANDLES: Lazy<Mutex<HashMap<SceneId, (IsolateHandle, KillFlag)>>> =
    Lazy::new(Default::default);

/// interrupt the scene's isolate even if it is stuck in a JS loop, so the scene
/// thread unwinds and exits. no-op if the scene thread has already exited, or
/// for a worker blocked inside a rust op (the termination takes effect when
/// control returns to JS). the kill flag must be set as well as terminating:
/// v8's termination request is consumed once the stack unwinds, and the scene
/// loop doesn't exit on uncaught errors, so without the flag a deterministic
/// wedge would just re-enter its loop on the next tick.
pub fn terminate_scene(scene_id: SceneId) {
    if let Some((handle, kill_flag)) = VM_HANDLES.lock_ignore_poison().get(&scene_id) {
        bevy::log::warn!("[{scene_id:?}] scene thread still running after kill; force-terminating");
        kill_flag.kill();
        handle.terminate_execution();
    }
}

/// Space-separated V8 flags applied before the platform starts; the headless server sets it for
/// its JS sidecar, which inherits its environment.
pub const SCENE_V8_FLAGS_ENV: &str = "DCL_SCENE_V8_FLAGS";

/// must be called from main thread on linux before any isolates are created
pub fn init_runtime() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    configure_native_allocator();
    if let Ok(flags) = std::env::var(SCENE_V8_FLAGS_ENV) {
        // the first entry stands for the program name
        let args = std::iter::once(String::new())
            .chain(flags.split_whitespace().map(str::to_owned))
            .collect();
        let unknown = deno_core::v8_set_flags(args);
        if unknown.len() > 1 {
            bevy::log::warn!(
                "unrecognised V8 flags in {SCENE_V8_FLAGS_ENV}: {:?}",
                &unknown[1..]
            );
        }
    }
    // V8's background threads (GC helpers, compile tasks); 0 or unset = V8's default
    let threads = std::env::var(SCENE_V8_PLATFORM_THREADS_ENV)
        .ok()
        .and_then(|v| v.parse::<u32>().ok())
        .filter(|n| *n > 0);
    deno_core::JsRuntime::init_platform(
        threads.map(|n| deno_core::v8::new_default_platform(n, false).make_shared()),
    );
}

/// Cap on glibc malloc arenas, which hold V8's native allocations; the headless server sets it
/// for its JS sidecar. Unset or 0 = glibc's own cap, 8 per core.
pub const SCENE_MALLOC_ARENAS_ENV: &str = "DCL_SCENE_MALLOC_ARENAS";

/// Seconds between returning freed native memory to the OS; the headless server sets it for its
/// JS sidecar. Unset or 0 = never.
pub const SCENE_MALLOC_TRIM_SECS_ENV: &str = "DCL_SCENE_MALLOC_TRIM_SECS";

/// V8 allocates its native memory with glibc malloc, whatever the Rust allocator is. What a
/// scene frees stays in its arena as free pages until `malloc_trim` returns them; an arena whose
/// thread exited is reused by the next thread.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn configure_native_allocator() {
    let number = |name: &str| {
        std::env::var(name)
            .ok()
            .and_then(|v| v.parse::<u32>().ok())
            .filter(|n| *n > 0)
    };
    if let Some(arenas) = number(SCENE_MALLOC_ARENAS_ENV) {
        // SAFETY: mallopt takes integers; called before V8 starts any thread
        if unsafe {
            libc::mallopt(
                libc::M_ARENA_MAX,
                libc::c_int::try_from(arenas).unwrap_or(libc::c_int::MAX),
            )
        } != 1
        {
            bevy::log::warn!("could not limit malloc arenas to {arenas}");
        }
    }
    if let Some(secs) = number(SCENE_MALLOC_TRIM_SECS_ENV) {
        let interval = std::time::Duration::from_secs(u64::from(secs));
        let spawned = std::thread::Builder::new()
            .name("malloc-trim".into())
            .stack_size(64 * 1024)
            .spawn(move || loop {
                std::thread::sleep(interval);
                // SAFETY: malloc_trim only returns free pages of the allocator's own arenas
                unsafe { libc::malloc_trim(0) };
            });
        if let Err(e) = spawned {
            bevy::log::warn!("could not start the malloc trim thread: {e}");
        }
    }
}

/// `1`: a scene's source is dropped once loaded; the headless server sets it for its sidecar.
pub const SCENE_DROP_SOURCE_ENV: &str = "DCL_SCENE_DROP_SOURCE";

/// Per-scene V8 heap cap in MiB; the headless server's `--scene-heap-mb` sets it.
pub const SCENE_HEAP_MB_ENV: &str = "DCL_SCENE_HEAP_MB";

/// Background threads for the V8 platform; the headless server sets it for its JS sidecar.
pub const SCENE_V8_PLATFORM_THREADS_ENV: &str = "DCL_SCENE_V8_PLATFORM_THREADS";

/// The test harness runs each test on its own thread. V8's default platform lets an isolate run
/// only on the thread that started V8 and on that thread's children, so on a host with memory
/// protection keys the second test that builds a runtime stops the process. The tests start V8
/// with the unprotected platform, which has no such rule.
#[cfg(test)]
pub(crate) fn test_platform() {
    static INIT: std::sync::Once = std::sync::Once::new();
    INIT.call_once(|| {
        deno_core::JsRuntime::init_platform(Some(
            deno_core::v8::new_unprotected_default_platform(0, false).make_shared(),
        ));
    });
}

pub fn spawn_scene(
    initial_crdt_store: CrdtStore,
    scene_context: CrdtContext,
    scene_js: SceneJsFile,
    crdt_component_interfaces: CrdtComponentInterfaces,
    renderer_sender: SceneResponseSender,
    global_update_receiver: tokio::sync::broadcast::Receiver<GlobalCrdtStateUpdate>,
    storage_root: String,
    inspect: bool,
    super_user: Option<tokio::sync::mpsc::UnboundedSender<SystemApi>>,
    scene_origin: bevy::prelude::Vec3,
) -> UnboundedSender<RendererResponse> {
    let id = scene_context.scene_id;
    let (main_sx, thread_rx) = tokio::sync::mpsc::unbounded_channel::<RendererResponse>();

    std::thread::Builder::new()
        .name(format!("scene thread {:?}", id.0))
        .stack_size(8388608)
        .spawn(move || {
            let thread_result = panic::catch_unwind(AssertUnwindSafe(|| {
                scene_thread(
                    initial_crdt_store,
                    scene_context,
                    storage_root,
                    scene_js,
                    crdt_component_interfaces,
                    renderer_sender,
                    thread_rx,
                    global_update_receiver,
                    inspect,
                    super_user,
                    scene_origin,
                )
            }));

            if let Err(e) = thread_result {
                error!("[{id:?}] caught scene thread panic: {e:?}");
            }

            VM_HANDLES.lock_ignore_poison().remove(&id);
        })
        .unwrap();

    main_sx
}
