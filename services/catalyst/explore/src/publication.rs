//! A durable, keyed directory of published files: the asset-bundle
//! publications (`ASSET_BUNDLES_DIR`, `explore::api::ab_cdn`) and the
//! completed imposter archives (`IMPOSTERS_DIR`, `explore::imposters`).
//! Unlike [`crate::filecache`] it keeps no byte budget and evicts nothing:
//! a published key stays until its publisher retires it explicitly, so
//! several replicas can share one mount and a replacement pod serves what
//! an earlier one published.
//!
//! A publication writes the verified bytes to a unique sibling of the
//! target (`.<name>.publishing-<uuid>`, in the target's own directory, so
//! the rename never crosses filesystems), syncs the file, renames it over
//! the key and syncs the directory. A reader sees the previous file or the
//! whole new one, never a partial one: keys never name a dot-prefixed
//! segment, so a sibling in progress is unreachable. Concurrent writers of
//! one key each use their own sibling and converge on verified bytes; an
//! existing publication is kept, never rewritten. Siblings left by an
//! interrupted writer carry the `.publishing-` marker and are no key.

use std::io::Write as _;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};

use crate::filecache::valid_rel;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Published {
    /// This call published the key.
    Written,
    /// The key was already published; its file is kept.
    Kept,
}

#[derive(Clone, Debug)]
pub struct PublishedStore {
    root: PathBuf,
}

/// A published key: a valid relative path ([`valid_rel`]) none of whose
/// segments starts with a dot, so no key names a sibling in progress.
pub fn valid_key(rel: &str) -> bool {
    valid_rel(rel) && rel.split('/').all(|seg| !seg.starts_with('.'))
}

/// Whether `inner` is `outer` or lies beneath it, compared by path
/// components (no filesystem access).
pub fn nested(inner: &Path, outer: &Path) -> bool {
    inner.starts_with(outer)
}

impl PublishedStore {
    /// Opens (creating it when absent) the directory at the absolute `root`.
    pub fn open(root: PathBuf) -> Result<Self> {
        anyhow::ensure!(
            root.is_absolute(),
            "a publication directory must be absolute: {}",
            root.display()
        );
        std::fs::create_dir_all(&root).with_context(|| format!("creating {}", root.display()))?;
        Ok(Self { root })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// The file of `rel`; `None` for a key that is no valid published key.
    pub fn path(&self, rel: &str) -> Option<PathBuf> {
        valid_key(rel).then(|| self.root.join(rel))
    }

    pub fn contains(&self, rel: &str) -> bool {
        self.path(rel).is_some_and(|p| p.is_file())
    }

    /// The published bytes; `None` when absent, unreadable or no valid key.
    pub async fn read(&self, rel: &str) -> Option<Vec<u8>> {
        let path = self.path(rel)?;
        match tokio::fs::read(&path).await {
            Ok(bytes) => Some(bytes),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => {
                tracing::warn!(path = %path.display(), error = %e, "published file unreadable");
                None
            }
        }
    }

    /// Publishes `bytes`, already verified by the caller, under `rel`
    /// (blocking work; see the module docs for the steps).
    pub fn publish(&self, rel: &str, bytes: &[u8]) -> Result<Published> {
        let target = self
            .path(rel)
            .with_context(|| format!("invalid published key {rel:?}"))?;
        if target.is_file() {
            return Ok(Published::Kept);
        }
        let parent = target.parent().context("a published key has a parent")?;
        std::fs::create_dir_all(parent)
            .with_context(|| format!("creating {}", parent.display()))?;
        let name = target
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let sibling = parent.join(format!(".{name}.publishing-{}", uuid::Uuid::new_v4()));
        let written = write_synced(&sibling, bytes).and_then(|()| {
            std::fs::rename(&sibling, &target)
                .with_context(|| format!("publishing {}", target.display()))
        });
        if let Err(e) = written {
            let _ = std::fs::remove_file(&sibling);
            return Err(e);
        }
        sync_dir(parent).with_context(|| format!("syncing {}", parent.display()))?;
        Ok(Published::Written)
    }

    /// [`Self::publish`] off the async runtime.
    pub async fn publish_async(&self, rel: &str, bytes: bytes::Bytes) -> Result<Published> {
        let store = self.clone();
        let rel = rel.to_string();
        tokio::task::spawn_blocking(move || store.publish(&rel, &bytes))
            .await
            .context("publication task")?
    }

    /// Explicit retirement by the key's publisher; `Ok(false)` when absent.
    /// Nothing calls this on a byte budget or pod eviction.
    pub fn retire(&self, rel: &str) -> Result<bool> {
        let target = self
            .path(rel)
            .with_context(|| format!("invalid published key {rel:?}"))?;
        match std::fs::remove_file(&target) {
            Ok(()) => {
                if let Some(parent) = target.parent() {
                    sync_dir(parent).with_context(|| format!("syncing {}", parent.display()))?;
                }
                Ok(true)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e).with_context(|| format!("retiring {}", target.display())),
        }
    }
}

fn write_synced(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .with_context(|| format!("creating {}", path.display()))?;
    f.write_all(bytes)
        .with_context(|| format!("writing {}", path.display()))?;
    f.sync_all()
        .with_context(|| format!("syncing {}", path.display()))
}

/// Makes a rename in `dir` durable. Only Unix can open a directory to sync it.
fn sync_dir(dir: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    std::fs::File::open(dir)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = dir;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::filecache::tests::tempdir;

    #[test]
    fn keys_refuse_dot_segments_and_escapes() {
        for good in ["v49/assets/bafk_mac", "realms/a%3Ab/0/1,2.3.zip"] {
            assert!(valid_key(good), "{good}");
        }
        for bad in [
            "",
            "../x",
            "a/../b",
            ".a",
            "v49/.bafk_mac.publishing-1",
            "a//b",
            "a\\b",
        ] {
            assert!(!valid_key(bad), "{bad:?}");
        }
    }

    #[test]
    fn a_relative_root_is_refused() {
        assert!(PublishedStore::open(PathBuf::from("relative/dir")).is_err());
    }

    #[tokio::test]
    async fn publish_writes_once_and_keeps_the_existing_file() {
        let dir = tempdir("publication-once");
        let store = PublishedStore::open(dir.0.join("pub")).unwrap();
        assert_eq!(
            store.publish("v1/a/b", b"first").unwrap(),
            Published::Written
        );
        assert_eq!(store.publish("v1/a/b", b"second").unwrap(), Published::Kept);
        assert_eq!(store.read("v1/a/b").await.unwrap(), b"first");
        let leftovers: Vec<_> = std::fs::read_dir(dir.0.join("pub/v1/a"))
            .unwrap()
            .flatten()
            .map(|e| e.file_name())
            .collect();
        assert_eq!(leftovers.len(), 1, "{leftovers:?}");
        assert!(store.retire("v1/a/b").unwrap());
        assert!(!store.retire("v1/a/b").unwrap());
        assert!(store.read("v1/a/b").await.is_none());
    }

    /// Writers racing on one key never expose a partial file: every read
    /// during the race sees nothing or one writer's whole bytes, and no
    /// sibling outlives its writer.
    #[test]
    fn concurrent_writers_of_one_key_never_expose_partial_bytes() {
        let dir = tempdir("publication-race");
        let store = PublishedStore::open(dir.0.join("pub")).unwrap();
        let bodies: Vec<Vec<u8>> = (0u8..8).map(|i| vec![i; 1 << 20]).collect();
        let stop = std::sync::atomic::AtomicBool::new(false);
        std::thread::scope(|s| {
            let reader = s.spawn(|| {
                let path = store.path("v1/assets/x_mac").unwrap();
                let mut seen = 0;
                while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                    if let Ok(bytes) = std::fs::read(&path) {
                        assert_eq!(bytes.len(), 1 << 20);
                        assert!(bytes.iter().all(|b| *b == bytes[0]));
                        seen += 1;
                    }
                }
                seen
            });
            let writers: Vec<_> = bodies
                .iter()
                .map(|body| s.spawn(|| store.publish("v1/assets/x_mac", body).unwrap()))
                .collect();
            for w in writers {
                w.join().unwrap();
            }
            stop.store(true, std::sync::atomic::Ordering::Relaxed);
            reader.join().unwrap();
        });
        let names: Vec<_> = std::fs::read_dir(dir.0.join("pub/v1/assets"))
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["x_mac".to_string()]);
    }

    /// An interrupted writer's sibling is no key and hides nothing: the key
    /// stays unpublished until a whole publication lands.
    #[tokio::test]
    async fn an_interrupted_publication_exposes_nothing() {
        let dir = tempdir("publication-interrupted");
        let store = PublishedStore::open(dir.0.join("pub")).unwrap();
        std::fs::create_dir_all(dir.0.join("pub/v1/assets")).unwrap();
        std::fs::write(
            dir.0.join("pub/v1/assets/.x_mac.publishing-dead"),
            b"partial",
        )
        .unwrap();
        assert!(!store.contains("v1/assets/x_mac"));
        assert!(store.read("v1/assets/x_mac").await.is_none());
        assert!(
            store
                .read("v1/assets/.x_mac.publishing-dead")
                .await
                .is_none()
        );
        store.publish("v1/assets/x_mac", b"whole").unwrap();
        assert_eq!(store.read("v1/assets/x_mac").await.unwrap(), b"whole");
    }
}
