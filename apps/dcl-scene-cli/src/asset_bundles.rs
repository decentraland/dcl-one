use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const READY_TIMEOUT: Duration = Duration::from_secs(15);
const READY_POLL_INTERVAL: Duration = Duration::from_millis(250);
const INSTALL_HINT: &str =
    "ABGEN_BIN overrides the embedded copy; --no-asset-bundles silences this";

fn env_or(name: &str, default: String) -> String {
    match std::env::var(name) {
        Ok(v) if !v.is_empty() => v,
        _ => default,
    }
}

fn free_port() -> Option<u16> {
    let l = std::net::TcpListener::bind(("127.0.0.1", 0)).ok()?;
    Some(l.local_addr().ok()?.port())
}

/// The sidecar's registered port (ports.toml :5175), a debuggability nicety:
/// the preview proxies to whichever port was actually bound. Never 5147 — the
/// dedicated stack abgen owns that (deploy/PORTS.md) and a sidecar preferring
/// it races the stack unit for the bind on every restart.
const SIDECAR_PREFERRED_PORT: u16 = 5175;

/// The port of the sidecar: the preferred one when nothing listens on it, by
/// the probe the preview and livekit-server use
/// ([`crate::netinfo::tcp_port_free`]) on the loopback address, the one abgen
/// is told to bind; else any free one. The probe can wait: `start` asks on a
/// blocking thread.
pub fn sidecar_port() -> Option<u16> {
    let loopback = std::net::Ipv4Addr::LOCALHOST.into();
    match crate::netinfo::tcp_port_free(loopback, SIDECAR_PREFERRED_PORT) {
        Ok(()) => Some(SIDECAR_PREFERRED_PORT),
        Err(_) => free_port(),
    }
}

/// Where abgen looks for an already-converted bundle (ABGEN_UPSTREAM_AB_CDN
/// overrides). Must never be the sidecar's own address: every miss re-entered
/// the same server until "Too many open files (os error 24)".
const UPSTREAM_AB_CDN: &str = "https://ab-cdn.interconnected.online";

/// Empty is abgen's own "no read-through" (`abcdn/config.rs` filters an empty
/// value out), so disabling needs no sentinel of ours.
fn upstream_ab_cdn_for(port: u16) -> String {
    let url = env_or("ABGEN_UPSTREAM_AB_CDN", UPSTREAM_AB_CDN.to_string());
    if !points_at_port(&url, port) {
        return url;
    }
    crate::ux::note_stderr(format!(
        "ignoring ABGEN_UPSTREAM_AB_CDN={url}: that is this asset-bundle sidecar's own address, \
         so every lookup would re-enter it until the process runs out of file descriptors. \
         Converting locally instead."
    ));
    String::new()
}

fn points_at_port(url: &str, port: u16) -> bool {
    url.trim()
        .trim_end_matches('/')
        .rsplit_once(':')
        .is_some_and(|(host, p)| {
            p == port.to_string()
                && matches!(
                    host,
                    "http://127.0.0.1" | "http://localhost" | "http://0.0.0.0" | "http://[::1]"
                )
        })
}

fn host_platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "mac"
    } else {
        "windows"
    }
}

fn three_quarter_cpus() -> usize {
    let n = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    (n * 3).div_ceil(4).max(1)
}

use crate::exec_file::{Source, Tool};

/// The variable that names another abgen.
const NAMED: &str = "ABGEN_BIN";

/// The abgen `start` runs, or None for a preview without asset bundles: the
/// one `ABGEN_BIN` names, else the embedded one, else (a build that embeds
/// none) the one on PATH ([`crate::exec_file::pick`]); with none of them one
/// line says so. An embedded abgen that cannot be unpacked anywhere does not
/// stop the preview: the abgen on PATH runs in its place, or none, and one
/// line says which and why ([`crate::private_cache::stand_in`]).
pub fn resolve_bin() -> Option<Tool> {
    let picked = crate::exec_file::pick(
        NAMED,
        std::env::var(NAMED).ok(),
        crate::abgen_embed::ensure_extracted,
        || crate::exec_file::on_path("abgen"),
        || crate::ux::note_stderr(NO_ABGEN_NOTE),
    );
    match picked {
        Ok(tool) => tool,
        Err(failed) => {
            let tree = &crate::abgen_embed::TREE;
            let bin = crate::private_cache::stand_in(tree, "abgen", "asset bundles off", &failed)?;
            Some((bin, Source::OnPath))
        }
    }
}

const NO_ABGEN_NOTE: &str = "asset bundles off \u{2014} this build embeds no abgen for this platform and PATH has none \
     (ABGEN_BIN names one; --no-asset-bundles silences this)";

pub struct Sidecar {
    pub url: String,
    /// The path `ABGEN_BIN` gave, when that is the abgen that runs.
    named: Option<String>,
    /// The kind it is kept in, which stops it.
    kept: &'static crate::children::Kept,
    exited: crate::children::Ended,
    gpu: std::sync::Arc<std::sync::Mutex<GpuQual>>,
    startup: std::sync::Arc<Startup>,
    /// The tasks that read what it prints.
    relays: Vec<tokio::task::JoinHandle<()>>,
}

/// What the sidecar prints before it answers. A sidecar that never answers
/// is said in one line by [`Sidecar::wait_ready`], so until then the lines
/// that report a problem are kept here instead of printed; one that does
/// answer has them printed then. `--verbose` prints every line as it comes.
#[derive(Default)]
struct Startup(std::sync::Mutex<Starting>);

/// One lock for all of it: a line is taken as kept or as the terminal's on
/// the same reading of `ready` that [`Startup::answered`] writes.
#[derive(Default)]
struct Starting {
    ready: bool,
    /// The lines that report a problem, and whether each came on stderr: the
    /// first [`KEPT_LINES`] of them.
    kept: Vec<(String, bool)>,
    /// How many more reported a problem and were not kept.
    more: usize,
    /// When the main thread panicked, and where.
    fatal: Option<(Instant, Panicked)>,
    /// What that panic said: the line that follows the one that names its
    /// place. None until it comes.
    panic_said: Option<String>,
    /// abgen said that a GPU was asked for and none is there, which ends it.
    gpu_required: bool,
}

/// Where abgen's main thread panicked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Panicked {
    /// While it qualified a GPU.
    Qualifying,
    Elsewhere,
}

/// How many problem lines of a starting sidecar are kept: enough to say why
/// it failed. A driver that fills pages with them is counted past that.
const KEPT_LINES: usize = 200;
/// How long a sidecar whose main thread panicked still has to answer: it
/// will not, and the preview should not wait [`READY_TIMEOUT`] to say so. A
/// panic of another thread starts no such clock: it does not by itself end
/// abgen.
const PANIC_GRACE: Duration = Duration::from_secs(3);
/// How long the readers of a sidecar that has ended get to take in its last
/// lines before the reason is made from them. They are done at once unless a
/// process the sidecar started still holds its output open.
const LAST_LINES: Duration = Duration::from_secs(2);

impl Startup {
    fn starting(&self) -> std::sync::MutexGuard<'_, Starting> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Takes `line` if the sidecar has not answered yet. True: it is not for
    /// the terminal now. A line that reports a problem is kept, or counted
    /// once [`KEPT_LINES`] are; any other line is neither.
    fn keep(&self, line: &str, to_stderr: bool) -> bool {
        let mut starting = self.starting();
        if starting.ready {
            return false;
        }
        if line.starts_with("thread 'main'") && line.contains("panicked at") {
            let place = match line.contains("gpu/qualify") {
                true => Panicked::Qualifying,
                false => Panicked::Elsewhere,
            };
            starting.fatal.get_or_insert((Instant::now(), place));
        } else if starting.fatal.is_some() && starting.panic_said.is_none() {
            // A panic prints its place, then its message, whatever words
            // that message has.
            starting.panic_said = Some(line.trim().to_string());
        }
        if line.trim_start().starts_with(GPU_REQUIRED) {
            starting.gpu_required = true;
        }
        if looks_like_problem(line) {
            match starting.kept.len() < KEPT_LINES {
                true => starting.kept.push((line.to_string(), to_stderr)),
                false => starting.more += 1,
            }
        }
        true
    }

    /// When the sidecar's main thread panicked.
    fn panicked_at(&self) -> Option<Instant> {
        self.starting().fatal.map(|(at, _)| at)
    }

    /// The sidecar answered: from here on its lines are the terminal's. The
    /// problems it reported until now are given back to be printed, with how
    /// many more there were.
    fn answered(&self) -> (Vec<(String, bool)>, usize) {
        let mut starting = self.starting();
        starting.ready = true;
        (
            std::mem::take(&mut starting.kept),
            std::mem::take(&mut starting.more),
        )
    }

    /// Why the sidecar never answered. The graphics adapter is the reason on
    /// abgen's own word only: its main thread panicked while it qualified a
    /// GPU, it said that a GPU was asked for and none is there, or a GPU was
    /// tried, none qualified and abgen did not say that it goes on with the
    /// CPU. A refused GPU alone is no reason: abgen then serves on the CPU,
    /// and what stopped it is something else. A panic of the main thread
    /// anywhere else is said as that; any other sidecar gets `otherwise`
    /// (that it stopped, or did not answer in time), followed by the last
    /// problem it reported.
    fn why(&self, gpu: &GpuQual, otherwise: String) -> String {
        let starting = self.starting();
        let place = starting.fatal.map(|(_, place)| place);
        let no_gpu = starting.gpu_required || (gpu.none_usable() && !gpu.on_cpu);
        if place == Some(Panicked::Qualifying) || no_gpu {
            return GPU_REASON.to_string();
        }
        let what = match place {
            Some(_) => "abgen panicked while starting".to_string(),
            None => otherwise,
        };
        // Of a panic, what it said; of any other end, the last problem line
        // that is not the place of some thread's panic.
        let mut problems = starting.kept.iter().rev().map(|(line, _)| line);
        let last = match place {
            Some(_) => starting.panic_said.as_ref(),
            None => problems.find(|line| !line.starts_with("thread '")),
        };
        let last = last.map(|line| printable(line.trim()));
        match last {
            Some(line) => {
                let line: String = line.chars().take(LAST_PROBLEM).collect();
                format!("{what} (it said: {line})")
            }
            None => what,
        }
    }
}

/// The line abgen ends with when `ABGEN_GPU` asks for a GPU and none is there.
const GPU_REQUIRED: &str = "error: ABGEN_GPU set but no GPU available";
/// The reason of a sidecar that the graphics adapter stopped, and what goes
/// on without one: abgen skips its GPU and serves on the CPU when
/// `ABGEN_GPU_BACKEND` is `off`, and the preview hands the variable on.
const GPU_REASON: &str = "abgen could not use this machine's graphics adapter (no usable GPU, as in a \
     virtual machine); with ABGEN_GPU_BACKEND=off in the environment it does not try one and builds \
     on the CPU";
/// How much of a sidecar's last problem line the one line carries.
const LAST_PROBLEM: usize = 160;

/// The one line of a sidecar that never answered: what the preview does
/// without it, why, and where the detail is. `named`: the path `ABGEN_BIN`
/// gave, when that abgen is the one that ran.
fn off_line(why: &str, named: Option<&str>, verbose: bool) -> String {
    let detail = match verbose {
        true => "",
        false => "; --verbose shows its output",
    };
    let hint = match named {
        Some(path) => format!(
            "ABGEN_BIN names {}; --no-asset-bundles silences this",
            printable(path)
        ),
        None => INSTALL_HINT.to_string(),
    };
    format!(
        "asset bundles off \u{2014} the preview runs without them, serving the scene's models as \
         they are: {why}{detail} ({hint})"
    )
}

/// `text` as a terminal can show it: a control character other than a tab
/// (an escape sequence, a carriage return) is replaced, so a sidecar's line
/// or a file name of the scene cannot move the cursor or forge a line.
fn printable(text: &str) -> String {
    text.chars()
        .map(|c| match c.is_control() && c != '\t' {
            true => '\u{fffd}',
            false => c,
        })
        .collect()
}

/// Which GPU backend abgen's startup qualification settled on, so the banner
/// prints one word instead of the four stderr lines (abgen's `gpu/mod.rs
/// log_status`: the `qualified=true` line names the backend auto stopped at).
#[derive(Default)]
struct GpuQual {
    cuda: bool,
    wgpu: bool,
    /// A GPU backend was tried and did not qualify.
    refused: bool,
    /// abgen said that it goes on without a GPU, on the CPU.
    on_cpu: bool,
}

impl GpuQual {
    /// A GPU was tried and none qualified.
    fn none_usable(&self) -> bool {
        self.refused && !self.cuda && !self.wgpu
    }

    fn label(&self) -> &'static str {
        if self.cuda {
            "CUDA"
        } else if self.wgpu {
            "GPU"
        } else {
            "CPU"
        }
    }
}

/// Withholds qualification-time chatter only (still printed under --verbose);
/// a mid-run GPU panic or forced-GPU error still flows through
/// [`looks_like_problem`].
fn absorb_gpu_chatter(line: &str, qual: &std::sync::Mutex<GpuQual>) -> bool {
    let line = line.trim_start();
    if let Some(rest) = line.strip_prefix("abgen-gpu: qualification ") {
        let mut backend = "";
        let mut qualified = false;
        for token in rest.split_whitespace() {
            if let Some(v) = token.strip_prefix("backend=") {
                backend = v;
            }
            if let Some(v) = token.strip_prefix("qualified=") {
                qualified = v == "true";
            }
        }
        let mut qual = qual
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        match (backend, qualified) {
            ("cuda", true) => qual.cuda = true,
            ("wgpu", true) => qual.wgpu = true,
            ("cuda" | "wgpu", false) => qual.refused = true,
            _ => {}
        }
        return true;
    }
    if line.starts_with("warning: no GPU available") {
        if line.contains("continuing on CPU") {
            let mut qual = qual
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            qual.on_cpu = true;
        }
        return true;
    }
    line.starts_with("abgen-gpu: wgpu adapter:")
        || line.starts_with("abgen-gpu: macOS default is CPU")
}

pub use crate::children::KILL_GRACE;

/// Stops the sidecar and, where the system has process groups, what it
/// started: gone when this returns, so the folder it ran from can be removed.
pub fn kill_sidecar_group() {
    crate::children::SIDECAR.stop();
}

/// Async counterpart of [`kill_sidecar_group`] that does not block tokio worker threads.
pub async fn kill_sidecar_group_async() {
    crate::children::SIDECAR.stop_async().await;
}

#[derive(serde::Deserialize)]
struct BuildEvent {
    file: String,
    platform: Option<String>,
    build_ms: Option<u64>,
    out_bytes: Option<u64>,
    result: Option<String>,
}

fn rewrite_build_line(line: &str, project_root: &Path) -> Option<(String, bool)> {
    let json = line.trim_start().strip_prefix("ABGEN_BUILD ")?;
    let ev: BuildEvent = serde_json::from_str(json).ok()?;
    let mut tail = ev.file.clone();
    if let Some(platform) = &ev.platform {
        tail.push_str(&format!(" ({platform})"));
    }
    if let Some(ms) = ev.build_ms {
        tail.push_str(&format!(
            " {}",
            crate::ux::fmt_elapsed(Duration::from_millis(ms))
        ));
    }
    if let Ok(meta) = std::fs::metadata(project_root.join(&ev.file)) {
        tail.push_str(&format!(", in {}", crate::ux::fmt_bytes(meta.len())));
    }
    if let Some(out) = ev.out_bytes {
        tail.push_str(&format!(", out {}", crate::ux::fmt_bytes(out)));
    }
    // The file's name is the scene's, and the result abgen's: neither may
    // carry a control character to the terminal.
    let tail = printable(&tail);
    match ev.result.as_deref() {
        Some("ok") | None => Some((format!("abgen build: {tail}"), false)),
        Some(err) => {
            let err = printable(err);
            Some((format!("abgen build FAIL: {tail} \u{2014} {err}"), true))
        }
    }
}

/// A line of the sidecar, on the stream it came on, without control
/// characters ([`printable`]).
#[allow(clippy::print_stderr, reason = "the CLI writes to the terminal")]
fn print_line(line: &str, to_stderr: bool) {
    let line = printable(line);
    if to_stderr {
        eprintln!("{line}");
    } else {
        crate::ux::say(line);
    }
}

/// Reads what the sidecar prints on `stream` until it closes. A line that is
/// not UTF-8 is read as far as it is: the lines after it still count.
fn relay_output(
    stream: impl tokio::io::AsyncRead + Unpin + Send + 'static,
    to_stderr: bool,
    project_root: PathBuf,
    gpu: std::sync::Arc<std::sync::Mutex<GpuQual>>,
    startup: std::sync::Arc<Startup>,
) -> tokio::task::JoinHandle<()> {
    use tokio::io::AsyncBufReadExt;
    let emit = move |line: &str| print_line(line, to_stderr);
    tokio::spawn(async move {
        let mut stream = tokio::io::BufReader::new(stream);
        let mut bytes = Vec::new();
        loop {
            bytes.clear();
            match stream.read_until(b'\n', &mut bytes).await {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
            let line = String::from_utf8_lossy(&bytes);
            let line = line.trim_end_matches(['\n', '\r']);
            if absorb_gpu_chatter(line, &gpu) {
                if crate::ux::verbose() {
                    emit(line);
                }
                continue;
            }
            match rewrite_build_line(line, &project_root) {
                Some((msg, true)) => crate::ux::note_stderr(msg),
                Some((msg, false)) => crate::ux::note(msg),
                // Kept in any case: the one line of a sidecar that never answers takes
                // its reason from these, also when --verbose has printed them.
                None => {
                    let kept = startup.keep(line, to_stderr);
                    if crate::ux::verbose() || (!kept && looks_like_problem(line)) {
                        emit(line);
                    }
                }
            }
        }
    })
}

fn looks_like_problem(line: &str) -> bool {
    if line.contains("INFO") {
        return false;
    }
    ["WARN", "ERROR", "error", "panic", "failed"]
        .iter()
        .any(|k| line.contains(k))
}

/// The command that runs `bin` as the sidecar of the preview on
/// `preview_port`, serving on `port`.
fn sidecar_command(
    bin: &Path,
    port: u16,
    upstream: &str,
    preview_port: u16,
    project_root: &Path,
) -> tokio::process::Command {
    let cache_root: PathBuf = project_root.join(".dcl-optimized-assets");
    let mut cmd = tokio::process::Command::new(bin);
    #[cfg(unix)]
    cmd.process_group(0);
    // Only this process asks the sidecar anything (the preview proxies
    // `/optimized-assets` to it), so it listens on the loopback address.
    cmd.env("HTTP_SERVER_HOST", "127.0.0.1")
        .env("HTTP_SERVER_PORT", port.to_string())
        .env("ABGEN_UPSTREAM_AB_CDN", upstream);

    let lanes = three_quarter_cpus().to_string();
    for (name, default) in [
        (
            "ABGEN_CATALYST_URL",
            format!("http://127.0.0.1:{preview_port}/content"),
        ),
        ("ABGEN_WORLDS_CONTENT_URL", "off".to_string()),
        ("ABGEN_INDEX_EAGER_BUILD", "off".to_string()),
        ("ABGEN_INDEX_BUILD_PLATFORMS", host_platform().to_string()),
        (
            "ABGEN_OUT_ROOT",
            cache_root.join("out").display().to_string(),
        ),
        (
            "ABGEN_CACHE_DIR",
            cache_root.join("cache").display().to_string(),
        ),
        ("ABGEN_JIT_BUILD_CONCURRENCY", lanes.clone()),
        ("ABGEN_INDEX_BUILD_CONCURRENCY", lanes.clone()),
        ("RAYON_NUM_THREADS", lanes.clone()),
        ("RUST_LOG", "abgen=info,tower_http=warn".to_string()),
    ] {
        cmd.env(name, env_or(name, default));
    }
    cmd.stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    cmd
}

/// Starts the abgen [`resolve_bin`] gave. An embedded one that the system
/// refuses to start where it was unpacked is started once more from the
/// run's temporary folder ([`crate::private_cache::retry_in_temporary`]).
pub async fn spawn_sidecar(
    (bin, source): Tool,
    preview_port: u16,
    port: u16,
    project_root: &Path,
) -> Option<Sidecar> {
    let url = format!("http://127.0.0.1:{port}");
    let upstream = upstream_ab_cdn_for(port);
    let command = |bin: &Path| sidecar_command(bin, port, &upstream, preview_port, project_root);
    let elsewhere: Option<crate::children::Elsewhere> = match source {
        Source::Embedded => Some(crate::abgen_embed::retry_in_temporary),
        Source::Named(_) | Source::OnPath => None,
    };
    // It leads a process group of its own where the system has them.
    let kept = &crate::children::SIDECAR;
    let (bin, spawned) = crate::children::start(kept, cfg!(unix), bin, command, elsewhere).await;
    let bin = bin.display().to_string();
    let named = matches!(source, Source::Named(_)).then(|| bin.clone());

    match spawned {
        Ok(started) => Some(Sidecar::of(started, url, named, kept, project_root)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            crate::ux::note_stderr(format!(
                "asset bundles off \u{2014} {bin} not found ({INSTALL_HINT})"
            ));
            None
        }
        Err(e) => {
            crate::ux::note_stderr(format!(
                "asset bundles off \u{2014} {bin} failed to start: {e} ({INSTALL_HINT})"
            ));
            None
        }
    }
}

impl Sidecar {
    /// The sidecar that was `started` in `kept`, with readers on what it
    /// prints.
    fn of(
        started: crate::children::Started,
        url: String,
        named: Option<String>,
        kept: &'static crate::children::Kept,
        project_root: &Path,
    ) -> Self {
        let gpu = std::sync::Arc::new(std::sync::Mutex::new(GpuQual::default()));
        let startup = std::sync::Arc::new(Startup::default());
        let root = project_root.to_path_buf();
        let mut relays = Vec::new();
        if let Some(out) = started.stdout {
            relays.push(relay_output(
                out,
                false,
                root.clone(),
                gpu.clone(),
                startup.clone(),
            ));
        }
        if let Some(err) = started.stderr {
            relays.push(relay_output(err, true, root, gpu.clone(), startup.clone()));
        }
        Sidecar {
            url,
            named,
            kept,
            exited: started.ended,
            gpu,
            startup,
            relays,
        }
    }

    /// Read after [`Self::wait_ready`]: qualification runs during abgen's
    /// startup, so by the time /readyz answers the chatter has been parsed.
    pub fn backend_label(&self) -> &'static str {
        self.gpu
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .label()
    }

    /// True once the sidecar answers; the problems it reported while it
    /// started are printed then. One that does not answer is said in one line
    /// and stopped: its own output, a GPU panic included, is `--verbose`'s.
    pub async fn wait_ready(&mut self) -> bool {
        match self.ready_within(READY_TIMEOUT, PANIC_GRACE).await {
            Ok(()) => true,
            Err(why) => {
                let line = off_line(&why, self.named.as_deref(), crate::ux::verbose());
                crate::ux::note_stderr(line);
                false
            }
        }
    }

    /// Waits for the sidecar to answer, `ready_timeout` at most and
    /// `panic_grace` once its main thread panicked. One that does not is
    /// stopped, and the error is why it never answered.
    async fn ready_within(
        &mut self,
        ready_timeout: Duration,
        panic_grace: Duration,
    ) -> Result<(), String> {
        let ready_url = format!("{}/readyz", self.url);
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(2))
            .build()
            .map_err(|e| format!("the preview could not ask abgen whether it is ready ({e})"))?;
        let started = Instant::now();
        let deadline = started + ready_timeout;
        let mut delay = READY_POLL_INTERVAL.min(ready_timeout / 4);
        let slow = loop {
            let ended = *self.exited.borrow();
            if let Some(status) = ended {
                // What it printed last is still on its way through the readers.
                let read = futures::future::join_all(self.relays.drain(..));
                let _ = tokio::time::timeout(LAST_LINES, read).await;
                break match status {
                    Some(status) => format!("abgen stopped before it was ready ({status})"),
                    None => "abgen stopped before it was ready".to_string(),
                };
            }
            if let Ok(res) = client.get(&ready_url).send().await
                && res.status().is_success()
            {
                let (problems, more) = self.startup.answered();
                // --verbose printed each as it came.
                if !crate::ux::verbose() {
                    for (line, to_stderr) in problems {
                        print_line(&line, to_stderr);
                    }
                    if more > 0 {
                        crate::ux::note_stderr(format!(
                            "abgen reported {more} more problem lines while it started; --verbose shows them"
                        ));
                    }
                }
                return Ok(());
            }
            let give_up = match self.startup.panicked_at() {
                Some(panicked) => deadline.min(panicked + panic_grace),
                None => deadline,
            };
            if Instant::now() >= give_up {
                break format!(
                    "abgen did not answer on {} within {}",
                    self.url,
                    crate::ux::fmt_elapsed(give_up.duration_since(started))
                );
            }
            tokio::select! {
                _ = tokio::time::sleep(delay.min(give_up.saturating_duration_since(Instant::now()))) => {}
                _ = self.exited.changed() => {}
            }
            delay = delay.saturating_mul(2).min(Duration::from_secs(1));
        };
        // A sidecar that is given up on is stopped, not left running.
        let kept = self.kept;
        let _ = tokio::task::spawn_blocking(move || kept.stop()).await;
        let gpu = self
            .gpu
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        Err(self.startup.why(&gpu, slow))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::skills::test_tree::TempTree;

    /// What abgen prints on a Windows machine with no usable GPU, where it
    /// panics while it tries the adapter: the panic of a worker thread, which
    /// does not by itself end abgen, and the panic of its main thread, which
    /// does.
    const WORKER_PANIC: &str = "thread '<unnamed>' (6832) panicked at /home/.cargo/registry/src/index.crates.io-1949cf8c6b5b557f/wgpu-30.0.0/src/backend/wgpu_core.rs:1565:26:";
    const MAIN_PANIC: &str = "thread 'main' (4588) panicked at crate/src/gpu/qualify.rs:117:35:";
    const NOT_READY: &str = "abgen stopped before it was ready";
    /// What the pinned abgen prints on a machine with no usable GPU, before
    /// it serves on the CPU: the lines of a real run.
    const REFUSED: [&str; 3] = [
        "abgen-gpu: qualification backend=cuda qualified=false reason=init failed: gpu init: loading the CUDA driver library failed (no NVIDIA driver?)",
        "abgen-gpu: qualification backend=wgpu qualified=false reason=init failed: no wgpu adapter",
        "abgen-gpu: qualification backend=auto qualified=false reason=auto: cuda backend disabled: init failed; wgpu backend disabled: init failed: no wgpu adapter",
    ];
    const ON_CPU: &str = "warning: no GPU available (auto: cuda backend disabled: init failed; wgpu backend disabled: init failed: no wgpu adapter); continuing on CPU";

    /// What abgen's qualification lines leave in a [`GpuQual`].
    fn qualified(lines: &[&str]) -> GpuQual {
        let qual = std::sync::Mutex::new(GpuQual::default());
        for line in lines {
            assert!(absorb_gpu_chatter(line, &qual), "not GPU chatter: {line}");
        }
        qual.into_inner().unwrap()
    }

    /// A sidecar whose main thread panics while it qualifies the GPU never
    /// answers. Its lines are kept, and the one line names the cause and what
    /// goes on without a GPU.
    #[test]
    fn a_gpu_panic_of_a_starting_sidecar_becomes_one_line() {
        let startup = Startup::default();
        let printed = [
            WORKER_PANIC,
            "wgpu error: Validation Error",
            "C:\\scene\\bc7(1606,5-15): error X3511: forced to unroll loop, but unrolling failed.",
            MAIN_PANIC,
        ];
        for line in printed {
            assert!(startup.keep(line, true), "kept, not printed: {line}");
        }
        assert!(startup.panicked_at().is_some());
        let why = startup.why(&GpuQual::default(), NOT_READY.into());
        let line = off_line(&why, None, false);
        assert!(line.starts_with("asset bundles off"), "{line}");
        assert!(line.contains("graphics adapter"), "{line}");
        assert!(line.contains("ABGEN_GPU_BACKEND=off"), "{line}");
        assert!(
            line.contains("--verbose") && line.contains(INSTALL_HINT),
            "{line}"
        );
        assert!(!line.contains("panicked") && !line.contains("X3511"));
        assert_eq!(line.lines().count(), 1);

        // Another failure keeps its own reason and the last problem the
        // sidecar reported; --verbose, which printed every line as it came,
        // is not pointed at; the path ABGEN_BIN gave is named.
        let other = Startup::default();
        assert!(other.keep("error: address already in use (os error 98)", true));
        let why = other.why(&GpuQual::default(), NOT_READY.into());
        let line = off_line(&why, Some("/opt/abgen"), true);
        assert!(line.contains(NOT_READY), "{line}");
        assert!(
            line.contains("(it said: error: address already in use"),
            "{line}"
        );
        assert!(!line.contains("--verbose"), "{line}");
        assert!(line.contains("ABGEN_BIN names /opt/abgen"), "{line}");
        assert!(!line.contains("graphics adapter"), "{line}");
    }

    /// The clock of a sidecar that will not answer starts when its main
    /// thread panics. A panic of another thread does not by itself end
    /// abgen: it keeps the whole of [`READY_TIMEOUT`].
    #[test]
    fn only_a_panic_of_the_main_thread_ends_the_wait_early() {
        let startup = Startup::default();
        assert!(startup.keep(WORKER_PANIC, true));
        assert!(startup.keep("wgpu error: Validation Error", true));
        assert!(startup.panicked_at().is_none());
        assert!(startup.keep(MAIN_PANIC, true));
        assert!(startup.panicked_at().is_some());
    }

    /// The graphics adapter is the reason on abgen's own word only. A GPU
    /// that was refused is none: abgen says that it goes on with the CPU, and
    /// then serves, so a sidecar that fails after that failed for another
    /// reason. It is the reason when abgen ends because a GPU was asked for,
    /// and when no word about the CPU followed the refusal.
    #[test]
    fn the_gpu_is_blamed_on_abgen_s_own_word_only() {
        let reason = |gpu: &GpuQual, lines: &[&str]| {
            let startup = Startup::default();
            for line in lines {
                assert!(startup.keep(line, true));
            }
            startup.why(gpu, NOT_READY.into())
        };
        // Refused, and going on with the CPU: what any machine without a GPU
        // prints before it serves.
        let on_cpu = qualified(&[REFUSED[0], REFUSED[1], REFUSED[2], ON_CPU]);
        assert!(on_cpu.none_usable() && on_cpu.on_cpu);
        assert_eq!(reason(&on_cpu, &[]), NOT_READY);
        let bind = reason(&on_cpu, &["error: address already in use (os error 98)"]);
        assert!(
            bind.starts_with(NOT_READY) && bind.contains("address already in use"),
            "{bind}"
        );
        // A line that names a GPU library is no verdict either.
        let recovered = reason(&on_cpu, &[WORKER_PANIC, "wgpu error: Validation Error"]);
        assert!(!recovered.contains("graphics adapter"), "{recovered}");

        // Refused, and no word about the CPU: abgen stopped there.
        let refused = qualified(&REFUSED);
        assert_eq!(reason(&refused, &[]), GPU_REASON);
        // A GPU was asked for by name and none is there: abgen's last line.
        let required = "error: ABGEN_GPU set but no GPU available: auto: cuda backend disabled";
        assert_eq!(reason(&GpuQual::default(), &[required]), GPU_REASON);
        // One that qualified is not the reason of a later failure.
        let gpu = qualified(&["abgen-gpu: qualification backend=wgpu qualified=true reason=-"]);
        assert_eq!(reason(&gpu, &[]), NOT_READY);

        // A panic of the main thread outside the GPU code is said as that,
        // with what the panic said, on a machine without a GPU too.
        let panic = [
            "error: an earlier problem, not what the panic said",
            "thread 'main' (12345) panicked at crate/src/server/mod.rs:88:14:",
            "called `Result::unwrap()` on an `Err` value: Os { code: 13, kind: PermissionDenied }",
            "note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace",
        ];
        let said =
            "called `Result::unwrap()` on an `Err` value: Os { code: 13, kind: PermissionDenied }";
        let why = reason(&on_cpu, &panic);
        assert_eq!(
            why,
            format!("abgen panicked while starting (it said: {said})")
        );
        // The place alone, when nothing followed it.
        let why = reason(&on_cpu, &panic[..2]);
        assert_eq!(why, "abgen panicked while starting");
    }

    /// Only the lines that report a problem are kept, so the lines a sidecar
    /// logs about its configuration do not use the room up; past the cap a
    /// problem line is counted, and not printed above the one line.
    #[test]
    fn only_problem_lines_are_kept_and_past_the_cap_they_are_counted() {
        let startup = Startup::default();
        for n in 0..KEPT_LINES * 2 {
            let info = format!("2026-12-10T03:39:26Z  INFO abgen server config n={n}");
            assert!(startup.keep(&info, true), "not for the terminal: {info}");
        }
        assert!(startup.starting().kept.is_empty(), "no room is used");
        for n in 0..KEPT_LINES + 7 {
            let problem = format!("driver error: adapter {n} lost");
            assert!(startup.keep(&problem, n % 2 == 0), "withheld: {problem}");
        }
        assert!(startup.keep(MAIN_PANIC, true));
        assert!(startup.panicked_at().is_some(), "seen past the cap too");
        let (problems, more) = startup.answered();
        assert_eq!(problems.len(), KEPT_LINES);
        assert_eq!(more, 8, "seven problems and the panic line");
        assert_eq!(
            problems[0],
            ("driver error: adapter 0 lost".to_string(), true)
        );
        assert!(!problems[1].1, "each on the stream it came on");
    }

    /// The sidecar answers between two of its lines: the one that comes
    /// after is the terminal's at once, and none is given back twice.
    #[test]
    fn a_line_that_arrives_as_the_sidecar_answers_is_not_lost() {
        let startup = Startup::default();
        assert!(startup.keep("WARN abgen: cache directory is read-only", true));
        let (problems, more) = startup.answered();
        assert_eq!(problems.len(), 1);
        assert_eq!(more, 0);
        assert!(
            !startup.keep("WARN abgen: slow disk", true),
            "printed as it comes"
        );
        assert_eq!(startup.answered().0, Vec::new());
    }

    /// A sidecar's line and a file name of the scene reach the terminal
    /// without control characters: neither can move the cursor or start a
    /// line of its own.
    #[test]
    fn a_control_character_never_reaches_the_terminal() {
        assert_eq!(
            printable("a\u{1b}[2Jb\r\u{9b}c\td"),
            "a\u{fffd}[2Jb\u{fffd}\u{fffd}c\td"
        );
        let root = TempTree::new("abgen-build-line");
        let forged =
            r#"ABGEN_BUILD {"file":"models/a\u001b[2K\nError: gone.glb","result":"bad\u0007"}"#;
        let (line, failed) = rewrite_build_line(forged, &root.0).unwrap();
        assert!(failed);
        assert!(!line.contains(['\u{1b}', '\n', '\u{7}']), "{line:?}");
        assert!(line.contains("models/a"), "{line}");
        let off = off_line("abgen stopped", Some("/opt/ab\u{1b}[1mgen"), false);
        assert!(!off.contains('\u{1b}'), "{off:?}");
    }

    /// A real child process as the sidecar of a test: `script` is run by
    /// `sh`, kept in a kind of the test's own, and read as abgen's output is.
    /// The shell writes its process id to a file first, which is given back:
    /// the script's `exec` keeps that id.
    #[cfg(unix)]
    fn child(script: &str, url: String) -> (Sidecar, u32) {
        let kept: &'static crate::children::Kept =
            Box::leak(Box::new(crate::children::Kept::one()));
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("pid");
        let script = format!(
            "echo $$ > '{}.new' && mv '{0}.new' '{0}'\n{script}",
            pid_file.display()
        );
        let mut command = tokio::process::Command::new("sh");
        command
            .args(["-c", &script])
            .process_group(0)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        let started = kept.start(&mut command, true).expect("sh starts");
        // Written whole or not there: the rename is the last step.
        let wrote = std::time::Instant::now();
        let id = loop {
            if let Ok(id) = std::fs::read_to_string(&pid_file) {
                break id.trim().parse().expect("a process id");
            }
            assert!(
                wrote.elapsed() < Duration::from_secs(60),
                "the child wrote no id"
            );
            std::thread::yield_now();
        };
        let root = std::env::temp_dir();
        (Sidecar::of(started, url, None, kept, &root), id)
    }

    /// Whether the process `id` is there and running (not a zombie).
    #[cfg(target_os = "linux")]
    fn runs(id: u32) -> bool {
        let stat = std::fs::read_to_string(format!("/proc/{id}/stat")).unwrap_or_default();
        !stat.is_empty() && !stat.contains(") Z ")
    }

    /// Whether the process `id` is there and running (not a zombie).
    #[cfg(all(unix, not(target_os = "linux")))]
    fn runs(id: u32) -> bool {
        std::process::Command::new("ps")
            .args(["-o", "stat=", "-p", &id.to_string()])
            .output()
            .ok()
            .filter(|out| out.status.success())
            .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
            .is_some_and(|stat| !stat.is_empty() && !stat.starts_with('Z'))
    }

    /// The lines of [`REFUSED`] and [`ON_CPU`] as a shell script prints them
    /// on stderr, then `then`.
    #[cfg(unix)]
    fn without_a_gpu(on_cpu: bool, then: &str) -> String {
        let mut script = String::new();
        for line in REFUSED.iter().chain(on_cpu.then_some(&ON_CPU)) {
            script.push_str(&format!("echo '{line}' >&2\n"));
        }
        script + then
    }

    /// An address nothing answers on.
    #[cfg(unix)]
    fn silent_url() -> String {
        format!("http://127.0.0.1:{}", free_port().expect("a free port"))
    }

    /// A wait no test reaches: [`waited`] ends the test long before.
    #[cfg(unix)]
    const NEVER: Duration = Duration::from_secs(600);

    /// [`Sidecar::ready_within`] as a test makes it: one that does not end
    /// fails the test, and does not hold it for the length of the wait.
    #[cfg(unix)]
    async fn waited(sidecar: &mut Sidecar, ready: Duration, grace: Duration) -> Result<(), String> {
        tokio::time::timeout(Duration::from_secs(60), sidecar.ready_within(ready, grace))
            .await
            .expect("the wait for the sidecar did not end")
    }

    /// A sidecar whose main thread panics is given up on within the grace
    /// after the panic, not after the whole wait; it is stopped, with what it
    /// started, and the reason is the panic and what it said.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_sidecar_whose_main_thread_panics_is_given_up_on_early_and_stopped() {
        let then = "echo \"thread 'main' (12345) panicked at crate/src/server/mod.rs:88:14:\" >&2\n\
                    echo 'called Result::unwrap() on an Err value: Os { code: 13 }' >&2\n\
                    exec tail -f /dev/null\n";
        let (mut sidecar, id) = child(&without_a_gpu(true, then), silent_url());
        let began = Instant::now();
        let why = waited(&mut sidecar, NEVER, Duration::from_millis(200))
            .await
            .expect_err("it never answers");
        let took = began.elapsed();
        assert!(took < Duration::from_secs(30), "given up after {took:?}");
        assert_eq!(
            why,
            "abgen panicked while starting (it said: called Result::unwrap() on an Err value: Os { code: 13 })"
        );
        assert!(!runs(id), "process {id} was left running");
    }

    /// A machine without a GPU: abgen is refused one, says that it goes on
    /// with the CPU, and then never answers. The reason is that it did not
    /// answer, not the graphics adapter; it is stopped.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_sidecar_that_goes_on_without_a_gpu_and_never_answers_is_not_blamed_on_the_gpu() {
        let then =
            "echo '2026-12-10T03:39:26Z  INFO abgen server config' >&2\nexec tail -f /dev/null\n";
        let url = silent_url();
        let (mut sidecar, id) = child(&without_a_gpu(true, then), url.clone());
        let wait = Duration::from_millis(700);
        let why = waited(&mut sidecar, wait, NEVER)
            .await
            .expect_err("it never answers");
        assert!(
            why.starts_with(&format!("abgen did not answer on {url} within ")),
            "{why}"
        );
        assert!(!why.contains("graphics adapter"), "{why}");
        assert!(!runs(id), "process {id} was left running");
        assert_eq!(sidecar.backend_label(), "CPU");
    }

    /// A sidecar that ends by itself says how: with its exit status and the
    /// last problem it reported, or, when it ended because a GPU was asked
    /// for and none is there, with the graphics adapter.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_sidecar_that_ends_says_its_exit_and_its_last_problem() {
        let bind = "echo 'error: address already in use (os error 98)' >&2\nexit 1\n";
        let (mut sidecar, _) = child(&without_a_gpu(true, bind), silent_url());
        let why = waited(&mut sidecar, NEVER, NEVER)
            .await
            .expect_err("it ended");
        assert_eq!(
            why,
            "abgen stopped before it was ready (exit status: 1) (it said: error: address already in use (os error 98))"
        );

        let required = "echo 'error: ABGEN_GPU set but no GPU available: auto: cuda backend disabled' >&2\nexit 2\n";
        let (mut sidecar, _) = child(&without_a_gpu(false, required), silent_url());
        let why = waited(&mut sidecar, NEVER, NEVER)
            .await
            .expect_err("it ended");
        assert_eq!(why, GPU_REASON);

        // What it said last may come after its end is seen: here a process
        // it started holds the output open and writes a moment later.
        let late = "(sleep 0.1; echo 'error: said after the end' >&2) &\nexit 4\n";
        let (mut sidecar, _) = child(late, silent_url());
        let why = waited(&mut sidecar, NEVER, NEVER)
            .await
            .expect_err("it ended");
        assert_eq!(
            why,
            "abgen stopped before it was ready (exit status: 4) (it said: error: said after the end)"
        );

        // A line that is not UTF-8 does not end the reading: what comes
        // after it still counts.
        let bytes = "printf 'WARN bad \\377\\376 bytes\\n' >&2\necho 'error: no space left on device' >&2\nexit 3\n";
        let (mut sidecar, _) = child(bytes, silent_url());
        let why = waited(&mut sidecar, NEVER, NEVER)
            .await
            .expect_err("it ended");
        assert_eq!(
            why,
            "abgen stopped before it was ready (exit status: 3) (it said: error: no space left on device)"
        );
    }

    /// A sidecar that answers is ready: it is left running, and the problems
    /// it reported while it started are handed over once.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_sidecar_that_answers_is_ready_and_left_running() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        // The test answers /readyz for the child: who answers is not what
        // the wait looks at.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut request = [0u8; 1024];
                let _ = stream.read(&mut request).await;
                let ok = b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n";
                let _ = stream.write_all(ok).await;
            }
        });
        let then = "echo 'WARN abgen: cache directory is read-only' >&2\nexec tail -f /dev/null\n";
        let (mut sidecar, id) = child(&without_a_gpu(true, then), url);
        // The line is read before the wait is over, whatever comes first.
        let seen = common_wait(|| !sidecar.startup.starting().kept.is_empty()).await;
        assert!(seen, "the child's line was never read");
        waited(&mut sidecar, NEVER, NEVER)
            .await
            .expect("it answers");
        assert!(runs(id), "a sidecar that answers is not stopped");
        assert!(sidecar.startup.starting().ready);
        assert!(
            sidecar.startup.starting().kept.is_empty(),
            "handed over once"
        );
        sidecar.kept.stop();
        assert!(!runs(id));
    }

    /// Waits until `check` holds, looking again as the runtime turns; false
    /// when it never does.
    #[cfg(unix)]
    async fn common_wait(check: impl Fn() -> bool) -> bool {
        let limit = Instant::now() + Duration::from_secs(60);
        while !check() {
            if Instant::now() > limit {
                return false;
            }
            tokio::task::yield_now().await;
        }
        true
    }

    /// What [`resolve_bin`] picks with no `ABGEN_BIN`, with the embedded
    /// abgen unpacked below `home` in place of the user's cache directory.
    fn picked_without_env(home: &Path) -> Tool {
        let embedded = || crate::abgen_embed::extracted_in(Some(home));
        let unasked = || panic!("the embedded abgen runs: PATH is not looked at");
        let picked = crate::exec_file::pick(NAMED, None, embedded, unasked, || {});
        picked
            .expect("the embedded abgen unpacks")
            .expect("this build embeds an abgen")
    }

    #[test]
    fn the_sidecar_never_prefers_the_dedicated_abgen_port() {
        assert_ne!(
            SIDECAR_PREFERRED_PORT, 5147,
            "5147 is the dedicated stack abgen's port (deploy/PORTS.md); a \
             sidecar preferring it races the stack unit for the bind"
        );
    }

    #[test]
    fn the_upstream_ab_cdn_is_never_this_sidecar() {
        let _env = crate::deploy::ENV_LOCK.blocking_lock();
        crate::remove_test_env("ABGEN_UPSTREAM_AB_CDN");
        assert!(UPSTREAM_AB_CDN.starts_with("https://"), "{UPSTREAM_AB_CDN}");
        assert!(!points_at_port(UPSTREAM_AB_CDN, 5147));
        assert_eq!(upstream_ab_cdn_for(5147), UPSTREAM_AB_CDN);

        for form in [
            "http://127.0.0.1:5147",
            "http://localhost:5147/",
            "http://0.0.0.0:5147",
        ] {
            crate::set_test_env("ABGEN_UPSTREAM_AB_CDN", form);
            assert_eq!(upstream_ab_cdn_for(5147), "", "{form}");
            assert_eq!(upstream_ab_cdn_for(5148), form);
        }

        crate::set_test_env("ABGEN_UPSTREAM_AB_CDN", "https://ab-cdn.example.org");
        assert_eq!(upstream_ab_cdn_for(5147), "https://ab-cdn.example.org");
        crate::remove_test_env("ABGEN_UPSTREAM_AB_CDN");
    }

    #[test]
    fn rewrite_build_line_formats_ok_fail_and_passthrough() {
        let root = TempTree::new("abgen-line");
        root.write("images/scene-thumbnail.png", &[0u8; 2048]);

        let ok = r#"ABGEN_BUILD {"entity":"b64-x","entity_type":"scene","file":"images/scene-thumbnail.png","platform":"mac","hash":"b64-y","build_ms":16,"out_bytes":33866,"result":"ok"}"#;
        assert_eq!(
            rewrite_build_line(ok, &root.0),
            Some((
                "abgen build: images/scene-thumbnail.png (mac) 16.0 ms, in 2.0kb, out 33.1kb"
                    .to_string(),
                false
            ))
        );

        let fail = r#"ABGEN_BUILD {"file":"assets/tree.glb","platform":"windows","build_ms":6230,"result":"decode error"}"#;
        assert_eq!(
            rewrite_build_line(fail, &root.0),
            Some((
                "abgen build FAIL: assets/tree.glb (windows) 6.23 sec \u{2014} decode error"
                    .to_string(),
                true
            ))
        );

        assert_eq!(rewrite_build_line("plain log line", &root.0), None);
        assert_eq!(rewrite_build_line("ABGEN_BUILD not-json", &root.0), None);
    }

    #[test]
    fn gpu_chatter_folds_into_one_backend_word() {
        let qual = std::sync::Mutex::new(GpuQual::default());
        for absorbed in [
            "abgen-gpu: qualification backend=cuda qualified=false reason=init failed: gpu init: loading the CUDA driver library failed (no NVIDIA driver?)",
            "abgen-gpu: qualification backend=wgpu qualified=false reason=init failed: no wgpu adapter",
            "abgen-gpu: qualification backend=auto qualified=false reason=auto: cuda backend disabled: init failed",
            "warning: no GPU available (auto: cuda backend disabled); continuing on CPU",
            "abgen-gpu: wgpu adapter: NVIDIA T4 (Vulkan)",
            "abgen-gpu: macOS default is CPU (integrated Metal is slower than the CPU for BC7); set ABGEN_GPU=1 or ABGEN_GPU_BACKEND=wgpu to force the GPU",
        ] {
            assert!(absorb_gpu_chatter(absorbed, &qual), "{absorbed}");
        }
        assert_eq!(qual.lock().unwrap().label(), "CPU");

        assert!(absorb_gpu_chatter(
            "abgen-gpu: qualification backend=wgpu qualified=true reason=-",
            &qual
        ));
        assert_eq!(qual.lock().unwrap().label(), "GPU");
        assert!(absorb_gpu_chatter(
            "abgen-gpu: qualification backend=cuda qualified=true reason=-",
            &qual
        ));
        assert_eq!(qual.lock().unwrap().label(), "CUDA", "cuda outranks wgpu");

        for passes_through in [
            "abgen-gpu: GPU init panicked; continuing on CPU",
            "error: ABGEN_GPU set but no GPU available: no adapter",
            "2026-08-26T00:00:00 INFO abgen: serving",
        ] {
            assert!(
                !absorb_gpu_chatter(passes_through, &qual),
                "{passes_through}"
            );
        }
    }

    #[test]
    fn three_quarter_cpus_is_at_least_one_and_leaves_headroom() {
        let n = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap();
        let q = three_quarter_cpus();
        assert!(q >= 1);
        assert!(q <= n);
        if n >= 4 {
            assert!(q < n, "must leave at least a quarter of {n} cores free");
        }
        assert_eq!((4usize * 3).div_ceil(4), 3);
        assert_eq!((18usize * 3).div_ceil(4), 14);
        assert_eq!(3usize.div_ceil(4), 1);
    }

    #[test]
    fn resolve_bin_lands_on_the_embedded_abgen_without_any_install() {
        let home = tempfile::tempdir().unwrap();
        let (bin, source) = picked_without_env(home.path());
        assert_eq!(source, Source::Embedded, "resolved to {}", bin.display());
        assert!(bin.is_file(), "{} is not a file", bin.display());
        assert!(bin.starts_with(home.path()), "{}", bin.display());
    }

    #[cfg(unix)]
    #[test]
    #[allow(unsafe_code, reason = "probes the process group with kill(2)")]
    fn kill_process_group_reaps_leader_and_grandchildren() {
        use std::io::BufRead;
        use std::os::unix::process::CommandExt;
        // Leader and grandchild both block reading a pipe the test holds, so
        // they live until killed; the grandchild's pid on stdout says it runs.
        let mut child = std::process::Command::new("/bin/sh")
            .args([
                "-c",
                "exec 3<&0; cat <&3 >/dev/null & echo $!; exec cat >/dev/null",
            ])
            .process_group(0)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        // Held past the checks below: its end of file would end both on its own.
        let held = child.stdin.take();
        let pgid = crate::casts::pid_i32(child.id()).unwrap();
        let mut line = String::new();
        std::io::BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        let grandchild: i32 = line.trim().parse().expect("the grandchild's pid");
        // SAFETY: kill(2) takes plain integers and reads no memory of ours.
        assert_eq!(unsafe { libc::kill(-pgid, 0) }, 0, "group must be alive");
        assert_eq!(
            // SAFETY: kill(2) takes plain integers and reads no memory of ours.
            unsafe { libc::kill(grandchild, 0) },
            0,
            "grandchild must be alive"
        );

        crate::children::kill_process_group(pgid);
        let leader =
            crate::test_wait::until_blocking(Duration::from_secs(10), || child.try_wait().unwrap())
                .expect("the leader outlived kill_process_group");
        assert!(!leader.success(), "leader died by signal");

        let gone = crate::test_wait::until_blocking(Duration::from_secs(10), || {
            // SAFETY: kill(2) takes plain integers and reads no memory of ours.
            (unsafe { libc::kill(-pgid, 0) } != 0).then_some(())
        });
        assert!(
            gone.is_some(),
            "process group {pgid} still alive after kill_process_group"
        );
        drop(held);
        crate::children::kill_process_group(0);
        crate::children::kill_process_group(pgid);
    }
}
