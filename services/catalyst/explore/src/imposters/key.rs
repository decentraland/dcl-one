//! The imposter key: a bake version, a level-aligned tile and the key the
//! explorer derives from the tile's scenes
//! (`v{version}/{level}/{x},{y}.{key}.zip`, the key 32 lowercase hex digits).
//! The key names the scenes alone, so every realm with those scenes at the
//! tile shares the archive; it is the ETag and the cache key. Level 0..=5,
//! coordinates a multiple of `2^level`, version at least 1, key never 0.

use std::collections::HashMap;

use anyhow::Context as _;

pub const MAX_LEVEL: u8 = 5;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct TileKey {
    pub level: u8,
    pub x: i32,
    pub y: i32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct ImposterKey {
    pub version: u16,
    pub tile: TileKey,
    pub key: u128,
}

impl TileKey {
    pub fn new(level: u8, x: i32, y: i32) -> Option<Self> {
        if level > MAX_LEVEL {
            return None;
        }
        if (x >> level) << level != x || (y >> level) << level != y {
            return None;
        }
        Some(Self { level, x, y })
    }

    pub fn label(&self) -> String {
        format!("{}/{},{}", self.level, self.x, self.y)
    }

    /// What every stored archive of this tile in bake version `version`
    /// starts with, whatever its key ([`ImposterKey::rel`]).
    pub fn stored_prefix(&self, version: u16) -> String {
        format!("v{version}/{}/{},{}.", self.level, self.x, self.y)
    }

    /// Whether `other` lies inside this tile: the same tile or one below it.
    pub fn covers(&self, other: &TileKey) -> bool {
        let extent = 1i64 << self.level;
        let inside = |origin: i32, at: i32| {
            (i64::from(origin)..i64::from(origin) + extent).contains(&i64::from(at))
        };
        other.level <= self.level && inside(self.x, other.x) && inside(self.y, other.y)
    }
}

/// Only tiles overlapping Genesis City are baked; one further out renders empty.
pub fn within_bake_bounds(tile: &TileKey) -> bool {
    let (x0, y0, x1, y1) = crate::shared::parcel::WORLD_BOUNDS;
    let last = (1i64 << tile.level) - 1;
    let (x, y) = (i64::from(tile.x), i64::from(tile.y));
    x <= x1 && x + last >= x0 && y <= y1 && y + last >= y0
}

impl ImposterKey {
    pub fn new(version: u16, level: u8, x: i32, y: i32, key: u128) -> Option<Self> {
        if version == 0 || key == 0 {
            return None;
        }
        Some(Self {
            version,
            tile: TileKey::new(level, x, y)?,
            key,
        })
    }

    /// The key as file names and ETags write it.
    pub fn hex(&self) -> String {
        format!("{:032x}", self.key)
    }

    pub fn zip_name(&self) -> String {
        format!("{},{}.{}.zip", self.tile.x, self.tile.y, self.hex())
    }

    pub fn spec_member_name(&self) -> String {
        format!("{},{}-spec.json", self.tile.x, self.tile.y)
    }

    /// Every file the tile's archive may hold: its spec and its two textures.
    pub fn member_names(&self) -> [String; 3] {
        let TileKey { x, y, .. } = self.tile;
        [
            self.spec_member_name(),
            format!("{x},{y}.boimp"),
            format!("{x},{y}-floor.boimp"),
        ]
    }

    /// Where the zip lives in a store, the local one and the publications
    /// alike: `v{version}/{level}/{x},{y}.{key}.zip`.
    pub fn rel(&self) -> String {
        format!("v{}/{}/{}", self.version, self.tile.level, self.zip_name())
    }

    /// What `impost --expect-key` takes: `v{version}/{level}/{x},{y}={key}`.
    pub fn expect_arg(&self) -> String {
        format!(
            "v{}/{}/{},{}={}",
            self.version,
            self.tile.level,
            self.tile.x,
            self.tile.y,
            self.hex()
        )
    }
}

/// The longest realm directory name; most filesystems cap a name at 255 bytes.
const MAX_REALM_DIR: usize = 255;

/// A realm percent-encoded once, as the renderer names its cache directory:
/// what two spellings of one realm share ([`spelling_key`]). `None`
/// for an empty realm, one with control characters, or one whose name would
/// be too long or start with a dot (no `.`/`..` segment can form).
pub fn realm_dir_of(realm: &str) -> Option<String> {
    if realm.is_empty() || realm.chars().any(char::is_control) {
        return None;
    }
    let dir = urlencoding::encode(realm).into_owned();
    (dir.len() <= MAX_REALM_DIR && !dir.starts_with('.')).then_some(dir)
}

/// A realm's address for comparisons: scheme and host lowercased, a default
/// port (`:443` for https, `:80` for http) dropped, and trailing slashes and
/// one `/about` suffix trimmed from the path, which keeps its case.
/// `<server>`, `<server>/` and `<server>/about` (the renderer keys its tiles
/// by the about document's URL) are one realm.
fn realm_base(realm: &str) -> String {
    let (origin, path) = match realm.split_once("://") {
        Some((scheme, rest)) => {
            let scheme = scheme.to_ascii_lowercase();
            let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
            let (authority, path) = rest.split_at(end);
            let (user, host) = match authority.rsplit_once('@') {
                Some((user, host)) => (Some(user), host),
                None => (None, authority),
            };
            let mut host = host.to_ascii_lowercase();
            let default_port = match scheme.as_str() {
                "https" => Some(":443"),
                "http" => Some(":80"),
                _ => None,
            };
            if let Some(trimmed) = default_port.and_then(|port| host.strip_suffix(port)) {
                host = trimmed.to_string();
            }
            let user = user.map(|u| format!("{u}@")).unwrap_or_default();
            (format!("{scheme}://{user}{host}"), path)
        }
        None => (String::new(), realm),
    };
    let path = path.trim_end_matches('/');
    let path = path
        .strip_suffix("/about")
        .unwrap_or(path)
        .trim_end_matches('/');
    format!("{origin}{path}")
}

/// Whether the encoded realm `encoded` (a route segment or a renderer's
/// output directory) and the plain realm `realm` name one realm, up to
/// [`realm_base`] and the case of percent escapes.
pub fn same_realm(encoded: &str, realm: &str) -> bool {
    let Ok(decoded) = urlencoding::decode(encoded) else {
        return false;
    };
    match (
        realm_dir_of(&realm_base(&decoded)),
        realm_dir_of(&realm_base(realm)),
    ) {
        (Some(a), Some(b)) => a == b,
        _ => false,
    }
}

/// The renderer's name for the realm it loads from `server`: the URL of its
/// about document, as the renderer requests and records it.
pub fn renderer_realm(server: &str) -> String {
    let about = format!("{server}/about");
    url::Url::parse(&about).map_or(about, String::from)
}

/// One configured realm: its canonical name and the spellings requests name it by.
pub type RealmEntry = (String, Vec<String>);

/// The realm the implicit spellings join.
pub const MAIN_REALM: &str = "main";
const MAX_REALMS: usize = 16;
const MAX_SPELLINGS: usize = 16;
const MAX_NAME: usize = 63;

/// `[a-z0-9][a-z0-9_-]{0,62}`: a directory name that needs no encoding.
fn valid_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    bytes
        .next()
        .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && name.len() <= MAX_NAME
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
}

/// What every spelling of one realm shares ([`same_realm`]).
fn spelling_key(spelling: &str) -> Option<String> {
    realm_dir_of(&realm_base(spelling))
}

fn checked_spelling(spelling: &str) -> anyhow::Result<String> {
    anyhow::ensure!(!spelling.trim().is_empty(), "an empty spelling");
    anyhow::ensure!(
        !spelling.contains(['?', '#']),
        "{spelling:?} carries a query or fragment"
    );
    if let Some((_, rest)) = spelling.split_once("://") {
        let authority = &rest[..rest.find('/').unwrap_or(rest.len())];
        anyhow::ensure!(!authority.contains('@'), "{spelling:?} carries user info");
    }
    spelling_key(spelling).with_context(|| {
        format!(
            "{spelling:?} names no realm: it must be free of control characters, not start \
             with a dot and stay within 255 bytes once percent-encoded"
        )
    })
}

/// The realm table (`BVIMPOSTERS_REALMS` and the implicit spellings): each
/// realm has one canonical name and the spellings requests name it by, in
/// their `?realm=`. A request names a realm by its canonical name or by a
/// configured spelling, up to [`same_realm`]; any other realm is unknown.
/// Archives belong to no realm: the table only decides whose misses may
/// queue a bake, which loads the URL the request named
/// ([`Realms::bake_address`]).
#[derive(Clone, Debug, Default)]
pub struct Realms {
    /// [`spelling_key`] of every spelling and of every name, to the name.
    names: HashMap<String, String>,
    /// Each name with its spellings as configured, in order.
    spellings: Vec<RealmEntry>,
}

impl Realms {
    /// The table of `explicit` plus the implicit spellings, which join
    /// [`MAIN_REALM`] unless an explicit spelling already names their realm:
    /// `upstream_realm`, and every address under `public_url` at which this
    /// node answers the main realm's about document
    /// ([`crate::api::realm_provider::own_about_bases`]). Those addresses
    /// are one realm: when an explicit entry names one of them, the rest
    /// join that entry's realm, and when entries put them under several
    /// realms the rest join none. Refuses an invalid or repeated name, an
    /// invalid spelling, a spelling under two names (or equal to another
    /// realm's name) and more than 16 realms or 16 spellings of one realm.
    pub fn build(
        explicit: &[RealmEntry],
        public_url: Option<&str>,
        upstream_realm: Option<&str>,
    ) -> anyhow::Result<Self> {
        anyhow::ensure!(
            explicit.len() <= MAX_REALMS,
            "BVIMPOSTERS_REALMS names more than {MAX_REALMS} realms"
        );
        let mut table = Self::default();
        for (name, spellings) in explicit {
            anyhow::ensure!(
                valid_name(name),
                "BVIMPOSTERS_REALMS: realm name {name:?} must match [a-z0-9][a-z0-9_-]{{0,62}}"
            );
            anyhow::ensure!(
                table.names.insert(name.clone(), name.clone()).is_none(),
                "BVIMPOSTERS_REALMS names realm {name:?} twice"
            );
            anyhow::ensure!(
                spellings.len() <= MAX_SPELLINGS,
                "BVIMPOSTERS_REALMS: realm {name:?} has more than {MAX_SPELLINGS} spellings"
            );
            table.spellings.push((name.clone(), Vec::new()));
        }
        for (name, spellings) in explicit {
            for spelling in spellings {
                let key = checked_spelling(spelling)
                    .with_context(|| format!("BVIMPOSTERS_REALMS: realm {name:?}"))?;
                match table.names.get(&key) {
                    Some(other) if other != name => anyhow::bail!(
                        "BVIMPOSTERS_REALMS: {spelling:?} names both realm {other:?} and realm {name:?}"
                    ),
                    _ => table.add(name, key, spelling),
                }
            }
        }
        if let Some(realm) = upstream_realm {
            let key = checked_spelling(realm).context("BVIMPOSTERS_UPSTREAM_REALM")?;
            table.add_implicit(key, realm)?;
        }
        if let Some(public_url) = public_url {
            table.add_own(public_url)?;
        }
        Ok(table)
    }

    fn add(&mut self, name: &str, key: String, spelling: &str) {
        self.names.insert(key, name.to_string());
        if let Some((_, spellings)) = self.spellings.iter_mut().find(|(n, _)| n == name)
            && !spellings.iter().any(|s| s == spelling)
        {
            spellings.push(spelling.to_string());
        }
    }

    /// Adds this node's own addresses of the main realm under `public_url`.
    fn add_own(&mut self, public_url: &str) -> anyhow::Result<()> {
        let public_url = public_url.trim_end_matches('/');
        let mut own = Vec::new();
        for base in crate::api::realm_provider::own_about_bases() {
            let about = format!("{public_url}{base}/about");
            match checked_spelling(&about) {
                Ok(key) => own.push((key, about)),
                Err(e) => {
                    tracing::warn!(error = %format!("{e:#}"), "PUBLIC_URL names no imposter realm");
                    return Ok(());
                }
            }
        }
        let mut named: Vec<String> = own
            .iter()
            .filter_map(|(key, _)| self.names.get(key).cloned())
            .collect();
        named.sort_unstable();
        named.dedup();
        match named.as_slice() {
            [] => {
                for (key, about) in &own {
                    self.add_implicit(key.clone(), about)?;
                }
            }
            [name] => {
                for (key, about) in &own {
                    if !self.names.contains_key(key) {
                        self.add(name, key.clone(), about);
                    }
                }
            }
            several => tracing::warn!(
                realms = ?several,
                "BVIMPOSTERS_REALMS puts this node's own realm addresses under several realms; the others join none"
            ),
        }
        Ok(())
    }

    fn add_implicit(&mut self, key: String, spelling: &str) -> anyhow::Result<()> {
        if self.names.contains_key(&key) {
            return Ok(());
        }
        match self.names.get(MAIN_REALM) {
            Some(name) if name == MAIN_REALM => {}
            Some(other) => anyhow::bail!(
                "BVIMPOSTERS_REALMS: {MAIN_REALM:?} is a spelling of realm {other:?}, \
                 so {spelling:?} has no realm {MAIN_REALM:?} to join"
            ),
            None => {
                self.names
                    .insert(MAIN_REALM.to_string(), MAIN_REALM.to_string());
                self.spellings.push((MAIN_REALM.to_string(), Vec::new()));
            }
        }
        self.add(MAIN_REALM, key, spelling);
        Ok(())
    }

    pub fn is_empty(&self) -> bool {
        self.spellings.is_empty()
    }

    /// Whether `name` is a canonical name.
    pub fn contains(&self, name: &str) -> bool {
        self.spellings.iter().any(|(n, _)| n == name)
    }

    /// The canonical name of the plain realm `realm` (a name or a spelling).
    pub fn resolve(&self, realm: &str) -> Option<&str> {
        self.names.get(&spelling_key(realm)?).map(String::as_str)
    }

    /// The address a bake of a tile missed by a request naming `realm` loads:
    /// the request's own address, up to [`realm_base`], when it is a URL the
    /// table holds (a bare realm name is no address) and fits a queue row.
    pub fn bake_address(&self, realm: &str) -> Option<String> {
        if !realm.contains("://") {
            return None;
        }
        self.resolve(realm)?;
        let address = realm_base(realm);
        (address.len() <= MAX_BAKE_ADDRESS).then_some(address)
    }
}

/// The longest address a queue row holds (`ops.imposter_bakes.realm`).
pub const MAX_BAKE_ADDRESS: usize = 255;

/// A version segment: `v` and a number from 1, with no leading zero, so
/// each version has one spelling.
pub fn parse_version(segment: &str) -> Option<u16> {
    let digits = segment.strip_prefix('v')?;
    if digits.starts_with('0') || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok().filter(|version| *version > 0)
}

/// A key as file names write it: exactly 32 lowercase hex digits, so each
/// key has one spelling.
pub(crate) fn parse_hex_key(hex: &str) -> Option<u128> {
    if hex.len() != 32
        || !hex
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return None;
    }
    u128::from_str_radix(hex, 16).ok()
}

/// The key of a request's or a store's `v{version}`, `{level}` and
/// `{x},{y}.{key}.zip` segments.
pub fn parse_zip_request(version_seg: &str, level_seg: &str, file: &str) -> Option<ImposterKey> {
    let version = parse_version(version_seg)?;
    if level_seg.len() != 1 {
        return None;
    }
    let level: u8 = level_seg.parse().ok()?;
    let stem = file.strip_suffix(".zip")?;
    let (coords, hex) = stem.rsplit_once('.')?;
    let (x, y) = crate::auth::pointer::parse_pointer(coords)?;
    ImposterKey::new(
        version,
        level,
        i32::try_from(x).ok()?,
        i32::try_from(y).ok()?,
        parse_hex_key(hex)?,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bakes_stay_near_the_city() {
        for (level, x, y) in [(0, 0, 0), (0, -150, 150), (0, 163, 143), (5, -160, 128)] {
            assert!(within_bake_bounds(&TileKey::new(level, x, y).unwrap()));
        }
        for (level, x, y) in [
            (0, 164, 0),
            (0, 0, -151),
            (5, -192, 0),
            (5, i32::MIN, 0),
            (5, i32::MAX & !31, i32::MAX & !31),
        ] {
            assert!(!within_bake_bounds(&TileKey::new(level, x, y).unwrap()));
        }
    }

    const K: &str = "0123456789abcdef0123456789abcdef";

    fn zip(x: i32, y: i32) -> String {
        format!("{x},{y}.{K}.zip")
    }

    #[test]
    fn parses_negative_coordinates() {
        let key = parse_zip_request("v1", "0", &zip(-64, -128)).unwrap();
        assert_eq!((key.version, key.tile.x, key.tile.y), (1, -64, -128));
        assert_eq!(key.key, 0x0123_4567_89ab_cdef_0123_4567_89ab_cdef);
        assert_eq!(key.rel(), format!("v1/0/-64,-128.{K}.zip"));
        assert_eq!(key.expect_arg(), format!("v1/0/-64,-128={K}"));
        assert!(crate::publication::valid_key(&key.rel()));
        assert!(key.rel().starts_with(&key.tile.stored_prefix(1)));
    }

    #[test]
    fn parses_level_aligned_tiles() {
        assert!(parse_zip_request("v1", "3", &zip(-64, -128)).is_some());
        assert!(parse_zip_request("v12", "5", &zip(-32, 96)).is_some());
    }

    #[test]
    fn rejects_unaligned_tiles() {
        assert!(parse_zip_request("v1", "1", &zip(1, 0)).is_none());
        assert!(parse_zip_request("v1", "2", &zip(0, -2)).is_none());
        assert!(parse_zip_request("v1", "5", &zip(-31, 0)).is_none());
    }

    #[test]
    fn a_key_has_one_spelling() {
        let zeros = "00000000000000000000000000000000";
        assert!(
            parse_zip_request("v1", "0", &format!("0,0.{zeros}.zip")).is_none(),
            "key 0"
        );
        for hex in [
            "0123456789ABCDEF0123456789abcdef",
            "123456789abcdef0123456789abcdef",
            "00123456789abcdef0123456789abcdef",
            "+123456789abcdef0123456789abcdef",
            "3504527830",
        ] {
            assert!(
                parse_zip_request("v1", "0", &format!("0,0.{hex}.zip")).is_none(),
                "{hex}"
            );
        }
    }

    #[test]
    fn a_version_has_one_spelling() {
        assert_eq!(parse_version("v1"), Some(1));
        assert_eq!(parse_version("v65535"), Some(65535));
        for bad in ["v0", "v01", "1", "V1", "v", "v+1", "v65536", "realms"] {
            assert_eq!(parse_version(bad), None, "{bad}");
        }
    }

    #[test]
    fn rejects_level_out_of_range() {
        assert!(parse_zip_request("v1", "6", &zip(0, 0)).is_none());
        assert!(parse_zip_request("v1", "x", &zip(0, 0)).is_none());
        assert!(parse_zip_request("v1", "00", &zip(0, 0)).is_none());
    }

    #[test]
    fn rejects_malformed_names() {
        assert!(parse_zip_request("v1", "0", &format!("0,100.{K}")).is_none());
        assert!(parse_zip_request("v1", "0", &format!("0.100.{K}.zip")).is_none());
        assert!(parse_zip_request("v1", "0", &format!("a,b.{K}.zip")).is_none());
        assert!(parse_zip_request("v1", "0", &format!("0,100.{K}-spec.json")).is_none());
    }

    #[test]
    fn a_tile_covers_itself_and_the_tiles_below_it() {
        let tile = TileKey::new(2, -4, 8).unwrap();
        for (level, x, y) in [(2, -4, 8), (1, -2, 10), (0, -1, 11), (0, -4, 8)] {
            assert!(
                tile.covers(&TileKey::new(level, x, y).unwrap()),
                "{level}/{x},{y}"
            );
        }
        for (level, x, y) in [(3, -8, 8), (0, 0, 8), (0, -4, 12), (1, -6, 8), (2, 0, 8)] {
            assert!(
                !tile.covers(&TileKey::new(level, x, y).unwrap()),
                "{level}/{x},{y}"
            );
        }
    }

    #[test]
    fn realm_keys_never_alias() {
        let main = "https://realm-provider.decentraland.org/main";
        assert_eq!(
            realm_dir_of(main).unwrap(),
            "https%3A%2F%2Frealm-provider.decentraland.org%2Fmain"
        );
        assert_ne!(
            realm_dir_of(main),
            realm_dir_of("https://my-realm.example.test")
        );
        for bad in ["", ".", "..", ".hidden", "a\nb"] {
            assert_eq!(realm_dir_of(bad), None, "{bad:?}");
        }
        assert_eq!(realm_dir_of("a/b").as_deref(), Some("a%2Fb"));
        assert_eq!(realm_dir_of(&"x".repeat(300)), None);
    }

    #[test]
    fn a_realm_is_the_same_with_or_without_its_about_path() {
        let server = "https://node.example.test";
        for request in [
            "https://node.example.test",
            "https://node.example.test/",
            "https://node.example.test/about",
            "https://node.example.test/about/",
        ] {
            let encoded = realm_dir_of(request).unwrap();
            assert!(same_realm(&encoded, server), "{request}");
            assert!(same_realm(&encoded, "https://node.example.test/about"));
            assert!(same_realm(&encoded.to_lowercase(), server), "escape case");
        }
        let main = realm_dir_of("https://node.example.test/main/about").unwrap();
        assert!(same_realm(&main, "https://node.example.test/main"));
        assert!(!same_realm(&main, server), "a path below is another realm");
        for other in [
            "https://other.example.test/about",
            "https://node.example.test/abouts",
            "https://node.example.test/about/about",
            "",
        ] {
            let encoded = urlencoding::encode(other).into_owned();
            assert!(!same_realm(&encoded, server), "{other:?}");
        }
        assert!(!same_realm("%FF", server), "no UTF-8 realm");
    }

    #[test]
    fn a_realm_ignores_the_case_of_its_origin_and_its_default_port() {
        let main = "https://node.example.test/main";
        for request in [
            "HTTPS://Node.Example.TEST/main",
            "https://node.example.test:443/main",
            "https://NODE.example.test:443/main/about",
            "https://node.example.test:443",
        ] {
            let encoded = realm_dir_of(request).unwrap();
            let expected = !request.ends_with(":443");
            assert_eq!(same_realm(&encoded, main), expected, "{request}");
        }
        let plain = realm_dir_of("http://node.example.test:80/").unwrap();
        assert!(same_realm(&plain, "HTTP://node.example.test/about"));
        for other in [
            "https://node.example.test/Main",
            "https://node.example.test:8443/main",
            "https://node.example.test:4430/main",
            "http://node.example.test:443/main",
            "https://node.example.test:80/main",
            "http://node.example.test/main",
            "https://node.example.testmain",
            "https://node.example.test/mainx",
            "https://node.example.test/main/abouts",
            "https://node.example.test/main/about/about",
        ] {
            let encoded = realm_dir_of(other).unwrap();
            assert!(!same_realm(&encoded, main), "{other}");
        }
        assert!(same_realm("foo", "foo/about"));
        assert!(!same_realm("foo", "foobar"));
        assert!(!same_realm("Foo", "foo"), "no origin, no case folding");
    }

    fn entries(table: &[(&str, &[&str])]) -> Vec<RealmEntry> {
        table
            .iter()
            .map(|(name, spellings)| {
                (
                    name.to_string(),
                    spellings.iter().map(|s| s.to_string()).collect(),
                )
            })
            .collect()
    }

    #[test]
    fn a_request_resolves_by_name_or_by_any_form_of_a_configured_spelling() {
        let realms = Realms::build(
            &entries(&[
                (
                    "main",
                    &[
                        "https://realm.example.test/main",
                        "https://Node.example.test",
                    ],
                ),
                ("my-world", &["my-world.dcl.eth"]),
            ]),
            None,
            None,
        )
        .unwrap();
        for (request, name) in [
            ("main", Some("main")),
            ("https://realm.example.test/main/about", Some("main")),
            ("https://realm.example.test/main/", Some("main")),
            ("HTTPS://Realm.Example.TEST:443/main", Some("main")),
            ("https://node.example.test", Some("main")),
            ("https://node.example.test:443/about", Some("main")),
            ("my-world", Some("my-world")),
            ("my-world.dcl.eth", Some("my-world")),
            ("https://node.example.test/other", None),
            ("https://realm.example.test/Main", None),
            ("other.dcl.eth", None),
            ("Main", None),
            ("", None),
            ("..", None),
        ] {
            assert_eq!(realms.resolve(request), name, "{request}");
        }
        assert!(realms.contains("main") && realms.contains("my-world"));
        assert!(!realms.contains("https://realm.example.test/main"));
        let empty = Realms::default();
        assert!(empty.is_empty());
        assert_eq!(empty.resolve("main"), None);
    }

    #[test]
    fn the_implicit_spellings_join_main_unless_an_entry_names_them() {
        let public = "https://node.example.test/";
        let upstream = "https://realm.example.test/main/about";
        let realms = Realms::build(&[], Some(public), Some(upstream)).unwrap();
        assert_eq!(
            realms.resolve("https://node.example.test/about"),
            Some("main")
        );
        assert_eq!(
            realms.resolve("https://realm.example.test/main"),
            Some("main")
        );
        assert_eq!(realms.resolve("main"), Some("main"));

        // An explicit entry keeps the realm an implicit spelling would name.
        let realms = Realms::build(
            &entries(&[("genesis", &["https://realm.example.test/main"])]),
            Some(public),
            Some(upstream),
        )
        .unwrap();
        assert_eq!(realms.resolve(upstream), Some("genesis"));
        assert_eq!(realms.resolve("https://node.example.test"), Some("main"));
        assert!(realms.contains("main"));

        // The node's own addresses are one realm: an entry naming one takes them all.
        for named in [
            "https://node.example.test/about",
            "https://node.example.test/realm-provider-ea/main",
        ] {
            let realms =
                Realms::build(&entries(&[("genesis", &[named])]), Some(public), None).unwrap();
            for own in own_spellings("https://node.example.test") {
                assert_eq!(realms.resolve(&own), Some("genesis"), "{named}: {own}");
            }
            assert!(!realms.contains("main"), "{named}");
        }
        // Also when that entry is `main` under another name's spelling list.
        let realms = Realms::build(
            &entries(&[("genesis", &["main", "https://node.example.test/main"])]),
            Some(public),
            None,
        )
        .unwrap();
        for own in own_spellings("https://node.example.test") {
            assert_eq!(realms.resolve(&own), Some("genesis"), "{own}");
        }
        // Entries that split them leave the unnamed ones unknown.
        let split = Realms::build(
            &entries(&[
                ("a", &["https://node.example.test"]),
                ("b", &["https://node.example.test/main"]),
            ]),
            Some(public),
            None,
        )
        .unwrap();
        assert_eq!(split.resolve("https://node.example.test/about"), Some("a"));
        assert_eq!(
            split.resolve("https://node.example.test/main/about"),
            Some("b")
        );
        assert_eq!(
            split.resolve("https://node.example.test/realm-provider-ea/main/about"),
            None
        );
        assert!(!split.contains("main"));

        let none = Realms::build(&[], None, None).unwrap();
        assert!(none.is_empty());
        assert!(
            Realms::build(&[], None, Some(".hidden")).is_err(),
            "an upstream realm with no directory is refused"
        );
        assert!(
            Realms::build(&[], Some("."), None).unwrap().is_empty(),
            "a public URL that names no realm is left out"
        );
        let taken = Realms::build(&entries(&[("a", &["main"])]), Some(public), None);
        assert!(taken.is_err(), "main is another realm's spelling");
    }

    /// Every address under `public` at which the node answers the main
    /// realm's about document.
    fn own_spellings(public: &str) -> Vec<String> {
        [
            "/about",
            "/main",
            "/main/about",
            "/realm-provider-ea/main",
            "/realm-provider-ea/main/about",
            "/realm-provider-ea/about",
        ]
        .iter()
        .map(|path| format!("{public}{path}"))
        .collect()
    }

    /// The `?realm=` a client sends for the realm whose about document is at
    /// `about`, as the query extractor hands it over: the URL as `url::Url`
    /// prints it.
    fn client_realm(about: &str) -> String {
        String::from(url::Url::parse(about).unwrap())
    }

    /// The web client names Genesis by the realm provider's about URL under
    /// the node's origin: with `PUBLIC_URL` alone that resolves to `main`,
    /// as does every other address the node answers that document at. A
    /// world's realm stays unknown.
    #[test]
    fn the_realm_a_client_of_this_node_names_resolves_to_main() {
        for public in [
            "https://node.example.test",
            "https://node.example.test/",
            "https://Node.Example.test:443",
            "http://127.0.0.1:5141",
        ] {
            let realms = Realms::build(&[], Some(public), None).unwrap();
            let origin = String::from(url::Url::parse(public).unwrap());
            let origin = origin.trim_end_matches('/');
            assert_eq!(
                realms.resolve(&client_realm(&format!(
                    "{origin}/realm-provider-ea/main/about"
                ))),
                Some("main"),
                "{public}"
            );
            for own in own_spellings(origin) {
                assert_eq!(
                    realms.resolve(&client_realm(&own)),
                    Some("main"),
                    "{public}: {own}"
                );
            }
            for other in [
                format!("{origin}/world/name.dcl.eth/about"),
                format!("{origin}/worlds-content-server/world/name.dcl.eth/about"),
                format!("{origin}/realm-provider/main/about"),
                format!("{origin}/realm-provider-ea/Main/about"),
                "https://elsewhere.example.test/realm-provider-ea/main/about".to_string(),
            ] {
                assert_eq!(
                    realms.resolve(&client_realm(&other)),
                    None,
                    "{public}: {other}"
                );
            }
        }
    }

    #[test]
    fn an_invalid_table_is_refused() {
        let long_name = "n".repeat(64);
        let long_spelling = "x".repeat(300);
        let many_spellings: Vec<String> = (0..17).map(|i| format!("https://s{i}.test")).collect();
        let many: Vec<&str> = many_spellings.iter().map(String::as_str).collect();
        let cases: Vec<(&str, Vec<RealmEntry>)> = vec![
            ("uppercase name", entries(&[("Main", &["a.test"])])),
            ("leading dash", entries(&[("-main", &["a.test"])])),
            ("empty name", entries(&[("", &["a.test"])])),
            ("dotted name", entries(&[("a.b", &["a.test"])])),
            ("long name", entries(&[(long_name.as_str(), &["a.test"])])),
            (
                "repeated name",
                entries(&[("main", &["a.test"]), ("main", &["b.test"])]),
            ),
            ("empty spelling", entries(&[("main", &[""])])),
            ("blank spelling", entries(&[("main", &[" "])])),
            ("no directory", entries(&[("main", &[".hidden"])])),
            ("only an about path", entries(&[("main", &["/about"])])),
            ("too long", entries(&[("main", &[long_spelling.as_str()])])),
            ("query", entries(&[("main", &["https://a.test/x?y=1"])])),
            ("fragment", entries(&[("main", &["https://a.test/x#y"])])),
            ("user info", entries(&[("main", &["https://u:p@a.test"])])),
            (
                "one spelling, two names",
                entries(&[("a", &["https://a.test/about"]), ("b", &["HTTPS://A.test"])]),
            ),
            (
                "a spelling that is another realm's name",
                entries(&[("a", &["b"]), ("b", &["b.test"])]),
            ),
            ("17 spellings", entries(&[("main", many.as_slice())])),
            (
                "17 realms",
                (0..17)
                    .map(|i| (format!("r{i}"), vec![format!("r{i}.test")]))
                    .collect(),
            ),
        ];
        for (case, table) in cases {
            assert!(Realms::build(&table, None, None).is_err(), "{case}");
        }
        let widest = "n".repeat(63);
        let ok: Vec<RealmEntry> = (0..16)
            .map(|i| (format!("r{i}"), vec![format!("r{i}.test")]))
            .collect();
        assert!(Realms::build(&ok, None, None).is_ok());
        let repeated = entries(&[
            (widest.as_str(), &["a.test", "a.test/about"]),
            ("0_a-b", &["0_a-b", "b.test"]),
        ]);
        assert!(
            Realms::build(&repeated, None, None).is_ok(),
            "a realm may repeat a spelling and list its own name"
        );
    }

    #[test]
    fn tile_label_shape() {
        let tile = TileKey::new(2, -64, -128).unwrap();
        assert_eq!(tile.label(), "2/-64,-128");
    }
}
