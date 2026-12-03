//! The scene's authoritative server beside a preview. Two things can run it:
//!
//! - the Explorer's headless engine ([`spawn_engine`]): the engine that runs
//!   a deployed scene's server, joined to the preview's LiveKit scene room
//!   under the identity `authoritative-server` the preview's gatekeeper mints
//!   for it. `start` uses it when it has the engine and a LiveKit server;
//! - a node process running the built scene with `isServer() == true`
//!   ([`spawn_isolate`]), joined to the preview's mini-comms room through the
//!   JSON host door. `start` falls back to it, and `dcl-scene-cli host` runs it
//!   against an ALREADY RUNNING preview.

use crate::scene::Project;
use crate::ux::{TrySteps, UserError};
use anyhow::{Context, Result};
use std::path::{Path, PathBuf};
use tokio::io::{AsyncBufReadExt, BufReader};

const HOST_TEMPLATE: &str = include_str!("templates/host-runtime.mjs");
const HOST_STORAGE_TEMPLATE: &str = include_str!("templates/host-storage.mjs");

pub struct HostOptions {
    pub dir: PathBuf,
    pub preview: String,
    pub room: String,
}

/// Names the Explorer's headless engine (`headless`, with its `dcl_deno_ipc`
/// sidecar in the same folder) that `start` runs as the scene's server.
pub const ENGINE_BIN_ENV: &str = "DCL_SCENE_CLI_SERVER_BIN";

/// The LiveKit identity explorers take authoritative scene traffic from.
pub const ENGINE_IDENTITY: &str = "authoritative-server";

/// A running server. Dropping a node isolate closes the stdin lifeline the
/// harness exits on, which covers the hard exit(0) paths that skip
/// kill_on_drop. The engine reads no stdin: dropping it signals its process
/// group, sidecar included.
pub struct Isolate {
    pub child: tokio::process::Child,
    _stdin: Option<tokio::process::ChildStdin>,
    engine: bool,
}

impl Isolate {
    /// Whether this is the Explorer's engine, which follows the preview's
    /// reloads itself, and not the node harness, which runs the bundle it
    /// loaded.
    pub fn is_engine(&self) -> bool {
        self.engine
    }
}

impl Drop for Isolate {
    fn drop(&mut self) {
        if !self.engine {
            return;
        }
        #[cfg(unix)]
        if let Some(pgid) = self.child.id().and_then(|pid| i32::try_from(pid).ok()) {
            // SIGTERM to the engine alone: it leaves its room and ends its
            // sidecar itself. Waited for here, not on a thread: the preview
            // may be exiting, and the group must not outlive it.
            crate::asset_bundles::terminate_process(pgid);
            let deadline = std::time::Instant::now() + crate::asset_bundles::KILL_GRACE;
            while std::time::Instant::now() < deadline
                && matches!(self.child.try_wait(), Ok(None))
            {
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            crate::asset_bundles::kill_process_group_now(pgid);
            let _ = ENGINE_PGID.compare_exchange(
                pgid,
                0,
                std::sync::atomic::Ordering::SeqCst,
                std::sync::atomic::Ordering::SeqCst,
            );
        }
        #[cfg(not(unix))]
        let _ = self.child.start_kill();
    }
}

/// The process group of the running engine, for the exits that drop nothing.
#[cfg(unix)]
static ENGINE_PGID: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(0);

/// Ends the engine and its sidecar on the way out of the process.
pub fn kill_engine_group() {
    #[cfg(unix)]
    crate::asset_bundles::kill_process_group(
        ENGINE_PGID.swap(0, std::sync::atomic::Ordering::SeqCst),
    );
}

/// The engine `start` runs as the scene's server: the executable
/// [`ENGINE_BIN_ENV`] names, else the one this binary embeds, else none. A
/// named value that is not an engine that starts is an error, so a typo does
/// not fall back silently; an embedded engine that cannot start on this
/// machine is said once and the server runs under node.
pub fn engine_bin() -> Result<Option<PathBuf>> {
    if let Some(named) = std::env::var_os(ENGINE_BIN_ENV).filter(|v| !v.is_empty()) {
        let bin = PathBuf::from(named);
        let sidecar = bin.with_file_name(if cfg!(windows) {
            "dcl_deno_ipc.exe"
        } else {
            "dcl_deno_ipc"
        });
        let refused = |why: String| {
            UserError::new(
                format!(
                    "{ENGINE_BIN_ENV}={} is not a headless engine that runs here",
                    bin.display()
                ),
                TrySteps::one(format!(
                    "point it at the `headless` executable; `{}` must be in the same folder",
                    sidecar.file_name().unwrap_or_default().to_string_lossy()
                ))
                .and(format!(
                    "unset {ENGINE_BIN_ENV} to use the engine this binary carries, or node"
                )),
            )
            .caused_by(anyhow::anyhow!(why))
        };
        if !bin.is_file() || !sidecar.is_file() {
            return Err(refused("the engine or its sidecar is not a file".to_string()).into());
        }
        if let Err(why) = engine_starts(&bin) {
            return Err(refused(why).into());
        }
        return Ok(Some(bin));
    }
    let Some(bin) = crate::server_engine_embed::ensure_extracted() else {
        return Ok(None);
    };
    match engine_starts(&bin) {
        Ok(()) => Ok(Some(bin)),
        Err(why) => {
            crate::ux::note(format!(
                "the scene's server runs under node: the built-in headless engine does not start on this machine ({why}); \
                 {ENGINE_BIN_ENV} names one that does"
            ));
            Ok(None)
        }
    }
}

/// Whether `bin` loads and answers `--help`: a missing loader or shared
/// library (the engine links the audio and graphics stack even headless)
/// fails here, at startup, and not as a server that never joins.
fn engine_starts(bin: &Path) -> std::result::Result<(), String> {
    let output = std::process::Command::new(bin)
        .arg("--help")
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(|e| e.to_string())?;
    if output.status.success() {
        return Ok(());
    }
    let said = String::from_utf8_lossy(&output.stderr);
    Err(said
        .lines()
        .find(|line| !line.trim().is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| output.status.to_string()))
}

/// The engine's command line for the scene at `position` of `preview`, whose
/// server-room gatekeeper is `gatekeeper`.
fn engine_args(preview: &str, gatekeeper: &str, position: &str) -> Vec<String> {
    [
        "--realm",
        preview,
        "--preview",
        "--server-mode",
        "--position",
        position,
        "--preview-gatekeeper",
        gatekeeper,
    ]
    .map(str::to_string)
    .to_vec()
}

/// Spawns the Explorer's headless engine as the server of the scene at
/// `position`. It asks `gatekeeper` for its scene room, so the preview may
/// still be binding when this returns.
pub fn spawn_engine(
    bin: &Path,
    root: &Path,
    preview: &str,
    gatekeeper: &str,
    position: &str,
) -> Result<Isolate> {
    let mut command = tokio::process::Command::new(bin);
    command
        .args(engine_args(preview, gatekeeper, position))
        .current_dir(root)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    if std::env::var_os("RUST_LOG").is_none() {
        // the scene's console is an info line of this one target
        command.env("RUST_LOG", "warn,scene_runner::renderer_context=info");
    }
    #[cfg(unix)]
    command.process_group(0);
    #[cfg(not(unix))]
    command.kill_on_drop(true);
    let mut child = command
        .spawn()
        .with_context(|| format!("spawning {}", bin.display()))?;
    #[cfg(unix)]
    if let Some(pgid) = child.id().and_then(|pid| i32::try_from(pid).ok()) {
        ENGINE_PGID.store(pgid, std::sync::atomic::Ordering::SeqCst);
    }
    if let Some(stdout) = child.stdout.take() {
        tokio::spawn(forward_engine_output(stdout));
    }
    if let Some(stderr) = child.stderr.take() {
        tokio::spawn(forward_engine_output(stderr));
    }
    Ok(Isolate {
        child,
        _stdin: None,
        engine: true,
    })
}

async fn forward_engine_output(stream: impl tokio::io::AsyncRead + Unpin) {
    let mut lines = BufReader::new(stream).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        match engine_line(&line) {
            EngineLine::Drop => {}
            EngineLine::Status(message) => {
                crate::ux::note_clocked(format!("◉ multiplayer: {message}"));
            }
            EngineLine::Say(message) => crate::ux::say(&message),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum EngineLine {
    Drop,
    Status(String),
    Say(String),
}

/// Engine warnings that say nothing about the scene: it renders nothing.
const ENGINE_NOISE: &[&str] = &[
    "failed to process gltf",
    "Path not found: $ipfs",
    "bevy_render feature is enabled but RenderApp was not detected",
    "Could not find an asset loader matching:",
    "pending ...",
    "pulse: no realm name yet",
    "scene_ipc_out exit on",
];

/// What one line of the engine's output is to the person running `start`: its
/// own `[headless]` lines are status, a `renderer_context` line is the scene's
/// console, and what is left is a warning or an error of the engine.
fn engine_line(raw: &str) -> EngineLine {
    let line = strip_ansi(raw);
    let line = line.trim_end();
    if line.trim().is_empty() {
        return EngineLine::Drop;
    }
    if let Some(own) = line.strip_prefix("[headless] ") {
        return if own.starts_with("alive:")
            || own.starts_with("realm=")
            || own.starts_with("guest address:")
        {
            EngineLine::Drop
        } else if own.ends_with("first tick reached") {
            EngineLine::Status("server running (headless engine)".to_string())
        } else {
            EngineLine::Say(own.to_string())
        };
    }
    let Some((level, target, message)) = tracing_line(line) else {
        return EngineLine::Say(line.to_string());
    };
    if ENGINE_NOISE.iter().any(|noise| message.starts_with(noise)) {
        return EngineLine::Drop;
    }
    if target == "scene_runner::renderer_context"
        // `[[x, y] seconds] LOG said`
        && let Some((_, said)) = message
            .strip_prefix("[[")
            .and_then(|rest| rest.split_once("] "))
            .and_then(|(_, rest)| rest.split_once("] "))
    {
        let said = ["LOG ", "WARN ", "ERROR ", "DEBUG "]
            .iter()
            .find_map(|tag| said.strip_prefix(tag))
            .unwrap_or(said);
        return EngineLine::Say(said.to_string());
    }
    match level {
        "WARN" | "ERROR" => EngineLine::Say(format!("[server] {level} {message}")),
        _ => EngineLine::Drop,
    }
}

/// `<timestamp>Z  LEVEL target: message`, the engine's log line.
fn tracing_line(line: &str) -> Option<(&str, &str, &str)> {
    let (stamp, rest) = line.split_once(char::is_whitespace)?;
    if !stamp.ends_with('Z') || !stamp.starts_with(|c: char| c.is_ascii_digit()) {
        return None;
    }
    let (level, rest) = rest.trim_start().split_once(' ')?;
    if !matches!(level, "TRACE" | "DEBUG" | "INFO" | "WARN" | "ERROR") {
        return None;
    }
    let (target, message) = rest.split_once(": ")?;
    Some((level, target, message))
}

fn strip_ansi(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut chars = line.chars();
    while let Some(c) = chars.next() {
        if c != '\u{1b}' {
            out.push(c);
            continue;
        }
        // CSI: ESC [ parameters, ended by a letter
        if chars.next() == Some('[') {
            for c in chars.by_ref() {
                if c.is_ascii_alphabetic() {
                    break;
                }
            }
        }
    }
    out
}

/// Spawns the built scene's server isolate; the harness reconnects until the
/// door answers, so the preview may still be binding when this returns.
pub fn spawn_isolate(root: &Path, preview: &str, room: &str) -> Result<Isolate> {
    let node = crate::build::require_node(
        "the authoritative-server isolate",
        "the host runs the scene under node",
    )?;
    crate::scene::write_driver(root, "host-storage.mjs", HOST_STORAGE_TEMPLATE)?;
    let harness = crate::scene::write_driver(root, "host-runtime.mjs", HOST_TEMPLATE)?;
    let mut child = tokio::process::Command::new(&node)
        .arg(&harness)
        .arg(root)
        .arg(door_url(preview, room))
        .current_dir(root)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .with_context(|| format!("spawning {}", node.display()))?;
    let stdin = child.stdin.take();
    let stdout = child.stdout.take().context("opening host isolate output")?;
    tokio::spawn(forward_output(stdout));
    Ok(Isolate {
        child,
        _stdin: stdin,
        engine: false,
    })
}

/// The host is a Node child, but its lifecycle events belong to the SDK's
/// watch session.  Route its marked output through the same clock and gutter
/// as rebuilds so a multiplayer preview reads as one transcript.
async fn forward_output(stdout: tokio::process::ChildStdout) {
    let mut lines = BufReader::new(stdout).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        if let Some(message) = line.strip_prefix("DCL_ONE_MULTIPLAYER:status:") {
            crate::ux::note_clocked(format!("◉ multiplayer: {message}"));
        } else if let Some(message) = line.strip_prefix("DCL_ONE_MULTIPLAYER:detail:") {
            crate::ux::note_arrow(message);
        } else {
            crate::ux::say(&line);
        }
    }
}

fn door_url(preview: &str, room: &str) -> String {
    let base = preview.trim_end_matches('/');
    let ws = if let Some(rest) = base.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = base.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        format!("ws://{base}")
    };
    format!("{ws}/mini-comms/{room}/host")
}

pub async fn host(opts: &HostOptions) -> Result<()> {
    let project = Project::load(&opts.dir)?;
    let main = project
        .scene_json
        .get("main")
        .and_then(|m| m.as_str())
        .unwrap_or("bin/index.js");
    if !project.root.join(main).is_file() {
        return Err(UserError::new(
            format!("the scene is not built ({main} is missing)"),
            TrySteps::one("dcl-scene-cli build"),
        )
        .into());
    }
    if project
        .scene_json
        .get("authoritativeMultiplayer")
        .and_then(|v| v.as_bool())
        != Some(true)
    {
        crate::ux::note(
            "scene.json has no \"authoritativeMultiplayer\": true -- hosting anyway, but \
             clients will not look for a server",
        );
    }
    let url = door_url(&opts.preview, &opts.room);
    crate::ux::note_arrow(format!("hosting {main} against {url}"));
    crate::ux::note(format!(
        "storage: served by the preview at {} from its .dcl-one/{}",
        opts.preview.trim_end_matches('/'),
        crate::storage::DB_FILE
    ));
    let mut isolate = spawn_isolate(&project.root, &opts.preview, &opts.room)?;
    let status = isolate
        .child
        .wait()
        .await
        .context("waiting on the host isolate")?;
    if !status.success() {
        return Err(UserError::new(
            format!("the host isolate exited with {status}"),
            TrySteps::one("read the [multiplayer] lines above")
                .and("is the preview running? dcl-scene-cli start serves the room door"),
        )
        .into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_engine_serves_the_preview_through_its_own_gatekeeper() {
        assert_eq!(
            engine_args(
                "http://127.0.0.1:8000",
                "http://127.0.0.1:8000/server-room/s3cret",
                "52,-68"
            ),
            [
                "--realm",
                "http://127.0.0.1:8000",
                "--preview",
                "--server-mode",
                "--position",
                "52,-68",
                "--preview-gatekeeper",
                "http://127.0.0.1:8000/server-room/s3cret",
            ]
        );
    }

    #[test]
    fn engine_output_becomes_status_scene_console_and_warnings() {
        let say = |s: &str| EngineLine::Say(s.to_string());
        assert_eq!(
            engine_line("[headless] alive: 1 scene(s), max_tick=136, t=5s, frames=149"),
            EngineLine::Drop
        );
        assert_eq!(
            engine_line("[headless] realm=http://127.0.0.1:8000 location=[0, 0] preview=true"),
            EngineLine::Drop
        );
        assert_eq!(
            engine_line("[headless] 1 scene(s) live, first tick reached"),
            EngineLine::Status("server running (headless engine)".to_string())
        );
        assert_eq!(
            engine_line(
                "2026-12-02T23:15:55.262876Z  INFO scene_runner::renderer_context: [[0, 0] 0.23] LOG \"up\" 0"
            ),
            say("\"up\" 0")
        );
        assert_eq!(
            engine_line(
                "\u{1b}[2m2026-12-02T23:15:55.320912Z\u{1b}[0m \u{1b}[33m WARN\u{1b}[0m comms::room_connection: room admission failed kind=Transient"
            ),
            say("[server] WARN room admission failed kind=Transient")
        );
        assert_eq!(
            engine_line(
                "2026-12-02T23:15:54.563424Z  WARN bevy_gizmos: bevy_render feature is enabled but RenderApp was not detected. Are you sure?"
            ),
            EngineLine::Drop
        );
        assert_eq!(
            engine_line("2026-12-02T23:15:54.489300Z  INFO ipfs: remote server: Some(\"x\")"),
            EngineLine::Drop
        );
        assert_eq!(
            engine_line("2026-12-02T23:31:12.1Z ERROR scene_runner::initialize_scene: pending ..."),
            EngineLine::Drop
        );
        assert_eq!(
            engine_line("[headless] guest address: 0x22d758b086e5a756fbcdad9eb6cd9d960282b186"),
            EngineLine::Drop
        );
        assert_eq!(engine_line("thread 'main' panicked"), say("thread 'main' panicked"));
        assert_eq!(engine_line("   "), EngineLine::Drop);
    }

    #[test]
    fn door_url_swaps_scheme_and_appends_the_host_path() {
        assert_eq!(
            door_url("http://127.0.0.1:8001", "room-1"),
            "ws://127.0.0.1:8001/mini-comms/room-1/host"
        );
        assert_eq!(
            door_url("https://tunnel.example/t/abc/", "room-1"),
            "wss://tunnel.example/t/abc/mini-comms/room-1/host"
        );
        assert_eq!(
            door_url("127.0.0.1:8000", "r"),
            "ws://127.0.0.1:8000/mini-comms/r/host"
        );
    }
}
