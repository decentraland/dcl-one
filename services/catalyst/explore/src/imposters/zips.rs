//! The imposter zip's contract: a `{x},{y}-spec.json` member whose `crc`
//! (the tile's key, a JSON number of up to 128 bits) and `version` (the bake
//! version) must equal those of the request before the archive lands (a bake
//! that wrote a stale or foreign tile is refused, and the Explorer draws no
//! tile of another version), and beside it at most the tile's two textures,
//! `{x},{y}.boimp` and `{x},{y}-floor.boimp`. The Explorer unpacks an archive
//! into the one directory it keeps a realm's tiles of a level in, so any other
//! member could stand in for another tile.

use std::io::{Cursor, Read, Write};

use anyhow::{Context, Result, anyhow};

use super::key::ImposterKey;

/// The part of a spec the contract reads: typed fields, since a JSON value
/// keeps only 64 bits of an integer.
#[derive(serde::Deserialize)]
struct SpecKey {
    crc: u128,
    /// 0, no version, in a spec written before it named one.
    #[serde(default)]
    version: u16,
}

fn spec_key(bytes: &[u8], spec_member: &str) -> Result<SpecKey> {
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).context("unreadable zip")?;
    let mut member = archive
        .by_name(spec_member)
        .with_context(|| format!("missing zip member {spec_member}"))?;
    let mut buf = Vec::new();
    member
        .read_to_end(&mut buf)
        .context("reading spec member")?;
    serde_json::from_slice(&buf).context("spec member is no json with a crc of at most 128 bits")
}

pub fn verify_zip(bytes: &[u8], key: &ImposterKey) -> Result<()> {
    let members = key.member_names();
    let archive = zip::ZipArchive::new(Cursor::new(bytes)).context("unreadable zip")?;
    for name in archive.file_names() {
        let name = name.context("a zip member's name")?;
        if !members.iter().any(|member| *member == name) {
            return Err(anyhow!("zip member {name:?} is none of the tile's"));
        }
    }
    let found = spec_key(bytes, &key.spec_member_name())?;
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
    Ok(())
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
    test_zip_bytes_of(1, x, y, key)
}

#[cfg(test)]
pub fn test_zip_bytes_of(version: u16, x: i32, y: i32, key: u128) -> Vec<u8> {
    // as the engine writes it: the key a bare JSON number
    let spec = format!(r#"{{"version":{version},"imposters":{{}},"crc":{key}}}"#);
    stored_zip_bytes(&[
        (format!("{x},{y}-spec.json"), spec.into_bytes()),
        (format!("{x},{y}.boimp"), vec![1u8; 64]),
        (format!("{x},{y}-floor.boimp"), vec![2u8; 32]),
    ])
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
        for (version, good) in [
            (r#""version":2,"#, true),
            (r#""version":1,"#, false),
            ("", false),
        ] {
            let spec = format!(r#"{{{version}"imposters":{{}},"crc":{KEY}}}"#);
            let zip = stored_zip_bytes(&[(key.spec_member_name(), spec.into_bytes())]).unwrap();
            assert_eq!(verify_zip(&zip, &key).is_ok(), good, "{version}");
        }
    }

    /// An archive with a good spec and another tile's files, or a path out of
    /// the directory it is unpacked into, is refused whole.
    #[test]
    fn verify_rejects_members_of_no_tile_or_another() {
        let key = ImposterKey::new(1, 0, 0, 100, KEY).unwrap();
        let spec = (
            key.spec_member_name(),
            format!(r#"{{"version":1,"crc":{KEY}}}"#).into_bytes(),
        );
        let alone = stored_zip_bytes(std::slice::from_ref(&spec)).unwrap();
        verify_zip(&alone, &key).unwrap();
        for other in [
            "0,101-spec.json",
            "0,101.boimp",
            "../0,100.boimp",
            "sub/0,100.boimp",
            "0,100.boimp/",
            "readme.txt",
        ] {
            let zip = stored_zip_bytes(&[spec.clone(), (other.to_string(), vec![1])]).unwrap();
            assert!(verify_zip(&zip, &key).is_err(), "{other}");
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
