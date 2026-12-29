use anyhow::{Context, Result};
use dcl_preview_tunnel_protocol::{DATA_HEADER_BYTES, TRUNK_MESSAGE_MAX_BYTES};
use std::env;

/// A visitor's websocket message and its frame header fit one trunk message.
pub const WS_MESSAGE_LIMIT: usize = TRUNK_MESSAGE_MAX_BYTES - DATA_HEADER_BYTES;

#[derive(Clone, Debug)]
pub struct Config {
    pub http_host: String,
    pub http_port: u16,
    pub public_base_url: Option<String>,
    /// The operator's other sites (the node, its consoles). Tunnel pages run
    /// scripts on the relay's host, so it must share that host with none.
    pub site_origins: Vec<String>,
    pub tokens: Vec<String>,
    /// Accept trunks without a token; only for a local or test relay.
    pub allow_anonymous: bool,
    pub allow_ids: Vec<String>,
    /// Tunnel ids held at once, connected or in their reconnect grace.
    pub max_agents: usize,
    /// Open channels per connected agent.
    pub max_channels_per_agent: usize,
    pub grace_secs: u64,
    pub ping_secs: u64,
    pub open_timeout_secs: u64,
    pub body_max_bytes: usize,
    /// Seconds a proxied request body may take to arrive.
    pub body_timeout_secs: u64,
    /// Largest websocket message a visitor may send; one trunk frame carries it.
    pub ws_message_max_bytes: usize,
    /// Request body bytes one tunnel may hold in memory on their way to its
    /// agent. Websocket messages have their own room, one full message for
    /// each tunnel, so this never has to fit one.
    pub tunnel_buffer_max_bytes: usize,
    /// The same, across every tunnel of the relay.
    pub total_buffer_max_bytes: usize,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            http_host: "127.0.0.1".into(),
            http_port: 5167,
            public_base_url: None,
            site_origins: Vec::new(),
            tokens: Vec::new(),
            allow_anonymous: false,
            allow_ids: Vec::new(),
            max_agents: 256,
            max_channels_per_agent: 256,
            grace_secs: 120,
            ping_secs: 20,
            open_timeout_secs: 15,
            body_max_bytes: 8 * 1024 * 1024,
            body_timeout_secs: 60,
            ws_message_max_bytes: 1024 * 1024,
            tunnel_buffer_max_bytes: 32 * 1024 * 1024,
            total_buffer_max_bytes: 256 * 1024 * 1024,
        }
    }
}

impl Config {
    pub fn from_env() -> Result<Self> {
        Self::from_lookup(&|key| env::var(key).ok())
    }

    pub fn from_lookup(lookup: &dyn Fn(&str) -> Option<String>) -> Result<Self> {
        let defaults = Config::default();
        let opt = |k: &str| lookup(k).filter(|s| !s.is_empty());
        let http_port = match opt("HTTP_SERVER_PORT") {
            Some(raw) => raw.parse::<u16>().context("invalid HTTP_SERVER_PORT")?,
            None => defaults.http_port,
        };
        let body_max_bytes = parse_or(opt("TUNNEL_BODY_MAX_BYTES"), defaults.body_max_bytes);
        // One full-size body always fits a tunnel's budget, and one tunnel's the relay's.
        let tunnel_buffer_max_bytes = parse_or(
            opt("TUNNEL_BUFFER_MAX_BYTES"),
            defaults.tunnel_buffer_max_bytes,
        )
        .max(body_max_bytes);
        let total_buffer_max_bytes = parse_or(
            opt("TUNNEL_TOTAL_BUFFER_MAX_BYTES"),
            defaults.total_buffer_max_bytes,
        )
        .max(tunnel_buffer_max_bytes);
        let cfg = Config {
            http_host: opt("HTTP_SERVER_HOST").unwrap_or(defaults.http_host),
            http_port,
            public_base_url: opt("PUBLIC_BASE_URL").map(|s| s.trim_end_matches('/').to_string()),
            site_origins: parse_list(opt("TUNNEL_SITE_ORIGINS"))
                .into_iter()
                .chain(opt("PUBLIC_URL"))
                .collect(),
            tokens: parse_list(opt("TUNNEL_TOKENS")),
            allow_anonymous: opt("TUNNEL_ALLOW_ANONYMOUS")
                .is_some_and(|v| matches!(v.trim(), "1" | "true")),
            allow_ids: parse_list(opt("TUNNEL_ALLOW_IDS")),
            max_agents: parse_or(opt("TUNNEL_MAX_AGENTS"), defaults.max_agents).max(1),
            max_channels_per_agent: parse_or(
                opt("TUNNEL_MAX_CHANNELS"),
                defaults.max_channels_per_agent,
            )
            .max(1),
            grace_secs: parse_or(opt("TUNNEL_GRACE_SECS"), defaults.grace_secs),
            ping_secs: parse_or(opt("TUNNEL_PING_SECS"), defaults.ping_secs).max(1),
            open_timeout_secs: parse_or(
                opt("TUNNEL_OPEN_TIMEOUT_SECS"),
                defaults.open_timeout_secs,
            )
            .max(1),
            body_max_bytes,
            body_timeout_secs: parse_or(
                opt("TUNNEL_BODY_TIMEOUT_SECS"),
                defaults.body_timeout_secs,
            )
            .max(1),
            ws_message_max_bytes: parse_or(
                opt("TUNNEL_WS_MESSAGE_MAX_BYTES"),
                defaults.ws_message_max_bytes,
            )
            .min(WS_MESSAGE_LIMIT),
            tunnel_buffer_max_bytes,
            total_buffer_max_bytes,
        };
        cfg.validate()?;
        Ok(cfg)
    }

    /// Refuses an open relay: trunks need a token unless anonymous use is opted into.
    /// Refuses a shared host: tunnel pages are a creator's own HTML and script,
    /// served on the relay's origin, so that origin must hold nothing else.
    pub fn validate(&self) -> Result<()> {
        if self.tokens.is_empty() && !self.allow_anonymous {
            anyhow::bail!(
                "TUNNEL_TOKENS is empty; set it, or TUNNEL_ALLOW_ANONYMOUS=true for a local relay"
            );
        }
        let Some(base) = &self.public_base_url else {
            return Ok(());
        };
        let (host, rest) = url_host(base).context("invalid PUBLIC_BASE_URL")?;
        if !rest.is_empty() {
            anyhow::bail!(
                "PUBLIC_BASE_URL must be a bare origin (https://<tunnel-host>), not a path on \
                 another site: the relay needs its own host"
            );
        }
        if is_loopback(&host) {
            return Ok(());
        }
        for site in &self.site_origins {
            let (other, _) = site_host(site).with_context(|| {
                format!("invalid site origin {site:?} (TUNNEL_SITE_ORIGINS, PUBLIC_URL)")
            })?;
            if other == host {
                anyhow::bail!(
                    "PUBLIC_BASE_URL is on {host}, which also serves {site}: the relay needs its \
                     own host, since every tunnel page runs scripts on the relay's origin"
                );
            }
        }
        Ok(())
    }

    pub fn public_base(&self) -> String {
        self.public_base_url
            .clone()
            .unwrap_or_else(|| format!("http://{}:{}", self.http_host, self.http_port))
    }
}

/// The lowercased host of an absolute http(s) URL, and what follows its authority.
fn url_host(raw: &str) -> Result<(String, &str)> {
    let (scheme, rest) = raw
        .trim()
        .split_once("://")
        .context("expected an absolute http(s) URL")?;
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        anyhow::bail!("the scheme must be http or https");
    }
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (authority, rest) = rest.split_at(end);
    if authority.contains('@') {
        anyhow::bail!("the URL must not carry credentials");
    }
    let host = match authority.strip_prefix('[') {
        Some(v6) => v6.split_once(']').context("unterminated IPv6 host")?.0,
        None => authority
            .rsplit_once(':')
            .map_or(authority, |(host, _)| host),
    };
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() || host.contains(char::is_whitespace) {
        anyhow::bail!("the URL has no host");
    }
    Ok((host, rest))
}

/// [`url_host`] for a listed site, which may be a bare `host[:port]`.
fn site_host(raw: &str) -> Result<(String, &str)> {
    if raw.contains("://") {
        url_host(raw)
    } else {
        let (host, _) = url_host(&format!("https://{raw}"))?;
        Ok((host, ""))
    }
}

fn is_loopback(host: &str) -> bool {
    host == "localhost"
        || host
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}

fn parse_list(raw: Option<String>) -> Vec<String> {
    raw.map(|s| {
        s.split(',')
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(str::to_string)
            .collect()
    })
    .unwrap_or_default()
}

fn parse_or<T: std::str::FromStr>(raw: Option<String>, default: T) -> T {
    raw.and_then(|s| s.parse().ok()).unwrap_or(default)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_public_base_is_the_bind_address() {
        let cfg = Config::default();
        assert_eq!(cfg.public_base(), "http://127.0.0.1:5167");
        let cfg = Config {
            public_base_url: Some("https://tunnel.example".into()),
            ..Config::default()
        };
        assert_eq!(cfg.public_base(), "https://tunnel.example");
    }

    #[test]
    fn an_open_relay_needs_an_explicit_opt_in() {
        assert!(Config::default().validate().is_err());
        let anonymous = Config {
            allow_anonymous: true,
            ..Config::default()
        };
        assert!(anonymous.validate().is_ok());
        let tokened = Config {
            tokens: vec!["t".into()],
            ..Config::default()
        };
        assert!(tokened.validate().is_ok());
    }

    fn lookup(pairs: &'static [(&'static str, &'static str)]) -> impl Fn(&str) -> Option<String> {
        move |key| {
            pairs
                .iter()
                .find(|(k, _)| *k == key)
                .map(|(_, v)| v.to_string())
        }
    }

    #[test]
    fn env_parses_the_caps_and_the_anonymous_opt_in() {
        assert!(Config::from_lookup(&lookup(&[])).is_err());
        let cfg = Config::from_lookup(&lookup(&[
            ("TUNNEL_ALLOW_ANONYMOUS", "true"),
            ("TUNNEL_MAX_AGENTS", "3"),
            ("TUNNEL_MAX_CHANNELS", "0"),
        ]))
        .unwrap();
        assert!(cfg.allow_anonymous);
        assert_eq!((cfg.max_agents, cfg.max_channels_per_agent), (3, 1));
        let cfg = Config::from_lookup(&lookup(&[("TUNNEL_TOKENS", "a, b")])).unwrap();
        assert!(!cfg.allow_anonymous);
        assert_eq!(cfg.tokens, vec!["a".to_string(), "b".to_string()]);
        assert_eq!((cfg.max_agents, cfg.max_channels_per_agent), (256, 256));
        assert!(
            Config::from_lookup(&lookup(&[("TUNNEL_ALLOW_ANONYMOUS", "yes")])).is_err(),
            "only true or 1 opts in"
        );
    }

    #[test]
    fn env_parses_the_memory_limits_and_keeps_them_consistent() {
        let cfg = Config::from_lookup(&lookup(&[("TUNNEL_TOKENS", "t")])).unwrap();
        assert_eq!(cfg.body_max_bytes, 8 * 1024 * 1024);
        assert_eq!(cfg.ws_message_max_bytes, 1024 * 1024);
        assert_eq!(cfg.tunnel_buffer_max_bytes, 32 * 1024 * 1024);
        assert_eq!(cfg.total_buffer_max_bytes, 256 * 1024 * 1024);
        let cfg = Config::from_lookup(&lookup(&[
            ("TUNNEL_TOKENS", "t"),
            ("TUNNEL_BODY_MAX_BYTES", "4096"),
            ("TUNNEL_BUFFER_MAX_BYTES", "8192"),
            ("TUNNEL_TOTAL_BUFFER_MAX_BYTES", "16384"),
            ("TUNNEL_WS_MESSAGE_MAX_BYTES", "512"),
        ]))
        .unwrap();
        assert_eq!(
            (
                cfg.body_max_bytes,
                cfg.tunnel_buffer_max_bytes,
                cfg.total_buffer_max_bytes,
                cfg.ws_message_max_bytes
            ),
            (4096, 8192, 16384, 512)
        );
        // A budget below what it must hold is raised to it; a websocket
        // message never outgrows a trunk frame.
        let cfg = Config::from_lookup(&lookup(&[
            ("TUNNEL_TOKENS", "t"),
            ("TUNNEL_BODY_MAX_BYTES", "4096"),
            ("TUNNEL_BUFFER_MAX_BYTES", "1"),
            ("TUNNEL_TOTAL_BUFFER_MAX_BYTES", "1"),
            ("TUNNEL_WS_MESSAGE_MAX_BYTES", "999999999999"),
        ]))
        .unwrap();
        assert_eq!(
            (cfg.tunnel_buffer_max_bytes, cfg.total_buffer_max_bytes),
            (4096, 4096)
        );
        assert_eq!(cfg.ws_message_max_bytes, WS_MESSAGE_LIMIT);
    }

    fn relay(base: &str, sites: &[&str]) -> Result<()> {
        Config {
            tokens: vec!["t".into()],
            public_base_url: Some(base.into()),
            site_origins: sites.iter().map(|s| s.to_string()).collect(),
            ..Config::default()
        }
        .validate()
    }

    #[test]
    fn the_public_base_is_a_bare_origin() {
        assert!(relay("https://tunnel.example", &[]).is_ok());
        assert!(relay("https://tunnel.example:9000", &[]).is_ok());
        assert!(relay("http://[::1]:5167", &[]).is_ok());
        for shared in [
            "https://node.example/preview",
            "https://node.example?x=1",
            "https://user@tunnel.example",
            "ftp://tunnel.example",
            "tunnel.example",
            "https://",
        ] {
            assert!(relay(shared, &[]).is_err(), "{shared}");
        }
    }

    #[test]
    fn a_host_shared_with_another_site_is_refused() {
        let sites = &["https://node.example/", "other.example:8443"];
        assert!(relay("https://tunnel.example", sites).is_ok());
        for shared in [
            "https://node.example",
            "https://NODE.example.:9000",
            "http://node.example:5167",
            "https://other.example",
        ] {
            let err = relay(shared, sites).unwrap_err().to_string();
            assert!(err.contains("own host"), "{shared}: {err}");
        }
        assert!(relay("https://tunnel.example", &["not a url"]).is_err());
        // One machine, two ports: a local relay beside a local node.
        assert!(relay("http://127.0.0.1:5167", &["http://127.0.0.1:8000"]).is_ok());
        assert!(relay("http://localhost:5167", &["http://localhost:8000"]).is_ok());
    }

    #[test]
    fn env_names_the_sites_the_relay_must_not_share_a_host_with() {
        let shared = Config::from_lookup(&lookup(&[
            ("TUNNEL_TOKENS", "t"),
            ("PUBLIC_BASE_URL", "https://node.example/"),
            ("PUBLIC_URL", "https://node.example"),
        ]));
        assert!(shared.is_err());
        let listed = Config::from_lookup(&lookup(&[
            ("TUNNEL_TOKENS", "t"),
            ("PUBLIC_BASE_URL", "https://node.example"),
            (
                "TUNNEL_SITE_ORIGINS",
                "https://admin.example, https://node.example",
            ),
        ]));
        assert!(listed.is_err());
        let dedicated = Config::from_lookup(&lookup(&[
            ("TUNNEL_TOKENS", "t"),
            ("PUBLIC_BASE_URL", "https://tunnel.example/"),
            ("PUBLIC_URL", "https://node.example"),
            ("TUNNEL_SITE_ORIGINS", "https://admin.example"),
        ]))
        .unwrap();
        assert_eq!(dedicated.public_base(), "https://tunnel.example");
        assert_eq!(dedicated.site_origins.len(), 2);
    }

    #[test]
    fn parse_list_splits_and_trims() {
        assert_eq!(
            parse_list(Some("a, b ,,c".into())),
            vec!["a".to_string(), "b".to_string(), "c".to_string()]
        );
        assert!(parse_list(None).is_empty());
    }
}
