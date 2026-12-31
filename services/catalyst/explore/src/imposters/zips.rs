//! The imposter zip's contract: a `{x},{y}-spec.json` member whose `crc`
//! (the tile's key, a JSON number of up to 128 bits) and `version` (the bake
//! version) must equal those of the request before the archive lands (a bake
//! that wrote a stale or foreign tile is refused, and the Explorer draws no
//! tile of another version), and beside it the textures the Explorer draws the
//! tile with: always its floor, `{x},{y}-floor.boimp`, and `{x},{y}.boimp` when
//! the spec has an imposter, which can only be the tile's own. The Explorer unpacks an archive
//! into the one directory it keeps a realm's tiles of a level in, so any other
//! member could stand in for another tile.

use std::io::{Cursor, Read, Write};

use anyhow::{Context, Result, anyhow};
use dcl_imposter_tiles::Spec;

use super::key::ImposterKey;

fn read_spec(bytes: &[u8], spec_member: &str) -> Result<Spec> {
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).context("unreadable zip")?;
    let mut member = archive
        .by_name(spec_member)
        .with_context(|| format!("missing zip member {spec_member}"))?;
    let mut buf = Vec::new();
    member
        .read_to_end(&mut buf)
        .context("reading spec member")?;
    serde_json::from_slice(&buf).context("reading the spec")
}

/// The spec of the archive of `key` in `bytes`, once the archive meets the
/// contract.
pub fn verify_zip(bytes: &[u8], key: &ImposterKey) -> Result<Spec> {
    let members = key.member_names();
    let archive = zip::ZipArchive::new(Cursor::new(bytes)).context("unreadable zip")?;
    for name in archive.file_names() {
        let name = name.context("a zip member's name")?;
        if !members.iter().any(|member| *member == name) {
            return Err(anyhow!("zip member {name:?} is none of the tile's"));
        }
    }
    let found = read_spec(bytes, &key.spec_member_name())?;
    if found.crc != key.key {
        return Err(anyhow!(
            "spec key {:032x} does not match key {}",
            found.crc,
            key.hex()
        ));
    }
    if found.version != key.version {
        return Err(anyhow!(
            "spec of bake version {} in an archive of version {}",
            found.version,
            key.version
        ));
    }
    let tile = format!("{},{}", key.tile.x, key.tile.y);
    if let Some(other) = found.imposters.keys().find(|at| **at != tile) {
        return Err(anyhow!("the spec has an imposter of {other:?}"));
    }
    let [_, volume, floor] = &members;
    let held = |member: &String| archive.index_for_name(member).is_some();
    if !held(floor) {
        return Err(anyhow!("missing zip member {floor}"));
    }
    if !found.imposters.is_empty() && !held(volume) {
        return Err(anyhow!("missing zip member {volume}"));
    }
    Ok(found)
}

pub fn stored_zip_bytes(members: &[(String, Vec<u8>)]) -> Result<Vec<u8>> {
    let mut cursor = Cursor::new(Vec::new());
    {
        let mut zw = zip::ZipWriter::new(&mut cursor);
        let options: zip::write::FileOptions<'_, '_, ()> =
            zip::write::FileOptions::default().compression_method(zip::CompressionMethod::Stored);
        for (name, data) in members {
            zw.start_file(name, options)
                .with_context(|| format!("adding {name} to the zip"))?;
            zw.write_all(data)
                .with_context(|| format!("writing {name} into the zip"))?;
        }
        zw.finish().context("finalizing the zip")?;
    }
    Ok(cursor.into_inner())
}

#[cfg(test)]
pub fn test_zip_bytes(x: i32, y: i32, key: u128) -> Vec<u8> {
    test_zip_bytes_of(dcl_imposter_tiles::BAKE_VERSION, x, y, key)
}

#[cfg(test)]
pub fn test_zip_bytes_of(version: u16, x: i32, y: i32, key: u128) -> Vec<u8> {
    test_zip_bytes_with(x, y, test_spec(version, key))
}

/// The archive of a tile that holds a scene that failed.
#[cfg(test)]
pub fn test_degraded_zip_bytes(x: i32, y: i32, key: u128) -> Vec<u8> {
    let spec = Spec {
        version: dcl_imposter_tiles::BAKE_VERSION,
        imposters: Default::default(),
        crc: key,
        degraded: true,
    };
    test_zip_bytes_with(x, y, serde_json::to_vec(&spec).unwrap())
}

#[cfg(test)]
fn test_zip_bytes_with(x: i32, y: i32, spec: Vec<u8>) -> Vec<u8> {
    stored_zip_bytes(&[
        (format!("{x},{y}-spec.json"), spec),
        (format!("{x},{y}.boimp"), vec![1u8; 64]),
        (format!("{x},{y}-floor.boimp"), vec![2u8; 32]),
    ])
    .unwrap()
}

/// A spec of a tile with nothing to show.
#[cfg(test)]
pub fn test_spec(version: u16, key: u128) -> Vec<u8> {
    serde_json::to_vec(&Spec {
        version,
        imposters: Default::default(),
        crc: key,
        degraded: false,
    })
    .unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: u128 = 0xfedc_ba98_7654_3210_0123_4567_89ab_cdef;

    #[test]
    fn verify_matches_spec_key() {
        let key = ImposterKey::new(1, 0, 0, 100, KEY).unwrap();
        verify_zip(&test_zip_bytes(0, 100, KEY), &key).unwrap();
    }

    #[test]
    fn verify_rejects_key_mismatch() {
        let key = ImposterKey::new(1, 0, 0, 100, KEY ^ 1).unwrap();
        assert!(verify_zip(&test_zip_bytes(0, 100, KEY), &key).is_err());
        let low = ImposterKey::new(1, 0, 0, 100, KEY & u128::from(u64::MAX)).unwrap();
        assert!(
            verify_zip(&test_zip_bytes(0, 100, KEY), &low).is_err(),
            "all 128 bits"
        );
    }

    /// The Explorer draws only a spec of its own bake version.
    #[test]
    fn verify_rejects_a_spec_of_another_version_or_none() {
        let key = ImposterKey::new(2, 0, 0, 100, KEY).unwrap();
        let unnamed = format!(r#"{{"imposters":{{}},"crc":{KEY}}}"#).into_bytes();
        for (spec, good) in [
            (test_spec(2, KEY), true),
            (test_spec(1, KEY), false),
            (unnamed, false),
        ] {
            let name = String::from_utf8_lossy(&spec).into_owned();
            let floor = ("0,100-floor.boimp".to_string(), vec![2]);
            let zip = stored_zip_bytes(&[(key.spec_member_name(), spec), floor]).unwrap();
            assert_eq!(verify_zip(&zip, &key).is_ok(), good, "{name}");
        }
    }

    /// An archive with a good spec and another tile's files, or a path out of
    /// the directory it is unpacked into, is refused whole.
    #[test]
    fn verify_rejects_members_of_no_tile_or_another() {
        let key = ImposterKey::new(1, 0, 0, 100, KEY).unwrap();
        let spec = (key.spec_member_name(), test_spec(1, KEY));
        let floor = ("0,100-floor.boimp".to_string(), vec![2]);
        let good = stored_zip_bytes(&[spec.clone(), floor.clone()]).unwrap();
        verify_zip(&good, &key).unwrap();
        for other in [
            "0,101-spec.json",
            "0,101.boimp",
            "../0,100.boimp",
            "sub/0,100.boimp",
            "0,100.boimp/",
            "readme.txt",
        ] {
            let other_member = (other.to_string(), vec![1]);
            let zip = stored_zip_bytes(&[spec.clone(), floor.clone(), other_member]).unwrap();
            assert!(verify_zip(&zip, &key).is_err(), "{other}");
        }
    }

    /// The Explorer draws every tile's floor, and the volume of one whose spec
    /// has an imposter.
    #[test]
    fn verify_requires_the_textures_the_tile_is_drawn_with() {
        let key = ImposterKey::new(1, 0, 0, 100, KEY).unwrap();
        for (imposter, textures, good) in [
            (None, &["0,100-floor.boimp"][..], true),
            (None, &[], false),
            (Some("0,100"), &["0,100-floor.boimp", "0,100.boimp"], true),
            (Some("0,100"), &["0,100-floor.boimp"], false),
            (Some("0,100"), &["0,100.boimp"], false),
            (Some("0,101"), &["0,100-floor.boimp", "0,100.boimp"], false),
        ] {
            let shown = dcl_imposter_tiles::SpecImposter {
                scale: 1.0,
                region_min: [0.0; 3],
                region_max: [16.0; 3],
                overhang: 0.0,
            };
            let spec = Spec {
                version: 1,
                imposters: imposter
                    .map(|at| (at.to_string(), shown))
                    .into_iter()
                    .collect(),
                crc: KEY,
                degraded: false,
            };
            let mut members = vec![(key.spec_member_name(), serde_json::to_vec(&spec).unwrap())];
            members.extend(textures.iter().map(|name| (name.to_string(), vec![1])));
            let zip = stored_zip_bytes(&members).unwrap();
            assert_eq!(
                verify_zip(&zip, &key).is_ok(),
                good,
                "{imposter:?} {textures:?}"
            );
        }
    }

    #[test]
    fn verify_rejects_garbage() {
        let key = ImposterKey::new(1, 0, 0, 100, KEY).unwrap();
        assert!(verify_zip(b"not a zip", &key).is_err());
        let other_tile = ImposterKey::new(1, 0, 0, 0, KEY).unwrap();
        assert!(verify_zip(&test_zip_bytes(0, 100, KEY), &other_tile).is_err());
    }
}
