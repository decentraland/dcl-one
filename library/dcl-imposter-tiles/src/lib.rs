//! The names of imposter tiles: their keys, where a store keeps their archives, and how the node
//! names one to its baker; and the spec each archive holds. The Explorer asks a store for the tile of the key it derives from a
//! realm's scenes, and the node derives the same key before it queues a bake; what either writes
//! the other reads, so both use these.
//!
//! A key is the first 16 bytes of a SHA-256 digest, the first byte the most significant, so its 32
//! hex digits, as file names and the database write it, are the digest's first 32.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// The baker's requested key or version no longer matches. Keep these codes
/// clear of low exit statuses used by the renderer's display wrapper.
pub const STALE_KEY_EXIT: u8 = 40;
/// The baker could not load its realm or its scene pointers.
pub const REALM_UNAVAILABLE_EXIT: u8 = 41;

/// The key of a scene's own (level 0) imposters: the digest of its entity id. Never 0, which means
/// "no scene".
pub fn scene_key(entity_id: &str) -> u128 {
    truncated_digest(Sha256::digest(entity_id.as_bytes()).into())
}

/// The key of the tile of `level` (1 or more) that starts at parcel `x`, `y`, from `child_key` of
/// each tile a level below it, called with where that one starts. None when a child's key is not
/// known.
pub fn parent_key(
    level: u32,
    x: i32,
    y: i32,
    mut child_key: impl FnMut(i32, i32) -> Option<u128>,
) -> Option<u128> {
    let half = 1 << (level - 1);
    let mut children = [0; 4];
    for (key, (dx, dy)) in children
        .iter_mut()
        .zip([(0, 0), (half, 0), (0, half), (half, half)])
    {
        *key = child_key(x + dx, y + dy)?;
    }
    Some(digest_children(children))
}

/// The digest of four children's keys, 16 bytes each, in the order (0, 0), (1, 0), (0, 1), (1, 1) of
/// x and y; 0 only when all of them are. The hash must not be linear (a crc, an xor of
/// rotations): the same scene repeats across children and levels, and its contributions could then
/// cancel.
fn digest_children(children: [u128; 4]) -> u128 {
    if children == [0; 4] {
        return 0;
    }
    let mut hasher = Sha256::new();
    for child in children {
        hasher.update(child.to_be_bytes());
    }
    truncated_digest(hasher.finalize().into())
}

/// The bake version this build writes and asks for. The key names only a tile's scenes, so a change
/// to what a bake makes of the same scenes bumps this: every tile then misses once and is baked
/// again.
pub const BAKE_VERSION: u16 = 1;

/// The largest tiles are 2^5 parcels a side.
pub const MAX_LEVEL: u8 = 5;

/// A tile's archive: the bake version that wrote it, the tile (of 2^`level` parcels a side, from
/// parcel `x`, `y`) and the tile's key.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Archive {
    pub version: u16,
    pub level: u8,
    pub x: i32,
    pub y: i32,
    pub key: u128,
}

/// Whether a tile of `level` starts at parcel `x`, `y`; none of a level above [`MAX_LEVEL`] does.
pub fn is_tile(level: u8, x: i32, y: i32) -> bool {
    let starts = |at: i32| (at >> level) << level == at;
    level <= MAX_LEVEL && starts(x) && starts(y)
}

impl Archive {
    /// None for a version or key of 0, a level above [`MAX_LEVEL`] and a parcel no tile of the
    /// level starts at.
    pub fn new(version: u16, level: u8, x: i32, y: i32, key: u128) -> Option<Self> {
        (version > 0 && key != 0 && is_tile(level, x, y)).then_some(Self {
            version,
            level,
            x,
            y,
            key,
        })
    }

    /// Where a store keeps it, below the store's `imposters/`:
    /// `v<version>/<level>/<x>,<y>.<key>.zip`.
    pub fn path(&self) -> String {
        format!("{}{:032x}.zip", self.tile_prefix(), self.key)
    }

    /// What the paths of the tile's archives in this version start with, whatever their keys.
    pub fn tile_prefix(&self) -> String {
        format!("{}.", self.tile())
    }

    /// The archive [`Self::path`] names; each has one spelling.
    pub fn from_path(path: &str) -> Option<Self> {
        let (tile, key) = path.strip_suffix(".zip")?.split_once('.')?;
        Self::of_tile(tile, key)
    }

    /// The value of `impost --expect-key`: `v<version>/<level>/<x>,<y>=<key>`.
    pub fn expect_arg(&self) -> String {
        format!("{}={:032x}", self.tile(), self.key)
    }

    /// The archive [`Self::expect_arg`] names; each has one spelling.
    pub fn from_expect_arg(arg: &str) -> Option<Self> {
        let (tile, key) = arg.split_once('=')?;
        Self::of_tile(tile, key)
    }

    fn tile(&self) -> String {
        format!("v{}/{}/{},{}", self.version, self.level, self.x, self.y)
    }

    fn of_tile(tile: &str, key: &str) -> Option<Self> {
        let mut parts = tile.splitn(3, '/');
        let version = parse_version(parts.next()?)?;
        let level = plain(parts.next()?)?;
        let (x, y) = parts.next()?.split_once(',')?;
        Self::new(version, level, plain(x)?, plain(y)?, parse_key(key)?)
    }
}

/// The JSON file of an archive that says what its textures show. The baker writes it, the Explorer
/// draws the tile by it, and the node keeps no archive whose spec is not the one asked for.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Spec {
    /// The bake version that wrote it; 0 in one written before it was named.
    #[serde(default)]
    pub version: u16,
    /// By the parcel each starts at, `<x>,<y>`; none for a tile with nothing to show.
    pub imposters: BTreeMap<String, SpecImposter>,
    /// The tile's key, a bare number of up to 128 bits.
    pub crc: u128,
    /// Whether the tile holds a scene that failed: one of its own, or of a tile it was baked from.
    #[serde(default)]
    pub degraded: bool,
}

/// One imposter of a [`Spec`], in world units.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct SpecImposter {
    pub scale: f32,
    pub region_min: [f32; 3],
    pub region_max: [f32; 3],
    /// 0 in one written before this field existed.
    #[serde(default)]
    pub overhang: f32,
}

/// A store's version directory, `v<version>`; from 1.
pub fn parse_version(name: &str) -> Option<u16> {
    plain(name.strip_prefix('v')?).filter(|version| *version > 0)
}

/// A number written as [`Archive`]'s names write it: no plus sign, leading zero or `-0`.
fn plain<T: std::str::FromStr + std::fmt::Display>(text: &str) -> Option<T> {
    text.parse().ok().filter(|n: &T| n.to_string() == text)
}

/// A key as file names and the database write it: exactly 32 lowercase hex digits, so each key has
/// one spelling.
pub fn parse_key(hex: &str) -> Option<u128> {
    let digit = |b: u8| b.is_ascii_digit() || (b'a'..=b'f').contains(&b);
    if hex.len() != 32 || !hex.bytes().all(digit) {
        return None;
    }
    u128::from_str_radix(hex, 16).ok()
}

/// The first 128 bits: a forged key needs a second preimage, 2^128 tries.
fn truncated_digest(digest: [u8; 32]) -> u128 {
    let mut key = [0; 16];
    key.copy_from_slice(&digest[..16]);
    // a digest of 16 zero bytes would read as "no scene"
    u128::from_be_bytes(key).max(1)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Computed with another SHA-256: `sha256("a")`, and that of the 64 bytes of the children.
    #[test]
    fn keys_are_the_start_of_the_digest() {
        let (a, b) = (scene_key("a"), scene_key("b"));
        assert_eq!(a, 0xca97_8112_ca1b_bdca_fac2_31b3_9a23_dc4d);
        assert_eq!(
            digest_children([a, b, 0, a]),
            0xa134_0bcd_a075_3f33_f6b0_017c_42f3_229b
        );
    }

    #[test]
    fn a_key_has_one_spelling() {
        let key = scene_key("a");
        let hex = format!("{key:032x}");
        assert_eq!(parse_key(&hex), Some(key));
        for other in [
            hex.to_uppercase(),
            hex[1..].to_owned(),
            format!("0{hex}"),
            format!("+{}", &hex[1..]),
            String::new(),
        ] {
            assert_eq!(parse_key(&other), None, "{other}");
        }
    }

    #[test]
    fn a_parent_of_empty_children_is_empty_and_the_order_counts() {
        let (a, b) = (scene_key("a"), scene_key("b"));
        assert_eq!(digest_children([0; 4]), 0);
        assert_ne!(digest_children([a, 0, 0, 0]), digest_children([0, a, 0, 0]));
        assert_ne!(digest_children([a, b, 0, 0]), digest_children([b, a, 0, 0]));
        assert_ne!(
            digest_children([a; 4]),
            0,
            "a repeated scene does not cancel"
        );
    }

    #[test]
    fn a_parent_asks_for_its_children_in_order() {
        let mut asked = Vec::new();
        let key = parent_key(3, -16, 104, |x, y| {
            asked.push((x, y));
            u128::try_from(asked.len()).ok()
        });
        assert_eq!(asked, [(-16, 104), (-12, 104), (-16, 108), (-12, 108)]);
        assert_eq!(key, Some(digest_children([1, 2, 3, 4])));
        assert_eq!(parent_key(1, 0, 0, |x, _| (x == 0).then_some(1)), None);
    }

    #[test]
    fn a_spec_reads_back_as_written() {
        let spec = Spec {
            version: 1,
            imposters: BTreeMap::from([(
                "-8,112".to_owned(),
                SpecImposter {
                    scale: 1.5,
                    region_min: [-128.0, 0.0, -1904.0],
                    region_max: [0.0, 109.25, -1792.0],
                    overhang: 2.5,
                },
            )]),
            crc: u128::MAX,
            degraded: true,
        };
        let json = r#"{"version":1,"imposters":{"-8,112":{"scale":1.5,"region_min":[-128.0,0.0,-1904.0],"region_max":[0.0,109.25,-1792.0],"overhang":2.5}},"crc":340282366920938463463374607431768211455,"degraded":true}"#;
        assert_eq!(serde_json::to_string(&spec).ok().as_deref(), Some(json));
        assert_eq!(serde_json::from_str(json).ok(), Some(spec));
        let unnamed = serde_json::from_str::<Spec>(r#"{"imposters":{},"crc":7}"#).ok();
        assert_eq!(
            unnamed.map(|spec| (spec.version, spec.crc, spec.degraded)),
            Some((0, 7, false))
        );
    }

    const KEY: u128 = 0x0123_4567_89ab_cdef_0123_4567_89ab_cdef;

    #[test]
    fn an_archive_reads_back_from_both_its_names() {
        let archive = Archive {
            version: 12,
            level: 3,
            x: -16,
            y: 104,
            key: KEY,
        };
        assert_eq!(
            archive.path(),
            "v12/3/-16,104.0123456789abcdef0123456789abcdef.zip"
        );
        assert_eq!(archive.tile_prefix(), "v12/3/-16,104.");
        assert_eq!(
            archive.expect_arg(),
            "v12/3/-16,104=0123456789abcdef0123456789abcdef"
        );
        for archive in [
            archive,
            Archive {
                version: BAKE_VERSION,
                level: 0,
                x: 0,
                y: -7,
                key: u128::MAX,
            },
            Archive {
                version: u16::MAX,
                level: MAX_LEVEL,
                x: i32::MIN,
                y: 0,
                key: 1,
            },
        ] {
            assert_eq!(Archive::from_path(&archive.path()), Some(archive));
            assert_eq!(
                Archive::from_expect_arg(&archive.expect_arg()),
                Some(archive)
            );
        }
    }

    #[test]
    fn an_archive_has_one_spelling_of_each_name() {
        let key = "0123456789abcdef0123456789abcdef";
        for tile in [
            "v0/0/0,0",
            "v01/0/0,0",
            "v+1/0/0,0",
            "1/0/0,0",
            "V1/0/0,0",
            "v65536/0/0,0",
            "v1/00/0,0",
            "v1/+3/0,0",
            "v1/-1/0,0",
            "v1/6/0,0",
            "v1/32/0,0",
            "v1/255/0,0",
            "v1/x/0,0",
            "v1/0/+1,0",
            "v1/0/01,0",
            "v1/0/-0,0",
            "v1/0/ 1,0",
            "v1/0/0",
            "v1/0/0,0,0",
            "v1/0",
            "v1/0/0/0,0",
            "v1/1/1,0",
            "v1/5/-31,0",
            "",
        ] {
            assert_eq!(
                Archive::from_path(&format!("{tile}.{key}.zip")),
                None,
                "{tile}"
            );
            assert_eq!(
                Archive::from_expect_arg(&format!("{tile}={key}")),
                None,
                "{tile}"
            );
        }
        for path in [
            format!("v1/0/0,0.{key}"),
            format!("v1/0/0,0.{key}.ZIP"),
            format!("v1/0/0,0.{key}-spec.json"),
            format!("v1/0/0,0.{:032x}.zip", 0),
            "v1/0/0,0.zip".to_owned(),
            "v1/0/0,0.1.zip".to_owned(),
        ] {
            assert_eq!(Archive::from_path(&path), None, "{path}");
        }
    }
}
