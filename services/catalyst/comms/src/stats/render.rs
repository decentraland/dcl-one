//! Public JSON retains field order and JavaScript number/parcel semantics.
use crate::population::{Population, Realm, State, classify};
use crate::protocol::bus::statistics::{Member, Snapshot};
use crate::protocol::pulse::decentraland::kernel::comms::v3::IslandStatusMessage;
#[cfg(test)]
use crate::protocol::pulse::decentraland::kernel::comms::v3::ServiceDiscoveryMessage;
use prost::Message;
use serde::Serialize;
use std::collections::{HashMap, HashSet};

/// Number-to-string also supplies Map keys, where nonfinite values are strings.
#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_possible_wrap,
    clippy::cast_sign_loss,
    reason = "a shortest-roundtrip f64 has at most 17 digits and a 3-digit exponent; point is sign-checked before each usize cast"
)]
pub fn number(value: f64) -> String {
    if value.is_nan() {
        return "NaN".into();
    }
    if value.is_infinite() {
        return if value.is_sign_positive() {
            "Infinity"
        } else {
            "-Infinity"
        }
        .into();
    }
    if value == 0. {
        return "0".into();
    }
    // serde_json's shortest-roundtrip formatter chooses even decimal ties.
    // Adapt its digits to ECMAScript's fixed/scientific notation thresholds.
    let source = serde_json::to_string(&value.abs()).expect("finite number");
    let (mantissa, exponent) = match source.split_once(['e', 'E']) {
        Some((m, e)) => (
            m,
            e.parse::<i32>()
                .expect("serde_json writes an integer exponent"),
        ),
        None => (source.as_str(), 0),
    };
    let mut point = mantissa.find('.').unwrap_or(mantissa.len()) as i32 + exponent;
    let mut digits = mantissa.replace('.', "");
    let leading = digits.bytes().take_while(|b| *b == b'0').count();
    digits.drain(..leading);
    point -= leading as i32;
    while digits.ends_with('0') {
        digits.pop();
    }
    let sign = if value.is_sign_negative() { "-" } else { "" };
    if point > 0 && point <= 21 {
        if point as usize >= digits.len() {
            format!(
                "{sign}{digits}{}",
                "0".repeat(point as usize - digits.len())
            )
        } else {
            format!(
                "{sign}{}.{}",
                &digits[..point as usize],
                &digits[point as usize..]
            )
        }
    } else if point <= 0 && point > -6 {
        format!("{sign}0.{}{digits}", "0".repeat((-point) as usize))
    } else {
        let mantissa = if digits.len() == 1 {
            digits
        } else {
            format!("{}.{}", &digits[..1], &digits[1..])
        };
        let exponent = point - 1;
        format!(
            "{sign}{mantissa}e{}{exponent}",
            if exponent >= 0 { "+" } else { "" }
        )
    }
}

/// Serialize structs in declaration order, then normalize only JSON numeric tokens.
/// Quoted metadata and escaped strings are never interpreted as numbers.
pub fn json<T: Serialize>(value: &T) -> String {
    let source = serde_json::to_string(value).expect("statistics JSON serialization");
    let bytes = source.as_bytes();
    let mut out = String::with_capacity(source.len());
    let mut i = 0;
    let mut start = 0;
    while i < bytes.len() {
        if bytes[i] == b'"' {
            i += 1;
            while i < bytes.len() {
                if bytes[i] == b'\\' {
                    i += 2;
                } else if bytes[i] == b'"' {
                    i += 1;
                    break;
                } else {
                    i += 1;
                }
            }
        } else if bytes[i] == b'-' || bytes[i].is_ascii_digit() {
            out.push_str(&source[start..i]);
            let from = i;
            i += 1;
            while i < bytes.len()
                && matches!(bytes[i], b'0'..=b'9' | b'.' | b'e' | b'E' | b'+' | b'-')
            {
                i += 1;
            }
            let n = source[from..i].parse::<f64>().expect("JSON number");
            if n.is_finite() {
                out.push_str(&number(n));
            } else {
                out.push_str("null");
            }
            start = i;
        } else {
            i += 1;
        }
    }
    out.push_str(&source[start..]);
    out
}

/// One listed peer as the legacy routes render it, in the shape the archipelago statistics
/// service gave its heartbeat peers (the routes' pinned shape), built from a population member.
#[derive(Clone, Debug, PartialEq)]
pub struct Peer {
    /// The lower-cased wallet.
    pub address: String,
    pub position: [f64; 3],
    /// Rendered as `lastPing`: the member's last write, in milliseconds.
    pub time: i64,
}
/// What the people routes render: the listed peers, in order, and the island topology whose
/// rosters they fill.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Roster {
    pub peers: Vec<Peer>,
    /// Exact protobuf topology.
    pub islands: Vec<u8>,
}
impl Roster {
    /// The Genesis members of one retained snapshot and the islands that hold one of them:
    /// members and topology come from the same update, so a roster is never matched against
    /// members of another.
    pub fn genesis(snapshot: &Snapshot, genesis: &str) -> Self {
        let peers = genesis_peers(&snapshot.members, genesis);
        let islands = islands_of_listed(&snapshot.islands, &peers);
        Self { peers, islands }
    }
}
#[derive(Serialize)]
pub struct PublicPeer<'a> {
    pub id: &'a str,
    pub address: &'a str,
    #[serde(rename = "lastPing")]
    pub last_ping: i64,
    pub parcel: [f64; 2],
    pub position: [f64; 3],
}
impl<'a> From<&'a Peer> for PublicPeer<'a> {
    fn from(p: &'a Peer) -> Self {
        Self {
            id: &p.address,
            address: &p.address,
            last_ping: p.time,
            parcel: parcel(p),
            position: p.position,
        }
    }
}
pub fn parcel(p: &Peer) -> [f64; 2] {
    [(p.position[0] / 16.).floor(), (p.position[2] / 16.).floor()]
}
#[derive(Serialize)]
struct Peers<'a> {
    ok: bool,
    peers: Vec<PublicPeer<'a>>,
}
#[derive(Serialize)]
struct OnePeer<'a> {
    ok: bool,
    peer: Option<PublicPeer<'a>>,
}
pub fn peers(roster: &Roster, ids: &[String]) -> String {
    let ids: HashSet<_> = ids.iter().map(String::as_str).collect();
    json(&Peers {
        ok: true,
        peers: roster
            .peers
            .iter()
            .filter(|p| ids.is_empty() || ids.contains(p.address.as_str()))
            .map(Into::into)
            .collect(),
    })
}
pub fn peer(roster: &Roster, id: &str) -> (u16, String) {
    let peer = roster
        .peers
        .iter()
        .find(|p| p.address == id)
        .map(Into::into);
    (
        if peer.is_some() { 200 } else { 404 },
        json(&OnePeer {
            ok: peer.is_some(),
            peer,
        }),
    )
}
#[derive(Serialize)]
struct Parcel {
    x: f64,
    y: f64,
}
#[derive(Serialize)]
struct ParcelCount {
    #[serde(rename = "peersCount")]
    peers_count: usize,
    parcel: Parcel,
}
#[derive(Serialize)]
struct Parcels {
    parcels: Vec<ParcelCount>,
}
pub fn parcels(roster: &Roster) -> String {
    let mut index = HashMap::new();
    let mut parcels: Vec<ParcelCount> = Vec::new();
    for peer in &roster.peers {
        let [x, y] = parcel(peer);
        let key = format!("{}:{}", number(x), number(y));
        let i = *index.entry(key).or_insert_with(|| {
            parcels.push(ParcelCount {
                peers_count: 0,
                parcel: Parcel { x, y },
            });
            parcels.len() - 1
        });
        parcels[i].peers_count += 1;
    }
    json(&Parcels { parcels })
}
pub fn tiles(roster: &Roster) -> Vec<(String, usize)> {
    let mut index = HashMap::new();
    let mut tiles: Vec<(String, usize)> = Vec::new();
    for peer in &roster.peers {
        let [x, y] = parcel(peer);
        let key = format!("{},{}", number(x), number(y));
        let i = *index.entry(key.clone()).or_insert_with(|| {
            tiles.push((key, 0));
            tiles.len() - 1
        });
        tiles[i].1 += 1;
    }
    tiles
}
#[derive(Serialize)]
pub struct Island<'a> {
    pub id: String,
    #[serde(rename = "maxPeers")]
    pub max_peers: u32,
    pub center: [f64; 3],
    pub radius: f64,
    pub peers: Vec<PublicPeer<'a>>,
}
/// Count the islands in the topology (every realm, unlike `/islands`, which lists the islands of
/// Genesis members only) without constructing peer projections.
pub(crate) fn public_island_count(islands: &[u8]) -> usize {
    IslandStatusMessage::decode(islands)
        .unwrap_or_default()
        .data
        .iter()
        .filter(|island| island.center.is_some())
        .count()
}

pub fn public_islands(roster: &Roster) -> Vec<Island<'_>> {
    let peers: HashMap<_, _> = roster
        .peers
        .iter()
        .map(|p| (p.address.as_str(), p))
        .collect();
    IslandStatusMessage::decode(roster.islands.as_slice())
        .unwrap_or_default()
        .data
        .into_iter()
        .filter_map(|island| {
            let center = island.center?;
            Some(Island {
                id: island.id,
                max_peers: island.max_peers,
                center: [center.x as f64, center.y as f64, center.z as f64],
                radius: island.radius,
                peers: island
                    .peers
                    .iter()
                    .filter_map(|id| peers.get(id.as_str()).map(|p| PublicPeer::from(*p)))
                    .collect(),
            })
        })
        .collect()
}
pub fn islands(roster: &Roster) -> String {
    #[derive(Serialize)]
    struct Islands<'a> {
        ok: bool,
        islands: Vec<Island<'a>>,
    }
    json(&Islands {
        ok: true,
        islands: public_islands(roster),
    })
}
pub fn island(roster: &Roster, id: &str) -> Option<String> {
    public_islands(roster)
        .into_iter()
        .find(|island| island.id == id)
        .map(|island| json(&island))
}
/// The archipelago statistics service's `/core-status` rule, kept for the shape tests and the
/// source fixtures: healthy while the discovery beacon is this recent. Production renders
/// [`population_core`].
#[cfg(test)]
const BEACON_FRESH_WITHIN_MS: f64 = 90_000.;
#[cfg(test)]
pub fn core_status(discovery: &[u8], now: i64) -> String {
    json(&core(discovery, now))
}
#[derive(Serialize)]
pub struct Core {
    pub healthy: bool,
    #[serde(rename = "userCount")]
    pub user_count: u32,
}
#[cfg(test)]
pub fn core(discovery: &[u8], now: i64) -> Core {
    let status = ServiceDiscoveryMessage::decode(discovery)
        .ok()
        .and_then(|d| d.status);
    Core {
        healthy: status.as_ref().is_some_and(|s| {
            (crate::casts::i64_f64(now) - crate::casts::u64_f64(s.current_time)).abs()
                < BEACON_FRESH_WITHIN_MS
        }),
        user_count: status.map_or(0, |s| s.user_count),
    }
}

/// The legacy routes list the Genesis realm only (World coordinates are not Genesis parcels),
/// as heartbeat-shaped records: the lower-cased wallet as id, the member's last write as
/// `lastPing` and its position. A member Pulse has not placed has no position to report and
/// is left out. Sorted by wallet so every request sees the same order.
pub fn genesis_peers<'a>(
    members: impl IntoIterator<Item = &'a Member>,
    genesis: &str,
) -> Vec<Peer> {
    let mut seen = HashSet::new();
    let mut peers: Vec<Peer> = members
        .into_iter()
        // The first record of a wallet counts, as in the population view.
        .filter(|member| seen.insert(&member.wallet))
        .filter(|member| {
            member.parcel.is_some()
                && member
                    .realm
                    .as_deref()
                    .and_then(|realm| classify(realm, genesis))
                    == Some(Realm::Genesis)
        })
        .map(peer_of)
        .collect();
    peers.sort_unstable_by(|a, b| a.address.cmp(&b.address));
    peers
}
/// Pulse's island topology reduced to the islands of the listed members: an island none of
/// whose roster wallets is in `listed` is dropped (its centre and radius would place World
/// members), and one that keeps a listed wallet keeps its roster as announced, since the
/// public shape only renders the wallets that have a record.
pub fn islands_of_listed(topology: &[u8], listed: &[Peer]) -> Vec<u8> {
    let listed: HashSet<&str> = listed.iter().map(|p| p.address.as_str()).collect();
    let mut message = IslandStatusMessage::decode(topology).unwrap_or_default();
    message
        .data
        .retain(|island| island.peers.iter().any(|id| listed.contains(id.as_str())));
    message.encode_to_vec()
}
fn peer_of(member: &Member) -> Peer {
    Peer {
        address: member.wallet.to_string(),
        position: member.position,
        time: member.updated_ms,
    }
}
/// `/core-status` from the population: healthy while the view is not `Unavailable`, with the
/// number of distinct online wallets in every realm.
pub fn population_core(population: &Population) -> Core {
    Core {
        healthy: population.state() != State::Unavailable,
        user_count: u32::try_from(population.total()).unwrap_or(u32::MAX),
    }
}
