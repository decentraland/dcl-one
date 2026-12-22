//! Sources of truth outside the bots: server metrics and the statistics routes.
//!
//! The live stack serves the statistics routes at the API root (`/islands`); the connector also
//! answers them under `/comms` and `/stats`, which this module does not use. The people it reads
//! come from the island rosters, which list Genesis members only: the bots of a run stand in a
//! realm of their own, so a run's bots are not listed unless they stand in the Genesis realm.
//! [`Statistics`] reads the stream the servers publish those routes from, which holds every realm.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use catalyst_comms::gatekeeper::bus::{BrokerBus, NatsBus, NatsSubscription};
use catalyst_comms::population::State as ViewState;
use catalyst_comms::protocol::pulse::decentraland::kernel::comms::v3::IslandStatusMessage;
use catalyst_comms::stats::Reader;
use prost::Message as _;

use anyhow::{Context, Result, anyhow, bail};
use serde::Deserialize;
use url::Url;

const TIMEOUT: Duration = Duration::from_secs(10);

fn client() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder().timeout(TIMEOUT).build()?)
}

async fn get_text(url: &Url) -> Result<String> {
    let response = client()?
        .get(url.clone())
        .send()
        .await
        .with_context(|| format!("GET {url}"))?;
    let status = response.status();
    if !status.is_success() {
        bail!("GET {url} answered {status}");
    }
    response
        .text()
        .await
        .with_context(|| format!("reading {url}"))
}

/// One line of a Prometheus text exposition.
#[derive(Debug, Clone, PartialEq)]
pub struct Sample {
    pub name: String,
    pub labels: BTreeMap<String, String>,
    pub value: f64,
}

/// A scrape of a `/metrics` route.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Metrics {
    pub samples: Vec<Sample>,
}

impl Metrics {
    /// Reads the Prometheus text format; comment lines are skipped and a line that does not parse
    /// is an error.
    pub fn parse(text: &str) -> Result<Metrics> {
        let mut samples = Vec::new();
        for (number, line) in text.lines().enumerate() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            samples.push(
                parse_sample(line)
                    .with_context(|| format!("metrics line {}: {line:?}", number + 1))?,
            );
        }
        Ok(Metrics { samples })
    }

    /// The sample called `name` whose labels include every pair of `labels`. With no pairs it is
    /// the sample that has no labels at all.
    pub fn value(&self, name: &str, labels: &[(&str, &str)]) -> Option<f64> {
        self.samples
            .iter()
            .find(|sample| {
                sample.name == name
                    && if labels.is_empty() {
                        sample.labels.is_empty()
                    } else {
                        labels.iter().all(|(key, value)| {
                            sample.labels.get(*key).is_some_and(|held| held == value)
                        })
                    }
            })
            .map(|sample| sample.value)
    }

    /// The total of every sample called `name`, whatever its labels; 0 when there is none.
    pub fn sum(&self, name: &str) -> f64 {
        self.samples
            .iter()
            .filter(|sample| sample.name == name)
            .map(|sample| sample.value)
            .sum()
    }

    /// The total of the samples called `name` whose labels include every pair of `labels`.
    pub fn sum_where(&self, name: &str, labels: &[(&str, &str)]) -> f64 {
        self.samples
            .iter()
            .filter(|sample| {
                sample.name == name
                    && labels.iter().all(|(key, value)| {
                        sample.labels.get(*key).is_some_and(|held| held == value)
                    })
            })
            .map(|sample| sample.value)
            .sum()
    }
}

fn parse_sample(line: &str) -> Result<Sample> {
    let (name, rest) = match line.find(['{', ' ']) {
        Some(position) => line.split_at(position),
        None => bail!("no value"),
    };
    let (labels, rest) = if let Some(inner) = rest.strip_prefix('{') {
        parse_labels(inner)?
    } else {
        (BTreeMap::new(), rest)
    };
    // a value, then an optional timestamp
    let value = rest
        .split_whitespace()
        .next()
        .ok_or_else(|| anyhow!("no value"))?;
    let value = match value {
        "+Inf" | "Inf" => f64::INFINITY,
        "-Inf" => f64::NEG_INFINITY,
        "NaN" => f64::NAN,
        other => other
            .parse::<f64>()
            .map_err(|_| anyhow!("{other:?} is not a number"))?,
    };
    Ok(Sample {
        name: name.to_owned(),
        labels,
        value,
    })
}

/// Reads `key="value",...}` and returns the labels and what follows the closing brace.
fn parse_labels(text: &str) -> Result<(BTreeMap<String, String>, &str)> {
    let mut labels = BTreeMap::new();
    let mut rest = text;
    loop {
        rest = rest.trim_start();
        if let Some(after) = rest.strip_prefix('}') {
            return Ok((labels, after));
        }
        let (key, after) = rest
            .split_once('=')
            .ok_or_else(|| anyhow!("a label without `=`"))?;
        let after = after
            .trim_start()
            .strip_prefix('"')
            .ok_or_else(|| anyhow!("a label value without a quote"))?;
        let mut value = String::new();
        let mut chars = after.char_indices();
        let end = loop {
            match chars.next() {
                Some((_, '\\')) => match chars.next() {
                    Some((_, 'n')) => value.push('\n'),
                    Some((_, other)) => value.push(other),
                    None => bail!("a label value ends inside an escape"),
                },
                Some((index, '"')) => break index,
                Some((_, other)) => value.push(other),
                None => bail!("a label value is not closed"),
            }
        };
        labels.insert(key.trim().to_owned(), value);
        rest = after[end + 1..].trim_start();
        rest = rest.strip_prefix(',').unwrap_or(rest);
    }
}

/// Scrapes `url` (a `/metrics` route).
pub async fn metrics(url: &Url) -> Result<Metrics> {
    Metrics::parse(&get_text(url).await?).with_context(|| format!("the metrics of {url}"))
}

/// One peer as the statistics route lists it.
#[derive(Debug, Clone, PartialEq)]
pub struct Peer {
    pub address: String,
    /// The island the `/islands` route lists the peer in, if any.
    pub island: Option<String>,
    pub last_ping_ms: i64,
    pub parcel: [f64; 2],
    pub position: [f64; 3],
}

/// One island and its peers.
#[derive(Debug, Clone, PartialEq)]
pub struct Island {
    pub id: String,
    pub max_peers: u64,
    pub peers: Vec<Peer>,
}

/// A peer as the server's `PublicPeer` writes it. Every field is required, so a field the server
/// renames is an error here, not a zero. A number that is not finite arrives as `null`.
#[derive(Deserialize)]
struct RawPeer {
    address: String,
    #[serde(rename = "lastPing")]
    last_ping: i64,
    parcel: [Option<f64>; 2],
    position: [Option<f64>; 3],
}

impl RawPeer {
    fn into_peer(self, island: Option<&str>) -> Peer {
        let or_nan = |value: Option<f64>| value.unwrap_or(f64::NAN);
        Peer {
            address: self.address,
            island: island.map(str::to_owned),
            last_ping_ms: self.last_ping,
            parcel: self.parcel.map(or_nan),
            position: self.position.map(or_nan),
        }
    }
}

/// An island as the server's `Island` writes it; every field the tool reads is required.
#[derive(Deserialize)]
struct RawIsland {
    id: String,
    #[serde(rename = "maxPeers")]
    max_peers: u64,
    peers: Vec<RawPeer>,
}

/// The islands the statistics route lists.
pub fn parse_islands(text: &str) -> Result<Vec<Island>> {
    #[derive(Deserialize)]
    struct Reply {
        islands: Vec<RawIsland>,
    }
    let reply: Reply = serde_json::from_str(text).context("the islands reply")?;
    Ok(reply
        .islands
        .into_iter()
        .map(|island| {
            let id = island.id;
            let peers = island
                .peers
                .into_iter()
                .map(|peer| peer.into_peer(Some(&id)))
                .collect();
            Island {
                id,
                max_peers: island.max_peers,
                peers,
            }
        })
        .collect())
}

/// The peers the islands list, each with its island: a wallet listed in two islands is two
/// entries.
pub fn peers_of(islands: &[Island]) -> Vec<Peer> {
    islands
        .iter()
        .flat_map(|island| island.peers.iter().cloned())
        .collect()
}

fn route(api: &Url, path: &str) -> Result<Url> {
    api.join(path).with_context(|| format!("{path} on {api}"))
}

/// `GET /islands` of the API at `api`.
pub async fn islands(api: &Url) -> Result<Vec<Island>> {
    parse_islands(&get_text(&route(api, "/islands")?).await?)
}

/// The peers `GET /islands` of the API at `api` lists, which are the Genesis members only. A native Pulse member in no
/// island is not seen here, and positions are up to 5 s old.
pub async fn peers(api: &Url) -> Result<Vec<Peer>> {
    Ok(peers_of(&islands(api).await?))
}

/// The members and islands Pulse publishes on the broker, of every realm: what the public routes
/// are projected from, before the Genesis filter. It follows the stream from when it is built.
pub struct Statistics {
    reader: Arc<Reader>,
    _subscription: NatsSubscription,
    _bus: BrokerBus,
}

impl Statistics {
    /// Connects to the broker at `url` and starts following the statistics stream. The link comes
    /// up in the background; [`Statistics::peers`] says so until a snapshot has arrived.
    pub fn connect(url: &str) -> Self {
        let bus = BrokerBus::new(Some(url.to_owned()), "comms-e2e-oracle");
        bus.connect();
        let reader = Arc::new(Reader::default());
        let subscription = reader.subscribe(&bus);
        Self {
            reader,
            _subscription: subscription,
            _bus: bus,
        }
    }

    /// The islands of the topology Pulse published, each with the members it lists, of every
    /// realm. A wallet in a roster that no member record holds is not listed.
    pub fn islands(&self) -> Result<Vec<Island>> {
        // The view only says whether the stream is trustworthy: an open gap means the retained
        // snapshot misses changes, so it is refused like an unavailable view.
        let population = self.reader.population().read();
        if population.state() == ViewState::Unavailable {
            bail!("no statistics snapshot has arrived from the broker lately");
        }
        if population.gap() {
            bail!("the statistics stream has a gap that no snapshot has repaired yet");
        }
        // Members and topology come from the one retained snapshot, so a roster is never
        // matched against the members of another update.
        let snapshot = self.reader.snapshot();
        let mut members: BTreeMap<&str, _> = BTreeMap::new();
        for member in &snapshot.members {
            members.entry(&*member.wallet).or_insert(member);
        }
        let topology = IslandStatusMessage::decode(snapshot.islands.as_slice())
            .context("the published island topology")?;
        Ok(topology
            .data
            .into_iter()
            .filter(|island| island.center.is_some())
            .map(|island| {
                let peers = island
                    .peers
                    .iter()
                    .filter_map(|wallet| members.get(wallet.as_str()))
                    .map(|member| {
                        let [x, y] = member
                            .parcel
                            .map_or([f64::NAN; 2], |(x, y)| [f64::from(x), f64::from(y)]);
                        Peer {
                            address: member.wallet.to_string(),
                            island: Some(island.id.clone()),
                            last_ping_ms: member.updated_ms,
                            parcel: [x, y],
                            position: member.position,
                        }
                    })
                    .collect();
                Island {
                    id: island.id,
                    max_peers: u64::from(island.max_peers),
                    peers,
                }
            })
            .collect())
    }

    /// The peers the published islands list, each with its island, like [`peers_of`].
    pub fn peers(&self) -> Result<Vec<Peer>> {
        Ok(peers_of(&self.islands()?))
    }
}

/// The entries of `peers` whose address is `address` (case-insensitive): more than one is a ghost,
/// a wallet that two islands list.
pub fn of_wallet<'a>(peers: &'a [Peer], address: &str) -> Vec<&'a Peer> {
    peers
        .iter()
        .filter(|peer| peer.address.eq_ignore_ascii_case(address))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const EXPOSITION: &str = r#"
# HELP ws_errors errors
# TYPE ws_errors counter
ws_errors 3
requests_total{route="/ws",code="200"} 7
requests_total{route="/peers",code="200"} 5
requests_total{route="/ws",code="429"} 1
odd{note="a \"quoted\" , value",kind="x"} 2.5 1700000000
pulse_nats_connected 1
latency_bucket{le="+Inf"} 12
"#;

    #[test]
    fn the_prometheus_text_is_read_with_its_labels() {
        let metrics = Metrics::parse(EXPOSITION).unwrap();
        assert_eq!(metrics.value("ws_errors", &[]), Some(3.0));
        assert_eq!(
            metrics.value("requests_total", &[("route", "/ws"), ("code", "429")]),
            Some(1.0)
        );
        assert_eq!(
            metrics.value("requests_total", &[("route", "/ws")]),
            Some(7.0)
        );
        // a labelled-only metric has no unlabelled sample
        assert_eq!(metrics.value("requests_total", &[]), None);
        assert_eq!(metrics.value("requests_total", &[("route", "/none")]), None);
        assert_eq!(metrics.value("odd", &[("kind", "x")]), Some(2.5));
        assert_eq!(
            metrics.value("odd", &[("note", "a \"quoted\" , value")]),
            Some(2.5)
        );
        assert_eq!(
            metrics.value("latency_bucket", &[("le", "+Inf")]),
            Some(12.0)
        );
    }

    #[test]
    fn sums_add_every_label_set_of_one_name() {
        let metrics = Metrics::parse(EXPOSITION).unwrap();
        assert_eq!(metrics.sum("requests_total"), 13.0);
        assert_eq!(
            metrics.sum_where("requests_total", &[("route", "/ws")]),
            8.0
        );
        assert_eq!(metrics.sum("missing"), 0.0);
        // a name that only starts like another is not it
        assert_eq!(metrics.sum("request"), 0.0);
    }

    #[test]
    fn a_line_that_is_not_a_sample_is_an_error_naming_it() {
        let error = Metrics::parse("fine 1\nbroken\n").unwrap_err();
        assert!(format!("{error:#}").contains("broken"), "{error:#}");
        assert!(Metrics::parse("x{a=\"1\" 1").is_err());
        assert!(Metrics::parse("x notanumber").is_err());
    }

    const ISLANDS: &str = r#"{"ok":true,"islands":[
        {"id":"I1","maxPeers":100,"center":[0,0,0],"radius":150,"peers":[
            {"id":"0xa","address":"0xa","lastPing":5,"parcel":[0,0],"position":[1,0,2]},
            {"id":"0xb","address":"0xb","lastPing":6,"parcel":[1,0],"position":[17,0,2]}]},
        {"id":"I2","maxPeers":100,"center":[0,0,0],"radius":150,"peers":[
            {"id":"0xc","address":"0xc","lastPing":7,"parcel":[null,0],"position":[null,null,0]}]}]}"#;

    #[test]
    fn islands_are_read_and_flattened_into_peers() {
        let islands = parse_islands(ISLANDS).unwrap();
        assert_eq!(islands.len(), 2);
        assert_eq!(islands[0].id, "I1");
        assert_eq!(islands[0].peers.len(), 2);
        assert_eq!(islands[0].peers[1].position, [17.0, 0.0, 2.0]);
        assert!(islands[1].peers[0].parcel[0].is_nan());

        let peers = peers_of(&islands);
        assert_eq!(peers.len(), 3);
        assert_eq!(peers[1].island.as_deref(), Some("I1"));
        assert_eq!(peers[2].island.as_deref(), Some("I2"));
        assert_eq!(of_wallet(&peers, "0xB").len(), 1);
        assert!(of_wallet(&peers, "0xzz").is_empty());
        // a wallet two islands list is two entries: a ghost
        let twice = vec![islands[0].clone(), islands[0].clone()];
        assert_eq!(of_wallet(&peers_of(&twice), "0xa").len(), 2);
    }

    #[test]
    fn a_reply_that_is_not_the_documented_shape_is_an_error() {
        assert!(parse_islands("{\"ok\":true}").is_err());
        assert!(parse_islands("[]").is_err());
    }

    #[test]
    fn a_field_the_server_renamed_is_an_error_not_a_zero() {
        let peer = r#"{"id":"0xa","address":"0xa","lastPing":5,"parcel":[0,0],"position":[1,0,2]}"#;
        let without = |field: &str| -> String {
            let mut value: serde_json::Value = serde_json::from_str(peer).unwrap();
            value.as_object_mut().unwrap().remove(field);
            value.to_string()
        };
        let islands_of = |peer: String| {
            format!(r#"{{"ok":true,"islands":[{{"id":"I1","maxPeers":100,"peers":[{peer}]}}]}}"#)
        };
        for field in ["address", "lastPing", "parcel", "position"] {
            assert!(
                parse_islands(&islands_of(without(field))).is_err(),
                "a peer without {field}"
            );
        }
        assert!(parse_islands(&islands_of(peer.to_owned())).is_ok());
        for island in [
            format!(r#"{{"id":"I1","peers":[{peer}]}}"#),
            r#"{"id":"I1","maxPeers":100}"#.to_owned(),
            format!(r#"{{"maxPeers":100,"peers":[{peer}]}}"#),
        ] {
            let islands = format!(r#"{{"ok":true,"islands":[{island}]}}"#);
            assert!(parse_islands(&islands).is_err(), "{island}");
        }
    }
}
