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
//! Keys never name a dot-prefixed segment, so a sibling in progress, a
//! repair claim (`.<name>.repair-claim`) or a file set aside as corrupt
//! (`.<name>.corrupt-<uuid>`), is no key. Reading never changes the store:
//! [`PublishedStore::read_verified`] reports a file that fails its check
//! absent and leaves it where it is.
//!
//! A managed repair ([`PublishedStore::repair`]) replaces an immutable key
//! only when the file there fails the caller's check, and only while it
//! holds the key's repair claim: a sibling hard-linked into place, which,
//! like a publication, never replaces an existing name, so of repairs racing
//! on one key from any replica or process sharing the mount exactly one
//! holds it. The claim is taken before the key is read, and held through the
//! check, the write, the sync and the swap: the holder moves the corrupt
//! file aside (kept as evidence) and links the new bytes in, again without
//! replacing anything, so a healthy file another writer landed is never
//! overwritten. [`PublishedStore::retire`] takes the same claim, so nothing
//! else removes an occupied key during a repair; a plain publication only
//! ever fills an absent key. A repair that finds healthy bytes keeps them
//! when identical and refuses with [`Conflict`] when not.
//!
//! A claim is never taken over by age. A process that stops while holding
//! one leaves it behind, and every later repair and retirement of that key
//! refuses with [`RepairClaimed`] (serving and plain publication go on). To
//! recover, an operator stops every writer of the store, checks the key's
//! file (and any `.corrupt-` evidence beside it), and removes the claim by
//! hand. This trades availability of repair for never letting two repairs
//! swap one key; it assumes only that the shared filesystem makes a hard
//! link atomic, which local POSIX filesystems and NFS do, not that it offers
//! working advisory locks or any database lease.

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

/// The key's repair claim is held: by a repair in progress, or left by one
/// that stopped (see the module docs for the operator's recovery).
#[derive(Debug)]
pub struct RepairClaimed(pub PathBuf);

impl std::fmt::Display for RepairClaimed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{} is held by another repair or was left by one that stopped; \
             it is never taken over: stop the store's writers, check the key and remove it by hand",
            self.0.display()
        )
    }
}

impl std::error::Error for RepairClaimed {}

/// A held repair claim: its path and the file this holder linked there.
struct Claim {
    path: PathBuf,
    id: FileId,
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
        let path = match self.entry(rel, false) {
            Ok(Entry::File(path)) => path,
            Ok(Entry::Absent) => return None,
            Err(e) => {
                tracing::warn!(key = rel, error = %format!("{e:#}"), "published key refused");
                return None;
            }
        };
        let read = || -> std::io::Result<Vec<u8>> {
            let mut bytes = Vec::new();
            open_no_follow(&path)?.read_to_end(&mut bytes)?;
            Ok(bytes)
        };
        match read() {
            Ok(bytes) => Some(bytes),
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
    /// reported absent and left in place: a read never changes the store,
    /// and only a [`Self::repair`] replaces a corrupt file.
    pub async fn read_verified<V>(&self, rel: &str, verify: V) -> Option<Vec<u8>>
    where
        V: FnOnce(&[u8]) -> Result<()> + Send + 'static,
    {
        let store = self.clone();
        let rel = rel.to_string();
        tokio::task::spawn_blocking(move || {
            let bytes = store.read_blocking(&rel)?;
            match verify(&bytes) {
                Ok(()) => Some(bytes),
                Err(e) => {
                    tracing::error!(key = %rel, error = %format!("{e:#}"), "published file failed verification, not served");
                    None
                }
            }
        })
        .await
        .ok()
        .flatten()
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

    /// Publishes `bytes` under the immutable key `rel`, replacing the file
    /// there only when `verify` refuses it, under the key's repair claim
    /// (see the module docs). `bytes` must pass `verify` themselves, or
    /// nothing is touched. An absent key is published as by
    /// [`Self::publish`]; healthy bytes there are kept when identical and
    /// refuse with [`Conflict`] otherwise; a held claim refuses with
    /// [`RepairClaimed`].
    pub fn repair<V>(&self, rel: &str, bytes: &[u8], verify: V) -> Result<Published>
    where
        V: Fn(&[u8]) -> Result<()>,
    {
        self.repair_paused(rel, bytes, &verify, || {})
    }

    /// [`Self::repair`], calling `pause` once the claim is held and before
    /// the key is read, so tests can interleave other writers there.
    fn repair_paused(
        &self,
        rel: &str,
        bytes: &[u8],
        verify: &dyn Fn(&[u8]) -> Result<()>,
        pause: impl FnOnce(),
    ) -> Result<Published> {
        verify(bytes).with_context(|| {
            format!("refusing to repair {rel} with bytes that fail their check")
        })?;
        self.entry(rel, true)?;
        let target = self.root.join(rel);
        let claim = self.claim(&target)?;
        pause();
        let repaired = self.repair_claimed(rel, &target, bytes, verify);
        let released = self.release(claim);
        let published = repaired?;
        released?;
        Ok(published)
    }

    /// The repair proper, with the claim held.
    fn repair_claimed(
        &self,
        rel: &str,
        target: &Path,
        bytes: &[u8],
        verify: &dyn Fn(&[u8]) -> Result<()>,
    ) -> Result<Published> {
        let Entry::File(_) = self.entry(rel, false)? else {
            return self.publish(rel, bytes);
        };
        let (existing, id) = (|| -> std::io::Result<(Vec<u8>, FileId)> {
            let mut f = open_no_follow(target)?;
            let id = FileId::of(&f.metadata()?);
            let mut existing = Vec::new();
            f.read_to_end(&mut existing)?;
            Ok((existing, id))
        })()
        .with_context(|| format!("reading {} to repair it", target.display()))?;
        if verify(&existing).is_ok() {
            return if existing == bytes {
                Ok(Published::Kept)
            } else {
                Err(Conflict(rel.to_string()).into())
            };
        }
        let parent = target.parent().context("a published key has a parent")?;
        let sibling = self.sibling(target, "publishing");
        let aside = self.sibling(target, "corrupt");
        let swapped = write_synced(&sibling, bytes).and_then(|()| {
            std::fs::rename(target, &aside)
                .with_context(|| format!("setting {} aside", target.display()))?;
            if FileId::of(&std::fs::symlink_metadata(&aside)?) != id {
                // Not the file judged corrupt: something outside the claim
                // changed the key. Put it back unless a publication took its
                // place, and repair nothing.
                if std::fs::hard_link(&aside, target).is_ok() {
                    let _ = std::fs::remove_file(&aside);
                }
                sync_dir(parent).with_context(|| format!("syncing {}", parent.display()))?;
                anyhow::bail!(
                    "{} changed outside its repair claim; nothing repaired",
                    target.display()
                );
            }
            let linked = std::fs::hard_link(&sibling, target);
            sync_dir(parent).with_context(|| format!("syncing {}", parent.display()))?;
            match linked {
                Ok(()) => Ok(Published::Written),
                // A plain publication filled the key once it was free.
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => self.compare(rel, bytes),
                Err(e) => Err(e).with_context(|| format!("repairing {}", target.display())),
            }
        });
        let _ = std::fs::remove_file(&sibling);
        swapped
    }

    /// [`Self::repair`] off the async runtime.
    pub async fn repair_async<V>(
        &self,
        rel: &str,
        bytes: bytes::Bytes,
        verify: V,
    ) -> Result<Published>
    where
        V: Fn(&[u8]) -> Result<()> + Send + 'static,
    {
        let store = self.clone();
        let rel = rel.to_string();
        tokio::task::spawn_blocking(move || store.repair(&rel, &bytes, verify))
            .await
            .context("repair task")?
    }

    /// Takes the repair claim of `target` (`.<name>.repair-claim`) by
    /// hard-linking a synced sibling recording this holder to it: a link
    /// never replaces an existing name, so one holder wins on any
    /// filesystem with atomic links. A held claim is never taken over.
    fn claim(&self, target: &Path) -> Result<Claim> {
        let parent = target.parent().context("a published key has a parent")?;
        let path = parent.join(format!(".{}.repair-claim", file_name(target)));
        let staged = self.sibling(target, "claiming");
        let record = format!(
            "pid {} since {}\n",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or_default()
        );
        write_synced(&staged, record.as_bytes())?;
        let linked = std::fs::hard_link(&staged, &path);
        // A link whose reply was lost (NFS) reports `AlreadyExists` though it
        // was made; the staged file's link count tells.
        let made = linked.is_ok() || links(&staged) == Some(2);
        let id = std::fs::symlink_metadata(&staged).map(|md| FileId::of(&md));
        let _ = std::fs::remove_file(&staged);
        if let Err(e) = linked
            && !made
        {
            if e.kind() == std::io::ErrorKind::AlreadyExists {
                return Err(RepairClaimed(path).into());
            }
            return Err(e).with_context(|| format!("claiming {}", path.display()));
        }
        let claim = Claim {
            id: id.with_context(|| format!("inspecting the claim {}", path.display()))?,
            path,
        };
        if let Err(e) = sync_dir(parent) {
            let _ = self.release(claim);
            return Err(e).with_context(|| format!("syncing {}", parent.display()));
        }
        Ok(claim)
    }

    /// Removes a claim this holder took, if it is still the file it linked.
    fn release(&self, claim: Claim) -> Result<()> {
        let held = std::fs::symlink_metadata(&claim.path)
            .with_context(|| format!("the held claim {} is gone", claim.path.display()))?;
        anyhow::ensure!(
            FileId::of(&held) == claim.id,
            "the held claim {} was replaced; left in place",
            claim.path.display()
        );
        std::fs::remove_file(&claim.path)
            .with_context(|| format!("releasing {}", claim.path.display()))?;
        if let Some(parent) = claim.path.parent() {
            sync_dir(parent).with_context(|| format!("syncing {}", parent.display()))?;
        }
        Ok(())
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
    /// It holds the key's repair claim, so it never removes a file a repair
    /// is replacing, and refuses with [`RepairClaimed`] while one is held.
    /// Nothing calls this on a byte budget or pod eviction.
    pub fn retire(&self, rel: &str) -> Result<bool> {
        let Entry::File(target) = self.entry(rel, false)? else {
            return Ok(false);
        };
        let claim = self.claim(&target)?;
        let retired = match std::fs::remove_file(&target) {
            Ok(()) => target
                .parent()
                .map_or(Ok(()), sync_dir)
                .with_context(|| format!("syncing after retiring {}", target.display()))
                .map(|()| true),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e).with_context(|| format!("retiring {}", target.display())),
        };
        let released = self.release(claim);
        let retired = retired?;
        released?;
        Ok(retired)
    }
}

/// The link count of `path`, where the platform reports one.
fn links(path: &Path) -> Option<u64> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt as _;
        std::fs::symlink_metadata(path).ok().map(|md| md.nlink())
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        None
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

    fn check_good(b: &[u8]) -> Result<()> {
        anyhow::ensure!(b.starts_with(b"good"), "bad bytes");
        Ok(())
    }

    /// The names beside a key, sorted, with the uuid of each sibling cut.
    fn names(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .flatten()
            .map(|e| {
                let name = e.file_name().to_string_lossy().into_owned();
                let cut = name.len().saturating_sub(37);
                match name.split_at_checked(cut) {
                    Some((head, tail))
                        if tail.starts_with('-') && uuid::Uuid::parse_str(&tail[1..]).is_ok() =>
                    {
                        format!("{head}-*")
                    }
                    _ => name,
                }
            })
            .collect();
        names.sort();
        names
    }

    #[cfg(unix)]
    fn inode(path: &Path) -> u64 {
        use std::os::unix::fs::MetadataExt as _;
        std::fs::symlink_metadata(path).unwrap().ino()
    }

    /// A read whose check refuses the bytes, however stale its view, never
    /// changes the store: the file stays, the same file, and only a claimed
    /// repair replaces it, keeping the corrupt one aside as evidence.
    #[cfg(unix)]
    #[tokio::test]
    async fn reads_never_change_the_store_and_a_repair_replaces_corrupt_bytes() {
        let dir = tempdir("publication-corrupt");
        let store = store_at(&dir.0.join("pub"));
        let path = store.path("v1/k").unwrap();
        store.publish("v1/k", b"garbage").unwrap();
        let before = inode(&path);
        assert!(store.read_verified("v1/k", check_good).await.is_none());
        assert!(store.contains("v1/k"));
        assert_eq!(inode(&path), before);
        assert_eq!(names(&dir.0.join("pub/v1")), vec!["k"]);

        // A plain publication never overwrites the corrupt file.
        let err = store.publish("v1/k", b"good").unwrap_err();
        assert!(err.is::<Conflict>(), "{err:#}");
        assert_eq!(
            store.repair("v1/k", b"good", check_good).unwrap(),
            Published::Written
        );
        assert_eq!(
            store.read_verified("v1/k", check_good).await.unwrap(),
            b"good"
        );
        assert_eq!(names(&dir.0.join("pub/v1")), vec![".k.corrupt-*", "k"]);

        // A reader still judging by the old file's check refuses the new
        // bytes, and changes nothing.
        let repaired = inode(&path);
        let stale = |b: &[u8]| {
            anyhow::ensure!(b == b"garbage", "not what this reader expects");
            Ok(())
        };
        assert!(store.read_verified("v1/k", stale).await.is_none());
        assert_eq!(inode(&path), repaired);
        assert_eq!(store.read("v1/k").await.unwrap(), b"good");
    }

    /// Healthy bytes are never replaced by a repair: identical ones are
    /// kept, other ones refused; bytes failing their own check touch
    /// nothing, not even an absent key.
    #[tokio::test]
    async fn a_repair_keeps_healthy_bytes_and_refuses_bad_ones() {
        let dir = tempdir("publication-repair-healthy");
        let store = store_at(&dir.0.join("pub"));
        let err = store.repair("v1/absent/k", b"bad", check_good).unwrap_err();
        assert!(
            !err.is::<Conflict>() && !err.is::<RepairClaimed>(),
            "{err:#}"
        );
        assert!(!store.contains("v1/absent/k"));
        assert!(
            !dir.0.join("pub/v1").exists(),
            "nothing created for refused bytes"
        );

        assert_eq!(
            store.repair("v1/k", b"good one", check_good).unwrap(),
            Published::Written
        );
        assert_eq!(
            store.repair("v1/k", b"good one", check_good).unwrap(),
            Published::Kept
        );
        let err = store.repair("v1/k", b"good two", check_good).unwrap_err();
        assert!(err.is::<Conflict>(), "{err:#}");
        assert!(store.repair("v1/k", b"bad", check_good).is_err());
        assert_eq!(store.read("v1/k").await.unwrap(), b"good one");
        assert_eq!(names(&dir.0.join("pub/v1")), vec!["k"]);
    }

    /// Two stores opened independently on one root, as two replicas do.
    /// Replica B has seen the old corrupt file; replica A holds the claim,
    /// paused before it reads. B can neither repair nor publish over the
    /// key meanwhile, and once A's healthy X lands, B's Y is refused and
    /// only identical bytes are kept.
    #[test]
    fn independent_replicas_never_both_repair_one_key() {
        let dir = tempdir("publication-replicas");
        let root = dir.0.join("pub");
        let a = store_at(&root);
        let b = PublishedStore::open(root.clone()).unwrap();
        a.publish("v1/k", b"garbage").unwrap();
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        assert!(rt.block_on(b.read_verified("v1/k", check_good)).is_none());

        let claimed = std::sync::Barrier::new(2);
        let resume = std::sync::Barrier::new(2);
        std::thread::scope(|s| {
            let repair_a = s.spawn(|| {
                a.repair_paused("v1/k", b"good X", &check_good, || {
                    claimed.wait();
                    resume.wait();
                })
            });
            claimed.wait();
            let err = b.repair("v1/k", b"good Y", check_good).unwrap_err();
            assert!(err.is::<RepairClaimed>(), "{err:#}");
            let err = b.retire("v1/k").unwrap_err();
            assert!(err.is::<RepairClaimed>(), "{err:#}");
            let err = b.publish("v1/k", b"good Y").unwrap_err();
            assert!(err.is::<Conflict>(), "{err:#}");
            assert_eq!(b.read_blocking("v1/k").unwrap(), b"garbage");
            resume.wait();
            assert_eq!(repair_a.join().unwrap().unwrap(), Published::Written);
        });

        let err = b.repair("v1/k", b"good Y", check_good).unwrap_err();
        assert!(err.is::<Conflict>(), "{err:#}");
        assert_eq!(
            b.repair("v1/k", b"good X", check_good).unwrap(),
            Published::Kept
        );
        assert_eq!(b.read_blocking("v1/k").unwrap(), b"good X");
        assert_eq!(names(&root.join("v1")), vec![".k.corrupt-*", "k"]);
    }

    /// Many independent stores repair one corrupt key at once with
    /// different healthy bodies, retrying while the claim is held: exactly
    /// one lands, every other is refused, and no reader ever sees a body
    /// replaced by another.
    #[test]
    fn racing_independent_repairs_land_exactly_one_body() {
        let dir = tempdir("publication-repair-race");
        let root = dir.0.join("pub");
        let first = store_at(&root);
        first.publish("v1/k", b"garbage").unwrap();
        let bodies: Vec<Vec<u8>> = (0u8..8)
            .map(|i| {
                let mut body = b"good".to_vec();
                body.extend(std::iter::repeat_n(i, 1 << 18));
                body
            })
            .collect();
        let stop = std::sync::atomic::AtomicBool::new(false);
        let results = std::thread::scope(|s| {
            let reader = s.spawn(|| {
                let path = first.path("v1/k").unwrap();
                let mut landed: Option<Vec<u8>> = None;
                while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                    if let Ok(bytes) = std::fs::read(&path)
                        && bytes != b"garbage"
                    {
                        assert_eq!(
                            landed.get_or_insert_with(|| bytes.clone()),
                            &bytes,
                            "replaced"
                        );
                    }
                }
            });
            let repairs: Vec<_> = bodies
                .iter()
                .map(|body| {
                    let store = PublishedStore::open(root.clone()).unwrap();
                    s.spawn(move || {
                        loop {
                            match store.repair("v1/k", body, check_good) {
                                Err(e) if e.is::<RepairClaimed>() => std::thread::yield_now(),
                                other => return other,
                            }
                        }
                    })
                })
                .collect();
            let results: Vec<_> = repairs.into_iter().map(|r| r.join().unwrap()).collect();
            stop.store(true, std::sync::atomic::Ordering::Relaxed);
            reader.join().unwrap();
            results
        });
        let winners: Vec<usize> = (0..results.len())
            .filter(|i| matches!(results[*i], Ok(Published::Written)))
            .collect();
        assert_eq!(winners.len(), 1, "{results:?}");
        for (i, result) in results.iter().enumerate() {
            if i != winners[0] {
                assert!(result.as_ref().unwrap_err().is::<Conflict>(), "{result:?}");
            }
        }
        assert_eq!(first.read_blocking("v1/k").unwrap(), bodies[winners[0]]);
        assert_eq!(names(&root.join("v1")), vec![".k.corrupt-*", "k"]);
    }

    /// A claim left by a repair that stopped is never taken over, however
    /// old: repairs and retirements of the key refuse until an operator
    /// removes it, the corrupt file stays untouched, and serving and plain
    /// publication of other keys go on.
    #[test]
    fn a_crashed_claim_blocks_repair_until_removed_by_hand() {
        let dir = tempdir("publication-crashed-claim");
        let store = store_at(&dir.0.join("pub"));
        store.publish("v1/k", b"garbage").unwrap();
        let claim = dir.0.join("pub/v1/.k.repair-claim");
        std::fs::write(&claim, b"pid 1 since 0\n").unwrap();
        let old = std::time::SystemTime::now() - std::time::Duration::from_secs(30 * 86_400);
        std::fs::File::options()
            .write(true)
            .open(&claim)
            .unwrap()
            .set_modified(old)
            .unwrap();
        for _ in 0..2 {
            let err = store.repair("v1/k", b"good", check_good).unwrap_err();
            assert!(err.is::<RepairClaimed>(), "{err:#}");
        }
        assert!(store.retire("v1/k").unwrap_err().is::<RepairClaimed>());
        assert_eq!(std::fs::read(&claim).unwrap(), b"pid 1 since 0\n");
        assert_eq!(store.read_blocking("v1/k").unwrap(), b"garbage");
        assert_eq!(
            store.publish("v1/other", b"good").unwrap(),
            Published::Written
        );
        assert_eq!(
            names(&dir.0.join("pub/v1")),
            vec![".k.repair-claim", "k", "other"]
        );

        std::fs::remove_file(&claim).unwrap();
        assert_eq!(
            store.repair("v1/k", b"good", check_good).unwrap(),
            Published::Written
        );
        assert!(!claim.exists());
    }
}
