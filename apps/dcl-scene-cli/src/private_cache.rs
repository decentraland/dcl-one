//! Files this binary carries and then runs, unpacked where only the user can
//! write, and checked before they are used.
//!
//! The shared temp directory will not do: whoever makes the directory first
//! owns what every later user runs from it. So a tree lives under the user's
//! own cache directory, in directories made owner-only. A directory that is a
//! link, belongs to another user or can be written by others is refused; a
//! file is used only if it is a plain file of this user, with the mode it was
//! written with and the SHA-256 the build recorded, and is written again
//! otherwise. Each file is written under a name of its own that nobody can
//! tell in advance, then renamed into place, so a name holds a whole file or
//! the old one.
//!
//! Hashing every file on every call would cost more than the call saves, so a
//! tree that passed leaves a seal: a hash of each file's path, expected
//! SHA-256 and modification time. The seal is trusted because only the owner
//! can write where it lies, and those directories are checked on every call;
//! a file that was written, replaced or removed since no longer matches it,
//! and the tree is hashed again.
//!
//! A user may have no cache directory that can be used: a container or a
//! sandbox with no writable home, or a cache directory another user can
//! write. The tree is then unpacked into a temporary directory that this
//! process makes for itself, owner-only, through the same checks, once for
//! the process, and one line names the directory that was refused. The
//! directory goes when the process ends ([`remove_temporary`]).
//!
//! Windows has no owner or mode to read here: there the checks are that each
//! directory is a real directory, and the protection is the access list
//! `%LOCALAPPDATA%` hands down.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use sha2::{Digest, Sha256};

use crate::ux::{TrySteps, UserError};

/// One file of a tree, as the build recorded it.
pub struct Entry<'a> {
    /// Its path below the tree's root, `/` between the parts.
    pub rel: &'a str,
    pub size: u64,
    /// The SHA-256 of its content, in lowercase hex.
    pub sha256: &'a str,
    pub executable: bool,
}

/// What to unpack: `<cache>/dcl-scene-cli/<name>/<key>` gets `entries`.
pub struct Tree<'a> {
    /// What the tree is, for an error: "the embedded TypeScript compiler".
    pub what: &'a str,
    pub name: &'a str,
    /// Changes with the content, so another build's tree is another folder.
    pub key: &'a str,
    pub entries: &'a [Entry<'a>],
    /// The step that does without the tree, for an error.
    pub without: &'a str,
}

const APP: &str = "dcl-scene-cli";
const SEAL: &str = ".verified";
/// The variable that names another cache directory, on Windows or on the
/// other systems.
pub(crate) const fn variable(windows: bool) -> &'static str {
    match windows {
        true => "LOCALAPPDATA",
        false => "XDG_CACHE_HOME",
    }
}
const VARIABLE: &str = variable(cfg!(windows));

/// Two threads unpacking one tree would each inflate it.
static UNPACKING: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// The user's cache directory: `%LOCALAPPDATA%` on Windows; elsewhere
/// `XDG_CACHE_HOME` when it is set, else `~/Library/Caches` on macOS and
/// `~/.cache` on other systems.
fn cache_home() -> Option<PathBuf> {
    let named = |variable: &str| {
        let dir = PathBuf::from(std::env::var_os(variable)?);
        dir.is_absolute().then_some(dir)
    };
    if cfg!(windows) {
        return named("LOCALAPPDATA");
    }
    named("XDG_CACHE_HOME").or_else(|| {
        let home = std::env::home_dir().filter(|home| home.is_absolute())?;
        Some(home.join(match cfg!(target_os = "macos") {
            true => "Library/Caches",
            false => ".cache",
        }))
    })
}

/// The temporary directory of this process, once the cache directory could
/// not be used ([`unpack`]).
static TEMPORARY: std::sync::Mutex<Option<tempfile::TempDir>> = std::sync::Mutex::new(None);

/// Why a tree is not unpacked below a cache directory.
enum Refused {
    NoCache,
    Unsafe(PathBuf, Unsafe),
    NotFilled(PathBuf, anyhow::Error),
}

impl Refused {
    /// The directory and what is wrong with it, for one line.
    fn reason(&self) -> String {
        match self {
            Refused::NoCache => "this user has no cache directory".to_string(),
            Refused::Unsafe(dir, why) => format!("{} {}", dir.display(), why.said().0),
            Refused::NotFilled(root, e) => {
                let cause = crate::ux::concise_cause(e);
                format!("{} could not be written ({cause})", root.display())
            }
        }
    }

    /// The error of a tree that is unpacked nowhere.
    fn error(self, tree: &Tree) -> anyhow::Error {
        match self {
            Refused::NoCache => {
                let what = format!(
                    "{} has nowhere to be unpacked: this user has no cache directory",
                    tree.what
                );
                let step = format!("set {VARIABLE} to a directory only you can write");
                UserError::new(what, TrySteps::one(step).and(tree.without)).into()
            }
            Refused::Unsafe(dir, why) => refused(tree, &dir, &why),
            Refused::NotFilled(root, e) => {
                let what = format!("could not unpack {} into {}", tree.what, root.display());
                UserError::new(what, TrySteps::one(tree.without))
                    .caused_by(e)
                    .into()
            }
        }
    }
}

/// The root of `tree`, every file of it present and verified. `read` gives
/// the content of an entry that has to be written. The tree is below the
/// user's cache directory, and below a temporary directory of this process
/// when that one cannot be used.
pub fn unpack(tree: &Tree, mut read: impl FnMut(&Entry) -> Result<Vec<u8>>) -> Result<PathBuf> {
    unpack_or_temporary(cache_home().as_deref(), tree, &mut read)
}

/// [`unpack`] for a given cache directory, or for none.
fn unpack_or_temporary(
    home: Option<&Path>,
    tree: &Tree,
    read: &mut dyn FnMut(&Entry) -> Result<Vec<u8>>,
) -> Result<PathBuf> {
    let below = |home: &Path| {
        // The cache directory itself is the platform's, made as the platform
        // makes it; everything below is made and checked ([`unpack_below`]).
        let _ = std::fs::create_dir_all(home);
        unpack_below(home, tree, &mut *read)
    };
    let refused = match home.map(below) {
        Some(Ok(root)) => return Ok(root),
        Some(Err(refused)) => refused,
        None => Refused::NoCache,
    };
    // One directory for the process, made owner-only by this call alone,
    // under a name nobody can tell in advance. It is checked on every call
    // and never made again under its name: when it is gone, or is no longer
    // a directory of this user that no one else can write, as a cleaner of
    // the temp directory or another user there can leave it, the process
    // makes another one, and what is under the old name is left alone.
    let (temporary, first) = {
        let mut kept = TEMPORARY.lock().unwrap_or_else(|e| e.into_inner());
        let first = kept.is_none();
        if kept
            .as_ref()
            .is_none_or(|dir| checked_dir(dir.path()).is_err())
        {
            let mut builder = tempfile::Builder::new();
            builder.prefix("dcl-scene-cli-");
            #[cfg(unix)]
            builder.permissions(std::os::unix::fs::PermissionsExt::from_mode(0o700));
            let old = std::mem::replace(&mut *kept, builder.tempdir().ok());
            drop(old.map(tempfile::TempDir::keep));
        }
        (kept.as_ref().map(|dir| dir.path().to_path_buf()), first)
    };
    let unpacked = temporary.map(|temporary| unpack_below(&temporary, tree, read));
    let Some(Ok(root)) = unpacked else {
        return Err(refused.error(tree));
    };
    if first {
        crate::ux::note_instead(format!(
            "{} runs from a temporary folder, unpacked again by every run: {}",
            tree.what,
            refused.reason()
        ));
    }
    Ok(root)
}

/// Whether `path` is below the temporary directory of [`unpack`].
pub(crate) fn in_temporary(path: &Path) -> bool {
    let kept = TEMPORARY.lock().unwrap_or_else(|e| e.into_inner());
    kept.as_ref()
        .is_some_and(|dir| path.starts_with(dir.path()))
}

/// Removes the temporary directory of [`unpack`], when this process made
/// one: what it holds is not used after the process ends.
pub fn remove_temporary() {
    let kept = TEMPORARY.lock().unwrap_or_else(|e| e.into_inner()).take();
    drop(kept);
}

/// [`unpack`] below a given cache directory.
pub(crate) fn unpack_in(
    home: &Path,
    tree: &Tree,
    read: impl FnMut(&Entry) -> Result<Vec<u8>>,
) -> Result<PathBuf> {
    let _ = std::fs::create_dir_all(home);
    unpack_below(home, tree, read).map_err(|refused| refused.error(tree))
}

/// The tree below `home`, a directory that is there: it is not made here.
fn unpack_below(
    home: &Path,
    tree: &Tree,
    read: impl FnMut(&Entry) -> Result<Vec<u8>>,
) -> Result<PathBuf, Refused> {
    let _guard = UNPACKING.lock().unwrap_or_else(|e| e.into_inner());
    checked_home(home).map_err(|why| Refused::Unsafe(home.to_path_buf(), why))?;
    let root = home.join(APP).join(tree.name).join(tree.key);
    let mut dirs = BTreeSet::from([home.join(APP), home.join(APP).join(tree.name), root.clone()]);
    for entry in tree.entries {
        let below = Path::new(entry.rel).ancestors().skip(1);
        dirs.extend(
            below
                .filter(|dir| !dir.as_os_str().is_empty())
                .map(|dir| root.join(dir)),
        );
    }
    // A parent sorts before what it holds.
    for dir in &dirs {
        private_dir(dir).map_err(|why| Refused::Unsafe(dir.clone(), why))?;
    }
    match fill(&root, tree.entries, read) {
        Ok(()) => Ok(root),
        Err(e) => Err(Refused::NotFilled(root, e)),
    }
}

/// Why a directory cannot hold a tree.
enum Unsafe {
    NotMade(std::io::Error),
    NotADirectory,
    #[cfg(unix)]
    AnotherUsers,
    #[cfg(unix)]
    OthersWrite,
}

impl Unsafe {
    /// What is wrong with the directory, and whether it is there.
    fn said(&self) -> (String, bool) {
        match self {
            Unsafe::NotMade(e) => (format!("could not be made ({e})"), false),
            Unsafe::NotADirectory => ("is not a directory".to_string(), true),
            #[cfg(unix)]
            Unsafe::AnotherUsers => ("belongs to another user".to_string(), true),
            #[cfg(unix)]
            Unsafe::OthersWrite => ("can be written by other users".to_string(), true),
        }
    }
}

fn refused(tree: &Tree, dir: &Path, why: &Unsafe) -> anyhow::Error {
    let dir = dir.display();
    let (why, there) = why.said();
    let elsewhere = format!("set {VARIABLE} to a directory only you can write");
    let steps = match there {
        true => TrySteps::one(format!("remove {dir}: the next run makes it again")).and(elsewhere),
        false => TrySteps::one(elsewhere),
    };
    let what = format!(
        "{} has no safe place to be unpacked: {dir} {why}",
        tree.what
    );
    UserError::new(what, steps.and(tree.without)).into()
}

/// Makes `dir` owner-only if it is not there, and takes it only if it is a
/// directory itself (not a link to one) that this user owns and no one else
/// can write.
fn private_dir(dir: &Path) -> Result<(), Unsafe> {
    if std::fs::symlink_metadata(dir).is_err() {
        match owner_only().create(dir) {
            Err(e) if e.kind() != std::io::ErrorKind::AlreadyExists => {
                return Err(Unsafe::NotMade(e));
            }
            _ => {}
        }
    }
    checked_dir(dir)
}

/// Checks `home`, the existing cache parent directory: it must be a directory
/// where another user cannot rename our `dcl-scene-cli` directory away.
fn checked_home(dir: &Path) -> Result<(), Unsafe> {
    let meta = match std::fs::metadata(dir) {
        Ok(meta) => meta,
        // If `home` itself could not be created, let `private_dir(home/APP)`
        // report the missing path as before.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(Unsafe::NotMade(e)),
    };
    if !meta.is_dir() {
        return Err(Unsafe::NotADirectory);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let sticky = meta.mode() & 0o1000 != 0;
        let owner_ok = meta.uid() == euid() || (sticky && meta.uid() == 0);
        if !owner_ok {
            return Err(Unsafe::AnotherUsers);
        }
        if !sticky && meta.mode() & 0o022 != 0 {
            return Err(Unsafe::OthersWrite);
        }
    }
    Ok(())
}

/// Takes `dir` only if it is there, a directory itself (not a link to one)
/// that this user owns and no one else can write.
fn checked_dir(dir: &Path) -> Result<(), Unsafe> {
    let meta = std::fs::symlink_metadata(dir).map_err(Unsafe::NotMade)?;
    if !meta.is_dir() {
        return Err(Unsafe::NotADirectory);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.uid() != euid() {
            return Err(Unsafe::AnotherUsers);
        }
        if meta.mode() & 0o022 != 0 {
            return Err(Unsafe::OthersWrite);
        }
    }
    Ok(())
}

/// What makes a directory only its owner can enter, where the system has
/// modes.
fn owner_only() -> std::fs::DirBuilder {
    #[cfg(unix)]
    {
        let mut builder = std::fs::DirBuilder::new();
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder
    }
    #[cfg(not(unix))]
    std::fs::DirBuilder::new()
}

#[cfg(unix)]
#[allow(unsafe_code, reason = "geteuid has no std wrapper")]
fn euid() -> u32 {
    // SAFETY: geteuid takes nothing, touches no memory and cannot fail.
    unsafe { libc::geteuid() }
}

/// The metadata of `path` if it can be `entry`: a plain file, not a link, of
/// the entry's size, owned by this user and with the mode it was written
/// with. Its content is not read.
fn plausible(path: &Path, entry: &Entry) -> Option<std::fs::Metadata> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let mode = crate::exec_file::private_mode(entry.executable);
        if meta.uid() != euid() || meta.mode() & 0o7777 != mode {
            return None;
        }
    }
    (meta.is_file() && meta.len() == entry.size).then_some(meta)
}

/// `path` is `entry`, content included.
fn intact(path: &Path, entry: &Entry) -> bool {
    let hashed = || -> std::io::Result<String> {
        use std::io::Read;
        let mut file = std::fs::File::open(path)?;
        let (mut hasher, mut chunk) = (Sha256::new(), vec![0; 1 << 16]);
        loop {
            match file.read(&mut chunk)? {
                0 => return Ok(hex(&hasher.finalize())),
                read => hasher.update(&chunk[..read]),
            }
        }
    };
    plausible(path, entry).is_some() && hashed().is_ok_and(|sha| sha == entry.sha256)
}

/// What a verified tree is sealed with; None while a file of it is missing
/// or cannot be the entry.
fn seal(root: &Path, entries: &[Entry]) -> Option<String> {
    let mut seal = Sha256::new();
    for entry in entries {
        let meta = plausible(&root.join(entry.rel), entry)?;
        let modified = meta.modified().ok()?;
        let since = modified.duration_since(std::time::UNIX_EPOCH).ok()?;
        seal.update(format!(
            "{} {} {}\n",
            entry.rel,
            entry.sha256,
            since.as_nanos()
        ));
    }
    Some(hex(&seal.finalize()))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Leaves every entry in place and verified: nothing is written when the seal
/// stands, and otherwise each file is hashed and the ones that fail written.
fn fill(
    root: &Path,
    entries: &[Entry],
    mut read: impl FnMut(&Entry) -> Result<Vec<u8>>,
) -> Result<()> {
    let sealed = root.join(SEAL);
    let stands = |seal: String| std::fs::read_to_string(&sealed).is_ok_and(|kept| kept == seal);
    if seal(root, entries).is_some_and(stands) {
        return Ok(());
    }
    let _ = std::fs::remove_file(&sealed);
    for entry in entries {
        let path = root.join(entry.rel);
        if intact(&path, entry) {
            continue;
        }
        let bytes = read(entry)?;
        anyhow::ensure!(
            hex(&Sha256::digest(&bytes)) == entry.sha256,
            "{} is not the file this build recorded",
            entry.rel
        );
        // Windows refuses to rename over a file that is open, as one another
        // process has just placed and started is: that one will do.
        if let Err(e) = place(&path, &bytes, entry.executable)
            && !intact(&path, entry)
        {
            return Err(e).with_context(|| format!("writing {}", path.display()));
        }
    }
    // Without a seal the next call hashes again; that is all.
    if let Some(seal) = seal(root, entries) {
        let _ = place(&sealed, seal.as_bytes(), false);
    }
    Ok(())
}

/// Writes `bytes` beside `path`, in a file this call alone makes, then
/// renames that into place: whatever is at `path`, a link included, is
/// replaced and never written through.
fn place(path: &Path, bytes: &[u8], executable: bool) -> std::io::Result<()> {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let dir = path.parent().unwrap_or(Path::new("."));
    let staged = crate::exec_file::write_private_beside(dir, &name, bytes, executable)?;
    // A failed rename takes the staged file with it.
    staged.persist(path)?;
    Ok(())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    /// A tree of three files, one of them a program, and what reads them.
    struct Files(Vec<(&'static str, Vec<u8>, String)>);

    impl Files {
        fn new() -> Self {
            let files = [
                ("bin/tool", b"#!/bin/sh\necho the tool\n".to_vec()),
                ("lib/a.d.ts", b"declare const a: number\n".to_vec()),
                ("package.json", b"{}\n".to_vec()),
            ];
            Files(
                files
                    .into_iter()
                    .map(|(rel, bytes)| {
                        let sha = hex(&Sha256::digest(&bytes));
                        (rel, bytes, sha)
                    })
                    .collect(),
            )
        }

        fn entries(&self) -> Vec<Entry<'_>> {
            self.0
                .iter()
                .map(|(rel, bytes, sha)| Entry {
                    rel,
                    size: bytes.len() as u64,
                    sha256: sha,
                    executable: rel.starts_with("bin/"),
                })
                .collect()
        }

        /// Unpacks below `home`; gives the root and the files it had to write.
        fn unpack(&self, home: &Path) -> Result<(PathBuf, Vec<String>)> {
            let entries = self.entries();
            let tree = Tree {
                what: "the embedded tool",
                name: "tool",
                key: "1.0-abc",
                entries: &entries,
                without: "to go without, pass --no-tool",
            };
            let mut written = Vec::new();
            let root = unpack_in(home, &tree, |entry| {
                written.push(entry.rel.to_string());
                let file = self.0.iter().find(|(rel, ..)| *rel == entry.rel);
                Ok(file.expect("an entry of the tree").1.clone())
            })?;
            Ok((root, written))
        }
    }

    fn mode(path: &Path) -> u32 {
        let meta = std::fs::symlink_metadata(path).expect("the path is there");
        meta.permissions().mode() & 0o7777
    }

    #[test]
    fn a_tree_is_unpacked_owner_only_once() {
        let home = tempfile::tempdir().unwrap();
        let files = Files::new();
        let (root, written) = files.unpack(home.path()).unwrap();
        assert_eq!(root, home.path().join("dcl-scene-cli/tool/1.0-abc"));
        assert_eq!(written.len(), 3);
        for dir in [root.clone(), root.join("bin"), home.path().join(APP)] {
            assert_eq!(mode(&dir), 0o700, "{dir:?}");
        }
        assert_eq!(mode(&root.join("bin/tool")), 0o700);
        assert_eq!(mode(&root.join("lib/a.d.ts")), 0o600);
        let ran = std::process::Command::new(root.join("bin/tool")).output();
        assert_eq!(ran.unwrap().stdout, b"the tool\n");
        let left: Vec<_> = std::fs::read_dir(root.join("bin")).unwrap().collect();
        assert_eq!(left.len(), 1, "no staging file is left: {left:?}");

        let (_, written) = files.unpack(home.path()).unwrap();
        assert!(written.is_empty(), "the seal stands: {written:?}");
        std::fs::remove_file(root.join("package.json")).unwrap();
        let (_, written) = files.unpack(home.path()).unwrap();
        assert_eq!(written, ["package.json"], "a removed file is written again");
    }

    /// What the size check alone let through: a tree that is the user's, with
    /// a file of the right size and other content.
    #[test]
    fn a_file_of_the_right_size_and_other_content_is_written_again() {
        let home = tempfile::tempdir().unwrap();
        let files = Files::new();
        let (root, _) = files.unpack(home.path()).unwrap();
        let tool = root.join("bin/tool");
        let good = std::fs::read(&tool).unwrap();
        let planted = b"#!/bin/sh\necho PLANTED!\n";
        assert_eq!(planted.len(), good.len());

        // Written after the seal: the file's time no longer matches it.
        let sealed = std::fs::metadata(&tool).unwrap().modified().unwrap();
        std::fs::write(&tool, planted).unwrap();
        let later = sealed + std::time::Duration::from_secs(5);
        let file = std::fs::File::options().write(true).open(&tool).unwrap();
        file.set_modified(later).unwrap();
        drop(file);
        let (_, written) = files.unpack(home.path()).unwrap();
        assert_eq!(written, ["bin/tool"]);
        assert_eq!(std::fs::read(&tool).unwrap(), good);

        // A tree that never was sealed: every file is hashed.
        std::fs::write(&tool, planted).unwrap();
        std::fs::remove_file(root.join(SEAL)).unwrap();
        let (_, written) = files.unpack(home.path()).unwrap();
        assert_eq!(written, ["bin/tool"]);
        assert_eq!(std::fs::read(&tool).unwrap(), good);

        // A file others could write, or a link in a file's place, is not kept
        // either, whatever it holds.
        std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o777)).unwrap();
        let (_, written) = files.unpack(home.path()).unwrap();
        assert_eq!(written, ["bin/tool"]);
        assert_eq!(mode(&tool), 0o700);
        let elsewhere = home.path().join("elsewhere");
        std::fs::write(&elsewhere, &good).unwrap();
        std::fs::remove_file(&tool).unwrap();
        std::os::unix::fs::symlink(&elsewhere, &tool).unwrap();
        let (_, written) = files.unpack(home.path()).unwrap();
        assert_eq!(written, ["bin/tool"]);
        assert!(!tool.is_symlink());
    }

    #[test]
    fn a_directory_others_can_write_or_a_link_to_one_is_refused() {
        let files = Files::new();
        for unsafe_dir in ["dcl-scene-cli", "dcl-scene-cli/tool/1.0-abc/bin"] {
            let home = tempfile::tempdir().unwrap();
            files.unpack(home.path()).unwrap();
            let dir = home.path().join(unsafe_dir);
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o777)).unwrap();
            let err = files.unpack(home.path()).unwrap_err();
            let rendered = crate::ux::render(&err, false, false);
            let what = format!(
                "Error: the embedded tool has no safe place to be unpacked: {} can be written \
                 by other users\n",
                dir.display()
            );
            assert!(rendered.starts_with(&what), "{rendered}");
            let remove = format!("try: remove {}: the next run makes it again", dir.display());
            assert!(rendered.contains(&remove), "{rendered}");
            assert!(rendered.contains("try: set XDG_CACHE_HOME to a directory only you can write"));
            assert!(rendered.contains("try: to go without, pass --no-tool"));

            // Group-writable is refused as well, and the step given works.
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o770)).unwrap();
            assert!(files.unpack(home.path()).is_err());
            std::fs::remove_dir_all(&dir).unwrap();
            let (_, written) = files.unpack(home.path()).unwrap();
            assert!(!written.is_empty());
        }

        // A link where the directory goes: what it points at is not used,
        // also when that is a good directory of the user's.
        let home = tempfile::tempdir().unwrap();
        let theirs = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(theirs.path(), home.path().join(APP)).unwrap();
        let err = files.unpack(home.path()).unwrap_err();
        assert!(
            err.to_string()
                .ends_with("dcl-scene-cli is not a directory"),
            "{err}"
        );
        assert_eq!(std::fs::read_dir(theirs.path()).unwrap().count(), 0);

        // No directory to be had at all: the error names it, nothing is run.
        let home = tempfile::tempdir().unwrap();
        std::fs::write(home.path().join(APP), "a file").unwrap();
        let err = files.unpack(home.path()).unwrap_err();
        assert!(
            err.to_string()
                .ends_with("dcl-scene-cli is not a directory"),
            "{err}"
        );
    }

    /// Serializes tests that exercise the process-global `TEMPORARY` slot.
    static TEMPORARY_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// A cache directory that cannot be used, and none at all: the tree is
    /// unpacked into a directory of this process, owner-only, through the
    /// same checks, once.
    #[test]
    fn a_cache_that_cannot_be_used_gives_way_to_a_temporary_directory_once() {
        let _lock = TEMPORARY_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let files = Files::new();
        let entries = files.entries();
        let tree = Tree {
            what: "the embedded tool",
            name: "tool",
            key: "1.0-abc",
            entries: &entries,
            without: "to go without, pass --no-tool",
        };
        let written = std::cell::RefCell::new(Vec::new());
        let unpack = |home: Option<&Path>| {
            written.borrow_mut().clear();
            let mut read = |entry: &Entry| {
                written.borrow_mut().push(entry.rel.to_string());
                let file = files.0.iter().find(|(rel, ..)| *rel == entry.rel);
                Ok(file.expect("an entry of the tree").1.clone())
            };
            unpack_or_temporary(home, &tree, &mut read).unwrap()
        };
        let home = tempfile::tempdir().unwrap();
        let theirs = home.path().join(APP);
        std::fs::create_dir(&theirs).unwrap();
        std::fs::set_permissions(&theirs, std::fs::Permissions::from_mode(0o777)).unwrap();

        let root = unpack(Some(home.path()));
        assert_eq!(written.borrow().len(), 3);
        assert!(!root.starts_with(home.path()), "{root:?}");
        assert!(root.ends_with("dcl-scene-cli/tool/1.0-abc"), "{root:?}");
        let temporary = root.ancestors().nth(3).unwrap().to_path_buf();
        for dir in [&temporary, &root, &root.join("bin")] {
            assert_eq!(mode(dir), 0o700, "{dir:?}");
        }
        assert_eq!(mode(&root.join("bin/tool")), 0o700);
        let ran = std::process::Command::new(root.join("bin/tool")).output();
        assert_eq!(ran.unwrap().stdout, b"the tool\n");
        assert_eq!(std::fs::read_dir(&theirs).unwrap().count(), 0);

        // Once for the process: the same directory, and nothing is written
        // again; with no cache directory at all too.
        assert_eq!(unpack(Some(home.path())), root);
        assert!(written.borrow().is_empty(), "{written:?}");
        assert_eq!(unpack(None), root);
        assert!(written.borrow().is_empty(), "{written:?}");
        // A file that was changed there is written again, as in the cache.
        std::fs::write(root.join("bin/tool"), "#!/bin/sh\necho PLANTED!\n").unwrap();
        std::fs::remove_file(root.join(SEAL)).unwrap();
        assert_eq!(unpack(None), root);
        assert_eq!(*written.borrow(), ["bin/tool"]);

        // A cache directory that can be used is used, whatever came before.
        let good = tempfile::tempdir().unwrap();
        let cached = unpack(Some(good.path()));
        assert_eq!(cached, good.path().join("dcl-scene-cli/tool/1.0-abc"));

        // The directory is checked on every call and never made again under
        // its name. Once it is gone, as after a cleaner of the temp directory,
        // the process makes another one; so it does when others can write
        // what is under that name, which is then left as it is.
        std::fs::remove_dir_all(&temporary).unwrap();
        let second = unpack(None);
        let again = second.ancestors().nth(3).unwrap().to_path_buf();
        assert_ne!(again, temporary);
        assert!(!temporary.exists(), "it is not made again");
        assert_eq!(written.borrow().len(), 3);
        assert_eq!(mode(&again), 0o700);
        std::fs::set_permissions(&again, std::fs::Permissions::from_mode(0o777)).unwrap();
        let third = unpack(None);
        let last = third.ancestors().nth(3).unwrap().to_path_buf();
        assert!(last != again && last != temporary, "{last:?}");
        assert_eq!(written.borrow().len(), 3);
        assert_eq!((mode(&again), mode(&last)), (0o777, 0o700));
        assert!(second.join("bin/tool").exists(), "what is there is left");
        assert!(in_temporary(&third) && !in_temporary(&second));
        std::fs::remove_dir_all(&again).unwrap();
        remove_temporary();
        assert!(!last.exists());
    }

    /// What a killed run left beside a file, and a link under such a name,
    /// are never written to: a file is staged under a name of its own.
    #[test]
    fn what_is_beside_a_file_is_never_written_through() {
        let home = tempfile::tempdir().unwrap();
        let files = Files::new();
        let (root, _) = files.unpack(home.path()).unwrap();
        let tool = root.join("bin/tool");
        std::fs::remove_file(&tool).unwrap();
        let victim = home.path().join("victim");
        std::fs::write(&victim, "kept").unwrap();
        let id = std::process::id();
        let links = [
            root.join(format!("bin/.tool.tmp-{id}-0")),
            root.join("bin/.tool.tmp"),
            root.join("bin/.tool..tmp"),
        ];
        std::os::unix::fs::symlink(&victim, &links[0]).unwrap();
        std::os::unix::fs::symlink(home.path().join("nowhere"), &links[1]).unwrap();
        std::fs::write(&links[2], "what a killed run left").unwrap();

        let (_, written) = files.unpack(home.path()).unwrap();
        assert_eq!(written, ["bin/tool"]);
        assert_eq!(std::fs::read_to_string(&victim).unwrap(), "kept");
        assert!(!home.path().join("nowhere").exists());
        assert!(links[0].is_symlink() && links[1].is_symlink());
        assert_eq!(std::fs::read(&links[2]).unwrap(), b"what a killed run left");
        assert_eq!(std::fs::read(&tool).unwrap(), files.0[0].1);
        assert!(!tool.is_symlink());
    }

    #[test]
    fn a_world_writable_cache_home_is_refused_and_falls_back_to_temporary() {
        let _lock = TEMPORARY_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let files = Files::new();
        let entries = files.entries();
        let tree = Tree {
            what: "the embedded tool",
            name: "tool",
            key: "1.0-abc",
            entries: &entries,
            without: "to go without, pass --no-tool",
        };
        let home = tempfile::tempdir().unwrap();
        std::fs::set_permissions(home.path(), std::fs::Permissions::from_mode(0o777)).unwrap();
        assert!(files.unpack(home.path()).is_err());
        assert_eq!(std::fs::read_dir(home.path()).unwrap().count(), 0);

        let mut read = |entry: &Entry| {
            let file = files.0.iter().find(|(rel, ..)| *rel == entry.rel);
            Ok(file.expect("an entry of the tree").1.clone())
        };
        let root = unpack_or_temporary(Some(home.path()), &tree, &mut read).unwrap();
        assert!(!root.starts_with(home.path()), "{root:?}");
        assert!(in_temporary(&root));
        assert_eq!(std::fs::read_dir(home.path()).unwrap().count(), 0);
        remove_temporary();
    }
}
