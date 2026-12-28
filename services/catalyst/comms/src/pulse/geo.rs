//! Which continent an IP address is in, for the `region` label of the peer round-trip series.
//!
//! The data is two public files, read once at startup from the folder `PULSE_GEO_DB_DIR` names:
//! `geo-whois-asn-country-ipv4-num.csv` and `geo-whois-asn-country-ipv6-num.csv` from the
//! `@ip-location-db/geo-whois-asn-country` package (NRO data, CC BY 4.0; rows `start,end,CC` with
//! decimal integer bounds), and GeoNames' `countryInfo.txt` (CC BY 4.0; tab-separated, `#` comments, the
//! ISO alpha-2 code in field 0 and the continent code in field 8), which maps a country to its
//! continent. A resolver that could not load them reads every address as
//! [`Continent::Unknown`], and Pulse serves either way.

use std::collections::HashMap;
use std::net::IpAddr;
use std::path::Path;
use std::str::FromStr;

use anyhow::Context;
use catalyst_shared::client_ip::is_internal;

const IPV4_FILE: &str = "geo-whois-asn-country-ipv4-num.csv";
const IPV6_FILE: &str = "geo-whois-asn-country-ipv6-num.csv";
const COUNTRIES_FILE: &str = "countryInfo.txt";
/// Position of the continent code in a `countryInfo.txt` row.
const CONTINENT_FIELD: usize = 8;

/// A continent, the `region` label of the peer round-trip series. Antarctica and every address
/// the data does not list read as `Unknown`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Continent {
    Af,
    As,
    Eu,
    Na,
    Oc,
    Sa,
    Unknown,
}

impl Continent {
    pub const ALL: [Continent; 7] = [
        Continent::Af,
        Continent::As,
        Continent::Eu,
        Continent::Na,
        Continent::Oc,
        Continent::Sa,
        Continent::Unknown,
    ];

    pub fn label(self) -> &'static str {
        match self {
            Continent::Af => "af",
            Continent::As => "as",
            Continent::Eu => "eu",
            Continent::Na => "na",
            Continent::Oc => "oc",
            Continent::Sa => "sa",
            Continent::Unknown => "unknown",
        }
    }

    /// Position in [`Continent::ALL`], for per-region arrays.
    pub fn index(self) -> usize {
        match self {
            Continent::Af => 0,
            Continent::As => 1,
            Continent::Eu => 2,
            Continent::Na => 3,
            Continent::Oc => 4,
            Continent::Sa => 5,
            Continent::Unknown => 6,
        }
    }

    /// A GeoNames continent code. `AN` (Antarctica) and anything else is `Unknown`.
    fn from_code(code: &str) -> Continent {
        match code {
            "AF" => Continent::Af,
            "AS" => Continent::As,
            "EU" => Continent::Eu,
            "NA" => Continent::Na,
            "OC" => Continent::Oc,
            "SA" => Continent::Sa,
            _ => Continent::Unknown,
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct Range<T> {
    start: T,
    end: T,
    continent: Continent,
}

/// An address as an integer, for [`flatten`].
trait Address: Copy + Ord {
    /// The next address, or `None` after the last.
    fn successor(self) -> Option<Self>;
    /// The previous address; the first address is its own predecessor.
    fn predecessor(self) -> Self;
}

impl Address for u32 {
    fn successor(self) -> Option<Self> {
        self.checked_add(1)
    }

    fn predecessor(self) -> Self {
        self.saturating_sub(1)
    }
}

impl Address for u128 {
    fn successor(self) -> Option<Self> {
        self.checked_add(1)
    }

    fn predecessor(self) -> Self {
        self.saturating_sub(1)
    }
}

/// Disjoint ranges sorted by start.
#[derive(Debug)]
struct Table<T>(Vec<Range<T>>);

impl<T: Address> Table<T> {
    fn find(&self, address: T) -> Option<Continent> {
        let after = self.0.partition_point(|range| range.start <= address);
        let range = self.0.get(after.checked_sub(1)?)?;
        (address <= range.end).then_some(range.continent)
    }
}

impl<T> Default for Table<T> {
    fn default() -> Self {
        Self(Vec::new())
    }
}

/// Resolves an address to its continent by binary search over the loaded ranges, which
/// [`flatten`] has made disjoint.
#[derive(Debug, Default)]
pub struct ContinentResolver {
    v4: Table<u32>,
    v6: Table<u128>,
}

impl ContinentResolver {
    /// A resolver that knows no address.
    pub fn empty() -> Self {
        Self::default()
    }

    /// Reads the three data files from `dir`. Any file missing, unreadable or malformed is an
    /// error, so a resolver never serves half of the data.
    pub fn load(dir: &Path) -> anyhow::Result<Self> {
        let read = |name: &str| {
            let path = dir.join(name);
            std::fs::read_to_string(&path).with_context(|| format!("reading {}", path.display()))
        };
        let continents = parse_countries(&read(COUNTRIES_FILE)?)
            .with_context(|| format!("parsing {COUNTRIES_FILE}"))?;
        Ok(Self {
            v4: parse_ranges(&read(IPV4_FILE)?, &continents)
                .with_context(|| format!("parsing {IPV4_FILE}"))?,
            v6: parse_ranges(&read(IPV6_FILE)?, &continents)
                .with_context(|| format!("parsing {IPV6_FILE}"))?,
        })
    }

    /// [`ContinentResolver::load`], or one warning and [`ContinentResolver::empty`] when the data
    /// cannot be loaded.
    pub fn load_or_empty(dir: &Path) -> Self {
        match Self::load(dir) {
            Ok(resolver) => {
                tracing::info!(
                    dir = %dir.display(),
                    ipv4_ranges = resolver.v4.0.len(),
                    ipv6_ranges = resolver.v6.0.len(),
                    "peer region data loaded"
                );
                resolver
            }
            Err(error) => {
                tracing::warn!(
                    dir = %dir.display(),
                    error = format!("{error:#}"),
                    "peer region data not loaded; every peer's region reads unknown"
                );
                Self::empty()
            }
        }
    }

    /// The continent of `ip`; an IPv4-mapped IPv6 address resolves as the IPv4 address. A
    /// loopback, private, link-local, shared-address or multicast address is `Unknown` whatever
    /// the data lists for it (the data does list some private networks).
    pub fn resolve(&self, ip: IpAddr) -> Continent {
        let ip = ip.to_canonical();
        if is_local(ip) {
            return Continent::Unknown;
        }
        let found = match ip {
            IpAddr::V4(v4) => self.v4.find(u32::from(v4)),
            IpAddr::V6(v6) => self.v6.find(u128::from(v6)),
        };
        found.unwrap_or(Continent::Unknown)
    }
}

/// Whether `ip` is an address no region can be given: it is not reachable on the public internet.
/// `ip` is canonical, so an IPv4-mapped address is already the IPv4 one.
fn is_local(ip: IpAddr) -> bool {
    is_internal(ip) || ip.is_multicast() || matches!(ip, IpAddr::V4(v4) if v4.is_broadcast())
}

/// The continent of each country, keyed by its upper-case ISO alpha-2 code.
fn parse_countries(text: &str) -> anyhow::Result<HashMap<[u8; 2], Continent>> {
    let mut continents = HashMap::new();
    for (number, line) in text.lines().enumerate() {
        if line.trim().is_empty() || line.starts_with('#') {
            continue;
        }
        let fields: Vec<&str> = line.split('\t').collect();
        let code = fields
            .first()
            .and_then(|code| country_key(code))
            .with_context(|| format!("line {}: no ISO country code", number + 1))?;
        let continent = fields
            .get(CONTINENT_FIELD)
            .with_context(|| format!("line {}: no continent field", number + 1))?;
        continents.insert(code, Continent::from_code(continent.trim()));
    }
    anyhow::ensure!(!continents.is_empty(), "no countries listed");
    Ok(continents)
}

fn country_key(code: &str) -> Option<[u8; 2]> {
    match code.trim().as_bytes() {
        &[a, b] if a.is_ascii_alphabetic() && b.is_ascii_alphabetic() => {
            Some([a.to_ascii_uppercase(), b.to_ascii_uppercase()])
        }
        _ => None,
    }
}

/// Parses `start,end,CC` rows into a sorted table; a country the countries file does not list
/// reads as unknown.
fn parse_ranges<T: Address + FromStr>(
    text: &str,
    continents: &HashMap<[u8; 2], Continent>,
) -> anyhow::Result<Table<T>> {
    let mut ranges = Vec::new();
    for (number, line) in text.lines().enumerate() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let row = || format!("line {}", number + 1);
        let mut fields = line.split(',');
        let (Some(start), Some(end), Some(country), None) =
            (fields.next(), fields.next(), fields.next(), fields.next())
        else {
            anyhow::bail!("{}: expected start,end,country", row());
        };
        let start: T = start
            .trim()
            .parse()
            .map_err(|_| anyhow::anyhow!("{}: `{start}` is not an address bound", row()))?;
        let end: T = end
            .trim()
            .parse()
            .map_err(|_| anyhow::anyhow!("{}: `{end}` is not an address bound", row()))?;
        anyhow::ensure!(start <= end, "{}: the range ends before it starts", row());
        let continent = country_key(country)
            .and_then(|code| continents.get(&code).copied())
            .unwrap_or(Continent::Unknown);
        ranges.push(Range {
            start,
            end,
            continent,
        });
    }
    Ok(Table(flatten(ranges)))
}

/// Turns ranges that may overlap into disjoint ones sorted by start. The data lists a few
/// networks inside a larger one (a sub-allocation registered to another country); an address
/// takes the listing that starts last of those covering it, so the most specific listing of a
/// nested network wins and the larger one still answers around it.
fn flatten<T: Address>(mut ranges: Vec<Range<T>>) -> Vec<Range<T>> {
    // Among equal starts the widest comes first, so the narrowest is the later, winning one.
    ranges.sort_by(|a, b| a.start.cmp(&b.start).then(b.end.cmp(&a.end)));
    let mut flat: Vec<Range<T>> = Vec::with_capacity(ranges.len());
    // Ranges still open at the cursor, the one that started last on top.
    let mut open: Vec<Range<T>> = Vec::new();
    // The first address not yet written to `flat`; `None` once the last address is.
    let mut cursor = ranges.first().map(|range| range.start);

    // Writes the addresses from the cursor to `to` as `continent` and moves the cursor past them.
    fn write<T: Address>(
        flat: &mut Vec<Range<T>>,
        cursor: &mut Option<T>,
        to: T,
        continent: Continent,
    ) {
        if let Some(from) = *cursor
            && from <= to
        {
            flat.push(Range {
                start: from,
                end: to,
                continent,
            });
            *cursor = to.successor();
        }
    }

    for range in ranges {
        while let Some(top) = open.last().copied() {
            if top.end >= range.start {
                break;
            }
            write(&mut flat, &mut cursor, top.end, top.continent);
            open.pop();
        }
        if let (Some(top), Some(from)) = (open.last().copied(), cursor)
            && from < range.start
        {
            write(
                &mut flat,
                &mut cursor,
                range.start.predecessor(),
                top.continent,
            );
        }
        if cursor.is_none_or(|from| from < range.start) {
            cursor = Some(range.start);
        }
        open.push(range);
    }
    while let Some(top) = open.pop() {
        write(&mut flat, &mut cursor, top.end, top.continent);
    }
    coalesce(flat)
}

/// Joins neighbouring ranges that touch and name the same continent, so the table holds one
/// entry for what a lookup cannot tell apart.
fn coalesce<T: Address>(flat: Vec<Range<T>>) -> Vec<Range<T>> {
    let mut joined: Vec<Range<T>> = Vec::with_capacity(flat.len());
    for range in flat {
        match joined.last_mut() {
            Some(last)
                if last.continent == range.continent
                    && last.end.successor() == Some(range.start) =>
            {
                last.end = range.end;
            }
            _ => joined.push(range),
        }
    }
    joined.shrink_to_fit();
    joined
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::IpAddr;
    use std::path::{Path, PathBuf};

    /// A folder of fixture files removed on drop.
    struct Fixture(PathBuf);

    impl Fixture {
        fn new(label: &str) -> Self {
            static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
            let id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "catalyst-pulse-geo-{label}-{}-{id}",
                std::process::id()
            ));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn write(&self, name: &str, content: &str) {
            std::fs::write(self.0.join(name), content).unwrap();
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    const COUNTRIES: &str = "# comment\n#ISO\tISO3\tISO-Numeric\tfips\tCountry\tCapital\tArea\tPopulation\tContinent\n\
        US\tUSA\t840\tUS\tUnited States\tWashington\t1\t1\tNA\n\
        DE\tDEU\t276\tGM\tGermany\tBerlin\t1\t1\tEU\n\
        AU\tAUS\t036\tAS\tAustralia\tCanberra\t1\t1\tOC\n\
        JP\tJPN\t392\tJA\tJapan\tTokyo\t1\t1\tAS\n\
        BR\tBRA\t076\tBR\tBrazil\tBrasilia\t1\t1\tSA\n\
        ZA\tZAF\t710\tSF\tSouth Africa\tPretoria\t1\t1\tAF\n\
        AQ\tATA\t010\tAY\tAntarctica\t\t1\t1\tAN\n";

    // 1.0.0.0 - 1.0.0.255 US, 2.0.0.0 - 2.0.0.255 DE, 3.0.0.0 - 3.0.0.255 AQ,
    // 4.0.0.0 - 4.0.0.255 an unlisted country code, and the private 192.168.0.0/16 and
    // 10.0.0.0/8 (the real data lists private networks too), 127.0.0.0/8 and 100.64.0.0/10.
    const IPV4: &str = "16777216,16777471,US\n33554432,33554687,DE\n50331648,50331903,AQ\n67108864,67109119,XX\n\
        167772160,184549375,US\n1681915904,1686110207,US\n2130706432,2147483647,US\n3232235520,3232301055,US\n";

    // 2001:db8::/32 -> JP, 2a00::/16 -> BR, fc00::/7 -> US and fe80::/10 -> US.
    const IPV6: &str = "42540766411282592856903984951653826560,42540766490510755371168322545197776895,JP\n\
        55827575822966466661959896531774472192,55832768119825001489588427028103692287,BR\n\
        334965454937798799971759379190646833152,337623910929368631717566993311207522303,US\n\
        338288524927261089654018896841347694592,338620831926207318622244848606417780735,US\n";

    fn fixture_with_data() -> Fixture {
        let fixture = Fixture::new("data");
        fixture.write("countryInfo.txt", COUNTRIES);
        fixture.write("geo-whois-asn-country-ipv4-num.csv", IPV4);
        fixture.write("geo-whois-asn-country-ipv6-num.csv", IPV6);
        fixture
    }

    fn resolver() -> (Fixture, ContinentResolver) {
        let fixture = fixture_with_data();
        let resolver = ContinentResolver::load(fixture.path()).unwrap();
        (fixture, resolver)
    }

    fn ip(text: &str) -> IpAddr {
        text.parse().unwrap()
    }

    #[test]
    fn resolves_ipv4_and_ipv6_ranges_to_continents() {
        let (_fixture, resolver) = resolver();

        assert_eq!(resolver.resolve(ip("1.0.0.0")), Continent::Na);
        assert_eq!(resolver.resolve(ip("1.0.0.77")), Continent::Na);
        assert_eq!(resolver.resolve(ip("1.0.0.255")), Continent::Na);
        assert_eq!(resolver.resolve(ip("2.0.0.1")), Continent::Eu);
        assert_eq!(resolver.resolve(ip("2001:db8::1")), Continent::As);
        assert_eq!(resolver.resolve(ip("2a00::1")), Continent::Sa);
    }

    #[test]
    fn ipv4_mapped_ipv6_resolves_as_ipv4() {
        let (_fixture, resolver) = resolver();

        assert_eq!(resolver.resolve(ip("::ffff:2.0.0.1")), Continent::Eu);
        assert_eq!(resolver.resolve(ip("::ffff:1.0.0.1")), Continent::Na);
    }

    #[test]
    fn private_and_unlisted_addresses_are_unknown() {
        let (_fixture, resolver) = resolver();

        for address in [
            "127.0.0.1",
            "10.1.2.3",
            "192.168.0.1",
            "0.255.255.255",
            "100.64.0.1",
            "172.16.0.1",
            "1.0.1.0",
            "4.0.0.1",
            "::1",
            "fe80::1",
            "fc00::1",
            "ff02::1",
            "255.255.255.255",
        ] {
            assert_eq!(
                resolver.resolve(ip(address)),
                Continent::Unknown,
                "{address}"
            );
        }
    }

    #[test]
    fn overlapping_ranges_resolve_to_the_most_specific_listing() {
        let fixture = fixture_with_data();
        // 100-200 Europe holding 120-130 North America, 190-250 Asia overlapping its end, and
        // 300-400 Europe sharing its start with 300-310 North America.
        fixture.write(
            "geo-whois-asn-country-ipv4-num.csv",
            "190,250,JP\n300,400,DE\n100,200,DE\n120,130,US\n300,310,US\n",
        );
        let resolver = ContinentResolver::load(fixture.path()).unwrap();

        let at = |address: u32| resolver.resolve(IpAddr::from(address.to_be_bytes()));
        for (address, expected) in [
            (99, Continent::Unknown),
            (100, Continent::Eu),
            (119, Continent::Eu),
            (120, Continent::Na),
            (130, Continent::Na),
            (131, Continent::Eu),
            (189, Continent::Eu),
            (190, Continent::As),
            (200, Continent::As),
            (250, Continent::As),
            (251, Continent::Unknown),
            (300, Continent::Na),
            (310, Continent::Na),
            (311, Continent::Eu),
            (400, Continent::Eu),
            (401, Continent::Unknown),
        ] {
            assert_eq!(at(address), expected, "{address}");
        }
    }

    #[test]
    fn flattening_handles_ranges_ending_at_the_last_address() {
        let range = |start, end, continent| Range {
            start,
            end,
            continent,
        };
        let flat = flatten(vec![
            range(u32::MAX - 300, u32::MAX, Continent::Eu),
            range(u32::MAX - 100, u32::MAX, Continent::Na),
        ]);

        let spans: Vec<(u32, u32, Continent)> =
            flat.iter().map(|r| (r.start, r.end, r.continent)).collect();
        assert_eq!(
            spans,
            vec![
                (u32::MAX - 300, u32::MAX - 101, Continent::Eu),
                (u32::MAX - 100, u32::MAX, Continent::Na),
            ]
        );
    }

    #[test]
    fn neighbours_of_one_continent_are_joined_and_others_are_not() {
        let range = |start: u32, end: u32, continent| Range {
            start,
            end,
            continent,
        };
        let spans = |ranges: Vec<Range<u32>>| -> Vec<(u32, u32, Continent)> {
            ranges
                .iter()
                .map(|r| (r.start, r.end, r.continent))
                .collect()
        };

        // Touching and the same continent: one entry, and a chain of three joins too.
        assert_eq!(
            spans(flatten(vec![
                range(10, 19, Continent::Eu),
                range(20, 29, Continent::Eu),
                range(30, 39, Continent::Eu),
            ])),
            vec![(10, 39, Continent::Eu)]
        );
        // Touching but another continent, or the same continent with a gap: kept apart.
        assert_eq!(
            spans(flatten(vec![
                range(10, 19, Continent::Eu),
                range(20, 29, Continent::Na),
                range(31, 39, Continent::Na),
            ])),
            vec![
                (10, 19, Continent::Eu),
                (20, 29, Continent::Na),
                (31, 39, Continent::Na),
            ]
        );
        // A nested listing of the same continent leaves one range; of another, three.
        assert_eq!(
            spans(flatten(vec![
                range(0, 100, Continent::Eu),
                range(40, 60, Continent::Eu),
            ])),
            vec![(0, 100, Continent::Eu)]
        );
        assert_eq!(
            spans(flatten(vec![
                range(0, 100, Continent::Eu),
                range(40, 60, Continent::Na),
            ])),
            vec![
                (0, 39, Continent::Eu),
                (40, 60, Continent::Na),
                (61, 100, Continent::Eu),
            ]
        );
    }

    #[test]
    fn antarctica_is_unknown() {
        let (_fixture, resolver) = resolver();

        assert_eq!(resolver.resolve(ip("3.0.0.1")), Continent::Unknown);
    }

    #[test]
    fn missing_or_malformed_files_give_an_empty_resolver() {
        assert_eq!(
            ContinentResolver::empty().resolve(ip("1.0.0.1")),
            Continent::Unknown
        );

        let missing = Fixture::new("missing");
        assert!(ContinentResolver::load(missing.path()).is_err());
        let resolver = ContinentResolver::load_or_empty(missing.path());
        assert_eq!(resolver.resolve(ip("1.0.0.1")), Continent::Unknown);

        let partial = Fixture::new("partial");
        partial.write("countryInfo.txt", COUNTRIES);
        partial.write("geo-whois-asn-country-ipv4-num.csv", IPV4);
        assert!(ContinentResolver::load(partial.path()).is_err());
        let resolver = ContinentResolver::load_or_empty(partial.path());
        assert_eq!(resolver.resolve(ip("1.0.0.1")), Continent::Unknown);

        for (file, bad) in [
            ("geo-whois-asn-country-ipv4-num.csv", "not,a,number\n"),
            ("geo-whois-asn-country-ipv4-num.csv", "200,100,US\n"),
            ("geo-whois-asn-country-ipv4-num.csv", "16777216,US\n"),
            (
                "geo-whois-asn-country-ipv4-num.csv",
                "16777216,4294967296,US\n",
            ),
            ("geo-whois-asn-country-ipv6-num.csv", "1,2\n"),
        ] {
            let malformed = fixture_with_data();
            malformed.write(file, bad);
            assert!(ContinentResolver::load(malformed.path()).is_err(), "{bad}");
            let resolver = ContinentResolver::load_or_empty(malformed.path());
            assert_eq!(resolver.resolve(ip("1.0.0.1")), Continent::Unknown, "{bad}");
        }
    }

    #[test]
    fn continent_labels_are_the_closed_set_the_dashboard_reads() {
        assert_eq!(
            Continent::ALL.map(Continent::label),
            ["af", "as", "eu", "na", "oc", "sa", "unknown"]
        );
        for (position, continent) in Continent::ALL.into_iter().enumerate() {
            assert_eq!(continent.index(), position);
        }
    }

    /// Loads the real data files from the folder `PULSE_GEO_DB_DIR` names and resolves well-known
    /// public addresses. Run with `cargo test --lib -- --ignored real_data`.
    #[test]
    #[ignore = "reads the real data files from PULSE_GEO_DB_DIR"]
    fn real_data_resolves_well_known_addresses() {
        let dir = std::env::var("PULSE_GEO_DB_DIR").expect("PULSE_GEO_DB_DIR");
        let resolver = ContinentResolver::load(Path::new(&dir)).unwrap();

        assert!(resolver.v4.0.len() > 100_000, "{}", resolver.v4.0.len());
        assert!(resolver.v6.0.len() > 100_000, "{}", resolver.v6.0.len());
        assert_eq!(resolver.resolve(ip("8.8.8.8")), Continent::Na);
        assert_eq!(resolver.resolve(ip("2001:4860:4860::8888")), Continent::Na);
        assert_eq!(resolver.resolve(ip("::ffff:8.8.8.8")), Continent::Na);
        assert_ne!(resolver.resolve(ip("1.1.1.1")), Continent::Unknown);
        assert_ne!(
            resolver.resolve(ip("2606:4700:4700::1111")),
            Continent::Unknown
        );
        assert_eq!(resolver.resolve(ip("127.0.0.1")), Continent::Unknown);
        assert_eq!(resolver.resolve(ip("192.168.1.1")), Continent::Unknown);
    }
}
