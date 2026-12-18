//! `catalyst bvimposters seed <dir>`: imports the archives an `impost
//! --zip-output <dir>` run wrote (`<dir>/imposters/v<version>/<level>/
//! <x>,<y>.<key>.zip`; `<dir>` may also be that `imposters` directory) into
//! the store, under the same names. An archive whose name is no key, or
//! whose spec does not name its key and version ([`zips::verify_zip`]), is
//! counted invalid and left out; one the store already has is left alone.
//!
//! [`seed_published`] imports the same tree into the durable publications
//! (`IMPOSTERS_DIR`) instead. Archives belong to no realm, so none is named.
//! Each archive passes the check a fetched or baked one does
//! ([`super::verify_archive`]), and is published as they are
//! ([`crate::publication`]).

use std::path::{Path, PathBuf};

use anyhow::{Context, Result};

use crate::filecache::FileCache;
use crate::imposters::key::{ImposterKey, MAX_LEVEL, parse_version, parse_zip_request};
use crate::imposters::zips;
use crate::publication::{Outcome, PublishedStore};

#[derive(Default, Debug, PartialEq, Eq)]
pub struct SeedCounts {
    pub imported: u64,
    pub skipped: u64,
    pub invalid: u64,
}

pub fn seed_into(store: &FileCache, source: &Path) -> Result<SeedCounts> {
    seed_with(
        source,
        |key| store.path(&key.rel()),
        |target, bytes| {
            let tmp = store
                .tmp_dir()
                .join(format!("seed-{}", uuid::Uuid::new_v4()));
            std::fs::write(&tmp, bytes).with_context(|| format!("writing {}", tmp.display()))?;
            if let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::rename(&tmp, target).with_context(|| format!("landing {}", target.display()))
        },
    )
}

/// Imports `source` into the publications. Runs on a blocking thread of the
/// runtime: each zip is published through the store's ledger.
pub fn seed_published(published: &PublishedStore, source: &Path) -> Result<SeedCounts> {
    seed_with(
        source,
        |key| published.path(&key.rel()),
        |target, bytes| {
            let rel = target
                .strip_prefix(published.root())
                .ok()
                .and_then(|rel| rel.to_str())
                .context("a published path lies under its root")?;
            match published.publish_blocking(rel, bytes)? {
                Outcome::Conflict(_) => {
                    anyhow::bail!("{rel} is already published with other bytes")
                }
                Outcome::Placed | Outcome::Kept => Ok(()),
            }
        },
    )
}

/// Walks `source`; `target_of` names where a key's zip goes (`None` refuses
/// the key), and `write` puts a verified zip there.
fn seed_with(
    source: &Path,
    target_of: impl Fn(&ImposterKey) -> Option<PathBuf>,
    write: impl Fn(&Path, &[u8]) -> Result<()>,
) -> Result<SeedCounts> {
    let nested = source.join("imposters");
    let root = if nested.is_dir() {
        nested
    } else {
        source.to_path_buf()
    };
    let mut counts = SeedCounts::default();
    let versions =
        std::fs::read_dir(&root).with_context(|| format!("reading {}", root.display()))?;
    for version in versions.flatten() {
        let version_name = version.file_name().to_string_lossy().into_owned();
        if parse_version(&version_name).is_none() {
            continue;
        }
        for level in 0..=MAX_LEVEL {
            let Ok(rd) = std::fs::read_dir(version.path().join(level.to_string())) else {
                continue;
            };
            for entry in rd.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if !name.ends_with(".zip") {
                    continue;
                }
                let Some(key) = parse_zip_request(&version_name, &level.to_string(), &name) else {
                    counts.invalid += 1;
                    continue;
                };
                let Some(target) = target_of(&key) else {
                    counts.invalid += 1;
                    continue;
                };
                if target.exists() {
                    counts.skipped += 1;
                    continue;
                }
                let zip = std::fs::read(entry.path())
                    .with_context(|| format!("reading {}", entry.path().display()))?;
                if zips::verify_zip(&zip, &key).is_err() {
                    counts.invalid += 1;
                    continue;
                }
                write(&target, &zip)?;
                counts.imported += 1;
            }
        }
    }
    Ok(counts)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::filecache::tests::tempdir;

    const A: u128 = 0x0123_4567_89ab_cdef_0123_4567_89ab_cdef;
    const B: u128 = 0xfedc_ba98_7654_3210_fedc_ba98_7654_3210;

    /// Writes an archive as `impost --zip-output` names it.
    fn write_zip(root: &Path, level: u8, x: i32, y: i32, key: u128) {
        let dir = root.join("imposters").join("v1").join(level.to_string());
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join(format!("{x},{y}.{key:032x}.zip")),
            zips::test_zip_bytes(x, y, key),
        )
        .unwrap();
    }

    #[test]
    fn seeds_an_impost_output_tree() {
        let dir = tempdir("imposters-seed");
        let corpus = dir.0.join("corpus");
        write_zip(&corpus, 0, 0, 100, A);
        write_zip(&corpus, 2, -64, -128, B);
        let level0 = corpus.join("imposters/v1/0");
        // a zip whose spec names another key, and a name that is no key
        std::fs::write(
            level0.join(format!("5,5.{B:032x}.zip")),
            zips::test_zip_bytes(5, 5, A),
        )
        .unwrap();
        std::fs::write(level0.join("6,6.42.zip"), zips::test_zip_bytes(6, 6, 42)).unwrap();
        std::fs::write(level0.join("notes.txt"), b"ignored").unwrap();

        let store = FileCache::new(dir.0.join("root"), u64::MAX);
        store.init().unwrap();
        let counts = seed_into(&store, &corpus).unwrap();
        assert_eq!(
            counts,
            SeedCounts {
                imported: 2,
                skipped: 0,
                invalid: 2
            }
        );
        let key = ImposterKey::new(1, 0, 0, 100, A).unwrap();
        let bytes = std::fs::read(store.path(&key.rel()).unwrap()).unwrap();
        zips::verify_zip(&bytes, &key).unwrap();
        let other = ImposterKey::new(1, 2, -64, -128, B).unwrap();
        assert!(store.path(&other.rel()).unwrap().is_file());

        // the `imposters` directory itself names the same tree
        let again = seed_into(&store, &corpus.join("imposters")).unwrap();
        assert_eq!((again.imported, again.skipped, again.invalid), (0, 2, 2));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn seeds_publications_under_their_keys() {
        // An import publishes from a blocking thread of the runtime.
        tokio::task::spawn_blocking(|| {
            let dir = tempdir("imposters-seed-published");
            let corpus = dir.0.join("corpus");
            write_zip(&corpus, 0, 0, 100, A);
            std::fs::create_dir_all(dir.0.join("pub")).unwrap();
            let published = PublishedStore::open(
                dir.0.join("pub"),
                crate::publication::IMPOSTERS,
                crate::publication::MemoryLedger::shared(),
            )
            .unwrap();
            let counts = seed_published(&published, &corpus).unwrap();
            assert_eq!((counts.imported, counts.skipped), (1, 0));
            let key = ImposterKey::new(1, 0, 0, 100, A).unwrap();
            assert_eq!(key.rel(), format!("v1/0/0,100.{A:032x}.zip"));
            let bytes = std::fs::read(published.path(&key.rel()).unwrap()).unwrap();
            zips::verify_zip(&bytes, &key).unwrap();
            let again = seed_published(&published, &corpus).unwrap();
            assert_eq!((again.imported, again.skipped), (0, 1));
        })
        .await
        .unwrap();
    }
}
