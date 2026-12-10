use std::net::Ipv4Addr;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum IfaceClass {
    Loopback,
    Lan,
    Overlay,
    Bridge,
    LinkLocal,
}

#[derive(Debug, Clone)]
pub struct Iface {
    pub name: String,
    pub ip: Ipv4Addr,
    pub class: IfaceClass,
}

impl Iface {
    pub fn new(name: &str, ip: Ipv4Addr) -> Self {
        Iface {
            name: name.to_string(),
            class: classify(name, ip),
            ip,
        }
    }
}

const BRIDGE_NAME_PREFIXES: [&str; 4] = ["docker", "br-", "veth", "virbr"];

pub fn classify(name: &str, ip: Ipv4Addr) -> IfaceClass {
    let o = ip.octets();
    if ip.is_loopback() {
        return IfaceClass::Loopback;
    }
    if o[0] == 169 && o[1] == 254 {
        return IfaceClass::LinkLocal;
    }
    if BRIDGE_NAME_PREFIXES.iter().any(|p| name.starts_with(p)) {
        return IfaceClass::Bridge;
    }
    if o[0] == 100 && (64..=127).contains(&o[1]) {
        return IfaceClass::Overlay;
    }
    if o[0] == 172 && (17..=31).contains(&o[1]) {
        return IfaceClass::Bridge;
    }
    IfaceClass::Lan
}

/// Who a preview answers, and so which address its listener and the
/// livekit-server beside it bind. The preview decides it once and hands it to
/// whatever lists an address, probes a port or starts a server.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Reach {
    /// This machine: 127.0.0.1.
    ThisMachine,
    /// This machine and its network: every interface, 0.0.0.0.
    Network,
}

impl Reach {
    /// The address a listener of this reach binds, and the banner names.
    pub fn bind_ip(self) -> Ipv4Addr {
        match self {
            Reach::ThisMachine => Ipv4Addr::LOCALHOST,
            Reach::Network => Ipv4Addr::UNSPECIFIED,
        }
    }
}

/// What a preview of [`Reach::ThisMachine`] says where an address for another
/// machine would stand: the banner's `Network:` row, and the answer to a
/// request that needs such an address.
pub const THIS_MACHINE_ONLY: &str = "this machine only; start --lan opens the preview to the network, \
     start --mobile also prints a QR code for a phone";

/// The same for a signing page (`deploy`, the `world` commands), whose
/// options are its own.
const SIGNING_THIS_MACHINE_ONLY: &str = "this machine only; to sign from another device, run the \
     command again with DCL_SCENE_CLI_LINKER_HOST=0.0.0.0";

/// The command a server belongs to: `start`'s preview, or a signing page
/// (`deploy`'s, which serves the preview's routes, and the `world`
/// commands'). Each names its own way to open it to another machine.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Served {
    Preview,
    Signing,
}

impl Served {
    /// "this preview answers this machine only; …", for a request that asked
    /// for more.
    pub fn answers_this_machine_only(self) -> String {
        match self {
            Served::Preview => format!("this preview answers {THIS_MACHINE_ONLY}"),
            Served::Signing => format!("this signing page answers {SIGNING_THIS_MACHINE_ONLY}"),
        }
    }
}

/// The addresses a preview of `reach` can be reached at: every IPv4 address
/// of the machine, or the loopback ones alone for [`Reach::ThisMachine`], so
/// no banner, page or QR code names an address that would refuse the
/// connection. This is the one place the reach decides an address: what reads
/// the list reads the reach only to say why it holds no LAN address.
pub fn enumerate(reach: Reach) -> Vec<Iface> {
    reachable(machine_addresses(), reach)
}

fn reachable(mut all: Vec<Iface>, reach: Reach) -> Vec<Iface> {
    all.retain(|iface| reach == Reach::Network || iface.class == IfaceClass::Loopback);
    all
}

/// How long [`answers_on`] waits. A closed loopback port refuses at
/// once on Linux and macOS. Where a refused connection is tried again before
/// it fails, as Windows does, this is the cost of each port tried.
const LOOPBACK_PROBE: std::time::Duration = std::time::Duration::from_millis(200);

/// Whether something accepts a TCP connection on `ip`:`port`: a listener on
/// that address or on every interface, of any program. Binding is not proof
/// that a port is free: Windows lets a socket bind 127.0.0.1:`port` beside
/// another program's listener on 0.0.0.0:`port`, and the two then share the
/// port. A connection is not a listener, so the probe raises no firewall
/// dialog.
pub fn answers_on(ip: std::net::IpAddr, port: u16) -> bool {
    let addr = std::net::SocketAddr::new(ip, port);
    std::net::TcpStream::connect_timeout(&addr, LOOPBACK_PROBE).is_ok()
}

/// The address to ask whether a listener on `ip` would share its port with
/// another program's: `ip` itself when it is one address, since a listener
/// on another address of the machine does not take that one's port; the
/// loopback address of its family when `ip` is every interface.
fn probe_address(ip: std::net::IpAddr) -> std::net::IpAddr {
    match ip {
        std::net::IpAddr::V4(v4) if v4.is_unspecified() => Ipv4Addr::LOCALHOST.into(),
        std::net::IpAddr::V6(v6) if v6.is_unspecified() => std::net::Ipv6Addr::LOCALHOST.into(),
        one => one,
    }
}

/// Ok when nothing listens on `port` over TCP where a listener on `ip` would
/// ([`probe_address`], [`answers_on`]) and `ip`:`port` binds: a bind alone
/// does not tell the first. A port that answers is `AddrInUse`, as one that
/// does not bind for that reason is. The connection can wait
/// ([`LOOPBACK_PROBE`]): a caller on an async thread runs this on a blocking
/// one.
pub fn tcp_port_free(ip: std::net::IpAddr, port: u16) -> std::io::Result<()> {
    if answers_on(probe_address(ip), port) {
        return Err(std::io::ErrorKind::AddrInUse.into());
    }
    std::net::TcpListener::bind((ip, port)).map(drop)
}

fn machine_addresses() -> Vec<Iface> {
    let mut out: Vec<Iface> = if_addrs::get_if_addrs()
        .unwrap_or_default()
        .iter()
        .filter_map(|a| match a.ip() {
            std::net::IpAddr::V4(ip) => Some(Iface::new(&a.name, ip)),
            _ => None,
        })
        .collect();
    out.sort_by_key(|i| i.class);
    out
}

pub fn share_ip(ifaces: &[Iface]) -> Option<Ipv4Addr> {
    [IfaceClass::Lan, IfaceClass::Overlay, IfaceClass::Bridge]
        .iter()
        .find_map(|c| ifaces.iter().find(|i| i.class == *c).map(|i| i.ip))
}

pub fn nat_vm_guest(ifaces: &[Iface]) -> bool {
    let routable: Vec<&Iface> = ifaces
        .iter()
        .filter(|i| !matches!(i.class, IfaceClass::Loopback | IfaceClass::LinkLocal))
        .collect();
    routable.len() == 1 && routable[0].ip == Ipv4Addr::new(10, 0, 2, 15)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(s: &str) -> Ipv4Addr {
        s.parse().unwrap()
    }

    /// A preview that answers this machine alone offers no LAN address.
    #[test]
    fn a_local_only_preview_has_only_the_loopback_address() {
        let all = || {
            vec![
                Iface::new("lo", ip("127.0.0.1")),
                Iface::new("eth0", ip("10.1.2.20")),
                Iface::new("wg0", ip("100.101.102.103")),
            ]
        };
        assert_eq!(reachable(all(), Reach::Network).len(), 3);
        let local = reachable(all(), Reach::ThisMachine);
        assert_eq!(local.len(), 1);
        assert_eq!(local[0].class, IfaceClass::Loopback);
        assert_eq!(share_ip(&local), None);
    }

    /// A listener on every interface answers on the loopback address, as
    /// one on that address does: the probe sees both without binding
    /// anything. A port that is bound and not listened on does not answer.
    #[tokio::test]
    async fn a_listener_on_every_interface_answers_on_the_loopback_address() {
        let loopback = Ipv4Addr::LOCALHOST.into();
        for ip in [Ipv4Addr::UNSPECIFIED, Ipv4Addr::LOCALHOST] {
            let hold = std::net::TcpListener::bind((ip, 0)).expect("a free port");
            let port = hold.local_addr().unwrap().port();
            assert!(answers_on(loopback, port), "{ip}:{port} is held");
        }
        // Bound, so that no other test takes the port meanwhile, and silent.
        let bound = tokio::net::TcpSocket::new_v4().unwrap();
        bound.bind((Ipv4Addr::UNSPECIFIED, 0).into()).unwrap();
        let port = bound.local_addr().unwrap().port();
        assert!(!answers_on(loopback, port), "nothing listens on {port}");
    }

    /// A listener on one address is asked for at that address: a port another
    /// program listens on at 127.0.0.1 alone is free for a listener on
    /// another address of the machine, and taken for one on 127.0.0.1 or on
    /// every interface.
    #[test]
    fn a_port_is_tried_where_the_listener_would_be() {
        use std::net::IpAddr;
        let other: IpAddr = Ipv4Addr::new(127, 0, 0, 2).into();
        let loopback: IpAddr = Ipv4Addr::LOCALHOST.into();
        let everywhere: IpAddr = Ipv4Addr::UNSPECIFIED.into();
        assert_eq!(probe_address(other), other);
        assert_eq!(probe_address(loopback), loopback);
        assert_eq!(probe_address(everywhere), loopback);
        let v6: IpAddr = std::net::Ipv6Addr::UNSPECIFIED.into();
        assert_eq!(
            probe_address(v6),
            IpAddr::from(std::net::Ipv6Addr::LOCALHOST)
        );
        let hold = std::net::TcpListener::bind((loopback, 0)).expect("a free port");
        let port = hold.local_addr().unwrap().port();
        assert!(tcp_port_free(loopback, port).is_err());
        assert!(tcp_port_free(everywhere, port).is_err());
        // Another loopback address is a second address of this machine on
        // Linux; a system that has only 127.0.0.1 cannot ask this, and says so.
        match std::net::TcpListener::bind((other, 0)) {
            Ok(_) => assert!(tcp_port_free(other, port).is_ok(), "{other}:{port}"),
            Err(e) if cfg!(target_os = "linux") => panic!("{other} does not bind: {e}"),
            Err(e) => eprintln!(
                "not run: a port taken on {loopback} is free on {other} ({other} does not bind here: {e})"
            ),
        }
    }

    #[test]
    fn classify_covers_every_class() {
        use IfaceClass::*;
        for (name, addr, class) in [
            ("lo", "127.0.0.1", Loopback),
            ("eth0", "10.1.2.20", Lan),
            ("eth0", "10.1.2.3", Lan),
            ("eth0", "172.16.0.5", Lan),
            ("eth0", "203.0.113.9", Lan),
            ("eth1", "169.254.7.42", LinkLocal),
            ("wg0", "100.101.102.103", Overlay),
            ("wg0", "100.127.255.1", Overlay),
            ("eth0", "100.128.0.1", Lan),
            ("docker0", "172.17.0.1", Bridge),
            ("virbr0", "10.88.0.1", Bridge),
            ("br-abc123", "10.9.0.1", Bridge),
            ("veth99", "10.9.0.2", Bridge),
            ("eth0", "172.20.0.7", Bridge),
        ] {
            assert_eq!(classify(name, ip(addr)), class, "{name} {addr}");
        }
    }

    #[test]
    fn share_ip_prefers_lan_over_overlay_over_bridge() {
        let bridge = Iface::new("docker0", ip("172.17.0.1"));
        let overlay = Iface::new("wg0", ip("100.101.102.103"));
        let lan = Iface::new("wlan0", ip("10.1.2.20"));
        assert_eq!(
            share_ip(&[bridge.clone(), overlay.clone(), lan.clone()]),
            Some(ip("10.1.2.20"))
        );
        assert_eq!(
            share_ip(&[bridge.clone(), overlay.clone()]),
            Some(ip("100.101.102.103"))
        );
        assert_eq!(share_ip(&[bridge]), Some(ip("172.17.0.1")));
        assert_eq!(share_ip(&[Iface::new("lo", ip("127.0.0.1"))]), None);
        assert_eq!(share_ip(&[Iface::new("eth1", ip("169.254.9.9"))]), None);
    }

    #[test]
    fn nat_vm_guest_matches_only_the_qemu_default() {
        let lo = Iface::new("lo", ip("127.0.0.1"));
        let nat = Iface::new("enp0s3", ip("10.0.2.15"));
        let lan = Iface::new("enp0s8", ip("10.1.2.20"));
        assert!(nat_vm_guest(&[lo.clone(), nat.clone()]));
        assert!(!nat_vm_guest(&[lo.clone(), nat, lan]));
        assert!(!nat_vm_guest(&[lo]));
    }
}
