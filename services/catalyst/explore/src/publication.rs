//! A durable, keyed directory of published files: the asset-bundle
//! publications (`ASSET_BUNDLES_DIR`, `explore::api::ab_cdn`) and the
//! completed imposter archives (`IMPOSTERS_DIR`, `explore::imposters`).
//! Unlike [`crate::filecache`] it keeps no byte budget and evicts nothing:
//! a published key stays until its publisher retires it explicitly, so
//! several replicas can share one mount and a replacement pod serves what
//! an earlier one published.
//!
//! The root is an operator's durable mount: it must already exist as an
//! absolute directory, and is never created here. Every key is resolved
//! beneath it segment by segment: a segment that is a symbolic link, or a
//! file where a directory belongs, refuses the key, so no read, write or
//! retirement reaches outside the root through a link someone placed there.
//!
//! An immutable publication ([`PublishedStore::publish`]) writes the
//! verified bytes to a unique sibling of the target (`.<name>.publishing-
//! <uuid>`, in the target's own directory, so no step crosses filesystems),
//! syncs the file, hard-links it to the key and syncs the directory. A link
//! never replaces an existing name, so of writers racing on one key exactly
//! one lands; the others compare the landed bytes with theirs and keep them
//! when identical, or refuse with [`Conflict`] when they differ. Nothing
//! overwrites a published immutable body. This needs a filesystem with hard
//! links (local POSIX filesystems and NFS have them); where linking fails
//! the publication fails, it never falls back to a replacing rename.
//!
//! A mutable publication ([`PublishedStore::replace`], the asset-bundle
//! manifests) renames its synced sibling over the key: a reader sees the
//! previous file or the whole new one, never a partial one, as far as the
//! filesystem's rename is atomic for readers (local POSIX filesystems; on
//! NFS only for readers through the same server, nothing more is assumed).
//!
//! Keys never name a dot-prefixed segment, so a sibling in progress, or a
//! file set aside as corrupt (`.<name>.corrupt-<uuid>`), is no key.
//! [`PublishedStore::read_verified`] sets a file that fails its check aside
//! and reports it absent, so it is never served and a later verified
//! publication repairs the key.

use std::io::{Read as _, Write as _};
use std::path::{Component, Path, PathBuf};

use anyhow::{Context, Result};

use crate::filecache::valid_rel;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Published {
    /// This call published the key.
    Written,
    /// The key already held these very bytes; its file is kept.
    Kept,
}

/// An immutable key already holds other bytes than the ones offered.
#[derive(Debug)]
pub struct Conflict(pub String);

impl std::fmt::Display for Conflict {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{} is already published with other bytes; refusing to overwrite it",
            self.0
        )
    }
}

impl std::error::Error for Conflict {}

#[derive(Clone, Debug)]
pub struct PublishedStore {
    root: PathBuf,
}

/// A published key: a valid relative path ([`valid_rel`]) none of whose
/// segments starts with a dot, so no key names a sibling in progress.
pub fn valid_key(rel: &str) -> bool {
    valid_rel(rel) && rel.split('/').all(|seg| !seg.starts_with('.'))
}

/// `path` as the filesystem resolves it: its deepest existing ancestor
/// canonicalized (links and `..` followed), the rest appended after `.` and
/// `..` are applied lexically. `None` for a relative path.
pub fn resolved(path: &Path) -> Option<PathBuf> {
    if !path.is_absolute() {
        return None;
    }
    let mut rest = Vec::new();
    let mut existing = path;
    let base = loop {
        if let Ok(real) = existing.canonicalize() {
            break real;
        }
        rest.push(existing.file_name()?.to_os_string());
        existing = existing.parent()?;
    };
    let mut out = base;
    for name in rest.into_iter().rev() {
        match Path::new(&name).components().next() {
            Some(Component::ParentDir) => {
                out.pop();
            }
            Some(Component::CurDir) | None => {}
            _ => out.push(name),
        }
    }
    // A missing segment named `..` was kept above as a file name; normalize.
    let mut normal = PathBuf::new();
    for c in out.components() {
        match c {
            Component::ParentDir => {
                normal.pop();
            }
            Component::CurDir => {}
            other => normal.push(other),
        }
    }
    Some(normal)
}

/// Whether `a` and `b` are one directory or one contains the other, as the
/// filesystem resolves them ([`resolved`]): a symbolic link or a `..`
/// cannot hide an overlap. A path that cannot be resolved counts as
/// overlapping, so the caller refuses it.
pub fn overlapping(a: &Path, b: &Path) -> bool {
    match (resolved(a), resolved(b)) {
        (Some(a), Some(b)) => a.starts_with(&b) || b.starts_with(&a),
        _ => true,
    }
}

/// What lies at a key's path.
enum Entry {
    Absent,
    File(PathBuf),
}

impl PublishedStore {
    /// Opens the existing directory at the absolute `root`; a missing,
    /// relative or non-directory root is an error (the operator provisions
    /// the durable mount, the node never invents one).
    pub fn open(root: PathBuf) -> Result<Self> {
        anyhow::ensure!(
            root.is_absolute(),
            "a publication directory must be absolute: {}",
            root.display()
        );
        let real = root.canonicalize().with_context(|| {
            format!(
                "the publication directory {} must already exist",
                root.display()
            )
        })?;
        anyhow::ensure!(
            real.is_dir(),
            "the publication directory {} is no directory",
            root.display()
        );
        Ok(Self { root: real })
    }

    /// The canonical root.
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// The file of `rel`; `None` for a key that is no valid published key.
    /// Lexical only: [`Self::read`], [`Self::publish`], [`Self::replace`]
    /// and [`Self::retire`] check the segments on the filesystem.
    pub fn path(&self, rel: &str) -> Option<PathBuf> {
        valid_key(rel).then(|| self.root.join(rel))
    }

    /// Resolves `rel` beneath the root without following any link: every
    /// directory segment must be a real directory (created when `create`),
    /// and the key itself a regular file or absent.
    fn entry(&self, rel: &str, create: bool) -> Result<Entry> {
        let target = self
            .path(rel)
            .with_context(|| format!("invalid published key {rel:?}"))?;
        let mut dir = self.root.clone();
        let segments: Vec<&str> = rel.split('/').collect();
        for seg in &segments[..segments.len() - 1] {
            dir.push(seg);
            match std::fs::symlink_metadata(&dir) {
                Ok(md) if md.file_type().is_dir() => {}
                Ok(_) => anyhow::bail!(
                    "{} is a link or a file, not a directory of {}",
                    dir.display(),
                    self.root.display()
                ),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    if !create {
                        return Ok(Entry::Absent);
                    }
                    match std::fs::create_dir(&dir) {
                        Ok(()) => {}
                        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                            anyhow::ensure!(
                                std::fs::symlink_metadata(&dir)?.file_type().is_dir(),
                                "{} is a link or a file, not a directory",
                                dir.display()
                            );
                        }
                        Err(e) => {
                            return Err(e).with_context(|| format!("creating {}", dir.display()));
                        }
                    }
                }
                Err(e) => return Err(e).with_context(|| format!("inspecting {}", dir.display())),
            }
        }
        match std::fs::symlink_metadata(&target) {
            Ok(md) if md.file_type().is_file() => Ok(Entry::File(target)),
            Ok(_) => anyhow::bail!("{} is a link or a directory, not a file", target.display()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Entry::Absent),
            Err(e) => Err(e).with_context(|| format!("inspecting {}", target.display())),
        }
    }

    pub fn contains(&self, rel: &str) -> bool {
        matches!(self.entry(rel, false), Ok(Entry::File(_)))
    }

    /// The published bytes; `None` when absent, unreadable, behind a link
    /// or no valid key.
    pub fn read_blocking(&self, rel: &str) -> Option<Vec<u8>> {
        self.read_with_identity(rel).map(|(bytes, _)| bytes)
    }

    fn read_with_identity(&self, rel: &str) -> Option<(Vec<u8>, FileId)> {
        let path = match self.entry(rel, false) {
            Ok(Entry::File(path)) => path,
            Ok(Entry::Absent) => return None,
            Err(e) => {
                tracing::warn!(key = rel, error = %format!("{e:#}"), "published key refused");
                return None;
            }
        };
        let read = || -> std::io::Result<(Vec<u8>, FileId)> {
            let mut f = open_no_follow(&path)?;
            let id = FileId::of(&f.metadata()?);
            let mut bytes = Vec::new();
            f.read_to_end(&mut bytes)?;
            Ok((bytes, id))
        };
        match read() {
            Ok(read) => Some(read),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => {
                tracing::warn!(path = %path.display(), error = %e, "published file unreadable");
                None
            }
        }
    }

    /// [`Self::read_blocking`] off the async runtime.
    pub async fn read(&self, rel: &str) -> Option<Vec<u8>> {
        let store = self.clone();
        let rel = rel.to_string();
        tokio::task::spawn_blocking(move || store.read_blocking(&rel))
            .await
            .ok()
            .flatten()
    }

    /// The published bytes when `verify` accepts them. A file it refuses is
    /// set aside (renamed to a dot-prefixed sibling, which is no key) and
    /// reported absent: corrupt bytes are never served, and the key is free
    /// for a verified publication to repair.
    pub async fn read_verified<V>(&self, rel: &str, verify: V) -> Option<Vec<u8>>
    where
        V: FnOnce(&[u8]) -> Result<()> + Send + 'static,
    {
        let store = self.clone();
        let rel = rel.to_string();
        tokio::task::spawn_blocking(move || {
            let (bytes, id) = store.read_with_identity(&rel)?;
            match verify(&bytes) {
                Ok(()) => Some(bytes),
                Err(e) => {
                    tracing::error!(key = %rel, error = %format!("{e:#}"), "published file failed verification, set aside");
                    if let Err(e) = store.set_aside(&rel, id) {
                        tracing::warn!(key = %rel, error = %format!("{e:#}"), "corrupt published file not set aside");
                    }
                    None
                }
            }
        })
        .await
        .ok()
        .flatten()
    }

    /// Renames the file of `rel` to `.<name>.corrupt-<uuid>` when it is
    /// still the file `id` names (not one a repair landed meanwhile).
    fn set_aside(&self, rel: &str, id: FileId) -> Result<()> {
        let Entry::File(target) = self.entry(rel, false)? else {
            return Ok(());
        };
        if FileId::of(&std::fs::symlink_metadata(&target)?) != id {
            return Ok(());
        }
        let parent = target.parent().context("a published key has a parent")?;
        let aside = parent.join(format!(
            ".{}.corrupt-{}",
            file_name(&target),
            uuid::Uuid::new_v4()
        ));
        std::fs::rename(&target, &aside)
            .with_context(|| format!("setting {} aside", target.display()))?;
        sync_dir(parent).with_context(|| format!("syncing {}", parent.display()))?;
        Ok(())
    }

    /// Publishes `bytes`, already verified by the caller, under the
    /// immutable key `rel` (blocking work; see the module docs): identical
    /// bytes already there are kept, other bytes refuse with [`Conflict`].
    pub fn publish(&self, rel: &str, bytes: &[u8]) -> Result<Published> {
        if let Entry::File(_) = self.entry(rel, false)? {
            return self.compare(rel, bytes);
        }
        let Entry::Absent = self.entry(rel, true)? else {
            return self.compare(rel, bytes);
        };
        let target = self.root.join(rel);
        let parent = target.parent().context("a published key has a parent")?;
        let sibling = self.sibling(&target, "publishing");
        let linked = write_synced(&sibling, bytes)
            .and_then(|()| std::fs::hard_link(&sibling, &target).map_err(anyhow::Error::from));
        let _ = std::fs::remove_file(&sibling);
        match linked {
            Ok(()) => {
                sync_dir(parent).with_context(|| format!("syncing {}", parent.display()))?;
                Ok(Published::Written)
            }
            Err(e)
                if e.downcast_ref::<std::io::Error>()
                    .is_some_and(|e| e.kind() == std::io::ErrorKind::AlreadyExists) =>
            {
                self.compare(rel, bytes)
            }
            Err(e) => Err(e).with_context(|| format!("publishing {}", target.display())),
        }
    }

    fn compare(&self, rel: &str, bytes: &[u8]) -> Result<Published> {
        match self.read_blocking(rel) {
            Some(existing) if existing == bytes => Ok(Published::Kept),
            Some(_) => Err(Conflict(rel.to_string()).into()),
            None => anyhow::bail!("{rel} exists but cannot be read back"),
        }
    }

    /// [`Self::publish`] off the async runtime.
    pub async fn publish_async(&self, rel: &str, bytes: bytes::Bytes) -> Result<Published> {
        let store = self.clone();
        let rel = rel.to_string();
        tokio::task::spawn_blocking(move || store.publish(&rel, &bytes))
            .await
            .context("publication task")?
    }

    /// Publishes `bytes` under the mutable key `rel`, replacing what it
    /// held (see the module docs for what a reader may see).
    pub fn replace(&self, rel: &str, bytes: &[u8]) -> Result<()> {
        self.entry(rel, true)?;
        let target = self.root.join(rel);
        let parent = target.parent().context("a published key has a parent")?;
        let sibling = self.sibling(&target, "publishing");
        let written = write_synced(&sibling, bytes).and_then(|()| {
            std::fs::rename(&sibling, &target)
                .with_context(|| format!("replacing {}", target.display()))
        });
        if let Err(e) = written {
            let _ = std::fs::remove_file(&sibling);
            return Err(e);
        }
        sync_dir(parent).with_context(|| format!("syncing {}", parent.display()))
    }

    /// [`Self::replace`] off the async runtime.
    pub async fn replace_async(&self, rel: &str, bytes: bytes::Bytes) -> Result<()> {
        let store = self.clone();
        let rel = rel.to_string();
        tokio::task::spawn_blocking(move || store.replace(&rel, &bytes))
            .await
            .context("publication task")?
    }

    fn sibling(&self, target: &Path, marker: &str) -> PathBuf {
        let parent = target.parent().unwrap_or(&self.root);
        parent.join(format!(
            ".{}.{marker}-{}",
            file_name(target),
            uuid::Uuid::new_v4()
        ))
    }

    /// Explicit retirement by the key's publisher; `Ok(false)` when absent.
    /// Nothing calls this on a byte budget or pod eviction.
    pub fn retire(&self, rel: &str) -> Result<bool> {
        let Entry::File(target) = self.entry(rel, false)? else {
            return Ok(false);
        };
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

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// Which file a path named when it was opened.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct FileId(u64, u64);

impl FileId {
    #[cfg(unix)]
    fn of(md: &std::fs::Metadata) -> Self {
        use std::os::unix::fs::MetadataExt as _;
        Self(md.dev(), md.ino())
    }

    #[cfg(not(unix))]
    fn of(md: &std::fs::Metadata) -> Self {
        Self(md.len(), 0)
    }
}

fn open_no_follow(path: &Path) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    options.open(path)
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

    fn store_at(dir: &Path) -> PublishedStore {
        std::fs::create_dir_all(dir).unwrap();
        PublishedStore::open(dir.to_path_buf()).unwrap()
    }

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
    fn a_relative_or_missing_root_is_refused_and_never_created() {
        let dir = tempdir("publication-root");
        assert!(PublishedStore::open(PathBuf::from("relative/dir")).is_err());
        assert!(PublishedStore::open(dir.0.join("missing")).is_err());
        assert!(!dir.0.join("missing").exists());
        std::fs::write(dir.0.join("file"), b"x").unwrap();
        assert!(PublishedStore::open(dir.0.join("file")).is_err());
    }

    /// Lexically disjoint paths that alias through a link or `..` overlap.
    #[cfg(unix)]
    #[test]
    fn overlap_sees_through_links_and_parent_segments() {
        let dir = tempdir("publication-overlap");
        let cache = dir.0.join("cache");
        std::fs::create_dir_all(cache.join("store")).unwrap();
        std::os::unix::fs::symlink(cache.join("store"), dir.0.join("alias")).unwrap();
        assert!(overlapping(&dir.0.join("alias/pub"), &cache));
        assert!(overlapping(&cache, &dir.0.join("alias")));
        assert!(overlapping(&dir.0.join("other/../cache/pub"), &cache));
        assert!(overlapping(&cache.join("store/x/../.."), &cache));
        assert!(!overlapping(&dir.0.join("pub"), &cache));
        assert!(!overlapping(&dir.0.join("cachex"), &cache));
        assert!(overlapping(Path::new("relative"), &cache));
    }

    #[tokio::test]
    async fn identical_bytes_converge_and_other_bytes_are_refused() {
        let dir = tempdir("publication-once");
        let store = store_at(&dir.0.join("pub"));
        assert_eq!(
            store.publish("v1/a/b", b"first").unwrap(),
            Published::Written
        );
        assert_eq!(store.publish("v1/a/b", b"first").unwrap(), Published::Kept);
        let err = store.publish("v1/a/b", b"second").unwrap_err();
        assert!(err.is::<Conflict>(), "{err:#}");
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

    #[tokio::test]
    async fn a_mutable_key_is_replaced_whole() {
        let dir = tempdir("publication-replace");
        let store = store_at(&dir.0.join("pub"));
        store.replace("manifest/x_mac.json", b"old").unwrap();
        store.replace("manifest/x_mac.json", b"new").unwrap();
        assert_eq!(store.read("manifest/x_mac.json").await.unwrap(), b"new");
        let names: Vec<_> = std::fs::read_dir(dir.0.join("pub/manifest"))
            .unwrap()
            .flatten()
            .collect();
        assert_eq!(names.len(), 1);
    }

    /// Writers racing on one key with different bodies: exactly one lands,
    /// every other is refused, and no read ever sees a partial or mixed
    /// file. Writers with the same body all succeed.
    #[test]
    fn concurrent_conflicting_writers_never_overwrite_the_first() {
        let dir = tempdir("publication-race");
        let store = store_at(&dir.0.join("pub"));
        let bodies: Vec<Vec<u8>> = (0u8..8).map(|i| vec![i; 1 << 20]).collect();
        let stop = std::sync::atomic::AtomicBool::new(false);
        let results = std::thread::scope(|s| {
            let reader = s.spawn(|| {
                let path = store.path("v1/assets/x_mac").unwrap();
                let mut first: Option<u8> = None;
                while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                    if let Ok(bytes) = std::fs::read(&path) {
                        assert_eq!(bytes.len(), 1 << 20);
                        assert!(bytes.iter().all(|b| *b == bytes[0]));
                        assert_eq!(*first.get_or_insert(bytes[0]), bytes[0], "overwritten");
                    }
                }
            });
            let writers: Vec<_> = bodies
                .iter()
                .map(|body| s.spawn(|| store.publish("v1/assets/x_mac", body)))
                .collect();
            let results: Vec<_> = writers.into_iter().map(|w| w.join().unwrap()).collect();
            stop.store(true, std::sync::atomic::Ordering::Relaxed);
            reader.join().unwrap();
            results
        });
        let written = results
            .iter()
            .filter(|r| matches!(r, Ok(Published::Written)))
            .count();
        assert_eq!(written, 1);
        assert!(
            results
                .iter()
                .filter(|r| r.is_err())
                .all(|r| r.as_ref().unwrap_err().is::<Conflict>())
        );
        assert_eq!(results.iter().filter(|r| r.is_err()).count(), 7);
        let names: Vec<_> = std::fs::read_dir(dir.0.join("pub/v1/assets"))
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["x_mac".to_string()]);

        let same = vec![9u8; 1 << 16];
        let results: Vec<_> = std::thread::scope(|s| {
            let writers: Vec<_> = (0..8)
                .map(|_| s.spawn(|| store.publish("v1/assets/y_mac", &same).unwrap()))
                .collect();
            writers.into_iter().map(|w| w.join().unwrap()).collect()
        });
        assert_eq!(
            results.iter().filter(|r| **r == Published::Written).count(),
            1
        );
    }

    /// An interrupted writer's sibling is no key and hides nothing: the key
    /// stays unpublished until a whole publication lands.
    #[tokio::test]
    async fn an_interrupted_publication_exposes_nothing() {
        let dir = tempdir("publication-interrupted");
        let store = store_at(&dir.0.join("pub"));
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

    /// A link placed inside the root, as a directory segment or as the key
    /// itself, is never followed by a read, a write or a retirement.
    #[cfg(unix)]
    #[tokio::test]
    async fn links_inside_the_root_never_lead_outside_it() {
        let dir = tempdir("publication-links");
        let store = store_at(&dir.0.join("pub"));
        let outside = dir.0.join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret"), b"secret").unwrap();
        std::os::unix::fs::symlink(&outside, dir.0.join("pub/v1")).unwrap();
        assert!(store.read("v1/secret").await.is_none());
        assert!(!store.contains("v1/secret"));
        assert!(store.publish("v1/new", b"x").is_err());
        assert!(store.replace("v1/new", b"x").is_err());
        assert!(store.retire("v1/secret").is_err());
        assert!(!outside.join("new").exists());
        assert!(outside.join("secret").exists());

        std::fs::create_dir_all(dir.0.join("pub/v2")).unwrap();
        std::os::unix::fs::symlink(outside.join("secret"), dir.0.join("pub/v2/key")).unwrap();
        assert!(store.read("v2/key").await.is_none());
        assert!(store.publish("v2/key", b"secret").is_err());
        assert!(store.retire("v2/key").is_err());
        assert!(outside.join("secret").exists());
    }

    /// Bytes failing their check are set aside, never served, and a
    /// verified publication repairs the key.
    #[tokio::test]
    async fn a_corrupt_file_is_set_aside_and_repaired() {
        let dir = tempdir("publication-corrupt");
        let store = store_at(&dir.0.join("pub"));
        store.publish("v1/k", b"garbage").unwrap();
        let check = |b: &[u8]| {
            anyhow::ensure!(b == b"good", "bad bytes");
            Ok(())
        };
        assert!(store.read_verified("v1/k", check).await.is_none());
        assert!(!store.contains("v1/k"));
        assert_eq!(store.publish("v1/k", b"good").unwrap(), Published::Written);
        assert_eq!(store.read_verified("v1/k", check).await.unwrap(), b"good");
        let aside = std::fs::read_dir(dir.0.join("pub/v1"))
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().contains(".corrupt-"))
            .count();
        assert_eq!(aside, 1);
    }
}
