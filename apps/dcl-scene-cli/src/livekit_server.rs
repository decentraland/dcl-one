//! The LiveKit server a preview runs by default: what turns its comms rooms
//! into voice rooms with nothing installed. One process per preview with a
//! random API secret of its own, on 7880/7881/7882 (signalling, media over
//! TCP, media over UDP) or the next free trio — 7883/7884/7885 beside a running
//! system LiveKit — killed with the preview.
//!
//! A preview that answers this machine alone ([`Reach::ThisMachine`], the
//! default of `start`) has its server listen on 127.0.0.1 only, on Linux:
//! signalling and media over UDP, offered to the client as a loopback
//! address, which an explorer on the same machine reaches from any of its
//! interfaces. Media over TCP exists for networks that drop UDP, which the
//! loopback interface is not, so that port stays closed. That is the case
//! measured: on Linux, two native Explorers and a browser carried chat,
//! voice and avatars through such a server as they do through one on every
//! interface.
//!
//! On every other system ([`serves`]) the server keeps its ports on every
//! interface until a run there shows the same, and the `Voice:` line names
//! that listener when the server has answered ([`listener_note`]). No run on
//! those systems backs what follows; it is what is expected. Windows is
//! expected to ask about livekit-server once. An explorer binds its media
//! sockets to its interfaces' addresses, and a socket bound to a LAN address
//! is not known to reach 127.0.0.1 there (on Windows it is expected to fail
//! with WSAEADDRNOTAVAIL), which would lose it voice and comms with a server
//! on the loopback address alone. This process tries the ports on the
//! preview's own address in either case ([`pick_ports`]): it binds nothing
//! wider than its preview, so Windows is expected to ask nothing about
//! dcl-scene-cli for a preview on 127.0.0.1.
//! `start --livekit-url` names a server elsewhere instead; `--no-livekit`
//! keeps the built-in ws-room.

use crate::netinfo::Reach;
use std::net::Ipv4Addr;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

pub const DEFAULT_PORT: u16 = 7880;
/// The API key the preview mints with; the secret is per run.
pub const API_KEY: &str = "dcl-scene-cli";
/// Set to run a livekit-server other than the embedded one (or the one on
/// PATH, when this build embeds none).
pub const BIN_ENV: &str = "LIVEKIT_SERVER_BIN";
const READY_TIMEOUT: Duration = Duration::from_secs(15);
/// The wait between readiness probes while the server is expected any
/// moment. It answers within a few tens of milliseconds and the preview
/// serves nothing until it does, so the wait that overshoots is startup time.
const READY_POLL: Duration = Duration::from_millis(2);
/// After this long the server is slow rather than starting, and the wait
/// doubles up to a second.
const READY_EAGER: Duration = Duration::from_millis(250);
/// How far past `DEFAULT_PORT` a busy machine is searched for a free trio.
const PORT_SEARCH: u16 = 200;

/// Who the server of a preview of `preview` reach answers: the same on
/// Linux, where a server for this machine alone was measured with clients;
/// the network on every other system (the module's documentation says why).
pub fn serves(preview: Reach) -> Reach {
    serves_where(cfg!(target_os = "linux"), preview)
}

/// [`serves`], given whether this system is one where a server for this
/// machine alone was measured.
fn serves_where(measured: bool, preview: Reach) -> Reach {
    match measured {
        true => preview,
        false => Reach::Network,
    }
}

/// What the `Voice:` line adds about where the built-in server listens,
/// printed when the server has answered and so about a server that runs:
/// that it listens wider than its preview does ([`serves`]), and, on Windows,
/// that the firewall asks about livekit-server as well when other machines
/// are to reach it. Empty where neither holds.
pub fn listener_note(preview: Reach) -> String {
    listener_note_where(serves(preview), preview, cfg!(windows))
}

fn listener_note_where(serves: Reach, preview: Reach, windows: bool) -> String {
    let mut note = String::new();
    if serves != preview {
        note.push_str(&format!(
            "; livekit-server listens on {}, wider than this preview",
            serves.bind_ip()
        ));
    }
    if windows && serves == Reach::Network {
        note.push_str("; Windows Firewall asks about livekit-server too");
    }
    note
}

/// A server that answered its health check. Dropping it stops the process;
/// [`kill_group`] reaches anything it spawned as well.
pub struct Running {
    pub bin: PathBuf,
    pub source: Source,
    pub port: u16,
    /// Media over TCP. None for a server that answers this machine alone:
    /// it opens no such port.
    pub tcp_port: Option<u16>,
    pub udp_port: u16,
    api_secret: String,
}

impl Drop for Running {
    fn drop(&mut self) {
        // A drop does not wait: the way out of `start` does ([`kill_group`]).
        crate::children::LIVEKIT.kill();
    }
}

impl Running {
    pub fn api_secret(&self) -> &str {
        &self.api_secret
    }
}

/// Stops the running server and, where the system has process groups, what
/// it started, for the way out of `start`: `kill_on_drop` fires on a clean
/// drop only. The server is gone when this returns, so the folder it ran
/// from can be removed.
pub fn kill_group() {
    crate::children::LIVEKIT.stop();
}

/// Async counterpart of [`kill_group`] that does not block tokio worker threads.
pub async fn kill_group_async() {
    crate::children::LIVEKIT.stop_async().await;
}

use crate::exec_file::{Source, Tool};

/// Which livekit-server `start` runs, or None for comms on the built-in
/// ws-room: the one named in `LIVEKIT_SERVER_BIN`, else the embedded one, else
/// (a build that embeds none) one on PATH (brew's on macOS)
/// ([`crate::exec_file::pick`]); with none of them one line says that voice
/// is off, in every mode. An embedded server that cannot be unpacked anywhere
/// does not stop the preview: the server on PATH runs in its place, or none,
/// and one line says which and why ([`crate::private_cache::stand_in`]).
pub fn resolve_bin() -> Option<Tool> {
    let picked = crate::exec_file::pick(
        BIN_ENV,
        std::env::var(BIN_ENV).ok(),
        crate::livekit_embed::ensure_extracted,
        || crate::exec_file::on_path("livekit-server"),
        || crate::ux::note(NO_SERVER_NOTE),
    );
    match picked {
        Ok(tool) => tool,
        Err(failed) => crate::private_cache::stand_in(
            &crate::livekit_embed::TREE,
            "livekit-server",
            "voice off, comms stay on the built-in ws-room",
            &failed,
        )
        .map(|path| (path, Source::OnPath)),
    }
}

/// The ports of one server: signalling, media over TCP (a server for the
/// network alone opens it) and media over UDP.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Ports {
    pub port: u16,
    pub tcp_port: Option<u16>,
    pub udp_port: u16,
}

/// The ports of the server of a preview of `preview` reach, from `first` up
/// ([`search`]), each tried on the preview's address: this process never
/// binds wider than its preview does. Where the server binds wider than
/// that ([`serves`]), a UDP port another program holds on another interface
/// is found by the server alone, which then does not start, and [`spawn`]
/// names the port.
pub fn pick_ports(first: u16, preview: Reach) -> Option<Ports> {
    let on = preview.bind_ip();
    search(first, serves(preview), tcp_free_on(on), udp_free_on(on))
}

/// Whether nothing listens on `ip`:port over TCP: a connection tells what a
/// bind alone does not ([`crate::netinfo::tcp_port_free`]).
fn tcp_free_on(ip: Ipv4Addr) -> impl Fn(u16) -> bool {
    move |port| crate::netinfo::tcp_port_free(ip.into(), port).is_ok()
}

/// Whether `ip`:port binds over UDP, where nothing answers a probe.
fn udp_free_on(ip: Ipv4Addr) -> impl Fn(u16) -> bool {
    move |port| std::net::UdpSocket::bind((ip, port)).is_ok()
}

/// The first `base` at or after `first` with `base` free over TCP, `base+2`
/// free over UDP and, for a server that `serves` the network, `base+1` free
/// over TCP (one for this machine alone does not open it; the number is
/// skipped all the same).
fn search(
    first: u16,
    serves: Reach,
    tcp_free: impl Fn(u16) -> bool,
    udp_free: impl Fn(u16) -> bool,
) -> Option<Ports> {
    (first..first.saturating_add(PORT_SEARCH))
        .filter(|base| base.checked_add(2).is_some())
        .find(|&base| {
            tcp_free(base)
                && (serves == Reach::ThisMachine || tcp_free(base + 1))
                && udp_free(base + 2)
        })
        .map(|base| Ports {
            port: base,
            tcp_port: (serves == Reach::Network).then_some(base + 1),
            udp_port: base + 2,
        })
}

/// The line of a server that answered on other ports than the ones asked
/// for, because another program has one of those. It names the ports the
/// server opened and no other: one for this machine alone opens no port for
/// media over TCP.
fn moved_note(first: u16, ports: Ports) -> Option<String> {
    let opened = |base: u16| match ports.tcp_port {
        Some(_) => format!("{base}, {} and {}", base + 1, base + 2),
        None => format!("{base} and {}", base + 2),
    };
    (ports.port != first).then(|| {
        format!(
            "Voice: livekit-server takes ports {}: one of {} is taken by another program",
            opened(ports.port),
            opened(first)
        )
    })
}

/// What the line of a server that exited before answering adds where the
/// server binds wider than its ports were tried ([`pick_ports`]): the port
/// that this process could not see taken, and the way around it. The try
/// binds the preview's address; a port another program holds on every
/// interface or on another one passes that try where the system lets both
/// bind (Windows is expected to, for 127.0.0.1 beside 0.0.0.0; no run there
/// has shown it), the server then fails to bind it and exits, and the
/// preview has no voice.
fn unseen_port_note(serves: Reach, preview: Reach, ports: Ports) -> String {
    match serves == preview {
        true => String::new(),
        false => format!(
            "; UDP port {} may be held by another program on every interface or on another one, \
             which the try on {} does not see: voice is off until it is freed, or pass --livekit-url",
            ports.udp_port,
            preview.bind_ip()
        ),
    }
}

/// livekit-server's YAML, passed whole through `LIVEKIT_CONFIG` so the secret
/// never shows in `ps`. No STUN (`use_external_ip: false`): peers are on this
/// machine or its LAN, and a public server is `--livekit-url`'s job.
///
/// For this machine alone the media side is told to use the loopback
/// interface and to offer it: without `node_ip`, `ips` and
/// `enable_loopback_candidate` the server opens its UDP port on every
/// interface and offers those addresses, whatever `bind_addresses` says.
///
/// A server with no port for media over TCP is told `tcp_port: 0`, which is
/// how livekit-server spells "none".
pub fn config_yaml(ports: Ports, api_key: &str, api_secret: &str, reach: Reach) -> String {
    let Ports {
        port,
        tcp_port,
        udp_port,
    } = ports;
    let bind = reach.bind_ip();
    let tcp_port = tcp_port.unwrap_or(0);
    let rtc = match reach {
        Reach::Network => {
            format!("  tcp_port: {tcp_port}\n  udp_port: {udp_port}\n  use_external_ip: false\n")
        }
        Reach::ThisMachine => format!(
            "  tcp_port: {tcp_port}\n  udp_port: {udp_port}\n  use_external_ip: false\n  \
             node_ip: 127.0.0.1\n  enable_loopback_candidate: true\n  \
             ips:\n    includes:\n      - 127.0.0.0/8\n"
        ),
    };
    format!(
        "port: {port}\n\
         bind_addresses:\n  - \"{bind}\"\n\
         rtc:\n{rtc}\
         keys:\n  {api_key}: {api_secret}\n\
         logging:\n  level: warn\n"
    )
}

/// What a preview says when it has no livekit-server to run: a build for a
/// system none is embedded for (macOS), with none on PATH.
const NO_SERVER_NOTE: &str = "voice off \u{2014} this build embeds no livekit-server for this platform and PATH has none \
     (brew install livekit, or set LIVEKIT_SERVER_BIN, or pass --livekit-url); comms stay on the built-in ws-room";

fn random_secret() -> String {
    let bytes: [u8; 32] = rand::random();
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Starts the server [`resolve_bin`] gave, for a preview of `reach`, and
/// waits for its health check. Which address it listens on is decided here
/// ([`serves`]) and given back on [`Running`]. Every way this can fail is said
/// on stderr once, and the caller keeps the built-in ws-room. An embedded
/// server that the system refuses to start where it was unpacked is started
/// once more from the run's temporary folder
/// ([`crate::private_cache::retry_in_temporary`]).
pub async fn spawn((bin, source): Tool, first_port: u16, reach: Reach) -> Option<Running> {
    let serves = serves(reach);
    // Off the threads that serve: each port tried is a connection.
    let picked = tokio::task::spawn_blocking(move || pick_ports(first_port, reach));
    let Some(ports) = picked.await.ok().flatten() else {
        crate::ux::note_stderr(format!(
            "voice off \u{2014} no free port trio from {first_port} up for livekit-server; comms stay on the built-in ws-room"
        ));
        return None;
    };
    let api_secret = random_secret();
    let config = config_yaml(ports, API_KEY, &api_secret, serves);
    let command = |bin: &Path| {
        let mut cmd = tokio::process::Command::new(bin);
        #[cfg(unix)]
        cmd.process_group(0);
        die_with_parent(&mut cmd);
        cmd.env("LIVEKIT_CONFIG", &config)
            .env_remove("LIVEKIT_KEYS")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        cmd
    };
    let elsewhere: Option<crate::children::Elsewhere> = match source {
        Source::Embedded => Some(crate::livekit_embed::retry_in_temporary),
        Source::Named(_) | Source::OnPath => None,
    };
    // It leads a process group of its own where the system has them.
    let kept = &crate::children::LIVEKIT;
    let (bin, started) = crate::children::start(kept, cfg!(unix), bin, command, elsewhere).await;
    let started = match started {
        Ok(c) => c,
        Err(e) => {
            crate::ux::note_stderr(format!(
                "voice off \u{2014} {} failed to start: {e}; comms stay on the built-in ws-room",
                bin.display()
            ));
            return None;
        }
    };
    if let Some(out) = started.stdout {
        relay(out);
    }
    if let Some(err) = started.stderr {
        relay(err);
    }
    let ended = started.ended;

    let health = format!("http://127.0.0.1:{}/", ports.port);
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(2))
        .build()
        .ok()?;
    let began = Instant::now();
    let deadline = began + READY_TIMEOUT;
    let mut delay = READY_POLL;
    loop {
        let ended_with = *ended.borrow();
        if let Some(status) = ended_with {
            let exited = match status {
                Some(status) => format!("exited ({status})"),
                None => "exited".to_string(),
            };
            crate::ux::note_stderr(format!(
                "voice off \u{2014} {} {exited} before answering on {health}{}; comms stay on the built-in ws-room",
                bin.display(),
                unseen_port_note(serves, reach, ports)
            ));
            return None;
        }
        if let Ok(res) = client.get(&health).send().await
            && res.status().is_success()
        {
            break;
        }
        if Instant::now() >= deadline {
            crate::ux::note_stderr(format!(
                "voice off \u{2014} {} did not answer on {health} within {}; comms stay on the built-in ws-room",
                bin.display(),
                crate::ux::fmt_elapsed(READY_TIMEOUT)
            ));
            kill_group_async().await;
            return None;
        }
        tokio::time::sleep(delay.min(deadline.saturating_duration_since(Instant::now()))).await;
        if began.elapsed() > READY_EAGER {
            delay = delay.saturating_mul(2).min(Duration::from_secs(1));
        }
    }
    // Said once the server answers: the ports it opened, not ones it tried.
    if let Some(moved) = moved_note(first_port, ports) {
        crate::ux::note_arrow(moved);
    }
    Some(Running {
        bin,
        source,
        port: ports.port,
        tcp_port: ports.tcp_port,
        udp_port: ports.udp_port,
        api_secret,
    })
}

/// A preview that is killed outright (SIGKILL, a crash, a test harness'
/// `Child::kill`) never reaches `kill_group`; on Linux the kernel then
/// delivers this signal to the server for it, so no livekit-server outlives
/// its preview holding the port trio. Elsewhere `kill_on_drop` and the
/// process group are all there is.
#[cfg(target_os = "linux")]
#[allow(unsafe_code, reason = "sets the parent-death signal before exec")]
fn die_with_parent(cmd: &mut tokio::process::Command) {
    // SAFETY: prctl is async-signal-safe and touches no state of ours.
    unsafe {
        cmd.pre_exec(|| {
            if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) == 0 {
                Ok(())
            } else {
                Err(std::io::Error::last_os_error())
            }
        });
    }
}

#[cfg(not(target_os = "linux"))]
fn die_with_parent(_cmd: &mut tokio::process::Command) {}

/// The server's own log, at warn level: a refused token or a media port it
/// could not open is worth a line, everything else only under --verbose.
fn relay<R>(reader: R)
where
    R: tokio::io::AsyncRead + Unpin + Send + 'static,
{
    use tokio::io::AsyncBufReadExt;
    tokio::spawn(async move {
        let mut lines = tokio::io::BufReader::new(reader).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if crate::ux::verbose() || worth_a_line(&line) {
                crate::ux::note_stderr(format!("livekit: {}", line.trim_end()));
            }
        }
    });
}

/// A warning or an error of the server, but for the one it logs at every start
/// on Windows and macOS, where it has no CPU meter: that only turns off a
/// capacity limit a preview does not have.
fn worth_a_line(line: &str) -> bool {
    (line.contains("WARN") || line.contains("ERROR"))
        && !line.contains("CPU monitoring unsupported on current platform")
}

/// What the banner says about a running server.
pub fn describe(running: &Running, version: &str) -> String {
    let which = match running.source {
        Source::Embedded => format!("embedded livekit-server {version}"),
        other => format!("livekit-server from {}", other.label()),
    };
    match running.tcp_port {
        None => format!(
            "{which} on port {} (media: udp {})",
            running.port, running.udp_port
        ),
        Some(tcp) => format!(
            "{which} on port {} (media: tcp {tcp}, udp {})",
            running.port, running.udp_port
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_carries_ports_key_and_secret_at_warn_level() {
        let ports = Ports {
            port: 7880,
            tcp_port: Some(7881),
            udp_port: 7882,
        };
        let yaml = config_yaml(ports, "dcl-scene-cli", "s3cret", Reach::Network);
        assert!(!yaml.contains("127.0.0.1"), "{yaml}");
        for line in [
            "port: 7880",
            "  tcp_port: 7881",
            "  udp_port: 7882",
            "  use_external_ip: false",
            "  dcl-scene-cli: s3cret",
            "  level: warn",
            "  - \"0.0.0.0\"",
        ] {
            assert!(yaml.contains(line), "missing {line:?} in:\n{yaml}");
        }
    }

    /// The server of a preview of this machine alone has each of its ports
    /// on 127.0.0.1, and its media side offers that address.
    #[test]
    fn a_server_for_this_machine_alone_listens_on_the_loopback_address_only() {
        let ports = Ports {
            port: 7880,
            tcp_port: None,
            udp_port: 7882,
        };
        let yaml = config_yaml(ports, "dcl-scene-cli", "s3cret", Reach::ThisMachine);
        assert!(!yaml.contains("0.0.0.0"), "{yaml}");
        for line in [
            "port: 7880",
            "  - \"127.0.0.1\"",
            "  tcp_port: 0",
            "  udp_port: 7882",
            "  use_external_ip: false",
            "  node_ip: 127.0.0.1",
            "  enable_loopback_candidate: true",
            "      - 127.0.0.0/8",
            "  dcl-scene-cli: s3cret",
        ] {
            assert!(yaml.contains(line), "missing {line:?} in:\n{yaml}");
        }
    }

    /// The media-over-TCP port is not opened for this machine alone, so one
    /// that is taken does not move the server; a server for the network
    /// needs it, and a taken UDP port moves either.
    #[test]
    fn the_trio_moves_past_a_taken_port_the_server_would_open() {
        let local = |udp_free: fn(u16) -> bool| {
            search(7880, Reach::ThisMachine, |port| port != 7881, udp_free)
        };
        let at = |port, tcp_port| Ports {
            port,
            tcp_port,
            udp_port: port + 2,
        };
        assert_eq!(local(|_| true), Some(at(7880, None)));
        let network = search(7880, Reach::Network, |port| port != 7881, |_| true);
        assert_eq!(network, Some(at(7882, Some(7883))));
        assert_eq!(local(|port| port != 7882), Some(at(7882, None)));
        assert_eq!(search(7880, Reach::Network, |_| false, |_| true), None);
    }

    /// The ports are tried on the preview's own address, whatever the server
    /// binds: a port held on another loopback address is free on 127.0.0.1
    /// and taken on every interface, and this process binds only the first.
    #[cfg(target_os = "linux")]
    #[test]
    fn the_ports_are_tried_on_the_preview_s_address_and_no_wider() {
        // A held UDP port whose two TCP ports below it are free on
        // 127.0.0.1: another holder is tried when another program has one of
        // them, and the test fails when none of sixteen will do.
        let mut holders = Vec::new();
        let picked = (0..16).find_map(|_| {
            let hold = std::net::UdpSocket::bind(("127.0.0.2", 0)).unwrap();
            let held = hold.local_addr().unwrap().port();
            holders.push(hold);
            ports_beside(held).map(|picked| (held, picked))
        });
        let (held, picked) = picked.expect("no held port with its TCP ports free in 16 tries");
        assert_eq!(picked.map(|ports| ports.udp_port), Some(held));
    }

    /// The search of a server for the network beside a preview on 127.0.0.1,
    /// from the trio whose UDP port is `held` on another loopback address.
    /// None when one of that trio's TCP ports is taken on 127.0.0.1.
    #[cfg(target_os = "linux")]
    fn ports_beside(held: u16) -> Option<Option<Ports>> {
        let everywhere = std::net::UdpSocket::bind(("0.0.0.0", held));
        assert!(everywhere.is_err(), "{held} binds on every interface");
        let search_from = |base: u16| {
            // The trio whose UDP port is `held`, when its TCP ports are free:
            // the search of a server for the network beside a preview on
            // 127.0.0.1, with the probes of that preview's address.
            let on = Reach::ThisMachine.bind_ip();
            let free = tcp_free_on(on);
            (free(base) && free(base + 1))
                .then(|| search(base, Reach::Network, tcp_free_on(on), udp_free_on(on)))
        };
        search_from(held.checked_sub(2).expect("an ephemeral port"))
    }

    /// A server for this machine alone is the measured case, Linux; on every
    /// other system the server answers the network whatever its preview does.
    #[test]
    fn a_server_for_this_machine_alone_runs_only_where_it_was_measured() {
        assert_eq!(serves_where(true, Reach::ThisMachine), Reach::ThisMachine);
        assert_eq!(serves_where(false, Reach::ThisMachine), Reach::Network);
        for measured in [true, false] {
            assert_eq!(serves_where(measured, Reach::Network), Reach::Network);
        }
        let here = cfg!(target_os = "linux");
        assert_eq!(serves(Reach::ThisMachine) == Reach::ThisMachine, here);
    }

    /// The `Voice:` line names the address of a server that listens wider
    /// than its preview, and says nothing of one that listens where the
    /// preview does. On Windows it adds that the firewall asks about the
    /// server, when the server answers the network.
    #[test]
    fn the_voice_line_names_a_server_that_listens_wider_than_its_preview() {
        let wider = listener_note_where(Reach::Network, Reach::ThisMachine, false);
        let address = Reach::Network.bind_ip().to_string();
        assert!(wider.contains(&address), "{wider}");
        for windows in [false, true] {
            let alike = listener_note_where(Reach::ThisMachine, Reach::ThisMachine, windows);
            assert_eq!(alike, "", "a server on the preview's own address");
        }
        assert_eq!(
            listener_note_where(Reach::Network, Reach::Network, false),
            ""
        );
        let asked = listener_note_where(Reach::Network, Reach::Network, true);
        assert!(
            !asked.is_empty(),
            "Windows asks about a server on the network"
        );
        let both = listener_note_where(Reach::Network, Reach::ThisMachine, true);
        assert_eq!(both, format!("{wider}{asked}"));
        let here = serves(Reach::ThisMachine) != Reach::ThisMachine || cfg!(windows);
        assert_eq!(!listener_note(Reach::ThisMachine).is_empty(), here);
    }

    /// A server that takes other ports than the first ones says which it
    /// opened and which were asked for: a server for this machine alone
    /// opens no port for media over TCP, and names none.
    #[test]
    fn ports_that_moved_are_said_in_one_line() {
        let network = |port| Ports {
            port,
            tcp_port: Some(port + 1),
            udp_port: port + 2,
        };
        assert_eq!(moved_note(7880, network(7880)), None);
        // The ports a line names, in the order it names them: the ones the
        // server opened, then the ones that were asked for.
        let named = |line: &str| -> Vec<u16> {
            line.split(|c: char| !c.is_ascii_digit())
                .filter_map(|n| n.parse().ok())
                .collect()
        };
        let moved = moved_note(7880, network(7881)).unwrap();
        assert_eq!(named(&moved), [7881, 7882, 7883, 7880, 7881, 7882]);
        assert_eq!(moved.lines().count(), 1);
        let local = Ports {
            port: 7883,
            tcp_port: None,
            udp_port: 7885,
        };
        let moved = moved_note(7880, local).unwrap();
        assert_eq!(named(&moved), [7883, 7885, 7880, 7882]);
    }

    /// Where the server binds wider than its ports were tried, the line of a
    /// server that exited before answering names the UDP port and the way
    /// around it; where the two are alike it adds nothing.
    #[test]
    fn a_server_that_exits_names_the_port_this_process_could_not_see() {
        let ports = Ports {
            port: 7880,
            tcp_port: Some(7881),
            udp_port: 7882,
        };
        let unseen = unseen_port_note(Reach::Network, Reach::ThisMachine, ports);
        for part in ["UDP port 7882", "127.0.0.1", "--livekit-url"] {
            assert!(unseen.contains(part), "{part}: {unseen}");
        }
        for reach in [Reach::ThisMachine, Reach::Network] {
            assert_eq!(unseen_port_note(reach, reach, ports), "");
        }
    }

    #[test]
    fn the_server_s_line_about_its_cpu_meter_is_not_shown() {
        let cpu = "2026-12-08T17:08:10.866Z\tERROR\tlivekit\thwstats/cpu_null.go:38\tCPU monitoring unsupported on current platform. Server capacity management will be disabled";
        assert!(!worth_a_line(cpu));
        assert!(worth_a_line(
            "2026-12-08T17:08:10Z\tERROR\tlivekit\tcould not open the media port"
        ));
        assert!(worth_a_line(
            "2026-12-08T17:08:10Z\tWARN\tlivekit\ttoken refused"
        ));
        assert!(!worth_a_line(
            "2026-12-08T17:08:10Z\tINFO\tlivekit\tstarting"
        ));
    }

    #[test]
    fn a_taken_port_moves_the_whole_trio_up() {
        let hold = std::net::TcpListener::bind(("0.0.0.0", 0)).unwrap();
        let taken = hold.local_addr().unwrap().port();
        if taken > u16::MAX - 4 {
            return;
        }
        let first = pick_ports(taken, Reach::Network).expect("some trio above the held port");
        let p = first.port;
        assert!(p > taken, "{p} must skip the held {taken}");
        assert_eq!((first.tcp_port, first.udp_port), (Some(p + 1), p + 2));
        let hold_udp = std::net::UdpSocket::bind(("0.0.0.0", p + 2)).unwrap();
        let p2 = pick_ports(taken, Reach::Network)
            .expect("another trio")
            .port;
        assert!(
            p2 > p,
            "{p2} must skip the trio whose udp port {} is held",
            p + 2
        );
        drop(hold_udp);
    }

    #[test]
    fn secrets_are_64_hex_chars_and_never_repeat() {
        let a = random_secret();
        let b = random_secret();
        assert_eq!(a.len(), 64);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }

    /// With no server at all, the line that says voice is off is the only
    /// word a preview without voice gets: it names the two ways to one.
    #[test]
    fn the_line_of_a_preview_with_no_server_names_what_brings_voice() {
        assert!(NO_SERVER_NOTE.starts_with("voice off"));
        assert!(NO_SERVER_NOTE.contains("brew install livekit"));
        assert_eq!(NO_SERVER_NOTE.lines().count(), 1);
    }

    #[test]
    fn a_missing_name_on_path_is_none() {
        let found = crate::exec_file::on_path("dcl-scene-cli-no-such-binary-xyz");
        assert_eq!(found, None);
    }
}
