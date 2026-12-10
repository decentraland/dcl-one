use bevy::{
    diagnostic::FrameCount,
    prelude::*,
    window::{PrimaryWindow, RawHandleWrapper},
    winit::WinitWindows,
};
use common::latency_probe;
use serde_json::{json, Value};
use std::{
    ffi::c_void,
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU32, Ordering},
    time::{Duration, Instant},
};
use winit::raw_window_handle::RawWindowHandle;

const WM_KEYDOWN: u32 = 0x0100;
const WM_KEYUP: u32 = 0x0101;
const WM_NCDESTROY: u32 = 0x0082;
const W_SCAN_CODE: usize = 0x11;
const SUBCLASS: usize = 0x574b;
const CAPTURE_SECONDS: u64 = 27;
type Hwnd = *mut c_void;
type WindowProc = unsafe extern "system" fn(Hwnd, u32, usize, isize, usize, usize) -> isize;
static FRAME: AtomicU32 = AtomicU32::new(0);

#[link(name = "comctl32")]
extern "system" {
    fn SetWindowSubclass(window: Hwnd, callback: WindowProc, id: usize, data: usize) -> i32;
    fn RemoveWindowSubclass(window: Hwnd, callback: WindowProc, id: usize) -> i32;
    fn DefSubclassProc(window: Hwnd, message: u32, wparam: usize, lparam: isize) -> isize;
}

#[link(name = "kernel32")]
extern "system" {
    fn QueryPerformanceCounter(ticks: *mut i64) -> i32;
    fn QueryPerformanceFrequency(hz: *mut i64) -> i32;
}

#[derive(Resource)]
struct Destination(PathBuf);

#[derive(Default)]
enum Capture {
    #[default]
    Attach,
    Waiting(Instant),
    Recording {
        deadline: Instant,
        start: Value,
    },
    Done,
}

pub(super) fn install(app: &mut App) {
    let Some(path) = std::env::var_os("DCL_NATIVE_W_TRACE") else {
        return;
    };
    app.insert_resource(Destination(path.into()))
        .add_systems(Last, capture);
}

fn qpc() -> i64 {
    let mut ticks = 0;
    assert_ne!(unsafe { QueryPerformanceCounter(&mut ticks) }, 0);
    ticks
}

fn clock_bracket() -> Value {
    let before = qpc();
    let stamp = latency_probe::stamp();
    json!({ "beforeQpc": before, "probeMs": stamp, "afterQpc": qpc() })
}

fn write_atomic(directory: &Path, name: &str, value: &Value) -> std::io::Result<()> {
    let temp = directory.join(format!(".{name}.tmp"));
    fs::write(&temp, value.to_string())?;
    fs::rename(temp, directory.join(name))
}

fn capture(
    destination: Res<Destination>,
    primary: Query<&RawHandleWrapper, With<PrimaryWindow>>,
    // The WinitWindows resource keeps SetWindowSubclass on the window thread.
    _winit: NonSend<WinitWindows>,
    frame: Res<FrameCount>,
    mut state: Local<Capture>,
) {
    FRAME.store(frame.0, Ordering::Relaxed);
    let result = match &mut *state {
        Capture::Attach => {
            let Ok(handle) = primary.single() else {
                return;
            };
            let RawWindowHandle::Win32(handle) = handle.get_window_handle() else {
                return;
            };
            let hwnd = handle.hwnd.get() as Hwnd;
            if unsafe { SetWindowSubclass(hwnd, observe_window, SUBCLASS, 0) } == 0 {
                *state = Capture::Done;
                error!("Could not attach the native keyboard probe to the primary window");
                return;
            }
            *state = Capture::Waiting(Instant::now());
            write_atomic(
                &destination.0,
                "ready.json",
                &json!({ "pid": std::process::id(), "hwnd": hwnd as usize, "captureSeconds": CAPTURE_SECONDS }),
            )
        }
        Capture::Waiting(check_after) if Instant::now() >= *check_after => {
            *check_after = Instant::now() + Duration::from_millis(100);
            if !destination.0.join("arm").is_file() {
                return;
            }
            latency_probe::start();
            let start = clock_bracket();
            let deadline = Instant::now() + Duration::from_secs(CAPTURE_SECONDS);
            write_atomic(&destination.0, "armed.json", &start).map(|()| {
                *state = Capture::Recording { deadline, start };
            })
        }
        Capture::Recording { deadline, start } if Instant::now() >= *deadline => {
            let end = clock_bracket();
            let engine: Value = serde_json::from_str(&latency_probe::stop())
                .expect("latency probe always serializes its records");
            let mut hz = 0;
            assert_ne!(unsafe { QueryPerformanceFrequency(&mut hz) }, 0);
            let bundle = json!({
                "clock": "win_qpc",
                "hz": hz,
                "source": "Win32 primary-window subclass before forwarding to Winit",
                "begin": start,
                "end": end,
                "engine": engine,
            });
            *state = Capture::Done;
            write_atomic(&destination.0, "trace.json", &bundle)
        }
        _ => return,
    };
    if let Err(error) = result {
        latency_probe::stop();
        *state = Capture::Done;
        error!("Could not save native keyboard probe: {error}");
    }
}

unsafe extern "system" fn observe_window(
    window: Hwnd,
    message: u32,
    wparam: usize,
    lparam: isize,
    id: usize,
    _data: usize,
) -> isize {
    let bits = lparam as usize;
    let scan = (bits >> 16) & 0xff;
    let repeated_down = message == WM_KEYDOWN && bits & (1 << 30) != 0;
    if matches!(message, WM_KEYDOWN | WM_KEYUP) && scan == W_SCAN_CODE && !repeated_down {
        latency_probe::mark(
            if message == WM_KEYDOWN {
                "Win32WDown"
            } else {
                "Win32WUp"
            },
            FRAME.load(Ordering::Relaxed),
            0,
            [0.0; 3],
        );
    }
    if message == WM_NCDESTROY {
        // This is the same subclass and window originally registered on this thread.
        unsafe { RemoveWindowSubclass(window, observe_window, id) };
    }
    // Forward the original callback and parameters so Winit handles the message as usual.
    unsafe { DefSubclassProc(window, message, wparam, lparam) }
}
