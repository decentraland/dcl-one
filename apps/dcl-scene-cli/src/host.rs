//! The scene's authoritative server beside a preview. Two things can run it:
//!
//! - the Explorer's headless engine ([`spawn_engine`]): the engine that runs
//!   a deployed scene's server, joined to the preview's LiveKit scene room
//!   under the identity `authoritative-server` the preview's gatekeeper mints
//!   for it. `start` uses it when it has the engine and its LiveKit server
//!   is up, and starts it again when it stops;
//! - a node process running the built scene with `isServer() == true`
//!   ([`spawn_isolate`]), joined to the preview's mini-comms room through the
//!   JSON host door. `start` falls back to it, and `dcl-scene-cli host` runs it
//!   against an ALREADY RUNNING preview.
//!
//! Under both, the scene's `Storage` and `EnvVar` are the preview's own
//! storage routes: the node harness binds them, and the SDK's
//! `@dcl/sdk/server` asks the realm of a preview for them.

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
/// sidecar in the same folder) that `start` runs as the scene's server, or
/// `none` for no engine: the server then runs under node, on the ws-room.
pub const ENGINE_BIN_ENV: &str = "DCL_SCENE_CLI_SERVER_BIN";

/// The engine's exit status for "permanently unavailable here" (EX_CONFIG):
/// not worth another try, the caller runs the server some other way.
pub const ENGINE_UNAVAILABLE: i32 = 78;

/// The LiveKit identity explorers take authoritative scene traffic from.
pub const ENGINE_IDENTITY: &str = "authoritative-server";

/// A running server. Dropping a node isolate closes the stdin lifeline the
/// harness exits on, which covers the hard exit(0) paths that skip
/// kill_on_drop. The engine reads no stdin: dropping it ends its process
/// group, sidecar included.
pub struct Isolate {
    pub child: tokio::process::Child,
    _stdin: Option<tokio::process::ChildStdin>,
    engine: bool,
    started: std::time::Instant,
    ended: bool,
}

impl Isolate {
    /// Whether this is the Explorer's engine, which follows the preview's
    /// reloads itself, and not the node harness, which runs the bundle it
    /// loaded.
    pub fn is_engine(&self) -> bool {
        self.engine
    }

    /// How long ago the server was started.
    pub fn age(&self) -> std::time::Duration {
        self.started.elapsed()
    }

    /// Whether the server's process is still there. An engine that ended is
    /// left unreaped: its process id, which is its group's, stays ours until
    /// [`Isolate::end`] has signalled what the engine left behind.
    pub fn alive(&mut self) -> bool {
        #[cfg(unix)]
        if self.engine {
            return self
                .child
                .id()
                .and_then(|pid| i32::try_from(pid).ok())
                .is_some_and(|pid| !crate::asset_bundles::exited_unreaped(pid));
        }
        matches!(self.child.try_wait(), Ok(None))
    }

    /// Ends the engine and its sidecar, and says how the engine left when
    /// that is known. SIGTERM goes to the engine alone, which leaves its room
    /// and ends its sidecar itself; what is left of the group after
    /// [`KILL_GRACE`](crate::asset_bundles::KILL_GRACE) is killed. An engine
    /// that had already ended costs no wait. Blocks for up to that grace, so
    /// off the runtime's threads unless the preview is exiting.
    pub fn end(&mut self) -> Option<std::process::ExitStatus> {
        if !self.engine || std::mem::replace(&mut self.ended, true) {
            return self.child.try_wait().ok().flatten();
        }
        #[cfg(unix)]
        if let Some(pid) = self.child.id().and_then(|pid| i32::try_from(pid).ok()) {
            use crate::asset_bundles::{
                exited_unreaped, kill_process_group_now, terminate_process,
            };
            if !exited_unreaped(pid) {
                terminate_process(pid);
                let deadline = std::time::Instant::now() + crate::asset_bundles::KILL_GRACE;
                while std::time::Instant::now() < deadline && !exited_unreaped(pid) {
                    std::thread::sleep(std::time::Duration::from_millis(20));
                }
            }
            // Not reaped yet, so the id cannot have gone to another process.
            kill_process_group_now(pid);
            let _ = ENGINE_PGID.compare_exchange(
                pid,
                0,
                std::sync::atomic::Ordering::SeqCst,
                std::sync::atomic::Ordering::SeqCst,
            );
        }
        // Elsewhere there is no group to signal: the sidecar leaves when the
        // engine's end closes the socket between them.
        #[cfg(not(unix))]
        let _ = self.child.start_kill();
        self.child.try_wait().ok().flatten()
    }
}

impl Drop for Isolate {
    fn drop(&mut self) {
        self.end();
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

/// What [`ENGINE_BIN_ENV`] says about the engine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NamedEngine {
    /// Unset: the engine this binary embeds, if any.
    Unset,
    /// `none`: no engine, the server runs under node.
    Off,
    /// An engine that was found and starts.
    Bin(PathBuf),
}

/// The engine [`ENGINE_BIN_ENV`] names, checked: a value that is not an
/// engine that starts is an error, so a typo does not fall back silently.
pub fn named_engine() -> Result<NamedEngine> {
    let Some(named) = std::env::var_os(ENGINE_BIN_ENV).filter(|v| !v.is_empty()) else {
        return Ok(NamedEngine::Unset);
    };
    if named == "none" {
        return Ok(NamedEngine::Off);
    }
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
                "unset {ENGINE_BIN_ENV} to use the engine this binary carries, or set it to `none` \
                 to run the server under node"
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
    Ok(NamedEngine::Bin(bin))
}

/// The engine this binary embeds, unpacked and checked, else none. Asked for
/// only once a scene needs a server: unpacking writes the engine to the
/// temporary folder and the check runs it, which a preview of a scene with no
/// server should not pay for. An embedded engine that cannot start on this
/// machine is said once and the server runs under node. Blocks while it
/// unpacks.
pub fn embedded_engine() -> Option<PathBuf> {
    let bin = crate::server_engine_embed::ensure_extracted()?;
    match engine_starts(&bin) {
        Ok(()) => Some(bin),
        Err(why) => {
            crate::ux::note(format!(
                "the scene's server runs under node: the built-in headless engine does not start on this machine ({why}); \
                 {ENGINE_BIN_ENV} names one that does"
            ));
            None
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

/// The variable the engine takes its scene room from, in place of asking a
/// gatekeeper for it.
pub const ENGINE_ROOM_ENV: &str = "DCL_SCENE_ROOM_ADAPTER";

/// The engine's command line for the scene at `position` of `preview`. Any
/// local account can read a command line, so nothing here is a credential.
fn engine_args(preview: &str, position: &str) -> Vec<String> {
    [
        "--realm",
        preview,
        "--preview",
        "--server-mode",
        "--position",
        position,
    ]
    .map(str::to_string)
    .to_vec()
}

/// The variables an http client reads its proxy from.
const PROXY_ENV: &[&str] = &[
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
];

/// The engine's process, not yet started: see [`spawn_engine`].
fn engine_command(
    bin: &Path,
    root: &Path,
    preview: &str,
    room: &str,
    position: &str,
    direct: bool,
) -> tokio::process::Command {
    let mut command = tokio::process::Command::new(bin);
    command
        .args(engine_args(preview, position))
        .env(ENGINE_ROOM_ENV, room)
        .current_dir(root)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    if direct {
        for name in PROXY_ENV {
            command.env_remove(name);
        }
    }
    command
}

/// Spawns the Explorer's headless engine as the server of the scene at
/// `position` of `preview`, which may still be binding when this returns.
/// `room` is the adapter of its scene room, token and all: it goes to the
/// engine in its environment, which only this user can read, and the engine
/// joins that room without asking anyone. `direct` says that room's LiveKit
/// server is on this machine: the engine then runs without the proxy of the
/// environment, which its LiveKit client would otherwise send that
/// connection through, NO_PROXY or not, and which cannot reach this machine.
///
/// Call it from a thread that lives as long as the preview (a runtime
/// worker, not a blocking-pool thread): on Linux the engine is ended when
/// the thread that started it is.
pub fn spawn_engine(
    bin: &Path,
    root: &Path,
    preview: &str,
    room: &str,
    position: &str,
    direct: bool,
) -> Result<Isolate> {
    let mut command = engine_command(bin, root, preview, room, position, direct);
    // Whoever sets RUST_LOG asked for the engine's own log: it is passed on
    // as the engine wrote it, and the filter below is left out.
    let raw = std::env::var_os("RUST_LOG").is_some();
    if !raw {
        // the scene's console is an info line of this one target
        command.env("RUST_LOG", "warn,scene_runner::renderer_context=info");
    }
    #[cfg(unix)]
    command.process_group(0);
    #[cfg(not(unix))]
    command.kill_on_drop(true);
    // A preview that is killed outright drops nothing and signals nothing.
    crate::livekit_server::die_with_parent(&mut command);
    let mut child = command
        .spawn()
        .with_context(|| format!("spawning {}", bin.display()))?;
    #[cfg(unix)]
    if let Some(pgid) = child.id().and_then(|pid| i32::try_from(pid).ok()) {
        ENGINE_PGID.store(pgid, std::sync::atomic::Ordering::SeqCst);
    }
    if let Some(stdout) = child.stdout.take() {
        tokio::spawn(forward_engine_output(stdout, raw));
    }
    if let Some(stderr) = child.stderr.take() {
        tokio::spawn(forward_engine_output(stderr, raw));
    }
    Ok(Isolate {
        child,
        _stdin: None,
        engine: true,
        started: std::time::Instant::now(),
        ended: false,
    })
}

async fn forward_engine_output(stream: impl tokio::io::AsyncRead + Unpin, raw: bool) {
    let mut lines = BufReader::new(stream).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        match engine_line(&line) {
            EngineLine::Drop if raw && !line.trim().is_empty() => crate::ux::say(&line),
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

/// Engine warnings that say nothing about the scene: it renders nothing, and
/// as a server it has no player whose mute list or presence to fetch. The
/// engine's wording is not a contract: a line that stops matching is shown,
/// not lost, and RUST_LOG shows them all.
const ENGINE_NOISE: &[&str] = &[
    "nearby mutes:",
    "pulse: resolve",
    "pulse: failed",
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
        started: std::time::Instant::now(),
        ended: false,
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
    fn the_engine_is_given_its_room_in_its_environment_not_on_its_command_line() {
        let room = "livekit:ws://127.0.0.1:7880?access_token=eyJ.s3cret";
        let command = engine_command(
            Path::new("/opt/engine/headless"),
            Path::new("."),
            "http://127.0.0.1:8000",
            room,
            "52,-68",
            true,
        );
        let command = command.as_std();
        let args: Vec<_> = command.get_args().map(|a| a.to_string_lossy()).collect();
        assert_eq!(
            args,
            [
                "--realm",
                "http://127.0.0.1:8000",
                "--preview",
                "--server-mode",
                "--position",
                "52,-68",
            ]
        );
        let envs: Vec<_> = command.get_envs().collect();
        assert!(envs.contains(&(
            std::ffi::OsStr::new(ENGINE_ROOM_ENV),
            Some(std::ffi::OsStr::new(room))
        )));
        assert!(
            envs.contains(&(std::ffi::OsStr::new("HTTPS_PROXY"), None)),
            "an engine beside its LiveKit server runs without the proxy"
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
        assert_eq!(
            engine_line("thread 'main' panicked"),
            say("thread 'main' panicked")
        );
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
