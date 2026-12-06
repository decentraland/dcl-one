//! The imposter key: a level-aligned tile plus the crc the explorer baked
//! into the request (`{x},{y}.{crc}.zip`, `{x},{y}.{crc}-spec.json`). The
//! crc is the ETag and the cache key; level 0..=5, coordinates a multiple
//! of `2^level`, crc never 0.

pub const MAX_LEVEL: u8 = 5;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct TileKey {
    pub level: u8,
    pub x: i32,
    pub y: i32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct ImposterKey {
    pub tile: TileKey,
    pub crc: u32,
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
}

/// Only tiles overlapping Genesis City are baked; one further out renders empty.
pub fn within_bake_bounds(tile: &TileKey) -> bool {
    let (x0, y0, x1, y1) = crate::shared::parcel::WORLD_BOUNDS;
    let last = (1i64 << tile.level) - 1;
    let (x, y) = (i64::from(tile.x), i64::from(tile.y));
    x <= x1 && x + last >= x0 && y <= y1 && y + last >= y0
}

impl ImposterKey {
    pub fn new(level: u8, x: i32, y: i32, crc: u32) -> Option<Self> {
        if crc == 0 {
            return None;
        }
        Some(Self {
            tile: TileKey::new(level, x, y)?,
            crc,
        })
    }

    pub fn zip_name(&self) -> String {
        format!("{},{}.{}.zip", self.tile.x, self.tile.y, self.crc)
    }

    pub fn spec_member_name(&self) -> String {
        format!("{},{}-spec.json", self.tile.x, self.tile.y)
    }

    /// Where the zip lives under the file cache: `{level}/{x},{y}.{crc}.zip`.
    pub fn rel(&self) -> String {
        format!("{}/{}", self.tile.level, self.zip_name())
    }

    /// Where the zip is published for the realm directory `realm_dir`
    /// ([`realm_dir_of`]): `realms/{realm_dir}/{level}/{x},{y}.{crc}.zip`.
    pub fn published_rel(&self, realm_dir: &str) -> String {
        format!("realms/{realm_dir}/{}", self.rel())
    }
}

/// The longest realm directory name; most filesystems cap a name at 255 bytes.
const MAX_REALM_DIR: usize = 255;

/// A realm's directory under `realms/` in the publications: the realm
/// percent-encoded once, as the renderer names its output directory. `None`
/// for an empty realm, one with control characters, or one whose name would
/// be too long or start with a dot (no `.`/`..` segment can form).
pub fn realm_dir_of(realm: &str) -> Option<String> {
    if realm.is_empty() || realm.chars().any(char::is_control) {
        return None;
    }
    let dir = urlencoding::encode(realm).into_owned();
    (dir.len() <= MAX_REALM_DIR && !dir.starts_with('.')).then_some(dir)
}

/// The realm directory of an already-encoded name: the route's realm
/// segment (the client escapes it twice and the router undoes one) or a
/// renderer's output directory. It is decoded once and encoded again, so
/// `%3a` and `%3A` name one realm and two different realms never share one.
pub fn realm_dir_of_encoded(encoded: &str) -> Option<String> {
    realm_dir_of(&urlencoding::decode(encoded).ok()?)
}

fn parse_coords_crc(stem: &str) -> Option<(i32, i32, u32)> {
    let (coords, crc_str) = stem.rsplit_once('.')?;
    let crc: u32 = crc_str.parse().ok()?;
    let (x, y) = crate::auth::pointer::parse_pointer(coords)?;
    Some((i32::try_from(x).ok()?, i32::try_from(y).ok()?, crc))
}

pub fn parse_zip_request(level_seg: &str, file: &str) -> Option<ImposterKey> {
    let level: u8 = level_seg.parse().ok()?;
    let stem = file.strip_suffix(".zip")?;
    let (x, y, crc) = parse_coords_crc(stem)?;
    ImposterKey::new(level, x, y, crc)
}

pub fn parse_spec_request(level_seg: &str, file: &str) -> Option<ImposterKey> {
    let level: u8 = level_seg.parse().ok()?;
    let stem = file.strip_suffix("-spec.json")?;
    let (x, y, crc) = parse_coords_crc(stem)?;
    ImposterKey::new(level, x, y, crc)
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

    #[test]
    fn parses_negative_coordinates() {
        let key = parse_zip_request("0", "-64,-128.123.zip").unwrap();
        assert_eq!(key.tile.x, -64);
        assert_eq!(key.tile.y, -128);
        assert_eq!(key.crc, 123);
        assert_eq!(key.rel(), "0/-64,-128.123.zip");
    }

    #[test]
    fn parses_level_aligned_tiles() {
        assert!(parse_zip_request("3", "-64,-128.123.zip").is_some());
        assert!(parse_zip_request("5", "-32,96.1.zip").is_some());
    }

    #[test]
    fn rejects_unaligned_tiles() {
        assert!(parse_zip_request("1", "1,0.123.zip").is_none());
        assert!(parse_zip_request("2", "0,-2.123.zip").is_none());
        assert!(parse_zip_request("5", "-31,0.123.zip").is_none());
    }

    #[test]
    fn rejects_crc_zero() {
        assert!(parse_zip_request("0", "0,100.0.zip").is_none());
    }

    #[test]
    fn rejects_crc_out_of_bounds() {
        assert!(parse_zip_request("0", "0,100.4294967295.zip").is_some());
        assert!(parse_zip_request("0", "0,100.4294967296.zip").is_none());
        assert!(parse_zip_request("0", "0,100.-1.zip").is_none());
    }

    #[test]
    fn rejects_level_out_of_range() {
        assert!(parse_zip_request("6", "0,0.123.zip").is_none());
        assert!(parse_zip_request("x", "0,0.123.zip").is_none());
    }

    #[test]
    fn rejects_malformed_names() {
        assert!(parse_zip_request("0", "0,100.123").is_none());
        assert!(parse_zip_request("0", "0.100.123.zip").is_none());
        assert!(parse_zip_request("0", "a,b.123.zip").is_none());
    }

    #[test]
    fn parses_spec_request() {
        let key = parse_spec_request("0", "0,100.3504527830-spec.json").unwrap();
        assert_eq!(key.crc, 3504527830);
        assert_eq!(key.spec_member_name(), "0,100-spec.json");
    }

    #[test]
    fn realm_dirs_encode_once_and_never_alias() {
        let main = "https://realm-provider.decentraland.org/main";
        let dir = realm_dir_of(main).unwrap();
        assert_eq!(dir, "https%3A%2F%2Frealm-provider.decentraland.org%2Fmain");
        assert_eq!(realm_dir_of_encoded(&dir).as_deref(), Some(dir.as_str()));
        assert_eq!(
            realm_dir_of_encoded("https%3a%2f%2frealm-provider.decentraland.org%2fmain"),
            Some(dir.clone()),
            "one realm whatever the case of its escapes"
        );
        let other = realm_dir_of("https://my-realm.example.test").unwrap();
        assert_ne!(dir, other);
        let key = ImposterKey::new(0, 1, -2, 7).unwrap();
        assert_ne!(key.published_rel(&dir), key.published_rel(&other));
        assert_eq!(
            key.published_rel(&other),
            "realms/https%3A%2F%2Fmy-realm.example.test/0/1,-2.7.zip"
        );
        assert!(crate::publication::valid_key(&key.published_rel(&dir)));
        for bad in ["", ".", "..", ".hidden", "a\nb"] {
            assert_eq!(realm_dir_of(bad), None, "{bad:?}");
        }
        assert_eq!(realm_dir_of_encoded("%2E%2E"), None);
        assert_eq!(realm_dir_of_encoded("%FF"), None, "no UTF-8 realm");
        assert_eq!(realm_dir_of("a/b").as_deref(), Some("a%2Fb"));
        assert_eq!(realm_dir_of(&"x".repeat(300)), None);
    }

    #[test]
    fn tile_label_shape() {
        let tile = TileKey::new(2, -64, -128).unwrap();
        assert_eq!(tile.label(), "2/-64,-128");
    }
}
