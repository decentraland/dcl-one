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

/// must be called from main thread on linux before any isolates are created. On linux-gnu it
/// also starts the scene host's malloc trim thread when `DCL_SCENE_MALLOC_TRIM_SECS` asks for one.
pub fn init_runtime() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    trim_native_allocator();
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
    deno_core::JsRuntime::init_platform(None);
}

/// Seconds between returning the scene host's freed native memory to the OS; the headless server
/// sets it for its JS sidecar. Unset or 0 = never. The arena limit beside it is glibc's own
/// `MALLOC_ARENA_MAX`.
pub const SCENE_MALLOC_TRIM_SECS_ENV: &str = "DCL_SCENE_MALLOC_TRIM_SECS";

/// V8 allocates its native memory with glibc malloc, whatever the Rust allocator is. What a
/// scene frees stays in its arena as free pages until `malloc_trim` returns them; an arena whose
/// thread exited is reused by the next thread.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn trim_native_allocator() {
    let setting = std::env::var(SCENE_MALLOC_TRIM_SECS_ENV).ok();
    let interval = match malloc_trim_interval(setting.as_deref()) {
        Ok(interval) => interval,
        Err(_) => {
            bevy::log::warn!(
                "{SCENE_MALLOC_TRIM_SECS_ENV} is not a whole number of seconds: {setting:?}; no trim"
            );
            None
        }
    };
    if let Some(interval) = interval {
        if let Err(e) = start_malloc_trim(interval) {
            bevy::log::warn!("could not start the malloc trim thread: {e}");
        }
    }
}

/// The scene host's trim interval for `setting`, the value of [`SCENE_MALLOC_TRIM_SECS_ENV`]:
/// none when it is absent or 0, and an error when it is not a whole number of seconds.
#[cfg(any(test, all(target_os = "linux", target_env = "gnu")))]
fn malloc_trim_interval(
    setting: Option<&str>,
) -> Result<Option<std::time::Duration>, std::num::ParseIntError> {
    let Some(setting) = setting else {
        return Ok(None);
    };
    let secs = setting.trim().parse::<u64>()?;
    Ok((secs > 0).then(|| std::time::Duration::from_secs(secs)))
}

/// Starts a thread that returns glibc malloc's freed memory to the OS every `interval`: freed
/// memory stays in its arena until `malloc_trim`. The headless engine and the scene host both
/// trim with it.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
pub fn start_malloc_trim(interval: std::time::Duration) -> std::io::Result<()> {
    std::thread::Builder::new()
        .name("malloc-trim".into())
        .stack_size(64 * 1024)
        .spawn(move || loop {
            std::thread::sleep(interval);
            // SAFETY: malloc_trim only returns free pages of the allocator's own arenas
            unsafe { libc::malloc_trim(0) };
        })
        .map(drop)
}

/// `1`: a scene's source is dropped once loaded; the headless server sets it for its sidecar.
pub const SCENE_DROP_SOURCE_ENV: &str = "DCL_SCENE_DROP_SOURCE";

/// Per-scene V8 heap cap in MiB; the headless server's `--scene-heap-mb` sets it.
pub const SCENE_HEAP_MB_ENV: &str = "DCL_SCENE_HEAP_MB";

/// The smallest per-scene heap cap, in MiB: the flag refuses less, and a lower value of the
/// variable is raised to it.
pub const MIN_SCENE_HEAP_MB: usize = 16;

/// The largest per-scene heap cap, in MiB: the flag refuses more, and a higher value of the
/// variable is lowered to it.
pub const MAX_SCENE_HEAP_MB: usize = 4096;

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

#[cfg(test)]
mod malloc_trim_tests {
    use super::malloc_trim_interval;
    use std::time::Duration;

    // absent or 0 means no trim; a value that is not a whole number of seconds is an error, which
    // the scene host reports
    #[test]
    fn the_trim_interval_is_a_whole_number_of_seconds() {
        assert_eq!(malloc_trim_interval(None), Ok(None));
        assert_eq!(malloc_trim_interval(Some("0")), Ok(None));
        assert_eq!(
            malloc_trim_interval(Some("10")),
            Ok(Some(Duration::from_secs(10)))
        );
        for bad in ["10s", "", "-1", "1.5"] {
            assert!(malloc_trim_interval(Some(bad)).is_err(), "{bad:?}");
        }
    }
}
